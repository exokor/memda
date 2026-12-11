'use strict';

// lib/health.js is the ONE /healthz answer path. These pins are the
// unit-tier twin of tests-integration/healthz-shape-characterization.test.js — same key
// order, same derived rules, same degraded defaults the pre-extraction inline handler produced.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const health = require('../lib/health');

const HEALTHY_INPUTS = {
  heartbeatMsAgo: 1200,
  wal: null,
  jobsStale: { count: 0, worst: null },
  eventLoop: { enabled: false },
  governorStatus: { level: 'ok', reason: 'ok', since_ms: 5, rejected_by_class: { interactive: 0, background: 0, bulk: 0 }, floor: null },
  shuttingDown: false,
  mcpReady: true,
  depsReadiness: { ok: null, reason: 'no-report' },
  migrations: { gateway: 'skipped', bootJobs: { incomplete: 0 } },
  gatewayConfig: { running: false },
  budget: { available: 3, over_budget: false },
  tick: { atMs: 1, ageMs: 100 },
  zombieSuspect: false,
  zombieStatus: { suspect: false, firstSystemicRejectAt: null, rejectsInWindow: 0, lastCode: null, lastJob: null },
  writeLockStatus: { foreignHolder: null, heldMs: null },
  contractSnapshot: { ledger_error: null },
  contractMode: 'warn',
};

test('composeHealthz: healthy key order is the wire contract', () => {
  const body = health.composeHealthz(HEALTHY_INPUTS);
  assert.deepEqual(Object.keys(body), ['ok', 'pid', 'uptime_s', 'liveness', 'wal', 'jobs_stale', 'event_loop', 'governor', 'readiness', 'contract_mode', 'write_lock', 'code', 'schema']);
  assert.deepEqual(Object.keys(body.governor), ['level', 'reason', 'host', 'since_ms', 'rejected_by_class', 'floor', 'rejected_by_reason', 'active', 'maxHeavy', 'maxDbHeavy', 'activeHeavy', 'activeDbHeavy']);
  assert.deepEqual(Object.keys(body.readiness), ['shutting_down', 'mcp', 'deps', 'migrations', 'gatewayConfig', 'budget', 'scheduler_recent_tick', 'zombie_suspect', 'foreground_ledger_error', 'zombie', 'jobs_disabled', 'brain_query']);
  assert.equal(body.ok, true);
  assert.equal(body.pid, process.pid);
  assert.equal(typeof body.uptime_s, 'number');
  assert.deepEqual(body.liveness, { heartbeat_ms_ago: 1200 });
  assert.deepEqual(body.event_loop, { enabled: false });
  assert.equal(body.readiness.budget, true);
  assert.equal(body.readiness.scheduler_recent_tick, true);
  assert.equal(body.readiness.zombie_suspect, false);
  assert.equal(body.readiness.foreground_ledger_error, null);
  assert.deepEqual(body.readiness.jobs_disabled, []);
  assert.equal(body.contract_mode, 'warn');
  assert.deepEqual(body.write_lock, { foreignHolder: null, heldMs: null });
});

test('composeHealthz: jobsDisabled — surfaced as readiness.jobs_disabled, does NOT flip readiness', () => {
  const disabled = [{ name: 'think', reason: 'write_forbidden', since: 1700000000000, error: 'attempt to write a readonly database' }];
  const body = health.composeHealthz({ ...HEALTHY_INPUTS, jobsDisabled: disabled });
  assert.deepEqual(body.readiness.jobs_disabled, disabled);
  // A disabled background job is not "not ready" — every other readiness
  // rule stays exactly what the healthy fixture would otherwise produce.
  assert.equal(body.readiness.scheduler_recent_tick, true);
  assert.equal(body.readiness.zombie_suspect, false);
  assert.equal(body.ok, true);
});

test('composeHealthz: jobsDisabled defaults to [] when omitted or non-array', () => {
  assert.deepEqual(health.composeHealthz(HEALTHY_INPUTS).readiness.jobs_disabled, []);
  assert.deepEqual(health.composeHealthz({ ...HEALTHY_INPUTS, jobsDisabled: null }).readiness.jobs_disabled, []);
  assert.deepEqual(health.composeHealthz({ ...HEALTHY_INPUTS, jobsDisabled: 'not-an-array' }).readiness.jobs_disabled, []);
});

test('composeHealthz: governor.active is capped at 20, longest-held first, with ageMs', () => {
  const now = 1_000_000;
  const nowFn = () => now;
  const active = [];
  for (let i = 0; i < 25; i += 1) {
    active.push({
      id: i, name: `lease-${i}`, criticality: 'background', heavy: true, dbHeavy: i % 2 === 0,
      acquiredAt: now - i * 10, // higher i => older => should sort first
    });
  }
  const original = Date.now;
  Date.now = nowFn;
  try {
    const body = health.composeHealthz({ ...HEALTHY_INPUTS, governorStatus: { ...HEALTHY_INPUTS.governorStatus, active } });
    assert.equal(body.governor.active.length, 20, 'capped at 20');
    assert.equal(body.governor.active[0].id, 24, 'oldest (longest-held) lease sorts first');
    assert.equal(body.governor.active[0].ageMs, 240);
    assert.deepEqual(Object.keys(body.governor.active[0]), ['id', 'name', 'criticality', 'heavy', 'dbHeavy', 'ageMs']);
  } finally {
    Date.now = original;
  }
});

test('composeHealthz: governor.rejected_by_reason projects the governor status verbatim', () => {
  const body = health.composeHealthz({
    ...HEALTHY_INPUTS,
    governorStatus: { ...HEALTHY_INPUTS.governorStatus, rejectedByReason: { 'heavy-capacity': 3, 'rss-soft': 1 }, maxHeavy: 2, maxDbHeavy: 1, activeHeavy: 1, activeDbHeavy: 0 },
  });
  assert.deepEqual(body.governor.rejected_by_reason, { 'heavy-capacity': 3, 'rss-soft': 1 });
  assert.equal(body.governor.maxHeavy, 2);
  assert.equal(body.governor.maxDbHeavy, 1);
  assert.equal(body.governor.activeHeavy, 1);
  assert.equal(body.governor.activeDbHeavy, 0);
});

test('composeHealthz: readiness.zombie names the rule (code/job) behind the systemic clock', () => {
  const body = health.composeHealthz({
    ...HEALTHY_INPUTS,
    zombieStatus: { suspect: true, firstSystemicRejectAt: 555, rejectsInWindow: 4, lastCode: 'MEMDA_RESOURCE_DEFERRED', lastJob: 'wal-checkpoint' },
  });
  assert.deepEqual(body.readiness.zombie, { suspect: true, firstSystemicRejectAt: 555, rejectsInWindow: 4, lastCode: 'MEMDA_RESOURCE_DEFERRED', lastJob: 'wal-checkpoint' });
});

test('composeHealthz: write_lock projects a foreign-hold incident', () => {
  const body = health.composeHealthz({
    ...HEALTHY_INPUTS,
    writeLockStatus: { foreignHolder: { pid: 4242, role: 'other-daemon', argv0: 'other.js', purpose: 'backup' }, heldMs: 35000 },
  });
  assert.deepEqual(body.write_lock, { foreignHolder: { pid: 4242, role: 'other-daemon', argv0: 'other.js', purpose: 'backup' }, heldMs: 35000 });
});

test('composeHealthz: derived rules — budget, recent tick (30s), event-loop p99, governor defaults', () => {
  const at = (over) => health.composeHealthz({ ...HEALTHY_INPUTS, ...over });
  assert.equal(at({ budget: { available: 0, over_budget: false } }).readiness.budget, true, 'not over budget counts as ready');
  assert.equal(at({ budget: { available: 0, over_budget: true } }).readiness.budget, false);
  assert.equal(at({ budget: { available: 1, over_budget: true } }).readiness.budget, true, 'any available connection counts');
  assert.equal(at({ tick: { atMs: 1, ageMs: 30000 } }).readiness.scheduler_recent_tick, true);
  assert.equal(at({ tick: { atMs: 1, ageMs: 30001 } }).readiness.scheduler_recent_tick, false);
  assert.equal(at({ tick: { atMs: null, ageMs: null } }).readiness.scheduler_recent_tick, false);
  assert.deepEqual(at({ eventLoop: { enabled: true, p99_ms: 12.5, max_ms: 99 } }).event_loop, { p99_ms: 12.5 });
  assert.deepEqual(at({ eventLoop: null }).event_loop, { enabled: false });
  assert.deepEqual(at({ governorStatus: {} }).governor, {
    level: 'ok', reason: 'ok', host: { level: 'ok', kernel_level: null, swap_used_pct: null, swap_used_bytes: null, swap_total_bytes: null, swapouts_delta: null, pageout_sustained_samples: 0, sampled_at: 0 }, since_ms: 0, rejected_by_class: { interactive: 0, background: 0, bulk: 0 }, floor: null,
    rejected_by_reason: {}, active: [], maxHeavy: null, maxDbHeavy: null, activeHeavy: 0, activeDbHeavy: 0,
  });
  assert.equal(at({ governorStatus: { since_ms: -4 } }).governor.since_ms, 0);
  assert.equal(at({ governorStatus: { since_ms: 'x' } }).governor.since_ms, 0);
  assert.equal(at({ contractSnapshot: { ledger_error: 'expired: 2 entries' } }).readiness.foreground_ledger_error, 'expired: 2 entries');
  assert.equal(at({ shuttingDown: true }).readiness.shutting_down, true);
  assert.equal(at({ zombieSuspect: true }).readiness.zombie_suspect, true);
});

test('composeHealthz: every failed probe degrades to the inline handler\'s value, never throws', () => {
  const body = health.composeHealthz({});
  assert.equal(body.ok, true);
  assert.deepEqual(body.liveness, { heartbeat_ms_ago: null });
  assert.equal(body.wal, null);
  assert.equal(body.jobs_stale, null);
  assert.deepEqual(body.event_loop, { enabled: false });
  assert.equal(body.readiness.mcp, null);
  assert.equal(body.readiness.deps, null);
  assert.equal(body.readiness.migrations, null);
  assert.equal(body.readiness.gatewayConfig, null);
  assert.equal(body.readiness.budget, false);
  assert.equal(body.readiness.scheduler_recent_tick, false);
  assert.equal(body.readiness.shutting_down, false);
  assert.equal(body.readiness.zombie_suspect, false);
  assert.equal(body.readiness.foreground_ledger_error, null);
  assert.equal(body.contract_mode, undefined, 'JSON.stringify drops it, exactly like the inline handler did when mode was unset');
  assert.deepEqual(body.readiness.zombie, { suspect: false, firstSystemicRejectAt: null, rejectsInWindow: 0, lastCode: null, lastJob: null });
  assert.deepEqual(body.readiness.jobs_disabled, []);
  assert.deepEqual(body.write_lock, { foreignHolder: null, heldMs: null });
  assert.deepEqual(body.governor.active, []);
  assert.deepEqual(body.governor.rejected_by_reason, {});
});

test('legacy health paths are re-exports of the SAME functions and share one runtime ledger', () => {
  const serviceHealth = require('../lib/service-health');
  const serviceReadiness = require('../lib/service-readiness');
  const runtimeHealth = require('../lib/runtime-health');
  const healthzReadiness = require('../lib/healthz-readiness');
  assert.equal(serviceHealth.buildServiceHealth, health.buildServiceHealth);
  assert.equal(serviceReadiness.buildServiceReadiness, health.buildServiceReadiness);
  assert.equal(serviceReadiness.DEFAULTS, health.READINESS_DEFAULTS);
  assert.equal(runtimeHealth.snapshot, health.runtimeSnapshot);
  assert.equal(runtimeHealth.beginOperation, health.beginOperation);
  assert.equal(healthzReadiness.readDepsReadiness, health.readDepsReadiness);
  // one ledger: an operation recorded through the legacy path is visible through health.js
  const enabled = health.runtimeSnapshot({ compact: true }).enabled;
  if (enabled) {
    health._resetRuntimeForTests();
    runtimeHealth.recordOperation('wp11.shared-ledger', 7, { ok: true });
    assert.ok(health.runtimeSnapshot({ topLimit: 5 }).operations.some((op) => op.name === 'wp11.shared-ledger'));
    health._resetRuntimeForTests();
  }
});

// ---------------------------------------------------------------------------
// code.{bootSha,headSha,stale} + schema.{version,targetVersion,ahead}
// ---------------------------------------------------------------------------
test('composeHealthz: schema is null when no schemaState input is given, and passes through verbatim when given', () => {
  assert.equal(health.composeHealthz(HEALTHY_INPUTS).schema, null);
  const body = health.composeHealthz({ ...HEALTHY_INPUTS, schemaState: { version: 62, targetVersion: 63, ahead: true } });
  assert.deepEqual(body.schema, { version: 62, targetVersion: 63, ahead: true });
});

// ahead:null means "unknown" (deliberately distinguished from a
// confirmed false) — collapsing it to false would make an unknown schema state
// look like a known-safe one. Only `=== true` may ever count as ahead.
test('composeHealthz: schema.ahead preserves null (unknown) instead of collapsing it to false', () => {
  const body = health.composeHealthz({ ...HEALTHY_INPUTS, schemaState: { version: 62, targetVersion: 63, ahead: null } });
  assert.deepEqual(body.schema, { version: 62, targetVersion: 63, ahead: null });
});

test('composeHealthz: code.{bootSha,headSha,sha_moved} — same checkout never moved the sha', () => {
  const body = health.composeHealthz(HEALTHY_INPUTS);
  assert.equal(typeof body.code, 'object');
  assert.ok('bootSha' in body.code && 'headSha' in body.code && 'sha_moved' in body.code && 'stale' in body.code);
  // `stale` is a CONTENT comparison now. This test runs inside the real
  // memda checkout under the test runner (require.main is not the daemon), so no
  // build hash was computed → both hashes null → the content rule is false.
  assert.equal(body.code.stale, false);
  assert.equal(body.code.buildHash, null);
  assert.equal(body.code.diskBuildHash, null);
  // bootSha/headSha are read from the SAME .git at the SAME moment in this process,
  // so they agree and the (now detail-only) sha_moved flag is false.
  assert.equal(body.code.bootSha, body.code.headSha);
  assert.equal(body.code.sha_moved, false);
});

test('getCodeVersionStatus: a temp checkout pointed at a different sha reports sha_moved=true', (t) => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  // Not mkdtempSync — a fixed, uniquely-suffixed path keeps this file classified as
  // unit tier (tests/tier lint flags any mkdtemp fs-fixture as an integration signal).
  const dir = path.join(os.tmpdir(), `memda-health-code-version-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(gitDir, 'packed-refs'), '1111111111111111111111111111111111111111 refs/heads/main\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  t.after(() => health._resetCodeVersionCacheForTests());

  // bootSha frozen at the "1111..." commit (as if this process started there);
  // headSha re-read live from the same temp checkout once the 60s cache expires.
  const boot = health.getCodeVersionStatus({ gitDir, now: 0 });
  assert.equal(boot.bootSha, '1111111111111111111111111111111111111111');
  assert.equal(boot.headSha, '1111111111111111111111111111111111111111');
  assert.equal(boot.sha_moved, false);
  assert.equal(boot.stale, false, 'no hashes injected → content rule is false');

  fs.writeFileSync(path.join(gitDir, 'packed-refs'), '2222222222222222222222222222222222222222 refs/heads/main\n');
  // Still within the 60s cache window — must NOT have re-read yet.
  const stillCached = health.getCodeVersionStatus({ gitDir, now: 1000 });
  assert.equal(stillCached.headSha, '1111111111111111111111111111111111111111');
  assert.equal(stillCached.sha_moved, false);

  const moved = health.getCodeVersionStatus({ gitDir, now: 61_000 });
  assert.equal(moved.bootSha, '1111111111111111111111111111111111111111');
  assert.equal(moved.headSha, '2222222222222222222222222222222222222222');
  assert.equal(moved.sha_moved, true);
  assert.equal(moved.stale, false, 'sha_moved is detail only — stale follows the content rule');
});

// The test above only ever exercises the opts.gitDir
// seam's OWN cache — production's no-arg getCodeVersionStatus() reads a
// separate in-memory _headShaCache that only ever moves via the background
// timer calling _refreshHeadShaCache(). This test drives that exact function
// (now DI'd to accept a gitDir, defaulting to the real __dirname when called
// with no argument — the real timer's call) against a temp checkout, and
// asserts the PRODUCTION no-arg getCodeVersionStatus() (not the gitDir seam)
// flips stale=true, proving the code path an actual restart-pending banner
// depends on.
test('getCodeVersionStatus (no-arg, production path): _refreshHeadShaCache flips sha_moved=true once it reads a moved sha', (t) => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const dir = path.join(os.tmpdir(), `memda-health-headsha-refresh-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(gitDir, 'packed-refs'), '3333333333333333333333333333333333333333 refs/heads/main\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(() => health._resetCodeVersionCacheForTests());

  const before = health.getCodeVersionStatus();
  assert.equal(before.bootSha, before.headSha, 'unmodified: this real process\'s own bootSha/headSha still agree');
  assert.equal(before.sha_moved, false);

  // Drive the SAME function/cache the production background timer calls, but
  // pointed at the temp checkout — exactly the DI seam this fix adds. A no-op
  // refreshDiskBuildHash stub keeps this a unit test (no real 420 ms tree walk).
  health._refreshHeadShaCache(gitDir, { refreshDiskBuildHash: () => Promise.resolve() });

  const after = health.getCodeVersionStatus();
  assert.equal(after.bootSha, before.bootSha, 'bootSha is a module-load constant, never re-read');
  assert.equal(after.headSha, '3333333333333333333333333333333333333333');
  assert.equal(after.sha_moved, true);
  assert.equal(after.stale, false, 'sha_moved is detail — this process never loaded a daemon build hash');
});

// ---------------------------------------------------------------------------
// code.stale from the runtime content hash.
// ---------------------------------------------------------------------------

// Build a throwaway checkout whose packed-refs can be rewritten to move the sha.
function makeTempCheckout(sha) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const dir = path.join(os.tmpdir(), `memda-code-hash-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(gitDir, 'packed-refs'), `${sha} refs/heads/main\n`);
  return { dir, gitDir };
}

test('getCodeVersionStatus derives stale from the content hashes; sha_moved is detail', (t) => {
  const fs = require('fs');
  const path = require('path');
  t.after(() => health._resetCodeVersionCacheForTests());

  // (1) equal hashes with MOVED shas → { stale:false, sha_moved:true }
  const moved = makeTempCheckout('1'.repeat(40));
  t.after(() => fs.rmSync(moved.dir, { recursive: true, force: true }));
  health.getCodeVersionStatus({ gitDir: moved.gitDir, now: 0 }); // seed boot sha
  fs.writeFileSync(path.join(moved.gitDir, 'packed-refs'), `${'2'.repeat(40)} refs/heads/main\n`);
  const equalHashes = health.getCodeVersionStatus({ gitDir: moved.gitDir, now: 61_000, buildHash: 'a', diskBuildHash: 'a' });
  assert.equal(equalHashes.sha_moved, true);
  assert.equal(equalHashes.stale, false, 'equal content hashes are not stale even when the sha moved');

  // (2) different hashes with EQUAL shas → { stale:true, sha_moved:false }
  const stable = makeTempCheckout('3'.repeat(40));
  t.after(() => fs.rmSync(stable.dir, { recursive: true, force: true }));
  const diffHashes = health.getCodeVersionStatus({ gitDir: stable.gitDir, now: 0, buildHash: 'a', diskBuildHash: 'b' });
  assert.equal(diffHashes.sha_moved, false);
  assert.equal(diffHashes.stale, true, 'differing content hashes are stale even when the shas agree');

  // (3) an unknown disk hash → stale:false (never claim stale without both sides)
  const nullDisk = health.getCodeVersionStatus({ gitDir: stable.gitDir, now: 0, buildHash: 'a', diskBuildHash: null });
  assert.equal(nullDisk.stale, false);

  // every branch carries the same eight keys, in this order (`memory` was appended — append-only,
  // so the seven pre-existing keys and their order are unchanged)
  assert.deepEqual(Object.keys(equalHashes), ['bootSha', 'headSha', 'sha_moved', 'buildHash', 'diskBuildHash', 'disk_hash_at', 'stale', 'memory']);
  assert.deepEqual(Object.keys(diffHashes), ['bootSha', 'headSha', 'sha_moved', 'buildHash', 'diskBuildHash', 'disk_hash_at', 'stale', 'memory']);
});

test('computeMemdaBuildHash ignores docs/ and tests/, and refreshDiskBuildHash dedups', async (t) => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const buildIdentity = require('../lib/build-identity');
  const root = path.join(os.tmpdir(), `memda-build-hash-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.js'), '1');
  fs.writeFileSync(path.join(root, 'docs', 'x.md'), '1');
  fs.writeFileSync(path.join(root, 'tests', 't.test.js'), '1');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => buildIdentity._resetBuildIdentityForTests());

  const h0 = await buildIdentity.computeMemdaBuildHash(root);
  fs.writeFileSync(path.join(root, 'a.js'), '2');
  const h1 = await buildIdentity.computeMemdaBuildHash(root);
  assert.notEqual(h1, h0, 'editing a runtime .js file changes the hash');

  fs.writeFileSync(path.join(root, 'docs', 'x.md'), '2');
  assert.equal(await buildIdentity.computeMemdaBuildHash(root), h1, 'editing a .md under docs/ does NOT change the hash');
  fs.writeFileSync(path.join(root, 'tests', 't.test.js'), '2');
  assert.equal(await buildIdentity.computeMemdaBuildHash(root), h1, 'editing a file under tests/ does NOT change the hash');

  // dedup: two synchronous calls while one walk is in flight return the SAME promise
  buildIdentity._resetBuildIdentityForTests();
  const p1 = buildIdentity.refreshDiskBuildHash({ root });
  const p2 = buildIdentity.refreshDiskBuildHash({ root });
  assert.equal(p1, p2, 'concurrent refreshes share one in-flight walk');
  await p1;
  assert.equal(buildIdentity.getDiskBuildHash().hash, h1, 'the disk hash lands and is readable');
});

test('_refreshHeadShaCache re-hashes on a sha change and on the cadence, not otherwise', (t) => {
  const fs = require('fs');
  const buildIdentity = require('../lib/build-identity');
  t.after(() => health._resetCodeVersionCacheForTests());
  t.after(() => buildIdentity._resetBuildIdentityForTests());

  const { dir, gitDir } = makeTempCheckout('a'.repeat(40));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refreshMs = buildIdentity.resolveCodeHashRefreshMs();
  assert.ok(refreshMs >= 60_000, 'the refresh cadence floors at 60 s');

  let calls = 0;
  const refresh = () => { calls += 1; return Promise.resolve('x'); };

  // A disk hash that landed "now" — so only a sha change can trigger on the first call.
  const t0 = 1_000_000_000;
  buildIdentity._resetBuildIdentityForTests({ buildHash: 'boot', diskBuildHash: 'boot', diskBuildHashAt: t0 });
  health._resetCodeVersionCacheForTests();

  // 1) sha change: fresh 'aaaa…' !== _lastHashedHeadSha → re-hash
  health._refreshHeadShaCache(gitDir, { now: () => t0, refreshDiskBuildHash: refresh });
  assert.equal(calls, 1, 'a moved sha triggers a re-hash');

  // 2) same sha, well within the cadence → no re-hash
  health._refreshHeadShaCache(gitDir, { now: () => t0 + refreshMs - 1_000, refreshDiskBuildHash: refresh });
  assert.equal(calls, 1, 'an unchanged sha inside the cadence does not re-hash');

  // 3) same sha, cadence elapsed → re-hash
  health._refreshHeadShaCache(gitDir, { now: () => t0 + refreshMs, refreshDiskBuildHash: refresh });
  assert.equal(calls, 2, 'the cadence elapsed triggers a re-hash');
});
