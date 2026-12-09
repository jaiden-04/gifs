'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => Math.round(n).toLocaleString();
const compact = n => n >= 1e6 ? (n/1e6).toFixed(n >= 1e7 ? 0 : 1)+'M' : n >= 1e3 ? (n/1e3).toFixed(n >= 1e4 ? 0 : 1)+'K' : String(Math.round(n));
const bytes = n => n >= 1073741824 ? (n/1073741824).toFixed(2)+' GB' : n >= 1048576 ? (n/1048576).toFixed(1)+' MB' : n >= 1024 ? Math.round(n/1024)+' KB' : Math.round(n)+' B';
const DOW = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const METRICS = {
  n: { label: 'Loads', f: fmt, axis: compact },
  u: { label: 'Unique visitors', f: fmt, axis: compact },
  bytes: { label: 'Data served', f: bytes, axis: bytes },
};
const BOTS = /^(Discord|Slack|Telegram|Twitter|Facebook|WhatsApp|Reddit|Skype|Google|Bing|Steam)/;
const srcIcon = s => BOTS.test(s) ? 'forum' : s.startsWith('Direct') ? 'link' : s === 'Other' ? 'more_horiz' : 'language';

let data = null, days = 30, metric = 'n';
const dayDate = k => new Date(k + 'T00:00:00Z');
const dayLabel = (k, o = { month: 'short', day: 'numeric' }) => dayDate(k).toLocaleDateString(undefined, { ...o, timeZone: 'UTC' });

// ---------- tooltip ----------
const tip = $('#tip');
function showTip(x, y, html) {
  tip.innerHTML = html; tip.classList.add('show');
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(innerWidth - r.width - 8, Math.max(8, x - r.width / 2)) + 'px';
  tip.style.top = (y - r.height - 12 < 8 ? y + 16 : y - r.height - 12) + 'px';
}
const hideTip = () => tip.classList.remove('show');

// ---------- scales ----------
function niceMax(v) {
  if (v <= 0) return 4;
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}
const svgNS = 'http://www.w3.org/2000/svg';
function frame(el) {
  const w = el.clientWidth, h = el.clientHeight;
  return { w, h, l: 48, r: 8, t: 8, b: 24 };
}
function axes(f, max, yFmt, ticks = 4) {
  let s = '<g class="grid">';
  for (let i = 0; i <= ticks; i++) {
    const v = max * i / ticks, y = f.t + (f.h - f.t - f.b) * (1 - i / ticks);
    if (i) s += `<line x1="${f.l}" x2="${f.w - f.r}" y1="${y}" y2="${y}"/>`;
    s += `<text x="${f.l - 8}" y="${y + 4}" text-anchor="end">${esc(yFmt(v))}</text>`;
  }
  return s + `</g><line class="base" x1="${f.l}" x2="${f.w - f.r}" y1="${f.h - f.b}" y2="${f.h - f.b}"/>`;
}

// ---------- usage over time: area + line, crosshair tooltip ----------
function drawTimeSeries() {
  const el = $('#ts'), f = frame(el), m = METRICS[metric], pts = data.days;
  const max = niceMax(Math.max(...pts.map(p => p[metric])));
  const pw = f.w - f.l - f.r, ph = f.h - f.t - f.b;
  const X = i => f.l + (pts.length === 1 ? pw / 2 : pw * i / (pts.length - 1));
  const Y = v => f.t + ph * (1 - v / max);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p[metric]).toFixed(1)}`).join('');
  const step = Math.ceil(pts.length / Math.max(2, Math.floor(pw / 72)));
  let xl = '';
  pts.forEach((p, i) => { if ((pts.length - 1 - i) % step === 0)
    xl += `<text x="${X(i)}" y="${f.h - 4}" text-anchor="middle">${esc(dayLabel(p.d))}</text>`; });
  el.innerHTML = `<svg viewBox="0 0 ${f.w} ${f.h}" role="img" aria-label="${esc(m.label)} per day">
    ${axes(f, max, m.axis)}${xl}
    <path class="area" d="${line}L${X(pts.length - 1)},${f.h - f.b}L${X(0)},${f.h - f.b}Z"/>
    <path class="line" d="${line}"/>
    <line class="cross" y1="${f.t}" y2="${f.h - f.b}" visibility="hidden"/>
    <circle class="dot" r="5" visibility="hidden"/>
    <rect class="hit" x="${f.l}" y="0" width="${pw}" height="${f.h}"/></svg>`;
  const svg = el.firstChild, cross = svg.querySelector('.cross'), dot = svg.querySelector('.dot');
  const hit = svg.querySelector('.hit');
  const move = e => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(pts.length - 1, Math.round((e.clientX - r.left - f.l) / pw * (pts.length - 1))));
    const p = pts[i];
    cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', X(i)); dot.setAttribute('cy', Y(p[metric])); dot.setAttribute('visibility', 'visible');
    showTip(r.left + X(i), r.top + Y(p[metric]),
      `<b>${esc(dayLabel(p.d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}</b>${esc(m.label)}: ${esc(m.f(p[metric]))}`);
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); });

  const tot = pts.reduce((a, p) => a + p[metric], 0);
  $('#tsSub').textContent = `${m.label} per day (UTC) · ${m.f(tot)} in total`;
  $('#tsTable').innerHTML = `<table><thead><tr><th>Day (UTC)</th><th>Loads</th><th>Visitors</th><th>Data served</th></tr></thead><tbody>${
    [...pts].reverse().map(p => `<tr><td>${esc(dayLabel(p.d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}</td><td>${fmt(p.n)}</td><td>${fmt(p.u)}</td><td>${bytes(p.bytes)}</td></tr>`).join('')
  }</tbody></table>`;
}

// ---------- last 48 hours: bars ----------
function drawHours() {
  const el = $('#hours'), f = frame(el);
  const nowH = Math.floor(data.now / 36e5), map = new Map(data.hours);
  const pts = Array.from({ length: 48 }, (_, i) => { const h = nowH - 47 + i; return { h, n: map.get(h) || 0 }; });
  const max = niceMax(Math.max(...pts.map(p => p.n)));
  const pw = f.w - f.l - f.r, ph = f.h - f.t - f.b, bw = pw / 48, gap = Math.min(2, bw / 4);
  let bars = '', xl = '';
  pts.forEach((p, i) => {
    const x = f.l + i * bw, hgt = ph * p.n / max, d = new Date(p.h * 36e5);
    if (p.n) {
      const y = f.h - f.b - hgt, r = Math.min(4, (bw - gap) / 2, hgt); // rounded top, square at baseline
      bars += `<path class="bar${i === 47 ? ' dim' : ''}" d="M${x + gap / 2},${f.h - f.b}V${y + r}q0,-${r} ${r},-${r}H${x + bw - gap / 2 - r}q${r},0 ${r},${r}V${f.h - f.b}Z"/>`;
    }
    bars += `<rect class="hit" x="${x}" y="${f.t}" width="${bw}" height="${ph}" data-i="${i}"/>`;
    if (d.getHours() % 6 === 0) xl += `<text x="${x + bw / 2}" y="${f.h - 4}" text-anchor="middle">${
      d.getHours() === 0 ? esc(d.toLocaleDateString(undefined, { weekday: 'short' })) : esc(d.toLocaleTimeString(undefined, { hour: 'numeric' }))}</text>`;
  });
  el.innerHTML = `<svg viewBox="0 0 ${f.w} ${f.h}" role="img" aria-label="Loads per hour, last 48 hours">${axes(f, max, compact)}${bars}${xl}</svg>`;
  el.firstChild.addEventListener('pointermove', e => {
    const i = e.target.dataset?.i; if (i === undefined) return hideTip();
    const p = pts[i], d = new Date(p.h * 36e5);
    showTip(e.clientX, e.clientY, `<b>${esc(d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }))}${i == 47 ? ' (so far)' : ''}</b>${fmt(p.n)} load${p.n === 1 ? '' : 's'}`);
  });
  el.firstChild.addEventListener('pointerleave', hideTip);
}

// ---------- heatmap: weekday x hour ----------
function drawHeat() {
  const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const [h, n] of data.hours) { const d = new Date(h * 36e5); grid[(d.getDay() + 6) % 7][d.getHours()] += n; }
  const max = Math.max(1, ...grid.flat());
  const steps = [0, 20, 40, 60, 80, 100];
  const pct = v => v ? steps[Math.max(1, Math.ceil(v / max * 5))] : 0; // 5 binned steps; zero stays empty
  let s = '<span></span>';
  for (let h = 0; h < 24; h++) s += `<span class="lab">${h % 6 === 0 ? esc(new Date(2024, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' })) : ''}</span>`;
  grid.forEach((row, d) => {
    s += `<span class="lab row">${DOW[d]}</span>`;
    row.forEach((v, h) => { s += `<span class="c" style="--p:${pct(v)}%" data-d="${d}" data-h="${h}" data-v="${v}"></span>`; });
  });
  const el = $('#heat');
  el.innerHTML = s;
  $('#heatLegend')?.remove();
  el.insertAdjacentHTML('afterend', `<div class="legend md-typescale-body-small" id="heatLegend">Fewer<span class="ramp">${
    steps.map(p => `<span style="--p:${p}%"></span>`).join('')}</span>More · peak ${fmt(max)}</div>`);
  $('#heatSub').textContent = `Day of week × hour, your local time · last ${Math.min(days, 90)} days`;
  el.onpointermove = e => {
    const c = e.target.closest('.c'); if (!c) return hideTip();
    const hr = Number(c.dataset.h), nm = n => new Date(2024, 0, 1, n).toLocaleTimeString(undefined, { hour: 'numeric' });
    const r = c.getBoundingClientRect();
    showTip(r.left + r.width / 2, r.top, `<b>${DOW[c.dataset.d]} ${esc(nm(hr))}–${esc(nm((hr + 1) % 24))}</b>${fmt(Number(c.dataset.v))} loads`);
  };
  el.onpointerleave = hideTip;
}

// ---------- sources ----------
function drawSources() {
  const rows = data.sources, total = rows.reduce((a, r) => a + r[1], 0);
  if (!total) return $('#sources').innerHTML = '<div class="empty-note md-typescale-body-medium">No loads in this period yet.</div>';
  let shown = rows.slice(0, 9);
  const rest = rows.slice(9).reduce((a, r) => a + r[1], 0);
  if (rest) shown = [...shown.filter(r => r[0] !== 'Other'), ['Other', rest + (shown.find(r => r[0] === 'Other')?.[1] || 0)]];
  const max = Math.max(...shown.map(r => r[1]));
  $('#sources').innerHTML = shown.map(([k, v]) => `<div class="hb md-typescale-body-medium">
    <span class="k" title="${esc(k)}"><span class="ms">${srcIcon(k)}</span><span>${esc(k)}</span></span>
    <div class="track"><div class="fill" style="width:${(v / max * 100).toFixed(2)}%"></div></div>
    <span class="v">${fmt(v)}<small>${(v / total * 100).toFixed(v / total < .1 ? 1 : 0)}%</small></span></div>`).join('');
}

// ---------- top GIFs ----------
function drawTop() {
  const total = data.days.reduce((a, p) => a + p.n, 0);
  $('#top').innerHTML = data.top.length ? data.top.map((g, i) => `<md-list-item${g.url ? ` type="link" href="${esc(g.url)}?admin" target="_blank"` : ''}>
      ${g.url ? `<img slot="start" src="${esc(g.url)}?admin" alt="" loading="lazy">` : `<span slot="start" class="rank ms">hide_image</span>`}
      <div slot="headline">${i + 1}. ${esc(g.name)}</div>
      <div slot="supporting-text">${total ? (g.n / total * 100).toFixed(1) : 0}% of loads</div>
      <div slot="end" class="md-typescale-title-medium">${fmt(g.n)}</div></md-list-item>`).join('')
    : '<div class="empty-note md-typescale-body-medium">Nothing loaded in this period yet.</div>';
}

// ---------- KPI tiles ----------
function drawKpis() {
  const sum = k => data.days.reduce((a, p) => a + p[k], 0);
  const n = sum('n'), u = sum('u'), b = sum('bytes');
  const peak = data.days.reduce((a, p) => p.n > a.n ? p : a, data.days[0]);
  const delta = (cur, prev) => {
    if (!prev) return `<div class="delta md-typescale-body-small">No earlier data</div>`;
    const ch = (cur - prev) / prev * 100, up = ch >= 0;
    return `<div class="delta ${up ? 'up' : 'down'} md-typescale-body-small"><span class="ms">${up ? 'trending_up' : 'trending_down'}</span>${up ? '+' : ''}${ch.toFixed(ch > -10 && ch < 10 ? 1 : 0)}% vs prev. ${days === 365 ? 'year' : days + ' days'}</div>`;
  };
  const tile = (icon, label, val, extra = '', t) => `<div class="stat"><div class="ic ${t ? 't' : ''}"><span class="ms">${icon}</span></div>
    <div><div class="lbl md-typescale-label-large">${label}</div><div class="val md-typescale-headline-small">${val}</div>${extra}</div></div>`;
  $('#kpis').innerHTML =
    tile('visibility', 'Loads', fmt(n), delta(n, data.prev.n)) +
    tile('group', 'Unique visitors', fmt(u), delta(u, data.prev.u)) +
    tile('cloud_download', 'Data served', bytes(b), delta(b, data.prev.bytes)) +
    tile('calendar_today', 'Average per day', fmt(n / data.days.length),
      `<div class="delta md-typescale-body-small">Peak ${peak.n ? esc(dayLabel(peak.d)) + ' · ' + fmt(peak.n) : '—'}</div>`, 1) +
    tile('all_inclusive', 'All-time loads', fmt(data.lifetime.views),
      `<div class="delta md-typescale-body-small">${fmt(data.lifetime.gifs)} GIFs · ${bytes(data.lifetime.storage)} stored</div>`, 1);
}

function drawNote() {
  $('#edgeNote').hidden = !data.edgeCache;
}
function drawAll() { if (!data) return; drawNote(); drawKpis(); drawTimeSeries(); drawHours(); drawHeat(); drawSources(); drawTop(); }

let ctl = null;
async function load() {
  ctl?.abort(); ctl = new AbortController();
  $('#loading').classList.add('on');
  try {
    const r = await fetch('/api/analytics?days=' + days, { signal: ctl.signal });
    if (r.status === 401) return location.href = '/login';
    if (!r.ok) throw new Error(r.status);
    data = await r.json();
    drawAll();
  } catch (e) {
    if (e.name !== 'AbortError') snack('Couldn’t load analytics');
  } finally { $('#loading').classList.remove('on'); }
}
function snack(msg) { const s = $('#snack'); s.textContent = msg; s.classList.add('show'); clearTimeout(s.t); s.t = setTimeout(() => s.classList.remove('show'), 3000); }

function chips(set, attr, onPick) {
  set.querySelectorAll('md-filter-chip').forEach(c => c.addEventListener('click', () => {
    set.querySelectorAll('md-filter-chip').forEach(x => x.selected = x === c);
    onPick(c.dataset[attr]);
  }));
}
chips($('#range'), 'days', v => { days = Number(v); load(); });
chips($('#metric'), 'm', v => { metric = v; drawTimeSeries(); });
$('#refresh').addEventListener('click', load);
$('#tsTableBtn').addEventListener('click', () => {
  const t = $('#tsTable'); t.hidden = !t.hidden;
  $('#tsTableBtn').lastChild.textContent = t.hidden ? 'Show as table' : 'Hide table';
});
let rz; new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(drawAll, 100); }).observe($('.content'));
setInterval(() => { if (!document.hidden) load(); }, 60e3);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
load();
