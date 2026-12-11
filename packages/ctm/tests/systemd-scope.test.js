'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isSystemdService, scopeMoveEnabled, moveToOwnScope, pidSurvivesServiceStop } = require('../lib/systemd-scope');
const { hostSurvivalEvidence, primeHostPgid, primeSelfPgid, forgetHostPgid } = require('../lib/restart-survival');

const SVC = { platform: 'linux', env: { INVOCATION_ID: 'abc' } };

function spyExec(result) {
  const calls = [];
  const impl = (cmd, argv, opts, cb) => { calls.push({ cmd, argv, opts }); result(cb); };
  impl.calls = calls;
  return impl;
}

describe('systemd-scope', () => {
  it('passes exactly the documented busctl argv', async () => {
    const exec = spyExec((cb) => cb(null, '', ''));
    const r = await moveToOwnScope(4242, { ...SVC, label: 'pool-4242', execFileImpl: exec });
    assert.equal(r.moved, true);
    assert.equal(r.unit, 'ctm-host-pool-4242-4242.scope');
    assert.equal(exec.calls[0].cmd, 'busctl');
    assert.deepEqual(exec.calls[0].argv, ['--user', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))',
      'ctm-host-pool-4242-4242.scope', 'fail', '3', 'PIDs', 'au', '1', '4242', 'CollectMode', 's', 'inactive-or-failed',
      'Description', 's', 'CTM survivor: pool-4242', '0']);
    assert.equal(exec.calls[0].opts.timeout, 5000);
  });

  it('gating: darwin, no INVOCATION_ID, and CTM_HOST_OWN_SCOPE=0 never call execFile', async () => {
    const exec = spyExec((cb) => cb(null));
    assert.equal((await moveToOwnScope(5, { platform: 'darwin', env: { INVOCATION_ID: 'x' }, execFileImpl: exec })).reason, 'not-systemd');
    assert.equal((await moveToOwnScope(5, { platform: 'linux', env: {}, execFileImpl: exec })).reason, 'not-systemd');
    for (const v of ['0', 'false']) {
      const r = await moveToOwnScope(5, { platform: 'linux', env: { INVOCATION_ID: 'x', CTM_HOST_OWN_SCOPE: v }, execFileImpl: exec });
      assert.deepEqual([r.moved, r.reason], [false, 'disabled']);
    }
    assert.equal(exec.calls.length, 0);
    assert.equal(scopeMoveEnabled({ platform: 'linux', env: { INVOCATION_ID: 'x' } }), true);
    assert.equal(scopeMoveEnabled({ platform: 'linux', env: { INVOCATION_ID: 'x', CTM_HOST_OWN_SCOPE: '0' } }), false);
    assert.equal(isSystemdService({ platform: 'darwin', env: { INVOCATION_ID: 'x' } }), false);
  });

  it('never throws; classifies ENOENT, timeout, non-zero exit, bad pid, sync throw', async () => {
    const enoent = await moveToOwnScope(9, { ...SVC, execFileImpl: spyExec((cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' }))) });
    assert.equal(enoent.reason, 'ENOENT');
    const timeout = await moveToOwnScope(9, { ...SVC, execFileImpl: spyExec((cb) => cb(Object.assign(new Error('t'), { killed: true, signal: 'SIGTERM' }))) });
    assert.equal(timeout.reason, 'timeout');
    const exit1 = await moveToOwnScope(9, { ...SVC, execFileImpl: spyExec((cb) => cb(Object.assign(new Error('e'), { code: 1 }), '', 'Access denied')) });
    assert.equal(exit1.reason, 'exit-1: Access denied');
    assert.equal((await moveToOwnScope(0, SVC)).reason, 'bad-pid');
    const thrown = await moveToOwnScope(9, { ...SVC, execFileImpl: () => { throw new Error('boom'); } });
    assert.equal(thrown.moved, false);
    assert.match(thrown.reason, /boom/);
  });

  // The off-systemd constant `true` is DELETED.
  // Off systemd survival is proven from the host's own process group, and an unprimed cache reads unproven.
  it('pidSurvivesServiceStop delegates to hostSurvivalEvidence (off systemd is no longer a constant true)', () => {
    const read = (self, other) => (p) => { if (p === '/proc/self/cgroup') return self; if (other === null) throw new Error('ENOENT'); return other; };
    assert.equal(pidSurvivesServiceStop(7, { platform: 'darwin', env: {} }), false, 'launchd with an unprimed pgid cache: unproven, held');
    assert.equal(pidSurvivesServiceStop(7, { platform: 'linux', env: {}, readFileSync: read('0::/a.service\n', '0::/a.service\n') }), false, 'a bare-shell dev instance with an unprimed cache: unproven, held');
    assert.equal(pidSurvivesServiceStop(500, { platform: 'darwin', env: {}, pgidCache: new Map([[500, 500]]), selfPgid: () => 100 }), true, 'proven from the primed pgid cache');
    assert.equal(pidSurvivesServiceStop(7, { ...SVC, readFileSync: read('0::/a/ctm.service\n', '0::/a/ctm-host-p-7.scope\n') }), true);
    assert.equal(pidSurvivesServiceStop(7, { ...SVC, readFileSync: read('0::/a/ctm.service\n', '0::/a/ctm.service\n') }), false);
    assert.equal(pidSurvivesServiceStop(7, { ...SVC, readFileSync: read('0::/a/ctm.service\n', null) }), false);
    assert.equal(pidSurvivesServiceStop(0, SVC), false);
  });
});

// The survival-evidence primitive. Every read is injected -- no test touches a real
// /proc entry for another process, and none depends on the host's own pgid or platform.
describe('restart-survival', () => {
  const readCgroups = (self, other) => (p) => {
    if (p === '/proc/self/cgroup') return self;
    if (other === null) throw new Error('ENOENT');
    return other;
  };

  it('systemd: own scope / same cgroup / unreadable / bad pid', () => {
    const own = hostSurvivalEvidence(7, { ...SVC, readFileSync: readCgroups('0::/a/ctm.service\n', '0::/a/ctm-host-p-7.scope\n') });
    assert.deepEqual(own, {
      proven: true, why: 'own_scope', basis: 'cgroup', hostPid: 7,
      observed: { mine: '0::/a/ctm.service', theirs: '0::/a/ctm-host-p-7.scope' },
    });
    const same = hostSurvivalEvidence(7, { ...SVC, readFileSync: readCgroups('0::/a/ctm.service\n', '0::/a/ctm.service\n') });
    assert.deepEqual(same, {
      proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 7,
      observed: { mine: '0::/a/ctm.service', theirs: '0::/a/ctm.service' },
    });
    // The host's /proc entry is gone (a dead pid) and, separately, a reply with no `0::` line at all.
    assert.deepEqual(hostSurvivalEvidence(7, { ...SVC, readFileSync: readCgroups('0::/a/ctm.service\n', null) }),
      { proven: false, why: 'cgroup_unreadable', basis: 'cgroup', hostPid: 7 });
    assert.deepEqual(hostSurvivalEvidence(7, { ...SVC, readFileSync: readCgroups('0::/a/ctm.service\n', 'not-a-cgroup-line\n') }),
      { proven: false, why: 'cgroup_unreadable', basis: 'cgroup', hostPid: 7 });
    // A bad pid never reaches the read at all.
    let reads = 0;
    const countingRead = () => { reads += 1; return '0::/x\n'; };
    assert.deepEqual(hostSurvivalEvidence(0, { ...SVC, readFileSync: countingRead }), { proven: false, why: 'bad_pid', basis: 'cgroup', hostPid: null });
    assert.deepEqual(hostSurvivalEvidence('x', { ...SVC, readFileSync: countingRead }), { proven: false, why: 'bad_pid', basis: 'cgroup', hostPid: null });
    assert.equal(reads, 0);
  });

  it('off systemd: own pgid / same pgid / unknown pgid / bad pid', () => {
    const DARWIN = { platform: 'darwin', env: {} };
    assert.deepEqual(hostSurvivalEvidence(500, { ...DARWIN, pgidCache: new Map([[500, 500]]), selfPgid: () => 100 }),
      { proven: true, why: 'own_pgid', basis: 'pgid', hostPid: 500, observed: { mine: 100, theirs: 500 } });
    assert.deepEqual(hostSurvivalEvidence(500, { ...DARWIN, pgidCache: new Map([[500, 100]]), selfPgid: () => 100 }),
      { proven: false, why: 'same_pgid', basis: 'pgid', hostPid: 500, observed: { mine: 100, theirs: 100 } });
    // Cache miss (not primed yet) and an unprimed CTM pgid both read unproven -- held, never guessed.
    assert.deepEqual(hostSurvivalEvidence(500, { ...DARWIN, pgidCache: new Map(), selfPgid: () => 100 }),
      { proven: false, why: 'pgid_unknown', basis: 'pgid', hostPid: 500 });
    assert.deepEqual(hostSurvivalEvidence(500, { ...DARWIN, pgidCache: new Map([[500, 500]]), selfPgid: () => null }),
      { proven: false, why: 'pgid_unknown', basis: 'pgid', hostPid: 500 });
    assert.deepEqual(hostSurvivalEvidence(0, DARWIN), { proven: false, why: 'bad_pid', basis: 'pgid', hostPid: null });
  });

  it('primeHostPgid: linux parses field 5 after the last ")" (spaces and parens in comm)', async () => {
    const cache = new Map();
    const r = await primeHostPgid(1234, {
      platform: 'linux', pgidCache: cache,
      readFile: async () => '1234 (my (weird) comm) S 1 777 777 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 1 2 3\n',
    });
    assert.equal(r.ok, true);
    assert.equal(r.pgid, 777);
    assert.equal(r.reason, null);
    assert.equal(cache.get(1234), 777);
  });

  it('primeHostPgid: darwin asks the seam for `ps -o pgid= -p <pid>` once and parses its output', async () => {
    const calls = [];
    const cache = new Map();
    const run = async (file, args, options) => { calls.push({ file, args, options }); return { stdout: '  777\n' }; };
    const r = await primeHostPgid(1234, { platform: 'darwin', run, pgidCache: cache });
    assert.deepEqual(calls, [{ file: 'ps', args: ['-o', 'pgid=', '-p', '1234'], options: { encoding: 'utf8', timeout: 2000 } }]);
    assert.deepEqual([r.ok, r.pgid, r.reason], [true, 777, null]);
    assert.equal(cache.get(1234), 777);
    // A non-zero exit is a failed prime, not a thrown error.
    const failed = await primeHostPgid(1234, {
      platform: 'darwin', pgidCache: new Map(),
      run: async () => { throw Object.assign(new Error('ps died'), { code: 1, stderr: 'ps: no such process' }); },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.pgid, null);
    assert.match(failed.reason, /^exec_failed:/);
  });

  it('primeHostPgid never throws: win32, bad pid, sync throw, unreadable /proc, exec-less darwin', async () => {
    assert.deepEqual(await primeHostPgid(9, { platform: 'win32', pgidCache: new Map() }), { ok: false, pgid: null, reason: 'unsupported' });
    assert.deepEqual(await primeHostPgid(0, { platform: 'linux', pgidCache: new Map() }), { ok: false, pgid: null, reason: 'bad_pid' });
    assert.deepEqual(await primeHostPgid('x', { platform: 'linux', pgidCache: new Map() }), { ok: false, pgid: null, reason: 'bad_pid' });
    // A dead pid: /proc/<pid>/stat is gone.
    const gone = await primeHostPgid(4242, { platform: 'linux', pgidCache: new Map(), readFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
    assert.equal(gone.ok, false);
    assert.equal(gone.pgid, null);
    assert.match(gone.reason, /^read_failed:/);
    // A synchronously throwing exec is classified, never propagated.
    const threw = await primeHostPgid(4242, { platform: 'darwin', pgidCache: new Map(), run: () => { throw new Error('boom'); } });
    assert.equal(threw.ok, false);
    assert.match(threw.reason, /^exec_threw:/);
  });

  it('primeSelfPgid stores CTM\'s own pgid in the injected holder', async () => {
    const store = { value: null };
    const r = await primeSelfPgid({
      selfPgidStore: store, platform: 'linux',
      readFile: async () => `${process.pid} (node) S 1 555 555 0 -1 0 0 0 0 0 20 0 1 0 1 2\n`,
    });
    assert.deepEqual([r.ok, r.pgid, store.value], [true, 555, 555]);
    // A failed prime leaves the holder untouched (undefined is still "not primed").
    const untouched = { value: null };
    const bad = await primeSelfPgid({ selfPgidStore: untouched, platform: 'linux', readFile: async () => { throw new Error('ENOENT'); } });
    assert.equal(bad.ok, false);
    assert.equal(untouched.value, null);
  });

  it('forgetHostPgid drops the cached entry', () => {
    const cache = new Map([[42, 4242]]);
    forgetHostPgid(42, { pgidCache: cache });
    assert.equal(cache.has(42), false);
    assert.deepEqual(hostSurvivalEvidence(42, { platform: 'darwin', env: {}, pgidCache: cache, selfPgid: () => 4242 }),
      { proven: false, why: 'pgid_unknown', basis: 'pgid', hostPid: 42 });
  });

  it('prime then forget round-trips through the same cache (a reused pid cannot inherit a stale pgid)', async () => {
    const cache = new Map();
    await primeHostPgid(7, { platform: 'linux', pgidCache: cache, readFile: async () => '7 (x) S 1 9 9 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 2\n' });
    assert.equal(hostSurvivalEvidence(7, { platform: 'darwin', env: {}, pgidCache: cache, selfPgid: () => 9 }).why, 'same_pgid');
    forgetHostPgid(7, { pgidCache: cache });
    assert.equal(hostSurvivalEvidence(7, { platform: 'darwin', env: {}, pgidCache: cache, selfPgid: () => 9 }).why, 'pgid_unknown');
  });
});
