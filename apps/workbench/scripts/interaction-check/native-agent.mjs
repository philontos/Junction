// Optional native protocol check: isolated CODEX_HOME, owned daemon, loopback fixture model.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { CodexRpc } from '@junction/agent-adapters/codex-rpc';
import { CodexSession } from '@junction/agent-adapters/codex-session';
import { prepareCodexLaunch, readCodexBinding, stopCodexSession } from '@junction/agent-adapters/codex-binding';
import { codexAdapter } from '@junction/agent-adapters/codex';
import pty from 'node-pty';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-native-session-'));
const binary = process.env.CODEX_BINARY || 'codex';
const env={PATH:process.env.PATH,HOME:root,CODEX_HOME:root,TERM:'dumb',FIXTURE_KEY:'fixture-only',NO_PROXY:'127.0.0.1,localhost,::1',no_proxy:'127.0.0.1,localhost,::1',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',http_proxy:'',https_proxy:'',all_proxy:''};
const sock = path.join(root, 'control.sock'), events = [], requests = [];
let hold = false;
const provider=http.createServer(async (req,res)=>{
  if (req.url !== '/v1/responses') { res.writeHead(404); res.end(); return; }
  requests.push(req.url);
  for await(const chunk of req) {};
  const count=requests.length;
  const item=count===1?{type:'function_call',id:'fc_1',call_id:'call_fixture',name:'exec_command',arguments:JSON.stringify({cmd:'printf fixture',sandbox_permissions:'require_escalated',justification:'Fixture approval only'})}
    :{type:'message',id:'msg_fixture_'+count,role:'assistant',content:[{type:'output_text',text:'fixture complete',annotations:[]}]};
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
  send('response.created',{response:{id:'resp_'+count,status:'in_progress',output:[]}});
  if (hold) return; // An owned in-flight turn for the lifecycle interruption check.
  send('response.output_item.added',{output_index:0,item:{...item,arguments:item.type==='function_call'?'':undefined}});
  if(item.type==='function_call')send('response.function_call_arguments.delta',{output_index:0,item_id:item.id,delta:item.arguments});
  else send('response.output_text.delta',{output_index:0,content_index:0,item_id:item.id,delta:'fixture complete'});
  send('response.output_item.done',{output_index:0,item});
  send('response.completed',{response:{id:'resp_'+count,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}}});res.end();
});
provider.on('connect', (_req,socket)=>socket.destroy());
provider.on('upgrade', (_req,socket)=>socket.destroy());
await new Promise(r=>provider.listen(0,'127.0.0.1',r));
env.HTTP_PROXY=env.http_proxy=`http://127.0.0.1:${provider.address().port}`;
env.HTTPS_PROXY=env.https_proxy=env.HTTP_PROXY;
const config=['-c','model_provider="fixture"','-c','model_providers.fixture.name="Protocol fixture"','-c',`model_providers.fixture.base_url="http://127.0.0.1:${provider.address().port}/v1"`,'-c','model_providers.fixture.env_key="FIXTURE_KEY"','-c','model_providers.fixture.supports_websockets=false','-c','check_for_update_on_startup=false','-c','features.plugins=false','-c','features.apps=false','-c','features.shell_snapshot=false','-c','features.respect_system_proxy=false','-c','features.system_proxy_fallback=false'];
const server=spawn(process.env.CODEX_SERVER_BINARY || binary,[...config,'app-server','--listen','unix://'+sock],{cwd:root,env,detached:true,stdio:['ignore','ignore','pipe']});server.stderr.resume();
const exited=new Promise(resolve=>server.once('exit',resolve));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async condition=>{for(let i=0;i<1200;i++){if(condition())return;await delay(50);}throw Error('timeout '+JSON.stringify({events,requests}));};
const factory=(receive,offline)=>{
  const rpc=new CodexRpc(receive,offline,{binary,socket:sock,env,cwd:root});
  return {close:()=>rpc.close(),send:message=>rpc.send(message),request:async(method,params)=>{
    try{return await rpc.request(method,params);}catch(error){error.method=method;throw error;}
  }};
};
let a,b,c,d,tui,tuiExited;
try {
  for(let i=0;i<100;i++){if(await fs.stat(sock).catch(()=>null))break;await delay(50);}
  a=factory(message=>events.push({source:'original',method:message.method,id:message.id}),()=>{});
  await a.request('initialize',{clientInfo:{name:'fixture_original',version:'1'},capabilities:{experimentalApi:true}});a.send({method:'initialized',params:{}});
  const started=await a.request('thread/start',{cwd:root,model:'gpt-5.4',modelProvider:'fixture',approvalPolicy:'on-request',sandbox:'read-only'});assert.equal(started.modelProvider,'fixture');
  await a.request('turn/start',{threadId:started.thread.id,input:[{type:'text',text:'Fixture request',text_elements:[]}],clientUserMessageId:'client-fixture'});await delay(100);
  b=new CodexSession(started.thread.id,root,e=>events.push(e),factory);await b.open();
  await until(()=>b.interactions.size>0);
  assert.equal([...b.interactions.values()][0].kind,'approval');
  c=new CodexSession(started.thread.id,root,e=>events.push({source:'rejoined',...e}),factory);await c.open();
  await until(()=>c.interactions.size>0);
  assert.equal(c.interactions.size,1);assert.equal(c.state.status,'active');
  await c.answer([...c.interactions.keys()][0],{choice:'decline'});
  await until(()=>b.state.status==='idle');
  const history=await b.history();
  assert.ok(history.items.some(i=>i.clientId==='client-fixture'));
  assert.ok(history.items.some(i=>i.text==='fixture complete'));
  assert.equal(b.interactions.size,0);
  await b.submit('next-fixture','Next turn',[],{model:'gpt-5.4-mini',effort:'low'});
  await until(()=>b.state.status==='idle');
  assert.equal((await b.status()).model,'gpt-5.4-mini');
  const runner={kind:'local',dataDir:root,async exec(){return JSON.stringify({status:'running',cliVersion:'fixture',managedCodexVersion:'fixture',socketPath:sock});}};
  const launchOptions={binary,prompt:'Started by the real TUI',workspaceInstructions:'Fixture workspace contract'};
  const rpcFactory=options=>new CodexRpc(()=>{},()=>{},{...options,env});
  const prepared=await prepareCodexLaunch({runner,session:'owned-fixture',cwd:root,opts:launchOptions},rpcFactory);
  const binding=await readCodexBinding(root,'owned-fixture',root);
  assert.ok(binding?.threadId && binding.threadId!==started.thread.id);
  d=new CodexSession(binding.threadId,root,()=>{},factory);await d.open();
  assert.deepEqual((await d.history()).items,[]);
  assert.equal(requests.length,3,'binding an empty thread makes no model request');
  const argv=codexAdapter.launch({...launchOptions,...prepared});
  let screen='',tuiExit=null;
  tui=pty.spawn(binary,[...config,...argv.slice(1)],{cwd:root,env:{...env,TERM:'xterm-256color'},cols:100,rows:30});
  tui.onData(data=>{screen=(screen+data).slice(-10000);if(data.includes('\x1b[6n'))tui.write('\x1b[1;1R');});
  tuiExited=new Promise(resolve=>tui.onExit(result=>{tuiExit=result;resolve();}));
  const before=requests.length;
  for(let i=0;i<400&&requests.length===before;i++){if(tuiExit)throw Error('fixture TUI exited '+JSON.stringify({tuiExit,screen}));await delay(50);}
  assert.ok(requests.length>before,'real TUI must submit to the prepared fixture endpoint: '+screen);
  await until(()=>d.state.status==='idle');
  assert.equal((await d.history()).items.filter(i=>i.text==='Started by the real TUI').length,1,'initial prompt is sent exactly once');
  hold=true;await d.submit('owned-stop','Stay in progress',[]);await until(()=>d.state.status==='active');
  await stopCodexSession(runner,'owned-fixture',rpcFactory);await until(()=>d.state.status==='idle');
  console.log(JSON.stringify({native_codex:true,exact_thread:true,pending_approval_replayed:true,answer_resolved:true,native_history:true,next_turn_model:true,real_tui_shares_thread:true,task_stop_interrupts:true,provider_requests:requests.length}));
} finally {
  if(b?.state.turnId)await b.interrupt().catch(()=>{});
  a?.close();b?.close();c?.close();d?.close();
  tui?.kill();if(tuiExited)await tuiExited;
  // This is the process group created above, never the user's shared daemon.
  try {process.kill(-server.pid,'SIGTERM');} catch {}
  const forced=setTimeout(()=>{try {process.kill(-server.pid,'SIGKILL');} catch {}},4000);
  provider.closeAllConnections();await new Promise(r=>provider.close(r));await exited;clearTimeout(forced);
  await fs.rm(root,{recursive:true,force:true});
}
