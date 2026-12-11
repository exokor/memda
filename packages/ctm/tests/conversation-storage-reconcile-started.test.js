'use strict';
// A projection-reconcile attempt is counted the moment it STARTS.
//
// Before this, `pendingReconcile.attempts` was written only from the dispatch promise's
// `.then`/`.catch`. The rebuild can hold the base writer for a long stretch, and when the process
// died mid-op the promise never settled: `attempts`
// stayed at 0, nextProjectionReconcileAction said `dispatch` again, and every boot re-ran the same
// rebuild -- an unbounded boot crash-loop (the "3-step cap" comment held only for attempts that
// survived to completion).
//
// The count now lives in the journal before the op is dispatched (noteProjectionReconcileStarted,
// `inFlight: true`), and the completion note (noteProjectionReconcileAttempt) finishes that same
// attempt WITHOUT a second increment. The cap stays per build, so a new build still gets a fresh 3.
//
// Fixture ids are invented; nothing here touches a real data home (temp dirs only).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  noteProjectionReconcileStarted,
  noteProjectionReconcileAttempt,
  noteProjectionReconcileSlice,
  nextProjectionReconcileAction,
} = require('../bin/conversation-storage-reconcile');

const BUILD = 'fixture-build-reconcile';
const NEXT_BUILD = 'fixture-build-reconcile-next';
const JOURNAL_NAME = 'conversation-storage-v2-migration.json';

function openJournal(t, pendingReconcile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-projection-reconcile-started-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, JOURNAL_NAME);
  fs.writeFileSync(journalPath, JSON.stringify({
    schemaVersion: 1, migrationId: 'reconcile-fixture', state: 'complete', pendingReconcile,
  }));
  return { dir, journalPath };
}

function pristinePending() {
  return {
    requestedAt: '2026-11-16T00:00:00.000Z',
    reason: 'canonical_projection_mismatch',
    mismatch: null,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lastAttemptBuild: null,
  };
}

function readPending(journalPath) {
  return JSON.parse(fs.readFileSync(journalPath, 'utf8')).pendingReconcile;
}

test('three started-never-finished attempts on one build stop the redrive (crash replay)', (t) => {
  const { journalPath } = openJournal(t, pristinePending());

  // Three boots, each dispatching the rebuild and each dying before the completion note.
  for (let boot = 1; boot <= 3; boot += 1) {
    const started = noteProjectionReconcileStarted(journalPath, { build: BUILD });
    assert.equal(started.attempts, boot, `boot ${boot} must count its own attempt`);
    assert.equal(started.inFlight, true, 'the attempt is open until the completion note closes it');
    assert.equal(started.lastError, 'started');
    assert.equal(started.lastAttemptBuild, BUILD);
  }
  const pending = readPending(journalPath);
  assert.equal(pending.attempts, 3);
  assert.equal(pending.inFlight, true, 'no completion note ever ran');
  assert.deepEqual(nextProjectionReconcileAction(pending, { currentBuild: BUILD }),
    { action: 'stop', attempt: 4 }, 'the cap engages even though no attempt ever completed');
  // The journal record still keeps the other fields the scheduler reads.
  assert.equal(pending.reason, 'canonical_projection_mismatch');
});

test('real call shape: no injected build -- the start note records the running build and the next boot stops', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  // _scheduleProjectionReconcile calls noteProjectionReconcileStarted(journalPath) with no build,
  // and nextProjectionReconcileAction reads the build the same way.
  for (let boot = 1; boot <= 3; boot += 1) noteProjectionReconcileStarted(journalPath);
  const pending = readPending(journalPath);
  assert.equal(typeof pending.lastAttemptBuild, 'string', 'the running build must be recorded');
  assert.ok(pending.lastAttemptBuild.length > 0);
  assert.deepEqual(nextProjectionReconcileAction(pending), { action: 'stop', attempt: 4 });
});

test('Started then Attempt(error) advances the count by exactly one', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  const started = noteProjectionReconcileStarted(journalPath, { build: BUILD });
  assert.equal(started.attempts, 1);

  const failed = noteProjectionReconcileAttempt(journalPath, {
    error: new Error('rebuildMemdaProjection: rebuild/shadow verification did not pass'),
    build: BUILD,
  });
  assert.equal(failed.attempts, 1, 'the started attempt is not counted a second time');
  assert.equal(failed.inFlight, false, 'the completion note closes the open attempt');
  assert.equal(failed.lastError, 'rebuildMemdaProjection: rebuild/shadow verification did not pass');
  assert.equal(failed.lastAttemptBuild, BUILD);
  assert.equal(readPending(journalPath).attempts, 1, 'the journal carries the same single count');

  // Real dispatches still exhaust the cap after three: each one is one started+completed cycle.
  assert.deepEqual(nextProjectionReconcileAction(readPending(journalPath), { currentBuild: BUILD }),
    { action: 'dispatch', attempt: 2, delay: 15_000 });
  noteProjectionReconcileStarted(journalPath, { build: BUILD });
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('again'), build: BUILD }).attempts, 2);
  noteProjectionReconcileStarted(journalPath, { build: BUILD });
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('again'), build: BUILD }).attempts, 3);
  assert.deepEqual(nextProjectionReconcileAction(readPending(journalPath), { currentBuild: BUILD }),
    { action: 'stop', attempt: 4 });
});

test('back-compat: a completion-only attempt still increments (journals without inFlight)', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  // The legacy shape: no start note, so the failure note is the only counter.
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected'), build: BUILD }).attempts, 1);
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected'), build: BUILD }).attempts, 2);
  assert.equal(noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected'), build: BUILD }).attempts, 3);
  assert.deepEqual(nextProjectionReconcileAction(readPending(journalPath), { currentBuild: BUILD }),
    { action: 'stop', attempt: 4 });
});

test('a different build after the cap dispatches again (per-build reset preserved)', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  for (let boot = 1; boot <= 3; boot += 1) noteProjectionReconcileStarted(journalPath, { build: BUILD });
  assert.deepEqual(nextProjectionReconcileAction(readPending(journalPath), { currentBuild: BUILD }),
    { action: 'stop', attempt: 4 });

  // The fix shipped as a new build: a fresh 3 attempts, even though the old build's last attempt
  // was still open (inFlight) when the process died.
  const onNewBuild = noteProjectionReconcileStarted(journalPath, { build: NEXT_BUILD });
  assert.equal(onNewBuild.attempts, 1);
  assert.equal(onNewBuild.lastAttemptBuild, NEXT_BUILD);
  assert.equal(onNewBuild.inFlight, true);
  assert.deepEqual(nextProjectionReconcileAction(onNewBuild, { currentBuild: NEXT_BUILD }),
    { action: 'dispatch', attempt: 2, delay: 15_000 });

  // And an unresolvable build identity is never treated as "the same build" (unchanged contract).
  assert.deepEqual(nextProjectionReconcileAction(onNewBuild, { currentBuild: null }),
    { action: 'dispatch', attempt: 1, delay: 5_000 });
});

test('wiring: the start note is written BEFORE dispatch, and a failed write refuses to dispatch', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource(require('path').join(__dirname, '..', 'server.js'));
  const match = serverSource.match(/function _scheduleProjectionReconcile\(\) \{[\s\S]*?\n\}\n/);
  assert.ok(match, '_scheduleProjectionReconcile function body must be present in server.js');
  const body = match[0];
  const startedAt = body.indexOf('noteProjectionReconcileStarted(journalPath)');
  const dispatchAt = body.indexOf('_runCtmDbWorkerCooperativeSlice(');
  assert.ok(startedAt > -1, 'the start note must be part of the dispatch path');
  assert.ok(dispatchAt > -1, 'the cooperative dispatch must still be there');
  assert.ok(startedAt < dispatchAt, 'the attempt must be counted before the op is dispatched');
  assert.match(body, /catch \(noteError\) \{[\s\S]*?note_started_failed[\s\S]*?return;\s*\}/,
    'an unwritable journal logs note_started_failed and does not dispatch');
  // A cancel is not completed as a failure (it already consumed one of the 3 at dispatch time).
  assert.match(body, /if \(!result\?\.ok && !result\?\.cancelled\) \{/);
});

// ONE ATTEMPT = ONE FULL PASS, MANY SLICES.
//
// `rebuildMemdaProjection` now returns `{ ok: true, done: false, cursor }` when a slice reaches its
// sliceMs/`shouldYield` boundary. That is progress, not a failed attempt: the caller persists the
// cursor and redrives the next slice after a short fixed delay WITHOUT another start/attempt note.
// Only the entry point of an attempt (the boot hook / the retry after a failure) counts one, so the
// 3-step cap survives while a crashed pass resumes instead of restarting at row zero.
test('a partial slice persists the cursor and does not count an attempt', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  const started = noteProjectionReconcileStarted(journalPath, { build: BUILD });
  assert.equal(started.attempts, 1);
  assert.equal(started.cursor, null, 'a fresh attempt has nothing to resume');

  const sliced = noteProjectionReconcileSlice(journalPath, { cursor: { phase: 'project', afterKey: 'k250' } });
  assert.equal(sliced.attempts, 1, 'a slice is progress, not an attempt');
  assert.equal(sliced.inFlight, true, 'the attempt is still open mid-pass');
  assert.deepEqual(sliced.cursor, { phase: 'project', afterKey: 'k250' });
  assert.deepEqual(readPending(journalPath).cursor, { phase: 'project', afterKey: 'k250' },
    'the cursor is what a post-crash boot resumes from');

  // A later slice advances the cursor and still does not count.
  assert.equal(noteProjectionReconcileSlice(journalPath, { cursor: { phase: 'prune', afterKey: 'k999' } }).attempts, 1);

  // The completion note ends the pass: no cursor survives it, so the next attempt starts from the top.
  const completed = noteProjectionReconcileAttempt(journalPath, { error: new Error('did not pass'), build: BUILD });
  assert.equal(completed.attempts, 1);
  assert.equal(completed.cursor, null);

  // A cursor naming a phase this module never writes (corrupt or hand-edited journal) is stored as
  // null rather than resumed into.
  assert.equal(noteProjectionReconcileSlice(journalPath, { cursor: { phase: 'nonsense', afterKey: 'x' } }).cursor, null);
  assert.equal(noteProjectionReconcileSlice(journalPath, { cursor: 'not-a-cursor' }).cursor, null);
});

test('three attempts that each die mid-pass still reach the stop cap', (t) => {
  const { journalPath } = openJournal(t, pristinePending());
  // Each boot: count the attempt, run one slice, die with the cursor persisted and the attempt open.
  for (let boot = 1; boot <= 3; boot += 1) {
    assert.equal(noteProjectionReconcileStarted(journalPath, { build: BUILD }).attempts, boot);
    noteProjectionReconcileSlice(journalPath, { cursor: { phase: 'project', afterKey: `k${boot}` } });
  }
  const pending = readPending(journalPath);
  assert.equal(pending.attempts, 3, 'a mid-pass death still counts its attempt exactly once');
  assert.equal(pending.cursor.afterKey, 'k3', 'the last slice cursor is what the next boot would resume from');
  assert.deepEqual(nextProjectionReconcileAction(pending, { currentBuild: BUILD }),
    { action: 'stop', attempt: 4 }, 'the cap still engages');
});

test('wiring: the slice chain redrives the next slice without noting a start or an attempt', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource(require('path').join(__dirname, '..', 'server.js'));
  const match = serverSource.match(/function _scheduleProjectionReconcile\(\) \{[\s\S]*?\n\}\n/);
  assert.ok(match, '_scheduleProjectionReconcile function body must be present in server.js');
  const body = match[0];

  // One attempt = one full pass: the attempt's first slice is dispatched with the journal's cursor.
  assert.match(body, /runProjectionReconcileSlice\(pending\.cursor \|\| null, decision\.attempt, pending\.reason\)/,
    'the attempt starts at the persisted cursor, not at row zero');
  assert.match(serverSource, /const PROJECTION_RECONCILE_SLICE_RETRY_MS = 250;/);
  assert.match(serverSource, /const PROJECTION_RECONCILE_SLICE_TIMEOUT_MS = 30_000;/);
  assert.match(body, /timeoutMs: PROJECTION_RECONCILE_SLICE_TIMEOUT_MS, priority: 'low'/);
  // ... and the op is told which page of work it is continuing (its cursor travels in the payload).
  assert.match(body, /'rebuildMemdaProjection', \{ cursor \}/);

  // The partial-slice branch is progress, not an attempt: it persists the cursor, redrives, and
  // touches neither counter.
  const sliceStart = body.indexOf('if (result?.ok && result?.done === false) {');
  assert.ok(sliceStart > -1, 'the partial-slice branch must be present');
  const sliceBranch = body.slice(sliceStart, body.indexOf('cancelled` is not a completed attempt'));
  assert.match(sliceBranch, /noteProjectionReconcileSlice\(journalPath, \{ cursor: result\.cursor \}\)/);
  assert.match(sliceBranch, /setTimeout\(\(\) => runProjectionReconcileSlice\(result\.cursor, attempt, reason\), PROJECTION_RECONCILE_SLICE_RETRY_MS\)/);
  assert.doesNotMatch(sliceBranch, /noteProjectionReconcileStarted\(/,
    'only the first slice of an attempt counts the start');
  assert.doesNotMatch(sliceBranch, /noteProjectionReconcileAttempt\(/,
    'a slice must never complete an attempt');
  // An unwritable cursor refuses to redrive rather than silently restarting from row zero.
  assert.match(sliceBranch, /catch \(noteError\) \{[\s\S]*?note_slice_failed[\s\S]*?return;\s*\}/);
});
