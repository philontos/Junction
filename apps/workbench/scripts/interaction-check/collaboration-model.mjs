// All command controls through the built collaboration UI and a synthetic owned node.
// No Agent, tmux, external model or private transcript is used.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import net from 'node:net';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import { registerCollaboration } from '../../../../services/junction/gateway/collaboration.ts';

const require=createRequire(new URL('../../../../services/junction/gateway/package.json',import.meta.url)),Database=require('better-sqlite3');
const test=await fixture({cloud:true,unified:true,built:true}),db=new Database(':memory:');
const device={id:test.deviceId,user_id:'fixture-user',name:'模型测试设备'},operations=[],receipts=new Map();
const models=[{id:'model-a',name:'Model A',efforts:['low','high'],defaultEffort:'low'},
  {id:'model-b',name:'Model B',efforts:['medium','high'],defaultEffort:'medium'}];
let selection=null,rejectModel=false,pendingModel=false,acceptPending=()=>{},historyDelay=0,statusDelay=0,rejectStatus=false;
const quota={state:'available',windows:[{id:'short',label:'5 小时',usedPercent:24,resetsAt:'2026-12-10T10:00:00Z'},
  {id:'long',label:'7 天',usedPercent:61,resetsAt:'2026-12-16T10:00:00Z'}]};
const native=express();native.use(express.json());
native.get('/api/collaboration-runtime/history/:id',async(_req,res)=>{
  if(historyDelay)await delay(historyDelay);
  res.json({items:[{id:'previous',kind:'assistant',text:'当前会话仍在执行。'}],cursor:null,
    snapshot:{state:{status:'active',model:'model-a',effort:'high'},models,selection,interactions:[]}});
});
native.post('/api/collaboration-runtime/operation',async(req,res)=>{
  operations.push(req.body);const {operation,args}=req.body;
  if(operation==='status'){
    if(statusDelay)await delay(statusDelay);
    if(rejectStatus)return res.status(503).json({error:'状态暂不可用，请重试。'});
    return res.json({agent:'Codex',status:'active',model:req.body.task===101?'other-model':'model-a',effort:'high',nextModel:selection,quota:args.quota?quota:undefined});
  }
  if(operation==='receipts')return res.json(args.ids.map(id=>receipts.get(id) || {id,state:'unknown'}));
  if(operation==='interrupt'){const receipt={id:args.commandId,state:'delivered'};receipts.set(receipt.id,receipt);return res.json(receipt);}
  assert.equal(operation,'model','opening a model menu never sends a message or interrupts a turn');
  const receipt={id:args.commandId,state:rejectModel?'failed':pendingModel?'pending':'delivered',...(rejectModel?{error:'模型暂不可用，请重新选择。'}:{})};
  if(receipt.state==='delivered')selection={model:args.model,effort:args.effort};
  receipts.set(receipt.id,receipt);res.json(receipt);if(receipt.state==='pending')acceptPending(req.body);
});
const server=http.createServer(native);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const service=registerCollaboration(test.app,{db,devices:()=>[device],device:id=>id===device.id?device:null},
  {nodes:new Map([[device.id,{}]]),open:async()=>net.connect(server.address().port,'127.0.0.1')},test.url,()=>device.user_id);
const room=service.store.create(device.user_id,'模型选择验证','',{device:device.id,repo_id:1,base_branch:'main'});
const {actor}=service.store.add(device.user_id,room.id,device.id,'codex','',{},undefined,'判据验证');
db.prepare('UPDATE collaboration_actors SET task=100 WHERE id=?').run(actor.id);
db.prepare('INSERT INTO collaboration_current VALUES (?,?,?)').run(room.id,device.user_id,actor.id);
const other=service.store.add(device.user_id,room.id,device.id,'codex','',{},'00000000-0000-4000-8000-000000000101','另一实例').actor;
db.prepare('UPDATE collaboration_actors SET task=101 WHERE id=?').run(other.id);
const browser=await launchBrowser(),{cdp,wait}=browser;
const field=value=>cdp.evaluate(`(()=>{const f=document.getElementById('ti-field');f.focus({preventScroll:true});f.value=${JSON.stringify(value)};f.setSelectionRange(f.value.length,f.value.length);f.dispatchEvent(new Event('input'));})()`);
const press=async key=>{
  const windowsVirtualKeyCode={ArrowDown:40,Enter:13,Escape:27}[key];
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode});
};
const choose=label=>cdp.evaluate(`[...document.querySelectorAll('.ag-menu:not([hidden]) button')].find(b=>b.querySelector('strong')?.textContent===${JSON.stringify(label)}).click();true`);
const openModel=async key=>{
  await field(key==='Send'?'/model':'/mode');await wait("[...document.querySelectorAll('.ag-menu:not([hidden]) button')].some(b=>b.textContent.startsWith('/model'))");
  if(key==='Send')await cdp.evaluate("document.getElementById('ti-send').click();true");
  else if(key)await cdp.evaluate(`document.getElementById('ti-field').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}));true`);
  else await choose('/model');
  await wait("[...document.querySelectorAll('.ag-menu:not([hidden]) button')].some(b=>b.querySelector('strong')?.textContent==='Model B')",3000);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'','selecting a slash command consumes it without sending another input');
  assert.equal(await cdp.evaluate("document.activeElement.id"),'ti-field','the composer keeps keyboard focus while choosing a model');
};
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')"});
  await cdp.send('Page.navigate',{url:test.url+'/?view=workbench'});
  await wait("document.querySelector('.co-task') && typeof closeOnboardingModal==='function'");
  await cdp.evaluate("closeOnboardingModal();document.querySelector('.co-task').click();true");
  await wait("document.querySelector('.co-recipient')?.textContent.includes('判据验证')");
  for(const [width,key] of [[1440,null],[320,'Enter'],[390,'Tab'],[1440,'Send']]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    await cdp.evaluate("document.querySelector('.co-task').click();true");
    await openModel(key);
    assert.equal(await cdp.evaluate("!!document.querySelector('.co-dialog')"),false,'model selection never opens a global modal');
    assert.ok(await cdp.evaluate("(()=>{const n=document.querySelector('.ag-menu:not([hidden])'),r=n.getBoundingClientRect(),h=document.getElementById('term-input').getBoundingClientRect();return n.parentElement.id==='term-input' && r.top>=0 && r.bottom<=h.top && r.left>=h.left && r.right<=h.right;})()"),'the shared model menu stays anchored above the composer');
    await fs.mkdir('.local/interaction-check',{recursive:true});
    const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
    await fs.writeFile('.local/interaction-check/collaboration-model-inline-'+width+'.png',Buffer.from(shot.data,'base64'));
    if(key==='Tab'){await press('ArrowDown');await press('Enter');}else await choose('Model B');
    await wait("[...document.querySelectorAll('.ag-menu:not([hidden]) button')].some(b=>b.querySelector('strong')?.textContent==='high')");
    if(key==='Tab'){await press('ArrowDown');await press('Enter');}else await choose('high');
    await wait("!document.querySelector('.ag-menu:not([hidden])')");
    assert.equal(operations.filter(op=>op.operation==='model').at(-1).task,100);
    assert.deepEqual(selection,{model:'model-b',effort:'high'});
    assert.ok(await cdp.evaluate("document.querySelector('#toasts').textContent.includes('下一轮')"),'a confirmed choice explains when it applies');
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  }
  await openModel();rejectModel=true;await choose('Model A');await choose('low');
  await wait("document.querySelector('.ag-menu:not([hidden])')?.textContent.includes('模型暂不可用')");
  assert.deepEqual(selection,{model:'model-b',effort:'high'},'a rejected choice never masquerades as applied');
  rejectModel=false;pendingModel=true;
  const accepted=new Promise(resolve=>acceptPending=resolve);await choose('low');
  await wait("document.querySelector('.ag-menu:not([hidden])')?.textContent.includes('正在设置')");
  const pending=await Promise.race([accepted,delay(5000,null,{ref:false}).then(()=>{throw Error('pending model command not received');})]);
  selection={model:pending.args.model,effort:pending.args.effort};receipts.set(pending.args.commandId,{id:pending.args.commandId,state:'delivered'});
  await wait("!document.querySelector('.ag-menu:not([hidden])')");
  await openModel();await press('Escape');
  assert.equal(await cdp.evaluate("!!document.querySelector('.ag-menu:not([hidden])')"),false,'Escape closes the menu');
  await openModel();
  const outside=await cdp.evaluate("(()=>{const r=document.getElementById('term-title').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...outside});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...outside});
  assert.equal(await cdp.evaluate("!!document.querySelector('.ag-menu:not([hidden])')"),false,'outside content remains clickable and dismisses the menu');
  await openModel();await field('未发送的下一条草稿');
  assert.equal(await cdp.evaluate("document.querySelector('.ag-menu:not([hidden])')===null && document.getElementById('ti-field').value==='未发送的下一条草稿'"),true,'editing a new draft dismisses the model menu without sending it');
  await openModel();await cdp.evaluate("document.querySelector('.co-recipient').click();true");
  assert.equal(await cdp.evaluate("!!document.querySelector('.ag-menu:not([hidden])')"),false,'changing recipient closes the model menu');
  historyDelay=500;await field('/mode');await choose('/model');
  await wait("document.querySelector('.ag-menu:not([hidden])')?.textContent.includes('正在读取模型')");
  await press('Escape');historyDelay=0;await delay(750);
  assert.equal(await cdp.evaluate("!!document.querySelector('.ag-menu:not([hidden])')"),false,'a late model list never reopens a dismissed menu');
  assert.equal(operations.filter(op=>op.operation==='model').length,6,'receipt polling never repeats a model change');
  assert.equal(operations.filter(op=>op.operation==='interrupt').length,0);

  for(const width of [320,390,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    await cdp.evaluate("document.querySelector('.co-task').click();true");
    await field('/help');await cdp.evaluate("document.getElementById('ti-send').click();true");
    await wait("document.querySelector('.ag-menu:not([hidden])')?.textContent.includes('剩余额度') && document.getElementById('ti-field').value===''");
    assert.equal(await cdp.evaluate("!!document.querySelector('.co-dialog')"),false);
    assert.equal(await cdp.evaluate("document.querySelectorAll('.ag-menu:not([hidden]) button').length"),4,'help lists every supported command inline');
    await choose('/status');
    await wait("document.querySelector('.co-space:not([hidden]) .ag-panel:not([hidden]) .ag-status')");
    assert.equal(operations.filter(op=>op.operation==='status').at(-1).args.quota,true);
    assert.deepEqual(await cdp.evaluate("[...document.querySelectorAll('.co-space:not([hidden]) .ag-quota-line strong')].map(n=>n.textContent)"),['76%','39%']);
    assert.equal(await cdp.evaluate("!!document.querySelector('.co-dialog')"),false,'status never creates a global modal');
    const layout=await cdp.evaluate("(()=>{const panel=document.querySelector('.co-space:not([hidden]) .ag-panel'),r=panel.getBoundingClientRect(),p=panel.parentElement.getBoundingClientRect(),composer=document.getElementById('term-input').getBoundingClientRect();return {fits:panel.scrollWidth<=panel.clientWidth && r.left>=p.left && r.right<=p.right && r.bottom<=composer.top,height:r.height,parentHeight:p.height,transcript:panel.parentElement.querySelector('.ag-scroll').clientHeight,collapsed:panel.querySelectorAll('details[open]').length};})()");
    assert.ok(layout.fits && layout.height<=layout.parentHeight*.48+1 && layout.transcript>100,`status stays local and usable at ${width}px`);
    assert.equal(layout.collapsed,0);
    const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
    await fs.writeFile('.local/interaction-check/collaboration-status-inline-'+width+'.png',Buffer.from(shot.data,'base64'));
    await press('Escape');
    assert.equal(await cdp.evaluate("document.querySelector('.co-space:not([hidden]) .ag-panel').hidden"),true);
  }
  rejectStatus=true;await field('/status');await press('Enter');
  await wait("document.querySelector('.co-space .ag-panel').textContent.includes('状态暂不可用')");
  rejectStatus=false;
  await cdp.evaluate("[...document.querySelectorAll('.co-space .ag-panel button')].find(b=>b.textContent==='重试').click();true");
  await wait("document.querySelector('.co-space .ag-status-quota')");
  statusDelay=700;
  await cdp.evaluate("document.querySelector('.co-space .ag-panel-header button').click();true");
  await wait("document.querySelector('.co-space .ag-panel [aria-busy=true]')");
  await press('Escape');await delay(900);
  assert.equal(await cdp.evaluate("document.querySelector('.co-space .ag-panel').hidden"),true,'late status never reopens a closed panel');

  await field('/status');await choose('/status');
  await wait("document.querySelector('.co-space .ag-panel [aria-busy=true]')");
  await cdp.evaluate("document.querySelector('.co-recipient').click();[...document.querySelectorAll('.co-picker button')].find(b=>b.textContent.includes('另一实例')).click();true");
  assert.equal(await cdp.evaluate("document.querySelector('.co-space .ag-panel').hidden"),true,'recipient changes close status');
  statusDelay=0;await field('/status');await choose('/status');
  await wait("document.querySelector('.co-space .ag-status')?.textContent.includes('other-model')");
  await delay(900);
  assert.equal(await cdp.evaluate("document.querySelector('.co-space .ag-status-overview').textContent.includes('other-model')"),true,'old actor status cannot replace a new actor panel');
  await field('/help');await press('Enter');await choose('/stop');
  await wait("!document.querySelector('.ag-menu:not([hidden])')");await delay(150);
  assert.deepEqual(operations.filter(op=>op.operation==='interrupt').map(op=>op.task),[101],'/stop is scoped only to the selected instance');
  assert.deepEqual(browser.errors,[]);
  console.log('collaboration commands: shared model/help menu and inline status; click/keyboard/Send; desktop/mobile; quota; failure/retry; close and recipient isolation; scoped stop; no prompts');
} catch(error) {
  console.error(await cdp.evaluate("({draft:document.getElementById('ti-field')?.value,dialog:document.querySelector('.ag-menu:not([hidden])')?.textContent,picker:document.querySelector('.co-picker')?.textContent})"));
  throw error;
} finally {await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await test.close();db.close();}
