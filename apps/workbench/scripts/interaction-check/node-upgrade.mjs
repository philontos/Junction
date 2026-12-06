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
  assert.equal(await cdp.evaluate("document.querySelector('#cleanup-versions').disabled"),true,'protected versions cannot be bulk-cleaned');
  const extra=['d','e'].map(c=>({id:c.repeat(64)+'-node137',version:'0.5.0',revision:c.repeat(40),bytes:100*1024**2,installed_at:Date.now()-86400000,reasons:[],tasks:[],processes:[],can_delete:true}));
  upgrades.versions.push(...extra);await click('#refresh-versions');
  await wait("document.querySelectorAll('.version-row').length===4 && !document.querySelector('#cleanup-versions').disabled");
  await click('#cleanup-versions');
  assert.match(await cdp.evaluate("document.querySelector('#version-confirm').textContent"),/2 个未使用版本.*200 MiB/);
  assert.equal(upgrades.cleanups?.length || 0,0);
  await cdp.evaluate("document.querySelector('#delete-version').click();document.querySelector('#delete-version').click();true");
  await wait("document.querySelector('#cleanup-state').textContent.includes('正在清理')");
  assert.deepEqual(upgrades.cleanups,[extra.map(item=>item.id)],'the confirmed batch is submitted once');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.version-row button:not(:disabled)').length"),0);
  await capture('mobile-batch-progress');
  await cdp.send('Page.reload');await wait(visible+" && !!document.querySelector('.manage-versions')");
  await click('.manage-versions');await wait("document.querySelector('#cleanup-state').textContent.includes('正在清理')");
  assert.equal(upgrades.cleanups.length,1,'refresh recovers progress without replaying the cleanup request');
  upgrades.versions=upgrades.versions.filter(item=>item.id!==extra[0].id);
  Object.assign(upgrades.versions.at(-1),{can_delete:false,reasons:['process']});
  Object.assign(upgrades.cleanup,{status:'complete',processed:2,deleted:1,reclaimed_bytes:100*1024**2,skipped:[{id:extra[1].id,reason:'清理前发现新进程占用，已保留。'}]});
  await wait("document.querySelector('#cleanup-state').textContent.includes('已清理 1 个版本') && document.querySelectorAll('.version-row').length===3");
  assert.match(await cdp.evaluate("document.querySelector('#cleanup-state').textContent"),/1 个已跳过/);
  assert.ok(await cdp.evaluate("(()=>{const state=document.querySelector('#cleanup-state').getBoundingClientRect(),dialog=document.querySelector('.device-manager').getBoundingClientRect();return state.top>=dialog.top && state.bottom<=dialog.bottom;})()"),'completion remains visible after the version list shrinks');
  await capture('mobile-batch-result');
  // Every device gets a copyable command, including those able to auto-upgrade.
  await click('#close-versions');await click('#close-setup');
  upgrades.automatic=true;upgrades.current={...latest,revision:'c'.repeat(40)};
  await click('#check-release');await wait("document.querySelector('.device-update').textContent==='终端升级'");
  await cdp.evaluate("document.querySelector('.device-update').click();document.querySelector('.device-update').click();true");
  await wait("document.querySelector('#setup-status').textContent.includes('等待在') && !document.querySelector('#command').parentElement.hidden");
  assert.equal(upgrades.upgradePosts || 0,0,'opening the guide never starts a background upgrade');
  await cdp.evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedInstallCommand=text;}}});true");
  await click('#copy');await wait("document.querySelector('#copy').textContent==='已复制'");
  assert.equal(await cdp.evaluate('window.copiedInstallCommand'),await cdp.evaluate("document.querySelector('#command').textContent"),'copy hands off the exact device-bound command');
  await capture('mobile-command-upgrade');
  await cdp.send('Page.reload');await wait(visible+" && document.querySelector('#setup-status').textContent.includes('等待在')");
  assert.equal(await cdp.evaluate("document.querySelector('#command').textContent"),'');
  assert.ok(!(await cdp.evaluate('JSON.stringify(sessionStorage)')).includes('a'.repeat(24)));
  await click('#retry-install');await wait("!document.querySelector('#command').parentElement.hidden");
  assert.equal(upgrades.upgradePosts || 0,0,'regenerating a command is also manual');
  // Older tabs may still have an automatic receipt. Observe it and hand retries
  // to the terminal without dispatching another operation.
  Object.assign(upgrades.record,{status:'failed',step:'tools',issue:'tools'});
  upgrades.upgradeReceipt={installation_id:'b'.repeat(64),state:'failed',issue:'tools'};
  await cdp.evaluate("sessionStorage.setItem('switchyard-install:fixture-user:automatic','b'.repeat(64));true");
  await cdp.send('Page.reload');await wait(visible+" && !document.querySelector('#manual-upgrade').hidden");
  await click('#manual-upgrade');await wait("!document.querySelector('#command').parentElement.hidden");
  assert.equal(upgrades.upgradePosts || 0,0,'legacy failure recovery generates a command without automation');
  Object.assign(upgrades.record,{status:'succeeded',step:'complete',release_verified:false});
  await click('#check-release');await wait("document.querySelector('#setup-status').textContent.includes('等待目标版本')");
  upgrades.current=latest;upgrades.record.release_verified=true;
  await click('#check-release');await wait("document.querySelector('#setup-status').textContent.includes('升级完成')");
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
  console.log(JSON.stringify({guided_upgrade:true,copyable_command:true,manual_handoff:true,no_background_upgrade:true,first_install:true,target_version_verified:true,refresh_recovery:true,manual_cleanup:true,batch_cleanup:true,batch_progress_recovery:true,mobile_themes:true}));
} finally {await browser.close();await test.close();}
