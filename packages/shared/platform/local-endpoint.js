'use strict';

// The local
// control endpoint and its mutual challenge/response handshake.
//
// POSIX: a Unix socket at a host-resolved path, protected by file modes, with no handshake.
// win32: a named pipe \\.\pipe\memda-<32 hex>, protected by an in-band HMAC-SHA256 challenge keyed
// by a 32-byte secret that is recorded only inside the private root.
//
// Node core only. The framing is the same wire format as packages/ctm/lib/host-control-
// protocol.js (4-byte little-endian length prefix + UTF-8 JSON body); it is reproduced here because
// this seam module may require nothing outside node: builtins.

const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const nodeFs = require('node:fs');

const PIPE_PREFIX = '\\\\.\\pipe\\memda-';
const PREAUTH_MAX_BYTES = 4096; // the largest handshake frame is under 200 bytes
const MAX_FRAME_BYTES = 8 * 1024 * 1024; // host-control-protocol.js MAX_FRAME_BYTES
// The existing control deadline (packages/ctm/lib/host-control-protocol.js HANDOFF_DEADLINE_MS),
// reused as a bound and not derived from a measurement.
const HANDOFF_DEADLINE_MS = 10_000;

function seamError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function createFrameDecoder({ onFrame, onError, maxFrameBytes = MAX_FRAME_BYTES } = {}) {
  let buf = Buffer.alloc(0);
  let errored = false;
  return {
    push(chunk) {
      if (errored) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      for (;;) {
        if (buf.length < 4) return;
        const len = buf.readUInt32LE(0);
        if (!Number.isFinite(len) || len < 0 || len > maxFrameBytes) {
          errored = true;
          onError(new Error(`control frame exceeds max size (${len} > ${maxFrameBytes})`));
          return;
        }
        if (buf.length < 4 + len) return; // wait for more bytes
        const body = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        let msg;
        try {
          msg = JSON.parse(body.toString('utf8'));
        } catch (error) {
          errored = true;
          onError(error);
          return;
        }
        onFrame(msg);
        if (errored) return;
      }
    },
    fail() { errored = true; },
  };
}

function mac(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest();
}

function macEquals(secret, text, hex) {
  let candidate;
  try {
    candidate = Buffer.from(String(hex), 'hex');
  } catch {
    return false; // expected: a peer that sent a non-hex mac is simply wrong
  }
  if (candidate.length !== 32) return false;
  return crypto.timingSafeEqual(mac(secret, text), candidate);
}

function destroyQuietly(socket) {
  try {
    socket.destroy();
  } catch {
    // expected: the socket is already gone
  }
}

// Resolve on the first frame `onFrame` returns true for; reject ENDPOINT_AUTH on a deadline, a
// socket error/close, a malformed stream, or more than `maxBytes` bytes before completion.
function waitForFrames(socket, { deadlineMs, maxBytes, onFrame }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let received = 0;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (error) {
        destroyQuietly(socket);
        reject(error);
        return;
      }
      resolve();
    };
    const decoder = createFrameDecoder({
      onFrame: (frame) => {
        let done;
        try {
          done = onFrame(frame);
        } catch (error) {
          settle(error.code ? error : seamError('ENDPOINT_AUTH', String(error && error.message)));
          return;
        }
        if (done === true) settle(null);
      },
      onError: () => settle(seamError('ENDPOINT_AUTH', 'malformed handshake frame')),
    });
    const onData = (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        settle(seamError('ENDPOINT_AUTH', 'handshake input exceeded PREAUTH_MAX_BYTES'));
        return;
      }
      decoder.push(chunk);
    };
    const onError = () => settle(seamError('ENDPOINT_AUTH', 'control socket failed'));
    const onClose = () => settle(seamError('ENDPOINT_AUTH', 'control socket closed'));
    const timer = setTimeout(() => settle(seamError('ENDPOINT_AUTH', `no handshake within ${deadlineMs} ms`)), deadlineMs);
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

// The control address for a host.
//   POSIX : { kind: 'unix', address: socketPath }
//   win32 : { kind: 'pipe', address: '\\\\.\\pipe\\memda-' + id, id, secretHex }
function createEndpoint({ socketPath, platform = process.platform, randomBytes = crypto.randomBytes } = {}) {
  if (platform !== 'win32') return { kind: 'unix', address: socketPath };
  const id = randomBytes(16).toString('hex');
  return { kind: 'pipe', address: `${PIPE_PREFIX}${id}`, id, secretHex: randomBytes(32).toString('hex') };
}

// Rebuild an endpoint from a host registry record. A record with no `endpoint` field is a POSIX
// record written before this change.
function endpointFromRecord(record) {
  if (record && record.endpoint) return record.endpoint;
  return { kind: 'unix', address: record && record.socketPath };
}

function listenOn(server, address) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.removeListener('listening', onListening); reject(error); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(address);
  });
}

// Listen. 'unix': today's sequence in workers/secure-control-listener.js (mkdir 0700, unlink,
// listen, chmod 0600). 'pipe': server.listen(address) only — there is no socket file to create,
// and a failed listen (EADDRINUSE) is fatal for a pipe.
async function listenEndpoint(server, endpoint, { fs = nodeFs } = {}) {
  if (endpoint.kind === 'pipe') {
    await listenOn(server, endpoint.address);
    return;
  }
  const dir = path.dirname(endpoint.address);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  try {
    fs.unlinkSync(endpoint.address);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await listenOn(server, endpoint.address);
  fs.chmodSync(endpoint.address, 0o600);
}

function waitForConnect(socket, endpoint, deadlineMs) {
  return new Promise((resolve, reject) => {
    const settle = (error) => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (error) {
        destroyQuietly(socket);
        reject(error);
        return;
      }
      resolve();
    };
    const onConnect = () => settle(null);
    const onError = (error) => {
      // A pipe disappears with its owner, so a missing name means the host is gone; there is
      // no socket file to stat and no `ps -o lstart=` identity check to run.
      if (endpoint.kind === 'pipe' && error.code === 'ENOENT') {
        settle(seamError('ENDPOINT_GONE', `no control endpoint at ${endpoint.address}`));
        return;
      }
      settle(error);
    };
    const timer = setTimeout(() => settle(seamError('ENDPOINT_GONE', `no control endpoint within ${deadlineMs} ms`)), deadlineMs);
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

// Connect. 'unix': net.createConnection(address). 'pipe': the same call, then the handshake.
async function connectEndpoint(endpoint, { deadlineMs = HANDOFF_DEADLINE_MS, randomBytes = crypto.randomBytes } = {}) {
  const socket = net.createConnection(endpoint.address);
  await waitForConnect(socket, endpoint, deadlineMs);
  if (endpoint.kind === 'pipe') await clientHandshake(socket, endpoint.secretHex, { deadlineMs, randomBytes });
  return socket;
}

// Server side of the mutual challenge: a nonce, then the client's response, then our proof. Anything
// else — another first frame, a bad mac, an over-long preamble, or a deadline — destroys the socket
// with no reason sent back.
async function serverHandshake(socket, secretHex, { deadlineMs = HANDOFF_DEADLINE_MS, randomBytes = crypto.randomBytes } = {}) {
  const secret = Buffer.from(String(secretHex), 'hex');
  const nonce = randomBytes(16).toString('hex');
  socket.write(encodeFrame({ t: 'auth-challenge', v: 1, nonce }));
  await waitForFrames(socket, {
    deadlineMs,
    maxBytes: PREAUTH_MAX_BYTES,
    onFrame: (frame) => {
      if (!frame || frame.t !== 'auth-response' || frame.v !== 1 || typeof frame.nonce !== 'string') {
        throw seamError('ENDPOINT_AUTH', 'unexpected first frame');
      }
      if (!macEquals(secret, `c2s|${nonce}`, frame.mac)) throw seamError('ENDPOINT_AUTH', 'bad challenge response');
      socket.write(encodeFrame({ t: 'auth-ok', v: 1, mac: mac(secret, `s2c|${frame.nonce}`).toString('hex') }));
      return true;
    },
  });
}

// Client side: answer the challenge, then verify the server proved it knows the same secret.
async function clientHandshake(socket, secretHex, { deadlineMs = HANDOFF_DEADLINE_MS, randomBytes = crypto.randomBytes } = {}) {
  const secret = Buffer.from(String(secretHex), 'hex');
  let clientNonce = null;
  await waitForFrames(socket, {
    deadlineMs,
    maxBytes: PREAUTH_MAX_BYTES,
    onFrame: (frame) => {
      if (!frame || frame.v !== 1) throw seamError('ENDPOINT_AUTH', 'unexpected handshake frame');
      if (frame.t === 'auth-challenge') {
        clientNonce = randomBytes(16).toString('hex');
        socket.write(encodeFrame({
          t: 'auth-response',
          v: 1,
          nonce: clientNonce,
          mac: mac(secret, `c2s|${frame.nonce}`).toString('hex'),
        }));
        return false;
      }
      if (frame.t === 'auth-ok' && clientNonce !== null) {
        if (!macEquals(secret, `s2c|${clientNonce}`, frame.mac)) throw seamError('ENDPOINT_AUTH', 'server proof was wrong');
        return true;
      }
      throw seamError('ENDPOINT_AUTH', 'unexpected handshake frame');
    },
  });
}

module.exports = {
  PIPE_PREFIX,
  PREAUTH_MAX_BYTES,
  HANDOFF_DEADLINE_MS,
  MAX_FRAME_BYTES,
  encodeFrame,
  createFrameDecoder,
  createEndpoint,
  endpointFromRecord,
  listenEndpoint,
  connectEndpoint,
  serverHandshake,
  clientHandshake,
};
