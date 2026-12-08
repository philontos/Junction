// Delayed Claude echoes through the built UI, using synthetic protocol records.
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, provider: 'claude', built: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const rows = "[...document.querySelectorAll('.ag-session:not([hidden]) [data-item]')].map(node=>node.dataset.item)";
const order = async expected => {
  await wait(`JSON.stringify(${rows})===${JSON.stringify(JSON.stringify(expected))}`);
  assert.deepEqual(await cdp.evaluate(rows), expected);
};
const send = text => cdp.evaluate(`(() => {
  const field=document.getElementById('ti-field');field.value=${JSON.stringify(text)};
  field.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();
})()`);
try {
  test.agent.holdCommands('submit');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  for (const width of [1440, 390]) {
    test.agent.replaceHistory(48, [{ id: 'previous', turnId: 'old', kind: 'assistant', text: '上一轮回复。' }]);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 760 });
    await cdp.send('Page.navigate', { url: test.url });
    await wait("typeof connect==='function' && document.querySelector('.task')");
    await cdp.evaluate('closeOnboardingModal();connect(48);true');
    await order(['previous']);
    const before = test.writes.filter(write => write.operation === 'submit').length;
    for (const text of ['连续输入 A', '连续输入 B', '连续输入 C']) await send(text);
    await wait("document.querySelectorAll('[data-item^=\"local:\"]').length===3");
    const local = (await cdp.evaluate(rows)).slice(1);
    const echo = index => test.agent.item(48, { id: 'native-' + index, clientId: local[index].slice(6),
      turnId: 'batch', kind: 'user', text: '连续输入 ' + ['A', 'B', 'C'][index] });
    await wait(`document.querySelector('[data-item="${local[2]}"] .ag-feedback-icon')?.getAnimations()[0]?.startTime!=null`);
    await cdp.evaluate(`window.pendingIcon=document.querySelector('[data-item="${local[2]}"] .ag-feedback-icon');window.pendingSpin=pendingIcon.getAnimations()[0];window.pendingStart=pendingSpin.startTime;true`);
    echo(0);
    await order(['previous', 'native-0', local[1], local[2]]);
    test.agent.item(48, { id: 'reply-A', turnId: 'batch', kind: 'assistant', text: '正在处理 A。' });
    test.agent.delta(48, 'reply-A', ' 已读取。');
    await order(['previous', 'native-0', 'reply-A', local[1], local[2]]);
    echo(1);
    await order(['previous', 'native-0', 'reply-A', 'native-1', local[2]]);
    assert.ok(await cdp.evaluate('pendingIcon.isConnected && pendingIcon.getAnimations()[0]===pendingSpin && pendingSpin.startTime===pendingStart'), 'inserting echoes and output preserves the pending spinner');
    test.agent.item(48, { id: 'tool-B', turnId: 'batch', kind: 'tool', title: 'Read', text: '读取结果' });
    await order(['previous', 'native-0', 'reply-A', 'native-1', 'tool-B', local[2]]);
    // A disconnect catches up the third input through history, without replay.
    test.agent.disconnect(48);
    echo(2);
    await order(['previous', 'native-0', 'reply-A', 'native-1', 'tool-B', 'native-2']);
    assert.equal(test.writes.filter(write => write.operation === 'submit').length, before + 3);
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  }
  assert.deepEqual(browser.errors, []);
  console.log('input order: desktop/mobile; staggered native echoes; interleaved streaming/tool output; continuous pending spinner; reconnect history without replay');
} finally { await browser.close(); await test.close(); }
