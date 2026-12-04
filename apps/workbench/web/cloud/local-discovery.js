import { localDevice, localOrigin, rememberLocalDevice, forgetLocalDevice, legacyLocalWorkspaceEnabled } from './device-routing.js';

let cached;
const storageKey = 'junction-local-discovery';
const lifetime = 30000;
// Supported node runtimes are desktop/server processes. A phone or tablet
// cannot be that loopback node; probing every advertised port only delays entry
// (and can produce an irrelevant local-network permission failure in Safari).
export function canHostLocalNode() {
  return !(navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/.test(navigator.userAgent || '')
    || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
async function permissionBlocked() {
  for (const name of ['loopback-network', 'local-network-access']) {
    try { return (await navigator.permissions.query({ name })).state !== 'granted'; } catch {}
  }
  return false;
}

// Probe only loopback addresses advertised by this account's connected nodes.
// IDs must match: a port belonging to a different device is not local evidence.
// This is routing discovery, never authentication; login still uses node grants.
export async function discoverLocalDevice(user, items, { retry = false } = {}) {
  if (!legacyLocalWorkspaceEnabled()) return { local: null, blocked: false };
  const known = localDevice(user);
  if (!canHostLocalNode()) {
    if (known) forgetLocalDevice(user, known.device);
    return { local: null, blocked: false };
  }
  if (known && items.some(d => d.id === known.device)) return { local: known, blocked: false };
  if (known) forgetLocalDevice(user, known.device);
  const candidates = items.filter(d => d.online && /^[0-9a-f-]{36}$/.test(d.id) && localOrigin(d.local_origin));
  const signature = JSON.stringify([user, candidates.map(d => [d.id, d.local_origin])]);
  if (!retry && cached?.signature === signature && cached.until > Date.now()) return cached.promise;
  // Portal -> workbench is one document navigation. Reuse a recent completed
  // negative probe for this same account/directory, not another six-second wait.
  // Known local identity is checked above; denied permissions are never saved.
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (!retry && saved?.signature === signature && saved.until > Date.now() && saved.until <= Date.now() + lifetime) {
      return { local: null, blocked: false };
    }
    sessionStorage.removeItem(storageKey);
  } catch {}
  const promise = (async () => {
    await Promise.all(candidates.map(async d => {
      const challenge = crypto.randomUUID();
      try {
        const response = await fetch(d.local_origin + '/local/identity?' + new URLSearchParams({ device: d.id, challenge }), {
          mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
          referrerPolicy: 'no-referrer', targetAddressSpace: 'loopback', signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) return;
        const identity = await response.json();
        if (identity.device_id === d.id && identity.challenge === challenge) rememberLocalDevice(user, d.id, d.local_origin);
      } catch { /* Absent listeners and browser permission failures are not proof. */ }
    }));
    const local = localDevice(user);
    const result = { local, blocked: !local && candidates.length > 0 && await permissionBlocked() };
    if (!result.local && !result.blocked) {
      try { sessionStorage.setItem(storageKey, JSON.stringify({ signature, until: Date.now() + lifetime })); } catch {}
    }
    return result;
  })();
  cached = { signature, promise, until: Date.now() + lifetime };
  return promise;
}
