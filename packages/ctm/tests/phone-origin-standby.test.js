'use strict';

// @test-inputs: ../lib/phone-origin-follow.js ../lib/env-flags.js

// The pool STANDBY (`coordinatorIds[1]`) registers itself as the relay's standby for the
// phone name when `CTM_RELAY_STANDBY_TAKEOVER` is on — and behaves EXACTLY as today (zero relay
// calls) when it is off, or when self is not the standby.
//
// Everything is driven through the follow's own seams — a fake relay client (call counters), a fake
// clock, a fake policy and a fake client-state read — so no test spawns a process, opens a db or
// reads a real data dir.

const test = require('node:test');
const assert = require('node:assert/strict');

const follow = require('../lib/phone-origin-follow');

const COORD = 'ctm-coord-3456';
const STANDBY = 'ctm-standby-3456';
const OTHER = 'ctm-other-3456';
const HOST = 'box-b.relay.example.test';

const POOL = (revision, ids = [COORD, STANDBY]) => ({ coordinatorIds: ids, revision });

/* ------------------------------------------------------------------------------------------------
 * Fakes
 * ---------------------------------------------------------------------------------------------- */

/** A relay client double: counts every call and serves queued standby verdicts in order. */
function fakeRelay(options = {}) {
  const calls = { list: 0, claim: 0, standby: 0, standbyArgs: [] };
  const standbyQueue = Array.isArray(options.standbyResults) ? [...options.standbyResults] : [];
  let aliases = options.aliases || [];
  return {
    calls,
    setAliases(next) {
      aliases = next;
    },
    async list() {
      calls.list += 1;
      if (options.listThrows) throw new Error('boom');
      return { ok: true, aliases };
    },
    async claim(slug, epoch) {
      calls.claim += 1;
      if (options.claimThrows) throw new Error('boom');
      return { ok: true, slug, hostname: HOST, epoch };
    },
    async standby(slug, epoch) {
      calls.standby += 1;
      calls.standbyArgs.push({ slug, epoch });
      if (options.standbyThrows) throw new Error('boom');
      return standbyQueue.length ? standbyQueue.shift() : { ok: true, slug, hostname: HOST, epoch, standby: 'held' };
    },
  };
}

function fakeClock(start) {
  let value = start;
  return { now: () => value, set: (n) => { value = n; }, advance: (ms) => { value += ms; return value; } };
}

function makeFollow(options = {}) {
  const clock = options.clock || fakeClock(Date.now());
  return {
    clock,
    follow: follow.createPhoneOriginFollow({
      readAssignment: () => options.assignment || null,
      selfInstanceId: options.self === undefined ? STANDBY : options.self,
      readPolicy: () => (options.policy === undefined ? { enabled: true, phoneOrigin: 'mac' } : options.policy),
      relayClient: options.relay || null,
      flagEnabled: () => options.flag !== false,
      standbyFlagEnabled: () => options.standbyFlag === true,
      readClientState: () => options.clientState,
      now: () => clock.now(),
      log: () => {},
    }),
  };
}

/** A relay row for the standby caller: `role: null` (the standby is neither target nor pending). */
function standbyRow(overrides = {}) {
  return Object.assign({ slug: 'mac', hostname: HOST, role: null, epoch: 3, standbyEnabled: true, standby: null }, overrides);
}

/** A client-state read that says the alias certificate is fresh (not inside its renewal window). */
function freshCert(clock) {
  return { aliases: [{ hostname: HOST, standby: 'held', certNotAfter: clock.now() + 60 * 24 * 60 * 60 * 1000 }] };
}

/** A client-state read that says the alias certificate is DUE (inside the renewal window). */
function dueCert(clock) {
  return { aliases: [{ hostname: HOST, standby: 'held', certNotAfter: clock.now() + 1000 }] };
}

/* ------------------------------------------------------------------------------------------------
 * The flag off, or self not the standby, is byte-for-byte today
 * ---------------------------------------------------------------------------------------------- */

test('AC-8-off: with the standby flag OFF the standby machine reports not_coordinator and calls NOTHING', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: false });
  const result = await f.tick();
  assert.equal(result.state, 'not_coordinator');
  assert.deepEqual([relay.calls.list, relay.calls.claim, relay.calls.standby], [0, 0, 0]);
});

test('AC-8-off: a third machine (neither coordinator nor standby) with the flag ON still calls NOTHING', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: POOL(3), self: OTHER, relay, standbyFlag: true });
  const result = await f.tick();
  assert.equal(result.state, 'not_coordinator');
  assert.deepEqual([relay.calls.list, relay.calls.claim, relay.calls.standby], [0, 0, 0]);
});

test('AC-8-off: with no coordinatorIds[1] the flag has nothing to act on (skip the standby path)', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: POOL(3, [COORD]), self: STANDBY, relay, standbyFlag: true });
  const result = await f.tick();
  assert.equal(result.state, 'not_coordinator');
  assert.deepEqual([relay.calls.list, relay.calls.claim, relay.calls.standby], [0, 0, 0]);
});

/* ------------------------------------------------------------------------------------------------
 * The standby tick — enrolment, then the state table
 * ---------------------------------------------------------------------------------------------- */

test('the standby with no relay enrolment is blocked/relay_not_enrolled and makes no relay call', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, policy: { enabled: false } });
  const result = await f.tick();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'relay_not_enrolled');
  assert.deepEqual([relay.calls.list, relay.calls.standby], [0, 0]);
});

test('standby_not_enabled (grace NULL on the alias) reports standby_off and writes nothing', async () => {
  const clock = fakeClock(1_000_000);
  // The relay answers WITHOUT `standbyEnabled`: the owner has not enabled standby on the alias.
  const relay = fakeRelay({ aliases: [{ slug: 'mac', hostname: HOST, role: null, epoch: 3 }] });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });
  const result = await f.tick();
  assert.equal(result.state, 'standby_off');
  assert.equal(result.reason, 'standby_not_enabled');
  assert.equal(relay.calls.list, 1);
  assert.equal(relay.calls.standby, 0, 'a standby that is off was registered anyway');
});

test('an alias epoch that is not this revision defers: standby_waiting/standby_epoch_mismatch, no write', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow({ epoch: 2 })] });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });
  const result = await f.tick();
  assert.equal(result.state, 'standby_waiting');
  assert.equal(result.reason, 'standby_epoch_mismatch');
  assert.equal(relay.calls.standby, 0, 'a deferred standby wrote anyway');
});

test('the standby registers ONCE at this revision, then reports standby_held with no further write', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow()] });
  const { follow: f } = makeFollow({
    assignment: POOL(3),
    self: STANDBY,
    relay,
    standbyFlag: true,
    clock,
    clientState: freshCert(clock),
  });

  const registered = await f.tick();
  assert.equal(registered.state, 'standby_held', JSON.stringify(registered));
  assert.deepEqual(relay.calls.standbyArgs, [{ slug: 'mac', epoch: 3 }]);

  // The relay now reports the registration: the SAME revision re-reads and reports, never re-writes.
  relay.setAliases([standbyRow({ standby: 'held' })]);
  const held = await f.tick();
  assert.equal(held.state, 'standby_held');
  assert.equal(held.epoch, 3);
  assert.equal(relay.calls.standby, 1, 'a held standby re-registered');
});

test('servingStandby:true (the edge is routing the name here) reports standby_serving', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow({ standby: 'held', servingStandby: true })] });
  const { follow: f } = makeFollow({
    assignment: POOL(3),
    self: STANDBY,
    relay,
    standbyFlag: true,
    clock,
    clientState: freshCert(clock),
  });
  const result = await f.tick();
  assert.equal(result.state, 'standby_serving');
  assert.equal(result.servingStandby, true);
  assert.equal(relay.calls.standby, 0, 'a serving standby wrote again');
});

test('a due certificate re-registers INSIDE the standby window (never a background renewal)', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow({ standby: 'held' })] });
  const { follow: f } = makeFollow({
    assignment: POOL(3),
    self: STANDBY,
    relay,
    standbyFlag: true,
    clock,
    clientState: dueCert(clock),
  });
  const result = await f.tick();
  assert.equal(result.state, 'standby_held', JSON.stringify(result));
  assert.deepEqual(relay.calls.standbyArgs, [{ slug: 'mac', epoch: 3 }]);
});

test('an absent client state (no certificate yet) re-registers', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow({ standby: 'held' })] });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock, clientState: null });
  assert.equal((await f.tick()).state, 'standby_held');
  assert.equal(relay.calls.standby, 1);
});

test('exit 3 no_certificate is a transient: standby_claiming/certificate_pending, then standby_held on the next re-open', async () => {
  // The CLI child no longer orders. When the ENGINE has not yet written the pair,
  // `alias standby` exits 3 `no_certificate` with the window left OPEN — the follow
  // treats that as a convergence in progress (`standby_claiming`), never a latched
  // refusal. The re-opens are bounded: the next `standby` run waits out the 2-minute
  // cadence, then commits once the engine has written the pair.
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({
    aliases: [standbyRow()],
    standbyResults: [{ ok: false, code: 'no_certificate' }, { ok: true, slug: 'mac', hostname: HOST, epoch: 3, standby: 'held' }],
  });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock, clientState: null });

  const claiming = await f.tick();
  assert.equal(claiming.state, 'standby_claiming', JSON.stringify(claiming));
  assert.equal(claiming.reason, 'certificate_pending');
  assert.equal(relay.calls.standby, 1);

  // The ENGINE has now written the pair; after the 2-minute cadence the SAME revision
  // re-reads and commits — the transient never latched.
  relay.setAliases([standbyRow({ standby: 'held' })]);
  clock.advance(2 * 60 * 1000);
  const held = await f.tick();
  assert.equal(held.state, 'standby_held', JSON.stringify(held));
  assert.equal(held.epoch, 3);
  assert.equal(relay.calls.standby, 2, 'certificate_pending latched instead of retrying');
});

/* ------------------------------------------------------------------------------------------------
 * The certificate round is BOUNDED (never a per-tick window re-open)
 * ---------------------------------------------------------------------------------------------- */

/** `n` relay verdicts of "prepared, certificate not yet here" (exit 3). */
const pendingResults = (n) => Array.from({ length: n }, () => ({ ok: false, code: 'no_certificate' }));

test('certificate_pending re-opens at the 2-minute cadence, never on every 60 s tick', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow()], standbyResults: pendingResults(6) });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });

  assert.equal((await f.tick()).state, 'standby_claiming'); // first attempt
  assert.equal(relay.calls.standby, 1);

  clock.advance(60 * 1000); // +1 min: inside the cadence
  const soon = await f.tick();
  assert.equal(soon.state, 'standby_claiming');
  assert.equal(relay.calls.standby, 1, 'the window was re-opened before the 2-minute cadence');

  clock.advance(60 * 1000); // +2 min total: the cadence is up
  assert.equal((await f.tick()).state, 'standby_claiming');
  assert.equal(relay.calls.standby, 2, 'the window was not re-opened at the 2-minute cadence');
});

test('a certificate round settles blocked/standby_certificate_failed after 15 min and stands down for 1 h, then retries once', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow()], standbyResults: pendingResults(20) });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });
  const t0 = clock.now();

  assert.equal((await f.tick()).state, 'standby_claiming');
  clock.set(t0 + 15 * 60 * 1000); // the round is 15 minutes old
  const failed = await f.tick();
  assert.equal(failed.state, 'blocked', JSON.stringify(failed));
  assert.equal(failed.reason, 'standby_certificate_failed');
  const callsAtFail = relay.calls.standby;

  clock.set(t0 + 15 * 60 * 1000 + 59 * 60 * 1000); // still inside the 1 h stand-down
  const waiting = await f.tick();
  assert.equal(waiting.reason, 'standby_certificate_failed');
  assert.equal(relay.calls.standby, callsAtFail, 'a stood-down standby re-opened the window');

  clock.set(t0 + 15 * 60 * 1000 + 60 * 60 * 1000); // the stand-down elapsed
  const retried = await f.tick();
  assert.equal(relay.calls.standby, callsAtFail + 1, 'no retry after the stand-down elapsed');
  assert.equal(retried.state, 'standby_claiming');
});

test('a held-cert renewal is bounded by the same round as a first registration', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [standbyRow({ standby: 'held' })], standbyResults: pendingResults(4) });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock, clientState: dueCert(clock) });

  assert.equal((await f.tick()).state, 'standby_claiming'); // the due cert is renewed inside a window
  assert.equal(relay.calls.standby, 1);
  clock.advance(60 * 1000);
  assert.equal((await f.tick()).state, 'standby_claiming');
  assert.equal(relay.calls.standby, 1, 'a held-cert renewal ignored the round bound');
});

test('a revision change clears the standby certificate round at once', async () => {
  const clock = fakeClock(1_000_000);
  const assignment = POOL(3);
  const relay = fakeRelay({ aliases: [standbyRow()], standbyResults: pendingResults(6) });
  const { follow: f } = makeFollow({ assignment, self: STANDBY, relay, standbyFlag: true, clock });
  const t0 = clock.now();

  assert.equal((await f.tick()).state, 'standby_claiming');
  clock.set(t0 + 16 * 60 * 1000); // stand down
  assert.equal((await f.tick()).reason, 'standby_certificate_failed');
  const calls = relay.calls.standby;

  assignment.revision = 4; // a fresh assignment authority
  relay.setAliases([standbyRow({ epoch: 4 })]);
  const after = await f.tick();
  assert.equal(relay.calls.standby, calls + 1, 'a revision change did not clear the stand-down');
  assert.equal(after.state, 'standby_claiming');
});

test('a plain relay error is NOT bounded by the round: it retries on the very next tick', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({
    aliases: [standbyRow()],
    standbyResults: [{ ok: false, code: 'relay_busy' }, { ok: true, slug: 'mac', hostname: HOST, epoch: 3, standby: 'held' }],
  });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });

  assert.equal((await f.tick()).reason, 'relay_busy');
  // Same clock instant: the certificate cadence must not gate a non-pending failure.
  assert.equal((await f.tick()).state, 'standby_held');
  assert.equal(relay.calls.standby, 2, 'a plain relay error was bounded as if it were certificate_pending');
});

/* ------------------------------------------------------------------------------------------------
 * The refusal latch — at most one write per revision
 * ---------------------------------------------------------------------------------------------- */

test('a latchable refusal blocks with its code and is not retried at the same revision', async () => {
  const assignment = POOL(3);
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({
    aliases: [standbyRow()],
    standbyResults: [{ ok: false, code: 'alias_stale_epoch' }, { ok: true, slug: 'mac', hostname: HOST }],
  });
  const { follow: f } = makeFollow({ assignment, self: STANDBY, relay, standbyFlag: true, clock });

  const first = await f.tick();
  assert.equal(first.state, 'blocked');
  assert.equal(first.reason, 'alias_stale_epoch');
  assert.equal(relay.calls.standby, 1);

  // Same revision: NOTHING is retried — not the write, not even the read.
  const second = await f.tick();
  assert.equal(second.state, 'blocked');
  assert.equal(second.reason, 'alias_stale_epoch');
  assert.equal(relay.calls.standby, 1, 'a latched refusal was retried');
  assert.equal(relay.calls.list, 1, 'a latched refusal re-read the relay');

  // A new assignment revision releases the latch.
  assignment.revision = 4;
  relay.setAliases([standbyRow({ epoch: 4 })]);
  const third = await f.tick();
  assert.equal(third.state, 'standby_held', JSON.stringify(third));
  assert.equal(relay.calls.standby, 2);
});

test('standby_not_enabled and standby_epoch_ahead latch too; other codes do not', async () => {
  const clock = fakeClock(1_000_000);
  for (const code of ['standby_not_enabled', 'standby_epoch_ahead']) {
    const relay = fakeRelay({ aliases: [standbyRow()], standbyResults: [{ ok: false, code }] });
    const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });
    assert.equal((await f.tick()).reason, code);
    assert.equal((await f.tick()).reason, code, `${code} did not latch`);
    assert.equal(relay.calls.standby, 1, `${code} was retried`);
  }

  // A code that is NOT latched is retried each tick (it may be transient).
  const relay = fakeRelay({ aliases: [standbyRow()], standbyResults: [{ ok: false, code: 'relay_busy' }] });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: STANDBY, relay, standbyFlag: true, clock });
  assert.equal((await f.tick()).reason, 'relay_busy');
  assert.equal((await f.tick()).state, 'standby_held'); // the queued refusal is spent; the retry succeeds
  assert.equal(relay.calls.standby, 2, 'a non-latching code was not retried');
});

/* ------------------------------------------------------------------------------------------------
 * The coordinator is unchanged — the claim path is the same with the flag on
 * ---------------------------------------------------------------------------------------------- */

test('self as COORDINATOR with the flag on keeps today’s claim path (never the standby path)', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay({ aliases: [] });
  const { follow: f } = makeFollow({ assignment: POOL(3), self: COORD, relay, standbyFlag: true, clock });

  const claimed = await f.tick();
  assert.equal(claimed.state, 'claimed');
  assert.equal(relay.calls.claim, 1);
  assert.equal(relay.calls.standby, 0, 'the coordinator took the standby path');

  const held = await f.tick();
  assert.equal(held.state, 'claimed'); // no alias row yet in this fake, so it claims again
  assert.equal(relay.calls.standby, 0);
});

/* ------------------------------------------------------------------------------------------------
 * The fleet fact gains servingStandby (additive; the UI renders it)
 * ---------------------------------------------------------------------------------------------- */

test('phoneOriginFact carries servingStandby, defaulting to false', () => {
  const at = 1_000_000;
  const serving = follow.phoneOriginFact(
    { state: 'standby_serving', slug: 'mac', hostname: HOST, epoch: 3, servingStandby: true, checkedAt: new Date(at).toISOString() },
    at,
    'ctm-standby',
  );
  assert.equal(serving.servingStandby, true);
  assert.equal(serving.state, 'standby_serving');

  const held = follow.phoneOriginFact({ state: 'standby_held', slug: 'mac', epoch: 3 }, at, 'ctm-standby');
  assert.equal(held.servingStandby, false, 'a non-serving verdict reads false, never undefined');
});

/* ------------------------------------------------------------------------------------------------
 * The adapter's standby verb — the CLI exit contract
 * ---------------------------------------------------------------------------------------------- */

/** A fake child run: `execFile(file, args, options, cb)` answering on the next tick. */
function fakeRun(events, seen) {
  return (file, args, options, callback) => {
    seen.push({ file, args, options });
    process.nextTick(() => callback(events.error || null, events.stdout || '', events.stderr || ''));
    return { pid: 1 };
  };
}

function exitError(code) {
  const error = new Error(`Command failed: ${code}`);
  error.code = code;
  return error;
}

test('adapter: alias standby (exit 0) is ok; a relay refusal (exit 2) and no_certificate (exit 3) carry their code', async () => {
  const seen = [];
  const ok = follow.createRelayClient({
    dataDir: '/fixture/data',
    clientBin: 'relay-client-stub',
    execPath: 'node',
    execFile: fakeRun({ stdout: `${JSON.stringify({ ok: true, slug: 'mac', hostname: HOST, epoch: 3, standby: 'held' })}\n` }, seen),
  });
  const registered = await ok.standby('mac', 3);
  assert.equal(registered.ok, true);
  assert.equal(registered.hostname, HOST);
  assert.deepEqual(seen[0].args.slice(1, 5), ['alias', 'standby', 'mac', '--epoch']);

  const refused = follow.createRelayClient({
    dataDir: '/fixture/data',
    clientBin: 'relay-client-stub',
    execPath: 'node',
    execFile: fakeRun({ error: exitError(2), stdout: `${JSON.stringify({ ok: false, code: 'standby_not_enabled' })}\n` }, []),
  });
  assert.deepEqual(await refused.standby('mac', 3), { ok: false, code: 'standby_not_enabled' });

  const noCert = follow.createRelayClient({
    dataDir: '/fixture/data',
    clientBin: 'relay-client-stub',
    execPath: 'node',
    execFile: fakeRun({ error: exitError(3), stdout: `${JSON.stringify({ ok: false, code: 'no_certificate' })}\n` }, []),
  });
  assert.equal((await noCert.standby('mac', 3)).code, 'no_certificate');
});

test('the standby flag name is the documented constant', () => {
  assert.equal(follow.STANDBY_FLAG, 'CTM_RELAY_STANDBY_TAKEOVER');
});
