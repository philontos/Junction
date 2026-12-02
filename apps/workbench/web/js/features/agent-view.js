import { $, nodePath } from "../core/dom.js";
import { createAgentChannel, AGENT_PROTOCOL } from "../core/agent-channel.js";
import { createTranscriptView } from "./transcript-view.js";
import { createAgentMenu } from "./agent-menu.js";
import { button, element, interactionForm, renderAgentRow, statusContent, runLabel } from "./agent-content.js";

const sessions = new Map();
let active = null, mount, menu, toolbar, modelButton, stopButton, field, hooks = {};
export function initAgentViews(callbacks) {
  hooks = callbacks; field = $("ti-field");
  mount = element("div", "ag-mount"); mount.id = "agent-view"; $("term").before(mount);
  toolbar = element("div", "ag-toolbar"); $("term-input").prepend(toolbar);
  menu = createAgentMenu($("term-input"), field);
  modelButton = button("模型", () => showModels(active));
  stopButton = button("停止", () => active?.channel.command("interrupt", {}));
  const commands = button("/", () => showCommands(active, "")); commands.setAttribute("aria-label", "可用指令");
  toolbar.append(commands, modelButton, stopButton);
  window.addEventListener("online", () => { for (const s of sessions.values()) disconnect(s); if (active) connect(active); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { for (const s of sessions.values()) disconnect(s); }
    else if (active) connect(active);
  });
}
function create(id, target) {
  const root = element("section", "ag-session"), historyButton = button("加载更早的内容", () => s.channel.history(true));
  const viewport = element("div", "read-session ag-scroll"), scrollWrap = element("div", "ag-scroll-wrap"), forms = element("div", "ag-forms");
  const notice = element("div", "ag-notice"), note = element("span"), retry = button("重试", () => {
    if (s.channel.state.connected) { s.channel.dismiss(); void s.channel.history(); }
    else { disconnect(s); connect(s); }
  });
  notice.append(note, retry); notice.setAttribute("role", "status");
  const jump = button("↓", () => s.view.latest(), "ag-jump"); jump.hidden = true; jump.title = "回到最新内容";
  const panel = element("div", "ag-panel"); panel.hidden = true;
  scrollWrap.append(viewport, jump); root.append(historyButton, scrollWrap, panel, forms, notice); mount.append(root);
  const s = { id, target, root, viewport, historyButton, forms, notice, note, retry, jump, panel,
    appendDraft(text) { hooks.append?.(id, text); },
    interactionNodes: new Map(), ws: null, timer: null, timeout: null, frame: null, retryDelay: 500, startupAttempts: 0, disposed: false, shown: false, lastUsed: Date.now() };
  s.channel = createAgentChannel({ change: (_state, kind) => {
    if (kind === "content" || kind === "receipt" || kind === "prepend" || kind === "history" || kind === "ready") s.contentDirty = true;
    schedule(s);
  }, receipt: receipt => {
    const echo = s.channel.state.rows.find(row => row.commandId === receipt.id); if (echo) echo.version++;
    hooks.receipt?.(s.id, receipt);
  } });
  s.view = createTranscriptView(viewport, row => renderAgentRow(s, row), following => { jump.hidden = following; });
  return s;
}
function schedule(s) {
  if (!s.shown || s.frame !== null || s.disposed) return;
  s.frame = requestAnimationFrame(() => { s.frame = null; paint(s); });
}
function paint(s) {
  const state = s.channel.state;
  if (s.contentDirty) { s.contentDirty = false; s.view.update(state.rows); }
  s.historyButton.hidden = !state.cursor;
  s.historyButton.disabled = state.loading; s.historyButton.textContent = state.loading ? "读取中…" : "加载更早的内容";
  s.note.textContent = state.error || (!state.connected ? "正在连接会话…" : !state.loaded ? "正在读取会话…" : !state.rows.length ? "会话已连接，可以开始输入。" : "");
  s.notice.hidden = !s.note.textContent; s.retry.hidden = !state.error;
  for (const [id, form] of s.interactionNodes) if (!s.channel.interactions.has(id)) { form.node.remove(); s.interactionNodes.delete(id); }
  for (const [id, interaction] of s.channel.interactions) {
    if (!s.interactionNodes.has(id)) { const form = interactionForm(s, interaction); s.interactionNodes.set(id, form); s.forms.append(form.node); }
    s.interactionNodes.get(id).update();
  }
  if (s === active) {
    const selection = state.selection || state.runtime;
    const next = state.selection && (selection.model !== state.runtime?.model || selection.effort !== state.runtime?.effort);
    modelButton.textContent = (selection?.model || "选择模型") + (selection?.effort ? " · " + selection.effort : "") + (next ? " · 下一轮" : "");
    modelButton.title = "选择下一轮使用的模型和推理强度";
    modelButton.disabled = !state.models.length;
    stopButton.hidden = state.runtime?.status !== "active";
    stopButton.disabled = !state.connected || [...s.channel.commands.values()].some(c => c.operation === "interrupt" && c.state === "pending");
    stopButton.textContent = stopButton.disabled ? "停止中…" : "停止";
    hooks.change?.(s.id);
  }
}
function disconnect(s) {
  clearTimeout(s.timer); clearTimeout(s.timeout); s.timer = s.timeout = null;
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
  if (!s) { s = create(id, target); sessions.set(id, s); }
  active = s; s.shown = true; s.lastUsed = Date.now(); s.root.hidden = false;
  document.body.classList.add("agent-unified"); s.view.show(); schedule(s); connect(s);
  for (const old of [...sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (sessions.size <= 6) break;
    if (old !== s) disposeAgentView(old.id);
  }
}
export function closeAgentView() {
  menu?.hide(); document.body.classList.remove("agent-unified");
  // Navigation keeps accepted/in-flight sends alive. Only page suspension,
  // disposal or the six-view cache limit closes the connection.
  if (active) { active.root.hidden = true; active.shown = false; active = null; }
}
export function disposeAgentView(id) {
  const s = sessions.get(id); if (!s) return;
  if (active === s) closeAgentView();
  s.disposed = true; disconnect(s); s.view.dispose(); s.root.remove();
  if (s.frame !== null) cancelAnimationFrame(s.frame);
  sessions.delete(id);
}
export function agentState(id) {
  const s = sessions.get(id), state = s?.channel.state;
  return { connected: !!state?.connected, error: state?.error || "", pending: [...(s?.channel.commands.values() || [])].filter(c => c.state === "pending").length,
    running: state?.runtime?.status === "active", label: runLabel(state?.runtime?.status) };
}
function showCommands(s, query) {
  if (!s) return;
  menu.show("指令", s.channel.state.commands.filter(c => c.name.startsWith(query.toLowerCase())).map(c => ({ ...c, label: "/" + c.name })),
    command => { if (runCommand(s, command) && /^\/[\w-]*\s*$/.test(field.value)) hooks.edit?.(s.id, ""); }, "commands");
}
function showModels(s) {
  if (!s) return;
  menu.show("下一轮使用的模型", s.channel.state.models.map(m => ({ ...m, label: m.name })), model => {
    const apply = effort => s.channel.command("model", { model: model.id, effort });
    if (model.efforts.length > 1) menu.show(model.name + " · 推理强度", model.efforts.map(e => ({ label: e, value: e,
      description: e === model.defaultEffort ? "默认" : "" })), option => apply(option.value), "effort");
    else apply(model.defaultEffort || null);
  }, "models");
}
function runCommand(s, command) {
  menu.hide();
  if (command.kind === "model") { showModels(s); return true; }
  if (command.kind === "help") { showCommands(s, ""); return true; }
  if (command.kind === "status") {
    s.panel.hidden = false;
    const body = element("div", "", "读取状态中…"), close = button("×", () => { s.panel.hidden = true; }); close.title = "关闭状态";
    s.panel.replaceChildren(close, element("strong", "", "会话状态"), body);
    const read = () => s.channel.request("status").then(data => body.replaceChildren(statusContent(data))).catch(error => body.replaceChildren(element("span", "", error.message), button("重试", read)));
    void read(); return true;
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
  if (event.ctrlKey && event.key.toLowerCase() === "c" && field.selectionStart === field.selectionEnd) {
    event.preventDefault(); active.channel.command("interrupt", {}); return true;
  }
  return false;
}
export function submitAgent(id, text, images) {
  const s = sessions.get(id); if (!s) return null;
  if (text.trimStart().startsWith("/")) {
    const match = /^\/([\w-]+)\s*$/.exec(text.trim()), command = match && s.channel.state.commands.find(c => c.name === match[1]);
    if (!command || images.length) {
      s.channel.receive({ type: "notice", message: "此指令或参数尚未接入。输入 /help 查看可用指令；内容未发送给模型。" }); return null;
    }
    return runCommand(s, command) ? { command: true } : null;
  }
  menu.hide(); const operationId = s.channel.command("submit", { text, images });
  if (operationId) s.view.latest();
  return operationId ? { id: operationId } : null;
}
