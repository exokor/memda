'use strict';

// The caller's DEADLINE propagates into the nested budgets of ONE recall.
//
// Why it matters: CTM's hook broker gives a recall 1,500 ms and then injects nothing (`degraded`,
// reason `deadline`) — while this side recorded most of the same calls as `ok`, because the inner path (first scope ≤1,000 + fan-out
// ≤1,500 + local + second scope ≤1,000) added up past the window CTM was racing. `deadline_ms` now
// bounds those legs, and a call that still finishes late says `degraded/caller_deadline` instead of
// `ok`.
//
// Everything here runs through the REAL surface — lib/agent-memory-tools' executeRecall, the real
// read-through client (lib/population-readthrough.js) with an injected CTM transport and an injected
// clock — over no store, no server, no port and no live data dir.
//
// NO WALL-CLOCK BUDGET IS ASSERTED (tools/test-timing-lint.js forbids one in a test file). The
// "resolves inside the deadline" property is asserted the way production asserts it: executeRecall
// itself marks a late call `degraded/caller_deadline`, so a `status: 'ok'` here IS the proof that the
// call finished inside the caller's 1,500 ms — and the exact nested-budget arithmetic is pinned
// deterministically with the injected clock.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const agentMemoryTools = require('../lib/agent-memory-tools');
const readthrough = require('../memory/population-readthrough');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const SESSION = 'ctm-session-deadline';
const PROVIDER = `${SESSION}-provider`;
const REPO = '/repo/deadline';
const PRIMARY = 'ctm-hub-fixture-3456';
const MEMBER = 'ctm-box-fixture-3456';
const DIGEST = 'digest-a';
const TOKEN = 'ctm-deadline-token';
const CTM_READ_PATH = '/api/population/read';
// The whole-call budget lib/agent-memory-tools.js mirrors from lib/population-readthrough.js.
const RECALL_BUDGET_MS = readthrough.RECALL_BUDGET_MS;

function scopeRow(over = {}) {
  return {
    ok: true, session_id: SESSION, provider_session_id: PROVIDER, repository_id: REPO,
    process_generation: 1, client: 'claude', ...over,
  };
}

function note(id) {
  return { id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: REPO }, sources: [] };
}

/** The local store's own recall envelope. */
function localRecall(ids = ['local-note-1']) {
  return { status: 'ok', notes: ids.map(note), diagnostics: [], observation: null };
}

/** The dependency bundle mcp-server hands executeRecall, with only what this file exercises. */
function makeDeps({ local = null, readthroughClient = null, now = null, scopeDelay = null } = {}) {
  const counts = { local: 0, scopes: 0, routes: 0, scopeTimeouts: [] };
  const deps = {
    ctmContextClient: {
      agentMemoryScope: async (session, options = {}) => {
        counts.scopes += 1;
        // The caller's REMAINING time is what the scope step is handed.
        counts.scopeTimeouts.push(options.timeoutMs);
        if (typeof scopeDelay === 'function') scopeDelay();
        return scopeRow();
      },
    },
    recall: {
      recallAgentMemory: async (args) => {
        counts.local += 1;
        return typeof local === 'function' ? local(args) : localRecall();
      },
    },
    brainWrite: () => ({ ok: true, changed: true }),
    // A minimal renderer: the property under test is the deadline, not the briefing.
    briefing: {
      format: ({ notes }) => {
        const ids = notes.map((entry) => entry.id);
        return { text: ids.join(','), included_ids: ids, omitted_count: 0 };
      },
    },
    readthrough: readthroughClient,
    // The learned-router seam, counted so "no route call" is a measurement and not a
    // claim. A caller that wants it can count through `counts.routes`.
    routeTask: () => {
      counts.routes += 1;
      return null;
    },
  };
  if (typeof now === 'function') deps.now = now;
  return { deps, counts };
}

const recall = (deps, args = {}) => agentMemoryTools.executeRecall(
  deps, { parent_agent_session_id: SESSION, query: 'which indentation style do I prefer', ...args }, {},
);

function statusBody(runtime = {}) {
  return {
    ok: true,
    runtime: { configured: true, self: MEMBER, roots: [PRIMARY], assignmentDigest: DIGEST, revision: 3, ...runtime },
  };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

/**
 * A stand-in CTM: it answers the local status read (this box is a READ-THROUGH member) and then either
 * stalls the member read forever — the fan-out leg can only be ended by the budget — or refuses it.
 */
function createStandInCtm({ stallRead = false, refuse = null } = {}) {
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const signal = init.signal;
    if (signal && signal.aborted) { const err = new Error('aborted'); err.name = 'AbortError'; throw err; }
    state.calls.push({ method: init.method, path: parsed.pathname, body: init.body ? JSON.parse(init.body) : null });
    if (parsed.pathname === '/api/population/status') return jsonTransport(200, statusBody());
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (refuse) return jsonTransport(503, { ok: false, code: refuse });
    if (stallRead) {
      return new Promise((_resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); }, { once: true });
      });
    }
    return jsonTransport(200, { ok: true, operation: 'agent_memory.recall', result: { status: 'ok', notes: [] } });
  }
  return { state, fetch: fetchStub, reads: () => state.calls.filter((call) => call.method === 'POST') };
}

/** The real client, over the stand-in CTM. `env` is injected so no flag read touches process.env. */
function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({
    fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, env: {}, ...extra,
  });
}

afterEach(() => {
  readthrough._resetForTests();
});

describe('the caller deadline bounds the nested recall legs', () => {
  it('a fan-out member that never answers finishes with the LOCAL answer inside the deadline', async () => {
    const ctm = createStandInCtm({ stallRead: true });
    installClient(ctm);
    const { deps, counts } = makeDeps({ readthroughClient: readthrough });

    const result = await recall(deps, { deadline_ms: 1500 });

    // The production verdict IS the timing proof: executeRecall marks a call that outlives its
    // deadline `degraded/caller_deadline`, so `ok` means it resolved inside 1,500 ms even though the
    // member leg never answered.
    assert.equal(result.status, 'ok', JSON.stringify({ status: result.status, reason: result.reason }));
    assert.notEqual(result.reason, 'caller_deadline');
    assert.deepEqual(result.included_ids, ['local-note-1'], 'the box\'s own answer is the answer');
    assert.equal(counts.local, 1);
    assert.equal(counts.scopes, 2, 'the scope is still re-checked after the read');
    assert.equal(result.partial, true, 'the cut fan-out leg is reported, not hidden');
    assert.equal(result.readThrough.mode, 'fanout');
  });

  it('(arithmetic): the fan-out leg gets what is left after BOTH scope calls and the local reserve', async () => {
    let t = 0;
    const calls = [];
    const spy = {
      remoteAgentMemoryRecall: async (args, local, options) => { calls.push(options); return null; },
    };
    const { deps } = makeDeps({ readthroughClient: spy, now: () => t, scopeDelay: () => { t += 12; } });

    const result = await recall(deps, { deadline_ms: 1500 });

    assert.equal(result.status, 'ok');
    assert.equal(calls.length, 1);
    // 1,500 (the caller's deadline) − 12 (the work already done) − 12 (the second scope, MEASURED from
    // the first — there is no fixed SCOPE_RESERVE_MS) − 500 (LOCAL_RESERVE_MS) = 976, and never more
    // than the whole-call 1,500.
    assert.deepEqual(calls[0], { budgetMs: 976, surface: 'explicit' });
  });

  it('deadline_ms=400 leaves no room for a fan-out, so the read-through is never invoked', async () => {
    const calls = [];
    const spy = {
      remoteAgentMemoryRecall: function spyCall(...args) { calls.push(args); return null; },
    };
    const { deps, counts } = makeDeps({ readthroughClient: spy });

    const result = await recall(deps, { deadline_ms: 400 });

    assert.equal(calls.length, 0, 'the read-through was skipped entirely (below MIN_FANOUT_MS = 200)');
    assert.equal(counts.local, 1, 'the local recall answered directly');
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.included_ids, ['local-note-1']);
  });

  it('a local recall that outlives the deadline is reported degraded/caller_deadline', async () => {
    let t = 5_000;
    const { deps } = makeDeps({
      now: () => t,
      local: () => { t += 2000; return localRecall(); },
    });

    const result = await recall(deps, { deadline_ms: 1500 });

    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'caller_deadline');
    // The whole result is kept — only the verdict changes.
    assert.deepEqual(result.included_ids, ['local-note-1']);
    assert.ok(result.prompt_context.length > 0, 'the local answer still travelled');
    assert.equal(result.notes.length, 1);
  });

  it('without deadline_ms there is no budget leg — the unbudgeted options, no verdict change', async () => {
    let t = 0;
    const calls = [];
    const spy = {
      remoteAgentMemoryRecall: function spyCall(...args) { calls.push({ options: args[2], argc: args.length }); return null; },
    };
    const { deps } = makeDeps({
      readthroughClient: spy,
      now: () => t,
      // A local recall far past any deadline: without a caller deadline there is none to miss.
      local: () => { t += 5000; return localRecall(); },
    });

    const result = await recall(deps);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].argc, 3, 'an explicit caller\'s read-through call is the 3-argument one — no caller deadline, but the surface still rides');
    assert.deepEqual(calls[0].options, { surface: 'explicit' });
    assert.equal(result.status, 'ok', 'no caller deadline means no caller_deadline verdict');
    assert.equal(result.reason, undefined);
  });

  it('validation: only a positive safe integer ≤ 60,000 is acted on; anything else is ignored, never refused', async () => {
    for (const value of [0, -1, 1.5, '1500', Number.NaN, Number.POSITIVE_INFINITY, 60001, null, {}, []]) {
      const calls = [];
      const spy = { remoteAgentMemoryRecall: function spyCall(...args) { calls.push(args.length); return null; } };
      const { deps } = makeDeps({ readthroughClient: spy });
      const result = await recall(deps, { deadline_ms: value });
      assert.equal(result.status, 'ok', `a bad hint never refuses a working recall (${JSON.stringify(value)})`);
      assert.deepEqual(calls, [3], `an ignored hint leaves the read-through call as it was (${JSON.stringify(value)})`);
    }
    // The boundary value itself IS acted on.
    const calls = [];
    const spy = { remoteAgentMemoryRecall: async (args, local, options) => { calls.push(options); return null; } };
    const { deps } = makeDeps({ readthroughClient: spy });
    await recall(deps, { deadline_ms: 60000 });
    assert.deepEqual(calls, [{ budgetMs: RECALL_BUDGET_MS, surface: 'explicit' }], '60,000 is accepted, capped by the whole-call budget');
  });

  it('(meta): 200 recalls with random latencies never resolve past the deadline they were given', async () => {
    // A deterministic pseudo-random stream (a seeded LCG) so a failure is reproducible.
    let seed = 20261115;
    const next = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    let late = 0;
    for (let i = 0; i < 200; i += 1) {
      // (a) the legs executeRecall CAN bound: a member leg of 0..5,000 ms and a local read inside
      // LOCAL_RESERVE_MS. Every one of these must land inside the deadline.

      const deadline = 300 + next(1201); // 300..1500
      const memberLatency = next(5001); // 0..5000
      const localLatency = next(201); // 0..200 — the local read LOCAL_RESERVE_MS exists for
      let t = 0;
      const spy = {
        // Faithful to lib/population-readthrough.js: the real client ends the member leg at EXACTLY the
        // budget it was handed (readMembersWithBudget races its own deadline), never later.
        remoteAgentMemoryRecall: async (args, local, options) => {
          const budget = options && Number.isFinite(options.budgetMs) ? options.budgetMs : RECALL_BUDGET_MS;
          t += Math.min(memberLatency, budget);
          return { result: await local(), partial: true, readThrough: { mode: 'fanout' }, coverage: { complete: false, gaps: [] } };
        },
      };
      const { deps } = makeDeps({
        readthroughClient: spy,
        now: () => t,
        scopeDelay: () => { t += 10; },
        local: () => { t += localLatency; return localRecall(); },
      });

      const result = await recall(deps, { deadline_ms: deadline });
      const elapsed = t;
      assert.ok(elapsed <= deadline + 50, `#${i}: resolved at ${elapsed}ms for a ${deadline}ms deadline`);
      if (elapsed > deadline) {
        late += 1;
        assert.equal(result.status, 'degraded', `#${i}: a late call is never ok`);
        assert.equal(result.reason, 'caller_deadline', `#${i}: a late call names its caller deadline`);
      }
    }
    assert.equal(late, 0, 'with a member leg inside its budget and a local read inside LOCAL_RESERVE_MS, none is late');

    // (b) the local store is NOT budgeted by this layer (that is exactly why LOCAL_RESERVE_MS exists):
    // a local read that overruns cannot be cut, so the marker is the only honest answer — and it must
    // be reachable, or the clause above would be vacuous.
    let marked = 0;
    for (let i = 0; i < 100; i += 1) {
      const deadline = 300 + next(1201);
      let t = 0;
      const { deps } = makeDeps({
        readthroughClient: null,
        now: () => t,
        scopeDelay: () => { t += 10; },
        local: () => { t += next(3001); return localRecall(); },
      });
      const result = await recall(deps, { deadline_ms: deadline });
      if (t > deadline) {
        marked += 1;
        assert.equal(result.status, 'degraded', `#b${i}: a late call is never ok`);
        assert.equal(result.reason, 'caller_deadline', `#b${i}: a late call names its caller deadline`);
      }
    }
    assert.ok(marked > 0, 'the caller_deadline branch is exercised, not assumed');
  });

  it('the caller budget tightens BOTH nested legs of the real client, under a much larger canvas', async () => {
    // The client's own canvas is huge: only the caller's nested budget can end the leg in time.
    const ctm = createStandInCtm({ stallRead: true });
    installClient(ctm, { recallBudgetMs: 600000 });
    const local = () => localRecall(['local-note-1']);

    const result = await readthrough.remoteAgentMemoryRecall(
      { query: 'tabs', limit: 5, sessionId: SESSION }, local, { budgetMs: 120 },
    );

    assert.equal(result.partial, true);
    assert.deepEqual(result.result.notes.map((entry) => entry.id), ['local-note-1'], 'the local answer is the answer');
    assert.equal(ctm.reads().length, 1, 'the member leg reached CTM and was cut by the nested budget');
  });

  it('the same nested budget bounds the HOME leg when the fan-out is off', async () => {
    const ctm = createStandInCtm({ stallRead: true });
    readthrough.configureForTests({
      fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN,
      env: { MEMDA_POOL_MEMORY_FANOUT: '0' }, recallBudgetMs: 600000,
    });
    const local = () => localRecall(['local-note-1']);

    const result = await readthrough.remoteAgentMemoryRecall(
      { query: 'tabs', limit: 5, sessionId: SESSION }, local, { budgetMs: 120 },
    );

    assert.equal(result.partial, true);
    assert.deepEqual(result.result.notes.map((entry) => entry.id), ['local-note-1']);
    assert.match(result.readThrough.home_refusal || result.readThrough.code || '', /population_read_(timeout|unavailable)/);
  });
});

// ── Phase timing
// ────────────────────────────────────────────────────────────────────────────────────
//
// "Deadline order": the caller's deadline is read BEFORE the first step, each step gets the time
// that is left, and a recall with nothing left stops at once with `degraded / caller_deadline` — before
// the route decision, the local read and the second scope call. The same phases feed the slow-recall
// line (a `scope_unavailable` recall could spend far longer than the scope timeout, and nothing
// said which phase spent the time).
//
// Everything runs over the SAME real surface as above (the real executeRecall, an injected clock, an
// injected CTM scope stub); no wall-clock sleep is asserted (tools/test-timing-lint.js).
describe('the deadline is read first, and a slow recall names its phases', () => {
  it('a scope step that outlives the deadline stops the recall before route, local read and re-scope', async () => {
    let t = 0;
    const { deps, counts } = makeDeps({ now: () => t, scopeDelay: () => { t += 400; } });

    const result = await recall(deps, { deadline_ms: 300 });

    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'caller_deadline');
    assert.deepEqual(result.notes, [], 'nothing was read');
    assert.deepEqual(result.included_ids, []);
    // The first scope call IS made, and it is handed only the time that is left (300 ms of 300).
    assert.equal(counts.scopes, 1, 'no second scope call');
    assert.deepEqual(counts.scopeTimeouts, [300], 'the scope step gets the remaining time, never the 1,000 ms default');
    assert.equal(counts.local, 0, 'no local read');
    assert.equal(counts.routes, 0, 'no route call');
  });

  it('(boundary): a deadline that is exactly spent after the scope step still returns caller_deadline', async () => {
    let t = 0;
    const { deps, counts } = makeDeps({ now: () => t, scopeDelay: () => { t += 300; } });

    const result = await recall(deps, { deadline_ms: 300 });

    assert.equal(result.reason, 'caller_deadline');
    assert.equal(counts.local, 0);
    assert.equal(counts.scopes, 1);
  });

  it('a scope step inside the remaining time keeps the whole recall (no early stop)', async () => {
    let t = 0;
    const { deps, counts } = makeDeps({ now: () => t, scopeDelay: () => { t += 100; } });

    const result = await recall(deps, { deadline_ms: 5000 });

    assert.equal(result.status, 'ok');
    assert.equal(counts.scopes, 2, 'both scope calls ran');
    assert.equal(counts.local, 1);
    assert.equal(counts.routes, 1, 'the route seam was consulted on the normal path');
    // 5,000 ms are left when the first step starts, so the bound is the 1,000 ms scope timeout itself —
    // the caller's window can only ever TIGHTEN this step, never widen it.
    assert.deepEqual(counts.scopeTimeouts, [1000, 1000], 'the scope step never outlives the smaller of the two bounds');
  });

  it('a recall slower than 3,000 ms prints ONE line a minute, with its phase timers', async () => {
    const lines = [];
    const realLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      agentMemoryTools._resetSlowRecallLogForTests();
      let t = 0;
      // Each call spends 3,500 ms inside its own local read (the unbudgeted leg LOCAL_RESERVE_MS exists
      // for), so the recall is slow without a caller deadline — the verdict stays `ok` and only the LINE
      // is asserted.
      const slow = () => {
        const { deps } = makeDeps({ now: () => t, local: () => { t += 3500; return localRecall(); } });
        return recall(deps);
      };
      assert.equal((await slow()).status, 'ok');
      assert.equal(lines.length, 1, 'the first slow recall prints one line');
      // A second slow recall INSIDE the same minute is suppressed.
      assert.equal((await slow()).status, 'ok');
      assert.equal(lines.length, 1, 'the once-a-minute window suppresses the second line');
      // …and past the minute the next slow recall prints again.
      t += 60_000;
      assert.equal((await slow()).status, 'ok');
      assert.equal(lines.length, 2, 'a recall past the window prints again');
      // The line names every phase, the status and the reason — and nothing private.
      for (const line of lines) {
        assert.match(line, /slow recall/);
        for (const field of ['scope_ms=', 'remote_ms=', 'local_ms=', 'rescope_ms=', 'total_ms=', 'status=ok', 'reason=none']) {
          assert.ok(line.includes(field), `${field} missing from: ${line}`);
        }
        assert.ok(/total_ms=\d+/.test(line), line);
      }
      assert.ok(lines[0].includes('total_ms=3500'), lines[0]);
    } finally {
      console.log = realLog;
    }
  });

  it('a fast recall prints nothing at all', async () => {
    const lines = [];
    const realLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      agentMemoryTools._resetSlowRecallLogForTests();
      let t = 0;
      const { deps } = makeDeps({ now: () => t, local: () => { t += 50; return localRecall(); } });
      const result = await recall(deps);
      assert.equal(result.status, 'ok');
      assert.deepEqual(lines, [], 'a recall inside the threshold is silent');
    } finally {
      console.log = realLog;
    }
  });
});

// ── (the recall-not-ok line,
// and its assertions) ─────────────────────────────────────────────────────────────────────────────
//
// Two changes in `lib/agent-memory-tools.js`: (1) ONE content-free `[agent-memory] recall not ok` line
// per `degraded`/`refused` recall, printed through the executor's own `exit()` and rate-limited to one
// per 10 s; (2) the SECOND `_resolveScope` call is bounded by what is left of the caller's deadline,
// exactly like the first. Everything runs over the SAME real surface as the cases above (the real
// executeRecall, an injected clock, an injected CTM scope stub) — no store, no server, no port.
const SENTINEL_QUERY = 'ZZSENTINELQUERY7f31';
const SENTINEL_NOTE = 'ZZSENTINELNOTE7f31';

/** Capture `console.log` so a test can assert on the line and the suite stays quiet. */
function captureLog() {
  const lines = [];
  const real = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  return { lines, restore: () => { console.log = real; } };
}

/** Both rate-limit windows are module state: reset them rather than depend on case order. */
function resetRecallLogs() {
  agentMemoryTools._resetSlowRecallLogForTests();
  agentMemoryTools._resetRecallNotOkLogForTests();
}

const RECALL_FIELDS = ['status=', 'reason=', 'surface=', 'plan=', 'leg=', 'recalled=', 'observation=',
  'codes=', 'deadline_ms=', 'scope_ms=', 'remote_ms=', 'local_ms=', 'rescope_ms=', 'total_ms='];

/** One AUTOMATIC-surface recall (CTM's hook stamps `automatic` on `context.memoryTelemetry`). */
const recallAutomatic = (deps, args = {}) => agentMemoryTools.executeRecall(
  deps, { parent_agent_session_id: SESSION, query: 'which indentation style do I prefer', ...args },
  { memoryTelemetry: { surface: 'automatic' } },
);

describe('one content-free line per non-ok recall', () => {
  it('degraded and refused print one line each; ok and empty print none', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 0;
      // refused: no caller identity at all, so the executor exits before the first scope call.
      const { deps: refusedDeps } = makeDeps({ now: () => t });
      assert.equal((await agentMemoryTools.executeRecall(refusedDeps, { query: 'x' }, {})).status, 'refused');
      t += 11_000; // past the 10 s window, so the next non-ok recall is not suppressed
      // degraded: the scope service throws.
      const { deps: degradedDeps } = makeDeps({ now: () => t });
      degradedDeps.ctmContextClient.agentMemoryScope = async () => { throw new Error('scope down'); };
      assert.equal((await recall(degradedDeps)).status, 'degraded');
      t += 11_000;
      // ok and empty: silent.
      const { deps: okDeps } = makeDeps({ now: () => t });
      assert.equal((await recall(okDeps)).status, 'ok');
      const { deps: emptyDeps } = makeDeps({ now: () => t, local: () => ({ status: 'empty', notes: [], diagnostics: [] }) });
      assert.equal((await recall(emptyDeps)).status, 'empty');

      assert.equal(cap.lines.length, 2, JSON.stringify(cap.lines));
      for (const line of cap.lines) {
        assert.match(line, /^\[agent-memory\] recall not ok /);
        for (const field of RECALL_FIELDS) assert.ok(line.includes(field), `${field} missing from: ${line}`);
      }
      assert.ok(cap.lines[0].includes('status=refused reason=caller_unresolved'), cap.lines[0]);
      assert.ok(cap.lines[0].includes('surface=unknown'), cap.lines[0]);
      assert.ok(cap.lines[0].includes('leg=none recalled=none observation=0 codes=none'), cap.lines[0]);
      assert.ok(cap.lines[0].includes('deadline_ms=none'), cap.lines[0]);
      assert.ok(cap.lines[1].includes('status=degraded reason=scope_unavailable'), cap.lines[1]);
    } finally { cap.restore(); }
  });

  it('the line never carries the query or a note\'s text, and an unknown code prints as other', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 0;
      const { deps } = makeDeps({
        now: () => t,
        local: () => ({
          status: 'degraded',
          notes: [{ ...note(SENTINEL_NOTE), assertion: SENTINEL_NOTE, summary: SENTINEL_NOTE }],
          // A code that is NOT a member of the closed vocabulary must collapse to `other`, never leak.
          diagnostics: [{ code: SENTINEL_QUERY }],
          observation: { window: 3, selected: 0 },
        }),
      });
      // A renderer that delivers NOTHING, so a store-degraded result stays `degraded`.
      deps.briefing = { format: () => ({ text: '', included_ids: [], omitted_count: 1 }) };
      const result = await recallAutomatic(deps, { query: `tell me about ${SENTINEL_QUERY}` });

      assert.equal(result.status, 'degraded');
      assert.equal(cap.lines.length, 1, JSON.stringify(cap.lines));
      const line = cap.lines[0];
      assert.ok(!line.includes(SENTINEL_QUERY), line);
      assert.ok(!line.includes(SENTINEL_NOTE), line);
      assert.ok(line.includes('codes=other'), line);
      // The RESULT still carries the note; it is the LINE that is content-free.
      assert.equal(result.notes[0].assertion, SENTINEL_NOTE);
    } finally { cap.restore(); }
  });

  it('(i): an automatic store-degraded recall names surface, plan, leg, observation and codes', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 0;
      const { deps } = makeDeps({
        now: () => t,
        local: () => ({
          status: 'degraded',
          notes: [],
          // The first four codes: two vocabulary members kept, one non-member → `other`, one member; the
          // fifth is dropped by the 4-code cap.
          diagnostics: [
            { code: 'source_unavailable' }, { code: 'search_unavailable' },
            { code: 'no_candidates' }, { code: 'not_found' }, { code: 'extra_dropped' },
          ],
          observation: { window: 20, selected: 0 },
        }),
      });
      const result = await recallAutomatic(deps);

      assert.equal(result.status, 'degraded');
      assert.equal(cap.lines.length, 1, JSON.stringify(cap.lines));
      const line = cap.lines[0];
      assert.ok(line.includes('status=degraded'), line);
      assert.ok(line.includes('surface=automatic'), line);
      assert.ok(line.includes('plan=planner_unavailable'), line);
      assert.ok(line.includes('leg=local'), line);
      assert.ok(line.includes('recalled=degraded'), line);
      assert.ok(line.includes('observation=1'), line);
      assert.ok(line.includes('codes=source_unavailable,other,no_candidates,not_found'), line);
      assert.ok(line.includes('deadline_ms=none'), line);
    } finally { cap.restore(); }
  });

  it('(ii): a read-through degradation names leg=readthrough, plan=none, observation=0, codes=none', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 0;
      const spy = {
        remoteAgentMemoryRecall: async () => ({
          result: { status: 'degraded', notes: [], diagnostics: [] },
          readThrough: { mode: 'fanout' },
        }),
      };
      const { deps } = makeDeps({ readthroughClient: spy, now: () => t });
      const result = await recall(deps, { deadline_ms: 5000 });

      assert.equal(result.status, 'degraded');
      assert.equal(cap.lines.length, 1, JSON.stringify(cap.lines));
      const line = cap.lines[0];
      assert.ok(line.includes('surface=unknown') || line.includes('surface=explicit'), line);
      assert.ok(line.includes('plan=none'), line);
      assert.ok(line.includes('leg=readthrough'), line);
      assert.ok(line.includes('recalled=degraded'), line);
      assert.ok(line.includes('observation=0'), line);
      assert.ok(line.includes('codes=none'), line);
    } finally { cap.restore(); }
  });

  it('(iii): a late caller_deadline names the local leg and no plan', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 0;
      const { deps } = makeDeps({ now: () => t, local: () => { t += 2000; return localRecall(); } });
      const result = await recall(deps, { deadline_ms: 1500 });

      assert.equal(result.status, 'degraded');
      assert.equal(result.reason, 'caller_deadline');
      assert.equal(cap.lines.length, 1, JSON.stringify(cap.lines));
      const line = cap.lines[0];
      assert.ok(line.includes('status=degraded reason=caller_deadline'), line);
      assert.ok(line.includes('plan=none'), line);
      assert.ok(line.includes('leg=local'), line);
      assert.ok(line.includes('observation=0'), line);
      assert.ok(line.includes('codes=none'), line);
      assert.ok(line.includes('deadline_ms=1500'), line);
      assert.ok(line.includes('total_ms=2000'), line);
    } finally { cap.restore(); }
  });

  it('the line is rate-limited to one per 10 s (fake clock)', async () => {
    const cap = captureLog();
    try {
      resetRecallLogs();
      let t = 1000;
      const fire = () => agentMemoryTools.executeRecall(makeDeps({ now: () => t }).deps, {}, {});
      assert.equal((await fire()).status, 'refused');
      assert.equal(cap.lines.length, 1, 'the first non-ok recall prints one line');
      t += 1000;
      assert.equal((await fire()).status, 'refused');
      assert.equal(cap.lines.length, 1, 'a second non-ok recall 1 s later is suppressed');
      t += 11_000;
      assert.equal((await fire()).status, 'refused');
      assert.equal(cap.lines.length, 2, 'past the 10 s window it prints again');
    } finally { cap.restore(); }
  });

  it('the SECOND scope call is bounded by what is left, exactly like the first', async () => {
    let t = 0;
    let scopeCalls = 0;
    const { deps, counts } = makeDeps({
      now: () => t,
      scopeDelay: () => { scopeCalls += 1; if (scopeCalls === 1) t += 100; },
      local: () => { t += 150; return localRecall(); },
    });

    const result = await recall(deps, { deadline_ms: 300 });

    assert.equal(result.status, 'ok');
    assert.equal(counts.scopeTimeouts.length, 2, 'both scope calls ran');
    assert.equal(counts.scopeTimeouts[0], 300, 'the first call gets the whole remaining window');
    assert.ok(counts.scopeTimeouts[1] <= 50, `the second call is bounded by what is left (got ${counts.scopeTimeouts[1]})`);

    // An explicit caller carries no deadline and keeps the 1,000 ms default on BOTH calls.
    const { deps: explicitDeps, counts: explicitCounts } = makeDeps();
    assert.equal((await recall(explicitDeps)).status, 'ok');
    assert.deepEqual(explicitCounts.scopeTimeouts, [1000, 1000]);
  });
});

// ── (the verifier's own window) ─────────────────────────────────────
//
// The verifier runs LAST, so its window used to be whatever the planner and the legs left behind —
// under load, less than its own VERIFIER_MIN_MS (300 ms), and the turn then injected nothing
// (`verifier_no_room`). V (VERIFIER_SLOT_MS = 1,152 ms = the verifier's budget + the 300 ms
// offset) is now reserved from the caller's window BEFORE the first upstream stage starts: an automatic
// turn with a verifier seam splits the window into `upstream = window − V` (planner, legs, re-scope) and
// the verifier keeping the rest; a turn that cannot verify keeps today's arithmetic. No wall-clock budget
// is asserted (tools/test-timing-lint.js): the injected clock makes every window below an exact number.
const verifierModule = require('../memory/memory-verifier');
const plannerModule = require('../memory/memory-planner');

/** Record the `remainingMs` the planner and the verifier were each handed (the read-through spy shows the legs'). */
function captureWindows(t, seen) {
  const realPlan = plannerModule.startMemoryPlan;
  const realApply = verifierModule.applyVerifier;
  t.mock.method(plannerModule, 'startMemoryPlan', (input) => { seen.plannerRemainingMs = input.remainingMs; return realPlan(input); });
  t.mock.method(verifierModule, 'applyVerifier', (input) => { seen.verifierRemainingMs = input.remainingMs; return realApply(input); });
}

describe('the verifier has its own reserved slot in the caller window', () => {
  it('an automatic turn with a seam hands the planner and the legs window − V', async (t) => {
    const seen = {};
    captureWindows(t, seen);
    let time = 0;
    const calls = [];
    const spy = { remoteAgentMemoryRecall: async (args, local, options) => { calls.push(options); return null; } };
    const { deps, counts } = makeDeps({
      readthroughClient: spy,
      now: () => time,
      // Each of the TWO scope calls spends 1,000 ms — enough that what binds the fan-out budget is the
      // caller's window and not the read-through's own 1,500 ms cap, so the legs show the reservation too.
      scopeDelay: () => { time += 1000; },
    });
    // The verifier seam mcp-server injects on the automatic surface is what puts the verifier in
    // the chain — without it the turn is a pass-through and reserves nothing (the no-seam case). Note:
    // the answer is POSITIONAL — one label per shown note — and this turn's only candidate is `local-note-1`.
    deps.verifyComplete = async () => ({ content: JSON.stringify({ labels: ['relevant'] }) });

    const result = await recallAutomatic(deps, { deadline_ms: 5000 });

    // 5,000 − 1,000 (the first scope, deliberately still handed the whole remaining window) − 1,152 (V).
    assert.equal(seen.plannerRemainingMs, 5000 - verifierModule.VERIFIER_SLOT_MS - 1000);
    assert.ok(seen.plannerRemainingMs <= 5000 - verifierModule.VERIFIER_SLOT_MS, 'the planner never sees V');
    // The legs get the same trimmed window: 3,848 − 1,000 (already spent) − 1,000 (the second scope, capped
    // at SCOPE_TIMEOUT_MS) − 500 (LOCAL_RESERVE_MS) = 1,348, BELOW the 1,500 ms cap — the deduction reached them.
    assert.deepEqual(calls, [{ budgetMs: 1348, surface: 'automatic' }]);
    assert.deepEqual(counts.scopeTimeouts, [1000, 1000]);
    // The verifier keeps what is LEFT, which is ≥ V by construction: 5,000 − 2,000 = 3,000.
    assert.equal(seen.verifierRemainingMs, 3000);
    assert.ok(seen.verifierRemainingMs >= verifierModule.VERIFIER_SLOT_MS, 'the reserved slot never shrank');
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.included_ids, ['local-note-1'], 'the verifier ran and kept the note');
    assert.equal(counts.scopes, 2);
  });

  it('a turn that cannot verify keeps the whole window upstream (slot 0)', async (t) => {
    const seen = {};
    captureWindows(t, seen);

    // (i) NO SEAM: the same automatic turn and the same deadline as the previous case, with no model wired.
    let time = 0;
    const calls = [];
    const { deps } = makeDeps({
      readthroughClient: { remoteAgentMemoryRecall: async (args, local, options) => { calls.push(options); return null; } },
      now: () => time,
      scopeDelay: () => { time += 1000; },
    });
    assert.equal((await recallAutomatic(deps, { deadline_ms: 5000 })).status, 'ok');
    assert.equal(seen.plannerRemainingMs, 4000, 'no verifier in the chain: the planner keeps the full window, not 2,848');
    assert.deepEqual(calls, [{ budgetMs: 1500, surface: 'automatic' }], 'and the legs keep their whole-call cap');

    // (ii) AN EXPLICIT CALLER: a seam IS wired and still reserves nothing — the slot is only ever taken out
    // of a caller deadline, and an explicit caller carries none.
    const explicitCalls = [];
    const { deps: explicitDeps } = makeDeps({
      readthroughClient: { remoteAgentMemoryRecall: function spyCall(...args) { explicitCalls.push({ options: args[2], argc: args.length }); return null; } },
    });
    explicitDeps.verifyComplete = async () => ({ content: JSON.stringify({ labels: ['relevant'] }) });
    assert.equal((await recall(explicitDeps)).status, 'ok');
    assert.equal(seen.plannerRemainingMs, null, 'no deadline, so no window to partition');
    assert.equal(seen.verifierRemainingMs, null);
    assert.deepEqual(explicitCalls, [{ options: { surface: 'explicit' }, argc: 3 }], 'the unbudgeted 3-argument read-through call, unchanged');
  });
});

// ── The planned vector leg ────────────────────────────────────────
// The vector leg on the PLANNER'S OWN planned recall queries. `_plannedRows` asks the scoped search for
// the hybrid lexical+vector (RRF) leg, gated by `MEMDA_MEMORY_VECTOR_LEG` (DEFAULT OFF pending a replay
// that can measure it — the replay brain carries no vectors) and bounded by a per-call embed budget,
// so a stalled provider can never push a recall past its own window. Unset (the shipped default)
// restores today's planned call exactly: `embedding:false` and NO embed-timeout argument; `1`
// turns the planned vector leg on. The
// embed-timeout MECHANISM itself — the search races the embed and answers from its lexical rows on
// timeout — lives in `brain/knowledge-search.js` and is covered at its own seam
// (`tests-integration/knowledge-search.test.js`); this block pins what the RECALL side hands it.
//
// MOVED here from tests-integration/agent-memory-recall-planner.test.js: that file sits at its 1,500-line
// cap, so the planned-leg cases live in this sibling, which owns the recall budget/timeout subject
// and has headroom. The planner file keeps the assertion update that pins the same contract.
describe('the vector leg on the planned recall queries', () => {
  const IDENTITY = {
    session_id: SESSION, repository_id: REPO, memory_repository_id: null,
    remote_caller: false, native_memory: null,
  };
  const vectorArgs = (over = {}) => ({ query: 'indentation', limit: 5, identity: IDENTITY, ...over });
  let testDir = null;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-vector-leg-'));
    cloneDb(testDir);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  async function withVectorFlag(value, fn) {
    const previous = process.env.MEMDA_MEMORY_VECTOR_LEG;
    if (value === undefined) delete process.env.MEMDA_MEMORY_VECTOR_LEG;
    else process.env.MEMDA_MEMORY_VECTOR_LEG = value;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_VECTOR_LEG;
      else process.env.MEMDA_MEMORY_VECTOR_LEG = previous;
    }
  }

  it('(default unset): the planned call is exactly today\'s contract (embedding:false, no timeout)', async () => {
    await withVectorFlag(undefined, async () => {
      const real = brain.searchKnowledge;
      const calls = [];
      try {
        brain.searchKnowledge = async (call) => { calls.push(call); return []; };
        const result = await agentMemoryRecall.recallAgentMemory(vectorArgs({ queries: ['indentation'] }));
        assert.equal(calls.length, 1, 'one scoped search per planned query');
        assert.equal(calls[0].query, 'indentation');
        assert.equal(calls[0].embedding, false, 'default off: the planned leg never pays for a KNN call');
        assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'embeddingTimeoutMs'), false, 'default off: NO embed-timeout argument at all');
        assert.equal(calls[0].limit, agentMemoryRecall.PLANNED_QUERY_DEPTH, 'the planned depth is unchanged');
        assert.ok(calls[0].memoryScope, 'the planned leg keeps its scoped search');
        assert.equal(result.status, 'empty', 'the empty stub store is an empty answer, never a throw');
      } finally { brain.searchKnowledge = real; }
    });
  });

  it('flag 1: the planned leg requests the vector leg with the computed budget', async () => {
    await withVectorFlag('1', async () => {
      const real = brain.searchKnowledge;
      const calls = [];
      try {
        brain.searchKnowledge = async (call) => { calls.push(call); return []; };
        await agentMemoryRecall.recallAgentMemory(vectorArgs({ queries: ['indentation'] }));
      } finally { brain.searchKnowledge = real; }
      assert.equal(calls.length, 1);
      assert.equal(calls[0].embedding, true, 'the planned leg asks for the hybrid lexical+vector leg');
      assert.equal(calls[0].embeddingTimeoutMs, agentMemoryRecall.VECTOR_LEG_TIMEOUT_MS, 'the exact computed budget');
      assert.ok(Number.isFinite(calls[0].embeddingTimeoutMs) && calls[0].embeddingTimeoutMs > 0);
      assert.equal(agentMemoryRecall.VECTOR_LEG_TIMEOUT_MS, 1000,
        'the nominal budget is min(QUERY_EMBED_TIMEOUT_MS, RECALL_BUDGET_MS - LOCAL_RESERVE_MS)');
    });
  });

  it('flag 1: the UNPLANNED path is unchanged (embedding:false, no timeout, the validation window)', async () => {
    await withVectorFlag('1', async () => {
      const real = brain.searchKnowledge;
      const calls = [];
      try {
        brain.searchKnowledge = async (call) => { calls.push(call); return []; };
        await agentMemoryRecall.recallAgentMemory(vectorArgs());
      } finally { brain.searchKnowledge = real; }
      assert.equal(calls.length, 1, 'the unplanned path is ONE lexical search');
      assert.equal(calls[0].embedding, false, 'the unplanned lexical leg is byte-for-byte today\'s call');
      assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'embeddingTimeoutMs'), false, 'no embed-timeout argument on the unplanned path');
      assert.equal(calls[0].limit, agentMemoryRecall.MAX_VALIDATION_CANDIDATES);
    });
  });

  it('(flag 1): a stalled embed still answers within the injected budget (no real sleep)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await withVectorFlag('1', async () => {
        const real = brain.searchKnowledge;
        let armed = null;
        let release;
        const started = new Promise((resolve) => { release = resolve; });
        try {
          brain.searchKnowledge = (call) => {
            armed = call.embeddingTimeoutMs;
            release();
            // The provider embed NEVER settles here; only the caller's embeddingTimeoutMs ends the race —
            // the same shape knowledge-search.js uses. On timeout the lexical rows answer ([] here: the
            // stub returns nothing), and recall RETURNS rather than hanging on the stall.
            return new Promise((resolve) => { setTimeout(() => resolve([]), Math.max(1, Number(armed) || 1)); });
          };
          const run = agentMemoryRecall.recallAgentMemory(vectorArgs({ queries: ['indentation'] }));
          await started;
          assert.ok(Number.isFinite(armed) && armed > 0,
            'the planned leg must hand the search a bounded embed budget, or the stall is unbounded');
          assert.ok(armed <= 1000,
            'the embed budget never exceeds min(QUERY_EMBED_TIMEOUT_MS, RECALL_BUDGET_MS - LOCAL_RESERVE_MS)');
          t.mock.timers.tick(armed);
          const result = await run;
          assert.equal(result.status, 'empty', 'recall returned on the lexical answer — it never hung');
        } finally { brain.searchKnowledge = real; }
      });
    } finally {
      t.mock.timers.reset();
    }
  });

  // Companion (moved verbatim from the equivalent case in the planner file): the kill switch restores
  // the pre-flag planned call byte for byte — `embedding:false` and NO embed-timeout argument at all.
  it('companion: the kill switch restores the pre-flag planned call byte for byte', async () => {
    const realOff = brain.searchKnowledge;
    const offCalls = [];
    const previousFlag = process.env.MEMDA_MEMORY_VECTOR_LEG;
    process.env.MEMDA_MEMORY_VECTOR_LEG = '0';
    try {
      brain.searchKnowledge = async (call) => { offCalls.push(call); return []; };
      await agentMemoryRecall.recallAgentMemory(vectorArgs({ queries: ['indentation'] }));
    } finally {
      brain.searchKnowledge = realOff;
      if (previousFlag === undefined) delete process.env.MEMDA_MEMORY_VECTOR_LEG;
      else process.env.MEMDA_MEMORY_VECTOR_LEG = previousFlag;
    }
    assert.equal(offCalls.length, 1, 'one scoped search per planned query');
    assert.equal(offCalls[0].embedding, false, 'flag off: the planned leg never pays for a KNN call');
    assert.equal(Object.prototype.hasOwnProperty.call(offCalls[0], 'embeddingTimeoutMs'), false, 'flag off: NO embed-timeout argument at all');
  });
});
