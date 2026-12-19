/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("sample", {
  add: (first, second) => ipcRenderer.invoke("sample:add", first, second),
  date: (date) => ipcRenderer.invoke("sample:date", date),
  fail: () => ipcRenderer.invoke("sample:fail"),
  on_hello: (listener) => ipcRenderer.on("sample:hello", (_event, message) => listener(message)),
  done: (report) => ipcRenderer.send("sample:done", report),
});
