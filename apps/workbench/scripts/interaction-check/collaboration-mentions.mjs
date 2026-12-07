import assert from 'node:assert/strict';

export async function checkContextMentions({cdp,field,wait,nativeCalls,first,second,third}) {
  const select=async name=>cdp.evaluate(`[...document.querySelectorAll('.co-picker button:not(:disabled)')].find(b=>b.textContent.includes(${JSON.stringify(name)})).click();true`);
  const recipient=()=>cdp.evaluate("document.querySelector('.co-recipient').textContent");
  const chips=()=>cdp.evaluate("[...document.querySelectorAll('.co-context-chip')].map(b=>b.title)");
  const send=async()=>cdp.evaluate("document.querySelector('#ti-send').click();true");
  const before=nativeCalls.length;
  await field('联系 test@example.com');
  assert.equal(await cdp.evaluate("document.querySelector('.co-picker').hidden"),true,'email addresses do not open mentions');
  await field('查看 @实现');
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'查看 @实现','Enter cannot send while all mention choices are unavailable');
  await field('你能查看 @');
  assert.match(await cdp.evaluate("document.querySelector('.co-picker-title').textContent"),/引用 Context.*实现/);
  assert.equal(await cdp.evaluate("[...document.querySelectorAll('.co-picker button')].some(b=>b.textContent.includes('新建 Agent'))"),false,'referencing never creates a source instance');
  assert.ok(await cdp.evaluate("[...document.querySelectorAll('.co-picker button')].find(b=>b.textContent.includes('实现')).disabled"),'the current conversation does not need self injection');
  await select('架构方案');
  assert.match(await recipient(),/实现/,'a first mention in the body retains the current recipient');
  assert.ok(await cdp.evaluate("document.querySelector('.co-space').textContent.includes('已按当前任务原则处理：并行编码')"),'the transcript does not switch when adding a source');
  assert.deepEqual(await chips(),['架构方案 · Codex']);
  await field('再参考@架构');await select('架构方案');
  assert.equal((await chips()).length,1,'repeated selection deduplicates the Context');
  await field('同时参考\n@Claude');
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  assert.equal((await chips()).length,2,'keyboard selection adds a second Context');
  assert.match(await cdp.evaluate("document.querySelector('#ti-field').value"),/^同时参考\n@.*Claude Code /,'mention insertion preserves line breaks');
  assert.match(await recipient(),/实现/);
  assert.equal(nativeCalls.length,before,'selecting references does not dispatch to any instance');

  await cdp.evaluate("document.querySelector('.co-contexts').click();true");
  assert.equal(await cdp.evaluate("document.querySelectorAll('.co-context-choice input:checked').length"),2,'manual and inline references share the same selection');
  await cdp.evaluate(`document.querySelector('.co-context-choice input[value="${second}"]').click();[...document.querySelectorAll('.co-dialog button')].find(b=>b.textContent==='应用').click();true`);
  assert.deepEqual(await chips(),['架构方案 · Codex']);
  await cdp.evaluate("document.querySelector('.co-context-chip').click();true");
  assert.equal(await cdp.evaluate("document.querySelector('.co-context-draft').hidden"),true);
  await field('清除引用后继续');await send();
  await wait("document.querySelector('.co-space').textContent.includes('已按当前任务原则处理：清除引用后继续')");
  assert.equal(nativeCalls.at(-1).actor.id,third.id);assert.deepEqual(nativeCalls.at(-1).contexts,[]);assert.deepEqual(nativeCalls.at(-1).references,[]);

  // The previous send used to reset the receiver lock, making a body @ switch actors.
  await field('你能查看 @架构');await select('架构方案');
  assert.match(await recipient(),/实现/);
  await cdp.evaluate("document.querySelector('#ti-field').value+='的最新内容吗？';document.querySelector('#ti-field').dispatchEvent(new Event('input',{bubbles:true}));true");
  await send();
  await wait("document.querySelector('.co-space').textContent.includes('已按当前任务原则处理：你能查看')");
  assert.equal(nativeCalls.length,before+2,'one message reaches one receiver, without fan-out');
  assert.equal(nativeCalls.at(-1).actor.id,third.id);
  assert.deepEqual(nativeCalls.at(-1).contexts.map(c=>c.id),[first],'a name mention actually captures its Context');
  assert.deepEqual(nativeCalls.at(-1).references,[first]);
  assert.equal(await cdp.evaluate("document.querySelector('.co-context-draft').hidden"),true,'selection applies only to this message');

  await field('查看 @架构');await select('架构方案');
  await field('保留这段草稿');
  await cdp.evaluate("document.querySelector('.co-recipient').click();true");await select('Claude Code');
  assert.match(await recipient(),/Claude/,'the header always explicitly switches the recipient');
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),'保留这段草稿');
  assert.equal(await cdp.evaluate("document.querySelector('.co-context-draft').hidden"),true,'sources for the old recipient are cleared');
  await field(' \n@');await select('实现');
  assert.match(await recipient(),/实现/,'a leading mention selects the recipient even after a header selection');
  assert.equal(await cdp.evaluate("document.querySelector('#ti-field').value"),' \n');
  await field('请结合 @架构');await select('架构方案');
  // Keep a selected source visible for the desktop/mobile layout screenshots.
  assert.deepEqual(await chips(),['架构方案 · Codex']);
}
