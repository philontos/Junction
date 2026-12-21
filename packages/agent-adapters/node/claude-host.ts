import fs from 'node:fs/promises';
import net from 'node:net';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ClaudeSession, type ClaudeSessionOptions } from './claude-session.js';
import { AgentOperationError, type AgentEvent } from './session.js';
import type { ClaudeBinding } from './claude-binding.js';

// Task-owned process: node upgrades disconnect clients, not the native execution.
export async function startClaudeHost(binding: ClaudeBinding, testOptions?: ClaudeSessionOptions['testOptions']) {
  const clients = new Set<net.Socket>(), authenticated = new Set<net.Socket>();
  let closing = false, queue = Promise.resolve();
  const receipts = new Map<string, { signature: string; at: number; result: Promise<any> }>();
  function send(socket: net.Socket, frame: unknown) {
    if (socket.destroyed) return;
    if (socket.writableLength > 8 * 1024 * 1024) { socket.destroy(); return; }
    socket.write(JSON.stringify(frame) + '\n');
  }
  const event = (event: AgentEvent) => {
    for (const client of authenticated) send(client, { type: 'event', event });
    if (event.type === 'offline') setTimeout(() => void close(), 100);
  };
  const { threadId, cwd, binary, projection, resume, prompt, model, instructions, settings, addDirs, mcpServers } = binding;
  const adapter = new ClaudeSession({ threadId, cwd, binary, projection, resume, prompt, model, instructions, settings, addDirs, mcpServers, testOptions }, event);
  let begin!: () => void;
  const ready = new Promise<void>(resolve => { begin = resolve; }).then(() => adapter.open());
  const server = net.createServer(socket => {
    clients.add(socket); socket.setEncoding('utf8');
    let buffer = '';
    const authTimeout = setTimeout(() => { if (!authenticated.has(socket)) socket.destroy(); }, 5000);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clearTimeout(authTimeout); clients.delete(socket); authenticated.delete(socket); });
    socket.on('data', chunk => {
      buffer += chunk; if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let request: any;
        try { request = JSON.parse(line); } catch { socket.destroy(); return; }
        if (!request || typeof request !== 'object' || typeof request.token !== 'string' || !/^[a-f0-9]{64}$/.test(request.token)
          || !timingSafeEqual(Buffer.from(request.token), Buffer.from(binding.token))) { socket.destroy(); return; }
        if (!Number.isSafeInteger(request.id) || typeof request.operation !== 'string') { socket.destroy(); return; }
        authenticated.add(socket); clearTimeout(authTimeout);
        void perform(request.operation, request.args).then(result => send(socket, { type: 'response', id: request.id, result }), error =>
          send(socket, { type: 'response', id: request.id, error: error instanceof Error ? error.message : '操作失败', uncertain: error instanceof AgentOperationError && error.uncertain }));
      }
    });
  });
  async function perform(operation: string, args: any) {
    if (operation === 'shutdown') { setTimeout(() => void close(), 50); return {}; }
    await ready;
    if (operation === 'open') return { cwd: binding.cwd, state: adapter.state, models: await adapter.models(),
      commands: adapter.commands, capabilities: adapter.capabilities, interactions: [...adapter.interactions.values()],
      acknowledgedInputs: adapter.acknowledgedInputs };
    if (operation === 'history') return adapter.history(args?.cursor, args?.limit);
    if (operation === 'item') return adapter.item(args?.id, args?.turnId);
    if (operation === 'status') return adapter.status({ quota: args?.quota === true });
    if (operation === 'interrupt') return adapter.interrupt();
    if (operation === 'answer') return adapter.answer(args?.id, args?.answer);
    if (operation === 'compact') return adapter.compact();
    if (operation !== 'submit') throw Error('此 Agent 不支持该操作。');
    if (typeof args?.id !== 'string' || args.id.length > 128 || typeof args.text !== 'string' || args.text.length > 256000
      || !Array.isArray(args.images) || args.images.length > 8 || args.images.some((f: any) => typeof f !== 'string')) throw Error('无效的输入。');
    const signature = createHash('sha256').update(JSON.stringify(args)).digest('hex');
    const previous = receipts.get(args.id);
    if (previous) { if (previous.signature !== signature) throw Error('操作编号已被使用。'); return previous.result; }
    for (const [id, receipt] of receipts) if (Date.now() - receipt.at > 600000) receipts.delete(id);
    if (receipts.size >= 1000) throw Error('暂存操作过多，请稍后重试。');
    const result = queue.then(() => adapter.submit(args.id, args.text, args.images, args.selection));
    queue = result.catch(() => {}); receipts.set(args.id, { signature, at: Date.now(), result });
    return result;
  }
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(binding.socket, resolve); });
  await fs.chmod(binding.socket, 0o600);
  begin(); void ready.catch(error => event({ type: 'offline', message: error.message }));
  async function close() {
    if (closing) return; closing = true; adapter.close();
    for (const client of clients) client.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.unlink(binding.socket).catch(() => {});
  }
  return { adapter, ready, close };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const binding = JSON.parse(await fs.readFile(process.argv[2], 'utf8')) as ClaudeBinding;
  const host = await startClaudeHost(binding);
  for (const signal of ['SIGTERM','SIGHUP','SIGINT'] as const) process.once(signal, () => { void host.close(); });
  try { await host.ready; process.stdout.write('Claude Code · Junction 会话已就绪。请在工作台中发送消息。\n'); }
  catch (error) { process.stderr.write((error instanceof Error ? error.message : 'Claude 启动失败') + '\n'); await host.close(); process.exitCode = 1; }
}
