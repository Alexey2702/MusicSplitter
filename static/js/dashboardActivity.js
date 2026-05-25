/** Журнал для дашборда (иконка «что делали с треком»). */
export function logDashboardActivity(path, action) {
  if (!path || typeof path !== 'string') return;
  fetch('/api/dashboard/activity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, action }),
  }).catch(() => {});
}
