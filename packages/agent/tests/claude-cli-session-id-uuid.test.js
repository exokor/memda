'use strict';

/**
 * A recoverable provider error must not become a hard `agent_runtime_failed`.
 *
 * A transient provider 403 on the default route tripped coding-orchestrator's
 * runCliFallback(), which forwards `sid` — derived by
 * coding/coding-run-controller.js `_runSessionId` from request.chatSessionId,
 * i.e. `memda-<uuid>` — into agent-runners/claude-code.js as `--session-id`.
 * Claude Code validates that flag as a bare UUID and exits immediately with
 * "Error: Invalid session ID. Must be a valid UUID.", so a RECOVERABLE
 * provider error became a hard agent_runtime_failed whose final answer to the
 * user was the CLI's argument-validation string.
 *
 * The bug is deterministic: every Memda coding session id carries the
 * `memda-` prefix, so the CLI fallback could never succeed for any of them.
 */

const test = require('node:test');
const assert = require('node:assert');

const { toCliSessionId } = require('../agent-runners/claude-code');

// Exactly what Claude Code accepts for --session-id: any other shape prints
// the error above.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIVE_SESSION_ID = 'memda-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

test('the live memda- prefixed session id becomes a valid CLI UUID', () => {
  const raw = LIVE_SESSION_ID;
  assert.ok(!UUID_RE.test(raw), 'precondition: the raw id is what the CLI rejects');
  assert.match(toCliSessionId(raw), UUID_RE);
});

test('a session id the CLI already accepts is passed through untouched', () => {
  const uuid = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  assert.equal(toCliSessionId(uuid), uuid);
});

test('derivation is STABLE — --session-id is a resume handle, so retries of the same memda session must reuse it', () => {
  assert.equal(toCliSessionId(LIVE_SESSION_ID), toCliSessionId(LIVE_SESSION_ID));
});

test('distinct memda sessions never collide onto one CLI session', () => {
  assert.notEqual(
    toCliSessionId(LIVE_SESSION_ID),
    toCliSessionId('memda-00000000-0000-4000-8000-000000000000'),
  );
});

test('an absent id still yields a valid UUID rather than an empty flag value', () => {
  for (const empty of [undefined, null, '', '   ']) {
    assert.match(toCliSessionId(empty), UUID_RE, `empty input ${JSON.stringify(empty)}`);
  }
});

test('the derived id is RFC 4122 v5-shaped (version nibble 5, variant 8/9/a/b)', () => {
  const derived = toCliSessionId(LIVE_SESSION_ID);
  assert.equal(derived[14], '5', 'version nibble');
  assert.ok('89ab'.includes(derived[19]), `variant nibble was ${derived[19]}`);
});

test('every id shape the run-controller can produce survives the CLI contract', () => {
  // _runSessionId falls back through chatSessionId / agentSessionId / codingRunId.
  for (const id of [
    'memda-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    'umsg-22222222-3333-4444-8555-666666666666',
    'turn_33333333-4444-4555-8666-777777777777',
    'coding-run-42',
  ]) {
    assert.match(toCliSessionId(id), UUID_RE, `id ${id}`);
  }
});

// ── The end-to-end argv assertion ─────────────────────────────────
//
// The tests above pin the helper. This one pins the thing that actually broke:
// the argv handed to the `claude` binary. It fails on the pre-fix module (which
// forwarded options.sessionId verbatim into --session-id), which is the only
// reason to trust the rest.
test('runTask never passes a non-UUID to the CLI --session-id flag', async () => {
  const utilsPath = require.resolve('../agent-runners/utils');
  const utils = require(utilsPath);
  const realRunCommand = utils.runCommand;
  const realGetChangedFiles = utils.getChangedFiles;
  const realGetDiff = utils.getDiff;
  let capturedArgs = null;

  utils.runCommand = async (_bin, args) => {
    capturedArgs = args;
    return { success: true, output: JSON.stringify({ result: 'ok' }), stderr: '', exitCode: 0, timedOut: false, signal: null, latencyMs: 1 };
  };
  utils.getChangedFiles = () => [];
  utils.getDiff = () => '';

  // Load the runner AFTER the stub so it closes over the patched functions.
  delete require.cache[require.resolve('../agent-runners/claude-code')];
  try {
    const runner = require('../agent-runners/claude-code');
    await runner.runTask({ prompt: 'noop', cwd: process.cwd(), sessionId: LIVE_SESSION_ID });
  } finally {
    utils.runCommand = realRunCommand;
    utils.getChangedFiles = realGetChangedFiles;
    utils.getDiff = realGetDiff;
    delete require.cache[require.resolve('../agent-runners/claude-code')];
  }

  assert.ok(capturedArgs, 'the runner must have invoked the CLI');
  const flagIndex = capturedArgs.indexOf('--session-id');
  assert.notEqual(flagIndex, -1, '--session-id must still be passed');
  const value = capturedArgs[flagIndex + 1];
  assert.notEqual(value, LIVE_SESSION_ID, 'the raw memda- id is exactly what the CLI rejects');
  assert.match(value, UUID_RE, `--session-id was ${value}`);
});
