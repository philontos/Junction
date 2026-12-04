import test from "node:test";
import assert from "node:assert/strict";
import { interactionStatus, interactionTone } from "./interaction-state.js";

test("every settled command state has a short label for the fixed rail", () => {
  const expected = { pending: "发送中", delivered: "已送达", failed: "未发送", unknown: "待确认" };
  for (const [state, label] of Object.entries(expected)) {
    assert.equal(interactionStatus(state), label);
    assert.ok(label.length <= 3, `${state} must fit the rail: ${label}`);
  }
});

test("states without a command never open the rail or repaint the border", () => {
  for (const state of [undefined, null, "", "idle", "superseded", "connected"]) {
    assert.equal(interactionStatus(state), "");
    assert.equal(interactionTone(state), "");
  }
});

test("only the four transport states are toned", () => {
  for (const state of ["pending", "delivered", "failed", "unknown"]) assert.equal(interactionTone(state), state);
});
