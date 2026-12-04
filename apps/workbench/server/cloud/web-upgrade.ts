import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { installedRelease } from './release.js';
import { nodeRelease } from '../../../../packages/node-transport/release.js';
import { requestGateway } from './install-network.js';

export interface UpgradeReceipt {
  installation_id:string; pid:number; state:'starting'|'running'|'succeeded'|'failed'; issue:string; updated_at:number;
}
export const upgradeId=(code:string)=>createHash('sha256').update(code).digest('hex');
export const processAlive=(pid:number)=>{try{if(!Number.isSafeInteger(pid)||pid<=0)return false;process.kill(pid,0);return true;}catch{return false;}};
export async function writeUpgradeReceipt(home:string, receipt:UpgradeReceipt) {
  const file=path.join(home,'install/web-upgrade.json'), temporary=file+'.'+randomUUID();
  try { await fs.writeFile(temporary,JSON.stringify(receipt),{flag:'wx',mode:0o600});await fs.rename(temporary,file); }
  finally { await fs.rm(temporary,{force:true}); }
}
export async function releaseUpgradeLock(home:string,pid:number) {
  const lock=path.join(home,'install/web-upgrade.lock');
  try {
    if(Number(await fs.readFile(path.join(lock,'pid'),'utf8'))!==pid)return;
    await fs.unlink(path.join(lock,'pid'));await fs.rmdir(lock);
  } catch(error:any) { if(error.code!=='ENOENT')throw error; }
}
export async function upgradeConfig(home:string) {
  const config=JSON.parse(await fs.readFile(path.join(home,'node.json'),'utf8'));
  if(new URL(config.server).protocol!=='https:' || new URL(config.server).origin!==config.server
    || !/^[a-f0-9-]{36}$/.test(config.device_id) || !/^[a-z0-9]{8,64}$/.test(config.instance_id)
    || !/^[A-Za-z0-9_-]{43}$/.test(config.device_token))throw Error('节点配置需要重新检测，请使用终端升级引导。');
  return config as {server:string;device_id:string;instance_id:string;device_token:string};
}

export async function launchUpgradeWorker(home:string,root:string) {
  const output=await fs.open(path.join(home,'install/web-upgrade.log'),'a',0o600);
  try {
    const child=spawn(process.execPath,['--import',path.resolve(root,'../../node_modules/tsx/dist/loader.mjs'),
      path.join(root,'server/cloud/web-upgrade-worker.ts'),home],{cwd:root,detached:true,stdio:['pipe',output.fd,output.fd],
      env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH || '/usr/bin:/bin')}});
    await once(child,'spawn');child.on('error',()=>{});child.stdin!.on('error',()=>{});
    return {pid:child.pid!,send:(code:string)=>new Promise<void>((resolve,reject)=>{
      child.stdin!.once('error',reject);child.stdin!.end(code+'\n',()=>{child.unref();resolve();});
    }),cancel:()=>{child.stdin!.destroy();child.kill();child.unref();}};
  } finally { await output.close(); }
}

/** A fixed, device-bound installation action. No URL or command is accepted. */
export class WebUpgrade {
  private starting=false;
  constructor(private readonly options:{nodeHome:string;root:string;request?:typeof requestGateway;
    launch?:typeof launchUpgradeWorker;alive?:(pid:number)=>boolean}) {}
  async status():Promise<UpgradeReceipt|null> {
    try {
      const receipt=JSON.parse(await fs.readFile(path.join(this.options.nodeHome,'install/web-upgrade.json'),'utf8')) as UpgradeReceipt;
      if(!/^[a-f0-9]{64}$/.test(receipt.installation_id))return null;
      if(['starting','running'].includes(receipt.state) && !(this.options.alive || processAlive)(receipt.pid))return {...receipt,state:'failed',issue:'interrupted'};
      return receipt;
    } catch(error:any) { if(error.code==='ENOENT')return null;throw error; }
  }
  async start(code:unknown) {
    if(typeof code!=='string' || !/^[a-f0-9]{24}$/.test(code))throw Error('升级请求已失效，请重新打开升级引导。');
    const id=upgradeId(code), previous=await this.status();
    if(previous && (previous.installation_id===id || ['starting','running'].includes(previous.state)))return {installation_id:previous.installation_id,accepted:true};
    if(this.starting)throw Error('正在准备升级，请稍后查看进度。');
    this.starting=true;
    const home=this.options.nodeHome, lock=path.join(home,'install/web-upgrade.lock');
    let owned=false, handedOff=false, worker:Awaited<ReturnType<typeof launchUpgradeWorker>>|undefined;
    try {
      if(!installedRelease(this.options.root))throw Error('请先通过云端安装引导更新一次节点。');
      const config=await upgradeConfig(home);
      await fs.mkdir(path.dirname(lock),{recursive:true,mode:0o700});
      try { await fs.access(path.join(home,'install/lock'));throw Error('此设备正在安装或清理版本，请稍后再升级。'); }
      catch(error:any) { if(error.code!=='ENOENT')throw error; }
      try { await fs.mkdir(lock,{mode:0o700}); }
      catch(error:any) {
        if(error.code!=='EEXIST')throw error;
        const owner=await fs.readFile(path.join(lock,'pid'),'utf8').then(Number,()=>0);
        if((this.options.alive || processAlive)(owner) || (!owner && Date.now()-(await fs.stat(lock)).mtimeMs<30000))throw Error('此设备已有升级正在准备，请查看进度后再试。');
        if(owner)await releaseUpgradeLock(home,owner);else await fs.rmdir(lock);
        await fs.mkdir(lock,{mode:0o700});
      }
      owned=true;await fs.writeFile(path.join(lock,'pid'),String(process.pid),{flag:'wx',mode:0o600});
      await writeUpgradeReceipt(home,{installation_id:id,pid:process.pid,state:'starting',issue:'none',updated_at:Date.now()});
      const claim=await (this.options.request || requestGateway)(config.server,'/hub/installations/claim',{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.device_token},
        body:JSON.stringify({code,instance_id:config.instance_id})},1);
      const body=await claim.json() as any;
      if(!claim.ok)throw Error(body.error || '暂时无法核对升级请求，请使用终端升级引导。');
      if(body.id!==id || body.target?.device_id!==config.device_id || !nodeRelease(body.target))throw Error('升级请求未绑定此设备与正式版本，请重新生成升级引导。');
      worker=await (this.options.launch || launchUpgradeWorker)(home,this.options.root);
      await fs.writeFile(path.join(lock,'pid'),String(worker.pid),{mode:0o600});
      await writeUpgradeReceipt(home,{installation_id:id,pid:worker.pid,state:'running',issue:'none',updated_at:Date.now()});
      await worker.send(code);handedOff=true;
      return {installation_id:id,accepted:true};
    } catch(error) {
      if(owned)await writeUpgradeReceipt(home,{installation_id:id,pid:process.pid,state:'failed',issue:'service',updated_at:Date.now()});
      throw error;
    } finally {
      this.starting=false;
      if(owned && !handedOff){worker?.cancel();await releaseUpgradeLock(home,worker?.pid || process.pid);await releaseUpgradeLock(home,process.pid);}
    }
  }
}
