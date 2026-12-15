import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AgentHostClient, type HostBinding } from './agent-host-client.js';
import type { LaunchContext, LaunchOpts, CommandRunner, McpServerSpec } from './types.js';

export type ClaudeBinding = HostBinding & { version: 1; provider: 'claude'; binary: string; projection: string;
  preparedAt: number; resume: boolean; prompt?: string | null; model?: string | null; instructions?: string | null; settings?: string; addDirs?: string[]; mcpServers?: McpServerSpec[] };
const key = (session: string) => createHash('sha256').update(session).digest('hex');
const file = (dataDir: string, session: string) => path.join(dataDir, 'agent-sessions', 'claude', key(session), 'binding.json');
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
export async function readClaudeBinding(dataDir: string, session: string, cwd?: string): Promise<ClaudeBinding | null> {
  try {
    const binding = JSON.parse(await fs.readFile(file(dataDir, session), 'utf8'));
    if (binding.version !== 1 || binding.provider !== 'claude' || !uuid(binding.threadId) || !path.isAbsolute(binding.cwd)
      || !path.isAbsolute(binding.socket) || !path.isAbsolute(binding.binary) || !path.isAbsolute(binding.projection)
      || !/^[a-f0-9]{64}$/.test(binding.token) || (cwd && await fs.realpath(cwd) !== binding.cwd)
      || (binding.mcpServers != null && (!Array.isArray(binding.mcpServers) || binding.mcpServers.some((server: any) =>
        typeof server?.name !== 'string' || typeof server?.command !== 'string' || !Array.isArray(server?.args)
        || (server.allowedTools != null && (!Array.isArray(server.allowedTools) || server.allowedTools.some((tool: any) => typeof tool !== 'string'))))))) return null;
    return binding;
  } catch { return null; }
}
const listening = (socket: string) => new Promise<boolean>(resolve => {
  const client = net.createConnection(socket), finish = (value: boolean) => { client.destroy(); resolve(value); };
  client.setTimeout(500, () => finish(false)); client.once('error', () => finish(false)); client.once('connect', () => finish(true));
});
async function prepare({ runner, session, cwd, opts }: LaunchContext): Promise<Partial<LaunchOpts>> {
  if (runner.kind !== 'local' || !runner.dataDir) return {};
  const previous = await readClaudeBinding(runner.dataDir, session, cwd);
  const binary = opts.binary || (await runner.exec('which', ['claude'])).trim();
  const version = (await runner.exec(binary, ['--version'], { timeoutMs: 15000 })).match(/^(\d+)\.(\d+)\.(\d+)/);
  // This is the oldest CLI verified with the pinned SDK/control capabilities.
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && (Number(version[2]) < 1 || Number(version[2]) === 1 && Number(version[3]) < 335))) {
    if (previous) throw Error('恢复统一会话需要 Claude Code 2.1.335 或更新版本。');
    return {};
  }
  if (previous && (await listening(previous.socket) || Date.now() - previous.preparedAt < 15000)) throw Error('此 Claude 会话已在运行，请直接打开任务。');
  let threadId = opts.resume ? previous?.threadId || opts.sessionId : opts.sessionId || randomUUID();
  if (opts.resume && !threadId) threadId = (await fs.readFile(path.join(cwd, '.claude/session-id'), 'utf8').catch(() => '')).trim();
  if (!uuid(threadId)) return {}; // Old tasks without an exact binding keep their TUI.
  const socketDir = path.join('/tmp', `junction-agents-${process.getuid?.() ?? 'local'}`);
  await fs.mkdir(socketDir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(socketDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) throw Error('Agent 通信目录权限无效。');
  // Each launch has its own endpoint, so cleanup can never disconnect another launch.
  const socket = path.join(socketDir, randomBytes(12).toString('hex') + '.sock');
  const target = file(runner.dataDir, session);
  const binding: ClaudeBinding = { version: 1, provider: 'claude', threadId, cwd: await fs.realpath(cwd), socket,
    token: randomBytes(32).toString('hex'), binary, projection: path.join(path.dirname(target), `context-${threadId}.jsonl`),
    preparedAt: Date.now(), resume: !!opts.resume, prompt: opts.resume ? undefined : opts.prompt, model: opts.model,
    instructions: opts.workspaceInstructions, settings: opts.claudeSettings, addDirs: opts.addDirs,
    ...(opts.mcpServers?.length ? { mcpServers: opts.mcpServers } : {}) };
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const launchFile = path.join(path.dirname(target), 'launch-' + randomUUID() + '.json');
  await fs.writeFile(launchFile, JSON.stringify(binding), { mode: 0o600 });
  await fs.writeFile(target + '.next', JSON.stringify(binding), { mode: 0o600 }); await fs.rename(target + '.next', target);
  return { sessionId: threadId, agentHostConfig: launchFile, binary: process.execPath };
}
export async function stopClaudeSession(runner: CommandRunner & { dataDir?: string }, session: string) {
  if (runner.kind !== 'local' || !runner.dataDir) return;
  const binding = await readClaudeBinding(runner.dataDir, session);
  if (!binding || !await listening(binding.socket)) return;
  const client = new AgentHostClient(binding, () => {});
  const timer = setTimeout(() => client.close(), 2000);
  try { await client.open(); await client.request('shutdown', {}, true); }
  catch { /* The owner still terminates this exact tmux task after cleanup. */ }
  finally { clearTimeout(timer); client.close(); }
}

// Held until tmux has accepted this exact launch. Concurrent launch failures
// never shut down or overwrite the winning task process.
export async function prepareClaudeLaunch(context: LaunchContext): Promise<Partial<LaunchOpts>> {
  const { runner, session } = context;
  if (runner.kind !== 'local' || !runner.dataDir) return {};
  const lock = file(runner.dataDir, session) + '.lock';
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  try { const h = await fs.open(lock, 'wx', 0o600); await h.writeFile(String(process.pid)); await h.close(); }
  catch (error: any) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(await fs.readFile(lock, 'utf8').catch(() => ''));
    let stale = false;
    if (pid > 0) { try { process.kill(pid, 0); } catch (e: any) { stale = e.code === 'ESRCH'; } }
    if (stale) { await fs.unlink(lock); return prepareClaudeLaunch(context); }
    throw Error('此任务正在启动，请稍后重试。');
  }
  try {
    const prepared = await prepare(context);
    if (!prepared.agentHostConfig) await fs.unlink(lock);
    return prepared;
  } catch (error) { await fs.unlink(lock).catch(() => {}); throw error; }
}
export async function finishClaudeLaunch({ runner, session, opts }: LaunchContext, started: boolean) {
  if (!runner.dataDir || !opts.agentHostConfig) return;
  try {
    if (!started) {
      const candidate = JSON.parse(await fs.readFile(opts.agentHostConfig, 'utf8')) as ClaudeBinding;
      const current = await readClaudeBinding(runner.dataDir, session);
      if (current?.token === candidate.token) await fs.unlink(file(runner.dataDir, session));
      await fs.unlink(opts.agentHostConfig).catch(() => {});
    }
  } finally { await fs.unlink(file(runner.dataDir, session) + '.lock').catch(() => {}); }
}
