'use strict';

// D-BOOTNAME: the local display name during the boot window.
//
// The bug: in the boot window the Situation notice read the hostname id instead of the stored name
// ("box-a"), then corrected itself. The name comes from
// `lib/instance-manifest.js#buildInstanceManifest` via `lib/machine-self.js`'s cache; when that cache
// is EMPTY the builder substitutes the hostname, and `load()` used to fill the cache a microtask late
// (`await db.getMachineSelf()`), so any build in the boot window published — and the 30 s identity
// memos (lib/self-identity-memo.js, server/init/03.js:418) then held — a hostname-derived id.
//
// These pin the two halves of the fix: `load()` fills the cache in the SAME turn for the real
// (synchronous) store, and a cache that has not been read yet names nothing rather than the hostname.
// No DB, no server: the store is a stub, so this is the unit tier.

const test = require('node:test');
const assert = require('node:assert/strict');

const machineSelf = require('../lib/machine-self');
const { buildInstanceManifest } = require('../lib/instance-manifest');

/** The manifest build one boot-window reader does, with the machine-self cache exactly as it stands. */
function bootName({ hostname = 'example-host', machineSelfState } = {}) {
  return buildInstanceManifest({
    env: {},
    hostname,
    port: 3456,
    ...(machineSelfState === undefined ? { machineSelf: machineSelf.current() } : { machineSelf: machineSelfState }),
  }).executionHost.displayName;
}

test.beforeEach(() => {
  machineSelf._resetForTests();
});

test('load() fills the cache in the same turn — a build right after it shows the stored name, not the hostname', () => {
  machineSelf.configure({ db: { getMachineSelf: () => ({ display_name: 'box-a' }) } });
  machineSelf.load(); // deliberately NOT awaited: the real store is synchronous, and the boot path calls it this way
  assert.equal(machineSelf.current().displayName, 'box-a');
  assert.equal(bootName(), 'box-a');
});

test('a cache that has not been read yet names nothing — never the hostname-derived id', () => {
  machineSelf.configure({ db: { getMachineSelf: () => ({ display_name: 'box-a' }) } });
  assert.equal(machineSelf.isLoaded(), false);
  // No load() yet: this is the boot window. The manifest must not answer the hostname.
  assert.equal(bootName(), '');
  assert.notEqual(bootName(), 'example-host');
});

test('a cache that HAS loaded with no name keeps the hostname default (the multi-box rule)', () => {
  machineSelf.configure({ db: { getMachineSelf: () => ({ display_name: '' }) } });
  machineSelf.load();
  assert.equal(machineSelf.isLoaded(), true);
  assert.equal(bootName({ hostname: 'worker-box-01' }), 'worker-box-01');
});

test('a caller that passes no machine-self cache at all is unchanged (hostname default)', () => {
  assert.equal(bootName({ hostname: 'dev-host', machineSelfState: null }), 'dev-host');
  // An explicit cache object without the `loaded` flag (older/other callers) is treated as read.
  assert.equal(bootName({ hostname: 'dev-host', machineSelfState: { displayName: '' } }), 'dev-host');
  assert.equal(bootName({ hostname: 'dev-host', machineSelfState: { displayName: 'Build box' } }), 'Build box');
});

test('a thenable store is still awaited, and marks the cache read', async () => {
  machineSelf.configure({ db: { getMachineSelf: () => Promise.resolve({ displayName: 'Async Box' }) } });
  const pending = machineSelf.load();
  assert.equal(machineSelf.current().displayName, '');
  assert.equal(machineSelf.isLoaded(), false);
  await pending;
  assert.equal(machineSelf.current().displayName, 'Async Box');
  assert.equal(machineSelf.isLoaded(), true);
});

test('a store with no getMachineSelf, and a throwing store, both settle as read (defaults, never a hang)', async () => {
  machineSelf.configure({ db: {} });
  await machineSelf.load();
  assert.equal(machineSelf.isLoaded(), true);
  assert.equal(bootName({ hostname: 'bare-box' }), 'bare-box');

  machineSelf._resetForTests();
  machineSelf.configure({ db: { getMachineSelf: () => { throw new Error('no such table: machine_self'); } } });
  assert.equal(machineSelf.load() instanceof Promise, true);
  assert.equal(machineSelf.isLoaded(), true);
  assert.equal(bootName({ hostname: 'pre-migration-box' }), 'pre-migration-box');
});

test('the boot-window identity is never the hostname even through the 30 s self-identity memo shape', () => {
  // The memo is a straight TTL cache over whatever `build` answers; the fix is that `build` no longer
  // sees the hostname during the window. Pin the value the memo's build would read at that moment.
  const { createSelfIdentityMemo } = require('../lib/self-identity-memo');
  machineSelf.configure({ db: { getMachineSelf: () => ({ display_name: 'box-a' }) } });
  const build = () => ({
    instanceId: 'ctm-example-host-3456',
    displayName: bootName(),
  });
  const before = createSelfIdentityMemo({ build })();
  assert.equal(before.displayName, '', 'an unread cache names nothing, not the hostname id');
  machineSelf.load();
  const memo = createSelfIdentityMemo({ build });
  memo(); // first call is the one that gets cached for the TTL
  assert.equal(memo().displayName, 'box-a');
});
