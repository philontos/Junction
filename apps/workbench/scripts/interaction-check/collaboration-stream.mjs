// Built UI, synthetic native stream, delayed/stale polling and real browser DOM.
// No Agent, model request, tmux session or private transcript is used.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import {fixture} from './fixture.mjs';
import {launchBrowser} from './browser.mjs';
import {registerCollaboration} from '../../../../services/junction/gateway/collaboration.ts';

process.env.INTERACTION_LATENCY_MS ||= '120';
const test=await fixture({cloud:true,unified:true,built:true}),[task,otherTask]=test.tasks;
for(const t of [task,otherTask])t.session=`task-${t.id}-stream-fixture`;
const require=createRequire(new URL('../../../../services/junction/gateway/package.json',import.meta.url)),Database=require('better-sqlite3');
const db=new Database(':memory:'),device={id:test.deviceId,user_id:'fixture-user',name:'流式测试设备'};
const initial=[{id:'previous',kind:'assistant',text:'之前的对话',turnId:'previous-turn'}];
test.agent.replaceHistory(task.id,structuredClone(initial));
test.agent.replaceHistory(otherTask.id,[{id:'other',kind:'assistant',text:'另一个角色自己的对话'}]);
let httpHistoryReads=0,releaseHistory;const historyGate=new Promise(resolve=>releaseHistory=resolve),inputs=[];
const backend=express();backend.use(express.json());
backend.get('/api/tasks',(_req,res)=>res.json(test.tasks));
backend.get('/api/collaboration-runtime/history/:id',async(_req,res)=>{
  httpHistoryReads++;await historyGate;
  res.json({items:initial,cursor:null,snapshot:{state:{status:'idle'},interactions:[],models:[]}});
});
backend.post('/api/collaboration-runtime/send',(req,res)=>{
  inputs.push(req.body);test.agent.active(task.id);
  test.agent.item(task.id,{id:'input-'+req.body.id,kind:'user',clientId:req.body.id,turnId:'latest',text:req.body.text});
  res.json({task:task.id,state:'delivered'});
});
backend.get('/api/collaboration-runtime/receipts/:actor/:id',(_req,res)=>res.json({task:task.id,state:'delivered'}));
backend.post('/api/collaboration-runtime/operation',(req,res)=>res.json(req.body.operation==='receipts'?[]:{status:'active'}));
const node=http.createServer(backend);await new Promise(resolve=>node.listen(0,'127.0.0.1',resolve));
const service=registerCollaboration(test.app,{db,devices:()=>[device],device:(id,owner)=>id===device.id && owner===device.user_id?device:null},
  {nodes:new Map([[device.id,{}]]),open:async()=>net.connect(node.address().port,'127.0.0.1')},test.url,()=>device.user_id);
const room=service.store.create(device.user_id,'流式验证','',{device:device.id,repo_id:1});
const actor=service.store.add(device.user_id,room.id,device.id,'codex','',{},'00000000-0000-4000-8000-000000000001','主角色').actor;
const other=service.store.add(device.user_id,room.id,device.id,'codex','',{},'00000000-0000-4000-8000-000000000002','第二角色').actor;
for(const [a,t] of [[actor,task],[other,otherTask]])db.prepare('UPDATE collaboration_actors SET task=? WHERE id=?').run(t.id,a.id);
db.prepare('INSERT INTO collaboration_current VALUES (?,?,?)').run(room.id,device.user_id,actor.id);
const browser=await launchBrowser(),{cdp,wait}=browser;
const root="document.querySelector('.co-space:not([hidden])')";
const field=value=>cdp.evaluate(`(()=>{const f=document.getElementById('ti-field');f.value=${JSON.stringify(value)};f.focus();f.dispatchEvent(new Event('input'));})()`);
const choose=name=>cdp.evaluate(`document.querySelector('.co-recipient').click();[...document.querySelectorAll('.co-picker button')].find(b=>b.textContent.includes(${JSON.stringify(name)})).click();true`);
try {
  await cdp.send('Page.navigate',{url:test.url+'/?view=workbench'});
  await wait("document.querySelector('.co-task') && typeof closeOnboardingModal==='function'");
  await cdp.evaluate("closeOnboardingModal();document.querySelector('.co-task').click();true");
  await wait(`${root}?.textContent.includes('之前的对话')`);
  assert.equal(test.agent.connections.filter(c=>c.id===task.id).length,1,'the panel connects to the existing native session');
  assert.equal(httpHistoryReads,1,'a slow HTTP fallback does not hold up the stream');

  await field('第一条输入');await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait(`${root}.textContent.includes('已送达')`);
  assert.equal(inputs.length,1);assert.equal(inputs[0].actor.id,actor.id);
  test.agent.item(task.id,{id:'streamed',kind:'assistant',text:'',turnId:'latest',status:'inProgress'});
  const start=Date.now();test.agent.delta(task.id,'streamed','首段文字');
  await wait(`${root}.querySelector('[data-item="streamed"]')?.textContent.includes('首段文字')`,1000);
  const firstDeltaMs=Date.now()-start;
  assert.ok(firstDeltaMs<1000,'text appears without waiting for the 1.5-second poll or completed item');
  for(let i=0;i<15;i++){test.agent.delta(task.id,'streamed',` · 片段${i}`);await delay(30);}
  await wait(`${root}.querySelector('[data-item="streamed"]')?.textContent.includes('片段14')`);
  assert.equal(await cdp.evaluate(`${root}.querySelectorAll('[data-item="streamed"]').length`),1);
  releaseHistory();await delay(1700);
  assert.ok(await cdp.evaluate(`${root}.querySelector('[data-item="streamed"]').textContent.includes('首段文字')`),'late stale history cannot erase streamed text');
  assert.equal(httpHistoryReads,1,'connected sessions stop polling full transcripts');
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').textContent.trim()"),'停止','stale idle snapshots cannot turn off the active state');

  test.agent.state(task.id,{activity:{phase:'thinking'}});
  await wait(`${root}.querySelector('.ag-activity')?.textContent.includes('正在思考')`);
  await field('第二条输入');await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait(`${root}.querySelectorAll('.co-delivery').length===2`);
  await delay(250);
  assert.equal(inputs.length,2,'consecutive inputs retain the original delivery pipeline');
  assert.equal(await cdp.evaluate(`${root}.querySelectorAll('.rd-bubble').length`),2,'native echoes do not duplicate optimistic inputs');

  for(const width of [390,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    test.agent.delta(task.id,'streamed',` · ${width}px实时更新`);
    await wait(`${root}.textContent.includes('${width}px实时更新')`);
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
    await fs.mkdir('.local/interaction-check',{recursive:true});
    const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
    await fs.writeFile(`.local/interaction-check/collaboration-stream-${width}.png`,Buffer.from(shot.data,'base64'));
  }
  await choose('第二角色');await wait(`${root}.textContent.includes('另一个角色自己的对话')`);
  test.agent.delta(task.id,'streamed',' · 其他角色不可见');await delay(200);
  assert.equal(await cdp.evaluate(`${root}.textContent.includes('其他角色不可见')`),false,'events stay in the selected actor');
  await choose('主角色');await wait(`${root}.textContent.includes('其他角色不可见')`);

  const readsBefore=test.agent.historyRequests.length;
  test.agent.disconnect(task.id);
  for(let i=0;i<80;i++)test.agent.item(task.id,{id:'gap-'+i,kind:'assistant',turnId:'latest',text:'断线期间内容 '+i});
  await wait(`${root}.textContent.includes('断线期间内容 79')`,6000);
  assert.ok(test.agent.historyRequests.slice(readsBefore).some(r=>r.cursor!==null),'reconnect fills a gap longer than one page');
  assert.equal(inputs.length,2);assert.equal(test.writes.length,0,'no native command was sent through the observing socket');
  const ids=await cdp.evaluate(`[...${root}.querySelectorAll('[data-item]')].map(n=>n.dataset.item)`);
  assert.equal(new Set(ids).size,ids.length);
  // The native history has the final answer, but its live item event is lost.
  // An idle frame still arrives: this used to stop the spinner permanently
  // without ever requesting that answer until the entire page was reloaded.
  const completionReads=test.agent.historyRequests.length,connections=test.agent.connections.length,completionHttpReads=httpHistoryReads;
  test.agent.item(task.id,{id:'missed-final',kind:'assistant',turnId:'latest',text:'任务已完成，这是此前只能刷新才看到的最终回复。'},true);
  test.agent.state(task.id,{status:'idle'});await wait(`${root}.querySelector('.ag-activity')===null`);
  await wait(`${root}.querySelector('[data-item="missed-final"]')?.textContent.includes('最终回复')`,3000);
  await wait(`(()=>{const s=${root}.querySelector('.ag-scroll'),n=s.querySelector('[data-item="missed-final"]');if(!n)return false;const a=s.getBoundingClientRect(),b=n.getBoundingClientRect();return b.bottom<=a.bottom+1 && b.bottom>a.top && s.scrollHeight-s.scrollTop-s.clientHeight<=1;})()`);
  await delay(1500);
  assert.deepEqual(test.agent.historyRequests.slice(completionReads).map(r=>r.limit),[12,12],'completion checks only a bounded recent tail');
  assert.equal(test.agent.connections.length,connections,'the final reply is recovered on the existing socket');
  assert.equal(httpHistoryReads,completionHttpReads,'recovery does not reload the page or restart HTTP polling');
  assert.equal(inputs.length,2);assert.equal(test.writes.length,0);
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').textContent.trim()"),'发送');
  const finalShot=await cdp.send('Page.captureScreenshot',{format:'png'});
  await fs.writeFile('.local/interaction-check/collaboration-final-recovery.png',Buffer.from(finalShot.data,'base64'));
  console.log(JSON.stringify({passed:true,firstDeltaMs,httpHistoryReads,inputs:inputs.length,nativeCommands:test.writes.length,missedFinalRecovered:true,widths:[390,1440]}));
}finally{releaseHistory();await browser.close();await test.close();node.closeAllConnections();await new Promise(resolve=>node.close(resolve));db.close();}
