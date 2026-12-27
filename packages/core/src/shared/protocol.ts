/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The messages the Node main process and the WPE host daemon send each other, one JSON object per line.

// ============================================================================
// Shapes
// ============================================================================

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayInfo {
  id: number;
  bounds: Rectangle;
  work_area: Rectangle;
  scale_factor: number;
  is_primary: boolean;
}

// Any JSON value.
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// A window that is part of a desktop shell rather than an app window (a panel, dock or lock screen): settings for the
// host module the desktop loads into the daemon, which gives the window its role. WPE-Node passes them on unread;
// without a module that takes them, the window is an ordinary one.
export type ShellSettings = { [key: string]: Json };

// What the desktop says of power and idle (logind, UPower); idle_since_us is on the monotonic clock process.hrtime reads.
export interface PowerState {
  on_battery: boolean;
  locked: boolean;
  idle: boolean;
  idle_since_us: number;
}

// A tray item as the host shows it (a StatusNotifierItem): the whole of it each time.
export interface TrayItem {
  id: number;
  icon?: string;
  tooltip: string;
  title: string;
  menu: TrayMenuItem[];
}

export interface TrayMenuItem {
  id: number;
  type: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  label: string;
  enabled: boolean;
  checked: boolean;
  submenu: TrayMenuItem[];
}

export interface WindowSettings {
  title: string;
  width: number;
  height: number;
  min_width?: number;
  min_height?: number;
  icon?: string;
  background?: string;
  fullscreen?: boolean;
  resizable?: boolean;
  // The bundled preload, run in the page before any of its own scripts.
  preload_source?: string;
  developer_tools?: boolean;
  shell?: ShellSettings;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

// ============================================================================
// Main process to host
// ============================================================================

export type WindowCommand =
  | { kind: "load_url"; url: string }
  | { kind: "show" }
  | { kind: "hide" }
  | { kind: "focus" }
  | { kind: "close" }
  | { kind: "destroy" }
  | { kind: "maximize" }
  | { kind: "unmaximize" }
  | { kind: "minimize" }
  | { kind: "restore" }
  | { kind: "set_fullscreen"; fullscreen: boolean }
  | { kind: "set_title"; title: string }
  | { kind: "set_background"; color: string }
  | { kind: "set_size"; width: number; height: number }
  | { kind: "set_min_size"; width: number; height: number }
  // Where the window takes the pointer: null for all of it, an empty list for none of it.
  | { kind: "set_input_region"; rects: Rectangle[] | null }
  // A window's shell settings, for the host module; null makes it an ordinary window.
  | { kind: "set_shell"; shell: ShellSettings | null }
  | { kind: "reload" }
  // Downloads the URL as a link the page followed would; download_started reports it.
  | { kind: "download_url"; url: string }
  | { kind: "open_developer_tools" }
  // An IPC message for the page's ipcRenderer listeners, its arguments encoded by the codec.
  | { kind: "send"; channel: string; payload: string };

export type HostRequest =
  | { kind: "execute_javascript"; window_id: number; code: string }
  | { kind: "save_dialog"; window_id: number | null; title?: string; default_path?: string; filters: FileFilter[] }
  | { kind: "open_dialog"; window_id: number | null; title?: string; default_path?: string; filters: FileFilter[]; directory: boolean; multiple: boolean }
  | { kind: "message_box"; window_id: number | null; type: string; title?: string; message: string; detail?: string; buttons: string[]; default_id: number }
  | { kind: "open_external"; url: string }
  | { kind: "open_path"; path: string }
  | { kind: "show_item_in_folder"; path: string }
  | { kind: "trash_item"; path: string }
  // id: the app's own for it, which its notification_events carry.
  | { kind: "notify"; id?: number; title: string; body: string; icon?: string; urgency?: "low" | "normal" | "critical"; silent?: boolean; actions?: string[] }
  | { kind: "close_notification"; id: number }
  | { kind: "read_clipboard" }
  | { kind: "write_clipboard"; text: string }
  // A request for the desktop's host module, answered by it.
  | { kind: "shell"; request: { [key: string]: Json } }
  // Shows or changes a tray item; answers where it is on the session bus, { service, path }.
  | { kind: "set_tray"; tray: TrayItem }
  | { kind: "remove_tray"; id: number }
  // The count on the app's icon, in docks that know the app by its desktop file (such as notes.desktop); 0 takes it off.
  | { kind: "set_badge"; desktop_file: string; count: number };

export type MainMessage =
  | { type: "create_window"; window_id: number; settings: WindowSettings }
  | { type: "window"; window_id: number; command: WindowCommand }
  | { type: "request"; request_id: number; request: HostRequest }
  | { type: "ipc_reply"; call_id: number; reply: string }
  | { type: "decide"; decision_id: number; allow: boolean }
  | { type: "set_theme"; source: "system" | "light" | "dark" }
  // A URL scheme of the app's own, answered by protocol.handle; secure and cors as registerSchemesAsPrivileged gave them.
  | { type: "register_scheme"; scheme: string; secure: boolean; cors: boolean }
  | { type: "scheme_reply"; request_id: number; reply: SchemeReply }
  // The answer to a page's file input (a file_chooser event): the files chosen, or null for none.
  | { type: "choose_files"; chooser_id: number; paths: string[] | null }
  // Where a download goes (an absolute path, replacing any file there), or that it is cancelled.
  | { type: "download"; download_id: number; command: DownloadCommand }
  | { type: "quit" };

export type DownloadCommand = { kind: "set_destination"; path: string } | { kind: "cancel" };

// The answer to a scheme_request: the response's status, headers and body in base64, or why there is none.
export type SchemeReply = { ok: true; status: number; headers: [string, string][]; body: string } | { ok: false; error: string };

// ============================================================================
// Host to main process
// ============================================================================

export type WindowEvent =
  | { kind: "ready_to_show" }
  | { kind: "did_finish_load"; url: string }
  | { kind: "did_fail_load"; url: string; error: string }
  | { kind: "title"; title: string }
  | { kind: "url"; url: string }
  | { kind: "close_requested" }
  | { kind: "closed" }
  | { kind: "focus"; focused: boolean }
  | { kind: "bounds"; bounds: Rectangle }
  | { kind: "state"; maximized: boolean; minimized: boolean; fullscreen: boolean; visible: boolean }
  | { kind: "render_process_gone"; reason: string }
  // A page's file input was clicked; the app answers with choose_files. mime_types is the input's accept list, by type.
  | { kind: "file_chooser"; chooser_id: number; multiple: boolean; mime_types: string[] };

export type HostMessage =
  | { type: "ready"; displays: DisplayInfo[]; system_dark: boolean; power?: PowerState }
  | { type: "window_event"; window_id: number; event: WindowEvent }
  | { type: "response"; request_id: number; ok: boolean; result?: unknown; error?: string }
  // A call from the page's ipcRenderer.invoke; the main process answers with ipc_reply.
  | { type: "ipc_invoke"; window_id: number; call_id: number; channel: string; payload: string; url: string }
  | { type: "ipc_send"; window_id: number; channel: string; payload: string; url: string }
  // A navigation or new window the main process allows or refuses with decide.
  | { type: "will_navigate"; window_id: number; decision_id: number; url: string }
  | { type: "open_window"; window_id: number; decision_id: number; url: string }
  // A page's request for a URL in a registered scheme; the main process answers with scheme_reply.
  | { type: "scheme_request"; request_id: number; url: string; method: string; headers: [string, string][] }
  | { type: "displays"; displays: DisplayInfo[] }
  | { type: "system_theme"; system_dark: boolean }
  // What the desktop's host module sends the app.
  | { type: "shell_event"; event: Json }
  | ({ type: "power_state" } & PowerState)
  | { type: "power_event"; event: "suspend" | "resume" | "lock-screen" | "unlock-screen" | "on-ac" | "on-battery" | "shutdown" }
  | { type: "tray_event"; tray_id: number; kind: "click" | "right_click" | "menu_click"; item_id?: number }
  // A download's response arrived; the app answers with a download message. window_id is the window it started in.
  | { type: "download_started"; download_id: number; window_id: number | null; url: string; suggested_filename: string; mime_type: string; total_bytes: number }
  | { type: "download_progress"; download_id: number; received_bytes: number; total_bytes: number }
  | { type: "download_done"; download_id: number; state: "completed" | "cancelled" | "interrupted"; received_bytes: number; error?: string }
  // The desktop's word of a notification: clicked, a button (by index) chosen, or closed.
  | { type: "notification_event"; id: number; kind: "clicked" | "action" | "closed"; index?: number };

// The reply to an ipc_invoke, as the page reads it.
export type IpcReply = { ok: true; payload: string } | { ok: false; error: string };

// ============================================================================
// A host shared by many apps
// ============================================================================

// A host started for one app takes the messages above as they are. A host shared by many apps also takes these lines:
// attach starts an app's session, with its own windows and website data; each message is wrapped with its app's id.
export type SharedMainLine =
  | { attach: { app: string; name: string } }
  | { detach: string }
  | { app: string; message: MainMessage };

// What a shared host sends back for an app; an app's session answers attach with its own ready.
export interface SharedHostLine {
  app: string;
  message: HostMessage;
}
