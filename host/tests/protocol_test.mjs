/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Drives a real wpe-node-host over its socket, with WPE's headless backend, the way an app's main process will:
// attach, open a window, load a page, run JavaScript, keep two apps' storage apart, close, detach.
// Usage: node protocol_test.mjs path/to/wpe-node-host

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const host_binary = process.argv[2];
// The test host module (tests/test_module.c), which the shared daemon here loads.
const test_module = process.argv[3];
const root = mkdtempSync(join(tmpdir(), "wpe-node-host-"));
const runtime = join(root, "runtime");
const socket_path = join(runtime, "wpe-node", "wpe.sock");
const environment = {
  ...process.env,
  XDG_RUNTIME_DIR: runtime,
  XDG_DATA_HOME: join(root, "data"),
  XDG_CACHE_HOME: join(root, "cache"),
  WPE_DISPLAY: process.env.WPE_DISPLAY ?? "wpe-display-headless",
};
// No session bus or GIO daemons: the desktop's theme, portals and gvfs stay out of the test.
delete environment.DBUS_SESSION_BUS_ADDRESS;
environment.GIO_USE_VFS = "local";

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures++;
    console.log(`not ok - ${name}\n  ${String(error?.stack ?? error).split("\n").join("\n  ")}`);
  }
}

function start_host() {
  const child = spawn(host_binary, test_module ? ["--module", test_module] : [], { env: environment, stdio: ["ignore", "pipe", "inherit"] });
  const listening = new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => line.startsWith("listening ") && resolve());
    child.once("exit", (code) => reject(new Error(`host exited with ${code} before listening`)));
  });
  return { child, listening };
}

// A connection that collects the host's lines and waits for one that matches.
function connect(path = socket_path) {
  const socket = createConnection(path);
  const seen = [];
  const waiting = [];
  createInterface({ input: socket }).on("line", (line) => {
    const message = JSON.parse(line);
    seen.push(message);
    for (const wait of [...waiting]) if (wait.match(message)) {
      waiting.splice(waiting.indexOf(wait), 1);
      wait.resolve(message);
    }
  });
  const opened = new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    opened,
    send: (line) => socket.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`),
    expect(match, what, timeout = 30000) {
      const found = seen.find(match);
      if (found) {
        seen.splice(seen.indexOf(found), 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}; saw ${JSON.stringify(seen)}`)), timeout);
        waiting.push({ match, resolve: (message) => { clearTimeout(timer); seen.splice(seen.indexOf(message), 1); resolve(message); } });
      });
    },
    end: () => socket.end(),
  };
}

const event = (app, window_id, kind) => (line) =>
  line.app === app && line.message.type === "window_event" && line.message.window_id === window_id && line.message.event.kind === kind;
const response = (app, request_id) => (line) => line.app === app && line.message.type === "response" && line.message.request_id === request_id;

let request_id = 0;
async function run(connection, app, window_id, code) {
  const id = ++request_id;
  connection.send({ app, message: { type: "request", request_id: id, request: { kind: "execute_javascript", window_id, code } } });
  return (await connection.expect(response(app, id), `response ${id}`)).message;
}

const page = join(root, "page.html");
writeFileSync(page, "<!doctype html><title>Shared page</title><p>hello</p>");
const page_url = `file://${page}`;

const { child, listening } = start_host();
try {
  await listening;

  await check("the socket folder is private and the socket is the user's alone", () => {
    assert.equal(statSync(join(runtime, "wpe-node")).mode & 0o777, 0o700);
    assert.equal(statSync(socket_path).mode & 0o777, 0o600);
  });

  const connection = connect();
  await connection.opened;

  await check("attaching an app answers ready", async () => {
    connection.send({ attach: { app: "notes", name: "Notes" } });
    const ready = await connection.expect((line) => line.app === "notes" && line.message.type === "ready", "ready");
    // The power state is the machine's own, read from its system bus when it has one.
    const { power, ...rest } = ready.message;
    assert.deepEqual(rest, { type: "ready", displays: [], system_dark: false });
    assert.deepEqual(Object.keys(power).sort(), ["idle", "idle_since_us", "locked", "on_battery"]);
  });

  await check("a window loads a page and reports its title", async () => {
    connection.send({ app: "notes", message: { type: "create_window", window_id: 1, settings: { title: "Notes", width: 640, height: 480 } } });
    connection.send({ app: "notes", message: { type: "window", window_id: 1, command: { kind: "load_url", url: page_url } } });
    const loaded = await connection.expect(event("notes", 1, "did_finish_load"), "did_finish_load");
    assert.equal(loaded.message.event.url, page_url);
    const title = await connection.expect(event("notes", 1, "title"), "title");
    assert.equal(title.message.event.title, "Shared page");
  });

  await check("executeJavaScript answers with the value as JSON", async () => {
    assert.deepEqual(await run(connection, "notes", 1, "document.title + ' ' + (1 + 2)"), { type: "response", request_id, ok: true, result: "Shared page 3" });
    assert.deepEqual((await run(connection, "notes", 1, "({ list: [1, 'two', null], nested: { yes: true } })")).result, { list: [1, "two", null], nested: { yes: true } });
  });

  await check("undefined answers with no result, and a thrown error fails the request", async () => {
    const nothing = await run(connection, "notes", 1, "undefined");
    assert.equal(nothing.ok, true);
    assert.equal("result" in nothing, false);
    const thrown = await run(connection, "notes", 1, "throw new Error('planned')");
    assert.equal(thrown.ok, false);
    assert.match(thrown.error, /planned/);
  });

  await check("a request for a window that does not exist fails", async () => {
    assert.equal((await run(connection, "notes", 99, "1")).ok, false);
  });

  await check("a line that is not JSON is ignored and the connection keeps working", async () => {
    connection.send("this is not json");
    connection.send('{"app": "notes", "message": {"type": "nonsense"}}');
    assert.equal((await run(connection, "notes", 1, "40 + 2")).result, 42);
  });

  await check("two apps keep their storage apart", async () => {
    connection.send({ attach: { app: "photos", name: "Photos" } });
    await connection.expect((line) => line.app === "photos" && line.message.type === "ready", "photos ready");
    connection.send({ app: "photos", message: { type: "create_window", window_id: 1, settings: { title: "Photos", width: 640, height: 480 } } });
    connection.send({ app: "photos", message: { type: "window", window_id: 1, command: { kind: "load_url", url: page_url } } });
    await connection.expect(event("photos", 1, "did_finish_load"), "photos did_finish_load");

    await run(connection, "notes", 1, "localStorage.setItem('owner', 'notes'); null");
    assert.equal((await run(connection, "notes", 1, "localStorage.getItem('owner')")).result, "notes");
    assert.equal((await run(connection, "photos", 1, "localStorage.getItem('owner')")).result, null);
  });

  await check("a preload runs before the page and its ipcRenderer reaches the app and back", async () => {
    // A stand-in for the bundled preload: invoke and send through the message handler, and a receiver for send.
    const preload = `
      globalThis.__received = [];
      globalThis.__wpe_node_receive = (channel, payload) => __received.push([channel, payload]);
      const post = (message) => window.webkit.messageHandlers.wpe_node.postMessage(JSON.stringify(message));
      globalThis.__invoked = post({ kind: "invoke", channel: "ping", payload: "[1]" });
      post({ kind: "send", channel: "hello", payload: "[2]" });
      globalThis.__preloaded_before_page = !document.querySelector("p");`;
    connection.send({ app: "notes", message: { type: "create_window", window_id: 2, settings: { title: "Bridge", width: 400, height: 300, preload_source: preload } } });
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "load_url", url: page_url } } });
    const invoke = await connection.expect((line) => line.app === "notes" && line.message.type === "ipc_invoke", "ipc_invoke");
    assert.equal(invoke.message.window_id, 2);
    assert.equal(invoke.message.channel, "ping");
    assert.equal(invoke.message.payload, "[1]");
    assert.equal(invoke.message.url, page_url);
    const sent = await connection.expect((line) => line.app === "notes" && line.message.type === "ipc_send", "ipc_send");
    assert.deepEqual([sent.message.channel, sent.message.payload], ["hello", "[2]"]);
    connection.send({ app: "notes", message: { type: "ipc_reply", call_id: invoke.message.call_id, reply: '{"ok":true,"payload":"[3]"}' } });
    await connection.expect(event("notes", 2, "did_finish_load"), "bridge loaded");
    assert.equal((await run(connection, "notes", 2, "__invoked")).result, '{"ok":true,"payload":"[3]"}');
    assert.equal((await run(connection, "notes", 2, "__preloaded_before_page")).result, true);
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "send", channel: "news", payload: '["fresh"]' } } });
    assert.deepEqual((await run(connection, "notes", 2, "new Promise((done) => setTimeout(() => done(__received), 50))")).result, [["news", '["fresh"]']]);
  });

  await check("executeJavaScript awaits a promise and runs statements that are not an expression", async () => {
    assert.equal((await run(connection, "notes", 2, "Promise.resolve(7)")).result, 7);
    assert.equal((await run(connection, "notes", 2, "const answer = 6 * 7; answer")).result, 42);
  });

  await check("a page's own navigation is put to the app, which may allow or refuse it", async () => {
    const other = join(root, "other.html");
    writeFileSync(other, "<!doctype html><title>Other page</title>");
    await run(connection, "notes", 2, `location.href = ${JSON.stringify(`file://${other}`)}; null`);
    const asked = await connection.expect((line) => line.app === "notes" && line.message.type === "will_navigate", "will_navigate");
    assert.equal(asked.message.url, `file://${other}`);
    connection.send({ app: "notes", message: { type: "decide", decision_id: asked.message.decision_id, allow: false } });
    assert.equal((await run(connection, "notes", 2, "new Promise((done) => setTimeout(() => done(document.title), 200))")).result, "Shared page");

    await run(connection, "notes", 2, `location.href = ${JSON.stringify(`file://${other}`)}; null`);
    const again = await connection.expect((line) => line.app === "notes" && line.message.type === "will_navigate", "will_navigate again");
    connection.send({ app: "notes", message: { type: "decide", decision_id: again.message.decision_id, allow: true } });
    const loaded = await connection.expect((line) => event("notes", 2, "did_finish_load")(line) && line.message.event.url.endsWith("other.html"), "other loaded");
    assert.equal(loaded.message.event.url, `file://${other}`);
  });

  await check("window.open is put to the app as open_window", async () => {
    await run(connection, "notes", 2, "window.open('https://example.org/'); null");
    const asked = await connection.expect((line) => line.app === "notes" && line.message.type === "open_window", "open_window");
    assert.equal(asked.message.url, "https://example.org/");
    connection.send({ app: "notes", message: { type: "decide", decision_id: asked.message.decision_id, allow: false } });
  });

  await check("the app's own URL scheme is answered by the app", async () => {
    connection.send({ app: "notes", message: { type: "register_scheme", scheme: "notes-app", secure: true, cors: true } });
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "load_url", url: "notes-app://bundle/index.html" } } });
    const asked = await connection.expect((line) => line.app === "notes" && line.message.type === "scheme_request", "scheme_request");
    assert.equal(asked.message.url, "notes-app://bundle/index.html");
    assert.equal(asked.message.method, "GET");
    const body = Buffer.from("<!doctype html><title>From the scheme</title>").toString("base64");
    connection.send({ app: "notes", message: { type: "scheme_reply", request_id: asked.message.request_id, reply: { ok: true, status: 200, headers: [["Content-Type", "text/html"]], body } } });
    const title = await connection.expect((line) => event("notes", 2, "title")(line) && line.message.event.title === "From the scheme", "scheme page title");
    assert.ok(title);
    assert.equal((await run(connection, "notes", 2, "location.protocol + ' ' + isSecureContext")).result, "notes-app: true");
  });

  await check("another app cannot use a scheme it did not register", async () => {
    connection.send({ app: "photos", message: { type: "window", window_id: 1, command: { kind: "load_url", url: "notes-app://bundle/index.html" } } });
    const failed = await connection.expect(event("photos", 1, "did_fail_load"), "photos refused");
    assert.equal(failed.message.event.url, "notes-app://bundle/index.html");
  });

  await check("show and hide report the window's state", async () => {
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "show" } } });
    const shown = await connection.expect((line) => event("notes", 2, "state")(line) && line.message.event.visible, "shown");
    assert.equal(shown.message.event.minimized, false);
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "hide" } } });
    await connection.expect((line) => event("notes", 2, "state")(line) && !line.message.event.visible, "hidden");
    connection.send({ app: "notes", message: { type: "window", window_id: 2, command: { kind: "set_fullscreen", fullscreen: true } } });
    const full = await connection.expect((line) => event("notes", 2, "state")(line) && line.message.event.fullscreen, "fullscreen");
    assert.equal(full.message.event.visible, false);
  });

  await check("a window takes an input region and shell settings no module takes, and stays usable", async () => {
    const command = (body) => connection.send({ app: "notes", message: { type: "window", window_id: 2, command: body } });
    command({ kind: "set_input_region", rects: [{ x: 0, y: 0, width: 100, height: 40 }] });
    command({ kind: "set_input_region", rects: [] });
    command({ kind: "set_input_region", rects: null });
    command({ kind: "set_shell", shell: { kind: "unknown to the module" } });
    command({ kind: "show" });
    await connection.expect((line) => event("notes", 2, "state")(line) && line.message.event.visible, "shown after set_shell");
    command({ kind: "set_shell", shell: null });
    command({ kind: "set_background", color: "#00000000" });
    assert.equal((await run(connection, "notes", 2, "'still drawing'")).result, "still drawing");
  });

  if (test_module) await check("the host module makes shell windows' toplevels, updates them and answers the app", async () => {
    const shell_request = async (request) => {
      connection.send({ app: "notes", message: { type: "request", request_id: ++request_id, request: { kind: "shell", request } } });
      return (await connection.expect(response("notes", request_id), "shell response")).message;
    };
    const command = (body) => connection.send({ app: "notes", message: { type: "window", window_id: 5, command: body } });
    connection.send({ app: "notes", message: { type: "create_window", window_id: 5, settings: { title: "Panel", width: 300, height: 40, shell: { kind: "test" } } } });
    command({ kind: "load_url", url: page_url });
    await connection.expect(event("notes", 5, "did_finish_load"), "shell window loaded");
    command({ kind: "show" });
    await connection.expect((line) => event("notes", 5, "state")(line) && line.message.event.visible, "shell window shown");
    const first = await shell_request({});
    assert.deepEqual([first.result.app, first.result.created, first.result.updated], ["notes", 1, 0]);

    command({ kind: "set_shell", shell: { kind: "test", in_place: true } });
    command({ kind: "set_size", width: 320, height: 48 });
    const updated = await shell_request({});
    assert.deepEqual([updated.result.created, updated.result.updated], [1, 2]);

    // Settings the module cannot take in place get a new toplevel from it.
    command({ kind: "set_shell", shell: { kind: "test" } });
    assert.equal((await shell_request({})).result.created, 2);
    assert.equal((await run(connection, "notes", 5, "document.title")).result, "Shared page");

    await shell_request({ emit: { locked: true } });
    const heard = await connection.expect((line) => line.app === "notes" && line.message.type === "shell_event", "shell event");
    assert.deepEqual(heard.message.event, { locked: true });

    const failed = await shell_request({ fail: true });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /asked to fail/);
    command({ kind: "close" });
  });

  await check("a page's file input asks the app, and takes the files it answers with", async () => {
    const form = join(root, "form.html");
    writeFileSync(form, "<!doctype html><input type=file accept='application/json'>");
    const picked = join(root, "picked.json");
    writeFileSync(picked, "{}");
    connection.send({ app: "notes", message: { type: "create_window", window_id: 20, settings: { title: "Form", width: 320, height: 240 } } });
    connection.send({ app: "notes", message: { type: "window", window_id: 20, command: { kind: "load_url", url: `file://${form}` } } });
    await connection.expect(event("notes", 20, "did_finish_load"), "form loaded");

    await run(connection, "notes", 20, "document.querySelector('input').click()");
    const chooser = (await connection.expect(event("notes", 20, "file_chooser"), "file_chooser")).message.event;
    assert.deepEqual({ multiple: chooser.multiple, mime_types: chooser.mime_types }, { multiple: false, mime_types: ["application/json"] });
    connection.send({ app: "notes", message: { type: "choose_files", chooser_id: chooser.chooser_id, paths: [picked] } });
    const name = await run(connection, "notes", 20, "new Promise((done) => { const input = document.querySelector('input'); if (input.files.length) done(input.files[0].name); else input.addEventListener('change', () => done(input.files[0].name)); })");
    assert.equal(name.result, "picked.json");

    // Cancelled: the input keeps what it had, and the page goes on.
    await run(connection, "notes", 20, "document.querySelector('input').click()");
    const again = (await connection.expect(event("notes", 20, "file_chooser"), "second file_chooser")).message.event;
    connection.send({ app: "notes", message: { type: "choose_files", chooser_id: again.chooser_id, paths: null } });
    assert.equal((await run(connection, "notes", 20, "document.querySelector('input').files.length")).result, 1);
  });

  await check("downloads are put to the app, which places or cancels them, and hears when they are done", async () => {
    const is_download = (type) => (line) => line.app === "notes" && line.message.type === type;
    // A page's own download: a link to a blob with a file name, as an app's export does.
    await run(connection, "notes", 20, "const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob(['a,b\\n'], { type: 'text/csv' })); link.download = 'export.csv'; document.body.append(link); link.click()");
    const started = (await connection.expect(is_download("download_started"), "download_started")).message;
    assert.equal(started.suggested_filename, "export.csv");
    assert.equal(started.window_id, 20);
    const destination = join(root, "saved", "export.csv");
    connection.send({ app: "notes", message: { type: "download", download_id: started.download_id, command: { kind: "set_destination", path: destination } } });
    const done = (await connection.expect(is_download("download_done"), "download_done")).message;
    assert.deepEqual({ id: done.download_id, state: done.state }, { id: started.download_id, state: "completed" });
    assert.equal(readFileSync(destination, "utf8"), "a,b\n");

    // One the app starts and then cancels.
    connection.send({ app: "notes", message: { type: "window", window_id: 20, command: { kind: "download_url", url: page_url } } });
    const second = (await connection.expect(is_download("download_started"), "second download_started")).message;
    assert.equal(second.url, page_url);
    connection.send({ app: "notes", message: { type: "download", download_id: second.download_id, command: { kind: "cancel" } } });
    const cancelled = (await connection.expect(is_download("download_done"), "cancelled download_done")).message;
    assert.deepEqual({ id: cancelled.download_id, state: cancelled.state }, { id: second.download_id, state: "cancelled" });
    connection.send({ app: "notes", message: { type: "window", window_id: 20, command: { kind: "close" } } });
  });

  await check("an app's dark theme reaches its pages", async () => {
    connection.send({ app: "notes", message: { type: "set_theme", source: "dark" } });
    const dark = await run(connection, "notes", 1, "new Promise((done) => setTimeout(() => done(matchMedia('(prefers-color-scheme: dark)').matches), 100))");
    assert.equal(dark.result, true);
    connection.send({ app: "notes", message: { type: "set_theme", source: "light" } });
    const light = await run(connection, "notes", 1, "new Promise((done) => setTimeout(() => done(matchMedia('(prefers-color-scheme: dark)').matches), 100))");
    assert.equal(light.result, false);
  });

  await check("the clipboard keeps what an app writes", async () => {
    connection.send({ app: "notes", message: { type: "request", request_id: ++request_id, request: { kind: "write_clipboard", text: "copied text" } } });
    assert.equal((await connection.expect(response("notes", request_id), "write_clipboard")).message.ok, true);
    connection.send({ app: "notes", message: { type: "request", request_id: ++request_id, request: { kind: "read_clipboard" } } });
    assert.equal((await connection.expect(response("notes", request_id), "read_clipboard")).message.result, "copied text");
  });

  await check("a request the host does not know fails plainly", async () => {
    connection.send({ app: "notes", message: { type: "request", request_id: ++request_id, request: { kind: "make_coffee" } } });
    const refused = await connection.expect(response("notes", request_id), "refusal");
    assert.equal(refused.message.ok, false);
    assert.match(refused.message.error, /make_coffee/);
  });

  await check("a count on the app's icon is refused plainly without a session bus", async () => {
    for (const count of [2, 0]) {
      const id = ++request_id;
      connection.send({ app: "notes", message: { type: "request", request_id: id, request: { kind: "set_badge", desktop_file: "notes.desktop", count } } });
      assert.match((await connection.expect(response("notes", id), "refusal")).message.error, /There is no session bus/);
    }
  });

  await check("an app id that is not a plain name is refused", async () => {
    connection.send({ attach: { app: "../escape", name: "Escape" } });
    connection.send({ attach: { app: "late", name: "Late" } });
    const next = await connection.expect((line) => line.message.type === "ready" && line.app !== "photos" && line.app !== "notes", "next ready");
    assert.equal(next.app, "late");
    assert.equal(existsSync(join(root, "escape")), false);
  });

  await check("closing a window reports closed", async () => {
    connection.send({ app: "photos", message: { type: "window", window_id: 1, command: { kind: "close" } } });
    await connection.expect(event("photos", 1, "closed"), "closed");
    assert.equal((await run(connection, "photos", 1, "1")).ok, false);
  });

  await check("detaching one app leaves the other working", async () => {
    connection.send({ detach: "photos" });
    assert.equal((await run(connection, "notes", 1, "'still here'")).result, "still here");
    if (test_module) {
      connection.send({ app: "notes", message: { type: "request", request_id: ++request_id, request: { kind: "shell", request: {} } } });
      assert.equal((await connection.expect(response("notes", request_id), "detached count")).message.result.detached, 1);
    }
  });

  await check("a second daemon on the same socket refuses to start", () => {
    const second = spawnSync(host_binary, [], { env: environment, encoding: "utf8", timeout: 20000 });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /another wpe-node-host/);
  });

  connection.end();

  await check("a socket path too long for a Unix socket is refused plainly", () => {
    const long = spawnSync(host_binary, ["--socket", join(root, "x".repeat(120), "wpe.sock")], { env: environment, encoding: "utf8", timeout: 20000 });
    assert.notEqual(long.status, 0);
    assert.match(long.stderr, /longer than a Unix socket path/);
  });

  await check("the daemon stops on SIGTERM and removes its socket", async () => {
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.equal(existsSync(socket_path), false);
  });
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
}

if (test_module) await check("a module that cannot start, or was built for another API, stops the daemon plainly", () => {
  const start = (extra) => spawnSync(host_binary, ["--module", test_module, "--socket", join(runtime, "module-test.sock")],
    { env: { ...environment, ...extra }, encoding: "utf8", timeout: 20000 });
  const failing = start({ WPE_NODE_TEST_MODULE_FAIL: "1" });
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /did not start: told to fail/);
  const old = start({ WPE_NODE_TEST_MODULE_OLD_API: "1" });
  assert.equal(old.status, 1);
  assert.match(old.stderr, /built for module API 0; this wpe-node-host .* has API 1/);
  const missing = spawnSync(host_binary, ["--module", join(root, "nothing.so")], { env: environment, encoding: "utf8", timeout: 20000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Could not load the module/);
});

// A host started for one app: the plain protocol over its standard input and output.
await check("a host started for one app speaks the plain protocol over its standard input and output", async () => {
  const own = spawn(host_binary, ["--stdio"], { env: { ...environment, WPE_NODE_APP_ID: "solo", WPE_NODE_APP_NAME: "Solo" }, stdio: ["pipe", "pipe", "inherit"] });
  try {
    const lines = [];
    const waiting = [];
    createInterface({ input: own.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      lines.push(message);
      for (const wait of [...waiting]) if (wait.match(message)) {
        waiting.splice(waiting.indexOf(wait), 1);
        lines.splice(lines.indexOf(message), 1);
        wait.resolve(message);
      }
    });
    const expect = (match, what) => {
      const found = lines.find(match);
      if (found) {
        lines.splice(lines.indexOf(found), 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error(`timed out waiting for ${what}; saw ${JSON.stringify(lines)}`)), 30000);
        waiting.push({ match, resolve });
      });
    };
    const send = (message) => own.stdin.write(`${JSON.stringify(message)}\n`);

    const ready = await expect((message) => message.type === "ready", "ready");
    assert.equal(ready.system_dark, false);
    send({ type: "create_window", window_id: 1, settings: { title: "Solo", width: 320, height: 240 } });
    send({ type: "window", window_id: 1, command: { kind: "load_url", url: page_url } });
    await expect((message) => message.type === "window_event" && message.event.kind === "did_finish_load", "did_finish_load");
    send({ type: "request", request_id: 1, request: { kind: "execute_javascript", window_id: 1, code: "localStorage.setItem('k', 'v'); document.title" } });
    assert.equal((await expect((message) => message.type === "response" && message.request_id === 1, "response")).result, "Shared page");
    // Its website data is where WebKit keeps it for a program named after the app.
    assert.equal(existsSync(join(root, "data", "solo")), true);
    // With no host module, a shell request is refused plainly.
    send({ type: "request", request_id: 2, request: { kind: "shell", request: {} } });
    assert.match((await expect((message) => message.type === "response" && message.request_id === 2, "shell refusal")).error, /No shell module/);

    const exited = new Promise((resolve) => own.once("exit", (code) => resolve(code)));
    send({ type: "quit" });
    assert.equal(await exited, 0);
  } finally {
    if (own.exitCode === null) own.kill("SIGKILL");
  }
});

// A host started for one request, as an app's synchronous dialog starts one: it answers, after its input has ended,
// and exits.
await check("a host started with --once answers its first request after its input ends, and exits", async () => {
  const lines = [
    { type: "create_window", window_id: 1, settings: { title: "Once", width: 200, height: 100 } },
    { type: "request", request_id: 7, request: { kind: "execute_javascript", window_id: 1, code: "6 * 7" } },
  ];
  const run = spawnSync(host_binary, ["--stdio", "--once"], {
    env: { ...environment, WPE_NODE_APP_ID: "once", WPE_NODE_APP_NAME: "Once" },
    input: lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(run.status, 0);
  const response = run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((message) => message.type === "response");
  assert.deepEqual({ request_id: response.request_id, ok: response.ok, result: response.result }, { request_id: 7, ok: true, result: 42 });
});

const has_tool = (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;

// A session bus of the test's own, listening on a socket with this name.
async function start_bus(name) {
  const bus_socket = join(root, name);
  // dbus's own session configuration, since a build sandbox has no /etc/dbus-1.
  const dbus_daemon = realpathSync(spawnSync("sh", ["-c", "command -v dbus-daemon"], { encoding: "utf8" }).stdout.trim());
  const config = join(dirname(dirname(dbus_daemon)), "share", "dbus-1", "session.conf");
  const bus = spawn("dbus-daemon", [`--config-file=${config}`, "--nofork", "--nopidfile", `--address=unix:path=${bus_socket}`], { stdio: ["ignore", "ignore", "inherit"] });
  for (let tries = 0; !existsSync(bus_socket) && tries < 100; tries++) await new Promise((done) => setTimeout(done, 50));
  assert.ok(existsSync(bus_socket), "the private session bus did not start");
  const address = `unix:path=${bus_socket}`;
  const gdbus = (...args) => spawnSync("gdbus", ["call", "--address", address, ...args], { encoding: "utf8" }).stdout.trim();
  const ask_bus = (method, ...args) => gdbus("--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", `org.freedesktop.DBus.${method}`, ...args);
  return { address, bus, gdbus, ask_bus };
}

// The desktop's services on a private session bus: a tray item read back and clicked the way a panel does, with gdbus, and
// notifications through a fake notification service (tests/fake_notifications.c).
if (has_tool("dbus-daemon") && has_tool("gdbus")) await check("a tray item is a StatusNotifierItem with a dbusmenu menu, and notifications carry buttons; their clicks reach the app", async () => {
  const { address, bus, gdbus, ask_bus } = await start_bus("bus");
  let notifications = null;
  const own = spawn(host_binary, ["--stdio"], {
    env: { ...environment, DBUS_SESSION_BUS_ADDRESS: address, WPE_NODE_APP_ID: "tray", WPE_NODE_APP_NAME: "Tray" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const messages = [];
    const waiting = [];
    createInterface({ input: own.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const wait = waiting.find((entry) => entry.match(message));
      if (wait) {
        waiting.splice(waiting.indexOf(wait), 1);
        wait.resolve(message);
      } else messages.push(message);
    });
    const expect = (match, what) => {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 10000);
        waiting.push({ match, resolve });
      });
    };
    const send = (message) => own.stdin.write(`${JSON.stringify(message)}\n`);

    const ready = await expect((message) => message.type === "ready", "ready");
    assert.deepEqual(Object.keys(ready.power).sort(), ["idle", "idle_since_us", "locked", "on_battery"]);
    const menu = [
      { id: 1, type: "checkbox", label: "Mute", enabled: true, checked: true, submenu: [] },
      { id: 2, type: "submenu", label: "More", enabled: true, checked: false, submenu: [{ id: 3, type: "normal", label: "Inner", enabled: false, checked: false, submenu: [] }] },
    ];
    send({ type: "request", request_id: 1, request: { kind: "set_tray", tray: { id: 9, icon: "/icons/tray.png", tooltip: "Tip", title: "Title", menu } } });
    const set = await expect((message) => message.type === "response" && message.request_id === 1, "set_tray");
    assert.equal(set.ok, true, set.error);
    const { service, path } = set.result;
    const item = (name) => gdbus("--dest", service, "--object-path", path, "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", name);
    assert.equal(item("Id"), "(<'tray'>,)");
    assert.equal(item("IconName"), "(<'tray'>,)");
    assert.equal(item("IconThemePath"), "(<'/icons'>,)");
    assert.match(item("ToolTip"), /'Tip'/);
    const layout = gdbus("--dest", service, "--object-path", `${path}/menu`, "--method", "com.canonical.dbusmenu.GetLayout", "--", "0", "-1", "[]");
    assert.match(layout, /'label': <'Mute'>.*'toggle-type': <'checkmark'>, 'toggle-state': <1>/);
    assert.match(layout, /'children-display': <'submenu'>\}, \[<\(3, \{'label': <'Inner'>, 'enabled': <false>\}/);

    gdbus("--dest", service, "--object-path", `${path}/menu`, "--method", "com.canonical.dbusmenu.Event", "--", "1", "clicked", "<''>", "0");
    assert.equal((await expect((message) => message.type === "tray_event" && message.kind === "menu_click", "menu_click")).item_id, 1);
    gdbus("--dest", service, "--object-path", path, "--method", "org.kde.StatusNotifierItem.Activate", "--", "0", "0");
    await expect((message) => message.type === "tray_event" && message.kind === "click" && message.tray_id === 9, "click");

    send({ type: "request", request_id: 2, request: { kind: "remove_tray", id: 9 } });
    await expect((message) => message.type === "response" && message.request_id === 2, "remove_tray");
    // The item's own connection is gone, which is how panels know to drop it.
    assert.equal(ask_bus("NameHasOwner", service), "(false,)");

    const fake = process.env.WPE_NODE_FAKE_NOTIFICATIONS;
    if (!fake) return;
    notifications = spawn(fake, [], { env: { ...environment, DBUS_SESSION_BUS_ADDRESS: address }, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      createInterface({ input: notifications.stdout }).once("line", resolve);
      notifications.once("error", reject);
      setTimeout(() => reject(new Error("the fake notification service did not start")), 10000);
    });
    const fake_call = (method, ...args) =>
      gdbus("--dest", "org.freedesktop.Notifications", "--object-path", "/org/freedesktop/Notifications", "--method", `org.wpe_node.FakeNotifications.${method}`, "--", ...args);
    send({ type: "request", request_id: 3, request: { kind: "notify", id: 5, title: "Due", body: "Pay rent", urgency: "critical", silent: true, actions: ["Open", "Snooze"] } });
    const shown = await expect((message) => message.type === "response" && message.request_id === 3, "notify");
    assert.equal(shown.ok, true, shown.error);
    const last = fake_call("Last");
    assert.match(last, /'Due', 'Pay rent', \['default', '', '0', 'Open', '1', 'Snooze'\]/);
    assert.match(last, /'urgency': <byte 0x02>/);
    assert.match(last, /'suppress-sound': <true>/);
    assert.match(last, /'desktop-entry': <'tray'>/);

    fake_call("Invoke", String(shown.result), "default");
    await expect((message) => message.type === "notification_event" && message.id === 5 && message.kind === "clicked", "clicked");
    fake_call("Invoke", String(shown.result), "1");
    assert.equal((await expect((message) => message.type === "notification_event" && message.kind === "action", "action")).index, 1);
    send({ type: "request", request_id: 4, request: { kind: "close_notification", id: 5 } });
    await expect((message) => message.type === "notification_event" && message.id === 5 && message.kind === "closed", "closed");
  } finally {
    notifications?.kill("SIGKILL");
    own.kill("SIGKILL");
    bus.kill("SIGKILL");
  }
});

// The counts on two apps' icons in one daemon, heard on a private session bus the way a dock hears them.
if (has_tool("dbus-daemon") && has_tool("gdbus") && has_tool("dbus-monitor")) await check("each app's count reaches the docks by its desktop file, from a connection that lasts as long as the app", async () => {
  const { address, bus, ask_bus } = await start_bus("dock-bus");
  const dock_socket = join(root, "dock-runtime", "wpe.sock");
  const daemon = spawn(host_binary, ["--socket", dock_socket], { env: { ...environment, DBUS_SESSION_BUS_ADDRESS: address }, stdio: ["ignore", "pipe", "inherit"] });
  const monitor = spawn("dbus-monitor", ["--address", address, "interface='com.canonical.Unity.LauncherEntry'"], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    let heard = "";
    monitor.stdout.on("data", (chunk) => (heard += chunk));
    const update = /sender=(\S+) .*interface=com\.canonical\.Unity\.LauncherEntry; member=Update\s+string "([^"]*)"\s+array \[\s+dict entry\(\s+string "count"\s+variant\s+int64 (\d+)\s+\)\s+dict entry\(\s+string "count-visible"\s+variant\s+boolean (\w+)/g;
    const updates = () => [...heard.matchAll(update)].map(([, sender, uri, count, visible]) => ({ sender, uri, count: Number(count), visible: visible === "true" }));
    const wait_until = async (is_true, what) => {
      for (let tries = 0; !is_true() && tries < 200; tries++) await new Promise((done) => setTimeout(done, 50));
      assert.ok(is_true(), `timed out waiting for ${what}; heard ${heard}`);
    };
    // The next updates, by what a dock shows of them.
    let read = 0;
    const next = async (length) => {
      await wait_until(() => updates().length >= read + length, `${length} updates`);
      const found = updates().slice(read);
      read += found.length;
      return found.map(({ uri, count, visible }) => [uri, count, visible]);
    };
    // The monitor says NameAcquired or similar once it hears the bus.
    await wait_until(() => heard.length > 0, "dbus-monitor");
    await new Promise((resolve, reject) => {
      createInterface({ input: daemon.stdout }).once("line", resolve);
      daemon.once("exit", (code) => reject(new Error(`host exited with ${code} before listening`)));
    });

    const connection = connect(dock_socket);
    await connection.opened;
    for (const app of ["mail", "tasks"]) connection.send({ attach: { app, name: app } });
    const set = async (app, count, desktop_file = `${app}.desktop`) => {
      const id = ++request_id;
      connection.send({ app, message: { type: "request", request_id: id, request: { kind: "set_badge", desktop_file, count } } });
      return (await connection.expect(response(app, id), `set_badge ${id}`)).message;
    };

    // No count to take off sends nothing, and the same count is sent once.
    assert.equal((await set("mail", 0)).ok, true);
    assert.equal((await set("mail", 3)).ok, true);
    assert.equal((await set("mail", 3)).ok, true);
    await set("mail", 0);
    await set("mail", 4);
    await set("tasks", 7);
    assert.deepEqual(await next(4), [
      ["application://mail.desktop", 3, true],
      ["application://mail.desktop", 0, false],
      ["application://mail.desktop", 4, true],
      ["application://tasks.desktop", 7, true],
    ]);
    const [mail, , mail_again, tasks] = updates().map(({ sender }) => sender);
    assert.equal(mail_again, mail);
    assert.notEqual(tasks, mail);

    // A dock that starts now is told both counts.
    assert.equal(ask_bus("RequestName", "com.canonical.Unity", "0"), "(uint32 1,)");
    assert.deepEqual((await next(2)).sort(), [
      ["application://mail.desktop", 4, true],
      ["application://tasks.desktop", 7, true],
    ]);

    // Another desktop file moves the count to that file's icon.
    await set("mail", 4, "org.example.Mail.desktop");
    assert.deepEqual(await next(2), [
      ["application://mail.desktop", 0, false],
      ["application://org.example.Mail.desktop", 4, true],
    ]);

    // An app that ends takes its own count along, and leaves the other's.
    connection.send({ detach: "mail" });
    assert.deepEqual(await next(1), [["application://org.example.Mail.desktop", 0, false]]);
    await wait_until(() => ask_bus("NameHasOwner", mail) === "(false,)", "the ended app's connection to close");
    assert.equal(ask_bus("NameHasOwner", tasks), "(true,)");

    assert.match((await set("tasks", -1)).error, /a count from 0 up/);
    connection.send({ app: "tasks", message: { type: "quit" } });
    assert.deepEqual(await next(1), [["application://tasks.desktop", 0, false]]);
    connection.end();
  } finally {
    monitor.kill("SIGKILL");
    daemon.kill("SIGKILL");
    bus.kill("SIGKILL");
  }
});

// WebKit's own processes may still be writing their last files as they end.
rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
