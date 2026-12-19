import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readReleaseArtifacts, publishRelease } from './publish-release.mjs';
import { installReleaseDependencies } from './release-dependencies.mjs';

const execute=promisify(execFile);
const defaultRun=async(command,args,options={})=>execute(command,args,{timeout:600000,maxBuffer:4*1024*1024,...options});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function health(url,revision) {
  for(let i=0;i<40;i++) {
    try {
      const response=await fetch(url,{signal:AbortSignal.timeout(2000)}), result=await response.json();
      if(response.ok && result.service==='switchyard-cloud' && (!revision || result.revision===revision))return;
    } catch {}
    await delay(500);
  }
  throw Error('The gateway did not pass release health verification.');
}
async function point(file,target) {
  const temporary=file+'.'+randomUUID();
  try { await fs.symlink(target,temporary);await fs.rename(temporary,file); }
  finally { await fs.rm(temporary,{force:true}); }
}

/** Deploy the web/gateway and publish the SAME verified node artifact. */
export async function deployCloudRelease(artifacts,base,options={}) {
  const started=performance.now();
  const {manifest}=await readReleaseArtifacts(artifacts);
  const executeCommand=options.run || defaultRun, check=options.health || health;
  const node=options.node || process.execPath, npm=options.npm || path.join(path.dirname(node),'npm');
  const run=(command,args,settings={})=>executeCommand(command,args,{...settings,
    env:{...process.env,...settings.env,PATH:path.dirname(node)+path.delimiter+(settings.env?.PATH || process.env.PATH || '/usr/bin:/bin')}});
  const service=options.service || 'switchyard-cloud', healthUrl=options.healthUrl || 'http://127.0.0.1:8780/healthz';
  const data=options.data || path.join(base,'data');
  const current=path.join(base,'current'), previous=await fs.readlink(current);
  const lock=path.join(base,'release.lock');await fs.mkdir(lock,{mode:0o700});
  const downloads=path.join(base,'downloads');
  const backup=path.join(base,'backups','release-'+manifest.revision.slice(0,12)+'-'+randomUUID());
  const release=path.join(base,'releases',manifest.revision.slice(0,12)+'-'+manifest.artifacts.node.slice(0,12));
  let switched=false, snapshotted=false, dependencies={mode:'already-installed'};
  const pointers=['release.json','node.tar.gz','node.tar.gz.sha256'], existing=new Set();
  try {
    await fs.mkdir(backup,{recursive:true,mode:0o700});
    for(const name of pointers)try { await fs.copyFile(path.join(downloads,name),path.join(backup,name));existing.add(name); }
    catch(error){if(error.code!=='ENOENT')throw error;}
    snapshotted=true;
    await fs.writeFile(path.join(backup,'previous.json'),JSON.stringify({current:previous,revision:manifest.revision}),{mode:0o600});
    await run(node,['--import','tsx',path.join(current,'server/cloud/admin.ts'),'backup',path.join(backup,'gateway.sqlite3')],
      {cwd:current,env:{...process.env,SWITCHYARD_CLOUD_DATA:data}});
    // An existing installed release is immutable and can be reused for rollback.
    try { await fs.access(path.join(release,'.installed')); }
    catch {
      const work=release+'.preparing-'+randomUUID();await fs.mkdir(work,{recursive:true,mode:0o755});
      await run('tar',['-xzf',path.join(artifacts,'node.tar.gz'),'-C',work]);
      const source=JSON.parse(await fs.readFile(path.join(work,'release-source.json'),'utf8'));
      if(source.dirty!==false || source.revision!==manifest.revision || source.version!==manifest.version)throw Error('The bundled source identity does not match the release manifest.');
      dependencies=await installReleaseDependencies({directory:work,previous:path.resolve(base,previous),node,npm,run,
        report:options.report,
        verify:directory=>run(node,['--import','tsx','--input-type=module','-e',
          "import { createRequire } from 'node:module'; for (const workspace of ['apps/workbench','services/junction/gateway']) {const require=createRequire(process.cwd()+'/'+workspace+'/package.json'); const Database=require('better-sqlite3'); const db=new Database(':memory:'); if(db.prepare('select 1 as ok').get().ok!==1)throw Error('database check'); db.close();} const require=createRequire(process.cwd()+'/apps/workbench/package.json'); require('node-pty'); await import('./services/junction/gateway/gateway.ts');"],{cwd:directory}),
      });
      await fs.copyFile(path.join(artifacts,'release.json'),path.join(work,'release.json'));
      await fs.writeFile(path.join(work,'.installed'),'');
      await run('chmod',['-R','a+rX',work]);
      await fs.rename(work,release);
    }
    await point(current,release);switched=true;
    await run('systemctl',['restart',service]);
    await check(healthUrl,manifest.revision);
    await publishRelease(artifacts,downloads);
    return {revision:manifest.revision,bundle_hash:manifest.artifacts.node,release,backup,dependencies,duration_ms:Math.round(performance.now()-started)};
  } catch(error) {
    if(snapshotted)for(const name of pointers) {
      const file=path.join(downloads,name);
      if(existing.has(name)) {
        const temporary=file+'.rollback-'+randomUUID();await fs.copyFile(path.join(backup,name),temporary);await fs.rename(temporary,file);
      } else await fs.rm(file,{force:true});
    }
    if(switched) {
      await point(current,previous);await run('systemctl',['restart',service]);await check(healthUrl);
    }
    throw error;
  } finally { await fs.rmdir(lock); }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [artifacts,base]=process.argv.slice(2);
  if(!artifacts || !base)throw Error('Usage: node cloud-release.mjs ARTIFACTS CLOUD_ROOT');
  console.log(JSON.stringify(await deployCloudRelease(path.resolve(artifacts),path.resolve(base),{
    service:process.env.JUNCTION_GATEWAY_SERVICE,healthUrl:process.env.JUNCTION_GATEWAY_HEALTH,
    data:process.env.SWITCHYARD_CLOUD_DATA,
    report:event=>console.log(JSON.stringify(event)),
  }),null,2));
}
