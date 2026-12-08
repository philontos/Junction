import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const test=await fixture({unified:true});
test.agent.replaceHistory(48,Array.from({length:101},(_,i)=>({id:'auto-'+i,turnId:'t',kind:i%5?'assistant':'user',nativeType:'fixture',text:`History ${i}\n`+'保持阅读位置。'.repeat(20)})));
const browser=await launchBrowser().catch(async e=>{await test.close();throw e;});
const {cdp,wait}=browser, pause=ms=>new Promise(r=>setTimeout(r,ms));
const viewport="document.querySelector('.ag-session:not([hidden]) .ag-scroll')";
const first = () => cdp.evaluate(`(() => {const v=${viewport}, top=v.getBoundingClientRect().top; const n=[...v.querySelectorAll('[data-item]')].find(n=>n.getBoundingClientRect().bottom>top);return {id:n.dataset.item,top:n.getBoundingClientRect().top-top};})()`);
const position = id => cdp.evaluate(`(() => {const v=${viewport};return v.querySelector('[data-item="${id}"]').getBoundingClientRect().top-v.getBoundingClientRect().top;})()`);
try {
 await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')"});
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
 await cdp.send('Page.navigate',{url:test.url}); await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
 await cdp.evaluate('closeOnboardingModal();connect(48);true');await wait("document.querySelector('[data-item=auto-100]')");await pause(500);
 await pause(1000);
 assert.equal(test.agent.historyRequests.length,2,'initial view warms only one recent page');
 assert.deepEqual(test.agent.historyRequests.map(r=>r.limit),[12,36]);
 assert.equal(await cdp.evaluate("document.querySelector('.ag-history-status').hidden"),true,'history action stays quiet while reading the latest messages');
 test.agent.failHistory();
 await cdp.evaluate(`${viewport}.scrollTop=0;true`);await wait("!document.querySelector('.ag-history-status').hidden");
 const anchor=await first();
 await wait("document.querySelector('.ag-history-status').dataset.state==='failed'");
 assert.equal(await cdp.evaluate("document.querySelector('.ag-notice').hidden"),true,'pagination errors stay at the history edge');
 fs.mkdirSync('.local/interaction-check',{recursive:true});
 fs.writeFileSync('.local/interaction-check/history-desktop-retry.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
 await pause(400);assert.equal(test.agent.historyRequests.length,3,'a failed page does not retry in a loop');
 assert.ok(Math.abs(await position(anchor.id)-anchor.top)<=1,'failed request retains the reading position');
 await cdp.evaluate("document.querySelector('.ag-history-status button').click();true");
 await wait("document.querySelector('.ag-history-status').dataset.state==='loading'");
 await wait("document.querySelector('.ag-history-status').dataset.state!=='loading'");await pause(250);
 assert.equal(test.agent.historyRequests.length,4);
 assert.equal(test.agent.historyRequests[2].cursor,test.agent.historyRequests[3].cursor,'retry requests the failed older cursor');
 assert.ok(Math.abs(await position(anchor.id)-anchor.top)<=1,'prepend retains visible message and offset');
 await pause(400);assert.equal(test.agent.historyRequests.length,4,'no idle pagination loop');
 // A page can finish while a finger is held. Keep native scrolling untouched
 // until touch/momentum ends, then prepend using the same visible anchor.
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
 await cdp.evaluate('connect(48);true');await pause(300);
 // Reproduce browsers that omit scrollend at the edge: the bounded fallback
 // must eventually reveal fetched history without requiring another swipe.
 await cdp.evaluate(`${viewport}.addEventListener('scrollend',event=>event.stopImmediatePropagation(),true);true`);
 await cdp.evaluate(`${viewport}.scrollTop=300;true`);await pause(250);
 const rect=await cdp.evaluate(`${viewport}.getBoundingClientRect().toJSON()`), x=rect.x+rect.width/2,y=rect.y+50;
 await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
 for(let step=1;step<=12;step++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y+step*30}]});await pause(25);}
 await wait("!document.querySelector('.ag-history-status').hidden");const held=await first();
 await wait("document.querySelector('.ag-history-status').dataset.state!=='loading'");await pause(300);
 assert.ok(Math.abs(await position(held.id)-held.top)<=1,'new history does not interrupt a held native gesture');
 await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 await wait(viewport+'.scrollTop > 0');await pause(300);
 assert.ok(Math.abs(await position(held.id)-held.top)<=1,'anchor survives touch completion: '+JSON.stringify({held,now:await position(held.id),scroll:await cdp.evaluate(viewport+'.scrollTop'),requests:test.agent.historyRequests}));
 assert.equal(test.agent.historyRequests.length,5);
 await cdp.evaluate(`${viewport}.scrollTop=0;true`);await pause(1200);
 await wait("document.querySelector('.ag-history-status').textContent==='已到对话开头'");
 fs.writeFileSync('.local/interaction-check/history-mobile-complete.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
 assert.equal(test.agent.historyRequests.length,5,'exhausted cursor never requests more');
 assert.equal(await cdp.evaluate(`getComputedStyle(${viewport}).overscrollBehaviorY`),'contain','native edge effect stays enabled while chaining is contained');
 assert.equal(await cdp.evaluate(`getComputedStyle(${viewport}).scrollBehavior`),'auto','no scripted smooth-scroll competes with native momentum');
 assert.deepEqual(browser.errors,[]);
 console.log(JSON.stringify({automatic_top_paging:true,retry_same_cursor:true,one_request_per_page:true,prepend_anchor_preserved:true,touch_prepend_deferred:true,end_of_history:true,native_scroll_css:true}));
}finally{await browser.close();await test.close();}
