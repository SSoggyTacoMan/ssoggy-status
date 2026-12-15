# status page

A small self-hosted status page that runs on one Cloudflare Worker. No build step, no framework, no database server — check history lives in Workers KV.

![Status page screenshot with fake example targets](docs/screenshot.png)

*Screenshot rendered by `scripts/screenshot.mjs` with fake `example.com` targets and made-up history — no real services or data.*

It checks HTTP endpoints, plain TCP ports and Minecraft servers, keeps the last 90 samples per target, and renders a page with uptime, latency and a heartbeat bar per service. There is a small copy editor at `/admin` for descriptions and a notice banner, plus a JSON feed at `/api/status`.

## Files

| Path | What it is |
|---|---|
| `worker.js` | Worker entry: routes, HTTP/TCP/Minecraft checks (`fetch`, `cloudflare:sockets`), KV I/O, auth, login throttle |
| `lib.js` | Pure helpers and HTML/CSS renderers, imported by `worker.js` and unit-tested with Node |
| `test/*.test.js` | `node:test` suite for pure logic (no Cloudflare account needed) |
| `scripts/screenshot.mjs` | Renders the fake-data page used for the README screenshot |
| `wrangler.toml` | Worker name, KV binding, cron trigger, observability |
| `.github/workflows/ci.yml` | Syntax check + unit tests on Node 20 (no secrets) |
| `.github/workflows/deploy.yml` | Existing auto-deploy on push to `main` (needs Cloudflare repo secrets) |
| `LICENSE` | MIT |

## What it checks

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:63398f5e43162d23c59d724ba50167627123404e81a4646be87c58642b945022 -->

Edit `TARGETS` and `GROUPS` at the top of `worker.js`:

```js
const TARGETS = [
  // type: "http" (default), "tcp" or "mc"
  { id: "site", name: "Website", group: "Web", type: "http", url: "https://example.com/", about: "Main site" },
  { id: "app", name: "App", group: "Web", type: "http", url: "https://app.example.com/", okUpTo: 499, about: "Returns 401 when healthy — auth wall" },
  { id: "game", name: "Game server", group: "Game", type: "tcp", host: "mc.example.com", port: 25565, about: "TCP reachability check" },
];

const GROUPS = ["Web", "Game"];
```

- `type: "http"` (default): GET request with a 7 s timeout. `okUpTo` is the highest status counted as healthy (default 399; use 499 for anything behind a login). Redirects are **not** followed by default; set `followRedirects: true` to follow up to 3 same-host redirects, and add `allowCrossHostRedirects: true` to also allow redirects to other public hosts (`allowCrossHostRedirects` requires `followRedirects: true`).
- `type: "tcp"`: opens a TCP connection to `host:port` and closes it (5 s timeout).
- `type: "mc"`: Minecraft status handshake (6 s timeout) for player count, version and MOTD; falls back to "TCP open" if the server accepts the connection but sends no parseable status.
- `about` and `note` show in the expanded row and can be edited from `/admin` without a redeploy (capped at 500 chars each; admin writes also cap notice text at 300 chars).
- Sections come from `group`; order comes from `GROUPS`. A target whose `group` is not listed in `GROUPS` is invalid and is not rendered.
- `TARGETS` is validated on load: supported types only, id format, name/group lengths, max 50 targets, unique ids, http/https URLs without credentials, ports 1–65535, host syntax, and internal/private/loopback/link-local/CGNAT/metadata hosts are refused. Invalid entries are ignored, logged (id/group/message only, no secrets), and shown as a warning on `/` and `/admin`. The active list is also capped at 50 check requests per run: each target costs one, or up to four for HTTP with redirect following enabled. Targets over either limit are skipped. Targets are code-only; there is no UI to add or edit targets.

**Pterodactyl panel stats are not implemented here.** README used to mention `PTERO_URL`/`PTERO_KEY`; `worker.js` does not read either variable. (An experimental version exists on the separate `local-production` branch, not this one.)

<!-- /coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:06ff8d2b01862c655c77ae58d0566cdfc1077215784df35f532c5c39b46c0427 -->

## Deploy your own (from scratch)

Prerequisites: Node 20 or newer, `npx` (comes with Node), and a Cloudflare account. Nothing needs to be built or installed locally.

1. Get the code and (optionally) run the tests:

   ```bash
   git clone <your-fork-url> ssoggy-status
   cd ssoggy-status
   node --version        # must be 20+
   npm test              # pure-logic tests, no Cloudflare account needed
   ```

2. Log in to Cloudflare (or export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in your shell instead — never commit them):

   ```bash
   npx wrangler login
   ```

3. Create the KV namespace and copy the printed `id` into `wrangler.toml`, replacing `<kv-namespace-id>`:

   ```bash
   npx wrangler kv namespace create STATUS
   ```

   ```toml
   [[kv_namespaces]]
   binding = "STATUS"
   id = "<paste-the-id-here>"
   ```

4. Optional: change `name = "status-page"` in `wrangler.toml` and/or uncomment the `[[routes]]` block to put it on your own domain. Without a route the `*.workers.dev` URL works.

5. Replace all example `TARGETS` in `worker.js` with services you own or have permission to monitor. Update `GROUPS` to match. Do this before setting the secret, deploying, or starting local development.

6. Set the admin key (type a long random value when prompted, e.g. from `openssl rand -base64 32`). Never commit it or paste it into chats:

   ```bash
   npx wrangler secret put ADMIN_KEY
   ```

7. Keep the cron and worker budget in sync. `wrangler.toml` ships `crons = ["*/5 * * * *"]` and `lib.js` ships `CRON_SCHEDULE = "*/5 * * * *"`. If you change one, change the other — a test fails when they differ. At every 5 minutes the cron uses 288 KV writes/day (one put per run for all targets).

8. Deploy:

   ```bash
   npx wrangler deploy
   ```

9. Open the deployed URL to check your configured services. The page shows live checks immediately; saved history appears after the first cron run (or log in at `/admin`, click **test** on a target, or `POST /api/check` with the session cookie to force a full run and save state).

10. Local development (optional, after replacing the example targets):

   ```bash
   printf 'ADMIN_KEY=local-dev-key\n' > .dev.vars   # .dev.vars is gitignored
   npx wrangler dev                                  # http://localhost:8787
   ```

   Use `--remote` only if you want local dev to read/write the real KV namespace. `.gitignore` already covers `.dev.vars`, `.wrangler/`, `.env*` and `node_modules/`.

### Auto-deploy workflow

`.github/workflows/deploy.yml` deploys on every push to `main` using `cloudflare/wrangler-action`. It needs GitHub repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; leave them unset (and/or remove the workflow) if you deploy manually. Replace the example `TARGETS` and finish configuration before pushing to `main` with auto-deploy enabled. `.github/workflows/ci.yml` runs `node --check` and `node --test` and needs no secrets.

<!-- /coderabbit-ai-generated:v1 -->

## Routes

| Route | Method | Notes |
|---|---|---|
| `/`, `/index.html` | GET, HEAD | Public page; runs checks in memory if saved state is missing/stale, never writes KV |
| `/api/status` | GET, HEAD | JSON feed (see below); CORS `*`; never writes KV |
| `/api/check` | POST | Cookie-authenticated + same-origin; runs all checks and saves one KV put |
| `/admin` | GET, HEAD | Login form, or copy editor when signed in |
| `/admin` | POST | Login form (`key` in body); sets `__Host-status_admin` cookie |
| `/admin/save` | POST | Cookie + same-origin; writes `copy:v1` + `notice:v1` |
| `/admin/test` | POST | Cookie + same-origin; checks one target by `{id}` and records it |
| `/admin/logout` | POST | Same-origin; clears the cookie |

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b8f0818d7840fe5f3468060639b949a608de0f99ff0f0aa321634a2f1ab692f1 -->

### JSON feed

`GET /api/status` returns:

```json
{
  "updated": 1768478400000,
  "stale": false,
  "summary": {
    "status": "ok",
    "message": "All systems operational",
    "up": 2,
    "total": 2,
    "uptime": 0.9889,
    "avgMs": 147
  },
  "targets": [
    {
      "id": "site",
      "name": "Website",
      "group": "Web",
      "type": "http",
      "url": "https://example.com/",
      "about": "Main site",
      "note": null,
      "status": "up",
      "ms": 112,
      "code": 200,
      "error": null,
      "explanation": "Responding normally (HTTP 200) in 112 ms.",
      "players": null,
      "version": null,
      "lastChecked": 1768478400000,
      "uptime": 1,
      "avgMs": 104.5,
      "history": [{ "t": 1768478400000, "ok": true, "ms": 112 }]
    }
  ]
}
```

`status` is `"up"`, `"down"` or `"unknown"`. `stale` is `true` when the saved state cannot be read, is older than two cron intervals, or is missing and no live result is available. There is no RSS/Atom feed (JSON only).

## KV writes, cron and reliability

- **KV keys:** `state:v3` (history + last result), `copy:v1` (about/note overrides), `notice:v1` (banner), `rl:<ip>` (login throttle, 15 min TTL). `state:v2` is read once for migration only.
- **One put per run:** a scheduled or full run applies all targets to one state object and does a single `state:v3` put. Admin save does 2 puts; `/admin/test` does 1 put; failed logins only persist `rl:<ip>` on the first failure, at the block threshold, and at most once per 60 s per IP.
- **Free KV budget:** about 1,000 writes/day. Every 5 minutes = 288 runs/day = 288 writes/day. Every 2 minutes = 720/day. Every minute = 1,440/day, over budget.
- **Loud budget warning:** the Worker cannot read `wrangler.toml`, so it mirrors the schedule in `CRON_SCHEDULE` (`lib.js`; tested against `wrangler.toml`). If that schedule would need more than 1,000 writes/day (or cannot be parsed), a red warning banner appears on `/` and `/admin`, and a warning is logged at startup. It does not silently drop checks.
- **GETs never write KV.** When saved state is older than two cron intervals (or missing on first deploy), GET handlers run checks in memory and return live results; results are cached per isolate for 60 s so a burst of visitors doesn't multiply outgoing checks.
- **Stale handling:** a failed state read shows **Stale** and may serve the isolate’s last good in-memory snapshot. Without a cached snapshot, the Worker uses in-memory live results while still showing **Stale**. A successful state read shows **Stale** when history is older than two cron intervals, or when history is missing and no live result is available. A failed write leaves the previous snapshot intact; a later successful read may show it without a notice while it is within two cron intervals.
- **Bounded runs:** targets are checked in parallel. Per-target timeouts: HTTP 7 s (across redirects), TCP 5 s, Minecraft 6 s; whole-run cap 9 s. Unfinished targets at the run cap are recorded as `timeout` failures instead of hanging the response.
- `scheduled()` runs `runAll(env)` via `ctx.waitUntil`.

If you want per-minute checks, move state to a Durable Object or lower the number of targets/frequency.

<!-- /coderabbit-ai-generated:v1 -->

## Security notes

What is implemented (see `test/security.test.js` for the executable checks):

- **Admin auth:** `ADMIN_KEY` is posted in a form body (never in a URL/query string). Submitted key and stored key are both SHA-256 hashed and compared in constant time (`crypto.subtle.timingSafeEqual` on Workers; fixed-length XOR fallback in Node where WebCrypto lacks it). There are no `console.log` calls that print secrets or request bodies.
- **Sessions:** login sets `__Host-status_admin` = `<expiry>.<HMAC-SHA256(ADMIN_KEY, "status-session:"+expiry)>` with `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`. Expiry (7 days) is enforced server-side (`verifySession`), so a leaked cookie stops working on its own and rotating `ADMIN_KEY` invalidates all sessions.
- **CSRF:** the session cookie is `SameSite=Strict`, and every mutating POST (`/admin` login, `/admin/logout`, `/admin/save`, `/admin/test`, `/api/check`) also checks `Sec-Fetch-Site` (`same-origin`/`none`) and `Origin` host/protocol when present. No GET route mutates KV or admin copy.
- **Escaping / XSS:** every dynamic value in HTML (target names, URLs, groups, about/note copy, notices, error text, config/budget warnings) goes through `esc()` or `textContent`; the client refresh builds beats from numeric timestamps/latencies only and uses `textContent` for text. The page has no inline `style=` attributes.
- **Headers:** HTML responses carry a nonce-based CSP (`default-src 'none'`, `script-src 'nonce-…'`, `style-src 'nonce-…'`, `connect-src 'self'`, `form-action 'self'`, `base-uri 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, no `unsafe-inline`/`unsafe-eval`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy`, COOP/CORP, HSTS. JSON and plain-text responses carry CSP `frame-ancestors 'none'`/`default-src 'none'`, nosniff, referrer policy and HSTS too. HTML is `Cache-Control: private, max-age=20` (nonces stay per-response); admin and JSON are `no-store`.
- **Error output:** raw exception messages are never shown; `shortErr()` maps failures to `timeout`, `DNS error`, `TLS error`, `connection refused` or `unknown error`. No secret is placed in a URL, query string, error message or log.
- **Brute-force throttling:** 10 failed logins per IP per 15 minutes using `cf-connecting-ip`, combining an in-isolate memory counter with a lazily written KV counter (`rl:<ip>`). Blocked requests get `429` and `Retry-After: 900`. **Limit:** Workers KV is eventually consistent and isolates are independent, so this is best-effort; for stronger protection put Cloudflare Access or a Cloudflare WAF rate-limiting rule in front of `/admin`.
- **Abuse limits on targets:** config validation caps targets at 50, allows only http/https (no credentials), refuses internal/private/loopback/link-local/metadata hosts and ambiguous numeric IPs (including IPv4-mapped IPv6), and checks target hosts again before every HTTP/TCP/Minecraft check. HTTP uses `AbortSignal.timeout` + `redirect: "manual"`; redirect decisions re-validate every hop, block non-http(s), credentials and internal hosts, cap hops at 3, and require explicit opt-in for same-host and cross-host redirects. Minecraft responses are capped at 128 KiB and parsed strictly. **There is no UI for adding targets**, so these checks guard code edits and any future UI.
- **Request body cap:** 20 KB, enforced while streaming even when `Content-Length` is missing. Notice levels are whitelisted; KV copy values must be strings and are length-capped; invalid target/group config is surfaced as a warning.

Known limits (not overclaiming):

- One shared admin key, no user accounts, no 2FA, no audit log.
- KV-based login throttling is best-effort as described above.
- Deployment, real Cloudflare KV/TCP/Minecraft behaviour, and browser/screen-reader behaviour were not verified in this repo's checks; run your own smoke test after deploying.
- The public status page and `/api/status` are intentionally public; don't put secrets in target names, URLs, `about` or `note`.

## Accessibility and presentation

- Status is never color-only: each row shows a text + icon pill (`✓ Up`, `✕ Down`, `– No data`), the banner has text, and heartbeat bars differ by height (tall = up, short = down, shorter = no data) with an `aria-label` summary such as "Last 90 checks: 87 up, 3 down".
- Skip links, `<main>` landmarks, visible `:focus-visible` outlines, native `<details>/<summary>` rows, and `aria-live="polite"` on the banner and admin test result.
- `prefers-color-scheme: dark` is supported alongside a manual light/dark/auto toggle; `prefers-reduced-motion` disables transitions.
- Responsive breakpoints at 640 px (stacked bars, hidden latency column, single-column admin grid, wrapping admin bar) and 380 px (stacked stats).
- Meta tags: viewport, description, color-scheme, theme-color (light/dark), Open Graph title/description/type, Twitter card, and `<link rel="alternate" type="application/json" href="/api/status">`.
- No RSS/Atom feed was added (JSON only, as before).

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:70e234779d63a61f2ef13e7f368c90548e75c72ab08478c1df69124e3035b4b2 -->

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Page shows a **Stale** notice | Saved history is older than two cron intervals, KV state reads are failing, or no saved history or live result is available. Check the Worker logs, the cron trigger in `wrangler.toml`, and the KV binding id. Until then the page runs live in-memory checks when it can. |
| Red **KV write budget warning** on page or `/admin` | `CRON_SCHEDULE` in `lib.js` needs more than 1,000 KV writes/day (or doesn't parse). Keep it at `*/5 * * * *` (288/day) or slower, and match `wrangler.toml`; for per-minute checks use a Durable Object. |
| **Configuration warning** on page / errors on `/admin` | `TARGETS` or `GROUPS` has an invalid or hidden entry (missing group, duplicate id, bad URL/port, internal host, >50 targets, too many checks with redirects enabled, unknown type). Fix the top of `worker.js`; invalid entries are skipped, valid ones still run. |
| `/admin` returns **404** | `ADMIN_KEY` secret is not set for that deployment, or the path/method is wrong. Run `npx wrangler secret put ADMIN_KEY` and redeploy. Locally put `ADMIN_KEY=...` in `.dev.vars` (gitignored). |
| Login says **wrong key** or returns **429 Too many attempts** | Wrong `ADMIN_KEY`, or 10 failures in 15 minutes from that IP. Wait 15 minutes; the KV counter expires, and the in-memory counter resets with the window. Rotating `ADMIN_KEY` also invalidates old cookies. |
| A target is down with **blocked target** | Its URL/host is an internal, loopback, link-local, CGNAT, multicast or metadata address (including IPv4-mapped IPv6). Those are refused on purpose; use a public address or check the service differently. |
| An HTTP target returns 301/302 but is counted as up with that code | Redirects are not followed by default. Set `followRedirects: true` (same-host only, up to 3 hops) and, if needed, `allowCrossHostRedirects: true`. |
| Game server / Minecraft check always fails | `mc.example.com` is a placeholder and won't resolve. Replace it with your real host, confirm the port is reachable from Cloudflare Workers (private networks are not), and check the timeout note in the expanded row. |
| `npx wrangler deploy` complains about the KV namespace | The `id` in `wrangler.toml` is still `<kv-namespace-id>`. Create the namespace and paste its id. |
| `deploy.yml` fails on push to `main` | Its `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` repository secrets are unset. Set them, or deploy manually and remove/disable the workflow. CI (`ci.yml`) needs no secrets. |
| `npm test` fails immediately | Node is older than 20. Check `node --version` and upgrade. |
| Admin cookie stopped working after 7 days | Sessions expire server-side by design. Sign in again. |

## Owner checklist before going live

- [ ] Replace all example `TARGETS` with services you own or have permission to monitor, and update `GROUPS`.
- [ ] Create the KV namespace and paste its id into `wrangler.toml`. Check that the cron settings match.
- [ ] Set a strong `ADMIN_KEY` with `wrangler secret put ADMIN_KEY`.
- [ ] Deploy to your own Cloudflare account (this branch was never deployed by the agent).
- [ ] Verify real HTTP, TCP and Minecraft checks (and the cron trigger) against your services from the deployed Worker; they are untested on device here.
- [ ] Confirm the cron interval and the KV write budget shown on `/admin`.
- [ ] Rotate `ADMIN_KEY` if it was ever exposed, pasted anywhere, or committed (this also signs out all existing sessions).
- [ ] Decide whether `.github/workflows/deploy.yml` should stay (auto-deploy on `main`) or be removed in favour of manual deploys.

## AI assistance (honest note)

This polish branch was written with AI assistance: OpenCode running DeepSeek V4.1 Flash added the `LICENSE`, performed the security review and fixes, extracted pure helpers/rendering into `lib.js`, implemented the TCP check, reliability changes, the `node:test` suite and CI workflow, accessibility/meta/JSON-summary polish, the screenshot script and these docs. The repository owner chose the license (MIT © 2026 SSoggyTacoMan) and scope (implement TCP; drop Pterodactyl claims) and must review the diff before deploying.

What was actually checked here: `node --check worker.js` and `node --check lib.js`, `npm test` (unit tests over pure logic, fixtures and renderers), local Node smoke tests of the Worker `fetch`/`scheduled` paths using an in-memory KV and stubs for network/sockets, and a headless-Chrome screenshot of the fake-data page. What was **not** checked: deployment to Cloudflare, real KV consistency/limits, real HTTP/TCP/Minecraft checks from Workers, the GitHub Actions workflow running on GitHub, and screen-reader/browser testing on real devices. Treat the security hardening as improvements, not a guarantee — review it yourself and add Cloudflare Access/WAF if `/admin` needs stronger protection.

<!-- /coderabbit-ai-generated:v1 -->

## License

MIT © 2026 SSoggyTacoMan. See [LICENSE](LICENSE).
