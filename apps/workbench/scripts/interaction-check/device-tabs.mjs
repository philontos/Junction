import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const remote = { id:'22222222-2222-2222-2222-222222222222', name:'Linux workstation', online:true };
const offline = { id:'33333333-3333-3333-3333-333333333333', name:'Offline machine', online:false };
const test = await fixture({ unified:true, cloud:true, portal:true, built:true, extraDevices:[remote,offline] });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const home = '/workspace/' + test.deviceId + '/', other = '/workspace/' + remote.id + '/';
const row = id => `.cloud-device-list a[data-device-id="${id}"]`;
const pageTargets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
async function newDeviceTab(previous) {
  for (let i=0;i<200;i++) {
    const target = (await pageTargets()).find(t => !previous.has(t.targetId) && t.url.startsWith(test.url + other));
    if (target) return target;
    await new Promise(resolve => setTimeout(resolve,50));
  }
  throw Error('Other device did not open in a new tab');
}
async function childWait(condition, sessionId) {
  return cdp.evaluate(`new Promise((resolve,reject)=>{
    const deadline=Date.now()+20000;
    const tick=()=>{if(${condition})return resolve(true);if(Date.now()>deadline)return reject(Error('device tab not ready'));setTimeout(tick,50);};tick();
  })`,sessionId);
}
const ready = "typeof connect==='function' && document.querySelector('.workspace-surfaces')?.dataset.loading==='false' && document.querySelectorAll('.cloud-device-list a').length===3";
const draft = text => `(() => {const input=document.getElementById('ti-field');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));return input.value;})()`;
const desktop = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');"});
  await cdp.send('Network.setUserAgentOverride',{userAgent:desktop,platform:'MacIntel'});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:test.url+home});
  await wait(ready);
  await cdp.evaluate("Theme.set('light');connect(48);true");
  await wait("!!document.querySelector('.ag-session:not([hidden]) .ag-scroll')");
  await cdp.evaluate(draft('设备 A 的草稿'));
  const origin = await cdp.evaluate('performance.timeOrigin');
  const targets = new Set((await pageTargets()).map(t=>t.targetId));
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(row(remote.id))}).target`),'_blank');
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(row(test.deviceId))}).target`),'');
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(row(offline.id))}).hasAttribute('href')`),false);
  await cdp.evaluate(`document.querySelector(${JSON.stringify(row(test.deviceId))}).click();true`);
  assert.equal((await pageTargets()).length,targets.size,'choosing the current device does not duplicate it');
  await cdp.evaluate(`document.getElementById('cloud-device-switcher').open=true;document.querySelector(${JSON.stringify(row(remote.id))}).click();true`);
  const second = await newDeviceTab(targets);
  const {sessionId} = await cdp.send('Target.attachToTarget',{targetId:second.targetId,flatten:true});
  await childWait(ready,sessionId);
  assert.equal(await cdp.evaluate('window.opener===null',sessionId),true);
  assert.equal(await cdp.evaluate('Theme.theme',sessionId),'light');
  assert.match(await cdp.evaluate('document.title',sessionId),/^Linux workstation · /);
  assert.equal(await cdp.evaluate("document.querySelector('meta[name=\"switchyard-base\"]').content",sessionId),'/nodes/'+remote.id);
  await cdp.evaluate('connect(48);true',sessionId);
  await childWait("!!document.querySelector('.ag-session:not([hidden]) .ag-scroll')",sessionId);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value",sessionId),'','a new device does not inherit the original draft');
  await cdp.evaluate(draft('设备 B 的草稿'),sessionId);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'设备 A 的草稿');
  assert.equal(await cdp.evaluate('performance.timeOrigin'),origin,'the original live workspace is not reloaded');
  assert.equal(await cdp.evaluate('location.pathname'),home);
  assert.equal(await cdp.evaluate("document.getElementById('cloud-device-switcher').open"),false);
  assert.ok(test.requests.some(r=>r.path==='/nodes/'+remote.id+'/api/tasks'),'new tab reads the selected node');
  assert.equal(test.writes.length,0,'opening device tabs never sends a task command');
  await cdp.send('Target.closeTarget',{targetId:second.targetId});
  // The device settings dialog offers the same desktop behavior.
  await cdp.evaluate("document.querySelector('.cloud-device-panel > a.cloud-menu-action').click();true");
  await wait("document.querySelector('.device-manager')?.open && document.querySelectorAll('.device-manager .device').length===3");
  assert.equal(await cdp.evaluate(`document.querySelector('.device-manager [data-device-id="${remote.id}"] a').target`),'_blank');
  await cdp.evaluate("document.querySelector('.device-manager').close();true");
  await cdp.send('Page.navigate',{url:test.url+'/devices'});
  await wait("document.querySelectorAll('#portal-device-list a').length===3 && document.querySelector('.device-manager')?.open");
  await cdp.evaluate("document.querySelector('.device-manager').close();true");
  assert.equal(await cdp.evaluate("document.querySelector('#portal-device-list a:not(.current):not([aria-disabled])').target"),'_blank');
  // Phones and desktop-UA iPads keep their existing same-tab navigation.
  for (const [userAgent,platform,width,mobile,touches] of [
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)','iPhone',390,true,1],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15','MacIntel',1024,true,5],
  ]) {
    await cdp.send('Network.setUserAgentOverride',{userAgent,platform});
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile});
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:touches});
    await cdp.send('Page.navigate',{url:test.url+home});
    await wait(ready);
    assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(row(remote.id))}).target`),'');
    const before = (await pageTargets()).length;
    await cdp.evaluate(`document.querySelector(${JSON.stringify(row(remote.id))}).click();true`);
    await wait(`location.pathname===${JSON.stringify(other)} && (${ready})`);
    assert.equal((await pageTargets()).length,before);
  }
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({desktop_device_tabs:true,original_workspace_preserved:true,independent_drafts:true,phone_and_tablet_same_tab:true}));
} finally { await browser.close(); await test.close(); }
