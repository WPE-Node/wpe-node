/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The platform driver: what the electron module asks of the desktop it runs on, beyond windows and pages (which the
// host daemon draws). A desktop installs one with `use_driver` before the app starts; each group it leaves out is
// answered by the core's driver for ordinary desktops (desktop.ts).
//
// The core's own driver (desktop.ts) answers on ordinary Linux desktops. A desktop shell built on WPE-Node installs its
// own for the parts it answers itself, such as notifications and tray rows in its own panels.

import type { FileFilter } from "../shared/protocol.ts";

// ============================================================================
// Shapes
// ============================================================================

// The window a call is made for, so a dialog can be attached to it; null for none.
export interface DriverWindow {
  id: number;
  title: string;
}

export interface OpenDialogRequest {
  window: DriverWindow | null;
  title?: string;
  default_path?: string;
  filters: FileFilter[];
  directory: boolean;
  multiple: boolean;
}

export interface SaveDialogRequest {
  window: DriverWindow | null;
  title?: string;
  default_path?: string;
  filters: FileFilter[];
}

export interface MessageBoxRequest {
  window: DriverWindow | null;
  type: string;
  title?: string;
  message: string;
  detail?: string;
  buttons: string[];
  default_id: number;
}

export interface NotificationSpec {
  // Unique among this app's notifications while it runs.
  id: number;
  title: string;
  body: string;
  icon?: string;
  silent: boolean;
  urgency: "low" | "normal" | "critical";
  // Buttons, by their text; `action` reports the index of the one chosen.
  actions: string[];
}

export interface NotificationEvents {
  shown(): void;
  clicked(): void;
  action(index: number): void;
  closed(): void;
  failed(error: string): void;
}

export interface MenuItemSpec {
  // Unique within its menu tree; `menu_click` reports it.
  id: number;
  type: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  label: string;
  enabled: boolean;
  checked: boolean;
  submenu: MenuItemSpec[];
}

export interface TraySpec {
  // Unique among this app's tray items while it runs.
  id: number;
  // A PNG file.
  icon?: string;
  tooltip: string;
  title: string;
  menu: MenuItemSpec[];
}

export interface TrayEvents {
  click(): void;
  right_click(): void;
  menu_click(item_id: number): void;
}

export interface LoginItemSettings {
  open_at_login: boolean;
  args: string[];
}

export interface BadgeSpec {
  // 0 takes the count off.
  count: number;
  // The app's desktop file, such as notes.desktop; null for an app with no name to find one by.
  desktop_file: string | null;
}

export type PowerEvent = "suspend" | "resume" | "lock-screen" | "unlock-screen" | "on-ac" | "on-battery" | "shutdown";

// ============================================================================
// The driver
// ============================================================================

export interface PlatformDriver {
  dialogs?: {
    // The paths chosen, or null when cancelled.
    open(request: OpenDialogRequest): Promise<string[] | null>;
    save(request: SaveDialogRequest): Promise<string | null>;
    // The index of the button chosen.
    message_box(request: MessageBoxRequest): Promise<number>;
    // The same, answered before returning, for Electron's synchronous dialogs; a driver without them makes those throw.
    open_sync?(request: OpenDialogRequest): string[] | null;
    save_sync?(request: SaveDialogRequest): string | null;
    message_box_sync?(request: MessageBoxRequest): number;
  };
  shell?: {
    open_external(url: string): Promise<void>;
    open_path(path: string): Promise<void>;
    show_item_in_folder(path: string): Promise<void>;
    trash_item(path: string): Promise<void>;
  };
  notifications?: {
    show(spec: NotificationSpec, events: NotificationEvents): void;
    close(id: number): void;
  };
  tray?: {
    create(spec: TraySpec, events: TrayEvents): void;
    // The whole spec again, with what changed.
    update(spec: TraySpec): void;
    destroy(id: number): void;
  };
  // The count on the app's icon. A desktop takes it off itself when the app ends, however it ends.
  badge?: {
    // Whether the count can be shown, answered at once as in Electron; the same count may come again and again.
    set(badge: BadgeSpec): boolean;
  };
  // Starting the app when the user logs in. Electron asks for these synchronously.
  login_items?: {
    get(): LoginItemSettings;
    set(settings: LoginItemSettings): void;
  };
  idle?: {
    // Seconds since the user last used the keyboard or pointer.
    idle_time(): number;
    locked(): boolean;
  };
  power?: {
    on_battery(): boolean;
    // Calls listener for each power event until the returned function is called.
    subscribe(listener: (event: PowerEvent) => void): () => void;
  };
}

let current: PlatformDriver = {};
const listeners = new Set<() => void>();

// Installs the desktop's driver. Parts of the electron module that already started (a power listener, a tray) move
// to it.
export function use_driver(driver: PlatformDriver): void {
  current = driver;
  for (const listener of listeners) listener();
}

export function driver(): PlatformDriver {
  return current;
}

// Calls listener whenever a new driver is installed.
export function on_driver_change(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
