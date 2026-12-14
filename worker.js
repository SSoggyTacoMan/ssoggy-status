import { connect } from "cloudflare:sockets";
import {
  HTTP_TIMEOUT,
  MC_TIMEOUT,
  TCP_TIMEOUT,
  MAX_REDIRECTS,
  MAX_MC_BYTES,
  KV_KEY,
  KV_KEY_OLD,
  COPY_KEY,
  NOTICE_KEY,
  MAX_BODY,
  COOKIE,
  SESSION_TTL,
  LOGIN_MAX,
  LOGIN_WINDOW,
  NOTICE_LEVELS,
  safeEqualSecret,
  signSession,
  verifySession,
  parseCookies,
  normHistory,
  record,
  validateConfig,
  redirectDecision,
  shortErr,
  isInternalHost,
  mcHandshakePacket,
  join,
  parseMc,
  renderPage,
  renderLogin,
  renderAdmin,
  jsonPayload,
  baseHeaders,
  htmlHeaders,
  jsonHeaders,
  textHeaders,
  sameSite,
  readBodyCapped,
} from "./lib.js";

/**
 * status — Cloudflare Worker
 *
 * Public:  GET /            status page
 *          GET /api/status  JSON
 * Admin:   GET  /admin     login / copy editor
 *          POST /admin     login
 *          POST /admin/save
 *          POST /admin/test
 *          POST /admin/logout
 *          POST /api/check  (session cookie, forces a full run)
 *
 * Cron: see wrangler.toml. Each scheduled run does one KV put (state:v3).
 * The free KV tier allows about 1,000 writes/day; keep the cron at 5 minutes
 * or slower (288 writes/day at every 5 minutes).
 */

const TARGETS = [
  // type: "http" (default), "tcp" or "mc"
  { id: "site", name: "Website", group: "Web", type: "http", url: "https://example.com/", about: "Main site" },
  { id: "app", name: "App", group: "Web", type: "http", url: "https://app.example.com/", okUpTo: 499, about: "Returns 401 when healthy — auth wall" },
  { id: "game", name: "Game server", group: "Game", type: "tcp", host: "mc.example.com", port: 25565, about: "TCP reachability check" },
];

const GROUPS = ["Web", "Game"];

const CONFIG = validateConfig(TARGETS, GROUPS);
const ACTIVE_TARGETS = CONFIG.validTargets;
const CONFIG_ERRORS = CONFIG.errors;
if (CONFIG_ERRORS.length) console.warn("status: invalid TARGETS/GROUPS entries ignored: " + CONFIG_ERRORS.join("; "));

// GET requests never write KV: when the stored state is old they run checks
// in memory and return the live results without persisting them.
const REFRESH_AFTER_MS = 180_000;

/* ------------------------------- store ------------------------------- */

async function readJson(env, key, fallback) {
  if (!env.STATUS) return fallback;
  try {
    const v = await env.STATUS.get(key, "json");
    return v && typeof v === "object" && !Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

const readCopy = (env) => readJson(env, COPY_KEY, {});
const readNotice = (env) => readJson(env, NOTICE_KEY, { level: "info", text: "" });

async function readState(env) {
  const cur = await readJson(env, KV_KEY, null);
  if (cur) return cur;
  const old = await readJson(env, KV_KEY_OLD, null);
  if (!old) return {};
  const migrated = { updated: old.updated };
  for (const [k, v] of Object.entries(old)) {
    if (k === "updated") continue;
    if (!v || typeof v !== "object") continue;
    migrated[k] = { history: normHistory(v.history), total: v.total || 0, up: v.up || 0, last: v.last || null };
  }
  return migrated;
}

/* ------------------------------- checks ------------------------------- */

function blockedResult(started, note = "blocked target") {
  return { ok: false, ms: Date.now() - started, code: null, note };
}

async function checkHttp(t) {
  const started = Date.now();
  let current;
  try {
    current = new URL(t.url);
  } catch {
    return { ok: false, ms: 0, code: null, note: "invalid URL" };
  }
  if ((current.protocol !== "http:" && current.protocol !== "https:") || isInternalHost(current.hostname)) {
    return blockedResult(started);
  }
  const deadline = started + HTTP_TIMEOUT;
  const limit = t.okUpTo ?? 399;
  try {
    for (let hop = 0; ; hop++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ok: false, ms: Date.now() - started, code: null, note: "timeout" };
      const res = await fetch(current.href, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(remaining),
        headers: { "user-agent": "status-status/5.0" },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
      const location = res.headers.get("location");
      const isRedirect = [301, 302, 303, 307, 308].includes(res.status) && location;
      try {
        if (res.body) await res.body.cancel();
      } catch {}
      if (isRedirect && t.followRedirects === true) {
        if (hop >= MAX_REDIRECTS) {
          return { ok: false, ms: Date.now() - started, code: res.status, note: "too many redirects" };
        }
        const decision = redirectDecision(current, location, t);
        if (!decision.follow) {
          return { ok: false, ms: Date.now() - started, code: res.status, note: decision.error };
        }
        current = decision.url;
        continue;
      }
      const ms = Date.now() - started;
      const ok = res.status <= limit;
      return { ok, code: res.status, ms, note: ok ? null : "HTTP " + res.status };
    }
  } catch (e) {
    return { ok: false, ms: Date.now() - started, code: null, note: shortErr(e) };
  }
}

async function checkTcp(t) {
  const started = Date.now();
  if (isInternalHost(t.host)) return blockedResult(started);
  let socket;
  let timer;
  const work = (async () => {
    socket = connect({ hostname: t.host, port: t.port });
    await socket.opened;
    try {
      socket.close();
    } catch {}
    return { ok: true, ms: Date.now() - started, code: null, note: null };
  })();
  work.catch(() => {});
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, ms: Date.now() - started, code: null, note: "timeout" }), TCP_TIMEOUT);
  });
  try {
    const res = await Promise.race([work, timeout]);
    if (!res.ok) {
      try {
        socket && socket.close();
      } catch {}
    }
    return res;
  } catch (e) {
    try {
      socket && socket.close();
    } catch {}
    return { ok: false, ms: Date.now() - started, code: null, note: shortErr(e) };
  } finally {
    clearTimeout(timer);
  }
}

/* ---- Minecraft handshake ---- */

async function checkMinecraft(t) {
  const started = Date.now();
  if (isInternalHost(t.host)) return blockedResult(started);
  let socket;
  let reader;
  let timer;
  const cleanup = () => {
    try {
      reader && reader.releaseLock();
    } catch {}
    try {
      socket && socket.close();
    } catch {}
  };
  const work = (async () => {
    try {
      socket = connect({ hostname: t.host, port: t.port });
      await socket.opened;
      const writer = socket.writable.getWriter();
      await writer.write(mcHandshakePacket(t.host, t.port));
      writer.releaseLock();
      reader = socket.readable.getReader();
      let buf = new Uint8Array(0);
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        buf = join(buf, value);
        if (buf.length > MAX_MC_BYTES) {
          return { ok: false, ms: Date.now() - started, code: null, note: "invalid response" };
        }
        const parsed = parseMc(buf);
        if (parsed) return { ok: true, ms: Date.now() - started, code: null, note: null, ...parsed };
      }
      return { ok: true, ms: Date.now() - started, code: null, note: "TCP open" };
    } catch (e) {
      return { ok: false, ms: Date.now() - started, code: null, note: shortErr(e) };
    }
  })();
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, ms: Date.now() - started, code: null, note: "timeout" }), MC_TIMEOUT);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    cleanup();
    work.catch(() => {});
  }
}

async function runOne(t) {
  try {
    const r =
      t.type === "mc" ? await checkMinecraft(t) : t.type === "tcp" ? await checkTcp(t) : await checkHttp(t);
    return {
      id: t.id,
      t: Date.now(),
      ok: !!r.ok,
      ms: r.ms ?? null,
      code: r.code ?? null,
      note: r.note ?? null,
      players: r.players ?? null,
      version: r.version ?? null,
      motd: r.motd ?? null,
    };
  } catch {
    return {
      id: t.id,
      t: Date.now(),
      ok: false,
      ms: null,
      code: null,
      note: "unknown error",
      players: null,
      version: null,
      motd: null,
    };
  }
}

// Runs all enabled checks in parallel. `persist: false` is used by GET
// handlers so a page view never mutates KV. A persisting run does exactly one
// KV put for all targets.
async function runAll(env, { persist = true } = {}) {
  const results = await Promise.all(ACTIVE_TARGETS.map(runOne));
  const at = Date.now();
  if (persist) {
    const state = await readState(env);
    for (const r of results) record(state, r);
    state.updated = at;
    if (env.STATUS) {
      try {
        await env.STATUS.put(KV_KEY, JSON.stringify(state));
      } catch {}
    }
  }
  return { results, byId: Object.fromEntries(results.map((r) => [r.id, r])), at };
}

function needsLive(state) {
  return !state.updated || Date.now() - state.updated > REFRESH_AFTER_MS;
}

/* ------------------------------- auth ------------------------------- */

async function isAuthed(request, env) {
  if (!env.ADMIN_KEY) return false;
  const token = parseCookies(request.headers.get("cookie"))[COOKIE];
  if (!token) return false;
  return verifySession(token, env.ADMIN_KEY);
}

/* ------------------------------- login throttle ------------------------------- */

// Two layers: an in-memory per-isolate counter (cheap, immediate) and a KV
// mirror for cross-isolate persistence. KV is only written on the first
// failure, at the block threshold, and at most once per 60 s per IP, so
// failed logins cannot burn the KV write budget quickly.
const loginMem = new Map();

function memEntry(ip, now) {
  let e = loginMem.get(ip);
  if (!e || e.resetAt <= now) {
    e = { n: 0, resetAt: now + LOGIN_WINDOW * 1000, lastPersist: 0 };
    loginMem.set(ip, e);
  }
  return e;
}

async function loginBlocked(env, ip) {
  const now = Date.now();
  const m = memEntry(ip, now);
  if (m.n >= LOGIN_MAX) return true;
  if (!env.STATUS) return false;
  try {
    const v = await env.STATUS.get("rl:" + ip, "json");
    if (v && typeof v === "object" && typeof v.n === "number" && v.n >= LOGIN_MAX) {
      m.n = Math.max(m.n, LOGIN_MAX);
      return true;
    }
  } catch {}
  return false;
}

async function noteFailure(env, ip) {
  const now = Date.now();
  const m = memEntry(ip, now);
  m.n += 1;
  if (loginMem.size > 500) {
    for (const [k, v] of loginMem) if (v.resetAt <= now) loginMem.delete(k);
  }
  if (!env.STATUS) return;
  const mustPersist = m.n === 1 || m.n >= LOGIN_MAX || now - m.lastPersist >= 60_000;
  if (!mustPersist) return;
  m.lastPersist = now;
  try {
    await env.STATUS.put("rl:" + ip, JSON.stringify({ n: m.n, resetAt: m.resetAt }), {
      expirationTtl: LOGIN_WINDOW,
    });
  } catch {}
}

/* ------------------------------- http helpers ------------------------------- */

function nonce() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/[^a-zA-Z0-9]/g, "").slice(0, 20);
}

const html = (body, n, maxAge, status = 200, extra = {}) =>
  new Response(body, { status, headers: { ...htmlHeaders(n, maxAge), ...extra } });
const notFound = () => new Response("Not found", { status: 404, headers: textHeaders() });
const tooLarge = () => new Response("Too large", { status: 413, headers: textHeaders() });
const methodNotAllowed = () => new Response("Method not allowed", { status: 405, headers: textHeaders() });
const forbidden = () => new Response("Bad origin", { status: 403, headers: textHeaders() });

function json(obj, { status = 200, cors = false } = {}) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: jsonHeaders({ cors }) });
}

/* ------------------------------- worker ------------------------------- */

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAll(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    /* ---------- admin ---------- */
    if (path === "/admin" || path.startsWith("/admin/")) {
      if (path === "/admin" && method === "POST") {
        if (!env.ADMIN_KEY) return notFound();
        if (!sameSite(request, url)) return forbidden();
        if (await loginBlocked(env, ip)) {
          return new Response("Too many attempts", {
            status: 429,
            headers: textHeaders({ "retry-after": String(LOGIN_WINDOW) }),
          });
        }
        const body = await readBodyCapped(request, MAX_BODY);
        if (body === null) return tooLarge();
        const key = (new URLSearchParams(body).get("key") || "").trim();
        if (!(await safeEqualSecret(key, env.ADMIN_KEY))) {
          await noteFailure(env, ip);
          const n = nonce();
          return html(renderLogin(n, true), n, 0, 401);
        }
        const token = await signSession(env.ADMIN_KEY);
        const n = nonce();
        return new Response(null, {
          status: 303,
          headers: {
            ...baseHeaders(),
            "cache-control": "no-store",
            location: "/admin",
            "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL}`,
          },
        });
      }

      if (path === "/admin/logout" && method === "POST") {
        if (!sameSite(request, url)) return forbidden();
        return new Response(null, {
          status: 303,
          headers: {
            ...baseHeaders(),
            "cache-control": "no-store",
            location: "/",
            "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
            "clear-site-data": '"cache", "cookies", "storage"',
          },
        });
      }

      if (!(await isAuthed(request, env))) {
        if (path === "/admin" && (method === "GET" || method === "HEAD")) {
          const n = nonce();
          return html(renderLogin(n, false), n, 0);
        }
        return notFound();
      }

      if (path === "/admin/save" && method === "POST") {
        if (!sameSite(request, url)) return forbidden();
        const body = await readBodyCapped(request, MAX_BODY);
        if (body === null) return tooLarge();
        const form = new URLSearchParams(body);

        const copy = await readCopy(env);
        for (const t of ACTIVE_TARGETS) {
          if (form.get("reset_" + t.id)) {
            delete copy[t.id];
            continue;
          }
          const about = (form.get("about_" + t.id) || "").trim();
          const note = (form.get("note_" + t.id) || "").trim();
          const entry = {};
          if (about) entry.about = about.slice(0, 500);
          if (note) entry.note = note.slice(0, 500);
          if (Object.keys(entry).length) copy[t.id] = entry;
          else delete copy[t.id];
        }

        const level = NOTICE_LEVELS.includes(form.get("notice_level") || "") ? form.get("notice_level") : "info";
        const text = (form.get("notice_text") || "").trim().slice(0, 300);
        if (env.STATUS) {
          try {
            await env.STATUS.put(COPY_KEY, JSON.stringify(copy));
            await env.STATUS.put(NOTICE_KEY, JSON.stringify({ level, text }));
          } catch {
            return new Response("Storage unavailable", { status: 503, headers: textHeaders() });
          }
        }
        return new Response(null, {
          status: 303,
          headers: { ...baseHeaders(), "cache-control": "no-store", location: "/admin?saved=1" },
        });
      }

      if (path === "/admin/test" && method === "POST") {
        if (!sameSite(request, url)) return forbidden();
        const body = await readBodyCapped(request, MAX_BODY);
        if (body === null) return tooLarge();
        let id = null;
        try {
          id = JSON.parse(body).id;
        } catch {}
        const target = ACTIVE_TARGETS.find((t) => t.id === id);
        if (!target) return notFound();
        const r = await runOne(target);
        const state = await readState(env);
        record(state, r);
        state.updated = state.updated || Date.now();
        if (env.STATUS) {
          try {
            await env.STATUS.put(KV_KEY, JSON.stringify(state));
          } catch {}
        }
        return json({ id: r.id, ok: r.ok, ms: r.ms, code: r.code, note: r.note });
      }

      if (path === "/admin" && (method === "GET" || method === "HEAD")) {
        const [copy, notice] = await Promise.all([readCopy(env), readNotice(env)]);
        const n = nonce();
        return html(
          renderAdmin({
            copy,
            notice,
            nonce: n,
            saved: url.searchParams.get("saved") === "1",
            targets: ACTIVE_TARGETS,
            groups: GROUPS,
            configErrors: CONFIG_ERRORS,
          }),
          n,
          0,
        );
      }

      return notFound();
    }

    /* ---------- api ---------- */
    if (path === "/api/status") {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed();
      const [state, copy] = await Promise.all([readState(env), readCopy(env)]);
      let live = null;
      let updatedAt = state.updated || null;
      if (needsLive(state)) {
        const run = await runAll(env, { persist: false });
        live = run.byId;
        updatedAt = run.at;
      }
      return json(
        jsonPayload({ state, live, copy, targets: ACTIVE_TARGETS, updatedAt }),
        { cors: true },
      );
    }

    if (path === "/api/check") {
      if (method !== "POST") return methodNotAllowed();
      if (!sameSite(request, url)) return forbidden();
      if (!(await isAuthed(request, env))) return notFound();
      const run = await runAll(env);
      return json({ checked: run.results.length, at: run.at });
    }

    /* ---------- page ---------- */
    if (path !== "/" && path !== "/index.html") return notFound();
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed();

    const [state, copy, notice] = await Promise.all([readState(env), readCopy(env), readNotice(env)]);
    let live = null;
    let updatedAt = state.updated || null;
    if (needsLive(state)) {
      const run = await runAll(env, { persist: false });
      live = run.byId;
      updatedAt = run.at;
    }
    const n = nonce();
    return html(
      renderPage({
        state,
        live,
        copy,
        notice,
        nonce: n,
        targets: ACTIVE_TARGETS,
        groups: GROUPS,
        configErrors: CONFIG_ERRORS,
        updatedAt,
      }),
      n,
      20,
    );
  },
};
