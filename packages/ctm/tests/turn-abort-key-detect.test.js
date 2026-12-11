// Pins the exact-match-only contract for lib/turn-abort-key-detect.js: only a
// bare ESC or bare Ctrl-C count as a turn-aborting control byte. Everything
// escape-PREFIXED (arrow keys, mouse reports, bracketed paste, ...) and all
// ordinary text must be ignored — that's the guard against DB spam and
// against ever logging user-typed content in a session diagnostic.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyTurnAbortKey, shouldRecordTurnAbortKey } = require('../lib/turn-abort-key-detect');

test('classifyTurnAbortKey: bare ESC is "escape"', () => {
  assert.equal(classifyTurnAbortKey('\x1b'), 'escape');
});

test('classifyTurnAbortKey: bare Ctrl-C is "ctrl-c"', () => {
  assert.equal(classifyTurnAbortKey('\x03'), 'ctrl-c');
});

test('classifyTurnAbortKey: arrow keys (escape-prefixed) are NOT matched', () => {
  assert.equal(classifyTurnAbortKey('\x1b[A'), null); // up
  assert.equal(classifyTurnAbortKey('\x1b[B'), null); // down
  assert.equal(classifyTurnAbortKey('\x1b[C'), null); // right
  assert.equal(classifyTurnAbortKey('\x1b[D'), null); // left
});

test('classifyTurnAbortKey: SGR mouse reports are NOT matched', () => {
  assert.equal(classifyTurnAbortKey('\x1b[<0;1;1M'), null);
  assert.equal(classifyTurnAbortKey('\x1b[<0;1;1m'), null);
});

test('classifyTurnAbortKey: bracketed paste wrapper is NOT matched', () => {
  assert.equal(classifyTurnAbortKey('\x1b[200~pasted text here\x1b[201~'), null);
  // A lone bracketed-paste start/end marker is still a multi-byte sequence, not a bare ESC.
  assert.equal(classifyTurnAbortKey('\x1b[200~'), null);
  assert.equal(classifyTurnAbortKey('\x1b[201~'), null);
});

test('classifyTurnAbortKey: other CSI/OSC/SS3 escape sequences are NOT matched', () => {
  assert.equal(classifyTurnAbortKey('\x1bOP'), null); // SS3 F1
  assert.equal(classifyTurnAbortKey('\x1b]0;title\x07'), null); // OSC set-title
  assert.equal(classifyTurnAbortKey('\x1b[2J'), null); // clear screen
});

test('classifyTurnAbortKey: ordinary text and control bytes other than ESC/Ctrl-C are NOT matched', () => {
  assert.equal(classifyTurnAbortKey('a'), null);
  assert.equal(classifyTurnAbortKey('hello world'), null);
  assert.equal(classifyTurnAbortKey('1'), null);
  assert.equal(classifyTurnAbortKey('\r'), null); // enter
  assert.equal(classifyTurnAbortKey('\x04'), null); // Ctrl-D
  assert.equal(classifyTurnAbortKey('\x7f'), null); // backspace
  assert.equal(classifyTurnAbortKey(''), null);
  assert.equal(classifyTurnAbortKey(undefined), null);
  assert.equal(classifyTurnAbortKey(null), null);
});

test('classifyTurnAbortKey: ESC/Ctrl-C embedded in a longer payload are NOT matched (must be the WHOLE payload)', () => {
  assert.equal(classifyTurnAbortKey('\x1b\x1b'), null);
  assert.equal(classifyTurnAbortKey('\x03\x03'), null);
  assert.equal(classifyTurnAbortKey('a\x1b'), null);
  assert.equal(classifyTurnAbortKey('\x1ba'), null);
});

test('shouldRecordTurnAbortKey: first occurrence in a fresh state records', () => {
  const state = {};
  assert.equal(shouldRecordTurnAbortKey(state, 'escape', 1000), true);
  assert.equal(state.escape, 1000);
});

test('shouldRecordTurnAbortKey: coalesces a burst of the same key within the window', () => {
  const state = {};
  assert.equal(shouldRecordTurnAbortKey(state, 'ctrl-c', 1000, 500), true);
  // Auto-repeat-style presses inside the 500ms window must be dropped.
  assert.equal(shouldRecordTurnAbortKey(state, 'ctrl-c', 1050, 500), false);
  assert.equal(shouldRecordTurnAbortKey(state, 'ctrl-c', 1400, 500), false);
  // Outside the window, it records again.
  assert.equal(shouldRecordTurnAbortKey(state, 'ctrl-c', 1600, 500), true);
});

test('shouldRecordTurnAbortKey: escape and ctrl-c are tracked independently', () => {
  const state = {};
  assert.equal(shouldRecordTurnAbortKey(state, 'escape', 1000, 500), true);
  // A Ctrl-C right after an Esc is a distinct signal and must still record.
  assert.equal(shouldRecordTurnAbortKey(state, 'ctrl-c', 1010, 500), true);
});

test('shouldRecordTurnAbortKey: no state / no key never records', () => {
  assert.equal(shouldRecordTurnAbortKey(null, 'escape', 1000), false);
  assert.equal(shouldRecordTurnAbortKey({}, '', 1000), false);
  assert.equal(shouldRecordTurnAbortKey({}, null, 1000), false);
});

// ---------------------------------------------------------------------------------------
// The
// `input-abort-key` session-diagnostic row (server/parts/01-ws-outbound.js
// `_recordInputAbortKeyDiagnostic`) must carry the session phase (the status ledger's verdict),
// the TUI-mode facts (altScreen/overlay/backtrack), the client key metadata (repeat) and
// the timing (sinceLastInputMs), plus the count of same-key presses the 500 ms window
// coalesced (`coalesced`), and log one line per recorded row.
//
// Harness mirrors tests/geometry-claim-diagnostic-key.test.js: the recorder is loaded
// standalone (no server boot), so every S collaborator it reaches for is installed here.

const S = require('../server/state');

const diagRows = [];
const warnLines = [];
let wsOutbound = null;
let diagOriginals = null;

test.before(() => {
  diagOriginals = {
    coalescer: S._sessionDiagnosticCoalescer,
    sessionDiagnostics: S.sessionDiagnostics,
    diagBatcher: S._diagBatcher,
    reconnectDiagLogger: S._reconnectDiagLogger,
    debug: S.SESSION_DIAGNOSTIC_DEBUG,
    classify: S.classifyTurnAbortKey,
    shouldRecord: S.shouldRecordTurnAbortKey,
    detect: S.detectAgentType,
    consoleWarn: console.warn,
  };
  S._sessionDiagnosticCoalescer = { record: () => false }; // never absorb -- record straight through
  S.sessionDiagnostics = {
    record: (sessionId, event, details) => {
      diagRows.push({ sessionId, event, details });
      return { sessionId, event, details };
    },
  };
  S._diagBatcher = { enqueue: () => {} };
  S._reconnectDiagLogger = { maybeLog: () => {} };
  S.SESSION_DIAGNOSTIC_DEBUG = false;
  const abortDetect = require('../lib/turn-abort-key-detect');
  S.classifyTurnAbortKey = abortDetect.classifyTurnAbortKey;
  S.shouldRecordTurnAbortKey = abortDetect.shouldRecordTurnAbortKey;
  S.detectAgentType = require('../lib/agent-capabilities').detectAgentType;
  console.warn = (...args) => { warnLines.push(args.join(' ')); };
  wsOutbound = require('../server/parts/01-ws-outbound');
});

test.after(() => {
  const restore = (key, value) => { if (value === undefined) delete S[key]; else S[key] = value; };
  restore('_sessionDiagnosticCoalescer', diagOriginals.coalescer);
  restore('sessionDiagnostics', diagOriginals.sessionDiagnostics);
  restore('_diagBatcher', diagOriginals.diagBatcher);
  restore('_reconnectDiagLogger', diagOriginals.reconnectDiagLogger);
  restore('SESSION_DIAGNOSTIC_DEBUG', diagOriginals.debug);
  restore('classifyTurnAbortKey', diagOriginals.classify);
  restore('shouldRecordTurnAbortKey', diagOriginals.shouldRecord);
  restore('detectAgentType', diagOriginals.detect);
  console.warn = diagOriginals.consoleWarn;
});

test('a running codex session in the transcript pager records every expected field', () => {
  diagRows.length = 0;
  warnLines.length = 0;
  const now = 1_700_000_000_000;
  const session = {
    id: 'sess-ac0a',
    cmd: 'codex --model gpt-5',
    _tuiModes: { altScreen: true, overlay: 'codex-transcript-pager', backtrack: 'primed' },
    // The status ledger writes this on every transition (lib/session-status-runtime.js
    // ensureLedger onTransition); the recorder reads it, never recomputes it.
    _statusVerdictKey: 'running|turn_open',
  };
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0a', { clientId: 'client-a' }, '\x1b', now,
    { keyMeta: { key: 'Escape', repeat: false }, prevInputTs: now - 1234 });

  assert.equal(diagRows.length, 1, 'exactly one row for a bare Esc');
  const { event, details } = diagRows[0];
  assert.equal(event, 'input-abort-key');
  assert.equal(details.key, 'escape');
  assert.equal(details.phase, 'running');
  assert.equal(details.altScreen, true);
  assert.equal(details.overlay, 'codex-transcript-pager');
  assert.equal(details.backtrack, 'primed');
  assert.equal(details.repeat, false);
  assert.equal(details.sinceLastInputMs, 1234);
  assert.equal(details.coalesced, 0);
  assert.equal(details.source, 'websocket-client');
  assert.equal(details.agentType, 'codex');
  assert.equal(warnLines.length, 1, 'one log line per recorded row');
  assert.match(warnLines[0], /^\[input-abort-key\] session=sess-ac0 key=escape phase=running alt=true overlay=codex-transcript-pager backtrack=primed repeat=false src=websocket-client$/);
});

test('three bare Esc at 0/100/600 ms record exactly 2 rows; the second reports coalesced:1', () => {
  diagRows.length = 0;
  const session = { id: 'sess-ac0b', cmd: 'codex' };
  const t0 = 1_700_100_000_000;
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0b', null, '\x1b', t0);
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0b', null, '\x1b', t0 + 100); // inside the 500 ms window -> dropped, counted
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0b', null, '\x1b', t0 + 600); // outside -> records, reports the count
  const rows = diagRows.filter((row) => row.event === 'input-abort-key');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].details.coalesced, 0);
  assert.equal(rows[1].details.coalesced, 1);
  // The counter resets after it is reported: a later burst starts from zero again.
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0b', null, '\x1b', t0 + 1200);
  assert.equal(diagRows.filter((row) => row.event === 'input-abort-key')[2].details.coalesced, 0);
});

test('a 5-arg call (no keyMeta / no prevInputTs) records repeat:null, sinceLastInputMs:null, no throw', () => {
  diagRows.length = 0;
  const session = { id: 'sess-ac0c', cmd: 'codex' };
  assert.doesNotThrow(() => {
    wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0c', null, '\x1b', 1_700_200_000_000);
  });
  const row = diagRows.find((r) => r.event === 'input-abort-key');
  assert.ok(row, 'a bare Esc still records with the 5-arg call');
  assert.equal(row.details.repeat, null);
  assert.equal(row.details.sinceLastInputMs, null);
  assert.equal(row.details.coalesced, 0);
  assert.equal(row.details.phase, '', 'no ledger verdict for this session -> empty phase');
});

test('a non-abort payload (arrow key, ordinary text) records no row', () => {
  diagRows.length = 0;
  const session = { id: 'sess-ac0d', cmd: 'codex' };
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0d', null, '\x1b[A', 1_700_300_000_000);
  wsOutbound._recordInputAbortKeyDiagnostic(session, 'sess-ac0d', null, 'a', 1_700_300_001_000);
  assert.equal(diagRows.length, 0);
});
