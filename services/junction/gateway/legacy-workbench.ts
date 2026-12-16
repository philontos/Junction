import type Database from 'better-sqlite3';

// Migration-only reads. Never instantiate CollaborationStore: its constructor
// reconciles the old execution queue. Old rows remain untouched for rollback.
const exists = (db: Database.Database, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const decode = (value: string) => JSON.parse(value || '{}');
export function legacyRooms(db: Database.Database, owner: string, device: string, after = 0) {
  if (!exists(db, 'collaboration_rooms')) return { rooms: [], next: null };
  const named = exists(db, 'collaboration_actor_names');
  const rooms = db.prepare(`SELECT rowid AS cursor,id,title,description,environment FROM collaboration_rooms
    WHERE rowid>? AND owner=? AND (json_extract(environment,'$.device')=? OR id IN
      (SELECT room FROM collaboration_actors WHERE owner=? AND device=?)) ORDER BY rowid LIMIT 50`).all(after,owner,device,owner,device) as any[];
  for (const room of rooms) {
    room.environment = decode(room.environment);
    room.actors = db.prepare(`SELECT a.id,a.agent,a.description,a.task,a.environment,${named ? 'n.name' : 'NULL AS name'}
      FROM collaboration_actors a ${named ? 'LEFT JOIN collaboration_actor_names n ON n.actor=a.id' : ''}
      WHERE a.room=? AND a.owner=? AND a.device=? ORDER BY a.rowid`).all(room.id,owner,device)
      .map((actor: any) => ({ ...actor, environment: decode(actor.environment) }));
  }
  return { rooms, next: rooms.length === 50 ? rooms.at(-1).cursor : null };
}

export function legacyRequests(db: Database.Database, owner: string, device: string, room: string, after = 0) {
  if (!exists(db, 'collaboration_requests')) return { items: [], next: null };
  // Only this device's own receiving history; no other owner's messages,
  // tokens, grants, raw native logs or Context snapshots are exported.
  const items = db.prepare(`SELECT r.rowid AS cursor,r.id,r.target,r.text,r.action,r.state,r.error,r.created
    FROM collaboration_requests r JOIN collaboration_actors a ON a.id=r.target
    JOIN collaboration_rooms room ON room.id=a.room
    WHERE r.rowid>? AND r.room=? AND a.room=? AND room.owner=? AND a.owner=? AND a.device=?
    ORDER BY r.rowid LIMIT 100`).all(after,room,room,owner,owner,device) as any[];
  return { items, next: items.length === 100 ? items.at(-1).cursor : null };
}
