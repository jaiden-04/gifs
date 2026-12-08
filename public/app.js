'use strict';
let gifs = [], sort = 'new';
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size = n => n >= 1048576 ? (n/1048576).toFixed(1)+' MB' : Math.max(1,Math.round(n/1024))+' KB';
const ago = t => { if(!t) return 'Never loaded'; const s=(Date.now()-t)/1000;
  return 'Loaded ' + (s<60?'just now':s<3600?Math.floor(s/60)+' min ago':s<86400?Math.floor(s/3600)+' h ago':Math.floor(s/86400)+' d ago'); };
const fmt = n => n.toLocaleString();

function snack(msg){ const s=$('#snack'); s.textContent=msg; s.classList.add('show'); clearTimeout(s.t); s.t=setTimeout(()=>s.classList.remove('show'),3000); }
function openFiles(){ $('#file').click(); }

async function load(){
  const r = await fetch('/api/gifs');
  if (r.status === 401) return location.href = '/login';
  gifs = await r.json();
  render();
}

function render(){
  const q = $('#q').value.trim().toLowerCase();
  $('#clearq').style.visibility = q ? 'visible' : 'hidden';
  let list = gifs.filter(g => !q || g.name.toLowerCase().includes(q) || g.id.includes(q));
  if (sort === 'views') list = [...list].sort((a,b)=>b.views-a.views);
  if (sort === 'size') list = [...list].sort((a,b)=>b.size-a.size);

  const total = gifs.reduce((a,g)=>a+g.views,0);
  const src = {}; gifs.forEach(g=>Object.entries(g.sources||{}).forEach(([k,v])=>src[k]=(src[k]||0)+v));
  const top = Object.entries(src).sort((a,b)=>b[1]-a[1])[0];
  const stat = (icon, label, val, t) => `<div class="stat"><div class="ic ${t?'t':''}"><span class="ms">${icon}</span></div>
    <div><div class="lbl md-typescale-label-large">${label}</div><div class="val md-typescale-headline-small">${val}</div></div></div>`;
  $('#summary').innerHTML =
    stat('gif_box','GIFs',fmt(gifs.length)) +
    stat('visibility','Total loads',fmt(total)) +
    stat('trending_up','Top source',top?esc(top[0]):'—',1) +
    stat('hard_drive','Storage',size(gifs.reduce((a,g)=>a+g.size,0)||0));

  if (!list.length) {
    $('#grid').innerHTML = `<div class="empty" style="grid-column:1/-1"><span class="ms">${q?'search_off':'imagesmode'}</span>
      <div class="md-typescale-title-medium">${q?'No GIFs match your search':'No GIFs yet'}</div>
      <div class="md-typescale-body-medium">${q?'Try a different name.':'Upload one above and its link will be copied for you.'}</div></div>`;
    return;
  }
  $('#grid').innerHTML = list.map(g => `
    <div class="card">
      <md-elevation></md-elevation>
      <div class="media" data-act="stats" data-id="${g.id}"><md-ripple></md-ripple>
        <img src="${esc(g.url)}?admin" alt="${esc(g.name)}" loading="lazy">
        <span class="views"><span class="ms">visibility</span>${fmt(g.views)}</span></div>
      <div class="body">
        <div class="name md-typescale-title-medium" title="${esc(g.name)}">${esc(g.name)}</div>
        <div class="meta md-typescale-body-small">${size(g.size)} · ${ago(g.lastViewed)}</div>
        <div class="copyrow"><code>${esc(g.url)}</code>
          <md-icon-button aria-label="Copy link" title="Copy link" data-act="copy" data-id="${g.id}"><md-icon>content_copy</md-icon></md-icon-button></div>
      </div>
      <div class="actions">
        <md-icon-button title="Stats" aria-label="Stats" data-act="stats" data-id="${g.id}"><md-icon>bar_chart</md-icon></md-icon-button>
        <md-icon-button title="Open" aria-label="Open" href="${esc(g.url)}?admin" target="_blank"><md-icon>open_in_new</md-icon></md-icon-button>
        <md-icon-button title="Rename" aria-label="Rename" data-act="rename" data-id="${g.id}"><md-icon>edit</md-icon></md-icon-button>
        <md-icon-button title="Delete" aria-label="Delete" data-act="del" data-id="${g.id}"><md-icon>delete</md-icon></md-icon-button>
      </div>
    </div>`).join('');
}

async function copy(url){
  try { await navigator.clipboard.writeText(url); snack('Link copied to clipboard'); }
  catch { prompt('Copy this link', url); }
}

function stats(id){
  const g = gifs.find(x=>x.id===id);
  const rows = Object.entries(g.sources||{}).sort((a,b)=>b[1]-a[1]);
  const max = rows[0]?.[1] || 1;
  $('#statsTitle').textContent = g.name;
  $('#statsBody').innerHTML = `<img src="${esc(g.url)}?admin" alt="">
    <div class="dlg-sub md-typescale-body-medium">${fmt(g.views)} loads · uploaded ${new Date(g.created).toLocaleDateString(undefined,{dateStyle:'medium'})} · ${size(g.size)}</div>
    ${rows.length ? `<div class="bars">${rows.map(([k,v])=>`<div class="barrow md-typescale-body-medium">
        <span class="k" title="${esc(k)}">${esc(k)}</span><md-linear-progress value="${v/max}"></md-linear-progress><span class="n md-typescale-label-large">${fmt(v)}</span></div>`).join('')}</div>`
      : '<div class="md-typescale-body-medium">No loads yet. Share the link and stats will show up here.</div>'}
    ${(g.recent||[]).length ? `<div class="recent-h md-typescale-title-small">Recent loads</div><md-list>${g.recent.slice(0,15).map(r=>`
      <md-list-item title="${esc(r.ua)}"><md-icon slot="start">${/^(Discord|Slack|Telegram|Twitter|Facebook|WhatsApp|Reddit|Skype|Google|Bing|Steam|iMessage)/.test(r.src)?'forum':r.src.startsWith('Direct')?'link':'language'}</md-icon>
      <div slot="headline">${esc(r.src)}</div><div slot="supporting-text">${new Date(r.t).toLocaleString()}</div></md-list-item>`).join('')}</md-list>` : ''}`;
  $('#statsCopy').onclick = () => copy(g.url);
  $('#statsDlg').show();
}

function rename(id){
  const g = gifs.find(x=>x.id===id), d = $('#renameDlg'), f = $('#renameField');
  f.value = g.name;
  d.returnValue = '';
  d.addEventListener('closed', async () => {
    if (d.returnValue !== 'ok' || !f.value.trim()) return;
    await fetch('/api/gifs/'+id,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:f.value.trim()})});
    snack('Renamed'); load();
  }, { once:true });
  d.show();
  setTimeout(()=>f.focus(), 100);
}

function del(id){
  const d = $('#delDlg');
  d.returnValue = '';
  d.addEventListener('closed', async () => {
    if (d.returnValue !== 'ok') return;
    await fetch('/api/gifs/'+id,{method:'DELETE'}); snack('GIF deleted'); load();
  }, { once:true });
  d.show();
}

function upload(files){
  files = [...files].filter(f => f.type.startsWith('image/'));
  if (!files.length) return;
  const fd = new FormData(); files.forEach(f=>fd.append('files',f));
  const xhr = new XMLHttpRequest(), p = $('#prog'), drop = $('#drop');
  drop.classList.add('busy'); p.indeterminate = false; p.value = 0;
  snack(`Uploading ${files.length} file${files.length>1?'s':''}…`);
  xhr.upload.onprogress = e => { p.value = e.loaded/e.total; if (e.loaded===e.total) p.indeterminate = true; };
  xhr.onload = async () => {
    drop.classList.remove('busy');
    let res = []; try { res = JSON.parse(xhr.responseText); } catch {}
    const errs = res.filter(r=>r.error), ok = res.filter(r=>!r.error);
    await load();
    errs.forEach(e=>console.warn(e.error));
    if (ok.length === 1 && !errs.length) {
      const g = gifs.find(x=>x.id===ok[0].id);
      try { await navigator.clipboard.writeText(g.url); snack('Uploaded. Link copied to clipboard'); } catch { snack('Uploaded'); }
    } else snack(`Uploaded ${ok.length}` + (errs.length?` · ${errs.length} failed`:''));
  };
  xhr.onerror = () => { drop.classList.remove('busy'); snack('Upload failed'); };
  xhr.open('POST','/api/upload'); xhr.send(fd);
}

const drop = $('#drop');
drop.addEventListener('click', e => { if (!e.target.closest('[data-act]')) openFiles(); });
drop.addEventListener('keydown', e => { if (e.key==='Enter'||e.key===' ') { e.preventDefault(); openFiles(); } });
$('#file').onchange = e => { upload(e.target.files); e.target.value=''; };
let dragDepth = 0;
addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; drop.classList.add('over'); });
addEventListener('dragleave', e => { if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('over'); } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); dragDepth = 0; drop.classList.remove('over'); upload(e.dataTransfer.files); });
addEventListener('paste', e => upload(e.clipboardData.files));
$('#q').oninput = render;
$('#clearq').onclick = e => { e.preventDefault(); $('#q').value=''; render(); $('#q').focus(); };
document.querySelectorAll('md-filter-chip').forEach(c => c.addEventListener('click', () => {
  document.querySelectorAll('md-filter-chip').forEach(x => x.selected = x === c);
  sort = c.dataset.sort; render();
}));
load();

// one delegated click handler instead of inline onclick= (lets the CSP forbid inline script)
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const id = el.dataset.id, g = id && gifs.find(x => x.id === id);
  switch (el.dataset.act) {
    case 'top': scrollTo({ top: 0, behavior: 'smooth' }); break;
    case 'upload': e.stopPropagation(); openFiles(); break;
    case 'refresh': load(); break;
    case 'close-stats': $('#statsDlg').close(); break;
    case 'stats': stats(id); break;
    case 'copy': if (g) copy(g.url); break;
    case 'rename': rename(id); break;
    case 'del': del(id); break;
  }
});
