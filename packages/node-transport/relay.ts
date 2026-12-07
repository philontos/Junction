import type { Duplex } from 'node:stream';

/** Drain a clean TCP EOF before closing the relay; an error still aborts both ends. */
export function pipeNodeRelay(tcp: Duplex, tunnel: Duplex) {
  const abort = () => { tcp.destroy(); tunnel.destroy(); };
  tcp.on('error', abort); tunnel.on('error', abort);
  tcp.on('close', () => {
    // pipe() has already ended the writable side after EOF. Its final queued
    // write (and WebSocket close handshake) may still be in flight. Destroying
    // it here drops that tail, especially over a slower remote connection.
    if (!tcp.readableEnded) tunnel.destroy();
  });
  tunnel.on('close', () => tcp.destroy());
  tcp.pipe(tunnel); tunnel.pipe(tcp);
}
