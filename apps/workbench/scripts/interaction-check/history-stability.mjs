// Cross many unmeasured rows with native input and NO incoming output. Checking
// scrollTop alone misses the frame where spacers move the text under the reader.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';

const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function check(mobile) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1440, height: mobile ? 844 : 900, deviceScaleFactor: 1, mobile });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('.ag-scroll')?.textContent.includes('Message 4999')");
  // Start after the initial 12 + 36-row warm-up. A prepend during the trace
  // changes numeric scrollTop even when the same visible row stays anchored.
  await wait("document.querySelector('[data-item=item-4999]')?.dataset.row === '47'");
  await pause(200);
  const box = await cdp.evaluate(`(() => {
    const v = document.querySelector('.ag-scroll');
    window.framesSeen = []; window.tracing = true;
    const tick = () => {
      if (!window.tracing) return;
      const top = v.getBoundingClientRect().top;
      framesSeen.push({ scroll: v.scrollTop, rows: [...v.querySelectorAll('[data-item]')].map(row => {
        const rect = row.getBoundingClientRect(); return { id: row.dataset.item, top: rect.top - top, bottom: rect.bottom - top };
      }).filter(row => row.bottom > 0 && row.top < v.clientHeight) });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick); return v.getBoundingClientRect().toJSON();
  })()`);
  const x = box.x + box.width / 2;
  if (mobile) {
    for (let gesture = 0; gesture < 7; gesture++) {
      const y = box.y + 40;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let step = 1; step <= 14; step++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + step * 22 }] });
        await pause(25);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await pause(160);
    }
  } else {
    for (let step = 0; step < 36; step++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y: box.y + box.height / 2, deltaX: 0, deltaY: -60 });
      await pause(25);
    }
  }
  await pause(400);
  const frames = await cdp.evaluate('window.tracing=false;framesSeen');
  const reversals = [];
  for (let i = 1; i < frames.length; i++) {
    const previous = new Map(frames[i - 1].rows.map(row => [row.id, row]));
    for (const row of frames[i].rows) {
      const old = previous.get(row.id);
      if (old && row.top < old.top - 1) { reversals.push({ frame: i, id: row.id, delta: row.top - old.top }); break; }
    }
  }
  assert.ok(frames[0].scroll - frames.at(-1).scroll > 1600, 'gesture crosses the overscan into previously unmeasured history');
  assert.deepEqual(reversals, [], `${mobile ? 'touch' : 'wheel'}: static text must never move against the reading gesture`);
  assert.equal(await cdp.evaluate("document.querySelector('.ag-jump').hidden"), false, 'reading history remains paused');
  const held = frames.at(-1);
  await pause(350);
  const current = await cdp.evaluate(`(() => { const v=document.querySelector('.ag-scroll'); const row=v.querySelector('[data-item="${held.rows[0].id}"]'); return row.getBoundingClientRect().top-v.getBoundingClientRect().top; })()`);
  assert.ok(Math.abs(current - held.rows[0].top) <= 1, 'static reading position stays still after the gesture');
  console.log(`${mobile ? 'mobile touch' : 'desktop wheel'}: ${frames.length} frames, no reverse movement or idle drift`);
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await check(false); await check(true);
  assert.deepEqual(browser.errors, []);
} finally { await browser.close(); await test.close(); }
