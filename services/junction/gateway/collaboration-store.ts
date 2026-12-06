import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { PermissionDomain, type Actor, type Action, type Principal } from '../../../packages/collaboration/permissions.js';
import { CloudError } from './store.js';
import { imageReferences } from '../../../packages/collaboration/attachments.js';

export type Participant = Actor & { device: string; agent: string; description: string; task: number | null; token_hash: string; environment: string };
export type RequestRecord = { id: string; room: string; sender: string; source: string | null; target: string; action: Action; text: string; images: string; references: string; origins: string; state: string; error: string | null; created: number; approved_by: string | null };
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const publicParticipant = ({ token_hash, environment, ...p }: Participant) => ({ ...p, environment: JSON.parse(environment) });
export const boundedText = (value: unknown, max: number, optional = false) => {
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim()) || value.includes('\0')) throw new CloudError(400,'内容无效或过长。');
  return value;
};
export class CollaborationStore {
  readonly permissions: PermissionDomain;
  constructor(readonly db: Database.Database) {
    this.permissions = new PermissionDomain(db);
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_rooms (id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,environment TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_members (room TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(room,owner));
      CREATE TABLE IF NOT EXISTS collaboration_invites (hash TEXT PRIMARY KEY,room TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_actors (id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,device TEXT NOT NULL,agent TEXT NOT NULL,description TEXT NOT NULL,policy TEXT NOT NULL DEFAULT 'continuous',task INTEGER,token_hash TEXT NOT NULL,environment TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_requests (id TEXT PRIMARY KEY,room TEXT NOT NULL,sender TEXT NOT NULL,source TEXT,target TEXT NOT NULL,action TEXT NOT NULL,text TEXT NOT NULL,references_json TEXT NOT NULL,origins TEXT NOT NULL,state TEXT NOT NULL,error TEXT,created INTEGER NOT NULL,approved_by TEXT);
      CREATE TABLE IF NOT EXISTS collaboration_current (room TEXT NOT NULL,owner TEXT NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(room,owner));
      CREATE TABLE IF NOT EXISTS collaboration_request_images (request TEXT PRIMARY KEY,images TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS collaboration_requests_room ON collaboration_requests(room,created);
      CREATE INDEX IF NOT EXISTS collaboration_actors_token ON collaboration_actors(token_hash);`);
    // Crash recovery never replays a possibly delivered execution.
    db.prepare("UPDATE collaboration_requests SET state='unknown',error='服务重启；请核对接收方记录，未自动重发。' WHERE state='dispatching'").run();
  }
  member(owner: string, room: string) {
    if (!this.db.prepare('SELECT 1 FROM collaboration_members WHERE room=? AND owner=?').get(room,owner)) throw new CloudError(404,'任务空间不存在。');
  }
  room(owner: string, id: string) {
    this.member(owner,id);
    const row = this.db.prepare('SELECT * FROM collaboration_rooms WHERE id=?').get(id) as any;
    return {...row, environment:JSON.parse(row.environment)};
  }
  rooms(owner: string) {
    return this.db.prepare('SELECT r.* FROM collaboration_rooms r JOIN collaboration_members m ON m.room=r.id WHERE m.owner=? ORDER BY r.created DESC LIMIT 200').all(owner)
      .map((r:any) => ({...r, environment:JSON.parse(r.environment)}));
  }
  create(owner: string, title: unknown, description: unknown, environment: object) {
    const id=crypto.randomUUID();
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO collaboration_rooms VALUES (?,?,?,?,?,?)').run(id,owner,boundedText(title || '新任务',200),boundedText(description || '',12000,true),JSON.stringify(environment),Date.now());
      this.db.prepare('INSERT INTO collaboration_members VALUES (?,?)').run(id,owner);
    })();
    return this.room(owner,id);
  }
  invite(owner: string, room: string) {
    if (this.room(owner,room).owner !== owner) throw new CloudError(403,'只有创建者可以邀请成员。');
    const token=crypto.randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO collaboration_invites VALUES (?,?,?)').run(hash(token),room,Date.now()+86400_000);
    return token;
  }
  join(owner: string, token: string) {
    return this.db.transaction(() => {
      const invite=this.db.prepare('SELECT * FROM collaboration_invites WHERE hash=? AND expires>?').get(hash(token),Date.now()) as any;
      if(!invite) throw new CloudError(404,'邀请已失效。');
      this.db.prepare('INSERT OR IGNORE INTO collaboration_members VALUES (?,?)').run(invite.room,owner);
      this.db.prepare('DELETE FROM collaboration_invites WHERE hash=?').run(hash(token));
      return this.room(owner,invite.room);
    })();
  }
  actor(id: string) { return this.db.prepare('SELECT * FROM collaboration_actors WHERE id=?').get(id) as Participant | undefined; }
  participants(owner: string, room: string) { this.member(owner,room); return (this.db.prepare('SELECT * FROM collaboration_actors WHERE room=? ORDER BY rowid').all(room) as Participant[]).map(publicParticipant); }
  add(owner: string, room: string, device: string, agent: string, description: string, environment: object) {
    this.member(owner,room);
    if (!['claude','codex','pi','kimi','shell'].includes(agent)) throw new CloudError(400,'Agent 无效。');
    const task=(environment as {task_id?:number}).task_id;
    // A tool appears once per device in a space. Its native task is internal
    // execution state, not another selectable agent identity.
    if(!task) {
      const existing=this.db.prepare('SELECT * FROM collaboration_actors WHERE room=? AND owner=? AND device=? AND agent=? ORDER BY rowid LIMIT 1').get(room,owner,device,agent) as Participant | undefined;
      if(existing)return {actor:existing,token:''};
    }
    if(task && (this.db.prepare('SELECT task,environment FROM collaboration_actors WHERE device=? AND owner=?').all(device,owner) as Participant[])
      .some(p=>p.task===task || JSON.parse(p.environment).task_id===task))throw new CloudError(409,'该原生会话已接入任务空间，请使用已有身份，或新建独立会话。');
    const id=crypto.randomUUID(), token=crypto.randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO collaboration_actors(id,owner,room,device,agent,description,token_hash,environment) VALUES (?,?,?,?,?,?,?,?)').run(id,owner,room,device,agent,boundedText(description || '',200,true),hash(token),JSON.stringify(environment));
    return {actor:this.actor(id)!,token};
  }
  authenticate(token: string): Principal | null {
    const p=this.db.prepare('SELECT * FROM collaboration_actors WHERE token_hash=?').get(hash(token)) as Participant | undefined;
    return p ? {owner:p.owner,actor:p.id} : null;
  }
  policy(owner: string,id: string, policy: unknown) {
    const p=this.actor(id); if(!p || p.owner!==owner) throw new CloudError(404,'Agent 不存在。');
    if(!['once','continuous'].includes(String(policy))) throw new CloudError(400,'授权方式无效。');
    this.db.prepare('UPDATE collaboration_actors SET policy=? WHERE id=?').run(policy,id);
  }
  snapshot(owner: string,room: string,cursor?:string) {
    this.member(owner,room);
    if(cursor && (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))throw new CloudError(400,'历史游标无效。');
    const page=this.db.prepare('SELECT rowid AS sequence,id,room,sender,source,target,action,text,references_json AS "references",origins,state,error,created,approved_by FROM collaboration_requests WHERE room=? AND rowid<? ORDER BY rowid DESC LIMIT 101').all(room,cursor?Number(cursor):Number.MAX_SAFE_INTEGER) as (RequestRecord & {sequence:number})[];
    const hasMore=page.length>100;if(hasMore)page.pop();
    const current=this.db.prepare('SELECT actor FROM collaboration_current WHERE room=? AND owner=?').get(room,owner) as any;
    return {room:this.room(owner,room),participants:this.participants(owner,room),current:current?.actor || null,
      cursor:hasMore?String(page.at(-1)!.sequence):null,requests:page.reverse().map(r=>({...r,images:this.images(r.id)}))};
  }
  private images(id:string) { return (this.db.prepare('SELECT images FROM collaboration_request_images WHERE request=?').get(id) as {images:string} | undefined)?.images || '[]'; }
  request(id: string) { const row=this.db.prepare('SELECT *,references_json AS "references" FROM collaboration_requests WHERE id=?').get(id) as RequestRecord | undefined;return row?{...row,images:this.images(id)}:undefined; }
  submit(principal: Principal,input: any) {
    return this.db.transaction(() => {
      let images:string[];
      try{images=imageReferences(input.images);}catch{throw new CloudError(400,'图片附件无效。');}
      const room=boundedText(input.room,80), id=boundedText(input.id,80), text=boundedText(input.text,64000,!!images.length);
      if(!/^[\w-]{1,80}$/.test(id)) throw new CloudError(400,'消息编号无效。');
      this.member(principal.owner,room);
      const from=principal.actor ? this.actor(principal.actor) : null;
      if(principal.actor && (!from || from.room!==room || from.owner!==principal.owner)) throw new CloudError(403,'来源 Agent 无效。');
      const current=this.db.prepare('SELECT actor FROM collaboration_current WHERE room=? AND owner=?').get(room,principal.owner) as any;
      const target=this.actor(input.target || (!principal.actor && current?.actor) || '');
      if(!target || target.room!==room) throw new CloudError(400,'请先 @ 选择接收方。');
      if(images.length && (principal.actor || target.owner!==principal.owner || target.agent==='shell'))throw new CloudError(403,'图片只能发送给自己设备上的 Agent。');
      const action:Action=input.action || 'execute';
      if(!['execute','receive'].includes(action)) throw new CloudError(400,'操作无效。');
      const references=input.references || [];
      if(!Array.isArray(references) || references.length>16 || references.some(id=>typeof id!=='string' || this.actor(id)?.room!==room)) throw new CloudError(400,'引用无效。');
      const origins=new Set([principal.owner]);
      // An agent's provenance is accumulated from all incoming collaboration
      // material. Omitting references must not launder another owner's content.
      if(from) for(const row of this.db.prepare("SELECT origins FROM collaboration_requests WHERE target=? AND state='delivered'").all(from.id) as any[]) {
        for(const owner of JSON.parse(row.origins)) origins.add(owner);
      }
      const existing=this.request(id);
      if(existing) {
        if(existing.sender!==principal.owner || existing.source!==(principal.actor || null) || existing.room!==room || existing.target!==target.id || existing.text!==text || existing.action!==action || existing.references!==JSON.stringify(references) || existing.images!==JSON.stringify(images)) throw new CloudError(409,'消息编号已被其他内容使用。');
        return existing;
      }
      const allowed=this.permissions.allowed(principal,from || null,target,action,[...origins]);
      this.db.prepare('INSERT INTO collaboration_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,room,principal.owner,principal.actor || null,target.id,action,text,JSON.stringify(references),JSON.stringify([...origins]),allowed?'ready':'auth-required',null,Date.now(),null);
      if(images.length)this.db.prepare('INSERT INTO collaboration_request_images VALUES (?,?)').run(id,JSON.stringify(images));
      if(!principal.actor) this.db.prepare('INSERT INTO collaboration_current VALUES (?,?,?) ON CONFLICT(room,owner) DO UPDATE SET actor=excluded.actor').run(room,principal.owner,target.id);
      return this.request(id)!;
    })();
  }
  decide(owner: string,id: string,accept: boolean) {
    const request=this.request(id), target=request && this.actor(request.target);
    if(!request || !target || target.owner!==owner) throw new CloudError(404,'审批不存在。');
    this.db.prepare("UPDATE collaboration_requests SET state=?,approved_by=? WHERE id=? AND state='auth-required'").run(accept?'ready':'rejected',owner,id);
    return this.request(id)!;
  }
  claim(id: string) {
    return this.db.transaction(() => {
      const request=this.request(id); if(!request || request.state!=='ready') return null;
      const target=this.actor(request.target)!;
      const from=request.source ? this.actor(request.source) : null;
      if(!request.approved_by && !this.permissions.allowed({owner:request.sender,...(request.source?{actor:request.source}:{})},from || null,target,request.action,JSON.parse(request.origins))) {
        this.db.prepare("UPDATE collaboration_requests SET state='auth-required' WHERE id=?").run(id); return null;
      }
      this.db.prepare("UPDATE collaboration_requests SET state='dispatching' WHERE id=?").run(id);
      return request;
    })();
  }
  finish(id: string,state: 'delivered'|'failed'|'unknown',error?: string) {
    this.db.prepare('UPDATE collaboration_requests SET state=?,error=? WHERE id=? AND state=\'dispatching\'').run(state,error?.slice(0,500) || null,id);
  }
}
