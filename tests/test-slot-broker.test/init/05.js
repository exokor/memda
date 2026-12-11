'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { landingRoleOf, maxLeaseAgeMs } = require('../../../tools/test-broker-context');
// The tree's own resolver for an entry script: `binScript(name, fromDir)` walks UP from `fromDir` to
// the repo root (never the cwd), then picks the layout's real bin directory by probe. Passing the test
// file's own `__dirname` therefore names THIS tree's `<bin dir>/nightly-gate.sh`.
const { binScript } = require('../../../packages/shared/repo-root');
const { brokerPriorityEnabled } = require('../../../tools/test-admission-policy');

// ---------------------------------------------------------------------------
// Cases (a)/(b): the LANDING ROLE and the priority it buys in the host queue.
//
// A landing train's admission lint competes for the same port-less host slots as every session
// pre-commit gate and the nightly, and it can lose: the train gate's own lint takes the workers and
// the admission-lint run gets one. The role is read from the identity env the
// landing runner already sets (LAND_TRIAGE / LAND_JOB_KIND / LAND_JOB -- no new variable), carried on
// the registered broker context, stamped on the queued row, and read by the pure policy: a landing row
// is selected before any session row, and while one waits no session row is admitted at all.
//
// The four cases below drive REAL brokers against one temp directory with the shared fakes from
// parts/01-make-tmp.js (no real process is ever spawned). Each waits on a DECIDED state -- the queue
// row the attempt wrote -- never on a sleep.
// ---------------------------------------------------------------------------

function attemptedRow(dir, predicate, label) {
  return S.waitFor(() => S.readQueue(dir).requests.some((row) => row.state === 'REQUESTED' && row.attemptingAt && predicate(row)), { intervalMs: 5, label });
}

function queueRow(dir, predicate) {
  return S.readQueue(dir).requests.find(predicate) || null;
}

const LANDING_OWNER = (pid, worktree, role) => ({ pid, ppid: 1, worktree, phase: worktree.slice(1), role });

test('a landing request is admitted ahead of an OLDER waiting session request when a slot frees', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 5141, ppid: 1, worktree: '/wp14-holder', phase: 'hold' } });
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 5142, ppid: 1, worktree: '/wp14-session', phase: 'commit' } });
  const landing = new S.HostSlotBroker({ ...common, owner: LANDING_OWNER(5143, '/wp14-landing', 'admission-lint') });

  const held = await holder.acquire({ phase: 'hold' });
  let sessionGranted = false;
  let landingGranted = false;
  const sessionWait = session.acquire({ phase: 'commit' }).then((lease) => { sessionGranted = true; return lease; });
  await attemptedRow(dir, (row) => row.pid === 5142, 'the session request reached selection and was refused');
 // The LANDING row is younger than the session's, and the policy still puts it first.
  const landingWait = landing.acquire({ phase: 'admit' }).then((lease) => { landingGranted = true; return lease; });
  await attemptedRow(dir, (row) => row.pid === 5143, 'the landing request reached selection too');
  assert.equal(sessionGranted, false, 'the session is still waiting while the slot is held');
  assert.equal(queueRow(dir, (row) => row.pid === 5143).role, 'admission-lint', 'the row carries the role its context registered');
  assert.equal(queueRow(dir, (row) => row.pid === 5142).role, null, 'a session row carries an explicit null role');

  held.release();
  const landingLease = await landingWait;
  assert.equal(landingGranted, true);
  assert.equal(sessionGranted, false, 'the younger LANDING request took the freed slot, not the older session request');
  landingLease.release();
  const sessionLease = await sessionWait;
  assert.equal(sessionGranted, true, 'the session is admitted once landing is served');
  sessionLease.release();
  assert.equal(holder.held() + session.held() + landing.held(), 0);
});

test('while a landing request waits, a session request that WOULD fit is not admitted; sessions resume after the grant', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 2, memoryBudgetBytes: 200, defaultMemoryBytes: 20, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 5151, ppid: 1, worktree: '/wp14-holder', phase: 'hold' } });
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 5152, ppid: 1, worktree: '/wp14-session', phase: 'commit' } });
  const landing = new S.HostSlotBroker({ ...common, owner: LANDING_OWNER(5153, '/wp14-landing', 'train') });

 // ONE slot of two is held, so ONE is free: the landing request wants both and must wait, while the
 // session's single-slot request WOULD fit and is deliberately not admitted (head of line). The
 // landing row is registered FIRST, so the session's attempt is decided against a waiting landing
 // request rather than racing it into the free slot.
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 20 } });
  let sessionGranted = false;
  let landingGranted = false;
  const landingWait = landing.acquire({ phase: 'gate', resource: { cpuSlots: 2, memoryBytes: 40 } }).then((lease) => { landingGranted = true; return lease; });
  await attemptedRow(dir, (row) => row.pid === 5153, 'the landing request attempted and did not fit');
  const sessionWait = session.acquire({ phase: 'commit', resource: { cpuSlots: 1, memoryBytes: 20 } }).then((lease) => { sessionGranted = true; return lease; });
  await attemptedRow(dir, (row) => row.pid === 5152, 'the session request attempted too');
  assert.equal(sessionGranted, false, 'a session that fits still waits while landing work is queued');
  assert.equal(session.held(), 0);

  held.release();
  const landingLease = await landingWait;
  assert.equal(landingGranted, true, 'the landing request got both freed slots');
  assert.equal(landingLease.slots.length, 2);
  assert.equal(sessionGranted, false, 'the session still cannot fit behind the landing vector');
  landingLease.release();
  const sessionLease = await sessionWait;
  assert.equal(sessionGranted, true, 'sessions resume once the landing work is served');
  sessionLease.release();
});

test('under a full session load the running holders are untouched and the landing request takes the next freed slot', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 5161, ppid: 1, worktree: '/wp14-session', phase: 'commit' } });
  const landing = new S.HostSlotBroker({ ...common, owner: LANDING_OWNER(5162, '/wp14-landing', 'verifier') });

  const held = await session.acquire({ phase: 'commit' });
  const slotDir = path.join(dir, String(held.slot));
  const stamp = fs.readFileSync(path.join(slotDir, 'owner.json'));
  let landingGranted = false;
  const landingWait = landing.acquire({ phase: 'gate' }).then((lease) => { landingGranted = true; return lease; });
  await attemptedRow(dir, (row) => row.pid === 5162, 'the landing request attempted and was refused');
 // No preemption: the running session holder still owns its slot, its stamp and its RUNNING row.
  assert.equal(session.held(), 1);
  assert.equal(fs.existsSync(path.join(slotDir, 'owner.json')), true);
  assert.deepEqual(fs.readFileSync(path.join(slotDir, 'owner.json')), stamp, 'the holder\'s own stamp is never rewritten or reaped for landing');
  assert.equal(queueRow(dir, (row) => row.pid === 5161).state, 'RUNNING');
  assert.equal(landingGranted, false);

  held.release();
  const landingLease = await landingWait;
  assert.equal(landingGranted, true, 'the landing request got the next freed slot');
  assert.equal(landingLease.slot, held.slot);
  landingLease.release();
});

test('a queue file with legacy rows (no `role` at all) still parses, and those rows act as sessions', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = makeTmp.scoped({
    id: 'legacy-row', ticket: 1, state: 'REQUESTED', tenantId: 'legacy-tenant', runId: 'r', pid: 5171,
    resource: { cpuSlots: 1, memoryBytes: 10 }, exclusive: null, bypasses: 0, bypassAllowance: 1, protected: false,
  });
  assert.equal('role' in legacy, false);
  S.writeQueue(dir, { version: 1, nextTicket: 2, requests: [legacy] });
  const parsed = S.readQueue(dir);
  assert.equal(parsed.requests.length, 1, 'a row written before the role field is still a valid row');
  assert.equal(parsed.requests[0].role, undefined);

 // The policy reads a missing role exactly as an explicit null: an ordinary session tenant.
  const landing = { ...legacy, id: 'landing-row', ticket: 2, tenantId: 'landing', role: 'landing' };
  const common = { allocations: {}, limits: { cpuSlots: 2, memoryBytes: 20 }, fits: () => true };
  assert.equal(S.selectRequest({ ...common, requests: [legacy, landing] }).id, 'landing-row', 'the legacy row is not landing work');
  assert.equal(S.selectRequest({ ...common, requests: [legacy] }).id, 'legacy-row', 'a legacy row on its own is selected exactly as before');
  const sessionOnly = { ...legacy, id: 'session-row', ticket: 3, role: null };
  assert.equal(S.selectRequest({ ...common, requests: [sessionOnly] }).id, 'session-row');

 // A malformed role is refused like any other malformed field -- the schema stays closed.
  const malformed = { ...legacy, id: 'bad-role', role: 42 };
  S.writeQueue(dir, { version: 1, nextTicket: 2, requests: [malformed] });
  assert.throws(() => S.readQueue(dir), /unreadable|invalid queue/);

 // And a queue whose landing row is the only waiter is still admitted by itself.
  const landingOnly = { ...landing, ticket: 1 };
  S.writeQueue(dir, { version: 1, nextTicket: 2, requests: [landingOnly] });
  assert.equal(S.readQueue(dir).requests[0].role, 'landing');
});

// --- (b): the queue-slot broker stamps a LANDING row PROTECTED -----------------------------
//
// The broker is not a daemon: every test process runs selectRequest() from ITS OWN checkout against
// the shared queue, so a session worktree still on older code runs the OLD policy -- which never
// looks at `role` and serves PROTECTED heads first
// (`tools/test-admission-policy.js`). Stamping `protected: true` on a
// landing REQUESTED row is what makes such an old-code waiter yield (it only claims when the selected
// row is its own).

test('a landing broker queues its REQUESTED row protected, a role-less broker writes protected: false', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 5201, ppid: 1, worktree: '/wp14b-holder', phase: 'hold' } });
  const landing = new S.HostSlotBroker({ ...common, owner: LANDING_OWNER(5202, '/wp14b-landing', 'admission-lint') });
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 5203, ppid: 1, worktree: '/wp14b-session', phase: 'commit' } });

 // The one slot is held, so both attempts below are decided against it and stay REQUESTED on disk.
  const held = await holder.acquire({ phase: 'hold' });
  const landingWait = landing.acquire({ phase: 'admit' });
  await attemptedRow(dir, (row) => row.pid === 5202, 'the landing request reached selection and was refused');
  const sessionWait = session.acquire({ phase: 'commit' });
  await attemptedRow(dir, (row) => row.pid === 5203, 'the session request reached selection too');

  const landingRow = queueRow(dir, (row) => row.pid === 5202);
  const sessionRow = queueRow(dir, (row) => row.pid === 5203);
  assert.equal(landingRow.state, 'REQUESTED');
  assert.equal(landingRow.role, 'admission-lint');
  assert.equal(landingRow.protected, true, 'a landing row is queued protected so an older waiter (which honours protected, not role) yields to it');
  assert.equal(sessionRow.state, 'REQUESTED');
  assert.equal(sessionRow.role, null);
  assert.equal(sessionRow.protected, false, 'a role-less row keeps the byte-identical protected: false');

  held.release();
  const landingLease = await landingWait;
  landingLease.release();
  const sessionLease = await sessionWait;
  sessionLease.release();
  assert.equal(holder.held() + landing.held() + session.held(), 0);
});

test('an OLD-code waiter -- the broker row with its `role` deleted -- defers to the protected landing row over an OLDER session row that fits', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 5311, ppid: 1, worktree: '/wp14b2-holder', phase: 'hold' } });
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 5312, ppid: 1, worktree: '/wp14b2-session', phase: 'commit' } });
  const landing = new S.HostSlotBroker({ ...common, owner: LANDING_OWNER(5313, '/wp14b2-landing', 'admission-lint') });

 // The session row is queued FIRST, so it holds the OLDER ticket and fits the single free slot.
  const held = await holder.acquire({ phase: 'hold' });
  const sessionWait = session.acquire({ phase: 'commit' });
  await attemptedRow(dir, (row) => row.pid === 5312, 'the session row is queued first and refused');
  const landingWait = landing.acquire({ phase: 'admit' });
  await attemptedRow(dir, (row) => row.pid === 5313, 'the landing row is queued second');

  const requested = S.readQueue(dir).requests.filter((row) => row.state === 'REQUESTED');
  const sessionRow = requested.find((row) => row.pid === 5312);
  const landingRow = requested.find((row) => row.pid === 5313);
  assert.ok(sessionRow.ticket < landingRow.ticket, 'the session row is the OLDER waiter');
  assert.equal(landingRow.protected, true, 'the broker stamped the landing row PROTECTED -- the flag an old-code waiter actually honours');

 // An older policy is this one with every `role` rule removed: delete the field and isLanding()
 // is false everywhere, so the landing pool is empty and admitByRole() collapses to admit(). This is
 // therefore a copy-free reproduction of what an old-code waiter's selectRequest() computes.
  const asOldPolicySeesIt = (row) => { const copy = { ...row }; delete copy.role; return copy; };
  const selection = { allocations: {}, limits: { cpuSlots: 1, memoryBytes: 10 }, fits: () => true };
  const selected = S.selectRequest({ ...selection, requests: [asOldPolicySeesIt(sessionRow), asOldPolicySeesIt(landingRow)] });
  assert.equal(selected.id, landingRow.id, 'the OLDER session row that FITS is not selected: the protected landing head is');
 // The stamp is what buys that -- without it the same selection hands the slot to the older session row.
  const unprotected = S.selectRequest({ ...selection, requests: [asOldPolicySeesIt(sessionRow), { ...asOldPolicySeesIt(landingRow), protected: false }] });
  assert.equal(unprotected.id, sessionRow.id, 'the protected stamp, not the role, is what an old-code waiter honours');

  held.release();
  const landingLease = await landingWait;
  landingLease.release();
  const sessionLease = await sessionWait;
  sessionLease.release();
  assert.equal(holder.held() + landing.held() + session.held(), 0);
});

test('(a): landingRoleOf maps the landing identity env, and never invents a role', () => {
  for (const [name, env, expected] of [
    ['the admission/base lint of a merge-first admission', { LAND_TRIAGE: 'base-lint', LAND_JOB: 'job-1' }, 'admission-lint'],
    ['LAND_TRIAGE wins over a kind the same env also carries', { LAND_TRIAGE: 'base-lint', LAND_JOB_KIND: 'train', LAND_JOB: 'job-1' }, 'admission-lint'],
    ['the train gate', { LAND_JOB_KIND: 'train', LAND_JOB: 'job-1' }, 'train'],
    ['the verifier gate', { LAND_JOB_KIND: 'verifier', LAND_JOB: 'v-1' }, 'verifier'],
    ['any other landing child', { LAND_JOB: 'job-1' }, 'landing'],
    ['a session pre-commit gate', {}, null],
    ['the nightly', { CTM_TEST_SLOT_BACKGROUND: '1' }, null],
    ['an empty value is not a role', { LAND_TRIAGE: '', LAND_JOB_KIND: '', LAND_JOB: '' }, null],
  ]) {
    assert.equal(landingRoleOf(env), expected, name);
  }
  assert.equal(landingRoleOf(undefined), null);
  assert.equal(landingRoleOf(null), null);
});

// --- A lease CLOSES ------------------------------------------------------------------------
//
// A holder that is killed never calls its own release, so the grant log would show its lease open
// forever and inflate the concurrency numbers. The reap path writes the release itself, under the
// REAPED record's own role and requestId; releaseAll() (a pool or a process giving up) closes every
// lease this instance still holds; an ordinary release is written exactly once however often it runs.

function grantLogRows(dir) {
  const logDir = path.join(dir, 'grant-log');
  if (!fs.existsSync(logDir)) return [];
  return fs.readdirSync(logDir).sort()
    .flatMap((name) => fs.readFileSync(path.join(logDir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

test('a REAPED holder\'s lease is closed under its own role and leaseId', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deadSet = new Set([7401]);
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.killWithDead(deadSet),
    owner: { pid: 7401, ppid: 1, worktree: '/wp14-reap-holder', phase: 'gate', role: 'train' },
  });
  const lease = await holder.acquire({ phase: 'gate' });
  const claim = lease.records[0].record;
  const granted = grantLogRows(dir);
  assert.equal(granted.length, 1);
  assert.equal(granted[0].event, 'grant');
  assert.equal(granted[0].role, 'train');
  assert.equal(granted[0].leaseId, claim.requestId, 'the lease id IS the physical claim id the reap path reads back');
  assert.equal(typeof granted[0].waitMs, 'number');
  assert.equal('reason' in granted[0], false);

 // The holder dies without releasing; a PEER (a different pid, its own role) reaps the slot.
  const reaper = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.killWithDead(deadSet), owner: { pid: 7402, ppid: 1, worktree: '/wp14-reaper', phase: 'reap' } });
  assert.equal(reaper._reapIfDead(path.join(dir, String(lease.slot))), true, 'the dead holder is reapable');
  const rows = grantLogRows(dir);
  assert.equal(rows.length, 2, 'the reap wrote the lease\'s END row');
  assert.equal(rows[1].event, 'release');
  assert.equal(rows[1].reason, 'reaped');
  assert.equal(rows[1].role, 'train', 'the REAPED record\'s role, never the reaper\'s');
  assert.equal(rows[1].leaseId, claim.requestId);
  assert.equal(rows[1].cpuSlots, 1);
});

test('an ordinary release is written once, and releaseAll() closes every held lease', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 7411, ppid: 1, worktree: '/wp14-release-all', phase: 'lint', role: 'admission-lint' },
  });
  const first = await broker.acquire({ phase: 'lint' });
  const second = await broker.acquire({ phase: 'lint' });
  assert.equal(grantLogRows(dir).filter((row) => row.event === 'grant').length, 2);

 // Idempotent release: one release row, not two.
  first.release();
  first.release();
  const afterFirst = grantLogRows(dir);
  assert.equal(afterFirst.filter((row) => row.event === 'release').length, 1);
  assert.equal(afterFirst.filter((row) => row.event === 'release')[0].leaseId, first.records[0].record.requestId);
  assert.equal(afterFirst.filter((row) => row.event === 'release')[0].reason, undefined, 'an ordinary release is not a reap');

 // releaseAll() calls the INNER release, so the wrapper above never runs for these: the ledger must
 // still close them, or a clean pool/process exit leaves the lease open forever.
  assert.equal(broker.releaseAll(), true);
  const rows = grantLogRows(dir);
  const releases = rows.filter((row) => row.event === 'release');
  assert.equal(releases.length, 2, 'the second lease was closed by releaseAll');
  assert.equal(releases[1].leaseId, second.records[0].record.requestId);
  assert.equal(releases[1].role, 'admission-lint');
});

// ===========================================================================
// A post-merge VERIFY is never held behind the nightly or session gates.
//
// The failure: the verifier's ctm-changed phase printed `[slot-broker] waiting for a host slot
// (role session; ...)` while a `nightly-browser-release` held the exclusive browser token and a
// full complement of CPU slots. Two independent defects:
// * The phase's OWN row was role-less. Its process env carried LAND_JOB_KIND=verifier and its
// inherited context role WAS 'verifier', but the runner's broker owner was built without the
// role, so the row registered as an ordinary session tenant.
// * With a role-less row there was no rule to outrank the nightly, and on a saturated
// host the row registered as NOT attempting -- skippable by every other waiter.
// The first three cases fix ORDERING only; the fourth measures the residual wait,
// which is the holder's own residency.
// ===========================================================================

// The pure policy's own unit cases. `row()` mirrors what the broker writes: every row carries `role`
// (an explicit null for a session), and only a background tenant carries `background: true`.
const policyRow = (spec) => ({
  id: spec.id, ticket: spec.ticket, state: 'REQUESTED', tenantId: spec.tenantId || spec.id,
  role: spec.role === undefined ? null : spec.role, background: spec.background,
  protected: !!spec.protected, resource: { cpuSlots: 1, memoryBytes: 10 }, bypasses: 0, bypassAllowance: 1,
});
const policySelect = (requests, extra = {}) => S.selectRequest({
  requests, allocations: {}, limits: { cpuSlots: 15, memoryBytes: 1_000 }, fits: () => true, ...extra,
})?.id ?? null;

test('a waiting VERIFIER row outranks every non-verifier row -- session, nightly, train, landing (admission-lint is the one exception)', () => {
  const verifier = policyRow({ id: 'v', ticket: 9, role: 'verifier' });
  for (const [name, other] of [
    ['a session row', policyRow({ id: 'session', ticket: 1 })],
    ['a nightly/background row', policyRow({ id: 'nightly', ticket: 1, background: true })],
    ['a train row', policyRow({ id: 'train', ticket: 1, role: 'train' })],
    ['a landing row', policyRow({ id: 'landing', ticket: 1, role: 'landing' })],
  ]) {
 // The verifier's ticket is the YOUNGEST, so only the role rule can put it first.
    assert.ok(other.ticket < verifier.ticket);
    assert.equal(policySelect([other, verifier]), 'v', `the verifier outranks ${name}`);
    assert.equal(policySelect([verifier, other]), 'v', `order of the request list does not matter for ${name}`);
  }
});

test('among VERIFIER rows the existing order is kept -- protected head first, then the older ticket', () => {
  const a = policyRow({ id: 'v-a', ticket: 1, role: 'verifier' });
  const b = policyRow({ id: 'v-b', ticket: 2, role: 'verifier' });
  assert.equal(policySelect([b, a]), 'v-a', 'the older verifier ticket wins');
  const protectedYounger = policyRow({ id: 'v-prot', ticket: 5, role: 'verifier', protected: true });
  assert.equal(policySelect([a, protectedYounger]), 'v-prot', 'a protected verifier head is served before a plain one');
 // A non-verifier protected row still cannot jump a waiting verifier.
  const protectedSession = policyRow({ id: 's-prot', ticket: 0, protected: true });
  assert.equal(policySelect([protectedSession, b]), 'v-b', 'a protected session head does not outrank a verifier');
});

test('a STALE verifier row parks nobody', () => {
  const verifier = policyRow({ id: 'v', ticket: 1, role: 'verifier' });
  const session = policyRow({ id: 'session', ticket: 2 });
  const stale = (item) => item.id === 'v';
  assert.equal(policySelect([verifier, session], { stale }), 'session', 'an abandoned verifier row (owner stopped attempting) does not hold the line');
  assert.equal(policySelect([verifier], { stale }), null, 'and nothing else is admitted on its behalf');
});

test('LAND_BROKER_PRIORITY=0 restores today\'s order; the default (and every other value) is ON', (t) => {
  const previous = process.env.LAND_BROKER_PRIORITY;
  t.after(() => { if (previous === undefined) delete process.env.LAND_BROKER_PRIORITY; else process.env.LAND_BROKER_PRIORITY = previous; });
  const verifier = policyRow({ id: 'v', ticket: 9, role: 'verifier' });
  const admitLint = policyRow({ id: 'admit', ticket: 1, role: 'train' }); // a non-lint landing row: the policy exempts admission-lint from verifier precedence, so this switch test uses a train row

  delete process.env.LAND_BROKER_PRIORITY;
  assert.equal(brokerPriorityEnabled(), true, 'absent -> ON in source');
  assert.equal(policySelect([admitLint, verifier]), 'v');
  process.env.LAND_BROKER_PRIORITY = '1';
  assert.equal(brokerPriorityEnabled(), true, 'any value other than the literal 0 is ON');
  assert.equal(policySelect([admitLint, verifier]), 'v');
  process.env.LAND_BROKER_PRIORITY = '0';
  assert.equal(brokerPriorityEnabled(), false);
 // Today's order: BOTH are landing rows, so the pool ranks them by the unchanged
 // byServiceOrder -- the older ticket wins and the verifier waits its turn.
  assert.equal(policySelect([admitLint, verifier]), 'admit', 'the switch restores the pre-change order exactly');
 // The explicit injection the broker uses is the same value.
  assert.equal(policySelect([admitLint, verifier], { priority: true }), 'v');
});

test('a broker whose owner carries no role inherits the role its REGISTERED context holds -- a verifier phase child is never a session', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { registerBrokerContext, landingRoleOf, roleOfRegisteredContext } = require('../../../tools/test-broker-context');

 // The identity env gate.js puts on every phase child of a `kind: 'verifier'` job
 // (packages/ctm/lib/landing/gate.js: LAND_JOB_KIND = job.kind === 'verifier' ? 'verifier': 'train').
  const gateEnv = { LAND_JOB_KIND: 'verifier', LAND_JOB: 'verify-main-<tip>', LAND_TRAIN: dir, LAND_BASE: '<base>' };
  const context = registerBrokerContext({ cwd: dir, env: gateEnv, owner: { pid: process.pid, ppid: process.ppid }, brokerDir: dir });
  assert.equal(landingRoleOf(gateEnv), 'verifier', 'the spawn env names the verifier lane');
  assert.equal(context.role, 'verifier', 'and the registered context carries it');
  assert.equal(roleOfRegisteredContext(dir, context.runId), 'verifier');

 // The runner adapter (tools/test-runner-adapter/parts/02-read-delegated.js) spreads its owner WITHOUT
 // a role -- this is the exact owner shape the incident's ctm-changed phase ran under.
  const owner = { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'ctm-changed', tenantId: context.tenantId, runId: context.runId };
  assert.equal('role' in owner, false);
  const runner = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner });
  assert.equal(runner.role, 'verifier', 'the broker recovers the role from the registered context');
 // A NESTED wrapper (a phase spawning with-test-slots.js) resolves the SAME context: same runId, and
 // it can never acquire a LESSER role than its landing job.
  const nested = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner: { ...owner, phase: 'nested' } });
  assert.equal(nested.role, 'verifier');

 // The row the broker writes is what the policy reads.
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner: { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'hold' } });
  const heldLease = await holder.acquire({ phase: 'hold' });
  const waiting = runner.acquire({ phase: 'ctm-changed' });
  await S.waitFor(() => S.readQueue(dir).requests.some((item) => item.tenantId === context.tenantId && item.state === 'REQUESTED'), { intervalMs: 5, label: 'the verifier phase row is queued' });
  const verifierRow = S.readQueue(dir).requests.find((item) => item.tenantId === context.tenantId && item.state === 'REQUESTED');
  assert.ok(verifierRow, 'the verifier row reached the queue');
  assert.equal(verifierRow.role, 'verifier', 'the row the verifier waits on is a VERIFIER row, not `role session`');
  heldLease.release();
  const verifierLease = await waiting;
  verifierLease.release();

 // A SESSION context (no landing env) still registers as an ordinary tenant, and a broker built the
 // same way stamps an explicit null -- byte-identical to today for everything that is not landing work.
  const sessionDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  const sessionContext = registerBrokerContext({ cwd: sessionDir, env: {}, owner: { pid: process.pid, ppid: process.ppid }, brokerDir: sessionDir });
  assert.equal(sessionContext.role, null);
  assert.equal(roleOfRegisteredContext(sessionDir, sessionContext.runId), null);
  const sessionBroker = new S.HostSlotBroker({ dir: sessionDir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner: { pid: process.pid, ppid: process.ppid, worktree: sessionDir, phase: 'commit', tenantId: sessionContext.tenantId, runId: sessionContext.runId } });
  assert.equal(sessionBroker.role, null, 'a session context never invents a landing role');
 // An unknown runId (no registered context at all) is a session too.
  assert.equal(roleOfRegisteredContext(sessionDir, 'f'.repeat(32)), null);
});

test('a VERIFIER request registers as `attempting: true` while the idle gate is unsatisfied, and a session request in the same state does not', async (t) => {
  async function queuedRowFor(role) {
    const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const owner = { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'ctm-changed' };
    if (role) owner.role = role;
 // A host with NO idle cores on every sample, so any instance already at its floor is idle-gated.
    const busyCpus = makeTmp.makeIdleCpusSequence(Array(64).fill(0));
 // capacity 1 + floor 1: after the first acquire this instance holds its whole floor, so the
 // SECOND poll is the idle-gated one this case is about.
    const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 64, defaultMemoryBytes: 16, floor: 1, kill: makeTmp.alwaysAliveKill(), cpus: busyCpus, sampleMs: 1, pollMs: 5, owner });
    const held = await broker.acquire({ phase: 'first' });
    const waiting = broker.acquire({ phase: 'second' });
    await S.waitFor(() => S.readQueue(dir).requests.some((row) => row.state === 'REQUESTED'), { intervalMs: 5, label: `the ${role || 'session'} request is queued` });
    const row = S.readQueue(dir).requests.find((item) => item.state === 'REQUESTED');
    held.release();
    const lease = await waiting;
    lease.release();
    return row;
  }
  const verifierRow = await queuedRowFor('verifier');
  assert.equal(verifierRow.role, 'verifier');
  assert.ok(verifierRow.attemptingAt, 'a verifier is ALWAYS attempting, so it holds the head of the line and no waiter can call it stale');
  const sessionRow = await queuedRowFor(null);
  assert.equal(sessionRow.role, null);
  assert.equal(sessionRow.attemptingAt, null, 'a session request in the same idle-gated state is NOT attempting (today\'s behaviour, unchanged)');
});

test('a verifier never preempts a RUNNING background holder -- the residual wait is the holder\'s own residency, bounded by the lease ceiling', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const killed = [];
 // Record only a REAL signal: the broker's own liveness probes use signal 0 (a read-only existence
 // check), so counting those would make "nothing was killed" unprovable.
  const kill = (pid, signal) => { if (signal !== undefined && signal !== 0) killed.push([pid, signal]); return true; };
  const common = { dir, capacity: 3, memoryBudgetBytes: 4_096, defaultMemoryBytes: 1_024, kill, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5 };
 // The nightly's shape: a background tenant holding the exclusive browser token on 3 CPU slots.
  const nightly = new S.HostSlotBroker({ ...common, owner: { pid: 7901, ppid: 1, worktree: '/wpv1-nightly', phase: 'nightly-browser-release', background: true } });
  const verifier = new S.HostSlotBroker({ ...common, owner: { pid: 7902, ppid: 1, worktree: '/wpv1-verifier', phase: 'ctm-changed', role: 'verifier' } });

  const held = await nightly.acquire({ phase: 'nightly-browser-release', exclusive: 'browser', resource: { cpuSlots: 3, memoryBytes: 3_072 } });
  const slotDir = path.join(dir, String(held.slot));
  const stamp = fs.readFileSync(path.join(slotDir, 'owner.json'));
  let verifierGranted = false;
  const verifierWait = verifier.acquire({ phase: 'ctm-changed' }).then((lease) => { verifierGranted = true; return lease; });
  S.waitFor(() => S.readQueue(dir).requests.some((row) => row.role === 'verifier' && row.state === 'REQUESTED'), { intervalMs: 5, label: 'the verifier row waits on the saturated host' });

 // No preemption, by construction: no signal was sent, the holder keeps its slot, its stamp and its
 // RUNNING row, and the verifier has not been granted.
  assert.deepEqual(killed, [], 'nothing is ever killed/suspended to free a slot');
  assert.equal(nightly.held(), 3, 'the nightly holds its whole 3-slot browser vector');
  assert.deepEqual(fs.readFileSync(path.join(slotDir, 'owner.json')), stamp, 'the nightly holder\'s stamp is untouched');
  assert.equal(verifierGranted, false, 'the verifier waits for the holder to release');

  held.release();
  const verifierLease = await verifierWait;
  assert.equal(verifierGranted, true, 'the verifier takes the slot the moment the nightly releases it');
  verifierLease.release();

 // The MEASURED residual bound: a holder cannot outlive its own lease ceiling, so the worst case is
 // finite -- `maxLeaseAgeMs()` -- and the verifier's own saturation ceiling aborts the wait if the
 // host never frees a slot. A long-running nightly is inside this bound; a
 // background-residency bound (so no nightly holds the box that long) is deliberately NOT built here.
  assert.equal(Number.isSafeInteger(maxLeaseAgeMs()) && maxLeaseAgeMs() > 0, true, 'the residual wait is bounded by the existing lease ceiling');
});

// ===========================================================================
// The verify's slot-wait becomes MEASURABLE, and the two smaller gaps close.
// The runner adapter stamps the RESOLVED context role on its broker owner at the SOURCE (the
// broker's roleOfRegisteredContext fallback stays as defence in depth).
// One aggregated slot-wait row per run, written once at settle through the landing metrics
// writer -- derived from what the broker already records, never from parsing a log.
// The nightly render is a background tenant IN FACT, not only in the test: the real launch
// site carries CTM_TEST_SLOT_BACKGROUND=1.
// ===========================================================================

test('the runner adapter stamps the RESOLVED context role on its broker owner at the source', (t) => {
  const sessionDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  const verifierDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(verifierDir, { recursive: true, force: true }));
  const part = require('../../../tools/test-runner-adapter/parts/02-read-delegated');
  const { registerBrokerContext } = require('../../../tools/test-broker-context');
  const registry = { ownershipDescriptor: () => ({ id: 'reg', files: [] }) };
  const self = { pid: process.pid, ppid: process.ppid };
  const common = { capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 };

 // A context registered WITHOUT a landing identity: its role is null, so the broker's fallback could
 // only ever answer null for this run. The owner must therefore carry the role ITSELF.
  const session = registerBrokerContext({ cwd: sessionDir, env: {}, owner: self, brokerDir: sessionDir });
  assert.equal(session.role, null);
 // The phase child resolved a context that DID carry role 'verifier' (LAND_JOB_KIND=verifier).
  const stamped = part.runnerBrokerOwner({
    brokerContext: { tenantId: session.tenantId, runId: session.runId, role: 'verifier' },
    projectRoot: sessionDir, laneName: 'ctm-changed', registry,
  });
  assert.equal(stamped.role, 'verifier', 'the owner carries the resolved role -- the line whose absence made the row read `role session`');
  const broker = new S.HostSlotBroker({ ...common, dir: sessionDir, owner: stamped });
  assert.equal(broker.role, 'verifier', 'the role comes from the OWNER; the registered context here is role-less, so this FAILS without the fix');

 // Defence in depth is UNCHANGED: an owner built with NO role still inherits its registered context's.
  const verifier = registerBrokerContext({ cwd: verifierDir, env: { LAND_JOB_KIND: 'verifier', LAND_JOB: 'verify-main' }, owner: self, brokerDir: verifierDir });
  assert.equal(verifier.role, 'verifier');
  const unstamped = part.runnerBrokerOwner({ brokerContext: { tenantId: verifier.tenantId, runId: verifier.runId }, projectRoot: verifierDir, laneName: 'ctm-changed', registry });
  assert.equal(unstamped.role, null, 'a brokerContext with no role stamps an explicit null, never a guess');
  const fallbackBroker = new S.HostSlotBroker({ ...common, dir: verifierDir, owner: unstamped });
  assert.equal(fallbackBroker.role, 'verifier', 'the broker fallback STILL fires for an owner that carries no role (the fallback stays in place)');
});

test('a broker aggregates its own slot wait in memory, and a run that never waited reports zeros', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'ctm-changed', role: 'verifier' };
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 64, defaultMemoryBytes: 16, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, owner });
  assert.deepEqual(broker.slotWaitAggregate(), { acquisitions: 0, totalWaitMs: 0, maxWaitMs: 0, fullPolls: 0, idleGatedPolls: 0, role: 'verifier', yieldRefusals: 0 }, 'nothing acquired yet -> a visible zero aggregate, never undefined');

  const held = await broker.acquire({ phase: 'first' });
  const waiting = broker.acquire({ phase: 'second' });
 // The second acquire must poll while this instance already holds its whole capacity.
  await S.waitFor(() => broker.slotWaitAggregate().fullPolls >= 1, { intervalMs: 5, label: 'the second acquire polled with every slot held' });
  held.release();
  const waited = await waiting;
  const agg = broker.slotWaitAggregate();
  assert.equal(agg.acquisitions, 2, 'one acquisition per granted acquire()');
  assert.equal(agg.fullPolls >= 1, true, 'polls that found every slot held');
  assert.equal(agg.totalWaitMs >= agg.maxWaitMs, true, 'the total is at least the largest single wait');
  assert.equal(agg.role, 'verifier', 'the aggregate carries the role the rows actually carried');
  waited.release();
});

test('ONE aggregated row per run, written once at settle through the landing metrics writer', (t) => {
  const loadCache = require('../../../tools/test-runner-adapter/parts/01-load-cache');
  const part = require('../../../tools/test-runner-adapter/parts/02-read-delegated');
  const originalAppend = loadCache.appendSlotWaitMetric;
  t.after(() => { loadCache.appendSlotWaitMetric = originalAppend; });

 // The pure row: a FIXED event name and exactly the expected fields, plus the
 // ONE additive `yieldRefusals` (0 for every run the cap never refused), nothing else.
  assert.equal(loadCache.SLOT_WAIT_EVENT, 'slot_wait');
  const seen = [];
  const wrote = loadCache.appendSlotWaitMetric({
    aggregate: { acquisitions: 3, totalWaitMs: 900, maxWaitMs: 500, fullPolls: 4, idleGatedPolls: 1, role: 'verifier', yieldRefusals: 2 },
    jobId: 'job-9', runId: 'run-9', repoRoot: '/repo', now: Date.UTC(2026, 0, 2, 3, 4, 5),
    queueLib: { appendMetric: (root, row) => { seen.push({ root, row }); return row; } },
    stateLib: { landingDir: (repo) => `${repo}/.git/landing` },
  });
  assert.equal(seen.length, 1, 'exactly one row, one appendMetric call');
  assert.equal(seen[0].root, '/repo/.git/landing', 'the row goes to the landing metrics dir the other landing metrics use');
  assert.deepEqual(wrote, {
    contract: 2, event: 'slot_wait', role: 'verifier', acquisitions: 3, totalWaitMs: 900,
    maxWaitMs: 500, fullPolls: 4, idleGatedPolls: 1, yieldRefusals: 2, jobId: 'job-9', runId: 'run-9',
    at: '2026-01-02T03:04:05.000Z',
  });

 // The settle-site call: one invocation -> one row, and a run that NEVER waited still emits its row.
  const calls = [];
  loadCache.appendSlotWaitMetric = (args) => { calls.push(args); return null; };
  const zeroAgg = { acquisitions: 1, totalWaitMs: 0, maxWaitMs: 0, fullPolls: 0, idleGatedPolls: 0, role: 'verifier' };
  part.appendRunSlotWait({ slotBroker: { role: 'verifier', slotWaitAggregate: () => zeroAgg }, noBroker: false,
    brokerContext: { role: 'verifier', runId: 'run-1' }, baseEnv: { LAND_JOB: 'job-1' }, repoRoot: '/repo' });
  assert.equal(calls.length, 1, 'exactly one call per run -- never per poll, never per slot');
  assert.equal(calls[0].aggregate, zeroAgg);
  assert.equal(calls[0].jobId, 'job-1');
  assert.equal(calls[0].runId, 'run-1');

 // A session run (no landing identity), a run with no broker, and a --no-broker run emit NOTHING.
  part.appendRunSlotWait({ slotBroker: { role: null, slotWaitAggregate: () => zeroAgg }, noBroker: false, brokerContext: null, baseEnv: {}, repoRoot: '/repo' });
  part.appendRunSlotWait({ slotBroker: null, noBroker: false, brokerContext: { role: 'verifier' }, baseEnv: {}, repoRoot: '/repo' });
  part.appendRunSlotWait({ slotBroker: { role: 'verifier', slotWaitAggregate: () => zeroAgg }, noBroker: true, brokerContext: { role: 'verifier' }, baseEnv: {}, repoRoot: '/repo' });
  assert.equal(calls.length, 1, 'only the landing run with a broker wrote a row');

 // Fail-soft: an unwritable sink is a null, never a thrown verdict.
  assert.equal(originalAppend({ aggregate: {}, queueLib: { appendMetric: () => { throw new Error('boom'); } }, stateLib: { landingDir: () => '/x' }, repoRoot: '/repo' }), null);
});

test('the nightly render is a BACKGROUND tenant -- the marker reaches the real spawn-env builder', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plainDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(plainDir, { recursive: true, force: true }));
  const { main } = require('../../../tools/with-test-slots');
  const previousExit = process.exitCode;
  t.after(() => { process.exitCode = previousExit; });
  const base = { ...process.env };
  delete base.CTM_TEST_SLOT_BACKGROUND;
  const argv = (slotDir) => ['--slot-dir', slotDir, '--phase', 'nightly-browser-release', '--exclusive', 'browser', '--max', '1', '--', 'node', '-e', ''];

 // The real entry point, hermetic (a private --slot-dir world): capture the broker row the wrapper
 // registers, at the moment its child is spawned.
  const rowsAtSpawn = [];
  await main(argv(dir), { env: { ...base, CTM_TEST_SLOT_BACKGROUND: '1' }, spawnDetached: async () => {
    rowsAtSpawn.push(S.readQueue(dir).requests.map((row) => ({ exclusive: row.exclusive, role: row.role, background: row.background })));
    return { code: 0, signal: null, error: null };
  } });
  assert.equal(rowsAtSpawn.length, 1, 'the wrapped command was spawned exactly once');
  assert.equal(rowsAtSpawn[0].length >= 1, true, 'the nightly registered a broker row');
  assert.equal(rowsAtSpawn[0][0].background, true, 'CTM_TEST_SLOT_BACKGROUND=1 marks the nightly owner background');
  assert.equal(typeof rowsAtSpawn[0][0].exclusive, 'string', 'the nightly holds the EXCLUSIVE browser token (the too-wide holder of the incident)');
  assert.equal(rowsAtSpawn[0][0].role, null, 'the nightly is not landing work -- its own role is null');

 // Control: WITHOUT the marker the same world is a plain FOREGROUND tenant (no `background` key).
  const plainRows = [];
  await main(argv(plainDir), { env: base, spawnDetached: async () => {
    plainRows.push(S.readQueue(plainDir).requests.map((row) => ({ background: row.background })));
    return { code: 0, signal: null, error: null };
  } });
  assert.equal(plainRows.length, 1);
  assert.equal(plainRows[0][0].background, undefined, 'unset -> foreground, no background key (unchanged at base)');
});

test('the REAL launch site carries the background marker (regression guard)', () => {
  const gate = fs.readFileSync(binScript('nightly-gate.sh', __dirname), 'utf8');
  const spawnLine = gate.split('\n').find((line) => line.includes('--phase nightly-browser-release'));
  assert.ok(spawnLine, 'the nightly gate still launches the browser release');
  assert.match(spawnLine, /CTM_TEST_SLOT_BACKGROUND=1/, 'the launch carries the marker -- this is the line whose absence made the two live render holders `background: None`');
});

// ===========================================================================
// The COOPERATIVE background-residency cap.
// While a REQUESTED, non-stale `verifier` row waits, a `background`/nightly lease whose age
// exceeds the MEASURED cap is refused renewal -- and the refusal is DELIVERED (one intent file
// in the broker's own directory) so the holder releases at its NEXT CHECK-IN. Nothing signalled.
// A holder that never checks in keeps its lease to the existing DEFAULT_MAX_LEASE_AGE_MS; the
// kill seam sees zero non-zero signals during a refusal.
// The rule reads the CLAIM's own `background` field (the identity the wrapper puts on the owner).
// ONE switch -- LAND_BROKER_PRIORITY, read at its single site S.brokerPriorityEnabled().
// The refusal is visible on the holder's own slot_wait row as `yieldRefusals`.
// ===========================================================================

const ctx = require('../../../tools/test-broker-context');
const CAP = ctx.DEFAULT_BACKGROUND_RESIDENCY_CAP_MS;
const yieldPath = (dir, tenantId) => ctx.yieldIntentPath(dir, tenantId);
const yieldNames = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith(ctx.YIELD_INTENT_PREFIX));

// A settable clock shared by every broker in a case, so a claim can be AGED past the 30-minute cap
// without waiting for it. Freezing it also keeps the admission budget (`started`) from ever expiring,
// so a waiting searcher is decided by the cap, never by a timeout.
function settableClock(startMs) {
  let t = startMs;
  return { now: () => t, set: (ms) => { t = ms; }, advance: (ms) => { t += ms; } };
}

// A world whose background holder is ALREADY resident: it acquires at T0, then the clock moves past
// the cap, so the next transaction is decided against an aged lease. `kill` records only a REAL
// signal (the liveness probes use 0), so "nothing was killed" is provable.
async function agedBackgroundWorld(t, { ageMs = CAP + 60_000, capacity = 3 } = {}) {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const killed = [];
  const kill = (pid, signal) => { if (signal !== undefined && signal !== 0) killed.push([pid, signal]); return true; };
  const T0 = Date.UTC(2026, 10, 22, 3, 0, 0);
  const clock = settableClock(T0);
  const common = { dir, capacity, memoryBudgetBytes: 4_096, defaultMemoryBytes: 1_024, kill, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, now: clock.now };
  const nightly = new S.HostSlotBroker({ ...common, owner: { pid: 7901, ppid: 1, worktree: '/wpv3-nightly', phase: 'nightly-browser-release', background: true } });
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 7903, ppid: 1, worktree: '/wpv3-session', phase: 'commit' } });
  const verifier = new S.HostSlotBroker({ ...common, owner: { pid: 7902, ppid: 1, worktree: '/wpv3-verifier', phase: 'ctm-changed', role: 'verifier' } });
  const held = await nightly.acquire({ phase: 'nightly-browser-release', exclusive: 'browser', resource: { cpuSlots: capacity, memoryBytes: 3_072 } });
  clock.set(T0 + ageMs);
  return { dir, T0, clock, killed, nightly, session, verifier, held };
}

// A DECIDED refusal poll: `fullPolls` increments only AFTER the fair transaction has run its pass, so
// waiting on it makes a negative assertion read a decided state rather than a pause.
const refusedPoll = (broker) => S.waitFor(() => broker.slotWaitAggregate().fullPolls >= 1, { intervalMs: 5, label: 'a full fair transaction completed' });

test('the cap is the MEASURED 30 min, and the refusal decision is pure, switch-gated and exactly bounded', () => {
  assert.equal(CAP, 1_800_000, 'the cap is the measured value, not a tuning knob');
  assert.equal(ctx.backgroundResidencyCapMs(), 1_800_000, 'the named accessor agrees with the constant');
  const claim = { tenantId: 't-nightly', requestId: 'r-1', background: true, since: new Date(0).toISOString() };
  const at = (ms) => ({ claim, now: ms, verifierWaiting: true });
  assert.equal(ctx.backgroundLeaseYieldRefused(at(CAP)), null, 'EXACTLY at the cap is not yet past it');
  assert.deepEqual(ctx.backgroundLeaseYieldRefused(at(CAP + 1)), { tenantId: 't-nightly', requestId: 'r-1', ageMs: CAP + 1, capMs: CAP }, 'one millisecond past the cap is refused, carrying the age that produced it');
  assert.equal(ctx.backgroundLeaseYieldRefused({ ...at(CAP * 4), verifierWaiting: false }), null, 'no verifier waiting -> no refusal, whatever the age');
  assert.equal(ctx.backgroundLeaseYieldRefused({ ...at(CAP * 4), enabled: false }), null, 'the ONE switch off restores today\'s behaviour exactly');
  assert.equal(ctx.backgroundLeaseYieldRefused({ claim: { ...claim, background: undefined }, now: CAP * 4, verifierWaiting: true }), null, 'a foreground/session claim is never refused');
  assert.equal(ctx.backgroundLeaseYieldRefused({ claim: { ...claim, background: 'true' }, now: CAP * 4, verifierWaiting: true }), null, 'the identity is the boolean the wrapper stamps, never a truthy string');
  assert.equal(ctx.backgroundLeaseYieldRefused({ claim: { ...claim, since: 'not-a-date' }, now: CAP * 4, verifierWaiting: true }), null, 'an unparseable stamp is never guessed at');
  assert.equal(ctx.backgroundLeaseYieldRefused({ claim: null, now: CAP * 4, verifierWaiting: true }), null);
});

test('the pass publishes ONE broker-owned intent per yielding tenant, is idempotent, and withdraws it the moment no verifier waits', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claim = { tenantId: 't-nightly', requestId: 'r-1', phase: 'nightly-browser-release', background: true, since: new Date(0).toISOString() };
  const args = { dir, now: CAP + 5_000, claims: [claim], verifierWaiting: true };
  const first = ctx.backgroundYieldPass(args);
  assert.deepEqual(first.tenants.map((x) => x.tenantId), ['t-nightly']);
  assert.equal(first.published, 1, 'one intent file, written by the broker in its OWN directory');
  const intent = JSON.parse(fs.readFileSync(yieldPath(dir, 't-nightly'), 'utf8'));
  assert.equal(intent.tenantId, 't-nightly');
  assert.equal(intent.capMs, CAP);
  assert.equal(intent.phase, 'nightly-browser-release');
  assert.equal(intent.requestId, 'r-1');
  assert.equal(ctx.backgroundYieldPass(args).published, 0, 'idempotent: an intent already standing is never rewritten');
  const names = yieldNames(dir);
  assert.deepEqual(names, ['yield-t-nightly'], 'it is a NAMED file in the broker dir -- the same cooperative shape as .admission-cancel-<id>');
  ctx.backgroundYieldPass({ ...args, verifierWaiting: false, intentNames: names });
  assert.deepEqual(yieldNames(dir), [], 'no verifier waiting -> every standing intent is withdrawn');
  assert.deepEqual(ctx.backgroundYieldPass({ ...args, claims: [{ ...claim, background: undefined }] }).tenants, [], 'a foreground claim is never collected into an intent at all');
});

test('the intent is a broker-owned, named, expiring file -- never a holder path and never a signal', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(ctx.isYieldIntentName('yield-t'), true);
  assert.equal(ctx.isYieldIntentName('0'), false, 'a numbered slot is not an intent');
  assert.equal(ctx.yieldIntentPath(dir, 't'), path.join(dir, 'yield-t'));
  assert.equal(ctx.publishBackgroundYield(dir, '', {}), false, 'a nameless tenant publishes nothing');
  ctx.publishBackgroundYield(dir, 't', { at: new Date(1_000).toISOString() });
  assert.equal(ctx.readBackgroundYield(dir, 't', { now: 2_000 }).tenantId, 't');
  assert.equal(ctx.readBackgroundYield(dir, 't', { now: 2_000, consume: true }).tenantId, 't');
  assert.equal(ctx.readBackgroundYield(dir, 't', { now: 2_000 }), null, 'a consumed intent is delivered exactly once');
 // An EXPIRED intent describes a verifier wait that is long over: it is dropped, never honoured.
  ctx.publishBackgroundYield(dir, 't', { at: new Date(1_000).toISOString() });
  assert.equal(ctx.readBackgroundYield(dir, 't', { now: 1_000 + CAP + 1 }), null);
  assert.deepEqual(yieldNames(dir), [], 'an expired intent is removed');
  assert.equal(ctx.clearBackgroundYield(dir, 'never-existed'), false, 'withdrawing an absent intent is a no-op, never an error');
  assert.equal(ctx.readBackgroundYield(dir, 'never-existed'), null);
});

test('the refusal is reported as an ADMISSION outcome (exit 3 -> the nightly receipt\'s INCONCLUSIVE), never a test failure', () => {
  const error = ctx.backgroundYieldError({ tenantId: 't', phase: 'nightly-browser-release', requestId: 'r', ageMs: CAP + 1, capMs: CAP });
  assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_YIELDED');
  assert.equal(S.isAdmissionError(error), true, 'the wrapper maps it to ADMISSION_EXIT_CODE, so a yield is never exit 1');
  assert.equal(S.ADMISSION_EXIT_CODE, 3);
  assert.deepEqual(error.details, { tenantId: 't', phase: 'nightly-browser-release', requestId: 'r', ageMs: CAP + 1, capMs: CAP, reason: 'background-residency-cap' });
});

test('a background lease past the cap is refused renewal while a verifier waits -- cooperatively, with ZERO signals', async (t) => {
  const w = await agedBackgroundWorld(t);
  const claimPath = path.join(w.dir, String(w.held.slot), 'owner.json');
  const stamp = fs.readFileSync(claimPath);
  const record = ctx.decodeBrokerRecord(JSON.parse(stamp.toString('utf8')), 'owner');
  assert.equal(record.background, true, 'the identity the rule reads is the CLAIM\'s own `background` field');
  assert.equal(record.tenantId, w.nightly.tenantId);
  assert.equal(record.since, new Date(w.T0).toISOString(), 'the stamp the rule ages is written once, at claim time');

  let verifierGranted = false;
  const verifierWait = w.verifier.acquire({ phase: 'ctm-changed' }).then((lease) => { verifierGranted = true; return lease; });
  await refusedPoll(w.verifier);
  const intent = JSON.parse(fs.readFileSync(yieldPath(w.dir, w.nightly.tenantId), 'utf8'));
  assert.equal(intent.capMs, CAP);
  assert.equal(intent.phase, 'nightly-browser-release');
  assert.ok(intent.ageMs > CAP, `the intent records the measured age (${intent.ageMs} ms)`);
  assert.equal(S.readQueue(w.dir).requests.some((row) => row.state === 'RUNNING' && row.yieldRequested === true), true, 'the holder\'s RUNNING row is marked in the queue');

 // Nothing was signalled, nothing evicted, nothing rewritten.
  assert.deepEqual(w.killed, [], 'the kill seam saw ZERO non-zero signals during the refusal');
  assert.equal(w.nightly.held(), 3, 'the nightly keeps its whole 3-slot browser vector');
  assert.deepEqual(fs.readFileSync(claimPath), stamp, 'the holder\'s claim is byte-identical -- the broker never rewrites or deletes a holder\'s stamp');
  assert.equal(verifierGranted, false, 'nothing is preempted: the verifier still waits for the holder to release');

  w.held.release();
  const lease = await verifierWait;
  assert.equal(verifierGranted, true, 'the verifier takes the slot the moment the holder releases it');
  lease.release();
});

test('the refused holder releases at its NEXT CHECK-IN -- the coded admission outcome, delivered exactly once, with no signal', async (t) => {
  const w = await agedBackgroundWorld(t);
  const intentPath = yieldPath(w.dir, w.nightly.tenantId);
  const ac = new AbortController();
  const verifierWait = w.verifier.acquire({ phase: 'ctm-changed', signal: ac.signal });
  await S.waitFor(() => fs.existsSync(intentPath), { intervalMs: 5, label: 'the refusal is delivered as an intent' });

 // The holder's own next acquisition IS its check-in: it is refused HERE and releases itself.
  await assert.rejects(w.nightly.acquire({ phase: 'next-check-in' }), (error) => {
    assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_YIELDED');
    assert.equal(S.isAdmissionError(error), true, 'a yield is an admission outcome (exit 3), never a test failure');
    assert.equal(error.details.reason, 'background-residency-cap');
    assert.equal(error.details.tenantId, w.nightly.tenantId);
    assert.equal(error.details.capMs, CAP);
    assert.ok(error.details.ageMs > CAP);
    return true;
  });
  assert.equal(w.nightly.slotWaitAggregate().yieldRefusals, 1, 'the run records that IT was refused');
  assert.equal(fs.existsSync(intentPath), false, 'delivered EXACTLY once -- the check-in consumes the intent');
  assert.equal(S.readQueue(w.dir).requests.some((row) => row.tenantId === w.nightly.tenantId && row.state === 'REQUESTED'), false, 'the refused check-in leaves no queued row behind');
  assert.deepEqual(w.killed, [], 'still zero non-zero signals');

  ac.abort();
  await assert.rejects(verifierWait, (error) => error.name === 'AbortError');
  w.held.release();
});

test('NO refusal below the cap, with no verifier waiting, or for a foreground session lease', async (t) => {
 // (a) INSIDE the cap: a background lease is renewed exactly as before.
  const young = await agedBackgroundWorld(t, { ageMs: CAP - 60_000 });
  const youngWait = young.verifier.acquire({ phase: 'ctm-changed' });
  await refusedPoll(young.verifier);
  assert.deepEqual(yieldNames(young.dir), [], 'a background lease inside the cap is never refused');
  assert.deepEqual(young.killed, []);
  young.held.release();
  (await youngWait).release();

 // (b) PAST the cap but no verifier waiting: a session transaction withdraws a standing intent.
  const w = await agedBackgroundWorld(t);
  const ac = new AbortController();
  const verifierWait = w.verifier.acquire({ phase: 'ctm-changed', signal: ac.signal });
  await S.waitFor(() => fs.existsSync(yieldPath(w.dir, w.nightly.tenantId)), { intervalMs: 5, label: 'the intent stands' });
  ac.abort();
  await assert.rejects(verifierWait, (error) => error.name === 'AbortError');
  const sessionWait = w.session.acquire({ phase: 'commit' });
  await refusedPoll(w.session);
  assert.deepEqual(yieldNames(w.dir), [], 'no verifier row waits any more -> the intent is withdrawn, so the next nightly costs nothing');
  w.held.release();
  (await sessionWait).release();
  assert.deepEqual(w.killed, []);

 // (c) a FOREGROUND session lease past the cap is never refused, even while a verifier waits.
  const clock = settableClock(Date.UTC(2026, 10, 22, 4, 0, 0));
  const killed = [];
  const sdir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(sdir, { recursive: true, force: true }));
  const common = { dir: sdir, capacity: 3, memoryBudgetBytes: 4_096, defaultMemoryBytes: 1_024, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, now: clock.now, kill: (pid, signal) => { if (signal !== undefined && signal !== 0) killed.push([pid, signal]); return true; } };
  const session = new S.HostSlotBroker({ ...common, owner: { pid: 7911, ppid: 1, worktree: '/wpv3-session', phase: 'commit' } });
  const verifier = new S.HostSlotBroker({ ...common, owner: { pid: 7912, ppid: 1, worktree: '/wpv3-verifier', phase: 'ctm-changed', role: 'verifier' } });
  const sessionHeld = await session.acquire({ phase: 'commit', resource: { cpuSlots: 3, memoryBytes: 3_072 } });
  clock.advance(CAP * 2);
  const verifierWait2 = verifier.acquire({ phase: 'ctm-changed' });
  await refusedPoll(verifier);
  assert.deepEqual(yieldNames(sdir), [], 'a session lease is never a background lease, whatever its age');
  assert.deepEqual(killed, []);
  sessionHeld.release();
  (await verifierWait2).release();
});

test('LAND_BROKER_PRIORITY=0 restores today\'s behaviour -- no refusal even past the cap with a verifier waiting', async (t) => {
  const previous = process.env.LAND_BROKER_PRIORITY;
  process.env.LAND_BROKER_PRIORITY = '0';
  t.after(() => { if (previous === undefined) delete process.env.LAND_BROKER_PRIORITY; else process.env.LAND_BROKER_PRIORITY = previous; });
  const w = await agedBackgroundWorld(t);
  const verifierWait = w.verifier.acquire({ phase: 'ctm-changed' });
  await refusedPoll(w.verifier);
  assert.deepEqual(yieldNames(w.dir), [], 'the one switch off -> no refusal, exactly as before');
  assert.deepEqual(w.killed, []);
  w.held.release();
  (await verifierWait).release();
});

test('the refusal is visible on the holder\'s own row -- `yieldRefusals` travels from the broker aggregate to the landing metric', (t) => {
  const loadCache = require('../../../tools/test-runner-adapter/parts/01-load-cache');
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner: { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'commit' } });
  assert.equal(broker.slotWaitAggregate().yieldRefusals, 0, 'a run the cap never refused reports 0 -- the field is always present');
  const row = loadCache.slotWaitMetricRow({ aggregate: broker.slotWaitAggregate(), role: null, jobId: null, runId: null, at: new Date(0).toISOString() });
  assert.equal(row.yieldRefusals, 0);
  assert.equal(row.event, 'slot_wait', 'the same event the wrapper added -- no second metric stream');
  assert.equal(loadCache.slotWaitMetricRow({ aggregate: { yieldRefusals: 3 }, at: 'x' }).yieldRefusals, 3, 'the count rides the same row, so a shorter verify wait can be attributed to a yield');
  assert.equal(loadCache.slotWaitMetricRow({ aggregate: {}, at: 'x' }).yieldRefusals, 0, 'absent -> 0, never undefined');
});

// ===========================================================================
// The BACKGROUND holder's own CHECK-IN, so the cooperative cap actually fires.
// While the phase's child runs the holder polls the broker's own dir for `yield-<tenantId>`.
// The interval is the REAL bound -- worst-case verify wait = cap + interval (15 s over 30 min).
// On a hit the holder stops its OWN child (SIGTERM, bounded, SIGKILL backstop) and releases;
// the broker still never signals anything (it only ever writes one intent file).
// A yield is the coded admission outcome (exit 3) -> the nightly records INCONCLUSIVE, never FAIL.
// A foreground holder, and LAND_BROKER_PRIORITY=0, never read an intent at all.
// ===========================================================================

const wrapper = require('../../../tools/with-test-slots');
const { isAdmissionError, ADMISSION_EXIT_CODE } = require('../../../tools/test-slot-broker');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');

// A fake child: a real EventEmitter with a pid, so the stop seam and the bounded exit wait are exercised
// for real, with no process ever spawned.
function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  return child;
}

// The kill seam: records every (pid, signal) a holder sends, so "only the holder's OWN child" is provable.
function signalSeam(onSignal) {
  const signals = [];
  return { signals, signalProcess: (pid, signal) => { signals.push([pid, signal]); if (onSignal) onSignal(pid, signal); return true; } };
}

test('the check-in interval is a deliberate 15 s, so the real bound on a waiting verify is cap + interval', () => {
  assert.equal(wrapper.BACKGROUND_CHECK_INTERVAL_MS, 15_000, 'the interval is a chosen constant, never an accident of the implementation');
  assert.equal(wrapper.BACKGROUND_STOP_GRACE_MS, 30_000, 'the bounded child-stop grace is a chosen constant too');
  assert.equal(CAP + wrapper.BACKGROUND_CHECK_INTERVAL_MS, 1_815_000, 'worst-case verify wait = the 30 min cap + one interval');
  assert.equal(wrapper.BACKGROUND_CHECK_INTERVAL_MS * 100 < CAP, true, 'the interval adds under 1% over the cap, so the cap stays the number a verify feels');
});

test('a granted background holder sees its intent at the next check-in, stops its OWN child and reports the coded admission outcome', async () => {
  const dir = '/wpv4-broker-dir';
  const child = fakeChild(4242);
  const stopped = [];
  const intent = { tenantId: 't-nightly', ageMs: CAP + 1, capMs: CAP };
  await assert.rejects(
    wrapper.runBackgroundCheckIn({
      dir, tenantId: 't-nightly', phase: 'nightly-browser-release',
      childResult: new Promise(() => {}), // the child never finishes by itself -- the check-in must yield
      getChild: () => child,
      readIntent: (d, tenantId, opts) => {
        assert.equal(d, dir, 'the holder reads the BROKER OWN directory, never the holder artifacts');
        assert.equal(tenantId, 't-nightly');
        assert.equal(opts.consume, true, 'the holder consumes its own intent exactly once (readBackgroundYield)');
        return intent;
      },
      stopChild: (c, o) => { stopped.push([c, o]); return Promise.resolve({ stopped: true, reason: 'test' }); },
      intervalMs: 5, enabled: true,
    }),
    (error) => {
      assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_YIELDED', 'the coded admission outcome, never a test failure');
      assert.equal(isAdmissionError(error), true, 'the wrapper CLI maps it to ADMISSION_EXIT_CODE');
      assert.equal(ADMISSION_EXIT_CODE, 3, '...which is exit 3 -> the nightly receipt INCONCLUSIVE');
      assert.equal(error.details.reason, 'background-residency-cap');
      assert.equal(error.details.capMs, CAP);
      return true;
    },
  );
  assert.equal(stopped.length, 1, 'exactly one stop, and only after the intent was read');
  assert.equal(stopped[0][0], child, 'the stop seam is handed the holder OWN child object -- never another process');
});

test('no intent means no behaviour change -- the child own result passes straight through', async () => {
  let stops = 0;
  const result = await wrapper.runBackgroundCheckIn({
    dir: '/wpv4-empty', tenantId: 't', childResult: Promise.resolve({ code: 0, signal: null }),
    getChild: () => fakeChild(4243), readIntent: () => null,
    stopChild: () => { stops += 1; return Promise.resolve({ stopped: true }); },
    intervalMs: 5, enabled: true,
  });
  assert.deepEqual(result, { code: 0, signal: null }, 'an un-yielded phase reports the child own result unchanged');
  assert.equal(stops, 0, 'nothing is ever stopped without an intent');
});

test('a disabled check-in (foreground holder, or LAND_BROKER_PRIORITY=0) never reads an intent at all', async () => {
  let reads = 0;
  const common = {
    dir: '/x', tenantId: 't', childResult: Promise.resolve({ code: 0 }),
    getChild: () => null, readIntent: () => { reads += 1; return { ageMs: 1, capMs: 1 }; },
    stopChild: () => Promise.resolve({ stopped: true }), intervalMs: 1,
  };
  assert.deepEqual(await wrapper.runBackgroundCheckIn({ ...common, enabled: false }), { code: 0 }, 'a disabled check-in is a pure pass-through');
  assert.equal(reads, 0, 'with the check-in off not even one probe is made');
  assert.equal(wrapper.isBackgroundHolder({ CTM_TEST_SLOT_BACKGROUND: '1' }), true, 'the flag the wrapper stamps');
  assert.equal(wrapper.isBackgroundHolder({ CTM_TEST_SLOT_BACKGROUND: 'true' }), false, 'only the literal 1 marks a background holder');
  assert.equal(wrapper.isBackgroundHolder({}), false, 'unset is foreground');
});

test('the stop is SIGTERM, then a bounded wait, then a SIGKILL backstop -- and every signal goes to the holder OWN child group', async () => {
 // (a) a child that honours SIGTERM: ONE signal, then stopped.
  const polite = fakeChild(5150);
  const a = signalSeam(() => setTimeout(() => { polite.exitCode = 0; polite.emit('exit', 0); }, 5));
  assert.deepEqual(await wrapper.stopOwnChild(polite, { graceMs: 100, signalProcess: a.signalProcess }), { stopped: true, reason: 'sigterm' });
  assert.deepEqual(a.signals, [[-5150, 'SIGTERM']], 'exactly one SIGTERM, to the child own process group (-pid), and nothing else');

 // (b) a child that IGNORES SIGTERM: the bounded wait expires, then SIGKILL, then it stops.
  const stubborn = fakeChild(5151);
  const b = signalSeam((pid, signal) => { if (signal === 'SIGKILL') { stubborn.exitCode = 0; stubborn.emit('exit', 0); } });
  assert.deepEqual(await wrapper.stopOwnChild(stubborn, { graceMs: 20, signalProcess: b.signalProcess }), { stopped: true, reason: 'sigkill' });
  assert.deepEqual(b.signals, [[-5151, 'SIGTERM'], [-5151, 'SIGKILL']], 'SIGTERM, then (after the bounded grace) SIGKILL -- both to the SAME own-child group');

 // (c) a child that ignores BOTH: two bounded waits, then stopped:false -- and still only its own group.
  const deaf = fakeChild(5152);
  const c = signalSeam();
  assert.deepEqual(await wrapper.stopOwnChild(deaf, { graceMs: 20, signalProcess: c.signalProcess }), { stopped: false, reason: 'unstopped' });
  assert.deepEqual(c.signals, [[-5152, 'SIGTERM'], [-5152, 'SIGKILL']], 'the kill seam saw only the holder own child, never any other process');
});

// The SETTLE RACE the tests above never exercise. The earlier tests STUB `stopChild`, so
// nothing there ever lets the child run into the stop -- and it is exactly the real stop that creates
// the race. A cooperative yield SIGTERMs the holder's OWN child (stopOwnChild), so the child exits
// BECAUSE we stopped it: its own result resolves in the same tick as the stop chain, and on the
// shipped code the child's own exit code won `settle` -- a stopped render was reported as rc 1 (a
// `rendering-non-soak` FAIL at tools/nightly-gate.sh:418) instead of the coded yield (exit 3 ->
// INCONCLUSIVE). Driven here through the REAL reader/stop/wait pair; only the kill syscall is stubbed,
// so no process is ever signalled and no real pid is ever named.
test('a yield that stops the child wins the settle race -- the coded admission outcome is reported, never the stopped child\'s own exit code', async () => {
  const child = fakeChild(5250);
 // The child's own result, resolved from its REAL 'exit' event -- the shape
 // spawnDetachedWithSignalForwarding hands the wrapper, whose listener is attached BEFORE the
 // check-in's own waiter (stopOwnChild -> waitForChildExit attaches later). A child that catches
 // SIGTERM and exits 1 is exactly tools/test-browser-release.js under a cooperative yield.
  const childResult = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal, error: null }));
  });
  const signals = [];
  const stopChild = (c, { graceMs }) => wrapper.stopOwnChild(c, {
    graceMs,
    signalProcess: (pid, signal) => {
      signals.push([pid, signal]);
 // SIGTERM lands; the child tears down and exits a moment later, on its OWN microtask (it is
 // alive when the intent is read, so this is a genuine stop, never an already-exited child).
      if (signal === 'SIGTERM') queueMicrotask(() => { child.exitCode = 1; child.signalCode = null; child.emit('exit', 1, null); });
      return true;
    },
  });
  const outcome = await wrapper.runBackgroundCheckIn({
    dir: '/wp40-race', tenantId: 't-nightly', phase: 'nightly-browser-release',
    childResult, getChild: () => child,
    readIntent: () => ({ tenantId: 't-nightly', ageMs: CAP + 99_000, capMs: CAP }),
    stopChild, intervalMs: 5, enabled: true, graceMs: 1_000,
  }).then((value) => ({ kind: 'resolved', value }), (error) => ({ kind: 'rejected', error }));
  assert.equal(outcome.kind, 'rejected', `a cooperative yield must report the coded admission outcome, never the stopped child's own exit code; got ${JSON.stringify(outcome)}`);
  assert.equal(isAdmissionError(outcome.error), true, 'the coded admission outcome, so the wrapper CLI maps it to exit 3');
  assert.equal(outcome.error.code, 'TEST_RESOURCE_ADMISSION_YIELDED');
  assert.equal(outcome.error.details.reason, 'background-residency-cap');
  assert.deepEqual(signals, [[-5250, 'SIGTERM']], 'the holder still stopped exactly its OWN child group, exactly once');
});

test('with no yield the SAME real stop path is untouched -- a genuine nonzero child exit is still reported as its own code', async () => {
  const outcome = await wrapper.runBackgroundCheckIn({
    dir: '/wp40-no-yield', tenantId: 't', phase: 'nightly-browser-release',
    childResult: Promise.resolve({ code: 1, signal: null, error: null }),
    getChild: () => fakeChild(5251), readIntent: () => null,
    stopChild: () => { throw new Error('no intent -> nothing is ever stopped'); },
    intervalMs: 5, enabled: true, graceMs: 1_000,
  });
  assert.deepEqual(outcome, { code: 1, signal: null, error: null }, 'a real failure is never laundered by this fix');
});

test('main() wires the check-in to the background flag, and a yielded phase is the coded ADMISSION outcome (exit 3), never a render failure', async (t) => {
  const previousExit = process.exitCode;
  t.after(() => { process.exitCode = previousExit; });
  const base = { ...process.env };
  delete base.NODE_TEST_CONTEXT;
  const argv = (dir) => ['--slot-dir', dir, '--phase', 'nightly-browser-release', '--exclusive', 'browser', '--max', '1', '--', 'node', '-e', ''];

 // (a) the nightly's own world: a granted background holder yields at its next check-in.
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = fakeChild(6001);
  const stopped = [];
 // A child that would finish on its own after 3 s: long past the 5 ms check-in, so the yield wins the
 // race -- and a broken check-in FAILS the assertion in 3 s instead of hanging the file forever.
  let childTimer = null;
  const childResult = new Promise((resolve) => { childTimer = setTimeout(() => resolve({ code: 0, signal: null, error: null }), 3_000); });
  t.after(() => clearTimeout(childTimer));
  await assert.rejects(
    wrapper.main(argv(dir), {
      env: { ...base, CTM_TEST_SLOT_BACKGROUND: '1' },
      spawnDetached: async (command, args, opts) => { opts.onSpawn(child); return childResult; },
      checkIn: {
        readYieldIntent: () => ({ tenantId: 't', ageMs: CAP + 1, capMs: CAP }),
        stopChild: (c) => { stopped.push(c); return Promise.resolve({ stopped: true, reason: 'test' }); },
        intervalMs: 5, graceMs: 5,
      },
    }),
    (error) => { assert.equal(isAdmissionError(error), true, 'the coded admission error reaches main()\'s caller'); assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_YIELDED'); return true; },
  );
  assert.equal(stopped.length, 1, 'main() stopped exactly the child it spawned');
  assert.equal(stopped[0], child, 'and it was the very object onSpawn handed it -- no other process');

 // (b) control: the SAME world with the ONE switch off never checks in; the child own result stands.
  const offDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(offDir, { recursive: true, force: true }));
  process.exitCode = previousExit;
  await wrapper.main(argv(offDir), {
    env: { ...base, CTM_TEST_SLOT_BACKGROUND: '1', LAND_BROKER_PRIORITY: '0' },
    spawnDetached: async (command, args, opts) => { opts.onSpawn(fakeChild(6002)); return { code: 0, signal: null, error: null }; },
    checkIn: {
      readYieldIntent: () => { throw new Error('the switch off must never read an intent'); },
      stopChild: () => { throw new Error('the switch off must never stop anything'); },
      intervalMs: 5, graceMs: 5,
    },
  });
  assert.equal(process.exitCode, 0, 'with LAND_BROKER_PRIORITY=0 the phase is bit-for-bit unchanged');

 // (c) control: a FOREGROUND holder (no flag) never checks in either.
  const fgDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(fgDir, { recursive: true, force: true }));
  process.exitCode = previousExit;
  await wrapper.main(argv(fgDir), {
    env: { ...base },
    spawnDetached: async (command, args, opts) => { opts.onSpawn(fakeChild(6003)); return { code: 0, signal: null, error: null }; },
    checkIn: {
      readYieldIntent: () => { throw new Error('a foreground holder never reads an intent'); },
      stopChild: () => { throw new Error('a foreground holder never stops anything'); },
      intervalMs: 5, graceMs: 5,
    },
  });
  assert.equal(process.exitCode, 0, 'a foreground phase is unchanged (no intent, no yield)');
});

// The nightly's verdict decision, EXTRACTED from the shipped script and driven directly -- so the test
// asserts the night's RECORDED outcome instead of only reading nightly-gate.sh's text.
function runNightlyVerdict(cleanup, gate, render) {
  const script = fs.readFileSync(binScript('nightly-gate.sh', __dirname), 'utf8');
  const start = script.indexOf('nightly_verdict()');
  assert.ok(start >= 0, 'the nightly still keeps its verdict decision in ONE function');
  const end = script.indexOf('\n}', start);
  assert.ok(end > start, 'the verdict function has a closing brace');
  const fn = script.slice(start, end + 2);
  return execFileSync('bash', ['-c', `${fn}\nnightly_verdict "$@"`, 'nightly-verdict', String(cleanup), String(gate), String(render)], { encoding: 'utf8' }).trim();
}

test('a refused-and-yielded nightly is RECORDED INCONCLUSIVE ("retry later") -- never a false FAIL', () => {
  assert.equal(runNightlyVerdict(0, 0, 3), 'INCONCLUSIVE', 'the render yielded its lease to a waiting verify: the night is retried, not failed');
  assert.equal(runNightlyVerdict(0, 3, 0), 'INCONCLUSIVE', 'the node gate aborted on host admission');
  assert.equal(runNightlyVerdict(0, 3, 3), 'INCONCLUSIVE', 'both phases yielded');
  assert.equal(runNightlyVerdict(0, 0, 0), 'PASS', 'a real pass is still a pass');
  assert.equal(runNightlyVerdict(0, 0, 'not-run'), 'PASS', 'the fast tier runs no render phase at all');
  assert.equal(runNightlyVerdict(0, 1, 0), 'FAIL', 'a genuine node-gate failure is still FAIL');
  assert.equal(runNightlyVerdict(0, 0, 1), 'FAIL', 'a genuine render failure is still FAIL');
  assert.equal(runNightlyVerdict(0, 1, 3), 'FAIL', 'a real failure is never laundered by a render yield');
  assert.equal(runNightlyVerdict(1, 0, 0), 'FAIL', 'a failed worktree cleanup is still FAIL');
});
