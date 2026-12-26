import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true });
const text = '正文中的长路径：' + '/workspace/' + 'long-directory-'.repeat(40) + '\n\n'
  + '```sh\ncommand ' + '--long-argument '.repeat(60) + '\n```\n\n'
  + '| 第一列 | 第二列 | 第三列 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n\n'
  + Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 段正文，应该只上下滚动。`).join('\n\n');
test.agent.replaceHistory(48, [{ id: 'wide-message', kind: 'assistant', text }]);
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  for (const width of [320, 390, 430, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 760 });
    await cdp.send('Page.navigate', { url: test.url });
    await wait("typeof connect==='function' && document.querySelector('.task')");
    await cdp.evaluate('closeOnboardingModal();connect(48);true');
    await wait("document.querySelector('[data-item=wide-message] .jx-code-block pre')");
    const layout = await cdp.evaluate(`(() => {
      const viewport = document.querySelector('.ag-session:not([hidden]) .ag-scroll');
      const code = viewport.querySelector('.jx-code-block pre'), table = viewport.querySelector('.jx-table-scroll');
      viewport.scrollTop = 0;
      code.scrollLeft = 100; table.scrollLeft = 80;
      return { page:document.documentElement.scrollWidth, width:innerWidth,
        viewport:viewport.clientWidth, content:viewport.scrollWidth,
        code:code.scrollLeft, table:table.scrollLeft };
    })()`);
    assert.ok(layout.page <= layout.width, 'page fits the viewport');
    assert.equal(layout.content, layout.viewport, `conversation must not pan horizontally at ${width}px: ${JSON.stringify(layout)}`);
    assert.ok(layout.code > 0, 'long code remains readable in its own scroller');
    if (width < 760) assert.ok(layout.table > 0, 'wide table keeps its own horizontal scroller');
    if (width === 390) {
      await pause(100);
      const box = await cdp.evaluate("document.querySelector('.ag-scroll').getBoundingClientRect().toJSON()");
      const x = box.x + 140, y = box.bottom - 60;
      await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{x,y}] });
      for (let i = 1; i <= 6; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type:'touchMove', touchPoints:[{x:x-i*4,y:y-i*30}] });
        await pause(20);
      }
      await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
      await pause(250);
      const scroll = await cdp.evaluate("(() => {const v=document.querySelector('.ag-scroll');return {x:v.scrollLeft,y:v.scrollTop};})()");
      assert.equal(scroll.x, 0, 'a diagonal vertical gesture never drifts sideways');
      assert.ok(scroll.y > 0, 'native vertical scrolling still works');
    }
  }
  assert.deepEqual(browser.errors, []);
  console.log('transcript: bounded width at 320/390/430/1440; independent code/table scrolling; vertical touch');
} finally { await browser.close(); await test.close(); }
