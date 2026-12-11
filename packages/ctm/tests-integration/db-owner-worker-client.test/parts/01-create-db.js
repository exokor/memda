'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');


function createDbOwnerWorkerClient(opts) {
  const client = S.createDbOwnerWorkerClientUntracked(opts);
  // close() nulls client._worker, so record every Worker the moment the client assigns it.
  let current = client._worker;
  if (current) S.trackedWorkers.add(current);
  Object.defineProperty(client, '_worker', {
    configurable: true,
    enumerable: true,
    get() { return current; },
    set(value) { current = value; if (value) S.trackedWorkers.add(value); },
  });
  return client;
}

function commitDeltaPayload(sessionId, mutations = []) {
  const items = mutations.filter((mutation) => mutation.op === 'upsert').map((mutation, index) => ({
    stableKey: `test-worker:${sessionId}:${mutation.sourceEventKey || index}`,
    sessionId,
    turnId: mutation.semanticMessageKey || `turn-${index}`,
    kind: mutation.role === 'user' ? 'user_prompt' : 'assistant_final',
    provenance: mutation.role === 'user' ? 'human' : '',
    text: mutation.text,
    provider: 'memda',
    createdAtMs: Date.parse(mutation.timestamp || '') || index + 1,
    positionKey: String(index).padStart(20, '0'),
    sourceEventKey: mutation.sourceEventKey || `event:${index}`,
  }));
  return {
    sessionId,
    action: 'commitConversationBatchV2',
    args: [{
      items,
      cursor: {
        sourceId: `test-worker:${sessionId}`,
        provider: 'memda',
        sourceFingerprint: 'worker-contract-test',
        byteOffset: mutations.length,
        sourceSize: mutations.length,
        parserVersion: 1,
      },
    }],
  };
}

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete S.__require.cache[S.__require.resolve('../db')];
  return require('../../../db');
}

function withIsolatedSessionEnv(dir) {
  const keys = [
    'HOME',
    'MEMDA_SESSIONS_DIR',
    'MEMDA_DEV_DIR',
    'MEMDA_DATA_DIR',
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = dir;
  process.env.MEMDA_SESSIONS_DIR = path.join(dir, '.memda', 'sessions');
  delete process.env.MEMDA_DEV_DIR;
  delete process.env.MEMDA_DATA_DIR;
  fs.mkdirSync(process.env.MEMDA_SESSIONS_DIR, { recursive: true });
  return () => {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
exports.createDbOwnerWorkerClient = createDbOwnerWorkerClient;
exports.commitDeltaPayload = commitDeltaPayload;
exports.freshDb = freshDb;
exports.withIsolatedSessionEnv = withIsolatedSessionEnv;
