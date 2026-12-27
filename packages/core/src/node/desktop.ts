/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The platform driver for ordinary Linux desktops, which the core uses for every part a desktop's own driver leaves out.
// The host daemon does what needs the desktop's services, on the session and system buses: dialogs through the XDG
// desktop portal, notifications, tray items as StatusNotifierItems, the count on the app's icon as docks take it, power
// and idle from logind and UPower. Starting at login is an XDG autostart entry, written here.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { HostMessage } from "../shared/protocol.ts";
import { type BadgeSpec, driver, type LoginItemSettings, type NotificationEvents, type PlatformDriver, type PowerEvent, type TrayEvents } from "./driver.ts";
import { app_info, has_host, host, host_request_sync, host_state, runtime_events } from "./runtime.ts";

// ============================================================================
// Tray items
// ============================================================================

const tray_events = new Map<number, TrayEvents>();
let warned_tray = false;
let hearing_trays = false;

// The host's tray events reach each item's listeners; listened for from the first item on.
function hear_trays(): void {
  if (hearing_trays) return;
  hearing_trays = true;
  runtime_events.on("host_message", (message: HostMessage) => {
    if (message.type !== "tray_event") return;
    const events = tray_events.get(message.tray_id);
    if (message.kind === "click") events?.click();
    else if (message.kind === "right_click") events?.right_click();
    else if (message.item_id !== undefined) events?.menu_click(message.item_id);
  });
}

// A desktop with no session bus has no tray; the app keeps working, told once.
function show_tray(tray: Parameters<NonNullable<PlatformDriver["tray"]>["update"]>[0]): void {
  host()
    .request({ kind: "set_tray", tray })
    .catch((error: unknown) => {
      if (warned_tray) return;
      warned_tray = true;
      console.warn(`WPE-Node could not show a tray item: ${error instanceof Error ? error.message : String(error)}`);
    });
}

// ============================================================================
// The count on the app's icon
// ============================================================================

let badge_refused = false;

// The host answers after this has returned, so its refusal, such as for want of a session bus, is told by the next call.
function set_badge({ count, desktop_file }: BadgeSpec): boolean {
  if (desktop_file === null) return false;
  // With no host there is no count to take off.
  if (count === 0 && !has_host()) return true;
  host()
    .request({ kind: "set_badge", desktop_file, count })
    .then(
      () => (badge_refused = false),
      () => (badge_refused = true),
    );
  return !badge_refused;
}

// ============================================================================
// Starting at login
// ============================================================================

// $XDG_CONFIG_HOME/autostart/<app>.desktop, which desktops following the XDG autostart spec start at login.
export function autostart_file(environment: NodeJS.ProcessEnv = process.env): string {
  const config = environment.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "autostart", `${app_info.name.replace(/[^A-Za-z0-9._-]/g, "-")}.desktop`);
}

// What starts the app: its packaged launcher, or the wpe-node command with its folder.
function launch_command(args: string[], environment: NodeJS.ProcessEnv = process.env): string {
  const words = environment.WPE_NODE_LAUNCHER ? [environment.WPE_NODE_LAUNCHER] : ["wpe-node", app_info.app_path];
  return [...words, ...args].map(quote_exec).join(" ");
}

// A word of a desktop entry's Exec line: quoted when it holds anything but plain characters.
function quote_exec(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `"${word.replace(/["`$\\]/g, (character) => `\\${character}`)}"`;
}

function unquote_exec(line: string): string[] {
  const words: string[] = [];
  for (const match of line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)) words.push(match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : (match[2] ?? ""));
  return words;
}

const login_items = {
  get(): LoginItemSettings {
    let text: string;
    try {
      text = readFileSync(autostart_file(), "utf8");
    } catch {
      return { open_at_login: false, args: [] };
    }
    if (/^Hidden\s*=\s*true\s*$/m.test(text)) return { open_at_login: false, args: [] };
    const exec = /^Exec\s*=\s*(.*)$/m.exec(text)?.[1] ?? "";
    const skip = process.env.WPE_NODE_LAUNCHER ? 1 : 2;
    return { open_at_login: true, args: unquote_exec(exec).slice(skip) };
  },

  set(settings: LoginItemSettings): void {
    const file = autostart_file();
    if (!settings.open_at_login) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(join(file, ".."), { recursive: true });
    const entry = ["[Desktop Entry]", "Type=Application", `Name=${app_info.name}`, `Exec=${launch_command(settings.args)}`, "X-GNOME-Autostart-enabled=true", ""];
    writeFileSync(file, entry.join("\n"));
  },
};

// ============================================================================
// The driver
// ============================================================================

// Seconds on the clock logind's idle hints use (CLOCK_MONOTONIC), which process.hrtime reads.
function monotonic_seconds(): number {
  return Number(process.hrtime.bigint() / 1000n) / 1e6;
}

export const desktop_driver: Required<PlatformDriver> = {
  dialogs: {
    open: ({ window, ...request }) => host().request<string[] | null>({ kind: "open_dialog", window_id: window?.id ?? null, ...request }),
    save: ({ window, ...request }) => host().request<string | null>({ kind: "save_dialog", window_id: window?.id ?? null, ...request }),
    message_box: ({ window, ...request }) => host().request<number>({ kind: "message_box", window_id: window?.id ?? null, ...request }),
    // A host of their own answers these, so the app's host goes on drawing while the app waits; the dialog has no
    // parent window, as the portal has no handle for another process's window.
    open_sync: ({ window: _window, ...request }) => host_request_sync<string[] | null>({ kind: "open_dialog", window_id: null, ...request }),
    save_sync: ({ window: _window, ...request }) => host_request_sync<string | null>({ kind: "save_dialog", window_id: null, ...request }),
    message_box_sync: ({ window: _window, ...request }) => host_request_sync<number>({ kind: "message_box", window_id: null, ...request }),
  },

  shell: {
    open_external: async (url) => void (await host().request({ kind: "open_external", url })),
    open_path: async (path) => void (await host().request({ kind: "open_path", path })),
    show_item_in_folder: async (path) => void (await host().request({ kind: "show_item_in_folder", path })),
    trash_item: async (path) => void (await host().request({ kind: "trash_item", path })),
  },

  notifications: (() => {
    const shown = new Map<number, NotificationEvents>();
    let hearing = false;
    // The desktop's clicks, buttons and closing reach each notification's listeners.
    const hear = (): void => {
      if (hearing) return;
      hearing = true;
      runtime_events.on("host_message", (message: HostMessage) => {
        if (message.type !== "notification_event") return;
        const events = shown.get(message.id);
        if (message.kind === "clicked") events?.clicked();
        else if (message.kind === "action") events?.action(message.index ?? 0);
        else {
          events?.closed();
          shown.delete(message.id);
        }
      });
    };
    return {
      show(spec, events) {
        hear();
        shown.set(spec.id, events);
        const { id, title, body, icon, urgency, silent, actions } = spec;
        host()
          .request({ kind: "notify", id, title, body, icon, urgency, silent, actions })
          .then(
            () => events.shown(),
            (error: unknown) => {
              shown.delete(id);
              events.failed(error instanceof Error ? error.message : String(error));
            },
          );
      },
      // The desktop takes it down and then says it closed.
      close(id) {
        if (shown.has(id)) void host().request({ kind: "close_notification", id }).catch(() => undefined);
      },
    };
  })(),

  tray: {
    create(spec, events) {
      hear_trays();
      tray_events.set(spec.id, events);
      show_tray(spec);
    },
    update: (spec) => show_tray(spec),
    destroy(id) {
      tray_events.delete(id);
      if (has_host()) void host().request({ kind: "remove_tray", id }).catch(() => undefined);
    },
  },

  badge: { set: set_badge },

  login_items,

  idle: {
    idle_time: () => (host_state.power.idle ? Math.max(0, Math.floor(monotonic_seconds() - host_state.power.idle_since_us / 1e6)) : 0),
    locked: () => host_state.power.locked,
  },

  power: {
    on_battery: () => host_state.power.on_battery,
    subscribe(listener: (event: PowerEvent) => void) {
      const forward = (message: HostMessage): void => {
        if (message.type === "power_event") listener(message.event);
      };
      runtime_events.on("host_message", forward);
      return () => void runtime_events.off("host_message", forward);
    },
  },
};

// The installed driver's part, or this desktop driver's when it has none.
export function part<Name extends keyof PlatformDriver>(name: Name): Required<PlatformDriver>[Name] {
  return (driver()[name] ?? desktop_driver[name]) as Required<PlatformDriver>[Name];
}
