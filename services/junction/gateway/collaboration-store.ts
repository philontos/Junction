import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { PermissionDomain, type Actor, type Action, type Principal } from '../../../packages/collaboration/permissions.js';
import { CloudError } from './store.js';
import { imageReferences } from '../../../packages/collaboration/attachments.js';
import {CollaborationMailbox} from './collaboration-mailbox.js';

export type Participant = Actor & { device: string; agent: string; description: string; task: number | null; token_hash: string; environment: string; name?: string };
export type RequestRecord = { id: string; room: string; sender: string; source: string | null; target: string; action: Action; text: string; images: string; contexts: string; initial_context: string | null; snapshots: string; references: string; origins: string; state: string; error: string | null; created: number; approved_by: string | null };
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const publicParticipant = ({ token_hash, environment, ...p }: Participant) => ({ ...p, environment: JSON.parse(environment) });
export const boundedText = (value: unknown, max: number, optional = false) => {
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim()) || value.includes('\0')) throw new CloudError(400,'内容无效或过长。');
  return value;
};
export class CollaborationStore {
  readonly permissions: PermissionDomain;
  readonly mailbox: CollaborationMailbox;
  constructor(readonly db: Database.Database) {
    this.permissions = new PermissionDomain(db);
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_rooms (id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,environment TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_members (room TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(room,owner));
      CREATE TABLE IF NOT EXISTS collaboration_viewers (room TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(room,owner));
      CREATE TABLE IF NOT EXISTS collaboration_invites (hash TEXT PRIMARY KEY,room TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_actors (id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,device TEXT NOT NULL,agent TEXT NOT NULL,description TEXT NOT NULL,policy TEXT NOT NULL DEFAULT 'continuous',task INTEGER,token_hash TEXT NOT NULL,environment TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_requests (id TEXT PRIMARY KEY,room TEXT NOT NULL,sender TEXT NOT NULL,source TEXT,target TEXT NOT NULL,action TEXT NOT NULL,text TEXT NOT NULL,references_json TEXT NOT NULL,origins TEXT NOT NULL,state TEXT NOT NULL,error TEXT,created INTEGER NOT NULL,approved_by TEXT);
      CREATE TABLE IF NOT EXISTS collaboration_current (room TEXT NOT NULL,owner TEXT NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(room,owner));
      CREATE TABLE IF NOT EXISTS collaboration_request_images (request TEXT PRIMARY KEY,images TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_actor_names (actor TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_request_contexts (request TEXT PRIMARY KEY,actors TEXT NOT NULL,snapshots TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS collaboration_request_initial_contexts (request TEXT PRIMARY KEY,actor TEXT NOT NULL,included INTEGER);
      CREATE TABLE IF NOT EXISTS collaboration_workspaces (actor TEXT PRIMARY KEY,workspace TEXT NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_workspace_grants(actor TEXT NOT NULL,workspace TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(actor,workspace));
      CREATE INDEX IF NOT EXISTS collaboration_requests_room ON collaboration_requests(room,created);
      CREATE INDEX IF NOT EXISTS collaboration_actors_token ON collaboration_actors(token_hash);`);
    this.mailbox=new CollaborationMailbox(db);
    // Crash recovery never replays a possibly delivered execution.
    db.prepare("UPDATE collaboration_requests SET state='unknown',error='服务重启；请核对接收方记录，未自动重发。' WHERE state='dispatching'").run();
  }
  member(owner: string, room: string) {
    if (!this.db.prepare('SELECT 1 FROM collaboration_members WHERE room=? AND owner=? UNION ALL SELECT 1 FROM collaboration_viewers WHERE room=? AND owner=? LIMIT 1').get(room,owner,room,owner)) throw new CloudError(404,'任务空间不存在。');
  }
  editor(owner: string, room: string) {
    this.member(owner,room);
    if(this.db.prepare('SELECT 1 FROM collaboration_viewers WHERE room=? AND owner=?').get(room,owner))throw new CloudError(403,'此任务为只读，暂不支持参与执行。');
  }
  room(owner: string, id: string) {
    this.member(owner,id);
    const row = this.db.prepare('SELECT * FROM collaboration_rooms WHERE id=?').get(id) as any;
    const access=this.db.prepare('SELECT 1 FROM collaboration_viewers WHERE room=? AND owner=?').get(id,owner)?'view':'collaborate';
    return {...row, access, environment:JSON.parse(row.environment)};
  }
  rooms(owner: string) {
    return this.db.prepare("SELECT r.*,CASE WHEN v.owner IS NULL THEN 'collaborate' ELSE 'view' END AS access FROM collaboration_rooms r JOIN (SELECT room,owner FROM collaboration_members UNION SELECT room,owner FROM collaboration_viewers) m ON m.room=r.id LEFT JOIN collaboration_viewers v ON v.room=r.id AND v.owner=m.owner WHERE m.owner=? ORDER BY r.created DESC LIMIT 200").all(owner)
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
      // Keep viewers out of the legacy execution-membership table: rolling back
      // to an older gateway must not accidentally grant them execution rights.
      if(!this.db.prepare('SELECT 1 FROM collaboration_members WHERE room=? AND owner=?').get(invite.room,owner))
        this.db.prepare('INSERT OR IGNORE INTO collaboration_viewers VALUES (?,?)').run(invite.room,owner);
      this.db.prepare('DELETE FROM collaboration_invites WHERE hash=?').run(hash(token));
      return this.room(owner,invite.room);
    })();
  }
  actor(id: string) { return this.db.prepare('SELECT a.*,n.name FROM collaboration_actors a LEFT JOIN collaboration_actor_names n ON n.actor=a.id WHERE a.id=?').get(id) as Participant | undefined; }
  participants(owner: string, room: string) { this.member(owner,room); return (this.db.prepare('SELECT id FROM collaboration_actors WHERE room=? ORDER BY rowid').all(room) as {id:string}[]).map(p=>({...publicParticipant(this.actor(p.id)!),workspace:this.workspace(p.id),workspaceGrants:this.workspaceGrants(p.id)})); }
  add(owner: string, room: string, device: string, agent: string, description: string, environment: object, instance?:string, name?:string) {
    this.editor(owner,room);
    if (!['claude','codex','pi','kimi','shell'].includes(agent)) throw new CloudError(400,'Agent 无效。');
    const task=(environment as {task_id?:number}).task_id;
    const contextSource=(environment as {context_source?:unknown}).context_source;
    if(contextSource!==undefined) {
      if(!instance || task || agent==='shell')throw new CloudError(400,'起始 Context 仅用于新建独立 Agent 实例。');
      this.contextActors({id:instance,owner,room,device} as Participant,[contextSource]);
    }
    if(instance) {
      if(!/^[a-f0-9-]{36}$/i.test(instance))throw new CloudError(400,'实例编号无效。');
      const existing=this.actor(instance);
      if(existing) {
        if(existing.owner!==owner || existing.room!==room || existing.device!==device || existing.agent!==agent)throw new CloudError(409,'实例编号已被使用。');
        if(JSON.parse(existing.environment).context_source!==contextSource)throw new CloudError(409,'实例已创建，不能更换起始 Context。');
        return {actor:existing,token:''};
      }
    }
    if(name!==undefined)boundedText(name,80,true);
    // Older clients still select a tool; new clients supply a stable instance ID.
    if(!task && !instance) {
      const existing=this.db.prepare('SELECT * FROM collaboration_actors WHERE room=? AND owner=? AND device=? AND agent=? ORDER BY rowid LIMIT 1').get(room,owner,device,agent) as Participant | undefined;
      if(existing)return {actor:existing,token:''};
    }
    if(task && (this.db.prepare('SELECT task,environment FROM collaboration_actors WHERE device=? AND owner=?').all(device,owner) as Participant[])
      .some(p=>p.task===task || JSON.parse(p.environment).task_id===task))throw new CloudError(409,'该原生会话已接入任务空间，请使用已有身份，或新建独立会话。');
    const id=instance || crypto.randomUUID(), token=crypto.randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO collaboration_actors(id,owner,room,device,agent,description,token_hash,environment) VALUES (?,?,?,?,?,?,?,?)').run(id,owner,room,device,agent,boundedText(description || '',200,true),hash(token),JSON.stringify(environment));
    if(name?.trim())this.rename(owner,id,name);
    this.db.prepare("INSERT INTO collaboration_workspaces VALUES (?,?,'approved')").run(id,id);
    return {actor:this.actor(id)!,token};
  }
  rename(owner:string,id:string,value:unknown) {
    const actor=this.actor(id);if(!actor || actor.owner!==owner)throw new CloudError(404,'实例不存在。');
    const name=boundedText(value,80).trim();
    this.db.prepare('INSERT INTO collaboration_actor_names VALUES (?,?) ON CONFLICT(actor) DO UPDATE SET name=excluded.name').run(id,name);
    return publicParticipant(this.actor(id)!);
  }
  workspace(id:string):{workspace:string;state:string} {
    return this.db.prepare('SELECT workspace,state FROM collaboration_workspaces WHERE actor=?').get(id) as any || {workspace:id,state:'approved'};
  }
  requestWorkspace(owner:string,id:string,source:string) {
    const actor=this.actor(id), other=this.actor(source);
    if(!actor || !other || actor.owner!==owner || other.owner!==owner || actor.room!==other.room || actor.device!==other.device)throw new CloudError(403,'只能申请同一任务、同一设备上自己的工作区。');
    if(!actor.task && this.db.prepare("SELECT 1 FROM collaboration_requests WHERE target=? AND state IN ('ready','dispatching','unknown')").get(id))throw new CloudError(409,'实例已启动或正在启动，不能切换工作区。请新建实例。');
    const workspace=source===id?(actor.task?this.workspace(id).workspace:id):this.workspace(source).workspace;
    const primary=this.actor(workspace);
    if(source!==id && (!primary?.task || primary.agent==='shell' || this.workspace(source).state!=='approved'))throw new CloudError(409,'来源工作区尚未就绪。');
    if(actor.task) {
      if(workspace===this.workspace(id).workspace)return {workspace,state:'approved'};
      this.db.prepare("INSERT INTO collaboration_workspace_grants VALUES (?,?,'pending') ON CONFLICT(actor,workspace) DO UPDATE SET state='pending' WHERE state!='approved'").run(id,workspace);
      return this.workspaceGrants(id).find(g=>g.workspace===workspace)!;
    }
    this.db.prepare('INSERT INTO collaboration_workspaces VALUES (?,?,?) ON CONFLICT(actor) DO UPDATE SET workspace=excluded.workspace,state=excluded.state').run(id,workspace,source===id?'approved':'pending');
    return this.workspace(id);
  }
  workspaceGrants(id:string):{workspace:string;state:string}[] {
    return this.db.prepare('SELECT workspace,state FROM collaboration_workspace_grants WHERE actor=?').all(id) as any;
  }
  decideWorkspace(owner:string,id:string,accept:boolean,workspace?:string) {
    const actor=this.actor(id), entry=workspace?this.workspaceGrants(id).find(g=>g.workspace===workspace):this.workspace(id), primary=entry && this.actor(entry.workspace);
    if(!actor || !primary || actor.owner!==owner || primary.owner!==owner)throw new CloudError(404,'工作区申请不存在。');
    if(workspace) {
      this.db.prepare("UPDATE collaboration_workspace_grants SET state=? WHERE actor=? AND workspace=? AND state='pending'").run(accept?'approved':'rejected',id,workspace);
      return this.workspaceGrants(id).find(g=>g.workspace===workspace);
    }
    this.db.prepare("UPDATE collaboration_workspaces SET state=? WHERE actor=? AND state='pending'").run(accept?'approved':'rejected',id);
    return this.workspace(id);
  }
  contextActors(target:Participant,ids:unknown):Participant[] {
    if(!Array.isArray(ids) || ids.length>8 || new Set(ids).size!==ids.length)throw new CloudError(400,'一次最多引用 8 个不同的 Context。');
    return ids.map(id=>{
      const source=typeof id==='string'?this.actor(id):null;
      if(!source || source.id===target.id || source.owner!==target.owner || source.room!==target.room || source.device!==target.device || !source.task || source.agent==='shell')throw new CloudError(403,'只能引用同一任务面板、同一设备上自己的其他已启动 Agent 实例。');
      return source;
    });
  }
  snapshots(id:string,snapshots:unknown) {
    this.db.prepare('UPDATE collaboration_request_contexts SET snapshots=? WHERE request=?').run(JSON.stringify(snapshots),id);
  }
  initialContextForDispatch(id:string,taskStarted:boolean):string|null {
    // Freeze the actual wire payload on its first attempt. If capture fails and
    // a later input starts the task, retry must still match the node's receipt.
    this.db.prepare('UPDATE collaboration_request_initial_contexts SET included=? WHERE request=? AND included IS NULL').run(taskStarted?0:1,id);
    const row=this.db.prepare('SELECT actor,included FROM collaboration_request_initial_contexts WHERE request=?').get(id) as {actor:string;included:number}|undefined;
    return row?.included===1?row.actor:null;
  }
  private contextData(id:string) {
    const row=this.db.prepare('SELECT c.actors,c.snapshots,i.actor AS initial_context FROM collaboration_request_contexts c LEFT JOIN collaboration_request_initial_contexts i ON i.request=c.request WHERE c.request=?').get(id) as any;
    return {contexts:row?.actors || '[]',snapshots:row?.snapshots || '[]',initial_context:row?.initial_context || null};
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
      cursor:hasMore?String(page.at(-1)!.sequence):null,
      inbox:Object.fromEntries(this.participants(owner,room).filter(p=>p.owner===owner).map(p=>[p.id,this.mailbox.unread(p.id)])),
      requests:page.reverse().map(r=>({...r,images:this.images(r.id),...this.contextData(r.id),...this.mailbox.link(r.id),read_at:this.mailbox.readAt(r.id),result:this.mailbox.result(r.id)}))};
  }
  private images(id:string) { return (this.db.prepare('SELECT images FROM collaboration_request_images WHERE request=?').get(id) as {images:string} | undefined)?.images || '[]'; }
  request(id: string) { const row=this.db.prepare('SELECT *,references_json AS "references" FROM collaboration_requests WHERE id=?').get(id) as RequestRecord | undefined;return row?{...row,images:this.images(id),...this.contextData(id)}:undefined; }
  submit(principal: Principal,input: any) {
    return this.db.transaction(() => {
      let images:string[];
      try{images=imageReferences(input.images);}catch{throw new CloudError(400,'图片附件无效。');}
      const room=boundedText(input.room,80), id=boundedText(input.id,80), text=boundedText(input.text,64000,!!images.length);
      if(!/^[\w-]{1,80}$/.test(id)) throw new CloudError(400,'消息编号无效。');
      this.editor(principal.owner,room);
      const from=principal.actor ? this.actor(principal.actor) : null;
      if(principal.actor && (!from || from.room!==room || from.owner!==principal.owner)) throw new CloudError(403,'来源 Agent 无效。');
      const current=this.db.prepare('SELECT actor FROM collaboration_current WHERE room=? AND owner=?').get(room,principal.owner) as any;
      const target=this.actor(input.target || (!principal.actor && current?.actor) || '');
      if(!target || target.room!==room) throw new CloudError(400,'请先 @ 选择接收方。');
      if(images.length && (principal.actor || target.owner!==principal.owner || target.agent==='shell'))throw new CloudError(403,'图片只能发送给自己设备上的 Agent。');
      const action:Action=input.action || 'execute';
      if(!['execute','receive'].includes(action)) throw new CloudError(400,'操作无效。');
      const link=this.mailbox.validate(principal.actor,target.id,action,input);
      const references=input.references || [];
      if(!Array.isArray(references) || references.length>16 || references.some(id=>typeof id!=='string' || this.actor(id)?.room!==room)) throw new CloudError(400,'引用无效。');
      const contexts=input.contexts || [];
      this.contextActors(target,contexts);
      if(contexts.length && (target.owner!==principal.owner || action!=='execute'))throw new CloudError(403,'Context 引用仅用于自己实例的执行消息。');
      const existing=this.request(id);
      // Keep the selected starting source with each pending launch request. It
      // survives refresh/retries without changing the caller's immutable input.
      const initial=existing?existing.initial_context:action==='execute' && !target.task?JSON.parse(target.environment).context_source || null:null;
      const sources=this.contextActors(target,[...new Set([...contexts,...(initial?[initial]:[])])]);
      if(action==='execute' && this.workspace(target.id).state!=='approved')throw new CloudError(409,'请先确认工作区写入申请，或选择独立工作区。');
      const origins=new Set([principal.owner]);
      // An agent's provenance is accumulated from all incoming collaboration
      // material. Omitting references must not launder another owner's content.
      for(const source of [...(from?[from]:[]),...sources]) for(const row of this.db.prepare("SELECT origins FROM collaboration_requests WHERE target=? AND state='delivered'").all(source.id) as any[]) {
        for(const owner of JSON.parse(row.origins)) origins.add(owner);
      }
      if(existing) {
        if(JSON.stringify(this.mailbox.link(id) || null)!==JSON.stringify(link))throw new CloudError(409,'消息编号已被其他回复使用。');
        if(existing.sender!==principal.owner || existing.source!==(principal.actor || null) || existing.room!==room || existing.target!==target.id || existing.text!==text || existing.action!==action || existing.references!==JSON.stringify(references) || existing.images!==JSON.stringify(images) || existing.contexts!==JSON.stringify(contexts)) throw new CloudError(409,'消息编号已被其他内容使用。');
        return existing;
      }
      const allowed=this.permissions.allowed(principal,from || null,target,action,[...origins]);
      this.db.prepare('INSERT INTO collaboration_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,room,principal.owner,principal.actor || null,target.id,action,text,JSON.stringify(references),JSON.stringify([...origins]),allowed?'ready':'auth-required',null,Date.now(),null);
      this.mailbox.save(id,link);
      if(contexts.length || initial)this.db.prepare('INSERT INTO collaboration_request_contexts(request,actors) VALUES (?,?)').run(id,JSON.stringify(contexts));
      if(initial)this.db.prepare('INSERT INTO collaboration_request_initial_contexts(request,actor) VALUES (?,?)').run(id,initial);
      if(!target.name && !principal.actor && target.owner===principal.owner && text.trim())this.rename(principal.owner,target.id,text.trim().replace(/\s+/g,' ').slice(0,40));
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
  retry(owner:string,id:string) {
    const request=this.request(id);
    if(!request || request.sender!==owner || request.source)throw new CloudError(404,'只能重试自己发送的消息。');
    this.member(owner,request.room);
    // Unknown is not failed: the node may already have executed it. Reclaiming
    // failed work still rechecks permissions and the node's durable journal.
    if(request.state==='failed')this.db.prepare("UPDATE collaboration_requests SET state='ready',error=NULL WHERE id=? AND state='failed'").run(id);
    return this.request(id)!;
  }
  cancel(owner:string,id:string) {
    const request=this.request(id);
    if(!request || request.sender!==owner || request.source)throw new CloudError(404,'只能撤回自己发送的消息。');
    this.member(owner,request.room);
    // A delivered message is the recipient's evidence and stays. Cancelling is
    // the human decision that closes an otherwise permanent `unknown`: the row
    // is kept as provenance, but nothing will ever be dispatched for it again.
    const changed=this.db.prepare("UPDATE collaboration_requests SET state='canceled',error=NULL WHERE id=? AND state IN ('ready','auth-required','failed','unknown')").run(id);
    if(!changed.changes && this.request(id)?.state!=='canceled')throw new CloudError(409,'消息已开始送达或已送达，不能撤回。');
    return this.request(id)!;
  }
  reconcile(id:string,state:'delivered'|'failed',error?:string) {
    this.db.prepare("UPDATE collaboration_requests SET state=?,error=? WHERE id=? AND state IN ('dispatching','unknown')").run(state,error?.slice(0,500) || null,id);
  }
  claim(id: string) {
    return this.db.transaction(() => {
      const request=this.request(id); if(!request || request.state!=='ready') return null;
      const target=this.actor(request.target)!;
      if(request.action==='execute' && this.workspace(target.id).state!=='approved')return null;
      const from=request.source ? this.actor(request.source) : null;
      if(!request.approved_by && !this.permissions.allowed({owner:request.sender,...(request.source?{actor:request.source}:{})},from || null,target,request.action,JSON.parse(request.origins))) {
        this.db.prepare("UPDATE collaboration_requests SET state='auth-required' WHERE id=?").run(id); return null;
      }
      this.db.prepare("UPDATE collaboration_requests SET state='dispatching' WHERE id=?").run(id);
      return request;
    })();
  }
  finish(id: string,state: 'delivered'|'failed'|'unknown',error?: string) {
    if(state==='delivered' && this.mailbox.terminalConflict(id)){state='failed';error='原请求已经收到最终结果，请使用普通回复补充信息。';}
    this.db.prepare('UPDATE collaboration_requests SET state=?,error=? WHERE id=? AND state=\'dispatching\'').run(state,error?.slice(0,500) || null,id);
  }
}
