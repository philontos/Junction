import test from "node:test";
import assert from "node:assert/strict";
import { createHistoryState } from "./terminal-history-state.js";

const head = id => ({ type: "terminal-history", id, cols: 80, rows: 20, history: 580, total: 600, start: 400,
  lines: Array.from({ length: 200 }, (_, i) => `${id} ${i + 400}`), truncated: false });

test("new output cannot alter a frozen view or release its server history", () => {
  const acks = [], requests = [], changes = [];
  const state = createHistoryState({ ack: id => acks.push(id), page: (...args) => { requests.push(args); return true; }, change: (...args) => changes.push(args) });
  state.receive({ type: "terminal-history-ready", available: true });
  state.receive(head("one")); const frozen = state.hold(); state.receive(head("two"));
  assert.deepEqual(acks, ["one"]); assert.equal(frozen.id, "one");
  state.older(); state.older(); assert.deepEqual(requests, [["one", 400]]);
  state.receive({ type: "terminal-history-page", id: "two", start: 399, lines: ["wrong snapshot"] });
  assert.equal(frozen.start, 400);
  state.receive({ type: "terminal-history-page", id: "one", start: 398, lines: ["one 398", "one 399"] });
  assert.equal(frozen.start, 398); assert.equal(frozen.lines[2], "one 400");
  assert.deepEqual(changes.at(-1), ["page", 2]);
  state.release(); assert.equal(state.latest.id, "two"); assert.deepEqual(acks, ["one", "two"]);
});

test("disconnection retains cached rows and never fetches an old snapshot from a new connection", () => {
  let requests = 0;
  const state = createHistoryState({ ack() {}, page() { requests++; return true; } });
  state.receive({ type: "terminal-history-ready", available: true }); state.receive(head("before"));
  const frozen = state.hold(); state.receive({ type: "terminal-history-offline" });
  state.receive({ type: "terminal-history-ready", available: true }); state.receive(head("after"));
  assert.equal(state.older(), false); assert.equal(requests, 0); assert.equal(frozen.lines[0], "before 400");
  state.release(); assert.equal(state.latest.id, "after");
});

test("malformed or overlapping pages cannot duplicate or replace loaded content", () => {
  const state = createHistoryState({ ack() {}, page() { return true; } });
  state.receive({ ...head("bad"), cols: 0 }); assert.equal(state.latest, null);
  state.receive(head("good")); const frozen = state.hold();
  state.receive({ type: "terminal-history-page", id: "good", start: 399, lines: ["x", "y"] });
  assert.equal(frozen.start, 400); assert.equal(frozen.lines.length, 200);
});

test("sliding head patches use absolute rows even after loading older pages", () => {
  const acks = [];
  const state = createHistoryState({ ack: id => acks.push(id), page() { return true; } });
  state.receive(head("one")); const frozen = state.hold();
  state.receive({ type: "terminal-history-page", id: "one", start: 398, lines: ["older 398", "older 399"] });
  const next = { ...head("two"), total: 601, start: 401 };
  delete next.lines;
  state.receive({ ...next, patch: { base: "one", from: 401, count: 199, before: [], after: ["new 600"] } });
  assert.equal(frozen.lines[2], "one 400"); assert.deepEqual(acks, ["one"]);
  state.release();
  assert.equal(state.latest.lines[0], "one 401"); assert.equal(state.latest.lines.at(-1), "new 600");
  assert.equal(state.latest.lines.length, 200); assert.deepEqual(acks, ["one", "two"]);
  state.receive({ ...next, id: "bad", patch: { base: "one", from: 401, count: 199, before: [], after: ["bad"] } });
  assert.equal(state.latest.id, "two");
});
