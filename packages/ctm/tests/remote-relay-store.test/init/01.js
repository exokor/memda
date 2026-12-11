'use strict';
const S = require('../state');
const rootDelivery = require('../parts/01-root-delivery');
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


// The full submitted-prompt text, durable in a
// sibling table (ctm_remote_submission_text) so a blocked/failed/
// needs_attention submission can always be resent byte-identical — before
// this, only text_hash + text_preview (240-char, whitespace-collapsed) were
// stored, so any multi-line or >240-char prompt could never be safely
// auto-redelivered.








{ const __split_t = require('@memda/shared/db-migration-runner'); S.createMigrationRunner = __split_t.createMigrationRunner; S.pragmaVersionStore = __split_t.pragmaVersionStore; }
{ const __split_t = require('../../../lib/migrations/v47-remote-command-receipts'); S.migrateToV47 = __split_t.migrateToV47; }
S.remoteRelayStore = require('../../../lib/remote-relay-store');
S.remoteCommandStore = require('../../../lib/remote-command-store');
{ const __split_t = require('../../../lib/remote-command-coordinator'); S.createRemoteCommandCoordinator = __split_t.createRemoteCommandCoordinator; }
{ const __split_t = require('../../../lib/remote-command-runtime'); S.createRemoteCommandRuntime = __split_t.createRemoteCommandRuntime; }
S.remoteCommandQueries = require('../../../lib/remote-command-queries');
{ const __split_t = require('../../../lib/read-pool-client'); S.createReadPoolClient = __split_t.createReadPoolClient; }
S.instanceIdentityAccess = require('../../../lib/instance-identity-access');
{ const __split_t = require('../../../lib/remote-command-context'); S.deriveRemoteCommandNamespace = __split_t.deriveRemoteCommandNamespace; }
{ const __split_t = require('../../../lib/remote-command-purpose'); S.ROOT_DELIVERY_ACTION = __split_t.ROOT_DELIVERY_ACTION; }
{ const __split_t = require('../../../lib/root-delivery-selection'); S.selectRootDeliveryAttempt = __split_t.selectRootDeliveryAttempt; S.selectRootDeliveryRecovery = __split_t.selectRootDeliveryRecovery; }
{ const __split_t = require('../../../lib/root-prompt-admission'); S.createRootPromptAdmission = __split_t.createRootPromptAdmission; S.getCommittedRootAdmission = __split_t.getCommittedRootAdmission; }
{ const __split_t = require('../../../lib/root-delivery-runtime'); S.createRootDeliveryRuntime = __split_t.createRootDeliveryRuntime; S.getRootDeliveryPermit = __split_t.getRootDeliveryPermit; S.beginRootDeliveryWrite = __split_t.beginRootDeliveryWrite; S.isRootDeliveryWriteCurrent = __split_t.isRootDeliveryWriteCurrent; S.finishRootDeliveryWrite = __split_t.finishRootDeliveryWrite; S.getRootDeliveryJobLifetime = __split_t.getRootDeliveryJobLifetime; S.isRootDeliveryJobLifetimeCurrent = __split_t.isRootDeliveryJobLifetimeCurrent; }
S.rootDeliveryRuntime = require('../../../lib/root-delivery-runtime');
S.submissionAck = require('../../../lib/submission-ack');
S.rootPromptIntent = require('../../../lib/root-prompt-intent');
S.rootJobQueries = require('../../../lib/root-job-queries');
S.remoteSubmissionObserver = require('../../../lib/remote-submission-observer');
S.remoteTerminalTarget = require('../../../lib/remote-terminal-target');
{ const __split_t = require('../../../lib/remote-terminal-target'); S.captureRemoteTerminalTarget = __split_t.captureRemoteTerminalTarget; }
{ const __split_t = require('../../../lib/root-terminal-input-gateway'); S.createRootTerminalInputGateway = __split_t.createRootTerminalInputGateway; }
{ const __split_t = require('../../../lib/root-prompt-flow'); S.createRootPromptFlow = __split_t.createRootPromptFlow; }
{ const __split_t = require('../../../lib/auth-context'); S.resolveAuthContext = __split_t.resolveAuthContext; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
S.promptSubmissionContract = require('../../../lib/prompt-submission-contract');
S.agentSessionKernel = require('../../../lib/agent-session-kernel');
{ const __split_t = require('../../../lib/remote-command-purpose'); S.ROOT_PROMPT_ACTION = __split_t.ROOT_PROMPT_ACTION; }
{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }

S.migrationLog = { warn() {}, error() {}, log() {} };

S.dbHandle = null;

test.after(() => {
  if (S.dbHandle) { S.dbHandle.close(); S.dbHandle = null; }
});

test('upsert with text stores the full text, retrievable via getSubmissionText', () => {
  S.dbHandle = new Database(':memory:');
  S.remoteRelayStore.ensureRemoteRelaySchema(S.dbHandle);

  const fullText = 'a\nb\nc\nd\ne';
  S.remoteRelayStore.upsertRemoteSubmission(S.dbHandle, {
    messageId: 'msg-full',
    sessionId: 'sess-1',
    messageType: 'web.submit_prompt',
    text: fullText,
    status: 'blocked',
    result: { reason: 'session_input_in_flight' },
    createdAt: 1000,
  }, 1000);

  assert.strictEqual(S.remoteRelayStore.getSubmissionText(S.dbHandle, 'msg-full'), fullText);
});

test('listUndeliveredRetryableSubmissions returns text_full for a row with stored text', () => {
  assert.ok(S.dbHandle, 'requires the db from the previous test');
  const rows = S.remoteRelayStore.listUndeliveredRetryableSubmissions(S.dbHandle, 'sess-1', {
    reasons: ['session_input_in_flight'],
  });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].text_full, 'a\nb\nc\nd\ne');
});

test('readonly submission list bounds and honors exact messageIds, and invalid filters fail closed', () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'created-proof-target', sessionId: 'created-proof-session', messageType: 'web.submit_prompt',
      text: 'target', status: 'received', createdAt: 100,
    }, 100);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'newer-unrelated-row', sessionId: 'created-proof-session', messageType: 'web.submit_prompt',
      text: 'unrelated', status: 'received', createdAt: 200,
    }, 200);
    assert.deepEqual(S.remoteRelayStore.listRemoteSubmissionsReadonly(db, {
      sessionId: 'created-proof-session', messageIds: ['created-proof-target'], limit: 1,
    }).map((row) => row.message_id), ['created-proof-target'],
    'exact ID filtering precedes the one-row bound, independent of a newer unrelated row');
    assert.deepEqual(S.remoteRelayStore.listRemoteSubmissionsReadonly(db, {
      sessionId: 'created-proof-session', messageIds: ['created-proof-target', 'created-proof-target'], limit: 2,
    }).map((row) => row.message_id), ['created-proof-target'], 'duplicate filter IDs stay bounded and return unique rows');
    for (const messageIds of [[], [''], ['not trimmed '], ['unsafe\nvalue'], ['x'.repeat(161)], ['\ud800'],
      Array.from({ length: 201 }, (_, index) => `id-${index}`), null, 'created-proof-target']) {
      assert.deepEqual(S.remoteRelayStore.listRemoteSubmissionsReadonly(db, {
        sessionId: 'created-proof-session', messageIds, limit: 1,
      }), [], 'present but invalid or empty filters never fall back to a broader session listing');
    }
  } finally { db.close(); }
});

test('legacy retry exclusion omits Root rows at SQL selection while preserving ordinary phone rows', () => {
  assert.ok(S.dbHandle, 'requires the db from the previous test');
  S.remoteRelayStore.upsertRemoteSubmission(S.dbHandle, {
    messageId: 'msg-phone-retry', sessionId: 'sess-1', messageType: 'session.send_message',
    text: 'ordinary phone reply', status: 'blocked', result: { reason: 'session_input_in_flight' }, createdAt: 1500,
  }, 1500);
  const legacy = S.remoteRelayStore.listUndeliveredRetryableSubmissions(S.dbHandle, 'sess-1', {
    reasons: ['session_input_in_flight'],
  });
  assert.ok(legacy.some(row => row.message_type === 'web.submit_prompt'),
    'the optional exclusion remains off for existing callers');
  const rootExcluded = S.remoteRelayStore.listUndeliveredRetryableSubmissions(S.dbHandle, 'sess-1', {
    reasons: ['session_input_in_flight'], excludeWebSubmitPrompt: true,
  });
  assert.deepEqual(rootExcluded.map(row => row.message_id), ['msg-phone-retry']);
  assert.equal(rootExcluded[0].text_full, 'ordinary phone reply');
});

test('a row upserted without text yields text_full === null (legacy row, no sibling row)', () => {
  assert.ok(S.dbHandle, 'requires the db from the previous test');
  S.remoteRelayStore.upsertRemoteSubmission(S.dbHandle, {
    messageId: 'msg-legacy',
    sessionId: 'sess-1',
    messageType: 'web.submit_prompt',
    // no `text` field at all -- mirrors a legacy row.
    textPreview: 'legacy preview',
    status: 'blocked',
    result: { reason: 'session_input_in_flight' },
    createdAt: 2000,
  }, 2000);

  assert.strictEqual(S.remoteRelayStore.getSubmissionText(S.dbHandle, 'msg-legacy'), null);

  const rows = S.remoteRelayStore.listUndeliveredRetryableSubmissions(S.dbHandle, 'sess-1', {
    reasons: ['session_input_in_flight'],
  });
  const legacyRow = rows.find((r) => r.message_id === 'msg-legacy');
  assert.ok(legacyRow, 'legacy row must still be returned');
  assert.strictEqual(legacyRow.text_full, null);
});

test('updateRemoteSubmission-style re-upsert never rewrites the stored text', () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'msg-stable',
      sessionId: 'sess-2',
      messageType: 'web.submit_prompt',
      text: 'original text',
      status: 'blocked',
      createdAt: 1000,
    }, 1000);

    // A later re-upsert with the SAME messageId but different text (e.g. a
    // caller re-driving delivery) must not overwrite the originally stored
    // text -- the text row is written once, at first-insert time only.
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'msg-stable',
      sessionId: 'sess-2',
      messageType: 'web.submit_prompt',
      text: 'a different later text',
      status: 'needs_attention',
      createdAt: 1000,
    }, 5000);

    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'msg-stable'), 'original text');
  } finally {
    db.close();
  }
});

test('ON DELETE CASCADE removes the text row when the submission row is deleted (foreign_keys=ON)', () => {
  const db = new Database(':memory:');
  try {
    // SQLite enforces FKs per-connection, opt-in -- exercise the cascade with
    // the pragma explicitly ON, matching a real writable handle's posture.
    db.pragma('foreign_keys = ON');
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'msg-cascade',
      sessionId: 'sess-cascade',
      messageType: 'web.submit_prompt',
      text: 'delete me via cascade',
      status: 'blocked',
      createdAt: 1000,
    }, 1000);
    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'msg-cascade'), 'delete me via cascade');

    db.prepare('DELETE FROM ctm_remote_submissions WHERE message_id = ?').run('msg-cascade');

    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'msg-cascade'), null,
      'the text row must be cascade-deleted when its parent submission row is deleted');
    assert.strictEqual(
      db.prepare('SELECT COUNT(*) AS n FROM ctm_remote_submission_text WHERE message_id = ?').get('msg-cascade').n,
      0,
    );
  } finally {
    db.close();
  }
});

test('with foreign_keys OFF (the pragma left at its SQLite default), the store still behaves the same for normal read/write paths', () => {
  const db = new Database(':memory:');
  try {
    // No `db.pragma('foreign_keys = ON')` here -- SQLite defaults it OFF.
    // The store itself must not depend on the pragma for correct behavior;
    // only the cascade-on-delete guarantee (covered above) needs it ON.
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'msg-no-fk',
      sessionId: 'sess-no-fk',
      messageType: 'web.submit_prompt',
      text: 'still works without the pragma',
      status: 'blocked',
      createdAt: 1000,
    }, 1000);
    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'msg-no-fk'), 'still works without the pragma');
  } finally {
    db.close();
  }
});

test('pruneSubmissionText deletes text rows for sent-class statuses past the retention window, and only those', () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    const now = 1_900_000_000_000;
    const oldSent = now - (8 * 24 * 3600 * 1000);
    const recentSent = now - 1000;
    const oldBlocked = now - (8 * 24 * 3600 * 1000);

    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'sent-old',
      sessionId: 'sess-3',
      messageType: 'web.submit_prompt',
      text: 'old sent text',
      status: 'accepted_by_terminal',
      createdAt: oldSent,
    }, oldSent);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'sent-recent',
      sessionId: 'sess-3',
      messageType: 'web.submit_prompt',
      text: 'recent sent text',
      status: 'response_started',
      createdAt: recentSent,
    }, recentSent);
    S.remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: 'blocked-old',
      sessionId: 'sess-3',
      messageType: 'web.submit_prompt',
      text: 'old blocked text',
      status: 'blocked',
      createdAt: oldBlocked,
    }, oldBlocked);

    const pruned = S.remoteRelayStore.pruneSubmissionText(db, { nowMs: now });
    assert.strictEqual(pruned, 1, 'only the old SENT-class row is eligible');
    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'sent-old'), null);
    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'sent-recent'), 'recent sent text');
    assert.strictEqual(S.remoteRelayStore.getSubmissionText(db, 'blocked-old'), 'old blocked text');
  } finally {
    db.close();
  }
});

test('the new functions are exported for server.js', () => {
  assert.strictEqual(typeof S.remoteRelayStore.getSubmissionText, 'function');
  assert.strictEqual(typeof S.remoteRelayStore.pruneSubmissionText, 'function');
});

S.namespaceHash = 'a'.repeat(64);
S.payloadHash = 'b'.repeat(64);

test('remote command keys and payload hashes are canonical, bounded, and reject unsafe values', () => {
  assert.equal(S.remoteCommandStore.remoteCommandReceiptId(S.namespaceHash, 'command-1'),
    `remote-v2:${require('node:crypto').createHash('sha256').update(JSON.stringify([S.namespaceHash, 'command-1'])).digest('hex')}`);
  assert.equal(S.remoteCommandStore.remoteCommandPayloadHash({ z: [1, 'é'], a: { y: true, x: null } }),
    S.remoteCommandStore.remoteCommandPayloadHash({ a: { x: null, y: true }, z: [1, 'é'] }));
  assert.notEqual(S.remoteCommandStore.remoteCommandPayloadHash([1, 2]), S.remoteCommandStore.remoteCommandPayloadHash([2, 1]));
  assert.notEqual(S.remoteCommandStore.remoteCommandPayloadHash({ value: 1 }), S.remoteCommandStore.remoteCommandPayloadHash({ value: '1' }));
  const cyclic = {}; cyclic.self = cyclic;
  let tooDeep = null;
  for (let i = 0; i < 66; i += 1) tooDeep = { nested: tooDeep };
  for (const body of [
    cyclic, tooDeep, { value: Number.NaN }, { value: undefined },
    { value: () => {} }, { value: Symbol('hidden') }, new Date(), 'x'.repeat(256 * 1024 + 1),
    Object.defineProperty({}, Symbol('key'), { value: 'x', enumerable: true }),
  ]) {
    assert.throws(() => S.remoteCommandStore.remoteCommandPayloadHash(body), { code: 'CTM_REMOTE_COMMAND_INVALID' });
  }
  const invalidDb = new Database(':memory:');
  try {
    for (const invalid of [
      rootDelivery.commandEntry({ namespaceHash: 'A'.repeat(64) }),
      rootDelivery.commandEntry({ payloadHash: 'short' }),
      rootDelivery.commandEntry({ commandId: '' }),
      rootDelivery.commandEntry({ commandId: 'bad\ncommand' }),
      rootDelivery.commandEntry({ instanceId: '' }),
      rootDelivery.commandEntry({ action: 'a'.repeat(129) }),
      rootDelivery.commandEntry({ sessionId: 7 }),
      rootDelivery.commandEntry({ claimNonce: '' }),
    ]) {
      assert.throws(() => S.remoteCommandStore.reserveRemoteCommand(invalidDb, invalid, 1),
        { code: 'CTM_REMOTE_COMMAND_INVALID' });
    }
  } finally {
    invalidDb.close();
  }
});

test('v47 receipt migration runs through the shared migration runner with a fixture version store', () => {
  const db = new Database(':memory:');
  try {
    const { result, versionStore } = rootDelivery.migrateRemoteCommandTestDb(db);
    assert.deepEqual(result.applied, [47]);
    assert.equal(versionStore.get(db), 47);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('ctm_remote_command_receipts'), { name: 'ctm_remote_command_receipts' });
    assert.deepEqual(db.pragma('table_info(ctm_remote_command_receipts)').map((column) => column.name), [
      'receipt_id', 'namespace_hash', 'command_id', 'instance_id', 'action', 'session_id',
      'payload_hash', 'claim_nonce', 'state', 'result_json', 'reason', 'created_at', 'updated_at',
    ]);
  } finally {
    db.close();
  }
});

test('v47 receipt migration rolls back DDL when its schema-version stamp fails', () => {
  const db = new Database(':memory:');
  const failure = new Error('fixture version stamp failure');
  let logged = false;
  try {
    assert.throws(() => S.migrateToV47({
      getDb: () => db,
      setSchemaVersion: (version) => {
        S.pragmaVersionStore().set(db, version);
        throw failure;
      },
      log: { log() { logged = true; } },
    }), (error) => error === failure);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('ctm_remote_command_receipts').count, 0);
    assert.equal(db.pragma('user_version', { simple: true }), 0);
    assert.equal(logged, false);
  } finally {
    db.close();
  }
});

test('remote command payload hashing stops shared-DAG expansion at the UTF-8 byte budget', () => {
  const dag = rootDelivery.guardedSharedDag();
  let error = null;
  try { S.remoteCommandStore.remoteCommandPayloadHash(dag.value); } catch (caught) { error = caught; }
  assert.equal(error?.code, 'CTM_REMOTE_COMMAND_INVALID');
  assert.ok(dag.leafVisits() <= 4, `budget must stop before the proxy sentinel, visits=${dag.leafVisits()}`);

  const exact = { value: `${'é'.repeat(131_065)}\n` };
  const over = { value: `${'é'.repeat(131_066)}\n` };
  assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), 256 * 1024);
  assert.equal(typeof S.remoteCommandStore.remoteCommandPayloadHash(exact), 'string');
  assert.throws(() => S.remoteCommandStore.remoteCommandPayloadHash(over), { code: 'CTM_REMOTE_COMMAND_INVALID' });
  const unordered = { b: 'é\n', a: 1 };
  const reordered = { a: 1, b: 'é\n' };
  assert.equal(S.remoteCommandStore.remoteCommandPayloadHash(unordered), S.remoteCommandStore.remoteCommandPayloadHash(reordered));
  assert.equal(S.remoteCommandStore.remoteCommandPayloadHash(unordered), require('node:crypto').createHash('sha256')
    .update('{"a":1,"b":"é\\n"}', 'utf8').digest('hex'));
  const sharedLeaf = { value: 'shared' };
  const sharedDag = { left: sharedLeaf, right: sharedLeaf };
  const expandedJson = { left: { value: 'shared' }, right: { value: 'shared' } };
  assert.equal(S.remoteCommandStore.remoteCommandPayloadHash(sharedDag), S.remoteCommandStore.remoteCommandPayloadHash(expandedJson),
    'legal shared noncyclic nodes hash like their fully expanded JSON value');
});

test('remote command completion stops shared-DAG expansion and leaves the reservation unchanged', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const entry = rootDelivery.commandEntry({ commandId: 'budgeted-completion' });
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, entry, 50).acquired, true);
    const before = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(entry.commandId);
    const dag = rootDelivery.guardedSharedDag();
    let error = null;
    try { S.remoteCommandStore.completeRemoteCommand(db, entry, dag.value, 60); } catch (caught) { error = caught; }
    const after = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(entry.commandId);
    assert.deepEqual(after, before);
    assert.equal(error?.code, 'CTM_REMOTE_COMMAND_INVALID');
    assert.ok(dag.leafVisits() <= 4, `budget must stop before the proxy sentinel, visits=${dag.leafVisits()}`);
  } finally {
    db.close();
  }
});

test('remote command completion accepts exactly 240 KiB and rejects one byte over without mutation', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const exactEntry = rootDelivery.commandEntry({ commandId: 'completion-exact-budget' });
    const exactResult = { value: `${'é'.repeat(122_873)}\n` };
    assert.equal(Buffer.byteLength(JSON.stringify(exactResult), 'utf8'), 240 * 1024);
    S.remoteCommandStore.reserveRemoteCommand(db, exactEntry, 50);
    const completed = S.remoteCommandStore.completeRemoteCommand(db, exactEntry, exactResult, 60);
    assert.equal(completed.state, 'completed');
    assert.deepEqual(completed.result, exactResult);

    const overEntry = rootDelivery.commandEntry({ commandId: 'completion-over-budget' });
    const overResult = { value: `${'é'.repeat(122_873)}\na` };
    assert.equal(Buffer.byteLength(JSON.stringify(overResult), 'utf8'), (240 * 1024) + 1);
    S.remoteCommandStore.reserveRemoteCommand(db, overEntry, 70);
    const before = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(overEntry.commandId);
    assert.throws(() => S.remoteCommandStore.completeRemoteCommand(db, overEntry, overResult, 80),
      { code: 'CTM_REMOTE_COMMAND_INVALID' });
    assert.deepEqual(db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(overEntry.commandId), before);
  } finally {
    db.close();
  }
});

test('remote command reservation is one-shot, conflict-safe, immutable on completion, and unknown never reacquires', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const first = S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry(), 10);
    assert.equal(first.state, 'reserved');
    assert.equal(first.acquired, true);
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry(), 11).acquired, false);
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry({ claimNonce: 'claim-2' }), 11).acquired, false);
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry({ namespaceHash: 'c'.repeat(64) }), 12).acquired, true,
      'the same command id in another trusted namespace is independent');
    for (const overrides of [
      { instanceId: 'instance-2' },
      { action: 'session.write' },
      { sessionId: 'sess-1' },
      { payloadHash: 'd'.repeat(64) },
    ]) {
      const result = S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry(overrides), 12);
      assert.equal(result.state, 'conflict');
      assert.equal(result.error, 'remote_command_conflict');
      assert.equal(Object.hasOwn(result, 'result'), false);
      const unchanged = S.remoteCommandStore.getRemoteCommandReceipt(db, rootDelivery.commandEntry());
      assert.equal(unchanged.state, 'reserved');
      assert.equal(unchanged.createdAt, 10);
      assert.equal(unchanged.updatedAt, 10);
    }
    const completed = S.remoteCommandStore.completeRemoteCommand(db, rootDelivery.commandEntry(), { ok: true, answer: 'saved' }, 20);
    assert.equal(completed.state, 'completed');
    assert.deepEqual(completed.result, { ok: true, answer: 'saved' });
    assert.deepEqual(S.remoteCommandStore.completeRemoteCommand(db, rootDelivery.commandEntry(), { ignored: undefined }, 21).result,
      { ok: true, answer: 'saved' }, 'a completed claim always returns its immutable saved result');
    assert.deepEqual(S.remoteCommandStore.completeRemoteCommand(db, rootDelivery.commandEntry(), { ok: false }, 21).result,
      { ok: true, answer: 'saved' });
    assert.equal(S.remoteCommandStore.completeRemoteCommand(db, rootDelivery.commandEntry({ claimNonce: 'claim-2' }), {}, 22).state, 'conflict');
    assert.deepEqual(S.remoteCommandStore.getRemoteCommandReceipt(db, rootDelivery.commandEntry()), {
      receiptId: first.receipt.receiptId,
      namespaceHash: S.namespaceHash,
      commandId: 'command-1',
      instanceId: 'instance-1',
      action: 'session.read',
      sessionId: '',
      payloadHash: S.payloadHash,
      claimNonce: 'claim-1',
      state: 'completed',
      result: { ok: true, answer: 'saved' },
      reason: '',
      createdAt: 10,
      updatedAt: 20,
    });
  } finally {
    db.close();
  }
});

test('remote command unknown and missing-key transitions fail closed and preserve row bytes on invalid completion', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const entry = rootDelivery.commandEntry({ commandId: 'unknown-command' });
    assert.equal(S.remoteCommandStore.completeRemoteCommand(db, entry, { ok: true }, 1).state, 'not_found');
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, entry, 2).acquired, true);
    assert.equal(S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 3).state, 'unknown');
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(db, entry, 4).acquired, false);
    assert.equal(S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 5).state, 'unknown');
    assert.throws(() => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'raw failure detail', 6),
      { code: 'CTM_REMOTE_COMMAND_INVALID' });
    const before = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(entry.commandId);
    const cyclicResult = {}; cyclicResult.self = cyclicResult;
    assert.throws(() => S.remoteCommandStore.completeRemoteCommand(db, entry, cyclicResult, 7),
      { code: 'CTM_REMOTE_COMMAND_INVALID' });
    assert.throws(() => S.remoteCommandStore.completeRemoteCommand(db, entry, { body: 'x'.repeat(241 * 1024) }, 7),
      { code: 'CTM_REMOTE_COMMAND_INVALID' });
    assert.deepEqual(db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?').get(entry.commandId), before);
    assert.equal(S.remoteCommandStore.completeRemoteCommand(db, entry, { ok: true }, 8).state, 'completed');
    assert.equal(S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 9).state, 'completed');
  } finally {
    db.close();
  }
});

test('unknown receipts only strengthen to reconciliation_required and cannot complete after poisoning', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const entry = rootDelivery.commandEntry({ commandId: 'monotonic-poison' });
    S.remoteCommandStore.reserveRemoteCommand(db, entry, 10);
    S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 20);
    const transient = S.remoteCommandStore.getRemoteCommandReceipt(db, entry);
    const upgraded = S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'reconciliation_required', 30);
    assert.equal(upgraded.receipt.reason, 'reconciliation_required');
    assert.equal(upgraded.receipt.updatedAt, 30);
    assert.equal(upgraded.receipt.claimNonce, transient.claimNonce);
    for (const reason of ['dispatch_unresolved', 'completion_unavailable', 'reconciliation_required']) {
      S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 40);
    }
    const poisoned = S.remoteCommandStore.getRemoteCommandReceipt(db, entry);
    assert.equal(poisoned.reason, 'reconciliation_required');
    assert.equal(poisoned.updatedAt, 30, 'idempotent and weaker markers leave the row byte-for-byte unchanged');
    const denied = S.remoteCommandStore.completeRemoteCommand(db, entry, { private: 'must stay private' }, 50);
    assert.equal(denied.state, 'unknown');
    assert.equal(denied.receipt.reason, 'reconciliation_required');
    assert.equal(denied.receipt.updatedAt, 30);
    assert.equal(denied.receipt.result, null);
    assert.equal(S.remoteCommandStore.getRemoteCommandReceipt(db, entry).state, 'unknown');
    assert.equal(S.remoteCommandStore.completeRemoteCommand(db, rootDelivery.commandEntry({ ...entry, claimNonce: 'wrong' }), {}, 60).state, 'conflict');
    assert.equal(S.remoteCommandStore.markRemoteCommandUnknown(db, rootDelivery.commandEntry({ ...entry, claimNonce: 'wrong' }), 'reconciliation_required', 60).state, 'conflict');
    assert.equal(S.remoteCommandStore.markRemoteCommandUnknown(db, rootDelivery.commandEntry({ ...entry, action: 'session.write' }), 'reconciliation_required', 60).state, 'conflict');
    assert.deepEqual(S.remoteCommandStore.getRemoteCommandReceipt(db, entry), poisoned);

    const ordinary = rootDelivery.commandEntry({ commandId: 'ordinary-unknown' });
    S.remoteCommandStore.reserveRemoteCommand(db, ordinary, 70);
    S.remoteCommandStore.markRemoteCommandUnknown(db, ordinary, 'dispatch_unresolved', 71);
    const recovered = S.remoteCommandStore.completeRemoteCommand(db, ordinary, { ok: true }, 72);
    assert.equal(recovered.state, 'completed', 'nonlegacy unknown recovery remains supported');
    assert.deepEqual(recovered.result, { ok: true });
  } finally {
    db.close();
  }
});

test('legacy ambiguity is durably poisoned in SQLite and later clean reads cannot resume proof', async () => {
  for (const [label, legacyValue, rejects] of [
    ['present', true, false],
    ['nonboolean', 'false', false],
    ['read failure', false, true],
  ]) {
    const db = new Database(':memory:');
    try {
      rootDelivery.migrateRemoteCommandTestDb(db);
      const request = rootDelivery.commandRequest({
        message: { id: `poison-${label.replaceAll(' ', '-')}`, type: 'session.activate', version: 1,
          body: { session_id: 'persisted-session', pending_text: 'private', pending_message_id: 'child' } },
      });
      const entry = {
        namespaceHash: S.namespaceHash, commandId: request.message.id, instanceId: request.namespace.instanceId,
        action: request.message.type, sessionId: request.message.body.session_id,
        payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(request.message.body), claimNonce: `old-${label}`,
      };
      S.remoteCommandStore.reserveRemoteCommand(db, entry, 10);
      S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 11);
      let reads = 0;
      let proofs = 0;
      let dispatches = 0;
      const coordinator = S.createRemoteCommandCoordinator({
        reserve: async (e) => S.remoteCommandStore.reserveRemoteCommand(db, e, 12),
        complete: async (e, result) => S.remoteCommandStore.completeRemoteCommand(db, e, result, 13),
        markUnknown: async (e, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, e, reason, 14),
        lookupLegacyPresence: async () => {
          reads += 1;
          if (reads === 1 && rejects) throw new Error('private lookup detail');
          return reads === 1 ? legacyValue : false;
        },
      });
      const execute = () => coordinator.execute({ ...request,
        dispatch: async () => { dispatches += 1; return { ok: true }; },
        reconcile: async () => { proofs += 1; return { recovered: true }; },
      });
      const first = await execute();
      assert.equal(first.code, 'remote_command_unresolved', label);
      const persisted = S.remoteCommandStore.getRemoteCommandReceipt(db, entry);
      assert.equal(persisted.state, 'unknown', label);
      assert.equal(persisted.reason, 'reconciliation_required', label);
      assert.equal(persisted.claimNonce, entry.claimNonce, label);
      assert.equal(reads, 1, label);
      const second = await execute();
      assert.equal(second.code, 'remote_command_unresolved', label);
      assert.equal(reads, 1, `${label}: poisoned retry does not read legacy presence`);
      assert.equal(proofs, 0, `${label}: no child proof occurs`);
      assert.equal(dispatches, 0, `${label}: no effect dispatch occurs`);
      assert.equal(db.prepare('SELECT state, reason FROM ctm_remote_command_receipts WHERE command_id = ?')
        .get(entry.commandId).reason, 'reconciliation_required', label);
    } finally {
      db.close();
    }
  }
});

test('a held SQLite proof cannot complete after another handle poisons its parent', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-held-poison-'));
  const dbPath = path.join(tempDir, 'commands.db');
  const db = new Database(dbPath);
  const otherDb = new Database(dbPath);
  const entered = rootDelivery.deferred();
  const release = rootDelivery.deferred();
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const request = rootDelivery.commandRequest({
      message: { id: 'held-proof-parent', type: 'session.activate', version: 1,
        body: { session_id: 'held-session', pending_text: 'private', pending_message_id: 'held-child' } },
    });
    const entry = {
      namespaceHash: S.namespaceHash, commandId: request.message.id, instanceId: request.namespace.instanceId,
      action: request.message.type, sessionId: request.message.body.session_id,
      payloadHash: S.remoteCommandStore.remoteCommandPayloadHash(request.message.body), claimNonce: 'held-original-nonce',
    };
    S.remoteCommandStore.reserveRemoteCommand(db, entry, 100);
    S.remoteCommandStore.markRemoteCommandUnknown(db, entry, 'dispatch_unresolved', 101);
    let reads = 0;
    let proofs = 0;
    let dispatches = 0;
    const coordinator = S.createRemoteCommandCoordinator({
      reserve: async (e) => S.remoteCommandStore.reserveRemoteCommand(db, e, 102),
      complete: async (e, result) => S.remoteCommandStore.completeRemoteCommand(db, e, result, 103),
      markUnknown: async (e, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, e, reason, 104),
      lookupLegacyPresence: async () => { reads += 1; return false; },
    });
    const execute = () => coordinator.execute({ ...request,
      dispatch: async () => { dispatches += 1; return { ok: true }; },
      reconcile: async () => {
        proofs += 1;
        entered.resolve();
        await release.promise;
        return { ok: true, recovered: 'private-child-result' };
      },
    });

    const pending = execute();
    await entered.promise;
    const poisoned = S.remoteCommandStore.markRemoteCommandUnknown(otherDb, entry, 'reconciliation_required', 105);
    assert.equal(poisoned.receipt.reason, 'reconciliation_required');
    release.resolve();
    const first = await pending;
    assert.equal(first.code, 'remote_command_unresolved');
    assert.equal(Object.hasOwn(first, 'result'), false);
    const row = db.prepare('SELECT state, reason, result_json, claim_nonce FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(entry.commandId);
    assert.deepEqual(row, {
      state: 'unknown', reason: 'reconciliation_required', result_json: null, claim_nonce: entry.claimNonce,
    });
    const retry = await execute();
    assert.equal(retry.code, 'remote_command_unresolved');
    assert.equal(reads, 1);
    assert.equal(proofs, 1);
    assert.equal(dispatches, 0);
    assert.deepEqual(db.prepare('SELECT state, reason, result_json FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(entry.commandId), { state: 'unknown', reason: 'reconciliation_required', result_json: null });
  } finally {
    release.resolve();
    otherDb.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('remote command receipt lookup does not create schema on a readonly handle', () => {
  const db = new Database(':memory:');
  try {
    assert.throws(() => S.remoteCommandStore.getRemoteCommandReceipt(db, {
      namespaceHash: S.namespaceHash, commandId: 'missing-table',
    }), /no such table/u);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('ctm_remote_command_receipts').count, 0);
  } finally {
    db.close();
  }
});

test('remote command mutation fails closed and does not create a missing receipt table', () => {
  const db = new Database(':memory:');
  try {
    assert.throws(() => S.remoteCommandStore.reserveRemoteCommand(db, rootDelivery.commandEntry({ commandId: 'no-schema' }), 1),
      /no such table/u);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('ctm_remote_command_receipts').count, 0);
  } finally {
    db.close();
  }
});

test('receipt identities reject ill-formed UTF-16 before SQLite while paired non-BMP identifiers remain valid', () => {
  const db = new Database(':memory:');
  try {
    rootDelivery.migrateRemoteCommandTestDb(db);
    const malformed = rootDelivery.commandEntry({ commandId: `public-${'\uD800'}` });
    assert.throws(() => S.remoteCommandStore.reserveRemoteCommand(db, malformed, 10),
      { code: 'CTM_REMOTE_COMMAND_INVALID' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ctm_remote_command_receipts').get().count, 0,
      'SQLite must never normalize a reserved public identifier into a different string');

    const paired = rootDelivery.commandEntry({ commandId: 'public-\u{1F680}' });
    const reserved = S.remoteCommandStore.reserveRemoteCommand(db, paired, 20);
    assert.equal(reserved.acquired, true);
    const completed = S.remoteCommandStore.completeRemoteCommand(db, paired, { ok: true }, 21);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.receipt.commandId, paired.commandId);
  } finally {
    db.close();
  }
});

test('two SQLite handles sharing a file produce one reservation winner and unknown survives reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-command-'));
  const dbPath = path.join(dir, 'commands.db');
  const firstDb = new Database(dbPath);
  const secondDb = new Database(dbPath);
  try {
    rootDelivery.migrateRemoteCommandTestDb(firstDb);
    const entry = rootDelivery.commandEntry({ commandId: 'shared-command' });
    const first = S.remoteCommandStore.reserveRemoteCommand(firstDb, entry, 10);
    const second = S.remoteCommandStore.reserveRemoteCommand(secondDb, entry, 11);
    assert.deepEqual([first.acquired, second.acquired].sort(), [false, true]);
    S.remoteCommandStore.markRemoteCommandUnknown(firstDb, entry, 'reconciliation_required', 12);
  } finally {
    firstDb.close();
    secondDb.close();
  }
  const reopened = new Database(dbPath);
  try {
    assert.equal(S.remoteCommandStore.reserveRemoteCommand(reopened, rootDelivery.commandEntry({ commandId: 'shared-command' }), 13).state, 'unknown');
  } finally {
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remote command coordinator authorizes before reserving or dispatching', async () => {
  const calls = [];
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: async () => { calls.push('reserve'); return { acquired: false, state: 'reserved' }; },
    complete: async () => { calls.push('complete'); },
    markUnknown: async () => { calls.push('unknown'); },
    lookupLegacyPresence: async () => { calls.push('legacy'); return false; },
  });
  const result = await coordinator.execute({
    namespace: { instanceId: 'instance-1', namespaceHash: S.namespaceHash },
    message: { id: 'command-auth-first', type: 'sessions.list', version: 1, body: {} },
    authorize: async () => { calls.push('authorize'); return { ok: false, code: 'unauthorized', status: 403 }; },
    dispatch: async () => { calls.push('dispatch'); return { ok: true }; },
  });
  assert.equal(result.code, 'unauthorized');
  assert.deepEqual(calls, ['authorize']);
});

test('authorization exceptions fail closed before any reservation access', async () => {
  const calls = [];
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: async () => { calls.push('reserve'); },
    complete: async () => { calls.push('complete'); },
    markUnknown: async () => { calls.push('unknown'); },
    lookupLegacyPresence: async () => { calls.push('legacy'); return false; },
  });
  const result = await coordinator.execute(rootDelivery.commandRequest({ authorize: async () => { throw new Error('private auth failure'); } }));
  assert.equal(result.code, 'remote_command_auth_unavailable');
  assert.equal(result.status, 503);
  assert.deepEqual(calls, []);
});

test('coordinator rejects an ill-formed public command id before receipt callbacks but permits lone surrogates in JSON bodies', async () => {
  const calls = [];
  const fixture = rootDelivery.coordinatorFixture();
  await assert.rejects(() => fixture.coordinator.execute(rootDelivery.commandRequest({
    message: { id: `bad-${'\uD800'}`, type: 'sessions.list', version: 1, body: {} },
    dispatch: async () => { calls.push('dispatch'); return { ok: true }; },
  })), { code: 'CTM_REMOTE_COMMAND_INVALID' });
  assert.equal(fixture.calls.reserve, 0);
  assert.deepEqual(calls, []);

  const bodyFixture = rootDelivery.coordinatorFixture();
  const bodyResult = await bodyFixture.coordinator.execute(rootDelivery.commandRequest({
    message: { id: 'lone-surrogate-body', type: 'session.submit_input', version: 1, body: { text: '\uD800' } },
    dispatch: async (message) => ({ ok: true, text: message.body.text }),
  }));
  assert.equal(bodyResult.result.text, '\uD800');
});

test('server runtime adapter pins real SQLite receipts per principal and dispatches each namespace once', async () => {
  const db = new Database(':memory:');
  try {
    S.remoteRelayStore.ensureRemoteRelaySchema(db);
    rootDelivery.migrateRemoteCommandTestDb(db);
    let effects = 0;
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => db,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        assert.equal(payload.commandId, 'runtime-shared-command');
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 500,
    });
    const request = (principalHash, marker) => runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: principalHash },
      message: {
        id: 'runtime-shared-command', type: 'instance.status', version: 1,
        body: { marker },
      },
      auth: { deviceId: `device-${principalHash[0]}` },
      trustedTransport: { account_id: 'trusted-account', instance_id: 'status-instance', device_id: `device-${principalHash[0]}` },
      authorize: async () => ({ ok: true }),
      handlers: { instanceStatus: (body) => { effects += 1; return { ok: true, marker: body.marker }; } },
    });

    const alphaHash = 'a'.repeat(64);
    const betaHash = 'c'.repeat(64);
    const alphaFirst = await request(alphaHash, 'alpha');
    const alphaReplay = await request(alphaHash, 'alpha');
    const betaFirst = await request(betaHash, 'beta');
    const alphaConflict = await request(alphaHash, 'changed');

    assert.equal(alphaFirst.result.marker, 'alpha');
    assert.equal(Object.hasOwn(alphaFirst, 'duplicate'), false);
    assert.equal(alphaReplay.duplicate, true);
    assert.equal(betaFirst.result.marker, 'beta');
    assert.equal(betaFirst.duplicate, undefined);
    assert.equal(alphaConflict.code, 'remote_command_conflict');
    assert.equal(effects, 2);
    const rows = db.prepare(`
      SELECT namespace_hash, command_id, receipt_id, state
      FROM ctm_remote_command_receipts WHERE command_id = ?
    `).all('runtime-shared-command');
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.state === 'completed' && row.receipt_id.startsWith('remote-v2:')));
  } finally {
    db.close();
  }
});

test('runtime keeps a held command on its original SQLite handle after the current database changes', async () => {
  const originalDb = new Database(':memory:');
  const replacementDb = new Database(':memory:');
  try {
    for (const db of [originalDb, replacementDb]) {
      S.remoteRelayStore.ensureRemoteRelaySchema(db);
      rootDelivery.migrateRemoteCommandTestDb(db);
    }
    let currentDb = originalDb;
    const dispatchEntered = rootDelivery.deferred();
    const releaseDispatch = rootDelivery.deferred();
    let dispatches = 0;
    const runtime = S.createRemoteCommandRuntime({
      getDb: () => currentDb,
      remoteRelayStore: S.remoteRelayStore,
      runReadPoolOp: async (operation, payload) => {
        assert.equal(operation, 'hasLegacyRemoteCommandPresence');
        return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(originalDb, { commandId: payload.commandId });
      },
      getDbPath: () => ':memory:',
      resolveAuthContext: async () => ({ authenticated: true }),
      readDeviceToken: async () => null,
      now: () => 510,
    });
    const pending = runtime.execute({
      namespace: { instanceId: 'boot-instance', namespaceHash: S.namespaceHash },
      message: { id: 'runtime-db-lifetime-held', type: 'instance.status', version: 1, body: {} },
      authorize: async () => ({ ok: true }),
      handlers: { instanceStatus: async () => {
        dispatches += 1;
        dispatchEntered.resolve();
        await releaseDispatch.promise;
        return { ok: true, answer: 'original-db-only' };
      } },
    });
    await dispatchEntered.promise;

    const reserved = originalDb.prepare(`SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?`)
      .get('runtime-db-lifetime-held');
    assert.equal(reserved.state, 'reserved');
    replacementDb.prepare(`INSERT INTO ctm_remote_command_receipts
      (receipt_id, namespace_hash, command_id, instance_id, action, session_id, payload_hash,
       claim_nonce, state, result_json, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reserved.receipt_id, reserved.namespace_hash, reserved.command_id, reserved.instance_id,
        reserved.action, reserved.session_id, reserved.payload_hash, reserved.claim_nonce,
        reserved.state, reserved.result_json, reserved.reason, reserved.created_at, reserved.updated_at);

    currentDb = replacementDb;
    releaseDispatch.resolve();
    const result = await pending;

    assert.equal(dispatches, 1);
    assert.equal(originalDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get('runtime-db-lifetime-held').state, 'reserved');
    assert.equal(replacementDb.prepare('SELECT state FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get('runtime-db-lifetime-held').state, 'reserved', 'replacement receipt must not be completed');
    assert.equal(result.code, 'remote_command_auth_unavailable');
    assert.equal(Object.hasOwn(result, 'result'), false);
  } finally {
    originalDb.close();
    replacementDb.close();
  }
});

test('logical input audit accepts literals and canonical anchored resolves', () => {
  const { logicalReadEntry } = require('../../helpers/logical-read-entry');
  const acorn = require('acorn');
  const parse = source => acorn.parseExpressionAt(source, 0, { ecmaVersion: 2022 });
  const { repoRoot } = require('../../../../../tools/logical-source');
  const { projectDirs } = require('../../../../../tools/lib-repo-layout');
  const ctm = projectDirs(repoRoot()).ctm;
  const pathAliases = new Set(['path']);
  const options = { fromRelPath: 'fixture/init/03.js', testsRepoRel: path.posix.join(ctm, 'tests'), pathAliases,
    joinSegments: (node, aliases) => {
      assert.equal(node.type, 'CallExpression');
      assert.equal(node.callee.object.name, 'path');
      assert.equal(node.callee.property.name, 'join');
      assert.equal(aliases, pathAliases);
      return { segments: ['..', 'lib', 'api', 'remote-sessions.js'], dynamicArgs: [] };
    } };
  assert.equal(logicalReadEntry(parse(JSON.stringify(path.posix.join(ctm, 'lib', 'api', 'remote-sessions.js'))), options),
    '../lib/api/remote-sessions.js');
  const anchored = "path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js')";
  for (const builtin of ['path', 'node:path']) {
    assert.equal(logicalReadEntry(parse(`require('${builtin}').resolve(${anchored})`), options),
      '../lib/api/remote-sessions.js');
  }
});

test('logical input audit rejects counterfeit, dynamic, escaping and extra resolve arguments', () => {
  const { logicalReadEntry } = require('../../helpers/logical-read-entry');
  const acorn = require('acorn');
  const parse = source => acorn.parseExpressionAt(source, 0, { ecmaVersion: 2022 });
  const { repoRoot } = require('../../../../../tools/logical-source');
  const { projectDirs } = require('../../../../../tools/lib-repo-layout');
  const options = { fromRelPath: 'fixture/init/03.js', testsRepoRel: path.posix.join(projectDirs(repoRoot()).ctm, 'tests'),
    pathAliases: new Set(['path']), joinSegments: () => { throw Error('anchor must not be consulted'); } };
  for (const source of ["require('node:fs').resolve(anchor)", "path.resolve(anchor)",
    "require('node:path').resolve(anchor, '/extra')", "require('node:path')['resolve'](anchor)"]) {
    assert.throws(() => logicalReadEntry(parse(source), options), /builtin path\.resolve/);
  }
  const source = parse("require('node:path').resolve(anchor)");
  for (const joined of [null, { segments: ['..', 'lib'], dynamicArgs: ['file'] },
    { segments: ['..', '..', '..', '..', 'etc'], dynamicArgs: [] }]) {
    assert.throws(() => logicalReadEntry(source, { ...options, joinSegments: () => joined }),
      /literal path anchored|outside the repository/);
  }
});

test('logical input ownership validates canonical physical families without accepting extra inputs', (t) => {
  const { logicalInputContract } = require('../../helpers/logical-read-entry');
  const { analyze } = require('../../../../../tools/split-file/analyze');
  const { plan: makePlan } = require('../../../../../tools/split-file/plan');
  const { emitCjs, sha256 } = require('../../../../../tools/split-file/emit-cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logical-input-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'lib/fixture.js', testsRepoRel = 'tests';
  const source = "'use strict';\nconst VALUE = 'fixture';\nfunction run() { return VALUE; }\nmodule.exports = { run };\n";
  const model = analyze(source, { entry, kind: 'cjs' });
  const planned = makePlan(model, { entry, layoutDir: 'lib/fixture', target: 1000, cap: 1500, sourceSha256: sha256(source) });
  assert.deepEqual(planned.refusals, []);
  const planPath = 'lint/split-plans/lib-fixture.json';
  const manifestPath = 'lint/split-manifests/lib-fixture.js.json';
  const rawPlan = JSON.stringify(planned, null, 2) + '\n';
  const emitted = emitCjs({ source, model, plan: planned, planPath, planSha256: sha256(rawPlan) });
  const write = (relative, text) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), text);
  };
  for (const [relative, text] of emitted.files) write(relative, text);
  write(planPath, rawPlan);
  const rawManifest = JSON.stringify(emitted.manifest, null, 2) + '\n';
  write(manifestPath, rawManifest);
  write('lib/plain.js', 'module.exports = {};\n');
  const reader = path.join(root, 'tests/reader.js');
  const targets = new Set(['../lib/fixture.js', '../lib/plain.js']);
  const contract = () => logicalInputContract({ root, testsRepoRel, logicalTargets: targets });
  const declare = inputs => write('tests/reader.js', '// @test-inputs: ' + inputs + '\n');
  declare('../lib/fixture.js ../lib/fixture/ ../lib/plain.js');
  const expected = [...emitted.files.keys(), 'lib/plain.js'].map(file => path.posix.relative(testsRepoRel, file)).sort();
  assert.deepEqual(contract().declaredOf(reader), [...targets].sort());
  assert.deepEqual(contract().physicalOf(reader), expected);
  declare('../lib/plain.js');
  assert.deepEqual(contract().declaredOf(reader), ['../lib/plain.js'], 'an unsplit or legacy entry declaration retains its logical identity');
  assert.deepEqual(contract().physicalOf(reader), ['../lib/plain.js']);
  declare('../lib/fixture.js');
  assert.deepEqual(contract().declaredOf(reader), ['../lib/fixture.js'], 'a pre-existing split entry retains its declaration identity');
  assert.deepEqual(contract().physicalOf(reader), ['../lib/fixture.js']);
  const logicalGraph = { readEdges: new Map(), readReverse: new Map() };
  const readerRel = 'tests/reader.js';
  require('../../../../../tools/test-impact-graph-logical').expandLogicalReadEdges(logicalGraph,
    [{ relPath: readerRel }], { [readerRel]: { logicalReads: [entry] } }, root);
  assert.deepEqual([...logicalGraph.readEdges.get(readerRel)].sort(), [...emitted.files.keys()].sort(),
    'canonical logical read edges retain every physical member independently of optional directory metadata');
  for (const declarations of ['../lib/fixture/', '../lib/fixture.js ../lib/**',
    '../lib/fixture.js ../lib/fixture-other/', '../lib/fixture.js ../lib/unrelated.js',
    '../lib/fixture.js ../lib/fixture.js', '../../../escape.js']) {
    declare(declarations);
    assert.throws(() => contract().declaredOf(reader), /extra declaration|accompany|duplicate|inside the repository/);
  }
  declare('../lib/fixture.js ../lib/fixture/');
  write('lib/fixture/orphan.txt', 'not a manifest member');
  assert.throws(() => contract().physicalOf(reader), /orphan or unrelated/);
  fs.unlinkSync(path.join(root, 'lib/fixture/orphan.txt'));
  write(planPath, rawPlan + '\n');
  assert.throws(contract, /bind the current plan/);
  write(planPath, rawPlan);
  for (const files of [emitted.manifest.files.slice(1), [...emitted.manifest.files, emitted.manifest.files[1]]]) {
    write(manifestPath, JSON.stringify({ ...emitted.manifest, files }));
    assert.throws(contract, /exactly the ordered planned members/);
  }
  write(manifestPath, rawManifest);
  const member = emitted.manifest.files[1];
  fs.unlinkSync(path.join(root, member));
  assert.throws(contract, /ENOENT/);
  write(member, emitted.files.get(member));
  write('lint/split-manifests/foreign.js.json', JSON.stringify({ entry: 'lib/foreign.js', files: [member] }));
  assert.throws(contract, /unique logical owner/);
  fs.unlinkSync(path.join(root, 'lint/split-manifests/foreign.js.json'));
});
