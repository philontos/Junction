import test from "node:test";
import assert from "node:assert/strict";
import { captureTerminalHistory, styledRows, TerminalHistory, type TerminalSnapshot } from "./terminal-history.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const snapshot = (name = "first"): TerminalSnapshot => ({ cols: 80, rows: 20, history: 980, alternate: false, truncated: false,
  lines: Array.from({ length: 1000 }, (_, i) => `${name} ${i}`), digest: name });

test("paged rows carry truecolor, inverse and reset styles across capture boundaries", () => {
  const rows = styledRows("\x1b[1;38;2;10;20;30;48;5;100m中文😀\nsecond\x1b[22;39;49m plain\n\x1b[7mselected\nlast");
  assert.equal(rows[1], "\x1b[0m\x1b[1m\x1b[38;2;10;20;30m\x1b[48;5;100msecond\x1b[22;39;49m plain");
  assert.equal(rows[2], "\x1b[0m\x1b[7mselected");
  assert.equal(rows[3], "\x1b[0m\x1b[7mlast");
  assert.throws(() => styledRows("\x1b]52;c;clipboard\x07"), /non-cell/);
});

test("capture is read-only, bounded, precisely targets the session and checks matching geometry", async () => {
  const calls: any[] = [], meta = "%2\t80\t2\t1\t0";
  const data = await captureTerminalHistory({ kind: "local", async exec(file, args, opts) {
    calls.push({ file, args, opts }); return `${meta}\n\x1b[31mhistory\ncurrent\nlast\n${meta}\n`;
  } }, "owned-task");
  assert.equal(data.lines.length, 3); assert.equal(data.lines[1], "\x1b[0m\x1b[31mcurrent");
  assert.equal(calls.length, 1); assert.equal(calls[0].file, "tmux");
  assert.equal(calls[0].args.filter((arg: string) => arg === "=owned-task:").length, 3);
  assert.ok(calls[0].opts.maxBuffer <= 4 * 1024 * 1024);
  assert.equal(calls[0].args.some((arg: string) => ["send-keys", "copy-mode", "set-option", "resize-pane"].includes(arg)), false);
  await assert.rejects(captureTerminalHistory({ kind: "local", exec: async () => "" }, "not;safe"));
  await assert.rejects(captureTerminalHistory({ kind: "local", exec: async () => `${meta}\ntext\n%2\t90\t2\t1\t0\n` }, "owned"), /changed/);
});

test("unsupported capture attributes fall back to real plain cells with fresh geometry", async () => {
  const calls: string[][] = [], meta = "%2\t80\t2\t1\t0";
  const result = await captureTerminalHistory({ kind: "local", async exec(_file, args) {
    calls.push(args);
    return `${meta}\n${args.includes("-e") ? "\x1b(0" : ""}真实内容 中文😀\nnext\nlast\n${meta}\n`;
  } }, "owned");
  assert.equal(calls.length, 2); assert.equal(calls[1].includes("-e"), false);
  assert.equal(result.lines[0], "\x1b[0m真实内容 中文😀"); assert.equal(result.history, 1);
});

test("one unacknowledged history update pins immutable old pages without pausing live output", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const frames: any[] = []; let reads = 0;
  const stream = new TerminalHistory(async () => snapshot(String(++reads)), frame => frames.push(frame));
  stream.watch(true); t.mock.timers.tick(1000); await flush();
  const first = frames[0]; assert.equal(first.start, 744); assert.equal(first.lines[0], "1 744");
  stream.acknowledge(first.id); stream.wake(); t.mock.timers.tick(1000); await flush();
  assert.equal(reads, 2);
  for (let i = 0; i < 50; i++) { stream.wake(); t.mock.timers.tick(1000); }
  assert.equal(reads, 2, "browsing cannot accumulate snapshots or capture processes");
  stream.page(first.id, first.start);
  assert.equal(frames.at(-1).lines[0], "1 488", "old snapshot remains readable while current output changes");
  assert.equal(frames.at(-1).lines.at(-1), "1 743");
  stream.page("unrelated", 20); assert.equal(frames.at(-1).type, "terminal-history-error");
  stream.acknowledge(frames[1].id); t.mock.timers.tick(1000); await flush();
  assert.equal(reads, 3); stream.close();
});

test("hidden and disconnected panes stop history capture; pending reads cannot publish after close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const frames: any[] = []; let reads = 0, finish!: (s: TerminalSnapshot) => void;
  const stream = new TerminalHistory(async () => { reads++; return new Promise(resolve => { finish = resolve; }); }, frame => frames.push(frame));
  stream.wake(); t.mock.timers.tick(2000); assert.equal(reads, 0);
  stream.watch(true); t.mock.timers.tick(0); assert.equal(reads, 1);
  stream.close(); finish(snapshot()); await flush(); assert.equal(frames.length, 0);
});

test("identical screen captures do not duplicate history or retransmit pages", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const frames: any[] = [];
  const stream = new TerminalHistory(async () => snapshot(), frame => frames.push(frame));
  stream.watch(true); t.mock.timers.tick(1000); await flush(); stream.acknowledge(frames[0].id);
  for (let i = 0; i < 3; i++) { stream.wake(); t.mock.timers.tick(1000); await flush(); }
  assert.equal(frames.length, 1); stream.close();
});

test("sliding history sends an exact bounded reuse patch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const frames: any[] = []; let data = snapshot();
  const stream = new TerminalHistory(async () => data, frame => frames.push(frame));
  stream.watch(true); t.mock.timers.tick(1000); await flush();
  const first = frames[0]; stream.acknowledge(first.id);
  data = { ...data, lines: data.lines.slice(1).concat("new last row"), digest: "changed" };
  stream.wake(); t.mock.timers.tick(1000); await flush();
  const next = frames[1], patch = next.patch;
  assert.equal(patch.base, first.id); assert.equal(patch.count, 255);
  const restored = patch.before.concat(first.lines.slice(patch.from - first.start,
    patch.from - first.start + patch.count), patch.after);
  assert.deepEqual(restored, data.lines.slice(next.start));
  assert.ok(JSON.stringify(patch).length < JSON.stringify(restored).length);
  stream.close();
});
