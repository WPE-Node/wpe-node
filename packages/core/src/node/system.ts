/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The parts of Electron that reach the desktop: dialogs, the shell, the theme, the screens, power, notifications and the clipboard.
// Each goes to the desktop's platform driver when it has that part (driver.ts), and to the driver for ordinary desktops
// (desktop.ts) otherwise.

import { EventEmitter } from "node:events";

import type { DisplayInfo, FileFilter, HostMessage, Json, Rectangle } from "../shared/protocol.ts";
import { part } from "./desktop.ts";
import { driver, type DriverWindow, type MessageBoxRequest, on_driver_change, type OpenDialogRequest, type PowerEvent, type SaveDialogRequest } from "./driver.ts";
import { has_host, host, host_state, runtime_events } from "./runtime.ts";
import { BrowserWindow } from "./windows.ts";

// ============================================================================
// dialog
// ============================================================================

export interface DialogOptions {
  title?: string;
  defaultPath?: string;
  filters?: FileFilter[];
  properties?: string[];
}

export interface MessageBoxOptions {
  message: string;
  type?: string;
  title?: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
}

// Electron takes an optional window first; this sorts the window from the options.
function window_and_options<Options>(first: BrowserWindow | Options | undefined, second: Options | undefined): [BrowserWindow | null, Options] {
  if (first instanceof BrowserWindow) return [first, second as Options];
  return [null, (first ?? second) as Options];
}

function driver_window(window: BrowserWindow | null): DriverWindow | null {
  return window ? { id: window.id, title: window.getTitle() } : null;
}

function unsupported(name: string): never {
  throw new Error(`This desktop's platform driver has no ${name}; use the asynchronous version.`);
}

function open_request(window: BrowserWindow | null, options: DialogOptions): OpenDialogRequest {
  const properties = options.properties ?? ["openFile"];
  return {
    window: driver_window(window),
    title: options.title,
    default_path: options.defaultPath,
    filters: options.filters ?? [],
    directory: properties.includes("openDirectory"),
    multiple: properties.includes("multiSelections"),
  };
}

function save_request(window: BrowserWindow | null, options: DialogOptions): SaveDialogRequest {
  return { window: driver_window(window), title: options.title, default_path: options.defaultPath, filters: options.filters ?? [] };
}

function message_box_request(window: BrowserWindow | null, options: MessageBoxOptions): MessageBoxRequest {
  return {
    window: driver_window(window),
    type: options.type ?? "none",
    title: options.title,
    message: options.message,
    detail: options.detail,
    buttons: options.buttons ?? [],
    default_id: options.defaultId ?? 0,
  };
}

// A box closed without a button answers with its cancel button: cancelId, else one labelled Cancel or No, else the first.
function chosen_button(response: number, options: MessageBoxOptions): number {
  if (response >= 0) return response;
  if (options.cancelId !== undefined) return options.cancelId;
  const cancel = (options.buttons ?? []).findIndex((label) => /^(cancel|no)$/i.test(label.replace(/&/g, "").trim()));
  return Math.max(0, cancel);
}

export const dialog = {
  async showOpenDialog(first?: BrowserWindow | DialogOptions, second?: DialogOptions): Promise<{ canceled: boolean; filePaths: string[] }> {
    const [window, options = {}] = window_and_options(first, second);
    const paths = await part("dialogs").open(open_request(window, options));
    return { canceled: paths === null, filePaths: paths ?? [] };
  },

  async showSaveDialog(first?: BrowserWindow | DialogOptions, second?: DialogOptions): Promise<{ canceled: boolean; filePath: string }> {
    const [window, options = {}] = window_and_options(first, second);
    const path = await part("dialogs").save(save_request(window, options));
    return { canceled: path === null, filePath: path ?? "" };
  },

  async showMessageBox(first: BrowserWindow | MessageBoxOptions, second?: MessageBoxOptions): Promise<{ response: number; checkboxChecked: boolean }> {
    const [window, options] = window_and_options(first, second);
    const response = await part("dialogs").message_box(message_box_request(window, options));
    return { response: chosen_button(response, options), checkboxChecked: false };
  },

  // Electron's synchronous dialogs block the main process until answered; so do these.
  showOpenDialogSync(first?: BrowserWindow | DialogOptions, second?: DialogOptions): string[] | undefined {
    const [window, options = {}] = window_and_options(first, second);
    const dialogs = part("dialogs");
    if (!dialogs.open_sync) unsupported("dialog.showOpenDialogSync");
    return dialogs.open_sync(open_request(window, options)) ?? undefined;
  },

  showSaveDialogSync(first?: BrowserWindow | DialogOptions, second?: DialogOptions): string {
    const [window, options = {}] = window_and_options(first, second);
    const dialogs = part("dialogs");
    if (!dialogs.save_sync) unsupported("dialog.showSaveDialogSync");
    return dialogs.save_sync(save_request(window, options)) ?? "";
  },

  showMessageBoxSync(first: BrowserWindow | MessageBoxOptions, second?: MessageBoxOptions): number {
    const [window, options] = window_and_options(first, second);
    const dialogs = part("dialogs");
    if (!dialogs.message_box_sync) unsupported("dialog.showMessageBoxSync");
    return chosen_button(dialogs.message_box_sync(message_box_request(window, options)), options);
  },

  // Electron blocks here; this cannot, so it also prints the error for a process about to exit.
  showErrorBox(title: string, content: string): void {
    console.error(`${title}\n${content}`);
    // Not worth starting a window host for, as a process about to exit.
    if (!driver().dialogs && !has_host()) return;
    void part("dialogs").message_box({ window: null, type: "error", title, message: title, detail: content, buttons: ["OK"], default_id: 0 }).catch(() => undefined);
  },

  showCertificateTrustDialog: async (): Promise<void> => {},
};

// ============================================================================
// shell
// ============================================================================

export const shell = {
  async openExternal(url: string): Promise<void> {
    await part("shell").open_external(url);
  },

  // Answers with an empty string, or the reason it failed, as Electron does.
  async openPath(path: string): Promise<string> {
    try {
      await part("shell").open_path(path);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  },

  showItemInFolder(path: string): void {
    void part("shell").show_item_in_folder(path).catch(() => undefined);
  },

  async trashItem(path: string): Promise<void> {
    await part("shell").trash_item(path);
  },

  beep(): void {},

  writeShortcutLink: (): boolean => false,
};

// ============================================================================
// nativeTheme
// ============================================================================

type ThemeSource = "system" | "light" | "dark";

export class NativeTheme extends EventEmitter {
  #source: ThemeSource = "system";
  readonly shouldUseHighContrastColors = false;
  readonly shouldUseInvertedColorScheme = false;
  readonly inForcedColorsMode = false;
  readonly prefersReducedTransparency = false;

  constructor() {
    super();
    runtime_events.on("host_message", (message: { type: string }) => {
      if (message.type === "system_theme" && this.#source === "system") this.emit("updated");
    });
  }

  get themeSource(): ThemeSource {
    return this.#source;
  }

  set themeSource(source: ThemeSource) {
    if (source === this.#source) return;
    this.#source = source;
    if (has_host()) void host().ready.then(() => host().send({ type: "set_theme", source }), () => undefined);
    this.emit("updated");
  }

  get shouldUseDarkColors(): boolean {
    return this.#source === "dark" || (this.#source === "system" && host_state.system_dark);
  }
}

export const nativeTheme = new NativeTheme();

// The source chosen before the host started reaches it once it is ready.
runtime_events.once("window_created", () => {
  if (nativeTheme.themeSource !== "system") void host().ready.then(() => host().send({ type: "set_theme", source: nativeTheme.themeSource }), () => undefined);
});

// ============================================================================
// screen
// ============================================================================

export interface Display {
  id: number;
  label: string;
  bounds: Rectangle;
  workArea: Rectangle;
  size: { width: number; height: number };
  workAreaSize: { width: number; height: number };
  scaleFactor: number;
  rotation: number;
  internal: boolean;
  monochrome: boolean;
  colorDepth: number;
  depthPerComponent: number;
  displayFrequency: number;
  accelerometerSupport: string;
  touchSupport: string;
  detected: boolean;
}

export function to_display(info: DisplayInfo): Display {
  return {
    id: info.id,
    label: `Display ${info.id}`,
    bounds: info.bounds,
    workArea: info.work_area,
    size: { width: info.bounds.width, height: info.bounds.height },
    workAreaSize: { width: info.work_area.width, height: info.work_area.height },
    scaleFactor: info.scale_factor,
    rotation: 0,
    internal: info.is_primary,
    monochrome: false,
    colorDepth: 24,
    depthPerComponent: 8,
    displayFrequency: 60,
    accelerometerSupport: "unknown",
    touchSupport: "unknown",
    detected: true,
  };
}

const fallback_display: DisplayInfo = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, work_area: { x: 0, y: 0, width: 1280, height: 720 }, scale_factor: 1, is_primary: true };

function displays(): Display[] {
  return (host_state.displays.length ? host_state.displays : [fallback_display]).map(to_display);
}

function overlap_area(first: Rectangle, second: Rectangle): number {
  const width = Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  const height = Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
  return width > 0 && height > 0 ? width * height : 0;
}

export class Screen extends EventEmitter {
  constructor() {
    super();
    runtime_events.on("host_message", (message: { type: string }) => {
      if (message.type === "displays") this.emit("display-metrics-changed", {}, this.getPrimaryDisplay(), []);
    });
  }

  getAllDisplays(): Display[] {
    return displays();
  }

  getPrimaryDisplay(): Display {
    const all = displays();
    return all.find((display) => display.internal) ?? (all[0] as Display);
  }

  getDisplayMatching(rectangle: Rectangle): Display {
    const all = displays();
    return all.reduce((best, display) => (overlap_area(display.bounds, rectangle) > overlap_area(best.bounds, rectangle) ? display : best), this.getPrimaryDisplay());
  }

  getDisplayNearestPoint(point: { x: number; y: number }): Display {
    return this.getDisplayMatching({ x: point.x, y: point.y, width: 1, height: 1 });
  }

  getCursorScreenPoint(): { x: number; y: number } {
    return { x: 0, y: 0 };
  }

  screenToDipPoint(point: { x: number; y: number }): { x: number; y: number } {
    return point;
  }

  dipToScreenPoint(point: { x: number; y: number }): { x: number; y: number } {
    return point;
  }
}

export const screen = new Screen();

// ============================================================================
// powerMonitor
// ============================================================================

// Idle and power come from the desktop (logind and UPower on ordinary desktops, through the host daemon).
export class PowerMonitor extends EventEmitter {
  #unsubscribe: (() => void) | null = null;

  constructor() {
    super();
    on_driver_change(() => this.#follow());
    this.#follow();
  }

  get onBatteryPower(): boolean {
    return this.isOnBatteryPower();
  }

  getSystemIdleTime(): number {
    return part("idle").idle_time();
  }

  // Idle once the user has been away for threshold seconds.
  getSystemIdleState(threshold: number): "active" | "idle" | "locked" | "unknown" {
    const idle = part("idle");
    if (idle.locked()) return "locked";
    return idle.idle_time() >= threshold ? "idle" : "active";
  }

  isOnBatteryPower(): boolean {
    return part("power").on_battery();
  }

  // Power events reach this monitor's listeners from whichever driver is installed.
  #follow(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = part("power").subscribe((event: PowerEvent) => this.emit(event));
  }

  getCurrentThermalState(): string {
    return "unknown";
  }
}

export const powerMonitor = new PowerMonitor();

// ============================================================================
// Notification
// ============================================================================

export interface NotificationOptions {
  title?: string;
  body?: string;
  icon?: string | { toPNG?(): unknown };
  silent?: boolean;
  urgency?: "low" | "normal" | "critical";
  actions?: { type: "button"; text: string }[];
}

let next_notification_id = 1;

export class Notification extends EventEmitter {
  title: string;
  body: string;
  readonly icon: string | undefined;
  silent: boolean;
  urgency: "low" | "normal" | "critical";
  actions: { type: "button"; text: string }[];
  readonly #id = next_notification_id++;

  constructor(options: NotificationOptions = {}) {
    super();
    this.title = options.title ?? "";
    this.body = options.body ?? "";
    this.icon = typeof options.icon === "string" ? options.icon : undefined;
    this.silent = options.silent ?? false;
    this.urgency = options.urgency ?? "normal";
    this.actions = options.actions ?? [];
  }

  static isSupported(): boolean {
    return true;
  }

  show(): void {
    part("notifications").show(
        { id: this.#id, title: this.title, body: this.body, icon: this.icon, silent: this.silent, urgency: this.urgency, actions: this.actions.map((action) => action.text) },
        {
          shown: () => this.emit("show"),
          clicked: () => this.emit("click"),
          action: (index) => this.emit("action", {}, index),
          closed: () => this.emit("close"),
          failed: (error) => this.emit("failed", {}, error),
        },
    );
  }

  close(): void {
    part("notifications").close(this.#id);
  }
}

// ============================================================================
// clipboard
// ============================================================================

// Electron reads the clipboard synchronously; this answers with the last text written from this app and fetches the rest in the background.
let clipboard_text = "";

export const clipboard = {
  readText(): string {
    if (has_host()) void host().request<string>({ kind: "read_clipboard" }).then((text) => (clipboard_text = text), () => undefined);
    return clipboard_text;
  },
  writeText(text: string): void {
    clipboard_text = text;
    void host().request({ kind: "write_clipboard", text }).catch(() => undefined);
  },
  clear(): void {
    clipboard.writeText("");
  },
  availableFormats: (): string[] => ["text/plain"],
  readHTML: (): string => "",
  writeHTML: (): void => {},
  readImage: (): unknown => null,
  writeImage: (): void => {},
};

// ============================================================================
// wpeNode: WPE-Node's own, which Electron has no counterpart for
// ============================================================================

// The way to the host module a desktop loads into the daemon, which gives its shell windows (BrowserWindow's
// `wpeNode.shell`) their roles. Its requests and events are the module's own; WPE-Node passes them on unread.
export class WpeNode extends EventEmitter {
  constructor() {
    super();
    runtime_events.on("host_message", (message: HostMessage) => {
      if (message.type === "shell_event") this.emit("shell-event", message.event);
    });
  }

  // Asks the host module; rejects when the daemon has none, or the module refuses.
  async shellRequest(request: { [key: string]: Json }): Promise<Json> {
    return (await host().request({ kind: "shell", request })) as Json;
  }
}

export const wpeNode = new WpeNode();
