import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

// Synthetic nodes only: backgrounding must never stop or replay a real task.
const test = await fixture({ unified:true, cloud:true, portal:true, built:true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser, pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const catalogReads = () => test.requests.filter(r => /\/api\/(tasks|hosts|fleet|repos)$/.test(r.path)).length;
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width:390,height:844,deviceScaleFactor:1,mobile:true });
  await cdp.send('Page.navigate', { url:test.url + '/workspace/' + test.deviceId + '/' });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('connect(48);true');
  await wait("document.querySelector('[data-item=item-4999]')");
  await pause(1500);
  assert.equal(await cdp.evaluate("typeof Terminal==='undefined' && !document.querySelector('.xterm')"), true);
  await cdp.evaluate("const field=document.getElementById('ti-field');field.value='后台恢复仍保留草稿';field.dispatchEvent(new Event('input',{bubbles:true}));field.setSelectionRange(2,5);true");
  const origin = await cdp.evaluate('performance.timeOrigin');
  const primary = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
  const { targetId } = await cdp.send('Target.createTarget', {url:'about:blank'});
  const { sessionId } = await cdp.send('Target.attachToTarget', {targetId,flatten:true});
  await cdp.send('Page.bringToFront', {}, sessionId);
  await wait("document.hidden"); await pause(1200);
  const reads = catalogReads(), connections = test.agent.connections.length;
  assert.ok(test.agent.connections.every(c => c.closed !== null), 'mobile background releases streaming sockets');
  test.agent.item(48, { id:'mobile-background',turnId:'t',kind:'assistant',nativeType:'fixture',text:'后台完成，恢复时读取。' });
  await pause(5200);
  assert.equal(catalogReads(), reads, 'hidden mobile does not poll task catalogs');
  const resume = Date.now();
  await cdp.send('Target.activateTarget', {targetId:primary});
  await wait("!document.hidden && document.querySelector('[data-item=mobile-background]')");
  const resumeMs = Date.now()-resume;
  assert.equal(test.agent.connections.length, connections+1);
  assert.equal(await cdp.evaluate('performance.timeOrigin'), origin);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '后台恢复仍保留草稿');
  assert.deepEqual(await cdp.evaluate("[document.getElementById('ti-field').selectionStart,document.getElementById('ti-field').selectionEnd]"), [2,5]);
  assert.equal(test.writes.length, 0, 'resume reads node evidence without executing commands');
  await cdp.send('Target.closeTarget', {targetId});
  // A real new document still restores the selected task from scoped browser
  // metadata, after validating it against this device's current task catalog.
  await cdp.send('Page.reload');
  await wait("document.querySelector('[data-item=mobile-background]')");
  assert.notEqual(await cdp.evaluate('performance.timeOrigin'), origin);
  assert.equal(await cdp.evaluate("typeof Terminal==='undefined' && !document.querySelector('.xterm')"), true);
  assert.equal(test.writes.length, 0);
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ mobileResumeMs:resumeMs, hiddenCatalogReads:0, terminalAllocations:0, retainedDraft:true, reloadRestoresTask:true, replayedCommands:0 }));
} finally { await browser.close(); await test.close(); }
