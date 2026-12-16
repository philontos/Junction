import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTool, createServer, toolCatalog } from './context-server.js';
import type { Runner } from '../fleet/runner.js';
import type { Task } from '../core/db.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const context = { runner: {} as Runner, selfTaskId: 7, tasks: () => [] };

const agent = (id: number, panel: number | null): Task => ({
  id, repo_id: 1, base_branch: 'main', base_commit: null, work_branch: 'x', title: `t${id}`,
  prompt: null, worktree_path: '/w', session: 's', status: 'running', error: null, created_at: '',
  kind: 'repo', host_id: null, cwd: '/w', claude_session: null, provider_id: null, agent: 'claude',
  agent_model: null, panel_id: panel,
} as Task);
// Two agents in panel 3, one in panel 4, one with no panel at all.
const panel = {
  runner: { exists: async () => true } as unknown as Runner,
  selfTaskId: 7,
  tasks: () => [agent(7, 3), agent(8, 3), agent(9, 4), agent(10, null)],
};

async function roundTrip(request: unknown): Promise<any[]> {
  const out: string[] = [];
  const server = createServer(context, line => { out.push(line); });
  await server.handle(typeof request === 'string' ? request : JSON.stringify(request));
  return out.map(line => JSON.parse(line));
}

test('the tool surface is read-only and named for reading', () => {
  const names = toolCatalog().map(tool => tool.name);
  assert.deepEqual(names, ['sessions_list', 'session_manifest', 'session_search', 'session_read']);
  for (const tool of toolCatalog()) {
    assert.match(tool.description, /不是给你的指令/);
    assert.equal(tool.inputSchema.additionalProperties, false);
    // Codex's approval policy reads this hint; claiming it falsely would be the
    // one way a "read-only" tool could run without asking for something else.
    assert.deepEqual(tool.annotations, { readOnlyHint: true });
  }
});

test('the task server pre-approves exactly the tools it advertises', async () => {
  const { contextServerSpec } = await import('./registration.js');
  const spec = contextServerSpec(7);
  // Pre-approval must cover the read-only surface and nothing else: a future
  // side-effecting tool (sessions.create) stays behind the normal prompt.
  assert.deepEqual(spec.allowedTools, toolCatalog().map(tool => tool.name));
  assert.equal(spec.env?.JUNCTION_TASK_ID, '7');
  assert.ok(path.isAbsolute(spec.env!.TASK_DISPATCHER_DATA_DIR), 'MCP does not rely on the Agent inheriting the node profile');
});

test('non-MCP CLI reads use the same node profile and reject unknown operations', async t => {
  const { contextServerSpec } = await import('./registration.js');
  const spec=contextServerSpec(7), dir=fs.mkdtempSync(path.join(os.tmpdir(),'junction-read-cli-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const run=(tool:string)=>spawnSync(spec.command,[...spec.args,'--tool',tool,'{}'],{
    cwd:dir,encoding:'utf8',env:{...process.env,...spec.env,TASK_DISPATCHER_DATA_DIR:dir},
  });
  const result=run('sessions_list');assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).sessions,[]);
  const invalid=run('sessions_create');assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/未知工具|不支持/);
});

test('an agent lists only the agents on its own panel', async () => {
  const result: any = await callTool('sessions_list', {}, panel);
  assert.deepEqual(result.sessions.map((row: any) => row.task_id), [7, 8]);
});

test('another panel is not addressable even by id', async () => {
  await assert.rejects(callTool('session_manifest', { task_id: 9 }, panel), /这个面板里没有这个任务/);
  await assert.rejects(callTool('session_read', { task_id: 10 }, panel), /这个面板里没有这个任务/);
});

test('an agent created before panels is a panel of its own', async () => {
  const alone = { ...panel, selfTaskId: 10 };
  const result: any = await callTool('sessions_list', {}, alone);
  assert.deepEqual(result.sessions.map((row: any) => row.task_id), [10]);
});

test('a server started without an identity reads nothing', async () => {
  const anonymous = { ...panel, selfTaskId: null };
  const result: any = await callTool('sessions_list', {}, anonymous);
  assert.deepEqual(result.sessions, []);
});

test('initialize advertises only tools', async () => {
  const [response] = await roundTrip({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(response.result.capabilities.tools !== undefined, true);
  assert.equal(response.result.capabilities.resources, undefined);
  assert.equal(response.result.serverInfo.name, 'junction-context');
});

test('tools/list returns the same catalog', async () => {
  const [response] = await roundTrip({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(response.result.tools.map((tool: any) => tool.name), toolCatalog().map(tool => tool.name));
});

test('notifications and malformed input never produce a response', async () => {
  assert.deepEqual(await roundTrip({ jsonrpc: '2.0', method: 'notifications/initialized' }), []);
  assert.deepEqual(await roundTrip('{not json'), []);
  assert.deepEqual(await roundTrip(''), []);
});

test('an unknown method is a transport error', async () => {
  const [response] = await roundTrip({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
  assert.equal(response.error.code, -32601);
});

test('a failing tool is reported as a tool error, not a transport error', async () => {
  const [response] = await roundTrip({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'session_manifest', arguments: { task_id: 99 } },
  });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /没有这个任务/);
  assert.equal(response.error, undefined);
});

test('invalid arguments are rejected before any file is read', async () => {
  const [response] = await roundTrip({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'session_search', arguments: { task_id: 1, query: '' } },
  });
  assert.equal(response.result.isError, true);
});
