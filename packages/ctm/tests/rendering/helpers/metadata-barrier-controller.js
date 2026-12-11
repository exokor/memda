'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_MESSAGE_BYTES = 64 * 1024;

function safeTraceEvent(event) {
  const safe = { phase: /^[a-z-]{1,80}$/.test(event.phase) ? event.phase : 'control-event', order: event.order };
  for (const key of ['processId', 'fileSize', 'sequence']) {
    if (Number.isFinite(event[key])) safe[key] = event[key];
  }
  for (const key of ['bulkServiceEnabled', 'shouldRun', 'rowExists', 'pending', 'completed']) {
    if (typeof event[key] === 'boolean') safe[key] = event[key];
  }
  if (['server', 'decoder'].includes(event.role)) safe.role = event.role;
  if (event.error) safe.error = true;
  if (event.result && typeof event.result === 'object') {
    safe.result = {};
    for (const key of ['updated', 'checked', 'live', 'cold', 'sourceErrors']) {
      if (Number.isFinite(event.result[key])) safe.result[key] = event.result[key];
    }
    if (/^[a-z_]{1,80}$/.test(event.result.skipped || '')) safe.result.skipped = event.result.skipped;
  }
  return safe;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {}); // expected: teardown may reject a deferred before its caller resumes; the original promise stays rejected
  return { promise, resolve, reject };
}

// Shared framing only; all traffic stays on the fixture-owned Unix socket.
function readMessages(socket, onMessage, onFailure) {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffered += chunk;
    if (Buffer.byteLength(buffered) > MAX_MESSAGE_BYTES) {
      onFailure(new Error('Metadata barrier control message exceeds limit'));
      socket.destroy();
      return;
    }
    let newline;
    while ((newline = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      try { onMessage(JSON.parse(line)); }
      catch (error) { onFailure(error); socket.destroy(); return; }
    }
  });
  socket.on('error', onFailure);
}

function writeMessage(socket, message) {
  const line = JSON.stringify(message) + '\n';
  if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) throw new Error('Metadata barrier control message exceeds limit');
  if (socket.destroyed) throw new Error('Metadata barrier control disconnected');
  socket.write(line);
}

async function startMetadataBarrier(expectedDataDir) {
  if (!path.isAbsolute(expectedDataDir)) throw new Error('Metadata fixture requires an absolute isolated data directory');
  const directory = fs.realpathSync(fs.mkdtempSync('/tmp/mb-'));
  const socketPath = path.join(directory, 'control.sock');
  const nonceHomeDir = path.join(directory, 'home');
  const logicalPath = path.join(directory, 'metadata-held.jsonl');
  const archivePath = `${logicalPath}.zst`;
  const nonce = crypto.randomBytes(32).toString('hex');
  const agentId = crypto.randomUUID();
  fs.mkdirSync(nonceHomeDir);
  const configPath = path.join(directory, 'config.json');
  const config = { nonce, socketPath, logicalPath, archivePath, agentId, nonceHomeDir, expectedDataDir: path.resolve(expectedDataDir) };
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  const sockets = new Map();
  const trace = [];
  const signals = new Map();
  const requests = new Map();
  let nextRequest = 0;
  let failure = null;
  let closing = false;
  let released = false;
  const fail = (error) => {
    if (closing) return;
    failure = error;
    for (const waiter of signals.values()) waiter.reject(error);
    for (const waiter of requests.values()) waiter.reject(error);
  };
  const record = (phase, details = {}) => {
    const event = { phase, ...details, order: trace.length };
    trace.push(event);
    console.log(`[metadata-barrier] ${JSON.stringify(safeTraceEvent(event))}`);
    signals.get(phase)?.resolve(event);
    return event;
  };
  const server = net.createServer((socket) => {
    let role = '';
    sockets.set(socket, role);
    readMessages(socket, (message) => {
      if (message.nonce !== nonce) throw new Error('Metadata barrier nonce mismatch');
      if (!role) {
        if (message.type !== 'hello' || !['server', 'decoder'].includes(message.role)) throw new Error('Metadata barrier role invalid');
        role = message.role;
        sockets.set(socket, role);
        record(`${role}-connected`);
        if (role === 'decoder' && released) writeMessage(socket, { nonce, type: 'release' });
        return;
      }
      if (message.type === 'response' && role === 'server') {
        const request = requests.get(message.id);
        if (!request) throw new Error('Uncorrelated metadata barrier response');
        requests.delete(message.id);
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.result);
      } else if (message.type === 'event' && typeof message.phase === 'string') {
        record(message.phase, { role, ...(message.details || {}) });
      } else throw new Error('Unexpected metadata barrier control message');
    }, fail);
    socket.on('close', () => {
      sockets.delete(socket);
      if (!closing && role === 'server') fail(new Error('Metadata fixture server disconnected'));
    });
  });
  server.on('error', fail);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const wait = (phase) => {
    if (failure) return Promise.reject(failure);
    const prior = trace.find(event => event.phase === phase);
    if (prior) return Promise.resolve(prior);
    if (!signals.has(phase)) signals.set(phase, deferred());
    return signals.get(phase).promise;
  };
  const command = async (name) => {
    await wait('registered');
    if (failure) throw failure;
    const socket = [...sockets].find(([, role]) => role === 'server')?.[0];
    if (!socket) throw new Error('Metadata fixture server is not connected');
    const id = ++nextRequest;
    const pending = deferred();
    requests.set(id, pending);
    record({ seed: 'seed-command', startJob: 'start-job-command', inspect: 'inspect-command' }[name] || 'control-command');
    try { writeMessage(socket, { nonce, type: 'command', id, command: name }); }
    catch (error) { requests.delete(id); pending.reject(error); }
    return pending.promise;
  };
  const release = () => {
    released = true;
    record('release-command');
    for (const [socket, role] of sockets) {
      if (role === 'decoder' && !socket.destroyed) writeMessage(socket, { nonce, type: 'release' });
    }
  };
  return {
    config, configPath, directory, trace, mark: record, wait,
    diagnosticTrace: () => trace.map(safeTraceEvent),
    seed: () => command('seed'), startJob: () => command('startJob'), inspect: () => command('inspect'),
    held: () => Promise.race([
      wait('decoder-held'),
      wait('job-completed').then(event => {
        throw new Error(`Metadata job completed before decoder-held: ${JSON.stringify(safeTraceEvent(event))}`);
      }),
    ]), release,
    completed: async () => {
      const event = await wait('job-completed');
      if (event.error) throw new Error(event.error);
      return event.result;
    },
    close: async () => {
      release();
      closing = true;
      for (const socket of sockets.keys()) socket.destroy();
      for (const waiter of requests.values()) waiter.reject(new Error('Metadata fixture closed'));
      for (const waiter of signals.values()) waiter.reject(new Error('Metadata fixture closed'));
      requests.clear();
      signals.clear();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (path.dirname(directory) !== fs.realpathSync('/tmp') || !path.basename(directory).startsWith('mb-')) {
        throw new Error('Refusing metadata fixture cleanup outside its owned directory');
      }
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

module.exports = { startMetadataBarrier, readMessages, writeMessage };
