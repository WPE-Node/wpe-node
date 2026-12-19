/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Runs two apps in one real window host and reports whether their windows, answers and website data stay apart.
// Run by scripts/smoke_shared.sh, from the built package.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { SharedHost } from "../../dist/node/host_link.js";

const page = pathToFileURL(join(import.meta.dirname, "shared", "page.html")).href;
const shared = new SharedHost({ host: process.env.WPE_NODE_HOST ?? "wpe-node-host", environment: process.env });
await shared.ready;

const open_window = (link) =>
  new Promise((resolve) => {
    const events = [];
    link.on("message", (message) => {
      if (message.type !== "window_event" || message.window_id !== 1) return;
      events.push(message.event.kind);
      if (message.event.kind === "did_finish_load") resolve(events);
    });
    link.send({ type: "create_window", window_id: 1, settings: { title: "shared", width: 300, height: 200 } });
    link.send({ type: "window", window_id: 1, command: { kind: "load_url", url: page } });
  });

const one = shared.link("wpe-node-check-one", "Check One");
const two = shared.link("wpe-node-check-two", "Check Two");
await Promise.all([one.ready, two.ready]);
const [one_events, two_events] = await Promise.all([open_window(one), open_window(two)]);

const run = (link, code) => link.request({ kind: "execute_javascript", window_id: 1, code });
const report = {
  both_loaded: one_events.includes("did_finish_load") && two_events.includes("did_finish_load"),
  one_title: await run(one, "localStorage.setItem('owner', 'one'); document.title"),
  two_sees_owner: await run(two, "localStorage.getItem('owner')"),
  one_sees_owner: await run(one, "localStorage.getItem('owner')"),
  data_folders: ["wpe-node-check-one", "wpe-node-check-two"].map((id) => existsSync(join(process.env.XDG_DATA_HOME ?? "", id))),
};
two.stop();
await new Promise((resolve) => setTimeout(resolve, 500));
report.one_after_two_left = await run(one, "1 + 1");
shared.stop();

const passed = report.both_loaded && report.one_title === "shared page" && report.two_sees_owner === null && report.one_sees_owner === "one" && report.data_folders.every(Boolean) && report.one_after_two_left === 2;
console.log(JSON.stringify({ passed, report }));
process.exit(passed ? 0 : 1);
