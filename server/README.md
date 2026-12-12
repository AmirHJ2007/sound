# Loyalty server

Verifies loyalty payload v1 codes (see `../PROTOCOL.md` section 8) and records stamps.  Node ≥ 24, no build
step and no native modules: TypeScript runs directly, SQLite is `node:sqlite`.

```sh
cd server && npm install          # TypeScript + @types/node, only for `npm run typecheck`
npm run admin -- create --name "Café Example"     # prints CAFE_ID and KEY for loyalty_tx.ino (shown once)
npm start                         # http://127.0.0.1:8787, serves ../index.html at /
```

| Variable | Default | |
|---|---|---|
| `LOYALTY_DB` | `~/.cafe-loyalty/loyalty.db` | holds the keys; must be outside the repo (enforced), file mode 0600 |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | put HTTPS (a reverse proxy) in front: phones only allow the microphone on HTTPS |
| `STAMP_INTERVAL_SEC` | `3600` | min time between stamps per user per café (0 = off) |
| `INVALID_MAX`, `INVALID_WINDOW_SEC` | `10`, `900` | failed attempts per user and per IP |
| `NEW_USER_MAX`, `NEW_USER_WINDOW_SEC` | `30`, `3600` | new anonymous users per IP |
| `TRUST_PROXY` | off | `1` = client IP from `X-Forwarded-For` (only behind your own proxy) |
| `CORS_ORIGINS` | none | comma-separated origins, only if the page is hosted elsewhere (then set `API_BASE` in `index.html`) |
| `PAGE_FILE` | `../index.html` | page served at `/`; empty = API only |

Admin commands (`npm run admin -- …`): `create --name N [--id ID]`, `resync --cafe ID [--counter N]`,
`rotate-key --cafe ID`, `list`.

Tests: `npm test` (unit + concurrency, under a second), `npm run test:e2e` (headless Chrome with an `encode.py` WAV as
the microphone, about 15 s; set `CHROME=` if Chrome is not in the usual place, and `E2E_SCREENSHOT_DIR=` to keep
screenshots), `npm run typecheck`.
