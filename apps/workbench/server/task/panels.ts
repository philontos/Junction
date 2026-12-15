import type Database from 'better-sqlite3';
import type { Panel, Task } from '../core/db.js';

type DB = Database.Database;

/** A panel is a working set, not a fleet: past ten agents nobody can hold it. */
export const MAX_AGENTS_PER_PANEL = 10;

/** How many agents the panel holds. Counts every status: a failed agent still
 *  occupies a slot until it is removed, so the cap cannot be dodged by retrying. */
export function panelAgentCount(db: DB, panelId: number): number {
  return (db.prepare('SELECT COUNT(*) n FROM tasks WHERE panel_id=?').get(panelId) as { n: number }).n;
}

/**
 * The panel a task is read within.
 *
 * A task without a panel gets a panel of its own, identified by its negated id.
 * That is the whole migration story for rows created before panels existed: they
 * stay exactly as private as they were, instead of joining some default panel.
 */
export function panelOf(task: Pick<Task, 'id' | 'panel_id'>): number {
  return task.panel_id ?? -task.id;
}

/** Two panels with one name cannot be told apart — neither in the sidebar nor in
 *  the dock's switcher chip — so a title is unique inside its own workspace: one
 *  repo's panels, or the repo-less set. SQLite's `IS` compares NULL with NULL, so
 *  the repo-less case needs no special path. */
function titleTaken(db: DB, title: string, repoId: number | null, exceptId: number | null): boolean {
  const row = db.prepare('SELECT id FROM panels WHERE title=? AND repo_id IS ? AND id IS NOT ? LIMIT 1')
    .get(title, repoId, exceptId) as { id: number } | undefined;
  return !!row;
}

export function createPanel(db: DB, title: unknown, description?: unknown, repoId?: unknown): Panel {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (!clean) throw new Error('面板需要一个标题。');
  if (clean.length > 200) throw new Error('面板标题过长。');
  const desc = typeof description === 'string' && description.trim() ? description.trim() : null;
  // A panel opened from a repo belongs to it; a bare panel opened from the shell
  // belongs to nothing. There is no third case — an id is either set or absent.
  const repo = repoId == null ? null : Number(repoId);
  if (repo != null && (!Number.isSafeInteger(repo) || !db.prepare('SELECT id FROM repos WHERE id=?').get(repo))) {
    throw new Error('仓库不存在。');
  }
  if (titleTaken(db, clean, repo, null)) throw new Error('已经有同名面板了。');
  const info = db.prepare('INSERT INTO panels (repo_id, title, description) VALUES (?, ?, ?)').run(repo, clean, desc);
  return db.prepare('SELECT * FROM panels WHERE id=?').get(Number(info.lastInsertRowid)) as Panel;
}

/** Newest first: a panel is picked by name, and the one just made is usually next.
 *  `agents` is the live count, so the UI can show 3/10 and stop offering "add".
 *  `repo_id` comes through because the list groups panels under their repo; an
 *  empty panel still needs to be rendered, so it cannot be inferred from agents. */
export function listPanels(db: DB): (Panel & { agents: number })[] {
  return db.prepare(
    'SELECT p.id, p.repo_id, p.title, p.description, p.created_at, COUNT(t.id) AS agents ' +
    'FROM panels p LEFT JOIN tasks t ON t.panel_id = p.id GROUP BY p.id ORDER BY p.id DESC',
  ).all() as (Panel & { agents: number })[];
}

export function panelById(db: DB, id: unknown): Panel | null {
  return Number.isSafeInteger(Number(id)) && Number(id) > 0
    ? (db.prepare('SELECT * FROM panels WHERE id=?').get(Number(id)) as Panel | undefined) ?? null
    : null;
}

/** Rename a panel or change its description. Both are settings, not identity:
 *  the panel's agents and their sessions are untouched. */
export function updatePanel(db: DB, id: unknown, patch: { title?: unknown; description?: unknown }): Panel {
  const panel = panelById(db, id);
  if (!panel) throw new Error('面板不存在。');
  let title = panel.title;
  if (patch.title !== undefined) {
    title = typeof patch.title === 'string' ? patch.title.trim() : '';
    if (!title) throw new Error('面板需要一个标题。');
    if (title.length > 200) throw new Error('面板标题过长。');
    // Renaming is how a duplicate would sneak in after creation.
    if (title !== panel.title && titleTaken(db, title, panel.repo_id ?? null, panel.id)) throw new Error('已经有同名面板了。');
  }
  let description = panel.description;
  if (patch.description !== undefined) {
    description = typeof patch.description === 'string' && patch.description.trim() ? patch.description.trim() : null;
  }
  db.prepare('UPDATE panels SET title=?, description=? WHERE id=?').run(title, description, panel.id);
  return panelById(db, panel.id)!;
}

/** Remove a panel without touching the work in it: its agents become panels of
 *  their own (panel_id = NULL), keeping their worktree, branch and session. The
 *  alternative — deleting agents with the panel — would destroy live work for a
 *  action that reads as "tidy up the sidebar". */
export function deletePanel(db: DB, id: unknown): void {
  const panel = panelById(db, id);
  if (!panel) throw new Error('面板不存在。');
  db.transaction(() => {
    db.prepare('UPDATE tasks SET panel_id=NULL WHERE panel_id=?').run(panel.id);
    db.prepare('DELETE FROM panels WHERE id=?').run(panel.id);
  })();
}

/** A panel's agents work in the panel's own workspace. A repo panel holds repo
 *  tasks, a shell panel holds directory tasks; accepting anything else would put
 *  one panel under two repositories in the sidebar. Returns the reason, or null. */
export function panelWorkspaceError(panel: Pick<Panel, 'repo_id'>, repoId: number | null): string | null {
  const panelRepo = panel.repo_id ?? null;
  // repo_id 0 is how a request names the directory mode, so it means no repo.
  const taskRepo = repoId || null;
  if (panelRepo === taskRepo) return null;
  return panelRepo == null
    ? '这个面板没有仓库，其中的 agent 只能使用目录工作区。'
    : '这个 agent 必须使用面板的仓库工作区。';
}
