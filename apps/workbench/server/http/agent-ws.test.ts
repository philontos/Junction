import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { attachAgentSocket } from "./agent-ws.js";

class Socket extends EventEmitter {
  OPEN = 1; readyState = 1; bufferedAmount = 0; frames: any[] = []; code = 0;
  send(raw: string) { this.frames.push(JSON.parse(raw)); }
  close(code: number) { this.code = code; this.readyState = 3; this.emit("close"); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test("an unavailable task is rejected before any native session is opened", () => {
  const ws = new Socket(); let opened = false;
  attachAgentSocket(ws as any, {} as any, async () => { opened = true; return {} as any; }, () => false);
  assert.equal(opened, false); assert.equal(ws.code, 1008);
});
test("malformed JSON values cannot crash the websocket handler", async () => {
  const ws = new Socket();
  attachAgentSocket(ws as any, {} as any, async () => ({ snapshot: () => ({}), listen: () => () => {} }) as any, () => true);
  await tick(); ws.emit("message", Buffer.from("null")); await tick(); assert.equal(ws.code, 1008);
});
test("ownership is checked again before a read or command reaches a session", async () => {
  const ws = new Socket(); let owned = true, executed = false;
  attachAgentSocket(ws as any, {} as any, async () => ({ snapshot: () => ({}), listen: () => () => {},
    execute() { executed = true; } }) as any, () => owned);
  await tick(); owned = false;
  ws.emit("message", Buffer.from(JSON.stringify({ type: "command", id: "owned", operation: "compact", args: {} })));
  await tick(); assert.equal(executed, false); assert.equal(ws.code, 1008);
});
