import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityDescription, activityFingerprint } from './agent-activity.js';

test('old hosts use only the current live turn, including reasoning without visible text', () => {
  const runtime = { status: 'active', turnId: 'new' }, rows = [{ id: 'a', turnId: 'old', kind: 'thinking', status: 'inProgress', text: '' }];
  assert.equal(activityDescription({ runtime, rows }).phase, 'waiting');
  rows.push({ id: 'b', turnId: 'new', kind: 'thinking', status: 'inProgress', text: '' });
  assert.equal(activityDescription({ runtime, rows }).phase, 'thinking');
  assert.equal(activityDescription({ runtime, rows }).detail, '', 'never estimate tokens from time');
  assert.equal(activityDescription({ runtime: { status: 'idle' }, rows }), null, 'stale empty thinking cannot resurrect an ended turn');
  assert.equal(activityDescription({ runtime: { status: 'active', turnId: null }, rows }).phase, 'waiting');
});

test('connection, approval and upstream retry are distinct from thinking and billing', () => {
  const runtime = { status: 'active', activity: { phase: 'thinking', estimatedThinkingTokens: 1234 } };
  assert.match(activityDescription({ runtime }).detail, /思考约 1,234 tokens/);
  assert.equal(activityDescription({ runtime, connected: false }).phase, 'reconnecting');
  assert.equal(activityDescription({ runtime, slow: true }).phase, 'checking');
  assert.equal(activityDescription({ runtime, waitingForInput: true }).phase, 'approval');
  assert.equal(activityDescription({ runtime: null }), null);
  assert.equal(activityDescription({ runtime: { status: 'systemError' }, connected: false }), null, 'an exited Agent must not masquerade as a reconnecting transport');
  const key = activityFingerprint(runtime, []);
  assert.equal(activityFingerprint({ ...runtime }, []), key, 'successful status reads do not invent model progress');
  assert.notEqual(activityFingerprint({ ...runtime, activity: { ...runtime.activity, updatedAt: 20 } }, []), key);
});
