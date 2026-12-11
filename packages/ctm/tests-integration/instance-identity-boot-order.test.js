'use strict';

// The identity primitive.
//
// Root cause under test: server.js used to snapshot `dbModule.getCurrentHostedInstanceId()`
// into a module-scope `const` hundreds of lines before `dbModule.initDb()` ran. With no DB
// open, db.js's lenient `_currentHostedInstanceId()` swallows its own "Database not
// initialized" failure and returns `_defaultHostedInstanceId()` — a hostname/port-derived
// token (`ctm-<host>-<port>`) indistinguishable from a real id but NOT this process's identity.
// lib/instance-identity-access.js replaces that: a lazy, memoized accessor that derives at most
// once, strictly after the DB is open, and throws instead of ever faking a plausible default.
//
// Both cases below are written to FAIL against the pre-fix code (a bare
// `dbModule.getCurrentHostedInstanceId()` snapshot taken before initDb) and PASS once the
// accessor module is wired in and used at point of use. No server.js is loaded here — this
// suite exercises only db.js + lib/instance-identity-access.js directly (server.js boot would
// bind ports and pull in the whole app, which is out of scope for a unit suite and unsafe to
// run against real ports per this repo's hard rules).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try { dbModule.closeDb(); } catch { /* expected: best-effort teardown, dir removal below is what matters */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
}

// "The plausible default" — MUST run before any dbModule.initDb() call in this process, so
// it genuinely observes the pre-init state. node:test runs tests within a file sequentially by
// default (no concurrency requested here), so this being the first `test()` call is sufficient.
test('getInstanceIdentity() before initDb throws IdentityNotReadyError, never a hostname-derived default', () => {
  // Sanity: the DB really is not initialized yet in this fresh process.
  assert.throws(() => dbModule.getDb(), /Database not initialized/);

  // Force a fresh module instance so no earlier test file (if ever run in-process) could have
  // left a memoized identity behind.
  delete require.cache[require.resolve('../lib/instance-identity-access')];
  const identityAccess = require('../lib/instance-identity-access');

  assert.equal(identityAccess.isIdentityReady(), false);
  assert.equal(identityAccess.getCachedInstanceId(), null,
    'the non-deriving accessor must not create a hostname or DB fallback before readiness');

  let thrown = null;
  try {
    identityAccess.getInstanceIdentity();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'getInstanceIdentity() must throw before the DB is initialized');
  assert.equal(thrown.name, 'IdentityNotReadyError');
  assert.equal(thrown.code, 'IDENTITY_NOT_READY');
  assert.ok(thrown instanceof identityAccess.IdentityNotReadyError);
  // The old bug's signature: a hostname/port-derived default that LOOKS like a real id
  // (`ctm-<host>-<port>`). The thrown message must never contain one.
  assert.doesNotMatch(thrown.message, /ctm-[a-z0-9.-]+-\d+/i,
    'thrown message must not leak a hostname-derived default id');

  // required: false must return null instead of throwing (diagnostics/logging callers).
  assert.equal(identityAccess.getInstanceIdentity({ required: false }), null);
});

test('the boot seam — id used by the ownership projection equals the id the restamp wrote, after a clone-detected mint', () => {
  const sourceDir = tempDir('ctm-identity-boot-source-');
  const cloneDir = tempDir('ctm-identity-boot-clone-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    const sourceDb = path.join(sourceDir, 'task-manager.db');
    dbModule.initDb(sourceDb);
    const sourceIdentity = dbModule.getOrCreateInstanceIdentity();
    assert.ok(sourceIdentity.instance_id);
    dbModule.getDb().pragma('wal_checkpoint(TRUNCATE)');
    dbModule.closeDb();

    // Clone the DB file onto a different data dir — same trigger local-remote-state-ownership.test.js
    // uses to force ensureHostIdentity's clone_detected mint path.
    const cloneDb = path.join(cloneDir, 'task-manager.db');
    fs.copyFileSync(sourceDb, cloneDb);

    delete require.cache[require.resolve('../lib/instance-identity-access')];
    const identityAccess = require('../lib/instance-identity-access');

    dbModule.initDb(cloneDb);

    // This mirrors server.js's boot-time prime call (server.js:~5733) plus the restamp
    // (server.js:~5744) — the two calls that establish the authoritative id for this process.
    const bootIdentity = dbModule.getOrCreateInstanceIdentity({
      fallbackInstanceId: '',
      hostname: os.hostname(),
      port: '0',
    });
    assert.equal(bootIdentity.clone_detected, true, 'sanity: this scenario must actually clone-detect');
    const restampResult = dbModule.restampOwnerLineage({ currentId: bootIdentity.instance_id });
    assert.equal(restampResult.ok, true);

    // Boot-seam assertion: passes when the accessor agrees with the authoritative mint.
    assert.doesNotThrow(() => identityAccess.assertIdentitySeam({ authoritativeId: bootIdentity.instance_id }));

    // The id the ownership projection would use (getInstanceIdentity().instanceId) must equal
    // the id the restamp wrote (bootIdentity.instance_id, the currentId restampOwnerLineage used).
    const projectionId = identityAccess.getInstanceIdentity().instanceId;
    assert.equal(projectionId, bootIdentity.instance_id);
    assert.equal(identityAccess.getCachedInstanceId(), bootIdentity.instance_id,
      'the cached accessor reports the exact boot memo without deriving a second identity');
    assert.notEqual(projectionId, sourceIdentity.instance_id,
      'sanity: the clone must actually have minted a DIFFERENT id than the source');

    // A disagreeing authority must fail loudly, not silently pass.
    delete require.cache[require.resolve('../lib/instance-identity-access')];
    const identityAccess2 = require('../lib/instance-identity-access');
    // Prime the memo first so the "disagree" path is exercised against a real cached value.
    identityAccess2.getInstanceIdentity();
    assert.throws(
      () => identityAccess2.assertIdentitySeam({ authoritativeId: 'ctm-some-other-instance-000000' }),
      /boot-seam mismatch/,
    );
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    cleanupDir(sourceDir);
    cleanupDir(cloneDir);
  }
});

test('identity is derived at most once per process in steady state (≤1 across 1,000 ownership decisions)', () => {
  const dir = tempDir('ctm-identity-steady-state-');
  try {
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    dbModule.getOrCreateInstanceIdentity({ hostname: os.hostname(), port: '0' });

    delete require.cache[require.resolve('../lib/instance-identity-access')];
    const identityAccess = require('../lib/instance-identity-access');

    // Prime once (this is the ONE legitimate derivation).
    identityAccess.getInstanceIdentity();
    const countAfterFirst = identityAccess._debugDerivationCount();
    assert.equal(countAfterFirst, 1);

    for (let i = 0; i < 1000; i += 1) {
      identityAccess.getInstanceIdentity();
      identityAccess.getInstanceIdentity({ required: false });
      identityAccess.isIdentityReady();
    }

    assert.ok(
      identityAccess._debugDerivationCount() <= 1,
      `expected at most 1 derivation across 1000 simulated ownership decisions, got ${identityAccess._debugDerivationCount()}`,
    );
  } finally {
    cleanupDir(dir);
  }
});

test('no module-scope binding in server.js is initialized from an identity accessor', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const offendingPatterns = [
    /^(?:const|let)\s+\w+\s*=.*\bgetCurrentHostedInstanceId\b/m,
    /^(?:const|let)\s+\w+\s*=.*\bgetOwnerLineageComponent\b/m,
    /^(?:const|let)\s+\w+\s*=.*\bgetOrCreateInstanceIdentity\b/m,
    /^(?:const|let)\s+\w+\s*=.*\bgetHostedIdentityState\b/m,
  ];
  for (const pattern of offendingPatterns) {
    assert.doesNotMatch(serverSource, pattern,
      `found a module-scope const/let initialized from an identity accessor (pattern: ${pattern})`);
  }
});

test('invalidateInstanceIdentity is wired to db.js initDb/connectDb/closeDb and re-derives lazily after each', () => {
  const dir = tempDir('ctm-identity-invalidate-');
  try {
    delete require.cache[require.resolve('../lib/instance-identity-access')];
    const identityAccess = require('../lib/instance-identity-access');

    dbModule.initDb(path.join(dir, 'task-manager.db'));
    dbModule.getOrCreateInstanceIdentity({ hostname: os.hostname(), port: '0' });
    const first = identityAccess.getInstanceIdentity().instanceId;
    assert.ok(first);
    assert.equal(identityAccess._debugDerivationCount(), 1);

    // closeDb() must invalidate AND leave the DB genuinely closed, so a probe right after must
    // report not-ready (no successful derivation is even possible without an open DB).
    dbModule.closeDb();
    assert.equal(identityAccess.isIdentityReady(), false);
    assert.equal(identityAccess._debugDerivationCount(), 1, 'a failed readiness probe must not count as a derivation');

    // initDb() must ALSO invalidate the memo — reopening the same file and re-deriving
    // (rather than resurrecting the pre-close memo) increments the derivation counter a SECOND
    // time even though the resulting id is identical (same DB file, same host). If initDb had
    // NOT invalidated the memo, this call would silently return the stale pre-close value with
    // no new derivation, and the counter would stay at 1.
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    dbModule.getOrCreateInstanceIdentity({ hostname: os.hostname(), port: '0' });
    const second = identityAccess.getInstanceIdentity().instanceId;
    assert.equal(second, first);
    assert.equal(identityAccess._debugDerivationCount(), 2, 'initDb must invalidate the memo, forcing a fresh derivation');
  } finally {
    cleanupDir(dir);
  }
});
