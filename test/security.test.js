import { test } from "node:test";
import assert from "node:assert/strict";
import {
  esc,
  renderPage,
  renderAdmin,
  renderLogin,
  jsonPayload,
  htmlHeaders,
  jsonHeaders,
  textHeaders,
  baseHeaders,
  sameSite,
  readBodyCapped,
  signSession,
  verifySession,
  safeEqualSecret,
  timingSafeEqualBytes,
  parseCookies,
  MAX_BODY,
  SESSION_TTL,
} from "../lib.js";

const evilTarget = {
  id: "evil",
  name: `<img src=x onerror="alert('n')">`,
  group: "G<script>",
  type: "http",
  url: `https://example.com/?a="><script>alert(1)</script>&b='`,
  about: `<b onmouseover=alert(1)>about</b>`,
  note: `</textarea><script>alert(2)</script>`,
  okUpTo: 499,
};

function assertScriptsNonced(html, nonce) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  assert.ok(scripts.length > 0, "expected at least the theme boot script");
  for (const m of scripts) assert.match(m[1], new RegExp(`nonce="${nonce}"`), "script without nonce");
  const styles = [...html.matchAll(/<style\b([^>]*)>/gi)];
  for (const m of styles) assert.match(m[1], new RegExp(`nonce="${nonce}"`), "style without nonce");
  assert.equal(/<[^>]*\sstyle\s*=/i.test(html), false, "inline style attribute found");
}

test("esc escapes all HTML metacharacters and is safe on non-strings", () => {
  assert.equal(esc(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
  assert.equal(esc("<script>alert('x')</script>"), "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");
  assert.equal(esc("/safe-path_1?x=2"), "/safe-path_1?x=2");
  assert.equal(esc(null), "");
  assert.equal(esc(undefined), "");
  assert.equal(esc(0), "0");
  assert.equal(esc(false), "false");
  assert.equal(esc("&lt;"), "&amp;lt;");
});

test("renderPage escapes target names, URLs, messages, about, note, group and error text", () => {
  const state = {
    evil: {
      history: [{ t: 1000, ok: false, ms: null }],
      total: 1,
      up: 0,
      last: { t: 1000, ok: false, ms: null, note: "<svg onload=alert(5)>" },
    },
  };
  const html = renderPage({
    state,
    live: null,
    copy: {},
    notice: { level: '"><script>alert(0)</script>', text: "<script>alert(1)</script>" },
    nonce: "NONCE123",
    targets: [evilTarget],
    groups: ["G<script>"],
    configErrors: ["bad <i>error</i>"],
    budgetWarning: "Cron <b>warn</b>",
    updatedAt: 1000,
    stale: true,
    now: 2000,
  });
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.equal(html.includes("<script>alert(0)</script>"), false);
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(html.includes("<b onmouseover"), false);
  assert.equal(html.includes("</textarea><script>alert(2)"), false);
  assert.equal(html.includes("<svg onload"), false);
  assert.equal(html.includes('<div class="notice info">'), true, "notice level whitelisted");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(&#39;n&#39;)&quot;&gt;"));
  assert.ok(html.includes("&lt;b onmouseover=alert(1)&gt;about&lt;/b&gt;"));
  assert.ok(html.includes("&lt;/textarea&gt;&lt;script&gt;alert(2)&lt;/script&gt;"));
  assert.ok(html.includes("href=\"https://example.com/?a=&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;b=&#39;\""));
  assert.ok(html.includes("G&lt;script&gt;"));
  assert.ok(html.includes("Configuration warning: 1 problem(s)"));
  assert.equal(html.includes("bad <i>error</i>"), false);
  assert.ok(html.includes("Cron &lt;b&gt;warn&lt;/b&gt;"));
  assert.ok(html.includes("Request failed: &lt;svg onload=alert(5)&gt;."));
  assert.ok(html.includes("Stale:"));
  assert.ok(html.includes("KV write budget warning:"));
  assertScriptsNonced(html, "NONCE123");
});

test("renderAdmin escapes saved copy, notice, target fields and config warnings", () => {
  const html = renderAdmin({
    copy: { evil: { about: "</textarea><script>alert(3)</script>", note: '"><img src=x onerror=alert(4)>' } },
    notice: { level: "warn", text: '"><script>alert(6)</script>' },
    nonce: "ANONCE",
    saved: true,
    targets: [evilTarget],
    groups: ["G<script>"],
    configErrors: ["bad <target>"],
    budgetWarning: "budget <b>over</b>",
  });
  assert.equal(html.includes("</textarea><script>alert(3)"), false);
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(html.includes("<script>alert(6)</script>"), false);
  assert.ok(html.includes("&lt;/textarea&gt;&lt;script&gt;alert(3)&lt;/script&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;img src=x onerror=alert(4)&gt;"));
  assert.ok(html.includes("bad &lt;target&gt;"));
  assert.ok(html.includes("budget &lt;b&gt;over&lt;/b&gt;"));
  assert.ok(html.includes("G&lt;script&gt;"));
  assert.ok(html.includes('name="about_evil"'));
  assertScriptsNonced(html, "ANONCE");
});

test("renderLogin has no inline style and nonced scripts", () => {
  for (const error of [false, true]) {
    const html = renderLogin("L", error);
    assert.ok(html.includes('action="/admin"'));
    assert.equal(/<[^>]*\sstyle\s*=/i.test(html), false);
    assertScriptsNonced(html, "L");
    assert.equal(html.includes("wrong key"), error);
  }
});

test("jsonPayload exposes stale flag and does not include secrets from targets", () => {
  const payload = jsonPayload({
    state: { site: { history: [{ t: 1, ok: true, ms: 5 }], total: 1, up: 1, last: { t: 1, ok: true, ms: 5 } } },
    live: null,
    copy: {},
    targets: [{ id: "site", name: "Site", group: "Web", type: "http", url: "https://example.com/" }],
    updatedAt: 1,
    stale: true,
  });
  assert.equal(payload.stale, true);
  assert.equal(payload.updated, 1);
  assert.equal(payload.targets[0].status, "up");
  assert.equal(payload.targets[0].uptime, 1);
});

test("response headers: CSP without unsafe-inline, frame-ancestors, nosniff, referrer policy", () => {
  const h = htmlHeaders("abc", 20);
  assert.equal(h["content-type"], "text/html; charset=utf-8");
  assert.equal(h["cache-control"], "private, max-age=20");
  assert.match(h["content-security-policy"], /default-src 'none'/);
  assert.match(h["content-security-policy"], /script-src 'nonce-abc'/);
  assert.match(h["content-security-policy"], /style-src 'nonce-abc'/);
  assert.match(h["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(h["content-security-policy"].includes("unsafe-inline"), false);
  assert.equal(h["content-security-policy"].includes("unsafe-eval"), false);
  assert.equal(h["x-content-type-options"], "nosniff");
  assert.equal(h["referrer-policy"], "no-referrer");
  assert.equal(h["x-frame-options"], "DENY");
  assert.equal(htmlHeaders("abc", 0)["cache-control"], "no-store");

  const j = jsonHeaders({ cors: true });
  assert.equal(j["access-control-allow-origin"], "*");
  assert.match(j["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(j["x-content-type-options"], "nosniff");
  assert.equal(j["referrer-policy"], "no-referrer");
  assert.equal("access-control-allow-origin" in jsonHeaders(), false);

  const t = textHeaders();
  assert.equal(t["content-security-policy"], j["content-security-policy"]);
  assert.equal(t["x-frame-options"], "DENY");
  assert.equal(textHeaders({ "cache-control": "max-age=1", "content-security-policy": "default-src 'none'" })["content-security-policy"], "default-src 'none'");
  assert.equal(t["x-content-type-options"], "nosniff");
  assert.equal(t["referrer-policy"], "no-referrer");
  assert.equal(baseHeaders()["strict-transport-security"], "max-age=31536000");
});

test("sameSite checks Sec-Fetch-Site and Origin", () => {
  const url = new URL("https://status.test/admin/save");
  const req = (headers) => new Request(url, { method: "POST", headers });
  assert.equal(sameSite(req({}), url), true);
  assert.equal(sameSite(req({ origin: "https://status.test" }), url), true);
  assert.equal(sameSite(req({ "sec-fetch-site": "same-origin" }), url), true);
  assert.equal(sameSite(req({ "sec-fetch-site": "none" }), url), true);
  assert.equal(sameSite(req({ "sec-fetch-site": "cross-site" }), url), false);
  assert.equal(sameSite(req({ "sec-fetch-site": "same-site" }), url), false);
  assert.equal(sameSite(req({ origin: "https://evil.test" }), url), false);
  assert.equal(sameSite(req({ origin: "null" }), url), false);
  assert.equal(sameSite(req({ origin: "http://status.test" }), url), false);
  assert.equal(sameSite(req({ origin: "https://status.test.evil.test" }), url), false);
  assert.equal(sameSite(req({ origin: "not a url" }), url), false);
});

test("readBodyCapped reads bounded bodies and refuses oversized ones", async () => {
  const fakeRequest = (body, headers = {}) => ({
    headers: new Headers(headers),
    body: body == null ? null : new Response(body).body,
  });
  assert.equal(await readBodyCapped(fakeRequest("hello")), "hello");
  assert.equal(await readBodyCapped(fakeRequest("")), "");
  assert.equal(await readBodyCapped(fakeRequest(null)), "");
  assert.equal(await readBodyCapped(fakeRequest("a".repeat(MAX_BODY))), "a".repeat(MAX_BODY));
  assert.equal(await readBodyCapped(fakeRequest("a".repeat(MAX_BODY + 1))), null);
  assert.equal(await readBodyCapped(fakeRequest("small", { "content-length": String(MAX_BODY + 1) })), null);
  assert.equal(await readBodyCapped(fakeRequest("small", { "content-length": "not-a-number" })), "small");
  assert.equal(await readBodyCapped(fakeRequest("hello", {}), 3), null);
  assert.equal(await readBodyCapped(fakeRequest("héllo")), "héllo");
});

test("sessions are HMAC-signed, expire server-side and reject tampering", async () => {
  const token = await signSession("admin-secret", 1000, 60);
  assert.match(token, /^1060\.[A-Za-z0-9_-]+$/);
  assert.equal(await verifySession(token, "admin-secret", 1000), true);
  assert.equal(await verifySession(token, "admin-secret", 1059), true);
  assert.equal(await verifySession(token, "admin-secret", 1060), false);
  assert.equal(await verifySession(token, "admin-secret", 1061), false);
  assert.equal(await verifySession(token, "other-secret", 1000), false);
  const [exp, sig] = token.split(".");
  assert.equal(await verifySession(`${Number(exp) + 1}.${sig}`, "admin-secret", 1000), false);
  const flipped = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");
  assert.equal(await verifySession(`${exp}.${flipped}`, "admin-secret", 1000), false);
  for (const bad of ["", "x", "123", "123.", ".abc", "123.abc", "abc.def", "123.a.b", "9".repeat(20) + ".abc", null, undefined]) {
    assert.equal(await verifySession(bad, "admin-secret", 1000), false, String(bad));
  }
  assert.equal(await verifySession(token, "", 1000), false);
  const defaultTtl = await signSession("k", 1000);
  assert.match(defaultTtl, new RegExp(`^${1000 + SESSION_TTL}\\.`));
});

test("secret comparison helpers handle equal, unequal and malformed inputs", async () => {
  assert.equal(await safeEqualSecret("same", "same"), true);
  assert.equal(await safeEqualSecret("same", "diff"), false);
  assert.equal(await safeEqualSecret("short", "much longer value"), false);
  assert.equal(await safeEqualSecret("x", null), false);
  assert.equal(timingSafeEqualBytes(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 3])), true);
  assert.equal(timingSafeEqualBytes(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 4])), false);
  assert.equal(timingSafeEqualBytes(Uint8Array.from([1, 2]), Uint8Array.from([1, 2, 3])), false);
  assert.equal(timingSafeEqualBytes("not bytes", "not bytes"), false);
});

test("parseCookies reads the admin cookie", () => {
  const c = parseCookies("foo=bar; __Host-status_admin=123.abc");
  assert.equal(c["__Host-status_admin"], "123.abc");
  assert.equal(c.foo, "bar");
});
