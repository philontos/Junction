import assert from 'node:assert/strict';

export async function checkInbox({cdp,wait,service,owner,source,target,nativeCalls}) {
  const {store,dispatch}=service,room=store.actor(source).room;
  store.policy(owner,source,'continuous');store.policy(owner,target,'continuous');
  const before=nativeCalls.length;
  store.submit({owner,actor:source},{id:'inbox-fixture',room,target,action:'receive',text:'Synthetic reference material'});
  await dispatch('inbox-fixture');
  await wait("document.querySelector('.co-records').textContent.includes('1 待查收')");
  assert.equal(nativeCalls.length,before,'received material never injects a native turn');
  store.submit({owner,actor:source},{id:'delegation-fixture',room,target,text:'Synthetic delegated task'});
  await dispatch('delegation-fixture');
  assert.equal(nativeCalls.at(-1).inbox.unread,1,'normal execution includes a reminder without falsely acknowledging material');
  await cdp.evaluate("document.querySelector('.co-records').click();true");
  await wait("document.querySelector('.co-space').textContent.includes('等待 Agent 回报结果')");
  assert.equal(store.mailbox.unread(target),1,'viewing collaboration records as a human is not an Agent acknowledgment');
  store.mailbox.read(target,'inbox-fixture');
  await wait("document.querySelector('.co-space').textContent.includes('Agent 已查收')");
  await wait("!document.querySelector('.co-records').textContent.includes('待查收')");
  store.submit({owner,actor:target},{id:'result-fixture',room,target:source,action:'receive',text:'Synthetic result passed',reply_to:'delegation-fixture',reply_kind:'completed'});
  await dispatch('result-fixture');
  await wait("document.querySelector('.co-space').textContent.includes('Agent 已回报完成') && document.querySelector('.co-space').textContent.includes('完成回报')");
  assert.equal(nativeCalls.length,before+1,'reply results cannot start automatic execution loops');
  await cdp.evaluate("document.querySelector('.co-records').click();true");
  await wait("document.querySelector('.co-space').textContent.includes('已按当前任务原则处理：Synthetic delegated task')");
}
