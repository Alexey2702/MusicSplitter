// ── Панель «Hot Cues» — отдельный режим с собственной волной и метками ──
import {
  formatTime,
  loadAndPlay,
  pauseAudio,
  resumeAudio,
  stopAudio,
  seekTo,
  getIsPlaying,
  getCurrentStemPath,
  getAudioBuffer,
  getElapsed,
  onTick,
  onStop,
  onLoad,
} from './player.js';
import {
  configureHotCuesDom,
  loadHotCuesForTrack,
  initHotCuesUI,
  onHotCuesEngineLoaded,
  addMarker,
  addMarkerAtTime,
} from './hotCues.js';
import { showPanel } from './nav.js';

const FILES_MODE_KEY = 'files_open_mode';

const hcWaveCanvas = document.getElementById('hcWaveCanvas');
const hcProgress = document.getElementById('hcProgress');
const hcCurrent = document.getElementById('hcCurrent');
const hcDuration = document.getElementById('hcDuration');
const hcTitle = document.getElementById('hcTitle');
const hcMeta = document.getElementById('hcMeta');
const hcEmpty = document.getElementById('hcEmptyState');
const hcBody = document.getElementById('hcMainBody');
const hcBtnPlay = document.getElementById('hcBtnPlay');
const hcBtnStop = document.getElementById('hcBtnStop');
const hcBtnBack10 = document.getElementById('hcBtnBack10');
const hcBtnFwd10 = document.getElementById('hcBtnFwd10');
const hcVolume = document.getElementById('hcVolume');
const hcVolumeVal = document.getElementById('hcVolumeVal');
const hcPickFile = document.getElementById('hcPickFile');
const hcWaveWrap = document.getElementById('hcWaveWrap');

let hcCurrentFile = null;
let _pendingHc = null;

function _panelActive() {
  const p = document.getElementById('panel-hotcues');
  return p && !p.classList.contains('hidden');
}

function _drawHcWaveform(buffer) {
  const canvas = hcWaveCanvas;
  if (!canvas || !buffer) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.offsetWidth || 800;
  const H = canvas.offsetHeight || 120;
  canvas.width = W;
  canvas.height = H;

  const data = buffer.getChannelData(0);
  const step = Math.ceil(data.length / W);
  const amp = H / 2;
  ctx.clearRect(0, 0, W, H);

  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    ctx.beginPath();
    ctx.moveTo(0, (H / 4) * i);
    ctx.lineTo(W, (H / 4) * i);
    ctx.stroke();
  }

  for (let i = 0; i < W; i++) {
    let min = 1;
    let max = -1;
    for (let j = 0; j < step; j++) {
      const v = data[i * step + j] || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const intensity = Math.abs(max - min);
    const alpha = 0.25 + intensity * 0.75;
    const r = Math.round(124 + (34 - 124) * (i / W));
    const g = Math.round(92 + (211 - 92) * (i / W));
    const b = Math.round(252 + (160 - 252) * (i / W));
    ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
    ctx.fillRect(i, (1 + min) * amp, 1, Math.max(1, (max - min) * amp));
  }
}

function _syncHcHeader() {
  if (!hcCurrentFile) {
    hcEmpty?.classList.remove('hidden');
    hcBody?.classList.add('hidden');
    return;
  }
  hcEmpty?.classList.add('hidden');
  hcBody?.classList.remove('hidden');
  hcTitle.textContent = hcCurrentFile.name.replace(/\.[^.]+$/, '');
  hcMeta.textContent = hcCurrentFile.path;
  hcMeta.title = hcCurrentFile.path;
}

function _onHcTick(elapsed, dur) {
  if (!_panelActive()) return;
  const buf = getAudioBuffer();
  const d = buf?.duration > 0 && getCurrentStemPath() === hcCurrentFile?.path ? buf.duration : dur;
  if (hcProgress) hcProgress.style.width = `${(elapsed / d) * 100}%`;
  if (hcCurrent) hcCurrent.textContent = formatTime(elapsed);
  if (hcBtnPlay) hcBtnPlay.textContent = '⏸';
}

function _onHcStop() {
  if (!_panelActive()) return;
  if (hcProgress) hcProgress.style.width = '0%';
  if (hcCurrent) hcCurrent.textContent = '0:00';
  if (hcBtnPlay) hcBtnPlay.textContent = '▶';
}

function _hcTypingOrRangeFocus() {
  const el = document.activeElement;
  if (!el || !(el instanceof Element)) return false;
  if (el.isContentEditable) return true;
  const t = el.tagName;
  if (t === 'TEXTAREA' || t === 'SELECT') return true;
  if (t === 'INPUT') {
    const typ = (el.type || '').toLowerCase();
    if (typ === 'range' || typ === 'color' || typ === 'file') return true;
    if (typ === 'button' || typ === 'submit' || typ === 'checkbox' || typ === 'radio' || typ === 'reset') return false;
    return true;
  }
  return false;
}

function _syncHcVolumeFromPlayer() {
  const bottom = document.getElementById('volumeSlider');
  if (!hcVolume || !bottom) return;
  const v = parseFloat(bottom.value);
  if (!Number.isFinite(v)) return;
  hcVolume.value = String(v);
  if (hcVolumeVal) hcVolumeVal.textContent = `${Math.round(v * 100)}%`;
}

function _onHcKeydown(e) {
  if (!_panelActive() || !hcCurrentFile) return;
  if (_hcTypingOrRangeFocus()) return;

  if (e.code === 'KeyM' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    addMarker();
    return;
  }

  if (e.code === 'ArrowLeft') {
    e.preventDefault();
    seekTo(Math.max(0, getElapsed() - 5));
    return;
  }
  if (e.code === 'ArrowRight') {
    e.preventDefault();
    const buf = getAudioBuffer();
    const d = buf?.duration > 0 && getCurrentStemPath() === hcCurrentFile.path ? buf.duration : 0;
    if (d > 0) seekTo(Math.min(d - 0.02, getElapsed() + 5));
    return;
  }
}

function _onHcEngineLoad(buffer, path) {
  if (path !== hcCurrentFile?.path || !_pendingHc) return;
  _pendingHc = null;
  hcDuration.textContent = formatTime(buffer.duration);
  _drawHcWaveform(buffer);
  onHotCuesEngineLoaded(path);
  loadHotCuesForTrack(path, buffer.duration);
}

function _wireEngineHooks() {
  onTick(_onHcTick);
  onStop(_onHcStop);
  onLoad(_onHcEngineLoad);
}

let _wired = false;
let _hcResizeObs = null;

function ensureWired() {
  if (_wired) return;
  _wired = true;
  configureHotCuesDom({});
  initHotCuesUI();
  _wireEngineHooks();

  document.addEventListener('keydown', _onHcKeydown);

  if (hcWaveWrap && typeof ResizeObserver !== 'undefined') {
    _hcResizeObs = new ResizeObserver(() => {
      if (!_panelActive() || !hcCurrentFile) return;
      if (getCurrentStemPath() !== hcCurrentFile.path) return;
      const buf = getAudioBuffer();
      if (buf) _drawHcWaveform(buf);
    });
    _hcResizeObs.observe(hcWaveWrap);
  }

  hcBtnPlay?.addEventListener('click', () => {
    if (getIsPlaying()) {
      pauseAudio();
      hcBtnPlay.textContent = '▶';
    } else {
      resumeAudio();
      hcBtnPlay.textContent = '⏸';
    }
  });
  hcBtnStop?.addEventListener('click', () => stopAudio());
  hcBtnBack10?.addEventListener('click', () => seekTo(getElapsed() - 10));
  hcBtnFwd10?.addEventListener('click', () => seekTo(getElapsed() + 10));

  hcVolume?.addEventListener('input', () => {
    const v = parseFloat(hcVolume.value);
    if (hcVolumeVal) hcVolumeVal.textContent = `${Math.round(v * 100)}%`;
    const bottomSlider = document.getElementById('volumeSlider');
    if (bottomSlider) bottomSlider.value = v;
    bottomSlider?.dispatchEvent(new Event('input'));
  });

  hcWaveCanvas?.addEventListener('click', e => {
    const buf = getAudioBuffer();
    if (!buf || getCurrentStemPath() !== hcCurrentFile?.path) return;
    const rect = hcWaveCanvas.getBoundingClientRect();
    const pct = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
    const t = pct * buf.duration;
    if (e.shiftKey) {
      addMarkerAtTime(t);
      return;
    }
    seekTo(t);
  });

  hcPickFile?.addEventListener('click', () => {
    sessionStorage.setItem(FILES_MODE_KEY, 'hotcues');
    showPanel('files');
  });

  document.getElementById('hcEmptyGoFiles')?.addEventListener('click', () => {
    sessionStorage.setItem(FILES_MODE_KEY, 'hotcues');
    showPanel('files');
  });
}

/** Открыть панель Hot Cues и загрузить трек (тот же движок, что и в «Трек»). */
export async function openHotCuesForFile(file) {
  ensureWired();
  hcCurrentFile = file;
  _syncHcHeader();

  showPanel('hotcues');
  _syncHcVolumeFromPlayer();

  if (getCurrentStemPath() === file.path && getAudioBuffer()) {
    const buf = getAudioBuffer();
    hcDuration.textContent = formatTime(buf.duration);
    _drawHcWaveform(buf);
    loadHotCuesForTrack(file.path, buf.duration);
    onHotCuesEngineLoaded(file.path);
    hcBtnPlay.textContent = getIsPlaying() ? '⏸' : '▶';
    const elapsed = getElapsed();
    if (hcProgress && buf.duration) hcProgress.style.width = `${(elapsed / buf.duration) * 100}%`;
    if (hcCurrent) hcCurrent.textContent = formatTime(elapsed);
    _pendingHc = null;
  } else {
    _pendingHc = file;
    hcDuration.textContent = '...';
    if (hcProgress) hcProgress.style.width = '0%';
    if (hcCurrent) hcCurrent.textContent = '0:00';
    hcBtnPlay.textContent = '▶';
    loadAndPlay(file.path, file.name, null);
    loadHotCuesForTrack(file.path, null);
  }
}

export function onHotCuesPanelShow() {
  ensureWired();
  if (!hcCurrentFile) {
    _syncHcHeader();
    return;
  }
  _syncHcVolumeFromPlayer();
  if (getCurrentStemPath() === hcCurrentFile.path && getAudioBuffer()) {
    const buf = getAudioBuffer();
    requestAnimationFrame(() => {
      _drawHcWaveform(buf);
      hcDuration.textContent = formatTime(buf.duration);
      loadHotCuesForTrack(hcCurrentFile.path, buf.duration);
      onHotCuesEngineLoaded(hcCurrentFile.path);
      const elapsed = getElapsed();
      if (hcProgress && buf.duration) hcProgress.style.width = `${(elapsed / buf.duration) * 100}%`;
      if (hcCurrent) hcCurrent.textContent = formatTime(elapsed);
      hcBtnPlay.textContent = getIsPlaying() ? '⏸' : '▶';
    });
  }
}
