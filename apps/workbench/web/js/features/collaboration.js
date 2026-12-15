import { $, api, nodePath } from '../core/dom.js';
import { toast } from '../core/feedback.js';
import { element, button, renderAgentRow, hasAgentContent, interactionForm, createMessageDelivery } from './agent-content.js';
import { createTranscriptView } from './transcript-view.js';
import {openRuntimeReference} from './runtime-references.js';
import { showStatusPanel } from './agent-status.js';
import { createAgentActivity } from './agent-activity.js';
import { createAgentMenu } from './agent-menu.js';
import { openTaskSurface } from './terminal.js';
import { state } from '../core/state.js';
import {createCollaborationOutbox} from '../core/collaboration-outbox.js';
import {createCollaborationStream} from '../core/collaboration-stream.js';
import {joinTask,inviteToTask} from './collaboration-invitations.js';
import { registerTaskSurface, refreshTaskSurface, setTaskSurfaceScope } from './task-view.js';

// Shared spaces belong to the cloud. A workspace can be showing a node whose
// backend predates collaboration; never route cloud operations through it.
const cloudOrigin=document.querySelector('meta[name="switchyard-cloud-origin"]')?.content;
const url=cloudOrigin!==undefined && new URL(cloudOrigin,location.href).origin===location.origin?'/hub/collaboration':'/api/collaboration';
const call=(route,body,method='POST',options={})=>api(url+route,{...(body===undefined?{}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)}),...options});
// Release polling guards even when a browser connection never finishes. A
// timeout only retries reads; accepted input must never be sent again here.
const read=route=>call(route,undefined,'GET',{signal:AbortSignal.timeout(15000)});
const sessions=new Map();
let directory={rooms:[],devices:[]}, active=null, mount,picker,commandMenu,contextDraft,timer,onDirectory=()=>{},onSelection=()=>{};
export const collaborationAvailable=()=>!!document.querySelector('meta[name="switchyard-cloud-origin"]');
const labels={codex:'Codex',claude:'Claude Code',kimi:'Kimi',pi:'Pi',shell:'Shell'};
const deviceIdentity=p=>p?`${p.deviceName || directory.devices.find(d=>d.id===p.device)?.name || p.device.slice(0,8)} · ${labels[p.agent] || p.agent}`:'Agent';
const identity=p=>p?`${p.name || p.description || '未命名实例'} · ${labels[p.agent] || p.agent}`:'Agent';
const actorFor=(s,id=s.target)=>s.data?.participants.find(p=>p.id===id);
const streamFor=(s,id=s.viewing)=>s.streams.get(id)?.stream;
const liveState=(s,id=s.viewing)=>streamFor(s,id)?.started?streamFor(s,id).channel.state:null;
function nativeRows(s,id=s.viewing) {
  const live=liveState(s,id),fallback=s.native.get(id) || new Map();
  if(!live)return [...fallback.values()];
  if(live.loaded)return live.rows;
  return [...new Map([...fallback,...live.rows.map(row=>[row.id,row])]).values()];
}
const readOnly=s=>(s.data?.room || directory.rooms.find(room=>room.id===s.id))?.access==='view';
const stateLabel=state=>({'auth-required':'等待审批',ready:'等待送达',dispatching:'正在送达',delivered:'已送达',rejected:'已拒绝',unknown:'等待送达确认',failed:'发送失败',canceled:'已取消'}[state] || state);
function error(message) { if(active){active.error=message;refreshTaskSurface();}else toast(message,'error'); }

function dialog(title) {
  const overlay=element('div','modal-bg co-dialog'),box=element('section','modal');overlay.append(box);
  const heading=element('div','co-dialog-head');heading.append(element('h2','',title),button('关闭',()=>overlay.remove()));box.append(heading);
  overlay.addEventListener('click',e=>{if(e.target===overlay)overlay.remove();});
  overlay.addEventListener('keydown',e=>{if(e.key==='Escape')overlay.remove();});
  overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');overlay.setAttribute('aria-label',title);
  document.body.append(overlay);return {box,close:()=>overlay.remove()};
}
async function refreshDirectory() {
  const next=await read('');
  if(JSON.stringify(next)!==JSON.stringify(directory)){directory=next;onDirectory();}
}
const escape=value=>String(value || '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const currentDevice=()=>$('cloud-device-switcher')?.dataset.deviceId;
const taskCard=r=>`<button class="card task co-task" data-space="${escape(r.id)}" data-pane="space:${escape(r.id)}"><strong>${escape(r.title)}</strong><span class="muted">${escape(r.access==='view'?I18N.t('task.viewOnly'):r.environment.base_branch || r.description || '选择 Agent 开始工作')}</span></button>`;
export function collaborationCards(repoId=null) {
  return directory.rooms.filter(r=>r.owner===directory.owner && r.environment.device===currentDevice() && (repoId===null?(!r.environment.repo_id || !state.repos.some(repo=>repo.id===r.environment.repo_id)):r.environment.repo_id===repoId)).map(taskCard).join('');
}
export function joinedCollaborationTasks() {
  const rooms=directory.rooms.filter(r=>r.owner!==directory.owner);
  return rooms.length?`<div class="grp open co-joined-tasks" data-list-key="joined"><div class="grp-head static"><span class="grp-name">${I18N.t('task.joined')}</span></div>${rooms.map(taskCard).join('')}</div>`:'';
}
export function collaborationTaskMenu() {
  return collaborationAvailable()?`<details class="mh-task-menu"><summary aria-label="${I18N.t('task.actions')}" title="${I18N.t('task.actions')}">⋯</summary><div class="mh-menu"><button type="button" class="mh-join-task" data-collaboration-join>${I18N.t('task.joinByCode')}</button></div></details>`:'';
}
export function collaborationBoundTask(id) {return (directory.bindings || []).some(b=>b.device===currentDevice() && b.task===id && directory.rooms.some(room=>room.id===b.room));}
async function join() {
  joinTask({call,dialog,onJoined:async room=>{await refreshDirectory();openSpace(room.id);}});
}
export async function createSpace(title,description,environment,agent=null) {
  const device=$('cloud-device-switcher')?.dataset.deviceId;
  if(!device) throw new Error('尚未读取执行设备，请稍后重试。');
  const room=await call('/rooms',{title,description,environment:{...environment,device}});
  // The form's checkbox promises one agent along with the space, so the choice
  // made in the picker has to travel here. A failure still leaves the space
  // usable — its own "＋ 新建 Agent 实例" is right there.
  let failed=null;
  if(agent) try { await call('/rooms/'+room.id+'/actors',{device,agent,description:'',instance:crypto.randomUUID()}); }
  catch(error) { failed=error.message; }
  await refreshDirectory();openSpace(room.id);if(failed)toast(failed,'error');return room;
}
function openSpace(id) {
  const room=directory.rooms.find(r=>r.id===id),pane='space:'+id;
  state.selectedTaskId=pane;onSelection();
  openTaskSurface(pane,room?.title || '任务空间');
}
function create(id) {
  const root=element('section','co-space'),header=element('div','co-header'),notice=element('div','co-notice'),forms=element('div','ag-forms'),viewport=element('div','read-session ag-scroll');
  const panel=element('div','ag-panel');panel.hidden=true;
  const s={id,root,header,notice,forms,viewport,panel,data:null,target:null,viewing:undefined,references:[],contexts:[],rows:new Map(),records:new Map(),native:new Map(),cursors:new Map(),loading:new Set(),commands:new Map(),formNodes:new Map(),error:''};
  s.activity=createAgentActivity();s.historyConnected=true;s.streams=new Map();s.frame=null;
  s.deliveryNodes=new Set();
  s.historyErrors=new Map();s.loadingOlder=new Set();s.olderRequested=new Set();
  s.outbox=createCollaborationOutbox({
    post:request=>call('/messages',request,'POST',{signal:AbortSignal.timeout(15000)}),
    lookup:id=>call('/messages/'+id,undefined,'GET',{signal:AbortSignal.timeout(10000)}),
    retry:id=>call('/messages/'+id+'/retry',{},'POST',{signal:AbortSignal.timeout(15000)}),
    cancel:id=>call('/messages/'+id+'/cancel',{},'POST',{signal:AbortSignal.timeout(15000)}),
    change:()=>paint(s),
  });
  const scroll=element('div','ag-scroll-wrap'),jump=button('↓',()=>s.view.latest(),'ag-jump');jump.title='回到最新';jump.hidden=true;
  scroll.append(viewport,jump);root.append(header,notice,scroll,panel,forms);root.hidden=true;mount.append(root);
  s.view=createTranscriptView(viewport,row=>{
    if(row===s.activity.row)return s.activity.node;
    if(row.shared) return sharedRow(s,row);
    if(row.delivery) return deliveryRow(s,row.delivery);
    const actor=actorFor(s,s.viewing),node=renderAgentRow({id:actor?.task,target:{agent:identity(actor)},
      imageUrl:query=>nodePath(`${url}/actors/${actor.id}/image?${query}`),
      channel:{commands:s.commands,request:(op,args)=>readOperation(s,op,args,actor.id)},appendDraft:text=>{$('ti-field').value+=text;$('ti-field').dispatchEvent(new Event('input'));}},row);
    if(row.kind==='assistant')node.querySelector('.rd-role').textContent=identity(actor);
    node.dataset.agent=actor?.agent;return node;
  },following=>{jump.hidden=following;},()=>{
    if(!s.viewing){if(!s.sharedCursor)return false;void refresh(s,true);return true;}
    const live=liveState(s);
    if(live?!live.connected || !live.loaded || !live.cursor:!s.cursors.get(s.viewing))return false;
    void loadHistory(s,true);return true;
  });
  return s;
}
function confirmCancel(s,entry) {
  const d=dialog('撤回这条消息');
  d.box.append(element('p','hint',entry.state==='unknown'
    ? '这条消息的送达状态尚未确认，对方 Agent 可能已经收到并执行。撤回只会把云端记录标记为「已取消」，不会撤销对方已经发生的工作。'
    : '撤回后这条消息从对话中移除，记录里保留为「已取消」。'));
  d.box.append(button('确认撤回',async()=>{d.close();await s.outbox.cancel(entry);}));
}
function deliveryRow(s,entry) {
  const request=entry.request,actor=actorFor(s,request.target),images=request.images || [];
  const node=renderAgentRow({target:{agent:identity(actor)},channel:{commands:new Map()},
    imageUrl:query=>nodePath(`${url}/actors/${request.target}/attachments/${images[Number(query.get('index'))]}`)},
    {id:entry.row.id,kind:'user',text:request.text,images:images.map(()=>({}))});
  node.dataset.agent=actor?.agent || '';node.dataset.messageId=entry.id;
  const delivery=createMessageDelivery(()=>void s.outbox.check(entry,true));
  delivery.node.classList.add('co-delivery');delivery.action.classList.add('co-delivery-action');
  const remove=button('删除',()=>confirmCancel(s,entry),'ag-message-retry co-delivery-action');
  remove.setAttribute('aria-label','撤回这条消息');
  delivery.node.append(remove);
  const update=()=>{
    delivery.update({state:entry.state,error:entry.error,busy:entry.busy || entry.checking,retrying:entry.checkingFeedback || entry.state==='retrying',
      canRetry:['failed','unknown'].includes(entry.state) || ['ready','dispatching'].includes(entry.state) && Date.now()-entry.at>30000});
    remove.hidden=!['ready','auth-required','failed','unknown'].includes(entry.state);
    remove.disabled=entry.busy || entry.checking;
  };
  node.append(delivery.node);s.deliveryNodes.add({node,update});update();return node;
}
function viewActor(s,id) {
  if(s.viewing===id)return;
  streamFor(s)?.stop();
  s.activity.pause();s.historyConnected=true;s.panel.hidden=true;
  s.viewing=id;s.runtime=null;s.snapshot=null;s.error='';s.forms.replaceChildren();s.formNodes.clear();
  s.view.update([],true);s.view.latest();
}
function schedulePaint(s) {
  if(active!==s || document.hidden || s.frame!==null)return;
  s.frame=requestAnimationFrame(()=>{s.frame=null;paint(s);});
}
function ensureStream(s) {
  const actor=actorFor(s,s.viewing);
  if(active!==s || readOnly(s) || url!=='/hub/collaboration' || !actor?.task
    || actor.owner!==directory.owner || !['codex','claude'].includes(actor.agent))return;
  let entry=s.streams.get(actor.id);
  if(entry && entry.task!==actor.task){entry.stream.stop();s.streams.delete(actor.id);entry=null;}
  if(!entry){
    const stream=createCollaborationStream({resolve:()=>read('/actors/'+actor.id+'/connection'),change:kind=>{
      if(kind==='ready' && s.viewing===actor.id)s.error='';
      if(s.viewing===actor.id)schedulePaint(s);
    }});
    entry={task:actor.task,stream};s.streams.set(actor.id,entry);
  }
  entry.stream.start();return entry.stream;
}
function paintInteractions(s,interactions,viewing=s.viewing) {
  const live=new Set(interactions.map(i=>i.id));
  for(const [id,form]of s.formNodes)if(!live.has(id)){form.node.remove();s.formNodes.delete(id);}
  for(const interaction of interactions)if(!s.formNodes.has(interaction.id)) {
    const form=interactionForm({channel:{commands:s.commands,command:(op,args)=>{const id=crypto.randomUUID();const entry={id,args,state:'pending',actor:viewing};s.commands.set(id,entry);void readOperation(s,op,{...args,commandId:id},viewing).then(r=>Object.assign(entry,r)).catch(e=>Object.assign(entry,{state:'unknown',error:e.message}));return id;}}},interaction);
    s.formNodes.set(interaction.id,form);s.forms.append(form.node);
  }
  for(const form of s.formNodes.values())form.update();
}
function sharedRow(s,row) {
  const r=row.request,target=actorFor(s,r.target),source=r.source?actorFor(s,r.source):null;
  const node=element('article','rd-row ag-row co-message');node.dataset.agent=source?.agent || 'user';
  node.append(element('div','rd-role',`${source?identity(source):r.sender===directory.owner?'你':'协作成员'} → ${target?identity(target):r.target}`));
  const attached=JSON.parse(r.images || '[]'), images=target?.owner===directory.owner?attached:[];
  const content=renderAgentRow({target:{agent:''},showRole:false,channel:{commands:new Map()},imageUrl:query=>nodePath(`${url}/actors/${r.target}/attachments/${images[Number(query.get('index'))]}`)},{id:r.id,kind:'assistant',text:r.text,images:images.map(()=>({}))});node.append(content);
  if(attached.length && !images.length)node.append(element('span','rd-delivery',`${attached.length} 张图片 · 仅所有者可见`));
  const footer=element('div','co-message-footer');footer.append(element('span','rd-delivery',`${r.action==='receive'?'接收资料':'请求执行'} · ${stateLabel(r.state)}`));
  if(r.reply_to)footer.append(element('span','rd-delivery',`${({message:'回复',progress:'进度',completed:'完成回报',failed:'失败回报'})[r.reply_kind] || '回复'} · ${r.reply_to.slice(0,8)}`));
  if(r.source && r.action==='execute' && r.state==='delivered')footer.append(element('span','rd-delivery',r.result?r.result.kind==='completed'?'Agent 已回报完成':'Agent 已回报失败':'等待 Agent 回报结果'));
  if(r.action==='receive' && r.state==='delivered')footer.append(element('span','rd-delivery',r.read_at?'Agent 已查收':'待 Agent 查收'));
  const snapshots=JSON.parse(r.snapshots || '[]');
  if(snapshots.length)footer.append(button(`引用 ${snapshots.length} 个 Context`,()=>{const d=dialog('Context 来源');for(const source of snapshots)d.box.append(element('p','co-principles',`${source.name || source.actor} · #${source.task}\nContext ${source.context_id}\n版本 ${source.revision_id}`));}));
  if(r.error) footer.append(element('span','rd-delivery',r.error));
  const outgoing=s.outbox.entries.get(r.id);
  if(!readOnly(s) && outgoing && ['failed','unknown'].includes(r.state))footer.append(button('重试',()=>void s.outbox.check(outgoing,true),'ag-message-retry'));
  if(!readOnly(s) && outgoing && ['ready','auth-required','failed','unknown'].includes(r.state))footer.append(button('删除',()=>confirmCancel(s,outgoing),'ag-message-retry'));
  if(!readOnly(s) && r.state==='auth-required' && target?.owner===directory.owner) {
    for(const [label,accept] of [['允许这一次',true],['拒绝',false]])footer.append(button(label,async()=>{try{await call('/messages/'+r.id+'/decision',{accept});await refresh(s);}catch(e){error(e.message);}}));
  }
  if(!readOnly(s) && r.action==='receive' && r.state==='delivered' && target?.owner===directory.owner) footer.append(button('交给此 Agent 继续',async()=>{
    await call('/messages',{id:crypto.randomUUID(),room:s.id,target:target.id,action:'execute',text:`请基于已接收的协作资料继续。来源记录 ${r.id}；来源用户 ${r.sender}。\n\n${r.text}`});await refresh(s);
  }));
  node.append(footer);return node;
}
function paintHeader(s) {
  if(readOnly(s)) {
    const key='readonly:'+!!s.data;
    if(s.headerKey!==key) {s.headerKey=key;const info=button('任务信息',()=>manage(s),'co-manage');info.disabled=!s.data;s.header.replaceChildren(element('span','co-readonly-label','只读 · 共享协作记录'),info);}
    s.notice.textContent=s.error || (!s.data?'正在加载任务空间…':'可查看任务信息与共享记录。Agent 的原生对话仅对所有者开放。');s.notice.hidden=false;return;
  }
  const receiver=actorFor(s), approvals=s.data?.requests.filter(r=>r.state==='auth-required' && actorFor(s,r.target)?.owner===directory.owner).length || 0;
  const unread=s.data?.inbox?.[receiver?.id] || 0;
  const workspaceApprovals=(s.data?.participants || []).filter(p=>p.owner===directory.owner).reduce((n,p)=>n+(p.workspace?.state==='pending'?1:0)+(p.workspaceGrants || []).filter(g=>g.state==='pending').length,0);
  const headerKey=JSON.stringify([!!s.data,receiver,s.viewing,approvals,workspaceApprovals,s.contexts,unread]);
  if(s.headerKey!==headerKey) {
    s.headerKey=headerKey;
    const info=button(receiver?'@ '+identity(receiver):'@ 选择 Agent',()=>chooseRecipient(s),'co-recipient');
    info.dataset.agent=receiver?.agent || '';info.title=receiver?deviceIdentity(receiver)+' · '+receiver.id:'选择设备与 Agent';
    const records=button((s.viewing?'记录':'对话')+(approvals?` · ${approvals} 待审批`:'')+(unread?` · ${unread} 待查收`:''),()=>{
      viewActor(s,s.viewing?null:receiver?.owner===directory.owner?receiver.id:null);paint(s);void loadHistory(s);
    },'co-records');
    s.header.replaceChildren(info,button(s.contexts.length?`引用 · ${s.contexts.length}`:'引用',()=>chooseContexts(s),'co-contexts'),records,button(workspaceApprovals?`管理 · ${workspaceApprovals}`:'管理',()=>manage(s),'co-manage'));
    for(const control of s.header.querySelectorAll('button'))control.disabled=!s.data;
  }
  const actor=actorFor(s,s.viewing);
  const hasOutgoing=[...s.outbox.entries.values()].some(e=>e.request.target===s.viewing);
  s.notice.textContent=s.error || liveState(s)?.error || (!s.data?'正在加载任务空间…':!s.data.participants.length?'任务空间已就绪。输入 @ 选择设备上的 Agent 后开始；不带 @ 会继续当前会话。':s.viewing?actor?.task || hasOutgoing?'':'发送第一条消息后开始工作。':'指令、交接与授权记录；返回对话可继续与当前 Agent 工作。');
  s.notice.hidden=!s.notice.textContent;
}

function paint(s) {
  if(active!==s)return;
  if(readOnly(s)){streamFor(s)?.stop();s.panel.hidden=true;commandMenu.hide();picker.hidden=true;}
  const live=liveState(s);
  if(live){
    s.runtime=live.runtime;s.historyConnected=live.connected;
    s.snapshot={interactions:[...streamFor(s).channel.interactions.values()]};
    paintInteractions(s,s.snapshot.interactions);
  }
  s.root.setAttribute('aria-busy',String(!s.data && !s.error));
  document.body.classList.toggle('collaboration-readonly',readOnly(s));
  paintHeader(s);
  paintContextDraft(s);
  const historyKey=s.viewing || null;
  s.view.history(live?{loaded:live.loaded || s.cursors.has(s.viewing),hasMore:!!live.cursor,
    loading:live.olderRequested || live.loadingOlder && !live.backgroundLoading,error:live.historyError}:{loaded:s.viewing?s.cursors.has(s.viewing):s.sharedCursor!==undefined,
    hasMore:!!(s.viewing?s.cursors.get(s.viewing):s.sharedCursor),
    loading:s.loadingOlder.has(historyKey) || s.olderRequested.has(historyKey),error:s.historyErrors.get(historyKey)});
  const native=nativeRows(s);
  const rows=s.viewing?s.outbox.rows(s.viewing,native.filter(hasAgentContent)):(s.data?.requests || []).map(r=>{
    const old=s.rows.get(r.id),version=JSON.stringify([r.state,r.error,r.snapshots,r.reply_to,r.reply_kind,r.result,r.read_at]);if(old?.version===version)return old;
    const row={id:r.id,shared:true,request:r,version};s.rows.set(r.id,row);return row;
  });
  if(!s.viewing)for(const entry of s.outbox.entries.values())if(!s.records.has(entry.id))rows.push(entry.row);
  const activityVisible=s.activity.update({scope:s.viewing,runtime:s.viewing && !readOnly(s)?s.runtime:null,
    connected:s.historyConnected,rows:native,waitingForInput:!!s.snapshot?.interactions?.length});
  if(activityVisible)rows.push(s.activity.row);
  s.view.update(rows);for(const item of s.deliveryNodes)if(item.node.isConnected)item.update();else s.deliveryNodes.delete(item);refreshTaskSurface();
}
async function refresh(s,older=false) {
  if(s.refreshing){if(older && !s.loadingOlder.has(null)){s.olderRequested.add(null);paint(s);}return;}
  s.refreshing=true;
  if(older){s.loadingOlder.add(null);s.historyErrors.delete(null);paint(s);}
  try {
    const page=await read('/rooms/'+s.id+(older?'?cursor='+encodeURIComponent(s.sharedCursor):''));
    if(older && page.cursor && page.cursor===s.sharedCursor)throw new Error('历史记录分页未推进，请重试。');
    for(const record of page.requests)s.records.set(record.id,record);
    if(older || s.sharedCursor===undefined)s.sharedCursor=page.cursor;
    s.data={...page,requests:[...s.records.values()].sort((a,b)=>a.sequence-b.sequence)};
    s.outbox.ingest(page.requests,directory.owner);
    if(!s.target)s.target=s.data.current;
    if(readOnly(s))viewActor(s,null);
    else if(s.viewing===undefined)viewActor(s,actorFor(s)?.owner===directory.owner?s.target:null);
    setTaskSurfaceScope('space:'+s.id,s.target || '');
    paint(s);
  }catch(e){if(older)s.historyErrors.set(null,e.message);else s.error=e.message;}
  finally{s.refreshing=false;s.loadingOlder.delete(null);paint(s);if(s.olderRequested.delete(null) && !s.viewing && s.sharedCursor)void refresh(s,true);}
}
async function readOperation(s,operation,args={},actor=s.target) {
  const p=actorFor(s,actor);if(!p)throw new Error('请先选择 Agent。');
  return call('/actors/'+p.id+'/operation',{operation,args},'POST',
    ['status','receipts'].includes(operation)?{signal:AbortSignal.timeout(8000)}:{});
}
async function command(s,operation,args={},actor=s.target) {
  const id=crypto.randomUUID(),entry={id,state:'pending',args,actor};s.commands.set(id,entry);
  entry.operation=operation;paint(s);
  try{Object.assign(entry,await readOperation(s,operation,{...args,commandId:id},actor));}
  catch(e){entry.state='failed';entry.error=e.message;if(operation!=='model')s.error=e.message;}
  paint(s);return id;
}
async function pollReceipts(s) {
  const actors=new Set([...s.commands.values()].filter(c=>c.state==='pending').map(c=>c.actor));
  for(const actor of actors) {
    const ids=[...s.commands.values()].filter(c=>c.actor===actor && c.state==='pending').slice(0,32).map(c=>c.id);
    try{for(const receipt of await readOperation(s,'receipts',{ids},actor))if(receipt.state!=='unknown')Object.assign(s.commands.get(receipt.id),receipt);}catch{ /* Query again; never replay the command. */ }
  }
}
async function loadHistory(s,older=false) {
  const actor=actorFor(s,s.viewing);if(!actor || actor.owner!==directory.owner)return;
  const stream=ensureStream(s);
  if(stream?.started){
    if(older && stream.channel.state.connected)void stream.channel.history(true);
    return;
  }
  if(s.loading.has(s.viewing)){if(older && !s.loadingOlder.has(s.viewing)){s.olderRequested.add(s.viewing);paint(s);}return;}
  const viewing=s.viewing;s.loading.add(viewing);
  if(older){s.loadingOlder.add(viewing);s.historyErrors.delete(viewing);paint(s);}
  try {
    const page=await read('/actors/'+actor.id+'/history'+(older?'?cursor='+encodeURIComponent(s.cursors.get(viewing)):''));
    if(liveState(s,viewing)?.loaded)return; // A delayed poll must not replace newer streamed content/state.
    if(page.terminal?typeof page.text!=='string':!Array.isArray(page.items))throw new Error('对话记录响应不完整。');
    if(older && page.cursor && page.cursor===s.cursors.get(viewing))throw new Error('历史记录分页未推进，请重试。');
    let rows=s.native.get(viewing);if(!rows){rows=new Map();s.native.set(viewing,rows);}
    const items=page.terminal?[{id:'terminal',kind:'tool',title:'终端输出',text:page.text,open:true}]:page.items;
    if(older){const previous=rows;rows=new Map();for(const item of items)rows.set(item.id,item);for(const [id,row]of previous)rows.set(id,row);s.native.set(viewing,rows);}
    else for(const item of items || []) {
      const old=rows.get(item.id),fingerprint=JSON.stringify([item,actor.name]);
      if(old?._fingerprint===fingerprint)continue;
      rows.set(item.id,{...item,title:item.kind==='assistant'?identity(actor):item.title,open:old?.open || item.open,_fingerprint:fingerprint,version:(old?.version || 0)+1});
    }
    if(older || !s.cursors.has(viewing))s.cursors.set(viewing,page.cursor);
    if(s.viewing===viewing && !streamFor(s,viewing)?.started) {
      s.runtime=page.snapshot?.state;s.snapshot=page.snapshot;s.error='';s.historyConnected=true;
      paintInteractions(s,page.snapshot?.interactions || [],viewing);
      paint(s);
    }
  }catch(e){if(streamFor(s,viewing)?.started)return;if(older){s.historyErrors.set(viewing,e.message);return;}if(s.viewing===viewing){
    // A history response can fail while the native Agent is healthy. Do not
    // keep presenting an old active state as evidence of a stuck task.
    let status;
    if(!older && actor.task)try{status=await readOperation(s,'status',{},viewing);}catch{}
    if(s.viewing!==viewing || streamFor(s,viewing)?.started)return;
    if(status?.status)s.runtime=status;
    s.historyConnected=!!status?.status;
    const starting=[...s.outbox.entries.values()].some(entry=>entry.request.target===viewing && ['sending','ready','dispatching'].includes(entry.state));
    if(!starting || s.native.get(viewing)?.size)s.error=status?.status?`对话记录暂时未能加载；${status.status==='idle'?'Agent 当前空闲':status.status==='active'?'Agent 仍在执行':'已读取 Agent 当前状态'}。正在重试。`:
      `${e.name==='TimeoutError'?'对话记录读取超时。':e.message} 暂时无法确认 Agent 当前状态，正在重试。`;
    paint(s);
  }}finally{s.loading.delete(viewing);s.loadingOlder.delete(viewing);paint(s);
    if(s.olderRequested.delete(viewing) && s.viewing===viewing && s.cursors.get(viewing))void loadHistory(s,true);}
}
function draftMention() {
  const field=$('ti-field'),end=field.selectionStart,before=field.value.slice(0,end),match=/@([^\s@]*)$/.exec(before);
  if(!match || (match.index>0 && /[A-Za-z0-9._%+@-]/.test(before[match.index-1])))return null;
  const start=match.index;
  return {start,end,query:match[1],mode:before.slice(0,start).trim()?'context':'recipient'};
}
function contextUnavailable(s,p,checkLimit=true) {
  const target=actorFor(s);
  if(!target)return '请先从顶部选择接收方';
  if(p.id===target.id)return '当前会话，无需引用';
  if(target.owner!==directory.owner || p.owner!==directory.owner)return '仅支持引用自己实例的 Context';
  if(p.device!==target.device)return '仅支持同一设备的 Context';
  if(!p.task)return '尚未开始对话';
  if(p.agent==='shell')return 'Shell 暂无可引用的 Context';
  if(checkLimit && new Set([...s.contexts,p.id,...(startingContext(s)?[startingContext(s)]:[])]).size>8)return '一次最多引用 8 个 Context（含起始 Context）';
  return '';
}
const startingContext=s=>{const target=actorFor(s);return !target?.task?target?.environment?.context_source:null;};
function paintContextDraft(s) {
  const initial=startingContext(s),source=initial?actorFor(s,initial):null;
  contextDraft.hidden=readOnly(s) || (!s.contexts.length && !initial);
  const key=JSON.stringify([s.id,initial,source?.name,s.contexts.map(id=>[id,identity(actorFor(s,id))])]);
  if(contextDraft.dataset.key===key)return;
  contextDraft.dataset.key=key;contextDraft.replaceChildren();
  if(initial)contextDraft.append(element('span','co-context-label co-starting-context',`起始 Context：${source?identity(source):initial} · 首次发送时固定历史`));
  if(s.contexts.length)contextDraft.append(element('span','co-context-label','引用 Context'));
  for(const id of s.contexts) {
    const actor=actorFor(s,id),label=identity(actor),chip=button('',()=>{s.contexts=s.contexts.filter(value=>value!==id);s.references=s.references.filter(value=>value!==id);paint(s);},'co-context-chip');
    chip.dataset.agent=actor?.agent || '';chip.title=label;chip.setAttribute('aria-label','移除引用：'+label);
    const remove=element('span','','×');remove.setAttribute('aria-hidden','true');chip.append(element('span','co-context-name',label),remove);contextDraft.append(chip);
  }
}
function choose(s,p,mention=null) {
  const field=$('ti-field'),reference=mention?.mode==='context';
  if(reference) {
    const reason=contextUnavailable(s,p);if(reason){toast(reason,'error');return;}
    if(!s.contexts.includes(p.id))s.contexts.push(p.id);
    if(!s.references.includes(p.id))s.references.push(p.id);
  } else {
    if(s.target!==p.id){s.contexts=[];s.references=[];s.panel.hidden=true;}
    s.target=p.id;setTaskSurfaceScope('space:'+s.id,p.id);viewActor(s,p.owner===directory.owner?p.id:null);
  }
  if(mention)field.setRangeText(reference?`@${identity(p)} `:'',mention.start,mention.end,'end');
  picker.hidden=true;field.dispatchEvent(new Event('input'));field.focus({preventScroll:true});paint(s);
  if(!reference)void loadHistory(s);
}
function chooseRecipient(s,mention=null) {
  if(readOnly(s))return;
  commandMenu.hide();
  const reference=mention?.mode==='context',query=mention?.query || '';
  picker.replaceChildren();picker.hidden=false;
  picker.append(element('div','co-picker-title',reference?`引用 Context · ${s.target?'继续发给 '+identity(actorFor(s)):'请先从顶部选择接收方'}`:'选择接收方'));
  for(const p of s.data?.participants || [])if((identity(p)+' '+deviceIdentity(p)+' '+p.description).toLowerCase().includes(query.toLowerCase())) {
    const option=button('',()=>choose(s,p,mention),'co-choice'),reason=reference?contextUnavailable(s,p):'';option.dataset.agent=p.agent;option.disabled=!!reason;
    option.append(element('strong','',identity(p)),element('span','muted',`${deviceIdentity(p)} · ${p.task?'#'+p.task:'尚未开始'}${p.description?' · '+p.description:''}`));
    if(reference)option.append(element('span','muted',reason || (s.contexts.includes(p.id)?'已引用 · 发送时读取最新内容':'发送时读取最新内容')));picker.append(option);
  }
  if(!reference)picker.append(button('＋ 新建 Agent 实例',()=>addActor(s,mention),'co-choice'));
  else if(picker.childElementCount===1)picker.append(element('p','hint','没有匹配的实例。'));
}
function chooseCommand(query) {
  const s=active;
  picker.hidden=true;
  const options=[['/status','剩余额度与会话状态'],['/model','选择下一轮模型'],['/stop','停止当前接收方'],['/help','指令说明']]
    .filter(([command])=>command.startsWith(query)).map(([label,description])=>({label,description}));
  commandMenu.show('会话指令 · 开头 @ 选择接收方，正文 @ 引用 Context',options,option=>{
      const field=$('ti-field');
      if(/^\/\w*$/.test(field.value)){field.value='';field.dispatchEvent(new Event('input'));}
      void runSlashCommand(s,option.label).catch(e=>{s.error=e.message;paint(s);});
    },'commands','没有匹配的指令');
}
async function addActor(s,mention) {
  picker.hidden=true;const d=dialog('新建 Agent 实例'),name=element('input'),catalog=element('div'),description=element('input'),note=element('p','hint');
  name.placeholder='实例名称（可选，默认取首条消息）';name.maxLength=80;name.setAttribute('aria-label','实例名称');
  description.placeholder='负责什么（可选）';description.maxLength=200;
  const device=s.data.room.environment.device,instance=crypto.randomUUID();
  const source=element('select'),sourceLabel=element('label','co-start-context'),sourceNote=element('p','hint','首次发送时保存来源的完整历史快照，供新 Agent 按需读取。支持跨工具，使用独立工作区。');
  source.setAttribute('aria-label','起始 Context');source.disabled=true;
  const blank=element('option','','不继承历史 · 新建空白对话');blank.value='';source.append(blank);
  for(const p of s.data.participants.filter(p=>p.owner===directory.owner && p.device===device && p.task && p.agent!=='shell')) {
    const option=element('option','',`${identity(p)} · #${p.task}`);option.value=p.id;source.append(option);
  }
  sourceLabel.append(element('span','','起始 Context（可选）'),source);
  d.box.append(element('p','hint',directory.devices.find(d=>d.id===device)?.name || device),name,description,sourceLabel,sourceNote,note,catalog);
  const syncTools=()=>{for(const b of catalog.querySelectorAll('button[data-tool]'))b.disabled=!!source.value && b.dataset.tool==='shell';};
  source.onchange=syncTools;
  async function load(){catalog.replaceChildren(element('p','hint','正在读取设备…'));try {
    const data=await call('/devices/'+device+'/catalog');catalog.replaceChildren();
    if(data.options.collaboration_runtime===false){note.textContent='请先在设备管理中升级此设备。';catalog.append(button('重新检查',load));return;}
    source.disabled=!data.options.collaboration_contexts;
    if(source.disabled)sourceNote.textContent='此设备升级后可选择历史 Context；当前仍可新建空白对话。';
    else if(source.options.length===1)sourceNote.textContent='同一任务空间中的其他 Agent 开始对话后，可在这里选择其历史。';
    for(const item of [...new Map((data.options.agents || []).map(a=>[a.id,a])).values()]) {
      const choice=button(item.name,async()=>{
        for(const b of catalog.querySelectorAll('button'))b.disabled=true;source.disabled=true;
        try{const p=await call('/rooms/'+s.id+'/actors',{device,agent:item.id,description:description.value,name:name.value,instance,...(source.value?{context_source:source.value}:{})});d.close();await refresh(s);choose(s,p,mention);}catch(e){note.textContent=e.message;source.disabled=!data.options.collaboration_contexts;for(const b of catalog.querySelectorAll('button'))b.disabled=false;syncTools();}
      },'co-choice');choice.dataset.tool=item.id;catalog.append(choice);
    }
    syncTools();
    note.textContent='选择工具新建独立会话。历史实例在 @ 列表中继续；首条消息发送后才启动。';
  }catch(e){catalog.replaceChildren(button('重试',load));note.textContent=e.message;}}
  void load();
}
function renameInstance(s,p) {
  const d=dialog('重命名实例'),input=element('input'),note=element('p','hint');input.value=p.name || '';input.maxLength=80;input.setAttribute('aria-label','实例名称');
  d.box.append(input,note,button('保存',async()=>{try{await call('/actors/'+p.id,{name:input.value.trim()},'PATCH');d.close();await refresh(s);}catch(e){note.textContent=e.message;}}));
  input.addEventListener('keydown',e=>{if(e.key==='Enter')[...d.box.querySelectorAll('button')].find(b=>b.textContent==='保存').click();});input.focus();input.select();
}
function chooseContexts(s) {
  const target=actorFor(s);if(!target){chooseRecipient(s);return;}
  const d=dialog('引用 Context'),selected=new Set(s.contexts),note=element('p','hint','引用此任务内的多个实例。发送时固定各自版本；未选中的历史不会注入。');
  d.box.append(note);
  const candidates=s.data.participants.filter(p=>!contextUnavailable(s,p,false));
  for(const p of candidates){const row=element('label','co-context-choice'),check=element('input');check.type='checkbox';check.checked=selected.has(p.id);check.value=p.id;
    check.onchange=()=>{if(check.checked && new Set([...selected,p.id,...(startingContext(s)?[startingContext(s)]:[])]).size>8){check.checked=false;note.textContent='一次最多引用 8 个 Context（含起始 Context）。';return;}check.checked?selected.add(p.id):selected.delete(p.id);};
    const copy=element('span');copy.append(element('strong','',identity(p)),element('small','muted',`${deviceIdentity(p)} · #${p.task}`));row.append(check,copy);d.box.append(row);
  }
  if(!candidates.length)d.box.append(element('p','hint','其他实例开始对话后，会出现在这里，无需先发布。'));
  const actions=element('div','co-dialog-actions');d.box.append(actions);
  actions.append(button('应用',()=>{s.contexts=[...selected];s.references=s.references.filter(id=>selected.has(id));d.close();paint(s);}));
  if(target.owner===directory.owner && target.task && target.device===currentDevice())actions.append(button('添加仓库 Ref',async()=>{
    try{const tasks=await api('/api/tasks'),task=tasks.find(t=>t.id===target.task);if(!task)throw new Error('任务尚未就绪。');d.close();openRuntimeReference({id:task.id,repoId:task.repo_id,title:target.name || task.title,agent:target.agent,references:task.references});}catch(e){note.textContent=e.message;}
  }));
}
function workspaceDialog(s,p) {
  const d=dialog('工作区写入登记'),note=element('p','hint',p.task?'申请额外写入已有工作区，确认后生效。当前会话和目录保持不变。':'默认使用自己的工作区。加入已有工作区需确认，并发修改会影响同一份文件。'),choices=element('div');d.box.append(note,choices);
  for(const source of [p,...s.data.participants.filter(a=>a.id!==p.id && a.owner===p.owner && a.device===p.device && a.task && a.agent!=='shell' && (!a.workspace || a.workspace.workspace===a.id))]) {
    choices.append(button(source.id===p.id?'使用独立工作区':`申请加入：${identity(source)}`,async()=>{try{await call('/actors/'+p.id+'/workspace',{source:source.id});d.close();await refresh(s);manage(s);}catch(e){note.textContent=e.message;}},'co-choice'));
  }
}
function manage(s) {
  const d=dialog(readOnly(s)?'任务信息':'实例与授权');
  const description=element('p','co-principles',s.data.room.description || '未设置任务原则');d.box.append(description);
  for(const p of s.data.participants) {
    const row=element('div','co-policy');row.append(element('strong','',identity(p)),element('span','muted',deviceIdentity(p)+(p.description?' · '+p.description:'')));
    if(p.environment?.context_source)row.append(element('span','hint',`起始 Context：${identity(actorFor(s,p.environment.context_source))}`));
    if(!readOnly(s) && p.owner===directory.owner) {
      row.append(button('重命名',()=>{d.close();renameInstance(s,p);}));
      const workspace=p.workspace || {workspace:p.id,state:'approved'},primary=actorFor(s,workspace.workspace);
      row.append(element('span','hint',workspace.workspace===p.id?'独立工作区':`工作区：${identity(primary)} · ${{pending:'等待确认',approved:'已登记',rejected:'已拒绝'}[workspace.state]}`));
      row.append(button('工作区',()=>{d.close();workspaceDialog(s,p);}));
      for(const grant of p.workspaceGrants || []) {
        row.append(element('span','hint',`额外写入：${identity(actorFor(s,grant.workspace))} · ${{pending:'等待确认',approved:'已登记',rejected:'已拒绝'}[grant.state]}`));
        if(grant.state==='pending')for(const [label,accept] of [['允许写入',true],['拒绝写入',false]])row.append(button(label,async()=>{try{await call('/actors/'+p.id+'/workspace/decision',{accept,workspace:grant.workspace});d.close();await refresh(s);manage(s);}catch(e){error(e.message);}}));
      }
      if(workspace.state==='pending')for(const [label,accept] of [['允许共同写入',true],['拒绝加入',false]])row.append(button(label,async()=>{try{await call('/actors/'+p.id+'/workspace/decision',{accept});d.close();await refresh(s);manage(s);}catch(e){error(e.message);}}));
      const select=element('select');for(const [value,label]of [['continuous','同账号自动接收'],['once','其他 Agent 每次需确认']]){const opt=element('option','',label);opt.value=value;select.append(opt);}select.value=p.policy;
      select.onchange=async()=>{try{await call('/actors/'+p.id,{policy:select.value},'PATCH');await refresh(s);}catch(e){error(e.message);}};row.append(select);
      if(p.task) {
        const link=element('a','','打开原会话');link.href=(document.querySelector('meta[name="switchyard-cloud-origin"]')?.content || '')+'/workspace/'+encodeURIComponent(p.device)+'/?task='+p.task;
        link.target='_blank';link.rel='noopener';row.append(link);
      }
    }d.box.append(row);
  }
  const own=s.data.participants.filter(p=>!readOnly(s) && p.owner===directory.owner),other=s.data.participants.filter(p=>p.owner!==directory.owner);
  for(const a of own)for(const b of other)for(const action of ['receive','execute']) {
    const row=element('div','co-policy'),note=element('span','hint',`${identity(a)} ↔ ${identity(b)} · ${action==='receive'?'接收资料':'执行指令'}`);
    row.append(note,...[['同意持续互信',true],['撤销我的同意',false]].map(([label,allow])=>button(label,async()=>{
      const result=await call('/trust',{from:a.id,to:b.id,action,allow});note.textContent=result.active?'双方已同意，此范围持续有效。':allow?'已记录你的同意；仍需对方同意，且双方均为持续授权。':'已撤销；之后的消息需要逐次确认。';
    })));d.box.append(row);
  }
  if(s.data.room.owner===directory.owner) {
    const invitation=element('div','co-invitation');invitation.append(element('p','hint','邀请其他账号查看此任务'),button('生成邀请码',()=>{d.close();inviteToTask({call,dialog,room:s.data.room});}));d.box.append(invitation);
  }
}
async function showModels(s) {
  const actor=s.target,p=actorFor(s,actor);
  if(!p?.task)throw new Error('请先选择一个已启动的 Agent 会话。');
  const mode='models:'+crypto.randomUUID();
  const isOpen=()=>active===s && s.target===actor && commandMenu.mode===mode;
  const show=(title,options,choose,empty='')=>commandMenu.show(title,options,choose,mode,empty);
  $('ti-field').focus({preventScroll:true});
  async function apply(model,effort,retry) {
    show('正在设置…',[],()=>{});
    const id=await command(s,'model',{model:model.id,effort},actor),deadline=Date.now()+30000;
    function settled() {
      if(!isOpen())return;
      const receipt=s.commands.get(id);
      if(receipt?.state==='pending' && Date.now()<deadline){setTimeout(settled,500);return;}
      if(receipt?.state==='delivered') {
        toast(`下一轮使用：${model.name || model.id}${effort?' · '+effort:''}`);commandMenu.hide();return;
      }
      retry(receipt?.error || '设置结果暂未确认，可通过 /status 查看下一轮模型。');
    }
    settled();
  }
  async function load() {
    show('正在读取模型…',[],()=>{});
    try {
      const page=await read('/actors/'+actor+'/history');if(!isOpen())return;
      const snapshot=page.snapshot,models=snapshot?.models || [];
      if(!models.length)throw new Error(snapshot?.modelsError || (snapshot?.modelsLoading?'正在获取模型列表，请稍后重新读取。':'此会话暂未提供可选模型。'));
      const currentModel=snapshot.state?.model,selected=snapshot.selection;
      const guidance=`${currentModel?'当前：'+currentModel+(snapshot.state.effort?' · '+snapshot.state.effort:'')+'。':''}${selected?'下一轮：'+selected.model+(selected.effort?' · '+selected.effort:'')+'。':''}选择将在下一轮开始时生效。`;
      function list(error='') {
        show(error || guidance,models.map(model=>({...model,label:model.name || model.id,
          description:model.id===selected?.model?'下一轮使用':model.id===currentModel?'当前模型':''})),model=>{
          function efforts(error='') {
            show(error || `${model.name || model.id} · 推理强度，下一轮生效`,[
              ...model.efforts.map(effort=>({label:effort,value:effort,description:effort===model.defaultEffort?'默认':''})),
              {label:'返回模型列表',back:true},
            ],option=>option.back?list():void apply(model,option.value,efforts));
          }
          if(model.efforts?.length>1)efforts();else void apply(model,model.defaultEffort || null,list);
        });
      }
      list();
    }catch(e){if(isOpen())show('模型列表暂时不可用',[{label:'重新读取',description:e.message}],load);}
  }
  void load();
}
async function runSlashCommand(s,text) {
  if(readOnly(s))throw new Error('此任务为只读，暂不支持参与执行。');
  picker.hidden=true;commandMenu.hide();s.panel.hidden=true;
  if(text==='/help'){chooseCommand('');return true;}
  if(text==='/stop'){await command(s,'interrupt');return true;}
  if(text==='/status'){
    const actor=s.target,p=actorFor(s,actor);
    if(!p?.task)throw new Error('请先选择一个已启动的 Agent 会话。');
    showStatusPanel(s.panel,()=>readOperation(s,'status',{quota:true},actor),'会话状态 · '+identity(p));return true;
  }
  if(text==='/model'){await showModels(s);return true;}
  throw new Error('此指令尚未在协作空间接入，输入 /help 查看可用指令。');
}
async function submit(s,text,attachments=[]) {
  if(readOnly(s))throw new Error('此任务为只读，暂不支持参与执行。');
  picker.hidden=true;commandMenu.hide();
  if(text.startsWith('/') && !attachments.length)return runSlashCommand(s,text.trim());
  if(!s.target){chooseRecipient(s);throw new Error('先 @ 选择一个 Agent。');}
  if(attachments.some(image=>!image || image.actor!==s.target))throw new Error('图片接收方已变更，请等待重新上传完成。');
  text=text.trim();if(text.length>64000)throw new Error('消息过长，请拆分后发送。');
  const images=attachments.map(image=>image.name);
  s.error='';viewActor(s,actorFor(s)?.owner===directory.owner?s.target:null);
  const request={id:crypto.randomUUID(),room:s.id,target:s.target,text,images,action:'execute',references:[...new Set(s.references)],contexts:s.contexts.slice()};
  s.outbox.enqueue(request,nativeRows(s,s.target),!actorFor(s)?.task || liveState(s,s.target)?.loaded || s.cursors.has(s.target));
  s.references=[];s.contexts=[];paint(s);s.view.latest();return true;
}
async function uploadImage(id,file,signal) {
  const s=sessions.get(id.slice(6)),actor=actorFor(s);
  if(readOnly(s))throw new Error('此任务为只读。');
  if(!actor)throw new Error('先 @ 选择接收图片的 Agent。');
  const response=await fetch(nodePath(`${url}/actors/${actor.id}/attachments`),{method:'POST',signal,headers:{'content-type':file.type},body:file});
  const data=await response.json().catch(()=>({}));
  if(!response.ok || !data.attachment)throw new Error(data.error || '图片上传失败，请重试。');
  return {attachment:{actor:actor.id,name:data.attachment}};
}
export function initCollaboration(options={}) {
  if(!collaborationAvailable())return;
  onDirectory=options.onDirectory || onDirectory;
  onSelection=options.onSelection || onSelection;
  $('m-list').addEventListener('click',event=>{
    const joinButton=event.target.closest('[data-collaboration-join]');
    if(joinButton){joinButton.closest('details').open=false;void join();return;}
    const card=event.target.closest('[data-space]');if(card)openSpace(card.dataset.space);
  });
  document.addEventListener('click',event=>{for(const menu of document.querySelectorAll('.mh-task-menu[open]'))if(!menu.contains(event.target))menu.open=false;});
  document.addEventListener('keydown',event=>{if(event.key==='Escape')for(const menu of document.querySelectorAll('.mh-task-menu[open]')){menu.open=false;menu.querySelector('summary').focus();}});
  mount=element('div','co-mount');$('term').before(mount);picker=element('div','co-picker');picker.hidden=true;$('term-input').append(picker);
  commandMenu=createAgentMenu($('term-input'),$('ti-field'));
  contextDraft=element('div','co-context-draft');contextDraft.hidden=true;$('ti-images').before(contextDraft);
  registerTaskSurface({
    owns:id=>typeof id==='string' && id.startsWith('space:'),
    show(id){const key=id.slice(6);if(!sessions.has(key))sessions.set(key,create(key));const s=active=sessions.get(key);s.root.hidden=false;document.body.classList.add('collaboration-open');s.view.show();paint(s);void refresh(s).then(()=>loadHistory(s));},
    hide(){if(active){streamFor(active)?.stop();active.root.hidden=true;active.panel.hidden=true;active.activity.pause();active=null;}picker.hidden=true;commandMenu.hide();contextDraft.hidden=true;document.body.classList.remove('collaboration-open','collaboration-readonly');},
    state:()=>({connected:!!active?.data,running:active?.historyConnected && active?.target===active?.viewing && active?.runtime?.status==='active',stopping:[...(active?.commands.values() || [])].some(c=>c.actor===active?.target && c.operation==='interrupt' && c.state==='pending'),error:active?.error}),
    upload:uploadImage,submit:(text,images)=>submit(active,text,images),stop:()=>command(active,'interrupt'),
    draft(text){commandMenu.hide();const before=text.slice(0,$('ti-field').selectionStart),mention=draftMention();if(mention)chooseRecipient(active,mention);else if(/^\/\w*$/.test(before))chooseCommand(before);else picker.hidden=true;},
    key(event){
      if(commandMenu.key(event))return true;
      if(picker.hidden){
        if(event.key==='Escape' && !active.panel.hidden){active.panel.hidden=true;event.preventDefault();return true;}
        return false;
      }
      if(event.key==='Escape'){picker.hidden=true;event.preventDefault();return true;}
      const options=[...picker.querySelectorAll('button:not(:disabled)')];
      const select=['Enter','Tab'].includes(event.key) && !event.shiftKey;
      if(['ArrowDown','ArrowUp'].includes(event.key) || select) {
        event.preventDefault();if(!options.length)return true;
        const selected=options.findIndex(b=>b.classList.contains('selected'));
        if(select)options[Math.max(0,selected)].click();
        else {const next=(selected+(event.key==='ArrowDown'?1:-1)+options.length)%options.length;options.forEach((b,i)=>b.classList.toggle('selected',i===next));options[next].scrollIntoView({block:'nearest'});}
        return true;
      }return false;
    },
  });
  document.addEventListener('pointerdown',e=>{
    if(!picker.contains(e.target) && e.target!==$('ti-field'))picker.hidden=true;
    if(commandMenu.visible && !commandMenu.contains(e.target) && e.target!==$('ti-field'))commandMenu.hide();
  });
  void refreshDirectory().catch(()=>{});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden && active){ensureStream(active)?.resume();schedulePaint(active);}});
  window.addEventListener('pagehide',()=>{for(const s of sessions.values())for(const {stream} of s.streams.values())stream.stop();});
  window.addEventListener('pageshow',()=>{if(active){ensureStream(active)?.resume();schedulePaint(active);}});
  timer=setInterval(()=>{if(document.hidden)return;if(active){const s=active;void refresh(s);void loadHistory(s);void s.outbox.poll();void pollReceipts(s);void refreshDirectory().catch(()=>{});}else void refreshDirectory().catch(()=>{});},1500);
}
