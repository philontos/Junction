import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollaborationAttachments } from './attachments.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5s8AAAAASUVORK5CYII=','base64');
test('draft images stay on the receiving actor and reject paths, spoofed types and symlinks',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'junction-collaboration-images-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const images=new CollaborationAttachments(root),saved=await images.upload('codex','image/png',png);
  assert.deepEqual((await images.read('codex',[saved.attachment]))[0].data,png);
  await assert.rejects(images.read('claude',[saved.attachment]));
  await assert.rejects(images.read('codex',['../private.png']));
  await assert.rejects(images.read('codex',[saved.attachment,saved.attachment]));
  await assert.rejects(images.upload('../escape','image/png',png));
  await assert.rejects(images.upload('codex','image/jpeg',png));
  await assert.rejects(images.upload('codex','image/png',Buffer.from('<html>')));
  const symlink='paste-00000000-0000-4000-8000-000000000000.png';
  await fs.symlink(path.join(root,'collaboration/codex/attachments',saved.attachment),path.join(root,'collaboration/codex/attachments',symlink));
  await assert.rejects(images.read('codex',[symlink]));
});
