import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test=await fixture({unified:true,built:true});
const browser=await launchBrowser().catch(async e=>{await test.close();throw e;});
const {cdp,wait}=browser, pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'junction-image-picker-'));
const files=[path.join(temporary,'one.png'),path.join(temporary,'two.png')];
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBw0AAAAASUVORK5CYII=','base64');
for(const file of files)await fs.writeFile(file,png);
const type=text=>cdp.evaluate(`(() => {const f=document.getElementById('ti-field');f.value=${JSON.stringify(text)};f.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
let picks=0;
const picker=async()=>{
  picks++;
  let listener, timeout;
  const opened=new Promise((resolve,reject)=>{
    listener=event=>{const frame=JSON.parse(String(event.data));if(frame.method==='Page.fileChooserOpened')resolve(frame.params);};
    cdp.socket.addEventListener('message',listener);
    timeout=setTimeout(()=>reject(Error('Native picker did not open: '+picks)),5000);
  });
  void opened.catch(()=>{});
  try {
    const rect=await cdp.evaluate("document.getElementById('ti-add-image').getBoundingClientRect().toJSON()");
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:rect.x+rect.width/2,y:rect.y+rect.height/2}]});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    const chooser=await opened;assert.equal(chooser.mode,'selectMultiple');return chooser.backendNodeId;
  } finally {clearTimeout(timeout);cdp.socket.removeEventListener('message',listener);}
};
const choose=async selected=>cdp.send('DOM.setFileInputFiles',{backendNodeId:await picker(),files:selected});
const composerHeight=()=>cdp.evaluate("document.getElementById('term-input').getBoundingClientRect().height");
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');"});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
  await cdp.send('Page.setInterceptFileChooserDialog',{enabled:true});
  await cdp.send('Page.navigate',{url:test.url});
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=item-4999]')");await pause(1200);
  assert.equal(await cdp.evaluate("document.getElementById('ti-add-image').title"),'添加图片');
  assert.equal(await cdp.evaluate("document.getElementById('ti-image-picker').hasAttribute('capture')"),false);
  await type('配图说明仍然保留');
  await cdp.evaluate("document.getElementById('ti-field').setSelectionRange(2,4);true");
  const height=await composerHeight();
  await picker();await cdp.evaluate("document.getElementById('ti-image-picker').dispatchEvent(new Event('cancel'));true");
  assert.equal(await composerHeight(),height);assert.equal(test.uploads.length,0);
  assert.equal(await cdp.evaluate("document.getElementById('ti-field').value"),'配图说明仍然保留');
  await choose(files);
  assert.equal(await cdp.evaluate("document.querySelectorAll('.ti-image').length"),2,'previews appear before upload completes');
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').disabled"),true);
  const pendingHeight=await composerHeight();
  await wait("document.querySelectorAll('.ti-image[data-state=ready]').length===2");
  assert.equal(await composerHeight(),pendingHeight,'upload completion does not resize the composer');
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field')"),false,'returning from the picker does not force the keyboard open');
  assert.deepEqual(await cdp.evaluate("[document.getElementById('ti-field').selectionStart,document.getElementById('ti-field').selectionEnd]"),[2,4]);
  assert.equal(test.writes.length,0,'selection/upload never sends a message');
  await cdp.evaluate("document.querySelector('.ti-image-remove').click();true");
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field')"),false);
  // Same-file reselection and upload retry reuse the existing attachment flow.
  test.failUpload();await choose([files[0]]);
  await wait("document.querySelector('.ti-image[data-state=failed]')");
  await cdp.evaluate("document.querySelector('.ti-image[data-state=failed] .ti-image-preview').click();true");
  await wait("document.querySelectorAll('.ti-image[data-state=ready]').length===2");
  await fs.mkdir('.local/interaction-check',{recursive:true});
  for(const [width,theme] of [[320,'dark'],[390,'light'],[1024,'light']]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:true});
    await cdp.evaluate(`Theme.set('${theme}');true`);await pause(150);
    const layout=await cdp.evaluate(`(() => {const b=document.getElementById('ti-add-image').getBoundingClientRect(),f=document.getElementById('ti-field').getBoundingClientRect(),s=document.getElementById('ti-send').getBoundingClientRect();return {button:b.toJSON(),field:f.toJSON(),send:s.toJSON(),overflow:document.documentElement.scrollWidth>innerWidth};})()`);
    assert.equal(layout.overflow,false);assert.ok(layout.button.width>=44&&layout.button.height>=44);
    if(width<=760) {
      assert.ok(layout.field.width>=width-32,'writing uses the full composer width on small screens');
      assert.ok(layout.field.bottom<=layout.button.top&&layout.field.bottom<=layout.send.top,'actions never cover draft text');
      assert.ok(layout.send.width>=44&&layout.send.height>=44,'compact Send retains an easy touch target');
    } else assert.ok(layout.field.x>=layout.button.right&&layout.field.width>=120);
    await fs.writeFile('.local/interaction-check/mobile-images-'+width+'.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await cdp.evaluate("document.getElementById('ti-field').blur();document.querySelector('.ti-image-remove').click();true");
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field')"),false,'tablet removal does not force the keyboard open');
  await choose([files[0]]);await wait("document.querySelectorAll('.ti-image[data-state=ready]').length===2");
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await cdp.evaluate('connect(48);true');
  await type('');await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait("document.querySelectorAll('.ti-image').length===0");await pause(1200);
  assert.equal(test.writes.length,1);assert.equal(test.writes[0].args.text,'');assert.equal(test.writes[0].args.images.length,2);
  // A delayed native chooser result must stay with the task that opened it.
  const target=await picker();await cdp.evaluate('connect(47);true');
  await cdp.send('DOM.setFileInputFiles',{backendNodeId:target,files:[files[0]]});await pause(1200);
  assert.equal(test.uploads.at(-1).task,48);assert.equal(await cdp.evaluate("document.querySelectorAll('.ti-image').length"),0);
  await cdp.evaluate('connect(48);true');assert.equal(await cdp.evaluate("document.querySelectorAll('.ti-image[data-state=ready]').length"),1);
  const uploads=test.uploads.length;await choose(Array(9).fill(files[0]));
  assert.match(await cdp.evaluate("document.querySelector('.toast.error:last-child').textContent"),/8 张/);assert.equal(test.uploads.length,uploads);
  // A side can open from an in-flight receipt while the OS picker is showing.
  await type('/btw');await cdp.evaluate("document.getElementById('ti-send').click();true");
  const parentPicker=await picker();
  await wait("document.querySelector('.ag-session:not([hidden]) .ag-side-header')");
  await cdp.send('DOM.setFileInputFiles',{backendNodeId:parentPicker,files:[files[0]]});
  assert.match(await cdp.evaluate("document.querySelector('.toast.error:last-child').textContent"),/对话已切换/);
  assert.equal(test.uploads.length,uploads,'a stale chooser result never attaches to a side');
  await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:false});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  assert.equal(await cdp.evaluate("getComputedStyle(document.getElementById('ti-add-image')).display"),'none');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({nativePicker:true,multipleImages:true,cancelPreservesDraft:true,uploadDoesNotSend:true,stableUploadLayout:true,retryAndReselect:true,taskAndSideIsolation:true,widths:[320,390,1024],desktopUnchanged:true}));
} catch(error) {
  await fs.mkdir('.local/interaction-check',{recursive:true});
  await fs.writeFile('.local/interaction-check/mobile-images-failure.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  console.log(JSON.stringify(await cdp.evaluate(`(() => {const b=document.getElementById('ti-add-image').getBoundingClientRect();return {picks:${picks},button:b.toJSON(),hit:document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.outerHTML,active:document.activeElement?.id};})()`)));
  throw error;
} finally {await browser.close();await test.close();await fs.rm(temporary,{recursive:true,force:true});}
