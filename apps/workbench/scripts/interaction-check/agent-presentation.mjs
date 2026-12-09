// Deterministic browser coverage for missing reasoning summaries and /status.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const usage = { total: { totalTokens: 13436797, inputTokens: 13377983, cachedInputTokens: 13178240,
  cacheWrittenInputTokens: 0, outputTokens: 58814, reasoningOutputTokens: 32757 },
  last: { totalTokens: 244301, inputTokens: 239010, cachedInputTokens: 237696, outputTokens: 5291, reasoningOutputTokens: 5291 },
  modelContextWindow: 258400 };
const item = (id, text) => test.agent.item(48, { id, turnId: 'summary-turn', nativeType: 'reasoning', kind: 'thinking', title: '思考', text });
const type = text => cdp.evaluate(`(() => { const field=document.getElementById('ti-field');field.value=${JSON.stringify(text)};field.dispatchEvent(new Event('input',{bubbles:true}));return true; })()`);
const status = async () => {
  await type('/status'); await cdp.evaluate("document.getElementById('ti-send').click();true");
  await wait("document.querySelector('.ag-session:not([hidden]) .ag-status')");
};
fs.mkdirSync('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFileSync(`.local/interaction-check/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

try {
  for (let i = 0; i < 12; i++) item('empty-summary-' + i, i % 2 ? ' \n ' : '');
  item('public-summary', '公开摘要：正在核对测试结果。');
  test.agent.usage(48, usage);
  test.agent.quota(48, { state: 'available', windows: [
    { id: 'short', label: '5 小时', usedPercent: 21.5, resetsAt: '2026-12-10T10:00:00Z' },
    { id: 'long', label: '7 天', usedPercent: 100, resetsAt: '2026-12-16T10:00:00Z' },
    { id: 'unknown', label: '15 分钟', usedPercent: null, resetsAt: null },
  ] });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=public-summary]')");
  assert.equal(await cdp.evaluate("document.querySelectorAll('[data-item^=empty-summary]').length"), 0, 'empty historical reasoning does not occupy the transcript');
  await cdp.evaluate("document.querySelector('[data-item=public-summary] summary').click();true");
  await wait("document.querySelector('[data-item=public-summary] pre')?.textContent.includes('核对测试结果')");
  item('empty-live-summary', ''); await pause(600);
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=empty-live-summary]')"), null, 'empty live reasoning does not create a blank card');
  test.agent.delta(48, 'empty-live-summary', '随后收到的公开摘要');
  await wait("document.querySelector('[data-item=empty-live-summary]')");
  await cdp.evaluate("document.querySelector('[data-item=empty-live-summary] summary').click();true");
  await wait("document.querySelector('[data-item=empty-live-summary] pre')?.textContent.includes('随后收到')");
  assert.equal(await cdp.evaluate("document.querySelector('[data-item=public-summary] details').open"), true, 'another summary appearing retains expanded cards');
  // Opening a disclosure now intentionally pauses following. Resume explicitly
  // before testing an insertion above a message the reader can actually see.
  await cdp.evaluate("document.querySelector('.ag-jump').click();true");
  await pause(100);
  test.agent.item(48, { id: 'reading-anchor', turnId: 'summary-turn', kind: 'assistant', nativeType: 'agentMessage', text: '用于验证阅读位置的长消息。\n'.repeat(80) });
  await wait("document.querySelector('[data-item=reading-anchor]')"); await pause(150);
  await cdp.evaluate("document.querySelector('.ag-scroll').scrollTop-=120;true"); await pause(100);
  assert.equal(await cdp.evaluate("(() => { const a=document.querySelector('[data-item=reading-anchor]').getBoundingClientRect(),v=document.querySelector('.ag-scroll').getBoundingClientRect();return a.top<v.bottom && a.bottom>v.top; })()"),true);
  const anchorTop = () => cdp.evaluate("document.querySelector('[data-item=reading-anchor]').getBoundingClientRect().top");
  const beforeSummary = await anchorTop();
  test.agent.delta(48, 'empty-summary-1', '延迟收到的摘要');
  await pause(Number(process.env.INTERACTION_LATENCY_MS || 800) + 200);
  assert.ok(Math.abs(await anchorTop() - beforeSummary) <= 1, 'a previously empty summary appearing above the reader preserves the visible anchor');
  await cdp.evaluate("document.querySelector('.ag-jump').click();true");
  console.log('reasoning: empty history/live events stay hidden; real summaries and later deltas remain readable');

  assert.equal(await cdp.evaluate("document.querySelector('.ag-toolbar')"), null, 'no redundant toolbar above the composer');
  test.agent.active(48);
  await wait("document.getElementById('ti-send').dataset.action==='stop'");
  assert.equal(await cdp.evaluate("document.querySelector('.ti-send-icon').dataset.icon"),'stop');
  const actionRect=await cdp.evaluate("document.getElementById('ti-send').getBoundingClientRect().toJSON()");
  await type('后续输入');
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').dataset.action"), 'send', 'drafts can be sent during execution');
  assert.equal(await cdp.evaluate("document.querySelector('.ti-send-icon').dataset.icon"),'arrow-up');
  assert.deepEqual(await cdp.evaluate("document.getElementById('ti-send').getBoundingClientRect().toJSON()"),actionRect,'send and stop keep the same position and touch area');
  await type('');
  await cdp.evaluate("document.getElementById('ti-field').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));true");
  assert.equal(test.writes.filter(write=>write.operation==='interrupt').length, 0, 'empty Enter never stops execution');
  await cdp.evaluate("document.getElementById('ti-send').click();true");
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').disabled"), true, 'pending stop cannot be submitted twice');
  await wait("document.getElementById('ti-send').dataset.action==='send'");
  assert.equal(test.writes.filter(write=>write.operation==='interrupt').length, 1, 'the single composer action stops the current run');
  assert.equal(await cdp.evaluate("document.getElementById('ti-send').disabled"), true, 'idle empty composer disables Send');
  console.log('composer: slash-only commands and one send/stop action, with empty Enter and duplicate-stop protection');

  await status();
  const values = await cdp.evaluate(`(() => {
    const root=document.querySelector('.ag-status');
    return { rows:[...root.querySelectorAll('tbody tr')].map(row=>[...row.children].map(cell=>cell.textContent)),
      percent:root.querySelector('.ag-status-context-line strong').textContent,
      meter:root.querySelector('.ag-status-context progress').value, maximum:root.querySelector('.ag-status-context progress').max,
      quota:[...root.querySelectorAll('.ag-quota-line strong')].map(n=>n.textContent), first:root.firstElementChild.className,
      rawOpen:root.querySelectorAll('details[open]').length, raw:JSON.parse(root.querySelector('pre').textContent) };
  })()`);
  assert.deepEqual(values.rows[0], ['总量', '244,301', '13,436,797']);
  assert.deepEqual(values.rows[3], ['缓存写入', '—', '0'], 'unknown and zero are distinct');
  assert.equal(values.percent, '94.5%'); assert.equal(values.meter, 244301); assert.equal(values.maximum, 258400);
  assert.equal(values.rawOpen, 0); assert.deepEqual(values.raw.usage, usage, 'raw data stays available in a collapsed section');
  assert.deepEqual(values.quota, ['78.5%', '0%', '—'], 'quota remaining distinguishes zero, percentages and missing data');
  assert.equal(values.first, 'ag-status-quota', 'subscription quota has priority over context and token details');
  assert.ok(test.agent.statusRequests.some(r => r.args?.quota === true));
  for (const width of [320, 390, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 760 });
    await pause(150);
    await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true"); await pause(150);
    const layout = await cdp.evaluate(`(() => { const panel=document.querySelector('.ag-session:not([hidden]) .ag-panel');
      const table=panel.querySelector('table'), viewport=document.querySelector('.ag-session:not([hidden]) .ag-scroll');
      return { page:document.documentElement.scrollWidth, width:innerWidth, panel:panel.clientWidth, content:panel.scrollWidth,
        table:table.getBoundingClientRect().width, transcriptHeight:viewport.clientHeight,
        panelHeight:panel.clientHeight, sessionHeight:panel.parentElement.clientHeight };
    })()`);
    assert.ok(layout.page <= layout.width && layout.content <= layout.panel && layout.table <= layout.panel, `status fits ${width}px without horizontal overflow`);
    assert.ok(layout.transcriptHeight > 100 && layout.panelHeight <= layout.sessionHeight * 0.48 + 1, 'status stays in a bounded panel');
    if (width !== 320) {
      await shot(`status-${width}`);
      await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-status-usage').parentElement.open=true;true");
      await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-usage-table').scrollIntoView({block:'end'});true");
      await shot(`status-usage-${width}`);
      await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-status-usage').parentElement.open=false;true");
      await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-panel').scrollTop=0;true");
    }
  }
  test.agent.usage(48, null);
  test.agent.quota(48, { state: 'error', windows: [] });
  await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-panel-header button').click();true");
  await wait("document.querySelector('.ag-session:not([hidden]) .ag-status').textContent.includes('尚无用量统计')");
  assert.equal(await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-status progress')"), null, 'missing usage is not represented as zero percent');
  assert.equal(await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-status table')"), null);
  assert.equal(await cdp.evaluate("document.querySelector('.ag-status-quota').textContent.includes('额度暂时读取失败')"),true,'failed refresh never retains stale percentages');
  test.agent.quota(48, null);
  await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-panel-header button').click();true");
  await wait("document.querySelector('.ag-status-quota').textContent.includes('当前节点尚未提供额度信息')");
  assert.deepEqual(browser.errors, []);
  console.log('status: structured counters, context ratio, missing values, refresh, collapsed raw data and 320/390/1440px layout passed');
} catch (error) { await shot('agent-presentation-failure'); throw error; }
finally { await browser.close(); await test.close(); }
