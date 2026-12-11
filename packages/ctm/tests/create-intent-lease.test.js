'use strict';

// The lease is what makes an in-flight create visible to the restart guard, so the clock is the
// only interesting dimension: noted => active, +119999 ms => still active, +1 ms => null.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  CREATE_INTENT_LEASE_MS,
  createIntentLease,
  noteCreateIntent,
  activeCreateIntent,
} = require('../lib/create-intent-lease');

describe('create-intent lease', function () {
  it('note() keeps active() non-null until leaseMs later, then null (injected clock)', function () {
    let clock = 1_000_000;
    const lease = createIntentLease({ now: () => clock });

    assert.strictEqual(lease.active(), null, 'an untouched lease is inert');

    lease.note('POST /api/worktrees/create', 'laptop-a');
    const first = lease.active();
    assert.ok(first, 'a noted lease is active immediately');
    assert.strictEqual(first.route, 'POST /api/worktrees/create');
    assert.strictEqual(first.forwardedBy, 'laptop-a');
    assert.strictEqual(first.at, 1_000_000);
    assert.strictEqual(first.untilMs, 1_000_000 + CREATE_INTENT_LEASE_MS);

    clock += CREATE_INTENT_LEASE_MS - 1;
    assert.ok(lease.active(), 'still active one millisecond before expiry');

    clock += 1;
    assert.strictEqual(lease.active(), null, 'expired exactly at untilMs (now() < until)');
  });

  it('the lease is 120000 ms by default and a re-note extends it', function () {
    assert.strictEqual(CREATE_INTENT_LEASE_MS, 120000);
    let clock = 0;
    const lease = createIntentLease({ now: () => clock });
    lease.note('a', '');
    clock += 60_000;
    lease.note('b', '');
    assert.strictEqual(lease.active().route, 'b');
    clock += 60_001;
    assert.ok(lease.active(), 'the second note re-armed the full window');
    clock += 60_000;
    assert.strictEqual(lease.active(), null);
  });

  it('a custom leaseMs is honored and route/forwardedBy coerce to strings', function () {
    let clock = 500;
    const lease = createIntentLease({ now: () => clock, leaseMs: 10 });
    lease.note(null, null);
    assert.deepStrictEqual(lease.active(), { route: '', forwardedBy: '', at: 500, untilMs: 510 });
    clock = 510;
    assert.strictEqual(lease.active(), null);
  });

  it('the process lease is shared, and noteCreateIntent survives a bare ctx', function () {
    const before = activeCreateIntent();
    // A ctx with no headers and no ws._ctmRequest: forwardedByOf returns '' and must not throw.
    noteCreateIntent('WS create', { ws: {} });
    const active = activeCreateIntent();
    assert.ok(active, 'the process-level lease is what the restart guard reads');
    assert.strictEqual(active.route, 'WS create');
    assert.strictEqual(active.forwardedBy, '');
    assert.ok(active.untilMs > Date.now() - 1);
    assert.ok(before === null || typeof before === 'object', 'no assertion on prior process state');
  });

  it('noteCreateIntent reads the forwarded-by hop header from an HTTP req', function () {
    noteCreateIntent('POST /api/worktrees/create', {
      headers: { 'x-ctm-forwarded-by': 'box-a' },
    });
    assert.strictEqual(activeCreateIntent().forwardedBy, 'box-a');
  });
});
