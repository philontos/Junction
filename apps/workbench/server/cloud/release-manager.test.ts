import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReleaseManager } from './release-manager.js';

test('cleanup protects current, processes, live task references, rollback and borrowed dependencies', async t => {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'junction-release-manager-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const now=Date.now(), ids='abcdef'.split('').map(c=>c.repeat(64)+'-node137');
  for(const id of ids){
    const root=path.join(home,'releases',id);
    await fs.mkdir(path.join(root,'apps/workbench'),{recursive:true});
    await fs.writeFile(path.join(root,'.installed'),'');
    await fs.utimes(root,new Date(now-7200000),new Date(now-7200000));
  }
  await fs.rm(path.join(home,'releases',ids[5],'.installed'));
  await fs.utimes(path.join(home,'releases',ids[5]),new Date(now-7200000),new Date(now-7200000));
  const data=path.join(home,'data','instance');
  await fs.mkdir(path.join(data,'session-releases'),{recursive:true});
  await fs.writeFile(path.join(data,'session-releases','0'.repeat(64)+'.json'),JSON.stringify({session:'owned-task',release:ids[2],recorded_at:now-7200000}));
  await fs.writeFile(path.join(home,'rollback-release.json'),JSON.stringify({root:path.join(home,'releases',ids[3],'apps/workbench')}));
  await fs.symlink(path.join(home,'releases',ids[4],'node_modules'),path.join(home,'releases',ids[3],'node_modules'));
  await fs.mkdir(path.join(home,'releases',ids[4],'node_modules'));
  await fs.utimes(path.join(home,'releases',ids[3]),new Date(now-7200000),new Date(now-7200000));
  await fs.utimes(path.join(home,'releases',ids[4]),new Date(now-7200000),new Date(now-7200000));
  let failed=false, referenced=false;
  const manager=new ReleaseManager({nodeHome:home,currentRoot:path.join(home,'releases',ids[0],'apps/workbench'),dataDir:data,
    serviceFile:path.join(home,'test.service'),now:()=>now,tasks:()=>[{id:7,session:'owned-task',title:'Keep task'}],
    run:async(command,args)=>{
      if(failed && command==='ps')throw Error('Process observation failed');
      if(command==='ps')return '101 node '+path.join(home,'releases',ids[1],'packages/agent-adapters/node/claude-host.ts')+(referenced?'\n102 node '+path.join(home,'releases',ids[5],'server/index.ts'):'');
      if(command==='tmux')return 'owned-task|101|0|claude\n';
      return args.slice(1).map(p=>'1024\t'+p).join('\n');
    }});
  const find=async(id:string)=>(await manager.list()).items.find(v=>v.id===id)!;
  assert.ok((await find(ids[0])).reasons.includes('current'));
  assert.ok((await find(ids[1])).reasons.includes('process'));
  assert.deepEqual((await find(ids[2])).tasks,[{id:7,title:'Keep task'}]);
  assert.ok((await find(ids[3])).reasons.includes('rollback'));
  assert.ok((await find(ids[4])).reasons.includes('dependency'));
  assert.equal((await find(ids[5])).can_delete,true);
  await fs.mkdir(path.join(home,'install/lock'),{recursive:true});
  assert.equal((await find(ids[5])).can_delete,false);
  await assert.rejects(manager.remove(ids[5]),/正在安装/);
  await fs.rmdir(path.join(home,'install/lock'));
  referenced=true;
  await assert.rejects(manager.remove(ids[5]),/无法删除/,'usage is checked again when deleting');
  referenced=false;failed=true;
  assert.equal((await manager.list()).complete,false);
  await assert.rejects(manager.remove(ids[5]),/无法删除/);
  failed=false;
  await assert.rejects(manager.remove('../data'),/标识无效/);
  await assert.rejects(manager.remove(ids[0]),/无法删除/);
  assert.equal((await manager.remove(ids[5])).bytes,1048576,'unreferenced legacy directories without .installed can be cleaned');
  await assert.rejects(fs.stat(path.join(home,'releases',ids[5])),{code:'ENOENT'});
  assert.ok((await fs.stat(path.join(home,'releases',ids[0]))).isDirectory());
  assert.ok((await fs.stat(data)).isDirectory());
});

test('batch cleanup keeps progress on the node, rechecks each confirmed release and skips new references',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'junction-batch-cleanup-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const ids='abcd'.split('').map(c=>c.repeat(64)+'-node137');
  for(const id of ids){
    const directory=path.join(home,'releases',id);
    await fs.mkdir(path.join(directory,'apps/workbench'),{recursive:true});
    await fs.utimes(directory,new Date(0),new Date(0));
  }
  const manager=new ReleaseManager({nodeHome:home,currentRoot:path.join(home,'releases',ids[0],'apps/workbench'),dataDir:path.join(home,'data'),
    serviceFile:path.join(home,'fixture.service'),tasks:()=>[],run:async(command,args)=>{
      if(command==='ps'){
        const removed=await fs.access(path.join(home,'releases',ids[1])).then(()=>false,()=>true);
        return removed ? '20 node '+path.join(home,'releases',ids[2],'server/index.ts') : '';
      }
      if(command==='tmux')return '';
      return args.slice(1).map(file=>'1024\t'+file).join('\n');
    }});
  assert.throws(()=>manager.startCleanup(['../data']),/有效/);
  const job=manager.startCleanup([ids[1],ids[2],ids[1]]);
  assert.equal(job.total,2);
  assert.throws(()=>manager.startCleanup([ids[3]]),/正在清理/);
  await assert.rejects(manager.remove(ids[3]),/批量清理/);
  for(let i=0;i<1000 && manager.cleanupStatus()?.status==='running';i++)await new Promise(resolve=>setTimeout(resolve,5));
  const done=manager.cleanupStatus()!;
  assert.equal(done.id,job.id);assert.equal(done.status,'complete');assert.equal(done.processed,2);
  assert.equal(done.deleted,1);assert.equal(done.reclaimed_bytes,1048576);
  assert.deepEqual(done.skipped.map(item=>item.id),[ids[2]]);
  for(const id of [ids[0],ids[2],ids[3]])assert.ok((await fs.stat(path.join(home,'releases',id))).isDirectory());
  assert.equal((await manager.list()).cleanup?.id,job.id,'opening a fresh view recovers the node job');
});
