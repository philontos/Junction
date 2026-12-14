// Browser-memory outbox. A local echo is not evidence of remote execution.
// Delivery IDs stay fixed through network failures and explicit safe retries.
export function createCollaborationOutbox({post, lookup, retry, cancel, change = () => {}}) {
  const entries = new Map();
  const terminal = state => ['delivered', 'failed', 'rejected', 'canceled'].includes(state);
  function accept(record) {
    const entry = entries.get(record.id);
    if (!entry) return;
    const confirmedNow=!entry.accepted;
    entry.accepted = true;
    if(confirmedNow)queueMicrotask(()=>drain(entry.request.target));
    // POST can return its earlier ready snapshot after polling or native echo
    // has already confirmed delivery. Never regress a confirmed receipt.
    if (entry.state === 'delivered' || terminal(entry.state) && ['ready', 'dispatching'].includes(record.state)
      || entry.state === 'dispatching' && record.state === 'ready') return;
    if(entry.state!==record.state || entry.error!==(record.error || '')) {
      entry.state = record.state; entry.error = record.error || ''; change();
    }
  }
  function add(request, native = [], local = true, historyKnown = true) {
    const payload=Object.freeze({...request, ...Object.fromEntries(['images','references','contexts'].map(key=>[key,Object.freeze([...(request[key] || [])])]))});
    const entry = {request: payload, id: request.id, at: Date.now(), state: 'queued', error: '', accepted: false, busy: false,
      local, anchor: native.at(-1)?.id || null, historyKnown, echo: null};
    entry.row = {id: 'outbox:' + entry.id, delivery: entry, version: 0};
    entries.set(entry.id, entry); return entry;
  }
  async function transmit(entry, operation) {
    if (entry.busy) return;
    entry.busy = true; change();
    try { accept(await operation()); }
    catch (error) {
      if ((!entry.accepted || entry.state === 'retrying') && entry.state !== 'delivered') {
        entry.state = error.status >= 400 && error.status < 500 ? 'failed' : 'unknown';
        entry.error = error.status ? error.message : '连接未确认，消息已保留。';
      }
    } finally { entry.busy = false; change(); drain(entry.request.target); }
  }
  function drain(actor) {
    const queue=[...entries.values()].filter(e=>e.request.target===actor);
    if(queue.some(e=>e.busy && !e.accepted && e.state!=='delivered'))return;
    const next=queue.find(e=>!e.accepted && !terminal(e.state));
    if(next?.state!=='queued')return;
    next.state='sending';
    void transmit(next,()=>post(next.request));
  }
  function enqueue(request, native, historyKnown = true) {
    if ([...entries.values()].filter(e => !terminal(e.state)).length >= 32) throw Error('待确认消息较多，请先核对送达状态。');
    const entry = add(request, native, true, historyKnown); change();
    drain(request.target);
    return entry;
  }
  function ingest(records, owner) {
    for (const record of records) {
      if (!entries.has(record.id) && record.sender === owner && !record.source && record.action === 'execute' && record.state !== 'delivered') {
        add({...record, images: JSON.parse(record.images || '[]'), references: JSON.parse(record.references || '[]'), contexts: JSON.parse(record.contexts || '[]')}, [], false, false);
      }
      accept(record);
    }
  }
  async function check(entry, allowRetry = false) {
    if (entry.busy || entry.checking) return;
    entry.checking = true; entry.checkingFeedback = allowRetry; if(allowRetry)change();
    try {
      let record;
      try { record = await lookup(entry.id); }
      catch (error) { if (error.status !== 404) throw error; }
      if (record) accept(record);
      if (!allowRetry || entry.state === 'delivered') return;
      if (record && record.state !== 'failed') return; // Uncertain execution is never replayed.
      entry.state = 'retrying'; entry.error = ''; change();
      await transmit(entry, () => record ? retry(entry.id) : post(entry.request));
    } catch (error) {
      if (allowRetry && entry.state !== 'delivered') entry.error = '暂时无法核对送达状态，请稍后重试。';
    } finally { entry.checking = false; entry.checkingFeedback = false; if(allowRetry)change(); drain(entry.request.target); }
  }
  async function discard(entry) {
    // Cancelling is the human decision that closes an uncertain delivery. It
    // never replays the request; the gateway keeps the row as provenance.
    if (!cancel || entry.busy || entry.checking || entry.state === 'delivered' || entry.state === 'canceled') return;
    entry.busy = true; change();
    try { accept(await cancel(entry.id)); }
    catch (error) { entry.error = error.status ? error.message : '暂时无法撤回，请稍后再试。'; }
    finally { entry.busy = false; change(); drain(entry.request.target); }
  }
  function rows(actor, native) {
    const outgoing = [...entries.values()].filter(e => e.request.target === actor), claimed = new Set();
    const positions=new Map(),inputs=new Map();
    native.forEach((row,index)=>{positions.set(row.id,index);if(row.kind==='user' && row.clientId)inputs.set(row.clientId,row);});
    // Exact provider IDs also survive a missing HTTP receipt. Text alone must
    // never establish delivery. Initial native launches may generate their own
    // input ID. Coalesce that visible echo only AFTER the server confirms the
    // delivery, beyond the pre-send boundary, without consuming another known
    // request's ID. Each echo is consumed once.
    for (const entry of outgoing) {
      const exact = inputs.get(entry.id);
      if (exact) {
        if(entry.state!=='delivered')queueMicrotask(()=>drain(actor));
        entry.echo = exact.id; entry.state = 'delivered'; entry.error = '';
      }
      if (entry.echo && positions.has(entry.echo)) claimed.add(entry.echo);
    }
    for (const entry of outgoing) if (!entry.echo && entry.local && entry.historyKnown && entry.state === 'delivered') {
      const boundary=entry.anchor===null?-1:positions.get(entry.anchor);
      if(boundary===undefined)continue;
      const echo = native.find((row,index) => index>boundary && row.kind === 'user' && (!row.clientId || !entries.has(row.clientId)) && !claimed.has(row.id)
        && row.text?.trim() === entry.request.text.trim()
        && (row.images?.length || 0) === (entry.request.images?.length || 0));
      if (echo) { entry.echo = echo.id; claimed.add(echo.id); }
    }
    const linked = new Map(outgoing.filter(e => e.echo).map(e => [e.echo, e.row]));
    const result = native.map(row => linked.get(row.id) || row);
    // Keep unmatched inputs in send order after native events. Reusing their
    // original history anchor would put B/C above A when only A has echoed.
    for (const entry of outgoing) if (!entry.echo && entry.state !== 'canceled' && (entry.local || entry.state !== 'delivered')) {
      result.push(entry.row);
    }
    return result;
  }
  return {entries, enqueue, ingest, rows, check, cancel: discard,
    poll: () => Promise.allSettled([...entries.values()].filter(e => ['ready', 'dispatching', 'unknown'].includes(e.state) && !e.busy).slice(0, 8).map(e => check(e))),
  };
}
