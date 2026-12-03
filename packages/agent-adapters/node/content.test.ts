import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { claudeBlock, ClaudeContent } from './claude-content.js';
import { codexItem } from './codex-items.js';
import { itemWithText, previewContext } from './content.js';
import { projectContext } from './browser/context-model.js';

test('shared archive/live fixtures preserve content semantics and explicit unavailable resources', async () => {
  const fixtures = JSON.parse(await fs.readFile(new URL('../fixtures/content-contract.json', import.meta.url), 'utf8'));
  const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([,v]) => v != null).map(([k,v]) => [k,clean(v)])) : v;
  for (const f of fixtures) {
    const block = clean(claudeBlock(f.native));
    for (const [key, value] of Object.entries(f.expected)) assert.deepEqual(block[key], value);
  }
  assert.equal(claudeBlock({ type: 'redacted_thinking', data: 'not public' }).text, undefined);
});
test('native IDs reconcile partial/final split blocks, repeated text remains distinct', () => {
  const content = new ClaudeContent('session');
  content.message({ type: 'user', uuid: 'u', message: { content: 'hello' } });
  content.stream({ event: { type: 'message_start', message: { id: 'api' } } });
  const part = content.stream({ event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'summary' } } });
  const done = content.message({ type: 'assistant', uuid: 'native-1', message: { id: 'api', content: [{ type: 'thinking', thinking: 'summary' }] } })[0];
  assert.equal(part!.id, done.id);
  content.stream({ event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'answer' } } });
  const answer = content.message({ type: 'assistant', uuid: 'native-2', message: { id: 'api', content: [{ type: 'text', text: 'answer' }] } })[0];
  assert.equal(answer.id, 'api:1'); assert.equal(answer.turnId, 'u');
  assert.deepEqual(answer.context?.source.lines, []); assert.equal(answer.context?.source.native_id, 'native-2');
  const replay = new ClaudeContent('session');
  const records = ['native-1','native-2'].map(uuid => replay.message({ type: 'assistant', uuid, message: { id: 'api', content: [{ type: 'text', text: 'same' }] } })[0]);
  assert.notEqual(records[0].id, records[1].id);
});
test('canonical previews stay bounded through deltas and retain native content for full reads', () => {
  const item = codexItem({ id: 'tool', type: 'commandExecution', command: 'printf fixture', aggregatedOutput: 'long'.repeat(50000) }, 'turn');
  const preview = previewContext(item, item.text, item.detail!.slice(0,16000));
  assert.ok(JSON.stringify(preview).length < 17000);
  assert.equal(projectContext(preview!).detail!.length, 16000);
  const delta = itemWithText(item, 'detail', item.detail + '\nfinal');
  assert.equal(projectContext(delta.context!).detail, delta.detail);
  assert.equal(item.detail!.length, 200000);
  const image = codexItem({ id: 'img', type: 'imageView', path: '/private/fixture.png' }, 'turn');
  assert.equal(previewContext(image, '', '')?.content[0].resource?.reference, undefined);
});
