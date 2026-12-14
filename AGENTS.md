# AGENTS.md

Self-hosted status page on one Cloudflare Worker. Public template with example.com targets. `worker.js` holds config, routes, network checks, KV I/O and auth; `lib.js` holds pure helpers and HTML/CSS renderers (imported by `worker.js` and unit-tested in Node). No build step and no dependencies; `package.json` exists only for `type: module` and scripts.

## Commands

- Syntax: `node --check worker.js && node --check lib.js` (or `npm run check`).
- Tests: `npm test` (`node --test`, Node 20+ required). Pure logic only — no Cloudflare account or secrets.
- Dev: `npx wrangler dev` → http://localhost:8787; add `--remote` to use the real KV namespace. `/admin` needs `ADMIN_KEY` in `.dev.vars` locally (`.dev.vars` and `.wrangler/` are gitignored).
- First-time setup: `npx wrangler kv namespace create STATUS`, put the id in `wrangler.toml` (replace `<kv-namespace-id>`), then `npx wrangler secret put ADMIN_KEY`.
- Deploy: `npx wrangler deploy` with wrangler auth / `CLOUDFLARE_ACCOUNT_ID`. Pushing to `main` also deploys via `.github/workflows/deploy.yml` (no staging); it needs repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, which are unset, so its deploy job fails. CI is `.github/workflows/ci.yml` (syntax + tests, no secrets).
- One-target check: the **test** button in `/admin` (`POST /admin/test` with JSON `{id}`). `POST /api/check` with the session cookie forces and persists a full run.
- Screenshot: `node scripts/screenshot.mjs > status.html` then headless Chrome (command in the script header) → `docs/screenshot.png`; uses fake `example.com` targets.

## Architecture

- Top of `worker.js`: `TARGETS` (http / tcp / mc), `GROUPS`. Both are validated by `validateConfig()` in `lib.js`; invalid entries are skipped, logged without secrets and surfaced as warnings on `/` and `/admin`. Default groups are `["Web", "Game"]`.
- `fetch()` routes `/`, `/index.html`, `/api/status`, `/api/check`, `/admin`, `/admin/save`, `/admin/test`, `/admin/logout`. `scheduled()` calls `runAll(env)`. GET handlers never write KV: if saved state is old/missing they run checks in memory (`persist: false`) cached per isolate for 60 s; normal freshness comes from the cron.
- KV binding `STATUS`: `state:v3` (history + last result; one put per run for all targets), `copy:v1`, `notice:v1`, `rl:<ip>` (login throttle, TTL 900 s). `readState()` falls back/migrates `state:v2`; bump `KV_KEY` if the stored shape changes. `state.updated` is an epoch number.
- Cron schedule is duplicated: `crons` in `wrangler.toml` and `CRON_SCHEDULE` in `lib.js`. A test asserts they match and that `kvWriteBudget(CRON_SCHEDULE)` fits under 1,000 writes/day (every 5 min = 288/day; every 1 min = 1,440/day and triggers a loud warning on `/` and `/admin`). Keep them in sync when changing the interval.
- Reliability: checks run in parallel with per-target timeouts (HTTP 7 s via `AbortSignal.timeout` + manual redirects, TCP 5 s, MC 6 s) and a 9 s global run cap; KV read errors serve the isolate's last-good state marked **Stale**; KV write errors don't throw and log a generic warning; `/api/status` exposes `stale` and a `summary` block.
- Admin auth: `ADMIN_KEY` posted in the form body, SHA-256 hashed on both sides and compared with `crypto.subtle.timingSafeEqual` (XOR fallback in Node). Session cookie `__Host-status_admin` is `<exp>.<HMAC-SHA256>` with server-side 7-day expiry (`signSession`/`verifySession`). All mutating POSTs (login, logout, save, test, `/api/check`) require `sameSite()` (Sec-Fetch-Site + Origin), and the cookie is SameSite=Strict. Login throttle: 10 failures / 15 min / IP, in-memory + lazily persisted `rl:<ip>` (best-effort; KV is eventually consistent).
- Headers: nonce-based CSP with no `unsafe-inline` (every inline `<script>`/`<style>` needs the nonce), plus nosniff / referrer-policy / X-Frame-Options / frame-ancestors on HTML, JSON and text responses. Public HTML is `private, max-age=20` so per-request nonces stay valid; admin and JSON are `no-store`. No inline `style=` attributes.
- Escaping: all dynamic HTML goes through `esc()` or `textContent`; raw errors are mapped to fixed strings by `shortErr()` and never echoed. Copy/notice values read from KV are type-checked and length-capped; notice levels are whitelisted.
- Client refresh: the page embeds a second copy of rendering helpers (`beats`, `why`, `STATE_UI`, `refresh`, 30 s poll) inside the template literal in `renderPage()`. Server-side helper edits do not change live refreshes — change both copies, including status pill text/icons and the beats `aria-label`. CSS/markup are template literals in `lib.js`.
- Accessibility: status is shown as text+icon pills (`✓ Up`, `✕ Down`, `– No data`), heartbeat bars differ by height (up tall, down short), skip links/main landmarks, focus-visible outlines, `prefers-color-scheme` + manual theme toggle, `prefers-reduced-motion`, responsive at 640 px and 380 px.

## Invariants / gotchas

- Do not add GET routes that mutate KV.
- Keep redirects manual by default (`followRedirects` opt-in for same-host, `allowCrossHostRedirects` for cross-host, internal hosts always blocked).
- `readBodyCapped()` (20 KB, streaming) must guard every POST body; keep it streaming rather than reading the full body first.
- `crypto.subtle.timingSafeEqual` exists on Workers but not in Node's WebCrypto; tests exercise the fallback.
- `wrangler.toml` still ships `name = "status-page"`, `workers_dev = true`, and a placeholder `<kv-namespace-id>`; replace them for a real deployment.
- This repo is public: never commit real hostnames/IPs, `.dev.vars`, or keys. Do not use `example.com` targets as real checks.
- No Pterodactyl / `PTERO_*` code exists on this branch (only `local-production`), and no RSS/Atom feed.
- README's AI-assistance section and owner checklist must stay honest; update them if you change what is tested.
