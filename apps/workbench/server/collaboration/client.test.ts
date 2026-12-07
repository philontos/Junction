import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';

test('Agent CLI reports RPC errors with a stable request ID, retries identical content and correlates replies', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'junction-agent-tools-'));
  const seen:any[]=[];let fail=true;
  const token='a'.repeat(43);
  const server=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    res.setHeader('content-type','application/json');
    if(req.url==='/a2a/messages/work'){res.end(JSON.stringify({source:'source',target:'receiver'}));return;}
    if(req.url==='/a2a/context-snapshots'){res.end(JSON.stringify({snapshot_id:body.id,sources:body.sources}));return;}
    seen.push(body);
    if(fail){res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,error:{code:-32000,message:'Synthetic pending failure'}}));return;}
    res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{task:{id:'a2a-task',metadata:{requestId:body.params.message.messageId}}}}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();server.close();await fs.rm(dir,{recursive:true,force:true});});
  for(const name of ['client.mjs','context-reader.mjs'])await fs.copyFile(new URL('./'+name,import.meta.url),path.join(dir,name));
  await fs.writeFile(path.join(dir,'connection.json'),JSON.stringify({url:'http://127.0.0.1:'+(server.address() as any).port+'/a2a',token,room:'fixture-room'}),{mode:0o600});
  const content=path.join(dir,'input.txt');await fs.writeFile(content,'Synthetic task only');
  const run=(args:string[])=>promisify(execFile)(process.execPath,[path.join(dir,'client.mjs'),...args]);
  await assert.rejects(run(['send','receiver','--execute',content,'--id','delivery']),error=>{
    const e=error as any;assert.equal(JSON.parse(e.stderr).request_id,'delivery');assert.match(e.stderr,/Synthetic pending failure/);assert.ok(!e.stderr.includes(token));return true;
  });
  fail=false;
  const sent=JSON.parse((await run(['send','receiver','--execute',content,'--id','delivery'])).stdout);
  assert.equal(sent.request_id,'delivery');assert.deepEqual(seen[0],seen[1],'network recovery reuses exactly one immutable request');
  await fs.writeFile(content,'Changed content');
  await assert.rejects(run(['send','receiver','--execute',content,'--id','delivery']),/different content/);
  assert.equal(seen.length,2,'changed content cannot cross the network under a previously used ID');
  await run(['reply','work','--completed',content,'--id','result']);
  assert.deepEqual(seen.at(-1).params.message.metadata.junction,{target:'source',action:'receive',reply_to:'work',reply_kind:'completed'});
  const snapshot=JSON.parse((await run(['context','snapshot','source,another','--id','snapshot'])).stdout);
  assert.deepEqual(snapshot,{snapshot_id:'snapshot',sources:['source','another']});
  assert.equal((await fs.stat(path.join(dir,'outgoing','delivery.json'))).mode & 0o777,0o600);
});
