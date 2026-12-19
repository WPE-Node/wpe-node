/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { plan_completion } from "../src/node/completion.ts";

// Runs a plan the way the host does, in one page: the script, then the awaited read.
async function run(code: string, page = createContext({})): Promise<unknown> {
  const plan = plan_completion(code);
  if (!plan) return await runInContext(code, page);
  expect(runInContext(plan.script, page)).toBeUndefined();
  return await runInContext(plan.read, page);
}

describe("plan_completion", () => {
  it("leaves a lone expression, a lone statement and code that does not parse to the host", () => {
    expect(plan_completion("6 * 7")).toBeNull();
    expect(plan_completion("new Promise((done) => done(1))")).toBeNull();
    expect(plan_completion("let x = 1;")).toBeNull();
    expect(plan_completion("this is not code")).toBeNull();
    expect(plan_completion("let x = 1; let y = 2;")).toBeNull();
  });

  it("gives the last statement's value, awaited when it is a promise", async () => {
    expect(await run("const a = 6; a * 7")).toBe(42);
    expect(await run("console.log('x'); new Promise((done) => setTimeout(() => done('late'), 5))", createContext({ console: { log() {} }, setTimeout }))).toBe("late");
  });

  it("keeps the script's top-level declarations on the page and leaves nothing else there", async () => {
    const page = createContext({});
    expect(await run("var kept = 2; kept + 1; // trailing comment", page)).toBe(3);
    expect(runInContext("kept", page)).toBe(2);
    expect(Object.keys(runInContext("globalThis", page)).filter((key) => key.startsWith("__wpe_node"))).toEqual([]);
  });

  it("passes a rejected promise on as the rejection", async () => {
    await expect(run("1; Promise.reject(new Error('no'))")).rejects.toThrow("no");
  });
});
