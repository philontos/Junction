// How the left list lays agents out by panel.
//
// A panel is a working set: its agents are alternatives, not separate pieces of
// work. So they share one row, emitted where the FIRST of them sits — that keeps
// a remembered custom order meaning what the user dragged. A task with no
// panel_id was created before panels existed; it is a panel of itself and stays
// its own row, never folded into somebody else's set.
//
// Pure (no DOM) so the ordering rules can be tested on their own.
export function panelRows(tasks) {
  const rows = [], byPanel = new Map();
  for (const task of tasks) {
    if (task.panel_id == null) { rows.push({ task }); continue; }
    const row = byPanel.get(task.panel_id);
    if (row) { row.tasks.push(task); continue; }
    const made = { panelId: task.panel_id, tasks: [task] };
    byPanel.set(task.panel_id, made);
    rows.push(made);
  }
  return rows;
}

// Panels of one repo that no task row claimed — an empty panel, or one whose
// agents are all archived. They are still places to add an agent to, so the list
// renders them after the agents instead of dropping them.
export function unclaimedPanels(panels, rows, repoId) {
  const claimed = new Set(rows.filter(row => row.panelId != null).map(row => row.panelId));
  return panels.filter(panel => panel.repo_id === repoId && !claimed.has(panel.id));
}

// How full a panel is, for the "n/10" label and the add button.
//
// The server counts every agent the panel holds, archived ones included — the cap
// is a property of the panel, not of what the list happens to show. So the card
// count is only a floor: the number to trust is `panel.agents`. That is also how
// a panel whose agents are all archived reads as full-of-history rather than
// empty, which is the difference between "nothing here yet" and "everything was
// archived".
export function panelCounts(panel, members, cap) {
  const total = Math.max(Number(panel?.agents) || 0, members.length);
  return { total, cap, full: total >= cap, archived: total > 0 && members.length === 0 };
}

// What the composer's "@" menu offers: the other agents in this panel, filtered
// by the word typed after the @.
//
// Scope is one panel on one device, the same scope the rest of the panel feature
// promises. So the list is deliberately narrow — a sibling you can actually
// point at, not a directory of everybody. The agent you are typing into is left
// out (referring to yourself is not a reference), and an archived one is skipped
// because the reader would find nothing to read. Order is the panel's own, so
// the menu reads the same as the dock's agent menu.
export function mentionOptions(members, selfId, query) {
  const needle = String(query ?? "").toLowerCase();
  const self = Number(selfId);
  return (members || [])
    .filter(member => member && member.id !== self && member.status !== "cleaned")
    .filter(member => !needle || `#${member.id} ${member.title ?? ""} ${member.agent ?? ""}`.toLowerCase().includes(needle));
}
