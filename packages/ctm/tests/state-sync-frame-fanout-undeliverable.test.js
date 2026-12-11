'use strict';

// Terminal-delivery-contract simplification.
// Repurposed from the admission-drop-reason coverage, landed in this change --
// the frame channel bypasses lib/ws-send-admission.js entirely (server.js's 'frame' worker-
// message handler calls client.send directly, so its only non-delivery outcome is a throwing/
// closed socket, 'send-error'; DROPPED_HIDDEN/hard-close/backpressure drop reasons for frames
// are gone). Likewise handleInputPrepared's dispositions collapse to written / held
// (with reason) / refused (read-only viewer) / dedup.
//
// The full 'frame' handler and _handleInputPrepared in server.js sit behind ~500 lines each of
// session/client/worker scaffolding that the existing state-sync-frame-fanout.test.js
// structural-pin tests already establish is not independently instantiable outside the real
// server process. Following that file's own convention (see its 'structural pin: ...' tests),
// these pin the exact source anchors for the frame send-path bypass and the input-outcome
// collapse, rather than re-deriving a parallel server harness that would immediately drift
// from the real handlers.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { planFrameFanout } = require('../lib/state-sync/frame-fanout');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');
const { enqueueDeferredInput, drainDeferredInputs } = require('../lib/deferred-input-generation');

function frameHandlerBody() {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf("if (msg.type === 'frame') {");
  const end = serverSrc.indexOf("if (msg.type === 'approval-alert')");
  assert.ok(start >= 0 && end > start, 'anchors must be present');
  return { serverSrc, body: serverSrc.slice(start, end) };
}

// The frame channel's per-client send no longer goes through admission at
// all -- no admitWsSend/_wsSend call, no channel:'frame' argument anywhere in the fan-out. It
// still funnels through the single off-protocol-send-lint-legal primitive, sendFrame, rather
// than a raw client.send.
test('the frame fan-out sends via sendFrame -- no admission call for the frame channel', () => {
  const { body } = frameHandlerBody();
  assert.match(body, /sendFrame\(client, preEncoded !== undefined \? preEncoded : JSON\.stringify\(payload\)\)/,
    'the per-client send must go through sendFrame, not _wsSend/admittedWsSend/a raw client.send');
  assert.doesNotMatch(body, /_wsSend\(client/, 'no _wsSend call for a frame client any more');
  assert.doesNotMatch(body, /admittedWsSend\(client/, 'no admittedWsSend call for a frame client any more');
  assert.doesNotMatch(body, /client\.send\(/, 'no raw client.send -- sendFrame is the only send primitive');
  assert.doesNotMatch(body, /channel:\s*'frame'/, "no admission call is ever told channel:'frame'");
  assert.doesNotMatch(body, /DROPPED_HIDDEN/, 'DROPPED_HIDDEN is gone -- forbidden identifier');
});

test('DROPPED_HIDDEN no longer exists as an admission result', () => {
  assert.equal('DROPPED_HIDDEN' in ADMISSION_RESULTS, false);
});

test('structural pin: _postFrameUndeliverable routes through headlessWorker.postMessage — the one facade every per-session worker message uses', () => {
  const { serverSrc } = frameHandlerBody();
  const start = serverSrc.indexOf('function _postFrameUndeliverable(');
  assert.ok(start >= 0, '_postFrameUndeliverable must exist');
  const body = serverSrc.slice(start, start + 900);
  assert.match(body, /headlessWorker\.postMessage\(\{/, 'must post through headlessWorker, no second routing path');
  assert.match(body, /type:\s*'frame-undeliverable'/);
  assert.match(body, /reason:\s*String\(reason \|\| 'unknown'\)/);
  assert.match(body, /_reportWorkerIpc\('keyframe', error, sessionId\)/, 'same try/catch + _reportWorkerIpc shape as every existing frame-undeliverable post');
});

// grounding: the ONLY non-delivery outcome left in the per-client deliverTo loop is a
// throwing/closed client.send -- 'hard-close' and 'backpressure' drop reasons (the
// admission bookkeeping) are deleted along with the admission call itself.
test('the per-client deliverTo loop\'s only non-SENT reason is send-error -- hard-close/backpressure bookkeeping is deleted', () => {
  const { body } = frameHandlerBody();
  const elseStart = body.indexOf('} else {\n          // Bypassing admission');
  assert.ok(elseStart >= 0, 'the non-delivery branch must exist');
  const elseBody = body.slice(elseStart, elseStart + 900);
  // No admission-result-derived dropReason ternary left (that computed 'hard-close'/
  // 'backpressure' from ADMISSION_RESULTS) -- only the prose comment may still name them as
  // history, so this checks for the CODE pattern, not the bare words.
  assert.doesNotMatch(elseBody, /sendResult === ADMISSION_RESULTS/, 'no admission-result branching left in the frame send path');
  assert.doesNotMatch(elseBody, /const dropReason =/, 'no dropReason ternary left -- the reason is the single literal send-error');
  assert.match(elseBody, /_noteStateSyncFrameDrop\(msg\.sessionId, 'send-error', client\.clientId \|\| ''\)/);
  const postAt = elseBody.indexOf('_postFrameUndeliverable({');
  assert.ok(postAt >= 0, '_postFrameUndeliverable must be called in the non-delivery branch');
  const postCall = elseBody.slice(postAt, postAt + 320);
  assert.match(postCall, /sessionId:\s*msg\.sessionId/);
  assert.match(postCall, /clientId:\s*client\.clientId/);
  assert.match(postCall, /socketGeneration:\s*client\.socketGeneration/);
  assert.match(postCall, /seq:\s*msg\.seq/);
  assert.match(postCall, /reason:\s*'send-error'/);
  assert.match(postCall, /wasKeyframe:\s*Number\(msg\.baseSeq \|\| 0\) === 0/);
});

// The invalid-baseline fence gate is
// deleted from planFrameFanout -- the only skip reason left is 'not-eligible' (not subscribed /
// socket not open), which has no delivery record in the emitter to clear, so the skip loop now
// ONLY traces for typing-latency and NEVER posts frame-undeliverable.
test('the skip loop never posts frame-undeliverable -- not-eligible has no delivery record', () => {
  const { body } = frameHandlerBody();
  const skipLoopStart = body.indexOf('for (const skip of plan.skippedClients || []) {');
  assert.ok(skipLoopStart >= 0);
  const skipLoopEnd = body.indexOf('\n      }', skipLoopStart);
  const skipLoop = body.slice(skipLoopStart, skipLoopEnd);
  assert.doesNotMatch(skipLoop, /_postFrameUndeliverable\(/, 'no skip reason in this loop ever posts frame-undeliverable');
  assert.match(skipLoop, /stage:\s*'frame-dropped'/, 'typing-latency tracing stays for every skip');
});

// Superseded by state-sync pipelined deltas: with a window of
// unacked frames, a held (dropped) frame must reset the emitter's window, so the hold now posts
// frame-undeliverable per targeted client -- through the same planFrameFanout as delivery.
test('a restore-hold drop returns early and posts frame-undeliverable to every client the frame targeted', () => {
  const { serverSrc } = frameHandlerBody();
  const holdStart = serverSrc.indexOf('if (holdingRestoreFrames) {');
  assert.ok(holdStart >= 0);
  const holdEnd = serverSrc.indexOf('\n    if (session && session.clients) {\n      const frame', holdStart);
  assert.ok(holdEnd > holdStart, 'restore-hold block must precede the main delivery loop');
  const holdBody = serverSrc.slice(holdStart, holdEnd);
  assert.match(holdBody, /session\._stateSyncRestoreHold\.dropped/, 'the hold counter/diag stays');
  assert.match(holdBody, /_noteStateSyncFrameDrop\(msg\.sessionId, 'restore-hold'\)/);
  assert.match(holdBody, /const heldPlan = planFrameFanout\(session\.clients, \{/, 'the hold plans targets exactly like delivery');
  assert.match(holdBody, /targetClientId: msg\.targetClientId/, 'a targeted frame is reported only to its target');
  assert.match(holdBody, /for \(const client of heldPlan\.deliverTo\) \{\s*_postFrameUndeliverable\(\{/, 'every planned client gets one undeliverable post');
  assert.match(holdBody, /seq: msg\.seq,\s*reason: 'restore-hold'/, 'the post names the dropped seq and the hold reason');
  assert.match(holdBody, /\n\s*return;\s*\n\s*\}\s*$/, 'the hold still returns before the delivery loop');
});

test('fan-out eligibility is ws.viewing.has(id) && readyState === 1 -- not a separate attachment authority', () => {
  const { body } = frameHandlerBody();
  assert.match(body, /isSubscribed:\s*\(client, sessionId\) => client\?\.viewing instanceof Set && client\.viewing\.has\(sessionId\)/);
});

test('grounding: planFrameFanout ignores _invalidBaseline entirely; the only skip reason is not-eligible', () => {
  const isSubscribed = () => true;
  const formerlyFenced = { clientId: 'formerly-fenced', socketGeneration: 1, readyState: 1, _invalidBaseline: new Set(['s1']) };
  const healthy = { clientId: 'healthy', socketGeneration: 1, readyState: 1 };
  const notSubscribed = { clientId: 'not-subscribed', socketGeneration: 1, readyState: 1 };
  const plan = planFrameFanout([formerlyFenced, healthy, notSubscribed], {
    isSubscribed: (client) => client !== notSubscribed,
    sessionId: 's1',
    frameKind: 'diff',
  });
  assert.deepStrictEqual(plan.deliverTo, [formerlyFenced, healthy],
    '_invalidBaseline no longer excludes a client from delivery');
  assert.deepStrictEqual(plan.skippedClients, [{ client: notSubscribed, reason: 'not-eligible' }]);
});

// --- handleInputPrepared's four outcomes -------------------------------------------

function inputHandlerBody() {
  // _handleInputPrepared was moved VERBATIM out of server.js into lib/terminal-input-prepared.js,
  // so its body reads server.js bindings as `_deps.<name>`; append the module with that seam prefix
  // stripped before slicing the handler out by its signature.
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  const signature = 'async function _handleInputPrepared(ws, msg, existingInput, options = {}) {';
  const start = serverSrc.indexOf(signature);
  assert.ok(start >= 0, '_handleInputPrepared must exist');
  // The signature itself contains a balanced `{}` (the `options = {}` default) -- start brace
  // counting from the function's own opening brace, right after the signature literal.
  let depth = 1;
  const open = start + signature.length;
  let end = -1;
  for (let i = open; i < serverSrc.length; i += 1) {
    if (serverSrc[i] === '{') depth += 1;
    else if (serverSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > start, 'unterminated _handleInputPrepared');
  return serverSrc.slice(start, end);
}

// 'held' is
// deleted from the server. Every _recordRuntimeInputOutcome(...) call in the body uses
// 'refused' or 'dedup' as its outcome -- never 'held', 'dropped', or 'rejected'.
test('handleInputPrepared\'s outcomes are only refused / dedup -- no held/dropped/rejected literal left', () => {
  const body = inputHandlerBody();
  const outcomeCalls = [...body.matchAll(/_recordRuntimeInputOutcome\([^,]+,\s*[^,]+,\s*'([a-z]+)'/g)]
    .map((m) => m[1]);
  assert.ok(outcomeCalls.length > 0, 'must find at least one _recordRuntimeInputOutcome call');
  assert.ok(outcomeCalls.every((o) => o === 'refused' || o === 'dedup'), `unexpected outcomes: ${outcomeCalls.join(', ')}`);
  assert.doesNotMatch(body, /_recordRuntimeInputOutcome\([^,]+,\s*[^,]+,\s*'held'/, "no 'held' outcome literal may remain");
  // 'dedup' is used ONLY for the pre-existing 10ms IME dedup, and carries no reason.
  const dedupCalls = [...body.matchAll(/_recordRuntimeInputOutcome\([^,]+,\s*[^,]+,\s*'dedup'[^)]*\)/g)];
  assert.equal(dedupCalls.length, 1, "'dedup' must be reserved for the IME dedup outcome");
});

test('every admission rejection refuses now -- the read_only/held split is gone', () => {
  const body = inputHandlerBody();
  assert.match(body, /_recordRuntimeInputOutcome\(\s*\n\s*session, msg, 'refused', `terminal_input_\$\{terminalAdmission\.reason\}`,\s*\n\s*\)/,
    'every admission-rejected reason (read-only viewer AND no-PTY-yet) now refuses the same way');
  assert.doesNotMatch(body, /'held'\s*[,)]/, "no 'held' outcome argument may remain in _handleInputPrepared");
});

test('mouse reports and control sequences during resume are told to the sender via buildInputDroppedPayload, then refused', () => {
  const body = inputHandlerBody();
  const gateDropAt = body.indexOf("const reason = gate.droppedMouse > 0 ? 'resume_mouse_report' : 'resume_control_sequence';");
  assert.ok(gateDropAt >= 0);
  const gateDropCall = body.slice(gateDropAt, gateDropAt + 900);
  assert.match(gateDropCall, /promptSubmissionContract\.buildInputDroppedPayload\(msg, reason\)/,
    'the inline input-dropped payload must be collapsed into buildInputDroppedPayload');
  assert.match(gateDropCall, /_recordRuntimeInputOutcome\(session, msg, 'refused', reason\)/);
});

test('a refused keystroke reaches _resumeInputStatusFromEnvelope/duplicate-phase mapping as refused (no more held/dropped result)', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf('function _resumeInputStatusFromEnvelope(envelope) {');
  assert.ok(start >= 0);
  const body = serverSrc.slice(start, start + 700);
  assert.match(body, /result === 'deferred'\) return 'held'/,
    "only the unrelated enter-advance flow's 'deferred' result still maps to the 'held' public status");
  assert.match(body, /result === 'rejected' \|\| result === 'refused' \|\| result === 'dedup'\) return 'refused'/);
  assert.doesNotMatch(body, /result === 'held'/, "no envelope.result === 'held' branch may remain");
});

// The ONLY remaining byte retention across a PTY lifecycle is the parking
// queue, kept only for the park-abort write -- a keystroke enqueued here via the SAME
// lib/deferred-input-generation.js primitives the server wires up
// (session._parkingInputQueue = enqueueDeferredInput(...)) is written to the PTY, in order, if
// parking aborts before the TERM signal (abortBeforeSignal); if parking completes, those same
// entries are refused instead (see the report section), never replayed.
test('a parked keystroke is written to the PTY in order if parking aborts, via the real deferred-input queue', () => {
  // The parking-queue enqueue lives in the moved _handleInputPrepared body (now in
  // lib/terminal-input-prepared.js); read the module with its seam prefix stripped and appended.
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  assert.match(serverSrc, /session\._parkingInputQueue = enqueueDeferredInput\(\s*\n\s*session\._parkingInputQueue,/,
    'server.js must enqueue a parked keystroke into the real deferred-input queue, not just relabel it');

  let queue = [];
  queue = enqueueDeferredInput(queue, 'a', 5);
  queue = enqueueDeferredInput(queue, 'b', 5);
  queue = enqueueDeferredInput(queue, 'c', 5);
  const drained = drainDeferredInputs(queue, 5);
  assert.deepEqual(drained.data, ['a', 'b', 'c'], 'parked keystrokes replay in the order they were typed');
});
