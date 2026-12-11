'use strict';

// _memdaProjectionSnapshot used to delegate to
// v2ProjectionSnapshotWhenS2Absent (lib/memda-v2-projection-snapshot.js), which probed
// sqlite_master for a live `session_message_rows` table and returned null when one existed --
// a "legacy table still present, don't trust a v2-only snapshot" signal into the (already-
// deleted) manifest/generation revalidation machinery. v23 dropped that table and db.js refuses
// its DDL, so the table can never coexist with a real v2 store in a migrated install: the null
// branch was dead legacy detection, and every consumer dereferenced the result unconditionally
// (a stray session_message_rows table left by an old test fixture would TypeError instead of
// serving the real v2 snapshot). The probe and the null branch are deleted --
// v2ProjectionSnapshotWhenS2Absent (and this delegate) now always return the valid/empty v2
// snapshot shape, decided by `total` alone; there is no db argument left to pass.

const test = require('node:test');
const assert = require('node:assert/strict');
const { _memdaProjectionSnapshot } = require('../lib/session-messages-page');

test('a v2 session with rows is a valid, non-revalidating projection', () => {
  const projection = _memdaProjectionSnapshot(600);
  assert.equal(projection.valid, true);
  assert.equal(projection.revalidating, false);
  assert.equal(projection.status, 'valid');
  assert.equal(projection.rowCount, 600);
  assert.equal(projection.error, '');
  assert.equal(projection.staleReason, '');
});

test('a zero-row session is a valid empty projection', () => {
  const projection = _memdaProjectionSnapshot(0);
  assert.equal(projection.valid, true);
  assert.equal(projection.revalidating, false);
  assert.equal(projection.status, 'empty');
  assert.equal(projection.staleReason, '');
  assert.equal(projection.epoch, 0);
  assert.equal(projection.orderingEpoch, 0);
});

// The manifest/generation/ordering-epoch fallback that CTM_MEMDA_EMPTY_PROJECTION_VALID used
// to gate is retired along with the legacy row store -- the flag has no code left to read
// (`grep -rn CTM_MEMDA_EMPTY_PROJECTION_VALID lib` returns nothing) and toggling it off must
// not resurrect the old "no manifest yet == revalidating" verdict.
test('CTM_MEMDA_EMPTY_PROJECTION_VALID=0 no longer has any effect -- the flag read it gated is retired', () => {
  const previous = process.env.CTM_MEMDA_EMPTY_PROJECTION_VALID;
  process.env.CTM_MEMDA_EMPTY_PROJECTION_VALID = '0';
  try {
    const projection = _memdaProjectionSnapshot(0);
    assert.equal(projection.valid, true);
    assert.equal(projection.revalidating, false);
    assert.equal(projection.status, 'empty');
  } finally {
    if (previous === undefined) delete process.env.CTM_MEMDA_EMPTY_PROJECTION_VALID;
    else process.env.CTM_MEMDA_EMPTY_PROJECTION_VALID = previous;
  }
});

// A live legacy table used to be the ONE case that made this return null instead
// of a snapshot -- provably unreachable in a db.js-managed database, but still a landmine for
// any fixture (a test, a pre-v23 install) that happened to build the table anyway: every real
// consumer dereferenced the result unconditionally and would TypeError on that null. There is no
// db argument to probe any more, so a live legacy table (if one somehow exists) simply has no
// bearing on this snapshot at all -- it always reports the valid/empty shape decided by `total`.
test('a live legacy table has no bearing on the snapshot -- always the valid/empty shape, never null', () => {
  const projection = _memdaProjectionSnapshot(0);
  assert.notEqual(projection, null);
  assert.equal(projection.valid, true);
  assert.equal(projection.status, 'empty');
});
