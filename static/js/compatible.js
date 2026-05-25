// ── Совместимость между выбранными треками (Camelot + BPM) ──
import { getCurrentStemPath, loadAndPlay, setPlaylist, playPlaylistFrom, playSnippet } from './player.js';

const CAMELOT_ORDER = [
  '1A', '2A', '3A', '4A', '5A', '6A', '7A', '8A', '9A', '10A', '11A', '12A',
  '1B', '2B', '3B', '4B', '5B', '6B', '7B', '8B', '9B', '10B', '11B', '12B',
];
const AUDIO_RE = /\.(mp3|wav|flac|aiff|aif|m4a|ogg|opus)$/i;
const MAX_PAIRS_SHOW = 80;

let trackPool = [];
let runGen = 0;
let running = false;
let lastPairs = [];
let lastAnalyzed = [];
let currentPlaylist = [];
let playlistStartPath = null;
let allCompatPairs = [];
let pairFilterMode = 'all';
let camelotCenterPath = null;
let _autoCompatTimer = null;
let _pairWaveTimer = null;
let _lastPlayForHit = null;
/** Отмена параллельных waveform fetch — иначе лавина запросов + librosa в потоках → bus error на macOS */
let _pairWaveFetchCtrl = null;

const PEAK_N = 200;
const _peakCache = new Map();
const PEAK_CACHE_MAX = 40;

const PAIR_HIT_STORAGE = 'musicai_compat_pair_hits_v1';

const PAIR_FILTER_LABELS = {
  all: 'Все',
  harmony: 'Идеальная гармония',
  bpm: 'Лучшие по BPM',
  extreme: 'Экстремальный BPM',
};

const $ = id => document.getElementById(id);

function _syncPairFilterLabel() {
  const el = $('compatPairFilterLabel');
  if (el) el.textContent = PAIR_FILTER_LABELS[pairFilterMode] || pairFilterMode;
}

function _status(msg) {
  const el = $('compatStatus');
  if (el) el.textContent = msg;
}

function _setSearchDisabled() {
  const btn = $('compatSearch');
  if (!btn) return;
  const n = trackPool.filter(t => t.enabled).length;
  btn.disabled = running || n < 2;
  btn.title = n < 2 ? 'Сначала добавьте минимум 2 трека в список' : '';
}

function _yieldUI() {
  return new Promise(r => requestAnimationFrame(r));
}

export function compatibleKeys(camelot) {
  if (!camelot || camelot === '?') return new Set();
  const num = parseInt(camelot.slice(0, -1), 10);
  const letter = camelot.slice(-1).toUpperCase();
  if (Number.isNaN(num) || !'AB'.includes(letter)) return new Set();
  const codes = new Set([camelot]);
  for (const d of [-1, 1]) {
    codes.add(`${((num - 1 + d + 12) % 12) + 1}${letter}`);
  }
  codes.add(`${num}${letter === 'A' ? 'B' : 'A'}`);
  return codes;
}

function pairCompatible(a, b, bpmPct) {
  if (!compatibleKeys(a.camelot).has(b.camelot)) return false;
  const avg = (a.bpm + b.bpm) / 2;
  return Math.abs(a.bpm - b.bpm) / avg <= bpmPct / 100;
}

function matchLabel(a, b) {
  if (a.camelot === b.camelot) return 'Та же';
  if (a.camelot.slice(0, -1) === b.camelot.slice(0, -1)) return 'Relative';
  return '±1';
}

function transitionScore(a, b, bpmPct) {
  if (!pairCompatible(a, b, bpmPct)) return -1;
  let s = 50;
  if (a.camelot === b.camelot) s = 100;
  else if (a.camelot.slice(0, -1) === b.camelot.slice(0, -1)) s = 85;
  else s = 70;
  s -= Math.abs(a.bpm - b.bpm) * 3;
  return s;
}

function largestCompatibleGroup(tracks, bpmPct) {
  const n = tracks.length;
  if (n <= 1) return tracks.slice();
  const adj = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (pairCompatible(tracks[i], tracks[j], bpmPct)) {
        adj[i].push(j);
        adj[j].push(i);
      }
    }
  }
  let best = [];
  const seen = new Set();
  for (let start = 0; start < n; start++) {
    if (seen.has(start)) continue;
    const comp = [];
    const q = [start];
    seen.add(start);
    while (q.length) {
      const u = q.shift();
      comp.push(u);
      for (const v of adj[u]) {
        if (!seen.has(v)) { seen.add(v); q.push(v); }
      }
    }
    if (comp.length > best.length) best = comp;
  }
  return best.map(i => tracks[i]);
}

function compatibleGroupFrom(tracks, bpmPct, startPath) {
  if (!startPath) return largestCompatibleGroup(tracks, bpmPct);
  const startIdx = tracks.findIndex(t => t.path === startPath);
  if (startIdx < 0) return largestCompatibleGroup(tracks, bpmPct);

  const n = tracks.length;
  const adj = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (pairCompatible(tracks[i], tracks[j], bpmPct)) {
        adj[i].push(j);
        adj[j].push(i);
      }
    }
  }
  const comp = [];
  const q = [startIdx];
  const seen = new Set([startIdx]);
  while (q.length) {
    const u = q.shift();
    comp.push(u);
    for (const v of adj[u]) {
      if (!seen.has(v)) { seen.add(v); q.push(v); }
    }
  }
  return comp.map(i => tracks[i]);
}

function orderPlaylist(tracks, bpmPct, startPath = null) {
  if (tracks.length <= 1) return tracks.slice();
  let start = 0;
  if (startPath) {
    const idx = tracks.findIndex(t => t.path === startPath);
    if (idx >= 0) start = idx;
  } else {
    let bestSpread = -1;
    for (let i = 0; i < tracks.length; i++) {
      const others = tracks.filter((_, j) => j !== i);
      const scores = others.map(t => transitionScore(tracks[i], t, bpmPct)).filter(s => s >= 0);
      const spread = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
      if (spread > bestSpread) { bestSpread = spread; start = i; }
    }
  }
  const remaining = new Set(tracks.map((_, i) => i));
  const order = [start];
  remaining.delete(start);
  while (remaining.size) {
    const cur = tracks[order[order.length - 1]];
    let bestIdx = -1;
    let bestScore = -2;
    for (const i of remaining) {
      const sc = transitionScore(cur, tracks[i], bpmPct);
      if (sc > bestScore) { bestScore = sc; bestIdx = i; }
    }
    if (bestIdx < 0) bestIdx = [...remaining][0];
    order.push(bestIdx);
    remaining.delete(bestIdx);
  }
  return order.map(i => tracks[i]);
}

function buildPairs(analyzed, bpmPct) {
  const pairs = [];
  for (let i = 0; i < analyzed.length; i++) {
    for (let j = i + 1; j < analyzed.length; j++) {
      const a = analyzed[i];
      const b = analyzed[j];
      if (pairCompatible(a, b, bpmPct)) {
        const score = transitionScore(a, b, bpmPct);
        const absDiff = Math.abs(a.bpm - b.bpm);
        const tier = a.camelot === b.camelot ? 0
          : (a.camelot.slice(0, -1) === b.camelot.slice(0, -1) ? 1 : 2);
        pairs.push({
          a, b,
          match: matchLabel(a, b),
          bpmDiff: Math.round((b.bpm - a.bpm) * 10) / 10,
          bpmDiffAbs: absDiff,
          tier,
          score,
        });
      }
    }
  }
  return pairs;
}

export function addTracks(items) {
  for (const it of items) {
    if (!it?.path || trackPool.some(t => t.path === it.path)) continue;
    trackPool.push({ path: it.path, name: it.name || it.path.split(/[/\\]/).pop(), enabled: true });
  }
  _renderPool();
  _scheduleAutoAnalyze();
}

export function setReference(path, name) {
  addTracks([{ path, name }]);
}

export function initCompatible() {
  $('compatFromFiles')?.addEventListener('click', _importFromFiles);
  $('compatAddFile')?.addEventListener('click', _addFile);
  $('compatAddFolder')?.addEventListener('click', _addFolder);
  $('compatClear')?.addEventListener('click', () => {
    trackPool = [];
    playlistStartPath = null;
    _renderPool();
    _clearResults();
    _status('Список очищен');
  });

  $('compatStartSelect')?.addEventListener('change', () => {
    const sel = $('compatStartSelect');
    playlistStartPath = sel?.value || null;
    _highlightStartInPool();
    if (currentPlaylist.length && lastAnalyzed.length >= 2) buildMixPlaylist();
  });

  $('compatBridgeFind')?.addEventListener('click', _onBridgeFind);

  $('compatPairFilters')?.addEventListener('click', e => {
    const chip = e.target.closest('[data-pair-filter]');
    if (!chip) return;
    pairFilterMode = chip.dataset.pairFilter || 'all';
    $('compatPairFilters')?.querySelectorAll('[data-pair-filter]').forEach(c => {
      c.classList.toggle('active', c === chip);
    });
    _syncPairFilterLabel();
    $('compatPairFilterDd')?.removeAttribute('open');
    _renderPairsList();
  });

  _initPlaylistDnD();

  $('compatWheelCenter')?.addEventListener('change', () => {
    const sel = $('compatWheelCenter');
    camelotCenterPath = sel?.value || null;
    if (lastAnalyzed.length) _renderWheel(lastAnalyzed);
  });

  const panel = $('panel-compatible');
  panel?.addEventListener('click', e => {
    if (e.target.closest('#compatSearch')) runCompatibilityCheck();
    if (e.target.closest('#compatBuildPlaylist')) buildMixPlaylist();
    if (e.target.closest('#compatPlayPlaylist')) playPlaylistFrom(0);
    if (e.target.closest('#compatExportM3u')) {
      document.getElementById('compatExportDd')?.removeAttribute('open');
      _exportM3U();
    }
    if (e.target.closest('#compatExportRb')) {
      document.getElementById('compatExportDd')?.removeAttribute('open');
      _exportRekordboxXml();
    }
    if (e.target.closest('#compatExportTraktor')) {
      document.getElementById('compatExportDd')?.removeAttribute('open');
      _exportTraktorNml();
    }
    if (e.target.closest('#compatExportSerato')) {
      document.getElementById('compatExportDd')?.removeAttribute('open');
      _exportSeratoCsv();
    }
    const startBtn = e.target.closest('.pool-start-btn');
    if (startBtn && !startBtn.disabled) {
      const path = startBtn.closest('.compat-pool-item')?.dataset.path;
      if (path) _setPlaylistStart(playlistStartPath === path ? null : path);
    }
  });

  $('compatBpmPct')?.addEventListener('input', () => {
    const v = $('compatBpmPctVal');
    if (v) v.textContent = String($('compatBpmPct')?.value || 6);
  });

  _setSearchDisabled();

  $('compatFocusToggle')?.addEventListener('click', () => {
    const main = $('compatMain');
    main?.classList.toggle('compat-main--focus-pairs');
    const on = main?.classList.contains('compat-main--focus-pairs');
    const ft = $('compatFocusToggle');
    if (ft) ft.textContent = on ? '⊞ Показать колесо и волну' : '⤢ Фокус: пары';
  });
}

async function _addFile() {
  const res = await fetch('/api/open_file_dialog');
  const data = await res.json();
  if (data.path) addTracks([{ path: data.path, name: data.path.split(/[/\\]/).pop() }]);
}

async function _addFolder() {
  const res = await fetch('/api/open_folder_dialog');
  const data = await res.json();
  if (!data.path) return;
  const listRes = await fetch('/api/fs/list?path=' + encodeURIComponent(data.path));
  const listData = await listRes.json();
  const files = (listData.entries || [])
    .filter(e => !e.is_dir && AUDIO_RE.test(e.name))
    .slice(0, 50)
    .map(e => ({ path: e.path, name: e.name }));
  addTracks(files);
  _status(`Добавлено ${files.length} треков (макс. 50)`);
}

async function _importFromFiles() {
  const { getSelectedTracks } = await import('./fileManager.js');
  const sel = getSelectedTracks();
  if (!sel.length) {
    _status('В «Файлах» отметьте треки галочками');
    return;
  }
  addTracks(sel);
  _status(`Добавлено ${sel.length} из файлового менеджера`);
}

function _renderPool() {
  const pool = $('compatPool');
  const empty = $('compatPoolEmpty');
  if (!pool) return;

  pool.querySelectorAll('.compat-pool-item').forEach(el => el.remove());
  if (empty) empty.classList.toggle('hidden', trackPool.length > 0);
  _setSearchDisabled();

  trackPool.forEach((t, idx) => {
    const row = document.createElement('div');
    const isStart = playlistStartPath === t.path;
    row.className = 'compat-pool-item' + (isStart ? ' pool-is-start' : '');
    row.dataset.path = t.path;
    const canStart = t.analysis && lastAnalyzed.some(a => a.path === t.path);
    const meta = t.analysis
      ? `<span class="pool-bpm">${Math.round(t.analysis.bpm)} BPM</span><span class="pool-key">${t.analysis.camelot || '?'}</span>`
      : '<span class="pool-pending">ожидает</span>';
    row.innerHTML = `
      <input type="checkbox" class="pool-check" ${t.enabled ? 'checked' : ''}/>
      <button type="button" class="pool-start-btn${isStart ? ' active' : ''}" title="Первый трек плейлиста" ${canStart ? '' : 'disabled'}>★</button>
      <span class="pool-name" title="${_esc(t.path)}">${_esc(t.name)}</span>
      <span class="pool-meta">${meta}</span>
      <button type="button" class="pool-remove" title="Убрать">✕</button>
    `;
    row.draggable = true;
    row.addEventListener('dragstart', e => {
      e.dataTransfer.setData('application/x-compat-pool', t.path);
      e.dataTransfer.effectAllowed = 'copy';
    });
    row.querySelector('.pool-check')?.addEventListener('change', e => {
      trackPool[idx].enabled = e.target.checked;
      _setSearchDisabled();
      _scheduleAutoAnalyze();
    });
    row.querySelector('.pool-remove')?.addEventListener('click', () => {
      const removed = trackPool[idx]?.path;
      trackPool.splice(idx, 1);
      if (removed && playlistStartPath === removed) {
        playlistStartPath = null;
        const sel = $('compatStartSelect');
        if (sel) sel.value = '';
      }
      _renderPool();
      _scheduleAutoAnalyze();
    });
    pool.appendChild(row);
  });
}

function _updatePoolRow(path, data) {
  const row = $('compatPool')?.querySelector(`.compat-pool-item[data-path="${_cssPath(path)}"]`);
  const meta = row?.querySelector('.pool-meta');
  if (meta && data) {
    meta.innerHTML = `<span class="pool-bpm">${Math.round(data.bpm)} BPM</span><span class="pool-key">${data.camelot || '?'}</span>`;
  }
}

function _cssPath(path) {
  try {
    return CSS.escape(path);
  } catch {
    return path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }
}

function _clearResults() {
  $('compatSummary')?.classList.add('hidden');
  $('compatMatrixCollapse')?.classList.add('hidden');
  $('compatMatrixWrap')?.classList.add('hidden');
  $('compatPlaylistWrap')?.classList.add('hidden');
  $('compatPlaylistTimeline') && ($('compatPlaylistTimeline').innerHTML = '');
  $('compatPlaylist') && ($('compatPlaylist').innerHTML = '');
  $('compatPlaylistEmpty')?.classList.remove('hidden');
  $('compatBuildPlaylist')?.classList.add('hidden');
  const pairs = $('compatPairsList');
  if (pairs) pairs.innerHTML = '';
  const matrix = $('compatMatrix');
  if (matrix) matrix.innerHTML = '';
  const wheel = $('compatWheel');
  if (wheel) wheel.innerHTML = '';
  lastPairs = [];
  lastAnalyzed = [];
  currentPlaylist = [];
  playlistStartPath = null;
  allCompatPairs = [];
  pairFilterMode = 'all';
  camelotCenterPath = null;
  $('compatStartCard')?.classList.add('hidden');
  $('compatBridgeCard')?.classList.add('hidden');
  $('compatBridgeResult') && ($('compatBridgeResult').textContent = '');
  $('compatPairFilters')?.classList.add('hidden');
  $('compatPairFilters')?.querySelectorAll('[data-pair-filter]').forEach(c => {
    c.classList.toggle('active', c.dataset.pairFilter === 'all');
  });
  _syncPairFilterLabel();
  $('compatWaveBlock')?.classList.add('hidden');
  $('compatVisualHead')?.classList.add('compat-visual-head--no-wave');
  const wh = $('compatWaveHint');
  if (wh) wh.textContent = '—';
  $('compatLibraryStatus') && ($('compatLibraryStatus').textContent = '');
  $('compatMain')?.classList.remove('compat-main--focus-pairs');
  const ft = $('compatFocusToggle');
  if (ft) ft.textContent = '⤢ Фокус: пары';
}

function _showWorkingUI(total) {
  const summary = $('compatSummary');
  if (summary) {
    summary.classList.remove('hidden');
    summary.className = 'compat-summary';
    summary.textContent = `Анализ 0 / ${total}…`;
  }
  const pairs = $('compatPairsList');
  if (pairs) {
    pairs.innerHTML = '<p class="compat-progress">Идёт анализ — результаты появятся по мере готовности</p>';
  }
}

function _refreshResults(analyzed, bpmPct, done, total) {
  if (analyzed.length < 2) {
    const summary = $('compatSummary');
    if (summary) {
      summary.classList.remove('hidden');
      summary.textContent = `Проанализировано ${analyzed.length} / ${total} — нужно минимум 2 для сравнения`;
    }
    return;
  }

  const pairs = buildPairs(analyzed, bpmPct);
  lastPairs = pairs;
  allCompatPairs = pairs;
  const totalPairs = (analyzed.length * (analyzed.length - 1)) / 2;
  const allMutual = pairs.length === totalPairs;

  _renderWheel(analyzed);
  _fillWheelCenterSelect(analyzed);
  _renderSummary(analyzed, pairs, allMutual, totalPairs, done, total);
  _renderMatrix(analyzed, pairs);
  _renderPairsList();
  $('compatPairFilters')?.classList.toggle('hidden', pairs.length === 0);
  $('compatWaveBlock')?.classList.toggle('hidden', analyzed.length < 2);
  $('compatVisualHead')?.classList.toggle('compat-visual-head--no-wave', analyzed.length < 2);
  const wvh = $('compatWaveHint');
  if (wvh && analyzed.length >= 2) wvh.textContent = 'Наведите курсор на строку пары ниже';
}

export async function runCompatibilityCheck() {
  const active = trackPool.filter(t => t.enabled);
  if (active.length < 2) {
    _status('Нужно минимум 2 трека');
    return;
  }
  if (running) return;

  const gen = ++runGen;
  const bpmPct = parseFloat($('compatBpmPct')?.value || 6);
  running = true;
  _setSearchDisabled();
  _clearResults();
  _showWorkingUI(active.length);

  const analyzed = [];
  let done = 0;

  try {
    await _preloadCache(active);

    for (const t of active) {
      if (gen !== runGen) return;
      done++;
      _status(`Анализ ${done} / ${active.length}: ${t.name}`);

      try {
        let data = t.analysis;
        if (!data?.bpm) {
          const res = await fetch('/api/analyze?path=' + encodeURIComponent(t.path) + '&fast=1');
          data = await res.json();
          if (data.error) throw new Error(data.error);
        }
        t.analysis = data;
        _updatePoolRow(t.path, data);
        analyzed.push({
          path: t.path,
          name: t.name,
          bpm: data.bpm,
          camelot: data.camelot,
          key: data.key || '',
          duration: data.duration || 0,
          energy: data.energy ?? 0,
          energy_level: data.energy_level ?? Math.max(1, Math.min(10, Math.round((data.energy ?? 50) / 10))),
          mood_tags: Array.isArray(data.mood_tags) ? data.mood_tags : [],
        });
        _refreshResults(analyzed, bpmPct, done, active.length);
        await _yieldUI();
      } catch (err) {
        _status(`⚠️ ${t.name}: ${err.message || 'ошибка'}`);
      }
    }

    if (gen !== runGen) return;

    if (analyzed.length < 2) {
      _status('Меньше 2 успешных анализов — добавьте другие треки');
      return;
    }

    lastAnalyzed = analyzed;
    const pairs = lastPairs;
    const totalPairs = (analyzed.length * (analyzed.length - 1)) / 2;
    $('compatBuildPlaylist')?.classList.remove('hidden');
    _fillStartSelect(analyzed);
    _fillBridgeSelects();
    _renderPool();
    const lib = $('compatLibraryStatus');
    if (lib) lib.textContent = `Проанализировано: ${analyzed.length} треков`;
    _status(
      pairs.length === totalPairs
        ? `Готово: все ${analyzed.length} треков совместимы — можно составить плейлист`
        : `Готово: ${pairs.length} пар из ${totalPairs} — составьте плейлист`,
    );
  } catch (e) {
    if (gen === runGen) _status('⚠️ ' + (e.message || 'Ошибка'));
  } finally {
    if (gen === runGen) {
      running = false;
      _setSearchDisabled();
      $('compatWheel')?.classList.remove('loading');
    }
  }
}

async function _preloadCache(tracks) {
  try {
    const res = await fetch('/api/analyze_cached', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: tracks.map(t => t.path) }),
    });
    const cached = await res.json();
    for (const t of tracks) {
      if (cached[t.path]) t.analysis = cached[t.path];
    }
    _renderPool();
  } catch { /* ignore */ }
}

export const runSearch = runCompatibilityCheck;

function _getPlaylistStartPath() {
  const sel = $('compatStartSelect');
  const fromSel = sel?.value || '';
  return fromSel || playlistStartPath || null;
}

function _setPlaylistStart(path) {
  playlistStartPath = path || null;
  const sel = $('compatStartSelect');
  if (sel) sel.value = path || '';
  _highlightStartInPool();
  if (lastAnalyzed.length >= 2) buildMixPlaylist();
}

function _fillStartSelect(analyzed) {
  const card = $('compatStartCard');
  const sel = $('compatStartSelect');
  if (!card || !sel) return;
  card.classList.remove('hidden');
  sel.innerHTML = '<option value="">Авто — лучший старт</option>' +
    analyzed.map(t =>
      `<option value="${_escAttr(t.path)}">${_esc(t.name)} · ${t.camelot} · ${Math.round(t.bpm)} BPM</option>`
    ).join('');
  if (playlistStartPath && analyzed.some(t => t.path === playlistStartPath)) {
    sel.value = playlistStartPath;
  } else {
    playlistStartPath = null;
  }
  _highlightStartInPool();
}

function _highlightStartInPool() {
  $('compatPool')?.querySelectorAll('.compat-pool-item').forEach(row => {
    const path = row.dataset.path;
    const active = path === playlistStartPath;
    row.classList.toggle('pool-is-start', active);
    const btn = row.querySelector('.pool-start-btn');
    if (btn) btn.classList.toggle('active', active);
  });
}

function _escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function buildMixPlaylist() {
  if (lastAnalyzed.length < 2) {
    _status('Сначала проверьте совместимость (минимум 2 трека)');
    return;
  }
  const bpmPct = parseFloat($('compatBpmPct')?.value || 6);
  const startPath = _getPlaylistStartPath();
  const group = compatibleGroupFrom(lastAnalyzed, bpmPct, startPath);
  if (group.length < 2) {
    if (startPath) {
      _status('С этим треком нет цепочки — выберите другой старт или увеличьте допуск BPM');
    } else {
      _status('Нет связной группы совместимых треков — расширьте допуск BPM');
    }
    return;
  }
  currentPlaylist = orderPlaylist(group, bpmPct, startPath);
  const startName = startPath
    ? group.find(t => t.path === startPath)?.name
    : null;
  _renderPlaylist(currentPlaylist, group.length < lastAnalyzed.length, bpmPct, startName);
  setPlaylist(currentPlaylist, false);
  _status(
    startName
      ? `Плейлист: ${currentPlaylist.length} треков, старт — ${startName}`
      : `Плейлист: ${currentPlaylist.length} треков (старт подобран автоматически)`,
  );
}

function _renderPlaylist(playlist, omitted, bpmPct, startName) {
  const wrap = $('compatPlaylistWrap');
  const list = $('compatPlaylist');
  const note = $('compatPlaylistNote');
  const tl = $('compatPlaylistTimeline');
  const empty = $('compatPlaylistEmpty');
  if (!wrap || !list) return;
  wrap.classList.remove('hidden');
  empty?.classList.add('hidden');

  const startLine = startName ? ` Старт: ${startName}.` : ' Старт подобран автоматически.';
  if (note) {
    note.textContent = omitted
      ? `В плейлист вошли ${playlist.length} из ${lastAnalyzed.length}.${startLine} Переходы: Camelot + BPM ±${bpmPct}%.`
      : `Порядок для плавного микса.${startLine} Каждый следующий трек совместим с предыдущим. Перетащите трек из центральной колонки сюда или меняйте порядок.`;
  }

  if (tl) {
    if (playlist.length) {
      const total = playlist.reduce((s, t) => s + Math.max(20, Number(t.duration) || 0), 0) || 1;
      const hues = [210, 280, 150, 40, 330, 190];
      tl.innerHTML = playlist.map((t, i) => {
        const d = Math.max(20, Number(t.duration) || 0);
        const w = Math.max(2.5, (d / total) * 100);
        const hue = hues[i % hues.length];
        const title = `${t.name || ''} · ~${_formatSetMin(d)}`;
        return `<span class="compat-tl-seg" style="width:${w.toFixed(2)}%;background:hsla(${hue},58%,42%,0.88)" title="${_escAttr(title)}"></span>`;
      }).join('');
    } else {
      tl.innerHTML = '';
    }
  }

  let cum = 0;
  list.innerHTML = '';
  playlist.forEach((t, i) => {
    if (i > 0) {
      const prev = playlist[i - 1];
      const ok = pairCompatible(prev, t, bpmPct);
      const lbl = ok ? matchLabel(prev, t) : 'слабее';
      let icon = '⚠';
      if (ok) {
        if (lbl === 'Та же') icon = '◆';
        else if (lbl === 'Relative') icon = '◎';
        else icon = '◇';
      }
      const join = document.createElement('li');
      join.className = 'compat-pl-join';
      join.innerHTML = `<span class="pl-join-glyph" title="${_escAttr(lbl)}">${icon}</span><span class="pl-join-meta">${ok ? lbl : 'осторожно'}</span>`;
      list.appendChild(join);
    }

    const startInSet = cum;
    cum += Number(t.duration) || 0;
    const li = document.createElement('li');
    li.className = 'compat-pl-item' + (i === 0 ? ' pl-first' : '');
    li.dataset.plIndex = String(i);
    li.draggable = true;
    li.addEventListener('dragstart', e => {
      e.dataTransfer.setData('application/x-compat-pl-idx', String(i));
      e.dataTransfer.effectAllowed = 'move';
    });
    li.addEventListener('dragover', e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });

    const next = playlist[i + 1];
    let trans = '';
    if (next) {
      const ok = pairCompatible(t, next, bpmPct);
      trans = ok
        ? `<span class="pl-trans ok">→ ${matchLabel(t, next)} · Δ${Math.round(next.bpm - t.bpm)} BPM</span>`
        : `<span class="pl-trans warn">→ слабый переход</span>`;
    }
    const elv = t.energy_level ?? Math.max(1, Math.min(10, Math.round((t.energy ?? 50) / 10)));
    const mood = (t.mood_tags && t.mood_tags.length) ? t.mood_tags.slice(0, 2).join(' · ') : '';
    const setPos = (t.duration || 0) > 0
      ? `Старт в сете ~${_formatSetMin(startInSet)} · длит. ${_formatSetMin(t.duration)}`
      : `Старт в сете ~${_formatSetMin(startInSet)}`;

    li.innerHTML = `
      <span class="pl-num">${i + 1}</span>
      <div class="pl-info">
        <span class="pl-name">${_esc(t.name)}</span>
        <span class="pl-meta">${t.bpm} BPM · ${t.camelot} · ${_esc(t.key)}${mood ? ` · <span class="pl-mood">${_esc(mood)}</span>` : ''}</span>
        <span class="pl-setpos">${_esc(setPos)}</span>
        <div class="pl-energy-wrap" title="Энергия (1–10)">
          <span class="pl-energy-label">E ${elv}</span>
          <div class="pl-energy-bar"><span class="pl-energy-fill" style="width:${elv * 10}%;background:${_energyColor(elv)}"></span></div>
        </div>
        ${trans}
      </div>
      <button type="button" class="btn btn-ghost btn-sm pl-play">▶</button>
    `;
    li.querySelector('.pl-play')?.addEventListener('click', () => playPlaylistFrom(i));
    li.addEventListener('dblclick', () => playPlaylistFrom(i));
    list.appendChild(li);
  });
}

function _formatSetMin(sec) {
  if (sec == null || sec < 0 || Number.isNaN(sec)) return '0:00';
  if (sec < 60) return `${Math.round(sec)} с`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function _exportM3U() {
  if (!currentPlaylist.length) {
    _status('Сначала составьте плейлист');
    return;
  }
  const lines = ['#EXTM3U'];
  currentPlaylist.forEach((t, i) => {
    const secs = Math.max(0, Math.round(Number(t.duration) || 0));
    const inf = secs > 0 ? secs : -1;
    lines.push(`#EXTINF:${inf},${i + 1}. ${t.name.replace(/\r|\n/g, ' ')}`);
    lines.push(t.path);
  });
  _downloadBlob(lines.join('\n') + '\n', 'mix-playlist.m3u', 'audio/x-mpegurl;charset=utf-8');
  _status('Плейлист сохранён как mix-playlist.m3u');
}

function _scheduleAutoAnalyze() {
  if (!$('compatAutoAnalyze')?.checked) return;
  clearTimeout(_autoCompatTimer);
  _autoCompatTimer = setTimeout(() => {
    const n = trackPool.filter(t => t.enabled).length;
    if (n >= 2 && !running) runCompatibilityCheck();
  }, 1100);
}

function _fillWheelCenterSelect(tracks) {
  const sel = $('compatWheelCenter');
  if (!sel) return;
  if (!tracks.length) {
    sel.innerHTML = '';
    return;
  }
  sel.innerHTML = tracks.map(t =>
    `<option value="${_escAttr(t.path)}">${_esc(t.name)}</option>`,
  ).join('');
  if (camelotCenterPath && tracks.some(t => t.path === camelotCenterPath)) {
    sel.value = camelotCenterPath;
  } else {
    camelotCenterPath = tracks[0].path;
    sel.value = camelotCenterPath;
  }
}

function _wheelCenterTrack(tracks) {
  if (!tracks.length) return null;
  const t = tracks.find(x => x.path === camelotCenterPath) || tracks[0];
  return t;
}

function _wedgePath(i, n, cx, cy, r0, r1) {
  const a0 = (i / n) * 2 * Math.PI - Math.PI / 2;
  const a1 = ((i + 1) / n) * 2 * Math.PI - Math.PI / 2;
  const x0o = cx + r0 * Math.cos(a0);
  const y0o = cy + r0 * Math.sin(a0);
  const x1o = cx + r0 * Math.cos(a1);
  const y1o = cy + r0 * Math.sin(a1);
  const x1i = cx + r1 * Math.cos(a1);
  const y1i = cy + r1 * Math.sin(a1);
  const x0i = cx + r1 * Math.cos(a0);
  const y0i = cy + r1 * Math.sin(a0);
  return `M ${x0i} ${y0i} L ${x0o} ${y0o} A ${r0} ${r0} 0 0 1 ${x1o} ${y1o} L ${x1i} ${y1i} A ${r1} ${r1} 0 0 0 ${x0i} ${y0i} Z`;
}

function _camelotRingDist(a, b) {
  const ia = CAMELOT_ORDER.indexOf(a);
  const ib = CAMELOT_ORDER.indexOf(b);
  if (ia < 0 || ib < 0) return 99;
  const d = Math.abs(ia - ib);
  return Math.min(d, 24 - d);
}

function _svgPlain(s) {
  return String(s ?? '').replace(/[<>&]/g, c => ({ '<': '', '>': '', '&': ' ' }[c]));
}

function _renderWheel(tracks) {
  const el = $('compatWheel');
  if (!el) return;
  if (!tracks.length) {
    el.innerHTML = '';
    return;
  }
  const center = _wheelCenterTrack(tracks);
  const refKey = center?.camelot || '?';
  const present = new Set(tracks.map(t => t.camelot).filter(Boolean));
  const harmonic = new Set();
  if (refKey && refKey !== '?') compatibleKeys(refKey).forEach(k => harmonic.add(k));

  const cx = 140;
  const cy = 140;
  const rOut = 118;
  const rIn = 62;
  const n = 24;
  let paths = '';
  for (let i = 0; i < n; i++) {
    const code = CAMELOT_ORDER[i];
    let cls = 'cw-seg';
    if (code === refKey) cls += ' cw-ref';
    else if (present.has(code)) cls += ' cw-active';
    else if (harmonic.has(code)) cls += ' cw-harm';
    const dist = refKey && refKey !== '?' ? _camelotRingDist(code, refKey) : 0;
    const fade = dist <= 1 ? 1 : dist <= 3 ? 0.55 + 0.15 * (4 - dist) : 0.35;
    paths += `<path class="${cls}" data-code="${code}" style="opacity:${fade}" d="${_wedgePath(i, n, cx, cy, rOut, rIn)}"/>`;
  }

  const shortName = (center?.name || '').slice(0, 20);
  const sub = center ? `${center.camelot} · ${Math.round(center.bpm)} BPM` : '';

  el.innerHTML = `
    <svg class="cw-svg" viewBox="0 0 280 280" role="img" aria-label="Колесо Camelot">
      ${paths}
      <circle cx="${cx}" cy="${cy}" r="${rIn - 4}" class="cw-hub-ring"/>
      <text x="${cx}" y="${cy - 8}" text-anchor="middle" class="cw-hub-key">${_svgPlain(refKey)}</text>
      <text x="${cx}" y="${cy + 10}" text-anchor="middle" class="cw-hub-sub">${_svgPlain(sub)}</text>
      <text x="${cx}" y="${cy + 26}" text-anchor="middle" class="cw-hub-title">${_svgPlain(shortName)}</text>
    </svg>`;

  el.querySelectorAll('path[data-code]').forEach(p => {
    p.addEventListener('click', () => {
      const code = p.getAttribute('data-code');
      const pick = tracks.find(t => t.camelot === code);
      if (pick) {
        camelotCenterPath = pick.path;
        const sel = $('compatWheelCenter');
        if (sel) sel.value = pick.path;
        _renderWheel(tracks);
      }
    });
  });
}

function _filterPairs(pairs) {
  let list = pairs.slice();
  if (pairFilterMode === 'harmony') {
    list = list.filter(p => p.tier === 0);
    if (!list.length) list = pairs.filter(p => p.tier <= 1);
  } else if (pairFilterMode === 'bpm') {
    list.sort((a, b) => a.bpmDiffAbs - b.bpmDiffAbs || b.score - a.score);
  } else if (pairFilterMode === 'extreme') {
    list.sort((a, b) => b.bpmDiffAbs - a.bpmDiffAbs);
  } else {
    list.sort((a, b) => b.score - a.score);
  }
  return list;
}

function _abortPairWaveFetches() {
  if (_pairWaveFetchCtrl) {
    try { _pairWaveFetchCtrl.abort(); } catch { /* ignore */ }
    _pairWaveFetchCtrl = null;
  }
}

async function _fetchWaveformPeaks(path, signal) {
  const key = `${path}\0${PEAK_N}`;
  const cached = _peakCache.get(key);
  if (cached) return cached;
  const r = await fetch(`/api/waveform_peaks?n=${PEAK_N}&path=` + encodeURIComponent(path), { signal });
  const data = await r.json();
  if (!data.error && Array.isArray(data.peaks) && data.peaks.length) {
    if (_peakCache.size >= PEAK_CACHE_MAX) {
      const first = _peakCache.keys().next().value;
      if (first != null) _peakCache.delete(first);
    }
    _peakCache.set(key, data);
  }
  return data;
}

function _pairKey(pa, pb) {
  return [pa, pb].sort().join('\t');
}

function _getPairHits(pa, pb) {
  try {
    const j = JSON.parse(localStorage.getItem(PAIR_HIT_STORAGE) || '{}');
    return j[_pairKey(pa, pb)] || 0;
  } catch {
    return 0;
  }
}

function _bumpPairHit(pa, pb) {
  try {
    const j = JSON.parse(localStorage.getItem(PAIR_HIT_STORAGE) || '{}');
    const k = _pairKey(pa, pb);
    j[k] = (j[k] || 0) + 1;
    localStorage.setItem(PAIR_HIT_STORAGE, JSON.stringify(j));
  } catch { /* ignore */ }
}

function _onPlayPairSide(path, name, otherPath) {
  const now = Date.now();
  if (_lastPlayForHit && now - _lastPlayForHit.t < 90000 && otherPath
    && _lastPlayForHit.path !== path
    && (_lastPlayForHit.path === otherPath || path === otherPath)) {
    _bumpPairHit(_lastPlayForHit.path, path);
  } else if (_lastPlayForHit && now - _lastPlayForHit.t < 90000 && _lastPlayForHit.path !== path) {
    _bumpPairHit(_lastPlayForHit.path, path);
  }
  _lastPlayForHit = { path, t: now };
  loadAndPlay(path, name, null);
}

function _moodChips(track) {
  const tags = track.mood_tags;
  if (!tags || !tags.length) return '';
  return tags.slice(0, 3).map(t =>
    `<span class="compat-mood-chip" title="${_escAttr(String(t))}">${_esc(String(t).slice(0, 14))}</span>`,
  ).join('');
}

function _renderPairsList() {
  const el = $('compatPairsList');
  if (!el) return;
  const pairs = _filterPairs(allCompatPairs);

  if (!allCompatPairs.length) {
    el.innerHTML = '<p class="compat-empty">Пока нет совместимых пар — продолжаем анализ или расширьте допуск BPM</p>';
    return;
  }

  const show = pairs.slice(0, MAX_PAIRS_SHOW);
  const more = pairs.length - show.length;

  el.innerHTML = `<div class="compat-pairs-title">Совместимые пары (${allCompatPairs.length}, фильтр: ${pairs.length})</div>`;
  if (more > 0) {
    el.innerHTML += `<p class="compat-more-note">Показаны первые ${MAX_PAIRS_SHOW} из ${pairs.length}</p>`;
  }

  show.forEach((p, i) => {
    const diff = p.bpmDiff > 0 ? `+${p.bpmDiff}` : String(p.bpmDiff);
    const hits = _getPairHits(p.a.path, p.b.path);
    const moodA = _moodChips(p.a);
    const moodB = _moodChips(p.b);
    const moodsHtml = (moodA || moodB)
      ? `<div class="compat-pair-moods">${moodA}${moodA && moodB ? ' ' : ''}${moodB}</div>`
      : '';
    const row = document.createElement('div');
    row.className = 'compat-pair compat-track-new';
    row.dataset.pathA = p.a.path;
    row.dataset.pathB = p.b.path;
    row.innerHTML = `
      <span class="compat-pair-num">${i + 1}</span>
      <div class="compat-pair-tracks">
        <div class="compat-pair-line">
          <span class="compat-pair-a">${_esc(p.a.name)}</span>
          <span class="compat-pair-arrow">↔</span>
          <span class="compat-pair-b">${_esc(p.b.name)}</span>
        </div>
        ${moodsHtml}
      </div>
      <span class="compat-pair-keys">${p.a.camelot} · ${p.b.camelot}</span>
      <span class="compat-pair-bpm">${p.a.bpm} / ${p.b.bpm} <small>${diff}</small></span>
      <span class="compat-match">${p.match}${hits ? ` <span class="pair-hit-badge" title="Часто слушали вместе">★${hits}</span>` : ''}</span>
      <button type="button" class="btn btn-ghost btn-sm compat-preview" title="Конец A → начало B (~15 с)">▶ Mix</button>
      <button type="button" class="btn btn-secondary btn-sm compat-play-a">▶A</button>
      <button type="button" class="btn btn-secondary btn-sm compat-play-b">▶B</button>
    `;
    row.querySelector('.compat-play-a')?.addEventListener('click', () => {
      _onPlayPairSide(p.a.path, p.a.name, p.b.path);
    });
    row.querySelector('.compat-play-b')?.addEventListener('click', () => {
      _onPlayPairSide(p.b.path, p.b.name, p.a.path);
    });
    row.querySelector('.compat-preview')?.addEventListener('click', async () => {
      const da = p.a.duration || 0;
      const db = p.b.duration || 0;
      if (!da || !db) {
        _status('Нет длительности трека — перезапустите проверку совместимости');
        return;
      }
      _status('Предпросмотр: конец A…');
      await playSnippet(p.a.path, Math.max(0, da - 7.5), 7.5);
      _status('Предпросмотр: начало B…');
      await playSnippet(p.b.path, 0, 7.5);
      _status('Предпросмотр готов');
    });
    row.addEventListener('mouseenter', () => {
      clearTimeout(_pairWaveTimer);
      _pairWaveTimer = setTimeout(() => _drawPairWaveform(p.a, p.b), 450);
    });
    row.addEventListener('mouseleave', () => {
      clearTimeout(_pairWaveTimer);
      _abortPairWaveFetches();
    });
    el.appendChild(row);
    requestAnimationFrame(() => row.classList.remove('compat-track-new'));
  });
}

async function _drawPairWaveform(a, b) {
  const cv = $('compatWaveOverlay');
  const hint = $('compatWaveHint');
  if (!cv || !a?.path || !b?.path) return;
  _abortPairWaveFetches();
  const ac = new AbortController();
  _pairWaveFetchCtrl = ac;
  const signal = ac.signal;
  const ctx2 = cv.getContext('2d');
  const wrap = $('compatWaveCanvasWrap');
  const raw = wrap?.clientWidth || 260;
  cv.width = Math.max(96, Math.min(280, Math.floor(raw)));
  cv.height = 72;
  ctx2.clearRect(0, 0, cv.width, cv.height);
  if (hint) hint.textContent = 'Загрузка огибающих…';
  try {
    const [ra, rb] = await Promise.all([
      _fetchWaveformPeaks(a.path, signal),
      _fetchWaveformPeaks(b.path, signal),
    ]);
    if (signal.aborted) return;
    if (ra.error || rb.error) throw new Error(ra.error || rb.error);
    const pa = ra.peaks || [];
    const pb = rb.peaks || [];
    const W = cv.width;
    const H = cv.height;
    const mid = H / 2;
    ctx2.fillStyle = 'rgba(96,165,250,0.35)';
    pa.forEach((v, i) => {
      const x = (i / Math.max(1, pa.length - 1)) * (W - 4) + 2;
      const h = v * (mid - 8);
      ctx2.fillRect(x, mid - h, Math.max(1, W / pa.length - 0.5), h);
    });
    ctx2.fillStyle = 'rgba(248,113,113,0.4)';
    pb.forEach((v, i) => {
      const x = (i / Math.max(1, pb.length - 1)) * (W - 4) + 2;
      const h = v * (mid - 8);
      ctx2.fillRect(x, mid, Math.max(1, W / pb.length - 0.5), h);
    });
    ctx2.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx2.beginPath();
    ctx2.moveTo(0, mid);
    ctx2.lineTo(W, mid);
    ctx2.stroke();
    if (hint) {
      hint.textContent = `Синий: ${String(a.name).slice(0, 42)} · Красный: ${String(b.name).slice(0, 42)} — огибающая (фрагмент трека)`;
    }
  } catch (e) {
    if (e?.name === 'AbortError') return;
    if (hint) hint.textContent = 'Не удалось загрузить волну: ' + (e.message || '');
  }
}

function _fillBridgeSelects() {
  const a = $('compatBridgeA');
  const b = $('compatBridgeB');
  const card = $('compatBridgeCard');
  if (!a || !b || !lastAnalyzed.length) return;
  card?.classList.remove('hidden');
  const opts = lastAnalyzed.map(t =>
    `<option value="${_escAttr(t.path)}">${_esc(t.name)}</option>`,
  ).join('');
  a.innerHTML = opts;
  b.innerHTML = opts;
  if (lastAnalyzed.length >= 2) {
    if (![...a.options].some(o => o.value === a.value)) a.value = lastAnalyzed[0].path;
    if (![...b.options].some(o => o.value === b.value)) b.value = lastAnalyzed[1].path;
  }
}

function _onBridgeFind() {
  const out = $('compatBridgeResult');
  const bpmPct = parseFloat($('compatBpmPct')?.value || 6);
  const pa = $('compatBridgeA')?.value;
  const pb = $('compatBridgeB')?.value;
  const A = lastAnalyzed.find(x => x.path === pa);
  const B = lastAnalyzed.find(x => x.path === pb);
  if (!out || !A || !B) return;
  if (A.path === B.path) {
    out.textContent = 'Выберите два разных трека';
    return;
  }
  if (pairCompatible(A, B, bpmPct)) {
    out.textContent = 'Эти треки уже совместимы по текущим правилам — «мост» не обязателен.';
    return;
  }
  const candidates = lastAnalyzed.filter(t => t.path !== A.path && t.path !== B.path);
  const bridges = [];
  for (const c of candidates) {
    if (pairCompatible(A, c, bpmPct) && pairCompatible(c, B, bpmPct)) {
      const step = Math.abs(A.bpm - c.bpm) + Math.abs(c.bpm - B.bpm);
      bridges.push({ c, step });
    }
  }
  bridges.sort((x, y) => x.step - y.step);
  if (!bridges.length) {
    out.textContent = 'В подборке нет трека-моста. Добавьте вариант с BPM между этими двумя или расширьте допуск.';
    return;
  }
  const top = bridges[0];
  out.textContent = `Лучший мост: «${top.c.name}» (${top.c.camelot}, ${Math.round(top.c.bpm)} BPM). Сумм. шаг BPM: ${top.step.toFixed(1)}`;
}

function _energyColor(level) {
  const lv = Math.max(1, Math.min(10, level || 5));
  const t = (lv - 1) / 9;
  const h = 210 - t * 200;
  const l = 42 + t * 18;
  return `hsl(${h}, 82%, ${l}%)`;
}

function _fileUrlForXml(p) {
  if (!p) return '';
  const norm = p.replace(/\\/g, '/');
  if (norm.startsWith('/')) return 'file://' + norm;
  return 'file:///' + norm;
}

function _xmlAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function _splitDirFile(full) {
  const norm = full.replace(/\\/g, '/');
  const i = norm.lastIndexOf('/');
  return { dir: norm.slice(0, i + 1), file: norm.slice(i + 1) };
}

function _initPlaylistDnD() {
  const ol = $('compatPlaylist');
  if (!ol || ol.dataset.dndInit) return;
  ol.dataset.dndInit = '1';
  ol.addEventListener('dragover', e => {
    e.preventDefault();
    ol.classList.add('compat-pl-dragover');
  });
  ol.addEventListener('dragleave', () => ol.classList.remove('compat-pl-dragover'));
  ol.addEventListener('drop', e => {
    e.preventDefault();
    ol.classList.remove('compat-pl-dragover');
    const fromPool = e.dataTransfer.getData('application/x-compat-pool');
    if (fromPool) {
      const obj = _trackFullByPath(fromPool);
      if (obj && !currentPlaylist.some(t => t.path === fromPool)) {
        currentPlaylist.push(obj);
        _renderPlaylist(currentPlaylist, false, parseFloat($('compatBpmPct')?.value || 6), null);
        setPlaylist(currentPlaylist, false);
        _status('Трек добавлен в плейлист перетаскиванием');
      }
      return;
    }
    const fromIdx = parseInt(e.dataTransfer.getData('application/x-compat-pl-idx'), 10);
    const toEl = e.target.closest('.compat-pl-item');
    if (Number.isNaN(fromIdx) || !toEl) return;
    const toIdx = parseInt(toEl.dataset.plIndex, 10);
    if (Number.isNaN(toIdx) || fromIdx === toIdx) return;
    const [moved] = currentPlaylist.splice(fromIdx, 1);
    currentPlaylist.splice(toIdx, 0, moved);
    _renderPlaylist(currentPlaylist, false, parseFloat($('compatBpmPct')?.value || 6), null);
    setPlaylist(currentPlaylist, false);
  });
}

function _trackFullByPath(path) {
  let t = lastAnalyzed.find(x => x.path === path);
  if (t) return { ...t };
  const p = trackPool.find(x => x.path === path);
  if (p?.analysis) {
    return {
      path: p.path,
      name: p.name,
      bpm: p.analysis.bpm,
      camelot: p.analysis.camelot,
      key: p.analysis.key || '',
      duration: p.analysis.duration || 0,
      energy: p.analysis.energy ?? 0,
      energy_level: p.analysis.energy_level ?? 5,
      mood_tags: p.analysis.mood_tags || [],
    };
  }
  return null;
}

function _exportRekordboxXml() {
  if (!currentPlaylist.length) {
    _status('Сначала составьте плейлист');
    return;
  }
  const escLoc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const tracks = currentPlaylist.map((t, i) =>
    `      <TRACK TrackID="${i + 1}" Name="${escLoc(t.name)}" Location="${escLoc(_fileUrlForXml(t.path))}"/>`,
  ).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<DJ_PLAYLISTS Version="1.0.0">
  <NODE Type="0" Name="ROOT" Count="1">
    <NODE Type="1" Name="MusicAI Mix">
      <PLAYLIST Name="MusicAI Mix" Entries="${currentPlaylist.length}" Key="musicai_mix">
${tracks}
      </PLAYLIST>
    </NODE>
  </NODE>
</DJ_PLAYLISTS>
`;
  _downloadBlob(xml, 'mix-playlist-rekordbox.xml', 'application/xml;charset=utf-8');
  _status('XML сохранён (упрощённый формат; при необходимости импортируйте вручную в rekordbox)');
}

function _exportTraktorNml() {
  if (!currentPlaylist.length) {
    _status('Сначала составьте плейлист');
    return;
  }
  const entries = currentPlaylist.map((t, i) => {
    const { dir, file } = _splitDirFile(t.path);
    return `  <ENTRY TITLE="${_xmlAttr(t.name)}"><LOCATION DIR="${_xmlAttr(dir)}" FILE="${_xmlAttr(file)}"/></ENTRY>`;
  }).join('\n');
  const nml = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<NML VERSION="19"><HEAD COMPANY="MusicAI" TITLE="Mix Playlist"/><COLLECTION ENTRIES="${currentPlaylist.length}">
${entries}
</COLLECTION></NML>
`;
  _downloadBlob(nml, 'mix-playlist-traktor.nml', 'application/xml;charset=utf-8');
  _status('Traktor NML сохранён (пути к файлам; импорт через коллекцию Traktor)');
}

function _exportSeratoCsv() {
  if (!currentPlaylist.length) {
    _status('Сначала составьте плейлист');
    return;
  }
  const lines = ['path', ...currentPlaylist.map(t => t.path.replace(/"/g, '""'))];
  const csv = lines.map((line, i) => (i === 0 ? line : `"${line}"`)).join('\n');
  _downloadBlob(csv, 'mix-playlist-serato.csv', 'text/csv;charset=utf-8');
  _status('CSV с путями — для ручного импорта / внешних утилит Serato');
}

function _downloadBlob(text, filename, mime) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function _renderSummary(tracks, pairs, allMutual, totalPairs, done, total) {
  const el = $('compatSummary');
  if (!el) return;
  el.classList.remove('hidden');
  if (allMutual && done === total) {
    el.className = 'compat-summary compat-summary-ok';
    el.innerHTML = `✓ Все <strong>${tracks.length}</strong> треков совместимы (${totalPairs} пар)`;
  } else {
    el.className = 'compat-summary';
    el.innerHTML = `Проверено <strong>${done}/${total}</strong> · пар <strong>${pairs.length}</strong> / ${totalPairs}`;
  }
}

function _renderMatrix(tracks, pairs) {
  const wrap = $('compatMatrixWrap');
  const table = $('compatMatrix');
  const collapse = $('compatMatrixCollapse');
  if (!wrap || !table || tracks.length > 14) {
    wrap?.classList.add('hidden');
    collapse?.classList.add('hidden');
    return;
  }
  collapse?.classList.remove('hidden');
  wrap.classList.remove('hidden');
  const pairSet = new Set(pairs.map(p => [p.a.path, p.b.path].sort().join('|')));

  let html = '<thead><tr><th></th>';
  tracks.forEach(t => { html += `<th title="${_esc(t.name)}">${_esc(_short(t.name))}</th>`; });
  html += '</tr></thead><tbody>';
  tracks.forEach(ta => {
    html += `<tr><th title="${_esc(ta.name)}">${_esc(_short(ta.name))}</th>`;
    tracks.forEach(tb => {
      if (ta.path === tb.path) html += '<td class="mx-diag">—</td>';
      else {
        const ok = pairSet.has([ta.path, tb.path].sort().join('|'));
        html += `<td class="mx-cell ${ok ? 'mx-yes' : 'mx-no'}">${ok ? '✓' : '·'}</td>`;
      }
    });
    html += '</tr>';
  });
  table.innerHTML = html;
}

function _short(name) {
  return name.length > 12 ? name.slice(0, 11) + '…' : name;
}

function _esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

export function onCompatibleShow() {
  _setSearchDisabled();
  import('./fileManager.js').then(fm => {
    const sel = fm.getSelectedTracks?.() || [];
    if (sel.length) addTracks(sel);
  }).catch(() => {});
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initCompatible);
} else {
  initCompatible();
}
