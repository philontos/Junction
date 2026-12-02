import path from "node:path";
import type { Task } from "../core/db.js";
import type { Runner } from "../fleet/runner.js";
import { readSessionRuntimes } from "../session/runtime.js";
import type { TaskLive } from "./cli.js";
import { taskControlDir, taskCwd } from "./workspace.js";
import { readCodexBinding } from "@junction/agent-adapters/codex-binding";

/** The owning node supplies the same observations to HTTP and remote tdsp clients. */
export async function taskLiveness(runner: Runner, tasks: Task[]): Promise<Map<number, TaskLive>> {
  const sessions = await readSessionRuntimes(runner);
  return new Map(await Promise.all(tasks.map(async task => {
    const runtime = task.status === "cleaned" ? { state: "missing" as const } : sessions.get(task.session);
    const alive = runtime.state === "running";
    const [hasWorktree, hasDirectory, waiting, binding] = await Promise.all([
      task.worktree_path ? runner.exists(task.worktree_path).catch(() => false) : false,
      task.kind === "directory" && task.cwd ? runner.exists(task.cwd).catch(() => false) : false,
      alive ? runner.exists(path.join(taskControlDir(runner.dataDir, task), ".claude/waiting")).catch(() => false) : false,
      alive && runner.kind === "local" && task.agent === "codex" && task.kind !== "local"
        ? readCodexBinding(runner.dataDir, task.session, taskCwd(task)) : null,
    ]);
    return [task.id, { runtime, alive, hasWorktree, hasDirectory, waiting: waiting && (hasWorktree || hasDirectory),
      ...(binding ? { interaction: "junction-agent/1" as const } : {}) }] as const;
  })));
}
