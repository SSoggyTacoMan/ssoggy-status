import { test } from "node:test";
import assert from "node:assert/strict";
import { uptimeOf, fmtPct, avgMs, overallStats, bannerState, stateFor } from "../lib.js";

const beat = (ok, t = 1000, ms = 100) => ({ t, ok, ms });

test("uptimeOf computes up/total from history", () => {
  assert.equal(uptimeOf({ history: [beat(true), beat(true), beat(false), beat(true)] }), 0.75);
  assert.equal(uptimeOf({ history: [beat(true), beat(true)] }), 1);
  assert.equal(uptimeOf({ history: [beat(false), beat(false)] }), 0);
  assert.equal(uptimeOf({ history: [1, 0, 1] }), 2 / 3); // legacy numeric beats
});

test("uptimeOf falls back to total/up when history is empty and handles junk", () => {
  assert.equal(uptimeOf({ history: [], total: 10, up: 9 }), 0.9);
  assert.equal(uptimeOf({ total: 0, up: 0 }), null);
  assert.equal(uptimeOf({ history: "nope", total: 4, up: 2 }), 0.5);
  assert.equal(uptimeOf(null), null);
  assert.equal(uptimeOf(undefined), null);
});

test("fmtPct formats percentages with the documented rounding", () => {
  assert.equal(fmtPct(null), "–");
  assert.equal(fmtPct(undefined), "–");
  assert.equal(fmtPct(1), "100.0%");
  assert.equal(fmtPct(0.995), "99.5%");
  assert.equal(fmtPct(0.994), "99.40%");
  assert.equal(fmtPct(0.75), "75.00%");
  assert.equal(fmtPct(2 / 3), "66.67%");
  assert.equal(fmtPct(0), "0.00%");
});

test("avgMs averages valid samples and ignores missing or >= 30s ones", () => {
  assert.equal(avgMs({ history: [beat(true, 1, 100), beat(true, 2, 200)] }), 150);
  assert.equal(avgMs({ history: [beat(true, 1, 100), beat(true, 2, 30000), { t: 3, ok: true, ms: null }] }), 100);
  assert.equal(avgMs({ history: [] }), null);
  assert.equal(avgMs(null), null);
});

test("overallStats aggregates history uptime, up count and latency of up targets", () => {
  const rows = [
    { state: "up", entry: { history: [beat(true, 1, 100), beat(true, 2, 300)] } },
    { state: "down", entry: { history: [beat(false, 1, 200)] } },
    { state: "up", entry: { history: [] } },
  ];
  const stats = overallStats(rows);
  assert.equal(stats.uptime, 2 / 3);
  assert.equal(stats.up, 2);
  assert.equal(stats.avg, 200);
});

test("bannerState maps up/down/unknown rows to banner classes", () => {
  assert.deepEqual(bannerState([{ state: "unknown" }]), { cls: "empty", text: "Starting up — first check in progress" });
  assert.deepEqual(bannerState([{ state: "up" }, { state: "up" }]), { cls: "ok", text: "All systems operational" });
  assert.deepEqual(bannerState([{ state: "up" }, { state: "up" }, { state: "down" }]), {
    cls: "partial",
    text: "Partially degraded",
  });
  assert.deepEqual(bannerState([{ state: "down" }, { state: "down" }, { state: "up" }]), {
    cls: "major",
    text: "Major outage",
  });
});

test("stateFor measures how long the trailing state has held", () => {
  const entry = {
    history: [
      { t: 1000, ok: true },
      { t: 2000, ok: false },
      { t: 3000, ok: false },
    ],
  };
  assert.equal(stateFor(entry, "down", 5000), 3000);
  assert.equal(stateFor(entry, "up", 5000), null);
  assert.equal(stateFor(entry, "unknown", 5000), null);
  assert.equal(
    stateFor({ history: [{ t: 1000, ok: true }, { t: 2000, ok: true }] }, "up", 5000),
    4000,
  );
});
