/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { MessageChannel, Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ProtocolHostLink, SharedHost } from "../src/node/host_link.ts";
import { port_connection, serve_port } from "../src/node/worker_link.ts";

const fake_host = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));
const app_thread = new URL("./fixtures/worker/app_thread.ts", import.meta.url);

async function started_host(): Promise<SharedHost> {
  const shared = new SharedHost({ host: fake_host, environment: process.env });
  await shared.ready;
  return shared;
}

describe("worker link", () => {
  it("speaks to an app's session through a port as the app's own link would", async () => {
    const shared = await started_host();
    const { port1, port2 } = new MessageChannel();
    serve_port(shared.connect("notes", "Notes"), port1);
    const link = new ProtocolHostLink(port_connection(port2), () => "stopped early");

    const ready = await link.ready;
    const answer = await link.request<number>({ kind: "message_box", window_id: null, type: "info", message: "Hi", buttons: [], default_id: 0 });

    expect(ready.system_dark).toBe(true);
    expect(answer).toBe(1);
    const exit = new Promise<unknown[]>((resolve) => link.once("exit", (...details: unknown[]) => resolve(details)));
    link.stop();
    expect(await exit).toEqual([0, null]);
    port1.close();
    shared.stop();
  });

  it("tells the worker's link when the host stops", async () => {
    const shared = await started_host();
    const { port1, port2 } = new MessageChannel();
    serve_port(shared.connect("notes", "Notes"), port1);
    const link = new ProtocolHostLink(port_connection(port2), () => "stopped early");
    await link.ready;

    const waiting = link.request({ kind: "fake_hang" } as never);
    void link.request({ kind: "fake_exit" } as never).catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    port1.close();
  });

  it("runs an app's main code in a real worker against the shared host", async () => {
    const shared = await started_host();
    const { port1, port2 } = new MessageChannel();
    serve_port(shared.connect("notes", "Notes"), port1);
    const worker = new Worker(app_thread, { workerData: { port: port2 }, transferList: [port2] });

    const reply = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });

    expect(reply).toEqual({ clipboard: "copied" });
    await worker.terminate();
    port1.close();
    shared.stop();
  });
});
