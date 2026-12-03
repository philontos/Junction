import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import { launchBrowser } from './browser.mjs';

const contexts = Array.from({length:3}, (_,i) => ({
  id:`11111111-1111-4111-8111-11111111111${i}`, title:`Context ${i} <keep as text>`,
  owner_id:i < 2 ? 'fixture-user' : 'someone-else', owner_name:i < 2 ? '我' : '其他用户',
  revision:{id:`22222222-2222-4222-8222-22222222222${i}`, number:1, provider:'codex',status:'ready',created_at:'2026-12-03T00:00:00Z',
    normalized:{extensions:{'junction.overview/1':{title:`Context ${i} <keep as text>`,summary:'保留原设备任务，仅管理云端 Context。'}}}},
}));
const test = await fixture({cloud:true,unified:true,contexts});
const browser = await launchBrowser().catch(async error => { await test.close(); throw error; });
const {cdp,wait} = browser;
const dialogs=[];
cdp.socket.addEventListener('message', event => {
  const message=JSON.parse(String(event.data));
  if(message.method==='Page.javascriptDialogOpening') {
    dialogs.push(message.params); void cdp.send('Page.handleJavaScriptDialog',{accept:false});
  }
});
const click = selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')"});
  for (const [i,route,width,prefix] of [[0,'/contexts',390,'/hub/context'],[1,'/?view=contexts',1440,'/api/junction']]) {
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width<760});
    await cdp.send('Page.navigate',{url:test.url+route});
    await wait(`document.querySelectorAll('.jx-context-card').length===${3-i}`);
    await cdp.evaluate(`Theme.set('${i ? 'light' : 'dark'}');true`);
    const card=`.jx-context-card[data-context-id="${contexts[i].id}"]`, remove=card+' .jx-context-delete';
    assert.equal(await cdp.evaluate("!!document.querySelector('.jx-context-card[data-context-id=\""+contexts[2].id+"\"] .jx-context-delete')"),false,'other owners have no delete action');
    const before=test.contextDeletes.length;
    await click(remove);
    await wait("document.getElementById('dialog')?.open");
    assert.equal(await cdp.evaluate('document.activeElement.id'), 'dlg-cancel');
    assert.match(await cdp.evaluate("document.getElementById('dlg-msg').textContent"), /所有云端版本/);
    assert.match(await cdp.evaluate("document.getElementById('dlg-msg').textContent"), /原设备/);
    assert.equal(await cdp.evaluate("document.getElementById('dlg-msg').querySelector('keep')"), null, 'title is text, not markup');
    await fs.mkdir('.local/interaction-check',{recursive:true});
    await fs.writeFile(`.local/interaction-check/context-confirmation-${width}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
    await click('#dlg-cancel');
    assert.equal(test.contextDeletes.length,before,'cancel never sends DELETE');
    assert.equal(dialogs.length,0,'no browser/system confirmation');
    await click(remove);
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await wait("!document.getElementById('dialog').open");
    assert.equal(test.contextDeletes.length,before,'Escape cancels without deleting');
    test.failContextDelete(); await click(remove); await click('#dlg-ok');
    await wait("!document.getElementById('jx-error').hidden");
    assert.ok(await cdp.evaluate(`!!document.querySelector(${JSON.stringify(card)})`),'failure leaves the card available to retry');
    assert.equal(test.contextDeletes.at(-1).path,prefix+'/contexts/'+contexts[i].id);
    // A list response captured before deletion must not resurrect the card.
    test.holdContextList(); await click('#jx-refresh');
    for(let n=0;n<100&&!test.heldContextLists;n++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.ok(test.heldContextLists>0);
    await click(remove); await click('#dlg-ok');
    await wait(`!document.querySelector(${JSON.stringify(card)})`);
    await wait("document.querySelector('.toast.success')?.textContent==='Context 已删除'");
    assert.equal(await cdp.evaluate("document.getElementById('jx-error').hidden"),true,'successful deletion clears errors in both page shells');
    test.releaseContextLists();
    await wait("document.getElementById('jx-list').getAttribute('aria-busy')==='false'");
    assert.equal(await cdp.evaluate(`!!document.querySelector(${JSON.stringify(card)})`),false,'stale refresh cannot restore a deleted Context');
    assert.equal(await cdp.evaluate('document.activeElement.matches("input,textarea,[contenteditable=true]")'), false,'deletion does not raise the search keyboard');
    const cache=await cdp.evaluate("JSON.parse(sessionStorage.getItem('junction-context-cards:fixture-user'))");
    assert.equal(cache.items.some(item=>item.id===contexts[i].id),false,'card cache is invalidated immediately');
    assert.ok(cache.items.some(item=>item.id===contexts[2].id),'other owners remain in the collection');
    await wait("getComputedStyle(document.getElementById('jx-library-loading')).visibility==='hidden'");
    await fs.mkdir('.local/interaction-check',{recursive:true});
    await fs.writeFile(`.local/interaction-check/context-management-${width}.png`,Buffer.from((await cdp.send('Page.captureScreenshot')).data,'base64'));
  }
  assert.deepEqual(browser.errors,[]);
  console.log(JSON.stringify({owner_actions:true,themed_confirmation:true,failure_retry:true,stale_refresh:true,cache_invalidated:true,cloud_and_node:true}));
} finally { test.releaseContextLists(); await browser.close(); await test.close(); }
