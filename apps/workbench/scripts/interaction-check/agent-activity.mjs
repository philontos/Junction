import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true, provider: 'claude' }), browser = await launchBrowser(), { cdp, wait } = browser;
const activity = `document.querySelector('.ag-session:not([hidden]) .ag-activity')`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
await fs.mkdir('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFile(`.local/interaction-check/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
test.agent.replaceHistory(48, [{ id: 'input', turnId: 'latest', kind: 'user', nativeType: 'userMessage', text: '请继续分析。' }]);
const state = (phase, fields = {}) => test.agent.state(48, { status: 'active', turnId: 'latest', activity: { phase, startedAt: Date.now(), updatedAt: Date.now(), ...fields } });
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');` });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: test.url }); await wait(`typeof connect==='function' && document.querySelector('.task')`);
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait(`document.querySelector('[data-item=input]')`); assert.equal(await cdp.evaluate(activity), null);
  test.agent.active(48); await wait(`${activity}?.dataset.phase === 'waiting'`);
  test.agent.item(48, { id: 'private-thinking', turnId: 'latest', kind: 'thinking', nativeType: 'reasoning', status: 'inProgress', text: '' });
  await wait(`${activity}?.dataset.phase === 'thinking'`);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-item=private-thinking]')`), null, 'empty reasoning is progress, not an empty card');
  assert.ok(!await cdp.evaluate(`${activity}.textContent.includes('tokens')`), 'legacy progress has no guessed tokens');
  state('thinking', { estimatedThinkingTokens: 1234 }); await wait(`${activity}?.textContent.includes('1,234 tokens')`);
  const node = await cdp.evaluate(`window.activityNode=${activity};true`); assert.equal(node, true);
  await wait(`${activity}?.querySelector('.ag-activity-icon').getAnimations()[0]?.startTime != null`);
  await cdp.evaluate(`window.activitySpin=${activity}.querySelector('.ag-activity-icon').getAnimations()[0];window.activitySpinStart=activitySpin.startTime;true`);
  state('tool', { tool: 'Bash' }); await wait(`${activity}?.dataset.phase === 'tool'`);
  assert.ok(await cdp.evaluate(`${activity} === window.activityNode`), 'state changes reuse one compact row');
  state('retrying', { retryAttempt: 2 }); await wait(`${activity}?.textContent.includes('第 2 次')`);
  state('compacting'); await wait(`${activity}?.dataset.phase === 'compacting'`);
  state('responding', { outputTokens: 31 }); await wait(`${activity}?.textContent.includes('已报告输出 31 tokens')`);
  test.agent.item(48, { id: 'streaming-reply', turnId: 'latest', kind: 'assistant', nativeType: 'assistant', status: 'inProgress', text: '正在分析' });
  await wait(`document.querySelector('[data-item=streaming-reply]')`);
  test.agent.delta(48, 'streaming-reply', '，继续处理。');
  await wait(`document.querySelector('[data-item=streaming-reply]')?.textContent.includes('继续处理')`);
  assert.ok(await cdp.evaluate(`${activity}.querySelector('.ag-activity-icon').getAnimations()[0]===activitySpin && activitySpin.startTime===activitySpinStart`), 'progress labels and streaming rows do not restart the activity spinner');
  test.agent.interaction(48, { id: 'approval', kind: 'approval', title: '允许执行？', detail: '', choices: [{ id: 'accept', label: '允许' }] });
  await wait(`${activity}?.dataset.phase === 'approval'`);
  test.agent.resolveInteraction(48, 'approval'); await wait(`${activity}?.dataset.phase === 'responding'`);
  // Quiet runtime checks never go through submit, and a missed idle event is
  // recovered by the existing read operation, even on an older host.
  state('waiting'); await wait(`${activity}?.dataset.phase === 'waiting'`);
  await wait(`${activity}?.textContent.includes('秒无新进展')`, 16000);
  await pause(1600); assert.ok(test.agent.statusRequests.length > 0);
  assert.equal(test.writes.length, 0);
  test.agent.failStatus(); await wait(`${activity}?.dataset.phase === 'checking'`, 15000);
  assert.ok(!await cdp.evaluate(`document.querySelector('.ag-session:not([hidden]) .ag-notice').textContent.includes('超时')`));
  test.agent.state(48, { status: 'idle', turnId: null, activity: null }, true);
  test.agent.replaceHistory(48, [{ id: 'recovered', turnId: 'latest', kind: 'assistant', nativeType: 'assistant', text: '已完成，补回遗漏的结果。' }]);
  await wait(`!${activity}`, 15000);
  await wait(`document.querySelector('[data-item=recovered]')`);
  assert.equal(test.writes.length, 0, 'probing a quiet session never repeats input');
  state('responding'); await wait(`${activity}?.dataset.phase === 'responding'`);
  test.agent.item(48, { id: 'missed-completion', turnId: 'latest', kind: 'assistant', nativeType: 'assistant', text: '收到完成状态后自动补回最终回复。' }, true);
  const connections = test.agent.connections.length;
  test.agent.state(48, { status: 'idle', turnId: null, activity: null });
  await wait(`document.querySelector('[data-item=missed-completion]')`, 4000);
  assert.equal(test.agent.connections.length, connections, 'completion reads use the existing connection');
  assert.equal(test.writes.length, 0);
  state('thinking', { estimatedThinkingTokens: 2400 }); await wait(`${activity}?.dataset.phase === 'thinking'`);
  test.agent.disconnect(48); await wait(`${activity}?.dataset.phase === 'reconnecting'`);
  await wait(`${activity}?.dataset.phase === 'thinking'`);
  for (const width of [1440, 390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 760 });
    await pause(150); await cdp.evaluate('connect(48);true'); await wait(`${activity}?.dataset.phase === 'thinking'`);
    await shot('agent-activity-' + width);
    assert.ok(await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth`), 'progress wraps on narrow screens');
  }
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await cdp.evaluate(`getComputedStyle(${activity}.querySelector('.ag-activity-icon')).animationName`), 'none');
  test.agent.state(48, { status: 'idle', activity: null }); await wait(`!${activity}`);
  test.agent.state(48, { status: 'systemError', activity: null }); test.agent.offline(48, 'Agent 已结束，请恢复任务。');
  await wait(`document.querySelector('.ag-session:not([hidden]) .ag-notice:not([hidden])')?.textContent.includes('Agent 已结束')`);
  assert.equal(await cdp.evaluate(activity), null, 'an ended process is not a reconnecting network');
  assert.deepEqual(browser.errors, []);
  console.log(JSON.stringify({ empty_reasoning: true, reported_usage: true, quiet_probe: true, no_resubmit: true, missed_idle: true, missed_final: true, reconnect: true, mobile: true, reduced_motion: true }));
} catch (error) { await shot('agent-activity-failure'); console.log(browser.errors); throw error; }
finally { await browser.close(); await test.close(); }
