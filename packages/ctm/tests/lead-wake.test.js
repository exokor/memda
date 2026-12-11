'use strict';

//
// Claude Code moves a long `memda_worker_wait` by a Claude lead to the background after 120 s, and
// most async completions arrive as `woke_on:"timeout"` — the lead replays context to learn nothing.
// This change armed a worker-watch hook; it tells a lead that HAS it to end its turn instead of parking,
// and removes the two remaining no-fact wakes (a repeat Stop nudge per tool epoch, and a Codex
// wait silently shortened).
//
// Every test below uses FAKE deps: `hookStatus`/`port`/`now` are injected, and `getSession` is a
// plain function. No real hook file, no real CTM session, no live worker -- and no route dispatch:
// a file in the UNIT tier that reaches for the api-router classifies as integration
// (tools/tier-placement-lint.js), so the HTTP half of this lives with the route's own integration
// coverage (tests-integration/api-sessions-delegate.test.js).

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');

const leadWake = require('../lib/session-create/lead-wake');
const notices = require('../lib/session-create/worker-notices');
const { waitNextStep } = require('../lib/worker-failure-classify');

const {
  leadWakeMode, callerLeadWake, leadHarnessType, capWaitMsForLead, waitWakeMode,
  codexWaitCarryOver, leadNextStep, LEAD_NEXT_STEP, NON_TERMINAL_WAKES,
  CODEX_LEAD_WAIT_CAP_MS, HOOK_CACHE_TTL_MS, workerWatchInstalled,
} = leadWake;

const LEAD_ID = 'lead-ctm-1';
const PORT = 3456;

// A hookStatus reader whose plan carries the `worker-watch` row: `missing` empty = installed.
const statusInstalled = () => ({ state: 'ok', missing: [], extra: [], filePath: '/home/example/.claude/settings.json' });
// ...and one whose plan is missing it (drifted / never installed / installed for another port).
const statusMissing = () => ({
  state: 'drifted',
  missing: [{ kind: 'Stop', matcher: '', command: 'ctm-hook', timeout: 15, route: 'worker-watch' }],
  extra: [],
  filePath: '/home/example/.claude/settings.json',
});

// The caller harness reader: a live session of `type` (CtmSession.type) plus an injectable
// agent-sessions row, exactly the two reads lib/session-create/lead-wake.js performs.
const claudeDeps = (extra = {}) => ({ getSession: (id) => (String(id) === LEAD_ID ? { type: 'claude-code' } : null), ...extra });
const codexDeps = (extra = {}) => ({ getSession: (id) => (String(id) === LEAD_ID ? { type: 'codex' } : null), ...extra });

describe('leadWakeMode: only a Claude lead whose machine has the worker-watch row gets "hook"', () => {
  test('claude + the planned worker-watch row installed -> hook', () => {
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusInstalled, port: PORT })), 'hook');
  });

  test('claude + a missing worker-watch row -> wait', () => {
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing, port: PORT })), 'wait');
  });

  test('claude + a row installed for ANOTHER port -> wait (the plan-equality key fails here)', () => {
    const hookStatus = (agent, port) => (port === PORT ? { missing: [] } : statusMissing());
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus, port: PORT })), 'hook');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus, port: 3457 })), 'wait');
  });

  test('codex -> wait even with the worker-watch row installed', () => {
    assert.equal(leadWakeMode(LEAD_ID, codexDeps({ hookStatus: statusInstalled, port: PORT })), 'wait');
  });

  test('unknown harness (no live session, no agent-sessions row) -> wait', () => {
    assert.equal(leadWakeMode(LEAD_ID, { getSession: () => null, dbModule: {}, hookStatus: statusInstalled, port: PORT }), 'wait');
    assert.equal(leadWakeMode('', { getSession: () => null, hookStatus: statusInstalled, port: PORT }), 'wait');
  });

  test('the harness also resolves from the agent_sessions row (provider) when the session map is silent', () => {
    const deps = { getSession: () => null, dbModule: { getAgentSessionByCtmId: () => ({ provider: 'claude-code' }) }, hookStatus: statusInstalled, port: PORT };
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(leadWakeMode(LEAD_ID, { ...deps, dbModule: { getAgentSessionByCtmId: () => ({ provider: 'codex' }) } }), 'wait');
  });

  test('the LIVE session type wins over the stored row', () => {
    const deps = { getSession: () => ({ type: 'claude-code' }), dbModule: { getAgentSessionByCtmId: () => ({ provider: 'codex' }) }, hookStatus: statusInstalled, port: PORT };
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
  });

  test('hookStatus throwing -> wait (fail safe: a lead told to end its turn must have a hook)', () => {
    const hookStatus = () => { throw new Error('settings.json unreadable'); };
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus, port: PORT })), 'wait');
  });

  test('an unreadable hook status (no `missing` array at all) is not evidence -> wait', () => {
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: () => undefined, port: PORT })), 'wait');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: () => ({ state: 'ok' }), port: PORT })), 'wait');
  });

  test('an unreadable session map falls through to the row, then to wait -- never a throw', () => {
    const deps = {
      getSession: () => { throw new Error('session map closed'); },
      dbModule: { getAgentSessionByCtmId: () => { throw new Error('db closed'); } },
      hookStatus: statusInstalled, port: PORT,
    };
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('the hook answer is cached for HOOK_CACHE_TTL_MS (one settings read per window)', () => {
    let reads = 0;
    let clock = 1_000;
    const hookStatus = () => { reads += 1; return { missing: [] }; };
    const deps = claudeDeps({ hookStatus, port: PORT, now: () => clock });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 1, 'the second call inside the window is served from the cache');
    clock += HOOK_CACHE_TTL_MS - 1;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 1, 'still inside the window');
    clock += 2;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 2, 'the window expired -> one fresh read');
  });

  test('a drifted hook is re-read (the cache stores the answer, not "true")', () => {
    let installed = true;
    const hookStatus = () => (installed ? { missing: [] } : statusMissing());
    const deps = claudeDeps({ hookStatus, port: PORT, now: () => 5_000 });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    installed = false;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook', 'cached until the TTL expires');
    deps.now = () => 5_000 + HOOK_CACHE_TTL_MS;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('two different hook readers never share a cache entry', () => {
    const a = () => ({ missing: [] });
    const b = () => statusMissing();
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: a, port: PORT })), 'hook');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: b, port: PORT })), 'wait');
  });

  test('workerWatchInstalled reads the hookStatus shape: installed = no `missing` row on that route', () => {
    assert.equal(workerWatchInstalled({ missing: [], extra: [] }), true);
    assert.equal(workerWatchInstalled({ missing: [{ route: 'worker-watch' }] }), false);
    assert.equal(workerWatchInstalled({ missing: [{ route: 'status-hook' }] }), true);
    assert.equal(workerWatchInstalled(undefined), false);
  });

  test('leadNextStep picks the two texts (hook = end your turn; wait = today\'s text)', () => {
    assert.equal(leadNextStep('hook'), LEAD_NEXT_STEP.hook);
    assert.equal(leadNextStep('wait'), LEAD_NEXT_STEP.wait);
    assert.equal(leadNextStep(undefined), LEAD_NEXT_STEP.wait, 'anything unknown reads the wait text');
    assert.match(LEAD_NEXT_STEP.hook, /^End your turn now; CTM wakes you once when the worker finishes, fails or asks a question\. Do not call memda_worker_wait to park\.$/);
  });
});

describe('the moved harness read and Codex cap keep their behaviour', () => {
  test('leadHarnessType: live type, then row provider, then "" (unknown never reads as Claude)', () => {
    assert.equal(leadHarnessType(LEAD_ID, claudeDeps()), 'claude');
    assert.equal(leadHarnessType(LEAD_ID, codexDeps()), 'codex');
    assert.equal(leadHarnessType(LEAD_ID, { getSession: () => null, dbModule: { getAgentSessionByCtmId: () => ({ provider: 'claude-code' }) } }), 'claude');
    assert.equal(leadHarnessType(LEAD_ID, { getSession: () => null, dbModule: {} }), '');
    assert.equal(leadHarnessType('', claudeDeps()), '');
  });

  test('capWaitMsForLead caps a Codex caller at 280 s and leaves every other caller alone', () => {
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, codexDeps()), CODEX_LEAD_WAIT_CAP_MS);
    assert.equal(capWaitMsForLead(60_000, LEAD_ID, codexDeps()), 60_000, 'shorter waits are untouched');
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, claudeDeps()), 900_000, 'the Claude cap is unchanged');
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, { getSession: () => null, dbModule: {} }), 900_000, 'an unknown harness is never silently capped');
  });

  test('NON_TERMINAL_WAKES is exactly the no-fact set', () => {
    assert.deepEqual([...NON_TERMINAL_WAKES], ['timeout', 'generation', 'advisory']);
  });
});

describe('a terminal type is not an agent answer', () => {
  // A `lead-wake-decided` row can name a branch for a lane whose live session `type` is `'pty'`
  // and whose `agent_sessions.provider` is `'claude'`: the harness is
  // the first AGENT type found -- `normalizeAgentType(live.type)` when that is non-null and not
  // `'shell'`, else `normalizeAgentType(agent_sessions.provider)`, else `''`.
  //
  // The two reads the harness performs: the live session map, then the agent_sessions row through
  // `getAgentSessionByCtmId`. `reads.n` counts the row reads, so the test can assert the row was NOT read.
  const harnessDeps = ({ liveType, provider, withRow = true } = {}) => {
    const reads = { n: 0 };
    const dbModule = withRow
      ? { getAgentSessionByCtmId: () => { reads.n += 1; return provider == null ? null : { provider }; } }
      : {};
    return {
      reads,
      deps: {
        getSession: (id) => (String(id) === LEAD_ID && liveType != null ? { type: liveType } : null),
        dbModule,
      },
    };
  };

  test('live type "pty" + agent row provider "claude" => "claude"', () => {
    const { deps, reads } = harnessDeps({ liveType: 'pty', provider: 'claude' });
    assert.equal(leadHarnessType(LEAD_ID, deps), 'claude');
    assert.equal(reads.n, 1, 'a terminal live type falls through to the agent_sessions row');
  });

  test('live "shell" + provider "codex" => "codex", and the wait is capped', () => {
    const { deps } = harnessDeps({ liveType: 'shell', provider: 'codex' });
    assert.equal(leadHarnessType(LEAD_ID, deps), 'codex');
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, deps), CODEX_LEAD_WAIT_CAP_MS);
  });

  test('live "claude" answers without reading the agent row', () => {
    const { deps, reads } = harnessDeps({ liveType: 'claude', provider: 'codex' });
    assert.equal(leadHarnessType(LEAD_ID, deps), 'claude');
    assert.equal(reads.n, 0, 'the live agent type wins and the row is never read');
  });

  test('live "pty" with no agent row => "" (unknown never reads as Claude)', () => {
    assert.equal(leadHarnessType(LEAD_ID, harnessDeps({ liveType: 'pty' }).deps), '', 'a null row');
    assert.equal(leadHarnessType(LEAD_ID, harnessDeps({ liveType: 'pty', withRow: false }).deps), '', 'no reader at all');
    assert.equal(leadHarnessType(LEAD_ID, harnessDeps({ liveType: 'shell' }).deps), '', 'shell is terminal too');
    assert.equal(leadHarnessType(LEAD_ID, harnessDeps({ liveType: 'terminal', provider: 'claude' }).deps), 'claude', 'any unmapped type falls through');
  });

  test('a provider string that is not an agent name keeps today\'s behaviour (returned raw)', () => {
    assert.equal(leadHarnessType(LEAD_ID, harnessDeps({ liveType: null, provider: 'terminal' }).deps), 'terminal');
  });
});

describe('a non-terminal wake for a hook-mode lead says end your turn', () => {
  const hooked = claudeDeps({ hookStatus: statusInstalled, port: PORT });

  test('hook-mode: the wait text ends the turn instead of parking again', () => {
    assert.equal(
      waitNextStep({ workerId: 'w-1', status: 'working', leadWake: 'hook' }),
      'Worker w-1 is still working. End your turn; CTM wakes you when a worker finishes.',
    );
  });

  test('wait-mode (the default) keeps today\'s text byte-for-byte', () => {
    const today = 'Worker w-1 is still working. Call memda_worker_wait again to keep waiting -- ending your turn with no wait in flight leaves you idle until your user types -- or memda_stop_worker if you no longer need it.';
    assert.equal(waitNextStep({ workerId: 'w-1', status: 'working' }), today);
    assert.equal(waitNextStep({ workerId: 'w-1', status: 'working', leadWake: 'wait' }), today);
    assert.equal(waitNextStep({}), null, 'no worker named -> no text');
  });

  test('waitWakeMode: only a no-fact wake can report the hook mode', () => {
    assert.equal(waitWakeMode(LEAD_ID, 'timeout', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'advisory', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'generation', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'terminal', hooked), 'wait', 'a terminal wake is itself the fact');
    assert.equal(waitWakeMode(LEAD_ID, 'user_input', hooked), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'job_terminal', hooked), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'timeout', claudeDeps({ hookStatus: statusMissing, port: PORT })), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'timeout', codexDeps({ hookStatus: statusInstalled, port: PORT })), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'timeout'), 'wait', 'no deps -> no harness evidence -> wait');
  });
});

describe('Codex budget carry-over', () => {
  test('wait_ms 900000 on a Codex lead hands back requested - waited', () => {
    const carry = codexWaitCarryOver({
      leadCtmSessionId: LEAD_ID, requestedMs: 900_000, segmentMs: CODEX_LEAD_WAIT_CAP_MS,
      waitedMs: CODEX_LEAD_WAIT_CAP_MS, wokeOn: 'timeout', deps: codexDeps(),
    });
    assert.deepEqual(carry, {
      remaining_ms: 620_000,
      lead_next_step: 'Call memda_worker_wait again with wait_ms=620000',
    });
  });

  test('it is the caller\'s OWN budget, measured against what the segment really waited', () => {
    const carry = codexWaitCarryOver({
      leadCtmSessionId: LEAD_ID, requestedMs: 900_000, segmentMs: CODEX_LEAD_WAIT_CAP_MS, waitedMs: 279_000, wokeOn: 'timeout', deps: codexDeps(),
    });
    assert.equal(carry.remaining_ms, 621_000);
  });

  test('nothing to carry: a fact arrived, the request was never capped, or the budget is spent', () => {
    const base = { leadCtmSessionId: LEAD_ID, requestedMs: 900_000, segmentMs: CODEX_LEAD_WAIT_CAP_MS, waitedMs: 280_000, deps: codexDeps() };
    assert.equal(codexWaitCarryOver({ ...base, wokeOn: 'terminal' }), null);
    assert.equal(codexWaitCarryOver({ ...base, wokeOn: 'job_terminal' }), null);
    assert.equal(codexWaitCarryOver({ ...base, requestedMs: 240_000, wokeOn: 'timeout' }), null, 'the segment was not capped');
    assert.equal(codexWaitCarryOver({ ...base, waitedMs: 900_000, wokeOn: 'timeout' }), null, 'nothing left to hand back');
  });

  test('the Claude cap is untouched: a Claude lead gets no carry-over', () => {
    const deps = claudeDeps({ hookStatus: statusInstalled, port: PORT });
    assert.equal(codexWaitCarryOver({ leadCtmSessionId: LEAD_ID, requestedMs: 900_000, segmentMs: CODEX_LEAD_WAIT_CAP_MS, waitedMs: 280_000, wokeOn: 'timeout', deps }), null);
  });
});

describe('the Stop nudge fires once per (worker, generation) live set', () => {
  const liveReceipt = (workerId, generation, parent = LEAD_ID) => ({
    kind: 'started', worker_id: workerId, parent_ctm_session_id: parent, generation, receipt_id: `r-${workerId}-${generation}`, at_ms: 1,
  });
  // The route's own "a nudge is possible" state: a Stop hook with no background task and no cron.
  const stopOpts = (extra = {}) => ({ backgroundTasks: [], sessionCrons: [], ...extra });

  // No module-top-level state. The nudge set is process memory, so each test starts clean.
  const fresh = () => { notices._resetForTest(); };

  test('two Stops during one worker generation -> one nudge', () => {
    fresh();
    notices.markWorkerLive(liveReceipt('w-1', 1));
    const first = notices.stopNudge(LEAD_ID, stopOpts());
    assert.ok(first && first.text.includes('w-1'), 'the first Stop is nudged');
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts()), null, 'the same live set is never nudged twice');
    // A tool call is not a new fact: the epoch counter no longer re-arms the nudge.
    notices.noteLeadToolUse(LEAD_ID);
    notices.noteLeadToolUse(LEAD_ID);
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts()), null);
  });

  test('a resumed worker (a new generation) is a new fact -> one more nudge', () => {
    fresh();
    notices.markWorkerLive(liveReceipt('w-1', 1));
    assert.ok(notices.stopNudge(LEAD_ID, stopOpts()));
    notices.enqueueNotice({ kind: 'terminal', worker_id: 'w-1', parent_ctm_session_id: LEAD_ID, generation: 1, receipt_id: 't-w-1-1', at_ms: 2 });
    notices.markWorkerLive(liveReceipt('w-1', 2));
    assert.ok(notices.stopNudge(LEAD_ID, stopOpts()), 'generation 2 nudges once');
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts()), null);
  });

  test('a second worker joining the set re-arms exactly one nudge', () => {
    fresh();
    notices.markWorkerLive(liveReceipt('w-1', 1));
    assert.ok(notices.stopNudge(LEAD_ID, stopOpts()));
    notices.markWorkerLive(liveReceipt('w-2', 1));
    const second = notices.stopNudge(LEAD_ID, stopOpts());
    assert.ok(second);
    assert.deepEqual(second.workers, ['w-1', 'w-2']);
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts()), null);
  });

  test('a hook-mode lead is never nudged (the worker-watch hook owns that wake)', () => {
    fresh();
    notices.markWorkerLive(liveReceipt('w-1', 1));
    const hookDeps = claudeDeps({ hookStatus: statusInstalled, port: PORT });
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts({ wakeDeps: hookDeps })), null);
    // ...and the nudge it skipped is not consumed: a wait-mode Stop still gets it.
    assert.ok(notices.stopNudge(LEAD_ID, stopOpts({ wakeDeps: codexDeps({ hookStatus: statusInstalled, port: PORT }) })));
  });

  test('the older reasons still return null: nothing live, a running task, a cron, an absent field', () => {
    fresh();
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts()), null, 'no live worker');
    notices.markWorkerLive(liveReceipt('w-1', 1));
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts({ backgroundTasks: [{ status: 'running' }] })), null);
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts({ sessionCrons: [{}] })), null);
    assert.equal(notices.stopNudge(LEAD_ID, stopOpts({ backgroundTasks: null })), null, 'an unknown field fails open');
    assert.equal(notices.stopNudge('', stopOpts()), null);
    assert.ok(notices.stopNudge(LEAD_ID, stopOpts()));
  });

  test('nudgeSetKey is order-independent and generation-sensitive', () => {
    assert.equal(
      notices.nudgeSetKey([{ worker_id: 'b', generation: 2 }, { worker_id: 'a', generation: 1 }]),
      notices.nudgeSetKey([{ worker_id: 'a', generation: 1 }, { worker_id: 'b', generation: 2 }]),
    );
    assert.notEqual(notices.nudgeSetKey([{ worker_id: 'a', generation: 1 }]), notices.nudgeSetKey([{ worker_id: 'a', generation: 2 }]));
  });
});

describe('callerLeadWake never throws and never promises a wake it cannot prove', () => {
  test('an unreadable resolver reads wait', () => {
    assert.equal(callerLeadWake('thread-1', { delegateWorker: { resolveParentCtmSessionId: () => { throw new Error('core db closed'); } } }), 'wait');
  });

  test('a resolver that finds no owner reads wait', () => {
    const deps = { delegateWorker: { resolveParentCtmSessionId: () => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' }) }, hookStatus: statusInstalled, port: PORT };
    assert.equal(callerLeadWake('thread-1', deps), 'wait');
  });

  test('a live Claude caller with the hook installed reads hook', () => {
    const deps = {
      delegateWorker: { resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_ID, parent_resolution: 'live' }) },
      ...claudeDeps({ hookStatus: statusInstalled, port: PORT }),
    };
    assert.equal(callerLeadWake('thread-1', deps), 'hook');
  });
});

