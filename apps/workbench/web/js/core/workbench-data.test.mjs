import test from 'node:test';
import assert from 'node:assert/strict';

const device = '11111111-1111-1111-1111-111111111111';
const other = '22222222-2222-2222-2222-222222222222';
const key = 'junction-workbench-preload';
const paths = ['/api/repos', '/api/hosts', '/api/tasks'];
async function setup(t) {
  const originals = ['fetch', 'document', 'sessionStorage', 'I18N'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const storage = new Map(), calls = [], workspace = { mode: 'relay', userId: 'alice', deviceId: device };
  globalThis.sessionStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  globalThis.document = { getElementById: () => ({ dataset: workspace }), querySelector: () => ({ content: '/nodes/' + workspace.deviceId }) };
  globalThis.I18N = { lang: 'zh' };
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return Response.json([{ id: 1, title: 'Fixture task', ...(url.endsWith('/tasks') ? { prompt: 'private prompt' } : {}) }]);
  };
  t.after(() => { for (const [name, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } });
  const module = await import('./workbench-data.js?test=' + crypto.randomUUID());
  return { ...module, calls, workspace, storage };
}
test('portal metadata is consumed once by the authorized device; later reads stay live', async t => {
  const state = await setup(t);
  const first = state.warmWorkbenchData('alice', device);
  assert.equal(state.warmWorkbenchData('alice', device), first, 'concurrent warmups share requests');
  assert.equal(await first, true);
  assert.equal(state.calls.length, 3);
  assert.ok(state.calls.every(call => call.url.startsWith('/nodes/' + device + '/api/')));
  assert.ok(!sessionStorage.getItem(key).includes('private prompt'));
  state.preloadWorkbenchData();
  for (const path of paths) assert.equal((await state.readWorkbenchData(path))[0].id, 1);
  assert.equal(state.calls.length, 3, 'entry reuses all three responses');
  assert.equal(sessionStorage.getItem(key), null, 'handoff is consumed');
  await state.readWorkbenchData('/api/tasks');
  assert.equal(state.calls.length, 4, 'normal polling stays fresh');
});
test('expired, wrong-account, wrong-device, malformed and local-route snapshots are ignored', async t => {
  for (const change of [
    state => { const saved = JSON.parse(sessionStorage.getItem(key)); saved.expires = Date.now() - 1; sessionStorage.setItem(key, JSON.stringify(saved)); },
    state => { state.workspace.userId = 'bob'; },
    state => { state.workspace.deviceId = other; },
    state => { sessionStorage.setItem(key, '{broken'); },
    state => { state.workspace.mode = 'local'; },
  ]) {
    await t.test(change.toString(), async t => {
      const state = await setup(t);
      await state.warmWorkbenchData('alice', device); change(state);
      state.preloadWorkbenchData();
      for (const path of paths) await state.readWorkbenchData(path);
      assert.equal(state.calls.length, 6);
      assert.equal(sessionStorage.getItem(key), null);
    });
  }
});
test('failed or unavailable storage is optional; failed warmup never poisons entry', async t => {
  const state = await setup(t), fetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: 'offline' }, { status: 503 });
  assert.equal(await state.warmWorkbenchData('alice', device), false);
  globalThis.fetch = fetch;
  state.preloadWorkbenchData();
  for (const path of paths) await state.readWorkbenchData(path);
  assert.equal(state.calls.length, 3);
  state.clearWorkbenchPreload();
  sessionStorage.setItem = () => { throw Error('storage unavailable'); };
  assert.equal(await state.warmWorkbenchData('alice', device), false);
});
test('logout cancels pending handoffs and oversized metadata is not retained', async t => {
  const state = await setup(t);
  let resolve;
  globalThis.fetch = () => new Promise(done => { (resolve ||= []).push(done); });
  const warming = state.warmWorkbenchData('alice', device);
  state.clearWorkbenchPreload();
  for (const done of resolve) done(Response.json([{ id: 1 }]));
  assert.equal(await warming, false);
  assert.equal(sessionStorage.getItem(key), null);
  globalThis.fetch = async () => Response.json([{ id: 1, title: 'x'.repeat(512 * 1024) }]);
  assert.equal(await state.warmWorkbenchData('alice', device), false);
  assert.equal(sessionStorage.getItem(key), null);
});

test('a slow or failed list does not throw away the metadata already preloaded', async t => {
  const state = await setup(t), originalFetch = globalThis.fetch;
  let failHost;
  globalThis.fetch = (url, options) => url.endsWith('/hosts') ? new Promise((_, reject) => { failHost = reject; }) : originalFetch(url, options);
  const warming = state.warmWorkbenchData('alice', device);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(JSON.parse(sessionStorage.getItem(key)).data['/api/tasks']);
  failHost(Error('host unavailable'));
  assert.equal(await warming, false);
  globalThis.fetch = originalFetch;
  state.preloadWorkbenchData();
  for (const path of paths) await state.readWorkbenchData(path);
  assert.equal(state.calls.filter(call => call.url.endsWith('/tasks')).length, 1);
  assert.equal(state.calls.filter(call => call.url.endsWith('/repos')).length, 1);
  assert.equal(state.calls.filter(call => call.url.endsWith('/hosts')).length, 1, 'only missing data is fetched at entry');
});
test('an immediate click joins pending warmup and failed preloads can retry immediately', async t => {
  const state = await setup(t), originalFetch = globalThis.fetch;
  let finish = [];
  globalThis.fetch = (url, options) => new Promise(resolve => finish.push(() => resolve(originalFetch(url, options))));
  const warming = state.warmWorkbenchData('alice', device);
  const click = state.finishWorkbenchWarmup('alice', device);
  assert.equal(finish.length, 3);
  finish.forEach(resolve => resolve());
  assert.equal(await click, true); assert.equal(await warming, true);
  state.clearWorkbenchPreload();
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  assert.equal(await state.warmWorkbenchData('alice', device), false);
  globalThis.fetch = originalFetch;
  assert.equal(await state.warmWorkbenchData('alice', device), true);
});
