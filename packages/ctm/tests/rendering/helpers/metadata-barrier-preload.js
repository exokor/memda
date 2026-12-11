'use strict';
// @test-inputs: ../../../server.js ../../../lib/session-jobs.js ../../../lib/read-pool-client.js ../../../lib/scheduler.js ../../../lib/session-metadata-read.js ../../../lib/transcript-archive-codec.js ../../../workers/read-pool-worker.js ../../../workers/bulk-read-service-process.js ../../../server/ ../../../workers/read-pool-worker/

// Explicit fixture-only preload. Bulk parents, PTYs and unrelated Node roles do nothing.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Transform } = require('node:stream');
const { isMainThread } = require('node:worker_threads');
const { readMessages, writeMessage } = require('./metadata-barrier-controller');

function installMetadataBarrier() {
  const configPath = process.env.CTM_TEST_METADATA_BARRIER_CONFIG;
  if (!configPath) return;
  const port = Number(process.env.CTM_PORT);
  if (!Number.isInteger(port) || port <= 0 || port === 3456 || port === 3457) return;
  const serverEntry = require.resolve('../../../server.js');
  const workerEntry = require.resolve('../../../workers/read-pool-worker.js');
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const role = entry === serverEntry ? 'server' : entry === workerEntry ? 'decoder' : '';
  if (!role) return;
  if (fs.statSync(configPath).size > 16 * 1024) throw new Error('Metadata fixture config exceeds limit');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!process.env.CTM_DATA_DIR || path.resolve(process.env.CTM_DATA_DIR) !== config.expectedDataDir) return;
  const directory = path.dirname(configPath);
  if (!/^[a-f0-9]{64}$/.test(config.nonce)
    || !['socketPath', 'logicalPath', 'archivePath', 'nonceHomeDir'].every(key => (
      typeof config[key] === 'string' && path.dirname(config[key]) === directory
    ))) throw new Error('Invalid owned metadata fixture config');
  const scope = new AsyncLocalStorage();
  const socket = net.createConnection(config.socketPath);
  const gates = new Set();
  const receipts = new WeakMap();
  let released = false;
  let descriptor = null;
  let dependencies = null;
  let job = null;
  let completed = false;
  let closing = false;
  const send = (message) => {
    if (!socket.destroyed) writeMessage(socket, { nonce: config.nonce, ...message });
  };
  const event = (phase, details = {}) => send({ type: 'event', phase, details });
  send({ type: 'hello', role });
  const cancelGates = (error) => {
    closing = true;
    for (const gate of gates) gate.destroy(error);
  };
  const rowState = () => {
    const row = dependencies?.dbModule.getAgentSession(config.agentId);
    return { rowExists: !!row, fileSize: Number(row?.file_size) || 0 };
  };
  const handleCommand = async (message) => {
    if (message.nonce !== config.nonce) throw new Error('Metadata fixture nonce mismatch');
    if (message.type === 'release' && role === 'decoder') {
      released = true;
      for (const gate of gates) gate.release();
      return;
    }
    if (role !== 'server' || message.type !== 'command') throw new Error('Unexpected metadata fixture command');
    let result;
    if (message.command === 'seed') {
      if (!dependencies || job) throw new Error('Metadata fixture seed is not admitted');
      await dependencies.runDbOwnerOp('persistJsonlReconciliationBatch', {
        childIdentities: [{ id: config.agentId, data: { provider: 'claude', jsonlPath: config.logicalPath, fileSize: 0 } }],
      });
      result = rowState();
      event('fixture-seeded', result);
    } else if (message.command === 'startJob') {
      if (!descriptor || job) throw new Error('Metadata fixture job is not admitted');
      const shouldRun = descriptor.shouldRun();
      result = { started: true, shouldRun };
      send({ type: 'response', id: message.id, result });
      event('job-started', { shouldRun });
      job = scope.run(config.nonce, () => Promise.resolve().then(() => descriptor.run()));
      job.then(value => {
        completed = true;
        event('job-completed', { result: value });
      }, error => {
        completed = true;
        event('job-completed', { error: String(error?.code || error?.message || 'Metadata job failed').slice(0, 240) });
      });
      return;
    } else if (message.command === 'inspect') {
      result = { pending: !!job && !completed, completed, ...rowState() };
    } else throw new Error('Unknown metadata fixture command');
    send({ type: 'response', id: message.id, result });
  };
  readMessages(socket, (message) => {
    void handleCommand(message).catch(error => {
      if (role === 'server' && message.id) send({ type: 'response', id: message.id,
        error: String(error?.code || error?.message || 'Metadata fixture command failed').slice(0, 240) });
      else cancelGates(error);
    });
  }, cancelGates);
  socket.on('close', () => cancelGates(new Error('Metadata barrier control closed')));

  const modulePaths = {
    jobs: require.resolve('../../../lib/session-jobs'),
    client: require.resolve('../../../lib/read-pool-client'),
    scheduler: require.resolve('../../../lib/scheduler'),
    metadata: require.resolve('../../../lib/session-metadata-read'),
    codec: require.resolve('../../../lib/transcript-archive-codec'),
  };
  const wrapped = new Set();
  const originalLoad = Module._load;
  Module._load = function metadataFixtureLoad(request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    const exported = originalLoad.apply(this, arguments);
    if (wrapped.has(resolved)) return exported;
    if (role === 'server' && resolved === modulePaths.scheduler) {
      wrapped.add(resolved);
      exported.Scheduler.prototype.start = function fixtureSchedulerStart() { event('scheduler-start-suppressed'); };
    } else if (role === 'server' && resolved === modulePaths.jobs) {
      wrapped.add(resolved);
      const originalRegister = exported.registerSessionJobs;
      exported.registerSessionJobs = function fixtureRegister(scheduler, deps) {
        const register = scheduler.register;
        scheduler.register = function captureMetadata(candidate) {
          if (candidate.name === 'session-metadata-sync') { descriptor = candidate; dependencies = deps; }
          return register.apply(this, arguments);
        };
        try { return originalRegister.apply(this, arguments); }
        finally {
          scheduler.register = register;
          if (descriptor) event('registered');
        }
      };
    } else if (role === 'server' && resolved === modulePaths.client) {
      wrapped.add(resolved);
      const originalFactory = exported.createReadPoolClient;
      exported.createReadPoolClient = function fixtureClientFactory() {
        const client = originalFactory.apply(this, arguments);
        const requestOp = client.request;
        client.request = function fixtureRequest(op, payload, options) {
          if (op === 'sessionMetadataBatch' && scope.getStore() === config.nonce) {
            event('main-request-observed', { processId: process.pid, bulkServiceEnabled: !!client.getStatus().bulkService });
            return requestOp.call(this, op, { ...payload, homeDir: config.nonceHomeDir }, options);
          }
          return requestOp.apply(this, arguments);
        };
        return client;
      };
    } else if (role === 'decoder' && resolved === modulePaths.metadata) {
      wrapped.add(resolved);
      const originalRead = exported.readSessionMetadataBatch;
      exported.readSessionMetadataBatch = function fixtureMetadataRead(input) {
        if (input.homeDir !== config.nonceHomeDir) return originalRead.apply(this, arguments);
        event('worker-entered', { processId: process.pid });
        return scope.run(config.nonce, () => originalRead.call(this, input));
      };
    } else if (role === 'decoder' && resolved === modulePaths.codec) {
      wrapped.add(resolved);
      const originalDecode = exported.decodeFrame;
      const originalWait = exported.waitForDecodedFrameClose;
      exported.waitForDecodedFrameClose = decoder => receipts.get(decoder) || originalWait(decoder);
      exported.decodeFrame = function fixtureDecode(archivePath, frame) {
        const realDecoder = originalDecode.apply(this, arguments);
        if (scope.getStore() !== config.nonce || archivePath !== config.archivePath || released) return realDecoder;
        event('decoder-started');
        let first = true;
        let held = null;
        let resolveClosed;
        const receipt = new Promise(resolve => { resolveClosed = resolve; });
        const gate = new Transform({
          transform(chunk, encoding, callback) {
            if (!first || released) { this.push(chunk); callback(); return; }
            first = false;
            held = { chunk, callback };
            event('decoder-held');
          },
          destroy(error, callback) {
            const pending = held;
            held = null;
            if (pending) pending.callback(error || new Error('Metadata gate cancelled'));
            realDecoder.unpipe(this);
            realDecoder.destroy(error || undefined);
            originalWait(realDecoder).then(() => {
              callback(error); resolveClosed();
            }, upstreamError => { callback(error || upstreamError); resolveClosed(); });
          },
        });
        gate.release = () => {
          const pending = held;
          held = null;
          if (!pending || gate.destroyed) return;
          event('decoder-released');
          gate.push(pending.chunk);
          pending.callback();
        };
        receipts.set(gate, receipt);
        gates.add(gate);
        gate.once('close', () => gates.delete(gate));
        realDecoder.on('error', error => gate.destroy(error));
        realDecoder.pipe(gate);
        if (closing) gate.destroy(new Error('Metadata barrier control unavailable'));
        return gate;
      };
    }
    return exported;
  };
}

// Node applies --require before a file-backed worker's argv[1] is populated.
// The first main module load provides its exact entry; restore this bootstrap
// hook before installing the normal guarded instrumentation or loading any body.
if (!isMainThread && process.env.CTM_TEST_METADATA_BARRIER_CONFIG && !process.argv[1]) {
  const originalBootstrapLoad = Module._load;
  Module._load = function metadataWorkerBootstrap(request, parent, isMain) {
    if (isMain !== true) return originalBootstrapLoad.apply(this, arguments);
    Module._load = originalBootstrapLoad;
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === require.resolve('../../../workers/read-pool-worker.js')) installMetadataBarrier();
    return originalBootstrapLoad.apply(this, arguments);
  };
} else installMetadataBarrier();
