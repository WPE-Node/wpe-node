/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The value of a script made of several statements, as Electron's executeJavaScript gives it: the last statement's,
// awaited when it is a promise. The host awaits a lone expression itself; a script runs as a script there, whose value
// WebKit cannot hand back when it is a promise, so its last expression is kept on the page and awaited in a second step.
import { parse } from "acorn";

export interface CompletionPlan {
  // The script as it is, but leaving its last expression's value on the page under `key`, and itself giving nothing.
  script: string;
  // An expression giving that value, awaited, and taking it off the page.
  read: string;
}

let next_key = 0;

// Null when the host can run the code as it is: a lone statement, code that does not parse (the page reports the
// error), or a script whose last statement is not an expression and so gives no value to await.
export function plan_completion(code: string): CompletionPlan | null {
  let program;
  try {
    program = parse(code, { ecmaVersion: "latest", sourceType: "script" });
  } catch {
    return null;
  }
  const last = program.body.at(-1);
  if (program.body.length < 2 || last?.type !== "ExpressionStatement" || "directive" in last) return null;
  const key = `__wpe_node_value_${next_key++}`;
  const slot = `globalThis[${JSON.stringify(key)}]`;
  const expression = code.slice(last.expression.start, last.expression.end);
  const script = `${code.slice(0, last.start)}${slot} = (${expression});${code.slice(last.end)}\n;void 0;`;
  const read = `(async () => { try { return await ${slot}; } finally { delete ${slot}; } })()`;
  return { script, read };
}
