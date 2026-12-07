import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { imageReferences } from '../../../../packages/collaboration/attachments.js';

export interface RuntimeEnv {
  contexts?(input:any):Promise<{prompt:string;snapshots:any[]}>;
  create(input:any,record:(task:number)=>void):Promise<number>;
  prepare(task:number,input:any):Promise<void>;
  submit(task:number,input:any):Promise<void>;
}
export class CollaborationRuntime {
  private queues=new Map<string,Promise<unknown>>();
  constructor(private db:Database.Database,private env:RuntimeEnv) {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_bindings(actor TEXT PRIMARY KEY,task INTEGER);
      CREATE TABLE IF NOT EXISTS collaboration_delivery(id TEXT PRIMARY KEY,signature TEXT NOT NULL,actor TEXT NOT NULL,state TEXT NOT NULL,error TEXT);
      CREATE TABLE IF NOT EXISTS collaboration_delivery_contexts(id TEXT PRIMARY KEY,snapshots TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_workspace_members(task INTEGER PRIMARY KEY,primary_task INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_write_grants(task INTEGER NOT NULL,primary_task INTEGER NOT NULL,PRIMARY KEY(task,primary_task));`);
    db.prepare("UPDATE collaboration_delivery SET state='unknown',error='节点重启，未自动重发。' WHERE state='pending'").run();
  }
  async send(input:any) {
    if(!/^[\w-]{1,80}$/.test(input.id || '') || !/^[\w-]{1,80}$/.test(input.actor?.id || '') || typeof input.text!=='string' || input.text.length>64000) throw new Error('协作消息无效。');
    const images=imageReferences(input.images);
    // Keep existing text-only delivery signatures compatible across upgrades.
    const parts=[input.actor.id,input.room,input.text,input.source,input.references];
    if(images.length)parts.push(images);
    if(input.contexts?.length)parts.push({contexts:input.contexts.map((s:any)=>({id:s.id,task:s.task}))});
    if(input.workspace)parts.push({workspace:input.workspace});
    const signature=crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const old=this.db.prepare('SELECT * FROM collaboration_delivery WHERE id=?').get(input.id) as any;
    if(old) {
      if(old.signature!==signature) throw new Error('消息编号已被不同内容使用。');
      // Only a proven pre-execution failure may be explicitly retried. Pending,
      // delivered and unknown operations retain their durable at-most-once claim.
      if(old.state!=='failed' || input.retry!==true)return this.result(input.id,input.actor.id);
      this.db.prepare("UPDATE collaboration_delivery SET state='pending',error=NULL WHERE id=?").run(input.id);
    } else {
      this.db.prepare("INSERT INTO collaboration_delivery VALUES (?,?,?,'pending',NULL)").run(input.id,signature,input.actor.id);
    }
    const previous=this.queues.get(input.actor.id) || Promise.resolve();
    const pending=previous.catch(()=>{}).then(async()=>{
      const binding=this.db.prepare('SELECT task FROM collaboration_bindings WHERE actor=?').get(input.actor.id) as any;
      let task=binding?.task;
      let started=false;
      try {
        if(input.contexts?.length) {
          if(!this.env.contexts)throw new Error('请升级节点以使用多 Context 引用。');
          const bundle=await this.env.contexts(input);
          input={...input,contextPrompt:bundle.prompt};
          this.db.prepare('INSERT INTO collaboration_delivery_contexts VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshots=excluded.snapshots').run(input.id,JSON.stringify(bundle.snapshots));
        }
        started=true;
        if(!task) {
          const record=(id:number)=>{
            task=id;
            this.db.prepare('INSERT INTO collaboration_bindings VALUES (?,?) ON CONFLICT(actor) DO UPDATE SET task=excluded.task').run(input.actor.id,id);
          };
          if(input.actor.environment?.task_id) {record(input.actor.environment.task_id);await this.env.prepare(task,input);await this.env.submit(task,input);}
          else {
            // Image messages start an empty session, then submit text and images
            // together through the same native path used by later messages.
            task=await this.env.create(images.length?{...input,deferSubmit:true}:input,record);
            // create already installed the workspace instructions. Do not echo
            // that private setup into an otherwise image-only user message.
            if(images.length)await this.env.submit(task,{...input,connection:undefined,contextPrompt:undefined});
          }
        } else {await this.env.prepare(task,input);await this.env.submit(task,input);}
        this.db.prepare("UPDATE collaboration_delivery SET state='delivered' WHERE id=?").run(input.id);
      } catch(error:any) {
        // Even a transport error can follow a successfully accepted native send.
        this.db.prepare("UPDATE collaboration_delivery SET state=?,error=? WHERE id=?").run(started?'unknown':'failed',String(error.message).slice(0,500),input.id);
      }
    });
    this.queues.set(input.actor.id,pending);try{await pending;}finally{if(this.queues.get(input.actor.id)===pending)this.queues.delete(input.actor.id);}
    return this.result(input.id,input.actor.id);
  }
  receipt(id:string,actor:string) {
    const entry=this.db.prepare('SELECT actor FROM collaboration_delivery WHERE id=?').get(id) as {actor:string}|undefined;
    return entry?.actor===actor?this.result(id,actor):null;
  }
  private result(id:string,actor:string) {
    const entry=this.db.prepare('SELECT state,error FROM collaboration_delivery WHERE id=?').get(id) as any;
    const binding=this.db.prepare('SELECT task FROM collaboration_bindings WHERE actor=?').get(actor) as any;
    const captured=this.db.prepare('SELECT snapshots FROM collaboration_delivery_contexts WHERE id=?').get(id) as any;
    return {...entry,task:binding?.task || null,...(captured?{snapshots:JSON.parse(captured.snapshots)}:{})};
  }
}
