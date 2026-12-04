import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { requestGateway } from './install-network.js';
import { configureCloudNetworkFromEnv } from './network.js';
import { upgradeConfig, upgradeId, writeUpgradeReceipt, releaseUpgradeLock } from './web-upgrade.js';

async function runInstaller(file:string,code:string,home:string) {
  return new Promise<number>((resolve,reject)=>{
    const child=spawn('/bin/bash',[file,'--code-stdin'],{stdio:['pipe','inherit','inherit'],env:{...process.env,
      SWITCHYARD_NODE_HOME:home,SWITCHYARD_UNATTENDED:'1'}});
    child.once('error',reject);child.once('exit',code=>resolve(code ?? 1));
    child.stdin.on('error',()=>{});child.stdin.end(code+'\n');
  });
}
export async function runWebUpgrade(home:string,code:string,options:{root?:string;run?:typeof runInstaller;request?:typeof requestGateway}={}) {
  const id=upgradeId(code), root=options.root || path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  let issue='service', succeeded=false, owned=false, step='check';
  try {
    if(!/^[a-f0-9]{24}$/.test(code))throw Error('Invalid upgrade input');
    const receipt=JSON.parse(await fs.readFile(path.join(home,'install/web-upgrade.json'),'utf8'));
    if(receipt.installation_id!==id || receipt.pid!==process.pid)throw Error('Upgrade receipt does not match this worker');
    owned=true;
    const config=await upgradeConfig(home);
    const script=await fs.readFile(path.resolve(root,'../../deploy/node/install.sh'),'utf8');
    // Origin replacement is quoted by the installer, so reject shell syntax.
    if(!/^https:\/\/[A-Za-z0-9.:[\]-]+$/.test(config.server))throw Error('Invalid cloud origin');
    const file=path.join(home,'install','web-installer-'+id+'.sh');
    await fs.writeFile(file,script.replaceAll('__SWITCHYARD_ORIGIN__',config.server),{mode:0o600});
    try {
      const exit=await (options.run || runInstaller)(file,code,home);
      const state=await fs.readFile(path.join(home,'install/state'),'utf8').catch(()=>'');
      if(/^(check|runtime|tools|download|dependencies|start|complete)\t/.test(state))step=state.split('\t')[0];
      succeeded=exit===0 && /^complete\tsucceeded\t/.test(state);
      if(!succeeded) {
        const reported=(await fs.readFile(path.join(home,'install/issue'),'utf8').catch(()=>'service')).trim();
        if(/^(network|permission|tools|download|integrity|dependencies|binding|service|rolled_back|unsupported|interrupted)$/.test(reported))issue=reported;
      }
    } finally { await fs.rm(file,{force:true}); }
    if(!succeeded)await (options.request || requestGateway)(config.server,'/hub/installations/progress',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.device_token},
      body:JSON.stringify({code,instance_id:config.instance_id,step,status:'failed',issue})},1).catch(()=>{});
  } finally {
    if(owned){
    await writeUpgradeReceipt(home,{installation_id:id,pid:process.pid,state:succeeded?'succeeded':'failed',issue:succeeded?'none':issue,updated_at:Date.now()});
    await releaseUpgradeLock(home,process.pid);
    }
  }
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  configureCloudNetworkFromEnv();
  const home=process.argv[2];let input='';
  for await(const chunk of process.stdin){input+=chunk;if(input.length>64)throw Error('Invalid upgrade input');}
  if(!home || !path.isAbsolute(home))throw Error('Invalid node directory');
  runWebUpgrade(home,input.trim()).catch(()=>{console.error('升级未完成，请在网页查看状态或改用终端升级。');process.exitCode=1;});
}
