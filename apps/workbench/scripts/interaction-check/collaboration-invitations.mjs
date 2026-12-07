import assert from 'node:assert/strict';

// Synthetic accounts and shared records only; no private sessions or clipboard.
export async function checkInvitations({cdp,wait,pause,shot,store,owner,room}) {
  const click=selector=>cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
  const visible='.co-space:not([hidden])';
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await click(visible+' .co-manage');
  assert.ok(!await cdp.evaluate("document.querySelector('.co-dialog').textContent.includes('加入其他任务')"),'joining is a global action');
  await cdp.evaluate("[...document.querySelectorAll('.co-dialog button')].find(b=>b.textContent==='生成邀请码').click();true");
  await wait("document.querySelector('.co-dialog input')?.value.length>20");
  const generated=await cdp.evaluate("document.querySelector('.co-dialog input').value");
  assert.equal(store.join('invited-viewer',generated).access,'view');
  assert.match(await cdp.evaluate("document.querySelector('.co-dialog').textContent"),/24 小时.*仅可查看/);
  assert.equal(await cdp.evaluate("[...document.querySelectorAll('.co-dialog button')].find(b=>b.textContent==='重试').getBoundingClientRect().height"),0);
  await cdp.evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.copiedInvite=value;}}});[...document.querySelectorAll('.co-dialog button')].find(b=>b.textContent==='复制邀请码').click();true");
  await wait("document.querySelector('.co-dialog').textContent.includes('已复制')");
  assert.equal(await cdp.evaluate('window.copiedInvite'),generated);
  await shot('collaboration-invite-1440');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:900,deviceScaleFactor:1,mobile:true});await pause(150);
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await shot('collaboration-invite-390');await click('.co-dialog-head button');

  const foreign=store.create('other-owner','受邀查看任务','只读任务原则',{device:'foreign-device',repo_id:1,base_branch:'main'});
  const actor=store.add('other-owner',foreign.id,'foreign-device','codex','资料整理',{}).actor;
  const record=(id,text)=>{store.submit({owner:'other-owner'},{id,room:foreign.id,target:actor.id,action:'receive',text});store.claim(id);store.finish(id,'delivered');};
  record('shared-fixture','材料已汇总，可在共享记录中查看。');
  const invite=store.invite('other-owner',foreign.id);
  await cdp.evaluate('mobileBack();true');
  await click('.app-menu > summary');await wait("!document.querySelector('#app-join-task').hidden");
  await click('#app-join-task');
  await wait("document.querySelector('.co-dialog input[aria-label=邀请码]')");
  assert.equal(await cdp.evaluate("document.querySelector('.app-menu').open"),false);
  const enterCode=code=>cdp.evaluate(`(()=>{const form=document.querySelector('.co-invite-form'),input=form.querySelector('input');input.value=${JSON.stringify(code)};input.dispatchEvent(new Event('input'));form.requestSubmit();return true;})()`);
  await enterCode('invalid-code');await wait("document.querySelector('.co-dialog')?.textContent.includes('邀请已失效')");
  assert.equal(await cdp.evaluate("document.querySelector('.co-dialog input').value"),'invalid-code','a failed join keeps the editable code');
  await enterCode(invite);await wait("!document.querySelector('.co-dialog') && document.body.classList.contains('collaboration-readonly')");
  await wait(`document.querySelector('${visible}').textContent.includes('材料已汇总')`);
  assert.equal(store.room(owner,foreign.id).access,'view');
  assert.ok(await cdp.evaluate(`document.querySelector('[data-space="${foreign.id}"]').closest('.co-joined-tasks')!==null`),'foreign tasks survive device and repository filtering');
  assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('#term-input')).display"),'none');
  assert.equal(await cdp.evaluate(`document.querySelectorAll('${visible} .co-recipient,${visible} .co-contexts,${visible} .ag-forms form').length`),0);
  await click(visible+' .co-manage');
  assert.match(await cdp.evaluate("document.querySelector('.co-dialog').textContent"),/任务信息.*只读任务原则/s);
  assert.equal(await cdp.evaluate("document.querySelectorAll('.co-dialog button').length"),1,'task info has only a close action');
  await click('.co-dialog-head button');await shot('collaboration-readonly-390');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});await pause(150);
  await shot('collaboration-readonly-1440');

  await cdp.send('Page.reload');await wait(`document.querySelector('[data-space="${foreign.id}"]')`);
  await click(`[data-space="${foreign.id}"]`);await wait("document.body.classList.contains('collaboration-readonly')");
  record('shared-fixture-latest','最新汇总已经补充。');
  await wait(`document.querySelector('${visible}').textContent.includes('最新汇总已经补充')`);
  await click('.mh-task-menu > summary');await click('.mh-join-task');
  await wait("document.querySelector('.co-invite-form')");
  assert.match(await cdp.evaluate("document.querySelector('.co-dialog h2').textContent"),/通过邀请码加入任务/);
  await click('.co-dialog-head button');
  await click(`[data-space="${room}"]`);
  await wait("!document.body.classList.contains('collaboration-readonly') && document.querySelector('.co-space:not([hidden]) .co-recipient')");
  assert.notEqual(await cdp.evaluate("getComputedStyle(document.querySelector('#term-input')).display"),'none','returning to an owned task restores its composer');
}
