/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Handing an app to a platform's app runner: when a platform that runs apps its own way listens on launch.sock (a desktop
// running trusted apps as workers, say), `wpe-node <app>` asks it to run the app instead of running it here, and then
// stands for the app until it ends, so whatever started the launcher (a desktop file, autostart, a terminal) still sees
// it run and exit. The WPE host daemon never listens here: it draws windows, it does not run apps.

import { connect, type Socket } from "node:net";
import { join } from "node:path";

// One request per connection, one JSON line each way.
export interface Launch {
  v: 1;
  // A packaged app's launcher, or the app's folder or main file, as the `wpe-node` command takes them.
  target: string;
  args: string[];
  cwd: string;
  // The launcher's environment, so an app the runner takes starts from the variables it was launched with; a runner
  // may keep its own values for some, such as the display's.
  env?: Record<string, string>;
}

export type Reply =
  | { started: string } // the app's id; an `ended` line follows when it stops
  | { ended: number }
  | { running: true } // the app already runs in the runner
  | { standalone: true } // the runner leaves this app to run itself, here
  | { error: string };

export function socket_path(environment: NodeJS.ProcessEnv): string | null {
  const runtime = environment.XDG_RUNTIME_DIR;
  return runtime ? join(runtime, "wpe-node", "launch.sock") : null;
}

// What the launcher hands over for its arguments: a packaged app is named by its launcher, which the runner resolves
// to the app the same way, and otherwise the first argument is the app.
export function launch_for(arguments_given: string[], environment: NodeJS.ProcessEnv, cwd: string): Launch {
  const env = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (environment.WPE_NODE_PACKAGED_APP && environment.WPE_NODE_LAUNCHER)
    return { v: 1, target: environment.WPE_NODE_LAUNCHER, args: arguments_given, cwd, env };
  const [target = ".", ...args] = arguments_given;
  return { v: 1, target, args, cwd, env };
}

// Asks the app runner to run the app. Resolves to the app's exit code once it ends there, or to null when the app
// should run here instead: no runner listens, `WPE_NODE_STANDALONE` is set, the runner answers that the app runs itself
// (an app it does not trust to share its process, say), or the app already runs there (this launch then reaches it
// through its own single-instance lock, as a second launch of any app does). The runner refusing the app is an error.
export async function hand_to_runner(launch: Launch, environment: NodeJS.ProcessEnv): Promise<number | null> {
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
          settle(new Error(`The app runner sent a line that is not JSON: ${line}`));
          return;
        }
        if ("started" in reply) started = true;
        else if ("ended" in reply) settle(reply.ended);
        else if ("running" in reply || "standalone" in reply) settle(null);
        else if ("error" in reply) settle(new Error(`The app runner did not run the app: ${reply.error}`));
      }
    });
    // The runner going away takes the app with it, so the launcher reports a failure; before the runner took the app,
    // it runs here.
    socket.on("close", () => settle(started ? 1 : null));
    socket.on("error", () => undefined);
    socket.write(`${JSON.stringify(launch)}\n`);
  });
}

// A socket file left by a runner that is gone refuses the connection: that is no runner, not an error.
function open(path: string): Promise<Socket | null> {
  return new Promise((resolve_open) => {
    const socket = connect(path);
    socket.once("connect", () => resolve_open(socket));
    socket.once("error", () => resolve_open(null));
  });
}
