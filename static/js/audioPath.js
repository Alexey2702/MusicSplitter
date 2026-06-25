/** Абсолютный путь к аудио; drag-and-drop в WKWebView отдаёт только имя — грузим на сервер. */
export function isAbsAudioPath(p) {
  return typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p));
}

export async function pathFromFileInput(file) {
  if (!file) return null;
  if (file.path && isAbsAudioPath(file.path)) return file.path;
  const fd = new FormData();
  fd.append('file', file, file.name || 'audio');
  const res = await fetch('/api/stage_file', { method: 'POST', body: fd });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || 'Не удалось загрузить файл');
  return data.path;
}
