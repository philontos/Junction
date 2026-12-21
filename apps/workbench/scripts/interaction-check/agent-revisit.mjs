// A healthy socket can miss notifications. Revisit must reconcile native
// history without clearing the cached conversation or resending any input.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, built: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const old = { id: 'old', turnId: 'old-turn', kind: 'assistant', nativeType: 'fixture', text: '之前的对话应当立即可见。' };
const visible = '.ag-session:not([hidden])';
try {
  test.agent.replaceHistory(48, [old]);
  test.agent.replaceHistory(47, [{ ...old, id: 'other', text: '另一个会话' }]);
  test.agent.holdCommands('submit');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait(`document.querySelector('${visible} [data-item=old]')`);
  await cdp.evaluate("(()=>{const input=document.getElementById('ti-field');input.value='这条已确认的消息必须能找回来';input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();})()");
  const deadline = Date.now() + 10000;
  while (!test.writes.some(write => write.operation === 'submit')) {
    if (Date.now() > deadline) throw Error('input did not reach fixture');
    await pause(25);
  }
  const sent = test.writes.find(write => write.operation === 'submit');
  test.agent.receipt(48, sent.id, 'delivered');
  await wait(`document.querySelector('${visible} .ag-message-delivery[data-state=delivered]')`);
  const connections = test.agent.connections.filter(connection => connection.id === 48).length;
  await cdp.evaluate('connect(47);true');
  await wait(`document.querySelector('${visible} [data-item=other]')`);
  // Native history advances, but no item or completion notification is sent.
  test.agent.replaceHistory(48, [old,
    { id: 'native-input', turnId: 'new-turn', kind: 'user', nativeType: 'fixture', clientId: sent.id, text: sent.args.text },
    { id: 'missed-reply', turnId: 'new-turn', kind: 'assistant', nativeType: 'fixture', text: '这是刷新页面后才看见的回复。' }]);
  const immediate = await cdp.evaluate(`(()=>{connect(48);return {cached:!!document.querySelector('${visible} [data-item=old]'),local:!!document.querySelector('${visible} [data-item="local:${sent.id}"]')};})()`);
  assert.deepEqual(immediate, { cached: true, local: true }, 'revisit paints cached content immediately');
  await wait(`document.querySelector('${visible} [data-item=missed-reply]')`);
  assert.ok(await cdp.evaluate(`!!document.querySelector('${visible} [data-item=native-input]') && !document.querySelector('${visible} [data-item="local:${sent.id}"]')`));
  assert.equal(test.agent.connections.filter(connection => connection.id === 48).length, connections, 'the existing socket is reused');
  assert.equal(test.writes.filter(write => write.operation === 'submit').length, 1, 'history recovery never resends');
  assert.equal(test.agent.historyRequests.filter(request => request.id === 48).at(-1).limit, 12);
  const reads = test.agent.historyRequests.length;
  await cdp.evaluate('connect(48);connect(48);connect(48);true');
  await pause(500);
  assert.equal(test.agent.historyRequests.length, reads, 'repainting the current selection does not poll history');
  assert.deepEqual(browser.errors, []);
  await fs.mkdir('.local/interaction-check', { recursive: true });
  await fs.writeFile('.local/interaction-check/agent-revisit.png', Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  console.log('agent revisit: immediate cached content, silent history catch-up, one socket, no resend, bounded recent page, no redraw polling');
} finally { await browser.close(); await test.close(); }
