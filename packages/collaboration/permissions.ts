// Authorization is independent of transport, models and the presentation layer.
// Identity must be resolved by the caller's authenticated boundary, never from text.
import type Database from 'better-sqlite3';

export type Action = 'receive' | 'execute';
export type Actor = { id: string; owner: string; room: string; policy: 'continuous' | 'once' };
export type Principal = { owner: string; actor?: string };
export class PermissionDomain {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_consents (
      room TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, action TEXT NOT NULL,
      owner TEXT NOT NULL, PRIMARY KEY(room,a,b,action,owner));`);
  }
  consent(owner: string, from: Actor, to: Actor, action: Action, allow: boolean) {
    if (from.room !== to.room || ![from.owner, to.owner].includes(owner)) throw new Error('无权修改这份授权。');
    const [a, b] = [from.id, to.id].sort();
    if (allow) this.db.prepare('INSERT OR IGNORE INTO collaboration_consents VALUES (?,?,?,?,?)').run(from.room, a, b, action, owner);
    else this.db.prepare('DELETE FROM collaboration_consents WHERE room=? AND a=? AND b=? AND action=? AND owner=?').run(from.room, a, b, action, owner);
  }
  trusted(from: Actor, to: Actor, action: Action) {
    if (from.room !== to.room || from.policy === 'once' || to.policy === 'once') return false;
    if (from.owner === to.owner) return true;
    const [a,b] = [from.id, to.id].sort();
    const owners = this.db.prepare('SELECT owner FROM collaboration_consents WHERE room=? AND a=? AND b=? AND action=?').all(from.room,a,b,action) as {owner:string}[];
    return [from.owner,to.owner].every(owner => owners.some(row => row.owner === owner));
  }
  allowed(principal: Principal, from: Actor | null, to: Actor, action: Action, originOwners: string[]) {
    // Direct human input to their own executor is already an explicit instruction.
    // Agent requests cannot impersonate that path or discard upstream ownership.
    if (!principal.actor && principal.owner === to.owner && originOwners.every(owner => owner === to.owner)) return true;
    if (!from || principal.actor !== from.id || principal.owner !== from.owner) return false;
    if (originOwners.some(owner => owner !== from.owner && owner !== to.owner)) return false;
    return this.trusted(from, to, action);
  }
}
