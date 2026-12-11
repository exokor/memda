'use strict';
const S = require('../state');
const pcontinuationFixture = require('../parts/01-continuation-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const RETRY_LIMIT_429_TEXT = 'exceeded retry limit, last status: 429 Too Many Requests';
const RECONNECTING_1_5 = 'Reconnecting... 1/5 (stream disconnected before completion: The provider could not complete the request.)';



S.CASES = [
  // --- report_ready overrides everything, for both agents (2 rows) ---
  {
    name: 'report present overrides a terminal error + non-zero exit (claude) -> report_ready',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'error_429', exitCode: 1, reportPresent: true }),
    expect: { status: 'report_ready' },
  },
  {
    name: 'report present overrides a terminal error + non-zero exit (codex) -> report_ready',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'error_429', exitCode: 1, reportPresent: true }),
    expect: { status: 'report_ready' },
  },

  // --- full cross: agent x terminal signal (ok/error_429/none) x exit code (0/1/null), report absent (18 rows) ---
  { name: 'claude ok, exit 0 -> exited', setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'ok', exitCode: 0 }), expect: { status: 'exited' } },
  { name: 'claude ok, exit 1 -> exited (terminal ok wins)', setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'ok', exitCode: 1 }), expect: { status: 'exited' } },
  // `exitCode: null` leaves NO exit stamp on
  // the session, so S.workerProcessExited is false and the process is ALIVE -- the turn counter's
  // terminal `result` is a turn fact, never a worker verdict. The row falls through to the activity
  // branch exactly as it does with no terminal at all ('working'), instead of reading the old 'exited'.
  { name: 'claude ok, exit null -> working (live process: a turn-end result is not an exit)', setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'ok', exitCode: null }), expect: { status: 'working' } },
  {
    // Claude's own grammar has only two non-success `result` subtypes (error_max_turns,
    // error_during_execution) and both are unconditionally 'terminal' -- Claude
    // exhausts 429 retries internally (visible mid-stream only as api_retry/throttled) and
    // only ever reports a final `result` once it has fully given up, which CTM treats as
    // terminal regardless of the underlying cause baked into the message text.
    name: 'claude error_during_execution (429 in message text), exit 0 -> failed, terminal (execution error wins)',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'error_429', exitCode: 0 }),
    expect: { status: 'failed', failure: { source: 'stream', class: 'terminal', http_status: 429, code: 'error_during_execution' } },
  },
  {
    name: 'claude error_during_execution (429 in message text), exit 1 -> failed, terminal',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'error_429', exitCode: 1 }),
    expect: { status: 'failed', failure: { source: 'stream', class: 'terminal', http_status: 429, code: 'error_during_execution' } },
  },
  {
    // Same rule for a FAILED turn -- with no exit stamp the process is alive, so the failed
    // `result` subtype is not the worker's verdict and no failure object is produced.
    name: 'claude error_during_execution (429 in message text), exit null -> working',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'error_429', exitCode: null }),
    expect: { status: 'working' },
  },
  { name: 'claude no terminal, exit 0 -> exited', setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: null, exitCode: 0 }), expect: { status: 'exited' } },
  {
    name: 'claude no terminal, exit 1 -> failed (exit-only reason)',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: null, exitCode: 1 }),
    expect: { status: 'failed', failure: { source: 'exit', class: 'transient', http_status: null } },
  },
  { name: 'claude no terminal, exit null, no activity -> starting', setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: null, exitCode: null }), expect: { status: 'starting' } },
  { name: 'codex ok, exit 0 -> exited', setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'ok', exitCode: 0 }), expect: { status: 'exited' } },
  { name: 'codex ok, exit 1 -> exited (terminal ok wins)', setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'ok', exitCode: 1 }), expect: { status: 'exited' } },
  { name: 'codex ok, exit null -> working (live process, exactly as the claude row above)', setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'ok', exitCode: null }), expect: { status: 'working' } },
  {
    // Feeding the Codex fixture yields turns >= ... status failed, class transient, http_status 429.
    name: 'codex error_429, exit 0 -> failed, transient 429 (terminal error wins)',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'error_429', exitCode: 0, activity: true }),
    expect: { status: 'failed', failure: { source: 'stream', class: 'transient', http_status: 429 }, message: RETRY_LIMIT_429_TEXT },
  },
  {
    name: 'codex error_429, exit 1 -> failed, transient 429',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'error_429', exitCode: 1 }),
    expect: { status: 'failed', failure: { source: 'stream', class: 'transient', http_status: 429 } },
  },
  {
    // A 429 turn.failed also arms the turn counter's throttle window (worker-turn-counter.js),
    // so a LIVE codex process reads 'throttled' here rather than the old terminal 'failed'.
    name: 'codex error_429, exit null -> throttled (live process, throttle window armed)',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: 'error_429', exitCode: null }),
    expect: { status: 'throttled' },
  },
  { name: 'codex no terminal, exit 0 -> exited', setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: null, exitCode: 0 }), expect: { status: 'exited' } },
  {
    name: 'codex no terminal, exit 1 -> failed (exit-only reason)',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: null, exitCode: 1 }),
    expect: { status: 'failed', failure: { source: 'exit', class: 'transient', http_status: null } },
  },
  { name: 'codex no terminal, exit null, no activity -> starting', setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: null, exitCode: null }), expect: { status: 'starting' } },

  // --- throttled: only Claude emits a mid-stream throttle signal (1 row) ---
  {
    // Claude fixture with system/api_retry error_status 429 -> throttled during the
    // retry window (no terminal event yet, process alive).
    name: 'claude mid-stream api_retry(429), alive, no terminal -> throttled',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: null, activity: true, throttle: true, exitCode: null }),
    expect: { status: 'throttled' },
  },

  // --- working: >=1 activity event, alive, no throttle, no terminal (2 rows, one per agent) ---
  {
    name: 'claude activity only, alive -> working',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: null, activity: true, exitCode: null }),
    expect: { status: 'working' },
  },
  {
    name: 'codex activity only (turn.started), alive -> working',
    setup: pcontinuationFixture.buildRow({ agent: 'codex', signal: null, activity: true, exitCode: null }),
    expect: { status: 'working' },
  },

  // --- Claude result subtype error_max_turns, exit 1 -> failed, class budget (resumable), code error_max_turns ---
  {
    name: 'claude error_max_turns, exit 1 -> failed, class budget, code error_max_turns',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'max_turns', exitCode: 1 }),
    expect: { status: 'failed', failure: { source: 'stream', class: 'budget', code: 'error_max_turns' } },
  },

  // --- budget stops are resumable and carry the budget; a real terminal stays non-resumable (2 rows) ---
  {
    name: 'claude error_max_turns, exit 1 -> failed, resumable, budget.kind error_max_turns',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'max_turns', exitCode: 1 }),
    expect: { status: 'failed', failure: { class: 'budget', resumable: true, budgetKind: 'error_max_turns' } },
  },
  {
    name: 'claude error_during_execution, exit 1 -> failed, terminal, not resumable, budget null',
    setup: pcontinuationFixture.buildRow({ agent: 'claude', signal: 'error_429', exitCode: 1 }),
    expect: { status: 'failed', failure: { class: 'terminal', resumable: false, budgetKind: null } },
  },
];

// Exactly 26 rows (the truth table is exhaustive): the original 24 plus the 2
// budget/terminal resumability rows (error_max_turns is now class 'budget').
test('the truth table has exactly 26 rows', () => {
  assert.equal(S.CASES.length, 26);
});

for (const { name, setup, expect } of S.CASES) {
  test(name, () => {
    pcontinuationFixture.withTempDataDir((dataDir) => {
      const id = crypto.randomUUID();
      const extra = setup(dataDir, id) || {};
      S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, ...extra }));
      const result = S.delegateWorker.getWorkerStatus(id);
      assert.equal(result.status, expect.status, name);
      if (expect.failure) {
        assert.ok(result.failure, `${name}: expected a failure object`);
        if ('source' in expect.failure) assert.equal(result.failure.source, expect.failure.source, name);
        if ('class' in expect.failure) assert.equal(result.failure.class, expect.failure.class, name);
        if ('http_status' in expect.failure) assert.equal(result.failure.http_status, expect.failure.http_status, name);
        if ('code' in expect.failure) assert.equal(result.failure.code, expect.failure.code, name);
        if ('resumable' in expect.failure) assert.equal(result.failure.resumable, expect.failure.resumable, name);
        if ('budgetKind' in expect.failure) assert.equal(result.failure.budget ? result.failure.budget.kind : null, expect.failure.budgetKind, name);
      } else {
        assert.equal(result.failure, null, `${name}: expected no failure object`);
      }
      if (expect.message) {
        assert.ok(result.failure && result.failure.message.includes(expect.message), name);
      }
    });
  });
}

// Full narrative: feeding the Codex worker's real stdout-equivalent stream (turn
// started -> an agent_message turn -> turn.failed on an upstream 429) yields turns >= 1,
// 'working' mid-stream, then terminal 'failed' with failure.http_status 429, class
// 'transient', message containing "429" -- the shape a Codex worker can show when it dies on an
// upstream 429 (before the fix, workers could run for minutes as "starting / turns 0" and die on
// 429 exposing only exitCode: 1).
test('codex worker stream narrative -> working with turns>=1, then failed/transient/429', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'codex' });
    observer.feed(pcontinuationFixture.jsonl({ type: 'turn.started' }));
    observer.feed(pcontinuationFixture.jsonl({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message' } }));

    const session = { _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    let result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'working');
    assert.ok(result.turns >= 1, 'turns must be >= 1 mid-stream');
    assert.equal(result.failure, null);

    observer.feed(pcontinuationFixture.jsonl({ type: 'turn.failed', error: { message: RETRY_LIMIT_429_TEXT } }));
    session._exitCode = 1;
    result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'failed');
    assert.ok(result.turns >= 1);
    assert.equal(result.failure.http_status, 429);
    assert.equal(result.failure.class, 'transient');
    assert.match(result.failure.message, /429/);
  });
});

// Codex emits each in-flight transport retry as a top-level `error` event whose message
// starts with "Reconnecting" (codex `exec --json` contract: `core/src/responses_retry.rs`
// formats "Reconnecting... {n}/{max}" and "Reconnecting... waiting for network"). The run
// normally continues and ends with `turn.completed`, so such a notice is ACTIVITY, never a
// terminal worker failure. A worker reported
// status:"failed"/class:"transient" with message "Reconnecting... 1/5 (...)"
// while still running; it finished report_ready moments later. Same rule as
// packages/agent/agent-runners/codex-events.js (`RECONNECTING_RE` / `isReconnectingNotice`).


test('a Codex "Reconnecting..." notice is activity, never a terminal failure', () => {
  let clock = 1_000;
  const observer = new S.WorkerStreamObserver({ agent: 'codex', now: () => (clock += 10) });
  observer.feed(pcontinuationFixture.jsonl({ type: 'turn.started' }));
  const before = observer.lastActivityAt;
  observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: RECONNECTING_1_5 }));
  assert.equal(observer.terminal, null);
  assert.ok(observer.lastActivityAt > before, 'a reconnect notice must count as activity');
});

test('a Reconnecting notice followed by turn.completed -> terminal ok', () => {
  const observer = new S.WorkerStreamObserver({ agent: 'codex' });
  observer.feed(pcontinuationFixture.jsonl({ type: 'turn.started' }));
  observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: RECONNECTING_1_5 }));
  observer.feed(pcontinuationFixture.jsonl({ type: 'turn.completed', usage: {} }));
  assert.equal(observer.terminal.ok, true);
});

test('a Reconnecting 429 tail is kept for a later turn.failed, and throttle still fires', () => {
  const observer = new S.WorkerStreamObserver({ agent: 'codex' });
  observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: 'Reconnecting... 5/5 (exceeded retry limit, last status: 429 Too Many Requests)' }));
  assert.equal(observer.terminal, null);
  assert.ok(observer.throttledAt > 0, 'a 429 carried by a reconnect notice is still a throttle signal');
  observer.feed(pcontinuationFixture.jsonl({ type: 'turn.failed', error: { message: 'exceeded retry limit' } }));
  assert.equal(observer.terminal.ok, false);
  assert.equal(observer.terminal.subtype, 'turn.failed');
  assert.ok(observer.throttledAt > 0);
});

test('a non-Reconnecting error event is still terminal (regression guard)', () => {
  const observer = new S.WorkerStreamObserver({ agent: 'codex' });
  observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: 'unexpected status 401 Unauthorized' }));
  assert.equal(observer.terminal.ok, false);
  assert.equal(observer.terminal.subtype, 'error');
  assert.match(observer.terminal.message, /401 Unauthorized/);
});

test('"Reconnecting... waiting for network" is also non-terminal', () => {
  const observer = new S.WorkerStreamObserver({ agent: 'codex' });
  observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: 'Reconnecting... waiting for network' }));
  assert.equal(observer.terminal, null);
});

// The damage shape: mid-run, the reconnecting notice made getWorkerStatus
// report status 'failed'/class 'transient' while the worker was still going. This pins that
// end-to-end derivation, not just observer.terminal.
test('a Codex worker mid-run with only a Reconnecting notice still reports working', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'codex' });
    observer.feed(pcontinuationFixture.jsonl({ type: 'turn.started' }));
    observer.feed(pcontinuationFixture.jsonl({ type: 'error', message: RECONNECTING_1_5 }));

    const session = { _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'working');
    assert.equal(result.failure, null);
  });
});

test('Claude plaintext missing-prompt startup diagnostic is retained as a terminal worker failure', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    const diagnostic = 'Error: Input must be provided either through stdin or as a prompt argument when using --print';
    observer.feed(`\u001b[31m${diagnostic}\u001b[0m\r\n`);

    assert.equal(observer.count, 0);
    assert.equal(observer.lastActivityAt, 0);
    assert.deepEqual(observer.terminal, {
      ok: false,
      message: 'Claude CLI could not start because the prompt input was missing.',
      http_status: null,
      subtype: 'error_during_execution',
      code: 'worker_prompt_missing',
    });

    const session = { _exitCode: 1, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'failed');
    assert.equal(result.failure.class, 'terminal');
    assert.equal(result.failure.http_status, null);
    assert.equal(result.failure.code, 'worker_prompt_missing');
    assert.equal(result.failure.message, 'Claude CLI could not start because the prompt input was missing.');
  });
});

test('unrelated plaintext CLI output remains ignored by the worker observer', () => {
  const observer = new S.WorkerStreamObserver({ agent: 'claude' });
  observer.feed('Claude Code starting normally\r\n');
  assert.equal(observer.count, 0);
  assert.equal(observer.lastActivityAt, 0);
  assert.equal(observer.terminal, null);
});

// The 60s THROTTLED_WINDOW_MS cutover has
// an ONSET (a fresh throttle signal -> 'throttled') and an EXPIRY (once 60s pass with no
// new activity/terminal signal, 'throttled' must fall back to 'working') -- only the onset
// had a test before. getWorkerStatus takes an injectable `now` (default Date.now, same
// pattern as WorkerStreamObserver's own `now`) so this asserts the expiry with a fake clock
// instead of a real 60s sleep.
test('throttled -> working: the 60s window expires without a real sleep (injectable now)', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    let fakeNow = 1_700_000_000_000;
    const observer = new S.WorkerStreamObserver({ agent: 'claude', now: () => fakeNow });
    observer.feed(pcontinuationFixture.jsonl({ type: 'assistant', message: { id: 'msg_1' } })); // activity, so 'working' is reachable once throttle expires
    observer.feed(pcontinuationFixture.jsonl({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5, error_status: 429, error: 'rate_limited' }));

    const session = { _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));

    // Onset: just throttled, still inside the window.
    let result = S.delegateWorker.getWorkerStatus(id, { now: () => fakeNow });
    assert.equal(result.status, 'throttled');

    // Still inside the window, 1ms before expiry.
    fakeNow += 59_999;
    result = S.delegateWorker.getWorkerStatus(id, { now: () => fakeNow });
    assert.equal(result.status, 'throttled');

    // Expiry: 60s have now passed since the throttle signal with no new terminal/activity
    // signal in between -- falls back to 'working' (there IS activity), never stuck.
    fakeNow += 2;
    result = S.delegateWorker.getWorkerStatus(id, { now: () => fakeNow });
    assert.equal(result.status, 'working');
  });
});

test('testing does not appear as a status anywhere in the truth table', () => {
  for (const { setup } of S.CASES) {
    pcontinuationFixture.withTempDataDir((dataDir) => {
      const id = crypto.randomUUID();
      const extra = setup(dataDir, id) || {};
      S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, ...extra }));
      const result = S.delegateWorker.getWorkerStatus(id);
      assert.notEqual(result.status, 'testing');
    });
  }
});

test('no session + getAgentSessionByCtmId returns a row -> exited', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'exited');
  });
});

test('no session + no row -> failed, exit-source failure', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'failed');
    assert.ok(result.failure);
    assert.equal(result.failure.source, 'exit');
  });
});

// Once the live session is gone
// (hide, restart), status/failure must come from the worker_sessions row's OWN
// terminal_status/failure_json -- markWorkerTerminal already stamped these at the real
// exit, off the SAME classification a live poll would have produced. Before this fix, a
// failed worker with no agent_sessions row read back as 'exited' with failure:null (the
// legacy `row ? 'exited' : 'failed'` fallback below never consulted workerRow at all).
test('no session, but workerRow.terminal_status is "failed" -> failed, with the persisted failure_json read back verbatim', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const failure = { source: 'stream', class: 'transient', http_status: 429, code: '1301', message: 'rate limited', retry_after_ms: 2000 };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: null,
      workerRow: { terminal_status: 'failed', failure_json: JSON.stringify(failure) },
    }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'failed');
    // A stored failure written before next_step existed gets one filled from
    // nextStepFor at read time; every other field is still the row's own bytes verbatim.
    assert.deepEqual(result.failure, { ...failure, next_step: 'The CLI already retried; report the reason and retry_after_ms to the user and wait for their word.' });
  });
});

test('a budget stop reports the lease and the task-wide turn ledger, with no next_extension', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const failure = { source: 'stream', class: 'budget', code: 'error_max_turns', message: 'turn cap' };
    const renewals = [{ at_ms: 5, lease: 2, trigger: 'requests', writes: 3 }, { at_ms: 9, lease: 3, trigger: 'deadline', writes: 7 }];
    const runtime = { turns: 60, lease: { generation: 2, lease: 3, ceiling: 4, renewals }, generations: [{ generation: 1, turns: 60, terminalCode: 'worker_repeated_action', lease: 1 }] };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: null,
      workerRow: { generation: 2, terminal_status: 'failed', failure_json: JSON.stringify(failure), runtime_json: JSON.stringify(runtime), launch_json: JSON.stringify({ maxTurns: 512, route: 'glm', requestPolicy: { maxProviderRequests: 128 } }) },
    }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal('next_extension' in result, false);
    // The fixture's requestPolicy carries only maxProviderRequests (128), so the
    // output dimension is unknown -> base_output_tokens/headroom/resume_accepted are null.
    assert.deepEqual(result.lease, {
      current: 3, ceiling: 4, renewals, scope: 'task',
      base_requests: 128, base_output_tokens: null,
      task_requests: null, task_output_tokens: null,
      headroom_requests: null, headroom_output_tokens: null, resume_accepted: null,
    });
    assert.equal('task_turns_so_far' in result, false, 'task_turns_so_far is gone');
    // A proxied generation with no live requestBudget snapshot: requests/tokens stay null
    // until the proxy reports a count, and spend stays null until either side reports one.
    assert.equal(result.task_requests_so_far, null);
    assert.equal(result.task_output_tokens_so_far, null);
    assert.deepEqual(result.spend, { usd: null, priced_requests: 0, unpriced_requests: 0, pricing_basis: 'unpriced' });
    assert.deepEqual(result.generations, [
      { generation: 1, unit: 'turn', turns: 60, terminal_code: 'worker_repeated_action', lease: 1 },
      { generation: 2, unit: 'turn', turns: 60, terminal_code: 'error_max_turns', lease: 3 },
    ]);
  });
});

test('a proxied worker with no renewal reports lease 1/8; a proxyless worker reports lease null', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null, workerRow: { generation: 1, terminal_status: 'exited', launch_json: JSON.stringify({ route: 'glm', requestPolicy: { maxProviderRequests: 128 } }) } }));
    assert.deepEqual(S.delegateWorker.getWorkerStatus(crypto.randomUUID()).lease, {
      current: 1, ceiling: 8, renewals: [], scope: 'task',
      base_requests: 128, base_output_tokens: null,
      task_requests: null, task_output_tokens: null,
      headroom_requests: null, headroom_output_tokens: null, resume_accepted: null,
    });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null, workerRow: { generation: 1, terminal_status: 'exited' } }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.lease, null);
    assert.equal('next_extension' in result, false);
    assert.equal(result.generations.length, 1);
  });
});

// The status surface echoes the lead posture
// the worker runs under -- {source, sandbox, network, cwd} when the recipe stored one,
// null otherwise (never the allowedDomains; the status echo is the posture, not the diet).
test('status carries lead_posture from the recipe, or null when the recipe has none', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: null,
      workerRow: { generation: 1, terminal_status: 'exited', launch_json: JSON.stringify({ route: 'glm', leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: ['api.example.com'], cwd: '/lead' } }) },
    }));
    assert.deepEqual(S.delegateWorker.getWorkerStatus(crypto.randomUUID()).lead_posture, { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', cwd: '/lead' });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null, workerRow: { generation: 1, terminal_status: 'exited', launch_json: JSON.stringify({ route: 'glm' }) } }));
    assert.equal(S.delegateWorker.getWorkerStatus(crypto.randomUUID()).lead_posture, null);
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null, workerRow: { generation: 1, terminal_status: 'exited', launch_json: JSON.stringify({ route: 'glm', leadPosture: { bogus: true } }) } }));
    assert.deepEqual(S.delegateWorker.getWorkerStatus(crypto.randomUUID()).lead_posture, { source: null, sandbox: null, network: null, cwd: null }, 'a malformed stored posture degrades to nulls, never throws');
  });
});

// Same, but for a Codex worker that succeeded and has no agent_sessions row at all -- the
// legacy fallback (`row ? 'exited' : 'failed'`) would have wrongly read this as 'failed'
// with a synthetic reason.
test('no session, no agent_sessions row, but workerRow.terminal_status is "exited" -> exited, failure null', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: null,
      workerRow: { terminal_status: 'exited', failure_json: '' },
    }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'exited');
    assert.equal(result.failure, null);
  });
});

test('no session, workerRow has no terminal_status yet (never reached a real exit) -> falls back to the legacy row-presence rule', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: { agent_role: 'worker' },
      workerRow: { terminal_status: '', failure_json: '' },
    }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'exited');
  });
});

test('no session, workerRow.terminal_status "failed" with a non-JSON legacy failure_json -> failed, failure null (fails closed, never throws)', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir, session: null, row: null,
      workerRow: { terminal_status: 'failed', failure_json: 'not-json' },
    }));
    const result = S.delegateWorker.getWorkerStatus(crypto.randomUUID());
    assert.equal(result.status, 'failed');
    assert.equal(result.failure, null);
  });
});

test('invalid id "../x" throws DelegateError session_invalid, status 400', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir }));
    assert.throws(
      () => S.delegateWorker.getWorkerStatus('../x'),
      (err) => {
        assert.ok(err instanceof S.DelegateError);
        assert.equal(err.code, 'session_invalid');
        assert.equal(err.status, 400);
        return true;
      },
    );
  });
});

// The worker-trial-lib.js terminal-status set must include 'exited' -- the set that
// decides when a trial poll loop stops waiting on a worker -- and must not need 'working'
// (a worker sitting in 'working' forever is exactly the hang this fixes).
test('worker-trial-lib.js TERMINAL_STATUSES includes exited, not working', () => {
  const trialLib = require('../../../bin/worker-trial-lib.js');
  assert.ok(trialLib.TERMINAL_STATUSES instanceof Set, 'worker-trial-lib.js must export TERMINAL_STATUSES as a Set');
  assert.ok(trialLib.TERMINAL_STATUSES.has('report_ready'));
  assert.ok(trialLib.TERMINAL_STATUSES.has('failed'));
  assert.ok(trialLib.TERMINAL_STATUSES.has('exited'));
  assert.ok(!trialLib.TERMINAL_STATUSES.has('working'));
});

// Report absent + last-message present -> report_present: false,
// report_source: 'last_message', status stays 'exited' (never report_ready -- the fallback
// makes the text readable, it must not promote the status).
test('report absent, last-message present, terminal ok -> exited, report_source last_message', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    pcontinuationFixture.writeLastMessage(dataDir, id, 'codex last message');
    const observer = new S.WorkerStreamObserver({ agent: 'codex' });
    pcontinuationFixture.feedTerminalSignal(observer, 'codex', 'ok');
    const session = { _exitCode: 0, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'exited');
    assert.equal(result.report_present, false);
    assert.equal(result.report_source, 'last_message');
  });
});

// Negative half: report PRESENT wins over a last-message file that also exists --
// report_ready, report_source 'report', never 'last_message'.
test('report present wins over last-message -> report_ready, report_source report', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    pcontinuationFixture.writeReport(dataDir, id);
    pcontinuationFixture.writeLastMessage(dataDir, id, 'codex last message');
    const observer = new S.WorkerStreamObserver({ agent: 'codex' });
    pcontinuationFixture.feedTerminalSignal(observer, 'codex', 'ok');
    const session = { _exitCode: 0, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'report_ready');
    assert.equal(result.report_present, true);
    assert.equal(result.report_source, 'report');
  });
});

// Neither report nor last-message file exists -> report_source stays null, whatever the
// status (exited here).
test('no report, no last-message -> report_source null', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    pcontinuationFixture.feedTerminalSignal(observer, 'claude', 'ok');
    const session = { _exitCode: 0, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'exited');
    assert.equal(result.report_present, false);
    assert.equal(result.report_source, null);
  });
});

// An empty last-message file (--output-last-message flushed a zero-byte file, e.g. the
// worker produced no final message) must NOT be treated as present -- report_source stays
// null, matching the fallback's own present/absent test on the report file itself.
test('empty last-message file is not treated as present -> report_source null', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    pcontinuationFixture.writeLastMessage(dataDir, id, '');
    const observer = new S.WorkerStreamObserver({ agent: 'codex' });
    pcontinuationFixture.feedTerminalSignal(observer, 'codex', 'ok');
    const session = { _exitCode: 0, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'exited');
    assert.equal(result.report_source, null);
  });
});

test('terminal runtime snapshot supplies turns, exit code, and final-result text after the live session is absent', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir,
      workerRow: {
        terminal_status: 'exited', generation: 3,
        runtime_json: JSON.stringify({ turns: 2, exitCode: 0, lastActivityAt: 1234, contextTokens: 500, peakContextTokens: 600, compactions: [{ trigger: 'auto' }], finalText: 'finished work', providerThreadId: 'thread-x', generation: 3 }),
      },
    }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'exited');
    assert.equal(result.turns, 2);
    assert.equal(result.exitCode, 0);
    assert.equal(result.last_activity_at, 1234);
    assert.equal(result.context_tokens, 500);
    assert.equal(result.peak_context_tokens, 600);
    assert.deepEqual(result.compactions, [{ trigger: 'auto' }]);
    assert.equal(result.provider_thread_id, 'thread-x');
    assert.equal(result.report_source, 'final_result');
    assert.equal(result.report_text, 'finished work');
    assert.equal(result.final_result, 'finished work');
    assert.equal(result.generation, 3);
  });
});

test('zero persisted context usage stays unknown after the live observer is gone', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, workerRow: {
      terminal_status: 'exited', generation: 2,
      runtime_json: JSON.stringify({ generation: 2, exitCode: 0, contextTokens: 0, peakContextTokens: 0 }),
    } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.context_tokens, null);
    assert.equal(result.peak_context_tokens, null);
  });
});

test('cold deferred restore placeholder reports durable worker status instead of starting', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const workerRow = {
      ctm_session_id: id, generation: 4, agent: 'claude', route_alias: 'route-x', model: 'm1',
      terminal_at: '2026-09-30T12:00:00.000Z', terminal_status: 'exited',
      hidden_at: '2026-09-30T12:01:00.000Z',
      report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
      runtime_json: JSON.stringify({ generation: 4, turns: 5, exitCode: 0, finalText: 'durable result', contextTokens: 200, peakContextTokens: 250 }),
      launch_json: JSON.stringify({ generation: 4, agent: 'claude', route: 'route-x', model: 'm1' }),
    };
    const placeholder = { id, agentRole: 'worker', pid: null, ptyProcess: null, _restoreDeferred: true, _restoredFromStartup: true };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: placeholder, row: { agent_role: 'worker' }, workerRow }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'exited');
    assert.equal(status.turns, 5);
    assert.equal(status.exitCode, 0);
    assert.equal(status.report_provisional, false);
    assert.equal(status.final_result, 'durable result');
  });
});

test('a report written before process exit is marked provisional and the status is not terminal', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    pcontinuationFixture.writeReport(dataDir, id);
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: { _exitCode: null, _workerTurnCounter: observer } }));
    const result = S.delegateWorker.getWorkerStatus(id);
    // report_ready needs a recorded exit; a live
    // worker with a report stays on the live branch (no activity fed here -> 'starting').
    assert.equal(result.status, 'starting');
    assert.equal(result.report_provisional, true);
  });
});

test('a live session with no exit signal overrides an older terminal runtime snapshot', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    pcontinuationFixture.feedActivity(observer, 'claude');
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({
      dataDir,
      session: { _exitCode: null, _workerTurnCounter: observer },
      workerRow: { terminal_status: 'exited', runtime_json: JSON.stringify({ exitCode: 0, turns: 9 }) },
    }));
    const result = S.delegateWorker.getWorkerStatus(id);
    assert.equal(result.status, 'working');
    assert.equal(result.exitCode, null);
    assert.equal(result.turns, 1);
  });
});

// A running worker's report can appear while its process is alive
// (The status stays on the live branch, but report_present must still flip), so its file check
// cannot be dropped -- it is cached on the live session and refreshed at most once per 2 s. Polling a
// running worker every few seconds therefore stops doing a synchronous existsSync + statSync per poll.
test('polls of a running worker inside the 2 s probe TTL make no existsSync/statSync call; the next probe still sees a new report', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    pcontinuationFixture.feedActivity(observer, 'claude');
    const session = { _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));

    const realExists = fs.existsSync;
    const realStat = fs.statSync;
    let calls = 0;
    fs.existsSync = (...args) => { calls += 1; return realExists.apply(fs, args); };
    fs.statSync = (...args) => { calls += 1; return realStat.apply(fs, args); };
    try {
      let t = 1_000_000;
      const now = () => t;
      assert.equal(S.delegateWorker.getWorkerStatus(id, { now }).status, 'working');
      assert.ok(calls > 0, 'the first poll probes the files');
      const afterFirst = calls;

      pcontinuationFixture.writeReport(dataDir, id); // report lands while the process is still alive
      t += 1_000;
      assert.equal(S.delegateWorker.getWorkerStatus(id, { now }).status, 'working');
      assert.equal(calls, afterFirst, 'no fs call inside the TTL');

      t += 1_500; // 2.5 s after the probe
      const refreshed = S.delegateWorker.getWorkerStatus(id, { now });
      assert.ok(calls > afterFirst, 'the refresh probes again');
      assert.equal(refreshed.report_present, true, 'the refresh sees the report that landed');
      // The process is still alive, so the new report does not make the status terminal.
      assert.equal(refreshed.status, 'working');
      assert.equal(refreshed.report_provisional, true);
    } finally {
      fs.existsSync = realExists;
      fs.statSync = realStat;
    }
  });
});

test('an exited session is never served from the probe cache (a report landing just after exit is seen)', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    pcontinuationFixture.feedActivity(observer, 'claude');
    const session = { _exitCode: null, _workerTurnCounter: observer };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' } }));
    const now = () => 5_000_000;
    assert.equal(S.delegateWorker.getWorkerStatus(id, { now }).status, 'working');
    pcontinuationFixture.writeReport(dataDir, id);
    session._exitCode = 0;
    assert.equal(S.delegateWorker.getWorkerStatus(id, { now }).status, 'report_ready');
  });
});

test('worker status samples workspace progress once in flight and reuses it through the five-second cache', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-progress-cache-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const baseline = { scope: 'workspace', atMs: 900, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'base-fingerprint' };
  const runtime = { generation: 1, progress: { generations: [{ generation: 1, baseline, current: baseline, advisories: [] }], event_receipts: [] } };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'route-x', model: 'sonnet-route-model',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', harness: 'claude-code', workerProfile: 'implementation', route: 'route-x', model: 'sonnet-route-model' }),
    runtime_json: JSON.stringify(runtime),
  };
  const session = {
    _exitCode: null,
    _workerTurnCounter: {
      count: 1, lastActivityAt: 10, throttledAt: 0, terminal: null, contextTokens: 17,
      peakContextTokens: 20, compactions: [], finalText: '', providerThreadId: '',
      toolCounts: { Bash: 1 }, readToolCalls: 0, bashCalls: 1,
    },
  };
  let calls = 0;
  let finishCapture;
  const capturePromise = new Promise((resolve) => { finishCapture = resolve; });
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    getWorkerSession: () => workerRow,
    updateWorkerSession: (_id, patchFields) => { workerRow = { ...workerRow, ...patchFields }; },
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }),
    dbModule: db,
    captureWorkerProgress: () => { calls += 1; return capturePromise; },
  });
  const now = () => 1000;
  const firstPromise = S.delegateWorker.getWorkerStatusWithProgress(id, { now });
  const concurrentPromise = S.delegateWorker.getWorkerStatusWithProgress(id, { now });
  assert.equal(calls, 1, 'one in-flight sample per worker');
  const current = { ...baseline, atMs: 1000 };
  finishCapture(current);
  const [first, concurrent] = await Promise.all([firstPromise, concurrentPromise]);
  assert.equal(first.progress.baseline_changed, false);
  assert.deepEqual(first.tool_counts, { Bash: 1 });
  assert.equal(first.read_tool_calls, 0);
  assert.equal(first.bash_calls, 1);
  assert.equal(first.context_tokens, 17);
  assert.deepEqual(concurrent.progress, first.progress);

  let nowMs = 5999;
  const cached = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => nowMs });
  assert.equal(calls, 1, 'cached sample is reused for at least five seconds');
  assert.equal(cached.progress.baseline_changed, false);
  nowMs = 6000;
  await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => nowMs });
  assert.equal(calls, 2, 'a fresh sample starts once the five-second cache expires');
});

test('non-implementation worker status retains the 40-turn unchanged-workspace advisory', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-progress-advisory-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const baseline = { scope: 'workspace', atMs: 900, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'unchanged-fingerprint' };
  const runtime = { generation: 3, progress: { generations: [{ generation: 3, baseline, current: baseline, advisories: [] }], event_receipts: [] } };
  let workerRow = {
    ctm_session_id: id, generation: 3, agent: 'claude', route_alias: 'route-x', model: 'glm-model',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', harness: 'claude-code', workerProfile: 'legacy', route: 'route-x', model: 'glm-model' }),
    runtime_json: JSON.stringify(runtime),
  };
  const session = {
    _exitCode: null,
    _workerTurnCounter: {
      count: 40, lastActivityAt: 10, throttledAt: 0, terminal: null, contextTokens: 321,
      peakContextTokens: 400, compactions: [{ trigger: 'auto' }], finalText: '', providerThreadId: '',
      toolCounts: { Bash: 8, Read: 2 }, readToolCalls: 2, bashCalls: 8,
    },
  };
  const events = [];
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    getWorkerSession: () => workerRow,
    updateWorkerSession: (_id, patchFields) => { workerRow = { ...workerRow, ...patchFields }; },
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }),
    dbModule: db,
    captureWorkerProgress: async () => ({ ...baseline, atMs: 1000 }),
    publishWorkerEvent: (event) => events.push(event),
  });
  const first = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1000 });
  const second = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1001 });
  assert.equal(first.status, 'working');
  assert.equal(first.failure, null);
  assert.deepEqual(first.advisories.map(({ kind, generation }) => ({ kind, generation })), [{ kind: 'review_read_only_work', generation: 3 }]);
  assert.deepEqual(second.advisories, first.advisories);
  const advisoryEvents = events.filter((event) => event.kind === 'advisory');
  assert.equal(advisoryEvents.length, 1);
  assert.equal(advisoryEvents[0].parent_resolution, 'unresolved');
  assert.equal(advisoryEvents[0].parent_ctm_session_id, '');
  assert.deepEqual(advisoryEvents[0].evidence.tool_counts, { Bash: 8, Read: 2 });
  for (const forbidden of ['prompt', 'patch', 'report_text', 'env', 'auth', 'arguments']) {
    assert.equal(Object.hasOwn(advisoryEvents[0], forbidden), false, forbidden);
  }
});

// A review worker
// IS read-only by contract, so an unchanged workspace at 40+ turns is its job, not evidence of
// stalled work -- no `review_read_only_work` advisory, no event.
test('a review worker at 40+ turns with an unchanged workspace gets no read-only advisory', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-review-advisory-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const baseline = { scope: 'workspace', atMs: 900, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'unchanged-fingerprint' };
  const runtime = { generation: 3, progress: { generations: [{ generation: 3, baseline, current: baseline, advisories: [] }], event_receipts: [] } };
  let workerRow = {
    ctm_session_id: id, generation: 3, agent: 'claude', route_alias: 'route-x', model: 'glm-model',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', harness: 'claude-code', workerProfile: 'review', route: 'route-x', model: 'glm-model' }),
    runtime_json: JSON.stringify(runtime),
  };
  const session = {
    _exitCode: null,
    _workerTurnCounter: {
      count: 40, lastActivityAt: 10, throttledAt: 0, terminal: null, contextTokens: 321,
      peakContextTokens: 400, compactions: [{ trigger: 'auto' }], finalText: '', providerThreadId: '',
      toolCounts: { Bash: 8, Read: 2 }, readToolCalls: 2, bashCalls: 8,
    },
  };
  const events = [];
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    getWorkerSession: () => workerRow,
    updateWorkerSession: (_id, patchFields) => { workerRow = { ...workerRow, ...patchFields }; },
  };
  S.delegateWorker.configure({
    ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }),
    dbModule: db,
    captureWorkerProgress: async () => ({ ...baseline, atMs: 1000 }),
    publishWorkerEvent: (event) => events.push(event),
  });
  const first = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(first.status, 'working');
  assert.equal(first.failure, null);
  assert.deepEqual(first.advisories, [], 'a read-only review worker gets no unchanged-workspace advisory');
  assert.deepEqual(events.filter((event) => event.kind === 'advisory'), []);
});

test('implementation no-write advisory and terminal ignore a shared workspace fingerprint change', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-no-write-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const baseline = { scope: 'workspace', atMs: 900, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'before-sibling-edit' };
  let workerRow = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'route-x', model: 'glm-model',
    parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'claude', harness: 'claude-code', workerProfile: 'implementation', route: 'route-x', model: 'glm-model' }),
    runtime_json: JSON.stringify({ generation: 1, progress: { generations: [{ generation: 1, baseline, current: baseline, advisories: [] }] } }),
  };
  const observer = { count: 20, lastActivityAt: 10, throttledAt: 0, terminal: null, contextTokens: null, peakContextTokens: null, compactions: [], finalText: '', providerThreadId: '', toolCounts: { Bash: 5 }, readToolCalls: 0, bashCalls: 5, pendingShellCalls: 0, writerActions: 0 };
  const events = [];
  let kills = 0;
  const session = { _exitCode: null, _workerGeneration: 1, _workerTurnCounter: observer, ptyProcess: { kill: () => { kills++; } } };
  const db = {
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    getWorkerSession: () => workerRow,
    updateWorkerSession: (_id, patchFields) => { workerRow = { ...workerRow, ...patchFields }; },
  };
  S.delegateWorker.configure({ ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }), dbModule: db,
    captureWorkerProgress: async () => ({ ...baseline, atMs: 1000, filesChanged: 1, linesAdded: 3, fingerprint: 'after-sibling-edit' }),
    publishWorkerEvent: (event) => events.push(event) });
  const advisory = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(advisory.status, 'working');
  assert.equal(advisory.progress.attribution, 'unattributed_workspace');
  assert.equal(advisory.progress.baseline_changed, true);
  assert.equal(advisory.write_tool_calls, 0);
  assert.equal(advisory.advisories[0].kind, 'no_verified_write_action');
  assert.equal(advisory.advisories[0].evidence_scope, 'structured_tool_calls');
  assert.equal(kills, 0);
  assert.equal(events.find((event) => event.kind === 'progress').evidence.attribution, 'unattributed_workspace');
  assert.equal(events.find((event) => event.kind === 'advisory').evidence.evidence_scope, 'structured_tool_calls');

  observer.count = 40;
  observer.bashCalls = 0;
  session._workerProgressCache = null;
  const unpolledStop = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 7000 });
  assert.equal(unpolledStop.status, 'working', 'a status read never decides the no-write stop');
  assert.equal(kills, 0, 'a status read never kills the worker');
  assert.equal(JSON.parse(workerRow.runtime_json).noVerifiedWriteAction, undefined);

  session._progressGuard = { stop() {}, record: () => ({ noWriteTurns: 0, advisories: [], repeated: { name: 'Bash', count: 3, observationRepeats: 3 }, repeatedError: { name: 'Bash', count: 2 }, stopped: null }) };
  session._workerProgressCache = null;
  const repeating = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 8000 });
  assert.equal(repeating.observation_repeats, 3, 'status surfaces the repeat count');
  assert.deepEqual(repeating.repeated_error, { name: 'Bash', count: 2 });
  assert.equal(kills, 0);
  session._progressGuard = null;

  // The progress guard (worker-progress-guard.js) persists its stop; the read only reports it.
  workerRow = { ...workerRow, runtime_json: JSON.stringify({ ...JSON.parse(workerRow.runtime_json), progressStop: { generation: 1, terminalCode: 'worker_repeated_action', limit: 4, used: 4, at_ms: 1 } }) };
  session._workerProgressCache = null;
  const terminal = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 13000 });
  assert.equal(terminal.status, 'failed');
  assert.deepEqual(terminal.failure, { source: 'proxy', class: 'terminal', http_status: null, code: 'worker_repeated_action', message: 'worker_repeated_action', retry_after_ms: null, resumable: false, next_step: 'Read what it repeated, fix the brief or the environment, then resume with a corrective message; never resume blind.', budget: null });
  assert.equal(kills, 0, 'reporting a guard stop does not kill again');
});

test('a completed worker write action resets the implementation no-write streak', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-write-reset-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const cwd = path.join(dataDir, 'repo');
  const baseline = { scope: 'workspace', atMs: 900, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'same' };
  let workerRow = { ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'route-x', model: 'm1', parent_ctm_session_id: '', report_path: path.join(dataDir, 'worker-reports', `${id}.md`), launch_json: JSON.stringify({ cwd, workerProfile: 'implementation' }), runtime_json: JSON.stringify({ generation: 1, progress: { generations: [{ generation: 1, baseline, current: baseline, advisories: [] }] } }) };
  const observer = { count: 40, lastActivityAt: 10, throttledAt: 0, terminal: null, contextTokens: null, peakContextTokens: null, compactions: [], finalText: '', providerThreadId: '', toolCounts: { Write: 1 }, readToolCalls: 0, bashCalls: 0, writerActions: 1 };
  const session = { _exitCode: null, _workerGeneration: 1, _workerTurnCounter: observer, ptyProcess: { kill: () => assert.fail('write action must prevent terminal stop') } };
  const db = { getAgentSessionByCtmId: () => ({ agent_role: 'worker' }), getWorkerSession: () => workerRow, updateWorkerSession: (_id, patchFields) => { workerRow = { ...workerRow, ...patchFields }; } };
  S.delegateWorker.configure({ ...pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow }), dbModule: db, captureWorkerProgress: async () => ({ ...baseline, atMs: 1000 }) });
  const result = await S.delegateWorker.getWorkerStatusWithProgress(id, { now: () => 1000 });
  assert.equal(result.status, 'working');
  assert.equal(result.write_tool_calls, 1);
  assert.deepEqual(result.advisories, []);
});
// ── The WAIT-PATH half of an attention fact ──────
// 'attention' is an event like 'advisory' (no generation
// comparison), and the non-terminal wake's slim payload must carry the fact it woke on.

test('a waiter armed on the wait path wakes with why "attention"', async () => {
  const observability = require('../../../lib/session-create/worker-observability');
  const id = crypto.randomUUID();
  const parked = observability.waitForWorkerChange(id, { generation: 1, waitMs: 600000 });
  assert.equal(observability.waiterCount(), 1);
  observability.notifyWorkerAttention(id);
  assert.equal(await parked, 'attention');
  assert.equal(observability.waiterCount(), 0, 'the waiter leaves the registry');
  // A notify with no parked waiter is harmless (the fact is persisted by the caller, not here).
  observability.notifyWorkerAttention(id);
  assert.equal(observability.waiterCount(), 0);
});

test('the slim non-terminal payload keeps `attention` and still drops the bookkeeping', () => {
  const waitPayload = require('../../../lib/session-create/wait-payload');
  const attention = { kind: 'permission_denied', generation: 1, tool: 'Edit', path: '/w/x.js', at_ms: 7 };
  const slim = waitPayload.slimNonTerminalPayload({
    status: 'working', woke_on: 'attention', ctm_session_id: 'w-1', generation: 1,
    attention, event_receipts: [{ kind: 'terminal' }], request_budget: { big: true }, progress: { generations: [] },
  }, { workerId: 'w-1' });
  assert.deepEqual(slim.attention, attention);
  assert.equal(slim.woke_on, 'attention');
  assert.equal('event_receipts' in slim, false, 'bookkeeping still dropped');
  assert.equal('request_budget' in slim, false);
  assert.equal('progress' in slim, false);
});

test('the worker status payload carries the newest attention fact (or null)', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', parent_ctm_session_id: 'lead-1',
      report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
      launch_json: JSON.stringify({ cwd: dataDir, workerProfile: 'implementation' }),
      runtime_json: JSON.stringify({
        generation: 1,
        attention: {
          permission_denied: { generation: 1, at_ms: 5, tool: 'Edit', path: '/w/x.js' },
          report_waiting: { generation: 1, at_ms: 9, tool: null, path: null },
        },
      }),
    };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, row: { agent_role: 'worker' }, workerRow }));
    assert.deepEqual(S.delegateWorker.getWorkerStatus(id).attention, { kind: 'report_waiting', generation: 1, at_ms: 9, tool: null, path: null });
  });
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const workerRow = {
      ctm_session_id: id, generation: 1, agent: 'claude', launch_json: JSON.stringify({ cwd: dataDir, workerProfile: 'implementation' }),
      runtime_json: JSON.stringify({ generation: 1 }),
    };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, row: { agent_role: 'worker' }, workerRow }));
    assert.equal(S.delegateWorker.getWorkerStatus(id).attention, null, 'a worker that never hit a wall reads null, never undefined');
  });
});

// ── The getWorkerStatus replay of the false-exit incident ───────────
//
// A lead can stop a worker (generation 1, with a live background test run) and resume it minutes
// later as generation 2. A status read called that LIVE generation `exited`, the lead's wait woke
// at once on `terminal`, and the REAL terminal much later was suppressed. Root
// cause: getWorkerStatus classified `exited` on `terminalOk || exitCode === 0` alone, and
// `terminalOk` is the turn counter's `observer.terminal.ok` -- set on ANY successful turn-end
// `result` event, including the one the CLI emits mid-run while it waits on background tasks
// (pinned by tests/worker-turn-count.03.test.js). The process was alive the whole time.
//
// A generation is terminal only when its process exited (S.workerProcessExited -- the ONE
// process-exit truth). A resumed generation still launching (its `process_starting` receipt,
// written by worker-continuation.js before its session is registered) reads `starting`.
//
// The sessions/rows below are hand-built in exactly the shape
// pcontinuationFixture.makeDeps builds, against the REAL getWorkerStatus.
const obs = require('../../../lib/session-create/worker-observability');
const D1_ID = '11111111-2222-4333-8444-555555555555';

/** A claude observer that has seen one turn-end `result` (terminal.ok) -- the incident's stream. */
function d1Observer({ terminal = 'ok', activity = true } = {}) {
  const observer = new S.WorkerStreamObserver({ agent: 'claude' });
  if (activity) observer.feed(pcontinuationFixture.jsonl({ type: 'assistant', message: { id: 'msg_1' } }));
  if (terminal === 'ok') observer.feed(pcontinuationFixture.jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 }));
  if (terminal === 'failed') observer.feed(pcontinuationFixture.jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' }));
  return observer;
}

/** The incident's row: generation 2, never terminalized (every terminal field still empty). */
function d1Row(runtime = {}) {
  return {
    ctm_session_id: D1_ID, generation: 2, terminal_at: '', terminal_status: '', failure_json: '',
    launch_json: JSON.stringify({ cwd: os.tmpdir(), agent: 'claude', harness: 'claude-code' }),
    runtime_json: JSON.stringify({ generation: 2, ...runtime }),
  };
}

/** The incident's session: the claude process ALIVE -- a reported null exit code is not an exit. */
function d1LiveSession(observer) {
  return { id: D1_ID, agentRole: 'worker', ptyProcess: {}, _exitCode: null, _workerTurnCounter: observer };
}

/** The SAME session after its process exited -- the stamp tests/worker-process-liveness.test.js pins. */
function d1ExitedSession(observer) {
  return { ...d1LiveSession(observer), _processExited: true, _exitSignal: null, _exitHostClosed: false, _exitSource: 'eof' };
}

test('(incident replay): a live generation whose stream reported a turn-end result is never exited', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const session = d1LiveSession(d1Observer({ terminal: 'ok' }));
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow: d1Row() }));

    assert.equal(obs.workerProcessExited(session), false, 'precondition: the process is ALIVE (a null code is not an exit)');
    const status = S.delegateWorker.getWorkerStatus(D1_ID);
    assert.equal(status.generation, 2);
    assert.equal(status.exitCode, null);
    assert.equal(status.retention.terminal_at, '', 'precondition: the row is NOT terminalized');
    assert.ok(!['exited', 'failed', 'report_ready'].includes(status.status),
      `a live generation is never terminal -- read '${status.status}'`);
    // The same value the code gives with no terminal at all: observer activity dictates 'working'.
    assert.equal(status.status, 'working');
  });
});

test('the same generation with its process exited reads exited', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const session = d1ExitedSession(d1Observer({ terminal: 'ok' }));
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session, row: { agent_role: 'worker' }, workerRow: d1Row() }));

    assert.equal(obs.workerProcessExited(session), true, 'precondition: the process exited');
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'exited');
  });
});

test('a failed turn with a live process is not failed; with the process exited it is', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const live = d1LiveSession(d1Observer({ terminal: 'failed' }));
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: live, row: { agent_role: 'worker' }, workerRow: d1Row() }));
    assert.notEqual(S.delegateWorker.getWorkerStatus(D1_ID).status, 'failed',
      'a failed TURN with a live process is not a failed worker');

    const gone = d1ExitedSession(d1Observer({ terminal: 'failed' }));
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: gone, row: { agent_role: 'worker' }, workerRow: d1Row() }));
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'failed');
  });
});

test('a resumed generation in flight (no session yet) reads starting, not exited', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    // Exactly the window worker-continuation.js opens: the row's terminal fields are cleared and its
    // current-generation receipt says process_starting, BEFORE the session is registered.
    const workerRow = d1Row({ continuations: [{ clientMessageId: 'cm-1', generation: 2, state: 'process_starting', processStartingAt: '2026-11-21T03:54:05.000Z' }] });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }));
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'starting');
  });
});

test('with no session and no in-flight receipt the legacy fallback is unchanged', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow: d1Row() }));
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'exited', 'an agent row with no receipt still reads exited');

    // ... and with no agent row either, the same legacy branch reads failed, exactly as before.
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: null, workerRow: d1Row() }));
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'failed');
  });
});

test('the budget-failure branch keeps precedence over the report branch', (t) => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    // A journaled budget stop of THIS generation is a terminal verdict whatever the process is doing.
    const budgetRow = d1Row({
      requestBudget: { generation: 2, stop: { kind: 'max_provider_requests', generation: 2, limit: 10, used: 10, unit: 'request', lease: 1, leaseCeiling: 1 } },
    });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: d1LiveSession(d1Observer({ terminal: 'ok' })), row: { agent_role: 'worker' }, workerRow: budgetRow }));
    assert.equal(S.delegateWorker.getWorkerStatus(D1_ID).status, 'failed', 'a journaled proxy stop still wins');

    // A report on disk with the process still
    // running is NOT report_ready -- the status stays on the live branch ('working', the observer saw
    // activity) and report_provisional names the interim. A FRESH session: the file probe is cached on
    // the session (probeCachedFileState), and this one is only ever probed with the report on disk.
    const reportsDir = path.join(dataDir, 'worker-reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, `${D1_ID}.md`), '# report');
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: d1LiveSession(d1Observer({ terminal: 'ok' })), row: { agent_role: 'worker' }, workerRow: d1Row() }));
    const live = S.delegateWorker.getWorkerStatus(D1_ID);
    assert.equal(live.status, 'working');
    assert.equal(live.report_provisional, true, "a live worker's report stays provisional");
    assert.ok(!['report_ready', 'exited', 'failed'].includes(live.status), 'a live report is never terminal');
  });
});
