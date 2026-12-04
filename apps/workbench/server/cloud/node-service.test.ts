import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { activateService, ActivationError } from './node-service.js';

test('failed activation restores and verifies the previous service without stopping task processes', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'junction-service-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'owned.service');await fs.writeFile(file,'old service');
  const started:string[]=[];
  await assert.rejects(activateService({file,content:'new service',restart:async()=>{started.push(await fs.readFile(file,'utf8'));},
    verify:async()=>{throw Error('New node did not connect');},verifyPrevious:async()=>{assert.equal(await fs.readFile(file,'utf8'),'old service');}}),
    (error:unknown)=>error instanceof ActivationError && error.rolledBack);
  assert.deepEqual(started,['new service','old service']);
  assert.equal(await fs.readFile(file,'utf8'),'old service');
  await activateService({file,content:'working service',restart:async()=>{},verify:async()=>{},verifyPrevious:async()=>{throw Error('Unexpected rollback');}});
  assert.equal(await fs.readFile(file,'utf8'),'working service');
});
