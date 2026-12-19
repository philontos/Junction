// A browser presentation preference, scoped to account/device/host/panel.
// Task identity, membership and execution remain authoritative on the node.
export function createAgentTabOrder(storage) {
  const cache = new Map();
  const key = scope => `junction.agent-tabs.v1:${scope}`;
  function read(scope) {
    if (!cache.has(scope)) {
      let ids = [];
      try { const value = JSON.parse(storage?.getItem(key(scope)) || '[]'); if (Array.isArray(value)) ids = [...new Set(value.filter(Number.isSafeInteger))].slice(0, 100); } catch {}
      cache.set(scope, ids);
    }
    return cache.get(scope);
  }
  return {
    order(scope, tasks) {
      const rank = new Map(read(scope).map((id, i) => [id, i]));
      return [...tasks].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    },
    save(scope, ids) {
      const order = [...new Set(ids.filter(Number.isSafeInteger))].slice(0, 100);
      cache.set(scope, order);
      try { storage?.setItem(key(scope), JSON.stringify(order)); } catch { /* Still usable when storage is unavailable. */ }
    },
  };
}

export const agentTabScope = (identity, host, task) => JSON.stringify([
  identity.user || '', identity.device || '', host ?? 'local',
  task.panel_id == null ? ['repo', task.repo_id ?? 'directory'] : ['panel', task.panel_id],
]);

// macOS Control-K is a text-editing command, so only Command-K opens the picker
// there. Exact modifiers avoid stealing a different OS/browser shortcut.
export function agentSwitchShortcut(event, mac) {
  return !event.isComposing && event.keyCode !== 229 && !event.repeat && !event.shiftKey && !event.altKey &&
    !event.getModifierState?.('AltGraph') && event.key.toLowerCase() === 'k' &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
}
