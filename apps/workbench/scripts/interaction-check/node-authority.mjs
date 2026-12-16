import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import express from 'express';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

// Real built browser app and node wire protocol; fake execution only.
const test=await fixture({cloud:true,portal:true,unified:true,built:true});
const panels=[{id:1,title:'本机面板',description:'本机原则',repo_id:1,legacy:true}];
const posts=[];
Object.assign(test.tasks.find(t=>t.id===48),{panel_id:1,title:'Main'});
Object.assign(test.tasks.find(t=>t.id===47),{panel_id:1,agent:'claude',title:'界面优化与本机协作流程 · Review a very long instance name'});
test.app.get('/api/panels',(_req,res)=>res.json({panels:panels.map(p=>({...p,agents:test.tasks.filter(t=>t.panel_id===p.id).length})),max_agents:10,migration:{state:'completed'}}));
test.app.get('/api/panels/:id/legacy',(_req,res)=>res.json({title:'旧任务',actors:[{id:'draft',pending_configuration:true,name:'未启动实例',agent:'claude',environment:{},description:'待手动创建'}],requests:[{state:'ready',text:'旧消息不可自动发送'}],issues:[]}));
test.app.post('/api/panels',express.json(),(req,res)=>{posts.push(req.body);const panel={id:panels.length+1,...req.body};panels.push(panel);res.status(201).json(panel);});
test.app.post('/api/tasks',express.json(),(req,res)=>{
  posts.push(req.body);const task={...test.tasks.find(t=>t.id===48),...req.body,id:70+test.tasks.length,session:'test-created-'+test.tasks.length};
  test.tasks.push(task);res.status(201).json(task);
});
test.app.patch('/api/tasks/:id',express.json(),(req,res)=>{const task=test.tasks.find(t=>t.id===Number(req.params.id));task.title=req.body.title;res.json({ok:true,title:task.title});});
test.app.get('/api/tasks/options',(_req,res)=>res.json({node_authority:true,local_context_tools:true,directory_tasks:true,managed_workspaces:true,agents:Object.entries({claude:'Claude Code',codex:'Codex',kimi:'Kimi Code',pi:'Pi'}).map(([id,name])=>({id,name}))}));
test.app.get('/api/repos/:id/branches',(_req,res)=>res.json(['main']));
const browser=await launchBrowser(),{cdp,wait}=browser;
const errors=[];
cdp.socket.addEventListener('message',event=>{const message=JSON.parse(String(event.data));if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);});
await cdp.send('Runtime.enable');
await fs.mkdir('.local/interaction-check',{recursive:true});
try {
  await cdp.send('Page.navigate',{url:test.url+'/'});
  await wait(`location.pathname==='/workspace/${test.deviceId}/' && document.querySelector('.workspace-surfaces')?.dataset.loading==='false'`);
  for (const width of [1440,390,320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    await cdp.send('Page.navigate',{url:test.url+'/workspace/'+test.deviceId+'/'});
    await wait(`document.querySelector('.workspace-surfaces')?.dataset.loading==='false'`);
    await cdp.evaluate('closeOnboardingModal();true');
    assert.equal(await cdp.evaluate(`!!document.querySelector('#junction-nav,#context-space,#term-share-context,.co-mount')`),false);
    const before=test.writes.length;
    await cdp.evaluate('showLegacyPanel(1);true');
    await wait(`document.querySelector('.legacy-dialog')?.textContent.includes('旧消息不可自动发送')`);
    await cdp.evaluate(`Array.from(document.querySelectorAll('.legacy-dialog button')).find(b=>b.textContent==='填写新实例').click();true`);
    await wait(`document.querySelector('#t-title').value==='未启动实例' && document.querySelector('#task-modal').style.display==='flex'`);
    assert.equal(test.writes.length,before);
    await cdp.evaluate(`cancelTaskModal();true`);
    await new Promise(resolve=>setTimeout(resolve,150));
    await cdp.evaluate(`connect(48);true`);
    await wait(`document.querySelector('.ag-session:not([hidden]) .ag-scroll')?.textContent.includes('Message 4999')`);
    assert.equal(test.writes.length,before,'opening old records or history never starts execution');
    await cdp.evaluate(`togglePanelSwitch();true`);
    for (const theme of ['light','dark']) {
      await cdp.evaluate(`Theme.set('${theme}');true`);
      await new Promise(resolve=>setTimeout(resolve,250));
      const menu=await cdp.evaluate(`(() => {
        const menu=document.querySelector('#term-panel-menu'), rect=menu.getBoundingClientRect();
        const name=menu.querySelector('.panel-opt-select[data-id="47"] .panel-opt-name');
        return {left:rect.left,right:rect.right,overflow:menu.scrollWidth>menu.clientWidth,
          truncated:name.scrollWidth>name.clientWidth,
          actions:[...menu.querySelectorAll('.panel-opt-act')].map(button=>{
            const r=button.getBoundingClientRect(),icon=button.querySelector('.j-icon');
            return {width:r.width,height:r.height,inside:r.left>=rect.left && r.right<=rect.right,
              visible:getComputedStyle(button).opacity==='1',icon:getComputedStyle(icon).maskImage!=='none'};
          })};
      })()`);
      assert.ok(menu.left>=0 && menu.right<=width && !menu.overflow && menu.truncated,JSON.stringify(menu));
      assert.ok(menu.actions.every(a=>a.width===(width<760?44:32) && a.height===a.width && a.inside && a.visible && a.icon),JSON.stringify(menu));
      const image=await cdp.send('Page.captureScreenshot',{format:'png'});
      await fs.writeFile(`.local/interaction-check/panel-menu-${width}-${theme}.png`,Buffer.from(image.data,'base64'));
    }
    await cdp.evaluate(`document.querySelector('[data-op="rename"][data-id="48"]').focus();true`);
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await cdp.evaluate(`document.querySelector('#term-panel-menu').hidden && document.activeElement.id==='term-panel'`),true);
    await cdp.evaluate(`togglePanelSwitch();document.querySelector('[data-op="rename"][data-id="48"]').focus();true`);
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await wait(`document.querySelector('#dlg-input') && !document.querySelector('#dlg-input').hidden`);
    await cdp.evaluate(`document.querySelector('#dlg-input').value='Main ${width}';document.querySelector('#dlg-ok').click();true`);
    await wait(`document.querySelector('#term-title')?.textContent.includes('Main ${width}')`);
    assert.equal(test.writes.length,before,'renaming does not submit input');
    await cdp.evaluate(`const f=document.querySelector('#ti-field');f.value='local input ${width}';f.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#ti-send').click();true`);
    await wait(`document.querySelector('.ag-session:not([hidden])')?.textContent.includes('local input ${width}')`);
    await new Promise(resolve=>setTimeout(resolve,900));
    assert.equal(test.writes.filter(w=>w.args?.text===`local input ${width}`).length,1);
    await cdp.evaluate(`openTaskModal(1);true`);
    await wait(`document.querySelector('#t-base .cs-label')?.textContent==='main'`);
    assert.equal(await cdp.evaluate(`document.querySelector('#task-modal').textContent.includes('继承')`),false);
    await cdp.evaluate(`document.querySelector('#t-panel-title').value='新面板 ${width}';document.querySelector('#t-title').value='新实例 ${width}';document.querySelector('#t-prompt').value='ordinary prompt';selectAgent('codex');addTask();true`);
    await wait(`document.querySelector('#task-modal').style.display==='none'`);
    await wait(`document.querySelector('#m-list').textContent.includes('新面板 ${width}')`);
    assert.ok(posts.some(p=>p.panel_id && p.title===`新实例 ${width}` && p.agent==='codex'));
    const image=await cdp.send('Page.captureScreenshot',{format:'png'});await fs.writeFile(`.local/interaction-check/node-authority-${width}.png`,Buffer.from(image.data,'base64'));
    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth>innerWidth`),false);
  }
  assert.ok(test.requests.some(r=>r.method==='POST' && r.path.startsWith('/nodes/'+test.deviceId+'/api/panels')));
  assert.ok(test.requests.some(r=>r.method==='POST' && r.path.startsWith('/nodes/'+test.deviceId+'/api/tasks')));
  assert.equal(test.requests.filter(r=>/\/hub\/(context|collaboration)|\/api\/junction/.test(r.path)).length,0);
  assert.ok(posts.every(p=>!('context_source' in p)));
  console.log(JSON.stringify({nodeAuthority:true,cloudContextCalls:0,widths:[1440,390,320],nativeInputs:3}));
} catch(error) {console.error(JSON.stringify({errors,body:await cdp.evaluate('document.body.innerText'),requests:test.requests.slice(-12)}));throw error;} finally {await browser.close();await test.close();}
