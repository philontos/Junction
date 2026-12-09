import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexSession } from "./codex-session.js";
import { codexItem } from "./codex-items.js";

async function fixture(t: any, cwdOverride?: string) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "junction-codex-adapter-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const calls: Array<{ method: string; params: any }> = [], sent: any[] = [], events: any[] = [];
  let receive: (message: any) => void = () => {}, turns: any[] = [], limits: any = {};
  const session = new CodexSession("owned", cwd, event => events.push(event), onReceive => {
    receive = onReceive;
    return { close() {}, send(message) { sent.push(message); }, async request(method, params: any) {
      calls.push({ method, params });
      if (method === 'account/rateLimits/read') { if (limits instanceof Error) throw limits; return limits; }
      if (method === "thread/read") return { thread: { id: "owned", cwd: cwdOverride || cwd, status: { type: "idle" } } };
      if (method === "thread/resume") return { model: "a", reasoningEffort: "low", thread: { status: { type: "idle" } } };
      if (method === "thread/turns/list") return { data: turns };
      if (method === "turn/start") return { turn: { id: "active-turn" } };
      if (method === "thread/fork") return { thread: { id: "side", cwd }, model: "a", reasoningEffort: "low" };
      if (method === "model/list") return { data: [{ model: "a", displayName: "A", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
      if (method === "thread/items/list") return { data: [{ turnId: "one", item: { id: "first", type: "agentMessage", text: "first" } },
        { turnId: "one", item: { id: "second", type: "agentMessage", text: "second" } }], nextCursor: "next" };
      return {};
    } };
  });
  t.after(() => session.close());
  return { session, calls, sent, events, receive, setTurns(value: any[]) { turns = value; }, setLimits(value: any) { limits = value; } };
}
test('quota reads are opt-in; failure leaves session status usable and never starts a turn', async t => {
  const f = await fixture(t); await f.session.open();
  await f.session.status();
  assert.ok(!f.calls.some(c => c.method === 'account/rateLimits/read'));
  f.setLimits({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: { usedPercent: 45, windowDurationMins: 10080 } } });
  const status = await f.session.status({ quota: true });
  assert.deepEqual(status.quota?.windows.map(w => w.usedPercent), [20, 45]);
  assert.equal(f.calls.filter(c => c.method === 'account/rateLimits/read').length, 1);
  f.setLimits(new Error('unsupported for this account'));
  const failed = await f.session.status({ quota: true });
  assert.equal(failed.model, 'a'); assert.equal(failed.quota?.state, 'error');
  assert.ok(!f.calls.some(c => c.method.startsWith('turn/')));
});
test("joins the exact existing thread without configuration overrides, history preserves cursor", async t => {
  const f = await fixture(t); await f.session.open();
  assert.deepEqual(f.calls.find(c => c.method === "thread/resume")?.params, { threadId: "owned", excludeTurns: true });
  assert.ok(f.calls.findIndex(c => c.method === "thread/read") < f.calls.findIndex(c => c.method === "thread/resume"));
  assert.ok(f.session.commands.some(c => c.name === "status"));
  assert.deepEqual((await f.session.history()).items.map(i => i.text), ["second", "first"]);
  assert.equal((await f.session.history()).cursor, "next");
  await f.session.history(null, 12);
  assert.deepEqual(f.calls.at(-1)?.params, { threadId: "owned", limit: 12, cursor: null, sortDirection: "desc" });
  await f.session.history("next", 36);
  assert.equal(f.calls.at(-1)?.params.cursor, "next"); assert.equal(f.calls.at(-1)?.params.limit, 36);
  await assert.rejects(f.session.history(null, 10000), /页大小/);
});
test("wrong task cwd fails before attaching", async t => {
  const f = await fixture(t, os.tmpdir()); await assert.rejects(f.session.open(), /不匹配/);
  assert.ok(!f.calls.some(c => c.method === "thread/resume"));
});
test("fresh turn applies selected model; active turn uses guarded steering and keeps images", async t => {
  const f = await fixture(t); await f.session.open();
  await f.session.submit("first", "hello", ["/fixture/paste.png"], { model: "b", effort: "high" });
  const start = f.calls.find(c => c.method === "turn/start")!;
  assert.equal(start.params.model, "b"); assert.deepEqual(start.params.input[1], { type: "localImage", path: "/fixture/paste.png" });
  await f.session.submit("second", "follow-up", [], { model: "c" });
  const steer = f.calls.find(c => c.method === "turn/steer")!;
  assert.equal(steer.params.expectedTurnId, "active-turn"); assert.equal(steer.params.model, undefined);
  await assert.rejects(f.session.compact(), /执行结束/);
  await f.session.interrupt(); assert.equal(f.calls.at(-1)?.method, "turn/interrupt");
});
test("only owned approvals are exposed; answers validate choice and cannot broaden permissions", async t => {
  const f = await fixture(t); await f.session.open();
  f.receive({ id: 1, method: "item/commandExecution/requestApproval", params: { threadId: "other", command: "secret" } });
  assert.equal(f.session.interactions.size, 0);
  f.receive({ id: 2, method: "item/permissions/requestApproval", params: { threadId: "owned", permissions: { network: null, fileSystem: { write: ["/fixture"] } } } });
  await assert.rejects(f.session.answer("2", { choice: "acceptForSession" }));
  await f.session.answer("2", { choice: "accept", permissions: { network: true } });
  assert.deepEqual(f.sent.at(-1), { id: 2, result: { permissions: { fileSystem: { write: ["/fixture"] } }, scope: "turn" } });
  await assert.rejects(f.session.answer("2", { choice: "accept" }), /已处理/);
  f.receive({ method: "serverRequest/resolved", params: { threadId: "owned", requestId: 2 } }); assert.equal(f.session.interactions.size, 0);
});
test("questions and status use actual protocol values; missing usage stays unknown", async t => {
  const f = await fixture(t); await f.session.open();
  f.receive({ id: "q", method: "item/tool/requestUserInput", params: { threadId: "owned", questions: [{ id: "q1", question: "Which?", options: [{ label: "one" }] }] } });
  await assert.rejects(f.session.answer("q", { answers: {} }));
  await f.session.answer("q", { answers: { q1: "custom answer" } });
  assert.deepEqual(f.sent.at(-1).result, { answers: { q1: { answers: ["custom answer"] } } });
  assert.equal((await f.session.status()).usage, null);
  f.receive({ method: "thread/tokenUsage/updated", params: { threadId: "owned", tokenUsage: { total: { totalTokens: 123 } } } });
  assert.deepEqual((await f.session.status()).usage, { total: { totalTokens: 123 } });
});
test("normalization preserves long tool results and unknown items instead of silently discarding them", () => {
  const output = "真实输出".repeat(40000);
  const tool = codexItem({ id: "tool", type: "commandExecution", command: "fixture command", aggregatedOutput: output }, "turn");
  assert.equal(tool.detail, output); assert.equal(tool.text, "fixture command");
  const unknown = { id: "unknown", type: "futureKind", content: { important: "data" } };
  assert.deepEqual(JSON.parse(codexItem(unknown, "turn").detail!), unknown);
});
test("side conversations inherit context without steering the parent; content, approvals and stop stay scoped", async t => {
  const f = await fixture(t); await f.session.open();
  f.receive({ method: "turn/started", params: { threadId: "owned", turn: { id: "parent-active" } } });
  const events: any[] = [], child = await f.session.forkSide(event => events.push(event));
  t.after(() => child.close());
  assert.deepEqual(f.calls.find(c => c.method === "thread/fork")?.params,
    { threadId: "owned", ephemeral: true, excludeTurns: true });
  const boundary = f.calls.find(c => c.method === "thread/inject_items")!;
  assert.equal(boundary.params.threadId, "side"); assert.match(boundary.params.items[0].content[0].text, /reference context/);
  assert.equal(f.session.state.turnId, "parent-active");
  await child.submit("side-question", "Question only", []);
  assert.equal(f.calls.at(-1)?.method, "turn/start"); assert.equal(f.calls.at(-1)?.params.threadId, "side");
  f.receive({ method: "turn/started", params: { threadId: "side", turn: { id: "side-turn" } } });
  f.receive({ method: "item/completed", params: { threadId: "side", turnId: "inherited", item: { id: "old", type: "agentMessage", text: "parent history" } } });
  f.receive({ method: "item/completed", params: { threadId: "side", turnId: "side-turn", item: { id: "answer", type: "agentMessage", text: "side answer" } } });
  assert.deepEqual((await child.history()).items.map(i => i.text), ["side answer"]);
  assert.ok(!f.events.some(e => e.type === "item" && e.item.id === "answer"));
  f.receive({ id: "side-approval", method: "item/commandExecution/requestApproval", params: { threadId: "side", turnId: "side-turn", command: "fixture" } });
  assert.equal(child.interactions.size, 1); assert.equal(f.session.interactions.size, 0);
  await child.answer("side-approval", { choice: "decline" });
  await child.interrupt(); assert.deepEqual(f.calls.at(-1)?.params, { threadId: "side", turnId: "side-turn" });
  assert.equal(f.session.state.turnId, "parent-active");
  await assert.rejects(child.forkSide!(() => {}), /返回主对话/);
});
