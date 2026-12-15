// Renders the status page with FAKE example targets and made-up history so the
// README screenshot can be regenerated without deploying anything.
//
//   node scripts/screenshot.mjs > status.html
//   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//     --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
//     --window-size=900,720 --screenshot=docs/screenshot.png file://$PWD/status.html
//
// Every host below is an example.com placeholder and every sample is synthetic.
import { renderPage } from "../lib.js";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const STEP = 5 * 60 * 1000;

const targets = [
  {
    id: "site",
    name: "Website",
    group: "Web",
    type: "http",
    url: "https://example.com/",
    about: "Main site",
  },
  {
    id: "app",
    name: "App",
    group: "Web",
    type: "http",
    url: "https://app.example.com/",
    okUpTo: 499,
    about: "Returns 401 when healthy — auth wall",
  },
  {
    id: "game",
    name: "Game server",
    group: "Game",
    type: "tcp",
    host: "mc.example.com",
    port: 25565,
    about: "TCP reachability check",
  },
];

function makeEntry({ okAt, msAt, last }) {
  const history = [];
  let up = 0;
  for (let i = 0; i < 90; i++) {
    const t = NOW - (89 - i) * STEP;
    const ok = okAt(i);
    const ms = msAt(i);
    if (ok) up++;
    history.push({ t, ok, ms });
  }
  return { history, total: 90, up, last };
}

const state = {
  updated: NOW,
  site: makeEntry({
    okAt: () => true,
    msAt: (i) => 85 + ((i * 7) % 40),
    last: { id: "site", t: NOW, ok: true, ms: 112, code: 200, note: null },
  }),
  app: makeEntry({
    okAt: () => true,
    msAt: (i) => 240 + ((i * 13) % 120),
    last: { id: "app", t: NOW, ok: true, ms: 287, code: 401, note: null },
  }),
  game: makeEntry({
    okAt: (i) => i < 56 || i > 58,
    msAt: (i) => 30 + ((i * 3) % 20),
    last: { id: "game", t: NOW, ok: true, ms: 41, code: null, note: null },
  }),
};

const html = renderPage({
  state,
  live: null,
  copy: {},
  notice: { level: "info", text: "Demo screenshot — all targets, history and times are fake example data." },
  nonce: "screenshot",
  targets,
  groups: ["Web", "Game"],
  updatedAt: NOW,
  stale: false,
  now: NOW + 45_000,
});

process.stdout.write(html);
