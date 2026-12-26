/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Bundles an app's preload into one script the page runs before its own, with the electron module swapped for the page's side of WPE-Node.

import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const page_electron = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../page/electron.ts" : "../page/electron.js", import.meta.url));
const electron_names = new Set(["electron", "electron/renderer", "electron/common"]);
const node_names = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

export function cache_folder(environment: NodeJS.ProcessEnv = process.env): string {
  return join(environment.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "wpe-node", "preload");
}

// ============================================================================
// Bundling
// ============================================================================

// esbuild-wasm starts a node found by name, so the Node that runs WPE-Node is put first on the path while it starts.
function with_own_node_on_path<Result>(start: () => Result): Result {
  const own_node = process.env.WPE_NODE_NODE ?? process.execPath;
  const saved_path = process.env.PATH;
  process.env.PATH = [dirname(own_node), saved_path].filter(Boolean).join(delimiter);
  try {
    return start();
  } finally {
    process.env.PATH = saved_path;
  }
}

// The bundles being made now, which share the bundler's one helper process.
let bundling = 0;

export async function bundle_preload(preload_path: string): Promise<string> {
  const esbuild = await import("esbuild-wasm");
  // The bundler's helper process holds hundreds of megabytes, which a phone needs back, whether or not the bundle was made; stopping it ends every bundle under way, so only the last one does.
  bundling += 1;
  const result = await with_own_node_on_path(() => esbuild.build({
    entryPoints: [preload_path],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
    plugins: [
      {
        name: "wpe-node-electron",
        setup(build) {
          build.onResolve({ filter: /^electron(\/.*)?$/ }, (args) => (electron_names.has(args.path) ? { path: page_electron } : undefined));
          build.onResolve({ filter: /.*/ }, (args) => (node_names.has(args.path) ? { path: args.path, external: true } : undefined));
        },
      },
    ],
  })).finally(() => {
    bundling -= 1;
    return bundling === 0 ? esbuild.stop() : undefined;
  });
  return result.outputFiles[0]?.text ?? "";
}

// ============================================================================
// Cache
// ============================================================================

// The bundle `wpe-node --bundle` writes beside a preload at build time.
export function prebuilt_path(preload_path: string): string {
  return `${preload_path}.wpe-node.js`;
}

export async function write_prebuilt(preload_path: string): Promise<string> {
  const output = prebuilt_path(preload_path);
  await writeFile(output, await bundle_preload(preload_path));
  return output;
}

// A packaged app's preloads cannot have files beside them, so its package keeps their bundles in a folder of their own, named by content.
export function content_name(source: string): string {
  return `${createHash("sha256").update(source).digest("hex")}.js`;
}

export async function write_into(folder: string, preload_path: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  const output = join(folder, content_name(await readFile(preload_path, "utf8")));
  await writeFile(output, await bundle_preload(preload_path));
  return output;
}

// Bundling is slow on a phone, so a build-time bundle is used when it is current, and otherwise each bundle is cached by the preload's path, size and change time.
export async function cached_preload(preload_path: string, cache = cache_folder()): Promise<string> {
  const details = await stat(preload_path);
  const prebuilt = await stat(prebuilt_path(preload_path)).catch(() => null);
  if (prebuilt && prebuilt.mtimeMs >= details.mtimeMs) return readFile(prebuilt_path(preload_path), "utf8");
  const packaged_folder = process.env.WPE_NODE_PRELOADS;
  if (packaged_folder) {
    const packaged = await readFile(join(packaged_folder, content_name(await readFile(preload_path, "utf8"))), "utf8").catch(() => null);
    if (packaged !== null) return packaged;
  }
  const runtime = await stat(page_electron);
  const key = createHash("sha256").update(`${preload_path}\n${details.size}\n${details.mtimeMs}\n${runtime.mtimeMs}`).digest("hex");
  const cache_file = join(cache, `${key}.js`);
  try {
    return await readFile(cache_file, "utf8");
  } catch {
    const source = await bundle_preload(preload_path);
    try {
      await mkdir(cache, { recursive: true });
      await writeFile(cache_file, source);
    } catch {
      // An unwritable cache only means bundling again next time.
    }
    return source;
  }
}

// ============================================================================
// Finding an app's preloads
// ============================================================================

interface Manifest {
  main?: string;
  "wpe-node"?: { preloads?: string[] };
}

const script = /\.(c|m)?js$/;
// A preload's file name says so: preload.js, preload.cjs, main_window.preload.mjs, window-preload.js; not preloader.js.
const preload_name = /(^|[._-])preload([._-]|$)/i;

async function read_manifest(folder: string): Promise<Manifest> {
  return readFile(join(folder, "package.json"), "utf8").then((text) => JSON.parse(text) as Manifest, () => ({}));
}

// The app's main, as the command finds it: a preload never runs the main process's code.
async function main_of(folder: string, manifest: Manifest): Promise<string> {
  const main = resolve(folder, manifest.main ?? "index.js");
  return (await stat(main).then((details) => details.isDirectory(), () => false)) ? join(main, "index.js") : main;
}

async function scripts_in(folder: string, wanted: (name: string) => boolean, deep: boolean): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = join(folder, entry.name);
    if (deep && entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) found.push(...(await scripts_in(path, wanted, deep)));
    else if (entry.isFile() && script.test(entry.name) && !entry.name.endsWith(".wpe-node.js") && wanted(entry.name)) found.push(path);
  }
  return found.sort();
}

// The preloads of an app folder, which are what its windows name in webPreferences.preload, found without running the app:
// those its package.json lists under "wpe-node": { "preloads": [...] }; otherwise the scripts in electron-vite's out/preload;
// otherwise the scripts below the folder (outside node_modules and dot folders) whose name says preload. Never the app's main.
export async function find_preloads(folder: string): Promise<string[]> {
  const manifest = await read_manifest(folder);
  const main = await main_of(folder, manifest);
  const declared = manifest["wpe-node"]?.preloads;
  const preload_folder = join(folder, "out", "preload");
  const found = declared
    ? declared.map((path) => resolve(folder, path))
    : (await stat(preload_folder).then((details) => details.isDirectory(), () => false))
      ? await scripts_in(preload_folder, () => true, false)
      : await scripts_in(folder, (name) => preload_name.test(name.replace(script, "")), true);
  return found.filter((path) => path !== main);
}

export interface BundleOutput {
  log(line: string): void;
  error(line: string): void;
}

// Bundles the preloads of each app folder given, or each preload file given as it is, beside each preload or into a folder.
// Each is bundled on its own: one that fails is reported with its error and the rest are still bundled. Answers how many failed.
export async function bundle_targets(targets: string[], into?: string, output: BundleOutput = console): Promise<number> {
  let tried = 0;
  let failed = 0;
  const fail = (path: string, doing: string, error: unknown) => {
    failed += 1;
    output.error(`wpe-node: could not ${doing} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  };
  for (const target of targets) {
    const path = resolve(target);
    let preloads: string[];
    try {
      preloads = (await stat(path)).isDirectory() ? await find_preloads(path) : [path];
    } catch (error) {
      tried += 1;
      fail(path, "read", error);
      continue;
    }
    if (!preloads.length) output.error(`wpe-node: no preloads found in ${path}`);
    for (const preload of preloads) {
      tried += 1;
      try {
        output.log(into ? await write_into(into, preload) : await write_prebuilt(preload));
      } catch (error) {
        fail(preload, "bundle", error);
      }
    }
  }
  if (failed) output.error(`wpe-node: ${failed} of ${tried} preloads failed to bundle`);
  return failed;
}
