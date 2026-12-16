import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../core/schema.js';
import { importLegacyRoom, legacyPanelRecord, migrateLegacyWorkbench, legacyMigrationStatus } from './legacy-workbench.js';
import { legacyRooms, legacyRequests } from '../../../../services/junction/gateway/legacy-workbench.js';
import { createGateway } from '../../../../services/junction/gateway/gateway.js';

function oldCloud(db: Database.Database) {
  db.exec(`CREATE TABLE collaboration_rooms(id TEXT PRIMARY KEY,owner TEXT,title TEXT,description TEXT,environment TEXT);
    CREATE TABLE collaboration_actors(id TEXT PRIMARY KEY,owner TEXT,room TEXT,device TEXT,agent TEXT,description TEXT,task INTEGER,environment TEXT,token_hash TEXT);
    CREATE TABLE collaboration_actor_names(actor TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE collaboration_requests(id TEXT,room TEXT,target TEXT,text TEXT,action TEXT,state TEXT,error TEXT,created INTEGER);`);
  const room=db.prepare('INSERT INTO collaboration_rooms VALUES (?,?,?,?,?)');
  const actor=db.prepare('INSERT INTO collaboration_actors VALUES (?,?,?,?,?,?,?,?,?)');
  for(const [owner,device,id] of [['alice','A','room-a'],['alice','B','room-b'],['bob','A','room-c']]) {
    room.run(id,owner,id,'principles',JSON.stringify({device,repo_id:1}));
    actor.run(id+'-actor',owner,id,device,'codex','role',7,'{}','private-token-hash');
    db.prepare('INSERT INTO collaboration_requests VALUES (?,?,?,?,?,?,?,?)').run(id+'-request',id,id+'-actor','unsent prompt','execute','ready',null,1);
  }
  room.run('empty','alice','Empty','',JSON.stringify({device:'A'}));
}
function local(t: any) {
  const db=new Database(':memory:');t.after(()=>db.close());
  initSchema(db,{didMigrate:false,legacyDir:'',dataDir:''});
  db.prepare("INSERT INTO hosts(id,name,target,kind) VALUES (1,'local','','local')").run();
  db.prepare("INSERT INTO repos(id,name,git_url,host_id) VALUES (1,'repo','git@example',1)").run();
  db.prepare("INSERT INTO tasks(id,repo_id,base_branch,work_branch,title,worktree_path,session,agent,kind) VALUES (7,1,'main','feat/7','old title','/untouched/worktree','original-session','codex','repo')").run();
  db.exec("CREATE TABLE collaboration_bindings(actor TEXT PRIMARY KEY,task INTEGER); INSERT INTO collaboration_bindings VALUES ('room-a-actor',7);");
  return db;
}

test('legacy export is owner/device-scoped, paginated and contains no credentials',t=>{
  const db=new Database(':memory:');t.after(()=>db.close());oldCloud(db);
  const page=legacyRooms(db,'alice','A');
  assert.deepEqual(page.rooms.map(room=>room.id),['room-a','empty']);
  assert.doesNotMatch(JSON.stringify(page),/token_hash|private-token/);
  const insert=db.prepare('INSERT INTO collaboration_requests VALUES (?,?,?,?,?,?,?,?)');
  for(let i=0;i<105;i++)insert.run('request-'+i,'room-a','room-a-actor','draft '+i,'execute','ready',null,i);
  const first=legacyRequests(db,'alice','A','room-a');assert.equal(first.items.length,100);
  const second=legacyRequests(db,'alice','A','room-a',first.next!);assert.equal(second.items.length,6);assert.equal(second.next,null);
  assert.equal(legacyRequests(db,'alice','B','room-a').items.length,0);
  assert.equal(legacyRequests(db,'bob','A','room-a').items.length,0);
  assert.equal((db.prepare("SELECT state FROM collaboration_requests LIMIT 1").get() as any).state,'ready');
});

test('migration groups exact local bindings once and preserves native work and unsent drafts',t=>{
  const db=local(t), before=db.prepare('SELECT * FROM tasks WHERE id=7').get() as any;
  const room={id:'room-a',title:'新任务',description:'principles',environment:{repo_id:1},actors:[
    {id:'room-a-actor',agent:'codex',description:'',name:'Main',environment:{}},
    {id:'draft',agent:'claude',description:'design',name:'CC',environment:{context_source:'room-a-actor'}},
    {id:'unbound',agent:'codex',description:'',task:7,environment:{}},
  ],requests:[{id:'unsent',target:'draft',text:'Do not replay',action:'execute',state:'ready',created:1}]};
  const panel=importLegacyRoom(db,'scope',room,'A');
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=7').get(),{...before,panel_id:panel,title:'Main'});
  assert.equal((db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1);
  const archive=legacyPanelRecord(db,panel);assert.equal(archive.actors.length,3);assert.equal(archive.actors[0].pending_configuration,false);assert.equal(archive.actors[1].pending_configuration,true);assert.equal(archive.requests[0].text,'Do not replay');
  assert.match(archive.issues.join(' '),/未找到本机身份绑定/);
  db.prepare("UPDATE tasks SET title='user rename',panel_id=NULL WHERE id=7").run();
  assert.equal(importLegacyRoom(db,'scope',room,'A'),panel);
  assert.equal((db.prepare('SELECT title FROM tasks WHERE id=7').get() as any).title,'user rename');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM panels').get() as any).n,1);
});

test('a shared room cannot adopt a same-numbered repository from another device',t=>{
  const db=local(t), before=db.prepare('SELECT * FROM tasks WHERE id=7').get();
  const panel=importLegacyRoom(db,'scope',{id:'foreign-room',title:'Shared',description:'',environment:{device:'B',repo_id:1},
    actors:[{id:'room-a-actor',agent:'codex',description:'',task:7,environment:{}}]},'A');
  assert.equal((db.prepare('SELECT repo_id FROM panels WHERE id=?').get(panel) as any).repo_id,null);
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=7').get(),before);
  assert.match(legacyPanelRecord(db,panel).issues.join(' '),/其他设备/);
});

test('bootstrap retries a failed export, never starts work, then stops fetching migrated content',async t=>{
  const db=local(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'junction-migration-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const config=path.join(dir,'node.json');fs.writeFileSync(config,JSON.stringify({server:'https://cloud.test',device_id:'A',device_token:'test'}));
  let fail=true, exports=0;const calls:string[]=[];
  const request=(async(input:any,options:any)=>{
    assert.equal(options.method,undefined,'migration only reads the cloud');calls.push(String(input));
    if(String(input).endsWith('/hub/node'))return Response.json({user_id:'alice',device_id:'A'});
    exports++;
    if(fail)return new Response('',{status:503});
    return Response.json({owner:'alice',device:'A',rooms:[],next:null});
  }) as typeof fetch;
  await migrateLegacyWorkbench(db,config,request);assert.equal(legacyMigrationStatus.state,'pending');
  fail=false;await migrateLegacyWorkbench(db,config,request);assert.equal(legacyMigrationStatus.state,'completed');
  const count=exports;await migrateLegacyWorkbench(db,config,request);assert.equal(exports,count);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1);
});

test('gateway has no cloud task authority and exposes migration only to the owning device',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'junction-thin-cloud-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const gateway=createGateway({root:path.resolve('apps/workbench'),data:dir,origin:'http://localhost'});t.after(()=>gateway.close());
  assert.equal(gateway.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='collaboration_requests'").get(),undefined);
  gateway.store.activate(gateway.store.activation('alice'),'long-test-password');
  const a=gateway.store.enroll(gateway.store.pair('alice'),'aaaaaaaa','A');
  oldCloud(gateway.store.db);
  gateway.store.db.prepare("UPDATE collaboration_rooms SET environment=? WHERE id='room-a'").run(JSON.stringify({device:a.device_id}));
  gateway.store.db.prepare("UPDATE collaboration_actors SET device=? WHERE id='room-a-actor'").run(a.device_id);
  await new Promise<void>(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(gateway.server.address() as any).port;
  for(const route of ['/hub/collaboration/messages','/hub/context/contexts','/v1/me'])assert.equal((await fetch(url+route)).status,410);
  assert.equal((await fetch(url+'/hub/node/legacy-workbench')).status,401);
  const response=await fetch(url+'/hub/node/legacy-workbench',{headers:{authorization:'Bearer '+a.device_token}});
  const result=await response.json() as any;assert.equal(result.device,a.device_id);assert.deepEqual(result.rooms.map((r:any)=>r.id),['room-a']);
  assert.equal((gateway.store.db.prepare("SELECT state FROM collaboration_requests LIMIT 1").get() as any).state,'ready');
});
