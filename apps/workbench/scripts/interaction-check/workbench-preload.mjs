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
  for (const [name,width,fail] of [['phone',390,false],['desktop',1440,false],['small-phone',320,false],['partial-warmup',390,true]]) {
    await cdp.send('Network.setUserAgentOverride', { userAgent:width<760?iphone:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0', platform:width<760?'iPhone':'MacIntel' });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height:844, deviceScaleFactor:1, mobile:width<760 });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top:width===390?47:0, bottom:width===390?34:0 } });
    await cdp.send('Network.clearBrowserCache');
    if(measurements.length) await cdp.evaluate("sessionStorage.clear();true");
    if(fail)test.failNextList('hosts');
    const priorProbes=count('/local/identity');
    const before=lists.map(count), navigation=test.requests.length, start=Date.now();
    await cdp.send('Page.navigate', {url:test.url+'/'});
    await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0 && document.querySelector('.workspace-surfaces').dataset.loading==='false'");
    const elapsed=Date.now()-start;
    assert.equal(await cdp.evaluate('location.pathname'),destination);
    assert.equal(test.writes.length,0,'landing never executes a task');
    if(width<760) {
      assert.equal(await cdp.evaluate("!!document.querySelector('.primary-nav')"),false);
      assert.match(await cdp.evaluate("document.querySelector('meta[name=viewport]').content"), /viewport-fit=cover/);
    }
    for(let i=0;i<lists.length;i++)assert.equal(count(lists[i])-before[i],fail && i===1?2:1,'warm lists are consumed once; only a failed list retries');
    assert.equal(count('/local/identity'),priorProbes,'entry ignores retired loopback preferences');
    assert.equal(await cdp.evaluate('window.localPermissionQueries'),0);
    assert.equal(await cdp.evaluate("sessionStorage.getItem('junction-workbench-preload')"),null);
    const docs=test.requests.slice(navigation).filter(r=>r.path==='/workbench'||r.path.startsWith('/workspace/'));
    assert.deepEqual(docs.map(r=>r.path),[destination]);
    const modules=test.requests.slice(navigation).filter(r=>r.path.startsWith('/built/')).map(r=>r.path);
    assert.equal(new Set(modules).size,modules.length,'content-addressed modules are not downloaded twice across entry');
    const origin=await cdp.evaluate('performance.timeOrigin');
    await cdp.evaluate("document.querySelector('header .brand').click();true");
    assert.equal(await cdp.evaluate('performance.timeOrigin'),origin,'home retains the current workspace');
    await fs.mkdir('.local/interaction-check',{recursive:true});
    await fs.writeFile(`.local/interaction-check/workbench-preload-${name}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
    const terminalAssets = test.requests.slice(navigation).filter(r=>/\/vendor\/(xterm|addon-)/.test(r.path));
    assert.equal(terminalAssets.length, 0, 'conversation shell never loads terminal scripts or styles');
    measurements.push({scenario:name,elapsed_ms:elapsed,entry_script_requests:test.requests.slice(navigation).filter(r=>r.path.startsWith('/built/')).length,terminal_asset_requests:terminalAssets.length});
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
  console.log(JSON.stringify({preloaded_entry:measurements,workspace_entry:true,safe_area_bottom:[0,34]}));
} finally { await browser.close(); await test.close(); }
