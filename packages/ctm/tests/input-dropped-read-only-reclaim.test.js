'use strict';

// A `terminal_input_read_only` input refusal means this tab is a secondary viewer
// (lib/terminal-input-prepared.js:182-186 via lib/prompt-submission-contract.js:94-101), but the
// client's own geometry belief can still read 'owner'; the keyboard gate in public/index.html
// only re-claims when `access === 'read-only'`, so without this the tab drops every
// keystroke forever. `onInputDropped` now runs the existing
// owner-revoked path (`_onTerminalGeometryOwnerRevoked`, runtime-01.js) — at most once per
// session per 1000 ms — for that reason only, with a view-only toast. Nothing is replayed.
//
// Technique: load the real top-level rate-limit state + `onInputDropped` out of runtime-19.js
// (a classic script sharing one global scope) into a vm context, with stubs for `window`, `toast`,
// `_onTerminalGeometryOwnerRevoked` and `Date.now`. Same read-one-function-and-evaluate shape as
// tests/headless-seed-pushout.test.js does for `_seedPushOutSequence`.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { extractFunctionSource } = require('./helpers/source-slice');

const RUNTIME_19 = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-19.js');
const SOURCE = fs.readFileSync(RUNTIME_19, 'utf8');

const READ_ONLY_COPY = 'This tab is view-only for this session — type again to take control';

// (F2): the REAL draft module, so the ownership predicate under test is production
// code (`heldOwnedInputBytes`), not a test-local re-derivation.
const AttachmentDraft = require('../public/js/terminal-attachment-draft');

// Stop at the function's matching closing brace (string/template aware, like the extractor in
// tests/composer-keystroke-hygiene.test.js). Tracked braces only: every brace inside a string or
// template in this block is escaped, so this is exact for these two declarations + one function.
function functionEnd(source, fnStart) {
  const braceStart = source.indexOf('{', fnStart);
  assert.notEqual(braceStart, -1, 'onInputDropped body must open');
  let depth = 0;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    // Comments are skipped first: prose inside `//` (apostrophes, braces) is not code, and a naive
    // counter desyncs on the first `'` in a comment and truncates the slice.
    if (lineComment) { if (ch === '\n') lineComment = false; continue; }
    if (blockComment) { if (ch === '*' && source[i + 1] === '/') { blockComment = false; i += 1; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') { lineComment = true; i += 1; continue; }
    if (ch === '/' && source[i + 1] === '*') { blockComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  throw new Error('unterminated onInputDropped');
}

// The module-level rate-limit state (a `const ... = new Map()`, NOT a `s._xxx` field — a new
// session field would trip the stabilization-lint ownership registry) immediately precedes the
// function; slice them together so the vm sees the real declarations, not a test-local copy.
const REGION_START = SOURCE.indexOf('const INPUT_REFUSED_READ_ONLY_REVOKE_MS');
assert.notEqual(REGION_START, -1, 'the INPUT_REFUSED_READ_ONLY_REVOKE_MS constant must exist');
const FN_START = SOURCE.indexOf('function onInputDropped(', REGION_START);
assert.notEqual(FN_START, -1, 'onInputDropped must exist');
const BLOCK = SOURCE.slice(REGION_START, functionEnd(SOURCE, FN_START));

test('the rate-limit clock is module-level state, never a per-session field', () => {
  assert.match(BLOCK, /const _inputDroppedReadOnlyRevokeAt = new Map\(\);/,
    'the last-call Map must be a module-level declaration in runtime-19.js');
  assert.doesNotMatch(BLOCK, /\bs\._\w*ReadOnlyRevoke\w*\s*=/,
    'the rate-limit clock must not be stored on the session object');
});

// Objects the vm block builds belong to the vm realm, so their prototype is not this realm's
// Object.prototype; compare a realm-neutral copy instead of using deepStrictEqual directly.
const plain = (value) => JSON.parse(JSON.stringify(value));

function createHarness({ promptShortCircuits = false, heldDraft = null } = {}) {
  const calls = [];
  const toasts = [];
  const events = [];
  const sessions = new Map();
  if (heldDraft) sessions.set('S', { id: 'S', _terminalAttachmentDraft: heldDraft });
  const context = {
    Date: { now: () => clock.now },
    toast: (copy, opts) => { toasts.push({ copy, opts }); },
    _onTerminalGeometryOwnerRevoked: (payload) => { calls.push(payload); return true; },
    state: { sessions },
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; },
    window: {
      CTMPromptSubmission: promptShortCircuits ? { handleInputDropped: () => true } : null,
      TerminalAttachmentDraft: AttachmentDraft,
      dispatchEvent: (event) => { events.push(event); return true; },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(`${BLOCK}\nthis.__onInputDropped = onInputDropped;`, context);
  const clock = { now: 1000 };
  return {
    calls,
    toasts,
    events,
    context,
    metrics: () => context.window.__ctmTerminalAttachmentMetrics || [],
    onInputDropped: context.__onInputDropped,
    drop(id, reason) {
      return context.__onInputDropped({ type: 'input-dropped', id, reason });
    },
    setNow(value) { clock.now = value; },
    setSession(id, row) { sessions.set(id, row); },
  };
}

test('a terminal_input_read_only refusal runs the owner-revoked path once and toasts the view-only copy', () => {
  const h = createHarness();
  const returned = h.drop('S', 'terminal_input_read_only');

  assert.equal(returned, false);
  assert.deepEqual(plain(h.calls), [{ id: 'S', reason: 'input-refused-read-only' }],
    'exactly one _onTerminalGeometryOwnerRevoked call with the refusal reason');
  assert.equal(h.toasts.length, 1);
  assert.deepEqual(plain(h.toasts[0]), {
    copy: READ_ONLY_COPY,
    opts: {
      type: 'warning',
      key: 'terminal-input-dropped:S:terminal_input_read_only',
      sessionId: 'S',
    },
  });
});

test('the revoke is rate-limited to once per session per 1000 ms, with independent sessions', () => {
  const h = createHarness();
  h.setNow(1000);
  h.drop('S', 'terminal_input_read_only');
  assert.equal(h.calls.length, 1, 'first refusal revokes');

  h.setNow(1999);
  h.drop('S', 'terminal_input_read_only');
  assert.equal(h.calls.length, 1, '999 ms later is still inside the window');

  h.setNow(2000);
  h.drop('S', 'terminal_input_read_only');
  assert.equal(h.calls.length, 2, 'exactly 1000 ms later revokes again');
  assert.deepEqual(plain(h.calls[1]), { id: 'S', reason: 'input-refused-read-only' });

  h.drop('T', 'terminal_input_read_only');
  assert.equal(h.calls.length, 3, 'a different session id is independent');
  assert.deepEqual(plain(h.calls[2]), { id: 'T', reason: 'input-refused-read-only' });

  h.drop('S', 'terminal_input_read_only');
  assert.equal(h.calls.length, 3, 'the suppressed drop still does not re-revoke');

  // Every refusal still gets the toast (the toast layer owns its own key-based re-arm).
  assert.equal(h.toasts.length, 5);
  for (const entry of h.toasts) assert.equal(entry.copy, READ_ONLY_COPY);
});

test('other drop reasons never run the revoke path and keep today\'s copy', () => {
  const expected = {
    'pty-missing': 'Input was not sent because the terminal is unavailable',
    session_resume_blocked: 'Input was not sent because session resume is blocked',
    terminal_input_pty_unavailable: 'Terminal input was not delivered',
  };
  const h = createHarness();
  for (const [reason, copy] of Object.entries(expected)) {
    assert.equal(h.drop('S', reason), false, `${reason} keeps the plain handler`);
    assert.equal(h.calls.length, 0, `${reason} must not revoke geometry ownership`);
    assert.equal(h.toasts.at(-1).copy, copy, `${reason} copy is unchanged`);
  }
  assert.equal(h.toasts.length, 3);
});

test('a prompt-submission short-circuit still owns the drop', () => {
  const h = createHarness({ promptShortCircuits: true });
  const returned = h.drop('S', 'terminal_input_read_only');
  assert.equal(returned, true, 'the prompt path keeps the true return');
  assert.equal(h.calls.length, 0, 'no revoke when the prompt path handled it');
  assert.equal(h.toasts.length, 0, 'no toast when the prompt path handled it');
});

// ---------------------------------------------------------------------------------------------
// (F2). A held submission's own bytes can be owned twice at once: the hub holds them as a draft AND
// the relay input ledger refuses the same bytes as `relay_link_lost` when the link closes, so the
// page warns about keys the held episode is already carrying and re-types them. Narrow rule: while
// the session's draft holds that text (`held`/`releasing`, or a release not yet followed by the
// machine's next link-state frame), a `relay_link_lost` drop is dropped silently with ONE metric.
// Anything else — another reason, or a session holding nothing — keeps today's warning verbatim.
function heldDraft(text, phase) {
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  AttachmentDraft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(draft, 'a');
  AttachmentDraft.markAttached(draft, 'a');
  AttachmentDraft.beginHeldSubmission(draft, { machineId: 'box-b', processGeneration: 1, textSnapshot: text });
  if (phase === 'releasing') draft.heldSubmission.phase = 'releasing';
  // (G2): the deadline (or an attachment failure) moves the episode to `not_sent`
  // in `observeHeldSubmission` WITHOUT clearing it -- the text is still in the composer.
  if (phase === 'not_sent') draft.heldSubmission.phase = 'not_sent';
  if (phase === 'released') { AttachmentDraft.markHeldReleased(draft, String(text).length); draft.heldSubmission = null; }
  if (phase === 'cleared') { AttachmentDraft.markHeldReleased(draft, String(text).length); draft.heldSubmission = null; AttachmentDraft.clearHeldReleased(draft); }
  return draft;
}

test('r7 (F2): a relay_link_lost refusal of a HELD episode\'s own keys is silent, with one metric', () => {
  const h = createHarness({ heldDraft: heldDraft('task-1-00000000 revert the staged module edits') });
  const returned = h.drop('S', 'relay_link_lost');
  assert.equal(returned, true, 'the drop is consumed, not merely suppressed');
  assert.equal(h.toasts.length, 0, 'no "Terminal input was not delivered" toast');
  assert.equal(h.calls.length, 0, 'the geometry-revoked path is not touched');
  assert.equal(h.metrics().length, 1, 'exactly one metric');
  assert.deepEqual(plain(h.metrics()[0]), {
    event: 'held_owned_drop_suppressed', at: 1000, sessionId: 'S',
    reason: 'relay_link_lost', bytes: 46, sessionOwned: true,
  }, 'the metric names the event and the byte count the episode owns');
  assert.equal(h.events.length, 1, 'and rides the same ctm:terminal-attachment-metric event');
});

test('r7 (F2): the ownership covers the released episode until the next link-state frame', () => {
  const releasing = createHarness({ heldDraft: heldDraft('46 bytes of typed keys', 'releasing') });
  assert.equal(releasing.drop('S', 'relay_link_lost'), true, 'a release in flight still owns the text');
  assert.equal(releasing.toasts.length, 0);
  const released = createHarness({ heldDraft: heldDraft('46 bytes of typed keys', 'released') });
  assert.equal(released.drop('S', 'relay_link_lost'), true, 'and the release that just finished does too');
  assert.equal(released.toasts.length, 0);
  assert.equal(plain(released.metrics()[0]).bytes, 22, 'the count survives the episode record being dropped');
  // ...until that machine's next link-state frame clears the mark (relay-link-state.js handleMessage).
  const cleared = createHarness({ heldDraft: heldDraft('46 bytes of typed keys', 'cleared') });
  assert.equal(cleared.drop('S', 'relay_link_lost'), false, 'a NEW link loss warns as it always did');
  assert.equal(cleared.toasts.at(-1).copy, 'Terminal input was not delivered');
  assert.equal(cleared.metrics().length, 0, 'nothing suppressed -> no metric');
});

test('r8 (G2): the not_sent episode still owns its keys until Retry/discard clears it', () => {
  const text = 'task-1-00000000 rewrite the staged module files';
  // After the deadline the episode shows "Your text is still in the box" AND the strip counts the same
  // keys as "not sent" again: `not_sent` still owns the text.
  const notSent = createHarness({ heldDraft: heldDraft(text, 'not_sent') });
  assert.equal(notSent.drop('S', 'relay_link_lost'), true, 'a not_sent refusal is the episode\'s own keys');
  assert.equal(notSent.toasts.length, 0, 'no "Terminal input was not delivered" toast');
  assert.deepEqual(plain(notSent.metrics()[0]), {
    event: 'held_owned_drop_suppressed', at: 1000, sessionId: 'S',
    reason: 'relay_link_lost', bytes: String(text).length, sessionOwned: true,
  }, 'the metric counts the text the not_sent notice names');

  // The episode ends at `clearHeldSubmission` (Retry / "send without images" / session exit); from
  // then on a link loss is a genuinely new loss and warns as it always did.
  const clearedDraft = heldDraft(text, 'not_sent');
  AttachmentDraft.clearHeldSubmission(clearedDraft);
  const cleared = createHarness({ heldDraft: clearedDraft });
  assert.equal(cleared.drop('S', 'relay_link_lost'), false, 'a cleared episode no longer owns its text');
  assert.equal(cleared.toasts.at(-1).copy, 'Terminal input was not delivered');
  assert.equal(cleared.metrics().length, 0, 'nothing suppressed -> no metric');
});

test('r7 (F2): the rule is narrow — no held episode, or another reason, keeps today\'s warning', () => {
  const none = createHarness();
  none.setSession('S', { id: 'S', _terminalAttachmentDraft: AttachmentDraft.createDraft() });
  assert.equal(none.drop('S', 'relay_link_lost'), false, 'a session holding nothing keeps the warning');
  assert.equal(none.toasts.at(-1).copy, 'Terminal input was not delivered');
  assert.deepEqual(plain(none.toasts.at(-1).opts), {
    type: 'warning', key: 'terminal-input-dropped:S:relay_link_lost', sessionId: 'S',
  }, 'the toast key is unchanged (\'s honest warning stays)');
  assert.equal(none.metrics().length, 0);

  const other = createHarness({ heldDraft: heldDraft('typed keys') });
  assert.equal(other.drop('S', 'relay_replay_overflow'), false, 'another refusal reason is untouched');
  assert.equal(other.toasts.at(-1).copy, 'Terminal input was not delivered');
  assert.equal(other.metrics().length, 0, 'and records no suppression metric');
});

// ---------------------------------------------------------------------------------------------
// Geometry reclaim after a queued / retained claim ACK.
//
// A tab CTM has made a read-only secondary viewer refuses keystrokes locally and asks the server for
// the terminal back: `_requestTerminalGeometryOwnershipForInput(s, id, 'keyboard')` ->
// `_sendTerminalGeometryClaimV2(s, id, 'keyboard')` (runtime-01.js). The sent claim is remembered in
// `s._terminalGeometryClaimSentKeyV2` = `socketGeneration:measurementId:expectedOwnerGeneration:intent`,
// and an identical later claim is refused without reaching the wire. Which ACK clears that key is the
// whole question: an ACK that arrives but leaves the key set makes the NEXT keystroke ask with the same
// tuple and silently send nothing, so the tab stays locked through the toast copy this file already
// covers ("Input is locked while CTM verifies the live terminal.").
//
// The ACK handler (`_onTerminalGeometryClaimAckV2`, runtime-02.js) clears the key on
// `disposition === 'rejected'` (its generic else branch) and, after this change, on
// `disposition === 'retained'` (both the generic else and the `live-owner-retained` branch) --
// a retained claim is finished and was not granted, so the next keystroke must re-ask. Its
// `queued` branch returns before touching the key: that key may only suppress a send while the
// claim is genuinely in flight, so `_evaluateGeometryClaimAckDeadline` (runtime-14.js) keeps
// watching the queued claim and, once the server's bounded replay deadline (its due time plus a
// 5 s grace, or 15 s from the send when the ack carries no due time) passes without an answer,
// clears the queued flag, the key and the awaiting record. Clear it never happens from inside the
// timer itself (no self-driven re-send); only the next keystroke asks again.
//
// Technique: run the REAL client slices (runtime-01/02/04/14/18) together in a vm, on the REAL
// measurement ledger, geometry runtime and ACK matcher modules, with stubs only for DOM/UI/WebSocket
// effects. Same composition style as tests/geometry-claim-roundtrip.test.js.

const CLIENT_SOURCES = {
  r01: fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-01.js'), 'utf8'),
  r02: fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-02.js'), 'utf8'),
  r04: fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-04.js'), 'utf8'),
  r14: fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8'),
  r18: fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-18.js'), 'utf8'),
};
const clientSlice = (file, name) => extractFunctionSource(CLIENT_SOURCES[file], name, { kind: 'function' }).text;

const { createMeasurementLedger, buildGeometryClaim } = require('../public/js/terminal-geometry-claim');
const { evaluateGeometryClaimAck } = require('../public/js/terminal-geometry-claim-ack');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');

// A read-only viewer tab on socket generation 11, term 120x40, holding owner generation 2.
// `fitProposal` is what the pane's fit addon proposes (the diff the local fit reports); the tab
// deliberately claims the incumbent rendered grid, never the proposal.
function makeGeometryReclaimHarness({
  fitProposal = { cols: 100, rows: 30 },
  sessionVisibility = 'active',
  visibilityState = 'visible',
  rect = { width: 960, height: 640 },
  // Optional deterministic clock: `{ now }` is read by every Date.now() in the sliced runtime.
  // Omitted -> the real Date (the pre-existing behaviour for the tests that never advance time).
  clock = null,
} = {}) {
  const outbound = [];
  const context = {
    Number, String, Math, Date: clock ? { now: () => clock.now } : Date, JSON, queueMicrotask,
    state: {
      _socketGeneration: 11, activeTab: 'viewer', sessions: new Map(),
      ws: { readyState: 1, _ctmHelloReceived: true },
    },
    document: { visibilityState, hidden: visibilityState !== 'visible' },
    window: {
      SessionGeometryRuntime: { createSessionGeometryRuntime },
      TerminalGeometryClaim: { createMeasurementLedger, buildGeometryClaim },
      TerminalGeometryClaimAck: { evaluateGeometryClaimAck },
    },
    send(message) { outbound.push(message); return true; },
    _sessionViewState: () => ({ layoutEpoch: 1, visibilityEpoch: 1 }),
    _sessionVisibility: () => sessionVisibility,
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
    _applyTerminalActivationGrid: () => {},
    _sendTerminalResizeIfChanged: () => false,
    _onTerminalGeometryClaimAckResetV2: () => false,
    isSessionVisibleInSplit: () => false,
    _queueTerminalActivationGridCorrection: () => {},
    _scheduleTerminalActivationSettleFit: () => {},
    _reclaimGeometryAfterRevoke: () => false,
    _reportResumeBeacon: () => {},
    GEOMETRY_CLAIM_ACK_DEADLINE_MS: 5000,
    GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS: 5000,
    GEOMETRY_QUEUED_CLAIM_SENT_DEADLINE_MS: 15000,
  };
  const session = {
    _id: 'viewer',
    term: { cols: 120, rows: 40, element: { getBoundingClientRect: () => rect } },
    fitAddon: fitProposal ? { proposeDimensions: () => fitProposal } : null,
  };
  context.state.sessions.set('viewer', session);
  vm.createContext(context);
  vm.runInContext([
    clientSlice('r01', '_terminalGeometryMeasurementContextV2'),
    clientSlice('r01', '_currentTerminalGeometryMeasurementV2'),
    clientSlice('r01', '_sendTerminalGeometryClaimV2'),
    clientSlice('r01', '_requestTerminalGeometryOwnershipForInput'),
    clientSlice('r04', '_sessionGeometryRuntimeFor'),
    clientSlice('r04', '_sessionGeometrySnapshot'),
    clientSlice('r04', '_terminalLocalFitProposal'),
    clientSlice('r18', '_recordTerminalFitMeasurement'),
    clientSlice('r02', '_queuedTerminalGeometryClaimRecordV2'),
    clientSlice('r02', '_onTerminalGeometryClaimAckV2'),
    clientSlice('r14', '_geometryClaimAckDeadlineDecision'),
    clientSlice('r14', '_geometryQueuedClaimDeadlineMs'),
    clientSlice('r14', '_abandonQueuedTerminalGeometryClaimV2'),
    clientSlice('r14', '_evaluateGeometryClaimAckDeadline'),
  ].join('\n'), context);
  const runtime = context._sessionGeometryRuntimeFor(session);
  runtime.setViewerRole('secondary'); // access = 'read-only'
  runtime.setOwnerGeneration(2);
  return {
    session,
    keystroke: () => context._requestTerminalGeometryOwnershipForInput(session, 'viewer', 'keyboard'),
    claims: () => outbound.filter((message) => message.type === 'terminal-geometry-claim-v2'),
    // An ACK for the claim this tab actually sent (correlated by the awaiting token).
    ack: (extra) => context._onTerminalGeometryClaimAckV2({
      type: 'terminal-geometry-claim-ack-v2', id: 'viewer', socketGeneration: 11,
      measurementId: session._terminalGeometryClaimAwaitingV2?.measurementId ?? 1,
      expectedOwnerGeneration: session._terminalGeometryClaimAwaitingV2?.expectedOwnerGeneration ?? 2,
      ownerGeneration: 2, committedGrid: { cols: 120, rows: 40 }, ...extra,
    }),
    // The silent-ACK watchdog the tick loop runs; true means it is still armed (or fired).
    ackDeadlineFires: (now = (clock ? clock.now : Date.now())) => context._evaluateGeometryClaimAckDeadline(session, now),
    sentKey: () => session._terminalGeometryClaimSentKeyV2,
    sentAt: () => Number(session._terminalGeometryClaimSentAtV2 || 0),
    queued: () => session._terminalGeometryClaimQueuedV2,
    setNow: (value) => { if (clock) clock.now = value; },
  };
}

// The contract each reclaim test asserts: after the ACK, one more keystroke must be able to put a
// NEW claim on the wire (the tab must be able to take the terminal back). The claim-sent key may
// only suppress a send while that exact claim is genuinely in flight, so a finished queued claim
// (past its bounded replay deadline) and a retained claim (finished, not granted) both clear it.

test('a queued claim ack must not wedge the tab: a later keystroke re-asks', () => {
  const h = makeGeometryReclaimHarness({ clock: { now: 1000 } });
  h.keystroke();
  assert.equal(h.claims().length, 1, 'the first keystroke claims the terminal');
  assert.equal(h.claims()[0].intent, 'keyboard');
  assert.equal(h.sentKey(), '11:1:2:keyboard');
  h.ack({ disposition: 'queued', reason: 'interaction-hysteresis-queued' });
  // While the server's replay is still due the claim is in flight and a keystroke is deduped...
  h.setNow(h.sentAt() + 14_999);
  h.ackDeadlineFires();
  h.keystroke();
  assert.equal(h.claims().length, 1, 'before the queued deadline nothing new is sent');
  // ...once it passes, the queued claim is finished and the next keystroke re-asks.
  h.setNow(h.sentAt() + 15_000);
  h.ackDeadlineFires();
  h.keystroke();
  assert.equal(h.claims().length, 2, 'a queued ack whose replay never arrives must still let a later keystroke re-ask');
});

test('a retained claim ack (any reason) must not wedge the tab either: a later keystroke re-asks', () => {
  for (const reason of ['live-owner-retained', 'other-viewer-retained']) {
    const h = makeGeometryReclaimHarness();
    h.keystroke();
    h.ack({ disposition: 'retained', reason });
    h.keystroke();
    assert.equal(h.claims().length, 2, `retained/${reason} must still let the next keystroke re-ask`);
  }
});

test('a keystroke before the queued replay deadline is still deduped', () => {
  const h = makeGeometryReclaimHarness({ clock: { now: 1000 } });
  h.keystroke();
  h.ack({ disposition: 'queued', reason: 'interaction-hysteresis-queued' });
  assert.equal(h.sentKey(), '11:1:2:keyboard', 'the key is kept while the replay is due');
  h.setNow(h.sentAt() + 14_999);
  h.ackDeadlineFires();
  assert.ok(h.queued(), 'the queued flag survives a tick before the deadline');
  h.keystroke();
  assert.equal(h.claims().length, 1, 'the in-flight queued claim still suppresses the identical send');
});

test('a keystroke after the queued replay deadline sends a fresh claim', () => {
  const h = makeGeometryReclaimHarness({ clock: { now: 1000 } });
  h.keystroke();
  h.ack({ disposition: 'queued', reason: 'interaction-hysteresis-queued' });
  h.setNow(h.sentAt() + 15_000);
  h.ackDeadlineFires();
  assert.equal(h.sentKey(), null, 'the finished queued claim clears the dedupe key');
  assert.equal(h.queued(), null, 'and the queued flag');
  h.keystroke();
  assert.equal(h.claims().length, 2, 'so the next keystroke asks again');
});

test('a queued ack that carries a replay due time uses dueAt + 5 s as its deadline', () => {
  const h = makeGeometryReclaimHarness({ clock: { now: 1000 } });
  h.keystroke();
  h.ack({ disposition: 'queued', reason: 'interaction-hysteresis-queued', dueAt: 100_000 });
  h.setNow(104_999);
  h.ackDeadlineFires();
  h.keystroke();
  assert.equal(h.claims().length, 1, 'before dueAt + 5 s the claim is still in flight');
  h.setNow(105_000);
  h.ackDeadlineFires();
  h.keystroke();
  assert.equal(h.claims().length, 2, 'at dueAt + 5 s the claim is finished and the next keystroke re-asks');
});

test('a retained ack does not itself put a claim on the wire', () => {
  const h = makeGeometryReclaimHarness();
  h.keystroke();
  h.ack({ disposition: 'retained', reason: 'live-owner-retained' });
  assert.equal(h.claims().length, 1, 'the ack handler never re-sends a claim by itself');
  assert.equal(h.sentKey(), null, 'but the finished claim is cleared for the next keystroke');
  h.keystroke();
  assert.equal(h.claims().length, 2, 'and the next keystroke re-asks');
});

// Control: the one disposition that always DID clear the key ('rejected') re-asks on the next
// keystroke, so the tests above measure the dedupe and not a broken harness.
test('control: a rejected claim ack clears the sent key and the next keystroke re-asks', () => {
  const h = makeGeometryReclaimHarness();
  h.keystroke();
  h.ack({ disposition: 'rejected', reason: 'measurement-stale' });
  assert.equal(h.sentKey(), null, 'a rejected ack clears the claim-sent key');
  h.keystroke();
  assert.equal(h.claims().length, 2);
});

test('a visible read-only tab with a differing local fit still claims the rendered grid', () => {
  const h = makeGeometryReclaimHarness({ fitProposal: { cols: 100, rows: 30 } });
  assert.equal(h.keystroke(), true, 'the keystroke reports it recorded a measurable grid');
  assert.equal(h.claims().length, 1, 'exactly one claim reaches the wire');
  assert.equal(h.claims()[0].measurement.cols, 120, 'the claim asserts the incumbent rendered grid');
  assert.equal(h.claims()[0].measurement.rows, 40);
});

test('the fit-proposal branch only declines to claim when the pane is not a visible, measured grid', () => {
  // A visible tab always records a proof and claims; the branch declines (returns false, sends
  // nothing) only when the measurement ledger refuses the context: a hidden session, a hidden
  // document, or a zero-size pane -- none of which a user can be typing into.
  for (const [label, opts] of [
    ['hidden session', { sessionVisibility: 'hidden' }],
    ['hidden document', { visibilityState: 'hidden' }],
    ['zero-size pane', { rect: { width: 0, height: 0 } }],
  ]) {
    const h = makeGeometryReclaimHarness(opts);
    assert.equal(h.keystroke(), false, `${label}: no measurable proof, so no claim`);
    assert.equal(h.claims().length, 0, `${label}: nothing reaches the wire`);
  }
});
