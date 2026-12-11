'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const Loading = require('../public/js/conversation-loading-state');

test('initial fetch and background refresh have distinct presentation contracts', () => {
  const initial = Loading.deriveConversationLoadingState({ hasContent: false, requestPhase: 'initial' });
  const refresh = Loading.deriveConversationLoadingState({ hasContent: true, requestPhase: 'refreshing' });

  assert.equal(initial.state, 'initial-loading');
  assert.equal(initial.blocking, true);
  assert.equal(initial.message, 'Loading conversation history...');
  assert.equal(refresh.state, 'refreshing');
  assert.equal(refresh.blocking, false);
  assert.equal(refresh.message, 'Checking for newer messages...');
});

test('catch-up, indexing, retry, and slow copy is deterministic without success noise', () => {
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, catchingUp: true, pendingEvents: 3 }).message,
    'Fetching newest responses (3 pending)...');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, backfilling: true }).message,
    'Earlier history is still being indexed.');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, retryAt: 5_000, now: 1_000 }).message,
    'History is delayed. Retrying in 4s.');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, stalled: true }).state, 'slow');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, stalled: true }).message,
    'Newest messages are taking longer than expected.');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, justSynced: true }).state, 'idle');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, justSynced: true }).message, '');
});

// Only the DELAY states carry dismissKey 'delay' — the stalled slow banner and the
// retryAt countdown. The blocking initial error, a background error, and an older-page failure
// stay non-dismissible (''), so the failure notices can never be hidden.
test('delay states carry dismissKey "delay"; failure states stay non-dismissible', () => {
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, stalled: true }).dismissKey, 'delay');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, stalled: true }).message,
    'Newest messages are taking longer than expected.');
  assert.equal(
    Loading.deriveConversationLoadingState({ hasContent: true, retryAt: 5_000, now: 1_000 }).dismissKey,
    'delay');
  assert.equal(
    Loading.deriveConversationLoadingState({ hasContent: false, retryAt: 5_000, now: 1_000, serverCatchingUp: true }).dismissKey,
    'delay');

  assert.equal(Loading.deriveConversationLoadingState({ hasContent: false, error: new Error('x') }).dismissKey, '');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, error: new Error('x') }).dismissKey, '');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, olderFailed: true }).dismissKey, '');
  // The quiet states carry no dismiss key either.
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, justSynced: true }).dismissKey, '');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true }).dismissKey, '');
});

test('30s+ of consecutive transient refusals upgrades retry copy without changing state shape', () => {
  const escalated = Loading.deriveConversationLoadingState({
    hasContent: false, retryAt: 5_000, now: 1_000, serverCatchingUp: true,
  });
  assert.equal(escalated.state, 'retrying');
  assert.equal(escalated.action, 'retry');
  assert.equal(escalated.message, 'Server is still catching up after a restart — retrying in 4s.');

  const notEscalated = Loading.deriveConversationLoadingState({ hasContent: false, retryAt: 5_000, now: 1_000 });
  assert.equal(notEscalated.state, 'retrying');
  assert.equal(notEscalated.message, 'History is delayed. Retrying in 4s.');
});

// The history edge no longer presents loading/slow/error — the older
// lane's placeholder and the chrome's Retry banner own those. Only the two
// content states remain, and an unknown phase is inert.
test('the history edge presents only indexing and beginning; loading/slow/error are gone', () => {
  assert.deepEqual(Loading.deriveHistoryEdgeState({ phase: 'loading', elapsedMs: 5000 }), {
    state: 'idle', message: '', visible: false, action: '', severity: 'status',
  });
  assert.deepEqual(Loading.deriveHistoryEdgeState({ phase: 'error', message: 'boom' }), {
    state: 'idle', message: '', visible: false, action: '', severity: 'status',
  });
  assert.equal(Loading.deriveHistoryEdgeState({ phase: 'indexing' }).message,
    'Earlier history is still being indexed.');
  assert.equal(Loading.deriveHistoryEdgeState({ phase: 'beginning', beginningAt: 'Aug 11' }).message,
    'Beginning of conversation · Aug 11');
});

// `loading-older` is retired (the lane's placeholder replaces it) and
// `older-failed` is the ONE conversation-level state the lane derives.
test('older-failed is derived from the lane and loading-older no longer exists', () => {
  const failed = Loading.deriveConversationLoadingState({ hasContent: true, olderFailed: true });
  assert.equal(failed.state, 'older-failed');
  assert.equal(failed.message, 'Older history could not be loaded — Retry');
  assert.equal(failed.action, 'retry');
  assert.equal(failed.severity, 'alert');
  assert.equal(failed.blocking, false);
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: true, loadingOlder: true }).state, 'idle');
});

// The whole reachable vocabulary of deriveConversationLoadingState is
// ten states. Adding an eleventh here is a deliberate decision, not a drift.
test('deriveConversationLoadingState has exactly 10 reachable states', () => {
  const inputs = [
    { stalled: true },
    { error: new Error('x'), hasContent: false },
    { error: new Error('x'), hasContent: true },
    { retryAt: 5_000, now: 1_000 },
    { backfilling: true },
    { olderFailed: true },
    { catchingUp: true },
    { requestPhase: 'initial', hasContent: false },
    { requestPhase: 'refreshing', hasContent: true },
    { live: true, hasContent: false },
    {},
  ];
  const states = new Set(inputs.map(input => Loading.deriveConversationLoadingState(input).state));
  assert.deepEqual([...states].sort(), [
    'awaiting-first-message', 'backfilling', 'catching-up', 'idle', 'initial-error',
    'initial-loading', 'older-failed', 'refreshing', 'retrying', 'slow',
  ]);
  assert.equal(states.size, 10);
});

// The reporter typed into a brand-new session before the agent's
// first answer and saw a blank conversation panel. A live session with zero transcript
// turns must say what it is waiting for -- and only that case: every loading/error input
// above this branch keeps its own state, and a session that already has content is never
// "waiting for the first message".
test('a live session with zero turns waits for the first message, not a blank panel', () => {
  const waiting = Loading.deriveConversationLoadingState({ live: true, hasContent: false });
  assert.equal(waiting.state, 'awaiting-first-message');
  assert.equal(waiting.message,
    'Waiting for the first message — the conversation appears once the agent answers');
  assert.equal(waiting.blocking, false);
  assert.equal(waiting.action, '');
  assert.equal(waiting.severity, 'status');

  // A live session that already has turns is not waiting for anything.
  assert.equal(Loading.deriveConversationLoadingState({ live: true, hasContent: true }).state, 'idle');
  // Liveness never overrides a real loading or error state.
  assert.equal(Loading.deriveConversationLoadingState({ live: true, hasContent: false, stalled: true }).state, 'slow');
  assert.equal(Loading.deriveConversationLoadingState({ live: true, hasContent: false, error: new Error('x') }).state,
    'initial-error');
  assert.equal(Loading.deriveConversationLoadingState({ live: true, hasContent: false, backfilling: true }).state,
    'backfilling');
  assert.equal(Loading.deriveConversationLoadingState({ live: true, hasContent: false, catchingUp: true }).state,
    'catching-up');
  assert.equal(
    Loading.deriveConversationLoadingState({ live: true, hasContent: false, requestPhase: 'initial' }).state,
    'initial-loading');
  // A session with no liveness verdict keeps today's quiet idle.
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: false }).state, 'idle');
  assert.equal(Loading.deriveConversationLoadingState({ hasContent: false }).message, '');
});

// The verdict itself: one predicate, fed the status row the client already
// holds, so the waiting state above and the caller below can never drift apart.
test('isLiveConversationStatus is the one liveness verdict, and it never defaults live', () => {
  const live = Loading.isLiveConversationStatus;
  assert.equal(typeof live, 'function');
  // Every class the status row can carry for a session with a runtime.
  for (const status of ['running', 'needs_you', 'resuming', 'review', 'idle']) {
    assert.equal(live(status), true, `${status} is a live session`);
  }
  // An exited session, an unknown session ('' from _conversationEffectiveStatus), and a missing row.
  assert.equal(live('exited'), false);
  assert.equal(live(''), false);
  assert.equal(live(undefined), false);
  assert.equal(live(null), false);
  // The verdict is what feeds the waiting state, so the two stay in step.
  assert.equal(Loading.deriveConversationLoadingState({ live: live('running'), hasContent: false }).state,
    'awaiting-first-message');
  assert.equal(Loading.deriveConversationLoadingState({ live: live('exited'), hasContent: false }).state, 'idle');
});

// Caller side: the state above is only worth anything if the conversation
// primer actually asks for it. `_applyConversationPage` is where the reporter's blank panel came
// from — an authoritative zero-turn page used to render the "No transcript messages found" empty
// state for every session, live or not. The natural source-slicing homes for a
// `_applyConversationPage` pin (tests/conv-degraded-envelope.test.js and
// tests/conv-diagnostics-beacons-wiring.test.js) are not files this change owns, so — as the
// brief directs — the wiring pin lives here instead, using the same source-slice shape those
// files use. stream-view.js sits at its file-size freeze (6847), so the wiring is line-neutral:
// the verdict lives in the module above and the call site is a guard, not a second helper.
test('the primer marks a live zero-turn page live, and an exited one stays empty', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-view.js'), 'utf8');

  // The verdict is the module's predicate fed the client's existing status row; the frozen file
  // grows no second copy of the rule (it has no room for one).
  assert.doesNotMatch(src, /function _conversationSessionIsLive/,
    'the liveness verdict belongs to conversation-loading-state.js, not a second copy in stream-view.js');

  const fnMatch = src.match(
    /async function _applyConversationPage\(sessionId, convView, page, token, options = \{\}\)\s*\{[\s\S]*?\n}\n/,
  );
  assert.ok(fnMatch, 'expected to find _applyConversationPage() in stream-view.js');
  const body = fnMatch[0];
  assert.match(body,
    /if \(windowTurnCount === 0 && page\?\.coverage\?\.authoritative === true\) \{[\s\S]*?_conversationLoadingApi\?\.isLiveConversationStatus\?\.\(_conversationEffectiveStatus\(sessionId\)\)[\s\S]*?_presentConversationLoadingState\(sessionId, convView, \{ live: true \}\)/,
    'a live zero-turn authoritative page must present the live state instead of the empty copy');
  assert.match(body, /_renderConversationState\(convView, 'No transcript messages found for this session\.'\)/,
    'an exited/unknown session keeps the historical empty copy');
  assert.match(body, /justSynced: true, live: windowTurnCount === 0 && _conversationLoadingApi\?\.isLiveConversationStatus/,
    'the live state must survive the status chain tail, which would otherwise clear it with justSynced');
});

// The path a real session actually takes: the zero-turn PAGE above is not what
// a live session gets. The v4 reader serves a page only once a canonical row exists, and until then
// it REFUSES with a transient 503 `no_canonical_source` (lib/api/session-messages/parts/
// 01-functions.js), so the primer's deferred handler is the branch that decides the panel. The
// module takes that refusal as `transientReason` and says the same thing the page path says -- and
// only for that reason: a degraded reader is still loading, and a session that is not live keeps
// the state it has today.
test('a live session refused no_canonical_source waits for the first message; a non-live one keeps today\'s state', () => {
  const waiting = Loading.deriveConversationLoadingState({
    live: true, hasContent: false, transientReason: 'no_canonical_source',
  });
  assert.equal(waiting.state, 'awaiting-first-message');
  assert.equal(waiting.message,
    'Waiting for the first message — the conversation appears once the agent answers');
  assert.equal(waiting.action, '');
  assert.equal(waiting.blocking, false);

  // The refusal alone never mints a waiting panel: a non-live session's state is exactly what it
  // is for the same input today (the quiet idle default).
  const quiet = Loading.deriveConversationLoadingState({
    live: false, hasContent: false, transientReason: 'no_canonical_source',
  });
  assert.deepEqual(quiet, Loading.deriveConversationLoadingState({ hasContent: false }));
  assert.equal(quiet.state, 'idle');
  assert.equal(quiet.message, '');

  // A degraded reader (any other transient reason) is still loading, never "waiting".
  assert.equal(Loading.deriveConversationLoadingState({
    live: true, hasContent: false, transientReason: 'canonical_reader_unavailable',
  }).state, 'idle');
  // A real state still outranks the waiting branch, refusal or not.
  assert.equal(Loading.deriveConversationLoadingState({
    live: true, hasContent: false, transientReason: 'no_canonical_source', stalled: true,
  }).state, 'slow');
  // Content always outranks it too.
  assert.equal(Loading.deriveConversationLoadingState({
    live: true, hasContent: true, transientReason: 'no_canonical_source',
  }).state, 'idle');
});

// Caller side: the promise above is only kept if the primer's deferred handler feeds
// the module BOTH the liveness verdict and the refusal reason — and keeps the retry polling that
// brings the conversation back once the agent answers.
test('the prime refusal handler passes the reason to the module and keeps retry polling', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-view.js'), 'utf8');
  const branches = src.match(
    /if \(error\?\.code === 'CTM_CONVERSATION_HISTORY_DEFERRED'\) \{[\s\S]*?\n\s*\} else \{/g,
  ) || [];
  const branch = branches.find(text => text.includes('_presentConversationLoadingState'));
  assert.ok(branch, "expected the prime's CTM_CONVERSATION_HISTORY_DEFERRED branch in stream-view.js");
  assert.match(branch,
    /_presentConversationLoadingState\(sessionId, convView, \{[\s\S]*?live: _conversationLoadingApi\?\.isLiveConversationStatus\?\.\(_conversationEffectiveStatus\(sessionId\)\)[\s\S]*?transientReason: error\.reason/,
    'the refusal handler must hand the module the liveness verdict and the refusal reason');
  assert.match(branch, /scheduleRefresh\(\{ reason: 'history-deferred', retryAfterMs: error\.retryAfterMs \}\)/,
    'retry polling must survive the refusal — the conversation appears once the agent answers');
});

test('background errors preserve content and expose an actionable retry', () => {
  const state = Loading.deriveConversationLoadingState({ hasContent: true, error: new Error('offline') });
  assert.equal(state.state, 'retrying');
  assert.equal(state.blocking, false);
  assert.equal(state.action, 'retry');
});

test('equal synced transitions keep the original dismissal deadline', () => {
  let now = 1_000;
  let nextId = 0;
  const timers = new Map();
  const machine = Loading.createConversationLoadingMachine({
    now: () => now,
    setTimer(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, deadline: now + delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
  });

  machine.transition({ state: 'synced', message: 'Up to date' });
  const first = machine.snapshot();
  now = 1_900;
  machine.transition({ state: 'synced', message: 'Up to date' });
  const second = machine.snapshot();

  assert.equal(timers.size, 1);
  assert.equal(second.loadingRevision, first.loadingRevision);
  assert.equal(second.statusTimer.deadline, 2_800);
  now = 2_800;
  timers.values().next().value.callback();
  assert.equal(machine.snapshot().loading.state, 'idle');
  assert.equal(machine.snapshot().dismissalCount, 1);
});

test('dispose cancels timers and rejects later transitions', () => {
  const timers = new Set();
  const machine = Loading.createConversationLoadingMachine({
    setTimer(callback) {
      timers.add(callback);
      return callback;
    },
    clearTimer(callback) {
      timers.delete(callback);
    },
  });
  machine.transition({ state: 'synced', message: 'Up to date' });
  machine.dispose();
  assert.equal(timers.size, 0);
  assert.throws(() => machine.transition({ state: 'refreshing', message: 'Checking' }), /disposed/);
});
