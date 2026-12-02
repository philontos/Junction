import { readTerminalMenu, projectTerminalMenu } from "../../../../../packages/agent-adapters/node/browser/terminal-menu.js";
import { createMenuState } from "../core/terminal-menu-state.js";
import { activateCanvasRenderer } from "./terminal-canvas.js";

function color(cell, channel) {
  const value = cell[channel], prefix = channel === "fg" ? 38 : 48;
  if (cell[channel + "RGB"]) return `${prefix};2;${value >> 16 & 255};${value >> 8 & 255};${value & 255}`;
  if (cell[channel + "Palette"]) return `${prefix};5;${value}`;
  return channel === "fg" ? "39" : "49";
}

function serialize(rows) {
  let output = "\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J";
  rows.forEach((row, y) => {
    output += `\x1b[${y + 1};1H`;
    let previous = "";
    for (const cell of row) {
      if (!cell.width) continue;
      const attributes = [0];
      if (cell.bold) attributes.push(1);
      if (cell.dim) attributes.push(2);
      if (cell.italic) attributes.push(3);
      if (cell.underline) attributes.push(4);
      if (cell.inverse) attributes.push(7);
      const style = [...attributes, color(cell, "fg"), color(cell, "bg")].join(";");
      if (style !== previous) { output += `\x1b[${style}m`; previous = style; }
      output += cell.text.replace(/[\x00-\x1f\x7f]/g, "") || " ";
    }
  });
  return output;
}

// A small, input-disabled xterm paints the temporary selection with the same
// font, cell sizing and theme as the real terminal. It has no socket or history.
// Removing it reveals the untouched authoritative terminal beneath it.
export function createTerminalMenu(term, agent) {
  let preview = null, layer = null, queued = null, writing = false, disposed = false;
  function clear() {
    queued = null; writing = false;
    preview?.dispose(); preview = null;
    layer?.remove(); layer = null;
  }
  function flush() {
    if (writing || queued === null || !preview) return;
    const data = queued, current = preview; queued = null; writing = true;
    current.write(data, () => {
      if (preview !== current || disposed) return;
      writing = false; flush();
    });
  }
  function draw(menu, selected) {
    const screen = term.element?.querySelector(".xterm-screen");
    if (!screen || disposed) return;
    const bounds = screen.getBoundingClientRect();
    if (!bounds.width || !bounds.height) { clear(); return; }
    const rows = projectTerminalMenu(menu, selected);
    if (!rows) { clear(); return; }
    const options = {};
    for (const key of ["fontSize", "fontFamily", "fontWeight", "fontWeightBold", "lineHeight", "letterSpacing", "theme", "rescaleOverlappingGlyphs"]) options[key] = term.options[key];
    if (!preview) {
      layer = screen.ownerDocument.createElement("div");
      layer.className = "terminal-menu-preview"; layer.setAttribute("aria-hidden", "true");
      screen.appendChild(layer);
      preview = new Terminal({ ...options, cols: term.cols, rows: rows.length,
        scrollback: 0, disableStdin: true, cursorBlink: false });
      preview.open(layer); activateCanvasRenderer(preview);
      const textarea = layer.querySelector("textarea");
      if (textarea) { textarea.disabled = true; textarea.tabIndex = -1; }
    } else {
      for (const [key, value] of Object.entries(options)) preview.options[key] = value;
      if (preview.cols !== term.cols || preview.rows !== rows.length) preview.resize(term.cols, rows.length);
    }
    layer.style.top = `${menu.top * bounds.height / term.rows}px`;
    layer.style.width = `${bounds.width}px`;
    layer.style.height = `${rows.length * bounds.height / term.rows}px`;
    layer.dataset.selected = String(selected);
    queued = serialize(rows); flush();
  }
  const state = createMenuState({ draw, clear });
  const refresh = () => state.update(readTerminalMenu(agent(), term));
  const subscriptions = [term.onScroll?.(refresh), term.onResize?.(() => state.update(null))].filter(Boolean);
  return {
    refresh,
    receipt: state.receipt,
    disconnect() { state.update(null); },
    dispose() { disposed = true; for (const sub of subscriptions) sub.dispose(); state.dispose(); },
  };
}
