import express, { type Express } from 'express';
import { AgentCard, Task, TaskState } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, type TaskStore, type ServerCallContext } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler } from '@a2a-js/sdk/server/express';
import type { Principal } from '../../../packages/collaboration/permissions.js';
import { CollaborationStore } from './collaboration-store.js';

export const COLLABORATION_EXTENSION='https://github.com/philontos/Junction/blob/main/docs/a2a-collaboration.md';
const states:Record<string,TaskState>={ready:TaskState.TASK_STATE_SUBMITTED,dispatching:TaskState.TASK_STATE_WORKING,
  'auth-required':TaskState.TASK_STATE_AUTH_REQUIRED,delivered:TaskState.TASK_STATE_COMPLETED,
  failed:TaskState.TASK_STATE_FAILED,unknown:TaskState.TASK_STATE_INPUT_REQUIRED,rejected:TaskState.TASK_STATE_REJECTED,canceled:TaskState.TASK_STATE_CANCELED};

export function installA2A(app: Express, store: CollaborationStore, origin: string,
  authenticate:(token:string)=>Principal|null,dispatch:(id:string)=>Promise<void>,workspace?:(principal:Principal,source?:string)=>Promise<unknown>,
  snapshot?:(principal:Principal,input:any)=>Promise<unknown>) {
  store.db.exec('CREATE TABLE IF NOT EXISTS collaboration_a2a_tasks (id TEXT PRIMARY KEY,owner TEXT NOT NULL,body TEXT NOT NULL)');
  const scope=(context:ServerCallContext)=>context.user?.isAuthenticated ? context.user.userName : '';
  const project=(task:Task)=>{
    const record=typeof task.metadata?.requestId==='string' && store.request(task.metadata.requestId);
    if(record) {
      // Existing A2A Tasks already completed as delivery receipts stay terminal.
      const delegated=task.metadata?.resultTracking==='explicit';
      const result=delegated?store.mailbox.result(record.id):undefined;
      const state=result?(result.kind==='completed'?TaskState.TASK_STATE_COMPLETED:TaskState.TASK_STATE_FAILED):delegated && record.state==='delivered'?TaskState.TASK_STATE_WORKING:states[record.state] || TaskState.TASK_STATE_UNSPECIFIED;
      task.metadata={...task.metadata,deliveryState:record.state,...(delegated?{workState:result?.kind || (record.state==='delivered'?'awaiting-result':'pending-delivery')}:{})};
      task.status={state,timestamp:new Date(result?.created || record.created).toISOString(),
        message:Task.fromJSON({status:{message:{messageId:record.id+'-status',role:'ROLE_AGENT',taskId:task.id,contextId:task.contextId,
          parts:[{text:result?.text || record.error || (record.state==='auth-required'?'等待接收方所有者批准。':record.state==='delivered'?delegated?'已送达；等待实例明确回报结果。':'资料已送达；尚不代表已阅读或执行。':record.state)}]}}}).status!.message};
      task.artifacts=result?Task.fromJSON({artifacts:[{artifactId:result.id,name:'Agent result',parts:[{text:result.text},{data:{requestId:record.id,source:result.source,outcome:result.kind}}]}]}).artifacts:
        !delegated && record.state==='delivered'?Task.fromJSON({artifacts:[{artifactId:record.id,name:'Delivery receipt',parts:[{data:{requestId:record.id,action:record.action,state:record.state}}]}]}).artifacts:[];
    }
    return task;
  };
  const taskStore:TaskStore={
    async save(task,context) {
      const owner=scope(context); if(!owner) throw new Error('Authentication required');
      // The SDK persists cancellation directly after an event bus has closed.
      // Keep that transition in the delivery domain too, so a later owner
      // approval cannot revive a request canceled while waiting for consent.
      if(task.status?.state===TaskState.TASK_STATE_CANCELED) {
        const previous=store.db.prepare('SELECT body FROM collaboration_a2a_tasks WHERE id=? AND owner=?').get(task.id,owner) as {body:string}|undefined;
        const requestId=previous && Task.fromJSON(JSON.parse(previous.body)).metadata?.requestId;
        if(typeof requestId!=='string' || requestId!==task.metadata?.requestId)throw new Error('Unknown delivery');
        const changed=store.db.prepare("UPDATE collaboration_requests SET state='canceled' WHERE id=? AND state IN ('ready','auth-required')").run(requestId);
        if(!changed.changes && store.request(requestId)?.state!=='canceled')throw new Error('Delivery has already started.');
      }
      // A task ID may never be rebound to another authenticated actor.
      store.db.prepare('INSERT INTO collaboration_a2a_tasks VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE owner=excluded.owner').run(task.id,owner,JSON.stringify(Task.toJSON(task)));
    },
    async load(id,context) {
      const row=store.db.prepare('SELECT body FROM collaboration_a2a_tasks WHERE id=? AND owner=?').get(id,scope(context)) as any;
      return row?project(Task.fromJSON(JSON.parse(row.body))):undefined;
    },
    async list(params,context) {
      const offset=/^\d+$/.test(params.pageToken || '')?Number(params.pageToken):0, size=Math.min(100,Math.max(1,params.pageSize || 50));
      const rows=store.db.prepare('SELECT body FROM collaboration_a2a_tasks WHERE owner=? ORDER BY rowid DESC').all(scope(context)) as {body:string}[];
      const filtered=rows.map(row=>project(Task.fromJSON(JSON.parse(row.body)))).filter(task=>(!params.contextId || task.contextId===params.contextId) && (!params.status || task.status?.state===params.status));
      return {tasks:filtered.slice(offset,offset+size),nextPageToken:filtered.length>offset+size?String(offset+size):'',pageSize:size,totalSize:filtered.length};
    },
  };
  const card=AgentCard.fromJSON({name:'Junction collaboration',description:'Deliver scoped instructions and handoff material to registered device sessions. Delivery completion is separate from model execution completion.',version:'1.0.0',
    supportedInterfaces:[{url:origin+'/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}],
    capabilities:{streaming:false,pushNotifications:false,extensions:[{uri:COLLABORATION_EXTENSION,required:true,description:'Structured recipient, action and immutable request identity; owner approval is out of band.'}]},
    securitySchemes:{agentToken:{httpAuthSecurityScheme:{scheme:'Bearer',description:'Junction actor-scoped credential'}}},securityRequirements:[{schemes:{agentToken:[]}}],
    defaultInputModes:['text/plain'],defaultOutputModes:['application/json','text/plain'],skills:[{id:'handoff',name:'Scoped handoff',description:'Receive material or request execution with explicit approval policy.',tags:['collaboration','handoff']}]});
  const handler=new DefaultRequestHandler(card,taskStore,{
    async execute(context,bus) {
      const principal=JSON.parse(context.context.user!.userName) as Principal;
      const metadata=context.userMessage.metadata?.junction;
      const text=context.userMessage.parts.map(part=>part.content?.$case==='text'?part.content.value:'').join('\n');
      const actor=store.actor(principal.actor!)!;
      // A resumed A2A task is the same immutable delivery, not a new instruction
      // piggybacking on an earlier approval.
      if(context.task?.metadata?.requestId && context.task.metadata.requestId!==context.userMessage.messageId) throw new Error('Start a new delivery for new content.');
      if(context.userMessage.contextId && context.userMessage.contextId!==actor.room) throw new Error('Context does not match the authenticated actor.');
      const request=store.submit(principal,{...metadata,room:actor.room,id:context.userMessage.messageId,text});
      const task=Task.fromJSON({id:context.taskId,contextId:actor.room,status:{state:'TASK_STATE_SUBMITTED'},metadata:{requestId:request.id,...(request.action==='execute'?{resultTracking:'explicit'}:{})}});task.history=[context.userMessage];
      bus.publish(AgentEvent.task(project(task)));
      await dispatch(request.id);
      bus.publish(AgentEvent.task(project(task)));
      bus.finished();
    },
    async cancelTask(id,bus) {
      const row=store.db.prepare('SELECT body FROM collaboration_a2a_tasks WHERE id=?').get(id) as any;
      if(!row) throw new Error('Unknown task');
      const task=Task.fromJSON(JSON.parse(row.body));
      const result=store.db.prepare("UPDATE collaboration_requests SET state='canceled' WHERE id=? AND state IN ('ready','auth-required')").run(task.metadata?.requestId);
      if(!result.changes) throw new Error('Delivery has already started; interrupt the native session separately.');
      bus.publish(AgentEvent.task(project(task)));bus.finished();
    },
  },undefined,undefined,undefined,undefined,undefined,{keepBusAliveStates:[]});
  app.use('/.well-known/agent-card.json',agentCardHandler({agentCardProvider:handler}));
  const tool=(run:(req:express.Request,p:Principal)=>unknown)=>async(req:express.Request,res:express.Response)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1] || '',principal=authenticate(token);
    if(!principal?.actor){res.sendStatus(401);return;}
    try {store.editor(principal.owner,store.actor(principal.actor)!.room);res.json(await run(req,principal));}
    catch(error:any){res.status(error.status || 400).json({error:error.message});}
  };
  app.get('/a2a/mailbox',tool((req,p)=>store.mailbox.page(p.actor!,String(req.query.after || ''),req.query.unread==='true')));
  app.get('/a2a/messages/:id',tool((req,p)=>{
    const record=store.request(req.params.id);
    if(!record || ![record.target,record.source].includes(p.actor!))throw Object.assign(new Error('消息不存在。'),{status:404});
    return {...record,...store.mailbox.link(record.id),result:store.mailbox.result(record.id)};
  }));
  app.post('/a2a/messages/:id/read',tool((req,p)=>{store.mailbox.read(p.actor!,req.params.id);return {ok:true};}));
  if(snapshot)app.post('/a2a/context-snapshots',express.json({limit:'4kb'}),tool((req,p)=>snapshot(p,req.body)));
  for(const name of ['participants','inbox'])app.get('/a2a/'+name,(req,res)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1] || '',principal=authenticate(token);
    if(!principal?.actor){res.sendStatus(401);return;}
    const actor=store.actor(principal.actor)!;
    if(name==='participants') res.json(store.participants(principal.owner,actor.room));
    else res.json(store.db.prepare("SELECT id,source,sender,action,text,origins,created FROM collaboration_requests WHERE target=? AND state='delivered' ORDER BY created DESC LIMIT 100").all(actor.id));
  });
  if(workspace)app.all('/a2a/workspaces',express.json({limit:'2kb'}),async(req,res)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1] || '',principal=authenticate(token);
    if(!principal?.actor){res.sendStatus(401);return;}
    if(!['GET','POST'].includes(req.method)){res.sendStatus(405);return;}
    try{
      if(req.method==='POST' && (typeof req.body?.source!=='string' || req.body.source.length>80))throw new Error('工作区来源无效。');
      res.json(await workspace(principal,req.method==='POST'?req.body.source:undefined));
    }catch(error:any){res.status(error.status || 400).json({error:error.message});}
  });
  app.use('/a2a',express.json({limit:'96kb'}),(req,res,next)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1] || '';
    const principal=authenticate(token);
    if(!principal){res.status(401).json({error:'Invalid agent credential'});return;}
    res.locals.principal=principal;next();
  },jsonRpcHandler({requestHandler:handler,userBuilder:async req=>({isAuthenticated:true,userName:JSON.stringify(req.res!.locals.principal)})}));
  return handler;
}
