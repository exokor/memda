'use strict';
// @test-inputs: ../public/index.html ../lib/prompt-submission-contract.js ../public/js/index/
// Queue Builder failure honesty: visible failed state, working Retry, no silent no-ops.
//
// Before this change, a `failed` queue item rendered identical to `pending` (the
// `qp*` render iconMap had no `failed` entry), the `↻` Retry button only rendered for
// `sent` items (failed items had none), a RETRYABLE send failure silently reverted the
// item to bare `pending` (indistinguishable from "never sent", and the server
// drain that now auto-retries it was invisible), pressing Send while a send was already
// in flight was a silent no-op, and the "Failed to send" toast had no dedup key so
// repeated failures stacked. Source-gate style (see tests/busy-refusal-screen-truth.test.js):
// these assert on the actual source of `renderQpItems`/`sendQueueFromPanel` rather than
// re-implementing the DOM.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const dashboard = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const queueSubmissionReconcile = require('../public/js/queue-panel-submission-reconcile');

// Migrated to the shared, string/comment-masking
// slicer (was an ad-hoc brace-counter with no masking -- a `{`/`}` inside a string
// or comment inside the function body would have desynced it).
const { extractFunctionSource } = require('./helpers/source-slice.js');
function extractFunction(name) {
  return extractFunctionSource(dashboard, name, { kind: 'function' }).text;
}

const renderQpItemsSrc = extractFunction('renderQpItems');
const sendQueueFromPanelSrc = extractFunction('sendQueueFromPanel');

// Live qpItemIsPending, evaluated from the actual source (not re-implemented)
// so a regression in the real predicate fails this file.
const qpItemStatusSrc = extractFunction('qpItemStatus');
const qpItemIsPendingSrc = extractFunction('qpItemIsPending');
const qpItemIsPendingLike = new Function(
  `${qpItemStatusSrc}\n${qpItemIsPendingSrc}\nreturn qpItemIsPending;`
)();

// ---- failed is visible (icon + distinct row + working Retry) ----

test('the qp* render iconMap defines a non-empty glyph for failed', () => {
  const iconMapMatch = /const iconMap = \{[^}]*\};/.exec(renderQpItemsSrc);
  assert.ok(iconMapMatch, 'renderQpItems must define its iconMap');
  const failedMatch = /failed:\s*'([^']+)'/.exec(iconMapMatch[0]);
  assert.ok(failedMatch, 'iconMap must have a failed: entry');
  assert.ok(failedMatch[1].length > 0, 'the failed glyph must be non-empty');
});

test('failed rows get a distinct class/border treatment, not the plain qp-item look', () => {
  assert.ok(renderQpItemsSrc.includes('isFailed'), 'row render must compute an isFailed flag');
  assert.ok(renderQpItemsSrc.includes('qp-item-failed'), 'failed rows must carry a distinguishing class');
});

// A failed send is
// NEVER a terminal state a user has to notice and manually retry -- Send Next
// scans the item again on its own. The ↻ button is retry-by-hand for a
// terminal 'sent' item only; an unsent item's history renders as a dim
// "last attempt" line, not a red "failed" row demanding action.
test('the retry (↻) affordance is scoped to sent items, not unsent history', () => {
  const retryButtonMatch = /\$\{[^}]*resendQpItem\([^)]*\)[^}]*\}/.exec(renderQpItemsSrc);
  assert.ok(retryButtonMatch, 'the resendQpItem button conditional must exist');
  assert.ok(
    /isSent && !isEditing/.test(retryButtonMatch[0]),
    'the retry-button render condition must be scoped to isSent'
  );
  assert.ok(
    !/isSent \|\| isFailed/.test(renderQpItemsSrc),
    'the retry button must no longer be gated on isFailed alongside isSent'
  );
});

test('an unsent item with a prior attempt renders a dim last-attempt line, not a failed-and-stuck row', () => {
  assert.ok(
    renderQpItemsSrc.includes('qp-item-last-attempt'),
    'the row render must carry a qp-item-last-attempt line for item.lastAttempt'
  );
  assert.ok(
    /lastAttemptLine[\s\S]{0,200}item\.lastAttempt/.test(renderQpItemsSrc)
    || /item\.lastAttempt[\s\S]{0,400}qp-item-last-attempt/.test(renderQpItemsSrc),
    'the last-attempt line must be built from item.lastAttempt'
  );
});

// ---- a failed send stays pending so Send Next scans the item again ----

test('a retryable send failure lands back on pending (never a terminal state) with lastAttempt recorded', () => {
  const items = [{
    id: 'retry-item', status: 'confirming', _submissionClientMessageId: 'submission-retry',
  }];
  queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'retry-item', clientMessageId: 'submission-retry',
    status: 'needs_attention', retryable: true, message: 'Agent is still busy',
  });
  assert.equal(items[0].status, 'pending');
  assert.equal(qpItemIsPendingLike(items[0]), true, 'Send Next must scan this item again');
  assert.equal(items[0].lastAttempt.outcome, 'needs_attention');
  assert.equal(items[0].lastAttempt.message, 'Agent is still busy');
  assert.equal(items[0].lastAttempt.retryable, true);
});

test('a non-retryable failure also lands back on pending, not a stuck failed state, with the reason recorded', () => {
  const items = [{
    id: 'failed-item', status: 'confirming', _submissionClientMessageId: 'submission-failed',
  }];
  queueSubmissionReconcile.reconcileSubmissionStatus(items, {
    itemId: 'failed-item', clientMessageId: 'submission-failed',
    status: 'failed', retryable: false, message: 'Terminal rejected the prompt',
  });
  assert.equal(items[0].status, 'pending');
  assert.equal(qpItemIsPendingLike(items[0]), true, 'Send Next must scan this item again');
  assert.equal(items[0].lastAttempt.outcome, 'failed');
  assert.equal(items[0].lastAttempt.message, 'Terminal rejected the prompt');
  assert.equal(items[0].lastAttempt.retryable, false);
});

// ---- in-flight Send produces visible feedback, not a silent no-op ----

test('the in-flight manual-send branch triggers a visible inline notice, not a silent return', () => {
  const inFlightMatch = /const priorManual = _qpManualSendInFlight;[\s\S]*?if \(priorManual && \(priorManual === true \|\| qpDraftLifetime\.current\(priorManual\.owner\)\)\) \{[\s\S]*?qpShowInFlightNotice\(actionOwner, viewOwner\)/.exec(sendQueueFromPanelSrc);
  assert.ok(inFlightMatch, 'the _qpManualSendInFlight guard branch must exist');
  assert.ok(
    inFlightMatch[0].includes('qpShowInFlightNotice'),
    'the in-flight branch must call the inline-notice mechanism instead of returning silently'
  );
});

test('the inline notice helper is wired into the queue-count summary line', () => {
  assert.ok(dashboard.includes('function qpShowInFlightNotice'), 'qpShowInFlightNotice must be defined');
  assert.ok(
    /_qpInFlightNoticeUntil > Date\.now\(\)/.test(renderQpItemsSrc),
    'renderQpItems must check the in-flight notice window when building the count text'
  );
  assert.ok(
    renderQpItemsSrc.includes('send already in progress'),
    'the summary line must carry the in-flight notice copy'
  );
});

// ---- repeated failures produce one keyed toast, not a stack ----

test('the manual-send failure toast carries a per-session dedup key', () => {
  const toastMatch = /toast\('Failed to send: ' \+ e\.message, \{[^}]*\}\)/.exec(sendQueueFromPanelSrc);
  assert.ok(toastMatch, 'the Failed to send toast call must exist');
  assert.ok(toastMatch[0].includes('qp-send-failed'), 'the toast options must carry a qp-send-failed key');
  assert.ok(/key:\s*'qp-send-failed:'/.test(toastMatch[0]), 'the key must be built, not a bare string literal without a namespace');
});

// =====================================================================================
// The Queue panel's auto/multi-item mode must not create a dead hub-local queue for a session
// that runs on another machine ("mirror"). The server refuses with 409 and the client checks
// ownership first, so no mirror queue state is ever created.
// =====================================================================================
const { queueRemoteRefusal } = require('../lib/queue-remote-guard');

test('a mirror id is refused with 409 queue_remote_session_unsupported', () => {
  const refusal = queueRemoteRefusal('mirror-1', {
    getMirrorSessionMachine: (id) => (id === 'mirror-1'
      ? { machineInstanceId: 'ctm-box', machineName: 'Box' }
      : null),
  });
  assert.ok(refusal, 'a mirror id must produce a refusal');
  assert.equal(refusal.status, 409);
  assert.equal(refusal.body.ok, false);
  assert.equal(refusal.body.code, 'queue_remote_session_unsupported');
  assert.equal(refusal.body.error, 'Auto queue is not available for sessions on another machine yet');
  assert.equal(refusal.body.machine, 'ctm-box');
  assert.equal(refusal.body.machineName, 'Box');
});

test('a null lookup is not a refusal (local/unknown ids keep today\'s path)', () => {
  assert.equal(queueRemoteRefusal('local-1', { getMirrorSessionMachine: () => null }), null);
  assert.equal(queueRemoteRefusal('', { getMirrorSessionMachine: () => null }), null);
});

test('a result without machineInstanceId is not a refusal', () => {
  assert.equal(
    queueRemoteRefusal('mirror-2', { getMirrorSessionMachine: () => ({ machineName: 'Box' }) }),
    null,
  );
});

test('a throwing lookup fails open (null) and reports', () => {
  const originalWarn = console.warn;
  const warns = [];
  console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
  try {
    assert.equal(
      queueRemoteRefusal('mirror-3', { getMirrorSessionMachine: () => { throw new Error('catalog down'); } }),
      null,
      'a lookup fault must keep today\'s behaviour, never throw out of the route',
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warns.length, 1, 'the fault is reported exactly once');
  assert.match(warns[0], /queue-remote-guard/);
  assert.match(warns[0], /catalog down/);
});

test('sendQueueFromPanel checks _ctmSessionOwnedElsewhere before the /api/queues fetch', () => {
  const ownedAt = sendQueueFromPanelSrc.indexOf('_ctmSessionOwnedElsewhere(');
  const postAt = sendQueueFromPanelSrc.indexOf("'/api/queues'");
  assert.ok(ownedAt >= 0, 'sendQueueFromPanel must consult window._ctmSessionOwnedElsewhere');
  assert.ok(postAt >= 0, 'the auto branch must still POST /api/queues for a local session');
  assert.ok(
    ownedAt < postAt,
    'the ownership check must run BEFORE the /api/queues fetch, so a mirror session never POSTs',
  );
  const refusalBranch = sendQueueFromPanelSrc.slice(ownedAt, postAt);
  assert.match(
    refusalBranch,
    /Auto queue is not available for sessions on another machine yet/,
    'the mirror branch must show the refusal toast',
  );
  assert.match(refusalBranch, /finishOwnedAction\(\)/, 'the mirror branch must finish the owned action');
  assert.match(refusalBranch, /return;/, 'the mirror branch must return without POSTing');
});

// ---- folded from queue-panel-owner-reconcile.test.js (test-file-count ceiling) ----
//
// Two truths the queue panel used to get wrong:
//   *  for a session another machine owns, the persisted-submission cross-check asked the HUB's
//      own diagnostics endpoint, which can never hold the row (the box that ran the send owns it).
//      The panel now asks the owner through the existing owner-forwarded read and applies the same
//      status projection the hub-local endpoint applies server-side.
//   *  the reload normalizer also runs IN-PAGE (panel open, session-list refresh, the 2 s
//      revalidate timer, session change, ws reconnect), so it must never reset a send that is
//      still in flight in this page.
//
// The two index.html functions are exercised from their real source (extracted, run
// with stubbed I/O) so a regression in the wiring fails here, not only in the
// module's own unit tests.
{
const assert = require('node:assert/strict');
const reconcile = require('../public/js/queue-panel-submission-reconcile');
const contract = require('../lib/prompt-submission-contract');

const dashboard = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const NOW = 1_700_000_000_000;

function extractFunction(name) {
  return extractFunctionSource(dashboard, name, { kind: 'function' }).text;
}

// ---------------------------------------------------------------- the module

test('buildOwnerSubmissionLookup asks the owner, bounded and text-free', () => {
  const items = [
    { _submissionClientMessageId: 'cm-old', status: 'confirming', text: 'SECRET PROMPT',
      lastAttempt: { at: NOW - 500_000 } },
    { _submissionClientMessageId: 'cm-new', status: 'queued', text: 'SECRET PROMPT',
      createdAt: NOW - 1_000 },
  ];
  const lookup = reconcile.buildOwnerSubmissionLookup('s1', items, NOW);
  assert.equal(lookup.path, '/api/remote/submissions');
  const params = new URLSearchParams(lookup.query);
  assert.equal(params.get('session_id'), 's1');
  assert.equal(params.get('limit'), '200');
  assert.equal(params.get('since_ms'), String(NOW - 500_000 - 60_000),
    'the window starts at the OLDEST attempt, a minute of clock skew of slack');
  assert.equal(params.get('messageId'), null, 'the owner read is session-scoped, not id-scoped');
  assert.equal(lookup.query.includes('SECRET'), false, 'the query never carries prompt text');
});

test('since_ms falls back through updatedAt/createdAt/now and floors at 0', () => {
  assert.equal(new URLSearchParams(
    reconcile.buildOwnerSubmissionLookup('s2', [], NOW).query).get('since_ms'), String(NOW - 60_000));
  assert.equal(new URLSearchParams(
    reconcile.buildOwnerSubmissionLookup('s3', [{ updatedAt: NOW - 5 }], NOW).query).get('since_ms'),
  String(NOW - 5 - 60_000));
  assert.equal(new URLSearchParams(
    reconcile.buildOwnerSubmissionLookup('s4', [{ createdAt: NOW - 7 }], NOW).query).get('since_ms'),
  String(NOW - 7 - 60_000));
  assert.equal(new URLSearchParams(
    reconcile.buildOwnerSubmissionLookup('s5', [{ lastAttempt: { at: 1 } }], NOW).query).get('since_ms'),
  '0', 'a clock jump can never produce a negative since_ms');
});

// ---------------------------------------------------------------- the module

test('an owner row {message_id, status:sent} marks the confirming item sent', () => {
  const row = { message_id: 'cm-1', status: 'sent', result: {} };
  const mapped = { ...row, clientMessageId: row.message_id, ...reconcile.publicRowStatus(row) };
  assert.equal(mapped.clientMessageId, 'cm-1');
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-1' }];
  const result = reconcile.reconcileSubmissionRows(items, [mapped]);
  assert.equal(result.changed, true);
  assert.equal(items[0].status, 'sent');
  assert.equal(Object.prototype.hasOwnProperty.call(items[0], 'lastAttempt'), false);
});

test('an owner row whose mapped status is a failure still lands back on pending', () => {
  const row = { message_id: 'cm-2', status: 'needs_attention', result: { reason: 'session_not_live', retryable: true } };
  const mapped = { ...row, clientMessageId: row.message_id, ...reconcile.publicRowStatus(row) };
  assert.equal(mapped.status, 'needs_attention');
  assert.equal(mapped.reason, 'session_not_live');
  const items = [{ id: 'i2', status: 'confirming', _submissionClientMessageId: 'cm-2' }];
  assert.equal(reconcile.reconcileSubmissionRows(items, [mapped]).changed, true);
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].lastAttempt.outcome, 'needs_attention');
});

// ---------------------------------------------------------------- the module

test('a live id is never reset; the same item with an empty live set falls back to pending', () => {
  const live = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-1' }];
  const seen = [];
  assert.equal(reconcile.normalizeUnresolvedAfterReload(live, ['cm-1'], NOW,
    (item, status) => { seen.push(status); item.status = status; return true; }), false);
  assert.equal(live[0].status, 'confirming', 'a send this page still owns is left exactly as it is');
  assert.equal(Object.prototype.hasOwnProperty.call(live[0], 'lastAttempt'), false);
  assert.deepEqual(seen, [], 'the status writer must not even be reached for a live id');

  const dead = [{ id: 'i2', status: 'confirming', _submissionClientMessageId: 'cm-1' }];
  assert.equal(reconcile.normalizeUnresolvedAfterReload(dead, new Set(), NOW,
    (item, status) => { item.status = status; return true; }), true);
  assert.equal(dead[0].status, 'pending');
  assert.deepEqual(dead[0].lastAttempt, {
    at: NOW,
    outcome: 'unknown_after_reload',
    message: 'CTM could not confirm this send before the reload.',
    retryable: true,
  });
});

test('the normalizer still never touches sending/sent/pending items, and returns changed', () => {
  const items = [
    { id: 'a', status: 'sending', _submissionClientMessageId: 'cm-a' },
    { id: 'b', status: 'sent', _submissionClientMessageId: 'cm-b' },
    { id: 'c', status: 'pending' },
    null,
  ];
  assert.equal(reconcile.normalizeUnresolvedAfterReload(items, [], NOW), false);
  assert.deepEqual(items.map(item => item && item.status), ['sending', 'sent', 'pending', null]);
  assert.equal(reconcile.normalizeUnresolvedAfterReload(null, [], NOW), false);
  assert.equal(reconcile.normalizeUnresolvedAfterReload(
    [{ status: 'confirming', _submissionClientMessageId: 'cm-z' }], [], NOW), true);
});

// ---------------------------------------------------------------- parity

test('publicRowStatus is the server projection verbatim over its whole vocabulary', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'prompt-submission-contract.js'), 'utf8');
  const vocabulary = Array.from(source.matchAll(/^\s{2}([a-z_]+): Object\.freeze\(\{/gmu), match => match[1]);
  assert.equal(vocabulary.length >= 8, true, 'the contract status vocabulary must be parsed from its source');
  assert.equal(vocabulary.includes('response_started'), true);
  assert.equal(vocabulary.includes('failed'), true);

  const results = [
    {},
    { reason: 'r', message: 'm', source: 'queue-panel', retryable: true, recoveryAction: 'resend' },
    { retryable: true },
    { recoveryAction: 'nonsense' },
  ];
  for (const status of vocabulary) {
    for (const result of results) {
      assert.deepEqual(reconcile.publicRowStatus({ message_id: 'cm-1', status, result }),
        contract.publicSubmissionStatus(status, result), `${status} / ${JSON.stringify(result)}`);
    }
  }
  for (const status of ['unknown_status', '', undefined, 'SENT', 7]) {
    assert.deepEqual(reconcile.publicRowStatus({ status, result: {} }),
      contract.publicSubmissionStatus(status, {}), String(status));
  }
});

test('an already-public status is reported as itself, never as unknown_status', () => {
  // 'sent' is what the box stores for a delivery its own transcript confirmation
  // proved (lib/root-delivery-selection.js SENT_PARENT_STATUSES,
  // lib/root-prompt-flow.js TERMINAL_STATUSES), yet it is NOT a key of
  // TERMINAL_STATUS_MAP -- the verbatim projection alone would answer
  // needs_attention/unknown_status for a DELIVERED prompt and the queue would offer
  // it for resend. The client projection is therefore a deliberate superset for the
  // statuses the projection itself emits; every raw status stays identical (above).
  assert.deepEqual(reconcile.publicRowStatus({ status: 'sent', result: {} }), {
    status: 'sent', signal: '', reason: '', message: '', source: '', retryable: false, recoveryAction: 'none',
  });
  assert.deepEqual(reconcile.publicRowStatus({ status: 'accepted', result: {} }).status, 'accepted');
  assert.equal(contract.publicSubmissionStatus('sent', {}).status, 'needs_attention',
    'the divergence is real and intentional -- do not "fix" the contract from here');
});

// ------------------------------------------------- index.html wiring

// Runs the REAL qpReconcilePersistedSubmissionItems against stubbed I/O, so the
// owner-elsewhere branch is proven by the URL it requests and the rows it applies.
async function loadReconcile({ ownedElsewhere, items, submissions }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ submissions }) };
  };
  let saved = 0;
  const lifetime = {
    verify: async () => true,
    current: () => true,
    release: () => {},
    json: async (owner, response) => response.json(),
    request: async (owner, fetchFn, url, init) => fetchFn(url, init),
  };
  const factory = new Function(
    'window', 'fetch', 'qpDraftLifetime', 'saveQpDraft', 'qpItems', 'sessionId', 'seq',
    `
    ${extractFunction('isQpDraftLoadCurrent')}
    ${extractFunction('qpItemStatus')}
    ${extractFunction('qpReconcilePersistedSubmissionItems')}
    return qpReconcilePersistedSubmissionItems(sessionId, seq,
      { id: sessionId, seq, token: 'token-1', session: { id: sessionId } });
    `,
  );
  const window_ = { _ctmSessionOwnedElsewhere: () => ownedElsewhere === true,
    QueuePanelSubmissionReconcile: reconcile, ClientErrors: { report: () => {} } };
  const pending = factory(window_, fetchImpl, lifetime, async () => { saved += 1; }, items, 's1', 0);
  await pending;
  return { calls, get saved() { return saved; }, items };
}

test('(wiring): a box-owned session reads the owner-forwarded submissions endpoint', async () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-1',
    lastAttempt: { at: NOW - 5 } }];
  const harness = await loadReconcile({ ownedElsewhere: true, items,
    submissions: [{ message_id: 'cm-1', status: 'response_started', result: {} }] });
  assert.equal(harness.calls.length, 1);
  const url = new URL(harness.calls[0].url, 'https://hub.example.test');
  assert.equal(url.pathname, '/api/remote/submissions');
  assert.equal(url.searchParams.get('session_id'), 's1');
  assert.equal(url.searchParams.get('limit'), '200');
  assert.equal(url.searchParams.get('messageId'), null);
  const since = Number(url.searchParams.get('since_ms'));
  assert.equal(Number.isSafeInteger(since) && since > 0, true, 'since_ms is a bounded positive timestamp');
  assert.equal(since <= Date.now(), true);
  assert.equal(since <= Date.now() - 5 - 60_000 + 1000, true, 'the window starts at the oldest attempt');
  assert.equal(harness.calls[0].init.headers.Authorization, 'Bearer token-1');
  assert.equal(harness.items[0].status, 'sent', 'the box raw row is projected and reconciled');
  assert.equal(harness.saved, 1);
});

test('(wiring): a local session keeps the hub-local diagnostics read, unprojected', async () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-1' }];
  const harness = await loadReconcile({ ownedElsewhere: false, items,
    submissions: [{ clientMessageId: 'cm-1', status: 'response_started', updated_at: NOW }] });
  assert.equal(harness.calls.length, 1);
  const url = new URL(harness.calls[0].url, 'https://hub.example.test');
  assert.equal(url.pathname, '/api/diagnostics/submissions');
  assert.equal(url.searchParams.get('messageId'), 'cm-1');
  assert.equal(harness.items[0].status, 'confirming',
    'the hub already projected this row; the client must not project it a second time');
  assert.equal(harness.saved, 0);
});

// Runs the REAL qpNormalizeUnresolvedAfterReload delegate (the module body it calls
// is the real one, as is qpSetItemStatus), so the normalizer is proven end to end.
function loadNormalizeDelegate({ liveIds, manualInFlight, items }) {
  const qpSetItemStatus = new Function(
    `${extractFunction('qpStatusTimestamp')}\n${extractFunction('qpSetItemStatus')}\nreturn qpSetItemStatus;`)();
  const factory = new Function('window', '_qpManualSendInFlight', 'qpSetItemStatus', 'qpItems', `
    ${extractFunction('qpNormalizeUnresolvedAfterReload')}
    return qpNormalizeUnresolvedAfterReload(qpItems);
  `);
  const window_ = { CTMPromptSubmission: { liveClientMessageIds: () => liveIds },
    QueuePanelSubmissionReconcile: reconcile };
  return factory(window_, manualInFlight, qpSetItemStatus, items);
}

test('(wiring): the delegate forwards the manager live ids and the in-flight manual send', () => {
  const viaManager = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-live' }];
  assert.equal(loadNormalizeDelegate({ liveIds: ['cm-live'], manualInFlight: undefined, items: viaManager }), false);
  assert.equal(viaManager[0].status, 'confirming');

  const viaManual = [{ id: 'i2', status: 'confirming', _submissionClientMessageId: 'cm-manual' }];
  assert.equal(loadNormalizeDelegate({ liveIds: [], manualInFlight: { submissionId: 'cm-manual' }, items: viaManual }), false);
  assert.equal(viaManual[0].status, 'confirming');

  const dead = [{ id: 'i3', status: 'confirming', _submissionClientMessageId: 'cm-dead' }];
  assert.equal(loadNormalizeDelegate({ liveIds: ['cm-other'], manualInFlight: null, items: dead }), true);
  assert.equal(dead[0].status, 'pending');
  assert.equal(dead[0].lastAttempt.message, 'CTM could not confirm this send before the reload.');
  assert.equal(typeof dead[0].statusUpdatedAt, 'number',
    'the delegate passes qpSetItemStatus, so the real status bookkeeping still runs');
});

test('(wiring): an unloaded manager or a missing manual send is not a live id', () => {
  const items = [{ id: 'i1', status: 'confirming', _submissionClientMessageId: 'cm-1' }];
  const factory = new Function('window', '_qpManualSendInFlight', 'qpSetItemStatus', 'qpItems', `
    ${extractFunction('qpNormalizeUnresolvedAfterReload')}
    return qpNormalizeUnresolvedAfterReload(qpItems);
  `);
  const qpSetItemStatus = new Function(
    `${extractFunction('qpStatusTimestamp')}\n${extractFunction('qpSetItemStatus')}\nreturn qpSetItemStatus;`)();
  assert.equal(factory({ QueuePanelSubmissionReconcile: reconcile }, undefined, qpSetItemStatus, items), true);
  assert.equal(items[0].status, 'pending');
});
}
