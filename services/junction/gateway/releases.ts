import fs from 'node:fs';
import path from 'node:path';
import { nodeRelease, type NodeRelease } from '../../../packages/node-transport/release.js';

/** One atomic manifest is the publication pointer; the referenced bundle is immutable. */
export function publishedRelease(bundle?: string): NodeRelease | null {
  if (!bundle) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(bundle), 'release.json'), 'utf8'));
    if (manifest.schema_version !== 'junction.release/1' || manifest.dirty !== false) return null;
    const release = nodeRelease({ ...manifest, bundle_hash: manifest.artifacts?.node });
    if (!release || !fs.statSync(path.join(path.dirname(bundle), 'bundles', release.bundle_hash + '.tar.gz')).isFile()) return null;
    return release;
  } catch { return null; }
}
