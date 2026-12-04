import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
if (git('status', '--porcelain')) throw Error('Commit all changes before building a release.');
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) throw Error('Build the published origin/main revision; fetch main first.');
await import('./build.mjs');
