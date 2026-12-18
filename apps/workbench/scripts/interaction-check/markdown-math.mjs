import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const source = String.raw`我们这次 SFT 的损失函数采用 **Cross Entropy Loss（交叉熵损失）**。

### 每个 token 的损失
假设正确 token 是 beautiful，模型预测它的概率是 \(p\)，那么：
\[ \ell_t=-\ln p_\theta(y_t\mid x,y_{<t}) \]

| 正确 token 的预测概率 | Loss |
| ---: | ---: |
| 90% | 0.105 |
| 50% | 0.693 |
| 1% | 4.605 |

### 每条样本的损失
假设第 \(i\) 条回复有 \(T_i\) 个 token，计算它们的平均损失。
\[
L_i=\frac{1}{T_i}\sum_{t=1}^{T_i}\ell_{i,t}
\]
只计算最终回复和结束标记。行内 $x_i^2$ 和 **\(\theta\)** 也能显示。`;
const row = text => ({ id:'math-answer',turnId:'t',kind:'assistant',nativeType:'agentMessage',text });
const test = await fixture({ unified:true, cloud:true, portal:true, built:true });
test.agent.replaceHistory(48, [{ ...row('普通对话无需下载公式组件。'),id:'plain' }]);
test.tasks.find(t=>t.id===47).agent='claude'; test.agent.replaceHistory(47, [row(source)]);
const browser = await launchBrowser().catch(async error=>{await test.close();throw error;});
const { cdp, wait } = browser, pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const active = "document.querySelector('.ag-session:not([hidden])')";
const scripts = ()=>test.requests.filter(r=>r.path.startsWith('/built/'));
await fs.mkdir('.local/interaction-check',{recursive:true});
const shot = async name=>fs.writeFile(`.local/interaction-check/math-${name}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');"});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:test.url+'/workspace/'+test.deviceId+'/'});
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('connect(48);true'); await wait("document.querySelector('[data-item=plain]')");
  assert.ok(!test.requests.some(r=>r.path.includes('/katex')), 'plain conversations do not load math assets');
  assert.equal(await cdp.evaluate("!!document.getElementById('junction-math-style')"), false);
  const prior = scripts().length;
  test.agent.item(48, row(source));
  await wait(`${active}.querySelectorAll('.jx-math[data-math-state=ready]').length===7`);
  await cdp.evaluate('document.fonts.ready.then(()=>true)');
  assert.equal(scripts().length-prior,1,'the engine is one lazy release chunk');
  assert.equal(await cdp.evaluate(`${active}.querySelectorAll('math').length`),7,'accessible MathML accompanies visual math');
  assert.equal(await cdp.evaluate(`${active}.querySelectorAll('.jx-math-block').length`),2);
  assert.equal(await cdp.evaluate(`${active}.querySelectorAll('strong .katex').length`),1);
  assert.ok(test.requests.some(r=>r.path.endsWith('.woff2')), 'self-hosted fonts load');

  for (const width of [1440,390,320]) for (const theme of ['light','dark']) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<760});
    await cdp.evaluate(`document.documentElement.dataset.theme='${theme}';connect(48);true`); await pause(150);
    assert.ok(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth'),`math and tables fit ${width}px`);
    if(width!==320) await shot(`${theme}-${width}`);
  }
  test.agent.item(48,{...row(String.raw`\[\frac{1}{`),id:'stream-math'});
  await wait("document.querySelector('[data-item=stream-math]')");
  assert.equal(await cdp.evaluate("!!document.querySelector('[data-item=stream-math] .katex')"),false);
  test.agent.delta(48,'stream-math',String.raw`2}\]`);
  await wait("document.querySelector('[data-item=stream-math] .jx-math[data-math-state=ready]')");
  const long = String.raw`\[\sum_{i=1}^{1000}x_i=`+'x_1+x_2+'.repeat(18)+String.raw`x_{1000}\]`;
  test.agent.item(48,{...row(long),id:'wide-math'});
  await wait("document.querySelector('[data-item=wide-math] .katex')");
  const wide = await cdp.evaluate("(()=>{const n=document.querySelector('[data-item=wide-math] .jx-math');return {client:n.clientWidth,scroll:n.scrollWidth,page:document.documentElement.scrollWidth,width:innerWidth}})()");
  assert.ok(wide.scroll>wide.client && wide.page<=wide.width,'wide display math scrolls inside the message');
  await cdp.evaluate('connect(47);true');
  await wait(`${active}.querySelectorAll('.jx-math[data-math-state=ready]').length===7`);
  assert.equal(scripts().length-prior,1,'switching provider/history reuses the engine');

  const safety = String.raw`价格 $5 和 $10。代码 `+'`\\(literal\\)`'+String.raw`。
\[\unknownMacro{x}\]
\[\def\loop{\loop}\loop\]
\(\href{javascript:alert(1)}{bad}\)
\(\includegraphics{https://invalid.example/tracker.png}\)
\(\htmlClass{injected}{x}\)
\(y^2\)
`+'```latex\n\\[not rendered\\]\n```';
  await cdp.evaluate(`(async()=>{const {markdown}=await import('/js/features/context-markdown.js');
    const {renderContextMessage}=await import('/js/features/agent-content.js');
    const host=document.createElement('div');host.id='math-archive-check';host.style.cssText='position:fixed;left:-20000px;width:390px';
    host.append(renderContextMessage({id:'archive',role:'assistant',content:[{kind:'text',text:${JSON.stringify(source)}}]}));
    const safe=markdown(${JSON.stringify(safety)});safe.id='math-safety';host.append(safe);document.body.append(host);return true;})()`);
  await wait("document.querySelectorAll('#math-archive-check .jx-math[data-math-state=ready]').length>=8 && !document.querySelector('#math-archive-check [data-math-state=loading]')");
  const result=await cdp.evaluate("(()=>{const host=document.getElementById('math-archive-check'),safe=document.getElementById('math-safety');return {invalid:safe.querySelectorAll('[data-math-state=invalid]').length,unsafe:safe.querySelectorAll('a,img,script,iframe,.injected').length,codeMath:safe.querySelectorAll('code .katex').length,literal:safe.textContent.includes('价格 $5 和 $10'),archive:host.firstElementChild.querySelectorAll('.katex').length}})()");
  assert.ok(result.invalid>=2); assert.equal(result.unsafe,0); assert.equal(result.codeMath,0); assert.equal(result.literal,true); assert.equal(result.archive,7);
  assert.ok(!test.requests.some(r=>r.path.includes('tracker')));
  // Offline/blocked assets leave source text readable, and a later render can
  // retry loading without executing or changing the original conversation.
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.setBlockedURLs',{urls:['*katex.min.css*']});
  await cdp.send('Page.reload');
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('connect(47);true');
  await wait(`${active}.querySelector('[data-math-state=unavailable]')`);
  assert.equal(await cdp.evaluate(`${active}.querySelectorAll('.katex').length`),0);
  assert.ok(await cdp.evaluate(`${active}.textContent.includes('Cross Entropy Loss')`));
  await cdp.send('Network.setBlockedURLs',{urls:[]});
  test.agent.item(47,{...row(String.raw`\(z+1\)`),id:'retry-assets'});
  await wait("document.querySelector('[data-item=retry-assets] .katex')");
  assert.equal(test.writes.length,0,'rendering never executes or rewrites a conversation');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({screenshotFormulas:true,inline:true,display:true,streaming:true,codex:true,claude:true,archive:true,lazyEngine:true,widths:[320,390,1440],inertCodeAndCurrency:true,untrustedCommandsBlocked:true}));
} catch(error) {await shot('failure');throw error;}
finally {await browser.close();await test.close();}
