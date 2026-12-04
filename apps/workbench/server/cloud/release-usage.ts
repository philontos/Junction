import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { installedRelease } from './release.js';

export interface SessionRelease { session: string; release: string; recorded_at: number }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Launch metadata stays with node task data, outside the immutable native logs. */
export async function recordSessionRelease(dataDir: string | undefined, session: string) {
  if (!dataDir || !installedRelease(root)) return;
  const directory = path.join(dataDir, 'session-releases');
  await fs.mkdir(directory, { recursive:true, mode:0o700 });
  const record: SessionRelease = { session, release:path.basename(path.resolve(root,'../..')), recorded_at:Date.now() };
  const file = path.join(directory, createHash('sha256').update(session).digest('hex') + '.json');
  const temporary = file + '.' + randomUUID();
  try {
    await fs.writeFile(temporary, JSON.stringify(record), { mode:0o600, flag:'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force:true }); }
}
