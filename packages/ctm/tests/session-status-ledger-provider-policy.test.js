'use strict';

// Session status follow-ups: an idle composer on a lease-only provider reads Idle, a hook earns
// authority per session. The table below covers the six providers whose expected values were captured from the ledger
// BEFORE the change: the hook providers and the shell must not move.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { SessionStatusLedger, EVIDENCE, PROVIDER_STATUS_POLICY } = require('../lib/session-status-ledger');

const T0 = 1_000_000_000_000;
const S = 1000;
const mk = (providerId) => new SessionStatusLedger({ sessionId: 's1', providerId, now: T0 });
const rec = (l, kind, dt, meta = {}) => l.record(kind, { at: T0 + dt, meta });
const at = (l, dt) => { const v = l.verdict(T0 + dt); return `${v.status}|${v.reason}`; };
const READS = [2 * S, 10 * S, 60 * S, 31 * 60 * S];

const SEQUENCES = {
  inputNoTurn: [[EVIDENCE.AGENT_WAITING, S, { kind: 'input', blocking: false }]],
  inputAfterStart: [[EVIDENCE.AGENT_TURN_START, S, {}], [EVIDENCE.AGENT_WAITING, 5 * S, { kind: 'input', blocking: false }]],
  approval: [[EVIDENCE.AGENT_TURN_START, S, {}], [EVIDENCE.AGENT_WAITING, 5 * S, { kind: 'approval', blocking: true }]],
  composerAfterStart: [[EVIDENCE.AGENT_TURN_START, S, {}], [EVIDENCE.AGENT_BUSY_LINE, 3 * S, {}], [EVIDENCE.AGENT_READY_COMPOSER, 9 * S, {}]],
};
const run = (provider, name) => {
  const l = mk(provider);
  for (const [k, dt, meta] of SEQUENCES[name]) rec(l, k, dt, meta);
  return READS.map((dt) => at(l, dt));
};

const NEEDS_INPUT = ['needs_you|waiting:input', 'needs_you|waiting:input', 'needs_you|waiting:input', 'idle|idle:waiting:input'];
const RUN_THEN_STALL = ['running|turn:hook-start', 'running|turn:hook-start', 'running|turn:hook-start', 'stalled|stalled:no-agent-evidence'];
const APPROVAL = Array(4).fill('needs_you|waiting:approval');
const COMPOSER = Array(4).fill('idle|idle:ready-composer');
const UNCHANGED = {
  'claude-code': { inputNoTurn: NEEDS_INPUT, inputAfterStart: RUN_THEN_STALL, approval: APPROVAL, composerAfterStart: COMPOSER },
  codex: { inputNoTurn: NEEDS_INPUT, inputAfterStart: RUN_THEN_STALL, approval: APPROVAL, composerAfterStart: COMPOSER },
  gemini: { inputNoTurn: NEEDS_INPUT, inputAfterStart: RUN_THEN_STALL, approval: APPROVAL, composerAfterStart: COMPOSER },
  shell: {
    inputNoTurn: Array(4).fill('needs_you|waiting:input'),
    inputAfterStart: ['running|probable:hook-start', ...Array(3).fill('needs_you|waiting:input')],
    approval: APPROVAL, composerAfterStart: COMPOSER,
  },
};

describe('provider table', () => {
  for (const [provider, rows] of Object.entries(UNCHANGED)) {
    for (const [name, expected] of Object.entries(rows)) {
      it(`${provider} / ${name} verdicts are unchanged`, () => assert.deepEqual(run(provider, name), expected));
    }
  }
  it('only cursor and opencode carry the two new policy fields', () => {
    for (const [id, p] of Object.entries(PROVIDER_STATUS_POLICY)) {
      const lease = id === 'cursor' || id === 'opencode';
      assert.equal(p.inputWaitIsIdle === true, lease, id);
      assert.equal(p.authoritativeWhenObserved === true, lease, id);
    }
  });
});

describe('lease-only providers', () => {
  for (const provider of ['cursor', 'opencode']) {
    it(`${provider}: a non-blocking input wait is a ready composer, Idle at 1 s, 60 s and 31 min`, () => {
      for (const name of ['inputNoTurn', 'inputAfterStart']) {
        const l = mk(provider);
        for (const [k, dt, meta] of SEQUENCES[name]) rec(l, k, dt, meta);
        for (const dt of [6 * S, 65 * S, 31 * 60 * S]) {
          const v = l.verdict(T0 + dt);
          assert.equal(v.status, 'idle', `${name} @${dt}`);
          assert.notEqual(v.status, 'needs_you');
        }
        assert.equal(l.wait, null, 'no wait recorded');
      }
    });
    it(`${provider}: a blocking approval still reads needs_you`, () => {
      assert.deepEqual(run(provider, 'approval'), APPROVAL);
      const l = mk(provider);
      rec(l, EVIDENCE.AGENT_WAITING, S, { kind: 'plan' });
      assert.equal(at(l, 2 * S), 'needs_you|waiting:plan');
    });
    it(`${provider}: the composer guard still holds for an authoritative turn a hook just opened`, () => {
      const l = mk(provider);
      l.setAuthoritative(true);
      rec(l, EVIDENCE.AGENT_TURN_START, S);
      rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { kind: 'input', blocking: false }); // repaint before any busy paint
      assert.equal(l.verdict(T0 + 3 * S).status, 'running');
      assert.equal(l.wait, null);
    });
  }
});

describe('setAuthoritative', () => {
  for (const provider of ['cursor', 'opencode']) {
    it(`${provider}: a turn start after setAuthoritative(true) is authoritative and only end, composer close or exit ends it`, () => {
      const l = mk(provider);
      assert.equal(l.policy.authoritative, false);
      l.setAuthoritative(true);
      assert.equal(l.policy.authoritative, true);
      assert.equal(Object.isFrozen(l.policy), true);
      assert.equal(PROVIDER_STATUS_POLICY[provider].authoritative, false, 'the static table is not mutated');
      rec(l, EVIDENCE.AGENT_TURN_START, S);
      const v = l.verdict(T0 + S + 5 * 60 * S);
      assert.equal(v.status, 'running');
      assert.equal(v.turn.authoritative, true);
      assert.equal(v.leaseUntil, 0, 'no lease expiry');
      rec(l, EVIDENCE.AGENT_TURN_END, 20 * S);
      assert.equal(l.verdict(T0 + 21 * S).status, 'idle');
    });
  }
  it('is a no-op for a provider that does not earn authority', () => {
    for (const provider of ['claude-code', 'codex', 'gemini', 'shell']) {
      const l = mk(provider);
      const before = l.policy;
      l.setAuthoritative(true);
      assert.equal(l.policy, before, provider);
      assert.equal(l.policy.authoritative, PROVIDER_STATUS_POLICY[provider].authoritative);
    }
  });
  it('setAuthoritative(false) returns to lease-only', () => {
    const l = mk('cursor');
    l.setAuthoritative(true);
    l.setAuthoritative(false);
    assert.equal(l.policy.authoritative, false);
  });
});
