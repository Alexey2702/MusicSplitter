// ── Hot Cues: авторасстановка + ручное редактирование ──
import { formatTime, seekTo, getAudioBuffer } from './player.js';

const STORAGE_KEY = 'musicai_hot_cues';
const STORAGE_VERSION = 2; // bump when auto-placement algorithm changes

let markers = [];
let duration = 0;
let currentPath = null;
let selectedSlot = null;

const markersLayer = () => document.getElementById('tvMarkersLayer');
const markersList  = () => document.getElementById('tvHotCuesList');

function _loadLocal(path) {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (raw._v !== STORAGE_VERSION) return null;
    return raw[path] || null;
  } catch {
    return null;
  }
}

export function saveMarkersLocal(path, list) {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    all._v = STORAGE_VERSION;
    all[path] = list;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}

export function getMarkers() {
  return markers;
}

export async function autoPlaceHotCues(path) {
  const loading = document.getElementById('tvHotCuesLoading');
  const errEl   = document.getElementById('tvHotCuesError');
  if (loading) loading.classList.remove('hidden');
  if (errEl) errEl.classList.add('hidden');

  try {
    const res  = await fetch('/api/hot_cues?path=' + encodeURIComponent(path));
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    duration = data.duration || (getAudioBuffer()?.duration ?? 0);
    markers = (data.markers || []).map(m => ({ ...m, source: 'auto' }));
    currentPath = path;
    duration = data.duration || duration;
    saveMarkersLocal(path, markers);
    _render();
    import('./dashboardActivity.js').then(m => m.logDashboardActivity(path, 'hotcues'));
    return markers;
  } catch (e) {
    if (errEl) {
      errEl.textContent = '⚠️ ' + (e.message || 'Ошибка');
      errEl.classList.remove('hidden');
    }
    throw e;
  } finally {
    if (loading) loading.classList.add('hidden');
  }
}

export function loadHotCuesForTrack(path, dur) {
  currentPath = path;
  duration = dur || getAudioBuffer()?.duration || 0;
  const saved = _loadLocal(path);
  markers = saved ? [...saved] : [];
  selectedSlot = null;
  _render();
}

export function clearHotCuesUI() {
  markers = [];
  currentPath = null;
  selectedSlot = null;
  const layer = markersLayer();
  if (layer) layer.innerHTML = '';
  const list = markersList();
  if (list) list.innerHTML = '<p class="hc-empty">Нажмите «Расставить автоматически»</p>';
}

function _render() {
  _renderWaveMarkers();
  _renderList();
}

function _renderWaveMarkers() {
  const layer = markersLayer();
  if (!layer || !duration) return;
  layer.innerHTML = markers.map(m => {
    const pct = Math.min(100, Math.max(0, (m.time / duration) * 100));
    const cls = m.type === 'downbeat' ? 'tv-marker downbeat' : 'tv-marker section';
    return `<div class="${cls}" data-slot="${m.slot}" style="left:${pct}%"
      title="${m.label} · ${formatTime(m.time)}"><span>${m.slot}</span></div>`;
  }).join('');

  layer.querySelectorAll('.tv-marker').forEach(el => {
    el.addEventListener('click', e => {
      e.stopPropagation();
      const slot = parseInt(el.dataset.slot, 10);
      selectSlot(slot);
      const m = markers.find(x => x.slot === slot);
      if (m) seekTo(m.time);
    });
  });
}

function _renderList() {
  const list = markersList();
  if (!list) return;
  if (!markers.length) {
    list.innerHTML = '<p class="hc-empty">Нажмите «Расставить автоматически»</p>';
    return;
  }
  list.innerHTML = markers.map(m => `
    <div class="hc-item${selectedSlot === m.slot ? ' active' : ''}" data-slot="${m.slot}">
      <span class="hc-slot">${m.slot}</span>
      <div class="hc-meta">
        <input class="hc-label" data-slot="${m.slot}" value="${_esc(m.label)}" maxlength="24"/>
        <span class="hc-time">${formatTime(m.time)}</span>
      </div>
      <div class="hc-actions">
        <button type="button" class="hc-btn" data-act="seek" data-slot="${m.slot}" title="Перейти">▶</button>
        <button type="button" class="hc-btn" data-act="set" data-slot="${m.slot}" title="На текущей позиции">📍</button>
        <button type="button" class="hc-btn hc-del" data-act="del" data-slot="${m.slot}" title="Удалить">✕</button>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('.hc-label').forEach(inp => {
    inp.addEventListener('change', () => {
      const slot = parseInt(inp.dataset.slot, 10);
      const m = markers.find(x => x.slot === slot);
      if (m) {
        m.label = inp.value.trim() || 'Cue';
        m.source = 'edited';
        _persist();
      }
    });
  });

  list.querySelectorAll('.hc-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const slot = parseInt(btn.dataset.slot, 10);
      const act  = btn.dataset.act;
      const m    = markers.find(x => x.slot === slot);
      if (!m) return;
      if (act === 'seek') seekTo(m.time);
      if (act === 'set') setMarkerAtPlayhead(slot);
      if (act === 'del') deleteMarker(slot);
    });
  });

  list.querySelectorAll('.hc-item').forEach(row => {
    row.addEventListener('click', e => {
      if (e.target.closest('input,button')) return;
      selectSlot(parseInt(row.dataset.slot, 10));
    });
  });
}

function selectSlot(slot) {
  selectedSlot = slot;
  _renderList();
}

export function setMarkerAtPlayhead(slot) {
  import('./player.js').then(({ getElapsed }) => {
    const m = markers.find(x => x.slot === slot);
    if (!m) return;
    m.time = Math.max(0, getElapsed());
    m.source = 'edited';
    _persist();
    _render();
  });
}

export function deleteMarker(slot) {
  markers = markers.filter(m => m.slot !== slot);
  _reindexSlots();
  _persist();
  _render();
}

export function addMarker() {
  if (markers.length >= 8) return;
  import('./player.js').then(({ getElapsed }) => {
    const slot = markers.length ? Math.max(...markers.map(m => m.slot)) + 1 : 1;
    markers.push({
      slot,
      id: slot,
      time: getElapsed(),
      label: 'Cue ' + slot,
      type: 'section',
      source: 'edited',
    });
    markers.sort((a, b) => a.time - b.time);
    _reindexSlots();
    _persist();
    _render();
  });
}

function _reindexSlots() {
  markers.sort((a, b) => a.time - b.time);
  markers.forEach((m, i) => {
    m.slot = i + 1;
    m.id = i + 1;
  });
}

function _persist() {
  if (currentPath) saveMarkersLocal(currentPath, markers);
}

function _esc(s) {
  return String(s).replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

let _hotCuesUiReady = false;

export function initHotCuesUI() {
  if (_hotCuesUiReady) return;
  _hotCuesUiReady = true;
  document.getElementById('tvHotCuesAuto')?.addEventListener('click', async () => {
    if (!currentPath) return;
    try {
      await autoPlaceHotCues(currentPath);
    } catch { /* shown in UI */ }
  });
  document.getElementById('tvHotCuesAdd')?.addEventListener('click', addMarker);
  document.getElementById('tvHotCuesClear')?.addEventListener('click', () => {
    if (!currentPath) return;
    markers = [];
    saveMarkersLocal(currentPath, []);
    _render();
  });
}
