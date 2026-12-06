import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { prepareDependencies } from './postinstall.mjs';

test('older installers can import SQLite from a bundle with nested workspace dependencies', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'junction-legacy-installer-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const workspace=path.join(root,'apps/workbench'),modules=path.join(root,'node_modules');
  fs.mkdirSync(path.join(workspace,'node_modules'),{recursive:true});
  fs.writeFileSync(path.join(workspace,'package.json'),'{}');
  const require=createRequire(new URL('../apps/workbench/package.json',import.meta.url));
  fs.symlinkSync(path.dirname(require.resolve('better-sqlite3/package.json')),path.join(workspace,'node_modules/better-sqlite3'),'dir');
  const helper=path.join(modules,'node-pty/prebuilds/fixture/spawn-helper');
  fs.mkdirSync(path.dirname(helper),{recursive:true});
  fs.writeFileSync(path.join(modules,'node-pty/package.json'),'{}');fs.writeFileSync(helper,'fixture',{mode:0o600});
  // This is the root import used by releases predating workspace-local SQLite.
  const smoke=()=>spawnSync(process.execPath,['--input-type=module','-e',
    "import Database from 'better-sqlite3';const db=new Database(':memory:');if(db.prepare('SELECT 1 AS ok').get().ok!==1)process.exit(1);db.close();"],{cwd:root,encoding:'utf8'});
  const before=smoke();assert.notEqual(before.status,0);assert.match(before.stderr,/ERR_MODULE_NOT_FOUND/);
  prepareDependencies(root);
  const after=smoke();assert.equal(after.status,0,after.stderr);
  assert.equal(fs.statSync(helper).mode & 0o777,0o755);
  const link=fs.readlinkSync(path.join(modules,'better-sqlite3'));
  prepareDependencies(root);assert.equal(fs.readlinkSync(path.join(modules,'better-sqlite3')),link);
  assert.equal(smoke().status,0,'an existing dependency entry remains usable');
});
