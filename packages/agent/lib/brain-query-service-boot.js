'use strict';

const { startApiSnapshotPublisher } = require('./api-snapshot-store');
const { setSharedBrainReadPoolClient } = require('./brain-read-pool-client');

// The brain query service boot step, extracted from agent.js so it can be
// driven directly by a test.
//
// The shared read client is set BEFORE start() and is never closed here. A
// failed start() is logged and recorded; the slots retry lazily on the next
// request. Only close() (_closed = true, shared client nulled) makes the outage
// permanent, and this module never calls it — the pool-start failure must not
// disable every brain read route for the life of the process.
//
// The snapshot publisher never rejects on a refresh failure, so a slow
// first snapshot only marks the snapshot `degraded`; it cannot abort boot.
async function startBrainQueryService({
  client,
  startPublisher = startApiSnapshotPublisher,
  setShared = setSharedBrainReadPoolClient,
  log = console.error,
  op = null,
} = {}) {
  if (!client) throw new Error('startBrainQueryService requires client');
  setShared(client);
  let started = false;
  let error = null;
  try {
    await client.start();
    op?.end({ ok: true });
    started = true;
  } catch (err) {
    error = err;
    op?.end({ ok: false, error: err });
    log(`[memda] Brain query service start failed; slots retry with backoff: ${err.message}`);
  }
  const snapshot = await startPublisher(client);
  return { started, error, snapshot };
}

module.exports = { startBrainQueryService };
