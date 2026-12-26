// One browser-owned composer for structured sessions and legacy terminal views.
// Draft editing never waits for a remote echo. Receipts report delivery without
// replacing an in-progress draft or stealing focus.
import { $ } from "../core/dom.js";
import { toast } from "../core/feedback.js";
import { readingTarget } from "../core/reading-target.js";
import { sendToPane, interactionState, setInteractionHooks, fitActiveNow, uploadDraftImage, agentTarget } from "./terminal.js";
import { createImageDrafts, clipboardImages } from "../core/image-drafts.js";
import { openReading, closeReading, disposeReading, refreshReading, reflectReceipt, scrollReadingToBottom } from "./reading.js";
import { initAgentViews, openAgentView, closeAgentView, disposeAgentView, agentState, agentDraftChanged, agentKey, submitAgent, stopAgent } from "./agent-view.js";
import { panelMentionOptions } from "./tasks.js";

const tasks = new Map();
let active = null, field, status, recovery, recoverLabel, recoverAction, keyButtons = [];
let composing = false, pendingSubmit = null, submitTimer = null;
let surface = null;
export function registerTaskSurface(value) { surface = value; }
export function refreshTaskSurface() { if (active !== null && surface?.owns(active)) paintStatus(); }
// A recipient change keeps the composed message but uploads its images to the
// new owner. In-flight uploads and an open system picker retain their old scope.
export function setTaskSurfaceScope(id, scope) {
  const state = get(id);
  if ((state.scope || "") === scope) return;
  if (id === active) cancelSubmit();
  state.scope = scope;
  const files = images.items(id).map(image => image.file);
  images.clear(id);
  if (files.length) images.add(id, files);
}
const custom = id => surface?.owns(id);
const mobile = () => window.matchMedia("(max-width: 760px)").matches;
const keys = { 1: "1", 2: "2", 3: "3", tab: "\t", up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", int: "\x03" };
const images = createImageDrafts({ upload: (id, file, signal) => custom(id) ? surface.upload(id, file, signal) : uploadDraftImage(id, file, signal), change(id) {
  if (id === active && field) { paintImages(); grow(); paintStatus(); }
} });
const get = id => {
  if (!tasks.has(id)) tasks.set(id, { draft: "", start: 0, end: 0, mode: "live", readable: false, recovery: new Map(), keys: new Map() });
  return tasks.get(id);
};
const recoveryEntry = state => [...state.recovery].find(([, item]) => (item.scope || "") === (state.scope || ""));

function capture() {
  if (active === null || !field) return;
  const state = get(active);
  state.draft = field.value; state.start = field.selectionStart; state.end = field.selectionEnd;
}
function grow() {
  field.style.height = "auto";
  field.style.height = Math.min(160, field.scrollHeight) + "px";
  paintAction();
}
function paintAction() {
  const button = $("ti-send"), hasDraft = !!(field.value.trim() || images.items(active).length);
  const current = custom(active) ? surface.state() : active !== null && get(active).unified ? agentState(active) : null;
  const stop = current?.running && !hasDraft, key = stop ? "m.stop" : "m.send";
  button.dataset.action = stop ? "stop" : "send";
  const label = button.querySelector(".ti-send-label");
  label.dataset.i18n = key; label.textContent = I18N.t(key);
  button.querySelector(".ti-send-icon").dataset.icon = stop ? "stop" : "arrow-up";
  button.setAttribute("aria-label", I18N.t(stop && current.stopping ? "m.stopping" : key));
  button.disabled = stop ? !current.connected || current.stopping : !hasDraft || !images.ready(active);
}
function paintImages() {
  const container = $("ti-images"), id = active;
  if (!container) return;
  container.replaceChildren(); container.hidden = !images.items(id).length;
  for (const image of images.items(id)) {
    const item = document.createElement("div"), preview = document.createElement("button");
    item.className = "ti-image"; item.dataset.state = image.state;
    preview.type = "button"; preview.className = "ti-image-preview";
    preview.title = image.state === "failed" ? I18N.t("image.retry") + ": " + image.error : I18N.t("image." + image.state);
    preview.setAttribute("aria-label", preview.title);
    const picture = document.createElement("img"); picture.src = image.url; picture.alt = I18N.t("image.attachment");
    preview.appendChild(picture);
    preview.addEventListener("click", () => images.retry(id, image));
    const remove = document.createElement("button"); remove.type = "button"; remove.className = "ti-image-remove"; remove.innerHTML = '<span class="j-icon" data-icon="close" aria-hidden="true"></span>';
    remove.title = I18N.t("image.remove"); remove.setAttribute("aria-label", remove.title);
    remove.addEventListener("click", () => {
      images.remove(id, image);
      if (!matchMedia("(max-width: 760px), (any-pointer: coarse)").matches) field.focus({ preventScroll: true });
    });
    item.append(preview, remove); container.appendChild(item);
  }
}
function paintRecovery(issue) {
  // The notice is its own composer row, so it never resizes the send row.
  recovery.hidden = !issue;
  if (!issue) return;
  recovery.dataset.state = issue.state === "unknown" ? "unknown" : "failed";
  const label = I18N.t(issue.state === "unknown" ? "interaction.recoverUnknown" : "interaction.recoverFailed");
  if (recoverLabel.textContent !== label) recoverLabel.textContent = label;
}
function paintStatus() {
  if (!status || active === null) return;
  paintAction();
  const state = get(active), transport = interactionState(active);
  if (custom(active)) { status.textContent = surface.state().error || ""; recovery.hidden = true; return; }
  if (state.unified) {
    const current = agentState(active);
    const label = !current.connected ? "连接中…" : current.running ? "执行中" : "";
    if (status.textContent !== label) status.textContent = label;
    status.title = status.textContent; status.dataset.state = "";
    recovery.hidden = true; return;
  }
  const issue = recoveryEntry(state)?.[1];
  const code = issue?.state || transport.error || (!transport.connected ? "connecting" : transport.pending ? "pending" : "");
  const label = code ? I18N.t("interaction." + code) : "";
  if (status.textContent !== label) status.textContent = label;
  status.title = label;
  status.dataset.state = code;
  paintRecovery(issue);
  const pendingKeys = new Set(state.keys.values());
  for (const button of keyButtons) button.classList.toggle("is-pending", pendingKeys.has(button.dataset.k));
}

export function activateTaskView(id, readable) {
  cancelSubmit();
  capture(); surface?.hide(); closeMention(); active = id;
  const state = get(id); state.readable = !!readable; state.unified = !!agentTarget(id);
  field.value = state.draft;
  field.setSelectionRange(state.start ?? field.value.length, state.end ?? field.value.length);
  paintImages(); grow();
  document.body.classList.add("task-open");
  document.body.classList.toggle("no-read", !readable);
  setTaskMode(readable ? state.mode : "live");
  paintStatus();
}

export function deactivateTaskView() {
  cancelSubmit();
  capture(); surface?.hide(); active = null; closeReading(); closeAgentView();
  document.body.classList.remove("task-open");
  document.body.classList.add("mode-live");
  if (status) status.textContent = "";
}
export function resumeTaskView() { if (active !== null) setTaskMode(get(active).mode); }
export function suspendTaskView() { closeReading(); closeAgentView(); surface?.hide(); }

export function setTaskMode(mode) {
  if (active === null) return;
  const state = get(active), live = mode === "live" || !state.readable;
  if (custom(active)) {
    closeReading(); closeAgentView(); document.body.classList.remove("mode-live");
    surface.show(active); return;
  }
  if (state.unified) {
    closeReading(); document.body.classList.remove("mode-live"); openAgentView(active, agentTarget(active));
    if (!mobile()) field.focus({ preventScroll: true }); return;
  }
  closeAgentView();
  if (state.readable) state.mode = live ? "live" : "read";
  document.body.classList.toggle("mode-live", live);
  $("tm-read")?.classList.toggle("on", !live);
  $("tm-live")?.classList.toggle("on", live);
  if (live) { closeReading(); requestAnimationFrame(fitActiveNow); }
  else openReading(active);
  if (!mobile()) field.focus({ preventScroll: true });
}

function cancelSubmit() {
  clearTimeout(submitTimer); submitTimer = null; pendingSubmit = null;
}
function settleSubmit() {
  if (!pendingSubmit || composing) return;
  clearTimeout(submitTimer);
  // compositionend can precede the final input, and blur can queue a final
  // dictation replacement. Read the field after those edits, not on the click.
  submitTimer = setTimeout(() => {
    const request = pendingSubmit;
    cancelSubmit();
    if (!request || document.hidden || active !== request.id || get(active) !== request.state
      || (request.state.scope || "") !== request.scope) return;
    commitSubmit(request.kind);
  }, 0);
}
function submit(kind = "submit") {
  if (active === null || pendingSubmit) return;
  if (!mobile() && !composing) { commitSubmit(kind); return; }
  pendingSubmit = { id: active, state: get(active), scope: get(active).scope || "", kind };
  // End the native editing session before clearing its marked/dictated range.
  // A new editing session or conversation switch cancels this pending send.
  field.blur();
  settleSubmit();
}
function commitSubmit(kind = "submit") {
  if (active === null) return;
  capture();
  const id = active, state = get(id);
  if (custom(id)) {
    if (state.submitting) return;
    if (!state.draft.trim() && !images.items(id).length) return;
    if (!images.ready(id)) { paintStatus(); return; }
    const draft = state.draft, saved = images.snapshot(id), scope = state.scope;
    state.submitting = true;
    void surface.submit(draft, saved.map(image => image.attachment)).then(accepted => {
      if (!accepted) return;
      for (const image of [...images.items(id)]) if (saved.some(sent => sent.file === image.file && sent.attachment === image.attachment)) images.remove(id, image);
      if (active === id) capture();
      if (state.draft === draft && state.scope === scope) {
        state.draft = ""; state.start = state.end = 0;
        if (active === id) { field.value = ""; grow(); }
      }
    }).catch(error => { if (active === id) status.textContent = error.message; })
      .finally(() => { state.submitting = false; });
    return;
  }
  if (!images.ready(id)) { status.textContent = I18N.t(images.items(id).some(image => image.state === "failed") ? "image.failed" : "image.pending"); return; }
  if (state.unified) {
    if (!state.draft.trim() && !images.items(id).length) return;
    const saved = images.snapshot(id), tokens = saved.map(image => image.attachment);
    if (tokens.some(token => !token)) { status.textContent = "图片上传尚未完成，请重新添加图片。"; return; }
    const result = submitAgent(id, state.draft, tokens);
    if (!result) return;
    state.draft = ""; state.start = state.end = 0; images.clear(id); field.value = ""; grow();
    if (!mobile()) field.focus({ preventScroll: true }); return;
  }
  const text = [images.text(id), state.draft].filter(Boolean).join("\n");
  if (!text.trim()) return; // a second click must not send an unintended bare Enter
  if (!readingTarget(id) || !sendToPane(id, kind, text)) {
    status.textContent = I18N.t("interaction.notSent");
    status.dataset.state = "failed";
    return;
  }
  state.draft = ""; state.start = state.end = 0;
  images.clear(id);
  field.value = ""; grow();
  if (kind === "complete") setTaskMode("live");
  else scrollReadingToBottom();
  refreshReading(id);
  if (!mobile()) field.focus({ preventScroll: true });
}

function sendKey(key) {
  if (active === null || !keys[key]) return;
  if (get(active).unified || custom(active)) return;
  if (key === "tab" && field.value) { submit("complete"); return; }
  if (!sendToPane(active, "input", keys[key])) {
    status.textContent = I18N.t("interaction.unavailable"); status.dataset.state = "unavailable";
  }
  // Menus/completion are rendered by the remote program. Show the real view,
  // with immediate pending feedback; never predict what a permission choice did.
  if (key !== "int") setTaskMode("live");
}

// ---- the "@" menu ----
// Pointing at a sibling agent is an authoring affordance: the picker only writes
// "@Title" into the draft. Nothing is routed by it, so a plain task with no
// siblings simply has no menu, and an edited mention stays ordinary text.
let mention = null;        // { start, end, query } — the @word under the caret
let mentionRows = [];      // what that menu is currently offering
let mentionPicker = null;

const mentionMatch = () => {
  if (!field) return null;
  const caret = field.selectionStart ?? 0;
  if (caret !== (field.selectionEnd ?? 0)) return null;   // a selection is not a mention
  const hit = /(^|[\s(])@([^\s@]*)$/.exec(field.value.slice(0, caret));
  return hit ? { start: caret - hit[2].length - 1, end: caret, query: hit[2] } : null;
};

function closeMention() {
  mention = null; mentionRows = [];
  if (mentionPicker) { mentionPicker.hidden = true; mentionPicker.replaceChildren(); }
}

// Repaint from the field itself, so typing, deleting and caret moves all land on
// the same decision. Called after every draft change.
function paintMention() {
  if (active === null || custom(active)) { closeMention(); return; }
  const hit = mentionMatch();
  const rows = hit ? panelMentionOptions(active, hit.query) : [];
  if (!hit || !rows.length) { closeMention(); return; }
  mention = hit; mentionRows = rows;
  if (!mentionPicker) {
    mentionPicker = document.createElement("div");
    mentionPicker.className = "co-picker mention-picker";
    mentionPicker.hidden = true;
    // Keep the caret and the draft in the field when a row is pressed.
    mentionPicker.addEventListener("mousedown", event => event.preventDefault());
    mentionPicker.addEventListener("click", event => {
      const choice = event.target.closest(".co-choice");
      if (choice) chooseMention(Number(choice.dataset.id));
    });
    $("term-input").append(mentionPicker);
  }
  mentionPicker.replaceChildren();
  const title = document.createElement("div");
  title.className = "co-picker-title";
  title.textContent = I18N.t("task.mentionTitle");
  mentionPicker.append(title);
  rows.forEach((row, index) => {
    const choice = document.createElement("button");
    choice.type = "button"; choice.className = `co-choice${index === 0 ? " selected" : ""}`;
    choice.dataset.id = String(row.id);
    const name = document.createElement("strong"); name.textContent = `#${row.id} ${row.title || ""}`.trim();
    const meta = document.createElement("span"); meta.className = "muted";
    meta.textContent = `${row.agent || "claude"} · ${I18N.t(row.status === "running" ? "task.mentionRunning" : "task.mentionIdle")}`;
    choice.append(name, meta);
    mentionPicker.append(choice);
  });
  mentionPicker.hidden = false;
}

function chooseMention(id) {
  const row = mentionRows.find(item => item.id === id), at = mention;
  if (!row || !at) return;
  closeMention();
  field.setRangeText(`@${row.title || `#${row.id}`} `, at.start, at.end, "end");
  field.dispatchEvent(new Event("input"));
  field.focus({ preventScroll: true });
}

// True when the menu consumed the key, so Enter picks a row instead of sending
// a half-typed mention.
function mentionKey(event) {
  if (!mention || !mentionPicker || mentionPicker.hidden) return false;
  if (event.key === "Escape") { closeMention(); event.preventDefault(); return true; }
  const rows = [...mentionPicker.querySelectorAll(".co-choice")];
  if (!rows.length) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const at = rows.findIndex(row => row.classList.contains("selected"));
    const next = (at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows.forEach((row, index) => row.classList.toggle("selected", index === next));
    rows[next].scrollIntoView({ block: "nearest" });
    event.preventDefault(); return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    (rows.find(row => row.classList.contains("selected")) || rows[0]).click();
    event.preventDefault(); return true;
  }
  return false;
}

export function initTaskView() {
  field = $("ti-field"); status = $("term-status"); recovery = $("ti-recover");
  recoverLabel = $("ti-recover-label"); recoverAction = $("ti-recover-action");
  initAgentViews({
    change(id) { if (id === active) paintStatus(); },
    scope(id, scope) {
      const state = get(id);
      if ((state.scope || "") === scope) return;
      if (id === active) cancelSubmit();
      if (id === active) capture();
      state.scopeDrafts ||= new Map();
      state.scopeDrafts.set(state.scope || "", { draft: state.draft, start: state.start, end: state.end, images: images.snapshot(id) });
      images.clear(id); state.scope = scope;
      const saved = state.scopeDrafts.get(scope) || { draft: "", start: 0, end: 0, images: [] };
      state.draft = saved.draft; state.start = saved.start; state.end = saved.end;
      images.restore(id, saved.images.filter(image => image.attachment));
      const pending = saved.images.filter(image => !image.attachment).map(image => image.file);
      if (pending.length) images.add(id, pending);
      if (id === active) { field.value = state.draft; field.setSelectionRange(state.start, state.end); paintImages(); grow(); }
    },
    append(id, text) {
      if (id === active) capture();
      const state = get(id); state.draft = [state.draft, text].filter(Boolean).join("\n"); state.start = state.end = state.draft.length;
      if (id === active) { field.value = state.draft; grow(); field.focus({ preventScroll: true }); }
    },
    edit(id, text) {
      const state = get(id); state.draft = text; state.start = state.end = text.length;
      if (id === active) { field.value = text; grow(); field.focus({ preventScroll: true }); }
    },
    receipt(id, result) {
      const state = get(id);
      if (result.operation === "submit" || result.operation === "side") {
        state.recovery.delete(result.id);
      }
      if (id === active) paintStatus();
    },
  });
  keyButtons = [...document.querySelectorAll("#term-input .ti-key")];
  grow();
  setInteractionHooks({
    focus(id) { if (id === active) field.focus({ preventScroll: true }); },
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
    dispose(id) { disposeAgentView(id); tasks.delete(id); images.clear(id); disposeReading(id); },
  });
  field.addEventListener("compositionstart", () => { cancelSubmit(); composing = true; });
  field.addEventListener("compositionend", () => { composing = false; settleSubmit(); });
  field.addEventListener("focus", cancelSubmit);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelSubmit(); });
  field.addEventListener("input", () => {
    capture(); grow();
    if (custom(active)) surface.draft(field.value);
    else if (active !== null && get(active).unified) agentDraftChanged(field.value);
    if (!custom(active)) paintMention();
    settleSubmit();
  });
  // Moving the caret out of a mention closes the menu; it reopens on the next
  // keystroke that puts the caret back inside one.
  field.addEventListener("click", () => { if (!custom(active)) paintMention(); });
  // First-touch focus, caret placement and keyboard panning belong to the
  // browser. mobile.js follows its geometry without overriding the gesture.
  field.addEventListener("paste", event => {
    if (active === null) return;
    const files = clipboardImages(event);
    if (files.length && !images.add(active, files)) {
      status.textContent = I18N.t("image.limit"); status.dataset.state = "failed";
    }
  });
  const picker = $("ti-image-picker");
  let imageTarget = null;
  $("ti-add-image").addEventListener("click", () => {
    if (active === null) return;
    capture();
    imageTarget = { id: active, state: get(active), scope: get(active).scope || "" };
    picker.value = "";
    // Keep the system picker in the user gesture; do not request camera access
    // or focus the composer when the user returns from choosing/cancelling.
    picker.click();
  });
  picker.addEventListener("cancel", () => { imageTarget = null; picker.value = ""; });
  picker.addEventListener("change", () => {
    const files = Array.from(picker.files || []), target = imageTarget;
    imageTarget = null; picker.value = ""; // Selecting the same file again works.
    if (!files.length || !target) return;
    const issue = key => toast(I18N.t(key), "error");
    // A side receipt can change conversations while the native picker is open.
    // A different task may keep its own draft, but never attach to another side.
    if (tasks.get(target.id) !== target.state || (target.state.scope || "") !== target.scope) {
      issue("image.targetChanged"); return;
    }
    if (files.some(file => !/^image\/(png|jpe?g|webp|gif)$/i.test(file.type))) {
      issue("image.format"); return;
    }
    if (!images.add(target.id, files)) issue("image.limit");
  });
  field.addEventListener("keydown", event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (custom(active)) {
      if (surface.key?.(event)) return;
      if (event.key === "Enter" && !event.shiftKey && (!mobile() || event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
      return;
    }
    if (mentionKey(event)) return;
    if (active !== null && get(active).unified) {
      if (agentKey(event)) return;
      if (event.key === "Enter" && !event.shiftKey && (!mobile() || event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && (!mobile() || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!field.value && !images.items(active).length && document.body.classList.contains("mode-live")) sendKey("enter");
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
  $("ti-send").addEventListener("click", event => {
    if (event.detail > 1) return; // A send double-click must not become a stop.
    paintAction();
    if ($("ti-send").dataset.action === "stop") { if(custom(active)) surface.stop(); else stopAgent(active); }
    else submit();
  });
  recoverAction.addEventListener("click", () => {
    if (active === null) return;
    const state = get(active), item = recoveryEntry(state);
    if (!item) return;
    if (item[1].images?.length && !images.restore(active, item[1].images)) { status.textContent = I18N.t("image.limit"); return; }
    field.value = field.value ? field.value + "\n" + item[1].text : item[1].text;
    state.recovery.delete(item[0]); capture(); grow(); paintStatus(); field.focus({ preventScroll: true });
  });
  keyButtons.forEach(button => {
    button.addEventListener("pointerdown", event => { event.preventDefault(); sendKey(button.dataset.k); });
    button.addEventListener("click", event => { if (event.detail === 0) sendKey(button.dataset.k); });
  });
}
