'use strict';

// Incident replay, red-first against the legacy semantics, green against
// the ledger. The same contract assertions run against a TARGET selected by an env var read at
// test time (never set here):
//
//   RED (legacy adapter, must FAIL):
//     STATUS_INCIDENT_TARGET=legacy node --test --test-force-exit tests/session-status-ledger-incidents.test.js
//     -> the "incident contract" tests fail for windows A and B and the CPU-bound turn (legacy reports running/stalled
//        where the truth is idle / running); see the report for the recorded output.
//   GREEN (ledger, default):
//     node --test --test-force-exit tests/session-status-ledger-incidents.test.js
//     -> all tests pass.
//
// The always-on "legacy adapter reproduces the incident" tests pin what the adapter says, so the
// red proof cannot silently rot.
//
// Fixtures: tests/fixtures/status-incidents/*.json — all synthetic, hand-built to
// the incident shapes: two idle session windows, a CPU-bound silent turn, a wedged turn, the
// /model paint and the codex resume repaint.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');
const { classifyPtyChunk } = require('../lib/terminal-activity-evidence');
const { getStateDetector } = require('../workers/state-detectors');

const DIR = path.join(__dirname, 'fixtures', 'status-incidents');
const load = (name) => JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
const T0 = 1_790_000_000_000;
const STALL = 600000;

function stableEvents(fx) {
  return fx.events.map((e, i) => ({ ...e, i })).sort((a, b) => a.t - b.t || a.i - b.i);
}

// ---- targets: (fixture) -> statusAt(tMs) -------------------------------------------------------
function ledgerTarget(fx) {
  const events = stableEvents(fx);
  return (tMs) => {
    const l = new SessionStatusLedger({ sessionId: fx.name, providerId: fx.provider, now: T0 - 3_600_000 });
    for (const e of events) if (e.t <= tMs) l.record(e.kind, { at: T0 + e.t, source: e.source || '' });
    return l.verdict(T0 + tMs).status;
  };
}

// Thin adapter of today's branch order for the fields involved: ANY active PTY chunk (viewer
// repaint included) opens/extends the turn; lastActivity (keystrokes) counts as liveness; a 15 s
// bus hold keeps Running after any chunk or close; the stall verdict fires at 10 min of quiet
// measured from the max of every clock; a pty byte cancels the stall.
function legacyTarget(fx) {
  const events = stableEvents(fx);
  return (tMs) => {
    let open = false; let openAt = 0; let lastPty = 0; let lastActivity = 0; let holdUntil = 0;
    for (const e of events) {
      if (e.t > tMs) break;
      const k = e.kind;
      if (k === EVIDENCE.AGENT_TURN_START || k === EVIDENCE.AGENT_BUSY_LINE || k === EVIDENCE.AGENT_TOOL_ACTIVITY) {
        if (!open) openAt = e.t;
        open = true; lastPty = e.t; holdUntil = e.t + 15000;
      } else if (k === EVIDENCE.VIEWER_OUTPUT) {
        if (!open) openAt = e.t;
        open = true; lastPty = e.t; holdUntil = e.t + 15000;
      } else if (k === EVIDENCE.USER_INPUT || k === EVIDENCE.USER_INTERRUPT || k === EVIDENCE.USER_SUBMIT) {
        lastActivity = e.t;
      } else if (k === EVIDENCE.AGENT_TURN_END || k === EVIDENCE.AGENT_READY_COMPOSER) {
        open = false; holdUntil = e.t + 15000;
      }
    }
    if (open) {
      const liveness = Math.max(openAt, lastPty, lastActivity);
      return tMs - liveness >= STALL ? 'stalled' : 'running';
    }
    return tMs < holdUntil ? 'running' : 'idle';
  };
}

const target = () => (process.env.STATUS_INCIDENT_TARGET === 'legacy' ? legacyTarget : ledgerTarget);
const range = (a, b, step) => { const out = []; for (let t = a; t <= b; t += step) out.push(t); return out; };

describe('legacy adapter reproduces the incidents (pins the red side)', () => {
  it('window B: legacy says running then stalled on a fully idle session', () => {
    const fx = load('i1-window-b.json');
    const legacy = legacyTarget(fx);
    assert.equal(legacy(30000), 'running');
    assert.equal(legacy(700000), 'stalled');
    assert.equal(fx.legacyVerdicts.some((x) => x.quietMs >= 600000), true, 'production emitted turn-stalled');
  });
  it('window A: legacy holds running after the Stop hook and again after the viewer replay', () => {
    const fx = load('i1-window-a.json');
    const legacy = legacyTarget(fx);
    assert.equal(legacy(10000), 'running');
    assert.equal(legacy(75000), 'running');
  });
  it('legacy stalls a CPU-bound turn with no output at 10 min', () => {
    assert.equal(legacyTarget(load('e0.json'))(600000), 'stalled');
  });
});

describe('incident contract (RED on legacy, GREEN on the ledger)', () => {
  it('window A: idle from the AGENT_TURN_END tick onward', () => {
    const fx = load('i1-window-a.json');
    const status = target()(fx);
    const from = fx.expect.idleFromT;
    for (const t of [from, from + 1000, from + 8000, from + 20000, 75000, 79000, 100000]) {
      assert.equal(status(t), 'idle', `t=${t}`);
    }
  });

  it('window B: idle throughout, never running or stalled (incl. past 10 min)', () => {
    const fx = load('i1-window-b.json');
    const status = target()(fx);
    const probes = [...range(0, 60000, 5000), ...fx.expect.probeAfterMs, ...fx.events.map((e) => e.t).filter((t) => t >= 0)];
    for (const t of probes) assert.equal(status(t), 'idle', `t=${t}`);
  });

  it('a CPU-bound turn with zero output stays running for 10 min', () => {
    const fx = load('e0.json');
    const status = target()(fx);
    for (const t of range(0, fx.expect.runningThroughMs, 5000)) assert.equal(status(t), 'running', `t=${t}`);
  });
});

describe('ledger-only incidents', () => {
  it('a wedged turn is running until stallMs after the last agent evidence, then stalled', () => {
    const fx = load('wedge.json');
    const status = ledgerTarget(fx);
    assert.equal(status(fx.expect.runningAtMs), 'running');
    assert.equal(status(5000 + STALL - 1), 'running');
    assert.equal(status(fx.expect.stalledFromMs), 'stalled');
    assert.equal(status(fx.expect.stalledAtMs), 'stalled');
  });

  it('/model paint: viewer bursts + a viewer-provoked ready composer stay idle', () => {
    const fx = load('model-paint-2026-08-07.json');
    const status = ledgerTarget(fx);
    for (const t of fx.expect.probeAfterMs) assert.equal(status(t), 'idle', `t=${t}`);
    // and the classifier is what makes that so:
    const claude = getStateDetector('claude-code');
    const frame = '\x1b[2J\x1b[H────────\r\n❯ \r\n────────\r\n  ▶▶ auto mode on (shift+tab to cycle) · ← for agents\r\n';
    assert.equal(classifyPtyChunk({ detector: claude, chunk: frame, viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
  });

  it('codex resume repaint: no AGENT_BUSY_LINE, never running, stays unknown', () => {
    const fx = load('codex-resume-repaint-2026-08-04.json');
    const codex = getStateDetector('codex');
    assert.equal(codex.isBusyStatusChunk(fx.chunk), false);
    const out = classifyPtyChunk({ detector: codex, chunk: fx.chunk, viewerProvoked: true });
    assert.notEqual(out.kind, EVIDENCE.AGENT_BUSY_LINE);
    assert.equal(out.kind, EVIDENCE.VIEWER_OUTPUT);
    const status = ledgerTarget(fx);
    for (const t of [0, 500, 20000, 700000]) assert.equal(status(t), 'unknown', `t=${t}`);
  });
});

// Process evidence (cumulative CPU time) is agent-class; viewer output is not.
describe('process evidence vs stall', () => {
  const cpuEvery = (fx, everyMs, untilMs) => {
    const events = [...fx.events];
    for (let t = everyMs; t <= untilMs; t += everyMs) events.push({ t, kind: EVIDENCE.PROCESS_CPU_ACTIVE, source: 'process:cpu-active' });
    return { ...fx, events };
  };

  it('wedge fixture with cpu 0 (no process evidence) is stalled from stallMs; the same fixture with cpu-active samples every 10 s stays running', () => {
    const wedge = load('wedge.json');
    assert.equal(ledgerTarget(wedge)(wedge.expect.stalledAtMs), 'stalled');
    const busy = ledgerTarget(cpuEvery(wedge, 10_000, 660_000));
    for (const t of [300_000, 605_000, 630_000, 660_000]) assert.equal(busy(t), 'running', `t=${t}`);
  });

  it('cpu evidence stops at 5 min: the stall clock restarts from the LAST cpu sample (stallMs later), not the turn start', () => {
    const status = ledgerTarget(cpuEvery(load('wedge.json'), 10_000, 300_000));
    assert.equal(status(300_000 + STALL - 1), 'running');
    assert.equal(status(300_000 + STALL), 'stalled');
  });

  it('process evidence never closes a turn: an authoritative open turn with cpu samples and no close stays running, not idle', () => {
    const status = ledgerTarget(cpuEvery(load('wedge.json'), 10_000, 1_800_000));
    assert.equal(status(1_800_000), 'running');
  });

  it('a closed turn with viewer output every 5 s and no agent evidence yields idle (viewer output does not defeat stall or open a turn)', () => {
    const events = [{ t: 0, kind: EVIDENCE.AGENT_TURN_END, source: 'hook-stop' }];
    for (let t = 5000; t <= 700_000; t += 5000) events.push({ t, kind: EVIDENCE.VIEWER_OUTPUT, source: 'viewer' });
    const status = ledgerTarget({ name: 'viewer-only', provider: 'claude-code', events });
    for (const t of [5000, 60_000, 300_000, 605_000, 700_000]) assert.equal(status(t), 'idle', `t=${t}`);
  });

  it('a wedged authoritative turn with viewer output every 5 s still stalls (viewer output does not reset the stall clock)', () => {
    const wedge = load('wedge.json');
    const events = [...wedge.events];
    for (let t = 5000; t <= 700_000; t += 5000) events.push({ t, kind: EVIDENCE.VIEWER_OUTPUT, source: 'viewer' });
    assert.equal(ledgerTarget({ ...wedge, events })(660_000), 'stalled');
  });
});
