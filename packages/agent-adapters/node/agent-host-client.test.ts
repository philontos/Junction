import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentHostClient } from './agent-host-client.js';
import type { AgentEvent } from './session.js';

test('host reconnection restores exact acknowledgement IDs and stays compatible with older hosts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'j-host-'));
  const socketPath = path.join(root, 'host.sock'), requests: any[] = [], sockets = new Set<net.Socket>();
  let acknowledgedInputs: string[] | undefined, threadId = 'fixture';
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8'); socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); requests.push(frame);
        socket.write(JSON.stringify({ type: 'response', id: frame.id, result: { cwd: root,
          state: { threadId, model: '', effort: null, status: 'idle', turnId: null },
          commands: [], capabilities: {}, models: [], interactions: [], acknowledgedInputs } }) + '\n');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const open = async () => {
    const events: AgentEvent[] = [];
    const client = new AgentHostClient({ cwd: root, threadId: 'fixture', socket: socketPath, token: 'a'.repeat(64) }, event => events.push(event));
    t.after(() => client.close());
    await client.open(); return { client, events };
  };
  const old = await open(); assert.deepEqual(old.events, []); old.client.close();
  // The provider consumed inputs while the node was disconnected.
  acknowledgedInputs = ['late-first', 'late-second'];
  const restored = await open();
  assert.deepEqual(restored.events, acknowledgedInputs.map(id => ({ type: 'input-ack', id })));
  assert.ok(requests.every(frame => frame.operation === 'open'), 'reconnection never resends input');
  restored.client.close();
  threadId = 'wrong-thread';
  await assert.rejects(open(), /会话绑定/);
});
