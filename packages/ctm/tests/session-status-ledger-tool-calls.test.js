'use strict';

// The in-flight tool-call set.
//
// The incident this pins: a Codex session blocked inside a long tool call (memda_landing_wait, 40 s server-side waits)
// appends nothing to its rollout for the whole call, so the only Running evidence was a 15 s probable lease renewed by
// the appends around it — for most of each call the session read idle:lease-expired. The ledger now keeps an explicit
// tool set fed by EVIDENCE.AGENT_TOOL_CALL (the rollout's own call_id start/end pair), so a call in flight reads
// running / tool:<name> until it ends.
//
// Clock-free: `new SessionStatusLedger({ providerId: 'codex', now: 0 })` and explicit at/now values only.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');
const { CODEX_TOOL_CALL_MAX_MS } = require('../lib/codex-rollout-tool-calls');

const S = 1000;
const NAME = 'memda_landing_wait';
const mk = (extra = {}) => new SessionStatusLedger({ sessionId: 's1', providerId: 'codex', now: 0, ...extra });
const open = (l, at, callId = 'c1', name = NAME, source = 'codex-rollout') =>
  l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source, meta: { op: 'open', callId, name } });
const close = (l, at, callId = 'c1', source = 'codex-rollout') =>
  l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source, meta: { op: 'close', callId } });
const clear = (l, at, reason = 'turn-start') =>
  l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source: 'codex-rollout', meta: { op: 'clear', reason } });

describe('tool set: verdict', () => {
  it('a call open at t=0 reads running/tool:<name> at every age (no other evidence)', () => {
    const l = mk();
    open(l, 0);
    for (const t of [0, 15 * S, 16 * S, 600 * S, 3600 * S]) {
      const x = l.verdict(t);
      assert.equal(x.status, 'running', `t=${t}`);
      assert.equal(x.reason, `tool:${NAME}`, `t=${t}`);
      assert.equal(x.since, 0, `t=${t}`);
      assert.equal(x.turnOpen, true, `t=${t}`);
      assert.deepEqual(x.toolCalls, { count: 1, name: NAME, since: 0 }, `t=${t}`);
    }
  });

  it('an in-flight call vetoes the 10 min stall; without it the same authoritative turn stalls', () => {
    const withCall = mk();
    withCall.record(EVIDENCE.AGENT_TURN_START, { at: 0, source: 'hook' });
    open(withCall, 0);
    for (const t of [601 * S, 3600 * S]) {
      assert.notEqual(withCall.verdict(t).status, 'stalled', `t=${t}`);
      assert.equal(withCall.verdict(t).status, 'running', `t=${t}`);
    }
    // regression proof: the identical evidence WITHOUT the open call is Stalled
    const withoutCall = mk();
    withoutCall.record(EVIDENCE.AGENT_TURN_START, { at: 0, source: 'hook' });
    assert.equal(withoutCall.verdict(601 * S).status, 'stalled');
    assert.equal(withoutCall.verdict(601 * S).reason, 'stalled:no-agent-evidence');
  });

  it('a composer sighting cannot close a call; an interrupt lets the next one clear it', () => {
    const l = mk();
    open(l, 0);
    l.record(EVIDENCE.AGENT_READY_COMPOSER, { at: 20 * S, source: 'screen' });
    assert.equal(l.toolCalls.size, 1, 'composer must not clear the call');
    assert.equal(l.verdict(20 * S).status, 'running');
    assert.equal(l.verdict(20 * S).reason, `tool:${NAME}`);

    l.record(EVIDENCE.USER_INTERRUPT, { at: 30 * S, source: 'input' });
    assert.equal(l.toolCallsInterrupting, true, 'interrupt marks the set');
    assert.equal(l.toolCalls.size, 1, 'interrupt removes nothing');

    l.record(EVIDENCE.AGENT_READY_COMPOSER, { at: 31 * S, source: 'screen' });
    assert.equal(l.toolCalls.size, 0, 'the next honest composer clears the set');
    assert.equal(l.toolCallsInterrupting, false);
    const x = l.verdict(31 * S);
    assert.equal(x.status, 'idle');
    assert.equal(x.reason.startsWith('idle:'), true, `reason=${x.reason}`);
  });

  it('a telemetry-fallback turn end does not clear the call', () => {
    const l = mk();
    open(l, 0);
    l.record(EVIDENCE.AGENT_TURN_END, { at: 1 * S, source: 'telemetry-fallback' });
    const x = l.verdict(20 * S);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, `tool:${NAME}`);
  });

  it('its own *_output close ends the call', () => {
    const l = mk();
    open(l, 0);
    close(l, 49 * S);
    assert.equal(l.toolCalls.size, 0);
    const x = l.verdict(49 * S + 1);
    assert.equal(x.reason.startsWith('tool:'), false, `reason=${x.reason}`);
  });

  it("'clear' empties the set; PROCESS_EXIT empties it and reads exited", () => {
    const l = mk();
    open(l, 0, 'c1');
    open(l, S, 'c2');
    clear(l, 2 * S, 'turn-start');
    assert.equal(l.toolCalls.size, 0);
    assert.equal(l.toolCallsInterrupting, false);
    assert.equal(l.verdict(2 * S).toolCalls, null);

    open(l, 3 * S, 'c3');
    l.record(EVIDENCE.PROCESS_EXIT, { at: 4 * S, source: 'process' });
    assert.equal(l.toolCalls.size, 0);
    const x = l.verdict(5 * S);
    assert.equal(x.status, 'exited');
    assert.equal(x.toolCalls, null);
  });

  it('the 2 h cap expires an orphan and reports it exactly once', () => {
    const diags = [];
    const l = mk({ onDiagnostic: (kind, payload) => diags.push({ kind, payload }) });
    open(l, 0, 'orphan');
    const before = diags.filter(d => d.kind === 'codex-tool-call-expired').length;
    assert.equal(before, 0);
    const x = l.verdict(2 * 3600 * S + 1);
    assert.equal(x.reason.startsWith('tool:'), false, `reason=${x.reason}`);
    const expired = diags.filter(d => d.kind === 'codex-tool-call-expired');
    assert.equal(expired.length, 1);
    assert.deepEqual(expired[0].payload, { callId: 'orphan', name: NAME, ageMs: 2 * 3600 * S + 1 });
    assert.equal(CODEX_TOOL_CALL_MAX_MS, 2 * 3600 * S);
    // a later verdict re-fires nothing (the entry is gone)
    l.verdict(3 * 3600 * S);
    assert.equal(diags.filter(d => d.kind === 'codex-tool-call-expired').length, 1);
  });
});

// The incident replay. One box session, relative times in seconds.
// Rollout appends (AGENT_TRANSCRIPT_GROWTH, source 'codex-rollout') at the observed offsets; tool calls open at
// 0.6 / 60.4 / 114.3 s and close at 49.6 / 109.7 s; a ready-composer paint at 59.3 s (1 s before the second open).
const GROWTH_S = [0, 0.6, 49.6, 53, 54.5, 59, 60.4, 109.7, 112, 113, 114.3];
const OPENS = [{ at: 0.6, callId: 'call_1' }, { at: 60.4, callId: 'call_2' }, { at: 114.3, callId: 'call_3' }];
const CLOSES = [{ at: 49.6, callId: 'call_1' }, { at: 109.7, callId: 'call_2' }];
const COMPOSER_AT = 59.3;
const WINDOWS = [[0.6, 49.6], [60.4, 109.7], [114.3, 173]];

// Every whole second strictly inside each [open, close] window.
function sampleSeconds() {
  const out = [];
  for (const [from, to] of WINDOWS) {
    for (let s = Math.ceil(from + 1); s < to; s += 1) out.push(s);
  }
  return out;
}

describe('incident replay', () => {
  it('every 1 s sample inside an open call reads running/tool:memda_landing_wait', () => {
    const events = [];
    for (const s of GROWTH_S) events.push({ at: Math.round(s * S), kind: EVIDENCE.AGENT_TRANSCRIPT_GROWTH, source: 'codex-rollout', meta: {} });
    for (const o of OPENS) events.push({ at: Math.round(o.at * S), kind: EVIDENCE.AGENT_TOOL_CALL, source: 'codex-rollout', meta: { op: 'open', callId: o.callId, name: NAME } });
    for (const c of CLOSES) events.push({ at: Math.round(c.at * S), kind: EVIDENCE.AGENT_TOOL_CALL, source: 'codex-rollout', meta: { op: 'close', callId: c.callId } });
    events.push({ at: Math.round(COMPOSER_AT * S), kind: EVIDENCE.AGENT_READY_COMPOSER, source: 'screen', meta: {} });
    events.sort((a, b) => a.at - b.at);

    const l = mk();
    let i = 0;
    const samples = [];
    for (const s of sampleSeconds()) {
      const t = s * S;
      while (i < events.length && events[i].at <= t) {
        const e = events[i];
        l.record(e.kind, { at: e.at, source: e.source, meta: e.meta });
        i += 1;
      }
      const x = l.verdict(t);
      samples.push({ s, status: x.status, reason: x.reason });
      assert.equal(x.status, 'running', `t=${s}s reason=${x.reason}`);
      assert.equal(x.reason, `tool:${NAME}`, `t=${s}s`);
    }
    // one sample per whole second strictly inside each window
    const expected = WINDOWS.reduce((n, [from, to]) => n + (Math.ceil(to) - Math.ceil(from + 1)), 0);
    assert.equal(samples.length, expected);
    assert.ok(expected > 140, `sampled ${expected} seconds`);
  });
});

// Seeded storm. A shadow model tracks the expected open set; the ledger must agree on "is a call in flight"
// at every step, and must never read stalled while one is.
describe('seeded meta storm', () => {
  it('1000 random sequences over 5 callIds keep reason/status consistent with the shadow set', () => {
    const mulberry32 = (seed) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const rand = mulberry32(0x5eed1e);
    const CALLS = ['c0', 'c1', 'c2', 'c3', 'c4'];
    const OPS = ['open', 'close', 'clear', 'interrupt', 'composer', 'turn-end', 'growth'];
    const l = mk();
    const shadow = new Map(); // callId -> openedAt
    let interrupting = false;
    let at = 0;
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];

    for (let step = 0; step < 1000; step += 1) {
      at += 1 + Math.floor(rand() * 500000); // 0 .. ~500 s per step, ~69 h over the run
      const op = pick(OPS);
      if (op === 'open') {
        const id = pick(CALLS);
        l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source: 'codex-rollout', meta: { op: 'open', callId: id, name: NAME } });
        shadow.set(id, at);
        interrupting = false;
      } else if (op === 'close') {
        const id = pick(CALLS);
        l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source: 'codex-rollout', meta: { op: 'close', callId: id } });
        shadow.delete(id);
      } else if (op === 'clear') {
        l.record(EVIDENCE.AGENT_TOOL_CALL, { at, source: 'codex-rollout', meta: { op: 'clear', reason: 'turn-boundary' } });
        shadow.clear();
        interrupting = false;
      } else if (op === 'interrupt') {
        l.record(EVIDENCE.USER_INTERRUPT, { at, source: 'input' });
        if (shadow.size > 0) interrupting = true;
      } else if (op === 'composer') {
        l.record(EVIDENCE.AGENT_READY_COMPOSER, { at, source: 'screen' });
        if (shadow.size > 0 && interrupting) { shadow.clear(); interrupting = false; }
      } else if (op === 'turn-end') {
        l.record(EVIDENCE.AGENT_TURN_END, { at, source: 'hook' });
      } else {
        l.record(EVIDENCE.AGENT_TRANSCRIPT_GROWTH, { at, source: 'codex-rollout' });
      }
      // expiry is a fact of the ledger's own clock: 2 h from openedAt
      for (const [id, openedAt] of shadow) if (at - openedAt > CODEX_TOOL_CALL_MAX_MS) shadow.delete(id);

      const x = l.verdict(at);
      assert.equal(x.reason.startsWith('tool:'), shadow.size > 0,
        `step=${step} op=${op} at=${at} reason=${x.reason} shadow=${shadow.size}`);
      if (shadow.size > 0) assert.notEqual(x.status, 'stalled', `step=${step} op=${op}`);
      assert.equal(l.toolCalls.size, shadow.size, `step=${step} op=${op} map=${l.toolCalls.size} shadow=${shadow.size}`);
    }
  });
});
