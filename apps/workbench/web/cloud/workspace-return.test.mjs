import test from 'node:test';
import assert from 'node:assert/strict';
import { safeWorkspaceReturn } from './workspace-return.js';
const workspace='/workspace/11111111-1111-1111-1111-111111111111/';
test('login returns only to a workspace and task; old Context parameters are discarded',()=>{
  assert.equal(safeWorkspaceReturn(workspace+'?task=2&context=old&revision=old&view=contexts'),workspace+'?task=2');
  assert.equal(safeWorkspaceReturn(workspace+'?view=contexts'),workspace);
  for(const link of ['https://evil.example','//evil.example',workspace+'?next=//evil.example',workspace+'?task=javascript:bad'])assert.equal(safeWorkspaceReturn(link),null);
});
