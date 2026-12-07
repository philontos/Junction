import fs from 'node:fs/promises';
import path from 'node:path';

const valid = value => typeof value === 'string' && /^[\w-]{1,80}$/.test(value);
const number = (value, fallback, maximum) => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > maximum) throw Error('Invalid Context page.');
  return n;
};
const preview = message => ({id:message.id,role:message.role,turn_id:message.turn_id,
  preview:JSON.stringify(message.content || []).slice(0,1500)});

// All reads stay within the exact captured bundle; native logs are never read
// by this helper. Names are labels, while snapshot/source IDs select evidence.
export async function readContext(base, [command, snapshotId, sourceId, arg, size]) {
  if (!valid(snapshotId)) throw Error('Provide a snapshot ID returned by context snapshot or the message reference.');
  const root = path.join(base,'contexts',snapshotId);
  const manifest = JSON.parse(await fs.readFile(path.join(root,'manifest.json'),'utf8'));
  const sources = manifest.sources.map(({directory,...source}) => source);
  if (command === 'info' && !sourceId) return {snapshot_id:snapshotId,captured_at:manifest.captured_at,sources};
  const index = sources.findIndex(s => s.actor === sourceId);
  if (index < 0) throw Error('Source does not belong to this snapshot. Run context info SNAPSHOT_ID.');
  const normalized = JSON.parse(await fs.readFile(path.join(root,String(index+1),'.tdsp','context','normalized.json'),'utf8'));
  const messages = normalized.session?.messages || [];
  const provenance = {snapshot_id:snapshotId,captured_at:manifest.captured_at,source:sources[index]};
  if (command === 'info') return {...provenance,message_count:messages.length,diagnostics:(normalized.diagnostics || []).slice(0,20),recent:messages.slice(-5).map(preview)};
  if (command === 'message') {
    const message = messages.find(m => m.id === arg);
    if (!message) throw Error('Message not found in this snapshot.');
    const offset = number(size,0,Number.MAX_SAFE_INTEGER), text = JSON.stringify(message);
    return {...provenance,message_id:arg,offset,total:text.length,json:text.slice(offset,offset+12000),next_offset:offset+12000<text.length?offset+12000:null};
  }
  if (!['messages','search'].includes(command)) throw Error('Context commands: info, messages, message, search.');
  const searching = command === 'search';
  if (searching && (typeof arg !== 'string' || !arg.trim() || arg.length > 300)) throw Error('Provide a search phrase of 1–300 characters.');
  const rows = searching ? messages.filter(m => JSON.stringify(m.content || []).toLowerCase().includes(arg.toLowerCase())) : messages;
  const offset = number(searching?size:arg,0,Number.MAX_SAFE_INTEGER);
  const limit = searching ? 10 : number(size,10,20);
  if (!limit) throw Error('Context page size must be positive.');
  return {...provenance,total:rows.length,offset,items:rows.slice(offset,offset+limit).map(preview),next_offset:offset+limit<rows.length?offset+limit:null};
}
