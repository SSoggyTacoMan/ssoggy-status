import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CRON_SCHEDULE, KV_FREE_WRITES_PER_DAY, cronRunsPerDay, kvWriteBudget } from "../lib.js";

test("cronRunsPerDay counts runs for common cron expressions", () => {
  assert.equal(cronRunsPerDay("*/5 * * * *"), 288);
  assert.equal(cronRunsPerDay("*/2 * * * *"), 720);
  assert.equal(cronRunsPerDay("*/1 * * * *"), 1440);
  assert.equal(cronRunsPerDay("* * * * *"), 1440);
  assert.equal(cronRunsPerDay("*/15 * * * *"), 96);
  assert.equal(cronRunsPerDay("*/30 * * * *"), 48);
  assert.equal(cronRunsPerDay("*/7 * * * *"), 9 * 24);
  assert.equal(cronRunsPerDay("0-59/10 * * * *"), 6 * 24);
  assert.equal(cronRunsPerDay("0,30 * * * *"), 48);
  assert.equal(cronRunsPerDay("0 * * * *"), 24);
  assert.equal(cronRunsPerDay("30 * * * *"), 24);
  assert.equal(cronRunsPerDay("0 0 * * *"), 1);
  assert.equal(cronRunsPerDay("0 */6 * * *"), 4);
  assert.equal(cronRunsPerDay("0 0 * * 1"), 1);
  assert.equal(cronRunsPerDay("* * * * 1"), 1440, "restricted weekday is a conservative upper bound");
});

test("cronRunsPerDay rejects malformed or out-of-range expressions", () => {
  for (const bad of [
    "",
    "* * * *",
    "* * * * * *",
    "abc * * * *",
    "60 * * * *",
    "*/0 * * * *",
    "*/5 24 * * *",
    "0 24 * * *",
    "0 0 32 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "1-0 * * * *",
    null,
    undefined,
  ]) {
    assert.equal(cronRunsPerDay(bad), null, String(bad));
  }
});

test("kvWriteBudget computes writes/day against the free KV tier", () => {
  assert.equal(KV_FREE_WRITES_PER_DAY, 1000);

  const b5 = kvWriteBudget("*/5 * * * *");
  assert.equal(b5.ok, true);
  assert.equal(b5.parsed, true);
  assert.equal(b5.runsPerDay, 288);
  assert.equal(b5.writesPerDay, 288);
  assert.equal(b5.budget, 1000);
  assert.equal(b5.intervalMinutes, 5);
  assert.equal(b5.message, "");

  const b2 = kvWriteBudget("*/2 * * * *");
  assert.equal(b2.ok, true);
  assert.equal(b2.writesPerDay, 720);

  const b1 = kvWriteBudget("*/1 * * * *");
  assert.equal(b1.ok, false);
  assert.equal(b1.writesPerDay, 1440);
  assert.equal(b1.intervalMinutes, 1);
  assert.match(b1.message, /1440 KV writes\/day/);
  assert.match(b1.message, /1000\/day/);
  assert.match(b1.message, /Durable Object/);

  const bDaily = kvWriteBudget("0 0 * * *");
  assert.equal(bDaily.ok, true);
  assert.equal(bDaily.writesPerDay, 1);
  assert.equal(bDaily.intervalMinutes, 1440);
});

test("kvWriteBudget handles unparseable crons and custom assumptions", () => {
  const bad = kvWriteBudget("not a cron");
  assert.equal(bad.ok, false);
  assert.equal(bad.parsed, false);
  assert.equal(bad.runsPerDay, null);
  assert.equal(bad.writesPerDay, null);
  assert.equal(bad.intervalMinutes, null);
  assert.match(bad.message, /Could not parse cron schedule/);

  assert.equal(kvWriteBudget("*/2 * * * *", { writesPerRun: 2 }).ok, false);
  assert.equal(kvWriteBudget("*/2 * * * *", { writesPerRun: 2 }).writesPerDay, 1440);
  assert.equal(kvWriteBudget("*/2 * * * *", { budget: 500 }).ok, false);
  assert.equal(kvWriteBudget("*/5 * * * *", { budget: 500 }).ok, true);
  assert.equal(kvWriteBudget("*/5 * * * *", { writesPerRun: 3 }).writesPerDay, 864);
});

test("CRON_SCHEDULE matches wrangler.toml and stays within the KV budget", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const match = toml.match(/^\s*crons\s*=\s*\[\s*"([^"]+)"\s*\]/m);
  assert.ok(match, "crons entry not found in wrangler.toml");
  assert.equal(match[1], CRON_SCHEDULE);
  const budget = kvWriteBudget(CRON_SCHEDULE);
  assert.equal(budget.ok, true);
  assert.equal(budget.writesPerDay, 288);
});
