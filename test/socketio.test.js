import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { connect } from '../src/socketio.js';

// connect() uses the WebSocket built into Node 22: an older Node has none to connect with.
const skip = typeof WebSocket !== 'function' && 'this Node has no WebSocket (Node 22 or later has one)';
// An error thrown from an event listener surfaces a tick after the rejection: wait for it inside the test.
const settled = () => new Promise((resolve) => setImmediate(resolve));

// A WebSocket as Node 22 behaves on a connection that fails: it reports the error, and close() on
// it reports an error again, at once.
class FailingWebSocket extends EventTarget {
  static closed = 0;
  constructor() {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event('error')));
  }
  close() {
    FailingWebSocket.closed += 1;
    this.dispatchEvent(new Event('error'));
  }
}

// A server on a free local port that treats each connection as `serve` says.
const listen = (serve) =>
  new Promise((resolve) => {
    const open = new Set();
    const server = createServer((socket) => {
      open.add(socket);
      socket.on('error', () => undefined);
      serve(socket);
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({
        host: `127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            open.forEach((socket) => socket.destroy());
            server.close(done);
          }),
      }),
    );
  });

test('a connection that fails closes once and rejects, also when close() reports an error again', async () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { value: FailingWebSocket, configurable: true, writable: true });
  try {
    await assert.rejects(connect('volumio.local'), /^Error: Cannot connect to volumio\.local: /);
    await settled();
    assert.equal(FailingWebSocket.closed, 1);
  } finally {
    if (real) Object.defineProperty(globalThis, 'WebSocket', real);
    else delete globalThis.WebSocket;
  }
});

test('an address where nothing listens is a rejection, not a crash', { skip }, async () => {
  const { host, close } = await listen(() => undefined);
  await close();
  await assert.rejects(connect(host), new RegExp(`^Error: Cannot connect to ${host}: `));
  await settled();
});

test('a device that hangs up, or answers with something that is not a WebSocket, is a rejection', { skip }, async () => {
  for (const serve of [(socket) => socket.destroy(), (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')]) {
    const { host, close } = await listen(serve);
    try {
      await assert.rejects(connect(host), new RegExp(`^Error: Cannot connect to ${host}: `));
      await settled();
    } finally {
      await close();
    }
  }
});

test('a device that never answers is a rejection after the timeout', { skip }, async () => {
  const { host, close } = await listen(() => undefined);
  try {
    await assert.rejects(connect(host, { timeout: 300 }), new RegExp(`^Error: Cannot connect to ${host} \\(no answer within 0\\.3s\\): `));
    await settled();
  } finally {
    await close();
  }
});
