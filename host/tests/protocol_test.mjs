// Drives a real wpe-node-host over its socket, with WPE's headless backend, the way an app's main process will:
// attach, open a window, load a page, run JavaScript, keep two apps' storage apart, close, detach.
// Usage: node protocol_test.mjs path/to/wpe-node-host

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const host_binary = process.argv[2];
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
  const child = spawn(host_binary, [], { env: environment, stdio: ["ignore", "pipe", "inherit"] });
  const listening = new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => line.startsWith("listening ") && resolve());
    child.once("exit", (code) => reject(new Error(`host exited with ${code} before listening`)));
  });
  return { child, listening };
}

// A connection that collects the host's lines and waits for one that matches.
function connect() {
  const socket = createConnection(socket_path);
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
    assert.deepEqual(ready.message, { type: "ready", displays: [], system_dark: false });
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
  rmSync(root, { recursive: true, force: true });
}

console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
