// Per-task, memory-only conversation state. Reading never recreates a terminal,
// changes focus, or blocks another task's request. Modern nodes push incremental
// pages over the existing socket; older/SSH nodes use the same cursor over HTTP.
import { $, api } from "../core/dom.js";
import { targetWaiting, transcriptUrl } from "../core/reading-target.js";
import { watchTranscript } from "./terminal.js";
import { createTranscriptView } from "./transcript-view.js";

const sessions = new Map();
let mount, active = null, opened = false;

export function initReading() {
  mount = $("term-read");
  $("read-jump").addEventListener("click", scrollReadingToBottom);
  document.addEventListener("visibilitychange", () => {
    if (!active || !opened) return;
    if (document.visibilityState === "hidden") stop(active);
    else start(active);
  });
}
function session(id) {
  let s = sessions.get(id);
  if (s) { sessions.delete(id); sessions.set(id, s); return s; }
  const viewport = document.createElement("div"); viewport.className = "read-session";
  viewport.hidden = true; mount.append(viewport);
  s = { id, viewport, source: null, cursor: 0, loaded: false, more: false,
    rows: [], tools: new Map(), echoes: new Map(), role: null, version: 0,
    timer: null, abort: null, unsubscribe: null, polling: false, applying: false, disposed: false, failures: 0 };
  s.view = createTranscriptView(viewport, row => renderRow(row, s.agent), following => {
    if (s === active) $("read-jump").classList.toggle("show", !following);
  });
  sessions.set(id, s);
  // Cache only a few task views; source data remains on its owning device.
  for (const [key, cached] of sessions) {
    if (sessions.size <= 6) break;
    if (cached !== active && cached !== s) disposeReading(key);
  }
  return s;
}
function stateRow(s, key) {
  if (s.rows.length || s.echoes.size) return;
  s.view.update([{ type: "state", text: I18N.t(key), version: ++s.version }], true);
}
function redraw(s, reset = false) { s.view.update([...s.rows, ...s.echoes.values()], reset); }

export function openReading(id) {
  if (!mount || !transcriptUrl(id)) return;
  if (active && active.id !== id) { stop(active); active.viewport.hidden = true; }
  active = session(id); opened = true; active.viewport.hidden = false; active.view.show();
  if (!active.loaded) stateRow(active, "read.loading");
  start(active);
}
export function closeReading() { opened = false; if (active) stop(active); }
export function disposeReading(id) {
  const s = sessions.get(id); if (!s) return;
  stop(s); s.disposed = true; s.view.dispose(); s.viewport.remove(); sessions.delete(id);
  if (active === s) active = null;
}
export function scrollReadingToBottom() { active?.view.latest(); }
export function refreshReading(id) { const s = sessions.get(id); if (s === active && opened && !s.unsubscribe) schedule(s, 0); }
export function reflectReceipt(id, receipt) {
  const s = sessions.get(id);
  if (!s || receipt.kind !== "submit" || !receipt.text.trim()) return;
  if (receipt.state === "pending" && s.loaded && !s.more && !s.applying && !s.echoes.has(receipt.id)) {
    s.echoes.set(receipt.id, { type: "local", text: receipt.text, state: receipt.state, version: 0, source: s.source });
    s.view.latest();
  }
  const echo = s.echoes.get(receipt.id);
  if (echo) { echo.state = receipt.state; echo.version++; redraw(s); }
}
function stop(s) {
  s.polling = false; clearTimeout(s.timer); s.timer = null;
  s.abort?.abort(); s.abort = null;
  s.unsubscribe?.(); s.unsubscribe = null;
}
function start(s) {
  if (s.polling || s.unsubscribe || !mount.clientHeight || document.visibilityState === "hidden") return;
  s.polling = true; schedule(s, 0);
}
function schedule(s, delay) {
  clearTimeout(s.timer);
  if (!opened || active !== s || s.disposed || document.visibilityState === "hidden") return;
  s.timer = setTimeout(() => tick(s), delay);
}
async function tick(s) {
  if (!s.polling || s.abort || s.disposed) return;
  if (s.applying) { schedule(s, 50); return; }
  // Only move to the push stream between HTTP pages. Both transports share the
  // same source/cursor and never apply an overlapping page.
  s.unsubscribe = watchTranscript(s.id, s.cursor, s.source, data => apply(s, data), reason => {
    stateRow(s, "read.unavailable");
    if (reason === "disconnected") {
      const unsubscribe = s.unsubscribe; s.unsubscribe = null; unsubscribe?.(); schedule(s, 500);
    }
  });
  if (s.unsubscribe) return;
  const abort = s.abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 15000);
  let delay = 1500;
  try {
    const q = new URLSearchParams({ since: String(s.cursor) });
    if (s.source) q.set("source", s.source);
    const data = await api(transcriptUrl(s.id) + "?" + q, { signal: abort.signal });
    if (abort.signal.aborted || s.disposed) return;
    await apply(s, data); s.failures = 0; delay = data.hasMore ? 0 : 1500;
  } catch {
    if (!abort.signal.aborted) { s.failures++; stateRow(s, "read.unavailable"); }
    delay = Math.min(15000, 1500 * 2 ** s.failures);
  } finally {
    clearTimeout(timeout);
    if (s.abort === abort) { s.abort = null; schedule(s, delay); }
  }
}
async function apply(s, data) {
  if (s.disposed || !data || !Array.isArray(data.entries) || !Number.isSafeInteger(data.cursor)) return;
  if (s.loaded && data.source === s.source && data.cursor === s.cursor) return;
  s.applying = true;
  try {
    const reset = (s.source !== null && s.source !== data.source) || (s.source === data.source && data.cursor < s.cursor);
    if (reset) { s.rows = []; s.tools.clear(); s.echoes.clear(); s.role = null; }
    s.agent = data.agent; s.source = data.source; s.more = !!data.hasMore;
    let count = 0;
    for (const entry of data.entries) {
      if (entry.t === "user") {
        // Match only locally submitted text AFTER the initial backlog was read.
        // Never settle an arbitrary oldest echo or write optimistic text into logs.
        for (const [id, echo] of s.echoes) if (echo.source === s.source && echo.text.trim() === entry.text.trim()) {
          s.echoes.delete(id); break;
        }
      }
      if (entry.t === "tool_result" && s.tools.has(entry.id)) {
        const row = s.tools.get(entry.id); row.result = entry; row.version++;
      } else {
        const role = entry.t === "user" ? "user" : "assistant";
        const row = { ...entry, type: entry.t, header: s.role !== role ? role : null, version: 0, open: false };
        s.role = role; s.rows.push(row);
        if (entry.t === "tool_call" && entry.id) s.tools.set(entry.id, row);
      }
      // Large initial histories yield to typing and navigation between batches.
      if (++count % 200 === 0) { await new Promise(resolve => setTimeout(resolve, 0)); if (s.disposed) return; }
    }
    s.cursor = data.cursor; s.loaded = true;
    if (s.rows.length || s.echoes.size) redraw(s, reset);
    else stateRow(s, "read.empty");
  } finally { s.applying = false; }
}
function renderRow(row, agent) {
  const node = document.createElement("article"); node.className = "rd-row";
  if (row.type === "state") { node.className += " rd-state"; node.textContent = row.text; return node; }
  if (row.header) {
    const label = row.header === "user" ? I18N.t("read.you") : ({ codex: "Codex", kimi: "Kimi", pi: "Pi", claude: "Claude" }[agent] || agent || "Agent");
    node.innerHTML = `<div class="rd-role ${row.header}">${esc(label)}</div>`;
  }
  if (row.type === "user" || row.type === "local") {
    node.innerHTML += `<div class="rd-bubble"><div class="rd-text">${mdLite(row.text)}</div></div>`;
    if (row.type === "local") {
      const label = document.createElement("div"); label.className = "rd-delivery";
      label.textContent = I18N.t("interaction." + row.state); node.append(label);
    }
  } else if (row.type === "assistant") node.innerHTML += `<div class="rd-text">${mdLite(row.text)}</div>`;
  else {
    const details = document.createElement("details"); details.className = "rd-blk"; details.open = row.open;
    const thinking = row.type === "thinking", result = row.result || (row.type === "tool_result" ? row : null);
    const title = thinking ? I18N.t("read.thinking") : row.name || I18N.t("read.running");
    details.innerHTML = `<summary><span class="rd-caret">▶</span><span class="rd-tname">${esc(title)}</span><span class="rd-targ">${esc(row.arg || "")}</span><span class="rd-tstatus ${result ? result.ok ? "ok" : "bad" : ""}">${result ? result.ok ? "✓" : "✗" : ""}</span></summary>`;
    const content = document.createElement("pre"); content.className = thinking ? "rd-think rd-blkbody" : "rd-out rd-blkbody";
    content.textContent = thinking ? row.text : result?.output || I18N.t(result ? "read.noOutput" : "read.running");
    details.append(content); details.addEventListener("toggle", () => { row.open = details.open; }); node.append(details);
  }
  return node;
}
export function reflectWaiting(selId, tasks, fleet) {
  $("read-banner")?.classList.toggle("show", active?.id === selId && targetWaiting(selId, tasks, fleet)
    && !document.body.classList.contains("mode-live"));
}

// ---- tiny markdown: fenced code, inline code, HTML-escaped, newlines preserved ----
function esc(s) { return String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])); }
function mdLite(text) {
  const parts = String(text ?? "").split("```");
  let html = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const code = parts[i].replace(/^[a-zA-Z0-9_+-]*\n/, "");   // drop an optional language line
      html += `<pre class="rd-code"><code>${esc(code)}</code></pre>`;
    } else {
      html += `<span class="rd-p">${esc(parts[i]).replace(/`([^`\n]+)`/g, "<code>$1</code>")}</span>`;
    }
  }
  return html;
}
