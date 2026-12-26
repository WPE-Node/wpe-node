/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { bundle_preload, bundle_targets, cache_folder, cached_preload, content_name, find_preloads, prebuilt_path, write_into, write_prebuilt } from "../src/node/preload.ts";

const sample_preload = new URL("./fixtures/sample_app/preload.mjs", import.meta.url).pathname;

describe("preload bundling", () => {
  it("swaps electron for the page's side and leaves no imports", async () => {
    const source = await bundle_preload(sample_preload);

    expect(source).toContain("__wpe_node_receive");
    expect(source).toContain("exposeInMainWorld");
    expect(source).not.toMatch(/^import /m);
  });

  it("uses a build-time bundle while it is newer than the preload, and caches otherwise", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-preload-"));
    const preload = join(folder, "preload.js");
    await writeFile(preload, 'import { ipcRenderer } from "electron"; globalThis.marker = ipcRenderer;');

    const written = await write_prebuilt(preload);
    await writeFile(prebuilt_path(preload), "prebuilt");
    const from_prebuilt = await cached_preload(preload, join(folder, "cache"));
    await utimes(preload, new Date(), new Date(Date.now() + 60_000));
    const from_bundler = await cached_preload(preload, join(folder, "cache"));
    const from_cache = await cached_preload(preload, join(folder, "cache"));

    expect(written).toBe(prebuilt_path(preload));
    expect(from_prebuilt).toBe("prebuilt");
    expect(from_bundler).toContain("marker");
    expect(from_cache).toBe(from_bundler);
  });

  it("finishes every bundle asked for at once, as an app opening several windows does on its first run", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-at-once-"));

    const sources = await Promise.all(Array.from({ length: 5 }, () => cached_preload(sample_preload, join(folder, "cache"))));

    for (const source of sources) expect(source).toContain("exposeInMainWorld");
  });

  it("finds the preloads in electron-vite's out/preload", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-find-"));
    await mkdir(join(folder, "out", "preload"), { recursive: true });
    await writeFile(join(folder, "out", "preload", "index.mjs"), "");
    await writeFile(join(folder, "out", "preload", "index.mjs.wpe-node.js"), "");
    await writeFile(join(folder, "out", "preload", "notes.txt"), "");
    await writeFile(join(folder, "preload.js"), "");

    expect(await find_preloads(folder)).toEqual([join(folder, "out", "preload", "index.mjs")]);
    expect(cache_folder({ XDG_CACHE_HOME: "/cache" })).toBe("/cache/wpe-node/preload");
    expect(await readFile(join(folder, "out", "preload", "index.mjs"), "utf8")).toBe("");
  });

  it("finds an app's preload by its name, never its main or its page's scripts", async () => {
    expect(await find_preloads(dirname(sample_preload))).toEqual([sample_preload]);
  });

  it("looks for preloads by name below the app folder, leaving out node_modules and the main", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-find-"));
    await writeFile(join(folder, "package.json"), JSON.stringify({ main: "dist/preload-main.js" }));
    for (const name of ["dist/preload-main.js", "dist/preload.cjs", "dist/window_preload.mjs", "dist/preloader.js", "dist/renderer.js", "node_modules/lib/preload.js", ".cache/preload.js"]) {
      await mkdir(dirname(join(folder, name)), { recursive: true });
      await writeFile(join(folder, name), "");
    }

    expect(await find_preloads(folder)).toEqual([join(folder, "dist", "preload.cjs"), join(folder, "dist", "window_preload.mjs")]);
  });

  it("takes the preloads an app's package.json declares", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-find-"));
    await writeFile(join(folder, "package.json"), JSON.stringify({ main: "main.js", "wpe-node": { preloads: ["lib/bridge.js", "main.js"] } }));
    await writeFile(join(folder, "preload.js"), "");

    expect(await find_preloads(folder)).toEqual([join(folder, "lib", "bridge.js")]);
  });
});

describe("packaged preloads", () => {
  it("reads a bundle named by the preload's content from the package's folder", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-packaged-"));
    const preload = join(folder, "preload.js");
    await writeFile(preload, "globalThis.packaged = 1;");

    const written = await write_into(join(folder, "bundles"), preload);
    await writeFile(written, "from the package");
    process.env.WPE_NODE_PRELOADS = join(folder, "bundles");
    const source = await cached_preload(preload, join(folder, "cache"));
    delete process.env.WPE_NODE_PRELOADS;

    expect(written).toBe(join(folder, "bundles", content_name("globalThis.packaged = 1;")));
    expect(source).toBe("from the package");
  });
});

describe("bundling an app's preloads", () => {
  it("bundles the rest when one preload or target fails, and reports each failure with its error", async () => {
    const folder = await mkdtemp(join(tmpdir(), "wpe-node-targets-"));
    const empty = await mkdtemp(join(tmpdir(), "wpe-node-targets-"));
    await writeFile(join(folder, "preload-broken.mjs"), 'import { app } from "electron"; app.quit();');
    await writeFile(join(folder, "preload.mjs"), 'import { ipcRenderer } from "electron"; globalThis.probe = ipcRenderer;');
    const lines: string[] = [];
    const errors: string[] = [];

    const failed = await bundle_targets([folder, join(folder, "missing.js"), empty], join(folder, "bundles"), { log: (line) => lines.push(line), error: (line) => errors.push(line) });

    expect(failed).toBe(2);
    expect(lines).toEqual([join(folder, "bundles", content_name(await readFile(join(folder, "preload.mjs"), "utf8")))]);
    expect(errors[0]).toMatch(new RegExp(`^wpe-node: could not bundle ${join(folder, "preload-broken.mjs")}: .*No matching export`, "s"));
    expect(errors.slice(1)).toEqual([
      expect.stringMatching(new RegExp(`^wpe-node: could not read ${join(folder, "missing.js")}: ENOENT`)),
      `wpe-node: no preloads found in ${empty}`,
      "wpe-node: 2 of 3 preloads failed to bundle",
    ]);
  });
});
