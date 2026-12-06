import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {Task,Repo} from '../core/db.js';
import {getOwnedTask} from '../core/ownership.js';
import type {Runner} from '../fleet/runner.js';
import {taskControlDir,taskCwd} from '../task/workspace.js';
import {locateNativeJsonl} from '../session/transcript.js';
import {canShareAgent} from '../session/agent.js';
import {JunctionError} from './client.js';
import {publicRepoUrl} from './handoff.js';
import {captureReferences} from './references.js';
export interface SourceEnv {db:Database.Database;runner:Runner;dataDir:string;ns:string;locate?:typeof locateNativeJsonl}
export async function captureTaskSource(env: SourceEnv, id: unknown) {
  const git = (cwd: string, args: string[]) => env.runner.exec("git", args, { cwd, timeoutMs: 30_000, env: { GIT_TERMINAL_PROMPT: "0" } });
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new JunctionError(400, "任务 ID 无效。");
  const task = getOwnedTask(env.db, Number(id)) as Task | undefined;
  if (!task || task.kind === "local") throw new JunctionError(404, "找不到本机 Agent 任务。");
  if (!canShareAgent(task.agent)) throw new JunctionError(409, "该 Agent 尚未安装 Context 共享适配器。");
  const repo = env.db.prepare("SELECT * FROM repos WHERE id=?").get(task.repo_id) as Repo | undefined;
  const cwd = taskCwd(task);
  const file = await (env.locate || locateNativeJsonl)(env.runner, task);
  if (!file) throw new JunctionError(409, "尚未找到该任务的 JSONL；请先启动 Agent 并进行一次对话。");
  let stat;
  try { stat = await fs.stat(file); } catch { throw new JunctionError(409, "会话 JSONL 尚不存在。"); }
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || !stat.size) throw new JunctionError(413, "JSONL 必须是 1 字节至 32 MiB 的文件。");
  const checks = await Promise.allSettled([
    git(cwd, ["rev-parse", "HEAD"]),
    git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(cwd, ["status", "--porcelain"]),
  ]);
  const values = checks.map(r => r.status === "fulfilled" ? r.value.trim() : null);
  const [commit, branch, dirty] = values;
  const remoteUrl = repo?.git_url || (commit ? await git(cwd, ["remote", "get-url", "origin"]).then(value => value.trim()).catch(() => null) : null);
  const notes: { code: string; detail: string }[] = [];
  for (const [i, field] of ["commit", "branch", "dirty"].entries()) {
    if (values[i] === null) notes.push({ code: `${field}_unavailable`, detail: `无法读取当前 ${field}，已标记缺失。` });
  }
  if (dirty) notes.push({ code: "uncommitted_code_not_included", detail: "已记录未提交状态；代码改动不随 Context 上传。" });
  let derivedFrom;
  try { const recorded = await fs.readFile(path.join(taskControlDir(env.dataDir, task), ".tdsp/context/manifest.json"), "utf8")
      .catch(() => fs.readFile(path.join(env.dataDir, "tasks", String(task.id), "context.json"), "utf8"));
    const m = JSON.parse(recorded);
    derivedFrom = { context_id: m.context_id, revision_id: m.revision_id }; } catch { /* ordinary task */ }
  const capture = {
    source: { node_id: env.ns, task_id: task.id }, cwd, workspace_kind: task.kind,
    ...(task.kind === "directory" ? { cwd_mode: task.cwd_mode || "existing" } : {}),
    repo_url: remoteUrl ? publicRepoUrl(remoteUrl) : null, repo_name: repo?.name ?? (remoteUrl ? path.basename(cwd) : null),
    branch, commit, dirty: dirty === null ? null : !!dirty,
    ...(derivedFrom ? { derived_from: derivedFrom } : {}),
  };
  const references = captureReferences(env.db, task.id);
  const workspace = remoteUrl && commit && branch && dirty !== null ? capture : null;
  return { task, file, bytes: stat.size, workspace, capture, notes, references };
}

export async function sourceBytes(file: string, size: number) {
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = await handle.read(buffer, offset, size - offset, offset);
      if (!read.bytesRead) throw new JunctionError(409, "会话文件在读取时发生变化，请重试。");
      offset += read.bytesRead;
    }
    return buffer;
  } finally { await handle.close(); }
}
