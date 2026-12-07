import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import { once } from 'node:events';
import { pipeNodeRelay } from './relay.js';

test('a clean TCP EOF drains the final relay write under backpressure', async t => {
  const body = Buffer.from('Synthetic tool output 测试\n'.repeat(20000));
  const received: Buffer[] = [];
  const server = net.createServer(socket => socket.end(body));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const tcp = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
  const tunnel = new Duplex({
    highWaterMark: 64 * 1024, read() {},
    write(chunk, _encoding, done) {
      setTimeout(() => { if (!this.destroyed) received.push(Buffer.from(chunk)); done(); }, 5);
    },
    final(done) { this.push(null); done(); },
  });
  t.after(() => { tcp.destroy(); tunnel.destroy(); server.close(); });
  pipeNodeRelay(tcp, tunnel);
  await once(tunnel, 'finish');
  assert.deepEqual(Buffer.concat(received), body, 'no partial response can masquerade as a device disconnect');
});

test('abrupt TCP closure and relay errors close both ends', async () => {
  for (const cause of ['tcp-close', 'tcp-error', 'relay-error']) {
    const tcp = new PassThrough(), tunnel = new PassThrough();
    pipeNodeRelay(tcp, tunnel);
    const closed = Promise.all([tcp, tunnel].map(stream => new Promise<void>(resolve => stream.once('close', resolve))));
    if (cause === 'tcp-close') tcp.destroy();
    else if (cause === 'tcp-error') tcp.emit('error', new Error('synthetic'));
    else tunnel.emit('error', new Error('synthetic'));
    await closed;
    assert.equal(tcp.destroyed, true); assert.equal(tunnel.destroyed, true);
  }
});
