import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {CollaborationStore} from './collaboration-store.js';

test('inbox pagination and explicit read acknowledgments preserve every delivered message', t => {
  const db=new Database(':memory:'),store=new CollaborationStore(db);t.after(()=>db.close());
  const room=store.create('owner','Fixture','',{device:'mac'});
  const a=store.add('owner',room.id,'mac','codex','',{}).actor,b=store.add('owner',room.id,'mac','claude','',{}).actor;
  store.submit({owner:'owner',actor:a.id},{id:'late-approval',room:room.id,target:b.id,action:'receive',text:'Created first, delivered later'});
  db.prepare("UPDATE collaboration_requests SET state='auth-required' WHERE id='late-approval'").run();
  for(let i=0;i<23;i++) {
    const id='message-'+i;
    store.submit({owner:'owner',actor:a.id},{id,room:room.id,target:b.id,action:'receive',text:'Synthetic material '+i});
    store.claim(id);store.finish(id,'delivered');
  }
  const first=store.mailbox.page(b.id,'',true),second=store.mailbox.page(b.id,first.next_cursor!,true);
  assert.equal(first.items.length,20);assert.equal(second.items.length,3);assert.equal(second.next_cursor,null);
  assert.equal(new Set([...first.items,...second.items].map(x=>x.id)).size,23);
  assert.equal(store.mailbox.unread(b.id),23,'listing is not acknowledgment');
  assert.throws(()=>store.mailbox.read(a.id,first.items[0].id),/不存在/);
  store.mailbox.read(b.id,first.items[0].id);store.mailbox.read(b.id,first.items[0].id);
  assert.equal(store.mailbox.unread(b.id),22);assert.ok(store.mailbox.readAt(first.items[0].id));
  store.decide('owner','late-approval',true);store.claim('late-approval');store.finish('late-approval','delivered');
  const later=store.mailbox.page(b.id,second.cursor,true);
  assert.deepEqual(later.items.map(x=>x.id),['late-approval'],'late delivery cannot fall behind an already consumed cursor');
  assert.throws(()=>store.mailbox.page(b.id,'-1'),/游标/);
});

test('only the executor can reply to its requester; a delivered final result is immutable', t => {
  const db=new Database(':memory:'),store=new CollaborationStore(db);t.after(()=>db.close());
  const room=store.create('owner','Fixture','',{device:'mac'});
  const a=store.add('owner',room.id,'mac','codex','',{}).actor,b=store.add('owner',room.id,'mac','claude','',{}).actor,c=store.add('owner',room.id,'mac','pi','',{}).actor;
  store.submit({owner:'owner',actor:a.id},{id:'work',room:room.id,target:b.id,text:'Synthetic work'});store.claim('work');store.finish('work','delivered');
  assert.equal(store.mailbox.result('work'),undefined,'delivery is not model completion');
  const reply={id:'result',room:room.id,target:a.id,action:'receive',text:'Synthetic result',reply_to:'work',reply_kind:'completed'};
  assert.throws(()=>store.submit({owner:'owner',actor:c.id},reply),/只能/);
  assert.throws(()=>store.submit({owner:'owner',actor:b.id},{...reply,target:c.id}),/只能/);
  assert.throws(()=>store.submit({owner:'owner',actor:b.id},{...reply,action:'execute'}),/只能/);
  store.submit({owner:'owner',actor:b.id},reply);store.claim('result');store.finish('result','delivered');
  assert.equal(store.mailbox.result('work')?.id,'result');assert.equal(store.mailbox.unread(a.id),1);
  assert.equal(store.submit({owner:'owner',actor:b.id},reply).state,'delivered');
  assert.throws(()=>store.submit({owner:'owner',actor:b.id},{...reply,reply_kind:'failed'}),/回复/);
  store.submit({owner:'owner',actor:b.id},{...reply,id:'late-result',reply_kind:'failed'});store.claim('late-result');store.finish('late-result','delivered');
  assert.equal(store.request('late-result')?.state,'failed');assert.equal(store.mailbox.result('work')?.id,'result');
  assert.equal(store.mailbox.unread(a.id),1,'conflicting terminal replies are not delivered');
});
