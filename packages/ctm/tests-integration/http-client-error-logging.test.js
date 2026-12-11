'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { test, before, after } = require('node:test');

const { installHttpClientErrorLogging } = require('../lib/graceful-shutdown');

// A malformed request (e.g. the old restart recipe's raw LF inside a header
// value) is rejected by Node before any handler runs. installHttpClientErrorLogging answers
// exactly as Node's default 400 did and records the rejection — code and size only — throttled
// per err.code so a scanner cannot flood the log.

let server;
let port;
let logs;
let clock;

// Reads a raw response to completion. The 400 replies close the socket; a keep-alive 200 does
// not, so an idle timer (reset on every chunk) settles that case.
function sendRaw(payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(payload));
    const chunks = [];
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString('latin1'));
    };
    // A single 'timeout' listener: settles the keep-alive case with whatever arrived, and only
    // errors when nothing arrived at all.
    socket.setTimeout(1000, () => finish(chunks.length ? null : new Error('raw socket timed out')));
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      socket.setTimeout(300); // reset the idle window; the listener above stays put
    });
    socket.on('error', finish);
    socket.on('close', () => finish());
  });
}

before(async () => {
  logs = [];
  clock = 1_000_000;
  server = http.createServer((req, res) => { res.end('ok'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  installHttpClientErrorLogging([{ id: 't', server }], {
    log: (line) => logs.push(line),
    now: () => clock,
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('a raw-LF header yields a 400, one log line, and per-code per-window throttling', async () => {
  const bad = 'POST /x HTTP/1.1\r\nHost: a\r\nX-CTM-Restart-Requester: example pid=1 tty=not a tty\nno-tty\r\n\r\n';

  const first = await sendRaw(bad);
  assert.match(first, /^HTTP\/1\.1 400 Bad Request/);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[http\] clientError code=HPE_CR_EXPECTED bytes=\d+ remote=127\.0\.0\.1$/);

  const second = await sendRaw(bad);
  assert.match(second, /^HTTP\/1\.1 400 Bad Request/);
  assert.equal(logs.length, 1, 'a repeat within the window must not log again');

  clock += 60_001;
  const third = await sendRaw(bad);
  assert.match(third, /^HTTP\/1\.1 400 Bad Request/);
  assert.equal(logs.length, 2, 'past the window the same code logs again');
  assert.match(logs[1], /^\[http\] clientError code=HPE_CR_EXPECTED bytes=\d+ remote=127\.0\.0\.1$/);
});

test('a different rejection code logs its own line within the same window', async () => {
  const prior = logs.length;
  const response = await sendRaw('GARBAGE\r\n\r\n');
  assert.match(response, /^HTTP\/1\.1 400 Bad Request/);
  assert.equal(logs.length, prior + 1);
  assert.match(logs[logs.length - 1], /^\[http\] clientError code=HPE_INVALID_METHOD bytes=\d+ remote=127\.0\.0\.1$/);
});

test('ECONNRESET destroys the socket without writing or logging', () => {
  let destroyed = false;
  const fakeSocket = {
    writable: true,
    destroy() { destroyed = true; },
    end() { throw new Error('must not write'); },
  };
  const prior = logs.length;
  server.emit('clientError', Object.assign(new Error('reset'), { code: 'ECONNRESET' }), fakeSocket);
  assert.equal(destroyed, true);
  assert.equal(logs.length, prior);
});

test('a non-writable socket is destroyed without writing or logging', () => {
  let destroyed = false;
  const fakeSocket = {
    writable: false,
    destroy() { destroyed = true; },
    end() { throw new Error('must not write'); },
  };
  const prior = logs.length;
  server.emit('clientError', Object.assign(new Error('closed'), { code: 'HPE_INVALID_METHOD' }), fakeSocket);
  assert.equal(destroyed, true);
  assert.equal(logs.length, prior);
});

test('a well-formed request still gets 200 ok and logs nothing', async () => {
  const prior = logs.length;
  const response = await sendRaw('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
  assert.match(response, /^HTTP\/1\.1 200 /);
  assert.match(response, /\r\n\r\nok$/);
  assert.equal(logs.length, prior);
});
