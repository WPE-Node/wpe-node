#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The wpe-node command, which stands where the electron binary would: `wpe-node <app>` runs an app, and with ELECTRON_RUN_AS_NODE it runs a plain script.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import module from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

// The Electron release whose API this version follows.
export const ELECTRON_VERSION = "45.0.0";

// ============================================================================
// Finding the app
// ============================================================================

export interface AppEntry {
  app_path: string;
  main: string;
}

// An app folder starts at its package.json's main, and a file given directly is the main itself.
export function find_app(target: string): AppEntry {
  const path = resolve(target);
  if (existsSync(path) && statSync(path).isFile()) return { app_path: dirname(path), main: path };
  const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as { main?: string };
  const main = resolve(path, manifest.main ?? "index.js");
  return { app_path: path, main: existsSync(main) && statSync(main).isDirectory() ? join(main, "index.js") : main };
}

// ============================================================================
// Running
// ============================================================================

// Node's compiled code for an app's modules, kept between launches: compiling them is most of an app's start on a phone.
// NODE_COMPILE_CACHE picks the folder, or $XDG_CACHE_HOME/wpe-node/compile-cache; WPE_NODE_COMPILE_CACHE=0 turns it off.
export function compile_cache_folder(environment: NodeJS.ProcessEnv = process.env): string | null {
  if (environment.WPE_NODE_COMPILE_CACHE === "0") return null;
  return environment.NODE_COMPILE_CACHE || join(environment.XDG_CACHE_HOME || join(homedir(), ".cache"), "wpe-node", "compile-cache");
}

export function use_compile_cache(environment: NodeJS.ProcessEnv = process.env): void {
  const folder = compile_cache_folder(environment);
  if (folder && module.enableCompileCache) module.enableCompileCache(folder);
}

// Node writes the cache as the process exits, which an app ended by a signal never does; this writes what it has so far.
function keep_compiled(): void {
  module.flushCompileCache?.();
}

async function run_as_node(arguments_given: string[]): Promise<void> {
  const [script, ...rest] = arguments_given;
  if (!script) throw new Error("usage: ELECTRON_RUN_AS_NODE=1 wpe-node <script> [arguments]");
  const script_path = resolve(script);
  process.argv = [process.execPath, script_path, ...rest];
  use_compile_cache();
  await import(pathToFileURL(script_path).href);
  keep_compiled();
}

export interface RunOptions {
  // The folder the app was launched from, such as a hand-off's cwd, which its relative arguments are relative to.
  cwd?: string;
}

// Makes cwd the app's working directory. A worker cannot change the process's, so there only process.cwd() answers
// with it: path.resolve, the app's own arguments and second-instance's workingDirectory follow it, while a relative
// path passed to fs straight still reaches the process's.
export function use_working_directory(cwd: string, main_thread = isMainThread): void {
  const folder = resolve(cwd);
  if (main_thread) process.chdir(folder);
  else process.cwd = () => folder;
}

// A packaged app's launcher names its app in WPE_NODE_PACKAGED_APP and passes only the app's own arguments, as a packaged Electron app's binary does.
export async function run_app(arguments_given: string[], options: RunOptions = {}): Promise<void> {
  if (options.cwd) use_working_directory(options.cwd);
  const packaged_app = process.env.WPE_NODE_PACKAGED_APP;
  const [target = ".", ...rest] = packaged_app ? [packaged_app, ...arguments_given] : arguments_given;
  const entry = find_app(target);
  const launcher = process.env.WPE_NODE_LAUNCHER ?? fileURLToPath(import.meta.url);

  process.env.WPE_NODE_APP_PATH = entry.app_path;
  process.env.WPE_NODE_NODE = process.execPath;
  process.argv = packaged_app ? [launcher, ...rest] : [launcher, target, ...rest];
  process.execPath = launcher;
  (process.versions as Record<string, string>).electron = ELECTRON_VERSION;
  Object.assign(process, { type: "browser", resourcesPath: entry.app_path });

  use_compile_cache();
  const { mark } = await import("./runtime.ts");
  mark("launcher started");
  await import("./register.ts");
  await import(pathToFileURL(entry.main).href);
  keep_compiled();
}

// The command hands the app to a platform's app runner when one listens, and runs the app itself otherwise.
async function launch_app(arguments_given: string[]): Promise<void> {
  const { hand_to_runner, launch_for } = await import("./handoff.ts");
  const code = await hand_to_runner(launch_for(arguments_given, process.env, process.cwd()), process.env);
  if (code !== null) process.exit(code);
  await run_app(arguments_given);
}

// `wpe-node --bundle <app or preload>...` bundles preloads at build time beside each preload, so a phone never bundles at startup;
// `--bundle-into <folder>` puts them in a folder of their own instead, for a package that cannot write beside the app.
// A preload that fails is reported and the rest are still bundled; the command then exits with 1.
async function bundle_preloads(targets: string[], into?: string): Promise<void> {
  const { bundle_targets } = await import("./preload.ts");
  if (await bundle_targets(targets.length ? targets : ["."], into)) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const arguments_given = process.argv.slice(2);
  const run = process.env.ELECTRON_RUN_AS_NODE
    ? run_as_node(arguments_given)
    : arguments_given[0] === "--bundle"
      ? bundle_preloads(arguments_given.slice(1))
      : arguments_given[0] === "--bundle-into"
        ? arguments_given[1]
          ? bundle_preloads(arguments_given.slice(2), arguments_given[1])
          : Promise.reject(new Error("usage: wpe-node --bundle-into <folder> [app or preload]..."))
        : launch_app(arguments_given);
  run.catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
