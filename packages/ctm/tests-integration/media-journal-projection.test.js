'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');
const { createMediaStore } = require('../lib/media-store');
const { createMediaJournal } = require('../lib/media-journal');
const { readMediaStoreRegistryOperation } = require('../lib/media-store-registry');
const { buildMediaStoreOptions } = require('../lib/media-store-options');
const { runExtensionOp } = require('../lib/read-pool-extension-ops');

// The production lookup budget (lib/media-store-options.js), asserted as part of the call shape.
const LOOKUP_TIMEOUT_MS = 10 * 1000;

// A hang guard for a promise that MUST settle — a lookup that never answers (the blocked
// write queue on HEAD) fails the test at this bound instead of hanging the file.
function settleWithin(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hang guard: ${label} did not settle within ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');

function seedDraftSession(db, dir, sessionId) {
  db.getDomainDb('core').prepare('INSERT INTO ctm_sessions (id, provider) VALUES (?, ?)').run(sessionId, 'codex');
  db.addStartupTask(sessionId, sessionId, 'bash', [], dir);
}

function persistedStoreOptions(db, dataDir, bootId) {
  return { dataDir, bootId, projectEntry: entry => db.applyMediaJournalEntry(entry),
    lookupCancelledDraftRequest: (sessionId, requestId) => db.hasTerminalDraftRequestCancellation(sessionId, requestId),
    assertDraftOwner: sessionId => db.assertLocalTerminalDraftOwnerSync(sessionId), scheduleReconcile: fn => setImmediate(fn) };
}

function freshDb(dataDir) {
  const prior = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  const db = require('../db');
  tempDb.cloneDb(dataDir, { name: "task-manager.db", dbModule: db });
  return { db, restore() {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prior === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prior;
  } };
}

test('closing the media store rejects an already registered projection waiter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-projection-close-'));
  const handle = freshDb(dir);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let store;
  let storeClosed = false;
  let pendingResult;
  let outcome;
  try {
    const db = handle.db;
    seedDraftSession(db, dir, 'projection-close');
    store = await createMediaStore({ ...persistedStoreOptions(db, dir, 'projection-close'),
      async projectEntry(entry, projection) {
        if (entry.kind === 'terminal-draft-state') {
          entered.resolve(projection);
          await release.promise;
          throw Object.assign(new Error('controlled held projection failure'), { code: 'CTM_TEST_PROJECTION_HELD' });
        }
        return db.applyMediaJournalEntry(entry);
      },
    });
    const draft = await store.createDraft({ sessionId: 'projection-close', requestId: 'request',
      provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG });
    await store.flush();
    pendingResult = store.setDraftState({ sessionId: draft.sessionId, attachmentId: draft.attachmentId,
      expectedRevision: draft.revision, state: 'orphaned', awaitProjection: true })
      .then(value => { outcome = { value }; }, error => { outcome = { error }; });
    assert.equal((await entered.promise).urgent, true, 'the held projection has a registered awaited caller');
    await store.close();
    storeClosed = true;
    // The next check-phase callback follows the close rejection's promise chain, without a time delay.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outcome?.error?.code, 'CTM_MEDIA_STORE_CLOSED');
  } finally {
    release.resolve();
    if (pendingResult) await pendingResult;
    await new Promise(resolve => setImmediate(resolve));
    if (store && !storeClosed) await store.close();
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an opt-in delivery begin joins pending SQL projection without changing default reservation timing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-begin-projection-'));
  const handle = freshDb(dir);
  let store;
  try {
    const db = handle.db;
    const core = db.getDomainDb('core');
    seedDraftSession(db, dir, 'begin-projection');
    const observed = [];
    store = await createMediaStore({ ...persistedStoreOptions(db, dir, 'begin-projection'),
      projectEntry(entry, projection) {
        observed.push({ entry, projection });
        return db.applyMediaJournalEntry(entry);
      },
    });
    const draft = await store.createDraft({ sessionId: 'begin-projection', requestId: 'request',
      provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG });
    await store.flush();
    // Drain the older scheduled reconciliation on the same setImmediate FIFO before the new reservation.
    await new Promise(resolve => setImmediate(resolve));
    const input = { sessionId: draft.sessionId, attachmentId: draft.attachmentId,
      expectedRevision: draft.revision, attemptId: 'begin-attempt-a' };
    const read = () => core.prepare(`SELECT state, delivery_attempt_id, state_version
      FROM terminal_draft_images WHERE attachment_id = ?`).get(draft.attachmentId);
    await store.beginDraftDelivery(input);
    assert.equal(read().state, 'ready', 'default begin publishes an intent before its scheduled SQL projection');
    const joined = await store.beginDraftDelivery({ ...input, awaitProjection: true });
    assert.equal(read().state, 'delivery_pending', 'joining the same attempt must await the pending core commit');
    assert.equal(read().delivery_attempt_id, input.attemptId);
    const committedVersion = read().state_version;
    await store.beginDraftDelivery({ ...input, awaitProjection: true });
    assert.equal(read().state_version, committedVersion, 'an already committed attempt appends no new version');
    const second = await store.beginDraftDelivery({ ...input, attemptId: 'begin-attempt-b',
      supersedeAttemptId: input.attemptId, awaitProjection: true });
    assert.equal(second.deliveryAttemptId, 'begin-attempt-b');
    assert.equal(read().delivery_attempt_id, second.deliveryAttemptId, 'a new opt-in reservation also commits before return');
    assert.equal(joined.deliveryAttemptId, input.attemptId);
    const deliveries = observed.filter(({ entry }) => entry.kind === 'terminal-draft-delivery');
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries.every(({ projection }) => projection.urgent === true), true);
  } finally {
    if (store) await store.close();
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delivery admission is one-use and cancellation retains superseded physical attempts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-admission-'));
  const handle = freshDb(dir);
  try {
    const db = handle.db;
    const core = db.getDomainDb('core');
    seedDraftSession(db, dir, 'delivery-ledger');
    const ledger = require('../lib/terminal-draft-delivery-ledger');
    for (const action of ['admitTerminalDraftImageDelivery', 'recordTerminalDraftImageDispatch',
      'recordTerminalDraftImageWriteAck', 'withdrawTerminalDraftImageDelivery']) {
      assert.equal(Object.hasOwn(db.DB_OWNER_MUTATION_ACTIONS, action), true, action);
      assert.equal(typeof db[action], 'function', action);
    }
    const tx = fn => core.transaction(fn).immediate();
    const input = { sessionId: 'delivery-ledger', requestId: 'one-request', provider: 'codex',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG };
    const draft = await db.createTerminalDraftImage(input);
    await db.beginTerminalDraftImageDelivery(input.sessionId, draft.attachmentId, 'attempt-a');
    const a = { sessionId: input.sessionId, attachmentId: draft.attachmentId,
      attemptId: 'attempt-a', expectedRevision: draft.revision, grantNonce: 'claim-a', nowMs: 10 };
    assert.throws(() => ledger.grantDispatchOnHandle(core, a),
      { code: 'CTM_DRAFT_ADMISSION_TRANSACTION_REQUIRED' });
    assert.equal((await db.runDbOwnerMutationAction('admitTerminalDraftImageDelivery',
      [a.sessionId, a.attachmentId, a.attemptId, a])).dispatchGranted, true);
    for (const grantNonce of ['claim-a', 'other-claim']) {
      assert.equal(tx(() => ledger.grantDispatchOnHandle(core, { ...a, grantNonce })).dispatchGranted, false,
        'neither same-nonce replay nor a new caller may obtain another dispatch grant');
    }
    assert.equal(tx(() => ledger.withdrawDraftDeliveryOnHandle(core,
      { ...a, grantNonce: 'wrong', evidence: 'preflight-refused' })).ok, false);
    assert.equal(tx(() => ledger.recordDraftDeliveryAckOnHandle(core,
      { ...a, grantNonce: 'wrong', outcome: 'written' })).ok, false);
    assert.equal((await db.runDbOwnerMutationAction('recordTerminalDraftImageDispatch',
      [a.sessionId, a.attachmentId, a.attemptId, a])).ok, true);
    assert.equal(tx(() => ledger.withdrawDraftDeliveryOnHandle(core,
      { ...a, evidence: 'preflight-refused' })).ok, false, 'a possible post is not withdrawable');

    await db.beginTerminalDraftImageDelivery(input.sessionId, draft.attachmentId, 'attempt-b',
      { expectedRevision: draft.revision, supersedeAttemptId: a.attemptId });
    const b = { ...a, attemptId: 'attempt-b', grantNonce: 'claim-b', nowMs: 20 };
    assert.equal(tx(() => ledger.grantDispatchOnHandle(core, b)).dispatchGranted, true,
      'explicit retry remains available while an earlier attempt is unresolved');
    assert.equal((await db.runDbOwnerMutationAction('withdrawTerminalDraftImageDelivery',
      [b.sessionId, b.attachmentId, b.attemptId, { ...b, evidence: 'preflight-refused' }])).ok, true);
    const cancel = () => tx(() => ledger.cancelDraftRequestOnHandle(core,
      { sessionId: input.sessionId, requestId: input.requestId, nowMs: 30 }));
    assert.equal(cancel().dispatchCancelled, false, 'B refusal cannot erase A uncertainty');
    assert.equal(db.hasTerminalDraftRequestCancellation(input.sessionId, input.requestId), true,
      'future grants remain stopped even when prior dispatch cannot be cancelled');
    assert.equal(core.prepare(`SELECT state FROM terminal_draft_delivery_ledger
      WHERE attachment_id = ? AND attempt_id = ?`).get(draft.attachmentId, a.attemptId).state, 'posted_unproven');
    assert.throws(() => tx(() => ledger.recordDraftDeliveryAckOnHandle(core,
      { ...a, outcome: 'unknown' })), { code: 'CTM_DRAFT_DELIVERY_ACK_INVALID' });
    assert.equal((await db.runDbOwnerMutationAction('recordTerminalDraftImageWriteAck',
      [a.sessionId, a.attachmentId, a.attemptId, { ...a, outcome: 'written' }])).ok, true);
    assert.equal(tx(() => ledger.recordDraftDeliveryAckOnHandle(core, { ...a, outcome: 'failed' })).ok, false,
      'a conflicting ACK cannot replace the recorded write outcome');
    assert.equal(cancel().dispatchCancelled, false, 'a confirmed write cannot be reported as cancelled');
    assert.equal(tx(() => ledger.markDraftDeliveryPostedOnHandle(core, a)).ok, false,
      'late posted bookkeeping must not regress an ACK');

    const stoppedInput = { ...input, requestId: 'cancel-wins' };
    const stopped = await db.createTerminalDraftImage(stoppedInput);
    await db.beginTerminalDraftImageDelivery(input.sessionId, stopped.attachmentId, 'attempt-c');
    assert.equal(tx(() => ledger.cancelDraftRequestOnHandle(core,
      { sessionId: input.sessionId, requestId: stoppedInput.requestId, nowMs: 40 })).dispatchCancelled, true);
    assert.equal(tx(() => ledger.grantDispatchOnHandle(core, { ...a, attachmentId: stopped.attachmentId,
      expectedRevision: stopped.revision, attemptId: 'attempt-c', grantNonce: 'claim-c' })).dispatchGranted, false);

    const partialInput = { ...input, requestId: 'partial-write' };
    const partial = await db.createTerminalDraftImage(partialInput);
    await db.beginTerminalDraftImageDelivery(input.sessionId, partial.attachmentId, 'attempt-d');
    const d = { ...a, attachmentId: partial.attachmentId, expectedRevision: partial.revision,
      attemptId: 'attempt-d', grantNonce: 'claim-d' };
    assert.equal(tx(() => ledger.grantDispatchOnHandle(core, d)).dispatchGranted, true);
    assert.equal(tx(() => ledger.recordDraftDeliveryAckOnHandle(core, { ...d, outcome: 'failed' })).ok, true);
    assert.equal(tx(() => ledger.cancelDraftRequestOnHandle(core,
      { sessionId: input.sessionId, requestId: partialInput.requestId, nowMs: 50 })).dispatchCancelled, false,
    'a failed or partial write ACK does not prove zero bytes were dispatched');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancellation projection commits its marker with applied identity, replays idempotently and rolls back failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-projection-'));
  const handle = freshDb(dir);
  try {
    const db = handle.db;
    const core = db.getDomainDb('core');
    seedDraftSession(db, dir, 'cancel-projection');
    const entry = { journalId: 'cancel-journal', kind: 'terminal-draft-request-cancel',
      sessionId: 'cancel-projection', clientRequestId: 'request-1', tsMs: 42 };
    assert.deepEqual(db.applyMediaJournalEntry(entry), {
      applied: true, duplicate: false, imageId: null, deleted: undefined, cleanupPaths: [],
      cancelled: true, sessionEnded: false,
    });
    const repeated = db.applyMediaJournalEntry(entry);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.cancelled, true);
    assert.equal(repeated.sessionEnded, false);
    assert.equal(db.hasTerminalDraftRequestCancellation(entry.sessionId, entry.clientRequestId), true);
    assert.equal(core.prepare('SELECT COUNT(*) AS n FROM terminal_draft_request_cancellations').get().n, 1);
    assert.equal(core.prepare('SELECT cancelled_at_ms AS at FROM terminal_draft_request_cancellations').get().at, 42);
    assert.deepEqual(core.prepare(`SELECT kind, attachment_id, request_session_id, request_id
      FROM media_journal_applied WHERE journal_id=?`).get(entry.journalId), {
      kind: entry.kind, attachment_id: '', request_session_id: entry.sessionId, request_id: entry.clientRequestId,
    });
    assert.throws(() => db.applyMediaJournalEntry({ ...entry, clientRequestId: 'altered-request' }),
      { code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT' });
    assert.equal(db.hasTerminalDraftRequestCancellation(entry.sessionId, 'altered-request'), false);
    assert.throws(() => db.applyMediaJournalEntry({ ...entry, sessionId: 'altered-session' }),
      { code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT' });
    assert.throws(() => db.applyMediaJournalEntry({ ...entry, kind: 'image-row' }),
      { code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT' });
    core.prepare('DELETE FROM terminal_draft_request_cancellations WHERE request_id=?').run(entry.clientRequestId);
    assert.throws(() => db.applyMediaJournalEntry(entry), { code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT' });
    assert.equal(db.hasTerminalDraftRequestCancellation(entry.sessionId, entry.clientRequestId), false);
    db.applyMediaJournalEntry({ ...entry, journalId: 'restore-marker' });

    core.exec(`CREATE TRIGGER fail_cancel_applied BEFORE INSERT ON media_journal_applied
      WHEN NEW.journal_id = 'cancel-fault' BEGIN SELECT RAISE(ABORT, 'injected cancellation projection failure'); END;`);
    assert.throws(() => db.applyMediaJournalEntry({ ...entry, journalId: 'cancel-fault', clientRequestId: 'failed' }),
      /injected cancellation projection failure/);
    assert.equal(db.hasTerminalDraftRequestCancellation(entry.sessionId, 'failed'), false);
    assert.equal(core.prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id='cancel-fault'").get().n, 0);
    assert.throws(() => db.applyMediaJournalEntry({ ...entry, journalId: 'bad-identity', clientRequestId: '../escape' }),
      { code: 'CTM_DRAFT_IDENTITY_INVALID' });
    assert.equal(core.prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id='bad-identity'").get().n, 0);

    core.prepare('DELETE FROM ctm_sessions WHERE id=?').run(entry.sessionId);
    assert.equal(db.hasTerminalDraftRequestCancellation(entry.sessionId, entry.clientRequestId), false);
    const ended = db.applyMediaJournalEntry(entry);
    assert.equal(ended.cancelled, false);
    assert.equal(ended.sessionEnded, true);
    const endedFresh = db.applyMediaJournalEntry({ ...entry, journalId: 'ended-fresh' });
    assert.equal(endedFresh.sessionEnded, true);
    core.exec('DROP TABLE terminal_draft_request_cancellations');
    assert.throws(() => db.hasTerminalDraftRequestCancellation('missing-session', 'missing-request'), /no such table/);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persisted cancellations survive purge, former cap and consumed journal GC without tuple collisions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-durable-gc-'));
  const handle = freshDb(dir);
  let store;
  let gcJournal;
  try {
    const db = handle.db;
    for (const sessionId of ['session:alpha', 'session', 'unrelated']) seedDraftSession(db, dir, sessionId);
    const input = { sessionId: 'session:alpha', requestId: 'same', provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG };
    store = await createMediaStore(persistedStoreOptions(db, dir, 'cancel-before-gc'));
    const created = await store.createDraft(input);
    assert.equal((await store.cancelDraftRequest(input)).attachmentId, created.attachmentId);
    await store.setDraftState({ sessionId: input.sessionId, attachmentId: created.attachmentId,
      state: 'orphaned', expectedRevision: created.revision });
    await store.purgeDraft({ sessionId: input.sessionId, attachmentId: created.attachmentId, expectedRevision: created.revision });
    await store.flush();
    assert.deepEqual(db.loadTerminalDraftRegistry(), []);
    assert.equal(db.hasTerminalDraftRequestCancellation(input.sessionId, input.requestId), true);
    for (let index = 0; index < 1100; index++) {
      db.applyMediaJournalEntry({ journalId: `persisted-cap-${index}`, kind: 'terminal-draft-request-cancel',
        sessionId: input.sessionId, clientRequestId: `cap-${index}`, tsMs: index });
    }
    for (const requestId of ['cap-0', 'cap-75', 'cap-76', 'cap-1099']) {
      await assert.rejects(store.createDraft({ ...input, requestId }), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    }
    const control = await store.createDraft({ ...input, sessionId: 'session', requestId: 'alpha:same' });
    assert.equal(control.sessionId, 'session');
    assert.equal(control.clientRequestId, 'alpha:same');
    assert.deepEqual((await store.getDraftContent(control.sessionId, control.attachmentId)).buffer, PNG);
    const unrelated = await store.createDraft({ ...input, sessionId: 'unrelated' });
    assert.equal(unrelated.state, 'ready');
    await store.flush();
    const consumedPath = path.join(dir, 'media-journal', 'journal-cancel-before-gc.jsonl');
    assert.equal(Number(fs.readFileSync(`${consumedPath}.cursor`, 'utf8')), fs.statSync(consumedPath).size);
    await store.close(); store = null;
    gcJournal = await createMediaJournal({ dir: path.dirname(consumedPath), bootId: 'gc-anchor' });
    await gcJournal.close(); gcJournal = null;
    fs.utimesSync(consumedPath, 1, 1);
    gcJournal = await createMediaJournal({ dir: path.dirname(consumedPath), bootId: 'gc-sweep' });
    assert.equal((await gcJournal.gcConsumedFiles({ keep: 1 })).deleted, 1);
    assert.equal(fs.existsSync(consumedPath), false);
    assert.equal(fs.existsSync(`${consumedPath}.cursor`), false);
    await gcJournal.close(); gcJournal = null;
    store = await createMediaStore(persistedStoreOptions(db, dir, 'cancel-after-gc'));
    assert.equal(store.getStatus().journal.backlog, 0);
    await assert.rejects(store.createDraft(input), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    await assert.rejects(db.createTerminalDraftImage(input), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    db.getDomainDb('core').prepare('DELETE FROM ctm_sessions WHERE id=?').run(input.sessionId);
    assert.equal(db.getDomainDb('core').prepare('SELECT COUNT(*) AS n FROM terminal_draft_request_cancellations WHERE session_id=?').get(input.sessionId).n, 0);
  } finally {
    try { if (store) await store.close(); }
    finally {
      try { if (gcJournal) await gcJournal.close(); }
      finally { handle.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
    }
  }
});

test('legacy cancellation commits before create and shares create ordering and write-behind authority', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-legacy-'));
  const handle = freshDb(dir);
  let store;
  try {
    const db = handle.db;
    for (let tick = 0; tick < 100 && db.getDomainDb('core') === db.getDb(); tick++) {
      db.advanceDomainSplitMigration({ batchSize: 20000 });
    }
    const core = db.getDomainDb('core');
    assert.notEqual(core, db.getDb(), 'legacy operations must run against a physically flipped CORE sibling');
    assert.equal(path.basename(core.name), 'core.db');
    assert.ok(core.prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_request_cancellations'").get());
    assert.equal(db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_request_cancellations'").get(), undefined);
    assert.ok(core.prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_delivery_ledger'").get());
    assert.equal(db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_delivery_ledger'").get(), undefined);
    seedDraftSession(db, dir, 'legacy');
    const input = { sessionId: 'legacy', requestId: 'cancel-first', provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG };
    const managedFiles = () => ['images', 'terminal-drafts'].flatMap(name => {
      const folder = path.join(dir, name);
      return fs.existsSync(folder) ? fs.readdirSync(folder).map(file => `${name}/${file}`) : [];
    }).sort();
    const before = managedFiles();
    const cancel = db.runDbOwnerMutationAction('cancelTerminalDraftRequest', [input.sessionId, input.requestId]);
    const createOutcome = Promise.allSettled([db.createTerminalDraftImage(input)]);
    assert.equal(await cancel, null);
    assert.equal(readMediaStoreRegistryOperation(db, 'hasTerminalDraftRequestCancellation', {
      sessionId: input.sessionId, requestId: input.requestId,
    }), true);
    assert.equal(readMediaStoreRegistryOperation(db, 'hasTerminalDraftRequestCancellation', {
      sessionId: input.sessionId, requestId: 'not-cancelled',
    }), false);
    assert.throws(() => readMediaStoreRegistryOperation(db, 'unknown-operation'), TypeError);
    const [refused] = await createOutcome;
    assert.equal(refused.status, 'rejected');
    assert.equal(refused.reason.code, 'CTM_DRAFT_REQUEST_CANCELLED');
    assert.deepEqual(managedFiles(), before);
    const racingInput = { ...input, requestId: 'create-first' };
    const create = db.createTerminalDraftImage(racingInput);
    const cancelAfter = db.cancelTerminalDraftRequest(racingInput.sessionId, racingInput.requestId);
    const [created, cancelled] = await Promise.all([create, cancelAfter]);
    assert.equal(cancelled.attachmentId, created.attachmentId);
    assert.equal(cancelled.state, 'ready');
    assert.equal(core.prepare('SELECT state FROM terminal_draft_images WHERE attachment_id=?').get(created.attachmentId).state, 'ready');
    assert.equal(readMediaStoreRegistryOperation(db, 'loadMediaStoreRegistry').drafts[0].attachmentId, created.attachmentId);
    assert.equal((await db.cancelTerminalDraftRequest(input.sessionId, racingInput.requestId)).attachmentId, created.attachmentId);
    store = await createMediaStore(persistedStoreOptions(db, dir, 'legacy-to-journal'));
    await assert.rejects(store.createDraft(input), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    await assert.rejects(store.createDraft(racingInput), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    try { if (store) await store.close(); }
    finally { handle.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('media projection is idempotent for image rows and request ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-projection-'));
  const handle = freshDb(dir);
  try {
    const entry = {
      journalId: 'entry-1', kind: 'image-row', attachmentId: 'att-1', revision: 1,
      promptId: null, filename: 'paste.png', storedFilename: 'hash.png', mime: 'image/png',
      path: path.join(dir, 'images', 'hash.png'), hash: 'hash', requestId: 'request-1',
      result: { id: null, filename: 'hash.png', path: path.join(dir, 'images', 'hash.png') },
    };
    const first = handle.db.applyMediaJournalEntry(entry);
    const second = handle.db.applyMediaJournalEntry(entry);
    assert.equal(first.applied, true);
    assert.equal(second.duplicate, true);
    assert.equal(second.imageId, first.imageId);
    assert.equal(handle.db.dbFor('images').prepare('SELECT COUNT(*) AS n FROM images').get().n, 1);
    assert.equal(handle.db.listMediaUploadRequests().length, 1);
    assert.equal(handle.db.listMediaUploadRequests()[0].requestId, 'request-1');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('equal-content uploads keep distinct prompt rows unless the journal id is the same', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-projection-equal-content-'));
  const handle = freshDb(dir);
  try {
    handle.db.dbFor('prompts').prepare('INSERT INTO prompts (id, title) VALUES (?, ?)').run(11, 'First');
    handle.db.dbFor('prompts').prepare('INSERT INTO prompts (id, title) VALUES (?, ?)').run(22, 'Second');
    const filePath = path.join(dir, 'images', 'same-hash.png');
    const base = {
      kind: 'image-row', filename: 'paste.png', mime: 'image/png', path: filePath, hash: 'same-hash',
      result: { id: null, filename: 'same-hash.png', path: filePath },
    };
    const first = handle.db.applyMediaJournalEntry({
      ...base, journalId: 'same-1', attachmentId: 'att-1', promptId: 11, requestId: 'request-1',
    });
    const second = handle.db.applyMediaJournalEntry({
      ...base, journalId: 'same-2', attachmentId: 'att-2', promptId: 22, requestId: 'request-2',
    });
    assert.notEqual(first.imageId, second.imageId);
    assert.deepEqual(
      handle.db.dbFor('images').prepare('SELECT prompt_id FROM images ORDER BY id').all(),
      [{ prompt_id: 11 }, { prompt_id: 22 }],
    );
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a retried request id reuses its projected image row and rejects different content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-projection-request-retry-'));
  const handle = freshDb(dir);
  try {
    const base = {
      kind: 'image-row', attachmentId: 'att-1', filename: 'paste.png', mime: 'image/png',
      path: path.join(dir, 'images', 'same.png'), hash: 'same-hash', requestId: 'request-1',
      result: { id: null, filename: 'same.png', path: path.join(dir, 'images', 'same.png') },
    };
    const first = handle.db.applyMediaJournalEntry({ ...base, journalId: 'retry-1' });
    const retried = handle.db.applyMediaJournalEntry({ ...base, journalId: 'retry-2' });
    assert.equal(retried.imageId, first.imageId);
    assert.equal(handle.db.dbFor('images').prepare('SELECT COUNT(*) AS n FROM images').get().n, 1);
    assert.throws(() => handle.db.applyMediaJournalEntry({
      ...base, journalId: 'retry-conflict', hash: 'different-hash', path: path.join(dir, 'images', 'other.png'),
    }), error => error?.code === 'CTM_IMAGE_IDEMPOTENCY_CONFLICT');
    assert.equal(handle.db.dbFor('media_journal_applied').prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id='retry-conflict'").get().n, 0);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media projection applies terminal draft revisions and state exactly once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-projection-'));
  const handle = freshDb(dir);
  try {
    const base = {
      attachmentId: 'att-1', sessionId: 'session-1', ownerHostId: 'local', provider: 'codex', ordinal: 1,
      revision: 1, state: 'ready', clientRequestId: 'request-1', deliveryAttemptId: '', stateReason: '',
      deliveryConfirmedAt: '', submittedInputId: '', mimeType: 'image/png',
      workingPath: path.join(dir, 'terminal-drafts', 'att-1.png'),
      currentFilename: 'hash-1.png', currentPath: path.join(dir, 'images', 'hash-1.png'), currentHash: 'hash-1',
      createdAt: '2026-07-16T10:00:00.000Z', updatedAt: '2026-07-16T10:00:00.000Z',
    };
    handle.db.applyMediaJournalEntry({ journalId: 'create', kind: 'terminal-draft-create', attachmentId: 'att-1', revision: 1, draft: base });
    const applied = { ...base, revision: 2, currentFilename: 'hash-2.png', currentPath: path.join(dir, 'images', 'hash-2.png'), currentHash: 'hash-2' };
    handle.db.applyMediaJournalEntry({ journalId: 'apply', kind: 'terminal-draft-apply', attachmentId: 'att-1', revision: 2, draft: applied });
    const frozen = { ...applied, state: 'frozen', submittedInputId: 'input-1' };
    handle.db.applyMediaJournalEntry({ journalId: 'state', kind: 'terminal-draft-state', attachmentId: 'att-1', revision: 2, draft: frozen });
    handle.db.applyMediaJournalEntry({ journalId: 'state', kind: 'terminal-draft-state', attachmentId: 'att-1', revision: 2, draft: frozen });

    const row = handle.db.dbFor('terminal_draft_images').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get('att-1');
    assert.equal(row.revision, 2);
    assert.equal(row.state, 'frozen');
    assert.equal(row.current_hash, 'hash-2');
    assert.equal(row.working_path, applied.workingPath);
    assert.equal(handle.db.dbFor('terminal_draft_image_revisions').prepare('SELECT COUNT(*) AS n FROM terminal_draft_image_revisions WHERE attachment_id = ?').get('att-1').n, 2);
    assert.equal(handle.db.loadTerminalDraftRegistry().length, 1);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('draft projection rejects attachment id reuse with different content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-conflict-'));
  const handle = freshDb(dir);
  try {
    const base = {
      attachmentId: 'att-conflict', sessionId: 'session-1', ownerHostId: 'local', provider: 'codex',
      revision: 1, state: 'ready', clientRequestId: 'request-1', mimeType: 'image/png',
      workingPath: path.join(dir, 'terminal-drafts', 'att-conflict-r1.png'),
      currentFilename: 'hash-1.png', currentPath: path.join(dir, 'images', 'hash-1.png'), currentHash: 'hash-1',
      createdAt: '2026-07-16T10:00:00.000Z', updatedAt: '2026-07-16T10:00:00.000Z',
    };
    handle.db.applyMediaJournalEntry({ journalId: 'create-conflict-1', kind: 'terminal-draft-create', draft: base });
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'create-conflict-2', kind: 'terminal-draft-create',
      draft: { ...base, currentHash: 'hash-2', currentFilename: 'hash-2.png' },
    }), error => error?.code === 'CTM_DRAFT_IDEMPOTENCY_CONFLICT');
    assert.equal(handle.db.dbFor('images').prepare('SELECT COUNT(*) AS n FROM images').get().n, 1);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media projection does not acknowledge draft state before its target exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-missing-draft-'));
  const handle = freshDb(dir);
  try {
    const entry = {
      journalId: 'missing-state', kind: 'terminal-draft-state', attachmentId: 'missing', revision: 1,
      draft: { attachmentId: 'missing', revision: 1, ordinal: 1, state: 'frozen' },
    };
    assert.throws(() => handle.db.applyMediaJournalEntry(entry),
      error => error?.code === 'CTM_MEDIA_PROJECTION_TARGET_MISSING');
    assert.equal(handle.db.dbFor('media_journal_applied').prepare('SELECT COUNT(*) AS n FROM media_journal_applied').get().n, 0);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media projection does not acknowledge draft state ahead of its projected revision', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-out-of-order-draft-'));
  const handle = freshDb(dir);
  try {
    const base = {
      attachmentId: 'att-order', sessionId: 'session-order', ownerHostId: 'local', provider: 'codex', ordinal: 1,
      revision: 1, state: 'ready', clientRequestId: 'request-order', mimeType: 'image/png',
      workingPath: path.join(dir, 'terminal-drafts', 'att-order.png'),
      currentFilename: 'hash.png', currentPath: path.join(dir, 'images', 'hash.png'), currentHash: 'hash',
      createdAt: '2026-07-16T10:00:00.000Z', updatedAt: '2026-07-16T10:00:00.000Z',
    };
    handle.db.applyMediaJournalEntry({ journalId: 'create-order', kind: 'terminal-draft-create', draft: base });
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'state-order', kind: 'terminal-draft-state', draft: { ...base, revision: 2, state: 'frozen' },
    }), error => error?.code === 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER');
    assert.equal(handle.db.dbFor('media_journal_applied').prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id='state-order'").get().n, 0);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regressions for the durable image-draft event-ordering and verified-adoption contract.
// These assert the NEW durable lifecycle contract: a versioned projection must survive a delayed
// older state even when both share one content revision, equal versions are idempotent-or-diagnostic
// (never timestamp arbitration), and the observed acknowledgement label is a distinct nullable field.

function versionedDraft(dir, overrides = {}) {
  return {
    attachmentId: 'att-version', sessionId: 'session-version', ownerHostId: 'local', provider: 'codex',
    ordinal: 1, providerOrdinal: null, providerLabel: '', stateVersion: 1, revision: 1, state: 'ready',
    clientRequestId: 'request-version', deliveryAttemptId: '', stateReason: '', deliveryConfirmedAt: '',
    submittedInputId: '', mimeType: 'image/png',
    workingPath: path.join(dir, 'terminal-drafts', 'att-version-r1.png'),
    currentFilename: 'hash-1.png', currentPath: path.join(dir, 'images', 'hash-1.png'), currentHash: 'hash-1',
    createdAt: '2026-10-14T10:00:00.000Z', updatedAt: '2026-10-14T10:00:00.000Z',
    ...overrides,
  };
}

test('a delayed older lifecycle version cannot overwrite a newer committed state at one content revision', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-version-stale-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'version-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    // The newer delivery commits at the SAME content revision.
    handle.db.applyMediaJournalEntry({
      journalId: 'version-pending', kind: 'terminal-draft-delivery', attachmentId: base.attachmentId, revision: 1,
      draft: { ...base, stateVersion: 2, state: 'delivery_pending', deliveryAttemptId: 'attempt-1' },
    });
    // A delayed older projection (v1 = ready) arrives after it and must be consumed, not applied.
    const stale = handle.db.applyMediaJournalEntry({
      journalId: 'version-stale', kind: 'terminal-draft-state', attachmentId: base.attachmentId, revision: 1,
      draft: { ...base, stateVersion: 1, state: 'ready' },
    });
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT state, state_version, delivery_attempt_id FROM terminal_draft_images WHERE attachment_id = ?')
      .get(base.attachmentId);
    assert.equal(row.state, 'delivery_pending', 'the newer delivery survives the delayed older state');
    assert.equal(row.state_version, 2);
    assert.equal(row.delivery_attempt_id, 'attempt-1');
    assert.equal(stale.applied, false);
    assert.equal(stale.suppressed, true);
    assert.equal(handle.db.dbFor('media_journal_applied')
      .prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id='version-stale'").get().n, 1);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conflicting canonical content at an equal lifecycle version is a diagnostic, not timestamp arbitration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-version-conflict-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'conflict-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    const committed = { ...base, stateVersion: 2, state: 'attached', deliveryAttemptId: 'attempt-1', deliveryConfirmedAt: '2026-10-14T10:00:01.000Z' };
    handle.db.applyMediaJournalEntry({
      journalId: 'conflict-attached', kind: 'terminal-draft-delivery', attachmentId: base.attachmentId,
      revision: 1, draft: committed,
    });
    // Identical canonical content at the SAME version is an idempotent replay.
    const replay = handle.db.applyMediaJournalEntry({
      journalId: 'conflict-identical', kind: 'terminal-draft-delivery', attachmentId: base.attachmentId,
      revision: 1, draft: { ...committed },
    });
    assert.equal(replay.applied, true);
    // Different canonical content at the SAME version is a protocol diagnostic — a later updatedAt
    // must never win.
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'conflict-different', kind: 'terminal-draft-state', attachmentId: base.attachmentId,
      revision: 1, draft: { ...committed, state: 'failed', stateReason: 'later timestamp', updatedAt: '2026-10-14T11:00:00.000Z' },
    }), error => error?.code === 'CTM_MEDIA_PROJECTION_VERSION_CONFLICT');
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId);
    assert.equal(row.state, 'attached');
    assert.equal(row.state_version, 2);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('observed provider ordinal and label survive projection and reload without replacing the legacy ordinal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-observed-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir, { ordinal: 3 });
    handle.db.applyMediaJournalEntry({
      journalId: 'observed-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    handle.db.applyMediaJournalEntry({
      journalId: 'observed-attached', kind: 'terminal-draft-delivery', attachmentId: base.attachmentId, revision: 1,
      draft: { ...base, stateVersion: 2, state: 'attached', deliveryAttemptId: 'attempt-1',
        ordinal: 11, providerOrdinal: 11, providerLabel: '11',
        deliveryConfirmedAt: '2026-10-14T10:00:01.000Z' },
    });
    const registry = handle.db.loadTerminalDraftRegistry();
    assert.equal(registry.length, 1);
    assert.equal(registry[0].ordinal, 11, 'the legacy mapping is preserved');
    assert.equal(registry[0].providerOrdinal, 11);
    assert.equal(registry[0].providerLabel, '11');
    assert.equal(registry[0].stateVersion, 2);

    // A record that never received real scanner evidence stays null/'' — never inferred from the
    // staging ordinal, and a later equal-version reload cannot invent it.
    const unobserved = versionedDraft(dir, { attachmentId: 'att-unobserved', clientRequestId: 'request-unobserved' });
    handle.db.applyMediaJournalEntry({
      journalId: 'unobserved-create', kind: 'terminal-draft-create', attachmentId: unobserved.attachmentId,
      revision: 1, draft: unobserved,
    });
    handle.db.applyMediaJournalEntry({
      journalId: 'unobserved-attached', kind: 'terminal-draft-delivery', attachmentId: unobserved.attachmentId,
      revision: 1, draft: { ...unobserved, stateVersion: 2, state: 'attached', deliveryAttemptId: 'attempt-2',
        deliveryConfirmedAt: '2026-10-14T10:00:02.000Z' },
    });
    const reloaded = handle.db.loadTerminalDraftRegistry().find(item => item.attachmentId === 'att-unobserved');
    assert.equal(reloaded.ordinal, 1);
    assert.equal(reloaded.providerOrdinal, null);
    assert.equal(reloaded.providerLabel, '');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a purge marker is permanent: stale replay is a classified no-op and duplicate ids compare attachment identity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-purge-marker-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir, { state: 'orphaned', stateVersion: 2 });
    handle.db.applyMediaJournalEntry({
      journalId: 'purge-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    handle.db.applyMediaJournalEntry({
      journalId: 'purge-delete', kind: 'terminal-draft-purge', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    assert.deepEqual(handle.db.listPurgedDraftAttachmentIds(), [base.attachmentId]);

    // A stale replay of the create must be consumed as a classified no-op, never resurrected.
    const replay = handle.db.applyMediaJournalEntry({
      journalId: 'purge-replay-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    assert.equal(replay.applied, false);
    assert.equal(replay.suppressed, true);
    assert.equal(replay.purged, true);
    assert.equal(handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId), undefined);

    // A replayed purge for an already-purged id is a no-op too.
    const replayedPurge = handle.db.applyMediaJournalEntry({
      journalId: 'purge-delete-replay', kind: 'terminal-draft-purge', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    assert.equal(replayedPurge.suppressed, true);

    // Duplicate journal-id validation compares attachment identity, not only kind.
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'purge-delete', kind: 'terminal-draft-purge', attachmentId: 'other-attachment', revision: 1,
      draft: { ...base, attachmentId: 'other-attachment' },
    }), error => error?.code === 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy version-0 records still replay through the legacy revision and time comparison', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-legacy-version-'));
  const handle = freshDb(dir);
  try {
    const base = {
      attachmentId: 'att-legacy', sessionId: 'session-legacy', ownerHostId: 'local', provider: 'codex', ordinal: 1,
      revision: 1, state: 'ready', clientRequestId: 'request-legacy', mimeType: 'image/png',
      workingPath: path.join(dir, 'terminal-drafts', 'att-legacy.png'),
      currentFilename: 'hash.png', currentPath: path.join(dir, 'images', 'hash.png'), currentHash: 'hash',
      createdAt: '2026-07-16T10:00:00.000Z', updatedAt: '2026-07-16T10:00:00.000Z',
    };
    handle.db.applyMediaJournalEntry({ journalId: 'legacy-create', kind: 'terminal-draft-create', draft: base });
    const frozen = { ...base, state: 'frozen', submittedInputId: 'input-1' };
    handle.db.applyMediaJournalEntry({ journalId: 'legacy-state', kind: 'terminal-draft-state', draft: frozen });
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?').get('att-legacy');
    assert.equal(row.state, 'frozen');
    assert.equal(row.state_version, 0, 'a legacy record is explicitly normalized to version 0');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 2: every SQL lifecycle writer compares the same complete canonical field set at an equal version', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-canonical-writers-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'canon-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    // Identical canonical content at the same version is an idempotent replay.
    const identical = handle.db.applyMediaJournalEntry({
      journalId: 'canon-create-replay', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: { ...base },
    });
    assert.equal(identical.applied, true);

    // Each of these differs ONLY in a field the old create comparison ignored (state, owner, attempt,
    // evidence). All of them must diagnose instead of being silently absorbed.
    for (const [label, patch] of [
      ['state', { state: 'orphaned' }],
      ['owner', { ownerHostId: 'other-owner' }],
      ['deliveryAttemptId', { deliveryAttemptId: 'attempt-9' }],
      ['stateReason', { stateReason: 'different evidence' }],
      ['providerLabel', { providerLabel: 'label-9' }],
      ['mode', { mode: 'path' }],
      ['mimeType', { mimeType: 'image/jpeg' }],
      ['workingPath', { workingPath: path.join(dir, 'terminal-drafts', 'other.png') }],
      ['currentFilename', { currentFilename: 'other.png' }],
    ]) {
      assert.throws(() => handle.db.applyMediaJournalEntry({
        journalId: `canon-create-${label}`, kind: 'terminal-draft-create', attachmentId: base.attachmentId,
        revision: 1, draft: { ...base, ...patch },
      }), error => error?.code === 'CTM_MEDIA_PROJECTION_VERSION_CONFLICT',
      `create must diagnose an equal-version ${label} difference`);
      assert.throws(() => handle.db.applyMediaJournalEntry({
        journalId: `canon-state-${label}`, kind: 'terminal-draft-state', attachmentId: base.attachmentId,
        revision: 1, draft: { ...base, ...patch },
      }), error => error?.code === 'CTM_MEDIA_PROJECTION_VERSION_CONFLICT',
      `state must diagnose an equal-version ${label} difference`);
    }

    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId);
    assert.deepEqual(row, { state: 'ready', state_version: 1 });
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 2: a same-revision apply with a higher lifecycle version advances instead of being ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-same-revision-advance-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'advance-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    // SAME content revision, HIGHER lifecycle version → the newer record wins.
    handle.db.applyMediaJournalEntry({
      journalId: 'advance-apply', kind: 'terminal-draft-apply', attachmentId: base.attachmentId,
      revision: 1, draft: { ...base, stateVersion: 2, currentHash: 'hash-2', currentFilename: 'hash-2.png' },
    });
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT revision, current_hash, state_version FROM terminal_draft_images WHERE attachment_id = ?')
      .get(base.attachmentId);
    assert.equal(row.revision, 1);
    assert.equal(row.current_hash, 'hash-2');
    assert.equal(row.state_version, 2);

    // …and the delayed lower-version replay is consumed, never rolled back.
    const stale = handle.db.applyMediaJournalEntry({
      journalId: 'advance-stale', kind: 'terminal-draft-apply', attachmentId: base.attachmentId,
      revision: 1, draft: { ...base, stateVersion: 1, currentHash: 'hash-1', currentFilename: 'hash-1.png' },
    });
    assert.equal(stale.suppressed, true);
    assert.equal(handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT current_hash FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId).current_hash,
    'hash-2');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 2: an explicit malformed lifecycle version fails closed and is never reclassified as legacy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-malformed-version-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'malformed-base', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    for (const malformed of ['1', -1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN, {}]) {
      assert.throws(() => handle.db.applyMediaJournalEntry({
        journalId: `malformed-${String(malformed)}`, kind: 'terminal-draft-state', attachmentId: base.attachmentId,
        revision: 1, draft: { ...base, stateVersion: malformed, state: 'attached' },
      }), error => error?.code === 'CTM_DRAFT_STATE_VERSION_INVALID',
      `${String(malformed)} must fail closed`);
    }
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId);
    assert.deepEqual(row, { state: 'ready', state_version: 1 });
    assert.equal(handle.db.dbFor('media_journal_applied')
      .prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id LIKE 'malformed-%' AND journal_id != 'malformed-base'")
      .get().n, 0, 'a failed closed entry claims no applied receipt');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 5: the retention sweep writes a permanent marker and a stale replay cannot resurrect the row', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-prune-marker-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir, { state: 'orphaned' });
    handle.db.applyMediaJournalEntry({
      journalId: 'prune-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    // The production TTL default (24 h) is not shrunk -- the injected `now` (ten years ahead)
    // already puts the just-written draft far past any TTL, and no timer is armed here.
    const result = await handle.db.pruneTerminalDraftImages({
      now: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000,
    });
    assert.equal(result.deleted, 1);
    assert.ok(handle.db.listPurgedDraftAttachmentIds().includes(base.attachmentId));
    assert.equal(handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId), undefined);

    // A stale create/state replay for the deleted id is consumed as a classified no-op.
    const replay = handle.db.applyMediaJournalEntry({
      journalId: 'prune-replay', kind: 'terminal-draft-state', attachmentId: base.attachmentId,
      revision: 1, draft: { ...base, stateVersion: 2, state: 'ready' },
    });
    assert.equal(replay.applied, false);
    assert.equal(replay.purged, true);
    assert.equal(handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId), undefined,
    'a purged id can never be resurrected');
    assert.equal(handle.db.loadTerminalDraftRegistry().length, 0);
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 3: a versioned state/delivery entry may never advance content revision ahead of its edit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-state-revision-order-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir);
    handle.db.applyMediaJournalEntry({
      journalId: 'rev-order-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    const readRow = () => handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT revision, state, state_version, current_image_id, current_hash FROM terminal_draft_images WHERE attachment_id = ?')
      .get(base.attachmentId);
    const afterCreate = readRow();

    // A HIGHER lifecycle version whose content revision is AHEAD of the committed row must not be
    // applied as a state transition: that would write the new revision/path/hash while keeping the
    // old current_image_id and would permanently suppress every later lower-versioned edit.
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'rev-order-state-ahead', kind: 'terminal-draft-state', attachmentId: base.attachmentId,
      revision: 2, draft: { ...base, stateVersion: 2, revision: 2, state: 'frozen' },
    }), error => error?.code === 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER');
    assert.deepEqual(readRow(), afterCreate, 'the rejected state entry left the SQL row untouched');
    assert.equal(handle.db.dbFor('media_journal_applied')
      .prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE journal_id = 'rev-order-state-ahead'").get().n, 0,
    'a rejected projection claims no applied receipt');

    // The real content edit establishes revision 2, THEN the state transition for revision 2 lands.
    const edited = {
      ...base, stateVersion: 2, revision: 2, currentHash: 'hash-2', currentFilename: 'hash-2.png',
      currentPath: path.join(dir, 'images', 'hash-2.png'),
    };
    handle.db.applyMediaJournalEntry({
      journalId: 'rev-order-apply', kind: 'terminal-draft-apply', attachmentId: base.attachmentId,
      revision: 2, hash: 'hash-2', draft: edited,
    });
    handle.db.applyMediaJournalEntry({
      journalId: 'rev-order-state-ok', kind: 'terminal-draft-state', attachmentId: base.attachmentId,
      revision: 2, draft: { ...edited, stateVersion: 3, state: 'frozen', submittedInputId: 'input-2' },
    });

    const row = readRow();
    assert.equal(row.revision, 2);
    assert.equal(row.state, 'frozen');
    assert.equal(row.state_version, 3);
    assert.equal(row.current_hash, 'hash-2');
    const image = handle.db.dbFor('images').prepare('SELECT id, file_path FROM images WHERE id = ?').get(row.current_image_id);
    assert.equal(image.file_path, edited.currentPath,
      'current_image_id must reference the revision-2 image, not the stale revision-1 row');
    const history = handle.db.dbFor('terminal_draft_image_revisions')
      .prepare('SELECT revision, image_id, content_hash FROM terminal_draft_image_revisions WHERE attachment_id = ? ORDER BY revision')
      .all(base.attachmentId);
    assert.deepEqual(history.map(item => item.revision), [1, 2]);
    assert.deepEqual(history.map(item => item.content_hash), ['hash-1', 'hash-2']);
    assert.notEqual(history[0].image_id, history[1].image_id,
      'each content revision keeps its own image row');
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review finding 3: a legacy (version-0) state entry for a stale revision is an order violation too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-legacy-state-order-'));
  const handle = freshDb(dir);
  try {
    const base = versionedDraft(dir, { stateVersion: undefined });
    handle.db.applyMediaJournalEntry({
      journalId: 'legacy-order-create', kind: 'terminal-draft-create', attachmentId: base.attachmentId,
      revision: 1, draft: base,
    });
    const applied = { ...base, revision: 2, currentHash: 'hash-2', currentFilename: 'hash-2.png' };
    handle.db.applyMediaJournalEntry({
      journalId: 'legacy-order-apply', kind: 'terminal-draft-apply', attachmentId: base.attachmentId,
      revision: 2, draft: applied,
    });
    assert.throws(() => handle.db.applyMediaJournalEntry({
      journalId: 'legacy-order-state-stale', kind: 'terminal-draft-state', attachmentId: base.attachmentId,
      revision: 1, draft: { ...base, state: 'frozen' },
    }), error => error?.code === 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER');
    const row = handle.db.dbFor('terminal_draft_images')
      .prepare('SELECT revision, state FROM terminal_draft_images WHERE attachment_id = ?').get(base.attachmentId);
    assert.deepEqual(row, { revision: 2, state: 'ready' });
  } finally {
    handle.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('deleting an image row preserves a shared blob while another upload awaits projection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-image-delete-shared-'));
  const handle = freshDb(dir);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let store;
  let pending;
  try {
    const db = handle.db;
    store = await createMediaStore({ ...persistedStoreOptions(db, dir, 'image-delete-shared'),
      async projectEntry(entry) {
        if (entry.kind === 'image-row' && entry.requestId === 'second-upload') {
          entered.resolve();
          await release.promise;
        }
        return db.applyMediaJournalEntry(entry);
      },
    });
    const first = await store.saveImage({ filename: 'same.png', mimeType: 'image/png', buffer: PNG,
      requestId: 'first-upload', awaitRow: true });
    pending = store.saveImage({ filename: 'same.png', mimeType: 'image/png', buffer: PNG,
      requestId: 'second-upload', awaitRow: true });
    await entered.promise;
    await db.deleteImage(first.id);
    assert.equal(db.getImage(first.id), undefined, 'the requested row is removed');
    release.resolve();
    const second = await pending;
    assert.notEqual(second.id, first.id);
    assert.equal(second.path, first.path, 'identical uploads share their immutable content path');
    assert.equal(second._timing.wrote, false, 'the second upload reused the existing blob');
    assert.equal(db.getImage(second.id).file_path, first.path);
    assert.deepEqual(await fs.promises.readFile(second.path), PNG,
      'row deletion must preserve a blob already reused by an upload awaiting projection');
  } finally {
    release.resolve();
    try { await pending; } finally {
      try { await store?.close(); } finally {
        handle.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test('retained physical delivery attempts protect draft files across destructive maintenance', async t => {
  for (const action of ['purge', 'prune', 'image-delete', 'replace', 'withdrawn-prune', 'session-delete',
    'prompt-delete', 'prompt-child-delete', 'replica-prompt-delete']) {
    await t.test(action, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-retention-'));
      const handle = freshDb(dir);
      let store;
      try {
        const db = handle.db;
        const sessionId = 'retention-' + action;
        seedDraftSession(db, dir, sessionId);
        store = await createMediaStore(persistedStoreOptions(db, dir, sessionId));
        const draft = await store.createDraft({ sessionId, requestId: 'request', provider: 'codex',
          filename: 'paste.png', mimeType: 'image/png', buffer: PNG });
        await store.beginDraftDelivery({ sessionId, attachmentId: draft.attachmentId,
          attemptId: 'physical-attempt', expectedRevision: draft.revision, awaitProjection: true });
        const claim = { grantNonce: 'retained-nonce', expectedRevision: draft.revision };
        assert.equal((await db.admitTerminalDraftImageDelivery(sessionId, draft.attachmentId, 'physical-attempt', claim)).dispatchGranted, true);
        const original = await store.getDraftInternal(sessionId, draft.attachmentId);
        const imageId = db.getDomainDb('core').prepare('SELECT current_image_id FROM terminal_draft_images WHERE attachment_id = ?')
          .get(draft.attachmentId).current_image_id;
        if (action === 'purge') {
          await store.setDraftState({ sessionId, attachmentId: draft.attachmentId, state: 'orphaned', awaitProjection: true });
          const refused = await store.purgeDraft({ sessionId, attachmentId: draft.attachmentId });
          assert.equal(refused.deleted, false);
          assert.equal(refused.reason, 'dispatch-admitted');
          await store.flush();
          assert.equal(db.listPurgedDraftAttachmentIds().includes(draft.attachmentId), false,
            'refused purge must not mint a permanent deletion receipt');
          await store.createDraft({ sessionId, requestId: 'later-request', provider: 'codex',
            filename: 'later.png', mimeType: 'image/png', buffer: PNG });
          await store.flush();
        } else if (action === 'prune' || action === 'withdrawn-prune') {
          if (action === 'withdrawn-prune') {
            assert.equal((await db.withdrawTerminalDraftImageDelivery(sessionId, draft.attachmentId, 'physical-attempt',
              { ...claim, evidence: 'preflight-refused' })).ok, true);
          }
          const pruned = await db.pruneTerminalDraftImages({ now: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000 });
          assert.equal(pruned.deleted, action === 'withdrawn-prune' ? 1 : 0);
        } else if (action === 'image-delete') {
          await assert.rejects(() => db.deleteImage(imageId), error => error?.code === 'CTM_DRAFT_DELIVERY_RETAINED');
        } else if (action === 'session-delete') {
          await db.deleteCtmSession(sessionId);
          assert.equal(db.getDomainDb('core').prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(sessionId), undefined);
          assert.equal((await db.pruneTerminalDraftImages({ now: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000 })).deleted, 0);
        } else if (action.includes('prompt')) {
          const core = db.getDomainDb('core');
          const peer = 'retention-peer';
          const syncEntry = (seq, op) => ({ seq, operationId: 'retention-' + op, entityType: 'prompt',
            entityId: 'remote-prompt', op, payload: { title: 'retained-prompt', content: 'resource retention' },
            originInstanceId: peer, currentOwnerInstanceId: peer });
          if (action === 'replica-prompt-delete') {
            assert.equal(db.applySyncEntries({ sourceInstanceId: peer, entries: [syncEntry(1, 'upsert')] }).applied, 1);
          } else {
            await db.createPrompt({ title: 'retained-prompt', content: 'resource retention' });
          }
          const parentId = core.prepare('SELECT id FROM prompts WHERE title = ?').get('retained-prompt').id;
          let imagePromptId = parentId;
          if (action === 'prompt-child-delete') {
            await db.createPrompt({ title: 'retained-child', content: 'child resource', parent_id: parentId });
            imagePromptId = core.prepare('SELECT id FROM prompts WHERE title = ?').get('retained-child').id;
          }
          core.prepare('UPDATE images SET prompt_id = ? WHERE id = ?').run(imagePromptId, imageId);
          if (action === 'replica-prompt-delete') {
            assert.equal(db.applySyncEntries({ sourceInstanceId: peer, entries: [syncEntry(2, 'delete')] }).applied, 1);
          } else {
            await db.deletePrompt(parentId);
          }
          assert.equal(core.prepare('SELECT 1 FROM prompts WHERE id = ?').get(parentId), undefined);
          const retainedImage = core.prepare('SELECT prompt_id FROM images WHERE id = ?').get(imageId);
          assert.ok(retainedImage, 'prompt deletion must preserve the admitted image row');
          assert.equal(retainedImage.prompt_id, null);
          assert.equal(core.prepare('SELECT current_image_id FROM terminal_draft_images WHERE attachment_id = ?')
            .get(draft.attachmentId).current_image_id, imageId);
        } else {
          await store.applyDraft({ sessionId, attachmentId: draft.attachmentId, expectedRevision: draft.revision,
            filename: 'edited.png', mimeType: 'image/png', buffer: PNG });
          await store.flush();
        }
        assert.equal(fs.existsSync(original.workingPath), action !== 'withdrawn-prune',
          'only a proven no-dispatch withdrawal permits working-file removal');
        assert.ok(db.getDomainDb('core').prepare('SELECT 1 FROM terminal_draft_delivery_ledger WHERE attachment_id = ? AND attempt_id = ?')
          .get(draft.attachmentId, 'physical-attempt'), 'maintenance retains the physical attempt evidence');
      } finally {
        try { await store?.close(); }
        finally { handle.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
      }
    });
  }
});

// The
// draft-create cancellation lookup runs on the read pool (a WAL reader) instead of the serial
// write queue, keeps the same boolean verdict, and falls back to the write queue only when the
// pool cannot answer.

test('the cancellation lookup answers through the read pool while the write queue is blocked', async () => {
  let writeCalls = 0;
  const readCalls = [];
  const options = buildMediaStoreOptions({
    dataDir: 'wp2-ac2a', bootId: 'wp2-ac2a', registry: {}, assertDraftOwner: () => 'owner',
    onDrainProgress: () => {}, getDbPath: () => '/tmp/wp2-ac2a.db',
    runDbWorkerOp: () => { writeCalls += 1; return new Promise(() => {}); }, // never answers
    runReadPoolOp: (op, payload, optionsArg) => { readCalls.push([op, payload, optionsArg]); return Promise.resolve(false); },
  });
  const result = await settleWithin(options.lookupCancelledDraftRequest('session', 'request'), 2000, 'Lookup');
  assert.equal(result, false);
  assert.equal(writeCalls, 0, 'the blocked write queue was never touched');
  assert.deepEqual(readCalls, [[
    'hasTerminalDraftRequestCancellation',
    { dbPath: '/tmp/wp2-ac2a.db', sessionId: 'session', requestId: 'request' },
    { requestClass: 'interactive', timeoutMs: LOOKUP_TIMEOUT_MS },
  ]]);
});

test('a read-pool admission rejection or a missing pool falls back to the write queue; a genuine query error propagates', async () => {
  const writeQueueArgs = (sessionId, requestId) => ['hasTerminalDraftRequestCancellation',
    { sessionId, requestId }, { priority: 'high', requestClass: 'user-blocking', timeoutMs: LOOKUP_TIMEOUT_MS }];
  const build = ({ runReadPoolOp }) => {
    const calls = [];
    const options = buildMediaStoreOptions({
      dataDir: 'wp2-ac2e', bootId: 'wp2-ac2e', registry: {}, assertDraftOwner: () => 'owner',
      onDrainProgress: () => {}, getDbPath: () => '/tmp/wp2-ac2e.db',
      runDbWorkerOp: (...args) => { calls.push(['write', args]); return Promise.resolve(true); },
      runReadPoolOp,
    });
    return { options, calls };
  };

  // Every pool-admission code names a pool state, not the data: the write queue answers.
  for (const code of [
    'QUEUE_FULL', 'CTM_READ_POOL_DISABLED', 'CTM_READ_POOL_INACTIVE', 'CTM_READ_POOL_REQUEST_EXPIRED',
    'CTM_READ_POOL_BREAKER_OPEN', 'CTM_READ_POOL_UNAVAILABLE', 'CTM_READ_POOL_SLOT_TIMEOUT',
    'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED',
  ]) {
    const { options, calls } = build({
      runReadPoolOp: () => { calls.push(['read']); return Promise.reject(Object.assign(new Error('pool down'), { code })); },
    });
    assert.equal(await options.lookupCancelledDraftRequest('session', 'request'), true, code);
    assert.deepEqual(calls, [['read'], ['write', writeQueueArgs('session', 'request')]], code);
  }

  // No pool was injected at all: the write queue is the whole path.
  {
    const { options, calls } = build({ runReadPoolOp: undefined });
    assert.equal(await options.lookupCancelledDraftRequest('session', 'request'), true);
    assert.deepEqual(calls, [['write', writeQueueArgs('session', 'request')]]);
  }

  // A genuine query error is NOT an admission failure: it propagates (never "not cancelled").
  {
    const queryError = Object.assign(new Error('no such table: terminal_draft_request_cancellations'), { code: 'SQLITE_ERROR' });
    const { options, calls } = build({ runReadPoolOp: () => { calls.push(['read']); return Promise.reject(queryError); } });
    await assert.rejects(options.lookupCancelledDraftRequest('session', 'request'), (error) => error === queryError);
    assert.deepEqual(calls, [['read']], 'a real query error never falls through to the write queue');
  }

  // A pool answer that resolves is returned verbatim; the write queue stays idle.
  {
    const { options, calls } = build({ runReadPoolOp: () => { calls.push(['read']); return Promise.resolve(true); } });
    assert.equal(await options.lookupCancelledDraftRequest('session', 'request'), true);
    assert.deepEqual(calls, [['read']]);
  }
});

test('the read-pool lookup gives the same verdict as the write-queue path and a missing table still throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp2-read-pool-'));
  const handle = freshDb(dir);
  let store;
  try {
    const db = handle.db;
    seedDraftSession(db, dir, 'wp2-read-pool');
    const writeLookups = [];
    const runDbWorkerOp = (...args) => {
      if (args[0] === 'hasTerminalDraftRequestCancellation') { writeLookups.push(args); return new Promise(() => {}); }
      return Promise.resolve({});
    };
    const runReadPoolOp = (op, payload) => Promise.resolve().then(() => runExtensionOp(op, payload, {
      readonlyRoutedDb: () => db.getDomainDb('core'),
      transferJson: (value) => value,
    }));
    const options = buildMediaStoreOptions({
      dataDir: dir, bootId: 'wp2-read-pool', registry: {}, assertDraftOwner: () => 'local-test',
      onDrainProgress: () => {}, runDbWorkerOp, runReadPoolOp,
      getDbPath: () => path.join(dir, 'task-manager.db'),
    });
    store = await createMediaStore({ ...options, scheduleReconcile: () => {} });
    const upload = (requestId) => ({ sessionId: 'wp2-read-pool', provider: 'codex', requestId,
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG });

    // No cancellation yet, and the write queue never answers — the create still proceeds.
    const created = await settleWithin(store.createDraft(upload('fresh')), 5000, 'Create');
    assert.equal(created.state, 'ready');
    assert.equal(writeLookups.length, 0, 'the lookup never entered the blocked write queue');

    // A cancellation committed before the create is seen by the read pool and refuses it,
    // exactly as the write-queue path would.
    db.getDomainDb('core').prepare(`INSERT INTO terminal_draft_request_cancellations
      (session_id, request_id, cancelled_at_ms) VALUES (?, ?, ?)`).run('wp2-read-pool', 'cancelled', 1);
    await assert.rejects(settleWithin(store.createDraft(upload('cancelled')), 5000, 'Create'),
      { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    assert.equal(writeLookups.length, 0, 'the verdict came from the read pool, not the write queue');

    // The read-pool handler keeps the write path's /no such table/ contract: a missing table throws.
    db.getDomainDb('core').exec('DROP TABLE terminal_draft_request_cancellations');
    assert.throws(() => runExtensionOp('hasTerminalDraftRequestCancellation',
      { dbPath: path.join(dir, 'task-manager.db'), sessionId: 'wp2-read-pool', requestId: 'fresh' },
      { readonlyRoutedDb: () => db.getDomainDb('core'), transferJson: (value) => value }), /no such table/);
  } finally {
    try { if (store) await store.close(); }
    finally { handle.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
