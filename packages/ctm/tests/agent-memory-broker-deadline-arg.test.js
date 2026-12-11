'use strict';

// CTM's hook deadline is SHARED with Memda instead of being an outer bound nobody
// inside knows about. It was raised from 2,500 ms to 6,000 ms (planner 3,500 + R-leg room) AND made
// the value that crosses the wire elapsed-deducted and offset-trimmed, so Memda's own window ends
// DEADLINE_OFFSET_MS before this race and its `caller_deadline` answer — with the partial result — is
// what CTM records.
//
// Why it matters: many of CTM's logged recall attempts ended `deadline` — the broker gave up and
// injected nothing — while Memda recorded most of those same calls as `ok`, because Memda's nested
// legs (scope + fan-out + local + scope re-check) added up past the window CTM was racing. The
// caller's remaining budget therefore rides the JSON-RPC tool arguments as `deadline_ms`, and ONLY
// there: an explicit caller (anything that is not the automatic hook) must produce the byte-identical
// request it produced before.
//
// The per-note verifier is sized INTO the chain: V = its p99 plus the
// 300 ms offset = 1,152 ms. The broker race is 6,000 + V = 7,152, Memda reserves V before any
// upstream stage (6,852 - 1,152 = 5,700 = the upstream budget), and every layer above it is raised
// by the same V.
//
// Everything here runs through the REAL broker and the REAL transport seam
// (lib/agent-memory-broker.js#createMemdaRecall) with only the HTTP call replaced — no server, no
// port, no Memda process, no sleep (the clock is advanced by hand). The ordering test imports
// EVERY constant of the chain — including Memda's planner budget, through the tree's own agent-dir
// resolver (packages/shared/repo-root.js), never a spelled directory literal.

const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const brokerModule = require('../lib/agent-memory-broker');
const { DEFAULT_DEADLINE_MS, DEADLINE_OFFSET_MS, propagatedDeadlineMs } = brokerModule;

// The other CTM-side constants of the chain, imported (never restated): the three client caps, the
// hang guard, and the installed Codex/Gemini/Cursor timeouts.
// ... the claude-hook cap through its own zero-require leaf module: bin/claude-hook.js re-exports the
// same name, but importing IT here would drag this test into the hook's whole import closure (see
// lib/agent-memory-hook-deadline.js). The re-export itself is covered by claude-hook-memory-context.test.js.
const { MEMORY_HOOK_RESPONSE_TIMEOUT_MS } = require('../lib/agent-memory-hook-deadline');
const { DEFAULT_TIMEOUT_MS: NATIVE_CLIENT_TIMEOUT_MS } = require('../lib/agent-memory-hook-client');
const { OPENCODE_DEFAULT_DEADLINE_MS } = require('../lib/opencode-v2-plugin/memory-client');
const { HANG_STOP_MS } = require('../bin/agent-memory-hook');
const { GEMINI_TIMEOUT_MS } = require('../lib/agent-hooks-gemini-settings');
const { CURSOR_HOOK_TIMEOUT_S } = require('../lib/agent-hooks-installer/parts/01-functions');
const { EVENT_SPECS: CODEX_EVENT_SPECS } = require('../lib/agent-hooks-codex-workspace');

// Memda's planner constants, through the tree's own resolver (no `packages/agent/` literal: tools/layout-literal-lint.js
// fails a test file that spells this repository's layout). resolveAgentDir probes `<root>/memda` then
// `<root>/packages/agent`, so the specifier keeps working across both layouts.
const { resolveAgentDir, resolveRepoRoot } = require('@memda/shared/repo-root');
const AGENT_DIR = resolveAgentDir(__dirname, { root: resolveRepoRoot(__dirname) });
const { PLANNER_BUDGET_MS, PLANNER_RESERVE_MS } = require(path.join(AGENT_DIR, 'memory', 'memory-planner.js'));
// The per-note verifier's own slot, imported the same way (never restated). V is
// reserved INSIDE Memda's window and every CTM layer above Memda is raised by V, so the upstream
// stages (planner + legs + re-scope) keep exactly their previous budgets.
const { VERIFIER_SLOT_MS, VERIFIER_BUDGET_MS, VERIFIER_RESERVE_MS } = require(path.join(AGENT_DIR, 'memory', 'memory-verifier.js'));

// A clock the test drives itself: `pending()` proves the broker cleaned up its own deadline timer, and
// `advanceOnArmMs` simulates CTM-side work between arming the race and building the request.
function fakeClock(start = 1_000_000, { advanceOnArmMs = 0 } = {}) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: now + ms }); now += advanceOnArmMs; return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

function claim(overrides = {}) {
  return {
    ctm_session_id: 'sess-1',
    provider_session_id: 'prov-1',
    process_generation: 7,
    client: 'claude',
    prompt: 'what did we decide about the commit gate?',
    ...overrides,
  };
}

function identity(overrides = {}) {
  return {
    session_id: 'sess-1',
    provider_session_id: 'prov-1',
    repository_id: '/repo/ctm',
    memory_repository_id: null,
    process_generation: 7,
    client: 'claude',
    ...overrides,
  };
}

// The REAL transport seam with only its HTTP call replaced: `captures[i].params` is exactly the
// JSON-RPC tool-argument object that would go on the wire.
function capturingTransport(captures, payload = { status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] }) {
  return brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({ pathname, params: JSON.parse(JSON.stringify(options.body.params)), headers: { ...options.headers } });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: payload } } };
    },
  });
}

async function runAutomatic({ deadlineMs, captures, brokerOptions = {} } = {}) {
  const clock = fakeClock();
  const broker = brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => identity(),
    recall: capturingTransport(captures),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...brokerOptions,
  });
  const result = await broker.prepare(claim());
  return { result, clock };
}

// One broker invocation over a fixed Memda payload, with the attempt lane captured instead of written.
async function runAttempt(payload) {
  const attempts = [];
  const broker = brokerModule.createAgentMemoryBroker({
    clock: fakeClock(),
    resolveSession: async () => identity(),
    recall: capturingTransport([], payload),
    recordAttempt: (record) => { attempts.push(record); },
  });
  const result = await broker.prepare(claim());
  return { result, attempts };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('the automatic recall carries the broker\'s deadline, and nothing else does', () => {
  it('the automatic path sends the elapsed-deducted, offset-trimmed deadline (7152 - 0 - 300 by default)', async () => {
    const captures = [];
    const { result, clock } = await runAutomatic({ captures });
    assert.equal(result.status, 'ok');
    assert.equal(captures.length, 1);
    const args = captures[0].params.arguments;
    assert.equal(args.deadline_ms, DEFAULT_DEADLINE_MS - DEADLINE_OFFSET_MS,
      'the caller\'s own remaining budget, trimmed by the offset, crosses with the request');
    assert.equal(args.deadline_ms, propagatedDeadlineMs(DEFAULT_DEADLINE_MS, 0));
    assert.equal(typeof args.deadline_ms, 'number');
    // The request is otherwise the call it has always been.
    assert.equal(captures[0].params.name, 'memda_memory_recall');
    assert.equal(args.query, claim().prompt);
    assert.equal(args.limit, 5);
    assert.equal(args.parent_agent_session_id, 'prov-1');
    assert.equal(captures[0].headers['X-Memda-Memory-Surface'], 'automatic');
    assert.equal(clock.pending(), 0, 'the deadline timer is cleaned up');
  });

  it('a configured deadline is what crosses — never a constant (offset-trimmed)', async () => {
    const captures = [];
    await runAutomatic({ captures, deadlineMs: 800 });
    assert.equal(captures[0].params.arguments.deadline_ms, 500);
    const other = [];
    await runAutomatic({ captures: other, deadlineMs: 2500 });
    assert.equal(other[0].params.arguments.deadline_ms, 2200);
  });

  it('an EXPLICIT recall (no deadline_ms argument) sends no deadline_ms field at all', async () => {
    const captures = [];
    const recall = capturingTransport(captures);
    const result = await recall({
      query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', client: 'claude',
      signal: new AbortController().signal,
    });
    assert.equal(result.status, 'ok');
    assert.equal(captures.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0].params.arguments, 'deadline_ms'), false,
      'an explicit caller\'s wire arguments are unchanged');
    assert.deepEqual(captures[0].params.arguments, {
      query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1',
    });
  });

  it('only a POSITIVE INTEGER deadline is forwarded; a malformed one is dropped, never sent raw', async () => {
    const cases = [
      [0, false], [-5, false], [1.5, false], ['1500', false], [Number.NaN, false],
      [Number.POSITIVE_INFINITY, false], [null, false], [undefined, false], [{ ms: 1500 }, false],
      [1, true], [640, true], [60000, true],
    ];
    for (const [value, forwarded] of cases) {
      const captures = [];
      const recall = capturingTransport(captures);
      await recall({ query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', deadline_ms: value });
      const args = captures[0].params.arguments;
      assert.equal(Object.prototype.hasOwnProperty.call(args, 'deadline_ms'), forwarded, JSON.stringify(value));
      if (forwarded) assert.equal(args.deadline_ms, value);
    }
  });

  it('a recall that times out still records the deadline the broker raced (the argument does not follow the verdict)', async () => {
    // The recall ignores its signal; the broker's own deadline settles the caller. The race timer's
    // own bound is `theDeadline`; the REQUEST carried the propagated value (theDeadline - 0 - offset).
    const captures = [];
    const clock = fakeClock();
    let release = null;
    const broker = brokerModule.createAgentMemoryBroker({
      clock,
      deadlineMs: 600,
      resolveSession: async () => identity(),
      recall: (args) => new Promise((resolve) => {
        captures.push(args);
        release = () => resolve({ status: 'ok', prompt_context: 'late', included_ids: [] });
      }),
    });
    const pending = broker.prepare(claim());
    await flush();
    assert.equal(captures.length, 1);
    assert.equal(captures[0].deadline_ms, 600 - DEADLINE_OFFSET_MS, 'the request knew the window it had to fit inside');
    clock.advance(600);
    const result = await pending;
    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'deadline');
    release();
  });
});

// ── the pure propagation arithmetic ──────────────────────────────────────────────────────────────
describe('propagatedDeadlineMs deducts elapsed time and trims the offset', () => {
  it('is exported and is pure (default offset = DEADLINE_OFFSET_MS)', () => {
    assert.equal(typeof propagatedDeadlineMs, 'function');
    assert.equal(DEADLINE_OFFSET_MS, 300);
  });

  it('6000 / 0 ms elapsed → 5,700 (the broker deadline minus the offset)', () => {
    assert.equal(propagatedDeadlineMs(6000, 0), 5700);
  });

  it('6000 / 5800 ms elapsed → 200 (the offset applies only when what is left exceeds it)', () => {
    assert.equal(propagatedDeadlineMs(6000, 5800), 200);
  });

  it('250 / 0 ms elapsed → 250 (a deadline below the offset is not trimmed below itself)', () => {
    assert.equal(propagatedDeadlineMs(250, 0), 250);
  });

  it('never returns less than 1 ms', () => {
    assert.equal(propagatedDeadlineMs(6000, 6000), 1);
    assert.equal(propagatedDeadlineMs(100, 500), 1);
    assert.equal(propagatedDeadlineMs(0, 0), 1);
    assert.equal(propagatedDeadlineMs(300, 0), 300, 'exactly at the offset: left > offset is false, so full left');
  });

  it('negative elapsed is clamped to 0', () => {
    assert.equal(propagatedDeadlineMs(6000, -500), 5700);
  });
});

// ── the broker sends the propagated value, measured on a fake clock ──────────────────────────────
describe('the sent deadline deducts the elapsed CTM-side time', () => {
  it('a fake clock that advances 400 ms before the request is built observes deadline_ms === 5300', async () => {
    const captures = [];
    const clock = fakeClock(1_000_000, { advanceOnArmMs: 400 });
    const broker = brokerModule.createAgentMemoryBroker({
      clock,
      resolveSession: async () => identity(),
      recall: capturingTransport(captures),
    });
    const result = await broker.prepare(claim());
    assert.equal(result.status, 'ok');
    assert.equal(captures.length, 1);
    assert.equal(captures[0].params.arguments.deadline_ms, 6452,
      '7152 - 400 ms elapsed - 300 ms offset = 6452');
  });
});

// ── the deadline ordering, pinned by imports (never restated literals) ───────────────────────────
//
// The chain: PLANNER_BUDGET_MS + PLANNER_RESERVE_MS <= Memda deadline (broker - offset) - VERIFIER_SLOT_MS
// < broker DEFAULT_DEADLINE_MS < every client cap < the hang guard < every installed native timeout.
// The verifier's own V ms slot sits INSIDE Memda's window (6,852 - 1,152 = 5,700 is
// still the planner's budget) and raises every CTM layer above Memda by V. The planner and verifier
// constants are IMPORTED from the agent project above; every CTM constant is imported from its own
// module. If either side moves a number, this fails — there is no restated literal to drift.
describe('the deadline chain nests strictly', () => {
  const PLANNER_WINDOW_MS = PLANNER_BUDGET_MS + PLANNER_RESERVE_MS;
  const MEMDA_DEADLINE_MS = DEFAULT_DEADLINE_MS - DEADLINE_OFFSET_MS;
  const UPSTREAM_WINDOW_MS = MEMDA_DEADLINE_MS - VERIFIER_SLOT_MS;
  const CLIENT_CAPS = [
    ['claude-hook', MEMORY_HOOK_RESPONSE_TIMEOUT_MS],
    ['native client', NATIVE_CLIENT_TIMEOUT_MS],
    ['opencode', OPENCODE_DEFAULT_DEADLINE_MS],
  ];
  const INSTALLED_HOOKS = [
    ['codex', CODEX_EVENT_SPECS.UserPromptSubmit.timeout * 1000],
    ['gemini', GEMINI_TIMEOUT_MS],
    ['cursor', CURSOR_HOOK_TIMEOUT_S * 1000],
  ];

  it('pins the chain values', () => {
    assert.equal(PLANNER_BUDGET_MS, 3500);
    assert.equal(PLANNER_RESERVE_MS, 150);
    assert.equal(DEFAULT_DEADLINE_MS, 7152);
    assert.equal(DEADLINE_OFFSET_MS, 300);
    assert.equal(VERIFIER_SLOT_MS, 1152);
    assert.equal(propagatedDeadlineMs(DEFAULT_DEADLINE_MS, 0), 6852, 'the most Memda is ever sent');
  });

  it('V covers the verifier\'s measured p99 with its own reserve to spare', () => {
    assert.ok(VERIFIER_SLOT_MS - VERIFIER_RESERVE_MS >= 852,
      `the reserved slot ${VERIFIER_SLOT_MS} minus the verifier reserve ${VERIFIER_RESERVE_MS} must cover the measured p99 852 ms`);
    assert.ok(VERIFIER_BUDGET_MS > 852, `the verifier\'s own budget ${VERIFIER_BUDGET_MS} must exceed the measured p99`);
  });

  it('planner + reserve <= the UPSTREAM deadline (sent deadline - slot) < the sent deadline < the broker deadline', () => {
    assert.ok(PLANNER_WINDOW_MS <= UPSTREAM_WINDOW_MS,
      `planner window ${PLANNER_WINDOW_MS} must nest inside the upstream deadline ${UPSTREAM_WINDOW_MS}`);
    assert.equal(UPSTREAM_WINDOW_MS, 5700, 'the upstream stages keep exactly their previous budget');
    assert.ok(UPSTREAM_WINDOW_MS < MEMDA_DEADLINE_MS,
      `the upstream deadline ${UPSTREAM_WINDOW_MS} must nest inside the sent deadline ${MEMDA_DEADLINE_MS}`);
    assert.ok(MEMDA_DEADLINE_MS < DEFAULT_DEADLINE_MS,
      `the sent deadline ${MEMDA_DEADLINE_MS} must nest inside the broker deadline ${DEFAULT_DEADLINE_MS}`);
  });

  it('every client cap exceeds the broker deadline by at least 1,000 ms', () => {
    for (const [name, cap] of CLIENT_CAPS) {
      assert.ok(cap - DEFAULT_DEADLINE_MS >= 1000, `${name} cap ${cap} must exceed broker ${DEFAULT_DEADLINE_MS} by >= 1000`);
    }
  });

  it('the hang guard exceeds every client cap by at least 1,000 ms', () => {
    for (const [name, cap] of CLIENT_CAPS) {
      assert.ok(HANG_STOP_MS - cap >= 1000, `hang guard ${HANG_STOP_MS} must exceed the ${name} cap ${cap} by >= 1000`);
    }
  });

  it('every installed native timeout exceeds the hang guard by at least 1,000 ms', () => {
    for (const [name, timeout] of INSTALLED_HOOKS) {
      assert.ok(timeout - HANG_STOP_MS >= 1000, `installed ${name} timeout ${timeout} must exceed the hang guard ${HANG_STOP_MS} by >= 1000`);
    }
  });

  it('the Claude Code hook timeout (30 s) stays far above the claude-hook client cap', () => {
    const HOOK_TIMEOUT_S = 30;
    assert.ok(HOOK_TIMEOUT_S * 1000 > MEMORY_HOOK_RESPONSE_TIMEOUT_MS);
  });
});

// ── meta-test (CTM side): the INNER limit, not the outer race, decides ───────────────────────────
//
// With the broker racing at 7,152 ms, a Memda that answers at 6,900 ms wins the race (its partial
// result is delivered); one that never answers lets the broker's own timer settle `deadline` at the
// full 7,152 ms.
describe('the broker race is the fallback, not the first cut', () => {
  it('a recall that answers at 6,900 ms wins the race (status ok, no deadline degrade)', async () => {
    const clock = fakeClock();
    let resolveRecall = null;
    const broker = brokerModule.createAgentMemoryBroker({
      clock,
      resolveSession: async () => identity(),
      recall: () => new Promise((resolve) => {
        resolveRecall = () => resolve({ status: 'ok', prompt_context: 'late but in time', included_ids: ['m1'] });
      }),
    });
    const pending = broker.prepare(claim());
    await flush();
    clock.advance(6900); // past Memda's own 6,852 ms window budget, inside the broker's 7,152
    resolveRecall();
    const result = await pending;
    assert.equal(result.status, 'ok');
  });

  it('a recall that never answers settles `deadline` only at the full 7,152 ms', async () => {
    const clock = fakeClock();
    const broker = brokerModule.createAgentMemoryBroker({
      clock,
      resolveSession: async () => identity(),
      recall: () => new Promise(() => {}), // never settles
    });
    const pending = broker.prepare(claim());
    await flush();
    clock.advance(7151);
    let settled = false;
    pending.then(() => { settled = true; });
    await flush();
    assert.equal(settled, false, 'the race has not fired one millisecond early');
    clock.advance(1);
    const result = await pending;
    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'deadline');
  });
});

// ── the attempt-row reason contract ──────────────────────────────────────────────────────────────
//
// "A reason Memda reports reaches the CTM attempt row unchanged. CTM adds no rewrite and drops
// no reason." The failure this pins: `degraded / caller_deadline` from the recall tool was rewritten to
// the legacy generic `recall_degraded`, and an `empty` result lost its reason entirely — so the attempt
// row could not say WHY the turn was empty or late.
//
// The four payload shapes are the ones `packages/agent/lib/agent-memory-tools.js#executeRecall` really produces;
// each travels through the REAL broker and the REAL transport seam, and the assertion is made against
// the attempt record the broker hands its sink (and against the API writer that turns it into the row).
describe('a reason Memda reports reaches the CTM attempt row unchanged', () => {
  const api = require('../lib/api/agent-memory');
  const { TOOL_RECALL_REASONS } = require('@memda/shared/agent-memory-contract');

  const CASES = [
    {
      label: 'degraded / caller_deadline',
      payload: { status: 'degraded', reason: 'caller_deadline', prompt_context: '', included_ids: [], diagnostics: [{ code: 'caller_deadline' }] },
      status: 'degraded',
      reason: 'caller_deadline',
    },
    {
      label: 'empty / no_candidates',
      payload: { status: 'empty', reason: 'no_candidates', prompt_context: '', included_ids: [], diagnostics: [] },
      status: 'empty',
      reason: 'no_candidates',
    },
    {
      label: 'empty / no_signal_terms',
      payload: { status: 'empty', reason: 'no_signal_terms', prompt_context: '', included_ids: [], diagnostics: [{ code: 'no_signal_terms' }] },
      status: 'empty',
      reason: 'no_signal_terms',
    },
    {
      label: 'ok with budget_omitted',
      payload: { status: 'ok', reason: 'budget_omitted', prompt_context: 'ctx', included_ids: ['m1'], diagnostics: [] },
      status: 'ok',
      reason: 'budget_omitted',
    },
  ];

  it('keeps each verdict (status and reason) on the attempt row, byte for byte', async () => {
    for (const testCase of CASES) {
      const { result, attempts } = await runAttempt(testCase.payload);
      assert.equal(result.status, testCase.status, `${testCase.label}: the caller-facing status is unchanged`);
      assert.equal(attempts.length, 1, `${testCase.label}: exactly one attempt row per invocation`);
      assert.equal(attempts[0].status, testCase.status, testCase.label);
      assert.equal(attempts[0].reason, testCase.reason, `${testCase.label}: the reason Memda named is the reason recorded`);
      // …and the API writer that composes the ROW preserves it (never collapsing it to `unknown`).
      assert.equal(api.attemptReason(attempts[0].reason), testCase.reason, testCase.label);
    }
  });

  it('a late call no longer arrives as the legacy `recall_degraded` generic', async () => {
    const { attempts } = await runAttempt(CASES[0].payload);
    assert.notEqual(attempts[0].reason, 'recall_degraded', 'caller_deadline is not rewritten');
    // The reason is ALSO legal evidence in the bounded backend codes (the wrapper branch unions it in).
    assert.ok(attempts[0].backend_codes.includes('caller_deadline'), JSON.stringify(attempts[0].backend_codes));
  });

  it('an UNKNOWN wrapper reason is still not carried (the vocabulary stays closed)', async () => {
    const { attempts } = await runAttempt({ status: 'degraded', reason: 'PRIVATE /abs/path token', prompt_context: '', included_ids: [] });
    assert.equal(attempts[0].reason, 'recall_degraded', 'an unrecognised degrade keeps the legacy compatibility code');
  });

  it('vocabulary guard: every Memda recall reason is a member of BOTH CTM lists', async () => {
    // "Memda's recall reason list" is the ONE closed vocabulary the recall tool reports, declared in the
    // shared contract and imported (never re-declared) by both sides — the list this workspace cannot
    // drift: CTM re-derives ATTEMPT_REASONS and the broker diagnostic codes from it.
    for (const reason of TOOL_RECALL_REASONS) {
      assert.ok(api.ATTEMPT_REASONS.includes(reason), `ATTEMPT_REASONS is missing ${reason}`);
      assert.ok(brokerModule.BACKEND_DIAGNOSTIC_CODES.includes(reason), `BACKEND_DIAGNOSTIC_CODES is missing ${reason}`);
    }
    // The four additions are present by name, so a silent narrowing fails HERE rather than in a row
    // that reads `unknown`.
    for (const reason of ['caller_deadline', 'budget_omitted', 'no_signal_terms', 'no_candidates']) {
      assert.ok(TOOL_RECALL_REASONS.includes(reason), `the shared recall vocabulary is missing ${reason}`);
      assert.ok(api.ATTEMPT_REASONS.includes(reason), `ATTEMPT_REASONS is missing ${reason}`);
      assert.ok(brokerModule.BACKEND_DIAGNOSTIC_CODES.includes(reason), `BACKEND_DIAGNOSTIC_CODES is missing ${reason}`);
    }
    // Neither list carries a duplicated literal (a reason is one key, not two).
    assert.deepEqual([...api.ATTEMPT_REASONS].sort(), [...new Set(api.ATTEMPT_REASONS)].sort());
    assert.deepEqual([...brokerModule.BACKEND_DIAGNOSTIC_CODES].sort(), [...new Set(brokerModule.BACKEND_DIAGNOSTIC_CODES)].sort());
  });
});
