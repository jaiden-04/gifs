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
