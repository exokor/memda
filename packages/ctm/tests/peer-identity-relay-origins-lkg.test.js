'use strict';

// The coordinator
// keeps its OWN relay-origin LKG. Before this, `_kickRelayOriginsRefresh` wrote `[]` on any failed
// refresh and `ownRelayOrigins()` returned `[]` before the first refresh landed, so a coordinator that
// restarted or crash-looped advertised `relayOrigins: []` to every member.
//
// The behaviour is ONE on-disk file, `<getDataDir()>/own-relay-origins.json` ({version:1, origins, at},
// atomic tmp+rename); this file drives it under its own temp data dir (never in-tree, no
// abandoned listeners). `collectStatus`/`outboundOnlyInForce` are stubbed on the REAL module exports
// (the same seam tests/lan-advertise.test.js uses) so no plugin host, socket or CLI is ever touched.
//
// @test-inputs: ../lib/peer-identity.js ../lib/machine-access-status.js ../lib/outbound-only.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const peerIdentity = require('../lib/peer-identity');
const accessStatus = require('../lib/machine-access-status');
const outboundOnly = require('../lib/outbound-only');

// No private machine name; the relay tenant form only.
const O1 = 'https://coord-a.relay.example';
const O2 = 'https://coord-a-2.relay.example';
const LKG_FILE = 'own-relay-origins.json';

/** One macrotask yield: the async refresh lands on the NEXT read. */
function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

function mkDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-own-relay-lkg-'));
}

function lkgPath(dir) {
  return path.join(dir, LKG_FILE);
}

/** Write the on-disk LKG the way the module's own writer does (the {version, origins, at} contract). */
function writeLkg(dir, origins) {
  fs.writeFileSync(lkgPath(dir), JSON.stringify({ version: 1, origins, at: Date.now() }));
}

function readLkg(dir) {
  return JSON.parse(fs.readFileSync(lkgPath(dir), 'utf8'));
}

/** Stub `collectStatus` on the real module; returns a restore fn. */
function stubCollectStatus(impl) {
  const real = accessStatus.collectStatus;
  accessStatus.collectStatus = impl;
  return () => { accessStatus.collectStatus = real; };
}

/** Stub `outboundOnlyInForce` on the real module; returns a restore fn. */
function stubOutboundOnly(value) {
  const real = outboundOnly.outboundOnlyInForce;
  outboundOnly.outboundOnlyInForce = () => value;
  return () => { outboundOnly.outboundOnlyInForce = real; };
}

test('a rejected refresh keeps the previous non-empty list', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir }), [], 'boot read: nothing yet');
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1], 'the first refresh landed');
    assert.deepEqual(readLkg(dir).origins, [O1], 'and the LKG was written');

    // The refresh now rejects. The cache is stale, so the read kicks a refresh and serves the cache.
    restore();
    const restoreThrow = stubCollectStatus(async () => { throw new Error('refresh failed'); });
    try {
      const later = Date.now() + 10 * 60_000;
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'the stale cache is served');
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'the rejected refresh kept it');
      assert.deepEqual(readLkg(dir).origins, [O1], 'and the LKG is untouched');
    } finally {
      restoreThrow();
    }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a synchronously thrown refresh keeps the previous non-empty list too', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1]);

    restore();
    const restoreThrow = stubCollectStatus(() => { throw new Error('sync throw'); });
    try {
      const later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'the throw kept it');
    } finally {
      restoreThrow();
    }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a resolved empty refresh keeps the previous list while the relay method is not definitively off', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1]);

    // Relay method PRESENT, `availability: 'available'`, `enabled: true`, but no origin this window.
    let stub = stubCollectStatus(async () => ({ methods: [{ pluginId: 'relay', availability: 'available', enabled: true, origin: null }] }));
    try {
      let later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'kept');
    } finally { stub(); }

    // Relay method present but UNKNOWN state (`availability: 'unknown'`, `enabled: null`).
    stub = stubCollectStatus(async () => ({ methods: [{ pluginId: 'relay', availability: 'unknown', enabled: null }] }));
    try {
      let later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'unknown never erases');
    } finally { stub(); }

    // No relay method at all in the list (an unloaded plugin) is likewise NOT definitive.
    stub = stubCollectStatus(async () => ({ methods: [] }));
    try {
      let later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'an absent plugin is not proof of off');
    } finally { stub(); }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a definitively off relay method (availability missing) erases to []', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1]);

    restore();
    const restoreOff = stubCollectStatus(async () => ({ methods: [{ pluginId: 'relay', availability: 'missing', enabled: null }] }));
    try {
      const later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [], 'definitively absent ⇒ []');
      assert.deepEqual(readLkg(dir).origins, [], 'and the LKG is erased');
    } finally { restoreOff(); }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a definitively off relay method (enabled false) erases to []', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1]);

    restore();
    const restoreOff = stubCollectStatus(async () => ({ methods: [{ pluginId: 'relay', availability: 'available', enabled: false }] }));
    try {
      const later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [], 'definitively disabled ⇒ []');
      assert.deepEqual(readLkg(dir).origins, [], 'and the LKG is erased');
    } finally { restoreOff(); }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('availability "unsupported" (core\'s no-producer placeholder) is NOT definitive', async () => {
  const dir = mkDataDir();
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O1]);

    restore();
    const restoreUnsupported = stubCollectStatus(async () => ({ methods: [{ pluginId: 'relay', availability: 'unsupported', enabled: null }] }));
    try {
      const later = Date.now() + 10 * 60_000;
      peerIdentity.ownRelayOrigins({ now: later, dataDir: dir });
      await flushAsync();
      await flushAsync();
      assert.deepEqual(peerIdentity.ownRelayOrigins({ now: later, dataDir: dir }), [O1], 'a missing producer seam never erases');
    } finally { restoreUnsupported(); }
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a re-required module serves the on-disk LKG from the first call, before any refresh', () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  peerIdentity._resetForTests();
  const modPath = require.resolve('../lib/peer-identity');
  const saved = require.cache[modPath];
  delete require.cache[modPath];
  const restore = stubCollectStatus(() => new Promise(() => {})); // never lands
  try {
    const fresh = require('../lib/peer-identity');
    assert.deepEqual(fresh.ownRelayOrigins({ dataDir: dir }), [O1], 'read from disk, memoised, before any refresh');
  } finally {
    restore();
    if (saved) require.cache[modPath] = saved;
    else delete require.cache[modPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLkg tolerates a missing, corrupt or hostile file (never a throw)', () => {
  const dir = mkDataDir();
  // No file yet.
  assert.deepEqual(peerIdentity._loadOwnRelayOriginsLkg({ dataDir: dir }), [], 'missing file ⇒ []');
  // Corrupt JSON.
  fs.writeFileSync(lkgPath(dir), '{ not json');
  assert.deepEqual(peerIdentity._loadOwnRelayOriginsLkg({ dataDir: dir }), [], 'corrupt file ⇒ []');
  // Non-array origins.
  fs.writeFileSync(lkgPath(dir), JSON.stringify({ version: 1, origins: 'nope', at: 1 }));
  assert.deepEqual(peerIdentity._loadOwnRelayOriginsLkg({ dataDir: dir }), [], 'non-array origins ⇒ []');
  // Mixed schemes / non-origin forms are dropped; https origins capped at four.
  writeLkg(dir, ['http://coord-a.relay.example', 'not a url', `${O1}/path`, O1, O2,
    'https://c.relay.example', 'https://d.relay.example', 'https://e.relay.example']);
  assert.deepEqual(peerIdentity._loadOwnRelayOriginsLkg({ dataDir: dir }), [O1, O2, 'https://c.relay.example', 'https://d.relay.example'],
    'https origins only, origin form, capped at 4');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('outbound-only still advertises [] (ownPeerAdvertisement)', async () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  peerIdentity._setProbeSelfInstanceIdForTests(() => 'self-1');
  const restoreCollect = stubCollectStatus(async () => ({ methods: [{ origin: O1 }] }));
  const restoreOut = stubOutboundOnly(true);
  try {
    assert.deepEqual(peerIdentity.ownPeerAdvertisement({ dataDir: dir }).relayOrigins, [], 'link-only advertises no relay origin');
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownPeerAdvertisement({ dataDir: dir }).relayOrigins, [], 'still [] after the refresh lands');
  } finally {
    restoreOut();
    restoreCollect();
    peerIdentity._setProbeFetchForTests(null);
    peerIdentity._setProbeSelfInstanceIdForTests(null);
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Complement: with outbound-only OFF the LKG is advertised', () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  peerIdentity._setProbeSelfInstanceIdForTests(() => 'self-1');
  const restoreCollect = stubCollectStatus(() => new Promise(() => {}));
  const restoreOut = stubOutboundOnly(false);
  try {
    assert.deepEqual(peerIdentity.ownPeerAdvertisement({ dataDir: dir }).relayOrigins, [O1], 'the LKG rides both channels');
  } finally {
    restoreOut();
    restoreCollect();
    peerIdentity._setProbeFetchForTests(null);
    peerIdentity._setProbeSelfInstanceIdForTests(null);
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the LKG is read once and memoised — a later file edit is not re-read', () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(() => new Promise(() => {})); // never lands, so the cache stays null
  try {
    assert.deepEqual(peerIdentity.ownRelayOrigins({ dataDir: dir }), [O1]);
    writeLkg(dir, [O2]); // the file now says something else
    assert.deepEqual(peerIdentity.ownRelayOrigins({ dataDir: dir }), [O1], 'the memoised read is served, not a second disk read');
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_saveOwnRelayOriginsLkg writes the {version, origins, at} contract and leaves no tmp behind', () => {
  const dir = mkDataDir();
  try {
    // Normalised on the way in: a non-https form and a path-bearing url are dropped, duplicates collapse.
    assert.equal(peerIdentity._saveOwnRelayOriginsLkg([`${O1}/path`, 'not a url', O1], { dataDir: dir, now: 1234 }), true);
    assert.deepEqual(readLkg(dir), { version: 1, origins: [O1], at: 1234 });
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'the tmp file was renamed away');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_saveOwnRelayOriginsLkg swallows a write fault (false, never a throw, prior file intact)', () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  const blocker = path.join(dir, 'blocked'); // a FILE where the LKG directory would have to be
  fs.writeFileSync(blocker, 'not a dir');
  try {
    assert.equal(peerIdentity._saveOwnRelayOriginsLkg([O2], { dataDir: blocker, now: 1 }), false, 'mkdir/write fault ⇒ false');
    assert.deepEqual(readLkg(dir).origins, [O1], 'the pre-existing LKG is untouched by the failed write');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-empty refresh replaces the LKG on disk (proven newer)', async () => {
  const dir = mkDataDir();
  writeLkg(dir, [O1]);
  peerIdentity._resetForTests();
  const restore = stubCollectStatus(async () => ({ methods: [{ origin: O2 }] }));
  try {
    peerIdentity.ownRelayOrigins({ now: 1, dataDir: dir });
    await flushAsync();
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: 2, dataDir: dir }), [O2]);
    assert.deepEqual(readLkg(dir).origins, [O2], 'the proven newer list replaced the LKG');
  } finally {
    restore();
    peerIdentity._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
