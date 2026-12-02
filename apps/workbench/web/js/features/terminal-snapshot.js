function color(cell, channel) {
  const value = cell[channel], prefix = channel === "fg" ? 38 : 48;
  if (cell[channel + "RGB"]) return `${prefix};2;${value >> 16 & 255};${value >> 8 & 255};${value & 255}`;
  if (cell[channel + "Palette"]) return `${prefix};5;${value}`;
  return channel === "fg" ? "39" : "49";
}

export function cellRows(term) {
  const buffer = term.buffer.active;
  return Array.from({ length: term.rows }, (_, y) => {
    const line = buffer.getLine(buffer.viewportY + y);
    return Array.from({ length: term.cols }, (_, x) => {
      const c = line?.getCell(x);
      return { text: c?.getChars() || " ", width: c?.getWidth() ?? 1,
        fg: c?.getFgColor() ?? -1, bg: c?.getBgColor() ?? -1,
        fgRGB: !!c?.isFgRGB(), bgRGB: !!c?.isBgRGB(), fgPalette: !!c?.isFgPalette(), bgPalette: !!c?.isBgPalette(),
        bold: !!c?.isBold(), dim: !!c?.isDim(), italic: !!c?.isItalic(), underline: !!c?.isUnderline(),
        inverse: !!c?.isInverse(), invisible: !!c?.isInvisible(), strike: !!c?.isStrikethrough() };
    });
  });
}

export function serializeCells(rows) {
  return rows.map(row => {
    let text = "", previous = "";
    for (const c of row) {
      if (!c.width) continue;
      const codes = [0];
      for (const [key, code] of [["bold", 1], ["dim", 2], ["italic", 3], ["underline", 4], ["inverse", 7], ["invisible", 8], ["strike", 9]]) if (c[key]) codes.push(code);
      const style = [...codes, color(c, "fg"), color(c, "bg")].join(";");
      if (style !== previous) { text += `\x1b[${style}m`; previous = style; }
      text += c.text.replace(/[\x00-\x1f\x7f-\x9f]/g, "") || " ";
    }
    return text + "\x1b[0m";
  });
}

export function terminalAppearance(term) {
  return Object.fromEntries(["fontSize", "fontFamily", "fontWeight", "fontWeightBold", "lineHeight", "letterSpacing", "theme", "rescaleOverlappingGlyphs"].map(key => [key, term.options[key]]));
}

export function screenSnapshot(term) {
  return { lines: serializeCells(cellRows(term)),
    wraps: Array.from({ length: term.rows }, (_, y) => !!term.buffer.active.getLine(term.buffer.active.viewportY + y)?.isWrapped) };
}
