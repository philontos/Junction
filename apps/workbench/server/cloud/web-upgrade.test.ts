import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebUpgrade, upgradeId, writeUpgradeReceipt } from './web-upgrade.js';
import { runWebUpgrade } from './web-upgrade-worker.js';

const release={revision:'a'.repeat(40),bundle_hash:'b'.repeat(64),version:'0.5.0'};
async function fixture(t:any){
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'junction-web-upgrade-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const bundle=path.join(home,'releases',release.bundle_hash+'-node137'),root=path.join(bundle,'apps/workbench');
  await fs.mkdir(root,{recursive:true});await fs.mkdir(path.join(home,'install'));
  await fs.mkdir(path.join(bundle,'deploy/node'),{recursive:true});
  await fs.writeFile(path.join(bundle,'deploy/node/install.sh'),"#!/bin/bash\norigin='__SWITCHYARD_ORIGIN__'\n");
  await fs.writeFile(path.join(bundle,'release-source.json'),JSON.stringify({...release,dirty:false}));
  await fs.writeFile(path.join(bundle,'package.json'),JSON.stringify({type:'module'}));
  const config={server:'https://example.test',device_id:'1'.repeat(8)+'-1111-1111-1111-'+'1'.repeat(12),instance_id:'aaaaaaaa',device_token:'x'.repeat(43)};
  await fs.writeFile(path.join(home,'node.json'),JSON.stringify(config));
  return {home,root,bundle,config};
}
test('web upgrades bind the configured device and artifact, deduplicate retries and never accept arbitrary commands',async t=>{
  const {home,root,config}=await fixture(t),sent:string[]=[],calls:any[]=[];
  let targetDevice=config.device_id;
  const manager=new WebUpgrade({nodeHome:home,root,alive:()=>true,
    request:async(origin,route,options)=>{calls.push({origin,route,options});const body=JSON.parse(String(options?.body));
      return new Response(JSON.stringify({id:upgradeId(body.code),target:{...release,device_id:targetDevice}}));},
    launch:async()=>({pid:12345,send:async code=>{sent.push(code);},cancel:()=>{}})});
  await assert.rejects(manager.start('$(unsafe)'),/失效/);
  targetDevice='other';await assert.rejects(manager.start('c'.repeat(24)),/未绑定/);assert.equal(sent.length,0);
  targetDevice=config.device_id;
  const accepted=await manager.start('d'.repeat(24));
  assert.equal(accepted.installation_id,upgradeId('d'.repeat(24)));
  assert.equal(calls.at(-1).origin,config.server);assert.match(calls.at(-1).options.headers.Authorization,/^Bearer /);
  assert.deepEqual(await manager.start('e'.repeat(24)),accepted,'another tab recovers the same running installation');
  assert.equal(sent.length,1);
  const restarted=new WebUpgrade({nodeHome:home,root,alive:()=>true});
  assert.equal((await restarted.status())?.installation_id,accepted.installation_id);
  assert.ok(!(await fs.readFile(path.join(home,'install/web-upgrade.json'),'utf8')).includes('d'.repeat(24)),'receipt contains no installation code');
  for(const state of ['succeeded','failed'] as const){
    await writeUpgradeReceipt(home,{installation_id:accepted.installation_id,pid:12345,state,issue:'none',updated_at:Date.now()});
    assert.deepEqual(await manager.start('d'.repeat(24)),accepted,'a replay returns the receipt even after the worker exits');
  }
  assert.equal(sent.length,1);
});
test('the detached worker reuses the pinned installer, reports local-action failures and only records verified completion',async t=>{
  const {home,root}=await fixture(t),code='c'.repeat(24), reports:any[]=[];
  const prepare=async()=>{
    await fs.mkdir(path.join(home,'install/web-upgrade.lock'));
    await fs.writeFile(path.join(home,'install/web-upgrade.lock/pid'),String(process.pid));
    await writeUpgradeReceipt(home,{installation_id:upgradeId(code),pid:process.pid,state:'running',issue:'none',updated_at:Date.now()});
  };
  await prepare();
  await runWebUpgrade(home,code,{root,request:async(_origin,_route,options)=>{reports.push(JSON.parse(String(options?.body)));return new Response('{}');},
    run:async(file,received)=>{assert.equal(received,code);assert.match(await fs.readFile(file,'utf8'),/https:\/\/example.test/);
      await fs.writeFile(path.join(home,'install/state'),'tools\tfailed\tnow');await fs.writeFile(path.join(home,'install/issue'),'tools');return 1;}});
  assert.equal(reports[0].step,'tools');assert.equal(reports[0].issue,'tools');
  assert.equal((await new WebUpgrade({nodeHome:home,root}).status())?.state,'failed');
  await assert.rejects(fs.stat(path.join(home,'install/web-upgrade.lock')),{code:'ENOENT'});
  await prepare();
  await runWebUpgrade(home,code,{root,run:async()=>{await fs.writeFile(path.join(home,'install/state'),'complete\tsucceeded\tnow');return 0;}});
  assert.equal((await new WebUpgrade({nodeHome:home,root}).status())?.state,'succeeded');
});
test('an upgrade worker survives its launching process and receives the code through stdin',async t=>{
  const {home,root,bundle}=await fixture(t);
  const repository=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
  await fs.symlink(path.join(repository,'node_modules'),path.join(bundle,'node_modules'));
  await fs.mkdir(path.join(root,'server/cloud'),{recursive:true});
  const proof=path.join(home,'proof');
  await fs.writeFile(path.join(root,'server/cloud/web-upgrade-worker.ts'),`import fs from 'node:fs';let input='';for await(const part of process.stdin)input+=part;setTimeout(()=>fs.writeFileSync(${JSON.stringify(proof)},String(input.trim().length)),100);`);
  const parent=path.join(home,'parent.mjs');
  await fs.writeFile(parent,`import {launchUpgradeWorker} from ${JSON.stringify(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)),'web-upgrade.ts')).href)};const worker=await launchUpgradeWorker(${JSON.stringify(home)},${JSON.stringify(root)});await worker.send('a'.repeat(24));process.exit(0);`);
  await promisify(execFile)(process.execPath,['--import','tsx',parent],{cwd:repository});
  for(let i=0;i<100;i++){if(await fs.access(proof).then(()=>true,()=>false))break;await new Promise(resolve=>setTimeout(resolve,20));}
  assert.ok(await fs.access(proof).then(()=>true,()=>false),await fs.readFile(path.join(home,'install/web-upgrade.log'),'utf8'));
  assert.equal(await fs.readFile(proof,'utf8'),'24');
});
