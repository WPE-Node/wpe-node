/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Joining the host daemon on its socket, and starting a host of the app's own when nothing answers there.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { connect_daemon, daemon_socket_path, join_daemon_or_spawn } from "../src/node/host_link.ts";

const fake_host = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));

// A stand-in for wpe-node-host on its socket: answers attach with ready, and executeJavaScript with where it ran.
function fake_daemon(path: string, seen: unknown[]): Promise<Server> {
  const server = createServer((socket: Socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const parsed = JSON.parse(line) as { attach?: { app: string }; app?: string; message?: { type: string; request_id?: number } };
      seen.push(parsed);
      const write = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
      if (parsed.attach) write({ app: parsed.attach.app, message: { type: "ready", displays: [], system_dark: false } });
      if (parsed.app && parsed.message?.type === "request")
        write({ app: parsed.app, message: { type: "response", request_id: parsed.message.request_id, ok: true, result: `daemon for ${parsed.app}` } });
    });
  });
  return new Promise((resolve) => server.listen(path, () => resolve(server)));
}

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "wpe-node-daemon-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("daemon socket path", () => {
  it("is in the runtime folder unless set, and empty turns joining off", () => {
    expect(daemon_socket_path({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/wpe-node/wpe.sock");
    expect(daemon_socket_path({ XDG_RUNTIME_DIR: "/run/user/1000", WPE_NODE_HOST_SOCKET: "/elsewhere.sock" })).toBe("/elsewhere.sock");
    expect(daemon_socket_path({ XDG_RUNTIME_DIR: "/run/user/1000", WPE_NODE_HOST_SOCKET: "" })).toBeNull();
    expect(daemon_socket_path({})).toBeNull();
  });
});

describe("joining the daemon", () => {
  it("attaches the app as a session of the daemon and talks to it there", async () => {
    const seen: unknown[] = [];
    const path = join(folder, "wpe.sock");
    const server = await fake_daemon(path, seen);
    try {
      const link = join_daemon_or_spawn(path, "notes", "Notes", { host: fake_host, environment: process.env });
      await link.ready;
      expect(await link.request({ kind: "execute_javascript", window_id: 1, code: "1" })).toBe("daemon for notes");
      expect(seen[0]).toEqual({ attach: { app: "notes", name: "Notes" } });
      link.stop();
    } finally {
      server.close();
    }
  });

  it("starts a host of the app's own when a socket is left with nobody listening", async () => {
    const path = join(folder, "wpe.sock");
    writeFileSync(path, "");
    const link = join_daemon_or_spawn(path, "notes", "Notes", { host: fake_host, environment: process.env });
    const ready = await link.ready;
    // The fake host started for the app answers with its one display; the daemon stand-in has none.
    expect(ready.displays).toHaveLength(1);
    expect(await link.request({ kind: "execute_javascript", window_id: 1, code: "1" })).toBe(42);
    link.stop();
  });

  it("is ready once connected, and fails plainly when nothing listens", async () => {
    const path = join(folder, "wpe.sock");
    const server = await fake_daemon(path, []);
    try {
      const { shared, connected } = connect_daemon(path);
      await connected;
      await shared.ready;
      shared.stop();
    } finally {
      server.close();
    }
    const { shared } = connect_daemon(join(folder, "missing.sock"));
    await expect(shared.ready).rejects.toThrow();
  });

  it("closes the apps it attached when the daemon goes away", async () => {
    const path = join(folder, "wpe.sock");
    const sockets: Socket[] = [];
    const server = await fake_daemon(path, []);
    server.on("connection", (socket) => sockets.push(socket));
    const link = join_daemon_or_spawn(path, "notes", "Notes", { host: fake_host, environment: process.env });
    await link.ready;
    const exited = new Promise((resolve) => link.once("exit", resolve));
    for (const socket of sockets) socket.destroy();
    server.close();
    await exited;
  });
});
