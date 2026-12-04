import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { publishRelease } from './publish-release.mjs';

test('publication verifies every artifact and preserves the last valid pointer on failure', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'junction-publish-test-'));
  t.after(() => fs.rm(dir, { recursive:true, force:true }));
  const artifacts = path.join(dir, 'artifacts'), downloads = path.join(dir, 'downloads');
  await fs.mkdir(artifacts);
  const manifest = { schema_version:'junction.release/1', revision:'a'.repeat(40), version:'0.5.0', dirty:false, artifacts:{} };
  for (const kind of ['node','junction']) {
    const bytes = Buffer.from('synthetic-' + kind);
    await fs.writeFile(path.join(artifacts, kind + '.tar.gz'), bytes);
    manifest.artifacts[kind] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  const source = path.join(artifacts, 'release.json'), pointer = path.join(downloads, 'release.json');
  await fs.writeFile(source, JSON.stringify(manifest));
  await publishRelease(artifacts, downloads);
  const published = await fs.readFile(pointer, 'utf8');
  assert.deepEqual(JSON.parse(published), manifest);
  assert.equal((await fs.stat(path.join(downloads,'bundles',manifest.artifacts.node+'.tar.gz'))).mode & 0o777, 0o644);
  await publishRelease(artifacts, downloads); // Reusing the exact artifact is idempotent.
  await fs.writeFile(path.join(artifacts,'junction.tar.gz'), 'corrupt');
  await assert.rejects(publishRelease(artifacts,downloads), /checksum/);
  assert.equal(await fs.readFile(pointer,'utf8'),published);
  await fs.writeFile(source,JSON.stringify({...manifest,dirty:true}));
  await assert.rejects(publishRelease(artifacts,downloads), /clean/);
  assert.equal(await fs.readFile(pointer,'utf8'),published);
});
