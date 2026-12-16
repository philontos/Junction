// Held HTTP replies and synthetic tasks only; never starts or stops a real agent.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import { fleet } from '../readme-demo/data.mjs';

const test=await fixture({unified:true,built:true});
const requests=[];
test.app.all(/^\/api\/(?:nodes\/\d+\/)?tasks\/\d+(?:\/(?:archive|stop|cleanup|resume))?$/, (req,res)=>{
  const [,host,id,action]=req.path.match(/^\/api\/(?:nodes\/(\d+)\/)?tasks\/(\d+)(?:\/(archive|stop|cleanup|resume))?$/);
  requests.push({host:Number(host)||null,id:Number(id),action:action||'delete',method:req.method,res});
});
const browser=await launchBrowser().catch(async error=>{await test.close();throw error;});
const {cdp,wait}=browser;
const evaluate=source=>cdp.evaluate(source+';true');
const loading="document.getElementById('loading').open";
const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
async function until(predicate) {
  const end=Date.now()+10000;
  while(!predicate()){if(Date.now()>end)throw Error('mutation request timed out');await new Promise(resolve=>setTimeout(resolve,25));}
}
function reply(request,error) {
  if(error){request.res.status(409).json({error});return;}
  const list=request.host?fleet.nodes.find(n=>n.node.id===request.host).tasks:test.tasks;
  const task=list.find(t=>t.id===request.id);
  if(request.action==='delete')list.splice(list.indexOf(task),1);
  else if(request.action==='resume')Object.assign(task,{status:'running',alive:true});
  else Object.assign(task,{status:'cleaned',alive:false,...(request.action==='cleanup'?{hasWorktree:false}:{})});
  request.res.json({ok:true});
}
async function start(call,{confirm=false,checked=true}={}) {
  const count=requests.length;
  await evaluate(`document.querySelectorAll('#toasts .toast').forEach(n=>n.remove());${call}`);
  if(confirm){
    await wait("document.getElementById('dialog').open");
    assert.equal(await cdp.evaluate(loading),false,'confirmation itself is not a loading state');
    await evaluate(`document.getElementById('dlg-check-input').checked=${checked}`);
    await click('#dlg-ok');
  }
  await wait(loading);
  await until(()=>requests.length===count+1);
  assert.equal(await cdp.evaluate("document.querySelectorAll('#toasts .success').length"),0);
  return requests.at(-1);
}
async function finish(request,error) {
  reply(request,error);
  await wait('!'+loading);
  await wait(`document.querySelector('#toasts .${error?'error':'success'}')`);
}
async function screenshot(name) {
  await fs.mkdir('.local/interaction-check/task-actions',{recursive:true});
  await fs.writeFile('.local/interaction-check/task-actions/'+name+'.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
}
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');"});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:test.url});
  await wait("typeof archive==='function' && document.querySelector('[data-id=\"48\"]')");
  await evaluate("closeOnboardingModal();connect(48)");
  await wait("document.querySelector('.ag-session')");
  await evaluate(`window.originalPane=document.querySelector('.ag-session');
    window.refreshWaiters=[];
    const originalFetch=window.fetch.bind(window);
    window.fetch=async (...args)=>{
      const path=new URL(args[0],location.href).pathname;
      if(path==='/api/tasks' || path==='/api/fleet'){
        if(window.failTaskRefresh)return new Response(JSON.stringify({error:'fixture list unavailable'}),{status:503,headers:{'content-type':'application/json'}});
        if(window.holdTaskRefresh)await new Promise(resolve=>refreshWaiters.push(resolve));
      }
      return originalFetch(...args);
    }`);

  // Cancelling makes no request; repeated actions cannot replace confirmation.
  await evaluate('archive(48);archive(48)');
  await wait("document.getElementById('dialog').open");
  await click('#dlg-cancel');
  assert.equal(requests.length,0);
  assert.equal(await cdp.evaluate(loading),false);

  // A failed deletion keeps the mounted session and releases the blocking state.
  const failed=await start('deleteTask(48)');
  assert.equal(await cdp.evaluate('originalPane.isConnected'),true,'do not detach before the server confirms');
  await evaluate('deleteTask(48);archive(48)');
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await cdp.evaluate(loading),true,'Escape cannot dismiss an in-flight mutation');
  await evaluate("document.getElementById('theme-toggle').focus()");
  assert.equal(await cdp.evaluate('document.activeElement.id'),'loading','background controls are inert');
  for(const [width,theme] of [[1440,'light'],[390,'dark'],[320,'light']]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<761});
    await evaluate(`Theme.set('${theme}')`);
    assert.ok(await cdp.evaluate("(()=>{const r=document.getElementById('loading').getBoundingClientRect();return r.x===0&&r.y===0&&Math.abs(r.width-innerWidth)<1&&Math.abs(r.height-innerHeight)<1&&document.documentElement.scrollWidth<=innerWidth;})()"),'loading covers the whole viewport without overflow');
    await screenshot('pending-'+width+'-'+theme);
  }
  await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await cdp.evaluate("document.querySelector('#loading .spinner').getAnimations().length"),0);
  await cdp.send('Emulation.setEmulatedMedia',{features:[]});
  assert.equal(requests.length,1,'double clicks do not send another operation');
  await finish(failed,'任务仍在运行，暂时不能删除。');
  assert.equal(await cdp.evaluate('originalPane.isConnected'),true,'failure preserves the original session');
  await screenshot('failed-320-light');

  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await evaluate('window.holdTaskRefresh=true');
  const archive=await start('archive(48)',{confirm:true,checked:false});
  assert.equal(archive.action,'archive');
  assert.match(await cdp.evaluate("document.getElementById('loading-text').textContent"),/正在终止任务并归档/);
  reply(archive);
  await wait("document.getElementById('loading-text').textContent.includes('更新任务列表') && refreshWaiters.length>0");
  assert.equal(await cdp.evaluate(loading),true,'keep the overlay until refreshed data has rendered');
  assert.equal(await cdp.evaluate("document.querySelectorAll('#toasts .success').length"),0);
  await evaluate('window.holdTaskRefresh=false;refreshWaiters.splice(0).forEach(resolve=>resolve())');
  await wait('!'+loading);
  await wait("document.querySelector('#toasts .success')");
  assert.equal(await cdp.evaluate('originalPane.isConnected'),false);
  assert.equal(await cdp.evaluate("!!document.querySelector('[data-id=\"48\"]')"),false,'the live task disappears before loading closes');

  const remove=await start('removeWt(48)',{confirm:true});
  assert.equal(remove.action,'cleanup');
  assert.match(await cdp.evaluate("document.getElementById('loading-text').textContent"),/正在删除 worktree/);
  await finish(remove);
  assert.equal(test.tasks.find(t=>t.id===48).hasWorktree,false);
  const deletion=await start('deleteTask(48)');
  assert.equal(deletion.method,'DELETE');
  await finish(deletion);
  assert.ok(!test.tasks.some(t=>t.id===48));

  // A committed mutation followed by a failed read must not be reported as an
  // unsuccessful deletion (which would invite another destructive submission).
  const cleanup=await start('archive(47)',{confirm:true});
  assert.equal(cleanup.action,'cleanup');
  await evaluate('window.failTaskRefresh=true');
  reply(cleanup);
  await wait('!'+loading);
  await wait("document.querySelector('#toasts .error')?.textContent.includes('操作已完成')");
  assert.equal(await cdp.evaluate("document.querySelectorAll('#toasts .success').length"),0);
  await evaluate('window.failTaskRefresh=false');

  // The legacy remote-node controls follow the same confirmation and wait flow.
  await wait("typeof stopNodeTask==='function'");
  for(const [call,confirm,checked,action] of [
    ['stopNodeTask(2,19)',true,false,'stop'],
    ['removeNodeWt(2,19)',true,true,'cleanup'],
    ['deleteNodeTask(2,19)',false,true,'delete'],
    ['stopNodeTask(2,18)',true,true,'cleanup'],
  ]){
    const request=await start(call,{confirm,checked});
    assert.equal(request.host,2);assert.equal(request.action,action);
    await finish(request);
  }
  // Resume already uses the shared overlay; retain its connect-after-refresh behavior.
  const resumed=await start('resume(44)');
  assert.equal(resumed.action,'resume');
  await finish(resumed);
  await wait("document.getElementById('term-title').textContent.includes('#44')");
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({confirmation_cancel:true,no_duplicate_mutations:true,fullscreen_inert:true,mobile_themes:true,reduced_motion:true,failure_preserves_session:true,awaits_list_refresh:true,refresh_failure_visible:true,local_and_remote_actions:true,resume_preserved:true}));
} catch(error){await screenshot('failure');throw error;}
finally {for(const {res} of requests)if(!res.writableEnded)res.status(503).end();await browser.close();await test.close();}
