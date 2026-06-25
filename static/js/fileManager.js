// ── File Manager Panel (DJ-ориентированный список) ──
import { loadAndPlay } from './player.js';
import { openFolderPicker } from './filePicker.js';

async function showPanel(name) {
  const { showPanel: _show } = await import('./nav.js');
  _show(name);
}

async function setFile(path) {
  const { setFile: _set } = await import('./stems.js');
  _set(path);
}

export let fsCurrentPath = null;
let ctxTarget = null;
let currentEntries = [];
const selectedPaths = new Set();
/** Индекс в getDisplayedAudioList() для Shift+клик (как в Finder). */
let fsSelectionAnchorIdx = -1;
const analysisByPath = new Map();
const peaksCache = new Map();
const waveAbortByPath = new Map();
let analyzeRunning = false;
let fsNavGen = 0;
/** Очередь waveform — по одному запросу, иначе librosa в потоках → bus error на macOS */
let _waveQueue = Promise.resolve();

/** null | 'analysis' | 'bpm128' | 'key4a' | 'recent' */
let fsSmartPreset = null;
let fsViewMode = 'list';

const STAR_KEY = 'musicai_fs_starred';

const fsList = document.getElementById('fsList');
const fsCard = document.getElementById('fsCard');
const fsBreadcrumb = document.getElementById('fsBreadcrumb');
const ctxMenu = document.getElementById('ctxMenu');
const fsSelectAll = document.getElementById('fsSelectAll');
const fsSelectedCount = document.getElementById('fsSelectedCount');
const fsAnalyzeSelected = document.getElementById('fsAnalyzeSelected');
const fsAnalyzeProgress = document.getElementById('fsAnalyzeProgress');
const fsViewListBtn = document.getElementById('fsViewList');
const fsViewGridBtn = document.getElementById('fsViewGrid');
const fsQuickLinks = document.getElementById('fsQuickLinks');
const fsStarredList = document.getElementById('fsStarredList');
const fsVolumesList = document.getElementById('fsVolumesList');
const fsSmartFolders = document.getElementById('fsSmartFolders');

const AUDIO_RE = /\.(mp3|wav|flac|aiff|aif|m4a|ogg|opus)$/i;

function _yieldUI() {
  return new Promise(r => requestAnimationFrame(r));
}

function dirnameFs(p) {
  if (!p || p === '/') return '/';
  const norm = p.replace(/\/+$/, '') || '/';
  const i = norm.lastIndexOf('/');
  if (i <= 0) return '/';
  return norm.slice(0, i) || '/';
}

function loadStarred() {
  try {
    const raw = localStorage.getItem(STAR_KEY);
    const a = raw ? JSON.parse(raw) : [];
    return Array.isArray(a) ? a.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveStarred(paths) {
  const uniq = [...new Set(paths)].slice(0, 48);
  localStorage.setItem(STAR_KEY, JSON.stringify(uniq));
}

function isStarred(path) {
  return loadStarred().includes(path);
}

function toggleStarPath(path) {
  const cur = loadStarred();
  const i = cur.indexOf(path);
  if (i >= 0) cur.splice(i, 1);
  else cur.unshift(path);
  saveStarred(cur);
  renderStarredSidebar();
  refreshFilesView();
}

function dirVisualClass(p) {
  if (!p) return '';
  const lower = p.toLowerCase();
  if (/^\/system|^\/library\/(frameworks|kernel|preferences|launchagents)/.test(lower)) return 'fs-dir-sys';
  if (/^\/applications(\/|$)/.test(lower) || /^\/usr(\/|$)/.test(lower)) return 'fs-dir-sys';
  if (/\/music(\/|$)/.test(lower) || /\/downloads(\/|$)/.test(lower) || /ableton|serato|rekordbox|traktor/i.test(lower)) return 'fs-dir-dj';
  return '';
}

function formatDuration(sec) {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatModified(ts) {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const d = new Date(ts * 1000);
  return d.toLocaleString('ru-RU', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fileTypeLabel(name, isDir) {
  if (isDir) return 'Папка';
  const m = name.match(/\.([^.]+)$/i);
  return (m ? m[1] : '?').toUpperCase();
}

function getDisplayEntries() {
  let list = [...currentEntries];
  if (fsSmartPreset === 'analysis') {
    list = list.filter(e => e.is_dir || (analysisByPath.get(e.path)?.bpm));
  } else if (fsSmartPreset === 'bpm128') {
    list = list.filter(e => {
      if (e.is_dir) return true;
      const a = analysisByPath.get(e.path);
      return a && a.bpm && Math.abs(Math.round(a.bpm) - 128) <= 1;
    });
  } else if (fsSmartPreset === 'key4a') {
    list = list.filter(e => {
      if (e.is_dir) return true;
      const c = (analysisByPath.get(e.path)?.camelot || '').toUpperCase();
      return c === '4A';
    });
  }
  if (fsSmartPreset === 'recent') {
    list.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return (b.modified || 0) - (a.modified || 0);
    });
  }
  return list;
}

function refreshFilesView() {
  renderFileList(getDisplayEntries());
}

function setSmartPreset(preset) {
  fsSmartPreset = fsSmartPreset === preset ? null : preset;
  document.querySelectorAll('.fs-smart-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.preset === fsSmartPreset);
  });
  refreshFilesView();
}

let sidebarInited = false;
async function ensureSidebar() {
  if (sidebarInited) return;
  sidebarInited = true;

  try {
    const r = await fetch('/api/fs/quick_paths');
    const q = await r.json();
    const items = [
      { label: 'Домой', ico: '🏠', path: q.home },
      { label: 'Рабочий стол', ico: '🖥', path: q.desktop },
      { label: 'Загрузки', ico: '⬇️', path: q.downloads },
      { label: 'Музыка', ico: '🎵', path: q.music },
      { label: 'Документы', ico: '📄', path: q.documents },
    ].filter(x => x.path);
    fsQuickLinks.innerHTML = '';
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fs-side-link';
      b.innerHTML = `<span class="fs-side-ico">${it.ico}</span><span class="fs-side-label">${it.label}</span>`;
      b.addEventListener('click', () => fsNavigate(it.path));
      fsQuickLinks.appendChild(b);
    }
  } catch { /* ignore */ }

  try {
    const r = await fetch('/api/fs/volumes');
    const data = await r.json();
    fsVolumesList.innerHTML = '';
    const vols = data.entries || [];
    if (!vols.length) {
      const p = document.createElement('p');
      p.className = 'fs-sidebar-hint';
      p.textContent = 'Тома не найдены (macOS: /Volumes).';
      fsVolumesList.appendChild(p);
    } else {
      for (const v of vols) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fs-side-link';
        b.innerHTML = `<span class="fs-side-ico">💾</span><span class="fs-side-label">${escapeHtml(v.name)}</span>`;
        b.addEventListener('click', () => fsNavigate(v.path));
        fsVolumesList.appendChild(b);
      }
    }
  } catch {
    fsVolumesList.innerHTML = '<p class="fs-sidebar-hint">Не удалось загрузить тома.</p>';
  }

  const smartDefs = [
    { preset: 'analysis', label: 'С анализом', ico: '✓' },
    { preset: 'bpm128', label: '128 BPM', ico: '♩' },
    { preset: 'key4a', label: 'Тональность 4A', ico: '🎯' },
    { preset: 'recent', label: 'Недавние сверху', ico: '🕐' },
  ];
  fsSmartFolders.innerHTML = '';
  for (const s of smartDefs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fs-side-link fs-smart-btn';
    b.dataset.preset = s.preset;
    b.innerHTML = `<span class="fs-side-ico">${s.ico}</span><span class="fs-side-label">${s.label}</span>`;
    b.addEventListener('click', () => setSmartPreset(s.preset));
    fsSmartFolders.appendChild(b);
  }

  renderStarredSidebar();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isProbablyAudioPath(p) {
  return AUDIO_RE.test(p);
}

function renderStarredSidebar() {
  if (!fsStarredList) return;
  const paths = loadStarred();
  fsStarredList.innerHTML = '';
  if (!paths.length) {
    const p = document.createElement('p');
    p.className = 'fs-sidebar-hint';
    p.textContent = 'Пока пусто';
    fsStarredList.appendChild(p);
    return;
  }
  for (const pth of paths) {
    const name = pth.split(/[/\\]/).filter(Boolean).pop() || pth;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fs-side-link';
    b.title = pth;
    b.innerHTML = `<span class="fs-side-ico">⭐</span><span class="fs-side-label">${escapeHtml(name)}</span>`;
    b.addEventListener('click', () => {
      fsNavigate(isProbablyAudioPath(pth) ? dirnameFs(pth) : pth);
    });
    fsStarredList.appendChild(b);
  }
}

function setViewMode(mode) {
  fsViewMode = mode;
  fsViewListBtn?.classList.toggle('active', mode === 'list');
  fsViewGridBtn?.classList.toggle('active', mode === 'grid');
  fsCard?.classList.toggle('fs-view-grid-mode', mode === 'grid');
  refreshFilesView();
}

document.getElementById('fsHome').addEventListener('click', () => fsNavigate(null));
document.getElementById('fsUp').addEventListener('click', fsGoUp);
document.getElementById('fsMkdir').addEventListener('click', fsMkdir);
fsSelectAll?.addEventListener('change', () => toggleSelectAll(fsSelectAll.checked));
fsAnalyzeSelected?.addEventListener('click', analyzeSelected);
document.getElementById('fsCompatSelected')?.addEventListener('click', _openCompatWithSelection);
fsViewListBtn?.addEventListener('click', () => setViewMode('list'));
fsViewGridBtn?.addEventListener('click', () => setViewMode('grid'));

export async function fsNavigate(path) {
  const gen = ++fsNavGen;
  await ensureSidebar();
  const url = '/api/fs/list' + (path ? '?path=' + encodeURIComponent(path) : '');
  const res = await fetch(url);
  const data = await res.json();
  if (gen !== fsNavGen) return;
  if (data.error) return;

  fsCurrentPath = data.path;
  currentEntries = data.entries;
  selectedPaths.clear();
  fsSelectionAnchorIdx = -1;
  if (fsSelectAll) fsSelectAll.checked = false;
  updateSelectionUI();

  renderBreadcrumb(data.breadcrumb);

  await _preloadCachedAnalysis(data.entries);
  if (gen !== fsNavGen) return;
  refreshFilesView();
}

function isAudioEntry(entry) {
  return !entry.is_dir && AUDIO_RE.test(entry.name);
}

function getAudioEntries(entries = currentEntries) {
  return entries.filter(isAudioEntry);
}

/** Аудиофайлы в текущем отфильтрованном списке (порядок как на экране). */
function getDisplayedAudioList() {
  return getAudioEntries(getDisplayEntries());
}

function syncFsRowsWithSelection() {
  if (!fsList) return;
  fsList.querySelectorAll('.fs-entry').forEach((row) => {
    const cb = row.querySelector('.fs-check');
    if (!cb) return;
    const p = row.dataset.path;
    const on = selectedPaths.has(p);
    cb.checked = on;
    row.classList.toggle('selected', on);
  });
  updateSelectionUI();
}

/** Клик по строке трека: обычный — одно выделение; ⌘/Ctrl — добавить/убрать; Shift — диапазон от якоря. */
function handleAudioRowSelectClick(e, entry) {
  if (!isAudioEntry(entry)) return;
  if (e.target.closest('.fs-mini-wave-wrap')) return;

  const list = getDisplayedAudioList();
  const idx = list.findIndex((x) => x.path === entry.path);
  if (idx < 0) return;

  e.preventDefault();

  if (e.metaKey || e.ctrlKey) {
    if (selectedPaths.has(entry.path)) selectedPaths.delete(entry.path);
    else selectedPaths.add(entry.path);
    fsSelectionAnchorIdx = idx;
  } else if (e.shiftKey) {
    let a = fsSelectionAnchorIdx;
    if (a < 0) a = idx;
    const lo = Math.min(a, idx);
    const hi = Math.max(a, idx);
    selectedPaths.clear();
    for (let i = lo; i <= hi; i++) selectedPaths.add(list[i].path);
  } else {
    selectedPaths.clear();
    selectedPaths.add(entry.path);
    fsSelectionAnchorIdx = idx;
  }

  syncFsRowsWithSelection();
}

async function _preloadCachedAnalysis(entries) {
  const paths = getAudioEntries(entries).map(e => e.path);
  if (!paths.length) return;
  try {
    const res = await fetch('/api/analyze_cached', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const cached = await res.json();
    for (const [p, info] of Object.entries(cached)) {
      analysisByPath.set(p, info);
    }
  } catch { /* ignore */ }
}

function renderBreadcrumb(parts) {
  if (!fsBreadcrumb) return;
  fsBreadcrumb.innerHTML = '';
  parts.forEach((part, i) => {
    const isLast = i === parts.length - 1;
    if (!isLast) {
      const wrap = document.createElement('div');
      wrap.className = 'fs-bc-node';

      const nav = document.createElement('button');
      nav.type = 'button';
      nav.className = 'breadcrumb-item';
      nav.textContent = part.name || '/';
      nav.addEventListener('click', () => fsNavigate(part.path));

      const ddBtn = document.createElement('button');
      ddBtn.type = 'button';
      ddBtn.className = 'fs-bc-sib-toggle';
      ddBtn.setAttribute('aria-label', 'Соседние папки');
      ddBtn.textContent = '▾';

      const ul = document.createElement('ul');
      ul.className = 'fs-bc-sib-list hidden';

      ddBtn.addEventListener('click', async ev => {
        ev.stopPropagation();
        const wasOpen = !ul.classList.contains('hidden');
        document.querySelectorAll('.fs-bc-sib-list').forEach(u => u.classList.add('hidden'));
        if (wasOpen) return;
        const parentDir = dirnameFs(part.path);
        ul.innerHTML = '<li class="fs-bc-sib-empty">Загрузка…</li>';
        ul.classList.remove('hidden');
        try {
          const r = await fetch('/api/fs/list?path=' + encodeURIComponent(parentDir));
          const d = await r.json();
          const dirs = (d.entries || []).filter(e => e.is_dir).sort((a, b) => a.name.localeCompare(b.name));
          ul.innerHTML = '';
          if (!dirs.length) {
            ul.innerHTML = '<li class="fs-bc-sib-empty">Нет папок</li>';
          } else {
            for (const e of dirs) {
              const li = document.createElement('li');
              const b = document.createElement('button');
              b.type = 'button';
              b.textContent = e.name;
              b.addEventListener('click', () => {
                ul.classList.add('hidden');
                fsNavigate(e.path);
              });
              li.appendChild(b);
              ul.appendChild(li);
            }
          }
        } catch {
          ul.innerHTML = '<li class="fs-bc-sib-empty">Ошибка</li>';
        }
      });

      wrap.appendChild(nav);
      wrap.appendChild(ddBtn);
      wrap.appendChild(ul);
      fsBreadcrumb.appendChild(wrap);
    } else {
      const end = document.createElement('span');
      end.className = 'breadcrumb-item last';
      end.textContent = part.name || '/';
      fsBreadcrumb.appendChild(end);
    }
    if (!isLast) {
      const sep = document.createElement('span');
      sep.className = 'breadcrumb-sep';
      sep.textContent = '›';
      fsBreadcrumb.appendChild(sep);
    }
  });
}

document.addEventListener('click', e => {
  if (!e.target.closest('.fs-bc-node')) {
    document.querySelectorAll('.fs-bc-sib-list').forEach(u => u.classList.add('hidden'));
  }
  ctxMenu.classList.add('hidden');
});

function renderFileList(entries) {
  if (!fsList) return;
  fsList.innerHTML = '';
  if (!entries.length) {
    fsList.innerHTML = '<div class="fs-empty">Папка пуста или фильтр ничего не показал</div>';
    return;
  }

  if (fsViewMode === 'grid') {
    entries.forEach(entry => fsList.appendChild(buildGridCard(entry)));
  } else {
    entries.forEach(entry => fsList.appendChild(buildListRow(entry)));
  }
}

function analysisCells(entry) {
  const audio = isAudioEntry(entry);
  const a = analysisByPath.get(entry.path);
  const bpm = audio && a?.bpm ? `${Math.round(a.bpm)}` : (audio ? '—' : '');
  const key = audio && a?.camelot ? a.camelot : (audio ? '—' : '');
  const dur = audio && a?.duration ? formatDuration(a.duration) : (audio ? '—' : '');
  return { bpm, key, dur };
}

function buildListRow(entry) {
  const row = document.createElement('div');
  const audio = isAudioEntry(entry);
  const a = analysisByPath.get(entry.path);
  const { bpm, key, dur } = analysisCells(entry);
  const dirExtra = entry.is_dir ? dirVisualClass(entry.path) : '';
  row.className = 'fs-entry fs-row-list' + (entry.is_dir ? ' is-dir' : '') + dirExtra + (audio && selectedPaths.has(entry.path) ? ' selected' : '');
  row.dataset.path = entry.path;
  row.dataset.isDir = String(entry.is_dir);
  row.dataset.name = entry.name;

  const icon = entry.is_dir ? '📁' : (audio ? '🎵' : fileIcon(entry.name));
  const checked = audio && selectedPaths.has(entry.path);
  const checkboxHtml = audio
    ? `<input type="checkbox" class="fs-check" data-path="${encodeURIComponent(entry.path)}" ${checked ? 'checked' : ''}/>`
    : '<span class="fs-check-spacer"></span>';

  const starred = isStarred(entry.path);
  const actionsHtml = entry.is_dir
    ? `<button type="button" class="fs-action-btn star-btn ${starred ? 'starred' : ''}" data-action="star" title="Избранное">★</button>`
    : `
      ${audio ? `<button type="button" class="fs-action-btn play" data-action="play" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}">▶</button>` : ''}
      ${audio ? `<button type="button" class="fs-action-btn" data-action="open" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}" data-size="${entry.size || 0}" title="Трек">🎯</button>` : ''}
      ${audio ? `<button type="button" class="fs-action-btn" data-action="send" data-path="${encodeURIComponent(entry.path)}" title="Разделение">⚡</button>` : ''}
      <button type="button" class="fs-action-btn star-btn ${starred ? 'starred' : ''}" data-action="star" title="Избранное">★</button>
    `;

  const waveHtml = audio
    ? `<div class="fs-mini-wave-wrap"><canvas class="fs-mini-wave" width="140" height="22" data-wave-path="${encodeURIComponent(entry.path)}"></canvas></div>`
    : '<span class="fs-col"></span>';

  row.innerHTML = `
    ${checkboxHtml}
    <span class="fs-icon">${icon}</span>
    <span class="fs-name">${escapeHtml(entry.name)}</span>
    <span class="fs-col fs-col-bpm">${audio ? bpm : ''}</span>
    <span class="fs-col fs-col-key">${audio ? key : ''}</span>
    <span class="fs-col fs-col-dur">${audio ? dur : ''}</span>
    <span class="fs-col fs-col-type">${fileTypeLabel(entry.name, entry.is_dir)}</span>
    <span class="fs-col fs-col-size">${entry.is_dir ? '' : formatBytes(entry.size)}</span>
    <span class="fs-col fs-col-date">${formatModified(entry.modified)}</span>
    ${waveHtml}
    <div class="fs-actions">${actionsHtml}</div>
  `;

  wireRow(row, entry, audio);
  if (audio && a?.bpm) {
    const c = row.querySelector('.fs-mini-wave');
    if (c) c.classList.add('fs-mini-wave-visible');
  }
  return row;
}

function buildGridCard(entry) {
  const row = document.createElement('div');
  const audio = isAudioEntry(entry);
  const a = analysisByPath.get(entry.path);
  const { bpm, key, dur } = analysisCells(entry);
  const dirExtra = entry.is_dir ? dirVisualClass(entry.path) : '';
  row.className = 'fs-entry fs-grid-card' + (entry.is_dir ? ' is-dir' : '') + dirExtra + (audio && selectedPaths.has(entry.path) ? ' selected' : '');
  row.dataset.path = entry.path;
  row.dataset.isDir = String(entry.is_dir);
  row.dataset.name = entry.name;

  const icon = entry.is_dir ? '📁' : (audio ? '🎵' : fileIcon(entry.name));
  const checked = audio && selectedPaths.has(entry.path);
  const cb = audio
    ? `<input type="checkbox" class="fs-check" data-path="${encodeURIComponent(entry.path)}" ${checked ? 'checked' : ''}/>`
    : '<span class="fs-check-spacer"></span>';
  const starred = isStarred(entry.path);
  const metaBits = [];
  if (audio && bpm !== '—') metaBits.push(`<span class="fs-chip fs-chip-bpm">${bpm} BPM</span>`);
  if (audio && key !== '—') metaBits.push(`<span class="fs-chip fs-chip-key">${escapeHtml(key)}</span>`);
  if (audio && dur !== '—') metaBits.push(`<span class="fs-chip">${dur}</span>`);

  const waveBlock = audio
    ? `<canvas class="fs-mini-wave fs-grid-wave" width="120" height="24" data-wave-path="${encodeURIComponent(entry.path)}"></canvas>`
    : '';

  row.innerHTML = `
    <div class="fs-grid-top">
      ${cb}
      <div class="fs-grid-actions" style="margin-top:0">
        <button type="button" class="fs-action-btn star-btn ${starred ? 'starred' : ''}" data-action="star" title="Избранное">★</button>
      </div>
    </div>
    <div class="fs-grid-art">${icon}</div>
    <div class="fs-grid-name">${escapeHtml(entry.name)}</div>
    <div class="fs-grid-meta">${metaBits.join('')}</div>
    ${waveBlock ? `<div class="fs-mini-wave-wrap">${waveBlock}</div>` : ''}
    <div class="fs-grid-actions">
      ${audio ? `<button type="button" class="fs-action-btn play" data-action="play" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}">▶</button>` : ''}
      ${audio ? `<button type="button" class="fs-action-btn" data-action="open" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}" data-size="${entry.size || 0}">🎯</button>` : ''}
      ${audio ? `<button type="button" class="fs-action-btn" data-action="send" data-path="${encodeURIComponent(entry.path)}">⚡</button>` : ''}
    </div>
  `;

  wireRow(row, entry, audio);
  if (audio && a?.bpm) {
    const c = row.querySelector('.fs-mini-wave');
    if (c) c.classList.add('fs-mini-wave-visible');
  }
  return row;
}

function drawMiniWave(canvas, peaks) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const n = peaks.length;
  if (!n) return;
  ctx.fillStyle = 'rgba(124, 92, 252, 0.85)';
  const barW = w / n;
  for (let i = 0; i < n; i++) {
    const ph = (peaks[i] || 0) * (h - 2);
    ctx.fillRect(i * barW, h - ph, Math.max(1, barW - 0.5), ph);
  }
}

async function loadPeaksForCanvas(canvas, path) {
  const cached = peaksCache.get(path);
  if (cached) {
    drawMiniWave(canvas, cached);
    canvas.classList.add('fs-mini-wave-visible');
    return;
  }
  const prev = waveAbortByPath.get(path);
  if (prev) prev.abort();
  const ac = new AbortController();
  waveAbortByPath.set(path, ac);
  const run = _waveQueue.then(async () => {
    if (ac.signal.aborted) return;
    try {
      const r = await fetch(`/api/waveform_peaks?n=72&path=${encodeURIComponent(path)}`, { signal: ac.signal });
      const data = await r.json();
      if (data.error || !Array.isArray(data.peaks) || !data.peaks.length) return;
      peaksCache.set(path, data.peaks);
      drawMiniWave(canvas, data.peaks);
      canvas.classList.add('fs-mini-wave-visible');
    } catch {
      /* aborted */
    } finally {
      waveAbortByPath.delete(path);
    }
  });
  _waveQueue = run.catch(() => {});
  return run;
}

function wireRow(row, entry, audio) {
  const cb = row.querySelector('.fs-check');
  if (cb) {
    cb.addEventListener('click', e => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) selectedPaths.add(entry.path);
      else selectedPaths.delete(entry.path);
      row.classList.toggle('selected', cb.checked);
      const list = getDisplayedAudioList();
      const idx = list.findIndex((x) => x.path === entry.path);
      if (idx >= 0) fsSelectionAnchorIdx = idx;
      updateSelectionUI();
    });
  }

  row.addEventListener('dblclick', () => {
    if (entry.is_dir) fsNavigate(entry.path);
    else if (audio) openTrackView(entry);
  });

  row.addEventListener('click', e => {
    if (e.target.closest('.fs-check')) return;
    const btn = e.target.closest('[data-action]');
    if (btn) {
      e.stopPropagation();
      const action = btn.dataset.action;
      if (action === 'star') {
        toggleStarPath(entry.path);
        return;
      }
      const path = decodeURIComponent(btn.dataset.path || '');
      const name = btn.dataset.name ? decodeURIComponent(btn.dataset.name) : '';
      const size = parseInt(btn.dataset.size || '0', 10);
      if (action === 'play') fsPlayFile(path, name);
      if (action === 'open') openTrackView({ path, name, size });
      if (action === 'send') fsSendToSplitter(path);
      return;
    }
    if (audio) handleAudioRowSelectClick(e, entry);
  });

  row.addEventListener('contextmenu', e => {
    e.preventDefault();
    showCtxMenu(e.clientX, e.clientY, entry);
  });

  if (audio) {
    row.addEventListener('mouseenter', () => {
      const c = row.querySelector('canvas[data-wave-path]');
      if (!c) return;
      const p = decodeURIComponent(c.dataset.wavePath);
      loadPeaksForCanvas(c, p);
    });
  }
}

function toggleSelectAll(on) {
  const audio = getAudioEntries(getDisplayEntries());
  audio.forEach(e => {
    if (on) selectedPaths.add(e.path);
    else selectedPaths.delete(e.path);
  });
  fsSelectionAnchorIdx = on && audio.length ? 0 : -1;
  fsList.querySelectorAll('.fs-check').forEach(cb => { cb.checked = on; });
  fsList.querySelectorAll('.fs-entry').forEach(row => {
    if (row.querySelector('.fs-check')) row.classList.toggle('selected', on);
  });
  updateSelectionUI();
}

export function getSelectedTracks() {
  return getAudioEntries()
    .filter(e => selectedPaths.has(e.path))
    .map(e => ({ path: e.path, name: e.name }));
}

async function _openCompatWithSelection() {
  const sel = getSelectedTracks();
  if (sel.length < 2) {
    alert('Отметьте минимум 2 трека галочками');
    return;
  }
  const compat = await import('./compatible.js');
  compat.addTracks(sel);
  const nav = await import('./nav.js');
  nav.showPanel('compatible');
}

function updateSelectionUI() {
  const n = selectedPaths.size;
  const audioCount = getAudioEntries(getDisplayEntries()).length;
  if (fsSelectedCount) {
    fsSelectedCount.textContent = n === 0 ? '0 выбрано' : `Выбрано: ${n}`;
  }
  if (fsAnalyzeSelected) fsAnalyzeSelected.disabled = n === 0 || analyzeRunning;
  const compatBtn = document.getElementById('fsCompatSelected');
  if (compatBtn) compatBtn.disabled = n < 2;
  if (fsSelectAll) {
    fsSelectAll.checked = audioCount > 0 && n === audioCount;
    fsSelectAll.indeterminate = n > 0 && n < audioCount;
  }
}

function _setRowAnalysis(path, data, state) {
  const row = [...fsList.querySelectorAll('.fs-entry')].find(r => r.dataset.path === path);
  if (!row) return;
  const bpmEl = row.querySelector('.fs-col-bpm');
  const keyEl = row.querySelector('.fs-col-key');
  const durEl = row.querySelector('.fs-col-dur');
  if (state === 'analyzing') {
    if (bpmEl) bpmEl.innerHTML = '<span class="fs-analyze-spin"></span>';
    if (keyEl) keyEl.textContent = '';
    return;
  }
  if (state === 'error') {
    if (bpmEl) bpmEl.textContent = 'ошибка';
    if (keyEl) keyEl.textContent = '';
    return;
  }
  if (data) {
    if (bpmEl) bpmEl.textContent = `${Math.round(data.bpm)}`;
    if (keyEl) keyEl.textContent = data.camelot || '?';
    if (durEl && data.duration) durEl.textContent = formatDuration(data.duration);
    const wave = row.querySelector('.fs-mini-wave');
    if (wave) wave.classList.add('fs-mini-wave-visible');
  }
}

async function analyzeSelected() {
  if (analyzeRunning || selectedPaths.size === 0) return;
  const paths = [...selectedPaths];
  analyzeRunning = true;
  fsAnalyzeSelected.disabled = true;
  let done = 0;
  const total = paths.length;

  for (const path of paths) {
    const name = path.split(/[/\\]/).pop();
    const cached = analysisByPath.get(path);
    if (cached?.bpm) {
      _setRowAnalysis(path, cached, 'done');
      done++;
      fsAnalyzeProgress.textContent = `${name} — из кэша (${done}/${total})`;
      await _yieldUI();
      continue;
    }
    fsAnalyzeProgress.textContent = `Анализ: ${name} (${done + 1}/${total})…`;
    _setRowAnalysis(path, null, 'analyzing');
    await _yieldUI();
    try {
      const res = await fetch('/api/analyze?path=' + encodeURIComponent(path) + '&fast=1');
      const d = await res.json();
      if (d.error) throw new Error(d.error);
      analysisByPath.set(path, d);
      _setRowAnalysis(path, d, 'done');
      fsAnalyzeProgress.textContent = `✓ ${name} — ${Math.round(d.bpm)} BPM · ${d.camelot || '?'}`;
    } catch {
      _setRowAnalysis(path, null, 'error');
      fsAnalyzeProgress.textContent = `✗ ${name}`;
    }
    done++;
    await _yieldUI();
  }

  fsAnalyzeProgress.textContent = `Готово: ${done} из ${total}`;
  analyzeRunning = false;
  updateSelectionUI();
  refreshFilesView();
  setTimeout(() => {
    if (!analyzeRunning) fsAnalyzeProgress.textContent = '';
  }, 4000);
}

function fsGoUp() {
  if (!fsCurrentPath) return;
  const parent = fsCurrentPath.split('/').slice(0, -1).join('/') || '/';
  fsNavigate(parent);
}

async function fsMkdir() {
  const name = prompt('Название новой папки:');
  if (!name) return;
  await fetch('/api/fs/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: fsCurrentPath + '/' + name }),
  });
  fsNavigate(fsCurrentPath);
}

function fsPlayFile(path, name) { loadAndPlay(path, name, null); }

function fsSendToSplitter(path) {
  showPanel('stems');
  setFile(path);
}

async function openTrackView(entry) {
  if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('files_open_mode') === 'hotcues') {
    sessionStorage.removeItem('files_open_mode');
    const { openHotCuesForFile } = await import('./hotCuesPanel.js');
    await openHotCuesForFile({ path: entry.path, name: entry.name, size: entry.size || 0 });
    return;
  }
  const { openTrackView: _open } = await import('./trackView.js');
  _open({ path: entry.path, name: entry.name, size: entry.size || 0 });
  showPanel('track');
}

function showCtxMenu(x, y, entry) {
  ctxTarget = entry;
  const isAudio = isAudioEntry(entry);
  const starBtn = document.getElementById('ctxStar');
  document.getElementById('ctxOpen').style.display = isAudio ? '' : 'none';
  document.getElementById('ctxPlay').style.display = isAudio ? '' : 'none';
  document.getElementById('ctxSend').style.display = isAudio ? '' : 'none';
  if (starBtn) {
    starBtn.style.display = '';
    starBtn.textContent = isStarred(entry.path) ? '★ Убрать из избранного' : '⭐ В избранное';
  }
  ctxMenu.style.left = `${x}px`;
  ctxMenu.style.top = `${y}px`;
  ctxMenu.classList.remove('hidden');
}

document.getElementById('ctxOpen').addEventListener('click', () => {
  if (ctxTarget) openTrackView(ctxTarget);
});
document.getElementById('ctxPlay').addEventListener('click', () => {
  if (ctxTarget && isAudioEntry(ctxTarget)) fsPlayFile(ctxTarget.path, ctxTarget.name);
});
document.getElementById('ctxSend').addEventListener('click', () => {
  if (ctxTarget) fsSendToSplitter(ctxTarget.path);
});
document.getElementById('ctxStar')?.addEventListener('click', () => {
  if (!ctxTarget) return;
  toggleStarPath(ctxTarget.path);
});
document.getElementById('ctxRename').addEventListener('click', async () => {
  if (!ctxTarget) return;
  const newName = prompt('Новое имя:', ctxTarget.name);
  if (!newName || newName === ctxTarget.name) return;
  await fetch('/api/fs/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: ctxTarget.path, new_name: newName }),
  });
  fsNavigate(fsCurrentPath);
});
document.getElementById('ctxCopyPath').addEventListener('click', () => {
  if (ctxTarget) navigator.clipboard.writeText(ctxTarget.path);
});
document.getElementById('ctxDelete').addEventListener('click', async () => {
  if (!ctxTarget) return;
  if (!confirm(`Удалить "${ctxTarget.name}"?`)) return;
  await fetch('/api/fs/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: ctxTarget.path }),
  });
  fsNavigate(fsCurrentPath);
});

function fileIcon(name) {
  if (/\.(jpg|jpeg|png|gif|webp|svg)$/i.test(name)) return '🖼';
  if (/\.(pdf)$/i.test(name)) return '📄';
  if (/\.(zip|rar|tar|gz)$/i.test(name)) return '📦';
  if (/\.(py|js|ts|html|css|json)$/i.test(name)) return '📝';
  if (/\.(mp4|mov|avi|mkv)$/i.test(name)) return '🎬';
  return '📄';
}

function formatBytes(bytes) {
  if (bytes == null || bytes === '') return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Выбор папки в модальном браузере → раздел «Файлы» и переход в каталог. */
export async function importFolderToFiles() {
  openFolderPicker(async (path) => {
    if (!path) return;
    const { showPanel } = await import('./nav.js');
    showPanel('files');
    await fsNavigate(path);
  });
}
