'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const brokerContext = require('../../../tools/test-broker-context');
const waitForTiers = require('../../../tools/wait-for');
const SKIP_NON_DARWIN_REASON = 'the darwin open(2) O_EXLOCK kernel lock (0x20, a flag Node does not export); Linux has no such flag and keeps the legacy mkdir admission path';
const KERNEL_HOLDER_SCRIPT = `
'use strict';
const fs = require('node:fs');
const lockFile = process.argv[2];
const fd = fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NONBLOCK | 0x20, 0o600);
process.stdout.write(JSON.stringify({ pid: process.pid, fd }) + '\\n');
setInterval(() => {}, 1000);
`;
const LINGER_SCRIPT = `
'use strict';
setInterval(() => {}, 1000);
`;
const OLD_STAMP = '2020-01-01T00:00:00.000Z';



// ---------------------------------------------------------------------------
// The broker heartbeat.
//
// A polling owner renews queue.requests[*].attemptingAt at most
// every ATTEMPT_RENEW_MS (half of ATTEMPT_FRESH_MS) instead of on every poll.
// Before this, every poll serialized a DIFFERENT .admission-queue.json, so
// writeQueue()'s `previousJson` no-op guard (tools/test-admission-queue.js) could
// never fire on a loaded host.
//
// These tests drive _registerFairRequest() directly -- the ONE transaction that
// stamps attemptingAt -- with an injected fake clock and the shared
// makeQueueWriteSpy() above, so "a write" is a real tmp+rename of the queue
// path, never a byte comparison.
// ---------------------------------------------------------------------------

test('ten polls inside one renewal window write the admission queue exactly once', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spy = makeTmp.makeQueueWriteSpy(dir);
  let clock = 0;
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock, fs: spy.wrapped,
    owner: { pid: 3100, ppid: 1, worktree: '/renew-owner', phase: 'poll', tenantId: 'renew-owner' },
  });
  const request = broker._resourceRequest({});
  const commitsAfterPoll = [];
  for (let i = 0; i < 10; i += 1) {
    const at = i * 150; // polls at 0,150,...,1350: the whole run spans 1,350 ms
    clock = at;
    assert.equal(broker._registerFairRequest('renew-row', 'poll', request, null, { attempting: true, at }), true, 'every poll is a registered poll');
    commitsAfterPoll.push(spy.commits());
  }
  assert.deepEqual(commitsAfterPoll, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 'the row-creating registration is the only write in the whole run');
  assert.equal(spy.commits(), 1, 'exactly one queue write for ten polls');
  assert.equal(S.readQueue(dir).requests.find((row) => row.id === 'renew-row').attemptingAt, 0, 'the first stamp is retained, not advanced poll by poll');
});

test('renewal happens exactly at the half-TTL boundary, and a rewound clock restamps', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spy = makeTmp.makeQueueWriteSpy(dir);
  let clock = 0;
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock, fs: spy.wrapped,
    owner: { pid: 3200, ppid: 1, worktree: '/boundary-owner', phase: 'poll', tenantId: 'boundary-owner' },
  });
  const request = broker._resourceRequest({});
  const stamp = () => S.readQueue(dir).requests.find((row) => row.id === 'boundary-row').attemptingAt;
  const poll = (at) => { clock = at; broker._registerFairRequest('boundary-row', 'poll', request, null, { attempting: true, at }); return spy.commits(); };
  assert.equal(poll(0), 1, 'registration writes');
  assert.equal(poll(1499), 1, '1 ms short of half the freshness window: still nothing to write');
  assert.equal(stamp(), 0);
  assert.equal(poll(1500), 2, 'exactly half the freshness window renews');
  assert.equal(stamp(), 1500);
  assert.equal(poll(2999), 2, 'the next window is measured from the renewal, not the registration');
  assert.equal(stamp(), 1500);
  assert.equal(poll(3000), 3, '1,500 ms after the 1,500 stamp renews again');
  assert.equal(stamp(), 3000);
 // A clock that moved BACKWARDS (a wake from suspend older than the stamp, or
 // an injected test clock) must follow the poll down: a live poller's stamp is
 // never left in the future, which would read as stale for a whole window.
  assert.equal(poll(100), 4);
  assert.equal(stamp(), 100);
});

test('a waiter that stops polling is judged stale by a peer after ATTEMPT_FRESH_MS, while a fresh one still holds its turn', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 0;
  const waiter = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock,
    owner: { pid: 4200, ppid: 1, worktree: '/stopped-owner', phase: 'wait', tenantId: 'stopped-owner' },
  });
  const request = waiter._resourceRequest({});
  assert.equal(waiter._registerFairRequest('stopped-row', 'wait', request, null, { attempting: true, at: 0 }), true);
 // The owner dies in its wait: the row is stamped 0 and never polled again.
  clock = 0;
  const peer = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock, pollMs: 1, admissionTimeoutMs: 1000,
    owner: { pid: 4201, ppid: 1, worktree: '/peer-owner', phase: 'wait', tenantId: 'peer-owner' },
  });
  peer._sleep = async () => { clock += 100; };
  await assert.rejects(peer.acquire({ phase: 'wait' }), (error) => error.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT',
    'a row stamped inside ATTEMPT_FRESH_MS still holds its turn against an attempting peer');
  clock = 4000; // 4,000 ms since the stopped row's only stamp
  const peer2 = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock, pollMs: 1, admissionTimeoutMs: 1000,
    owner: { pid: 4202, ppid: 1, worktree: '/peer2-owner', phase: 'wait', tenantId: 'peer2-owner' },
  });
  peer2._sleep = async () => { clock += 100; };
  const lease = await peer2.acquire({ phase: 'wait' });
  assert.ok(lease, 'past ATTEMPT_FRESH_MS the stopped row yields to the attempting peer');
  assert.ok(S.readQueue(dir).requests.some((row) => row.id === 'stopped-row'), 'the stale row keeps its ticket, it is only skipped as a head');
  lease.release();
});

test('30 jittered waiters polling for 6 s of fake time are never stale and stay inside the write bound', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spy = makeTmp.makeQueueWriteSpy(dir);
  const WAITERS = 30;
  const TOTAL_MS = 6000;
  const RENEW_MS = 1500; // ATTEMPT_RENEW_MS = ATTEMPT_FRESH_MS / 2
  const FRESH_MS = 3000; // ATTEMPT_FRESH_MS
  let clock = 0;
  const brokers = [];
  const requests = [];
  const ids = [];
  for (let i = 0; i < WAITERS; i += 1) {
    brokers.push(new S.HostSlotBroker({
      dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), now: () => clock, fs: spy.wrapped, pollMs: 250,
      owner: { pid: 5000 + i, ppid: 1, worktree: `/meta-owner-${i}`, phase: 'poll', tenantId: `meta-owner-${i}` },
    }));
    requests.push(brokers[i]._resourceRequest({}));
    ids.push(`meta-${i}`);
  }
 // Deterministic jitter (never Math.random, so the run is reproducible): the
 // real cadence is pollMs * (0.75 + random*0.5) (see acquire()), i.e. 187.5-312.5 ms.
  let seed = 0x5eed;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const events = [];
  for (let i = 0; i < WAITERS; i += 1) {
    let at = Math.round(rnd() * 200); // staggered starts, so the waiters do not line up
    while (at <= TOTAL_MS) { events.push({ i, at }); at += Math.round(250 * (0.75 + rnd() * 0.5)); }
  }
  events.sort((a, b) => a.at - b.at || a.i - b.i);
  let staleVerdicts = 0;
  for (const event of events) {
    clock = event.at;
    assert.equal(brokers[event.i]._registerFairRequest(ids[event.i], 'poll', requests[event.i], null, { attempting: true, at: event.at }), true);
    for (const row of S.readQueue(dir).requests) {
 // Exactly the verdict the broker's stale() closure applies to a foreign
 // REQUESTED row: (now - item.attemptingAt) > ATTEMPT_FRESH_MS.
 // proves the same verdict gates a real grant.
      if (event.at - row.attemptingAt > FRESH_MS) staleVerdicts += 1;
    }
  }
  assert.equal(staleVerdicts, 0, 'no polling row was ever older than ATTEMPT_FRESH_MS');
  assert.ok(events.length >= WAITERS * (TOTAL_MS / 400), `sanity: ${events.length} polls is a realistic jittered schedule`);
  const rows = S.readQueue(dir).requests;
  assert.deepEqual(rows.map((row) => row.id).sort(), [...ids].sort(), 'all 30 waiters are still queued');
 // Registration + at most one renewal per 1,500 ms window; no grants, because
 // this drives the registration transaction only, never _fairAttempt.
  const bound = WAITERS * (TOTAL_MS / RENEW_MS) + WAITERS;
  assert.ok(spy.commits() <= bound, `queue writes ${spy.commits()} must stay within ${bound}`);
  assert.ok(spy.commits() < events.length / 2, `${spy.commits()} writes for ${events.length} polls is the churn reduction under test`);
});

// ---------------------------------------------------------------------------
// The darwin kernel-lock admission protocol, the fixed per-pid staging names, and the
// legacy-holder counter. The bounded-churn meta test lives in
// tests-integration/test-slot-broker-admission-churn.test.js.
// ---------------------------------------------------------------------------

S.once = require('node:events').once;


test('_stagingDir reuses one fixed per-pid name and falls back to mkdtemp only on EEXIST', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), kernelAdmission: false });
  const fixed = path.join(dir, `.claim-${process.pid}`);
  const first = broker._stagingDir(dir, '.claim-');
  assert.equal(first, fixed, 'the first staging container is the fixed per-pid name, not a random one');
  assert.equal(fs.existsSync(first), true);
 // A container already at the fixed name (a predecessor with this pid, or a
 // restore path deliberately retaining one) makes the atomic
 // mkdirSync fail EEXIST -> the documented mkdtemp fallback, never a silent
 // reuse of someone else's directory.
  const second = broker._stagingDir(dir, '.claim-');
  assert.notEqual(second, first, 'EEXIST at the fixed name falls back to a fresh mkdtemp name');
  assert.equal(path.dirname(second), dir);
  assert.ok(path.basename(second).startsWith(`.claim-${process.pid}-`), `fallback name ${path.basename(second)} keeps the expected prefix`);
  assert.equal(fs.existsSync(second), true);
  assert.equal(fs.existsSync(first), true, 'the fallback never consumes or removes the existing container');
  assert.deepEqual(fs.readdirSync(first), [], 'the pre-existing container is left exactly as it was');
 // The tombstone prefix reuses the same scheme.
  assert.equal(broker._stagingDir(dir, '.dead-'), path.join(dir, `.dead-${process.pid}`));
 // The literal brief case: the fixed name is pre-created BEFORE the call.
  const preDir = path.join(dir, 'pre');
  fs.mkdirSync(preDir, { recursive: true });
  fs.mkdirSync(path.join(preDir, `.claim-${process.pid}`));
  const preExisting = broker._stagingDir(preDir, '.claim-');
  assert.notEqual(preExisting, path.join(preDir, `.claim-${process.pid}`), 'a pre-existing .claim-<pid> is never reused');
  assert.ok(path.basename(preExisting).startsWith(`.claim-${process.pid}-`), `pre-existing fallback ${path.basename(preExisting)} keeps the expected prefix`);
 // Any errno other than EEXIST is a real failure and propagates -- it is never
 // silently degraded into a random name.
  const denied = Object.create(fs);
  denied.mkdirSync = () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; };
  denied.mkdtempSync = () => { throw new Error('mkdtempSync must not be reached for a non-EEXIST failure'); };
  const strict = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), fs: denied, kernelAdmission: false });
  assert.throws(() => strict._stagingDir(dir, '.claim-'), (error) => error.code === 'EACCES');
});

test('kernelAdmission:false keeps the legacy mkdir path and never creates .admission.lock', async (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), kernelAdmission: false,
    owner: { pid: process.pid, ppid: 1, worktree: dir, phase: 'legacy' },
  });
  assert.equal(broker.kernelAdmission, false);
  const request = { cpuSlots: 1, memoryBytes: 1 };
  let entered = 0;
  const result = broker._withAdmissionLock('legacy', request, () => { entered += 1; return 'ok'; });
  assert.equal(result, 'ok', 'the legacy dir claim still admits one holder at a time');
  assert.equal(entered, 1);
  assert.equal(fs.existsSync(path.join(dir, '.admission.lock')), false, 'the kernel lock file is never created on the legacy path');
  assert.equal(fs.existsSync(path.join(dir, '.admission')), false, 'the dir claim is released inside the same call');
 // The dir claim itself is unchanged: it is created, stamped with protocol 1,
 // and removed -- observed from inside fn().
  const record = broker._withAdmissionLock('legacy', request, () => makeTmp.readOwner(path.join(dir, '.admission', 'owner.json')));
  assert.equal(record.admissionProtocol, 1, 'a legacy-path broker stamps its .admission record as protocol 1');
  assert.equal(record.pid, process.pid);
 // End to end: acquire()/release() on the legacy path behaves exactly as today.
  const lease = await broker.acquire({ phase: 'legacy' });
  assert.equal(broker.held(), 1);
  lease.release();
  assert.equal(broker.held(), 0);
  assert.equal(fs.readdirSync(dir).includes('.admission.lock'), false, 'no lock file appears anywhere in the broker dir');
});

test('a LIVE unstamped .admission holder is counted, a peer or a missing stamp is not', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, '.admission');
  fs.mkdirSync(lockPath, { recursive: true });
  const since = new Date().toISOString();
 // This fixture's legacy INTENT is the missing admissionProtocol stamp (an older tree),
 // not a missing PID scope -- it is an owner in THIS observer's own domain, so it names it.
  const legacy = makeTmp.scoped({ pid: 4242, ppid: 1, worktree: '/old-tree', phase: 'poll', since });
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(legacy));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), kernelAdmission: false });
  assert.equal(broker.legacyAdmissionSightings, 0);
  broker._observeLegacyAdmissionHolder(lockPath);
  assert.equal(broker.legacyAdmissionSightings, 1, 'a live holder with no admissionProtocol stamp is a legacy sighting');
  broker._observeLegacyAdmissionHolder(lockPath);
  assert.equal(broker.legacyAdmissionSightings, 2, 'the counter is a running total over this instance\'s observations');
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ ...legacy, admissionProtocol: 2 }));
  broker._observeLegacyAdmissionHolder(lockPath);
  assert.equal(broker.legacyAdmissionSightings, 2, 'a peer from THIS protocol is never counted');
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ ...legacy, admissionProtocol: 1 }));
  broker._observeLegacyAdmissionHolder(lockPath);
  assert.equal(broker.legacyAdmissionSightings, 2, 'a legacy broker that HAS the stamp is not counted');
  fs.writeFileSync(path.join(lockPath, 'owner.json'), 'not json');
  broker._observeLegacyAdmissionHolder(lockPath);
  fs.rmSync(path.join(lockPath, 'owner.json'));
  broker._observeLegacyAdmissionHolder(lockPath);
  assert.equal(broker.legacyAdmissionSightings, 2, 'an unreadable or missing stamp is not a legacy holder');
  const dead = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.killWithDead(new Set([4242])), kernelAdmission: false });
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(legacy));
  dead._observeLegacyAdmissionHolder(lockPath);
  assert.equal(dead.legacyAdmissionSightings, 0, 'a DEAD legacy holder is not a live exclusion risk');
 // status: a caller with a live instance passes its lifetime count through;
 // a fresh CLI process (no count) gets the one-shot on-disk observation, which
 // reads pid liveness through the real process.kill -- so this half of the test
 // uses THIS process's own pid, and never depends on a synthetic pid's fate.
  const liveLegacy = { ...legacy, pid: process.pid };
  assert.equal(S.HostSlotBroker.status(dir, { capacity: 1, legacyAdmissionSightings: broker.legacyAdmissionSightings }).legacyAdmissionSightings, 2);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(liveLegacy));
  assert.equal(S.HostSlotBroker.status(dir, { capacity: 1 }).legacyAdmissionSightings, 1, 'the on-disk observation reports the live legacy holder');
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ ...liveLegacy, admissionProtocol: 2 }));
  assert.equal(S.HostSlotBroker.status(dir, { capacity: 1 }).legacyAdmissionSightings, 0, 'a stamped record is not a legacy holder');
  fs.rmSync(path.join(lockPath, 'owner.json'));
  assert.equal(S.HostSlotBroker.status(dir, { capacity: 1 }).legacyAdmissionSightings, 0);
});

test('(darwin): the kernel path observes a live legacy holder and stamps its own record 2', { skip: process.platform === 'darwin' ? false : SKIP_NON_DARWIN_REASON }, (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, '.admission');
  fs.mkdirSync(lockPath, { recursive: true });
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 987654, ppid: 1, worktree: '/old-tree', phase: 'poll', since: new Date().toISOString() })));
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: process.pid, ppid: 1, worktree: dir, phase: 'observe' },
  });
  const request = { cpuSlots: 1, memoryBytes: 1 };
 // The dir claim is retained INSIDE the kernel lock, so a tree that knows
 // only the mkdir admission is still excluded.
  assert.equal(broker._withAdmissionLock('observe', request, () => 'inside'), null, 'a live legacy holder still excludes us through the dir claim');
  assert.equal(broker.legacyAdmissionSightings, 1, 'the holder was observed before the claim attempt');
  assert.equal(fs.existsSync(path.join(dir, '.admission.lock')), true, 'the kernel lock file is the darwin protocol');
 // With the legacy holder gone, the next transaction claims the dir and stamps
 // its own protocol; the counter does not move.
  fs.rmSync(lockPath, { recursive: true, force: true });
  const record = broker._withAdmissionLock('observe', request, () => makeTmp.readOwner(path.join(lockPath, 'owner.json')));
  assert.equal(record.admissionProtocol, 2, 'a kernel-protocol broker stamps its .admission record as 2');
  assert.equal(record.pid, process.pid);
  assert.equal(broker.legacyAdmissionSightings, 1, 'a peer from this protocol is never counted');
  assert.equal(S.HostSlotBroker.status(dir, { capacity: 1, legacyAdmissionSightings: broker.legacyAdmissionSightings }).legacyAdmissionSightings, 1);
});

// The holder actor for the kernel-lock case: it takes the SAME kernel lock the broker takes
// (open(2) O_EXLOCK, 0x20) and then does nothing at all until it is killed, so
// the test can prove both directions -- busy while held, free the instant the
// holder dies, with no path the broker could have "cleaned up" instead.


// The child never inherits the parent's descriptor (node marks every fd it
// creates CLOEXEC), so it must NOT keep the flock alive after we close ours.


test('the kernel lock is busy while a child holds it, and SIGKILL frees it', { skip: process.platform === 'darwin' ? false : SKIP_NON_DARWIN_REASON }, async (t) => {
  const dir = makeTmp.makeTmpDir();
  const actorDir = makeTmp.makeTmpDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(actorDir, { recursive: true, force: true });
  });
  const actorPath = path.join(actorDir, 'kernel-holder.js');
  fs.writeFileSync(actorPath, KERNEL_HOLDER_SCRIPT);
  const lockFile = path.join(dir, '.admission.lock');
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: process.pid, ppid: 1, worktree: dir, phase: 'probe' },
  });
  const request = { cpuSlots: 1, memoryBytes: 1 };

  const child = makeTmp.wp1Spawn(actorPath, [lockFile]);
  makeTmp.wp1KillOnTeardown(t, child);
  const holder = await makeTmp.wp1ReadJsonLine(child);
  t.diagnostic(`holder pid ${holder.pid} holds ${lockFile}`);

 // BUSY: a contended kernel lock is a lock miss, fn() never runs, and -- the
 // whole point of the kernel lock -- the losing attempt touches no path at all, so the
 // waiters of a contended broker produce no filesystem churn.
  let entered = 0;
  assert.equal(broker._withAdmissionLock('probe', request, () => { entered += 1; return 'inside'; }), null, 'a held kernel lock makes this attempt a lock miss');
  assert.equal(entered, 0, 'fn() must never run under a kernel lock we do not hold');
  assert.equal(fs.existsSync(path.join(dir, '.admission')), false, 'a losing kernel-lock attempt mints no .admission dir');
  assert.equal(fs.existsSync(lockFile), true, 'the holder created the lock file');

 // RELEASED BY DEATH: SIGKILL drops the flock at process teardown. The
 // child's descriptors are closed at exit, before the parent's waitpid sees
 // the exit, so `wp1WaitChildExit` IS the causal barrier -- no polling loop,
 // no time budget.
  assert.equal(child.kill('SIGKILL'), true);
  await makeTmp.wp1WaitChildExit(child);
  const acquired = broker._withAdmissionLock('probe', request, () => 'inside');
  t.diagnostic('the kernel lock was free once the child exited (the barrier is the child\'s exit)');
  assert.equal(acquired, 'inside');
  assert.equal(fs.existsSync(path.join(dir, '.admission')), false, 'the dir claim is released inside the same call');

 // RELEASED BY CLOSE: the descriptor is closed in _withAdmissionLock's finally,
 // so the very next attempt is immediate -- the lock is not tied to the
 // process's lifetime. A never-released O_EXLOCK would make every try in
 // _acquireAdmissionKernelLock miss and return null, so 'again' proves release.
  assert.equal(broker._withAdmissionLock('probe', request, () => 'again'), 'again');
});

test('a child spawned while the kernel lock is held does not retain it', { skip: process.platform === 'darwin' ? false : SKIP_NON_DARWIN_REASON }, async (t) => {
  const dir = makeTmp.makeTmpDir();
  const actorDir = makeTmp.makeTmpDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(actorDir, { recursive: true, force: true });
  });
  fs.mkdirSync(dir, { recursive: true });
  const actorPath = path.join(actorDir, 'linger.js');
  fs.writeFileSync(actorPath, LINGER_SCRIPT);
  const lockFile = path.join(dir, '.admission.lock');
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: process.pid, ppid: 1, worktree: dir, phase: 'probe' },
  });
  const fd = broker._tryAdmissionKernelLock(lockFile);
  assert.notEqual(fd, null, 'this process holds the kernel lock');
  const child = makeTmp.wp1Spawn(actorPath, [], ['ignore', 'ignore', 'ignore']);
  makeTmp.wp1KillOnTeardown(t, child);
 // Descriptor inheritance is decided when the spawn completes, so the
 // 'spawn' event IS the barrier -- no settle sleep.
  await S.once(child, 'spawn');
  assert.equal(child.exitCode, null, 'the child is alive while we probe');
 // If the child had inherited the descriptor, this close would NOT release the
 // flock and the probe below would miss -- which is exactly the case this test rules out.
  broker.fs.closeSync(fd);
  const result = broker._withAdmissionLock('probe', { cpuSlots: 1, memoryBytes: 1 }, () => 'inside');
  t.diagnostic(`the lock was re-acquired while the spawned child (pid ${child.pid}) is still alive`);
  assert.equal(child.exitCode, null, 'the child is STILL alive when the lock was re-acquired');
  assert.equal(result, 'inside', 'closing our fd released the kernel lock even with a live child spawned while we held it');
});

// ─── The dead-owner reap contract ─────
//
// Every case below injects kill/startOf/now (and the real fs over a tmp dir):
// no test in this suite spawns a process, and none touches the real shared
// broker dir. `startOf` is a pid -> start-time map, so a recorded child's
// `birth` can be made to MATCH (a genuine live descendant -> LIVE) or to DIFFER
// (a reused pid -> residue).
S.FIXTURE_NOW = Date.parse('2023-01-01T00:00:00.000Z');

S.FRESH_STAMP = new Date(S.FIXTURE_NOW).toISOString();

test('a dead owner whose running child pid is now a later-started process is reapable and removed', (t) => {
  const fixture = makeTmp.reapFixture(t, { children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101])), startOf: makeTmp.startMapOf({ 7711: 'daemon-start' }) });
  assert.deepEqual(broker._reapability(fixture.slotDir), { state: 'REAPABLE', reason: 'owner-dead', data: fixture.record });
  assert.equal(broker._reapIfDead(fixture.slotDir), true, 'the reused daemon pid must not read as a live descendant');
  assert.equal(fs.existsSync(fixture.slotDir), false);
});

test('a dead owner whose child still matches its recorded birth is LIVE and never reaped', (t) => {
 // INSIDE the lease deadline this invariant is unchanged, so the fixture
 // carries a FRESH stamp. Past `maxLeaseAgeMs` the same shape is `orphan-past-deadline`
 // and IS reapable -- the live-descendant case below covers that half.
  const fixture = makeTmp.reapFixture(t, { since: S.FRESH_STAMP, children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101])), startOf: makeTmp.startMapOf({ 7711: 'child-birth' }) });
  assert.deepEqual(broker._reapability(fixture.slotDir), { state: 'LIVE', reason: 'live-descendant', data: fixture.record });
  assert.equal(broker._reapIfDead(fixture.slotDir), false, 'a real live test process is never reaped');
  assert.equal(fs.existsSync(fixture.slotDir), true);
});

test('a dead owner whose child row has no pid is reapable (slot 6)', (t) => {
  const fixture = makeTmp.reapFixture(t, { children: [{ state: 'running', pid: null }] });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101])), startOf: makeTmp.startMapOf({}) });
  assert.equal(broker._reapability(fixture.slotDir).state, 'REAPABLE');
  assert.equal(broker._reapIfDead(fixture.slotDir), true);
  assert.equal(fs.existsSync(fixture.slotDir), false);
});

test('a dangling delegate link resolves by its own owner identity (dead -> reapable, live+matching -> LIVE)', (t) => {
 // A FRESH stamp keeps this a within-deadline case.
  const fixture = makeTmp.reapFixture(t, { since: S.FRESH_STAMP, children: [], links: [{ generation: 'gen-link', ownerPid: 9001, ownerStart: 'link-start' }] });
  const deadLink = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101, 9001])), startOf: makeTmp.startMapOf({}) });
  assert.deepEqual(deadLink._reapability(fixture.slotDir), { state: 'REAPABLE', reason: 'owner-dead', data: fixture.record });

  const liveLink = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101])), startOf: makeTmp.startMapOf({ 9001: 'link-start' }) });
  assert.deepEqual(liveLink._reapability(fixture.slotDir), { state: 'LIVE', reason: 'live-descendant', data: fixture.record });
  assert.equal(liveLink._reapIfDead(fixture.slotDir), false, 'a live link owner keeps its slot');
  assert.equal(fs.existsSync(fixture.slotDir), true);
});

test('an alive owner is never reaped, whatever the descendants say', (t) => {
 // (a) alive + fresh stamp: the owner-alive gate short-circuits before the walk.
  const fresh = makeTmp.reapFixture(t, { since: S.FRESH_STAMP, children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const freshBroker = makeTmp.reapBroker(fresh.dir, { kill: makeTmp.alwaysAliveKill(), startOf: makeTmp.startMapOf({ 7711: 'daemon-start' }) });
  assert.deepEqual(freshBroker._reapability(fresh.slotDir), { state: 'LIVE', reason: 'owner-alive', data: fresh.record });
  assert.equal(freshBroker._reapIfDead(fresh.slotDir), false);
 // (b) alive + stale stamp, but the pid still IS the recorded owner: unproven, so refuse.
  const stale = makeTmp.reapFixture(t, { since: OLD_STAMP, children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const staleBroker = makeTmp.reapBroker(stale.dir, { kill: makeTmp.alwaysAliveKill(), startOf: makeTmp.startMapOf({ 7101: 'owner-start', 7711: 'daemon-start' }) });
  assert.deepEqual(staleBroker._reapability(stale.slotDir), { state: 'LIVE', reason: 'owner-alive-unproven', data: stale.record });
  assert.equal(staleBroker._reapIfDead(stale.slotDir), false, 'age alone cannot steal a live registered reservation');
  assert.equal(fs.existsSync(stale.slotDir), true);
});

test('a live pid whose start is NOT the recorded owner is treated as dead', (t) => {
  const fixture = makeTmp.reapFixture(t, { since: OLD_STAMP, children: [] });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.alwaysAliveKill(), startOf: makeTmp.startMapOf({ 7101: 'reused-start' }) });
  assert.deepEqual(broker._reapability(fixture.slotDir), { state: 'REAPABLE', reason: 'owner-dead', data: fixture.record });
  assert.equal(broker._reapIfDead(fixture.slotDir), true, 'the owner pid was reused by a daemon; the recorded owner is gone');
  assert.equal(fs.existsSync(fixture.slotDir), false);
});

test('an unreadable stamp, a malformed registry and a legacy holder behave exactly as before', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // (a) UNREADABLE stamp -> refuse, logged once.
  const torn = path.join(dir, '0');
  fs.mkdirSync(torn);
  fs.writeFileSync(path.join(torn, 'owner.json'), '{not json');
 // (b) malformed registry evidence -> UNKNOWN -> refuse.
  const malformedRegistry = path.join(dir, 'malformed.json');
  fs.writeFileSync(malformedRegistry, JSON.stringify({ generation: 'gen-bad', ownerPid: 7301, children: [{ state: 'future', pid: 5 }] }));
 // This fixture's legacy INTENT is the malformed processRegistry, not a missing PID
 // scope -- it is an owner in THIS host's own domain, so the expected record names it too
 // (writeStampedSlot preserves the explicit scope, so on-disk bytes and `expected` match).
  const malformedHolder = makeTmp.scoped({ pid: 7301, ppid: 1, worktree: '/x', phase: 'p', since: OLD_STAMP, processRegistry: { path: malformedRegistry, generation: 'gen-bad', ownerPid: 7301, ownerStart: 'owner-start' } });
  makeTmp.writeStampedSlot(dir, 1, malformedHolder);
 // (c) legacy holders (no processRegistry at all): dead+old and live+fresh.
  makeTmp.writeStampedSlot(dir, 2, { pid: 7401, ppid: 1, worktree: '/x', phase: 'p', since: OLD_STAMP });
  makeTmp.writeStampedSlot(dir, 3, { pid: 7501, ppid: 1, worktree: '/x', phase: 'p', since: S.FRESH_STAMP });
  const broker = makeTmp.reapBroker(dir, { kill: makeTmp.killWithDead(new Set([7301, 7401])), startOf: makeTmp.startMapOf({}) });
  assert.deepEqual(broker._reapability(path.join(dir, '0')), { state: 'UNREADABLE', reason: 'stamp-unreadable' });
  assert.equal(broker._reapIfDead(path.join(dir, '0')), false);
  assert.deepEqual(broker._reapability(path.join(dir, '1')), { state: 'UNKNOWN', reason: 'descendant-unknown', data: malformedHolder });
  assert.equal(broker._reapIfDead(path.join(dir, '1')), false, 'malformed registry evidence never authorizes reclamation');
  assert.equal(broker._reapability(path.join(dir, '2')).state, 'REAPABLE', 'a legacy dead holder is reapable exactly as before');
  assert.equal(broker._reapability(path.join(dir, '3')).state, 'LIVE', 'a legacy live holder is retained exactly as before');
  for (const slot of ['0', '1']) assert.equal(fs.existsSync(path.join(dir, slot)), true);
});

test('_reapability alone never removes -- _verifiedRemove is the only removal path', (t) => {
  const fixture = makeTmp.reapFixture(t, { children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.killWithDead(new Set([7101])), startOf: makeTmp.startMapOf({ 7711: 'daemon-start' }) });
  assert.equal(broker._reapability(fixture.slotDir).state, 'REAPABLE');
  assert.equal(fs.existsSync(fixture.slotDir), true, 'classifying is not removing');
  assert.equal(fs.existsSync(path.join(fixture.slotDir, 'owner.json')), true);
});

test('invariance: the SAME incident fixture with the owner alive is never reaped', (t) => {
  const children = [{ state: 'running', pid: 7711, birth: 'child-birth' }, { state: 'running', pid: null }];
  const fixture = makeTmp.reapFixture(t, { since: S.FRESH_STAMP, children });
  const broker = makeTmp.reapBroker(fixture.dir, { kill: makeTmp.alwaysAliveKill(), startOf: makeTmp.startMapOf({ 7711: 'daemon-start' }) });
  assert.deepEqual(broker._reapability(fixture.slotDir), { state: 'LIVE', reason: 'owner-alive', data: fixture.record });
  assert.equal(broker._reapIfDead(fixture.slotDir), false);
  assert.equal(fs.existsSync(path.join(fixture.slotDir, 'owner.json')), true);
});

test('meta-test: 3 pid-reused daemons + 1 no-pid row + 1 dangling link is REAPABLE; matching births are not', (t) => {
  const children = [
    { state: 'running', pid: 7711, birth: 'birth-1' },
    { state: 'running', pid: 7712, birth: 'birth-2' },
    { state: 'running', pid: 7713, birth: 'birth-3' },
    { state: 'running', pid: null },
  ];
  const links = [{ generation: 'gen-link', ownerPid: 9001, ownerStart: 'link-start' }];
 // FRESH stamp -- "matching births protect the slot" is the
 // within-deadline half of the rule; past the deadline it is orphan-past-deadline.
  const fixture = makeTmp.reapFixture(t, { since: S.FRESH_STAMP, children, links });
  const kill = makeTmp.killWithDead(new Set([7101, 9001]));
  const reused = makeTmp.startMapOf({ 7711: 'daemon-1', 7712: 'daemon-2', 7713: 'daemon-3' });
  const incident = makeTmp.reapBroker(fixture.dir, { kill, startOf: reused });
  assert.deepEqual(incident._reapability(fixture.slotDir), { state: 'REAPABLE', reason: 'owner-dead', data: fixture.record });

 // Flip every daemon row to its matching birth: a genuine live descendant now
 // protects the slot even though the owner is gone.
  const matching = makeTmp.reapBroker(fixture.dir, { kill, startOf: makeTmp.startMapOf({ 7711: 'birth-1', 7712: 'birth-2', 7713: 'birth-3' }) });
  assert.deepEqual(matching._reapability(fixture.slotDir), { state: 'LIVE', reason: 'live-descendant', data: fixture.record });
  assert.equal(matching._reapIfDead(fixture.slotDir), false);
  assert.equal(fs.existsSync(path.join(fixture.slotDir, 'owner.json')), true);
});

test('reapable classifies a dead holder REAPABLE, a live holder LIVE, an unreadable stamp UNREADABLE', (t) => {
  const { dir, limits } = makeTmp.operatorFixture(t);
  const records = S.HostSlotBroker.reapable(dir, limits);
  assert.deepEqual(records, [
    { slot: 0, pid: 7101, since: OLD_STAMP, reapability: 'REAPABLE', reason: 'owner-dead' },
    { slot: 1, pid: 7201, since: S.FRESH_STAMP, reapability: 'LIVE', reason: 'owner-alive' },
    { slot: 2, pid: null, since: null, reapability: 'UNREADABLE', reason: 'stamp-unreadable' },
  ]);
  assert.equal(records.some((record) => record.reapability === 'REAPABLE' && record.slot !== 0), false, 'nothing but the dead holder may be REAPABLE');
 // The token + .admission are not numbered slots, so neither view reports them.
  assert.deepEqual(records.map((record) => record.slot), [0, 1, 2]);
});

test('reap removes exactly the REAPABLE dirs, leaves every other dir byte-identical, and is idempotent', async (t) => {
  const { dir, limits } = makeTmp.operatorFixture(t);
  const before = makeTmp.snapshotTree(dir);
 // Reap is async -- an orphan-past-deadline holder is torn down with
 // SIGTERM, a cancelGraceMs wait, then SIGKILL before its dir is removed. Every
 // holder in THIS fixture is the synchronous kind, so only the return type changed.
  const result = await S.HostSlotBroker.reap(dir, limits);
  assert.deepEqual(result, {
    reaped: [{ slot: 0, pid: 7101 }],
    skipped: [
      { slot: 1, reapability: 'LIVE', reason: 'owner-alive' },
      { slot: 2, reapability: 'UNREADABLE', reason: 'stamp-unreadable' },
    ],
  });
  assert.equal(fs.existsSync(path.join(dir, '0')), false);
  const after = makeTmp.snapshotTree(dir);
  const expected = { ...before };
  for (const key of Object.keys(expected)) if (key.startsWith('0/')) delete expected[key];
  assert.deepEqual(after, expected, 'every surviving path must be byte-identical');
  assert.equal(fs.existsSync(path.join(dir, 'tokens', 'browser', 'owner.json')), true, 'reap never touches tokens/');
  assert.equal(fs.existsSync(path.join(dir, '.admission', 'owner.json')), true, 'reap never touches the .admission lock');
  assert.deepEqual(await S.HostSlotBroker.reap(dir, limits), { reaped: [], skipped: result.skipped }, 'a second reap is a no-op');
});

test('the wait line names its dead holders and the reap hint, and stays quiet when all holders are live', async (t) => {
  const capture = async (holderPid, kill) => {
    const dir = makeTmp.makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const registryPath = path.join(dir, 'registry.json');
    const descriptor = { path: registryPath, generation: 'gen-holder', ownerPid: holderPid, ownerStart: 'holder-start' };
    fs.writeFileSync(registryPath, JSON.stringify({ ...descriptor, children: [{ state: 'running', pid: 8801, birth: 'child-birth' }] }));
    makeTmp.writeStampedSlot(dir, 0, { pid: holderPid, ppid: 1, worktree: '/holder', phase: 'p', since: S.FRESH_STAMP, processRegistry: descriptor });
    let now = S.FIXTURE_NOW;
    const broker = new S.HostSlotBroker({
      dir, capacity: 1, memoryBudgetBytes: 1024, defaultMemoryBytes: 10, now: () => now, kill, pollMs: 1,
      admissionTimeoutMs: 1_000_000, startOf: makeTmp.startMapOf({ 8801: 'child-birth' }), owner: { pid: 4242, ppid: 1, worktree: '/waiter' },
    });
    const controller = new AbortController();
    broker._sleep = async () => { now += 1000; if (now - S.FIXTURE_NOW >= 12_000) controller.abort(); };
    const written = [];
    const realWrite = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    try {
      await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
    } finally {
      process.stderr.write = realWrite;
    }
    return written.find((line) => line.includes('waiting for a host slot'));
  };

  const deadLine = await capture(7101, makeTmp.killWithDead(new Set([7101])));
  assert.ok(deadLine, 'the wait line must have been written');
  assert.match(deadLine, /holders: pid=7101\(dead\);/);
  assert.match(deadLine, /dead holders: 1 — run: node tools\/test-slot-broker\.js reap\)/);

  const liveLine = await capture(7201, makeTmp.alwaysAliveKill());
  assert.ok(liveLine, 'the wait line must have been written');
  assert.match(liveLine, /holders: pid=7201;/);
  assert.doesNotMatch(liveLine, /dead holders/, 'a fully live holder set appends no dead-holder hint');
});

// ─── The orphan-past-deadline lease the broker reaps BY ITSELF ────────
//
// The leak: an owner launcher died, its detached `node --test`
// children stayed alive, and `reapability()` said LIVE/live-descendant forever, so such
// leases could hold slots indefinitely and starve every lane. A holder whose
// owner is PROVEN dead and whose stamp is past `maxLeaseAgeMs` is now
// `orphan-past-deadline`; the synchronous admission sweep still refuses it (it
// cannot wait a grace), and the ASYNC paths -- the CLI `reap` and the admission
// wait loop's own trigger -- terminate its recorded groups before removing the
// dir. Every seam is injected; nothing here spawns a process or waits on wall
// time (the wait loop's clock is advanced by its own stubbed `_sleep`).

// One tmp broker dir holding a single STALE, dead-owner, identity-matched
// detached child at slot 0 -- the leak's exact shape. `kill` records every real
// signal and models the group obeying SIGTERM/SIGKILL unless `survivesSigkill`.
function orphanHolder(t, { since = OLD_STAMP, ownerAlive = false, survivesSigkill = false } = {}) {
  const fixture = makeTmp.reapFixture(t, {
    since,
    children: [{ state: 'running', pid: 7711, pgid: 7711, detached: true, birth: 'child-birth' }],
  });
  const signals = [];
  const alive = new Set([7711]);
  if (ownerAlive) alive.add(7101);
  const kill = (pid, signal) => {
    const abs = Math.abs(pid);
    if (signal === 0 || signal === undefined) { if (alive.has(abs)) return true; throw makeTmp.esrch(); }
    signals.push(`${signal}:${pid}`);
    if (signal === 'SIGKILL' && !survivesSigkill) alive.delete(abs);
    return true;
  };
  return { ...fixture, signals, kill, startOf: makeTmp.startMapOf({ 7711: 'child-birth' }) };
}

test('a dead owner past the lease deadline with a live identity-matched child is REAPABLE/orphan-past-deadline; a younger stamp keeps LIVE/live-descendant', (t) => {
  const stale = orphanHolder(t);
  const staleBroker = makeTmp.reapBroker(stale.dir, { kill: stale.kill, startOf: stale.startOf });
  assert.deepEqual(staleBroker._reapability(stale.slotDir), { state: 'REAPABLE', reason: 'orphan-past-deadline', data: stale.record });
  assert.equal(staleBroker._reapIfDead(stale.slotDir), false, 'the synchronous sweep cannot wait the grace, so it never removes an orphan');
  assert.equal(fs.existsSync(path.join(stale.slotDir, 'owner.json')), true, 'the holder keeps its bytes for the async path');

  const young = orphanHolder(t, { since: S.FRESH_STAMP });
  const youngBroker = makeTmp.reapBroker(young.dir, { kill: young.kill, startOf: young.startOf });
  assert.deepEqual(youngBroker._reapability(young.slotDir), { state: 'LIVE', reason: 'live-descendant', data: young.record });
  assert.equal(youngBroker._reapIfDead(young.slotDir), false);
});

test('a child alive under a REUSED pid (start time != birth) is never a target and never signalled', async (t) => {
  const fixture = makeTmp.reapFixture(t, { since: OLD_STAMP, children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] });
  const signals = [];
  const kill = (pid, signal) => {
    const abs = Math.abs(pid);
    if (signal === 0 || signal === undefined) { if (abs === 7711) return true; throw makeTmp.esrch(); }
    signals.push(`${signal}:${pid}`);
    return true;
  };
  const broker = makeTmp.reapBroker(fixture.dir, { kill, startOf: makeTmp.startMapOf({ 7711: 'daemon-start' }) });
  assert.deepEqual(broker._reapability(fixture.slotDir), { state: 'REAPABLE', reason: 'owner-dead', data: fixture.record });
  assert.equal(await broker._reapOrphanPastDeadline(fixture.slotDir), false, 'not an orphan: the reused pid is not a target');
  assert.deepEqual(signals, [], 'a reused pid is never signalled');
  assert.equal(fs.existsSync(path.join(fixture.slotDir, 'owner.json')), true, 'the sync path leaves the bytes to _reapIfDead, which this test did not call');
});

test('reap signals the RECORDED PGID, re-probes, and removes the dir only once the group is gone; a live owner is never touched', async (t) => {
 // (i) the group obeys SIGTERM/SIGKILL -> exactly one of each, dir gone
  const obedient = orphanHolder(t);
  const obedientBroker = makeTmp.reapBroker(obedient.dir, { kill: obedient.kill, startOf: obedient.startOf });
  obedientBroker._sleep = async () => {};
  assert.equal(await obedientBroker._reapOrphanPastDeadline(obedient.slotDir), true);
  assert.deepEqual(obedient.signals, ['SIGTERM:-7711', 'SIGKILL:-7711'], 'the recorded PGID, negated -- never the bare pid');
  assert.equal(fs.existsSync(obedient.slotDir), false);

 // (ii) a group that survives SIGKILL -> the dir is retained for a later attempt
  const stubborn = orphanHolder(t, { survivesSigkill: true });
  const stubbornBroker = makeTmp.reapBroker(stubborn.dir, { kill: stubborn.kill, startOf: stubborn.startOf });
  stubbornBroker._sleep = async () => {};
  assert.equal(await stubbornBroker._reapOrphanPastDeadline(stubborn.slotDir), false);
  assert.deepEqual(stubborn.signals, ['SIGTERM:-7711', 'SIGKILL:-7711']);
  assert.equal(fs.existsSync(path.join(stubborn.slotDir, 'owner.json')), true, 'a survivor keeps its slot dir');

 // (iii) a LIVE owner -> no signal at all, dir kept
  const live = orphanHolder(t, { ownerAlive: true });
  const liveBroker = makeTmp.reapBroker(live.dir, { kill: live.kill, startOf: makeTmp.startMapOf({ 7101: 'owner-start', 7711: 'child-birth' }) });
  liveBroker._sleep = async () => {};
  assert.equal(liveBroker._reapability(live.slotDir).reason, 'owner-alive-unproven');
  assert.equal(await liveBroker._reapOrphanPastDeadline(live.slotDir), false);
  assert.deepEqual(live.signals, [], 'a live owner is never touched');
  assert.equal(fs.existsSync(path.join(live.slotDir, 'owner.json')), true);
});

test('the lease deadline default is longer than the largest tier file timeout', () => {
  const largestTierMs = Math.max(...Object.values(waitForTiers.TIER_FILE_TIMEOUT_MS));
  assert.equal(largestTierMs, 900_000, 'the largest tier file timeout is the e2e/slow one (900 s)');
  assert.equal(brokerContext.DEFAULT_MAX_LEASE_AGE_MS, 2 * 60 * 60 * 1000, 'the lease ceiling default is 2 h');
  const broker = new S.HostSlotBroker({ dir: makeTmp.makeTmpDir(), kill: makeTmp.alwaysAliveKill() });
  assert.ok(broker.maxLeaseAgeMs > largestTierMs,
    `a holder cannot outlive its own tier budget (${broker.maxLeaseAgeMs} ms lease ceiling vs ${largestTierMs} ms largest tier budget)`);
});

test('an admission wait reaps an orphan-past-deadline holder by itself -- exactly once', async (t) => {
  const holder = orphanHolder(t);
  let now = S.FIXTURE_NOW;
  const controller = new AbortController();
  const broker = new S.HostSlotBroker({
    dir: holder.dir, capacity: 1, memoryBudgetBytes: 1024, defaultMemoryBytes: 10,
    now: () => now, kill: holder.kill, pollMs: 1, admissionTimeoutMs: 1_000_000, startOf: holder.startOf,
    owner: { pid: 4242, ppid: 1, worktree: '/waiter' },
  });
 // The loop's own poll cadence is the only clock: each stubbed sleep advances the
 // injected clock 1 s, so the warn window (WAIT_WARN_MS = 5 s) opens within a few
 // polls, and the loop is aborted as soon as the reap has freed the slot.
  broker._sleep = async () => {
    now += 1000;
    if (!fs.existsSync(path.join(holder.dir, '0'))) controller.abort();
    else if (now - S.FIXTURE_NOW >= 60_000) controller.abort();
  };
  const written = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
  } finally {
    process.stderr.write = realWrite;
  }
  assert.deepEqual(holder.signals, ['SIGTERM:-7711', 'SIGKILL:-7711'], 'one SIGTERM to the recorded group, then one SIGKILL -- nothing else');
  assert.equal(fs.existsSync(path.join(holder.dir, '0')), false, 'the orphan holder is gone');
  const reapLines = written.filter((line) => line.includes('reaped orphan-past-deadline'));
  assert.equal(reapLines.length, 1, 'exactly one reap line');
  assert.match(reapLines[0], /\[test-slot-broker\] reaped orphan-past-deadline slot=0 owner=7101 groups=7711/);
});

test('a second concurrent waiter never signals the same orphan again (single-flight)', async (t) => {
  const holder = orphanHolder(t);
  let releaseGrace;
  const grace = new Promise((resolve) => { releaseGrace = resolve; });
  const first = new S.HostSlotBroker({
    dir: holder.dir, capacity: 1, memoryBudgetBytes: 1024, defaultMemoryBytes: 10,
    kill: holder.kill, startOf: holder.startOf,
  });
  first._sleep = () => grace; // park the FIRST reaper inside its own grace window
  const firstReap = first._reapOrphansOnWaitPath();
  assert.deepEqual(holder.signals, ['SIGTERM:-7711'], 'the first waiter signalled SIGTERM and is now inside the grace');

 // A SECOND waiter runs its own real admission loop while the first is mid-grace.
  let now = S.FIXTURE_NOW;
  const controller = new AbortController();
  const second = new S.HostSlotBroker({
    dir: holder.dir, capacity: 1, memoryBudgetBytes: 1024, defaultMemoryBytes: 10,
    now: () => now, kill: holder.kill, pollMs: 1, admissionTimeoutMs: 1_000_000, startOf: holder.startOf,
    owner: { pid: 4242, ppid: 1, worktree: '/waiter' },
  });
  second._sleep = async () => { now += 1000; if (now - S.FIXTURE_NOW >= 20_000) controller.abort(); };
  await assert.rejects(second.acquire({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(holder.signals, ['SIGTERM:-7711'], 'the second waiter never signalled again');
  assert.equal(fs.existsSync(path.join(holder.dir, '0')), true, 'and the first reaper still owns the removal');

  releaseGrace();
  assert.deepEqual(await firstReap, [0], 'the first reaper finishes alone');
  assert.deepEqual(holder.signals, ['SIGTERM:-7711', 'SIGKILL:-7711']);
  assert.equal(fs.existsSync(path.join(holder.dir, '0')), false);
});

test('a holder whose owner is ALIVE is never reaped by the wait-path trigger', async (t) => {
  const holder = orphanHolder(t, { ownerAlive: true });
  let now = S.FIXTURE_NOW;
  const controller = new AbortController();
  const broker = new S.HostSlotBroker({
    dir: holder.dir, capacity: 1, memoryBudgetBytes: 1024, defaultMemoryBytes: 10,
    now: () => now, kill: holder.kill, pollMs: 1, admissionTimeoutMs: 1_000_000,
    startOf: makeTmp.startMapOf({ 7101: 'owner-start', 7711: 'child-birth' }),
    owner: { pid: 4242, ppid: 1, worktree: '/waiter' },
  });
  broker._sleep = async () => { now += 1000; if (now - S.FIXTURE_NOW >= 20_000) controller.abort(); };
  await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(holder.signals, [], 'a live owner is never touched');
  assert.equal(fs.existsSync(path.join(holder.slotDir, 'owner.json')), true, 'and its slot survives');
  assert.deepEqual(await broker._reapOrphansOnWaitPath(), [], 'nothing classifies as an orphan');
});

test('producer plan hints retain unknown legacy ownership and isolate zero plans', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, tenantId: 'mixed' } });
  const queue = S.readQueue(dir);
  queue.tenants = { mixed: { remaining: 7, registeredAt: 0 } };
  S.writeQueue(dir, queue);
  const beforeMutation = S.readQueue(dir);
  assert.equal(broker._remainingFor(beforeMutation, 'mixed'), null, 'legacy count-only metadata is unknown before any producer mutation');
  assert.deepEqual(S.readQueue(dir).tenants.mixed, { remaining: 7, registeredAt: 0 }, 'qualifying a legacy read must not rewrite its stored metadata');
  assert.equal(broker.completeWorkUnit({ tenantId: 'mixed' }), false, 'legacy ownership is not adopted by a new producer');
  assert.equal(broker.registerTenantPlan({ tenantId: 'mixed', remainingFiles: 2 }), true);
  assert.equal(broker._remainingFor(S.readQueue(dir), 'mixed'), null, 'unknown legacy cohort cannot earn a small-tenant hint');
  assert.equal(broker.completeWorkUnit({ tenantId: 'mixed', count: 2 }), true);
  assert.equal(broker._remainingFor(S.readQueue(dir), 'mixed'), null);
  assert.equal(broker.registerTenantPlan({ tenantId: 'empty', remainingFiles: 0 }), true);
  assert.equal(S.readQueue(dir).tenants.empty, undefined, 'zero is a drained plan, not a small live producer');
});

test('legacy count-only metadata stamps the default class before a producer mutation', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, tenantId: 'legacy' } });
  const queue = S.readQueue(dir);
  queue.tenants = { legacy: { remaining: 7, registeredAt: 0 } };
  S.writeQueue(dir, queue);
  const request = broker._resourceRequest({});
  assert.equal(broker._registerFairRequest('legacy-row', 'legacy-read', request, null), true);
  const stamped = S.readQueue(dir).requests.find((item) => item.id === 'legacy-row');
  assert.equal(stamped.remaining, null, 'a count-only tenant must not stamp a small-priority hint');
  assert.deepEqual(S.readQueue(dir).tenants.legacy, { remaining: 7, registeredAt: 0 }, 'request stamping preserves the legacy entry');
});

test('legacy count-only metadata loses to a known owned small peer in the actual admission policy', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, tenantId: 'legacy' } });
  const queue = S.readQueue(dir);
  queue.tenants = { legacy: { remaining: 7, registeredAt: 0 } };
  S.writeQueue(dir, queue);
  const request = broker._resourceRequest({});
  assert.equal(broker._registerFairRequest('legacy-policy-row', 'legacy-policy', request, null), true);
  const legacy = S.readQueue(dir).requests.find((item) => item.id === 'legacy-policy-row');
  const ownedSmall = { id: 'owned-small', ticket: legacy.ticket + 1, state: 'REQUESTED', tenantId: 'owned', protected: false, remaining: 2, resource: request };
  const selected = S.selectRequest({ requests: [legacy, ownedSmall], allocations: {}, limits: { cpuSlots: 2, memoryBytes: 2 }, fits: () => true });
  assert.equal(selected.id, 'owned-small', 'the default-class legacy row cannot outrank a known owned small peer');
});

test('owned producer plans still stamp and receive small-tenant priority', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, tenantId: 'owned' } });
  const request = broker._resourceRequest({});
  assert.equal(broker.registerTenantPlan({ tenantId: 'owned', remainingFiles: 2 }), true);
  assert.equal(broker._registerFairRequest('owned-row', 'owned-read', request, null), true);
  const stamped = S.readQueue(dir).requests.find((item) => item.id === 'owned-row');
  assert.equal(stamped.remaining, 2, 'a current owned producer map publishes its finite hint');
  const defaultPeer = { id: 'default-peer', ticket: stamped.ticket - 1, state: 'REQUESTED', tenantId: 'default', protected: false, resource: request };
  const selected = S.selectRequest({ requests: [defaultPeer, stamped], allocations: {}, limits: { cpuSlots: 2, memoryBytes: 2 }, fits: () => true });
  assert.equal(selected.id, 'owned-row', 'a current owned small producer precedes a default-class peer despite its later ticket');
});


test('advisory reader rejects unsupported producer-map shapes and unknown ownership without writes', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: process.pid, ppid: process.ppid, tenantId: 'reader-shapes' } });
  const tenants = {
    absent: { remaining: 7 }, nullMap: { producers: null, remaining: 7 },
    arrayMap: { producers: [], remaining: 7 }, stringMap: { producers: 'x', remaining: 7 },
    numberMap: { producers: 3, remaining: 7 },
    unowned: { producers: { p: 2 }, unowned: true, remaining: 7 },
    truthyUnowned: { producers: { p: 2 }, unowned: 'legacy', remaining: 7 },
    owned: { producers: { p: 2 }, remaining: 2 },
  };
  const queue = { tenants }; const before = structuredClone(queue);
  for (const id of ['absent', 'nullMap', 'arrayMap', 'stringMap', 'numberMap', 'unowned', 'truthyUnowned']) {
    assert.equal(broker._remainingFor(queue, id), null, id);
  }
  assert.equal(broker._remainingFor(queue, 'missing'), null);
  assert.equal(broker._remainingFor(queue, 'owned'), 2);
  assert.deepEqual(queue, before);
});
// ─── the classifier/diagnostic surface is domain-aware ───
const FOREIGN_PID_SCOPE = 'linux:foreign-boot:pid:[9999]';
// An explicitly Linux observer domain, so the foreign/legacy verdicts below are the same
// on this project's macOS host as inside a Linux PID namespace.
const LINUX_OBSERVER_SCOPE = 'linux:observer-boot:pid:[4026533000]';
const pidScopeOf = (value) => () => value;

// A raw record: no scope is ADDED, so a legacy row really is a legacy row.
function writeRawSlot(dir, slot, record) {
  const slotDir = path.join(dir, String(slot));
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(record));
  return slotDir;
}

test('a foreign and a Linux-legacy slot, token and mutex survive stale stamps and ESRCH with zero PID/start probes', async (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stale = OLD_STAMP; // years old against the injected now: age alone must not decide
  const names = ['0', 'tokens/browser', '.admission', '1'];
 // 0 / tokens/browser / .admission: another namespace's rows. 1: a Linux legacy row with
 // no scope at all. Both are uncomparable to THIS observer, so both are retained.
  writeRawSlot(dir, '0', { pid: 8101, ppid: 1, worktree: '/foreign', phase: 'p', since: stale, pidScope: FOREIGN_PID_SCOPE });
  writeRawSlot(path.join(dir, 'tokens'), 'browser', { pid: 8102, ppid: 1, worktree: '/foreign', phase: 'p', since: stale, pidScope: FOREIGN_PID_SCOPE });
  writeRawSlot(dir, '.admission', { pid: 8103, ppid: 1, worktree: '/foreign', phase: 'p', since: stale, pidScope: FOREIGN_PID_SCOPE });
  writeRawSlot(dir, '1', { pid: 8104, ppid: 1, worktree: '/legacy', phase: 'p', since: stale });
  const probes = [];
  const starts = [];
  const kill = (pid) => { probes.push(pid); throw makeTmp.esrch(); };
  const startOf = (pid) => { starts.push(pid); return null; };
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, kill, startOf, now: () => S.FIXTURE_NOW, maxLeaseAgeMs: 1,
    pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE),
  });
  for (const name of names) {
    const dirPath = path.join(dir, name);
    const verdict = broker._reapability(dirPath);
    assert.equal(verdict.state, 'UNKNOWN', `${name} is neither LIVE nor REAPABLE`);
    assert.equal(verdict.reason, 'pid-scope-unknown', `${name} names the domain, not death`);
    assert.equal(broker._reapIfDead(dirPath), false, `${name} is never removed`);
    assert.equal(fs.existsSync(path.join(dirPath, 'owner.json')), true, `${name} keeps its bytes`);
  }
 // The read-only statics share the ONE classifier: numbered slots are UNKNOWN and reap
 // removes nothing, while the token and the mutex are not even candidates.
  const classified = S.HostSlotBroker.reapable(dir, { capacity: 2, kill, startOf, now: () => S.FIXTURE_NOW, pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE) });
  assert.deepEqual(classified.map((row) => `${row.slot}:${row.reapability}:${row.reason}`), ['0:UNKNOWN:pid-scope-unknown', '1:UNKNOWN:pid-scope-unknown']);
  assert.deepEqual((await S.HostSlotBroker.reap(dir, { capacity: 2, kill, startOf, now: () => S.FIXTURE_NOW, pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE) })).reaped, []);
  assert.deepEqual(probes, [], 'no PID probe was issued for any uncomparable row');
  assert.deepEqual(starts, [], 'no start-time probe was issued either');
});

test('a same-domain dead owner is reclaimed and a same-domain live owner is not', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deadPid = 8201;
  writeRawSlot(dir, 0, { pid: deadPid, ppid: 1, worktree: '/dead', phase: 'p', since: S.FRESH_STAMP, pidScope: makeTmp.SCOPE });
  writeRawSlot(dir, 1, { pid: deadPid + 1, ppid: 1, worktree: '/live', phase: 'p', since: S.FRESH_STAMP, pidScope: makeTmp.SCOPE });
  const kill = makeTmp.killWithDead(new Set([deadPid]));
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, fairAdmission: false, kill, startOf: makeTmp.startMapOf({}),
    now: () => S.FIXTURE_NOW, pidScope: pidScopeOf(makeTmp.SCOPE),
  });
  assert.equal(broker._reapability(path.join(dir, '0')).reason, 'owner-dead');
  assert.equal(broker._reapability(path.join(dir, '1')).state, 'LIVE');
  assert.equal(broker._reapIfDead(path.join(dir, '0')), true, 'the same-domain dead row is reclaimed as before');
  assert.equal(fs.existsSync(path.join(dir, '0')), false);
  assert.equal(broker._reapIfDead(path.join(dir, '1')), false, 'a live same-domain row is never reclaimed');
  assert.equal(makeTmp.readOwner(path.join(dir, '1', 'owner.json')).pid, deadPid + 1);
});

test('the same numeric PID in two domains never aliases', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pid = 8300;
  writeRawSlot(dir, 0, { pid, ppid: 1, worktree: '/other-domain', phase: 'p', since: S.FRESH_STAMP, pidScope: FOREIGN_PID_SCOPE });
  writeRawSlot(dir, 1, { pid, ppid: 1, worktree: '/mine', phase: 'p', since: S.FRESH_STAMP, pidScope: makeTmp.SCOPE });
  const probed = [];
  const kill = (candidate) => { probed.push(candidate); if (candidate === pid) throw makeTmp.esrch(); return true; };
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, fairAdmission: false, kill, startOf: makeTmp.startMapOf({}),
    now: () => S.FIXTURE_NOW, pidScope: pidScopeOf(makeTmp.SCOPE),
  });
  assert.equal(broker._reapability(path.join(dir, '0')).state, 'UNKNOWN', 'the foreign twin is not this observer\'s dead process');
  assert.equal(broker._reapability(path.join(dir, '1')).state, 'REAPABLE', 'the own-domain twin is');
  assert.equal(broker._reapIfDead(path.join(dir, '0')), false);
  assert.equal(broker._reapIfDead(path.join(dir, '1')), true);
  assert.deepEqual([...new Set(probed)], [pid], 'every probe named the own-domain row, and no foreign twin was probed');
});

test('(non-Linux): an unscoped legacy row stays comparable off Linux, and an unknown observer scope stays UNKNOWN', (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRawSlot(dir, 0, { pid: 8401, ppid: 1, worktree: '/legacy-mac', phase: 'p', since: S.FRESH_STAMP });
  const darwin = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.killWithDead(new Set([8401])), startOf: makeTmp.startMapOf({}),
    now: () => S.FIXTURE_NOW, pidScope: pidScopeOf('platform:darwin'),
  });
  assert.equal(darwin._reapability(path.join(dir, '0')).state, 'REAPABLE',
    'no PID namespaces exist off Linux, so a pre-scope row keeps its old meaning there');
  assert.equal(darwin._reapIfDead(path.join(dir, '0')), true);
  writeRawSlot(dir, 1, { pid: 8402, ppid: 1, worktree: '/legacy-mac', phase: 'p', since: S.FRESH_STAMP });
  const unknown = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.killWithDead(new Set([8402])), startOf: makeTmp.startMapOf({}),
    now: () => S.FIXTURE_NOW, pidScope: pidScopeOf(null),
  });
  assert.equal(unknown._reapability(path.join(dir, '1')).reason, 'pid-scope-unknown');
  assert.equal(unknown._reapIfDead(path.join(dir, '1')), false, 'an unknown observer scope never reclaims');
});

// ---------------------------------------------------------------------------
// BACKGROUND
// BROKER TENANT.
//
// A warm run marks itself as a background tenant (tools/with-test-slots.js reads
// CTM_TEST_SLOT_BACKGROUND === '1' and puts `background: true` on the
// HostSlotBroker owner). The admission policy then never grants it a slot while
// a foreground request is waiting, and it never takes small-tenant precedence.
// The pure policy is exercised directly, exactly like the equivalent cases in
// init/02.js above; init/01.js exposes selectRequest on S, and recordGrant is
// the same module's grant-side half.
// ---------------------------------------------------------------------------
{ const admissionPolicy = require('../../../tools/test-admission-policy'); S.recordGrant = admissionPolicy.recordGrant; }

const QUEUE_LIMITS = { cpuSlots: 4, memoryBytes: 100 };
// A foreground and a background row that are identical apart from the flag, so
// every difference the assertions below find is attributable to it alone.
const requestRow = (id, ticket, over = {}) => ({ id, ticket, state: 'REQUESTED', tenantId: id, protected: false, resource: { cpuSlots: 1, memoryBytes: 1 }, ...over });
const selectRequestRow = (requests, over = {}) => S.selectRequest({ requests, allocations: {}, limits: QUEUE_LIMITS, fits: () => true, eligible: () => true, stale: () => false, ...over });

// With one foreground and one background request REQUESTED and both
// fitting, the foreground one is selected first -- whatever the ticket order is
// and whatever the allocation map says. The allocation variants matter: a
// zero-allocation row normally outranks an allocated one, so a background row
// that is "cheaper" on every other tie-breaker must still lose.
test('a waiting foreground request is selected before a background one, for every ticket and allocation order', () => {
  const allocationVariants = [
    ['no allocations', {}],
    ['foreground already holds a slot', { fg: { cpuSlots: 1, memoryBytes: 1 } }],
    ['background already holds a slot', { bg: { cpuSlots: 1, memoryBytes: 1 } }],
    ['both hold a slot', { fg: { cpuSlots: 1, memoryBytes: 1 }, bg: { cpuSlots: 1, memoryBytes: 1 } }],
  ];
  for (const [label, allocations] of allocationVariants) {
    for (const order of ['foreground first ticket', 'background first ticket']) {
      const fgTicket = order === 'foreground first ticket' ? 1 : 2;
      const bgTicket = 3 - fgTicket;
      const selected = S.selectRequest({
        requests: [requestRow('bg', bgTicket, { background: true }), requestRow('fg', fgTicket)],
        allocations, limits: QUEUE_LIMITS, fits: () => true, eligible: () => true, stale: () => false,
      });
      assert.equal(selected?.id, 'fg', `${label} / ${order}: only the foreground row is selectable`);
    }
  }
});

// A background tenant with <= SMALL_TENANT_MAX_REMAINING files left does
// NOT get small-tenant precedence over a large foreground request -- and it is
// not even eligible while that foreground request waits, even when the
// foreground request is the one that does not fit.
test('a small-remaining background request never outranks a large foreground request, and is not eligible while it waits', () => {
  const largeForeground = requestRow('fg-large', 1, { remaining: 1800 });
  const smallBackground = requestRow('bg-small', 2, { remaining: 5, background: true });
 // Both fit: the (small-class) background row would win on size class at base order.
  assert.equal(selectRequestRow([smallBackground, largeForeground]).id, 'fg-large');
  assert.equal(selectRequestRow([largeForeground, smallBackground]).id, 'fg-large', 'row order does not matter');

 // The eligibility half: the FOREGROUND row is the one that does not fit, and the
 // background row is the only fitting row in the set -- still nothing is granted.
  const tooBigForeground = requestRow('fg-large', 1, { remaining: 1800, resource: { cpuSlots: 99, memoryBytes: 99 } });
  const onlyBackgroundFits = (item) => item.id === 'bg-small';
  assert.equal(selectRequestRow([smallBackground, tooBigForeground], { fits: onlyBackgroundFits }), null,
    'a foreground request in state REQUESTED blocks a background row even when only the background row fits');
});

// (second half): with no foreground request waiting, two background
// requests order by the normal rules -- the small-tenant class is NOT applied to
// them, so `remaining` changes nothing and the ticket order decides.
test('two background requests order by ticket, with no size-class boost for either', () => {
  const smallFirst = requestRow('bg-small', 1, { remaining: 1, background: true });
  const largeSecond = requestRow('bg-large', 2, { remaining: 1800, background: true });
  assert.equal(selectRequestRow([largeSecond, smallFirst]).id, 'bg-small', 'the earlier background ticket wins');
  const largeFirst = requestRow('bg-large', 3, { remaining: 1800, background: true });
  const smallSecond = requestRow('bg-small', 4, { remaining: 1, background: true });
  assert.equal(selectRequestRow([smallSecond, largeFirst]).id, 'bg-large',
    'the later, small-remaining background row is not promoted above the earlier large one');
});

// With no foreground request REQUESTED -- or only stale foreground rows,
// whose owners are not attempting -- the background request is granted.
test('a background request is granted when no (live) foreground request is waiting', () => {
  const background = requestRow('bg', 1, { background: true });
  assert.equal(selectRequestRow([background]).id, 'bg', 'a lone background request is granted');
  const staleForeground = requestRow('fg-stale', 2);
  assert.equal(selectRequestRow([background, staleForeground], { stale: (item) => item.id === 'fg-stale' }).id, 'bg',
    'a stale foreground row (owner not attempting) blocks nobody');
  const runningForeground = requestRow('fg-running', 2, { state: 'RUNNING' });
  assert.equal(selectRequestRow([background, runningForeground]).id, 'bg', 'only REQUESTED foreground rows wait; RUNNING ones are not queue heads');
});

// A protected background request does not jump a waiting foreground
// request. The control below shows the protected-head guard itself is unchanged
// (a protected FOREGROUND row still wins on its ticket).
test('a protected background request does not jump a waiting foreground request', () => {
  const protectedBackground = requestRow('bg-protected', 1, { background: true, protected: true });
  const foreground = requestRow('fg', 2);
  assert.equal(selectRequestRow([protectedBackground, foreground]).id, 'fg');
  const protectedForeground = requestRow('fg-protected', 3, { protected: true });
  const plainForeground = requestRow('fg-plain', 4);
  assert.equal(selectRequestRow([plainForeground, protectedForeground]).id, 'fg-protected',
    'the protected-head guard is unchanged for foreground requests');
});

// `recordGrant` does not raise `bypasses` on a background request, so a
// background row can never turn `protected` through bypasses while it is
// ineligible. The foreground peer still accrues its bypass in the same call.
test('recordGrant never raises bypasses -- and never protects -- a background request', () => {
  const requests = [
    requestRow('bg', 1, { background: true, bypasses: 0, bypassAllowance: 1 }),
    requestRow('fg', 2, { bypasses: 0, bypassAllowance: 1 }),
  ];
  S.recordGrant({ requests, granted: { tenantId: 'winner' }, eligible: () => true });
  assert.equal(requests[0].bypasses, 0, 'a background request accrues no bypass');
  assert.equal(requests[0].protected, false, 'and so can never become protected while it is ineligible');
  assert.equal(requests[1].bypasses, 1, 'a foreground peer still accrues its bypass');
  assert.equal(requests[1].protected, true, 'and is protected exactly as at base');
});

// Requests without the `background` field behave exactly as at base. The
// same set is selected with the base predicates left implicit (the calls the
// broker makes) and with them spelled out; and the winning row carries no
// `background` key at all.
test('a request set with no `background` key selects exactly as at base', () => {
  const build = () => [
    requestRow('a', 1, { remaining: 1800 }),
    requestRow('b', 2, { remaining: 4 }),
    requestRow('c', 3, { resource: { cpuSlots: 3, memoryBytes: 90 } }),
  ];
  const implicit = S.selectRequest({ requests: build(), allocations: {}, limits: QUEUE_LIMITS, fits: () => true });
  const explicit = selectRequestRow(build());
  assert.equal(implicit.id, 'b', 'the small-remaining tenant still precedes the large one (the aging rule is unchanged)');
  assert.equal(explicit.id, implicit.id, 'the wrapper is inert when no row is background');
  assert.equal(Object.hasOwn(implicit, 'background'), false, 'no row invents a background key');

 // `background: undefined` is foreground: it blocks a background row and ranks normally.
  const undefinedFlag = requestRow('fg-undefined', 1, { background: undefined });
  const background = requestRow('bg', 2, { background: true });
  assert.equal(selectRequestRow([background, undefinedFlag]).id, 'fg-undefined');
});

// Broker-level: the flag travels from the HostSlotBroker owner onto the queued
// row this owner creates, and a foreground owner writes NO `background` key at
// all. Both row-creation sites are exercised -- the row
// acquire() actually creates (_registerFairRequest) and the fallback row
// _fairAttempt creates when no row is registered.
test('owner.background marks the queued row; an owner without it writes no such key', (t) => {
  const bgDir = makeTmp.makeTmpDir();
  const fgDir = makeTmp.makeTmpDir();
  t.after(() => {
    fs.rmSync(bgDir, { recursive: true, force: true });
    fs.rmSync(fgDir, { recursive: true, force: true });
  });
  const common = { capacity: 2, kill: makeTmp.alwaysAliveKill() };
  const background = new S.HostSlotBroker({ ...common, dir: bgDir,
    owner: { pid: 9631, ppid: 1, worktree: '/bg', phase: 'warm', tenantId: 'bg', background: true } });
  const foreground = new S.HostSlotBroker({ ...common, dir: fgDir,
    owner: { pid: 9632, ppid: 1, worktree: '/fg', phase: 'warm', tenantId: 'fg' } });

 // _fairAttempt creates the fallback row when NO row is registered yet, so it runs
 // first (an older same-tenant REQUESTED row would take the grant instead).
  const lease = background._fairAttempt('bg-attempted', 'warm', background._resourceRequest({}), null);
  assert.ok(lease, 'the fresh row is created and granted');
  const attemptedRow = S.readQueue(bgDir).requests.find((item) => item.id === 'bg-attempted');
  assert.equal(attemptedRow.background, true, 'the row _fairAttempt creates carries the flag');
  lease.release();

  assert.equal(background._registerFairRequest('bg-registered', 'warm', background._resourceRequest({}), null), true);
  const registeredRow = S.readQueue(bgDir).requests.find((item) => item.id === 'bg-registered');
  assert.equal(registeredRow.background, true, 'the row acquire() creates carries the flag');

  const fgLease = foreground._fairAttempt('fg-attempted', 'warm', foreground._resourceRequest({}), null);
  assert.ok(fgLease, 'the foreground fallback row is created and granted');
  const fgAttemptedRow = S.readQueue(fgDir).requests.find((item) => item.id === 'fg-attempted');
  assert.equal(Object.hasOwn(fgAttemptedRow, 'background'), false);

  assert.equal(foreground._registerFairRequest('fg-registered', 'warm', foreground._resourceRequest({}), null), true);
  const fgRow = S.readQueue(fgDir).requests.find((item) => item.id === 'fg-registered');
  assert.equal(Object.hasOwn(fgRow, 'background'), false, 'a foreground owner writes no background key at all');
  fgLease.release();
});

test('the shared runner adapter marks its broker owner background only for CTM_TEST_SLOT_BACKGROUND=1', () => {
  const { backgroundBrokerOwner } = require('../../../tools/test-runner-adapter');
  assert.deepEqual(backgroundBrokerOwner({ CTM_TEST_SLOT_BACKGROUND: '1' }), { background: true });
  for (const value of [undefined, '0', 'true', '']) {
    assert.deepEqual(backgroundBrokerOwner(value === undefined ? {} : { CTM_TEST_SLOT_BACKGROUND: value }), {}, String(value));
  }
});
