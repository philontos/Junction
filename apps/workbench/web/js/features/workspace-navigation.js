// The selected node owns the only workspace. Context archives are no longer a
// second application surface or a prerequisite for creating a session.
export function initWorkspaceNavigation(hooks) {
  const workbench = document.querySelector('.wrap');
  const shell = document.createElement('main'); shell.className = 'workspace-surfaces';
  workbench.before(shell); shell.append(workbench);
  shell.dataset.loading = 'true'; shell.dataset.view = 'workbench'; workbench.inert = true;
  const initial = document.createElement('div'); initial.className = 'workspace-initial'; initial.setAttribute('role', 'status');
  initial.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>正在读取任务…</span>';
  shell.append(initial);
  const url = new URL(location.href);
  for (const key of ['view', 'context', 'revision']) url.searchParams.delete(key);
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  const device = document.getElementById('cloud-device-switcher');
  document.title = (device ? device.dataset.deviceName + ' · ' : '') + I18N.t('workspace.home') + ' · Junction';
  for (const link of [document.getElementById('workbench-nav'), document.querySelector('header .brand')].filter(Boolean)) {
    link.addEventListener('click', event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (new URL(link.href).pathname !== location.pathname) return;
      event.preventDefault(); window.dispatchEvent(new Event('resize'));
    });
  }
  hooks.onView?.('workbench');
  return {
    ready(error) {
      if (error) {
        const message = document.createElement('span'); message.textContent = error;
        const retry = document.createElement('button'); retry.className = 'sec'; retry.textContent = '重试'; retry.onclick = () => location.reload();
        initial.replaceChildren(message, retry); return;
      }
      shell.dataset.loading = 'false'; initial.hidden = true; workbench.inert = false;
    },
  };
}
