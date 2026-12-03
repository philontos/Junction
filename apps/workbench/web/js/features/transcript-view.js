import { HeightIndex } from "../core/height-index.js";

// Only a viewport plus overscan is mounted. The transcript model remains intact;
// virtualizing a long conversation never truncates its history or tool results.
export function createTranscriptView(viewport, renderRow, followChanged) {
  let rows = [], index = new HeightIndex(), following = true, scheduled = null, disposed = false;
  let restoreOffset = null;
  let deferredUpdate = null;
  let lastScrollTop = viewport.scrollTop, touchY = null;
  const atBottom = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
  function follow(value) {
    if (following === value) return;
    following = value; followChanged(value);
  }
  function readScroll() {
    if (!viewport.clientHeight) return;
    const next = viewport.scrollTop;
    if (next === lastScrollTop) return;
    // Scroll events also arrive after our own writes, height measurements and
    // keyboard resizes. Only an actual downward scroll can resume following;
    // clamping to a shorter viewport/content must never opt a reader back in.
    if (next > lastScrollTop) follow(atBottom());
    else if (!atBottom()) follow(false);
    lastScrollTop = next;
    restoreOffset = null;
  }
  function browseUp() {
    if (viewport.scrollTop <= 0) return;
    follow(false); restoreOffset = null;
  }
  const selecting = () => { const selection = window.getSelection?.(); return selection && !selection.isCollapsed && viewport.contains(selection.anchorNode); };
  const mounted = new Map();
  const top = document.createElement("div"), body = document.createElement("div"), bottom = document.createElement("div");
  top.setAttribute("aria-hidden", "true"); bottom.setAttribute("aria-hidden", "true");
  viewport.append(top, body, bottom);
  const observer = new ResizeObserver(entries => {
    if (disposed || !viewport.clientHeight) return;
    const anchor = index.at(viewport.scrollTop), inset = viewport.scrollTop - index.offset(anchor);
    let changed = false;
    for (const entry of entries) {
      const i = Number(entry.target.dataset.row);
      if (mounted.get(i)?.node !== entry.target) continue;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
      if (Math.abs((index.values[i] || 0) - height) > 0.5) { index.set(i, height); changed = true; }
    }
    if (changed) {
      restoreOffset = index.offset(anchor) + inset;
      schedule();
    }
  });
  const resize = new ResizeObserver(() => schedule()); resize.observe(viewport);
  function schedule() {
    if (!disposed && scheduled === null) scheduled = requestAnimationFrame(() => { scheduled = null; paint(); });
  }
  function paint() {
    if (disposed || !viewport.clientHeight) return;
    // A native gesture can move the viewport before its scroll event runs.
    // Observe it before a queued streaming render gets to write scrollTop.
    readScroll();
    // Do not replace nodes underneath a native text selection while output is
    // streaming. Selection and copying remain browser operations.
    if (selecting()) return;
    const offset = following ? Math.max(0, index.total - viewport.clientHeight) : restoreOffset ?? viewport.scrollTop;
    const first = Math.max(0, index.at(offset) - 6);
    const last = Math.min(rows.length, index.at(offset + viewport.clientHeight) + 7);
    for (const [i, item] of mounted) if (i < first || i >= last || item.row !== rows[i] || item.version !== rows[i]?.version) {
      observer.unobserve(item.node); item.node.remove(); mounted.delete(i);
    }
    for (let i = first; i < last; i++) {
      let item = mounted.get(i);
      if (!item) {
        const node = renderRow(rows[i]); node.dataset.row = String(i);
        item = { row: rows[i], version: rows[i].version, node }; mounted.set(i, item); observer.observe(node);
      }
      const before = body.children[i - first];
      if (before !== item.node) body.insertBefore(item.node, before || null);
    }
    top.style.height = index.offset(first) + "px";
    bottom.style.height = Math.max(0, index.total - index.offset(last)) + "px";
    if (following) viewport.scrollTop = viewport.scrollHeight;
    else if (restoreOffset !== null) viewport.scrollTop = restoreOffset;
    lastScrollTop = viewport.scrollTop;
    restoreOffset = null;
  }
  const onScroll = () => { readScroll(); schedule(); };
  const onWheel = event => { if (event.deltaY < 0 && !event.ctrlKey && !event.metaKey) browseUp(); };
  const onTouchStart = event => { touchY = event.touches.length === 1 ? event.touches[0].clientY : null; };
  const onTouchMove = event => {
    if (touchY === null || event.touches.length !== 1) return;
    const next = event.touches[0].clientY;
    if (next > touchY) browseUp();
    touchY = next;
  };
  const onTouchEnd = () => { touchY = null; };
  const listeners = { scroll: onScroll, wheel: onWheel, touchstart: onTouchStart,
    touchmove: onTouchMove, touchend: onTouchEnd, touchcancel: onTouchEnd };
  for (const [event, listener] of Object.entries(listeners)) viewport.addEventListener(event, listener, { passive: true });
  const selectionChanged = () => {
    if (selecting()) return;
    if (deferredUpdate) { const args = deferredUpdate; deferredUpdate = null; view.update(...args); }
    schedule();
  };
  document.addEventListener("selectionchange", selectionChanged);
  const view = {
    update(next, reset = false) {
      if (selecting()) { deferredUpdate = [next, reset]; return; }
      // Agent history arrives newest-first in pages. Reindex a prepended page
      // while retaining measured heights and the visible row's pixel offset.
      if (!reset && rows.length && next.length > rows.length && next[0] !== rows[0]) {
        const shift = next.indexOf(rows[0]);
        if (shift > 0) {
          const previous = index.values, replacement = new HeightIndex(); replacement.grow(next.length);
          previous.forEach((height, i) => replacement.set(i + shift, height));
          if (!following) restoreOffset = viewport.scrollTop + replacement.offset(shift);
          index = replacement;
          for (const item of mounted.values()) { observer.unobserve(item.node); item.node.remove(); }
          mounted.clear();
        }
      }
      rows = next;
      if (reset) restoreOffset = null;
      if (reset || rows.length < index.values.length) {
        index = new HeightIndex();
        for (const item of mounted.values()) { observer.unobserve(item.node); item.node.remove(); }
        mounted.clear();
      }
      index.grow(rows.length); schedule();
    },
    show() { schedule(); followChanged(following); },
    latest() { follow(true); lastScrollTop = viewport.scrollTop; restoreOffset = null; schedule(); },
    dispose() {
      disposed = true; if (scheduled !== null) cancelAnimationFrame(scheduled);
      observer.disconnect(); resize.disconnect(); document.removeEventListener("selectionchange", selectionChanged);
      for (const [event, listener] of Object.entries(listeners)) viewport.removeEventListener(event, listener);
    },
  };
  return view;
}
