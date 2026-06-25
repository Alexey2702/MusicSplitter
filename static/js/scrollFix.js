/**
 * pywebview / WKWebView (macOS): body{overflow:hidden} ломает трекпад.
 * Скроллим ближайший контейнер с переполнением или весь документ.
 */
export function initWebViewScrollFix() {
  if (!document.body.classList.contains('wv-shell')) return;

  function scrollRoot() {
    return document.scrollingElement || document.documentElement;
  }

  function canScrollY(el) {
    return el instanceof Element && el.scrollHeight > el.clientHeight + 1;
  }

  function canScrollX(el) {
    return el instanceof Element && el.scrollWidth > el.clientWidth + 1;
  }

  function chain(from) {
    const out = [];
    let el = from instanceof Element ? from : null;
    while (el && el !== scrollRoot()) {
      if (canScrollY(el) || canScrollX(el)) out.push(el);
      el = el.parentElement;
    }
    const root = scrollRoot();
    if (canScrollY(root) || canScrollX(root)) out.push(root);
    return out;
  }

  function pixels(e) {
    let dy = e.deltaY;
    let dx = e.deltaX;
    if (e.deltaMode === 1) {
      dy *= 16;
      dx *= 16;
    } else if (e.deltaMode === 2) {
      dy *= window.innerHeight;
      dx *= window.innerWidth;
    }
    return { dy, dx };
  }

  function editable(t) {
    if (!(t instanceof Element)) return false;
    if (t.isContentEditable) return true;
    if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
    if (t instanceof HTMLInputElement) {
      const typ = (t.type || '').toLowerCase();
      return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'color'].includes(typ);
    }
    return false;
  }

  function onWheel(e) {
    if (e.defaultPrevented || e.ctrlKey || editable(e.target)) return;
    const { dy, dx } = pixels(e);
    if (!dy && !dx) return;

    for (const el of chain(e.target)) {
      if (dy && canScrollY(el)) {
        const max = el.scrollHeight - el.clientHeight;
        const next = Math.max(0, Math.min(max, el.scrollTop + dy));
        if (Math.abs(next - el.scrollTop) > 0.01) {
          el.scrollTop = next;
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (dx && canScrollX(el)) {
        const max = el.scrollWidth - el.clientWidth;
        const next = Math.max(0, Math.min(max, el.scrollLeft + dx));
        if (Math.abs(next - el.scrollLeft) > 0.01) {
          el.scrollLeft = next;
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }
  }

  const opts = { passive: false, capture: true };
  document.addEventListener('wheel', onWheel, opts);
  document.addEventListener('mousewheel', onWheel, opts);
}
