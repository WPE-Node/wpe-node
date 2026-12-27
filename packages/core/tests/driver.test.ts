/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import type { BadgeSpec, NotificationEvents, PlatformDriver, PowerEvent, TrayEvents, TraySpec } from "../src/node/runtime.ts";

// ============================================================================
// Setup: the electron module with a desktop's driver installed, and the fake host for what the driver leaves out.
// ============================================================================

const scratch = await mkdtemp(join(tmpdir(), "wpe-node-driver-"));
const host_log = join(scratch, "host.log");
process.env.WPE_NODE_HOST = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));
process.env.FAKE_HOST_LOG = host_log;
process.env.WPE_NODE_APP_PATH = fileURLToPath(new URL("./fixtures/sample_app", import.meta.url));
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.XDG_RUNTIME_DIR = scratch;
process.env.XDG_CACHE_HOME = join(scratch, "cache");

const electron = await import("../src/node/electron.ts");
const { host, use_driver } = await import("../src/node/runtime.ts");
const { app, BrowserWindow, dialog, Menu, nativeImage, Notification, powerMonitor, shell, Tray } = electron;

const calls: unknown[][] = [];
const record = (...call: unknown[]): void => void calls.push(call);
let notification_events: NotificationEvents | null = null;
let tray_events: TrayEvents | null = null;
const tray_specs: TraySpec[] = [];
let power_listener: ((event: PowerEvent) => void) | null = null;
const badges: BadgeSpec[] = [];
let login = { open_at_login: false, args: [] as string[] };

const desktop: PlatformDriver = {
  dialogs: {
    open: async (request) => (record("open", request), ["/home/someone/picked.txt"]),
    save: async (request) => (record("save", request), null),
    message_box: async (request) => (record("message_box", request), 2),
  },
  shell: {
    open_external: async (url) => record("open_external", url),
    open_path: async (path) => {
      if (path === "/missing") throw new Error("No such file");
      record("open_path", path);
    },
    show_item_in_folder: async (path) => record("show_item_in_folder", path),
    trash_item: async (path) => record("trash_item", path),
  },
  notifications: {
    show: (spec, events) => {
      record("notify", spec);
      notification_events = events;
      events.shown();
    },
    close: (id) => record("close_notification", id),
  },
  tray: {
    create: (spec, events) => {
      tray_specs.push(spec);
      tray_events = events;
    },
    update: (spec) => void tray_specs.push(spec),
    destroy: (id) => record("destroy_tray", id),
  },
  badge: {
    // This desktop's icons have no room for a count above 999.
    set: (badge) => {
      badges.push(badge);
      return badge.count < 1000;
    },
  },
  login_items: {
    get: () => login,
    set: (settings) => void (login = settings),
  },
  idle: { idle_time: () => 300, locked: () => false },
  power: {
    on_battery: () => true,
    subscribe: (listener) => {
      power_listener = listener;
      return () => (power_listener = null);
    },
  },
};

beforeAll(async () => {
  app.on("window-all-closed", () => {});
  use_driver(desktop);
  await app.whenReady();
});

async function host_requests(): Promise<string[]> {
  const text = await readFile(host_log, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; request?: { kind: string } }).flatMap((message) => (message.type === "request" && message.request ? [message.request.kind] : []));
}

// ============================================================================
// Tests
// ============================================================================

describe("a desktop's platform driver", () => {
  it("answers dialogs, with the window they are for", async () => {
    const window = new BrowserWindow({ title: "Notes", show: false });
    const opened = await dialog.showOpenDialog(window, { properties: ["openFile", "multiSelections"], filters: [{ name: "Text", extensions: ["txt"] }] });
    const saved = await dialog.showSaveDialog({ defaultPath: "/home/someone/out.csv" });
    const answer = await dialog.showMessageBox(window, { message: "Sure?", buttons: ["No", "Maybe", "Yes"] });

    expect(opened).toEqual({ canceled: false, filePaths: ["/home/someone/picked.txt"] });
    expect(saved).toEqual({ canceled: true, filePath: "" });
    expect(answer.response).toBe(2);
    expect(calls).toContainEqual(["open", { window: { id: window.id, title: "Notes" }, title: undefined, default_path: undefined, filters: [{ name: "Text", extensions: ["txt"] }], directory: false, multiple: true }]);
    expect(calls).toContainEqual(["message_box", expect.objectContaining({ window: { id: window.id, title: "Notes" }, message: "Sure?", buttons: ["No", "Maybe", "Yes"] })]);
    window.destroy();
  });

  it("opens links and files and trashes them, and nothing of it reaches the host", async () => {
    await shell.openExternal("https://example.org");
    expect(await shell.openPath("/home/someone/a.txt")).toBe("");
    expect(await shell.openPath("/missing")).toBe("No such file");
    shell.showItemInFolder("/home/someone/a.txt");
    await shell.trashItem("/home/someone/old.txt");

    expect(calls).toContainEqual(["open_external", "https://example.org"]);
    expect(calls).toContainEqual(["trash_item", "/home/someone/old.txt"]);
    expect(await host_requests()).not.toContain("open_external");
    expect(await host_requests()).not.toContain("open_dialog");
  });

  it("shows notifications and passes their clicks and buttons back", async () => {
    const notification = new Notification({ title: "Done", body: "Exported", urgency: "critical", actions: [{ type: "button", text: "Open" }] });
    const shown = new Promise((resolve) => notification.once("show", resolve));
    const action = new Promise((resolve) => notification.once("action", (_event, index) => resolve(index)));
    const clicked = new Promise((resolve) => notification.once("click", resolve));
    notification.show();
    await shown;
    notification_events?.action(0);
    notification_events?.clicked();
    notification.close();

    expect(await action).toBe(0);
    await clicked;
    expect(calls).toContainEqual(["notify", expect.objectContaining({ title: "Done", body: "Exported", urgency: "critical", actions: ["Open"], silent: false })]);
    expect(calls.some((call) => call[0] === "close_notification")).toBe(true);
  });

  it("shows a tray with its menu, and turns a checkbox over before running its click", () => {
    let clicks = 0;
    const tray = new Tray(nativeImage.createFromPath("/icons/tray.png"));
    tray.setToolTip("Notes");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Show", click: () => clicks++ },
      { type: "separator" },
      { label: "Mute", type: "checkbox", checked: false },
      { label: "Hidden", visible: false },
      { label: "More", submenu: [{ label: "Inner" }] },
    ]));
    const latest = (): TraySpec => tray_specs[tray_specs.length - 1] as TraySpec;
    const tray_clicked = new Promise((resolve) => tray.once("click", resolve));
    tray_events?.click();

    expect(tray_specs[0]).toMatchObject({ icon: "/icons/tray.png", tooltip: "", menu: [] });
    expect(latest().tooltip).toBe("Notes");
    expect(latest().menu.map((item) => [item.type, item.label])).toEqual([["normal", "Show"], ["separator", ""], ["checkbox", "Mute"], ["submenu", "More"]]);
    expect(latest().menu[3]?.submenu.map((item) => item.label)).toEqual(["Inner"]);

    tray_events?.menu_click(latest().menu[0]?.id ?? 0);
    tray_events?.menu_click(latest().menu.find((item) => item.label === "Mute")?.id ?? 0);
    expect(clicks).toBe(1);
    expect(latest().menu.find((item) => item.label === "Mute")?.checked).toBe(true);

    tray.destroy();
    expect(calls).toContainEqual(["destroy_tray", latest().id]);
    return tray_clicked;
  });

  it("puts the count on the app's icon, and says whether it could", async () => {
    expect(app.setBadgeCount(5)).toBe(true);
    expect(app.getBadgeCount()).toBe(5);
    expect(app.setBadgeCount(1000)).toBe(false);
    expect(app.getBadgeCount()).toBe(5);
    expect(app.setBadgeCount(0)).toBe(true);

    expect(app.getBadgeCount()).toBe(0);
    expect(badges).toEqual([5, 1000, 0].map((count) => ({ count, desktop_file: "sample-app.desktop" })));
    expect(await host_requests()).not.toContain("set_badge");
  });

  it("moves the count to a driver installed later, and off the one before", async () => {
    app.badgeCount = 6;
    badges.length = 0;
    use_driver({});
    expect(badges).toEqual([{ count: 0, desktop_file: "sample-app.desktop" }]);
    expect(app.badgeCount).toBe(6);

    badges.length = 0;
    use_driver(desktop);
    expect(badges).toEqual([{ count: 6, desktop_file: "sample-app.desktop" }]);
    await host().request({ kind: "read_clipboard" });
    expect((await host_requests()).filter((kind) => kind === "set_badge")).toHaveLength(2);

    use_driver({ ...desktop, badge: { set: () => false } });
    expect(app.badgeCount).toBe(0);
    use_driver(desktop);
  });

  it("gives the count to a new driver although the one before fails to take it off", () => {
    let is_gone = false;
    const set = (): boolean => {
      if (is_gone) throw new Error("The panel is gone");
      return true;
    };
    use_driver({ ...desktop, badge: { set } });
    app.setBadgeCount(8);
    is_gone = true;
    badges.length = 0;
    use_driver(desktop);

    expect(badges).toEqual([{ count: 8, desktop_file: "sample-app.desktop" }]);
    expect(app.getBadgeCount()).toBe(8);
    app.setBadgeCount(0);
  });

  it("keeps login items, idle time and power with the desktop", () => {
    app.setLoginItemSettings({ openAtLogin: true });
    const heard: string[] = [];
    powerMonitor.on("suspend", () => heard.push("suspend"));
    power_listener?.("suspend");

    expect(app.getLoginItemSettings()).toEqual({ openAtLogin: true, args: [] });
    expect(powerMonitor.getSystemIdleTime()).toBe(300);
    expect(powerMonitor.getSystemIdleState(60)).toBe("idle");
    expect(powerMonitor.getSystemIdleState(600)).toBe("active");
    expect(powerMonitor.isOnBatteryPower()).toBe(true);
    expect(powerMonitor.onBatteryPower).toBe(true);
    expect(heard).toEqual(["suspend"]);
  });

  it("moves power listening to a driver installed later, and back to none", () => {
    const before = power_listener;
    use_driver({});
    expect(power_listener).toBeNull();
    expect(powerMonitor.isOnBatteryPower()).toBe(false);
    expect(powerMonitor.getSystemIdleState(60)).toBe("active");
    use_driver(desktop);
    expect(power_listener).not.toBeNull();
    expect(before).not.toBeNull();
  });
});
