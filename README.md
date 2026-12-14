# status page

My status page, running on a Cloudflare Worker. One file, no build step, no database — history sits in Workers KV.

It checks HTTP endpoints and game servers, keeps the last 90 samples per target, and renders a page with uptime and a heartbeat bar per service. There is a small editor at `/admin` for the description text.

## Setup

```bash
wrangler kv namespace create STATUS   # put the id in wrangler.toml
wrangler secret put ADMIN_KEY         # any long random string
wrangler deploy
```

Uncomment the routes block in `wrangler.toml` to put it on your own domain, otherwise the workers.dev URL is fine.

## What it checks

`TARGETS` at the top of `worker.js`:

```js
{ id: "site", name: "Website", group: "Web", type: "http", url: "https://example.com/" }
{ id: "game", name: "Game",    group: "Game", type: "tcp",  host: "mc.example.com", port: 25565 }
```

- `okUpTo` is the highest status you count as healthy. Use 499 for anything behind a login.
- `type: "tcp"` is a plain port check. `type: "mc"` also reads the Minecraft handshake for player count and version.
- `about` and `note` show up in the expanded row and can be edited from `/admin` without a redeploy.

Sections come from `group`; order comes from `GROUPS`.

## Game panel

If you run Pterodactyl or a fork, set `PTERO_URL` and `PTERO_KEY` and the game section picks up RAM, CPU, disk and running state per server.

```bash
wrangler secret put PTERO_KEY   # client key, not an application key
```

## The one gotcha

Workers KV free tier allows 1,000 writes a day. One write per run means a 1-minute cron burns 1,440 and starts failing halfway through the day. Keep the cron at 5 minutes, or move state to a Durable Object if you want per-minute checks.

## Routes

| | |
|---|---|
| `/` | page |
| `/api/status` | json |
| `/admin` | editor |
| `POST /admin/save` | write overrides |

## License

MIT © 2026 SSoggyTacoMan. See [LICENSE](LICENSE).
