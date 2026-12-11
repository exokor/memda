'use strict';
// The receipt completer. A phone command whose receipt is stuck `reserved`/`unknown` must settle
// from the submission ledger within SETTLE_DEADLINE_MS (45 s) — a replay never answers "unresolved"
// forever, and the boot sweep settles stale receipts with no replay at all.
//
// Everything runs against the REAL coordinator (createRemoteCommandCoordinator) driving the REAL
// receipt store (lib/remote-command-store.js) on a cloned temp DB, so the settle verdict, the
// receipt state, and the outcome stamp are the production ones. That stamp is applied by
// `lib/remote-outcome-stamp.js#stampRemoteOutcome` — the SAME function `lib/remote-command-runtime.js`
// `execute()` calls — rather than by requiring the whole runtime: requiring the runtime pulls
// `lib/remote-relay-protocol.js` → `packages/shared/brand-family.js` into this file's reach and tips the
// test-reach hub ceiling (prefer requiring the settle module/coordinator with
// stubs over the full runtime). The runtime adds nothing the coordinator + stamp do not already prove
// here (auth/scope/audit around the same call), so the stubs stand in for exactly those seams.

const test = require('node:test');
const assert = require('node:assert/strict');

const tempDb = require('../tests/helpers/temp-db');
const remoteCommandStore = require('../lib/remote-command-store');
const remoteRelayStore = require('../lib/remote-relay-store');
const remoteCommandSettle = require('../lib/remote-command-settle');
const { createRemoteCommandCoordinator } = require('../lib/remote-command-coordinator');
const { stampRemoteOutcome } = require('../lib/remote-outcome-stamp');
const { settleStaleRemoteCommandReceipts, settleStaleReceipt } = remoteCommandSettle;
const { ROOT_PROMPT_ACTION } = require('../lib/remote-command-purpose');

const NOW = 1_700_000_000_000;
const NAMESPACE = Object.freeze({ instanceId: 'wp4-completer-instance', namespaceHash: 'a'.repeat(64) });
const SESSION_ID = 'wp4-session';
const SEND_BODY = Object.freeze({ session_id: SESSION_ID, text: 'settle me' });

// The real coordinator, with its store callbacks bound to the temp DB and the settle function /
// submission lookup injected exactly as lib/remote-command-runtime.js#coordinatorFor wires them.
function buildCoordinator(db) {
  return createRemoteCommandCoordinator({
    reserve: (entry) => remoteCommandStore.reserveRemoteCommand(db, entry, NOW),
    complete: (entry, result) => remoteCommandStore.completeRemoteCommand(db, entry, result, NOW),
    markUnknown: (entry, reason) => remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, NOW),
    lookupLegacyPresence: () => false,
    report: () => {},
    settleStaleReceipt: (payload) => settleStaleReceipt(payload),
    lookupSubmission: (commandId) => remoteRelayStore.getRemoteSubmission(db, commandId),
    now: () => NOW,
  });
}

// A phone replay through the coordinator, then the outcome stamp the runtime's execute() applies.
async function replay(coordinator, commandId, { action = 'session.send_message', body = SEND_BODY } = {}) {
  const raw = await coordinator.execute({
    namespace: NAMESPACE,
    message: { id: commandId, type: action, version: 1, body },
    authorize: async () => ({ ok: true }),
    dispatch: async () => { throw new Error('a settled replay must never reach the dispatch path'); },
  });
  return stampRemoteOutcome(raw, { receiptState: raw?.receipt_state });
}

// Pre-write a receipt the way a first POST would, then let the replay see it as `reserved`.
// `createdAt` controls the age the completer measures against NOW.
function seedReservedReceipt(db, { commandId, action = 'session.send_message', body = SEND_BODY, createdAt }) {
  return remoteCommandStore.reserveRemoteCommand(db, {
    namespaceHash: NAMESPACE.namespaceHash,
    commandId,
    instanceId: NAMESPACE.instanceId,
    action,
    sessionId: SESSION_ID,
    payloadHash: remoteCommandStore.remoteCommandPayloadHash(body),
    claimNonce: `claim-${commandId}`,
  }, createdAt);
}

function seedSubmission(db, commandId, status, extra = {}) {
  return remoteRelayStore.upsertRemoteSubmission(db, {
    messageId: commandId, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: SEND_BODY.text, status, ...extra,
  }, NOW - 59_000);
}

function receiptOf(db, commandId) {
  return remoteCommandStore.getRemoteCommandReceipt(db, { namespaceHash: NAMESPACE.namespaceHash, commandId });
}

test('a stale reserved send_message with no submission row settles not_delivered/none and completes', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4a-1';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 60_000 });
    const coordinator = buildCoordinator(db);

    const result = await replay(coordinator, commandId);

    assert.equal(result.ok, false, `not delivered: ${JSON.stringify(result)}`);
    assert.equal(result.result.error, 'not_dispatched');
    assert.equal(result.result.input_effect, 'none');
    assert.equal(result.error, undefined, 'the wrapped result carries the code, not the envelope');
    // Stamp — the same call lib/remote-command-runtime.js#execute() makes.
    assert.equal(result.outcome, 'not_delivered', 'stamped not_delivered');
    assert.equal(result.input_effect, 'none');
    assert.equal(result.reason, 'not_dispatched');
    assert.match(result.message, /Nothing was typed/);
    assert.equal(result.duplicate, true, 'the settled receipt is replayed as a duplicate');
    // The receipt is now terminal.
    assert.equal(receiptOf(db, commandId).state, 'completed');
  });
});

test('a submission stuck at observing settles delivered', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4b-1';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 60_000 });
    seedSubmission(db, commandId, 'observing');
    const coordinator = buildCoordinator(db);

    const result = await replay(coordinator, commandId);

    assert.equal(result.ok, true, `delivered: ${JSON.stringify(result)}`);
    assert.equal(result.result.ok, true);
    assert.equal(result.result.delivered, true);
    assert.equal(result.outcome, 'delivered');
    assert.equal(result.input_effect, 'full');
    assert.equal(receiptOf(db, commandId).state, 'completed');
  });
});

test('a submission at typed_to_pty settles typed_not_sent with a partial effect', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4c-1';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 60_000 });
    seedSubmission(db, commandId, 'typed_to_pty');
    const coordinator = buildCoordinator(db);

    const result = await replay(coordinator, commandId);

    assert.equal(result.ok, false);
    assert.equal(result.result.error, 'typed_not_sent');
    assert.equal(result.result.input_effect, 'partial');
    assert.equal(result.outcome, 'not_delivered');
    assert.equal(result.input_effect, 'partial');
    assert.match(result.message, /Typed into the terminal but not sent/);
    assert.equal(receiptOf(db, commandId).state, 'completed');
  });
});

test('a receipt younger than the 45 s deadline answers pending with retry_after_ms <= 5000', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4d-1';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 10_000 });
    const coordinator = buildCoordinator(db);

    const result = await replay(coordinator, commandId);

    assert.equal(result.ok, false);
    assert.equal(result.code, 'remote_command_unresolved');
    assert.equal(result.status, 503, 'a pending replay is a 503');
    assert.equal(result.outcome, 'pending', 'stamped pending');
    assert.ok(Number.isFinite(result.retry_after_ms) && result.retry_after_ms <= 5000,
      `retry_after_ms <= 5000, got ${result.retry_after_ms}`);
    assert.equal(result.retry_after_ms, 5000, 'min(5000, 45000 - 10000)');
    assert.equal(receiptOf(db, commandId).state, 'reserved', 'a young receipt is left reserved');
  });
});

test('the boot sweep settles a stale receipt with no replay, before the orphan sweep rewrites it', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4e-1';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 60_000 });
    seedSubmission(db, commandId, 'typed_to_pty');

    // The boot order: settle FIRST (reads the true pending status) ...
    const settled = settleStaleRemoteCommandReceipts(db, { olderThanMs: 45_000, now: () => NOW });
    assert.equal(settled.length, 1, 'exactly one stale receipt settled');

    const receipt = receiptOf(db, commandId);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.result.result.error, 'typed_not_sent',
      'settle ran before the orphan sweep, so the true typed_to_pty status was read');
    assert.equal(receipt.result.result.input_effect, 'partial');

    // ... and only THEN the orphan sweep. Its rewrite cannot change the finished receipt.
    remoteRelayStore.expireOrphanedSubmissions(db, { olderThanMs: 45_000, nowMs: NOW });
    assert.equal(receiptOf(db, commandId).result.result.error, 'typed_not_sent',
      'the orphan rewrite never touches an already-completed receipt');
  });
});

test('(split off): the boot sweep settles nothing, and does not throw, when the v47 receipt table is absent', async () => {
  // An explicit CTM_DB_DOMAIN_SPLIT=0 boot never stamps v18, so v47 never creates the table; the
  // unguarded SELECT crashed server/init/05.js (tests-integration/client-diag-under-writer-hold).
  await tempDb.withClonedDb(async (db) => {
    db.exec('DROP TABLE IF EXISTS ctm_remote_command_receipts');
    assert.deepEqual(settleStaleRemoteCommandReceipts(db, { olderThanMs: 45_000, now: () => NOW }), []);
  });
});

test('(order matters): an orphan-swept submission would have settled as restart_mid_command', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4e-2';
    seedReservedReceipt(db, { commandId, createdAt: NOW - 60_000 });
    seedSubmission(db, commandId, 'typed_to_pty');

    // If the orphan sweep ran FIRST, the pending status is destroyed ...
    remoteRelayStore.expireOrphanedSubmissions(db, { olderThanMs: 45_000, nowMs: NOW });
    assert.equal(remoteRelayStore.getRemoteSubmission(db, commandId).status, 'needs_attention');

    // ... and the completer can only fall back to the generic restart verdict.
    const settled = settleStaleRemoteCommandReceipts(db, { olderThanMs: 45_000, now: () => NOW });
    assert.equal(settled.length, 1);
    const receipt = receiptOf(db, commandId);
    assert.equal(receipt.result.result.error, 'restart_mid_command');
    assert.equal(receipt.result.result.input_effect, 'unknown');
  });
});

test('a stuck ROOT_PROMPT receipt is untouched by the replay path and the boot sweep', async () => {
  await tempDb.withClonedDb(async (db) => {
    const commandId = 'phone_ac4f-1';
    const body = Object.freeze({ session_id: SESSION_ID, prompt: 'root prompt' });
    seedReservedReceipt(db, { commandId, action: ROOT_PROMPT_ACTION, body, createdAt: NOW - 60_000 });
    const coordinator = buildCoordinator(db);

    // Replay path: excluded, so it stays the unresolved/pending answer and is not completed.
    const result = await replay(coordinator, commandId, { action: ROOT_PROMPT_ACTION, body });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'remote_command_unresolved');
    assert.equal(result.outcome, 'pending');
    assert.notEqual(receiptOf(db, commandId).state, 'completed', 'the replay never completes a root receipt');

    // Boot sweep: the excluded action is skipped.
    const settled = settleStaleRemoteCommandReceipts(db, { olderThanMs: 45_000, now: () => NOW });
    assert.equal(settled.length, 0, 'no root receipt is settled');
    assert.notEqual(receiptOf(db, commandId).state, 'completed');
  });
});

test('(mixed): the boot sweep settles only the phone receipt, leaving the root receipt alone', async () => {
  await tempDb.withClonedDb(async (db) => {
    const phoneId = 'phone_ac4f-2-phone';
    const rootId = 'phone_ac4f-2-root';
    seedReservedReceipt(db, { commandId: phoneId, createdAt: NOW - 60_000 });
    seedReservedReceipt(db, {
      commandId: rootId, action: ROOT_PROMPT_ACTION,
      body: Object.freeze({ session_id: SESSION_ID, prompt: 'root prompt' }), createdAt: NOW - 60_000,
    });

    const settled = settleStaleRemoteCommandReceipts(db, { olderThanMs: 45_000, now: () => NOW });
    assert.equal(settled.length, 1);
    assert.equal(receiptOf(db, phoneId).state, 'completed');
    assert.notEqual(receiptOf(db, rootId).state, 'completed');
  });
});

// The whole table, exercised on the pure verdict function (no DB): every status the table names,
// plus the "any other phone action" row and the `last_error` registry branch.
test('table: every status maps to its verdict, and any non-send_message action restarts', () => {
  const settle = (status, extra) => settleStaleReceipt({
    action: 'session.send_message', commandId: 'c', submission: status === null ? null : { status, ...extra },
  });

  assert.deepEqual(
    [(settle(null).result), (settle('received').result)].map((r) => [r.error, r.input_effect]),
    [['not_dispatched', 'none'], ['not_dispatched', 'none']],
  );
  assert.deepEqual([settle('typed_to_pty').result.error, settle('enter_sent').result.error],
    ['typed_not_sent', 'typed_not_sent']);
  for (const status of ['observing', 'launched_with_prompt', 'accepted_by_terminal',
    'durable_user_message_seen', 'response_started', 'queued_by_agent']) {
    assert.equal(settle(status).ok, true, `${status} is delivered`);
    assert.equal(settle(status).result.delivered, true);
  }
  // A failed row carries its own code's effect from the registry when specFor knows it ...
  const known = settle('blocked', { last_error: 'provider_unavailable' });
  assert.equal(known.result.error, 'provider_unavailable');
  assert.equal(known.result.input_effect, 'none', 'the registry row owns the effect');
  // ... and falls back to restart_mid_command/unknown when it does not.
  for (const status of ['blocked', 'failed', 'needs_attention']) {
    assert.deepEqual(
      [settle(status, { last_error: 'no_such_code' }).result.error, settle(status).result.input_effect],
      ['restart_mid_command', 'unknown'],
    );
  }
  assert.equal(settle('something_new').result.error, 'restart_mid_command');
  // Any other phone action is never settled from the ledger.
  const other = settleStaleReceipt({ action: 'session.activate', commandId: 'c', submission: { status: 'observing' } });
  assert.equal(other.ok, false);
  assert.equal(other.result.error, 'restart_mid_command');
  assert.equal(other.result.input_effect, 'unknown');
});
