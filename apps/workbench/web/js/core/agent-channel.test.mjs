import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentChannel } from "./agent-channel.js";

const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  let next = 0; const writes = [], receipts = [];
  const channel = createAgentChannel({ uuid: () => "id" + ++next, receipt: r => receipts.push({ ...r }) });
  channel.open(raw => writes.push(JSON.parse(raw))); t.after(() => channel.close());
  const ready = () => channel.receive({ type: "ready", state: { threadId: "one", status: "idle" }, models: [], commands: [], interactions: [] });
  const reply = result => channel.receive({ type: "response", id: writes.filter(w => w.type === "request").at(-1).id, result });
  return { channel, writes, receipts, ready, reply };
}
const item = (id, text = id) => ({ id, text, turnId: "turn", kind: "assistant" });
test('discarding failed messages is local, cancels queued retry and retains native evidence', async t => {
  for (const operation of ['submit', 'side']) {
    const f = fixture(t); f.ready(); f.reply({ items: [item('existing')], cursor: null }); await turn();
    f.channel.close();
    const id = f.channel.command(operation, { text: 'unsent', images: [] });
    await f.channel.retrySubmit(id);
    assert.equal(f.channel.commands.get(id).retryOnConnect, true);
    const before = f.writes.length;
    assert.equal(f.channel.removeFailedMessage(id), true);
    assert.equal(f.channel.removeFailedMessage(id), false);
    assert.deepEqual(f.channel.state.rows.map(r => r.id), ['existing']);
    assert.equal(f.writes.length, before);
    f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready();
    f.reply({ items: [item('existing')], cursor: null }); await turn();
    assert.equal(f.writes.filter(w => w.type === 'command').length, 0);
    f.channel.receive({ type: 'receipt', id, state: 'failed' });
    assert.equal(f.channel.state.rows.length, 1);
    f.channel.receive({ type: 'item', item: { ...item('native', 'unsent'), kind: 'user', clientId: id } });
    assert.deepEqual(f.channel.state.rows.map(r => r.id), ['existing', 'native']);
  }
});
test('only confirmed failed message rows can be discarded; retry owns the row until settled', async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const id = f.channel.command('submit', { text: 'hello', images: [] });
  assert.equal(f.channel.removeFailedMessage(id), false);
  f.channel.receive({ type: 'receipt', id, state: 'unknown' });
  assert.equal(f.channel.removeFailedMessage(id), false);
  const retry = f.channel.retrySubmit(id);
  f.channel.receive({ type: 'receipt', id, state: 'failed' });
  assert.equal(f.channel.removeFailedMessage(id), false, 'cannot race the pending history check');
  f.reply({ items: [], cursor: null }); await retry;
  assert.equal(f.channel.removeFailedMessage(id), false, 'retry replaced the row command ID');
  const latest = f.writes.filter(w => w.type === 'command').at(-1).id;
  f.channel.receive({ type: 'receipt', id: latest, state: 'delivered' });
  assert.equal(f.channel.removeFailedMessage(latest), false);
  assert.equal(f.channel.state.rows.length, 1);
  const other = f.channel.command('interrupt', {});
  f.channel.receive({ type: 'receipt', id: other, state: 'failed' });
  assert.equal(f.channel.removeFailedMessage(other), false);
});
test("initial history cannot overwrite a newer streaming item; echo matches client id only", async t => {
  const f = fixture(t); f.ready(); f.channel.receive({ type: "item", item: item("last", "new live text") });
  f.reply({ items: [item("first"), item("last", "stale")], cursor: null }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.text), ["first", "new live text"]);
  const id = f.channel.command("submit", { text: "hello", images: [] });
  f.channel.receive({ type: "item", item: { ...item("echo", "hello"), kind: "user", clientId: id } });
  assert.equal(f.channel.state.rows.filter(r => r.text === "hello").length, 1);
});
test("reconnect asks for receipts instead of repeating a write and bridges missing history pages", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item("old")], cursor: "older" }); await turn();
  const id = f.channel.command("compact", {}); f.channel.close(); f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready();
  assert.equal(f.writes.filter(w => w.type === "command").length, 1);
  assert.deepEqual(f.writes.find(w => w.type === "status").ids, [id]);
  f.reply({ items: [item("newest")], cursor: "gap" }); await turn();
  assert.equal(f.writes.at(-1).args.cursor, "gap");
  f.reply({ items: [item("old"), item("middle")], cursor: "older" }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ["old", "middle", "newest"]);
  f.channel.receive({ type: "receipt", id, state: "delivered" }); assert.equal(f.channel.commands.get(id).state, "delivered");
});
test("older pagination and canonical item completion retain order and content", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item("b")], cursor: "a" }); await turn();
  const loading = f.channel.history(true); f.reply({ items: [item("a")], cursor: null }); await loading;
  f.channel.receive({ type: "delta", id: "c", turnId: "turn", field: "text", kind: "assistant", text: "piece", length: 5 });
  f.channel.receive({ type: "item", item: item("c", "complete") });
  assert.deepEqual(f.channel.state.rows.map(r => r.text), ["a", "b", "complete"]);
});
test("a different thread clears stale history and interactions", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item("private")], cursor: null }); await turn();
  f.channel.receive({ type: "interaction", interaction: { id: "old" } });
  f.channel.receive({ type: "ready", state: { threadId: "other" }, models: [], commands: [], interactions: [] });
  assert.equal(f.channel.state.rows.length, 0); assert.equal(f.channel.interactions.size, 0);
  f.reply({ items: [], cursor: null }); await turn();
});
test('view eviction keeps local messages until their own native echo and never replays them', async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('existing')], cursor: null }); await turn();
  const ids = ['pending', 'delivered', 'failed'].map(text => f.channel.command('submit', { text, images: ['paste-fixture.png'] }));
  f.channel.receive({ type: 'receipt', id: ids[1], state: 'delivered' });
  f.channel.receive({ type: 'receipt', id: ids[2], state: 'failed', error: 'not sent' });
  const localInputs = f.channel.localInputs(); f.channel.close();
  assert.equal(localInputs.entries.length, 3);
  assert.ok(localInputs.entries.every(entry => entry.row.local), 'native history is not retained with local sends');
  const writes = [], recovered = createAgentChannel({ localInputs });
  t.after(() => recovered.close()); recovered.open(raw => writes.push(JSON.parse(raw)));
  recovered.receive({ type: 'ready', state: { threadId: 'one', status: 'idle' }, models: [], commands: [] });
  assert.deepEqual(recovered.state.rows.map(row => row.text), ['pending', 'delivered', 'failed']);
  assert.deepEqual(ids.map(id => recovered.commands.get(id).state), ['unknown', 'delivered', 'failed']);
  assert.ok(!writes.some(frame => frame.type === 'command'));
  const history = writes.find(frame => frame.type === 'request' && frame.operation === 'history');
  recovered.receive({ type: 'response', id: history.id, result: { items: [item('existing')], cursor: null } }); await turn();
  assert.equal(recovered.state.rows.filter(row => row.local).length, 3, 'a receipt alone never removes the local text');
  recovered.receive({ type: 'item', item: { ...item('native', 'delivered'), kind: 'user', clientId: ids[1] } });
  assert.equal(recovered.state.rows.filter(row => row.text === 'delivered').length, 1);
  assert.equal(recovered.localInputs().entries.length, 2);
  recovered.receive({ type: 'ready', state: { threadId: 'replacement' }, models: [], commands: [] });
  assert.equal(recovered.state.rows.length, 0); assert.equal(recovered.commands.size, 0, 'receipt and retry state cannot cross native sessions');
});
test("first paint can precede bounded background history and slow models without losing live updates", async t => {
  const f = fixture(t);
  f.channel.receive({ type: "ready", state: { threadId: "one" }, models: [], modelsLoading: true, commands: [] });
  assert.equal(f.writes.at(-1).args.limit, 12);
  f.reply({ items: [item("recent")], cursor: "older" }); await turn();
  assert.equal(f.channel.state.loaded, true); assert.equal(f.channel.state.modelsLoading, true);
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ["recent"]);
  const warming = f.channel.prefetch();
  assert.deepEqual(f.writes.at(-1).args, { cursor: "older", limit: 36 });
  assert.equal(f.channel.state.backgroundLoading, true);
  f.channel.receive({ type: "item", item: item("live") });
  f.reply({ items: [item("earlier")], cursor: "ancient" }); await warming;
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ["earlier", "recent", "live"]);
  const count = f.writes.length; await f.channel.prefetch(); assert.equal(f.writes.length, count, 'background never drains the entire transcript');
  f.channel.receive({ type: "selection", selection: null, models: [{ id: "a" }], modelsLoading: false });
  assert.equal(f.channel.state.modelsLoading, false); assert.equal(f.channel.state.models[0].id, "a");
});
test("failed warm reads stay quiet and retry from the same cursor on demand", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item("recent")], cursor: "older" }); await turn();
  const warming = f.channel.prefetch();
  f.channel.receive({ type: "response", id: f.writes.at(-1).id, error: "temporary" }); await warming;
  assert.equal(f.channel.state.error, ""); assert.equal(f.channel.state.cursor, "older");
  const read = f.channel.history(true); assert.equal(f.writes.at(-1).args.cursor, "older");
  f.reply({ items: [item("earlier")], cursor: null }); await read;
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ["earlier", "recent"]);
});
test("a legacy larger first page is retained intact and does not trigger extra warming", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: Array.from({ length: 48 }, (_, i) => item(String(i))), cursor: "older" }); await turn();
  const count = f.writes.length; await f.channel.prefetch();
  assert.equal(f.channel.state.rows.length, 48); assert.equal(f.writes.length, count);
});
test("failed native answers keep their receipt without offering the unrelated history retry", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const id = f.channel.command("answer", { id: "permission", answer: { choice: "accept", content: {} } });
  f.channel.receive({ type: "receipt", id, state: "failed", error: "回答未发送，请重试。" });
  assert.equal(f.channel.commands.get(id).state, "failed");
  assert.equal(f.channel.commands.get(id).error, "回答未发送，请重试。");
  assert.equal(f.channel.state.error, "");
  const other = f.channel.command("compact", {});
  f.channel.receive({ type: "receipt", id: other, state: "failed", error: "压缩失败" });
  assert.equal(f.channel.state.error, "压缩失败", "other command errors still reach the general notice");
});
test("late native inputs settle consecutive unknown sends by ID without replay or false confirmation", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const ids = ['first', 'second', 'third'].map(text => f.channel.command('submit', { text, images: [] }));
  for (const id of ids) f.channel.receive({ type: 'receipt', id, state: 'unknown', error: 'ack timed out: ' + id });
  f.channel.receive({ type: 'item', item: { ...item('unrelated', 'third'), kind: 'user' } });
  f.channel.receive({ type: 'item', item: { ...item('assistant'), clientId: ids[2] } });
  assert.ok(ids.every(id => f.channel.commands.get(id).state === 'unknown'), 'neither equal text nor assistant output proves input delivery');
  for (const [i, id] of ids.entries()) f.channel.receive({ type: 'item', item: { ...item('native-' + i), kind: 'user', clientId: id } });
  assert.ok(ids.every(id => f.channel.commands.get(id).state === 'delivered'));
  assert.equal(f.channel.state.error, '');
  assert.equal(f.channel.state.rows.filter(row => row.local).length, 0);
  for (const state of ['pending', 'unknown', 'failed']) f.channel.receive({ type: 'receipt', id: ids[2], state, error: 'stale response' });
  assert.equal(f.channel.commands.get(ids[2]).state, 'delivered');
  assert.equal(f.channel.state.error, '');
  assert.equal(f.writes.filter(write => write.type === 'command').length, 3);
});
test("consecutive inputs stay ordered while native echoes and streaming output arrive one at a time", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('previous')], cursor: null }); await turn();
  const ids = ['A', 'B', 'C'].map(text => f.channel.command('submit', { text, images: [] }));
  const locals = f.channel.state.rows.slice(1), order = () => f.channel.state.rows.map(row => row.id);
  const echo = index => f.channel.receive({ type: 'item', item: { ...item('native-' + index, ['A', 'B', 'C'][index]), kind: 'user', clientId: ids[index] } });
  echo(0);
  assert.deepEqual(order(), ['previous', 'native-0', locals[1].id, locals[2].id]);
  f.channel.receive({ type: 'delta', id: 'reply-A', turnId: 'turn', kind: 'assistant', field: 'text', text: 'responding to A', length: 15 });
  assert.deepEqual(order(), ['previous', 'native-0', 'reply-A', locals[1].id, locals[2].id]);
  assert.equal(f.channel.state.rows.at(-1), locals[2], 'pending rows keep their identity and feedback animation');
  echo(1);
  assert.deepEqual(order(), ['previous', 'native-0', 'reply-A', 'native-1', locals[2].id]);
  f.channel.receive({ type: 'item', item: { ...item('tool-B'), kind: 'tool' } });
  echo(2); echo(0);
  assert.deepEqual(order(), ['previous', 'native-0', 'reply-A', 'native-1', 'tool-B', 'native-2'], 'native output stays in provider order, including repeated canonical updates');
  assert.equal(f.writes.filter(write => write.type === 'command').length, 3);
});
test("a delivered side conversation marker does not hold later main conversation output ahead of it", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('previous')], cursor: null }); await turn();
  const id = f.channel.command('side', { text: 'side question', images: [] });
  f.channel.receive({ type: 'receipt', id, state: 'delivered', result: { sideId: 'side-thread' } });
  f.channel.receive({ type: 'item', item: item('main-output') });
  const next = f.channel.command('submit', { text: 'main input', images: [] });
  f.channel.receive({ type: 'item', item: { ...item('native-main', 'main input'), kind: 'user', clientId: next } });
  assert.deepEqual(f.channel.state.rows.map(row => row.id), ['previous', 'local:' + id, 'main-output', 'native-main']);
});
test("partial reconnect history and live echoes retain native order ahead of remaining local inputs", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('previous')], cursor: null }); await turn();
  const ids = [0, 1, 2].map(() => f.channel.command('submit', { text: 'same input', images: [] }));
  const native = index => ({ ...item('native-' + index, 'same input'), kind: 'user', clientId: ids[index] });
  const order = () => f.channel.state.rows.map(row => row.id);
  f.channel.close(); f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready();
  f.reply({ items: [item('previous'), native(0), item('tool-A')], cursor: null }); await turn();
  assert.deepEqual(order(), ['previous', 'native-0', 'tool-A', 'local:' + ids[1], 'local:' + ids[2]]);
  f.channel.receive({ type: 'item', item: native(1) });
  assert.deepEqual(order(), ['previous', 'native-0', 'tool-A', 'native-1', 'local:' + ids[2]]);
  const refresh = f.channel.history(false, { background: true });
  f.channel.receive({ type: 'item', item: item('live-B') });
  f.reply({ items: [native(0), item('tool-A'), native(1)], cursor: null }); await refresh;
  assert.deepEqual(order(), ['previous', 'native-0', 'tool-A', 'native-1', 'live-B', 'local:' + ids[2]]);
  f.channel.receive({ type: 'item', item: native(2) });
  assert.deepEqual(order(), ['previous', 'native-0', 'tool-A', 'native-1', 'live-B', 'native-2']);
  assert.equal(f.writes.filter(write => write.type === 'command').length, 3, 'reconnect and reconciliation do not replay any input');
});
test("reconnect history can confirm a delayed input after the old host lost its receipt", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const id = f.channel.command('submit', { text: 'delayed', images: [] });
  f.channel.close(); f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready();
  f.channel.receive({ type: 'receipt', id, state: 'unknown', error: 'old receipt unavailable' });
  f.reply({ items: [{ ...item('native'), kind: 'user', clientId: id }], cursor: null }); await turn();
  assert.equal(f.channel.commands.get(id).state, 'delivered');
  assert.equal(f.channel.state.error, '');
  assert.equal(f.writes.filter(write => write.type === 'command').length, 1);
});

for (const operation of ['submit', 'side']) test(`${operation}: failed message retry keeps one bubble and the original attachments`, async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const args = { text: 'original request', images: ['paste-fixture.png'] }, id = f.channel.command(operation, args);
  const row = f.channel.state.rows[0];
  f.channel.receive({ type: 'receipt', id, state: 'failed', error: 'not sent' });
  assert.equal(f.channel.state.error, '', 'send errors belong to their message');
  await Promise.all([f.channel.retrySubmit(id), f.channel.retrySubmit(id)]);
  const sent = f.writes.filter(w => w.type === 'command');
  assert.equal(sent.length, 2); assert.notEqual(sent[1].id, id); assert.deepEqual(sent[1].args, args);
  assert.equal(sent[1].operation, operation);
  assert.deepEqual(f.channel.state.rows, [row]); assert.equal(row.commandId, sent[1].id);
  f.channel.receive({ type: 'item', item: { ...item('retry-echo', args.text), kind: 'user', clientId: sent[1].id } });
  assert.equal(f.channel.state.rows.length, 1); assert.equal(f.channel.state.rows[0].id, 'retry-echo');
});

test("retry of an unknown message checks receipts and history without repeating execution", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  const id = f.channel.command('submit', { text: 'unknown input', images: [] });
  f.channel.receive({ type: 'receipt', id, state: 'unknown', error: 'timeout' });
  const retry = f.channel.retrySubmit(id); await f.channel.retrySubmit(id);
  assert.deepEqual(f.writes.find(w => w.type === 'status').ids, [id]);
  f.channel.receive({ type: 'receipt', id, state: 'unknown' });
  f.reply({ items: [{ ...item('native'), kind: 'user', clientId: id }], cursor: null }); await retry;
  assert.equal(f.channel.commands.get(id).state, 'delivered');
  assert.equal(f.writes.filter(w => w.type === 'command').length, 1);
  assert.equal(f.channel.state.error, '');
});

test("offline sends remain as failed messages; only an explicit retry sends after reconnect", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn(); f.channel.close();
  const id = f.channel.command('submit', { text: 'kept offline', images: [] });
  assert.equal(f.channel.commands.get(id).state, 'failed'); assert.equal(f.channel.state.rows.length, 1);
  f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  assert.equal(f.writes.filter(w => w.type === 'command').length, 0);
  f.channel.close(); await f.channel.retrySubmit(id);
  f.channel.open(raw => f.writes.push(JSON.parse(raw))); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  assert.equal(f.writes.filter(w => w.type === 'command').length, 1);
  assert.equal(f.channel.state.rows.length, 1);
});

test("older history failures keep the cursor and stay out of the conversation error banner", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('recent')], cursor: 'older' }); await turn();
  const failed = f.channel.history(true);
  f.channel.receive({ type: 'response', id: f.writes.at(-1).id, error: 'page unavailable' }); await failed;
  assert.equal(f.channel.state.historyError, 'page unavailable'); assert.equal(f.channel.state.error, '');
  assert.equal(f.channel.state.cursor, 'older'); assert.equal(f.channel.state.rows[0].id, 'recent');
  const retry = f.channel.history(true); f.reply({ items: [item('first')], cursor: null }); await retry;
  assert.equal(f.channel.state.historyError, ''); assert.deepEqual(f.channel.state.rows.map(r => r.id), ['first', 'recent']);
});

test("requesting older history during a recent refresh queues one page instead of losing the gesture", async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [item('recent')], cursor: 'older' }); await turn();
  const current = f.channel.history(); await f.channel.history(true); await f.channel.history(true);
  assert.equal(f.channel.state.olderRequested, true);
  f.reply({ items: [item('recent')], cursor: 'older' }); await current;
  assert.equal(f.writes.at(-1).args.cursor, 'older');
  f.reply({ items: [item('first')], cursor: null }); await turn();
  assert.equal(f.channel.state.olderRequested, false);
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['first', 'recent']);
});

test('a quiet status probe recovers idle but cannot roll back a new turn or streamed state', async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  f.channel.receive({ type: 'state', state: { threadId: 'one', turnId: 'old', status: 'active' } });
  const read = f.channel.request('status');
  f.reply({ threadId: 'one', status: 'idle', turnId: null }); await read;
  assert.equal(f.channel.state.runtime.status, 'idle');
  const stale = f.channel.request('status');
  f.channel.receive({ type: 'state', state: { threadId: 'one', turnId: 'new', status: 'active' } });
  f.reply({ threadId: 'one', status: 'idle' }); await stale;
  assert.equal(f.channel.state.runtime.turnId, 'new');
  const beforeSubmit = f.channel.request('status');
  f.channel.command('submit', { text: 'next', images: [] });
  f.reply({ threadId: 'one', status: 'idle' }); await beforeSubmit;
  assert.equal(f.channel.state.runtime.status, 'active');
  const wrongThread = f.channel.request('status');
  f.reply({ threadId: 'other', status: 'idle' }); await wrongThread;
  assert.equal(f.channel.state.runtime.threadId, 'one');
});

test('status probes time out without changing delivery state or resending input', async t => {
  const f = fixture(t); f.ready(); f.reply({ items: [], cursor: null }); await turn();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = f.channel.request('status'), failed = assert.rejects(read, /读取超时/);
  t.mock.timers.tick(8001); await failed;
  assert.equal(f.writes.filter(write => write.type === 'command').length, 0);
  assert.equal(f.channel.state.error, '');
});

async function completedTurnFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.ready(); f.reply({ items: [item('known')], cursor: 'older' }); await turn();
  const runtime = status => f.channel.receive({ type: 'state', state: { threadId: 'one', status, turnId: status === 'active' ? 'turn' : null } });
  runtime('active');
  return { ...f, runtime, advance: async ms => { t.mock.timers.tick(ms); await turn(); },
    reads: () => f.writes.filter(w => w.operation === 'history') };
}

test('completion reconciles a missing final reply without reconnecting or replaying input', async t => {
  const f = await completedTurnFixture(t);
  f.runtime('idle'); await f.advance(200);
  assert.equal(f.reads().length, 2, 'an idle notification must reconcile content, not just hide the spinner');
  assert.deepEqual(f.reads().at(-1).args, { cursor: null, limit: 12 }, 'only the recent tail is requested');
  f.reply({ items: [item('known'), item('final', '原生历史中已经完成的回复')], cursor: 'older' }); await turn();
  assert.equal(f.channel.state.rows.at(-1).text, '原生历史中已经完成的回复');
  assert.equal(f.channel.state.cursor, 'older', 'recent reconciliation preserves the reader’s older-history cursor');
  await f.advance(1000);
  f.reply({ items: [item('known'), item('final', '原生历史中已经完成的回复')], cursor: 'older' }); await turn();
  for (let i = 0; i < 3; i++) f.runtime('idle');
  await f.advance(30000);
  assert.equal(f.reads().length, 3, 'idle status notifications do not create a full-history polling loop');
  assert.equal(f.writes.some(w => w.type === 'command'), false);
});

test('completion during an older-history read queues the tail instead of dropping it', async t => {
  const f = await completedTurnFixture(t);
  const older = f.channel.history(true);
  f.runtime('idle'); await f.advance(200);
  assert.equal(f.reads().length, 2, 'one history request at a time');
  f.reply({ items: [item('earlier')], cursor: null }); await older;
  await f.advance(200);
  assert.equal(f.reads().length, 3, 'completion is remembered while pagination is in flight');
  f.reply({ items: [item('known'), item('final')], cursor: 'older' }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['earlier', 'known', 'final']);
  assert.equal(f.channel.state.cursor, null);
});

test('a completion state can precede the final history index update', async t => {
  const f = await completedTurnFixture(t);
  f.runtime('idle'); await f.advance(200);
  f.reply({ items: [item('known')], cursor: 'older' }); await turn();
  await f.advance(1000);
  assert.equal(f.reads().length, 3, 'one bounded follow-up covers delayed native history persistence');
  f.reply({ items: [item('known'), item('final')], cursor: 'older' }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['known', 'final']);
  await f.advance(30000); assert.equal(f.reads().length, 3);
});

test('status-probe completion uses the same bounded reconciliation as streamed completion', async t => {
  const f = await completedTurnFixture(t);
  const status = f.channel.request('status');
  f.reply({ threadId: 'one', status: 'idle', turnId: null }); await status;
  await f.advance(200);
  assert.equal(f.reads().length, 2);
  f.reply({ items: [item('known'), item('final')], cursor: 'older' }); await turn();
  assert.equal(f.channel.state.rows.at(-1).id, 'final');
});

test('a failed tail read retries without losing content or submitting another prompt', async t => {
  const f = await completedTurnFixture(t);
  f.runtime('idle'); await f.advance(200);
  f.channel.receive({ type: 'response', id: f.reads().at(-1).id, error: 'temporary history failure' }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['known']);
  assert.equal(f.channel.state.error, '');
  await f.advance(1000);
  f.reply({ items: [item('known'), item('final')], cursor: 'older' }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['known', 'final']);
  await f.advance(30000); assert.equal(f.reads().length, 3);
  assert.equal(f.writes.some(w => w.type === 'command'), false);
});

test('persistent tail failures stop retrying and expose the missing synchronization', async t => {
  const f = await completedTurnFixture(t);
  f.runtime('idle');
  for (let attempt = 0; attempt < 3; attempt++) {
    await f.advance(attempt ? 1000 : 200);
    f.channel.receive({ type: 'response', id: f.reads().at(-1).id, error: 'unavailable' }); await turn();
  }
  assert.match(f.channel.state.error, /末尾内容暂未同步/);
  await f.advance(30000); assert.equal(f.reads().length, 4);
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['known']);
});

test('late completion history preserves new-turn deltas, input order and running state', async t => {
  const f = await completedTurnFixture(t);
  f.channel.receive({ type: 'item', item: item('answer', 'partial') });
  f.runtime('idle'); await f.advance(200);
  const historyId = f.reads().at(-1).id;
  const input = f.channel.command('submit', { text: '继续', images: [] });
  f.channel.receive({ type: 'state', state: { threadId: 'one', status: 'active', turnId: 'next-turn' } });
  f.channel.receive({ type: 'item', item: { ...item('echo', '继续'), kind: 'user', clientId: input } });
  f.channel.receive({ type: 'delta', id: 'next-answer', turnId: 'next-turn', field: 'text', kind: 'assistant', text: '新一轮', length: 3 });
  f.channel.receive({ type: 'response', id: historyId, result: { items: [item('known'), item('answer', '完整回复')], cursor: 'older' } }); await turn();
  assert.deepEqual(f.channel.state.rows.map(r => r.text), ['known', '完整回复', '继续', '新一轮']);
  assert.equal(f.channel.state.runtime.turnId, 'next-turn');
  assert.equal(f.channel.state.runtime.status, 'active');
  assert.equal(f.writes.filter(w => w.type === 'command').length, 1);
});

test('disconnect cancels pending completion reads before another thread is selected', async t => {
  const f = await completedTurnFixture(t);
  f.runtime('idle'); f.channel.close();
  f.channel.open(raw => f.writes.push(JSON.parse(raw)));
  f.channel.receive({ type: 'ready', state: { threadId: 'other', status: 'idle' }, models: [], commands: [] });
  f.reply({ items: [item('other-content')], cursor: null }); await turn();
  await f.advance(30000);
  assert.equal(f.reads().length, 2);
  assert.deepEqual(f.channel.state.rows.map(r => r.id), ['other-content']);
});
