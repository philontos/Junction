import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ClaudeHistory } from './claude-history.js';
import { prepareClaudeLaunch, finishClaudeLaunch, readClaudeBinding } from './claude-binding.js';
import { claudeAdapter } from './claude.js';
import { codexItem } from './codex-items.js';
import { ClaudeSession } from './claude-session.js';

async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-claude-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
test('Claude quota reads use native usage without scanning transcripts or sending input', async t => {
  const root = await fixture(t), calls: any[] = []; let end!: () => void, fail = false;
  const native: any = { initializationResult: async () => ({}), supportedModels: async () => [], supportedCommands: async () => [],
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(options: any) {
      calls.push(options); if (fail) throw Error('usage unavailable');
      return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 30, resets_at: null } } };
    },
    async *[Symbol.asyncIterator]() { await new Promise<void>(resolve => { end = resolve; }); }, close() { end(); } };
  const session = new ClaudeSession({ threadId: 'fixture', cwd: root, binary: '/fixture/claude', projection: path.join(root, 'history') }, () => {}, (() => native) as any);
  await session.open(); t.after(() => session.close());
  await session.status(); assert.equal(calls.length, 0, 'background status never queries account quotas');
  const status = await session.status({ quota: true });
  assert.deepEqual(calls, [{ skipBehaviors: true }]);
  assert.equal(status.quota?.windows[0].usedPercent, 30); assert.equal(session.state.status, 'idle');
  fail = true;
  assert.equal((await session.status({ quota: true })).quota?.state, 'error');
  delete native.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  assert.equal((await session.status({ quota: true })).quota?.state, 'unavailable');
});
test('history pages immutable native IDs and only recovers incomplete derived tails', async t => {
  const root = await fixture(t), file = path.join(root,'projection'), store = new ClaudeHistory(file); await store.open();
  for (let i = 0; i < 80; i++) await store.put(codexItem({ id: String(i), type: 'agentMessage', text: '中文' + i }, 'turn'));
  await store.put(codexItem({ id: '79', type: 'agentMessage', text: 'final' }, 'turn'));
  const latest = await store.history(); assert.equal(latest.items.length,48); assert.equal(latest.items.at(-1)?.text,'final');
  assert.equal((await store.history(latest.cursor)).items.length,32);
  const first = await store.history(null,12), warm = await store.history(first.cursor,36);
  assert.equal(first.items.length,12); assert.equal(warm.items.length,36);
  assert.deepEqual([...warm.items,...first.items].map(i=>i.id),latest.items.map(i=>i.id));
  assert.equal(warm.cursor,latest.cursor); await assert.rejects(store.history(null,0), /页大小/);
  await store.close();
  await fs.appendFile(file, '{"partial":');
  const recovered = new ClaudeHistory(file); await recovered.open(); assert.equal(recovered.size,80); await recovered.close();
  await fs.appendFile(file, 'invalid\n');
  await assert.rejects(new ClaudeHistory(file).open(), /损坏/);
});
test('an older read-view projection is discarded instead of rendering stale rows', async t => {
  const root = await fixture(t), file = path.join(root, 'projection');
  await fs.writeFile(file, JSON.stringify({ projection: 'junction.claude-context/2',
    item: codexItem({ id: 'stale', type: 'agentMessage', text: 'Base directory for this skill: …' }, 'turn') }) + '\n');
  const store = new ClaudeHistory(file);
  assert.equal(await store.open(), true, 'a stale projection is reported for rebuild');
  assert.equal(store.size, 0, 'no migrated row may keep the old user-role rendering');
  await store.put(codexItem({ id: 'fresh', type: 'agentMessage', text: 'ok' }, 'turn'));
  assert.deepEqual((await store.history()).items.map(item => item.id), ['fresh']);
  await store.close();
  const reopened = new ClaudeHistory(file);
  assert.equal(await reopened.open(), false); assert.equal(reopened.size, 1); await reopened.close();
});
test('launch binding is exact, serialized, private and aborted attempts never stop another session', async t => {
  const root = await fixture(t);
  const runner = { kind: 'local' as const, dataDir: root, exec: async (file: string): Promise<string> => file === 'which' ? '/fixture/claude' : '2.1.335 (Claude Code)' };
  const context = { runner, session: 'owned', cwd: root, opts: { prompt: 'hello' } };
  const prepared = await prepareClaudeLaunch(context);
  const binding = await readClaudeBinding(root, 'owned', root); assert.ok(binding);
  assert.equal((await fs.stat(prepared.agentHostConfig!)).mode & 0o777, 0o600);
  await assert.rejects(prepareClaudeLaunch(context), /正在启动/);
  assert.equal((await readClaudeBinding(root,'owned'))?.threadId, binding.threadId);
  const argv = claudeAdapter.launch(prepared); assert.equal(argv[0], process.execPath); assert.ok(argv[2].startsWith('file:'));
  await finishClaudeLaunch({ ...context, opts: prepared }, false);
  assert.equal(await readClaudeBinding(root, 'owned'),null);
  runner.exec = async (file: string) => file === 'which' ? '/fixture/claude' : '2.0.0';
  assert.deepEqual(await prepareClaudeLaunch(context),{});
  assert.equal(await readClaudeBinding(root,'different'),null);
});
test('native permissions remain authoritative; questions/forms validate and callbacks survive UI disconnect', async t => {
  const root = await fixture(t); let options: any, end!: () => void;
  const factory: any = (config: any) => {
    options = config.options;
    return { initializationResult: async () => ({}), supportedModels: async () => [], supportedCommands: async () => [],
      async *[Symbol.asyncIterator]() { await new Promise<void>(resolve => { end = resolve; }); }, close() { end(); } };
  };
  const session = new ClaudeSession({ threadId:'fixture',cwd:root,binary:'/fixture/claude',projection:path.join(root,'history') }, () => {}, factory);
  await session.open(); t.after(() => session.close());
  for (const key of ['permissionMode','allowedTools','allowDangerouslySkipPermissions','sandbox']) assert.equal(options[key],undefined);
  assert.deepEqual(options.settingSources,['user','project','local']);
  const controller = new AbortController(), input = { command: 'fixture' };
  const approval = options.canUseTool('Bash', input, { requestId:'approval', signal:controller.signal });
  await assert.rejects(session.answer('approval',{choice:'acceptForSession'}));
  await session.answer('approval',{choice:'accept'});
  assert.deepEqual(await approval,{behavior:'allow',updatedInput:input});
  // "始终允许" is offered next to a one-off allow and stays inside this session.
  const edits = options.canUseTool('Edit', { file_path: 'fixture' }, { requestId:'always', signal:new AbortController().signal });
  assert.deepEqual(session.interactions.get('always')?.choices?.map((choice: any) => choice.id), ['accept','always','decline']);
  await session.answer('always',{choice:'always'});
  assert.deepEqual(await edits,{behavior:'allow',updatedInput:{file_path:'fixture'},
    updatedPermissions:[{type:'addRules',behavior:'allow',destination:'session',rules:[{toolName:'Edit'}]}]});
  const stillAsk = options.canUseTool('Bash', { command: 'fixture' }, { requestId:'once', signal:new AbortController().signal });
  await session.answer('once',{choice:'accept'});
  assert.equal((await stillAsk).updatedPermissions, undefined, '允许一次 must not add a session rule');
  const denied = options.canUseTool('Write', {}, { requestId:'abort', signal:controller.signal }); controller.abort();
  assert.equal((await denied).behavior,'deny'); assert.equal(session.interactions.size,0);
  const question = options.canUseTool('AskUserQuestion', { questions:[{question:'Why?',options:[]}] }, { requestId:'question',signal:new AbortController().signal });
  await assert.rejects(session.answer('question',{answers:{}})); await session.answer('question',{answers:{'0':'Fixture reason'}});
  assert.equal((await question).updatedInput.answers['Why?'],'Fixture reason');
  const form = options.onElicitation({ elicitationId:'form',requestedSchema:{type:'object',properties:{count:{type:'integer'}},required:['count']} },{signal:new AbortController().signal});
  await assert.rejects(session.answer('form',{choice:'accept',content:{count:'wrong'}}));
  await session.answer('form',{choice:'decline'}); assert.equal((await form).action,'decline');
});
test('a Claude input echoed after the acknowledgement deadline retains its exact client ID in history', async t => {
  const root = await fixture(t);
  let prompt: AsyncIterator<any>, wake: (() => void) | undefined, ended = false;
  const output: any[] = [];
  let received!: (item: any) => void;
  const itemReceived = new Promise<any>(resolve => { received = resolve; });
  const factory: any = (config: any) => {
    prompt = config.prompt[Symbol.asyncIterator]();
    return { initializationResult: async () => ({}), supportedModels: async () => [], supportedCommands: async () => [],
      async *[Symbol.asyncIterator]() {
        while (!ended) { if (output.length) yield output.shift(); else await new Promise<void>(resolve => { wake = resolve; }); }
      }, close() { ended = true; wake?.(); } };
  };
  const session = new ClaudeSession({ threadId: 'fixture', cwd: root, binary: '/fixture/claude', projection: path.join(root, 'history') },
    event => { if (event.type === 'item') received(event.item); }, factory);
  await session.open(); t.after(() => session.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const submitting = session.submit('browser-input', 'queued input', []);
  const uncertain = assert.rejects(submitting, /尚未确认/);
  const input = (await prompt!.next()).value;
  t.mock.timers.tick(25001); await uncertain;
  output.push(input); wake?.();
  const item = await itemReceived;
  assert.equal(item.clientId, 'browser-input'); assert.equal(item.kind, 'user');
  assert.equal((await session.history()).items.find(row => row.id === item.id)?.clientId, 'browser-input');
});
test('late Claude reply acknowledgements settle only their exact inputs without inventing user history', async t => {
  const root = await fixture(t), events: any[] = [], output: any[] = [];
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
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs: any[] = [];
  for (const id of ['first', 'second', 'unconfirmed']) {
    const uncertain = assert.rejects(session.submit(id, 'same text', []), /尚未确认/);
    inputs.push((await prompt!.next()).value);
    t.mock.timers.tick(25001); await uncertain;
  }
  const deliver = async (frame: any) => {
    output.push({ session_id: 'fixture', ...frame }); wake?.();
    await new Promise(resolve => setImmediate(resolve));
  };
  await deliver({ type: 'result', subtype: 'success', user_message_uuid: 'unrelated', is_error: false });
  await deliver({ type: 'result', subtype: 'error_during_execution', user_message_uuid: inputs[2].uuid, is_error: true });
  assert.deepEqual(events.filter(e => e.type === 'input-ack'), []);
  await deliver({ type: 'stream_event', user_message_uuid: inputs[0].uuid,
    event: { type: 'message_start', message: { id: 'reply-api', usage: {} } } });
  assert.deepEqual(events.filter(e => e.type === 'input-ack'), [{ type: 'input-ack', id: 'first' }]);
  // Batches can name several consumed inputs. Repeated evidence is idempotent.
  await deliver({ type: 'result', subtype: 'success', user_message_uuid: inputs[1].uuid,
    user_message_uuids: [inputs[0].uuid, inputs[1].uuid], is_error: false });
  assert.deepEqual(events.filter(e => e.type === 'input-ack').map(e => e.id), ['first', 'second']);
  assert.deepEqual(session.acknowledgedInputs, ['first', 'second']);
  assert.deepEqual((await session.history()).items, [], 'delivery evidence is not a synthetic native message');
});
