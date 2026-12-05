import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, cloud: true, portal: true, built: true, probeDelay: 2500, documentDelay: 400, installation: { status:'succeeded', step:'complete', issue:'none' } });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const destination = '/workspace/' + test.deviceId + '/';
const lists = ['repos', 'hosts', 'tasks'].map(name => '/nodes/' + test.deviceId + '/api/' + name);
const count = path => test.requests.filter(r => r.path === path).length;
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
const mobileTabs = () => cdp.evaluate(`(() => {
  const rect = node => { const r=node.getBoundingClientRect();return [r.x,r.y,r.width,r.height]; };
  const nav=document.querySelector('.primary-nav');
  return { nav:rect(nav), padding:getComputedStyle(nav).padding,
    tabs:[...nav.children].map(link=>({ rect:rect(link),padding:getComputedStyle(link).padding,
      icon:rect(link.querySelector('.j-icon')),
      labels:[...link.querySelectorAll('.primary-nav-label,.mobile-nav-label')].filter(n=>n.getBoundingClientRect().height>0).map(rect) })) };
})()`);
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1'); localStorage.setItem('lang','zh');
    localStorage.setItem('switchyard-local-device:fixture-user',JSON.stringify({device:${JSON.stringify(test.deviceId)},origin:location.origin}));
    window.localPermissionQueries=0;
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => ['loopback-network','local-network-access'].includes(descriptor.name)
      ? (window.localPermissionQueries++,Promise.resolve({state:'denied'})) : query(descriptor);
  ` });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline:false, latency:120, downloadThroughput:750000, uploadThroughput:500000 });
  const measurements = [];
  for (const [name,width,immediate,fail] of [['phone-warm',390,false,false],['desktop-unified',1440,false,false],['phone-immediate',320,true,false],['desktop-immediate',1440,true,false],['partial-warmup',390,false,true]]) {
    await cdp.send('Network.setUserAgentOverride', { userAgent:width<760?iphone:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0', platform:width<760?'iPhone':'MacIntel' });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height:844, deviceScaleFactor:1, mobile:width<760 });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top:width===390?47:0, bottom:width===390?34:0 } });
    await cdp.send('Network.clearBrowserCache');
    if(measurements.length) await cdp.evaluate("sessionStorage.clear();true");
    if(fail)test.failNextList('hosts');
    const priorProbes=count('/local/identity'), navigationStart=test.requests.length;
    await cdp.send('Page.navigate', {url:test.url+'/contexts'});
    await wait("!document.getElementById('context-space').hidden && !document.getElementById('primary-nav').hidden");
    if(!immediate) {
      await wait(`JSON.parse(sessionStorage.getItem('junction-workbench-preload'))?.data['/api/tasks']`);
      await wait(`new URL(document.getElementById('workbench-nav').href).pathname===${JSON.stringify(destination)}`);
      // Wait for actual resource completion, not merely inserted preload links.
      await wait("[...document.querySelectorAll('link[rel=modulepreload]')].every(l=>performance.getEntriesByName(l.href).some(r=>r.responseEnd>0))");
    }
    assert.equal(await cdp.evaluate("typeof connect"),'undefined','warming never executes the workbench');
    assert.equal(test.writes.length,0);
    if(width<760) {
      assert.equal(await cdp.evaluate("document.querySelector('.primary-nav > a').id"),'context-nav');
      assert.match(await cdp.evaluate("document.querySelector('meta[name=viewport]').content"), /viewport-fit=cover/, 'landing uses the same edge-to-edge safe-area layout as tasks');
      assert.equal(count('/local/identity'),priorProbes,'phone skips desktop loopback discovery even when permission is denied');
    }
    const landingTabs = width<760 ? await mobileTabs() : null;
    const before=lists.map(count), navigation=test.requests.length, start=Date.now();
    const feedback=await cdp.evaluate(`(() => { document.getElementById('workbench-nav').click();return {
      selected:document.getElementById('workbench-nav').getAttribute('aria-current'),
      visible:!document.getElementById('workspace-entry').hidden,
      message:document.getElementById('workspace-entry-status').textContent
    }; })()`);
    assert.equal(feedback.selected,'page'); assert.equal(feedback.visible,true); assert.match(feedback.message,/正在打开/);
    await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0 && document.querySelector('.workspace-surfaces').dataset.loading==='false'");
    const elapsed=Date.now()-start;
    assert.equal(await cdp.evaluate('location.pathname'),destination);
    if(landingTabs) assert.deepEqual(await mobileTabs(),landingTabs,'landing and the first Tasks visit have identical tab/icon/label geometry');
    if(!immediate && !fail) assert.deepEqual(lists.map(count),before,'ready lists are consumed without repeating requests');
    if(fail) {
      assert.equal(count(lists[0]),before[0]); assert.equal(count(lists[2]),before[2]);
      assert.equal(count(lists[1]),before[1]+1,'only the failed host list retries');
    }
    const docs=test.requests.slice(navigation).filter(r=>r.path==='/workbench'||r.path.startsWith('/workspace/'));
    assert.deepEqual(docs.map(r=>r.path),[destination]);
    if(!immediate) assert.deepEqual(test.requests.slice(navigation).filter(r=>r.path.startsWith('/built/')).map(r=>r.path),[],'hashed preloaded code is reused across documents');
    assert.equal(count('/local/identity'),priorProbes,'all devices skip retired loopback discovery despite saved identity and advertised origins');
    assert.equal(await cdp.evaluate('window.localPermissionQueries'),0);
    assert.equal(await cdp.evaluate("sessionStorage.getItem('junction-workbench-preload')"),null);
    const origin=await cdp.evaluate('performance.timeOrigin');
    await cdp.evaluate("document.getElementById('junction-nav').click();true");
    if(landingTabs) assert.deepEqual(await mobileTabs(),landingTabs,'returning to Context keeps the same bottom tabs');
    await cdp.evaluate("document.getElementById('workbench-nav').click();true");
    if(landingTabs) assert.deepEqual(await mobileTabs(),landingTabs,'repeated Tasks visits keep the same bottom tabs');
    assert.equal(await cdp.evaluate('performance.timeOrigin'),origin,'later tabs never reload');
    await fs.mkdir('.local/interaction-check',{recursive:true});
    await fs.writeFile(`.local/interaction-check/workbench-preload-${name}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
    measurements.push({scenario:name,elapsed_ms:elapsed,initial_requests:test.requests.slice(navigationStart,navigation).length,entry_script_requests:test.requests.slice(navigation).filter(r=>r.path.startsWith('/built/')).length});
  }
  // Installation completion no longer depends on local-workspace/1, even with
  // an old local preference. Exercise the actual dialog and automatic entry.
  await cdp.evaluate("sessionStorage.setItem('switchyard-install:fixture-user','fixture-install');true");
  const installationStart=test.requests.length;
  await cdp.send('Page.navigate',{url:test.url+'/devices'});
  await wait(`location.pathname===${JSON.stringify(destination)} && typeof connect==='function'`);
  assert.equal(await cdp.evaluate("sessionStorage.getItem('switchyard-install:fixture-user')"),null);
  assert.ok(test.requests.slice(installationStart).some(r=>r.path==='/hub/installations/fixture-install'));
  assert.ok(!test.requests.some(r=>r.path.startsWith('/local/') || r.path.endsWith('/local-access')),'normal navigation never enters local auth or discovery');
  assert.equal(test.writes.length,0,'navigation never executes a task');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({preloaded_entry:measurements,mobile_tabs_stable:true,safe_area_bottom:[0,34]}));
} finally { await browser.close(); await test.close(); }
