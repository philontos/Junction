// Browser acceptance uses only this fixture's terminals and clipboard stub.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const test = await fixture(), browser = await launchBrowser();
const { cdp, wait } = browser, latency = Number(process.env.INTERACTION_LATENCY_MS || 800);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async condition => { for (let i=0;i<300;i++) { if(condition())return; await pause(50); } throw Error('fixture timeout'); };
const shot = async name => fs.writeFileSync(`.local/interaction-check/${name}.png`,Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
const geometry = async selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
const wheel = async (dy, box) => cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:box.x+80,y:box.y+80,deltaX:0,deltaY:dy});
const mouse = async (type,x,y,buttons=0) => cdp.send('Input.dispatchMouseEvent',{type,x,y,button:type==='mouseMoved'?'none':'left',buttons,clickCount:1});
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:`
    localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');
    window.fixtureTerminals=[];let ctor;
    Object.defineProperty(window,'Terminal',{configurable:true,get:()=>ctor,set:C=>{ctor=new Proxy(C,{construct(T,args){const t=Reflect.construct(T,args);fixtureTerminals.push(t);return t;}});}});
    window.localCopy='';Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{localCopy=text;}}});
    window.original=()=>fixtureTerminals.find(t=>t.element?.parentElement?.classList.contains('term-pane')&&t.element.parentElement.dataset.task==='48');
    window.browsing=()=>fixtureTerminals.findLast(t=>t.element?.parentElement?.classList.contains('terminal-browse')&&t.element.parentElement.isConnected&&t.element.parentElement.style.visibility!=='hidden');
    window.topLine=()=>{const t=browsing();return t?.buffer.active.getLine(t.buffer.active.viewportY)?.translateToString(true)};
  `});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:test.url});
  await wait(`typeof connect==='function'&&document.querySelectorAll('.task').length>0`);
  await cdp.evaluate(`closeOnboardingModal();connect(48);true`);
  await until(()=>test.historyAcks>=1);
  assert.equal(test.historyWatches,1);
  let box=await geometry('.term-pane[data-task="48"] > .xterm .xterm-screen');
  const before=test.writes.length;
  await cdp.evaluate(`window.scrollStart=performance.now();window.scrollPaint=null;
    const observer=new MutationObserver(()=>{if(document.querySelector('.terminal-browse[data-kind="history"]')){
      requestAnimationFrame(()=>{scrollPaint=performance.now()-scrollStart;observer.disconnect()});}});
    observer.observe(document.querySelector('.term-pane[data-task="48"]'),{subtree:true,attributes:true});true`);
  await wheel(-160,box);
  await wait(`scrollPaint!==null`);
  const paint=await cdp.evaluate('scrollPaint'); assert.ok(paint<150,`local scroll painted in ${paint}ms`);
  assert.equal(test.writes.length,before,'a wheel is never a remote mouse command or arrow key');
  assert.match(await cdp.evaluate('topLine()'),/^Terminal \d{4} 中文😀/);
  await shot('desktop-terminal-browsing');
  // Fetch older pages into the immutable snapshot, preserving the visible row.
  await wheel(-1800,box); await until(()=>test.historyPages>=1);
  const anchor=await cdp.evaluate('topLine()');
  await pause(latency+300);
  assert.equal(await cdp.evaluate('topLine()'),anchor,'prepending history preserves the viewport anchor');
  assert.ok(await cdp.evaluate('browsing().buffer.active.length>300'));
  // Default dragging, without Option/Shift, creates a stable local selection.
  box=await geometry('.term-pane[data-task="48"] .terminal-browse .xterm-screen');
  const cell=await cdp.evaluate('({w:browsing().element.querySelector(".xterm-screen").getBoundingClientRect().width/browsing().cols,h:browsing().element.querySelector(".xterm-screen").getBoundingClientRect().height/browsing().rows})');
  const x=box.x+cell.w/2,y=box.y+cell.h*2.5;
  await mouse('mousePressed',x,y,1); await mouse('mouseMoved',x+cell.w*22,y,1); await mouse('mouseReleased',x+cell.w*22,y);
  await wait('localCopy.length>0');
  const selected=await cdp.evaluate('({text:browsing().getSelection(),top:topLine(),copy:localCopy})');
  assert.match(selected.text,/Terminal \d{4} 中文😀/); assert.equal(selected.copy,selected.text);
  const readsBefore=test.historyReads;
  test.paint(48,'\x1b[2J\x1b[HLive output during selection');
  await wait(`original().buffer.active.getLine(original().buffer.active.baseY).translateToString(true).includes('Live output during selection')`);
  await pause(latency+1200);
  assert.equal(await cdp.evaluate('browsing().getSelection()'),selected.text);
  assert.equal(await cdp.evaluate('topLine()'),selected.top);
  assert.ok(test.historyReads<=readsBefore+1,'one pending history update bounds background captures');
  assert.equal(test.writes.length,before,'selection and copying never send terminal input');
  await cdp.evaluate('connect(47);connect(48);true');
  assert.equal(await cdp.evaluate('topLine()'),selected.top);
  assert.equal(await cdp.evaluate('browsing().getSelection()'),selected.text);
  test.disconnect(); await wait(`document.getElementById('term-status').textContent==='连接中…'`);
  await wheel(-40,box); assert.ok(await cdp.evaluate('!!browsing()'));
  test.reconnect(); await wait(`document.getElementById('term-status').textContent===''`);
  assert.equal(await cdp.evaluate('browsing().getSelection()'),selected.text);
  await cdp.evaluate('document.querySelector(".term-pane[data-task=\\"48\\"] .terminal-browse-return").click();true');
  assert.equal(await cdp.evaluate('!!browsing()'),false);
  assert.equal(await cdp.evaluate('document.activeElement.id'),'ti-field');
  // Selecting the live screen freezes exactly its cells even when mouse reporting
  // and the alternate buffer are enabled by tmux/the application.
  test.paint(48,'\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H\x1b[38;2;10;120;220mExact live 中文😀\x1b[0m');
  await wait(`original().buffer.active.getLine(0).translateToString(true).includes('Exact live')`);
  box=await geometry('.term-pane[data-task="48"] > .xterm .xterm-screen');
  const liveCell=await cdp.evaluate('({w:original().element.querySelector(".xterm-screen").getBoundingClientRect().width/original().cols,h:original().element.querySelector(".xterm-screen").getBoundingClientRect().height/original().rows})');
  const liveBefore=test.writes.length,lx=box.x+liveCell.w/2,ly=box.y+liveCell.h/2;
  await mouse('mousePressed',lx,ly,1); await mouse('mouseMoved',lx+liveCell.w*20,ly,1); await mouse('mouseReleased',lx+liveCell.w*20,ly);
  await wait(`browsing()?.getSelection().includes('Exact live 中文😀')`);
  assert.equal(await cdp.evaluate('browsing().buffer.active.getLine(0).getCell(0).getFgColor()'),(10<<16)+(120<<8)+220);
  await pause(latency+50); assert.equal(test.writes.length,liveBefore);
  await shot('desktop-terminal-local-selection');
  await cdp.evaluate('document.querySelector(".term-pane[data-task=\\"48\\"] .terminal-browse-return").click();true');
  // Real touch events exercise mobile direction locking, without remote wheel
  // packets or an extra keyboard. The cache is prefetched before the gesture.
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await cdp.evaluate('connect(48);true');
  test.paint(48,'\x1b[2J\x1b[HMobile terminal'); await pause(latency*2+1200);
  box=await geometry('.term-pane[data-task="48"] > .xterm .xterm-screen');
  const mobileBefore=test.writes.length;
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+90,y:box.y+100}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:box.x+90,y:box.y+190}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await wait('!!browsing()');
  assert.equal(test.writes.length,mobileBefore);
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),'no page overflow');
  await shot('mobile-terminal-browsing');
  await cdp.evaluate('setReadMode("read");true'); await until(()=>test.historyWatches===0);
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({local_scroll_paint_ms:paint,latency_ms:latency,history_pages:test.historyPages,
    original_cells_and_color:true,local_selection_and_copy:true,stable_prepend_and_output:true,reconnect_and_task_switch:true,mobile_touch:true}));
} catch (error) { console.log('browser errors',JSON.stringify(browser.errors)); await shot('terminal-browsing-failure'); throw error; }
finally { await browser.close(); await test.close(); }
