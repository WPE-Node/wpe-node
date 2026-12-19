/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";

import { compile_cache_folder, find_app, use_compile_cache, use_working_directory } from "../src/node/cli.ts";

const run = promisify(execFile);
const cli = new URL("../src/node/cli.ts", import.meta.url).pathname;

describe("find_app", () => {
  it("starts a folder at its main, a folder main at its index, and a file at itself", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-app-"));
    await writeFile(join(folder, "package.json"), JSON.stringify({ main: "out/main" }));
    await mkdir(join(folder, "out", "main"), { recursive: true });

    expect(find_app(folder)).toEqual({ app_path: folder, main: join(folder, "out", "main", "index.js") });
    expect(find_app(join(folder, "package.json"))).toEqual({ app_path: folder, main: join(folder, "package.json") });
  });
});

describe("wpe-node command", () => {
  it("runs a plain script when asked to run as node", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-node-"));
    const script = join(folder, "script.mjs");
    await writeFile(script, "console.log(JSON.stringify(process.argv.slice(2)))");

    const { stdout } = await run(process.execPath, [cli, script, "one"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });

    expect(JSON.parse(stdout)).toEqual(["one"]);
  });

  it("runs an app's main with electron answered by WPE-Node", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-main-"));
    await writeFile(join(folder, "package.json"), JSON.stringify({ name: "probe", version: "2.0.0", main: "main.mjs" }));
    await writeFile(join(folder, "main.mjs"), 'import { app } from "electron"; console.log(JSON.stringify([app.getName(), app.getVersion(), process.versions.electron, process.type])); app.exit(0);');

    const { stdout } = await run(process.execPath, [cli, folder]);

    expect(JSON.parse(stdout)).toEqual(["probe", "2.0.0", "45.0.0", "browser"]);
  });

  it("bundles an app's preloads at build time", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-bundle-"));
    await mkdir(join(folder, "out", "preload"), { recursive: true });
    await writeFile(join(folder, "out", "preload", "index.mjs"), 'import { contextBridge } from "electron"; contextBridge.exposeInMainWorld("probe", {});');

    const { stdout } = await run(process.execPath, [cli, "--bundle", folder]);

    expect(stdout.trim()).toBe(join(folder, "out", "preload", "index.mjs.wpe-node.js"));
    expect(await readFile(stdout.trim(), "utf8")).toContain("exposeInMainWorld");
  });
  it("bundles an app's preload and not its main or its page's scripts", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-bundle-"));
    await cp(new URL("./fixtures/sample_app", import.meta.url).pathname, folder, { recursive: true });

    const { stdout } = await run(process.execPath, [cli, "--bundle", folder]);

    expect(stdout.trim()).toBe(join(folder, "preload.mjs.wpe-node.js"));
    expect((await readdir(folder)).filter((name) => name.endsWith(".wpe-node.js"))).toEqual(["preload.mjs.wpe-node.js"]);
  });

  it("bundles every preload when one fails, says which failed and why, and exits with 1", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-bundle-"));
    await writeFile(join(folder, "preload-broken.mjs"), 'import { app } from "electron"; app.quit();');
    await writeFile(join(folder, "preload.mjs"), 'import { contextBridge } from "electron"; contextBridge.exposeInMainWorld("probe", {});');

    const failure = await run(process.execPath, [cli, "--bundle", folder]).then(() => null, (error: { code: number; stdout: string; stderr: string }) => error);

    expect(failure?.code).toBe(1);
    expect(failure?.stdout.trim()).toBe(join(folder, "preload.mjs.wpe-node.js"));
    expect(failure?.stderr).toContain(`could not bundle ${join(folder, "preload-broken.mjs")}`);
    expect(failure?.stderr).toContain('No matching export in');
    expect(failure?.stderr).toContain("1 of 2 preloads failed");
    expect(await readFile(join(folder, "preload.mjs.wpe-node.js"), "utf8")).toContain("exposeInMainWorld");
  });
});

describe("wpe-node --bundle-into", () => {
  it("bundles an app's preloads into a folder named by content", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-into-"));
    await writeFile(join(folder, "preload.js"), 'import { ipcRenderer } from "electron"; globalThis.probe = ipcRenderer;');

    const { stdout } = await run(process.execPath, [cli, "--bundle-into", join(folder, "bundles"), join(folder, "preload.js")]);

    expect(stdout.trim()).toMatch(new RegExp(`^${join(folder, "bundles")}/[0-9a-f]{64}\\.js$`));
  });

  it("runs a packaged app named by its launcher, with only the app's own arguments", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-packaged-"));
    await writeFile(join(folder, "package.json"), JSON.stringify({ name: "packaged", main: "main.mjs" }));
    await writeFile(join(folder, "main.mjs"), 'import { app } from "electron"; console.log(JSON.stringify([app.isPackaged, process.argv.slice(1)])); app.exit(0);');

    const { stdout } = await run(process.execPath, [cli, "--open"], { env: { ...process.env, WPE_NODE_PACKAGED_APP: folder } });

    expect(JSON.parse(stdout)).toEqual([true, ["--open"]]);
  });
});

describe("an app's working directory", () => {
  it("is the folder it was launched from, in a worker too, where only process.cwd() can follow it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-cwd-"));
    await writeFile(join(folder, "marker"), "");
    const worker = new Worker(new URL("./fixtures/worker/cwd_thread.ts", import.meta.url), { workerData: { cwd: folder } });
    const seen = await new Promise<{ cwd: string; resolved: string; marker_found: boolean }>((done, fail) => {
      worker.once("message", done);
      worker.once("error", fail);
    });
    await worker.terminate();

    expect(seen.cwd).toBe(folder);
    expect(seen.resolved).toBe(join(folder, "notes.txt"));
    // A relative path given to fs straight still reaches the process's own folder.
    expect(seen.marker_found).toBe(false);
  });

  it("is changed for the whole process in the main thread", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-cwd-"));
    const before = process.cwd();
    try {
      use_working_directory(folder);
      expect(process.cwd()).toBe(folder);
    } finally {
      process.chdir(before);
    }
  });

  it("answers process.cwd() with it where the process's cannot change", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-cwd-"));
    const before = process.cwd();
    const original = process.cwd;
    try {
      use_working_directory(folder, false);
      expect(process.cwd()).toBe(folder);
      expect(original.call(process)).toBe(before);
    } finally {
      process.cwd = original;
    }
  });
});

describe("the compile cache", () => {
  it("is in the folder given, or under the cache folder, or off when asked", () => {
    expect(compile_cache_folder({ NODE_COMPILE_CACHE: "/var/cache/apps" })).toBe("/var/cache/apps");
    expect(compile_cache_folder({ XDG_CACHE_HOME: "/home/someone/.cache" })).toBe("/home/someone/.cache/wpe-node/compile-cache");
    expect(compile_cache_folder({ WPE_NODE_COMPILE_CACHE: "0", NODE_COMPILE_CACHE: "/var/cache/apps" })).toBeNull();
    // Turned off, it leaves this process's cache alone.
    expect(() => use_compile_cache({ WPE_NODE_COMPILE_CACHE: "0" })).not.toThrow();
  });

  // Vitest turns the cache off (NODE_DISABLE_COMPILE_CACHE) while it measures coverage, as it does in CI.
  it("is turned on for the process", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-cache-"));
    const script = `import module from "node:module"; import { use_compile_cache } from ${JSON.stringify(cli)};
      use_compile_cache({ NODE_COMPILE_CACHE: ${JSON.stringify(folder)} }); console.log(module.getCompileCacheDir?.() ?? "");`;
    const { NODE_COMPILE_CACHE: _cache, NODE_DISABLE_COMPILE_CACHE: _disabled, ...environment } = process.env;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], { env: environment });
    expect(stdout.trim().startsWith(folder)).toBe(true);
  });
});
