import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createGateway } from './gateway.js';

test('only content-addressed public code is immutable; account data and HTML remain no-store', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'junction-cache-test-'));
  const web=path.join(dir,'web');
  for(const folder of ['cloud','built','vendor'])fs.mkdirSync(path.join(web,folder),{recursive:true});
  const code='window.publicFixture=true;';
  fs.writeFileSync(path.join(web,'built/main-ABCDEFGH.js'),code);
  fs.writeFileSync(path.join(web,'vendor/xterm.js'),code);
  fs.writeFileSync(path.join(web,'cloud/index.html'),'<!doctype html><title>Fixture</title>');
  fs.writeFileSync(path.join(web,'cloud/workbench-assets.json'),'{}');
  const gateway=createGateway({root:dir,data:path.join(dir,'data'),origin:'http://127.0.0.1',junctionPort:1});
  t.after(()=>{gateway.close();fs.rmSync(dir,{recursive:true,force:true});});
  gateway.server.listen(0,'127.0.0.1'); await once(gateway.server,'listening');
  const origin='http://127.0.0.1:'+(gateway.server.address() as any).port;
  const hash=crypto.createHash('sha256').update(code).digest('hex').slice(0,16);
  for(const url of ['/built/main-ABCDEFGH.js','/vendor/xterm.js?v='+hash]) {
    const response=await fetch(origin+url);
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'public, max-age=31536000, immutable');
  }
  for(const url of ['/','/hub/session','/hub/devices','/workspace/11111111-1111-1111-1111-111111111111/']) {
    const response=await fetch(origin+url,{redirect:'manual'});
    assert.equal(response.headers.get('cache-control'),'no-store',url);
  }
  for(const url of ['/vendor/xterm.js','/vendor/xterm.js?v=old','/cloud/workbench-assets.json']) {
    const response=await fetch(origin+url);
    assert.equal(response.headers.get('cache-control'),'public, max-age=0, must-revalidate');
  }
});
