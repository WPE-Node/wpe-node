// The main process's line to a window host: the protocol over any connection, and starting a host of the app's own.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { DisplayInfo, HostMessage, HostRequest, MainMessage } from "../shared/protocol.ts";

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

// Starts a GJS window host for this app alone and links to it over its standard input and output.
export function spawn_host(options: SpawnHostOptions): HostLink {
  const host_script = options.host_script ?? fileURLToPath(new URL("../host/main.js", import.meta.url));
  const child = spawn(options.gjs, ["-m", host_script], { env: options.environment, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.pipe(process.stderr);
  const connection: HostConnection = {
    write: (line) => void (child.stdin.writable && child.stdin.write(line)),
    end: () => void child.stdin.end(),
    on_line: (listener) => void createInterface({ input: child.stdout }).on("line", listener),
    on_close: (listener) => void child.once("exit", listener),
    on_error: (listener) => void child.once("error", listener),
  };
  return new ProtocolHostLink(connection, (code) => `The window host stopped before it was ready (exit code ${code}); is gjs with GTK 3 and WebKitGTK 4.1 installed?`);
}
