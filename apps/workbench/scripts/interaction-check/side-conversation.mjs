// Browser-only side routing with fake sessions, no agent or user task execution.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser, latency = Number(process.env.INTERACTION_LATENCY_MS || 800);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async condition => { for (let i = 0; i < 200; i++) { if (condition()) return; await pause(50); } throw Error('side fixture timeout'); };
const type = text => cdp.evaluate(`(() => { const field=document.getElementById('ti-field');field.value=${JSON.stringify(text)};field.dispatchEvent(new Event('input',{bubbles:true}));return true; })()`);
const send = () => cdp.evaluate("document.getElementById('ti-send').click();true");
const visible = '.ag-session:not([hidden])';
const readingAnchor = () => cdp.evaluate(`(() => { const v=document.querySelector('${visible} .ag-scroll'), top=v.getBoundingClientRect().top;
  const row=[...v.querySelectorAll('[data-item]')].find(n=>n.getBoundingClientRect().bottom>top);
  return {id:row.dataset.item,offset:row.getBoundingClientRect().top-top}; })()`);
fs.mkdirSync('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFileSync(`.local/interaction-check/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function'&&document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('.ag-scroll')?.textContent.includes('Message 4999')");
  await pause(150);
  await cdp.evaluate("document.querySelector('.ag-scroll').scrollTop-=120;true"); await pause(100);
  const parentAnchor = await readingAnchor();
  test.agent.active(48); await wait("document.getElementById('ti-send').dataset.action==='stop'");
  await type('/btw 这些手机和 PC 截图是如何验证的？'); await send();
  await type('主对话尚未发送的草稿');
  await wait(`document.querySelector('${visible} .ag-side-header')`);
  await wait(`document.querySelector('${visible} .ag-scroll').textContent.includes('Fixture side answer')`);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '', 'the side composer starts with its own draft');
  assert.ok(!await cdp.evaluate(`document.querySelector('${visible} .ag-scroll').textContent.includes('Message 4999')`), 'parent history is not duplicated in the side transcript');
  assert.equal(test.writes.filter(write => write.operation === 'submit' && !write.sideId).length, 0, '/btw arguments never become a main-thread submit or steer');
  assert.equal(test.writes.find(write => write.operation === 'side').args.text, '这些手机和 PC 截图是如何验证的？');
  await type('旁支的后续问题'); await send();
  await wait(`document.querySelector('${visible} .ag-scroll').textContent.includes('旁支的后续问题')`);
  await until(() => test.writes.some(write => write.operation === 'submit' && write.sideId && write.args.text === '旁支的后续问题'));
  assert.ok(test.writes.find(write => write.operation === 'submit' && write.sideId && write.args.text === '旁支的后续问题'));
  test.agent.active(test.agent.side(48)); await wait("document.getElementById('ti-send').dataset.action==='stop'");
  await send(); await wait("document.getElementById('ti-send').dataset.action==='send'");
  assert.equal(test.writes.filter(write => write.operation === 'interrupt' && !write.sideId).length, 0, 'side Stop never interrupts the main run');
  await type('旁支尚未发送的草稿');
  await shot('side-mobile');
  await cdp.evaluate(`document.querySelector('${visible} .ag-side-header button').click();true`);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '主对话尚未发送的草稿');
  // A background history page can increase scrollTop without moving the text.
  // Check the actual visible message after rendering the restored view.
  await pause(150); const returnedAnchor = await readingAnchor();
  assert.equal(returnedAnchor.id,parentAnchor.id);
  assert.ok(Math.abs(returnedAnchor.offset-parentAnchor.offset)<=1, 'returning preserves the parent reading position: '+JSON.stringify({parentAnchor,returnedAnchor}));
  await type(''); assert.equal(await cdp.evaluate("document.getElementById('ti-send').dataset.action"), 'stop', 'main task is still running');
  await type('/btw'); await send();
  await wait(`document.querySelector('${visible} .ag-side-header')`);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '旁支尚未发送的草稿', 'returning to the side restores its draft');
  // The delayed receipt from opening the branch must not switch us back after
  // an intentional return to the parent.
  await cdp.evaluate(`document.querySelector('${visible} .ag-side-header button').click();true`);
  await pause(latency + 200);
  assert.equal(await cdp.evaluate(`!!document.querySelector('${visible} .ag-side-header')`), false);
  await type('/btw'); await send(); await wait(`document.querySelector('${visible} .ag-side-header')`);
  await cdp.evaluate('connect(47);connect(48);true'); await pause(150);
  assert.ok(await cdp.evaluate(`!!document.querySelector('${visible} .ag-side-header')`), 'task navigation restores the selected side');
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '旁支尚未发送的草稿');
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await pause(150);
  await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true"); await pause(150);
  assert.ok(await cdp.evaluate(`!!document.querySelector('${visible} .ag-side-header')`));
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await shot('side-desktop');
  assert.deepEqual(browser.errors, []);
  console.log('side: parameterized /btw, isolated replies/stop, independent drafts, retained parent position, late receipts and task navigation passed');
} catch (error) { await shot('side-failure'); throw error; }
finally { await browser.close(); await test.close(); }
