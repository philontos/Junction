// Private per-session connector. Never print the credential or put it in prompts.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
const config=JSON.parse(await fs.readFile(new URL('./connection.json',import.meta.url),'utf8'));
const args=process.argv.slice(2),[command,target,mode]=args;
const contextFlag=args.indexOf('--contexts');
const contexts=contextFlag>=0?(args[contextFlag+1] || '').split(',').filter(Boolean):[];
const file=args[3]?.startsWith('--')?undefined:args[3];
const headers={Authorization:'Bearer '+config.token,'content-type':'application/json','A2A-Version':'1.0',
  'A2A-Extensions':'https://github.com/philontos/Junction/blob/main/docs/a2a-collaboration.md'};
let url=config.url,body;
if(command==='workspaces') url+='/workspaces';
else if(command==='request-workspace' && target){url+='/workspaces';body={source:target};}
else if(command==='list' || command==='inbox') url+='/'+(command==='list'?'participants':'inbox');
else if(command==='send' && target && ['--receive','--execute'].includes(mode)) {
  let text=file?await fs.readFile(file,'utf8'):'';
  if(!file) for await (const chunk of process.stdin) text+=chunk;
  if(!text.trim()) throw new Error('Provide message content on stdin or in a text file.');
  body={jsonrpc:'2.0',id:crypto.randomUUID(),method:'SendMessage',params:{message:{messageId:crypto.randomUUID(),role:'ROLE_USER',contextId:config.room,
    parts:[{text}],extensions:['https://github.com/philontos/Junction/blob/main/docs/a2a-collaboration.md'],metadata:{junction:{target,action:mode==='--receive'?'receive':'execute',...(contexts.length?{contexts}:{})}}}}};
} else if(command==='status' && target) body={jsonrpc:'2.0',id:crypto.randomUUID(),method:'GetTask',params:{id:target}};
else throw new Error('Usage: node client.mjs list | inbox | send ACTOR_ID --receive|--execute [text-file] [--contexts ID,ID] | status A2A_TASK_ID | workspaces | request-workspace SOURCE_ACTOR_ID');
const response=await fetch(url,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(135000)});
if(!response.ok) throw new Error('Collaboration service returned HTTP '+response.status);
process.stdout.write(JSON.stringify(await response.json(),null,2)+'\n');
