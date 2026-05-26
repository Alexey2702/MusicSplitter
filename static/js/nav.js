// ── Navigation ──
import { fsCurrentPath, fsNavigate } from './fileManager.js';
import { refreshDashboard } from './dashboard.js';

const homeScreen = document.getElementById('homeScreen');
const topbarHint = document.getElementById('topbarHint');

const panelTitles = {
  files: 'Файлы', stems: 'Stem Splitter', bpm: 'BPM & Key', track: 'Трек',
  hotcues: 'Hot Cues', compatible: 'Совместимые треки',
};

export function showPanel(name) {
  homeScreen.classList.add('hidden');
  document.querySelectorAll('.panel').forEach(p => p.classList.add('hidden'));
  const panel = document.getElementById('panel-' + name);
  if (panel) panel.classList.remove('hidden');
  topbarHint.textContent = panelTitles[name] || '';
  if (name === 'files' && !fsCurrentPath) {
    requestAnimationFrame(() => fsNavigate(null));
  }
  if (name === 'track') {
    import('./trackView.js').then(m => m.onTrackViewShow());
  }
  if (name === 'hotcues') {
    import('./hotCuesPanel.js').then(m => m.onHotCuesPanelShow());
  }
  if (name === 'compatible') {
    import('./compatible.js').then(m => m.onCompatibleShow());
  }
  if (name === 'bpm') {
    import('./bpmMode.js').then(m => m.onBpmPanelShow());
  }
}

export function showHome() {
  document.querySelectorAll('.panel').forEach(p => p.classList.add('hidden'));
  homeScreen.classList.remove('hidden');
  topbarHint.textContent = 'Выбери режим';
  refreshDashboard();
}

document.querySelectorAll('.home-mode-tile').forEach(card => {
  card.addEventListener('click', () => showPanel(card.dataset.mode));
});

document.getElementById('backFromFiles').addEventListener('click', showHome);
document.getElementById('backFromStems').addEventListener('click', showHome);
document.getElementById('backFromBpm').addEventListener('click', showHome);
document.getElementById('backFromHotcues')?.addEventListener('click', showHome);
document.getElementById('backFromCompatible')?.addEventListener('click', showHome);
document.getElementById('backFromTrack').addEventListener('click', () => showPanel('files'));

/** Закрыть выпадающие <details> при клике снаружи */
document.addEventListener('click', e => {
  document.querySelectorAll('details.ui-dropdown[open]').forEach(d => {
    if (!d.contains(e.target)) d.removeAttribute('open');
  });
});
