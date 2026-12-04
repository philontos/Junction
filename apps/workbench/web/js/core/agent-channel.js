import { projectContext, updateContextFields } from "../../../../../packages/agent-adapters/node/browser/context-model.js";
// Browser-owned conversation state. Commands are queried after a reconnect,
// never replayed; rendering and local editing do not depend on their receipts.
export const AGENT_PROTOCOL = "junction-agent/1";
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
export function createAgentChannel({ change = () => {}, receipt = () => {}, uuid = uid } = {}) {
  let write = null, generation = 0, sequence = 0, timer = null;
  const requests = new Map(), commands = new Map(), items = new Map(), interactions = new Map();
  const state = { connected: false, error: "", rows: [], models: [], modelsLoading: false, modelsError: "", commands: [], selection: null, runtime: null,
    cursor: null, loading: false, loaded: false, recentPending: false, backgroundLoading: false };
  const notify = kind => change(state, kind);
  const send = frame => { if (!write) throw new Error("连接已断开，操作未发送。"); write(JSON.stringify(frame)); };
  const queryReceipts = ids => { for (let i = 0; i < ids.length; i += 64) send({ type: "status", ids: ids.slice(i, i + 64) }); };
  function mark(command, value) {
    if (value.state === "delivered") {
      if (command.error && state.error === command.error) state.error = "";
      value = { ...value, error: "" };
    }
    Object.assign(command, value); receipt(command);
  }
  function poll() {
    clearTimeout(timer);
    if (!state.connected || ![...commands.values()].some(c => c.state === "pending")) return;
    timer = setTimeout(() => {
      const ids = [];
      for (const c of commands.values()) if (c.state === "pending") {
        if (Date.now() - c.at > 30000) mark(c, { state: "unknown", error: "操作结果尚未确认，请先核对会话。" });
        else ids.push(c.id);
      }
      if (ids.length) { try { queryReceipts(ids); } catch { close(); return; } }
      notify("receipt"); poll();
    }, 2000);
  }
  function request(operation, args = {}) {
    if (!state.connected) return Promise.reject(new Error(state.error || "正在连接会话。"));
    return new Promise((resolve, reject) => {
      const id = uuid(), timeout = setTimeout(() => { requests.delete(id); reject(new Error("读取超时，请重试。")); }, 30000);
      requests.set(id, { resolve, reject, timeout });
      try { send({ type: "request", id, operation, args }); }
      catch (error) { clearTimeout(timeout); requests.delete(id); reject(error); }
    });
  }
  function upsert(item, live = true) {
    if (item.context) item = { ...item, ...projectContext(item.context), title: item.title || projectContext(item.context).title };
    const old = items.get(item.id);
    if (old) { const open = old.open; Object.assign(old, item, { open, version: old.version + 1, sequence: ++sequence }); }
    else {
      const row = { ...item, version: 0, sequence: ++sequence, open: false };
      items.set(row.id, row); if (live) state.rows.push(row);
    }
    if (item.kind === "user" && item.clientId) {
      state.rows = state.rows.filter(row => row.id !== "local:" + item.clientId);
      // The provider's exact input ID is delivery evidence even if its RPC
      // acknowledgement timed out. Never infer delivery from text or output.
      const command = commands.get(item.clientId);
      if (command?.operation === "submit" && command.state !== "delivered") {
        mark(command, { state: "delivered" }); poll();
      }
    }
  }
  async function history(older = false, { limit = state.loaded ? 48 : 12, background = false } = {}) {
    if (state.loading || !state.connected || (older && !state.cursor)) return;
    const epoch = generation, checkpoint = sequence;
    const initial = !state.loaded;
    if (older) state.recentPending = false;
    state.loading = true; state.backgroundLoading = background; notify("loading");
    try {
      let page = await request("history", { cursor: older ? state.cursor : null, limit });
      const collected = [...page.items], known = new Set(items.keys()), previousCursor = state.cursor;
      // Catch up a disconnected interval all the way to a known item, rather
      // than silently leaving a hole when more than one page arrived offline.
      while (!older && state.loaded && known.size && page.cursor && !page.items.some(item => known.has(item.id))) {
        page = await request("history", { cursor: page.cursor });
        if (epoch !== generation) return;
        collected.unshift(...page.items);
      }
      if (epoch !== generation) return;
      const incoming = [];
      for (const item of collected) {
        const old = items.get(item.id);
        if (!old) upsert(item, false);
        else if (old.sequence <= checkpoint) upsert(item, false);
        incoming.push(items.get(item.id));
      }
      const incomingIds = new Set(incoming.map(item => item.id));
      const anchor = state.rows.findIndex(row => incomingIds.has(row.id));
      if (anchor >= 0) {
        const before = state.rows.slice(0, anchor).filter(row => !incomingIds.has(row.id));
        const after = state.rows.slice(anchor).filter(row => !incomingIds.has(row.id));
        state.rows = before.concat(incoming, after);
      } else if (older || !state.loaded) state.rows = incoming.concat(state.rows);
      else {
        const live = state.rows.filter(row => !row.local), local = state.rows.filter(row => row.local);
        state.rows = live.concat(incoming, local);
      }
      state.cursor = older || !state.loaded ? page.cursor : previousCursor; state.loaded = true; state.failedHistoryOlder = false;
      // Only warm the remainder of one recent page after its first paint.
      // Older hosts may ignore the hint and return 48; never trim their page or
      // manufacture a cursor, and do not drain an entire transcript in idle time.
      if (initial) state.recentPending = !!page.cursor && collected.length <= 12;
      notify(older ? "prepend" : "history");
    } catch (error) { if (epoch === generation && !background) { state.error = error.message; state.failedHistoryOlder = older; notify("error"); } }
    finally { if (epoch === generation) { state.loading = false; state.backgroundLoading = false; notify("loading"); } }
  }
  function receive(raw) {
    let frame;
    try { frame = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { state.error = "此节点尚未支持统一会话，请升级节点。"; notify("error"); return; }
    if (frame.type === "ready") {
      if (state.runtime && state.runtime.threadId !== frame.state.threadId) { items.clear(); state.rows = []; state.cursor = null; state.loaded = false; }
      state.connected = true; state.error = ""; state.runtime = frame.state;
      state.models = frame.models; state.modelsLoading = !!frame.modelsLoading; state.modelsError = frame.modelsError || "";
      state.commands = frame.commands; state.capabilities = frame.capabilities || {}; state.selection = frame.selection;
      interactions.clear(); for (const interaction of frame.interactions || []) interactions.set(interaction.id, interaction);
      const ids = [...commands.values()].filter(c => ["pending", "unknown"].includes(c.state)).map(c => c.id);
      if (ids.length) { try { queryReceipts(ids); } catch { close(); return; } }
      notify("ready"); void history(); poll();
    } else if (frame.type === "response") {
      const pending = requests.get(frame.id); if (!pending) return;
      requests.delete(frame.id); clearTimeout(pending.timeout);
      frame.error ? pending.reject(new Error(frame.error)) : pending.resolve(frame.result);
    } else if (frame.type === "receipt") {
      const command = commands.get(frame.id); if (!command) return;
      if (frame.state !== "delivered" && command.state === "delivered") return;
      mark(command, frame);
      // Native answers own their feedback and retry action in the prompt card.
      // The general notice retries history/connection, not a permission answer.
      if (frame.error && command.operation !== "answer") state.error = frame.error;
      notify("receipt"); poll();
    } else if (frame.type === "item") { upsert(frame.item); notify("content"); }
    else if (frame.type === "delta") {
      if (!items.has(frame.id)) upsert({ id: frame.id, turnId: frame.turnId, kind: frame.kind, nativeType: "stream", text: "" });
      const item = items.get(frame.id); item[frame.field] = (item[frame.field] || "") + frame.text;
      item.context = updateContextFields(item.context, item.text, item.detail || "");
      item[frame.field + "Length"] = frame.length; item.sequence = ++sequence; item.version++; notify("content");
    } else if (frame.type === "state") { state.runtime = frame.state; notify("state"); }
    else if (frame.type === "selection") {
      state.selection = frame.selection; state.models = frame.models; state.modelsLoading = !!frame.modelsLoading; state.modelsError = frame.modelsError || ""; notify("selection");
    }
    else if (frame.type === "interaction") { interactions.set(frame.interaction.id, frame.interaction); notify("interactions"); }
    else if (frame.type === "resolved") { interactions.delete(frame.id); notify("interactions"); }
    else if (["unavailable", "notice", "offline"].includes(frame.type)) {
      if (frame.type !== "notice") state.connected = false;
      state.error = frame.message; notify("error");
    }
  }
  function command(operation, args) {
    if (!state.connected) { state.error = "连接尚未就绪，内容仍保留在输入框。"; notify("error"); return null; }
    if ([...commands.values()].filter(c => c.state === "pending").length >= 32) return null;
    for (const [id, c] of commands) if (commands.size >= 128 && c.state !== "pending") commands.delete(id);
    const value = { id: uuid(), operation, args, state: "pending", at: Date.now() };
    commands.set(value.id, value); receipt(value);
    if (operation === "submit") {
      const row = { id: "local:" + value.id, kind: "user", text: args.text, local: true, version: 0, commandId: value.id };
      state.rows.push(row);
    }
    state.error = ""; notify("receipt");
    try { send({ type: "command", id: value.id, operation, args }); }
    catch (error) { mark(value, { state: "unknown", error: error.message }); }
    poll(); return value.id;
  }
  function close() {
    generation++; write = null; state.connected = false; state.loading = false; state.backgroundLoading = false; clearTimeout(timer);
    for (const pending of requests.values()) { clearTimeout(pending.timeout); pending.reject(new Error("连接已断开。")); }
    requests.clear();
    for (const c of commands.values()) if (c.state === "pending") mark(c, { state: "unknown", error: "连接中断，结果尚未确认。" });
    notify("offline");
  }
  return { state, commands, interactions, receive, command, request, history, close,
    prefetch() {
      if (state.recentPending && state.connected && !state.loading && !state.error) return history(true, { limit: 36, background: true });
    },
    open(sendMessage) { generation++; write = sendMessage; state.connected = false; notify("connecting"); },
    dismiss() { state.error = ""; notify("error"); },
  };
}
