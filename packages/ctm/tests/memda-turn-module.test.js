'use strict';

// Guards for the extraction of
// `_handleMemdaMessageWithTranscriptLease` (server.js:57265-58442, 1,178 lines)
// into lib/memda/turn.js.
//
// Three invariants, each of which fails on the pre-move tree:
//   (a) configure() refuses a partial dependency object, naming every missing
//       key. The moved body closes over 57 identifiers it used to reach
//       through server.js module scope; a wiring slip must fail LOUDLY at boot
//       rather than a thousand lines deep, mid-turn, as an opaque
//       "x is not a function" on a real user's prompt.
//   (b) server.js keeps NO copy of the body and no delegator — the seam rule
//       is "move, don't rewrite; delete the legacy branch in the same change".
//       The single surviving reference is the call through `memdaTurnApi`.
//   (c) the injected surface is COMPLETE and MINIMAL against the module's own
//       source: every name destructured at the top of the handler is declared
//       in REQUIRED_DEPS and vice versa. This is what stops a later edit from
//       quietly re-introducing a server.js closure (which would throw at
//       runtime) or leaving a dead dependency wired forever.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const turn = require('../lib/memda/turn');
const { memdaWorkspaceActivity } = require('../lib/memda-workspace-activity');

test('normalizes actual lane tool completion without content and preserves worker role', () => {
  const input = memdaWorkspaceActivity('s', 'turn', { type: 'lane_event', data: { name: 'tool.finished', data: { toolCallId: 'call', actorRole: 'worker', workspace: { cwd: '/repo', filePath: '/repo/a.js' }, output: 'secret' } } });
  assert.equal(input.path, '/repo/a.js');
  assert.equal(input.actorRole, 'worker');
  assert.equal(input.orderingKind, 'completion-observed');
  assert.equal(JSON.stringify(input).includes('secret'), false);
  assert.equal(memdaWorkspaceActivity('s', 'turn', { type: 'permission_denied', data: {} }), null);
  assert.equal(input.eventId, memdaWorkspaceActivity('s', 'turn', { type: 'tool_finished', data: { toolCallId: 'call', workspace: { cwd: '/repo', filePath: '/repo/a.js' } } }).eventId);
});

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const TURN_PATH = path.join(__dirname, '..', 'lib', 'memda', 'turn.js');
const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const turnSrc = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(TURN_PATH));

test('configure() rejects a non-object', () => {
  assert.throws(() => turn.configure(), /deps must be an object/);
  assert.throws(() => turn.configure(null), /deps must be an object/);
});

test('configure() names every missing dependency instead of failing mid-turn', () => {
  // A realistic wiring slip: everything wired except two names.
  const complete = {};
  for (const name of turn.REQUIRED_DEPS) complete[name] = () => {};
  const partial = { ...complete };
  delete partial.getSession;
  delete partial._rejectMemdaSubmission;

  assert.throws(
    () => turn.configure(partial),
    (error) => {
      assert.match(error.message, /missing required dependencies/);
      assert.match(error.message, /\bgetSession\b/);
      assert.match(error.message, /\b_rejectMemdaSubmission\b/);
      // and it must NOT list the ones that were supplied
      assert.doesNotMatch(error.message, /\bdbModule\b/);
      return true;
    },
  );

  // The complete object is accepted — otherwise (a) would pass vacuously.
  assert.doesNotThrow(() => turn.configure(complete));
});

test('server.js keeps no copy of the moved body and no delegator', () => {
  // The declaration is gone...
  assert.doesNotMatch(
    serverSrc,
    /^async function _handleMemdaMessageWithTranscriptLease\(/m,
    'server.js still declares the moved function',
  );
  // ...and nothing calls the old bare identifier any more.
  assert.doesNotMatch(
    serverSrc,
    /(?<!\/\/.*)\b_handleMemdaMessageWithTranscriptLease\s*\(/,
    'server.js still calls the old top-level identifier',
  );
  // The one surviving call goes through the module.
  const calls = serverSrc.match(/memdaTurnApi\.handleMemdaMessageWithTranscriptLease\(/g) || [];
  assert.equal(calls.length, 1, 'expected exactly one call through memdaTurnApi');
  assert.match(serverSrc, /memdaTurnApi\.configure\(\{/, 'server.js must configure the module at boot');
});

test('the moved body still lives in lib/memda/turn.js', () => {
  assert.match(turnSrc, /^async function handleMemdaMessageWithTranscriptLease\(ws, msg, internal = \{\}\) \{$/m);
  assert.equal(typeof turn.handleMemdaMessageWithTranscriptLease, 'function');
});

test('injected surface is exactly REQUIRED_DEPS — no closure leak, no dead dep', () => {
  const destructure = turnSrc.match(/^ {2}const \{\n([\s\S]*?)^ {2}\} = _requireConfigured\(\);$/m);
  assert.ok(destructure, 'could not find the injected-surface destructure');
  const destructured = destructure[1]
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !s.startsWith('//'));

  assert.deepEqual(
    [...destructured].sort(),
    [...turn.REQUIRED_DEPS].sort(),
    'the handler destructure and REQUIRED_DEPS have drifted apart',
  );
  assert.equal(new Set(destructured).size, destructured.length, 'duplicate name in the destructure');
});

test('server.js wires every REQUIRED_DEP at the boot configure() call', () => {
  const block = serverSrc.match(/memdaTurnApi\.configure\(\{\n([\s\S]*?)^\}\);$/m);
  assert.ok(block, 'could not find memdaTurnApi.configure({...}) in server.js');
  const wired = new Set(
    block[1]
      .split(/[\n,]/)
      .map((s) => s.trim().replace(/:.*$/, '').trim())
      .filter(Boolean)
      .filter((s) => !s.startsWith('//')),
  );
  const missing = turn.REQUIRED_DEPS.filter((name) => !wired.has(name));
  assert.deepEqual(missing, [], `server.js boot configure() is missing: ${missing.join(', ')}`);
});

test('lib/memda/turn.js stays inside the backend ladder (lib -> lib only)', () => {
  // lint/dependency-rules.json lets lib/ import only lib/ and lib/kernel/.
  // db-owner-client.js, server-state.js and api-prompts.js sit outside it, so
  // they must arrive as injected state, never as a require from this file.
  for (const forbidden of ['../db-owner-client', '../server-state', '../api-prompts', '../../server']) {
    assert.doesNotMatch(
      turnSrc,
      new RegExp(`require\\('${forbidden.replace(/[./]/g, '\\$&')}'\\)`),
      `lib/memda/turn.js must not require ${forbidden} — inject it instead`,
    );
  }
  for (const injected of ['dbModule', 'queueEngine', 'getSession']) {
    assert.ok(turn.REQUIRED_DEPS.includes(injected), `${injected} must be an injected dependency`);
  }
});

test('the moved body reaches sessions only through the server-state accessor', () => {
  // CLAUDE.md "Extraction seams": do not read the raw session map outside
  // server-state.js. lint/session-access.config.json enforces the same rule
  // with a per-file ceiling of 0 for new files.
  // Strip line comments first — the module header *describes* the rewire in
  // prose ("the two `sessions.get(...)` reads became `getSession(...)`"), and a
  // naive scan would match its own documentation.
  const code = turnSrc.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n');
  assert.doesNotMatch(code, /\bsessions\s*\.\s*(get|set|delete|has)\s*\(/);
  assert.ok(!turn.REQUIRED_DEPS.includes('sessions'), 'the raw session map must not be injected');
});

test('the sent status turnId equals the uuid the history read serves for the stored prompt row', () => {
  const { foldMemdaIncrementalDelta, createMemdaDeltaCheckpoint } = require('../lib/memda-ctm-history');
  const { expandMemdaFoldMessagesForDurable } = require('../lib/memda-jsonl-reasoning-fold');
  const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
  const { _v2RowToMessage } = require('../lib/session-messages-page');
  const { memdaSubmissionStatusFrame, memdaStoredTurnIdForPrompt } = require('../lib/submission-ack');
  const sessionId = 'memda-session-turn-id';
  const clientMessageId = 'umsg-5e559389-5e55-4a3f-851a-561500c36818';
  const text = 'please summarize the release notes';
  // The importer's own path: the transcript line the submit appended, folded and admitted to the v2 store.
  const line = JSON.stringify({
    type: 'user', uuid: clientMessageId, sessionId, timestamp: '2026-10-01T00:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
  const { messages } = foldMemdaIncrementalDelta(createMemdaDeltaCheckpoint(), Buffer.from(`${line}\n`));
  const items = messagesToDurableItems(expandMemdaFoldMessagesForDurable(messages), {
    provider: 'memda', canonicalSessionId: sessionId, sessionId,
  });
  const stored = items.find((item) => item.kind === 'user_prompt');
  assert.ok(stored, 'the importer must admit the prompt as a user_prompt row');
  const served = _v2RowToMessage({
    kind: 'user_prompt', turn_id: stored.turnId, stable_key: stored.stableKey, text, created_at_ms: 1700000000000,
  });
  const turnId = memdaStoredTurnIdForPrompt(sessionId, clientMessageId, text);
  assert.ok(turnId);
  assert.notEqual(turnId, clientMessageId);
  assert.equal(turnId, served.uuid);
  const frame = memdaSubmissionStatusFrame(sessionId, clientMessageId, 'sent', {
    reason: 'durable_user_message_appended', signal: 'durable_row', turnId,
  });
  assert.equal(frame.turnId, turnId);
  assert.equal('turnId' in memdaSubmissionStatusFrame(sessionId, clientMessageId, 'sent', {}), false);
  assert.equal(memdaStoredTurnIdForPrompt(sessionId, '', text), '');
});
