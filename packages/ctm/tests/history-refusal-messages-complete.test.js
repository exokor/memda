'use strict';

// Every
// refusal code the history path can emit reaches the person as a sentence that names the code, never
// as the generic fallback. The codes are collected from the source that raises them, so a new
// `unsupported('...')`/`refuse('...')`/`fail('...')`/`adapterError('...')` code fails this test until
// it is given a message (explicit, or by one of the HISTORY_REFUSAL_FAMILIES prefixes).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { historyPreparationMessage } = require('../lib/session-model-action-preconditions');

// The lib files that raise history-transition refusals.
const SOURCE_FILES = Object.freeze([
  'lib/history-transition-read-op.js',
  'lib/codex-native-history-prefix.js',
  'lib/harness-history-transition.js',
  'lib/lead-model-transition-runtime.js',
  'lib/native-history-control.js',
  'lib/session-model-action-preconditions.js',
]);
const CALL = /\b(?:unsupported|refuse|fail|adapterError)\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;
const GENERIC = 'History could not be verified for this provider change. The current session is still running unchanged.';
const RECOVERY = 'The source was parked; CTM is restoring the captured source session.';
const UNCHANGED = 'The current session is still running unchanged.';
// Codes that already had a pre-park sentence before this change; kept as a record, not as an
// exemption -- a code listed here is still asserted to carry a message.
const MAPPED_BEFORE = Object.freeze(['transition_cancelled']);

function refusalCodes() {
  const codes = new Set();
  for (const rel of SOURCE_FILES) {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const match of source.matchAll(CALL)) codes.add(match[2]);
  }
  return [...codes].sort();
}

test('every refusal code raised in the history path carries a message that names the code', () => {
  const codes = refusalCodes();
  // A guard against the regex silently matching nothing after a refactor.
  assert.ok(codes.length >= 40, `expected the history path to raise many codes, collected ${codes.length}`);
  for (const code of MAPPED_BEFORE) {
    assert.ok(codes.includes(code), `${code} is no longer raised; drop it from MAPPED_BEFORE`);
  }
  const silent = codes.filter((code) => historyPreparationMessage(code) === GENERIC);
  assert.deepEqual(silent, [], `these codes still show the generic sentence: ${silent.join(', ')}`);
});

// The new
// Codex configuration-history refusal is served by its OWN sentence. The `history_` family prefix
// would also name the code, so this asserts the explicit map entry is the one in force.
test('a Codex configuration-history refusal is served by its own sentence, not the family fallback', () => {
  assert.equal(historyPreparationMessage('history_configuration_not_portable'),
    'This history contains Codex configuration records that the target model cannot carry over. The current session is still running unchanged.');
});

test('a code with no explicit sentence is served by a family sentence that names the code', () => {
  const message = historyPreparationMessage('unsupported_native_history_event');
  assert.ok(message.includes('(code: unsupported_native_history_event)'), message);
  assert.ok(message.endsWith(UNCHANGED), message);
  // The family sentence is not the generic one, and it does not echo the code back as the whole line.
  assert.notEqual(message, GENERIC);
  assert.ok(message.length > '(code: unsupported_native_history_event)'.length + UNCHANGED.length,
    `the family sentence must say what happened: ${message}`);

  const other = historyPreparationMessage('native_world_state_patch_without_baseline');
  assert.ok(other.includes('(code: native_world_state_patch_without_baseline)'), other);
  assert.equal(historyPreparationMessage('native_rpc_restart_failed', '', { postPark: true }),
    `The native Codex process could not complete the handoff. (code: native_rpc_restart_failed) ${RECOVERY}`);
});

test('a refusal that arrives after the source is parked says how the session is recovered', () => {
  const unparked = historyPreparationMessage('fork_readback_unverified', '', { postPark: true });
  assert.ok(unparked.includes(RECOVERY), unparked);
  assert.ok(!unparked.includes(UNCHANGED), unparked);
  for (const code of refusalCodes()) {
    const message = historyPreparationMessage(code, '', { postPark: true });
    assert.ok(message.endsWith(RECOVERY), `${code} post-park message does not say what happens next: ${message}`);
  }
});
