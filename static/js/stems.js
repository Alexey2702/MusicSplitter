// ── Stem Splitter ──
import { state } from './state.js';
import { stemIcons, pauseAudio } from './player.js';
import { openFilePicker, openFolderPicker } from './filePicker.js';
import { logDashboardActivity } from './dashboardActivity.js';
import { pathFromFileInput } from './audioPath.js';

const dropZone           = document.getElementById('dropZone');
const fileInfo           = document.getElementById('fileInfo');
const fileNameEl         = document.getElementById('fileName');
const filePathEl         = document.getElementById('filePath');
const btnClearFile       = document.getElementById('btnClearFile');
const outputCard         = document.getElementById('outputCard');
const outputDirInput     = document.getElementById('outputDir');
const btnPickFolder      = document.getElementById('btnPickFolder');
const btnSeparate        = document.getElementById('btnSeparate');
const btnSeparateText    = document.getElementById('btnSeparateText');
const stemsSeparateFill  = document.getElementById('stemsSeparateFill');
const stemsSeparateWrap  = document.getElementById('stemsSeparateWrap');
const stemsSeparateMeta  = document.getElementById('stemsSeparateMeta');
const progressStage      = document.getElementById('progressStage');
const progressPct        = document.getElementById('progressPct');
const progressMsg        = document.getElementById('progressMsg');
const stemsResult        = document.getElementById('stemsResult');
const stemsEmpty         = document.getElementById('stemsEmpty');
const stemsWorkHero      = document.getElementById('stemsWorkHero');
const stemsHeroDrop      = document.getElementById('stemsHeroDrop');
const stemsWorkPending   = document.getElementById('stemsWorkPending');
const stemsPendingName   = document.getElementById('stemsPendingName');

const STEM_LABELS = {
  vocals: 'Вокал',
  drums: 'Барабаны',
  bass: 'Бас',
  other: 'Прочее',
  instrumental: 'Инструментал',
};

const STEM_WAVE_RGB = {
  vocals: '251,191,36',
  drums: '244,114,182',
  bass: '56,189,248',
  other: '167,139,250',
  instrumental: '148,163,184',
};

/** Текущий открытый в микшере результат (BPM/Key, экспорт). */
let _stemsSession = { dir: null, mode: null, inputPath: null };

function _shortName(path) {
  const p = (path || '').replace(/\\/g, '/').split('/');
  return p[p.length - 1] || '—';
}

function _refreshWorkspace() {
  const hasFile = !!state.selectedFile;
  const hasResult = stemsResult && !stemsResult.classList.contains('hidden');
  if (hasResult) {
    stemsWorkHero?.classList.add('hidden');
    stemsWorkPending?.classList.add('hidden');
    return;
  }
  if (hasFile) {
    stemsWorkHero?.classList.add('hidden');
    stemsWorkPending?.classList.remove('hidden');
    if (stemsPendingName) stemsPendingName.textContent = _shortName(state.selectedFile);
  } else {
    stemsWorkHero?.classList.remove('hidden');
    stemsWorkPending?.classList.add('hidden');
  }
}

function _bindDrag(el) {
  if (!el) return;
  el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drag-over'); });
  el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    try {
      const path = await pathFromFileInput(file);
      if (path) setFile(path);
    } catch (err) {
      showError(err.message || 'Не удалось открыть файл');
    }
  });
}

_bindDrag(dropZone);
_bindDrag(stemsHeroDrop);

document.querySelectorAll('.stems-pick-file').forEach((btn) => {
  btn.addEventListener('click', () => openFilePicker((path) => setFile(path)));
});

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#panel-stems .mode-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.currentMode = btn.dataset.mode;
    outputCard.classList.add('hidden');
    updateSeparateBtn();
  });
});
outputCard.classList.add('hidden');

btnClearFile.addEventListener('click', () => {
  state.selectedFile = null;
  fileInfo.classList.add('hidden');
  dropZone.classList.remove('hidden');
  stemsResult.classList.add('hidden');
  if (stemsEmpty) stemsEmpty.classList.add('hidden');
  updateSeparateBtn();
  _refreshWorkspace();
});

btnPickFolder.addEventListener('click', () => {
  openFolderPicker((path) => {
    state.outputDir = path;
    outputDirInput.value = path;
    updateSeparateBtn();
  });
});

function updateSeparateBtn() {
  btnSeparate.disabled = !state.selectedFile;
}

export function setFile(path) {
  if (!path || typeof path !== 'string') return;
  state.selectedFile = path;
  logDashboardActivity(path, 'stems');
  const parts = path.replace(/\\/g, '/').split('/');
  fileNameEl.textContent = parts[parts.length - 1];
  filePathEl.textContent = path;
  dropZone.classList.add('hidden');
  fileInfo.classList.remove('hidden');
  updateSeparateBtn();
  _refreshWorkspace();
}

function _setSeparateProgress(pct) {
  if (stemsSeparateFill) stemsSeparateFill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
}

function _resetSeparateUi() {
  stemsSeparateWrap?.classList.remove('is-processing');
  stemsSeparateMeta?.classList.add('hidden');
  progressMsg?.classList.add('hidden');
  _setSeparateProgress(0);
  btnSeparateText.textContent = 'Разделить трек';
  btnSeparate.disabled = !state.selectedFile;
}

btnSeparate.addEventListener('click', async () => {
  if (!state.selectedFile) return;
  stemsResult.classList.add('hidden');
  if (stemsEmpty) stemsEmpty.classList.add('hidden');
  btnSeparate.disabled = true;
  btnSeparateText.textContent = 'Обработка…';
  stemsSeparateWrap?.classList.add('is-processing');
  stemsSeparateMeta?.classList.remove('hidden');
  progressMsg?.classList.remove('hidden');
  progressMsg.style.color = '';
  _setSeparateProgress(0);
  progressPct.textContent = '0%';
  progressStage.textContent = 'Запуск…';

  const separateRunMode = state.currentMode;
  const separateRunInput = state.selectedFile;

  const body = { input_path: state.selectedFile, mode: state.currentMode };

  const res = await fetch('/api/separate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data.error) {
    showError(data.error);
    return;
  }
  startPolling(separateRunMode, separateRunInput);
});

function startPolling(mode, inputPath) {
  state.progressInterval = setInterval(async () => {
    const res = await fetch('/api/progress');
    const s = await res.json();
    const pct = s.progress || 0;
    _setSeparateProgress(pct);
    progressPct.textContent = `${pct}%`;
    progressStage.textContent = stageLabel(s.stage);
    if (s.message) progressMsg.textContent = s.message;

    if (s.done) {
      clearInterval(state.progressInterval);
      if (s.error) {
        showError(s.error);
      } else {
        _setSeparateProgress(100);
        progressPct.textContent = '100%';
        progressStage.textContent = 'Готово';
        btnSeparateText.textContent = 'Разделить трек';
        btnSeparate.disabled = false;
        stemsSeparateWrap?.classList.remove('is-processing');
        const outDir = s.output_dir;
        if (outDir) loadStems(outDir, { mode, inputPath });
      }
    }
  }, 600);
}

function stageLabel(stage) {
  const map = {
    loading_model: 'Загрузка модели',
    loading_audio: 'Загрузка аудио',
    preprocessing: 'Подготовка',
    separation: 'Разделение',
    saving: 'Сохранение',
  };
  return map[stage] || stage || '…';
}

async function saveStemsExportToFolder(dir) {
  if (!dir) return;
  const prev = { ..._stemsSession };
  const res = await fetch('/api/save_two_stems', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ output_dir: dir }),
  });
  const data = await res.json();
  if (data.error) {
    showError(data.error);
    return;
  }
  loadStems(data.dir, {
    mode: prev.mode || state.currentMode,
    inputPath: prev.inputPath,
  });
}

function loadStems(dir, ctx = {}) {
  const stemMode = ctx.mode || state.currentMode;
  const inputPath = ctx.inputPath != null ? ctx.inputPath : state.selectedFile;
  _stemsSession = { dir, mode: stemMode, inputPath };

  fetch('/api/stems_list?dir=' + encodeURIComponent(dir) + '&mode=' + encodeURIComponent(stemMode))
    .then((r) => r.json())
    .then((data) => _buildMixer(data.stems, dir, !!data.export_pending, { stemMode, inputPath }))
    .then(() => {
      stemsResult.classList.remove('hidden');
      if (stemsEmpty) stemsEmpty.classList.add('hidden');
      _refreshWorkspace();
    });
}

async function _refreshStemsSessionMeta(inputPath) {
  const wrap = document.getElementById('smxSessionMeta');
  const bpmEl = document.getElementById('smxMetaBpm');
  const keyEl = document.getElementById('smxMetaKey');
  if (!wrap || !bpmEl || !keyEl) return;
  if (!inputPath) {
    bpmEl.textContent = '—';
    keyEl.textContent = '—';
    wrap.classList.add('smx-session-meta--empty');
    return;
  }
  wrap.classList.remove('smx-session-meta--empty');
  bpmEl.textContent = '…';
  keyEl.textContent = '…';
  try {
    const r = await fetch('/api/analyze?path=' + encodeURIComponent(inputPath) + '&fast=1');
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    bpmEl.textContent = d.bpm != null ? `${Math.round(d.bpm)} BPM` : '—';
    keyEl.textContent = d.camelot || '—';
    wrap.classList.remove('smx-session-meta--empty');
  } catch {
    bpmEl.textContent = '—';
    keyEl.textContent = '—';
    wrap.classList.add('smx-session-meta--empty');
  }
}

const _mixer = {
  ctx: null,
  tracks: [],
  masterGain: null,
  playingAll: false,
  startedAt: 0,
  seekOff: 0,
  rafId: null,
  viewMode: 'wave',
  outputDir: '',
};

function _getMixCtx() {
  if (!_mixer.ctx) _mixer.ctx = new AudioContext();
  return _mixer.ctx;
}

function _ensureMaster(ctx) {
  if (!_mixer.masterGain) {
    _mixer.masterGain = ctx.createGain();
    _mixer.masterGain.gain.value = 1;
    _mixer.masterGain.connect(ctx.destination);
  }
}

function _stopMixer() {
  cancelAnimationFrame(_mixer.rafId);
  _mixer.tracks.forEach((t) => {
    if (t.source) {
      try { t.source.stop(); } catch (e) { /* ignore */ }
      t.source = null;
    }
  });
  _mixer.playingAll = false;
  document.querySelectorAll('.smx-row').forEach((r) => r.classList.remove('is-playing-lane'));
}

function _startMixerFrom(offset) {
  _stopMixer();
  const ctx = _getMixCtx();
  _ensureMaster(ctx);
  const duration = _mixer.tracks[0]?.buf?.duration || 0;
  _mixer.tracks.forEach((t) => {
    if (!t.buf) return;
    t.source = ctx.createBufferSource();
    t.source.buffer = t.buf;
    t.source.connect(t.gainNode);
    t.source.start(0, offset);
  });
  _mixer.startedAt = ctx.currentTime - offset;
  _mixer.seekOff = offset;
  _mixer.playingAll = true;
  document.querySelectorAll('.smx-row').forEach((r) => r.classList.add('is-playing-lane'));
  _tickMixer(duration);
}

function _tickMixer(duration) {
  if (!_mixer.playingAll) return;
  const elapsed = Math.min(_mixer.ctx.currentTime - _mixer.startedAt, duration);
  const pct = (elapsed / duration) * 100;
  document.querySelectorAll('.smx-progress').forEach((el) => { el.style.width = `${pct}%`; });
  document.querySelectorAll('.smx-time').forEach((el) => { el.textContent = _fmtTime(elapsed); });
  if (elapsed >= duration - 0.05) {
    _stopMixer();
    _resetMixerUI();
    return;
  }
  _mixer.rafId = requestAnimationFrame(() => _tickMixer(duration));
}

function _resetMixerUI() {
  document.querySelectorAll('.smx-progress').forEach((el) => { el.style.width = '0%'; });
  document.querySelectorAll('.smx-time').forEach((el) => { el.textContent = '0:00'; });
  const btn = document.getElementById('smxPlayAll');
  if (btn) btn.textContent = '▶';
}

window.addEventListener('musicai:mainPlayerLoad', () => {
  _stopMixer();
  _resetMixerUI();
});

function _updateSolo() {
  const hasSolo = _mixer.tracks.some((t) => t.soloed);
  _mixer.tracks.forEach((t) => {
    const active = !hasSolo || t.soloed;
    t.muteGain.gain.value = (t.muted || !active) ? 0 : 1;
  });
}

function _fmtTime(s) {
  if (!s || isNaN(s)) return '0:00';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function _drawStemWave(canvas, buf, stemKey) {
  const ctx2 = canvas.getContext('2d');
  const W = canvas.parentElement?.offsetWidth || 600;
  const H = canvas.parentElement?.offsetHeight || 120;
  canvas.width = W;
  canvas.height = H;
  const rgb = STEM_WAVE_RGB[stemKey] || '34,211,160';
  const data = buf.getChannelData(0);
  const step = Math.ceil(data.length / W);
  const amp = H / 2;
  ctx2.clearRect(0, 0, W, H);

  if (_mixer.viewMode === 'shade') {
    for (let i = 0; i < W; i++) {
      let e = 0;
      for (let j = 0; j < step; j++) {
        e += Math.abs(data[i * step + j] || 0);
      }
      e = Math.min(1, (e / step) * 3.5);
      const g = ctx2.createLinearGradient(i, H, i, 0);
      g.addColorStop(0, `rgba(${rgb},0.12)`);
      g.addColorStop(1, `rgba(${rgb},${0.25 + e * 0.75})`);
      ctx2.fillStyle = g;
      const h = Math.max(2, e * amp * 1.8);
      ctx2.fillRect(i, amp - h, 1, h);
    }
    ctx2.strokeStyle = `rgba(${rgb},0.35)`;
    ctx2.lineWidth = 1;
    ctx2.beginPath();
    ctx2.moveTo(0, amp);
    for (let i = 0; i < W; i++) {
      let max = -1;
      for (let j = 0; j < step; j++) {
        const v = data[i * step + j] || 0;
        if (v > max) max = v;
      }
      ctx2.lineTo(i, (1 - max) * amp);
    }
    ctx2.stroke();
  } else {
    for (let i = 0; i < W; i++) {
      let min = 1;
      let max = -1;
      for (let j = 0; j < step; j++) {
        const v = data[i * step + j] || 0;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const intensity = Math.abs(max - min);
      ctx2.fillStyle = `rgba(${rgb},${0.25 + intensity * 0.75})`;
      ctx2.fillRect(i, (1 + min) * amp, 1, Math.max(1, (max - min) * amp));
    }
  }
}

function _redrawAllStemWaves() {
  _mixer.tracks.forEach((t) => {
    if (!t.buf || !t.rowEl) return;
    const canvas = t.rowEl.querySelector('.smx-wave-canvas');
    if (canvas) _drawStemWave(canvas, t.buf, t.name);
  });
}

async function _buildMixer(stems, dir, exportPending = false, opts = {}) {
  const stemMode = opts.stemMode || state.currentMode;
  const inputPath = opts.inputPath;
  const mixer = document.getElementById('stemsMixer');
  mixer.innerHTML = '';
  _stopMixer();
  _mixer.tracks = [];
  _mixer.outputDir = dir;
  _mixer.viewMode = 'wave';

  const ctx = _getMixCtx();
  _ensureMaster(ctx);

  const toolbar = document.createElement('div');
  toolbar.className = 'smx-toolbar';
  toolbar.innerHTML = `
    <button type="button" class="smx-play-all" id="smxPlayAll">▶</button>
    <span class="smx-total-time" id="smxTotalTime">0:00</span>
    <div class="smx-toolbar-mid">
      <label class="smx-master">Master
        <input type="range" id="smxMaster" min="0" max="1.25" step="0.01" value="1"/>
      </label>
      <div class="smx-ms-all">
        <button type="button" class="btn btn-secondary btn-sm" id="smxMuteAll">Выключить всё</button>
        <button type="button" class="btn btn-secondary btn-sm" id="smxUnmuteAll">Сбросить M/S</button>
      </div>
      <div class="smx-view-toggle" id="smxViewToggle">
        <button type="button" data-smx-view="wave" class="active">Волна</button>
        <button type="button" data-smx-view="shade">Спектр-стиль</button>
      </div>
    </div>
    <div class="smx-session-meta" id="smxSessionMeta">
      <span class="smx-meta-chip smx-meta-bpm" id="smxMetaBpm">—</span>
      <span class="smx-meta-sep" aria-hidden="true">·</span>
      <span class="smx-meta-chip smx-meta-key" id="smxMetaKey">—</span>
    </div>
    <div class="smx-export-wrap">
      <a class="btn btn-primary smx-export-zip" id="smxZip" href="#">Скачать всё (ZIP)</a>
      <button type="button" class="btn btn-ghost btn-sm smx-export-open" id="smxOpenDir">Показать в папке</button>
    </div>
  `;
  mixer.appendChild(toolbar);

  const zipA = toolbar.querySelector('#smxZip');
  zipA.href = `/api/stems_zip?dir=${encodeURIComponent(dir)}&mode=${encodeURIComponent(stemMode)}`;

  const exportWrap = toolbar.querySelector('.smx-export-wrap');
  if (exportPending && exportWrap) {
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-secondary btn-sm smx-save-folder';
    saveBtn.id = 'smxSaveToFolder';
    const is2 = stemMode === '2stem';
    saveBtn.textContent = is2 ? '💾 Сохранить WAV в папку…' : '💾 Сохранить стемы в папку…';
    saveBtn.title = is2
      ? 'Скопировать vocals.wav и instrumental.wav с сервера в выбранную папку'
      : 'Скопировать 4 WAV (drums, bass, other, vocals) в выбранную папку';
    exportWrap.insertBefore(saveBtn, exportWrap.firstChild);
    saveBtn.addEventListener('click', () => {
      openFolderPicker((folder) => {
        if (folder) saveStemsExportToFolder(folder);
      });
    });
  }

  toolbar.querySelector('#smxOpenDir').addEventListener('click', () => {
    const first = _mixer.tracks[0];
    if (first) fetch('/api/open_stem?path=' + encodeURIComponent(first.path));
  });

  toolbar.querySelector('#smxMaster').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    if (_mixer.masterGain) _mixer.masterGain.gain.value = v;
  });

  toolbar.querySelector('#smxMuteAll').addEventListener('click', () => {
    _mixer.tracks.forEach((t) => {
      t.muted = true;
      if (t.rowEl) {
        t.rowEl.querySelector('.smx-m')?.classList.add('active');
      }
    });
    _mixer.tracks.forEach((t) => { t.soloed = false; t.rowEl?.querySelector('.smx-s')?.classList.remove('active'); });
    _updateSolo();
  });

  toolbar.querySelector('#smxUnmuteAll').addEventListener('click', () => {
    _mixer.tracks.forEach((t) => {
      t.muted = false;
      t.soloed = false;
      if (t.rowEl) {
        t.rowEl.querySelector('.smx-m')?.classList.remove('active');
        t.rowEl.querySelector('.smx-s')?.classList.remove('active');
      }
    });
    _updateSolo();
  });

  toolbar.querySelectorAll('#smxViewToggle button').forEach((b) => {
    b.addEventListener('click', () => {
      toolbar.querySelectorAll('#smxViewToggle button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      _mixer.viewMode = b.dataset.smxView || 'wave';
      _redrawAllStemWaves();
    });
  });

  const tracksWrap = document.createElement('div');
  tracksWrap.className = 'smx-tracks';
  mixer.appendChild(tracksWrap);

  const stemOrder = ['vocals', 'drums', 'bass', 'other', 'instrumental'];
  const sorted = [...stems].sort((a, b) => {
    const ai = stemOrder.indexOf(a.replace('.wav', ''));
    const bi = stemOrder.indexOf(b.replace('.wav', ''));
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  for (const stem of sorted) {
    const name = stem.replace('.wav', '');
    const path = `${dir}/${stem}`.replace(/\\/g, '/');
    const label = STEM_LABELS[name] || name;
    const icon = stemIcons[name] || '🎵';

    let buf = null;
    try {
      const res = await fetch('/api/stream?path=' + encodeURIComponent(path));
      const raw = await res.arrayBuffer();
      buf = await ctx.decodeAudioData(raw);
    } catch (e) {
      console.error('stem load error', e);
    }

    const gainNode = ctx.createGain();
    const muteGain = ctx.createGain();
    gainNode.connect(muteGain);
    muteGain.connect(_mixer.masterGain);

    const track = {
      name, path, buf, gainNode, muteGain, source: null, muted: false, soloed: false, vol: 1, rowEl: null,
    };
    gainNode.gain.value = 1;
    _mixer.tracks.push(track);

    const row = document.createElement('div');
    row.className = `smx-row smx-stem--${name}`;
    row.innerHTML = `
      <div class="smx-label">
        <div class="smx-top-row">
          <span class="smx-icon">${icon}</span>
          <span class="smx-name">${label}</span>
        </div>
        <div class="smx-btns">
          <button type="button" class="smx-btn smx-m" title="Mute">M</button>
          <button type="button" class="smx-btn smx-s" title="Solo">S</button>
        </div>
      </div>
      <div class="smx-wave-wrap">
        <canvas class="smx-wave-canvas"></canvas>
        <div class="smx-progress"></div>
        <div class="smx-seek-overlay"></div>
        <span class="smx-time">0:00</span>
      </div>
      <div class="smx-rail">
        <input type="range" class="smx-vol smx-vol-vertical" min="0" max="1" step="0.01" value="1" title="Громкость дорожки"/>
        <a class="smx-dl" href="/api/download_file?path=${encodeURIComponent(path)}" download="${stem}" title="Скачать дорожку">⬇</a>
      </div>
    `;
    track.rowEl = row;
    tracksWrap.appendChild(row);

    const masterSlider = toolbar.querySelector('#smxMaster');
    if (_mixer.masterGain && masterSlider) {
      _mixer.masterGain.gain.value = parseFloat(masterSlider.value);
    }

    if (buf) {
      requestAnimationFrame(() => {
        const canvas = row.querySelector('.smx-wave-canvas');
        _drawStemWave(canvas, buf, name);
        const tt = document.getElementById('smxTotalTime');
        if (tt) tt.textContent = _fmtTime(buf.duration);
      });
    }

    row.querySelector('.smx-m').addEventListener('click', (e) => {
      track.muted = !track.muted;
      e.currentTarget.classList.toggle('active', track.muted);
      _updateSolo();
    });

    row.querySelector('.smx-s').addEventListener('click', (e) => {
      track.soloed = !track.soloed;
      e.currentTarget.classList.toggle('active', track.soloed);
      _updateSolo();
    });

    row.querySelector('.smx-vol').addEventListener('input', (e) => {
      track.vol = parseFloat(e.target.value);
      gainNode.gain.value = track.vol;
      _updateSolo();
    });

    row.querySelector('.smx-seek-overlay').addEventListener('click', (e) => {
      if (!buf) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const pct = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
      const off = pct * buf.duration;
      _mixer.seekOff = off;
      if (_mixer.playingAll) {
        _startMixerFrom(off);
      } else {
        document.querySelectorAll('.smx-progress').forEach((el) => { el.style.width = `${pct * 100}%`; });
        document.querySelectorAll('.smx-time').forEach((el) => { el.textContent = _fmtTime(off); });
      }
    });
  }

  _updateSolo();

  const resizeObs = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => _redrawAllStemWaves()) : null;
  if (resizeObs) resizeObs.observe(tracksWrap);

  document.getElementById('smxPlayAll').addEventListener('click', (e) => {
    if (_mixer.playingAll) {
      _mixer.seekOff = _mixer.ctx.currentTime - _mixer.startedAt;
      _stopMixer();
      e.target.textContent = '▶';
    } else {
      pauseAudio();
      if (ctx.state === 'suspended') ctx.resume();
      _startMixerFrom(_mixer.seekOff);
      e.target.textContent = '⏸';
    }
  });

  await _refreshStemsSessionMeta(inputPath ?? null);
}

function showError(msg) {
  progressStage.textContent = 'Ошибка';
  progressMsg.textContent = msg;
  progressMsg.style.color = 'var(--red)';
  stemsSeparateMeta?.classList.remove('hidden');
  progressMsg?.classList.remove('hidden');
  btnSeparateText.textContent = 'Разделить трек';
  btnSeparate.disabled = false;
  stemsSeparateWrap?.classList.remove('is-processing');
  _setSeparateProgress(0);
}

window.openStem = (path) => fetch('/api/open_stem?path=' + encodeURIComponent(path));

_refreshWorkspace();
