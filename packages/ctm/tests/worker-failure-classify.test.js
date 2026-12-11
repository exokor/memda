'use strict';

// Lifecycle:
// pure classification of a worker failure into transient/quota/terminal, plus
// the http_status/code/retry_after_ms extraction helpers it's built on. No I/O, no fixtures
// beyond plain strings/objects.

const { test, describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { classifyFailure, extractHttpStatus, extractCode, extractRetryAfterMs, nextStepFor } = require('../lib/worker-failure-classify');

// ---- Every failure says what to do next ---------------------------------------

// Every stop kind the proxy can name (STOP_KINDS), the repetition codes, ctm_restarted, the
// task lease ceiling, and the two canonical exit shapes must all yield a non-empty next_step
// -- both from nextStepFor and through classifyFailure. Iterating STOP_KINDS keeps a NEW
// stop kind without a next step from passing silently.
test('nextStepFor yields a non-empty next_step for every STOP_KIND, repetition code, ctm_restarted, task_lease_ceiling, worker_signal_sighup and worker_exit_1', () => {
  const { STOP_KINDS: kinds } = require('../lib/model-proxy/request-budget');
  const codes = [
    ...kinds,
    'worker_repeated_action', 'worker_repeated_error',
    'ctm_restarted', 'task_lease_ceiling',
    'worker_signal_sighup', 'worker_exit_1',
  ];
  for (const code of codes) {
    const step = nextStepFor({ code });
    assert.ok(typeof step === 'string' && step.length > 0, `nextStepFor({ code: '${code}' }) must be a non-empty string, got ${JSON.stringify(step)}`);
  }
});

test('classifyFailure carries that same non-empty next_step for every code it can resolve', () => {
  const { STOP_KINDS: kinds } = require('../lib/model-proxy/request-budget');
  // Budget-class stops: every STOP_KIND that classifies as budget, through classifyFailure.
  for (const code of kinds) {
    const failure = classifyFailure({ source: 'proxy', code, message: code, limit: 4, used: 4, lease: 1, leaseCeiling: 4 });
    assert.ok(typeof failure.next_step === 'string' && failure.next_step.length > 0, `classifyFailure must carry next_step for ${code}`);
    assert.equal(failure.next_step, nextStepFor({ code: failure.code, klass: failure.class, reason: failure.budget?.reason ?? null }), `next_step must come from nextStepFor for ${code}`);
  }
  // Repetition codes classify terminal; ctm_restarted classifies transient; both carry a next_step.
  for (const code of ['worker_repeated_action', 'worker_repeated_error']) {
    const failure = classifyFailure({ source: 'proxy', code, message: code });
    assert.equal(failure.class, 'terminal');
    assert.equal(failure.next_step, nextStepFor({ code }));
  }
  const restarted = classifyFailure({ source: 'exit', code: 'ctm_restarted', message: 'CTM restarted', exit: { code: null, signal: null, kill_reason: 'ctm_restarted' } });
  assert.equal(restarted.class, 'transient');
  assert.equal(restarted.next_step, nextStepFor({ code: 'ctm_restarted' }));
  // Exit shapes: a named signal and a bare exit code both classify through the exit fallback.
  const sighup = classifyFailure({ source: 'exit', exit: { code: 129, signal: null, kill_reason: null }, message: 'worker process exited with code 129' });
  assert.equal(sighup.code, 'worker_signal_sighup');
  assert.equal(sighup.next_step, nextStepFor({ code: 'worker_signal_sighup' }));
  const bare = classifyFailure({ source: 'exit', exit: { code: 1, signal: null, kill_reason: null }, message: 'worker process exited with code 1' });
  assert.equal(bare.code, 'worker_exit_1');
  assert.equal(bare.next_step, nextStepFor({ code: 'worker_exit_1' }));
  // A budget stop's next_step keys off its reason: no_progress vs ceiling never share wording.
  const base = { source: 'proxy', code: 'provider_request_budget', message: 'provider_request_budget', limit: 128, used: 128, leaseCeiling: 4 };
  assert.equal(classifyFailure({ ...base, lease: 1 }).next_step, nextStepFor({ code: 'provider_request_budget', reason: 'no_progress' }));
  assert.equal(classifyFailure({ ...base, lease: 4 }).next_step, nextStepFor({ code: 'provider_request_budget', reason: 'ceiling' }));
  assert.notEqual(classifyFailure({ ...base, lease: 1 }).next_step, classifyFailure({ ...base, lease: 4 }).next_step);
});

// ---- (worker lifecycle: awake budget) ----------------
// The two stop reasons the awake clock adds: the absolute 24 h lifetime (a budget limit: a resume
// starts a fresh generation) and an unreadable host clock (terminal: the same host fails again).
test('the absolute lifetime classifies budget/resumable, and an unreadable clock classifies terminal', () => {
  const absolute = classifyFailure({ source: 'proxy', code: 'worker_absolute_deadline_exceeded', message: 'worker_absolute_deadline_exceeded', limit: 86400000, used: 86400000, unit: 'ms', lease: 1, leaseCeiling: 4 });
  assert.equal(absolute.class, 'budget');
  assert.equal(absolute.resumable, true);
  assert.equal(absolute.code, 'worker_absolute_deadline_exceeded');
  assert.deepEqual(absolute.budget, { kind: 'worker_absolute_deadline_exceeded', limit: 86400000, used: 86400000, unit: 'ms', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
  assert.match(absolute.next_step, /absolute lifetime/);

  const clock = classifyFailure({ source: 'proxy', code: 'worker_clock_unavailable', message: 'worker_clock_unavailable' });
  assert.equal(clock.class, 'terminal');
  assert.equal(clock.resumable, false);
  assert.match(clock.next_step, /awake clock/);
  // The guard's own kill reason reaches the same verdict through the exit path.
  const exit = classifyFailure({ source: 'exit', code: 'worker_clock_unavailable', message: 'worker process exited', exit: { code: null, signal: 'SIGTERM', kill_reason: 'worker_clock_unavailable' } });
  assert.equal(exit.class, 'terminal');
  assert.equal(exit.code, 'worker_clock_unavailable');
});

// ---- (worker lifecycle: awake budget, part two) ----
// The two finalization stops the proxy can now name. `worker_finalization_exhausted` is a budget
// kind: the generation spent the ONE finalizing request its cap allowed, and a resume under the
// carried task budget is the remedy. `worker_output_allowance_incompatible` is terminal: CTM
// refused before any provider call because the request's own thinking budget cannot fit the cap it
// could admit, and the same configuration fails the same way until it is corrected.
test('finalization exhaustion is a budget kind with a next step; an incompatible allowance is terminal', () => {
  const exhausted = classifyFailure({ source: 'proxy', code: 'worker_finalization_exhausted', message: 'worker_finalization_exhausted' });
  assert.equal(exhausted.class, 'budget');
  assert.equal(exhausted.resumable, true);
  assert.equal(exhausted.code, 'worker_finalization_exhausted');
  assert.match(exhausted.next_step, /final report request/);
  assert.match(exhausted.next_step, /resume/);

  const incompatible = classifyFailure({ source: 'proxy', code: 'worker_output_allowance_incompatible', message: 'worker_output_allowance_incompatible' });
  assert.equal(incompatible.class, 'terminal');
  assert.equal(incompatible.resumable, false, 'a blind resume cannot fix a configuration CTM refused before dialing');
  assert.equal(incompatible.code, 'worker_output_allowance_incompatible');
  assert.equal(incompatible.budget, null);
  assert.match(incompatible.next_step, /before any provider call/);
  assert.match(incompatible.next_step, /Review the partial work/);
  assert.match(incompatible.next_step, /correct the output\/thinking configuration before a new launch/);
  assert.match(incompatible.next_step, /do not blindly resume/);
  // Both come through nextStepFor as well (the one source every surface reads).
  assert.equal(exhausted.next_step, nextStepFor({ code: 'worker_finalization_exhausted' }));
  assert.equal(incompatible.next_step, nextStepFor({ code: 'worker_output_allowance_incompatible' }));
});

// ---- `worker_exited` is CTM releasing a dead worker's credential, not a failure ----
// Observed live: a worker that wrote its report and exited cleanly made a later
// memda_worker_wait answer status:"failed" / code:"worker_exited" / class:"terminal" with the
// generic terminal sentence "Relaunching will not help; report the failure and its message to the
// user." -- which is untrue of a credential release: the transcript and the report are on disk, and
// a resume routinely finishes the work. lib/session-create/worker-boot-retire.js:127 writes that
// stop (`kind:'worker_exited'`, `requestedBy:'ctm-exit'`) and
// lib/model-proxy/request-budget.js#terminalBudgetFailure forces class 'terminal' for every
// non-budget stop kind, so the code's own entry in NEXT_STEPS is the one surface that can be right.
test('worker_exited names the credential release, never "relaunching will not help"', () => {
  const step = nextStepFor({ code: 'worker_exited', klass: 'terminal' });
  assert.match(step, /credential/, 'the sentence says what actually happened');
  assert.match(step, /not a failure/, 'and that the worker did not fail');
  assert.match(step, /resume/i, 'and names the remedy');
  assert.ok(!/Relaunching will not help/.test(step), 'the generic terminal sentence is false here');

  // The same string reaches every surface that reads the one table: the failure object and the
  // forced-terminal proxy stop (request-budget.js#terminalBudgetFailure calls nextStepFor with
  // klass 'terminal').
  const failure = classifyFailure({ source: 'proxy', code: 'worker_exited', message: 'worker_exited' });
  assert.equal(failure.code, 'worker_exited');
  assert.equal(failure.next_step, step);
  assert.notEqual(failure.next_step, nextStepFor({ klass: 'terminal' }));
  // A bare exit code is still the exit fallback -- the two must not be confused.
  assert.equal(nextStepFor({ code: 'worker_exit_1' }), 'The process exited unexpectedly; read the diff, then resume once if the work is incomplete.');
});

// ---- The lease sentences state the rule --
// A lead-decided resume never uses a lease and is accepted while lease.headroom_requests > 0; only
// a task_lease_ceiling refusal needs the user's word and extra_leases. These three strings are the
// single source: the 409 body, the terminal sentinel and the hook notice all read NEXT_STEPS through
// nextStepFor, so pinning them here pins every surface.
const CEILING_NEXT_STEP = 'It used every lease it may use on progress alone: read the diff, then resume if work remains (a resume never uses a lease and is accepted while lease.headroom_requests > 0).';
const TASK_LEASE_CEILING_NEXT_STEP = 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.';

test('the three lease sentences are pinned byte for byte', () => {
  assert.equal(nextStepFor({ code: 'provider_request_budget', reason: 'ceiling' }), CEILING_NEXT_STEP);
  assert.equal(nextStepFor({ code: 'provider_output_budget', reason: 'ceiling' }), CEILING_NEXT_STEP);
  assert.equal(nextStepFor({ code: 'task_lease_ceiling' }), TASK_LEASE_CEILING_NEXT_STEP);
  // The no-progress branch is unchanged: a ceiling stop and a no-progress stop never share wording.
  assert.equal(nextStepFor({ code: 'provider_request_budget', reason: 'no_progress' }), 'No file write since the last renewal: read the diff, then resume once with a corrective message or report.');
});

test('no stale lease sentence survives in lib', () => {
  const stale = ['uses one lease', 'only after the user agrees', 'used every lease it is allowed;'];
  const ctmRoot = path.join(__dirname, '..');
  const libDir = path.join(ctmRoot, 'lib');
  const targets = fs.readdirSync(libDir, { recursive: true })
    .map((entry) => path.join(libDir, entry))
    .filter((file) => file.endsWith('.js'))
    .concat([path.join(ctmRoot, '..', 'agent', 'mcp-contract.js')]);
  for (const file of targets) {
    const text = fs.readFileSync(file, 'utf8');
    for (const phrase of stale) {
      assert.ok(!text.includes(phrase), `${file} must not contain the stale lease sentence ${JSON.stringify(phrase)}`);
    }
  }
});

test('nextStepFor precedence: a code string beats its reason object; an unknown reason falls back to the class; no input still advises', () => {
  assert.equal(nextStepFor({ code: 'worker_deadline_exceeded' }), 'Read the diff; resume once with a corrective message if the remaining work is concrete, otherwise report.');
  assert.equal(nextStepFor({ code: 'provider_request_budget', reason: null }), nextStepFor({ code: 'provider_request_budget', reason: 'no_progress' }));
  assert.ok(nextStepFor({ code: 'provider_request_budget', reason: 'bogus_reason' }).length > 0, 'an unknown reason still yields a non-empty step');
  assert.equal(nextStepFor({ code: 'worker_signal_sighup' }), 'The process exited unexpectedly; read the diff, then resume once if the work is incomplete.');
  assert.equal(nextStepFor({ code: 'worker_exit_7' }), 'The process exited unexpectedly; read the diff, then resume once if the work is incomplete.');
  assert.equal(nextStepFor({ klass: 'quota' }), 'The route is out of quota; report retry_after_ms to the user and do not relaunch on this route.');
  assert.equal(nextStepFor({}), 'Relaunching will not help; report the failure and its message to the user.');
  for (const klass of ['transient', 'quota', 'terminal', 'budget']) assert.ok(nextStepFor({ klass }).length > 0, klass);
});

test('extractHttpStatus: prefers an explicit status over the message text', () => {
  assert.equal(extractHttpStatus('some text mentioning 500', 429), 429);
});

test('extractHttpStatus: parses a 3-digit 4xx/5xx out of free text', () => {
  assert.equal(extractHttpStatus('exceeded retry limit, last status: 429 Too Many Requests'), 429);
  assert.equal(extractHttpStatus('upstream returned 503 Service Unavailable'), 503);
  assert.equal(extractHttpStatus('unauthorized: 401'), 401);
});

test('extractHttpStatus: no recognizable status -> null', () => {
  assert.equal(extractHttpStatus('connection reset'), null);
  assert.equal(extractHttpStatus(''), null);
});

test('extractCode: pulls an embedded "code":<n> body field out of message text', () => {
  assert.equal(extractCode('upstream body: {"code":1301,"message":"rate limited"}'), '1301');
  assert.equal(extractCode('no code here'), '');
});

test('extractRetryAfterMs: computes ms from an embedded next_flush_time (unix seconds)', () => {
  const nowMs = 1_700_000_000_000;
  const flushAtSeconds = Math.floor(nowMs / 1000) + 60; // 60s in the future
  const ms = extractRetryAfterMs(`quota exceeded {"next_flush_time":${flushAtSeconds}}`, () => nowMs);
  assert.ok(ms >= 59_000 && ms <= 60_000, `expected ~60000ms, got ${ms}`);
});

test('extractRetryAfterMs: no next_flush_time -> null', () => {
  assert.equal(extractRetryAfterMs('quota exceeded'), null);
});

test('extractRetryAfterMs: accepts explicit ISO offset or UTC reset timestamps', () => {
  const nowMs = Date.parse('2026-09-30T15:00:00Z');
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30T16:04:04Z', nowMs), 3_844_000);
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30 18:04:04+02:00', nowMs), 3_844_000);
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30 16:04:04 UTC', nowMs), 3_844_000);
});

test('extractRetryAfterMs: rejects timezone-free reset text and clamps a past reset to zero', () => {
  const nowMs = Date.parse('2026-09-30T17:00:00Z');
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30 16:04:04', nowMs), null);
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30T16:04:04Z', nowMs), 0);
});

test('extractRetryAfterMs: rejects unsupported UTC offset shorthand instead of truncating it to UTC', () => {
  const nowMs = Date.parse('2026-09-30T15:00:00Z');
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30 16:04:04 UTC+8', nowMs), null);
  assert.equal(extractRetryAfterMs('Your limit will reset at 2026-09-30 16:04:04 UTC +08:00', nowMs), null);
});

// 429/1301 -> transient
test('classifyFailure: 429 with Z.AI code 1301 -> transient', () => {
  const failure = classifyFailure({ source: 'stream', message: '{"code":1301,"message":"rate limited"} 429 Too Many Requests' });
  assert.equal(failure.class, 'transient');
  assert.equal(failure.http_status, 429);
  assert.equal(failure.code, '1301');
});

// 429/1308 (quota code) -> quota, with retry_after_ms from next_flush_time
test('classifyFailure: 429 with Z.AI quota code 1308 and next_flush_time -> quota, retry_after_ms set', () => {
  const nowMs = 1_700_000_000_000;
  const flushAtSeconds = Math.floor(nowMs / 1000) + 120;
  const message = `429 Too Many Requests {"code":1308,"next_flush_time":${flushAtSeconds}}`;
  const failure = classifyFailure({ source: 'stream', message, now: () => nowMs });
  assert.equal(failure.class, 'quota');
  assert.equal(failure.code, '1308');
  assert.ok(failure.retry_after_ms > 0);
});

// 401 -> terminal
test('classifyFailure: 401 -> terminal', () => {
  const failure = classifyFailure({ source: 'stream', message: 'unauthorized: 401' });
  assert.equal(failure.class, 'terminal');
  assert.equal(failure.http_status, 401);
});

// error_max_turns -> budget (resumable), code is the subtype literal
test('classifyFailure: subtype error_max_turns -> budget, code "error_max_turns"', () => {
  const failure = classifyFailure({ source: 'stream', subtype: 'error_max_turns', message: '', limit: 60, used: 60 });
  assert.equal(failure.class, 'budget');
  assert.equal(failure.code, 'error_max_turns');
  assert.equal(failure.http_status, null);
  assert.equal(failure.resumable, true);
  assert.deepEqual(failure.budget, { kind: 'error_max_turns', limit: 60, used: 60, unit: null, lease: null, lease_ceiling: null, reason: null });
  assert.equal(failure.retry_after_ms, null);
});

test('classifyFailure: every budget code -> budget, resumable, limit/used default null', () => {
  for (const code of ['error_max_turns', 'provider_request_budget', 'provider_output_budget', 'worker_deadline_exceeded',
    'worker_no_verified_write_action', 'model_output_limit_exhausted']) {
    const failure = classifyFailure({ source: 'proxy', code, message: code });
    assert.equal(failure.class, 'budget', code);
    assert.equal(failure.resumable, true, code);
    assert.deepEqual(failure.budget, { kind: code, limit: null, used: null, unit: null, lease: null, lease_ceiling: null, reason: null }, code);
    assert.equal(failure.source, 'proxy');
  }
});

test('classifyFailure: budget text in a stream 403 message is never a budget source (the proxy stop record is)', () => {
  const message = 'unexpected status 403 Forbidden: provider_request_budget, url: http://127.0.0.1:3459/r/x/v1/responses';
  const failure = classifyFailure({ source: 'stream', http_status: 403, code: '', message });
  assert.equal(failure.class, 'terminal');
  assert.equal(failure.resumable, false);
  assert.equal(failure.budget, null);
  assert.equal(failure.http_status, 403);
  const output = classifyFailure({ source: 'stream', http_status: 403, code: '', message: '403 Forbidden: provider_output_budget' });
  assert.equal(output.class, 'terminal');
  const repeated = classifyFailure({ source: 'stream', http_status: 403, code: '', message: '403 Forbidden: worker_repeated_action' });
  assert.equal(repeated.class, 'terminal');
  assert.equal(repeated.budget, null);
});

test('classifyFailure: a structured budget code carries unit/lease and a no_progress or ceiling reason', () => {
  const base = { source: 'proxy', code: 'provider_request_budget', message: 'provider_request_budget', limit: 128, used: 128, unit: 'request', leaseCeiling: 4 };
  const noProgress = classifyFailure({ ...base, lease: 1 });
  assert.equal(noProgress.class, 'budget');
  assert.deepEqual(noProgress.budget, { kind: 'provider_request_budget', limit: 128, used: 128, unit: 'request', lease: 1, lease_ceiling: 4, reason: 'no_progress' });
  assert.equal(classifyFailure({ ...base, lease: 4 }).budget.reason, 'ceiling');
  assert.equal(classifyFailure({ source: 'stream', subtype: 'error_max_turns', limit: 60, used: 60 }).budget.reason, null);
});

test('classifyFailure: ctm_restarted with its exit block is transient and resumable', () => {
  const failure = classifyFailure({ source: 'exit', code: 'ctm_restarted', message: 'CTM restarted', exit: { code: null, signal: null, kill_reason: 'ctm_restarted' } });
  assert.equal(failure.class, 'transient');
  assert.equal(failure.resumable, true);
  assert.equal(failure.code, 'ctm_restarted');
});

test('classifyFailure: repetition stops are terminal and not resumable', () => {
  for (const code of ['worker_repeated_action', 'worker_repeated_error']) {
    const failure = classifyFailure({ source: 'proxy', code, message: code, limit: 4, used: 4 });
    assert.equal(failure.class, 'terminal', code);
    assert.equal(failure.resumable, false, code);
    assert.equal(failure.budget, null, code);
    assert.equal(failure.code, code);
  }
});

test('classifyFailure: non-budget classes are not resumable and carry no budget', () => {
  const unauthorized = classifyFailure({ source: 'stream', message: 'unauthorized: 401' });
  assert.equal(unauthorized.class, 'terminal');
  assert.equal(unauthorized.resumable, false);
  assert.equal(unauthorized.budget, null);
  assert.equal(classifyFailure({ source: 'stream', message: '"code":"1308"' }).class, 'quota');
  assert.equal(classifyFailure({ source: 'stream', subtype: 'error_during_execution' }).class, 'terminal');
});

// SIGTERM 143, no result/terminal event at all -> exit-sourced, still classified (transient).
// The bare `code: ''` is gone -- the exit block names the signal.
test('classifyFailure: SIGTERM (exit 143), no terminal stream event -> exit-sourced, transient default', () => {
  const failure = classifyFailure({ source: 'exit', message: 'worker process exited with code 143', exit: { code: 143, signal: 'SIGTERM', kill_reason: null } });
  assert.equal(failure.source, 'exit');
  assert.equal(failure.class, 'transient');
  assert.equal(failure.http_status, null);
  assert.equal(failure.code, 'worker_signal_sigterm');
  assert.equal(failure.resumable, true);
  assert.deepEqual(failure.exit, { code: 143, signal: 'SIGTERM', kill_reason: null });
});

test('classifyFailure: 5xx with no code -> transient', () => {
  const failure = classifyFailure({ source: 'stream', message: 'upstream returned 503 Service Unavailable' });
  assert.equal(failure.class, 'transient');
  assert.equal(failure.http_status, 503);
});

test('classifyFailure: Z.AI terminal codes 1309/1311/1313 -> terminal regardless of status', () => {
  for (const code of ['1309', '1311', '1313']) {
    const failure = classifyFailure({ source: 'stream', code, message: `429 blocked {"code":${code}}` });
    assert.equal(failure.class, 'terminal', code);
  }
});

test('classifyFailure: error_during_execution subtype -> terminal', () => {
  const failure = classifyFailure({ source: 'stream', subtype: 'error_during_execution', message: 'exceeded retry limit, last status: 429 Too Many Requests' });
  assert.equal(failure.class, 'terminal');
  assert.equal(failure.code, 'error_during_execution');
});

test('classifyFailure: source defaults to "stream" unless explicitly "exit"', () => {
  assert.equal(classifyFailure({ message: 'x' }).source, 'stream');
  assert.equal(classifyFailure({ source: 'exit', message: 'x' }).source, 'exit');
  assert.equal(classifyFailure({ source: 'bogus', message: 'x' }).source, 'stream');
});

// ---- every worker death gets a name --------------------------------------------------------------

const { signalName } = require('../lib/worker-failure-classify');

// The three canonical exit shapes each resolve to a named, resumable transient code.
test('exit-sourced failures get named codes from the exit block', () => {
  const sighup = classifyFailure({ source: 'exit', exit: { code: 129, signal: null, kill_reason: null }, message: 'worker process exited with code 129' });
  assert.equal(sighup.class, 'transient');
  assert.equal(sighup.code, 'worker_signal_sighup');
  assert.equal(sighup.resumable, true);

  const sigterm = classifyFailure({ source: 'exit', exit: { code: null, signal: 'SIGTERM', kill_reason: null }, message: 'worker process exited with code null' });
  assert.equal(sigterm.code, 'worker_signal_sigterm');
  assert.equal(sigterm.class, 'transient');
  assert.equal(sigterm.resumable, true);

  const bare = classifyFailure({ source: 'exit', exit: { code: 3, signal: null, kill_reason: null }, message: 'worker process exited with code 3' });
  assert.equal(bare.code, 'worker_exit_3');
  assert.equal(bare.class, 'transient');
  assert.equal(bare.resumable, true);
  assert.equal(bare.exit.code, 3);
});

// signalName unit coverage: string, numeric, shell-convention, and unknown shapes.
test('signalName resolves strings, numeric signal values, and 128+signal exit codes', () => {
  assert.equal(signalName({ code: 1, signal: 'SIGHUP', kill_reason: null }), 'SIGHUP');
  assert.equal(signalName({ code: 1, signal: 'sigterm', kill_reason: null }), 'SIGTERM');
  assert.equal(signalName({ code: null, signal: 15, kill_reason: null }), 'SIGTERM');
  assert.equal(signalName({ code: 129, signal: null, kill_reason: null }), 'SIGHUP');
  assert.equal(signalName({ code: 137, signal: null, kill_reason: null }), 'SIGKILL');
  assert.equal(signalName({ code: 143, signal: null, kill_reason: null }), 'SIGTERM');
  assert.equal(signalName({ code: 3, signal: null, kill_reason: null }), null);
  assert.equal(signalName({ code: null, signal: 'SIGBOGUS', kill_reason: null }), 'SIGBOGUS');
  assert.equal(signalName({ code: null, signal: 'BOGUS', kill_reason: null }), null);
  assert.equal(signalName(null), null);
  assert.equal(signalName({}), null);
});

// node-pty's "no signal" is a NUMERIC 0, and os.constants.signals keys
// already start with 'SIG' — so the reverse lookups must return the key itself (never
// 'SIGSIGHUP') and an absent/zero signal must fall through to the 128 < code < 160 branch.
test("signalName handles node-pty's numeric-0 no-signal and returns bare key names", () => {
  assert.equal(signalName({ code: 129, signal: null }), 'SIGHUP');
  assert.equal(signalName({ code: 129, signal: 0 }), 'SIGHUP');
  assert.equal(signalName({ code: 129, signal: undefined }), 'SIGHUP');
  assert.equal(signalName({ code: null, signal: 15 }), 'SIGTERM'); // positive numeric still reverse-resolves
  assert.equal(signalName({ code: null, signal: 'SIGTERM' }), 'SIGTERM');
  assert.equal(signalName({ code: 3, signal: 0 }), null); // no signal, code outside 128..159
});

test("classifyFailure names exit 129 with node-pty's numeric-0 signal as worker_signal_sighup", () => {
  const failure = classifyFailure({ source: 'exit', exit: { code: 129, signal: 0, kill_reason: null }, message: 'worker process exited with code 129' });
  assert.equal(failure.code, 'worker_signal_sighup');
  assert.equal(failure.class, 'transient');
  assert.equal(failure.resumable, true);
});

// Invariant -- no exit-sourced classification of a real death ever reports `code: ''`.
test('every exit-sourced failure over a spread of exit inputs carries a non-empty code', () => {
  const exitInputs = [
    { exit: { code: 1, signal: null, kill_reason: null } },
    { exit: { code: 3, signal: null, kill_reason: null } },
    { exit: { code: 129, signal: null, kill_reason: null } },
    { exit: { code: 137, signal: 'SIGKILL', kill_reason: null } },
    { exit: { code: 143, signal: 'SIGTERM', kill_reason: null } },
    { exit: { code: null, signal: 'SIGTERM', kill_reason: null } },
    { exit: { code: null, signal: 1, kill_reason: null } },
    { exit: { code: 1, signal: null, kill_reason: 'worker_deadline_exceeded' } },
    { exit: { code: 1, signal: null, kill_reason: 'user_close' } },
    { exit: { code: 1, signal: null, kill_reason: 'ctm_shutdown' } },
  ];
  for (const { exit } of exitInputs) {
    const failure = classifyFailure({ source: 'exit', message: `worker process exited with code ${exit.code}`, exit });
    assert.equal(failure.source, 'exit');
    assert.notEqual(failure.code, '', `code must be non-empty for exit ${JSON.stringify(exit)}`);
    assert.ok(typeof failure.code === 'string' && failure.code.length > 0, `code must be a non-empty string for exit ${JSON.stringify(exit)}`);
    assert.deepEqual(failure.exit, exit);
  }
});

// killReason (the code field) still routes through the existing code-based rules --
// deadline exceeded stays budget, repetition stays terminal, and arbitrary kills stay transient.
test('killReason codes keep their existing classifications', () => {
  assert.equal(classifyFailure({ source: 'exit', code: 'worker_deadline_exceeded', message: 'x', exit: { code: 1, signal: null, kill_reason: 'worker_deadline_exceeded' } }).class, 'budget');
  assert.equal(classifyFailure({ source: 'exit', code: 'worker_deadline_exceeded', message: 'x', exit: { code: 1, signal: null, kill_reason: 'worker_deadline_exceeded' } }).resumable, true);
  assert.equal(classifyFailure({ source: 'exit', code: 'worker_repeated_action', message: 'x', exit: { code: 1, signal: null, kill_reason: 'worker_repeated_action' } }).class, 'terminal');
  assert.equal(classifyFailure({ source: 'exit', code: 'worker_repeated_error', message: 'x', exit: { code: 1, signal: null, kill_reason: 'worker_repeated_error' } }).class, 'terminal');
  assert.equal(classifyFailure({ source: 'exit', code: 'user_close', message: 'x', exit: { code: 1, signal: null, kill_reason: 'user_close' } }).class, 'transient');
  assert.equal(classifyFailure({ source: 'exit', code: 'user_close', message: 'x', exit: { code: 1, signal: null, kill_reason: 'user_close' } }).code, 'user_close');
});

const { createRequestBudget, STOP_KINDS, LEASE_CEILING } = require('../lib/model-proxy/request-budget');
const { createRequestBudgetStore, readStopRecord } = require('../lib/model-proxy/request-budget-store');
const { persistStopRecord, retireAfterStopRecord, failureForGeneration } = require('../lib/session-create/worker-budget-setup');
const { computeExitFailure } = require('../lib/session-create/worker-observability');

describe('budget stop matrix: every stop kind × harness classifies from the proxy record, never CLI text', () => {
  // Stop kinds in STOP_KINDS that are not a budget limit being hit.
  const NOT_BUDGET_STOPS = Object.freeze({
    route_contract_failed: 'the route broke its output contract (usage above the reservation); a route fault, not a limit',
    worker_token_lost: 'a resumed generation lost its proxy token; an identity fault, not a limit',
    worker_lead_stop: 'the lead asked for the stop (memda_stop_worker); class stopped, covered by the lead-stop tests below',
    worker_clock_unavailable: 'the host OS awake clock could not be read; a host fault, terminal rather than a limit',
    worker_output_allowance_incompatible: 'the request\'s own protocol minimum (a manual thinking budget needs '
      + 'budget_tokens+1 output tokens) cannot fit the cap CTM could admit; refused before any provider call, so the same '
      + 'configuration fails the same way until it is corrected',
  });

  const BASE_POLICY = { revision: 'exec-profile-v1', maxProviderRequests: 1, maxOutputTokensTotal: 10, maxOutputTokensPerRequest: 10, maxConsecutiveTruncationsNoAction: 1, deadlineMs: 1000 };

  // kind -> how to drive a real createRequestBudget to that stop.
  const ROWS = [
    // The generation's only request IS its finalizing one, so the exhausted refusal
    // below is reached after the admitted final request completes (a pending final refuses without
    // recording a stop at all -- its own test lives in oauth-proxy.test.js).
    { kind: 'provider_request_budget', guardKilled: false, drive: async (b, id) => { const a = await b.admit({ ...id, endpoint: 'generation' }); await b.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } }); await b.admit({ ...id, endpoint: 'generation' }); } },
    // The carried task output budget is already spent while the phase is still
    // working, so this is the hard output exhaustion the final reserve never turns into a
    // finalization (0 remaining cannot fit any request, final or not).
    { kind: 'provider_output_budget', guardKilled: false, carry: { priorOutputTokens: 10 },
      drive: async (b, id) => { await b.admit({ ...id, endpoint: 'generation' }); }, policy: { maxProviderRequests: 8 } },
    // The finalizing request was admitted (time trigger) and COMPLETED, with request
    // and output headroom still left -- the terminal refusal is the phase fact, not a spent cap.
    { kind: 'worker_finalization_exhausted', guardKilled: false,
      policy: { maxProviderRequests: 8, maxOutputTokensTotal: 1000, maxOutputTokensPerRequest: 10 },
      drive: async (b, id, ctx) => {
        ctx.clock += 900; // 100ms of the 1000ms effective active deadline left <= 10%
        const a = await b.admit({ ...id, endpoint: 'generation' });
        await b.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
        await b.admit({ ...id, endpoint: 'generation' });
      } },
    { kind: 'worker_deadline_exceeded', guardKilled: true, drive: async (b, id, ctx) => { ctx.clock += 5000; await ctx.timers[0].fn(); } },
    // The absolute 24 h lifetime is wall based, so this row drives an injected clock
    // whose wall reading moves while its awake reading does not.
    { kind: 'worker_absolute_deadline_exceeded', guardKilled: true,
      clock: (ctx) => ({ wallNow: () => ctx.wall, awakeNow: () => ctx.awake, source: 'injected' }),
      drive: async (b, id, ctx) => { ctx.wall += 24 * 60 * 60 * 1000; await ctx.timers[0].fn(); } },
    { kind: 'model_output_limit_exhausted', guardKilled: false, drive: async (b, id) => {
      const a = await b.admit({ ...id, endpoint: 'generation' });
      await b.complete(a.requestId, { stop: 'max_tokens', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    }, policy: { maxProviderRequests: 8, maxOutputTokensTotal: 100, maxOutputTokensPerRequest: 10 } },
    { kind: 'worker_budget_storage_error', guardKilled: true, storageFails: true, drive: async (b, id) => { await b.admit({ ...id, endpoint: 'generation' }); } },
  ];
  const HARNESSES = ['claude-code', 'codex-cli'];

  function decoyFor(kind) { return kind === 'provider_output_budget' ? 'provider_request_budget' : 'provider_output_budget'; }
  function terminalFor(harness, decoy) {
    return harness === 'claude-code'
      ? { ok: false, subtype: 'error_during_execution', message: `API Error: 403 {"type":"error","error":{"type":"${decoy}","message":"${decoy}"}}` }
      : { ok: false, message: `unexpected status 403 Forbidden: ${decoy}, url: http://127.0.0.1:1/r/x/v1/responses` };
  }

  // A minimal db over one in-memory worker row. `writes` records every mutation the code under test
  // attempts -- the patch AND the optional third `options` argument -- so a wiring case can observe the
  // bound generation predicate itself instead of inferring it from the merged row.
  function fakeDb(id, generation) {
    const row = { id, generation, runtime_json: '{}' };
    const writes = [];
    return {
      row, writes,
      getWorkerSession: () => row,
      updateWorkerSession: (_id, patch, options) => {
        writes.push({ id: _id, patch, options });
        return Object.assign(row, patch);
      },
    };
  }
  const runtimeOf = (db) => JSON.parse(db.row.runtime_json);

  // Classify exactly as getWorkerStatus does.
  function statusFailure(runtime, generation, terminal, killReason) {
    return failureForGeneration(runtime, generation) ?? computeExitFailure({ terminal, exitCode: 1, killReason });
  }

  async function driveStop(row, { lease } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-matrix-'));
    const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1', harness: 'codex-cli' };
    let store = createRequestBudgetStore({ identity, dataDir });
    if (row && row.storageFails) store = { ...store, append: async () => { throw new Error('disk full'); } };
    const ctx = { clock: 1000, wall: 1000, awake: 500, timers: [] };
    const budget = createRequestBudget({
      identity, policy: { ...BASE_POLICY, ...((row && row.policy) || {}) }, store,
      ...(row && row.clock ? { clock: row.clock(ctx) } : { now: () => ctx.clock }),
      // A row may start from a spent carried task budget (the hard-exhaustion case).
      ...(row && row.carry ? { carry: row.carry } : {}),
      setTimer: (fn, ms) => { const h = { fn, ms, unref() { return h; } }; ctx.timers.push(h); return h; }, clearTimer: () => {},
    });
    if (row) await row.drive(budget, identity, ctx);
    return { dataDir, identity, budget, ctx };
  }

  {
    let priorDataDir;
    const dirs = [];
    before(() => { priorDataDir = process.env.CTM_DATA_DIR; });
    after(() => {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = priorDataDir;
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('the table covers every budget-class kind in STOP_KINDS plus the storage error', () => {
      for (const kind of Object.keys(NOT_BUDGET_STOPS)) assert.ok(STOP_KINDS.includes(kind), `${kind} is a STOP_KIND`);
      const expected = STOP_KINDS.filter((kind) => !(kind in NOT_BUDGET_STOPS)).sort();
      assert.deepEqual(ROWS.map((row) => row.kind).sort(), expected, 'a STOP_KIND without a matrix row (or a NOT_BUDGET_STOPS reason) fails here');
      assert.equal(ROWS.length * HARNESSES.length, 14); // 7 budget-class kinds x 2 harnesses
    });

    for (const row of ROWS) {
      for (const harness of HARNESSES) {
        it(`${row.kind} x ${harness}: the journaled record, not the CLI text, decides`, async () => {
          const { dataDir, identity } = await driveStop(row);
          dirs.push(dataDir);
          process.env.CTM_DATA_DIR = dataDir;
          const record = await readStopRecord({ ctmSessionId: identity.ctmSessionId, generation: 1, dataDir });
          const decoy = decoyFor(row.kind);
          const terminal = terminalFor(harness, decoy);
          const killReason = row.guardKilled ? 'worker_budget_stop' : null;
          const db = fakeDb(identity.ctmSessionId, 1);

          if (row.storageFails) {
            assert.equal(record, null, 'a failed append leaves no record');
            assert.equal(await persistStopRecord(db, identity.ctmSessionId, 1), null);
            const failure = statusFailure(runtimeOf(db), 1, terminal, killReason);
            assert.equal(failure.class, 'terminal');
            assert.equal(failure.code, 'worker_budget_storage_error');
            assert.notEqual(failure.code, decoy);
            return;
          }

          assert.ok(record, 'the stop is journaled before the refusal resolves');
          assert.equal(record.kind, row.kind);
          // The exit path persists the record into the worker row; retireAfterStopRecord does it for a proxied recipe.
          // The retirement carries
          // the generation it read BEFORE the await into the callback, and the stop copy is fenced by that same
          // generation. Both wires are observed here, so dropping either one -- the callback target or the third
          // updateWorkerSession argument -- fails this case instead of silently copying a stop unfenced.
          let ran = false;
          let callbackTarget;
          await retireAfterStopRecord(() => db, identity.ctmSessionId, () => ({ requestPolicy: BASE_POLICY, route: 'route-x' }), (target) => { ran = true; callbackTarget = target; });
          assert.ok(ran, 'run() follows the persist');
          assert.equal(typeof callbackTarget, 'number', 'run() receives the captured target generation, never the record it moved');
          assert.equal(callbackTarget, 1, 'the target is the numeric generation read before the await');
          assert.equal(db.writes.length, 1, 'the stop copy is the only write on this path');
          assert.deepEqual(Object.keys(db.writes[0].options ?? {}), ['expectedGeneration'], 'the copy carries exactly the generation fence and nothing else');
          assert.equal((db.writes[0].options ?? {}).expectedGeneration, 1);
          const runtime = runtimeOf(db);
          assert.deepEqual(runtime.requestBudget.stop, record);

          const failure = statusFailure(runtime, 1, terminal, killReason);
          assert.equal(failure.class, 'budget');
          assert.equal(failure.resumable, true);
          assert.equal(failure.code, row.kind);
          assert.notEqual(failure.code, decoy);
          assert.deepEqual(failure.budget, { kind: row.kind, limit: record.limit, used: record.used, unit: record.unit, lease: 1, lease_ceiling: 8, reason: 'no_progress' });
        });
      }
    }

    it('a budget at the lease ceiling reports reason=ceiling with limit = base x 8', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-matrix-'));
      dirs.push(dataDir);
      const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1', harness: 'codex-cli' };
      const budget = createRequestBudget({
        identity, policy: { ...BASE_POLICY, maxProviderRequests: 2, maxOutputTokensTotal: 1000, maxOutputTokensPerRequest: 1, deadlineMs: 1e9 },
        store: createRequestBudgetStore({ identity, dataDir }), setTimer: () => null,
      });
      for (const lease of [2, 3, 4, 5, 6, 7, 8]) assert.equal((await budget.renewLease({ generation: 1, lease })).accepted, true);
      for (let i = 0; i < 2 * LEASE_CEILING; i += 1) {
        const admission = await budget.admit({ ...identity, endpoint: 'generation' });
        assert.equal(admission.accepted, true);
        // The LAST admission (the 16th here, one request of headroom) is this generation's ONE
        // finalizing request, so every admitted request must COMPLETE before the refusal below --
        // otherwise that refusal is honestly the in-flight-final guard (worker_finalization_exhausted,
        // unit 'none'), not the exhausted request budget at the lease ceiling this case is about.
        await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
      }
      assert.equal((await budget.admit({ ...identity, endpoint: 'generation' })).code, 'provider_request_budget');
      process.env.CTM_DATA_DIR = dataDir;
      const db = fakeDb(identity.ctmSessionId, 1);
      const record = await persistStopRecord(db, identity.ctmSessionId, 1);
      assert.equal(record.limit, 2 * LEASE_CEILING);
      const failure = statusFailure(runtimeOf(db), 1, terminalFor('codex-cli', 'provider_output_budget'), null);
      assert.equal(failure.class, 'budget');
      assert.equal(failure.budget.reason, 'ceiling');
      assert.equal(failure.budget.limit, 2 * 8);
      assert.equal(failure.budget.lease, 8);
    });

    it('with no stop on the runtime (a missing persist) the request x codex row is NOT budget -- the honest no-record answer is terminal', async () => {
      const row = ROWS[0];
      const { dataDir, identity } = await driveStop(row);
      dirs.push(dataDir);
      assert.ok(await readStopRecord({ ctmSessionId: identity.ctmSessionId, generation: 1, dataDir }), 'the proxy did journal the stop');
      const runtime = { requestBudget: {} }; // persistStopRecord never ran: runtime.requestBudget.stop is absent
      assert.equal(failureForGeneration(runtime, 1), null);
      const failure = statusFailure(runtime, 1, terminalFor('codex-cli', decoyFor(row.kind)), null);
      assert.notEqual(failure.class, 'budget');
      assert.equal(failure.class, 'terminal');
      assert.notEqual(failure.code, row.kind);
    });

    // ---- A refused mutation is observation only. The bound predicate can match zero rows, and
    // the boolean result already reports that refusal -- it is never a saved stop, and the return
    // value stays the record the helper READ (never a persistence receipt).
    it('a false storage result grants no mutation authority -- the return stays the observed record and the runtime is untouched', async () => {
      const { dataDir, identity } = await driveStop(ROWS[0]);
      dirs.push(dataDir);
      process.env.CTM_DATA_DIR = dataDir;
      const journaled = await readStopRecord({ ctmSessionId: identity.ctmSessionId, generation: 1, dataDir });
      assert.ok(journaled, 'the proxy really journaled this generation\'s stop');
      assert.equal(journaled.kind, ROWS[0].kind);
      const row = { id: identity.ctmSessionId, generation: 1, runtime_json: '{}' };
      const writes = [];
      const refusingDb = {
        getWorkerSession: () => row,
        // The bound predicate matched no row: nothing is applied, and the result says so.
        updateWorkerSession: (_id, patch, options) => { writes.push({ patch, options }); return false; },
      };
      const record = await persistStopRecord(refusingDb, identity.ctmSessionId, 1);
      assert.ok(record, 'a refused mutation still reports the record it observed');
      assert.equal(typeof record, 'object');
      assert.equal(record.type, 'stop');
      assert.deepEqual(record, journaled, 'the return value is the observed journal record, not a persistence receipt');
      assert.equal(row.runtime_json, '{}', 'a false result must not be read as saved: the row runtime is unchanged');
      assert.equal(writes.length, 1, 'the copy is attempted exactly once, under the generation fence');
      assert.deepEqual(Object.keys(writes[0].options ?? {}), ['expectedGeneration'], 'the refused copy still carries exactly the generation fence');
      assert.equal((writes[0].options ?? {}).expectedGeneration, 1);
    });

    // ---- The captured target survives the await even
    // when the stop read finds NOTHING. persistStopRecord returns null there, so a callback wired to
    // its result would receive null and re-read the row for a generation -- exactly the migration
    // this contract forbids. These two worlds append no stop at all, so the only thing under test is
    // the identity the helper passes on: the numeric generation it read before the await.
    it('with no stop record a matching row still retires, and the callback gets the captured numeric generation', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-matrix-'));
      dirs.push(dataDir);
      const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1', harness: 'codex-cli' };
      process.env.CTM_DATA_DIR = dataDir;
      // A real journal world for this identity with nothing appended: the null below is a real read of
      // a real empty world, not a fake's null and not an unreadable journal.
      const store = createRequestBudgetStore({ identity, dataDir });
      assert.deepEqual(await store.read(), [], 'this world has no stop record to move');
      assert.equal(fs.existsSync(store.filePath), false, 'nothing was appended to this generation\'s journal');
      assert.equal(await readStopRecord({ ctmSessionId: identity.ctmSessionId, generation: 1, dataDir }), null);

      const db = fakeDb(identity.ctmSessionId, 1);
      let ran = false;
      let target;
      await retireAfterStopRecord(() => db, identity.ctmSessionId, () => ({ requestPolicy: BASE_POLICY, route: 'route-x' }), (arg) => { ran = true; target = arg; });
      assert.ok(ran, 'a matching row retires even with no record: the callback is the retirement, not the record copy');
      assert.equal(typeof target, 'number', 'the callback gets the captured target generation, never the null the read returned');
      assert.equal(target, 1);
      assert.equal(db.writes.length, 0, 'no record means no stop copy');
      assert.equal(db.row.runtime_json, '{}', 'a record-less retirement writes nothing into the row');
    });

    it('a row that moves to generation 2 before the awaited stop read resolves never runs the generation-1 callback', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-matrix-'));
      dirs.push(dataDir);
      const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1', harness: 'codex-cli' };
      process.env.CTM_DATA_DIR = dataDir;
      const store = createRequestBudgetStore({ identity, dataDir });
      assert.deepEqual(await store.read(), [], 'the generation-1 world has no stop appended');

      const db = fakeDb(identity.ctmSessionId, 1);
      const successorRuntime = JSON.stringify({ generation: 2, requestBudget: {} });
      let ran = false;
      let target = null;
      const pending = retireAfterStopRecord(() => db, identity.ctmSessionId, () => ({ requestPolicy: BASE_POLICY, route: 'route-x' }), (arg) => { ran = true; target = arg; });
      // The SAME synchronous turn, before the awaited stop read can resolve: the successor takes the row
      // over -- a new numeric generation and a fresh runtime. The retirement captured generation 1, so it
      // must neither run its callback nor touch the successor's runtime.
      db.row.generation = 2;
      db.row.runtime_json = successorRuntime;
      await pending;
      assert.equal(ran, false, 'the deferred callback belongs to generation 1: it must not retire the generation-2 successor');
      assert.equal(target, null);
      assert.equal(db.row.generation, 2);
      assert.equal(db.row.runtime_json, successorRuntime, 'the successor runtime is untouched');
      assert.equal(db.writes.length, 0, 'no stop copy reached the successor row');
    });
  }
});

// The proxy-recorded Retry-After rides through the classifier.
test('classifyFailure carries an explicit retry_after_ms on a transient 429 and stays null without it', () => {
  const base = { source: 'stream', http_status: 429, message: 'rate limited' };
  assert.equal(classifyFailure(base).class, 'transient');
  assert.equal(classifyFailure(base).retry_after_ms, null);
  assert.equal(classifyFailure({ ...base, retry_after_ms: 15000 }).retry_after_ms, 15000);
  assert.equal(classifyFailure({ ...base, retry_after_ms: 0 }).retry_after_ms, 0);
  assert.equal(classifyFailure({ ...base, retry_after_ms: -1 }).retry_after_ms, null);
  assert.equal(classifyFailure({ ...base, retry_after_ms: 1.5 }).retry_after_ms, null);
});

// ---- Lead stop -------------------------------------
describe('worker_lead_stop classification', () => {
  const NEXT = 'You stopped this worker; read its diff, then resume it with a corrective message or delegate a new brief.';

  it('classifyFailure({code:worker_lead_stop}) is class stopped, resumable, with the lead next_step; a supplied stop object rides through', () => {
    const bare = classifyFailure({ code: 'worker_lead_stop' });
    assert.equal(bare.class, 'stopped');
    assert.equal(bare.resumable, true);
    assert.equal(bare.next_step, NEXT);
    assert.equal(nextStepFor({ klass: 'stopped' }), NEXT);
    const stop = { mode: 'now', reason: 'off scope', requested_at_ms: 5, requested_by: 'lead-1' };
    assert.deepEqual(classifyFailure({ source: 'exit', code: 'worker_lead_stop', stop }).stop, stop);
    assert.equal('stop' in bare, false);
  });

  it('computeExitFailure({killReason:worker_lead_stop}) reads the journaled record, falls back to runtime leadStop, then to an empty stop; never a storage error', () => {
    const record = { mode: 'after_turn', reason: 'stalled', at: 77, requestedBy: 'lead-1' };
    const exit = { code: 143, signal: 'SIGTERM', kill_reason: 'worker_lead_stop' };
    const fromJournal = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop', stopRecord: record });
    assert.equal(fromJournal.class, 'stopped');
    assert.equal(fromJournal.code, 'worker_lead_stop');
    assert.equal(fromJournal.resumable, true);
    assert.equal(fromJournal.message, 'stopped by the lead');
    assert.deepEqual(fromJournal.exit, exit);
    assert.deepEqual(fromJournal.stop, { mode: 'after_turn', reason: 'stalled', requested_at_ms: 77, requested_by: 'lead-1' });
    const proxyless = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop', leadStop: record });
    assert.deepEqual(proxyless.stop, fromJournal.stop);
    const none = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop' });
    assert.equal(none.code, 'worker_lead_stop');
    assert.notEqual(none.code, 'worker_budget_storage_error');
    assert.deepEqual(none.stop, { mode: null, reason: null, requested_at_ms: null, requested_by: null });
  });

  it('main path: a journaled lead stop on the runtime carries mode/reason/requested_at_ms/requested_by through failureForGeneration', () => {
    const runtime = { requestBudget: { stop: { generation: 1, kind: 'worker_lead_stop', mode: 'now', reason: 'off-brief', requestedBy: 'lead-1', at: 123, limit: null, used: null, unit: 'lead', lease: 1, leaseCeiling: 4 } } };
    const failure = failureForGeneration(runtime, 1);
    assert.equal(failure.class, 'stopped');
    assert.equal(failure.resumable, true);
    assert.deepEqual(failure.stop, { mode: 'now', reason: 'off-brief', requested_at_ms: 123, requested_by: 'lead-1' });
  });

  it('proxyless: runtime.leadStop reaches computeExitFailure with the same stop block', () => {
    const runtime = { leadStop: { type: 'stop', kind: 'worker_lead_stop', mode: 'now', reason: 'off-brief', requestedBy: 'lead-1', at: 123 } };
    const failure = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop', stopRecord: runtime.requestBudget?.stop ?? null, leadStop: runtime.leadStop ?? null });
    assert.deepEqual(failure.stop, { mode: 'now', reason: 'off-brief', requested_at_ms: 123, requested_by: 'lead-1' });
  });

  it('a journaled worker_lead_stop on the runtime classifies stopped (not the terminal override) through failureForGeneration', () => {
    const runtime = { requestBudget: { stop: { generation: 1, kind: 'worker_lead_stop', limit: null, used: null, unit: 'lead', lease: 1, leaseCeiling: 4 } } };
    const failure = failureForGeneration(runtime, 1);
    assert.equal(failure.class, 'stopped');
    assert.equal(failure.resumable, true);
    assert.equal(failure.next_step, NEXT);
  });
});

// ---- Host-loss classification ----------
// A pooled session host shut down under its workers emits `hostClosed: true` on every exit it
// held. Without a name for it the exit was a bare `worker_exit_1` -- indistinguishable from a CLI
// crash -- so the lead could only guess ("most likely when this session restarted"). With it, the
// failure says the host was lost and names the resume that fixes it.
describe('host-loss classification', () => {
  const HOST_LOST_NEXT = "The worker's session host was shut down under it (not a worker bug). Resume it with memda_resume_worker; its transcript is intact.";

  it('computeExitFailure({exitCode:1, hostClosed:true, terminal:null}) is worker_host_lost, transient, resumable, with the resume next_step', () => {
    const failure = computeExitFailure({ terminal: null, exitCode: 1, hostClosed: true });
    assert.equal(failure.code, 'worker_host_lost');
    assert.equal(failure.class, 'transient');
    assert.equal(failure.resumable, true);
    assert.equal(failure.next_step, HOST_LOST_NEXT);
    assert.match(failure.next_step, /memda_resume_worker/);
    assert.equal(failure.message, "the worker's session host was shut down under it");
    assert.equal(failure.source, 'exit');
    assert.deepEqual(failure.exit, { code: 1, signal: null, kill_reason: null, host_closed: true });
  });

  it('classifyFailure({source:exit, code:worker_host_lost}) is transient and resumable even with no exit block', () => {
    const failure = classifyFailure({ source: 'exit', code: 'worker_host_lost', message: 'x' });
    assert.equal(failure.class, 'transient');
    assert.equal(failure.resumable, true);
    assert.equal(failure.next_step, HOST_LOST_NEXT);
    assert.equal(nextStepFor({ code: 'worker_host_lost' }), HOST_LOST_NEXT);
  });

  it('exitCode 1 WITHOUT hostClosed is still worker_exit_1 (a host loss is never inferred)', () => {
    const failure = computeExitFailure({ terminal: null, exitCode: 1 });
    assert.equal(failure.code, 'worker_exit_1');
    assert.notEqual(failure.code, 'worker_host_lost');
    assert.equal(failure.class, 'transient');
    assert.equal(failure.resumable, true);
    const explicitlyFalse = computeExitFailure({ terminal: null, exitCode: 1, hostClosed: false });
    assert.equal(explicitlyFalse.code, 'worker_exit_1');
  });

  it('hostClosed:true with killReason worker_lead_stop is still worker_lead_stop', () => {
    const failure = computeExitFailure({ terminal: null, exitCode: 143, exitSignal: 'SIGTERM', killReason: 'worker_lead_stop', hostClosed: true });
    assert.equal(failure.code, 'worker_lead_stop');
    assert.equal(failure.class, 'stopped');
    assert.equal(failure.resumable, true);
    // The lead stop's own exit block is unchanged -- no host_closed key is smuggled in.
    assert.equal('host_closed' in (failure.exit || {}), false);
  });

  it('boundary: a terminal ok:true still suppresses both branches; hostClosed never invents a failure', () => {
    assert.equal(computeExitFailure({ terminal: { ok: true }, exitCode: 1, hostClosed: true }), null);
  });
});
