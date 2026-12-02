import { createHash, randomUUID } from "node:crypto";
import type { CommandRunner } from "../fleet/runner.js";

export const HISTORY_PAGE = 256;
const MAX_LINES = 8192, MAX_BYTES = 4 * 1024 * 1024;
const META = "#{pane_id}\t#{pane_width}\t#{pane_height}\t#{history_size}\t#{alternate_on}";
export type TerminalSnapshot = { cols: number; rows: number; lines: string[]; history: number; truncated: boolean; alternate: boolean; digest: string };

// capture-pane carries SGR state across lines. Make each row independently
// renderable before paging; never replay cursor commands, OSC or program input.
export function styledRows(text: string): string[] {
  const style = new Map<string, string>();
  return text.split("\n").map(line => {
    const prefix = "\x1b[0m" + [...style.values()].map(s => `\x1b[${s}m`).join("");
    const plain = line.replace(/\x1b\[([\d;:]*)m/g, (_, sgr: string) => {
      const parts = sgr.split(";");
      for (let i = 0; i < parts.length; i++) {
        const code = Number(parts[i].split(":")[0]);
        let value = parts[i] || "0";
        if (code === 0) { style.clear(); continue; }
        if ([38, 48, 58].includes(code) && !value.includes(":")) {
          const count = parts[i + 1] === "2" ? 4 : parts[i + 1] === "5" ? 2 : 0;
          value = parts.slice(i, i + count + 1).join(";"); i += count;
        }
        if (code === 22) { style.delete("1"); style.delete("2"); continue; }
        const clear: Record<number, string[]> = { 23: ["3"], 24: ["4"], 25: ["5"], 27: ["7"], 28: ["8"], 29: ["9"], 39: ["fg"], 49: ["bg"], 59: ["ul"], 54: ["frame"], 55: ["53"], 75: ["script"] };
        if (clear[code]) { for (const key of clear[code]) style.delete(key); continue; }
        const key = (code >= 30 && code <= 38) || (code >= 90 && code <= 97) ? "fg"
          : (code >= 40 && code <= 48) || (code >= 100 && code <= 107) ? "bg"
          : code === 58 ? "ul" : code === 21 ? "4" : code === 6 ? "5"
          : code >= 10 && code <= 19 ? "font" : code === 51 || code === 52 ? "frame"
          : code === 73 || code === 74 ? "script" : String(code);
        style.set(key, value);
      }
      return "";
    });
    if (/[\x00-\x1f\x7f-\x9f]/.test(plain)) throw new Error("non-cell terminal history");
    return prefix + line;
  });
}

export async function captureTerminalHistory(runner: CommandRunner, session: string): Promise<TerminalSnapshot> {
  if (!/^[a-zA-Z0-9_-]+$/.test(session)) throw new Error("invalid session");
  const target = `=${session}:`;
  // One tmux command list supplies matching geometry around the capture. No
  // copy-mode, input, pane resize, global options or persistent log is changed.
  for (const limit of [MAX_LINES, 1024, 256, 64, 16]) {
    try {
      const capture = async (styled: boolean) => {
        const raw = await runner.exec("tmux", ["display-message", "-p", "-t", target, META, ";",
          "capture-pane", "-p", ...(styled ? ["-e"] : []), "-J", "-S", String(-limit), "-E", "-", "-t", target, ";",
          "display-message", "-p", "-t", target, META], { timeoutMs: 5000, maxBuffer: MAX_BYTES });
        const rows = raw.replace(/\n$/, "").split("\n"), before = rows.shift(), after = rows.pop();
        if (!before || before !== after || !/^%\d+\t\d+\t\d+\t\d+\t[01]$/.test(before)) throw new Error("history changed during capture");
        const [, cols, height, size, alternate] = before.split("\t").map(Number);
        if (cols < 1 || cols > 500 || height < 1 || height > 300 || rows.length > limit + height) throw new Error("unsupported terminal geometry");
        return { before, cols, height, size, alternate, text: rows.join("\n") };
      };
      let data = await capture(true), lines: string[];
      try { lines = styledRows(data.text); }
      catch {
        // tmux versions can emit non-SGR attributes (for example character-set
        // switches). Ask tmux for the actual plain cells instead of rejecting
        // all history or replaying an unknown terminal control sequence.
        data = await capture(false); lines = styledRows(data.text);
      }
      const { before, cols, height, size, alternate } = data;
      if (lines.some(line => line.length > 65536 || Buffer.byteLength(line) > 256 * 1024)) throw new Error("history row exceeds page limit");
      let bytes = 0, start = lines.length;
      while (start > 0 && bytes + Buffer.byteLength(lines[start - 1]) <= MAX_BYTES) bytes += Buffer.byteLength(lines[--start]);
      const kept = lines.slice(start);
      return { cols, rows: height, lines: kept, history: Math.min(size, limit), truncated: start > 0 || size > limit,
        alternate: !!alternate, digest: createHash("sha256").update(before).update(kept.join("\n")).digest("hex") };
    } catch (error) { if (limit === 16) throw error; }
  }
  throw new Error("terminal history unavailable");
}

type Saved = TerminalSnapshot & { id: string };
function pageSlice(lines: string[], before: number) {
  let start = before, bytes = 0;
  while (start > 0 && before - start < HISTORY_PAGE) {
    const size = Buffer.byteLength(lines[start - 1]);
    if (bytes && bytes + size > 256 * 1024) break;
    bytes += size; start--;
  }
  return { start, lines: lines.slice(start, before) };
}

function headUpdate(previous: Saved | null, next: Saved) {
  const page = pageSlice(next.lines, next.lines.length);
  if (!previous || previous.cols !== next.cols) return page;
  const old = pageSlice(previous.lines, previous.lines.length);
  // Retain the longest identical block, including when a bounded history window
  // moves forward. Only 256x256 comparisons; all other rows are sent verbatim.
  let lengths = new Uint16Array(old.lines.length + 1), count = 0, from = 0, to = 0;
  for (let y = 0; y < page.lines.length; y++) {
    const row = new Uint16Array(lengths.length);
    for (let x = 0; x < old.lines.length; x++) if (old.lines[x] === page.lines[y]) {
      row[x + 1] = lengths[x] + 1;
      if (row[x + 1] > count) { count = row[x + 1]; from = x + 1 - count; to = y + 1 - count; }
    }
    lengths = row;
  }
  const patch = { base: previous.id, from: old.start + from, count,
    before: page.lines.slice(0, to), after: page.lines.slice(to + count) };
  return count && JSON.stringify(patch).length < JSON.stringify(page.lines).length
    ? { start: page.start, patch } : page;
}

// Independent from the live byte stream. One offered snapshot plus the last
// acknowledged snapshot bounds memory. A browsing client withholds the next ack
// so paging its immutable snapshot stays valid while the real TUI keeps running.
export class TerminalHistory {
  private epoch = randomUUID();
  private serial = 0;
  private current: Saved | null = null;
  private offered: Saved | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private enabled = false;
  private closed = false;
  private busy = false;
  private dirty = true;
  private lastRead = 0;
  constructor(private read: () => Promise<TerminalSnapshot>, private send: (frame: object) => void) {}
  watch(enabled: boolean) {
    this.enabled = enabled;
    if (enabled) this.wake();
    else { if (this.timer) clearTimeout(this.timer); this.timer = null; }
  }
  wake() { this.dirty = true; this.schedule(); }
  private schedule() {
    if (this.closed || !this.enabled || this.busy || this.offered || this.timer || !this.dirty) return;
    this.timer = setTimeout(() => { this.timer = null; void this.refresh(); }, Math.max(0, this.lastRead + 1000 - Date.now()));
    this.timer.unref?.();
  }
  private async refresh() {
    this.busy = true; this.dirty = false; this.lastRead = Date.now();
    try {
      const data = await this.read();
      if (this.closed || !this.enabled) { this.dirty = true; return; }
      if (data.digest === this.current?.digest) return;
      this.offered = { ...data, id: `${this.epoch}:${++this.serial}` };
      this.send({ type: "terminal-history", id: this.offered.id, cols: data.cols, rows: data.rows,
        total: data.lines.length, history: data.history, ...headUpdate(this.current, this.offered), truncated: data.truncated, alternate: data.alternate });
    } catch { if (!this.closed && this.enabled) this.send({ type: "terminal-history-error" }); }
    finally { this.busy = false; this.schedule(); }
  }
  acknowledge(id: string) {
    if (id !== this.offered?.id) return;
    this.current = this.offered; this.offered = null; this.schedule();
  }
  page(id: string, before: number) {
    const source = this.current?.id === id ? this.current : this.offered?.id === id ? this.offered : null;
    if (!source || !Number.isSafeInteger(before) || before <= 0 || before > source.lines.length) {
      this.send({ type: "terminal-history-error", id }); return;
    }
    this.send({ type: "terminal-history-page", id, ...pageSlice(source.lines, before) });
  }
  close() {
    this.closed = true; this.watch(false); this.current = this.offered = null;
  }
}
