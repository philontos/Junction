import test from "node:test";
import assert from "node:assert/strict";
import { createMenuState } from "./terminal-menu-state.js";

const menu = (selected = 0, id = "models") => ({ id, selected, items: [1, 2, 3] });
function fixture() {
  let shown = null, timeout = null;
  const state = createMenuState({ draw: (_menu, target) => { shown = target; }, clear: () => { shown = null; },
    schedule: callback => { timeout = callback; return 1; }, cancel: () => { timeout = null; } });
  const key = (id, text) => state.receipt({ id, kind: "input", text, state: "pending" });
  return { state, key, delivered: id => state.receipt({ id, state: "delivered" }),
    get shown() { return shown; }, expire() { timeout?.(); } };
}

test("rapid local navigation stays ahead of intermediate remote screens without changing input", () => {
  const f = fixture(); f.state.update(menu());
  f.key("a", "\x1b[B"); assert.equal(f.shown, 1);
  f.key("b", "\x1b[B"); assert.equal(f.shown, 2);
  f.state.update(menu(1)); assert.equal(f.shown, 2);
  f.delivered("a"); f.delivered("b"); assert.equal(f.shown, 2, "delivery is not a menu paint");
  f.state.update(menu(2)); assert.equal(f.shown, null);
});

test("a matching early screen cannot acknowledge pending navigation", () => {
  const f = fixture(); f.state.update(menu());
  f.key("a", "\x1b[B"); f.state.update(menu(1));
  assert.equal(f.shown, 1);
  f.delivered("a"); assert.equal(f.shown, null);
});

test("full lists wrap and coalesced remote repaint reconciles a cancelling key burst", () => {
  const f = fixture(); f.state.update(menu());
  f.key("a", "\x1bOA"); assert.equal(f.shown, 2);
  f.key("b", "\x1bOB"); assert.equal(f.shown, 0);
  f.delivered("a"); f.delivered("b"); assert.equal(f.shown, 0);
  f.state.update(menu()); assert.equal(f.shown, null);
});

test("Enter retains the pointed-to item until the remote menu changes", () => {
  const f = fixture(); f.state.update(menu());
  f.key("a", "\x1b[B"); f.key("b", "\r"); assert.equal(f.shown, 1);
  f.delivered("a"); f.delivered("b"); assert.equal(f.shown, 1);
  f.state.update(menu(0, "effort")); assert.equal(f.shown, null);
  f.key("c", "\x1b[B"); assert.equal(f.shown, 1);
});

test("disconnect, rejected input, expiry, cancellation and disposal discard the projection", () => {
  for (const end of [f => f.state.update(null), f => f.state.receipt({ id: "a", state: "failed" }),
    f => f.state.receipt({ id: "a", state: "unknown" }), f => f.expire(), f => f.key("b", "\x1b"), f => f.state.dispose()]) {
    const f = fixture(); f.state.update(menu()); f.key("a", "\x1b[B"); end(f);
    assert.equal(f.shown, null);
    f.delivered("a"); assert.equal(f.shown, null, "late receipts cannot revive an overlay");
  }
});
