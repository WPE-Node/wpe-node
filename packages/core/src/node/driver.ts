// The platform driver: what the electron module asks of the desktop it runs on, beyond windows and pages (which the
// host daemon draws). A desktop installs one with `use_driver` before the app starts; each group it leaves out keeps
// the core's own behaviour: dialogs, shell and notifications through the host daemon's desktop portals, and the rest
// answered as a desktop without them would (no tray, no login items, never idle, always on mains power).
//
// The desktop integration module (`@wpe-node/desktop`) is the driver for ordinary Linux desktops. A desktop shell built
// on WPE-Node implements its own, as X-DE-like shells do to show notifications and tray rows in their own panels.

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
