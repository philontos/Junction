import { agentName } from '../core/agents.js';
import { taskRuntimePresentation } from '../core/task-lifecycle.js';
import { agentTabScope, agentSwitchShortcut, createAgentTabOrder } from '../core/agent-tab-order.js';
import { createAgentTabReorder } from './agent-tab-reorder.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<span class="j-icon" data-icon="${name}" aria-hidden="true"></span>`;

// Navigation only: reuse the dock's connection path, which owns each agent's
// transcript, scroll anchor and unsent draft. No extra streams or polling.
export function createAgentNavigation({ snapshot, select, beforeOpen }) {
  const bar = document.querySelector('.termbar');
  if (!bar) return { paint() {} };
  const strip = document.createElement('nav');
  strip.className = 'agent-navigation'; strip.hidden = true;
  strip.innerHTML = '<div class="agent-tabs"></div><button type="button" class="agent-browse"></button>';
  bar.after(strip);
  const tabs = strip.querySelector('.agent-tabs'), browse = strip.querySelector('.agent-browse');
  const announcement = document.createElement('span'); announcement.className = 'agent-nav-announcement';
  announcement.setAttribute('role', 'status'); strip.append(announcement);
  let storage; try { storage = localStorage; } catch {}
  const ordering = createAgentTabOrder(storage);
  const workspace = document.getElementById('cloud-device-switcher');
  const identity = { user:workspace?.dataset.userId, device:workspace?.dataset.deviceId };
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const dialog = document.createElement('dialog');
  dialog.className = 'agent-switch-dialog'; dialog.setAttribute('aria-labelledby', 'agent-switch-heading');
  dialog.innerHTML = `<div class="agent-switch-head"><div><h2 id="agent-switch-heading"></h2><p class="agent-switch-caption"></p></div><button class="agent-switch-close" type="button">${icon('close')}</button></div>
    <div class="agent-search-field">${icon('search')}<input id="agent-search" type="search" autocomplete="off" spellcheck="false"></div>
    <div class="agent-switch-filters"></div><div class="agent-switch-results"></div><div class="agent-switch-help"></div>`;
  document.body.append(dialog);
  const search = dialog.querySelector('input'), results = dialog.querySelector('.agent-switch-results');
  const filters = dialog.querySelector('.agent-switch-filters'), closeButton = dialog.querySelector('.agent-switch-close');
  let current, members = [], context, lastTabMarkup = '', lastResultMarkup = '', filter = 'all';
  let recent = [], opener, scope, composing = false;
  const t = (key, values) => I18N.t('agentNav.' + key, values);
  const attention = task => task.waiting || task.status === 'error' || task.runtime?.state === 'exited' && (task.runtime.signal || task.runtime.exitCode > 0);
  const panelName = task => context.panels.find(p => p.id === task.panel_id)?.title || t('independent');
  const repoName = task => context.repos.find(r => r.id === task.repo_id)?.name || t('independent');
  const status = task => taskRuntimePresentation(task, I18N.t);
  const reorder = createAgentTabReorder({ tabs, commit:saveOrder, settled:paint, announce:key => { announcement.textContent = t(key); } });
  function saveOrder(ids) {
    ordering.save(scope, ids); lastTabMarkup = ''; paint();
    announcement.textContent = t('orderSaved');
  }

  function close(restore = true) {
    dialog.close(); browse.setAttribute('aria-expanded', 'false');
    if (restore && opener?.isConnected) opener.focus({ preventScroll: true });
  }
  function choose(id, keepTabFocus = false) {
    if (!context.tasks.some(task => task.id === id)) return;
    if (dialog.open) close(false);
    select(id);
    // Connecting a session normally focuses its composer. A tab click or arrow
    // navigation must instead leave focus on the tab for the next arrow key.
    if (keepTabFocus) tabs.querySelector(`[data-agent="${id}"]`)?.focus({ preventScroll: true });
  }
  function paintResults() {
    const query = search.value.trim().toLocaleLowerCase();
    const shown = context.tasks.filter(task => (filter !== 'attention' || attention(task)) &&
      (filter !== 'recent' || recent.includes(task.id)) &&
      `#${task.id} ${task.title} ${agentName(task.agent)} ${panelName(task)} ${repoName(task)}`.toLocaleLowerCase().includes(query));
    if (filter === 'recent') shown.sort((a, b) => recent.indexOf(a.id) - recent.indexOf(b.id));
    // Group by panel without losing the order within it. Put the current panel
    // first; recent mode deliberately keeps the actual visit order instead.
    const groups = new Map();
    for (const task of shown) {
      const key = filter === 'recent' ? 'recent' : `${task.repo_id}:${task.panel_id ?? 'independent'}`;
      if (!groups.has(key)) groups.set(key, { title: filter === 'recent' ? t('recent') : `${repoName(task)} / ${panelName(task)}`, tasks: [] });
      groups.get(key).tasks.push(task);
    }
    const ordered = [...groups.values()];
    if (filter !== 'recent') ordered.sort((a, b) => Number(b.tasks.some(x => x.id === current)) - Number(a.tasks.some(x => x.id === current)));
    if (filter !== 'recent') for (const group of ordered) group.tasks = ordering.order(agentTabScope(identity, context.host, group.tasks[0]), group.tasks);
    const markup = ordered.map(group => `<section class="agent-result-group"><h3>${escape(group.title)}</h3>${group.tasks.map(task => {
      const state = status(task), selected = task.id === current;
      const index = members.findIndex(member => member.id === task.id);
      const shortcut = !query && filter === 'all' && index >= 0 && index < 10 ? `<kbd class="agent-result-key">${(index + 1) % 10}</kbd>` : '';
      return `<button type="button" class="agent-result${selected ? ' is-current' : ''}" data-agent="${task.id}" ${selected ? 'aria-current="true"' : ''}>
        <span class="agent-provider">${escape(agentName(task.agent).slice(0, 1))}</span>
        <span class="agent-result-info"><strong>${escape(task.title)}</strong><span>#${task.id} · ${escape(agentName(task.agent))}</span></span>
        <span class="agent-result-status"><span class="sdot ${state.dot}"></span>${escape(state.label)}</span>${selected ? icon('check') : ''}${shortcut}</button>`;
    }).join('')}</section>`).join('') || `<div class="agent-search-empty">${escape(t('empty'))}</div>`;
    if (markup !== lastResultMarkup) {
      const focused = results.contains(document.activeElement) ? document.activeElement.dataset.agent : null;
      const scroll = results.scrollTop;
      results.innerHTML = markup; lastResultMarkup = markup;
      if (focused) (results.querySelector(`[data-agent="${focused}"]`) || search).focus({ preventScroll: true });
      results.scrollTop = scroll;
    }
    const filterMarkup = ['all', 'attention', 'recent'].map(key => `<button type="button" data-filter="${key}" aria-pressed="${filter === key}">${escape(t(key))}${key === 'attention' ? ` <span>${context.tasks.filter(attention).length}</span>` : ''}</button>`).join('');
    if (filters.innerHTML !== filterMarkup) filters.innerHTML = filterMarkup;
  }
  function open() {
    paint();
    if (!context.tasks.length || dialog.open) return;
    beforeOpen?.(); opener = document.activeElement;
    filter = 'all'; search.value = ''; lastResultMarkup = '';
    dialog.querySelector('h2').textContent = t('title');
    dialog.querySelector('.agent-switch-caption').textContent = t('caption');
    search.placeholder = t('search'); search.setAttribute('aria-label', t('search'));
    closeButton.setAttribute('aria-label', t('close'));
    dialog.querySelector('.agent-switch-help').innerHTML = `<span>1–9 / 0 ${escape(t('direct'))} · ↑ ↓ ↵ ${escape(t('enter'))}<br>${escape(t('keyboardHint'))}</span><span>esc ${escape(t('close'))}</span>`;
    paintResults(); dialog.showModal(); browse.setAttribute('aria-expanded', 'true');
    // Don't summon the iPhone keyboard until the user actually wants to search.
    (matchMedia('(max-width: 760px)').matches ? closeButton : search).focus({ preventScroll: true });
  }
  function paint() {
    const oldIds = members.map(task => task.id).join(','), oldScope = scope;
    context = snapshot();
    const previous = current;
    current = context.current;
    const task = context.tasks.find(task => task.id === current);
    if (task && previous !== current) recent = [current, ...recent.filter(id => id !== current)].slice(0, 20);
    recent = recent.filter(id => context.tasks.some(task => task.id === id));
    members = task ? context.tasks.filter(candidate => task.panel_id != null ? candidate.panel_id === task.panel_id : candidate.panel_id == null && candidate.repo_id === task.repo_id) : [];
    scope = task ? agentTabScope(identity, context.host, task) : null;
    if (scope) members = ordering.order(scope, members);
    if (reorder.busy) {
      if (oldScope === scope && previous === current && oldIds === members.map(task => task.id).join(',')) return;
      reorder.cancel();
    }
    if (oldScope !== scope || previous !== current) reorder.cancel();
    strip.hidden = !task || context.tasks.length < 2;
    bar.parentElement.classList.toggle('has-agent-navigation', !strip.hidden && task.panel_id != null);
    strip.setAttribute('aria-label', t('tabs'));
    const markup = members.map((task, index) => {
      const state = status(task), selected = task.id === current;
      return `<button type="button" class="agent-tab${selected ? ' is-current' : ''}" data-agent="${task.id}" aria-pressed="${selected}" title="${escape(`${task.title} · ${agentName(task.agent)} · ${state.label}\n${t('dragHint')}`)}" tabindex="${selected ? 0 : -1}" aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight">
        <span class="agent-tab-title"><span class="sdot ${state.dot}" aria-hidden="true"></span><strong>${escape(task.title)}</strong><span class="agent-tab-index">${index < 10 ? (index + 1) % 10 : index + 1}</span></span>
        <span class="agent-tab-meta">${escape(agentName(task.agent))}<span>·</span>${escape(state.label)}</span></button>`;
    }).join('');
    if (markup !== lastTabMarkup) {
      const focused = tabs.contains(document.activeElement);
      const scroll = tabs.scrollLeft;
      tabs.innerHTML = markup; lastTabMarkup = markup; tabs.scrollLeft = scroll;
      if (focused) tabs.querySelector('.is-current')?.focus({ preventScroll: true });
    }
    if (previous !== current) requestAnimationFrame(() => {
      const tab = tabs.querySelector('.is-current');
      if (!tab) return;
      if (tab.offsetLeft < tabs.scrollLeft) tabs.scrollLeft = tab.offsetLeft;
      else if (tab.offsetLeft + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = tab.offsetLeft + tab.offsetWidth - tabs.clientWidth;
    });
    browse.innerHTML = `${icon('search')}<span>${escape(t('all'))}</span><kbd>${mac ? '⌘' : 'Ctrl'} K</kbd>`;
    browse.setAttribute('aria-label', t('title')); browse.setAttribute('aria-haspopup', 'dialog');
    browse.title = t('shortcutHint', { shortcut:mac ? '⌘K' : 'Ctrl+K' });
    if (dialog.open) paintResults();
  }
  tabs.addEventListener('click', event => {
    const button = event.target.closest('[data-agent]');
    if (button) choose(Number(button.dataset.agent), true);
  });
  tabs.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || composing || event.metaKey || event.ctrlKey || event.altKey) return;
    const index = members.findIndex(task => task.id === Number(event.target.closest('[data-agent]')?.dataset.agent));
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.shiftKey) {
      const next = event.key === 'ArrowLeft' ? index - 1 : event.key === 'ArrowRight' ? index + 1 : -1;
      if (next >= 0 && next < members.length) {
        const ids = members.map(task => task.id); [ids[index], ids[next]] = [ids[next], ids[index]]; saveOrder(ids);
      }
      return;
    }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? members.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + members.length) % members.length;
    choose(members[next].id, true);
  });
  browse.onclick = open; closeButton.onclick = () => close();
  search.oninput = () => { paintResults(); results.scrollTop = 0; };
  filters.onclick = event => {
    const button = event.target.closest('[data-filter]');
    if (button) { filter = button.dataset.filter; paintResults(); filters.querySelector(`[data-filter="${filter}"]`)?.focus(); results.scrollTop = 0; }
  };
  results.onclick = event => {
    const button = event.target.closest('[data-agent]');
    if (button) choose(Number(button.dataset.agent));
  };
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close(); } });
  dialog.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || composing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.target === search && !search.value && filter === 'all' && !event.repeat && /^[0-9]$/.test(event.key)) {
      const task = members[event.key === '0' ? 9 : Number(event.key) - 1];
      if (task) { event.preventDefault(); choose(task.id); return; }
    }
    const options = [...results.querySelectorAll('[data-agent]')], index = options.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowUp'].includes(event.key) && options.length) {
      event.preventDefault();
      options[(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
    } else if (event.key === 'Enter' && event.target === search && options.length) { event.preventDefault(); options[0].click(); }
  });
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || composing || event.defaultPrevented || reorder.busy) return;
    // Never intercept terminal input or editing shortcuts in other forms.
    if (event.target.closest?.('.xterm') || event.target.closest?.('input,textarea,[contenteditable="true"]') && ![search,document.getElementById('ti-field')].includes(event.target)) return;
    if (event.target.id === 'ti-field' && !document.body.classList.contains('agent-unified')) return;
    if (agentSwitchShortcut(event, mac)) {
      if (document.querySelector('dialog[open]') && !dialog.open) return;
      event.preventDefault(); dialog.open ? close() : open();
    }
  });
  document.addEventListener('compositionstart', () => { composing = true; });
  document.addEventListener('compositionend', () => { composing = false; });
  return { paint };
}
