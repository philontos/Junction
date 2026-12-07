import {element,button} from './agent-content.js';

export function joinTask({call,dialog,onJoined}) {
  const d=dialog(I18N.t('task.joinByCode')),input=element('input'),note=element('p','hint');
  input.placeholder='粘贴邀请码';input.setAttribute('aria-label','邀请码');input.autocomplete='off';input.spellcheck=false;
  note.textContent='使用当前账号加入。任务会显示在“参与的任务”中，目前仅支持查看任务信息与共享记录。';
  const form=element('form','co-invite-form'),submit=button('加入任务',()=>{});submit.type='submit';submit.disabled=true;
  input.addEventListener('input',()=>{submit.disabled=!input.value.trim();});
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(submit.disabled)return;submit.disabled=true;input.readOnly=true;
    try{const room=await call('/join',{token:input.value.trim()});await onJoined(room);d.close();}
    catch(error){note.textContent=error.message;}
    finally{submit.disabled=!input.value.trim();input.readOnly=false;}
  });
  form.append(input,note,submit);d.box.append(form);input.focus();
}

export function inviteToTask({call,dialog,room}) {
  const d=dialog('邀请他人查看任务'),input=element('input'),note=element('p','hint','正在生成邀请码…');
  input.readOnly=true;input.setAttribute('aria-label','邀请码');input.autocomplete='off';input.spellcheck=false;
  const copy=button('复制邀请码',async()=>{
    try{await navigator.clipboard.writeText(input.value);copy.textContent='已复制';}
    catch{input.focus();input.select();note.textContent='已选中邀请码，请使用系统复制。';}
  });copy.disabled=true;
  const retry=button('重试',()=>void generate());retry.hidden=true;
  async function generate() {
    retry.hidden=true;
    try{const result=await call('/rooms/'+room.id+'/invite',{});input.value=result.token;copy.disabled=false;note.textContent='24 小时内有效，使用一次后失效。加入者仅可查看任务信息与共享记录。';}
    catch(error){note.textContent=error.message;retry.hidden=false;}
  }
  d.box.append(element('p','co-principles',room.title),input,note,copy,retry);void generate();
}
