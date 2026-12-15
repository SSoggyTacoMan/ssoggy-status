import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { renderPage, jsonPayload, CSS } from "../lib.js";

const targets = [
  { id: "up", name: "Up Svc", group: "Web", type: "http", url: "https://example.com/" },
  { id: "down", name: "Down Svc", group: "Web", type: "tcp", host: "mc.example.com", port: 25565 },
  { id: "new", name: "New Svc", group: "Web", type: "http", url: "https://example.org/" },
];

const state = {
  updated: 1000,
  up: { history: [{ t: 1, ok: true, ms: 5 }], total: 1, up: 1, last: { t: 1, ok: true, ms: 5, code: 200 } },
  down: {
    history: [
      { t: 1, ok: true, ms: 5 },
      { t: 2, ok: false, ms: null },
    ],
    total: 2,
    up: 1,
    last: { t: 2, ok: false, ms: null, note: "timeout" },
  },
};

const page = () =>
  renderPage({
    state,
    live: null,
    copy: {},
    notice: { level: "info", text: "" },
    nonce: "N",
    targets,
    groups: ["Web"],
    updatedAt: 1000,
    now: 2000,
  });

test("status is conveyed with visible text and icons, not just color", () => {
  const html = page();
  assert.ok(
    html.includes('<span class="state up"><span class="ico" aria-hidden="true">✓</span><span class="lbl">Up</span></span>'),
  );
  assert.ok(
    html.includes('<span class="state down"><span class="ico" aria-hidden="true">✕</span><span class="lbl">Down</span></span>'),
  );
  assert.ok(
    html.includes('<span class="state unknown"><span class="ico" aria-hidden="true">–</span><span class="lbl">No data</span></span>'),
  );
  assert.ok(html.includes("1/3 up"));
  assert.ok(html.includes("up (tall bar)"));
  assert.ok(html.includes("down (short bar)"));
  assert.ok(html.includes("no data"));
  assert.ok(CSS.includes(".beat.down{height:50%"), "down beats differ in shape, not only color");
});

test("heartbeat bars expose an accessible summary and the client refresh keeps it in sync", () => {
  const html = page();
  assert.ok(html.includes('role="img" aria-label="Last 1 checks: 1 up, 0 down"'));
  assert.ok(html.includes('role="img" aria-label="Last 2 checks: 1 up, 1 down"'));
  assert.ok(html.includes('role="img" aria-label="No history yet"'));
  assert.equal((html.match(/class="beats" role="img"/g) || []).length, 3);
  assert.ok(html.includes('stEl.querySelector(".lbl").textContent = meta[1]'));
  assert.ok(html.includes('be.setAttribute("aria-label"'));
});

test("page has landmarks, skip link, live banner, meta tags and JSON alternate link", () => {
  const html = page();
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('<a class="skip" href="#main">Skip to services</a>'));
  assert.ok(html.includes('<main id="main">'));
  assert.ok(html.includes('id="banner" role="status" aria-live="polite"'));
  assert.ok(html.includes('aria-label="Toggle light/dark theme"'));
  assert.ok(html.includes('<meta name="viewport" content="width=device-width,initial-scale=1">'));
  assert.ok(html.includes('<meta name="description" content="Live status for everything I host.">'));
  assert.ok(html.includes('<meta name="color-scheme" content="light dark">'));
  assert.ok(html.includes('property="og:title" content="status"'));
  assert.ok(html.includes('property="og:description"'));
  assert.ok(html.includes('name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"'));
  assert.ok(html.includes('name="theme-color" content="#0b0d10" media="(prefers-color-scheme: dark)"'));
  assert.ok(html.includes('<link rel="alternate" type="application/json" href="/api/status" title="Status JSON">'));
});

test("CSS keeps dark mode, reduced motion, focus styles and responsive breakpoints", () => {
  assert.ok(CSS.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(CSS.includes("@media (prefers-reduced-motion:reduce)"));
  assert.ok(CSS.includes("@media (max-width:640px)"));
  assert.ok(CSS.includes("@media (max-width:380px)"));
  assert.ok(CSS.includes(":focus-visible"));
  assert.ok(CSS.includes(".skip:focus"));
  // Regression: a bare `.empty` rule once added 20px padding to .sw.empty and .beat.empty.
  assert.equal(/(^|\n)\.empty\s*\{/.test(CSS), false);
  assert.ok(CSS.includes(".sw.empty{height:4px;background:var(--empty)}"));
});

test("JSON payload carries the same summary as the page", () => {
  const payload = jsonPayload({
    state,
    live: null,
    copy: {},
    targets,
    updatedAt: 1000,
    stale: false,
  });
  assert.deepEqual(payload.summary, {
    status: "major",
    message: "Major outage",
    up: 1,
    total: 3,
    uptime: 2 / 3,
    avgMs: 5,
  });
  assert.equal(payload.targets.length, 3);
  assert.equal(payload.stale, false);
  assert.equal(payload.updated, 1000);
});

test("endpoint details follow the target type even with a leftover URL", () => {
  const html = renderPage({
    nonce: "N",
    groups: ["Web"],
    targets: [
      { ...targets[0], type: undefined },
      { ...targets[1], url: "https://unused.example.org/", sub: "Old label" },
      { ...targets[2], type: "mc", host: "2001:db8::1", port: 25565 },
    ],
  });
  assert.match(html, /href="https:\/\/example\.com\//);
  assert.ok(html.includes("mc.example.com:25565"));
  assert.ok(html.includes("[2001:db8::1]:25565"));
  assert.ok(!html.includes("unused.example.org"));
  assert.ok(!html.includes("Old label"));
  assert.ok(!html.includes("https://example.org/"));
});

test("polling toggles the stale notice and preserves the first render explanations", async () => {
  const cases = [
    [targets[1], { ok: true, ms: 12 }, "Port 25565 is accepting connections in 12 ms."],
    [{ ...targets[1], type: "mc" }, { ok: false, note: "invalid response" }, "The server answered, but not with a valid Minecraft status response."],
    [targets[0], { ok: false, note: "blocked target" }, "Target resolves to an internal or private address — blocked."],
    [targets[0], { ok: false, note: "redirect blocked" }, "A redirect to another host was blocked — set allowCrossHostRedirects: true on this target to allow it."],
    [targets[0], { ok: false, note: "too many redirects" }, "Too many redirects (more than 3)."],
  ];
  const active = cases.map(([t], i) => ({ ...t, id: "case" + i }));
  const saved = Object.fromEntries(active.map((t, i) => [t.id, { last: { ...cases[i][1], t: 2 } }]));
  const view = { state: saved, targets: active, updatedAt: 2 };
  const html = renderPage({ ...view, nonce: "N", groups: ["Web"] });
  assert.match(html, /id="stale-notice"[^>]* hidden>/);
  assert.doesNotMatch(renderPage({ ...view, stale: true }), /id="stale-notice"[^>]* hidden>/);

  const rows = active.map((t) => {
    const why = {};
    const node = { querySelector: () => ({}), setAttribute() {} };
    return {
      dataset: { id: t.id },
      why,
      querySelector: (selector) => selector === '[data-f="p-why"]' ? why : node,
    };
  });
  const notice = { hidden: true };
  let poll;
  let stale = true;
  runInNewContext([...html.matchAll(/<script nonce="N">([\s\S]*?)<\/script>/g)].at(-1)[1], {
    document: {
      getElementById: (id) => id === "stale-notice" ? notice : { addEventListener() {} },
      querySelectorAll: (selector) => selector === ".row" ? rows : [],
    },
    fetch: async () => ({ ok: true, json: async () => jsonPayload({ ...view, stale }) }),
    setInterval: (callback) => { poll = callback; },
  });
  await poll();
  assert.equal(notice.hidden, false);
  cases.forEach(([, , explanation], i) => {
    assert.ok(html.includes(explanation));
    assert.equal(rows[i].why.textContent, explanation);
  });
  stale = false;
  await poll();
  assert.equal(notice.hidden, true);
});
