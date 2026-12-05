import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeContent } from './claude-content.js';

const meta = (content: any, extra: Record<string, unknown> = {}) => ({
  type: 'user', uuid: 'meta-' + Math.random().toString(16).slice(2), message: { role: 'user', content }, ...extra,
});

test('harness-injected records never project as the user\'s own message', () => {
  // Native JSONL and resumed history use isMeta; the live SDK stream/replay
  // converts the same records to isSynthetic and drops isMeta.
  for (const record of [
    meta('Base directory for this skill: /plugin/skill\n\n# Systematic Debugging', { isMeta: true }),
    meta([{ type: 'text', text: '(Re-invocation of /superpowers:systematic-debugging …)' }], { isMeta: true }),
    meta('(Re-invocation of /superpowers:systematic-debugging …)', { isSynthetic: true }),
    meta([{ type: 'text', text: '[Image: source: /private/tmp/claude/fixture.png]' }], { isSynthetic: true }),
  ]) {
    assert.deepEqual(new ClaudeContent('session').message(record), [], JSON.stringify(record));
  }
});

test('a skipped injection neither opens a turn nor steals the next one', () => {
  const content = new ClaudeContent('session');
  const [prompt] = content.message({ type: 'user', uuid: 'u1', message: { role: 'user', content: '先排查这个渲染错位。' } });
  assert.equal(prompt.turnId, 'u1');
  content.message(meta('Base directory for this skill: …', { isSynthetic: true }));
  const [reply] = content.message({ type: 'assistant', uuid: 'a1',
    message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: '好。' }] } });
  assert.equal(reply.turnId, 'u1', 'the assistant still belongs to the typed prompt');
});

test('tool results and typed prompts still project', () => {
  const content = new ClaudeContent('session');
  const [result] = content.message({ type: 'user', uuid: 't1', isSynthetic: true,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Launching skill: …' }] } });
  assert.equal(result.kind, 'tool');
  assert.match(result.detail || '', /Launching skill/);
  const [typed] = content.message({ type: 'user', uuid: 'u2', message: { role: 'user', content: '继续' } });
  assert.equal(typed.kind, 'user');
  assert.equal(typed.turnId, 'u2');
});
