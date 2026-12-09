import test from 'node:test';
import assert from 'node:assert/strict';
import { createCollaborationStream } from './collaboration-stream.js';

const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
function fixture(t,resolve=async()=>({path:'/nodes/device/pty?session=task-42&protocol=junction-agent/1'})) {
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});
  const sockets=[],writes=[],changes=[];
  const stream=createCollaborationStream({resolve,origin:'https://junction.example/workspace/device/',visible:()=>true,
    change:kind=>changes.push(kind),socket:()=>{
      const ws={readyState:0,send(raw){writes.push({ws,...JSON.parse(raw)});},close(){this.readyState=3;},
        open(){this.readyState=1;this.onopen?.();},frame(frame){this.onmessage?.({data:JSON.stringify(frame)});}};
      sockets.push(ws);return ws;
    }});
  t.after(()=>stream.stop());
  const ready=async(ws,thread='thread-42')=>{
    ws.open();ws.frame({type:'ready',state:{threadId:thread,status:'active',turnId:'turn-42'},models:[],commands:[],interactions:[]});await flush();
  };
  const history=async(ws,items,cursor=null)=>{const request=writes.findLast(w=>w.ws===ws && w.operation==='history');assert.ok(request);ws.frame({type:'response',id:request.id,result:{items,cursor}});await flush();};
  return {stream,sockets,writes,changes,ready,history};
}
test('partial text and progress appear before an item completes or slow history returns',async t=>{
  const f=fixture(t);f.stream.start();await flush();const ws=f.sockets[0];await f.ready(ws);
  ws.frame({type:'delta',id:'answer',turnId:'turn-42',kind:'assistant',field:'text',text:'第一段',length:3});
  assert.equal(f.stream.channel.state.rows[0].text,'第一段');
  assert.equal(f.stream.channel.state.loaded,false,'the history response is still pending');
  ws.frame({type:'delta',id:'answer',turnId:'turn-42',kind:'assistant',field:'text',text:'，第二段',length:7});
  await f.history(ws,[{id:'answer',kind:'assistant',text:'过时的历史'}]);
  assert.equal(f.stream.channel.state.rows[0].text,'第一段，第二段','late history never overwrites newer deltas');
  ws.frame({type:'state',state:{threadId:'thread-42',status:'active',activity:{phase:'thinking'}}});
  assert.equal(f.stream.channel.state.runtime.activity.phase,'thinking');
  assert.equal(f.writes.some(w=>w.type==='command'),false,'observing cannot submit or interrupt');
});
test('reconnect catches up multiple missing pages and preserves a single copy of each row',async t=>{
  const f=fixture(t);f.stream.start();await flush();const first=f.sockets[0];await f.ready(first);
  await f.history(first,[{id:'known',kind:'assistant',text:'已有内容'}]);
  first.onclose({code:1006});assert.equal(f.stream.channel.state.connected,false);
  assert.equal(f.stream.channel.state.rows[0].text,'已有内容');
  t.mock.timers.tick(500);await flush();const next=f.sockets[1];await f.ready(next);
  await f.history(next,[{id:'latest',kind:'assistant',text:'断线后最新'}],'gap');
  assert.equal(f.writes.at(-1).args.cursor,'gap');
  await f.history(next,[{id:'known',kind:'assistant',text:'已有内容'},{id:'middle',kind:'assistant',text:'断线时遗漏'}]);
  assert.deepEqual(f.stream.channel.state.rows.map(r=>r.id),['known','middle','latest']);
  assert.equal(f.writes.some(w=>w.type==='command'),false,'reconnection only reads and never replays an input');
});
test('a quiet socket that stops answering is reconnected after a bounded status probe',async t=>{
  const f=fixture(t);f.stream.start();await flush();const ws=f.sockets[0];await f.ready(ws);await f.history(ws,[]);
  t.mock.timers.tick(10000);await flush();assert.equal(f.writes.at(-1).operation,'status');
  t.mock.timers.tick(8000);await flush();assert.equal(ws.readyState,3);
  t.mock.timers.tick(500);await flush();assert.equal(f.sockets.length,2);
});
test('a failed initial history recovers without a user refresh or a lingering error',async t=>{
  const f=fixture(t);f.stream.start();await flush();const ws=f.sockets[0];await f.ready(ws);
  ws.frame({type:'response',id:f.writes.at(-1).id,error:'暂时读不到历史'});await flush();
  assert.equal(f.stream.channel.state.error,'暂时读不到历史');
  t.mock.timers.tick(10000);await flush();
  ws.frame({type:'response',id:f.writes.at(-1).id,result:{threadId:'thread-42',status:'active'}});await flush();
  await f.history(ws,[{id:'recovered',kind:'assistant',text:'恢复的内容'}]);
  assert.equal(f.stream.channel.state.rows[0].text,'恢复的内容');assert.equal(f.stream.channel.state.error,'');
});
test('switching away ignores late resolution and old socket events, then resumes with history',async t=>{
  let release;const f=fixture(t,()=>new Promise(resolve=>release=resolve));f.stream.start();f.stream.stop();
  release({path:'/nodes/device/pty?session=task-42&protocol=junction-agent/1'});await flush();assert.equal(f.sockets.length,0);
  f.stream.start();release({path:'/nodes/device/pty?session=task-42&protocol=junction-agent/1'});await flush();
  const ws=f.sockets[0];await f.ready(ws);await f.history(ws,[{id:'known',kind:'assistant',text:'已知'}]);
  const late=ws.onmessage;f.stream.stop();late({data:JSON.stringify({type:'delta',id:'stray',kind:'assistant',field:'text',text:'不能串入'})});
  assert.deepEqual(f.stream.channel.state.rows.map(r=>r.id),['known']);
  t.mock.timers.tick(60000);await flush();assert.equal(f.sockets.length,1,'a hidden actor does not reconnect itself');
});
test('unsupported sessions fall back without opening a socket; descriptors cannot change origin',async t=>{
  let path=null;const f=fixture(t,async()=>({path}));f.stream.start();await flush();assert.equal(f.sockets.length,0);assert.equal(f.stream.started,false);
  path='https://foreign.example/nodes/device/pty?protocol=junction-agent/1';t.mock.timers.tick(30000);await flush();assert.equal(f.sockets.length,0);
});
