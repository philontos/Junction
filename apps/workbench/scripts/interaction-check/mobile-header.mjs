import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, cloud: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser, pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const point = selector => cdp.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
const touch = async p => {
  await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[p] });
  await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
  await pause(80);
};
const mouse = async p => {
  await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed',button:'left',clickCount:1,...p });
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased',button:'left',clickCount:1,...p });
  await pause(80);
};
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
  assert.equal(await cdp.evaluate("document.querySelector('.primary-nav > a').id"),
    await cdp.evaluate("document.getElementById('junction-nav') ? 'junction-nav' : 'context-nav'"), 'default Context tab is first');
  assert.equal(g.overflow, false);
  assert.ok(g.header.height <= 60, 'one compact header row');
  assert.ok(Math.abs(g.nav.bottom - 844) <= 1, 'primary navigation stays at the bottom');
  assert.ok(g.body.bottom <= g.nav.y + 1, 'content ends above the tabs instead of being covered');
  assert.ok(g.nav.height >= 44 && g.device.height >= 44, 'touch targets remain usable');
  assert.ok(g.body.width >= g.width - 1, 'no navigation column takes content width');
  if (g.width <= 390) assert.equal(g.namesTruncated, true, 'long device names truncate inside their slot');
  if (await cdp.evaluate("!!document.querySelector('.mh-local')")) {
    assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('.mh-local')).display"), 'none', 'no standalone task title/action row');
    assert.ok(await cdp.evaluate("document.querySelector('#m-list > .grp').getBoundingClientRect().top-document.querySelector('body > header').getBoundingClientRect().bottom<=16"), 'content begins directly below the top bar');
    assert.equal(await cdp.evaluate("[...document.querySelectorAll('.grp-shells.is-empty')].every(n=>getComputedStyle(n).display==='none')"), true);
  }
}
// The OS status bar is outside a browser screenshot. Check the color supplied to
// it against actual rendered pixels in the safe area and content edge instead.
async function pixel(x, y) {
  const { data } = await cdp.send('Page.captureScreenshot', { clip: { x, y, width: 1, height: 1, scale: 1 } });
  return cdp.evaluate(`new Promise(resolve => {
    const image = new Image(); image.onload = () => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      resolve([...context.getImageData(0, 0, 1, 1).data].slice(0, 3));
    }; image.src = 'data:image/png;base64,${data}';
  })`);
}
async function checkImmersiveChrome(surface) {
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
  const check = async label => {
    await pause(80);
    const chrome = await cdp.evaluate('document.querySelector(\'meta[name="theme-color"]\').content');
    assert.match(chrome, /^#[a-f\d]{6}$/i, 'browser chrome uses an opaque sRGB color');
    const expected = chrome.slice(1).match(/../g).map(channel => parseInt(channel, 16));
    const safeArea = await pixel(2, 10), content = await pixel(2, 400);
    for (const [name, actual] of [['safe area', safeArea], ['content', content]]) {
      assert.ok(actual.every((channel, i) => Math.abs(channel - expected[i]) <= 1),
        `${surface} ${label}: ${name} ${actual} must match status bar ${expected}`);
    }
  };
  for (const theme of ['light', 'dark']) {
    await cdp.evaluate(`Theme.set('${theme}');true`);
    await check(`${theme} closed`);
    await touch(await point('.app-menu > summary'));
    await check(`${theme} open`);
    await cdp.evaluate(`Theme.set('${theme === 'light' ? 'dark' : 'light'}');true`);
    await check('theme changes with menu open');
    await fs.writeFile(`.local/interaction-check/${surface}-immersive-${theme}.png`, Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
    await touch({x:2,y:400});
    await check('outside dismissal');
    await touch(await point('.cloud-current'));
    await check('device menu open');
    await touch(await point('.app-menu > summary'));
    await check('switch menus');
    await cdp.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await check('Escape dismissal');
  }
  await touch(await point('.app-menu > summary'));
  await resize(1440);
  assert.equal(await cdp.evaluate('document.querySelector(\'meta[name="theme-color"]\').content'),
    await cdp.evaluate('getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()'), 'resizing clears the menu tint');
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } });
  await resize(390);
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
  await cdp.evaluate('window.menuTaskActivations=[];window.originalConnect=connect;window.connect=id=>menuTaskActivations.push(id);true');
  const taskPoint=await cdp.evaluate("(()=>{const r=document.querySelector('.task.clickable').getBoundingClientRect();return {x:r.left+12,y:r.top+r.height/2}})()");
  assert.equal(await cdp.evaluate(`document.elementFromPoint(${taskPoint.x},${taskPoint.y}).className`),'header-menu-backdrop');
  const listTop=await cdp.evaluate("document.getElementById('m-list').scrollTop");
  await cdp.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:30,y:700}]});
  await cdp.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{x:30,y:550}]});
  await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
  assert.equal(await cdp.evaluate("document.getElementById('m-list').scrollTop"),listTop,'backdrop gestures do not scroll the task list');
  await touch(taskPoint);
  assert.equal(await cdp.evaluate("document.querySelector('.app-menu').open"),false,'outside touch closes the menu');
  assert.deepEqual(await cdp.evaluate('menuTaskActivations'),[],'dismissal does not activate the task underneath');
  await touch(taskPoint);
  assert.equal(await cdp.evaluate('menuTaskActivations.length'),1,'the next deliberate touch can activate the task');
  await cdp.evaluate('window.connect=originalConnect;true');
  await touch(await point('.app-menu > summary'));
  const localHost = (await (await fetch(test.url+'/api/hosts')).json()).find(host=>host.kind==='local');
  await cdp.evaluate("window.repoTarget=null;window.originalRepoModal=openRepoModal;window.openRepoModal=id=>{repoTarget=id;originalRepoModal(id)};true");
  await touch(await point('#app-add-repo'));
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
  await mouse(await point('.cloud-current'));
  await mouse(await point('#junction-nav'));
  assert.equal(await cdp.evaluate("document.querySelector('.cloud-switcher').open"),false,'desktop device backdrop dismisses');
  assert.equal(await cdp.evaluate("document.querySelector('.workspace-surfaces').dataset.view"),'workbench','desktop outside click does not switch views');
  await resize(390); await checkMobile();
  await checkImmersiveChrome('workbench');
  await cdp.evaluate('connect(48);true');
  await wait("document.body.classList.contains('view-terminal')");
  assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('.primary-nav')).display"), 'none', 'task detail gives the full height to the conversation');
  await cdp.evaluate('mobileBack();true');
  await wait("!document.body.classList.contains('view-terminal')");
  await checkMobile();
  // The account/Context portal uses the same compact header, including hidden
  // account state and original navigation handlers after moving its controls.
  await cdp.send('Page.navigate', { url: test.url + '/contexts' });
  await wait("!document.getElementById('primary-nav').hidden && !document.getElementById('portal-device-switcher').hidden && document.getElementById('portal-device-name').textContent.includes('Wangde')");
  await checkMobile();
  await cdp.evaluate("document.querySelector('.app-menu > summary').click();true"); await pause(100);
  assert.equal(await cdp.evaluate("document.getElementById('logout').getBoundingClientRect().height>=44"), true);
  await fs.writeFile('.local/interaction-check/mobile-context-header.png', Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
  const portalOrigin=await cdp.evaluate('performance.timeOrigin');
  const searchPoint=await cdp.evaluate("(()=>{const r=document.getElementById('jx-search').getBoundingClientRect();return {x:r.left+8,y:r.top+r.height/2}})()");
  assert.equal(await cdp.evaluate(`document.elementFromPoint(${searchPoint.x},${searchPoint.y}).className`),
    'header-menu-backdrop', 'the Context collection stays under the menu backdrop');
  await touch(searchPoint);
  assert.equal(await cdp.evaluate("document.activeElement.id==='jx-search'"), false, 'dismissal cannot focus the covered search input');
  await touch(await point('.app-menu > summary'));
  await touch(await point('#workbench-nav'));
  assert.equal(await cdp.evaluate("document.querySelector('.app-menu').open"),false);
  assert.equal(await cdp.evaluate('performance.timeOrigin'),portalOrigin,'portal dismissal does not navigate');
  assert.equal(await cdp.evaluate('location.pathname'),'/contexts');
  await touch(await point('.app-menu > summary'));
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await cdp.evaluate("document.querySelector('.app-menu').open"),false,'Escape still dismisses');
  await checkImmersiveChrome('context');
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ mobile_one_row:true,full_width_content:true,navigation_preserved:true,reload:true,desktop_restored:true,cloud_portal:true,outside_touch_consumed:true,backdrop_scroll_blocked:true,inside_actions:true,desktop_device_dismissal:true,immersive_chrome:true,widths:[320,390,760,1440] }));
} finally { await browser.close(); await test.close(); }
