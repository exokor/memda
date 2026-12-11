'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  createTypingInteractionTraceStore, noteWorkerStageMessage, MAIN_SPANS_MIN_WINDOW_MS,
} = require('../lib/typing-interaction-trace');
const { isSingleGraphemeEcho } = require('../lib/typing-worker-stages');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = [
  require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js'),
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'attachment.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8'),
  // apiDiagnosticsPerfSummary moved VERBATIM out of server.js into
  // lib/api/diagnostics.js, so its body now reads its server.js bindings as `_deps.<name>`;
  // append the module with that seam prefix stripped (same convention as
  // tests/memda-history-request-contract.test.js).
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'diagnostics.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\.\//g, "require('./lib/"),
  // The terminal-input-prepared cluster (_handleInputPrepared,
  // _wakeDeferredOnInput, _runtimeMetadataForDeferredMessage, _recordAcceptedInteractiveInputForAnalysis)
  // moved VERBATIM out of server.js into lib/terminal-input-prepared.js, so its body reads its
  // server.js bindings as `_deps.<name>`; append the module with that seam prefix stripped.
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, ''),
].join('\n');
// 'frame-receipt' moved verbatim out of
// server.js's switch into lib/ws/state-sync.js.
const stateSync = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'state-sync.js'), 'utf8');
const client = readDashboardClientSource(path.join(__dirname, '..'));
const presentationIntegration = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-presentation-integration.js'), 'utf8');
// _newTypingInteractionId moved out of index.html's inline script into
// public/js/core/01-util.js (pure-helper extraction). Its
// source text now lives there instead of at a position inside `client`.
const coreUtil = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
const clientHealth = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'client-health-main.js'), 'utf8');
const streamView = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-view.js'), 'utf8');

test('ordinary running input carries a stable interaction id and stage timestamps', () => {
  const inputStart = client.indexOf('function _sendTerminalInputThroughResumeGate');
  const inputEnd = client.indexOf('\nfunction _sanitizeResumeDraft', inputStart);
  const body = client.slice(inputStart, inputEnd);
  assert.match(body, /interactionId/);
  assert.match(body, /interactionStartedAt/);
  assert.match(body, /agentType/);

  const forwardStart = client.indexOf('function _forwardTerminalInput');
  const forwardEnd = client.indexOf('\nfunction _terminalObserveForwardedInput', forwardStart);
  const forward = client.slice(forwardStart, forwardEnd);
  assert.match(forward, /opts\._terminalAdmission \|\| _admitTerminalProviderInput/);
  const handlerStart = client.indexOf('function _handleTerminalData');
  const handlerEnd = client.indexOf('term\.attachCustomKeyEventHandler', handlerStart);
  assert.match(client.slice(handlerStart, handlerEnd), /inputTrace\._terminalAdmission = admission/);

  const serverStart = server.indexOf('function _writeInputWithEchoTracking');
  const serverEnd = server.indexOf('\nfunction _recordInputEchoFromFrame', serverStart);
  const serverBody = server.slice(serverStart, serverEnd);
  assert.match(serverBody, /_typingInteractionTraces\.begin/);
  assert.match(serverBody, /server-received/);
  assert.match(serverBody, /pty-written/);
  assert.ok(
    serverBody.indexOf('const written = _writeLifecyclePty')
      < serverBody.indexOf('_noteInputEchoSequence(session, inputSeq'),
    'the worker input barrier must be posted only after the PTY accepted the input',
  );
  const noteStart = server.indexOf('function _noteTypingInteraction');
  const noteEnd = server.indexOf('\n}', noteStart) + 2;
  const noteBody = server.slice(noteStart, noteEnd);
  assert.match(noteBody, /result\?\.sessionId/);
  assert.match(noteBody, /result\?\.clientId/);
});

test('Codex input uses a random non-content id without browser-side trace transforms', () => {
  const helperStart = coreUtil.indexOf('function _newTypingInteractionId');
  assert.ok(helperStart >= 0, 'random interaction id helper must exist');
  const helperEnd = coreUtil.indexOf('\n}', helperStart) + 2;
  const helperBody = coreUtil.slice(helperStart, helperEnd);
  const inputStart = client.indexOf('function _sendTerminalInputThroughResumeGate');
  const inputEnd = client.indexOf('\nfunction _sanitizeResumeDraft', inputStart);
  const body = helperBody + '\n' + client.slice(inputStart, inputEnd);
  assert.match(body, /crypto\.randomUUID/);
  assert.match(coreUtil, /crypto\.getRandomValues/);
  assert.doesNotMatch(body, /TextEncoder|inputBytes|printableInput|interactionSampled/);
  assert.doesNotMatch(body, /\[\s*id,\s*interactionSeq/);
});

test('server computes Codex trace bytes and printable classification from received input', () => {
  const serverStart = server.indexOf('function _writeInputWithEchoTracking');
  const serverEnd = server.indexOf('\nfunction _recordInputEchoFromFrame', serverStart);
  const body = server.slice(serverStart, serverEnd);
  assert.match(body, /Buffer\.byteLength\(String\(data \|\| ''\), 'utf8'\)/);
  assert.match(body, /_isPrintableTypingInput\(data\)/);
  assert.match(body, /sampled:\s*_typingInteractionTelemetryEnabled[\s\S]{0,160}_sampleCodexTypingInteraction\(interactionId\)/);
  assert.match(body, /context:\s*_typingInteractionTelemetryEnabled[\s\S]{0,160}_codexInputTraceContext\(\)/);
  assert.match(body, /detectAgentType\(session\.cmd \|\| ''\)/);
  assert.match(body, /interactionId = _randomTypingInteractionId\(trace\.interactionId\)/);
  assert.match(body, /_typingInteractionTraces\.begin\(\{\s*interactionId,/);

  const preparedStart = server.indexOf('function _handleInputPrepared');
  const preparedEnd = server.indexOf('\nfunction ', preparedStart + 20);
  assert.doesNotMatch(server.slice(preparedStart, preparedEnd), /interactionSampled/);
});

test('first raw PTY output completes the native round-trip boundary', () => {
  const helperStart = server.indexOf('function _noteFirstPtyOutputForTyping');
  const helperEnd = server.indexOf('\nfunction ', helperStart + 20);
  assert.ok(helperStart >= 0, 'raw PTY output helper must exist');
  assert.match(server.slice(helperStart, helperEnd), /stage:\s*'pty-output'/);

  const processStart = server.indexOf('const processPtyData =');
  const processEnd = server.indexOf('\n  };', processStart);
  const processBody = server.slice(processStart, processEnd);
  assert.match(processBody, /_noteFirstPtyOutputForTyping\(runtime\.session, now\)/);
});

test('Codex input trace uses unified typing telemetry and has a redacted perf-summary view', () => {
  assert.match(server, /CTM_TYPING_E2E_TELEMETRY/);
  assert.match(server, /codexInputTraces:\s*_typingInteractionTelemetryEnabled/);
  assert.match(server, /_typingInteractionTraces\.publicSnapshot/);
  assert.match(server, /codexInputTrace:\s*_typingInteractionTelemetryEnabled/);
  assert.doesNotMatch(server, /CTM_CODEX_INPUT_TRACE|_codexInputTraceEnabled/);
  assert.doesNotMatch(client, /CTM_CODEX_INPUT_TRACE/);
});

test('only a single printable grapheme is recorded as this key\'s predicted echo char', () => {
  const start = server.indexOf('function _randomTypingInteractionId');
  const end = server.indexOf('\nfunction _recordInputEchoFromFrame', start);
  let now = 1_000;
  const traces = createTypingInteractionTraceStore({ now: () => now, publicLimit: 8 });
  const context = {
    Buffer,
    Map,
    isSingleGraphemeEcho,
    crypto: { randomUUID: () => 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    _typingInteractionTracingEnabled: true,
    _typingInteractionTelemetryEnabled: false,
    detectAgentType: () => 'codex',
    _codexInputTraceContext: () => ({ hostPressure: 0.5, shedding: false, analysisPhase: 'idle', checkpointPhase: 'idle' }),
    _typingInteractionTraces: traces,
    _noteTypingInteraction: (event) => traces.note(event),
    _writeLifecyclePty: (session, data, source, options = {}) => ({ posted: true, inputSeq: options.inputSeq || 1 }),
    _noteInputEchoSequence() {},
    isPureMouseReportInput: () => false,
  };
  vm.runInNewContext(
    `${server.slice(start, end)}\nthis.write = _writeInputWithEchoTracking;`,
    context,
  );
  const session = { id: 'private-session', cmd: 'codex', ptyProcess: {} };
  const echoCharFor = (data) => {
    const { inputSeq } = context.write(session, data, 'input', {
      interactionId: '82ee399d-69c7-4676-8711-000000000000',
      interactionStartedAt: 1_000,
      serverReceivedAt: 1_000,
    });
    return session._typingInteractionByInputSeq.get(inputSeq)?.echoChar;
  };

  assert.equal(echoCharFor('x'), 'x');
  assert.equal(echoCharFor('é'), 'é');
  for (const silent of ['\r', '\x1b[A', 'hello', '\x7f']) {
    assert.ok(!echoCharFor(silent), `${JSON.stringify(silent)} must carry no predicted echo char`);
  }
});

test('synthetic server PTY delay flows through the joined public trace', () => {
  const start = server.indexOf('function _randomTypingInteractionId');
  const end = server.indexOf('\nfunction _recordInputEchoFromFrame', start);
  let now = 1_000;
  const traces = createTypingInteractionTraceStore({ now: () => now, publicLimit: 8 });
  const context = {
    Buffer,
    Date: { now: () => now },
    Map,
    // The sliced _writeInputWithEchoTracking now classifies the key through this
    // (real) helper before recording an echoChar.
    isSingleGraphemeEcho,
    crypto: { randomUUID: () => 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    _typingInteractionTracingEnabled: true,
    _typingInteractionTelemetryEnabled: true,
    detectAgentType: () => 'codex',
    _codexInputTraceContext: () => ({
      hostPressure: 0.5,
      shedding: false,
      analysisPhase: 'idle',
      checkpointPhase: 'idle',
    }),
    _typingInteractionTraces: traces,
    _noteTypingInteraction: event => traces.note(event),
    // _writeLifecyclePty now returns { posted, inputSeq }, never a bare boolean -- posted is "handed to the
    // host", not "written" (that fact only exists once an input-ack arrives).
    _writeLifecyclePty: (session, data, source, options = {}) => {
      now = 1_005;
      return { posted: true, inputSeq: options.inputSeq || 1 };
    },
    _noteInputEchoSequence() {},
    // The sliced source now branches on this before the keystroke path;
    // this test drives a real (non-mouse) keystroke, so a stub that never classifies as
    // mouse is sufficient here -- the mouse branch itself is pinned separately in
    // session-input-server-wiring.test.js.
    isPureMouseReportInput: () => false,
  };
  vm.runInNewContext(
    `${server.slice(start, end)}\nthis.write = _writeInputWithEchoTracking; this.noteOutput = _noteFirstPtyOutputForTyping;`,
    context,
  );
  const session = { id: 'private-session', cmd: 'codex', ptyProcess: {} };
  const interactionId = '82ee399d-69c7-4676-8711-000000000000';
  const written = context.write(session, 'é', 'input', {
    interactionId,
    interactionStartedAt: 1_000,
    serverReceivedAt: 1_002,
  });
  assert.equal(written.posted, true);
  // 'pty-written' is stamped by _onHostInputAck (out of this slice), never by
  // _writeInputWithEchoTracking itself -- simulate an immediate 'written' ack landing right
  // after the frame was posted.
  traces.note({ interactionId, stage: 'pty-written', at: now });
  now = 1_205;
  context.noteOutput(session, now);
  traces.note({ interactionId, stage: 'applied', at: 1_210 });
  traces.note({ interactionId, stage: 'painted', at: 1_216 });
  now = 1_216;

  const publicRow = traces.publicSnapshot().interactions[0];
  assert.equal(publicRow.inputBytes, 2);
  assert.equal(publicRow.stagesMs.ptyRoundTrip, 200);
  assert.doesNotMatch(JSON.stringify(publicRow), /private-session/);
});

test('echo tracker records ordinary sessions and frame receipts carry joined interactions', () => {
  const echoBody = extractFunctionSource(server, '_recordInputEchoFromFrame', { kind: 'function' }).text;
  assert.match(echoBody, /mirror-revision/);
  assert.ok(
    echoBody.indexOf('mirror-revision') < echoBody.indexOf('!session._resumeAttemptState'),
    'ordinary trace must complete before the resume-only metric view branches',
  );

  const frameStart = client.indexOf('function onStateSyncFrame');
  const frameEnd = client.indexOf('\nfunction _stateSyncShouldApplyColdMismatchedKeyframe', frameStart);
  const frameBody = client.slice(frameStart, frameEnd);
  assert.match(frameBody, /_noteStateSyncSocketReceipt\(msg\)/);
  assert.match(frameBody, /interactionIds/);

  const dispatchStart = client.indexOf('function _dispatchWebSocketMessage');
  const dispatchEnd = client.indexOf('\n  function ', dispatchStart + 20);
  const dispatchBody = client.slice(dispatchStart, dispatchEnd);
  assert.ok(
    dispatchBody.indexOf('_noteStateSyncSocketReceipt(msg)') < dispatchBody.indexOf('onStateSyncFrame(msg)'),
    'socket receipt must be recorded before frame admission',
  );
});

// The server half of the arrival stamp. `frame-arrived` is noted at the value
// session-host-manager.js stamped (`msg._mainArrivedAt`, handed in as `target.frameArrivedAt`),
// exactly once, and only for the interactions this frame actually mirrors -- the same guard that
// owns `mirror-revision`. `mainSpans` is computed by the trace store from server.js's
// `_mainSpansForWindow` once BOTH frame-posted and frame-arrived are in -- in either order -- and
// only for a window at or above the floor, so the fast path asks perf-tracker for nothing.
function loadEchoRecorder({ now, recentSpans }) {
  const echoBody = extractFunctionSource(server, '_recordInputEchoFromFrame', { kind: 'function' }).text;
  const spansBody = extractFunctionSource(server, '_mainSpansForWindow', { kind: 'function' }).text;
  const notes = [];
  const spanQueries = [];
  let traces = null;
  const context = {
    Map,
    _perfTracker: {
      getRecentSpans: (options) => {
        spanQueries.push(options);
        return { recent: (recentSpans || []).map((span) => ({ ...span })) };
      },
    },
    _noteTypingInteraction: (event) => {
      notes.push(event);
      return traces.note(event);
    },
    recordSessionDiagnostic() {},
    telemetry: { track() {} },
    errorSink: { report() {} },
    broadcastToSession() {},
  };
  vm.runInNewContext(
    `${spansBody}\n${echoBody}\nthis.record = _recordInputEchoFromFrame; this.spans = _mainSpansForWindow;`,
    context,
  );
  traces = createTypingInteractionTraceStore({
    now: () => now, limit: 8, ttlMs: 60_000, mainSpansForWindow: context.spans,
  });
  return { traces, notes, spanQueries, record: context.record };
}

test('the main-arrival stamp is readable on the frame object but never changes its shape', () => {
  // A pool host's `serialized` missing reply is deep-equal to the shared headlessMissingReplies
  // table (tests-integration/terminal-bootstrap-server.test.js); an enumerable stamp broke it.
  const { _internals: { _stampMainArrival } } = require('../lib/session-host-manager');
  const frame = { type: 'serialized', sessionId: 's', requestId: 'r', missing: true };
  const before = Date.now();
  assert.equal(_stampMainArrival(frame), frame, 'returns the same object for chaining');
  assert.ok(frame._mainArrivedAt >= before, 'server.js reads msg._mainArrivedAt off the same object');
  assert.deepEqual(Object.keys(frame), ['type', 'sessionId', 'requestId', 'missing']);
  assert.deepEqual(frame, { type: 'serialized', sessionId: 's', requestId: 'r', missing: true });
  assert.equal(JSON.stringify(frame).includes('_mainArrivedAt'), false);
  assert.equal(_stampMainArrival(null), null);
});

test('server.js hands _mainSpansForWindow to the trace store', () => {
  assert.match(server, /mainSpansForWindow: \(startMs, endMs\) => _mainSpansForWindow\(startMs, endMs\)/);
});

test('frame-arrived is stamped once, at _mainArrivedAt, only for the interactions that get mirror-revision', () => {
  assert.equal(MAIN_SPANS_MIN_WINDOW_MS, 15, 'the floor: mainSpans are computed only from 15 ms up');
  const { traces, notes, spanQueries, record } = loadEchoRecorder({
    now: 900,
    recentSpans: [
      { name: 'sync:db', start: 900, end: 940, dur: 40 },
      { name: 'timer:flush', start: 910, end: 930, dur: 20 },
      { name: 'paint', start: 920, end: 925, dur: 5 },
      { name: 'op:fourth', start: 901, end: 904, dur: 3 },
      { name: 'op:elsewhere', start: 100, end: 200, dur: 100 },
    ],
  });
  const mirrored = traces.begin({
    interactionId: 'i-mirrored', sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: 900,
  });
  // A second, still-pending interaction this frame does NOT cover (its seq is beyond echoedThroughSeq).
  const beyond = traces.begin({
    interactionId: 'i-beyond', sessionId: 's1', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: 910,
  });
  // The worker had already posted the covering frame 40 ms before main touched it.
  traces.note({ interactionId: mirrored, stage: 'frame-posted', at: 900, offeredEchoSeq: 1 });

  const session = {
    _inputEchoPending: new Map([[1, 900]]),
    _typingInteractionByInputSeq: new Map([
      [1, { interactionId: 'i-mirrored', clientId: 'c1', socketGeneration: 1, mirrored: false }],
      [2, { interactionId: 'i-beyond', clientId: 'c1', socketGeneration: 1, mirrored: false }],
    ]),
  };
  assert.deepEqual(Array.from(record(session, 1, 1000, { frameArrivedAt: 940 })), ['i-mirrored']);

  const rows = traces.snapshot().interactions;
  const rowFor = (id) => rows.find((entry) => entry.interactionId === id);
  assert.equal(rowFor('i-mirrored').stages['frame-arrived'].at, 940,
    'frame-arrived is stamped at the arrival instant, not at the later mirror-revision instant');
  assert.equal(rowFor('i-mirrored').stages['mirror-revision'].at, 1000);
  assert.equal(rowFor('i-beyond').stages['frame-arrived'], undefined,
    'an interaction this frame does not cover gets no arrival stamp');
  assert.equal(rowFor('i-beyond').stages['mirror-revision'], undefined);
  assert.equal(notes.filter((event) => event.stage === 'frame-arrived').length, 1);

  // The 40 ms window is above the floor, so mainSpans is present, top-3, ranked desc.
  assert.deepEqual(rowFor('i-mirrored').stages['frame-arrived'].mainSpans, [
    { name: 'sync:db', overlapMs: 40 },
    { name: 'timer:flush', overlapMs: 20 },
    { name: 'paint', overlapMs: 5 },
  ]);
  assert.equal(spanQueries.length, 1, 'exactly one span-ring read for the one slow window');
  assert.ok(spanQueries[0].maxAgeMs >= 3000);
  assert.equal(spanQueries[0].limit, 24);

  // A later frame that finds the interaction ALREADY mirrored must not restamp the arrival (the
  // same `!record.mirrored` guard owns both stages), and must do no span work either.
  const repeatSession = {
    _inputEchoPending: new Map([[4, 1000]]),
    _typingInteractionByInputSeq: new Map([
      [4, { interactionId: 'i-mirrored', clientId: 'c1', socketGeneration: 1, mirrored: true }],
    ]),
  };
  record(repeatSession, 4, 1010, { frameArrivedAt: 990 });
  assert.equal(notes.filter((event) => event.stage === 'frame-arrived').length, 1,
    'frame-arrived is stamped exactly once per interaction');
  assert.equal(rowFor('i-mirrored').stages['frame-arrived'].at, 940);
  assert.equal(spanQueries.length, 1, 'a repeat frame does no span work either');

  // A sender that predates the stamp (no _mainArrivedAt -> 0) notes nothing at all: absence must
  // never read as a real arrival at epoch 0.
  traces.begin({
    interactionId: 'i-unstamped', sessionId: 's1', inputSeq: 3, clientId: 'c1', socketGeneration: 1, at: 1100,
  });
  const session2 = {
    _inputEchoPending: new Map([[3, 1100]]),
    _typingInteractionByInputSeq: new Map([
      [3, { interactionId: 'i-unstamped', clientId: 'c1', socketGeneration: 1, mirrored: false }],
    ]),
  };
  record(session2, 3, 1200, {});
  // Re-read the store: this row was begun after the earlier snapshot was taken.
  const unstampedRow = traces.snapshot().interactions.find((entry) => entry.interactionId === 'i-unstamped');
  assert.equal(unstampedRow.stages['frame-arrived'], undefined);
  assert.equal(unstampedRow.stages['mirror-revision'].at, 1200);
  assert.equal(spanQueries.length, 1, 'no arrival stamp means no span work');
});

test('mainSpans is skipped for a window under 15 ms and for rows with no frame-posted', () => {
  const { traces, spanQueries, record } = loadEchoRecorder({
    now: 2000, recentSpans: [{ name: 'sync:db', start: 2000, end: 2100, dur: 100 }],
  });
  const tight = traces.begin({
    interactionId: 'i-tight', sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: 2000,
  });
  const noPosted = traces.begin({
    interactionId: 'i-no-posted', sessionId: 's1', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: 2000,
  });
  traces.note({ interactionId: tight, stage: 'frame-posted', at: 2000, offeredEchoSeq: 1 });
  const session = {
    _inputEchoPending: new Map([[1, 2000]]),
    _typingInteractionByInputSeq: new Map([
      [1, { interactionId: 'i-tight', clientId: 'c1', socketGeneration: 1, mirrored: false }],
      [2, { interactionId: 'i-no-posted', clientId: 'c1', socketGeneration: 1, mirrored: false }],
    ]),
  };
  record(session, 2, 2015, { frameArrivedAt: 2014 });

  const rows = traces.snapshot().interactions;
  const tightRow = rows.find((entry) => entry.interactionId === 'i-tight');
  const postedRow = rows.find((entry) => entry.interactionId === 'i-no-posted');
  assert.equal(tightRow.stages['frame-arrived'].at, 2014, 'a 14 ms window still stamps the arrival');
  assert.equal('mainSpans' in tightRow.stages['frame-arrived'], false,
    'under the 15 ms floor the record is `{ at }` alone -- the fast path does no work');
  assert.equal(postedRow.stages['frame-arrived'].at, 2014);
  assert.equal('mainSpans' in postedRow.stages['frame-arrived'], false,
    'no frame-posted stamp means no window to price');
  assert.equal(spanQueries.length, 0, 'neither row reached perf-tracker');
});

// The observed order: the worker posts `frame-posted` as its own
// 'typing-stage' message AFTER the frame shipped, so main stamps `frame-arrived` FIRST. The spans
// must still attach when the late frame-posted lands -- once, and from the same window.
test('mainSpans attach when frame-posted reaches main after frame-arrived', () => {
  const { traces, spanQueries, record } = loadEchoRecorder({
    now: 3000, recentSpans: [{ name: 'sync:db', start: 3005, end: 3030, dur: 25 }],
  });
  const id = traces.begin({
    interactionId: 'i-late-posted', sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: 3000,
  });
  const session = {
    _inputEchoPending: new Map([[1, 3000]]),
    _typingInteractionByInputSeq: new Map([
      [1, { interactionId: id, clientId: 'c1', socketGeneration: 1, mirrored: false }],
    ]),
  };
  record(session, 1, 3031, { frameArrivedAt: 3030 });
  const rowFor = () => traces.snapshot().interactions.find((entry) => entry.interactionId === id);
  assert.equal('mainSpans' in rowFor().stages['frame-arrived'], false, 'no window yet: frame-posted unknown');
  assert.equal(spanQueries.length, 0);

  assert.equal(noteWorkerStageMessage(traces, {
    type: 'typing-stage', sessionId: 's1', stage: 'frame-posted', at: 3000, interactionIds: [id], offeredEchoSeq: 1,
  }), true);
  assert.deepEqual(rowFor().stages['frame-arrived'], { at: 3030, mainSpans: [{ name: 'sync:db', overlapMs: 25 }] });
  assert.equal(spanQueries.length, 1);

  // A repeat frame-posted note (later or equal) is first-wins and does no further span work.
  noteWorkerStageMessage(traces, {
    type: 'typing-stage', sessionId: 's1', stage: 'frame-posted', at: 3001, interactionIds: [id], offeredEchoSeq: 1,
  });
  assert.equal(spanQueries.length, 1, 'spans are computed once per row');
});

test('targeted frames retain an interaction until its originating client generation', () => {
  const echoBody = extractFunctionSource(server, '_recordInputEchoFromFrame', { kind: 'function' }).text;
  const notes = [];
  const context = {
    Map,
    _noteTypingInteraction: (event) => notes.push(event),
    recordSessionDiagnostic() {},
    telemetry: { track() {} },
    errorSink: { report() {} },
    broadcastToSession() {},
  };
  vm.runInNewContext(`${echoBody}\nthis.record = _recordInputEchoFromFrame;`, context);
  const session = {
    _inputEchoPending: new Map([[1, 100]]),
    _typingInteractionByInputSeq: new Map([[1, {
      interactionId: 'interaction-1', clientId: 'focused', socketGeneration: 7, mirrored: false,
    }]]),
  };

  assert.deepEqual(Array.from(context.record(session, 1, 200, {
    targetClientId: 'hidden', targetSocketGeneration: 2,
  })), []);
  assert.equal(session._typingInteractionByInputSeq.has(1), true);
  assert.deepEqual(Array.from(context.record(session, 1, 210, {
    targetClientId: 'focused', targetSocketGeneration: 7,
  })), ['interaction-1']);
  assert.equal(session._typingInteractionByInputSeq.has(1), false);
  assert.equal(notes.filter(event => event.stage === 'mirror-revision').length, 1);
});

test('server accepts received applied and painted stages without treating received as ACK', () => {
  const receiptStart = stateSync.indexOf('function handleFrameReceipt');
  const receiptEnd = stateSync.indexOf('function handleKeyframeReq', receiptStart);
  const body = stateSync.slice(receiptStart, receiptEnd);
  assert.match(body, /'received'/);
  assert.match(body, /noteReceived/);
  assert.match(body, /noteApplied/);
  assert.match(body, /notePainted/);
  assert.doesNotMatch(body, /disposition === 'received'[\s\S]{0,300}noteAckReceived/);
});

test('only terminal dispositions settle and stamp the apply-pipeline stall probe', () => {
  // The frame path no longer routes
  // through the QoS admission queue (supervisor.offer / _ctmQosAdmitted) -- the client applies every
  // frame directly, with no lane and no re-entrant admitted-frame replay. The supervisor's queue-
  // completion contract (completeQueue) is deleted with the rest of the frame-admission queue
  // -- settlement now just stamps the stall probe's
  // progress mark.
  const receiptStart = client.indexOf('function _sendStateSyncFrameReceipt');
  const receiptEnd = client.indexOf('\nfunction _terminalSeamDuplicateEvidence', receiptStart);
  const receiptBody = client.slice(receiptStart, receiptEnd);
  assert.match(receiptBody, /!\['received', 'apply-started', 'painted', 'apply-timeout'\]\.includes/);
  assert.match(receiptBody, /_settleStateSyncTerminalDisposition/);
  assert.match(receiptBody, /_stateSyncLastSettledSeq/);
});

test('browser frame receipts preserve client boundaries instead of restamping them on the server', () => {
  const receiptStart = client.indexOf('function _sendStateSyncFrameReceipt');
  const receiptEnd = client.indexOf('\nfunction _terminalSeamDuplicateEvidence', receiptStart);
  const receiptBody = client.slice(receiptStart, receiptEnd);
  assert.match(receiptBody, /clientAt:/);
  assert.match(receiptBody, /_ctmSocketReceivedAt/);

  const serverStart = stateSync.indexOf('function handleFrameReceipt');
  const serverEnd = stateSync.indexOf('function handleKeyframeReq', serverStart);
  const serverBody = stateSync.slice(serverStart, serverEnd);
  assert.match(serverBody, /reportedClientAt/);
  assert.match(serverBody, /serverReceivedAt/);
  assert.match(serverBody, /at:\s*clientAt/);
  assert.match(serverBody, /'apply-timeout'/);
});

test('Codex revision maintenance is keyed, supersedable, and forced across browser tasks', () => {
  const start = client.indexOf('function _scheduleCodexRevisionMaintenance');
  const end = client.indexOf('\nfunction onStateSyncFrame', start);
  const body = client.slice(start, end);
  assert.match(body, /codex-revision-repair:\$\{id\}/);
  assert.match(body, /yieldNow\(\)/);
  assert.match(body, /'background'/);
  assert.match(body, /s\._codexRevisionRepairJob = job/);

  const disposeStart = client.indexOf('function _disposeTerminalRenderer(s)');
  const disposeEnd = client.indexOf('\nfunction _terminalBufferLineText', disposeStart);
  const dispose = client.slice(disposeStart, disposeEnd);
  assert.match(dispose, /_codexRevisionRepairJob\?\.abort\?\.\(\)/);
  assert.match(dispose, /cancelAnimationFrame\(s\._stateSyncPaintReceiptAnimationFrame\)/);
  assert.match(dispose, /clearTimeout\(s\._stateSyncApplyRecoveryTimer\)/);
});

test('sampled paint receipts retain the rendered frame interaction ids', () => {
  const paintedStart = client.indexOf('function _notePaintedReceipt');
  const paintedEnd = client.indexOf('\nfunction _sendStateSyncFrameReceipt', paintedStart);
  const paintedBody = client.slice(paintedStart, paintedEnd);
  assert.match(paintedBody, /_stateSyncLastPaintReceiptFrame/);
  assert.match(paintedBody, /_stateSyncLastPaintReceiptFrame\s*=\s*null/);
  assert.match(paintedBody, /\.\.\.renderedFrame, \.\.\.receipt/);

  const frameStart = client.indexOf('function onStateSyncFrame');  const frameEnd = client.indexOf('window._ctmGetTerminalFrameState', frameStart);  const frameBody = client.slice(frameStart, frameEnd);  assert.match(frameBody, /TerminalPresentationIntegration[.]recordStateSyncPaintCandidate/);  assert.match(presentationIntegration, /_stateSyncLastPaintReceiptFrame = [{]/);  assert.match(presentationIntegration, /interactionIds: Array[.]isArray[(]msg[.]interactionIds[)]/);
});

test('paint receipts are bound to the frame observed before animation-frame deferral', () => {
  const scheduleStart = client.indexOf('function _schedulePaintedReceiptAfterAnimationFrame(s)');
  const noteStart = client.indexOf('function _notePaintedReceipt(', scheduleStart);
  const sendStart = client.indexOf('function _sendStateSyncFrameReceipt(', noteStart);
  const schedule = client.slice(scheduleStart, noteStart);
  const note = client.slice(noteStart, sendStart);
  assert.match(schedule, /queuePaintReceiptCandidate/);
  assert.ok((schedule.match(/requestAnimationFrame/g) || []).length >= 2,
    'paint receipts wait through a render opportunity rather than firing in the pre-paint rAF');
  assert.match(schedule, /const renderedFrames = Array\.isArray\(s\._stateSyncPaintReceiptCandidates\)/);
  assert.match(schedule, /const renderedAfterApplyStarted = renderSerial/);
  assert.match(schedule, /const sameGeneration =/);
  assert.match(schedule, /if \(sameGeneration && renderedAfterApplyStarted\)/);
  assert.match(schedule, /_notePaintedReceipt\(s, paintedAt, renderedFrame\)/);
  assert.match(note, /const renderedFrame = observedFrame \|\| \{\}/);
  assert.match(note, /seq: Number\(renderedFrame\.seq \|\| 0\)/);
});

test('interaction stage and paint receipts bypass background diagnostic coalescing', () => {
  const paintedStart = client.indexOf('function _notePaintedReceipt');
  const paintedEnd = client.indexOf('\nfunction _sendStateSyncFrameReceipt', paintedStart);
  const paintedBody = client.slice(paintedStart, paintedEnd);
  assert.match(paintedBody, /renderedFrame\.interactionIds/);
  assert.ok(
    paintedBody.indexOf('renderedFrame.interactionIds') < paintedBody.indexOf('_paintedReceiptCoalescer.note'),
    'input-correlated paint must bypass the 2 second coalescer',
  );

  const receiptStart = client.indexOf('function _sendStateSyncFrameReceipt');
  const receiptEnd = client.indexOf('\nfunction _terminalSeamDuplicateEvidence', receiptStart);
  const receiptBody = client.slice(receiptStart, receiptEnd);
  assert.match(receiptBody, /if \(receipt\.interactionIds\.length > 0\)/);
  assert.ok(
    receiptBody.indexOf('if (receipt.interactionIds.length > 0)') < receiptBody.indexOf('_stateSyncReceiptLimiter.offer'),
    'joined stage receipts must bypass the four-per-second limiter',
  );
});

test('client interaction timestamps are clamped to the server receive clock', () => {
  const inputStart = server.indexOf('function _writeInputWithEchoTracking');
  const inputEnd = server.indexOf('\nfunction _recordInputEchoFromFrame', inputStart);
  const body = server.slice(inputStart, inputEnd);
  assert.match(body, /requestedInteractionStartedAt >= serverReceivedAt - 60_000/);
  assert.match(body, /requestedInteractionStartedAt <= serverReceivedAt \+ 1000/);
});

test('trace clocks are stamped at browser onData and WebSocket receipt boundaries', () => {
  const onDataStart = client.indexOf('function _handleTerminalData(data)');
  const onDataEnd = client.indexOf('\n  // Keyboard shortcuts:', onDataStart);
  const onDataBody = client.slice(onDataStart, onDataEnd);
  const startStamp = onDataBody.indexOf('const interactionStartedAt = Date.now()');
  const admission = onDataBody.indexOf('_admitTerminalProviderInput(id, data)');
  assert.ok(startStamp >= 0 && startStamp < admission, 't0 must precede browser admission/composer work');
  assert.match(onDataBody, /_terminalForwardObservedInput\(id, data, inputTrace\)/);

  const wsStart = server.indexOf("const _wsMessageHandler = _perfTracker.wrap('ws:message'");
  const wsEnd = server.indexOf('\n  });', wsStart);
  const wsBody = server.slice(wsStart, wsEnd);
  const receiptStamp = wsBody.indexOf('const wsReceivedAt = Date.now()');
  const authorization = wsBody.indexOf('_authorizeWsMessage(ws, msg.type');
  assert.ok(receiptStamp >= 0 && receiptStamp < authorization, 't1 must precede authorization/admission');
  assert.match(wsBody, /msg\._typingWsReceivedAt = wsReceivedAt/);

  const preparedStart = server.indexOf('function _handleInputPrepared');
  const preparedEnd = server.indexOf('\nfunction ', preparedStart + 20);
  assert.match(server.slice(preparedStart, preparedEnd), /serverReceivedAt:\s*Number\(msg\._typingWsReceivedAt \|\| now\)/);
});

test('client pressure gauges accept zero instead of retaining stale nonzero samples', () => {
  assert.match(clientHealth, /Object\.hasOwn\(event, 'queuedBytes'\)/);
  assert.match(clientHealth, /Object\.hasOwn\(event, 'queueDepth'\)/);
  assert.match(clientHealth, /Object\.hasOwn\(event, 'activeLoafMs'\)/);
  assert.doesNotMatch(clientHealth, /event\.queuedBytes \|\| row\.queuedBytes/);
  assert.doesNotMatch(clientHealth, /event\.queueDepth \|\| row\.queueDepth/);
  assert.doesNotMatch(clientHealth, /event\.activeLoafMs \|\| row\.activeLoafMs/);
});

test('status QoS failures enter the bounded client error channel', () => {
  assert.match(streamView, /onError:\s*\(error, metadata\)\s*=>\s*_reportClientError\('stream-status-qos', error, metadata\)/);
});

// Ordering and badges read lastAgentOutputAt from the server row, so a stream event's
// lastActivity no longer overwrites meta.lastActivity nor forces an ordering reconcile; only a real
// status change enters the deferred reconciliation.
test('stream status application reconciles ordering only on a status change, never on lastActivity', () => {
  const start = streamView.indexOf('function applyStreamStatus');
  const end = streamView.indexOf('\nfunction _renderStreamStatusChrome', start);
  const body = streamView.slice(start, end);
  assert.doesNotMatch(body, /previousLastActivity|activityChanged/);
  assert.doesNotMatch(body, /meta\.lastActivity\s*=/);
  assert.match(body, /if \(statusChanged\) \{/);
  assert.match(body, /return statusChanged;/);
});

test('state-sync-only fresh output bypasses the retired raw classifier pipeline', () => {
  const persistAt = server.indexOf('runtime._scrollbackPendingChunks.push({ seq: runtime._scrollbackSeq++, data: batch })');
  const fastPathAt = server.indexOf('if (runtime.session._rawTerminalOutputEnabled !== true)', persistAt);
  const classifierAt = server.indexOf('const classifierControl = runtime.CTM_CLASSIFY_TAIL_BOUND', persistAt);
  assert.ok(persistAt >= 0, 'fresh output persists the batch');
  assert.ok(fastPathAt > persistAt, 'state-sync-only fast path follows persistence');
  assert.ok(classifierAt > fastPathAt, 'raw classifier remains behind the explicit compatibility gate');
  const fastPath = server.slice(fastPathAt, classifierAt);
  assert.match(fastPath, /_scheduleSecondaryPush\(runtime\.session, runtime\.id, 'output'\)/);
  assert.match(fastPath, /return;/);
});

// A scroll repaint is not work. _forwardTerminalInput has dozens of closed-over dependencies (see the
// note atop tests/terminal-attachment-hold-control-bytes.test.js) so it is shape-tested here,
// like every other wiring assertion in this file, rather than executed in a vm sandbox.
test('_forwardTerminalInput stamps mouse/non-mouse recency only on a successfully-sent input', () => {
  const forwardStart = client.indexOf('function _forwardTerminalInput');
  const forwardEnd = client.indexOf('\nfunction _terminalObserveForwardedInput', forwardStart);
  const forward = client.slice(forwardStart, forwardEnd);
  const transportAt = forward.indexOf('const transportAccepted = _sendTerminalInputThroughResumeGate(');
  // The stamp itself is _noteClientInputRecency (runtime-07.js, behavior-tested in
  // tests/terminal-wheel.test.js); here we pin that the forward path calls it with the ACTUAL
  // transport result, after the send.
  const stampAt = forward.indexOf('_noteClientInputRecency(s, opts.kind, transportAccepted !== false, Date.now());', transportAt);
  assert.ok(transportAt >= 0 && stampAt > transportAt,
    'the stamp must read the actual transport result, not fire unconditionally');
});
