import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { imageReferences } from '../../../../packages/collaboration/attachments.js';

export interface RuntimeEnv {
  create(input:any,record:(task:number)=>void):Promise<number>;
  prepare(task:number,input:any):Promise<void>;
  submit(task:number,input:any):Promise<void>;
}
export class CollaborationRuntime {
  private queues=new Map<string,Promise<unknown>>();
  constructor(private db:Database.Database,private env:RuntimeEnv) {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_bindings(actor TEXT PRIMARY KEY,task INTEGER);
      CREATE TABLE IF NOT EXISTS collaboration_delivery(id TEXT PRIMARY KEY,signature TEXT NOT NULL,actor TEXT NOT NULL,state TEXT NOT NULL,error TEXT);`);
    db.prepare("UPDATE collaboration_delivery SET state='unknown',error='节点重启，未自动重发。' WHERE state='pending'").run();
  }
  async send(input:any) {
    if(!/^[\w-]{1,80}$/.test(input.id || '') || !/^[\w-]{1,80}$/.test(input.actor?.id || '') || typeof input.text!=='string' || input.text.length>64000) throw new Error('协作消息无效。');
    const images=imageReferences(input.images);
    // Keep existing text-only delivery signatures compatible across upgrades.
    const parts=[input.actor.id,input.room,input.text,input.source,input.references];
    if(images.length)parts.push(images);
    const signature=crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const old=this.db.prepare('SELECT * FROM collaboration_delivery WHERE id=?').get(input.id) as any;
    if(old) {
      if(old.signature!==signature) throw new Error('消息编号已被不同内容使用。');
      return this.result(input.id,input.actor.id);
    }
    this.db.prepare("INSERT INTO collaboration_delivery VALUES (?,?,?,'pending',NULL)").run(input.id,signature,input.actor.id);
    const previous=this.queues.get(input.actor.id) || Promise.resolve();
    const pending=previous.catch(()=>{}).then(async()=>{
      const binding=this.db.prepare('SELECT task FROM collaboration_bindings WHERE actor=?').get(input.actor.id) as any;
      let task=binding?.task;
      try {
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
            if(images.length)await this.env.submit(task,{...input,connection:undefined});
          }
        } else {await this.env.prepare(task,input);await this.env.submit(task,input);}
        this.db.prepare("UPDATE collaboration_delivery SET state='delivered' WHERE id=?").run(input.id);
      } catch(error:any) {
        // Even a transport error can follow a successfully accepted native send.
        this.db.prepare("UPDATE collaboration_delivery SET state='unknown',error=? WHERE id=?").run(String(error.message).slice(0,500),input.id);
      }
    });
    this.queues.set(input.actor.id,pending);try{await pending;}finally{if(this.queues.get(input.actor.id)===pending)this.queues.delete(input.actor.id);}
    return this.result(input.id,input.actor.id);
  }
  private result(id:string,actor:string) {
    const entry=this.db.prepare('SELECT state,error FROM collaboration_delivery WHERE id=?').get(id) as any;
    const binding=this.db.prepare('SELECT task FROM collaboration_bindings WHERE actor=?').get(actor) as any;
    return {...entry,task:binding?.task || null};
  }
}
