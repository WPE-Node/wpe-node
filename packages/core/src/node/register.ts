/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Points every import or require of electron at WPE-Node's own module.

import { registerHooks } from "node:module";

// Run from source in tests the sibling is .ts, and built it is .js.
export const electron_url = new URL(import.meta.url.endsWith(".ts") ? "./electron.ts" : "./electron.js", import.meta.url).href;
const electron_names = new Set(["electron", "electron/main", "electron/common"]);

registerHooks({
  resolve(specifier, context, next) {
    if (electron_names.has(specifier)) return { url: electron_url, shortCircuit: true };
    return next(specifier, context);
  },
});
