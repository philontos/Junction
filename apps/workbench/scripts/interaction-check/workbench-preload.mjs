import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, cloud: true, portal: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
try {
  // Represent an allowed loopback probe with no matching local device. Network
  // denial is tested separately; headless Chrome cannot answer a permission UI.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1'); localStorage.setItem('lang','zh');
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => ['loopback-network','local-network-access'].includes(descriptor.name)
      ? Promise.resolve({state:'granted'}) : query(descriptor);
  ` });
  const measurements = [];
  for (const width of [390, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 760 });
    await cdp.send('Page.navigate', { url: test.url + '/contexts' });
    await wait("!document.getElementById('context-space').hidden && !!sessionStorage.getItem('junction-workbench-preload')");
    assert.equal(await cdp.evaluate("document.getElementById('workspace-entry').hidden"), true, 'warming keeps Context visible');
    assert.equal(await cdp.evaluate("typeof connect"), 'undefined', 'warming does not execute the workbench');
    assert.equal(test.writes.length, 0, 'no model/terminal input during warming');
    const destination = '/workspace/' + test.deviceId + '/';
    assert.equal(await cdp.evaluate("new URL(document.getElementById('workbench-nav').href).pathname"), destination);
    assert.ok(test.requests.some(r => r.path === '/vendor/xterm.js'), 'classic terminal assets are warmed');
    const count = path => test.requests.filter(r => r.path === path).length;
    const lists = ['repos', 'hosts', 'tasks'].map(name => '/nodes/' + test.deviceId + '/api/' + name);
    const before = lists.map(count), probes = count('/local/identity'), navigation = test.requests.length;
    const start = Date.now();
    await cdp.evaluate("document.getElementById('workbench-nav').click();true");
    await wait("typeof connect === 'function' && document.querySelectorAll('.task').length > 0 && getComputedStyle(document.getElementById('boot')).opacity === '0'");
    const elapsed = Date.now() - start;
    assert.equal(await cdp.evaluate('location.pathname'), destination);
    assert.deepEqual(lists.map(count), before, 'entry consumes the warmed lists instead of fetching them again');
    assert.equal(count('/local/identity'), probes, 'routing discovery is reused across documents');
    const docs = test.requests.slice(navigation).filter(r => r.path === '/workbench' || r.path.startsWith('/workspace/'));
    assert.deepEqual(docs.map(r => r.path), [destination], 'only the destination document is opened');
    assert.equal(await cdp.evaluate("sessionStorage.getItem('junction-workbench-preload')"), null);
    const timeOrigin = await cdp.evaluate('performance.timeOrigin');
    await cdp.evaluate("document.getElementById('junction-nav').click();document.getElementById('workbench-nav').click();true");
    assert.equal(await cdp.evaluate('performance.timeOrigin'), timeOrigin, 'subsequent tabs stay in the same document');
    await fs.mkdir('.local/interaction-check', { recursive: true });
    await fs.writeFile(`.local/interaction-check/workbench-preload-${width}.png`, Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
    measurements.push({ width, elapsed_ms: elapsed, duplicate_list_requests: 0, intermediate_documents: 0 });
  }
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ preloaded_entry: measurements }));
} finally { await browser.close(); await test.close(); }
