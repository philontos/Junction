// Native prompt feedback through the built UI and a synthetic protocol peer.
// No real model, approval, user transcript or tmux session is involved.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const test = await fixture({ unified: true, built: true });
const evictionTasks = Array.from({ length: 6 }, (_, i) => ({ ...test.tasks.find(task => task.id === 48),
  id: 101 + i, session: 'feedback-eviction-' + i, title: '缓存切换 ' + i }));
test.tasks.push(...evictionTasks);
for (const task of evictionTasks) test.agent.replaceHistory(task.id, [{ id: 'fixture-' + task.id, turnId: 'fixture',
  kind: 'assistant', nativeType: 'fixture', text: '隔离的切换测试会话 ' + task.id }]);
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async predicate => {
  const deadline = Date.now() + 10000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('fixture command timed out'); await pause(25); }
};
const card = "document.querySelector('[data-interaction=feedback]')";
const status = `${card}.querySelector('.ag-interaction-status button')`;
const click = selector => cdp.evaluate(`${selector}.click();true`);
const answers = () => test.writes.filter(write => write.operation === 'answer');
const state = value => wait(`${card}?.dataset.state===${JSON.stringify(value)}`);
const layout = () => cdp.evaluate(`(() => {
  const card=${card}, rect=node=>{const r=node.getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
  return {card:rect(card), actions:[...card.querySelectorAll('.ag-options button')].map(rect),
    field:rect(card.querySelector('input')), status:rect(${status}), scroll:rect(document.querySelector('.ag-scroll'))};
})()`);
fs.mkdirSync('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFileSync(`.local/interaction-check/feedback-${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
const receipt = async (value, error) => {
  test.agent.receipt(48, answers().at(-1).id, value, error); await state(value);
};

try {
  test.agent.holdCommands('answer', 'submit');
  // A bounded transcript keeps every layout measurement independent of history warming.
  test.agent.replaceHistory(48, [{ id: 'feedback-context', turnId: 't', kind: 'assistant', nativeType: 'agentMessage',
    text: '已经完成检查。执行下一步之前，需要你确认权限。' }]);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=feedback-context]')");

  for (const width of [1440, 390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width <= 760 });
    await cdp.evaluate('connect(48);true');
    test.agent.interaction(48, { id: 'feedback', kind: 'approval', title: '允许执行这一步操作？', detail: '仅用于界面验证，不会执行真实命令。',
      questions: [{ id: 'note', text: '附加说明', options: ['只检查当前目录', '保持现有配置'] }],
      choices: [{ id: 'accept', label: '允许一次' }, { id: 'always', label: '始终允许' }, { id: 'decline', label: '拒绝' }] });
    await state('idle');
    await cdp.evaluate(`${card}.querySelector('input').value='保留这条说明';true`);
    const before = await layout(), count = answers().length;
    const choiceIndex = width === 320 ? 2 : 0;
    await click(`${card}.querySelectorAll(':scope > .ag-options button')[${choiceIndex}]`);
    await state('pending');
    assert.deepEqual(await layout(), before, 'sending does not move the prompt, field, actions or transcript');
    await cdp.evaluate(`${card}.requestSubmit();${card}.querySelector('.ag-label button').click();true`);
    await until(() => answers().length === count + 1);
    assert.equal(await cdp.evaluate(`${card}.querySelector('input').value`), '保留这条说明', 'pending suggested choices cannot alter the answer');
    assert.equal(await cdp.evaluate(`${card}.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===Infinity).length`), 1, 'one small indicator owns the pending motion');
    if (width !== 320) await shot(`${width}-pending`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.equal(await cdp.evaluate(`${card}.getAnimations({subtree:true}).length`), 0, 'reduced motion uses a static indicator');
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    const error = '回答暂未发送：设备连接繁忙，请稍后重试。说明内容已保留。';
    await receipt('failed', error);
    assert.deepEqual(await layout(), before, 'failure keeps the same layout');
    assert.equal(await cdp.evaluate(`${status}.disabled`), false);
    assert.match(await cdp.evaluate(`${status}.getAttribute('aria-label')`), /设备连接繁忙/);
    await wait("document.querySelector('#toasts .error')");
    assert.equal(await cdp.evaluate("document.querySelector('.ag-notice').hidden"), true, 'answer failure has no unrelated history retry notice');
    assert.equal(await cdp.evaluate("document.getElementById('term-status').textContent"), '', 'no duplicate composer error');
    await receipt('failed', error);
    assert.equal(await cdp.evaluate("document.querySelectorAll('#toasts .error:not(.out)').length"), 1, 'receipt polling does not repeat notifications');
    assert.ok(await cdp.evaluate("[...document.querySelectorAll('#toasts .toast')].every(node=>{const r=node.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})"), 'failure reason fits a narrow screen');
    if (width !== 320) await shot(`${width}-failed`);
    await click(status); await state('pending');
    assert.equal(await cdp.evaluate("document.querySelectorAll('#toasts .error:not(.out)').length"), 0, 'retry dismisses the obsolete failure reason');
    assert.equal(await cdp.evaluate(`${status}.textContent`), '重试中');
    assert.deepEqual(await layout(), before, 'retry stays in the reserved slot');
    await click(status); await cdp.evaluate(`${card}.requestSubmit();true`);
    await until(() => answers().length === count + 2);
    assert.deepEqual(answers().at(-1).args, answers().at(-2).args, 'explicit retry keeps the original permission choice and answer');
    await receipt('unknown', '连接中断，结果尚未确认。');
    assert.deepEqual(await layout(), before, 'uncertain delivery does not move content');
    await click(status); await cdp.evaluate(`${card}.requestSubmit();true`);
    test.agent.disconnect(48);
    await wait("document.querySelector('.ag-notice').hidden");
    await pause(1000);
    assert.equal(answers().length, count + 2, 'neither double submission, unknown state nor reconnect replays an answer');
    assert.equal(await cdp.evaluate(`${status}.textContent`), '待确认');
    await receipt('delivered');
    assert.deepEqual(await layout(), before, 'delivery settles without a size change');
    assert.equal(await cdp.evaluate(`${status}.textContent`), '已送达');
    assert.equal(await cdp.evaluate(`${card}.getAnimations({subtree:true}).length`), 0, 'settled states do not animate');
    assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'));
    if (width === 390) {
      await cdp.evaluate("document.documentElement.dataset.theme='light';true"); await shot('390-light-delivered');
      await cdp.evaluate("document.documentElement.dataset.theme='dark';true");
    }
    test.agent.resolveInteraction(48, 'feedback'); await wait(`!${card}`);
    await cdp.evaluate("document.querySelectorAll('#toasts .toast').forEach(node=>node.remove());true");
  }

  test.agent.state(48, {status:'active',turnId:'t',activity:{phase:'tool',tool:'Bash'}});
  await wait("document.querySelector('.ag-activity[data-phase=tool]')");
  await cdp.evaluate("const input=document.getElementById('ti-field');input.value='检查消息回执';input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();true");
  await until(() => test.writes.some(write => write.operation === 'submit'));
  const submitted = test.writes.find(write => write.operation === 'submit');
  await wait("document.querySelector('.rd-delivery.ag-feedback[data-state=pending]')");
  await wait("document.querySelector('.ag-message-border rect')?.getAnimations()[0]?.startTime != null");
  assert.ok(await cdp.evaluate("!!(document.querySelector('.ag-activity').compareDocumentPosition(document.querySelector('.ag-message-delivery').closest('article')) & Node.DOCUMENT_POSITION_FOLLOWING)"), 'current tool activity precedes the newly queued user input');
  await cdp.evaluate("window.deliverySpinner=document.querySelector('.ag-message-border rect');window.deliverySpin=deliverySpinner.getAnimations()[0];window.deliverySpinStart=deliverySpin.startTime;true");
  await pause(2600); // Includes the normal pending-receipt polling cycle.
  assert.ok(await cdp.evaluate("deliverySpinner.isConnected && deliverySpinner.getAnimations()[0]===deliverySpin && deliverySpin.startTime===deliverySpinStart && deliverySpin.currentTime>2000"), 'pending receipt polling keeps the border moving without resetting its phase');
  assert.equal(await cdp.evaluate("getComputedStyle(deliverySpinner).strokeWidth"), '1px');
  await shot('320-gradient-pending');
  test.agent.state(48, {activity:{phase:'waiting'}});
  await wait("document.querySelector('.ag-activity[data-phase=waiting]')");
  assert.ok(await cdp.evaluate("!!(document.querySelector('.ag-activity').compareDocumentPosition(document.querySelector('.ag-message-delivery').closest('article')) & Node.DOCUMENT_POSITION_FOLLOWING)"), 'waiting does not imply an unconfirmed input was delivered');
  test.agent.receipt(48, submitted.id, 'delivered');
  await wait("document.querySelector('.rd-delivery.ag-feedback[data-state=delivered]')");
  const activityAfterInput = "!!(document.querySelector('.ag-message-delivery').closest('article').compareDocumentPosition(document.querySelector('.ag-activity')) & Node.DOCUMENT_POSITION_FOLLOWING)";
  await wait(activityAfterInput);
  await shot('320-waiting-after-delivery');
  test.agent.state(48, {activity:{phase:'tool',tool:'Bash'}});
  await wait("document.querySelector('.ag-activity[data-phase=tool]')");
  await wait(`!(${activityAfterInput})`);
  test.agent.state(48, {activity:{phase:'waiting'}});
  await wait("document.querySelector('.ag-activity[data-phase=waiting]')");
  await wait(activityAfterInput); // State-only changes must also reposition the row.
  test.agent.state(48, {activity:{phase:'tool',tool:'Bash'}});
  await wait("document.querySelector('.ag-activity[data-phase=tool]')");
  // Consecutive inputs can be accepted after their acknowledgement times out.
  // A native item with the exact client ID must clear only its own warning.
  for (const text of ['追加要求一', '追加要求二']) {
    await cdp.evaluate(`(()=>{const input=document.getElementById('ti-field');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();})()`);
  }
  await until(() => test.writes.filter(write => write.operation === 'submit').length === 3);
  const pendingInputs=test.writes.filter(write => write.operation === 'submit').slice(-2);
  for (const input of pendingInputs) test.agent.receipt(48,input.id,'unknown','等待消息确认超时：'+input.id);
  await wait("document.querySelectorAll('.ag-message-delivery[data-state=unknown]').length===2");
  assert.ok(await cdp.evaluate("[...document.querySelectorAll('.ag-message-delivery[data-state=unknown]')].every(message=>document.querySelector('.ag-activity').compareDocumentPosition(message.closest('article')) & Node.DOCUMENT_POSITION_FOLLOWING)"), 'multiple unconfirmed inputs stay after the current Agent activity');
  assert.equal(await cdp.evaluate("document.getElementById('ti-recover').hidden && document.querySelector('.ag-notice').hidden"),true,'message errors have no duplicate recovery or notice strip');
  assert.ok(!await cdp.evaluate("document.getElementById('term-status').textContent.includes('确认')"));
  await cdp.evaluate("document.getElementById('ti-field').value='尚未发送的草稿';document.getElementById('ti-field').dispatchEvent(new Event('input',{bubbles:true}));true");
  await cdp.evaluate("document.querySelector('.ag-message-delivery[data-state=unknown] .ag-message-retry').click();true");
  await wait("document.querySelector('.ag-message-delivery[data-state=unknown] .ag-message-retry:disabled')");
  assert.equal(await cdp.evaluate("document.querySelector('.ag-message-delivery[data-state=unknown] .ag-feedback').textContent"), '正在核对送达状态');
  await wait("document.querySelector('.ag-message-delivery[data-state=unknown] .ag-message-retry:enabled')");
  assert.equal(test.writes.filter(write=>write.operation==='submit').length,3,'an unknown input is checked without replay');
  await shot('320-inline-retry');
  const confirmInput=input=>test.agent.item(48,{id:'native-'+input.id,clientId:input.id,turnId:'late',kind:'user',nativeType:'user',text:input.args.text});
  confirmInput(pendingInputs[1]);
  await wait(`document.querySelector('[data-item="native-${pendingInputs[1].id}"]')`);
  assert.equal(await cdp.evaluate("document.querySelectorAll('.ag-message-delivery[data-state=unknown]').length"),1,'one acknowledged input cannot clear another unresolved input');
  confirmInput(pendingInputs[0]);
  await wait("!document.querySelector('.ag-message-delivery[data-state=unknown]')");
  assert.ok(await cdp.evaluate("!!(document.querySelector('.rd-row[data-item^=native-]').compareDocumentPosition(document.querySelector('.ag-activity')) & Node.DOCUMENT_POSITION_FOLLOWING)"), 'confirmed native input belongs before subsequent Agent activity');
  test.agent.receipt(48,pendingInputs[0].id,'unknown','迟到的旧回执');
  await pause(400);
  assert.equal(await cdp.evaluate("document.getElementById('ti-recover').hidden"),true,'an old receipt cannot restore a resolved recovery warning');
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'尚未发送的草稿');
  assert.equal(test.writes.filter(write => write.operation === 'submit').length,3,'settling receipts never resends an input');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.evaluate("connect(48);document.getElementById('ti-field').value='已知未发送的消息';document.getElementById('ti-field').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();true");
  await until(()=>test.writes.filter(write=>write.operation==='submit').length===4);
  const failed=test.writes.filter(write=>write.operation==='submit').at(-1);
  test.agent.receipt(48,failed.id,'failed','连接尚未就绪，操作未发送。');
  await wait("document.querySelector('.ag-message-delivery[data-state=failed] .ag-message-retry')");
  await cdp.evaluate("document.querySelector('.ag-message-delivery[data-state=failed] summary').click();true");
  await wait("document.querySelector('.ag-message-status[open] .ag-message-detail').textContent.includes('连接尚未就绪')");
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await cdp.evaluate("document.querySelector('.ag-message-status[open]')"), null);
  await cdp.evaluate("document.getElementById('ti-field').value='继续写另一条';document.getElementById('ti-field').dispatchEvent(new Event('input',{bubbles:true}));true");
  await shot('1440-inline-retry');
  await cdp.evaluate("document.querySelector('.ag-message-delivery[data-state=failed] .ag-message-retry').click();true");
  await until(()=>test.writes.filter(write=>write.operation==='submit').length===5);
  assert.equal(await cdp.evaluate("[...document.querySelectorAll('.rd-bubble')].filter(n=>n.textContent==='已知未发送的消息').length"),1,'retry reuses the same message');
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'继续写另一条');
  const retried=test.writes.filter(write=>write.operation==='submit').at(-1);
  assert.notEqual(retried.id,failed.id);assert.deepEqual(retried.args,failed.args);
  confirmInput(retried);await wait(`document.querySelector('[data-item="native-${retried.id}"]')`);
  await shot('late-input-confirmed');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.ag-message-delete:not([hidden])').length"), 0);
  for (const width of [1440, 390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height:900, deviceScaleFactor:1, mobile:width<760 });
    const before = test.writes.length;
    await cdp.evaluate("connect(48);document.getElementById('ti-field').value='删除失败消息';document.getElementById('ti-field').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();true");
    await until(() => test.writes.length === before + 1);
    const discarded = test.writes.at(-1);
    test.agent.receipt(48, discarded.id, 'failed', 'fixture rejected input');
    await wait("document.querySelector('.ag-message-delete:not([hidden]):enabled')");
    await cdp.evaluate("document.getElementById('ti-field').value='删除时保留草稿';document.getElementById('ti-field').dispatchEvent(new Event('input',{bubbles:true}));true");
    assert.ok(await cdp.evaluate("(()=>{const r=document.querySelector('.ag-message-delete:not([hidden])').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})()"));
    await shot(`${width}-delete-failed`);
    await cdp.evaluate("(()=>{const button=document.querySelector('.ag-message-delete:not([hidden])');button.click();button.click();})()");
    await wait("![...document.querySelectorAll('.rd-bubble')].some(n=>n.textContent==='删除失败消息')");
    assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"), '删除时保留草稿');
    test.agent.receipt(48, discarded.id, 'failed', 'late failure');
    test.agent.disconnect(48);
    await wait("document.querySelector('.ag-notice').hidden"); await pause(1000);
    assert.equal(test.writes.length, before + 1, 'delete and reconnect never send or replay commands');
    assert.equal(await cdp.evaluate("document.querySelectorAll('.ag-message-delete:not([hidden])').length"), 0);
  }
  await cdp.evaluate(`(async()=>{
    const {createMessageDelivery}=await import('/js/features/agent-content.js');
    window.compactDelivery=createMessageDelivery(()=>{},()=>{});
    compactDelivery.node.style.cssText='position:fixed;top:180px;left:16px;right:16px;z-index:100';
    const text=document.createElement('div');text.className='rd-text';compactDelivery.content.append(text);
    document.body.append(compactDelivery.node);
  })()`);
  for (const width of [1440, 390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:width<760});
    for (const text of ['好，继续。', '我们先确认数据版本和检查点，再按新的结构整理。'.repeat(4)]) {
      for (const state of ['pending','delivered','unknown','failed']) {
        await cdp.evaluate(`compactDelivery.content.firstChild.textContent=${JSON.stringify(text)};compactDelivery.update({state:${JSON.stringify(state)}});true`);
        const bounds=await cdp.evaluate(`(()=>{
          const n=compactDelivery.node,b=n.getBoundingClientRect(),c=compactDelivery.content.getBoundingClientRect(),a=n.querySelector('.ag-message-actions').getBoundingClientRect();
          return {separate:c.right<=a.left,compact:b.height<=Math.max(c.height,a.height)+22,inside:a.right<=b.right&&b.right<=innerWidth,
            touch:[...n.querySelectorAll('summary,button:not([hidden])')].every(n=>n.getBoundingClientRect().width>=44)};
        })()`);
        assert.ok(bounds.separate&&bounds.compact&&bounds.inside, 'message controls share the text area without overlap, a spare footer or horizontal overflow');
        if(width<760) assert.ok(bounds.touch, 'compact controls retain mobile touch targets');
      }
    }
    await shot(`${width}-compact-message`);
  }
  await cdp.evaluate('compactDelivery.node.remove();delete window.compactDelivery;true');
  const phases = await cdp.evaluate(`(async () => {
    const {createMessageDelivery}=await import('/js/features/agent-content.js');
    const delivery=createMessageDelivery(()=>{});delivery.update({state:'queued'});document.body.append(delivery.node);
    const sibling=createMessageDelivery(()=>{});sibling.update({state:'sending'});document.body.prepend(sibling.node);
    const theme=document.documentElement.dataset.theme;
    const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    try {
      await frame();const icon=delivery.node.querySelector('.ag-message-border rect'),animation=icon.getAnimations()[0],start=animation.startTime;
      const paintId=icon.getAttribute('stroke').slice(5,-1),paint=document.getElementById(paintId);
      const ownPaint=delivery.node.contains(paint) && document.querySelectorAll('#'+paintId).length===1;
      const colors=()=>[...paint.children].map(stop=>getComputedStyle(stop).stopColor);
      document.documentElement.dataset.theme='light';const light=colors();
      document.documentElement.dataset.theme='dark';const dark=colors();
      sibling.node.hidden=true;await frame();const siblingHidden=sibling.node.getBoundingClientRect().height===0;
      sibling.node.remove();await frame();
      const isolatedPaint=ownPaint && siblingHidden && document.getElementById(paintId)===paint && paint.isConnected;
      const themedGradient=new Set(light).size>1 && new Set(dark).size>1 && light.join()!==dark.join();
      const results=[];
      for(const state of ['sending','ready','dispatching']) {
        delivery.update({state});await frame();
        results.push({label:delivery.node.querySelector('.ag-feedback').textContent,continuous:icon.getAnimations()[0]===animation && animation.startTime===start});
      }
      delivery.update({state:'delivered'});await frame();
      return {results,settled:icon.getAnimations().length===0,isolatedPaint,themedGradient};
    } finally {delivery.node.remove();sibling.node.remove();document.documentElement.dataset.theme=theme;}
  })()`);
  assert.deepEqual(phases, {results:[{label:'发送中',continuous:true},{label:'等待送达',continuous:true},{label:'发送中',continuous:true}],settled:true,isolatedPaint:true,themedGradient:true}, 'delivery keeps its themed gradient and rotation when sibling messages hide, disappear or change phase');
  const writesBeforeEviction = test.writes.filter(write => write.operation === 'submit').length;
  await cdp.evaluate("(()=>{connect(48);const input=document.getElementById('ti-field');input.value='缓存回收后仍要保留这条消息';input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ti-send').click();})()");
  await until(() => test.writes.filter(write => write.operation === 'submit').length === writesBeforeEviction + 1);
  const evictedInput = test.writes.filter(write => write.operation === 'submit').at(-1);
  test.agent.receipt(48, evictedInput.id, 'delivered');
  const evictedMessage = `.ag-session:not([hidden]) [data-item="local:${evictedInput.id}"]`;
  await wait(`document.querySelector(${JSON.stringify(evictedMessage)})?.querySelector('.ag-message-delivery[data-state=delivered]')`);
  await cdp.evaluate(`window.evictedView=document.querySelector(${JSON.stringify(evictedMessage)}).closest('.ag-session');true`);
  for (const task of evictionTasks) {
    await cdp.evaluate(`connect(${task.id});true`);
    await wait(`document.querySelector('.ag-session:not([hidden]) [data-item="fixture-${task.id}"]')`);
  }
  assert.equal(await cdp.evaluate('evictedView.isConnected'), false, 'transcript cache still releases old DOM');
  await cdp.evaluate('connect(48);true');
  await wait(`document.querySelector(${JSON.stringify(evictedMessage)})?.querySelector('.ag-message-delivery[data-state=delivered]')`);
  assert.match(await cdp.evaluate(`document.querySelector(${JSON.stringify(evictedMessage)}).textContent`), /缓存回收后仍要保留/);
  assert.equal(test.writes.filter(write => write.operation === 'submit').length, writesBeforeEviction + 1, 'reopening never sends again');
  confirmInput(evictedInput);
  await wait(`!document.querySelector(${JSON.stringify(evictedMessage)}) && document.querySelector('[data-item="native-${evictedInput.id}"]')`);
  assert.deepEqual(browser.errors, []);
  console.log('feedback: stable 1440/390/320px layouts; light/dark; reduced motion; preserved fields; explicit retry; no replay on unknown/reconnect; one error notice; shared message receipts; delayed inputs clear only their own warnings; local sends survive transcript eviction without replay');
} catch (error) { await shot('failure'); throw error; }
finally { await browser.close(); await test.close(); }
