'use strict';
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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
const TRUST_PROXY = process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal';

{
  const problem =
    !ADMIN_USER ? 'ADMIN_USER is not set' :
    !ADMIN_PASS ? 'ADMIN_PASS is not set' :
    ADMIN_PASS === 'changeme' ? 'ADMIN_PASS is still "changeme"' :
    ADMIN_PASS.length < 12 ? `ADMIN_PASS is only ${ADMIN_PASS.length} characters as read (needs 12+). ` +
      'If it contains #, wrap it in single quotes in .env, since # starts a comment' : '';
  if (problem) {
    console.error(`Refusing to start: ${problem}.`);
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
let db = { gifs: Object.create(null) };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw.gifs || {})) if (ID_RE.test(k)) db.gifs[k] = v;
} catch {}
const getGif = id => (typeof id === 'string' && ID_RE.test(id) && Object.hasOwn(db.gifs, id)) ? db.gifs[id] : null;

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // atomic write: a crash mid-write can't corrupt db.json
    const tmp = DB_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(db), err => { if (!err) fs.rename(tmp, DB_FILE, () => {}); });
  }, 500);
}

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
function recordFail(ip) {
  if (fails.size > 10000) fails.clear(); // memory cap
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
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use(sameOrigin);

// ---- public: the gifs ----
app.get('/g/:file', (req, res) => {
  const m = /^([a-f0-9]+)\.gif$/.exec(req.params.file);
  const g = m && getGif(m[1]);
  if (!g) return res.status(404).type('text/plain').send('Not found');
  res.set({
    'Cache-Control': 'public, max-age=300',
    'Access-Control-Allow-Origin': '*',          // embeddable anywhere
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  const file = path.join(GIF_DIR, g.id + '.gif');
  // previews in the panel don't count, but only when they really come from a signed-in admin
  if (!(req.query.admin !== undefined && loggedIn(req))) {
    const src = sourceOf(req);
    g.views = (g.views || 0) + 1;
    if (!g.sources || Object.getPrototypeOf(g.sources) !== null) g.sources = Object.assign(Object.create(null), g.sources);
    if (src in g.sources || Object.keys(g.sources).length < MAX_SOURCES) g.sources[src] = (g.sources[src] || 0) + 1;
    else g.sources.Other = (g.sources.Other || 0) + 1;
    g.lastViewed = Date.now();
    g.recent = [{ t: Date.now(), src, ua: (req.headers['user-agent'] || '').slice(0, 200) }, ...(g.recent || [])].slice(0, 50);
    save();
  }
  res.type('image/gif').sendFile(file, { dotfiles: 'deny' });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'home.html')));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /admin\nDisallow: /login\n'));
app.use('/static', express.static(path.join(__dirname, 'static'), { maxAge: '7d', index: false }));

// ---- login / logout ----
app.get('/login', (req, res) => loggedIn(req) ? res.redirect('/admin/') : res.sendFile(path.join(__dirname, 'login.html')));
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
app.use('/admin', auth, (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); },
  express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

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
  delete db.gifs[g.id];
  save(); res.sendStatus(204);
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
