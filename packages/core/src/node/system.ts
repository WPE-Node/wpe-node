// The parts of Electron that reach the desktop: dialogs, the shell, the theme, the screens, power, notifications and the clipboard.
// Each goes to the desktop's platform driver when it has that part (driver.ts), and to the host daemon otherwise.

import { EventEmitter } from "node:events";

import type { DisplayInfo, FileFilter, Rectangle } from "../shared/protocol.ts";
import { driver, type DriverWindow, on_driver_change, type PowerEvent } from "./driver.ts";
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
  throw new Error(`WPE-Node has no ${name}; use the asynchronous version.`);
}

export const dialog = {
  async showOpenDialog(first?: BrowserWindow | DialogOptions, second?: DialogOptions): Promise<{ canceled: boolean; filePaths: string[] }> {
    const [window, options = {}] = window_and_options(first, second);
    const properties = options.properties ?? ["openFile"];
    const request = {
      title: options.title,
      default_path: options.defaultPath,
      filters: options.filters ?? [],
      directory: properties.includes("openDirectory"),
      multiple: properties.includes("multiSelections"),
    };
    const dialogs = driver().dialogs;
    const paths = dialogs
      ? await dialogs.open({ window: driver_window(window), ...request })
      : await host().request<string[] | null>({ kind: "open_dialog", window_id: window?.id ?? null, ...request });
    return { canceled: paths === null, filePaths: paths ?? [] };
  },

  async showSaveDialog(first?: BrowserWindow | DialogOptions, second?: DialogOptions): Promise<{ canceled: boolean; filePath: string }> {
    const [window, options = {}] = window_and_options(first, second);
    const request = { title: options.title, default_path: options.defaultPath, filters: options.filters ?? [] };
    const dialogs = driver().dialogs;
    const path = dialogs
      ? await dialogs.save({ window: driver_window(window), ...request })
      : await host().request<string | null>({ kind: "save_dialog", window_id: window?.id ?? null, ...request });
    return { canceled: path === null, filePath: path ?? "" };
  },

  async showMessageBox(first: BrowserWindow | MessageBoxOptions, second?: MessageBoxOptions): Promise<{ response: number; checkboxChecked: boolean }> {
    const [window, options] = window_and_options(first, second);
    const request = {
      type: options.type ?? "none",
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: options.buttons ?? [],
      default_id: options.defaultId ?? 0,
    };
    const dialogs = driver().dialogs;
    const response = dialogs
      ? await dialogs.message_box({ window: driver_window(window), ...request })
      : await host().request<number>({ kind: "message_box", window_id: window?.id ?? null, ...request });
    return { response, checkboxChecked: false };
  },

  // Electron blocks here; this cannot, so it also prints the error for a process about to exit.
  showErrorBox(title: string, content: string): void {
    console.error(`${title}\n${content}`);
    const dialogs = driver().dialogs;
    if (dialogs) void dialogs.message_box({ window: null, type: "error", title, message: title, detail: content, buttons: ["OK"], default_id: 0 }).catch(() => undefined);
    else if (has_host()) void host().request({ kind: "message_box", window_id: null, type: "error", title, message: title, detail: content, buttons: ["OK"], default_id: 0 }).catch(() => undefined);
  },

  showOpenDialogSync: (): never => unsupported("dialog.showOpenDialogSync"),
  showSaveDialogSync: (): never => unsupported("dialog.showSaveDialogSync"),
  showMessageBoxSync: (): never => unsupported("dialog.showMessageBoxSync"),
  showCertificateTrustDialog: async (): Promise<void> => {},
};

// ============================================================================
// shell
// ============================================================================

export const shell = {
  async openExternal(url: string): Promise<void> {
    const desktop = driver().shell;
    if (desktop) await desktop.open_external(url);
    else await host().request({ kind: "open_external", url });
  },

  // Answers with an empty string, or the reason it failed, as Electron does.
  async openPath(path: string): Promise<string> {
    try {
      const desktop = driver().shell;
      if (desktop) await desktop.open_path(path);
      else await host().request({ kind: "open_path", path });
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  },

  showItemInFolder(path: string): void {
    const desktop = driver().shell;
    void (desktop ? desktop.show_item_in_folder(path) : host().request({ kind: "show_item_in_folder", path })).catch(() => undefined);
  },

  async trashItem(path: string): Promise<void> {
    const desktop = driver().shell;
    if (desktop) await desktop.trash_item(path);
    else await host().request({ kind: "trash_item", path });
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

// Without a driver's idle and power parts, the user is never idle and the machine is always on mains power.
export class PowerMonitor extends EventEmitter {
  #unsubscribe: (() => void) | null = null;

  constructor() {
    super();
    on_driver_change(() => this.#follow());
  }

  get onBatteryPower(): boolean {
    return this.isOnBatteryPower();
  }

  getSystemIdleTime(): number {
    return driver().idle?.idle_time() ?? 0;
  }

  // Idle once the user has been away for threshold seconds.
  getSystemIdleState(threshold: number): "active" | "idle" | "locked" | "unknown" {
    const idle = driver().idle;
    if (!idle) return "active";
    if (idle.locked()) return "locked";
    return idle.idle_time() >= threshold ? "idle" : "active";
  }

  isOnBatteryPower(): boolean {
    return driver().power?.on_battery() ?? false;
  }

  // Power events reach this monitor's listeners from whichever driver is installed.
  #follow(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = driver().power?.subscribe((event: PowerEvent) => this.emit(event)) ?? null;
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
    const notifications = driver().notifications;
    if (notifications) {
      notifications.show(
        { id: this.#id, title: this.title, body: this.body, icon: this.icon, silent: this.silent, urgency: this.urgency, actions: this.actions.map((action) => action.text) },
        {
          shown: () => this.emit("show"),
          clicked: () => this.emit("click"),
          action: (index) => this.emit("action", {}, index),
          closed: () => this.emit("close"),
          failed: (error) => this.emit("failed", {}, error),
        },
      );
      return;
    }
    host()
      .request({ kind: "notify", title: this.title, body: this.body, icon: this.icon })
      .then(
        () => this.emit("show"),
        (error: unknown) => this.emit("failed", {}, error instanceof Error ? error.message : String(error)),
      );
  }

  close(): void {
    const notifications = driver().notifications;
    if (notifications) notifications.close(this.#id);
    else this.emit("close");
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
