'use strict';

// A queued grid-transition claim
// gets one bounded 5s wait for stream-quiet via
// _scheduleGeometryFocusClaim. If a running agent turn keeps repainting faster than
// realQuietMs, the replay found the stream STILL busy and used to re-queue for another
// 5s forever -- input stayed locked indefinitely. The fix: the replay escalates and
// commits the grid transition anyway instead of re-queueing. These are structural
// wiring assertions on server.js source (handleTerminalGeometryClaimV2 is too entangled
// for a unit harness -- see tests/terminal-activation-v2-wiring.test.js for the same
// idiom), plus a pure-logic test of the underlying geometryClaimCommitDecision escalation
// semantics exported from lib/terminal-geometry-claim.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { geometryClaimCommitDecision } = require('../lib/terminal-geometry-claim');

const root = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// Geometry authority is intentionally independent from the temporary V2
// transport wrapper. The scheduler/resume call sites stay in server.js.
const geometryAuthority = fs.readFileSync(path.join(root, 'lib', 'session-geometry-authority-handler.js'), 'utf8');

function block(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  assert.ok(start >= 0, `missing start anchor: ${startAnchor}`);
  assert.ok(end > start, `missing end anchor: ${endAnchor}`);
  return source.slice(start, end);
}

test('the queued-claim replay branch marks its replay as queuedReplay', () => {
  const scheduler = block(
    server,
    'function _scheduleGeometryFocusClaim',
    'function _resumeQueuedGeometryClaimOnOutputQuiet',
  );
  assert.match(
    scheduler,
    /handleSessionGeometryClaim\(\s*next\.ws,\s*next\.geometryClaimV2Message,\s*\{\s*queuedReplay:\s*next\.waitForStreamQuiet === true,?\s*\}\s*\)/,
    'the 5s replay timer must tell the neutral geometry handler whether this claim was already queued once for stream-quiet',
  );
});

test('the output-quiet resume path never marks its replay as an escalation candidate', () => {
  const resume = block(
    server,
    'function _resumeQueuedGeometryClaimOnOutputQuiet',
    'function _claimGeometryFocus(',
  );
  assert.doesNotMatch(
    resume,
    /queuedReplay:\s*true/,
    'a replay driven by genuine output-quiet is the normal path and must not escalate',
  );
});

test('the commit-decision call site ORs the bounded escalation into allowStreamingGridCommit', () => {
  const handler = block(
    geometryAuthority,
    'function handleSessionGeometryClaim(ws, msg, replayOpts = {})',
    '_recordTerminalGeometryClaimDiagnostic(session, sessionId, ws.clientId,',
  );
  assert.match(
    handler,
    /const queuedReplay = replayOpts\?\.queuedReplay === true;/,
    'handleSessionGeometryClaim must read the queuedReplay flag from its replay options',
  );
  assert.match(
    handler,
    /allowStreamingGridCommit:\s*streamingGridCommitSafe\s*\|\|\s*\(queuedReplay\s*&&\s*CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED\)/,
    'a queued replay still finding the stream busy must be allowed to commit instead of re-queueing forever',
  );
});

test('the queued-grid-commit escalation flag is default-ON in source', () => {
  assert.match(
    server,
    /const CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED = process\.env\.CTM_QUEUED_GRID_COMMIT_ESCALATE !== '0';/,
    'the escalation flag must default ON in source (env var only opts OUT via "0"), never gated behind a plist/.env default',
  );
});

test('an escalated commit records a diagnostic event distinguishing it from a clean commit', () => {
  const handler = block(
    geometryAuthority,
    'function handleSessionGeometryClaim(ws, msg, replayOpts = {})',
    '_recordTerminalGeometryClaimDiagnostic(session, sessionId, ws.clientId,',
  );
  assert.match(
    handler,
    /queuedReplay && commitDecision\.reason === 'streaming-grid-transition-safe'/,
    'the diagnostic must fire only when this specific commit was an escalated queued replay',
  );
  assert.match(
    handler,
    /recordSessionDiagnostic\(sessionId, 'terminal-geometry-queued-claim-escalated'/,
  );
});

test('geometryClaimCommitDecision: identical grid-mismatch/streaming facts queue when escalation is off and commit when escalation is on', () => {
  const facts = {
    targetCols: 120, targetRows: 40,
    ptyCols: 80, ptyRows: 24,
    hasPty: true,
    outputInFlight: true,
  };

  const queued = geometryClaimCommitDecision({ ...facts, allowStreamingGridCommit: false });
  assert.deepEqual(queued, { action: 'wait-for-stream-quiet', reason: 'streaming-grid-transition-queued' });

  const escalated = geometryClaimCommitDecision({ ...facts, allowStreamingGridCommit: true });
  assert.deepEqual(escalated, { action: 'apply-grid-before-commit', reason: 'streaming-grid-transition-safe' });
});
