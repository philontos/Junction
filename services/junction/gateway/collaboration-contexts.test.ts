import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {CollaborationStore} from './collaboration-store.js';
import {CollaborationRuntime} from '../../../apps/workbench/server/collaboration/runtime.js';

function fixture() {
  const db=new Database(':memory:'),store=new CollaborationStore(db),room=store.create('alice','Repo task','',{device:'mac',repo_id:1});
  const create=(name:string,device='mac',r=room.id)=>store.add('alice',r,device,'codex','',{},crypto.randomUUID(),name).actor;
  const a=create('方案'),b=create('数据'),c=create('实现');
  db.prepare('UPDATE collaboration_actors SET task=10 WHERE id=?').run(a.id);
  db.prepare('UPDATE collaboration_actors SET task=11 WHERE id=?').run(b.id);
  return {db,store,room,create,a,b,c};
}
test('named instances of the same tool are independent; retry and rename retain identity',()=>{
  const {db,store,room,a,b}=fixture();
  assert.notEqual(a.id,b.id);
  assert.equal(store.add('alice',room.id,'mac','codex','',{},a.id,'ignored retry name').actor.id,a.id);
  store.rename('alice',a.id,'方案二');assert.equal(store.actor(a.id)?.name,'方案二');assert.equal(store.actor(a.id)?.task,10);
  assert.throws(()=>store.rename('bob',a.id,'other'));
  assert.throws(()=>store.rename('alice',a.id,' '.repeat(3)));
  assert.throws(()=>store.rename('alice',a.id,'x'.repeat(81)));
  assert.equal(store.actor(b.id)?.name,'数据');db.close();
});
test('multi-context references are explicit, same panel and device, immutable and independent of publication',()=>{
  const {db,store,room,create,a,b,c}=fixture();
  const input={id:'multi',room:room.id,target:c.id,text:'结合两份资料',contexts:[a.id,b.id]};
  const result=store.submit({owner:'alice'},input);
  assert.equal(result.state,'ready');assert.deepEqual(JSON.parse(result.contexts),[a.id,b.id]);
  assert.equal(store.submit({owner:'alice'},input).id,'multi');
  assert.throws(()=>store.submit({owner:'alice'},{...input,contexts:[a.id]}));
  const next=store.submit({owner:'alice'},{id:'no-context',room:room.id,text:'继续'});
  assert.equal(next.target,c.id);assert.equal(next.contexts,'[]');
  const otherRoom=store.create('alice','Other','',{device:'mac'}),foreign=create('别的任务','mac',otherRoom.id),remote=create('另一台机器','pc');
  for(const p of [foreign,remote])db.prepare('UPDATE collaboration_actors SET task=12 WHERE id=?').run(p.id);
  for(const contexts of [[foreign.id],[remote.id],[c.id],[a.id,a.id],Array(9).fill(a.id)])assert.throws(()=>store.submit({owner:'alice'},{...input,id:'bad',contexts}));
  assert.deepEqual(store.snapshot('alice',room.id).requests.map(r=>r.contexts),[result.contexts,'[]']);db.close();
});
test('untrusted material provenance propagates through context references',()=>{
  const {db,store,room,a,c}=fixture();store.join('bob',store.invite('alice',room.id));
  const other=store.add('bob',room.id,'other','kimi','',{}).actor;
  store.submit({owner:'bob',actor:other.id},{id:'foreign',room:room.id,target:a.id,action:'receive',text:'incoming'});
  store.decide('alice','foreign',true);store.claim('foreign');store.finish('foreign','delivered');
  const result=store.submit({owner:'alice',actor:a.id},{id:'forward',room:room.id,target:c.id,text:'use evidence',contexts:[a.id]});
  assert.equal(result.state,'auth-required');assert.deepEqual(JSON.parse(result.origins).sort(),['alice','bob']);db.close();
});
test('workspace joining requires a separate owner approval; references never grant it',()=>{
  const {db,store,room,a,c}=fixture();
  assert.deepEqual(store.workspace(a.id),{workspace:a.id,state:'approved'});
  assert.equal(store.requestWorkspace('alice',c.id,a.id).state,'pending');
  const message={id:'work',room:room.id,target:c.id,text:'edit',contexts:[a.id]};
  assert.throws(()=>store.submit({owner:'alice'},message),/工作区/);
  assert.throws(()=>store.decideWorkspace('bob',c.id,true));
  store.decideWorkspace('alice',c.id,false);assert.throws(()=>store.submit({owner:'alice'},message));
  store.requestWorkspace('alice',c.id,a.id);store.decideWorkspace('alice',c.id,true);
  assert.equal(store.submit({owner:'alice'},message).state,'ready');
  assert.throws(()=>store.requestWorkspace('alice',c.id,c.id),/启动/);
  const grant=store.requestWorkspace('alice',a.id,c.id);assert.equal(grant.workspace,a.id,'a shared instance points at its primary workspace');
  const other=store.add('alice',room.id,'mac','pi','',{},crypto.randomUUID(),'核验').actor;
  db.prepare('UPDATE collaboration_actors SET task=13 WHERE id=?').run(other.id);
  assert.equal(store.requestWorkspace('alice',a.id,other.id).state,'pending');
  store.decideWorkspace('alice',a.id,true,other.id);
  assert.equal(store.workspaceGrants(a.id)[0].state,'approved');
  assert.equal(store.workspace(a.id).workspace,a.id,'additional write registration never changes the existing native session or cwd');db.close();
});
test('native runtime pins contexts once before execution, retains receipts and fails before startup on capture errors',async()=>{
  const db=new Database(':memory:'),calls:any[]=[];
  const env={async contexts(input:any){calls.push('capture');if(input.text==='fail')throw new Error('missing source');return {prompt:'pinned history',snapshots:[{revision_id:'r1'},{revision_id:'r2'}]};},
    async create(input:any,record:(id:number)=>void){calls.push(['create',input.contextPrompt]);record(42);return 42;},async prepare(){},async submit(_id:number,input:any){calls.push(['submit',input.contextPrompt]);}};
  const runtime=new CollaborationRuntime(db,env),input={id:'first',actor:{id:'target'},room:{id:'room'},text:'go',contexts:[{id:'a',task:10},{id:'b',task:11}]};
  const result=await runtime.send(input);assert.equal(result.state,'delivered');assert.equal(result.snapshots.length,2);
  const restarted=new CollaborationRuntime(db,env);await restarted.send(input);
  assert.deepEqual(calls,['capture',['create','pinned history']]);
  await assert.rejects(restarted.send({...input,contexts:[input.contexts[0]]}));
  const failed=await restarted.send({...input,id:'fail',text:'fail',actor:{id:'another'}});
  assert.equal(failed.state,'failed');assert.equal(failed.task,null);assert.equal(calls.length,3);db.close();
});
