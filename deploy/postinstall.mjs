import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export function prepareDependencies(root) {
  root = fs.realpathSync(root);
  const require = createRequire(path.join(root, 'apps/workbench/package.json'));
  const prebuilds = path.join(path.dirname(require.resolve('node-pty/package.json')), 'prebuilds');
  if (fs.existsSync(prebuilds)) for (const dir of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }
  // An upgrade runs the PREVIOUS release's installer. Older installers import
  // SQLite from the bundle root; npm may now nest it inside the workspace due
  // to optional peer dependencies. Preserve that entry point in every bundle.
  const sqlite = path.dirname(require.resolve('better-sqlite3/package.json'));
  const compatibility = path.join(root, 'node_modules/better-sqlite3');
  if (!fs.existsSync(compatibility)) fs.symlinkSync(
    process.platform === 'win32' ? sqlite : path.relative(path.dirname(compatibility), sqlite),
    compatibility, process.platform === 'win32' ? 'junction' : 'dir');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  prepareDependencies(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
