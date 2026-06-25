// ── Стартовый дашборд: данные с сервера, drop zone, Camelot mini-wheel ──
import { logDashboardActivity } from './dashboardActivity.js';
import { pathFromFileInput } from './audioPath.js';

const ACTION_ICON = {
  analyze: '♩',
  stems: '⚡',
  hotcues: '🔖',
  files: '📁',
  compat: '🎯',
};

function _esc(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _greetingLine() {
  const h = new Date().getHours();
  let part = 'Добрый день';
  if (h < 5) part = 'Доброй ночи';
  else if (h < 12) part = 'Доброе утро';
  else if (h < 18) part = 'Добрый день';
  else part = 'Добрый вечер';
  return `${part}, музыкант 👋`;
}

function _formatWhen(ts) {
  if (!ts) return '—';
  const sec = ts > 1e12 ? ts / 1000 : ts;
  const d = new Date(sec * 1000);
  const now = new Date();
  const diff = (now - d) / 1000;
  if (diff < 60) return 'только что';
  if (diff < 3600) return Math.floor(diff / 60) + ' мин назад';
  if (diff < 86400) return Math.floor(diff / 3600) + ' ч назад';
  if (diff < 86400 * 7) return Math.floor(diff / 86400) + ' дн назад';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

function _renderCamelotWheel(el, camelotList, maxN) {
  if (!el) return;
  const mx = maxN || 1;
  const cx = 50;
  const cy = 50;
  const r0 = 18;
  const r1 = 42;
  const n = camelotList.length;
  let d = '';
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * 2 * Math.PI - Math.PI / 2;
    const a1 = ((i + 1) / n) * 2 * Math.PI - Math.PI / 2;
    const t = (camelotList[i].n || 0) / mx;
    const op = 0.12 + t * 0.88;
    const x0 = cx + r0 * Math.cos(a0);
    const y0 = cy + r0 * Math.sin(a0);
    const x1 = cx + r1 * Math.cos(a0);
    const y1 = cy + r1 * Math.sin(a0);
    const x2 = cx + r1 * Math.cos(a1);
    const y2 = cy + r1 * Math.sin(a1);
    const x3 = cx + r0 * Math.cos(a1);
    const y3 = cy + r0 * Math.sin(a1);
    const large = a1 - a0 > Math.PI ? 1 : 0;
    d += `<path d="M ${x0.toFixed(2)} ${y0.toFixed(2)} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r1} ${r1} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${x3.toFixed(2)} ${y3.toFixed(2)} A ${r0} ${r0} 0 ${large} 0 ${x0.toFixed(2)} ${y0.toFixed(2)} Z" fill="rgba(124,92,252,${op.toFixed(3)})" stroke="rgba(255,255,255,0.06)"/>`;
  }
  el.innerHTML = `<svg viewBox="0 0 100 100" class="dash-camelot-svg" aria-hidden="true">${d}</svg>`;
}

let _smartPair = null;
let _homeDropChoice = 'stems';

function _renderContinueCards(recent) {
  const el = document.getElementById('dashContinueCards');
  if (!el) return;
  const rows = (recent || []).slice(0, 4);
  if (!rows.length) {
    el.innerHTML = '<p class="dash-muted" style="padding:10px 4px;line-height:1.5">Откройте «Файлы» или перетащите трек — здесь появятся последние 4 трека из кэша.</p>';
    return;
  }
  el.innerHTML = rows.map(r => {
    const bpm = r.bpm != null ? (Number(r.bpm) % 1 === 0 ? String(Math.round(r.bpm)) : Number(r.bpm).toFixed(1)) : '—';
    const key = r.camelot || r.key || '—';
    return `<button type="button" class="dash-continue-card" data-dash-card-path="${encodeURIComponent(r.path)}">
      <span class="dcc-name">${_esc(r.name)}</span>
      <span class="dcc-meta">${bpm} BPM · ${key}</span>
      <span class="dcc-when">${_formatWhen(r.ts)}</span>
    </button>`;
  }).join('');
  el.querySelectorAll('.dash-continue-card').forEach(btn => {
    btn.addEventListener('click', () => {
      const path = decodeURIComponent(btn.dataset.dashCardPath || '');
      if (!path) return;
      logDashboardActivity(path, 'files');
      import('./trackView.js').then(m => {
        m.openTrackView({ path, name: path.split(/[/\\]/).pop(), size: 0 });
        import('./nav.js').then(n => n.showPanel('track'));
      });
    });
  });
}

function _renderBpmWidget(buckets) {
  const el = document.getElementById('dashBpmWidget');
  if (!el) return;
  const b = buckets || {};
  const specs = [
    ['lt100', '<100'],
    ['b100_119', '100–119'],
    ['b120_127', '120–127'],
    ['b128_139', '128–139'],
    ['ge140', '140+'],
  ];
  let mx = 1;
  for (const [k] of specs) mx = Math.max(mx, Number(b[k]) || 0);
  el.innerHTML = specs.map(([k, label]) => {
    const n = Number(b[k]) || 0;
    const pct = mx ? (n / mx) * 100 : 0;
    return `<div class="dash-bpm-row"><span>${label}</span><div class="dash-bpm-bar"><i style="width:${pct}%"></i></div><span>${n}</span></div>`;
  }).join('');
}

export async function refreshDashboard() {
  const greet = document.getElementById('homeGreeting');
  const glow  = document.getElementById('homeBgGlow');
  if (greet) greet.textContent = _greetingLine();
  if (glow) {
    const h = new Date().getHours();
    const hue = (h * 15 + 240) % 360;
    glow.style.background = `radial-gradient(ellipse 80% 50% at 70% -10%, hsla(${hue},70%,45%,0.35), transparent 55%)`;
  }

  const tbody = document.getElementById('dashRecentBody');
  try {
    const res = await fetch('/api/dashboard');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'err');

    if (tbody) {
      const rows = data.recent || [];
      if (!rows.length) {
        tbody.innerHTML = '<tr class="dash-empty-row"><td colspan="5">Пока нет недавних треков — откройте «Файлы» или перетащите аудио выше.</td></tr>';
      } else {
        tbody.innerHTML = rows.map(r => {
          const icon = ACTION_ICON[r.action] || '♩';
          const bpm  = r.bpm != null ? (Number(r.bpm) % 1 === 0 ? String(Math.round(r.bpm)) : Number(r.bpm).toFixed(1)) : '—';
          const key  = r.camelot || r.key || '—';
          return `<tr data-dash-path="${encodeURIComponent(r.path)}" class="dash-row">
            <td class="dash-act" title="${_esc(r.action)}">${icon}</td>
            <td class="dash-name" title="${_esc(r.path)}">${_esc(r.name)}</td>
            <td>${bpm}</td>
            <td><span class="dash-key-badge">${key}</span></td>
            <td class="dash-when">${_formatWhen(r.ts)}</td>
          </tr>`;
        }).join('');
        tbody.querySelectorAll('tr.dash-row').forEach(tr => {
          tr.addEventListener('click', () => {
            const path = decodeURIComponent(tr.dataset.dashPath || '');
            if (!path) return;
            logDashboardActivity(path, 'files');
            import('./trackView.js').then(m => {
              m.openTrackView({ path, name: path.split(/[/\\]/).pop(), size: 0 });
              import('./nav.js').then(n => n.showPanel('track'));
            });
          });
        });
      }
    }

    const st = data.stats || {};
    const elTot = document.getElementById('dashStatTotal');
    const elBpm = document.getElementById('dashStatBpm');
    if (elTot) elTot.textContent = String(st.total_analyzed ?? 0);
    if (elBpm) elBpm.textContent = st.avg_bpm != null ? String(st.avg_bpm) : '—';

    _renderContinueCards(data.recent || []);
    _renderBpmWidget(st.bpm_buckets);

    const wheel = document.getElementById('dashCamelotWheel');
    _renderCamelotWheel(wheel, st.camelot || [], Math.max(st.camelot_max || 0, 1));

    const tip = document.getElementById('dashTipText');
    if (tip) tip.textContent = data.tip || '';

    const footL = document.getElementById('dashFooterLeft');
    const footR = document.getElementById('dashFooterRight');
    if (footL) footL.textContent = `Кэш анализа: ${data.cache_mb ?? 0} МБ`;
    if (footR) footR.textContent = `MusicAI · v${data.version || '1'}`;

    _smartPair = data.smart_pair || null;
    const smartSec = document.getElementById('dashSmartSection');
    const smartTxt = document.getElementById('dashSmartText');
    if (_smartPair && smartSec && smartTxt) {
      const { a, b } = _smartPair;
      smartTxt.textContent = `«${a.name}» (${a.camelot}, ${a.bpm} BPM) и «${b.name}» (${b.camelot}, ${b.bpm} BPM) хорошо сочетаются по гармонии и темпу.`;
      smartSec.classList.remove('hidden');
    } else if (smartSec) {
      smartSec.classList.add('hidden');
    }
  } catch {
    if (tbody) {
      tbody.innerHTML = '<tr class="dash-empty-row"><td colspan="5">Не удалось загрузить дашборд</td></tr>';
    }
  }
}

function _initHomeDrop() {
  const zone = document.getElementById('homeDropZone');
  const overlay = document.getElementById('homeDropOverlay');
  if (!zone || !overlay) return;

  const chips = overlay.querySelectorAll('[data-home-drop]');
  chips.forEach(chip => {
    chip.addEventListener('dragenter', e => {
      e.preventDefault();
      _homeDropChoice = chip.getAttribute('data-home-drop') || 'stems';
      chips.forEach(c => c.classList.toggle('active', c === chip));
    });
  });

  zone.addEventListener('dragenter', e => {
    e.preventDefault();
    overlay.classList.remove('hidden');
  });
  zone.addEventListener('dragleave', e => {
    if (!zone.contains(e.relatedTarget)) {
      overlay.classList.add('hidden');
      chips.forEach(c => c.classList.remove('active'));
      _homeDropChoice = 'stems';
    }
  });
  zone.addEventListener('dragover', e => {
    e.preventDefault();
    overlay.classList.remove('hidden');
  });
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    overlay.classList.add('hidden');
    chips.forEach(c => c.classList.remove('active'));
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    const mode = _homeDropChoice;
    _homeDropChoice = 'stems';
    const AUDIO_RE = /\.(mp3|wav|flac|aiff|aif|m4a|ogg|opus)$/i;
    let path;
    try {
      path = await pathFromFileInput(f);
    } catch {
      return;
    }
    if (!path || !AUDIO_RE.test(path)) return;
    if (mode === 'track') {
      logDashboardActivity(path, 'files');
      import('./trackView.js').then(m => {
        m.openTrackView({ path, name: path.split(/[/\\]/).pop(), size: f.size || 0 });
        import('./nav.js').then(n => n.showPanel('track'));
      });
    } else {
      import('./stems.js').then(m => {
        m.setFile(path);
        import('./nav.js').then(n => n.showPanel('stems'));
      });
    }
  });
}

function _initSmartCompat() {
  const btn = document.getElementById('dashSmartCompat');
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!_smartPair) return;
    const { a, b } = _smartPair;
    import('./compatible.js').then(c => {
      c.addTracks([
        { path: a.path, name: a.name },
        { path: b.path, name: b.name },
      ]);
      import('./nav.js').then(n => n.showPanel('compatible'));
    });
  });
}

function _initImportButtons() {
  const run = () => import('./fileManager.js').then(m => m.importFolderToFiles());
  const closeTopbarMenu = () => document.getElementById('topbarQuickDd')?.removeAttribute('open');
  document.getElementById('dashImportFolder')?.addEventListener('click', run);
  document.getElementById('topbarImportBtn')?.addEventListener('click', () => {
    closeTopbarMenu();
    run();
  });
}

function _initDashQuickActions() {
  const runImport = () => import('./fileManager.js').then(m => m.importFolderToFiles());
  document.getElementById('dashActImport')?.addEventListener('click', runImport);
  document.getElementById('dashActCompat')?.addEventListener('click', () => {
    import('./nav.js').then(n => n.showPanel('compatible'));
  });
  document.getElementById('dashActFiles')?.addEventListener('click', () => {
    import('./nav.js').then(n => n.showPanel('files'));
  });
}

export function initDashboard() {
  _initHomeDrop();
  _initSmartCompat();
  _initImportButtons();
  _initDashQuickActions();
}
