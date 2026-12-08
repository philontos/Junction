import { HeightIndex } from "../core/height-index.js";

// Only a viewport plus overscan is mounted. The transcript model remains intact;
// virtualizing a long conversation never truncates its history or tool results.
export function createTranscriptView(viewport, renderRow, followChanged, reachStart = null) {
  let rows = [], index = new HeightIndex(), following = true, scheduled = null, disposed = false;
  let deferredUpdate = null;
  let disclosureAnchor = null;
  let lastScrollTop = viewport.scrollTop, touchY = null, scrolling = false, settleTimer = null, requestedHead = null;
  let historyState = null;
  const historyStatus = document.createElement("div"), historyAction = document.createElement("button");
  historyStatus.className = "ag-history-status"; historyStatus.hidden = true;
  historyStatus.setAttribute("role", "status"); historyStatus.setAttribute("aria-live", "polite");
  historyAction.type = "button"; historyStatus.append(historyAction);
  const nearStart = () => viewport.scrollTop <= Math.min(480, viewport.clientHeight * .6);
  function paintHistory() {
    if (!historyState) return;
    historyStatus.hidden = !historyState.loaded || !rows.length || !nearStart();
    const label = historyState.loading ? "正在加载…" : historyState.error ? "加载失败 · 重试"
      : historyState.hasMore ? "加载更早消息" : "已到对话开头";
    if (historyAction.textContent !== label) historyAction.textContent = label;
    historyAction.disabled = historyState.loading || !historyState.hasMore;
    historyAction.title = historyState.error || "";
    historyStatus.dataset.state = historyState.loading ? "loading" : historyState.error ? "failed" : historyState.hasMore ? "ready" : "complete";
    historyStatus.setAttribute("aria-busy", String(!!historyState.loading));
  }
  historyAction.addEventListener("click", () => { follow(false); requestHistory(true); });
  const scrollLimit = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const scrollPosition = () => Math.max(0, Math.min(viewport.scrollTop, scrollLimit()));
  const elastic = () => viewport.scrollTop < 0 || viewport.scrollTop > scrollLimit() + 1;
  const atBottom = () => scrollLimit() - scrollPosition() <= 1;
  function requestHistory(force = false) {
    if (historyState && (!historyState.hasMore || historyState.loading || historyState.error && !force)) return;
    if (reachStart && (force || rows[0] !== requestedHead) && nearStart() && !selecting()) {
      if (reachStart() !== false) requestedHead = rows[0];
    }
  }
  function follow(value) {
    if (following === value) return;
    following = value; followChanged(value);
  }
  function readScroll() {
    paintHistory();
    if (!viewport.clientHeight || disclosureAnchor) return;
    const next = scrollPosition();
    if (next === lastScrollTop) return;
    // Scroll events also arrive after our own writes, height measurements and
    // keyboard resizes. Only an actual downward scroll can resume following;
    // clamping to a shorter viewport/content must never opt a reader back in.
    if (next > lastScrollTop) follow(atBottom());
    else { if (!atBottom()) follow(false); requestHistory(); }
    lastScrollTop = next;
  }
  function browseUp() {
    follow(false);
    requestHistory();
  }
  const selecting = () => { const selection = window.getSelection?.(); return selection && !selection.isCollapsed && viewport.contains(selection.anchorNode); };
  const mounted = new Map();
  const retired = [];
  const top = document.createElement("div"), body = document.createElement("div"), bottom = document.createElement("div");
  const readingRoom = document.createElement("div"); let room = 0;
  for (const node of [top, bottom, readingRoom]) node.setAttribute("aria-hidden", "true");
  viewport.append(top, body, bottom, readingRoom);
  function keepRoom(height) { room = Math.max(0, height); readingRoom.style.height = room + "px"; }
  // Measurements and spacer changes must happen in the same frame. Deferring
  // a scroll correction from ResizeObserver exposes an estimated-height frame
  // and then a corrected frame on every newly mounted row, even with no output.
  const observer = new ResizeObserver(entries => {
    if (entries.some(entry => {
      const i = Number(entry.target.dataset.row);
      return mounted.get(i)?.node === entry.target && Math.abs(index.values[i] - entry.target.getBoundingClientRect().height) > 0.5;
    })) paint();
  });
  // Keyboard geometry already changed in this frame. Reconcile the reading
  // anchor/bottom before paint; deferring another frame makes the transcript
  // visibly lag behind the native viewport and then catch up in a jump.
  let previousHeight = 0, previousWidth = 0, previousOcclusion = 0;
  const resize = new ResizeObserver(() => {
    const height = viewport.clientHeight, width = viewport.clientWidth, vv = window.visualViewport;
    const occlusion = vv && Math.abs((vv.scale || 1) - 1) < .01
      ? Math.max(0, document.documentElement.clientHeight - vv.height) : 0;
    // A keyboard pushes the visible messages up with the composer, and brings
    // them back on dismissal. Preserve the same visible bottom even when the
    // reader is in history; this must never opt them back into stream following.
    // Tool disclosures, growing drafts, hiding a view and rotation keep their
    // existing anchors because they are not changes in keyboard occlusion.
    if (!following && !disclosureAnchor && !selecting() && !elastic() && touchY === null
      && height && previousHeight && width === previousWidth
      && occlusion !== previousOcclusion && (occlusion || previousOcclusion)
      && matchMedia('(max-width: 760px)').matches && viewport.closest('.termcol')) {
      // Use the last painted position: a single large dismissal can already
      // have clamped DOM scrollTop to the new end before ResizeObserver runs.
      viewport.scrollTop = lastScrollTop + previousHeight - height;
      lastScrollTop = scrollPosition();
    }
    previousHeight = height; previousWidth = width; previousOcclusion = occlusion;
    paint();
  }); resize.observe(viewport);
  function schedule() {
    if (!disposed && scheduled === null) scheduled = requestAnimationFrame(() => { scheduled = null; paint(); });
  }
  const disclosureAnimations = () => disclosureAnchor?.details.getAnimations()
    .filter(animation => animation.id === 'transcript-disclosure' && animation.playState === 'running') || [];
  function finishDisclosure(userGesture = false) {
    const animations = disclosureAnimations();
    if (animations.length && userGesture) {
      // Passive wheel/touch events can reach JS after the compositor has
      // already scrolled. Finish at the reader's new position, not the offset
      // captured at the click, or the correction would undo their gesture.
      const node = mounted.get(rows.indexOf(disclosureAnchor.row))?.node;
      if (node) disclosureAnchor.inset = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    }
    for (const animation of animations) animation.finish();
    if (animations.length) paint();
  }
  function paint() {
    if (disposed || !viewport.clientHeight || elastic()) return;
    // A native gesture can move the viewport before its scroll event runs.
    // Observe it before a queued streaming render gets to write scrollTop.
    readScroll();
    // Do not replace nodes underneath a native text selection while output is
    // streaming. Selection and copying remain browser operations.
    if (selecting()) return;
    const viewportTop = viewport.getBoundingClientRect().top;
    const style = getComputedStyle(viewport), padding = parseFloat(style.paddingTop) || 0;
    const animating = disclosureAnchor?.details.isConnected && disclosureAnimations().length > 0;
    let anchor = null;
    if (disclosureAnchor) {
      const i = rows.indexOf(disclosureAnchor.row);
      if (i !== -1 && mounted.get(i)?.row === disclosureAnchor.row) anchor = { i, ...disclosureAnchor };
    }
    if (!following && !anchor) {
      for (const [i, item] of mounted) {
        const rect = item.node.getBoundingClientRect();
        if (item.row === rows[i] && rect.bottom > viewportTop && rect.top < viewportTop + viewport.clientHeight
          && (!anchor || rect.top < anchor.top)) anchor = { i, top: rect.top, inset: rect.top - viewportTop };
      }
    }
    const offset = following ? Math.max(0, index.total - viewport.clientHeight)
      : anchor ? index.offset(anchor.i) + padding - anchor.inset : viewport.scrollTop;
    const first = Math.max(0, index.at(offset) - 6);
    const last = Math.min(rows.length, index.at(offset + viewport.clientHeight) + 7);
    for (const node of retired.splice(0)) node.remove();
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
    // Read the final mounted geometry before updating either spacer or scroll
    // position. A visible row, rather than a stale numeric offset, is the anchor.
    for (const [i, item] of mounted) index.set(i, item.node.getBoundingClientRect().height);
    top.style.height = index.offset(first) + "px";
    bottom.style.height = Math.max(0, index.total - index.offset(last)) + "px";
    if (following) {
      if (room) keepRoom(0);
      if (!atBottom()) viewport.scrollTop = viewport.scrollHeight;
    } else if (anchor && mounted.has(anchor.i)) {
      const delta = mounted.get(anchor.i).node.getBoundingClientRect().top - viewportTop - anchor.inset;
      // Collapsing the last item can remove more content than fits below the
      // clicked heading. Retain only the space needed to avoid native end-clamp;
      // it shrinks as the reader scrolls up or more content arrives. Latest clears it.
      // Reserve the full closing space until the effect ends. Releasing it on
      // each intermediate height would let native end-clamping drag the page.
      if (room && !animating) keepRoom(viewport.scrollTop + delta + viewport.clientHeight
        - index.total - padding - (parseFloat(style.paddingBottom) || 0));
      if (Math.abs(delta) > 0.5) viewport.scrollTop += delta;
    }
    lastScrollTop = scrollPosition();
    paintHistory();
    if (!animating) disclosureAnchor = null;
    // Very tall/short new rows can change the required range. Reconcile once
    // more without leaving measured heights pending in ResizeObserver.
    const visibleOffset = following ? Math.max(0, index.total - viewport.clientHeight) : viewport.scrollTop;
    if (Math.max(0, index.at(visibleOffset) - 6) !== first
      || Math.min(rows.length, index.at(visibleOffset + viewport.clientHeight) + 7) !== last) schedule();
  }
  function flushDeferred() {
    if (disposed || touchY !== null || elastic() || selecting()) return;
    scrolling = false;
    if (deferredUpdate) { const args = deferredUpdate; deferredUpdate = null; view.update(...args); }
    schedule();
  }
  // A fling can still be alive while clamped at the top (no scroll events).
  // Where available, let the native scrollend event decide when it is safe to
  // prepend; a debounce alone would reopen space underneath an active fling.
  const settling = () => {
    clearTimeout(settleTimer);
    // Some mobile browsers advertise scrollend but omit it at a clamped edge.
    // Keep native gestures intact, with a bounded fallback once the finger is
    // released and the viewport has stopped moving.
    settleTimer = setTimeout(() => {
      if (touchY !== null || elastic()) { settling(); return; }
      flushDeferred();
    }, "onscrollend" in viewport && scrolling ? 600 : 180);
  };
  const onScrollEnd = () => { scrolling = false; clearTimeout(settleTimer); flushDeferred(); };
  const onScroll = () => { scrolling = true; readScroll(); settling(); schedule(); };
  const onWheel = event => {
    if (event.ctrlKey || event.metaKey) return;
    finishDisclosure(true);
    if (event.deltaY < 0) browseUp();
  };
  const onKey = event => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) finishDisclosure(true);
    if (event.target === viewport && ["ArrowUp", "PageUp", "Home"].includes(event.key)) browseUp();
  };
  const onTouchStart = event => { finishDisclosure(true); touchY = event.touches.length === 1 ? event.touches[0].clientY : null; };
  const onTouchMove = event => {
    if (touchY === null || event.touches.length !== 1) return;
    const next = event.touches[0].clientY;
    if (next > touchY) browseUp();
    touchY = next;
  };
  const onTouchEnd = () => { touchY = null; settling(); };
  const onDisclosure = event => {
    const summary = event.target.closest?.("summary"), node = summary?.closest("[data-row]");
    if (!node || !viewport.contains(node) || event.defaultPrevented
      || event.target.closest("a,button,input,select,textarea")) return;
    const item = mounted.get(Number(node.dataset.row));
    if (item?.node !== node) return;
    // A disclosure is an explicit reading action. Hold its heading, not the
    // conversation's end, through the native details layout and height update.
    follow(false);
    const inset = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    disclosureAnchor = { row: item.row, details: summary.parentElement, inset, top: node.getBoundingClientRect().top };
    if (summary.parentElement.open) keepRoom(room + node.getBoundingClientRect().height);
    schedule();
  };
  // Capture before a card starts its local effect or prevents the native toggle.
  viewport.addEventListener('click', onDisclosure, { capture: true, passive: true });
  const listeners = { scroll: onScroll, wheel: onWheel, keydown: onKey, touchstart: onTouchStart,
    touchmove: onTouchMove, touchend: onTouchEnd, touchcancel: onTouchEnd, scrollend: onScrollEnd, disclosureend: schedule };
  for (const [event, listener] of Object.entries(listeners)) viewport.addEventListener(event, listener, { passive: true });
  const selectionChanged = () => {
    if (selecting()) return;
    if (!scrolling) flushDeferred();
    schedule();
  };
  document.addEventListener("selectionchange", selectionChanged);
  const view = {
    update(next, reset = false) {
      if (selecting()) { deferredUpdate = [next, reset]; return; }
      // Prepending and compensating scrollTop during WebKit's native gesture
      // can cancel momentum or rubber-banding. Keep the fetched page ready and
      // insert it after the native gesture settles; never simulate its physics.
      const prepend = rows.length && next[0] !== rows[0] && next.includes(rows[0]);
      if (!reset && prepend && (touchY !== null || scrolling || elastic())) {
        deferredUpdate = [next, reset]; settling(); return;
      }
      if (reset || next[0] !== rows[0]) requestedHead = null;
      // Reconcile insertions (older pages or newly available summaries) without
      // removing the visible DOM anchor before paint can measure it.
      if (reset || rows.length > next.length || rows.some((row, i) => row !== next[i])) {
        const heights = new Map(rows.map((row, i) => [row, index.values[i]]));
        const positions = new Map(next.map((row, i) => [row, i]));
        index = new HeightIndex(); index.grow(next.length);
        if (!reset) next.forEach((row, i) => index.set(i, heights.get(row)));
        const previous = [...mounted.values()]; mounted.clear();
        for (const item of previous) {
          const i = positions.get(item.row);
          if (i === undefined) { observer.unobserve(item.node); retired.push(item.node); }
          else { item.node.dataset.row = String(i); mounted.set(i, item); }
        }
      }
      rows = next.slice();
      index.grow(rows.length); schedule();
    },
    show() { schedule(); followChanged(following); },
    history(value) {
      if (!historyState) viewport.after(historyStatus);
      historyState = value; paintHistory();
    },
    latest() { finishDisclosure(); disclosureAnchor = null; follow(true); scrolling = false; flushDeferred(); lastScrollTop = scrollPosition(); schedule(); },
    dispose() {
      disposed = true; if (scheduled !== null) cancelAnimationFrame(scheduled);
      clearTimeout(settleTimer);
      historyStatus.remove();
      observer.disconnect(); resize.disconnect(); document.removeEventListener("selectionchange", selectionChanged);
      viewport.removeEventListener('click', onDisclosure, true);
      for (const [event, listener] of Object.entries(listeners)) viewport.removeEventListener(event, listener);
    },
  };
  return view;
}
