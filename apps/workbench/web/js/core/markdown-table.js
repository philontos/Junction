// Pipe tables only become a block when the header and delimiter agree. Keep
// ordinary prose / shell pipelines untouched, and preserve escaped pipes.
export function tableCells(line) {
  const source = String(line || "").trim(), cells = [];
  let cell = "", slashes = 0, pipes = 0, trailing = false;
  for (const char of source) {
    trailing = false;
    if (char === "|" && slashes % 2 === 0) {
      cells.push(cell.trim()); cell = ""; pipes++; trailing = true;
    } else if (char === "|") cell = cell.slice(0, -1) + "|";
    else cell += char;
    slashes = char === "\\" ? slashes + 1 : 0;
  }
  cells.push(cell.trim());
  if (source.startsWith("|")) cells.shift();
  if (trailing) cells.pop();
  return { cells, pipes };
}

export function tableHeader(line, delimiter) {
  if (!delimiter) return null;
  const header = tableCells(line), separators = tableCells(delimiter).cells;
  if (!header.pipes || !header.cells.length || header.cells.length > 64
    || header.cells.length !== separators.length || !separators.every(cell => /^:?-+:?$/.test(cell))) return null;
  return { cells: header.cells, align: separators.map(cell => cell.endsWith(":")
    ? cell.startsWith(":") ? "center" : "right" : "left") };
}

export function tableRow(line) {
  // Blank lines and new Markdown blocks finish the table. Short rows are padded
  // by the renderer; excess cells do not change the declared column structure.
  if (!line?.trim() || /^\s*(?:#{1,6}\s|`{3,}|~{3,}|>|[-*+]\s|\d+[.)]\s|(?:---+|\*\*\*+)\s*$)/.test(line)) return null;
  return tableCells(line).cells;
}
