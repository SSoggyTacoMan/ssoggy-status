/**
 * Pure helpers and rendering for the status Worker.
 *
 * Nothing in this file touches Workers KV, `cloudflare:sockets` or network I/O,
 * so it can be imported and unit-tested directly with Node's test runner.
 * `worker.js` imports these helpers and adds the Cloudflare bindings, checks
 * and routing.
 */

export const HISTORY = 90;
export const HTTP_TIMEOUT = 7000;
export const MC_TIMEOUT = 6000;
export const TCP_TIMEOUT = 5000;
export const MAX_TARGETS = 50;
export const MAX_REDIRECTS = 3;
export const MAX_MC_BYTES = 131072;
export const MAX_MC_PACKET = 65536;
export const KV_KEY = "state:v3";
export const KV_KEY_OLD = "state:v2";
export const COPY_KEY = "copy:v1";
export const NOTICE_KEY = "notice:v1";
export const MAX_BODY = 20_000;
export const COOKIE = "__Host-status_admin";
export const SESSION_TTL = 604800; // seconds
export const LOGIN_MAX = 10;
export const LOGIN_WINDOW = 900; // seconds
export const NOTICE_LEVELS = ["info", "warn", "down"];
export const KV_FREE_WRITES_PER_DAY = 1000;
// Keep in sync with `crons` in wrangler.toml (enforced by the test suite).
export const CRON_SCHEDULE = "*/5 * * * *";

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ------------------------------- crypto ------------------------------- */

export async function sha256Bytes(input) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(input)));
  return new Uint8Array(buf);
}

export async function sha256(input) {
  return Array.from(await sha256Bytes(input)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison for equal-length byte arrays. Workers expose
// crypto.subtle.timingSafeEqual; Node's WebCrypto does not, so fall back to a
// fixed-length XOR loop there. Callers always pass fixed-length hashes/MACs.
export function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.timingSafeEqual === "function") {
    try {
      return subtle.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Compare two secrets by hashing both first so lengths never differ.
export async function safeEqualSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return timingSafeEqualBytes(ha, hb);
}

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  try {
    const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

// Session cookie value: "<expiry-unix-seconds>.<base64url HMAC-SHA256>".
// Expiry is enforced server-side, so a leaked cookie stops working on its own.
export async function signSession(adminKey, nowSec = Math.floor(Date.now() / 1000), ttlSec = SESSION_TTL) {
  const exp = Math.floor(nowSec) + ttlSec;
  const key = await hmacKey(adminKey);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("status-session:" + exp)));
  return `${exp}.${b64urlEncode(sig)}`;
}

export async function verifySession(token, adminKey, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || typeof adminKey !== "string" || !adminKey) return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return false;
  const expStr = token.slice(0, dot);
  if (!/^\d{1,12}$/.test(expStr)) return false;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(nowSec)) return false;
  const got = b64urlDecode(token.slice(dot + 1));
  if (!got || got.length !== 32) return false;
  try {
    const key = await hmacKey(adminKey);
    const want = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("status-session:" + exp)));
    return timingSafeEqualBytes(got, want);
  } catch {
    return false;
  }
}

export function parseCookies(header) {
  const out = Object.create(null);
  String(header || "")
    .split(";")
    .forEach((part) => {
      const i = part.indexOf("=");
      if (i < 0) return;
      const name = part.slice(0, i).trim();
      if (!name) return;
      out[name] = part.slice(i + 1).trim();
    });
  return out;
}

/* ------------------------------- state ------------------------------- */

export function normBeat(b) {
  if (typeof b === "number") return { t: null, ok: b === 1, ms: null };
  if (!b || typeof b !== "object") return { t: null, ok: false, ms: null };
  return b;
}

export function normHistory(history) {
  return Array.isArray(history) ? history.map(normBeat) : [];
}

export function record(state, r) {
  const prev = (state && state[r.id]) || { history: [], total: 0, up: 0 };
  const history = normHistory(prev.history);
  history.push({ t: r.t, ok: r.ok, ms: r.ms });
  while (history.length > HISTORY) history.shift();
  state[r.id] = {
    history,
    total: (prev.total || 0) + 1,
    up: (prev.up || 0) + (r.ok ? 1 : 0),
    last: r,
  };
  return state;
}

// Apply one run of results to the stored state: trims each target to the last
// HISTORY samples and sets `updated`. Callers persist the returned object in a
// single KV put for the whole run.
export function mergeRunIntoState(state, results, at) {
  const s = state && typeof state === "object" && !Array.isArray(state) ? state : {};
  for (const r of results || []) record(s, r);
  s.updated = at;
  return s;
}

export function migrateState(old) {
  const migrated = { updated: old && old.updated };
  if (!old || typeof old !== "object") return migrated;
  for (const [k, v] of Object.entries(old)) {
    if (k === "updated") continue;
    if (!v || typeof v !== "object") continue;
    migrated[k] = { history: normHistory(v.history), total: v.total || 0, up: v.up || 0, last: v.last || null };
  }
  return migrated;
}

/* ------------------------------- kv write budget ------------------------------- */

function cronFieldValues(field, max) {
  const out = new Set();
  for (const part of String(field).split(",")) {
    const p = part.trim();
    if (!p) return null;
    const hasStep = p.includes("/");
    const [rangePart, stepPart] = p.split("/");
    let step = 1;
    if (hasStep) {
      if (!/^\d+$/.test(stepPart || "") || Number(stepPart) < 1) return null;
      step = Number(stepPart);
    }
    let lo = 0;
    let hi = max - 1;
    if (rangePart === "*") {
      // keep full range
    } else if (/^\d+$/.test(rangePart)) {
      const n = Number(rangePart);
      if (n >= max) return null;
      lo = n;
      hi = hasStep ? max - 1 : n;
    } else if (/^\d+-\d+$/.test(rangePart)) {
      const [a, b] = rangePart.split("-").map(Number);
      if (a > b || b >= max) return null;
      lo = a;
      hi = b;
    } else {
      return null;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

// Runs per day for a 5-field cron expression (minute hour dom month dow).
// Day/month/weekday restrictions only reduce the number of runs, so the
// minute×hour product is a safe upper bound for the write-budget check.
export function cronRunsPerDay(expr) {
  if (typeof expr !== "string") return null;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;
  const mins = cronFieldValues(min, 60);
  const hours = cronFieldValues(hour, 24);
  if (!mins || !hours || !mins.length || !hours.length) return null;
  if (dom !== "*" && !cronFieldValues(dom, 32)) return null;
  if (mon !== "*" && !cronFieldValues(mon, 13)) return null;
  if (dow !== "*" && !cronFieldValues(dow, 7)) return null;
  return mins.length * hours.length;
}

export function kvWriteBudget(expr, { writesPerRun = 1, budget = KV_FREE_WRITES_PER_DAY } = {}) {
  const runsPerDay = cronRunsPerDay(expr);
  if (runsPerDay == null) {
    return {
      ok: false,
      parsed: false,
      expr,
      runsPerDay: null,
      writesPerDay: null,
      budget,
      intervalMinutes: null,
      message: `Could not parse cron schedule "${expr}". Keep the cron at 5 minutes or slower and verify KV writes stay under ${budget}/day.`,
    };
  }
  const writesPerDay = runsPerDay * writesPerRun;
  const intervalMinutes = 1440 / runsPerDay;
  const ok = writesPerDay <= budget;
  return {
    ok,
    parsed: true,
    expr,
    runsPerDay,
    writesPerDay,
    budget,
    intervalMinutes,
    message: ok
      ? ""
      : `Cron schedule "${expr}" needs about ${writesPerDay} KV writes/day (${runsPerDay} runs × ${writesPerRun}), above the free tier budget of ${budget}/day. Use a slower cron (5 minutes = 288/day) or move state to a Durable Object.`,
  };
}

export function effective(t, copy) {
  const raw = copy && typeof copy === "object" && copy[t.id];
  const o = raw && typeof raw === "object" ? raw : {};
  const pick = (v, fallback) => (typeof v === "string" ? v.slice(0, 500) : fallback ?? null);
  return { ...t, about: pick(o.about, t.about), note: pick(o.note, t.note) };
}

export function uptimeOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  const beats = normHistory(entry.history).filter((b) => typeof b.ok === "boolean");
  if (beats.length) return beats.filter((b) => b.ok).length / beats.length;
  const total = entry.total || 0;
  return total ? (entry.up || 0) / total : null;
}

export function avgMs(entry) {
  if (!entry || typeof entry !== "object") return null;
  const beats = normHistory(entry.history).filter((b) => typeof b.ms === "number" && b.ms >= 0 && b.ms < 30000);
  if (!beats.length) return null;
  return beats.reduce((a, b) => a + b.ms, 0) / beats.length;
}

// How long a target has held its current state, from the trailing run of
// identical beats in its history.
export function stateFor(entry, state, now = Date.now()) {
  const beats = normHistory(entry && entry.history).filter((b) => typeof b.ok === "boolean");
  if (!beats.length || state === "unknown") return null;
  let since = null;
  for (let i = beats.length - 1; i >= 0; i--) {
    if ((state === "up") !== !!beats[i].ok) break;
    if (beats[i].t) since = beats[i].t;
  }
  return since == null ? null : Math.max(0, now - since);
}

export function overallStats(rows) {
  let beats = 0;
  let upBeats = 0;
  let lat = 0;
  let latN = 0;
  let up = 0;
  for (const r of rows) {
    const h = normHistory(r.entry && r.entry.history).filter((b) => typeof b.ok === "boolean");
    beats += h.length;
    upBeats += h.filter((b) => b.ok).length;
    if (r.state === "up") up++;
    const a = avgMs(r.entry);
    if (a != null && r.state === "up") {
      lat += a;
      latN++;
    }
  }
  return { uptime: beats ? upBeats / beats : null, avg: latN ? lat / latN : null, up };
}

export function bannerState(rows) {
  const known = rows.filter((r) => r.state !== "unknown");
  const down = known.filter((r) => r.state === "down").length;
  if (!known.length) return { cls: "empty", text: "Starting up — first check in progress" };
  if (!down) return { cls: "ok", text: "All systems operational" };
  return down / known.length >= 0.5
    ? { cls: "major", text: "Major outage" }
    : { cls: "partial", text: "Partially degraded" };
}

/* ------------------------------- formatting ------------------------------- */

export const fmtMs = (ms) =>
  ms == null ? "–" : ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
export const fmtPct = (v) => (v == null ? "–" : (v * 100).toFixed(v >= 0.995 ? 1 : 2) + "%");
export const fmtTime = (t) => (t ? new Date(t).toISOString().slice(11, 19) + " UTC" : "–");
export const fmtAgo = (t, now = Date.now()) => {
  if (!t) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  return Math.round(s / 3600) + "h ago";
};
export const fmtDuration = (ms) => {
  if (ms == null) return "–";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.round(s / 60) + "m";
  return Math.floor(s / 3600) + "h " + Math.round((s % 3600) / 60) + "m";
};

// Map raw errors to a small fixed vocabulary so internal error text never
// reaches the public page, JSON feed or admin test response.
export function shortErr(e) {
  const name = e && e.name ? String(e.name) : "";
  const m = (e && e.message) || (typeof e === "string" ? e : "");
  if (name === "TimeoutError" || name === "AbortError" || /abort|timeout/i.test(m)) return "timeout";
  if (/dns|not found|no such|resolve/i.test(m)) return "DNS error";
  if (/tls|ssl|certificate/i.test(m)) return "TLS error";
  if (/refused|reset|closed/i.test(m)) return "connection refused";
  return "unknown error";
}

export function whyText(t, last) {
  if (!last) return "No check data yet — the next run fills this in.";
  if (last.ok) {
    if (t.type === "mc") {
      const p = last.players ? `${last.players.online}/${last.players.max} players` : "no player data";
      return `Accepting connections. ${p}${last.version ? ", " + last.version : ""}.`;
    }
    if (t.type === "tcp") {
      return `Port ${t.port} is accepting connections in ${fmtMs(last.ms)}.`;
    }
    if (last.code && last.code >= 400)
      return `Responding (HTTP ${last.code}) — up, but the app wants auth or a different path.`;
    return `Responding normally${last.code ? ` (HTTP ${last.code})` : ""} in ${fmtMs(last.ms)}.`;
  }
  const note = last.note || "";
  if (/blocked target/i.test(note)) return "Target resolves to an internal or private address — blocked.";
  if (t.type === "mc") {
    if (/timeout/i.test(note))
      return "No answer to the Minecraft handshake within 6s — server down, or the proxy in front is broken.";
    if (/refused/i.test(note)) return "Connection refused — nothing is listening on that port.";
    if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
    if (/invalid response/i.test(note)) return "The server answered, but not with a valid Minecraft status response.";
    return `Minecraft check failed: ${note || "unknown error"}.`;
  }
  if (t.type === "tcp") {
    if (/timeout/i.test(note)) return "No TCP connection within 5s — the host is unreachable or filtered.";
    if (/refused/i.test(note)) return "Connection refused — nothing is listening on that port.";
    if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
    return `TCP check failed: ${note || "unknown error"}.`;
  }
  if (/redirect blocked/i.test(note))
    return "A redirect to another host was blocked — set allowCrossHostRedirects: true on this target to allow it.";
  if (/too many redirects/i.test(note)) return `Too many redirects (more than ${MAX_REDIRECTS}).`;
  if (/^HTTP 5\d\d/.test(note))
    return `${note} — Cloudflare reached the origin, but the app behind it is failing (crash, bad upstream, or TLS at the origin).`;
  if (/^HTTP 4\d\d/.test(note))
    return `${note} — the server answered, but not with the page (wrong host, removed route, or auth wall).`;
  if (/timeout/i.test(note)) return "No response within 7s — the server is unreachable or hanging.";
  if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
  if (/tls/i.test(note)) return "TLS handshake failed — certificate or SNI mismatch at the origin.";
  if (/refused/i.test(note)) return "Connection refused — nothing is listening on 443.";
  return `Request failed: ${note || "unknown error"}.`;
}

/* ------------------------------- targets ------------------------------- */

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isPrivateIPv4(h) {
  const parts = String(h).split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function parseIPv6(h) {
  let s = String(h).split("%")[0].toLowerCase();
  if (s.includes(".")) {
    const idx = s.lastIndexOf(":");
    if (idx < 0) return null;
    const v4 = s.slice(idx + 1);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return null;
    const p = v4.split(".").map(Number);
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, idx + 1) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const dbl = s.split("::");
  if (dbl.length > 2) return null;
  const head = dbl[0] ? dbl[0].split(":") : [];
  const tail = dbl.length === 2 && dbl[1] ? dbl[1].split(":") : [];
  const missing = 8 - (head.length + tail.length);
  if (dbl.length === 2 ? missing < 1 : missing !== 0) return null;
  const parts = [...head, ...Array(dbl.length === 2 ? missing : 0).fill("0"), ...tail];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.map((x) => parseInt(x, 16));
}

function embeddedIPv4(groups, start) {
  const a = groups[start];
  const b = groups[start + 1];
  return [(a >> 8) & 255, a & 255, (b >> 8) & 255, b & 255].join(".");
}

// Best-effort check that refuses loopback, private, link-local, CGNAT,
// multicast and cloud-metadata hosts before any check is attempted.
export function isInternalHost(hostname) {
  let h = String(hostname || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  h = h.replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h === "metadata" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal"))
    return true;
  if (h.includes(":")) {
    const g = parseIPv6(h);
    if (!g) return true;
    if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
    if (firstFiveZero && g[5] === 0xffff) return isPrivateIPv4(embeddedIPv4(g, 6)); // ::ffff:a.b.c.d
    if (g.slice(0, 6).every((x) => x === 0) && (g[6] !== 0 || g[7] > 1))
      return isPrivateIPv4(embeddedIPv4(g, 6)); // deprecated ::a.b.c.d
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
      return isPrivateIPv4(embeddedIPv4(g, 6)); // NAT64 64:ff9b::/96
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return isPrivateIPv4(h);
  if (/^(0x[0-9a-f]+|\d+)$/.test(h)) return true; // ambiguous numeric IPv4 form
  return false;
}

export function isValidHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return false;
  if (/[\s/\\?#@]/.test(h)) return false;
  if (h.includes(":")) return parseIPv6(h) !== null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return h.split(".").every((p) => Number(p) >= 0 && Number(p) <= 255);
  }
  const labels = h.split(".");
  return labels.every((l) => LABEL_RE.test(l));
}

export function validateTarget(t) {
  const errors = [];
  if (!t || typeof t !== "object" || Array.isArray(t)) return { ok: false, errors: ["target must be an object"] };
  if (typeof t.id !== "string" || !ID_RE.test(t.id)) errors.push("id must match ^[a-z0-9][a-z0-9_-]{0,31}$");
  if (typeof t.name !== "string" || !t.name.trim() || t.name.length > 80) errors.push("name must be a non-empty string (max 80 chars)");
  if (typeof t.group !== "string" || !t.group.trim() || t.group.length > 60) errors.push("group must be a non-empty string (max 60 chars)");
  const type = t.type === undefined ? "http" : t.type;
  if (!["http", "tcp", "mc"].includes(type)) {
    errors.push('type must be "http", "tcp" or "mc"');
    return { ok: false, errors };
  }
  if (t.okUpTo !== undefined && (!Number.isInteger(t.okUpTo) || t.okUpTo < 100 || t.okUpTo > 599))
    errors.push("okUpTo must be an integer between 100 and 599");
  if (t.followRedirects !== undefined && typeof t.followRedirects !== "boolean") errors.push("followRedirects must be a boolean");
  if (t.allowCrossHostRedirects !== undefined && typeof t.allowCrossHostRedirects !== "boolean")
    errors.push("allowCrossHostRedirects must be a boolean");
  if (t.allowCrossHostRedirects === true && t.followRedirects !== true)
    errors.push("allowCrossHostRedirects requires followRedirects: true");
  if (t.about !== undefined && typeof t.about !== "string") errors.push("about must be a string");
  if (t.note !== undefined && typeof t.note !== "string") errors.push("note must be a string");

  if (type === "http") {
    if (typeof t.url !== "string" || !t.url || t.url.length > 2048) {
      errors.push("url must be a non-empty string (max 2048 chars)");
    } else {
      let u = null;
      try {
        u = new URL(t.url);
      } catch {
        errors.push("url is not a valid URL");
      }
      if (u) {
        if (u.protocol !== "http:" && u.protocol !== "https:") errors.push("url must use http:// or https://");
        if (u.username || u.password) errors.push("url must not contain credentials");
        if (!u.hostname) errors.push("url must include a hostname");
        else if (isInternalHost(u.hostname)) errors.push("url host must not be an internal or private address");
        else if (!isValidHost(u.hostname)) errors.push("url hostname is not valid");
      }
    }
  } else {
    if (typeof t.host !== "string" || !t.host.trim() || t.host.length > 253) {
      errors.push("host must be a non-empty hostname (max 253 chars)");
    } else {
      const host = t.host.trim().toLowerCase();
      if (/[\s/\\?#@]/.test(host) || host.includes("://")) errors.push("host must be a bare hostname or IP, not a URL");
      else if (isInternalHost(host)) errors.push("host must not be an internal or private address");
      else if (!isValidHost(host)) errors.push("host is not a valid hostname or IP address");
    }
    if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)
      errors.push("port must be an integer between 1 and 65535");
  }
  return { ok: errors.length === 0, errors };
}

export function validateConfig(targets, groups) {
  const errors = [];
  let validTargets = [];
  if (!Array.isArray(targets) || targets.length === 0) errors.push("TARGETS must be a non-empty array");
  else if (targets.length > MAX_TARGETS) errors.push(`TARGETS must contain at most ${MAX_TARGETS} entries`);
  if (!Array.isArray(groups) || groups.length === 0) errors.push("GROUPS must be a non-empty array");
  else {
    const seenG = new Set();
    groups.forEach((g, i) => {
      if (typeof g !== "string" || !g.trim() || g.length > 60) errors.push(`GROUPS[${i}] must be a non-empty string (max 60 chars)`);
      else if (seenG.has(g)) errors.push(`GROUPS[${i}] duplicates group "${g}"`);
      else seenG.add(g);
    });
  }
  const groupSet = new Set(Array.isArray(groups) ? groups : []);
  const seenIds = new Set();
  if (Array.isArray(targets)) {
    targets.forEach((t, i) => {
      const label = t && typeof t.id === "string" ? ` (${t.id})` : "";
      const v = validateTarget(t);
      const errs = [...v.errors];
      if (t && typeof t.id === "string") {
        if (seenIds.has(t.id)) errs.push("duplicate id");
        seenIds.add(t.id);
      }
      if (t && typeof t.group === "string" && !groupSet.has(t.group)) errs.push(`group "${t.group}" is not listed in GROUPS`);
      if (errs.length) errors.push(`targets[${i}]${label}: ${errs.join("; ")}`);
      else validTargets.push(t);
    });
  }
  return { ok: errors.length === 0, errors, validTargets };
}

// Decide whether an HTTP redirect may be followed. Manual redirects are used
// by default; same-host redirects need followRedirects: true, cross-host
// redirects additionally need allowCrossHostRedirects: true, and internal
// addresses are never allowed.
export function redirectDecision(currentUrl, location, target = {}) {
  let from;
  try {
    from = currentUrl instanceof URL ? currentUrl : new URL(currentUrl);
  } catch {
    return { follow: false, error: "redirect blocked" };
  }
  if (typeof location !== "string" || !location.trim()) return { follow: false, error: "redirect blocked" };
  let to;
  try {
    to = new URL(location, from);
  } catch {
    return { follow: false, error: "redirect blocked" };
  }
  if (to.protocol !== "http:" && to.protocol !== "https:") return { follow: false, error: "redirect blocked" };
  if (to.username || to.password) return { follow: false, error: "redirect blocked" };
  if (isInternalHost(to.hostname)) return { follow: false, error: "redirect blocked" };
  const sameHost = from.hostname.toLowerCase() === to.hostname.toLowerCase();
  if (!sameHost && target.allowCrossHostRedirects !== true) return { follow: false, error: "redirect blocked" };
  return { follow: true, url: to };
}

/* ------------------------------- minecraft ------------------------------- */

export function varint(n) {
  const out = [];
  let v = n >>> 0;
  while (true) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) out.push(b | 0x80);
    else {
      out.push(b);
      break;
    }
  }
  return Uint8Array.from(out);
}

export function mcString(s) {
  const b = enc.encode(s);
  return join(varint(b.length), b);
}

export function join(...parts) {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// Handshake (protocol 767, next state status) followed by a status request.
export function mcHandshakePacket(host, port, protocol = 767) {
  const portBytes = new Uint8Array([(port >> 8) & 0xff, port & 0xff]);
  const body = join(varint(0x00), varint(protocol), mcString(host), portBytes, varint(0x01));
  return join(varint(body.length), body, Uint8Array.from([0x01, 0x00]));
}

export function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7;
    if (shift >= 35) return null; // a VarInt is at most 5 bytes
  }
  return null;
}

export function parseMc(buf) {
  if (!(buf instanceof Uint8Array)) return null;
  const len = readVarint(buf, 0);
  if (!len || len.value <= 0 || len.value > MAX_MC_PACKET) return null;
  const packetEnd = len.next + len.value;
  if (buf.length < packetEnd) return null;
  const pid = readVarint(buf, len.next);
  if (!pid || pid.value !== 0x00) return null;
  const jlen = readVarint(buf, pid.next);
  if (!jlen || jlen.value < 0 || jlen.value > MAX_MC_PACKET) return null;
  const start = jlen.next;
  if (start + jlen.value > packetEnd) return null;
  let data;
  try {
    data = JSON.parse(dec.decode(buf.slice(start, start + jlen.value)));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const players =
    data.players && typeof data.players === "object" && typeof data.players.online === "number" && typeof data.players.max === "number"
      ? { online: data.players.online, max: data.players.max }
      : null;
  const version = data.version && typeof data.version === "object" && typeof data.version.name === "string" ? data.version.name : null;
  return { players, version, motd: motdText(data.description) };
}

export function motdText(d, depth = 0) {
  if (d == null || depth > 4) return null;
  const strip = (s) => String(s).replace(/§[0-9a-fk-or]/gi, "");
  if (typeof d === "string") return strip(d);
  if (Array.isArray(d)) return strip(d.map((x) => motdText(x, depth + 1) ?? "").join(""));
  if (typeof d === "object") {
    if (typeof d.text !== "string" && !Array.isArray(d.extra)) return null;
    const extra = Array.isArray(d.extra) ? d.extra.map((x) => motdText(x, depth + 1) ?? "").join("") : "";
    return strip((typeof d.text === "string" ? d.text : "") + extra);
  }
  return null;
}

/* ------------------------------- html ------------------------------- */

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const CSS = `
:root{
  --bg:#fff; --fg:#14161a; --muted:#6a6f77; --faint:#9aa0a8;
  --line:#e6e8eb; --line-2:#f2f3f5;
  --ok:#189a50; --bad:#ce312c; --warn:#a06a06; --empty:#e9ebee;
  --panel:#fbfbfc; --field:#fff; --radius:5px;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,Helvetica,Arial,sans-serif;
  --shadow:0 1px 2px rgba(16,18,22,.04);
}
:root[data-theme="dark"]{
  --bg:#0b0d10; --fg:#e9ebee; --muted:#8b9199; --faint:#5e646d;
  --line:#20242b; --line-2:#161a20;
  --ok:#33c46a; --bad:#ff635d; --warn:#d8a13a; --empty:#20242b;
  --panel:#0f1216; --field:#0f1216; --shadow:none;
}
@media (prefers-color-scheme: dark){
  :root:not([data-theme="light"]){
    --bg:#0b0d10; --fg:#e9ebee; --muted:#8b9199; --faint:#5e646d;
    --line:#20242b; --line-2:#161a20;
    --ok:#33c46a; --bad:#ff635d; --warn:#d8a13a; --empty:#20242b;
    --panel:#0f1216; --field:#0f1216; --shadow:none;
  }
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 var(--sans);
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
::selection{background:color-mix(in srgb,var(--ok) 22%,transparent)}
a{color:inherit}
a:focus-visible{outline:2px solid color-mix(in srgb,var(--ok) 45%,transparent);outline-offset:2px;border-radius:2px}
.skip{position:absolute;left:-9999px;top:8px;z-index:20;background:var(--bg);color:var(--fg);padding:6px 10px;
  border:1px solid var(--line);border-radius:var(--radius);font:600 11px/1 var(--sans);text-decoration:none}
.skip:focus{left:12px}
.wrap{max-width:780px;margin:0 auto;padding:36px 20px 52px}

.top{display:flex;align-items:flex-start;gap:12px;margin-bottom:22px}
.brand h1{font-size:13.5px;font-weight:600;margin:0;letter-spacing:.005em}
.brand p{margin:2px 0 0;font-size:11.5px;color:var(--muted)}
.top-right{margin-left:auto;display:flex;align-items:center;gap:10px}
.meta{font:10px/1 var(--mono);color:var(--faint);letter-spacing:.03em}
.iconbtn{appearance:none;background:none;border:1px solid var(--line);border-radius:var(--radius);
  width:26px;height:26px;display:grid;place-items:center;color:var(--muted);cursor:pointer;padding:0}
.iconbtn:hover{color:var(--fg);border-color:var(--faint)}
.iconbtn:focus-visible{outline:2px solid color-mix(in srgb,var(--ok) 45%,transparent);outline-offset:2px}

.notice{display:flex;gap:9px;align-items:flex-start;font-size:12px;padding:9px 11px;margin-bottom:14px;
  border:1px solid var(--line);border-left-width:2px;border-radius:var(--radius);color:var(--muted)}
.notice.info{border-left-color:var(--muted)}
.notice.warn{border-left-color:var(--warn);color:var(--warn);background:color-mix(in srgb,var(--warn) 5%,transparent)}
.notice.down{border-left-color:var(--bad);color:var(--bad);background:color-mix(in srgb,var(--bad) 5%,transparent)}
.notice b{font-weight:600}

.banner{display:flex;align-items:center;gap:9px;font-size:12px;font-weight:550;padding:8px 11px;
  margin-bottom:24px;border:1px solid var(--line);border-radius:var(--radius)}
.banner i{width:6px;height:6px;border-radius:50%;background:currentColor;flex:0 0 auto}
.banner.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 28%,var(--line));background:color-mix(in srgb,var(--ok) 5%,transparent)}
.banner.partial{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 28%,var(--line));background:color-mix(in srgb,var(--warn) 5%,transparent)}
.banner.major{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 28%,var(--line));background:color-mix(in srgb,var(--bad) 5%,transparent)}
.banner.empty{color:var(--faint);border-color:color-mix(in srgb,var(--faint) 22%,var(--line))}
.banner .n{margin-left:auto;font:10px/1 var(--mono);opacity:.8}

.stats{display:grid;grid-template-columns:repeat(3,1fr);border:1px solid var(--line);
  border-radius:var(--radius);margin:0 0 22px;overflow:hidden;box-shadow:var(--shadow)}
.stat{padding:9px 12px;border-left:1px solid var(--line-2)}
.stat:first-child{border-left:0}
.stat .k{display:block;font:9px/1.6 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--faint)}
.stat .v{font:600 15px/1.25 var(--mono);font-variant-numeric:tabular-nums;letter-spacing:-.01em}

.group{margin:0 0 24px}
.g-head{display:flex;align-items:center;gap:8px;margin:0 0 8px;padding:0 1px}
.g-head h2{font:600 9.5px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);margin:0}
.g-head .rule{flex:1;height:1px;background:var(--line-2)}
.g-count{font:500 9.5px/1 var(--mono);color:var(--faint)}
.g-count.bad{color:var(--bad)}

.list{border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow)}
.row{border-top:1px solid var(--line-2)}
.row:first-child{border-top:0}
.row>summary{display:grid;grid-template-columns:auto minmax(96px,1fr) minmax(0,2.2fr) 46px 50px 12px;
  gap:11px;align-items:center;padding:8px 12px;cursor:pointer;list-style:none;user-select:none}
.row>summary::-webkit-details-marker{display:none}
.row>summary::marker{content:""}
.row>summary:hover{background:var(--panel)}
.row>summary:focus-visible{outline:2px solid color-mix(in srgb,var(--ok) 40%,transparent);outline-offset:-2px}
.row[open]{background:var(--panel)}
.state{display:inline-flex;align-items:center;justify-content:center;gap:3px;min-width:56px;padding:3px 6px;
  border:1px solid currentColor;border-radius:999px;color:var(--muted);font:600 9px/1.1 var(--mono);
  letter-spacing:.04em;text-transform:uppercase;white-space:nowrap;justify-self:start;background:transparent}
.state .ico{font-size:9.5px;line-height:1}
.state.up{color:var(--ok)}
.state.down{color:var(--bad)}
.state.unknown{color:var(--muted);border-style:dashed}
.name{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}

.beats{display:flex;gap:2px;height:24px;align-items:flex-end;min-width:0}
.beat{flex:1 1 0;min-width:2px;height:100%;border-radius:1.5px;background:var(--empty)}
.beat.up{background:var(--ok);opacity:.62}
.beat.down{height:50%;background:var(--bad);opacity:.95}
.beat.empty{height:30%;opacity:.4}

.num{font:10px/1 var(--mono);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--muted)}
.num.ms{color:var(--faint)}
.chev{color:var(--faint);transition:transform .16s ease;justify-self:end}
.row[open] .chev{transform:rotate(90deg)}

.detail{display:grid;gap:5px;padding:4px 12px 12px 29px;border-top:1px solid var(--line-2)}
.drow{display:grid;grid-template-columns:50px 1fr;gap:10px;align-items:baseline}
.drow .k{font:9px/1.7 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
.drow .v{color:var(--muted);min-width:0;overflow-wrap:anywhere;font-size:11.5px}
.drow a{color:var(--fg);text-decoration:none;border-bottom:1px solid var(--line-2)}
.drow a:hover{border-color:var(--fg)}

.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;font-style:normal}

footer{margin-top:32px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;
  font:10px/1.6 var(--mono);color:var(--faint)}
.legend{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.legend span{display:inline-flex;align-items:center;gap:4px}
.sw{width:6px;border-radius:1.5px;display:inline-block}
.sw.up{height:11px;background:var(--ok);opacity:.62}
.sw.down{height:6px;background:var(--bad)}
.sw.empty{height:4px;background:var(--empty)}
footer a{color:var(--faint);text-decoration:none;border-bottom:1px solid var(--line-2)}
footer a:hover{color:var(--muted)}

/* ---------- admin ---------- */
.bar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:10px;padding:10px 0 11px;
  background:color-mix(in srgb,var(--bg) 92%,transparent);backdrop-filter:blur(6px);border-bottom:1px solid var(--line);margin-bottom:18px}
.bar h1{font-size:13px;font-weight:600;margin:0}
.bar .sp{flex:1}
.dirty{font:10px/1 var(--mono);color:var(--warn)}
.saved{font:10px/1 var(--mono);color:var(--ok)}
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;background:var(--fg);color:var(--bg);
  border:1px solid var(--fg);border-radius:var(--radius);padding:7px 12px;font:600 11.5px/1 var(--sans);cursor:pointer;text-decoration:none}
.btn:hover{opacity:.9}
.btn.ghost{background:transparent;color:var(--muted);border-color:var(--line)}
.btn.ghost:hover{color:var(--fg);border-color:var(--faint);opacity:1}
.btn.tiny{padding:4px 8px;font-size:10.5px;font-weight:500}
.btn:focus-visible{outline:2px solid color-mix(in srgb,var(--ok) 45%,transparent);outline-offset:2px}
.field{display:grid;gap:5px}
.field>label{font:9px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}
input[type=password],input[type=text],textarea,select{width:100%;background:var(--field);color:var(--fg);
  border:1px solid var(--line);border-radius:var(--radius);padding:7px 9px;font:12px/1.45 var(--mono);resize:vertical}
select{font-family:var(--sans)}
input:focus,textarea:focus,select:focus{outline:2px solid color-mix(in srgb,var(--ok) 32%,transparent);outline-offset:1px;border-color:var(--line)}
.svc{border:1px solid var(--line);border-radius:var(--radius);padding:11px 12px;background:var(--bg)}
.svc+.svc{margin-top:9px}
.svc-h{display:flex;align-items:center;gap:8px;margin-bottom:9px}
.svc-h .state{justify-self:auto}
.svc-h strong{font-size:12.5px;font-weight:600}
.svc-h .id{font:9.5px/1 var(--mono);color:var(--faint)}
.svc-h .tag{margin-left:auto;font:9px/1 var(--mono);color:var(--faint);text-transform:uppercase;letter-spacing:.05em}
.svc-h .tag.on{color:var(--warn)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.check{display:flex;align-items:center;gap:6px;font:10px/1 var(--mono);color:var(--faint);margin-top:8px}
.filter{margin-bottom:14px}
.empty-state{padding:20px;text-align:center;color:var(--faint);font:11px/1.6 var(--mono)}
.err{color:var(--bad)}
.login{max-width:320px;margin:14vh auto 0}
.login .field{margin:10px 0}
.login-actions{margin-top:14px}
@media (max-width:640px){
  .wrap{padding:22px 14px 40px}
  .row>summary{grid-template-columns:auto minmax(0,1fr) 40px 12px;grid-template-areas:"s n u c" "b b b b";gap:6px 9px;padding:9px 11px}
  .state{grid-area:s}.name{grid-area:n}.num.up{grid-area:u}.chev{grid-area:c}
  .beats{grid-area:b;height:20px}.num.ms{display:none}
  .detail{padding:4px 11px 11px 11px}
  .drow{grid-template-columns:44px 1fr}
  .grid2{grid-template-columns:1fr}
  .bar{flex-wrap:wrap}
  .stat{padding:8px 10px}
  .stat .v{font-size:13px}
}
@media (max-width:380px){
  .stats{grid-template-columns:1fr}
  .stat{border-left:0;border-top:1px solid var(--line-2)}
  .stat:first-child{border-top:0}
  .state{min-width:0;padding:3px 5px}
  .state .lbl{font-size:8px}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const CHEVRON = `<svg class="chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`;
const SUNMOON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.4v1.4M8 13.2v1.4M1.4 8h1.4M13.2 8h1.4M3.3 3.3l1 1M11.7 11.7l1 1M12.7 3.3l-1 1M4.3 11.7l-1 1"/></svg>`;
const THEME_BOOT = `try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}`;
const STATE_META = {
  up: { icon: "✓", label: "Up" },
  down: { icon: "✕", label: "Down" },
  unknown: { icon: "–", label: "No data" },
};

function statePill(state) {
  const meta = STATE_META[state] || STATE_META.unknown;
  return `<span class="state ${esc(state)}"><span class="ico" aria-hidden="true">${meta.icon}</span><span class="lbl">${meta.label}</span></span>`;
}

function beatSummary(entry) {
  const beats = normHistory(entry && entry.history);
  if (!beats.length) return "No history yet";
  const up = beats.filter((b) => b.ok).length;
  return `Last ${beats.length} checks: ${up} up, ${beats.length - up} down`;
}

function noticeView(notice) {
  const level = NOTICE_LEVELS.includes(notice && notice.level) ? notice.level : "info";
  const text = notice && typeof notice.text === "string" ? notice.text.slice(0, 300) : "";
  return { level, text };
}

function beatBars(entry) {
  const beats = normHistory(entry && entry.history).slice(-HISTORY);
  const pad = Math.max(0, HISTORY - beats.length);
  const cells = [];
  for (let i = 0; i < pad; i++) cells.push('<i class="beat empty"></i>');
  for (const b of beats) {
    const cls = b.ok ? "up" : "down";
    const label = `${b.ok ? "Up" : "Down"} · ${fmtTime(b.t)}${b.ms != null ? " · " + fmtMs(b.ms) : ""}`;
    cells.push(`<i class="beat ${cls}" title="${esc(label)}"></i>`);
  }
  return cells.join("");
}

function rowHtml(t, live, entry, now) {
  const last = live || entry?.last || null;
  const state = last ? (last.ok ? "up" : "down") : "unknown";
  const up = uptimeOf(entry);
  const avg = avgMs(entry);
  const beats = normHistory(entry?.history);
  const failed = beats.filter((b) => !b.ok).length;
  const since = stateFor(entry, state, now);

  const link = t.url
    ? `<a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${esc(t.url.replace(/^https?:\/\//, "").replace(/\/$/, ""))}</a>`
    : `<span>${esc(t.sub || t.host)}</span>`;

  return `
      <details class="row" data-id="${esc(t.id)}">
        <summary>
          ${statePill(state)}
          <span class="name">${esc(t.name)}</span>
          <span class="beats" role="img" aria-label="${esc(beatSummary(entry))}">${beatBars(entry)}</span>
          <span class="num up">${fmtPct(up)}</span>
          <span class="num ms">${avg != null ? fmtMs(avg) : "–"}</span>
          ${CHEVRON}
        </summary>
        <div class="detail">
          <div class="drow"><span class="k">host</span><span class="v">${link}</span></div>
          <div class="drow"><span class="k">status</span><span class="v" data-f="p-status">${state}${last?.code ? " · HTTP " + last.code : ""}</span></div>
          <div class="drow"><span class="k">for</span><span class="v" data-f="p-for">${since != null ? fmtDuration(since) + (state === "up" ? " up" : " down") : "–"}</span></div>
          <div class="drow"><span class="k">why</span><span class="v" data-f="p-why">${esc(whyText(t, last))}</span></div>
          ${t.about ? `<div class="drow"><span class="k">about</span><span class="v">${esc(t.about)}</span></div>` : ""}
          ${t.note ? `<div class="drow"><span class="k">note</span><span class="v">${esc(t.note)}</span></div>` : ""}
          <div class="drow"><span class="k">fresh</span><span class="v" data-f="p-last">${last?.t ? fmtAgo(last.t, now) + " · " + fmtTime(last.t) : "never"}</span></div>
          <div class="drow"><span class="k">sample</span><span class="v">${beats.length ? `${beats.length} checks · ${failed} failed` : "no history yet"}</span></div>
        </div>
      </details>`;
}

function groupBlock(group, rows, now) {
  const items = rows.filter((r) => r.t.group === group);
  if (!items.length) return "";
  const up = items.filter((r) => r.state === "up").length;
  const down = items.filter((r) => r.state === "down").length;
  return `
    <section class="group" data-group="${esc(group)}">
      <div class="g-head">
        <h2>${esc(group)}</h2>
        <span class="rule"></span>
        <span class="g-count ${down ? "bad" : ""}">${up}/${items.length} up</span>
      </div>
      <div class="list">${items.map((r) => rowHtml(r.t, r.live, r.entry, now)).join("")}</div>
    </section>`;
}

function head(title, nonce, desc, { json = true } = {}) {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b0d10" media="(prefers-color-scheme: dark)">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
${json ? '<link rel="alternate" type="application/json" href="/api/status" title="Status JSON">' : ""}
<style nonce="${nonce}">${CSS}</style>
<script nonce="${nonce}">${THEME_BOOT}</script>`;
}

function configNoticePage(configErrors) {
  if (!configErrors || !configErrors.length) return "";
  return `<div class="notice warn" role="status"><span>Configuration warning: ${configErrors.length} problem(s) in worker.js TARGETS/GROUPS — invalid entries are hidden. Check <code>/admin</code> or the logs.</span></div>`;
}

function budgetNotice(budgetWarning) {
  if (!budgetWarning) return "";
  return `<div class="notice down" role="alert"><span><b>KV write budget warning:</b> ${esc(budgetWarning)}</span></div>`;
}

export function renderPage({
  state,
  live,
  copy,
  notice,
  nonce,
  targets,
  groups,
  configErrors = [],
  budgetWarning = "",
  updatedAt,
  stale = false,
  now = Date.now(),
}) {
  const s = state && typeof state === "object" ? state : {};
  const eff = (targets || []).map((t) => effective(t, copy));
  const rows = eff.map((t) => {
    const entry = s[t.id] || null;
    const last = live ? live[t.id] : entry?.last || null;
    return { t, entry, live: last, state: last ? (last.ok ? "up" : "down") : "unknown" };
  });
  const b = bannerState(rows);
  const total = rows.length;
  const st = overallStats(rows);
  const nv = noticeView(notice);
  const hasNotice = nv.text.trim().length > 0;
  const updated = updatedAt ?? s.updated ?? null;

  return `<!doctype html>
<html lang="en">
<head>
${head("status", nonce, "Live status for everything I host.")}
</head>
<body>
<a class="skip" href="#main">Skip to services</a>
<div class="wrap">
  <div class="top">
    <div class="brand">
      <h1>status</h1>
      <p>Everything I host, checked from Cloudflare's edge.</p>
    </div>
    <div class="top-right">
      <span class="meta" id="updated">${updated ? fmtTime(updated) : "checking"}</span>
      <button class="iconbtn" id="theme" type="button" title="Toggle light/dark theme" aria-label="Toggle light/dark theme">${SUNMOON}</button>
    </div>
  </div>

  ${budgetNotice(budgetWarning)}
  ${configNoticePage(configErrors)}
  ${hasNotice ? `<div class="notice ${esc(nv.level)}"><span>${esc(nv.text)}</span></div>` : ""}
  ${stale ? `<div class="notice warn" role="status"><span>Stale: saved history is missing, out of date, or KV is unavailable. Showing the last good data and live check results where available.</span></div>` : ""}

  <div class="banner ${b.cls}" id="banner" role="status" aria-live="polite">
    <i aria-hidden="true"></i>
    <span id="banner-text">${b.text}</span>
    <span class="n" id="banner-count">${st.up}/${total}</span>
  </div>

  <div class="stats">
    <div class="stat"><span class="k">services</span><span class="v" id="s-up">${st.up}/${total}</span></div>
    <div class="stat"><span class="k">uptime · ${HISTORY} checks</span><span class="v" id="s-uptime">${fmtPct(st.uptime)}</span></div>
    <div class="stat"><span class="k">avg latency</span><span class="v" id="s-latency">${st.avg != null ? fmtMs(st.avg) : "–"}</span></div>
  </div>

  <main id="main">${(groups || []).map((g) => groupBlock(g, rows, now)).join("")}</main>

  <footer>
    <span class="legend">
      <span><i class="sw up" aria-hidden="true"></i>up (tall bar)</span>
      <span><i class="sw down" aria-hidden="true"></i>down (short bar)</span>
      <span><i class="sw empty" aria-hidden="true"></i>no data</span>
      <span>· ${HISTORY} checks per target</span>
    </span>
    <span><a href="/api/status">json</a></span>
  </footer>
</div>
<script nonce="${nonce}">
(function(){
  var btn=document.getElementById("theme");
  btn.addEventListener("click",function(){
    var cur=document.documentElement.getAttribute("data-theme");
    var pref=cur||"auto";
    var next=pref==="auto"?"light":pref==="light"?"dark":"auto";
    try{ if(next==="auto"){localStorage.removeItem("theme");document.documentElement.removeAttribute("data-theme");}
         else {localStorage.setItem("theme",next);document.documentElement.setAttribute("data-theme",next);} }catch(e){}
  });
})();
const MS = (ms) => ms == null ? "–" : ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
const T = (t) => t ? new Date(t).toISOString().slice(11, 19) + " UTC" : "–";
const STATE_UI = { up: ["✓", "Up"], down: ["✕", "Down"], unknown: ["–", "No data"] };
function ago(t){ if(!t) return "never"; const s = Math.max(0, Math.round((Date.now()-t)/1000));
  return s < 60 ? s + "s ago" : s < 3600 ? Math.round(s/60) + "m ago" : Math.round(s/3600) + "h ago"; }
function why(t){
  const st = t.status, note = t.error || "";
  if (!t.lastChecked) return "No check data yet — the next run fills this in.";
  if (st === "up") {
    if (t.type === "mc") {
      const p = t.players ? t.players.online + "/" + t.players.max + " players" : "no player data";
      return "Accepting connections. " + p + (t.version ? ", " + t.version : "") + ".";
    }
    if (t.type === "tcp") return "Port accepting connections in " + MS(t.ms) + ".";
    if (t.code && t.code >= 400) return "Responding (HTTP " + t.code + ") — up, but the app wants auth or a different path.";
    return "Responding normally" + (t.code ? " (HTTP " + t.code + ")" : "") + " in " + MS(t.ms) + ".";
  }
  if (t.type === "mc") {
    if (/timeout/i.test(note)) return "No answer to the Minecraft handshake within 6s — server down, or the proxy in front is broken.";
    if (/refused/i.test(note)) return "Connection refused — nothing is listening on that port.";
    if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
    return "Minecraft check failed: " + (note || "unknown error") + ".";
  }
  if (t.type === "tcp") {
    if (/timeout/i.test(note)) return "No TCP connection within 5s — the host is unreachable or filtered.";
    if (/refused/i.test(note)) return "Connection refused — nothing is listening on that port.";
    if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
    return "TCP check failed: " + (note || "unknown error") + ".";
  }
  if (/^HTTP 5\\d\\d/.test(note)) return note + " — Cloudflare reached the origin, but the app behind it is failing (crash, bad upstream, or TLS at the origin).";
  if (/^HTTP 4\\d\\d/.test(note)) return note + " — the server answered, but not with the page (wrong host, removed route, or auth wall).";
  if (/timeout/i.test(note)) return "No response within 7s — the server is unreachable or hanging.";
  if (/dns/i.test(note)) return "DNS lookup failed — the hostname doesn't resolve.";
  if (/tls/i.test(note)) return "TLS handshake failed — certificate or SNI mismatch at the origin.";
  if (/refused/i.test(note)) return "Connection refused — nothing is listening on 443.";
  return "Request failed: " + (note || "unknown error") + ".";
}
function beats(history){
  const b = (history || []).slice(-90), pad = Math.max(0, 90 - b.length);
  let html = "";
  for (let i = 0; i < pad; i++) html += '<i class="beat empty"></i>';
  for (const x of b){
    const ok = typeof x === "number" ? x === 1 : !!x.ok;
    const ms = x && x.ms != null ? " · " + MS(x.ms) : "";
    const tt = x && x.t ? T(x.t) : "–";
    html += '<i class="beat ' + (ok ? "up" : "down") + '" title="' + (ok ? "Up" : "Down") + " · " + tt + ms + '"></i>';
  }
  return html;
}
function dur(ms){
  if (ms == null) return "–";
  const s = Math.max(0, Math.round(ms/1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.round(s/60) + "m";
  return Math.floor(s/3600) + "h " + Math.round((s%3600)/60) + "m";
}
function sinceFor(history, status){
  const b = (history || []).filter(x => x && typeof x.ok === "boolean");
  if (!b.length || status === "unknown") return null;
  let since = null;
  for (let i = b.length - 1; i >= 0; i--){
    if ((status === "up") !== !!b[i].ok) break;
    if (b[i].t) since = b[i].t;
  }
  return since == null ? null : Date.now() - since;
}
async function refresh(){
  try{
    const res = await fetch("/api/status", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const byId = Object.fromEntries(data.targets.map(t => [t.id, t]));
    document.querySelectorAll(".row").forEach((row) => {
      const t = byId[row.dataset.id];
      if (!t) return;
      const stEl = row.querySelector(".state");
      const meta = STATE_UI[t.status] || STATE_UI.unknown;
      stEl.className = "state " + t.status;
      stEl.querySelector(".ico").textContent = meta[0];
      stEl.querySelector(".lbl").textContent = meta[1];
      const be = row.querySelector(".beats");
      be.innerHTML = beats(t.history);
      const hist = (t.history || []).filter(x => x && typeof x.ok === "boolean");
      const okCount = hist.filter(x => x.ok).length;
      be.setAttribute("aria-label", hist.length ? "Last " + hist.length + " checks: " + okCount + " up, " + (hist.length - okCount) + " down" : "No history yet");
      row.querySelector(".num.up").textContent = t.uptime != null ? (t.uptime*100).toFixed(t.uptime >= 0.995 ? 1 : 2) + "%" : "–";
      row.querySelector(".num.ms").textContent = t.avgMs != null ? MS(t.avgMs) : "–";
      const ps = row.querySelector('[data-f="p-status"]');
      if (ps) ps.textContent = t.status + (t.code ? " · HTTP " + t.code : "");
      const pf = row.querySelector('[data-f="p-for"]');
      if (pf){ const d = sinceFor(t.history, t.status);
        pf.textContent = d != null ? dur(d) + (t.status === "up" ? " up" : " down") : "–"; }
      const pw = row.querySelector('[data-f="p-why"]');
      if (pw) pw.textContent = why(t);
      const pl = row.querySelector('[data-f="p-last"]');
      if (pl) pl.textContent = t.lastChecked ? ago(t.lastChecked) + " · " + T(t.lastChecked) : "never";
    });
    document.querySelectorAll(".group").forEach((sec) => {
      const rows = sec.querySelectorAll(".row");
      const upRows = Array.from(rows).filter(r => r.querySelector(".state").classList.contains("up")).length;
      const bad = Array.from(rows).filter(r => r.querySelector(".state").classList.contains("down")).length;
      const cnt = sec.querySelector(".g-count");
      if (cnt){ cnt.textContent = upRows + "/" + rows.length + " up"; cnt.className = "g-count" + (bad ? " bad" : ""); }
    });
    const known = data.targets.filter(t => t.status !== "unknown");
    const up = data.targets.filter(t => t.status === "up").length;
    const down = known.filter(t => t.status === "down").length;
    const total = data.targets.length;
    const cls = !known.length ? "empty" : down === 0 ? "ok" : down / known.length >= 0.5 ? "major" : "partial";
    const banner = document.getElementById("banner");
    banner.className = "banner " + cls;
    document.getElementById("banner-text").textContent =
      cls === "empty" ? "Starting up — first check in progress" : cls === "ok" ? "All systems operational" : cls === "major" ? "Major outage" : "Partially degraded";
    document.getElementById("banner-count").textContent = up + "/" + total;
    let beatsN = 0, upN = 0, lat = 0, latN = 0;
    data.targets.forEach(t => {
      const h = (t.history || []).filter(x => x && typeof x.ok === "boolean");
      beatsN += h.length; upN += h.filter(x => x.ok).length;
      if (t.avgMs != null && t.status === "up"){ lat += t.avgMs; latN++; }
    });
    document.getElementById("s-up").textContent = up + "/" + total;
    document.getElementById("s-uptime").textContent =
      beatsN ? (upN / beatsN * 100).toFixed(upN / beatsN >= 0.995 ? 1 : 2) + "%" : "–";
    document.getElementById("s-latency").textContent = latN ? MS(lat / latN) : "–";
    document.getElementById("updated").textContent = T(data.updated);
  }catch(e){}
}
setInterval(refresh, 30000);
</script>
</body>
</html>`;
}

export function renderLogin(nonce, error) {
  return `<!doctype html>
<html lang="en">
<head>
${head("status · sign in", nonce, "Admin sign in.", { json: false })}
<meta name="robots" content="noindex,nofollow">
</head>
<body>
<div class="wrap">
  <main class="login">
    <div class="top">
      <div class="brand"><h1>status</h1><p>admin</p></div>
    </div>
    <form method="post" action="/admin">
      <div class="field">
        <label for="key">admin key</label>
        <input id="key" name="key" type="password" autocomplete="current-password" autofocus required>
      </div>
      ${error ? '<div class="check err" role="alert">wrong key</div>' : ""}
      <div class="login-actions"><button class="btn" type="submit">sign in</button></div>
    </form>
  </main>
  <footer><span></span><span><a href="/">status</a></span></footer>
</div>
</body>
</html>`;
}

export function renderAdmin({ copy, notice, nonce, saved, targets, groups, configErrors = [], budgetWarning = "" }) {
  const cp = copy && typeof copy === "object" ? copy : {};
  const nv = noticeView(notice);
  const blocks = (groups || [])
    .map((g) => {
      const items = (targets || []).filter((t) => t.group === g);
      if (!items.length) return "";
      return `
      <section class="group" data-group="${esc(g)}">
        <div class="g-head"><h2>${esc(g)}</h2><span class="rule"></span></div>
        <div class="list-svc">
        ${items
          .map((t) => {
            const o = cp[t.id] && typeof cp[t.id] === "object" ? cp[t.id] : {};
            const over = o.about != null || o.note != null;
            return `
          <div class="svc" data-id="${esc(t.id)}" data-name="${esc((t.name + " " + t.id + " " + t.group).toLowerCase())}">
            <div class="svc-h">
              <span class="state unknown" data-live aria-live="polite"><span class="ico" aria-hidden="true">–</span></span>
              <strong>${esc(t.name)}</strong>
              <span class="id">${esc(t.id)}</span>
              <button class="btn ghost tiny" type="button" data-test="${esc(t.id)}">test</button>
              <span class="tag ${over ? "on" : ""}">${over ? "overridden" : "default"}</span>
            </div>
            <div class="grid2">
              <div class="field">
                <label for="about-${esc(t.id)}">about</label>
                <textarea id="about-${esc(t.id)}" name="about_${esc(t.id)}" rows="2" placeholder="${esc(t.about || "")}">${esc(o.about ?? "")}</textarea>
              </div>
              <div class="field">
                <label for="note-${esc(t.id)}">note</label>
                <textarea id="note-${esc(t.id)}" name="note_${esc(t.id)}" rows="2" placeholder="${esc(t.note || "")}">${esc(o.note ?? "")}</textarea>
              </div>
            </div>
            <label class="check"><input type="checkbox" name="reset_${esc(t.id)}" value="1"> reset to default</label>
          </div>`;
          })
          .join("")}
        </div>
      </section>`;
    })
    .join("");

  const warnings = configErrors && configErrors.length
    ? `<div class="notice warn" role="alert"><span><b>Configuration errors:</b> ${esc(configErrors.join("; "))}</span></div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
${head("status · copy", nonce, "Copy editor.", { json: false })}
<meta name="robots" content="noindex,nofollow">
</head>
<body>
<a class="skip" href="#main">Skip to editor</a>
<div class="wrap">
  <div class="bar">
    <h1>copy editor</h1>
    <span class="sp"></span>
    <span id="state" class="${saved ? "saved" : ""}" role="status">${saved ? "saved" : ""}</span>
    <button class="btn" type="submit" form="form" id="save">save</button>
    <a class="btn ghost" href="/">status</a>
    <form method="post" action="/admin/logout"><button class="btn ghost" type="submit">sign out</button></form>
  </div>

  ${budgetNotice(budgetWarning)}
  ${warnings}
  <main id="main">
  <form id="form" method="post" action="/admin/save">
    <section class="group">
      <div class="g-head"><h2>notice</h2><span class="rule"></span></div>
      <div class="svc">
        <div class="grid2">
          <div class="field">
            <label for="notice_level">level</label>
            <select id="notice_level" name="notice_level">
              <option value="info"${nv.level === "info" ? " selected" : ""}>info</option>
              <option value="warn"${nv.level === "warn" ? " selected" : ""}>warn</option>
              <option value="down"${nv.level === "down" ? " selected" : ""}>down</option>
            </select>
          </div>
          <div class="field">
            <label for="notice_text">banner text (blank hides it)</label>
            <input id="notice_text" name="notice_text" type="text" value="${esc(nv.text)}" placeholder="e.g. Planned maintenance until 18:00 UTC">
          </div>
        </div>
      </div>
    </section>

    <div class="filter field">
      <label for="q">filter</label>
      <input id="q" type="text" placeholder="type to filter services…" autocomplete="off">
    </div>

    ${blocks}
  </form>
  </main>

  <footer><span>overrides · kv</span><span><a href="/">status</a></span></footer>
</div>
<script nonce="${nonce}">
(function(){
  const form=document.getElementById("form");
  const statusEl=document.getElementById("state");
  let dirty=false;
  const mark=(v)=>{dirty=v;statusEl.className=v?"dirty":"saved";statusEl.textContent=v?"unsaved":statusEl.textContent;};
  form.addEventListener("input",()=>{ if(!dirty){dirty=true;statusEl.className="dirty";statusEl.textContent="unsaved";} });
  form.addEventListener("submit",()=>{ statusEl.className="saved";statusEl.textContent="saving…"; });
  window.addEventListener("beforeunload",(e)=>{ if(dirty){ e.preventDefault(); e.returnValue=""; } });
  document.addEventListener("keydown",(e)=>{
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="s"){ e.preventDefault(); form.requestSubmit(); }
  });
  document.getElementById("q").addEventListener("input",(e)=>{
    const q=e.target.value.trim().toLowerCase();
    document.querySelectorAll(".svc[data-name]").forEach((el)=>{
      el.style.display = !q || el.dataset.name.includes(q) ? "" : "none";
    });
  });
  document.querySelectorAll("[data-test]").forEach((btn)=>{
    btn.addEventListener("click",async()=>{
      const id=btn.dataset.test, card=btn.closest(".svc"), dot=card.querySelector("[data-live]");
      btn.disabled=true; const old=btn.textContent; btn.textContent="…";
      try{
        const res=await fetch("/admin/test",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id})});
        if(res.ok){ const j=await res.json(); dot.className="state "+(j.ok?"up":"down"); dot.textContent=j.ok?"✓ Up":"✕ Down"; dot.title=(j.ok?"up":"down")+" · "+(j.code||"")+" "+Math.round(j.ms||0)+"ms"; }
        else { dot.className="state unknown"; dot.textContent="–"; }
      }catch(e){ dot.className="state unknown"; dot.textContent="–"; }
      finally{ btn.disabled=false; btn.textContent=old; }
    });
  });
})();
</script>
</body>
</html>`;
}

export function jsonPayload({ state, live, copy, targets, updatedAt, stale = false }) {
  const s = state && typeof state === "object" ? state : {};
  const rows = [];
  const outTargets = (targets || []).map((t0) => {
    const t = effective(t0, copy);
    const entry = s[t.id] || null;
    const last = (live && live[t.id]) || entry?.last || null;
    const status = last ? (last.ok ? "up" : "down") : "unknown";
    rows.push({ t, entry, state: status });
    return {
      id: t.id,
      name: t.name,
      group: t.group,
      type: t.type,
      url: t.url || `${t.host}:${t.port}`,
      about: t.about ?? null,
      note: t.note ?? null,
      status,
      ms: last?.ms ?? null,
      code: last?.code ?? null,
      error: last?.note ?? null,
      players: last?.players ?? null,
      version: last?.version ?? null,
      lastChecked: last?.t ?? null,
      uptime: uptimeOf(entry),
      avgMs: avgMs(entry),
      history: normHistory(entry?.history),
    };
  });
  const banner = bannerState(rows);
  const stats = overallStats(rows);
  return {
    updated: updatedAt ?? s.updated ?? Date.now(),
    stale: !!stale,
    summary: {
      status: banner.cls,
      message: banner.text,
      up: stats.up,
      total: rows.length,
      uptime: stats.uptime,
      avgMs: stats.avg,
    },
    targets: outTargets,
  };
}

/* ------------------------------- http helpers ------------------------------- */

export function baseHeaders() {
  return {
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "geolocation=(), microphone=(), camera=()",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
  };
}

export function htmlHeaders(n, maxAge = 0) {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": maxAge ? `private, max-age=${maxAge}` : "no-store",
    "content-security-policy":
      `default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}'; img-src data:; ` +
      `connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'`,
    ...baseHeaders(),
    "x-robots-tag": "noindex",
  };
}

export function jsonHeaders({ cors = false } = {}) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(cors ? { "access-control-allow-origin": "*" } : {}),
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    ...baseHeaders(),
  };
}

export function textHeaders(extra = {}) {
  return {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...baseHeaders(),
    ...extra,
  };
}

export function sameSite(request, url) {
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin) {
    if (origin === "null") return false;
    try {
      const o = new URL(origin);
      if (o.host !== url.host || o.protocol !== url.protocol) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Read at most `max` bytes from a request body; returns null when too large.
export async function readBodyCapped(request, max = MAX_BODY) {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader != null) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > max) return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > max) {
        try {
          await reader.cancel();
        } catch {}
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return dec.decode(buf);
}
