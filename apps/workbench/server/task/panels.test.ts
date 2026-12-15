import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initSchema } from '../core/schema.js';
import { createPanel, listPanels, panelById, panelAgentCount, panelOf, updatePanel, deletePanel,
  panelWorkspaceError, MAX_AGENTS_PER_PANEL } from './panels.js';

function fixture() {
  const db = new Database(':memory:');
  initSchema(db, { didMigrate: false, legacyDir: '', dataDir: '' });
  return db;
}

test('an agent without a panel is a panel of its own', () => {
  // Negated, so it can never collide with a real panel id. This is what keeps
  // rows created before panels existed exactly as private as they were.
  assert.equal(panelOf({ id: 42, panel_id: null }), -42);
  assert.equal(panelOf({ id: 42 }), -42);
  assert.equal(panelOf({ id: 42, panel_id: 7 }), 7);
});

test('a panel needs a title, and keeps an optional description', () => {
  const db = fixture();
  const panel = createPanel(db, '  新版本持续优化  ', '  把 context 打通  ');
  assert.equal(panel.title, '新版本持续优化');
  assert.equal(panel.description, '把 context 打通');
  assert.equal(createPanel(db, '只有标题').description, null);
  assert.throws(() => createPanel(db, '   '), /标题/);
  assert.throws(() => createPanel(db, 'x'.repeat(201)), /过长/);
  db.close();
});

test('a panel holds at most ten agents, and counts every status', () => {
  const db = fixture();
  const panel = createPanel(db, '满');
  const insert = db.prepare(
    "INSERT INTO tasks (repo_id, base_branch, work_branch, title, worktree_path, session, panel_id) VALUES (1,'main','b',?,'/w','s',?)");
  for (let index = 0; index < MAX_AGENTS_PER_PANEL; index++) insert.run(`t${index}`, panel.id);
  assert.equal(panelAgentCount(db, panel.id), MAX_AGENTS_PER_PANEL);
  assert.equal(listPanels(db)[0].agents, MAX_AGENTS_PER_PANEL);
  assert.equal(panelAgentCount(db, 999), 0);
  db.close();
});

test('a panel belongs to a repo when it was made under one', () => {
  const db = fixture();
  db.prepare("INSERT INTO repos (name, git_url) VALUES ('junction','git@x:y.git')").run();
  // Made from the shell: no repo. Made under a repo: pinned to it. An unknown
  // repo is a mistake, not a repo-less panel.
  assert.equal(createPanel(db, '裸面板').repo_id, null);
  assert.equal(createPanel(db, '仓库面板', null, 1).repo_id, 1);
  assert.throws(() => createPanel(db, 'x', null, 999), /仓库不存在/);
  db.close();
});

test('panels list newest first and are found by id', () => {
  const db = fixture();
  db.prepare("INSERT INTO repos (name, git_url) VALUES ('junction','git@x:y.git')").run();
  const first = createPanel(db, '一');
  const second = createPanel(db, '二', null, 1);
  assert.deepEqual(listPanels(db).map(panel => panel.id), [second.id, first.id]);
  // A panel with no agents still reports where it belongs: the list groups by repo
  // and an empty panel must render under its repo, not fall out of the grouping.
  assert.deepEqual(listPanels(db).map(panel => [panel.id, panel.repo_id]),
    [[second.id, 1], [first.id, null]]);
  assert.equal(panelById(db, first.id)!.title, '一');
  assert.equal(panelById(db, 999), null);
  assert.equal(panelById(db, 'x'), null);
  db.close();
});

test('a panel can be renamed and have its description changed', () => {
  const db = fixture();
  const panel = createPanel(db, '旧标题', '旧描述');
  assert.equal(updatePanel(db, panel.id, { title: '  新标题  ' }).title, '新标题');
  // The description is a setting, so blank means "no description", not "keep it".
  assert.equal(updatePanel(db, panel.id, { description: '   ' }).description, null);
  assert.equal(updatePanel(db, panel.id, {}).title, '新标题');
  assert.throws(() => updatePanel(db, panel.id, { title: '' }), /标题/);
  assert.throws(() => updatePanel(db, 999, { title: 'x' }), /面板不存在/);
  db.close();
});

test('a panel title is unique within its own workspace', () => {
  const db = fixture();
  db.prepare("INSERT INTO repos (name, git_url) VALUES ('junction','git@x:y.git')").run();
  db.prepare("INSERT INTO repos (name, git_url) VALUES ('other','git@x:z.git')").run();
  // Two panels with one name cannot be told apart in the sidebar or the dock
  // chip, so the same workspace refuses the second one.
  const first = createPanel(db, '修复登录', null, 1);
  assert.throws(() => createPanel(db, '修复登录', null, 1), /同名面板/);
  // Another repo is another workspace: same name, no clash.
  assert.equal(createPanel(db, '修复登录', null, 2).repo_id, 2);
  // Repo-less panels are a workspace of their own.
  assert.equal(createPanel(db, '修复登录').repo_id, null);
  assert.throws(() => createPanel(db, '修复登录'), /同名面板/);
  // Renaming into an existing name is refused too, but keeping its own is fine.
  assert.throws(() => updatePanel(db, createPanel(db, '另一个', null, 1).id, { title: '修复登录' }), /同名面板/);
  assert.equal(updatePanel(db, first.id, { title: '修复登录', description: '同上' }).title, '修复登录');
  db.close();
});

test('deleting a panel lets its agents go free instead of destroying them', () => {
  const db = fixture();
  const panel = createPanel(db, '要删的');
  const insert = db.prepare(
    "INSERT INTO tasks (repo_id, base_branch, work_branch, title, worktree_path, session, panel_id, status) VALUES (1,'main','b',?,'/w','s',?,'running')");
  insert.run('agent-a', panel.id);
  insert.run('agent-b', panel.id);
  // Keeping the panel out of reach after its last agent moves is the point: the
  // work in it (worktree, branch, session) is untouched, only the grouping is.
  deletePanel(db, panel.id);
  assert.equal(panelById(db, panel.id), null);
  const rows = db.prepare("SELECT id, title, panel_id, status FROM tasks ORDER BY id").all() as any[];
  assert.deepEqual(rows.map(row => [row.title, row.panel_id, row.status]),
    [['agent-a', null, 'running'], ['agent-b', null, 'running']]);
  // Freed agents are each a panel of their own again — never folded together.
  assert.deepEqual(rows.map(row => panelOf(row)), [-rows[0].id, -rows[1].id]);
  assert.throws(() => deletePanel(db, 999), /面板不存在/);
  db.close();
});

test('an agent may only join a panel of its own workspace', () => {
  // A panel is one place in the sidebar. A repo agent created in a shell panel
  // (or the other way round) would make that panel appear under two places.
  const repoPanel = { repo_id: 7 }, shellPanel = { repo_id: null };
  assert.equal(panelWorkspaceError(repoPanel, 7), null);
  assert.equal(panelWorkspaceError(shellPanel, null), null);
  // A request names the directory mode as repo_id 0, which is "no repo" — a
  // repo-less panel takes that agent, a repo panel does not.
  assert.equal(panelWorkspaceError(shellPanel, 0), null);
  assert.equal(panelWorkspaceError(repoPanel, 0), '这个 agent 必须使用面板的仓库工作区。');
  assert.equal(panelWorkspaceError(repoPanel, null), '这个 agent 必须使用面板的仓库工作区。');
  assert.equal(panelWorkspaceError(repoPanel, 8), '这个 agent 必须使用面板的仓库工作区。');
  assert.equal(panelWorkspaceError(shellPanel, 7), '这个面板没有仓库，其中的 agent 只能使用目录工作区。');
});
