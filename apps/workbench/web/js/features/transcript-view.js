import { HeightIndex } from "../core/height-index.js";

// Only a viewport plus overscan is mounted. The transcript model remains intact;
// virtualizing a long conversation never truncates its history or tool results.
export function createTranscriptView(viewport, renderRow, followChanged) {
  let rows = [], index = new HeightIndex(), following = true, scheduled = null, disposed = false;
  let restoreOffset = null;
  let deferredUpdate = null;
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
    restoreOffset = null;
  }
  viewport.addEventListener("scroll", () => {
    following = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 44;
    followChanged(following); schedule();
  }, { passive: true });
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
      if (reset) { following = true; restoreOffset = null; }
      if (reset || rows.length < index.values.length) {
        index = new HeightIndex();
        for (const item of mounted.values()) { observer.unobserve(item.node); item.node.remove(); }
        mounted.clear();
      }
      index.grow(rows.length); schedule();
    },
    show() { schedule(); followChanged(following); },
    latest() { following = true; followChanged(true); schedule(); },
    dispose() { disposed = true; if (scheduled !== null) cancelAnimationFrame(scheduled); observer.disconnect(); resize.disconnect(); document.removeEventListener("selectionchange", selectionChanged); },
  };
  return view;
}
