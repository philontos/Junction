// Login redirects may name an owned workspace and task, never arbitrary URLs.
export function safeWorkspaceReturn(value) {
  if (typeof value !== 'string') return null;
  const [pathname, query = ''] = value.split('?');
  if (!/^\/(?:local\/open\/[0-9a-f-]{36}|workspace\/[0-9a-f-]{36}\/)$/i.test(pathname)) return null;
  const params = new URLSearchParams(query);
  if ([...params.keys()].some(key => !['task', 'context', 'revision', 'view'].includes(key))) return null;
  const task = params.get('task');
  if (task !== null && !/^(?:[1-9]\d*|n[1-9]\d*:[1-9]\d*)$/.test(task)) return null;
  // Old bookmarks still reach their device, without reviving a retired surface.
  return pathname + (task ? '?task=' + encodeURIComponent(task) : '');
}
