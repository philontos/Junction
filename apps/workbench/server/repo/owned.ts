import {withWorkspaceLock} from '../task/workspace-lock.js';
import type Database from "better-sqlite3";
import type { Task } from "../core/db.js";
import type { Runner } from "../fleet/runner.js";
import { getOwnedRepo, localHostId } from "../core/ownership.js";
import { findRepoByGitUrl } from "./catalog.js";
import { fetchMirror, initMirror, listBranches, mirrorPath, removeWorktree, selectRemoteBranch } from "./git.js";
import { listTaskReferences, removeTaskReferenceRows } from "../task/references.js";

type DB = Database.Database;
export const REPO_REGISTRATION_TIMEOUT_MS = 30_000;

export interface OwnedRepoInput {
  name?: string | null;
  git_url?: string | null;
  token?: string | null;
  default_branch?: string | null;
}

export type OwnedRepoResult =
  | { ok: true; id: number; existing: boolean; retrying: boolean; status: "ready" }
  | { ok: false; error: "fieldsRequired" | "notFound" | "notReady" | "hasLiveTasks" | "operationFailed" | "cancelled" | "timedOut"; message?: string; liveCount?: number };

export type OwnedRepoFailure = Extract<OwnedRepoResult, { ok: false }>;

export interface OwnedRepoEnv {
  db: DB;
  runner: Runner;
  syncRepos(): void;
  removeTaskManifest(id: number): void;
  killSession(session: string): Promise<void>;
  syncTaskManifest?(id: number): void;
  removeReferenceRoots?(taskId: number, taskWorktree: string): Promise<void>;
}

export type RepoRegistrationEnv = Pick<OwnedRepoEnv, "db" | "runner" | "syncRepos">;

function messageOf(error: unknown): string {
  return String((error as any)?.message || error);
}

function requireOwnerRunner(env: Pick<OwnedRepoEnv, "runner">): OwnedRepoFailure | null {
  return env.runner.kind === "local"
    ? null
    : { ok: false, error: "operationFailed", message: "Repository operations must run on the owning node" };
}

/** Register and validate a repository entirely on the owning node. */
export async function registerOwnedRepo(env: RepoRegistrationEnv, input: OwnedRepoInput, callerSignal?: AbortSignal): Promise<OwnedRepoResult> {
  const runnerFailure = requireOwnerRunner(env);
  if (runnerFailure) return runnerFailure;
  const name = String(input.name || "").trim();
  const gitUrl = String(input.git_url || "").trim();
  const requestedBranch = String(input.default_branch || "").trim();
  if (!name || !gitUrl) return { ok: false, error: "fieldsRequired" };
  if (callerSignal?.aborted) return { ok: false, error: "cancelled" };
  const hostId = localHostId(env.db);
  if (hostId == null) return { ok: false, error: "operationFailed", message: "local node is not initialized" };
  const existing = findRepoByGitUrl(env.db, hostId, gitUrl);
  if (existing?.status === "cloning") return { ok: false, error: "notReady", message: "cloning" };
  if (existing?.status === "ready") {
    return { ok: true, id: existing.id, existing: true, retrying: false, status: "ready" };
  }

  let id: number;
  let dest: string;
  if (existing) {
    id = existing.id;
    dest = existing.mirror_path || mirrorPath(env.runner.dataDir, id, name);
    env.db.prepare(
      "UPDATE repos SET name=?,git_url=?,token=?,default_branch=?,mirror_path=?,status='cloning',error=NULL WHERE id=?",
    ).run(name, gitUrl, input.token || null, requestedBranch, dest, id);
  } else {
    const info = env.db.prepare(
      "INSERT INTO repos (host_id,name,git_url,token,default_branch,status) VALUES (?,?,?,?,?,?)",
    ).run(hostId, name, gitUrl, input.token || null, requestedBranch, "cloning");
    id = Number(info.lastInsertRowid);
    dest = mirrorPath(env.runner.dataDir, id, name);
    env.db.prepare("UPDATE repos SET mirror_path=? WHERE id=?").run(dest, id);
  }
  env.syncRepos();

  const deadline = AbortSignal.timeout(REPO_REGISTRATION_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  try {
    const remote = await initMirror(env.runner, gitUrl, input.token || null, dest, signal);
    signal.throwIfAborted();
    const defaultBranch = selectRemoteBranch(remote, requestedBranch);
    env.db.prepare("UPDATE repos SET default_branch=?,status='ready',error=NULL WHERE id=?").run(defaultBranch, id);
    env.syncRepos();
    return { ok: true, id, existing: !!existing, retrying: !!existing, status: "ready" };
  } catch (error) {
    if (signal.aborted) {
      // No usable repository was created. Roll back only this registration,
      // preserving an existing failed entry (and its ID) when this was a retry.
      if (existing) {
        env.db.prepare("UPDATE repos SET name=?,git_url=?,token=?,default_branch=?,mirror_path=?,status=?,error=? WHERE id=?")
          .run(existing.name, existing.git_url, existing.token, existing.default_branch,
            existing.mirror_path, existing.status, existing.error, id);
      } else {
        await env.runner.rmrf(dest).catch(() => {});
        env.db.prepare("DELETE FROM repos WHERE id=? AND status='cloning'").run(id);
      }
      env.syncRepos();
      return { ok: false, error: signal.reason?.name === "TimeoutError" ? "timedOut" : "cancelled" };
    }
    const message = messageOf(error);
    env.db.prepare("UPDATE repos SET status='error',error=? WHERE id=?").run(message, id);
    env.syncRepos();
    return { ok: false, error: "operationFailed", message };
  }
}

export async function fetchOwnedRepo(env: OwnedRepoEnv, id: number): Promise<OwnedRepoResult> {
  const runnerFailure = requireOwnerRunner(env);
  if (runnerFailure) return runnerFailure;
  const repo = getOwnedRepo(env.db, id);
  if (!repo?.mirror_path) return { ok: false, error: "notFound" };
  try {
    await fetchMirror(env.runner, repo.mirror_path, repo.git_url, repo.token);
    return { ok: true, id: repo.id, existing: true, retrying: false, status: "ready" };
  } catch (error) {
    return { ok: false, error: "operationFailed", message: messageOf(error) };
  }
}

export async function branchesForOwnedRepo(env: OwnedRepoEnv, id: number, signal?: AbortSignal): Promise<{ ok: true; branches: string[] } | OwnedRepoFailure> {
  const runnerFailure = requireOwnerRunner(env);
  if (runnerFailure) return runnerFailure;
  const repo = getOwnedRepo(env.db, id);
  if (!repo?.mirror_path) return { ok: false, error: "notFound" };
  if (repo.status !== "ready") return { ok: false, error: "notReady", message: repo.status };
  try {
    return { ok: true, branches: await listBranches(env.runner, repo.mirror_path, signal) };
  } catch (error) {
    if (signal?.aborted) return { ok: false, error: signal.reason?.name === "TimeoutError" ? "timedOut" : "cancelled" };
    if ((error as Error)?.name === "TimeoutError") return { ok: false, error: "timedOut" };
    return { ok: false, error: "operationFailed", message: messageOf(error) };
  }
}

export async function deleteOwnedRepo(env: OwnedRepoEnv, id: number, force = false): Promise<OwnedRepoResult> {
  const ids=(env.db.prepare('SELECT id FROM tasks WHERE repo_id=? ORDER BY id').all(id) as {id:number}[]).map(t=>t.id);
  const lock=(index:number):Promise<OwnedRepoResult>=>index===ids.length?deleteRegisteredRepo(env,id,force):withWorkspaceLock(ids[index],()=>lock(index+1));
  return lock(0);
}
async function deleteRegisteredRepo(env: OwnedRepoEnv, id: number, force = false): Promise<OwnedRepoResult> {
  const runnerFailure = requireOwnerRunner(env);
  if (runnerFailure) return runnerFailure;
  const repo = getOwnedRepo(env.db, id);
  if (!repo) return { ok: false, error: "notFound" };
  const tasks = env.db.prepare("SELECT * FROM tasks WHERE repo_id=?").all(repo.id) as Task[];
  const referencedTasks = env.db.prepare(
    "SELECT DISTINCT t.* FROM tasks t JOIN task_references tr ON tr.task_id=t.id WHERE tr.repo_id=?",
  ).all(repo.id) as Task[];
  for(const table of ['collaboration_workspace_members','collaboration_write_grants'])if(env.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
    const writers=env.db.prepare(`SELECT t.id FROM ${table} m JOIN tasks t ON t.id=m.task JOIN tasks p ON p.id=m.primary_task WHERE p.repo_id=? AND t.status!='cleaned'`).all(id);
    if(writers.length)return {ok:false,error:'operationFailed',message:'此仓库的工作区仍有已登记实例，请先停止并清理这些实例。'};
  }
  const liveIds = new Set([
    ...tasks.filter((task) => task.status !== "cleaned").map((task) => task.id),
    ...referencedTasks.filter((task) => task.status !== "cleaned").map((task) => task.id),
  ]);
  if (liveIds.size && !force) return { ok: false, error: "hasLiveTasks", liveCount: liveIds.size };

  try {
    const primaryTaskIds = new Set(tasks.map((task) => task.id));
    // Tasks rooted in another repository survive this deletion; detach only the
    // reference that points at the repository being removed.
    for (const task of referencedTasks.filter((candidate) => !primaryTaskIds.has(candidate.id))) {
      const references = listTaskReferences(env.db, task.id).filter((reference) => reference.repo_id === repo.id);
      for (const reference of references) {
        if (repo.mirror_path && reference.worktree_path) {
          await removeWorktree(env.runner, repo.mirror_path, reference.worktree_path);
        }
        env.db.prepare("DELETE FROM task_references WHERE task_id=? AND alias=?").run(task.id, reference.alias);
      }
      const remaining = env.db.prepare("SELECT 1 FROM task_references WHERE task_id=? LIMIT 1").get(task.id);
      if (!remaining) await env.removeReferenceRoots?.(task.id, task.worktree_path);
      env.syncTaskManifest?.(task.id);
    }
    for (const task of tasks) {
      if (task.session) await env.killSession(task.session).catch(() => {});
      for (const reference of listTaskReferences(env.db, task.id)) {
        const referenceRepo = getOwnedRepo(env.db, reference.repo_id);
        if (referenceRepo?.mirror_path && reference.worktree_path) {
          await removeWorktree(env.runner, referenceRepo.mirror_path, reference.worktree_path);
        }
      }
      await env.removeReferenceRoots?.(task.id, task.worktree_path);
      removeTaskReferenceRows(env.db, task.id);
      if (task.worktree_path && repo.mirror_path && (await env.runner.exists(task.worktree_path).catch(() => false))) {
        await removeWorktree(env.runner, repo.mirror_path, task.worktree_path, task.work_branch);
      }
      env.removeTaskManifest(task.id);
    }
    env.db.prepare("DELETE FROM tasks WHERE repo_id=?").run(repo.id);
    env.db.prepare("DELETE FROM task_references WHERE repo_id=?").run(repo.id);
    if (repo.mirror_path) await env.runner.rmrf(repo.mirror_path).catch(() => {});
    env.db.prepare("DELETE FROM repos WHERE id=?").run(repo.id);
    env.syncRepos();
    return { ok: true, id: repo.id, existing: true, retrying: false, status: "ready" };
  } catch (error) {
    return { ok: false, error: "operationFailed", message: messageOf(error) };
  }
}
