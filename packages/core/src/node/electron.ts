/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The electron module as an app's main process imports it, answered by WPE-Node's parts.

import { app } from "./app.ts";
import { clipboard, dialog, nativeTheme, Notification, powerMonitor, screen, shell, wpeNode } from "./system.ts";
import "./files.ts";
import { nativeImage, NativeImage } from "./image.ts";
import { net } from "./net.ts";
import { autoUpdater, contentTracing, crashReporter, globalShortcut, inAppPurchase, Menu, MenuItem, safeStorage, systemPreferences, Tray } from "./stubs.ts";
import { protocol, session } from "./web.ts";
import { BrowserWindow, ipcMain, WebContents } from "./windows.ts";

export { app, autoUpdater, BrowserWindow, clipboard, contentTracing, crashReporter, dialog, globalShortcut, inAppPurchase, ipcMain, Menu, MenuItem, nativeImage, NativeImage, nativeTheme, net, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences, Tray, WebContents, wpeNode };

export const webContents = {
  getAllWebContents: (): WebContents[] => BrowserWindow.getAllWindows().map((window) => window.webContents),
  getFocusedWebContents: (): WebContents | null => BrowserWindow.getFocusedWindow()?.webContents ?? null,
  fromId: (id: number): WebContents | undefined => BrowserWindow.fromId(id)?.webContents,
};

export default {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  contentTracing,
  crashReporter,
  dialog,
  globalShortcut,
  inAppPurchase,
  ipcMain,
  Menu,
  MenuItem,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  webContents,
  wpeNode,
};
