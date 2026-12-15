import type { Entry } from './types.js';

// A session is read as the entries its adapter already knows how to project, plus
// the two coordinates a reader needs to talk about them: seq (stable within one
// read) and turn (what the person asked, and everything that answered it).
export type PositionedEntry = Entry & { seq: number; turn: number; pending?: boolean };
export type Turn = { index: number; entries: PositionedEntry[] };
export type SessionText = { turns: Turn[]; entries: PositionedEntry[]; partial: boolean };

const textOf = (entry: PositionedEntry): string => {
  if (entry.t === 'tool_call') return [entry.name, entry.arg].filter(Boolean).join(' ');
  if (entry.t === 'tool_result') return entry.output;
  return entry.text;
};
const roleOf = (entry: PositionedEntry): 'user' | 'assistant' => entry.t === 'user' ? 'user' : 'assistant';

/**
 * Parse a transcript into positioned entries and turns.
 *
 * A trailing fragment without a newline is only kept when it is already a
 * complete JSON record; otherwise it is dropped and the session is marked
 * partial. Reading half a record is worse than reading one fewer.
 */
export function projectSession(raw: string, parse: (record: any) => Entry[]): SessionText {
  const fragments = raw.split('\n');
  let partial = false;
  let lines = fragments;
  const last = fragments.length - 1;
  if (last >= 0 && fragments[last] !== '') {
    try { JSON.parse(fragments[last]); }
    catch { partial = true; lines = fragments.slice(0, last); }
  }
  const entries: PositionedEntry[] = [];
  let seq = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: any;
    try { record = JSON.parse(line); } catch { continue; }
    for (const entry of parse(record)) entries.push({ ...entry, seq: seq++, turn: 0 });
  }
  // A turn opens at each thing the person asked. Entries before the first one
  // belong to turn 0 rather than being folded into turn 1.
  let index = 0;
  for (const entry of entries) {
    if (entry.t === 'user') index += 1;
    entry.turn = index;
  }
  const completed = new Set(entries.filter(e => e.t === 'tool_result').map(e => e.t === 'tool_result' ? e.id : ''));
  for (const entry of entries) if (entry.t === 'tool_call' && !completed.has(entry.id)) entry.pending = true;
  const turns: Turn[] = [];
  for (const entry of entries) {
    const tail = turns[turns.length - 1];
    if (!tail || tail.index !== entry.turn) turns.push({ index: entry.turn, entries: [entry] });
    else tail.entries.push(entry);
  }
  return { turns, entries, partial };
}

/** Cut at a paragraph, then a sentence, then a character — and always say so. */
export function excerpt(text: string, limit: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (clean.length <= limit) return clean;
  const window = clean.slice(0, limit);
  const para = window.lastIndexOf('\n\n');
  if (para >= limit / 2) return clean.slice(0, para).trimEnd() + '…';
  const stop = Math.max(...['。', '！', '？', '. ', '! ', '? ', '\n'].map(mark => window.lastIndexOf(mark)));
  if (stop >= limit / 2) return clean.slice(0, stop + 1).trimEnd() + '…';
  return window.trimEnd() + '…';
}

export type Manifest = {
  counts: { turns: number; messages: number; tool_calls: number };
  goal: { turn: number; seq: number; excerpt: string } | null;
  tail: { turn: number; seq: number; excerpt: string; partial: boolean }[];
  recent: { turn: number; role: 'user' | 'assistant'; excerpt: string }[];
  truncated: boolean;
};

/**
 * A deterministic digest: what was asked, and the last few places it landed.
 * The trailing turns are returned as candidates, never merged into one verdict —
 * an agent's last turn is often a question or an interruption, not a conclusion.
 */
export function sessionManifest(session: SessionText,
  options: { tailTurns?: number; recentEntries?: number; goalLimit?: number; excerptLimit?: number } = {}): Manifest {
  const { tailTurns = 2, recentEntries = 4, goalLimit = 200, excerptLimit = 400 } = options;
  let truncated = false;
  const cut = (text: string, limit: number) => {
    if (text.trim().length > limit) truncated = true;
    return excerpt(text, limit);
  };
  const firstUser = session.entries.find(e => e.t === 'user');
  const goal = firstUser ? { turn: firstUser.turn, seq: firstUser.seq, excerpt: cut(textOf(firstUser), goalLimit) } : null;
  const tail: Manifest['tail'] = [];
  for (let i = session.turns.length - 1; i >= 0 && tail.length < tailTurns; i -= 1) {
    const turn = session.turns[i];
    const last = [...turn.entries].reverse().find(e => e.t === 'assistant');
    if (!last || last.t !== 'assistant' || !last.text.trim()) continue;
    tail.unshift({ turn: turn.index, seq: last.seq, excerpt: cut(last.text, excerptLimit), partial: session.partial && i === session.turns.length - 1 });
  }
  const recent = session.entries.filter(e => textOf(e).trim()).slice(-recentEntries)
    .map(e => ({ turn: e.turn, role: roleOf(e), excerpt: cut(textOf(e), 120) }));
  return {
    counts: {
      turns: session.turns.filter(t => t.index > 0).length,
      messages: session.entries.filter(e => e.t === 'user' || e.t === 'assistant' || e.t === 'thinking' || e.t === 'notice').length,
      tool_calls: session.entries.filter(e => e.t === 'tool_call').length,
    },
    goal, tail, recent, truncated,
  };
}

export type SearchHit = { turn: number; seq: number; role: 'user' | 'assistant'; kind: string; snippet: string };

function window(text: string, at: number, length: number): string {
  const from = Math.max(0, at - 60), to = Math.min(text.length, at + length + 100);
  return (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ').trim() + (to < text.length ? '…' : '');
}

export function searchSession(session: SessionText, query: string,
  options: { limit?: number; role?: 'user' | 'assistant'; after?: number } = {}): { hits: SearchHit[]; next_cursor: number | null } {
  const needle = query.trim().toLowerCase();
  if (!needle) return { hits: [], next_cursor: null };
  const { limit = 20, role, after = 0 } = options;
  const hits: SearchHit[] = [];
  for (const entry of session.entries) {
    if (entry.seq < after) continue;
    if (role && roleOf(entry) !== role) continue;
    const text = textOf(entry);
    if (!text) continue;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    if (hits.length >= limit) return { hits, next_cursor: entry.seq };
    hits.push({ turn: entry.turn, seq: entry.seq, role: roleOf(entry), kind: entry.t,
      snippet: window(text, at, needle.length) });
  }
  return { hits, next_cursor: null };
}

export type ReadItem = { turn: number; seq: number; role: 'user' | 'assistant'; kind: string; text: string; pending?: boolean };

/** Bounded read. The cursor is the next seq the caller has not seen yet. */
export function readSession(session: SessionText,
  options: { after?: number; limit?: number; fromTurn?: number; maxChars?: number } = {}): { items: ReadItem[]; next_cursor: number | null; truncated: boolean } {
  const { after = 0, limit = 40, fromTurn, maxChars = 12000 } = options;
  const items: ReadItem[] = [];
  let used = 0, truncated = false;
  for (const entry of session.entries) {
    if (entry.seq < after) continue;
    if (fromTurn != null && entry.turn < fromTurn) continue;
    const text = textOf(entry);
    if (!text.trim()) continue;
    if (items.length >= limit || used + text.length > maxChars) {
      return { items, next_cursor: entry.seq, truncated: used + text.length > maxChars };
    }
    used += text.length;
    items.push({ turn: entry.turn, seq: entry.seq, role: roleOf(entry), kind: entry.t, text,
      ...(entry.pending ? { pending: true } : {}) });
  }
  return { items, next_cursor: null, truncated };
}
