import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import { ClaudeContent } from '@junction/agent-adapters/claude-content';
import { contextItem, eventMessage } from '@junction/agent-adapters/content';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const test = await fixture({ unified:true, provider:'claude' });
const browser = await launchBrowser().catch(async e => { await test.close(); throw e; });
const { cdp, wait } = browser;
const content = new ClaudeContent('fixture-claude');
const message = (type, uuid, blocks) => content.message({ type, uuid, message:{ id:uuid, content:blocks } });
const send = item => test.agent.item(48,item);
const notificationText = '<task-notification>\n<task-id>fixture-background</task-id>\n<tool-use-id>fixture-tool</tool-use-id>\n<status>completed</status>\n<summary>Background checks completed</summary>\n</task-notification>';
const records = [
  ...message('user','prompt',[{type:'text',text:'统一的 Claude Code 会话'}]),
  ...message('assistant','reason',[{type:'thinking',thinking:'公开摘要：核对内容模型。'}]),
  ...message('assistant','empty',[{type:'redacted_thinking',data:'opaque'}]),
  ...message('assistant','tool',[{type:'tool_use',id:'call',name:'执行命令：'+'long'.repeat(20),input:{command:'printf fixture '+'long-command-'.repeat(30)}}]),
  ...message('assistant','answer',[{type:'text',text:'**Claude Code** 和 Codex 共用内容组件。\n\n- 中文输入\n- 流式内容\n\n```js\nconst safe = "<script>";\n```'}]),
  contextItem(eventMessage('image','prompt','system',[{kind:'attachment',resource:{kind:'embedded',availability:'raw_only',media_type:'image/png'}}],{record_type:'fixture'}),{images:[{}]}),
];
records.forEach(send);
const oldNotice = { id:'old-notification', turnId:'old-notification', kind:'user', title:'', text:notificationText,
  context:{id:'old-notification',turn_id:'old-notification',role:'user',content:[{kind:'text',text:notificationText}],source:{record_type:'claude.user',lines:[]}} };
send(oldNotice);
const [newNotice] = message('user','new-notification',notificationText);
send(newNotice);
const type = async text => cdp.evaluate(`(() => {const f=document.getElementById('ti-field');f.value=${JSON.stringify(text)};f.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')"});
  await cdp.send('Page.navigate',{url:test.url});
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=\"answer:0\"]')");
  assert.equal(await cdp.evaluate("document.body.classList.contains('agent-unified')"),true);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=\"empty:0\"]')"),null);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=image] details')"),null);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=\"answer:0\"] strong').textContent"),'Claude Code');
  for (const id of ['old-notification','new-notification']) {
    await wait(`document.querySelector('[data-item="${id}"] summary')`);
    assert.equal(await cdp.evaluate(`document.querySelector('[data-item="${id}"] .rd-role')`),null);
    assert.ok(await cdp.evaluate(`document.querySelector('[data-item="${id}"] summary').textContent.includes('后台任务通知')`));
    await cdp.evaluate(`document.querySelector('[data-item="${id}"] summary').click();true`);
    assert.ok(await cdp.evaluate(`document.querySelector('[data-item="${id}"]').textContent.includes('Background checks completed')`));
  }
  const direct = await cdp.evaluate(`(async()=>{
    const {renderAgentRow}=await import('/js/features/agent-content.js');
    const row=renderAgentRow({target:{agent:'Claude'}},${JSON.stringify(oldNotice)});
    return {user:!!row.querySelector('.rd-role.user'),title:row.querySelector('summary')?.textContent};
  })()`);
  assert.equal(direct.user,false); assert.ok(direct.title.includes('后台任务通知'));
  await type('/'); await wait("document.querySelector('.ag-menu:not([hidden])')");
  assert.equal(await cdp.evaluate("document.querySelector('.ag-menu').textContent.includes('/btw')"),false);
  await type('');
  for (const width of [390,1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<760});
    await cdp.evaluate('connect(48);true');
    await wait("document.querySelector('.ag-session:not([hidden])')");
    await cdp.evaluate("document.querySelector('.ag-jump').click();true");
    await new Promise(r => setTimeout(r,200));
    const layout = await cdp.evaluate(`(() => { const n=document.querySelector('[data-item="tool:0"] summary'); return {height:n.getBoundingClientRect().height,width:document.documentElement.scrollWidth,viewport:innerWidth,nowrap:getComputedStyle(n.querySelector('.rd-tname')).whiteSpace}; })()`);
    assert.ok(layout.height<60); assert.ok(layout.width<=layout.viewport); assert.equal(layout.nowrap,'nowrap');
    await fs.mkdir('.local/interaction-check',{recursive:true});
    await fs.writeFile('.local/interaction-check/claude-'+width+'.png',Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  const archived = await cdp.evaluate(`(async () => {
    const {renderContextMessage}=await import('/js/features/agent-content.js');
    const box=document.createElement('div');box.append(renderContextMessage(${JSON.stringify(records.at(-2).context)}));
    return {text:box.textContent,strong:box.querySelector('strong')?.textContent,executable:box.querySelector('script')!==null,buttons:box.querySelectorAll('button').length};
  })()`);
  assert.equal(archived.strong,'Claude Code'); assert.equal(archived.executable,false); assert.equal(archived.buttons,0);
  test.agent.interaction(48,{id:'claude-question',kind:'questions',title:'需要你的回答',detail:'',questions:[{id:'0',text:'选择环境',options:['本地','远程']}],choices:[{id:'accept',label:'提交回答'},{id:'decline',label:'取消'}]});
  await wait("document.querySelector('.ag-interaction input')");
  await cdp.evaluate("document.querySelector('.ag-interaction input').value='本地';document.querySelector('.ag-interaction').requestSubmit();true");
  await wait("!document.querySelector('.ag-interaction')");
  assert.equal(test.writes.find(w=>w.operation==='answer').args.answer.answers['0'],'本地');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({claude_unified:true,canonical_rendering:true,archive_renderer_shared:true,notification_roles:true,old_host_compatibility:true,capability_menu:true,question_form:true,image_no_empty_fold:true,widths:[390,1440]}));
} finally { await browser.close(); await test.close(); }
