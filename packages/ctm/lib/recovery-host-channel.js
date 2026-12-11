'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { encodeFrame, createFrameDecoder, FLOOR_VERSION, PROTOCOL_VERSION } = require('./host-control-protocol');
const { hostRegistryDir, socketFallbackRoot } = require('./host-registry');
const { sameProcess } = require('./surviving-owner-recovery');

// A private channel before manager publication. Discovery never seizes the old
// controller. Only a bootstrap that has proved the previous controller absent
// may ask for controller=true; all messages remain on this exact socket.
async function openRecoveryHostChannel({ dataDir, record, expectedHost, sampleProcess, controller = false, bootId, timeoutMs = 3000 }) {
  const before = await sampleProcess(record.pid);
  if (!sameProcess(before, expectedHost) || before.uid !== process.getuid?.()) throw new Error(`recovery host incarnation mismatch (state=${before.state}, birthMatch=${before.birth === expectedHost.birth}, uidMatch=${before.uid === process.getuid?.()})`);
  const socket = record.socketPath;
  if (!path.isAbsolute(socket)) throw new Error('invalid recovery socket');
  const parent = path.dirname(socket);
  const roots = await Promise.all([hostRegistryDir(dataDir), socketFallbackRoot()].map(async (root) => {
    try { return await fs.promises.realpath(root); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }));
  const canonicalParent = await fs.promises.realpath(parent);
  if (!roots.includes(canonicalParent)) throw new Error('unconfined recovery socket');
  const directory = await fs.promises.lstat(parent), stat = await fs.promises.lstat(socket);
  if (directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) || !stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error('unsafe recovery socket');
  const conn = net.createConnection(socket);
  const waiters = new Set();
  let failure = null;
  function fail(error) { failure = error; for (const item of waiters) item.finish(error); }
  const decoder = createFrameDecoder({ onFrame: (frame) => {
    for (const waiter of [...waiters]) if (waiter.match(frame)) waiter.finish(null, frame);
  }, onError: fail });
  conn.on('data', (data) => decoder.push(data));
  conn.on('error', fail);
  conn.on('close', () => fail(new Error('recovery socket closed')));
  function request(frame, match, deadline = timeoutMs) {
    if (failure || conn.destroyed) return Promise.reject(failure || new Error('recovery socket closed'));
    return new Promise((resolve, reject) => {
      const waiter = { match, finish(error, reply) { clearTimeout(timer); waiters.delete(waiter); error ? reject(error) : resolve(reply); } };
      const timer = setTimeout(() => waiter.finish(new Error('recovery socket request timed out')), deadline);
      waiters.add(waiter);
      conn.write(encodeFrame(frame), (error) => { if (error) waiter.finish(error); });
    });
  }
  const hello = { type: 'hello', serverBootId: bootId || 'recovery-probe', connectionRole: controller ? 'controller' : 'probe', lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION };
  try {
    const state = await request(hello, (frame) => frame.type === 'state');
    const after = await sampleProcess(record.pid);
    if (!sameProcess(after, expectedHost) || state.floorVersion !== FLOOR_VERSION || !Array.isArray(state.sessions)) throw new Error('recovery host changed during dial');
    return { state, request, close: () => conn.destroy(), refresh: () => request(hello, (frame) => frame.type === 'state') };
  } catch (error) { conn.destroy(); throw error; }
}

module.exports = { openRecoveryHostChannel };
