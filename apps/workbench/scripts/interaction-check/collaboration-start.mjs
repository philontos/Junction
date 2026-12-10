// Built UI, in-memory collaboration store and synthetic native histories only.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import express from 'express';
import {fixture} from './fixture.mjs';
import {launchBrowser} from './browser.mjs';
import {registerCollaboration} from '../../../../services/junction/gateway/collaboration.ts';

const require=createRequire(new URL('../../../../services/junction/gateway/package.json',import.meta.url)),Database=require('better-sqlite3');
const test=await fixture({cloud:true,unified:true,built:true}),db=new Database(':memory:');
const device={id:test.deviceId,user_id:'fixture-user',name:'Context 测试设备'},calls=[],histories=new Map();
let supported=true,revision='before-creation';
const native=express();native.use(express.json());
native.get('/api/tasks/options',(_req,res)=>res.json({collaboration_runtime:true,collaboration_contexts:supported,agents:[{id:'codex',name:'Codex'},{id:'claude',name:'Claude Code'},{id:'shell',name:'Shell'}]}));
native.get('/api/collaboration-runtime/history/:id',(req,res)=>res.json({items:histories.get(Number(req.params.id)) || [],cursor:null,snapshot:{state:{status:'idle'},interactions:[],models:[]}}));
native.post('/api/collaboration-runtime/send',(req,res)=>{
  const input=req.body;calls.push(structuredClone(input));const task=input.actor.task || 200+calls.length;
  histories.set(task,[...(histories.get(task) || []),{id:input.id,clientId:input.id,kind:'user',text:input.text},
    {id:input.id+'-reply',kind:'assistant',text:'已读取来源历史，继续：'+input.text}]);
  res.json({state:'delivered',task,snapshots:input.contexts.map(p=>({actor:p.id,name:p.name,task:p.task,context_id:'private-'+p.id,revision_id:revision}))});
});
const server=http.createServer(native);await new Promise(r=>server.listen(0,'127.0.0.1',r));
const {store}=registerCollaboration(test.app,{db,devices:()=>[device],device:(id,owner)=>id===device.id && owner===device.user_id?device:null},
  {nodes:new Map([[device.id,{}]]),open:async()=>net.connect(server.address().port,'127.0.0.1')},test.url,()=>device.user_id);
const room=store.create(device.user_id,'Context 接续验证','保留已有决策',{device:device.id,repo_id:1,base_branch:'main'});
const add=(name,agent='codex',task=null,deviceId=device.id)=>{
  const actor=store.add(device.user_id,room.id,deviceId,agent,'',{},crypto.randomUUID(),name).actor;
  if(task){db.prepare('UPDATE collaboration_actors SET task=? WHERE id=?').run(task,actor.id);histories.set(task,[{id:'source-'+task,kind:'assistant',text:'已有目标与关键决策'}]);}
  return actor;
};
const source=add('judge 判据数据验证','codex',100),other=add('主线方案','claude',101);
add('尚未启动');add('Shell 会话','shell',102);add('另一设备','codex',103,'other-device');
db.prepare('INSERT INTO collaboration_current VALUES (?,?,?)').run(room.id,device.user_id,source.id);
const browser=await launchBrowser(),{cdp,wait}=browser;
const click=label=>cdp.evaluate(`[...document.querySelectorAll('.co-dialog button')].find(b=>b.textContent===${JSON.stringify(label)}).click();true`);
const field=value=>cdp.evaluate(`(()=>{const f=document.getElementById('ti-field');f.value=${JSON.stringify(value)};f.setSelectionRange(f.value.length,f.value.length);f.dispatchEvent(new Event('input'));})()`);
const openCreate=async()=>{
  await cdp.evaluate("document.querySelector('.co-recipient').click();[...document.querySelectorAll('.co-picker button')].find(b=>b.textContent.includes('新建 Agent')).click();true");
  await wait("document.querySelector('.co-dialog button[data-tool=claude]')");
};
const navigate=async()=>{
  await cdp.send('Page.navigate',{url:test.url+'/?view=workbench'});
  await wait("document.querySelector('.co-task') && typeof closeOnboardingModal==='function'");
  await cdp.evaluate("closeOnboardingModal();document.querySelector('.co-task').click();true");
  await wait("document.querySelector('.co-recipient')");
};
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')"});
  await navigate();
  for(const width of [1440,390,320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    await openCreate();
    assert.equal(await cdp.evaluate("document.querySelector('[aria-label=\"起始 Context\"]').value"),'','creation never silently inherits the currently selected actor');
    assert.deepEqual(await cdp.evaluate("[...document.querySelector('[aria-label=\"起始 Context\"]').options].map(o=>o.value)"),['',source.id,other.id]);
    await cdp.evaluate(`(()=>{const source=document.querySelector('[aria-label="起始 Context"]');source.value=${JSON.stringify(source.id)};source.dispatchEvent(new Event('change'));return true;})()`);
    assert.equal(await cdp.evaluate("document.querySelector('[data-tool=shell]').disabled"),true);
    assert.equal(await cdp.evaluate("document.querySelector('[data-tool=claude]').disabled"),false,'cross-tool startup is available');
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
    assert.ok(await cdp.evaluate("(()=>{const r=document.querySelector('.co-dialog .modal').getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;})()"));
    await fs.mkdir('.local/interaction-check',{recursive:true});
    const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
    await fs.writeFile('.local/interaction-check/collaboration-start-'+width+'.png',Buffer.from(shot.data,'base64'));
    await click('关闭');
  }
  assert.equal(calls.length,0,'opening and changing sources does not execute or capture history');
  await openCreate();
  await cdp.evaluate(`document.querySelector('[aria-label="实例名称"]').value='接续 judge';document.querySelector('[aria-label="起始 Context"]').value=${JSON.stringify(source.id)};true`);
  await click('Claude Code');
  await wait("document.querySelector('.co-recipient')?.textContent.includes('接续 judge')");
  await wait("document.querySelector('.co-starting-context')?.textContent.includes('judge 判据数据验证')");
  assert.equal(calls.length,0);
  const child=store.participants(device.user_id,room.id).find(p=>p.name==='接续 judge');
  assert.equal(child.environment.context_source,source.id);assert.equal(child.task,null);
  await navigate();
  await cdp.evaluate("document.querySelector('.co-recipient').click();[...document.querySelectorAll('.co-picker button')].find(b=>b.textContent.includes('接续 judge')).click();true");
  await wait("document.querySelector('.co-starting-context')?.textContent.includes('judge 判据数据验证')");
  revision='at-first-send';await field('完成剩余校验');await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait("document.querySelector('.co-space:not([hidden])').textContent.includes('已读取来源历史，继续：完成剩余校验')");
  assert.equal(calls.length,1);assert.equal(calls[0].actor.id,child.id);assert.equal(calls[0].actor.agent,'claude');
  assert.deepEqual(calls[0].contexts.map(p=>p.id),[source.id]);assert.equal(calls[0].workspace,undefined);
  assert.match(calls[0].room.description,/首次回答前/);
  assert.equal(JSON.parse(store.request(calls[0].id).snapshots)[0].revision_id,'at-first-send');
  await wait("document.querySelector('.co-context-draft').hidden");
  revision='after-start';await field('下一步');await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait("document.querySelector('.co-space:not([hidden])').textContent.includes('已读取来源历史，继续：下一步')");
  assert.equal(calls.length,2);assert.deepEqual(calls[1].contexts,[]);
  assert.equal(store.actor(source.id).task,100);
  assert.equal(JSON.parse(store.request(calls[0].id).snapshots)[0].revision_id,'at-first-send','later output cannot alter the original snapshot');
  await cdp.evaluate("document.querySelector('.co-manage').click();true");
  assert.ok(await cdp.evaluate("document.querySelector('.co-dialog').textContent.includes('起始 Context：judge 判据数据验证')"));await click('关闭');
  supported=false;await openCreate();
  assert.equal(await cdp.evaluate("document.querySelector('[aria-label=\"起始 Context\"]').disabled"),true);
  assert.equal(await cdp.evaluate("document.querySelector('[data-tool=codex]').disabled"),false,'older nodes still allow blank instances');
  await click('关闭');
  console.log(JSON.stringify({passed:true,widths:[320,390,1440],crossTool:'Codex → Claude',sourceSurvivesRefresh:true,nativeInputs:calls.length}));
} finally {
  await browser.close();await test.close();server.closeAllConnections();await new Promise(r=>server.close(r));db.close();
}
