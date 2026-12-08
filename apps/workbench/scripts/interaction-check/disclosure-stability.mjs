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
        const opening=[],openingHeights=[];for(let i=0;i<18;i++){await frame();opening.push(summary().getBoundingClientRect().top);openingHeights.push(row().getBoundingClientRect().height);}
        // Scroll to read the expanded body, then collapse near the end of history.
        // The document must not clamp the clicked heading down by the body height.
        v.scrollTop=v.scrollHeight;await frame();await frame();
        const expanded=summary().getBoundingClientRect().top;
        const expandedHeight=row().getBoundingClientRect().height;
        summary().focus({preventScroll:true});summary().click();
        const closing=[],closingHeights=[];for(let i=0;i<18;i++){await frame();closing.push(summary().getBoundingClientRect().top);closingHeights.push(row().getBoundingClientRect().height);}
        const closed=!row().querySelector('details').open;
        const paused=!document.querySelector('.ag-jump').hidden;
        const focusKept=document.activeElement===summary();
        document.querySelector('.ag-jump').click();await frame();await frame();
        const latest=v.scrollHeight-v.scrollTop-v.clientHeight;
        const visibleEnd=v.getBoundingClientRect().bottom-row().getBoundingClientRect().bottom;
        const back=document.getElementById('term-back');
        return {before,opening,openingHeights,expanded,expandedHeight,closing,closingHeights,closed,openedImmediately,paused,focusKept,latest,visibleEnd,
          back:{visible:!!back.getClientRects().length,icons:back.querySelectorAll('.j-icon').length,
            pseudo:getComputedStyle(back,'::before').content,width:back.getBoundingClientRect().width}};
      })()`);
      assert.equal(result.openedImmediately,true,'no empty opening frame');
      assert.ok(result.opening.every(y=>Math.abs(y-result.before)<=1), 'opening holds the clicked heading: '+JSON.stringify(result));
      assert.ok(result.closing.every(y=>Math.abs(y-result.expanded)<=1), 'collapse at the end holds the clicked heading: '+JSON.stringify(result));
      assert.equal(result.closed,true,'the native disclosure is closed by the end of the short effect');
      for(const [direction,heights] of [[1,result.openingHeights],[-1,result.closingHeights]])
        assert.ok(heights.every((height,i)=>!i||direction*(height-heights[i-1])>=-.5),'height changes in one direction without a final flash');
      assert.ok(result.closingHeights.some(height=>height>result.closingHeights.at(-1)+2 && height<result.expandedHeight-2),'collapse has intermediate heights');
      assert.ok(result.closingHeights.slice(-5).every(height=>Math.abs(height-result.closingHeights.at(-1))<.5),'no slow settling after collapse');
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
  const rapid = await cdp.evaluate(`(async()=>{
    const details=document.querySelector('[data-item=disclosure-4] details'), summary=details.querySelector('summary');
    const pause=ms=>new Promise(r=>setTimeout(r,ms));
    summary.click();await pause(35);summary.click();await pause(35);summary.click();await pause(220);
    const top=summary.getBoundingClientRect().top, closed=!details.open;
    await pause(900);
    return {closed,drift:summary.getBoundingClientRect().top-top,animations:details.getAnimations().length};
  })()`);
  assert.deepEqual(rapid,{closed:true,drift:0,animations:0},'rapid reversal ends closed without idle drift or an attached effect');
  await cdp.evaluate("document.querySelector('[data-item=disclosure-4] summary').focus({preventScroll:true});true");
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await pause(220);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=disclosure-4] details').open"),true,'native keyboard activation opens the card');
  const wheel = await cdp.evaluate(`(()=>{
    const v=document.querySelector('.ag-scroll'),details=v.querySelector('[data-item=disclosure-4] details');
    details.querySelector('summary').click();const box=v.getBoundingClientRect();
    return {x:box.x+box.width/2,y:box.top+80,top:v.scrollTop};
  })()`);
  // Let the compositor update its hit-test regions after opening the body.
  await cdp.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:wheel.x,y:wheel.y,deltaX:0,deltaY:-80});
  await pause(250);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=disclosure-4] details').open"),false);
  const afterWheel=await cdp.evaluate("document.querySelector('.ag-scroll').scrollTop");
  assert.ok(afterWheel<wheel.top-10,'manual scrolling takes over from the disclosure effect: '+JSON.stringify({before:wheel.top,after:afterWheel}));
  await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.deepEqual(await cdp.evaluate(`(()=>{
    const details=document.querySelector('[data-item=disclosure-4] details'), summary=details.querySelector('summary');
    summary.click();const opened=details.open;summary.click();
    return {opened,closed:!details.open,animations:details.getAnimations().length,caret:getComputedStyle(summary.querySelector('.rd-caret')).transitionDuration};
  })()`),{opened:true,closed:true,animations:0,caret:'0s'},'reduced motion uses immediate native states');
  await cdp.send('Emulation.setEmulatedMedia',{features:[]});
  // A live output can replace a versioned row in the middle of the effect.
  // Exercise the real renderer and virtualizer without network timing races.
  const streaming = await cdp.evaluate(`(async()=>{
    const {createTranscriptView}=await import('/js/features/transcript-view.js');
    const {renderAgentRow}=await import('/js/features/agent-content.js');
    const wrap=document.createElement('div');wrap.style='position:fixed;inset:0;z-index:9999';document.body.append(wrap);
    const v=document.createElement('div');v.className='read-session';wrap.append(v);
    const row={id:'streaming-disclosure',kind:'tool',text:'Test command',detail:'Output\\n'.repeat(60),open:true,version:0};
    const rows=[{id:'before-disclosure',kind:'assistant',text:'Earlier output\\n\\n'.repeat(60)},row];
    const view=createTranscriptView(v,r=>renderAgentRow({target:{agent:'Claude'}},r),()=>{});
    const pause=ms=>new Promise(r=>setTimeout(r,ms));
    try{
      view.update(rows,true);await pause(200);
      const original=v.querySelector('[data-item=streaming-disclosure]');
      const top=original.getBoundingClientRect().top;original.querySelector('summary').click();await pause(40);
      const during=original.querySelector('details').getAnimations().some(a=>a.playState==='running');
      row.detail+='New output';row.version++;view.update(rows);await pause(220);
      const current=v.querySelector('[data-item=streaming-disclosure]');
      return {during,replaced:original!==current,closed:!current.querySelector('details').open,drift:current.getBoundingClientRect().top-top};
    }finally{view.dispose();wrap.remove();}
  })()`);
  assert.equal(streaming.during,true);assert.equal(streaming.replaced,true);assert.equal(streaming.closed,true);
  assert.ok(Math.abs(streaming.drift)<=1,'streamed replacement retains the intended state and heading: '+JSON.stringify(streaming));
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({stable_opening:true,stable_collapse_at_end:true,bounded_motion:true,rapid_reversal:true,reduced_motion:true,streamed_collapse:true,native_focus_retained:true,latest_clears_space:true,single_back_icon:true,streamed_inner_scroll:true,widths:[320,390,1440],themes:['light','dark']}));
} catch(error){ await shot('disclosure-failure'); throw error; }
finally { await browser.close(); await test.close(); }
