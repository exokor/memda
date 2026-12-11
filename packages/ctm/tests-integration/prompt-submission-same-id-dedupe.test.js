'use strict';

// The client's same-id re-transmit is only safe because the box already
// replays the FIRST verdict for an identical (namespace, clientMessageId) instead of delivering
// the prompt twice. This pins that contract against the REAL receipt store on a cloned temp DB,
// so a future change to `lib/remote-command-store.js` / `lib/remote-command-coordinator.js`
// breaks loudly rather than silently double-delivering.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('../tests/helpers/temp-db');
const dbModule = require('../db');
const remoteCommandStore = require('../lib/remote-command-store');
const { createRemoteCommandCoordinator } = require('../lib/remote-command-coordinator');
const { ROOT_PROMPT_ACTION } = require('../lib/remote-command-purpose');

const NAMESPACE = Object.freeze({ instanceId: 'wp2-dedupe-instance', namespaceHash: 'c'.repeat(64) });
const CLIENT_MESSAGE_ID = `remote-v2:${'c'.repeat(64)}`;
const BODY = Object.freeze({ session_id: 'wp2-box-session', text: 'delivered exactly once' });

function buildCoordinator(db) {
  return createRemoteCommandCoordinator({
    reserve: entry => remoteCommandStore.reserveRemoteCommand(db, entry, 10),
    complete: (entry, result) => remoteCommandStore.completeRemoteCommand(db, entry, result, 11),
    markUnknown: (entry, reason) => remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 12),
    lookupLegacyPresence: () => false,
  });
}

test('two identical admissions of one clientMessageId deliver once and replay as duplicate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-same-id-dedupe-'));
  try {
    const db = tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const coordinator = buildCoordinator(db);
    let deliveries = 0;
    const dispatch = async () => {
      deliveries += 1;
      return { ok: true, status: 'accepted', clientMessageId: CLIENT_MESSAGE_ID };
    };
    const frame = () => ({
      id: CLIENT_MESSAGE_ID, type: ROOT_PROMPT_ACTION, version: 1, body: BODY,
    });
    const authorize = async () => ({ ok: true });

    const first = await coordinator.execute({ namespace: NAMESPACE, message: frame(), authorize, dispatch });
    const second = await coordinator.execute({ namespace: NAMESPACE, message: frame(), authorize, dispatch });

    assert.equal(first.ok, true);
    assert.equal(deliveries, 1, 'the identical frame is admitted exactly once');
    assert.equal(Object.hasOwn(first, 'duplicate'), false, 'the first admission is not a replay');
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true, 'the re-transmit replays the first verdict');
    assert.equal(deliveries, 1, 'the re-transmit never reaches the delivery path');

    // A DIFFERENT payload under the same id is a conflict, never a silent second delivery
    // (lib/remote-command-coordinator.js: conflict -> 409 remote_command_conflict).
    const conflicting = await coordinator.execute({
      namespace: NAMESPACE,
      message: { id: CLIENT_MESSAGE_ID, type: ROOT_PROMPT_ACTION, version: 1, body: { session_id: 'wp2-box-session', text: 'a different prompt' } },
      authorize,
      dispatch,
    });
    assert.equal(conflicting.ok, false);
    assert.equal(conflicting.code, 'remote_command_conflict');
    assert.equal(deliveries, 1);
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best effort: the clone is discarded */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
