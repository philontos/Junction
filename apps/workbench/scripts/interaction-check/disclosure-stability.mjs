// Synthetic conversation only: measure painted heading positions, not tmux/Agent state.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const output = '.local/interaction-check';
const shot = async name => fs.writeFile(`${output}/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
try {
  await fs.mkdir(output, { recursive: true });
  for (let i = 0; i < 5; i++) test.agent.item(48, { id: 'disclosure-' + i, turnId: 'disclosures', kind: i === 1 ? 'thinking' : 'tool',
    nativeType: i === 1 ? 'reasoning' : 'commandExecution', title: i === 1 ? '思考' : '执行命令',
    text: i === 1 ? '核对改动与交互结果。' : 'npm run test:mobile-experience', detail: '浏览器验证记录：保持内容位置与原生输入。\n'.repeat(80) });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');localStorage.setItem('lang','zh')" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=disclosure-4]')");
  for (const width of [320,390,1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 760 });
    await pause(180);
    await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true");
    await pause(150);
    for (const theme of ['light','dark']) {
      await cdp.evaluate(`Theme.set(${JSON.stringify(theme)});true`);
      const result = await cdp.evaluate(`(async () => {
        const v=document.querySelector('.ag-session:not([hidden]) .ag-scroll');
        const row=()=>v.querySelector('[data-item=disclosure-4]');
        const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
        const summary=()=>row().querySelector('summary');
        document.querySelector('.ag-jump').click();await frame();
        const before=summary().getBoundingClientRect().top;
        summary().click();
        const openedImmediately=!!row().querySelector('.rd-blk-content');
        const opening=[]; for(let i=0;i<6;i++){await frame();opening.push(summary().getBoundingClientRect().top);}
        // Scroll to read the expanded body, then collapse near the end of history.
        // The document must not clamp the clicked heading down by the body height.
        v.scrollTop=v.scrollHeight;await frame();await frame();
        const expanded=summary().getBoundingClientRect().top;
        summary().focus({preventScroll:true});summary().click();
        const closing=[];for(let i=0;i<6;i++){await frame();closing.push(summary().getBoundingClientRect().top);}
        const paused=!document.querySelector('.ag-jump').hidden;
        const focusKept=document.activeElement===summary();
        document.querySelector('.ag-jump').click();await frame();await frame();
        const latest=v.scrollHeight-v.scrollTop-v.clientHeight;
        const visibleEnd=v.getBoundingClientRect().bottom-row().getBoundingClientRect().bottom;
        const back=document.getElementById('term-back');
        return {before,opening,expanded,closing,openedImmediately,paused,focusKept,latest,visibleEnd,
          back:{visible:!!back.getClientRects().length,icons:back.querySelectorAll('.j-icon').length,
            pseudo:getComputedStyle(back,'::before').content,width:back.getBoundingClientRect().width}};
      })()`);
      assert.equal(result.openedImmediately,true,'no empty opening frame');
      assert.ok(result.opening.every(y=>Math.abs(y-result.before)<=1), 'opening holds the clicked heading: '+JSON.stringify(result));
      assert.ok(result.closing.every(y=>Math.abs(y-result.expanded)<=1), 'collapse at the end holds the clicked heading: '+JSON.stringify(result));
      assert.equal(result.paused,true); assert.equal(result.focusKept,true);
      assert.ok(result.latest<=1 && result.visibleEnd<30, 'Latest clears retained reading space');
      if(width<=760){assert.equal(result.back.icons,1);assert.equal(result.back.pseudo,'none');assert.ok(result.back.width>=44);}
      else assert.equal(result.back.visible,false);
      if(width!==320) await shot(`compact-transcript-${width}-${theme}`);
    }
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await pause(150);
  await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true");
  await pause(180);
  await cdp.evaluate("document.querySelector('[data-item=disclosure-4] summary').click();true");
  await pause(100);
  await cdp.evaluate("document.querySelector('[data-item=disclosure-4] .rd-blk-content').scrollTop=90;true");await pause(100);
  test.agent.delta(48,'disclosure-4','新输出\n'.repeat(20),'detail');
  await pause(1200);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=disclosure-4] .rd-blk-content').scrollTop"),90);
  await shot('compact-transcript-expanded');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({stable_opening:true,stable_collapse_at_end:true,native_focus_retained:true,latest_clears_space:true,single_back_icon:true,streamed_inner_scroll:true,widths:[320,390,1440],themes:['light','dark']}));
} catch(error){ await shot('disclosure-failure'); throw error; }
finally { await browser.close(); await test.close(); }
