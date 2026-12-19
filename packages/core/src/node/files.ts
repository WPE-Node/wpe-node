/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Files a page picks and saves. A page's file input opens the app's open dialog, as Electron's does. A download goes to
// the session's will-download, where the app may place it (setSavePath), cancel it (preventDefault) or leave it to a
// save dialog; its DownloadItem then reports progress until it is done.

import { EventEmitter } from "node:events";
import { join } from "node:path";

import type { DownloadCommand, FileFilter, HostMessage } from "../shared/protocol.ts";
import { app } from "./app.ts";
import { part } from "./desktop.ts";
import { host, runtime_events } from "./runtime.ts";
import { session } from "./web.ts";
import { BrowserWindow, preventable } from "./windows.ts";

// ============================================================================
// File inputs
// ============================================================================

const image_extensions = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp", "ico"];
const audio_extensions = ["mp3", "flac", "ogg", "opus", "m4a", "aac", "wav"];
const video_extensions = ["mp4", "webm", "mkv", "mov", "avi"];

// File names for the types an input accepts, as the open dialog filters by name; a type not known here is left out.
const extensions_by_type: Record<string, string[]> = {
  "image/*": image_extensions,
  "audio/*": audio_extensions,
  "video/*": video_extensions,
  "text/*": ["txt", "csv", "md", "html", "htm", "xml", "json"],
  "application/json": ["json"],
  "text/csv": ["csv"],
  "text/plain": ["txt"],
  "text/markdown": ["md", "markdown"],
  "text/html": ["html", "htm"],
  "application/xml": ["xml"],
  "text/xml": ["xml"],
  "application/pdf": ["pdf"],
  "application/zip": ["zip"],
  "application/gzip": ["gz"],
  "application/x-sqlite3": ["sqlite", "db"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/svg+xml": ["svg"],
  "audio/mpeg": ["mp3"],
  "audio/flac": ["flac"],
  "audio/ogg": ["ogg", "opus"],
  "video/mp4": ["mp4"],
  "video/webm": ["webm"],
};

// The input's accepted types as one filter, then every file, as Chromium's dialog offers them.
export function filters_for(mime_types: string[]): FileFilter[] {
  const extensions = [...new Set(mime_types.flatMap((type) => extensions_by_type[type.toLowerCase()] ?? []))];
  return extensions.length ? [{ name: "Accepted files", extensions }, { name: "All files", extensions: ["*"] }] : [];
}

async function choose_for_page(window_id: number, chooser_id: number, multiple: boolean, mime_types: string[]): Promise<void> {
  const window = BrowserWindow.fromId(window_id);
  let paths: string[] | null = null;
  if (window && !window.isDestroyed()) {
    try {
      paths = await part("dialogs").open({ window: { id: window.id, title: window.getTitle() }, filters: filters_for(mime_types), directory: false, multiple });
    } catch (error) {
      console.error(`WPE-Node could not show a file dialog: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  host().send({ type: "choose_files", chooser_id, paths });
}

// ============================================================================
// Downloads
// ============================================================================

export type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

export interface SaveDialogOptions {
  title?: string;
  defaultPath?: string;
  filters?: FileFilter[];
}

// Electron's DownloadItem. WebKit cannot pause a download, so pause does nothing and canResume is false.
export class DownloadItem extends EventEmitter {
  readonly #id: number;
  readonly #url: string;
  readonly #filename: string;
  readonly #mime_type: string;
  readonly #start_time = Date.now() / 1000;
  #total: number;
  #received = 0;
  #state: DownloadState = "progressing";
  #save_path = "";
  #dialog_options: SaveDialogOptions = {};
  #placed = false;
  #end_time: number | undefined;

  constructor(id: number, url: string, filename: string, mime_type: string, total: number) {
    super();
    this.#id = id;
    this.#url = url;
    this.#filename = filename;
    this.#mime_type = mime_type;
    this.#total = total;
  }

  #send(command: DownloadCommand): void {
    host().send({ type: "download", download_id: this.#id, command });
  }

  // Takes effect while will-download runs, or as the first word after it, as in Electron.
  setSavePath(path: string): void {
    if (this.#placed || this.#state !== "progressing") return;
    this.#save_path = path;
  }

  getSavePath(): string {
    return this.#save_path;
  }

  setSaveDialogOptions(options: SaveDialogOptions): void {
    this.#dialog_options = { ...options };
  }

  getSaveDialogOptions(): SaveDialogOptions {
    return { ...this.#dialog_options };
  }

  cancel(): void {
    if (this.#state !== "progressing") return;
    this.#send({ kind: "cancel" });
  }

  pause(): void {}
  resume(): void {}
  isPaused(): boolean {
    return false;
  }
  canResume(): boolean {
    return false;
  }

  getURL(): string {
    return this.#url;
  }
  getURLChain(): string[] {
    return [this.#url];
  }
  getMimeType(): string {
    return this.#mime_type;
  }
  hasUserGesture(): boolean {
    return false;
  }
  getFilename(): string {
    return this.#filename;
  }
  getContentDisposition(): string {
    return "";
  }
  getLastModifiedTime(): string {
    return "";
  }
  getETag(): string {
    return "";
  }
  getTotalBytes(): number {
    return this.#total;
  }
  getReceivedBytes(): number {
    return this.#received;
  }
  getPercentComplete(): number {
    return this.#total > 0 ? Math.round((this.#received / this.#total) * 100) : 0;
  }
  getCurrentBytesPerSecond(): number {
    const seconds = (this.#end_time ?? Date.now() / 1000) - this.#start_time;
    return seconds > 0 ? Math.round(this.#received / seconds) : 0;
  }
  getStartTime(): number {
    return this.#start_time;
  }
  getEndTime(): number | undefined {
    return this.#end_time;
  }
  getState(): DownloadState {
    return this.#state;
  }

  // ── From the host ───────────────────────────────────────────────────────────

  // Where it goes: the path the app set, or the one the user picks in a save dialog; nowhere cancels it.
  async place(window: BrowserWindow | null): Promise<void> {
    let path = this.#save_path;
    if (!path) {
      const options = this.#dialog_options;
      const default_path = options.defaultPath ?? join(app.getPath("downloads"), this.#filename || "download");
      try {
        path = (await part("dialogs").save({ window: window ? { id: window.id, title: window.getTitle() } : null, title: options.title, default_path, filters: options.filters ?? [] })) ?? "";
      } catch (error) {
        console.error(`WPE-Node could not show a save dialog: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#placed = true;
    if (this.#state !== "progressing") return;
    if (!path) return this.#send({ kind: "cancel" });
    this.#save_path = path;
    this.#send({ kind: "set_destination", path });
  }

  progress(received: number, total: number): void {
    this.#received = received;
    if (total > 0) this.#total = total;
    this.emit("updated", preventable(), "progressing");
  }

  done(state: Exclude<DownloadState, "progressing">, received: number): void {
    this.#received = received;
    this.#state = state;
    this.#placed = true;
    this.#end_time = Date.now() / 1000;
    this.emit("done", preventable(), state);
  }
}

const downloads = new Map<number, DownloadItem>();

function download_started(message: Extract<HostMessage, { type: "download_started" }>): void {
  const item = new DownloadItem(message.download_id, message.url, message.suggested_filename, message.mime_type, message.total_bytes);
  downloads.set(message.download_id, item);
  const window = message.window_id === null ? null : (BrowserWindow.fromId(message.window_id) ?? null);
  const event = preventable();
  session.defaultSession.emit("will-download", event, item, window?.webContents);
  if (event.defaultPrevented) return item.cancel();
  void item.place(window);
}

// ============================================================================
// Host messages
// ============================================================================

runtime_events.on("host_message", (message: HostMessage) => {
  switch (message.type) {
    case "window_event":
      if (message.event.kind === "file_chooser") void choose_for_page(message.window_id, message.event.chooser_id, message.event.multiple, message.event.mime_types);
      return;
    case "download_started":
      download_started(message);
      return;
    case "download_progress":
      downloads.get(message.download_id)?.progress(message.received_bytes, message.total_bytes);
      return;
    case "download_done": {
      const item = downloads.get(message.download_id);
      downloads.delete(message.download_id);
      item?.done(message.state, message.received_bytes);
      return;
    }
    default:
      return;
  }
});
