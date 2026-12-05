// Handing an app to a running host: when a WPE-Node host is up (a desktop running many apps, or the shared WPE host
// daemon), `wpe-node <app>` asks it to run the app instead of starting a runtime of its own, and then stands for the app
// until it ends, so whatever started the launcher (a desktop file, autostart, a terminal) still sees it run and exit.

import { connect, type Socket } from "node:net";
import { join } from "node:path";

// One request per connection, one JSON line each way.
export interface Launch {
  v: 1;
  // A packaged app's launcher, or the app's folder or main file, as the `wpe-node` command takes them.
  target: string;
  args: string[];
  cwd: string;
}

export type Reply =
  | { started: string } // the app's id; an `ended` line follows when it stops
  | { ended: number }
  | { running: true } // the app already runs in the host
  | { error: string };

export function socket_path(environment: NodeJS.ProcessEnv): string | null {
  const runtime = environment.XDG_RUNTIME_DIR;
  return runtime ? join(runtime, "wpe-node", "host.sock") : null;
}

// What the launcher hands over for its arguments: a packaged app is named by its launcher, which the host resolves to
// the app the same way, and otherwise the first argument is the app.
export function launch_for(arguments_given: string[], environment: NodeJS.ProcessEnv, cwd: string): Launch {
  if (environment.WPE_NODE_PACKAGED_APP && environment.WPE_NODE_LAUNCHER)
    return { v: 1, target: environment.WPE_NODE_LAUNCHER, args: arguments_given, cwd };
  const [target = ".", ...args] = arguments_given;
  return { v: 1, target, args, cwd };
}

// Asks the host to run the app. Resolves to the app's exit code once it ends in the host, or to null when the app
// should run here instead: no host is up, `WPE_NODE_STANDALONE` is set, or the app already runs there (this launch then
// reaches it through its own single-instance lock, as a second launch of any app does). The host refusing the app is
// an error.
export async function hand_to_host(launch: Launch, environment: NodeJS.ProcessEnv): Promise<number | null> {
  const path = socket_path(environment);
  if (!path || environment.WPE_NODE_STANDALONE) return null;

  const socket = await open(path);
  if (!socket) return null;

  return new Promise<number | null>((resolve_hand, reject_hand) => {
    let started = false;
    let settled = false;
    let buffer = "";
    const settle = (result: number | null | Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (result instanceof Error) reject_hand(result);
      else resolve_hand(result);
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let reply: Reply;
        try {
          reply = JSON.parse(line) as Reply;
        } catch {
          settle(new Error(`The WPE-Node host sent a line that is not JSON: ${line}`));
          return;
        }
        if ("started" in reply) started = true;
        else if ("ended" in reply) settle(reply.ended);
        else if ("running" in reply) settle(null);
        else if ("error" in reply) settle(new Error(`The WPE-Node host did not run the app: ${reply.error}`));
      }
    });
    // The host going away takes the app with it, so the launcher reports a failure; before the host took the app, it
    // runs here.
    socket.on("close", () => settle(started ? 1 : null));
    socket.on("error", () => undefined);
    socket.write(`${JSON.stringify(launch)}\n`);
  });
}

// A socket file left by a host that is gone refuses the connection: that is no host, not an error.
function open(path: string): Promise<Socket | null> {
  return new Promise((resolve_open) => {
    const socket = connect(path);
    socket.once("connect", () => resolve_open(socket));
    socket.once("error", () => resolve_open(null));
  });
}
