'use strict';

// @test-inputs: ../lib/relay-budget.js ../lib/relay-budget-registry.js ../lib/peer-traffic-accounting.js
//
// The relay byte budget — the ONE admission
// decision, unit-tested with injected fakes (ledger, clock, log, role, own hosts, switch). Nothing here
// opens a socket, a data dir or the real ledger; every host, peer id and path is SYNTHETIC.

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createRelayBudget } = require('../lib/relay-budget');
const registry = require('../lib/relay-budget-registry');
const accounting = require('../lib/peer-traffic-accounting');

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const RELAY_HOST = 'relay.example.test';
const OWN_RELAY = 'own-relay.example.test';
const HOUR_MS = 60 * 60 * 1000;

/** A ledger whose rollup answers a fixed set of rows. */
function fixedLedger(rows = []) {
  return { rollup: () => rows };
}

/** A row shaped exactly as lib/peer-traffic-accounting.js `rollup` hands back. */
function relayRow(stream, bytes) {
  return { stream, direction: 'out', via: 'relay', bytes, count: 1 };
}

/** A budget with sane test defaults; every knob stays overridable per test. */
function budget(overrides = {}) {
  return createRelayBudget({
    ledger: fixedLedger(),
    nowMs: () => Date.UTC(2026, 0, 2, 12, 0, 0),
    isDevRole: () => false,
    ownRelayHosts: () => [],
    log: () => {},
    enabled: () => true,
    ...overrides,
  });
}

afterEach(() => {
  accounting._resetPeerTrafficLedgerForTests();
});

describe('admit — the decision order', () => {
  test('a `never` feature is refused whatever the day holds', () => {
    const b = budget();
    assert.deepEqual(b.admit({ purpose: 'box-replica', host: RELAY_HOST }), { ok: false, feature: 'box-replica', reason: 'relay_policy_never' });
    assert.equal(b.admit({ purpose: 'memory-join', host: RELAY_HOST }).reason, 'relay_policy_never');
  });

  test('an `allow` feature is admitted', () => {
    const b = budget();
    assert.deepEqual(b.admit({ purpose: 'session-forward:open', host: RELAY_HOST }), { ok: true, feature: 'session-forward' });
    assert.deepEqual(b.admit({ purpose: 'hub-bridge:navigate', host: RELAY_HOST }), { ok: true, feature: 'hub-bridge' });
  });

  test('a `budget` feature is admitted under its cap and refused once the day is spent', () => {
    const under = budget({ ledger: fixedLedger([relayRow('memory-sync', 512 * MiB - 1)]) });
    const verdict = under.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 1 });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.feature, 'memory-sync');
    assert.equal(typeof verdict.release, 'function');

    const over = budget({ ledger: fixedLedger([relayRow('memory-sync', 512 * MiB)]) });
    assert.deepEqual(over.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 1 }), { ok: false, feature: 'memory-sync', reason: 'relay_budget_exhausted' });
  });

  test('the disabled switch admits everything, including a `never` feature, and counts nothing', () => {
    const b = budget({ enabled: () => false, isDevRole: () => true, ownRelayHosts: () => [RELAY_HOST] });
    for (const purpose of ['box-replica', 'memory-sync', undefined]) {
      assert.equal(b.admit({ purpose, host: RELAY_HOST, bodyBytes: 10 * GiB }).ok, true, String(purpose));
    }
    assert.equal(b.usedToday('box-replica'), 0);
  });

  test('a dial to this box\'s OWN relay host is refused before any policy row is read', () => {
    const b = budget({ ownRelayHosts: () => [OWN_RELAY] });
    assert.deepEqual(b.admit({ purpose: 'memory-sync', host: OWN_RELAY }), { ok: false, feature: 'memory-sync', reason: 'relay_self_dial' });
    // A host UNDER the own relay host is the same host (the relay rule's label boundary).
    assert.equal(b.admit({ purpose: 'memory-sync', host: `a.${OWN_RELAY}` }).reason, 'relay_self_dial');
    // A suffix that is not on a label boundary is a different host.
    assert.equal(b.admit({ purpose: 'memory-sync', host: `${OWN_RELAY}.evil.test` }).ok, true);
    // A different host is unaffected, and `host:port` / scheme forms compare equal.
    assert.equal(b.admit({ purpose: 'memory-sync', host: `${OWN_RELAY}:8443` }).reason, 'relay_self_dial');
    assert.equal(b.admit({ purpose: 'memory-sync', host: `https://${OWN_RELAY}/x` }).reason, 'relay_self_dial');
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST }).ok, true);
  });

  test('a dev instance never sends a `budget` feature, but still admits and refuses the other rows', () => {
    const b = budget({ isDevRole: () => true });
    assert.deepEqual(b.admit({ purpose: 'memory-sync', host: RELAY_HOST }), { ok: false, feature: 'memory-sync', reason: 'relay_policy_dev_instance' });
    assert.equal(b.admit({ purpose: 'hub-bridge:landing.forward', host: RELAY_HOST }).reason, 'relay_policy_dev_instance');
    // `allow` is still allowed on a dev instance, and `never` still reads `never` (it is checked first).
    assert.equal(b.admit({ purpose: 'session-forward:open', host: RELAY_HOST }).ok, true);
    assert.equal(b.admit({ purpose: 'box-replica', host: RELAY_HOST }).reason, 'relay_policy_never');
  });

  test('the ingress side resolves its feature from the route, and an upgrade is never refused', () => {
    const b = budget();
    assert.deepEqual(b.admit({ side: 'ingress', method: 'POST', pathname: '/api/pool/replica/v1/begin' }), { ok: false, feature: 'box-replica', reason: 'relay_policy_never' });
    const sync = b.admit({ side: 'ingress', method: 'POST', pathname: '/api/sync/brain/v2/apply', bodyBytes: 0 });
    assert.equal(sync.ok, true);
    assert.equal(sync.feature, 'memory-sync');
    assert.equal(b.admit({ side: 'ingress', method: 'GET', pathname: '/api/hub-bridge/x' }).ok, true);
  });
});

describe('usedToday — the UTC-day relay bytes, read from the persisted ledger', () => {
  test('sums only relay rows for this feature, mapping dial streams and ingress spans', () => {
    const b = budget({
      ledger: fixedLedger([
        relayRow('memory-sync', 10),
        relayRow('ingress:memory-sync', 5),
        { stream: 'memory-sync', direction: 'out', via: 'lan', bytes: 1000, count: 1 },
        { stream: 'memory-sync', direction: 'out', via: 'direct', bytes: 2000, count: 1 },
        relayRow('box-replica', 7000),
      ]),
    });
    assert.equal(b.usedToday('memory-sync'), 15);
    assert.equal(b.usedToday('box-replica'), 7000);
    assert.equal(b.usedToday('sync-manifest'), 0);
  });

  test('an unreadable ledger reads zero rather than throwing', () => {
    const b = budget({ ledger: { rollup: () => { throw new Error('synthetic_ledger_fault'); } } });
    assert.equal(b.usedToday('memory-sync'), 0);
    // A `never` feature is still refused with an unreadable ledger.
    assert.equal(b.admit({ purpose: 'box-replica', host: RELAY_HOST }).reason, 'relay_policy_never');
  });

  test('the day boundary is UTC midnight — yesterday does not count', () => {
    // The budget is handed a clock just after UTC midnight; the ledger is asked with that boundary.
    const asked = [];
    const b = budget({
      nowMs: () => Date.UTC(2026, 0, 2, 0, 0, 1),
      ledger: { rollup: (options) => { asked.push(options.sinceMs); return []; } },
    });
    b.usedToday('memory-sync');
    assert.deepEqual(asked, [Date.UTC(2026, 0, 2, 0, 0, 0)]);
  });

  test('counts bytes the real accounting ledger recorded through the module-level recorder', () => {
    const ledger = accounting.createPeerTrafficLedger({ filePath: null, setIntervalFn: () => null, clearIntervalFn: () => {} });
    accounting._setPeerTrafficLedgerForTests(ledger);
    const nowMs = Date.UTC(2026, 0, 2, 12, 0, 0);
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'memory-sync', direction: 'out', bytes: 3 * MiB, via: 'relay', nowMs });
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'ingress:memory-sync', direction: 'in', bytes: MiB, via: 'relay', nowMs });
    accounting.noteBytes({ peerId: 'ctm-peer-a', stream: 'memory-sync', direction: 'out', bytes: 9 * MiB, via: 'lan', nowMs });

    const b = budget({ ledger: accounting, nowMs: () => nowMs });
    assert.equal(b.usedToday('memory-sync'), 4 * MiB);
  });
});

describe('reservations — synchronous check-and-reserve', () => {
  test('a reservation counts against the cap until it is released', () => {
    const b = budget();
    const first = b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 512 * MiB });
    assert.equal(first.ok, true);
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 1 }).reason, 'relay_budget_exhausted');
    first.release();
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 1 }).ok, true);
  });

  test('a released reservation is not double-counted and a second release is a no-op', () => {
    const b = budget();
    const verdict = b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: MiB });
    verdict.release();
    verdict.release();
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 512 * MiB - MiB }).ok, true);
  });

  test('a zero-byte admit reserves nothing and needs no release', () => {
    const b = budget();
    const verdict = b.admit({ purpose: 'memory-sync', host: RELAY_HOST });
    assert.equal(verdict.ok, true);
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 512 * MiB }).ok, true, 'the cap is still whole');
  });

  test('two features never share a reservation', () => {
    const b = budget();
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST, bodyBytes: 512 * MiB }).ok, true);
    assert.equal(b.admit({ purpose: 'hub-bridge:landing.forward', host: RELAY_HOST, bodyBytes: 2 * GiB }).ok, true);
  });
});

describe('the meta-test: 200 concurrent relay-leg admits cannot overshoot the daily cap', () => {
  test('admitted bytes stay within 64 MiB + one body for a 64 MiB budget', async () => {
    // 64 MiB is not a declared row, so the cap is exercised through a registry SHIM that answers the
    // registry's own shape with a 64 MiB `budget` row for any purpose — the same rule, a smaller cap.
    const cap = 64 * MiB;
    const shim = {
      featureForPurpose: () => ({ feature: 'unspecified', class: 'background', relay: 'budget' }),
      featureByName: () => ({ feature: 'unspecified', class: 'background', relay: 'budget', dailyBytes: cap }),
      featureForIngressRoute: registry.featureForIngressRoute,
    };
    const b = budget({ registry: shim, ledger: fixedLedger([]) });
    const results = await Promise.all(Array.from({ length: 200 }, () => Promise.resolve().then(
      () => b.admit({ purpose: 'unlisted-synthetic-feature', host: RELAY_HOST, bodyBytes: MiB }),
    )));
    const admitted = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    assert.equal(admitted.length + refused.length, 200);
    assert.equal(admitted.length, 64, 'exactly 64 bodies of 1 MiB fit a 64 MiB budget');
    assert.ok(admitted.length * MiB <= cap + MiB, 'admitted bytes never exceed the cap plus one body');
    for (const verdict of refused) assert.equal(verdict.reason, 'relay_budget_exhausted');
  });

  test('the same 200 admits all pass when the ledger already holds the day\'s bytes and is empty of cap', async () => {
    // The converse shape: a feature with no cap (`allow`) is admitted 200 times regardless of size.
    const b = budget();
    const results = await Promise.all(Array.from({ length: 200 }, () => Promise.resolve().then(
      () => b.admit({ purpose: 'session-forward:open', host: RELAY_HOST, bodyBytes: GiB }),
    )));
    assert.equal(results.filter((r) => r.ok).length, 200);
  });
});

describe('skips() and the once-per-hour log line', () => {
  test('counts each (feature, reason) once per refusal and keeps the last instant', () => {
    let now = Date.UTC(2026, 0, 2, 12, 0, 0);
    const b = budget({ nowMs: () => now });
    b.admit({ purpose: 'box-replica', host: RELAY_HOST });
    now += 1000;
    b.admit({ purpose: 'box-replica', host: RELAY_HOST });
    b.admit({ purpose: 'memory-join', host: RELAY_HOST });
    const rows = b.skips();
    assert.equal(rows.length, 2);
    const replica = rows.find((row) => row.feature === 'box-replica');
    assert.equal(replica.reason, 'relay_policy_never');
    assert.equal(replica.count, 2);
    assert.equal(replica.lastAt, Date.UTC(2026, 0, 2, 12, 0, 1));
  });

  test('logs once per (feature, reason, UTC hour), never once per refusal', () => {
    const lines = [];
    let now = Date.UTC(2026, 0, 2, 12, 0, 0);
    const b = budget({ nowMs: () => now, log: (line) => lines.push(line) });
    b.admit({ purpose: 'box-replica', host: RELAY_HOST });
    b.admit({ purpose: 'box-replica', host: RELAY_HOST });
    b.admit({ purpose: 'memory-join', host: RELAY_HOST });
    assert.equal(lines.length, 2, 'one line per feature/reason, not per refusal');
    assert.match(lines[0], /^\[relay-budget\] skip feature=box-replica reason=relay_policy_never side=send peer=- bytes=0$/);
    // A later hour logs again for the same pair.
    now += HOUR_MS;
    b.admit({ purpose: 'box-replica', host: RELAY_HOST });
    assert.equal(lines.length, 3);
    // A different (feature, reason) pair logs its own line, with the ingress side and peer.
    b.admit({ side: 'ingress', method: 'POST', pathname: '/api/sync/brain/v2/apply', bodyBytes: 600 * MiB, peerId: 'ctm-peer-b' });
    assert.equal(lines.length, 4);
    assert.match(lines[3], /^\[relay-budget\] skip feature=memory-sync reason=relay_budget_exhausted side=ingress peer=ctm-peer-b bytes=629145600$/);
  });

  test('the skip table is bounded at 64 rows', () => {
    const b = budget();
    for (let i = 0; i < 200; i += 1) {
      b.admit({ side: 'ingress', method: 'POST', pathname: `/api/pool/replica/v1/${i}` });
    }
    assert.ok(b.skips().length <= 64);
  });

  test('the log line is a diagnostic: a throwing logger never fails the admission', () => {
    const b = budget({ log: () => { throw new Error('synthetic_log_fault'); } });
    assert.equal(b.admit({ purpose: 'box-replica', host: RELAY_HOST }).reason, 'relay_policy_never');
  });
});

describe('dependency faults never fail an admission', () => {
  test('a throwing dev-role predicate is not a dev instance', () => {
    const b = budget({ isDevRole: () => { throw new Error('synthetic_role_fault'); } });
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST }).ok, true);
  });

  test('a throwing own-hosts reader refuses no self-dial', () => {
    const b = budget({ ownRelayHosts: () => { throw new Error('synthetic_hosts_fault'); } });
    assert.equal(b.admit({ purpose: 'memory-sync', host: RELAY_HOST }).ok, true);
  });

  test('a throwing switch keeps the default (enforcement on)', () => {
    const b = budget({ enabled: () => { throw new Error('synthetic_flag_fault'); } });
    assert.equal(b.admit({ purpose: 'box-replica', host: RELAY_HOST }).reason, 'relay_policy_never');
  });
});
