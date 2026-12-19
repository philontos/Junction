import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const root=fileURLToPath(new URL('..',import.meta.url));
const [host,base]=process.argv.slice(2);
if(!host || !/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(host) || !base || !/^\/[A-Za-z0-9_./-]+$/.test(base) || base.split('/').includes('..')) {
  throw Error('Usage: npm run release:cloud -- SSH_HOST /absolute/cloud/root');
}
const started=performance.now();
const run=(phase,command,args)=>{
  const start=performance.now();
  console.log(JSON.stringify({phase,step:'start'}));
  execFileSync(command,args,{cwd:root,stdio:'inherit'});
  console.log(JSON.stringify({phase,duration_ms:Math.round(performance.now()-start)}));
};
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
run('fetch','git',['fetch','origin','main']);
run('typecheck','npm',['run','typecheck']);
run('upgrade-tests','npm',['run','test:node-upgrade']);
run('build',process.execPath,['deploy/release.mjs']);
const stage=base+'/staging/release-'+randomUUID();
run('prepare-upload','ssh',[host,'mkdir -p -- '+quote(stage)]);
run('upload','scp',[...['node.tar.gz','junction.tar.gz','release.json'].map(name=>path.join(root,'dist',name)),
  ...['publish-release.mjs','cloud-release.mjs','release-dependencies.mjs'].map(name=>path.join(root,'deploy',name)),host+':'+stage+'/']);
const remoteNode=process.env.JUNCTION_REMOTE_NODE || 'node';
run('deploy','ssh',[host,[remoteNode,stage+'/cloud-release.mjs',stage,base].map(quote).join(' ')]);
console.log(JSON.stringify({phase:'release',duration_ms:Math.round(performance.now()-started)}));
