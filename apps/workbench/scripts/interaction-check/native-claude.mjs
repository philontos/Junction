// A real Claude CLI, fresh HOME and loopback-only model; no user logs or credentials.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startClaudeHost } from '@junction/agent-adapters/claude-host';
import { claudeAdapter } from '@junction/agent-adapters/claude';
import { AgentHostClient } from '@junction/agent-adapters/agent-host-client';
if (process.argv[2] !== '--fixture') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-claude-'));
  const binary = process.env.CLAUDE_BINARY || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--fixture', root, binary], {
    detached: true, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'),
      ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
      NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' },
  });
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, 150000);
  try { const code = await new Promise(resolve => child.on('exit', resolve)); assert.equal(code, 0); }
  finally { clearTimeout(timer); try { process.kill(-child.pid, 'SIGTERM'); } catch {} await fs.rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3], binary = process.argv[4], requests = [], events = [];
  let hold = false, step = 0;
  const provider = http.createServer(async (req, res) => {
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return; }
    let data = ''; for await (const chunk of req) data += chunk;
    const body = JSON.parse(data); requests.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, value) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n');
    const id = 'msg_fixture_' + requests.length;
    send('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null,
      usage: { input_tokens: 12, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
    if (hold) return;
    if (step < 2) {
      const ask = step++ === 0;
      send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call_fixture', name: ask ? 'AskUserQuestion' : 'Bash', input: {} } });
      send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(ask ? { questions: [{ header: 'Fixture', question: 'Choose a fixture option', multiSelect: false, options: [{ label: 'A', description: 'One' }, { label: 'B', description: 'Two' }] }] } : { command: 'printf fixture > ' + path.join(root, 'owned-output.txt'), description: 'Fixture write' }) } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 15 } });
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Claude fixture complete' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } });
    }
    send('message_stop', {}); res.end();
  });
  provider.on('connect', (_request, socket) => socket.destroy());
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${provider.address().port}`;
  process.env.ANTHROPIC_BASE_URL = url;
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.http_proxy = process.env.https_proxy = url;
  const binding = { version: 1, provider: 'claude', threadId: randomUUID(), cwd: root, binary, preparedAt: Date.now(),
    projection: path.join(root, 'projection.jsonl'), socket: path.join(root, 'host.sock'), token: randomBytes(32).toString('hex'), resume: false };
  const options = { settingSources: [], extraArgs: { 'replay-user-messages': null, 'strict-mcp-config': null }, model: 'claude-sonnet-4-6' };
  let host, a, b, owned, ownedExit;
  const until = async (label, condition) => { for (let i = 0; i < 500; i++) { if (await condition()) return; await new Promise(r => setTimeout(r, 50)); } throw Error(label + ': ' + JSON.stringify({ events: events.filter(e => e.type === 'item' || e.type === 'interaction'), tools: requests[0]?.tools?.map(t => t.name), lastInput: requests.at(-1)?.messages?.at(-1) })); };
  try {
    host = await startClaudeHost(binding, options); await host.ready;
    for (const frame of [null, {id:1, token:'雪'.repeat(64), operation:'open'}]) {
      await new Promise(resolve => { const socket=net.createConnection(binding.socket); socket.on('error',resolve); socket.on('close',resolve); socket.on('connect',()=>socket.write(JSON.stringify(frame)+'\n')); });
    }
    a = new AgentHostClient(binding, event => events.push(event)); await a.open();
    assert.equal((await a.history()).items.length, 0);
    await a.submit('initial-fixture', 'Ask the fixture question', []);
    await until('native question', () => a.interactions.size);
    a.close();
    b = new AgentHostClient(binding, event => events.push(event)); await b.open();
    assert.equal(b.interactions.size, 1);
    await b.answer([...b.interactions.keys()][0], { choice: 'accept', answers: { '0': 'A' } });
    await until('native approval', () => [...b.interactions.values()].some(i => i.kind === 'approval'));
    const approval = [...b.interactions.values()].find(i => i.kind === 'approval');
    await b.answer(approval.id, { choice: 'decline' });
    await until('completed answer', () => b.state.status === 'idle');
    assert.equal(await fs.stat(path.join(root,'owned-output.txt')).catch(()=>null), null);
    const history = await b.history();
    assert.equal(history.items.filter(i => i.clientId === 'initial-fixture').length, 1);
    assert.ok(history.items.some(i => i.text === 'Claude fixture complete' && i.context.content[0].kind === 'text'));
    assert.ok(events.some(e => e.type === 'delta'));
    const imageDir = path.join(root, '.claude', 'pasted'); await fs.mkdir(imageDir, { recursive: true });
    const image = path.join(imageDir, 'paste-fixture.png');
    await fs.writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
    const before = requests.length;
    const selected = (await b.models()).find(m => m.id.includes('haiku')) || (await b.models())[0];
    assert.ok(selected);
    const selection = { model: selected.id };
    await b.submit('image-fixture', 'Read fixture image', [image], selection);
    await b.submit('image-fixture', 'Read fixture image', [image], selection); // host receipt dedupe
    await until('image result', () => b.state.status === 'idle');
    assert.equal(requests.length, before + 1);
    assert.match(JSON.stringify(requests.at(-1)), /image\/png/);
    assert.ok((await b.status()).usage.last.totalTokens > 0);
    b.close();
    a = new AgentHostClient(binding, event => events.push(event)); await a.open();
    assert.equal((await a.history()).items.filter(i => i.clientId === 'image-fixture').length, 1);
    hold = true; await a.submit('stop-fixture', 'Stay active', []);
    await until('active request', () => requests.length > before + 1);
    await a.interrupt(); await until('interrupted', () => a.state.status === 'idle'); hold = false;
    a.close(); await host.close();
    await fs.rm(binding.projection); // Resume must reconstruct from this fixture's native JSONL.
    host = await startClaudeHost({ ...binding, resume: true }, options); await host.ready;
    a = new AgentHostClient(binding, event => events.push(event)); await a.open();
    const resumed = await a.history();
    assert.equal(resumed.items.filter(i => i.text === 'Ask the fixture question').length, 1);
    assert.equal(resumed.items.filter(i => i.text === 'Read fixture image').length, 1);
    await a.submit('after-resume', 'Exact resumed fixture', []);
    await until('resumed result', () => a.state.status === 'idle');
    a.close(); await host.close(); host = null;
    const config = path.join(root, 'launch.json');
    await fs.writeFile(config, JSON.stringify({ ...binding, resume:true }), { mode:0o600 });
    const argv = claudeAdapter.launch({agentHostConfig:config});
    owned = spawn(argv[0], argv.slice(1), {cwd:root,env:process.env,stdio:['ignore','pipe','pipe']});
    owned.stdout.resume(); owned.stderr.resume();
    ownedExit = new Promise(resolve => owned.once('exit', resolve));
    a = new AgentHostClient(binding, event => events.push(event)); await a.open();
    assert.equal(a.state.threadId,binding.threadId);
    await a.submit('host-process','Process-owned fixture',[]);
    await until('process result',()=>a.state.status==='idle');
    a.close();
    b = new AgentHostClient(binding, event => events.push(event)); await b.open();
    assert.ok((await b.history()).items.some(i=>i.text==='Process-owned fixture'));
    await b.request('shutdown',{},true); b.close(); await ownedExit;
    console.log(JSON.stringify({ native_claude: true, exact_session: binding.threadId, streaming: true, pending_question_reconnect: true, native_approval_denied: true, malformed_frames_rejected: true,
      no_duplicate_submit: true, image_input: true, native_model_selection: true, interrupt: true, native_resume: true, independent_host_launch: true, requests: requests.length }));
  } finally { a?.close(); b?.close(); await host?.close(); owned?.kill('SIGTERM'); if (ownedExit) await ownedExit; provider.closeAllConnections(); await new Promise(r => provider.close(r)); }
}
