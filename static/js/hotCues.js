// ── Hot Cues: отдельная панель, авторасстановка + ручное редактирование ──
import { formatTime, seekTo, getAudioBuffer, getCurrentStemPath, getElapsed } from './player.js';

const STORAGE_KEY = 'musicai_hot_cues';
const STORAGE_VERSION = 3;
/** Ручные метки поверх авто: авто даёт до 8, всего храним больше слотов. */
const MAX_HOT_CUES = 16;

/** DOM-идентификаторы панели Hot Cues (по умолчанию — hc*) */
const HC_IDS = {
  markersLayer: 'hcMarkersLayer',
  list: 'hcHotCuesList',
  loading: 'hcHotCuesLoading',
  error: 'hcHotCuesError',
  autoBtn: 'hcHotCuesAuto',
  addBtn: 'hcHotCuesAdd',
  clearBtn: 'hcHotCuesClear',
};

let domIds = { ...HC_IDS };

export function configureHotCuesDom(cfg) {
  domIds = { ...HC_IDS, ...cfg };
}

let markers = [];
let duration = 0;
/** Длительность, в которой были посчитаны маркеры (librosa / API) — для стыковки с Web Audio */
let markersRefDuration = null;
let currentPath = null;
let selectedSlot = null;

const $hc = key => {
  const id = domIds[key];
  return id ? document.getElementById(id) : null;
};

function _playbackDuration() {
  if (currentPath && getCurrentStemPath() === currentPath) {
    const b = getAudioBuffer();
    if (b?.duration > 0) return b.duration;
  }
  return duration > 0 ? duration : 0;
}

/** Время маркера в шкале воспроизведения (сек) для отрисовки и seek */
export function markerTimeForPlayback(m) {
  const bd = _playbackDuration();
  const t = Number(m.time);
  if (!bd || !Number.isFinite(t)) return 0;
  if (markersRefDuration && markersRefDuration > 0.15 && Math.abs(markersRefDuration - bd) > 0.2) {
    return Math.min(Math.max(0, t * bd / markersRefDuration), bd * 0.999);
  }
  return Math.min(Math.max(0, t), bd * 0.999);
}

function _loadLocal(path) {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const entry = raw[path];
    if (!entry) return null;
    if (Array.isArray(entry)) return { markers: entry, refDur: null };
    if (entry.markers && Array.isArray(entry.markers)) {
      return { markers: entry.markers, refDur: entry.refDur ?? null };
    }
  } catch {
    return null;
  }
  return null;
}

export function saveMarkersLocal(path, list, refDur = undefined) {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    all._v = STORAGE_VERSION;
    if (refDur === undefined) {
      all[path] = { markers: list, refDur: markersRefDuration };
    } else {
      all[path] = { markers: list, refDur };
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}

export function getMarkers() {
  return markers;
}

export async function autoPlaceHotCues(path) {
  const loading = $hc('loading');
  const errEl = $hc('error');
  if (loading) loading.classList.remove('hidden');
  if (errEl) errEl.classList.add('hidden');

  try {
    const res = await fetch('/api/hot_cues?path=' + encodeURIComponent(path));
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    markersRefDuration = data.duration > 0 ? data.duration : null;
    const bd = _playbackDuration();
    if (bd > 0) duration = bd;
    else duration = markersRefDuration || 0;

    markers = (data.markers || []).map(m => ({ ...m, source: 'auto' }));
    currentPath = path;
    saveMarkersLocal(path, markers, markersRefDuration);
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
  const bd = getCurrentStemPath() === path ? getAudioBuffer()?.duration : null;
  duration = dur ?? bd ?? 0;

  const pack = _loadLocal(path);
  markers = pack?.markers ? [...pack.markers] : [];
  markersRefDuration = pack?.refDur ?? null;
  selectedSlot = null;
  _render();
}

export function clearHotCuesUI() {
  markers = [];
  currentPath = null;
  selectedSlot = null;
  markersRefDuration = null;
  duration = 0;
  const layer = $hc('markersLayer');
  if (layer) layer.innerHTML = '';
  const list = $hc('list');
  if (list) list.innerHTML = _emptyListHtml();
  _syncAddCueBtn();
}

function _render() {
  _renderWaveMarkers();
  _renderList();
  _syncAddCueBtn();
}

function _emptyListHtml() {
  return `<div class="hc-empty hc-empty--guide">
    <p class="hc-empty-lead">Пока нет меток</p>
    <ul class="hc-empty-steps">
      <li><strong>Авто-метки</strong> — по структуре и сильным долям</li>
      <li><strong>Метка</strong> или клавиша <kbd class="hc-kbd">M</kbd> — в позиции плеера</li>
      <li><kbd class="hc-kbd">Shift</kbd> + клик по волне — метка в нужном месте</li>
    </ul>
  </div>`;
}

function _syncAddCueBtn() {
  const btn = document.getElementById(domIds.addBtn);
  if (!btn) return;
  const full = markers.length >= MAX_HOT_CUES;
  btn.disabled = full;
  btn.title = full
    ? `Максимум ${MAX_HOT_CUES} меток`
    : 'Метка в текущей позиции плеера (клавиша M)';
}

function _renderWaveMarkers() {
  const layer = $hc('markersLayer');
  const dur = _playbackDuration();
  if (!layer || !dur) return;
  layer.innerHTML = markers.map(m => {
    const sec = markerTimeForPlayback(m);
    const pct = Math.min(100, Math.max(0, (sec / dur) * 100));
    const cls = m.type === 'downbeat' ? 'tv-marker downbeat hc-wave-marker' : 'tv-marker section hc-wave-marker';
    return `<div class="${cls}" data-slot="${m.slot}" style="left:${pct}%"
      title="${m.label} · ${formatTime(sec)}"><span class="hc-wave-marker-num">${m.slot}</span></div>`;
  }).join('');

  layer.querySelectorAll('.tv-marker.hc-wave-marker').forEach(dom => {
    dom.addEventListener('click', e => {
      e.stopPropagation();
      const slot = parseInt(dom.dataset.slot, 10);
      selectSlot(slot);
      const m = markers.find(x => x.slot === slot);
      if (m) seekTo(markerTimeForPlayback(m));
    });
  });
}

function _renderList() {
  const list = $hc('list');
  if (!list) return;
  const dur = _playbackDuration();
  if (!markers.length) {
    list.innerHTML = _emptyListHtml();
    return;
  }
  list.innerHTML = markers.map(m => {
    const disp = markerTimeForPlayback(m);
    return `
    <div class="hc-item hc-pad${selectedSlot === m.slot ? ' active' : ''}" data-slot="${m.slot}">
      <span class="hc-slot" aria-hidden="true">${m.slot}</span>
      <div class="hc-meta">
        <input class="hc-label" data-slot="${m.slot}" value="${_esc(m.label)}" maxlength="24"/>
        <span class="hc-time hc-mono">${formatTime(disp)}</span>
      </div>
      <div class="hc-actions">
        <button type="button" class="hc-btn" data-act="seek" data-slot="${m.slot}" title="Перейти к метке">▶</button>
        <button type="button" class="hc-btn" data-act="set" data-slot="${m.slot}" title="Поставить метку сюда, где сейчас плеер">📍</button>
        <button type="button" class="hc-btn hc-del" data-act="del" data-slot="${m.slot}" title="Удалить метку">✕</button>
      </div>
    </div>
  `;
  }).join('');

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
      const act = btn.dataset.act;
      const m = markers.find(x => x.slot === slot);
      if (!m) return;
      if (act === 'seek') seekTo(markerTimeForPlayback(m));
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
  const m = markers.find(x => x.slot === slot);
  if (!m) return;
  m.time = Math.max(0, getElapsed());
  m.source = 'edited';
  markersRefDuration = null;
  _persist();
  _render();
}

export function deleteMarker(slot) {
  markers = markers.filter(m => m.slot !== slot);
  _reindexSlots();
  _persist();
  _render();
}

/** Метка в заданное время (сек), по шкале текущего трека. Возвращает false, если лимит или нет длительности. */
export function addMarkerAtTime(sec) {
  if (markers.length >= MAX_HOT_CUES) return false;
  const dur = _playbackDuration();
  if (!dur || dur <= 0) return false;
  const t = Math.max(0, Math.min(Number(sec) || 0, dur * 0.999));
  const nextSlot = markers.length ? Math.max(...markers.map(m => m.slot)) + 1 : 1;
  markers.push({
    slot: nextSlot,
    id: nextSlot,
    time: t,
    label: 'Метка ' + nextSlot,
    type: 'section',
    source: 'edited',
  });
  markers.sort((a, b) => a.time - b.time);
  _reindexSlots();
  markersRefDuration = null;
  _persist();
  _render();
  return true;
}

export function addMarker() {
  addMarkerAtTime(Math.max(0, getElapsed()));
}

function _reindexSlots() {
  markers.sort((a, b) => a.time - b.time);
  markers.forEach((m, i) => {
    m.slot = i + 1;
    m.id = i + 1;
  });
}

function _persist() {
  if (currentPath) saveMarkersLocal(currentPath, markers, markersRefDuration);
}

function _esc(s) {
  return String(s).replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function _eventClickTarget(e) {
  const n = e.target;
  if (n instanceof Element) return n;
  if (n && n.parentElement instanceof Element) return n.parentElement;
  return null;
}

let _hotCuesUiReady = false;

export function initHotCuesUI() {
  if (_hotCuesUiReady) return;
  const root = document.getElementById('panel-hotcues');
  if (!root) return;
  _hotCuesUiReady = true;

  root.addEventListener('click', async e => {
    const el = _eventClickTarget(e);
    if (!el) return;

    if (el.closest(`#${domIds.addBtn}`)) {
      e.preventDefault();
      const add = document.getElementById(domIds.addBtn);
      if (add?.disabled) return;
      addMarker();
      return;
    }

    if (el.closest(`#${domIds.clearBtn}`)) {
      e.preventDefault();
      if (!currentPath) return;
      if (!window.confirm('Сбросить все метки этого трека?')) return;
      markers = [];
      markersRefDuration = null;
      saveMarkersLocal(currentPath, [], null);
      _render();
      return;
    }

    if (el.closest(`#${domIds.autoBtn}`)) {
      e.preventDefault();
      if (!currentPath) return;
      try {
        await autoPlaceHotCues(currentPath);
      } catch { /* ошибка в UI */ }
    }
  });
  _syncAddCueBtn();
}

/** После загрузки буфера — пересчитать шкалу и перерисовать маркеры */
export function onHotCuesEngineLoaded(path) {
  if (path !== currentPath) return;
  const bd = getAudioBuffer()?.duration;
  if (bd > 0) duration = bd;
  _render();
}
