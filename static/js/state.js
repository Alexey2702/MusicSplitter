// ── Shared state ──
export const state = {
  selectedFile: null,
  outputDir: null,
  currentMode: '2stem',
  progressInterval: null,
};

export const AUDIO_EXT_RE = /\.(mp3|wav|flac|aiff|aif|m4a|ogg|opus)$/i;

export function isAudioFile(name) {
  return AUDIO_EXT_RE.test(name);
}

/** Parent directory; works with Windows and Unix paths. */
export function parentPath(path) {
  const norm = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx  = norm.lastIndexOf('/');
  if (idx <= 0) return norm.startsWith('/') ? '/' : norm;
  return norm.slice(0, idx) || '/';
}
