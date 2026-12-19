/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// ============================================================================
// Setup
// ============================================================================

const scratch = await mkdtemp(join(tmpdir(), "wpe-node-web-"));
const host_log = join(scratch, "host.log");
process.env.WPE_NODE_HOST = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));
process.env.FAKE_HOST_LOG = host_log;
process.env.WPE_NODE_APP_PATH = fileURLToPath(new URL("./fixtures/sample_app", import.meta.url));
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.XDG_RUNTIME_DIR = scratch;

const { app, protocol, session } = await import("../src/node/electron.ts");
const { answer_scheme_request, read_server_certificates } = await import("../src/node/web.ts");
const { process_control } = await import("../src/node/runtime.ts");

process_control.exit = () => undefined;

async function host_messages(): Promise<{ type: string; [key: string]: unknown }[]> {
  const text = await readFile(host_log, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string });
}

// ============================================================================
// protocol
// ============================================================================

describe("protocol", () => {
  it("registers a scheme registered before the host starts once the host is up", async () => {
    protocol.registerSchemesAsPrivileged([{ scheme: "x-cover", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
    protocol.handle("x-cover", (request) => new Response(`cover for ${new URL(request.url).pathname}, ${request.headers.get("accept")}`, { headers: { "content-type": "image/png" } }));

    expect(await host_messages()).toEqual([]);
    await app.whenReady();
    new (await import("../src/node/electron.ts")).BrowserWindow({ show: false });

    await vi.waitFor(async () => expect((await host_messages()).some((message) => message.type === "scheme_reply")).toBe(true));
    const messages = await host_messages();
    expect(messages[0]).toEqual({ type: "register_scheme", scheme: "x-cover", secure: true, cors: true });
    const reply = messages.find((message) => message.type === "scheme_reply") as unknown as { reply: { ok: true; status: number; headers: [string, string][]; body: string } };
    expect(reply.reply.status).toBe(200);
    expect(reply.reply.headers).toContainEqual(["content-type", "image/png"]);
    expect(Buffer.from(reply.reply.body, "base64").toString()).toBe("cover for /picture, image/*");
  });

  it("registers a scheme with a running host at once, and only once", async () => {
    protocol.handle("x-plain", () => new Response("plain"));
    protocol.handle("x-plain", () => new Response("replaced"));

    await vi.waitFor(async () => expect((await host_messages()).filter((message) => message.type === "register_scheme")).toHaveLength(2));
    expect((await host_messages()).filter((message) => message.type === "register_scheme").at(-1)).toEqual({ type: "register_scheme", scheme: "x-plain", secure: false, cors: false });
    const reply = await answer_scheme_request("x-plain://anything", "GET", []);
    expect(reply.ok && Buffer.from(reply.body, "base64").toString()).toBe("replaced");
  });

  it("answers with an error for a scheme no handler serves or a handler that fails", async () => {
    protocol.handle("x-broken", () => {
      throw new Error("no such cover");
    });

    expect(await answer_scheme_request("x-broken://one", "GET", [])).toEqual({ ok: false, error: "no such cover" });
    expect(protocol.isProtocolHandled("x-broken")).toBe(true);

    protocol.unhandle("x-broken");

    expect(protocol.isProtocolHandled("x-broken")).toBe(false);
    expect(await answer_scheme_request("x-broken://one", "GET", [])).toEqual({ ok: false, error: "Nothing handles x-broken://one" });
    expect(protocol.registerFileProtocol()).toBe(false);
  });
});

// ============================================================================
// session
// ============================================================================

function has_openssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("session", () => {
  it("keeps one session per partition beside the default one", async () => {
    expect(session.fromPartition()).toBe(session.defaultSession);
    expect(session.fromPartition("sync")).toBe(session.fromPartition("sync"));
    expect(session.fromPartition("sync")).not.toBe(session.defaultSession);
    expect(session.defaultSession.getUserAgent()).toBe("WPE-Node");
    await expect(session.defaultSession.clearCache()).resolves.toBeUndefined();
  });

  describe.skipIf(!has_openssl())("with a server whose certificate signs itself", () => {
    let server: Server;
    let url: string;

    beforeAll(async () => {
      const key = join(scratch, "server.key");
      const certificate = join(scratch, "server.pem");
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", certificate], { stdio: "ignore" });
      server = createServer({ key: await readFile(key), cert: await readFile(certificate) }, (_request, response) => response.end("synced"));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    });

    afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

    it("reads the certificate the server sends", async () => {
      const [pem] = await read_server_certificates("127.0.0.1", (server.address() as AddressInfo).port);
      expect(pem).toContain("BEGIN CERTIFICATE");
    });

    it("refuses the server without a check, or with a check that keeps Chromium's verdict", async () => {
      await expect(session.fromPartition("unchecked").fetch(url)).rejects.toThrow();

      const keeping = session.fromPartition("keeping");
      const proc = vi.fn((_request: unknown, callback: (verdict: number) => void) => callback(-3));
      keeping.setCertificateVerifyProc(proc);

      await expect(keeping.fetch(url)).rejects.toThrow();
      expect(proc).toHaveBeenCalledWith(expect.objectContaining({ hostname: "127.0.0.1", errorCode: -202 }), expect.any(Function));
    });

    it("fetches from the server once the session's check accepts its certificate", async () => {
      const trusting = session.fromPartition("trusting");
      let checked = "";
      trusting.setCertificateVerifyProc((request, callback) => {
        checked = request.certificate.data;
        callback(0);
      });

      const response = await trusting.fetch(new URL(url));

      expect(await response.text()).toBe("synced");
      expect(checked).toContain("BEGIN CERTIFICATE");
    });
  });
});
