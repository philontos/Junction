import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { startAgentNavigationPreview } from '../agent-navigation-preview.mjs';
import { launchBrowser } from './browser.mjs';

const fixture = await startAgentNavigationPreview();
const browser = await launchBrowser().catch(async error => { await fixture.close(); throw error; });
const { cdp, wait } = browser;
const mac = await cdp.evaluate('/Mac|iPhone|iPad/.test(navigator.platform)'), switchModifier = mac ? 4 : 2;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const active = "document.querySelector('.ag-session:not([hidden]) .ag-scroll')";
const click = selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const select = async id => { await click(`.agent-tab[data-agent="${id}"]`); await wait(`document.querySelector('.agent-tab.is-current').dataset.agent==='${id}'`); };
const key = async (key, code = key, modifiers = 0) => {
  const params = {key,code,modifiers,windowsVirtualKeyCode:({Escape:27,Enter:13,ArrowDown:40,ArrowUp:38,ArrowLeft:37,ArrowRight:39})[key] || key.toUpperCase().charCodeAt(0)};
  await cdp.send('Input.dispatchKeyEvent', {type:'keyDown',...params});
  await cdp.send('Input.dispatchKeyEvent', {type:'keyUp',...params});
};
const size = async width => { await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<=760}); await pause(120); };
const search = query => cdp.evaluate(`document.querySelector('#agent-search').value=${JSON.stringify(query)};document.querySelector('#agent-search').dispatchEvent(new Event('input'));true`);
await fs.mkdir('.local/interaction-check',{recursive:true});
const shot = async name => fs.writeFile(`.local/interaction-check/agent-navigation-${name}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
try {
  await size(1440); await cdp.send('Page.navigate',{url:fixture.url});
  await wait("document.querySelector('.ag-session:not([hidden]) [data-item=answer-65]')");
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-tab').length"),4);
  await cdp.evaluate("const f=document.querySelector('#ti-field');f.value='主 Agent 的独立草稿';f.dispatchEvent(new Event('input',{bubbles:true}));f.setSelectionRange(2,6);true");
  await select(66); await wait("document.querySelector('.ag-session:not([hidden]) [data-item=answer-66]')");
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'');
  await cdp.evaluate("document.querySelector('#ti-field').value='界面实现草稿';document.querySelector('#ti-field').dispatchEvent(new Event('input',{bubbles:true}));true");
  await select(65);
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'主 Agent 的独立草稿');
  await select(66);
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'界面实现草稿');
  assert.equal(fixture.writes.length,0,'switching never executes or submits anything');

  // A long conversation uses the existing bounded view; switching should leave
  // the same visible message at the same position, without a history reload.
  for(let i=0;i<32;i++)fixture.agent.item(66,{id:`scroll-${i}`,turnId:'scroll',kind:'assistant',nativeType:'agentMessage',text:`检查记录 ${i}。`+'这里是用来验证切换后阅读位置的示例文字。'.repeat(8)});
  await wait(`${active}.scrollHeight > 3000`); await pause(150);
  await cdp.evaluate(`${active}.scrollTop=1000;true`); await pause(120);
  const anchor = await cdp.evaluate(`(()=>{const v=${active},top=v.getBoundingClientRect().top,r=[...v.querySelectorAll('[data-item]')].find(r=>r.getBoundingClientRect().bottom>top+5);return {id:r.dataset.item,y:r.getBoundingClientRect().top-top}})()`);
  const historyCount=fixture.agent.historyRequests.length;
  await select(65); await select(66); await pause(150);
  const restored=await cdp.evaluate(`(()=>{const v=${active},r=v.querySelector('[data-item="${anchor.id}"]');return r&&r.getBoundingClientRect().top-v.getBoundingClientRect().top})()`);
  assert.ok(restored!==null&&Math.abs(restored-anchor.y)<2,'the reading anchor survives switching');
  assert.equal(fixture.agent.historyRequests.length,historyCount,'a warm switch does not refetch history');

  await click('.agent-browse');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-result').length"),7);
  await click('[data-filter="attention"]');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-result').length"),2);
  await click('[data-filter="recent"]');
  assert.deepEqual(await cdp.evaluate("[...document.querySelectorAll('.agent-result')].map(x=>Number(x.dataset.agent))"),[66,65]);
  await click('[data-filter="all"]'); await search('训练');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-result').length"),2);
  await search('不存在的 Agent');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-result').length"),0);
  await search(''); await shot('desktop-picker');
  await search('数据评估');
  await cdp.evaluate("document.querySelector('#agent-search').focus();true"); await key('Enter');
  await wait("document.querySelector('.agent-tab.is-current').dataset.agent==='71'");
  assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-tab').length"),2);
  assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),false);
  await key('k','KeyK',switchModifier);
  assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),true);
  await key('Escape');
  assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),false);

  await cdp.evaluate('connect(65);true'); await shot('desktop');
  for(const width of [390,320,760]){
    await size(width); await cdp.evaluate('connect(65);true');
    assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),`no overflow at ${width}`);
    await select(68); await wait("document.querySelector('.ag-session:not([hidden]) [data-item=answer-68]')"); await pause(100);
    assert.ok(await cdp.evaluate("(()=>{const a=document.querySelector('.agent-tab.is-current').getBoundingClientRect(),b=document.querySelector('.agent-tabs').getBoundingClientRect();return a.left>=b.left-1&&a.right<=b.right+1})()"),'selected mobile tab stays visible');
    if(width===390)await shot('mobile');
    await click('.agent-browse');
    assert.notEqual(await cdp.evaluate('document.activeElement.id'),'agent-search','opening the phone sheet does not focus the search keyboard');
    assert.ok(await cdp.evaluate("(()=>{const r=document.querySelector('.agent-switch-dialog').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1})()"),'sheet fits mobile viewport');
    if(width===390)await shot('mobile-picker');
    await search('主 Agent'); await click('.agent-result[data-agent="65"]');
    assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'主 Agent 的独立草稿');
  }
  await size(390);await cdp.evaluate("Theme.set('dark');true");await shot('mobile-dark');
  await click('.agent-browse');await shot('mobile-picker-dark');await key('Escape');
  const order = () => cdp.evaluate("[...document.querySelectorAll('.agent-tabs .agent-tab')].map(x=>Number(x.dataset.agent))");
  const point = id => cdp.evaluate(`(()=>{const r=document.querySelector('.agent-tab[data-agent="${id}"]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const mouse = (type,p) => cdp.send('Input.dispatchMouseEvent',{type,...p,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
  await size(1440);await cdp.evaluate("Theme.set('light');connect(65);true");
  await mouse('mousePressed',await point(65));
  await wait("document.querySelector('.agent-tab-ghost')");
  // A catalog refresh during the gesture must not replace captured buttons.
  await cdp.evaluate("import('/js/features/tasks.js').then(m=>{m.paintSelection();return true})");
  const destination=await point(68);destination.x+=40;
  await mouse('mouseMoved',destination);await shot('drag-desktop');await mouse('mouseReleased',destination);
  assert.deepEqual(await order(),[66,67,68,65]);
  assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),'65','dragging does not switch agents');
  await mouse('mousePressed',await point(66));await wait("document.querySelector('.agent-tab-ghost')");
  await mouse('mouseMoved',await point(65));await key('Escape');await mouse('mouseReleased',await point(65));
  assert.deepEqual(await order(),[66,67,68,65],'Escape cancels reordering');
  await cdp.send('Page.reload');await wait("document.querySelector('.ag-session:not([hidden]) [data-item=answer-65]')");
  assert.deepEqual(await order(),[66,67,68,65],'order persists across a document reload');

  await cdp.evaluate("document.querySelector('#ti-field').focus();true");await key('k','KeyK',switchModifier);await key('2','Digit2');
  await wait("document.querySelector('.agent-tab.is-current').dataset.agent==='67'");
  assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),false,'picker digits follow the reordered tabs and close immediately');
  await click('.agent-browse');
  await cdp.evaluate("document.querySelector('#agent-search').focus();true");
  await cdp.evaluate("document.querySelector('#agent-search').dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));true");
  const ime = await cdp.evaluate("(()=>{const e=new KeyboardEvent('keydown',{key:'2',bubbles:true,cancelable:true});document.querySelector('#agent-search').dispatchEvent(e);return e.defaultPrevented})()");
  assert.equal(ime,false,'IME candidate digits are left alone');
  assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),true);
  await cdp.evaluate("document.querySelector('#agent-search').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));true");
  await search('#65');assert.equal(await cdp.evaluate("document.querySelectorAll('.agent-result').length"),1);
  assert.equal(await cdp.evaluate("(()=>{const e=new KeyboardEvent('keydown',{key:'5',bubbles:true,cancelable:true});document.querySelector('#agent-search').dispatchEvent(e);return e.defaultPrevented})()"),false,'numeric search is not a navigation shortcut');
  await key('Escape');
  for(const spec of [{tag:'textarea',parentClass:'xterm'},{tag:'input',parentClass:'other-form'}]){
    assert.equal(await cdp.evaluate(`(()=>{const parent=document.createElement('div');parent.className='${spec.parentClass}';const f=document.createElement('${spec.tag}');parent.append(f);document.body.append(parent);f.focus();const e=new KeyboardEvent('keydown',{key:'k',${mac ? 'metaKey' : 'ctrlKey'}:true,bubbles:true,cancelable:true});f.dispatchEvent(e);parent.remove();return e.defaultPrevented})()`),false,'terminal/other-form keys are not intercepted');
    assert.equal(await cdp.evaluate("document.querySelector('.agent-switch-dialog').open"),false);
  }
  if(mac)assert.equal(await cdp.evaluate("(()=>{const f=document.querySelector('#ti-field');f.focus();const e=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true,cancelable:true});f.dispatchEvent(e);return e.defaultPrevented})()"),false,'Mac Control-K remains a text edit');
  await mouse('mousePressed',await point(67));await mouse('mouseReleased',await point(67));
  assert.equal(await cdp.evaluate("document.activeElement.matches('.agent-tab.is-current')"),true,'clicking a tab makes its keyboard navigation reachable');
  await key('ArrowLeft','ArrowLeft',8);
  assert.deepEqual(await order(),[67,66,68,65]);
  assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),'67','keyboard reorder does not switch');
  await key('ArrowRight');assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),'66');
  for(const id of [68,65,67,66]){
    await key('ArrowRight');
    assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),String(id));
    assert.equal(await cdp.evaluate("document.activeElement.matches('.agent-tab.is-current')"),true,'successive switches keep keyboard focus on the selected tab');
  }
  await cdp.evaluate("const input=document.querySelector('#ti-field');input.value='draft';input.focus();input.setSelectionRange(1,1);true");
  await key('ArrowRight');
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').selectionStart"),2,'composer arrows still edit text');
  assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),'66');
  assert.equal(fixture.writes.length,0,'navigation and editing do not submit or stop an agent');

  const touch = (type,p) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints:p?[{...p,id:1}]:[]});
  await size(390);await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
  await cdp.evaluate("connect(66);document.querySelector('.agent-tabs').scrollLeft=0;true");
  const swipe=await point(66);await touch('touchStart',swipe);
  for(let i=1;i<=8;i++){await touch('touchMove',{x:swipe.x-i*22,y:swipe.y});await pause(12);}
  await touch('touchEnd');await pause(120);
  assert.ok(await cdp.evaluate("document.querySelector('.agent-tabs').scrollLeft>20"),'quick touch swipe scrolls horizontally');
  assert.deepEqual(await order(),[67,66,68,65]);
  await cdp.evaluate("document.querySelector('.agent-tabs').scrollLeft=0;true");
  await touch('touchStart',await point(67));await wait("document.querySelector('.agent-tab-ghost')");
  const second=await point(66);second.x+=15;
  await touch('touchMove',second);await pause(100);await shot('drag-mobile');await touch('touchEnd');await pause(80);
  assert.deepEqual(await order(),[66,67,68,65],'long touch drag reorders without yielding to scroll');
  assert.equal(await cdp.evaluate("document.querySelector('.agent-tab.is-current').dataset.agent"),'66');
  await cdp.evaluate("document.querySelector('.agent-tabs').scrollLeft=0;true");
  await touch('touchStart',await point(66));await wait("document.querySelector('.agent-tab-ghost')");
  const edge=await cdp.evaluate("(()=>{const r=document.querySelector('.agent-tabs').getBoundingClientRect();return {x:r.right-3,y:r.top+r.height/2}})()");
  await touch('touchMove',edge);await pause(400);
  assert.ok(await cdp.evaluate("document.querySelector('.agent-tabs').scrollLeft>20"),'holding at the edge auto-scrolls');
  await touch('touchCancel');await pause(60);
  assert.equal(await cdp.evaluate("!!document.querySelector('.agent-tab-ghost')"),false);
  assert.deepEqual(await order(),[66,67,68,65],'pointer cancellation discards the tentative order');
  assert.equal(browser.errors.length,0,JSON.stringify(browser.errors));
  console.log('PASS: drafts/scroll, search, desktop/mobile layout, mouse/touch hold sorting, swipes, edge scrolling, cancellation, persistence, digit switching and IME/terminal/editing shortcut guards.');
}catch(error){await shot('failure');throw error;}finally{await browser.close();await fixture.close();}
