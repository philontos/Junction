// Real native fork/stream/interrupt protocol, isolated home + loopback model.
// No private logs, shared daemon, tmux sessions or external model requests.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { CodexRpc } from '@junction/agent-adapters/codex-rpc';
import { CodexSession } from '@junction/agent-adapters/codex-session';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-native-side-'));
const binary = process.env.CODEX_BINARY || 'codex', sock = path.join(root, 'control.sock');
const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, TERM: 'dumb', FIXTURE_KEY: 'fixture-only',
  NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '' };
const requests = [];
const provider = http.createServer(async (req, res) => {
  if (req.url !== '/v1/responses') { res.writeHead(404); res.end(); return; }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
  const last = [...body.input].reverse().find(item => item.role === 'user');
  const text = (last?.content || []).map(part => part.text || '').join('');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  const id = 'resp_' + requests.length;
  send('response.created', { response: { id, status: 'in_progress', output: [] } });
  if (text.startsWith('Keep ')) return;
  const answer = text.includes('side') ? 'fixture side answer' : 'fixture parent answer';
  const item = { type: 'message', id: 'msg_' + requests.length, role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] };
  send('response.output_item.added', { output_index: 0, item });
  send('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: answer });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } }); res.end();
});
provider.on('connect', (_req, socket) => socket.destroy()); provider.on('upgrade', (_req, socket) => socket.destroy());
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
env.HTTP_PROXY = env.http_proxy = env.HTTPS_PROXY = env.https_proxy = `http://127.0.0.1:${provider.address().port}`;
const config = ['-c', 'model_provider="fixture"', '-c', 'model_providers.fixture.name="Side fixture"', '-c', `model_providers.fixture.base_url="http://127.0.0.1:${provider.address().port}/v1"`,
  '-c', 'model_providers.fixture.env_key="FIXTURE_KEY"', '-c', 'model_providers.fixture.supports_websockets=false', '-c', 'check_for_update_on_startup=false',
  '-c', 'features.plugins=false', '-c', 'features.apps=false', '-c', 'features.shell_snapshot=false', '-c', 'features.respect_system_proxy=false', '-c', 'features.system_proxy_fallback=false'];
const server = spawn(process.env.CODEX_SERVER_BINARY || binary, [...config, 'app-server', '--listen', 'unix://' + sock], { cwd: root, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
server.stderr.resume(); const exited = new Promise(resolve => server.once('exit', resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async condition => { for (let i = 0; i < 400; i++) { if (condition()) return; await delay(50); } throw Error('native side fixture timed out'); };
const factory = (receive, offline) => new CodexRpc(receive, offline, { binary, socket: sock, env, cwd: root });
let rpc, parent, side;
try {
  for (let i = 0; i < 100; i++) { if (await fs.stat(sock).catch(() => null)) break; await delay(50); }
  rpc = factory(() => {}, () => {});
  await rpc.request('initialize', { clientInfo: { name: 'side_fixture', version: '1' }, capabilities: { experimentalApi: true } }); rpc.send({ method: 'initialized', params: {} });
  const started = await rpc.request('thread/start', { cwd: root, model: 'gpt-5.4', modelProvider: 'fixture', approvalPolicy: 'never', sandbox: 'read-only' });
  await rpc.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'Parent fixture history', text_elements: [] }] });
  await until(() => requests.length === 1); await delay(100);
  parent = new CodexSession(started.thread.id, root, () => {}, factory); await parent.open();
  await until(() => parent.state.status === 'idle');
  await parent.submit('parent-running', 'Keep parent active', []); await until(() => requests.length === 2);
  const parentTurn = parent.state.turnId;
  side = await parent.forkSide(() => {});
  assert.equal(parent.state.turnId, parentTurn); assert.equal(requests.length, 2, 'forking never continues the parent task');
  assert.deepEqual((await side.history()).items, [], 'inherited history is model context, not duplicated in the side UI');
  await side.submit('side-question', 'A side question', []); await until(() => side.state.status === 'idle');
  assert.ok((await side.history()).items.some(item => item.text === 'fixture side answer'));
  assert.equal((await side.status()).threadId, side.state.threadId);
  assert.ok(!(await parent.history()).items.some(item => item.text === 'fixture side answer'));
  assert.match(JSON.stringify(requests.at(-1).input), /Side conversation boundary/);
  assert.match(JSON.stringify(requests.at(-1).input), /Parent fixture history/);
  await side.submit('side-running', 'Keep side active', []); await until(() => requests.length === 4);
  await side.interrupt(); await until(() => side.state.status === 'idle');
  assert.equal(parent.state.turnId, parentTurn); assert.equal(parent.state.status, 'active');
  console.log(JSON.stringify({ native_side: true, inherited_context: true, isolated_history: true, independent_stop: true, parent_uninterrupted: true, provider_requests: requests.length }));
} finally {
  if (side?.state.turnId) await side.interrupt().catch(() => {});
  if (parent?.state.turnId) await parent.interrupt().catch(() => {});
  side?.close(); parent?.close(); rpc?.close();
  try { process.kill(-server.pid, 'SIGTERM'); } catch {}
  const forced = setTimeout(() => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} }, 4000);
  provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); await exited; clearTimeout(forced);
  await fs.rm(root, { recursive: true, force: true });
}
