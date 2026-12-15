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
  CRON_SCHEDULE,
  kvWriteBudget,
  safeEqualSecret,
  signSession,
  verifySession,
  parseCookies,
  record,
  mergeRunIntoState,
  migrateState,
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

// The Worker cannot read wrangler.toml at runtime, so CRON_SCHEDULE mirrors
// the cron trigger (a test asserts they match) and the budget warning is shown
// loudly on the page and in /admin when the interval would exceed the free KV
// write budget.
const KV_BUDGET = kvWriteBudget(CRON_SCHEDULE);
if (KV_BUDGET.message) console.warn("status: " + KV_BUDGET.message);
const CRON_MINUTES = KV_BUDGET.intervalMinutes || 5;
// Stored history older than two cron intervals is reported as stale, and GET
// handlers then run live checks in memory (never writing KV) at most once per
// LIVE_TTL_MS per isolate. Normal cron operation stays well under this.
const STALE_AFTER_MS = Math.max(1, CRON_MINUTES) * 60_000 * 2;
const LIVE_TTL_MS = 60_000;
const RUN_TIMEOUT_MS = Math.max(HTTP_TIMEOUT, MC_TIMEOUT, TCP_TIMEOUT) + 2000;

/* ------------------------------- store ------------------------------- */

// Per-isolate last-good cache: keeps the page usable for reads when KV fails
// and avoids running full checks on every request during an outage.
const mem = { state: null, copy: null, notice: null, live: null, liveAt: 0 };

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

async function readKvObject(env, key, fallback, cacheKey) {
  if (!env.STATUS) return { value: mem[cacheKey] ?? fallback, ok: false };
  try {
    const v = await env.STATUS.get(key, "json");
    if (isPlainObject(v)) {
      mem[cacheKey] = v;
      return { value: v, ok: true };
    }
    return { value: fallback, ok: true };
  } catch {
    return { value: mem[cacheKey] ?? fallback, ok: false };
  }
}

async function readState(env) {
  if (!env.STATUS) return { state: mem.state || {}, ok: false };
  try {
    const cur = await env.STATUS.get(KV_KEY, "json");
    if (isPlainObject(cur)) {
      mem.state = cur;
      return { state: cur, ok: true };
    }
    const old = await env.STATUS.get(KV_KEY_OLD, "json");
    if (isPlainObject(old)) {
      const migrated = migrateState(old);
      mem.state = migrated;
      return { state: migrated, ok: true };
    }
    return { state: {}, ok: true };
  } catch {
    return { state: mem.state || {}, ok: false };
  }
}

// One view model for the page and JSON feed. Never writes KV.
async function loadView(env) {
  const now = Date.now();
  const [s, c, n] = await Promise.all([
    readState(env),
    readKvObject(env, COPY_KEY, {}, "copy"),
    readKvObject(env, NOTICE_KEY, { level: "info", text: "" }, "notice"),
  ]);
  const state = s.state;
  const kvError = !s.ok;
  const storedUpdated = typeof state.updated === "number" ? state.updated : null;
  const hasStored = storedUpdated != null;
  const ageStale = hasStored && now - storedUpdated > STALE_AFTER_MS;
  let live = null;
  let updatedAt = storedUpdated;
  // If KV failed but this isolate still has last-good state, serve it right
  // away marked stale instead of waiting on live network checks.
  const shouldLive = kvError ? !mem.state : !hasStored || ageStale;
  if (shouldLive) {
    if (mem.live && now - mem.liveAt < LIVE_TTL_MS) {
      live = mem.live.byId;
      updatedAt = mem.live.at;
    } else {
      const run = await runAll(env, { persist: false });
      live = run.byId;
      updatedAt = run.at;
      mem.live = { byId: run.byId, at: run.at };
      mem.liveAt = Date.now();
    }
  }
  // First deploy with no saved state yet and successful live checks is not
  // stale; old saved history or a KV error always is.
  const stale = kvError || ageStale || (!hasStored && !live);
  return { state, copy: c.value, notice: n.value, live, updatedAt, stale };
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

function timeoutResult(id) {
  return { id, t: Date.now(), ok: false, ms: null, code: null, note: "timeout", players: null, version: null, motd: null };
}

// Runs every target in parallel with per-target timeouts and a global cap.
// If the global timer fires, finished results are kept and unfinished targets
// are recorded as timeouts so one stuck check cannot hang the run.
async function runChecks(targets) {
  const done = new Map();
  let timer;
  const all = Promise.all(
    targets.map((t) =>
      runOne(t).then((r) => {
        done.set(t.id, r);
        return r;
      }),
    ),
  );
  const globalTimeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), RUN_TIMEOUT_MS);
  });
  try {
    const raced = await Promise.race([all, globalTimeout]);
    if (raced) return raced;
    return targets.map((t) => done.get(t.id) || timeoutResult(t.id));
  } finally {
    clearTimeout(timer);
    all.catch(() => {});
  }
}

// Runs all enabled checks in parallel. `persist: false` is used by GET
// handlers so a page view never mutates KV. A persisting run does exactly one
// KV put for all targets. KV write failures are reported in the return value
// rather than thrown, so callers can still show the live results.
async function runAll(env, { persist = true } = {}) {
  const results = await runChecks(ACTIVE_TARGETS);
  const at = Date.now();
  let persisted = false;
  let persistedOk = true;
  if (persist) {
    const loaded = await readState(env);
    const state = mergeRunIntoState({ ...loaded.state }, results, at);
    if (env.STATUS) {
      try {
        await env.STATUS.put(KV_KEY, JSON.stringify(state));
        mem.state = state;
        persisted = true;
      } catch {
        persistedOk = false;
      }
    } else {
      persistedOk = false;
    }
  }
  return { results, byId: Object.fromEntries(results.map((r) => [r.id, r])), at, persisted, persistedOk };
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
    const readAt = Date.now();
    if (v && typeof v.n === "number" && v.n >= LOGIN_MAX && Number.isFinite(v.resetAt) && v.resetAt > readAt) {
      const local = memEntry(ip, readAt);
      local.n = Math.max(local.n, LOGIN_MAX);
      local.resetAt = v.resetAt;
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
  // KV requires at least 60 seconds until expiration. Keep the original deadline.
  if (m.resetAt - now < 60_000) return;
  m.lastPersist = now;
  try {
    await env.STATUS.put("rl:" + ip, JSON.stringify({ n: m.n, resetAt: m.resetAt }), {
      expiration: Math.ceil(m.resetAt / 1000),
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
    ctx.waitUntil(
      (async () => {
        const run = await runAll(env);
        if (!run.persistedOk) console.warn("status: failed to persist state to KV");
      })(),
    );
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

        const copy = { ...(await readKvObject(env, COPY_KEY, {}, "copy")).value };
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
        const notice = { level, text };
        if (env.STATUS) {
          try {
            await env.STATUS.put(COPY_KEY, JSON.stringify(copy));
            await env.STATUS.put(NOTICE_KEY, JSON.stringify(notice));
            mem.copy = copy;
            mem.notice = notice;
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
        const loaded = await readState(env);
        const state = record({ ...loaded.state }, r);
        if (env.STATUS) {
          try {
            await env.STATUS.put(KV_KEY, JSON.stringify(state));
            mem.state = state;
          } catch {}
        }
        return json({ id: r.id, ok: r.ok, ms: r.ms, code: r.code, note: r.note });
      }

      if (path === "/admin" && (method === "GET" || method === "HEAD")) {
        const [c, nv] = await Promise.all([
          readKvObject(env, COPY_KEY, {}, "copy"),
          readKvObject(env, NOTICE_KEY, { level: "info", text: "" }, "notice"),
        ]);
        const n = nonce();
        return html(
          renderAdmin({
            copy: c.value,
            notice: nv.value,
            nonce: n,
            saved: url.searchParams.get("saved") === "1",
            targets: ACTIVE_TARGETS,
            groups: GROUPS,
            configErrors: CONFIG_ERRORS,
            budgetWarning: KV_BUDGET.message,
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
      const view = await loadView(env);
      return json(
        jsonPayload({
          state: view.state,
          live: view.live,
          copy: view.copy,
          targets: ACTIVE_TARGETS,
          updatedAt: view.updatedAt,
          stale: view.stale,
        }),
        { cors: true },
      );
    }

    if (path === "/api/check") {
      if (method !== "POST") return methodNotAllowed();
      if (!sameSite(request, url)) return forbidden();
      if (!(await isAuthed(request, env))) return notFound();
      const run = await runAll(env);
      return json({ checked: run.results.length, at: run.at, persisted: run.persisted });
    }

    /* ---------- page ---------- */
    if (path !== "/" && path !== "/index.html") return notFound();
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed();

    const view = await loadView(env);
    const n = nonce();
    return html(
      renderPage({
        state: view.state,
        live: view.live,
        copy: view.copy,
        notice: view.notice,
        nonce: n,
        targets: ACTIVE_TARGETS,
        groups: GROUPS,
        configErrors: CONFIG_ERRORS,
        budgetWarning: KV_BUDGET.message,
        updatedAt: view.updatedAt,
        stale: view.stale,
      }),
      n,
      20,
    );
  },
};
