import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excerpt, projectSession, readSession, searchSession, sessionManifest } from './read.js';
import type { Entry } from './types.js';

const parse = (record: any): Entry[] => {
  if (record.role === 'user' || record.role === 'assistant') return [{ t: record.role, text: record.text ?? '' }];
  if (record.role === 'thinking') return [{ t: 'thinking', text: record.text ?? '' }];
  if (record.tool) return [{ t: 'tool_call', id: record.tool, name: record.name ?? 'tool', arg: record.arg ?? '', detail: '' }];
  if (record.result) return [{ t: 'tool_result', id: record.result, ok: record.ok !== false, output: record.output ?? '' }];
  return [];
};
const line = (value: any) => JSON.stringify(value);
const join = (values: any[], trailingNewline = true) => values.map(line).join('\n') + (trailingNewline ? '\n' : '');

test('a trailing fragment that is not complete JSON is dropped and marked partial', () => {
  const raw = join([{ role: 'user', text: 'hello' }], false) + '\n{"role":"assist';
  const session = projectSession(raw, parse);
  assert.equal(session.partial, true);
  assert.deepEqual(session.entries.map(e => e.t), ['user']);
});

test('a trailing complete record without a newline is kept', () => {
  const raw = join([{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }], false);
  const session = projectSession(raw, parse);
  assert.equal(session.partial, false);
  assert.deepEqual(session.entries.map(e => e.t), ['user', 'assistant']);
});

test('an unparsable line in the middle is skipped without failing the read', () => {
  const raw = join([{ role: 'user', text: 'a' }]) + 'not json\n' + join([{ role: 'assistant', text: 'b' }]);
  const session = projectSession(raw, parse);
  assert.deepEqual(session.entries.map(e => e.t), ['user', 'assistant']);
  assert.equal(session.partial, false);
});

test('turns open at each user entry and lead-in entries belong to turn 0', () => {
  const session = projectSession(join([
    { role: 'assistant', text: 'ready' },
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'answer one' },
    { role: 'user', text: 'second' },
    { role: 'assistant', text: 'answer two' },
  ]), parse);
  assert.deepEqual(session.turns.map(t => t.index), [0, 1, 2]);
  assert.equal(session.turns[1].entries.length, 2);
});

test('an unpaired tool call is marked pending', () => {
  const session = projectSession(join([
    { role: 'user', text: 'go' },
    { tool: 'c1', name: 'exec' },
    { tool: 'c2', name: 'read' },
    { result: 'c2', output: 'ok' },
  ]), parse);
  assert.equal(session.entries.find(e => e.t === 'tool_call' && e.id === 'c1')!.pending, true);
  assert.equal(session.entries.find(e => e.t === 'tool_call' && e.id === 'c2')!.pending, undefined);
});

test('manifest reports goal from the first user entry and counts real turns', () => {
  const session = projectSession(join([
    { role: 'assistant', text: 'ready' },
    { role: 'user', text: '调研一下多 Agent 面板' },
    { role: 'assistant', text: '好的' },
    { tool: 'c1', name: 'exec' },
    { result: 'c1', output: 'done' },
  ]), parse);
  const manifest = sessionManifest(session);
  assert.equal(manifest.goal!.excerpt, '调研一下多 Agent 面板');
  assert.equal(manifest.counts.turns, 1);
  assert.equal(manifest.counts.tool_calls, 1);
});

test('manifest returns trailing turns as separate candidates instead of one verdict', () => {
  const session = projectSession(join([
    { role: 'user', text: 'q1' }, { role: 'assistant', text: '第一轮结论' },
    { role: 'user', text: 'q2' }, { role: 'assistant', text: '第二轮结论' },
    { role: 'user', text: 'q3' }, { role: 'assistant', text: '要我现在开始改吗' },
  ]), parse);
  const manifest = sessionManifest(session);
  assert.deepEqual(manifest.tail.map(t => t.excerpt), ['第二轮结论', '要我现在开始改吗']);
  assert.deepEqual(manifest.tail.map(t => t.turn), [2, 3]);
});

test('manifest skips turns that never produced assistant text', () => {
  const session = projectSession(join([
    { role: 'user', text: 'q1' }, { role: 'assistant', text: '结论一' },
    { role: 'user', text: 'q2' }, { tool: 'c1', name: 'exec' },
  ]), parse);
  const manifest = sessionManifest(session);
  assert.deepEqual(manifest.tail.map(t => t.excerpt), ['结论一']);
});

test('excerpt cuts at a paragraph boundary before a sentence or character', () => {
  const text = 'x'.repeat(30) + '\n\n' + 'y'.repeat(50);
  assert.equal(excerpt(text, 40), 'x'.repeat(30) + '…');
});

test('excerpt falls back to a sentence boundary', () => {
  const text = 'y'.repeat(25) + '。' + 'z'.repeat(50);
  assert.equal(excerpt(text, 40), 'y'.repeat(25) + '。…');
});

test('excerpt hard-cuts only when no boundary exists, and still marks the cut', () => {
  assert.equal(excerpt('a'.repeat(100), 10), 'a'.repeat(10) + '…');
  assert.equal(excerpt('short', 10), 'short');
});

test('search is literal, filterable by role, and resumable by cursor', () => {
  const session = projectSession(join([
    { role: 'user', text: '权限模型怎么定' },
    { role: 'assistant', text: '权限模型先不做' },
    { role: 'user', text: '那权限以后再说' },
  ]), parse);
  const first = searchSession(session, '权限', { limit: 2 });
  assert.equal(first.hits.length, 2);
  assert.deepEqual(first.hits.map(h => h.role), ['user', 'assistant']);
  assert.notEqual(first.next_cursor, null);
  const second = searchSession(session, '权限', { limit: 2, after: first.next_cursor! });
  assert.deepEqual(second.hits.map(h => h.role), ['user']);
  assert.equal(second.next_cursor, null);
  assert.deepEqual(searchSession(session, '权限', { role: 'assistant' }).hits.map(h => h.role), ['assistant']);
});

test('read stops at the character budget and hands back the next seq', () => {
  const session = projectSession(join([
    { role: 'user', text: 'aaa' }, { role: 'assistant', text: 'bbb' }, { role: 'assistant', text: 'ccc' },
  ]), parse);
  const page = readSession(session, { maxChars: 5 });
  assert.equal(page.items.length, 1);
  assert.equal(page.truncated, true);
  assert.equal(page.next_cursor, 1);
  const rest = readSession(session, { after: page.next_cursor!, maxChars: 5 });
  assert.deepEqual(rest.items.map(i => i.text), ['bbb', 'ccc'].slice(0, rest.items.length));
});

test('read can start at a turn boundary', () => {
  const session = projectSession(join([
    { role: 'user', text: 'q1' }, { role: 'assistant', text: 'a1' },
    { role: 'user', text: 'q2' }, { role: 'assistant', text: 'a2' },
  ]), parse);
  const page = readSession(session, { fromTurn: 2 });
  assert.deepEqual(page.items.map(i => i.text), ['q2', 'a2']);
});
