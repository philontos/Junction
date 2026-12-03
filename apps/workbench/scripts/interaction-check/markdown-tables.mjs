import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const source = `已有实现可以这样比较：
| 实现 | 怎样协作 | 对我们的启发 |
| :--- | :--- | :--- |
| **Claude Code** | 独立上下文，共享任务列表与消息。[官方文档](https://code.claude.com/docs/en/agent-teams) | 分工与独立会话可以共存。 |
| **并行编译器实验** | 通过 Git 仓库、任务认领、进展文档和测试协作。 | 代码、测试与失败记录也是 Context。 |
| **跨设备协作** | 每个设备保留自己的工作环境。 | 通过成果和来源关联协作过程。 |

正文继续显示，表格使用独立的滚动区域。`;
const test = await fixture({ unified: true });
const row = { id: 'table-answer', turnId: 'table-turn', kind: 'assistant', nativeType: 'agentMessage', text: source };
test.agent.replaceHistory(48, [row]);
test.tasks.find(task => task.id === 47).agent = 'claude';
test.agent.replaceHistory(47, [{ ...row }]);
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const frame = `document.querySelector('.ag-session:not([hidden]) .jx-table-scroll')`;
await fs.mkdir('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFile(`.local/interaction-check/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect === 'function' && document.querySelectorAll('.task').length > 0");
  await cdp.evaluate('closeOnboardingModal(); connect(48); true');
  await wait(`${frame}?.querySelectorAll('tbody tr').length === 3`);
  const rendered = await cdp.evaluate(`(() => { const table = ${frame}.querySelector('table'); return {
    heads: [...table.querySelectorAll('th')].map(cell => [cell.textContent, cell.scope]),
    link: table.querySelector('a').getAttribute('href'), strong: table.querySelector('strong').textContent,
    before: table.closest('.jx-prose').firstElementChild.textContent,
    after: table.closest('.jx-prose').lastElementChild.textContent,
  }; })()`);
  assert.deepEqual(rendered.heads, [['实现', 'col'], ['怎样协作', 'col'], ['对我们的启发', 'col']]);
  assert.equal(rendered.strong, 'Claude Code'); assert.equal(rendered.link, 'https://code.claude.com/docs/en/agent-teams');
  assert.equal(rendered.before, '已有实现可以这样比较：'); assert.match(rendered.after, /正文继续显示/);
  for (const theme of ['light', 'dark']) for (const width of [320, 390, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width <= 760 });
    await cdp.evaluate(`document.documentElement.dataset.theme = '${theme}'; connect(48); true`);
    await pause(150);
    const layout = await cdp.evaluate(`(() => { const frame = ${frame}, table = frame.querySelector('table'); return {
      width: innerWidth, page: document.documentElement.scrollWidth, frame: frame.clientWidth,
      content: frame.scrollWidth, cell: table.querySelector('td').clientWidth,
      nowrap: getComputedStyle(table.querySelector('td')).whiteSpace,
    }; })()`);
    assert.ok(layout.page <= layout.width, `page never overflows at ${width}px`);
    assert.ok(layout.cell >= 145 && layout.nowrap === 'normal', 'cells wrap with readable column widths');
    if (width < 760) assert.ok(layout.content > layout.frame, 'wide tables scroll within their frame');
    else assert.equal(layout.content, layout.frame, 'desktop table fits the message column');
    if (width !== 320) await shot(`markdown-table-${theme}-${width}`);
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await cdp.evaluate('connect(48); true');
  await pause(100);
  const touchBox = await cdp.evaluate(`${frame}.getBoundingClientRect().toJSON()`);
  const x = touchBox.right - 35, y = touchBox.top + 65;
  await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{x,y}] });
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type:'touchMove', touchPoints:[{x:x-step*15,y}] });
    await pause(25);
  }
  await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
  await pause(400);
  assert.ok(await cdp.evaluate(`${frame}.scrollLeft > 0`), 'native touch pans the table');
  await cdp.evaluate(`${frame}.scrollLeft = 95; true`); await pause(100);
  const left = await cdp.evaluate(`${frame}.scrollLeft`);
  assert.ok(left > 0);
  test.agent.delta(48, 'table-answer', '\n\n后续流式输出。');
  await wait(`document.querySelector('.ag-session:not([hidden])').textContent.includes('后续流式输出')`);
  await pause(100);
  assert.equal(await cdp.evaluate(`${frame}.scrollLeft`), left, 'stream updates preserve horizontal reading position');

  await cdp.evaluate('connect(47); true');
  await wait(`${frame}?.querySelectorAll('tbody tr').length === 3`);
  const inertSource = '| A | B |\n| --- | ---: |\n| <img src=x onerror=alert(1)> | [bad](javascript:alert(1)) |\n| `a\\|b` | 12 |';
  const fencedSource = '```text\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```';
  const cases = await cdp.evaluate(`(async () => {
    const { markdown } = await import('/js/features/context-markdown.js');
    const { renderContextMessage } = await import('/js/features/agent-content.js');
    const archive = document.createElement('div');
    archive.append(renderContextMessage({ id:'archive', role:'assistant', content:[{kind:'text',text:${JSON.stringify(source)}}] }));
    const safe = markdown(${JSON.stringify(inertSource)});
    const fenced = markdown(${JSON.stringify(fencedSource)});
    const plain = markdown('cat file | sort\\nordinary prose');
    const pending = markdown('| A | B |\\n| --- |');
    return { archiveTables:archive.querySelectorAll('table').length, executable:safe.querySelectorAll('script,img,a').length,
      literal:safe.querySelector('td').textContent, pipe:safe.querySelector('code').textContent,
      right:safe.querySelectorAll('th')[1].style.textAlign, fencedTables:fenced.querySelectorAll('table').length,
      fence:fenced.querySelector('code').textContent, plainTables:plain.querySelectorAll('table').length,
      pendingTables:pending.querySelectorAll('table').length };
  })()`);
  assert.equal(cases.archiveTables, 1); assert.equal(cases.executable, 0); assert.match(cases.literal, /<img/);
  assert.equal(cases.pipe, 'a|b'); assert.equal(cases.right, 'right'); assert.equal(cases.fencedTables, 0);
  assert.match(cases.fence, /\| --- \|/); assert.equal(cases.plainTables, 0); assert.equal(cases.pendingTables, 0);
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ codex:true, claude:true, archive:true, widths:[320,390,1440], themes:['light','dark'], bounded_scroll:true, stream_position:true, inert_content:true }));
} catch (error) { await shot('markdown-table-failure'); throw error; }
finally { await browser.close(); await test.close(); }
