'use strict';
// Guards for the headless-mirror feed/snapshot paths — the two byte-drop defects behind the torn
// Codex render that never self-heals.
//
//  - headlessFeedShouldDeliver: the per-session feed flush must check its delivery guards BEFORE
//    consuming the buffer; on a miss the caller KEEPS the buffer instead of clear-then-dropping it.
//  - snapshotHydrationReady: a session scrollback snapshot may be persisted ONLY when the mirror is
//    fully populated. Serializing mid-rehydration ('queued'/'hydrating') persists a PARTIAL frame
//    over the good file, which then re-serves torn forever.
const { test } = require('node:test');
const assert = require('node:assert');
const { headlessFeedShouldDeliver, snapshotHydrationReady } = require('../lib/mirror-feed-guards');

test('headlessFeedShouldDeliver: deliver only when session present, same object, legacy owns headless', () => {
  assert.strictEqual(headlessFeedShouldDeliver({ hasSession: true, sameSession: true, hostOwnsLiveHeadless: false }), true);
  // session gone
  assert.strictEqual(headlessFeedShouldDeliver({ hasSession: false, sameSession: false, hostOwnsLiveHeadless: false }), false);
  // session object was REPLACED by a resume (the drop trigger during the crash-loop)
  assert.strictEqual(headlessFeedShouldDeliver({ hasSession: true, sameSession: false, hostOwnsLiveHeadless: false }), false);
  // session-host took over the live headless → legacy worker must NOT be fed
  assert.strictEqual(headlessFeedShouldDeliver({ hasSession: true, sameSession: true, hostOwnsLiveHeadless: true }), false);
});

test('snapshotHydrationReady: never-restored (undefined) or ready → snapshot-able; mid-hydration → not', () => {
  assert.strictEqual(snapshotHydrationReady(undefined), true, 'fresh live session, never restored');
  assert.strictEqual(snapshotHydrationReady(''), true);
  assert.strictEqual(snapshotHydrationReady('ready'), true);
  assert.strictEqual(snapshotHydrationReady('queued'), false);
  assert.strictEqual(snapshotHydrationReady('hydrating'), false);
  // a failed/aborted hydration left a partial mirror — also must not be persisted over the good file
  assert.strictEqual(snapshotHydrationReady('missing'), false);
  assert.strictEqual(snapshotHydrationReady('timeout'), false);
});
