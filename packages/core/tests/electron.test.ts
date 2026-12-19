/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

// ============================================================================
// Setup
// ============================================================================

const scratch = await mkdtemp(join(tmpdir(), "wpe-node-electron-"));
const host_log = join(scratch, "host.log");
process.env.WPE_NODE_HOST = fileURLToPath(new URL("./support/fake_host.mjs", import.meta.url));
process.env.FAKE_HOST_LOG = host_log;
process.env.WPE_NODE_APP_PATH = fileURLToPath(new URL("./fixtures/sample_app", import.meta.url));
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.XDG_RUNTIME_DIR = scratch;
process.env.XDG_CACHE_HOME = join(scratch, "cache");

const electron = await import("../src/node/electron.ts");
const { process_control } = await import("../src/node/runtime.ts");
const { answer_invoke } = await import("../src/node/windows.ts");
const { read_user_folder } = await import("../src/node/app.ts");
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, screen, session, shell, Tray, webContents } = electron;
type DownloadItem = import("../src/node/files.ts").DownloadItem;

const exits: number[] = [];
process_control.exit = (code) => void exits.push(code);

async function host_messages(): Promise<{ type: string; [key: string]: unknown }[]> {
  const text = await readFile(host_log, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string });
}

beforeAll(async () => {
  // Electron quits when the last window closes unless the app listens, as these tests do between windows.
  app.on("window-all-closed", () => {});
  await app.whenReady();
});

// ============================================================================
// app
// ============================================================================

describe("app", () => {
  it("reads the app's identity and paths", () => {
    expect(app.isReady()).toBe(true);
    expect(app.getName()).toBe("sample-app");
    expect(app.getVersion()).toBe("1.2.3");
    expect(app.getPath("userData")).toBe(join(scratch, "config", "sample-app"));
    expect(app.getPath("logs")).toBe(join(scratch, "config", "sample-app", "logs"));
    expect(() => app.getPath("nowhere")).toThrow("Failed to get 'nowhere' path");

    app.setPath("downloads", "/data/downloads");

    expect(app.getPath("downloads")).toBe("/data/downloads");
    expect(app.isPackaged).toBe(false);
    expect(app.isHardwareAccelerationEnabled()).toBe(true);
  });

  it("reads translated user folders and falls back to English names", () => {
    expect(read_user_folder("music", "/nowhere", "/home/someone")).toBe("/home/someone/Music");
  });

  it("holds one copy: a second request in the same process keeps the lock", () => {
    expect(app.requestSingleInstanceLock()).toBe(true);
    expect(app.requestSingleInstanceLock()).toBe(true);
    expect(app.hasSingleInstanceLock()).toBe(true);
  });
});

// ============================================================================
// Windows
// ============================================================================

describe("BrowserWindow", () => {
  it("creates a window with its bundled preload and loads a file", async () => {
    const window = new BrowserWindow({ width: 500, height: 400, show: false, title: "Probe", webPreferences: { preload: fileURLToPath(new URL("./fixtures/sample_app/preload.mjs", import.meta.url)) } });
    const ready = new Promise((resolve) => window.once("ready-to-show", resolve));

    await window.loadFile("page.html");
    await ready;
    const messages = await host_messages();
    const created = messages.find((message) => message.type === "create_window" && message.window_id === window.id) as unknown as { settings: { preload_source: string; title: string } };

    expect(created.settings.title).toBe("Probe");
    expect(created.settings.preload_source).toContain("exposeInMainWorld");
    expect(window.webContents.getURL()).toMatch(/sample_app\/page\.html$/);
    expect(BrowserWindow.getAllWindows()).toContain(window);
    expect(BrowserWindow.fromId(window.id)).toBe(window);
    expect(BrowserWindow.fromWebContents(window.webContents)).toBe(window);
    expect(webContents.fromId(window.id)).toBe(window.webContents);
    window.destroy();
  });

  it("passes a shell window's settings to the host unread", async () => {
    const shell = { role: "layer", layer: "top", anchor: ["top", "left", "right"], exclusive_zone: 32, nested: { any: [1, null, true] } };
    const window = new BrowserWindow({ width: 800, height: 32, show: false, wpeNode: { shell } });
    await window.loadURL("about:blank");
    const messages = await host_messages();
    const created = messages.find((message) => message.type === "create_window" && message.window_id === window.id) as unknown as { settings: { shell: unknown } };

    expect(created.settings.shell).toEqual(shell);
    window.destroy();
  });

  it("passes shell requests to the host module and its events back", async () => {
    const heard = new Promise((resolve) => electron.wpeNode.once("shell-event", resolve));
    const answer = await electron.wpeNode.shellRequest({ lock: true });

    expect(answer).toEqual({ answered: { lock: true } });
    expect(await heard).toEqual({ heard: { lock: true } });
    expect(electron.default.wpeNode).toBe(electron.wpeNode);
  });

  it("makes a transparent window, takes input only where its shape is, and changes its shell settings", async () => {
    const window = new BrowserWindow({ width: 300, height: 200, show: false, transparent: true });
    await window.loadURL("about:blank");
    window.setShape([{ x: 0, y: 0, width: 100, height: 50 }]);
    window.setIgnoreMouseEvents(true);
    window.setIgnoreMouseEvents(false);
    window.setShape([]);
    window.setBackgroundColor("#80ff0000");
    window.setWpeNodeShell({ role: "layer", layer: "overlay" });
    window.setWpeNodeShell(null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const messages = await host_messages();
    const created = messages.find((message) => message.type === "create_window" && message.window_id === window.id) as unknown as { settings: { background: string } };
    const commands = messages.flatMap((message) => (message.type === "window" && message.window_id === window.id ? [message.command] : [])) as { kind: string }[];

    expect(created.settings.background).toBe("#00000000");
    expect(commands.filter((command) => command.kind === "set_input_region")).toEqual([
      { kind: "set_input_region", rects: [{ x: 0, y: 0, width: 100, height: 50 }] },
      { kind: "set_input_region", rects: [] },
      { kind: "set_input_region", rects: [{ x: 0, y: 0, width: 100, height: 50 }] },
      { kind: "set_input_region", rects: null },
    ]);
    expect(commands).toContainEqual({ kind: "set_background", color: "#ff000080" });
    expect(commands.filter((command) => command.kind === "set_shell")).toEqual([
      { kind: "set_shell", shell: { role: "layer", layer: "overlay" } },
      { kind: "set_shell", shell: null },
    ]);
    window.destroy();
  });

  it("rejects a load that fails", async () => {
    const window = new BrowserWindow({ show: false });

    await expect(window.loadURL("file:///broken.html")).rejects.toThrow("Not found");
    window.destroy();
  });

  it("mirrors the host's reports so its getters answer at once", () => {
    const window = new BrowserWindow({ show: false });
    const seen: string[] = [];
    for (const name of ["resize", "move", "maximize", "unmaximize", "minimize", "restore", "show", "focus", "blur", "enter-full-screen"]) window.on(name, () => seen.push(name));

    window.host_event({ kind: "bounds", bounds: { x: 5, y: 6, width: 700, height: 800 } });
    window.host_event({ kind: "state", maximized: true, minimized: false, fullscreen: false, visible: true });
    window.host_event({ kind: "bounds", bounds: { x: 0, y: 0, width: 720, height: 1400 } });
    window.host_event({ kind: "focus", focused: true });

    expect(window.getBounds()).toEqual({ x: 0, y: 0, width: 720, height: 1400 });
    expect(window.getNormalBounds()).toEqual({ x: 5, y: 6, width: 700, height: 800 });
    expect(window.isMaximized()).toBe(true);
    expect(window.isFocused()).toBe(true);
    expect(BrowserWindow.getFocusedWindow()).toBe(window);

    window.host_event({ kind: "state", maximized: false, minimized: true, fullscreen: true, visible: true });
    window.host_event({ kind: "state", maximized: false, minimized: false, fullscreen: true, visible: true });
    window.host_event({ kind: "focus", focused: false });

    expect(seen).toEqual(["resize", "move", "maximize", "show", "resize", "move", "focus", "unmaximize", "minimize", "enter-full-screen", "restore", "blur"]);
    window.destroy();
  });

  it("titles the window from the page unless a listener prevents it", () => {
    const window = new BrowserWindow({ show: false });

    window.host_event({ kind: "title", title: "Page title" });
    window.once("page-title-updated", (event: { preventDefault(): void }) => event.preventDefault());
    window.host_event({ kind: "title", title: "Ignored" });

    expect(window.getTitle()).toBe("Page title");
    expect(window.webContents.getTitle()).toBe("Ignored");
    window.destroy();
  });

  it("closes unless a close listener prevents it, and says so once", () => {
    const window = new BrowserWindow({ show: false });
    const closed = vi.fn();
    window.on("closed", closed);

    window.once("close", (event: { preventDefault(): void }) => event.preventDefault());
    window.host_event({ kind: "close_requested" });
    const still_open = window.isDestroyed();
    window.close();
    window.host_event({ kind: "closed" });

    expect(still_open).toBe(false);
    expect(window.isDestroyed()).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// IPC
// ============================================================================

describe("ipcMain", () => {
  it("answers invokes with Electron's wording for failures and missing handlers", async () => {
    const window = new BrowserWindow({ show: false });
    ipcMain.handle("probe:double", (_event, value: number) => value * 2);
    ipcMain.handleOnce("probe:fail", () => {
      throw new RangeError("too big");
    });

    expect(() => ipcMain.handle("probe:double", () => 0)).toThrow("second handler");
    expect(await answer_invoke(window.webContents, "probe:double", "[21]", "file:///page")).toEqual({ ok: true, payload: "42" });
    expect(await answer_invoke(window.webContents, "probe:fail", "[]", "file:///page")).toEqual({ ok: false, error: "RangeError: too big" });
    expect(await answer_invoke(window.webContents, "probe:fail", "[]", "file:///page")).toEqual({ ok: false, error: "Error: No handler registered for 'probe:fail'" });
    ipcMain.removeHandler("probe:double");
    window.destroy();
  });
});

// ============================================================================
// Desktop
// ============================================================================

describe("dialogs and shell", () => {
  it("passes dialogs to the host and shapes the answers as Electron does", async () => {
    const window = new BrowserWindow({ show: false });

    expect(await dialog.showSaveDialog(window, { defaultPath: "/tmp/tasks.csv" })).toEqual({ canceled: false, filePath: "/home/someone/Downloads/tasks.csv" });
    expect(await dialog.showOpenDialog({ properties: ["openFile", "multiSelections"] })).toEqual({ canceled: false, filePaths: ["/home/someone/notes.txt"] });
    expect(await dialog.showMessageBox({ message: "Sure?", buttons: ["No", "Yes"] })).toEqual({ response: 1, checkboxChecked: false });
    expect(await shell.openPath("/missing")).toBe("No such file");
    expect(await shell.openPath("/present")).toBe("");
    await shell.openExternal("https://example.org");
    shell.showItemInFolder("/present");
    window.destroy();
  });
});

describe("net", () => {
  it("fetches files with their type, and the app's own schemes through its handlers", async () => {
    const file = join(scratch, "page.html");
    await writeFile(file, "<p>hi</p>");
    const response = await net.fetch(pathToFileURL(file).href);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html");
    expect(await response.text()).toBe("<p>hi</p>");
    expect((await net.fetch(pathToFileURL(join(scratch, "missing.png")).href)).status).toBe(404);
    expect((await net.fetch(pathToFileURL(scratch).href)).status).toBe(404);

    protocol.handle("netcheck", (request) => new Response(`handled ${new URL(request.url).pathname}`));
    expect(await (await net.fetch("netcheck://app/thing")).text()).toBe("handled /thing");
  });

  it("makes requests with Node's http, answering as Electron's ClientRequest does", async () => {
    const server = createServer((request, response) => response.end(`${request.method} ${request.url} ${request.headers["x-check"]}`));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const request = net.request({ url: `http://127.0.0.1:${port}/path?q=1`, method: "POST", headers: { "x-check": "yes" } });
    const body = await new Promise<string>((resolve) => {
      request.on("response", (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve(text));
      });
      request.end();
    });
    server.close();

    expect(body).toBe("POST /path?q=1 yes");
    expect(await (await net.fetch(`http://127.0.0.1:${port}/`).catch(() => new Response(null, { status: 599 }))).status).toBe(599);
    expect(() => net.request("ftp://example.org/")).toThrow("http and https");
    expect(typeof net.isOnline()).toBe("boolean");
    expect(net.online).toBe(net.isOnline());
    expect((await net.resolveHost("localhost")).endpoints.length).toBeGreaterThan(0);
  });
});

describe("files a page picks and saves", () => {
  it("answers a page's file input with the app's open dialog, filtered by what the input accepts", async () => {
    const window = new BrowserWindow({ show: false });
    window.webContents.send("fake_file_input");

    const answer = await vi.waitFor(async () => {
      const found = (await host_messages()).find((message) => message.type === "choose_files");
      if (!found) throw new Error("no answer yet");
      return found;
    });
    expect(answer).toEqual({ type: "choose_files", chooser_id: 5, paths: ["/home/someone/notes.txt"] });
    const asked = (await host_messages()).filter((message) => message.type === "request").map((message) => message.request as Record<string, unknown>);
    expect(asked.findLast((request) => request.kind === "open_dialog")).toMatchObject({
      window_id: window.id,
      multiple: true,
      directory: false,
      filters: [{ name: "Accepted files", extensions: expect.arrayContaining(["json", "png", "webp"]) }, { name: "All files", extensions: ["*"] }],
    });
    window.destroy();
  });

  it("puts downloads to will-download, which places, cancels or leaves them to a save dialog", async () => {
    const window = new BrowserWindow({ show: false });
    const seen: { url: string; state: string; received: number; updated: number; path: string; contents: unknown }[] = [];
    const finished = new Promise<void>((resolve) => {
      session.defaultSession.on("will-download", (event: { preventDefault(): void }, item: DownloadItem, contents: unknown) => {
        const url = item.getURL();
        if (url.includes("id=1")) item.setSavePath("/home/someone/kept.csv");
        if (url.includes("id=3")) event.preventDefault();
        if (url.includes("id=4")) item.setSavePath("/home/someone/broken.csv");
        let updated = 0;
        item.on("updated", () => updated++);
        item.once("done", (_event: unknown, state: string) => {
          seen.push({ url, state, received: item.getReceivedBytes(), updated, path: item.getSavePath(), contents });
          if (seen.length === 4) resolve();
        });
        expect([item.getFilename(), item.getMimeType(), item.getTotalBytes(), item.getState()]).toEqual(["report.csv", "text/csv", 10, "progressing"]);
      });
    });
    for (const id of [1, 2, 3]) window.webContents.downloadURL(`https://example.org/report?id=${id}`);
    window.webContents.downloadURL("https://example.org/fail?id=4");
    await finished;

    const by_id = (id: number) => seen.find((entry) => entry.url.includes(`id=${id}`));
    expect(by_id(1)).toMatchObject({ state: "completed", received: 10, updated: 1, path: "/home/someone/kept.csv", contents: window.webContents });
    expect(by_id(2)).toMatchObject({ state: "completed", path: "/home/someone/Downloads/tasks.csv" });
    expect(by_id(3)).toMatchObject({ state: "cancelled", received: 0 });
    expect(by_id(4)).toMatchObject({ state: "interrupted", received: 4 });
    const placed = (await host_messages()).filter((message) => message.type === "download").map((message) => [message.download_id, message.command]);
    expect(placed).toEqual(
      expect.arrayContaining([
        [1, { kind: "set_destination", path: "/home/someone/kept.csv" }],
        [2, { kind: "set_destination", path: "/home/someone/Downloads/tasks.csv" }],
        [3, { kind: "cancel" }],
      ]),
    );
    const save = (await host_messages()).filter((message) => message.type === "request").map((message) => message.request as Record<string, unknown>).findLast((request) => request.kind === "save_dialog");
    expect(save?.default_path).toMatch(/report\.csv$/);
    window.destroy();
  });
});

describe("synchronous dialogs", () => {
  it("block until a host started for the one request answers", async () => {
    const window = new BrowserWindow({ show: false });
    const before = (await host_messages()).length;

    expect(dialog.showOpenDialogSync(window, { properties: ["openDirectory"] })).toEqual(["/home/someone/notes.txt"]);
    expect(dialog.showSaveDialogSync({ defaultPath: "/tmp/list.m3u" })).toBe("/home/someone/Downloads/tasks.csv");
    expect(dialog.showMessageBoxSync(window, { message: "Sure?", buttons: ["No", "Yes"] })).toBe(1);

    const sent = (await host_messages()).slice(before);
    expect(sent.filter((message) => message.type === "fake_started").map((message) => message.args)).toEqual([
      ["--stdio", "--once"],
      ["--stdio", "--once"],
      ["--stdio", "--once"],
    ]);
    const requests = sent.filter((message) => message.type === "request").map((message) => message.request as Record<string, unknown>);
    expect(requests[0]).toMatchObject({ kind: "open_dialog", window_id: null, directory: true, multiple: false });
    expect(requests[1]).toMatchObject({ kind: "save_dialog", default_path: "/tmp/list.m3u" });
    window.destroy();
  });

  it("go to the desktop's driver when it answers them, and say so when it cannot", async () => {
    const { use_driver } = await import("../src/node/driver.ts");
    const asked: string[] = [];
    const dialogs = {
      open: async () => null,
      save: async () => null,
      message_box: async () => 0,
    };
    use_driver({ dialogs: { ...dialogs, open_sync: () => (asked.push("open"), null), message_box_sync: () => (asked.push("box"), -1) } });
    try {
      expect(dialog.showOpenDialogSync({})).toBeUndefined();
      expect(dialog.showMessageBoxSync({ message: "Leave?", buttons: ["Stay", "Cancel"] })).toBe(1);
      expect(dialog.showMessageBoxSync({ message: "Leave?", buttons: ["Stay", "Go"], cancelId: 0 })).toBe(0);
      expect(() => dialog.showSaveDialogSync({})).toThrow("asynchronous version");
      expect(asked).toEqual(["open", "box", "box"]);
    } finally {
      use_driver({});
    }
  });
});

describe("theme, screens and the rest", () => {
  it("follows the host's dark setting until the app picks a theme", () => {
    const updated = vi.fn();
    nativeTheme.on("updated", updated);

    const system = nativeTheme.shouldUseDarkColors;
    nativeTheme.themeSource = "light";
    const light = nativeTheme.shouldUseDarkColors;
    nativeTheme.themeSource = "system";

    expect(system).toBe(true);
    expect(light).toBe(false);
    expect(updated).toHaveBeenCalledTimes(2);
  });

  it("answers screen questions from the host's displays", () => {
    expect(screen.getPrimaryDisplay().workArea).toEqual({ x: 0, y: 0, width: 720, height: 1400 });
    expect(screen.getAllDisplays()).toHaveLength(1);
    expect(screen.getDisplayNearestPoint({ x: 10, y: 10 }).scaleFactor).toBe(2);
  });

  it("keeps Electron's shape for parts a phone shell has no place for", async () => {
    const tray = new Tray(nativeImage.createFromPath("/icon.png").resize());
    const menu = Menu.buildFromTemplate([{ label: "Show", click: () => {} }, { type: "separator" }, { label: "More", submenu: [{ label: "Inner" }] }]);
    tray.setContextMenu();
    tray.destroy();
    const notification = new Notification({ title: "Hi", body: "There" });
    const shown = new Promise((resolve) => notification.once("show", resolve));
    notification.show();
    clipboard.writeText("written");

    expect(tray.isDestroyed()).toBe(true);
    expect(menu.items.map((item) => item.label)).toEqual(["Show", "", "More"]);
    expect(menu.items[2]?.submenu?.items[0]?.label).toBe("Inner");
    expect(nativeImage.createEmpty().isEmpty()).toBe(true);
    expect(powerMonitor.getSystemIdleTime()).toBe(0);
    expect(clipboard.readText()).toBe("written");
    expect(Notification.isSupported()).toBe(true);
    await shown;
  });
});

// ============================================================================
// Quitting
// ============================================================================

describe("quitting", () => {
  it("runs before-quit, will-quit and quit, then ends the process", async () => {
    const order: string[] = [];
    app.once("before-quit", () => order.push("before-quit"));
    app.once("will-quit", () => order.push("will-quit"));
    app.once("quit", () => order.push("quit"));
    new BrowserWindow({ show: false });

    app.quit();
    await vi.waitFor(() => expect(exits).toEqual([0]));

    expect(order).toEqual(["before-quit", "will-quit", "quit"]);
    expect(BrowserWindow.getAllWindows()).toEqual([]);
    expect((await host_messages()).at(-1)?.type).toBe("quit");
  });
});

describe("inert parts", () => {
  it("keeps Electron's shape for sessions, protocols, shortcuts, updates and storage", async () => {
    const { autoUpdater, globalShortcut, protocol, safeStorage, session, systemPreferences } = electron;

    expect(globalShortcut.register()).toBe(false);
    expect(protocol.registerFileProtocol()).toBe(false);
    expect(session.fromPartition()).toBe(session.defaultSession);
    await expect(session.defaultSession.clearCache()).resolves.toBeUndefined();
    expect(autoUpdater.getFeedURL()).toBe("");
    expect(systemPreferences.getAnimationSettings().prefersReducedMotion).toBe(false);
    expect(safeStorage.isEncryptionAvailable()).toBe(false);
    expect(() => safeStorage.encryptString()).toThrow("safeStorage");
    expect(app.getLoginItemSettings()).toEqual({ openAtLogin: false, args: [] });
    expect(app.setAsDefaultProtocolClient()).toBe(false);
    expect(app.getGPUFeatureStatus()).toEqual({ gpu_compositing: "enabled" });
    expect(app.getLocaleCountryCode()).toBeTypeOf("string");
  });

  it("answers window questions a Wayland phone window has fixed answers to", () => {
    const window = new BrowserWindow({ show: false, x: 3, y: 4, width: 300, height: 200 });

    window.setTitle("Fixed");
    window.setBackgroundColor("#123456");
    window.setSize(320, 240);
    window.setBounds({ width: 330 });
    window.setMinimumSize(100, 100);
    window.maximize();
    window.unmaximize();
    window.minimize();
    window.restore();
    window.setFullScreen(true);
    window.hide();

    expect(window.getTitle()).toBe("Fixed");
    expect(window.getBackgroundColor()).toBe("#123456");
    expect(window.getPosition()).toEqual([3, 4]);
    expect(window.getSize()).toEqual([300, 200]);
    expect(window.getContentSize()).toEqual([300, 200]);
    expect(window.getContentBounds()).toEqual({ x: 3, y: 4, width: 300, height: 200 });
    expect(window.isVisible()).toBe(false);
    expect(window.isAlwaysOnTop()).toBe(false);
    expect(window.isResizable()).toBe(true);
    expect(window.getParentWindow()).toBeNull();
    expect(window.getChildWindows()).toEqual([]);
    window.destroy();
  });
});

describe("colours", () => {
  it("turns Electron's alpha-first hex colours into CSS's alpha-last ones and leaves the rest", async () => {
    const { css_color } = await import("../src/node/windows.ts");
    expect(css_color("#80ff0000")).toBe("#ff000080");
    expect(css_color("#8f00")).toBe("#f008");
    expect(css_color("#ff0000")).toBe("#ff0000");
    expect(css_color("rebeccapurple")).toBe("rebeccapurple");
    expect(css_color(undefined)).toBeUndefined();
  });
});

describe("single instance socket", () => {
  it("lives in the runtime folder, or in a short folder of the user's when that path is too long for a socket", async () => {
    const { lock_socket_path } = await import("../src/node/app.ts");
    const short = lock_socket_path("/home/someone/.config/notes", "/run/user/1000", "/tmp", 1000);
    expect(short).toMatch(/^\/run\/user\/1000\/wpe-node\/[0-9a-f]{16}\.sock$/);
    const long = lock_socket_path("/home/someone/.config/notes", `/run/${"x".repeat(120)}`, "/tmp", 1000);
    expect(long).toMatch(/^\/tmp\/wpe-node-1000\/[0-9a-f]{16}\.sock$/);
    expect(long.slice(-21)).toBe(short.slice(-21));
  });
});
