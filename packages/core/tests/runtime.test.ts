/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import type { HostLink, ReadyInfo } from "../src/node/host_link.ts";
import { app_info, has_host, host, process_control, standalone_backend, use_backend, type AppInfo, type Backend } from "../src/node/runtime.ts";
import type { MainMessage } from "../src/shared/protocol.ts";

// A host link that answers nothing and records what it was sent, standing in for whatever host a backend provides.
function quiet_link(sent: MainMessage[]): HostLink {
  const link = Object.assign(new EventEmitter(), {
    ready: Promise.resolve<ReadyInfo>({ displays: [], system_dark: false }),
    send: (message: MainMessage) => void sent.push(message),
    request: async <Result>() => null as Result,
    stop: () => undefined,
  });
  return link as unknown as HostLink;
}

describe("backend", () => {
  it("is standalone until another is chosen", () => {
    expect(standalone_backend.start_host).toBeTypeOf("function");
    expect(has_host()).toBe(false);
  });

  it("starts the window host the chosen backend provides, for this app", () => {
    const started: AppInfo[] = [];
    const exits: number[] = [];
    const sent: MainMessage[] = [];
    const backend: Backend = {
      start_host: (app) => (started.push(app), quiet_link(sent)),
      exit: (code) => void exits.push(code),
    };

    use_backend(backend);
    const link = host();
    link.send({ type: "quit" });
    process_control.exit(4);

    expect(started).toEqual([app_info]);
    expect(host()).toBe(link);
    expect(sent).toEqual([{ type: "quit" }]);
    expect(exits).toEqual([4]);
  });

  it("refuses a new backend once the window host has started", () => {
    expect(() => use_backend(standalone_backend)).toThrow("before the window host starts");
  });
});
