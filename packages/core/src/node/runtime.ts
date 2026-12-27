/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// What the electron module's parts share: the app's identity, its backend, the window host once started, and what the host last reported.

import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { DisplayInfo, HostMessage, HostRequest, MainMessage, PowerState } from "../shared/protocol.ts";
import { daemon_socket_path, host_environment, join_daemon_or_spawn, rendering_mode, request_once, spawn_host, type HostLink, type RenderingMode, type SharedHost } from "./host_link.ts";

// The desktop's platform driver, which a desktop installs before its apps start (driver.ts).
export { use_driver } from "./driver.ts";
export type { BadgeSpec, DriverWindow, LoginItemSettings, MenuItemSpec, NotificationEvents, NotificationSpec, PlatformDriver, PowerEvent, TrayEvents, TraySpec } from "./driver.ts";

// ============================================================================
// App identity
// ============================================================================

export interface AppInfo {
  app_path: string;
  name: string;
  version: string;
  // The name of the app's desktop file, such as notes.desktop; null for an app with no name to find one by.
  desktop_file: string | null;
}

// A desktop file's name with its .desktop ending, which may be left out; null for a name no file can have.
export function desktop_file_name(name: string | undefined): string | null {
  if (typeof name !== "string" || !/^[^/\p{Cc}]+$/u.test(name) || name === ".desktop") return null;
  return name.endsWith(".desktop") ? name : `${name}.desktop`;
}

// The desktop file Electron takes an app to have when its package.json names none: "My App" has my-app.desktop.
function default_desktop_file(name: string): string | null {
  const slug = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return desktop_file_name(slug);
}

export function read_app_info(app_path: string): AppInfo {
  try {
    const manifest = JSON.parse(readFileSync(join(app_path, "package.json"), "utf8")) as { name?: string; productName?: string; desktopName?: string; version?: string };
    const name = manifest.productName ?? manifest.name;
    return { app_path, name: name ?? "wpe-node-app", version: manifest.version ?? "0.0.0", desktop_file: manifest.desktopName ? desktop_file_name(manifest.desktopName) : default_desktop_file(name ?? "") };
  } catch {
    return { app_path, name: "wpe-node-app", version: "0.0.0", desktop_file: null };
  }
}

export const app_info = read_app_info(process.env.WPE_NODE_APP_PATH ?? process.cwd());

// ============================================================================
// Backend
// ============================================================================

// What runs the app: where its window host comes from and how the app ends. An app is built once and runs on any backend.
export interface Backend {
  start_host(app: AppInfo, rendering: RenderingMode): HostLink;
  exit(code: number): void;
}

// The app runs on its own: it joins the host daemon when the desktop runs one, or else starts a host of its own; quitting
// ends its process.
export const standalone_backend: Backend = {
  start_host: (app, rendering) => {
    const own = { host: process.env.WPE_NODE_HOST ?? "wpe-node-host", environment: host_environment(process.env, rendering, app.name) };
    const socket = daemon_socket_path(process.env);
    return socket && existsSync(socket) ? join_daemon_or_spawn(socket, app.name, app.name, own) : spawn_host(own);
  },
  exit: (code) => void process.exit(code),
};

// The app runs in a window host it shares with other apps, as its session there; exit is how the app ends.
export function shared_backend(shared: SharedHost, exit: (code: number) => void): Backend {
  return { start_host: (app) => shared.link(app.name, app.name), exit };
}

let backend: Backend = standalone_backend;

// Chooses the backend; a desktop that hosts many apps calls this before the app's main code runs.
export function use_backend(chosen: Backend): void {
  if (link) throw new Error("The backend must be chosen before the window host starts.");
  backend = chosen;
}

// ============================================================================
// Ending the process
// ============================================================================

// How quitting ends the app; tests swap it so a quit does not end the test run.
export const process_control = { exit: (code: number): void => backend.exit(code) };

// ============================================================================
// Startup timing
// ============================================================================

const timing_wanted = process.env.WPE_NODE_TIMING === "1";

// With WPE_NODE_TIMING=1, logs how long after the process started each step of startup came.
export function mark(step: string): void {
  if (timing_wanted) console.error(`[wpe-node] ${performance.now().toFixed(0).padStart(6)} ms  ${step}`);
}

// ============================================================================
// Host
// ============================================================================

// Cross-part news, such as the last window closing, which the app part acts on.
export const runtime_events = new EventEmitter();

export const host_state = {
  displays: [] as DisplayInfo[],
  system_dark: false,
  // Mains power, unlocked and never idle until a host says otherwise.
  power: { on_battery: false, locked: false, idle: false, idle_since_us: 0 } as PowerState,
  rendering: rendering_mode(process.env.WPE_NODE_RENDERING) as RenderingMode,
};

let link: HostLink | null = null;

// Orders the host needs before any page loads, such as the app's own URL schemes, sent again to a host started later.
const host_setup: MainMessage[] = [];

export function set_up_host(message: MainMessage): void {
  host_setup.push(message);
  link?.send(message);
}

export function has_host(): boolean {
  return link !== null;
}

// Starts the window host the first time anything needs a window.
export function host(): HostLink {
  if (link) return link;
  mark("starting the window host");
  link = backend.start_host(app_info, host_state.rendering);
  link.ready.then(
    (ready) => {
      mark("window host ready");
      host_state.displays = ready.displays;
      host_state.system_dark = ready.system_dark;
      if (ready.power) host_state.power = ready.power;
    },
    () => undefined,
  );
  link.on("message", (message: HostMessage) => {
    if (message.type === "displays") host_state.displays = message.displays;
    if (message.type === "power_state") {
      const { type: _type, ...power } = message;
      host_state.power = power;
    }
    if (message.type === "system_theme") host_state.system_dark = message.system_dark;
    runtime_events.emit("host_message", message);
  });
  link.on("exit", () => runtime_events.emit("host_exit"));
  for (const message of host_setup) link.send(message);
  return link;
}

// A request answered before this returns, by a host started for it alone, for Electron's synchronous calls.
export function host_request_sync<Result>(request: HostRequest): Result {
  const program = process.env.WPE_NODE_HOST ?? "wpe-node-host";
  return request_once<Result>({ host: program, environment: host_environment(process.env, host_state.rendering, app_info.name) }, request);
}

export function stop_host(): void {
  link?.stop();
}
