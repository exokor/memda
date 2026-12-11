'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createPromptPurgePeerAdapter } = require('../lib/prompt-purge-peer-adapter');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

test('peer purge probes evidence, sends content-free generations, and persists verified ACKs', async () => {
  const requests = [];
  const acks = [];
  const env = {
    CTM_INSTANCE_ID: 'primary-a',
    CTM_SYNC_PEER_TOKEN: 'secret-token',
    CTM_SYNC_PEERS: JSON.stringify([{ instanceId: 'peer-b', url: 'https://peer-b.test' }]),
  };
  const fetch = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith('/api/sync/manifest')) {
      return response(200, {
        ok: true,
        instanceId: 'peer-b',
        promptPurgeSync: { generationAware: true, purgeAck: true, revocableEncryption: true },
      });
    }
    const body = JSON.parse(options.body);
    assert.equal(body.sourceInstanceId, 'primary-a');
    assert.equal(body.jobId, 'opaque-job');
    assert.deepEqual(body.sessions, [{ sessionId: 'session-1', contentGeneration: 3 }]);
    assert.equal(Object.hasOwn(body, 'closure'), false);
    return response(200, {
      ok: true,
      verified: true,
      sessionGenerations: { 'session-1': 3 },
    });
  };
  const dbWorker = async (op, payload) => {
    if (op === 'recordPromptPurgePeerAck') {
      acks.push(payload);
      return { ok: true };
    }
    if (op === 'listPromptPurgePeerAcks') {
      return [{
        peerInstanceHash: crypto.createHash('sha256').update('peer-b').digest('base64url'),
        contentGeneration: 3,
        phase: 'verified',
      }];
    }
    throw new Error(`unexpected op ${op}`);
  };
  const adapter = createPromptPurgePeerAdapter({ env, fetch, dbWorker });

  assert.deepEqual(await adapter.capabilities(), [{
    instanceId: 'peer-b',
    online: true,
    generationAware: true,
    purgeAck: true,
    revocableEncryption: true,
  }]);
  assert.equal((await adapter.purge({ jobId: 'opaque-job', ctmGenerations: { 'session-1': 3 } })).verified, true);
  assert.equal(acks.length, 1);
  assert.equal(acks[0].peerInstanceId, 'peer-b');
  assert.equal((await adapter.verify({ jobId: 'opaque-job', ctmGenerations: { 'session-1': 3 } })).absent, true);
  assert.equal(requests.length, 2);
});

test('offline or unqualified peers fail capability readiness without sending purge', async () => {
  const adapter = createPromptPurgePeerAdapter({
    env: {
      CTM_INSTANCE_ID: 'primary-a',
      CTM_SYNC_PEER_TOKEN: 'secret-token',
      CTM_SYNC_PEERS: 'peer-b=https://peer-b.test',
    },
    fetch: async () => { throw new Error('offline'); },
    dbWorker: async () => [],
  });
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.length, 1);
  assert.equal(capabilities[0].online, false);
  assert.equal(capabilities[0].revocableEncryption, false);
});
