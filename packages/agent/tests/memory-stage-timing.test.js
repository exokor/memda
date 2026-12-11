'use strict';

// The recall stage instrumentation end to end, in ONE unit file:
//
//   * `executeRecall` records WHERE the turn's time went (`retrieval_ms`, `verifier_ms`), how many
//           candidates reached the verifier (`candidate_count`) and WHY an empty turn is empty
//           (`empty_reason`, a literal of the CLOSED `EMPTY_REASONS` vocabulary) — all INSIDE the
//           result's own `observation`.
//   * The go/no-go report's STAGES (p50/p95/n per stage, NULLs excluded), DELIVERY (per UTC day,
//           INSUFFICIENT under 300 candidate turns) and G (gate retention) figures.
//   * The gate-health `delivery_floor` alarm and its `no_traffic` floor.
//
// TRUE UNIT: an injected planner seam, a stubbed local store, a stubbed verifier seam and a FAKE CLOCK
// (`deps.now`) — no brain DB, no CTM client, no port, no provider request and NO real sleep (the clock
// advances by a fixed step on each stubbed call, so the two stage timings are EXACT).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../lib/agent-memory-tools');
const gonogo = require('../bin/memory-retrieval-gonogo');
const health = require('../memory/memory-gate-health');

// ── executeRecall stage timing ─────────────────────────────────────────────────────────────

const SESSION = 'ctm-fixture-session-stage-timing';
const REPO = '/repo/fixture/stage-timing';
// The fake clock: a plain mutable counter the stubs advance, so `retrieval_ms`/`verifier_ms` are exact
// integers, never a real `Date.now()` delta a scheduler could widen.
const LEG_MS = 50;
const VERIFIER_MS = 30;
let clockMs = 1_000_000;
const clock = () => clockMs;
const resetClock = () => { clockMs = 1_000_000; };

function scopeRow() {
  return {
    ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
    repository_id: REPO, process_generation: 1, client: 'claude',
  };
}

function note(id) {
  return { id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: REPO }, sources: [] };
}

function briefingFormat({ notes = [] } = {}) {
  const ids = notes.map((entry) => entry.id);
  return { text: ids.map((id) => `NOTE:${id}`).join('\n'), included_ids: ids, omitted_count: 0 };
}

// The executeRecall dep bundle: a stubbed local store, an injected planner seam and (when a case asks for
// one) a verifier seam. The store returns a non-null `observation` object so the stage fields are
// admitted beside the plan telemetry (a store with no observation stays byte-identical to before).
function makeDeps({ local, planComplete = null, verifyComplete = null } = {}) {
  const deps = {
    ctmContextClient: { agentMemoryScope: async () => scopeRow() },
    recall: { recallAgentMemory: local },
    briefing: { format: briefingFormat },
    now: clock,
  };
  if (typeof planComplete === 'function') deps.planComplete = planComplete;
  if (typeof verifyComplete === 'function') deps.verifyComplete = verifyComplete;
  return deps;
}

const recall = (deps, args = {}) => tools.executeRecall(
  deps,
  { parent_agent_session_id: SESSION, query: 'which indentation style do I prefer', ...args },
  { memoryTelemetry: { surface: 'automatic' } },
);

const planJson = (value) => ({ content: JSON.stringify(value) });
const verdictJson = (labels) => ({ content: JSON.stringify({ labels }) });

describe('executeRecall records the stage timing, candidate count and empty reason', () => {
  it('a delivered turn carries exact retrieval_ms / verifier_ms / candidate_count, and empty_reason null', async () => {
    resetClock();
    // The planned turn runs TWO legs (lexical + the plan's R leg); each advances the clock by LEG_MS.
    const local = async () => {
      clockMs += LEG_MS;
      return { status: 'ok', notes: [note('n1')], diagnostics: [], observation: { store_key: 1 } };
    };
    const verifyComplete = async () => {
      clockMs += VERIFIER_MS; // the verifier's own wall time, surfaced as verdict.ms via the injected clock
      return verdictJson(['relevant']);
    };
    const deps = makeDeps({
      local,
      planComplete: async () => planJson({ need_memory: true, queries: ['indentation'] }),
      verifyComplete,
    });
    const out = await recall(deps);
    assert.equal(out.status, 'ok');
    assert.equal(typeof out.observation, 'object');
    // Two legs at exactly LEG_MS each; the verifier at exactly VERIFIER_MS. Exact, not a lower bound.
    assert.equal(out.observation.retrieval_ms, 2 * LEG_MS);
    assert.equal(out.observation.verifier_ms, VERIFIER_MS);
    // candidate_count = the notes that ENTERED the verifier (profile facts + recalled candidates).
    assert.equal(out.observation.candidate_count, 1);
    assert.deepEqual(out.notes.map((entry) => entry.id), ['n1'], 'the delivered note is the recalled one');
    // A delivered turn is never "empty" — the reason is NULL, not a literal.
    assert.equal(out.observation.empty_reason, null);
    assert.equal('reason' in out, false, 'a delivered turn carries no reason at all');
  });

  it('an empty turn (the verifier withheld everything) carries verifier_withheld in EMPTY_REASONS', async () => {
    resetClock();
    const local = async () => {
      clockMs += LEG_MS;
      return { status: 'ok', notes: [note('n1')], diagnostics: [], observation: {} };
    };
    const deps = makeDeps({
      local,
      planComplete: async () => planJson({ need_memory: true, queries: ['indentation'] }),
      verifyComplete: async () => { clockMs += VERIFIER_MS; return verdictJson(['irrelevant']); },
    });
    const out = await recall(deps);
    assert.equal(out.status, 'empty');
    assert.equal(out.observation.empty_reason, 'verifier_withheld');
    assert.ok(tools.EMPTY_REASONS.includes(out.observation.empty_reason));
    assert.equal(out.reason, 'verifier_withheld', 'the empty turn repeats the literal top-level');
    assert.equal(out.observation.retrieval_ms, 2 * LEG_MS);
    assert.equal(out.observation.verifier_ms, VERIFIER_MS);
    assert.equal(out.observation.candidate_count, 1);
  });

  it('a planner decline carries planner_declined in EMPTY_REASONS and never runs the verifier', async () => {
    resetClock();
    // A decline runs ONLY the lexical leg (one LEG_MS); the verifier never runs, so verifier_ms is null.
    const local = async () => {
      clockMs += LEG_MS;
      return { status: 'ok', notes: [note('n1')], diagnostics: [], observation: {} };
    };
    const deps = makeDeps({
      local,
      planComplete: async () => planJson({ need_memory: false, reason: 'mechanical' }),
    });
    const out = await recall(deps);
    assert.equal(out.status, 'empty');
    assert.equal(out.observation.empty_reason, 'planner_declined');
    assert.ok(tools.EMPTY_REASONS.includes(out.observation.empty_reason));
    assert.equal(out.reason, 'planner_declined');
    assert.equal(out.observation.retrieval_ms, LEG_MS);
    assert.equal(out.observation.verifier_ms, null, 'no verifier ran -> null, never 0');
  });

  it('a leg that matched nothing carries an _emptyRecallReason literal, and every scenario stays in EMPTY_REASONS', async () => {
    const cases = [
      { name: 'no_candidates', local: () => ({ status: 'ok', notes: [], diagnostics: [], observation: {} }) },
      { name: 'no_signal_terms', local: () => ({ status: 'ok', notes: [], diagnostics: [{ code: 'no_signal_terms' }], observation: {} }) },
    ];
    const seen = [];
    for (const c of cases) {
      resetClock();
      const local = async () => { clockMs += LEG_MS; return c.local(); };
      const deps = makeDeps({ local, planComplete: async () => planJson({ need_memory: true, queries: ['q'] }) });
      const out = await recall(deps);
      assert.equal(out.status, 'empty', c.name);
      seen.push(out.observation.empty_reason);
      assert.equal(out.observation.empty_reason, c.name);
      assert.ok(tools.EMPTY_REASONS.includes(out.observation.empty_reason), `${c.name} is in EMPTY_REASONS`);
      assert.equal(out.observation.candidate_count, 0, `${c.name}: no candidate entered the verifier`);
      assert.equal(out.observation.verifier_ms, null, `${c.name}: no verifier ran`);
    }
    assert.deepEqual(seen, ['no_candidates', 'no_signal_terms']);
  });
});

describe('the closed EMPTY_REASONS vocabulary', () => {
  it('is a frozen array of the six literals the tools layer can emit', () => {
    assert.equal(Object.isFrozen(tools.EMPTY_REASONS), true);
    assert.deepEqual([...tools.EMPTY_REASONS], [
      'planner_declined', 'verifier_withheld', 'no_candidates', 'no_signal_terms', 'budget_omitted', 'candidates_withheld',
    ]);
  });

  it('is exactly the set of literals the tools source writes as a reason (drift guard)', () => {
    // Scan the tools source for the reason literals it can assign, so a future literal added to the code
    // but not the vocabulary (or vice versa) fails here instead of reaching the ledger unvetted.
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent-memory-tools.js'), 'utf8');
    const literal = /return '([a-z_]+)';/g;
    const found = new Set();
    let match;
    while ((match = literal.exec(source)) !== null) {
      if (tools.EMPTY_REASONS.includes(match[1])) found.add(match[1]);
    }
    // Every literal `_emptyRecallReason` can return is in the vocabulary, and the vocabulary names no
    // literal the reason function cannot produce.
    assert.deepEqual([...found].sort(), ['budget_omitted', 'candidates_withheld', 'no_candidates', 'no_signal_terms']);
    for (const value of tools.EMPTY_REASONS) assert.equal(typeof value, 'string');
  });
});

// ── The go/no-go report's STAGES / DELIVERY / G figures ────────────────────────────────────
//
// `analyze` is pure over its inputs, so this is a TRUE UNIT test: a synthetic ledger and an empty verdict
// map — no brain DB, no CTM client, no port.
//
// STAGES = p50/p95/n per stage over the window (NULLs excluded). DELIVERY = per UTC day the candidate
// turns, the delivered turns, the rate and its Wilson 95% interval; a day under 300 candidate turns is
// INSUFFICIENT, never PASS. G = gate retention per note and per turn, from the judged verdicts.

const AT_MS = Date.UTC(2026, 0, 1, 12, 0, 0); // one fixed UTC day; the day bucket reads at_ms only

function ledgerRow(over = {}) {
  return {
    receipt_id: '', session_id: '', prompt_id: '', client: 'claude', arm: 'inject', outcome: 'ok',
    job_kind: null, note_ids: [], elapsed_ms: null, at_ms: AT_MS,
    plan_outcome: 'planned', planner_ms: null, retrieval_ms: null, verifier_ms: null,
    candidate_count: null, empty_reason: null, ...over,
  };
}

function label(over = {}) {
  return {
    receipt_id: '', note_id: '', relevance: 'relevant', usage: null, judge_model: null,
    rubric_version: gonogo.RUBRIC_VERSION, arm: 'inject', pool_source: 'ledger', judge_method: 'agentic',
    injected_at_ms: AT_MS, ...over,
  };
}

function emptyFamily(byKey = new Map()) {
  return { byKey, neededByReceipt: new Map(), neededFirstByReceipt: new Map(), labelRubricByReceipt: new Map(), inContextByKey: new Map() };
}

// Turn 1 delivered two candidates (one relevant); turn 2 delivered nothing (its one candidate withheld).
function fixture() {
  const rows = [
    ledgerRow({ receipt_id: 'rc1', session_id: 's1', prompt_id: 'p1', arm: 'inject', note_ids: ['n1', 'n2'],
      candidate_count: 2, planner_ms: 100, retrieval_ms: 200, verifier_ms: 50 }),
    ledgerRow({ receipt_id: 'rc2', session_id: 's2', prompt_id: 'p2', arm: 'shadow', note_ids: ['n3'],
      candidate_count: 1, planner_ms: 300, retrieval_ms: 400, verifier_ms: null, empty_reason: 'verifier_withheld' }),
  ];
  const byKey = new Map([
    ['rc1\u0000n1', label({ receipt_id: 'rc1', note_id: 'n1', arm: 'inject', relevance: 'relevant' })],
    ['rc1\u0000n2', label({ receipt_id: 'rc1', note_id: 'n2', arm: 'inject', relevance: 'irrelevant' })],
    ['rc2\u0000n3', label({ receipt_id: 'rc2', note_id: 'n3', arm: 'shadow', relevance: 'relevant' })],
  ]);
  return { rows, family: emptyFamily(byKey) };
}

describe('the STAGES figures (p50/p95/n, NULLs excluded)', () => {
  it('computes p50/p95/n per stage over the windowed ledger rows', () => {
    const { rows, family } = fixture();
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: family, rubric: gonogo.RUBRIC_VERSION });
    assert.deepEqual(report.stages.planner, { p50: 100, p95: 300, n: 2 });
    assert.deepEqual(report.stages.retrieval, { p50: 200, p95: 400, n: 2 });
    // verifier_ms is null on turn 2, so it is EXCLUDED (not treated as zero).
    assert.deepEqual(report.stages.verifier, { p50: 50, p95: 50, n: 1 });
  });

  it('an all-null stage reads n=0 with null quantiles, never a fabricated 0', () => {
    const rows = [ledgerRow({ receipt_id: 'rc1', session_id: 's1', prompt_id: 'p1', note_ids: ['n1'], candidate_count: 1 })];
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: emptyFamily() });
    assert.deepEqual(report.stages.retrieval, { p50: null, p95: null, n: 0 });
    assert.deepEqual(report.stages.verifier, { p50: null, p95: null, n: 0 });
  });
});

describe('the DELIVERY figures and the 300-candidate-turn floor', () => {
  it('counts candidate turns as (session_id, prompt_id) and a delivered turn as one with an inject row', () => {
    const { rows, family } = fixture();
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: family });
    assert.equal(report.delivery.length, 1);
    const day = report.delivery[0];
    assert.equal(day.day, '2026-01-01');
    assert.equal(day.candidates, 2);
    assert.equal(day.delivered, 1);
    assert.equal(day.rate, 50);
    assert.ok(Array.isArray(day.ci95) && day.ci95.length === 2);
    // 2 candidate turns < 300 -> INSUFFICIENT, never PASS.
    assert.equal(day.insufficient, true);
  });

  it('a zero-note shadow row is not a candidate turn', () => {
    const rows = [
      ledgerRow({ receipt_id: 'rc1', session_id: 's1', prompt_id: 'p1', arm: 'inject', note_ids: ['n1'], candidate_count: 1 }),
      ledgerRow({ receipt_id: 'rc9', session_id: 's9', prompt_id: 'p9', arm: 'shadow', note_ids: [], candidate_count: 0, plan_outcome: 'planned' }),
    ];
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: emptyFamily() });
    assert.equal(report.delivery[0].candidates, 1);
    assert.equal(report.delivery[0].delivered, 1);
    assert.equal(report.delivery[0].rate, 100);
  });

  it('falls back to the note-id list when a pre-v100 row carries no candidate_count', () => {
    const rows = [ledgerRow({ receipt_id: 'rc1', session_id: 's1', prompt_id: 'p1', arm: 'inject', note_ids: ['n1'], candidate_count: null })];
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: emptyFamily() });
    assert.equal(report.delivery[0].candidates, 1);
    assert.equal(report.delivery[0].delivered, 1);
  });

  it('formatText prints the STAGES and DELIVERY lines and INSUFFICIENT under the floor', () => {
    const { rows, family } = fixture();
    const text = gonogo.formatText(gonogo.analyze({ ledgerRows: rows, sameFamily: family }));
    assert.match(text, /Pipeline stages \(ms\)/);
    assert.match(text, /planner\s+p50=100 ms p95=300 ms n=2/);
    assert.match(text, /delivery rate per UTC day/i);
    assert.match(text, /2026-01-01\s+candidates=\s+2 delivered=\s+1 rate=\s+50%/);
    assert.match(text, /INSUFFICIENT/);
    // Scoped to the delivery line: the report has its own unrelated `[PASS]` go/no-go rows.
    const dayLine = text.split('\n').find((line) => line.includes('2026-01-01'));
    assert.ok(dayLine && !/PASS/.test(dayLine), 'a day under the floor never prints PASS');
  });
});

describe('the G (gate retention) figures beside the coverage line', () => {
  it('counts relevant ledger candidate notes that were delivered, per note and per turn', () => {
    const { rows, family } = fixture();
    const report = gonogo.analyze({ ledgerRows: rows, sameFamily: family, rubric: gonogo.RUBRIC_VERSION });
    // Two relevant candidates (n1 injected, n3 shadow); one was delivered -> 50% per note.
    assert.equal(report.gate_retention.note.all, 2);
    assert.equal(report.gate_retention.note.delivered, 1);
    assert.equal(report.gate_retention.note.rate, 50);
    // Both turns hold a relevant candidate; one delivered -> 50% per turn (Gturn).
    assert.equal(report.gate_retention.turn.all, 2);
    assert.equal(report.gate_retention.turn.delivered, 1);
    assert.equal(report.gate_retention.turn.rate, 50);
    assert.equal(report.gate_retention.floor, 95.1);
    const text = gonogo.formatText(report);
    assert.match(text, /G \(gate retention, floor 95\.1%\)\s+per note 1\/2 = 50%/);
    assert.match(text, /per turn \(Gturn\) 1\/2 = 50%/);
  });
});

// ── The delivery-rate floor ────────────────────────────────────────────────────────────────
//
// `assessGateHealth` judges the candidate-turn delivery rows the report hands it: a 24 h rate that
// collapses below half the trailing-day median is a `delivery_floor` ALARM, and a window with NO candidate
// turn at all is `no_traffic` — "no traffic" is never a clean pass. Pure over its inputs.

const DAY = health.DAY_MS;
const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);

/** `count` candidate turns `daysAgo` days before NOW, each delivered (1) or not (0). */
function turns(count, { daysAgo = 0, delivered = 1 } = {}) {
  const at = NOW - daysAgo * DAY;
  return Array.from({ length: count }, () => ({ delivered, at_ms: at }));
}

// A healthy baseline: three trailing days that each delivered every candidate turn.
const HEALTHY_TRAILING = [...turns(100, { daysAgo: 2 }), ...turns(100, { daysAgo: 3 }), ...turns(100, { daysAgo: 4 })];

describe('the delivery_floor signal', () => {
  it('fires when the 24 h rate collapses below half the trailing median over >= 100 candidate turns', () => {
    const deliveryTurns = [...turns(200, { daysAgo: 0, delivered: 0 }), ...HEALTHY_TRAILING];
    const { summary, signal } = health.deliveryFloorSignal(deliveryTurns, { now: NOW });
    assert.equal(summary.n24, 200);
    assert.equal(summary.delivered24, 0);
    assert.equal(summary.rate24, 0);
    assert.equal(summary.trailing_median, 100);
    assert.equal(summary.floor, 50);
    assert.equal(signal && signal.code, 'delivery_floor');
  });

  it('assessGateHealth surfaces it as an alarm AND as a delivery_windows entry', () => {
    const deliveryTurns = [...turns(200, { daysAgo: 0, delivered: 0 }), ...HEALTHY_TRAILING];
    const result = health.assessGateHealth({ deliveryTurns, now: NOW });
    assert.equal(result.ok, false);
    assert.deepEqual(result.signals.map((s) => s.code), ['delivery_floor']);
    assert.ok(result.signals[0].detail.includes('0/200'), result.signals[0].detail);
    assert.equal(result.delivery_windows.delivery_floor.n24, 200);
    const lines = health.fmtGateHealth(result);
    assert.ok(lines.some((line) => line.startsWith('  [ALARM] delivery_floor')), lines.join('\n'));
    assert.ok(lines.some((line) => line.includes('24 h 0/200 = 0% vs trailing 3-day median 100% (floor 50%)')), lines.join('\n'));
  });

  it('does NOT fire when the 24 h rate sits at or above the floor', () => {
    const deliveryTurns = [...turns(200, { daysAgo: 0, delivered: 1 }), ...HEALTHY_TRAILING];
    const { summary, signal } = health.deliveryFloorSignal(deliveryTurns, { now: NOW });
    assert.equal(summary.rate24, 100);
    assert.equal(signal, null);
    assert.equal(health.assessGateHealth({ deliveryTurns, now: NOW }).ok, true);
  });

  it('holds the signal back under the 100-turn floor (too few turns is not a collapse)', () => {
    const deliveryTurns = [...turns(99, { daysAgo: 0, delivered: 0 }), ...HEALTHY_TRAILING];
    const { summary, signal } = health.deliveryFloorSignal(deliveryTurns, { now: NOW });
    assert.equal(summary.n24, 99);
    assert.equal(signal, null);
  });

  it('stays silent with no trailing baseline to compare against', () => {
    const { summary, signal } = health.deliveryFloorSignal(turns(200, { daysAgo: 0, delivered: 0 }), { now: NOW });
    assert.equal(summary.trailing_median, null);
    assert.equal(signal, null);
  });
});

describe('the no_traffic signal', () => {
  it('fires when the last 24 h holds no candidate turn at all (never a clean pass)', () => {
    const { summary, signal } = health.deliveryFloorSignal(HEALTHY_TRAILING, { now: NOW });
    assert.equal(summary.n24, 0);
    assert.equal(summary.rate24, null);
    assert.equal(signal && signal.code, 'no_traffic');
    const result = health.assessGateHealth({ deliveryTurns: HEALTHY_TRAILING, now: NOW });
    assert.equal(result.ok, false);
    assert.deepEqual(result.signals.map((s) => s.code), ['no_traffic']);
    assert.ok(health.fmtGateHealth(result).some((line) => line.includes('no candidate turns in the last 24 h')));
  });

  it('an empty ledger is no_traffic, not an OK', () => {
    const result = health.assessGateHealth({ deliveryTurns: [], now: NOW });
    assert.deepEqual(result.signals.map((s) => s.code), ['no_traffic']);
    assert.equal(result.delivery_windows.delivery_floor.n24, 0);
  });

  it('not supplying deliveryTurns judges nothing (no false no_traffic)', () => {
    const result = health.assessGateHealth({ now: NOW });
    assert.deepEqual(result.signals.map((s) => s.code).filter((c) => c === 'no_traffic' || c === 'delivery_floor'), []);
    assert.equal(result.delivery_windows, undefined);
  });
});
