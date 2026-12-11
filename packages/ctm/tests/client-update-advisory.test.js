'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildClientUpdateAdvisory,
} = require('../lib/client-update-advisory');
const {
  decideClientUpdateAdvisory,
  advisoryTargetAlreadyAdopted,
  planClientReload,
  collectStaleReloadDrafts,
  consumeStaleReloadDrafts,
  hasReloadedForEpoch,
  markReloadedForEpoch,
  _resetStaleReloadFallbackForTests,
} = require('../public/js/client-update-advisory');

test('server emits an advisory only when the exact static epoch drifts', () => {
  assert.equal(buildClientUpdateAdvisory('same', 'same'), null);
  assert.deepEqual(buildClientUpdateAdvisory('boot', 'disk'), {
    type: 'client-update-available',
    currentEpoch: 'boot',
    diskEpoch: 'disk',
    backendRestartRequired: false,
  });
  assert.equal(buildClientUpdateAdvisory('', 'disk'), null);
});

test('client shows only while visible, idle, and painted', () => {
  const base = { pending: true, visible: true, idle: true, painted: true };
  assert.equal(decideClientUpdateAdvisory(base), 'show');
  assert.equal(decideClientUpdateAdvisory({ ...base, visible: false }), 'defer-hidden');
  assert.equal(decideClientUpdateAdvisory({ ...base, painted: false }), 'defer-paint');
  assert.equal(decideClientUpdateAdvisory({ ...base, idle: false }), 'defer-busy');
  assert.equal(decideClientUpdateAdvisory({ ...base, pending: false }), 'none');
});

test('a manual reload adopts one exact disk epoch without suppressing a later drift', () => {
  const reload = {
    reason: 'static-asset-epoch-drift',
    assetEpochTarget: 'disk-v2',
  };
  assert.equal(advisoryTargetAlreadyAdopted('disk-v2', reload), true);
  assert.equal(advisoryTargetAlreadyAdopted('disk-v3', reload), false);
  assert.equal(advisoryTargetAlreadyAdopted('disk-v2', { ...reload, reason: 'app-updated' }), false);
});

// Fake in-memory sessionStorage -- no DOM/jsdom needed, exercises the exact getItem/setItem/
// removeItem contract the real functions guard every call with.
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

test('planClientReload: action reload persists drafts and reloads exactly once per diskEpoch', () => {
  const storage = fakeStorage();
  let reloads = 0;
  const msg = { action: 'reload', diskEpoch: 'disk-v9', currentEpoch: 'boot-v1' };
  const sessionDrafts = [['sess-1', 'unsent draft text'], ['sess-2', '']];

  const first = planClientReload({ msg, storage, sessionDrafts, reload: () => { reloads += 1; } });
  assert.equal(first, true);
  assert.equal(reloads, 1);
  assert.equal(hasReloadedForEpoch(storage, 'disk-v9'), true);
  const persisted = JSON.parse(storage.getItem('ctm_stale_reload_drafts_v1'));
  assert.deepEqual(persisted, { 'sess-1': 'unsent draft text' }, 'blank drafts are dropped');

  // Second identical message (e.g. a resent client-info still mismatched) must NOT reload again.
  const second = planClientReload({ msg, storage, sessionDrafts, reload: () => { reloads += 1; } });
  assert.equal(second, false);
  assert.equal(reloads, 1, 'the reload must fire at most once per diskEpoch');
});

test('planClientReload: never reloads without action:"reload" (matching-epoch / banner-only case)', () => {
  const storage = fakeStorage();
  let reloads = 0;
  const banner = { type: 'client-update-available', currentEpoch: 'v1', diskEpoch: 'v1' };
  const result = planClientReload({ msg: banner, storage, sessionDrafts: [], reload: () => { reloads += 1; } });
  assert.equal(result, false);
  assert.equal(reloads, 0);
});

// `hasReloadedForEpoch` used to return false whenever storage threw
// (private mode, quota, a locked-down webview), so a tab with dead sessionStorage reloaded on
// EVERY advisory instead of once -- an in-process reload loop. The in-memory fallback must make
// exactly one reload happen across two advisories even with a permanently-throwing storage.
function throwingStorage() {
  return {
    getItem() { throw new Error('storage unavailable'); },
    setItem() { throw new Error('storage unavailable'); },
    removeItem() { throw new Error('storage unavailable'); },
  };
}

test('a throwing storage still reloads at most once per diskEpoch (in-memory fallback)', () => {
  _resetStaleReloadFallbackForTests();
  const storage = throwingStorage();
  let reloads = 0;
  const msg = { action: 'reload', diskEpoch: 'disk-i2-throwing', currentEpoch: 'boot-v1' };

  assert.equal(hasReloadedForEpoch(storage, 'disk-i2-throwing'), false, 'nothing reloaded yet');
  const first = planClientReload({ msg, storage, sessionDrafts: [], reload: () => { reloads += 1; } });
  assert.equal(first, true);
  assert.equal(reloads, 1);
  // The in-memory fallback must now report reloaded even though storage itself never accepted
  // the write (every call on `storage` throws).
  assert.equal(hasReloadedForEpoch(storage, 'disk-i2-throwing'), true);

  // A second, later advisory for the SAME diskEpoch must not reload again.
  const second = planClientReload({ msg, storage, sessionDrafts: [], reload: () => { reloads += 1; } });
  assert.equal(second, false);
  assert.equal(reloads, 1, 'exactly one reload across two advisories, even with a throwing storage');
});

test('markReloadedForEpoch falls back to memory when storage.setItem throws, and when storage is entirely absent', () => {
  _resetStaleReloadFallbackForTests();
  const storage = throwingStorage();
  assert.equal(markReloadedForEpoch(storage, 'disk-i2-mark-a'), false, 'the storage write itself still fails');
  assert.equal(hasReloadedForEpoch(storage, 'disk-i2-mark-a'), true, 'but the fallback records it anyway');

  _resetStaleReloadFallbackForTests();
  assert.equal(markReloadedForEpoch(null, 'disk-i2-mark-b'), false);
  assert.equal(hasReloadedForEpoch(null, 'disk-i2-mark-b'), true, 'no storage at all also falls back to memory');
});

test('collectStaleReloadDrafts + consumeStaleReloadDrafts round-trip', () => {
  const storage = fakeStorage();
  const drafts = collectStaleReloadDrafts([['a', 'hello'], ['b', '   '], ['c', 'world']]);
  assert.deepEqual(drafts, { a: 'hello', b: '   ', c: 'world' });
  storage.setItem('ctm_stale_reload_drafts_v1', JSON.stringify(drafts));
  const restored = consumeStaleReloadDrafts(storage);
  assert.deepEqual(restored, drafts);
  // One-shot: a second read after consumption gets nothing back.
  assert.deepEqual(consumeStaleReloadDrafts(storage), {});
});
