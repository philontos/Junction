import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { startAgentNavigationPreview } from '../agent-navigation-preview.mjs';
import { launchBrowser } from './browser.mjs';

const fixture = await startAgentNavigationPreview();
fixture.tasks.find(task => task.id === 66).claude_session = '12345678-abcd-4321-8765-0123456789ab';
const browser = await launchBrowser().catch(async error => { await fixture.close(); throw error; });
const { cdp, wait } = browser;
const click = selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const read = selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
await fs.mkdir('.local/interaction-check', { recursive: true });
try {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: fixture.url });
  await wait("document.querySelector('.agent-tab[data-agent=\"66\"]')");
  await click('.agent-tab[data-agent="66"]');
  await wait("document.querySelector('.ag-session:not([hidden]) [data-item=answer-66]')");
  await cdp.evaluate(`window.copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{copied.push(value)}}});
    const f=document.querySelector('#ti-field');f.value='保留草稿';f.dispatchEvent(new Event('input',{bubbles:true}));true`);
  await click('#term-details');
  await wait("document.querySelector('#session-details').open");
  assert.equal(await cdp.evaluate("document.querySelector('#term-attach,#term-claude')"), null);
  assert.equal(await read('[data-value=session]'), fixture.tasks.find(task => task.id === 66).claude_session);
  await click('[data-copy=attach]'); await click('[data-copy=session]');
  assert.deepEqual(await cdp.evaluate('copied'), ['tmux attach -t preview-agent-66', '12345678-abcd-4321-8765-0123456789ab']);
  await cdp.evaluate("navigator.clipboard.writeText=async()=>{throw Error('denied')};document.querySelector('[data-copy=session]').click();true");
  await wait("document.querySelector('.session-details-feedback').textContent.includes('复制失败')");
  await cdp.evaluate("(async()=>(await import('/js/features/terminal.js')).setClaudeSession(66,'new-session-id'))()");
  assert.equal(await read('[data-value=session]'), 'new-session-id');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await cdp.evaluate('document.activeElement.id'), 'term-details');
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"), '保留草稿');
  await click('#term-details');
  await cdp.evaluate('connect(65);true');
  await wait("!document.querySelector('#session-details').open");
  await click('#term-details');
  assert.equal(await cdp.evaluate("document.querySelector('[data-field=session]').hidden"), true);
  assert.equal(await read('[data-value=attach]'), 'tmux attach -t preview-agent-65');
  await click('.session-details-close');
  await cdp.evaluate('connect(66);true');
  await click('#term-details');
  for (const width of [1440, 390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
    const bounds = await cdp.evaluate(`(()=>{const d=document.querySelector('#session-details'),r=d.getBoundingClientRect();return {left:r.left,right:r.right,overflow:d.scrollWidth>d.clientWidth,button:d.querySelector('button').getBoundingClientRect().height}})()`);
    assert.ok(bounds.left >= 0 && bounds.right <= width && !bounds.overflow, JSON.stringify(bounds));
    if (width < 761) assert.ok(bounds.button >= 44);
    await fs.writeFile(`.local/interaction-check/session-details-${width}.png`, Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  }
  await cdp.evaluate("I18N.setLang('en');true");
  assert.equal(await read('#session-details-title'), 'Session details');
  await cdp.evaluate("(async()=>(await import('/js/features/terminal.js')).detachDock())()");
  assert.equal(await cdp.evaluate("document.querySelector('#session-details').open"), false);
  assert.equal(await cdp.evaluate("document.querySelector('#term-details').hidden"), true);
  assert.equal(fixture.writes.length, 0, 'details never sends a task command');
  assert.deepEqual(browser.errors, []);
  console.log('Session details: copy, failure, live metadata, switching, focus, draft, localization and responsive layout passed');
} finally { await browser.close(); await fixture.close(); }
