'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PNG_A = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
const PNG_B = Buffer.concat([PNG_A, Buffer.from('revision-two')]);
let db;
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-drafts-'));
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_INSTANCE_ID = 'draft-owner';
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  db.initDb();
  db.addStartupTask('session-a', 'Session A', 'bash', [], tmpDir);
});

after(() => {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('draft creation exposes safe metadata while retaining a stable owner-only working path', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'paste.png',
  });
  assert.equal(created.revision, 1);
  assert.equal(created.state, 'ready');
  assert.equal(created.ownerHostId, 'draft-owner');
  assert.equal('workingPath' in created, false);
  assert.match(created.previewUrl, /^\/api\/sessions\/session-a\/image-drafts\//);

  const internal = db.getTerminalDraftImageInternal('session-a', created.attachmentId);
  assert.ok(internal.workingPath.startsWith(path.join(tmpDir, 'terminal-drafts')));
  assert.deepEqual(fs.readFileSync(internal.workingPath), PNG_A);
});

test('draft creation is idempotent per client request without deduplicating intentional repeats', async () => {
  const first = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', ordinal: 1, requestId: 'paste-request-1',
    buffer: PNG_A, mimeType: 'image/png', filename: 'paste.png',
  });
  const replay = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', ordinal: 1, requestId: 'paste-request-1',
    buffer: PNG_A, mimeType: 'image/png', filename: 'paste.png',
  });
  const intentionalRepeat = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', ordinal: 2, requestId: 'paste-request-2',
    buffer: PNG_A, mimeType: 'image/png', filename: 'paste.png',
  });

  assert.equal(replay.attachmentId, first.attachmentId);
  assert.notEqual(intentionalRepeat.attachmentId, first.attachmentId);
  assert.equal(db.dbFor('terminal_draft_images').prepare(
    "SELECT COUNT(*) AS count FROM terminal_draft_images WHERE session_id = ? AND current_hash = ? AND client_request_id != ''"
  ).get('session-a', db.dbFor('terminal_draft_images').prepare(
    'SELECT current_hash FROM terminal_draft_images WHERE attachment_id = ?'
  ).get(first.attachmentId).current_hash).count, 2);

  await assert.rejects(
    db.createTerminalDraftImage({
      sessionId: 'session-a', provider: 'claude', ordinal: 1, requestId: 'paste-request-1',
      buffer: PNG_B, mimeType: 'image/png', filename: 'paste.png',
    }),
    error => error && error.code === 'CTM_DRAFT_IDEMPOTENCY_CONFLICT',
  );
});

test('provider delivery is durable, attempt-scoped, and only attached after acknowledgement', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', ordinal: 1, requestId: 'delivery-request-1',
    buffer: PNG_A, mimeType: 'image/png', filename: 'delivery.png',
  });

  const pending = await db.beginTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'delivery-attempt-1', { expectedRevision: created.revision },
  );
  assert.equal(pending.state, 'delivery_pending');
  assert.equal(pending.deliveryAttemptId, 'delivery-attempt-1');
  assert.equal(pending.deliveryConfirmed, false);

  await assert.rejects(
    db.beginTerminalDraftImageDelivery(
      'session-a', created.attachmentId, 'delivery-attempt-recovered', { expectedRevision: created.revision },
    ),
    error => error && error.code === 'CTM_DRAFT_DELIVERY_IN_FLIGHT',
  );

  const superseding = await db.beginTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'delivery-attempt-recovered',
    { expectedRevision: created.revision, supersedeAttemptId: 'delivery-attempt-1' },
  );
  assert.equal(superseding.state, 'delivery_pending');
  assert.equal(superseding.deliveryAttemptId, 'delivery-attempt-recovered');
  await assert.rejects(
    db.completeTerminalDraftImageDelivery(
      'session-a', created.attachmentId, 'delivery-attempt-1', 'attached', { expectedRevision: created.revision },
    ),
    error => error && error.code === 'CTM_DRAFT_DELIVERY_SUPERSEDED',
  );

  const failed = await db.completeTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'delivery-attempt-recovered', 'failed',
    { expectedRevision: created.revision, reason: 'Provider did not acknowledge the image' },
  );
  assert.equal(failed.state, 'failed');
  assert.match(failed.stateReason, /did not acknowledge/);
  assert.equal(failed.deliveryConfirmed, false);

  const retry = await db.beginTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'delivery-attempt-2', { expectedRevision: created.revision },
  );
  assert.equal(retry.state, 'delivery_pending');
  await assert.rejects(
    db.completeTerminalDraftImageDelivery(
      'session-a', created.attachmentId, 'delivery-attempt-1', 'attached', { expectedRevision: created.revision },
    ),
    error => error && error.code === 'CTM_DRAFT_DELIVERY_SUPERSEDED',
  );

  const attached = await db.completeTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'delivery-attempt-2', 'attached', {
      expectedRevision: created.revision,
      providerOrdinal: 11,
    },
  );
  assert.equal(attached.state, 'attached');
  assert.equal(attached.ordinal, 11, 'the provider-confirmed session ordinal replaces the provisional draft ordinal');
  assert.equal(attached.deliveryConfirmed, true);
  assert.ok(attached.deliveryConfirmedAt);
});

test('delivery timeout is durable as unconfirmed and can later be promoted by the same attempt', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', ordinal: 2, requestId: 'unconfirmed-request',
    buffer: PNG_A, mimeType: 'image/png', filename: 'unconfirmed.png',
  });
  await db.beginTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'unconfirmed-attempt', { expectedRevision: created.revision },
  );
  const unconfirmed = await db.completeTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'unconfirmed-attempt', 'unconfirmed', {
      expectedRevision: created.revision,
      reason: 'Provider token was not observed yet',
    },
  );
  assert.equal(unconfirmed.state, 'unconfirmed');
  assert.equal(unconfirmed.deliveryConfirmed, false);
  assert.match(unconfirmed.stateReason, /not observed/);

  const provisionalFailure = await db.completeTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'unconfirmed-attempt', 'failed', {
      expectedRevision: created.revision,
      reason: 'Provider composer was cleared before the image was confirmed',
    },
  );
  assert.equal(provisionalFailure.state, 'failed');

  const attached = await db.completeTerminalDraftImageDelivery(
    'session-a', created.attachmentId, 'unconfirmed-attempt', 'attached', {
      expectedRevision: created.revision,
      providerOrdinal: 9,
    },
  );
  assert.equal(attached.state, 'attached');
  assert.equal(attached.ordinal, 9);
  assert.equal(attached.deliveryConfirmed, true);
});

test('stale delivery and freeze states recover to failed while attached rows stay intact', async () => {
  const pending = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', requestId: 'stale-pending',
    buffer: PNG_A, mimeType: 'image/png', filename: 'pending.png',
  });
  await db.beginTerminalDraftImageDelivery(
    'session-a', pending.attachmentId, 'stale-attempt', { expectedRevision: pending.revision },
  );
  const frozen = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', requestId: 'stale-frozen',
    buffer: PNG_A, mimeType: 'image/png', filename: 'frozen.png',
  });
  await db.setTerminalDraftImageState('session-a', frozen.attachmentId, 'frozen');
  const attached = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', requestId: 'fresh-attached',
    buffer: PNG_A, mimeType: 'image/png', filename: 'attached.png',
  });
  await db.beginTerminalDraftImageDelivery(
    'session-a', attached.attachmentId, 'attached-attempt', { expectedRevision: attached.revision },
  );
  await db.completeTerminalDraftImageDelivery(
    'session-a', attached.attachmentId, 'attached-attempt', 'attached', { expectedRevision: attached.revision, providerOrdinal: 10 },
  );
  db.dbFor('terminal_draft_images').prepare("UPDATE terminal_draft_images SET updated_at = '2000-01-01 00:00:00' WHERE attachment_id IN (?, ?)")
    .run(pending.attachmentId, frozen.attachmentId);

  const recovered = await db.reconcileStaleTerminalDraftImages({
    sessionId: 'session-a', now: Date.now(), staleMs: 2 * 60 * 1000,
  });
  assert.deepEqual(recovered.map(item => item.attachmentId).sort(), [frozen.attachmentId, pending.attachmentId].sort());
  assert.ok(recovered.every(item => item.state === 'failed' && /interrupted/i.test(item.stateReason)));
  assert.equal(db.getTerminalDraftImageInternal('session-a', attached.attachmentId).state, 'attached');
});

test('apply creates an immutable revision and atomically replaces bytes behind the same working path', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'edit.png',
  });
  const before = db.getTerminalDraftImageInternal('session-a', created.attachmentId);
  const updated = await db.applyTerminalDraftImage({
    sessionId: 'session-a', attachmentId: created.attachmentId, expectedRevision: 1, buffer: PNG_B,
    mimeType: 'image/png', filename: 'edit.png',
  });
  const afterInternal = db.getTerminalDraftImageInternal('session-a', created.attachmentId);
  assert.equal(updated.revision, 2);
  assert.equal(afterInternal.workingPath, before.workingPath);
  assert.deepEqual(fs.readFileSync(afterInternal.workingPath), PNG_B);
  assert.equal(db.listTerminalDraftImageRevisions(created.attachmentId).length, 2);
  await assert.rejects(
    db.applyTerminalDraftImage({ sessionId: 'session-a', attachmentId: created.attachmentId, expectedRevision: 1, buffer: PNG_A, mimeType: 'image/png' }),
    error => error && error.code === 'CTM_DRAFT_REVISION_CONFLICT',
  );
});

test('concurrent edits serialize so a rejected stale edit cannot replace the winning working bytes', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'race.png',
  });
  const winning = Buffer.concat([PNG_A, Buffer.from('winner')]);
  const stale = Buffer.concat([PNG_A, Buffer.from('stale')]);
  const results = await Promise.allSettled([
    db.applyTerminalDraftImage({ sessionId: 'session-a', attachmentId: created.attachmentId, expectedRevision: 1, buffer: winning, mimeType: 'image/png' }),
    db.applyTerminalDraftImage({ sessionId: 'session-a', attachmentId: created.attachmentId, expectedRevision: 1, buffer: stale, mimeType: 'image/png' }),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter(item => item.status === 'rejected' && item.reason.code === 'CTM_DRAFT_REVISION_CONFLICT').length, 1);
  const internal = db.getTerminalDraftImageInternal('session-a', created.attachmentId);
  assert.deepEqual(fs.readFileSync(internal.workingPath), winning);
});

test('reserved image canary identity requires the closed internal system-probe capability', async () => {
  const sessionId = '__ctm_image_canary__:5e553eb6-5e55-4912-86a9-24d480808b8d';
  const probePng = Buffer.concat([PNG_A, Buffer.from('canary-purge')]);
  await assert.rejects(
    db.createTerminalDraftImage({
      sessionId, provider: 'canary', buffer: PNG_A, mimeType: 'image/png', filename: 'probe.png',
    }),
    error => error && error.code === 'CTM_DRAFT_SESSION_NOT_FOUND',
  );
  await assert.rejects(
    db.createTerminalDraftImage({
      sessionId: '__ctm_image_canary__:not-a-uuid', systemProbe: true,
      provider: 'canary', buffer: PNG_A, mimeType: 'image/png', filename: 'probe.png',
    }),
    error => error && error.code === 'CTM_DRAFT_SESSION_NOT_FOUND',
  );

  const created = await db.createTerminalDraftImage({
    sessionId,
    systemProbe: true,
    provider: 'canary',
    requestId: 'probe-1',
    buffer: probePng,
    mimeType: 'image/png',
    filename: 'probe.png',
  });
  assert.equal(created.state, 'ready');
  const internal = db.getTerminalDraftImageInternal(sessionId, created.attachmentId, { systemProbe: true });
  const imageRow = db.dbFor('terminal_draft_images').prepare(`SELECT i.id, i.file_path
    FROM terminal_draft_images d JOIN images i ON i.id = d.current_image_id
    WHERE d.attachment_id = ?`).get(created.attachmentId);

  const orphaned = await db.setTerminalDraftImageState(
    sessionId,
    created.attachmentId,
    'orphaned',
    { expectedRevision: created.revision, systemProbe: true },
  );
  assert.equal(orphaned.state, 'orphaned');
  assert.deepEqual(await db.purgeTerminalDraftImage(sessionId, created.attachmentId, {
    expectedRevision: created.revision,
    systemProbe: true,
  }), { deleted: true });
  assert.equal(db.dbFor('terminal_draft_images').prepare(
    'SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?'
  ).get(created.attachmentId), undefined);
  assert.equal(db.dbFor('images').prepare('SELECT 1 FROM images WHERE id = ?').get(imageRow.id), undefined);
  assert.equal(fs.existsSync(internal.workingPath), false);
  assert.equal(fs.existsSync(imageRow.file_path), false);
});

test('mirrored session ownership cannot create or resolve provider working paths', async () => {
  db.dbFor('startup_tasks').prepare("UPDATE startup_tasks SET current_owner_instance_id = 'peer-host' WHERE ctm_session_id = 'session-a'").run();
  await assert.rejects(
    db.createTerminalDraftImage({ sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png' }),
    error => error && error.code === 'CTM_SESSION_OWNER_MISMATCH',
  );
});

test('retention removes expired terminal rows and managed working files', async () => {
  db.dbFor('startup_tasks').prepare("UPDATE startup_tasks SET current_owner_instance_id = 'draft-owner' WHERE ctm_session_id = 'session-a'").run();
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'old.png',
  });
  const internal = db.getTerminalDraftImageInternal('session-a', created.attachmentId);
  await db.setTerminalDraftImageState('session-a', created.attachmentId, 'submitted');
  db.dbFor('terminal_draft_images').prepare("UPDATE terminal_draft_images SET updated_at = '2000-01-01T00:00:00.000Z' WHERE attachment_id = ?").run(created.attachmentId);
  const result = await db.pruneTerminalDraftImages({ now: Date.now(), terminalTtlMs: 60 * 1000 });
  assert.ok(result.deleted >= 1);
  assert.equal(fs.existsSync(internal.workingPath), false);
});

// Regressions for the compatibility SQL lane in db.js:
// It is a version allocator only for its own
// lane, keeps the legacy ordinal mapping while persisting distinct observed fields, writes permanent
// purge markers atomically with a direct deletion, and no longer restamps draft ownership.

test('compatibility lane allocates lifecycle versions and persists distinct observed evidence', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', ordinal: 3, buffer: PNG_A, mimeType: 'image/png', filename: 'lifecycle.png',
  });
  assert.equal(created.stateVersion, 1, 'a new creation starts at 1');
  assert.equal(created.providerOrdinal, null);
  assert.equal(created.providerLabel, '');

  const applied = await db.applyTerminalDraftImage({
    sessionId: 'session-a', attachmentId: created.attachmentId, expectedRevision: 1,
    buffer: PNG_B, mimeType: 'image/png', filename: 'lifecycle.png',
  });
  assert.equal(applied.stateVersion, 2);

  const frozen = await db.setTerminalDraftImageState('session-a', created.attachmentId, 'frozen', {
    expectedRevision: applied.revision,
  });
  assert.equal(frozen.stateVersion, 3);

  const deliverable = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'claude', ordinal: 4, buffer: PNG_A, mimeType: 'image/png', filename: 'delivery.png',
  });
  const pending = await db.beginTerminalDraftImageDelivery('session-a', deliverable.attachmentId, 'attempt-lifecycle', {
    expectedRevision: deliverable.revision,
  });
  assert.equal(pending.stateVersion, 2);

  const attached = await db.completeTerminalDraftImageDelivery(
    'session-a', deliverable.attachmentId, 'attempt-lifecycle', 'attached', {
      expectedRevision: deliverable.revision, providerOrdinal: 11, providerLabel: '11',
    },
  );
  assert.equal(attached.stateVersion, 3);
  assert.equal(attached.ordinal, 11, 'the legacy provider_ordinal mapping is preserved');
  assert.equal(attached.providerOrdinal, 11);
  assert.equal(attached.providerLabel, '11');

  const unobserved = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', ordinal: 7, buffer: PNG_A, mimeType: 'image/png', filename: 'plain.png',
  });
  await db.beginTerminalDraftImageDelivery('session-a', unobserved.attachmentId, 'attempt-plain', {
    expectedRevision: unobserved.revision,
  });
  const plainAttached = await db.completeTerminalDraftImageDelivery(
    'session-a', unobserved.attachmentId, 'attempt-plain', 'attached', { expectedRevision: unobserved.revision },
  );
  assert.equal(plainAttached.ordinal, 7, 'the staging ordinal is never promoted to observed evidence');
  assert.equal(plainAttached.providerOrdinal, null);
  assert.equal(plainAttached.providerLabel, '');
});

test('an overflowing compatibility-lane version fails before any write', async () => {
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'overflow.png',
  });
  db.dbFor('terminal_draft_images').prepare('UPDATE terminal_draft_images SET state_version = ? WHERE attachment_id = ?')
    .run(Number.MAX_SAFE_INTEGER, created.attachmentId);
  await assert.rejects(
    db.setTerminalDraftImageState('session-a', created.attachmentId, 'frozen'),
    error => error && error.code === 'CTM_DRAFT_STATE_VERSION_OVERFLOW',
  );
  await assert.rejects(
    db.beginTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-overflow'),
    error => error && error.code === 'CTM_DRAFT_STATE_VERSION_OVERFLOW',
  );
  const row = db.dbFor('terminal_draft_images')
    .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?').get(created.attachmentId);
  assert.equal(row.state, 'ready');
  assert.equal(row.state_version, Number.MAX_SAFE_INTEGER);
});

test('direct purge and retention deletion write permanent applied markers atomically', async () => {
  const purged = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'purge-marker.png',
  });
  await db.setTerminalDraftImageState('session-a', purged.attachmentId, 'orphaned');
  assert.deepEqual(await db.purgeTerminalDraftImage('session-a', purged.attachmentId, {
    expectedRevision: purged.revision,
  }), { deleted: true });
  assert.ok(db.listPurgedDraftAttachmentIds().includes(purged.attachmentId),
    'the direct SQL deletion left its permanent marker in the same transaction');
  const stale = db.applyMediaJournalEntry({
    journalId: 'stale-replay-after-direct-purge', kind: 'terminal-draft-create', attachmentId: purged.attachmentId,
    revision: 1, draft: { attachmentId: purged.attachmentId, sessionId: 'session-a', revision: 1, state: 'ready' },
  });
  assert.equal(stale.suppressed, true);
  assert.equal(db.dbFor('terminal_draft_images')
    .prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(purged.attachmentId), undefined);

  const pruned = await db.createTerminalDraftImage({
    sessionId: 'session-a', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'prune-marker.png',
  });
  await db.setTerminalDraftImageState('session-a', pruned.attachmentId, 'submitted');
  db.dbFor('terminal_draft_images').prepare("UPDATE terminal_draft_images SET updated_at = '2000-01-01T00:00:00.000Z' WHERE attachment_id = ?")
    .run(pruned.attachmentId);
  const result = await db.pruneTerminalDraftImages({ now: Date.now(), terminalTtlMs: 60 * 1000 });
  assert.ok(result.deleted >= 1);
  assert.ok(db.listPurgedDraftAttachmentIds().includes(pruned.attachmentId),
    'retention deletion wrote the same permanent marker atomically');
});

test('owner-lineage restamp no longer rewrites draft canonical ownership', () => {
  const currentId = db.getCurrentHostedInstanceId();
  const created = db.dbFor('terminal_draft_images').prepare(
    `INSERT INTO terminal_draft_images (attachment_id, session_id, owner_host_instance_id, working_path,
       current_filename, current_hash, revision, state)
     VALUES ('att-lineage', 'session-a', 'stale-owner', '/tmp/att-lineage.png', 'x.png', 'hash', 1, 'ready')`
  ).run();
  assert.equal(created.changes, 1);
  db.dbFor('instance_lineage').prepare(
    'INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at) VALUES (?, ?, ?, ?)'
  ).run('stale-owner', currentId, 'test-lineage', new Date().toISOString());
  const result = db.restampOwnerLineage({ currentId });
  assert.equal(result.ok, true);
  assert.equal('terminal_draft_images' in result.restamped, false,
    'draft canonical ownership is normalized by the media-store allocator, not this SQL transaction');
  const row = db.dbFor('terminal_draft_images')
    .prepare('SELECT owner_host_instance_id FROM terminal_draft_images WHERE attachment_id = ?').get('att-lineage');
  assert.equal(row.owner_host_instance_id, 'stale-owner');
});

test('startup retirement only orphans drafts the media store did not serialize', async () => {
  db.addStartupTask('session-store-owned', 'Store owned', 'bash', [], tmpDir);
  db.addStartupTask('session-sql-owned', 'Sql owned', 'bash', [], tmpDir);
  const storeOwned = await db.createTerminalDraftImage({
    sessionId: 'session-store-owned', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'store-owned.png',
  });
  const sqlOwned = await db.createTerminalDraftImage({
    sessionId: 'session-sql-owned', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'sql-owned.png',
  });
  db.removeStartupTask('session-store-owned', { draftsSerializedByMediaStore: true });
  db.removeStartupTask('session-sql-owned');
  // Both sessions' startup rows are gone, so read the draft rows directly (no owner assertion).
  const draftState = (attachmentId) => db.dbFor('terminal_draft_images')
    .prepare('SELECT state FROM terminal_draft_images WHERE attachment_id = ?').get(attachmentId).state;
  assert.equal(draftState(storeOwned.attachmentId), 'ready',
    'the media-store lane owns this attachment; the legacy SQL lane must not write it');
  assert.equal(draftState(sqlOwned.attachmentId), 'orphaned');
});

test('a new draft is created at lifecycle version 1 and a canonical no-op setter preserves it', async () => {
  db.addStartupTask('session-versioned', 'Versioned', 'bash', [], tmpDir);
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-versioned', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'v1.png',
  });
  // Version 1 is allocated ATOMICALLY by the create INSERT, not by a compensating write.
  assert.equal(created.stateVersion, 1);
  const readRow = () => db.dbFor('terminal_draft_images')
    .prepare('SELECT state, state_version, updated_at FROM terminal_draft_images WHERE attachment_id = ?')
    .get(created.attachmentId);
  const afterCreate = readRow();
  assert.equal(afterCreate.state_version, 1);

  // A canonical no-op preserves the lifecycle version and skips the write.
  const noop = await db.setTerminalDraftImageState('session-versioned', created.attachmentId, 'ready', {
    expectedRevision: created.revision,
  });
  assert.equal(noop.stateVersion, 1);
  assert.deepEqual(readRow(), afterCreate, 'an idempotent setter must not rewrite the row');

  // If-Match is validated BEFORE the no-op decision, so a stale writer that
  // happens to propose the state the row is already in still gets a revision conflict.
  await assert.rejects(
    db.setTerminalDraftImageState('session-versioned', created.attachmentId, 'ready', { expectedRevision: 99 }),
    error => error && error.code === 'CTM_DRAFT_REVISION_CONFLICT',
    'a stale If-Match must not be laundered through the canonical no-op path',
  );
  assert.deepEqual(readRow(), afterCreate, 'the rejected stale setter left the row untouched');

  // A real canonical change advances the version by exactly one, and repeating it is a no-op again.
  const frozen = await db.setTerminalDraftImageState('session-versioned', created.attachmentId, 'frozen', {
    expectedRevision: created.revision,
  });
  assert.equal(frozen.stateVersion, 2);
  const refrozen = await db.setTerminalDraftImageState('session-versioned', created.attachmentId, 'frozen', {
    expectedRevision: created.revision,
  });
  assert.equal(refrozen.stateVersion, 2);
  assert.equal(readRow().state_version, 2);
});

test('legacy startup retirement advances the draft lifecycle version atomically and skips already-orphaned rows', async () => {
  db.addStartupTask('session-orphan-version', 'Orphan version', 'bash', [], tmpDir);
  const created = await db.createTerminalDraftImage({
    sessionId: 'session-orphan-version', provider: 'codex', buffer: PNG_A, mimeType: 'image/png', filename: 'orphan.png',
  });
  const readRow = () => db.dbFor('terminal_draft_images')
    .prepare('SELECT state, state_version FROM terminal_draft_images WHERE attachment_id = ?')
    .get(created.attachmentId);
  assert.equal(readRow().state_version, 1);

  db.removeStartupTask('session-orphan-version');
  assert.deepEqual(readRow(), { state: 'orphaned', state_version: 2 },
    'the legacy orphan UPDATE advances the durable version in the same statement as the state change');

  // Re-running retirement must not bump the version again (canonical no-op).
  db.removeStartupTask('session-orphan-version');
  assert.deepEqual(readRow(), { state: 'orphaned', state_version: 2 });
});

test('legacy same-attempt acknowledgement enriches scanner evidence and preserves public replay metadata', async () => {
  const created = await db.createTerminalDraftImage({ sessionId: 'session-a', provider: 'codex',
    buffer: PNG_A, mimeType: 'image/png', filename: 'late-ack.png' });
  await db.beginTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-late-ack', { expectedRevision: 1 });
  const written = await db.completeTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-late-ack', 'attached', { expectedRevision: 1 });
  const observed = await db.completeTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-late-ack', 'attached', {
    expectedRevision: 1, providerOrdinal: 11, providerLabel: '[Image #11]',
  });
  assert.equal(observed.providerOrdinal, 11);
  assert.equal(observed.providerLabel, '[Image #11]');
  assert.equal(observed.stateVersion, written.stateVersion + 1);
  assert.equal(observed.deliveryConfirmedAt, written.deliveryConfirmedAt);
  const duplicate = await db.completeTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-late-ack', 'attached', {
    expectedRevision: 1, providerOrdinal: 11, providerLabel: '[Image #11]',
  });
  assert.equal(duplicate.stateVersion, observed.stateVersion);
  assert.equal('workingPath' in duplicate, false, 'delivery replay has the same public projection as a first completion');
  await assert.rejects(db.completeTerminalDraftImageDelivery('session-a', created.attachmentId, 'attempt-late-ack', 'attached', {
    expectedRevision: 99,
  }), { code: 'CTM_DRAFT_REVISION_CONFLICT' });
});
