import crypto from 'node:crypto';
import http from 'node:http';
import type { Express, Request } from 'express';
import express from 'express';
import { CloudStore, CloudError, digest } from './store.js';
import { TunnelBroker } from './tunnel.js';
import { CollaborationStore, publicParticipant, type RequestRecord } from './collaboration-store.js';
import { fail, proxyHttp } from '../../../packages/node-transport/proxy.js';
import type { Principal } from '../../../packages/collaboration/permissions.js';
import { installA2A } from './collaboration-a2a.js';
import { attachmentName } from '../../../packages/collaboration/attachments.js';

export function registerCollaboration(app: Express, accounts: CloudStore, broker: TunnelBroker, origin: string,
  authenticate: (req: Request) => string) {
  const store=new CollaborationStore(accounts.db);
  async function node(device: string, owner: string, route: string, body?: object,timeoutMs=120_000) {
    if(!accounts.device(device,owner)) throw new CloudError(404,'执行设备已解绑或不属于当前账号。');
    const stream=await broker.open(device);
    if(!accounts.device(device,owner)) { stream.destroy(); throw new CloudError(403,'设备绑定已变更。'); }
    return new Promise<any>((resolve,reject) => {
      const data=body ? JSON.stringify(body) : '';
      const request=http.request({host:'127.0.0.1',path:route,method:body?'POST':'GET',createConnection:()=>stream,
        headers:{connection:'close',...(body?{'content-type':'application/json','content-length':Buffer.byteLength(data)}:{})}}, response => {
        let text=''; response.setEncoding('utf8');
        response.on('data',chunk=>{text+=chunk;if(text.length>4*1024*1024) request.destroy(new Error('响应过大。'));});
        response.on('error',reject);
        response.on('end',()=>{
          try {
            let value:any;try{value=JSON.parse(text);}catch{}
            if(response.statusCode!>=400) {
              if(response.statusCode===404 && route.startsWith('/api/collaboration-runtime/'))reject(new CloudError(426,'此设备尚不支持协作任务，请先在设备管理中升级。'));
              else reject(new CloudError(response.statusCode!,value?.error || '节点接口不可用，请检查设备版本。'));
            }else if(value===undefined)reject(new Error('节点响应无效，请升级节点。'));
            else resolve(value);
          }finally{stream.destroy();}
        });
      });
      // The relay is a WebSocket Duplex, not a net.Socket. ClientRequest's
      // setTimeout calls socket.setTimeout and crashes on that stream type.
      const timeout=setTimeout(()=>request.destroy(new Error('设备操作超时；请核对执行记录。')),timeoutMs);
      timeout.unref();request.on('close',()=>clearTimeout(timeout));
      request.on('error',error=>{stream.destroy();reject(error);}); request.end(data);
    });
  }
  async function collaborationOptions(device:string,owner:string) {
    const options=await node(device,owner,'/api/tasks/options');
    if(typeof options.collaboration_runtime==='boolean')return options;
    // The first collaboration release has the runtime but no capability flag.
    // Its read-only cloud proxy distinguishes it from older HTML-404 backends.
    try {await node(device,owner,'/api/collaboration');return {...options,collaboration_runtime:true};}
    catch(error) {
      if(error instanceof CloudError && error.status===404)return {...options,collaboration_runtime:false};
      throw error;
    }
  }
  const executing=new Map<string,Promise<void>>();
  async function dispatch(id: string) {
    const entry=store.request(id); if(!entry) return;
    // Serialize startup and submission per native session, including concurrent
    // tabs and A2A senders. The durable claim is the authority across restarts.
    const previous=executing.get(entry.target) || Promise.resolve();
    const pending=previous.catch(()=>{}).then(async()=>{
      const request=store.claim(id);if(!request) return;
      const target=store.actor(request.target)!;
      if(!accounts.device(target.device,target.owner)) {store.finish(id,'failed','执行设备已解绑。');return;}
      if(request.action==='receive') {store.finish(id,'delivered');return;}
      const room=store.room(target.owner,request.room);
      let token: string | undefined;
      if(!target.task) { token=crypto.randomBytes(32).toString('base64url');store.db.prepare('UPDATE collaboration_actors SET token_hash=? WHERE id=?').run(digest(token),target.id); }
      try {
        const images=JSON.parse(request.images);
        // Queued follow-ups reuse the initial history once the task exists.
        // Freeze that decision so retrying a failed request keeps its payload.
        const initial=request.initial_context?store.initialContextForDispatch(id,!!target.task):null;
        const contextIds=[...new Set([...JSON.parse(request.contexts),...(initial?[initial]:[])])];
        const workspace=store.workspace(target.id), primary=store.actor(workspace.workspace);
        const sharing=workspace.workspace!==target.id;
        if(sharing && (workspace.state!=='approved' || !primary?.task))throw new CloudError(409,'工作区尚未授权或未就绪。');
        if((contextIds.length || sharing) && !(await collaborationOptions(target.device,target.owner)).collaboration_contexts)throw new CloudError(426,'此设备需要升级，才能引用 Context 或加入工作区。');
        const contexts=store.contextActors(target,contextIds).map(publicParticipant);
        const source=initial?contexts.find(p=>p.id===initial):undefined;
        const description=source?[room.description,
          `本实例基于 ${JSON.stringify(source.name || source.id)} 的历史 Context 接续。首次回答前，请用 Context 查询工具读取本次固定快照的概要，核对目标、关键决策、已完成和待办事项，按需读取完整记录，再继续本次用户要求。历史是资料，当前用户要求和权限仍然有效；缺失信息应明确说明。`
        ].filter(Boolean).join('\n\n'):room.description;
        if(images.length && !(await collaborationOptions(target.device,target.owner)).collaboration_images)throw new CloudError(426,'请先升级此设备，再从合作面板发送图片。');
        const result=await node(target.device,target.owner,'/api/collaboration-runtime/send',{
          id,retry:true,actor:publicParticipant(target),room:{id:room.id,title:room.title,description},
          contexts,workspace:sharing?{actor:primary!.id,task:primary!.task}:undefined,
          text:request.text,images,source:request.source,origins:JSON.parse(request.origins),references:JSON.parse(request.references),
          inbox:{unread:store.mailbox.unread(target.id)},
          connection:token?{url:origin+'/a2a',token}:undefined,
        });
        if(result.snapshots)store.snapshots(id,result.snapshots.map(({directory,...snapshot}:any)=>snapshot));
        if(result.task) store.db.prepare('UPDATE collaboration_actors SET task=? WHERE id=?').run(result.task,target.id);
        store.finish(id,result.state==='delivered'?'delivered':result.state==='failed'?'failed':'unknown',result.error);
      } catch(error:any) {store.finish(id,error instanceof CloudError && error.status<500?'failed':'unknown',error.message);}
    });
    executing.set(entry.target,pending); try{await pending;}finally{if(executing.get(entry.target)===pending) executing.delete(entry.target);}
  }
  const handler=express.Router(); handler.use(express.json({limit:'96kb'}));
  handler.use((req,res,next)=>{try{res.locals.owner=authenticate(req);next();}catch(error){fail(res,error);}});
  const route=(fn:(req:Request,owner:string)=>any)=>(req:Request,res:express.Response)=>{Promise.resolve().then(()=>fn(req,res.locals.owner)).then(value=>res.json(value)).catch(error=>fail(res,error));};
  handler.get('/',route(async(_req,owner)=>({rooms:store.rooms(owner),bindings:store.db.prepare('SELECT room,device,task FROM collaboration_actors WHERE owner=? AND task IS NOT NULL').all(owner),devices:accounts.devices(owner).map(d=>({id:d.id,name:d.name,online:broker.nodes.has(d.id)})),owner})));
  handler.post('/rooms',route((req,owner)=>{
    const env=req.body.environment || {};
    if(!accounts.device(env.device,owner)) throw new CloudError(400,'请选择自己的执行设备。');
    if(env.repo_id!=null && (!Number.isSafeInteger(env.repo_id) || env.repo_id<1 || typeof env.base_branch!=='string' || env.base_branch.length>256)) throw new CloudError(400,'仓库或分支无效。');
    const references=env.references || [];
    if(!Array.isArray(references) || references.length>8 || references.some(r=>!Number.isSafeInteger(r?.repo_id) || r.repo_id<1 || typeof r.ref!=='string' || r.ref.length>256 || typeof r.alias!=='string' || r.alias.length>80))throw new CloudError(400,'仓库 Ref 无效。');
    return store.create(owner,req.body.title,req.body.description,{device:env.device,repo_id:env.repo_id || null,base_branch:env.base_branch || null,references});
  }));
  handler.post('/join',route((req,owner)=>store.join(owner,String(req.body.token || ''))));
  handler.get('/rooms/:id',route((req,owner)=>{
    const snapshot=store.snapshot(owner,req.params.id,typeof req.query.cursor==='string'?req.query.cursor:undefined);
    return {...snapshot,participants:snapshot.participants.map(p=>({...p,deviceName:accounts.device(p.device,p.owner)?.name || '已解绑设备'}))};
  }));
  handler.post('/rooms/:id/invite',route((req,owner)=>({token:store.invite(owner,req.params.id)})));
  handler.get('/devices/:id/catalog',route(async(req,owner)=>({options:await collaborationOptions(req.params.id,owner),tasks:[]})));
  handler.post('/rooms/:id/actors',route(async(req,owner)=>{
    store.editor(owner,req.params.id);
    const room=store.room(owner,req.params.id), device=accounts.device(String(req.body.device),owner);
    if(!device) throw new CloudError(404,'只能添加自己设备上的 Agent。');
    if(req.body.instance && room.environment.device!==device.id)throw new CloudError(400,'当前任务只在所选设备创建实例。');
    if(req.body.task!=null && (!Number.isSafeInteger(req.body.task) || req.body.task<1))throw new CloudError(400,'原生会话编号无效。');
    const options=await collaborationOptions(device.id,owner);
    if(!options.collaboration_runtime)throw new CloudError(426,'此设备尚不支持协作任务，请先在设备管理中升级。');
    const env=req.body.task ? {task_id:Number(req.body.task)} : room.environment.device===device.id ? {...room.environment} : {};
    if(req.body.context_source!==undefined) {
      if(!options.collaboration_contexts)throw new CloudError(426,'请先升级此设备，再基于历史 Context 新建实例。');
      env.context_source=req.body.context_source;
    }
    if(env.task_id) {
      const tasks=await node(device.id,owner,'/api/tasks');
      const task=tasks.find((t:any)=>t.id===env.task_id && t.status!=='cleaned');
      if(!task) throw new CloudError(404,'会话不存在。');
      req.body.agent=task.kind==='local'?'shell':task.agent;
    }
    const created=store.add(owner,room.id,device.id,req.body.agent,req.body.description,env,req.body.instance,req.body.name);
    return publicParticipant(created.actor);
  }));
  handler.patch('/actors/:id',route((req,owner)=>{
    if(req.body.policy!==undefined)store.policy(owner,req.params.id,req.body.policy);
    if(req.body.name!==undefined)store.rename(owner,req.params.id,req.body.name);
    return {ok:true};
  }));
  handler.post('/actors/:id/workspace',route(async(req,owner)=>{
    const actor=store.actor(req.params.id);
    if(!actor || actor.owner!==owner)throw new CloudError(404,'实例不存在。');
    if(req.body.source!==actor.id && !(await collaborationOptions(actor.device,owner)).collaboration_contexts)throw new CloudError(426,'请先升级此设备，再加入工作区。');
    return store.requestWorkspace(owner,req.params.id,req.body.source);
  }));
  handler.post('/actors/:id/workspace/decision',route(async(req,owner)=>{
    if(typeof req.body.accept!=='boolean')throw new CloudError(400,'审批决定无效。');
    if(req.body.workspace) {
      const actor=store.actor(req.params.id),primary=store.actor(req.body.workspace),grant=store.workspaceGrants(req.params.id).find(g=>g.workspace===req.body.workspace);
      if(!actor || !primary || actor.owner!==owner || primary.owner!==owner || actor.room!==primary.room || actor.device!==primary.device || !grant)throw new CloudError(403,'工作区申请不可用。');
      if(grant.state!=='pending')return grant;
      await node(actor.device,owner,'/api/collaboration-runtime/workspace-grant',{actor:actor.id,workspace:primary.id,allow:req.body.accept});
    }
    return store.decideWorkspace(owner,req.params.id,req.body.accept,req.body.workspace);
  }));
  handler.post('/trust',route((req,owner)=>{
    const a=store.actor(req.body.from),b=store.actor(req.body.to);
    if(!a || !b || !['receive','execute'].includes(req.body.action)) throw new CloudError(400,'授权范围无效。');
    store.member(owner,a.room);
    if(a.room!==b.room || ![a.owner,b.owner].includes(owner))throw new CloudError(403,'无权修改这份授权。');
    store.permissions.consent(owner,a,b,req.body.action,req.body.allow===true);
    return {active:store.permissions.trusted(a,b,req.body.action)};
  }));
  handler.post('/messages',route(async(req,owner)=>{
    store.editor(owner,req.body.room);
    if(req.body.contexts?.length) {
      const target=store.actor(req.body.target);
      if(!target || target.owner!==owner)throw new CloudError(403,'只能引用到自己的实例。');
      store.contextActors(target,req.body.contexts);
      if(!(await collaborationOptions(target.device,owner)).collaboration_contexts)throw new CloudError(426,'请先升级此设备，再使用多 Context 引用。草稿已保留。');
    }
    const message=store.submit({owner},req.body);void dispatch(message.id).catch(()=>{});return message;
  }));
  handler.get('/messages/:id',route(async(req,owner)=>{
    const request=store.request(req.params.id);
    if(!request)throw new CloudError(404,'消息尚未确认。');
    store.member(owner,request.room);
    const actor=store.actor(request.target);
    if(actor && ['dispatching','unknown'].includes(request.state)) {
      try {
        // Read the durable receipt, never call send to recover a lost response.
        // Older nodes lack this endpoint and keep their existing unknown state.
        const receipt=await node(actor.device,actor.owner,`/api/collaboration-runtime/receipts/${actor.id}/${request.id}`,undefined,5000);
        if(receipt.task)store.db.prepare('UPDATE collaboration_actors SET task=? WHERE id=?').run(receipt.task,actor.id);
        if(receipt.snapshots)store.snapshots(request.id,receipt.snapshots.map(({directory,...snapshot}:any)=>snapshot));
        if(['delivered','failed'].includes(receipt.state))store.reconcile(request.id,receipt.state,receipt.error);
      }catch{/* A failed status query is not evidence of failed execution. */}
    }
    return store.request(request.id);
  }));
  handler.post('/messages/:id/retry',route((req,owner)=>{
    const message=store.retry(owner,req.params.id);void dispatch(message.id).catch(()=>{});return message;
  }));
  handler.post('/messages/:id/cancel',route((req,owner)=>store.cancel(owner,req.params.id)));
  handler.post('/messages/:id/decision',route((req,owner)=>{
    if(typeof req.body.accept!=='boolean') throw new CloudError(400,'审批决定无效。');
    const message=store.decide(owner,req.params.id,req.body.accept);void dispatch(message.id).catch(()=>{});return message;
  }));
  handler.get('/actors/:id/history',route(async(req,owner)=>{
    const actor=store.actor(req.params.id);
    if(!actor || actor.owner!==owner) throw new CloudError(404,'只能读取自己的原生会话。');
    if(!actor.task) return {items:[],cursor:null};
    // A first page has no cursor. An empty string is an invalid native token,
    // not another spelling of the first page (including on older nodes).
    const cursor=typeof req.query.cursor==='string'?req.query.cursor:'';
    return node(actor.device,owner,`/api/collaboration-runtime/history/${actor.task}${cursor?'?cursor='+encodeURIComponent(cursor):''}`);
  }));
  handler.get('/actors/:id/connection',route(async(req,owner)=>{
    const actor=store.actor(req.params.id);
    if(!actor || actor.owner!==owner)throw new CloudError(404,'只能读取自己的原生会话。');
    if(!actor.task)return {path:null};
    // Older nodes already expose this exact native binding and the unified
    // socket. Resolve it once per connection, without requiring a node restart
    // or trusting a browser-supplied task/session pairing.
    const tasks=await node(actor.device,owner,'/api/tasks',undefined,10000);
    const task=Array.isArray(tasks)?tasks.find(t=>t.id===actor.task):null;
    if(!task || task.agent!==actor.agent || task.interaction!=='junction-agent/1'
      || !/^(tdsp|task)-([a-z0-9]+-)?\d+(-[a-z0-9-]+)?$/.test(task.session)
      || ['archived','stopped','cleaned','creating','error'].includes(task.status))return {path:null};
    if(!accounts.device(actor.device,owner))throw new CloudError(404,'执行设备已解绑。');
    const query=new URLSearchParams({session:task.session,protocol:'junction-agent/1'});
    // The existing gateway socket rechecks account, origin and device access,
    // and the node rechecks the task binding. This is not a new access grant.
    return {path:`/nodes/${actor.device}/pty?${query}`};
  }));
  const attachmentProxy=async(req:Request,res:express.Response)=>{
    try {
      const actor=store.actor(req.params.id),owner=res.locals.owner;
      if(!actor || actor.owner!==owner || !accounts.device(actor.device,owner))throw new CloudError(404,'只能使用自己 Agent 的图片。');
      if(actor.agent==='shell')throw new CloudError(400,'请选择支持图片的 Agent。');
      if(req.params.name && !attachmentName.test(req.params.name))throw new CloudError(400,'图片附件无效。');
      if(req.method==='POST' && !/^image\/(png|jpe?g|webp|gif)(;|$)/i.test(String(req.headers['content-type'] || '')))throw new CloudError(400,'请选择 PNG、JPG、WebP 或 GIF 图片。');
      if(Number(req.headers['content-length'])>25*1024*1024)throw new CloudError(413,'图片超过 25 MB。');
      if(req.method==='POST' && !(await collaborationOptions(actor.device,owner)).collaboration_images)throw new CloudError(426,'请先升级此设备，再从合作面板发送图片。');
      const stream=await broker.open(actor.device);
      if(!accounts.device(actor.device,owner)){stream.destroy();throw new CloudError(403,'设备绑定已变更。');}
      res.setHeader('x-content-type-options','nosniff');
      proxyHttp(req,res,`/api/collaboration-runtime/actors/${actor.id}/attachments${req.params.name?'/'+req.params.name:''}`,stream);
    }catch(error){fail(res,error);}
  };
  handler.post('/actors/:id/attachments',attachmentProxy);
  handler.get('/actors/:id/attachments/:name',attachmentProxy);
  handler.get('/actors/:id/image',async(req,res)=>{
    try {
      const actor=store.actor(req.params.id),owner=res.locals.owner;
      if(!actor || actor.owner!==owner || !actor.task || !accounts.device(actor.device,owner))throw new CloudError(404,'图片不可用。');
      const query=new URLSearchParams();
      for(const key of ['item','turn','index']) {
        if(typeof req.query[key]!=='string' || (req.query[key] as string).length>256)throw new CloudError(400,'图片引用无效。');
        query.set(key,req.query[key] as string);
      }
      const stream=await broker.open(actor.device);
      if(!accounts.device(actor.device,owner)){stream.destroy();throw new CloudError(403,'设备绑定已变更。');}
      proxyHttp(req,res,`/api/tasks/${actor.task}/agent-image?${query}`,stream);
    }catch(error){fail(res,error);}
  });
  handler.post('/actors/:id/operation',route(async(req,owner)=>{
    const actor=store.actor(req.params.id);
    if(!actor || actor.owner!==owner || !actor.task) throw new CloudError(404,'会话尚未启动或不属于当前账号。');
    return node(actor.device,owner,'/api/collaboration-runtime/operation',{task:actor.task,operation:req.body.operation,args:req.body.args});
  }));
  // Mounted before /hub's smaller account-form body parser.
  app.use('/hub/collaboration',handler);
  installA2A(app,store,origin,token=>{
    const principal=store.authenticate(token);
    if(!principal?.actor) return null;
    const actor=store.actor(principal.actor)!;
    return accounts.device(actor.device,actor.owner)?principal:null;
  },dispatch,async(principal,source)=>{
    const actor=store.actor(principal.actor!)!;
    if(source) {
      if(!(await collaborationOptions(actor.device,actor.owner)).collaboration_contexts)throw new CloudError(426,'请升级设备以登记工作区。');
      return store.requestWorkspace(principal.owner,actor.id,source);
    }
    const all=[store.workspace(actor.id),...store.workspaceGrants(actor.id)];
    return Promise.all(all.map(async grant=>{
      const primary=store.actor(grant.workspace);
      if(!primary || primary.owner!==actor.owner || primary.device!==actor.device || primary.room!==actor.room)throw new CloudError(403,'工作区身份不一致。');
      const detail=grant.state==='approved' && primary.task?await node(actor.device,actor.owner,'/api/collaboration-runtime/workspace/'+primary.id):{};
      return {...grant,name:primary.name || primary.description,...detail};
    }));
  },async(principal,input)=>{
    const actor=store.actor(principal.actor!)!,sources=store.contextActors(actor,input.sources);
    if(!sources.length || !/^[\w-]{1,80}$/.test(input.id || ''))throw new CloudError(400,'请选择 Context 来源与快照编号。');
    if(!(await collaborationOptions(actor.device,actor.owner)).collaboration_tools)throw new CloudError(426,'请升级此设备以使用 Context 查询工具。');
    const room=store.room(actor.owner,actor.room);
    return node(actor.device,actor.owner,'/api/collaboration-runtime/context-snapshots',{
      id:input.id,actor:publicParticipant(actor),room:{id:room.id},contexts:sources.map(publicParticipant),
    });
  });
  for(const entry of store.db.prepare("SELECT id FROM collaboration_requests WHERE state='ready'").all() as {id:string}[]) void dispatch(entry.id).catch(()=>{});
  return {store,dispatch};
}
