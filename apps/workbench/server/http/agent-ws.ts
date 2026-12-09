import type WebSocket from "ws";
import type { Task } from "../core/db.js";
import { AGENT_PROTOCOL, type AgentTaskSession } from "../session/agent-session.js";

const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
const validText = (s: unknown, max = 4096): s is string => typeof s === "string" && s.length <= max;

export function attachAgentSocket(ws: WebSocket, task: Task,
  get: (task: Task) => Promise<AgentTaskSession>, owned: () => boolean, sideId: string | null = null) {
  if (!owned()) { ws.close(1008, "task unavailable"); return; }
  if (sideId !== null && !validId(sideId)) { ws.close(1008, "invalid side"); return; }
  let session: AgentTaskSession | null = null, unsubscribe: (() => void) | null = null, reads = 0;
  const alive = () => ws.readyState === ws.OPEN && owned();
  const send = (value: object) => {
    if (!owned()) { ws.close(1008, "task unavailable"); return; }
    if (!alive()) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.close(1013, "slow consumer"); return; }
    ws.send(JSON.stringify(value));
  };
  send({ type: "hello", protocol: AGENT_PROTOCOL });
  const opening = get(task).then(value => {
    if (!alive()) return;
    if (sideId !== null) value = value.sideSession(sideId);
    session = value;
    unsubscribe = session.listen(event => {
      send(event);
      if ((event as any).type === "offline") ws.close(1012, "agent disconnected");
    });
    send({ type: "ready", ...session.snapshot() });
  }).catch(error => send({ type: "unavailable", message: error.message || "无法连接会话。", retryable: !!error.retryable }));
  ws.on("message", async raw => {
    let frame: any;
    try { frame = JSON.parse(raw.toString()); } catch { ws.close(1008, "invalid frame"); return; }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) { ws.close(1008, "invalid frame"); return; }
    if (!alive()) { ws.close(1008, "task unavailable"); return; }
    if (frame.type === "command" && validId(frame.id)) {
      if (!session) { send({ type: "receipt", id: frame.id, state: "failed", error: "会话尚未连接，操作未发送。" }); return; }
      send(session.execute(frame.id, frame.operation, frame.args, alive));
    } else if (frame.type === "status" && Array.isArray(frame.ids) && frame.ids.length <= 64 && frame.ids.every(validId)) {
      await opening;
      for (const id of frame.ids) send(session?.receipt(id) || { type: "receipt", id, state: "unknown" });
    } else if (frame.type === "request" && validId(frame.id) && reads < 8) {
      reads++;
      try {
        await opening;
        if (!session || !alive()) throw new Error("会话尚未连接。");
        let result: unknown;
        if (frame.operation === "history" && (frame.args?.cursor == null || validText(frame.args.cursor))) result = await session.history(frame.args?.cursor, frame.args?.limit);
        else if (frame.operation === "models") result = { models: await session.models(), selection: session.selection };
        else if (frame.operation === "status") result = await session.status({ quota: frame.args?.quota === true });
        else if (frame.operation === "detail" && validText(frame.args?.id, 256) && validText(frame.args?.turnId, 256)
          && ["text", "detail"].includes(frame.args?.field) && Number.isSafeInteger(frame.args?.offset) && frame.args.offset >= 0) {
          result = await session.detail(frame.args.id, frame.args.turnId, frame.args.field, frame.args.offset);
        } else throw new Error("无效的请求。");
        send({ type: "response", id: frame.id, result });
      } catch (error) { send({ type: "response", id: frame.id, error: error instanceof Error ? error.message : "读取失败" }); }
      finally { reads--; }
    } else ws.close(1008, "invalid request");
  });
  ws.on("close", () => unsubscribe?.());
}
