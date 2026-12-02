// Connection-independent interaction state. No DOM, terminal emulation, task
// lookup or automatic replay lives here. A receipt means delivered to the PTY,
// never that an application accepted a menu choice or completed its work.
export const TERMINAL_PROTOCOL = "junction-terminal/1";
const INPUT_LIMIT = 256 * 1024, OUTPUT_LIMIT = 512 * 1024;
// getRandomValues also works on an HTTP LAN node; randomUUID requires HTTPS.
const commandId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");

export function createTerminalChannel({ output, change = () => {}, receipt = () => {}, broken = () => {}, history = () => {},
  uuid = commandId, now = Date.now }) {
  let send = null, mode = "closed", generation = 0, streamCapable = false;
  let timer = null, renderTimer = null, writing = false, queued = [], size = 0, through = 0;
  let historyCapable = false, historyWatching = false;
  let lastError = null, rejectedOffline = false, watcher = null, watchId = 0;
  const commands = new Map();
  const emit = () => change(snapshot());
  function snapshot() {
    return { connected: mode === "framed" || mode === "legacy", legacy: mode === "legacy",
      pending: [...commands.values()].filter(c => c.state === "pending").length, error: rejectedOffline ? "unavailable" : lastError };
  }
  const frame = value => {
    if (!send) return false;
    try { send(JSON.stringify(value)); return true; }
    catch { broken(); return false; }
  };
  const query = ids => { for (let i = 0; i < ids.length; i += 64) frame({ type: "status", ids: ids.slice(i, i + 64) }); };
  function notify(command, state) {
    command.state = state;
    if (state === "failed" || state === "unknown") lastError = state;
    receipt({ id: command.id, kind: command.kind, text: command.text, state });
  }
  function scheduleStatus() {
    clearTimeout(timer);
    if (mode !== "framed" || ![...commands.values()].some(c => c.state === "pending")) return;
    timer = setTimeout(() => {
      timer = null;
      const ids = [];
      for (const c of commands.values()) if (c.state === "pending") {
        if (now() - c.started > 30000) notify(c, "unknown"); else ids.push(c.id);
      }
      query(ids);
      emit(); scheduleStatus();
    }, 2000);
  }
  function resetOutput() {
    clearTimeout(renderTimer); renderTimer = null; queued = []; size = 0; writing = false; through = 0;
  }
  function render() {
    renderTimer = null;
    if (writing || !queued.length) return;
    const data = queued.join(""), end = through, epoch = generation;
    queued = []; size = 0; writing = true;
    output(data, () => {
      if (epoch !== generation) return;
      writing = false;
      if (mode === "framed") frame({ type: "parsed", through: end });
      if (queued.length && renderTimer === null) renderTimer = setTimeout(render, 0);
    });
  }
  function enqueue(data, end) {
    if (typeof data !== "string" || !data) return;
    if (mode === "framed" && (!Number.isSafeInteger(end) || end !== through + data.length)) { broken(); return; }
    through = end ?? through + data.length; size += data.length;
    if (size > OUTPUT_LIMIT) { broken(); return; }
    queued.push(data);
    if (!writing && renderTimer === null) renderTimer = setTimeout(render, 16);
  }
  function startWatch() {
    if (mode === "framed" && streamCapable && watcher) {
      frame({ type: "watch", id: watcher.id, cursor: watcher.cursor, source: watcher.source });
    }
  }
  function receive(data) {
    if (mode === "closed" || typeof data !== "string") return;
    let value;
    if (mode !== "legacy") { try { value = JSON.parse(data); } catch {} }
    if (mode === "opening") {
      if (value?.type === "hello" && value.protocol === TERMINAL_PROTOCOL) {
        mode = "framed"; streamCapable = value.transcript === true;
        historyCapable = value.history === true;
        history({ type: "terminal-history-ready", available: historyCapable });
        if (historyCapable && historyWatching) frame({ type: "history-watch", enabled: true });
        rejectedOffline = false;
        const ids = [...commands.values()].filter(c => c.state === "unknown" || c.state === "pending").map(c => c.id);
        query(ids);
        startWatch(); emit(); return;
      }
      mode = "legacy";
      rejectedOffline = false;
      emit();
    }
    if (mode === "legacy") { enqueue(data); return; }
    if (historyCapable && ["terminal-history", "terminal-history-page", "terminal-history-error"].includes(value?.type)) history(value);
    else if (value?.type === "output") enqueue(value.data, value.through);
    else if (value?.type === "receipt") {
      const c = commands.get(value.id);
      if (!c || !["pending", "delivered", "failed", "unknown"].includes(value.state)) return;
      // A delayed 'pending' reply must not undo a completed receipt.
      if (value.state === "pending" && (c.state === "delivered" || c.state === "failed")) return;
      if (value.state !== c.state) notify(c, value.state);
      if (value.state === "delivered") { commands.delete(c.id); lastError = null; }
      emit(); scheduleStatus();
    } else if (value?.type === "transcript" && watcher?.id === value.watch) {
      const watch = watcher, epoch = generation;
      Promise.resolve(watch.update(value.data)).then(() => {
        if (watcher !== watch || epoch !== generation) return;
        watch.cursor = value.data.cursor; watch.source = value.data.source;
        frame({ type: "read-ack", watch: watch.id, cursor: watch.cursor, source: watch.source });
      }).catch(() => watch.error());
    } else if (value?.type === "transcript-error" && watcher?.id === value.watch) watcher.error();
  }
  function command(kind, text) {
    if (!snapshot().connected) { rejectedOffline = true; emit(); return null; }
    const bytes = typeof text === "string" ? new TextEncoder().encode(text).length : Infinity;
    const pending = [...commands.values()].filter(c => c.state === "pending");
    if (bytes > INPUT_LIMIT || pending.length >= 256 || pending.reduce((sum, c) => sum + c.bytes, bytes) > 1024 * 1024) {
      lastError = "failed"; emit(); return null;
    }
    const c = { id: uuid(), kind, text, bytes, state: "pending", started: now() };
    lastError = null;
    if (mode === "legacy") {
      if (kind === "complete") return null; // requires a negotiated paste + key operation
      try { send(kind === "submit" ? "\x00submit:" + JSON.stringify({ text }) : text); }
      catch { lastError = "unknown"; broken(); emit(); return null; }
      // Legacy nodes cannot confirm delivery. Do not label their writes successful.
      receipt({ ...c, state: "unconfirmed" }); emit(); return c.id;
    }
    for (const [id, old] of commands) if (old.state !== "pending" && commands.size >= 256) commands.delete(id);
    commands.set(c.id, c);
    receipt({ ...c });
    emit(); // The local pending state exists before any network operation.
    if (!frame({ type: "command", id: c.id, kind, text }) && c.state === "pending") {
      notify(c, "unknown"); emit();
    }
    scheduleStatus(); return c.id;
  }
  return {
    snapshot, receive, command,
    historyWatch(enabled) {
      historyWatching = enabled;
      if (mode === "framed" && historyCapable) frame({ type: "history-watch", enabled });
    },
    historyAck(id) { return mode === "framed" && historyCapable && frame({ type: "history-ack", id }); },
    historyPage(id, before) { return mode === "framed" && historyCapable && frame({ type: "history-page", id, before }); },
    open(write) { generation++; resetOutput(); send = write; mode = "opening"; streamCapable = false; historyCapable = false; emit(); },
    close() {
      generation++; resetOutput(); clearTimeout(timer); timer = null; send = null; mode = "closed";
      historyCapable = false; history({ type: "terminal-history-offline" });
      const watch = watcher; watcher = null; watch?.error("disconnected");
      for (const c of commands.values()) if (c.state === "pending") notify(c, "unknown");
      emit();
    },
    watch(cursor, source, update, error = () => {}) {
      if (mode !== "framed" || !streamCapable) return null;
      const watch = watcher = { id: ++watchId, cursor, source, update, error };
      startWatch();
      return () => { if (watcher === watch) { watcher = null; if (mode === "framed") frame({ type: "unwatch" }); } };
    },
    dismissError() { lastError = null; emit(); },
  };
}
