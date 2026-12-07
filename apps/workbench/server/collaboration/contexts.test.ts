import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {initSchema} from '../core/schema.js';
import {captureContextBundle} from './contexts.js';
import {readContext} from './context-reader.mjs';
import {cleanupTask} from '../task/lifecycle.js';

test('two native sources become private, pinned and queryable Context snapshots without altering evidence',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'junction-context-bundle-')),db=new Database(':memory:');
  initSchema(db,{didMigrate:false,legacyDir:dir,dataDir:dir});
  db.prepare("INSERT INTO hosts(id,name,target,kind,status) VALUES (1,'local','','local','online')").run();
  db.exec('CREATE TABLE collaboration_bindings(actor TEXT PRIMARY KEY,task INTEGER)');
  const sources=[{id:'source-a',name:'方案',task:1,agent:'codex'},{id:'source-b',name:'数据',task:2,agent:'claude'}].map(p=>({...p,room:'room',device:'mac',owner:'alice'}));
  const raws=new Map<number,Buffer>(),requests:any[]=[],revisions=new Map();
  for(const source of sources) {
    db.prepare("INSERT INTO tasks(id,host_id,kind,repo_id,base_branch,work_branch,worktree_path,title,cwd,cwd_mode,session,agent,status) VALUES (?,1,'directory',0,'','','',?,?,'existing',?,?,'running')").run(source.task,source.name,dir,'session-'+source.task,source.agent);
    db.prepare('INSERT INTO collaboration_bindings VALUES (?,?)').run(source.id,source.task);
    const raw=Buffer.from(JSON.stringify({role:'user',text:source.name})+'\n'+(source.task===2?'{"incomplete":':''));
    raws.set(source.task,raw);await fs.writeFile(path.join(dir,source.task+'.jsonl'),raw);
  }
  const client:any={config:{url:'http://127.0.0.1:8768'},async request(route:string,init:any){
    if(route==='/v1/me')return {user_id:'alice'};
    const query=new URL(route,'http://localhost').searchParams,raw=Buffer.from(init.body);requests.push({query,raw});
    assert.equal(query.get('shared'),'false');assert.match(query.get('source_key')!,/^collaboration:fixture:room:source-/);
    assert.ok(!raw.includes('incomplete'));const id=crypto.randomUUID(),context_id=crypto.randomUUID();
    revisions.set(id,{context_id,raw,extensions:JSON.parse(query.get('extensions')!)});return {id,context_id,status:'ok',message_count:1};
  },async snapshot(context:string,revision:string){const r=revisions.get(revision);assert.equal(context,r.context_id);return {
    meta:{id:context,revision:{id:revision,source_sha256:crypto.createHash('sha256').update(r.raw).digest('hex')}},
    normalized:{schema_version:'junction.context/1',session:{messages:[{id:'m1',role:'user',content:[{kind:'text',text:JSON.parse(r.raw.toString()).text}]}],turns:[]},records:[],diagnostics:[],extensions:r.extensions},
  };}};
  const env:any={db,dataDir:dir,ns:'fixture',client,runner:{exec:async()=>{throw new Error('not a git repo');}},locate:async(_runner:any,task:any)=>path.join(dir,task.id+'.jsonl'),
    collect:async()=>({schema_version:'junction.environment/1',captured_at:'2026-12-06T00:00:00Z',groups:{}})};
  const input={id:'delivery',room:{id:'room'},actor:{id:'target',device:'mac',owner:'alice'},contexts:sources};
  try {
    const bundle=await captureContextBundle(env,input);
    assert.equal(bundle.snapshots.length,2);assert.equal(requests.length,2);
    assert.match(bundle.prompt,/2 个独立实例/);assert.match(bundle.prompt,/不授予/);
    assert.ok(bundle.snapshots[1].notes.some((n:any)=>n.code==='incomplete_tail_omitted'));
    for(const source of sources)assert.deepEqual(await fs.readFile(path.join(dir,source.task+'.jsonl')),raws.get(source.task));
    for(const snapshot of bundle.snapshots){
      const actual=JSON.parse(await fs.readFile(path.join(snapshot.directory,'normalized.json'),'utf8'));assert.equal(actual.session.messages[0].content[0].text,snapshot.name);
      assert.equal((await fs.stat(path.join(snapshot.directory,'normalized.json'))).mode & 0o777,0o600);
      assert.equal(JSON.parse(await fs.readFile(path.join(snapshot.directory,'manifest.json'),'utf8')).revision_id,snapshot.revision_id);
      assert.match(execFileSync(process.execPath,[path.join(snapshot.directory,'read.mjs'),'messages','0','10'],{encoding:'utf8'}),new RegExp(snapshot.name));
    }
    const base=path.join(dir,'collaboration','target');
    const info=await readContext(base,['info','delivery']);
    assert.equal(info.sources.length,2);assert.equal('directory' in info.sources[0],false);
    const page=await readContext(base,['messages','delivery','source-a','0','1']);
    assert.match(page.items[0].preview,/方案/);assert.equal(page.next_offset,null);
    assert.equal((await readContext(base,['search','delivery','source-b','数据'])).total,1);
    const full=await readContext(base,['message','delivery','source-b','m1']);
    assert.equal(JSON.parse(full.json).content[0].text,'数据');
    await assert.rejects(readContext(base,['info','../delivery']),/snapshot ID/);
    await assert.rejects(readContext(base,['messages','delivery','other']),/Source/);
    await assert.rejects(readContext(base,['messages','delivery','source-a','-1']),/page/);
    await fs.appendFile(path.join(dir,'1.jsonl'),'new future record\n');
    const retries=await Promise.all([captureContextBundle(env,input),captureContextBundle(env,input)]);
    assert.deepEqual(retries[0].snapshots,bundle.snapshots);assert.equal(retries[1].captured_at,bundle.captured_at);
    assert.equal(requests.length,2,'retry of an existing handle never recaptures future history');
    await assert.rejects(captureContextBundle(env,{...input,contexts:[sources[0]]}),/编号/);
    await assert.rejects(captureContextBundle(env,{...input,id:'invalid',contexts:[{...sources[0],task:2}]}),/不一致/);
    assert.equal(requests.length,2,'a spoofed source fails before uploading');
  }finally{db.close();await fs.rm(dir,{recursive:true,force:true});}
});

test('cleanup cannot remove a worktree with registered live instances',async()=>{
  const db=new Database(':memory:');initSchema(db,{didMigrate:false,legacyDir:'/fixture',dataDir:'/fixture'});
  db.prepare("INSERT INTO hosts(id,name,target,kind,status) VALUES (1,'local','','local','online')").run();
  db.exec("CREATE TABLE collaboration_workspace_members(task INTEGER PRIMARY KEY,primary_task INTEGER); INSERT INTO collaboration_workspace_members VALUES (2,1)");
  for(const id of [1,2])db.prepare("INSERT INTO tasks(id,host_id,kind,repo_id,base_branch,work_branch,worktree_path,title,cwd,session,agent,status) VALUES (?,1,'directory',0,'','','','','/fixture/work','session','codex','running')").run(id);
  let stops=0;const env={db,killSession:async()=>{stops++;},removeWorktree:async()=>assert.fail('no filesystem'),writeManifest:()=>{}};
  assert.equal((await cleanupTask(env,1)).ok,false);assert.equal(stops,0);
  assert.equal((await cleanupTask(env,2)).ok,true);assert.equal((await cleanupTask(env,1)).ok,true);assert.equal(stops,2);db.close();
});
