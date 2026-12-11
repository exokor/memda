'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');



// Owner-file ENOENT is not evidence that the physical claim directory vanished.
// All paths below belong to one private fixture; only filesystem observations
// are fault-injected, never the broker's release or accounting methods.
for (const kind of ['slot', 'token']) {
  async function fixture(t, options = {}) {
    const dir = makeTmp.makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wrapped = Object.create(fs);
    const broker = new S.HostSlotBroker({ dir, capacity: 2, fs: wrapped,
      kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(),
      owner: { pid: 9701, worktree: '/claim-absence' } });
    const lease = await broker.acquire({ exclusive: 'platform-service',
      resource: { cpuSlots: options.twoSlots ? 2 : 1, memoryBytes: 100 } });
    const claim = kind === 'slot' ? path.join(dir, String(lease.slots[0]))
      : path.join(dir, 'tokens', 'platform-service');
    const stamp = path.join(claim, 'owner.json');
    return { dir, wrapped, broker, lease, claim, stamp, original: fs.readFileSync(stamp) };
  }

  test(`physical ${kind} release retains a nonempty unstamped claim and retries the same lease`, async (t) => {
    const { dir, broker, lease, claim, stamp, original } = await fixture(t, { twoSlots: kind === 'slot' });
    const payload = path.join(claim, 'unclassified-payload');
    fs.writeFileSync(payload, 'retain until authority is restored');
    fs.unlinkSync(stamp);
    assert.equal(lease.release(), false);
    assert.equal(broker.held(), kind === 'slot' ? 1 : 0);
    assert.equal(broker._pendingReleases.size, 1);
    const retainedRelease = [...broker._pendingReleases][0];
    assert.equal(typeof retainedRelease, 'function');
    if (kind === 'slot') assert.equal(broker._heldSlots.get(lease.slots[0]), retainedRelease);
    assert.equal(fs.readFileSync(payload, 'utf8'), 'retain until authority is restored');
    if (kind === 'slot') {
      assert.equal(fs.existsSync(path.join(dir, String(lease.slots[1]))), false,
        'uncertainty in one slot must not retain another releasable slot');
      assert.equal(fs.existsSync(path.join(dir, 'tokens', 'platform-service')), true,
        'the token remains pending until every slot is released');
    }
    assert.equal(broker.releaseAll(), false, 'the same unresolved release stays registered');
    assert.equal([...broker._pendingReleases][0], retainedRelease);
    assert.equal(fs.readFileSync(payload, 'utf8'), 'retain until authority is restored');
 // Remove our fixture payload explicitly BEFORE restoring exact authority;
 // the positive teardown must not silently delete supposedly foreign data.
    fs.unlinkSync(payload);
    fs.writeFileSync(stamp, original);
    assert.equal(lease.release(), true);
    assert.equal(broker.held(), 0);
    assert.equal(broker._pendingReleases.size, 0);
    assert.equal(fs.existsSync(claim), false);
    assert.equal(lease.release(), true, 'completion remains idempotent');
  });

  test(`physical ${kind} release accepts positive directory absence`, async (t) => {
    const { broker, lease, claim } = await fixture(t);
    fs.rmSync(claim, { recursive: true });
    assert.equal(lease.release(), true);
    assert.equal(broker.held(), 0);
    assert.equal(broker._pendingReleases.size, 0);
  });

  test(`physical ${kind} release does not re-read a missing stamp to authorize removal`, async (t) => {
    const { wrapped, broker, lease, claim, stamp, original } = await fixture(t);
    let reads = 0;
    wrapped.readFileSync = (file, ...args) => {
      if (file === stamp) {
        reads += 1;
        const error = new Error('owner-file observation unavailable');
        error.code = 'ENOENT';
        throw error;
      }
      return fs.readFileSync(file, ...args);
    };
    assert.equal(lease.release(), false);
    assert.equal(reads, 1, 'one unavailable observation must not fall through to a removal read');
    const retainedRelease = [...broker._pendingReleases][0];
    assert.equal(typeof retainedRelease, 'function');
    assert.equal(broker.releaseAll(), false, 'persistent read absence remains unresolved on retry');
    assert.equal(reads, 2, 'each explicit attempt gets exactly one unavailable owner read');
    assert.deepEqual(fs.readFileSync(stamp), original, 'the actual stored stamp remains untouched');
    assert.equal(fs.existsSync(claim), true);
    assert.equal(broker.held(), kind === 'slot' ? 1 : 0);
    assert.equal(broker._pendingReleases.size, 1);
    assert.equal([...broker._pendingReleases][0], retainedRelease);
    wrapped.readFileSync = fs.readFileSync;
    assert.equal(broker.releaseAll(), true);
    assert.equal(broker.held(), 0);
    assert.equal(broker._pendingReleases.size, 0);
  });

  for (const errorKind of ['EACCES', 'EPERM', 'EIO', 'missing-code', 'throwing-code']) {
    test(`physical ${kind} release retains accounting when directory observation is ${errorKind}`, async (t) => {
      const { wrapped, broker, lease, claim, stamp, original } = await fixture(t);
      fs.unlinkSync(stamp);
      let stats = 0;
      let codeReads = 0;
      wrapped.lstatSync = (file, ...args) => {
        if (file !== claim) return fs.lstatSync(file, ...args);
        stats += 1;
        const error = new Error('directory observation unavailable');
        if (errorKind === 'throwing-code') {
          Object.defineProperty(error, 'code', { get() { codeReads += 1; throw new Error('unreadable code'); } });
        } else if (errorKind !== 'missing-code') error.code = errorKind;
        throw error;
      };
      assert.equal(lease.release(), false, 'unknown directory state cannot complete release');
      assert.equal(stats, 1);
      assert.equal(codeReads, errorKind === 'throwing-code' ? 1 : 0);
      assert.equal(broker.held(), kind === 'slot' ? 1 : 0);
      assert.equal(broker._pendingReleases.size, 1);
      assert.equal(fs.existsSync(claim), true);
      wrapped.lstatSync = fs.lstatSync;
      fs.writeFileSync(stamp, original);
      assert.equal(broker.releaseAll(), true);
      assert.equal(broker.held(), 0);
      assert.equal(broker._pendingReleases.size, 0);
    });
  }

  test(`physical ${kind} release adds no absence probe to a normal stamped claim`, async (t) => {
    const { wrapped, broker, lease, claim } = await fixture(t);
    let stats = 0;
    wrapped.lstatSync = (file, ...args) => {
      if (file === claim) stats += 1;
      return fs.lstatSync(file, ...args);
    };
    assert.equal(lease.release(), true);
    assert.equal(stats, 0);
    assert.equal(broker.held(), 0);
    assert.equal(broker._pendingReleases.size, 0);
  });
}

test('fair admission: an older waiting tenant receives the next released slot before an incumbent reacquires', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, pollMs: 2, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), kill: makeTmp.alwaysAliveKill() };
  const incumbent = new S.HostSlotBroker({ ...common, owner: { pid: 9801, worktree: '/incumbent' } });
  const waiter = new S.HostSlotBroker({ ...common, owner: { pid: 9802, worktree: '/waiter' } });
  const first = await incumbent.acquire({ phase: 'first' });
  let registered;
  const registeredWaiter = new Promise((resolve) => { registered = resolve; });
  const register = waiter._registerFairRequest.bind(waiter);
  waiter._registerFairRequest = (...args) => { const result = register(...args); registered(); return result; };
  const older = waiter.acquire({ phase: 'waiter' });
  await registeredWaiter;
  first.release();
  const newer = incumbent.acquire({ phase: 'reacquire' });
  const granted = await older;
  assert.equal(granted.owner.pid, 9802);
  granted.release();
  (await newer).release();
});

test('fair policy: a protected large vector drains CPU/RAM while a token-blocked head permits unrelated work', () => {
  const large = { id: 'large', ticket: 1, state: 'REQUESTED', tenantId: 'a', protected: true, resource: { cpuSlots: 3, memoryBytes: 90 } };
  const small = { id: 'small', ticket: 2, state: 'REQUESTED', tenantId: 'b', protected: false, resource: { cpuSlots: 1, memoryBytes: 10 } };
  const common = { requests: [large, small], allocations: {}, limits: { cpuSlots: 4, memoryBytes: 100 }, fits: (item) => item.id === 'small' };
  assert.equal(S.selectRequest({ ...common, eligible: () => true }).id, 'large', 'protected vector retains its turn while capacity is fragmented');
  assert.equal(S.selectRequest({ ...common, eligible: (item) => item.id === 'small' }).id, 'small', 'a token-blocked protected request does not hoard unrelated CPU/RAM');
});

test('fair policy: a token-blocked head does not hide a ready request from its own tenant', () => {
  const blocked = { id: 'blocked', ticket: 1, state: 'REQUESTED', tenantId: 'a', protected: true, resource: { cpuSlots: 1, memoryBytes: 10 } };
  const ready = { id: 'ready', ticket: 2, state: 'REQUESTED', tenantId: 'a', protected: false, resource: { cpuSlots: 1, memoryBytes: 10 } };
  const common = { requests: [blocked, ready], allocations: {}, limits: { cpuSlots: 2, memoryBytes: 20 }, fits: (item) => item.id === 'ready' };
  assert.equal(S.selectRequest({ ...common, eligible: (item) => item.id === 'ready' })?.id, 'ready');
  assert.equal(S.selectRequest({ ...common, fits: () => true, eligible: () => true })?.id, 'blocked', 'the older request regains its turn when its token becomes available');
});

test('fair admission: a blocked platform token does not stall a later port-less request from the same tenant', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 3, memoryBudgetBytes: 100, defaultMemoryBytes: 20, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 };
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 9303, worktree: '/holder' } });
  const waiter = new S.HostSlotBroker({ ...common, owner: { pid: 9304, worktree: '/waiter' } });
  const held = await holder.acquire({ exclusive: 'platform-service' });
  const blockedResource = waiter._resourceRequest({});
  assert.equal(waiter._fairAttempt('blocked', 'blocked', blockedResource, 'platform-service'), null);
  const readyResource = waiter._resourceRequest({ ports: false });
  const ready = waiter._fairAttempt('ready', 'ready', readyResource, null);
  assert.ok(ready, 'the ready request must use free CPU/RAM while its older sibling waits on the token');
  ready.release(); held.release();
  const unblocked = waiter._fairAttempt('blocked', 'blocked', blockedResource, 'platform-service');
  assert.ok(unblocked, 'the older request keeps its place and runs when the token is free');
  unblocked.release();
});

// A tenant
// with a registered plan (HostSlotBroker.registerTenantPlan) whose remaining
// file count is <= SMALL_TENANT_MAX_REMAINING precedes every other tenant --
// after the protected-head bypass guard, before dominant share. Both heads
// below are zero-allocation and would otherwise tie on ticket order (the
// large tenant's earlier ticket would win); size class flips that.
//
// Extended here rather than in a new tests/test-admission-policy.test.js:
// this file already imports and exercises selectRequest() directly (see the
// "fair policy" tests above) -- the file-count ceiling (bin/test-file-count-
// lint.js) prefers extending an existing file over adding a new one for a
// handful of pure-function assertions.
test('a small-remaining tenant is selected ahead of a large tenant\'s next request, both zero-allocation', () => {
  const large = { id: 'a-next', ticket: 1, state: 'REQUESTED', tenantId: 'a', protected: false, remaining: 1800, resource: { cpuSlots: 1, memoryBytes: 1 } };
  const small = { id: 'b-head', ticket: 2, state: 'REQUESTED', tenantId: 'b', protected: false, remaining: 10, resource: { cpuSlots: 1, memoryBytes: 1 } };
  const selected = S.selectRequest({ requests: [large, small], allocations: {}, limits: { cpuSlots: 2, memoryBytes: 2 }, fits: () => true });
  assert.equal(selected.id, 'b-head', 'a small-remaining tenant precedes a large one at the next release, even with an earlier ticket');
});

// The other half: an unregistered/finished tenant (remaining not a finite
// number, e.g. completeWorkUnit already cleared it to 0) stays in the default
// (big) class rather than keeping stale small-class priority.
test('a tenant with no registered plan (remaining undefined) is NOT treated as small', () => {
  const unregistered = { id: 'u', ticket: 1, state: 'REQUESTED', tenantId: 'u-tenant', protected: false, resource: { cpuSlots: 1, memoryBytes: 1 } };
  const small = { id: 's', ticket: 2, state: 'REQUESTED', tenantId: 's-tenant', protected: false, remaining: 1, resource: { cpuSlots: 1, memoryBytes: 1 } };
  const selected = S.selectRequest({ requests: [unregistered, small], allocations: {}, limits: { cpuSlots: 2, memoryBytes: 2 }, fits: () => true });
  assert.equal(selected.id, 's', 'a registered small-remaining tenant still precedes an unregistered one');
});

// The protected-head bypass guard (a large tenant bypassed
// bypassAllowance times is selected unconditionally) runs BEFORE the size
// class -- a small queued tenant must never starve it.
test('a protected (bypass-exhausted) large tenant is still selected unconditionally over a small queued tenant', () => {
  const large = { id: 'large', ticket: 1, state: 'REQUESTED', tenantId: 'a', protected: true, remaining: 1800, resource: { cpuSlots: 3, memoryBytes: 90 } };
  const small = { id: 'small', ticket: 2, state: 'REQUESTED', tenantId: 'b', protected: false, remaining: 5, resource: { cpuSlots: 1, memoryBytes: 1 } };
  const selected = S.selectRequest({ requests: [large, small], allocations: {}, limits: { cpuSlots: 4, memoryBytes: 100 }, fits: () => true, eligible: () => true });
  assert.equal(selected.id, 'large', 'the protected-head bypass guard runs before the size class -- a large bypassed tenant is never starved by small-tenant priority');
});

test('capacityFor -- port-bearing stays this.capacity (MAX_PORT_SLOTS-clamped); port-less grows to availableParallelism()', () => {
  const dir = makeTmp.makeTmpDir();
  try {
    const broker = new S.HostSlotBroker({ dir, capacity: 14, availableParallelism: () => 20, kill: makeTmp.alwaysAliveKill() });
    assert.equal(broker.capacityFor({ ports: true }), 14);
    assert.equal(broker.capacityFor({}), 14, 'an unclassified vector (no ports field) stays port-bearing');
    assert.equal(broker.capacityFor({ ports: false }), 20);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('registerTenantPlan stamps `remaining` onto queued rows; completeWorkUnit decrements and clears the class at 0', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, worktree: '/plan', tenantId: 'plan-tenant' } });
  const held = await broker.acquire({ phase: 'occupy' }); // capacity 1 free after this
  const request = broker._resourceRequest({});
  assert.equal(broker.registerTenantPlan({ tenantId: 'plan-tenant', remainingFiles: 3 }), true);
  assert.equal(broker._registerFairRequest('queued-row', 'wait', request, null), true);
  let queue = S.readQueue(dir);
  assert.equal(queue.requests.find((item) => item.id === 'queued-row').remaining, 3, 'a row created after registerTenantPlan is stamped with the registered remaining count');

  assert.equal(broker.completeWorkUnit({ tenantId: 'plan-tenant', count: 1 }), true);
  queue = S.readQueue(dir);
  assert.equal(queue.tenants['plan-tenant'].remaining, 2);
  assert.equal(queue.requests.find((item) => item.id === 'queued-row').remaining, 2, 'an existing row is re-stamped on completeWorkUnit too');

  assert.equal(broker.completeWorkUnit({ tenantId: 'plan-tenant', count: 5 }), true, 'floors at 0 rather than going negative');
  queue = S.readQueue(dir);
  assert.equal(queue.tenants['plan-tenant'], undefined, '0 clears the tenant plan entry');
  assert.equal(queue.requests.find((item) => item.id === 'queued-row').remaining, null, 'a cleared plan un-stamps its rows back to the default (big) class');

  assert.equal(broker.completeWorkUnit({ tenantId: 'unregistered-tenant', count: 1 }), false, 'completing an unregistered tenant is a no-op, not an error');
  broker._cancelQueuedRequest('queued-row', 'wait', request);
  held.release();
});

// Concurrent phases share a tenant and run, but each broker owns its own
// advisory contribution. These are real queue transactions with modeled PIDs.
test('producer plans aggregate concurrent phases without replacing a sibling', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = { pid: process.pid, ppid: process.ppid, tenantId: 'cohort', runId: 'same-gate' };
  const first = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner });
  const second = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner });
  const request = first._resourceRequest({});
  assert.equal(first.registerTenantPlan({ tenantId: 'cohort', remainingFiles: 40 }), true);
  assert.equal(first._registerFairRequest('first-row', 'first', request, null), true);
  assert.equal(second.registerTenantPlan({ tenantId: 'cohort', remainingFiles: 3 }), true);
  assert.equal(second._registerFairRequest('second-row', 'second', request, null), true);
  const remaining = () => {
    const queue = S.readQueue(dir);
    const total = queue.tenants.cohort?.remaining ?? null;
    assert.ok(queue.requests.every((row) => row.remaining === total));
    return total;
  };
  assert.equal(remaining(), 43, 'a short phase cannot replace its large sibling');
  assert.equal(first.registerTenantPlan({ tenantId: 'cohort', remainingFiles: 35 }), true);
  assert.equal(remaining(), 38, 're-registering replaces only the same producer contribution');
  assert.equal(second.completeWorkUnit({ tenantId: 'cohort', count: 3 }), true);
  assert.equal(remaining(), 35, 'finishing one producer leaves the other contribution intact');
  assert.equal(second.completeWorkUnit({ tenantId: 'cohort' }), false, 'a drained producer cannot debit its sibling');
  assert.equal(remaining(), 35);
  assert.equal(first.completeWorkUnit({ tenantId: 'cohort', count: 35 }), true);
  assert.equal(remaining(), null);
});

test('unregistered and previously drained producers cannot consume a later plan', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = { pid: process.pid, ppid: process.ppid, tenantId: 'cohort', runId: 'same-gate' };
  const old = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner });
  const current = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner });
  const unregistered = new S.HostSlotBroker({ dir, kill: makeTmp.alwaysAliveKill(), owner });
  assert.equal(old.registerTenantPlan({ tenantId: 'cohort', remainingFiles: 1 }), true);
  assert.equal(old.completeWorkUnit({ tenantId: 'cohort' }), true);
  assert.equal(current.registerTenantPlan({ tenantId: 'cohort', remainingFiles: 4 }), true);
  assert.equal(old.completeWorkUnit({ tenantId: 'cohort' }), false);
  assert.equal(unregistered.completeWorkUnit({ tenantId: 'cohort' }), false);
  assert.equal(S.readQueue(dir).tenants.cohort.remaining, 4);
  assert.equal(current.completeWorkUnit({ tenantId: 'cohort', count: 4 }), true);
  assert.equal(S.readQueue(dir).tenants.cohort, undefined);
});

// A runner that crashes before
// completing its plan leaves queue.tenants[tenantId] stamped forever -- a
// LATER run reusing that tenantId would inherit a stale `remaining` until it
// re-registers. Pruned during the existing dead-row scan every fair-admission
// transaction already performs, but only once the plan is older than
// TENANT_PLAN_GRACE_MS -- registerTenantPlan() and a tenant's first acquire()
// are two separate lock transactions, and a poll landing in that gap must
// never delete a plan that simply has not made its first request yet.
test('a stale tenant plan (no live rows/slots, past grace) is pruned; a fresh plan survives the grace window', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  const broker = new S.HostSlotBroker({ dir, capacity: 2, now: () => now, kill: makeTmp.killWithDead(new Set([9999])), owner: { pid: process.pid, ppid: process.ppid, worktree: '/f2', tenantId: 'live-tenant' } });
  assert.equal(broker.registerTenantPlan({ tenantId: 'dead-tenant', remainingFiles: 5 }), true);
 // Simulate the crashed runner's own row: it queued a REQUESTED row under
 // pid 9999 (dead per the injected kill hook), then the process died before
 // completing or re-polling.
  let queue = S.readQueue(dir);
  queue.requests.push(makeTmp.scoped({ id: 'dead-row', ticket: queue.nextTicket++, state: 'REQUESTED', tenantId: 'dead-tenant', runId: 'r', pid: 9999, resource: broker._resourceRequest({}), exclusive: null, bypasses: 0, bypassAllowance: 2, protected: false, remaining: 5 }));
  S.writeQueue(dir, queue);

  const request = broker._resourceRequest({});
 // Still within the grace window: even though the crashed row is already
 // reclaimed as dead, the recently-registered plan must survive.
  assert.equal(broker._registerFairRequest('own-row', 'wait', request, null), true);
  queue = S.readQueue(dir);
  assert.equal(queue.requests.some((item) => item.id === 'dead-row'), false, 'the dead pid\'s row is reclaimed as usual');
  assert.ok(queue.tenants['dead-tenant'], 'the plan survives inside the grace window even with its only row already dead');

  now = 10_000;
  assert.equal(broker._registerFairRequest('own-row', 'wait', request, null), true);
  queue = S.readQueue(dir);
  assert.equal(queue.tenants['dead-tenant'], undefined, 'past the grace period, with no live row or slot, the stale plan is pruned');

  broker._cancelQueuedRequest('own-row', 'wait', request);
});

test('fair admission: queue persistence failure after a physical claim rolls back slots, RAM, and token', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (String(to).endsWith('.admission-queue.json')) { const error = new Error('disk full'); error.code = 'ENOSPC'; throw error; }
    return fs.renameSync(from, to);
  };
  const broker = new S.HostSlotBroker({ dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 50, fs: wrapped, kill: makeTmp.alwaysAliveKill() });
  await assert.rejects(broker.acquire({ exclusive: 'platform-service', resource: { cpuSlots: 2, memoryBytes: 100 } }), /disk full/);
  assert.equal(broker.held(), 0);
  assert.equal(fs.readdirSync(dir).filter((entry) => /^\d+$/.test(entry)).length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'tokens', 'platform-service')), false);
});

test('lease identity: stale same-pid same-clock release cannot remove a replacement claim', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, now: () => 0, kill: makeTmp.alwaysAliveKill(), fairAdmission: false, owner: { pid: 9901, worktree: '/same' } };
  const firstBroker = new S.HostSlotBroker(common);
  const first = await firstBroker.acquire();
  assert.equal(firstBroker._verifiedRemove(path.join(dir, String(first.slot)), first.records[0].record), true);
  const replacementBroker = new S.HostSlotBroker(common);
  const replacement = await replacementBroker.acquire();
  assert.notEqual(first.records[0].record.requestId, replacement.records[0].record.requestId);
  first.release();
  assert.equal(fs.existsSync(path.join(dir, String(replacement.slot), 'owner.json')), true);
  replacement.release();
});

test('fair admission: cancellation racing an occupied admission lock is removed by the next lock holder', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), owner: { pid: 9911, worktree: '/cancel' } };
  const broker = new S.HostSlotBroker(common);
  const request = broker._resourceRequest();
  broker._registerFairRequest('cancel-me', 'queued', request, null);
  const holder = new S.HostSlotBroker({ ...common, owner: { pid: 9912, worktree: '/holder' } });
  const lock = holder._claimDir(path.join(dir, '.admission'), holder._ownerSnapshot('hold', request));
  broker._cancelQueuedRequest('cancel-me', 'queued', request);
  assert.equal(fs.existsSync(path.join(dir, '.admission-cancel-cancel-me')), true);
  holder._verifiedRemove(path.join(dir, '.admission'), lock);
  const lease = await new S.HostSlotBroker(common).acquire({ phase: 'reconcile' });
  lease.release();
  const queue = makeTmp.readQueueFile(dir);
  assert.equal(queue.requests.some((item) => item.id === 'cancel-me'), false);
});

test('fair admission: acquireUpTo growth yields to an already queued tenant', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 2, pollMs: 2, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), kill: makeTmp.alwaysAliveKill() };
  const a = new S.HostSlotBroker({ ...common, owner: { pid: 9921, worktree: '/a' } });
  const b = new S.HostSlotBroker({ ...common, owner: { pid: 9922, worktree: '/b' } });
  const held = await a.acquire();
  let registered; const ready = new Promise((resolve) => { registered = resolve; });
  const register = b._registerFairRequest.bind(b); b._registerFairRequest = (...args) => { const value = register(...args); registered(); return value; };
  const waiting = b.acquire(); await ready;
  const growth = a.acquireUpTo(2);
  const winner = await waiting;
  assert.equal(winner.owner.pid, 9922);
  winner.release(); held.release(); (await growth).release();
  const queue = makeTmp.readQueueFile(dir);
  assert.equal(queue.requests.some((item) => item.state === 'REQUESTED' && item.tenantId === a.tenantId), false, 'optional growth must not leave an abandoned live-pid request');
  const c = new S.HostSlotBroker({ ...common, owner: { pid: 9923, worktree: '/c' } });
  (await c.acquire()).release();
});

test('fair admission: bound recovery drops dead REQUESTED and physically absent RUNNING rows', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dead = Array.from({ length: 128 }, (_, i) => makeTmp.scoped({ id: `dead-${i}`, ticket: i + 1, state: i % 2 ? 'RUNNING' : 'REQUESTED', tenantId: 'dead', runId: 'dead-run', pid: 99999, resource: { cpuSlots: 1, memoryBytes: 1 }, exclusive: null, bypasses: 0, bypassAllowance: 2, protected: false }));
  S.writeQueue(dir, { version: 1, nextTicket: 129, requests: dead });
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 10, defaultMemoryBytes: 1, kill: makeTmp.killWithDead(new Set([99999])) });
  const lease = await broker.acquire(); lease.release();
  const queue = makeTmp.readQueueFile(dir);
  assert.equal(queue.requests.some((item) => item.id.startsWith('dead-')), false);
});

test('fair admission: dead exclusive-token holder is reaped before public acquire selection', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenDir = path.join(dir, 'tokens', 'platform-service'); fs.mkdirSync(tokenDir, { recursive: true });
  fs.writeFileSync(path.join(tokenDir, 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 9930, since: new Date().toISOString(), resource: { memoryBytes: 1 } })));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 10, defaultMemoryBytes: 1, kill: makeTmp.killWithDead(new Set([9930])) });
  const lease = await broker.acquire({ exclusive: 'platform-service' });
  assert.equal(lease.exclusive.name, 'platform-service'); lease.release();
});

test('fair admission: malformed persisted queue fails closed before token path evaluation', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  S.writeQueue(dir, { version: 1, nextTicket: 2, requests: [{ id: 'bad', ticket: 1, state: 'REQUESTED', tenantId: '__proto__', runId: 'r', pid: 1, resource: { cpuSlots: 1, memoryBytes: 1 }, exclusive: '../../escape', bypasses: 0, bypassAllowance: 1, protected: false }] });
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 10, defaultMemoryBytes: 1 });
  await assert.rejects(broker.acquire(), { code: 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT' });
});

test('queue allocation preserves zero-memory physical slot portions', () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir, '0'), { recursive: true });
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 9951, tenantId: 'zero', resource: { memoryBytes: 0 }, since: new Date().toISOString() })));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, defaultMemoryBytes: 9, kill: makeTmp.alwaysAliveKill() });
  assert.equal(broker._queueAllocations().zero.memoryBytes, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fair admission: per-tenant pending cap leaves queue space for a peer', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 2, pollMs: 2, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), kill: makeTmp.alwaysAliveKill() };
  const blocker = new S.HostSlotBroker({ ...common, owner: { pid: 9960, worktree: '/block' } });
  const held = await blocker.acquire({ resource: { cpuSlots: 2, memoryBytes: 2 } });
  const controllers = Array.from({ length: 3 }, () => new AbortController());
  const as = controllers.map((controller, index) => new S.HostSlotBroker({ ...common, owner: { pid: 9961 + index, worktree: '/a' } }).acquire({ signal: controller.signal }));
  const peerController = new AbortController();
  const b = new S.HostSlotBroker({ ...common, owner: { pid: 9970, worktree: '/b' } });
  const peer = b.acquire({ signal: peerController.signal });
  await Promise.resolve(); await Promise.resolve();
  const queued = makeTmp.readQueueFile(dir).requests;
  assert.ok(queued.filter((item) => item.tenantId === b.tenantId).length >= 1);
  assert.ok(queued.filter((item) => item.tenantId !== b.tenantId && item.tenantId !== blocker.tenantId).length <= 2);
  held.release();
  const lease = await peer; assert.equal(lease.owner.pid, 9970); lease.release();
  for (const controller of controllers) controller.abort();
  await Promise.allSettled([...as, peer]); peerController.abort();
});

test('registry descendant state retains a finished root with a live detached group', () => {
  const dir = makeTmp.makeTmpDir(); const registry = path.join(dir, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ generation: 'g', ownerPid: 1, children: [{ state: 'finished', pid: 10, detached: true, pgid: 20 }] }));
  const kill = (pid) => { if (pid === 10) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } if (pid === -20) return true; };
  assert.equal(S.descendantState({ path: registry, generation: 'g', ownerPid: 1 }, { kill }), 'LIVE');
  assert.equal(S.descendantState({ path: registry, generation: 'g', ownerPid: 2 }, { kill }), 'UNKNOWN');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a finished group leader whose PID is alive again is a reused PID, never our group', () => {
  const dir = makeTmp.makeTmpDir(); const registry = path.join(dir, 'registry.json');
  const child = { state: 'finished', pid: 3615, detached: true, pgid: 3615 };
  fs.writeFileSync(registry, JSON.stringify({ generation: 'g', ownerPid: 1, children: [child] }));
  const descriptor = { path: registry, generation: 'g', ownerPid: 1 };
  try {
    const reused = (pid) => { if (pid === 3615 || pid === -3615) return true; };
    assert.equal(S.descendantState(descriptor, { kill: reused }), 'DEAD');
    const survivors = (pid) => { if (pid === 3615) throw makeTmp.esrch(); if (pid === -3615) return true; };
    assert.equal(S.descendantState(descriptor, { kill: survivors }), 'LIVE');
    const gone = () => { throw makeTmp.esrch(); };
    assert.equal(S.descendantState(descriptor, { kill: gone }), 'DEAD');
    const eperm = (pid) => { if (pid === 3615) { const error = new Error('no'); error.code = 'EPERM'; throw error; } if (pid === -3615) return true; };
    assert.equal(S.descendantState(descriptor, { kill: eperm }), 'DEAD');
    assert.equal(S.recordedGroupReused(child, { kill: reused }), true);
    assert.equal(S.recordedGroupReused(child, { kill: survivors }), false);
    assert.equal(S.recordedGroupReused(child, { kill: gone }), false);
    assert.equal(S.recordedGroupReused(child, { kill: eperm }), true);
    assert.equal(S.recordedGroupReused({ ...child, state: 'running' }, { kill: reused }), false);
    assert.equal(S.recordedGroupReused({ ...child, pgid: 99 }, { kill: reused }), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('status reports real token contention and treats legacy memory as unknown', () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir, '0')); fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: process.pid, resource: { memoryBytes: -1 } })));
  fs.mkdirSync(path.join(dir, 'tokens', 'platform-service'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tokens', 'platform-service', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: process.pid })));
  fs.mkdirSync(path.join(dir, 'tokens', 'package-network'), { recursive: true }); fs.writeFileSync(path.join(dir, 'tokens', 'package-network', 'owner.json'), '{bad');
  S.writeQueue(dir, { version: 1, nextTicket: 2, requests: [{ id: 'q', ticket: 1, state: 'REQUESTED', tenantId: 't', runId: 'r', pid: process.pid, resource: { cpuSlots: 1, memoryBytes: 1 }, exclusive: 'platform-service', bypasses: 0, bypassAllowance: 1, protected: false }] });
  const status = S.HostSlotBroker.status(dir, { capacity: 2, memoryBudgetBytes: 10 });
  assert.equal(status.queue.requests[0].reason, 'TOKEN_BUSY');
  assert.equal(status.available.memoryBytes, null);
  assert.ok(status.tokenHolders.some((holder) => holder.name === 'platform-service' && holder.state === 'HELD'));
  assert.ok(status.tokenHolders.some((holder) => holder.name === 'package-network' && holder.state === 'OWNER_STATE_UNKNOWN'));
  assert.ok(status.reasons.includes('OWNER_STATE_UNKNOWN'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fair policy: same-origin phase flood has one tenant head behind a zero-allocation peer', () => {
  const aOld = { id: 'a-old', ticket: 1, state: 'REQUESTED', tenantId: 'a', resource: { cpuSlots: 1, memoryBytes: 1 } };
  const aFlood = { id: 'a-flood', ticket: 2, state: 'REQUESTED', tenantId: 'a', resource: { cpuSlots: 1, memoryBytes: 1 } };
  const peer = { id: 'b', ticket: 3, state: 'REQUESTED', tenantId: 'b', resource: { cpuSlots: 1, memoryBytes: 1 } };
  const selected = S.selectRequest({ requests: [aOld, aFlood, peer], allocations: { a: { cpuSlots: 1, memoryBytes: 1 } }, limits: { cpuSlots: 2, memoryBytes: 2 }, fits: () => true });
  assert.equal(selected.id, 'b');
});


test('status reports vectors, fair reasons, legacy metadata, and never mutates a private broker directory', () => {
  const dir = makeTmp.makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir, '0'));
    fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: process.pid, ppid: process.ppid, tenantId: 'tenant-a', runId: 'run-a', requestId: 'request-a', resource: { cpuSlots: 1, memoryBytes: 40 } })));
    S.writeQueue(dir, { version: 1, nextTicket: 4, requests: [
      { id: 'cpu', ticket: 1, state: 'REQUESTED', pid: process.pid, tenantId: 'tenant-b', runId: 'run-b', resource: { cpuSlots: 2, memoryBytes: 10 }, bypasses: 0, bypassAllowance: 1, protected: false },
      { id: 'ram', ticket: 2, state: 'REQUESTED', pid: process.pid, tenantId: 'tenant-c', runId: 'run-c', resource: { cpuSlots: 1, memoryBytes: 80 }, bypasses: 0, bypassAllowance: 1, protected: false },
      { id: 'protected', ticket: 3, state: 'REQUESTED', pid: process.pid, tenantId: 'tenant-d', runId: 'run-d', resource: { cpuSlots: 1, memoryBytes: 1 }, bypasses: 0, bypassAllowance: 1, protected: true },
    ] });
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    const status = S.HostSlotBroker.status(dir, { capacity: 2, memoryBudgetBytes: 100 });
    assert.deepEqual(status.reserved, { cpuSlots: 1, memoryBytes: 40 });
    assert.deepEqual(status.available, { cpuSlots: 1, memoryBytes: 60 });
    assert.equal(status.holders[0].tenantId, 'tenant-a');
    assert.deepEqual(status.queue.requests.map(row => row.reason), ['CPU_CAPACITY', 'RAM_CAPACITY', 'PROTECTED_REQUEST']);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before, 'status is read-only');
    fs.mkdirSync(path.join(dir, '1'));
    fs.writeFileSync(path.join(dir, '1', 'owner.json'), 'malformed');
    const degraded = S.HostSlotBroker.status(dir, { capacity: 2, memoryBudgetBytes: 100 });
    assert.ok(degraded.reasons.includes('LEGACY_HOLDER'), 'unknown holder metadata is never reported healthy');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('registered live owners keep aged physical reservations and dead mutex owners do not block peers', async (t) => {
  const dir = makeTmp.makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  const registryPath = path.join(dir, 'processes.json');
  fs.writeFileSync(registryPath, JSON.stringify({ generation: 'fixture-generation', ownerPid: 7101, children: [] }));
  const processRegistry = { path: registryPath, generation: 'fixture-generation', ownerPid: 7101 };
  let ownerDead = false;
  const kill = (pid) => {
    if (ownerDead && pid === 7101) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }
  };
  const owner = new S.HostSlotBroker({ dir, capacity: 2, now: () => now, maxLeaseAgeMs: 1, kill,
    owner: { pid: 7101, ppid: 1, processRegistry } });
  const first = await owner.acquire();
  now = 100;
  assert.equal(owner._reapIfDead(path.join(dir, String(first.slot))), false, 'age cannot steal a live registered reservation');
  fs.writeFileSync(registryPath, JSON.stringify({ generation: 'fixture-generation', ownerPid: 7101,
    children: [{ state: 'running', pid: 7103 }] }));
  owner._claimDir(path.join(dir, '.admission'), owner._ownerSnapshot('transaction', first.resource));
  ownerDead = true;
  const peer = new S.HostSlotBroker({ dir, capacity: 2, now: () => now, kill, admissionTimeoutMs: 20,
    owner: { pid: 7102, ppid: 1, worktree: '/peer' } });
  peer._sleep = async () => { now += 1; };
  const second = await peer.acquire();
  assert.notEqual(first.slot, second.slot, 'live child keeps the physical lease while the dead mutex is reclaimed');
  assert.equal(peer._readOwner(path.join(dir, String(first.slot), 'owner.json')).pid, 7101);
  second.release();
  first.release();
});


test('registry owner birth distinguishes a recycled PID without treating probe failure as death', (t) => {
  const { registryOwnerState } = require('../../../tools/test-process-registry');
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'owner.json');
  const descriptor = { path: file, generation: 'birth-check', ownerPid: 8001, ownerStart: 'original-start' };
  fs.writeFileSync(file, JSON.stringify({ ...descriptor, children: [] }));
  assert.equal(registryOwnerState(descriptor, { startOf: () => 'original-start' }), 'LIVE');
  assert.equal(registryOwnerState(descriptor, { startOf: () => 'new-start' }), 'DEAD');
  assert.equal(registryOwnerState(descriptor, { startOf: () => null }), 'UNKNOWN');
});
test('fair liveness: a protected legacy head whose owner holds its floor on a 0-idle host does not park a zero-allocation peer', async () => {
  const dir = makeTmp.makeTmpDir(); const clock = makeTmp.makeSharedClock(50);
  const holder = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.makeIdleCpusSequence([0]), now: clock, owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'hold', tenantId: 'T1' } });
  const first = await holder.acquire({ phase: 'hold' });
  makeTmp.legacyProtectedHead(holder, 1, 'T1');
  const waiter = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.makeIdleCpusSequence([0]), now: clock, admissionTimeoutMs: 2000, owner: { pid: 2, ppid: 1, worktree: '/y', phase: 'wait', tenantId: 'T2' } });
  const lease = await waiter.acquire({ phase: 'wait' });
  assert.ok(lease, 'peer admitted while the idle-gated head sits in the queue');
  assert.ok(S.readQueue(dir).requests.some((row) => row.id === 'head-1'), 'the skipped head keeps its ticket');
  lease.release(); first.release();
});
test('fair liveness: a protected head with a FRESH attemptingAt is still honoured, a STALE one yields', async () => {
  const dir = makeTmp.makeTmpDir(); const clock = makeTmp.makeSharedClock(1);
  const holder = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), now: clock, owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'hold', tenantId: 'T1' } });
  const first = await holder.acquire({ phase: 'hold' });
  const row = makeTmp.legacyProtectedHead(holder, 1, 'T1');
  const queue = S.readQueue(dir); queue.requests.find((r) => r.id === row.id).attemptingAt = clock(); S.writeQueue(dir, queue);
  const waiter = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), now: clock, admissionTimeoutMs: 1500, owner: { pid: 2, ppid: 1, worktree: '/y', phase: 'wait', tenantId: 'T2' } });
  await assert.rejects(waiter.acquire({ phase: 'wait' }), (error) => error.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT', 'a fresh protected head still holds its turn');
  const stale = S.readQueue(dir); stale.requests.find((r) => r.id === row.id).attemptingAt = clock() - 10_000; S.writeQueue(dir, stale);
  const lease = await waiter.acquire({ phase: 'wait' });
  assert.ok(lease, 'a stale head yields to the attempting peer');
  lease.release(); first.release();
});
test('fair liveness: a protected head that fits free capacity but is never claimed yields after ATTEMPT_FRESH_MS even when its owner holds nothing', async () => {
  const dir = makeTmp.makeTmpDir(); const clock = makeTmp.makeSharedClock(50);
  const ghost = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), now: clock, owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'ghost', tenantId: 'T1' } });
  for (const suffix of ['', '-b', '-c', '-d', '-e']) makeTmp.legacyProtectedHead(ghost, 1, 'T1', suffix); // alive pid, no slot held, never polls again: five rows must cost ONE 3 s verdict, not five
  const waiter = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, sampleMs: 1, cpus: makeTmp.alwaysIdleCpus(), now: clock, admissionTimeoutMs: 20_000, owner: { pid: 2, ppid: 1, worktree: '/y', phase: 'wait', tenantId: 'T2' } });
  const lease = await waiter.acquire({ phase: 'wait' });
  assert.ok(lease, 'the unclaimed head yields once it has fit free capacity for > 3 s');
  assert.ok(S.readQueue(dir).requests.some((row) => row.id === 'head-1'), 'the skipped head keeps its ticket');
  lease.release();
});

test('a same-tenant cap refusal restarts the admission clock and never throws the admission error', async () => {
  const dir = makeTmp.makeTmpDir();
  const tenantId = 'wt-cap-a';
  const capacity = 2;
  S.writeQueue(dir, makeTmp.tenantCapQueue(tenantId, capacity));
  let now = 1_000_000;
  const broker = new S.HostSlotBroker({
    dir, capacity, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => now,
    kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 1000,
    owner: { pid: 9500, ppid: 1, worktree: '/wt-cap-a', tenantId },
  });
  const controller = new AbortController();
  broker._sleep = async () => {
    now += 200;
    if (now - 1_000_000 >= 3 * broker.admissionTimeoutMs) controller.abort();
  };
  await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
  assert.ok(broker._lastAcquireStats, 'broker must expose its live admission counters');
  assert.equal(broker._lastAcquireStats.lockMisses, 0, 'a same-tenant cap refusal is never a lock miss');
  assert.equal(
    broker._lastAcquireStats.tenantCapDeferrals,
    broker._lastAcquireStats.polls,
    'every poll in this scenario is a same-tenant cap refusal',
  );
  assert.ok(broker._lastAcquireStats.polls >= 10, 'ran multiple polls across at least 3x the admission timeout without the clock ever expiring');
});

test('deferred to another tenant still times out at admissionTimeoutMs with full error.details', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 2_000_000;
  const foreignBroker = new S.HostSlotBroker({ dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), owner: { pid: 1, ppid: 1, worktree: '/other', tenantId: 'other-tenant' } });
  makeTmp.legacyProtectedHead(foreignBroker, 777, 'other-tenant');
  const waiter = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 1000,
    owner: { pid: 2, ppid: 1, worktree: '/waiter', tenantId: 'waiter-tenant' },
  });
  waiter._sleep = async () => { now += 50; };
  const error = await waiter.acquire({ phase: 'wait' }).catch((e) => e);
  assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.ok(error.details, 'error must carry details');
  const expectedKeys = ['waitedMs', 'admissionMs', 'polls', 'lockMisses', 'tenantCapDeferrals', 'idleGated', 'capacity', 'usedCpu', 'rows', 'tenantRows', 'stalePids', 'lastWhy'];
  for (const key of expectedKeys) assert.ok(key in error.details, `details missing ${key}`);
  assert.equal(error.details.tenantCapDeferrals, 0, 'no same-tenant cap refusal happened in this scenario');
  assert.ok(error.details.lastWhy.startsWith('last attempt: deferred to'), error.details.lastWhy);
 // With no same-tenant cap refusal ever restarting the
 // admission clock, wall time and the admission clock must advance
 // together (they only diverge on a cap refusal).
  assert.equal(error.details.waitedMs, error.details.admissionMs, 'waitedMs and admissionMs must agree with no cap refusal in play');
});

test('.admission lock misses on every poll still time out; lockMisses equals polls', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 3_000_000;
  const wrapped = Object.create(fs);
 // The admission lock can no longer be made unclaimable by failing
 // mkdtempSync alone -- a staging container is created with a plain mkdirSync
 // under `.claim-<pid>` first. Both primitives are refused here so "this
 // broker can never take the lock" still means exactly that.
  wrapped.mkdtempSync = () => { const error = new Error('lock unavailable'); error.code = 'EACCES'; throw error; };
  wrapped.mkdirSync = (target, ...rest) => {
    if (/^\.(?:claim|dead)-\d+$/.test(path.basename(target))) { const error = new Error('lock unavailable'); error.code = 'EACCES'; throw error; }
    return fs.mkdirSync(target, ...rest);
  };
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), fs: wrapped, admissionTimeoutMs: 500,
    owner: { pid: 3, ppid: 1, worktree: '/lockmiss', tenantId: 'lockmiss-tenant' },
  });
  broker._sleep = async () => { now += 50; };
  const error = await broker.acquire({ phase: 'wait' }).catch((e) => e);
  assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(error.details.lockMisses, error.details.polls, 'every poll in this scenario is a lock miss');
  assert.equal(error.details.tenantCapDeferrals, 0);
});

test('the wait line names tenant-cap deferrals and, on a cap refusal, the queued-rows reason', async () => {
  const dir = makeTmp.makeTmpDir();
  const tenantId = 'wt-cap-d';
  const capacity = 2;
  S.writeQueue(dir, makeTmp.tenantCapQueue(tenantId, capacity));
  let now = 4_000_000;
  const broker = new S.HostSlotBroker({
    dir, capacity, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => now,
    kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 1000,
    owner: { pid: 9501, ppid: 1, worktree: '/wt-cap-d', tenantId },
  });
  const controller = new AbortController();
  broker._sleep = async () => {
    now += 5000;
    if (now - 4_000_000 >= 60_000) controller.abort();
  };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /tenant-cap deferrals [1-9]\d*/, captured);
  assert.match(captured, new RegExp(`waiting behind ${capacity} queued rows of this worktree \\(cap ${capacity}\\)`), captured);
});

test('(deferred-to-other-tenant wait line): prints tenant-cap deferrals 0', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 5_000_000;
 // A physical (not merely queued) holder of full capacity defers the waiter
 // forever without ever going stale -- ATTEMPT_FRESH_MS only ages an
 // unclaimed QUEUED protected row, never a real physical slot holding.
  const holder = new S.HostSlotBroker({
    dir, capacity: 2, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => now,
    kill: makeTmp.alwaysAliveKill(), owner: { pid: 1, ppid: 1, worktree: '/holder-d', tenantId: 'holder-tenant-d' },
  });
  await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const waiter = new S.HostSlotBroker({
    dir, capacity: 2, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => now, kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 6000,
    owner: { pid: 2, ppid: 1, worktree: '/waiter-d', tenantId: 'waiter-tenant-d' },
  });
  waiter._sleep = async () => { now += 500; };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(waiter.acquire({ phase: 'wait' }), { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /tenant-cap deferrals 0/, captured);
 // When the admission clock never restarts
 // (no same-tenant cap refusal happened here), "waited Ns" and "admission
 // clock Ns" must advance together -- they only diverge on a cap refusal.
  const clocks = captured.match(/waited (\d+)s \(admission clock (\d+)s\)/);
  assert.ok(clocks, `wait line must print both clocks: ${captured}`);
  assert.equal(clocks[1], clocks[2], 'wall time and admission-clock time must agree with no cap refusal in play');
});

// ─── sibling-aware slot admission ───────────────────────────────────────────────────────────────
//
// With CTM_GATE_OVERLAP_GROUPS default-ON, a later group's phases launch while earlier groups still hold
// the gate's slot reservation. Every request from ONE gate RUN carries the same
// CTM_TEST_SLOT_FAMILY (tools/test-gate.sh exports it once; tools/test-broker-context.js#familyOf persists
// it on the registered context; the broker stamps it on every queue row and every physical claim), so
// a phase that waits behind a SIBLING phase of its OWN run -- another TENANT, SAME family -- is a
// LOCAL wait exactly like the same-tenant cap refusal above: it restarts the admission clock and
// counts a `siblingDeferrals` poll instead of consuming the 120 s budget. A wait behind a FOREIGN- or
// no-family tenant is UNCHANGED and still consumes the budget. The comparison needs the
// queue/claim state (the selected head's family, or a physical holder's family), so it lives in the
// broker's _fairAttempt (tools/test-slot-broker/init/02.js) and NOT in the pure
// tools/test-admission-policy.js, which sees only the request rows, never the holders.

test('waiting behind a SIBLING phase of the same run (same family) longer than admissionTimeoutMs never times out, and is admitted once the sibling releases', async () => {
  const dir = makeTmp.makeTmpDir();
  const family = 'gate-run-s1';
  let clock = 1_000_000;
  const options = {
    dir, capacity: 2, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => clock,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
  };
  const holder = new S.HostSlotBroker({ ...options, owner: { pid: 1, ppid: 1, worktree: '/holder', tenantId: 'tenant-a', family } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const waiter = new S.HostSlotBroker({ ...options, admissionTimeoutMs: 500, owner: { pid: 2, ppid: 1, worktree: '/waiter', tenantId: 'tenant-b', family } });
  let polls = 0;
  waiter._sleep = async () => { clock += 200; polls += 1; if (polls === 5) held.release(); };
 // 5 polls x 200 ms = 1000 ms of wall time on a 500 ms budget: without the clock restart this has already thrown
 // TEST_RESOURCE_ADMISSION_TIMEOUT (LOGICAL_EXHAUSTED to the gate). The holder is a SIBLING phase,
 // so every poll is a local wait and the clock restarts.
  const lease = await waiter.acquire({ phase: 'wait', resource: { cpuSlots: 1, memoryBytes: 5 } });
  assert.ok(lease, 'the sibling waiter must be admitted once the sibling holder releases');
  assert.ok(waiter._lastAcquireStats.polls >= 5, JSON.stringify(waiter._lastAcquireStats));
  assert.ok(waiter._lastAcquireStats.siblingDeferrals >= 1, `expected sibling deferrals: ${JSON.stringify(waiter._lastAcquireStats)}`);
  assert.equal(waiter._lastAcquireStats.tenantCapDeferrals, 0, 'a sibling wait is not a same-tenant cap refusal');
  assert.equal(waiter._lastAcquireStats.lockMisses, 0, 'a sibling wait is never a lock miss');
  lease.release();
});

for (const [label, waiterFamily] of [['a DIFFERENT family', 'gate-run-foreign'], ['NO family at all', null]]) {
  test(`(${label}): the identical wait behind a holder that is NOT a sibling still times out at admissionTimeoutMs`, async () => {
    const dir = makeTmp.makeTmpDir();
    let clock = 2_000_000;
    const options = {
      dir, capacity: 2, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => clock,
      kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    };
    const holder = new S.HostSlotBroker({ ...options, owner: { pid: 1, ppid: 1, worktree: '/holder', tenantId: 'tenant-a', family: 'gate-run-s2' } });
    const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
 // runId pinned so the constructor's familyOfRegisteredContext fallback is deterministic: no such
 // context is registered under this fixture dir, so `family: null` really means "no family".
    const waiter = new S.HostSlotBroker({ ...options, admissionTimeoutMs: 500, owner: { pid: 2, ppid: 1, worktree: '/waiter', tenantId: 'tenant-b', family: waiterFamily, runId: 's2-waiter-run' } });
    waiter._sleep = async () => { clock += 200; };
    const error = await waiter.acquire({ phase: 'wait', resource: { cpuSlots: 1, memoryBytes: 5 } }).catch((e) => e);
    assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT', `expected a timeout: ${error && error.stack}`);
    assert.equal(error.details.siblingDeferrals, 0, 'a foreign/no-family holder is never a sibling');
    assert.ok(error.details.admissionMs >= 500, `the admission clock must have run its full budget: ${JSON.stringify(error.details)}`);
    held.release();
  });
}

test('the wait line names sibling deferrals next to tenant-cap deferrals', async () => {
  const dir = makeTmp.makeTmpDir();
  const family = 'gate-run-s3';
  let clock = 6_000_000;
  const options = {
    dir, capacity: 2, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => clock,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
  };
  const holder = new S.HostSlotBroker({ ...options, owner: { pid: 1, ppid: 1, worktree: '/holder', tenantId: 'tenant-a', family } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const waiter = new S.HostSlotBroker({ ...options, admissionTimeoutMs: 100_000, owner: { pid: 2, ppid: 1, worktree: '/waiter', tenantId: 'tenant-b', family } });
  const controller = new AbortController();
  let sleepCalls = 0;
  waiter._sleep = async () => { sleepCalls += 1; if (sleepCalls === 1) clock += 5001; else controller.abort(); };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(waiter.acquire({ signal: controller.signal }), { name: 'AbortError' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /lock misses 0, tenant-cap deferrals 0, sibling deferrals [1-9]\d*/, captured);
  held.release();
});

test("a waiter deferred to a SIBLING tenant's QUEUED head restarts its clock; a foreign-family queued head still consumes it", async () => {
 // The SELECTION path (a sibling phase that has registered its request but not yet been granted),
 // as opposed to the physical-holder path: the head is a live pid's protected row that fits
 // and is never claimed, honoured by the legacy-row heuristic for ATTEMPT_FRESH_MS (3 s) -- longer
 // than this scenario's whole 1 s of stepped clock, so the head never ages out and only the family
 // rule decides whether the waiter's 400 ms budget is consumed.
  async function queuedHeadOutcome(waitFamily) {
    const dir = makeTmp.makeTmpDir();
    let clock = 7_000_000;
    const family = 'gate-run-s4';
    const options = {
      dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => clock,
      kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    };
    const sibling = new S.HostSlotBroker({ ...options, owner: { pid: 1, ppid: 1, worktree: '/sibling', tenantId: 'tenant-a', family } });
    makeTmp.legacyProtectedHead(sibling, 1, 'tenant-a', '', family);
    const waiter = new S.HostSlotBroker({ ...options, admissionTimeoutMs: 400, owner: { pid: 2, ppid: 1, worktree: '/waiter', tenantId: 'tenant-b', family: waitFamily, runId: 's4-waiter-run' } });
    const controller = new AbortController();
    const start = clock;
    waiter._sleep = async () => { clock += 100; if (clock - start >= 1000) controller.abort(); };
    const error = await waiter.acquire({ signal: controller.signal }).catch((e) => e);
    return { stats: waiter._lastAcquireStats, error };
  }

  const sibling = await queuedHeadOutcome('gate-run-s4');
  assert.equal(sibling.error && sibling.error.name, 'AbortError', `a sibling queued head never exhausts the budget: ${sibling.error && sibling.error.code}`);
  assert.ok(sibling.stats.polls >= 8, `ran ~10 polls (1 s stepped) without timing out at 400 ms: ${JSON.stringify(sibling.stats)}`);
  assert.equal(sibling.stats.siblingDeferrals, sibling.stats.polls, `every poll waited behind the sibling head: ${JSON.stringify(sibling.stats)}`);
  assert.equal(sibling.stats.tenantCapDeferrals, 0);

  const foreign = await queuedHeadOutcome('gate-run-other');
  assert.equal(foreign.error && foreign.error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT', 'a foreign-family queued head still consumes the budget');
  assert.equal(foreign.stats.siblingDeferrals, 0);
});

test('familyOf / familyOfRegisteredContext and the broker identity chain -- the owner wins, a registered context is the fallback, and an empty/missing value is no family', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { registerBrokerContext, familyOf, familyOfRegisteredContext } = require('../../../tools/test-broker-context');
 // Pure reader: only a non-empty STRING is a family; anything else is absence, which is every
 // older run and every ordinary session row (never a guessed or coerced value).
  assert.equal(familyOf({ CTM_TEST_SLOT_FAMILY: 'gate-1-2' }), 'gate-1-2');
  assert.equal(familyOf({}), null);
  assert.equal(familyOf({ CTM_TEST_SLOT_FAMILY: '' }), null);
  assert.equal(familyOf({ CTM_TEST_SLOT_FAMILY: 7 }), null);
  assert.equal(familyOf(undefined), null);
 // registerBrokerContext persists it on the context record, so every descendant inherits it exactly
 // as it already inherits `role` -- one source of identity for the whole run.
  const context = registerBrokerContext({ cwd: dir, env: { CTM_TEST_SLOT_FAMILY: 'gate-run-s5' }, owner: { pid: process.pid, ppid: process.ppid }, brokerDir: dir });
  assert.equal(context.family, 'gate-run-s5');
  assert.equal(familyOfRegisteredContext(dir, context.runId), 'gate-run-s5');
  assert.equal(familyOfRegisteredContext(dir, 'f'.repeat(32)), null, 'an unknown runId is no family');
  assert.equal(familyOfRegisteredContext(dir, ''), null);
 // The broker: an owner with no family recovers the RUN's registered family (never a lesser
 // identity -- the same rule roleOfRegisteredContext already applies to `role`); an explicit owner
 // family wins; a session context invents none.
  const base = { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'p', tenantId: context.tenantId, runId: context.runId };
  const brokerOptions = { dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 };
  assert.equal(new S.HostSlotBroker({ ...brokerOptions, owner: base }).family, 'gate-run-s5');
  assert.equal(new S.HostSlotBroker({ ...brokerOptions, owner: { ...base, family: 'explicit' } }).family, 'explicit');
  const sessionDir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  const sessionContext = registerBrokerContext({ cwd: sessionDir, env: {}, owner: { pid: process.pid, ppid: process.ppid }, brokerDir: sessionDir });
  assert.equal(sessionContext.family, null);
  assert.equal(new S.HostSlotBroker({ ...brokerOptions, dir: sessionDir, owner: { ...base, worktree: sessionDir, tenantId: sessionContext.tenantId, runId: sessionContext.runId } }).family, null, 'a session context never invents a family');
});

// The first-warning test and the
// printed "waited Ns" figure used to both read `started`, which the clock restart
// on every same-tenant cap refusal -- so a requester stuck behind its own
// worktree's rows never satisfied "> WAIT_WARN_MS" (started stays ~= now on
// every poll) and, on the rare print via the 30 s repeat timer, the line lied
// with "waited 0s". Both now read `acquireStartedAt` (wall time since this
// acquire() call); `started` (the admission clock) is appended separately.
test('the first wait line fires ~WAIT_WARN_MS after acquire() even under continuous same-tenant cap refusal, and reads "waited 5s (admission clock 0s)"', async () => {
  const dir = makeTmp.makeTmpDir();
  const tenantId = 'wt-cap-r1';
  const capacity = 2;
  S.writeQueue(dir, makeTmp.tenantCapQueue(tenantId, capacity));
  let now = 0;
  const broker = new S.HostSlotBroker({
    dir, capacity, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, now: () => now,
    kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 100_000,
    owner: { pid: 9502, ppid: 1, worktree: '/wt-cap-r1', tenantId },
  });
  const controller = new AbortController();
  let sleepCalls = 0;
  broker._sleep = async () => {
    sleepCalls += 1;
    if (sleepCalls === 1) now += 5001; // crosses WAIT_WARN_MS (5000) exactly once
    else controller.abort();
  };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(broker.acquire({ signal: controller.signal }), { name: 'AbortError' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /waited 5s \(admission clock 0s\)/, captured);
});

test('isAdmissionError predicate and ADMISSION_EXIT_CODE', () => {
  assert.equal(S.ADMISSION_EXIT_CODE, 3);
  const codes = ['TEST_RESOURCE_ADMISSION_TIMEOUT', 'TEST_RESOURCE_ADMISSION_QUEUE_FULL', 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT'];
  for (const code of codes) {
    const error = new Error('x'); error.code = code;
    assert.equal(S.isAdmissionError(error), true, code);
  }
  assert.equal(S.isAdmissionError(new Error('plain, no code')), false);
  assert.equal(S.isAdmissionError(null), false);
  assert.equal(S.isAdmissionError(undefined), false);
});

// An idle-gated
// poll -- willing===false because the host has no idle core -- is the SAME
// kind of local wait as the same-tenant cap refusal above; it must restart
// the admission clock too, a hard wall-clock ceiling must still bound
// the whole wait so a permanently saturated host ends, and the periodic
// wait line must say so.

test('T-A: idle-gated polls restart the admission clock and acquire() succeeds once the host frees a core', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 10_000_000;
 // Below admitIdleCores for 13 samples (spans well over 3x admissionTimeoutMs
 // of polling below), then clears it on the 14th -- makeIdleCpusSequence caps
 // at the last entry once exhausted. admissionTimeoutMs (5000ms) is kept well
 // above the per-poll advance (1300ms) below: each poll restarts `started` on every
 // idle-gated poll, so the transition poll must not itself exceed the plain
 // budget just because it advanced one poll interval since the last restart.
  const cpusFn = makeTmp.makeIdleCpusSequence([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 1.0]);
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: cpusFn, sampleMs: 1, admitIdleCores: 1.0, floor: 1,
    admissionTimeoutMs: 5000, now: () => now,
  });
  const first = await broker.acquire({ phase: 'floor' }); // unconditional floor grant, no idle sample
  let sleeps = 0;
 // Each poll advances now() past RECENT_SAMPLE_MS (1000ms) so every poll
 // takes a fresh sample instead of reusing the cached one.
  broker._sleep = async () => { sleeps += 1; now += 1300; };
  const second = await broker.acquire({ phase: 'second' });
  assert.ok(second, 'acquire() succeeds once the host frees a core, even after a long idle-gated wait');
  assert.ok(broker._lastAcquireStats.idleGated > 0, 'idle-gated polls were recorded');
  assert.ok(sleeps * 1300 > 3 * broker.admissionTimeoutMs, `wait must have spanned > 3x admissionTimeoutMs of idle-gated polls, got ${sleeps} polls`);
  first.release();
  second.release();
});

test('T-B: a hard wall-clock ceiling ends admission when the host stays saturated forever', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 20_000_000;
  const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }]; // 0 idle, forever
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1, admitIdleCores: 1.0, floor: 1,
    admissionTimeoutMs: 1000, admissionHardCeilingMs: 5000, now: () => now,
  });
  const first = await broker.acquire({ phase: 'floor' });
  broker._sleep = async () => { now += 1300; };
  const error = await broker.acquire({ phase: 'second' }).catch((e) => e);
  assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(error.details.reason, 'host-saturated-ceiling');
  assert.ok(error.details.idleGated > 0, 'the ceiling was reached via idle-gated polls, not a plain admission-budget expiry');
  assert.match(error.message, /host stayed saturated for 5000ms/);
  const queue = S.readQueue(dir);
  assert.ok(!queue.requests.some((row) => row.tenantId === broker.tenantId && row.state === 'REQUESTED'), 'the abandoned queued request is cancelled');
  first.release();
});

test('T-C: real contention on an idle host still times out at admissionTimeoutMs with details.reason "admission-budget"', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 30_000_000;
  const holder = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(),
    owner: { pid: 1, ppid: 1, worktree: '/holder-tc', tenantId: 'holder-tenant-tc' },
  });
  await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const waiter = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), admissionTimeoutMs: 1000,
    owner: { pid: 2, ppid: 1, worktree: '/waiter-tc', tenantId: 'waiter-tenant-tc' },
  });
  waiter._sleep = async () => { now += 200; };
  const error = await waiter.acquire({ phase: 'wait' }).catch((e) => e);
  assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(error.details.reason, 'admission-budget', 'existing behaviour is untouched: real contention is not idle-gated');
  assert.equal(error.details.idleGated, 0, 'the waiter never reaches its own floor, so no idle sample is ever taken');
});

test('T-D: the wait line reads "clock paused: host saturated" while idle-gated', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 40_000_000;
  const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }];
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1, admitIdleCores: 1.0, floor: 1,
    admissionTimeoutMs: 100_000, now: () => now,
  });
  const first = await broker.acquire({ phase: 'floor' });
  const controller = new AbortController();
  let sleepCalls = 0;
  broker._sleep = async () => {
    sleepCalls += 1;
    now += 5001; // crosses WAIT_WARN_MS (5000ms) on the first poll
    if (sleepCalls >= 2) controller.abort();
  };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(broker.acquire({ phase: 'second', signal: controller.signal }), { name: 'AbortError' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /clock paused: host saturated \(idle-gated \d+ polls\)/, captured);
  first.release();
});

test('T-D: the wait line reads "clock running" for a poll that is not idle-gated (real contention)', async () => {
  const dir = makeTmp.makeTmpDir();
  let now = 50_000_000;
  const holder = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: 1, ppid: 1, worktree: '/holder-td', tenantId: 'holder-tenant-td' },
  });
  await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const waiter = new S.HostSlotBroker({
    dir, capacity: 2, now: () => now, kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 100_000,
    owner: { pid: 2, ppid: 1, worktree: '/waiter-td', tenantId: 'waiter-tenant-td' },
  });
  waiter._sleep = async () => { now += 5001; };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try {
    await assert.rejects(waiter.acquire({ phase: 'wait' }), { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT' });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(captured, /clock running/, captured);
  assert.doesNotMatch(captured, /clock paused/, captured);
});
// ─── queue, accounting and advisory-plan domains ───
const FOREIGN_PID_SCOPE = 'linux:foreign-boot:pid:[9999]';
// An explicitly Linux observer domain, so the legacy verdicts below are the same on this
// project's macOS host as inside a Linux PID namespace.
const LINUX_OBSERVER_SCOPE = 'linux:observer-boot:pid:[4026533000]';
const pidScopeOf = (value) => () => value;

test('a pending filter retains foreign REQUESTED/RUNNING rows without probing and drops only same-domain dead ones', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dead = 9999;
  const probed = [];
  const kill = (pid) => { probed.push(pid); if (pid === dead) throw makeTmp.esrch(); return true; };
 // An INJECTED Linux observer domain, so "no scope" and "null scope" are uncomparable here
 // exactly as they are inside a Linux PID namespace.
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 10, kill, pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE),
    owner: { pid: process.pid, ppid: process.ppid, tenantId: 'own-tenant' },
  });
  const request = broker._resourceRequest({});
  const row = (id, tenantId, ticket, pid, pidScope, state = 'REQUESTED') => ({ id, ticket, state, tenantId, runId: 'r', pid, pidScope, resource: request, exclusive: null, bypasses: 0, bypassAllowance: 2, protected: false });
 // A foreign RUNNING row is retained through its PHYSICAL stamp, which is foreign too.
  makeTmp.writeStampedSlot(dir, 1, { pid: 4242, ppid: 1, worktree: '/foreign', phase: 'p', since: new Date().toISOString(), tenantId: 'other-tenant', requestId: 'foreign-run', pidScope: FOREIGN_PID_SCOPE });
 // A raw pre-scope row: the key is absent entirely, and it names a DIFFERENT pid so a probe
 // (if this filter wrongly took one) would be attributable.
  const legacyRow = { id: 'legacy-pending', ticket: 5, state: 'REQUESTED', tenantId: 'legacy-tenant', runId: 'r', pid: 9701, resource: request, exclusive: null, bypasses: 0, bypassAllowance: 2, protected: false };
  S.writeQueue(dir, { version: 1, nextTicket: 7, requests: [
    row('own-live', 'own-tenant', 1, 9998, LINUX_OBSERVER_SCOPE),
    row('foreign-queued', 'other-tenant', 2, 4242, FOREIGN_PID_SCOPE),
    row('foreign-run', 'other-tenant', 3, 4242, FOREIGN_PID_SCOPE, 'RUNNING'),
    row('own-dead', 'own-tenant', 4, dead, LINUX_OBSERVER_SCOPE),
    legacyRow,
    row('null-pending', 'null-tenant', 6, 9702, null),
  ] });
  assert.equal(broker._registerFairRequest('own-row', 'p', request, null), true);
  const after = S.readQueue(dir);
  const ids = after.requests.map((item) => item.id);
  assert.ok(ids.includes('foreign-queued'), 'a foreign REQUESTED row is retained');
  assert.ok(ids.includes('foreign-run'), 'a foreign RUNNING row is retained while its foreign physical stamp exists');
  assert.ok(ids.includes('legacy-pending'), 'a Linux-legacy REQUESTED row with no scope is retained');
  assert.ok(ids.includes('null-pending'), 'an explicitly null (unknown) REQUESTED row is retained');
  assert.ok(ids.includes('own-live'), 'a live same-domain row is retained');
  assert.equal(ids.includes('own-dead'), false, 'only the same-domain dead row is reclaimed');
  assert.equal(after.requests.find((item) => item.id === 'own-row').pidScope, LINUX_OBSERVER_SCOPE, 'a fresh pending row carries the producer\'s own domain');
  assert.equal(probed.includes(4242), false, 'no foreign row was probed for liveness');
  assert.equal(probed.includes(9701) || probed.includes(9702), false, 'no unscoped or null-scope row was probed either');
});

test('CPU/RAM accounting keeps counting a foreign physical reservation', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  makeTmp.writeStampedSlot(dir, 0, { pid: 4242, ppid: 1, worktree: '/foreign', phase: 'p', since: new Date().toISOString(), tenantId: 'foreign-tenant', resource: { cpuSlots: 1, memoryBytes: 7 }, resourceVersion: 2, pidScope: FOREIGN_PID_SCOPE });
  makeTmp.writeStampedSlot(dir, 1, { pid: 9998, ppid: 1, worktree: '/own', phase: 'p', since: new Date().toISOString(), tenantId: 'own-tenant', resource: { cpuSlots: 1, memoryBytes: 3 }, resourceVersion: 2 });
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 1,
    kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(makeTmp.SCOPE),
  });
  const allocations = broker._queueAllocations();
  assert.equal(allocations['foreign-tenant'].memoryBytes, 7, 'the foreign reservation keeps its own tenant charge');
  assert.equal(Object.values(allocations).reduce((sum, item) => sum + item.cpuSlots, 0), 2, 'both physical reservations are counted');
  assert.equal(broker._memoryUsed(), 10, 'a foreign reservation is never written off as dead');
  assert.equal(fs.existsSync(path.join(dir, '0', 'owner.json')), true, '...and its stamp is untouched');
});

test('a plan records the union of its producers\' domains and a foreign or legacy plan is never pruned', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // An INJECTED Linux observer domain: this case models Linux, where a plan with no recorded
 // provenance stays UNKNOWN (the non-Linux side is covered by the provenance test below).
  const own = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE), owner: { pid: process.pid, tenantId: 'mixed' } });
  const foreign = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(FOREIGN_PID_SCOPE), owner: { pid: process.pid, tenantId: 'mixed' } });
  assert.equal(own.registerTenantPlan({ tenantId: 'mixed', remainingFiles: 3 }), true);
  assert.equal(foreign.registerTenantPlan({ tenantId: 'mixed', remainingFiles: 2 }), true);
  const entry = S.readQueue(dir).tenants.mixed;
  assert.deepEqual([...entry.pidScopes].sort(), [FOREIGN_PID_SCOPE, LINUX_OBSERVER_SCOPE].sort(), 'a second domain ADDS its scope and retags nothing');
  assert.equal(entry.remaining, 5, 'both producers still contribute to the advisory total');

 // Own-domain-only plan: the existing conditions still prune it past the grace window.
  const solo = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE), owner: { pid: process.pid, tenantId: 'solo' } });
  assert.equal(solo.registerTenantPlan({ tenantId: 'solo', remainingFiles: 1 }), true);
 // A third instance prunes: the calling instance's OWN tenant is always exempt.
  const pruner = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE), owner: { pid: process.pid, tenantId: 'pruner' } });
  const queue = S.readQueue(dir);
  pruner._pruneDeadTenantPlans(queue, new Set(), Date.now() + 600_000);
  assert.equal(queue.tenants.solo, undefined, 'an own-domain plan with no live row or slot is still pruned');
  assert.ok(queue.tenants.mixed, 'a plan naming another domain is retained: a namespace-local view cannot prove its producers gone');
  queue.tenants.legacy = { producers: { p: 1 }, remaining: 1, registeredAt: 0 };
  pruner._pruneDeadTenantPlans(queue, new Set(), Date.now());
  assert.ok(queue.tenants.legacy, 'a plan with no scope provenance at all is retained, never adopted');
});

test('plan provenance is comparable off Linux only, and never by retagging', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const darwin = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf('platform:darwin'), owner: { pid: process.pid, tenantId: 'darwin-view' } });
  const linux = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(LINUX_OBSERVER_SCOPE), owner: { pid: process.pid, tenantId: 'linux-view' } });
  const plan = (pidScopes) => ({ producers: { p: 1 }, remaining: 1, registeredAt: 0, ...(pidScopes === undefined ? {} : { pidScopes }) });
  const tenants = () => ({ legacy: plan(undefined), nullEntry: plan([null]), foreign: plan([FOREIGN_PID_SCOPE]), mixed: plan(['platform:darwin', FOREIGN_PID_SCOPE]), malformed: plan([42]), empty: plan([]) });

  const macQueue = { version: 1, nextTicket: 1, requests: [], tenants: tenants() };
  darwin._pruneDeadTenantPlans(macQueue, new Set(), Date.now());
  assert.equal(macQueue.tenants.legacy, undefined, 'a pre-scope plan is prunable off Linux: the platform string IS the domain there');
  assert.equal(macQueue.tenants.nullEntry, undefined, 'an explicit null entry is the same UNKNOWN provenance');
  assert.ok(macQueue.tenants.foreign, 'a plan naming another domain is retained');
  assert.ok(macQueue.tenants.mixed, 'a mixed-domain plan is retained, never retagged onto the reading domain');
  assert.ok(macQueue.tenants.malformed, 'a malformed scope entry fails closed');
  assert.ok(macQueue.tenants.empty, 'an empty scope list fails closed');

  const linuxQueue = { version: 1, nextTicket: 1, requests: [], tenants: { legacy: plan(undefined), nullEntry: plan([null]), own: plan([LINUX_OBSERVER_SCOPE]) } };
  linux._pruneDeadTenantPlans(linuxQueue, new Set(), Date.now());
  assert.ok(linuxQueue.tenants.legacy, 'a Linux legacy plan is RETAINED: a namespace-local view cannot prove its producers gone');
  assert.ok(linuxQueue.tenants.nullEntry, '...and so is an explicit null entry');
  assert.equal(linuxQueue.tenants.own, undefined, 'an own-domain plan still prunes under the existing conditions');
});

test('broker-expiry: a slot freed on the poll that reaches admissionTimeoutMs is granted, not refused', async () => {
  // The grant attempt must run BEFORE the admission-budget check on the same poll: otherwise a slot
  // freed during the last pollMs sleep is refused as a timeout although it is free right now.
  const dir = makeTmp.makeTmpDir();
  let now = 4_000_000;
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, now: () => now, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 4101, ppid: 1, worktree: '/expiry-holder', tenantId: 'expiry-holder' },
  });
  const held = await holder.acquire({ phase: 'hold' });
  const waiter = new S.HostSlotBroker({
    dir, capacity: 1, now: () => now, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    admissionTimeoutMs: 1000, owner: { pid: 4102, ppid: 1, worktree: '/expiry-waiter', tenantId: 'expiry-waiter' },
  });
  const startedAt = now;
  let released = false;
  waiter._sleep = async () => {
    now += 250;
    // Free the slot during the sleep that ends exactly at the admission budget.
    if (!released && now - startedAt >= waiter.admissionTimeoutMs) { released = true; held.release(); }
  };
  const lease = await waiter.acquire({ phase: 'wait' });
  assert.ok(released, 'the slot was freed only at the budget boundary');
  assert.ok(lease, 'the free slot is granted on the boundary poll instead of an admission timeout');
  lease.release();
});
