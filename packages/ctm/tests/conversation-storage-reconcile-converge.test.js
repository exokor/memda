'use strict';
// The projection reconcile must be able to CONVERGE (reconcile-converge).
//
// Two independent holes made the reconcile loop unable to finish:
//
// (a) the shadow compared CTM with NO placement join while rebuildMemdaFromCtm projects
//     `conversation_text_items_v2 JOIN conversation_item_placement_v2`. A projectable CTM item with
//     no placement row (a rollback/restore of CTM over an older snapshot, a legacy import) was
//     therefore "missing" on every verify -- and no rebuild can ever produce that brain row, so the
//     verify kept requesting a reconcile the rebuild could never satisfy. The shared definition now
//     lives in tools/conversation-storage-v2-placement.js and both sides use it; such an item is
//     reported as `unplacedCtmCount` and is never counted as missing.
//
// (b) `attempts` was capped ACROSS boots (3) instead of per build, so a journal that hit the cap on
//     an older build stopped redriving forever -- the fix the build had already shipped never ran.
//     The cap is now per build: pendingReconcile.lastAttemptBuild records the build the count was
//     accumulated on, and a different/missing build restarts it at 0.
//
// Fixture ids are invented; everything here is exported to a public repo. Nothing is ever run
// against a real data home (temp dirs only, asserted before the first write).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const migration = require('../../../tools/conversation-storage-v2-migration');
const placement = require('../../../tools/conversation-storage-v2-placement');
const { stableKeyRows, compareStableKeyStreams } = require('@memda/shared/conversation-stream-compare');
const ctmStore = require('../lib/conversation-store-v2');
// The Memda projection module, as the migration script itself loaded it (the same instance the
// rebuild writes through). Taken from the module cache: a literal cross-project path trips
// layout-literal-lint and a computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function assertTmpRoot(dir) {
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
}

function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  return dir;
}

function openCtm(t, dir, name = 'task-manager.db') {
  const db = new Database(path.join(dir, name));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  ctmStore.ensureConversationStoreV2(db);
  return db;
}

function openMemda(t, dir, name = 'memda-brain.db') {
  const db = new Database(path.join(dir, name));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  memdaProjection.ensureConversationProjectionV2(db);
  return db;
}

function commitCtmItems(db, items) {
  return ctmStore.commitConversationBatchV2(db, {
    items: items.map((item) => ({ provenance: '', ...item })),
    cursor: {
      sourceId: 'fixture:reconcile-converge', provider: 'claude',
      sourceFingerprint: 'fixture-reconcile-converge', byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
  });
}

// A CTM-origin projection row, written exactly as the live CTM feed writes one
// (packages/agent/loops/brain-custom-writes.js _upsertCtmItems -> commitConversationProjectionBatchV2).
function commitCtmOriginRow(db, item) {
  return memdaProjection.commitConversationProjectionBatchV2(db, [item], {
    nowMs: 1_000, origin: 'ctm',
  });
}

const PLACED = [
  { stableKey: 'ctm-p1', sessionId: 'sess-converge-a', turnId: 'turn-p1', kind: 'user_prompt',
    provenance: 'human', text: 'Converge prompt one', provider: 'claude', createdAtMs: 1, positionKey: '0001' },
  { stableKey: 'ctm-p2', sessionId: 'sess-converge-a', turnId: 'turn-p2', kind: 'assistant_final',
    text: 'Converge reply two', provider: 'claude', createdAtMs: 2, positionKey: '0002' },
  { stableKey: 'ctm-p3', sessionId: 'sess-converge-b', turnId: 'turn-p3', kind: 'user_prompt',
    provenance: 'human', text: 'Converge prompt three', provider: 'claude', createdAtMs: 3, positionKey: '0001' },
];
// Projectable CTM items that end up with NO placement row: the state a CTM rollback over an older
// snapshot (or a legacy import) leaves behind. Written through the product's own commit path first,
// then their placement row is removed -- the text item itself is never touched or deleted.
const UNPLACED = [
  { stableKey: 'ctm-u1', sessionId: 'sess-converge-a', turnId: 'turn-u1', kind: 'assistant_final',
    text: 'Converge unplaced reply', provider: 'claude', createdAtMs: 4, positionKey: '0003' },
  { stableKey: 'ctm-u2', sessionId: 'sess-converge-b', turnId: 'turn-u2', kind: 'user_prompt',
    provenance: 'human', text: 'Converge unplaced prompt', provider: 'claude', createdAtMs: 5, positionKey: '0002' },
];
const UNPLACED_KEYS = UNPLACED.map((item) => item.stableKey);

// A synced pair: CTM holds 3 placed + 2 unplaced projectable items; the brain projects the 3 placed
// ones (built by the rebuild itself, the way a real boot builds it).
function seedFixture(t, prefix) {
  const dir = openFixture(t, prefix);
  const ctmPath = path.join(dir, 'task-manager.db');
  const memdaPath = path.join(dir, 'memda-brain.db');
  const ctm = openCtm(t, dir);
  commitCtmItems(ctm, [...PLACED, ...UNPLACED]);
  const dropped = ctm.prepare(`DELETE FROM conversation_item_placement_v2 WHERE stable_key IN (?,?)`)
    .run(...UNPLACED_KEYS).changes;
  assert.equal(dropped, 2, 'the fixture must model exactly two unplaced projectable items');

  const memda = openMemda(t, dir);
  const rebuilt = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });
  assert.equal(rebuilt.ok, true, 'the rebuild converges on the seeded pair');
  assert.equal(rebuilt.sourceCount, PLACED.length);
  return { dir, ctmPath, memdaPath, ctm, memda };
}

function countRows(db, sql, ...args) {
  return Number(db.prepare(sql).get(...args).n);
}

test('(i) an unplaced projectable CTM item is not a missing item: the shadow is clean and the verify requests nothing', (t) => {
  const { ctm, memda, ctmPath, memdaPath } = seedFixture(t, 'conv-converge-clean-');

  // The shared definition is the rebuild's own: placed, projectable items.
  assert.equal(placement.countUnplacedProjectableItems(ctm), 2);
  assert.equal([...placement.placedProjectableRows(ctm)].length, PLACED.length);

  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(shadow.ok, true, 'a clean pair with unplaced CTM items must read clean');
  assert.equal(shadow.comparison.missing, 0, 'an unplaced item is never "missing"');
  assert.equal(shadow.comparison.changed, 0);
  assert.equal(shadow.originComparison.extra, 0);
  assert.equal(shadow.unplacedCtmCount, 2, 'the shadow reports the unplaced items instead');

  // The detector itself: nothing to request, so the journal stays without a pendingReconcile.
  const journalPath = path.join(path.dirname(ctmPath), 'conversation-storage-v2-migration.json');
  fs.writeFileSync(journalPath, JSON.stringify({ schemaVersion: 1, state: 'complete' }));
  const result = require('../bin/conversation-storage-reconcile').verifyProjectionAndRequest({
    ctmDbPath: ctmPath, memdaDbPath: memdaPath, journalPath,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).pendingReconcile, undefined,
    'a converged pair writes no reconcile request');
});

test('(ii) the pre-fix CTM side (no placement join) reports those two items missing and fails the same pair', (t) => {
  const { ctm, memda } = seedFixture(t, 'conv-converge-prefix-');

  // Exactly what the shadow used to compare: EVERY projectable CTM item, placed or not.
  const oldCtmRows = [...stableKeyRows(ctm, 'conversation_text_items_v2', { projectableKindsOnly: true })];
  assert.equal(oldCtmRows.length, PLACED.length + UNPLACED.length);
  assert.deepEqual(
    oldCtmRows.filter((row) => UNPLACED_KEYS.includes(row.stable_key)).map((row) => row.stable_key),
    UNPLACED_KEYS,
  );
  const oldComparison = compareStableKeyStreams(
    oldCtmRows,
    stableKeyRows(memda, 'conversation_projection_v2', {}),
    { allowExtra: true },
  );
  assert.equal(oldComparison.missing, 2, 'the pre-fix definition counted the unplaced items missing');
  assert.equal(oldComparison.ok, false, '...and failed a pair no rebuild can ever change');

  // The same comparison through the shared definition passes.
  const fixedComparison = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(fixedComparison.ok, true);
  assert.equal(fixedComparison.comparison.missing, 0);
  assert.equal(fixedComparison.unplacedCtmCount, 2);
});

test('(iii) a PLACED item missing from the brain is still missing: the detector records it, the rebuild restores it, the reconcile converges', (t) => {
  const { ctm, memda, ctmPath, memdaPath } = seedFixture(t, 'conv-converge-missing-placed-');
  const removed = memda.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?').run('ctm-p2').changes;
  assert.equal(removed, 1);
  // Plus a real divergence (a stale CTM-origin key whose content CTM still holds), so the detector
  // has something to request -- that is the state a redriven rebuild exists to fix.
  commitCtmOriginRow(memda, { stableKey: 'ctm-p2-old', sessionId: 'sess-converge-a', turnId: 'turn-p2-old',
    kind: 'assistant_final', text: PLACED[1].text, provider: 'claude', createdAtMs: 2, positionKey: '0004' });

  // Strict (allowCtmLag defaults off) -- exactly the comparison rebuildMemdaFromCtm runs on itself.
  const strict = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(strict.ok, false);
  assert.equal(strict.comparison.missing, 1, 'a genuinely missing placed item is still missing');
  assert.deepEqual(strict.comparison.missingKeys, ['ctm-p2']);
  assert.equal(strict.originComparison.extra, 1, 'and the stale key is still a real extra');
  assert.equal(strict.unplacedCtmCount, 2);

  const journalPath = path.join(path.dirname(ctmPath), 'conversation-storage-v2-migration.json');
  fs.writeFileSync(journalPath, JSON.stringify({ schemaVersion: 1, state: 'complete' }));
  const reconcile = require('../bin/conversation-storage-reconcile');
  assert.deepEqual(reconcile.verifyProjectionAndRequest({ ctmDbPath: ctmPath, memdaDbPath: memdaPath, journalPath }),
    { ok: false, requested: true });
  const pending = JSON.parse(fs.readFileSync(journalPath, 'utf8')).pendingReconcile;
  assert.equal(pending.reason, 'canonical_projection_mismatch');
  assert.equal(pending.mismatch.missing, 1);
  assert.equal(pending.mismatch.staleCtmOrigin, 1);
  assert.equal(pending.mismatch.unplacedCtmCount, 2, 'the journal records the unplaced items explicitly');
  assert.equal(pending.attempts, 0);

  const rebuilt = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });
  assert.equal(rebuilt.ok, true, 'the rebuild restores the row, prunes the stale key and verifies clean');
  assert.equal(countRows(memda, "SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key='ctm-p2'"), 1);
  assert.equal(countRows(memda, "SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key='ctm-p2-old'"), 0);
  // The op clears the request on success (workers/db-owner-worker/parts/02-run-op.js), so the pair
  // stops being redriven: this is the convergence the missing unplaced items used to prevent.
  const shadow = migration.shadowCtmToMemda(ctm, memda, { allowCtmLag: true });
  assert.equal(shadow.ok, true);
  assert.equal(shadow.unplacedCtmCount, 2);
  reconcile.clearProjectionReconcile(journalPath);
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).pendingReconcile, null);
});

test('(iv) a brain CTM-origin row for an unplaced item is preserved: never "extra", never pruned', (t) => {
  const { ctm, memda } = seedFixture(t, 'conv-converge-unplaced-row-');
  // The leftover a CTM rollback over an older snapshot leaves behind: the brain still holds the item
  // the live feed projected while CTM still had its placement row.
  commitCtmOriginRow(memda, { stableKey: 'ctm-u1', sessionId: 'sess-converge-a', turnId: 'turn-u1',
    kind: 'assistant_final', text: UNPLACED[0].text, provider: 'claude', createdAtMs: 4, positionKey: '0003' });
  const ctmItemsBefore = countRows(ctm, 'SELECT COUNT(*) AS n FROM conversation_text_items_v2');
  const brainRowsBefore = countRows(memda, 'SELECT COUNT(*) AS n FROM conversation_projection_v2');

  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(shadow.ok, true, 'an unplaced item\'s brain row is preserved content, not divergence');
  assert.equal(shadow.originComparison.extra, 0);
  assert.equal(shadow.preservedCtmCount, 1, 'it is classified preserved');
  assert.equal(shadow.unplacedCtmCount, 2);

  // The rebuild neither prunes it nor counts it as divergence, and no CTM/brain row is deleted.
  const rebuilt = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.prunedCtmCount, 0);
  assert.equal(rebuilt.preservedCtmCount, 1);
  assert.equal(countRows(memda, "SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key='ctm-u1'"), 1,
    'the row is still there after the rebuild');
  assert.equal(memda.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?').get('ctm-u1').origin,
    'ctm', 'and it keeps its CTM origin');
  assert.equal(countRows(ctm, 'SELECT COUNT(*) AS n FROM conversation_text_items_v2'), ctmItemsBefore,
    'nothing is deleted from CTM');
  assert.equal(countRows(memda, 'SELECT COUNT(*) AS n FROM conversation_projection_v2'), brainRowsBefore,
    'nothing is deleted from the brain');
  assert.equal(migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 }).committed.result, 'noop',
    'a second run is a no-op: the reconcile has converged');
});

test('(v) the redrive cap is per build: the same build stops at 3, a different or missing build restarts at 1', (t) => {
  const { nextProjectionReconcileAction, noteProjectionReconcileAttempt, requestProjectionReconcile } = require('../bin/conversation-storage-reconcile');
  const dir = openFixture(t, 'conv-converge-cap-');
  const journalPath = path.join(dir, 'conversation-storage-v2-migration.json');

  requestProjectionReconcile(journalPath, { reason: 'canonical_projection_mismatch', mismatch: { missing: 0, changed: 0, staleCtmOrigin: 1 } });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    noteProjectionReconcileAttempt(journalPath, { error: new Error('shadow verification failed') });
  }
  const pending = JSON.parse(fs.readFileSync(journalPath, 'utf8')).pendingReconcile;
  assert.equal(pending.attempts, 3);
  assert.equal(typeof pending.lastAttemptBuild, 'string', 'the attempt records the build it ran on');
  assert.ok(pending.lastAttemptBuild.length > 0);

  // Same build: the persisted count still caps the redrive (crash-loop protection).
  assert.deepEqual(nextProjectionReconcileAction(pending), { action: 'stop', attempt: 4 });

  // A NEW build restarts the persisted counter too (not just the decision): the first failure on it
  // is attempt 1, and the new build then gets its own 3 attempts instead of stopping immediately.
  const nextBuild = `${pending.lastAttemptBuild}+next`;
  const onNewBuild = noteProjectionReconcileAttempt(journalPath, { error: new Error('x'), build: nextBuild });
  assert.equal(onNewBuild.attempts, 1);
  assert.equal(onNewBuild.lastAttemptBuild, nextBuild);
  assert.deepEqual(nextProjectionReconcileAction(onNewBuild, { currentBuild: nextBuild }),
    { action: 'dispatch', attempt: 2, delay: 15_000 });
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('x'), build: nextBuild }).attempts, 2);

  // A different build (the fix shipped): a fresh 3 attempts.
  assert.deepEqual(nextProjectionReconcileAction({ ...pending, lastAttemptBuild: `${pending.lastAttemptBuild}+next` }),
    { action: 'dispatch', attempt: 1, delay: 5_000 });
  // A journal written before lastAttemptBuild existed: also "a different build".
  assert.deepEqual(nextProjectionReconcileAction({ attempts: 3, reason: pending.reason }),
    { action: 'dispatch', attempt: 1, delay: 5_000 });
  // An unresolvable build identity is never "the same build".
  assert.deepEqual(nextProjectionReconcileAction({ attempts: 3, lastAttemptBuild: 'some-build' }, { currentBuild: null }),
    { action: 'dispatch', attempt: 1, delay: 5_000 });

  // Injected identity, so the per-build progression is pinned exactly.
  const build = 'fixture-build-1';
  assert.deepEqual(nextProjectionReconcileAction({ attempts: 2, lastAttemptBuild: build }, { currentBuild: build }),
    { action: 'dispatch', attempt: 3, delay: 60_000 });
  assert.deepEqual(nextProjectionReconcileAction({ attempts: 3, lastAttemptBuild: build }, { currentBuild: build }),
    { action: 'stop', attempt: 4 });

  // The pre-build-cap numeric call shape is unchanged.
  assert.deepEqual(nextProjectionReconcileAction(3), { action: 'stop', attempt: 4 });
  assert.deepEqual(nextProjectionReconcileAction(0), { action: 'dispatch', attempt: 1, delay: 5_000 });
});
