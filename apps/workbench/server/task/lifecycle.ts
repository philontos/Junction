// Node-local task lifecycle operations. A bootstrapped node is the sole owner of
// its task rows, tmux sessions, worktrees and manifests, so remote controllers
// drive these functions through one-shot `tdsp` verbs instead of mutating their
// own databases.
import type Database from "better-sqlite3";
import type { Task } from "../core/db.js";
import { getOwnedRepo, getOwnedTask } from "../core/ownership.js";
import { listTaskReferences, removeTaskReferenceRows } from "./references.js";
import {withWorkspaceLock} from "./workspace-lock.js";
import { taskCwd } from "./workspace.js";

type DB = Database.Database;

export type LifecycleResult =
  | { ok: true; alreadyAlive?: boolean }
  | {
      ok: false;
      error:
        | "notFound"
        | "notResumable"
        | "worktreeGone"
        | "worktreeExists"
        | "resumeFailed"
        | "cleanupFailed"
        | "deleteFailed";
      message?: string;
    };

interface ManifestEnv {
  db: DB;
  writeManifest(id: number): void | Promise<void>;
}

export interface ResumeTaskEnv extends ManifestEnv {
  exists(path: string): Promise<boolean>;
  hasSession(session: string): Promise<boolean>;
  startSession(task: Task): Promise<void>;
}

export interface CleanupTaskEnv extends ManifestEnv {
  killSession(session: string): Promise<void>;
  removeWorktree(mirror: string, worktree: string, workBranch?: string): Promise<void>;
  removeReferenceRoots?(taskId: number, taskWorktree: string): Promise<void>;
}

export interface DeleteTaskEnv {
  db: DB;
  exists(path: string): Promise<boolean>;
  removeManifest(id: number): void | Promise<void>;
}

function messageOf(error: unknown): string {
  return String((error as any)?.message || error);
}

/** Relaunch the task's original agent in its retained worktree. */
export async function resumeTask(env: ResumeTaskEnv, id: number): Promise<LifecycleResult> {
  const task = getOwnedTask(env.db, id);
  if (!task) return { ok: false, error: "notFound" };
  if (task.status === "creating" || task.kind === "local" || !task.session || !taskCwd(task)) return { ok: false, error: "notResumable" };

  let hasWorktree = false;
  try {
    hasWorktree = await env.exists(taskCwd(task));
  } catch {
    // A failed filesystem probe cannot safely be treated as a resumable task.
  }
  if (!hasWorktree) return { ok: false, error: "worktreeGone" };
  for (const reference of listTaskReferences(env.db, id)) {
    if (!reference.worktree_path || !(await env.exists(reference.worktree_path).catch(() => false))) {
      return { ok: false, error: "worktreeGone" };
    }
  }

  try {
    const alreadyAlive = await env.hasSession(task.session);
    if (!alreadyAlive) await env.startSession(task);
    env.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(id);
    await env.writeManifest(id);
    return { ok: true, alreadyAlive };
  } catch (error) {
    return { ok: false, error: "resumeFailed", message: messageOf(error) };
  }
}

/** End any remaining session and remove the retained repo worktree. */
export function cleanupTask(env: CleanupTaskEnv, id: number): Promise<LifecycleResult> {
  return withWorkspaceLock(id,()=>cleanupRegisteredTask(env,id));
}
async function cleanupRegisteredTask(env: CleanupTaskEnv, id: number): Promise<LifecycleResult> {
  const task = getOwnedTask(env.db, id);
  if (!task) return { ok: false, error: "notFound" };
  const repo = getOwnedRepo(env.db, task.repo_id);

  try {
    for(const table of ['collaboration_workspace_members','collaboration_write_grants'])if(env.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      const members=env.db.prepare(`SELECT t.id FROM ${table} m JOIN tasks t ON t.id=m.task WHERE m.primary_task=? AND t.status!='cleaned'`).all(id);
      if(members.length)throw new Error('此工作区仍有已登记实例，请先停止并清理这些实例，再清理主工作区。');
    }
    await env.killSession(task.session);
    for (const reference of listTaskReferences(env.db, id)) {
      const referenceRepo = getOwnedRepo(env.db, reference.repo_id);
      if (referenceRepo?.mirror_path && reference.worktree_path) {
        await env.removeWorktree(referenceRepo.mirror_path, reference.worktree_path);
      }
    }
    await env.removeReferenceRoots?.(id, task.worktree_path);
    if (repo?.mirror_path && task.worktree_path) {
      await env.removeWorktree(repo.mirror_path, task.worktree_path, task.work_branch);
    }
    removeTaskReferenceRows(env.db, id);
    env.db.prepare("UPDATE tasks SET status='cleaned' WHERE id=?").run(id);
    await env.writeManifest(id);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: "cleanupFailed", message: messageOf(error) };
  }
}

/** Delete only the durable record; retained worktrees must be cleaned first. */
export async function deleteTaskRecord(env: DeleteTaskEnv, id: number): Promise<LifecycleResult> {
  const task = getOwnedTask(env.db, id);
  if (!task) {
    // Idempotently remove a manifest only when the row is truly absent. If the
    // id belongs to a historical remote row, treating it as absent would let a
    // local command erase that row's controller-era manifest.
    if (env.db.prepare("SELECT id FROM tasks WHERE id=?").get(id)) {
      return { ok: false, error: "notFound" };
    }
    await env.removeManifest(id);
    return { ok: true };
  }

  try {
    if (task.kind === "directory" && task.status !== "cleaned") {
      return { ok: false, error: "deleteFailed", message: "请先停止任务，再删除记录。" };
    }
    if (task.worktree_path && (await env.exists(task.worktree_path))) {
      return { ok: false, error: "worktreeExists" };
    }
    for (const reference of listTaskReferences(env.db, id)) {
      if (reference.worktree_path && (await env.exists(reference.worktree_path))) {
        return { ok: false, error: "worktreeExists" };
      }
    }
    removeTaskReferenceRows(env.db, id);
    env.db.prepare("DELETE FROM tasks WHERE id=?").run(id);
    await env.removeManifest(id);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: "deleteFailed", message: messageOf(error) };
  }
}
