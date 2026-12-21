import { $, nodePath } from "../core/dom.js";
import { createAgentChannel, AGENT_PROTOCOL } from "../core/agent-channel.js";
import { createTranscriptView } from "./transcript-view.js";
import { createAgentMenu } from "./agent-menu.js";
import { button, element, interactionForm, renderAgentRow, hasAgentContent, runLabel } from "./agent-content.js";
import { showStatusPanel } from "./agent-status.js";
import { createAgentActivity } from "./agent-activity.js";

const sessions = new Map();
let active = null, mount, menu, field, hooks = {};
const allSessions = () => [...sessions.values()].flatMap(s => s.side ? [s, s.side] : [s]);
// Only browser-local sends survive transcript eviction. No DOM, native history,
// live sockets or private messages are persisted to browser storage.
const detachedInputs = new Map();
const sessionFor = id => active?.id === id ? active : sessions.get(id);
export function initAgentViews(callbacks) {
  hooks = callbacks; field = $("ti-field");
  mount = element("div", "ag-mount"); mount.id = "agent-view"; $("term").before(mount);
  menu = createAgentMenu($("term-input"), field);
  window.addEventListener("online", () => { for (const s of allSessions()) disconnect(s); if (active) connect(active); });
  document.addEventListener("visibilitychange", () => {
    // Mobile WebKit may suspend a socket without delivering its close event.
    // Retain the reading surface and drafts, but stop accumulating hidden output;
    // resume queries node receipts/history and never replays a command.
    if (document.hidden && document.body.classList.contains("mobile")) {
      for (const s of allSessions()) { s.activity.pause(); disconnect(s); }
    }
    // Desktop tab switching keeps healthy transports; rendering still sleeps.
    if (document.visibilityState !== "hidden" && active) { schedule(active); connect(active); refreshRecent(active); }
  });
  window.addEventListener("pagehide", () => { for (const s of allSessions()) disconnect(s); });
  window.addEventListener("pageshow", () => { if (active) { schedule(active); connect(active); refreshRecent(active); } });
}
function create(id, target, parent = null, sideId = null, localInputs = null) {
  const root = element("section", "ag-session");
  const viewport = element("div", "read-session ag-scroll"), scrollWrap = element("div", "ag-scroll-wrap"), forms = element("div", "ag-forms");
  const notice = element("div", "ag-notice"), note = element("span"), retry = button("重试", () => {
    if (s.channel.state.connected) { s.channel.dismiss(); void s.channel.history(); }
    else { disconnect(s); connect(s); }
  });
  notice.append(note, retry); notice.setAttribute("role", "status");
  const jump = button("", () => s.view.latest(), "ag-jump"); jump.hidden = true; jump.title = "回到最新内容"; jump.setAttribute("aria-label", jump.title); jump.innerHTML = '<span class="j-icon" data-icon="arrow-down" aria-hidden="true"></span>';
  const panel = element("div", "ag-panel"); panel.hidden = true;
  if (parent) {
    const bar = element("div", "ag-side-header");
    bar.append(button("← 主对话", () => selectSession(parent)), element("span", "", "临时旁支")); root.append(bar);
  }
  viewport.tabIndex = 0;
  scrollWrap.append(viewport, jump); root.append(scrollWrap, panel, forms, notice); mount.append(root);
  root.hidden = true;
  const s = { id, target, parent, sideId, root, viewport, forms, notice, note, retry, jump, panel,
    appendDraft(text) { hooks.append?.(id, text); },
    retrySubmit(commandId) {
      void s.channel.retrySubmit(commandId);
      if (!s.channel.state.connected) { disconnect(s); connect(s); }
    },
    removeFailedMessage(commandId) {
      if (s.channel.removeFailedMessage(commandId) && s === active) field.focus({ preventScroll: true });
    },
    interactionNodes: new Map(), deliveryNodes: new Map(), ws: null, timer: null, timeout: null, warmTimer: null, recentTimer: null, frame: null, retryDelay: 500, startupAttempts: 0, disposed: false, shown: false, lastUsed: Date.now() };
  s.channel = createAgentChannel({ localInputs, change: (_state, kind) => {
    if (kind === "content" || kind === "receipt" || kind === "prepend" || kind === "history" || kind === "ready") s.contentDirty = true;
    schedule(s);
  }, receipt: receipt => {
    hooks.receipt?.(s.id, receipt);
    if (!parent && receipt.operation === "side" && receipt.state === "delivered" && receipt.result?.sideId) openSide(s, receipt.result.sideId, receipt.id);
  } });
  s.activity = createAgentActivity(() => s.channel.request("status"));
  s.view = createTranscriptView(viewport, row => row === s.activity.row ? s.activity.node : renderAgentRow(s, row), following => { jump.hidden = following; }, () => {
    const state = s.channel.state;
    if (!s.shown || !state.loaded || !state.cursor) return false;
    if (!state.connected) { disconnect(s); connect(s); return false; }
    void s.channel.history(true); return true;
  });
  return s;
}
function selectSession(s) {
  const returning = active !== s;
  if (active && active !== s) { active.root.hidden = true; active.shown = false; active.activity.pause(); }
  active = s;
  (s.parent || s).showSide = !!s.parent;
  s.shown = true; s.lastUsed = Date.now(); s.root.hidden = false;
  if (s.parent) s.parent.lastUsed = s.lastUsed;
  hooks.scope?.(s.id, s.sideId || "");
  document.body.classList.add("agent-unified"); s.view.show(); schedule(s); connect(s);
  if (returning) refreshRecent(s);
}
function refreshRecent(s) {
  clearTimeout(s.recentTimer); s.recentTimer = null;
  // Keep the cached conversation and healthy socket. Notifications can be
  // missed while hidden even without a disconnect; reconcile on return.
  if (!s.channel.state.connected || !s.channel.state.loaded) return;
  s.recentTimer = setTimeout(() => {
    s.recentTimer = null;
    if (s.shown && !s.disposed && document.visibilityState !== "hidden") {
      void s.channel.history(false, { limit: 12, background: true });
    }
  }, 150); // Fast tab browsing only refreshes the view the person settles on.
}
function openSide(parent, sideId, operationId) {
  parent.openedSides ||= new Set();
  if (parent.disposed || parent.openedSides.has(operationId)) return;
  parent.openedSides.add(operationId);
  if (parent.openedSides.size > 128) parent.openedSides.delete(parent.openedSides.values().next().value);
  if (parent.side?.sideId !== sideId) {
    if (parent.side) destroy(parent.side);
    const query = new URLSearchParams(parent.target.query); query.set("side", sideId);
    parent.side = create(parent.id, { ...parent.target, query: query.toString() }, parent, sideId);
  }
  parent.showSide = true;
  if (active?.id === parent.id && active !== parent.side) selectSession(parent.side);
}
function schedule(s) {
  if (!s.shown || s.frame !== null || s.disposed || document.visibilityState === "hidden") return;
  s.frame = requestAnimationFrame(() => {
    s.frame = null; paint(s);
    if (s.channel.state.recentPending && s.warmTimer === null) s.warmTimer = setTimeout(() => {
      s.warmTimer = null;
      if (s.shown && !s.disposed && document.visibilityState !== "hidden") void s.channel.prefetch();
    }, 120);
  });
}
function paint(s) {
  const state = s.channel.state;
  const activityVisible = s.activity.update({ scope: state.runtime?.threadId, runtime: state.runtime, connected: state.connected,
    rows: state.rows, waitingForInput: s.channel.interactions.size > 0 });
  const waitingForResponse = activityVisible && s.activity.node.dataset.phase === "waiting";
  if (s.contentDirty || activityVisible !== s.activityVisible || waitingForResponse !== s.waitingForResponse) {
    s.contentDirty = false; s.activityVisible = activityVisible; s.waitingForResponse = waitingForResponse;
    const rows = state.rows.filter(hasAgentContent);
    if (activityVisible) {
      // Current work belongs before queued follow-ups. A delivered input may
      // still await its native echo, but waiting for its response belongs below it.
      let index = rows.length;
      while (index > 0 && rows[index - 1].local && rows[index - 1].kind === "user") {
        const command = s.channel.commands.get(rows[index - 1].commandId);
        if (waitingForResponse && command?.operation === "submit" && command.state === "delivered") break;
        index--;
      }
      rows.splice(index, 0, s.activity.row);
    }
    s.view.update(rows);
  }
  // Receipt polling updates the small status in place. Rebuilding the message
  // would reset its CSS animation every time the same pending receipt arrives.
  for (const [row, delivery] of s.deliveryNodes) {
    if (delivery.node.isConnected) delivery.update();
    else s.deliveryNodes.delete(row);
  }
  s.view.history({ loaded: state.loaded, hasMore: !!state.cursor, loading: state.olderRequested || state.loading && state.loadingOlder && !state.backgroundLoading, error: state.historyError });
  const unconfirmedInput = state.rows.some(row => row.local && s.channel.commands.get(row.commandId)?.state !== "delivered");
  s.note.textContent = unconfirmedInput && !state.connected ? "" : state.error || (!state.connected ? (activityVisible ? "" : state.loaded ? "正在恢复连接，已有内容仍可阅读…" : "正在连接会话…") : !state.loaded ? "正在读取最近对话…" : !state.rows.length && !activityVisible ? "会话已连接，可以开始输入。" : "");
  s.notice.hidden = !s.note.textContent; s.retry.hidden = !state.error;
  for (const [id, form] of s.interactionNodes) if (!s.channel.interactions.has(id)) { form.node.remove(); s.interactionNodes.delete(id); }
  for (const [id, interaction] of s.channel.interactions) {
    if (!s.interactionNodes.has(id)) { const form = interactionForm(s, interaction); s.interactionNodes.set(id, form); s.forms.append(form.node); }
    s.interactionNodes.get(id).update();
  }
  if (s === active) {
    hooks.change?.(s.id);
  }
}
function disconnect(s) {
  clearTimeout(s.timer); clearTimeout(s.timeout); s.timer = s.timeout = null;
  clearTimeout(s.warmTimer); s.warmTimer = null;
  clearTimeout(s.recentTimer); s.recentTimer = null;
  const ws = s.ws; s.ws = null;
  if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; ws.close(); }
  s.channel.close();
}
function connect(s) {
  if (s.ws || !s.shown || s.disposed || document.visibilityState === "hidden") return;
  const query = new URLSearchParams(s.target.query); query.set("protocol", AGENT_PROTOCOL);
  const ws = s.ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${nodePath("/pty?" + query)}`);
  const current = () => s.ws === ws && !s.disposed;
  ws.onopen = () => {
    if (!current()) return;
    clearTimeout(s.timeout);
    s.channel.open(data => { if (!current() || ws.readyState !== 1) throw new Error("连接中断"); ws.send(data); });
  };
  ws.onmessage = event => {
    if (!current()) return;
    let frame; try { frame = JSON.parse(event.data); } catch { s.channel.receive(event.data); return; }
    if (frame.type === "side" && !s.parent && s.channel.commands.has(frame.id)) openSide(s, frame.sideId, frame.id);
    s.channel.receive(frame);
    if (s.channel.state.connected) { s.retryDelay = 500; s.startupAttempts = 0; }
    else if (frame.type === "unavailable" && frame.retryable && s.startupAttempts < 3) {
      disconnect(s); s.timer = setTimeout(() => { s.timer = null; connect(s); }, 500 * 2 ** s.startupAttempts++);
    }
  };
  ws.onclose = event => {
    if (!current()) return;
    disconnect(s);
    if (event.code !== 1008 && s.shown) {
      s.timer = setTimeout(() => { s.timer = null; connect(s); }, s.retryDelay);
      s.retryDelay = Math.min(15000, s.retryDelay * 2);
    }
  };
  ws.onerror = () => { if (current()) ws.close(); };
  s.timeout = setTimeout(() => { if (current()) ws.close(); }, 15000);
}
export function openAgentView(id, target) {
  if (!mount) return;
  if (active && active.id !== id) closeAgentView();
  let s = sessions.get(id);
  if (s && s.target.query !== target.query) { disposeAgentView(id); s = null; }
  if (!s) {
    const saved = detachedInputs.get(id); detachedInputs.delete(id);
    const matching = saved?.query === target.query ? saved : null;
    s = create(id, target, null, null, matching?.main); sessions.set(id, s);
    if (matching?.side) {
      const query = new URLSearchParams(target.query); query.set("side", matching.side.id);
      s.side = create(id, { ...target, query: query.toString() }, s, matching.side.id, matching.side.inputs);
      s.showSide = matching.showSide; s.openedSides = new Set(matching.openedSides);
    }
  }
  selectSession(s.showSide && s.side ? s.side : s);
  for (const old of [...sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (sessions.size <= 6) break;
    if (old !== s) disposeAgentView(old.id, true);
  }
}
export function closeAgentView() {
  menu?.hide(); document.body.classList.remove("agent-unified");
  // Navigation keeps accepted/in-flight sends alive. Only page departure,
  // disposal or the six-view cache limit closes the connection.
  if (active) { active.root.hidden = true; active.shown = false; active.activity.pause(); active = null; }
}
export function disposeAgentView(id, evict = false) {
  if (!evict) detachedInputs.delete(id);
  const s = sessions.get(id); if (!s) return;
  if (evict) {
    const main = s.channel.localInputs(), side = s.side?.channel.localInputs();
    if (main.entries.length || side?.entries.length) detachedInputs.set(id, { query: s.target.query, main,
      side: side ? { id: s.side.sideId, inputs: side } : null, showSide: s.showSide, openedSides: [...(s.openedSides || [])] });
  }
  if (active?.id === id) closeAgentView();
  if (s.side) destroy(s.side);
  destroy(s); sessions.delete(id);
}
function destroy(s) {
  s.disposed = true; s.activity.pause(); disconnect(s); s.view.dispose(); s.root.remove();
  if (s.frame !== null) cancelAnimationFrame(s.frame);
}
export function agentState(id) {
  const s = sessionFor(id), state = s?.channel.state;
  return { connected: !!state?.connected, error: state?.error || "", pending: [...(s?.channel.commands.values() || [])].filter(c => c.state === "pending").length,
    running: state?.runtime?.status === "active", label: runLabel(state?.runtime?.status),
    stopping: [...(s?.channel.commands.values() || [])].some(c => c.operation === "interrupt" && c.state === "pending") };
}
export function stopAgent(id) {
  const s = sessionFor(id), state = agentState(id);
  if (!s || !state.connected || !state.running || state.stopping) return null;
  return s.channel.command("interrupt", {});
}
function showCommands(s, query) {
  if (!s) return;
  menu.show("指令", s.channel.state.commands.filter(c => c.name.startsWith(query.toLowerCase())).map(c => ({ ...c, label: "/" + c.name })),
    command => { if (runCommand(s, command) && /^\/[\w-]*\s*$/.test(field.value)) hooks.edit?.(s.id, ""); }, "commands");
}
function showModels(s) {
  if (!s) return;
  if (s.channel.state.modelsLoading || s.channel.state.modelsError) {
    menu.show("正在读取模型…", [], () => {}, "models-loading", "对话可以继续阅读。");
    void s.channel.request("models").then(result => {
      s.channel.receive({ type: "selection", ...result });
      if (s === active && menu.mode === "models-loading") showModels(s);
    }).catch(error => {
      if (s === active && menu.mode === "models-loading") menu.show("模型列表暂时不可用", [{ label: "重试", description: error.message }], () => showModels(s), "models-error");
    });
    return;
  }
  menu.show("下一轮使用的模型", s.channel.state.models.map(m => ({ ...m, label: m.name })), model => {
    const apply = effort => s.channel.command("model", { model: model.id, effort });
    if (model.efforts.length > 1) menu.show(model.name + " · 推理强度", model.efforts.map(e => ({ label: e, value: e,
      description: e === model.defaultEffort ? "默认" : "" })), option => apply(option.value), "effort");
    else apply(model.defaultEffort || null);
  }, "models");
}
function runCommand(s, command) {
  menu.hide(); s.panel.hidden = true;
  if (command.kind === "model") { showModels(s); return true; }
  if (command.kind === "help") { showCommands(s, ""); return true; }
  if (command.kind === "side") return !!s.channel.command("side", { text: "", images: [] });
  if (command.kind === "interrupt") return !!stopAgent(s.id);
  if (command.kind === "status") {
    showStatusPanel(s.panel, () => s.channel.request("status", { quota: true })); return true;
  }
  return !!s.channel.command(command.kind, {});
}
export function agentDraftChanged(text) {
  if (!active || !menu) return;
  const match = /^\/([\w-]*)$/.exec(text);
  if (match) showCommands(active, match[1]);
  else if (menu.mode === "commands") menu.hide();
}
export function agentKey(event) {
  if (!active) return false;
  if (menu.key(event)) return true;
  if (event.key === "Escape" && !active.panel.hidden) { active.panel.hidden = true; event.preventDefault(); return true; }
  if (event.ctrlKey && event.key.toLowerCase() === "c" && field.selectionStart === field.selectionEnd) {
    event.preventDefault(); stopAgent(active.id); return true;
  }
  return false;
}
export function submitAgent(id, text, images) {
  const s = sessionFor(id); if (!s) return null;
  if (text.trimStart().startsWith("/")) {
    const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim()), command = match && s.channel.state.commands.find(c => c.name === match[1]);
    if (command?.kind === "side") {
      const operationId = s.channel.command("side", { text: match[2] || "", images });
      return operationId ? { id: operationId } : null;
    }
    if (!command || match[2]?.trim() || images.length) {
      s.channel.receive({ type: "notice", message: "此指令或参数尚未接入。输入 /help 查看可用指令；内容未发送给模型。" }); return null;
    }
    return runCommand(s, command) ? { command: true } : null;
  }
  menu.hide(); const operationId = s.channel.command("submit", { text, images });
  if (operationId) s.view.latest();
  return operationId ? { id: operationId } : null;
}
