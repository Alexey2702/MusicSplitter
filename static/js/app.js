// ── Entry point ──
import { initWebViewScrollFix } from './scrollFix.js';
import { initDashboard, refreshDashboard } from './dashboard.js';
import './player.js';
import './nav.js';
import './stems.js';
import './fileManager.js';
import './search.js';
import './filePicker.js';
import './trackView.js';
import './hotCuesPanel.js';
import './compatible.js';
import './bpmMode.js';

initWebViewScrollFix();
initDashboard();
refreshDashboard();
