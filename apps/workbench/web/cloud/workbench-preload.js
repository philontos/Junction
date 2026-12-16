let started = false;

// Fetch/compile assets while the user manages devices. Automatic workspace entry
// loads its own assets directly so navigation cannot cancel duplicate preloads.
// These hints never execute
// the workbench, establish a PTY, or open a device's authenticated document.
export async function preloadWorkbenchAssets() {
  if (started || navigator.connection?.saveData) return;
  started = true;
  let manifest;
  try {
    const response = await fetch('/cloud/workbench-assets.json', { signal: AbortSignal.timeout(5000) });
    if (response.ok) manifest = await response.json();
  } catch { /* Source/dev and older nodes still support ordinary preloads. */ }
  const modules = manifest?.modules || ['/js/main.js', '/cloud/workspace-entry.js', '/js/features/tasks.js', '/js/features/hosts.js', '/js/features/terminal.js', '/js/core/workbench-data.js'];
  const scripts = manifest?.scripts || ['/vendor/xterm.js', '/vendor/addon-fit.js', '/vendor/addon-canvas.js'];
  for (const [href, rel, as] of [
    ...modules.map(href => [href, 'modulepreload']),
    ...scripts.map(href => [href, 'preload', 'script']),
    ['/vendor/xterm.css', 'preload', 'style'],
  ]) {
    if (document.querySelector(`link[href="${href}"]`)) continue;
    const link = document.createElement('link'); link.rel = rel; link.href = href;
    link.fetchPriority = 'low';
    if (as) link.as = as;
    document.head.append(link);
  }
}
