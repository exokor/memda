'use strict';

// packages/shared/tests/macos-permissions-ledger-churn.test.js — churn.
// 200 seeded iterations of randomly flipped stub probes and fingerprints drive
// nextLedger -> diffLedger -> writeLedger -> readLedger against a temp dir. The ledger must always
// stay parseable, a never_granted loss is never banner-worthy, and dismissKey is unique per
// (permission, fingerprint).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PERMISSION_IDS,
} = require('../macos-permissions');
const {
  LEDGER_SCHEMA,
  diffLedger,
  nextLedger,
  readLedger,
  writeLedger,
  dismissKey,
} = require('../macos-permissions-ledger');

const ITERATIONS = 200;
const STATUSES = ['granted', 'denied', 'not_determined', 'unknown', 'unavailable'];

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Banner-worthy losses: everything diffLedger reports EXCEPT never_granted (a first-run absence is
// not a loss the owner can act on). The module exposes no filter, so this is the test's own.
function bannerWorthy(losses) {
  return losses.filter((loss) => loss.cause !== 'never_granted');
}

function identityFor(index, fingerprint) {
  return {
    kind: index % 3 === 0 ? 'bundle' : 'path',
    clientId: `com.example.client-${index % 4}`,
    path: `/opt/client-${index % 4}`,
    teamId: index % 5 === 0 ? null : 'TEAM123',
    tier: 1,
    designatedRequirement: `identifier "com.example.client-${index % 4}"`,
    fingerprint,
  };
}

test('churn: ledger stays parseable, never_granted is never banner-worthy, dismissKey is unique per (id, fingerprint)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-churn-'));
  const file = path.join(dir, 'permissions-ledger.json');
  try {
    const rand = lcg(0x5eed);
    const base = Date.UTC(2026, 0, 1);
    let ledger = null;
    let identity = identityFor(0, 'fp-0000');
    const keysByPermissionAndFp = new Map();

    for (let i = 0; i < ITERATIONS; i += 1) {
      // Randomly flip the fingerprint (a new build / re-sign) about a quarter of the time.
      if (rand() < 0.25) identity = identityFor(i, `fp-${i}-${Math.floor(rand() * 1e6)}`);
      const rows = PERMISSION_IDS.map((id) => ({ id, status: STATUSES[Math.floor(rand() * STATUSES.length)] }));

      const losses = diffLedger(ledger, identity, rows);
      // purity: a second call is deep-equal
      assert.deepEqual(diffLedger(ledger, identity, rows), losses, `iteration ${i} purity`);

      const banner = bannerWorthy(losses);
      assert.ok(banner.every((loss) => loss.cause !== 'never_granted'), `iteration ${i} banner excludes never_granted`);

      for (const loss of banner) {
        const fingerprint = loss.toFingerprint || loss.fromFingerprint || 'none';
        const bucket = `${loss.permissionId}\u0000${fingerprint}`;
        const key = dismissKey(loss);
        if (!keysByPermissionAndFp.has(bucket)) keysByPermissionAndFp.set(bucket, new Set());
        keysByPermissionAndFp.get(bucket).add(key);
      }

      ledger = nextLedger(ledger, identity, rows, {
        now: new Date(base + i * 1000),
        legacyClients: i % 5 === 0 ? ['legacy-old'] : [],
      });
      writeLedger(file, ledger);

      const parsed = readLedger(file);
      assert.ok(parsed, `iteration ${i} parseable`);
      assert.equal(parsed.schema, LEDGER_SCHEMA);
      assert.ok(parsed.identity && parsed.identity.fingerprint === identity.fingerprint);
      assert.equal(typeof parsed.grants, 'object');
      assert.ok(Array.isArray(parsed.legacyClients));
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      if (parsed.previous) assert.deepEqual(Object.keys(parsed.previous), ['identity', 'grants']);
    }

    assert.equal(keysByPermissionAndFp.size > 0, true);
    for (const [bucket, keys] of keysByPermissionAndFp) {
      assert.equal(keys.size, 1, `one dismissKey for ${bucket}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('churn: a stable identity keeps its grant history (lostAt) instead of forgetting it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-churn-history-'));
  const file = path.join(dir, 'permissions-ledger.json');
  try {
    const identity = identityFor(1, 'fp-stable');
    const granted = nextLedger(null, identity, [{ id: 'fda', status: 'granted' }], { now: new Date(0) });
    writeLedger(file, granted);
    let losses = diffLedger(readLedger(file), identity, [{ id: 'fda', status: 'denied' }]);
    assert.deepEqual(losses.map((l) => l.cause), ['revoked_or_reset']);
    const afterLoss = nextLedger(readLedger(file), identity, [{ id: 'fda', status: 'denied' }], { now: new Date(1000) });
    writeLedger(file, afterLoss);
    assert.equal(afterLoss.grants.fda.status, 'granted');
    assert.equal(afterLoss.grants.fda.lostAt, new Date(1000).toISOString());
    // re-running the same denied probe still reports the same, dismissable loss
    losses = diffLedger(readLedger(file), identity, [{ id: 'fda', status: 'denied' }]);
    assert.equal(losses[0].cause, 'revoked_or_reset');
    assert.equal(dismissKey(losses[0]), dismissKey({ permissionId: 'fda', toFingerprint: 'fp-stable' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
