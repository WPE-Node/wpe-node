#!/usr/bin/env node
// Stands in for the WPE host daemon in tests: answers the protocol from Node and logs every message it gets to FAKE_HOST_LOG.
// Like the real host it also serves many apps, each attached as a session whose messages are wrapped with its id.
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";

const log_file = process.env.FAKE_HOST_LOG;
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const display = { id: 1, bounds: { x: 0, y: 0, width: 720, height: 1440 }, work_area: { x: 0, y: 0, width: 720, height: 1400 }, scale_factor: 2, is_primary: true };

const answers = {
  execute_javascript: 42,
  save_dialog: "/home/someone/Downloads/tasks.csv",
  open_dialog: ["/home/someone/notes.txt"],
  message_box: 1,
  read_clipboard: "copied",
};

// What the host was started with, such as a host module, for the tests to check.
if (log_file && process.argv.includes("--module")) appendFileSync(log_file, `${JSON.stringify({ type: "fake_started", args: process.argv.slice(2) })}\n`);
write({ type: "ready", displays: [display], system_dark: true });

createInterface({ input: process.stdin }).on("line", (line) => {
  const parsed = JSON.parse(line);
  if (log_file) appendFileSync(log_file, `${line}\n`);
  if (parsed.attach) return write({ app: parsed.attach.app, message: { type: "ready", displays: [display], system_dark: true } });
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
    if (kind === "open_path" && message.request.path === "/missing") send({ type: "response", request_id: message.request_id, ok: false, error: "No such file" });
    else send({ type: "response", request_id: message.request_id, ok: true, result: answers[kind] ?? null });
  }
  // A page asks for a URL in each scheme the app registers, as a cover image would.
  if (message.type === "register_scheme") {
    send({ type: "scheme_request", request_id: 1, url: `${message.scheme}://probe/picture`, method: "GET", headers: [["accept", "image/*"]] });
  }
  if (message.type === "window" && message.command.kind === "load_url") {
    const window_id = message.window_id;
    if (message.command.url.includes("broken")) send({ type: "window_event", window_id, event: { kind: "did_fail_load", url: message.command.url, error: "Not found" } });
    else send({ type: "window_event", window_id, event: { kind: "did_finish_load", url: message.command.url } });
    send({ type: "window_event", window_id, event: { kind: "ready_to_show" } });
  }
}
