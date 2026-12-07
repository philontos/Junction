// Private per-instance connector. Credentials never appear in tool output.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {readContext} from './context-reader.mjs';

const base=path.dirname(fileURLToPath(import.meta.url)),args=process.argv.slice(2);
const [command,target,mode]=args,extension='https://github.com/philontos/Junction/blob/main/docs/a2a-collaboration.md';
const option=name=>{const i=args.indexOf(name);if(i<0)return undefined;if(!args[i+1] || args[i+1].startsWith('--'))throw Error('Missing '+name+' value.');return args[i+1];};
const valid=id=>typeof id==='string' && /^[\w-]{1,80}$/.test(id);
let requestId;
try {
  if(command==='context' && target!=='snapshot') {
    console.log(JSON.stringify(await readContext(base,args.slice(1)),null,2));
  } else {
    const config=JSON.parse(await fs.readFile(path.join(base,'connection.json'),'utf8'));
    const headers={Authorization:'Bearer '+config.token,'content-type':'application/json','A2A-Version':'1.0','A2A-Extensions':extension};
    async function request(suffix='',body) {
      const response=await fetch(config.url+suffix,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(135000)});
      const value=await response.json();
      if(!response.ok || value.error)throw Error(value.error?.message || value.error || 'Collaboration service returned HTTP '+response.status);
      return value;
    }
    let value;
    if(command==='list')value=await request('/participants');
    else if(command==='workspaces')value=await request('/workspaces');
    else if(command==='request-workspace' && valid(target))value=await request('/workspaces',{source:target});
    else if(command==='inbox') {
      const query=new URLSearchParams();if(args.includes('--unread'))query.set('unread','true');
      if(option('--after'))query.set('after',option('--after'));
      value=await request('/mailbox?'+query);
    } else if(['message','receipt','ack'].includes(command) && valid(target)) {
      value=await request('/messages/'+target+(command==='ack'?'/read':''),command==='ack'?{}:undefined);
    } else if(command==='status' && valid(target)) {
      value=await request('',{jsonrpc:'2.0',id:crypto.randomUUID(),method:'GetTask',params:{id:target}});
    } else if(command==='context' && target==='snapshot') {
      requestId=option('--id') || crypto.randomUUID();
      const sources=(mode || '').split(',');
      if(!valid(requestId) || !sources.length || sources.some(id=>!valid(id)))throw Error('Provide exact source IDs and a valid snapshot ID.');
      value=await request('/context-snapshots',{id:requestId,sources});
    } else if(['send','reply'].includes(command) && valid(target)) {
      const reply=command==='reply';
      if(!(reply?['--receive','--progress','--completed','--failed']:['--receive','--execute']).includes(mode))throw Error('Choose an explicit message action.');
      const file=args[3] && !args[3].startsWith('--')?args[3]:undefined;
      let text=file?await fs.readFile(file,'utf8'):'';
      if(!file)for await(const chunk of process.stdin){text+=chunk;if(text.length>64000)throw Error('Message exceeds 64000 characters.');}
      if(!text.trim() || text.length>64000)throw Error('Provide 1–64000 characters on stdin or in a text file.');
      const contexts=(option('--contexts') || '').split(',').filter(Boolean);
      if(contexts.some(id=>!valid(id)))throw Error('Invalid Context source ID.');
      let recipient=target,link={};
      if(reply) {
        const original=await request('/messages/'+target);
        if(!original.source)throw Error('This request has no sending Agent.');
        recipient=original.source;link={reply_to:target,reply_kind:mode==='--receive'?'message':mode.slice(2)};
      }
      requestId=option('--id') || crypto.randomUUID();
      if(!valid(requestId))throw Error('Invalid request ID.');
      const body={jsonrpc:'2.0',id:requestId,method:'SendMessage',params:{message:{messageId:requestId,role:'ROLE_USER',contextId:config.room,
        parts:[{text}],extensions:[extension],metadata:{junction:{target:recipient,action:mode==='--execute'?'execute':'receive',...link,...(contexts.length?{contexts}:{})}}}}};
      const outgoing=path.join(base,'outgoing');await fs.mkdir(outgoing,{recursive:true,mode:0o700});
      const journal=path.join(outgoing,requestId+'.json'),serialized=JSON.stringify(body);
      try{await fs.writeFile(journal,serialized,{flag:'wx',mode:0o600});}
      catch(error){if(error.code!=='EEXIST')throw error;if(await fs.readFile(journal,'utf8')!==serialized)throw Error('Request ID was already used for different content.');}
      value={request_id:requestId,a2a:await request('',body)};
    } else throw Error('Usage: list | inbox [--unread] [--after CURSOR] | message ID | ack ID | send ACTOR --receive|--execute [file] [--contexts ID,ID] [--id ID] | reply REQUEST --receive|--progress|--completed|--failed [file] [--id ID] | receipt REQUEST | status A2A_TASK | context snapshot SOURCE[,SOURCE] [--id ID] | context info SNAPSHOT [SOURCE] | context messages SNAPSHOT SOURCE [OFFSET] [LIMIT] | context search SNAPSHOT SOURCE QUERY [OFFSET] | context message SNAPSHOT SOURCE MESSAGE [OFFSET] | workspaces | request-workspace ACTOR');
    console.log(JSON.stringify(value,null,2));
  }
} catch(error) {
  console.error(JSON.stringify({error:error.message,...(requestId?{request_id:requestId,note:'Do not send a new ID to recover an uncertain delivery. Check receipt ID; a snapshot retry must reuse --id.'}:{})}));
  process.exitCode=1;
}
