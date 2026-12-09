# gifs.jaidn.uk

Private GIF host with a Material 3 admin panel.

- `/admin` — upload panel (HTTP Basic auth, fixed credentials). Drag & drop, click, or paste images. PNG/JPG/WebP/AVIF are converted to `.gif` (animated WebP stays animated).
- `/g/<id>.gif` — public direct links, embeddable in Discord etc.
- Per-GIF stats: total loads, loads by source (Discord, Slack, Telegram, Twitter/X, … detected by user agent, otherwise the Referer hostname), and the last 50 loads.

## Run

```sh
npm install
cp .env.example .env   # then edit it
npm start
```

Settings go in `.env` in the project root (next to `server.js`). It is git-ignored. Real environment variables also work.

| Env var | Default |
|---|---|
| `ADMIN_USER` | `admin` |
| `ADMIN_PASS` | `changeme` (change it!) |
| `PORT` | `3000` |
| `PUBLIC_URL` | `https://gifs.jaidn.uk` |

Data (GIFs + `db.json`) lives in `./data/` — back it up / mount it as a volume. Put it behind a reverse proxy with HTTPS (Caddy, nginx, Cloudflare Tunnel).

Note: Discord caches images through its media proxy, so stats count proxy fetches, not every individual viewer.

## Security

- **Login:** a fixed username and password from `.env`. The server refuses to start without them, or if the password is under 12 characters or `changeme`. Sessions last 30 days in a signed, `HttpOnly`, `SameSite=Lax` cookie, which is `__Host-` prefixed and `Secure` over HTTPS. Changing `ADMIN_PASS` signs out every device.
- **Brute force:** 8 wrong guesses lock that IP out for 15 minutes; 30 wrong guesses from everyone combined lock all logins for 15 minutes. Every wrong guess also takes 0.75 s.
- **CSRF:** every request that changes something must come from this site's own origin.
- **XSS:** a strict Content Security Policy (`script-src 'self'`, with no inline scripts and no CDNs) on top of escaping all output. The Material components are bundled locally (`npm run build` rebuilds `static/m3.js`).
- **Uploads:** each file's real format is checked by decoding it, regardless of the type the browser claims. Limits: 25 MB per file, 20 per batch, 40 MP, 1000 frames. Uploads are converted one at a time.
- **Serving:** GIFs are always served as `image/gif` with `nosniff` and a sandbox CSP. IDs are random 64-bit, and file paths are never built from user input.
- **Stats:** each GIF tracks at most 200 sources (anything beyond goes into "Other"), so forged Referers can't bloat the database.
- **Proxy:** `X-Forwarded-For` is only trusted from loopback/private addresses (`TRUST_PROXY`). If your reverse proxy reaches the app from a public IP, set `TRUST_PROXY` to that IP. Don't expose the app port directly to the internet; only the proxy should reach it.
- **Data:** `data/session.key` signs the login cookies. Keep `data/` private, and delete the key to sign everyone out.

## Analytics

`/admin/analytics.html` (the **Analytics** item in the nav rail) shows loads, unique visitors and data served per day (UTC), the last 48 hours by hour, a weekday × hour heatmap, where loads come from, and the top GIFs. Hourly data is kept 90 days, daily data about 13 months.

Unique visitors are counted with a salted hash of IP + user agent that exists in memory only. The salt changes every UTC day and is never written to disk, so `db.json` holds counts and nothing that identifies anyone.

## Performance

GIFs, pages and the M3 bundle are served from memory with ETags. Pages and scripts are Brotli/gzip-compressed once at startup, so startup takes a few seconds. `GIF_CACHE_MB` (default 256) caps the memory used for cached GIFs. Changes to `public/`, `static/`, `home.html` or `login.html` need a restart.
