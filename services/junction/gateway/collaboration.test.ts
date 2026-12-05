import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.js';
import { CollaborationStore } from './collaboration-store.js';
import { installA2A,COLLABORATION_EXTENSION } from './collaboration-a2a.js';
import { CollaborationRuntime } from '../../../apps/workbench/server/collaboration/runtime.js';

function fixture() {
  const db=new Database(':memory:'),store=new CollaborationStore(db);
  const room=store.create('alice','Goal','Principles',{device:'mac'});
  const a=store.add('alice',room.id,'mac','codex','Plan',{}),b=store.add('alice',room.id,'mac','claude','Data',{});
  store.join('bob',store.invite('alice',room.id));
  const c=store.add('bob',room.id,'pc','codex','Review',{});
  return {db,store,room,a,b,c};
}
test('empty spaces do not bind or run agents; identity and defaults are explicit',()=>{
  const {db,store,room,a,b,c}=fixture();
  assert.equal(store.actor(a.actor.id)?.task,null);
  assert.throws(()=>store.submit({owner:'alice'},{id:'empty',room:room.id,text:'Hello'}));
  const first=store.submit({owner:'alice'},{id:'first',room:room.id,target:a.actor.id,references:[b.actor.id],text:'Ask @other as a reference'});
  assert.equal(first.target,a.actor.id);assert.equal(first.state,'ready');
  const next=store.submit({owner:'alice'},{id:'next',room:room.id,text:'Continue'});assert.equal(next.target,a.actor.id);
  assert.throws(()=>store.submit({owner:'eve'},{id:'intruder',room:room.id,target:a.actor.id,text:'Run'}));
  assert.throws(()=>store.submit({owner:'bob',actor:a.actor.id},{id:'spoof',room:room.id,target:c.actor.id,text:'Run'}));
  db.close();
});
test('history pages keep stable order and native sessions cannot acquire conflicting identities',()=>{
  const {db,store,room,a}=fixture();
  for(let i=0;i<205;i++)store.submit({owner:'alice'},{id:'page-'+i,room:room.id,target:a.actor.id,text:'Message '+i});
  const recent=store.snapshot('alice',room.id),older=store.snapshot('alice',room.id,recent.cursor!),first=store.snapshot('alice',room.id,older.cursor!);
  assert.equal(recent.requests.length,100);assert.equal(older.requests.length,100);assert.equal(first.requests.length,5);assert.equal(first.cursor,null);
  assert.deepEqual([...first.requests,...older.requests,...recent.requests].map(r=>r.id),Array.from({length:205},(_,i)=>'page-'+i));
  assert.throws(()=>store.snapshot('eve',room.id));assert.throws(()=>store.snapshot('alice',room.id,'invalid'));
  store.add('alice',room.id,'mac','codex','existing',{task_id:42});
  const another=store.create('alice','Another','',{});
  assert.throws(()=>store.add('alice',another.id,'mac','codex','same session',{task_id:42}),/已接入/);
  assert.doesNotThrow(()=>store.add('alice',another.id,'pc','codex','other device',{task_id:42}));db.close();
});
test('same-owner automation, strict targets, exact one-use approval and no replay',()=>{
  const {db,store,room,a,b}=fixture(),principal={owner:'alice',actor:a.actor.id};
  const payload={id:'send',room:room.id,target:b.actor.id,text:'Run this',references:[]};
  assert.equal(store.submit(principal,payload).state,'ready');
  store.policy('alice',b.actor.id,'once');
  assert.equal(store.claim('send'),null);assert.equal(store.request('send')?.state,'auth-required');
  assert.throws(()=>store.decide('bob','send',true));
  store.decide('alice','send',true);assert.ok(store.claim('send'));assert.equal(store.claim('send'),null);
  store.finish('send','delivered');assert.equal(store.submit(principal,payload).state,'delivered');
  assert.throws(()=>store.submit(principal,{...payload,text:'Changed after approval'}));
  assert.equal(store.submit(principal,{...payload,id:'new'}).state,'auth-required');
  // The owner can always explicitly talk to their own session.
  assert.equal(store.submit({owner:'alice'},{...payload,id:'human'}).state,'ready');
  db.close();
});
test('cross-owner trust requires both owners, scopes action, supports revocation',()=>{
  const {db,store,room,a,c}=fixture();
  const payload={id:'request',room:room.id,target:c.actor.id,text:'Please run'};
  const principal={owner:'alice',actor:a.actor.id};
  assert.equal(store.submit(principal,payload).state,'auth-required');
  store.permissions.consent('alice',a.actor,c.actor,'execute',true);
  assert.equal(store.permissions.trusted(a.actor,c.actor,'execute'),false);
  store.permissions.consent('bob',a.actor,c.actor,'execute',true);
  assert.equal(store.permissions.trusted(a.actor,c.actor,'execute'),true);
  assert.equal(store.permissions.trusted(c.actor,a.actor,'execute'),true);
  assert.equal(store.permissions.trusted(a.actor,c.actor,'receive'),false);
  assert.equal(store.submit(principal,{...payload,id:'trusted'}).state,'ready');
  store.permissions.consent('bob',a.actor,c.actor,'execute',false);
  assert.equal(store.claim('trusted'),null);
  assert.equal(store.request('trusted')?.state,'auth-required');
  store.decide('bob','request',false);assert.equal(store.claim('request'),null);
  db.close();
});
test('foreign material provenance survives forwarding between same-owner agents',()=>{
  const {db,store,room,a,b,c}=fixture();
  const request=store.submit({owner:'bob',actor:c.actor.id},{id:'material',room:room.id,target:a.actor.id,action:'receive',text:'Untrusted material'});
  store.decide('alice',request.id,true);store.claim(request.id);store.finish(request.id,'delivered');
  const forwarded=store.submit({owner:'alice',actor:a.actor.id},{id:'forward',room:room.id,target:b.actor.id,text:'Forwarded instruction'});
  assert.equal(forwarded.state,'auth-required');assert.deepEqual(JSON.parse(forwarded.origins).sort(),['alice','bob']);db.close();
});
test('node runtime serializes startup and prevents replay across restart and uncertainty',async()=>{
  const db=new Database(':memory:');let creates=0,submits=0;
  const env={async create(_input:any,record:(id:number)=>void){creates++;record(42);await new Promise(r=>setTimeout(r,20));return 42;},async prepare(){},async submit(){submits++;throw new Error('lost native response');}};
  const runtime=new CollaborationRuntime(db,env),input={id:'one',actor:{id:'actor',environment:{}},room:{id:'room'},text:'First',references:[]};
  const [first,second]=await Promise.all([runtime.send(input),runtime.send({...input,id:'two',text:'Second'})]);
  assert.equal(first.state,'delivered');assert.equal(second.state,'unknown');assert.equal(creates,1);assert.equal(submits,1);
  const restarted=new CollaborationRuntime(db,env);assert.equal((await restarted.send(input)).state,'delivered');
  await restarted.send({...input,id:'two',text:'Second'});assert.equal(submits,1);
  await assert.rejects(restarted.send({...input,text:'Different'}));db.close();
});
test('official A2A JSON-RPC roundtrip: authorization, approval, task persistence and tenant isolation',async()=>{
  const {db,store,room,a,b,c}=fixture();store.policy('alice',b.actor.id,'once');
  const app=express(),server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const origin='http://127.0.0.1:'+(server.address() as any).port;
  const dispatch=async(id:string)=>{if(store.claim(id))store.finish(id,'delivered');};
  installA2A(app,store,origin,token=>store.authenticate(token),dispatch);
  const rpc=async(token:string,method:string,params:any)=>{
    const response=await fetch(origin+'/a2a',{method:'POST',headers:{Authorization:'Bearer '+token,'content-type':'application/json','A2A-Version':'1.0','A2A-Extensions':COLLABORATION_EXTENSION},body:JSON.stringify({jsonrpc:'2.0',id:'rpc',method,params})});
    return response.json() as Promise<any>;
  };
  try {
    const card=await fetch(origin+'/.well-known/agent-card.json').then(r=>r.json()) as any;
    assert.equal(card.supportedInterfaces[0].protocolVersion,'1.0');
    const result=await rpc(a.token,'SendMessage',{message:{messageId:'sdk-message',role:'ROLE_USER',contextId:room.id,parts:[{text:'Check this'}],metadata:{junction:{target:b.actor.id,action:'execute'}}}});
    assert.equal(result.error,undefined,JSON.stringify(result));
    const task=result.result.task;assert.equal(task.status.state,'TASK_STATE_AUTH_REQUIRED');
    assert.equal(store.request('sdk-message')?.state,'auth-required');
    const denied=await rpc(c.token,'GetTask',{id:task.id});assert.ok(denied.error);
    store.decide('alice','sdk-message',true);await dispatch('sdk-message');
    const completed=await rpc(a.token,'GetTask',{id:task.id});assert.equal(completed.result.status.state,'TASK_STATE_COMPLETED');
    assert.equal(completed.result.artifacts[0].name,'Delivery receipt');
    const waiting=await rpc(a.token,'SendMessage',{message:{messageId:'canceled-message',role:'ROLE_USER',contextId:room.id,parts:[{text:'Cancel before approval'}],metadata:{junction:{target:b.actor.id,action:'execute'}}}});
    assert.ok((await rpc(c.token,'CancelTask',{id:waiting.result.task.id})).error);
    assert.equal(store.request('canceled-message')?.state,'auth-required');
    const canceled=await rpc(a.token,'CancelTask',{id:waiting.result.task.id});assert.equal(canceled.error,undefined,JSON.stringify(canceled));
    assert.equal(store.request('canceled-message')?.state,'canceled');
    store.decide('alice','canceled-message',true);assert.equal(store.claim('canceled-message'),null,'later approval cannot revive a canceled delivery');
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));db.close();}
});
test('real gateway enforces account, origin and device boundaries before opening native sessions',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'junction-collaboration-auth-'));
  const gateway=createGateway({root:path.resolve('apps/workbench'),data:dir,origin:'http://localhost',junctionPort:1});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  t.after(()=>{gateway.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+(gateway.server.address() as any).port;
  const login=(owner:string)=>{const file=path.join(dir,owner+'.token');fs.writeFileSync(file,'fixture');return gateway.store.activate(gateway.store.activation(owner,file),'fixture-password-123').token;};
  const alice=login('alice'),bob=login('bob'),device=gateway.store.enroll(gateway.store.pair('alice'),'testdevice','Mac');
  const store=new CollaborationStore(gateway.store.db),room=store.create('alice','Space','',{});
  const actor=store.add('alice',room.id,device.device_id,'codex','',{});store.db.prepare('UPDATE collaboration_actors SET task=42 WHERE id=?').run(actor.actor.id);
  store.join('bob',store.invite('alice',room.id));
  let opens=0;gateway.broker.open=async()=>{opens++;throw new Error('Must not open a device');};
  const request=(route:string,token:string,body?:object,origin='http://localhost')=>fetch(base+'/hub/collaboration'+route,{method:body?'POST':'GET',headers:{Cookie:'sw_session='+token,Origin:origin,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  assert.equal((await request('/rooms/'+room.id,bob)).status,200,'membership permits shared records');
  for(const suffix of ['/history','/image?item=x&turn=t&index=0'])assert.equal((await request('/actors/'+actor.actor.id+suffix,bob)).status,404);
  assert.equal((await request('/actors/'+actor.actor.id+'/operation',bob,{operation:'interrupt'})).status,404);
  assert.equal((await request('/rooms/'+room.id+'/actors',bob,{device:device.device_id,agent:'codex'})).status,404);
  assert.equal((await request('/rooms',alice,{environment:{device:device.device_id}},'https://foreign.example')).status,403);
  const incoming=await request('/messages',bob,{id:'foreign-request',room:room.id,target:actor.actor.id,text:'Work',source:actor.actor.id});
  assert.equal(incoming.status,200);const message=await incoming.json() as any;assert.equal(message.state,'auth-required');assert.equal(message.source,null);
  assert.equal((await request('/messages/foreign-request/decision',bob,{accept:true})).status,404);
  assert.equal(opens,0,'sharing, browsing and unapproved requests never open an execution tunnel');
  assert.equal((await fetch(base+'/hub/collaboration',{headers:{Authorization:'Bearer '+actor.token}})).status,401,'actor credentials cannot impersonate an owner');
  gateway.store.revoke(device.device_id,'alice');
  assert.equal((await fetch(base+'/a2a/participants',{headers:{Authorization:'Bearer '+actor.token}})).status,401,'device revocation invalidates its actor credential');
});
