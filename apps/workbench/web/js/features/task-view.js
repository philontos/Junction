// The live TUI is the default. Desktop keys go directly to xterm; the local
// composer remains available on mobile and in the optional reading view.
// Receipts provide feedback only: they never navigate, focus, or redraw a TUI.
import { $ } from "../core/dom.js";
import { readingTarget } from "../core/reading-target.js";
import { sendToPane, interactionState, setInteractionHooks, fitActiveNow, focusActiveTerminal, pasteImageToTask } from "./terminal.js";
import { openReading, closeReading, disposeReading, refreshReading, reflectReceipt } from "./reading.js";

const tasks = new Map();
let active = null, field, status, recovery, keyButtons = [];
const mobile = () => window.matchMedia("(max-width: 760px)").matches;
const keys = { 1: "1", 2: "2", 3: "3", tab: "\t", up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", int: "\x03" };
const get = id => {
  if (!tasks.has(id)) tasks.set(id, { draft: "", start: 0, end: 0, mode: "live", readable: false, recovery: new Map(), keys: new Map() });
  return tasks.get(id);
};

function capture() {
  if (active === null || !field) return;
  const state = get(active);
  state.draft = field.value; state.start = field.selectionStart; state.end = field.selectionEnd;
}
function grow() {
  field.style.height = "auto";
  field.style.height = Math.min(160, field.scrollHeight) + "px";
  $("ti-send").disabled = !field.value.trim();
}
function paintStatus() {
  if (!status || active === null) return;
  const state = get(active), transport = interactionState(active);
  const issue = state.recovery.values().next().value;
  const code = issue?.state || transport.error || (!transport.connected ? "connecting" : transport.pending ? "pending" : "");
  const label = code ? I18N.t("interaction." + code) : "";
  if (status.textContent !== label) status.textContent = label;
  status.title = label;
  status.dataset.state = code;
  recovery.hidden = !issue;
  const pendingKeys = new Set(state.keys.values());
  for (const button of keyButtons) button.classList.toggle("is-pending", pendingKeys.has(button.dataset.k));
}

export function activateTaskView(id, readable) {
  capture(); active = id;
  const state = get(id); state.readable = !!readable;
  field.value = state.draft;
  field.setSelectionRange(state.start ?? field.value.length, state.end ?? field.value.length);
  grow();
  document.body.classList.add("task-open");
  document.body.classList.toggle("no-read", !readable);
  setTaskMode(readable ? state.mode : "live");
  paintStatus();
}

export function deactivateTaskView() {
  capture(); active = null; closeReading();
  document.body.classList.remove("task-open");
  document.body.classList.add("mode-live");
  if (status) status.textContent = "";
}
export function resumeTaskView() { if (active !== null) setTaskMode(get(active).mode); }
export function suspendTaskView() { closeReading(); }

export function setTaskMode(mode) {
  if (active === null) return;
  const state = get(active), live = mode === "live" || !state.readable;
  if (state.readable) state.mode = live ? "live" : "read";
  document.body.classList.toggle("mode-live", live);
  $("tm-read")?.classList.toggle("on", !live);
  $("tm-live")?.classList.toggle("on", live);
  if (live) { closeReading(); requestAnimationFrame(fitActiveNow); focusActiveTerminal(); }
  else { openReading(active); if (!mobile()) field.focus({ preventScroll: true }); }
}

function submit(kind = "submit") {
  if (active === null) return;
  capture();
  const id = active, state = get(id), text = state.draft;
  if (!text.trim()) return; // a second click must not send an unintended bare Enter
  if (!readingTarget(id) || !sendToPane(id, kind, text)) {
    status.textContent = I18N.t("interaction.notSent");
    status.dataset.state = "failed";
    return;
  }
  state.draft = ""; state.start = state.end = 0;
  field.value = ""; grow();
  if (kind === "complete") setTaskMode("live");
  refreshReading(id);
  if (mobile() || get(id).mode === "read") field.focus({ preventScroll: true });
}

function sendKey(key) {
  if (active === null || !keys[key]) return;
  if (key === "tab" && field.value) { submit("complete"); return; }
  if (!sendToPane(active, "input", keys[key])) {
    status.textContent = I18N.t("interaction.unavailable"); status.dataset.state = "unavailable";
  }
  // Menus/completion are rendered by the remote program. Show the real view,
  // with immediate pending feedback; never predict what a permission choice did.
  if (key !== "int") setTaskMode("live");
}

export function initTaskView() {
  field = $("ti-field"); status = $("term-status"); recovery = $("ti-recover");
  keyButtons = [...document.querySelectorAll("#term-input .ti-key")];
  grow();
  setInteractionHooks({
    change(id) { if (id === active) paintStatus(); },
    receipt(id, result) {
      const state = get(id);
      const key = result.kind === "input" && Object.keys(keys).find(key => keys[key] === result.text);
      if (key && result.state === "pending") state.keys.set(result.id, key);
      else state.keys.delete(result.id);
      if (result.kind !== "input" && result.text) {
        if (result.state === "failed" || result.state === "unknown") state.recovery.set(result.id, result);
        else if (result.state === "delivered") state.recovery.delete(result.id);
      }
      reflectReceipt(id, result);
      if (result.state === "delivered") refreshReading(id);
      if (id === active) paintStatus();
    },
    dispose(id) { tasks.delete(id); disposeReading(id); },
  });
  field.addEventListener("input", () => { capture(); grow(); });
  field.addEventListener("paste", event => { if (active !== null) pasteImageToTask(event, active); });
  field.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey && (!mobile() || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!field.value && document.body.classList.contains("mode-live")) sendKey("enter");
      else submit();
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault(); sendKey("tab");
    } else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); sendKey("esc");
    } else if (event.ctrlKey && event.key.toLowerCase() === "c" && field.selectionStart === field.selectionEnd) {
      event.preventDefault(); sendKey("int");
    } else if (!field.value && document.body.classList.contains("mode-live") && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault(); sendKey(event.key === "ArrowUp" ? "up" : "down");
    }
  });
  $("ti-send").addEventListener("click", () => submit());
  recovery.addEventListener("click", () => {
    if (active === null) return;
    const state = get(active), item = state.recovery.entries().next().value;
    if (!item) return;
    field.value = field.value ? field.value + "\n" + item[1].text : item[1].text;
    state.recovery.delete(item[0]); capture(); grow(); paintStatus(); field.focus();
  });
  keyButtons.forEach(button => {
    button.addEventListener("pointerdown", event => { event.preventDefault(); sendKey(button.dataset.k); });
    button.addEventListener("click", event => { if (event.detail === 0) sendKey(button.dataset.k); });
  });
}
