// Real browser, simulated sessions only: no agent, tmux or user data.
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const test = await fixture({ unified: true });
delete test.tasks.find(task => task.id === 47).interaction;
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
const latency = Number(process.env.INTERACTION_LATENCY_MS || 800);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewport = mode => mode === 'agent' ? '.ag-session:not([hidden]) .ag-scroll' : '#term-read .read-session:not([hidden])';
const jump = mode => mode === 'agent' ? '.ag-session:not([hidden]) .ag-jump' : '#read-jump';
const info = mode => cdp.evaluate(`(() => {
  const v = document.querySelector(${JSON.stringify(viewport(mode))}), j = document.querySelector(${JSON.stringify(jump(mode))});
  return { top: v.scrollTop, gap: v.scrollHeight - v.scrollTop - v.clientHeight,
    paused: ${mode === 'agent' ? '!j.hidden' : "j.classList.contains('show')"} };
})()`);
const scroll = (mode, expression) => cdp.evaluate(`(() => { const v = document.querySelector(${JSON.stringify(viewport(mode))}); v.scrollTop = ${expression}; return true; })()`);
const type = text => cdp.evaluate(`(() => { const f = document.getElementById('ti-field'); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const resize = (width, height, mobile = true) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
fs.mkdirSync('.local/interaction-check', { recursive: true });
const shot = async name => fs.writeFileSync(`.local/interaction-check/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

async function checkScrolling(mode, id) {
  await cdp.evaluate(`connect(${id}); ${mode === 'read' ? "setReadMode('read');" : ''} true`);
  await wait(`document.querySelector(${JSON.stringify(viewport(mode))})?.textContent.includes(${JSON.stringify(mode === 'agent' ? 'Message 4999' : 'Message 199')})`);
  await pause(150);
  assert.ok((await info(mode)).gap <= 1, `${mode}: initially follows the bottom`);

  // A small upward movement used to be snapped back by the 44 px threshold.
  const bottom = (await info(mode)).top;
  await scroll(mode, 'v.scrollTop - 24'); await pause(120);
  assert.ok(Math.abs((await info(mode)).top - (bottom - 24)) <= 1, `${mode}: even a short upward scroll stays put`);
  assert.equal((await info(mode)).paused, true);
  const held = (await info(mode)).top;
  const append = text => mode === 'agent'
    ? test.agent.item(id, { id: 'output-' + text, turnId: 't', kind: 'assistant', nativeType: 'agentMessage', text })
    : test.append(id, text);
  for (let i = 0; i < 6; i++) { append(`background ${mode} ${i} ` + '新输出。'.repeat(60)); await pause(60); }
  await pause(latency + 250);
  assert.ok(Math.abs((await info(mode)).top - held) <= 1, `${mode}: incoming output preserves reading position`);
  assert.equal((await info(mode)).paused, true);

  await type('尚未发送的草稿\n仍在阅读历史');
  await resize(390, 540); await pause(150); await resize(390, 844); await pause(150);
  assert.ok(Math.abs((await info(mode)).top - held) <= 1, `${mode}: typing and keyboard resize do not jump to the end`);
  assert.equal((await info(mode)).paused, true);
  await cdp.evaluate("document.getElementById('junction-nav').click();true"); await pause(100);
  await cdp.evaluate("document.getElementById('workbench-nav').click();true"); await pause(150);
  assert.ok(Math.abs((await info(mode)).top - held) <= 1, `${mode}: navigation retains reading position`);

  // Sending explicitly resumes follow, before the slow remote receipt arrives.
  await cdp.evaluate("document.getElementById('ti-send').click();true"); await pause(150);
  assert.equal((await info(mode)).paused, false, `${mode}: a new submission resumes follow immediately`);
  assert.ok((await info(mode)).gap <= 1);
  // Reading again during a pending send must win over its later receipt/echo.
  await scroll(mode, 'v.scrollTop - 80'); await pause(100);
  const afterSend = (await info(mode)).top;
  await pause(latency * 2 + 150);
  assert.ok(Math.abs((await info(mode)).top - afterSend) <= 1, `${mode}: a late receipt cannot pull the reader down`);
  assert.equal((await info(mode)).paused, true);

  await scroll(mode, 'v.scrollHeight'); await pause(120);
  assert.equal((await info(mode)).paused, false, `${mode}: scrolling to the actual bottom resumes follow`);
  append(`following ${mode} ` + '继续输出。'.repeat(60)); await pause(latency + 250);
  assert.ok((await info(mode)).gap <= 1, `${mode}: stays at the bottom while following`);

  // Native touch scrolling, including a stream that updates on every frame.
  if (mode === 'agent') test.agent.item(id, { id: 'stream', turnId: 't', kind: 'assistant', nativeType: 'agentMessage', text: 'Streaming' });
  const streaming = (async () => {
    for (let i = 0; i < 40; i++) {
      if (mode === 'agent') test.agent.delta(id, 'stream', ' 流式内容'.repeat(10));
      else append(`touch output ${i} ` + '流式内容。'.repeat(10));
      await pause(25);
    }
  })();
  await pause(latency / 2 + 80);
  const box = await cdp.evaluate(`document.querySelector(${JSON.stringify(viewport(mode))}).getBoundingClientRect().toJSON()`);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 6; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + i * 12 }] });
    await pause(25);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await pause(180);
  assert.equal((await info(mode)).paused, true, `${mode}: an upward reading gesture pauses follow`);
  const touchTop = (await info(mode)).top;
  await streaming;
  await pause(latency + 250);
  assert.ok((await info(mode)).top <= touchTop + 1, `${mode}: output does not fight a touch gesture or its momentum`);
  assert.equal((await info(mode)).paused, true);
  await cdp.evaluate(`document.querySelector(${JSON.stringify(jump(mode))}).click();true`); await pause(180);
  assert.ok((await info(mode)).gap <= 1, `${mode}: explicit jump remains available`);
  if (mode === 'agent') {
    await scroll(mode, '800'); await pause(180);
    const anchor = () => cdp.evaluate(`(() => {
      const v = document.querySelector('.ag-session:not([hidden]) .ag-scroll'), top = v.getBoundingClientRect().top;
      const row = [...v.querySelectorAll('.ag-row')].find(row => row.getBoundingClientRect().bottom > top + 15);
      return { id: row.dataset.item, offset: row.getBoundingClientRect().top - top };
    })()`);
    const before = await anchor();
    await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) > button').click();true");
    await wait("!document.querySelector('.ag-session:not([hidden]) > button').disabled"); await pause(180);
    const after = await anchor();
    assert.equal(after.id, before.id, 'prepending history keeps the same visible item');
    assert.ok(Math.abs(after.offset - before.offset) <= 1, 'prepending history keeps the same reading offset');
    assert.equal((await info(mode)).paused, true, 'loading earlier history does not resume follow');
  }
  console.log(`${mode}: bottom-only follow, touch, streaming, draft/keyboard, navigation, send and delayed receipts passed`);
}

async function checkCards() {
  await cdp.evaluate('connect(48);true');
  for (const item of [
    { id: 'command-card', kind: 'tool', nativeType: 'commandExecution', title: '执行命令', status: 'inProgress',
      text: 'node scripts/a-very-long-command-without-breaks-' + 'x'.repeat(240), detail: '命令输出 line\n'.repeat(800) },
    { id: 'thinking-card', kind: 'reasoning', nativeType: 'reasoning', title: '思考', text: '思考内容\n'.repeat(800) },
    { id: 'long-title-card', kind: 'tool', nativeType: 'mcpToolCall', title: '一个很长的工具标题'.repeat(8), status: 'failed', text: 'tool/input/'.repeat(60) },
  ]) test.agent.item(48, { turnId: 'cards', ...item });
  await cdp.evaluate("document.querySelector('.ag-session:not([hidden]) .ag-jump').click();true");
  await wait("document.querySelector('[data-item=long-title-card] .rd-tname')");
  for (const width of [320, 390, 760, 1440]) {
    await resize(width, 844, width <= 760); await pause(180);
    // Crossing the desktop breakpoint consumes the mobile history entry. Pick
    // the workbench explicitly after that navigation has finished.
    await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true"); await pause(150);
    const cards = await cdp.evaluate(`['command-card', 'thinking-card', 'long-title-card'].map(id => {
      const card = document.querySelector('[data-item="' + id + '"] .rd-blk'), header = card.querySelector('summary');
      const title = header.querySelector('.rd-tname'), preview = header.querySelector('.rd-targ'), status = header.querySelector('.rd-tstatus');
      const box = node => node.getBoundingClientRect().toJSON();
      return { card: box(card), header: box(header), title: box(title), preview: box(preview), status: box(status),
        nowrap: getComputedStyle(title).whiteSpace, ellipsis: getComputedStyle(title).textOverflow, clipped: title.scrollWidth > title.clientWidth,
        statusClipped: status.scrollWidth > status.clientWidth,
        pageWidth: document.documentElement.scrollWidth, windowWidth: innerWidth };
    })`);
    for (const card of cards) {
      assert.equal(card.header.height, 44, `fixed header height at ${width}px`);
      assert.ok(card.title.height <= 18 && card.status.height <= 18, 'title and status never become vertical text');
      assert.equal(card.nowrap, 'nowrap'); assert.equal(card.ellipsis, 'ellipsis');
      assert.equal(card.statusClipped, false, 'the current status stays readable');
      assert.ok(card.pageWidth <= card.windowWidth, 'content cannot widen the page');
      assert.ok(card.preview.x >= card.title.right && card.status.x >= card.preview.right, 'header slots never overlap');
    }
    assert.equal(cards[2].clipped, true, 'long titles are ellipsized');
    assert.equal(cards[0].title.width, cards[1].title.width, 'tool and thinking titles reserve the same width');
    if (width === 390) await shot('mobile-stable-cards');
  }
  await resize(390, 844); await pause(150);
  await cdp.evaluate("document.getElementById('workbench-nav').click();connect(48);true"); await pause(150);
  await cdp.evaluate("document.querySelector('[data-item=command-card] summary').click();true"); await pause(150);
  const bodyInfo = () => cdp.evaluate(`(() => { const b = document.querySelector('[data-item=command-card] .rd-blk-content');
    return { height: b.clientHeight, total: b.scrollHeight, top: b.scrollTop, width: b.clientWidth, totalWidth: b.scrollWidth }; })()`);
  const expanded = await bodyInfo();
  assert.ok(expanded.height <= 260 && expanded.total > expanded.height, 'all tool content shares one bounded scroll area');
  assert.ok(expanded.totalWidth <= expanded.width, 'long commands wrap within the body');
  await cdp.evaluate("document.querySelector('[data-item=command-card] .rd-blk-content').scrollTop=90;true"); await pause(80);
  test.agent.delta(48, 'command-card', '\n新增输出'.repeat(60), 'detail'); await pause(latency + 250);
  assert.equal((await bodyInfo()).top, 90, 'streaming preserves the expanded output scroll position');
  assert.equal((await bodyInfo()).height, expanded.height, 'streaming does not grow the expanded card');
  await shot('mobile-expanded-card');
  console.log('cards: stable title/preview/status slots at 320/390/760/1440px, ellipsis, bounded body and retained inner scroll passed');
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  await resize(390, 844);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length > 0");
  await cdp.evaluate('closeOnboardingModal();true');
  await checkScrolling('agent', 48);
  await checkScrolling('read', 47);
  await checkCards();
  assert.deepEqual(browser.errors, [], 'no browser exceptions');
} catch (error) { console.log('browser errors', JSON.stringify(browser.errors)); await shot('mobile-experience-failure'); throw error; }
finally { await browser.close(); await test.close(); }
