import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { createPanel, panelWorkspaceError } from '../task/panels.js';
import { getOwnedRepo, getOwnedTask } from '../core/ownership.js';

type DB = Database.Database;
export interface LegacyRoom {
  id: string; title: string; description: string; environment: any;
  actors: { id: string; name?: string; agent: string; description: string; task?: number; environment: any; pending_configuration?: boolean }[];
  requests?: { id: string; target: string; text: string; action: string; state: string; error?: string; created: number }[];
}
function schema(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS legacy_workbench_rooms (
    scope TEXT NOT NULL, room_id TEXT NOT NULL, panel_id INTEGER, archive_json TEXT NOT NULL, issues_json TEXT NOT NULL,
    PRIMARY KEY(scope,room_id));
    CREATE TABLE IF NOT EXISTS legacy_workbench_state (scope TEXT PRIMARY KEY, completed INTEGER NOT NULL);`);
}
export function importLegacyRoom(db: DB, scope: string, room: LegacyRoom, deviceId: string) {
  schema(db);
  return db.transaction(() => {
    const previous = db.prepare('SELECT panel_id FROM legacy_workbench_rooms WHERE scope=? AND room_id=?').get(scope,room.id) as {panel_id:number}|undefined;
    if (previous) return previous.panel_id;
    const issues: string[] = [];
    // A shared old room may have been created on another device. Its numeric
    // repository ID cannot identify a repository in this node's database.
    const foreignWorkspace = room.environment?.device && room.environment.device !== deviceId;
    if (foreignWorkspace) issues.push('原面板工作区属于其他设备，已保留配置，未按同号仓库建立关联。');
    const repo = foreignWorkspace ? null : room.environment?.repo_id;
    const repoId = repo && getOwnedRepo(db,repo) ? Number(repo) : null;
    if (repo && !repoId) issues.push('原仓库不在此节点，已保留配置，未创建工作区。');
    const base = (room.title?.trim() || '新任务').slice(0,180);
    let title=base, suffix=1;
    while (db.prepare('SELECT id FROM panels WHERE title=? AND repo_id IS ?').get(title,repoId)) title=`${base} (${++suffix})`;
    const panel=createPanel(db,title,room.description,repoId);
    const bindings=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_bindings'").get();
    for (const actor of room.actors) {
      const binding=bindings ? db.prepare('SELECT task FROM collaboration_bindings WHERE actor=?').get(actor.id) as {task:number}|undefined : undefined;
      actor.pending_configuration=!binding && !actor.task && !actor.environment?.task_id;
      if (!binding) {
        if (actor.task || actor.environment?.task_id) issues.push(`${actor.name || actor.id}：未找到本机身份绑定，保留原记录，未猜测会话。`);
        continue;
      }
      if (foreignWorkspace) {
        issues.push(`${actor.name || actor.id}：原面板属于其他设备，保留本机会话的现有分组。`); continue;
      }
      const task=getOwnedTask(db,binding.task);
      if (!task || task.agent!==actor.agent || (actor.task && actor.task!==task.id)) {
        issues.push(`${actor.name || actor.id}：会话绑定不匹配，未修改本机任务。`); continue;
      }
      if (panelWorkspaceError(panel,task.kind==='repo' ? task.repo_id : null)) {
        issues.push(`${actor.name || actor.id}：工作区与原面板不一致，保留现有任务。`); continue;
      }
      if (task.panel_id != null) {
        issues.push(`${actor.name || actor.id}：已属于本机面板，保留现有分组。`); continue;
      }
      // Display metadata only. Native session IDs, files, worktrees, status,
      // receipts and queued input are never reconstructed from cloud rows.
      db.prepare('UPDATE tasks SET panel_id=?,title=? WHERE id=?').run(panel.id,actor.name?.trim() || task.title,task.id);
    }
    db.prepare('INSERT INTO legacy_workbench_rooms VALUES (?,?,?,?,?)').run(scope,room.id,panel.id,JSON.stringify(room),JSON.stringify(issues));
    return panel.id;
  })();
}
export function legacyPanelRecord(db: DB, panelId: number) {
  schema(db);
  const row=db.prepare('SELECT archive_json,issues_json FROM legacy_workbench_rooms WHERE panel_id=? LIMIT 1').get(panelId) as any;
  return row ? { ...JSON.parse(row.archive_json), issues: JSON.parse(row.issues_json) } : null;
}
export function legacyPanelIds(db: DB) {
  schema(db);
  return new Set((db.prepare('SELECT panel_id FROM legacy_workbench_rooms').all() as {panel_id:number}[]).map(row=>row.panel_id));
}

export const legacyMigrationStatus: {state:string;error?:string} = {state:'not-needed'};
let running: Promise<void> | undefined;
export function migrateLegacyWorkbench(db: DB, configFile = process.env.SWITCHYARD_NODE_CONFIG, request: typeof fetch = fetch) {
  if (!configFile) return Promise.resolve();
  return running ||= (async () => {
    schema(db);
    legacyMigrationStatus.state='checking'; delete legacyMigrationStatus.error;
    try {
      const config=JSON.parse(fs.readFileSync(configFile,'utf8'));
      const origin=new URL(config.server).origin;
      if (!origin.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) throw new Error('Invalid node origin');
      const identity=await request(origin+'/hub/node',{headers:{authorization:'Bearer '+config.device_token},signal:AbortSignal.timeout(10000),redirect:'error'});
      if (!identity.ok) throw new Error('Node identity unavailable');
      const account=await identity.json() as any;
      if (account.device_id!==config.device_id || !account.user_id) throw new Error('Node identity mismatch');
      const scope=JSON.stringify([origin,account.user_id,config.device_id]);
      if (db.prepare('SELECT 1 FROM legacy_workbench_state WHERE scope=? AND completed=1').get(scope)) {legacyMigrationStatus.state='completed';return;}
      const read=async (route:string) => {
        const response=await request(origin+'/hub/node/legacy-workbench'+route,{headers:{authorization:'Bearer '+config.device_token},signal:AbortSignal.timeout(15000),redirect:'error'});
        if (!response.ok) throw new Error('Legacy export unavailable');
        return response.json() as Promise<any>;
      };
      let after:number|null=0;
      do {
        const page=await read('?after='+after);
        if (page.owner!==account.user_id || page.device!==config.device_id || !Array.isArray(page.rooms)) throw new Error('Legacy identity mismatch');
        for (const room of page.rooms as LegacyRoom[]) {
          if (db.prepare('SELECT 1 FROM legacy_workbench_rooms WHERE scope=? AND room_id=?').get(scope,room.id)) continue;
          room.requests=[];
          let cursor:number|null=0;
          do {
            const records=await read('/'+encodeURIComponent(room.id)+'/requests?after='+cursor);
            if (!Array.isArray(records.items) || (records.next!=null && (!Number.isSafeInteger(records.next) || records.next<=cursor!))) throw new Error('Invalid migration page');
            room.requests.push(...records.items); cursor=records.next;
          } while (cursor!=null);
          importLegacyRoom(db,scope,room,config.device_id);
        }
        if (page.next!=null && (!Number.isSafeInteger(page.next) || page.next<=after!)) throw new Error('Invalid migration cursor');
        after=page.next;
      } while (after!=null);
      db.prepare('INSERT OR REPLACE INTO legacy_workbench_state VALUES (?,1)').run(scope);
      legacyMigrationStatus.state='completed';
    } catch {
      legacyMigrationStatus.state='pending';
      legacyMigrationStatus.error='旧任务分组尚未迁移，请确认云端与节点都已升级后重试。本机会话仍可使用。';
    }
  })().finally(()=>{running=undefined;});
}
