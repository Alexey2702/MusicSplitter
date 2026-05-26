// ── Режим BPM & Key: плоский список аудио в папке + анализ ──
import { loadAndPlay } from './player.js';
import { openFolderPicker } from './filePicker.js';

const LAST_ROOT_KEY = 'musicai_bpm_last_root';

let rootPath = null;
let files = [];
const selected = new Map();
/** Индекс в sortedFiles() для Shift+клик. */
let bpmSelectionAnchorIdx = -1;
const analysisByPath = new Map();
let sortMode = 'name';
let analyzeRunning = false;
let _uiReady = false;

const bpmEmpty = document.getElementById('bpmEmpty');
const bpmWorkspace = document.getElementById('bpmWorkspace');
const bpmRootLabel = document.getElementById('bpmRootLabel');
const bpmTableBody = document.getElementById('bpmTableBody');
const bpmSelectAll = document.getElementById('bpmSelectAll');
const bpmAnalyze = document.getElementById('bpmAnalyze');
const bpmCompat = document.getElementById('bpmCompat');
const bpmProgress = document.getElementById('bpmProgress');
const bpmSort = document.getElementById('bpmSort');

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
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
  return d.toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function rowBpm(f) {
  const a = analysisByPath.get(f.path);
  return a?.bpm != null ? Number(a.bpm) : null;
}

function rowKey(f) {
  const a = analysisByPath.get(f.path);
  return (a?.camelot || '\uFFFF').toUpperCase();
}

function syncBpmRowsWithSelection() {
  if (!bpmTableBody) return;
  bpmTableBody.querySelectorAll('.bpm-row').forEach((row) => {
    const p = row.dataset.path;
    const cb = row.querySelector('.bpm-check');
    if (!cb || !p) return;
    const on = selected.has(p);
    cb.checked = on;
    row.classList.toggle('selected', on);
  });
  updateSelectionUI();
}

/** Клик по строке (не по галочке/кнопкам): как в разделе «Файлы». */
function handleBpmRowSelectClick(e, path) {
  const list = sortedFiles();
  const idx = list.findIndex((f) => f.path === path);
  if (idx < 0) return;
  e.preventDefault();

  if (e.metaKey || e.ctrlKey) {
    if (selected.has(path)) selected.delete(path);
    else selected.set(path, true);
    bpmSelectionAnchorIdx = idx;
  } else if (e.shiftKey) {
    let a = bpmSelectionAnchorIdx;
    if (a < 0) a = idx;
    const lo = Math.min(a, idx);
    const hi = Math.max(a, idx);
    selected.clear();
    for (let i = lo; i <= hi; i++) selected.set(list[i].path, true);
  } else {
    selected.clear();
    selected.set(path, true);
    bpmSelectionAnchorIdx = idx;
  }
  syncBpmRowsWithSelection();
}

function sortedFiles() {
  const arr = [...files];
  const nameCmp = (a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base' });
  const cmp = {
    name: nameCmp,
    name_desc: (a, b) => nameCmp(b, a),
    bpm_asc: (a, b) => {
      const x = rowBpm(a);
      const y = rowBpm(b);
      if (x == null && y == null) return nameCmp(a, b);
      if (x == null) return 1;
      if (y == null) return -1;
      return x - y || nameCmp(a, b);
    },
    bpm_desc: (a, b) => {
      const x = rowBpm(a);
      const y = rowBpm(b);
      if (x == null && y == null) return nameCmp(a, b);
      if (x == null) return 1;
      if (y == null) return -1;
      return y - x || nameCmp(a, b);
    },
    key: (a, b) => rowKey(a).localeCompare(rowKey(b)) || nameCmp(a, b),
    date_desc: (a, b) => (b.modified || 0) - (a.modified || 0) || nameCmp(a, b),
    date_asc: (a, b) => (a.modified || 0) - (b.modified || 0) || nameCmp(a, b),
  }[sortMode] || nameCmp;
  arr.sort(cmp);
  return arr;
}

function updateChrome() {
  if (!rootPath) {
    bpmEmpty?.classList.remove('hidden');
    bpmWorkspace?.classList.add('hidden');
    return;
  }
  bpmEmpty?.classList.add('hidden');
  bpmWorkspace?.classList.remove('hidden');
  if (bpmRootLabel) {
    bpmRootLabel.textContent = rootPath;
    bpmRootLabel.title = rootPath;
  }
}

async function preloadCached() {
  const paths = files.map(f => f.path);
  if (!paths.length) return;
  try {
    const res = await fetch('/api/analyze_cached', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json();
    for (const [p, info] of Object.entries(data)) {
      analysisByPath.set(p, info);
    }
  } catch { /* ignore */ }
}

export async function setBpmFolder(path, persist = true) {
  if (!path) return;
  rootPath = path;
  if (persist) sessionStorage.setItem(LAST_ROOT_KEY, path);
  const res = await fetch('/api/bpm_scan?path=' + encodeURIComponent(path));
  const data = await res.json();
  if (data.error) {
    if (bpmProgress) bpmProgress.textContent = '⚠️ ' + data.error;
    files = [];
    selected.clear();
    bpmSelectionAnchorIdx = -1;
    renderTable();
    updateChrome();
    return;
  }
  rootPath = data.root;
  files = data.files || [];
  selected.clear();
  bpmSelectionAnchorIdx = -1;
  if (bpmSelectAll) bpmSelectAll.checked = false;
  if (bpmProgress) {
    bpmProgress.textContent = files.length ? `Найдено файлов: ${files.length}` : 'В папке нет поддерживаемых аудио';
  }
  await preloadCached();
  renderTable();
  updateChrome();
}

function renderTable() {
  if (!bpmTableBody) return;
  if (!files.length) {
    bpmTableBody.innerHTML = '<div class="bpm-empty-list">Нет аудиофайлов в этой папке (mp3, wav, flac, m4a…).</div>';
    updateSelectionUI();
    return;
  }

  const rows = sortedFiles();
  bpmTableBody.innerHTML = rows.map(f => {
    const a = analysisByPath.get(f.path);
    const bpm = a?.bpm != null ? String(Math.round(a.bpm)) : '—';
    const key = a?.camelot || '—';
    const dur = formatDuration(a?.duration);
    const en = a?.energy != null ? Math.min(100, Math.max(0, a.energy)) : null;
    const energyCell = en != null
      ? `<div style="display:flex;flex-direction:column;gap:3px;min-width:0"><div class="bpm-energy-wrap"><div class="bpm-energy-bar" style="width:${en}%"></div></div><span class="bpm-mono" style="font-size:10px;color:var(--text3)">${en}%</span></div>`
      : '<span class="bpm-date">—</span>';
    const chk = selected.has(f.path) ? 'checked' : '';
    const selCls = selected.has(f.path) ? ' selected' : '';
    const analyzing = a?.analyzing;
    const bpmCell = analyzing ? '<span class="bpm-spin"></span>' : `<span class="bpm-bpm bpm-mono">${escapeHtml(bpm)}</span>`;

    return `
      <div class="bpm-row${selCls}" data-path="${escapeHtml(f.path)}">
        <input type="checkbox" class="bpm-check" data-path="${escapeHtml(f.path)}" ${chk}/>
        <span class="bpm-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        ${bpmCell}
        <span class="bpm-key">${escapeHtml(key)}</span>
        <span class="bpm-dur bpm-mono">${escapeHtml(dur)}</span>
        ${energyCell}
        <span class="bpm-size bpm-mono">${formatBytes(f.size)}</span>
        <span class="bpm-date">${escapeHtml(formatModified(f.modified))}</span>
        <div class="bpm-actions">
          <button type="button" class="bpm-act play" data-act="play" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}">▶</button>
          <button type="button" class="bpm-act" data-act="open" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}" data-size="${f.size || 0}">↗</button>
        </div>
      </div>`;
  }).join('');

  bpmTableBody.querySelectorAll('.bpm-check').forEach(cb => {
    cb.addEventListener('click', e => e.stopPropagation());
    cb.addEventListener('change', () => {
      const p = cb.dataset.path;
      if (cb.checked) selected.set(p, true);
      else selected.delete(p);
      cb.closest('.bpm-row')?.classList.toggle('selected', cb.checked);
      const idx = sortedFiles().findIndex((f) => f.path === p);
      if (idx >= 0) bpmSelectionAnchorIdx = idx;
      updateSelectionUI();
    });
  });

  bpmTableBody.querySelectorAll('.bpm-act').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const act = btn.dataset.act;
      const path = btn.dataset.path;
      const name = btn.dataset.name || '';
      const size = parseInt(btn.dataset.size || '0', 10);
      if (act === 'play') loadAndPlay(path, name, null);
      if (act === 'open') {
        import('./trackView.js').then(m => {
          m.openTrackView({ path, name, size });
          import('./nav.js').then(n => n.showPanel('track'));
        });
      }
    });
  });

  updateSelectionUI();
}

function updateSelectionUI() {
  const n = selected.size;
  if (bpmAnalyze) bpmAnalyze.disabled = n === 0 || analyzeRunning;
  if (bpmCompat) bpmCompat.disabled = n < 2;
  const audioN = files.length;
  if (bpmSelectAll) {
    bpmSelectAll.checked = audioN > 0 && n === audioN;
    bpmSelectAll.indeterminate = n > 0 && n < audioN;
  }
}

function toggleSelectAll(on) {
  if (on) files.forEach(f => selected.set(f.path, true));
  else selected.clear();
  bpmSelectionAnchorIdx = on && files.length ? 0 : -1;
  renderTable();
}

function _setRowAnalyzing(path, on) {
  const cur = analysisByPath.get(path) || {};
  if (on) {
    analysisByPath.set(path, { ...cur, analyzing: true });
  } else {
    const { analyzing: _a, ...rest } = cur;
    analysisByPath.set(path, rest);
  }
  renderTable();
}

async function analyzeSelected() {
  if (analyzeRunning || selected.size === 0) return;
  const paths = [...selected.keys()];
  analyzeRunning = true;
  if (bpmAnalyze) bpmAnalyze.disabled = true;
  let done = 0;
  for (const path of paths) {
    const name = path.split(/[/\\]/).pop();
    const cached = analysisByPath.get(path);
    if (cached?.bpm && !cached.analyzing) {
      done++;
      if (bpmProgress) bpmProgress.textContent = `${name} — кэш (${done}/${paths.length})`;
      continue;
    }
    _setRowAnalyzing(path, true);
    if (bpmProgress) bpmProgress.textContent = `Анализ: ${name} (${done + 1}/${paths.length})…`;
    await new Promise(r => requestAnimationFrame(r));
    try {
      const res = await fetch('/api/analyze?path=' + encodeURIComponent(path) + '&fast=1');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      analysisByPath.set(path, data);
      if (bpmProgress) bpmProgress.textContent = `✓ ${name}`;
    } catch {
      analysisByPath.set(path, { bpm: null, camelot: '?', error: true });
      if (bpmProgress) bpmProgress.textContent = `✗ ${name}`;
    }
    done++;
  }
  analyzeRunning = false;
  if (bpmProgress) bpmProgress.textContent = `Готово: ${done} треков`;
  renderTable();
  import('./dashboardActivity.js').then(m => {
    paths.forEach(p => m.logDashboardActivity(p, 'analyze'));
  });
}

function wireUi() {
  if (_uiReady) return;
  _uiReady = true;

  const pick = () => {
    openFolderPicker((path) => setBpmFolder(path));
  };

  document.getElementById('bpmPickFolder')?.addEventListener('click', pick);
  document.getElementById('bpmPickFolder2')?.addEventListener('click', pick);

  document.getElementById('bpmUseMusic')?.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/fs/quick_paths');
      const q = await r.json();
      if (q.music) await setBpmFolder(q.music);
    } catch {
      if (bpmProgress) bpmProgress.textContent = 'Не удалось получить путь «Музыка»';
    }
  });

  document.getElementById('bpmGoFiles')?.addEventListener('click', async () => {
    const { showPanel } = await import('./nav.js');
    showPanel('files');
  });

  document.getElementById('bpmRefresh')?.addEventListener('click', () => {
    if (rootPath) setBpmFolder(rootPath, false);
  });

  if (bpmSort) sortMode = bpmSort.value || 'name';
  bpmSort?.addEventListener('change', () => {
    sortMode = bpmSort.value || 'name';
    renderTable();
  });

  bpmSelectAll?.addEventListener('change', () => toggleSelectAll(bpmSelectAll.checked));

  bpmTableBody?.addEventListener('click', (e) => {
    const row = e.target.closest('.bpm-row');
    if (!row) return;
    if (e.target.closest('.bpm-check')) return;
    if (e.target.closest('.bpm-act')) return;
    const path = row.dataset.path;
    if (!path) return;
    handleBpmRowSelectClick(e, path);
  });

  bpmAnalyze?.addEventListener('click', analyzeSelected);

  bpmCompat?.addEventListener('click', async () => {
    const tracks = [...selected.keys()].map(p => {
      const f = files.find(x => x.path === p);
      return { path: p, name: f?.name || p.split(/[/\\]/).pop() };
    });
    if (tracks.length < 2) return;
    const compat = await import('./compatible.js');
    compat.addTracks(tracks);
    const { showPanel } = await import('./nav.js');
    showPanel('compatible');
  });
}

export async function onBpmPanelShow() {
  wireUi();
  const last = sessionStorage.getItem(LAST_ROOT_KEY);
  if (last && (!rootPath || rootPath !== last)) {
    await setBpmFolder(last, false);
  } else if (rootPath) {
    await setBpmFolder(rootPath, false);
  } else {
    updateChrome();
  }
}
