'use strict';

// The box's `[create-lead]` line.
//
// A Claude LEAD create can spend a large, unsplit share of its time inside `providerMs` before the PTY
// spawns. This file pins the measurement: the span clock
// (lib/session-create/lead-chain-clock.js) plus the two real modules that span it —
// `resolveSubagentPick` (pickReadMs / routeMs / originMs) and `prepareLeadWorkerProxy`
// (proxyHealthMs / routePushMs / revokeMs / settingsMs / tokenRegisterMs / tokenPersistMs).
//
// The clock is injected and `now` is a counter the stubs advance AFTER their first await, so every
// recorded span is deterministic rather than a duration this machine happened to take.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const {
  LEAD_CHAIN_KEYS, createLeadChainClock, NOOP_LEAD_CHAIN_CLOCK, orNoop, formatLeadChainLine,
} = require('../lib/session-create/lead-chain-clock');
const { resolveSubagentPick } = require('../lib/session-create/subagent-pick');
const { prepareLeadWorkerProxy, _internals } = require('../lib/session-create/lead-route-launch');

// The shared fake clock: one counter, read by the clock under test and advanced by the stubs.
const clockState = () => ({ t: 0 });

/** A stub that advances the fake clock by `ms` AFTER its first await. The span wrapping it records
 *  its start before that microtask and its end after it, so the span is exactly `ms`. */
function delayed(state, ms, value) {
  return async () => {
    await Promise.resolve();
    state.t += ms;
    return typeof value === 'function' ? value() : value;
  };
}

// ── The real prepareLeadWorkerProxy records every span, and the line's key order is fixed ──

test('prepareLeadWorkerProxy records all six spans and revokeMs=-1 with no previous owner', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  const sessionId = randomUUID();
  const token = `tok-${sessionId}`;
  // The module's in-memory owner table is process-global; a fresh session id has no previous owner,
  // which is exactly the "revokeMs runs only when a prior owner exists" case this test pins.
  _internals._leadTokensBySession.delete(sessionId);

  const deps = {
    supervisor: {
      isRunning: () => true,
      registerLeadToken: delayed(state, 30, { ok: true, token }),
    },
    readiness: {
      waitForProxyHealth: delayed(state, 10, undefined),
      pushRoutesIfNeeded: delayed(state, 20, undefined),
    },
    store: {
      setSessionLeadToken: delayed(state, 5, true),
      deleteSessionLeadToken: async () => 1, // never reached on this path; present for the leaves
    },
    settingsClient: {
      prepare: delayed(state, 50, {
        ok: true, lease: { fingerprint: 'fp-ac0a', settingsRef: 'ref-ac0a', release: async () => {} },
      }),
    },
    getNativeBaseUrl: () => 'https://127.0.0.1:45999',
  };

  const result = await prepareLeadWorkerProxy({
    sessionId,
    plannedGeneration: 1,
    providerThreadId: 'thread-ac0a',
    pickRouteAlias: 'anthropic-oauth',
    launchArgs: [],
    clock,
  }, deps);

  assert.equal(result.ok, true,
    `the preparation must succeed so every span runs: ${JSON.stringify({ reason: result.reason, detail: result.detail })}`);
  assert.equal(clock.used(), true, 'the clock saw at least one span');

  const fields = clock.fields();
  // Every span that ran is >= its stub delay (here exactly, because `now` is the counter).
  for (const [key, expected] of [
    ['proxyHealthMs', 10], ['routePushMs', 20], ['settingsMs', 50],
    ['tokenRegisterMs', 30], ['tokenPersistMs', 5],
  ]) {
    assert.ok(fields[key] >= expected, `${key} must be >= its ${expected} ms stub delay, got ${fields[key]}`);
  }
  assert.equal(fields.revokeMs, -1, 'no previous owner for this session: the revoke span never ran');
  assert.equal(fields.chainMs, 115, 'chainMs spans first start to last end: 10+20+50+30+5');
  assert.equal(fields.gapMs, 0, 'nothing un-spanned ran between the stubs');

  // The key order is the contract: the nine spans, then chainMs, then gapMs.
  assert.deepEqual(Object.keys(fields), [...LEAD_CHAIN_KEYS, 'chainMs', 'gapMs']);
  assert.deepEqual(LEAD_CHAIN_KEYS, [
    'pickReadMs', 'routeMs', 'originMs',
    'proxyHealthMs', 'routePushMs', 'revokeMs', 'settingsMs', 'tokenRegisterMs', 'tokenPersistMs',
  ], 'the nine spans, in the order the line prints them');

  const line = formatLeadChainLine({ id: sessionId, agent: 'claude', clock });
  assert.match(line, new RegExp(
    '^\\[create-lead\\] id=' + sessionId.slice(0, 8) + ' agent=claude pick=- originCache=- '
    + 'pickReadMs=-1 routeMs=-1 originMs=-1 proxyHealthMs=10 routePushMs=20 revokeMs=-1 '
    + 'settingsMs=50 tokenRegisterMs=30 tokenPersistMs=5 chainMs=115 gapMs=0$',
  ), `exact key order and values: ${line}`);

  // The printed id is the first 8 characters of the session id and nothing more.
  assert.match(line, /^\[create-lead\] id=[0-9a-f]{8} /, 'the id field is the first 8 characters');
  _internals._leadTokensBySession.delete(sessionId);
});

test('revokeMs is recorded when this session DOES have a previous owner', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  const sessionId = randomUUID();
  const store = {
    setSessionLeadToken: delayed(state, 5, true),
    deleteSessionLeadToken: delayed(state, 1, 1),
    clearStagedSessionLeadToken: async () => 1,
  };
  const deps = {
    supervisor: {
      isRunning: () => true,
      // The revoke path goes through the supervisor's own revoke; report success so the launch
      // continues (a false result blocks the launch by design — that is not this test's subject).
      revokeLeadToken: async () => ({ ok: true }),
      registerLeadToken: delayed(state, 3, { ok: true, token: `tok2-${sessionId}` }),
    },
    readiness: { waitForProxyHealth: async () => {}, pushRoutesIfNeeded: async () => {} },
    store,
    settingsClient: {
      prepare: async () => ({ ok: true, lease: { fingerprint: 'fp-2', settingsRef: 'ref-2', release: async () => {} } }),
    },
    getNativeBaseUrl: () => 'https://127.0.0.1:45999',
  };

  // A prior owner for this exact session id: `revokeLeadRouteForSessionAsync` must run and report ok.
  _internals._leadTokensBySession.set(sessionId, {
    token: `prior-${sessionId}`, ctmSessionId: sessionId, processGeneration: 1, providerThreadId: 'prior-thread',
    purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
    authRouteId: 'anthropic-oauth', alias: 'anthropic-oauth',
    nativeTransport: 'mtls-v1', nativeCertFingerprint: 'fp-prior', nativeSettingsRef: 'ref-prior',
  });
  try {
    const result = await prepareLeadWorkerProxy({
      sessionId, plannedGeneration: 2, providerThreadId: 'thread-ac0a-b', launchArgs: [], clock,
    }, deps);
    assert.equal(result.ok, true,
      `the preparation must succeed: ${JSON.stringify({ reason: result.reason, detail: result.detail })}`);
    assert.ok(clock.fields().revokeMs >= 0, 'revokeMs is recorded once a previous owner exists');
    assert.equal(clock.fields().pickReadMs, -1, 'the pick spans belong to the other module');
  } finally {
    _internals._leadTokensBySession.delete(sessionId);
  }
});

// ── The real resolveSubagentPick records its three spans and sets the pick kind ───────────

test('resolveSubagentPick records pickReadMs/routeMs/originMs and sets pick', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  const deps = {
    memdaClient: {
      requestJson: async () => {
        await Promise.resolve();
        state.t += 40;
        return {
          status: 200,
          json: {
            effective: { lane: 'routed', model: 'delegate-model', route_id: 'route-1', source: 'session', effort: 'high' },
            ladder: [],
          },
        };
      },
    },
    readiness: {
      resolveRoute: async () => {
        await Promise.resolve();
        state.t += 25;
        return { alias: 'alias-1', baseUrl: 'https://upstream.example.com/v1', deployment: { factsRevision: 'rev-1' } };
      },
    },
    originVerdict: async () => {
      await Promise.resolve();
      state.t += 12;
      // The launch read also reports WHICH cache state answered (hit|stale|miss|none).
      return { reach: 'reachable', cache: 'hit' };
    },
  };

  const pick = await resolveSubagentPick({ ctmSessionId: 'sess-ac0b', agent: 'claude', clock }, deps);
  assert.equal(pick.kind, 'routed', `the routed lane resolves: ${JSON.stringify(pick)}`);
  assert.equal(clock.pick(), 'routed', 'the resolved kind is recorded on the clock');
  assert.equal(clock.originCache(), 'hit', 'the verdict\'s cache state is recorded on the clock');

  const fields = clock.fields();
  assert.ok(fields.pickReadMs >= 40, `pickReadMs >= the 40 ms read, got ${fields.pickReadMs}`);
  assert.ok(fields.routeMs >= 25, `routeMs >= the 25 ms resolve, got ${fields.routeMs}`);
  assert.ok(fields.originMs >= 12, `originMs >= the 12 ms verdict, got ${fields.originMs}`);
  assert.equal(fields.proxyHealthMs, -1, 'the launcher spans are not this module\'s');
  assert.equal(fields.chainMs, fields.pickReadMs + fields.routeMs + fields.originMs);
  assert.equal(fields.gapMs, 0, 'the three awaits run back to back');

  assert.match(formatLeadChainLine({ id: 'sess-ac0b', agent: 'claude', clock }),
    /^\[create-lead\] id=sess-ac0 agent=claude pick=routed originCache=hit pickReadMs=40 routeMs=25 originMs=12 /,
    'the pick kind, the origin cache state and the three spans print in order');
});

test('a create with no clock is measured by the no-op: no spans, no line', async () => {
  assert.equal(orNoop(undefined), NOOP_LEAD_CHAIN_CLOCK);
  assert.equal(orNoop(null), NOOP_LEAD_CHAIN_CLOCK);
  assert.equal(NOOP_LEAD_CHAIN_CLOCK.used(), false, 'the no-op never reports a ran span');

  const deps = {
    memdaClient: {
      requestJson: async () => {
        await Promise.resolve();
        return { status: 200, json: { effective: { lane: 'native', model: 'm', source: 'session' }, ladder: [] } };
      },
    },
  };
  // The worker/baseline path: resolveSubagentPick still runs, but on the no-op it records nothing.
  const pick = await resolveSubagentPick({ ctmSessionId: 'sess-ac0b-noclock', agent: 'claude' }, deps);
  assert.equal(pick.kind, 'native');
  assert.equal(NOOP_LEAD_CHAIN_CLOCK.used(), false, 'a clock nobody passed stays unused');
  assert.match(formatLeadChainLine({ id: 'sess-ac0b-noclock', agent: 'claude' }),
    /pick=- originCache=- pickReadMs=-1 routeMs=-1 originMs=-1 proxyHealthMs=-1 routePushMs=-1 revokeMs=-1 settingsMs=-1 tokenRegisterMs=-1 tokenPersistMs=-1 chainMs=-1 gapMs=-1$/,
    'an unrun clock prints the -1 line');
});

// ── The meta-test — a step BETWEEN two spans is gapMs, not silently attributed ────────────

test('an un-spanned 300 ms step between two spans lands in gapMs', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });

  await clock.span('pickReadMs', delayed(state, 10, 'read')());
  // Exactly the thing gapMs exists for: an await the spans do not cover, run between two spans.
  await (async () => { await Promise.resolve(); state.t += 300; })();
  await clock.span('routeMs', delayed(state, 20, 'route')());

  const fields = clock.fields();
  assert.equal(fields.chainMs, 330, 'chainMs is first start -> last end');
  assert.ok(fields.gapMs >= 300, `the 300 ms between the spans is gapMs, got ${fields.gapMs}`);
  assert.equal(fields.gapMs, 300, 'and it is the WHOLE step: the spans themselves are excluded');
});

test('with no injected step gapMs stays negligible against chainMs', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  await clock.span('pickReadMs', delayed(state, 200, 1)());
  await clock.span('routeMs', delayed(state, 300, 2)());

  const fields = clock.fields();
  assert.equal(fields.chainMs, 500);
  assert.equal(fields.gapMs, 0);
  assert.ok(fields.gapMs < 0.1 * fields.chainMs, 'back-to-back spans leave no gap');
});

// ── Span semantics — passthrough, same rejection, unknown key ─────────────────────────────

test('span rethrows the SAME error and still records the end', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  const boom = new Error('read exploded');

  await assert.rejects(
    clock.span('pickReadMs', (async () => { await Promise.resolve(); state.t += 7; throw boom; })()),
    (err) => err === boom,
    'the caller sees the identical error object',
  );
  const fields = clock.fields();
  assert.equal(fields.pickReadMs, 7, 'a rejected span still records its end');
  assert.equal(clock.used(), true, 'and counts as a ran span');

  // The no-op preserves `await v`'s semantics too — same value, same rejection.
  assert.equal(await NOOP_LEAD_CHAIN_CLOCK.span('routeMs', 'plain'), 'plain');
  await assert.rejects(NOOP_LEAD_CHAIN_CLOCK.span('routeMs', Promise.reject(boom)), (err) => err === boom);
  assert.equal(NOOP_LEAD_CHAIN_CLOCK.used(), false, '…while still recording nothing');
});

test('a non-promise value passes straight through, and an unknown key is a TypeError', async () => {
  const state = clockState();
  const clock = createLeadChainClock({ now: () => state.t });
  const value = { ok: true };

  assert.equal(await clock.span('proxyHealthMs', value), value, 'a non-promise value is returned unchanged');
  assert.equal(typeof clock.span('proxyHealthMs'), 'object', 'span always hands back a promise');
  assert.equal(await clock.span('routePushMs', 0), 0, 'a falsy value is not mistaken for "unrun"');
  assert.equal(clock.fields().routePushMs, 0);
  assert.throws(() => clock.span('notAKey', 1), TypeError, 'an unknown key is a programming error');
  assert.throws(() => clock.span(undefined, 1), TypeError);

  // A malformed clock must never fail a create: the line degrades to the -1 form.
  assert.equal(formatLeadChainLine({ id: 'x', agent: 'claude', clock: { fields: () => { throw new Error('nope'); } } }),
    '[create-lead] id=x agent=claude pick=- originCache=- pickReadMs=-1 routeMs=-1 originMs=-1 proxyHealthMs=-1 routePushMs=-1 '
    + 'revokeMs=-1 settingsMs=-1 tokenRegisterMs=-1 tokenPersistMs=-1 chainMs=-1 gapMs=-1');
});
