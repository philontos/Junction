// The latest offered history and the user's frozen view have separate lifetimes.
// No text matching, frame concatenation, terminal input or transcript inference.
export function createHistoryState({ ack, page, change = () => {} }) {
  let latest = null, offered = null, frozen = null, held = false, online = false, loading = false;
  const validLines = lines => Array.isArray(lines) && lines.length <= 8492
    && lines.every(line => typeof line === "string" && line.length <= 65536)
    && lines.reduce((n, line) => n + line.length, 0) <= 4 * 1024 * 1024;
  return {
    receive(frame) {
      if (frame.type === "terminal-history-offline") {
        online = false; loading = false;
        if (latest) latest.stale = true;
        if (frozen) frozen.stale = true;
        offered = null; change("offline");
      } else if (frame.type === "terminal-history-ready") online = frame.available;
      else if (frame.type === "terminal-history") {
        if (frame.patch) {
          const p = frame.patch, offset = p.from - (latest?.start ?? 0);
          if (!latest || p.base !== latest.id || !Number.isInteger(offset) || offset < 0
            || !Number.isInteger(p.count) || p.count < 1 || offset + p.count > latest.lines.length
            || !validLines(p.before) || !validLines(p.after)) return;
          frame = { ...frame, lines: p.before.concat(latest.lines.slice(offset, offset + p.count), p.after) };
        }
        if (typeof frame.id !== "string" || frame.id.length > 80 || !validLines(frame.lines)
          || !Number.isInteger(frame.cols) || frame.cols < 1 || frame.cols > 500
          || !Number.isInteger(frame.rows) || frame.rows < 1 || frame.rows > 300
          || !Number.isInteger(frame.history) || frame.history < 0 || frame.history > 8192
          || !Number.isInteger(frame.start) || frame.start < 0 || frame.total > 8492
          || frame.start + frame.lines.length !== frame.total) return;
        const next = { ...frame, stale: false }; delete next.patch;
        if (held) offered = next;
        else { latest = next; ack(next.id); }
        change("latest");
      } else if (frame.type === "terminal-history-page") {
        if (!frozen || frame.id !== frozen.id || frozen.stale || !validLines(frame.lines)
          || !Number.isInteger(frame.start) || frame.start < 0 || frame.start >= frozen.start
          || frame.start + frame.lines.length !== frozen.start) return;
        frozen.lines = frame.lines.concat(frozen.lines); frozen.start = frame.start; loading = false;
        change("page", frame.lines.length);
      } else if (frame.type === "terminal-history-error") {
        loading = false; change("error");
      }
    },
    hold() { if (!held) { held = true; frozen = latest; } return frozen; },
    release() {
      held = false; frozen = null; loading = false;
      if (offered) { latest = offered; offered = null; ack(latest.id); }
    },
    older() {
      if (!online || !frozen || frozen.stale || frozen.start <= 0 || loading) return false;
      loading = true;
      if (!page(frozen.id, frozen.start)) loading = false;
      return loading;
    },
    get latest() { return latest; },
    get frozen() { return frozen; },
    get online() { return online; },
    get loading() { return loading; },
  };
}
