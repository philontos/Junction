import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { deployCloudRelease } from './cloud-release.mjs';

test('cloud web is verified before publication; failed startup restores the previous web and downloads',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'junction-cloud-release-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const artifacts=path.join(base,'artifacts'), source=path.join(base,'source');
  await fs.mkdir(artifacts);await fs.mkdir(source);await fs.mkdir(path.join(base,'downloads'));
  const manifest={schema_version:'junction.release/1',dirty:false,revision:'a'.repeat(40),version:'0.5.0',artifacts:{}};
  await fs.writeFile(path.join(source,'release-source.json'),JSON.stringify(manifest));
  for(const kind of ['node','junction']){
    const file=path.join(artifacts,kind+'.tar.gz');
    execFileSync('tar',['-czf',file,'-C',source,'.']);
    manifest.artifacts[kind]=crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  await fs.writeFile(path.join(artifacts,'release.json'),JSON.stringify(manifest));
  await fs.mkdir(path.join(base,'releases','old'),{recursive:true});
  await fs.symlink('releases/old',path.join(base,'current'));
  const pointer=path.join(base,'downloads/release.json');
  await fs.writeFile(pointer,'old manifest');
  await fs.writeFile(path.join(base,'downloads/node.tar.gz'),'old bundle');
  await fs.writeFile(path.join(base,'downloads/node.tar.gz.sha256'),'old hash');
  let fail=true, checks=0;
  const commands=[];
  const options={
    run:async(command,args,options)=>{
      commands.push([command,...args]);
      if(command==='tar')execFileSync(command,args);
      if(args.includes('backup'))await fs.writeFile(args.at(-1),'synthetic database backup');
    },
    health:async(_url,revision)=>{
      checks++;
      if(!revision){assert.equal(await fs.readlink(path.join(base,'current')),'releases/old');return;}
      const current=JSON.parse(await fs.readFile(path.join(base,'current/release-source.json'),'utf8'));
      assert.equal(current.revision,revision);
      assert.equal(await fs.readFile(pointer,'utf8'),'old manifest','download pointer remains old until web health succeeds');
      if(fail)throw Error('synthetic startup failure');
    },
  };
  await assert.rejects(deployCloudRelease(artifacts,base,options),/synthetic startup failure/);
  assert.equal(await fs.readlink(path.join(base,'current')),'releases/old');
  assert.equal(await fs.readFile(pointer,'utf8'),'old manifest');
  assert.equal(await fs.readFile(path.join(base,'downloads/node.tar.gz'),'utf8'),'old bundle');
  fail=false;
  const result=await deployCloudRelease(artifacts,base,options);
  assert.equal(result.bundle_hash,manifest.artifacts.node);
  assert.equal(JSON.parse(await fs.readFile(pointer,'utf8')).artifacts.node,result.bundle_hash);
  assert.equal(await fs.readlink(path.join(base,'current')),result.release);
  assert.ok(commands.some(command=>command.includes('backup')));
  assert.equal(checks,3);
});
