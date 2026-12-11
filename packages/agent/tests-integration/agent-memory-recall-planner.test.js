'use strict';

// The memory retrieval planner — ONE bounded
// `background`-role call that decides "need memory? + <=3 queries" before an automatic recall, racing
// today's lexical search inside the caller's own deadline, with the lexical result standing on EVERY
// failure. (Dev-instance latency is UNMEASURED here on purpose: this file never starts a
// dev instance and never touches a port.)
//
// Everything runs through the REAL surfaces — `memory/memory-planner.js#planMemory`,
// `lib/agent-memory-tools.js#executeRecall` and `brain/agent-memory-recall.js#recallAgentMemory` — over
// an injected `complete` seam (never a provider), a stubbed local recall, and the sanctioned isolated
// brain fixture (`tests/helpers/temp-brain-db.js` cloneDb). No port, no sleep, no wall-clock budget:
// the "slower than its budget" property is driven by the planner's own self-bound and by an injected
// clock, not by a real delay (tools/test-timing-lint.js).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const planner = require('../memory/memory-planner');
const agentMemoryTools = require('../lib/agent-memory-tools');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const { RoleModelError, TASK_ROLE } = require('../llm/model-roles');
const { TOOL_RECALL_REASONS } = require('@memda/shared/agent-memory-contract');

const SESSION = 'ctm-fixture-session-planner';
const REPO = '/repo/fixture/planner';

// ── The executeRecall dep bundle: a stubbed local store, an injected planner seam, no read-through
// unless a case asks for one. ───────────────────────────────────────────────────────────────────────
function scopeRow(over = {}) {
  return {
    ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
    repository_id: REPO, process_generation: 1, client: 'claude', ...over,
  };
}

function note(id) {
  return { id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: REPO }, sources: [] };
}

function localRecall(ids = ['local-note-1']) {
  return { status: 'ok', notes: ids.map(note), diagnostics: [], observation: null };
}

// A minimal renderer that DELIVERS both the notes and the situation facts (the real renderer's two
// groups), so "declined keeps the situation" is observable as delivered ids and text.
function briefingFormat({ notes = [], situation = null } = {}) {
  const noteIds = notes.map((entry) => entry.id);
  const factIds = (Array.isArray(situation) ? situation : []).map((fact) => fact.id);
  return {
    text: [...noteIds.map((id) => `NOTE:${id}`), ...factIds.map((id) => `FACT:${id}`)].join('\n'),
    included_ids: [...noteIds, ...factIds],
    omitted_count: 0,
  };
}

function makeDeps({ local = null, readthrough = null, planComplete = null, verifyComplete = null } = {}) {
  const counts = { local: 0, scopes: 0, localArgs: [] };
  const deps = {
    ctmContextClient: { agentMemoryScope: async () => { counts.scopes += 1; return scopeRow(); } },
    recall: {
      recallAgentMemory: async (args) => {
        counts.local += 1;
        counts.localArgs.push(args);
        return typeof local === 'function' ? local(args) : localRecall();
      },
    },
    briefing: { format: briefingFormat },
    readthrough,
  };
  if (typeof planComplete === 'function') deps.planComplete = planComplete;
  if (typeof verifyComplete === 'function') deps.verifyComplete = verifyComplete;
  return { deps, counts };
}

// The automatic per-prompt surface is `context.memoryTelemetry.surface === 'automatic'` (see
// `_memorySurface`); `'explicit'`/`{}` is the ordinary tool caller, which must never see a planner.
const recall = (deps, args = {}, surface = 'automatic') => agentMemoryTools.executeRecall(
  deps, { parent_agent_session_id: SESSION, query: 'which indentation style do I prefer', ...args },
  surface === 'automatic' ? { memoryTelemetry: { surface: 'automatic' } } : {},
);

const planJson = (value) => ({ content: JSON.stringify(value) });

// The planner's telemetry fields are additive and live INSIDE `observation` (
// `observation.plan_outcome` / `observation.planner_ms`; a later pass adds `observation.task_kind`):
// stripping them must leave exactly the pre-planner result — including restoring `observation` to its
// pre-plan value (null when it carried only the plan telemetry, which the stubbed store's
// `observation: null` makes the common case here).
function stripPlanFields(result) {
  const copy = { ...result };
  if (copy.observation && typeof copy.observation === 'object') {
    const observation = { ...copy.observation };
    delete observation.plan_outcome;
    delete observation.planner_ms;
    delete observation.task_kind;
    copy.observation = Object.keys(observation).length ? observation : null;
  }
  return copy;
}

// ── planMemory: the bounded call, the closed outcomes, the isolation rule ───────────────────────────
describe('memory-planner#planMemory', () => {
  it('the planner names no model: the task resolves to the owner\'s background row', () => {
    assert.equal(TASK_ROLE['memory-planner'], 'background');
    assert.equal(planner.TASK, 'memory-planner');
  });

  it('PLAN_OUTCOMES is the closed seven-literal vocabulary and the prompt is versioned', () => {
    assert.equal(planner.PLANNER_PROMPT_VERSION, 3);
    assert.equal(planner.PLAN_OUTCOMES.length, 7);
    for (const outcome of ['planned', 'declined', 'fallback_timeout', 'fallback_error',
      'fallback_parse', 'planner_unavailable', 'planner_off']) {
      assert.ok(planner.PLAN_OUTCOME_SET.has(outcome), outcome);
    }
    assert.equal(typeof planner.PLANNER_SYSTEM, 'string');
    assert.equal(planner.PLANNER_SYSTEM.includes('need_memory'), true);
    assert.equal(planner.PLANNER_SYSTEM.includes('queries'), true);
    // v3: the `task_kind` paragraph is in the SAME fixed string.
    assert.equal(planner.PLANNER_SYSTEM.includes('"task_kind"'), true);
    assert.equal(planner.PLANNER_SYSTEM.includes('Put "task_kind" FIRST in the JSON object.'), true);
  });

  // v2: a permission-granting/withholding turn or a role-addressed automated program/lane message
  // is worth a standing-rule recall, while a bare continuation stays mechanical. Both must be visible in
  // the fixed string, and the JSON contract must be untouched (the parser above enforces exactly these keys).
  it('the prompt carves out permission and role-addressed automation turns, and keeps the mechanical list', () => {
    const system = planner.PLANNER_SYSTEM;
    // v2 carve-out: permission verbs and the "no need to ask" phrasing.
    assert.equal(system.includes('GRANTS, WITHHOLDS or CHANGES permission for an action'), true);
    for (const action of ['restart', 'merge', 'push', 'deploy', 'publish', 'delete']) {
      assert.equal(system.includes(action), true, `carve-out names "${action}"`);
    }
    assert.equal(system.includes('"no need to ask"'), true);
    // v2 carve-out: role-addressed automation (EM nudge / program digest).
    assert.equal(system.includes('automated program/lane message that asks the agent to'), true);
    assert.equal(system.includes('EM nudge'), true);
    assert.equal(system.includes('program digest addressed to the agent\'s role'), true);
    // The rule/policy query hint the carve-out prescribes.
    assert.equal(system.includes('"rule" or "policy"'), true);
    assert.equal(system.includes('"restart policy"'), true);
    assert.equal(system.includes('"program report rules"'), true);
    // The mechanical list is still present verbatim, and a pure continuation is NOT moved to the plan list.
    assert.equal(system.includes('Say need_memory=false for a MECHANICAL turn'), true);
    assert.equal(system.includes('"continue", "yes", "go on"'), true);
    assert.equal(system.includes('task-notification, hook feedback, reminders'), true);
    assert.equal(system.includes('NOT mechanical'), true);
    assert.equal(system.includes('Continue your task'), false, 'a pure continuation stays mechanical');
    // The JSON contract is byte-identical to v1.
    assert.equal(system.includes('{"need_memory": true|false, "queries": ["<=3 short keyword queries"], "reason": "<=20 words"}'), true);
    assert.equal(planner.MAX_PLANNER_QUERIES, 3);
  });

  it('a planned answer yields the normalised queries and calls the seam with the fixed prompt', async () => {
    const received = [];
    const complete = async (options) => {
      received.push(options);
      return planJson({ need_memory: true, queries: ['indent style', 'commit tone'], reason: 'because' });
    };
    const plan = await planner.planMemory({ prompt: 'how do I write commits', contextTail: 'user: hi', complete });
    assert.equal(plan.outcome, 'planned');
    assert.equal(plan.needMemory, true);
    assert.deepEqual(plan.queries, ['indent style', 'commit tone']);
    assert.equal('reason' in plan, false, 'reason is never read, stored or echoed');
    assert.equal(received.length, 1);
    const call = received[0];
    assert.equal(call.task, 'memory-planner');
    assert.equal(call.feature, 'memory-planner');
    assert.equal(call.system, planner.PLANNER_SYSTEM);
    assert.equal(call.temperature, 0);
    assert.equal(call.maxTokens, planner.PLANNER_MAX_TOKENS);
    assert.equal(call.awaitLedger, false);
    assert.ok(call.signal instanceof AbortSignal, 'the call carries an abort signal');
    assert.deepEqual(call.messages, [{
      role: 'user', content: 'RECENT CONTEXT:\nuser: hi\n\nPROMPT:\nhow do I write commits',
    }]);
  });

  it('the seam receives ONLY the bounded prompt and tail — no memory text, id or scope', async () => {
    let captured = null;
    const complete = async (options) => { captured = options; return planJson({ need_memory: false }); };
    const huge = 'x'.repeat(9000);
    await planner.planMemory({ prompt: huge, contextTail: huge, complete });
    // The exact key set IS the isolation contract: there is no field through which a note, an id, a
    // scope or a provider token could reach the planner.
    assert.deepEqual(Object.keys(captured).sort(), [
      'awaitLedger', 'brain', 'feature', 'maxTokens', 'messages', 'sessionId',
      'signal', 'system', 'task', 'temperature', 'timeoutMs',
    ]);
    assert.equal(captured.brain, null);
    assert.equal(captured.sessionId, null);
    const content = captured.messages[0].content;
    assert.equal(content.length <= planner.MAX_PROMPT_CHARS + planner.MAX_CONTEXT_CHARS + 64, true,
      'both the prompt and the tail are bounded to their own 4,000-char cap');
    assert.equal(content.includes(huge), false, 'the 9,000-char inputs are truncated, never passed whole');
  });

  it('hostile output stays bounded — queries are normalised, a reason is discarded', async () => {
    const plan = await planner.planMemory({
      prompt: 'p',
      complete: async () => planJson({
        need_memory: true,
        queries: ['  spaced  ', 'y'.repeat(500), 7, '', 'fourth', 'fifth'],
        reason: 'PRIVATE-REASON-TEXT',
      }),
    });
    assert.equal(plan.outcome, 'planned');
    assert.deepEqual(plan.queries, ['spaced', 'y'.repeat(planner.MAX_PLANNER_QUERY_CHARS), 'fourth']);
    assert.equal(JSON.stringify(plan).includes('PRIVATE-REASON-TEXT'), false);
  });

  it('a non-JSON or malformed answer gives fallback_parse', async () => {
    const bodies = [
      'I think yes',
      '{"need_memory":"maybe","queries":[]}',
      '{"queries":["a"]}',
      '{"need_memory":true,"queries":"a"}',
      '',
    ];
    for (const content of bodies) {
      const plan = await planner.planMemory({ prompt: 'p', complete: async () => ({ content }) });
      assert.equal(plan.outcome, 'fallback_parse', `content=${JSON.stringify(content)}`);
      assert.equal(plan.needMemory, null);
      assert.deepEqual(plan.queries, []);
    }
  });

  it('a fenced or prose-wrapped JSON answer is still read strictly', async () => {
    const fenced = await planner.planMemory({
      prompt: 'p',
      complete: async () => ({ content: '```json\n{"need_memory":true,"queries":["a b"]}\n```' }),
    });
    assert.equal(fenced.outcome, 'planned');
    assert.deepEqual(fenced.queries, ['a b']);
    const prose = await planner.planMemory({
      prompt: 'p',
      complete: async () => ({ content: 'Sure: {"need_memory":true,"queries":["c d"]} — hope that helps' }),
    });
    assert.equal(prose.outcome, 'planned');
    assert.deepEqual(prose.queries, ['c d']);
  });

  it('need_memory true with an empty query list is a planned zero-search answer', async () => {
    const plan = await planner.planMemory({
      prompt: 'p', complete: async () => planJson({ need_memory: true, queries: [] }),
    });
    assert.equal(plan.outcome, 'planned');
    assert.equal(plan.needMemory, true);
    assert.deepEqual(plan.queries, []);
  });

  it('a throwing seam gives fallback_error', async () => {
    const plan = await planner.planMemory({
      prompt: 'p', complete: async () => { throw new Error('boom'); },
    });
    assert.equal(plan.outcome, 'fallback_error');
    assert.deepEqual(plan.queries, []);
  });

  it('ROLE_UNSET and ROLE_DECIDE_ONLY each give planner_unavailable', async () => {
    for (const code of ['ROLE_UNSET', 'ROLE_DECIDE_ONLY']) {
      // The role row is read inside `completeForRole`, which refuses BEFORE any provider request; here
      // the seam IS that refusal, so the outcome is what the recall sees. `model-roles`' own contract
      // (and its pre-request refusal) is pinned by tests/model-roles.test.js.
      const plan = await planner.planMemory({
        prompt: 'p',
        complete: async () => { throw new RoleModelError(code, { role: 'background', task: 'memory-planner' }); },
      });
      assert.equal(plan.outcome, 'planner_unavailable', code);
      assert.equal(plan.needMemory, null);
      assert.deepEqual(plan.queries, []);
    }
  });

  // ── A route error is never a silent timeout ───────────────────────────────
  //
  // The defect: an inherent AbortError the ROUTE threw (or any other non-deadline error) was folded
  // into the same `fallback_timeout` a genuine deadline produces, so a route error and real latency read
  // identically in the ledger. This change splits them: only THIS module's own self-bound deadline (or a
  // deliberate caller abort) is `fallback_timeout`; every other thrown error is `fallback_error`, NAMED
  // by `planErrorCode = error.code || error.name`.

  it('a seam-thrown AbortError is fallback_error with planErrorCode "AbortError" (never a silent timeout)', async () => {
    const plan = await planner.planMemory({
      prompt: 'p',
      complete: async () => { const error = new Error('The operation was aborted'); error.name = 'AbortError'; throw error; },
    });
    assert.equal(plan.outcome, 'fallback_error', 'a route-thrown abort is a failure, not our own deadline');
    assert.equal(plan.planErrorCode, 'AbortError');
    assert.equal(plan.needMemory, null);
    assert.deepEqual(plan.queries, []);
    assert.equal(Number.isInteger(plan.plannerMs), true);
  });

  it('planErrorCode prefers error.code (a route errno) over error.name, and is 64-char bounded', async () => {
    const withCode = await planner.planMemory({
      prompt: 'p',
      complete: async () => { const error = new Error('nope'); error.code = 'ENOTFOUND'; error.name = 'FetchError'; throw error; },
    });
    assert.equal(withCode.outcome, 'fallback_error');
    assert.equal(withCode.planErrorCode, 'ENOTFOUND', 'a route errno names the failure ahead of the error class');

    const overLong = await planner.planMemory({
      prompt: 'p',
      complete: async () => { const error = new Error('x'); error.code = 'C'.repeat(200); throw error; },
    });
    assert.equal(overLong.outcome, 'fallback_error');
    assert.equal(overLong.planErrorCode.length, 64, 'an over-long code is cut to MAX_PLAN_ERROR_CODE_CHARS');
    assert.equal(overLong.planErrorCode, 'C'.repeat(64));
  });

  it('a non-error thrown value, and a NON-fallback outcome, each carry planErrorCode null', async () => {
    // A bare string has no .code/.name → no invented code (the outcome is still fallback_error).
    const bare = await planner.planMemory({ prompt: 'p', complete: async () => { throw 'a bare string'; } });
    assert.equal(bare.outcome, 'fallback_error');
    assert.equal(bare.planErrorCode, null);

    // A planned answer names no error at all.
    const planned = await planner.planMemory({ prompt: 'p', complete: async () => planJson({ need_memory: true, queries: ['a'] }) });
    assert.equal(planned.outcome, 'planned');
    assert.equal(planned.planErrorCode, null, 'a successful plan carries no error code');
  });

  it('a caller abort stays fallback_timeout — the deliberate teardown is not a route error', async () => {
    const control = new AbortController();
    const complete = (options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); }, { once: true });
    });
    const pending = planner.planMemory({ prompt: 'p', signal: control.signal, complete });
    control.abort();
    const plan = await pending;
    assert.equal(plan.outcome, 'fallback_timeout', 'a caller teardown is the same non-failure it always was');
    assert.equal(plan.planErrorCode, null, 'and it names no error code');
  });

  it('fallback_error is in the exported FALLBACK_ABSTAIN_OUTCOMES and abstains', () => {
    assert.equal(planner.FALLBACK_ABSTAIN_OUTCOMES.has('fallback_error'), true, 'fallback_error abstains');
    assert.equal(planner.FALLBACK_ABSTAIN_OUTCOMES.has('fallback_timeout'), true);
    assert.equal(planner.FALLBACK_ABSTAIN_OUTCOMES.has('planner_off'), false, 'planner_off is deliberately NOT an abstain outcome');
    assert.equal(planner.plannerAbstains('fallback_error'), true);
    assert.equal(planner.plannerAbstains('fallback_timeout'), true);
  });

  it('producer: the plan result carries planErrorCode, and _planErrorCode is total', async () => {
    const plan = await planner.planMemory({ prompt: 'p', complete: async () => { const error = new Error('boom'); error.code = 'ETIMEDOUT'; throw error; } });
    assert.equal('planErrorCode' in plan, true, 'the field rides the plan result object for the co-located writer');
    assert.equal(plan.planErrorCode, 'ETIMEDOUT');
    assert.equal(planner.MAX_PLAN_ERROR_CODE_CHARS, 64);
    assert.equal(planner._planErrorCode(undefined), null);
    assert.equal(planner._planErrorCode(null), null);
    assert.equal(planner._planErrorCode({ name: 'AbortError' }), 'AbortError');
    assert.equal(planner._planErrorCode({ code: 'EPIPE', name: 'Error' }), 'EPIPE');
    assert.equal(planner._planErrorCode({ code: '', name: '' }), null, 'an empty code/name is no code');
    assert.equal(planner._planErrorCode({ code: 42, name: 7 }), null, 'a non-string code/name is no code');
  });

  it('a planner slower than its budget gives fallback_timeout and aborts the request', async () => {
    let observedAbort = false;
    const complete = (options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        observedAbort = true;
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
    const plan = await planner.planMemory({ prompt: 'p', budgetMs: 30, complete });
    assert.equal(plan.outcome, 'fallback_timeout');
    assert.equal(observedAbort, true, 'the provider request is aborted through the signal');
  });

  it('a caller abort cancels the in-flight planner request', async () => {
    const control = new AbortController();
    let observedAbort = false;
    const complete = (options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        observedAbort = true;
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
    const pending = planner.planMemory({ prompt: 'p', signal: control.signal, complete });
    control.abort();
    const plan = await pending;
    assert.equal(plan.outcome, 'fallback_timeout');
    assert.equal(observedAbort, true);
  });

  it('MEMDA_MEMORY_PLANNER=0 gives planner_off and never calls the seam', async () => {
    const previous = process.env.MEMDA_MEMORY_PLANNER;
    try {
      assert.equal(planner.memoryPlannerEnabled(), true, 'the flag defaults ON in source');
      process.env.MEMDA_MEMORY_PLANNER = '0';
      assert.equal(planner.memoryPlannerEnabled(), false);
      let calls = 0;
      const plan = await planner.planMemory({
        prompt: 'p',
        complete: async () => { calls += 1; return planJson({ need_memory: true, queries: ['a'] }); },
      });
      assert.equal(plan.outcome, 'planner_off');
      assert.equal(calls, 0, 'a flag-off recall makes no provider call at all');
      assert.deepEqual(plan.queries, []);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER;
      else process.env.MEMDA_MEMORY_PLANNER = previous;
    }
  });

  it('planMemory never throws — a hostile seam still yields a closed outcome', async () => {
    const seams = [
      async () => { throw 'a bare string'; },
      async () => null,
      async () => ({ content: null }),
      async () => ({ content: 42 }),
      async () => ({}),
      async () => ({ content: '{}' }),
    ];
    for (const complete of seams) {
      const plan = await planner.planMemory({ prompt: 'p', complete });
      assert.equal(planner.PLAN_OUTCOME_SET.has(plan.outcome), true, String(plan.outcome));
      assert.equal(Number.isInteger(plan.plannerMs), true);
      assert.equal(plan.plannerMs >= 0, true);
    }
  });
});

// ── the planner's CLOSED task_kind (recognition) ─────────────────────────────────
describe('planMemory classifies task_kind', () => {
  it('PLANNER_TASK_KINDS is the closed bug|feature|other set, and the prompt paragraph names it', () => {
    assert.deepEqual([...planner.PLANNER_TASK_KINDS], ['bug', 'feature', 'other']);
    for (const kind of ['"bug"', '"feature"', '"other"']) {
      assert.equal(planner.PLANNER_SYSTEM.includes(kind), true, `the paragraph documents ${kind}`);
    }
  });

  it('carries a bug/feature/other answer through as `taskKind`', async () => {
    for (const [raw, want] of [['bug', 'bug'], ['feature', 'feature'], ['other', 'other']]) {
      const plan = await planner.planMemory({
        prompt: 'p', complete: async () => planJson({ need_memory: true, queries: ['a'], task_kind: raw }),
      });
      assert.equal(plan.outcome, 'planned');
      assert.equal(plan.taskKind, want, `task_kind=${raw}`);
    }
  });

  it('normalises case and surrounding whitespace', async () => {
    for (const [raw, want] of [[' BUG ', 'bug'], ['Feature', 'feature'], ['OTHER', 'other']]) {
      const plan = await planner.planMemory({
        prompt: 'p', complete: async () => planJson({ need_memory: true, queries: ['a'], task_kind: raw }),
      });
      assert.equal(plan.taskKind, want, JSON.stringify(raw));
    }
  });

  it('an out-of-set, missing or non-string task_kind is null — never coerced', async () => {
    const bad = ['fix', 'bugs', 7, true, null, ['bug'], { kind: 'bug' }];
    for (const raw of bad) {
      const plan = await planner.planMemory({
        prompt: 'p', complete: async () => planJson({ need_memory: true, queries: ['a'], task_kind: raw }),
      });
      assert.equal(plan.taskKind, null, `task_kind=${JSON.stringify(raw)}`);
    }
    const missing = await planner.planMemory({
      prompt: 'p', complete: async () => planJson({ need_memory: true, queries: ['a'] }),
    });
    assert.equal(missing.taskKind, null);
  });

  it('a DECLINED answer still carries the task_kind (same parsed object, nothing branches on it)', async () => {
    const plan = await planner.planMemory({
      prompt: 'p', complete: async () => planJson({ need_memory: false, task_kind: 'bug' }),
    });
    assert.equal(plan.outcome, 'declined');
    assert.equal(plan.needMemory, false);
    assert.equal(plan.taskKind, 'bug');
  });

  it('a fallback/seam failure yields taskKind null (no invented classification)', async () => {
    const plan = await planner.planMemory({ prompt: 'p', complete: async () => ({ content: 'not json' }) });
    assert.equal(plan.outcome, 'fallback_parse');
    assert.equal(plan.taskKind, null);
  });
});

// ── executeRecall: the race, the fallback, the telemetry fields ─────────────────────────────────────
describe('executeRecall race on the automatic surface', () => {
  it('a planned answer re-runs the leg with its queries; the lexical leg is untouched', async () => {
    const complete = async () => planJson({ need_memory: true, queries: ['indentation style', 'commit tone'] });
    const { deps, counts } = makeDeps({
      planComplete: complete,
      local: (args) => localRecall(args && args.queries ? ['planned-note'] : ['lexical-note']),
    });
    const out = await recall(deps, {});
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal(counts.local, 2, 'the lexical leg and the R leg both ran');
    assert.equal('queries' in counts.localArgs[0], false, 'the lexical leg is today\'s argument object');
    assert.deepEqual(counts.localArgs[1].queries, ['indentation style', 'commit tone']);
    assert.deepEqual(out.notes.map((entry) => entry.id), ['planned-note']);
    assert.equal(Number.isInteger(out.observation.planner_ms) && out.observation.planner_ms >= 0, true);
  });

  it('the plan is forwarded to the read-through wire, and absent on the lexical leg', async () => {
    const wire = [];
    const readthrough = { remoteAgentMemoryRecall: async (args) => { wire.push(args); return null; } };
    const { deps } = makeDeps({
      readthrough,
      planComplete: async () => planJson({ need_memory: true, queries: ['alpha beta'] }),
    });
    const out = await recall(deps, {});
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal(wire.length, 2, 'the lexical leg and the R leg each read through');
    assert.equal('queries' in wire[0], false);
    assert.deepEqual(wire[1].queries, ['alpha beta']);
    assert.equal(wire[1].sessionId, SESSION);
    assert.equal(wire[1].repositoryId, REPO);
  });

  it('declined drops the text notes but keeps the situation facts and the voice pack', async () => {
    const { deps } = makeDeps({
      planComplete: async () => planJson({ need_memory: false, reason: 'mechanical' }),
      local: () => ({
        status: 'ok',
        notes: [note('mem-note-1')],
        situation: [{ id: 'fact-1', text: 'branch: main' }],
        diagnostics: [],
        observation: null,
      }),
    });
    deps.writingPack = {
      buildVoicePack: () => ({ exemplars: [{ id: 'exemplar-1' }] }),
      renderVoiceRecallBlock: () => 'VOICE PACK',
    };
    const out = await recall(deps, { job_kind: { family: 'prose', author: 'owner' } });
    assert.equal(out.observation.plan_outcome, 'declined');
    assert.deepEqual(out.notes, [], 'no text note survives a decline');
    assert.equal(out.prompt_context.includes('NOTE:mem-note-1'), false);
    assert.equal(out.prompt_context.includes('FACT:fact-1'), true, 'the running fact still renders');
    assert.equal(out.prompt_context.includes('VOICE PACK'), true, 'the owner voice pack still renders');
    assert.deepEqual(out.voice_exemplar_ids, ['exemplar-1']);
    assert.equal(out.status, 'ok');
  });

  it('a decline with nothing else delivered is empty, with reason planner_declined', async () => {
    const { deps } = makeDeps({
      planComplete: async () => planJson({ need_memory: false }),
      local: () => localRecall(['note-x']),
    });
    const out = await recall(deps, {});
    assert.equal(out.status, 'empty');
    assert.equal(out.reason, 'planner_declined');
    assert.deepEqual(out.notes, []);
    assert.equal(out.prompt_context, '');
  });

  it('with MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN=0 a plan with no room left leaves the lexical result byte-identical, saying fallback_timeout', async () => {
    // The flag OFF is the pre-abstain-flag contract — a `planned` with no room left is rewritten
    // to `fallback_timeout` and the lexical result stands, byte for byte. The flag-ON counterpart is
    // the test just below.
    const previous = process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
    try {
      process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = '0';
      const { deps } = makeDeps({ planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
      // An injected clock: the local recall moves it to 900 ms, so by the time the plan is awaited only
      // 100 ms of the caller's 1,000 ms remain — under the 150 ms R-leg reserve.
      let clock = 0;
      deps.now = () => clock;
      const seen = [];
      deps.recall.recallAgentMemory = async (args) => {
        clock = 900;
        seen.push(args);
        return localRecall(['lexical-a']);
      };
      const auto = await recall(deps, { query: 'q', deadline_ms: 1000 });
      assert.equal(auto.observation.plan_outcome, 'fallback_timeout');
      assert.equal(seen.length, 1, 'the R leg never started');
      assert.equal('queries' in seen[0], false);
      const baseline = await recall(deps, { query: 'q' }, 'explicit');
      assert.equal('plan_outcome' in (baseline.observation || {}), false);
      assert.deepEqual(stripPlanFields(auto), baseline, 'the delivered result is today\'s, byte for byte');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      else process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = previous;
    }
  });

  it('with the flag ON (default) a plan with no room left still says fallback_timeout but injects no text notes', async () => {
    const previous = process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
    try {
      delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      const { deps } = makeDeps({ planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
      // The same injected clock as above: 100 ms of the caller's 1,000 ms window remain, under the
      // 150 ms R-leg reserve, so the plan is rewritten to `fallback_timeout`.
      let clock = 0;
      deps.now = () => clock;
      const seen = [];
      deps.recall.recallAgentMemory = async (args) => {
        clock = 900;
        seen.push(args);
        return localRecall(['lexical-a']);
      };
      const auto = await recall(deps, { query: 'q', deadline_ms: 1000 });
      assert.equal(auto.observation.plan_outcome, 'fallback_timeout', 'the outcome is unchanged');
      assert.equal(seen.length, 1, 'the R leg still never started');
      assert.deepEqual(auto.notes, [], 'the fallback abstains — no remembered-note text');
      assert.equal(auto.prompt_context, '');
      assert.equal(auto.status, 'empty');
      assert.equal(auto.reason, 'planner_declined', 'the closed vocabulary\'s closest literal');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      else process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = previous;
    }
  });

  it('all seven plan outcomes × MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN (ON default / =0)', async () => {
    const previousAbstain = process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
    const previousPlanner = process.env.MEMDA_MEMORY_PLANNER;
    const LEXICAL = ['lexical-note'];
    const R = ['r-note'];
    // Each row names the seam that produces the outcome and what the turn DELIVERS with the flag ON and
    // OFF. `fallback_timeout` is produced the planner way — a `planned` plan with no room left, rewritten.
    const rows = [
      {
        outcome: 'planned',
        build: () => makeDeps({
          planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }),
          local: (args) => localRecall(args && args.queries ? R : LEXICAL),
        }),
        on: R, off: R,
      },
      {
        outcome: 'declined',
        build: () => makeDeps({ planComplete: async () => planJson({ need_memory: false }), local: () => localRecall(LEXICAL) }),
        on: [], off: [],
      },
      {
        outcome: 'fallback_timeout',
        build: () => {
          const built = makeDeps({ planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
          let clock = 0;
          built.deps.now = () => clock;
          built.deps.recall.recallAgentMemory = async () => { clock = 900; return localRecall(LEXICAL); };
          return built;
        },
        on: [], off: LEXICAL, args: { query: 'q', deadline_ms: 1000 },
      },
      {
        outcome: 'fallback_error',
        build: () => makeDeps({ planComplete: async () => { throw new Error('boom'); }, local: () => localRecall(LEXICAL) }),
        on: [], off: LEXICAL,
      },
      {
        outcome: 'fallback_parse',
        build: () => makeDeps({ planComplete: async () => ({ content: 'not json at all' }), local: () => localRecall(LEXICAL) }),
        on: [], off: LEXICAL,
      },
      {
        outcome: 'planner_unavailable',
        build: () => makeDeps({
          planComplete: async () => { throw new RoleModelError('ROLE_UNSET', { role: 'background', task: 'memory-planner' }); },
          local: () => localRecall(LEXICAL),
        }),
        on: LEXICAL, off: LEXICAL, identical: true,
      },
      {
        outcome: 'planner_off',
        env: { MEMDA_MEMORY_PLANNER: '0' },
        build: () => makeDeps({ planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }), local: () => localRecall(LEXICAL) }),
        on: LEXICAL, off: LEXICAL, identical: true,
      },
    ];
    // Every row carries a RUNNING FACT and the owner VOICE PACK, so an abstained row
    // can prove the drop is confined to the text notes — the situation facts and the voice block are
    // produced independently of `notes` and must still render. `prepare` is applied to BOTH
    // the automatic result and the explicit baseline so the byte-identical check still holds.
    const prepare = (built) => {
      built.deps.writingPack = {
        buildVoicePack: () => ({ exemplars: [{ id: 'exemplar-1' }] }),
        renderVoiceRecallBlock: () => 'VOICE PACK',
      };
      const inner = built.deps.recall.recallAgentMemory;
      built.deps.recall.recallAgentMemory = async (callArgs) => (
        { ...(await inner(callArgs)), situation: [{ id: 'fact-1', text: 'branch: main' }] }
      );
      return built.deps;
    };
    try {
      for (const flagOn of [true, false]) {
        process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = flagOn ? '1' : '0';
        for (const row of rows) {
          if (row.env) Object.assign(process.env, row.env);
          else delete process.env.MEMDA_MEMORY_PLANNER;
          const args = { job_kind: { family: 'prose', author: 'owner' }, ...(row.args || {}) };
          const label = `${row.outcome} (flag ${flagOn ? 'ON' : 'OFF'})`;
          const out = await recall(prepare(row.build()), args);
          assert.equal(out.observation.plan_outcome, row.outcome, label);
          const delivered = flagOn ? row.on : row.off;
          assert.deepEqual(out.notes.map((entry) => entry.id), delivered, label);
          if (delivered.length === 0) {
            // The abstain drops ONLY the text notes: the running fact and the owner voice pack survive.
            assert.equal(out.prompt_context.includes('NOTE:'), false, `${label}: no text note survives the abstain`);
            assert.equal(out.prompt_context.includes('FACT:fact-1'), true, `${label}: the running fact still renders`);
            assert.equal(out.prompt_context.includes('VOICE PACK'), true, `${label}: the owner voice pack still renders`);
          }
          if (row.identical) {
            // `planner_unavailable`/`planner_off` keep the lexical result byte-identical to today
            // (an explicit caller never consults the planner, so its stripped result IS "today").
            const baseline = await recall(prepare(row.build()), args, 'explicit');
            assert.deepEqual(stripPlanFields(out), baseline, `${label}: byte-identical to the lexical result`);
          }
        }
      }
    } finally {
      if (previousAbstain === undefined) delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      else process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = previousAbstain;
      if (previousPlanner === undefined) delete process.env.MEMDA_MEMORY_PLANNER;
      else process.env.MEMDA_MEMORY_PLANNER = previousPlanner;
    }
  });

  it('an abstained fallback keeps the situation facts and the owner voice pack', async () => {
    const previous = process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
    try {
      delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      const { deps } = makeDeps({
        planComplete: async () => { throw new Error('boom'); }, // fallback_error
        local: () => ({
          status: 'ok',
          notes: [note('mem-note-1')],
          situation: [{ id: 'fact-1', text: 'branch: main' }],
          diagnostics: [],
          observation: null,
        }),
      });
      deps.writingPack = {
        buildVoicePack: () => ({ exemplars: [{ id: 'exemplar-1' }] }),
        renderVoiceRecallBlock: () => 'VOICE PACK',
      };
      const out = await recall(deps, { job_kind: { family: 'prose', author: 'owner' } });
      assert.equal(out.observation.plan_outcome, 'fallback_error');
      assert.deepEqual(out.notes, [], 'no text note survives the abstain');
      assert.equal(out.prompt_context.includes('NOTE:mem-note-1'), false);
      assert.equal(out.prompt_context.includes('FACT:fact-1'), true, 'the running fact still renders');
      assert.equal(out.prompt_context.includes('VOICE PACK'), true, 'the owner voice pack still renders');
      assert.deepEqual(out.voice_exemplar_ids, ['exemplar-1']);
      assert.equal(out.status, 'ok');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      else process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = previous;
    }
  });

  it('the R leg\'s read-through gets the budget left NOW, not the fan-out budget computed before the lexical leg', async () => {
    const budgets = [];
    let clock = 0;
    const readthrough = {
      remoteAgentMemoryRecall: async (args, local, options) => {
        budgets.push(options && options.budgetMs);
        clock += 400; // each home round trip spends 400 ms of the caller's window
        return { result: localRecall(args.queries ? ['home-planned'] : ['home-lexical']) };
      },
    };
    const { deps } = makeDeps({ readthrough, planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
    deps.now = () => clock;
    const out = await recall(deps, { query: 'q', deadline_ms: 1500 });
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal(budgets.length, 2, 'the lexical leg and the R leg each read through');
    // Lexical leg: min(1500, 1500 - 0 - 0 - 500) = 1000. R leg: 1500 - 400 = 1100 left, minus the 500 local reserve.
    assert.equal(budgets[0], 1000);
    assert.equal(budgets[1], 600, 'the R leg is bounded by what is left of the caller\'s window');
    assert.deepEqual(out.notes.map((entry) => entry.id), ['home-planned']);
  });

  it('a lexical answer from the home stands when the home can no longer be reached in time', async () => {
    // This test proves the LEG decision — no box-local rerun replaces the home's answer —
    // which is orthogonal to the injection rule, so it pins the flag OFF. The flag-ON abstain path is
    // covered by the fallback-abstain tests above/below.
    const previous = process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
    try {
      process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = '0';
      let clock = 0;
      let calls = 0;
      const readthrough = {
        remoteAgentMemoryRecall: async () => { calls += 1; clock = 1100; return { result: localRecall(['home-lexical']) }; },
      };
      const { deps, counts } = makeDeps({ readthrough, planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
      deps.now = () => clock;
      // 400 ms left: above the 150 ms R-leg reserve, but 400 - 500 local reserve is under MIN_FANOUT_MS.
      const out = await recall(deps, { query: 'q', deadline_ms: 1500 });
      assert.equal(out.observation.plan_outcome, 'fallback_timeout');
      assert.equal(calls, 1, 'the R read-through never started');
      assert.equal(counts.local, 0, 'no box-local rerun replaces the home\'s answer');
      assert.deepEqual(out.notes.map((entry) => entry.id), ['home-lexical']);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN;
      else process.env.MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN = previous;
    }
  });

  it('with no caller deadline the R leg reads through with no budget, as the lexical leg does', async () => {
    const options = [];
    const readthrough = {
      remoteAgentMemoryRecall: async (args, local, opts) => { options.push(opts); return { result: localRecall(['home-note']) }; },
    };
    const { deps } = makeDeps({ readthrough, planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }) });
    const out = await recall(deps, { query: 'q' });
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal(options.length, 2);
    assert.equal('budgetMs' in options[0], false);
    assert.equal('budgetMs' in options[1], false);
  });

  it('the flag off leaves today\'s result and says planner_off without calling the seam', async () => {
    const previous = process.env.MEMDA_MEMORY_PLANNER;
    try {
      process.env.MEMDA_MEMORY_PLANNER = '0';
      let calls = 0;
      const { deps, counts } = makeDeps({
        planComplete: async () => { calls += 1; return planJson({ need_memory: true, queries: ['x'] }); },
      });
      const auto = await recall(deps, { query: 'q' });
      assert.equal(auto.observation.plan_outcome, 'planner_off');
      assert.equal(calls, 0);
      assert.equal(counts.local, 1, 'only the lexical leg ran');
      const baseline = await recall(deps, { query: 'q' }, 'explicit');
      assert.deepEqual(stripPlanFields(auto), baseline);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER;
      else process.env.MEMDA_MEMORY_PLANNER = previous;
    }
  });

  it('an explicit caller never consults the planner and carries no plan field', async () => {
    let calls = 0;
    const { deps } = makeDeps({
      planComplete: async () => { calls += 1; return planJson({ need_memory: true, queries: ['x'] }); },
    });
    const out = await recall(deps, { query: 'q' }, 'explicit');
    assert.equal(calls, 0);
    // The plan telemetry is nested inside `observation`, so an explicit caller carries neither
    // the field at the top level nor inside its observation object.
    assert.equal('plan_outcome' in out, false);
    assert.equal('planner_ms' in out, false);
    assert.equal('plan_outcome' in (out.observation || {}), false);
    assert.equal('planner_ms' in (out.observation || {}), false);
    assert.equal(out.observation, null, 'this fixture store reports no observation at all');
  });

  it('the recall tool schema declares the optional context_tail, bounded to 4,000 characters', () => {
    const tool = agentMemoryTools.TOOLS.find((entry) => entry.name === 'memda_memory_recall');
    const tail = tool.inputSchema.properties.context_tail;
    assert.equal(tail.type, 'string');
    assert.equal(tail.maxLength, 4000);
  });

  it('the shared recall-reason vocabulary carries the planner decline literal', () => {
    assert.equal(TOOL_RECALL_REASONS.length, 12);
    assert.ok(TOOL_RECALL_REASONS.includes('planner_declined'));
  });
});

// ── The one deadline chain ──────────────────────────────────────────────────
// Memda's window is what CTM SENDS (6,000 ms broker race minus elapsed minus the
// 300 ms offset, so <= 5,700 here); inside it the planner self-bounds to PLANNER_BUDGET_MS and the R leg
// keeps RECALL_BUDGET_MS (lib/agent-memory-tools.js#RECALL_BUDGET_MS, 1,500). These cases pin the chain
// and prove the INNER limit is the one that decides a slow planner — the outer window is only a ceiling.
describe('the planner budget chain inside Memda\'s propagated window', () => {
  it('a 5,700 ms caller window gives the planner 3,500 ms and the R leg a full 1,500 ms', async () => {
    assert.equal(planner.PLANNER_BUDGET_MS, 3500);
    assert.equal(planner.PLANNER_RESERVE_MS, 150);
    // The planner's own budget is min(PLANNER_BUDGET_MS, window - PLANNER_RESERVE_MS) — 3,500 inside a
    // 5,700 ms window, since 5,700 - 150 > 3,500. Read it off the seam's own `timeoutMs`.
    const planBudgets = [];
    const { pending } = planner.startMemoryPlan({
      surface: 'automatic', prompt: 'p', remainingMs: 5700, sessionId: SESSION,
      complete: async (options) => { planBudgets.push(options.timeoutMs); return planJson({ need_memory: true, queries: ['alpha'] }); },
    });
    assert.equal((await pending).outcome, 'planned');
    assert.equal(planBudgets[0], 3500, 'the planner self-bounds to 3,500 ms inside a 5,700 ms window');
    // The R leg then gets min(RECALL_BUDGET_MS, room - LOCAL_RESERVE_MS) of the 5,700 - 3,500 = 2,200 ms
    // left, i.e. a full 1,500 ms whole-call budget.
    const legBudgets = [];
    let clock = 0;
    const readthrough = {
      remoteAgentMemoryRecall: async (args, local, options) => {
        legBudgets.push(options && options.budgetMs);
        return { result: localRecall(['home-note']) };
      },
    };
    const { deps } = makeDeps({
      readthrough,
      planComplete: async () => { clock = 3500; return planJson({ need_memory: true, queries: ['alpha'] }); },
    });
    deps.now = () => clock;
    const out = await recall(deps, { query: 'q', deadline_ms: 5700 });
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal(legBudgets.length, 2, 'the lexical leg and the R leg each read through');
    assert.equal(legBudgets[0], 1500, 'the lexical leg is capped at the 1,500 ms whole-call budget');
    assert.equal(legBudgets[1], 1500, 'the R leg keeps a full 1,500 ms: 5,700 - 3,500 = 2,200 room, minus the 500 ms reserve');
  });

  it('meta-test: the planner\'s own budget, not the caller window, decides a slow planner', async (t) => {
    // The planner self-bounds with AbortSignal.timeout(budget) (memory/memory-planner.js#planMemory);
    // the caller's 5,700 ms window is the OUTER ceiling. Drive that timer directly so the case proves the
    // ORDER without a real 3.5 s wait (tools/test-timing-lint.js).
    const timers = [];
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      const control = new AbortController();
      timers.push({ ms, abort: (reason) => control.abort(reason) });
      return control.signal;
    });
    const fast = await planner.planMemory({
      prompt: 'p', budgetMs: 3500,
      complete: async () => planJson({ need_memory: true, queries: ['alpha'] }),
    });
    assert.equal(fast.outcome, 'planned', 'a provider answering at 3,400 ms is inside the 3,500 ms budget');
    assert.equal(timers[0].ms, 3500, 'the planner armed its own 3,500 ms timer');
    const slow = planner.planMemory({ prompt: 'p', budgetMs: 3500, complete: () => new Promise(() => { /* never answers */ }) });
    assert.equal(timers.at(-1).ms, 3500);
    timers.at(-1).abort(new Error('planner budget elapsed')); // at 3,600 ms the provider is still out
    assert.equal((await slow).outcome, 'fallback_timeout', 'the planner\'s own budget ended it, not the window');

    // End to end: the same slow planner inside the automatic recall still returns inside the window.
    let clock = 0;
    const { deps } = makeDeps({
      readthrough: { remoteAgentMemoryRecall: async (args, local) => { clock += 200; return { result: localRecall(['home-note']) }; } },
      planComplete: () => { clock = 3500; timers.at(-1).abort(new Error('planner budget elapsed')); return new Promise(() => { /* still out at 3,600 ms */ }); },
    });
    deps.now = () => clock;
    const out = await recall(deps, { query: 'q', deadline_ms: 5700 });
    assert.equal(out.observation.plan_outcome, 'fallback_timeout', 'the recall reports the inner limit, not the window');
    // The chain nests: the planner's budget plus its reserve fit inside the window the recall
    // was handed, so the inner limit always ends a slow planner before the outer one can.
    assert.ok(planner.PLANNER_BUDGET_MS + planner.PLANNER_RESERVE_MS <= 5700, 'planner + reserve fits inside the 5,700 ms window');
    assert.ok(clock <= 5700, `the slow planner was cut at ${clock} ms, inside the caller's 5,700 ms window`);
  });
});

// ── recallAgentMemory with `queries`: the R leg over the REAL store ──────────────────────────
describe('recallAgentMemory with queries (real store)', () => {
  const IDENTITY = {
    session_id: SESSION, repository_id: REPO, memory_repository_id: null,
    remote_caller: false, native_memory: null,
  };
  const ALPHA_BODY = 'The owner records that orchard orchard orchard lantern routine for the green lane, '
    + 'kept as the release policy.';
  const BETA_BODY = 'The owner records that lantern lantern lantern orchard routine for the blue lane, '
    + 'kept as the release policy.';
  const PREF_BODY = 'Prefer the quiet kitchen shelf over the noisy one for every morning routine.';

  let testDir = null;
  let alphaId = null;
  let betaId = null;
  let prefId = null;

  async function writeNote(spec, content) {
    const memory = brain.insertMemory({
      source: 'memda-chat', memory_type: 'user_message', content, timestamp: '2026-05-01T10:00:00.000Z',
    });
    const row = brain.getMemory(memory.id);
    const written = await brainWrite('commitAgentMemory', {
      action: 'remember',
      note: spec,
      evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: content }],
      context: { session_id: SESSION, repository_id: REPO, allow_global: false, native_memory: null },
    });
    assert.equal(written.ok, true, `the fixture note must be written: ${JSON.stringify(written)}`);
    return written.id;
  }

  before(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-planner-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    alphaId = await writeNote(
      { key: 'planner-alpha', type: 'fact', summary: ALPHA_BODY.slice(0, 120), body: ALPHA_BODY, scope: { kind: 'repository', id: REPO } },
      ALPHA_BODY,
    );
    betaId = await writeNote(
      { key: 'planner-beta', type: 'fact', summary: BETA_BODY.slice(0, 120), body: BETA_BODY, scope: { kind: 'repository', id: REPO } },
      BETA_BODY,
    );
    prefId = await writeNote(
      { key: 'planner-kitchen-shelf', type: 'preference', summary: PREF_BODY.slice(0, 40), body: PREF_BODY, scope: { kind: 'repository', id: REPO } },
      PREF_BODY,
    );
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('rows merge by id keeping the MAX per-query score, and no id is returned twice', async () => {
    const scoreOf = (result, id) => {
      const found = result.notes.find((entry) => entry.id === id);
      return found ? found.score : null;
    };
    const byOrchard = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['orchard'] });
    const byLantern = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['lantern'] });
    const merged = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['orchard', 'lantern'] });
    const alphaOrchard = scoreOf(byOrchard, alphaId);
    const alphaLantern = scoreOf(byLantern, alphaId);
    const alphaMerged = scoreOf(merged, alphaId);
    assert.equal(typeof alphaOrchard, 'number');
    assert.equal(typeof alphaLantern, 'number');
    assert.equal(alphaMerged, Math.max(alphaOrchard, alphaLantern),
      'a note matched by two queries keeps the higher of the two scores');
    const ids = merged.notes.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length, 'no id appears twice in the merged result');
    assert.ok(ids.includes(alphaId) && ids.includes(betaId), 'both queries contribute their match');
  });

  it('every note carries its retrieval provenance, per leg (real store)', async () => {
    const findNote = (result, id) => result.notes.find((entry) => entry.id === id) || null;
    // PLANNED leg. Two planner queries return the SAME row (alpha, matched by both) at different
    // scores; its provenance must be the query that GAVE it its merged (max) score — that query's
    // 0-based index, its text, and the row's 1-based position in THAT query's own result list.
    const orchardOnly = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['orchard'] });
    const lanternOnly = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['lantern'] });
    const merged = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: ['orchard', 'lantern'] });
    const alphaOrchard = findNote(orchardOnly, alphaId);
    const alphaLantern = findNote(lanternOnly, alphaId);
    const alphaMerged = findNote(merged, alphaId);
    assert.ok(alphaOrchard && alphaLantern && alphaMerged, 'alpha is returned by both queries and by the merge');
    assert.notEqual(alphaOrchard.score, alphaLantern.score,
      'the two queries rank the shared row differently — otherwise the provenance pin below is vacuous');
    const winnerIndex = alphaOrchard.score > alphaLantern.score ? 0 : 1;
    const winner = winnerIndex === 0 ? alphaOrchard : alphaLantern;
    assert.deepEqual(alphaMerged.recall_provenance, {
      leg: 'planned',
      query_index: winnerIndex,
      query: winnerIndex === 0 ? 'orchard' : 'lantern',
      query_rank: winner.recall_provenance.query_rank,
    }, 'provenance is the higher-scoring query: its index, its text, its 1-based rank');
    assert.equal(alphaMerged.score, Math.max(alphaOrchard.score, alphaLantern.score));
    assert.ok(Number.isInteger(alphaMerged.recall_provenance.query_rank) && alphaMerged.recall_provenance.query_rank >= 1);

    // LEXICAL leg (unplanned): the note keeps `leg: 'lexical'`, null query fields, and its 1-based
    // position in the ONE scan the walk read.
    const real = brain.searchKnowledge;
    let scanned = null;
    let lexical = null;
    try {
      brain.searchKnowledge = async (args) => { scanned = await real.call(brain, args); return scanned; };
      lexical = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY });
    } finally {
      brain.searchKnowledge = real;
    }
    const lexicalNote = findNote(lexical, alphaId);
    assert.ok(lexicalNote, 'alpha is found by the unplanned lexical leg');
    const position = scanned.findIndex((row) => row && row.id === alphaId) + 1;
    assert.ok(position >= 1, 'alpha sits inside the scanned window');
    assert.deepEqual(lexicalNote.recall_provenance, {
      leg: 'lexical', query_index: null, query: null, query_rank: position,
    }, 'the unplanned leg stamps its own search position, and no query');

    // STANDING-GUIDANCE leg: a fallback note has every provenance field null EXCEPT the leg.
    const standing = await agentMemoryRecall.recallAgentMemory({ query: 'the a of and please continue', limit: 5, identity: IDENTITY });
    const standingNote = findNote(standing, prefId);
    assert.ok(standingNote, 'the preference note is the standing-guidance fallback');
    assert.deepEqual(standingNote.recall_provenance, {
      leg: 'standing', query_index: null, query: null, query_rank: null,
    }, 'a standing-guidance note carries no query and no rank');
  });

  it('one scoped search per query, and none at all for an empty plan', async () => {
    const real = brain.searchKnowledge;
    const calls = [];
    const none = [];
    try {
      brain.searchKnowledge = async (args) => { calls.push(args); return []; };
      await agentMemoryRecall.recallAgentMemory({
        query: 'orchard', limit: 5, identity: IDENTITY, queries: ['orchard lantern', 'lantern', 'orchards'],
      });
      brain.searchKnowledge = async (args) => { none.push(args); return []; };
      await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: [] });
    } finally {
      brain.searchKnowledge = real;
    }
    assert.deepEqual(calls.map((call) => call.query), ['orchard lantern', 'lantern', 'orchards']);
    for (const call of calls) {
      // `MEMDA_MEMORY_VECTOR_LEG` is DEFAULT OFF, so unset the R leg is today's lexical call (on-path `=1` is pinned in the deadline file).
      assert.equal(call.embedding, false, 'default off: the R leg is byte-for-byte today\'s lexical call');
      assert.equal(Object.prototype.hasOwnProperty.call(call, 'embeddingTimeoutMs'), false, 'default off: NO embed-timeout argument at all');
      // The PLANNED leg asks each of the
      // planner's OWN queries for PLANNED_QUERY_DEPTH rows (20). It is a per-query depth, not a cap on the
      // merged pool: a row's merged score is its MAX over the queries that returned it.
      assert.equal(call.limit, agentMemoryRecall.PLANNED_QUERY_DEPTH);
      assert.ok(call.memoryScope, 'each query runs through the SAME scoped search');
    }
    assert.equal(none.length, 0, 'an empty plan searches nothing');
    // The UNPLANNED lexical leg keeps the whole validation window, byte for byte (source pin: the two
    // legs are spelled with their own constants, so a future edit to one cannot silently move the other).
    assert.equal(agentMemoryRecall.PLANNED_QUERY_DEPTH, 20);
    assert.equal(agentMemoryRecall.MAX_VALIDATION_CANDIDATES, 50);
    const source = fs.readFileSync(path.join(__dirname, '..', 'brain', 'agent-memory-recall.js'), 'utf8');
    assert.equal(source.includes('query: entry, limit: PLANNED_QUERY_DEPTH'), true,
      '_plannedRows is the ONLY search carrying the depth constant');
    assert.equal(source.includes('query: text, limit: MAX_VALIDATION_CANDIDATES'), true,
      'the unplanned lexical leg is unchanged');
  });

  it('a non-null queries skips the standing-guidance fallback; [] is a planned zero-note answer', async () => {
    // Absent `queries`: a zero-signal-term prompt falls back to standing guidance and serves the
    // preference note — today's behaviour.
    const absent = await agentMemoryRecall.recallAgentMemory({ query: 'the a of and please continue', limit: 5, identity: IDENTITY });
    assert.ok(absent.notes.some((entry) => entry.id === prefId), 'the fallback serves the preference note');
    // Non-null `queries`: the planner decided what to search for, so no fallback runs, even though a
    // standing-guidance candidate exists.
    const planned = await agentMemoryRecall.recallAgentMemory({
      query: 'the a of and please continue', limit: 5, identity: IDENTITY, queries: ['zzzznomatchterm'],
    });
    assert.equal(planned.notes.length, 0, 'a query that matched nothing is a deliberate empty result');
    assert.equal(planned.notes.some((entry) => entry.id === prefId), false);
    const empty = await agentMemoryRecall.recallAgentMemory({ query: 'orchard', limit: 5, identity: IDENTITY, queries: [] });
    assert.equal(empty.status, 'empty');
    assert.deepEqual(empty.notes, []);
  });
});

// ── The same-traffic holdout — RETIRED ────────────────────────────────────────────
// The 10% holdout existed so the planner's arm and the lexical arm could be compared on the SAME live
// traffic. A model now rates every injection (memory/memory-judge.js SAMPLE_RATE = 1), so the
// comparison group is no longer needed: PLANNER_HOLDOUT_RATE = 0, every planned turn is delivered as
// planned, and no new `arm='shadow'` row is written. The code path and its helpers STAY — the CTM
// ledger's historical shadow rows must still be read correctly — so their contracts are tested below.
describe('the holdout is OFF — rate 0 selects no turn', () => {
  it('the rate is 0 and holdoutDecision is false for 10,000 distinct ids', () => {
    assert.equal(planner.PLANNER_HOLDOUT_RATE, 0);
    const ids = Array.from({ length: 10000 }, (_, index) => `synthetic-turn-${index}`);
    const hits = ids.filter((id) => planner.holdoutDecision(id));
    assert.equal(hits.length, 0, 'no id is a holdout turn at rate 0');
    // Deterministic per id: a second pass selects exactly the same (empty) set.
    assert.deepEqual(ids.filter((id) => planner.holdoutDecision(id)), hits);
  });

  it('no stable turn id means NO holdout — never the prompt text, never the session', () => {
    assert.equal(planner.holdoutTurnId({}), null);
    assert.equal(planner.holdoutTurnId({ prompt_id: '' }), null);
    assert.equal(planner.holdoutTurnId({ prompt_id: 7 }), null);
    assert.equal(planner.holdoutTurnId(null), null);
    assert.equal(planner.holdoutDecision(null), false);
    assert.equal(planner.holdoutDecision(''), false);
    // `prompt_id` is the per-turn key CTM holds; `turn_id` is accepted as the same thing spelled
    // differently, and both are bounded to the ledger's own 200-character id bound.
    assert.equal(planner.holdoutTurnId({ prompt_id: 'p-1', turn_id: 't-1' }), 'p-1');
    assert.equal(planner.holdoutTurnId({ turn_id: 't-1' }), 't-1');
    assert.equal(planner.holdoutTurnId({ prompt_id: 'x'.repeat(500) }).length, planner.MAX_HOLDOUT_TURN_ID_CHARS);
  });

  it('a planned turn is DELIVERED as planned — no shadow_ids key at all, for any turn id', async () => {
    const { deps, counts } = makeDeps({
      planComplete: async () => planJson({ need_memory: true, queries: ['alpha beta'] }),
      local: (args) => localRecall(args && args.queries ? ['r-note-1', 'r-note-2'] : ['lexical-note']),
    });
    const out = await recall(deps, { prompt_id: 'turn-0' });
    assert.equal(counts.local, 2, 'the lexical leg and the R leg both ran — only the DELIVERY differs now');
    assert.equal(out.observation.plan_outcome, 'planned');
    assert.equal('shadow_ids' in out, false, 'the holdout is retired, so no shadow_ids key is ever set');
    assert.deepEqual(out.notes.map((entry) => entry.id), ['r-note-1', 'r-note-2'], 'the R leg is what was delivered');
    assert.equal(out.included_ids.includes('r-note-1'), true, 'an R id IS a delivered id on a planned turn');
  });

  it('with the planner off a turn id changes nothing — no plan, no shadow_ids', async () => {
    const previous = process.env.MEMDA_MEMORY_PLANNER;
    try {
      process.env.MEMDA_MEMORY_PLANNER = '0';
      const { deps, counts } = makeDeps({
        planComplete: async () => planJson({ need_memory: true, queries: ['alpha'] }),
        local: () => localRecall(['lexical-note']),
      });
      const out = await recall(deps, { prompt_id: 'turn-0' });
      assert.equal(out.observation.plan_outcome, 'planner_off');
      assert.equal('shadow_ids' in out, false);
      assert.equal(counts.local, 1, 'only the lexical leg ran');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_PLANNER;
      else process.env.MEMDA_MEMORY_PLANNER = previous;
    }
  });

  it('shadow ids are at most 5 DISTINCT ids of at most 64 characters; a malformed one is dropped whole', () => {
    const recalled = {
      notes: [
        { id: 'a' }, { id: 'a' }, { id: 7 }, { id: null }, { id: 'b' },
        { id: 'x'.repeat(65) }, { id: 'c' }, { id: 'd' }, { id: 'e' }, { id: 'f' },
      ],
    };
    assert.deepEqual(planner.holdoutShadowIds(recalled), ['a', 'b', 'c', 'd', 'e']);
    assert.equal(planner.MAX_SHADOW_IDS, 5);
    assert.equal(planner.MAX_SHADOW_ID_CHARS, 64);
    assert.equal(planner.holdoutShadowIds({ notes: [] }), null);
    assert.equal(planner.holdoutShadowIds(null), null);
    assert.equal(planner.holdoutShadowIds({ notes: [{ id: 'x'.repeat(65) }] }), null);
    assert.equal(planner.holdoutShadowIds({ notes: [{ id: 'ok' }] }).length, 1);
  });

  it('the leg ctx helper is the ONE decision point executeRecall spreads', () => {
    assert.equal(planner.holdoutLegContext({ prompt_id: 'p-1' }).holdout, false, 'rate 0 ⇒ never a holdout');
    assert.equal(planner.holdoutLegContext({ prompt_id: 'p-1' }).holdout, planner.holdoutDecision('p-1'));
    assert.equal(planner.holdoutLegContext({ prompt_id: 'p-1' }).holdoutIds, planner.holdoutShadowIds);
    assert.equal(planner.holdoutLegContext({}).holdout, false);
  });
});

// ── the per-note verifier ────────────────────────────────────────────────────
// The per-note verifier at the ONE call site: `executeRecall` verifies the candidates BEFORE the brief
// renders them, on the AUTOMATIC surface only, through the `deps.verifyComplete` seam (exactly as the
// planner uses `deps.planComplete`). The seam is what these cases inject; no provider is ever reached.
describe('the per-note verifier before render', () => {
  const candidate = (id, summary) => ({ ...note(id), summary });
  const threeCandidates = () => ['n-1', 'n-2', 'n-3'];
  const localThree = () => ({
    status: 'ok',
    notes: threeCandidates().map((id) => candidate(id, `summary of ${id}`)),
    diagnostics: [],
    observation: null,
  });
  // The verifier's answer is POSITIONAL — `{"labels":[…]}` — one label per shown note,
  // in display order (the order `localThree` built the candidates, so labels[i] is `threeCandidates()[i]`).
  const verifierAnswer = (labels) => ({ content: JSON.stringify({ labels }) });
  const keeper = (keep) => async (options) => {
    keeper.seen.push(options);
    return verifierAnswer(threeCandidates().map((id) => (keep.includes(id) ? 'relevant' : 'irrelevant')));
  };
  keeper.seen = [];

  it('with 3 candidates the kept note is what renders and the other two become shadow ids', async () => {
    keeper.seen = [];
    const { deps, counts } = makeDeps({ local: localThree, verifyComplete: keeper(['n-2']) });
    const out = await recall(deps, { context_tail: 'user: earlier turn' });
    assert.equal(counts.local, 1, 'the verifier adds no recall leg of its own');
    assert.deepEqual(out.included_ids, ['n-2'], 'exactly the note the verifier named is delivered');
    assert.equal(out.prompt_context, 'NOTE:n-2');
    assert.deepEqual(out.notes.map((entry) => entry.id), ['n-2']);
    assert.deepEqual(out.shadow_ids, ['n-1', 'n-3'], 'the withheld candidates are still judged');
    assert.equal(out.status, 'ok');
    assert.equal(keeper.seen.length, 1, 'one bounded call per verified turn');
    assert.equal(keeper.seen[0].task, 'memory-verifier');
    assert.equal(keeper.seen[0].temperature, 0);
    assert.equal(keeper.seen[0].messages[0].content.includes('[1] - [n-1 r1] preference: summary of n-1'), true,
      'the call sees the delivered record, not the raw knowledge text');
  });

  it('with 0 kept, the turn is empty, says verifier_withheld, and every id is a shadow id', async () => {
    const { deps } = makeDeps({ local: localThree, verifyComplete: keeper([]) });
    const out = await recall(deps, {});
    assert.equal(out.status, 'empty');
    assert.equal(out.prompt_context, '');
    assert.equal(out.reason, 'verifier_withheld');
    assert.deepEqual(out.notes, []);
    assert.deepEqual(out.included_ids, []);
    assert.deepEqual(out.shadow_ids, ['n-1', 'n-2', 'n-3']);
  });

  it('a FAILING verifier is fail-closed — nothing renders, nothing is lost unjudged', async () => {
    const { deps } = makeDeps({
      local: localThree,
      verifyComplete: async () => { throw new Error('provider down'); },
    });
    const out = await recall(deps, {});
    assert.equal(out.status, 'empty');
    assert.equal(out.reason, 'verifier_withheld');
    assert.deepEqual(out.shadow_ids, ['n-1', 'n-2', 'n-3']);
  });

  it('MEMDA_MEMORY_VERIFIER=0 renders today\'s result and never calls the seam', async () => {
    const previous = process.env.MEMDA_MEMORY_VERIFIER;
    try {
      process.env.MEMDA_MEMORY_VERIFIER = '0';
      keeper.seen = [];
      const { deps } = makeDeps({ local: localThree, verifyComplete: keeper(['n-2']) });
      const out = await recall(deps, {});
      assert.deepEqual(out.notes.map((entry) => entry.id), threeCandidates());
      assert.equal('shadow_ids' in out, false, 'nothing was withheld, so no shadow ids are written');
      assert.equal(keeper.seen.length, 0, 'the flag off makes no call at all');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_MEMORY_VERIFIER;
      else process.env.MEMDA_MEMORY_VERIFIER = previous;
    }
  });

  it('the explicit surface is never verified — the caller gets every candidate, byte for byte', async () => {
    keeper.seen = [];
    const { deps } = makeDeps({ local: localThree, verifyComplete: keeper([]) });
    const out = await recall(deps, {}, 'explicit');
    assert.deepEqual(out.notes.map((entry) => entry.id), threeCandidates());
    assert.equal(out.prompt_context, 'NOTE:n-1\nNOTE:n-2\nNOTE:n-3');
    assert.equal('shadow_ids' in out, false);
    assert.equal(keeper.seen.length, 0, 'an explicit caller is never verified');
  });

  it('a turn with no candidate never calls the verifier (and keeps its own empty reason)', async () => {
    keeper.seen = [];
    const { deps } = makeDeps({ local: () => localRecall([]), verifyComplete: keeper([]) });
    const out = await recall(deps, {});
    assert.equal(keeper.seen.length, 0, 'nothing to judge, nothing to call');
    assert.equal('shadow_ids' in out, false);
    assert.equal(out.status, 'empty');
  });
});

// ── The fallback-error runtime event ─────────────────────────────────────────
// A planner FALLBACK ERROR is NAMED where the plan result is consumed: `executeRecall` writes ONE
// Memda runtime event through the dep bundle's own `brainWrite` seam, which lands on
// `brain.appendRuntimeEvent`. There is deliberately NO CTM schema change (`provenance_json` is a
// per-note array and a new column would pull in the migration/installer registries), so the
// runtime-event ledger is the code's home. The write lands on a REAL cloned brain here and the row is
// read back through `brain.listRuntimeEvents` — the same reader a monitor would use.
describe('a planner fallback_error writes one runtime event, a timeout writes none', () => {
  let testDir = null;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fallback-event-'));
    cloneDb(testDir);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  // The NAMED failure: an error the ROUTE threw — its own class is the code (the observed failure shape).
  const abortErrorSeam = async () => {
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    throw error;
  };

  // Runs one automatic recall through the bundle's REAL `brainWrite`, capturing each call's promise so
  // the assertion never races the fire-and-forget write.
  async function recallCapturing(planComplete, local = null) {
    const writes = [];
    const { deps } = makeDeps({ planComplete, local });
    deps.brainWrite = (method, ...args) => {
      const promise = brainWrite(method, ...args);
      writes.push({ method, event: args[0], promise });
      return promise;
    };
    const out = await recall(deps, { query: 'which indentation style do I prefer' });
    await Promise.all(writes.map((write) => Promise.resolve(write.promise).catch(() => { /* asserted below */ })));
    return { out, writes };
  }

  // The row reader a monitor would use. Cases compare the count BEFORE and AFTER their own recall, so
  // the block is order-independent on the one shared cloned brain.
  const fallbackRows = () => brain.listRuntimeEvents({ event_type: 'planner_fallback_error' });

  it('one fallback_error writes exactly one runtime event, status = the plan error code', async () => {
    const before = fallbackRows().length;
    const { out, writes } = await recallCapturing(abortErrorSeam);
    assert.equal(out.observation.plan_outcome, 'fallback_error', 'the recall still reports the failure');
    assert.equal(writes.length, 1, 'exactly one write, and only for the fallback_error outcome');
    assert.equal(writes[0].method, 'appendRuntimeEvent');
    const event = writes[0].event;
    // The exact key set IS the privacy contract: a runtime_events row has no summary/metrics column,
    // so nothing but these five bounded fields can ride it.
    assert.deepEqual(Object.keys(event).sort(), ['duration_ms', 'event_type', 'session_id', 'source', 'status']);
    assert.equal(event.source, 'memda.memory-planner');
    assert.equal(event.event_type, 'planner_fallback_error');
    assert.equal(event.status, 'AbortError', 'status is the plan error code, never free text');
    assert.equal(event.session_id, SESSION, 'the CTM session id rides when one is at hand');
    assert.equal(Number.isInteger(event.duration_ms) && event.duration_ms >= 0, true);

    const rows = fallbackRows();
    assert.equal(rows.length, before + 1, 'exactly one row is readable back through the ordinary reader');
    assert.equal(rows[0].status, 'AbortError');
    assert.equal(rows[0].source, 'memda.memory-planner');
    assert.equal(rows[0].session_id, SESSION, 'and it names the machine-instance session, not a note');
  });

  it('the event echoes neither the query nor the exception message', async () => {
    const { writes } = await recallCapturing(abortErrorSeam);
    const serialised = JSON.stringify(writes[0].event);
    assert.equal(serialised.includes('indentation'), false, 'no query text is written');
    assert.equal(serialised.includes('aborted'), false, 'no exception message is written');
  });

  it('a genuine deadline (fallback_timeout) writes no runtime event at all', async (t) => {
    // Drive the planner's own self-bound timer directly, so the case proves the OUTCOME without a real
    // 3.35 s wait (tools/test-timing-lint.js), exactly as the meta-test above does.
    const timers = [];
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      const control = new AbortController();
      timers.push({ ms, abort: (reason) => control.abort(reason) });
      return control.signal;
    });
    const writes = [];
    const { deps } = makeDeps({ planComplete: () => new Promise(() => { /* still out at the deadline */ }) });
    deps.brainWrite = (method, ...args) => { const promise = brainWrite(method, ...args); writes.push({ method, promise }); return promise; };
    const before = fallbackRows().length;
    // The timer is armed a few microtasks in (`startMemoryPlan` runs after the scope resolution
    // awaits), so yield until it appears — never a wall-clock wait.
    const pending = recall(deps, { query: 'q' });
    for (let i = 0; i < 100 && timers.length === 0; i += 1) await Promise.resolve();
    assert.equal(timers.length > 0, true, 'the planner armed its own deadline timer');
    timers[0].abort(new Error('planner budget elapsed'));
    const out = await pending;
    assert.equal(out.observation.plan_outcome, 'fallback_timeout');
    assert.equal(writes.length, 0, 'the deliberate teardown is already named by the outcome — no row is written');
    assert.equal(fallbackRows().length, before, 'and the row count does not move');
  });

  it('a FAILED append is reported, never a throw — the recall result is unchanged', async () => {
    // The baseline writes a plain object row; the failing bundles must produce the SAME result object.
    const { deps: baselineDeps } = makeDeps({ planComplete: abortErrorSeam });
    baselineDeps.brainWrite = async () => ({ id: 'fixture-row' });
    const baseline = await recall(baselineDeps, { query: 'q' });

    for (const brainWriteImpl of [
      () => { throw new Error('no writable brain'); }, // synchronous refusal
      () => Promise.reject(Object.assign(new Error('owner refused'), { code: 'MEMDA_BRAIN_WRITE_UNAVAILABLE' })), // async refusal
    ]) {
      const { deps } = makeDeps({ planComplete: abortErrorSeam });
      deps.brainWrite = brainWriteImpl;
      const out = await recall(deps, { query: 'q' });
      assert.equal(out.observation.plan_outcome, 'fallback_error', 'the failure is still reported on the result');
      // `stripPlanFields` removes only the wall-clock `planner_ms` (and the plan literals it shares), so
      // the comparison is over every caller-visible field that is not a timing.
      assert.deepEqual(stripPlanFields(out), stripPlanFields(baseline), 'a failed append never changes the caller-visible recall result');
    }
  });
});

// owner-profile facts are verifier CANDIDATES on an OWNER personal-admin turn, never a block, and never
// for another role. The owner-profile candidate-pipeline cases live in owner-profile.test.js.
describe('owner-profile facts pass the planner and the per-note verifier', () => {
  const OWNER = 'Test User'; const HOME = '1 Example Street, Springfield'; const MOBILE = '555-0101';
  const ADMIN = 'fill in the form with my address and phone number';
  const ROWS = [['profile-adr', OWNER, 'home address', HOME], ['profile-tel', 'User personal info', 'has mobile number', MOBILE]];
  let dir = null;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-profile-inject-'));
    const local = cloneDb(dir); brain.setOwner('name', OWNER);
    const sql = `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id) VALUES (?, 'personal', ?, ?, ?, 0.9, '2026-10-16', '2026-10-16', 'active', NULL)`;
    for (const row of ROWS) local.prepare(sql).run(...row); // synthetic values only
  });
  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  const emptyLocal = () => ({ status: 'ok', notes: [], diagnostics: [], observation: null });
  const realBriefing = require('../context/agent-memory-briefing');
  // The verifier seam labels candidates BY POSITION; profile candidates are PREPENDED to the recalled notes.
  const seamByPosition = (labelFor = () => 'relevant') => async ({ messages }) => {
    const count = (((messages && messages[0] && messages[0].content) || '').match(/^\[\d+\]/gm) || []).length;
    return { content: JSON.stringify({ labels: Array.from({ length: count }, (_, i) => labelFor(i)) }) };
  };
  const depsFor = (verifyComplete, planComplete = async () => planJson({ need_memory: true, queries: ['alpha'] })) => {
    const { deps } = makeDeps({ planComplete, local: emptyLocal, verifyComplete });
    deps.briefing = { format: realBriefing.format };
    return deps;
  };
  const run = (role, query = ADMIN, surface = 'automatic', verifyComplete = seamByPosition()) =>
    recall(depsFor(verifyComplete), { query, ...(role === null ? {} : { session_role: role }) }, surface);
  it('lane, worker, other and a MISSING role render no profile; the explicit surface never does', async () => {
    for (const role of ['lane', 'worker', 'other', null]) {
      const out = await run(role);
      assert.equal(out.prompt_context.includes(HOME), false, `role=${role}`); assert.deepEqual(out.included_ids, [], `role=${role}`);
    }
    assert.equal((await run('owner', ADMIN, 'explicit')).prompt_context.includes(HOME), false);
  });
  it('an owner NON-admin prompt renders no profile', async () => {
    for (const prompt of ['fix the phone send menu', 'what is my writing style', 'review the address parser code'])
      assert.equal((await run('owner', prompt, 'automatic', seamByPosition(() => 'irrelevant'))).prompt_context.includes(HOME), false, prompt);
  });
  it('an unwired planner still offers the candidate (the planner is not required)', async () => {
    const out = await recall(depsFor(seamByPosition(), null), { query: ADMIN, session_role: 'owner' });
    assert.equal(out.observation.plan_outcome, 'planner_unavailable');
    assert.ok(out.prompt_context.includes(`adr.home: ${HOME}`), out.prompt_context);
  });
  it('MEMDA_INJECT_OWNER_PROFILE=0 renders no profile', async () => {
    const previous = process.env.MEMDA_INJECT_OWNER_PROFILE;
    try {
      process.env.MEMDA_INJECT_OWNER_PROFILE = '0';
      const out = await run('owner');
      assert.equal(out.prompt_context.includes(HOME), false); assert.deepEqual(out.included_ids, []);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_INJECT_OWNER_PROFILE; else process.env.MEMDA_INJECT_OWNER_PROFILE = previous;
    }
  });
  it('no profile value reaches a console line (and the fixture really rendered one)', async () => {
    const seen = []; const originals = ['log', 'info', 'warn', 'error', 'debug'].map((level) => [level, console[level]]);
    for (const [level] of originals) console[level] = (...parts) => seen.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
    let rendered = ''; try { rendered = (await run('owner')).prompt_context; } finally { for (const [level, fn] of originals) console[level] = fn; }
    assert.ok(rendered.includes(HOME), 'the value WAS delivered, so the log assertion is not vacuous');
    assert.equal(seen.join('\n').includes(HOME) || seen.join('\n').includes(MOBILE), false, seen.join('\n'));
  });
});
