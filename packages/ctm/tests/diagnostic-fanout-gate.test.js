'use strict';

// The fan-out gate:
// "one row per host fact".
//
// A host-wide upload/journal condition used to be fanned out to EVERY live session
// (`for (const sessionId of sessions.keys()) recordSessionDiagnostic(sessionId, 'uploads-degraded'|
// 'uploads-recovered'|'journal-lag-alert'|'journal-lag-clear', …)`), i.e. one row per open session
// per transition (one row per open session) — the same fan-out recorded in the canary path
// (lib/image-canary-result-router.js:6-11). Fixed: each of
// those facts is recorded ONCE, against HOST_SCOPE_ID ('__host__'), with `sessionCount` in
// details.
//
// This is a TEXT gate in the style of tests/domain-tagging-gate.test.js: it reads server.js as
// text. It never boots the server and never opens a database (`db.initDb()` is off-limits without
// the dev harness — see the project CLAUDE.md), so it is hermetic and cheap.
//
// Rules (both must hold for every one of the four events):
//   host-scope: the first argument of the recordSessionDiagnostic call that records the event
//       must be the identifier HOST_SCOPE_ID (never a session id, never a loop variable).
//   no-loop: none of the 6 lines preceding that call may be a per-session fan-out loop
//       (`for (const x of sessions.keys())`).
// Plus a sanity floor: at least 4 event recordings must be FOUND, so renaming an event cannot
// silently turn this gate into a no-op.
//
// The check lives in a pure function tested against an inline fixture that restores the old loop
// that fixture is the proof that the gate bites; kept in-file (no new lib/ module).
//
// Matcher note (why this is not a one-line regex): onDegradedChange records its event through a
// TERNARY (`degraded ? 'uploads-degraded' : 'uploads-recovered'`), so a single-line regex pinned on
// `recordSessionDiagnostic(<ident>, '…'` sees only 2 of the 4 event names and the >= 4 sanity floor
// could never be satisfied by the fixed file. Instead the gate locates each `recordSessionDiagnostic(`
// call, finds its argument list by paren matching (skipping strings and comments), counts the four
// event literals inside it, and then checks the call's first top-level argument text and the 6 lines
// above the call. Comments are blanked (offsets/line numbers preserved) first, so this header — and
// any commented-out call — can neither satisfy nor trip a rule.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_JS = path.join(__dirname, '..', 'server.js');

const CALL_OPEN = 'recordSessionDiagnostic(';
const HOST_SCOPE_ARG = 'HOST_SCOPE_ID';
const FANOUT_EVENTS = ['uploads-degraded', 'uploads-recovered', 'journal-lag-alert', 'journal-lag-clear'];
const EVENT_LITERAL_RE = new RegExp(`'(${FANOUT_EVENTS.join('|')})'`, 'g');
const PER_SESSION_LOOP_RE = /for\s*\(\s*const\s+\w+\s+of\s+sessions\.keys\(\)\s*\)/;
const LOOKBACK_LINES = 6;
const MIN_EXPECTED_CALLS = 4;

// --- text helpers -------------------------------------------------------------------------

// Index of the closing quote of the string/template literal starting at `start`.
function skipString(src, start) {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === quote) return i;
    if (quote !== '`' && src[i] === '\n') return i - 1; // unterminated — stop at the line end
  }
  return src.length - 1;
}

// Replace every comment with spaces, preserving byte offsets and line numbers (so a violation's
// line number still points at the real source line). Comments must not be able to satisfy or trip
// the rules — this gate's own explanatory comment above names the old loop pattern on purpose.
function stripComments(src) {
  let out = '';
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(src, i);
      out += src.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      out += ' '.repeat(end - i);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      out += src.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineOfIndex(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === '\n') line++;
  return line;
}

// Index of the first comma at paren/bracket/brace depth 0 within `text` (a partial argument
// list), or -1 when the first argument is the whole text.
function firstTopLevelComma(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(text, i); continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return -1; depth--; }
    else if (ch === ',' && depth === 0) return i;
  }
  return -1;
}

// Index of the ')' matching the '(' at openIdx, skipping strings and comments.
function findCallEnd(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(src, i); continue; }
    if (ch === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl === -1 ? src.length : nl; continue; }
    if (ch === '/' && src[i + 1] === '*') { const c = src.indexOf('*/', i + 2); i = c === -1 ? src.length : c + 1; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// --- the gate (pure) ----------------------------------------------------------------------

// checkFanout(sourceText) → { violations: [{ line, text, rule }], calls }
// `calls` counts the event recordings found (one per event literal inside a
// recordSessionDiagnostic argument list), so a renamed/removed event is visible as a drop.
function checkFanout(sourceText) {
  const src = stripComments(String(sourceText));
  const lines = src.split('\n');
  const violations = [];
  let calls = 0;

  for (let idx = src.indexOf(CALL_OPEN); idx !== -1; idx = src.indexOf(CALL_OPEN, idx + 1)) {
    const openParen = idx + CALL_OPEN.length - 1;
    const closeParen = findCallEnd(src, openParen);
    if (closeParen === -1) continue;
    const argsText = src.slice(openParen + 1, closeParen);

    // Which of the four host-fact events does this call record?
    const events = [];
    EVENT_LITERAL_RE.lastIndex = 0;
    for (let m = EVENT_LITERAL_RE.exec(argsText); m; m = EVENT_LITERAL_RE.exec(argsText)) events.push(m[1]);
    if (events.length === 0) continue;
    calls += events.length;

    const callLine = lineOfIndex(src, idx);

    // The first argument must be the HOST_SCOPE_ID identifier itself.
    const comma = firstTopLevelComma(argsText);
    const firstArg = (comma === -1 ? argsText : argsText.slice(0, comma)).trim();
    if (firstArg !== HOST_SCOPE_ARG) {
      violations.push({
        line: callLine,
        text: `${CALL_OPEN}${events.map((e) => `'${e}'`).join(', ')}  // first arg = ${firstArg || '<empty>'}`,
        rule: 'host-scope-id',
      });
    }

    // No per-session fan-out loop in the 6 lines preceding the call.
    for (let i = Math.max(0, callLine - 1 - LOOKBACK_LINES); i < callLine - 1; i++) {
      if (PER_SESSION_LOOP_RE.test(lines[i])) {
        violations.push({ line: i + 1, text: lines[i].trim(), rule: 'per-session-loop' });
      }
    }
  }

  return { violations, calls };
}

// The assertion the real-file test runs; shared with the meta-test so the fixture proof exercises
// exactly the same code path as the real check.
function assertNoFanout(sourceText, label) {
  const { violations, calls } = checkFanout(sourceText);
  assert.deepStrictEqual(
    violations,
    [],
    `${label}: host-scoped upload/journal facts must be recorded ONCE against ${HOST_SCOPE_ARG} `
    + '(one row per host fact); violations: '
    + violations.map((v) => `${label}:${v.line} [${v.rule}] ${v.text}`).join(' | '),
  );
  assert.ok(
    calls >= MIN_EXPECTED_CALLS,
    `${label}: expected >= ${MIN_EXPECTED_CALLS} host-scoped upload/journal event recordings, found ${calls} — `
    + 'a renamed or deleted event would silently empty this gate',
  );
  return { violations, calls };
}

// --- fixtures -----------------------------------------------------------------------------

// The pre-change shape: one row per open session. Both rules are violated exactly once.
const FANOUT_REGRESSION_FIXTURE = [
  'function _wireUploadMetrics() {',
  '  const uploadMetrics = createUploadMetrics({',
  '    onDegradedChange: (degraded, status) => {',
  '      for (const sessionId of sessions.keys()) {',
  "        recordSessionDiagnostic(sessionId, 'uploads-degraded', {",
  '          p95Ms: status.p95Ms,',
  '        });',
  '      }',
  '    },',
  '  });',
  '}',
].join('\n');

// Host-scoped first argument, but still wrapped in the fan-out loop: only the loop rule fires.
const LOOP_ONLY_FIXTURE = [
  'for (const sessionId of sessions.keys()) {',
  "  recordSessionDiagnostic(HOST_SCOPE_ID, 'journal-lag-alert', { sessionCount: sessions.size });",
  '}',
].join('\n');

// Per-session first argument, no loop in sight: only the argument rule fires.
const ARG_ONLY_FIXTURE = [
  'recordSessionDiagnostic(',
  "  sessionId,",
  "  'journal-lag-clear',",
  '  { journalLagMs, thresholdMs },',
  ');',
].join('\n');

// --- tests --------------------------------------------------------------------------------

test('server.js records the four host-scoped upload/journal facts exactly once, against HOST_SCOPE_ID', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const { violations, calls } = assertNoFanout(source, 'server.js');
  assert.ok(calls >= MIN_EXPECTED_CALLS, `sanity: found ${calls} event recordings`);
  assert.deepStrictEqual(violations, []);
});

test('the gate bites — the restored per-session loop yields one violation per rule', (t) => {
  const { violations, calls } = checkFanout(FANOUT_REGRESSION_FIXTURE);
  assert.equal(calls, 1, 'the fixture records one host fact per session — one event recording is found');
  assert.deepStrictEqual(
    violations.map((v) => v.rule).sort(),
    ['host-scope-id', 'per-session-loop'],
    `the fixture must trip both rules, got ${JSON.stringify(violations)}`,
  );
  assert.equal(violations.find((v) => v.rule === 'host-scope-id').line, 5, 'names the call line');
  assert.equal(violations.find((v) => v.rule === 'per-session-loop').line, 4, 'names the loop line');

  // The real assertion, run against the fixture, must FAIL — this is the proof the gate bites.
  let message = '';
  assert.throws(
    () => assertNoFanout(FANOUT_REGRESSION_FIXTURE, 'server.js'),
    (err) => {
      message = err.message;
      return /one row per host fact/.test(err.message) && /host-scope-id/.test(err.message);
    },
    'assertNoFanout must reject the per-session fan-out fixture',
  );
  t.diagnostic(`gate failure message on the fixture:\n${message}`);
});

test('the two rules are independent (loop-only and arg-only fixtures each trip exactly one)', () => {
  const loopOnly = checkFanout(LOOP_ONLY_FIXTURE);
  assert.deepStrictEqual(loopOnly.violations.map((v) => v.rule), ['per-session-loop']);

  const argOnly = checkFanout(ARG_ONLY_FIXTURE);
  assert.deepStrictEqual(argOnly.violations.map((v) => v.rule), ['host-scope-id']);
  assert.equal(argOnly.calls, 1, 'a call split across lines is still attributed to its event');
});

test('the sanity floor cannot be emptied by renaming an event', () => {
  const renamed = FANOUT_REGRESSION_FIXTURE.replace("'uploads-degraded'", "'uploads-slow'");
  const { calls } = checkFanout(renamed);
  assert.equal(calls, 0, 'a renamed event is no longer found');
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.throws(
    () => assertNoFanout(renamed, 'server.js'),
    (err) => /expected >= 4 host-scoped upload\/journal event recordings, found 0/.test(err.message),
    'the floor must fail loudly',
  );
  assert.ok(checkFanout(source).calls >= MIN_EXPECTED_CALLS);
});

// Exported for the verification harness only (nothing in-tree requires a *.test.js file):
// it lets the real check run against a mutated copy of server.js without editing server.js.
module.exports = { checkFanout, assertNoFanout, MIN_EXPECTED_CALLS };
