// Move the existing controls, preserving their handlers, IDs and navigation
// state. Desktop restores each element to its original place.
export function initCompactHeader() {
  const header = document.querySelector('body > header'), nav = document.querySelector('.primary-nav');
  if (!header || !nav) return;
  const desktopTabs = [...nav.children];
  const taskLabel = document.createElement('span'); taskLabel.className = 'mobile-nav-label';
  taskLabel.dataset.i18n = 'workspace.tasks';
  nav.querySelector('#workbench-nav')?.append(taskLabel);
  const menu = document.createElement('details'); menu.className = 'app-menu';
  const toggle = document.createElement('summary'); toggle.textContent = '⋯';
  toggle.dataset.i18nTitle = 'header.more';
  toggle.setAttribute('aria-label', I18N.t('header.more'));
  const panel = document.createElement('div'); panel.className = 'app-menu-panel';
  const actions = document.createElement('div'); actions.className = 'app-menu-actions';
  const workspaceActions = [
    ['app-add-repo', 'repo.modalTitle', '.mh-add-repo'],
    ['app-new-task', 'header.independentTask', '.mh-new-task'],
    ['app-join-task', 'task.joinByCode', '.mh-join-task'],
    ['app-new-shell', 'local.new', '.shell-new'],
    ['app-update-node', 'header.updateNode', '#self-update'],
  ].map(([id, label, selector]) => {
    const button = document.createElement('button'); button.id = id; button.type = 'button'; button.dataset.i18n = label;
    const source = () => document.querySelector('#m-list ' + selector);
    button.onclick = () => { const target = source(); if (target && !target.disabled) { menu.open = false; target.click(); } };
    actions.append(button); return { button, source };
  });
  const reload = document.createElement('button'); reload.type = 'button'; reload.className = 'sec app-reload';
  reload.dataset.i18n = 'header.reload'; reload.onclick = () => location.reload();
  panel.append(actions, reload); menu.append(toggle, panel); header.append(menu);
  const device = document.getElementById('cloud-device-switcher') || document.getElementById('portal-device-switcher');
  // The backdrop belongs to the native disclosure: closing it removes the hit
  // surface immediately. Dismiss on click (after pointerup), never on down,
  // otherwise the same touch can activate the newly exposed task underneath.
  for (const disclosure of [menu, device].filter(Boolean)) {
    const backdrop = document.createElement('div'); backdrop.className = 'header-menu-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');
    disclosure.querySelector('summary').after(backdrop);
    backdrop.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      disclosure.open = false;
      disclosure.querySelector('summary').focus({ preventScroll: true });
    });
  }
  // Native details can close through touch, Escape, navigation or script. Observe
  // the actual state before paint so the system bar never keeps the dimmed color.
  const chromeObserver = new MutationObserver(() => window.Theme?.syncChrome());
  chromeObserver.observe(header, { subtree: true, attributes: true, attributeFilter: ['open', 'hidden'] });
  const controls = ['onboarding-btn', 'theme-toggle', 'lang-toggle', 'account'].map(id => document.getElementById(id)).filter(Boolean);
  const language = document.getElementById('lang-toggle');
  if (language) language.dataset.i18nTitle = 'header.language';
  const places = [nav, device, ...controls].filter(Boolean).map(node => {
    const marker = document.createComment('header position'); node.before(marker); return { node, marker };
  });
  header.querySelector(':scope > span[style]')?.classList.add('header-spacer');
  const media = matchMedia('(max-width: 760px)');
  const layout = () => {
    menu.open = false; if (device) device.open = false;
    header.classList.toggle('compact-header', media.matches);
    nav.classList.toggle('mobile-tabs', media.matches);
    if (media.matches) {
      nav.prepend(nav.querySelector('#context-nav, #junction-nav'));
      document.querySelector('.product-layout').after(nav);
      if (device) header.insertBefore(device, menu);
      for (const control of controls) panel.insertBefore(control, reload);
    } else {
      nav.append(...desktopTabs);
      for (const { node, marker } of places) marker.after(node);
    }
    window.Theme?.syncChrome();
  };
  menu.addEventListener('toggle', () => {
    toggle.setAttribute('aria-label', I18N.t('header.more'));
    toggle.setAttribute('aria-expanded', String(menu.open));
    if (menu.open) {
      if (device) device.open = false;
      for (const {button,source} of workspaceActions) { const target = source(); button.hidden = !target; button.disabled = !target || target.disabled; }
      actions.hidden = workspaceActions.every(({button}) => button.hidden);
    }
  });
  device?.addEventListener('toggle', () => { if (device.open) menu.open = false; });
  document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) { menu.open = false; toggle.focus(); }
  });
  media.addEventListener('change', layout); layout();
  I18N.applyStatic();
}
