import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const test = await fixture({ unified: true });
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const { cdp, wait } = browser;
try {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
  // Feed deterministic native-event ordering, not a simulated keyboard animation.
  // In particular, a restored height can arrive before the old pan offset clears.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');
    // This runs before the viewport meta tag; don't freeze the browser's
    // provisional 980px-wide layout as if it were the final mobile viewport.
    window.keyboardViewport = Object.assign(new EventTarget(), {height:844,offsetTop:0,scale:1});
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
  assert.equal(await cdp.evaluate("document.activeElement===document.getElementById('ti-field')"),true,
    'first touch retains browser-owned focus');
  const exercise = browsing => cdp.evaluate(`(async () => {
    const viewport = document.querySelector('.ag-session:not([hidden]) .ag-scroll');
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (${browsing}) { viewport.scrollTop -= 300; await frame(); }
    const visible = [...viewport.querySelectorAll('[data-item]')].findLast(n => n.getBoundingClientRect().top < viewport.getBoundingClientRect().bottom);
    const anchor = {id:visible.dataset.item,inset:visible.getBoundingClientRect().bottom-viewport.getBoundingClientRect().bottom};
    let writes = 0;
    const observer = new MutationObserver(records => writes += records.length);
    observer.observe(document.documentElement,{attributes:true,attributeFilter:['style']});
    const samples = [];
    for (const [height,offsetTop] of [[844,80],[744,0],[664,35],[564,80],[504,80],[564,80],[664,80],[744,80],[844,80],[844,0],
      [504,80],[844,80],[844,0]]) {
      writes=0;
      // Multiple partial readings in one frame must publish only the last pair.
      for (let i=0;i<12;i++) {
        Object.assign(keyboardViewport,{height:height+(i===11?0:5),offsetTop,scale:1});
        keyboardViewport.dispatchEvent(new Event(i%2?'resize':'scroll'));
      }
      await frame();
      const rect=document.querySelector('.termcol').getBoundingClientRect();
      const composer=document.getElementById('term-input'), node=viewport.querySelector('[data-item="'+anchor.id+'"]');
      samples.push({height,offsetTop,top:rect.top,bottom:rect.bottom-offsetTop,
        composerBottom:composer.getBoundingClientRect().bottom-offsetTop,padding:parseFloat(getComputedStyle(composer).paddingBottom),
        writes,gap:viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight,
        inset:node?.getBoundingClientRect().bottom-viewport.getBoundingClientRect().bottom});
    }
    const before=document.querySelector('.termcol').getBoundingClientRect().toJSON();
    writes=0;Object.assign(keyboardViewport,{height:300,offsetTop:40,scale:2});
    keyboardViewport.dispatchEvent(new Event('resize'));await frame();
    const after=document.querySelector('.termcol').getBoundingClientRect().toJSON();
    Object.assign(keyboardViewport,{height:844,offsetTop:0,scale:1});
    keyboardViewport.dispatchEvent(new Event('resize'));await frame();observer.disconnect();
    // Background pagination may prepend rows during these native events.
    // Preserve the visible message and offset, not an obsolete scrollTop.
    const restored=viewport.querySelector('[data-item="'+anchor.id+'"]');
    const restoredPosition=${browsing}
      ? !!restored && Math.abs(restored.getBoundingClientRect().bottom-viewport.getBoundingClientRect().bottom-anchor.inset)<=1
      : viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<=1;
    return {samples,anchor,restoredPosition,pinchUnchanged:before.top===after.top&&before.height===after.height};
  })()`);
  for (const browsing of [false,true]) {
    const result = await exercise(browsing);
    for (const sample of result.samples) {
      assert.equal(sample.top-sample.offsetTop, 0, 'the title and back button stay at the visible top');
      assert.ok(Math.abs(sample.composerBottom-sample.height)<=1, 'input stays docked to the visible bottom, including split height/pan updates');
      assert.equal(sample.padding, sample.height===844?26:7, 'compact spacing retains home-indicator clearance until the keyboard consumes it');
      assert.ok(sample.writes<=2, 'event bursts are coalesced into one geometry update per frame');
      if (browsing) assert.ok(Math.abs(sample.inset-result.anchor.inset)<=1, 'the visible history messages move with the input bar');
      else assert.ok(sample.gap<=1, 'bottom following survives keyboard resize: '+JSON.stringify(result));
    }
    assert.equal(result.pinchUnchanged,true,'pinch zoom does not resize the app as though a keyboard opened');
    assert.equal(result.restoredPosition,true,'keyboard dismissal restores the same reading position');
    const closing=result.samples.slice(5,10);
    assert.ok(closing.every((sample,i)=>!i || sample.bottom>=closing[i-1].bottom), 'visible keyboard dismissal does not overshoot and rebound');
  }
  const betweenEvents = await cdp.evaluate(`(async () => {
    const field=document.getElementById('ti-field'), samples=[];
    const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    field.blur();field.focus();
    for(const [height,offsetTop] of [[744,20],[644,50],[504,80]]) {
      Object.assign(keyboardViewport,{height,offsetTop});await frame();
      samples.push(document.getElementById('term-input').getBoundingClientRect().bottom-offsetTop-height);
    }
    field.blur();
    for(const [height,offsetTop] of [[644,80],[744,80],[844,80],[844,0]]) {
      Object.assign(keyboardViewport,{height,offsetTop});await frame();
      samples.push(document.getElementById('term-input').getBoundingClientRect().bottom-offsetTop-height);
    }
    return samples;
  })()`);
  assert.ok(betweenEvents.every(gap=>Math.abs(gap)<=1), 'focus and blur follow real geometry between native notifications');
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({native_touch_focus:true,keyboard_event_ordering:true,visual_bottom_docked:true,between_events:true,safe_area:true,coalesced_updates:true,reading_anchor:true,bottom_follow:true,native_zoom:true}));
} finally { await browser.close(); await test.close(); }
