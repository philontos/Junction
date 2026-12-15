import test from "node:test";
import assert from "node:assert/strict";
import { panelRows, unclaimedPanels, panelCounts, mentionOptions } from "./panel-groups.js";

const task = (id, panel_id = null) => ({ id, panel_id, title: `t${id}` });

test('agents of one panel share the row where the first of them sits', () => {
  const rows = panelRows([task(1), task(2, 7), task(3), task(4, 7), task(5, 8)]);
  assert.deepEqual(rows.map(row => row.panelId ?? row.task.id), [1, 7, 3, 8]);
  assert.deepEqual(rows[1].tasks.map(t => t.id), [2, 4]);
  // A remembered custom order is expressed by list position, so the panel keeps
  // the slot of its first agent rather than jumping to the top.
  assert.deepEqual(panelRows([task(9, 7), task(1), task(4, 7)]).map(row => row.panelId ?? row.task.id), [7, 1]);
});

test('an agent with no panel is its own row and never joins someone else', () => {
  // Rows created before panels existed must stay exactly as private as they were.
  const rows = panelRows([task(1), task(2), task(3, 5)]);
  assert.deepEqual(rows.map(row => row.panelId ?? `self:${row.task.id}`), ["self:1", "self:2", 5]);
  assert.equal(rows.filter(row => row.panelId == null).length, 2);
});

test('empty rows for nothing: no tasks, no rows', () => {
  assert.deepEqual(panelRows([]), []);
});

test('panels no live agent claimed still render, and only for their own repo', () => {
  const panels = [
    { id: 7, repo_id: 3, title: 'claimed', agents: 2 },
    { id: 8, repo_id: 3, title: 'empty', agents: 0 },
    { id: 9, repo_id: null, title: 'bare', agents: 0 },
    { id: 10, repo_id: 4, title: 'other repo', agents: 0 },
  ];
  const rows = panelRows([task(1, 7)]);
  // 7 is claimed by a live agent; 8 belongs to the same repo and is empty; 9 is a
  // repo-less panel and 10 belongs to another repo, so neither shows up here.
  assert.deepEqual(unclaimedPanels(panels, rows, 3).map(panel => panel.id), [8]);
  assert.deepEqual(unclaimedPanels(panels, rows, null).map(panel => panel.id), [9]);
  assert.deepEqual(unclaimedPanels(panels, [], 3).map(panel => panel.id), [7, 8]);
});

test('the cap counts archived agents too, so the add button cannot dodge it', () => {
  // Two live cards out of four agents: still four toward the ten, because the cap
  // is a property of the panel rather than of what the list happens to show.
  const panel = { agents: 4 };
  assert.deepEqual(panelCounts(panel, [task(1, 7), task(2, 7)], 10), { total: 4, cap: 10, full: false, archived: false });
  assert.deepEqual(panelCounts({ agents: 10 }, [], 10).full, true);
  // A panel at capacity stays at capacity even when every agent is archived.
  assert.deepEqual(panelCounts({ agents: 10 }, [], 10), { total: 10, cap: 10, full: true, archived: true });
});

test('a card list is a floor when the panel record is missing or stale', () => {
  // The panel may not be in the cache yet (a task names an id the list has not
  // seen); the live cards must still render a sane count rather than zero.
  assert.deepEqual(panelCounts(undefined, [task(1, 7), task(2, 7)], 10), { total: 2, cap: 10, full: false, archived: false });
  assert.deepEqual(panelCounts({ agents: 1 }, [task(1, 7), task(2, 7)], 10).total, 2);
});

test('an archived-out panel reads as archived, not as a fresh empty one', () => {
  assert.deepEqual(panelCounts({ agents: 0 }, [], 10), { total: 0, cap: 10, full: false, archived: false });
  assert.deepEqual(panelCounts({ agents: 3 }, [], 10), { total: 3, cap: 10, full: false, archived: true });
  // Repo-less panels carry no agents count at all from older servers.
  assert.deepEqual(panelCounts({}, [], 10), { total: 0, cap: 10, full: false, archived: false });
});

const member = (id, title, agent = "claude", status = "running") => ({ id, title, agent, status });

test('the @ menu offers the panel\'s other agents and never yourself', () => {
  const members = [member(3, "SubAgent"), member(2, "主Agent", "codex"), member(1, "Local task #1")];
  assert.deepEqual(mentionOptions(members, 3, "").map(m => m.id), [2, 1]);
  // The list keeps the panel's own order, so it reads like the dock's agent menu.
  assert.deepEqual(mentionOptions([member(1, "a"), member(2, "b")], 2, "").map(m => m.id), [1]);
});

test('an archived agent is skipped: there would be nothing to read', () => {
  const members = [member(2, "主Agent", "codex", "cleaned"), member(3, "SubAgent")];
  assert.deepEqual(mentionOptions(members, 1, "").map(m => m.id), [3]);
  assert.deepEqual(mentionOptions([], 1, ""), []);
  assert.deepEqual(mentionOptions(undefined, 1, ""), []);
});

test('what is typed after the @ narrows the menu by title, agent or id', () => {
  const members = [member(3, "SubAgent"), member(2, "主Agent", "codex")];
  assert.deepEqual(mentionOptions(members, 1, "sub").map(m => m.id), [3]);
  assert.deepEqual(mentionOptions(members, 1, "CODEX").map(m => m.id), [2]);
  assert.deepEqual(mentionOptions(members, 1, "#3").map(m => m.id), [3]);
  assert.deepEqual(mentionOptions(members, 1, "nobody"), []);
  // An empty query after a bare "@" lists everyone, not nobody.
  assert.deepEqual(mentionOptions(members, 1, "").map(m => m.id), [3, 2]);
});
