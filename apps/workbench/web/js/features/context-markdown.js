// Shared inert Markdown rendering for live messages and archived Context.
import { tableHeader, tableRow } from "../core/markdown-table.js";
import { protectMath } from "../core/markdown-math.js";
import { mathNode } from "./math-render.js";
function el(tag, text, cls) { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; }
function inline(parent, text, math) {
  // Deliberately small Markdown subset, built without innerHTML. No HTML, images,
  // relative file links or executable URL schemes are interpreted from history.
  const tokens = new RegExp(math.tokenPattern + "|" + /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/.source, "g");
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    parent.append(document.createTextNode(text.slice(offset, match.index)));
    const token = match[0];
    if (math.expressions.has(token)) parent.append(mathNode(math.expressions.get(token)));
    else if (token.startsWith("`")) parent.append(el("code", token.slice(1, -1)));
    else if (token.startsWith("**")) { const strong = el("strong"); inline(strong, token.slice(2, -2), math); parent.append(strong); }
    else {
      const split = token.indexOf("](");
      const a = el("a"); inline(a, token.slice(1, split), math); a.href = token.slice(split + 2, -1); a.target = "_blank"; a.rel = "noopener noreferrer"; parent.append(a);
    }
    offset = match.index + token.length;
  }
  parent.append(document.createTextNode(text.slice(offset)));
}
export function markdown(text, tablePositions = null) {
  const math = protectMath(text);
  const body = el("div", null, "jx-prose"), lines = math.text.split("\n");
  let i = 0, tableIndex = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const formula = math.expressions.get(line.trim());
    if (formula?.display) { body.append(mathNode(formula)); i++; continue; }
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const code = [], marker = fence[1]; i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) code.push(lines[i++]);
      if (i < lines.length) i++;
      const block = el("div", null, "jx-code-block");
      if (fence[2].trim()) block.append(el("span", fence[2].trim(), "jx-code-label"));
      const pre = el("pre"); pre.append(el("code", code.join("\n"))); block.append(pre); body.append(block); continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) { const h = el("h4"); inline(h, heading[1], math); body.append(h); i++; continue; }
    const list = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/);
    if (list) {
      const ordered = /^\s*\d/.test(line), ul = el(ordered ? "ol" : "ul");
      if (ordered) ul.start = Number(line.match(/\d+/)[0]);
      while (i < lines.length) {
        const item = lines[i].match(ordered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/);
        if (!item) break;
        const li = el("li"); inline(li, item[1], math); ul.append(li); i++;
      }
      body.append(ul); continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ""));
      const block = el("blockquote"); inline(block, quote.join("\n"), math); body.append(block); continue;
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) { body.append(el("hr")); i++; continue; }
    const header = tableHeader(line, lines[i + 1]);
    if (header) {
      const frame = el("div", null, "jx-table-scroll"), table = el("table", null, "jx-table");
      frame.tabIndex = 0; frame.setAttribute("role", "region");
      frame.setAttribute("aria-label", globalThis.I18N?.lang === "en" ? "Table" : "表格");
      table.style.setProperty("--table-columns", header.cells.length);
      const addRow = (parent, cells, tag) => {
        const row = el("tr");
        header.cells.forEach((_, column) => {
          const cell = el(tag); cell.style.textAlign = header.align[column];
          if (tag === "th") cell.scope = "col";
          inline(cell, cells[column] || "", math); row.append(cell);
        });
        parent.append(row);
      };
      const head = el("thead"), rows = el("tbody"); addRow(head, header.cells, "th"); i += 2;
      let cells;
      while (i < lines.length && (cells = tableRow(lines[i]))) { addRow(rows, cells, "td"); i++; }
      table.append(head, rows); frame.append(table); body.append(frame);
      const key = tableIndex++;
      if (tablePositions) {
        frame.addEventListener("scroll", () => { tablePositions[key] = frame.scrollLeft; }, { passive: true });
        const position = tablePositions[key];
        if (position) {
          // Restore after mounting, before paint, including streamed row updates.
          const restore = new ResizeObserver(() => {
            if (frame.isConnected) frame.scrollLeft = position;
            restore.disconnect();
          });
          restore.observe(frame);
        }
      }
      continue;
    }
    const paragraph = [line]; i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(?:#{1,6}\s|`{3}|~{3}|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
      && !tableHeader(lines[i], lines[i + 1])) paragraph.push(lines[i++]);
    const p = el("p"); inline(p, paragraph.join("\n"), math); body.append(p);
  }
  return body;
}
