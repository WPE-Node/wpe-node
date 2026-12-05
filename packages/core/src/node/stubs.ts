// Electron parts with no counterpart in WPE: menus, global shortcuts and the like keep their shape and do nothing. The
// tray is the desktop's to show, through its platform driver (driver.ts) or the one for ordinary desktops (desktop.ts).

import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";

import { part } from "./desktop.ts";
import type { MenuItemSpec, TraySpec } from "./driver.ts";

// ============================================================================
// Menus
// ============================================================================

export interface MenuItemOptions {
  label?: string;
  type?: string;
  role?: string;
  enabled?: boolean;
  visible?: boolean;
  checked?: boolean;
  accelerator?: string;
  click?: (...args: unknown[]) => void;
  submenu?: MenuItemOptions[] | Menu;
  [key: string]: unknown;
}

export class MenuItem {
  readonly label: string;
  readonly type: string;
  enabled: boolean;
  visible: boolean;
  checked: boolean;
  readonly click: ((...args: unknown[]) => void) | undefined;
  readonly submenu: Menu | undefined;

  constructor(options: MenuItemOptions) {
    this.label = options.label ?? "";
    this.type = options.type ?? "normal";
    this.enabled = options.enabled ?? true;
    this.visible = options.visible ?? true;
    this.checked = options.checked ?? false;
    this.click = options.click;
    this.submenu = options.submenu instanceof Menu ? options.submenu : options.submenu ? Menu.buildFromTemplate(options.submenu) : undefined;
  }
}

export class Menu extends EventEmitter {
  readonly items: MenuItem[] = [];

  static buildFromTemplate(template: (MenuItemOptions | MenuItem)[]): Menu {
    const menu = new Menu();
    for (const entry of template) menu.append(entry instanceof MenuItem ? entry : new MenuItem(entry));
    return menu;
  }

  static setApplicationMenu(): void {}

  static getApplicationMenu(): Menu | null {
    return null;
  }

  static sendActionToFirstResponder(): void {}

  append(item: MenuItem): void {
    this.items.push(item);
  }

  insert(position: number, item: MenuItem): void {
    this.items.splice(position, 0, item);
  }

  getMenuItemById(): MenuItem | null {
    return null;
  }

  popup(): void {}

  closePopup(): void {}
}

// ============================================================================
// Tray
// ============================================================================

// Phosh shows no tray, so the icon exists for the app's sake and never appears.
// The desktop's platform driver shows it, when it has a tray part; otherwise it keeps its shape and shows nothing.
let next_tray_id = 1;

function image_path(image: unknown): string | undefined {
  if (typeof image === "string") return image;
  return image instanceof NativeImage ? image.path : undefined;
}

export class Tray extends EventEmitter {
  #destroyed = false;
  readonly #id = next_tray_id++;
  #icon: string | undefined;
  #tooltip = "";
  #title = "";
  #menu: Menu | null = null;
  // The menu items by the ids the driver was given, for its clicks.
  #items = new Map<number, MenuItem>();
  #shown = false;

  constructor(image?: unknown) {
    super();
    this.#icon = image_path(image);
    this.#show();
  }

  setImage(image: unknown): void {
    this.#icon = image_path(image);
    this.#update();
  }

  setPressedImage(): void {}

  setToolTip(tooltip: string): void {
    this.#tooltip = tooltip;
    this.#update();
  }

  setTitle(title: string): void {
    this.#title = title;
    this.#update();
  }

  getTitle(): string {
    return this.#title;
  }

  setContextMenu(menu: Menu | null = null): void {
    this.#menu = menu;
    this.#update();
  }

  popUpContextMenu(): void {}

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.#shown) part("tray").destroy(this.#id);
  }

  isDestroyed(): boolean {
    return this.#destroyed;
  }

  #spec(): TraySpec {
    this.#items.clear();
    let next = 1;
    const convert = (menu: Menu | null | undefined): MenuItemSpec[] =>
      (menu?.items ?? [])
        .filter((item) => item.visible)
        .map((item) => {
          const id = next++;
          this.#items.set(id, item);
          const type = item.submenu ? "submenu" : (["separator", "checkbox", "radio"].includes(item.type) ? item.type : "normal");
          return { id, type: type as MenuItemSpec["type"], label: item.label, enabled: item.enabled, checked: item.checked, submenu: convert(item.submenu) };
        });
    return { id: this.#id, icon: this.#icon, tooltip: this.#tooltip, title: this.#title, menu: convert(this.#menu) };
  }

  #show(): void {
    const tray = part("tray");
    if (this.#destroyed) return;
    this.#shown = true;
    tray.create(this.#spec(), {
      click: () => this.emit("click", {}, { x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0 }),
      right_click: () => this.emit("right-click", {}, { x: 0, y: 0, width: 0, height: 0 }),
      menu_click: (item_id) => this.#menu_click(item_id),
    });
  }

  #update(): void {
    if (this.#destroyed) return;
    if (this.#shown) part("tray").update(this.#spec());
    else this.#show();
  }

  // A checkbox turns over and a radio item is chosen among its neighbours, as in Electron, before its click runs.
  #menu_click(item_id: number): void {
    const item = this.#items.get(item_id);
    if (!item || !item.enabled) return;
    if (item.type === "checkbox") item.checked = !item.checked;
    if (item.type === "radio") {
      const siblings = this.#siblings(this.#menu, item) ?? [];
      for (const sibling of siblings) if (sibling.type === "radio") sibling.checked = sibling === item;
    }
    if (item.type === "checkbox" || item.type === "radio") this.#update();
    item.click?.(item, undefined, {});
  }

  #siblings(menu: Menu | null | undefined, item: MenuItem): MenuItem[] | null {
    if (!menu) return null;
    if (menu.items.includes(item)) return menu.items;
    for (const entry of menu.items) {
      const found = this.#siblings(entry.submenu, item);
      if (found) return found;
    }
    return null;
  }
}

// ============================================================================
// nativeImage
// ============================================================================

export class NativeImage {
  readonly path: string | undefined;

  constructor(path?: string) {
    this.path = path;
  }

  resize(): NativeImage {
    return this;
  }

  crop(): NativeImage {
    return this;
  }

  isEmpty(): boolean {
    return !this.path;
  }

  getSize(): { width: number; height: number } {
    return { width: 0, height: 0 };
  }

  setTemplateImage(): void {}

  toPNG(): Buffer {
    try {
      return this.path ? readFileSync(this.path) : Buffer.alloc(0);
    } catch {
      return Buffer.alloc(0);
    }
  }

  toDataURL(): string {
    return `data:image/png;base64,${this.toPNG().toString("base64")}`;
  }
}

export const nativeImage = {
  createFromPath: (path: string) => new NativeImage(path),
  createEmpty: () => new NativeImage(),
  createFromBuffer: () => new NativeImage(),
  createFromDataURL: () => new NativeImage(),
};

// ============================================================================
// Others
// ============================================================================

export const globalShortcut = {
  register: (): boolean => false,
  registerAll: (): void => {},
  isRegistered: (): boolean => false,
  unregister: (): void => {},
  unregisterAll: (): void => {},
};

export const crashReporter = {
  start: (): void => {},
  getLastCrashReport: (): null => null,
  getUploadedReports: (): unknown[] => [],
  addExtraParameter: (): void => {},
};

export const autoUpdater = Object.assign(new EventEmitter(), {
  setFeedURL: (): void => {},
  getFeedURL: (): string => "",
  checkForUpdates: (): void => {},
  quitAndInstall: (): void => {},
});

export const systemPreferences = {
  getAccentColor: (): string => "3584e4ff",
  getColor: (): string => "#000000",
  getMediaAccessStatus: (): string => "granted",
  askForMediaAccess: async (): Promise<boolean> => true,
  getAnimationSettings: () => ({ shouldRenderRichAnimation: true, scrollAnimationsEnabledBySystem: true, prefersReducedMotion: false }),
  on: (): void => {},
};

export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  encryptString: (): never => {
    throw new Error("WPE-Node has no safeStorage.");
  },
  decryptString: (): never => {
    throw new Error("WPE-Node has no safeStorage.");
  },
};

export const contentTracing = {};

export const inAppPurchase = {};
