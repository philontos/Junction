import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, cloud: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser, pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const resize = async width => {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 760 });
  await pause(150);
};
const geometry = () => cdp.evaluate(`(() => {
  const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
  return { width: innerWidth, header: rect('body > header'), nav: rect('.primary-nav'),
    device: rect('.cloud-current'), body: rect('.product-layout'),
    overflow: document.documentElement.scrollWidth > innerWidth,
    namesTruncated: document.querySelector('.cloud-current-name').scrollWidth > document.querySelector('.cloud-current-name').clientWidth };
})()`);
async function checkMobile() {
  const g = await geometry();
  assert.equal(g.overflow, false);
  assert.ok(g.header.height <= 60, 'one compact header row');
  assert.ok(Math.abs(g.nav.y - g.device.y) <= 1, 'navigation shares the device row');
  assert.ok(g.nav.height >= 44 && g.device.height >= 44, 'touch targets remain usable');
  assert.ok(g.body.width >= g.width - 1, 'no navigation column takes content width');
  if (g.width <= 390) assert.equal(g.namesTruncated, true, 'long device names truncate inside their slot');
  if (await cdp.evaluate("!!document.querySelector('.mh-local')")) {
    assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('.mh-local')).display"), 'none', 'no standalone task title/action row');
    assert.ok(await cdp.evaluate("document.querySelector('#m-list > .grp').getBoundingClientRect().top-document.querySelector('body > header').getBoundingClientRect().bottom<=16"), 'content begins directly below the top bar');
    assert.equal(await cdp.evaluate("[...document.querySelectorAll('.grp-shells.is-empty')].every(n=>getComputedStyle(n).display==='none')"), true);
  }
}
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');localStorage.setItem('lang','zh')" });
  await resize(390); await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  for (const width of [320,390,760]) { await resize(width); await checkMobile(); }
  await resize(390);
  await cdp.evaluate("window.headerIdentity=document.querySelector('.wrap');document.getElementById('junction-nav').click();true");
  assert.equal(await cdp.evaluate("document.querySelector('.workspace-surfaces').dataset.view"), 'contexts');
  await cdp.evaluate("document.getElementById('workbench-nav').click();true");
  assert.equal(await cdp.evaluate("headerIdentity===document.querySelector('.wrap')"), true, 'navigation preserves the workbench');
  await cdp.evaluate("document.querySelector('.cloud-current').click();true"); await pause(100);
  await cdp.evaluate("document.querySelector('.app-menu > summary').click();true"); await pause(100);
  assert.equal(await cdp.evaluate("document.querySelector('.cloud-switcher').open"), false, 'menus do not overlap');
  assert.equal(await cdp.evaluate("document.getElementById('app-add-repo').hidden || document.getElementById('app-add-repo').disabled"), false);
  await fs.mkdir('.local/interaction-check', { recursive: true });
  await fs.writeFile('.local/interaction-check/mobile-header-menu.png', Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  const localHost = (await (await fetch(test.url+'/api/hosts')).json()).find(host=>host.kind==='local');
  await cdp.evaluate("window.repoTarget=null;window.originalRepoModal=openRepoModal;window.openRepoModal=id=>{repoTarget=id;originalRepoModal(id)};document.getElementById('app-add-repo').click();true");
  assert.equal(await cdp.evaluate('repoTarget'), localHost.id, 'add repository uses the selected owning machine');
  assert.equal(await cdp.evaluate("getComputedStyle(document.getElementById('repo-modal')).display"), 'flex');
  await cdp.evaluate("closeRepoModal();window.repoTask=null;window.originalTaskModal=openTaskModal;window.openTaskModal=id=>{repoTask=id};document.querySelector('.repo-head .grp-act').click();true");
  assert.ok(await cdp.evaluate('Number.isInteger(repoTask)&&repoTask>0'), 'the repository plus creates a task scoped to that repository');
  await cdp.evaluate("window.openTaskModal=originalTaskModal;document.querySelector('.app-menu > summary').click();true");
  const time = await cdp.evaluate('performance.timeOrigin');
  await cdp.evaluate("document.querySelector('.app-reload').click();true"); await pause(300);
  await wait(`performance.timeOrigin!==${time} && typeof connect==='function' && document.querySelectorAll('.task').length>0`);
  await checkMobile();
  await fs.writeFile('.local/interaction-check/mobile-header.png', Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  await resize(1440);
  assert.equal(await cdp.evaluate("document.querySelector('.primary-nav').parentElement.className"), 'product-layout');
  assert.equal(await cdp.evaluate("document.getElementById('theme-toggle').parentElement.tagName"), 'HEADER');
  assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('.app-menu')).display"), 'none');
  assert.notEqual(await cdp.evaluate("getComputedStyle(document.querySelector('.mh-local')).display"), 'none', 'desktop keeps its task toolbar');
  await resize(390); await checkMobile();
  // The account/Context portal uses the same compact header, including hidden
  // account state and original navigation handlers after moving its controls.
  await cdp.send('Page.navigate', { url: test.url + '/contexts' });
  await wait("!document.getElementById('primary-nav').hidden && !document.getElementById('portal-device-switcher').hidden && document.getElementById('portal-device-name').textContent.includes('Wangde')");
  await checkMobile();
  await cdp.evaluate("document.querySelector('.app-menu > summary').click();true"); await pause(100);
  assert.equal(await cdp.evaluate("document.getElementById('logout').getBoundingClientRect().height>=44"), true);
  await fs.writeFile('.local/interaction-check/mobile-context-header.png', Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ mobile_one_row:true,full_width_content:true,navigation_preserved:true,reload:true,desktop_restored:true,cloud_portal:true,widths:[320,390,760,1440] }));
} finally { await browser.close(); await test.close(); }
