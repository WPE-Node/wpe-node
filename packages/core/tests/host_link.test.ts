/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { host_environment, rendering_mode, spawn_host } from "../src/node/host_link.ts";
import type { HostMessage, HostRequest, MainMessage } from "../src/shared/protocol.ts";

const fake_host = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));

// A request only the fake host knows, for the cases a real host cannot be made to show on demand.
function fake_request(kind: string): HostRequest {
  return { kind } as unknown as HostRequest;
}

describe("rendering", () => {
  it("defaults to hybrid", () => {
    expect(rendering_mode(undefined)).toBe("hybrid");
    expect(rendering_mode("nonsense")).toBe("hybrid");
    expect(rendering_mode("gpu")).toBe("gpu");
  });

  it("draws on the CPU and composites on the GPU in hybrid mode, and names the host after the app", () => {
    const environment = host_environment({}, "hybrid", "app");

    expect(environment.WEBKIT_SKIA_ENABLE_CPU_RENDERING).toBe("1");
    expect(environment.LIBGL_ALWAYS_SOFTWARE).toBeUndefined();
    expect(environment.WPE_NODE_APP_NAME).toBe("app");
    expect(environment.WPE_NODE_APP_ID).toBe("app");
  });

  it("draws on the GPU in gpu mode", () => {
    expect(host_environment({}, "gpu", "app").WEBKIT_SKIA_ENABLE_CPU_RENDERING).toBe("0");
  });

  it("keeps the GPU out in software mode", () => {
    const environment = host_environment({}, "software", "app");

    expect(environment.WEBKIT_SKIA_ENABLE_CPU_RENDERING).toBe("1");
    expect(environment.LIBGL_ALWAYS_SOFTWARE).toBe("1");
  });
});

describe("HostLink", () => {
  it("waits for the host, answers requests and passes the failure's words on", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });

    const ready = await link.ready;
    const answer = await link.request<number>({ kind: "message_box", window_id: null, type: "info", message: "Hi", buttons: [], default_id: 0 });
    const failure = link.request({ kind: "open_path", path: "/missing" });

    expect(ready.system_dark).toBe(true);
    expect(answer).toBe(1);
    await expect(failure).rejects.toThrow("No such file");
    link.stop();
  });

  it("starts the host with the host module it is given", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-module-"));
    const log = join(folder, "host.log");
    const link = spawn_host({ host: fake_host, environment: { ...process.env, FAKE_HOST_LOG: log }, module: "/opt/desktop/shell.so" });
    await link.ready;
    const started = (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; args?: string[] });

    expect(started.find((line) => line.type === "fake_started")?.args).toEqual(["--stdio", "--module", "/opt/desktop/shell.so"]);
    link.stop();
  });

  it("passes on the host's other messages", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });
    const messages: HostMessage[] = [];
    link.on("message", (message: HostMessage) => messages.push(message));

    await link.ready;
    link.send({ type: "window", window_id: 7, command: { kind: "load_url", url: "app://page" } } as MainMessage);
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages.map((message) => message.type)).toEqual(["window_event", "window_event"]);
    link.stop();
  });

  it("refuses with a plain reason when the host gives none", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });

    await expect(link.request(fake_request("fake_refuse"))).rejects.toThrow("The window host refused the request.");
    link.stop();
  });

  it("passes lines that are not protocol messages on to its own output", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
    const link = spawn_host({ host: fake_host, environment: process.env });

    await link.request(fake_request("fake_stray_line"));
    write.mockRestore();

    expect(written).toContain("not a protocol line\n");
    link.stop();
  });

  it("fails waiting requests and tells its listeners when the host stops", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });
    const exit = new Promise<unknown[]>((resolve) => link.once("exit", (...details: unknown[]) => resolve(details)));

    await link.ready;
    const waiting = link.request(fake_request("fake_hang"));
    void link.request(fake_request("fake_exit")).catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    expect(await exit).toEqual([3, null]);
  });

  it("keeps going when the host stops reading before it exits, and reports the exit", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });
    const exit = new Promise<unknown[]>((resolve) => link.once("exit", (...details: unknown[]) => resolve(details)));

    await link.ready;
    const waiting = link.request(fake_request("fake_close_input"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (let index = 0; index < 20; index++) link.send({ type: "quit" });

    await expect(waiting).rejects.toThrow("The window host stopped.");
    expect(await exit).toEqual([4, null]);
  });

  it("ignores messages sent after it stopped", async () => {
    const link = spawn_host({ host: fake_host, environment: process.env });

    await link.ready;
    link.stop();

    expect(() => link.send({ type: "quit" })).not.toThrow();
  });

  it("explains a host that stops before it is ready", async () => {
    const link = spawn_host({ host: process.execPath, environment: process.env });

    await expect(link.ready).rejects.toThrow("stopped before it was ready");
  });
});
