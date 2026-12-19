/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { hand_to_runner, launch_for, socket_path, type Launch } from "../src/node/handoff.ts";

const folders: string[] = [];
const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function runtime_dir(): string {
  const folder = mkdtempSync(join(tmpdir(), "wpe-node-handoff-"));
  folders.push(folder);
  return folder;
}

// A stand-in for a platform's app runner: it records the launch it gets and answers as `answer` says.
async function fake_runner(runtime: string, answer: (launch: Launch, socket: Socket) => void): Promise<Launch[]> {
  mkdirSync(join(runtime, "wpe-node"), { recursive: true });
  const launches: Launch[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const launch = JSON.parse(buffer.slice(0, newline)) as Launch;
      launches.push(launch);
      answer(launch, socket);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(join(runtime, "wpe-node", "launch.sock"), resolve));
  return launches;
}

const app_launch: Launch = { v: 1, target: "./app", args: ["--flag"], cwd: "/somewhere" };

describe("what the launcher hands over", () => {
  it("names a folder app by its first argument", () => {
    expect(launch_for(["./app", "--flag"], {}, "/somewhere")).toEqual({ ...app_launch, env: {} });
    expect(launch_for([], {}, "/somewhere")).toEqual({ v: 1, target: ".", args: [], cwd: "/somewhere", env: {} });
  });

  it("names a packaged app by its launcher, with every argument the app's own", () => {
    const environment = { WPE_NODE_PACKAGED_APP: "/pkg/lib/app", WPE_NODE_LAUNCHER: "/pkg/bin/app" };
    expect(launch_for(["--flag"], environment, "/here")).toEqual({
      v: 1,
      target: "/pkg/bin/app",
      args: ["--flag"],
      cwd: "/here",
      env: environment,
    });
  });

  it("carries the launcher's environment, its string values only", () => {
    const environment = { LANG: "en_GB.UTF-8", NOTES_PROFILE: "work", UNSET: undefined };
    expect(launch_for(["./app"], environment, "/here").env).toEqual({ LANG: "en_GB.UTF-8", NOTES_PROFILE: "work" });
  });

  it("finds the app runner's socket in the runtime folder", () => {
    expect(socket_path({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/wpe-node/launch.sock");
    expect(socket_path({})).toBeNull();
  });
});

describe("handing an app to an app runner", () => {
  it("runs the app here when there is no session", async () => {
    expect(await hand_to_runner(app_launch, {})).toBeNull();
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime_dir() })).toBeNull();
  });

  it("runs the app here when a session left its socket behind", async () => {
    const runtime = runtime_dir();
    mkdirSync(join(runtime, "wpe-node"));
    writeFileSync(join(runtime, "wpe-node", "launch.sock"), "");
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBeNull();
  });

  it("runs the app here when asked to stand alone", async () => {
    const runtime = runtime_dir();
    const launches = await fake_runner(runtime, (_, socket) => socket.end('{"started":"app"}\n{"ended":0}\n'));
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime, WPE_NODE_STANDALONE: "1" })).toBeNull();
    expect(launches).toEqual([]);
  });

  it("stands for the app until it ends in the runner, and exits as it did", async () => {
    const runtime = runtime_dir();
    const launches = await fake_runner(runtime, (_, socket) => {
      socket.write('{"started":"app"}\n');
      setTimeout(() => socket.end('{"ended":3}\n'), 50);
    });

    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBe(3);
    expect(launches).toEqual([app_launch]);
  });

  it("reads replies split across chunks", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => {
      socket.write('{"star');
      setTimeout(() => socket.write('ted":"app"}\n{"end'), 20);
      setTimeout(() => socket.end('ed":0}\n'), 40);
    });

    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBe(0);
  });

  it("runs the app here when it already runs in the runner", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => socket.end('{"running":true}\n'));
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBeNull();
  });

  it("runs the app here when the runner leaves it to run itself, without waiting for the runner to close", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => void socket.write('{"standalone":true}\n'));
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBeNull();
  });

  it("runs the app here when the runner closes before taking it", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => socket.end());
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBeNull();
  });

  it("fails when the runner goes away while running the app", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => {
      socket.write('{"started":"app"}\n');
      setTimeout(() => socket.destroy(), 20);
    });
    expect(await hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).toBe(1);
  });

  it("reports the runner refusing the app", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => socket.end('{"error":"no package.json"}\n'));
    await expect(hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).rejects.toThrow(
      "The app runner did not run the app: no package.json",
    );
  });

  it("reports a reply that is not JSON", async () => {
    const runtime = runtime_dir();
    await fake_runner(runtime, (_, socket) => socket.end("hello\n"));
    await expect(hand_to_runner(app_launch, { XDG_RUNTIME_DIR: runtime })).rejects.toThrow("not JSON");
  });
});
