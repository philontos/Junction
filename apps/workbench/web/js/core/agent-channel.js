import { projectContext, updateContextFields } from "../../../../../packages/agent-adapters/node/browser/context-model.js";
// Browser-owned conversation state. Commands are queried after a reconnect,
// never replayed; rendering and local editing do not depend on their receipts.
export const AGENT_PROTOCOL = "junction-agent/1";
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const messageOperation = operation => operation === "submit" || operation === "side";
export function createAgentChannel({ change = () => {}, receipt = () => {}, uuid = uid, localInputs = null } = {}) {
  let write = null, generation = 0, sequence = 0, runtimeVersion = 0, timer = null;
  let tailTimer = null, tailRequested = false, tailVersion = 0, tailAttempt = 0;
  const requests = new Map(), commands = new Map(), items = new Map(), interactions = new Map(), checks = new Map();
  const state = { connected: false, error: "", rows: [], models: [], modelsLoading: false, modelsError: "", commands: [], selection: null, runtime: null,
    cursor: null, loading: false, loaded: false, recentPending: false, backgroundLoading: false, loadingOlder: false, olderRequested: false, historyError: "" };
  // An evicted view releases its transcript/DOM, not the person's local sends.
  // These copies are never native history and restoring them never sends input.
  if (localInputs) {
    if (localInputs.threadId) state.runtime = { threadId: localInputs.threadId, status: "connecting" };
    for (const { row, command } of localInputs.entries) {
      state.rows.push({ ...row });
      commands.set(command.id, { ...command, state: command.state === "pending" ? "unknown" : command.state, retrying: false, retryOnConnect: false });
    }
  }
  const notify = kind => change(state, kind);
  function clearTail() {
    clearTimeout(tailTimer); tailTimer = null; tailRequested = false; tailAttempt = 0; tailVersion++;
  }
  function scheduleTail(delay = 150) {
    if (!tailRequested || !state.connected || state.loading || tailTimer !== null) return;
    tailTimer = setTimeout(async () => {
      tailTimer = null;
      if (!tailRequested || !state.connected || state.loading) return;
      const epoch = generation, version = tailVersion, attempt = ++tailAttempt;
      tailRequested = false;
      const synced = await history(false, { limit: 12, background: true });
      if (epoch !== generation || version !== tailVersion) return;
      // Completion and history persistence can arrive separately. Confirm once
      // after a short delay; failures get one more try, never an idle poll loop.
      if (attempt < 2 || !synced && attempt < 3) { tailRequested = true; scheduleTail(1000); }
      else if (!synced) { state.error ||= "末尾内容暂未同步，请重试。"; notify("error"); }
    }, delay);
  }
  function runtime(next) {
    const previous = state.runtime;
    state.runtime = next; runtimeVersion++;
    if (previous?.threadId === next.threadId && previous?.status === "active" && next.status === "idle") {
      tailVersion++; tailAttempt = 0; tailRequested = true; scheduleTail();
    }
  }
  const send = frame => { if (!write) throw new Error("连接已断开，操作未发送。"); write(JSON.stringify(frame)); };
  const queryReceipts = ids => { for (let i = 0; i < ids.length; i += 64) send({ type: "status", ids: ids.slice(i, i + 64) }); };
  function checkReceipt(id) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { checks.delete(id); reject(new Error("暂未收到响应。")); }, 8000);
      checks.set(id, { resolve, reject, timeout });
      try { queryReceipts([id]); }
      catch (error) { clearTimeout(timeout); checks.delete(id); reject(error); }
    });
  }
  function mark(command, value) {
    if (value.state === "delivered") {
      if (command.error && state.error === command.error) state.error = "";
      value = { ...value, error: "", retryOnConnect: false };
    }
    Object.assign(command, value); receipt(command);
    const check = checks.get(command.id);
    if (check) { clearTimeout(check.timeout); checks.delete(command.id); check.resolve(); }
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
      const id = uuid(), timeout = setTimeout(() => { requests.delete(id); reject(new Error("读取超时，请重试。")); }, operation === "status" ? 8000 : operation === "history" ? 15000 : 30000);
      requests.set(id, { resolve, reject, timeout, operation, runtimeVersion });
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
      items.set(row.id, row);
      if (live) {
        // Main inputs wait at the tail for their own native echo, so A cannot
        // move below B/C. Side markers have no echo in the main conversation.
        const pending = state.rows.findIndex(row => row.local && commands.get(row.commandId)?.operation === "submit");
        state.rows.splice(pending < 0 ? state.rows.length : pending, 0, row);
      }
    }
    if (item.kind === "user" && item.clientId) {
      state.rows = state.rows.filter(row => !(row.local && row.commandId === item.clientId));
      // The provider's exact input ID is delivery evidence even if its RPC
      // acknowledgement timed out. Never infer delivery from text or output.
      const command = commands.get(item.clientId);
      if (command?.operation === "submit" && command.state !== "delivered") {
        mark(command, { state: "delivered" }); poll();
      }
    }
  }
  async function history(older = false, { limit = state.loaded ? 48 : 12, background = false } = {}) {
    if (!state.connected || (older && !state.cursor)) return;
    if (state.loading) { if (older && !background && !state.loadingOlder) { state.olderRequested = true; notify("loading"); } return; }
    const epoch = generation, checkpoint = sequence;
    const initial = !state.loaded;
    if (older) state.recentPending = false;
    state.loading = true; state.loadingOlder = older; state.backgroundLoading = background;
    if (older) state.historyError = "";
    notify("loading");
    try {
      let page = await request("history", { cursor: older ? state.cursor : null, limit });
      if (!Array.isArray(page?.items)) throw new Error("历史记录响应不完整。");
      const collected = [...page.items], known = new Set(items.keys()), previousCursor = state.cursor;
      // Catch up a disconnected interval all the way to a known item, rather
      // than silently leaving a hole when more than one page arrived offline.
      while (!older && state.loaded && known.size && page.cursor && !page.items.some(item => known.has(item.id))) {
        const previous = page.cursor;
        page = await request("history", { cursor: previous });
        if (!Array.isArray(page?.items) || page.cursor === previous) throw new Error("历史记录分页未推进，请重试。");
        if (epoch !== generation) return;
        collected.unshift(...page.items);
      }
      if (epoch !== generation) return;
      if (older && page.cursor && page.cursor === state.cursor) throw new Error("历史记录分页未推进，请重试。");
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
      state.cursor = older || !state.loaded ? page.cursor : previousCursor; state.loaded = true;
      // Only warm the remainder of one recent page after its first paint.
      // Older hosts may ignore the hint and return 48; never trim their page or
      // manufacture a cursor, and do not drain an entire transcript in idle time.
      if (initial) state.recentPending = !!page.cursor && collected.length <= 12;
      notify(older ? "prepend" : "history");
      return true;
    } catch (error) { if (epoch === generation) {
      if (older) state.historyError = error.message;
      else if (!background) state.error = error.message;
      notify("error");
    } }
    finally { if (epoch === generation) {
      state.loading = false; state.loadingOlder = false; state.backgroundLoading = false; notify("loading");
      if (state.olderRequested) { state.olderRequested = false; void history(true); }
      scheduleTail();
    } }
  }
  function receive(raw) {
    let frame;
    try { frame = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { state.error = "此节点尚未支持统一会话，请升级节点。"; notify("error"); return; }
    if (frame.type === "ready") {
      if (state.runtime && state.runtime.threadId !== frame.state.threadId) { clearTail(); items.clear(); commands.clear(); state.rows = []; state.cursor = null; state.loaded = false; }
      state.connected = true; state.error = ""; state.runtime = frame.state; runtimeVersion++;
      state.models = frame.models; state.modelsLoading = !!frame.modelsLoading; state.modelsError = frame.modelsError || "";
      state.commands = frame.commands; state.capabilities = frame.capabilities || {}; state.selection = frame.selection;
      interactions.clear(); for (const interaction of frame.interactions || []) interactions.set(interaction.id, interaction);
      const ids = [...commands.values()].filter(c => ["pending", "unknown"].includes(c.state)).map(c => c.id);
      if (ids.length) { try { queryReceipts(ids); } catch { close(); return; } }
      notify("ready"); void history(); poll();
      for (const c of commands.values()) if (c.retryOnConnect) void retrySubmit(c.id);
    } else if (frame.type === "response") {
      const pending = requests.get(frame.id); if (!pending) return;
      requests.delete(frame.id); clearTimeout(pending.timeout);
      // A quiet-session probe may recover a missed terminal state, but a
      // delayed response must never roll back newer streaming/submit state.
      const result = frame.result;
      if (!frame.error && pending.operation === "status" && pending.runtimeVersion === runtimeVersion
        && result?.threadId === state.runtime?.threadId && result?.status) {
        const { threadId, model, effort, status, turnId, activity } = result;
        runtime({ threadId, model, effort, status, turnId, activity }); notify("state");
      }
      frame.error ? pending.reject(new Error(frame.error)) : pending.resolve(frame.result);
    } else if (frame.type === "receipt") {
      const command = commands.get(frame.id); if (!command) return;
      if (frame.state !== "delivered" && command.state === "delivered") return;
      mark(command, frame);
      // Native answers own their feedback and retry action in the prompt card.
      // The general notice retries history/connection, not a permission answer.
      if (frame.error && command.operation !== "answer" && !messageOperation(command.operation)) state.error = frame.error;
      notify("receipt"); poll();
    } else if (frame.type === "item") { upsert(frame.item); notify("content"); }
    else if (frame.type === "delta") {
      if (!items.has(frame.id)) upsert({ id: frame.id, turnId: frame.turnId, kind: frame.kind, nativeType: "stream", text: "" });
      const item = items.get(frame.id); item[frame.field] = (item[frame.field] || "") + frame.text;
      item.context = updateContextFields(item.context, item.text, item.detail || "");
      item[frame.field + "Length"] = frame.length; item.sequence = ++sequence; item.version++; notify("content");
    } else if (frame.type === "state") { runtime(frame.state); notify("state"); }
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
  function command(operation, args, reuseRow = null) {
    if (!state.connected && !messageOperation(operation)) { state.error = "连接尚未就绪，内容仍保留在输入框。"; notify("error"); return null; }
    if ([...commands.values()].filter(c => c.state === "pending").length >= 32) return null;
    for (const [id, c] of commands) if (commands.size >= 128 && c.state !== "pending" && !state.rows.some(row => row.local && row.commandId === id)) commands.delete(id);
    const value = { id: uuid(), operation, args, state: "pending", at: Date.now() };
    commands.set(value.id, value); receipt(value);
    if (messageOperation(operation)) {
      runtimeVersion++;
      if (reuseRow) { reuseRow.commandId = value.id; reuseRow.version++; }
      else state.rows.push({ id: "local:" + value.id, kind: "user", text: operation === "side" ? "/btw " + args.text : args.text, local: true, version: 0, commandId: value.id });
    }
    state.error = ""; notify("receipt");
    if (!state.connected) { mark(value, { state: "failed", error: "连接暂不可用，消息尚未发送。" }); notify("receipt"); return value.id; }
    try { send({ type: "command", id: value.id, operation, args }); }
    catch (error) { mark(value, { state: "unknown", error: error.message }); }
    poll(); return value.id;
  }
  async function retrySubmit(id) {
    const value = commands.get(id), row = state.rows.find(row => row.local && row.commandId === id);
    if (!row || !messageOperation(value?.operation) || value.retrying || !["failed", "unknown"].includes(value.state)) return;
    if (!state.connected) { value.retryOnConnect = true; return; }
    value.retryOnConnect = false;
    value.retrying = true; receipt(value); notify("receipt");
    try {
      // Uncertain sends only refresh evidence. A confirmed failure may create
      // a fresh native command, keeping the same message and attachments.
      if (value.state !== "failed") await Promise.all([checkReceipt(id), history(false, { background: true })]);
      if (value.state === "failed" && state.connected && state.rows.includes(row)) command(value.operation, value.args, row);
    } catch (error) { value.error = error.message; }
    finally { value.retrying = false; receipt(value); notify("receipt"); }
  }
  function removeFailedMessage(id) {
    const value = commands.get(id), row = state.rows.find(row => row.local && row.commandId === id);
    if (!row || !messageOperation(value?.operation) || value.state !== "failed" || value.retrying) return false;
    // This only discards an unsent browser row. Native history stays
    // authoritative, including a later echo carrying this exact client ID.
    value.retryOnConnect = false;
    commands.delete(id);
    state.rows = state.rows.filter(candidate => candidate !== row);
    notify("content"); poll();
    return true;
  }
  function close() {
    clearTail();
    generation++; write = null; state.connected = false; state.loading = false; state.loadingOlder = false; state.olderRequested = false; state.backgroundLoading = false; clearTimeout(timer);
    for (const pending of requests.values()) { clearTimeout(pending.timeout); pending.reject(new Error("连接已断开。")); }
    requests.clear();
    for (const check of checks.values()) { clearTimeout(check.timeout); check.reject(new Error("连接已断开。")); }
    checks.clear();
    for (const c of commands.values()) if (c.state === "pending") mark(c, { state: "unknown", error: "连接中断，结果尚未确认。" });
    notify("offline");
  }
  return { state, commands, interactions, receive, command, retrySubmit, removeFailedMessage, request, history, close,
    localInputs() {
      return { threadId: state.runtime?.threadId, entries: state.rows.filter(row => row.local && commands.has(row.commandId))
        .map(row => ({ row: { ...row }, command: { ...commands.get(row.commandId), retrying: false, retryOnConnect: false } })) };
    },
    prefetch() {
      if (state.recentPending && state.connected && !state.loading && !state.error) return history(true, { limit: 36, background: true });
    },
    open(sendMessage) { generation++; write = sendMessage; state.connected = false; notify("connecting"); },
    dismiss() { state.error = ""; notify("error"); },
  };
}
