import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** Run on the publishing host after transferring the already built artifacts. */
export async function readReleaseArtifacts(artifacts) {
  const manifest = JSON.parse(await fs.readFile(path.join(artifacts, 'release.json'), 'utf8'));
  if (manifest.schema_version !== 'junction.release/1' || manifest.dirty !== false
    || !/^[a-f0-9]{40}$/.test(manifest.revision || '') || !/^[0-9][A-Za-z0-9.+-]{0,63}$/.test(manifest.version || '')) {
    throw Error('Only a clean, versioned release can be published.');
  }
  // Validate both artifacts before changing any public pointer.
  const archives = {};
  for (const kind of ['node', 'junction']) {
    const hash = manifest.artifacts?.[kind];
    if (!/^[a-f0-9]{64}$/.test(hash || '')) throw Error('Invalid artifact identity.');
    const bytes = await fs.readFile(path.join(artifacts, kind + '.tar.gz'));
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== hash) throw Error(kind + ' checksum mismatch.');
    archives[kind] = bytes;
  }
  return {manifest,archives};
}

export async function publishRelease(artifacts, downloads) {
  const {manifest,archives}=await readReleaseArtifacts(artifacts);
  await fs.mkdir(path.join(downloads, 'bundles'), { recursive: true });
  await fs.chmod(downloads,0o755);await fs.chmod(path.join(downloads,'bundles'),0o755);
  const write = async (file, bytes) => {
    const temporary = file + '.' + crypto.randomUUID() + '.new';
    try {
      await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o644 });
      await fs.chmod(temporary,0o644);
      await fs.rename(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
  };
  for (const kind of ['node', 'junction']) {
    const file = path.join(downloads, 'bundles', manifest.artifacts[kind] + '.tar.gz');
    try {
      const existing = await fs.readFile(file);
      if (!existing.equals(archives[kind])) throw Error('An immutable bundle already exists with different content.');
      await fs.chmod(file,0o644);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await write(file, archives[kind]);
    }
  }
  // Older gateways/installers still understand these two compatibility files.
  await write(path.join(downloads, 'node.tar.gz'), archives.node);
  await write(path.join(downloads, 'node.tar.gz.sha256'), manifest.artifacts.node + '\n');
  await write(path.join(downloads, 'release.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [artifacts, downloads] = process.argv.slice(2);
  if (!artifacts || !downloads) throw Error('Usage: node deploy/publish-release.mjs ARTIFACTS DOWNLOADS');
  console.log(JSON.stringify(await publishRelease(path.resolve(artifacts), path.resolve(downloads)), null, 2));
}
