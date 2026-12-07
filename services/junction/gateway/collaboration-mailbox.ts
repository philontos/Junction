import type Database from 'better-sqlite3';
import {CloudError} from './store.js';

export class CollaborationMailbox {
  constructor(private db:Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_message_links(request TEXT PRIMARY KEY,reply_to TEXT NOT NULL,kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_inbox_reads(request TEXT PRIMARY KEY,actor TEXT NOT NULL,read_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_inbox_deliveries(sequence INTEGER PRIMARY KEY AUTOINCREMENT,request TEXT NOT NULL UNIQUE);
      CREATE TRIGGER IF NOT EXISTS collaboration_inbox_delivered AFTER UPDATE OF state ON collaboration_requests
        WHEN NEW.state='delivered' AND OLD.state!='delivered' BEGIN
        INSERT OR IGNORE INTO collaboration_inbox_deliveries(request) VALUES (NEW.id); END;
      INSERT INTO collaboration_inbox_deliveries(request) SELECT r.id FROM collaboration_requests r
        WHERE r.state='delivered' AND NOT EXISTS(SELECT 1 FROM collaboration_inbox_deliveries d WHERE d.request=r.id) ORDER BY r.rowid;
      CREATE INDEX IF NOT EXISTS collaboration_message_reply ON collaboration_message_links(reply_to);`);
  }
  link(id:string) {return this.db.prepare('SELECT reply_to,kind AS reply_kind FROM collaboration_message_links WHERE request=?').get(id) as {reply_to:string;reply_kind:string}|undefined;}
  validate(actor:string|undefined,target:string,action:string,input:any) {
    if(input.reply_to===undefined && input.reply_kind===undefined)return null;
    const parent=this.db.prepare('SELECT source,target,action,state FROM collaboration_requests WHERE id=?').get(typeof input.reply_to==='string'?input.reply_to:'') as any;
    if(!actor || !parent?.source || parent.target!==actor || parent.source!==target || action!=='receive'
      || !['dispatching','delivered','unknown'].includes(parent.state) || !['message','progress','completed','failed'].includes(input.reply_kind || 'message')
      || (['completed','failed'].includes(input.reply_kind) && parent.action!=='execute'))throw new CloudError(403,'只能向原请求的发送实例回复，完成状态仅适用于执行请求。');
    return {reply_to:input.reply_to,reply_kind:input.reply_kind || 'message'};
  }
  save(id:string,link:{reply_to:string;reply_kind:string}|null) {if(link)this.db.prepare('INSERT INTO collaboration_message_links VALUES (?,?,?)').run(id,link.reply_to,link.reply_kind);}
  terminalConflict(id:string) {
    const link=this.link(id),result=link && ['completed','failed'].includes(link.reply_kind) && this.result(link.reply_to);
    return !!result && result.id!==id;
  }
  readAt(id:string) {return (this.db.prepare('SELECT read_at FROM collaboration_inbox_reads WHERE request=?').get(id) as {read_at:number}|undefined)?.read_at;}
  result(id:string) {
    return this.db.prepare("SELECT r.id,r.text,r.source,r.created,l.kind FROM collaboration_message_links l JOIN collaboration_requests r ON r.id=l.request WHERE l.reply_to=? AND l.kind IN ('completed','failed') AND r.state='delivered' ORDER BY r.rowid LIMIT 1").get(id) as {id:string;text:string;source:string;created:number;kind:'completed'|'failed'}|undefined;
  }
  page(actor:string,after='',unread=false) {
    if(after && (!/^\d{1,16}$/.test(after) || !Number.isSafeInteger(Number(after))))throw new CloudError(400,'收件游标无效。');
    const rows=this.db.prepare(`SELECT d.sequence,r.id,r.source,r.sender,r.action,r.text,r.created,l.reply_to,l.kind AS reply_kind,a.read_at
      FROM collaboration_inbox_deliveries d JOIN collaboration_requests r ON r.id=d.request
      LEFT JOIN collaboration_message_links l ON l.request=r.id LEFT JOIN collaboration_inbox_reads a ON a.request=r.id
      WHERE r.target=? AND r.state='delivered' AND d.sequence>? ${unread?"AND r.action='receive' AND a.request IS NULL":''} ORDER BY d.sequence LIMIT 21`).all(actor,Number(after || 0)) as any[];
    const more=rows.length>20; if(more)rows.pop();
    return {items:rows.map(r=>({...r,text:undefined,preview:r.text.slice(0,600),text_length:r.text.length})),next_cursor:more?String(rows.at(-1).sequence):null,
      cursor:rows.length?String(rows.at(-1).sequence):after || '0',unread:this.unread(actor)};
  }
  unread(actor:string) {return (this.db.prepare("SELECT COUNT(*) AS n FROM collaboration_requests r LEFT JOIN collaboration_inbox_reads a ON a.request=r.id WHERE r.target=? AND r.action='receive' AND r.state='delivered' AND a.request IS NULL").get(actor) as any).n as number;}
  read(actor:string,id:string) {
    const record=this.db.prepare("SELECT target FROM collaboration_requests WHERE id=? AND state='delivered'").get(id) as any;
    if(record?.target!==actor)throw new CloudError(404,'收件不存在。');
    this.db.prepare('INSERT OR IGNORE INTO collaboration_inbox_reads VALUES (?,?,?)').run(id,actor,Date.now());
  }
}
