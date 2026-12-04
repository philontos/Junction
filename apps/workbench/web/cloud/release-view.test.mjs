import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseView } from './release-view.js';
import { installationView } from './install-progress.js';
const release = { version:'0.5.0', revision:'a'.repeat(40), bundle_hash:'b'.repeat(64) };

test('unknown versions stay unknown and repacking a commit does not demand an upgrade', () => {
  assert.match(releaseView({online:true},release).text,/旧节点/);
  assert.equal(releaseView({online:true},null).available,false);
  assert.equal(releaseView({online:true,release:{...release,bundle_hash:'c'.repeat(64)}},release).available,false);
  assert.equal(releaseView({online:true,release:{...release,revision:'c'.repeat(40)}},release).available,true);
  assert.match(releaseView({online:false,release},release).text,/上次版本/);
  assert.equal(releaseView({online:true,automatic_upgrade:true,release:{...release,revision:'c'.repeat(40)}},release).action,'一键升级');
  assert.equal(releaseView({online:false,automatic_upgrade:true,release:{...release,revision:'c'.repeat(40)}},release).action,'升级引导');
});
test('automatic progress never asks for a command while running and offers a manual handoff for local authorization',()=>{
  const record={target:{...release,device_id:'d'},automatic:true,device_id:'d',online:true,status:'running',step:'dependencies',issue:'none',expires:999999,updated_at:0};
  assert.equal(installationView(record,150000).retry,false,'slow installation is not automatically retried');
  assert.match(installationView({...record,status:'failed',issue:'permission'},150000).detail,/终端升级/);
  assert.match(installationView({...record,status:'pending',dispatch_uncertain:true},150000).title,/尚未确认/);
  assert.match(installationView({...record,status:'failed',issue:'network'},150000).detail,/重试一键升级/);
  assert.match(installationView({...record,expires:1},150000).detail,/重试一键升级/);
});
test('an online old node cannot complete an upgrade; completion explains task version boundaries', () => {
  const run = {target:{...release,device_id:'d'},device_id:'d',device_name:'工作电脑',online:true,status:'succeeded',step:'complete',expires:2000};
  assert.equal(installationView(run,1000).complete,false);
  const completed = installationView({...run,release_verified:true},1000);
  assert.equal(completed.complete,true);
  assert.match(completed.detail,/新建任务使用新版本/);
  assert.match(installationView({...run,status:'pending'},1000).title,/工作电脑/);
  assert.equal(installationView({...run,status:'failed',issue:'network',step:'download'},1000).retry,true);
});
