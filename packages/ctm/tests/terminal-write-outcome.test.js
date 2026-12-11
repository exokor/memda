'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const Outcome = require('../public/js/terminal-write-outcome');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionBlock(name, nextName) {
  const start = html.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  const end = nextName ? html.indexOf(`function ${nextName}(`, start) : -1;
  return html.slice(start, end > start ? end : start + 12000);
}

test('only a parsed current-generation write can advance application truth', () => {
  assert.equal(Outcome.shouldApply({ status: 'parsed', generation: 4 }, 4), true);
  assert.equal(Outcome.shouldApply({ status: 'timed_out', generation: 4 }, 4), false);
  assert.equal(Outcome.shouldApply({ status: 'canceled', generation: 4 }, 4), false);
  assert.equal(Outcome.shouldApply({ status: 'parsed', generation: 3 }, 4), false);
});

test('timeout decision fences the generation and requests authoritative recovery', () => {
  assert.deepEqual(Outcome.timeoutDecision(7), {
    nextGeneration: 8,
    requiresAuthoritativeRecovery: true,
    stopChunkSequence: true,
  });
});

// applyTimeout's `requestKeyframe` parameter is restored -- the client
// abandoned writes of generation N and needs the authoritative viewport back, a fact only the
// client knows, not an inference about the server. It takes
// (session, source, writeGeneration, requestKeyframe, armWatchdog) again, requests a keyframe
// (reason 'terminal-write-timeout') before arming the watchdog. The deleted force-keyframe flag
// stays deleted.
test('applyTimeout records the diagnostic, requests a keyframe, then arms the watchdog', () => {
  const calls = [];
  const session = { writer: { _writeGeneration: 3 }, _id: 'sess-1' };
  const applied = Outcome.applyTimeout(
    session,
    'terminal-write',
    3,
    (id, opts) => calls.push({ fn: 'requestKeyframe', id, opts }),
    (id, s) => calls.push({ fn: 'armWatchdog', id, s }),
  );
  assert.equal(applied, true);
  assert.equal(session._needsAuthoritativeSnapshot, true);
  assert.ok(session._terminalWriteTimedOutAt > 0);
  assert.equal(session._terminalWriteTimedOutSource, 'terminal-write');
  assert.deepEqual(calls, [
    { fn: 'requestKeyframe', id: 'sess-1', opts: { reason: 'terminal-write-timeout' } },
    { fn: 'armWatchdog', id: 'sess-1', s: session },
  ]);
  assert.equal(session._stateSyncForceNextKeyframe, undefined, 'the deleted force-keyframe flag is never set');
  assert.equal(Outcome.applyTimeout.length, 5, 'signature is (session, source, writeGeneration, requestKeyframe, armWatchdog)');
});

test('generic writer credits flow and mutation only inside the parsed-current branch', () => {
  const source = functionBlock('_terminalRawWriteTracked', '_terminalWriteTrackedAsync');
  assert.match(source, /TerminalWriteOutcome[.]statusApplies[(]\s*status,\s*writeGeneration,\s*s[.]writer[.]_writeGeneration,?\s*[)]/);
  const guarded = source.slice(source.indexOf('if (applied)'));
  assert.match(guarded, /controller\.noteMutationApplied/);
  assert.match(guarded, /_flowNoteApplied/);
  assert.doesNotMatch(source.slice(0, source.indexOf('if (applied)')), /_flowNoteApplied/);
  assert.match(source, /TerminalWriteOutcome[.]applyTimeout[(]\s*s,\s*source,\s*writeGeneration/);
});

// Fixes: the raw-projection-unavailable heal stays deleted, and the
// terminal-write-timeout keyframe request is restored -- a raw writer
// timeout records the TERMINAL_WRITE_TIMEOUT diagnostic via applyTimeout (timed-out-at/source)
// AND asks for a keyframe (the abandoned-write generation is a fact only the client knows).
test('a raw writer timeout records the write-timeout diagnostic and requests a keyframe via _requestStateSyncKeyframe', () => {
  const source = functionBlock('_terminalRawWriteTracked', '_terminalWriteTrackedAsync');
  const timeoutStart = source.indexOf("if (started && status === 'timeout')");
  const timeoutEnd = source.indexOf('if (applied) {', timeoutStart);
  assert.ok(timeoutStart >= 0 && timeoutEnd > timeoutStart, 'started timeout recovery branch missing');
  const timeout = source.slice(timeoutStart, timeoutEnd);
  assert.match(timeout, /TerminalWriteOutcome[.]applyTimeout/);
  assert.doesNotMatch(timeout, /_terminalPresentationIntegration[.]rebuild/);
  assert.match(timeout, /_requestStateSyncKeyframe/);
  assert.doesNotMatch(timeout, /raw-terminal-projection-unavailable/);
  assert.match(timeout, /\(\)\s*=>\s*\{\}/);
});

test('chunked writer stops immediately after a timed-out xterm chunk', () => {
  const source = functionBlock('chunkedWrite', '_scheduleTerminalWriterQueueFlush');
  assert.match(source, /if \(writeStatus === 'timeout'\) \{/);
  const timeoutBranch = source.slice(source.indexOf("if (writeStatus === 'timeout')"));
  assert.match(timeoutBranch, /finishChunking\('chunk-write-timeout'\)/);
  assert.match(timeoutBranch, /return;/);
});
