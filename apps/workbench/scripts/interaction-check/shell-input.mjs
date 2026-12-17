// Browser half of shell submission: actual composer/channel, synthetic tasks.
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ built:true });
const task = test.tasks.find(task => task.id === 48);
Object.assign(task, { kind: 'local', repo_id: 0, title: 'Shell input regression', cwd: '/fixture' });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await pause(30); }
  assert.fail('shell command did not arrive');
}
const draft = text => cdp.evaluate(`(() => {
  const field = document.getElementById('ti-field');
  field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');` });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: test.url });
  await wait(`typeof connect === 'function' && document.querySelectorAll('.task').length > 0`);
  assert.equal(await cdp.evaluate("typeof Terminal==='undefined'"), true, 'terminal runtime starts unloaded');
  await cdp.evaluate('closeOnboardingModal(); connect(48); true');
  await wait(`document.getElementById('term-status').textContent === ''`);
  assert.equal(await cdp.evaluate("typeof Terminal==='function' && !!document.querySelector('.xterm')"), true);
  assert.match(await cdp.evaluate("document.getElementById('term-title').textContent"), /Shell input regression/);
  assert.equal(await cdp.evaluate(`document.body.classList.contains('mode-live') && document.body.classList.contains('no-read')`), true);
  await draft('codex');
  await cdp.evaluate(`document.getElementById('ti-field').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); true`);
  await until(() => test.writes.length === 1);
  assert.equal(await cdp.evaluate(`document.getElementById('ti-field').value`), '');

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await draft('codex');
  await cdp.evaluate(`document.getElementById('ti-send').click(); document.getElementById('ti-send').click(); true`);
  await until(() => test.writes.length === 2);
  assert.deepEqual(test.writes.map(({ session, kind, text }) => ({ session, kind, text })),
    Array.from({ length: 2 }, () => ({ session: task.session, kind: 'submit', text: 'codex' })));
  await wait(`document.getElementById('term-status').textContent === ''`);

  test.disconnect();
  await wait(`document.getElementById('term-status').textContent === '连接中…'`);
  await draft('printf offline');
  await cdp.evaluate(`document.getElementById('ti-send').click(); true`);
  assert.equal(await cdp.evaluate(`document.getElementById('ti-field').value`), 'printf offline');
  assert.match(await cdp.evaluate(`document.getElementById('term-status').textContent`), /未发送/);
  assert.equal(test.writes.length, 2);
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ shell_desktop_enter: true, shell_mobile_send: true, duplicate_click_once: true, offline_draft_retained: true }));
} finally { await browser.close(); await test.close(); }
