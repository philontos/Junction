import { $, api, nodePath } from '../core/dom.js';
import { toast } from '../core/feedback.js';
import { element, button, renderAgentRow, hasAgentContent, interactionForm } from './agent-content.js';
import { createTranscriptView } from './transcript-view.js';
import { statusContent } from './agent-status.js';
import { openTaskSurface } from './terminal.js';
import { state } from '../core/state.js';
import { registerTaskSurface, refreshTaskSurface, setTaskSurfaceScope } from './task-view.js';

// Shared spaces belong to the cloud. A workspace can be showing a node whose
// backend predates collaboration; never route cloud operations through it.
const cloudOrigin=document.querySelector('meta[name="switchyard-cloud-origin"]')?.content;
const url=cloudOrigin!==undefined && new URL(cloudOrigin,location.href).origin===location.origin?'/hub/collaboration':'/api/collaboration';
const call=(route,body,method='POST')=>api(url+route,body===undefined?{}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const sessions=new Map();
let directory={rooms:[],devices:[]}, active=null, mount,list,picker,timer;
export const collaborationAvailable=()=>!!document.querySelector('meta[name="switchyard-cloud-origin"]');
const labels={codex:'Codex',claude:'Claude Code',kimi:'Kimi',pi:'Pi',shell:'Shell'};
const identity=p=>p?`${p.deviceName || directory.devices.find(d=>d.id===p.device)?.name || p.device.slice(0,8)} · ${labels[p.agent] || p.agent}`:'Agent';
const actorFor=(s,id=s.target)=>s.data?.participants.find(p=>p.id===id);
const stateLabel=state=>({'auth-required':'等待审批',ready:'等待送达',dispatching:'正在送达',delivered:'已送达',rejected:'已拒绝',unknown:'送达状态待核对',failed:'发送失败',canceled:'已取消'}[state] || state);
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
  directory=await call('');
  list.replaceChildren();
  const heading=element('div','co-list-head');heading.append(element('span','','任务空间'),button('加入',()=>join()));list.append(heading);
  for(const room of directory.rooms) {
    const card=button('',()=>openSpace(room.id),'card task co-task');card.append(element('strong','',room.title),element('span','muted',room.description || '选择 Agent 开始工作'));
    list.append(card);
  }
}
async function join() {
  const d=dialog('加入任务空间'),input=element('input');input.placeholder='粘贴邀请代码';
  const note=element('p','hint','加入共享空间不会获得控制他人 Agent 的权限。');
  d.box.append(input,note,button('加入',async()=>{try{const room=await call('/join',{token:input.value.trim()});d.close();await refreshDirectory();openSpace(room.id);}catch(e){note.textContent=e.message;}}));input.focus();
}
export async function createSpace(title,description,environment) {
  const device=$('cloud-device-switcher')?.dataset.deviceId;
  if(!device) throw new Error('尚未读取执行设备，请稍后重试。');
  const room=await call('/rooms',{title,description,environment:{...environment,device}});
  await refreshDirectory();openSpace(room.id);return room;
}
function openSpace(id) { const room=directory.rooms.find(r=>r.id===id);state.selectedTaskId='space:'+id;openTaskSurface('space:'+id,room?.title || '任务空间'); }
function create(id) {
  const root=element('section','co-space'),header=element('div','co-header'),notice=element('div','co-notice'),forms=element('div','ag-forms'),viewport=element('div','read-session ag-scroll');
  const s={id,root,header,notice,forms,viewport,data:null,target:null,viewing:undefined,locked:false,references:[],rows:new Map(),records:new Map(),native:new Map(),cursors:new Map(),loading:new Set(),commands:new Map(),formNodes:new Map(),error:'',pending:false};
  const scroll=element('div','ag-scroll-wrap'),jump=button('↓',()=>s.view.latest(),'ag-jump');jump.title='回到最新';jump.hidden=true;
  scroll.append(viewport,jump);root.append(header,notice,scroll,forms);root.hidden=true;mount.append(root);
  s.view=createTranscriptView(viewport,row=>{
    if(row.shared) return sharedRow(s,row);
    const actor=actorFor(s,s.viewing),node=renderAgentRow({id:actor?.task,target:{agent:identity(actor)},
      imageUrl:query=>nodePath(`${url}/actors/${actor.id}/image?${query}`),
      channel:{commands:s.commands,request:(op,args)=>readOperation(s,op,args,actor.id)},appendDraft:text=>{$('ti-field').value+=text;$('ti-field').dispatchEvent(new Event('input'));}},row);
    node.dataset.agent=actor?.agent;return node;
  },following=>{jump.hidden=following;},()=>{
    if(!s.viewing){if(!s.sharedCursor || s.refreshing)return false;void refresh(s,true);return true;}
    if(!s.cursors.get(s.viewing) || s.loading.has(s.viewing))return false;void loadHistory(s,true);return true;
  });
  return s;
}
function viewActor(s,id) {
  if(s.viewing===id)return;
  s.viewing=id;s.runtime=null;s.snapshot=null;s.error='';s.sendError='';s.forms.replaceChildren();s.formNodes.clear();
  s.view.update([],true);s.view.latest();
}
function sharedRow(s,row) {
  const r=row.request,target=actorFor(s,r.target),source=r.source?actorFor(s,r.source):null;
  const node=element('article','rd-row ag-row co-message');node.dataset.agent=source?.agent || 'user';
  node.append(element('div','rd-role',`${source?identity(source):r.sender===directory.owner?'你':'协作成员'} → ${target?identity(target):r.target}`));
  const attached=JSON.parse(r.images || '[]'), images=target?.owner===directory.owner?attached:[];
  const content=renderAgentRow({target:{agent:''},showRole:false,channel:{commands:new Map()},imageUrl:query=>nodePath(`${url}/actors/${r.target}/attachments/${images[Number(query.get('index'))]}`)},{id:r.id,kind:'assistant',text:r.text,images:images.map(()=>({}))});node.append(content);
  if(attached.length && !images.length)node.append(element('span','rd-delivery',`${attached.length} 张图片 · 仅所有者可见`));
  const footer=element('div','co-message-footer');footer.append(element('span','rd-delivery',`${r.action==='receive'?'接收资料':'请求执行'} · ${stateLabel(r.state)}`));
  if(r.error) footer.append(element('span','rd-delivery',r.error));
  if(r.state==='auth-required' && target?.owner===directory.owner) {
    for(const [label,accept] of [['允许这一次',true],['拒绝',false]])footer.append(button(label,async()=>{try{await call('/messages/'+r.id+'/decision',{accept});await refresh(s);}catch(e){error(e.message);}}));
  }
  if(r.action==='receive' && r.state==='delivered' && target?.owner===directory.owner) footer.append(button('交给此 Agent 继续',async()=>{
    await call('/messages',{id:crypto.randomUUID(),room:s.id,target:target.id,action:'execute',text:`请基于已接收的协作资料继续。来源记录 ${r.id}；来源用户 ${r.sender}。\n\n${r.text}`});await refresh(s);
  }));
  node.append(footer);return node;
}
function paintHeader(s) {
  const receiver=actorFor(s), approvals=s.data?.requests.filter(r=>r.state==='auth-required' && actorFor(s,r.target)?.owner===directory.owner).length || 0;
  const headerKey=JSON.stringify([receiver,s.viewing,s.locked,approvals]);
  if(s.headerKey!==headerKey) {
    s.headerKey=headerKey;
    const info=button(receiver?'@ '+identity(receiver):'@ 选择 Agent',()=>{s.locked=false;chooseRecipient(s);},'co-recipient');
    info.dataset.agent=receiver?.agent || '';info.title=receiver?.description || '选择设备与 Agent';
    const records=button((s.viewing?'协作记录':'返回对话')+(approvals?` · ${approvals} 待审批`:''),()=>{
      viewActor(s,s.viewing?null:receiver?.owner===directory.owner?receiver.id:null);paint(s);void loadHistory(s);
    },'co-records');
    s.header.replaceChildren(info,records,button('管理',()=>manage(s),'co-manage'));
  }
  const actor=actorFor(s,s.viewing);
  const last=s.data?.requests.filter(r=>r.target===s.viewing).at(-1),delivery=last && last.state!=='delivered'?`${stateLabel(last.state)}${last.error?' · '+last.error:''}`:'';
  s.notice.textContent=s.sendError || s.error || delivery || (!s.data?.participants.length?'任务空间已就绪。输入 @ 选择设备上的 Agent 后开始；不带 @ 会继续当前会话。':s.viewing?actor?.task?actor.description || '':'发送第一条消息后开始工作。':'指令、交接与授权记录；返回对话可继续与当前 Agent 工作。');
  s.notice.hidden=!s.notice.textContent;
}

function paint(s) {
  if(active!==s)return;
  paintHeader(s);
  const rows=s.viewing?[...(s.native.get(s.viewing)?.values() || [])].filter(hasAgentContent):(s.data?.requests || []).map(r=>{
    const old=s.rows.get(r.id),version=JSON.stringify([r.state,r.error]);if(old?.version===version)return old;
    const row={id:r.id,shared:true,request:r,version};s.rows.set(r.id,row);return row;
  });
  s.view.update(rows);refreshTaskSurface();
}
async function refresh(s,older=false) {
  if(s.refreshing)return;s.refreshing=true;
  try {
    const page=await call('/rooms/'+s.id+(older?'?cursor='+encodeURIComponent(s.sharedCursor):''));
    for(const record of page.requests)s.records.set(record.id,record);
    if(older || s.sharedCursor===undefined)s.sharedCursor=page.cursor;
    s.data={...page,requests:[...s.records.values()].sort((a,b)=>a.sequence-b.sequence)};
    if(!s.target)s.target=s.data.current;
    if(s.viewing===undefined)viewActor(s,actorFor(s)?.owner===directory.owner?s.target:null);
    setTaskSurfaceScope('space:'+s.id,s.target || '');
    paint(s);
  }catch(e){s.error=e.message;paint(s);}finally{s.refreshing=false;}
}
async function readOperation(s,operation,args={},actor=s.target) {
  const p=actorFor(s,actor);if(!p)throw new Error('请先选择 Agent。');
  return call('/actors/'+p.id+'/operation',{operation,args});
}
async function command(s,operation,args={}) {
  const id=crypto.randomUUID(),entry={id,state:'pending',args,actor:s.target};s.commands.set(id,entry);
  try{Object.assign(entry,await readOperation(s,operation,{...args,commandId:id}));}
  catch(e){entry.state='failed';entry.error=e.message;s.error=e.message;}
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
  const actor=actorFor(s,s.viewing);if(!actor || actor.owner!==directory.owner || s.loading.has(s.viewing))return;
  const viewing=s.viewing;s.loading.add(viewing);
  try {
    const page=await call('/actors/'+actor.id+'/history'+(older?'?cursor='+encodeURIComponent(s.cursors.get(viewing)):''));
    let rows=s.native.get(viewing);if(!rows){rows=new Map();s.native.set(viewing,rows);}
    const items=page.terminal?[{id:'terminal',kind:'tool',title:'终端输出',text:page.text,open:true}]:page.items;
    if(older){const previous=rows;rows=new Map();for(const item of items)rows.set(item.id,item);for(const [id,row]of previous)rows.set(id,row);s.native.set(viewing,rows);}
    else for(const item of items || []) {
      const old=rows.get(item.id),fingerprint=JSON.stringify(item);
      if(old?._fingerprint===fingerprint)continue;
      rows.set(item.id,{...item,title:item.kind==='assistant'?identity(actor):item.title,open:old?.open || item.open,_fingerprint:fingerprint,version:(old?.version || 0)+1});
    }
    if(s.viewing===viewing) {
      if(older || !s.cursors.has(viewing))s.cursors.set(viewing,page.cursor);
      s.runtime=page.snapshot?.state;s.snapshot=page.snapshot;s.error='';
      const live=new Set((page.snapshot?.interactions || []).map(i=>i.id));
      for(const [id,form]of s.formNodes)if(!live.has(id)){form.node.remove();s.formNodes.delete(id);}
      for(const interaction of page.snapshot?.interactions || [])if(!s.formNodes.has(interaction.id)) {
        const form=interactionForm({channel:{commands:s.commands,command:(op,args)=>{const id=crypto.randomUUID();const entry={id,args,state:'pending',actor:viewing};s.commands.set(id,entry);void readOperation(s,op,{...args,commandId:id},viewing).then(r=>Object.assign(entry,r)).catch(e=>Object.assign(entry,{state:'unknown',error:e.message}));return id;}}},interaction);
        s.formNodes.set(interaction.id,form);s.forms.append(form.node);
      }
      for(const form of s.formNodes.values())form.update();
      paint(s);
    }
  }catch(e){if(s.viewing===viewing){s.error=e.message;paint(s);}}finally{s.loading.delete(viewing);}
}
function choose(s,p) {
  const field=$('ti-field'),match=/(?:^|\s)@[^\s@]*$/.exec(field.value.slice(0,field.selectionStart));
  const start=match?field.selectionStart-match[0].length+(match[0].startsWith(' ')?1:0):field.selectionStart;
  if(!s.locked){s.target=p.id;s.locked=true;setTaskSurfaceScope('space:'+s.id,p.id);viewActor(s,p.owner===directory.owner?p.id:null);field.setRangeText('',start,field.selectionStart,'end');}
  else {s.references.push(p.id);field.setRangeText(`@${identity(p)} `,start,field.selectionStart,'end');}
  picker.hidden=true;field.dispatchEvent(new Event('input'));field.focus({preventScroll:true});paint(s);void loadHistory(s);
}
function chooseRecipient(s,query='') {
  picker.replaceChildren();picker.hidden=false;
  picker.append(element('div','co-picker-title',s.locked?'添加引用（接收方保持锁定）':'选择接收方'));
  const tools=new Map();
  for(const p of s.data?.participants || []){const key=p.device+':'+p.agent;if(!tools.has(key) || p.id===s.target)tools.set(key,p);}
  for(const p of tools.values())if((identity(p)+' '+p.description).toLowerCase().includes(query.toLowerCase())) {
    const option=button('',()=>choose(s,p),'co-choice');option.dataset.agent=p.agent;
    option.append(element('strong','',identity(p)),element('span','muted',p.description || '在当前任务中工作'));picker.append(option);
  }
  picker.append(button('＋ 添加设备上的 Agent',()=>addActor(s),'co-choice'));
}
function chooseCommand(query) {
  picker.replaceChildren();picker.hidden=false;
  for(const [command,label]of [['/status','会话状态'],['/model','选择模型'],['/stop','停止当前接收方'],['/help','指令说明']])if(command.startsWith(query)) {
    picker.append(button(`${command} · ${label}`,()=>{const field=$('ti-field');field.value=command;field.dispatchEvent(new Event('input'));picker.hidden=true;field.focus({preventScroll:true});},'co-choice'));
  }
  if(!picker.childElementCount)picker.hidden=true;
}
async function addActor(s) {
  picker.hidden=true;const d=dialog('选择 Agent 工具'),device=element('select'),catalog=element('div'),description=element('input'),note=element('p','hint');
  description.placeholder='在当前任务里做什么（可选）';
  for(const value of directory.devices){const option=element('option','',value.name+(value.online?'':' · 离线'));option.value=value.id;device.append(option);}
  const preferred=actorFor(s)?.device || s.data?.room.environment.device;
  if(directory.devices.some(d=>d.id===preferred))device.value=preferred;
  d.box.append(device,description,note,catalog);
  async function load(){catalog.replaceChildren(element('p','hint','正在读取设备…'));try {
    const data=await call('/devices/'+device.value+'/catalog');catalog.replaceChildren();
    if(data.options.collaboration_runtime===false) {
      note.textContent='此设备尚不支持协作任务，请先在设备管理中升级。';
      const link=element('a','btn','设备管理');link.href=cloudOrigin+'/devices';link.target='_blank';link.rel='noopener';
      catalog.append(link,button('重新检查',load));return;
    }
    const candidates=[...new Map((data.options.agents || []).map(a=>[a.id,a])).values()];
    for(const item of candidates)catalog.append(button(item.name,async()=>{
      try{const p=await call('/rooms/'+s.id+'/actors',{device:device.value,agent:item.id,description:description.value});d.close();await refresh(s);choose(s,p);}catch(e){note.textContent=e.message;}
    },'co-choice'));
    note.textContent='每台设备的每种工具只列一次。发送后在当前任务中工作；再次选择会继续已有上下文。';
  }catch(e){catalog.replaceChildren(button('重试',load));note.textContent=e.message;}}
  device.onchange=load;void load();
}
function manage(s) {
  const d=dialog('任务与授权');
  const description=element('p','co-principles',s.data.room.description || '未设置任务原则');d.box.append(description);
  for(const p of s.data.participants) {
    const row=element('div','co-policy');row.append(element('strong','',identity(p)),element('span','muted',p.description || p.id.slice(0,8)));
    if(p.owner===directory.owner) {
      const select=element('select');for(const [value,label]of [['continuous','同账号自动接收'],['once','其他 Agent 每次需确认']]){const opt=element('option','',label);opt.value=value;select.append(opt);}select.value=p.policy;
      select.onchange=async()=>{try{await call('/actors/'+p.id,{policy:select.value},'PATCH');await refresh(s);}catch(e){error(e.message);}};row.append(select);
      if(p.task) {
        const link=element('a','','打开原会话');link.href=(document.querySelector('meta[name="switchyard-cloud-origin"]')?.content || '')+'/workspace/'+encodeURIComponent(p.device)+'/?task='+p.task;
        link.target='_blank';link.rel='noopener';row.append(link);
      }
    }d.box.append(row);
  }
  const own=s.data.participants.filter(p=>p.owner===directory.owner),other=s.data.participants.filter(p=>p.owner!==directory.owner);
  for(const a of own)for(const b of other)for(const action of ['receive','execute']) {
    const row=element('div','co-policy'),note=element('span','hint',`${identity(a)} ↔ ${identity(b)} · ${action==='receive'?'接收资料':'执行指令'}`);
    row.append(note,...[['同意持续互信',true],['撤销我的同意',false]].map(([label,allow])=>button(label,async()=>{
      const result=await call('/trust',{from:a.id,to:b.id,action,allow});note.textContent=result.active?'双方已同意，此范围持续有效。':allow?'已记录你的同意；仍需对方同意，且双方均为持续授权。':'已撤销；之后的消息需要逐次确认。';
    })));d.box.append(row);
  }
  if(s.data.room.owner===directory.owner)d.box.append(button('生成一次性加入代码',async()=>{const result=await call('/rooms/'+s.id+'/invite',{});const code=element('input');code.value=result.token;code.readOnly=true;d.box.append(element('p','hint','24 小时有效，仅允许加入共享记录，不授予执行权限。'),code);code.select();}));
}
async function submit(s,text,attachments=[]) {
  if(s.pending)return false;
  picker.hidden=true;
  if(text.startsWith('/') && !attachments.length) {
    if(text.trim()==='/help'){const d=dialog('指令');d.box.append(element('p','','@ 选择接收方；/status 查看状态；/model 选择模型；/stop 停止当前会话。'));return true;}
    if(text.trim()==='/stop'){await command(s,'interrupt');return true;}
    if(text.trim()==='/status'){const d=dialog('会话状态');d.box.append(statusContent(await readOperation(s,'status')));return true;}
    if(text.trim()==='/model') {
      const page=await call('/actors/'+s.target+'/history'),d=dialog('模型');
      const models=page.snapshot?.models || [];
      if(!models.length)d.box.append(element('p','hint',page.snapshot?.modelsError || '模型列表尚未就绪，请稍后重试。'));
      for(const m of models)d.box.append(button(m.name || m.id,async()=>{await command(s,'model',{model:m.id});d.close();}));return true;
    }
    throw new Error('此指令尚未在协作空间接入，输入 /help 查看可用指令。');
  }
  if(!s.target){chooseRecipient(s);throw new Error('先 @ 选择一个 Agent。');}
  if(attachments.some(image=>!image || image.actor!==s.target))throw new Error('图片接收方已变更，请等待重新上传完成。');
  const images=attachments.map(image=>image.name);
  s.pending=true;s.error='';s.sendError='';viewActor(s,actorFor(s)?.owner===directory.owner?s.target:null);paint(s);
  try {
    const request={id:crypto.randomUUID(),room:s.id,target:s.target,text,images,action:'execute',references:[...new Set(s.references)]};
    // Retain the same ID if the HTTP response is lost. Server idempotency rejects
    // changed content under that ID and never repeats accepted native input.
    const fingerprint=JSON.stringify([request.room,request.target,text,images,request.references]);
    if(s.retry?.fingerprint===fingerprint)request.id=s.retry.id;else s.retry={id:request.id,fingerprint};
    await call('/messages',request);s.retry=null;s.locked=false;s.references=[];s.view.latest();await refresh(s);void loadHistory(s);return true;
  }catch(e){s.sendError=e.message;paint(s);throw e;}finally{s.pending=false;refreshTaskSurface();}
}
async function uploadImage(id,file,signal) {
  const s=sessions.get(id.slice(6)),actor=actorFor(s);
  if(!actor)throw new Error('先 @ 选择接收图片的 Agent。');
  const response=await fetch(nodePath(`${url}/actors/${actor.id}/attachments`),{method:'POST',signal,headers:{'content-type':file.type},body:file});
  const data=await response.json().catch(()=>({}));
  if(!response.ok || !data.attachment)throw new Error(data.error || '图片上传失败，请重试。');
  return {attachment:{actor:actor.id,name:data.attachment}};
}
export function initCollaboration() {
  if(!collaborationAvailable())return;
  list=element('div','co-list');$('m-list').prepend(list);
  new MutationObserver(()=>{if(list.parentNode!==$('m-list'))$('m-list').prepend(list);}).observe($('m-list'),{childList:true});
  mount=element('div','co-mount');$('term').before(mount);picker=element('div','co-picker');picker.hidden=true;$('term-input').append(picker);
  registerTaskSurface({
    owns:id=>typeof id==='string' && id.startsWith('space:'),
    show(id){const key=id.slice(6);if(!sessions.has(key))sessions.set(key,create(key));const s=active=sessions.get(key);s.root.hidden=false;document.body.classList.add('collaboration-open');s.view.show();void refresh(s).then(()=>loadHistory(s));},
    hide(){if(active){active.root.hidden=true;active=null;}picker.hidden=true;document.body.classList.remove('collaboration-open');},
    state:()=>({connected:!!active?.data,running:active?.target===active?.viewing && active?.runtime?.status==='active',stopping:active?.pending,error:active?.error}),
    upload:uploadImage,submit:(text,images)=>submit(active,text,images),stop:()=>command(active,'interrupt'),
    draft(text){const before=text.slice(0,$('ti-field').selectionStart),match=/(?:^|\s)@([^\s@]*)$/.exec(before);if(match)chooseRecipient(active,match[1]);else if(/^\/\w*$/.test(before))chooseCommand(before);else picker.hidden=true;},
    key(event){
      if(picker.hidden)return false;
      if(event.key==='Escape'){picker.hidden=true;event.preventDefault();return true;}
      const options=[...picker.querySelectorAll('button')];
      if(options.length && ['ArrowDown','ArrowUp','Enter'].includes(event.key)) {
        event.preventDefault();const selected=options.findIndex(b=>b.classList.contains('selected'));
        if(event.key==='Enter')options[Math.max(0,selected)].click();
        else {const next=(selected+(event.key==='ArrowDown'?1:-1)+options.length)%options.length;options.forEach((b,i)=>b.classList.toggle('selected',i===next));options[next].scrollIntoView({block:'nearest'});}
        return true;
      }return false;
    },
  });
  document.addEventListener('pointerdown',e=>{if(!picker.contains(e.target) && e.target!==$('ti-field'))picker.hidden=true;});
  void refreshDirectory().catch(()=>{});
  timer=setInterval(()=>{if(document.hidden)return;if(active){const s=active;void refresh(s).then(()=>loadHistory(s));void pollReceipts(s);}else void refreshDirectory().catch(()=>{});},2000);
}
