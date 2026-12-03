import { createHistoryState } from "../core/terminal-history-state.js";
import { screenSnapshot, terminalAppearance } from "./terminal-snapshot.js";
import { activateCanvasRenderer } from "./terminal-canvas.js";

// The live terminal continues parsing untouched PTY output underneath. This
// disposable, input-disabled xterm owns browsing and selection of real cells.
// History is one immutable tmux capture; it is never stitched to live repaints.
export function createTerminalBrowse(live, pane, transport, focusComposer = () => {}) {
  let view = null, preparing = null, generation = 0, kind = null, source = null;
  let drag = null, replay = false, disposed = false, visible = false, queuedPages = 0;
  let fraction = 0, pendingScroll = 0, inertia = null, selectionScroll = null, touch = null, longPress = null;
  const document = pane.ownerDocument;
  const jump = document.createElement("button"), status = document.createElement("div");
  jump.className = "terminal-browse-return"; jump.type = "button"; jump.innerHTML = '<span class="j-icon" data-icon="arrow-down" aria-hidden="true"></span>'; jump.hidden = true;
  jump.title = I18N.t("term.browseLive"); jump.setAttribute("aria-label", jump.title);
  status.className = "terminal-browse-status"; status.hidden = true; status.setAttribute("role", "status");
  pane.append(jump, status);
  const listen = (node, event, fn, options) => {
    node.addEventListener(event, fn, options); return () => node.removeEventListener(event, fn, options);
  };
  function message(key) { status.textContent = key ? I18N.t(key) : ""; status.hidden = !key; }
  const state = createHistoryState({
    ack: id => transport.historyAck(id), page: (id, before) => transport.historyPage(id, before),
    change(event, count = 0) {
      if (event === "page" && kind === "history") {
        queuedPages += count;
        prepend();
      } else if (event === "error") message("term.browseUnavailable");
      else if (event === "offline" && (view || preparing || !status.hidden)) message("term.browseOffline");
      else if (event === "latest" && !view && !preparing) message(null);
    },
  });
  function drop(item) { if (item) { item.term.dispose(); item.layer.remove(); } }
  function resume(focus = false) {
    generation++; drop(preparing); preparing = null; drop(view); view = null;
    cancelAnimationFrame(selectionScroll); drag = null;
    kind = null; source = null; queuedPages = 0; fraction = 0; pendingScroll = 0; state.release();
    jump.hidden = true; message(null);
    if (focus) focusComposer();
  }
  jump.addEventListener("click", () => resume(true));
  function coordinate(event, term = view?.term || live) {
    const box = term.element.querySelector(".xterm-screen").getBoundingClientRect();
    const col = Math.max(0, Math.min(term.cols - 1, Math.floor((event.clientX - box.left) * term.cols / box.width)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor((event.clientY - box.top) * term.rows / box.height)));
    return { col, row: term.buffer.active.viewportY + row };
  }
  function select() {
    if (!view || !drag?.active) return;
    const term = view.term, end = coordinate(drag.last, term);
    if (drag.word) {
      const point = drag.anchor, line = term.buffer.active.getLine(point.row);
      let left = point.col, right = point.col;
      const nonspace = x => /\S/.test(line?.getCell(x)?.getChars() || " ");
      while (left > 0 && nonspace(left - 1)) left--;
      while (right + 1 < term.cols && nonspace(right + 1)) right++;
      term.select(left, point.row, right - left + 1); return;
    }
    let a = drag.anchor.row * term.cols + drag.anchor.col, b = end.row * term.cols + end.col;
    if (a > b) [a, b] = [b, a];
    term.select(a % term.cols, Math.floor(a / term.cols), b - a + 1);
  }
  function autoScrollSelection() {
    selectionScroll = null;
    if (!drag?.active || !view) return;
    const box = view.term.element.querySelector(".xterm-screen").getBoundingClientRect(), y = drag.last.clientY;
    const outside = y < box.top ? y - box.top : y > box.bottom ? y - box.bottom : 0;
    if (!outside) return;
    view.term.scrollLines(Math.sign(outside) * Math.min(6, Math.ceil(Math.abs(outside) / 20)));
    select(); selectionScroll = requestAnimationFrame(autoScrollSelection);
  }
  function copy() {
    const text = view?.term.getSelection();
    if (!text) return;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => message("term.browseCopyFailed"));
    else if (!document.execCommand("copy")) message("term.browseCopyFailed");
  }
  function prepare(lines, cols, top, selection = null, ready = () => {}, wraps = null) {
    const ticket = ++generation; drop(preparing);
    const layer = document.createElement("div"); layer.className = "terminal-browse"; layer.style.visibility = "hidden";
    pane.appendChild(layer);
    const term = new Terminal({ ...terminalAppearance(live), cols, rows: live.rows,
      scrollback: 8500, disableStdin: true, cursorBlink: false });
    term.open(layer); activateCanvasRenderer(term);
    const textarea = layer.querySelector("textarea");
    if (textarea) { textarea.readOnly = true; textarea.setAttribute("inputmode", "none"); }
    const candidate = preparing = { term, layer, lines };
    // Each row is independently styled and comes from cells/capture-pane only.
    const text = lines.map((line, i) => (i && !wraps?.[i] ? "\r\n" : "") + line).join("");
    term.write("\x1b[?25l" + text + "\x1b[0m", () => {
      if (disposed || ticket !== generation) return;
      const anchor = typeof top === "function" ? top(term) : top;
      term.scrollToLine(anchor === null ? term.buffer.active.baseY : anchor);
      if (selection) term.select(selection.start.x, selection.start.y,
        (selection.end.y - selection.start.y) * cols + selection.end.x - selection.start.x);
      drop(view); view = candidate; preparing = null; layer.style.visibility = "";
      layer.dataset.kind = kind; jump.hidden = false;
      term.onScroll(() => {
        if (view !== candidate || preparing) return;
        if (kind === "history" && term.buffer.active.baseY > 0 && term.buffer.active.viewportY === term.buffer.active.baseY && !term.hasSelection() && !drag) resume();
        else prefetch();
      });
      if (pendingScroll) { term.scrollLines(pendingScroll); pendingScroll = 0; }
      if (drag?.active) term.focus();
      ready(); select(); if (drag?.ended) finishSelection(); prefetch();
    });
  }
  function prefetch() {
    if (kind !== "history" || !view || preparing || view.term.buffer.active.viewportY > live.rows * 3) return;
    if (state.older()) { if (view.term.buffer.active.viewportY === 0) message("term.browseLoading"); }
    else if (view.term.buffer.active.viewportY === 0 && source?.start === 0 && source.truncated) message("term.browseLimit");
  }
  function prepend() {
    if (!queuedPages || !view || kind !== "history" || preparing) return;
    queuedPages = 0;
    const oldLength = view.term.buffer.active.length, oldTop = view.term.buffer.active.viewportY;
    let added = 0;
    const selection = view.term.getSelectionPosition();
    prepare(source.lines, source.cols, term => {
      added = term.buffer.active.length - oldLength;
      if (selection) { selection.start.y += added; selection.end.y += added; }
      return oldTop + added;
    }, selection, () => {
      if (drag) drag.anchor.row += added;
      message(null); prepend();
    });
  }
  function scrollPixels(pixels) {
    if (!pixels || disposed) return;
    if (applicationScroll()) {
      message(null);
      replay = true;
      live.element.querySelector(".xterm-screen").dispatchEvent(new WheelEvent("wheel", {
        deltaY: pixels, deltaMode: 0, bubbles: true, cancelable: true,
      }));
      replay = false;
      return;
    }
    const screen = (view?.term || live).element.querySelector(".xterm-screen");
    const height = screen.getBoundingClientRect().height / live.rows || live.options.fontSize;
    fraction += pixels / height;
    const rows = Math.trunc(fraction); fraction -= rows;
    if (!rows) return;
    if (kind === "selection" && !drag && rows < 0) { resume(); scrollPixels(rows * height); return; }
    if (!view && !preparing) {
      if (rows > 0) return;
      source = state.hold();
      if (!source || !(source.history > 0)) {
        state.release();
        // A normal xterm buffer may already contain local scrollback, even on
        // older nodes. Never turn a browsing gesture into remote arrow keys.
        if (live.buffer.active.baseY > 0) live.scrollLines(rows);
        else message("term.browseUnavailable");
        return;
      }
      kind = "history";
      prepare(source.lines, source.cols, term => Math.max(0, term.buffer.active.baseY + rows));
    } else if (preparing) { pendingScroll += rows; if (view) view.term.scrollLines(rows); }
    else if (view) {
      const term = view.term;
      if (rows > 0 && term.buffer.active.viewportY + rows >= term.buffer.active.baseY && !term.hasSelection()) resume();
      else { term.scrollLines(rows); prefetch(); }
    }
  }
  // Full-screen applications may own their entire history (tmux history_size=0).
  // Only the application can reveal those rows. Keep its native asynchronous
  // wheel path available; an empty history is not a pending history request.
  function applicationScroll() {
    return !view && !preparing && !(state.latest?.history > 0)
      && live.buffer.active.baseY === 0 && live.buffer.active.type === "alternate";
  }
  function startSelection(event, word = false) {
    if (!drag) return;
    drag.active = true; drag.last = event; drag.word = word; state.hold();
    if (view) { view.term.focus(); select(); return; }
    if (preparing) return;
    kind = "selection";
    prepare(drag.cells.lines, live.cols, 0, null, () => {}, drag.cells.wraps);
  }
  function finishSelection() {
    if (!drag) return;
    cancelAnimationFrame(selectionScroll); selectionScroll = null;
    if (drag.active && preparing) { drag.ended = true; return; }
    if (drag.active) { select(); copy(); }
    else if (!view) {
      // Only a click (never a drag) reaches the application's original mouse
      // handler. Modifier clicks such as Cmd-click links are left untouched.
      replay = true;
      const sink = live.element.querySelector(".xterm-screen"), event = drag.down;
      for (const type of ["mousedown", "mouseup"]) sink.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: type === "mousedown" ? 1 : 0,
        clientX: event.clientX, clientY: event.clientY, detail: event.detail,
        altKey: event.altKey, shiftKey: event.shiftKey,
      }));
      replay = false;
    } else view.term.clearSelection();
    drag = null; prepend();
  }
  const listeners = [
    listen(pane, "copy", event => {
      const text = view?.term.getSelection();
      if (text && event.clipboardData) { event.clipboardData.setData("text/plain", text); event.preventDefault(); }
    }),
    listen(pane, "wheel", event => {
      if (replay || event.ctrlKey || event.metaKey) return; // browser zoom/native replay
      if (applicationScroll()) { message(null); return; }
      event.preventDefault(); event.stopImmediatePropagation(); cancelAnimationFrame(inertia);
      scrollPixels(event.deltaY * (event.deltaMode === 1 ? live.options.fontSize : event.deltaMode === 2 ? pane.clientHeight : 1));
    }, { capture: true, passive: false }),
    listen(pane, "mousedown", event => {
      if (replay || event.button !== 0 || event.ctrlKey || event.metaKey || event.target.closest("button")) return;
      const viewport = event.target.closest(".xterm-viewport");
      if (viewport) {
        const box = viewport.getBoundingClientRect();
        if (event.clientX >= box.left + viewport.clientWidth || event.clientY >= box.top + viewport.clientHeight) return;
      }
      event.preventDefault(); event.stopImmediatePropagation(); cancelAnimationFrame(inertia);
      const anchor = coordinate(event);
      if (!view) anchor.row -= live.buffer.active.viewportY;
      drag = { down: event, last: event, anchor, cells: view ? null : screenSnapshot(live), active: false };
      if (view) view.term.clearSelection();
      if (event.detail >= 2) startSelection(event, true);
    }, true),
    listen(document, "mousemove", event => {
      if (!drag) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (drag.active || Math.hypot(event.clientX - drag.down.clientX, event.clientY - drag.down.clientY) >= 3) startSelection(event);
      select();
      if (selectionScroll === null) selectionScroll = requestAnimationFrame(autoScrollSelection);
    }, true),
    listen(document, "mouseup", event => {
      if (!drag || replay) return;
      event.preventDefault(); event.stopImmediatePropagation(); finishSelection();
    }, true),
    listen(pane, "keydown", event => {
      if (!view) return;
      const mac = navigator.platform.toUpperCase().includes("MAC");
      if ((mac ? event.metaKey : event.ctrlKey && event.shiftKey) && event.code === "KeyC") copy();
      else if (event.key === "Escape" || event.key === "End") resume(true);
      else if (["PageUp", "PageDown", "ArrowUp", "ArrowDown"].includes(event.key)) {
        scrollPixels((event.key.endsWith("Up") ? -1 : 1) * live.options.fontSize * (event.key.startsWith("Page") ? live.rows - 1 : 1));
      } else return;
      event.preventDefault(); event.stopImmediatePropagation();
    }, true),
  ];

  // A vertical finger drag browses cached rows, or asynchronously asks the
  // application when it owns the history. Edge/horizontal gestures remain native.
  listeners.push(listen(pane, "touchstart", event => {
    cancelAnimationFrame(inertia); clearTimeout(longPress);
    if (event.touches.length !== 1) { touch = null; return; }
    const p = event.touches[0];
    touch = { x: p.clientX, y: p.clientY, lastY: p.clientY, at: performance.now(), velocity: 0,
      mode: p.clientX < 28 || p.clientX > innerWidth - 28 ? "browser" : "pending" };
    if (touch.mode === "pending") longPress = setTimeout(() => {
      if (!touch || touch.mode !== "pending") return;
      touch.mode = "select";
      const anchor = coordinate(p); if (!view) anchor.row -= live.buffer.active.viewportY;
      drag = { down: p, last: p, anchor, cells: view ? null : screenSnapshot(live), active: false };
      startSelection(p, true);
    }, 500);
    event.stopPropagation();
  }, { capture: true, passive: true }));
  listeners.push(listen(pane, "touchmove", event => {
    if (!touch || event.touches.length !== 1) return;
    event.stopImmediatePropagation();
    const p = event.touches[0];
    if (touch.mode === "pending" && Math.hypot(p.clientX - touch.x, p.clientY - touch.y) >= 12) {
      clearTimeout(longPress); touch.mode = Math.abs(p.clientY - touch.y) >= Math.abs(p.clientX - touch.x) ? "scroll" : "browser";
    }
    if (touch.mode === "select") { event.preventDefault(); startSelection(p); select(); return; }
    if (touch.mode !== "scroll") return;
    event.preventDefault();
    const now = performance.now(), dy = touch.lastY - p.clientY;
    touch.velocity = dy / Math.max(8, now - touch.at); touch.lastY = p.clientY; touch.at = now;
    scrollPixels(dy);
  }, { capture: true, passive: false }));
  const endTouch = cancelled => {
    clearTimeout(longPress);
    if (touch?.mode === "select") finishSelection();
    if (!cancelled && touch?.mode === "scroll") {
      let velocity = touch.velocity * 16;
      const glide = () => { if (disposed || Math.abs(velocity) < 1) return; scrollPixels(velocity); velocity *= 0.9; inertia = requestAnimationFrame(glide); };
      inertia = requestAnimationFrame(glide);
    }
    touch = null;
  };
  listeners.push(listen(pane, "touchend", event => {
    if (touch?.mode === "scroll" || touch?.mode === "select") { event.preventDefault(); event.stopPropagation(); }
    endTouch(false);
  }, { passive: false }));
  listeners.push(listen(pane, "touchcancel", () => endTouch(true), { passive: true }));
  const watch = () => transport.historyWatch(visible && !document.hidden);
  const observer = new IntersectionObserver(entries => { visible = entries[0].isIntersecting; watch(); }); observer.observe(pane);
  listeners.push(listen(document, "visibilitychange", watch));
  const resize = live.onResize(() => {
    if (view) { const top = view.term.buffer.active.viewportY; view.term.resize(view.term.cols, live.rows); view.term.scrollToLine(top); }
  });
  return {
    receive: state.receive, resume,
    refresh() { if (view) { Object.assign(view.term.options, terminalAppearance(live)); view.term.refresh(0, view.term.rows - 1); } },
    dispose() {
      disposed = true; cancelAnimationFrame(inertia); cancelAnimationFrame(selectionScroll); clearTimeout(longPress); observer.disconnect(); resize.dispose();
      for (const remove of listeners) remove();
      resume(); jump.remove(); status.remove();
    },
  };
}
