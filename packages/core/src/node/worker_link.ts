/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Carries an app's connection to a shared window host across a MessagePort, so the app's main code can run in a worker
// of a process that hosts many apps, while that process alone talks to the host.

import type { MessagePort } from "node:worker_threads";

import { ProtocolHostLink, type HostConnection } from "./host_link.ts";
import type { Backend } from "./runtime.ts";

// What crosses the port: lines each way, the app ending its connection, and the host closing it.
type PortMessage = { line: string } | { end: true } | { close: [number | null, NodeJS.Signals | null] };

// The hosting process's side: relays the app's lines between its connection and the worker's port.
export function serve_port(connection: HostConnection, port: MessagePort): void {
  connection.on_line((line) => port.postMessage({ line } satisfies PortMessage));
  connection.on_close((code, signal) => port.postMessage({ close: [code, signal] } satisfies PortMessage));
  port.on("message", (message: PortMessage) => {
    if ("line" in message) connection.write(message.line);
    else if ("end" in message) connection.end();
  });
}

// The worker's side: a connection that speaks through the port.
export function port_connection(port: MessagePort): HostConnection {
  const line_listeners: ((line: string) => void)[] = [];
  const close_listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
  let closed = false;
  port.on("message", (message: PortMessage) => {
    if ("line" in message) for (const listener of line_listeners) listener(message.line);
    else if ("close" in message && !closed) {
      closed = true;
      for (const listener of close_listeners) listener(...message.close);
      port.close();
    }
  });
  return {
    write: (line) => void (closed || port.postMessage({ line } satisfies PortMessage)),
    end: () => void (closed || port.postMessage({ end: true } satisfies PortMessage)),
    on_line: (listener) => void line_listeners.push(listener),
    on_close: (listener) => void close_listeners.push(listener),
    on_error: () => undefined,
  };
}

// The backend for an app run as a worker: its window host is the shared one, reached through the port, and quitting
// ends the worker alone.
export function worker_backend(port: MessagePort): Backend {
  return {
    start_host: (app) => new ProtocolHostLink(port_connection(port), (code) => `The shared window host stopped before ${app.name} was ready (exit code ${code}).`),
    exit: (code) => void process.exit(code),
  };
}
