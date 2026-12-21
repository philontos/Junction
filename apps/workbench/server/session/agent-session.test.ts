import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, AgentSession } from "@junction/agent-adapters/session";
import { RpcError } from "@junction/agent-adapters/codex-rpc";
import { AgentTaskSession } from "./agent-session.js";
import { agentImage } from "./agent-image.js";

async function fixture(t: any) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "junction-agent-session-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls: any[] = []; let emit: (e: AgentEvent) => void = () => {};
  const adapter: AgentSession = { state: { threadId: "thread", model: "a", effort: "low", status: "idle", turnId: null },
    commands: [{ name: "status", description: "status", kind: "status" }], interactions: new Map(), async open() {}, close() {},
    async models() { return [{ id: "a", name: "A", description: "", efforts: ["low", "high"] }]; },
    async history() { return { items: [], cursor: null }; }, async item() { throw new Error("missing"); }, async status() { return {}; },
    async submit(...args) { calls.push(["submit", ...args]); }, async interrupt() { calls.push(["interrupt"]); }, async compact() {}, async review() {}, async answer() {} };
  const task = { id: 1, session: "owned", created_at: "fixture", kind: "directory", cwd: directory, agent: "codex" } as any;
  const runner = { kind: "local", dataDir: directory } as any;
  const session = new AgentTaskSession(task, runner, "thread", onEvent => { emit = onEvent; return adapter; });
  t.after(() => session.close()); await session.open(); await session.models();
  const done = async (id: string) => {
    for (let i = 0; i < 100; i++) { if (session.receipt(id).state !== "pending") return session.receipt(id); await new Promise(r => setTimeout(r, 5)); }
    throw new Error("receipt timeout");
  };
  return { session, adapter, calls, emit, directory, task, runner, done };
}
test("duplicate command executes once, reconnect queries receipts and never replays unknown writes", async t => {
  const f = await fixture(t), args = { text: "hello", images: [] };
  f.session.execute("id", "submit", args, () => true); f.session.execute("id", "submit", args, () => true);
  assert.equal((await f.done("id")).state, "delivered"); assert.equal(f.calls.length, 1);
  assert.equal(f.session.execute("id", "submit", { text: "different", images: [] }, () => true).state, "failed");
  f.adapter.submit = async () => { throw new RpcError("connection lost", true); };
  f.session.execute("uncertain", "submit", args, () => true);
  assert.equal((await f.done("uncertain")).state, "unknown"); assert.equal(f.session.receipt("missing").state, "unknown");
});
test("exact native input evidence settles an unknown receipt and survives a late transport failure", async t => {
  const f = await fixture(t), events: any[] = [];
  f.session.listen(event => events.push(event));
  const native = (id: string) => ({ id: 'native-' + id, turnId: 't', kind: 'user' as const, nativeType: 'user', text: 'input', clientId: id });
  f.adapter.submit = async () => { throw new RpcError('ack timed out', true); };
  f.session.execute('late', 'submit', { text: 'input', images: [] }, () => true);
  assert.equal((await f.done('late')).state, 'unknown');
  f.emit({ type: 'item', item: { ...native('other'), text: 'input' } });
  f.emit({ type: 'item', item: { ...native('late'), id: 'assistant', kind: 'assistant' } });
  assert.equal(f.session.receipt('late').state, 'unknown');
  f.emit({ type: 'item', item: native('late') });
  assert.equal(f.session.receipt('late').state, 'delivered');
  assert.ok(events.some(e => e.type === 'receipt' && e.id === 'late' && e.state === 'delivered'));
  f.adapter.submit = async id => {
    f.emit({ type: 'item', item: native(id) });
    throw new RpcError('ack response lost after native input', true);
  };
  f.session.execute('racing', 'submit', { text: 'input', images: [] }, () => true);
  assert.equal((await f.done('racing')).state, 'delivered');
  f.adapter.history = async () => ({ items: [native('restored')], cursor: null });
  await f.session.history();
  assert.equal(f.session.receipt('restored').state, 'delivered', 'a receipt query after reconnect can use exact native history');
});
test('provider acknowledgements recover late and reconnected receipts without synthetic history', async t => {
  const f = await fixture(t), events: any[] = [];
  f.session.listen(event => events.push(event));
  f.adapter.submit = async () => { throw new RpcError('ack timed out', true); };
  for (const id of ['late', 'other']) {
    f.session.execute(id, 'submit', { text: 'same text', images: [] }, () => true);
    assert.equal((await f.done(id)).state, 'unknown');
  }
  f.emit({ type: 'input-ack', id: 'late' });
  assert.equal(f.session.receipt('late').state, 'delivered');
  assert.equal(f.session.receipt('other').state, 'unknown');
  const count = events.length;
  f.emit({ type: 'input-ack', id: 'late' });
  assert.equal(events.length, count, 'repeated evidence does not emit duplicate feedback');
  f.emit({ type: 'input-ack', id: 'before-node-reconnect' });
  assert.equal(f.session.receipt('before-node-reconnect').state, 'delivered');
  assert.deepEqual((await f.session.history()).items, []);
  f.adapter.submit = async id => {
    f.emit({ type: 'input-ack', id });
    throw new RpcError('transport response lost', true);
  };
  f.session.execute('racing', 'submit', { text: 'input', images: [] }, () => true);
  assert.equal((await f.done('racing')).state, 'delivered');
});
test("model choices are validated and persisted for this thread, without changing the running model", async t => {
  const f = await fixture(t);
  f.session.execute("bad", "model", { model: "unknown" }, () => true); assert.equal((await f.done("bad")).state, "failed");
  f.session.execute("good", "model", { model: "a", effort: "high" }, () => true); assert.equal((await f.done("good")).state, "delivered");
  assert.deepEqual(f.session.selection, { model: "a", effort: "high" }); assert.equal(f.adapter.state.effort, "low");
  const saved = JSON.parse(await fs.readFile(path.join(f.directory, "tasks/1/agent-selection.json"), "utf8"));
  assert.equal(saved.threadId, "thread");
});
test('status forwards the explicit quota request without dropping the next model selection', async t => {
  const f = await fixture(t), options: any[] = [];
  f.adapter.status = async value => { options.push(value); return { quota: { state: 'unavailable', windows: [] } }; };
  f.session.selection = { model: 'a', effort: 'high' };
  const result = await f.session.status({ quota: true });
  assert.deepEqual(options, [{ quota: true }]); assert.deepEqual(result.nextModel, f.session.selection);
  assert.deepEqual((result as Record<string, unknown>).quota, { state: 'unavailable', windows: [] });
});
test("closed browser cancels queued sends; stop bypasses a waiting submission", async t => {
  const f = await fixture(t); let release!: () => void, alive = true;
  f.adapter.submit = async () => new Promise<void>(resolve => { release = resolve; });
  f.session.execute("wait", "submit", { text: "hello", images: [] }, () => true);
  await new Promise(r => setTimeout(r, 0));
  f.session.execute("queued", "submit", { text: "do not send", images: [] }, () => alive);
  f.session.execute("stop", "interrupt", {}, () => true);
  assert.equal((await f.done("stop")).state, "delivered"); alive = false; release();
  assert.equal((await f.done("queued")).state, "failed");
});
test("previews are bounded, full details remain retrievable, attachments cannot select arbitrary paths", async t => {
  const f = await fixture(t), events: any[] = []; f.session.listen(event => events.push(event));
  const detail = "fixture".repeat(20000);
  f.emit({ type: "item", item: { id: "tool", turnId: "t", nativeType: "commandExecution", kind: "tool", text: "cmd", detail } });
  assert.equal(events[0].item.detail.length, 16000); assert.equal(events[0].item.detailLength, detail.length);
  assert.equal((await f.session.detail("tool", "t", "detail", 64000)).text, detail.slice(64000, 128000));
  f.session.execute("badimage", "submit", { text: "", images: ["../../private.png"] }, () => true);
  assert.equal((await f.done("badimage")).state, "failed"); assert.equal(f.calls.length, 0);
});
test("image endpoint only returns recognized image bytes already present in a thread item", async () => {
  const item = { id: "i", turnId: "t", kind: "user", nativeType: "userMessage", text: "", images: [{ url: "data:image/png;base64,iVBORw0KGgo=" }] } as const;
  assert.equal((await agentImage({ ...item, images: [...item.images] }, 0)).mime, "image/png");
  await assert.rejects(agentImage({ ...item, images: [{ url: "https://example.com/private" }] }, 0));
});
test("side commands are deduplicated, scoped to this task, and never overwrite parent model settings", async t => {
  const f = await fixture(t), sideCalls: any[] = []; let forks = 0;
  const child: AgentSession = { ...f.adapter, state: { ...f.adapter.state, threadId: "child" }, interactions: new Map(),
    async submit(...args) { sideCalls.push(args); }, async interrupt() { sideCalls.push("stop"); } };
  f.adapter.forkSide = async () => { forks++; return child; };
  f.session.execute("parent-model", "model", { model: "a", effort: "low" }, () => true); await f.done("parent-model");
  const settings = path.join(f.directory, "tasks/1/agent-selection.json"), before = await fs.readFile(settings, "utf8");
  const args = { text: "Side question", images: [] };
  f.session.execute("side-request", "side", args, () => true); f.session.execute("side-request", "side", args, () => true);
  const result = await f.done("side-request"); assert.equal(result.state, "delivered"); assert.deepEqual(result.result, { sideId: "side-request" });
  assert.equal(forks, 1); assert.equal(sideCalls.length, 1); assert.equal(f.calls.length, 0);
  assert.throws(() => f.session.sideSession("different-task-side"), /旁支已结束/);
  const side = f.session.sideSession("side-request");
  side.execute("side-model", "model", { model: "a", effort: "high" }, () => true);
  for (let i = 0; i < 100 && side.receipt("side-model").state === "pending"; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(side.receipt("side-model").state, "delivered"); assert.equal(side.selection?.effort, "high");
  assert.equal(f.session.selection?.effort, "low"); assert.equal(await fs.readFile(settings, "utf8"), before);
  f.session.execute("side-return", "side", { text: "", images: [] }, () => true); await f.done("side-return");
  assert.equal(forks, 1); assert.equal(sideCalls.length, 1, 'opening an existing side without text makes no model request');
});
test("slow model discovery does not block history, but restored selections wait for validation", { timeout: 5000 }, async t => {
  const f = await fixture(t); f.session.close();
  await fs.mkdir(path.join(f.directory, 'tasks/1'), { recursive: true });
  await fs.writeFile(path.join(f.directory, 'tasks/1/agent-selection.json'), JSON.stringify({ threadId: 'thread', model: 'a', effort: 'high' }));
  let release!: (models: any[]) => void;
  f.adapter.models = () => new Promise(resolve => { release = resolve; });
  const s = new AgentTaskSession(f.task, f.runner, 'thread', () => f.adapter); t.after(() => s.close());
  await s.open(); assert.equal(s.snapshot().modelsLoading, true);
  assert.deepEqual(await s.history(null, 12), { items: [], cursor: null });
  s.execute('restored', 'submit', { text: 'hello', images: [] }, () => true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 0, 'never silently submits with a default while saved selection is pending');
  release([{ id: 'a', efforts: ['high'] }]); await s.models(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls[0].at(-1), { model: 'a', effort: 'high' });
  assert.equal(s.receipt('restored').state, 'delivered');
});
test("catalog failure leaves history readable and failed saved selections never execute; retry recovers", async t => {
  const f = await fixture(t); f.session.close();
  await fs.mkdir(path.join(f.directory, 'tasks/1'), { recursive: true });
  await fs.writeFile(path.join(f.directory, 'tasks/1/agent-selection.json'), JSON.stringify({ threadId: 'thread', model: 'a' }));
  f.adapter.models = async () => { throw Error('catalog offline'); };
  const s = new AgentTaskSession(f.task, f.runner, 'thread', () => f.adapter); t.after(() => s.close());
  await s.open(); await assert.rejects(s.models(), /catalog offline/);
  assert.deepEqual(await s.history(), { items: [], cursor: null });
  s.execute('failed', 'submit', { text: 'hello', images: [] }, () => true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.receipt('failed').state, 'failed'); assert.equal(f.calls.length, 0);
  f.adapter.models = async () => [{ id: 'a', name: 'A', description: '', efforts: [] }];
  await s.models(); assert.equal(s.snapshot().modelsError, '');
  let alive = true, release!: (models: any[]) => void;
  f.adapter.models = () => new Promise(resolve => { release = resolve; });
  const refreshing = s.models(true);
  s.execute('cancelled', 'submit', { text: 'hello', images: [] }, () => alive);
  await new Promise(resolve => setImmediate(resolve)); alive = false; release([{ id: 'a', efforts: [] }]);
  await refreshing; await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.receipt('cancelled').state, 'failed'); assert.equal(f.calls.length, 0);
});
