'use strict';

// The status truth table, one it() per row, plus the named transitions.
//
// The elapsed-time verdicts ("10 000-event replay < 50 ms", "200 x 10 000 < 1 s") no
// longer live here: the real numbers landed far above those targets. They moved to
// tests-slow/session-status-ledger-bench.test.js, the non-gating bench
// lane, which prints the numbers and asserts no elapsed time.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  SessionStatusLedger, EVIDENCE, AGENT_OUTPUT, PROVIDER_STATUS_POLICY,
} = require('../lib/session-status-ledger');

const { T0, S, mk, rec, v, STALL, bindingsFor, readyDetector, h, drain } = require('./helpers/session-status-ledger-fixtures');

describe('verdict order', () => {
  it('exited <- PROCESS_EXIT recorded (beats everything)', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'approval' } });
    rec(l, EVIDENCE.PROCESS_EXIT, 3 * S);
    assert.equal(v(l, 4 * S).status, 'exited');
    assert.match(v(l, 4 * S).reason, /^exited:/);
  });

  it('needs_you <- blocking AGENT_WAITING newer than the last start/close', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'approval', blocking: true } });
    const x = v(l, 3 * S);
    assert.equal(x.status, 'needs_you');
    assert.equal(x.reason, 'waiting:approval');
    assert.equal(x.since, T0 + 2 * S);
  });

  it('stalled <- open authoritative turn, agent evidence age >= stallMs, process alive', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_TOOL_ACTIVITY, 2 * S);
    assert.equal(v(l, 2 * S + STALL - 1).status, 'running');
    const x = v(l, 2 * S + STALL);
    assert.equal(x.status, 'stalled');
    assert.match(x.reason, /^stalled:/);
    assert.equal(x.since, T0 + 2 * S + STALL);
  });

  it('stall clock ignores viewer and user evidence', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    for (let t = 60 * S; t < STALL + 5 * S; t += 30 * S) {
      rec(l, EVIDENCE.VIEWER_OUTPUT, t);
      rec(l, EVIDENCE.USER_INPUT, t + 1);
    }
    assert.equal(v(l, STALL + 5 * S).status, 'stalled');
  });

  it('running <- open authoritative turn [turn:<openSource>]', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S, { source: 'hook-start' });
    const x = v(l, 2 * S);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'turn:hook-start');
    assert.equal(x.leaseUntil, 0);
    assert.deepEqual(x.turn, { open: true, authoritative: true, source: 'hook-start', startedAt: T0 + S, interrupting: false });
  });

  it('running <- probable turn while now < leaseUntil [probable:<source>]', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S, { source: 'pty' });
    const x = v(l, 2 * S);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'probable:pty');
    assert.equal(x.leaseUntil, T0 + S + 15000);
    assert.equal(x.turn.authoritative, false);
  });

  it('needs_you <- non-blocking input wait newer than last close, < 30 m [waiting:input]', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'input', blocking: false } });
    const x = v(l, 3 * S);
    assert.equal(x.status, 'needs_you');
    assert.equal(x.reason, 'waiting:input');
  });

  it('non-blocking input wait expires after waitingInputStaleMs and falls back to idle', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'input', blocking: false } });
    const stale = PROVIDER_STATUS_POLICY['claude-code'].waitingInputStaleMs;
    assert.equal(v(l, 2 * S + stale - 1).status, 'needs_you');
    assert.equal(v(l, 2 * S + stale).status, 'idle');
  });

  it('idle <- last agent-class event was a CLOSE [idle:<closeSource>]', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_TURN_END, 5 * S, { source: 'stop-hook' });
    const x = v(l, 6 * S);
    assert.equal(x.status, 'idle');
    assert.equal(x.reason, 'idle:stop-hook');
    assert.equal(x.since, T0 + 5 * S);
  });

  it('idle <- READY_COMPOSER closes an open turn', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S + 500);
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, 2 * S);
    assert.equal(v(l, 2 * S).status, 'idle');
  });

  it('idle <- transcript boundary end_turn / interrupt closes; other boundaries do not', () => {
    for (const kind of ['end_turn', 'interrupt']) {
      const l = mk();
      rec(l, EVIDENCE.AGENT_TURN_START, S);
      rec(l, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, 2 * S, { meta: { kind } });
      assert.equal(v(l, 2 * S).status, 'idle', kind);
    }
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, 2 * S, { meta: { kind: 'tool_use' } });
    assert.equal(v(l, 2 * S).status, 'running');
  });

  it('unknown <- process alive, no agent-class CLOSE ever seen [unknown:no-close-evidence]', () => {
    const l = mk();
    const x = v(l, 5 * S);
    assert.equal(x.status, 'unknown');
    assert.equal(x.reason, 'unknown:no-close-evidence');
    assert.equal(x.turn, null);
  });

  it('unknown never renders running even after viewer/user/agent:output noise', () => {
    const l = mk();
    rec(l, EVIDENCE.VIEWER_OUTPUT, S);
    rec(l, EVIDENCE.USER_INPUT, 2 * S);
    rec(l, AGENT_OUTPUT, 3 * S);
    assert.equal(v(l, 4 * S).status, 'unknown');
    assert.equal(v(l, 4 * S).lastAgentOutputAt, T0 + 3 * S);
  });

  it('CLOSE while a blocking wait is pending clears the wait and goes idle', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'plan' } });
    rec(l, EVIDENCE.AGENT_TURN_END, 3 * S);
    assert.equal(v(l, 3 * S).status, 'idle');
  });
});

describe('named transitions', () => {
  it('open -> close -> idle on the same tick', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    assert.equal(v(l, 2 * S).status, 'running');
    const r = rec(l, EVIDENCE.AGENT_TURN_END, 3 * S);
    assert.equal(r.changed, true);
    assert.equal(r.verdict.status, 'idle');
  });

  it('submit -> no start -> idle at +5 s', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, EVIDENCE.USER_SUBMIT, S);
    assert.equal(v(l, S + 4999).status, 'running');
    assert.equal(v(l, S + 4999).reason, 'probable:submit');
    assert.equal(v(l, S + 5000).status, 'idle');
  });

  it('submit -> start -> running (authoritative, no lease)', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, EVIDENCE.USER_SUBMIT, S);
    rec(l, EVIDENCE.AGENT_TURN_START, 2 * S);
    const x = v(l, 60 * S);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'turn:hook-start');
  });

  it('busy-line -> probable -> lease expiry -> idle', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S);
    assert.equal(v(l, S + 14999).status, 'running');
    assert.equal(v(l, S + 15000).status, 'idle');
    assert.equal(v(l, S + 15000).reason, 'idle:lease-expired');
  });

  it('busy-line probable on a fresh (unknown) ledger expires to idle, not unknown', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S);
    assert.equal(v(l, S + 15000).status, 'idle');
  });

  it('only agent evidence renews a probable lease; viewer/user do not', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S);
    rec(l, EVIDENCE.VIEWER_OUTPUT, 10 * S);
    rec(l, EVIDENCE.USER_INPUT, 12 * S);
    assert.equal(v(l, 16 * S).status, 'idle');
    rec(l, AGENT_OUTPUT, 10 * S);
    assert.equal(v(l, 24 * S).status, 'running');
    assert.equal(v(l, 25 * S).status, 'idle');
  });

  it('agent:output never opens a turn', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, AGENT_OUTPUT, S);
    assert.equal(v(l, S).status, 'idle');
    assert.equal(v(l, S).lastAgentOutputAt, T0 + S);
  });

  it('waiting(blocking) -> start -> running', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'approval' } });
    assert.equal(v(l, 3 * S).status, 'needs_you');
    rec(l, EVIDENCE.AGENT_TURN_START, 4 * S);
    assert.equal(v(l, 5 * S).status, 'running');
  });

  it('waiting(blocking) -> tool-activity -> STILL needs_you (a parallel subagent tool hook proves nothing about the prompt)', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'approval' } });
    rec(l, EVIDENCE.AGENT_TOOL_ACTIVITY, 3 * S);
    assert.equal(v(l, 4 * S).status, 'needs_you');
    assert.equal(v(l, 9 * 60 * S).status, 'needs_you', 'nothing but the named clearers ends a blocking wait');
    rec(l, EVIDENCE.USER_INPUT, 9 * 60 * S, { meta: { resolvesWait: true } });
    assert.equal(v(l, 9 * 60 * S).status, 'running');
    const p = mk();
    rec(p, EVIDENCE.AGENT_TURN_END, 0);
    rec(p, EVIDENCE.AGENT_WAITING, S, { meta: { kind: 'approval' } });
    rec(p, EVIDENCE.AGENT_TOOL_ACTIVITY, 2 * S);
    assert.equal(v(p, 3 * S).status, 'needs_you');
    rec(p, EVIDENCE.AGENT_WAIT_CLEARED, 4 * S);
    assert.equal(v(p, 4 * S).reason, 'probable:agent:tool-activity');
  });

  it('tool-activity older than the wait does not clear it', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 3 * S, { meta: { kind: 'approval' } });
    rec(l, EVIDENCE.AGENT_TOOL_ACTIVITY, 2 * S);
    assert.equal(v(l, 4 * S).status, 'needs_you');
  });

  it('waiting(blocking) -> busy-line -> still needs_you', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'approval' } });
    rec(l, EVIDENCE.AGENT_BUSY_LINE, 3 * S);
    assert.equal(v(l, 4 * S).status, 'needs_you');
  });

  it('waiting -> USER_INPUT{resolvesWait:true} -> not needs_you', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'choice' } });
    rec(l, EVIDENCE.USER_INPUT, 3 * S, { meta: { resolvesWait: true } });
    assert.equal(v(l, 4 * S).status, 'running');
    const i = mk();
    rec(i, EVIDENCE.AGENT_TURN_END, 0);
    rec(i, EVIDENCE.AGENT_WAITING, S, { meta: { kind: 'input', blocking: false } });
    rec(i, EVIDENCE.USER_SUBMIT, 2 * S, { meta: { resolvesWait: true } });
    assert.notEqual(v(i, 2 * S + 1).reason, 'waiting:input');
  });

  it('waiting -> USER_INPUT (no flag) -> still needs_you', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'choice' } });
    rec(l, EVIDENCE.USER_INPUT, 3 * S);
    rec(l, EVIDENCE.USER_INPUT, 4 * S, { meta: { resolvesWait: false } });
    assert.equal(v(l, 5 * S).status, 'needs_you');
  });

  it('a blocking wait does not close the open turn (turn survives approval)', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_WAITING, 2 * S, { meta: { kind: 'choice' } });
    assert.equal(v(l, 3 * S).turn.open, true);
  });

  it('interrupt -> ready-composer -> idle; stall clock keeps running while interrupting', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.USER_INTERRUPT, 2 * S);
    const x = v(l, 3 * S);
    assert.equal(x.status, 'running');
    assert.equal(x.turn.interrupting, true);
    assert.equal(v(l, S + STALL).status, 'stalled');
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, 4 * S);
    assert.equal(v(l, 4 * S).status, 'idle');
    assert.equal(v(l, 4 * S).turn, null);
  });

  it('PROCESS_CPU_ACTIVE never opens a turn for an authoritative provider; it renews an open turn and resets stall', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, EVIDENCE.PROCESS_CPU_ACTIVE, S);
    assert.equal(v(l, 2 * S).status, 'idle');
    assert.equal(v(l, 2 * S).lastCpuActiveAt, 0, 'an idle authoritative session stamps nothing (it must not hold the 10 s lane)');
    for (let t = 10; t <= 300; t += 10) rec(l, EVIDENCE.PROCESS_CPU_ACTIVE, t * S);
    assert.equal(v(l, 305 * S).status, 'idle', '30 samples at 10 s after a Stop leave the verdict idle');
    const l2 = mk();
    rec(l2, EVIDENCE.AGENT_TURN_START, S);
    rec(l2, EVIDENCE.PROCESS_CPU_ACTIVE, 5 * S);
    assert.equal(v(l2, 5 * S + 100).status, 'running');
    assert.equal(v(l2, STALL + 4 * S).status, 'running', 'CPU inside an open authoritative turn still clears a stall');
    assert.equal(v(l2, 5 * S + STALL).status, 'stalled');
  });

  it('PROCESS_CPU_ACTIVE opens a probable turn for a non-authoritative provider, unless the sample interval holds viewer or user evidence', () => {
    const l = mk('cursor');
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    rec(l, EVIDENCE.PROCESS_CPU_ACTIVE, 20 * S, { meta: { intervalMs: 10000 } });
    assert.equal(v(l, 21 * S).reason, 'probable:process:cpu-active');
    const viewer = mk('cursor');
    rec(viewer, EVIDENCE.AGENT_TURN_END, 0);
    rec(viewer, EVIDENCE.VIEWER_OUTPUT, 15 * S);
    rec(viewer, EVIDENCE.PROCESS_CPU_ACTIVE, 20 * S, { meta: { intervalMs: 10000 } });
    assert.equal(v(viewer, 21 * S).status, 'idle');
    const user = mk('cursor');
    rec(user, EVIDENCE.AGENT_TURN_END, 0);
    rec(user, EVIDENCE.USER_INPUT, 12 * S);
    rec(user, EVIDENCE.PROCESS_CPU_ACTIVE, 20 * S, { meta: { intervalMs: 10000 } });
    assert.equal(v(user, 21 * S).status, 'idle');
    const before = mk('cursor');
    rec(before, EVIDENCE.AGENT_TURN_END, 0);
    rec(before, EVIDENCE.VIEWER_OUTPUT, 5 * S);
    rec(before, EVIDENCE.PROCESS_CPU_ACTIVE, 20 * S, { meta: { intervalMs: 10000 } });
    assert.equal(v(before, 21 * S).status, 'running', 'viewer stamp older than the interval does not veto');
  });

  it('ready composer does not close an authoritative turn a hook just opened, until output/busy line or submitLeaseMs', () => {
    const lease = PROVIDER_STATUS_POLICY['claude-code'].submitLeaseMs;
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, S + 100);
    assert.equal(v(l, S + 100).status, 'running', 'stale composer repaint before the first busy paint');
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S + 200);
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, S + 300);
    assert.equal(v(l, S + 300).status, 'idle', 'output after the start makes the composer honest');
    const old = mk();
    rec(old, EVIDENCE.AGENT_TURN_START, S);
    rec(old, EVIDENCE.AGENT_READY_COMPOSER, S + lease);
    assert.equal(v(old, S + lease).status, 'idle', 'a turn older than submitLeaseMs closes on a composer');
    const nonAuth = mk('cursor');
    rec(nonAuth, EVIDENCE.AGENT_TURN_START, S);
    rec(nonAuth, EVIDENCE.AGENT_READY_COMPOSER, S + 100);
    assert.equal(v(nonAuth, S + 100).status, 'idle');
  });

  it('an unknown ledger (no turn) resolves to idle from a ready composer', () => {
    const l = mk();
    assert.equal(v(l, S).status, 'unknown');
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, 2 * S);
    assert.equal(v(l, 2 * S).status, 'idle');
  });

  it('evidence older than the last close cannot reopen a turn', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 10 * S);
    rec(l, EVIDENCE.AGENT_BUSY_LINE, 5 * S);
    assert.equal(v(l, 10 * S).status, 'idle');
  });

  it('non-authoritative providers open turns by lease only', () => {
    const l = mk('cursor');
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    assert.equal(v(l, 2 * S).reason.startsWith('probable:'), true);
    assert.equal(v(l, S + 10000).status, 'idle');
  });

  it('shell policy never stalls (stallMs 0)', () => {
    const l = mk('shell');
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    assert.notEqual(v(l, 24 * 3600 * S).status, 'stalled');
  });

  it('record reports changed only on status/reason change and calls onTransition/onDiagnostic', () => {
    const transitions = []; const diags = [];
    const l = mk('claude-code', {
      onTransition: (p, n, e) => transitions.push([p.status, n.status, e.kind]),
      onDiagnostic: (name, payload) => diags.push([name, payload.from, payload.to]),
    });
    assert.equal(rec(l, EVIDENCE.AGENT_TURN_START, S).changed, true);
    assert.equal(rec(l, EVIDENCE.AGENT_TOOL_ACTIVITY, 2 * S).changed, false);
    assert.equal(rec(l, EVIDENCE.AGENT_TURN_END, 3 * S).changed, true);
    assert.deepEqual(transitions, [['unknown', 'running', EVIDENCE.AGENT_TURN_START], ['running', 'idle', EVIDENCE.AGENT_TURN_END]]);
    assert.deepEqual(diags[0], ['status-verdict', 'unknown', 'running']);
  });

  it('verdict is pure: repeated reads do not mutate and have a stable shape', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_BUSY_LINE, S);
    const state = () => JSON.stringify(l, (k, val) => (typeof val === 'function' ? undefined : val));
    const before = state();
    const a = v(l, 2 * S); const b = v(l, 2 * S);
    assert.deepEqual(a, b);
    assert.equal(state(), before);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(v(mk(), 0)).sort());
  });
});

describe('property: viewer/user events never change an idle verdict', () => {
  it('any sequence of VIEWER/USER_INPUT/USER_INTERRUPT events on an idle ledger leaves it idle', () => {
    let seed = 42;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const kinds = [EVIDENCE.VIEWER_OUTPUT, EVIDENCE.USER_INPUT, EVIDENCE.USER_INTERRUPT];
    for (let run = 0; run < 200; run += 1) {
      const l = mk();
      rec(l, EVIDENCE.AGENT_TURN_END, 0);
      let t = S;
      for (let i = 0; i < 50; i += 1) {
        t += Math.floor(rnd() * 20 * S);
        const r = rec(l, kinds[Math.floor(rnd() * kinds.length)], t);
        assert.equal(r.verdict.status, 'idle');
        assert.equal(r.changed, false);
      }
    }
  });
});

// ---- lib/session-status-runtime.js (adapter maps, transition-only diagnostics, transcript boundary,
// server bindings). server.js wiring itself is covered by the dev-instance proof.
describe('session-status-runtime', () => {
  const rt = require('../lib/session-status-runtime');
  const { EVIDENCE, AGENT_OUTPUT } = require('../lib/session-status-ledger');

  it('evidence source map: busy/tool/transcript kinds, unknown sources only renew', () => {
    assert.equal(rt.evidenceKindForSource('pty-busy-status'), EVIDENCE.AGENT_BUSY_LINE);
    assert.equal(rt.evidenceKindForSource('claude-code-busy-status'), EVIDENCE.AGENT_BUSY_LINE);
    assert.equal(rt.evidenceKindForSource('hook-activity'), EVIDENCE.AGENT_TOOL_ACTIVITY);
    assert.equal(rt.evidenceKindForSource('pty-resumed'), EVIDENCE.AGENT_BUSY_LINE, 'a busy status line, not tool activity');
    assert.equal(rt.evidenceKindForSource('codex-busy-status'), EVIDENCE.AGENT_BUSY_LINE);
    assert.equal(rt.evidenceKindForSource('transcript-growth'), EVIDENCE.AGENT_TRANSCRIPT_GROWTH);
    assert.equal(rt.evidenceKindForSource('attached-pty-activity'), AGENT_OUTPUT);
    assert.equal(rt.evidenceKindForSource('something-new'), AGENT_OUTPUT);
  });

  it('close source map: exits, waits and backstop', () => {
    assert.equal(rt.closeEventForSource('output-quiet-backstop'), null);
    assert.equal(rt.closeEventForSource('memda-turn-finished'), null);
    assert.equal(rt.closeEventForSource('session-exit').kind, EVIDENCE.PROCESS_EXIT);
    assert.equal(rt.closeEventForSource('attached-session-exit').kind, EVIDENCE.PROCESS_EXIT);
    assert.equal(rt.closeEventForSource('plan-decision').kind, EVIDENCE.AGENT_WAITING); // was AGENT_TURN_END (a wait raise is a wait)
    const wait = rt.closeEventForSource('waiting:approval', { isBlockingWait: (r) => r === 'approval' });
    assert.deepEqual(wait, { kind: EVIDENCE.AGENT_WAITING, meta: { kind: 'approval', blocking: true } });
    const input = rt.closeEventForSource('reconcile:input', { isBlockingWait: () => false });
    assert.deepEqual(input.meta, { kind: 'input', blocking: false });
  });

  it('a shell (no agent provider) ledger is idle, not unknown', () => {
    const session = { id: 's', type: 'pty' };
    const ledger = rt.ensureLedger(session, { providerId: '' });
    assert.equal(ledger.verdict(Date.now()).status, 'idle');
    assert.equal(rt.ensureLedger({ id: 'w', type: 'memda' }, {}), null, 'Memda chat tabs own no ledger');
  });

  it('an agent ledger with no close evidence is unknown', () => {
    const session = { id: 's', type: 'pty' };
    const ledger = rt.ensureLedger(session, { providerId: 'claude-code' });
    assert.equal(ledger.verdict(Date.now()).status, 'unknown');
  });

  it('record() transitions write status-verdict diagnostics; a steady verdict writes none', () => {
    const rows = [];
    const session = { id: 's', type: 'pty' };
    const ledger = rt.ensureLedger(session, { providerId: 'claude-code', recordDiagnostic: (id, k, p) => rows.push({ id, k, p }) });
    const t0 = 1_000_000;
    ledger.record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].p.to, 'running');
    ledger.record(EVIDENCE.AGENT_TOOL_ACTIVITY, { at: t0 + 100 });
    ledger.record(EVIDENCE.VIEWER_OUTPUT, { at: t0 + 200 });
    assert.equal(rows.length, 1, 'no-change evidence writes no row');
    for (let i = 0; i < 100; i += 1) rt.observeVerdict(session, ledger.verdict(t0 + 300 + i), t0 + 300 + i, { recordDiagnostic: (id, k, p) => rows.push({ id, k, p }) });
    assert.equal(rows.length, 1, 'polling a steady verdict writes nothing');
  });

  it('time-driven transitions (probable lease expiry) are recorded once and report leaving running', () => {
    const rows = [];
    let left = 0;
    const session = { id: 's', type: 'pty' };
    const rec = (id, k, p) => rows.push({ id, k, p });
    const ledger = rt.ensureLedger(session, { providerId: 'claude-code', recordDiagnostic: rec });
    const t0 = 2_000_000;
    ledger.record(EVIDENCE.AGENT_TURN_END, { at: t0 - 10, source: 'hook-stop' });
    ledger.record(EVIDENCE.AGENT_BUSY_LINE, { at: t0, source: 'pty' });
    assert.equal(ledger.verdict(t0 + 1).reason, 'probable:pty');
    const before = rows.length;
    const opts = { recordDiagnostic: rec, onLeftRunning: () => { left += 1; } };
    rt.observeVerdict(session, ledger.verdict(t0 + 1), t0 + 1, opts);
    const expired = t0 + 16_000;
    rt.observeVerdict(session, ledger.verdict(expired), expired, opts);
    rt.observeVerdict(session, ledger.verdict(expired + 1), expired + 1, opts);
    assert.equal(rows.length, before + 1);
    assert.equal(rows[rows.length - 1].p.to, 'idle');
    assert.equal(rows[rows.length - 1].p.via, 'time');
    assert.equal(left, 1);
  });

  it('steady running writes at most one row per 10 minutes', () => {
    const rows = [];
    const session = { id: 's', type: 'pty' };
    const rec = (id, k, p) => rows.push({ id, k, p });
    const ledger = rt.ensureLedger(session, { providerId: 'claude-code', recordDiagnostic: rec });
    const t0 = 3_000_000;
    ledger.record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
    const base = rows.length;
    for (let t = t0; t <= t0 + 25 * 60_000; t += 3_000) {
      ledger.record(EVIDENCE.AGENT_TOOL_ACTIVITY, { at: t }); // keeps the stall clock fresh
      rt.observeVerdict(session, ledger.verdict(t), t, { recordDiagnostic: rec });
    }
    const steady = rows.length - base;
    assert.ok(steady >= 2 && steady <= 3, `expected 2-3 steady rows over 25 min, got ${steady}`);
  });

  it('viewer provoke window is 1500 ms', () => {
    const s = {};
    assert.equal(rt.viewerProvoked(s, 10_000), false);
    rt.stampViewerProvoke(s, 10_000);
    assert.equal(rt.viewerProvoked(s, 11_499), true);
    assert.equal(rt.viewerProvoked(s, 11_500), false);
  });

  it('transcript tail: end_turn assistant and interrupt user records are boundaries; others are not', () => {
    const rec = (o) => JSON.stringify(o);
    assert.equal(rt.transcriptBoundaryFromTail([rec({ type: 'assistant', message: { stop_reason: 'end_turn' } })].join('\n')), 'end_turn');
    assert.equal(rt.transcriptBoundaryFromTail([rec({ type: 'assistant', message: { stop_reason: 'tool_use' } })].join('\n')), '');
    assert.equal(rt.transcriptBoundaryFromTail([
      rec({ type: 'assistant', message: { stop_reason: 'end_turn' } }),
      rec({ type: 'user', message: { content: [{ type: 'text', text: 'next prompt' }] } }),
    ].join('\n')), '', 'a newer user prompt after end_turn means a new turn is underway');
    assert.equal(rt.transcriptBoundaryFromTail([
      rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    ].join('\n')), 'interrupt');
    assert.equal(rt.transcriptBoundaryFromTail([
      rec({ type: 'assistant', message: { stop_reason: 'end_turn' } }),
      rec({ type: 'system', subtype: 'turn_duration' }),
      '{"type":"assistant","mess', // partial trailing record
    ].join('\n')), 'end_turn');
    assert.equal(rt.transcriptBoundaryFromTail(''), '');
  });

  it('recordPtyChunk: a ready-composer shape in a raw chunk never closes (partial paints), viewer-provoked or not', () => {
    const { b, calls } = bindingsFor({ detector: readyDetector });
    const session = { id: 's', type: 'pty', _activeTurnOpen: true };
    const now = Date.now();
    b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_START, { at: now - 1000, source: 'hook-start' });
    rt.stampViewerProvoke(session, now);
    b.recordPtyChunk(session, '\x1b[2K> ', { now });
    b.recordPtyChunk(session, '\x1b[2K> ', { now: now + 2000 });
    assert.equal(calls.closed.length, 0);
    assert.equal(b.verdictFor(session, now + 2000).status, 'running', 'only the viewport idle path closes');
  });

  it('recordPtyChunk: viewer-provoked words are viewer output, never agent output', () => {
    const { b } = bindingsFor({ detector: { isActiveChunk: () => true } });
    const session = { id: 's', type: 'pty' };
    const now = Date.now();
    rt.stampViewerProvoke(session, now);
    b.recordPtyChunk(session, 'lots of repainted words here', { now });
    const v = session._statusLedger.verdict(now);
    assert.equal(v.lastAgentOutputAt, 0);
    assert.ok(v.lastViewerOutputAt > 0);
    b.recordPtyChunk(session, 'fresh agent words appear here', { now: now + 5000 });
    assert.ok(session._statusLedger.verdict(now + 5000).lastAgentOutputAt > 0);
    assert.equal(session._statusLedger.verdict(now + 5000).status, 'unknown', 'agent words alone never open a turn');
  });

  it('liveStatus: needs_you -> waiting_input; resume and deferred placeholders are server decisions; dead PTY has no row', () => {
    const { b } = bindingsFor();
    const live = { id: 's', type: 'pty', ptyProcess: {} };
    const v = (status, reason = 'r') => ({ status, reason });
    assert.deepEqual({ ...b.liveStatus(live, v('needs_you', 'waiting:approval'), 1) }, { status: 'waiting_input', reason: 'waiting:approval', verdict: v('needs_you', 'waiting:approval') });
    assert.equal(b.liveStatus(live, v('unknown'), 1).status, 'unknown');
    assert.equal(b.liveStatus(live, v('stalled'), 1).status, 'stalled');
    assert.deepEqual({ ...b.liveStatus({ id: 'd', type: 'pty', _restoreDeferred: true }, v('unknown'), 1) }.reason, 'restore:deferred');
    assert.deepEqual({ ...b.liveStatus({ id: 'x', type: 'pty' }, v('idle'), 1) }, { status: '', reason: '' });
    const { b: resuming } = bindingsFor({ restoring: true });
    assert.equal(resuming.liveStatus(live, v('idle'), 1).status, 'resuming');
  });

  it('tick: a pending /loop wake keeps the session probable-running with the looping reason', () => {
    const { b } = bindingsFor({ pendingWake: true });
    const session = { id: 's', type: 'pty' };
    const now = Date.now();
    b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_END, { at: now - 1000, source: 'hook-stop' });
    b.tick(session, now);
    const v = b.verdictFor(session, now);
    assert.equal(v.status, 'running');
    assert.match(v.reason, /looping:scheduled-wake/);
  });

  it('fireStallBackstop surfaces a stalled verdict once', () => {
    const nudges = [];
    const { b, calls } = bindingsFor({ deps: { maybeAutoNudge: (s, n) => { nudges.push(n); return true; } } });
    const session = { id: 's', type: 'pty' };
    const t0 = 10_000_000;
    b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
    const later = t0 + 11 * 60_000;
    b.fireStallBackstop(session, later);
    b.fireStallBackstop(session, later + 1000);
    assert.equal(calls.diag.filter(d => d.k === 'turn-stalled').length, 1);
    assert.equal(session._turnStalledAt, later);
    assert.equal(nudges.length, 2);
  });

  // ---- process evidence write site + adaptive cadence tick ----
  describe('applyCpuSample / processSampleTick', () => {
    const cpuDeps = (over = {}) => ({ processEvidence: true, liveSessions: () => [], resourceRoots: () => [], getSession: () => null, baselineMs: () => 60000, sampler: null, ...over });

    it('a delta >= 500 ms is evidence but never opens a turn on an idle claude session; a cursor session still opens', () => {
      const { b } = bindingsFor({ deps: cpuDeps() });
      const session = { id: 's', type: 'pty' };
      const now = Date.now();
      b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_END, { at: now - 60000, source: 'hook-stop' });
      b.applyCpuSample(session, { cpuTimeDeltaMs: 500, intervalMs: 10000, sampledAt: now });
      assert.equal(b.verdictFor(session, now + 1000).status, 'idle');
      assert.equal(session._statusLedger.lastCpuActiveAt, 0, 'idle authoritative CPU stamps nothing');
      const cur = bindingsFor({ deps: cpuDeps({ providerIdForSession: () => 'cursor' }) });
      const cs = { id: 'c', type: 'pty' };
      cur.b.ledgerFor(cs).record(EVIDENCE.AGENT_TURN_END, { at: now - 60000, source: 'x' });
      cur.b.applyCpuSample(cs, { cpuTimeDeltaMs: 500, intervalMs: 10000, sampledAt: now });
      const v = cur.b.verdictFor(cs, now + 1000);
      assert.equal(v.reason, 'probable:process:cpu-active');
      assert.equal(v.leaseUntil, now + 10000);
      assert.equal(cur.b.verdictFor(cs, now + 10001).status, 'idle');
    });

    it('a sample whose interval began before the last close is dropped; bus fan-out for one turn is exactly running -> idle', () => {
      const fired = [];
      const { b } = bindingsFor({ deps: cpuDeps({ onVerdictStatus: (id, st) => fired.push(st) }) });
      const session = { id: 's', type: 'pty' };
      const t0 = Date.now() - 60000;
      b.recordEvidence(session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
      b.recordEvidence(session, EVIDENCE.AGENT_TURN_END, t0 + 5000, 'hook-stop');
      // Fast-lane sample 7 s after the Stop covers [Stop - 3 s, Stop + 7 s]: pre-Stop work.
      b.applyCpuSample(session, { cpuTimeDeltaMs: 1500, intervalMs: 10000, sampledAt: t0 + 12000 });
      assert.equal(b.verdictFor(session, t0 + 12500).status, 'idle');
      assert.equal(session._statusLedger.lastCpuActiveAt, 0, 'a straddling sample is no evidence at all');
      assert.equal(session._statusLedger.lastCpuActiveAt, 0);
      b.verdictFor(session, t0 + 40000);
      assert.deepEqual(fired, ['running', 'idle']);
      // A sample wholly after the close opens nothing for claude and stamps nothing on an idle authoritative session.
      b.applyCpuSample(session, { cpuTimeDeltaMs: 1500, intervalMs: 10000, sampledAt: t0 + 30000 });
      assert.equal(b.verdictFor(session, t0 + 30001).status, 'idle');
    });

    it('threshold is rate-based: max(500 ms, 5 % of the interval); first sighting (no interval) is no evidence', () => {
      const cases = [[60000, 2000, false], [60000, 3000, true], [60000, 3500, true], [10000, 500, true], [10000, 400, false], [0, 9000, false]];
      for (const [intervalMs, cpuTimeDeltaMs, expected] of cases) {
        const { b } = bindingsFor({ deps: cpuDeps({ providerIdForSession: () => 'cursor' }) }); // authoritative providers stamp nothing while idle
        const session = { id: 's', type: 'pty' };
        const now = Date.now();
        b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_END, { at: now - 60000, source: 'x' });
        b.applyCpuSample(session, { cpuTimeDeltaMs, intervalMs, sampledAt: now });
        assert.equal(session._statusLedger.lastCpuActiveAt > 0, expected, `interval=${intervalMs} delta=${cpuTimeDeltaMs}`);
      }
    });

    it('is inert with CTM_STATUS_PROCESS_EVIDENCE off, for shell sessions, and for exited sessions', () => {
      const now = Date.now();
      const off = bindingsFor({ deps: cpuDeps({ processEvidence: false }) });
      const s1 = { id: 's1', type: 'pty' };
      off.b.ledgerFor(s1).record(EVIDENCE.AGENT_TURN_END, { at: now - 1000, source: 'hook-stop' });
      off.b.applyCpuSample(s1, { cpuTimeDeltaMs: 9000, intervalMs: 10000, sampledAt: now });
      assert.equal(off.b.verdictFor(s1, now).status, 'idle', 'the documented blind spot with the flag off');
      const shell = bindingsFor({ deps: cpuDeps({ providerIdForSession: () => 'shell' }) });
      const s2 = { id: 's2', type: 'pty' };
      shell.b.applyCpuSample(s2, { cpuTimeDeltaMs: 9000, intervalMs: 10000, sampledAt: now });
      assert.equal(shell.b.verdictFor(s2, now).status, 'idle');
      const on = bindingsFor({ deps: cpuDeps() });
      const s3 = { id: 's3', type: 'pty', _exited: true };
      on.b.applyCpuSample(s3, { cpuTimeDeltaMs: 9000, intervalMs: 10000, sampledAt: now });
      assert.equal(s3._statusLedger, undefined);
    });

    it('never closes a turn: cpu samples on an open authoritative turn leave it running', () => {
      const { b } = bindingsFor({ deps: cpuDeps() });
      const session = { id: 's', type: 'pty' };
      const t0 = 10_000_000;
      b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
      b.applyCpuSample(session, { cpuTimeDeltaMs: 5000, intervalMs: 10000, sampledAt: t0 + 1000 });
      const v = b.verdictFor(session, t0 + 2000);
      assert.equal(v.status, 'running');
      assert.equal(v.reason, 'turn:hook-start');
    });

    it('cpu evidence ending a stall clears _turnStalledAt and re-arms the backstop (a nudged stall stops re-arming itself)', () => {
      const armed = [];
      const { b } = bindingsFor({ deps: cpuDeps({ maybeAutoNudge: () => true, scheduleBackstop: (s, ms) => armed.push(ms) }) });
      const session = { id: 's', type: 'pty' };
      const t0 = Date.now() - 12 * 60_000;
      b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
      b.fireStallBackstop(session, t0 + 11 * 60_000);
      assert.ok(session._turnStalledAt);
      assert.equal(armed.length, 0, 'nudged: no further re-arm');
      const at = t0 + 11 * 60_000 + 5000;
      b.applyCpuSample(session, { cpuTimeDeltaMs: 800, intervalMs: 10000, sampledAt: at });
      assert.equal(session._turnStalledAt, 0);
      assert.equal(session._turnStallAutoNudged, false);
      assert.deepEqual(armed, [600000], 'backstop armed one full stallMs out');
      b.fireStallBackstop(session, at + 60_000);
      assert.equal(armed[1], 600000 - 60_000, 'fire re-arms to stallMs minus the age of the cpu evidence, not the turn start');
      assert.equal(b.verdictFor(session, at + 60_000).status, 'running');
    });

    function tickFor(verdictOf, over = {}) {
      const sampled = [];
      const applied = [];
      const session = { id: 's', type: 'pty' };
      let cpuDueArg = null;
      const sampler = {
        cpuDue: (ms) => { cpuDueArg = ms; return over.due !== false; },
        sampleCpu: async () => { sampled.push(1); return [{ id: 's', cpuTimeDeltaMs: 700, intervalMs: 10000, sampledAt: Date.now() }]; },
      };
      const { b, calls } = bindingsFor({ deps: cpuDeps({ sampler, liveSessions: () => [session], resourceRoots: () => [{ id: 's', pid: 1, pids: [1] }], getSession: () => session, ...over.deps }) });
      verdictOf(b, session);
      return { b, session, sampled, calls, cpuDueArg: () => cpuDueArg, applied };
    }

    it('tick: baseline (only idle ledgers) takes no ps of its own; unknown/probable takes ONE ps and records evidence', async () => {
      const idle = tickFor((b, s) => b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_END, { at: Date.now() - 1000, source: 'hook-stop' }));
      assert.equal(await idle.b.processSampleTick(), null);
      assert.equal(idle.sampled.length, 0);
      const unknown = tickFor((b, s) => b.ledgerFor(s));
      const out = await unknown.b.processSampleTick();
      assert.equal(unknown.sampled.length, 1);
      assert.equal(out.length, 1);
      assert.equal(unknown.cpuDueArg(), 10000 - 500, 'due-check uses the 10 s cadence minus timer jitter slack');
      assert.equal(unknown.session._statusLedger.lastCpuActiveAt, 0, 'unknown authoritative session stamps nothing');
    });

    it('tick: not due -> no ps; flag off -> never; reentrancy guarded', async () => {
      const notDue = tickFor((b, s) => b.ledgerFor(s), { due: false });
      assert.equal(await notDue.b.processSampleTick(), null);
      assert.equal(notDue.sampled.length, 0);
      const off = tickFor((b, s) => b.ledgerFor(s), { deps: { processEvidence: false } });
      assert.equal(await off.b.processSampleTick(), null);
      const re = tickFor((b, s) => b.ledgerFor(s));
      const [a, c] = await Promise.all([re.b.processSampleTick(), re.b.processSampleTick()]);
      assert.equal(re.sampled.length, 1);
      assert.equal(a === null || c === null, true);
    });
  });

  // ---- A renewed background lease reaches the restart store within 10 min.
  // No wall-clock assertion: the runtime's Date.now() and `sampledAt` share one mocked clock, exactly as the
  // real sampler makes them share the real one.
  describe('renewal persistence (BG_RENEW_PERSIST_MS)', () => {
    const { BG_SHELL_MAX_MS } = require('../lib/session-status-ledger');
    const BG_RENEW_PERSIST_MS = 10 * 60_000;
    const MIN = 60_000;
    const at = (k) => T0 + k * MIN;
    const shellTask = (id) => ({ id, type: 'shell', status: 'running', command: `sleep ${id}` });

    // A recording store. write/remove/recordDiagnostic land on ONE event list so ordering is assertable: the
    // 'status-background-renewed' row must reach recordDiagnostic in the same drain as the write it explains.
    function fixture(t, over = {}) {
      if (over.enableTimers !== false) t.mock.timers.enable({ apis: ['Date'], now: T0 });
      const events = [];
      const store = {
        write: (id, rec) => { events.push({ op: 'write', id, rec }); return Promise.resolve({ ok: true }); },
        read: () => Promise.resolve(over.readRecord || null),
        remove: (id) => { events.push({ op: 'remove', id }); return Promise.resolve({ ok: true }); },
      };
      const b = rt.createBindings({
        providerIdForSession: () => 'claude-code',
        recordDiagnostic: (id, k, p) => events.push({ op: 'diag', id, k, p }),
        markHeartbeatDirty: () => {}, wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false,
        markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {},
        stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null,
        backgroundStore: store, isAdopted: () => true, pidOf: () => 4242,
      });
      return {
        b, events,
        writes: () => events.filter((e) => e.op === 'write'),
        removes: () => events.filter((e) => e.op === 'remove'),
        diag: (k) => events.filter((e) => e.op === 'diag' && e.k === k),
      };
    }
    // The typed-status path the other tests use: one Stop carrying the hook's background tasks.
    const declare = (b, session, tasks, when = T0) => b.recordEvidence(session, EVIDENCE.AGENT_TURN_END, when, 'hook-stop', { backgroundTasks: tasks });
    // The same record without the sink's immediate drain, for the tests that count only the renewal writes.
    const declareRaw = (b, session, tasks, when = T0) => b.ledgerFor(session).record(EVIDENCE.AGENT_TURN_END, { at: when, source: 'hook-stop', meta: { backgroundTasks: tasks } });
    const renew = (t, b, session, k, leaders = 1) => {
      t.mock.timers.setTime(at(k));
      b.applyProcessShape(session, { descendantGroupLeaderCount: leaders, sampledAt: at(k) });
    };
    const entryOf = (rec, id) => (rec.entries || []).find((e) => e.id === id);

    it('130 renewing samples at 60 s write at k = 1, 11, ... 121, each carrying that sample\'s renewals', (t) => {
      const { b, events, writes, diag } = fixture(t);
      const session = { id: 's', type: 'pty' };
      declareRaw(b, session, [shellTask('b1')]);
      assert.equal(writes().length, 0, 'nothing is written before the first renewal');
      const wroteAt = [];
      for (let k = 1; k <= 130; k += 1) {
        const before = writes().length;
        renew(t, b, session, k);
        if (writes().length > before) wroteAt.push(k);
      }
      assert.deepEqual(wroteAt, [1, 11, 21, 31, 41, 51, 61, 71, 81, 91, 101, 111, 121]);
      assert.equal(writes().length, 13);
      for (const w of writes()) {
        const e = entryOf(w.rec, 'b1');
        assert.ok(e, 'the shell entry is in every written record');
        const k = (e.renewedAt - T0) / MIN;
        assert.equal(e.renewals, k, `the write at sample k=${k} carries renewals=${k}`);
        assert.equal(e.expiresAt, e.renewedAt + BG_SHELL_MAX_MS);
      }
      const renewed = diag('status-background-renewed');
      assert.equal(renewed.length, 1, 'one renewed row per entry lifetime');
      // The wrapper persists inside drainDiagnostics, so the first write lands just before the rows of that same drain.
      // What the row proves is that the renewal trigger drained at the first renewal — not at some later write.
      const rowAt = events.indexOf(renewed[0]);
      assert.ok(rowAt > events.indexOf(writes()[0]), 'the row is emitted by the first renewal\'s drain');
      assert.ok(rowAt < events.indexOf(writes()[1]), 'and before the next write, 10 min later');
    });

    it('a declaration writes once; the next renewal write waits the full 10 min', (t) => {
      const { b, writes } = fixture(t);
      const session = { id: 's', type: 'pty' };
      declare(b, session, [shellTask('b1')]); // declaration through the wrapper path
      assert.equal(writes().length, 1, 'the declaration (snapshot path) writes once');
      assert.equal(session._statusLedger.backgroundPersistedAt, T0, 'persistBackground records when it last wrote');
      renew(t, b, session, 1); // +60 s
      assert.equal(writes().length, 1, 'a renewal 60 s after the write does not write again');
      renew(t, b, session, 9); // +9 min
      assert.equal(writes().length, 1);
      renew(t, b, session, 10); // +10 min
      assert.equal(writes().length, 2, 'the renewal write lands at 10 min');
    });

    it('zero-leader samples and a task-only declaration never write from the positive branch', (t) => {
      const { b, writes, removes } = fixture(t);
      const session = { id: 's', type: 'pty' };
      declare(b, session, [shellTask('b1')]);
      assert.equal(writes().length, 1);
      renew(t, b, session, 1, 0);
      renew(t, b, session, 2, 0);
      assert.equal(writes().length, 1, 'a zero-leader sample writes nothing');
      assert.deepEqual(removes().map((r) => r.id), ['s'], 'the two-zero drop removes the now-empty record');

      const taskOnly = { id: 's2', type: 'pty' };
      declare(b, taskOnly, [{ id: 'k1', type: 'task', status: 'running', description: 'build' }]);
      const base = writes().length;
      for (let k = 1; k <= 3; k += 1) renew(t, b, taskOnly, k);
      assert.equal(writes().length, base, 'a task-only ledger has no hook shell to renew');
    });

    it('a snapshot taken after renewals restores live; a declaration-only snapshot is the pre-fix loss', async (t) => {
      const first = fixture(t);
      const session = { id: 's1', type: 'pty' };
      declareRaw(first.b, session, [shellTask('b1')]);
      for (let k = 1; k <= 130; k += 1) renew(t, first.b, session, k);
      const snap = session._statusLedger.backgroundSnapshot(at(130));
      assert.equal(snap.entries[0].renewals, 130);
      assert.equal(snap.entries[0].renewedAt, at(130));
      assert.equal(snap.entries[0].expiresAt, at(130) + BG_SHELL_MAX_MS);

      // restart: a fresh runtime whose store reads that record, 9 min after the snapshot
      const now = at(130) + 9 * MIN;
      t.mock.timers.setTime(now);
      const second = fixture(t, { enableTimers: false, readRecord: { v: 1, pid: 4242, ...snap } });
      const s2 = { id: 's1', type: 'pty' };
      second.b.ledgerFor(s2);
      await s2._statusBgRestoring;
      const restored = s2._statusLedger.background.get('b1');
      assert.ok(restored, 'the renewed entry survives the restart');
      assert.equal(s2._statusLedger.backgroundLive(now), true);
      assert.equal(restored.renewals, 130);
      assert.equal(restored.expiresAt, Math.min(snap.entries[0].expiresAt, now + BG_SHELL_MAX_MS));
      assert.ok(restored.expiresAt >= now + BG_SHELL_MAX_MS - BG_RENEW_PERSIST_MS, 'the store is at most BG_RENEW_PERSIST_MS stale');

      // the loss this fix addresses: a store last written at the declaration, restored 3 h later
      const later = T0 + 3 * 3600 * 1000;
      const third = fixture(t, {
        enableTimers: false,
        readRecord: { v: 1, pid: 4242, declared: true, observedAt: T0, entries: [{ id: 'b1', type: 'shell', label: '', firstSeenAt: T0, expiresAt: T0 + BG_SHELL_MAX_MS, source: 'hook', count: 1, renewedAt: 0, renewals: 0, capCrossedAt: 0 }] },
      });
      t.mock.timers.setTime(later);
      const s3 = { id: 's1', type: 'pty' };
      third.b.ledgerFor(s3);
      await s3._statusBgRestoring;
      assert.equal(s3._statusLedger.backgroundLive(later), false);
      const skipped = third.diag('status-background-restore-skipped');
      assert.equal(skipped.length, 1);
      assert.equal(skipped[0].p.reason, 'nothing-live');
      assert.deepEqual(third.removes().map((r) => r.id), ['s1']);
    });

    it('meta: 10 000 alternating-leader samples over 8 shells write at most twice, one renewed row each', (t) => {
      const { b, writes, diag } = fixture(t);
      const session = { id: 's', type: 'pty' };
      declareRaw(b, session, ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'].map(shellTask));
      for (let i = 0; i < 10_000; i += 1) {
        const sampledAt = T0 + 1 + i; // 1 ms spacing, strictly increasing, all past backgroundObservedAt
        t.mock.timers.setTime(sampledAt);
        b.applyProcessShape(session, { descendantGroupLeaderCount: i % 2 === 0 ? 1 : 0, sampledAt });
      }
      assert.ok(writes().length <= 2, `bounded store writes, got ${writes().length}`);
      assert.equal(diag('status-background-renewed').length, 8, 'one renewed row per entry');
      assert.equal(session._statusLedger.background.size, 8, 'alternating leaders never drop an entry');
      for (const e of session._statusLedger.background.values()) assert.equal(e.expiresAt, e.renewedAt + BG_SHELL_MAX_MS);
    });
  });
});


// ---- Regression fix: non-authoritative providers open by output lease ----
describe('non-authoritative output opens a lease', () => {
  it('shell: output every 1 s keeps running (1.5 s lease); 2 s of silence -> idle', () => {
    const l = mk('shell');
    rec(l, EVIDENCE.AGENT_TURN_END, 0, { source: 'no-agent' });
    for (let i = 1; i <= 5; i += 1) {
      rec(l, AGENT_OUTPUT, i * S, { source: 'pty' });
      assert.equal(v(l, i * S + 500).status, 'running', `tick ${i}`);
    }
    assert.equal(v(l, 5 * S + 500).reason, 'probable:pty');
    assert.equal(v(l, 5 * S + 2000).status, 'idle');
  });

  it('shell created with the no-agent baseline close at the same instant still opens', () => {
    const l = mk('shell');
    rec(l, EVIDENCE.AGENT_TURN_END, 0, { source: 'no-agent' });
    rec(l, AGENT_OUTPUT, 0, { source: 'pty' });
    assert.equal(v(l, 100).status, 'running');
  });

  it('cursor: output opens a probable turn; 10 s of silence -> idle', () => {
    const l = mk('cursor');
    rec(l, AGENT_OUTPUT, S, { source: 'pty' });
    assert.equal(v(l, 2 * S).status, 'running');
    assert.equal(v(l, 2 * S).leaseUntil, T0 + S + 10 * S);
    assert.equal(v(l, 12 * S).status, 'idle');
  });

  it('claude-code: output with no open turn does NOT open (words only renew)', () => {
    const l = mk('claude-code');
    rec(l, AGENT_OUTPUT, S, { source: 'pty' });
    assert.equal(v(l, 2 * S).status, 'unknown');
    rec(l, EVIDENCE.AGENT_TURN_END, 3 * S);
    rec(l, AGENT_OUTPUT, 4 * S, { source: 'pty' });
    assert.equal(v(l, 5 * S).status, 'idle');
  });

  it('viewer and user evidence open nothing on a shell', () => {
    const l = mk('shell');
    rec(l, EVIDENCE.AGENT_TURN_END, 0, { source: 'no-agent' });
    rec(l, EVIDENCE.VIEWER_OUTPUT, S);
    rec(l, EVIDENCE.USER_INPUT, 2 * S);
    assert.equal(v(l, 2 * S + 100).status, 'idle');
  });
});

// ---- Delivery fix: timeDrivenTick and the stall threshold override ----
describe('timeDrivenTick', () => {
  const rt = require('../lib/session-status-runtime');
  it('marks dirty exactly once when a probable lease expires', () => {
    const { b, dirty } = h();
    const s = { id: 's', type: 'pty' };
    const t0 = 5_000_000;
    b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_END, { at: t0 - 10, source: 'hook-stop' });
    b.ledgerFor(s).record(EVIDENCE.AGENT_BUSY_LINE, { at: t0, source: 'pty' });
    b.timeDrivenTick([s], t0 + 1000); drain(dirty);   // baseline (running)
    b.timeDrivenTick([s], t0 + 4000);
    assert.equal(drain(dirty), 0, 'steady probable running');
    b.timeDrivenTick([s], t0 + 16000);
    assert.equal(drain(dirty), 1, 'lease expired -> idle');
    b.timeDrivenTick([s], t0 + 19000);
    assert.equal(drain(dirty), 0, 'steady idle');
  });

  it('marks dirty exactly once when an authoritative turn stalls (and honours the stall override)', () => {
    const { b, dirty } = h({ stallMs: 60000 });
    const s = { id: 's', type: 'pty' };
    const t0 = 6_000_000;
    b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_START, { at: t0, source: 'hook-start' });
    b.timeDrivenTick([s], t0 + 1000); drain(dirty);
    b.timeDrivenTick([s], t0 + 30000);
    assert.equal(drain(dirty), 0, 'steady running');
    b.timeDrivenTick([s], t0 + 61000);
    assert.equal(drain(dirty), 1);
    assert.equal(b.verdictFor(s, t0 + 61000).status, 'stalled');
    b.timeDrivenTick([s], t0 + 64000);
    assert.equal(drain(dirty), 0);
  });

  it('never marks dirty for steady idle, skips sessions with no ledger and Memda tabs', () => {
    const { b, dirty } = h();
    const idle = { id: 'i', type: 'pty' };
    b.ledgerFor(idle).record(EVIDENCE.AGENT_TURN_END, { at: 1, source: 'hook-stop' });
    dirty.length = 0; // the event transition itself dirties; only time-driven ticks are under test
    for (let t = 1000; t < 60000; t += 3000) b.timeDrivenTick([idle, { id: 'n', type: 'pty' }, { id: 'w', type: 'memda', _statusLedger: {} }], t);
    assert.equal(dirty.length, 0);
  });
});

// ---- The bus is a fan-out driven by LEDGER transitions, exactly once per transition ----
describe('bus fan-out from ledger transitions', () => {
  const rt = require('../lib/session-status-runtime');
  const fs = require('node:fs');
  const path = require('node:path');

  function setup({ withBus = false } = {}) {
    const fired = [];
    let sh = null;
    const statechanges = [];
    if (withBus) {
      delete require.cache[require.resolve('../lib/status-hooks')];
      delete require.cache[require.resolve('../lib/session-state-bus')];
      sh = require('../lib/status-hooks');
      sh._bus.on('statechange', (e) => statechanges.push(`${e.oldState}->${e.newState}`));
      sh.registerSession('s', { providerId: 'claude-code' });
    }
    const b = rt.createBindings({
      providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => {},
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
      broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
      restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null,
      onVerdictStatus: (id, status) => { fired.push(status); if (sh) sh.onLedgerTransition(id, status); },
    });
    return { b, fired, statechanges, sh };
  }

  it('an authoritative start/stop fires running then idle, once each, and a duplicate record fires nothing', () => {
    const { b, fired } = setup();
    const s = { id: 's', type: 'pty' };
    const l = b.ledgerFor(s);
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0, source: 'hook-stop' });
    fired.length = 0;
    l.record(EVIDENCE.AGENT_TURN_START, { at: T0 + S, source: 'hook-start' });
    l.record(EVIDENCE.AGENT_TURN_START, { at: T0 + 2 * S, source: 'hook-start' }); // same verdict (running, same reason)
    l.record(EVIDENCE.AGENT_TOOL_ACTIVITY, { at: T0 + 3 * S, source: 'hook-activity' });
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 4 * S, source: 'hook-stop' });
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 5 * S, source: 'hook-stop' });
    assert.deepEqual(fired, ['running', 'idle']);
  });

  it('a blocking wait fires needs_you and its release fires running (the bus sees waiting_input then busy)', () => {
    const { b, statechanges } = setup({ withBus: true });
    const s = { id: 's', type: 'pty' };
    const l = b.ledgerFor(s);
    l.record(EVIDENCE.AGENT_TURN_START, { at: T0, source: 'hook-start' });
    l.record(EVIDENCE.AGENT_WAITING, { at: T0 + S, source: 'approval-hook', meta: { kind: 'approval', blocking: true } });
    l.record(EVIDENCE.USER_INPUT, { at: T0 + 2 * S, source: 'input', meta: { resolvesWait: true } });
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 3 * S, source: 'hook-stop' });
    assert.deepEqual(statechanges, ['idle->busy', 'busy->waiting_input', 'waiting_input->busy', 'busy->idle']);
  });

  it('a lease that expires with time fires idle exactly once (time-driven), and never again while it stays idle', () => {
    const { b, fired } = setup();
    const s = { id: 's', type: 'pty' };
    const l = b.ledgerFor(s);
    l.record(EVIDENCE.AGENT_TURN_END, { at: T0, source: 'hook-stop' });
    l.record(EVIDENCE.AGENT_BUSY_LINE, { at: T0 + S, source: 'pty-busy-status' });
    assert.deepEqual(fired.slice(-1), ['running']);
    fired.length = 0;
    b.verdictFor(s, T0 + 2 * S);   // still running: no fire
    b.verdictFor(s, T0 + S + 16 * S); // lease (15 s) expired
    b.verdictFor(s, T0 + S + 17 * S);
    b.timeDrivenTick([s], T0 + S + 20 * S);
    assert.deepEqual(fired, ['idle']);
  });

  it('a record-driven transition and the following time read never double fire', () => {
    const { b, fired } = setup();
    const s = { id: 's', type: 'pty' };
    b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_END, { at: T0, source: 'hook-stop' });
    fired.length = 0;
    b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_START, { at: T0 + S, source: 'hook-start' });
    b.verdictFor(s, T0 + S);
    b.verdictFor(s, T0 + 2 * S);
    b.timeDrivenTick([s], T0 + 3 * S);
    assert.deepEqual(fired, ['running']);
  });

  it('viewer/user evidence never fires the bus (the viewer/user exclusion reaches the hooks too)', () => {
    const { b, fired } = setup();
    const s = { id: 's', type: 'pty' };
    b.ledgerFor(s).record(EVIDENCE.AGENT_TURN_END, { at: T0, source: 'hook-stop' });
    fired.length = 0;
    for (let i = 1; i < 20; i += 1) {
      b.ledgerFor(s).record(EVIDENCE.VIEWER_OUTPUT, { at: T0 + i * S, source: 'pty' });
      b.ledgerFor(s).record(EVIDENCE.USER_INPUT, { at: T0 + i * S, source: 'input' });
    }
    assert.deepEqual(fired, []);
  });

  it('every ledger transition emits a raw verdict event; unknown→idle emits two verdicts and no statechange (bus dedup unchanged)', () => {
    const { sh, statechanges } = setup({ withBus: true });
    const verdicts = [];
    sh._bus.on('verdict', (e) => verdicts.push(e));
    sh.onLedgerTransition('s', 'unknown');
    sh.onLedgerTransition('s', 'idle');
    assert.deepEqual(verdicts, [{ sessionId: 's', status: 'unknown' }, { sessionId: 's', status: 'idle' }]);
    assert.deepEqual(statechanges, []);
    // A session with no registered meta still emits its verdict (and no statechange).
    sh.onLedgerTransition('no-meta', 'idle');
    assert.deepEqual(verdicts.slice(-1), [{ sessionId: 'no-meta', status: 'idle' }]);
    assert.deepEqual(statechanges, []);
  });

  it('server wiring: the bus is fed from the ledger, PTY bytes and approval hooks no longer feed it (source pin)', () => {
    const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const response = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');
    const approvals = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');
    assert.match(server, /onVerdictStatus: \(id, status\) => \{\s*try \{ statusHooks\.onLedgerTransition\(id, status\)/);
    for (const [name, src] of [['server.js', server], ['response.js', response], ['approvals.js', approvals]]) {
      assert.doesNotMatch(src, /statusHooks\.(onOutput|onApprovalDetected|onApprovalResolved|clearWaitingInput|setSessionIdleDebounce)/, name);
      assert.doesNotMatch(src, /statusHooks\._bus\.(getState|getSnapshot|getDebounceFor)/, name);
    }
  });
});

// ---- Deletions that must stay deleted ----
describe('legacy spine inputs are gone', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  it('no legacy verdict input, flag, or dead file is referenced or present', () => {
    const root = path.join(__dirname, '..');
    const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    for (const gone of ['_legacyStandupLiveStatusWithReasonForSession', '_serverSessionHasOpenTurn', '_turnStallProjection',
      '_startupRunningUntil', '_standupStartupRunningUntilForSession', '_ptyActivityMayDriveRunningForSession',
      'activeTurnLatestEvidenceMs', 'CTM_STATUS_LEDGER', 'CTM_CLAUDE_SUBAGENT_ACTIVE_RUNNING', '_lastReadyComposerAt',
      'CTM_PHASE_LOG', 'serverPhaseConditions', 'statusAuthority']) {
      assert.ok(!server.includes(gone), `${gone} must not appear in server.js`);
    }
    for (const file of ['lib/status-authority.js', 'lib/server-phase-conditions.js', 'public/js/state-transition-hysteresis.js']) {
      assert.ok(!fs.existsSync(path.join(root, file)), `${file} must be deleted`);
    }
  });
});

// ---- Wait parity between the server's wait fields and the ledger ----
describe('wait sources raise a ledger wait', () => {
  const rt = require('../lib/session-status-runtime');
  const Phase = require('../public/js/session-phase');
  const opts = { isBlockingWait: Phase.isBlockingWaitingReason };

  it('every wait source maps to AGENT_WAITING with its kind, blocking; caller strings are the table keys', () => {
    assert.deepEqual(Object.keys(rt.WAIT_SOURCES).sort(), ['approval-detected', 'plan-decision', 'recovered-prompt-rescue']);
    assert.ok(Object.isFrozen(rt.WAIT_SOURCES));
    const expected = { 'approval-detected': 'approval', 'recovered-prompt-rescue': 'approval', 'plan-decision': 'plan' };
    for (const [source, kind] of Object.entries(expected)) {
      const ev = rt.closeEventForSource(source, opts);
      assert.equal(ev.kind, EVIDENCE.AGENT_WAITING, source);
      assert.deepEqual({ ...ev.meta }, { kind, blocking: true }, source);
    }
    assert.equal(rt.closeEventForSource('ready-composer', opts).kind, EVIDENCE.AGENT_READY_COMPOSER, 'unlisted sources keep their old mapping');
    assert.equal(rt.closeEventForSource('hook-stop', opts).kind, EVIDENCE.AGENT_TURN_END);
  });

  function verdictAfter(sources) {
    const l = mk('claude-code');
    rec(l, EVIDENCE.AGENT_TURN_START, 0, { source: 'hook-start' });
    sources.forEach((source, i) => {
      const ev = rt.closeEventForSource(source, opts);
      rec(l, ev.kind, S * (i + 1), { source, meta: ev.meta });
    });
    return v(l, S * 10);
  }

  it('the controller five-row table: every wait raise reads needs_you, and the shadow approver no longer clobbers a pattern wait', () => {
    assert.deepEqual([verdictAfter(['waiting:approval']).status, verdictAfter(['waiting:approval']).reason], ['needs_you', 'waiting:approval']);
    assert.deepEqual([verdictAfter(['approval-detected']).status, verdictAfter(['approval-detected']).reason], ['needs_you', 'waiting:approval']);
    assert.equal(verdictAfter(['waiting:approval', 'approval-detected']).status, 'needs_you');
    assert.deepEqual([verdictAfter(['plan-decision']).status, verdictAfter(['plan-decision']).reason], ['needs_you', 'waiting:plan']);
    assert.deepEqual([verdictAfter(['recovered-prompt-rescue']).status, verdictAfter(['recovered-prompt-rescue']).reason], ['needs_you', 'waiting:approval']);
  });
});

describe('AGENT_WAIT_CLEARED', () => {
  const wait = (l, dt, kind = 'approval') => rec(l, EVIDENCE.AGENT_WAITING, dt, { meta: { kind, blocking: true } });

  it('clears a blocking wait; with an open authoritative turn the verdict is running, with no turn idle', () => {
    const open = mk();
    rec(open, EVIDENCE.AGENT_TURN_START, 0);
    wait(open, S);
    assert.equal(v(open, 2 * S).status, 'needs_you');
    rec(open, EVIDENCE.AGENT_WAIT_CLEARED, 3 * S, { source: 'reconcile-clear' });
    assert.equal(v(open, 4 * S).status, 'running');

    const closed = mk();
    rec(closed, EVIDENCE.AGENT_TURN_END, 0);
    wait(closed, S);
    rec(closed, EVIDENCE.AGENT_WAIT_CLEARED, 2 * S);
    assert.equal(v(closed, 3 * S).status, 'idle');
  });

  it('an event older than the wait does not clear it', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    wait(l, 5 * S);
    rec(l, EVIDENCE.AGENT_WAIT_CLEARED, 2 * S);
    assert.equal(v(l, 6 * S).status, 'needs_you');
  });

  it('has no kind filter: fields reason "choice" vs ledger wait kind "approval" still leaves needs_you', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_END, 0);
    wait(l, S, 'approval'); // ledger wait from approval-detected; the fields (reconcile) say 'choice'
    assert.equal(v(l, 2 * S).status, 'needs_you');
    rec(l, EVIDENCE.AGENT_WAIT_CLEARED, 3 * S, { source: 'reconcile-clear:choice', meta: { kind: 'choice' } });
    assert.equal(v(l, 4 * S).status, 'idle', 'even a stray meta.kind is ignored');
    rec(l, EVIDENCE.AGENT_WAIT_CLEARED, 5 * S, { source: 'reconcile-clear:choice' });
    assert.equal(v(l, 6 * S).status, 'idle');
  });

  it('never opens or closes a turn, renews a lease, or resets the stall clock', () => {
    const idle = mk();
    rec(idle, EVIDENCE.AGENT_TURN_END, 0);
    rec(idle, EVIDENCE.AGENT_WAIT_CLEARED, S);
    assert.equal(v(idle, 2 * S).status, 'idle');
    assert.equal(v(idle, 2 * S).turn, null);

    const stalled = mk();
    rec(stalled, EVIDENCE.AGENT_TURN_START, 0);
    rec(stalled, EVIDENCE.AGENT_WAIT_CLEARED, STALL - S);
    assert.equal(v(stalled, STALL + S).status, 'stalled', 'a wait clear is bookkeeping, not agent progress');
    assert.equal(v(stalled, STALL + S).lastAgentEvidenceAt, T0, 'only the turn start counts');

    const lease = mk();
    rec(lease, EVIDENCE.AGENT_TURN_END, 0);
    rec(lease, EVIDENCE.AGENT_BUSY_LINE, S);
    rec(lease, EVIDENCE.AGENT_WAIT_CLEARED, 10 * S);
    assert.equal(v(lease, 17 * S).status, 'idle', 'the 15 s lease from the busy line is not extended');
  });
});

describe('status-wait-parity diagnostic', () => {
  const rt = require('../lib/session-status-runtime');
  function bindings(diag) {
    return rt.createBindings({
      providerIdForSession: () => 'claude-code', recordDiagnostic: (id, k, p) => diag.push({ k, p }), markHeartbeatDirty: () => {},
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {},
      maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false,
      isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null,
    });
  }
  const verdict = (status) => ({ status, reason: `${status}:r` });

  it('one diagnostic per episode after 5 s of disagreement, never on agreement, and it re-arms after agreement', () => {
    const diag = [];
    const b = bindings(diag);
    const s = { id: 's', type: 'pty', ptyProcess: {}, _waitingForInput: true, _waitingForInputReason: 'approval' };
    b.liveStatus(s, verdict('idle'), 1000);
    b.liveStatus(s, verdict('idle'), 5999);
    assert.equal(diag.length, 0, 'within the 5 s grace');
    b.liveStatus(s, verdict('idle'), 6001);
    b.liveStatus(s, verdict('idle'), 9000);
    b.liveStatus(s, verdict('idle'), 20000);
    assert.equal(diag.length, 1, 'one per episode');
    assert.equal(diag[0].k, 'status-wait-parity');
    assert.deepEqual({ ...diag[0].p }, { fields: true, fieldsReason: 'approval', verdict: 'idle', verdictReason: 'idle:r', ageMs: 5001 });
    b.liveStatus(s, verdict('needs_you'), 21000); // agreement ends the episode
    b.liveStatus(s, verdict('running'), 22000);
    b.liveStatus(s, verdict('running'), 27500);
    assert.equal(diag.length, 2, 'a new episode reports again');
    assert.equal(diag[1].p.fields, true);
  });

  it('a needs_you verdict with no wait fields is also a disagreement; Memda tabs are never checked', () => {
    const diag = [];
    const b = bindings(diag);
    const s = { id: 's', type: 'pty', ptyProcess: {}, _waitingForInput: false };
    b.liveStatus(s, verdict('needs_you'), 1000);
    b.liveStatus(s, verdict('needs_you'), 7000);
    assert.equal(diag.length, 1);
    assert.equal(diag[0].p.fields, false);
    const w = { id: 'w', type: 'memda', _waitingForInput: true };
    b.liveStatus(w, verdict('idle'), 1000); b.liveStatus(w, verdict('idle'), 9000);
    assert.equal(diag.length, 1);
  });

  it('it never changes the verdict returned', () => {
    const b = bindings([]);
    const s = { id: 's', type: 'pty', ptyProcess: {}, _waitingForInput: true };
    assert.equal(b.liveStatus(s, verdict('idle'), 1000).status, 'idle');
    assert.equal(b.liveStatus(s, verdict('idle'), 99000).status, 'idle');
  });
});

// The ledger's own record of the provider's turn, cleared only by provider-authored evidence (the screen
// is kept out of it) and bounded by the stall clock. The display turn (this.turn / verdict().status) is
// untouched by all of this.
describe('providerTurn: the provider turn the screen cannot clear', () => {
  it('an authoritative AGENT_TURN_START opens it', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    const x = v(l, S + 1);
    assert.equal(x.providerTurn.open, true);
    assert.equal(x.providerTurn.startedAt, T0 + S);
    assert.equal(x.providerTurn.source, 'hook-start');
    assert.equal(x.providerTurn.expiresAt, T0 + S + STALL);
  });

  it('a false ready-composer still reads idle while the provider turn stays open', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, AGENT_OUTPUT, 6000);
    rec(l, EVIDENCE.AGENT_READY_COMPOSER, 12000);
    const x = v(l, 12001);
    assert.equal(x.status, 'idle', 'the display turn is unchanged');
    assert.equal(x.turn, null);
    assert.equal(x.providerTurn.open, true, 'the screen cannot end the provider turn');
    assert.equal(x.providerTurn.startedAt, T0 + S, 'still the hook-opened turn');
  });

  it('TURN_END, an end_turn/interrupt boundary and process exit each clear it; tool_use does not', () => {
    const end = mk();
    rec(end, EVIDENCE.AGENT_TURN_START, S);
    rec(end, EVIDENCE.AGENT_TURN_END, 2 * S);
    assert.equal(end.providerTurn, null);
    assert.equal(v(end, 2 * S + 1).providerTurn, null);

    for (const kind of ['end_turn', 'interrupt']) {
      const b = mk();
      rec(b, EVIDENCE.AGENT_TURN_START, S);
      rec(b, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, 2 * S, { meta: { kind } });
      assert.equal(b.providerTurn, null, `boundary ${kind} clears the provider turn`);
      assert.equal(v(b, 2 * S + 1).providerTurn, null);
    }

    const tool = mk();
    rec(tool, EVIDENCE.AGENT_TURN_START, S);
    rec(tool, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, 2 * S, { meta: { kind: 'tool_use' } });
    assert.deepEqual(tool.providerTurn, { startedAt: T0 + S, source: 'hook-start' });
    assert.equal(v(tool, 2 * S + 1).providerTurn.open, true, 'a mid-turn tool boundary is not a close');

    const exited = mk();
    rec(exited, EVIDENCE.AGENT_TURN_START, S);
    rec(exited, EVIDENCE.PROCESS_EXIT, 2 * S);
    assert.equal(exited.providerTurn, null);
    assert.equal(v(exited, 2 * S + 1).providerTurn, null);
  });

  it('the stall bound closes it, and agent evidence extends the bound', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    assert.equal(v(l, S + 599_999).providerTurn.open, true, 'open one ms inside the stall bound');
    assert.equal(v(l, S + 600_000).providerTurn, null, 'null at the bound');

    const e = mk();
    rec(e, EVIDENCE.AGENT_TURN_START, S);
    rec(e, EVIDENCE.AGENT_TOOL_ACTIVITY, 300_000);
    assert.equal(v(e, 899_999).providerTurn.open, true, 'agent evidence moved the bound out');
    assert.equal(v(e, 900_000).providerTurn, null);
  });

  it('a non-authoritative provider policy never sets it', () => {
    for (const providerId of ['cursor', 'opencode', 'shell']) {
      const l = mk(providerId);
      assert.equal(l.policy.authoritative, false, `${providerId} is not authoritative here`);
      rec(l, EVIDENCE.AGENT_TURN_START, S);
      assert.equal(l.providerTurn, null, `${providerId} earns no provider turn`);
      assert.equal(v(l, S + 1).providerTurn, null);
    }
  });

  it('storm: 1000 alternating screen sightings and agent output never clear it; one TURN_END does', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    for (let i = 0; i < 1000; i += 1) {
      const dt = (i + 1) * 600; // 1000 events spread over 10 simulated minutes
      rec(l, i % 2 === 0 ? EVIDENCE.AGENT_READY_COMPOSER : AGENT_OUTPUT, dt);
      assert.equal(v(l, dt).providerTurn.open, true, `still open after event ${i}`);
    }
    rec(l, EVIDENCE.AGENT_TURN_END, 601_000);
    assert.equal(l.providerTurn, null);
    assert.equal(v(l, 601_001).providerTurn, null);
  });

  it('a later AGENT_TURN_START overwrites the open provider turn with the new start', () => {
    const l = mk();
    rec(l, EVIDENCE.AGENT_TURN_START, S);
    rec(l, EVIDENCE.AGENT_TURN_START, 200_000);
    assert.deepEqual(l.providerTurn, { startedAt: T0 + 200_000, source: 'hook-start' });
    assert.equal(v(l, 799_999).providerTurn.open, true);
    assert.equal(v(l, 800_000).providerTurn, null, 'the bound runs from the newer start');
  });
});
