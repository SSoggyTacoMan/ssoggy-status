# AGENTS.md

Self-hosted status page: one Cloudflare Worker file (`worker.js`) with KV-backed history, a `/api/status` JSON feed, and an `/admin` copy editor. Public template with example.com targets. No package.json, dependencies, build step, or tests.

## Commands

- Verify syntax: `node --check worker.js` (the only automated check).
- First-time setup: `npx wrangler kv namespace create STATUS`, put the id in `wrangler.toml`, then `npx wrangler secret put ADMIN_KEY`.
- Dev: `npx wrangler dev` → http://localhost:8787; add `--remote` to use the real KV namespace. `/admin` needs `ADMIN_KEY` in `.dev.vars` locally. There is **no `.gitignore`**, so add one before creating `.dev.vars` or `.wrangler/`.
- Deploy: `npx wrangler deploy` with `CLOUDFLARE_ACCOUNT_ID` and wrangler auth. Pushing to `main` also deploys via `.github/workflows/deploy.yml` (no staging); the workflow needs repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, which are currently unset, so its deploy job fails.
- One-target check: the test button in `/admin` (`POST /admin/test` with JSON `{id}`). `POST /api/check` with the session cookie forces a full run.

## Architecture

- Top-of-file constants drive everything: `TARGETS` (checks, page, API, editor), `GROUPS` (rendered sections and their order), `HISTORY = 90`, KV keys.
- `fetch()` routes `/`, `/api/status`, `/admin*`, `/api/check`; `scheduled()` calls `runAll`. The page and `/api/status` also run checks inline when KV state is older than 180 s.
- KV binding `STATUS`: `state:v3` (history + last result), `copy:v1`, `notice:v1`, `rl:<ip>` (login throttle). `readState()` migrates `state:v2` once; bump `KV_KEY` if the stored shape changes.
- Admin auth: `ADMIN_KEY` secret, exchanged for a sha256 session cookie. CSP is nonce-based and copy is escaped with `esc()`.
- The page embeds a **second** copy of the rendering logic in its client `<script>` (`MS`, `T`, `why`, `beats`, `refresh`, 30 s poll). Server-side helper edits do not affect live refreshes — change both copies. CSS/markup are template literals in the same file.

## Current inconsistencies (don't trust the README blindly)

- Default `site`/`app` targets use group `"Web"`, but `GROUPS` omits `"Web"`, so they are checked yet never rendered. Add `"Web"` to `GROUPS` (or render `SECTION_ORDER`, which is currently dead code).
- README and the example advertise `type: "tcp"`, but `runOne` only special-cases `"mc"`; everything else goes through `checkHttp` and needs `url`. The example game target is therefore always down. Use `type: "mc"` or implement TCP.
- README's Pterodactyl / `PTERO_*` section has no corresponding code in `worker.js`.
- Cron is `*/5 * * * *` in `wrangler.toml`, while the header comment and page footer still say 2 minutes. Keep 5 minutes for the free KV daily-write cap.
- `wrangler.toml` ships `name = "status-page"`, `workers_dev = true`, a placeholder `<kv-namespace-id>`, and a commented route block. Replace these for a real deployment.

## Rendering / security constraints

- The public page is `private, max-age=20` so per-request CSP nonces stay valid; do not switch to shared caching. Every inline `<script>`/`<style>` needs the nonce.
- Admin saves cap `about`/`note` at 500 chars, notice text at 300, and POST bodies at 20 KB.
- This repo is public: never commit real hostnames/IPs, `.dev.vars`, or keys.
