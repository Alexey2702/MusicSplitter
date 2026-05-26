// ── Player (single audio engine) ──
import { logDashboardActivity } from './dashboardActivity.js';

const playerBar       = document.getElementById('playerBar');
const playerIcon      = document.getElementById('playerIcon');
const playerTrackName = document.getElementById('playerTrackName');
const playerCurrent   = document.getElementById('playerCurrent');
const playerDuration  = document.getElementById('playerDuration');
const btnPlay         = document.getElementById('btnPlay');
const btnStop         = document.getElementById('btnStop');
const waveformCanvas  = document.getElementById('waveformCanvas');
const progressLine    = document.getElementById('progressLine');
const volumeSlider    = document.getElementById('volumeSlider');

let audioCtx         = null;
let analyserNode     = null;
let audioBuffer      = null;  // kept for waveform draw + trackView compat
let mediaEl          = null;  // HTMLAudioElement — actual playback engine
let mediaSource      = null;  // MediaElementSourceNode
let gainNode         = null;
let isPlaying        = false;
let rafId            = null;
let _currentStemPath = null;
let currentStemCard  = null;
let isLoadingAudio   = false;
let seekOffset       = 0;
let playlistQueue    = [];
let playlistIndex    = -1;
let playlistActive   = false;

const _tickCbs  = new Set();
const _stopCbs  = new Set();
const _loadCbs  = new Set();

export const stemIcons = { vocals: '🎤', drums: '🥁', bass: '🎸', other: '🎹', instrumental: '🎼' };

export function getCurrentStemPath() { return _currentStemPath; }
export function getIsPlaying()       { return isPlaying; }
export function getAudioBuffer()     { return audioBuffer; }
export function getSeekOffset()      { return seekOffset; }
export function getElapsed()         { return mediaEl ? mediaEl.currentTime : 0; }
export function getAnalyser()        { return analyserNode; }
export function getPlaylist()        { return playlistQueue.slice(); }
export function isPlaylistActive()   { return playlistActive; }

export function onTick(cb)  { _tickCbs.add(cb); }
export function offTick(cb) { _tickCbs.delete(cb); }
export function onStop(cb)  { _stopCbs.add(cb); }
export function offStop(cb) { _stopCbs.delete(cb); }
export function onLoad(cb)  { _loadCbs.add(cb); }
export function offLoad(cb) { _loadCbs.delete(cb); }

function _getCtx() {
  if (!audioCtx) {
    audioCtx     = new AudioContext();
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;
    // Один gain на всё приложение: иначе при каждом loadAndPlay старый узел оставался подключённым к analyser → наложение звука.
    gainNode = audioCtx.createGain();
    gainNode.gain.value = parseFloat(volumeSlider?.value ?? 0.8);
    gainNode.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);
  }
  return audioCtx;
}

function _killMedia() {
  cancelAnimationFrame(rafId);
  if (mediaSource) {
    try { mediaSource.disconnect(); } catch (e) { /* ignore */ }
    mediaSource = null;
  }
  if (mediaEl) {
    mediaEl.pause();
    mediaEl.src = '';
    mediaEl.onended = null;
    mediaEl.ontimeupdate = null;
  }
  isPlaying = false;
}

/** Остановить вторичные движки (стем-микшер и т.п.) без циклических импортов. */
function _notifyMainPlayerStarting() {
  window.dispatchEvent(new CustomEvent('musicai:mainPlayerLoad'));
}

export async function loadAndPlay(path, name, card) {
  if (isLoadingAudio && _currentStemPath === path) return;
  _killMedia();
  _notifyMainPlayerStarting();
  isLoadingAudio   = true;
  _currentStemPath = path;
  currentStemCard  = card || null;
  audioBuffer      = null;
  seekOffset       = 0;

  playerBar?.classList.remove('hidden');
  if (playerIcon) playerIcon.textContent = stemIcons[name] || '🎵';
  const baseName = name.replace(/\.[^.]+$/, '');
  playerTrackName.textContent = playlistActive && playlistQueue.length > 1
    ? `${playlistIndex + 1}/${playlistQueue.length} · ${baseName}`
    : baseName;
  playerCurrent.textContent   = '0:00';
  playerDuration.textContent  = '...';
  _setPlayBtn(true);

  const ctx = _getCtx();
  if (ctx.state === 'suspended') await ctx.resume();

  import('./trackView.js').then((m) => {
    m.pushAnalysisToBar(null);
    if (playlistActive && playlistIndex >= 0 && playlistQueue[playlistIndex]) {
      const t = playlistQueue[playlistIndex];
      if (t.bpm != null || t.camelot || t.key) {
        m.pushAnalysisToBar({
          bpm: t.bpm,
          camelot: t.camelot || t.key,
          key: t.key || '',
          mode: t.mode || '',
        });
      }
    }
  });

  mediaEl = new Audio();
  mediaEl.crossOrigin = 'anonymous';
  mediaEl.src = '/api/stream?path=' + encodeURIComponent(path);
  mediaEl.volume = 1;

  mediaSource = ctx.createMediaElementSource(mediaEl);
  gainNode.gain.value = parseFloat(volumeSlider?.value ?? 0.8);
  mediaSource.connect(gainNode);

  mediaEl.addEventListener('error', () => {
    if (_currentStemPath !== path) return;
    isLoadingAudio = false;
    isPlaying = false;
    _setPlayBtn(false);
    playerTrackName.textContent = baseName + ' (не удалось загрузить)';
    console.error('Audio stream error:', path);
  }, { once: true });

  mediaEl.addEventListener('loadedmetadata', () => {
    if (_currentStemPath !== path) return;
    playerDuration.textContent = formatTime(mediaEl.duration);
    isLoadingAudio = false;
  }, { once: true });

  mediaEl.addEventListener('ended', () => {
    if (playlistActive && playlistIndex < playlistQueue.length - 1) {
      playlistIndex += 1;
      const next = playlistQueue[playlistIndex];
      loadAndPlay(next.path, next.name, null);
      return;
    }
    playlistActive = false;
    isPlaying = false;
    seekOffset = 0;
    _setPlayBtn(false);
    if (progressLine) progressLine.style.width = '0%';
    playerCurrent.textContent = '0:00';
    cancelAnimationFrame(rafId);
    _stopCbs.forEach(cb => cb());
  });

  _fetchAnalysisForBar(path);

  await mediaEl.play().catch(e => {
    console.error('play error', e);
    playerTrackName.textContent = baseName + ' (ошибка воспроизведения)';
  });
  isPlaying = true;
  _tick();

  // ── Fetch full buffer in background for waveform + trackView ──
  fetch('/api/stream?path=' + encodeURIComponent(path))
    .then(r => r.arrayBuffer())
    .then(raw => ctx.decodeAudioData(raw))
    .then(buf => {
      if (_currentStemPath !== path) return;
      audioBuffer = buf;
      _drawWaveform(buf);
      _loadCbs.forEach(cb => cb(buf, path));
    })
    .catch(() => {});
}

export function seekTo(offset) {
  if (!mediaEl) return;
  const dur = mediaEl.duration || 0;
  seekOffset = Math.max(0, Math.min(offset, dur - 0.01));
  mediaEl.currentTime = seekOffset;
  const pct = dur > 0 ? seekOffset / dur * 100 : 0;
  if (progressLine) progressLine.style.width = pct + '%';
  playerCurrent.textContent = formatTime(seekOffset);
  _tickCbs.forEach(cb => cb(seekOffset, dur));
}

function _tick() {
  if (!isPlaying || !mediaEl) return;
  const elapsed = mediaEl.currentTime;
  const dur     = mediaEl.duration || 1;
  if (progressLine) progressLine.style.width = (elapsed / dur * 100) + '%';
  playerCurrent.textContent = formatTime(elapsed);
  _tickCbs.forEach(cb => cb(elapsed, dur));
  rafId = requestAnimationFrame(_tick);
}

function _setPlayBtn(playing) {
  if (btnPlay) btnPlay.textContent = playing ? '⏸' : '▶';
  if (currentStemCard) {
    currentStemCard.textContent = playing ? '⏸' : '▶';
    currentStemCard.classList.toggle('playing', playing);
  }
  const hcPlay = document.getElementById('hcBtnPlay');
  if (hcPlay) hcPlay.textContent = playing ? '⏸' : '▶';
  const tvPlay = document.getElementById('tvBtnPlay');
  if (tvPlay) tvPlay.textContent = playing ? '⏸' : '▶';
}

export function pauseAudio() {
  if (!isPlaying || !mediaEl) return;
  seekOffset = mediaEl.currentTime;
  mediaEl.pause();
  isPlaying = false;
  cancelAnimationFrame(rafId);
  _setPlayBtn(false);
}

export async function resumeAudio() {
  if (isPlaying || !mediaEl) return;
  if (mediaEl) mediaEl.volume = 1;
  const ctx = _getCtx();
  if (ctx.state === 'suspended') await ctx.resume();
  await mediaEl.play().catch(e => console.error('resume error', e));
  isPlaying = true;
  _tick();
  _setPlayBtn(true);
}

export function stopAudio() {
  _killMedia();
  playlistActive = false;
  seekOffset = 0;
  isLoadingAudio = false;
  if (progressLine) progressLine.style.width = '0%';
  playerCurrent.textContent = '0:00';
  _setPlayBtn(false);
  _stopCbs.forEach(cb => cb());
}

export function setPlaylist(tracks, autoPlay = false) {
  playlistQueue = (tracks || []).map(t => ({
    path: t.path,
    name: t.name,
    bpm: t.bpm,
    camelot: t.camelot,
    key: t.key,
    duration: t.duration,
    energy: t.energy,
    energy_level: t.energy_level,
    mood_tags: t.mood_tags,
  }));
  playlistIndex  = -1;
  playlistActive = playlistQueue.length > 0;
  if (autoPlay && playlistQueue.length) playPlaylistFrom(0);
}

/** Короткий предпросмотр фрагмента без смены основного UI плейлиста (отдельный Audio). */
export function playSnippet(path, startSec = 0, lengthSec = 7.5) {
  return new Promise(resolve => {
    pauseAudio();
    window.dispatchEvent(new CustomEvent('musicai:mainPlayerLoad'));
    const el = new Audio();
    el.src = '/api/stream?path=' + encodeURIComponent(path);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { el.pause(); el.src = ''; } catch (e) { /* ignore */ }
      resolve();
    };
    el.addEventListener('loadedmetadata', () => {
      const dur = el.duration || 0;
      const start = Math.max(0, Math.min(startSec, Math.max(0, dur - 0.05)));
      const endT = start + lengthSec;
      el.currentTime = start;
      el.addEventListener('timeupdate', function onT() {
        if (el.currentTime >= endT - 0.03 || el.ended) {
          el.removeEventListener('timeupdate', onT);
          finish();
        }
      });
      el.play().catch(() => finish());
    }, { once: true });
    el.addEventListener('error', finish, { once: true });
    setTimeout(finish, (lengthSec + 3) * 1000);
  });
}

export function clearPlaylist() {
  playlistQueue  = [];
  playlistIndex  = -1;
  playlistActive = false;
}

export function playPlaylistFrom(index = 0) {
  if (!playlistQueue.length) return;
  playlistActive = true;
  playlistIndex  = Math.max(0, Math.min(index, playlistQueue.length - 1));
  const t = playlistQueue[playlistIndex];
  loadAndPlay(t.path, t.name, null);
}

function _drawWaveform(buffer) {
  const canvas = waveformCanvas;
  if (!canvas) return;
  const ctx    = canvas.getContext('2d');
  const W      = canvas.parentElement.offsetWidth || 400;
  const H      = canvas.parentElement.offsetHeight || 36;
  canvas.width  = W;
  canvas.height = H;
  const data = buffer.getChannelData(0);
  const step = Math.ceil(data.length / W);
  const amp  = H / 2;
  ctx.clearRect(0, 0, W, H);
  for (let i = 0; i < W; i++) {
    let min = 1, max = -1;
    for (let j = 0; j < step; j++) {
      const v = data[i * step + j] || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const alpha = 0.3 + Math.abs(max - min) * 0.7;
    ctx.fillStyle = `rgba(167,139,250,${alpha})`;
    ctx.fillRect(i, (1 + min) * amp, 1, Math.max(1, (max - min) * amp));
  }
}

export function formatTime(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// ── Bottom bar events ──
if (waveformCanvas) {
  waveformCanvas.addEventListener('click', e => {
    if (!mediaEl || !mediaEl.duration) return;
    const rect = waveformCanvas.getBoundingClientRect();
    const pct  = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
    seekTo(pct * mediaEl.duration);
  });
}

btnPlay?.addEventListener('click', () => {
  if (isPlaying) pauseAudio(); else resumeAudio();
});

btnStop?.addEventListener('click', () => {
  stopAudio();
  _currentStemPath = null;
  playerBar?.classList.add('hidden');
  document.querySelectorAll('.stem-play-btn').forEach(b => {
    b.textContent = '▶'; b.classList.remove('playing');
  });
});

const btnPrev = document.getElementById('btnPrev');
const btnNext = document.getElementById('btnNext');
btnPrev?.addEventListener('click', () => {
  if (!playlistActive || playlistIndex <= 0) return;
  playPlaylistFrom(playlistIndex - 1);
});
btnNext?.addEventListener('click', () => {
  if (!playlistActive || playlistIndex < 0 || playlistIndex >= playlistQueue.length - 1) return;
  playPlaylistFrom(playlistIndex + 1);
});

document.getElementById('btnOpenTrackView')?.addEventListener('click', () => {
  if (!_currentStemPath) return;
  import('./trackView.js').then(m => {
    m.openTrackView({
      path: _currentStemPath,
      name: playerTrackName.textContent,
      size: 0,
    });
    import('./nav.js').then(n => n.showPanel('track'));
  });
});

// ── BPM/key в нижней панели (быстрый анализ, один раз на трек) ──
const _barAnalysisDone = new Set();

function _fetchAnalysisForBar(path) {
  if (_barAnalysisDone.has(path)) return;
  _barAnalysisDone.add(path);
  fetch('/api/analyze?path=' + encodeURIComponent(path) + '&fast=1')
    .then(r => r.json())
    .then(data => {
      if (path !== _currentStemPath || data.error) return;
      import('./trackView.js').then(m => m.pushAnalysisToBar(data));
      logDashboardActivity(path, 'analyze');
    })
    .catch(() => {});
}

volumeSlider?.addEventListener('input', () => {
  const v = parseFloat(volumeSlider?.value ?? 1);
  _getCtx();
  if (gainNode) gainNode.gain.value = v;
  if (mediaEl) mediaEl.volume = 1;
});

/** Не перехватывать пробел в полях ввода и на слайдерах */
function _keyboardTargetConsumesSpace(el) {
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

document.addEventListener('keydown', e => {
  if (e.code !== 'Space' || e.repeat) return;
  if (_keyboardTargetConsumesSpace(e.target)) return;
  if (!mediaEl || !mediaEl.src) return;
  e.preventDefault();
  if (isPlaying) pauseAudio();
  else void resumeAudio();
});
