/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Runs in a worker as an app's main code would: chooses the worker backend, then asks the shared host for something.
import { workerData, parentPort } from "node:worker_threads";

import { host, use_backend } from "../../../src/node/runtime.ts";
import { worker_backend } from "../../../src/node/worker_link.ts";

use_backend(worker_backend(workerData.port));
const link = host();
await link.ready;
const clipboard = await link.request<string>({ kind: "read_clipboard" });
parentPort?.postMessage({ clipboard });
link.stop();
