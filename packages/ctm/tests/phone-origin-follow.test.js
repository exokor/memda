'use strict';

// @test-inputs: ../lib/phone-origin-follow.js ../lib/connection-alerts.js

// The follow reconciler: its acceptance behaviour, plus the
// `certificate_pending` state it introduces.
//
// Everything here is driven through the module's own seams — a fake relay client (call counters), a
// fake clock and a fake policy — so no test spawns a process, opens a db or reads a real data dir.

const test = require('node:test');
const assert = require('node:assert/strict');

const follow = require('../lib/phone-origin-follow');
const { createPhoneOriginAlert } = require('../lib/connection-alerts');

const SELF = 'ctm-self-3456';
const COORDINATOR_ASSIGNMENT = (revision) => ({ coordinatorIds: [SELF], revision });

/* ------------------------------------------------------------------------------------------------
 * Fakes
 * ---------------------------------------------------------------------------------------------- */

/** A relay client double: counts every call and serves queued claim verdicts in order. */
function fakeRelay(options = {}) {
  const calls = { list: 0, claim: 0, claimArgs: [] };
  const claimQueue = Array.isArray(options.claimResults) ? [...options.claimResults] : [];
  let aliases = options.aliases || [];
  return {
    calls,
    setAliases(next) { aliases = next; },
    async list() {
      calls.list += 1;
      if (options.listThrows) throw new Error('boom');
      return { ok: true, aliases };
    },
    async claim(slug, epoch) {
      calls.claim += 1;
      calls.claimArgs.push({ slug, epoch });
      if (options.claimThrows) throw new Error('boom');
      const next = claimQueue.length ? claimQueue.shift() : { ok: true, slug, hostname: `${slug}.r.memda.sh` };
      return next;
    },
  };
}

function fakeClock(start) {
  let value = start;
  return { now: () => value, set: (next) => { value = next; }, advance: (ms) => { value += ms; return value; } };
}

function makeFollow(options = {}) {
  const clock = options.clock || fakeClock(Date.now());
  return {
    clock,
    follow: follow.createPhoneOriginFollow({
      readAssignment: () => options.assignment || null,
      selfInstanceId: options.self === undefined ? SELF : options.self,
      readPolicy: () => (options.policy === undefined ? { enabled: true } : options.policy),
      relayClient: options.relay || null,
      flagEnabled: () => options.flag !== false,
      now: () => clock.now(),
      log: () => {},
    }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * The flag
 * ---------------------------------------------------------------------------------------------- */

test('the flag off blocks the follow and never touches the relay', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(3), relay, flag: false });
  const result = await f.tick();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'flag_off');
  assert.equal(relay.calls.list, 0);
  assert.equal(relay.calls.claim, 0);
});

/* ------------------------------------------------------------------------------------------------
 * A non-coordinator never calls the relay
 * ---------------------------------------------------------------------------------------------- */

test('a non-coordinator reports not_coordinator and never calls the relay', async () => {
  const relay = fakeRelay();
  const { follow: f } = makeFollow({
    assignment: { coordinatorIds: ['ctm-other-3456'], revision: 7 },
    relay,
  });
  const result = await f.tick();
  assert.equal(result.state, 'not_coordinator');
  assert.equal(relay.calls.list, 0); // not even the read
  assert.equal(relay.calls.claim, 0);
});

test('no coordinator assigned (or unreadable assignment) is not_coordinator, never a claim', async () => {
  const relay = fakeRelay();
  const empty = makeFollow({ assignment: { coordinatorIds: [], revision: 1 }, relay });
  assert.equal((await empty.follow.tick()).state, 'not_coordinator');
  const missing = makeFollow({ assignment: null, relay });
  assert.equal((await missing.follow.tick()).state, 'not_coordinator');
  assert.equal(relay.calls.list, 0);
  assert.equal(relay.calls.claim, 0);
});

/* ------------------------------------------------------------------------------------------------
 * Not enrolled is blocked and visible
 * ---------------------------------------------------------------------------------------------- */

test('the coordinator with no relay enrolment blocks with relay_not_enrolled', async () => {
  const relay = fakeRelay();
  const disabled = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay, policy: { enabled: false } });
  const result = await disabled.follow.tick();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'relay_not_enrolled');
  assert.equal(relay.calls.list, 0);
  assert.equal(relay.calls.claim, 0);

  const absent = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay, policy: null });
  assert.equal((await absent.follow.tick()).reason, 'relay_not_enrolled');
  assert.equal(relay.calls.list, 0);
});

test('a block longer than 5 min raises exactly one connection_broken per (reason, since)', async () => {
  const dispatched = [];
  const notices = [];
  const alert = createPhoneOriginAlert({
    dispatchMobile: (n) => { dispatched.push(n); },
    notifyDesktop: (title, body) => { notices.push({ title, body }); },
    log: { warn() {} },
  });
  const since = Date.now() - 6 * 60 * 1000; // six minutes ago: past the alert threshold
  const status = { state: 'blocked', reason: 'relay_not_enrolled', slug: 'mac', at: since, since };
  const key = alert.check(status);
  assert.ok(key && key.includes('relay_not_enrolled'), 'the key carries the reason');
  assert.ok(key.endsWith(String(since)), 'the key carries the break since');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].category, 'connection_broken');
  assert.equal(dispatched[0].stateKey, key);
  assert.equal(notices.length, 1);
  // Idempotent per (reason, since): the same block is ONE record however many ticks observe it.
  assert.equal(alert.check(status), null);
  assert.equal(dispatched.length, 1);
});

test('a young block, a claiming state and a held state raise nothing', async () => {
  const dispatched = [];
  const alert = createPhoneOriginAlert({ dispatchMobile: (n) => dispatched.push(n), notifyDesktop() {}, log: { warn() {} } });
  const now = Date.now();
  assert.equal(alert.check({ state: 'blocked', reason: 'relay_not_enrolled', at: now, since: now }), null);
  assert.equal(alert.check({ state: 'claiming', reason: 'certificate_pending', at: now, since: now - 60 * 60 * 1000 }), null);
  assert.equal(alert.check({ state: 'held', at: now, since: now - 60 * 60 * 1000 }), null);
  assert.equal(alert.check(null), null);
  assert.equal(dispatched.length, 0);

  // ...and a held period CLEARS the keys, so the NEXT break is a new alert.
  const old = now - 6 * 60 * 1000;
  assert.ok(alert.check({ state: 'blocked', reason: 'relay_not_enrolled', at: old, since: old }));
  assert.equal(alert.check({ state: 'held', at: now, since: now }), null);
  assert.ok(alert.check({ state: 'blocked', reason: 'relay_not_enrolled', at: old, since: old }));
  assert.equal(dispatched.length, 2);
});

/* ------------------------------------------------------------------------------------------------
 * Prepare, commit, then held
 * ---------------------------------------------------------------------------------------------- */

test('the alias elsewhere -> claim commits (claimed), the next tick reports held', async () => {
  const relay = fakeRelay({ aliases: [], claimResults: [{ ok: true, slug: 'mac', hostname: 'box-b.relay.example.test' }] });
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(5), relay, policy: { enabled: true, phoneOrigin: 'mac' } });

  const claimed = await f.tick();
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.slug, 'mac');
  assert.equal(claimed.epoch, 5);
  assert.equal(relay.calls.claim, 1);
  assert.deepEqual(relay.calls.claimArgs[0], { slug: 'mac', epoch: 5 });

  // The relay now routes the name here, at an epoch >= the assignment revision.
  relay.setAliases([{ slug: 'mac', hostname: 'box-b.relay.example.test', role: 'target', epoch: 5 }]);
  const held = await f.tick();
  assert.equal(held.state, 'held');
  assert.equal(held.hostname, 'box-b.relay.example.test');
  assert.equal(relay.calls.claim, 1, 'a held alias is never re-claimed');
});

test('the alias already targets this machine at epoch >= revision -> held, no claim', async () => {
  const relay = fakeRelay({ aliases: [{ slug: 'mac', hostname: 'box-b.relay.example.test', role: 'target', epoch: 9 }] });
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(4), relay });
  const result = await f.tick();
  assert.equal(result.state, 'held');
  assert.equal(result.epoch, 9);
  assert.equal(relay.calls.claim, 0);
});

test('an alias targeting another machine at a higher epoch still claims at this revision', async () => {
  // role is null for a caller that is neither target nor pending: this box must claim.
  const relay = fakeRelay({ aliases: [{ slug: 'mac', hostname: 'box-b.relay.example.test', role: null, epoch: 1 }] });
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(6), relay, claimResults: [{ ok: true, slug: 'mac' }] });
  const result = await f.tick();
  assert.equal(result.state, 'claimed');
  assert.equal(relay.calls.claim, 1);
});

/* ------------------------------------------------------------------------------------------------
 * Certificate pending is CLAIMING, and it is retried
 * ---------------------------------------------------------------------------------------------- */

test('no_certificate reports claiming/certificate_pending and the next tick retries the claim', async () => {
  const relay = fakeRelay({
    aliases: [],
    claimResults: [
      { ok: false, code: 'no_certificate', step: 'certificate', slug: 'mac', hostname: 'box-b.relay.example.test' },
      { ok: true, slug: 'mac', hostname: 'box-b.relay.example.test' },
    ],
  });
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(3), relay });

  const pending = await f.tick();
  assert.equal(pending.state, 'claiming');
  assert.equal(pending.reason, 'certificate_pending');
  assert.notEqual(pending.state, 'blocked');

  const claimed = await f.tick();
  assert.equal(claimed.state, 'claimed');
  assert.equal(relay.calls.claim, 2, 'certificate pending is retried every tick');
});

/* ------------------------------------------------------------------------------------------------
 * A stale epoch latches until the assignment revision moves
 * ---------------------------------------------------------------------------------------------- */

test('alias_stale_epoch blocks with that code and never retries until the revision changes', async () => {
  const assignment = COORDINATOR_ASSIGNMENT(3);
  const relay = fakeRelay({
    aliases: [],
    claimResults: [
      { ok: false, code: 'alias_stale_epoch', step: 'commit' },
      { ok: true, slug: 'mac' },
    ],
  });
  const { follow: f } = makeFollow({ assignment, relay });

  const first = await f.tick();
  assert.equal(first.state, 'blocked');
  assert.equal(first.reason, 'alias_stale_epoch');
  assert.equal(relay.calls.claim, 1);
  assert.equal(relay.calls.list, 1);

  // Same revision: nothing is retried — not the claim, not even the read.
  const second = await f.tick();
  assert.equal(second.reason, 'alias_stale_epoch');
  assert.equal(relay.calls.claim, 1);
  assert.equal(relay.calls.list, 1);

  // A new assignment revision releases the latch.
  assignment.revision = 4;
  const third = await f.tick();
  assert.equal(third.state, 'claimed');
  assert.equal(relay.calls.claim, 2);
  assert.equal(relay.calls.list, 2);
});

/* ------------------------------------------------------------------------------------------------
 * every other relay/client failure is blocked with its code
 * ---------------------------------------------------------------------------------------------- */

test('a relay refusal other than the two named codes is blocked with that code', async () => {
  const relay = fakeRelay({ aliases: [], claimResults: [{ ok: false, code: 'alias_not_prepared', step: 'commit' }] });
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay });
  const result = await f.tick();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'alias_not_prepared');
});

test('an unreachable relay (thrown or {ok:false}) is blocked, never claimed', async () => {
  const throwing = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay: fakeRelay({ listThrows: true }) });
  assert.equal((await throwing.follow.tick()).reason, 'relay_unreachable');
  const refused = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay: fakeRelay({ aliases: [], claimResults: [{ ok: false, code: 'relay_not_enrolled' }] }) });
  assert.equal((await refused.follow.tick()).reason, 'relay_not_enrolled');
});

/* ------------------------------------------------------------------------------------------------
 * status() — the Machines-page read
 * ---------------------------------------------------------------------------------------------- */

test('status() reports the last verdict with its tick time, and `since` marks the episode', async () => {
  const clock = fakeClock(1_000_000);
  const relay = fakeRelay();
  const { follow: f } = makeFollow({ assignment: COORDINATOR_ASSIGNMENT(2), relay, policy: null, clock });
  assert.equal(f.status(), null, 'nothing before the first tick');

  const first = await f.tick();
  assert.equal(first.at, 1_000_000);
  assert.equal(first.since, 1_000_000);
  assert.equal(f.status().state, 'blocked');

  clock.advance(60_000);
  const second = await f.tick();
  assert.equal(second.at, 1_060_000, 'at advances every tick');
  assert.equal(second.since, 1_000_000, 'since is the start of the block, unchanged');
});

/* ------------------------------------------------------------------------------------------------
 * the relay CLI adapter — the plugin client's documented exit contract
 * ---------------------------------------------------------------------------------------------- */

/** A fake child run: `execFile(file, args, options, cb)` answering on the next tick. */
function fakeRun(events, seen) {
  return (file, args, options, callback) => {
    seen.push({ file, args, options });
    process.nextTick(() => {
      const error = events.error || null;
      callback(error, events.stdout || '', events.stderr || '');
    });
    return { pid: 1 };
  };
}

/** An `execFile`-shaped refusal: node attaches the exit code to `error.code`. */
function exitError(code, stderr) {
  const error = new Error(`Command failed: ${code}`);
  error.code = code;
  error.stderr = stderr || '';
  return error;
}

function adapterFor(events, seen) {
  return follow.createRelayClient({
    dataDir: '/fixture/data',
    clientBin: 'relay-client-stub',
    execPath: 'node',
    instanceId: 'inst-1',
    listTimeoutMs: 5000,
    claimTimeoutMs: 5000,
    execFile: fakeRun(events, seen),
  });
}

test('adapter: alias list exit 0 parses the aliases and passes the four plugin paths', async () => {
  const seen = [];
  const client = adapterFor({ stdout: `${JSON.stringify({ aliases: [{ slug: 'mac', role: 'target', epoch: 3 }] })}\n` }, seen);
  const result = await client.list();
  assert.equal(result.ok, true);
  assert.deepEqual(result.aliases, [{ slug: 'mac', role: 'target', epoch: 3 }]);
  assert.equal(seen[0].file, 'node');
  assert.equal(seen[0].args[0], 'relay-client-stub');
  assert.deepEqual(seen[0].args.slice(1, 3), ['alias', 'list']);
  for (const flag of ['--config', '--state', '--policy', '--instance']) {
    assert.ok(seen[0].args.includes(flag), `args carry ${flag}`);
  }
  assert.equal(seen[0].options.timeout, 5000);
});

test('adapter: a relay refusal (exit 2) carries its code; no_certificate (exit 3) is preserved', async () => {
  const stale = adapterFor({ error: exitError(2), stdout: `${JSON.stringify({ ok: false, code: 'alias_stale_epoch' })}\n` }, []);
  const staleResult = await stale.claim('mac', 3);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, 'alias_stale_epoch');

  const noCert = adapterFor({ error: exitError(3), stdout: `${JSON.stringify({ ok: false, code: 'no_certificate', hostname: 'box-b.relay.example.test' })}\n` }, []);
  const noCertResult = await noCert.claim('mac', 3);
  assert.equal(noCertResult.ok, false);
  assert.equal(noCertResult.code, 'no_certificate');
  assert.equal(noCertResult.hostname, 'box-b.relay.example.test');
});

test('adapter: a committed claim (exit 0) reports ok with the relay hostname', async () => {
  const seen = [];
  const client = adapterFor({ stdout: `${JSON.stringify({ ok: true, slug: 'mac', hostname: 'box-b.relay.example.test', epoch: 4 })}\n` }, seen);
  const result = await client.claim('mac', 4);
  assert.equal(result.ok, true);
  assert.equal(result.hostname, 'box-b.relay.example.test');
  assert.deepEqual(seen[0].args.slice(1, 5), ['alias', 'claim', 'mac', '--epoch']);
});

test('adapter: an unlaunchable client and an unreadable line are refusals, never a throw', async () => {
  const throwing = follow.createRelayClient({
    dataDir: '/fixture/data',
    clientBin: 'relay-client-stub',
    execPath: 'node',
    execFile: () => { throw new Error('ENOENT'); },
  });
  const listed = await throwing.list();
  assert.equal(listed.ok, false);
  assert.equal(listed.code, 'alias_list_failed');

  const garbage = adapterFor({ error: exitError(2), stdout: 'not json\n' }, []);
  assert.equal((await garbage.claim('mac', 1)).code, 'alias_claim_failed');
});

test('adapter: the default slug and flag names are the documented constants', () => {
  assert.equal(follow.FLAG, 'CTM_RELAY_FOLLOWS_COORDINATOR');
  assert.equal(follow.DEFAULT_SLUG, 'mac');
  assert.ok(follow.defaultClientBin().endsWith('ctm-relay-client.js'));
});
