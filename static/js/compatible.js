// ── Совместимость между выбранными треками (Camelot + BPM) ──
import { getCurrentStemPath, loadAndPlay, setPlaylist, playPlaylistFrom } from './player.js';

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

const $ = id => document.getElementById(id);

function _status(msg) {
  const el = $('compatStatus');
  if (el) el.textContent = msg;
}

function _setSearchDisabled() {
  const btn = $('compatSearch');
  if (btn) btn.disabled = running || trackPool.filter(t => t.enabled).length < 2;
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
        pairs.push({
          a, b,
          match: matchLabel(a, b),
          bpmDiff: Math.round((b.bpm - a.bpm) * 10) / 10,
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

  const panel = $('panel-compatible');
  panel?.addEventListener('click', e => {
    if (e.target.closest('#compatSearch')) runCompatibilityCheck();
    if (e.target.closest('#compatBuildPlaylist')) buildMixPlaylist();
    if (e.target.closest('#compatPlayPlaylist')) playPlaylistFrom(0);
    if (e.target.closest('#compatExportM3u')) _exportM3U();
    const startBtn = e.target.closest('.pool-start-btn');
    if (startBtn && !startBtn.disabled) {
      const path = startBtn.closest('.compat-pool-item')?.dataset.path;
      if (path) _setPlaylistStart(playlistStartPath === path ? null : path);
    }
  });

  $('compatBpmPct')?.addEventListener('input', () => {
    const v = $('compatBpmPctVal');
    if (v) v.textContent = ($('compatBpmPct')?.value || 6) + '%';
  });

  _setSearchDisabled();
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
    row.querySelector('.pool-check')?.addEventListener('change', e => {
      trackPool[idx].enabled = e.target.checked;
      _setSearchDisabled();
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
  $('compatMatrixWrap')?.classList.add('hidden');
  $('compatPlaylistWrap')?.classList.add('hidden');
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
  $('compatStartCard')?.classList.add('hidden');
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
  const totalPairs = (analyzed.length * (analyzed.length - 1)) / 2;
  const allMutual = pairs.length === totalPairs;

  _renderWheel(analyzed);
  _renderSummary(analyzed, pairs, allMutual, totalPairs, done, total);
  _renderMatrix(analyzed, pairs);
  _renderPairs(pairs);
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
    _renderPool();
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
  if (!wrap || !list) return;
  wrap.classList.remove('hidden');

  const startLine = startName ? ` Старт: ${startName}.` : ' Старт подобран автоматически.';
  if (note) {
    note.textContent = omitted
      ? `В плейлист вошли ${playlist.length} из ${lastAnalyzed.length}.${startLine} Переходы: Camelot + BPM ±${bpmPct}%.`
      : `Порядок для плавного микса.${startLine} Каждый следующий трек совместим с предыдущим.`;
  }

  list.innerHTML = '';
  playlist.forEach((t, i) => {
    const li = document.createElement('li');
    li.className = 'compat-pl-item' + (i === 0 ? ' pl-first' : '');
    const next = playlist[i + 1];
    let trans = '';
    if (next) {
      const ok = pairCompatible(t, next, bpmPct);
      const sc = transitionScore(t, next, bpmPct);
      trans = ok
        ? `<span class="pl-trans ok">→ ${matchLabel(t, next)} · Δ${Math.round(next.bpm - t.bpm)} BPM</span>`
        : `<span class="pl-trans warn">→ слабый переход</span>`;
    }
    li.innerHTML = `
      <span class="pl-num">${i + 1}</span>
      <div class="pl-info">
        <span class="pl-name">${_esc(t.name)}</span>
        <span class="pl-meta">${t.bpm} BPM · ${t.camelot} · ${_esc(t.key)}</span>
        ${trans}
      </div>
      <button type="button" class="btn btn-ghost btn-sm pl-play">▶</button>
    `;
    li.querySelector('.pl-play')?.addEventListener('click', () => playPlaylistFrom(i));
    li.addEventListener('dblclick', () => playPlaylistFrom(i));
    list.appendChild(li);
  });
}

function _exportM3U() {
  if (!currentPlaylist.length) {
    _status('Сначала составьте плейлист');
    return;
  }
  const lines = ['#EXTM3U'];
  currentPlaylist.forEach((t, i) => {
    lines.push(`#EXTINF:-1,${i + 1}. ${t.name}`);
    lines.push(t.path);
  });
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'audio/x-mpegurl;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'mix-playlist.m3u';
  a.click();
  URL.revokeObjectURL(a.href);
  _status('Плейлист сохранён как mix-playlist.m3u');
}

function _renderWheel(tracks) {
  const el = $('compatWheel');
  if (!el) return;
  const present = new Set(tracks.map(t => t.camelot).filter(Boolean));
  const harmonic = new Set();
  tracks.forEach(t => compatibleKeys(t.camelot).forEach(k => harmonic.add(k)));
  el.innerHTML = CAMELOT_ORDER.map(code => {
    let cls = 'cw-cell';
    if (present.has(code)) cls += ' active';
    else if (harmonic.has(code)) cls += ' compat';
    return `<button type="button" class="${cls}">${code}</button>`;
  }).join('');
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
  if (!wrap || !table || tracks.length > 14) {
    wrap?.classList.add('hidden');
    return;
  }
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

function _renderPairs(pairs) {
  const el = $('compatPairsList');
  if (!el) return;

  if (!pairs.length) {
    el.innerHTML = '<p class="compat-empty">Пока нет совместимых пар — продолжаем анализ или расширьте допуск BPM</p>';
    return;
  }

  const show = pairs.slice(0, MAX_PAIRS_SHOW);
  const more = pairs.length - show.length;

  el.innerHTML = `<div class="compat-pairs-title">Совместимые пары (${pairs.length})</div>`;
  if (more > 0) {
    el.innerHTML += `<p class="compat-more-note">Показаны первые ${MAX_PAIRS_SHOW} из ${pairs.length}</p>`;
  }

  show.forEach((p, i) => {
    const diff = p.bpmDiff > 0 ? `+${p.bpmDiff}` : String(p.bpmDiff);
    const row = document.createElement('div');
    row.className = 'compat-pair compat-track-new';
    row.innerHTML = `
      <span class="compat-pair-num">${i + 1}</span>
      <div class="compat-pair-tracks">
        <span class="compat-pair-a">${_esc(p.a.name)}</span>
        <span class="compat-pair-arrow">↔</span>
        <span class="compat-pair-b">${_esc(p.b.name)}</span>
      </div>
      <span class="compat-pair-keys">${p.a.camelot} · ${p.b.camelot}</span>
      <span class="compat-pair-bpm">${p.a.bpm} / ${p.b.bpm} <small>${diff}</small></span>
      <span class="compat-match">${p.match}</span>
      <button type="button" class="btn btn-secondary btn-sm compat-play-a">▶A</button>
      <button type="button" class="btn btn-secondary btn-sm compat-play-b">▶B</button>
    `;
    row.querySelector('.compat-play-a')?.addEventListener('click', () => loadAndPlay(p.a.path, p.a.name, null));
    row.querySelector('.compat-play-b')?.addEventListener('click', () => loadAndPlay(p.b.path, p.b.name, null));
    el.appendChild(row);
    requestAnimationFrame(() => row.classList.remove('compat-track-new'));
  });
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
