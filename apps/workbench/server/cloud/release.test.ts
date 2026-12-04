import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedRelease } from './release.js';
import { nodeRelease } from '../../../../packages/node-transport/release.js';

test('the running directory supplies the bundle identity; dirty and development sources are unknown', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-release-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const source = { revision:'a'.repeat(40), version:'0.5.0', dirty:false }, hash = 'b'.repeat(64);
  const release = path.join(temporary, hash + '-node137'), root = path.join(release, 'apps/workbench');
  fs.mkdirSync(root, { recursive:true });
  fs.writeFileSync(path.join(release, 'release-source.json'), JSON.stringify(source));
  assert.deepEqual(installedRelease(root), { revision:source.revision, version:source.version, bundle_hash:hash });
  fs.writeFileSync(path.join(release, 'release-source.json'), JSON.stringify({ ...source, dirty:true }));
  assert.equal(installedRelease(root), null);
  assert.equal(installedRelease(temporary), null);
  assert.equal(nodeRelease({ ...source, bundle_hash:'../../file' }), null);
  assert.equal(nodeRelease({ ...source, bundle_hash:hash, version:'<script>' }), null);
});
