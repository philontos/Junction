import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import express from 'express';
import { WebSocketServer } from 'ws';
import { repos, hosts, tasks as demoTasks, fleet, providers, onboarding, terminalFrame } from '../readme-demo/data.mjs';
import { TerminalCommands } from '../../server/session/terminal-commands.ts';
import { TerminalOutput } from '../../server/session/terminal-output.ts';
import { TranscriptStream } from '../../server/session/transcript-stream.ts';
import { TerminalHistory } from '../../server/session/terminal-history.ts';
import { browserAssets } from '@junction/agent-adapters/browser';
import { createAgentFixture } from './agent-fixture.mjs';
import { workspaceHtml } from '../../server/cloud/workspace.ts';
import { publicAssetHeaders } from '../../server/http/static-assets.ts';
import { buildWeb } from '../../../../deploy/build-web.mjs';
export async function fixture({ unified = false, provider = "codex", cloud = false, portal = false, contexts = null, built = false, probeDelay = 0, documentDelay = 0, installation = null, extraDevices = [], upgrades = null } = {}) {
  const temporary = built ? await fs.mkdtemp(path.join(os.tmpdir(), 'junction-web-fixture-')) : null;
  const webRoot = temporary ? path.join(temporary, 'web') : path.resolve('apps/workbench/web');
  if (temporary) {
    await fs.cp(path.resolve('apps/workbench/web'), webRoot, { recursive: true });
    await buildWeb(path.resolve('apps/workbench/web'), webRoot);
  }
  const app = express(), ledger = new TerminalCommands(), native = new Map(), writes = [], uploads = [], terminalHistories = new Map();
  const deviceId = portal ? '11111111-1111-1111-1111-111111111111' : 'fixture-device', requests = [];
  const devices = [{ id:deviceId, name:'WangdeMacBook-Pro.local-very-long-device-name', online:true }, ...extraDevices];
  if(upgrades)Object.assign(devices[0],{release:upgrades.current,release_management:true});
  let contextItems = structuredClone(contexts), failContextDelete = false, holdContextList = false;
  const contextDeletes = [], heldLists = [];
  if (contexts) for (const prefix of ['/api/junction', '/hub/context']) {
    app.get(prefix + '/connection', (_req,res) => res.json({ configured:true }));
    app.get(prefix + '/status', (_req,res) => res.json({ connected:true, user_id:'fixture-user' }));
    app.get(prefix + '/contexts', (_req,res) => {
      const value = { items:structuredClone(contextItems), next_cursor:null };
      if (holdContextList) heldLists.push(() => res.json(value)); else res.json(value);
    });
    app.delete(prefix + '/contexts/:id', (req,res) => {
      contextDeletes.push({ path:req.path, id:req.params.id });
      if (failContextDelete) { failContextDelete=false; return res.status(503).json({error:'fixture deletion unavailable'}); }
      if (!contextItems.some(c => c.id === req.params.id && c.owner_id === 'fixture-user')) return res.status(404).json({error:'Not found'});
      contextItems = contextItems.filter(c => c.id !== req.params.id); res.status(204).end();
    });
  }
  let fixtureOrigin;
  if (portal) app.use((req, res, next) => {
    requests.push({ method: req.method, path: req.path, at: Date.now() });
    res.setHeader('Cache-Control', 'no-store');
    const device = devices.find(d => req.url.startsWith('/nodes/' + d.id + '/'));
    if (device) req.url = req.url.slice(('/nodes/' + device.id).length);
    next();
  });
  let failUpload = false;
  const failedLists = new Set();
  const tasks = demoTasks.map(t => ({ ...t, agent: provider, waiting: false, claude_session: null, ...(unified ? { interaction: 'junction-agent/1' } : {}) }));
  let dropNext = false, online = true, reads = 0, historyReads = 0, historyPages = 0, historyAcks = 0;
  const LATENCY = Number(process.env.INTERACTION_LATENCY_MS || 800);
  const agent = createAgentFixture(tasks, LATENCY, writes);
  const history = session => {
    if (!native.has(session)) native.set(session, Array.from({ length: session.includes('48') ? 5000 : 200 }, (_, i) => ({ t: i % 5 === 0 ? 'user' : 'assistant', text: `Message ${i}: 本地滚动与输入验证。` + 'A bounded, incremental conversation. '.repeat(3) })));
    return native.get(session);
  };
  const snapshot = (session, cursor) => ({ source: session, agent: provider, entries: history(session).slice(cursor, cursor + 500), cursor: Math.min(cursor + 500, history(session).length), hasMore: cursor + 500 < history(session).length });
  app.use('/api', (req, res, next) => setTimeout(() => { if (!req.aborted && !res.destroyed) next(); }, LATENCY));
  app.use('/api', (req,res,next) => { if (failedLists.delete(req.path)) res.status(503).json({error:'fixture list unavailable'}); else next(); });
  app.get('/api/repos', (_req,res) => res.json(repos));
  app.get('/api/hosts', (_req,res) => res.json(hosts));
  app.get('/api/tasks', (_req,res) => res.json(tasks));
  app.post('/api/tasks/:id/upload-image', express.raw({ type: 'image/*', limit: '25mb' }), (req, res) => {
    uploads.push({ task: Number(req.params.id), bytes: req.body.length });
    if (failUpload) { failUpload = false; res.status(500).json({ error: 'fixture upload failure' }); return; }
    res.json({ ok: true, text: `Use this image as visual context: /fixture/${req.params.id}/image-${uploads.length}.png`, attachment: `paste-fixture-${uploads.length}.png` });
  });
  app.get('/api/tasks/:id/agent-image', (_req, res) => res.type('png').send(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBw0AAAAASUVORK5CYII=', 'base64')));
  app.get('/api/fleet', (_req,res) => res.json(fleet));
  app.get('/api/providers', (_req,res) => res.json(providers));
  app.get('/api/onboarding/status', (_req,res) => res.json(onboarding));
  app.get('/api/tasks/:id/transcript', (req,res) => res.json(snapshot(tasks.find(t=>t.id===+req.params.id)?.session || 'fixture', Number(req.query.since || 0))));
  app.get('/api/junction/status', (_req,res) => res.json({ connected: false }));
  app.get('/api/junction/connection', (_req,res) => res.json({ configured: false }));
  app.get('/api/junction/contexts', (_req,res) => res.json({ items: [], next_cursor: null }));
  if (cloud) {
    app.get(portal ? '/workspace/:device/' : '/', (req,res) => {
      const device = portal ? devices.find(d => d.id === req.params.device) : devices[0];
      if (!device) return res.sendStatus(404);
      setTimeout(() => res.type('html').send(workspaceHtml(path.dirname(webRoot), {
        deviceId: device.id, deviceName: device.name, userId: 'fixture-user', cloudOrigin: '', local: !portal,
      })), documentDelay);
    });
    app.get(portal ? ['/', '/contexts', '/workbench', '/devices'] : '/contexts', (_req,res) => res.sendFile(path.join(webRoot, 'cloud/index.html')));
    if (installation) app.get('/hub/installations/:id', (req,res) => res.json({ ...installation, id:req.params.id, device_id:deviceId, online:true }));
    app.get('/hub/devices', (_req,res) => res.json({ items: (upgrades?.hideDevices ? [] : devices).map((d,i) => ({ ...d, ...(upgrades && !i ? {release:upgrades.current,release_management:!!upgrades.current,automatic_upgrade:!!upgrades.automatic} : {}), ...(portal && !i ? { local_origin: fixtureOrigin } : {}) })),...(upgrades ? {latest_release:upgrades.latest} : {}) }));
    if(upgrades) {
      app.post('/hub/pairings',express.json(),(req,res)=>{
        upgrades.requests.push(req.body);
        upgrades.upgradeReceipt=null;
        upgrades.target={...upgrades.latest,device_id:req.body.device_id || null};
        upgrades.record={status:'pending',step:'check',issue:'none',online:true,expires:Date.now()+600000,updated_at:Date.now(),device_id:deviceId,device_name:devices[0].name};
        res.json({code:'a'.repeat(24),origin:fixtureOrigin,installation_id:'b'.repeat(64),target:upgrades.target});
      });
      app.get('/hub/installations/:id',(_req,res)=>res.json({...upgrades.record,target:upgrades.target}));
      app.get('/api/system/upgrade',(_req,res)=>res.json({upgrade:upgrades.upgradeReceipt || null}));
      app.post('/api/system/upgrade',express.json(),(req,res)=>{
        upgrades.upgradePosts=(upgrades.upgradePosts || 0)+1;
        if(upgrades.refuseUpgrade)return res.status(409).json({error:'此设备正在清理版本，请稍后再升级。'});
        if(!upgrades.upgradeReceipt){
          (upgrades.upgradeRequests ||= []).push(req.body);
          Object.assign(upgrades.record,{status:'running',step:'download'});
          upgrades.upgradeReceipt={installation_id:'b'.repeat(64),state:'running',issue:'none'};
        }
        if(upgrades.dropUpgradeResponse){req.socket.destroy();return;}
        res.status(202).json({accepted:true,installation_id:'b'.repeat(64)});
      });
      app.get('/api/system/releases',(_req,res)=>res.json({items:upgrades.versions,complete:true,checked_at:Date.now(),cleanup:upgrades.cleanup || null}));
      app.get('/api/system/releases/cleanup',(_req,res)=>res.json({cleanup:upgrades.cleanup || null}));
      app.post('/api/system/releases/cleanup',express.json(),(req,res)=>{
        (upgrades.cleanups ||= []).push(req.body.ids);
        upgrades.cleanup={id:'fixture-cleanup',status:'running',total:req.body.ids.length,processed:0,deleted:0,reclaimed_bytes:0,skipped:[]};
        res.status(202).json({cleanup:upgrades.cleanup});
      });
      app.delete('/api/system/releases/:id',(req,res)=>{
        upgrades.deletions.push(req.params.id);
        if(upgrades.refuseDelete)return res.status(409).json({error:'此版本正在被任务使用，无法删除。'});
        upgrades.versions=upgrades.versions.filter(item=>item.id!==req.params.id);res.json({deleted:req.params.id});
      });
    }
    if (portal) app.get('/local/identity', (_req,res) => setTimeout(() => res.status(404).json({ error: 'not this device' }), probeDelay));
    app.get('/hub/session', (_req,res) => res.json({ user_id: 'fixture-user', username: 'Fixture user', registration_open: false }));
    app.get('/hub/context/contexts', (_req,res) => res.json({ items: [], next_cursor: null }));
    app.get('/hub/context/status', (_req,res) => res.json({ connected: true }));
    app.get('/local/status', (_req,res) => res.json({ ok: true }));
  }
  app.use(express.static(webRoot, { setHeaders: publicAssetHeaders }));
  app.use('/packages/agent-adapters/node/browser', express.static(browserAssets));
  const server = http.createServer(app), wss = new WebSocketServer({ noServer: true });
  const connections = new Set();
  server.on('upgrade', (req,socket,head) => { if (!online) { socket.destroy(); return; } wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req)); });
  wss.on('connection', (ws,req) => {
    const query = new URL(req.url, 'http://fixture').searchParams;
    if (query.get('protocol') === 'junction-agent/1') { agent.connect(ws, query); return; }
    const session = new URL(req.url, 'http://fixture').searchParams.get('session');
    const send = frame => { const t=setTimeout(()=>{ if(ws.readyState===1) ws.send(JSON.stringify(frame)); },LATENCY/2); t.unref(); };
    let paused=false, remaining=0;
    const flow = new TerminalOutput(send,()=>{paused=true;},()=>{paused=false; pump();});
    const stream = new TranscriptStream(async cursor => { reads++; return snapshot(session,cursor); },send);
    function pump() { while(remaining>0 && !paused){remaining--; flow.write('fixture output '.repeat(256)+'\r\n');} }
    let historyVersion = 0;
    const terminalHistory = new TerminalHistory(async () => {
      historyReads++;
      const options = terminalHistories.get(session) || {};
      if (options.fail) throw new Error('fixture capture unavailable');
      return { cols: connection.cols, rows: connection.rows, history: 1950, alternate: false, truncated: false, digest: `${connection.cols}:${historyVersion}`,
        lines: Array.from({ length: options.history === 0 ? connection.rows : 2000 }, (_, i) => `\x1b[0m\x1b[${i % 2 ? '38;2;211;155;92' : '36'}mTerminal ${String(i).padStart(4,'0')} 中文😀`), ...options };
    },send);
    const connection = { session, cols: 120, rows: 32, watching: false, historyWatching: false,
      wake: () => stream.wake(), paint: data => { flow.write(data); historyVersion++; terminalHistory.wake(); }, burst(){remaining=300; pump();} }; connections.add(connection);
    send({type:'hello',protocol:'junction-terminal/1',transcript:true,history:true});
    flow.write(terminalFrame(session));
    ws.on('message',raw=> {
      if(String(raw).startsWith('\x00resize:')) { [connection.cols,connection.rows]=String(raw).slice(8).split('x').map(Number); return; }
      const frame=JSON.parse(String(raw));
      const timer=setTimeout(()=>{
        if(ws.readyState!==1) return;
        if(frame.type==='parsed') flow.acknowledge(frame.through);
        if(frame.type==='watch') { connection.watching=true; stream.subscribe(frame.id,frame.cursor,frame.source); }
        if(frame.type==='unwatch') { connection.watching=false; stream.unsubscribe(); }
        if(frame.type==='read-ack') stream.acknowledge(frame.watch,frame.cursor,frame.source);
        if(frame.type==='history-watch') { connection.historyWatching=frame.enabled; terminalHistory.watch(frame.enabled); }
        if(frame.type==='history-ack') { historyAcks++; terminalHistory.acknowledge(frame.id); }
        if(frame.type==='history-page') { historyPages++; terminalHistory.page(frame.id,frame.before); }
        if(frame.type==='status') frame.ids.forEach(id=>send(ledger.status(session,id)));
        if(frame.type==='command') ledger.submit(session, frame, async()=>{
          writes.push({session,...frame});
          if(frame.kind==='submit') {history(session).push({t:'user',text:frame.text});stream.wake();}
        },()=>ws.readyState===1,result=>{
          if(result.state==='delivered' && dropNext){dropNext=false;ws.terminate();} else send(result);
        });
      },LATENCY/2);timer.unref();
    });
    ws.on('close',()=>{stream.close();terminalHistory.close();connections.delete(connection);});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
  return {app,url:fixtureOrigin, writes, tasks, uploads, agent, requests, deviceId, contextDeletes, webRoot,
    failNextList(name){failedLists.add('/'+name);},
    failContextDelete(){failContextDelete=true;},
    holdContextList(){holdContextList=true;},
    releaseContextLists(){holdContextList=false;for(const send of heldLists.splice(0))send();},
    get heldContextLists(){return heldLists.length;},
    failUpload(){failUpload=true;},
    setHistory(id, options){const session=tasks.find(t=>t.id===id).session;terminalHistories.set(session,options);for(const c of connections)if(c.session===session)c.paint('');},
    get watches(){return [...connections].filter(c=>c.watching).length;},
    get reads(){return reads;},
    get historyReads(){return historyReads;}, get historyPages(){return historyPages;},
    get historyAcks(){return historyAcks;},
    get historyWatches(){return [...connections].filter(c=>c.historyWatching).length;},
    append(id,text){const session=tasks.find(t=>t.id===id).session;history(session).push({t:'assistant',text});for(const c of connections)if(c.session===session)c.wake();},
    paint(id,data){const session=tasks.find(t=>t.id===id).session;for(const c of connections)if(c.session===session)c.paint(data);},
    menu(id,selected=0,title='Select Model and Effort') {
      const session=tasks.find(t=>t.id===id).session;
      for(const c of connections)if(c.session===session) {
        const rows=['Model A (current)','Model B','Model C'].map((label,i)=>{
          const row=`${i===selected?'›':' '} ${i+1}. ${label}`;
          return i===selected?'\x1b[1;7m'+row.padEnd(c.cols-2)+'\x1b[0m':row;
        });
        c.paint('\x1b[2J\x1b[H  \x1b[1m'+title+'\x1b[0m\r\n\r\n'+rows.join('\r\n')+'\r\n\r\n  enter select · esc back');
      }
    },
    drop(){dropNext=true;}, burst(){for(const c of connections)c.burst();},
    disconnect(){online=false;for(const ws of wss.clients)ws.terminate();}, reconnect(){online=true;},
    close:async()=>{for(const ws of wss.clients)ws.terminate();wss.close();await new Promise(resolve=>server.close(resolve));if(temporary)await fs.rm(temporary,{recursive:true,force:true});}};
}
