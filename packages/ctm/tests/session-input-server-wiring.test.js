'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  scanRuntimeInputOutcomeCalls,
  mulberry32,
} = require('./helpers/session-input-server-wiring-fixtures');
// The export renames this checkout's `packages/shared/` to `packages/shared/` and rewrites a real
// require() of it to the `@memda/shared` workspace package name (the export's cross-package-require
// codemod) -- so the token-paste flavor test below resolves the shared directory and the require spelling through
// these (lib-repo-layout.js's own projectDirs(), and resolveSeamSpecifier's own hand-rolled module
// resolution), never a hardcoded spelling of either.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

const root = path.join(__dirname, '..');
const REPO_ROOT = path.resolve(root, '../..');

// Resolves a require() specifier found in product source text to the real file it targets, without
// ever calling require()/require.resolve() on a computed argument (a dynamic-require-lint site) --
// the specifier is resolved by hand against the filesystem instead. A relative specifier resolves
// against the file that contains it; a workspace specifier (`<name>/...`) resolves against the
// shared project's own directory, with `<name>` read from its package.json (never spelled 'shared'
// or '@memda/shared' here) so this matches the OSS export's cross-package-require rewrite
// (packages/shared/ -> @<scope>/shared) and the tools tree (no scope) identically. Returns null, never a
// guess, for anything else -- an unresolved specifier always fails the caller's equality check
// against the seam's own realpath.
function resolveSeamSpecifier(fromFile, spec, repoRoot, sharedDir) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const sharedPkgName = JSON.parse(fs.readFileSync(path.join(repoRoot, sharedDir, 'package.json'), 'utf8')).name;
    if (spec === sharedPkgName) base = path.join(repoRoot, sharedDir);
    else if (spec.startsWith(`${sharedPkgName}/`)) base = path.join(repoRoot, sharedDir, spec.slice(sharedPkgName.length + 1));
    else return null;
  }
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    try { return fs.realpathSync(candidate); } catch { /* try the next suffix */ }
  }
  return null;
}
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */
  // The terminal-input-prepared cluster moved VERBATIM out of server.js into
  // lib/terminal-input-prepared.js, so its bodies read server.js bindings as `_deps.<name>`.
  // `_handleInputPrepared` is the LAST declaration in that module, so the handler slices below end
  // at the module's own `module.exports = {` line instead of the next server.js declaration.
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8').replace(/\b_deps\./g, '') /* moved terminal-input-prepared cluster */
  // parkSession + its five private helpers moved VERBATIM out of server.js into
  // lib/session-park.js, so their bodies read server.js bindings as `_deps.<name>`; append the
  // module with that seam prefix stripped. Every assertion below is unchanged.
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* moved parkSession cluster */;
// The sender body lives behind a server wrapper; retain the real producer as the assertion owner.
const imageAttemptSource = fs.readFileSync(path.join(root, 'lib', 'image-draft-attempt-delivery.js'), 'utf8')
  .replace(/\b_deps\./g, '');
const composition = fs.readFileSync(
  path.join(root, 'lib', 'session-runtime', 'composition.js'), 'utf8',
);
const providerProcess = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'session-create', 'provider-process.js')));
// Hand-split: the provider session finalizer (which builds the `created` frame) and the exit
// snapshots moved verbatim out of response.js into two siblings it requires back, so the pins read
// the three files as one text, response.js first.
const providerResponse = fs.readFileSync(
  path.join(root, 'lib', 'session-create', 'response.js'), 'utf8',
) + '\n' + fs.readFileSync(
  path.join(root, 'lib', 'session-create', 'response-finalize.js'), 'utf8',
) + '\n' + fs.readFileSync(
  path.join(root, 'lib', 'session-create', 'response-exit-snapshots.js'), 'utf8',
);
const terminalInputAdmission = fs.readFileSync(
  path.join(root, 'lib', 'terminal-input-admission.js'), 'utf8',
);
const { decideRawTerminalInput } = require('../lib/terminal-input-admission');
const { extractFunctionSource } = require('./helpers/source-slice');
const { isPureMouseReportInput, outputIsMouseProvoked } = require('../public/js/mouse-input-class');
const remoteTerminalTarget = require('../lib/remote-terminal-target');
const { createRootTerminalInputGateway } = require('../lib/root-terminal-input-gateway');
// The genuine bounded `created`-frame transport leaf response.js delegates to, plus the real
// agent-capability resolver that leaf lazily falls back through.
const { buildCreatedSessionPayload } = require('../lib/coding-session-model-public');
const { getAgentCapabilities } = require('../lib/agent-capabilities');

test('actual prepared input and restore suppression stop when attempt ownership changes during release', async () => {
  const preparedSource = extractFunctionSource(server, '_handleInputPrepared', { kind: 'function' }).text;
  const suppressionSource = extractFunctionSource(server, '_prepareRestoreReplaySuppressionForInput', { kind: 'function' }).text;
  const sessionId = 'same-sid-raw-target';
  const sessionA = {
    id: sessionId, ptyProcess: { name: 'A' }, _launchPlanGeneration: 8,
    _restoreReplayHeadlessSuppressed: true,
    _restoreSuppressionPendingInputs: [{ data: 'queued-A' }],
  };
  const sessions = new Map([[sessionId, sessionA]]);
  let beginRelease;
  let releaseSuppression;
  const releaseStarted = new Promise(resolve => { beginRelease = resolve; });
  const releaseHeld = new Promise(resolve => { releaseSuppression = resolve; });
  const writes = [];
  const queued = [];
  const backstops = [];
  const target = () => sessions.get(sessionId) === sessionA
    && sessionA.ptyProcess.name === 'A' && sessionA._launchPlanGeneration === 8;
  let attemptCurrent = true;
  const context = {
    console, Date, String, Promise, Map, setImmediate, remoteTerminalTarget,
    sessions,
    _ownerRecovery: { rejectRequest: () => null },
    _terminalProcessGeneration: session => Number(session?._launchPlanGeneration || 0),
    _staticInputLaneResult: allowed => allowed,
    _releaseRestoreReplayHeadlessSuppressionWithRetry: async () => { beginRelease(); return releaseHeld; },
    _queueRestoreReplaySuppressedInput: (...args) => queued.push(args),
    _armRestoreSuppressionInputBackstop: (...args) => backstops.push(args),
    _clearRestoreSuppressionInputBackstop() {},
    _writeLifecyclePty: (session, data) => { writes.push({ target: session.ptyProcess.name, data }); return { posted: true }; },
    _prepareRestoreReplaySuppressionForInput: null,
    _sessionOwnerDecision: () => ({ ok: true }),
    _ownerDecisionInvalidRequest: () => false,
    _emitOwnerMismatchDiagnostic() {},
    approvalAgent: { markUserActive() {}, clearSessionDedup() {} },
    terminalInputAdmissionFacts: () => ({}),
    sessionInputAuthority: { admit: () => ({ outcome: 'allowed', allowed: true, complete: true }) },
    INPUT_READY_GATE_ENABLED: false,
    resumePolicyForAttempt: () => ({ inputChannel: 'open' }),
    _isLiveTerminalSession: () => true,
    _maybeHandoffPrimaryOnInteract() {},
    _markMeaningfulActivity() {},
    agentSessionKernel: { normalizeClientMessageId: () => '' },
    isPureMouseReportInput: () => false,
    _recordAcceptedInteractiveInputForAnalysis() {},
    restoreRuntime: { markUserInput() {} },
    detectAgentType: () => 'unknown',
    _codexComposerBulkInputData: () => false,
    _updateCodexComposerInputState() {},
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => '',
    _standupIsBlockingWaitingReason: () => false,
    _terminalInputEchoTextFromInput: value => value,
    _clearRestoreInterruption() {}, _markServerSessionTurnOpen() {},
    _runtimeInputMetadataForDeferredMessage: () => ({}),
    _recordStatusEvidence() {},
    _inputMayResolveWaiting: () => false,
    _markTerminalNonResolvingInputEcho() {},
    _clearTerminalInputEchoSuppression() {},
    _recordRuntimeInputOutcome: () => ({ durableInputPhase: 'refused' }),
    _clearManualApprovalReview() {},
    _recordInputAbortKeyDiagnostic() {},
    _writeInputWithEchoTracking: (session, data) => { writes.push({ target: session.ptyProcess.name, data }); },
    recordSessionDiagnostic() {},
    options: undefined,
  };
  vm.createContext(context);
  vm.runInContext(`${suppressionSource}\n${preparedSource}\nthis.run = _handleInputPrepared;`, context);
  const originalPromise = context.run(null, { id: sessionId, data: 'current-input' }, null, {
    trustedInternal: true,
    isTerminalTargetCurrent: () => target(),
    isTerminalAttemptCurrent: () => attemptCurrent,
  });
  await releaseStarted;
  attemptCurrent = false;
  releaseSuppression(false);
  const result = await originalPromise;

  assert.equal(result.reason, 'terminal_attempt_replaced');
  assert.deepEqual(writes, [], 'no input is written after the outer attempt loses ownership');
  assert.deepEqual(sessionA._restoreSuppressionPendingInputs, [{ data: 'queued-A' }], 'pending entries are not spliced');
  assert.equal(queued.length, 0, 'lost attempt does not enqueue a late raw input');
  assert.equal(backstops.length, 0, 'lost attempt does not arm a late backstop');
});

test('restore suppression keeps its refusal queue and guarded backstop write when the target remains current', async () => {
  const suppressionSource = extractFunctionSource(server, '_prepareRestoreReplaySuppressionForInput', { kind: 'function' }).text;
  const sessionId = 'same-sid-raw-target-stable';
  const session = { id: sessionId, ptyProcess: { name: 'A' }, _restoreReplayHeadlessSuppressed: true };
  const sessions = new Map([[sessionId, session]]);
  const queued = [];
  const writes = [];
  let backstopWrite;
  let current = true;
  const context = {
    Promise, String, sessions, remoteTerminalTarget,
    _staticInputLaneResult: allowed => allowed,
    _releaseRestoreReplayHeadlessSuppressionWithRetry: async () => false,
    _queueRestoreReplaySuppressedInput: (...args) => queued.push(args),
    _armRestoreSuppressionInputBackstop: (_session, _sid, options) => { backstopWrite = options.write; },
    _clearRestoreSuppressionInputBackstop() {},
    _writeLifecyclePty: (target, data) => { writes.push({ target: target.ptyProcess.name, data }); return { posted: true }; },
  };
  vm.createContext(context);
  vm.runInContext(`${suppressionSource}\nthis.run = _prepareRestoreReplaySuppressionForInput;`, context);
  const result = await context.run(session, sessionId, 'input-that-remains-queued', {
    isTerminalTargetCurrent: () => current && sessions.get(sessionId) === session,
  });

  assert.equal(result, false, 'the original release-failure refusal remains intact');
  assert.equal(queued.length, 1, 'the held input remains queued and refusal does not imply no effect');
  assert.equal(typeof backstopWrite, 'function');
  backstopWrite('later-on-original-A');
  assert.deepEqual(writes, [{ target: 'A', data: 'later-on-original-A' }], 'a guarded later write can target its unchanged original');
  sessions.set(sessionId, { id: sessionId, ptyProcess: { name: 'B' } });
  backstopWrite('must-not-reach-B');
  assert.deepEqual(writes, [{ target: 'A', data: 'later-on-original-A' }], 'the same closure refuses after target replacement');
});

test('actual suppression release does not splice or write queued bytes after attempt ownership is lost', async () => {
  const suppressionSource = extractFunctionSource(server, '_prepareRestoreReplaySuppressionForInput', { kind: 'function' }).text;
  const sessionId = 'same-sid-attempt-overlap';
  const session = {
    id: sessionId, ptyProcess: { name: 'A' }, _restoreReplayHeadlessSuppressed: true,
    _restoreSuppressionPendingInputs: [{ data: 'queued-A' }],
  };
  let beginRelease;
  let completeRelease;
  const releaseStarted = new Promise(resolve => { beginRelease = resolve; });
  const releaseHeld = new Promise(resolve => { completeRelease = resolve; });
  let attemptCurrent = true;
  const writes = [];
  const queued = [];
  const backstops = [];
  const context = {
    Promise, String, remoteTerminalTarget,
    _staticInputLaneResult: allowed => allowed,
    _releaseRestoreReplayHeadlessSuppressionWithRetry: async () => { beginRelease(); return releaseHeld; },
    _queueRestoreReplaySuppressedInput: (...args) => queued.push(args),
    _armRestoreSuppressionInputBackstop: (...args) => backstops.push(args),
    _clearRestoreSuppressionInputBackstop() {},
    _writeLifecyclePty: (_target, data) => { writes.push(data); return { posted: true }; },
  };
  vm.createContext(context);
  vm.runInContext(`${suppressionSource}\nthis.run = _prepareRestoreReplaySuppressionForInput;`, context);
  const originalPromise = context.run(session, sessionId, 'current-input', {
    isTerminalTargetCurrent: () => true,
    isTerminalAttemptCurrent: () => attemptCurrent,
  });
  await releaseStarted;
  attemptCurrent = false;
  completeRelease(true);
  const result = await originalPromise;

  assert.equal(result, false);
  assert.deepEqual(session._restoreSuppressionPendingInputs, [{ data: 'queued-A' }]);
  assert.deepEqual(writes, []);
  assert.deepEqual(queued, []);
  assert.deepEqual(backstops, []);
});

function bodyBetween(startNeedle, endNeedle) {
  const start = server.indexOf(startNeedle);
  assert.notEqual(start, -1, `${startNeedle} not found`);
  const end = server.indexOf(endNeedle, start + startNeedle.length);
  assert.notEqual(end, -1, `${endNeedle} not found after ${startNeedle}`);
  return server.slice(start, end);
}

// Every _recordRuntimeInputOutcome( call's outcome argument is a
// string literal in {'written','refused','dedup'}; every refused reason is either a
// REFUSAL_REASONS literal (parsed out of the real const, not duplicated here), a
// `terminal_input_${...}` template, or one of a SMALL, explicitly enumerated set of named
// variables whose own possible values are pinned against their real assignment source below
// (channel, the resume-gate reason). _dropDeferredRuntimeInputs( calls are scanned too -- their
// reason argument becomes a refusal reason once it reaches the internal
// _recordRuntimeInputOutcome(session, entry, 'refused', reason) call inside that helper.
test('every _recordRuntimeInputOutcome/_dropDeferredRuntimeInputs outcome+reason is in the closed vocabulary; no held literal remains', () => {
  const reasonsMatch = server.match(/const REFUSAL_REASONS = \[([\s\S]*?)\];/);
  assert.ok(reasonsMatch, 'REFUSAL_REASONS const must exist in server.js');
  const REFUSAL_REASONS = [...reasonsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(REFUSAL_REASONS.length > 5, 'REFUSAL_REASONS must be a real, non-trivial list');

  // Named variables allowed as a bare reason argument, and the ONLY assignment each may have --
  // pinned against the real source so this enumeration cannot silently go stale.
  const NAMED_REASON_VARS = {
    reason: ['resume_mouse_report', 'resume_control_sequence'],
    channel: ['prompt-navigation', 'readiness'],
  };
  assert.match(server, /const reason = gate\.droppedMouse > 0 \? 'resume_mouse_report' : 'resume_control_sequence';/,
    "the 'reason' variable's only assignment must still be this literal ternary");
  assert.match(server, /const channel = resumePolicy\.inputChannel === 'prompt-navigation' \? 'prompt-navigation' : 'readiness';/,
    "the 'channel' variable's only assignment must still be this literal ternary");
  for (const values of Object.values(NAMED_REASON_VARS)) {
    for (const v of values) assert.ok(REFUSAL_REASONS.includes(v), `${v} must itself be a REFUSAL_REASONS member`);
  }

  // The internal _recordRuntimeInputOutcome(session, entry, 'refused', reason) call inside
  // _dropDeferredRuntimeInputs's OWN definition forwards that function's `reason` PARAMETER --
  // a different binding than the resume-gate-drop `reason` local above, and validated instead by
  // scanning _dropDeferredRuntimeInputs' own call sites (below). Exclude its body from the
  // _recordRuntimeInputOutcome scan so the two `reason` bindings are never conflated.
  const dropFnStart = server.indexOf('function _dropDeferredRuntimeInputs(session, entries, reason) {');
  assert.notEqual(dropFnStart, -1, '_dropDeferredRuntimeInputs must exist');
  const dropFnBraceOpen = server.indexOf('{', dropFnStart);
  let depth = 0;
  let dropFnEnd = -1;
  for (let i = dropFnBraceOpen; i < server.length; i += 1) {
    if (server[i] === '{') depth += 1;
    else if (server[i] === '}') { depth -= 1; if (depth === 0) { dropFnEnd = i + 1; break; } }
  }
  assert.ok(dropFnEnd > 0, 'unterminated _dropDeferredRuntimeInputs');

  const violations = scanRuntimeInputOutcomeCalls(server, {
    refusalReasons: REFUSAL_REASONS,
    namedReasonVars: NAMED_REASON_VARS,
    skipRanges: [[dropFnStart, dropFnEnd]],
  });
  assert.deepEqual(violations, [], `unexpected _recordRuntimeInputOutcome/_dropDeferredRuntimeInputs violations:\n${violations.join('\n')}`);

  // Belt-and-suspenders direct literal checks: 'held' must never appear as an outcome
  // argument, nor in the function's own return shape.
  assert.doesNotMatch(server, /_recordRuntimeInputOutcome\([^)]*'held'/, "no 'held' outcome literal may be passed to _recordRuntimeInputOutcome");
  assert.doesNotMatch(server, /durableInputPhase:\s*'held'/, "_recordRuntimeInputOutcome must never produce durableInputPhase: 'held'");

  // Red self-check: the scanner must actually catch a resurrected 'held' outcome literal.
  const dirty = "return _recordRuntimeInputOutcome(session, msg, 'held', 'x');\n";
  const dirtyViolations = scanRuntimeInputOutcomeCalls(dirty, {
    refusalReasons: REFUSAL_REASONS,
    namedReasonVars: NAMED_REASON_VARS,
    skipRanges: [],
  });
  assert.equal(dirtyViolations.length, 1, 'the scanner must catch a resurrected held outcome literal');
  assert.match(dirtyViolations[0], /outcome argument ''held''/);

  // Red self-check: an unrecognized refused reason must also be caught.
  const dirtyReason = "return _recordRuntimeInputOutcome(session, msg, 'refused', 'made_up_reason');\n";
  const dirtyReasonViolations = scanRuntimeInputOutcomeCalls(dirtyReason, {
    refusalReasons: REFUSAL_REASONS,
    namedReasonVars: NAMED_REASON_VARS,
    skipRanges: [],
  });
  assert.equal(dirtyReasonViolations.length, 1, 'the scanner must catch an unrecognized refused reason');
});

test('composition owns the aggregate input authority and the duplicate legacy decision is absent', () => {
  assert.match(composition, /createSessionInputAuthority/);
  assert.doesNotMatch(server, /decideTerminalInputAdmission/);
  assert.match(server, /terminalInputAdmissionFacts/);
});

test('all provider lifecycle observations use authority-private generations', () => {
  const lifecycleSource = [server, providerProcess, providerResponse].join('\n');
  const calls = lifecycleSource.match(/sessionInputAuthority\.observeProvider\(\{[^;]*\}\)/gs) || [];
  assert.ok(calls.length >= 8, `expected at least 8 provider observations, found ${calls.length}`);
  for (const call of calls) {
    assert.match(call, /sessionId:/);
    assert.match(call, /status:\s*'(ready|exited)'/);
    assert.doesNotMatch(call, /processGeneration|_terminalProcessGeneration|\bsession,/);
  }
});

test('the actual input write boundary is decided by the aggregate authority', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  const admission = handler.indexOf('sessionInputAuthority.admit(');
  const parking = handler.indexOf('if (session._parking)');
  const restoring = handler.indexOf('if (session._restoreDeferred)');
  const write = handler.indexOf('_writeInputWithEchoTracking');
  assert.ok(admission >= 0 && parking > admission && restoring > parking && write > restoring);
  assert.match(handler, /terminal-input-authority-incomplete/);
  assert.doesNotMatch(handler, /_holdInputUntilReady|_inputReadyHoldQueue|outcome === 'held'/);
});

// The rejected-admission branch used to RETURN terminal_input_pty_unavailable before the deferred-wake
// block ever ran, so a raw keystroke on a session whose process died under an open tab never
// revived it. The wake decision must now be that branch's FIRST statement, and the wake itself
// must exist exactly once (_wakeDeferredOnInput), shared with the non-raw wake site below.
test('a rejected raw admission wakes a deferred session first and the wake block exists exactly once', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  const branchStart = handler.indexOf("if (terminalAdmission.outcome === 'rejected') {");
  assert.ok(branchStart >= 0, 'the rejected-admission branch must still exist');
  const braceOpen = handler.indexOf('{', branchStart);
  let depth = 0;
  let branchEnd = -1;
  for (let i = braceOpen; i < handler.length; i += 1) {
    if (handler[i] === '{') depth += 1;
    else if (handler[i] === '}') { depth -= 1; if (depth === 0) { branchEnd = i + 1; break; } }
  }
  assert.ok(branchEnd > 0, 'unterminated rejected-admission branch');
  const branch = handler.slice(branchStart, branchEnd);

  // The wake check is the branch's FIRST statement: nothing but comments may precede it.
  const wakeCheckAt = branch.indexOf('if (shouldWakeDeferredOnRawInput({');
  assert.ok(wakeCheckAt >= 0, 'the rejected-admission branch must consult shouldWakeDeferredOnRawInput');
  assert.equal(branch.slice(branch.indexOf('{') + 1, wakeCheckAt).replace(/\/\/[^\n]*/g, '').trim(), '',
    'the wake check must be the rejected-admission branch\'s first statement, ahead of every refusal');
  assert.match(branch,
    /if \(shouldWakeDeferredOnRawInput\(\{[\s\S]*?\}\)\) return _wakeDeferredOnInput\(session, ws, msg\);/,
    'the wake check must hand the raw keystroke to the one shared wake helper');
  // A read-only viewer must never wake a session. decideRawTerminalInput reports
  // pty-unavailable AHEAD of read-only, so the rejection reason alone cannot tell a dead-PTY owner
  // from a dead-PTY secondary viewer -- the gate must also consume the raw ladder's read-only fact.
  assert.match(branch, /rejectionReason: terminalAdmission\.reason/,
    'the wake gate must key off the actual rejection reason (pty_unavailable only)');
  assert.match(branch, /readOnly: rawDecision\?\.readOnly === true/,
    "the wake gate must consume the raw ladder's own read-only fact");
  // ...and the pre-existing raw refusal really is downstream of it.
  assert.ok(branch.indexOf('if (terminalAdmission.complete !== true) {') > wakeCheckAt);
  assert.ok(branch.indexOf('`terminal_input_${terminalAdmission.reason}`') > wakeCheckAt);

  // The wake QUEUES the typed bytes -- the one
  // wake is unchanged; the refusal + relayInput echo now happen at the restore's failure point, not here.
  const wake = extractFunctionSource(server, '_wakeDeferredOnInput', { kind: 'function' }).text;
  assert.match(wake, /_scheduleDeferredRestoreStart\(session, \{ source: 'input',/,
    "_wakeDeferredOnInput must schedule the restore with source: 'input'");
  assert.match(wake, /cols: msg\.cols \|\| session\._ptyCols \|\| 120/);
  assert.match(wake, /rows: msg\.rows \|\| session\._ptyRows \|\| 30/);
  assert.match(wake, /terminalDimsMeasured: msg\.terminalDimsMeasured === true/);
  assert.match(wake, /session\._deferredRestoreInputQueue = enqueueDeferredInput\(/);
  assert.match(wake, /return \{ durableInputPhase: 'queued', reason: 'deferred_restore_queued' \};/);
  assert.doesNotMatch(wake, /buildInputDroppedPayload|_recordRuntimeInputOutcome|_sendWsJsonBounded/);
  // The wake block exists exactly once in server.js...
  assert.equal((server.match(/_scheduleDeferredRestoreStart\(session, \{ source: 'input'/g) || []).length, 1,
    'the deferred-wake schedule call must exist exactly once in server.js');
  // ...the input handler inlines no schedule call of its own...
  assert.doesNotMatch(handler, /_scheduleDeferredRestoreStart\(/);
  // ...and the old non-raw wake site is now just a delegation to the one helper.
  assert.match(handler,
    /if \(session\._restoreDeferred\) \{\n\s*return _wakeDeferredOnInput\(session, ws, msg\);\n\s*\}/,
    'the existing _restoreDeferred wake site must delegate to _wakeDeferredOnInput');

  // The _parking raw-input refusal is unchanged.
  const parkingBranch = handler.slice(
    handler.indexOf('if (session._parking) {'),
    handler.indexOf('if (session._restoreDeferred) {'),
  );
  assert.match(parkingBranch,
    /if \(rawTerminalInput\) \{[\s\S]*?buildInputDroppedPayload\(msg, 'terminal_input_pty_unavailable'\)[\s\S]*?return _recordRuntimeInputOutcome\(session, msg, 'refused', 'terminal_input_pty_unavailable'\);/,
    'a parking session still refuses raw input with terminal_input_pty_unavailable');
});

// The raw ladder must expose the read-only fact it ALREADY computed, because
// decideRawTerminalInput reports pty-unavailable before read-only -- on a deferred (dead-PTY)
// session a read-only viewer's keystroke carries the same reason as the owner's. Drives the REAL
// wrapper and the REAL _isSecondaryViewer predicate; the decision shape for a non-read-only
// socket is unchanged (the transport-only contract the other callers assert).
test('_serverRawTerminalInputDecision reports the read-only fact it computed, without changing the decision shape', () => {
  const wrapper = extractFunctionSource(server, '_serverRawTerminalInputDecision', { kind: 'function' }).text;
  const isSecondaryViewerSrc = extractFunctionSource(server, '_isSecondaryViewer', { kind: 'function' }).text;
  const _isSecondaryViewer = new Function(`${isSecondaryViewerSrc}\nreturn _isSecondaryViewer;`)();
  const gateway = createRootTerminalInputGateway({
    decideRawTerminalInput,
    isSecondaryViewer: _isSecondaryViewer,
    sessionOwnerDecision: () => ({ ok: true }),
    emitOwnerMismatchDiagnostic() {},
    isLiveTerminalSession: session => session?.ptyProcess === true,
    isSubscribed: (ws, sessionId) => ws._subscribed === sessionId,
  });
  const actualWrapper = new Function('decideRawTerminalInput', 'rootTerminalInputGateway',
    `${wrapper}\nreturn _serverRawTerminalInputDecision;`)(decideRawTerminalInput, gateway);

  const primary = { readyState: 1, terminalProtocolCompatible: true, _subscribed: 's1' };
  const secondary = { readyState: 1, terminalProtocolCompatible: true, _subscribed: 's1' };
  // The deferred-session shape: ptyProcess null, so BOTH sockets are rejected pty-unavailable.
  const deadSession = { id: 's1', ptyProcess: null, clients: [primary, secondary], _primaryWs: primary };
  assert.deepEqual(actualWrapper(deadSession, primary), { allowed: false, reason: 'pty-unavailable' },
    'the live primary viewer is not read-only: the decision shape stays exactly { allowed, reason }');
  assert.deepEqual(actualWrapper(deadSession, secondary),
    { allowed: false, reason: 'pty-unavailable', readOnly: true },
    'a secondary viewer reports its read-only fact alongside the identical pty-unavailable reason');

  // The read-only viewer is refused read-only (not pty-unavailable) once its PTY is alive again:
  // the fact is additive, never a change to the transport verdict.
  const liveSession = { id: 's1', ptyProcess: true, clients: [primary, secondary], _primaryWs: primary };
  assert.deepEqual(actualWrapper(liveSession, secondary), { allowed: false, reason: 'read-only', readOnly: true });
  assert.deepEqual(actualWrapper(liveSession, primary), { allowed: true, reason: null });
});

test('server raw admission uses protocol handshake, attached route, live PTY, and the server primary-viewer role', () => {
  const wrapper = extractFunctionSource(server, '_serverRawTerminalInputDecision', { kind: 'function' }).text;
  assert.match(wrapper, /rootTerminalInputGateway\.serverRawTerminalInputFacts\(session, ws, options, message\)/);
  assert.match(wrapper, /decideRawTerminalInput\(\{[\s\S]*?socketOpen: facts\.socketOpen[\s\S]*?readOnly: facts\.readOnly/);
  // The sliced body now calls the real
  // _isSecondaryViewer predicate. Sliced out of server.js too (not re-implemented here) so
  // this test keeps pinning the real predicate, the same way loadWriteInputWithEchoTracking
  // injects the real isPureMouseReportInput below.
  const isSecondaryViewerSrc = extractFunctionSource(server, '_isSecondaryViewer', { kind: 'function' }).text;
  const _isSecondaryViewer = new Function(`${isSecondaryViewerSrc}\nreturn _isSecondaryViewer;`)();
  function build(sessionOwnerDecision, emitOwnerMismatchDiagnostic) {
    return createRootTerminalInputGateway({
      decideRawTerminalInput,
      isSubscribed: (ws, sessionId) => ws._subscribed === sessionId,
      isLiveTerminalSession: session => session?.ptyProcess === true,
      sessionOwnerDecision,
      emitOwnerMismatchDiagnostic: emitOwnerMismatchDiagnostic || (() => {}),
      isSecondaryViewer: _isSecondaryViewer,
    }).serverRawTerminalInputDecision;
  }
  const decide = build(() => ({ ok: true }));
  const primary = { readyState: 1, terminalProtocolCompatible: true, _subscribed: 's1' };
  const secondary = { readyState: 1, terminalProtocolCompatible: true, _subscribed: 's1' };
  const session = { id: 's1', ptyProcess: true, clients: [primary, secondary], _primaryWs: primary };
  assert.deepEqual(decide(session, primary), { allowed: true, reason: null });
  assert.deepEqual(decide(session, secondary), { allowed: false, reason: 'read-only' },
    'a server-assigned secondary role is read-only even with an attached matching route');
  assert.deepEqual(decide(session, { ...primary, terminalProtocolCompatible: false }),
    { allowed: false, reason: 'transport-unavailable' }, 'pre-hello/client-info socket is refused');
  assert.deepEqual(decide(session, { auth: {} }, { authenticatedRemote: true }), { allowed: true, reason: null });
  assert.deepEqual(decide(session, { ctmAuth: {} }, { authenticatedRemote: true }), { allowed: true, reason: null });

  // _sessionOwnerDecision
  // survives as REPORTING ONLY for the authenticatedRemote branch. An
  // OWNER_MISMATCH must not refuse the write as pty-unavailable -- it must
  // still be allowed, with the mismatch only emitted as a diagnostic.
  const mismatchDecision = { ok: false, status: 409, error: 'OWNER_MISMATCH', sessionId: 's1' };
  const diagnostics = [];
  const decideWithMismatch = build(() => mismatchDecision, (decision) => diagnostics.push(decision));
  assert.deepEqual(
    decideWithMismatch(session, { ctmAuth: {} }, { authenticatedRemote: true }),
    { allowed: true, reason: null },
    'authenticatedRemote + OWNER_MISMATCH must be allowed -- ownership is reporting-only, not a route gate',
  );
  assert.deepEqual(diagnostics, [mismatchDecision],
    'the mismatch must still be emitted as a diagnostic (reporting-only, not silent)');
  assert.deepEqual(decideWithMismatch(session, { ctmAuth: {} }, {
    authenticatedRemote: true, rootWritePermit: undefined,
  }, { id: 's1', data: 'bytes' }), { allowed: false, reason: 'transport-unavailable' },
  'an explicit invalid Root permit cannot fall back to legacy remote authentication');

  // The non-remote (browser ws) branch must be unchanged: it never calls
  // _sessionOwnerDecision at all, so an ownership stub throwing proves this.
  const decideNonRemoteUnchanged = build(() => { throw new Error('must not be called for non-remote'); });
  assert.deepEqual(decideNonRemoteUnchanged(session, primary), { allowed: true, reason: null });

  // With session._primaryWs pointed at another live socket, that OTHER socket is a
  // read-only secondary while the primary itself is not -- the exact predicate the geometry
  // handler now shares (deps.isSecondaryViewer) to avoid an input/geometry divergence.
  assert.equal(_isSecondaryViewer(session, secondary), true, 'a viewer that is not the live primary is a secondary');
  assert.equal(_isSecondaryViewer(session, primary), false, 'the live primary itself is never a secondary');
});

test('server raw admission delegates to the gateway and an explicit invalid Root permit cannot use legacy auth', () => {
  const wrapper = extractFunctionSource(server, '_serverRawTerminalInputDecision', { kind: 'function' }).text;
  const gateway = createRootTerminalInputGateway({
    decideRawTerminalInput,
    isSecondaryViewer: () => false,
    sessionOwnerDecision: () => ({ ok: true }),
    emitOwnerMismatchDiagnostic() {},
    isLiveTerminalSession: session => session?.ptyProcess === true,
  });
  const session = { id: 'root-sid', ptyProcess: true, clients: [] };
  const ws = { readyState: 1, auth: {}, ctmAuth: {}, terminalProtocolCompatible: true };
  const actualWrapper = new Function('decideRawTerminalInput', 'rootTerminalInputGateway',
    `${wrapper}\nreturn _serverRawTerminalInputDecision;`)(decideRawTerminalInput, gateway);
  assert.deepEqual(actualWrapper(session, ws, {
    authenticatedRemote: true,
    rootWritePermit: undefined,
  }, { id: 'root-sid', data: 'spoofed' }), { allowed: false, reason: 'transport-unavailable' });
  assert.deepEqual(actualWrapper(session, ws), {
    allowed: false, reason: 'pty-unavailable',
  });
});

test('every WebSocket input is raw; missing or spoofed inputChannel cannot evade direct route admission', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  assert.match(handler, /const rawTerminalInput = options\.trustedInternal !== true/);
  assert.match(handler, /rawTerminalInput\s*\?\s*_serverRawTerminalInputDecision/);
  assert.match(handler, /_serverRawTerminalInputDecision\(session, ws, options, msg\)/);
  assert.doesNotMatch(handler, /msg\.inputChannel !== 'prompt-navigation'|msg\.inputChannel !== 'trusted-internal'/);
  assert.match(handler, /async function _handleInputPrepared\(ws, msg, existingInput, options = \{\}\)/);
});

test('raw terminal bytes are admitted by the five-fact route policy without legacy generation fields', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  assert.match(handler, /rawDecision\.allowed\s*\? \{ outcome: 'allowed'/);
  assert.doesNotMatch(handler, /rawDecision\.allowed && _terminalInputGenerationCurrent/);
  assert.doesNotMatch(handler, /bootstrapGenerationMatch|routeBootstrapSocketGeneration/,
    'a client-visible route marker must never bypass a same-socket process replacement fence');
  // response.js no longer inlines the `created` frame -- it delegates to the ONE pure transport
  // leaf. Keep pinning the DELEGATION here, and verify the GENUINE exported builder's own behavior
  // for the raw launch-plan generation below (a relocated regex alone would not prove the frame).
  assert.match(providerResponse,
    /const \{ buildCreatedSessionPayload \} = require\('\.\.\/coding-session-model-public'\)/,
    'response.js must delegate the created frame to the bounded transport leaf');
  assert.match(providerResponse, /JSON\.stringify\(buildCreatedSessionPayload\(\{/,
    'response.js must build the created frame through the genuine exported builder');
  const createdFrame = (generation, sessionPayload = {}) => buildCreatedSessionPayload({
    sessionPayload,
    session: { _launchPlanGeneration: generation, title: 'gen-check' },
    id: 'gen-sid', pid: 4242, cwd: '/tmp', cmd: 'claude', args: [], branch: null,
    createAgentType: 'claude', projectDirName: null, getAgentCapabilities,
  });
  // The generic terminal generation is the RAW session's launch-plan counter: zero is a real
  // generation (never coerced away) and a positive one is carried through unchanged.
  assert.strictEqual(createdFrame(0).type, 'created');
  assert.strictEqual(createdFrame(0).processGeneration, 0);
  assert.strictEqual(createdFrame(0).resumeGeneration, 0);
  assert.strictEqual(createdFrame(7).processGeneration, 7);
  assert.strictEqual(createdFrame(7).resumeGeneration, 7);
  // ...and nothing on the already-produced payload can supply it instead: the typed model whitelist
  // is copied verbatim, while the generic generation still comes from the raw session.
  const ownerGeneration = createdFrame(2, { model_owner: { processGeneration: 99 }, model_state: 'native' });
  assert.strictEqual(ownerGeneration.processGeneration, 2,
    'a typed model owner must never supply the generic terminal process generation');
  assert.strictEqual(ownerGeneration.resumeGeneration, 2);
  assert.deepStrictEqual(ownerGeneration.model_owner, { processGeneration: 99 });
});

test('all direct non-WebSocket input callers declare a server-side origin', () => {
  // A split moved the remote-session handlers (and seven of these callers, incl. the
  // `_deliverRemoteChoiceNav` nav frame) into lib/api/remote-sessions.js; server.js first, then that module.
  const remoteSessions = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'api', 'remote-sessions.js')));
  const source = `${server}\n${remoteSessions}`;
  const callers = source.split('\n').filter(line => /\bhandleInput\(/.test(line)
    && !/^(?:function handleInput\(|\s*handleInput: \(ws, msg\) =>)/.test(line) // the verb DEFINITION, or its browser-WS REGISTRATION (`handleInput: (ws, msg) => …`, server/init/14.js) -- the socket entry point, never a non-WebSocket caller
    && !/\bhandleInput\(ws, \{ id, data/.test(line));
  // The two remote-submit wrappers share remoteTerminalTarget.writeRemoteTerminalInput.
  const remoteTerminalTarget = fs.readFileSync(path.join(root, 'lib', 'remote-terminal-target.js'), 'utf8');
  assert.match(remoteTerminalTarget, /authenticatedRemote:\s*true/);
  assert.match(remoteTerminalTarget, /isTerminalTargetCurrent/);
  assert.equal(callers.length, 8, `unexpected non-WebSocket caller census: ${callers.join('\n')}`);
  assert.match(callers[0], /trustedInternal: true/);
  // 3 of the 6 remaining callers are `_selectRemoteTerminalChoice`'s shared
  // phone-tap/browser-WS path (server.js, `choiceInputWs`/`choiceInputOptions`). That
  // function's own caller is EITHER a real remote HTTP request (`req.ctmAuth` set) or the
  // browser's live `resume-prompt-select` WS (`ctx.ws`, no `.ctmAuth`) -- literal
  // `authenticatedRemote: true` at those 3 call sites previously left the WS-originated
  // choice permanently "transport_unavailable" (its `remoteAuth` was always null). Their
  // origin is still explicitly declared, just via a ternary keyed off the same
  // `req.ctmAuth` check every other caller here uses literally.
  for (const caller of callers.slice(1)) {
    if (/\bhandleInput\(choiceInputWs\b/.test(caller)) {
      assert.match(source, /const choiceInputOptions = \{ authenticatedRemote: choiceCallerIsRemoteHttp/,
        `choice-select caller must declare origin via choiceCallerIsRemoteHttp: ${caller}`);
      assert.match(source, /const choiceCallerIsRemoteHttp = !!\(req && req\.ctmAuth\)/,
        `choiceCallerIsRemoteHttp must key off req.ctmAuth, the same remote-auth fact every other caller checks: ${caller}`);
      continue;
    }
    assert.match(caller, /authenticatedRemote: true/,
      `remote caller must use explicit out-of-band authenticated mode: ${caller}`);
  }
});

test('admitted raw terminal input has no render/history baseline reseed hook before PTY admission', () => {
  // The lease facts are retired.
  assert.doesNotMatch(terminalInputAdmission, /leaseGranted|gateRequired/);
  const uses = server.match(/terminalInputAdmissionFacts\(/g) || [];
  assert.ok(uses.length >= 1, `expected at least 1 call site, found ${uses.length}`);
  assert.doesNotMatch(server, /_maybeFlushAggregateInputHold/);
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  assert.match(handler, /terminalInputAdmissionFacts\(/);
  assert.doesNotMatch(server, /input-stale-reseed|maybeReseedStaleInputBaseline/);
  assert.doesNotMatch(handler,
    /(?:sessionBaseline\.|_requestKeyframeGrant\(|_sendTerminalRestoreRequest\(|_pushTerminalHistoryProjection\()/);
  assert.match(handler, /const terminalHandoffReady = terminalAdmission\.allowed && rawTerminalInput;/);
  assert.match(handler, /_writeInputWithEchoTracking\(session, msg\.data, 'input'/,
    'the admitted raw path must retain its direct PTY write');
});

// The 10ms client dedup used to return silently with no telemetry at all. It must record through
// _recordRuntimeInputOutcome as the 'dedup' outcome, and rate-limit its OWN diagnostic to once per
// session per 10s (server.js is at its file-size ceiling: net-zero, sibling-shaped).
test('the 10ms input dedup records a rate-limited diagnostic and the dedup outcome', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  const marker = 'msg.data === session._lastInputData && (now - session._lastInputTs) < 10';
  const start = handler.indexOf(marker);
  assert.ok(start >= 0, 'the 10ms dedup condition must still exist');
  const braceOpen = handler.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = braceOpen; i < handler.length; i += 1) {
    if (handler[i] === '{') depth += 1;
    else if (handler[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > 0, 'dedup block braces did not balance');
  const block = handler.slice(start, end);
  assert.match(block, /_lastInputDedupDiagAt/, 'the diagnostic must be rate-limited per session');
  assert.match(block, />=\s*10000/, 'the rate limit must be 10s, matching every sibling call site in this file');
  assert.match(block, /recordSessionDiagnostic\(session\.id,\s*'input-dropped',\s*\{\s*reason:\s*'dedup'/,
    'the dedup drop must be observable via the same diagnostic shape as the pty-missing site above it');
  assert.match(block, /_recordRuntimeInputOutcome\(session,\s*msg,\s*'dedup'\)/,
    "the dedup drop must record the 'dedup' outcome");
});

// Static/source-shape form: the plain no-PTY, no-resume-attempt refusal branch
// (session.ptyProcess falsy, session._resumeAttemptState falsy -- the "1,000 keystrokes to a
// no-PTY session" scenario) is unconditional and mutates no session field, so 1,000 calls
// trivially produce 1,000 refused outcomes and 1,000 input-dropped messages with 0 retained
// bytes and an unchanged session object -- proved here by driving the REAL branch body (source-
// extracted, external calls stubbed) 1,000 times and checking the session object's own key set
// never grows, rather than re-deriving the whole _handleInputPrepared call graph (owner
// decision, admission facts, authority admit, approver, canonical-event recording, etc.) in a
// parallel harness that would immediately drift from the real handler.
test('1,000 keystrokes to a no-PTY session give 1,000 refused outcomes, 1,000 input-dropped sends, 0 retained bytes', () => {
  const handler = bodyBetween(
    'async function _handleInputPrepared(',
    '\nmodule.exports = {',
  );
  const branchStart = handler.indexOf('if (!session.ptyProcess) {');
  assert.ok(branchStart >= 0, 'the no-PTY branch must exist');
  let depth = 0;
  let branchEnd = -1;
  const braceOpen = handler.indexOf('{', branchStart);
  for (let i = braceOpen; i < handler.length; i += 1) {
    if (handler[i] === '{') depth += 1;
    else if (handler[i] === '}') {
      depth -= 1;
      if (depth === 0) { branchEnd = i + 1; break; }
    }
  }
  assert.ok(branchEnd > 0, 'unterminated no-PTY branch');
  const branch = handler.slice(branchStart, branchEnd);
  // Structural guarantee behind the 1,000x multiplication below: the plain no-resume-attempt
  // path (the actual `if (session._resumeAttemptState && ...)` sub-branch is a distinct,
  // narrower resume-navigation case, covered by its own test elsewhere) writes
  // no session field -- so repeating it cannot grow or mutate the session object.
  const plainPath = branch.slice(branch.indexOf("recordSessionDiagnostic(session.id, 'input-dropped', {"));
  assert.doesNotMatch(plainPath, /session\.[A-Za-z_]+\s*=(?!=)/, 'the plain no-PTY refusal must not assign any session field');
  assert.match(plainPath, /_sendWsJsonBounded\(ws, promptSubmissionContract\.buildInputDroppedPayload\(msg, 'pty-missing'\)\)/);
  assert.match(plainPath, /return _recordRuntimeInputOutcome\(session, msg, 'refused', 'pty-missing'\);/);

  // Drive the REAL branch body 1,000 times via source-extraction (same eval convention as the
  // rest of this file) with the session/ws/diagnostic/outcome primitives it actually calls
  // stubbed at the boundary, and assert on OUTCOMES + the session object's key set.
  const src = handler.slice(branchStart, branchEnd);
  const factory = new Function(
    'session', 'msg', 'ws', 'recordSessionDiagnostic', 'promptSubmissionContract',
    '_sendWsJsonBounded', '_recordRuntimeInputOutcome', 'INPUT_READY_GATE_ENABLED', 'evaluateResumeGateInput',
    `${src}\n  return undefined;`,
  );
  const session = { id: 's1', ptyProcess: null };
  const keysBefore = Object.keys(session).sort();
  let refusedCount = 0;
  let droppedSentCount = 0;
  const ws = { readyState: 1 };
  const promptSubmissionContract = { buildInputDroppedPayload: (m, reason) => ({ type: 'input-dropped', id: m.id, reason }) };
  for (let i = 0; i < 1000; i += 1) {
    const result = factory(
      session,
      { id: 's1', data: 'x', clientMessageId: `m${i}` },
      ws,
      () => {},
      promptSubmissionContract,
      () => { droppedSentCount += 1; },
      (s, m, outcome, reason) => { assert.equal(outcome, 'refused'); assert.equal(reason, 'pty-missing'); refusedCount += 1; return { durableInputPhase: outcome, reason }; },
      false,
      () => ({ data: '', droppedMouse: 0 }),
    );
    assert.deepEqual(result, { durableInputPhase: 'refused', reason: 'pty-missing' },
      'the branch always returns via the early return, never falls through');
  }
  assert.equal(refusedCount, 1000);
  assert.equal(droppedSentCount, 1000);
  assert.deepEqual(Object.keys(session).sort(), keysBefore, 'the session object key set must never grow: 0 retained bytes');
});

// --- raw-input settle gap before an image paste -----------------------------------------
// The rule: every successful raw-input PTY write through _writeInputWithEchoTracking
// stamps session._lastRawInputPtyWriteAt; the image-draft delivery write waits for
// RAW_INPUT_PASTE_SETTLE_MS since that stamp before writing a bracketed paste, so a Codex
// paste-burst hold window (nominally 9ms, measured losses at ~21ms) never eats a keystroke
// that landed just before the paste. Sliced from the real server.js source
// (slice-eval convention, same as pty-resize-guard.test.js / codex-reconcile-flash-gate.
// test.js) -- no external strings are interpolated, server.js is this repo's own source.

const { RAW_INPUT_PASTE_SETTLE_MS, awaitRawInputSettle } = require('../lib/raw-input-settle');
const rawInputSettleSource = fs.readFileSync(path.join(root, 'lib', 'raw-input-settle.js'), 'utf8');

test('RAW_INPUT_PASTE_SETTLE_MS is a bare module constant (no flag, no CTM_* env read)', () => {
  assert.equal(RAW_INPUT_PASTE_SETTLE_MS, 100);
  const constantLine = rawInputSettleSource.match(/.*RAW_INPUT_PASTE_SETTLE_MS.*/g) || [];
  for (const line of constantLine) {
    assert.doesNotMatch(line, /process\.env\.(CTM|MEMDA)_/, `must not be flag-gated: ${line}`);
  }
});

// `_lastRawInputPtyWriteAt` is now stamped by _onHostInputAck once a
// 'written' ack arrives -- NEVER by _writeInputWithEchoTracking's synchronous return
// (that return is only "posted", not "written"). This test
// pins the updated contract: `.posted` reflects the (possibly failed) POST, and the raw
// settle-gap stamp does not move here at all regardless of posted/failed.
test('_writeInputWithEchoTracking returns { posted, inputSeq } and never stamps _lastRawInputPtyWriteAt itself', () => {
  const echoSrc = bodyBetween(
    'function _writeInputWithEchoTracking(session, data, source = \'input\', trace = {}) {',
    '\nfunction _recordInputEchoFromFrame(',
  );
  let writeShouldSucceed = true;
  let fakeNow = 1_000_000;
  const factory = new Function(
    '_typingInteractionTracingEnabled', '_writeLifecyclePty', '_noteInputEchoSequence', 'isPureMouseReportInput', 'Date',
    `${echoSrc}\n; return _writeInputWithEchoTracking;`,
  );
  const _writeInputWithEchoTracking = factory(
    false, // tracing disabled -- exercises the funnel every session actually uses by default
    (session, data, source, options = {}) => ({ posted: writeShouldSucceed, inputSeq: options.inputSeq || 1 }),
    () => {},
    isPureMouseReportInput, // The sliced body now branches on this before inputSeq allocation
    { now: () => fakeNow },
  );
  const session = { ptyProcess: true }; // the `if (!session?.ptyProcess) return false;` guard needs a live PTY
  fakeNow = 5000;
  const okResult = _writeInputWithEchoTracking(session, 'a', 'input');
  assert.equal(okResult.posted, true);
  assert.equal(session._lastRawInputPtyWriteAt, undefined, 'this function never stamps the settle-gap clock itself -- that is _onHostInputAck\'s job on a written ack');

  writeShouldSucceed = false;
  fakeNow = 9000;
  const failResult = _writeInputWithEchoTracking(session, 'b', 'input');
  assert.equal(failResult.posted, false);
  assert.equal(session._lastRawInputPtyWriteAt, undefined, 'a failed post must not move the stamp either');
});

// Slice-eval harness for _awaitRawInputSettle: a fake setTimeout resolves INSTANTLY but
// advances a simulated clock by the requested ms, and a fake session exposes
// _lastRawInputPtyWriteAt as whatever the most recent scheduled raw write is at that
// simulated instant -- so the truth table below tests the REAL wait/recheck/cap
// logic without any real wall-clock delay.
function makeSettleHarness() {
  let simNow = 0;
  let writeSchedule = [];
  let waitsTaken = 0;
  // undefined (not null) for "no write yet" -- matches the real session shape, where the
  // field is simply never set until the first raw write; Number(undefined) is NaN
  // (Number.isFinite false, correctly "no stamp"), whereas Number(null) is 0 (would be
  // misread as a real timestamp at epoch 0).
  function lookupWriteAt(t) {
    let last;
    for (const w of writeSchedule) { if (w <= t) last = w; else break; }
    return last;
  }
  // The injected sleep resolves INSTANTLY but advances the simulated clock; the injected
  // clock is what the recheck reads -- so the truth table tests the REAL wait/recheck/cap
  // logic in lib/raw-input-settle.js without any wall-clock delay.
  const deps = {
    sleep: async (ms) => { waitsTaken += 1; simNow += ms; },
    clock: { now: () => simNow },
  };
  const session = { get _lastRawInputPtyWriteAt() { return lookupWriteAt(simNow); } };
  const _awaitRawInputSettle = (s, now) => awaitRawInputSettle(s, now, deps);
  return {
    _awaitRawInputSettle, session,
    setSimNow: (t) => { simNow = t; },
    setWriteSchedule: (arr) => { writeSchedule = arr.slice().sort((a, b) => a - b); },
    getWaitsTaken: () => waitsTaken,
    lookupWriteAt,
  };
}

test('truth table: settle wait/recheck/cap gives the exact expected numbers', async () => {
  // raw write at t=0, delivery at t=20 -> write at t>=100, settleWaitMs=80.
  {
    const h = makeSettleHarness();
    h.setWriteSchedule([0]);
    h.setSimNow(20);
    const result = await h._awaitRawInputSettle(h.session, 20);
    assert.equal(result.rawInputGapMs, 20);
    assert.equal(result.settleWaitMs, 80);
    assert.equal(20 + result.settleWaitMs, 100, 'write must land at t=100');
  }
  // delivery at t=500 with the same raw write at t=0 -> writes immediately, settleWaitMs=0.
  {
    const h = makeSettleHarness();
    h.setWriteSchedule([0]);
    h.setSimNow(500);
    const result = await h._awaitRawInputSettle(h.session, 500);
    assert.equal(result.rawInputGapMs, 500);
    assert.equal(result.settleWaitMs, 0);
  }
  // two raw writes at t=0 and t=90, delivery at t=20 -> one re-check, write at t=190, never
  // later than t=220 (the 2x hard cap).
  {
    const h = makeSettleHarness();
    h.setWriteSchedule([0, 90]);
    h.setSimNow(20);
    const result = await h._awaitRawInputSettle(h.session, 20);
    assert.equal(result.rawInputGapMs, 20);
    assert.equal(h.getWaitsTaken(), 2, 'a keystroke landing during the first wait must trigger exactly one re-check');
    const writeAt = 20 + result.settleWaitMs;
    assert.equal(writeAt, 190);
    assert.ok(writeAt <= 220, 'total wait must never exceed 2x RAW_INPUT_PASTE_SETTLE_MS');
  }
});

test('a raw write with no prior stamp (rawInputGapMs null) writes immediately, no wait', async () => {
  const h = makeSettleHarness();
  h.setWriteSchedule([]);
  h.setSimNow(1000);
  const result = await h._awaitRawInputSettle(h.session, 1000);
  assert.equal(result.rawInputGapMs, null);
  assert.equal(result.settleWaitMs, 0);
  assert.equal(h.getWaitsTaken(), 0);
});

// Meta-test under abuse: 200 seeded interleavings of raw writes every 5-150ms with one
// delivery. Asserts the mechanism holds under load-like input: the paste is never written
// within RAW_INPUT_PASTE_SETTLE_MS of a raw write UNLESS the second (cap) wait fired, and
// the total wait never exceeds the 2x hard cap.
test('meta-test: 200 seeded interleavings of raw writes never let the paste land inside the hold window unless the hard cap fired', async () => {
  for (let seed = 0; seed < 200; seed += 1) {
    const rand = mulberry32(seed + 1);
    // Build a raw-write timeline spanning well past any possible wait window.
    const writeSchedule = [];
    let t = 0;
    while (t < 2000) {
      writeSchedule.push(t);
      t += 5 + Math.floor(rand() * 146); // 5..150ms gaps
    }
    // Pick a delivery start somewhere in the middle of the timeline.
    const T0 = writeSchedule[Math.floor(writeSchedule.length / 2)] + Math.floor(rand() * 60);

    const h = makeSettleHarness();
    h.setWriteSchedule(writeSchedule);
    h.setSimNow(T0);
    // eslint-disable-next-line no-await-in-loop -- deterministic seeded harness, no real I/O
    const result = await h._awaitRawInputSettle(h.session, T0);

    assert.ok(result.settleWaitMs >= 0 && result.settleWaitMs <= 2 * RAW_INPUT_PASTE_SETTLE_MS,
      `seed=${seed}: settleWaitMs ${result.settleWaitMs} out of [0, ${2 * RAW_INPUT_PASTE_SETTLE_MS}]`);

    const finalWriteAt = T0 + result.settleWaitMs;
    const priorWrite = h.lookupWriteAt(finalWriteAt);
    const gapAtFinal = priorWrite == null ? null : finalWriteAt - priorWrite;
    const capFired = h.getWaitsTaken() === 2;

    if (gapAtFinal !== null && gapAtFinal < RAW_INPUT_PASTE_SETTLE_MS) {
      // The only way the paste can land within the hold window of a raw write is if the
      // bounded re-check already fired (continuous typing < 100ms apart across both checks)
      // -- the hard cap trades a residual risk for never starving delivery indefinitely.
      assert.equal(capFired, true,
        `seed=${seed}: paste landed ${gapAtFinal}ms from a raw write without the cap firing`);
    }
  }
});

// The diagnostic carries both new numbers; the deferred_restore branch
// neither waits nor reads the stamp (it never writes to the PTY).
// deferred_restore no longer enqueues -- it schedules the restore and throws
// session_resume_not_ready, so the shared catch below rolls the draft back to 'failed' and the
// image-delivery-write diagnostic (only reached by the live-write branch) is never emitted for it.
test('deferred_restore never waits or writes to the PTY, and fails with session_resume_not_ready; image-delivery-write diagnostic still carries both new numbers', () => {
  const attempt = extractFunctionSource(imageAttemptSource, '_deliverImageDraftAttempt').text;
  const deferredBranchStart = attempt.indexOf("delivery === 'deferred_restore'");
  const deferredThrowAt = attempt.indexOf('throw error;', deferredBranchStart);
  assert.notEqual(deferredThrowAt, -1, 'the deferred_restore branch must throw');
  const deferredBranchEnd = deferredThrowAt + 'throw error;'.length;
  const deferredBranch = attempt.slice(deferredBranchStart, deferredBranchEnd);
  assert.doesNotMatch(deferredBranch, /_awaitRawInputSettle/,
    'the deferred_restore branch must not wait -- it never writes to the PTY');
  assert.doesNotMatch(deferredBranch, /_writeLifecyclePty/,
    'the deferred_restore branch must not write to the PTY');
  assert.match(deferredBranch, /_scheduleDeferredRestoreStart\(/, 'the restore must still be scheduled');
  assert.match(deferredBranch, /error\.code = 'session_resume_not_ready';/,
    'the deferred_restore branch must fail the attempt with session_resume_not_ready');

  const liveBranchEnd = attempt.indexOf('} catch (writeError)', deferredBranchEnd);
  const liveBranch = attempt.slice(deferredBranchEnd, liveBranchEnd);
  const settleCallAt = liveBranch.indexOf('await _awaitRawInputSettle(session)');
  const ptyCheckAt = liveBranch.indexOf('if (!session.ptyProcess)');
  const imageInputWriteAt = liveBranch.indexOf("_writeLifecyclePty(session, payload, 'image-input')");
  assert.ok(settleCallAt >= 0, 'the live branch must await _awaitRawInputSettle before the image-input write');
  assert.ok(settleCallAt < ptyCheckAt && ptyCheckAt < imageInputWriteAt,
    'source-shape ratchet: the ptyProcess check must stay AFTER the settle wait, before the write');

  assert.match(attempt, /recordSessionDiagnostic\(sessionId, 'image-delivery-write', \{[\s\S]*?rawInputGapMs: settle\.rawInputGapMs, settleWaitMs: settle\.settleWaitMs,/,
    'the image-delivery-write diagnostic must carry both new numbers');
});

// An image paste into a deferred session ends with the draft in 'failed', reason
// session_resume_not_ready, and never left in delivery_pending -- both callers (draft and
// path-mode) roll back through the SAME catch block, so one source assertion covers both.
test('a deferred-session image draft rolls back to failed/session_resume_not_ready, never delivery_pending', () => {
  const attempt = extractFunctionSource(imageAttemptSource, '_deliverImageDraftAttempt').text;
  const catchBlock = attempt.slice(attempt.indexOf('} catch (writeError)'));
  assert.match(catchBlock, /const deferred = writeError && writeError\.code === 'session_resume_not_ready';/);
  assert.match(catchBlock, /state: 'failed', expectedRevision: item\.revision,\s*\n\s*reason: deferred \? 'session_resume_not_ready'/,
    'path-mode rollback must carry session_resume_not_ready when the failure was the deferred-restore throw');
  assert.match(catchBlock, /outcome: 'failed',\s*\n\s*expectedRevision, reason: deferred \? 'session_resume_not_ready'/,
    'token-mode rollback (delivery-complete) must carry session_resume_not_ready when the failure was the deferred-restore throw');
  assert.doesNotMatch(catchBlock, /delivery_pending/, 'the catch block must never leave the draft in delivery_pending');
});

// The token-mode image paste is quoted in the flavor the PTY on THIS box reads. The flavor source is the server's own
// platform ("A local session's OS is the server's own platform, injected"), spelled ONCE by the shared
// path algebra: the module-scope helper calls `pathFlavor(process.platform)` from
// packages/shared/platform/fs-path.js (whose one copy of the path rules is public/js/core/fs-path.js) rather
// than restating the fold inline. A POSIX platform folds to the pre-change single-quote rule, so no
// POSIX session's bytes move.
test('image-draft-attempt-delivery quotes the token paste with the receiving box flavor', () => {
  // Pin that `pathFlavor` is the SAME module as the shared path algebra -- resolved both ways through
  // real module resolution, never through one hardcoded require spelling, so this holds whether the
  // caller reaches it with a relative path (this checkout) or the export's `@memda/shared` workspace
  // package name.
  const imageAttemptPath = path.join(root, 'lib', 'image-draft-attempt-delivery.js');
  const requireMatch = imageAttemptSource.match(/const \{ pathFlavor \} = require\((['"])([^'"]+)\1\);/);
  assert.ok(requireMatch, 'the flavor must come from a single pathFlavor require() call');
  const sharedDir = projectDirs(REPO_ROOT)['shared-storage'];
  const resolvedBySource = resolveSeamSpecifier(imageAttemptPath, requireMatch[2], REPO_ROOT, sharedDir);
  const expectedFsPath = fs.realpathSync(path.join(REPO_ROOT, sharedDir, 'platform', 'fs-path.js'));
  assert.equal(resolvedBySource, expectedFsPath,
    'the flavor must come from the shared path algebra, never a second spelling');
  assert.match(imageAttemptSource, /function _imagePathFlavor\(\) \{\s*return pathFlavor\(process\.platform\);\s*\}/,
    'the server platform is folded through the shared path algebra');
  const attempt = extractFunctionSource(imageAttemptSource, '_deliverImageDraftAttempt').text;
  assert.match(attempt, /const imageFlavor = _imagePathFlavor\(\);/,
    'the body must take the receiving box flavor from the module-scope helper');
  assert.match(attempt, /providerPathPastePayload\(item\.workingPath, imageFlavor\)/,
    'the flavor must be threaded into the token payload, not left to the transport default');

  // The extracted body must name only the harness-injected deps plus Node globals. `_imagePathFlavor`
  // is injected under that exact name by the harness
  // (tests-integration/helpers/terminal-draft-api-fixtures.js), so the body may not reach for the
  // module's `require` instead.
  assert.doesNotMatch(attempt, /require\(/,
    'the extracted body must not carry the module\'s require; the flavor is harness-injected');
});

// 'held' is deleted -- the ONLY refusal that also retains bytes is the parking hold
// (session._parkingInputQueue, kept only for the park-abort write). So a resend with the
// same clientMessageId after ANY OTHER refusal is a fresh attempt; only an entry still sitting
// in the park queue blocks it. Drives the REAL predicate source.
test('a refused-but-not-parked earlier attempt never short-circuits a same-id resend', () => {
  const start = server.indexOf('function _resendBlockedByParkQueue(');
  assert.notEqual(start, -1, '_resendBlockedByParkQueue must exist');
  const braceStart = server.indexOf(') {', start) + 2;
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < server.length; i += 1) {
    if (server[i] === '{') depth += 1;
    else if (server[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > 0, 'unterminated _resendBlockedByParkQueue');
  // eslint-disable-next-line no-new-func
  const _resendBlockedByParkQueue = new Function(`${server.slice(start, end)}\nreturn _resendBlockedByParkQueue;`)();
  assert.equal(_resendBlockedByParkQueue({}, 'm1'), false, 'nothing queued: never blocks a resend');
  assert.equal(_resendBlockedByParkQueue({ _parkingInputQueue: [{ data: 'x', clientMessageId: 'm1' }] }, 'm1'), true,
    'still parked in the queue: the refusal is real, a resend must not enqueue a second copy');
  assert.equal(_resendBlockedByParkQueue({ _parkingInputQueue: [{ data: 'x', clientMessageId: 'other' }] }, 'm1'), false);
  assert.equal(_resendBlockedByParkQueue(null, 'm1'), false);
  assert.equal(_resendBlockedByParkQueue({}, ''), false);

  // Static/extracted-function form (a full behavioural
  // _handleInputPrepared drive is impractical here): both duplicate-dispatch call sites null out
  // a refused-and-not-parked existingInput before their own short-circuit, so a resend with the
  // same clientMessageId is dispatched as a fresh attempt (and is written once the PTY write
  // path below runs for it) -- while 'delivered'/'rejected'/'deferred' results from the
  // unrelated enter-advance flow sharing the same web:<clientMessageId> cache are untouched.
  const plan = bodyBetween('async function _executeTerminalInputPlan(', "existingInput && existingInput.result === 'delivered'");
  assert.match(plan, /if \(existingInput && existingInput\.result === 'refused' && !_resendBlockedByParkQueue\(session, clientMessageId\)\) \{\n\s*existingInput = null;\n\s*\}/);
  const prepared = bodyBetween('async function _handleInputPrepared(', 'const duplicatePhase = msg.commit === true');
  assert.match(prepared, /if \(existingInput && existingInput\.result === 'refused' && !_resendBlockedByParkQueue\(session, clientMessageId\)\) \{\n\s*existingInput = null;\n\s*\}/);
});

// Static/source-shape form (parkSession/abortBeforeSignal sit ~250 lines deep in
// process-group signaling, snapshot flushing and placeholder construction that
// tests/terminal-input-firewall.test.js's own convention already treats as not independently
// instantiable outside the real server process; see that file's 'every deferred server input
// path drains through the lifecycle firewall' test, which this one complements). Proves the
// park-abort branch order: when the PTY survives the abort, the queued composer bytes are
// written to it (park-abort, same still-live PTY) BEFORE anything is refused; when the PTY did
// NOT survive or has been replaced, entries are refused and the sender is told
// -- no silent drop and no replay into a replacement lifetime.
test('park-abort writes queued composer bytes only to the same surviving lifetime; missing/replacement PTY refuses them', () => {
  const abort = bodyBetween(
    'const abortBeforeSignal = (code, protections = []) => {',
    '\n  const postSignalCurrent =',
  );
  assert.match(abort, /const sameProcess = ownsFields && lifetimeMatches\(\) && parkOwnerMatches\(\);/,
    'replay requires the same parking owner, map object, captured PTY, launch generation and provider owner');
  const surviveAt = abort.indexOf('if (sameProcess && !session._parkExitedAt && session.ptyProcess)');
  assert.ok(surviveAt >= 0, 'the PTY-survived branch must exist');
  const writeAt = abort.indexOf("_writeLifecyclePty(session, data, 'park-abort')", surviveAt);
  const promoteAt = abort.indexOf('_promoteDeferredRuntimeInputs(session, queued.entries', surviveAt);
  const deadPtyRefuseAt = abort.indexOf('_dropDeferredRuntimeInputs(session, queued.entries', surviveAt);
  assert.ok(writeAt > surviveAt && promoteAt > writeAt, 'the PTY-survived branch must write then promote, not refuse');
  assert.ok(deadPtyRefuseAt > promoteAt, 'a dead PTY after abort must still refuse (told to the sender), not drop silently');
  assert.match(abort, /else if \(queued\.entries\.length && sameProcess\) \{[\s\S]*?_dropDeferredRuntimeInputs\(session, queued\.entries, 'park_abort_pty_missing'\);\s*\} else if \(queued\.entries\.length\) \{[\s\S]*?_dropDeferredRuntimeInputs\(session, queued\.entries, 'park_generation_mismatch'\);/,
    'missing and replacement lifetimes must use explicit existing refusal reasons, never replacement replay');
});

// The wheel-rtt-split diagnostic's onOutput must be wired at ALL THREE places a session's PTY output
// is first received in the main process -- the adopted-startup-task path, the primary
// create/resume path (via the injected runtime), and the apiAttachSession raw-onData path. A
// future edit that drops one of these silently stops sampling that session kind; this pins the
// call at each seam by source shape, not by running a live PTY.
test('wheel-rtt-sampler onOutput is wired at all three session-PTY-output seams', () => {
  const adopted = bodyBetween('const ptyDataHandler = (data) => {', 'const nowMs = Date.now();');
  assert.match(adopted, /_wheelRttSampler\.onOutput\(id\)/,
    'adopted-startup-task ptyDataHandler (server.js, inside _adoptStartupTaskSession) must sample onOutput first');

  const attach = bodyBetween(
    "const attachedPtyDataHandler = _perfWrap(`pty:onData:${tabId.slice(0, 8)}`,",
    'const now = Date.now();',
  );
  assert.match(attach, /_wheelRttSampler\.onOutput\(tabId\)/,
    'apiAttachSession attachedPtyDataHandler must sample onOutput first');
  assert.match(server, /ptyProcess\.onData\(attachedPtyDataHandler\)/,
    'apiAttachSession must register the named raw handler on the PTY');

  assert.match(server, /_noteWheelRttOutput:\s*\(id\)\s*=>\s*_wheelRttSampler\.onOutput\(id\)/,
    'the primary create/resume path samples through the injected runtime, not a direct server.js call --' +
    ' the dep entry that plumbs it into lib/session-create/response.js must be present');

  // RAW arrival, not the drained queue (processPtyData): the split measures the app's time to first
  // output, so CTM's own PTY-data queue delay must not be counted on the app's side.
  const responseStart = providerResponse.indexOf('const onRawPtyData = (data) => {');
  assert.notEqual(responseStart, -1, 'onRawPtyData must exist in response.js');
  const responseNext = providerResponse.indexOf('const rawOutputAt = Date.now();', responseStart);
  assert.notEqual(responseNext, -1);
  assert.match(providerResponse.slice(responseStart, responseNext), /runtime\._noteWheelRttOutput\(runtime\.id\)/);
  const processStart = providerResponse.indexOf('const processPtyData = _perfWrap(');
  const processNext = providerResponse.indexOf('const now = Date.now();', processStart);
  assert.doesNotMatch(providerResponse.slice(processStart, processNext), /_noteWheelRttOutput/,
    'the drained-queue handler must not also sample (it would double-count and include queue delay)');
});

// A scroll repaint is not work. _writeLifecyclePty is the ONE funnel _wheelRttSampler.onInput
// already sits at -- it is also the right place to stamp mouse/non-mouse recency for
// the server's mouseProvoked gate. Only the live user-input source ('input', the one
// _writeInputWithEchoTracking always passes) stamps; every CTM-generated replay/reply source
// must not move either clock (a red-first, injected-clock pin).
function loadWriteLifecyclePty(overrides = {}) {
  const helperSrc = extractFunctionSource(server, '_writeLifecyclePty', { kind: 'function' }).text;
  const stubs = Object.assign({
    _wheelRttSampler: { onInput: () => {} },
    classifyHostBoundReply: () => null,
    _recordDroppedDeviceReply: () => {},
    writeWithDeviceReplyFirewall: ({ data, write }) => { write(data); return true; },
    _observePtyWrite: (...args) => require('../lib/hosted-input-dispatch').observePtyWrite(...args),
    isPureMouseReportInput,
  }, overrides);
  const names = Object.keys(stubs);
  const fn = new Function(...names, 'Date', `${helperSrc}\nreturn _writeLifecyclePty;`);
  return fn(...names.map((name) => stubs[name]), overrides.Date || global.Date);
}

test('actual lifecycle funnel distinguishes absent, filtered and opaque legacy writes', () => {
  const { writeWithDeviceReplyFirewall } = require('../lib/terminal-query-protocol');
  const write = loadWriteLifecyclePty({ writeWithDeviceReplyFirewall });
  assert.deepEqual(write({ id: 'missing-observed-pty' }, 'payload', 'image-input'),
    { posted: false, inputSeq: 0, dispatchDisposition: 'preflight-refused' });
  for (const returned of [undefined, true, false]) {
    let calls = 0;
    const session = { id: 'opaque-observed-pty', ptyProcess: { write(value, options) {
      calls++; assert.equal(value, 'payload'); assert.equal(options.inputSeq, 1); return returned;
    } } };
    const observed = write(session, 'payload', 'image-input');
    assert.deepEqual(observed, { posted: returned !== false, inputSeq: 1,
      dispatchDisposition: 'dispatch-uncertain' });
    assert.equal(calls, 1); assert.equal(session._lifecycleInputInFlight, false);
  }
  const filtered = { id: 'filtered-observed-pty', ptyProcess: { write() { assert.fail('firewall drop must not enter a writer'); } } };
  const dropped = write(filtered, '\u001b[0n', 'image-input');
  assert.deepEqual(dropped, { posted: false, inputSeq: 1, dispatchDisposition: 'preflight-refused' });
  assert.equal(filtered._lifecycleInputInFlight, false);
});

test('actual lifecycle funnel carries the real hosted endpoint observation without another write', () => {
  const { HostedPtyAdapter } = require('../lib/session-host-manager');
  const { writeWithDeviceReplyFirewall } = require('../lib/terminal-query-protocol');
  const write = loadWriteLifecyclePty({ writeWithDeviceReplyFirewall });
  for (const scenario of ['ipc-success', 'ipc-throw', 'socket-throw']) {
    const adapter = new HostedPtyAdapter({ sessionId: 'real-observed-funnel', autoStart: false });
    let calls = 0;
    adapter._events.on('host-error', () => {});
    adapter._transport = scenario === 'socket-throw' ? 'socket' : 'ipc';
    adapter._socketConn = { destroyed: false, write() { calls++; throw new Error('controlled socket observation'); } };
    adapter._child = { connected: true, send(message) {
      calls++; assert.equal(message.data, 'payload'); assert.equal(message.inputSeq, 1);
      if (scenario === 'ipc-throw') throw new Error('controlled IPC observation');
      return false;
    } };
    const session = { id: 'real-observed-funnel', ptyProcess: adapter };
    const observed = write(session, 'payload', 'image-input');
    assert.deepEqual(observed, { posted: scenario !== 'ipc-throw', inputSeq: 1,
      dispatchDisposition: scenario === 'ipc-success' ? 'dispatch-asserted' : 'dispatch-uncertain' });
    assert.equal(calls, 1); assert.equal(session._lifecycleInputInFlight, false);
    adapter._events.removeAllListeners();
  }
});

test('opaque throwing writer retains its original error and closes the lifecycle in-flight flag', () => {
  const { writeWithDeviceReplyFirewall } = require('../lib/terminal-query-protocol');
  const write = loadWriteLifecyclePty({ writeWithDeviceReplyFirewall });
  const failure = new Error('controlled opaque writer failure');
  let calls = 0;
  const session = { id: 'throwing-observed-funnel', ptyProcess: { write() { calls++; throw failure; } } };
  assert.throws(() => write(session, 'payload', 'image-input'), error => error === failure);
  assert.equal(calls, 1); assert.equal(session._lifecycleInputInFlight, false);
});

test('image failure reason preserves dispatch uncertainty instead of asserting no post', () => {
  const src = extractFunctionSource(server, '_imageWriteFailureReason', { kind: 'function' }).text;
  const reason = new Function(src + '\nreturn _imageWriteFailureReason;')();
  assert.equal(reason({ code: 'pty_dispatch_uncertain' }), 'pty_dispatch_uncertain');
  assert.equal(reason({ code: 'pty_write_not_posted' }), 'pty_write_not_posted');
});

function fakeClock(fixedNow) {
  return { now: () => fixedNow };
}

test('a live keystroke (source "input") stamps _lastNonMouseInputAt, not _lastMouseInputAt', () => {
  const NOW = 5_000_000;
  const writeLifecyclePty = loadWriteLifecyclePty({ Date: fakeClock(NOW) });
  const session = { id: 's1', ptyProcess: { write: () => {} } };
  const ok = writeLifecyclePty(session, 'a', 'input');
  assert.strictEqual(ok.posted, true);
  assert.strictEqual(session._lastNonMouseInputAt, NOW);
  assert.strictEqual(session._lastMouseInputAt, undefined);
});

test('a forwarded pure mouse report (source "input") stamps _lastMouseInputAt, not _lastNonMouseInputAt', () => {
  const NOW = 5_000_000;
  const writeLifecyclePty = loadWriteLifecyclePty({ Date: fakeClock(NOW) });
  const session = { id: 's1', ptyProcess: { write: () => {} } };
  const ok = writeLifecyclePty(session, '\x1b[<64;12;3M', 'input');
  assert.strictEqual(ok.posted, true);
  assert.strictEqual(session._lastMouseInputAt, NOW);
  assert.strictEqual(session._lastNonMouseInputAt, undefined);
});

test('CTM-generated sources (auto-answer, device reply, restore replay) never stamp either clock', () => {
  const NOW = 5_000_000;
  for (const source of [
    'resume-auto-answer-nav', 'resume-auto-answer-commit', 'codex-update-dialog-skip',
    'device-query-answer', 'park-abort', 'restore-suppression-backstop',
    'restore-suppressed-input', 'restore-queued-input', 'queue-image-input', 'image-input', 'image-reference',
  ]) {
    const writeLifecyclePty = loadWriteLifecyclePty({ Date: fakeClock(NOW) });
    const session = { id: 's1', ptyProcess: { write: () => {} } };
    writeLifecyclePty(session, 'x', source);
    assert.strictEqual(session._lastMouseInputAt, undefined, source);
    assert.strictEqual(session._lastNonMouseInputAt, undefined, source);
  }
});

test('an authoritativeDeviceReply on the "input" source never stamps either clock', () => {
  const NOW = 5_000_000;
  const writeLifecyclePty = loadWriteLifecyclePty({ Date: fakeClock(NOW) });
  const session = { id: 's1', ptyProcess: { write: () => {} } };
  writeLifecyclePty(session, 'a', 'input', { authoritativeDeviceReply: true });
  assert.strictEqual(session._lastMouseInputAt, undefined);
  assert.strictEqual(session._lastNonMouseInputAt, undefined);
});

test('a failed write (no ptyProcess) never stamps either clock', () => {
  const writeLifecyclePty = loadWriteLifecyclePty();
  const session = { id: 's1', ptyProcess: null };
  const ok = writeLifecyclePty(session, '\x1b[<64;12;3M', 'input');
  assert.strictEqual(ok.posted, false);
  assert.strictEqual(session._lastMouseInputAt, undefined);
  assert.strictEqual(session._lastNonMouseInputAt, undefined);
});

// _mouseProvokedNow: mouseProvoked is computed from the session's stamped clocks (source-shape pin -- the pure
// outputIsMouseProvoked truth table is covered by tests/terminal-wheel.test.js). An earlier change deleted
// _ptyActivityMayDriveRunningForSession and lib/status-authority.js; the veto lives in the ledger's PTY classifier
// (classifyPtyChunk gets `mouseProvoked` from this helper) and in the wait-release gate.
test('_mouseProvokedNow computes mouseProvoked from the session clocks', () => {
  const helper = bodyBetween(
    'function _mouseProvokedNow(session, now) {',
    '\n// Whether generic words may release a detected wait',
  );
  assert.match(helper, /outputIsMouseProvoked\(/);
  assert.match(helper, /lastMouseInputAtMs:\s*session\._lastMouseInputAt/);
  assert.match(helper, /lastNonMouseInputAtMs:\s*session\._lastNonMouseInputAt/);
  assert.match(helper, /nowMs:\s*now/);
});

test('the ledger PTY classifier and the wait-release gate both take their mouse veto from _mouseProvokedNow', () => {
  assert.match(server, /mouseProvoked: \(session, now\) => _mouseProvokedNow\(session, now\)/);
  assert.match(server, /function _wordsMayUnstickWait\(session, now, hasAuthoritativeSource\) \{\n  if \(_mouseProvokedNow\(session, now\)\) return false;/);
  assert.doesNotMatch(server, /_ptyActivityMayDriveRunningForSession|statusAuthority/);
});

test('server.js requires outputIsMouseProvoked/isPureMouseReportInput from the shared mouse-input-class module', () => {
  assert.match(server, /require\(['"]\.\/public\/js\/mouse-input-class['"]\)/);
});

// Image paste, keystroke and mouse frames all draw from ONE monotonic host frame
// sequence, so no two host frames can share an inputSeq — and the keystroke counter only moves for
// real typing (a mouse report must leave it untouched). Drives the REAL sliced functions.
test('image -> typing -> image frames never collide on one session, and mouse never moves the keystroke counter', () => {
  const writeLifecyclePty = loadWriteLifecyclePty();
  const writeInputWithEchoTracking = loadWriteInputWithEchoTracking();
  const session = { id: 's-collide', ptyProcess: { write: () => true } };

  // An image paste uses the ordinary allocator (the third-arg form _deliverImageDraftAttempt calls).
  const image1 = writeLifecyclePty(session, '\u001b[200~/tmp/ctm-draft-a1-r1.png\u001b[201~', 'image-input');
  assert.equal(image1.posted, true);
  assert.equal(session._inputEchoSequence, undefined, 'an image paste is not a keystroke');

  // A real keystroke allocates from the same shared maximum and moves the keystroke counter.
  const typing = writeInputWithEchoTracking(session, 'a', 'input');
  assert.equal(typing.inputSeq, image1.inputSeq + 1, 'typing allocates from the shared maximum');
  assert.equal(session._inputEchoSequence, typing.inputSeq);

  // A mouse report consumes the shared sequence but must not move the keystroke counter.
  const mouse = writeLifecyclePty(session, '\u001b[<0;10;10M', 'input');
  assert.equal(mouse.inputSeq, typing.inputSeq + 1);
  assert.equal(session._inputEchoSequence, typing.inputSeq, 'a pure mouse report never advances keystroke seq');

  // A second image paste continues the same sequence: three distinct frames, no reuse.
  const image2 = writeLifecyclePty(session, '\u001b[200~/tmp/ctm-draft-a2-r1.png\u001b[201~', 'image-input');
  assert.equal(image2.inputSeq, mouse.inputSeq + 1);
  assert.equal(new Set([image1.inputSeq, typing.inputSeq, mouse.inputSeq, image2.inputSeq]).size, 4);
});

// --- a pure mouse report is not a keystroke -----------------------------------------------
// A pure mouse report is never a keystroke to the server: it is written to the PTY through
// the SAME funnel (_writeLifecyclePty, so it still stamps _lastMouseInputAt and samples
// wheel-rtt-sampler.onInput -- both proven with the REAL sliced _writeLifecyclePty, not a
// stub), but it allocates no inputSeq, posts no note-input, never touches _inputEchoPending,
// and is exempt from the 10 ms identical-input dedup. Same slice-eval convention as
// the settle-gap and mouse-recency blocks above.
function loadWriteInputWithEchoTracking({ Date: fakeDate, wheelRttOnInput = () => {}, noteInputEchoSequence = () => {} } = {}) {
  const echoSrc = bodyBetween(
    'function _writeInputWithEchoTracking(session, data, source = \'input\', trace = {}) {',
    '\nfunction _recordInputEchoFromFrame(',
  );
  const writeLifecyclePty = loadWriteLifecyclePty({ Date: fakeDate, _wheelRttSampler: { onInput: wheelRttOnInput } });
  const factory = new Function(
    '_typingInteractionTracingEnabled', '_writeLifecyclePty', '_noteInputEchoSequence', 'isPureMouseReportInput', 'Date',
    `${echoSrc}\n; return _writeInputWithEchoTracking;`,
  );
  return factory(false, writeLifecyclePty, noteInputEchoSequence, isPureMouseReportInput, fakeDate || global.Date);
}

test('a pure mouse report bypasses inputSeq/note-input/echo-pending but still reaches the PTY, stamps _lastMouseInputAt, and samples wheel-rtt-sampler', () => {
  const NOW = 8_000_000;
  let ptyWriteCalledWith = null;
  let noteInputCalls = 0;
  let onInputCalls = 0;
  const writeInputWithEchoTracking = loadWriteInputWithEchoTracking({
    Date: fakeClock(NOW),
    wheelRttOnInput: () => { onInputCalls += 1; },
    noteInputEchoSequence: () => { noteInputCalls += 1; },
  });
  const session = {
    id: 's1',
    ptyProcess: { write: (v) => { ptyWriteCalledWith = v; } },
    _inputEchoSequence: 7,
  };
  const data = '\x1b[<64;12;3M';
  const written = writeInputWithEchoTracking(session, data, 'input');
  assert.strictEqual(written.posted, true);
  assert.strictEqual(session._inputEchoSequence, 7, 'inputSeq must not advance for a mouse report');
  assert.strictEqual(noteInputCalls, 0, 'no note-input posted for a mouse report');
  assert.strictEqual(session._inputEchoPending, undefined, '_inputEchoPending must stay untouched');
  assert.strictEqual(ptyWriteCalledWith, data, 'the PTY must receive the raw bytes');
  assert.strictEqual(session._lastMouseInputAt, NOW, '_lastMouseInputAt must advance');
  assert.strictEqual(session._lastRawInputPtyWriteAt, undefined, 'the keystroke-only settle-gap stamp must not move for a mouse report');
  assert.strictEqual(onInputCalls, 1, 'wheel-rtt-sampler.onInput must observe the write');
});

// _noteInputEchoSequence
// (the echo barrier) no longer fires synchronously inside _writeInputWithEchoTracking --
// it moves to _onHostInputAck, called once the host's 'input-ack' frame proves the syscall
// returned (out of this function's slice). `noteInputCalls` is pinned at 0 for BOTH a
// keystroke and a mouse report here; the keystroke case is proven end-to-end (ack ->
// _noteInputEchoSequence) in tests-integration/pool-input-ack.test.js.
test('control: a real keystroke still allocates inputSeq and stamps the "posted" settle-gap fact only up to host-posted', () => {
  const NOW = 8_000_000;
  let noteInputCalls = 0;
  const writeInputWithEchoTracking = loadWriteInputWithEchoTracking({
    Date: fakeClock(NOW),
    noteInputEchoSequence: () => { noteInputCalls += 1; },
  });
  const session = { id: 's1', ptyProcess: { write: () => {} }, _inputEchoSequence: 7 };
  const written = writeInputWithEchoTracking(session, 'a', 'input');
  assert.strictEqual(written.posted, true);
  assert.strictEqual(session._inputEchoSequence, 8, 'a keystroke must still advance inputSeq');
  assert.strictEqual(noteInputCalls, 0, 'the echo barrier no longer fires synchronously -- that is _onHostInputAck\'s job');
  assert.strictEqual(session._lastNonMouseInputAt, NOW);
  assert.strictEqual(session._lastRawInputPtyWriteAt, undefined, 'the settle-gap stamp now only moves on a written ack, not on post');
  assert.strictEqual(session._inputEchoPending, undefined, 'posting must not create delivered echo evidence');
  assert.equal(session._pendingTypingWriteSeqs.has(written.inputSeq), true, 'the posted typing frame retains only correlation');
});

test('meta (abuse): 500 identical SGR wheel reports through _writeInputWithEchoTracking all reach the PTY, none post note-input, inputSeq never advances', () => {
  const NOW = 8_000_000;
  let ptyWrites = 0;
  let noteInputCalls = 0;
  const writeInputWithEchoTracking = loadWriteInputWithEchoTracking({
    Date: fakeClock(NOW),
    noteInputEchoSequence: () => { noteInputCalls += 1; },
  });
  const session = { id: 's1', ptyProcess: { write: () => { ptyWrites += 1; } }, _inputEchoSequence: 0 };
  const data = '\x1b[<64;12;3M';
  for (let i = 0; i < 500; i += 1) {
    const written = writeInputWithEchoTracking(session, data, 'input');
    assert.strictEqual(written.posted, true);
  }
  assert.strictEqual(ptyWrites, 500);
  assert.strictEqual(noteInputCalls, 0);
  assert.strictEqual(session._inputEchoSequence, 0, 'inputSeq must never advance across the flood');
});

// The identical-input dedup at server.js (`msg.type === 'input'` handler) must
// exempt pure mouse reports. Sliced verbatim (equality-pinned, so a future edit to the guard
// fails loudly here) and then exercised behaviourally against a burst of identical inputs.
test('two identical SGR wheel reports 3 ms apart both reach the PTY; a real identical keystroke burst still dedups', () => {
  const guardStart = server.indexOf('if (!singlePrintableInput && !isPureMouseReportInput(inputData) && msg.data === session._lastInputData');
  assert.notEqual(guardStart, -1, 'the dedup guard must exempt isPureMouseReportInput');
  const guardExpr = '!singlePrintableInput && !isPureMouseReportInput(inputData) && msg.data === session._lastInputData && (now - session._lastInputTs) < 10';
  const evalGuard = new Function('singlePrintableInput', 'isPureMouseReportInput', 'inputData', 'msg', 'session', 'now',
    `return (${guardExpr});`);

  function simulateWrite(session, data, now) {
    const singlePrintableInput = data.length === 1 && data >= ' ' && data !== '\x7f';
    const isDedup = evalGuard(singlePrintableInput, isPureMouseReportInput, data, { data }, session, now);
    if (isDedup) return false; // dropped by the dedup guard, never reaches the PTY
    session._lastInputData = data;
    session._lastInputTs = now;
    return true; // written
  }

  const keySession = { _lastInputData: undefined, _lastInputTs: 0 };
  let keyWrites = 0;
  if (simulateWrite(keySession, 'ab', 0)) keyWrites += 1;
  if (simulateWrite(keySession, 'ab', 3)) keyWrites += 1;
  assert.equal(keyWrites, 1, 'an identical non-mouse, non-single-char input within 10ms still dedups (unchanged)');

  const mouseSession = { _lastInputData: undefined, _lastInputTs: 0 };
  const mouseData = '\x1b[<64;12;3M';
  let mouseWrites = 0;
  if (simulateWrite(mouseSession, mouseData, 0)) mouseWrites += 1;
  if (simulateWrite(mouseSession, mouseData, 3)) mouseWrites += 1;
  assert.equal(mouseWrites, 2, 'two identical SGR wheel reports 3ms apart must both be written');

  const floodSession = { _lastInputData: undefined, _lastInputTs: 0 };
  let floodWrites = 0;
  for (let i = 0; i < 500; i += 1) {
    if (simulateWrite(floodSession, mouseData, i)) floodWrites += 1;
  }
  assert.equal(floodWrites, 500, '500 identical mouse reports must all be written, none deduped');
});

test('a rejected resume-prompt request is recorded as a session diagnostic, not telemetry only', () => {
  const start = server.indexOf('function _resumePromptRejected(');
  const end = server.indexOf('\nfunction ', start + 10);
  assert.ok(start >= 0 && end > start);
  const body = server.slice(start, end);
  assert.match(body, /recordSessionDiagnostic\(/);
  assert.match(body, /'resume-prompt-rejected'/);
});

// CTM's OWN submissions
// (AUTOMATED_SOURCES) carry a newline, so before this every program update cleared the owner's wait. The
// source travels submission -> writeRemoteTerminalInput -> handleInput options -> the prepared-input gate.
const terminalInputPreparedSource = fs.readFileSync(path.join(root, 'lib', 'terminal-input-prepared.js'), 'utf8');
const remoteSubmissionSource = fs.readFileSync(path.join(root, 'lib', 'api', 'remote-sessions', 'parts', '01-functions.js'), 'utf8');
const terminalInputPrepared = require('../lib/terminal-input-prepared');

test('a program-events submission reaches handleInput with its automated source; an owner send carries ""', async () => {
  const seen = [];
  const handleInput = (ws, msg, options) => { seen.push(options.automatedSource); return { durableInputPhase: 'delivered' }; };
  const base = { handleInput, request: {}, message: { id: 's', data: 'x\r' }, isTerminalTargetCurrent: () => true, isTerminalAttemptCurrent: () => true };
  await remoteTerminalTarget.writeRemoteTerminalInput({ ...base, automatedSource: 'program-events' });
  await remoteTerminalTarget.writeRemoteTerminalInput(base);
  assert.deepEqual(seen, ['program-events', '']);
  assert.match(remoteSubmissionSource, /automatedSource: AUTOMATED_SOURCES\.includes\(options\.source\) \? options\.source : '',/);
  assert.match(remoteSubmissionSource, /require\('\.\.\/\.\.\/\.\.\/automated-submission-index'\)/);
});

test('the shipped gate skips the wait for an automated source, and CTM_AUTOMATED_INPUT_KEEPS_WAIT=0 restores today', () => {
  const gate = terminalInputPreparedSource.match(/const resolvesWaiting = [^\n]*/)[0];
  const run = (automatedSource, keepsWait, mayResolve) => vm.runInNewContext(`${gate}\nresolvesWaiting;`, {
    automatedInputKeepsWait: () => keepsWait, options: { automatedSource },
    _deps: { _inputMayResolveWaiting: () => mayResolve }, msg: { data: 'x\r' }, session: {},
  });
  assert.equal(run('program-events', true, true), false, 'an automated submission never resolves the wait');
  assert.equal(run('', true, true), true, 'an owner keystroke still resolves it');
  assert.equal(run('program-events', false, true), true, 'CTM_AUTOMATED_INPUT_KEEPS_WAIT=0 restores today');
  assert.equal(terminalInputPrepared.automatedInputKeepsWait({ CTM_AUTOMATED_INPUT_KEEPS_WAIT: '0' }), false);
  assert.equal(terminalInputPrepared.automatedInputKeepsWait({}), true);
  // The false resolvesWaiting is what skips the field clearing: that block must stay behind the gate.
  assert.match(terminalInputPreparedSource, /if \(resolvesWaiting\) \{\n\s*_deps\._clearTerminalInputEchoSuppression\(session\);\n\s*session\.lastActivity = now;\n\s*session\._waitingForInput = false;/);
});
