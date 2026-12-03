import { api, nodeBase } from './dom.js';

const resources = ['/api/repos', '/api/hosts', '/api/tasks'];
const pending = new Map();
const storageKey = 'junction-workbench-preload';
const lifetime = 30000;
let warming;

export function clearWorkbenchPreload() {
  warming = null;
  try { sessionStorage.removeItem(storageKey); } catch {}
}

// Only the selected, authenticated relay device is warmed. Keep one bounded,
// short-lived handoff in this tab; no terminal, transcript or prompt is retained.
export function warmWorkbenchData(user, device) {
  if (!user || !/^[0-9a-f-]{36}$/.test(device) || navigator.connection?.saveData) return Promise.resolve(false);
  const signature = JSON.stringify([user, device]);
  if (warming?.signature === signature && warming.until > Date.now()) return warming.promise;
  if (warming?.signature !== signature) clearWorkbenchPreload();
  const entry = { signature, until: Date.now() + 15000 };
  warming = entry;
  entry.promise = (async () => {
    try {
      const values = await Promise.all(resources.map(path => api('/nodes/' + device + path, { signal: AbortSignal.timeout(15000), priority: 'low' })));
      if (warming !== entry || !values.every(validList)) return false;
      const data = Object.fromEntries(resources.map((path, i) => [path, path === '/api/tasks'
        ? values[i].map(({ prompt: _prompt, ...metadata }) => metadata) : values[i]]));
      const encoded = JSON.stringify({ version: 1, user, device, expires: Date.now() + lifetime, data });
      if (encoded.length > 512 * 1024) return false;
      sessionStorage.setItem(storageKey, encoded);
      return true;
    } catch { return false; } // Optional warmup never blocks Context or entry.
  })();
  return entry.promise;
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
      || !resources.every(path => validList(snapshot.data?.[path]))) return null;
    return snapshot.data;
  } catch { return null; }
}

// Start after device routing is confirmed, in parallel with importing main.js.
// Each result is consumed once by the normal loader; subsequent reads stay live.
export function preloadWorkbenchData() {
  const snapshot = takeSnapshot();
  for (const path of resources) {
    if (pending.has(path)) continue;
    const request = snapshot ? Promise.resolve(snapshot[path]) : api(path, { signal: AbortSignal.timeout(15000) });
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
