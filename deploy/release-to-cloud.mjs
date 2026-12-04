import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const root=fileURLToPath(new URL('..',import.meta.url));
const [host,base]=process.argv.slice(2);
if(!host || !/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(host) || !base || !/^\/[A-Za-z0-9_./-]+$/.test(base) || base.split('/').includes('..')) {
  throw Error('Usage: npm run release:cloud -- SSH_HOST /absolute/cloud/root');
}
const run=(command,args)=>execFileSync(command,args,{cwd:root,stdio:'inherit'});
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
run('git',['fetch','origin','main']);
run('npm',['run','typecheck']);
run('npm',['run','test:node-upgrade']);
run(process.execPath,['deploy/release.mjs']);
const stage=base+'/staging/release-'+randomUUID();
run('ssh',[host,'mkdir -p -- '+quote(stage)]);
run('scp',[...['node.tar.gz','junction.tar.gz','release.json'].map(name=>path.join(root,'dist',name)),
  path.join(root,'deploy/publish-release.mjs'),path.join(root,'deploy/cloud-release.mjs'),host+':'+stage+'/']);
const remoteNode=process.env.JUNCTION_REMOTE_NODE || 'node';
run('ssh',[host,[remoteNode,stage+'/cloud-release.mjs',stage,base].map(quote).join(' ')]);
