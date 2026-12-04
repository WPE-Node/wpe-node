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
  const shared = new SharedHost({ gjs: fake_host, environment: { ...process.env, FAKE_HOST_LOG: log_file ?? "" } });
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
    const tasks = shared.link("x-tasks", "X-Tasks");
    const fitness = shared.link("x-fitness", "X-Fitness");

    const [tasks_ready, fitness_ready] = await Promise.all([tasks.ready, fitness.ready]);

    expect(tasks_ready.system_dark).toBe(true);
    expect(fitness_ready.displays).toHaveLength(1);
    shared.stop();
  });

  it("keeps two apps' windows apart even when they use the same window id", async () => {
    const shared = await started_host();
    const tasks = shared.link("x-tasks", "X-Tasks");
    const fitness = shared.link("x-fitness", "X-Fitness");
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
    const tasks = shared.link("x-tasks", "X-Tasks");
    const fitness = shared.link("x-fitness", "X-Fitness");

    const [tasks_answer, fitness_answer] = await Promise.all([
      tasks.request<string>({ kind: "read_clipboard" }),
      fitness.request<number>({ kind: "message_box", window_id: null, type: "info", message: "Hi", buttons: [], default_id: 0 }),
    ]);

    expect(tasks_answer).toBe("copied");
    expect(fitness_answer).toBe(1);
    shared.stop();
  });

  it("wraps each app's messages with its id, and detaches an app that stops without ending the host", async () => {
    const log_file = join(await mkdtemp(join(tmpdir(), "x-webview-shared-")), "host.log");
    const shared = await started_host(log_file);
    const tasks = shared.link("x-tasks", "X-Tasks");
    const fitness = shared.link("x-fitness", "X-Fitness");
    const tasks_exit = new Promise<unknown[]>((resolve) => tasks.once("exit", (...details: unknown[]) => resolve(details)));
    await Promise.all([tasks.ready, fitness.ready]);

    tasks.stop();
    expect(await tasks_exit).toEqual([0, null]);
    const still_answering = await fitness.request<string>({ kind: "read_clipboard" });

    const lines = (await readFile(log_file, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(still_answering).toBe("copied");
    expect(lines).toContainEqual({ attach: { app: "x-tasks", name: "X-Tasks" } });
    expect(lines).toContainEqual({ app: "x-tasks", message: { type: "quit" } });
    expect(lines).toContainEqual({ detach: "x-tasks" });
    shared.stop();
  });

  it("refuses the same app twice", async () => {
    const shared = await started_host();
    shared.link("x-tasks", "X-Tasks");

    expect(() => shared.link("x-tasks", "X-Tasks")).toThrow("already attached");
    shared.stop();
  });

  it("fails every app's waiting requests when the host stops, and links made afterwards", async () => {
    const shared = await started_host();
    const tasks = shared.link("x-tasks", "X-Tasks");
    await tasks.ready;
    const waiting = tasks.request({ kind: "fake_hang" } as never);
    void tasks.request({ kind: "fake_exit" } as never).catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    await expect(shared.link("x-budget", "X-Budget").ready).rejects.toThrow("stopped before X-Budget was ready");
  });

  it("keeps going when the host stops reading before it exits, and ends every app when it does", async () => {
    const shared = await started_host();
    const tasks = shared.link("x-tasks", "X-Tasks");
    const budget = shared.link("x-budget", "X-Budget");
    await Promise.all([tasks.ready, budget.ready]);
    const budget_exit = new Promise<unknown[]>((resolve) => budget.once("exit", (...details: unknown[]) => resolve(details)));

    const waiting = tasks.request({ kind: "fake_close_input" } as never);
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (let index = 0; index < 20; index++) tasks.send(load(1, "x-tasks://app/"));
    budget.stop();
    shared.link("x-media-tracker", "X-Media-Tracker").ready.catch(() => undefined);

    await expect(waiting).rejects.toThrow("The window host stopped.");
    expect(await budget_exit).toEqual([0, null]);
  });

  it("explains a host that stops before it is ready", async () => {
    const shared = new SharedHost({ gjs: process.execPath, environment: process.env });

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
