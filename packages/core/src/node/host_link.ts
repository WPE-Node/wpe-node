/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The main process's line to a window host: the protocol over any connection, a host of the app's own, a host shared by
// many apps, and the host daemon on its socket.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

import type { DisplayInfo, HostMessage, HostRequest, MainMessage, PowerState, SharedHostLine, SharedMainLine } from "../shared/protocol.ts";

// ============================================================================
// Rendering
// ============================================================================

export type RenderingMode = "hybrid" | "gpu" | "software";

export function rendering_mode(value: string | undefined): RenderingMode {
  return value === "gpu" || value === "software" ? value : "hybrid";
}

// The host's environment for a rendering mode: hybrid draws pages on the CPU and composites them on the GPU, which
// measured fastest on GLES 2.0 phones; software keeps the GPU out entirely.
export function host_environment(base: NodeJS.ProcessEnv, mode: RenderingMode, app_name: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base, WPE_NODE_RENDERING: mode, WPE_NODE_APP_NAME: app_name, WPE_NODE_APP_ID: app_name };
  environment.WEBKIT_SKIA_ENABLE_CPU_RENDERING = mode === "gpu" ? "0" : "1";
  if (mode === "software") environment.LIBGL_ALWAYS_SOFTWARE = "1";
  return environment;
}

// ============================================================================
// Link
// ============================================================================

export interface ReadyInfo {
  displays: DisplayInfo[];
  system_dark: boolean;
  power?: PowerState;
}

// What the electron module needs from a window host, whichever backend provides it.
export interface HostLink {
  readonly ready: Promise<ReadyInfo>;
  send(message: MainMessage): void;
  request<Result>(request: HostRequest): Promise<Result>;
  stop(): void;
  on(event: "message", listener: (message: HostMessage) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "message", listener: (message: HostMessage) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

// One window host's two directions: lines to it, lines from it, and its end.
export interface HostConnection {
  write(line: string): void;
  end(): void;
  on_line(listener: (line: string) => void): void;
  on_close(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on_error(listener: (error: Error) => void): void;
}

// The protocol in JSON lines over a connection: waits for the host to be ready, pairs requests with responses and hands every other message on.
export class ProtocolHostLink extends EventEmitter implements HostLink {
  readonly ready: Promise<ReadyInfo>;
  #connection: HostConnection;
  #next_request_id = 1;
  #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #is_ready = false;

  // describe_early_stop words the failure when the host stops before it is ready.
  constructor(connection: HostConnection, describe_early_stop: (code: number | null) => string) {
    super();
    this.#connection = connection;
    this.ready = new Promise((resolve, reject) => {
      this.once("host_ready", resolve);
      connection.on_error(reject);
      connection.on_close((code) => {
        if (!this.#is_ready) reject(new Error(describe_early_stop(code)));
      });
    });
    // A start that fails is reported to whoever awaits ready, not as an unhandled rejection.
    this.ready.catch(() => undefined);

    connection.on_close((code, signal) => {
      for (const pending of this.#pending.values()) pending.reject(new Error("The window host stopped."));
      this.#pending.clear();
      this.emit("exit", code, signal);
    });

    connection.on_line((line) => {
      if (!line.trim()) return;
      let message: HostMessage;
      try {
        message = JSON.parse(line) as HostMessage;
      } catch {
        process.stdout.write(`${line}\n`);
        return;
      }
      this.#receive(message);
    });
  }

  #receive(message: HostMessage): void {
    if (message.type === "ready") {
      this.#is_ready = true;
      this.emit("host_ready", { displays: message.displays, system_dark: message.system_dark, power: message.power });
      return;
    }
    if (message.type === "response") {
      const pending = this.#pending.get(message.request_id);
      this.#pending.delete(message.request_id);
      if (!pending) return;
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error ?? "The window host refused the request."));
      return;
    }
    this.emit("message", message);
  }

  send(message: MainMessage): void {
    this.#connection.write(`${JSON.stringify(message)}\n`);
  }

  async request<Result>(request: HostRequest): Promise<Result> {
    await this.ready;
    const request_id = this.#next_request_id++;
    const answer = new Promise<unknown>((resolve, reject) => this.#pending.set(request_id, { resolve, reject }));
    this.send({ type: "request", request_id, request });
    return (await answer) as Result;
  }

  stop(): void {
    this.send({ type: "quit" });
    this.#connection.end();
  }
}

// ============================================================================
// A host of the app's own
// ============================================================================

export interface SpawnHostOptions {
  // The wpe-node-host program.
  host: string;
  environment: NodeJS.ProcessEnv;
  // A host module for the host to load (`--module`), which gives a desktop shell's windows their roles.
  module?: string;
}

const missing_host_hint = "is wpe-node-host installed, or WPE_NODE_HOST set to it?";

function start_host_process(options: SpawnHostOptions): ChildProcessWithoutNullStreams {
  const args = ["--stdio", ...(options.module ? ["--module", options.module] : [])];
  const child = spawn(options.host, args, { env: options.environment, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.pipe(process.stderr);
  // A host going down stops reading before it exits, so a write in between fails; its exit is what reports the loss.
  child.stdin.on("error", () => undefined);
  return child;
}

// The two directions of a host started for this app alone, over its standard input and output.
function own_host_connection(options: SpawnHostOptions): HostConnection {
  const child = start_host_process(options);
  return {
    write: (line) => void (child.stdin.writable && child.stdin.write(line)),
    end: () => void child.stdin.end(),
    on_line: (listener) => void createInterface({ input: child.stdout }).on("line", listener),
    on_close: (listener) => void child.once("exit", listener),
    on_error: (listener) => void child.once("error", listener),
  };
}

// Starts a WPE host for this app alone and links to it over its standard input and output.
export function spawn_host(options: SpawnHostOptions): HostLink {
  return new ProtocolHostLink(own_host_connection(options), (code) => `The window host stopped before it was ready (exit code ${code}); ${missing_host_hint}`);
}

// One request answered while the app waits, as Electron's synchronous dialogs are: a host started for that request
// alone (`--once`) answers it and exits. Its windows, such as a message box, are its own.
export function request_once<Result>(options: SpawnHostOptions, request: HostRequest): Result {
  const args = ["--stdio", "--once", ...(options.module ? ["--module", options.module] : [])];
  const run = spawnSync(options.host, args, {
    env: options.environment,
    input: `${JSON.stringify({ type: "request", request_id: 1, request })}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw new Error(`Could not start the window host: ${run.error.message}; ${missing_host_hint}`);
  for (const line of run.stdout.split("\n")) {
    let message: HostMessage;
    try {
      message = JSON.parse(line) as HostMessage;
    } catch {
      continue;
    }
    if (message.type !== "response" || message.request_id !== 1) continue;
    if (!message.ok) throw new Error(message.error ?? "The window host refused the request.");
    return message.result as Result;
  }
  throw new Error(`The window host ended without answering (exit code ${run.status}).`);
}

// ============================================================================
// A host shared by many apps
// ============================================================================

interface AttachedApp {
  line_listeners: ((line: string) => void)[];
  close_listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[];
  closed: boolean;
}

// One WPE host for many apps. Each app attaches as a session of its own, with its own windows and website data, and
// gets a link that speaks the same protocol as a host of its own, so the electron module cannot tell the two apart.
// The host is either started here, as a desktop that runs many apps does, or the daemon already listening on its
// socket.
//
// Events, for an app runner keeping track of its apps: `app-attached` (app id, name) as an app's session starts,
// `app-detached` (app id) as one ends, and `exit` (code, signal) when the host is gone, taking every app's windows.
export class SharedHost extends EventEmitter {
  readonly ready: Promise<void>;
  #connection: HostConnection;
  #apps = new Map<string, AttachedApp>();
  #exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  // Starts a host for the apps of this process.
  constructor(options: SpawnHostOptions);
  // Uses a connection to a host that is already running; it is ready once connected.
  constructor(options: { connection: HostConnection; connected: Promise<void> });
  constructor(options: SpawnHostOptions | { connection: HostConnection; connected: Promise<void> }) {
    super();
    const started = "host" in options;
    this.#connection = started ? own_host_connection(options) : options.connection;
    let is_ready = false;
    this.ready = new Promise((resolve, reject) => {
      this.#connection.on_error(reject);
      this.#connection.on_close((code) => {
        if (!is_ready) reject(new Error(`The shared window host stopped before it was ready (exit code ${code}); ${missing_host_hint}`));
      });
      if (!started)
        options.connected.then(() => {
          is_ready = true;
          resolve();
        }, reject);
      this.#connection.on_line((line) => {
        if (!line.trim()) return;
        let parsed: SharedHostLine | HostMessage;
        try {
          parsed = JSON.parse(line) as SharedHostLine | HostMessage;
        } catch {
          process.stdout.write(`${line}\n`);
          return;
        }
        if ("app" in parsed) {
          const app = this.#apps.get(parsed.app);
          const message_line = JSON.stringify(parsed.message);
          for (const listener of app?.line_listeners ?? []) listener(message_line);
          return;
        }
        if (parsed.type === "ready") {
          is_ready = true;
          resolve();
        }
      });
    });
    // A start that fails is reported to whoever awaits ready, not as an unhandled rejection.
    this.ready.catch(() => undefined);
    this.#connection.on_close((code, signal) => {
      this.#exit = { code, signal };
      for (const app of this.#apps.values()) close_app(app, code, signal);
      this.#apps.clear();
      this.emit("exit", code, signal);
    });
  }

  // Attaches an app by its id, which also names where WebKit keeps its website data, and links to its session.
  link(app_id: string, name: string): HostLink {
    return new ProtocolHostLink(this.connect(app_id, name), (code) => `The shared window host stopped before ${name} was ready (exit code ${code}).`);
  }

  // Attaches an app and gives the bare connection to its session, for a link made elsewhere, such as in the app's own worker.
  connect(app_id: string, name: string): HostConnection {
    if (this.#apps.has(app_id)) throw new Error(`${app_id} is already attached to this window host.`);
    const app: AttachedApp = { line_listeners: [], close_listeners: [], closed: false };
    this.#apps.set(app_id, app);
    const connection: HostConnection = {
      write: (line) => this.#connection.write(`{"app":${JSON.stringify(app_id)},"message":${line.trimEnd()}}\n`),
      end: () => {
        if (this.#apps.get(app_id) !== app) return;
        this.#apps.delete(app_id);
        this.#write({ detach: app_id });
        close_app(app, 0, null);
        this.emit("app-detached", app_id);
      },
      on_line: (listener) => void app.line_listeners.push(listener),
      on_close: (listener) => void app.close_listeners.push(listener),
      on_error: () => undefined,
    };
    if (this.#exit) {
      const { code, signal } = this.#exit;
      queueMicrotask(() => close_app(app, code, signal));
    } else {
      this.#write({ attach: { app: app_id, name } });
      this.emit("app-attached", app_id, name);
    }
    return connection;
  }

  // Ends the host started here, and every app's windows with it; for the daemon, ends this process's link to it.
  stop(): void {
    this.#connection.end();
  }

  #write(line: SharedMainLine): void {
    this.#connection.write(`${JSON.stringify(line)}\n`);
  }
}

function close_app(app: AttachedApp, code: number | null, signal: NodeJS.Signals | null): void {
  if (app.closed) return;
  app.closed = true;
  for (const listener of app.close_listeners) listener(code, signal);
}

// ============================================================================
// The host daemon
// ============================================================================

// Where the host daemon listens: WPE_NODE_HOST_SOCKET when set (empty turns joining it off), else
// $XDG_RUNTIME_DIR/wpe-node/wpe.sock.
export function daemon_socket_path(environment: NodeJS.ProcessEnv): string | null {
  if (environment.WPE_NODE_HOST_SOCKET !== undefined) return environment.WPE_NODE_HOST_SOCKET || null;
  return environment.XDG_RUNTIME_DIR ? join(environment.XDG_RUNTIME_DIR, "wpe-node", "wpe.sock") : null;
}

// The two directions of a Unix socket connection.
function socket_connection(socket: Socket): HostConnection {
  // A daemon going down closes the socket; its close is what reports the loss.
  socket.on("error", () => undefined);
  return {
    write: (line) => void (socket.writable && socket.write(line)),
    end: () => void socket.end(),
    // readline passes the socket's errors on, and the close reports them.
    on_line: (listener) => void createInterface({ input: socket }).on("line", listener).on("error", () => undefined),
    on_close: (listener) => void socket.once("close", () => listener(null, null)),
    on_error: () => undefined,
  };
}

// Connects to the host daemon at path; the promise settles once the daemon answers, or fails when nothing does.
export function connect_daemon(path: string): { shared: SharedHost; connected: Promise<void> } {
  const socket = createConnection(path);
  const connected = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  connected.catch(() => undefined);
  return { shared: new SharedHost({ connection: socket_connection(socket), connected }), connected };
}

// A connection whose other end is chosen later: what is written or listened for meanwhile is handed on then.
function deferred_connection(): { connection: HostConnection; settle(target: HostConnection): void } {
  let target: HostConnection | null = null;
  const pending: ((target: HostConnection) => void)[] = [];
  const later = (action: (target: HostConnection) => void) => (target ? action(target) : pending.push(action));
  return {
    connection: {
      write: (line) => later((each) => each.write(line)),
      end: () => later((each) => each.end()),
      on_line: (listener) => later((each) => each.on_line(listener)),
      on_close: (listener) => later((each) => each.on_close(listener)),
      on_error: (listener) => later((each) => each.on_error(listener)),
    },
    settle(chosen) {
      target = chosen;
      for (const action of pending.splice(0)) action(chosen);
    },
  };
}

// Joins the host daemon at socket_path as app_id when the daemon answers there, or starts a host of the app's own when
// nothing does, as on a desktop that runs no daemon or after one ended and left its socket behind.
export function join_daemon_or_spawn(socket_path: string, app_id: string, name: string, own: SpawnHostOptions): HostLink {
  const deferred = deferred_connection();
  const { shared, connected } = connect_daemon(socket_path);
  connected.then(
    () => deferred.settle(shared.connect(app_id, name)),
    () => deferred.settle(own_host_connection(own)),
  );
  return new ProtocolHostLink(deferred.connection, (code) => `The window host stopped before ${name} was ready (exit code ${code}); ${missing_host_hint}`);
}
