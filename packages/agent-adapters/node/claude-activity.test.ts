import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claudeActivity } from './claude-activity.js';
import { ClaudeSession } from './claude-session.js';

test('Claude progress uses reported estimates and phases without inventing transcript content', () => {
  let state = claudeActivity({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 1423 }, null, 100)!;
  assert.equal(state.phase, 'thinking'); assert.equal(state.estimatedThinkingTokens, 1423);
  state = claudeActivity({ type: 'tool_progress', tool_name: 'Bash', elapsed_time_seconds: 20 }, state, 200)!;
  assert.equal(state.phase, 'tool'); assert.equal(state.tool, 'Bash'); assert.equal(state.startedAt, 100); assert.equal(state.updatedAt, 200);
  state = claudeActivity({ type: 'system', subtype: 'api_retry', attempt: 2 }, state, 300)!;
  assert.equal(state.phase, 'retrying'); assert.equal(state.retryAttempt, 2); assert.equal(state.tool, undefined);
  state = claudeActivity({ type: 'system', subtype: 'status', status: 'compacting' }, state, 400)!;
  assert.equal(state.phase, 'compacting'); assert.equal(state.retryAttempt, undefined);
  assert.equal(claudeActivity({ type: 'system', subtype: 'compact_boundary' }, state)?.phase, 'working');
  assert.equal(claudeActivity({ type: 'tool_progress', parent_tool_use_id: 'child', tool_name: 'Edit' }, state), null);
  assert.equal(claudeActivity({ type: 'stream_event', event: { type: 'ping' } }, state), null);
  for (const estimated_tokens of [NaN, Infinity, -1, '400', null])
    assert.equal(claudeActivity({ type: 'system', subtype: 'thinking_tokens', estimated_tokens }, state)?.estimatedThinkingTokens, undefined);
});

test('partial blocks and message usage replace the phase; a new API message clears old estimates', () => {
  const stream = (event: any, previous?: any) => claudeActivity({ type: 'stream_event', event }, previous)!;
  let state = stream({ type: 'content_block_start', content_block: { type: 'redacted_thinking' } });
  assert.equal(state.phase, 'thinking');
  state = stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'reply' } }, state);
  assert.equal(state.phase, 'responding'); assert.equal('text' in state, false);
  state = stream({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'Read' } }, state);
  state = stream({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } }, state);
  assert.equal(state.phase, 'tool-input'); assert.equal(state.tool, 'Read');
  state = stream({ type: 'message_delta', usage: { output_tokens: 24 } }, state);
  assert.equal(state.outputTokens, 24); assert.equal(state.tool, 'Read');
  state = stream({ type: 'message_start' }, { ...state, estimatedThinkingTokens: 100 });
  assert.equal(state.outputTokens, undefined); assert.equal(state.estimatedThinkingTokens, undefined);
});

test('SDK progress reaches runtime without a text row and finishes cleanly across queued turns', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-activity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output: any[] = [], events: any[] = [];
  let prompt: AsyncIterator<any>, wake: (() => void) | undefined, ended = false;
  const factory: any = (config: any) => {
    prompt = config.prompt[Symbol.asyncIterator]();
    return { initializationResult: async () => ({}), supportedModels: async () => [], supportedCommands: async () => [],
      async *[Symbol.asyncIterator]() {
        while (!ended) { if (output.length) yield output.shift(); else await new Promise<void>(resolve => { wake = resolve; }); }
      }, close() { ended = true; wake?.(); } };
  };
  const session = new ClaudeSession({ threadId: 'fixture', cwd: root, binary: '/fixture/claude', projection: path.join(root, 'history') },
    event => events.push(event), factory);
  await session.open(); t.after(() => session.close());
  const push = (event: any) => { output.push(event); wake?.(); };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    assert.fail('SDK progress did not reach runtime');
  };
  const submitting = session.submit('input', 'hello', []), input = (await prompt!.next()).value;
  assert.equal(session.state.activity?.phase, 'waiting');
  push(input); await submitting;
  await until(() => events.some(event => event.type === 'item'));
  const count = events.filter(event => event.type === 'item').length;
  push({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 2400, user_message_uuid: input.uuid });
  await until(() => session.state.activity?.estimatedThinkingTokens === 2400);
  assert.equal(events.filter(event => event.type === 'item').length, count, 'an estimate is not a fake thinking message');
  assert.equal((await session.status()).activity?.phase, 'thinking');
  push({ type: 'system', subtype: 'api_retry', attempt: 1 }); await until(() => session.state.activity?.phase === 'retrying');
  push({ type: 'result', queued_turn_count: 1 }); await until(() => session.state.activity?.phase === 'waiting');
  assert.equal(session.state.activity?.estimatedThinkingTokens, undefined);
  push({ type: 'result', queued_turn_count: 0 }); await until(() => session.state.status === 'idle');
  assert.equal(session.state.activity, null);
});
