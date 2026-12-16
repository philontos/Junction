import { api, nodeBase } from './dom.js';

const resources = ['/api/repos', '/api/hosts', '/api/tasks'];
const pending = new Map();
const storageKey = 'junction-workbench-preload';
const lifetime = 30000;
let warming;

export function clearWorkbenchPreload() {
  warming?.controller.abort();
  warming = null;
  try { sessionStorage.removeItem(storageKey); } catch {}
}

// Only the selected, authenticated relay device is warmed. Keep one bounded,
// short-lived handoff in this tab; no terminal, transcript or prompt is retained.
export function warmWorkbenchData(user, device) {
  if (!user || !/^[0-9a-f-]{36}$/.test(device) || navigator.connection?.saveData) return Promise.resolve(false);
  const signature = JSON.stringify([user, device]);
  if (warming?.signature === signature && warming.until > Date.now()) return warming.promise;
  if (warming && warming.signature !== signature) clearWorkbenchPreload();
  const entry = { signature, until: Date.now() + 15000, controller: new AbortController() };
  warming = entry;
  entry.promise = (async () => {
    try {
      let saved;
      try {
        const encoded = sessionStorage.getItem(storageKey);
        if (encoded?.length <= 512 * 1024) saved = JSON.parse(encoded);
      } catch {}
      const reusable = saved?.version === 1 && saved.user === user && saved.device === device
        && saved.expires > Date.now() && saved.expires <= Date.now() + lifetime;
      const data = reusable ? Object.fromEntries(resources.filter(path => validList(saved.data?.[path])).map(path => [path, saved.data[path]])) : {};
      const expires = reusable ? saved.expires : Date.now() + lifetime;
      const results = await Promise.allSettled(resources.map(async path => {
        if (data[path]) return;
        const value = await api('/nodes/' + device + path, { signal: AbortSignal.any([entry.controller.signal, AbortSignal.timeout(15000)]) });
        if (warming !== entry || !validList(value)) throw new Error('Invalid warmup');
        data[path] = path === '/api/tasks' ? value.map(({ prompt: _prompt, ...metadata }) => metadata) : value;
        // Persist each ready list: a slow/failed host request must not discard
        // tasks already received, including a click during the warmup.
        const encoded = JSON.stringify({ version: 1, user, device, expires, data });
        if (encoded.length > 512 * 1024) throw new Error('Oversized warmup');
        sessionStorage.setItem(storageKey, encoded);
      }));
      const ok = warming === entry && results.every(result => result.status === 'fulfilled');
      if (!ok && warming === entry) warming = null;
      return ok;
    } catch { return false; } // Optional warmup never blocks device management or entry.
  })();
  return entry.promise;
}

// A click joins existing work briefly instead of cancelling it immediately and
// issuing the same requests in the destination. It never waits out a timeout.
export async function finishWorkbenchWarmup(user, device) {
  let timer;
  try { return await Promise.race([warmWorkbenchData(user, device), new Promise(resolve => { timer = setTimeout(() => resolve(false), 800); })]); }
  finally { clearTimeout(timer); }
}

function validList(value) {
  return Array.isArray(value) && value.every(item => item && typeof item === 'object' && !Array.isArray(item));
}

function takeSnapshot() {
  try {
    const encoded = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (!encoded || encoded.length > 512 * 1024) return null;
    const snapshot = JSON.parse(encoded);
    const workspace = document.getElementById('cloud-device-switcher')?.dataset;
    // The destination document is authorized by the server before it supplies
    // these identities. Cached metadata is never a device or execution grant.
    if (!workspace || workspace.mode !== 'relay' || snapshot.version !== 1
      || snapshot.user !== workspace.userId || snapshot.device !== workspace.deviceId
      || nodeBase() !== '/nodes/' + workspace.deviceId
      || !(snapshot.expires > Date.now() && snapshot.expires <= Date.now() + lifetime)
      || !snapshot.data || typeof snapshot.data !== 'object') return null;
    return Object.fromEntries(resources.filter(path => validList(snapshot.data[path])).map(path => [path, snapshot.data[path]]));
  } catch { return null; }
}

// Start after device routing is confirmed, in parallel with importing main.js.
// Each result is consumed once by the normal loader; subsequent reads stay live.
export function preloadWorkbenchData() {
  const snapshot = takeSnapshot();
  for (const path of resources) {
    if (pending.has(path)) continue;
    const request = snapshot?.[path] ? Promise.resolve(snapshot[path]) : api(path, { signal: AbortSignal.timeout(15000) });
    pending.set(path, request);
    request.catch(() => {}); // The consuming loader owns error presentation.
  }
}

export function readWorkbenchData(path, options = {}) {
  const request = pending.get(path);
  if (!request) return api(path, options);
  pending.delete(path);
  return request;
}
