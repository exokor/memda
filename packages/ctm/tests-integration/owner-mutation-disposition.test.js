'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { dispatchOwnerMutation } = require('../lib/owner-mutation-disposition');
const { recordRuntimeApprovalRequested } = require('../lib/runtime-approval-recorder');

test('owner client observes ignored async mutation failures without hiding them from awaited callers', async () => {
  const client = require('../db-owner-client');
  const failure = new Error('owner worker timed out');
  const detachedErrors = [];

  client.configureOwnerMutations(
    async () => { throw failure; },
    { onDetachedError: (error, action) => detachedErrors.push({ error, action }) },
  );
  try {
    const ignored = client.setSetting('ignored-owner-write', true);
    ignored.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(detachedErrors, [{ error: failure, action: 'setSetting' }]);
    await assert.rejects(client.setSetting('awaited-owner-write', true), failure);
  } finally {
    client.configureOwnerMutations(null);
  }
});

test('owner client applies per-action dispatch options', async () => {
  const client = require('../db-owner-client');
  const requests = [];
  // timeoutMs: 0 is the DB-owner client's own disabling value (lib/db-owner-worker-client.js:802-803
  // reads it through _durationMs, :810 arms no timer at 0); its production default is
  // DEFAULT_REQUEST_TIMEOUT_MS = 30_000 (:128). The dispatcher here is a stub, so no timer runs either
  // way — the value must simply be a real, forwarded one.
  client.configureOwnerMutations(
    async (action, args, dispatchOptions) => {
      requests.push({ action, args, dispatchOptions });
      return { ok: true };
    },
    { actionOptions: { saveImage: { priority: 'urgent', timeoutMs: 0 } } },
  );
  try {
    await client.saveImage(0, Buffer.from('x'), 'x.png', 'image/png');
    assert.deepEqual(requests[0].dispatchOptions, { priority: 'urgent', timeoutMs: 0 });
  } finally {
    client.configureOwnerMutations(null);
  }
});

test('owner mutation disposition returns an owner-worker result instead of discarding it', async () => {
  const result = dispatchOwnerMutation({
    setSetting: async (key, value) => ({ key, value, persisted: true }),
  }, 'setSetting', ['item6', 'enabled']);

  assert.deepEqual(await result, { key: 'item6', value: 'enabled', persisted: true });
});

test('runtime approval request waits for an owner event before persisting sourceEventId', async () => {
  const calls = [];
  const db = {
    async appendRuntimeEvent(payload) {
      calls.push({ method: 'appendRuntimeEvent', payload });
      await Promise.resolve();
      return { eventId: 'owner-event-42' };
    },
    async upsertRuntimeApproval(payload) {
      calls.push({ method: 'upsertRuntimeApproval', payload });
      return { ...payload, persisted: true };
    },
  };

  const result = await recordRuntimeApprovalRequested(db, {
    approvalId: 'approval-item6',
    ctmSessionId: 'session-item6',
    prompt: 'npm test',
  });

  assert.equal(result.event.eventId, 'owner-event-42');
  assert.equal(result.record.sourceEventId, 'owner-event-42');
  assert.deepEqual(calls.map((call) => call.method), [
    'appendRuntimeEvent',
    'upsertRuntimeApproval',
    'appendRuntimeEvent',
  ]);
  assert.equal(calls[1].payload.sourceEventId, 'owner-event-42');
  assert.equal(calls[2].payload.type, 'canonical_ui_event');
  assert.equal(calls[2].payload.payload.event.type, 'approval.requested');
  assert.equal(calls[2].payload.payload.event.source, 'ctm-control');
  assert.equal(calls[2].payload.payload.event.fidelity, 'runtime');
});
