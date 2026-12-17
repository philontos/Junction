// Background documents have no visible catalog to refresh. Schedule the next
// read after the previous one settles so slow relays cannot stack up requests.
export function foregroundPoll(run, interval, { doc = document, win = window } = {}) {
  let timer = null, pending = false, stopped = false, suspended = doc.hidden;
  const clear = () => { clearTimeout(timer); timer = null; };
  const schedule = () => {
    clear();
    if (!stopped && !suspended && !pending) timer = setTimeout(tick, interval);
  };
  async function tick() {
    clear();
    if (stopped || suspended || pending) return;
    pending = true;
    try { await run(); } catch { /* A later visible refresh retries. */ }
    finally { pending = false; schedule(); }
  }
  const hide = () => { suspended = true; clear(); };
  const show = () => {
    if (doc.hidden || !suspended) return;
    suspended = false; void tick();
  };
  const visibility = () => doc.hidden ? hide() : show();
  doc.addEventListener('visibilitychange', visibility);
  win.addEventListener('pagehide', hide);
  win.addEventListener('pageshow', show);
  schedule();
  return () => {
    stopped = true; clear();
    doc.removeEventListener('visibilitychange', visibility);
    win.removeEventListener('pagehide', hide);
    win.removeEventListener('pageshow', show);
  };
}
