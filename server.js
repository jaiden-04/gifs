const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'changeme';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://gifs.jaidn.uk').replace(/\/$/, '');

const DATA_DIR = path.join(__dirname, 'data');
const GIF_DIR = path.join(DATA_DIR, 'gifs');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(GIF_DIR, { recursive: true });

// ---- tiny JSON "database" ----
let db = { gifs: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 500);
}

// ---- auth (HTTP Basic, fixed credentials) ----
function safeEq(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function auth(req, res, next) {
  const [type, val] = (req.headers.authorization || '').split(' ');
  if (type === 'Basic' && val) {
    const [u, ...p] = Buffer.from(val, 'base64').toString().split(':');
    if (safeEq(u, ADMIN_USER) && safeEq(p.join(':'), ADMIN_PASS)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="gif admin"').status(401).send('Auth required');
}

// ---- classify who loaded a gif ----
const BOTS = [
  ['Discord', /discordbot/i], ['Slack', /slackbot/i], ['Telegram', /telegrambot/i],
  ['Twitter/X', /twitterbot/i], ['Facebook', /facebookexternalhit|facebot/i],
  ['WhatsApp', /whatsapp/i], ['Reddit', /redditbot/i], ['Skype/Teams', /skypeuripreview|teams/i],
  ['Google', /googlebot|google-proxy|googleimageproxy/i], ['Bing', /bingbot|bingpreview/i],
  ['Steam', /steam/i], ['iMessage', /facebookexternalhit.*twitterbot/i],
];
function sourceOf(req) {
  const ua = req.headers['user-agent'] || '';
  for (const [name, re] of BOTS) if (re.test(ua)) return name;
  const ref = req.headers.referer || req.headers.referrer;
  if (ref) { try { return new URL(ref).hostname; } catch {} }
  return 'Direct / unknown';
}

const app = express();
app.set('trust proxy', true);

// ---- public: serve gifs + record stats ----
app.get('/g/:file', (req, res) => {
  const id = path.basename(req.params.file, '.gif');
  const g = db.gifs[id];
  if (!g) return res.status(404).send('Not found');
  if ('admin' in req.query) return res.type('image/gif').sendFile(path.join(GIF_DIR, id + '.gif'));
  const src = sourceOf(req);
  g.views = (g.views || 0) + 1;
  g.sources = g.sources || {};
  g.sources[src] = (g.sources[src] || 0) + 1;
  g.lastViewed = Date.now();
  g.recent = [{ t: Date.now(), src, ua: (req.headers['user-agent'] || '').slice(0, 200) }, ...(g.recent || [])].slice(0, 50);
  save();
  res.set('Cache-Control', 'public, max-age=300');
  res.type('image/gif').sendFile(path.join(GIF_DIR, id + '.gif'));
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'home.html')));

// ---- admin ----
app.use('/admin', auth, express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.post('/api/upload', auth, upload.array('files', 50), async (req, res) => {
  const out = [];
  for (const f of req.files || []) {
    try {
      const id = crypto.randomBytes(5).toString('hex');
      const dest = path.join(GIF_DIR, id + '.gif');
      if (f.mimetype === 'image/gif') {
        fs.writeFileSync(dest, f.buffer); // keep original gif untouched
      } else {
        // png/jpg/webp/avif/tiff (animated webp stays animated)
        await sharp(f.buffer, { animated: true }).gif({ effort: 10 }).toFile(dest);
      }
      const name = (f.originalname || 'image').replace(/\.[^.]+$/, '').slice(0, 80);
      db.gifs[id] = { id, name, original: f.originalname, size: fs.statSync(dest).size, created: Date.now(), views: 0, sources: {}, recent: [] };
      out.push(db.gifs[id]);
    } catch (e) {
      out.push({ error: `${f.originalname}: ${e.message}` });
    }
  }
  save();
  res.json(out);
});

app.get('/api/gifs', auth, (req, res) => {
  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  res.json(Object.values(db.gifs).sort((a, b) => b.created - a.created).map(g => ({ ...g, url: `${base}/g/${g.id}.gif` })));
});

app.patch('/api/gifs/:id', auth, express.json(), (req, res) => {
  const g = db.gifs[req.params.id];
  if (!g) return res.sendStatus(404);
  if (typeof req.body.name === 'string') g.name = req.body.name.slice(0, 80);
  save(); res.json(g);
});

app.delete('/api/gifs/:id', auth, (req, res) => {
  const g = db.gifs[req.params.id];
  if (!g) return res.sendStatus(404);
  fs.rm(path.join(GIF_DIR, g.id + '.gif'), () => {});
  delete db.gifs[g.id];
  save(); res.sendStatus(204);
});

app.listen(PORT, () => {
  console.log(`GIF host on http://localhost:${PORT}  (admin: /admin)`);
  if (ADMIN_PASS === 'changeme') console.warn('WARNING: set ADMIN_USER / ADMIN_PASS env vars!');
});
