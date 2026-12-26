import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true });
test.agent.replaceHistory(48, [{ id:'previous', kind:'assistant', text:'上一轮回复' }]);
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
try {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:true });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Emulation.setFocusEmulationEnabled', {enabled:true});
  await cdp.send('Page.navigate', { url:test.url });
  await wait("typeof connect==='function' && document.querySelector('.task')");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=previous]')");
  // A native editor can finish its marked/dictated range after the Send click.
  // Keep the final edit asynchronous, including a compositionend-before-input
  // ordering, so clearing a still-active composition is observable.
  const result = await cdp.evaluate(`(async () => {
    const field=document.getElementById('ti-field');field.focus();
    field.value='前面已经确定的内容，末尾还在输入';
    field.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',isComposing:true}));
    document.getElementById('ti-send').click();
    document.getElementById('ti-send').click();
    await new Promise(resolve=>setTimeout(resolve,80));
    const beforeEnd=document.querySelectorAll('[data-item^="local:"]').length;
    field.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'末尾已经确认。'}));
    field.value=field.value ? '前面已经确定的内容，末尾已经确认。' : '末尾已经确认。';
    field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromComposition',data:'末尾已经确认。'}));
    await new Promise(resolve=>setTimeout(resolve,100));
    return {beforeEnd,value:field.value,focused:document.activeElement===field};
  })()`);
  assert.equal(result.beforeEnd,0,'do not submit unfinished native composition');
  assert.equal(result.value,'','the final composition is sent and cleared once');
  assert.equal(result.focused,false,'mobile send ends the native editing session without reopening it');
  await wait("document.querySelector('[data-item^=echo-]')");
  assert.equal(test.writes.filter(w=>w.operation==='submit').length,1);
  assert.equal(test.writes.find(w=>w.operation==='submit').args.text,'前面已经确定的内容，末尾已经确认。');

  // Dictation can also publish a final replacement on blur without composition.
  await cdp.evaluate(`(() => {
    const field=document.getElementById('ti-field');field.focus();field.value='语音的临时结果';
    field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));
    field.addEventListener('blur',()=>setTimeout(()=>{
      field.value='语音的最终结果。';field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertReplacementText'}));
    },0),{once:true});
    document.getElementById('ti-send').click();
  })()`);
  await wait("document.getElementById('ti-field').value==='' && document.querySelectorAll('[data-item^=echo-]').length===2");
  assert.equal(test.writes.filter(w=>w.operation==='submit')[1].args.text,'语音的最终结果。');

  // A later receipt or clear must not erase a newly typed draft, even if it
  // repeats the previous message. Switching tabs keeps that next draft intact.
  await cdp.evaluate(`(() => {const f=document.getElementById('ti-field');f.focus();f.value='语音的最终结果。';f.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));connect(47);connect(48);})()`);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'语音的最终结果。');
  assert.equal(test.writes.filter(w=>w.operation==='submit').length,2);

  // A task switch during native commit cancels the click; never send to the
  // next task or unexpectedly send later when the old task is reopened.
  await cdp.evaluate(`(async () => {
    const f=document.getElementById('ti-field');f.focus();
    f.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    document.getElementById('ti-send').click();connect(47);
    f.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
    await new Promise(resolve=>setTimeout(resolve,50));connect(48);
  })()`);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'语音的最终结果。');
  assert.equal(test.writes.filter(w=>w.operation==='submit').length,2);

  // Exercise an actual browser composition too, beyond synthetic event order.
  await cdp.evaluate("document.getElementById('ti-field').focus();document.getElementById('ti-field').select();true");
  await cdp.send('Input.imeSetComposition', {text:'新的中文消息',selectionStart:6,selectionEnd:6});
  await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait("document.querySelectorAll('[data-item^=echo-]').length===3");
  assert.equal(test.writes.filter(w=>w.operation==='submit')[2].args.text,'新的中文消息');
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'');

  // Keep a new draft while the preceding send still awaits its receipt.
  test.agent.holdCommands('submit');
  await cdp.evaluate(`(async () => {
    const f=document.getElementById('ti-field');f.focus();f.value='等待回执的消息';
    f.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste'}));
    document.getElementById('ti-send').click();
    await new Promise(resolve=>setTimeout(resolve,30));
    f.focus();f.value='下一条草稿';f.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));
  })()`);
  await wait("document.querySelector('[data-item^=\"local:\"] .ag-message-delivery[data-state=pending]')");
  const deadline=Date.now()+5000;
  while(test.writes.filter(w=>w.operation==='submit').length<4 && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
  const sent = test.writes.filter(w=>w.operation==='submit');
  assert.equal(sent.length,4);
  test.agent.receipt(48,sent[3].id,'delivered');
  await wait("document.querySelector('[data-item^=\"local:\"] .ag-message-delivery[data-state=delivered]')");
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'下一条草稿');

  // Desktop Enter still sends immediately and keeps the keyboard focus.
  await cdp.send('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false});
  const desktop = await cdp.evaluate(`(() => {
    const f=document.getElementById('ti-field');f.focus();
    f.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    return {value:f.value,focused:document.activeElement===f};
  })()`);
  assert.deepEqual(desktop,{value:'',focused:true});
  assert.deepEqual(browser.errors,[]);
  console.log('composer: delayed/native composition; dictation blur replacement; single send; task isolation; new draft; desktop Enter');
} finally { await browser.close(); await test.close(); }
