import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeContent } from './claude-content.js';
import { parseClaudeLine } from './claude.js';
import { projectContext, legacyContext } from './browser/context-model.js';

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

const notificationText = '<task-notification>\n<task-id>background-fixture</task-id>\n<tool-use-id>toolu_fixture</tool-use-id>\n<output-file>/tmp/fixture.output</output-file>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>';

test('background notifications retain their evidence without becoming user turns in live, replay and legacy views', () => {
  for (const extra of [{}, { isMeta: true }, { isSynthetic: true }, { origin: { kind: 'task-notification' } }]) {
    for (const body of [notificationText, [{ type: 'text', text: notificationText }]]) {
      const content = new ClaudeContent('session');
      content.message({ type: 'user', uuid: 'prompt', message: { role: 'user', content: 'Run the checks' } });
      const record = { type: 'user', uuid: 'notification', ...extra, message: { role: 'user', content: body } };
      const original = JSON.stringify(record);
      const [notice] = content.message(record);
      assert.equal(notice.kind, 'notice'); assert.equal(notice.title, '后台任务通知');
      assert.equal(notice.text, notificationText); assert.equal(notice.turnId, 'prompt');
      assert.equal(notice.context?.role, 'system'); assert.equal(notice.context?.is_meta, true);
      assert.equal(notice.context?.source.native_role, 'user'); assert.equal(notice.context?.source.native_id, 'notification');
      assert.equal(JSON.stringify(record), original);
      const [next] = content.message({ type: 'assistant', uuid: 'answer', message: { id: 'api', content: 'Checks finished' } });
      assert.equal(next.turnId, 'prompt', 'notifications cannot open a new user turn');
      const legacy = projectContext(legacyContext(parseClaudeLine(record)[0]));
      assert.equal(legacy.kind, 'notice'); assert.equal(legacy.text, notificationText);
    }
  }
});

test('old-host Context messages are corrected for display without rewriting the source', () => {
  const message = { id: 'old', turn_id: 'old', role: 'user' as const,
    content: [{ kind: 'text' as const, text: notificationText }], source: { record_type: 'claude.user', lines: [], native_id: 'old' } };
  const original = JSON.stringify(message), row = projectContext(message);
  assert.equal(row.kind, 'notice'); assert.equal(row.text, notificationText);
  assert.equal(row.context?.source.native_id, 'old'); assert.equal(JSON.stringify(message), original);
  assert.equal(projectContext({ ...message, source: { ...message.source, record_type: 'codex.user' } }).kind, 'user');
});

test('quoted notification markup and ordinary tool results keep their own roles', () => {
  for (const text of ['Explain this: ' + notificationText, '```xml\n' + notificationText + '\n```', '<task-notification>unfinished']) {
    const [row] = new ClaudeContent('session').message({ type: 'user', uuid: 'typed', message: { role: 'user', content: text } });
    assert.equal(row.kind, 'user'); assert.equal(row.text, text);
  }
  const [result] = new ClaudeContent('session').message({ type: 'user', uuid: 'result', origin: { kind: 'task-notification' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: notificationText }] } });
  assert.equal(result.kind, 'tool'); assert.equal(result.context?.role, 'tool');
  const [origin] = new ClaudeContent('session').message({ type: 'user', uuid: 'origin', origin: { kind: 'task-notification' },
    message: { role: 'user', content: 'A background event arrived' } });
  assert.equal(origin.kind, 'notice'); assert.equal(origin.text, 'A background event arrived');
});
