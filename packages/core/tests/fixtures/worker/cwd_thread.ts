// Runs in a worker as a hand-off's app would: takes the folder it was launched from, then reports what it sees.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { use_working_directory } from "../../../src/node/cli.ts";

use_working_directory(workerData.cwd);
parentPort?.postMessage({ cwd: process.cwd(), resolved: resolve("notes.txt"), marker_found: existsSync("marker") });
