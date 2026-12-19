/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const report = { has_api: typeof window.sample === "object" };
window.sample.on_hello(async (message) => {
  report.hello = { greeting: message.greeting, when_is_date: message.when instanceof Date };
  report.sum = await window.sample.add(2, 3);
  report.date = await window.sample.date(new Date(2030, 0, 1));
  try { await window.sample.fail(); } catch (error) { report.failure = error.message; }
  document.title = "sample done";
  window.sample.done(report);
});
