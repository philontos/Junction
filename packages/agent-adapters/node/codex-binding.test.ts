import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareCodexLaunch, readCodexBinding, stopCodexSession } from "./codex-binding.js";
import { codexAdapter } from "./codex.js";
import { CodexRpc } from "./codex-rpc.js";

async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "junction-binding-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls: any[] = [], endpoints: any[] = [];
  let running = true, closed = 0, active = false;
  const runner = { kind: "local" as const, dataDir: root, async exec(_file: string, args: string[]) {
    if (args.at(-1) === "start") { running = true; return ""; }
    return JSON.stringify({ status: running ? "running" : "stopped", cliVersion: "0.157.1", managedCodexVersion: "0.157.1", socketPath: path.join(root, "control.sock") });
  } };
  const factory = (options: any) => {
    endpoints.push(options);
    return { close() { closed++; }, send() {}, async request(method: string, params: any) {
      calls.push({ method, params });
      if (method === "thread/read") return { thread: { id: "exact-thread", cwd: root, historyMode: "paginated" } };
      if (method === "thread/start" || method === "thread/resume") return { thread: { id: "exact-thread", cwd: root } };
      if (method === "thread/turns/list") return { data: [{ id: "active-turn", status: active ? "inProgress" : "completed" }] };
      return {};
    } };
  };
  return { root, runner, calls, endpoints, factory, get closed() { return closed; },
    setActive() { active = true; }, setStopped() { running = false; } };
}
test("new launch binds both clients to one exact thread and sends the initial prompt only through the TUI", async t => {
  const f = await fixture(t); f.setStopped();
  const opts = { prompt: "first", model: "model-a", workspaceInstructions: "read refs" };
  const prepared = await prepareCodexLaunch({ runner: f.runner, session: "owned", cwd: f.root, opts }, f.factory);
  const binding = await readCodexBinding(f.root, "owned", f.root);
  assert.equal(binding?.threadId, "exact-thread"); assert.equal(f.closed, 1);
  assert.deepEqual(f.calls.find(c => c.method === "thread/start").params,
    { cwd: f.root, approvalPolicy: "on-request", sandbox: "danger-full-access", model: "model-a", developerInstructions: "read refs" });
  assert.ok(!f.calls.some(c => c.method === "turn/start"));
  const argv = codexAdapter.launch({ ...opts, ...prepared });
  assert.deepEqual(argv.slice(-5), ["--remote", "unix://" + binding!.socket, "resume", "exact-thread", "first"]);
  assert.equal(await readCodexBinding(f.root, "another", f.root), null);
  assert.equal(await readCodexBinding(f.root, "owned", os.tmpdir()), null);
  assert.deepEqual(f.calls.find(c => c.method === "thread/inject_items").params,
    { threadId: "exact-thread", items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "[Switchyard task owned]" }] }] });
});
test("resume keeps the stored exact thread without changing its settings or resending its original prompt", async t => {
  const f = await fixture(t), context = { runner: f.runner, session: "owned", cwd: f.root, opts: {} };
  await prepareCodexLaunch(context, f.factory); f.calls.length = 0;
  const opts = { resume: true, prompt: "old", sessionId: "wrong-most-recent" };
  const prepared = await prepareCodexLaunch({ ...context, opts }, f.factory);
  assert.deepEqual(f.calls.find(c => c.method === "thread/resume").params, { threadId: "exact-thread", excludeTurns: true });
  assert.ok(!codexAdapter.launch({ ...opts, ...prepared }).includes("old"));
  assert.ok(!f.calls.some(c => c.method === "thread/inject_items"), "existing history is never injected or rewritten");
});
test("old CLIs and unidentified old sessions stay on the native terminal without connecting to a guessed thread", async t => {
  const f = await fixture(t);
  const context = { runner: f.runner, session: "old", cwd: f.root, opts: { resume: true } };
  assert.deepEqual(await prepareCodexLaunch(context, f.factory), {});
  f.runner.exec = async () => "unsupported";
  assert.deepEqual(await prepareCodexLaunch({ ...context, opts: {} }, f.factory), {});
  assert.equal(f.endpoints.length, 0); assert.equal(await readCodexBinding(f.root, "old"), null);
});
test("stop interrupts only the bound task's active turn and never starts or resumes a thread", async t => {
  const f = await fixture(t);
  await prepareCodexLaunch({ runner: f.runner, session: "owned", cwd: f.root, opts: {} }, f.factory);
  f.calls.length = 0; f.setActive();
  await stopCodexSession(f.runner, "owned", f.factory);
  assert.deepEqual(f.calls.at(-1), { method: "turn/interrupt", params: { threadId: "exact-thread", turnId: "active-turn" } });
  assert.ok(!f.calls.some(c => ["thread/start", "thread/resume"].includes(c.method)));
  f.calls.length = 0; await stopCodexSession(f.runner, "unrelated", f.factory); assert.equal(f.calls.length, 0);
});
test("a proxy that never upgrades cannot leave readiness hanging", async t => {
  const f = await fixture(t), binary = path.join(f.root, "silent-proxy");
  await fs.writeFile(binary, `#!${process.execPath}\nprocess.stdin.resume();\n`, { mode: 0o700 });
  const rpc = new CodexRpc(() => {}, () => {}, { binary, cwd: f.root, connectTimeoutMs: 50 });
  t.after(() => rpc.close());
  await assert.rejects(rpc.request("initialize"), /连接失败/);
});
