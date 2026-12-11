'use strict';

// The in-memory freshness-debt loop gets a ceiling. Before this change _drainConversationFreshnessDebt
// DELETED the entry before dispatching, so the re-mark that runs after a failed import read
// `prev = {}` and restarted attempts at 0 — DEBT_ATTEMPT_CEILING was never reached and each stuck
// source was re-dispatched as a base-writer op every 5 s.
//
// The loop's private functions live in server.js's 63k-line module scope, so — like
// tests/conversation-freshness-retry.test.js — the decision is tested through the pure helper the
// server now calls (lib/conversation-freshness-retry.js) plus a source pin on the wiring.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isAdmissionRefusal,
  decideFreshnessDebtRetry,
  permanentImportFaultCause,
} = require('../lib/conversation-freshness-retry');
const { DEBT_ATTEMPT_CEILING, classifyPermanentFault } = require('../lib/conversation-source-registry');

const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// Mirrors _drainConversationFreshnessDebt + _markConversationFreshnessDebt for one source: the drain
// increments the attempts map BEFORE the dispatch, the post-dispatch re-mark decides with
// `refused: isAdmissionRefusal(cause)`, and the drain hands a refused attempt back (`attempts - 1`).
function runDebtLoop({ refusalTicks, refusedCause, failureCause, ceiling = DEBT_ATTEMPT_CEILING }) {
  let carried = 0;          // _conversationFreshnessDebtAttempts.get(sourceId) || entry.attempts
  let refusals = 0;
  let dispatches = 0;
  let parkedDuringStorm = false;
  let decision = null;
  for (let tick = 0; tick < refusalTicks; tick += 1) {
    const attempts = carried + 1;                                     // drain increments before dispatch
    const refused = isAdmissionRefusal(refusedCause);
    decision = decideFreshnessDebtRetry({ prevAttempts: attempts, cause: refusedCause, ceiling, refused });
    if (decision.park) { parkedDuringStorm = true; break; }
    refusals += 1;
    carried = refused ? attempts - 1 : attempts;                      // the drain gives a refusal back
  }
  const carriedAfterStorm = carried;
  for (let tick = 0; tick < 200; tick += 1) {
    const attempts = carried + 1;
    decision = decideFreshnessDebtRetry({ prevAttempts: attempts, cause: failureCause, ceiling });
    dispatches += 1;
    carried = attempts;
    if (decision.park) break;
  }
  return { refusals, dispatches, carriedAfterStorm, decision, parkedDuringStorm };
}

function serverFunctionBody(name) {
  const start = SERVER_SRC.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} exists in server.js`);
  const end = SERVER_SRC.indexOf('\n}\n', start);
  assert.ok(end > start, `${name} body is extractable`);
  return SERVER_SRC.slice(start, end);
}

test('classifyPermanentFault names the two faults the debt loop retried forever', () => {
  assert.equal(classifyPermanentFault({ code: 'E_NO_JSONL_PATH' }), 'missing-source-path');
  assert.equal(
    classifyPermanentFault({ message: 'memda-session-rows-nocache-refresh:aaaa:no-jsonl-path' }),
    'missing-source-path',
  );
  assert.equal(classifyPermanentFault({ code: 'E_CROSS_TAB_CLAIM' }), 'cross-tab-claim');
  assert.equal(
    classifyPermanentFault({ message: 'agent_session_id x is already claimed by ctm_session y' }),
    'cross-tab-claim',
  );
  // Still retryable — these must NOT park.
  assert.equal(classifyPermanentFault({ message: 'socket hang up' }), null);
  assert.equal(classifyPermanentFault({ code: 'EACCES' }), null);
  assert.equal(classifyPermanentFault({ message: 'READ_POOL_UNAVAILABLE' }), null);
  // The debt loop only carries a string, never the Error object, so the code has to classify too.
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 0, cause: 'E_CROSS_TAB_CLAIM', ceiling: 5 }).classification, 'cross-tab-claim');
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 0, cause: 'E_NO_JSONL_PATH', ceiling: 5 }).classification, 'missing-source-path');
});

test('a permanent no-jsonl-path failure parks on the first mark, no attempt budget spent', () => {
  const decision = decideFreshnessDebtRetry({
    prevAttempts: 0,
    cause: 'no-jsonl-path',
    ceiling: DEBT_ATTEMPT_CEILING,
  });
  assert.equal(decision.classification, 'missing-source-path');
  assert.equal(decision.park, true);
  assert.equal(decision.attempts, 0);

  assert.equal(permanentImportFaultCause([{ sourceId: 's', reason: 'no-jsonl-path' }]), 'no-jsonl-path');
  assert.equal(permanentImportFaultCause([{ sourceId: 's', error: 'E_CROSS_TAB_CLAIM' }]), 'E_CROSS_TAB_CLAIM');
  assert.equal(permanentImportFaultCause([{ sourceId: 's', reason: 'no-agent-session' }]), '');
});

test('a transient failure is dispatched exactly DEBT_ATTEMPT_CEILING times, then parked', () => {
  let carried = 0;
  let dispatches = 0;
  let decision = null;
  for (let tick = 0; tick < 100; tick += 1) {
    // The drain increments the attempts map BEFORE it deletes the entry and dispatches, and the
    // re-mark that follows a failed import hands that count straight back in as prevAttempts.
    decision = decideFreshnessDebtRetry({
      prevAttempts: carried,
      cause: 'bind EADDRINUSE',
      ceiling: DEBT_ATTEMPT_CEILING,
    });
    if (decision.park) break;
    dispatches += 1;
    carried = dispatches;
  }
  assert.equal(decision.park, true, 'the loop terminates');
  assert.equal(dispatches, DEBT_ATTEMPT_CEILING, `dispatched ${DEBT_ATTEMPT_CEILING} times, not forever`);
  assert.equal(decision.attempts, DEBT_ATTEMPT_CEILING, 'the carried count survives the drain delete');
  assert.equal(decision.classification, null);
});

test('a ceiling of 1 parks after the first dispatch; a non-positive ceiling still parks', () => {
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 0, cause: '', ceiling: 1 }).park, false);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 1, cause: '', ceiling: 1 }).park, true);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 0, cause: '', ceiling: 0 }).park, false);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 1, cause: '', ceiling: 0 }).park, true);
  assert.equal(decideFreshnessDebtRetry({}).attempts, 0);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: -3, cause: '', ceiling: 5 }).attempts, 0);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: '4', cause: '', ceiling: 5 }).park, false);
});

test('the drain carries attempts across its delete and skips parked entries', () => {
  const mark = serverFunctionBody('_markConversationFreshnessDebt');
  assert.match(mark, /_conversationFreshnessDebtAttempts\.get\(id\)/);
  assert.match(mark, /ceiling: DEBT_ATTEMPT_CEILING/);
  assert.match(mark, /parked: true, parkedAt/);
  assert.match(mark, /\[targeted-import\] parked source=\$\{id\.slice\(0, 8\)\} attempts=\$\{attempts\}/);
  assert.doesNotMatch(mark, /attempts: Number\(prev\.attempts \|\| 0\)/, 'attempts no longer restart at 0');
  // A parked entry is stored, not scheduled; an unparked one still schedules its drain.
  assert.match(mark, /if \(!park\) \{[\s\S]*?_scheduleConversationFreshnessDebtDrain\('debt-recorded', 5000\);/);

  const drain = serverFunctionBody('_drainConversationFreshnessDebt');
  assert.match(drain, /const attempts = Number\(payload\.attempts \|\| 0\) \+ 1;\n {4}_conversationFreshnessDebtAttempts\.set\(sourceId, attempts\);\n {4}_conversationFreshnessDebt\.delete\(sourceId\);/,
    'the attempts map is written before the entry is deleted');
  assert.match(drain, /\.filter\(\(\[, entry\]\) => entry\?\.parked !== true\)/, 'parked entries are never dispatched');
});

test('snapshot exposes parked, clear empties both maps, parked never keeps the timer alive', () => {
  assert.match(SERVER_SRC, /^\s*parked: x\.parked === true,$/m, '_conversationFreshnessDebtSnapshot() includes parked');

  const clear = serverFunctionBody('_clearConversationFreshnessDebt');
  assert.match(clear, /_conversationFreshnessDebt\.delete\(id\)/);
  assert.match(clear, /_conversationFreshnessDebtAttempts\.delete\(id\)/);

  const pending = serverFunctionBody('_conversationFreshnessDebtPendingCount');
  assert.match(pending, /entry\?\.parked !== true/);
  assert.match(SERVER_SRC, /if \(_conversationFreshnessDebtDrainTimer \|\| _conversationFreshnessDebtPendingCount\(\) === 0\) return;/);
  assert.match(SERVER_SRC, /if \(_conversationFreshnessDebtPendingCount\(\) > 0\) \{/,
    'the drain tail does not reschedule itself for a fully parked map');
});

test('the importFailed re-mark carries the permanent per-source cause', () => {
  assert.match(SERVER_SRC, /\}, permanentImportFaultCause\(importResults\) \|\| 'import_incomplete'\);/);
});

// Live bug: many sources parked inside a restart
// with a load_pressure park. Every one of those five
// "attempts" was an admission refusal — requestTargetedConversationImport returns
// `{ accepted: false, skipped: 'load_pressure' }` before any worker op runs — yet each refusal spent
// the DEBT_ATTEMPT_CEILING budget, so the boot restore storm (longer than 5 × 5 s) parked the source
// for the whole process lifetime. Rule: a refusal at admission is not an attempt.
test('a boot-storm admission refusal is not an attempt — 100 refusals never park and spend nothing', () => {
  for (const refusedCause of ['load_pressure', 'ingest_parked']) {
    const run = runDebtLoop({ refusalTicks: 100, refusedCause, failureCause: 'bind EADDRINUSE' });
    assert.equal(run.refusals, 100, `${refusedCause}: the storm was driven for 100 ticks`);
    assert.equal(run.carriedAfterStorm, 0, `${refusedCause}: the carried count stays 0 across 100 refusals`);
    assert.equal(run.parkedDuringStorm, false, `${refusedCause}: the source never parks during the storm`);
    assert.equal(run.dispatches, DEBT_ATTEMPT_CEILING,
      `${refusedCause}: after the storm it parks after exactly DEBT_ATTEMPT_CEILING real dispatches`);
    assert.equal(run.decision.park, true, `${refusedCause}: real failures still terminate the loop`);
    assert.equal(run.decision.attempts, DEBT_ATTEMPT_CEILING);
    assert.equal(run.decision.classification, null, `${refusedCause}: a transient failure is no permanent fault`);
  }
});

test('isAdmissionRefusal names exactly the two door refusals, whitespace-trimmed', () => {
  for (const cause of ['load_pressure', 'ingest_parked', ' load_pressure ', ' ingest_parked ']) {
    assert.equal(isAdmissionRefusal(cause), true, `${JSON.stringify(cause)} is a refusal at admission`);
  }
  for (const cause of ['', '   ', undefined, null, 'import_incomplete', 'low-progress', 'E_CROSS_TAB_CLAIM',
    'load_pressure:x', 'bind EADDRINUSE', 'ingest_parked_now']) {
    assert.equal(isAdmissionRefusal(cause), false, `${JSON.stringify(cause)} is not a refusal at admission`);
  }
});

test('the exemption comes from the refusal flag, not from the cause text', () => {
  const refused = decideFreshnessDebtRetry({ prevAttempts: 99, cause: 'load_pressure', ceiling: 5, refused: true });
  assert.equal(refused.park, false, 'a refusal never parks, however large the carried count');
  assert.equal(refused.attempts, 99, 'the refusal still normalizes the count it was handed');
  assert.equal(refused.classification, null);

  const unmarked = decideFreshnessDebtRetry({ prevAttempts: 99, cause: 'load_pressure', ceiling: 5 });
  assert.equal(unmarked.park, true, 'without the flag the same cause text still parks at the ceiling');

  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 4, cause: 'load_pressure', ceiling: 5, refused: false }).park, false);
  assert.equal(decideFreshnessDebtRetry({ prevAttempts: 4, cause: '', ceiling: 5, refused: true }).park, false);
});

test('the re-mark passes the refusal flag from its cause argument, the drain gives the attempt back', () => {
  const mark = serverFunctionBody('_markConversationFreshnessDebt');
  assert.match(mark, /refused: isAdmissionRefusal\(cause\),/);
  assert.doesNotMatch(mark, /isAdmissionRefusal\(effectiveCause\)/,
    'the prev.cause fallback must not let a later real failure inherit the exemption');
  assert.match(SERVER_SRC,
    /const \{ conversationFreshnessRetryReason, isAdmissionRefusal, isOutstandingImportResult,/,
    'server.js imports the predicate from lib/conversation-freshness-retry.js');

  const drain = serverFunctionBody('_drainConversationFreshnessDebt');
  assert.match(drain, /result\?\.accepted === false && isAdmissionRefusal\(result\.skipped\)/);
  assert.match(drain, /if \(refusedAtAdmission\) _conversationFreshnessDebtAttempts\.set\(sourceId, attempts - 1\);/);
  assert.match(drain, /attempts: refusedAtAdmission \? attempts - 1 : Math\.max\(attempts, Number\(latest\.attempts \|\| 0\)\)/);
  // A refused dispatch keeps today's spacing: it stays pending and retries in 5 s.
  assert.match(drain, /notBefore: Date\.now\(\) \+ 5000/);
  assert.match(drain, /nextDelayMs = Math\.min\(nextDelayMs, 5000\)/);
});
