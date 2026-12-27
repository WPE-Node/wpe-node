#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Stands in for the WPE host daemon in tests: answers the protocol from Node and logs every message it gets to FAKE_HOST_LOG.
// Like the real host it also serves many apps, each attached as a session whose messages are wrapped with its id.
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";

const log_file = process.env.FAKE_HOST_LOG;
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const display = { id: 1, bounds: { x: 0, y: 0, width: 720, height: 1440 }, work_area: { x: 0, y: 0, width: 720, height: 1400 }, scale_factor: 2, is_primary: true };

// Downloads started and not yet placed: id -> URL.
const downloads = new Map();

const answers = {
  execute_javascript: 42,
  save_dialog: "/home/someone/Downloads/tasks.csv",
  open_dialog: ["/home/someone/notes.txt"],
  message_box: 1,
  read_clipboard: "copied",
};

// What the host was started with, such as a host module, for the tests to check.
if (log_file && (process.argv.includes("--module") || process.argv.includes("--once"))) appendFileSync(log_file, `${JSON.stringify({ type: "fake_started", args: process.argv.slice(2) })}\n`);
// FAKE_HOST_POWER: the desktop's power state the host reports, as JSON.
const power = process.env.FAKE_HOST_POWER ? JSON.parse(process.env.FAKE_HOST_POWER) : undefined;

write({ type: "ready", displays: [display], system_dark: true, power });

createInterface({ input: process.stdin }).on("line", (line) => {
  const parsed = JSON.parse(line);
  if (log_file) appendFileSync(log_file, `${line}\n`);
  if (parsed.attach) return write({ app: parsed.attach.app, message: { type: "ready", displays: [display], system_dark: true, power } });
  if (parsed.detach) return;
  if (parsed.app) return answer(parsed.message, (message) => write({ app: parsed.app, message }), true);
  answer(parsed, write, false);
});

function answer(message, send, is_attached) {
  // An attached app quitting only leaves; the host keeps serving the others.
  if (message.type === "quit") return is_attached ? undefined : process.exit(0);
  if (message.type === "request") {
    const { kind } = message.request;
    // Test-only kinds: one the host never answers, one it refuses without saying why, one that prints a stray line first,
    // and ones that end the host.
    if (kind === "fake_hang") return;
    if (kind === "fake_refuse") return send({ type: "response", request_id: message.request_id, ok: false });
    if (kind === "fake_stray_line") process.stdout.write("not a protocol line\n");
    if (kind === "fake_exit") process.exit(3);
    // Stops reading before it exits, as a host that is going down does, so writes to it fail for a while first.
    if (kind === "fake_close_input") {
      closeSync(0);
      setTimeout(() => process.exit(4), 300);
      return;
    }
    // A host module that hears a shell request tells the app, then answers with what it heard.
    if (kind === "shell") {
      send({ type: "shell_event", event: { heard: message.request.request } });
      return send({ type: "response", request_id: message.request_id, ok: true, result: { answered: message.request.request } });
    }
    // A tray item is shown at once; one titled "click me" is clicked there, on the item and on its first menu item.
    if (kind === "set_tray") {
      const { tray } = message.request;
      // A desktop with no session bus has no tray.
      if (tray.title === "no bus") return send({ type: "response", request_id: message.request_id, ok: false, error: "There is no session bus for tray items" });
      send({ type: "response", request_id: message.request_id, ok: true, result: { service: ":1.42", path: `/org/wpe_node/tray/${tray.id}` } });
      if (tray.title === "click me" && tray.menu.length) {
        send({ type: "tray_event", tray_id: tray.id, kind: "click" });
        send({ type: "tray_event", tray_id: tray.id, kind: "right_click" });
        send({ type: "tray_event", tray_id: tray.id, kind: "menu_click", item_id: tray.menu[0].id });
      }
      return;
    }
    // A desktop with no session bus has no dock to show a count, here for an app named no-bus.
    if (kind === "set_badge" && message.request.desktop_file === "no-bus.desktop") {
      return send({ type: "response", request_id: message.request_id, ok: false, error: "There is no session bus" });
    }
    // A notification titled "click me" is clicked there, then its second button chosen; closing one says so.
    if (kind === "notify") {
      send({ type: "response", request_id: message.request_id, ok: true, result: 7 });
      if (message.request.title === "click me") {
        send({ type: "notification_event", id: message.request.id, kind: "clicked" });
        send({ type: "notification_event", id: message.request.id, kind: "action", index: 1 });
      }
      return;
    }
    if (kind === "close_notification") {
      send({ type: "response", request_id: message.request_id, ok: true, result: null });
      return send({ type: "notification_event", id: message.request.id, kind: "closed" });
    }
    // The desktop going to sleep, on battery and idle since a moment ago.
    if (kind === "fake_power") {
      send({ type: "power_event", event: "suspend" });
      send({ type: "power_state", on_battery: true, locked: true, idle: true, idle_since_us: message.request.idle_since_us });
      return send({ type: "response", request_id: message.request_id, ok: true, result: null });
    }
    if (kind === "open_path" && message.request.path === "/missing") send({ type: "response", request_id: message.request_id, ok: false, error: "No such file" });
    else send({ type: "response", request_id: message.request_id, ok: true, result: answers[kind] ?? null });
  }
  // A page asks for a URL in each scheme the app registers, as a cover image would.
  if (message.type === "register_scheme") {
    send({ type: "scheme_request", request_id: 1, url: `${message.scheme}://probe/picture`, method: "GET", headers: [["accept", "image/*"]] });
  }
  // A page's file input, clicked as soon as the app runs its script `fake_file_input`.
  if (message.type === "window" && message.command.kind === "send" && message.command.channel === "fake_file_input") {
    send({ type: "window_event", window_id: message.window_id, event: { kind: "file_chooser", chooser_id: 5, multiple: true, mime_types: ["application/json", "image/*"] } });
  }
  // A download the app starts: its response arrives at once, and once the app places it, it runs to the end, or fails
  // when the URL says so.
  if (message.type === "window" && message.command.kind === "download_url") {
    const { url } = message.command;
    const download_id = Number(new URL(url).searchParams.get("id") ?? 1);
    send({ type: "download_started", download_id, window_id: message.window_id, url, suggested_filename: "report.csv", mime_type: "text/csv", total_bytes: 10 });
    downloads.set(download_id, url);
  }
  if (message.type === "download") {
    const url = downloads.get(message.download_id);
    downloads.delete(message.download_id);
    if (message.command.kind === "cancel") return send({ type: "download_done", download_id: message.download_id, state: "cancelled", received_bytes: 0 });
    send({ type: "download_progress", download_id: message.download_id, received_bytes: 4, total_bytes: 10 });
    if (url?.includes("fail")) return send({ type: "download_done", download_id: message.download_id, state: "interrupted", received_bytes: 4, error: "Network gone" });
    send({ type: "download_done", download_id: message.download_id, state: "completed", received_bytes: 10 });
  }
  if (message.type === "window" && message.command.kind === "load_url") {
    const window_id = message.window_id;
    if (message.command.url.includes("broken")) send({ type: "window_event", window_id, event: { kind: "did_fail_load", url: message.command.url, error: "Not found" } });
    else send({ type: "window_event", window_id, event: { kind: "did_finish_load", url: message.command.url } });
    send({ type: "window_event", window_id, event: { kind: "ready_to_show" } });
  }
}
