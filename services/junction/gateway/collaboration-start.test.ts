import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import Database from 'better-sqlite3';
import {registerCollaboration} from './collaboration.js';
import {CollaborationRuntime} from '../../../apps/workbench/server/collaboration/runtime.js';

test('Context-based startup uses the existing node protocol, pins once and recovers failed capture',async t=>{
  const db=new Database(':memory:'),nodeDb=new Database(':memory:');
  const device={id:'mac',user_id:'alice',name:'Fixture Mac'},calls:any[]=[],captures:any[]=[],launches:any[]=[];
  let supported=true,failCapture=false,sourceRevision='before-creation',nextTask=100;
  let gate:Promise<void>|null=null,release=()=>{};
  const runtime=new CollaborationRuntime(nodeDb,{
    async contexts(input){
      if(gate)await gate;
      if(failCapture)throw new Error('来源历史暂不可读');
      const snapshots=input.contexts.map((p:any)=>({actor:p.id,task:p.task,context_id:'private-'+p.id,revision_id:sourceRevision}));
      captures.push({id:input.id,snapshots});return {prompt:'固定的完整历史索引',snapshots};
    },
    async create(input,record){launches.push(input);const task=nextTask++;record(task);return task;},
    async prepare(){},async submit(){},
  });
  const native=express();native.use(express.json());
  native.get('/api/tasks/options',(_req,res)=>res.json({collaboration_runtime:true,collaboration_contexts:supported,agents:[{id:'codex'},{id:'claude'}]}));
  native.post('/api/collaboration-runtime/send',async(req,res)=>{calls.push(req.body);res.json(await runtime.send(req.body));});
  const server=http.createServer(native);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const app=express(),broker={nodes:new Map([[device.id,{}]]),open:async()=>net.connect((server.address() as any).port,'127.0.0.1')};
  const {store}=registerCollaboration(app,{db,devices:()=>[device],device:(id:string,owner:string)=>id===device.id && owner==='alice'?device:null} as any,broker as any,'http://fixture',()=> 'alice');
  const gateway=http.createServer(app);await new Promise<void>(r=>gateway.listen(0,'127.0.0.1',r));
  t.after(()=>{release();server.closeAllConnections();server.close();gateway.closeAllConnections();gateway.close();db.close();nodeDb.close();});
  const origin='http://127.0.0.1:'+(gateway.address() as any).port;
  const post=async(route:string,body:object)=>{
    const response=await fetch(origin+'/hub/collaboration'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json() as any};
  };
  const until=async(fn:()=>boolean)=>{for(let i=0;i<200;i++){if(fn())return;await delay(10);}assert.ok(fn(),'operation did not complete');};
  const room=store.create('alice','方案','保留任务约束',{device:'mac',repo_id:1,base_branch:'main'});
  const source=store.add('alice',room.id,'mac','codex','',{},crypto.randomUUID(),'来源方案').actor;
  db.prepare('UPDATE collaboration_actors SET task=10 WHERE id=?').run(source.id);
  const create=()=>post('/rooms/'+room.id+'/actors',{device:'mac',agent:'claude',instance:crypto.randomUUID(),context_source:source.id});
  supported=false;assert.equal((await create()).status,426);assert.equal(store.participants('alice',room.id).length,1);
  supported=true;const created=await create();assert.equal(created.status,200);
  const child=created.body;
  assert.equal(child.task,null);assert.equal(child.environment.context_source,source.id);
  assert.equal(calls.length,0);assert.equal(captures.length,0,'creation alone does not snapshot or execute');
  assert.deepEqual(store.workspace(child.id),{workspace:child.id,state:'approved'});
  sourceRevision='at-first-send';gate=new Promise(r=>release=r);
  const first={id:'first',room:room.id,target:child.id,text:'继续完成任务'};
  assert.equal((await post('/messages',first)).status,200);
  await until(()=>calls.length===1);
  assert.equal((await post('/messages',{...first,id:'queued',text:'再补充一点'})).status,200);
  assert.equal(store.request('queued')?.initial_context,source.id,'the next input was accepted while launch was pending');
  release();gate=null;
  await until(()=>store.request('queued')?.state==='delivered');
  assert.equal(launches.length,1);assert.equal(captures.length,1,'queued follow-ups do not recapture startup history');
  assert.deepEqual(calls[0].contexts.map((p:any)=>p.id),[source.id]);assert.deepEqual(calls[1].contexts,[]);
  assert.equal(launches[0].contextPrompt,'固定的完整历史索引');
  assert.match(launches[0].room.description,/保留任务约束/);assert.match(launches[0].room.description,/首次回答前.*读取/);
  assert.equal(launches[0].text,first.text);assert.equal(launches[0].workspace,undefined);
  assert.equal(JSON.parse(store.request('first')!.snapshots)[0].revision_id,'at-first-send');
  assert.equal(store.actor(source.id)?.task,10,'the source instance is untouched');
  sourceRevision='after-start';
  assert.equal((await post('/messages',first)).status,200);assert.equal(calls.length,2,'a repeated first input is not delivered again');
  await post('/messages',{...first,id:'later'});await until(()=>store.request('later')?.state==='delivered');
  assert.equal(captures.length,1);
  await post('/messages',{...first,id:'explicit',contexts:[source.id]});await until(()=>store.request('explicit')?.state==='delivered');
  assert.equal(captures.length,2,'an explicit later reference can capture newer history');
  assert.equal(captures[1].snapshots[0].revision_id,'after-start');

  const second=(await create()).body,failed={id:'capture-failed',room:room.id,target:second.id,text:'接续'};
  failCapture=true;await post('/messages',failed);await until(()=>store.request(failed.id)?.state==='failed');
  assert.equal(launches.length,1);assert.equal(store.actor(second.id)?.task,null);
  failCapture=false;
  await post('/messages',{...failed,id:'different-start'});await until(()=>store.request('different-start')?.state==='delivered');
  assert.equal(launches.length,2);
  await post('/messages/'+failed.id+'/retry',{});await until(()=>store.request(failed.id)?.state==='delivered');
  assert.equal(launches.length,2);assert.equal(captures.length,4,'a failed earlier request retains its exact Context payload even after another input starts the task');
  assert.equal(store.request(failed.id)?.initial_context,source.id,'retry retains the chosen source');

  const third=(await create()).body;const before=calls.length;supported=false;
  await post('/messages',{id:'downgraded',room:room.id,target:third.id,text:'continue'});
  await until(()=>store.request('downgraded')?.state==='failed');
  assert.equal(calls.length,before,'a downgraded node cannot silently launch without history');
  assert.match(store.request('downgraded')?.error || '',/升级/);
});
