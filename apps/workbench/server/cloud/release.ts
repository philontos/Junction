import fs from 'node:fs';
import path from 'node:path';
import { nodeRelease, type NodeRelease } from '../../../../packages/node-transport/release.js';

export function installedRelease(workbenchRoot: string): NodeRelease | null {
  const root = path.resolve(workbenchRoot, '../..');
  try {
    const file = path.join(root, 'release-source.json');
    const source = JSON.parse(fs.readFileSync(fs.existsSync(file) ? file : path.join(root, 'release.json'), 'utf8'));
    const bundle_hash = /^([a-f0-9]{64})(?:-node\d+(?:-repair-\d+)?)?$/.exec(path.basename(root))?.[1];
    if (source.dirty !== false || !bundle_hash) return null;
    return nodeRelease({ ...source, version: source.version || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, bundle_hash });
  } catch { return null; }
}
