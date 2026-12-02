// Verified against Codex 0.157.1's native model/effort pickers. Recognize a
// complete, styled menu only; unknown layouts and clipped lists stay native.
// This reads terminal cells, never JSONL, model catalogs or execution state.
const titlePattern = /^Select (?:Model(?: and Effort)?|Reasoning (?:Level|Effort) for .+)$/i;
const footerPattern = /^enter (?:select|default|session)\b.* · esc back$/;

function cellData(cell) {
  return {
    text: cell?.getChars() || " ", width: cell?.getWidth() ?? 1,
    fg: cell?.getFgColor() ?? -1, bg: cell?.getBgColor() ?? -1,
    fgRGB: !!cell?.isFgRGB(), bgRGB: !!cell?.isBgRGB(),
    fgPalette: !!cell?.isFgPalette(), bgPalette: !!cell?.isBgPalette(),
    bold: !!cell?.isBold(), dim: !!cell?.isDim(), inverse: !!cell?.isInverse(),
    italic: !!cell?.isItalic(), underline: !!cell?.isUnderline(),
  };
}
const sameFill = (a, b) => a.inverse === b.inverse && a.bg === b.bg
  && a.bgRGB === b.bgRGB && a.bgPalette === b.bgPalette;

export function readCodexMenu(term) {
  const buffer = term.buffer?.active;
  if (!buffer || buffer.viewportY !== buffer.baseY || term.cols < 20) return null;
  const lines = Array.from({ length: term.rows }, (_, y) => buffer.getLine(buffer.baseY + y));
  const texts = lines.map(line => line?.translateToString(true) || "");
  let footer = texts.length - 1;
  while (footer >= 0 && !texts[footer].trim()) footer--;
  if (footer < 0 || !footerPattern.test(texts[footer].trim())) return null;
  let title = footer - 1;
  while (title >= 0 && !titlePattern.test(texts[title].trim())) title--;
  if (title < 0 || !lines[title]?.getCell(2)?.isBold()) return null;
  const items = [];
  let selected = -1;
  for (let y = title + 1; y < footer; y++) {
    const text = texts[y];
    if (!text.trim()) continue;
    const match = /^([› ]) (\d+)\. (.+)$/.exec(text);
    if (match) {
      if (+match[2] !== items.length + 1) return null;
      if (match[1] === "›") {
        if (selected !== -1) return null;
        selected = items.length;
      }
      items.push({ start: y, end: y, label: match[3].trimEnd() });
    } else if (/^ {5,}\S/.test(text) && items.length) {
      const item = items.at(-1); item.end = y; item.label += "\n" + text.trim();
    } else return null; // Includes overflow arrows, disabled or unfamiliar rows.
  }
  if (selected < 0 || items.length < 2 || items.length > 20) return null;
  const selectedStyle = cellData(lines[items[selected].start].getCell(0));
  const normalStyle = cellData(lines[items[selected === 0 ? 1 : 0].start].getCell(0));
  if (!selectedStyle.bold || sameFill(selectedStyle, normalStyle)) return null;
  let selectionWidth = 0;
  while (selectionWidth < term.cols && sameFill(cellData(lines[items[selected].start].getCell(selectionWidth)), selectedStyle)) selectionWidth++;
  if (selectionWidth < term.cols - 4) return null;
  const top = items[0].start, bottom = items.at(-1).end;
  const rows = lines.slice(top, bottom + 1).map(line => Array.from({ length: term.cols }, (_, x) => cellData(line.getCell(x))));
  return {
    provider: "codex", id: JSON.stringify([texts[title].trim(), term.cols, items.map(item => item.label)]),
    top, rows, selected, selectionWidth, selectedStyle, normalStyle,
    items: items.map(item => ({ ...item, start: item.start - top, end: item.end - top })),
  };
}

// Recreate only the picker rows in a separate terminal. The authoritative
// terminal buffer is never patched, filtered or used as an execution receipt.
export function projectCodexMenu(menu, selected) {
  return menu.rows.map((row, y) => {
    const index = menu.items.findIndex(item => y >= item.start && y <= item.end);
    if (index < 0 || index === selected && index === menu.selected) return row;
    return row.map((cell, x) => {
      if (x >= menu.selectionWidth || index !== menu.selected && index !== selected) return cell;
      const active = index === selected, style = active ? menu.selectedStyle : menu.normalStyle;
      const secondary = index === menu.selected ? !cell.bold : cell.dim;
      const text = x === 0 && y === menu.items[index].start ? (active ? "›" : " ") : cell.text;
      return { ...cell, text, fg: style.fg, bg: style.bg, fgRGB: style.fgRGB, bgRGB: style.bgRGB,
        fgPalette: style.fgPalette, bgPalette: style.bgPalette, inverse: style.inverse,
        bold: active && !secondary, dim: !active && secondary };
    });
  });
}
