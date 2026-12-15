import { test } from "node:test";
import assert from "node:assert/strict";
import { HISTORY, normBeat, normHistory, record, mergeRunIntoState, migrateState, effective, parseCookies } from "../lib.js";

const sample = (i, ok = true, ms = 10) => ({ t: i, ok, ms });

test("record trims history to the last 90 samples", () => {
  assert.equal(HISTORY, 90);
  const state = {
    game: { history: Array.from({ length: 89 }, (_, i) => sample(i)), total: 89, up: 89 },
  };
  record(state, { id: "game", t: 999, ok: false, ms: null });
  assert.equal(state.game.history.length, 90);
  assert.equal(state.game.history[0].t, 0);
  assert.equal(state.game.history[89].t, 999);
  assert.equal(state.game.history[89].ok, false);
  assert.equal(state.game.total, 90);
  assert.equal(state.game.up, 89);
  assert.equal(state.game.last.t, 999);

  record(state, { id: "game", t: 1000, ok: true, ms: 42 });
  assert.equal(state.game.history.length, 90);
  assert.equal(state.game.history[0].t, 1);
  assert.equal(state.game.history[89].t, 1000);
  assert.equal(state.game.total, 91);
  assert.equal(state.game.up, 90);
});

test("record tolerates an oversized existing history and new targets", () => {
  const state = { a: { history: Array.from({ length: 120 }, (_, i) => sample(i)), total: 120, up: 120 } };
  record(state, { id: "a", t: 500, ok: true, ms: 5 });
  assert.equal(state.a.history.length, 90);
  assert.equal(state.a.history[0].t, 31);
  record(state, { id: "b", t: 1, ok: false, ms: null });
  assert.deepEqual(state.b.history, [{ t: 1, ok: false, ms: null }]);
  assert.equal(state.b.total, 1);
  assert.equal(state.b.up, 0);
});

test("mergeRunIntoState applies all results to one state object (single KV put per run)", () => {
  const state = {
    updated: 1,
    keep: { history: [sample(0)], total: 1, up: 1, last: { t: 0, ok: true, ms: 10 } },
  };
  const results = [
    { id: "a", t: 100, ok: true, ms: 20 },
    { id: "b", t: 101, ok: false, ms: null },
  ];
  const out = mergeRunIntoState(state, results, 5000);
  assert.equal(out, state);
  assert.equal(out.updated, 5000);
  assert.deepEqual(Object.keys(out).sort(), ["a", "b", "keep", "updated"]);
  assert.equal(out.keep.total, 1);
  assert.equal(out.a.history.length, 1);
  assert.equal(out.b.history.length, 1);
  assert.equal(mergeRunIntoState(null, results, 7).updated, 7);
});

test("normBeat and normHistory normalize legacy numeric samples", () => {
  assert.deepEqual(normBeat(1), { t: null, ok: true, ms: null });
  assert.deepEqual(normBeat(0), { t: null, ok: false, ms: null });
  assert.deepEqual(normBeat(null), { t: null, ok: false, ms: null });
  assert.deepEqual(normBeat({ t: 5, ok: true, ms: 9 }), { t: 5, ok: true, ms: 9 });
  assert.deepEqual(normHistory([1, 0, { t: 3, ok: true, ms: 1 }]), [
    { t: null, ok: true, ms: null },
    { t: null, ok: false, ms: null },
    { t: 3, ok: true, ms: 1 },
  ]);
  assert.deepEqual(normHistory(undefined), []);
  assert.deepEqual(normHistory("bad"), []);
});

test("migrateState upgrades state:v2 records", () => {
  const migrated = migrateState({
    updated: 123,
    site: { history: [1, 0, 1], total: 3, up: 2, last: { t: 2, ok: true, ms: 4 } },
    junk: "ignored",
  });
  assert.equal(migrated.updated, 123);
  assert.deepEqual(migrated.site.history, [
    { t: null, ok: true, ms: null },
    { t: null, ok: false, ms: null },
    { t: null, ok: true, ms: null },
  ]);
  assert.equal(migrated.site.total, 3);
  assert.equal(migrated.site.last.ok, true);
  assert.equal(migrated.junk, undefined);
});

test("effective applies string overrides and caps their length", () => {
  const t = { id: "site", about: "default about", note: null };
  assert.deepEqual(effective(t, {}), { id: "site", about: "default about", note: null });
  assert.equal(effective(t, { site: { about: "custom", note: "hello" } }).about, "custom");
  assert.equal(effective(t, { site: { about: "x".repeat(900) } }).about.length, 500);
  assert.equal(effective(t, { site: { about: 42, note: { bad: true } } }).about, "default about");
  assert.equal(effective(t, { site: { note: ["bad"] } }).note, null);
  assert.equal(effective(t, null).about, "default about");
});

test("parseCookies handles multiple cookies and avoids prototype pollution", () => {
  const c = parseCookies("a=1; __Host-status_admin=abc.def; __proto__=polluted; empty=");
  assert.equal(c.a, "1");
  assert.equal(c["__Host-status_admin"], "abc.def");
  assert.equal(c.empty, "");
  assert.equal(Object.getPrototypeOf(c), null);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(parseCookies("")), []);
  assert.deepEqual(Object.keys(parseCookies(null)), []);
  assert.equal(Object.getPrototypeOf(parseCookies("")), null);
});
