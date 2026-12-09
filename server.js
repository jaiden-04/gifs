'use strict';
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
// libvips keeps a cache of decoded images/operations (~50 MB by default) that shows up as slowly
// growing RSS. Uploads are one-offs, so caching buys nothing here. One thread also limits native fragmentation.
sharp.cache(false);
sharp.concurrency(1);
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ================= config =================
// Load .env from next to this file, however the server was started (npm start, node server.js,
// a Docker CMD, a hosting panel...). Variables already set in the real environment win.
const ENV_FILE = path.join(__dirname, '.env');
let envLoaded = false;
try { process.loadEnvFile(ENV_FILE); envLoaded = true; } catch {}
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_USER = process.env.ADMIN_USER || '';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://gifs.jaidn.uk').replace(/\/$/, '');
const PUBLIC_HOST = new URL(PUBLIC_URL).hostname;
const PUBLIC_HTTPS = PUBLIC_URL.startsWith('https:');
const PUBLIC_ORIGIN = new URL(PUBLIC_URL).origin;
// Which proxies may set X-Forwarded-For. Default: only local/private-network proxies
// (Caddy/nginx on the same box or Docker network, cloudflared). Never "true": that lets
// anyone forge their IP and dodge the login lockout.
// ---- Cloudflare (optional) ----
// Published at https://www.cloudflare.com/ips/ : the only addresses allowed to tell us the visitor's IP
// when Cloudflare connects straight to this server (proxied DNS record, no tunnel).
const CF_IPS = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15',
  '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '2400:cb00::/32', '2606:4700::/32',
  '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];
const CF_ENABLED = /^(1|true|yes)$/i.test(process.env.CLOUDFLARE || '');
const CF_ZONE_ID = process.env.CF_ZONE_ID || '';
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
// How long Cloudflare's edge keeps a GIF. Browsers/Discord still get max-age=300.
const CF_EDGE_TTL = Math.min(Math.max(Number(process.env.CF_EDGE_TTL) || 86400, 60), 31536000);
const TRUST_PROXY = process.env.TRUST_PROXY || ['loopback', 'linklocal', 'uniquelocal', ...(CF_ENABLED ? CF_IPS : [])].join(', ');

{
  const problem =
    !ADMIN_USER ? 'ADMIN_USER is not set' :
    !ADMIN_PASS ? 'ADMIN_PASS is not set' :
    ADMIN_PASS === 'changeme' ? 'ADMIN_PASS is still "changeme"' :
    ADMIN_PASS.length < 12 ? `ADMIN_PASS is only ${ADMIN_PASS.length} characters as read (needs 12+). ` +
      'If it contains #, wrap it in single quotes in .env, since # starts a comment' : '';
  const cfProblem =
    (CF_ZONE_ID || CF_API_TOKEN) && !CF_ENABLED ? 'CF_ZONE_ID/CF_API_TOKEN are set but CLOUDFLARE is not "true"' :
    CF_ENABLED && !/^[a-f0-9]{32}$/.test(CF_ZONE_ID) ? 'CLOUDFLARE=true needs CF_ZONE_ID (32 hex characters, from the zone Overview page)' :
    CF_ENABLED && !/^[\w-]{30,}$/.test(CF_API_TOKEN) ? 'CLOUDFLARE=true needs CF_API_TOKEN (an API token with Zone > Cache Purge)' : '';
  if (problem || cfProblem) {

    console.error(`Refusing to start: ${problem || cfProblem}.`);
    console.error(envLoaded ? `(read ${ENV_FILE})` : `(no .env found at ${ENV_FILE}, and not set in the environment either)`);
    process.exit(1);
  }
}

const DATA_DIR = path.join(__dirname, 'data');
const GIF_DIR = path.join(DATA_DIR, 'gifs');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const KEY_FILE = path.join(DATA_DIR, 'session.key');
fs.mkdirSync(GIF_DIR, { recursive: true });

const ID_RE = /^[a-f0-9]{16}$|^[a-f0-9]{10}$/; // new ids are 16 hex; 10 hex kept for existing uploads

// ================= storage =================
// Null-prototype map: keys like "__proto__" / "constructor" can never resolve to anything.
let db = { gifs: Object.create(null), stats: { hours: Object.create(null), days: Object.create(null) } };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/, HOUR_RE = /^\d{6,7}$/;
const nullMap = (o, keyRe) => { const m = Object.create(null); for (const [k, v] of Object.entries(o || {})) if (!keyRe || keyRe.test(k)) m[k] = v; return m; };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw.gifs || {})) if (ID_RE.test(k)) db.gifs[k] = v;
  db.stats.hours = nullMap(raw.stats?.hours, HOUR_RE);
  for (const [k, v] of Object.entries(raw.stats?.days || {})) if (DAY_RE.test(k))
    db.stats.days[k] = { n: v.n || 0, bytes: v.bytes || 0, u: v.u || 0, src: nullMap(v.src), gifs: nullMap(v.gifs, ID_RE) };
} catch {}
const getGif = id => (typeof id === 'string' && ID_RE.test(id) && Object.hasOwn(db.gifs, id)) ? db.gifs[id] : null;

// Throttled, not debounced: under steady traffic a debounce that restarts on every hit would never write.
let saveTimer = null, writing = false;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(flush, 2000);
}
function flush() {
  saveTimer = null;
  if (writing) return save(); // one write in flight at a time, so renames can't land out of order
  writing = true;
  // atomic write: a crash mid-write can't corrupt db.json
  const tmp = DB_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(db), { mode: 0o600 }, err => {
    if (err) { writing = false; return console.error('save failed', err.code); }
    fs.rename(tmp, DB_FILE, () => { writing = false; });
  });
}
function flushSync() {
  clearTimeout(saveTimer); saveTimer = null;
  try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db), { mode: 0o600 }); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } catch {}
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushSync(); process.exit(0); });

// ================= auth =================
// Random server secret (not derived from the password, so a leaked cookie can't be used to crack it).
let SECRET;
try { SECRET = fs.readFileSync(KEY_FILE); if (SECRET.length < 32) throw 0; }
catch { SECRET = crypto.randomBytes(32); fs.writeFileSync(KEY_FILE, SECRET, { mode: 0o600 }); }
// Binding the password's hash into each token means changing ADMIN_PASS logs every device out.
const PASS_TAG = crypto.createHmac('sha256', SECRET).update(ADMIN_USER + '\0' + ADMIN_PASS).digest('base64url').slice(0, 16);
const SESSION_MS = 30 * 864e5;
// "__Host-" cookies are locked to this exact host, HTTPS only, path "/" (can't be set by a sibling subdomain).
const COOKIE_SECURE = '__Host-gifs_session', COOKIE_PLAIN = 'gifs_session';

const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
// constant-time compare of arbitrary-length strings (hash first so length doesn't leak)
const safeEq = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest());

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function loggedIn(req) {
  const parts = (isSecure(req) ? readCookie(req, COOKIE_SECURE) : readCookie(req, COOKIE_PLAIN)).split('.');
  if (parts.length !== 3) return false;
  const [exp, tag, sig] = parts;
  return /^\d{13}$/.test(exp) && Number(exp) > Date.now() && tag === PASS_TAG && safeEq(sig, hmac(`${exp}.${tag}`));
}
// HTTPS whenever the request is, or it's for the real public hostname (which is only served over HTTPS).
const isSecure = req => req.secure || (PUBLIC_HTTPS && req.hostname === PUBLIC_HOST);
const cookieName = req => isSecure(req) ? COOKIE_SECURE : COOKIE_PLAIN;
const cookieOpts = req => ({ httpOnly: true, sameSite: 'lax', secure: isSecure(req), path: '/' });
function auth(req, res, next) {
  if (loggedIn(req)) return next();
  res.set('Cache-Control', 'no-store');
  if (req.originalUrl.startsWith('/api/')) return res.status(401).json({ error: 'login required' });
  res.redirect('/login');
}

// CSRF: every state-changing request must come from our own origin.
// (SameSite=Lax already blocks other sites, but not sibling subdomains of jaidn.uk.)
function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // 1) Modern browsers say outright where a request came from; pages can't forge this header.
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' ? next() : res.status(403).type('text/plain').send('Cross-origin request blocked');
  // 2) Older browsers: fall back to Origin, then Referer ("null" or missing = reject).
  let u = null;
  for (const h of [req.headers.origin, req.headers.referer]) {
    if (h && h !== 'null') { try { u = new URL(h); break; } catch {} }
  }
  if (u && (u.host === req.headers.host || u.origin === PUBLIC_ORIGIN)) return next();
  res.status(403).type('text/plain').send('Cross-origin request blocked');
}

// Brute-force brake: per IP, plus a global ceiling so a botnet rotating IPs still crawls.
const fails = new Map();
let globalFails = { n: 0, t: Date.now() };
const LOCK_AFTER = 8, LOCK_MS = 15 * 60e3, GLOBAL_MAX = 30; // 30 wrong guesses per 15 min from everyone combined
function loginBlocked(ip) {
  const now = Date.now();
  if (now - globalFails.t > LOCK_MS) globalFails = { n: 0, t: now };
  const f = fails.get(ip);
  if (f && now - f.t > LOCK_MS) fails.delete(ip);
  return (fails.get(ip)?.n || 0) >= LOCK_AFTER || globalFails.n >= GLOBAL_MAX;
}
// Sweep expired entries: otherwise an IP that never comes back stays in the map forever.
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of fails) if (now - f.t > LOCK_MS) fails.delete(ip);
}, LOCK_MS).unref();
function recordFail(ip) {
  if (fails.size > 10000) fails.clear(); // hard cap under a flood
  const f = fails.get(ip) || { n: 0, t: 0 };
  fails.set(ip, { n: f.n + 1, t: Date.now() });
  globalFails.n++;
}

// ================= stats =================
const BOTS = [
  ['Discord', /discordbot/i], ['Slack', /slackbot/i], ['Telegram', /telegrambot/i],
  ['Twitter/X', /twitterbot/i], ['Facebook', /facebookexternalhit|facebot/i],
  ['WhatsApp', /whatsapp/i], ['Reddit', /redditbot/i], ['Skype/Teams', /skypeuripreview|teams/i],
  ['Google', /googlebot|google-proxy|googleimageproxy/i], ['Bing', /bingbot|bingpreview/i],
  ['Steam', /steam/i],
];
function sourceOf(req) {
  const ua = (req.headers['user-agent'] || '').slice(0, 512);
  for (const [name, re] of BOTS) if (re.test(ua)) return name;
  const ref = req.headers.referer;
  if (ref) { try { const h = new URL(ref).hostname; if (h) return h.slice(0, 100); } catch {} }
  return 'Direct / unknown';
}
const MAX_SOURCES = 200; // stops forged Referers from bloating db.json
const bump = (m, k, by = 1) => { m[k] = (m[k] || 0) + by; };
function bumpCapped(m, k, cap) {
  if (k in m || Object.keys(m).length < cap) bump(m, k); else bump(m, 'Other');
}

// Time series for the analytics page. Hours are kept 90 days, days ~13 months.
const HOUR_MS = 36e5, KEEP_HOURS = 90 * 24, KEEP_DAYS = 400;
const dayKey = t => new Date(t).toISOString().slice(0, 10); // UTC
// Unique visitors: a salted hash of IP+UA, held in memory for the current UTC day only.
// The salt rotates daily and is never stored, so nothing written to disk identifies anyone.
let uniq = { day: '', salt: null, seen: new Set() };
function recordHit(g, src, req, bytes) {
  const now = Date.now(), day = dayKey(now), st = db.stats;
  if (uniq.day !== day) { uniq = { day, salt: crypto.randomBytes(16), seen: new Set() }; pruneStats(now); }
  const d = st.days[day] || (st.days[day] = { n: 0, bytes: 0, u: 0, src: Object.create(null), gifs: Object.create(null) });
  d.n++; d.bytes += bytes;
  bumpCapped(d.src, src, MAX_SOURCES);
  bump(d.gifs, g.id);
  if (uniq.seen.size < 200_000) {
    const h = crypto.createHash('sha256').update(uniq.salt).update(req.ip || '').update('\0')
      .update(req.headers['user-agent'] || '').digest('base64url').slice(0, 16);
    if (!uniq.seen.has(h)) { uniq.seen.add(h); d.u = uniq.seen.size; }
  }
  bump(st.hours, String(Math.floor(now / HOUR_MS)));
}
function pruneStats(now) {
  const minHour = Math.floor(now / HOUR_MS) - KEEP_HOURS, minDay = dayKey(now - KEEP_DAYS * 864e5);
  for (const k in db.stats.hours) if (Number(k) < minHour) delete db.stats.hours[k];
  for (const k in db.stats.days) if (k < minDay) delete db.stats.days[k];
}

// ================= app =================
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);

// security headers on everything
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",                       // no inline scripts, no CDNs
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      `img-src 'self' data: ${PUBLIC_ORIGIN}`,
      "connect-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  });
  if (isSecure(req)) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use(sameOrigin);

// ---- in-memory assets: read once, precompressed, served with ETags (no disk I/O per request) ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function loadAsset(file) {
  const raw = fs.readFileSync(file);
  return {
    type: TYPES[path.extname(file)] || 'application/octet-stream', raw,
    br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    gz: zlib.gzipSync(raw, { level: 9 }),
    etag: '"' + crypto.createHash('sha256').update(raw).digest('base64url').slice(0, 22) + '"',
  };
}
function sendAsset(req, res, a, cacheControl) {
  res.set({ 'Content-Type': a.type, 'Cache-Control': cacheControl, ETag: a.etag, Vary: 'Accept-Encoding' });
  if (req.headers['if-none-match'] === a.etag) return res.status(304).end();
  const ae = req.headers['accept-encoding'] || '';
  const [body, enc] = /\bbr\b/.test(ae) ? [a.br, 'br'] : /\bgzip\b/.test(ae) ? [a.gz, 'gzip'] : [a.raw, null];
  if (enc) res.set('Content-Encoding', enc);
  res.set('Content-Length', body.length);
  res.status(200).end(req.method === 'HEAD' ? undefined : body);
}
const assetDir = dir => Object.fromEntries(fs.readdirSync(dir).filter(f => /^[\w.-]+\.(js|html|css)$/.test(f))
  .map(f => [f, loadAsset(path.join(dir, f))]));
const STATIC = assetDir(path.join(__dirname, 'static'));
const ADMIN = assetDir(path.join(__dirname, 'public'));
const HOME = loadAsset(path.join(__dirname, 'home.html'));
const LOGIN = loadAsset(path.join(__dirname, 'login.html'));

// GIF bytes cache: LRU by insertion order, bounded by total size.
const GIF_CACHE_MAX = (Number(process.env.GIF_CACHE_MB) || 256) * 1048576;
const gifCache = new Map(); let gifCacheBytes = 0;
async function gifBytes(id) {
  let e = gifCache.get(id);
  if (e) { gifCache.delete(id); gifCache.set(id, e); return e; } // mark most recently used
  const buf = await fs.promises.readFile(path.join(GIF_DIR, id + '.gif'));
  e = { buf, etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url') + '"' };
  if (buf.length <= GIF_CACHE_MAX / 4) {
    gifCache.set(id, e); gifCacheBytes += buf.length;
    for (const [k, v] of gifCache) { if (gifCacheBytes <= GIF_CACHE_MAX) break; gifCache.delete(k); gifCacheBytes -= v.buf.length; }
  }
  return e;
}
function uncacheGif(id) { const e = gifCache.get(id); if (e) { gifCache.delete(id); gifCacheBytes -= e.buf.length; } }

// Purge deleted GIFs from Cloudflare. Batched (30 URLs per call is the API limit), retried with backoff,
// and never blocks the request that triggered it. The token is only ever sent to api.cloudflare.com.
const purgeQueue = new Set(); let purgeTimer = null, purgeTries = 0;
function purgeEdge(id) {
  if (!CF_ENABLED) return;
  const u = `${PUBLIC_URL}/g/${id}.gif`;
  purgeQueue.add(u); purgeQueue.add(u + '?admin');
  if (!purgeTimer) purgeTimer = setTimeout(runPurge, 1000);
}
async function runPurge() {
  purgeTimer = null;
  const files = [...purgeQueue].slice(0, 30);
  if (!files.length) return;
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10e3),
      headers: { Authorization: `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.success) throw new Error(`HTTP ${r.status} ${(body.errors || []).map(e => e.code + ' ' + e.message).join('; ').slice(0, 200)}`);
    files.forEach(f => purgeQueue.delete(f)); purgeTries = 0;
  } catch (e) {
    purgeTries++;
    console.error(`Cloudflare purge failed (attempt ${purgeTries}): ${e.message}`);
    if (purgeTries >= 8) { console.error('Giving up on purge for:', files.join(' ')); files.forEach(f => purgeQueue.delete(f)); purgeTries = 0; }
  }
  if (purgeQueue.size) purgeTimer = setTimeout(runPurge, purgeTries ? Math.min(2 ** purgeTries * 1000, 300e3) : 250);
}

// ---- public: the gifs ----
app.get('/g/:file', async (req, res, next) => {
  const m = /^([a-f0-9]+)\.gif$/.exec(req.params.file);
  const g = m && getGif(m[1]);
  if (!g) return res.status(404).type('text/plain').send('Not found');
  let e;
  try { e = await gifBytes(g.id); } catch { return res.status(404).type('text/plain').send('Not found'); }
  if (!getGif(g.id)) return res.status(404).type('text/plain').send('Not found'); // deleted meanwhile
  res.set({
    'Content-Type': 'image/gif',
    // Admin previews (?admin) are never stored at the edge; everything else may be.
    'Cache-Control': req.query.admin !== undefined ? 'private, no-store' : 'public, max-age=300',
    ETag: e.etag,
    'Access-Control-Allow-Origin': '*',          // embeddable anywhere
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  // Cloudflare-only header: long edge TTL, purged on delete. Other caches never see it.
  if (CF_ENABLED && req.query.admin === undefined && !Object.keys(req.query).length)
    res.set('Cloudflare-CDN-Cache-Control', `public, max-age=${CF_EDGE_TTL}`);
  const notModified = req.headers['if-none-match'] === e.etag;
  // previews in the panel don't count (only when they really come from a signed-in admin), nor do HEAD probes
  if (req.method === 'GET' && !(req.query.admin !== undefined && loggedIn(req))) {
    const src = sourceOf(req), now = Date.now();
    g.views = (g.views || 0) + 1;
    if (!g.sources || Object.getPrototypeOf(g.sources) !== null) g.sources = Object.assign(Object.create(null), g.sources);
    bumpCapped(g.sources, src, MAX_SOURCES);
    g.lastViewed = now;
    (g.recent ||= []).unshift({ t: now, src, ua: (req.headers['user-agent'] || '').slice(0, 200) });
    if (g.recent.length > 50) g.recent.length = 50;
    recordHit(g, src, req, notModified ? 0 : e.buf.length);
    save();
  }
  if (notModified) return res.status(304).end();
  res.set('Content-Length', e.buf.length);
  res.end(req.method === 'HEAD' ? undefined : e.buf);
});

app.get('/', (req, res) => sendAsset(req, res, HOME, 'public, max-age=3600'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /admin\nDisallow: /login\n'));
app.get('/static/:f', (req, res, next) => {
  const a = Object.hasOwn(STATIC, req.params.f) && STATIC[req.params.f];
  a ? sendAsset(req, res, a, 'public, max-age=604800') : next();
});

// ---- login / logout ----
app.get('/login', (req, res) => loggedIn(req) ? res.redirect('/admin/') : sendAsset(req, res, LOGIN, 'no-store'));
app.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  const ip = req.ip;
  if (loginBlocked(ip)) return res.redirect('/login?e=locked');
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const ok = safeEq(username, ADMIN_USER) & safeEq(password, ADMIN_PASS); // non-short-circuit
  if (ok) {
    fails.delete(ip);
    const exp = Date.now() + SESSION_MS;
    res.cookie(cookieName(req), `${exp}.${PASS_TAG}.${hmac(`${exp}.${PASS_TAG}`)}`, { ...cookieOpts(req), maxAge: SESSION_MS });
    return res.redirect('/admin/');
  }
  recordFail(ip);
  await new Promise(r => setTimeout(r, 750)); // slow every wrong guess down
  res.redirect('/login?e=1');
});
app.post('/logout', (req, res) => { res.clearCookie(cookieName(req), cookieOpts(req)); res.redirect('/login'); });

// ---- admin panel ----
app.get('/admin', (req, res, next) => req.path.endsWith('/') ? next() : res.redirect(301, '/admin/'));
app.get('/admin/:f?', auth, (req, res, next) => {
  const f = req.params.f || 'index.html';
  const a = Object.hasOwn(ADMIN, f) && ADMIN[f];
  a ? sendAsset(req, res, a, 'private, no-cache') : next();
});

// ---- admin API ----
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 20, fields: 5, parts: 25 },
});
const MAX_PIXELS = 40_000_000; // per frame-sheet; stops decompression bombs

async function toGif(buf) {
  // Never trust the client's MIME type: let libvips decide what this actually is.
  const meta = await sharp(buf, { animated: true, limitInputPixels: MAX_PIXELS }).metadata();
  if (!meta.format) throw new Error('not an image');
  if ((meta.pages || 1) > 1000) throw new Error('too many frames');
  if (meta.format === 'gif' && buf.subarray(0, 4).toString('latin1') === 'GIF8') return buf; // real GIF, keep as-is
  if (!['png', 'jpeg', 'webp', 'avif', 'heif', 'tiff', 'gif'].includes(meta.format)) throw new Error(`unsupported format: ${meta.format}`);
  return sharp(buf, { animated: true, limitInputPixels: MAX_PIXELS }).gif({ effort: 10 }).toBuffer();
}

let converting = Promise.resolve(); // one conversion at a time: one core, bounded memory
app.post('/api/upload', auth, upload.array('files', 20), async (req, res) => {
  const out = [];
  for (const f of req.files || []) {
    const job = converting.then(async () => {
      const gif = await toGif(f.buffer);
      const id = crypto.randomBytes(8).toString('hex');
      await fs.promises.writeFile(path.join(GIF_DIR, id + '.gif'), gif, { flag: 'wx' });
      const name = String(f.originalname || 'image').replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f]/g, '').slice(0, 80) || 'image';
      db.gifs[id] = { id, name, size: gif.length, created: Date.now(), views: 0, sources: Object.create(null), recent: [] };
      return db.gifs[id];
    });
    converting = job.catch(() => {});
    try { out.push(await job); }
    catch (e) { out.push({ error: `${String(f.originalname).slice(0, 80)}: ${/^[\w :.-]{1,80}$/.test(e.message) ? e.message : 'could not convert'}` }); }
  }
  save();
  res.json(out);
});

app.get('/api/gifs', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(Object.values(db.gifs).sort((a, b) => b.created - a.created).map(g => ({ ...g, url: `${PUBLIC_URL}/g/${g.id}.gif` })));
});

app.patch('/api/gifs/:id', auth, express.json({ limit: '2kb' }), (req, res) => {
  const g = getGif(req.params.id);
  if (!g) return res.sendStatus(404);
  if (typeof req.body?.name === 'string') g.name = req.body.name.replace(/[\u0000-\u001f]/g, '').slice(0, 80);
  save(); res.json(g);
});

app.delete('/api/gifs/:id', auth, (req, res) => {
  const g = getGif(req.params.id);
  if (!g) return res.sendStatus(404);
  fs.rm(path.join(GIF_DIR, g.id + '.gif'), () => {});
  uncacheGif(g.id);
  purgeEdge(g.id);
  delete db.gifs[g.id];
  save(); res.sendStatus(204);
});

app.get('/api/analytics', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const span = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const now = Date.now(), DAY = 864e5;
  const days = [], src = Object.create(null), perGif = Object.create(null);
  let prev = { n: 0, bytes: 0, u: 0 };
  for (let i = 2 * span - 1; i >= 0; i--) {
    const k = dayKey(now - i * DAY), d = db.stats.days[k];
    if (i >= span) { if (d) { prev.n += d.n; prev.bytes += d.bytes; prev.u += d.u; } continue; }
    days.push({ d: k, n: d?.n || 0, bytes: d?.bytes || 0, u: d?.u || 0 });
    if (d) { for (const s in d.src) bump(src, s, d.src[s]); for (const id in d.gifs) bump(perGif, id, d.gifs[id]); }
  }
  const h0 = Math.floor(now / HOUR_MS) - Math.min(span * 24, KEEP_HOURS) + 1;
  const hours = [];
  for (const k in db.stats.hours) if (Number(k) >= h0) hours.push([Number(k), db.stats.hours[k]]);
  const all = Object.values(db.gifs);
  res.json({
    now, span, days, prev, hours,
    sources: Object.entries(src).sort((a, b) => b[1] - a[1]),
    top: Object.entries(perGif).sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([id, n]) => { const g = getGif(id); return { id, n, name: g ? g.name : '(deleted)', url: g ? `${PUBLIC_URL}/g/${id}.gif` : null }; }),
    edgeCache: CF_ENABLED,
    lifetime: { views: all.reduce((a, g) => a + (g.views || 0), 0), gifs: all.length, storage: all.reduce((a, g) => a + g.size, 0) },
  });
});

// ---- errors: never leak stack traces ----
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(413).json({ error: err.code });
  console.error(err);
  res.status(err.status && err.status < 500 ? err.status : 500).type('text/plain').send('Error');
});

const server = app.listen(PORT, () => console.log(`GIF host listening on :${PORT} (public URL ${PUBLIC_URL})`));
server.headersTimeout = 20e3;
server.requestTimeout = 120e3; // slowloris guard, still allows big uploads
