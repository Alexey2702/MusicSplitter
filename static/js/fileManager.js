// ── File Manager Panel ──
import { loadAndPlay } from './player.js';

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
const analysisByPath = new Map();
let analyzeRunning = false;

const fsList            = document.getElementById('fsList');
const fsBreadcrumb      = document.getElementById('fsBreadcrumb');
const ctxMenu           = document.getElementById('ctxMenu');
const fsSelectAll       = document.getElementById('fsSelectAll');
const fsSelectedCount   = document.getElementById('fsSelectedCount');
const fsAnalyzeSelected = document.getElementById('fsAnalyzeSelected');
const fsAnalyzeProgress = document.getElementById('fsAnalyzeProgress');

const AUDIO_RE = /\.(mp3|wav|flac|aiff|aif|m4a|ogg|opus)$/i;

function _yieldUI() {
  return new Promise(r => requestAnimationFrame(r));
}

document.getElementById('fsHome').addEventListener('click', () => fsNavigate(null));
document.getElementById('fsUp').addEventListener('click', fsGoUp);
document.getElementById('fsMkdir').addEventListener('click', fsMkdir);
fsSelectAll?.addEventListener('change', () => toggleSelectAll(fsSelectAll.checked));
fsAnalyzeSelected?.addEventListener('click', analyzeSelected);
document.getElementById('fsCompatSelected')?.addEventListener('click', _openCompatWithSelection);

export async function fsNavigate(path) {
  const url  = '/api/fs/list' + (path ? '?path=' + encodeURIComponent(path) : '');
  const res  = await fetch(url);
  const data = await res.json();
  if (data.error) return;

  fsCurrentPath = data.path;
  currentEntries = data.entries;
  selectedPaths.clear();
  fsSelectAll.checked = false;
  updateSelectionUI();

  fsBreadcrumb.innerHTML = '';
  data.breadcrumb.forEach((part, i) => {
    const span = document.createElement('span');
    span.className = 'breadcrumb-item' + (i === data.breadcrumb.length - 1 ? ' last' : '');
    span.textContent = part.name || '/';
    if (i < data.breadcrumb.length - 1) span.addEventListener('click', () => fsNavigate(part.path));
    fsBreadcrumb.appendChild(span);
    if (i < data.breadcrumb.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'breadcrumb-sep';
      sep.textContent = '›';
      fsBreadcrumb.appendChild(sep);
    }
  });

  await _preloadCachedAnalysis(data.entries);
  renderFileList(data.entries);
}

function isAudioEntry(entry) {
  return !entry.is_dir && AUDIO_RE.test(entry.name);
}

function getAudioEntries(entries = currentEntries) {
  return entries.filter(isAudioEntry);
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
    for (const [path, info] of Object.entries(cached)) {
      analysisByPath.set(path, info);
    }
  } catch { /* ignore */ }
}

function renderFileList(entries) {
  fsList.innerHTML = '';
  if (!entries.length) {
    fsList.innerHTML = '<div class="fs-empty">Папка пуста</div>';
    return;
  }

  entries.forEach(entry => {
    const row = document.createElement('div');
    const audio = isAudioEntry(entry);
    row.className = 'fs-entry' + (entry.is_dir ? ' is-dir' : '') + (audio && selectedPaths.has(entry.path) ? ' selected' : '');
    row.dataset.path  = entry.path;
    row.dataset.isDir = entry.is_dir;
    row.dataset.name  = entry.name;

    const icon = entry.is_dir ? '📁' : (audio ? '🎵' : fileIcon(entry.name));
    const checked = audio && selectedPaths.has(entry.path);
    const analysis = analysisByPath.get(entry.path);
    const analysisHtml = analysis
      ? `<span class="fs-analysis"><span class="fs-bpm">${Math.round(analysis.bpm)} BPM</span><span class="fs-key">${analysis.camelot || '?'}</span></span>`
      : (audio ? '<span class="fs-analysis pending"></span>' : '');

    const checkboxHtml = audio
      ? `<input type="checkbox" class="fs-check" data-path="${encodeURIComponent(entry.path)}" ${checked ? 'checked' : ''}/>`
      : '<span class="fs-check-spacer"></span>';

    const actionsHtml = entry.is_dir ? '' : `
      ${audio ? `<button class="fs-action-btn play" data-action="play" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}">▶</button>` : ''}
      ${audio ? `<button class="fs-action-btn" data-action="open" data-path="${encodeURIComponent(entry.path)}" data-name="${encodeURIComponent(entry.name)}" data-size="${entry.size || 0}" title="Открыть трек">↗</button>` : ''}
      ${audio ? `<button class="fs-action-btn" data-action="send" data-path="${encodeURIComponent(entry.path)}">⚡</button>` : ''}
    `;

    row.innerHTML = `
      ${checkboxHtml}
      <span class="fs-icon">${icon}</span>
      <span class="fs-name">${entry.name}</span>
      ${analysisHtml}
      <span class="fs-size">${entry.is_dir ? '' : formatBytes(entry.size)}</span>
      <div class="fs-actions">${actionsHtml}</div>
    `;

    const cb = row.querySelector('.fs-check');
    if (cb) {
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) selectedPaths.add(entry.path);
        else selectedPaths.delete(entry.path);
        row.classList.toggle('selected', cb.checked);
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
      if (!btn) return;
      e.stopPropagation();
      const action = btn.dataset.action;
      const path   = decodeURIComponent(btn.dataset.path);
      const name   = btn.dataset.name ? decodeURIComponent(btn.dataset.name) : '';
      const size   = parseInt(btn.dataset.size || '0');
      if (action === 'play') fsPlayFile(path, name);
      if (action === 'open') openTrackView({ path, name, size });
      if (action === 'send') fsSendToSplitter(path);
    });
    row.addEventListener('contextmenu', e => { e.preventDefault(); showCtxMenu(e.clientX, e.clientY, entry); });
    fsList.appendChild(row);
  });
}

function toggleSelectAll(on) {
  const audio = getAudioEntries();
  audio.forEach(e => {
    if (on) selectedPaths.add(e.path);
    else selectedPaths.delete(e.path);
  });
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
  const audioCount = getAudioEntries().length;
  fsSelectedCount.textContent = n === 0 ? '0 выбрано' : `Выбрано: ${n}`;
  fsAnalyzeSelected.disabled = n === 0 || analyzeRunning;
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
  let el = row.querySelector('.fs-analysis');
  if (!el) {
    el = document.createElement('span');
    el.className = 'fs-analysis';
    row.querySelector('.fs-name')?.after(el);
  }
  el.classList.remove('pending', 'analyzing', 'error');
  if (state === 'analyzing') {
    el.classList.add('analyzing');
    el.innerHTML = '<span class="fs-analyze-spin"></span>';
    return;
  }
  if (state === 'error') {
    el.classList.add('error');
    el.textContent = 'ошибка';
    return;
  }
  if (data) {
    el.innerHTML = `<span class="fs-bpm">${Math.round(data.bpm)} BPM</span><span class="fs-key">${data.camelot || '?'}</span>`;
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
      const res  = await fetch('/api/analyze?path=' + encodeURIComponent(path) + '&fast=1');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      analysisByPath.set(path, data);
      _setRowAnalysis(path, data, 'done');
      fsAnalyzeProgress.textContent = `✓ ${name} — ${Math.round(data.bpm)} BPM · ${data.camelot || '?'}`;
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
    body: JSON.stringify({ path: fsCurrentPath + '/' + name })
  });
  fsNavigate(fsCurrentPath);
}

function fsPlayFile(path, name) { loadAndPlay(path, name, null); }

function fsSendToSplitter(path) {
  showPanel('stems');
  setFile(path);
}

async function openTrackView(entry) {
  const { openTrackView: _open } = await import('./trackView.js');
  _open({ path: entry.path, name: entry.name, size: entry.size || 0 });
  showPanel('track');
}

function showCtxMenu(x, y, entry) {
  ctxTarget = entry;
  const isAudio = isAudioEntry(entry);
  document.getElementById('ctxOpen').style.display   = isAudio ? '' : 'none';
  document.getElementById('ctxPlay').style.display   = isAudio ? '' : 'none';
  document.getElementById('ctxSend').style.display   = isAudio ? '' : 'none';
  ctxMenu.style.left = x + 'px';
  ctxMenu.style.top  = y + 'px';
  ctxMenu.classList.remove('hidden');
}

document.addEventListener('click', () => ctxMenu.classList.add('hidden'));

document.getElementById('ctxOpen').addEventListener('click', () => {
  if (ctxTarget) openTrackView(ctxTarget);
});
document.getElementById('ctxSend').addEventListener('click', () => {
  if (ctxTarget) fsSendToSplitter(ctxTarget.path);
});
document.getElementById('ctxRename').addEventListener('click', async () => {
  if (!ctxTarget) return;
  const newName = prompt('Новое имя:', ctxTarget.name);
  if (!newName || newName === ctxTarget.name) return;
  await fetch('/api/fs/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: ctxTarget.path, new_name: newName })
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
    body: JSON.stringify({ path: ctxTarget.path })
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
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}
