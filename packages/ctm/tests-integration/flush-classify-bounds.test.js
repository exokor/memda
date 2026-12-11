'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CLASSIFY_TAIL_BYTES,
  OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
  createFlushCoalesceMemo,
  splitUtf8ByBytes,
  summarizeTerminalControlMarkersIncremental,
  summarizeTerminalControlMarkers,
  terminalOutputBatchSize,
} = require('../lib/terminal-output-flush');
const { coalesceSyncFrames } = require('../lib/coalesce-sync-frames');
const redrawMarkers = require('../lib/flush-redraw-markers');
const { stripAnsi } = require('../workers/state-detectors/base');
let outputClassifier = {};
try {
  outputClassifier = require('../lib/terminal-output-classifier');
} catch {}

const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';
const createRuntimeSource = [
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'attachment.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8'),
  // The exit snapshots (the approval-transition clean-snapshot scheduler and
  // the two pre-exit snapshots) moved VERBATIM into response-exit-snapshots.js — append it so the
  // source pins below count the same bodies they did before the move.
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response-exit-snapshots.js'), 'utf8'),
].join('\n');
// apiAttachSession's live-output wiring (the bounded flush scheduler it builds and its
// per-flush classification carry) moved VERBATIM out of server.js into lib/api/session-attach.js.
// Append that module with its `_deps.` seam prefix stripped so the wiring pins below count the same
// production call sites they did before the move.
const sessionAttachSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8')
  .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');
// _handleInputPrepared (the CTM_CLASSIFY_TAIL_BOUND self-adapt call) moved VERBATIM out of
// server.js into lib/terminal-input-prepared.js; append it the same way.
const terminalInputPreparedSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
  .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');
const serverAndCreateRuntimeSource = `${require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${createRuntimeSource}\n${sessionAttachSource}\n${terminalInputPreparedSource}`;

const RECORDED_STYLE_BURSTS = [
  `${SYNC_ON}\x1b[2J\x1b[HWorking (12s - esc to interrupt)${SYNC_OFF}`,
  `${SYNC_ON}\x1b[44;1H\x1b[K› $deep\n[Skill] Press enter to insert${SYNC_OFF}`,
  `plain stdout\n${'x'.repeat(4096)}\ncomplete`,
  `\x1b[12A\x1b[4C\x1b[KClaude Code\nCrunching${SYNC_OFF}`,
  `${SYNC_ON}\x1b[2Jold frame${SYNC_OFF}${SYNC_ON}\x1b[Hnew frame${SYNC_OFF}`,
];

function legacyControlVerdicts(raw) {
  return {
    syncAny: raw.includes('\x1b[?2026'),
    syncOn: raw.includes(SYNC_ON),
    syncOff: raw.includes(SYNC_OFF),
    codexCursor: /\x1b\[[0-9;?]*[HJfK]/.test(raw),
    claudeCursor: /\x1b\[[0-9;?]*[ACHJKf]/.test(raw),
    erase2J: raw.includes('\x1b[2J'),
    erase3J: raw.includes('\x1b[3J'),
    cursorHome: /\x1b\[[0-9;?]*H/.test(raw),
  };
}

test('exact control summaries preserve full-batch marker verdicts', () => {
  const farPrefix = `\x1b[?2026h\x1b[2J\x1b[99;2H${'z'.repeat(256 * 1024)}`;
  const incompleteCsi = [
    '\x1b[',
    '\x1b[2',
    '\x1b[12;',
    '\x1b[?',
    'prefix\x1b[999;2',
    '\x1b[\x1b[2J',
  ];
  for (const raw of [...RECORDED_STYLE_BURSTS, farPrefix, ...incompleteCsi]) {
    assert.deepEqual(summarizeTerminalControlMarkers(raw), legacyControlVerdicts(raw));
  }
});

test('marker summary scans no segment above 64KB and preserves exact verdicts', () => {
  const raw = `\x1b[?2026h\x1b[2J${'x'.repeat(512 * 1024)}\x1b[44;2H\x1b[?2026l`;
  const segmentBytes = [];
  const actual = summarizeTerminalControlMarkersIncremental(raw, {
    onSegment(segment) {
      segmentBytes.push(Buffer.byteLength(segment, 'utf8'));
    },
  });
  assert.deepEqual(actual, legacyControlVerdicts(raw));
  assert.ok(segmentBytes.length > 1);
  assert.ok(Math.max(...segmentBytes) <= CLASSIFY_TAIL_BYTES);
});

test('torn ANSI and UTF-8 chunk boundaries retain exact legacy marker parity', () => {
  const splitAnsi = [
    ['before\x1b', '[2Jafter'],
    ['before\x1b[', '2Jafter'],
    ['before\x1b[12;', '4Hafter'],
    ['🙂\x1b[?20', '26h界', '\x1b[?2026', 'l'],
  ];
  for (const pieces of splitAnsi) {
    let accumulated = '';
    for (const piece of pieces) {
      accumulated += piece;
      assert.deepEqual(
        summarizeTerminalControlMarkers(accumulated),
        legacyControlVerdicts(accumulated),
      );
    }
  }

  const boundaryCorpus = `${'a'.repeat(5)}🙂\x1b[2J界\x1b[12;4H終`;
  for (const chunk of splitUtf8ByBytes(boundaryCorpus, 7)) {
    assert.doesNotMatch(chunk, /\uFFFD/);
    assert.deepEqual(summarizeTerminalControlMarkers(chunk), legacyControlVerdicts(chunk));
  }
});

test('cap-split control sequences preserve marker parity across actual flushes', () => {
  assert.equal(typeof outputClassifier.classifyTerminalControlChunk, 'function');
  const cap = 16;
  const firstPlan = require('../lib/terminal-output-flush').planCappedOutputAppend(
    'x'.repeat(cap - 1),
    '\x1b',
    cap,
    cap - 1,
  );
  const secondPlan = require('../lib/terminal-output-flush').planCappedOutputAppend(
    firstPlan.pending,
    `[2J${'y'.repeat(cap - 3)}`,
    cap,
    firstPlan.pendingBytes,
  );
  const actualParts = [...firstPlan.flushes, ...secondPlan.flushes, secondPlan.pending].filter(Boolean);
  assert.ok(actualParts.length >= 2);
  assert.ok(actualParts.every(part => Buffer.byteLength(part, 'utf8') <= cap));
  assert.ok(actualParts.some(part => part.endsWith('\x1b')));
  assert.ok(actualParts.some(part => part.startsWith('[2J')));

  let carry = '';
  let combined = legacyControlVerdicts('');
  for (const part of actualParts) {
    const result = outputClassifier.classifyTerminalControlChunk(part, carry);
    carry = result.carry;
    for (const key of Object.keys(combined)) combined[key] ||= result.summary[key];
  }
  assert.deepEqual(combined, legacyControlVerdicts(actualParts.join('')));
  assert.equal(combined.erase2J, true);
});

test('classifier carry bounds incomplete OSC and control-string suffixes', () => {
  assert.equal(typeof outputClassifier.incompleteTerminalControlSuffix, 'function');
  assert.equal(
    outputClassifier.incompleteTerminalControlSuffix('prefix\x1b]window title\x1b'),
    '\x1b]window title\x1b',
  );
  assert.equal(
    outputClassifier.incompleteTerminalControlSuffix('prefix\x1bPpayload'),
    '\x1bPpayload',
  );
  const bounded = outputClassifier.incompleteTerminalControlSuffix(
    `prefix\x1b]${'🙂'.repeat(100)}`,
    31,
  );
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 31);
  assert.doesNotMatch(bounded, /\uFFFD/);
});

test('classifier carry advances through suppressed output and clears at a clean snapshot', () => {
  assert.equal(typeof outputClassifier.createTerminalClassifierCarry, 'function');
  const classifier = outputClassifier.createTerminalClassifierCarry();

  const partial = classifier.advance('\x1b[2');
  assert.equal(partial.summary.erase2J, false);
  assert.equal(classifier.carry, '\x1b[2');

  const suppressed = classifier.advance('J\x1b[');
  assert.equal(suppressed.summary.erase2J, true);
  assert.equal(classifier.carry, '\x1b[');

  classifier.reset();
  const later = classifier.advance('2J plain output');
  assert.equal(later.summary.erase2J, false);
  assert.equal(later.summary.codexCursor, false);
  assert.equal(classifier.carry, '');

  const source = createRuntimeSource;
  const flushStart = source.indexOf('function flushOutput()');
  const flushEnd = source.indexOf('const processPtyData', flushStart);
  const flush = source.slice(flushStart, flushEnd);
  const advanceIndex = flush.indexOf('_terminalClassifierCarry.advance(batch)');
  assert.ok(advanceIndex !== -1);
  assert.ok(
    advanceIndex < flush.indexOf('session._approvalTransitionUntil'),
    'carry must advance before approval-transition suppression returns',
  );
  const snapshotStart = source.indexOf('function _sendCleanSnapshot');
  const snapshotEnd = source.indexOf('function _scheduleApprovalTransitionCleanSnapshot', snapshotStart);
  assert.match(source.slice(snapshotStart, snapshotEnd), /_terminalClassifierCarry\.reset\(\)/);
});

test('hold backstops force authoritative state-sync delivery instead of discarding', () => {
  const source = createRuntimeSource;
  const semanticStart = source.indexOf('function _flushCodexComposerSemanticHold()');
  const semanticEnd = source.indexOf('function _releaseSupersededCodexComposerSemanticHold(', semanticStart);
  const interactiveStart = source.indexOf('function _flushInteractiveSyncFrameBuffer()');
  const interactiveEnd = source.indexOf('function _armInteractiveSyncFrameTimer', interactiveStart);
  assert.match(source.slice(semanticStart, semanticEnd), /_releaseHeldOutputState\([^)]*codex-composer-semantic-hold/);
  assert.match(source.slice(interactiveStart, interactiveEnd), /_releaseHeldOutputState\([^)]*interactive-sync-frame/);
});

test('approval transition snapshot deadline is armed once and never reset by streaming output', () => {
  const source = createRuntimeSource;
  const start = source.indexOf('function _scheduleApprovalTransitionCleanSnapshot');
  const end = source.indexOf('function _sendApprovalTransitionSnapshotBeforeExit', start);
  const body = source.slice(start, end);
  assert.match(body, /if \(runtime\.session\._approvalTransitionSnapshotTimer\) return/);
  assert.doesNotMatch(body, /_clearApprovalTransitionSnapshotTimer\(\)/);
});

test('CTM_CLASSIFY_TAIL_BOUND=0 preserves character-length hot work without byteLength', () => {
  let byteLengthCalls = 0;
  const measure = value => {
    byteLengthCalls += 1;
    return Buffer.byteLength(value, 'utf8');
  };
  assert.equal(terminalOutputBatchSize('🙂', false, measure), 2);
  assert.equal(byteLengthCalls, 0);
  assert.equal(terminalOutputBatchSize('🙂', true, measure), 4);
  assert.equal(byteLengthCalls, 1);
});

test('memoizes identical coalesce inputs per flush without reusing transformed inputs', () => {
  let calls = 0;
  const memoized = createFlushCoalesceMemo((input) => {
    calls += 1;
    return coalesceSyncFrames(input);
  });
  const original = `${SYNC_ON}partial${SYNC_OFF}${SYNC_ON}\x1b[2Jlatest${SYNC_OFF}`;
  const transformed = `${original}\nrestyled`;

  const first = memoized(original);
  assert.equal(memoized(original), first);
  assert.equal(first, coalesceSyncFrames(original));
  assert.equal(memoized(transformed), coalesceSyncFrames(transformed));
  assert.equal(memoized(transformed), coalesceSyncFrames(transformed));
  assert.equal(calls, 2, 'each distinct pre/post transform is scanned once per flush');
});

test('bounds each classifier sample for a 2MB Codex burst and preserves fixture verdicts', () => {
  const visible = `${SYNC_ON}\x1b[2J\x1b[HWorking (9s - esc to interrupt)${SYNC_OFF}`;
  const burst = `${'x'.repeat(2 * 1024 * 1024 - visible.length)}${visible}`;
  const chunks = [];
  for (let offset = 0; offset < burst.length; offset += OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES) {
    chunks.push(burst.slice(offset, offset + OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES));
  }
  let codexVerdict = false;
  for (const chunk of chunks) {
    // Bounds the WORK of a single classifier sample, not its clock time: the incremental
    // scanner may only ever hand out <= CLASSIFY_TAIL_BYTES per segment, so a 2MB burst is
    // classified as ceil(bytes / cap) bounded segments. The former `cpuMs <= 50` verdict was a
    // CPU-time budget -- the same work can miss it on a loaded host (no timing verdicts in
    // the gate), and a bench belongs in tests-slow/, not here.
    const segmentBytes = [];
    const summary = summarizeTerminalControlMarkersIncremental(chunk, {
      onSegment: (segment) => { segmentBytes.push(Buffer.byteLength(segment, 'utf8')); },
    });
    const text = redrawMarkers.markerTailText(chunk, stripAnsi, CLASSIFY_TAIL_BYTES);
    codexVerdict ||= summary.syncOn && redrawMarkers.hasCodexSyncTuiMarkers(text);
    assert.ok(text.length <= CLASSIFY_TAIL_BYTES);
    assert.ok(segmentBytes.length >= 1, 'every burst chunk is still classified');
    assert.ok(Math.max(...segmentBytes) <= CLASSIFY_TAIL_BYTES,
      `largest classifier segment scanned ${Math.max(...segmentBytes)} bytes (cap ${CLASSIFY_TAIL_BYTES})`);
  }
  assert.equal(codexVerdict, true);

  for (const fixture of RECORDED_STYLE_BURSTS) {
    assert.deepEqual(summarizeTerminalControlMarkers(fixture), legacyControlVerdicts(fixture));
    const boundedText = redrawMarkers.markerTailText(fixture, stripAnsi, CLASSIFY_TAIL_BYTES);
    const legacyText = redrawMarkers.markerTailText(fixture, stripAnsi, 0);
    assert.equal(
      redrawMarkers.hasCodexSkillRedrawMarkers(boundedText),
      redrawMarkers.hasCodexSkillRedrawMarkers(legacyText),
    );
    assert.equal(
      redrawMarkers.hasCodexSyncTuiMarkers(boundedText),
      redrawMarkers.hasCodexSyncTuiMarkers(legacyText),
    );
    assert.equal(
      redrawMarkers.hasClaudeTuiMarkers(boundedText),
      redrawMarkers.hasClaudeTuiMarkers(legacyText),
    );
  }
});

test('server wires byte caps and per-flush memoization into the live output path', () => {
  const source = serverAndCreateRuntimeSource;
  assert.match(source, /createFlushCoalesceMemo\(runtime\.coalesceSyncFrames\)/);
  assert.match(source, /planCappedOutputAppend\(runtime\.outputBuf, cleanData, byteCap, runtime\.outputBufBytes\)/);
  assert.match(source, /runtime\._terminalClassifierCarry = createTerminalClassifierCarry\(\)/);
  assert.match(source, /runtime\._terminalClassifierCarry\.advance\(batch\)/);
  assert.match(source, /OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES/);
  assert.match(source, /OUTPUT_FLUSH_MAX_BYTES/);
  assert.doesNotMatch(source, /for \(const flushBatch of appendPlan\.flushes\)/);
  assert.equal((source.match(/createBoundedFlushScheduler\(/g) || []).length, 2);
  assert.match(source, /runtime\.OUTPUT_BULK_FAST_PATH_BYTES = 64 \* 1024/);
  assert.match(source, /classifierControl\.summary/);
});

test('CTM_CLASSIFY_TAIL_BOUND=0 is represented by an explicit legacy branch', () => {
  const source = serverAndCreateRuntimeSource;
  assert.match(source, /CTM_CLASSIFY_TAIL_BOUND/);
  assert.match(source, /process\.env\.CTM_CLASSIFY_TAIL_BOUND\s*!==\s*'0'/);
  assert.match(source, /if \(!runtime\.CTM_CLASSIFY_TAIL_BOUND\)[\s\S]{0,500}raw\.includes\('\\x1b\[\?2026'\)/);
  assert.match(source, /runtime\.CTM_CLASSIFY_TAIL_BOUND\s*\?\s*createFlushCoalesceMemo\(runtime\.coalesceSyncFrames\)\s*:\s*null/);
  assert.match(
    source,
    /runtime\.CTM_CLASSIFY_TAIL_BOUND\s*\?\s*terminalOutputBatchSize\(batch,\s*true\)\s*:\s*batch\.length/,
  );
  assert.match(
    source,
    /const commonFrameEncoded = prepareFrameFanoutEncoding\(commonFrameV1,\s*CTM_CLASSIFY_TAIL_BOUND\)/,
  );
  assert.match(source, /prepareFrameFanoutEncoding\(payload,\s*CTM_CLASSIFY_TAIL_BOUND\)/);
  assert.match(source, /runInputSelfAdaptActions\(\{[\s\S]{0,300}optimized:\s*CTM_CLASSIFY_TAIL_BOUND/);
});
