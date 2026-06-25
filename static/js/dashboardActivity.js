/** Журнал для дашборда (иконка «что делали с треком»). */
import { isAbsAudioPath } from './audioPath.js';

export function logDashboardActivity(path, action) {
  if (!path || typeof path !== 'string' || !isAbsAudioPath(path)) return;
  fetch('/api/dashboard/activity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, action }),
  }).catch(() => {});
}
