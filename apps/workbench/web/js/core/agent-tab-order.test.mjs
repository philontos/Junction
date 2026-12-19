import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentTabOrder, agentTabScope, agentSwitchShortcut } from './agent-tab-order.js';
const tasks = ids => ids.map(id => ({id}));
test('order survives reload; new agents append, missing IDs do not leak into membership', () => {
  const data = new Map(), storage = {getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value)};
  createAgentTabOrder(storage).save('one',[3,1,2]);
  const order = createAgentTabOrder(storage);
  assert.deepEqual(order.order('one',tasks([4,1,3])).map(x=>x.id),[3,1,4]);
  assert.deepEqual(order.order('other',tasks([4,1,3])).map(x=>x.id),[4,1,3]);
});
test('scope distinguishes users, nodes, hosts, panels and independent repo tasks', () => {
  const ids = new Set([
    agentTabScope({user:'a',device:'one'},1,{panel_id:1}),
    agentTabScope({user:'b',device:'one'},1,{panel_id:1}),
    agentTabScope({user:'a',device:'two'},1,{panel_id:1}),
    agentTabScope({user:'a',device:'one'},2,{panel_id:1}),
    agentTabScope({user:'a',device:'one'},1,{panel_id:2}),
    agentTabScope({user:'a',device:'one'},1,{repo_id:1}),
  ]); assert.equal(ids.size,6);
});
test('invalid/unavailable storage never blocks navigation', () => {
  for(const value of ['broken','{}','[null,"2",2,2,1]']) {
    const order=createAgentTabOrder({getItem:()=>value,setItem:()=>{throw Error('quota')}});
    assert.equal(order.order('p',tasks([1,2,3])).length,3);
    order.save('p',[3,1,2]);assert.deepEqual(order.order('p',tasks([1,2,3])).map(x=>x.id),[3,1,2]);
  }
  const denied=createAgentTabOrder({getItem:()=>{throw Error('denied')},setItem:()=>{throw Error('denied')}});
  assert.deepEqual(denied.order('p',tasks([1,2])),tasks([1,2]));
});
test('exact platform shortcuts protect text editing, IME, AltGr and repeated keydown', () => {
  const key={key:'k',ctrlKey:false,metaKey:true,altKey:false,shiftKey:false};
  assert.equal(agentSwitchShortcut(key,true),true);
  assert.equal(agentSwitchShortcut({...key,ctrlKey:true,metaKey:false},true),false);
  assert.equal(agentSwitchShortcut({...key,ctrlKey:true,metaKey:false},false),true);
  assert.equal(agentSwitchShortcut(key,false),false);
  for(const extra of [{ctrlKey:true},{altKey:true},{shiftKey:true},{isComposing:true},{keyCode:229},{repeat:true},{getModifierState:()=>true}]) {
    assert.equal(agentSwitchShortcut({...key,...extra},true),false);
  }
});
