// Read-only metadata already held by the selected pane. Opening or copying
// details never connects a terminal or sends an agent command.
export function createSessionDetails(button) {
  let current = null, dialog;
  const t = key => I18N.t('sessionDetails.' + key);
  const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
  function close(restore = true) {
    if (!dialog?.open) return;
    dialog.close(); button.setAttribute('aria-expanded', 'false');
    window.Theme?.syncChrome();
    if (restore && !button.hidden) button.focus({ preventScroll: true });
  }
  function paint() {
    if (!dialog || !current) return;
    I18N.applyStatic(dialog);
    text(dialog.querySelector('.session-details-task'), current.title);
    text(dialog.querySelector('[data-value="attach"]'), current.attach || t('unavailable'));
    text(dialog.querySelector('[data-value="session"]'), current.session || t('unavailable'));
    dialog.querySelector('[data-copy="attach"]').disabled = !current.attach;
    dialog.querySelector('[data-copy="session"]').disabled = !current.session;
    dialog.querySelector('[data-field="session"]').hidden = current.agent !== 'claude' && !current.session;
  }
  function ensureDialog() {
    if (dialog) return;
    dialog = document.createElement('dialog');
    dialog.id = 'session-details'; dialog.className = 'session-details-dialog';
    dialog.setAttribute('aria-labelledby', 'session-details-title');
    dialog.innerHTML = `<div class="session-details-head"><h2 id="session-details-title" data-i18n="sessionDetails.title"></h2>
      <button class="session-details-close sec" type="button" data-i18n="sessionDetails.close"></button></div>
      <p class="session-details-task"></p>
      <section data-field="attach"><h3 data-i18n="sessionDetails.attach"></h3><p data-i18n="sessionDetails.attachHelp"></p>
        <pre><code data-value="attach"></code></pre><button class="sec" type="button" data-copy="attach" data-i18n="sessionDetails.copyCommand"></button></section>
      <section data-field="session"><h3>Claude Session ID</h3><p data-i18n="sessionDetails.sessionHelp"></p>
        <pre><code data-value="session"></code></pre><button class="sec" type="button" data-copy="session" data-i18n="sessionDetails.copyId"></button></section>
      <p class="session-details-feedback" role="status" aria-live="polite"></p>`;
    document.body.append(dialog);
    dialog.querySelector('.session-details-close').onclick = () => close();
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    const outside = event => {
      const r = dialog.getBoundingClientRect();
      return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
    };
    let backdropDown = false;
    dialog.addEventListener('pointerdown', event => { backdropDown = event.target === dialog && outside(event); });
    dialog.addEventListener('click', event => {
      if (backdropDown && event.target === dialog && outside(event)) close();
      backdropDown = false;
    });
    for (const copy of dialog.querySelectorAll('[data-copy]')) copy.onclick = async () => {
      const kind = copy.dataset.copy, value = current?.[kind], id = current?.id;
      if (!value) return;
      let message;
      try { await navigator.clipboard.writeText(value); message = t('copied'); }
      catch { message = t('copyFailed'); }
      if (dialog.open && current?.id === id && current?.[kind] === value) text(dialog.querySelector('.session-details-feedback'), message);
    };
  }
  button.onclick = () => {
    if (!current || document.querySelector('dialog[open]')) return;
    ensureDialog(); paint();
    text(dialog.querySelector('.session-details-feedback'), '');
    dialog.showModal(); button.setAttribute('aria-expanded', 'true');
    window.Theme?.syncChrome();
    dialog.querySelector('.session-details-close').focus({ preventScroll: true });
  };
  return {
    update(pane) {
      if (current?.id !== pane?.id) close(false);
      current = pane ? { id: pane.id, title: pane.title, agent: pane.agent, attach: pane.attach || '', session: pane.claude || '' } : null;
      button.hidden = !current;
      if (dialog?.open) paint();
    },
  };
}
