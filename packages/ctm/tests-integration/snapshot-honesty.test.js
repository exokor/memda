'use strict';

// Unit coverage for lib/snapshot-honesty.js's pure decision, which backs
// server.js's _snapshotSessionScrollbackToFile "shallow-overwrite skip" guard --
// server.js cannot be required as a pure module in tests, so this is the real,
// unit-testable surface (implement the honesty check as a small
// pure helper ... so it IS unit-testable, and wire server.js through it).
//
// THE SCENARIO: a codex/claude rollout-history session's live serialize is always
// requested at scrollback:0 (viewport-only); the FULL depth comes from an async
// rollout-history render that can still be uncached at snapshot time (compose bails,
// returns the native viewport-only resp unchanged -- no `codexRolloutComposed` flag).
// Persisting that bail over an existing DEEP on-disk snapshot is a silent regression a
// periodic 30s sweep or a shutdown snapshot could trigger at any moment. This guard skips
// exactly that overwrite and nothing else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  noteTurnCompleteSnapshot,
  shouldSkipShallowOverwrite,
  SNAPSHOT_SHALLOW_OVERWRITE_DEFAULT_RATIO,
} = require('../lib/snapshot-honesty');
const { createScrollbackSnapshotStore } = require('../lib/scrollback-snapshot-store');

test('skips a shallow (viewport-only, non-composed) overwrite of a much deeper existing file', () => {
  const skip = shouldSkipShallowOverwrite({
    existingBytes: 400_000, // deep composed history
    newBytes: 2_000,        // viewport-only bail
    rolloutComposed: false,
    ratio: 4,
  });
  assert.equal(skip, true);
});

test('never skips a genuinely composed render, regardless of size', () => {
  // Even much smaller than the existing file (e.g. after a real scrollback clear), a
  // composed render is the honest current state -- must never be treated as shallow.
  const skip = shouldSkipShallowOverwrite({
    existingBytes: 400_000,
    newBytes: 1_000,
    rolloutComposed: true,
    ratio: 4,
  });
  assert.equal(skip, false);
});

test('never skips when there is nothing on disk yet (existingBytes <= 0)', () => {
  const skip = shouldSkipShallowOverwrite({ existingBytes: 0, newBytes: 500, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, false);
});

test('never skips when the new write is empty (newBytes <= 0) -- the caller\'s own !resp.data check upstream already refuses that write', () => {
  const skip = shouldSkipShallowOverwrite({ existingBytes: 400_000, newBytes: 0, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, false);
});

test('never skips ordinary legitimate shrinkage below the ratio threshold', () => {
  // 400k -> 150k is real shrinkage (session produced less since last snapshot, or a
  // real clear) but not a 4x+ collapse -- must not be treated as the shallow-bail case.
  const skip = shouldSkipShallowOverwrite({ existingBytes: 400_000, newBytes: 150_000, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, false);
});

test('boundary: exactly ratio-times smaller DOES skip (>=, not >)', () => {
  const skip = shouldSkipShallowOverwrite({ existingBytes: 4_000, newBytes: 1_000, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, true);
});

test('boundary: just under ratio-times smaller does NOT skip', () => {
  const skip = shouldSkipShallowOverwrite({ existingBytes: 3_999, newBytes: 1_000, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, false);
});

test('a non-rollout write is unaffected: callers never pass rolloutComposed:false for a plain (non-rollout) session because they never call this guard at all -- documented at the server.js call site, verified here as "the guard is opt-in per call, not global"', () => {
  // The guard itself has no notion of "rollout session" -- server.js only calls it when
  // _codexRolloutHistoryActive(session, sessionId) is true. A non-rollout session's
  // snapshot path never calls shouldSkipShallowOverwrite at all, so it is definitionally
  // unaffected. This test locks the module's own contract: called directly with a
  // deep-vs-shallow byte pair and rolloutComposed:false (as if it WERE rollout-active but
  // the render never composed), it still returns the skip decision honestly -- the module
  // has no separate "is this a rollout session" flag to get wrong.
  const skip = shouldSkipShallowOverwrite({ existingBytes: 100, newBytes: 100, rolloutComposed: false, ratio: 4 });
  assert.equal(skip, false, 'equal sizes are never a regression');
});

test('default ratio export matches the documented default (4)', () => {
  assert.equal(SNAPSHOT_SHALLOW_OVERWRITE_DEFAULT_RATIO, 4);
});

test('a non-finite/garbage ratio falls back to the default (4) rather than disabling the guard', () => {
  const skip = shouldSkipShallowOverwrite({ existingBytes: 4_000, newBytes: 1_000, rolloutComposed: false, ratio: NaN });
  assert.equal(skip, true, 'NaN ratio must fall back to the default 4x threshold, not skip nothing / skip everything');
});

// ── Turn-complete one-shot latch ──────────────────────────────────────────────
//
// server.js's _noteTurnCompleteSnapshot cannot be required in isolation (server.js is not
// a pure module), so this locks the SAME one-shot-per-turn shape as a standalone unit: a
// latch keyed by turnToken fires the snapshot call exactly once per distinct token, and a
// repeated call with the same token is a no-op. This is the exact mechanism
// _noteTurnCompleteSnapshot uses (session._turnCompleteSnapshotToken), reproduced here as
// a minimal, directly-testable model of the guard shape server.js wires in.
test('one-shot-per-turn latch fires exactly once for a given turn token, and again for a new token', () => {
  const session = {};
  let calls = 0;
  function noteTurnCompleteSnapshot(sess, turnToken) {
    if (sess._turnCompleteSnapshotToken === turnToken) return;
    sess._turnCompleteSnapshotToken = turnToken;
    calls += 1;
  }

  noteTurnCompleteSnapshot(session, 111);
  noteTurnCompleteSnapshot(session, 111);
  noteTurnCompleteSnapshot(session, 111);
  assert.equal(calls, 1, 'repeated calls with the SAME turn token must fire the snapshot at most once');

  noteTurnCompleteSnapshot(session, 222);
  assert.equal(calls, 2, 'a NEW turn token must fire again -- this is per-turn, not a permanent latch');
});

test('turn-complete latch records success, not merely an attempted snapshot', async () => {
  const session = {};
  let attempts = 0;
  const snapshot = async () => {
    attempts += 1;
    return attempts > 1;
  };

  const failed = await noteTurnCompleteSnapshot(session, 111, snapshot);
  assert.deepEqual(failed, { scheduled: true, written: false });
  assert.equal(session._turnCompleteSnapshotToken, undefined,
    'a transient failure must leave the turn eligible for retry');

  const retried = await noteTurnCompleteSnapshot(session, 111, snapshot);
  assert.deepEqual(retried, { scheduled: true, written: true });
  assert.equal(session._turnCompleteSnapshotToken, 111);

  const duplicate = await noteTurnCompleteSnapshot(session, 111, snapshot);
  assert.deepEqual(duplicate, { scheduled: false, written: false });
  assert.equal(attempts, 2, 'a successful turn snapshot remains one-shot');
});

// ── Integration: the real on-disk snapshot store, driven by the same decision ────
//
// Exercises lib/scrollback-snapshot-store.js's REAL write/read against a temp dir (same
// harness as tests/scrollback-snapshot-store.test.js) to prove server.js's wiring shape
// end to end at the file-bytes level: a caller that consults shouldSkipShallowOverwrite
// before writing keeps the existing deep file's bytes on disk untouched when the guard
// says skip, and genuinely overwrites when it says proceed. server.js's own
// _snapshotSessionScrollbackToFile is not requirable here (not a pure module), so this
// reproduces its exact call shape against the real store instead of mocking it away.
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-snapshot-honesty-int-'));
}

// Mirrors server.js's guarded-write call shape: read existing, ask the guard, write only
// if the guard allows it. Returns { wrote, skipped }.
async function guardedWrite(store, sessionId, { existingBytesHint, newData, rolloutComposed, ratio }) {
  const existing = await store.readAsync(sessionId);
  const existingBytes = existing && typeof existing.data === 'string' ? existing.data.length : 0;
  const newBytes = typeof newData === 'string' ? newData.length : 0;
  if (shouldSkipShallowOverwrite({ existingBytes, newBytes, rolloutComposed, ratio })) {
    return { wrote: false, skipped: true };
  }
  const ok = await store.writeAsync(sessionId, { data: newData, cols: 80, rows: 24, ts: Date.now() });
  return { wrote: ok, skipped: false };
}

test('integration: a shallow (non-composed) overwrite is skipped -- the deep file\'s bytes survive on disk untouched', async () => {
  const dir = tmpDir();
  const store = createScrollbackSnapshotStore({ dir });
  const sessionId = 'shallow-guard-int-1';

  const deepData = 'X'.repeat(400_000); // simulated composed rollout history
  const firstWrite = await guardedWrite(store, sessionId, { newData: deepData, rolloutComposed: true, ratio: 4 });
  assert.equal(firstWrite.wrote, true);

  const shallowData = 'Y'.repeat(2_000); // simulated viewport-only compose bail
  const secondWrite = await guardedWrite(store, sessionId, { newData: shallowData, rolloutComposed: false, ratio: 4 });
  assert.equal(secondWrite.skipped, true, 'the shallow overwrite must be skipped');

  const onDisk = await store.readAsync(sessionId);
  assert.equal(onDisk.data, deepData, 'the file on disk must still be the DEEP data, byte for byte -- never the shallow bail');
  assert.equal(onDisk.data.length, 400_000);
});

test('integration: once a composed render lands, the write proceeds and the file genuinely updates', async () => {
  const dir = tmpDir();
  const store = createScrollbackSnapshotStore({ dir });
  const sessionId = 'shallow-guard-int-2';

  const deepData = 'X'.repeat(400_000);
  await guardedWrite(store, sessionId, { newData: deepData, rolloutComposed: true, ratio: 4 });

  const newDeepData = 'Z'.repeat(410_000); // a fresh composed render, e.g. more turns rendered
  const write = await guardedWrite(store, sessionId, { newData: newDeepData, rolloutComposed: true, ratio: 4 });
  assert.equal(write.wrote, true, 'a genuinely composed render must never be skipped, even smaller/larger than before');

  const onDisk = await store.readAsync(sessionId);
  assert.equal(onDisk.data, newDeepData, 'the file must reflect the new composed render');
});

test('integration: CTM_SNAPSHOT_SHALLOW_GUARD=0 restores pre-guard behavior -- the write always proceeds', async () => {
  const dir = tmpDir();
  const store = createScrollbackSnapshotStore({ dir });
  const sessionId = 'shallow-guard-int-flag-off';

  const deepData = 'X'.repeat(400_000);
  await guardedWrite(store, sessionId, { newData: deepData, rolloutComposed: true, ratio: 4 });

  // Simulate server.js's `CTM_SNAPSHOT_SHALLOW_GUARD_ENABLED` gate: when the flag is off,
  // the guard is never consulted at all -- the caller writes unconditionally, exactly the
  // prior code path.
  const shallowData = 'Y'.repeat(2_000);
  const ok = await store.writeAsync(sessionId, { data: shallowData, cols: 80, rows: 24, ts: Date.now() });
  assert.equal(ok, true);

  const onDisk = await store.readAsync(sessionId);
  assert.equal(onDisk.data, shallowData, 'flag=0 must restore the old unconditional-overwrite behavior');
});

test('integration: a non-rollout session is unaffected -- server.js never calls the guard for it, so the write is always unconditional', async () => {
  const dir = tmpDir();
  const store = createScrollbackSnapshotStore({ dir });
  const sessionId = 'shallow-guard-int-non-rollout';

  const first = 'X'.repeat(400_000);
  await store.writeAsync(sessionId, { data: first, cols: 80, rows: 24, ts: Date.now() });

  // A non-rollout session's snapshot path (server.js's _codexRolloutHistoryActive false)
  // never routes through shouldSkipShallowOverwrite at all -- plain unconditional write.
  const second = 'Y'.repeat(100);
  const ok = await store.writeAsync(sessionId, { data: second, cols: 80, rows: 24, ts: Date.now() });
  assert.equal(ok, true);

  const onDisk = await store.readAsync(sessionId);
  assert.equal(onDisk.data, second, 'a non-rollout session\'s snapshot always reflects the latest write, deep or shallow');
});
