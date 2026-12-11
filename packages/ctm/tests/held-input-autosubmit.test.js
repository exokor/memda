'use strict';

// Resurrected + re-targeted from an earlier triage of the session-runtime-reset regression
// The old file under this name guarded
// server-side legacy held-input resubmission (`_submitHeldInputWhenSettled`,
// `lib/deferred-input-generation.js`'s `heldInputCarriesSubmissionIntent`) against the
// deleted activation-handoff/input-hold-queue machinery -- that server function and its
// server.js wiring are gone (confirmed: `grep _submitHeldInputWhenSettled server.js`
// finds nothing) and per the binding rule must not be resurrected.
//
// The contract this filename guards at the new boundary is different in
// mechanism but the same in spirit: input the user was holding (an unsent composer draft)
// must not be silently lost across an involuntary client action. This change introduced exactly
// this for the new
// stale-client-build-close reload: `planClientReload` (public/js/client-update-advisory.js)
// persists every non-blank session composer draft via `persistStaleReloadDrafts` BEFORE
// calling `reload()`, and the next page load's `consumeStaleReloadDrafts` restores them
// verbatim, once. This test drives that real, still-live code path end to end (persist ->
// simulated reload -> consume) rather than the deleted legacy one.
//
// Guards the fix: reverting `persistStaleReloadDrafts` (or dropping
// its call from `planClientReload`) makes the round-trip below come back empty, i.e. the
// draft did not survive the reload.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  planClientReload,
  consumeStaleReloadDrafts,
} = require('../public/js/client-update-advisory');

function fakeStorage() {
  const rows = new Map();
  return {
    getItem: (key) => (rows.has(key) ? rows.get(key) : null),
    setItem: (key, value) => rows.set(key, String(value)),
    removeItem: (key) => rows.delete(key),
  };
}

test('an unsent composer draft survives the stale-client reload end to end', () => {
  const storage = fakeStorage();
  let reloaded = 0;
  const msg = { type: 'client-update-available', action: 'reload', diskEpoch: 'disk-v9' };
  const sessionDrafts = [
    ['session-a', 'this message was still being typed'],
    ['session-b', ''], // an empty composer must not be treated as a held draft
  ];

  const didReload = planClientReload({
    msg,
    storage,
    sessionDrafts,
    // The real reload() call is `location.reload()`; here it just marks that the
    // navigation would have happened -- the draft must already be persisted by this point.
    reload: () => { reloaded += 1; },
  });
  assert.equal(didReload, true, 'a matching action:reload advisory with a fresh diskEpoch reloads');
  assert.equal(reloaded, 1);

  // Simulate the new page load reading the SAME storage the old page wrote to.
  const restored = consumeStaleReloadDrafts(storage);
  assert.deepEqual(restored, { 'session-a': 'this message was still being typed' },
    'the held draft is restored verbatim; the blank composer never round-trips');

  // One-shot: a second read (e.g. a later unrelated reload) must not re-apply a stale draft.
  assert.deepEqual(consumeStaleReloadDrafts(storage), {});
});

test('no held draft (all composers blank) leaves nothing to restore after the reload', () => {
  const storage = fakeStorage();
  const msg = { type: 'client-update-available', action: 'reload', diskEpoch: 'disk-v10' };
  planClientReload({ msg, storage, sessionDrafts: [['session-a', '']], reload: () => {} });
  assert.deepEqual(consumeStaleReloadDrafts(storage), {});
});
