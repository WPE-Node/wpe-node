// The main process's line to a window host: the protocol over any connection, a host of the app's own, and a host shared by many apps.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { DisplayInfo, HostMessage, HostRequest, MainMessage, SharedHostLine, SharedMainLine } from "../shared/protocol.ts";

// ============================================================================
// Rendering
// ============================================================================

export type RenderingMode = "hybrid" | "gpu" | "software";

export function rendering_mode(value: string | undefined): RenderingMode {
  return value === "gpu" || value === "software" ? value : "hybrid";
}

// The host's environment for a rendering mode: hybrid draws pages on the CPU and composites them on the GPU, which measured fastest on GLES 2.0 phones.
export function host_environment(base: NodeJS.ProcessEnv, mode: RenderingMode, app_name: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base, X_WEBVIEW_RENDERING: mode, X_WEBVIEW_APP_NAME: app_name, X_WEBVIEW_APP_ID: app_name };
  if (mode === "software") {
    environment.WEBKIT_DISABLE_COMPOSITING_MODE = "1";
    return environment;
  }
  delete environment.WEBKIT_DISABLE_COMPOSITING_MODE;
  environment.GDK_GL ??= "gles";
  environment.WEBKIT_SKIA_ENABLE_CPU_RENDERING = mode === "gpu" ? "0" : "1";
  return environment;
}

// ============================================================================
// Link
// ============================================================================

export interface ReadyInfo {
  displays: DisplayInfo[];
  system_dark: boolean;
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
      this.emit("host_ready", { displays: message.displays, system_dark: message.system_dark });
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
  gjs: string;
  environment: NodeJS.ProcessEnv;
  host_script?: string;
}

function start_host_process(options: SpawnHostOptions): ChildProcessWithoutNullStreams {
  const host_script = options.host_script ?? fileURLToPath(new URL("../host/main.js", import.meta.url));
  const child = spawn(options.gjs, ["-m", host_script], { env: options.environment, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.pipe(process.stderr);
  // A host going down stops reading before it exits, so a write in between fails; its exit is what reports the loss.
  child.stdin.on("error", () => undefined);
  return child;
}

const missing_host_hint = "is gjs with GTK 3 and WebKitGTK 4.1 installed?";

// Starts a GJS window host for this app alone and links to it over its standard input and output.
export function spawn_host(options: SpawnHostOptions): HostLink {
  const child = start_host_process(options);
  const connection: HostConnection = {
    write: (line) => void (child.stdin.writable && child.stdin.write(line)),
    end: () => void child.stdin.end(),
    on_line: (listener) => void createInterface({ input: child.stdout }).on("line", listener),
    on_close: (listener) => void child.once("exit", listener),
    on_error: (listener) => void child.once("error", listener),
  };
  return new ProtocolHostLink(connection, (code) => `The window host stopped before it was ready (exit code ${code}); ${missing_host_hint}`);
}

// ============================================================================
// A host shared by many apps
// ============================================================================

interface AttachedApp {
  line_listeners: ((line: string) => void)[];
  close_listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[];
  closed: boolean;
}

// One GJS window host for many apps. Each app attaches as a session of its own, with its own windows and website data,
// and gets a link that speaks the same protocol as a host of its own, so the electron module cannot tell the two apart.
export class SharedHost {
  readonly ready: Promise<void>;
  #child: ChildProcessWithoutNullStreams;
  #apps = new Map<string, AttachedApp>();
  #exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  constructor(options: SpawnHostOptions) {
    this.#child = start_host_process(options);
    let is_ready = false;
    this.ready = new Promise((resolve, reject) => {
      this.#child.once("error", reject);
      this.#child.once("exit", (code) => {
        if (!is_ready) reject(new Error(`The shared window host stopped before it was ready (exit code ${code}); ${missing_host_hint}`));
      });
      createInterface({ input: this.#child.stdout }).on("line", (line) => {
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
    this.#child.once("exit", (code, signal) => {
      this.#exit = { code, signal };
      for (const app of this.#apps.values()) close_app(app, code, signal);
      this.#apps.clear();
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
      write: (line) => this.#write_raw(`{"app":${JSON.stringify(app_id)},"message":${line.trimEnd()}}\n`),
      end: () => {
        if (this.#apps.get(app_id) !== app) return;
        this.#apps.delete(app_id);
        this.#write({ detach: app_id });
        close_app(app, 0, null);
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
    }
    return connection;
  }

  // Ends the host and every app's windows with it.
  stop(): void {
    this.#child.stdin.end();
  }

  #write(line: SharedMainLine): void {
    this.#write_raw(`${JSON.stringify(line)}\n`);
  }

  #write_raw(text: string): void {
    if (this.#child.stdin.writable) this.#child.stdin.write(text);
  }
}

function close_app(app: AttachedApp, code: number | null, signal: NodeJS.Signals | null): void {
  if (app.closed) return;
  app.closed = true;
  for (const listener of app.close_listeners) listener(code, signal);
}
