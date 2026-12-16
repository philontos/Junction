import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// Run only with the suite's isolated TASK_DISPATCHER_DATA_DIR. No scheduler,
// WebSocket runner, Agent, git command or tmux session is started here.
test('node HTTP owns empty panels and retires old collaboration and Context routes', async t => {
  assert.ok(process.env.TASK_DISPATCHER_DATA_DIR,'Use test:node-authority for isolated module state');
  const {createApp}=await import('./app.js');
  const server=createServer(createApp());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base='http://127.0.0.1:'+(server.address() as any).port;
  const options=await (await fetch(base+'/api/tasks/options')).json() as any;
  assert.equal(options.node_authority,true);assert.equal(options.local_context_tools,true);
  assert.equal(options.collaboration_runtime,undefined);assert.equal(options.context_repository_setup,undefined);
  for(const route of ['/api/collaboration/rooms','/api/collaboration-runtime/send','/api/junction/continue']) {
    const response=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(response.status,410);
  }
  const result=await fetch(base+'/api/panels',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:'node authority fixture',description:'local only'})});
  assert.equal(result.status,201);
  const panel=await result.json() as any;
  const list=await (await fetch(base+'/api/panels')).json() as any;
  assert.equal(list.panels.find((p:any)=>p.id===panel.id).agents,0);
  assert.equal((await fetch(base+'/api/tasks/999999/handoff')).status,404);
  const {db}=await import('../core/db.js');
  db.prepare("INSERT OR IGNORE INTO hosts(id,name,target,kind) VALUES (10001,'report fixture','','local')").run();
  const host=(db.prepare("SELECT id FROM hosts WHERE kind='local' LIMIT 1").get() as any).id;
  db.prepare("INSERT INTO tasks(id,host_id,repo_id,base_branch,work_branch,worktree_path,kind,title,session) VALUES (10001,?,0,'','','','directory','saved report','fixture')").run(host);
  const report={schema_version:'junction.continuation/1',task_id:10001,items:[],launch:'started',mode:'directory'};
  db.prepare('INSERT INTO task_continuations(task_id,report_json) VALUES (?,?)').run(10001,JSON.stringify(report));
  assert.deepEqual(await (await fetch(base+'/api/tasks/10001/handoff')).json(),report,'old reports stay readable without the continuation runtime');
});
