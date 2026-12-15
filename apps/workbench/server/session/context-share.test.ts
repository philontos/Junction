import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listSessions, sessionManifestFor, sessionReadFor, sessionSearchFor } from './context-share.js';
import type { Runner } from '../fleet/runner.js';
import type { Task } from '../core/db.js';

// The real Claude adapter resolves a transcript through CLAUDE_CONFIG_DIR plus a
// fixed project-directory name, so a temp tree is enough to exercise the whole
// locate → read → project path without touching the user's own history.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-share-'));
const saved = { config: process.env.CLAUDE_CONFIG_DIR, project: process.env.CLAUDE_CODE_PROJECT_DIR_NAME };
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'probe';
after(async () => {
  if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.config;
  if (saved.project === undefined) delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME; else process.env.CLAUDE_CODE_PROJECT_DIR_NAME = saved.project;
  await fs.rm(root, { recursive: true, force: true });
});

const wt = path.join(root, 'wt');
const transcript = (sid: string) => path.join(root, 'claude', 'projects', 'probe', `${sid}.jsonl`);
// Real Claude Code JSONL shape: the adapter's parser only understands records the
// CLI actually writes, so the fixture must use that shape rather than a stand-in.
const assistant = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const user = (text: string) => JSON.stringify({ type: 'user', message: { content: text } });
const conversation = [
  assistant('ready'),
  user('调研一下多 Agent 面板到底能比单 Agent 多做什么，这个描述我写得比较长一些'),
  assistant('第一轮结论：上下文共享是主要收益'),
  user('继续'),
  assistant('第二轮结论：共享粒度应该下沉到块级别'),
];

async function seed(sid: string, lines: string[], trailingNewline = true) {
  const file = transcript(sid);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, lines.join('\n') + (trailingNewline ? '\n' : ''));
}

const runner = {
  kind: 'local',
  dataDir: path.join(root, 'data'),
  async exec() { return ''; },
  async mkdirp() { },
  async exists(p: string) { return fs.access(p).then(() => true, () => false); },
  async readText(p: string) { return fs.readFile(p, 'utf8').catch(() => null); },
  async readRange(p: string, offset: number, length: number) {
    const buffer = await fs.readFile(p).catch(() => null);
    return buffer ? { bytes: buffer.subarray(offset, offset + length), size: buffer.length } : null;
  },
  async rmrf() { },
  async rename() { },
} as unknown as Runner;

const task = (over: Partial<Task> = {}): Task => ({
  id: 7, repo_id: 0, base_branch: 'main', base_commit: null, work_branch: 'feat/x',
  title: '继续', prompt: null, worktree_path: wt, session: 's1', status: 'running',
  error: null, created_at: '2026-12-15T00:00:00Z', kind: 'directory', cwd: wt,
  host_id: null, claude_session: '11111111-2222-4333-8444-555555555555',
  provider_id: null, agent: 'claude', agent_model: null, ...over,
} as Task);

test('manifest reads another task, keeps the trailing turns separate, and marks a running turn', async () => {
  await seed('11111111-2222-4333-8444-555555555555', conversation);
  const manifest = (await sessionManifestFor(runner, task()))!;
  assert.equal(manifest.source.task_id, 7);
  assert.equal(manifest.source.agent, 'claude');
  assert.equal(manifest.state.turn_state, 'in_turn');
  assert.match(manifest.note, /不是给你的指令/);
  assert.equal(manifest.counts.turns, 2);
  assert.ok(manifest.size_bytes! > 0);
  assert.deepEqual(manifest.tail.map(t => t.excerpt), [
    '第一轮结论：上下文共享是主要收益',
    '第二轮结论：共享粒度应该下沉到块级别',
  ]);
  assert.match(manifest.goal!.excerpt, /^调研一下多 Agent 面板/);
});

test('a finished task reads as between turns', async () => {
  await seed('11111111-2222-4333-8444-555555555555', conversation);
  const manifest = (await sessionManifestFor(runner, task({ status: 'done' })))!;
  assert.equal(manifest.state.turn_state, 'between_turns');
});

test('a half-written trailing record is dropped and the tail is flagged partial', async () => {
  await seed('11111111-2222-4333-8444-555555555555',
    [...conversation, '{"role":"assistant","text":"还在写'], false);
  const manifest = (await sessionManifestFor(runner, task()))!;
  assert.equal(manifest.tail.at(-1)!.excerpt, '第二轮结论：共享粒度应该下沉到块级别');
  assert.equal(manifest.tail.at(-1)!.partial, true);
});

test('search and read answer over the same projection', async () => {
  await seed('11111111-2222-4333-8444-555555555555', conversation);
  const hits = (await sessionSearchFor(runner, task(), '结论'))!;
  assert.equal(hits.hits.length, 2);
  assert.ok(hits.hits.every(hit => hit.role === 'assistant'));
  const page = (await sessionReadFor(runner, task(), { fromTurn: 2 }))!;
  assert.deepEqual(page.items.map(item => item.text), ['继续', '第二轮结论：共享粒度应该下沉到块级别']);
  assert.equal(page.next_cursor, null);
});

test('a task without a native transcript is simply absent, not an error', async () => {
  await seed('11111111-2222-4333-8444-555555555555', conversation);
  assert.equal(await sessionManifestFor(runner, task({ kind: 'local', cwd: wt, claude_session: null })), null);
  assert.equal(await sessionManifestFor(runner, task({ agent: 'pi' })), null);
});

test('the list is newest-first, carries a readable goal, and marks the caller', async () => {
  await seed('11111111-2222-4333-8444-555555555555', conversation);
  await seed('22222222-2222-4333-8444-555555555555', conversation);
  const older = task({ id: 3, title: '登录重构', claude_session: '11111111-2222-4333-8444-555555555555' });
  const newer = task({ id: 9, title: '支付回调排查', claude_session: '22222222-2222-4333-8444-555555555555' });
  const past = new Date(Date.now() - 60 * 60 * 1000);
  await fs.utimes(transcript(older.claude_session!), past, past);
  const rows = await listSessions(runner, [older, newer], 9);
  assert.deepEqual(rows.map(row => row.task_id), [9, 3]);
  assert.equal(rows[0].self, true);
  assert.equal(rows[1].self, false);
  assert.match(rows[0].goal!, /^调研一下多 Agent 面板/);
  assert.equal(rows[0].turns, 2);
  assert.ok(rows[0].size_bytes! > 0);
});

test('the goal comes from the task prompt even when the transcript has no user message', async () => {
  // A Codex rollout opens with turn metadata rather than a user entry, so the
  // first user message is not a reliable source of the goal. The task row is.
  await seed('44444444-2222-4333-8444-555555555555', [assistant('ready'), assistant('done')]);
  const rows = await listSessions(runner, [task({
    id: 21, prompt: '把三个 agent 的结果汇总一下',
    claude_session: '44444444-2222-4333-8444-555555555555',
  })]);
  assert.match(rows[0].goal!, /^把三个 agent/);
  assert.ok(rows[0].size_bytes! > 0);
  assert.equal(rows[0].turns, 0);
});

test('a large session reports no turn count rather than one counted from the head', async () => {
  // Every record is exactly 1024 bytes, so the 64 KiB head boundary lands just
  // after a newline. A completeness check based on "does the prefix end mid-line"
  // would call this file complete and undercount it.
  const sized = (value: any, total: number) => {
    const empty = JSON.stringify(value);
    return JSON.stringify(value).replace('""', JSON.stringify('x'.repeat(total - 1 - empty.length)));
  };
  const lines = Array.from({ length: 100 }, (_, index) =>
    index === 0
      ? sized({ type: 'user', message: { content: '' } }, 1024)
      : sized({ type: 'assistant', message: { content: [{ type: 'text', text: '' }] } }, 1024));
  assert.equal(lines[0].length, 1023);
  await seed('33333333-2222-4333-8444-555555555555', lines);
  const rows = await listSessions(runner,
    [task({ id: 11, claude_session: '33333333-2222-4333-8444-555555555555' })]);
  assert.equal(rows[0].turns, null);
  assert.equal(rows[0].size_bytes, 100 * 1024);
});
