import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
try {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  // Feed deterministic native-event ordering, not a simulated keyboard animation.
  // In particular, a restored height can arrive before the old pan offset clears.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');
    const native = window.visualViewport;
    window.keyboardViewport = Object.assign(new EventTarget(), {height:native.height,offsetTop:0,scale:1});
    Object.defineProperty(window,'visualViewport',{get:()=>keyboardViewport});
  ` });
  await cdp.send('Page.navigate', { url: test.url });
  await wait("typeof connect==='function' && document.querySelectorAll('.task').length>0");
  await cdp.evaluate('closeOnboardingModal();connect(48);true');
  await wait("document.querySelector('[data-item=item-4999]')");
  // Exercise the first native touch as well as later viewport notifications.
  const field = await cdp.evaluate("document.getElementById('ti-field').getBoundingClientRect().toJSON()");
  await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{x:field.x+40,y:field.y+20}] });
  await cdp.send('Input.dispatchTouchEvent', { type:'touchMove', touchPoints:[{x:field.x+40,y:field.y-60}] });
  await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field')"),false,
    'a native scroll gesture starting over the composer does not raise the keyboard');
  await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{x:field.x+40,y:field.y+20}] });
  await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field') && window.scrollY===0"),true,
    'first touch focuses the native composer without moving the document');
  const exercise = browsing => cdp.evaluate(`(async () => {
    const viewport = document.querySelector('.ag-session:not([hidden]) .ag-scroll');
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (${browsing}) { viewport.scrollTop -= 300; await frame(); }
    const visible = [...viewport.querySelectorAll('[data-item]')].find(n => n.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top);
    const anchor = {id:visible.dataset.item,inset:visible.getBoundingClientRect().top-viewport.getBoundingClientRect().top};
    let writes = 0;
    const observer = new MutationObserver(records => writes += records.length);
    observer.observe(document.documentElement,{attributes:true,attributeFilter:['style']});
    const samples = [];
    for (const [height,offsetTop] of [[844,80],[744,0],[664,35],[564,80],[504,80],[564,80],[664,80],[744,80],[844,80],[844,0]]) {
      writes=0;
      // Multiple partial readings in one frame must publish only the last pair.
      for (let i=0;i<12;i++) {
        Object.assign(keyboardViewport,{height:height+(i===11?0:5),offsetTop,scale:1});
        keyboardViewport.dispatchEvent(new Event(i%2?'resize':'scroll'));
      }
      await frame();
      const rect=document.querySelector('.termcol').getBoundingClientRect();
      const node=viewport.querySelector('[data-item="'+anchor.id+'"]');
      samples.push({top:rect.top,bottom:rect.bottom,writes,gap:viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight,
        inset:node?.getBoundingClientRect().top-viewport.getBoundingClientRect().top});
    }
    const before=document.querySelector('.termcol').getBoundingClientRect().toJSON();
    writes=0;Object.assign(keyboardViewport,{height:300,offsetTop:40,scale:2});
    keyboardViewport.dispatchEvent(new Event('resize'));await frame();
    const after=document.querySelector('.termcol').getBoundingClientRect().toJSON();
    Object.assign(keyboardViewport,{height:844,offsetTop:0,scale:1});
    keyboardViewport.dispatchEvent(new Event('resize'));await frame();observer.disconnect();
    return {samples,anchor,pinchUnchanged:before.top===after.top&&before.height===after.height};
  })()`);
  for (const browsing of [false,true]) {
    const result = await exercise(browsing);
    for (const sample of result.samples) {
      assert.ok(sample.top>=0 && sample.bottom<=844, 'a stale keyboard pan never pushes the page past its viewport');
      assert.ok(sample.writes<=2, 'event bursts are coalesced into one geometry update per frame');
      if (browsing) assert.ok(Math.abs(sample.inset-result.anchor.inset)<=1, 'keyboard changes preserve the history reading anchor');
      else assert.ok(sample.gap<=1, 'bottom following survives keyboard resize: '+JSON.stringify(result));
    }
    assert.equal(result.pinchUnchanged,true,'pinch zoom does not resize the app as though a keyboard opened');
    const closing=result.samples.slice(5);
    assert.ok(closing.every((sample,i)=>!i || sample.bottom>=closing[i-1].bottom), 'keyboard dismissal does not overshoot and rebound');
  }
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({native_touch_focus:true,keyboard_event_ordering:true,no_overshoot:true,coalesced_updates:true,reading_anchor:true,bottom_follow:true,native_zoom:true}));
} finally { await browser.close(); await test.close(); }
