'use strict';

// The lock copy names the state.
//
// The resume path writes `s._terminalBootstrapFailureReason` and the input-lock toast reads it back
// through `_terminalBootstrapFailureReasonLabel`. Two things were wrong: 'restore-deferred' (the
// parked session whose Resume was refused) had no label at all, and an UNKNOWN reason fell through
// to the RAW TOKEN — so a person read `route_unavailable: session-not-live` instead of a sentence.
//
// Pinned here: every reason the code can set has a human label, and an unmapped reason yields ''
// (the caller keeps its generic copy) — never the raw token.
//
// The client file is a classic script (public/js/terminal/runtime-13.js), so the two functions and
// the label table are extracted from source and evaluated in a vm context, the same way
// tests/terminal-input-refusal-loud.test.js drives this file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const runtimePath = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js');
const runtimeSource = fs.readFileSync(runtimePath, 'utf8');

/** The `const NAME = {...};` statement, sliced to its matching closing brace (source-slice: functions only). */
function extractConstObject(source, name) {
  const start = source.indexOf(`const ${name} = {`);
  assert.notEqual(start, -1, `missing const ${name}`);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return `${source.slice(start, index + 1)};`;
    }
  }
  throw new Error(`unterminated const ${name}`);
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext([
  extractConstObject(runtimeSource, 'TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS'),
  extractFunctionSource(runtimeSource, '_terminalBootstrapFailureReasonLabel', { kind: 'function', sourcePath: runtimePath }).text,
  extractFunctionSource(runtimeSource, '_terminalInputRefusedToastCopy', { kind: 'function', sourcePath: runtimePath }).text,
  'this.labels = TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS;',
  'this.reasonLabel = _terminalBootstrapFailureReasonLabel;',
  'this.toastCopy = _terminalInputRefusedToastCopy;',
].join('\n'), sandbox);

const { labels, reasonLabel, toastCopy } = sandbox;

const GENERIC = 'Input is locked while CTM verifies the live terminal.';

// ---------------------------------------------------------------------------------------------
// The parked state, named
// ---------------------------------------------------------------------------------------------

test('the route_unavailable lock copy for restore-deferred names the parked state', () => {
  assert.equal(labels['restore-deferred'], 'Session is parked — press Resume');
  assert.equal(toastCopy({ _terminalBootstrapFailureReason: 'restore-deferred' }, 'route_unavailable', ''),
    'Input is locked while CTM verifies the live terminal — Session is parked — press Resume');
});

test('every reason the code can set is mapped, and none is the raw token', () => {
  // The reasons the server / client write onto _terminalBootstrapFailureReason. 'manual-retry-unavailable'
  // is set by _retryTerminalBootstrapFromUi in this very file.
  for (const reason of ['restore-starting', 'restore-timeout', 'restore-blocked', 'deadline', 'restore-deferred', 'manual-retry-unavailable']) {
    assert.equal(typeof labels[reason], 'string', `${reason} has a label`);
    assert.notEqual(labels[reason], '', `${reason} is not mapped to an empty string`);
    assert.notEqual(labels[reason], reason, `${reason} is not mapped to its own token`);
  }
  assert.equal(labels['manual-retry-unavailable'], 'Retry unavailable');
  assert.equal(toastCopy({ _terminalBootstrapFailureReason: 'manual-retry-unavailable' }, 'route_unavailable', ''),
    'Input is locked while CTM verifies the live terminal — Retry unavailable');
});

// ---------------------------------------------------------------------------------------------
// An unknown reason never leaks the token
// ---------------------------------------------------------------------------------------------

test('an unknown reason yields the generic copy, without the token', () => {
  assert.equal(reasonLabel({ _terminalBootstrapFailureReason: 'session-not-live' }), '');
  const copy = toastCopy({ _terminalBootstrapFailureReason: 'session-not-live' }, 'route_unavailable', '');
  assert.equal(copy, GENERIC);
  assert.doesNotMatch(copy, /session-not-live/, 'the raw token is never shown to a person');
});

test('a mapped reason still resolves, and the legacy labels are unchanged', () => {
  assert.equal(reasonLabel({ _terminalBootstrapFailureReason: 'restore-timeout' }), 'Restore timed out — retry');
  assert.equal(reasonLabel({ _terminalBootstrapFailureReason: 'deadline' }), 'Terminal sync timed out — retry');
  assert.equal(reasonLabel({}), '', 'no reason recorded -> no label');
  assert.equal(toastCopy({}, 'route_unavailable', ''), GENERIC);
  // The other blockers are untouched by this change.
  assert.equal(toastCopy({}, 'socket_disconnected', ''),
    'Input is locked because CTM is disconnected. Nothing was queued.');
});
