import { test } from "node:test";
import assert from "node:assert/strict";
import { createTerminalChannel, TERMINAL_PROTOCOL } from "./terminal-channel.js";
import { HeightIndex } from "./height-index.js";

function fixture(extra = {}) {
  const sent = [], states = [], receipts = [], output = [];
  let seq = 0;
  const channel = createTerminalChannel({ output: (data, done) => { output.push(data); done(); },
    change: state => states.push(state), receipt: r => receipts.push(r), uuid: () => `command-${++seq}`, ...extra });
  const open = () => { channel.open(data => sent.push(JSON.parse(data))); channel.receive(JSON.stringify({ type: "hello", protocol: TERMINAL_PROTOCOL, transcript: true })); };
  const receive = value => channel.receive(JSON.stringify(value));
  open(); return { channel, open, sent, states, receipts, output, receive };
}

test("local pending feedback precedes send; delayed replies never hold the next input", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const f = fixture();
  const first = f.channel.command("submit", "你好\nnext line");
  assert.equal(f.states.at(-1).pending, 1);
  assert.equal(f.receipts.at(-1).text, "你好\nnext line");
  t.mock.timers.tick(800);
  const next = f.channel.command("input", "\t");
  assert.equal(f.states.at(-1).pending, 2);
  f.receive({ type: "receipt", id: first, state: "delivered" });
  assert.equal(f.states.at(-1).pending, 1);
  f.receive({ type: "receipt", id: next, state: "delivered" });
  assert.equal(f.states.at(-1).pending, 0);
  f.channel.close();
});

test("reconnect queries ambiguous submissions and never replays their bytes", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const f = fixture(); const id = f.channel.command("submit", "do this once");
  f.channel.close();
  assert.equal(f.receipts.at(-1).state, "unknown");
  assert.equal(f.channel.command("submit", "offline draft"), null);
  f.open();
  assert.deepEqual(f.sent.at(-1), { type: "status", ids: [id] });
  assert.equal(f.sent.filter(x => x.type === "command").length, 1);
  f.receive({ type: "receipt", id, state: "delivered" });
  assert.equal(f.receipts.at(-1).state, "delivered");
  f.channel.close();
});

test("a socket lost before its close event cannot throw from submission or parser credits", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let writable = true, failures = 0;
  const receipts = [];
  const channel = createTerminalChannel({ output: (_, done) => done(), receipt: r => receipts.push(r),
    broken() { failures++; channel.close(); } });
  const open = () => {
    writable = true;
    channel.open(() => { if (!writable) throw new Error("socket already closed"); });
    channel.receive(JSON.stringify({ type: "hello", protocol: TERMINAL_PROTOCOL }));
  };
  open(); writable = false;
  assert.doesNotThrow(() => channel.command("submit", "retain this text"));
  assert.equal(receipts.at(-1).state, "unknown");
  open(); writable = false;
  channel.receive(JSON.stringify({ type: "output", data: "screen", through: 6 }));
  assert.doesNotThrow(() => t.mock.timers.tick(16));
  assert.equal(failures, 2);
  assert.equal(channel.snapshot().connected, false);
  channel.close();
});

test("offline raw keys fail visibly and are never replayed after reconnection", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.channel.close();
  assert.equal(f.channel.command("input", "\r"), null);
  assert.equal(f.states.at(-1).error, "unavailable");
  f.open();
  assert.equal(f.states.at(-1).error, null);
  assert.equal(f.sent.filter(frame => frame.type === "command").length, 0);
  f.channel.close();
});

test("rejecting an offline key does not erase an earlier ambiguous delivery", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const id = f.channel.command("input", "\r");
  f.channel.close();
  f.channel.command("input", "another key");
  assert.equal(f.channel.snapshot().error, "unavailable");
  f.open();
  f.receive({ type: "receipt", id, state: "unknown" });
  assert.equal(f.channel.snapshot().error, "unknown");
  assert.equal(f.sent.filter(frame => frame.type === "command").length, 1);
  f.channel.close();
});

test("output is coalesced and credit is sent only after parsing, with stale callbacks fenced", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = []; let parsed;
  const f = fixture({ output: (data, done) => { writes.push(data); parsed = done; } });
  f.receive({ type: "output", data: "\x1b[31", through: 4 });
  f.receive({ type: "output", data: "m你好", through: 7 });
  t.mock.timers.tick(16);
  assert.deepEqual(writes, ["\x1b[31m你好"]);
  assert.equal(f.sent.length, 0);
  parsed(); assert.deepEqual(f.sent.at(-1), { type: "parsed", through: 7 });
  f.receive({ type: "output", data: "old", through: 10 }); t.mock.timers.tick(16);
  const oldCallback = parsed;
  f.channel.close(); f.open(); const count = f.sent.length;
  oldCallback(); assert.equal(f.sent.length, count);
  f.channel.close();
});

test("disposing a transcript watch rejects late pages and acknowledges only applied pages", async () => {
  const f = fixture(); const pages = []; let finish;
  const unsubscribe = f.channel.watch(0, null, data => { pages.push(data); return new Promise(resolve => { finish = resolve; }); });
  const id = f.sent.at(-1).id;
  f.receive({ type: "transcript", watch: id, data: { source: "session", cursor: 5, entries: [] } });
  assert.equal(f.sent.filter(x => x.type === "read-ack").length, 0);
  unsubscribe(); finish(); await Promise.resolve(); await Promise.resolve();
  f.receive({ type: "transcript", watch: id, data: { cursor: 10 } });
  assert.equal(pages.length, 1);
  assert.equal(f.sent.filter(x => x.type === "read-ack").length, 0);
  f.channel.close();
});

test("legacy nodes retain raw terminal compatibility without fictitious delivery receipts", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [], receipts = [];
  const channel = createTerminalChannel({ output: (_, done) => done(), receipt: r => receipts.push(r), uuid: () => "legacy" });
  channel.open(data => sent.push(data)); channel.receive("old node terminal");
  assert.ok(channel.command("submit", "hello"));
  assert.equal(sent[0], '\x00submit:{"text":"hello"}');
  assert.equal(receipts[0].state, "unconfirmed");
  assert.equal(channel.command("complete", "src/"), null);
  channel.close();
});

test("variable-height lookup preserves history offsets across large appends and measurements", () => {
  const index = new HeightIndex(100); index.grow(10000);
  assert.equal(index.total, 1000000); assert.equal(index.at(500050), 5000);
  index.set(20, 350); index.set(21, 10);
  assert.equal(index.offset(5000), 500160); assert.equal(index.at(500160), 5000);
  index.grow(20000);
  assert.equal(index.total, 2000160); assert.equal(index.at(2000160), 19999);
});

test("rapid remote controls survive a long RTT while payload and receipt queries stay bounded", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const f = fixture();
  for (let i = 0; i < 180; i++) assert.ok(f.channel.command("input", "\x1b[B"));
  t.mock.timers.tick(1500);
  assert.equal(f.states.at(-1).pending, 180);
  t.mock.timers.tick(500);
  const queries = f.sent.filter(frame => frame.type === "status");
  assert.equal(queries.flatMap(frame => frame.ids).length, 180);
  assert.ok(queries.every(frame => frame.ids.length <= 64));
  assert.equal(f.channel.command("submit", "中".repeat(100000)), null);
  assert.equal(f.states.at(-1).error, "failed");
  f.channel.close();
});
