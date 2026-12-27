/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// ============================================================================
// Setup: the electron module with no driver installed, so the one for ordinary desktops answers, through the fake host.
// ============================================================================

const scratch = await mkdtemp(join(tmpdir(), "wpe-node-desktop-"));
const host_log = join(scratch, "host.log");
process.env.WPE_NODE_HOST = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));
process.env.FAKE_HOST_LOG = host_log;
process.env.FAKE_HOST_POWER = JSON.stringify({ on_battery: false, locked: false, idle: false, idle_since_us: 0 });
process.env.WPE_NODE_APP_PATH = fileURLToPath(new URL("./fixtures/sample_app", import.meta.url));
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.XDG_RUNTIME_DIR = scratch;
process.env.XDG_CACHE_HOME = join(scratch, "cache");
delete process.env.WPE_NODE_LAUNCHER;

const electron = await import("../src/node/electron.ts");
const { autostart_file } = await import("../src/node/desktop.ts");
const { host } = await import("../src/node/runtime.ts");
const { app, Menu, nativeImage, Notification, powerMonitor, Tray } = electron;

beforeAll(async () => {
  app.on("window-all-closed", () => {});
  await app.whenReady();
});

async function host_requests(): Promise<{ kind: string; [key: string]: unknown }[]> {
  const text = await readFile(host_log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; request?: { kind: string } })
    .flatMap((message) => (message.type === "request" && message.request ? [message.request] : []));
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

// ============================================================================
// Tests
// ============================================================================

describe("the driver for ordinary desktops", () => {
  it("shows a tray item through the host, with its menu, and hears its clicks", async () => {
    const chosen: string[] = [];
    const tray = new Tray(nativeImage.createFromPath("/icons/notes.png"));
    const clicked = new Promise((resolve) => tray.once("click", resolve));
    const right_clicked = new Promise((resolve) => tray.once("right-click", resolve));
    tray.setContextMenu(Menu.buildFromTemplate([{ label: "Open", click: () => chosen.push("Open") }, { label: "Quit" }]));
    tray.setTitle("click me");
    await Promise.all([clicked, right_clicked]);
    await settle();
    tray.destroy();
    await settle();
    const requests = await host_requests();
    const last = requests.filter((request) => request.kind === "set_tray").pop() as unknown as { tray: { icon: string; menu: { label: string }[] } };

    expect(chosen).toEqual(["Open"]);
    expect(last.tray.icon).toBe("/icons/notes.png");
    expect(last.tray.menu.map((item) => item.label)).toEqual(["Open", "Quit"]);
    expect(requests.some((request) => request.kind === "remove_tray")).toBe(true);
  });

  it("keeps working on a desktop with no tray, saying so once", async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (message: string) => void warnings.push(message);
    try {
      const tray = new Tray("/icons/a.png");
      tray.setTitle("no bus");
      tray.setToolTip("still no bus");
      tray.setImage(nativeImage.createFromPath("/icons/b.png"));
      await settle();
      tray.destroy();
    } finally {
      console.warn = warn;
    }
    expect(warnings).toEqual(["WPE-Node could not show a tray item: There is no session bus for tray items"]);
  });

  it("puts the count on the app's icon through the host, by the app's desktop file", async () => {
    expect(app.setBadgeCount(3)).toBe(true);
    expect(app.getBadgeCount()).toBe(3);
    app.setDesktopName("org.example.Notes");
    expect(app.setBadgeCount(4)).toBe(true);
    expect(app.setBadgeCount(0)).toBe(true);
    expect(app.getBadgeCount()).toBe(0);
    await settle();

    const sent = (await host_requests()).filter((request) => request.kind === "set_badge");
    expect(sent).toEqual([
      { kind: "set_badge", desktop_file: "sample-app.desktop", count: 3 },
      { kind: "set_badge", desktop_file: "org.example.Notes.desktop", count: 4 },
      { kind: "set_badge", desktop_file: "org.example.Notes.desktop", count: 0 },
    ]);
  });

  it("refuses a count it is not given, one that is no whole number, and one for an app with no desktop file", () => {
    app.setDesktopName("sample-app");
    app.setBadgeCount(2);

    expect(app.setBadgeCount()).toBe(false);
    expect(app.setBadgeCount(1.5)).toBe(false);
    expect(app.setBadgeCount(-1)).toBe(false);
    app.setDesktopName("");
    expect(app.setBadgeCount(7)).toBe(false);
    expect(app.getBadgeCount()).toBe(2);
  });

  it("answers false once the desktop has refused the count, until it takes one again", async () => {
    app.setDesktopName("no-bus");
    app.setBadgeCount(8);
    await settle();
    expect(app.setBadgeCount(9)).toBe(false);

    app.setDesktopName("sample-app");
    app.setBadgeCount(9);
    await settle();
    expect(app.setBadgeCount(9)).toBe(true);
  });

  it("follows the desktop's power and idle state, and its power events", async () => {
    await host().ready;
    expect(powerMonitor.isOnBatteryPower()).toBe(false);
    expect(powerMonitor.getSystemIdleState(60)).toBe("active");

    const heard: string[] = [];
    powerMonitor.on("suspend", () => heard.push("suspend"));
    // Idle since 90 seconds ago, on the clock logind uses.
    const idle_since_us = Number(process.hrtime.bigint() / 1000n) - 90_000_000;
    await host().request({ kind: "fake_power", idle_since_us } as never);

    expect(heard).toEqual(["suspend"]);
    expect(powerMonitor.isOnBatteryPower()).toBe(true);
    expect(powerMonitor.getSystemIdleTime()).toBeGreaterThanOrEqual(89);
    expect(powerMonitor.getSystemIdleState(600)).toBe("locked");
  });

  it("starts the app at login with an XDG autostart entry, and stops", async () => {
    app.setLoginItemSettings({ openAtLogin: true, args: ["--hidden", "two words"] });
    const entry = await readFile(autostart_file(), "utf8");

    expect(autostart_file()).toBe(join(scratch, "config", "autostart", "sample-app.desktop"));
    expect(entry).toContain("[Desktop Entry]");
    expect(entry).toMatch(/^Exec=wpe-node \S+sample_app --hidden "two words"$/m);
    expect(app.getLoginItemSettings()).toEqual({ openAtLogin: true, args: ["--hidden", "two words"] });

    app.setLoginItemSettings({ openAtLogin: false });
    expect(app.getLoginItemSettings()).toEqual({ openAtLogin: false, args: [] });
  });

  it("starts a packaged app by its launcher, and reads an entry the user turned off as off", async () => {
    process.env.WPE_NODE_LAUNCHER = "/opt/Sample App/sample-app";
    try {
      app.setLoginItemSettings({ openAtLogin: true });
      expect(await readFile(autostart_file(), "utf8")).toMatch(/^Exec="\/opt\/Sample App\/sample-app"$/m);
      expect(app.getLoginItemSettings()).toEqual({ openAtLogin: true, args: [] });

      await writeFile(autostart_file(), `${await readFile(autostart_file(), "utf8")}Hidden=true\n`);
      expect(app.getLoginItemSettings().openAtLogin).toBe(false);
    } finally {
      delete process.env.WPE_NODE_LAUNCHER;
      app.setLoginItemSettings({ openAtLogin: false });
    }
  });

  it("shows a notification with its buttons, hears its click and button, and closes it", async () => {
    const notification = new Notification({ title: "click me", body: "Pay rent", urgency: "critical", silent: true, actions: [{ type: "button", text: "Open" }, { type: "button", text: "Snooze" }] });
    const shown = new Promise((resolve) => notification.once("show", resolve));
    const clicked = new Promise((resolve) => notification.once("click", resolve));
    const action = new Promise((resolve) => notification.once("action", (_event, index) => resolve(index)));
    const closed = new Promise((resolve) => notification.once("close", resolve));
    notification.show();
    await Promise.all([shown, clicked]);
    expect(await action).toBe(1);
    notification.close();
    await closed;

    const sent = (await host_requests()).find((request) => request.kind === "notify" && request.title === "click me");
    expect(sent).toMatchObject({ body: "Pay rent", urgency: "critical", silent: true, actions: ["Open", "Snooze"] });
    expect((await host_requests()).some((request) => request.kind === "close_notification")).toBe(true);
  });
});
