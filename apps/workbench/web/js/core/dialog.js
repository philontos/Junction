// One themed confirmation surface on both the portal and device pages. Native
// dialog supplies focus containment and an inert backdrop; appearance is ours.
import { $ } from './dom.js';

let dlgResolve = null, dialog;
function ensureDialog() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.id = 'dialog'; dialog.className = 'modal confirmation-dialog';
  dialog.setAttribute('aria-labelledby', 'dlg-title');
  dialog.setAttribute('aria-describedby', 'dlg-msg');
  dialog.innerHTML = `<h2 id="dlg-title"></h2><div id="dlg-msg" class="dlg-msg"></div>
    <input id="dlg-input" hidden maxlength="200" />
    <label id="dlg-check" class="dlg-check" hidden><input id="dlg-check-input" type="checkbox"><span id="dlg-check-label"></span></label>
    <div class="dlg-actions"><button id="dlg-cancel" class="sec" type="button" autofocus></button><button id="dlg-ok" type="button"></button></div>`;
  document.body.append(dialog);
  $('dlg-ok').onclick = () => closeDialog(true);
  $('dlg-cancel').onclick = () => closeDialog(null);
  dialog.addEventListener('cancel', event => { event.preventDefault(); closeDialog(null); });
  const outside = event => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  let backdropDown = false;
  dialog.addEventListener('pointerdown', event => { backdropDown = event.target === dialog && outside(event); });
  dialog.addEventListener('click', event => { if (backdropDown && event.target === dialog && outside(event)) closeDialog(null); backdropDown = false; });
  return dialog;
}
function openDialog({ title = '', message = '', okText, danger = false, checkbox = null, value }) {
  ensureDialog();
  if (dlgResolve) closeDialog(null);
  return new Promise(resolve => {
    dlgResolve = resolve;
    $('dlg-title').textContent = title || I18N.t('dialog.ok');
    $('dlg-msg').textContent = message;
    $('dlg-input').hidden = value === undefined;
    $('dlg-input').value = value ?? '';
    $('dlg-input').setAttribute('aria-label', message || title);
    $('dlg-input').onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); closeDialog(true); } };
    $('dlg-ok').textContent = okText || I18N.t('dialog.ok');
    $('dlg-ok').className = danger ? 'danger' : '';
    $('dlg-cancel').textContent = I18N.t('dialog.cancel');
    $('dlg-check').hidden = !checkbox;
    $('dlg-check-input').checked = checkbox?.checked !== false;
    $('dlg-check-label').textContent = checkbox?.label || '';
    dialog.showModal();
    window.Theme?.syncChrome();
    $('dlg-cancel').focus({ preventScroll: true });
    if (value !== undefined) { $('dlg-input').focus(); $('dlg-input').select(); }
  });
}
export function closeDialog(result) {
  dialog?.close();
  window.Theme?.syncChrome();
  const resolve = dlgResolve; dlgResolve = null;
  resolve?.(result);
}
export function confirmDialog(message, opts = {}) { return openDialog({ message, ...opts }).then(Boolean); }
export async function promptDialog(message, opts = {}) {
  return await openDialog({ message, value: '', ...opts }) ? $('dlg-input').value : null;
}
export async function confirmDialogWithCheckbox(message, opts = {}) {
  const result = await openDialog({ message, ...opts });
  return { confirmed: Boolean(result), checked: Boolean(result && opts.checkbox && $('dlg-check-input').checked) };
}
