/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { SharedHost } from "../src/node/host_link.ts";
import { app_info, has_host, host, process_control, shared_backend, use_backend } from "../src/node/runtime.ts";
import type { HostMessage, MainMessage } from "../src/shared/protocol.ts";

const fake_host = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));

async function started_host(log_file?: string): Promise<SharedHost> {
  const shared = new SharedHost({ host: fake_host, environment: { ...process.env, FAKE_HOST_LOG: log_file ?? "" } });
  await shared.ready;
  return shared;
}

function events_of(link: ReturnType<SharedHost["link"]>): HostMessage[] {
  const messages: HostMessage[] = [];
  link.on("message", (message: HostMessage) => messages.push(message));
  return messages;
}

const load = (window_id: number, url: string): MainMessage => ({ type: "window", window_id, command: { kind: "load_url", url } });

describe("SharedHost", () => {
  it("gives each attached app a session of its own, ready on its own", async () => {
    const shared = await started_host();
    const tasks = shared.link("notes", "Notes");
    const fitness = shared.link("photos", "Photos");

    const [tasks_ready, fitness_ready] = await Promise.all([tasks.ready, fitness.ready]);

    expect(tasks_ready.system_dark).toBe(true);
    expect(fitness_ready.displays).toHaveLength(1);
    shared.stop();
  });

  it("keeps two apps' windows apart even when they use the same window id", async () => {
    const shared = await started_host();
    const tasks = shared.link("notes", "Notes");
    const fitness = shared.link("photos", "Photos");
    const tasks_events = events_of(tasks);
    const fitness_events = events_of(fitness);
    await Promise.all([tasks.ready, fitness.ready]);

    tasks.send(load(1, "app://tasks"));
    await vi.waitFor(() => expect(tasks_events).toHaveLength(2));

    expect(tasks_events[0]).toMatchObject({ type: "window_event", window_id: 1, event: { kind: "did_finish_load", url: "app://tasks" } });
    expect(fitness_events).toEqual([]);
    shared.stop();
  });

  it("answers each app's requests to that app, though their request ids are the same", async () => {
    const shared = await started_host();
    const tasks = shared.link("notes", "Notes");
    const fitness = shared.link("photos", "Photos");

    const [tasks_answer, fitness_answer] = await Promise.all([
      tasks.request<string>({ kind: "read_clipboard" }),
      fitness.request<number>({ kind: "message_box", window_id: null, type: "info", message: "Hi", buttons: [], default_id: 0 }),
    ]);

    expect(tasks_answer).toBe("copied");
    expect(fitness_answer).toBe(1);
    shared.stop();
  });

  it("wraps each app's messages with its id, and detaches an app that stops without ending the host", async () => {
    const log_file = join(await mkdtemp(join(tmpdir(), "wpe-node-shared-")), "host.log");
    const shared = await started_host(log_file);
    const tasks = shared.link("notes", "Notes");
    const fitness = shared.link("photos", "Photos");
    const tasks_exit = new Promise<unknown[]>((resolve) => tasks.once("exit", (...details: unknown[]) => resolve(details)));
    await Promise.all([tasks.ready, fitness.ready]);

    tasks.stop();
    expect(await tasks_exit).toEqual([0, null]);
    const still_answering = await fitness.request<string>({ kind: "read_clipboard" });

    const lines = (await readFile(log_file, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(still_answering).toBe("copied");
    expect(lines).toContainEqual({ attach: { app: "notes", name: "Notes" } });
    expect(lines).toContainEqual({ app: "notes", message: { type: "quit" } });
    expect(lines).toContainEqual({ detach: "notes" });
    shared.stop();
  });

  it("tells an app runner as apps attach and detach, and when the host is gone", async () => {
    const shared = await started_host();
    const events: unknown[][] = [];
    shared.on("app-attached", (...args: unknown[]) => events.push(["attached", ...args]));
    shared.on("app-detached", (...args: unknown[]) => events.push(["detached", ...args]));
    const exited = new Promise((resolve) => shared.once("exit", (code: number | null) => resolve(code)));
    const notes = shared.link("notes", "Notes");
    const music = shared.link("music", "Music");
    await Promise.all([notes.ready, music.ready]);
    notes.stop();
    void music.request({ kind: "fake_exit" } as never).catch(() => undefined);

    expect(await exited).toBe(3);
    expect(events).toEqual([["attached", "notes", "Notes"], ["attached", "music", "Music"], ["detached", "notes"]]);
  });

  it("refuses the same app twice", async () => {
    const shared = await started_host();
    shared.link("notes", "Notes");

    expect(() => shared.link("notes", "Notes")).toThrow("already attached");
    shared.stop();
  });

  it("fails every app's waiting requests when the host stops, and links made afterwards", async () => {
    const shared = await started_host();
    const tasks = shared.link("notes", "Notes");
    await tasks.ready;
    const waiting = tasks.request({ kind: "fake_hang" } as never);
    void tasks.request({ kind: "fake_exit" } as never).catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    await expect(shared.link("music", "Music").ready).rejects.toThrow("stopped before Music was ready");
  });

  it("keeps going when the host stops reading before it exits, and ends every app when it does", async () => {
    const shared = await started_host();
    const tasks = shared.link("notes", "Notes");
    const budget = shared.link("music", "Music");
    await Promise.all([tasks.ready, budget.ready]);
    const budget_exit = new Promise<unknown[]>((resolve) => budget.once("exit", (...details: unknown[]) => resolve(details)));

    const waiting = tasks.request({ kind: "fake_close_input" } as never);
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (let index = 0; index < 20; index++) tasks.send(load(1, "notes://app/"));
    budget.stop();
    shared.link("maps", "Maps").ready.catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    expect(await budget_exit).toEqual([0, null]);
  });

  it("explains a host that stops before it is ready", async () => {
    const shared = new SharedHost({ host: process.execPath, environment: process.env });

    await expect(shared.ready).rejects.toThrow("shared window host stopped before it was ready");
  });
});

describe("shared backend", () => {
  it("links the app to its own session in the shared host, named by its id", async () => {
    const shared = await started_host();
    const exits: number[] = [];

    use_backend(shared_backend(shared, (code) => void exits.push(code)));
    const link = host();
    await link.ready;
    process_control.exit(2);

    expect(has_host()).toBe(true);
    expect(await link.request<string>({ kind: "read_clipboard" })).toBe("copied");
    expect(exits).toEqual([2]);
    expect(app_info.name).toBeTruthy();
    shared.stop();
  });
});
