import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const latest={revision:'a'.repeat(40),bundle_hash:'b'.repeat(64),version:'0.5.0'};
const ids=['a','b','c'].map(c=>c.repeat(64)+'-node137');
const upgrades={current:null,latest,requests:[],deletions:[],record:{},versions:ids.map((id,i)=>({
  id,revision:String(i+1).repeat(40),version:'0.5.0',bytes:600*1024**2,installed_at:Date.now()-86400000,
  reasons:i===0?['current']:i===1?['task']:[],tasks:i===1?[{id:17,title:'正在运行的任务'}]:[],processes:[],can_delete:i===2,
}))};
const test=await fixture({cloud:true,portal:true,built:true,upgrades});
const browser=await launchBrowser().catch(async error=>{await test.close();throw error;});
const {cdp,wait}=browser;
const click=selector=>cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const visible="document.querySelector('.device-manager')?.open";
const capture=async name=>{
  const {data}=await cdp.send('Page.captureScreenshot',{format:'png'});
  const output=path.resolve('.local/interaction-check/node-upgrade');await fs.mkdir(output,{recursive:true});
  await fs.writeFile(path.join(output,name+'.png'),Buffer.from(data,'base64'));
};
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');"});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:test.url+'/devices'});
  await wait(visible+" && document.querySelector('.device-version')?.textContent.includes('旧节点')");
  await cdp.evaluate("document.querySelector('.device-update').click();document.querySelector('.device-update').click();true");
  await wait("document.querySelector('#setup-status')?.textContent.includes('等待') && !document.querySelector('#setup').hidden");
  assert.deepEqual(upgrades.requests,[{device_id:test.deviceId}]);
  assert.match(await cdp.evaluate("document.querySelector('#setup-help').textContent"),/终端执行/);
  assert.match(await cdp.evaluate("document.querySelector('#command').textContent"),/install\.sh/);
  assert.ok(!(await cdp.evaluate('JSON.stringify(sessionStorage)')).includes('a'.repeat(24)),'one-use installation code is not persisted');
  await capture('desktop-guide');
  upgrades.record={...upgrades.record,status:'failed',step:'download',issue:'network'};
  await click('#check-release');
  await wait("document.querySelector('#setup-detail').textContent.includes('网络连接失败')");
  await click('#retry-install');
  await wait("document.querySelector('#setup-status').textContent.includes('等待在')");
  assert.deepEqual(upgrades.requests.at(-1),{device_id:test.deviceId},'retry remains pinned to the same device');
  await cdp.send('Page.reload');
  await wait(visible+" && !document.querySelector('#setup').hidden");
  assert.equal(await cdp.evaluate("document.querySelector('#command').textContent"),'','reload resumes status without storing the secret command');
  upgrades.record={...upgrades.record,status:'succeeded',step:'complete',release_verified:false};
  await click('#check-release');
  await wait("document.querySelector('#setup-status').textContent.includes('等待目标版本')");
  assert.equal(await cdp.evaluate('location.pathname'),'/devices');
  upgrades.current=latest;upgrades.record.release_verified=true;
  await click('#check-release');
  await wait("document.querySelector('#setup-status').textContent.includes('升级完成') && !!document.querySelector('.manage-versions')");
  assert.equal(await cdp.evaluate('location.pathname'),'/devices','upgrade completion keeps the result reviewable');
  await click('.manage-versions');
  await wait("document.querySelectorAll('.version-row').length===3");
  assert.equal(await cdp.evaluate("document.querySelectorAll('.version-row button:not(:disabled)').length"),1);
  await cdp.evaluate("document.querySelector('.version-row').style.minHeight='1400px';document.querySelector('.version-row:last-child').scrollIntoView({block:'center'});true");
  await click('.version-row:last-child button');
  assert.ok(await cdp.evaluate("(()=>{const box=document.querySelector('#version-confirm').getBoundingClientRect(),dialog=document.querySelector('.device-manager').getBoundingClientRect();return box.top>=dialog.top && box.bottom<=dialog.bottom;})()"),'cleanup confirmation is visible even below a long version list');
  assert.equal(upgrades.deletions.length,0,'cleanup requires an explicit confirmation');
  await click('#cancel-delete-version');
  await cdp.evaluate("document.querySelector('.version-row').style.minHeight='';true");
  assert.equal(upgrades.deletions.length,0);
  await click('.version-row:last-child button');upgrades.refuseDelete=true;
  await click('#delete-version');
  await wait("document.querySelector('#versions-state').textContent.includes('正在被任务使用')");
  assert.equal(upgrades.versions.length,3);
  for(const theme of ['light','dark']) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await cdp.evaluate(`Theme.set(${JSON.stringify(theme)});document.querySelector('#versions').scrollIntoView({block:'start'});true`);
    assert.ok(await cdp.evaluate("document.querySelector('.device-manager').scrollWidth<=document.querySelector('.device-manager').clientWidth+1"),'mobile has no horizontal overflow');
    await capture('mobile-versions-'+theme);
  }
  upgrades.refuseDelete=false;
  await click('.version-row:last-child button');await click('#delete-version');
  await wait("document.querySelectorAll('.version-row').length===2");
  assert.deepEqual(upgrades.deletions,[ids[2],ids[2]],'only explicit retries send another deletion request');
  // First-time installation uses the same verified path, with no target device.
  await click('#close-setup');upgrades.hideDevices=true;
  await cdp.send('Page.reload');await wait(visible+" && !!document.querySelector('.device-manager .empty')");
  await click('#install');
  await wait("!document.querySelector('#setup').hidden && document.querySelector('#command').textContent.includes('install.sh')");
  assert.deepEqual(upgrades.requests.at(-1),{});
  upgrades.record={...upgrades.record,status:'succeeded',step:'complete',release_verified:true};upgrades.hideDevices=false;
  await click('#check-release');
  await wait(`location.pathname===${JSON.stringify('/workspace/'+test.deviceId+'/')}`);
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({guided_upgrade:true,first_install:true,target_version_verified:true,refresh_recovery:true,manual_cleanup:true,mobile_themes:true}));
} finally {await browser.close();await test.close();}
