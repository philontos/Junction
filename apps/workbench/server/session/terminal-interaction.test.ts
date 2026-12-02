import { test } from "node:test";
import assert from "node:assert/strict";
import { TerminalCommands } from "./terminal-commands.js";
import { TerminalOutput } from "./terminal-output.js";
import { TranscriptStream } from "./transcript-stream.js";
import { inputCommand, OUTPUT_HIGH, OUTPUT_LOW, type Receipt } from "../../../../packages/node-transport/terminal.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const command = (id: string, text = id) => ({ id, kind: "submit" as const, text });

test("slow submissions remain ordered, deduplicate, and expose queryable receipts after disconnect", async () => {
  const ledger = new TerminalCommands(), calls: string[] = [], receipts: Receipt[] = [];
  let finish!: () => void, connected = true;
  const held = new Promise<void>(resolve => { finish = resolve; });
  ledger.submit("task-a", command("one"), async () => { calls.push("one"); await held; }, () => connected, r => receipts.push(r));
  ledger.submit("task-a", command("two"), async () => { calls.push("two"); }, () => connected, r => receipts.push(r));
  ledger.submit("task-a", command("one"), async () => { calls.push("duplicate"); }, () => true, r => receipts.push(r));
  ledger.submit("task-b", command("one"), async () => { calls.push("other task"); }, () => true, r => receipts.push(r));
  await flush();
  assert.deepEqual(calls, ["one", "other task"]);
  assert.equal(ledger.status("task-a", "one").state, "pending");
  connected = false; finish(); await flush();
  assert.deepEqual(calls, ["one", "other task"], "queued input cannot run after its connection has gone");
  assert.equal(ledger.status("task-a", "one").state, "delivered");
  assert.equal(ledger.status("task-a", "two").state, "failed");
  assert.equal(ledger.status("another-task", "one").state, "unknown");
  ledger.submit("task-a", command("one", "different payload"), async () => { calls.push("wrong"); }, () => true, r => receipts.push(r));
  assert.equal(receipts.at(-1)?.state, "failed");
  assert.equal(calls.length, 2);
});

test("partial paste failure is unknown and does not poison following commands", async () => {
  const ledger = new TerminalCommands(), results: Receipt[] = [];
  ledger.submit("a", command("first"), async () => { throw Error("paste succeeded, enter failed"); }, () => true, r => results.push(r));
  ledger.submit("a", command("next"), async () => {}, () => true, r => results.push(r));
  await flush();
  assert.equal(ledger.status("a", "first").state, "unknown");
  assert.equal(ledger.status("a", "next").state, "delivered");
});

test("receipt storage is bounded and expiration never reports success", async () => {
  let now = 0;
  const ledger = new TerminalCommands(() => now, 2, 1000);
  for (const id of ["one", "two", "three"]) { ledger.submit("a", command(id), async () => {}, () => true, () => {}); await flush(); }
  assert.equal(ledger.status("a", "one").state, "unknown");
  assert.equal(ledger.status("a", "three").state, "delivered");
  now = 2000;
  assert.equal(ledger.status("a", "three").state, "unknown");
});

test("output backpressure spans browser parsing without dropping or reordering ANSI", () => {
  const frames: any[] = [], actions: string[] = [];
  const flow = new TerminalOutput(frame => frames.push(frame), () => actions.push("pause"), () => actions.push("resume"));
  const text = "\x1b[31m你好😀" + "x".repeat(OUTPUT_HIGH);
  flow.write(text); flow.write("\x1b[0m");
  assert.deepEqual(actions, ["pause"]);
  assert.equal(frames.map(frame => frame.data).join(""), text + "\x1b[0m");
  const end = frames.at(-1).through;
  assert.equal(flow.acknowledge(end + 1), false);
  assert.equal(flow.acknowledge(end - OUTPUT_LOW), true);
  assert.deepEqual(actions, ["pause", "resume"]);
  assert.equal(flow.acknowledge(1), false);
});

test("transcript push has one page in flight and ignores obsolete subscription reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const frames: any[] = [], reads: number[] = [];
  let resolve!: (data: any) => void;
  const stream = new TranscriptStream(async cursor => { reads.push(cursor); return new Promise(done => { resolve = done; }); }, frame => frames.push(frame));
  stream.subscribe(1, 0, null); t.mock.timers.tick(0);
  stream.subscribe(2, 500, "new"); t.mock.timers.tick(0);
  resolve({ agent: "codex", source: "old", cursor: 99, entries: [] }); await flush();
  assert.equal(frames.length, 0);
  t.mock.timers.tick(120);
  resolve({ agent: "codex", source: "new", cursor: 600, entries: [], hasMore: true }); await flush();
  assert.equal(frames.length, 1);
  for (let i = 0; i < 20; i++) { stream.wake(); t.mock.timers.tick(100); }
  assert.deepEqual(reads, [0, 500]);
  stream.acknowledge(1, 600, "new"); t.mock.timers.tick(0);
  assert.equal(reads.length, 2);
  stream.acknowledge(2, 600, "new"); t.mock.timers.tick(0);
  assert.deepEqual(reads, [0, 500, 600]);
  stream.close(); resolve({ source: "new", cursor: 700, entries: [] }); await flush();
  assert.equal(frames.length, 1);
});

test("command validation bounds Unicode payloads and requires a real operation id", () => {
  assert.equal(inputCommand({ kind: "input", text: "x" }), null);
  assert.equal(inputCommand({ id: "id", kind: "submit", text: "中".repeat(100000) }), null);
  assert.equal(inputCommand({ id: "id", kind: "complete", text: "src/" })?.kind, "complete");
});
