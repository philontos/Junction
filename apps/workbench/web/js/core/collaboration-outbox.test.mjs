import test from 'node:test';
import assert from 'node:assert/strict';
import {createCollaborationOutbox} from './collaboration-outbox.js';

const request=(id,target='a')=>({id,room:'room',target,text:'继续',images:[],references:[],contexts:[],action:'execute'});
const receipt=(id,state='delivered')=>({...request(id),state,error:null,sender:'owner',source:null,images:'[]',references:'[]',contexts:'[]'});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const missing=()=>Promise.reject(Object.assign(Error('missing'),{status:404}));

test('local echo is immediate, actor-scoped, and survives slow confirmation without inventing delivery',async()=>{
  let resolve;
  const outbox=createCollaborationOutbox({post:()=>new Promise(r=>resolve=r),lookup:missing});
  const old={id:'old',kind:'user',text:'继续'};
  const entry=outbox.enqueue(request('one'),[old]);
  assert.deepEqual(outbox.rows('a',[old]).map(r=>r.id),['old','outbox:one']);
  assert.deepEqual(outbox.rows('b',[]),[]);
  assert.equal(entry.state,'sending');
  resolve(receipt('one','ready'));await tick();assert.equal(entry.state,'ready');
  const echo={id:'new',kind:'user',text:'继续'};
  assert.equal(outbox.rows('a',[old,echo]).length,3,'text cannot establish delivery');
  outbox.ingest([receipt('one')],'owner');
  assert.deepEqual(outbox.rows('a',[old,echo]).map(r=>r.id),['old','outbox:one']);
});

test('a lost response is reconciled by ID, never by replaying an accepted or uncertain operation',async()=>{
  let posts=0,retries=0,state='unknown';
  const outbox=createCollaborationOutbox({post:async()=>{posts++;throw Error('offline');},lookup:async id=>receipt(id,state),retry:async()=>{retries++;}});
  const entry=outbox.enqueue(request('one'),[]);await tick();assert.equal(entry.state,'unknown');
  await outbox.check(entry,true);assert.equal(posts,1);assert.equal(retries,0);assert.equal(entry.state,'unknown');
  state='delivered';await outbox.check(entry,true);assert.equal(entry.state,'delivered');assert.equal(posts,1);
});

test('retry reuses immutable payload and ID only after checking that the message is missing or failed',async()=>{
  const sent=[];let lookup=missing;
  const outbox=createCollaborationOutbox({post:async value=>{sent.push({...value});if(sent.length===1)throw Error('offline');return receipt(value.id,'ready');},
    lookup:id=>lookup(id),retry:async id=>{sent.push({retry:id});return receipt(id,'ready');}});
  const entry=outbox.enqueue(request('one'),[]);await tick();
  await outbox.check(entry,true);assert.deepEqual(sent[0],sent[1]);assert.equal(entry.state,'ready');
  outbox.ingest([receipt('one','failed')],'owner');lookup=async id=>receipt(id,'failed');
  await outbox.check(entry,true);assert.deepEqual(sent[2],{retry:'one'});assert.equal(entry.state,'ready');
});

test('exact native identity wins over stale receipts, and repeated text consumes distinct echoes',async()=>{
  const outbox=createCollaborationOutbox({post:async r=>receipt(r.id),lookup:missing});
  const a=outbox.enqueue(request('one'),[]),b=outbox.enqueue(request('two'),[]);await tick();
  const native=[{id:'native-a',kind:'user',text:'继续'},{id:'native-b',kind:'user',text:'继续'}];
  assert.deepEqual(outbox.rows('a',native).map(r=>r.id),['outbox:one','outbox:two']);assert.notEqual(a.echo,b.echo);
  const c=outbox.enqueue(request('three'),native);
  c.state='unknown';
  assert.equal(outbox.rows('a',[...native,{id:'native-c',clientId:'three',kind:'user',text:'继续'}]).length,3);
  assert.equal(c.state,'delivered');outbox.ingest([receipt('three','ready')],'owner');assert.equal(c.state,'delivered');
});

test('reload restores pending messages but not another member’s local outbox',()=>{
  const outbox=createCollaborationOutbox({post:async()=>{},lookup:missing});
  outbox.ingest([receipt('one','dispatching'),{...receipt('other','dispatching'),sender:'someone-else'}],'owner');
  assert.equal(outbox.rows('a',[]).length,1);
  outbox.ingest([receipt('one')],'owner');
  assert.equal(outbox.rows('a',[{id:'native',kind:'user',text:'继续'}]).length,1,'older uncorrelated transcripts do not render a duplicate receipt bubble');
});

test('same-instance input keeps submission order while another instance can submit independently',async()=>{
  const sent=[],finish=new Map();
  const outbox=createCollaborationOutbox({post:r=>{sent.push(r.id);return new Promise(resolve=>finish.set(r.id,resolve));},lookup:missing});
  outbox.enqueue(request('one'),[]);
  const second=outbox.enqueue(request('two'),[]);
  outbox.enqueue(request('other','b'),[]);
  assert.deepEqual(sent,['one','other']);assert.equal(second.state,'queued');
  finish.get('one')(receipt('one','dispatching'));await tick();
  assert.deepEqual(sent,['one','other','two'],'the next input waits for cloud acceptance, not native completion');
  finish.get('two')(receipt('two'));finish.get('other')({...receipt('other'),target:'b'});await tick();
});

test('consecutive local inputs follow native output without overtaking each other as echoes arrive',async()=>{
  const outbox=createCollaborationOutbox({post:async r=>receipt(r.id,'ready'),lookup:missing});
  const native=[{id:'previous',kind:'assistant',text:'previous'}];
  const entries=['one','two','three'].map(id=>outbox.enqueue(request(id),native));
  await tick();
  const order=()=>outbox.rows('a',native).map(row=>row.id);
  assert.deepEqual(order(),['previous','outbox:one','outbox:two','outbox:three']);
  native.push({id:'native-one',kind:'user',clientId:'one',text:'继续'});
  assert.deepEqual(order(),['previous','outbox:one','outbox:two','outbox:three']);
  native.push({id:'tool-one',kind:'tool',text:'result'});
  assert.deepEqual(order(),['previous','outbox:one','tool-one','outbox:two','outbox:three']);
  assert.equal(outbox.rows('a',native).at(-1),entries[2].row,'pending feedback retains the same row');
  native.push({id:'native-two',kind:'user',clientId:'two',text:'继续'});
  assert.deepEqual(order(),['previous','outbox:one','tool-one','outbox:two','outbox:three']);
  native.push({id:'tool-two',kind:'tool',text:'result'},{id:'native-three',kind:'user',clientId:'three',text:'继续'});
  assert.deepEqual(order(),['previous','outbox:one','tool-one','outbox:two','tool-two','outbox:three']);
  assert.ok(entries.every(entry=>entry.state==='delivered'));
});

test('uncertain acceptance holds later input until an exact native receipt releases the queue',async()=>{
  const sent=[];
  const outbox=createCollaborationOutbox({post:async r=>{sent.push(r.id);if(r.id==='one')throw Error('offline');return receipt(r.id);},lookup:missing});
  const first=outbox.enqueue(request('one'),[]),second=outbox.enqueue(request('two'),[]);
  await tick();assert.equal(first.state,'unknown');assert.equal(second.state,'queued');assert.deepEqual(sent,['one']);
  outbox.rows('a',[{id:'native-one',kind:'user',clientId:'one',text:'继续'}]);await tick();
  assert.equal(first.state,'delivered');assert.deepEqual(sent,['one','two']);
});

test('late or paginated history cannot coalesce an identical old message without its send boundary',async()=>{
  const outbox=createCollaborationOutbox({post:async r=>receipt(r.id),lookup:missing});
  const entry=outbox.enqueue(request('one'),[],false);await tick();
  const old={id:'old',kind:'user',text:'继续'};
  assert.deepEqual(outbox.rows('a',[old]).map(r=>r.id),['old','outbox:one']);assert.equal(entry.echo,null);
  const later=outbox.enqueue(request('two'),[{id:'boundary',kind:'assistant',text:'reply'}]);await tick();
  outbox.rows('a',[old]);assert.equal(later.echo,null);
  assert.deepEqual(outbox.rows('a',[old,{id:'native-one',kind:'user',clientId:'one',text:'继续'}]).map(r=>r.id),['old','outbox:one','outbox:two']);
});

test('a confirmed initial launch coalesces its provider-generated input ID without treating text as delivery evidence',async()=>{
  const outbox=createCollaborationOutbox({post:async r=>receipt(r.id,'ready'),lookup:missing});
  const entry=outbox.enqueue(request('first'),[]);
  await tick();
  const native=[{id:'initial-user',clientId:'native-launch-id',kind:'user',text:'继续'}];
  assert.equal(outbox.rows('a',native).length,2);assert.equal(entry.state,'ready');
  outbox.ingest([receipt('first')],'owner');
  assert.deepEqual(outbox.rows('a',native).map(r=>r.id),['outbox:first']);
  const second=outbox.enqueue(request('second'),native);await tick();
  outbox.ingest([receipt('second')],'owner');
  assert.equal(outbox.rows('a',native).length,2,'a second identical input cannot consume the first input again');
  assert.equal(second.echo,null);
});

test('cancelling an unconfirmed message removes its row and is never replayed',async()=>{
  const cancelled=[];
  const outbox=createCollaborationOutbox({post:async()=>{throw Error('offline');},lookup:async id=>receipt(id,'unknown'),
    cancel:async id=>{cancelled.push(id);return receipt(id,'canceled');}});
  const entry=outbox.enqueue(request('one'),[]);await tick();assert.equal(entry.state,'unknown');
  assert.deepEqual(outbox.rows('a',[]).map(r=>r.id),['outbox:one']);
  await outbox.cancel(entry);assert.deepEqual(cancelled,['one']);assert.equal(entry.state,'canceled');
  assert.deepEqual(outbox.rows('a',[]),[],'a cancelled message leaves the conversation');
  await outbox.poll();assert.deepEqual(cancelled,['one'],'a cancelled message is never polled or replayed');
});

test('a delivered message cannot be cancelled from the outbox',async()=>{
  let calls=0;
  const outbox=createCollaborationOutbox({post:async r=>receipt(r.id),lookup:missing,cancel:async id=>{calls++;return receipt(id,'canceled');}});
  const entry=outbox.enqueue(request('one'),[]);await tick();assert.equal(entry.state,'delivered');
  await outbox.cancel(entry);assert.equal(calls,0);assert.equal(entry.state,'delivered');
});

test('a cancel that the gateway refuses stays visible with its reason',async()=>{
  const outbox=createCollaborationOutbox({post:async()=>{throw Error('offline');},lookup:missing,
    cancel:async()=>{throw Object.assign(Error('消息已开始送达或已送达，不能撤回。'),{status:409});}});
  const entry=outbox.enqueue(request('one'),[]);await tick();assert.equal(entry.state,'unknown');
  await outbox.cancel(entry);assert.equal(entry.state,'unknown');assert.match(entry.error,/不能撤回/);
  assert.equal(outbox.rows('a',[]).length,1);
});

