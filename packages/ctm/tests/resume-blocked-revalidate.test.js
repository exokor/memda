'use strict';
// @test-inputs: ../server.js ../server/
// The deferred-restore
// replay short-circuit re-checks the ONE code the host can heal on its own. A stored
// `agent_cli_not_found` block whose CLI is back on PATH is cleared and the restore proceeds; every
// other code (and a still-missing CLI) gets exactly today's replay.
//
// server.js cannot be require()'d here (heavy module-load side effects), so this slices the real
// `_startDeferredRestoreSessionNow` (server/parts/55-set-deferred.js) into a fresh vm/Function
// sandbox with stubbed collaborators, then stops the run at a deliberate sentinel just past the
// replay block — the same pattern tests/restore-loop-preamble.test.js uses for the Codex retry.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
// The project directory comes from the layout table (never a literal layout spelling): the oss
// export moves `packages/ctm/` under `packages/`, and this test must keep resolving the
// entry file there (tools/layout-literal-lint.js, rule `project-literal`).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { revalidateAgentCliBlock } = require('../lib/agent-cli-update-wait');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = readLogicalSource(`${projectDirs().ctm}/server.js`);

// The run stops here, deterministically, the moment it walks past the replay block — so "reached
// the sentinel" is unambiguous evidence that the short-circuit did NOT return.
const STOP_AFTER_REPLAY = 'STOP_AFTER_REPLAY_BLOCK';

function loadRunner({ blocked, cliPresent }) {
  const calls = { diagnostics: [], cleared: [], sent: [], present: [] };
  // Read through tools/logical-source.js, the sliced function's collaborators appear under their
  // pre-split module-scope names (the reassembly collapses `S.x` / `wsOutbound.x` back to the
  // bare identifiers) — so the fixture names them exactly as the sliced body reads them.
  const deps = {
    // `_retryNonDeterministicBlock` reads this module-scope constant, so the slice
    // needs it as a sandbox binding. Every case here carries a block WITHOUT `deterministic:false`,
    // so the expiry branch is never entered by this file's cases.
    NONDETERMINISTIC_BLOCK_TTL_MS: 6 * 60 * 60 * 1000,
    _ownerRecovery: { admissionResult: () => null },
    detectAgentType: () => 'claude',
    sessions: new Map(),
    sendResumeBlockedToClients: (...args) => calls.sent.push(args),
    resumeBlockSetDetails: (site, info) => ({ site, info }),
    resumeBlockedWire: (id, info, opts) => ({ type: 'resume-blocked', id, code: info.code, ...opts }),
    resumeBlockedRungWire: () => '',
    recordSessionDiagnostic: (id, event, details) => calls.diagnostics.push([id, event, details]),
    _wsSend: () => {},
    getSessionResumeBlocked: (id) => (blocked && id === blocked.sessionId ? blocked.info : null),
    clearSessionResumeBlocked: (id) => calls.cleared.push(id),
    _promotePendingResumeStormAdmission() {},
    _noteWakeSkip() {},
    // The Codex branch is the first statement after the replay block; the sentinel there is what
    // makes "continued past the block" observable without dragging in the launch pipeline.
    _ensureCodexThreadLinkOffThread: async () => { throw new Error(STOP_AFTER_REPLAY); },
    // The sibling the sliced body
    // calls once the revalidation refuses — its "explicit" predicate is the collaborator here (the
    // classification itself is pinned by tests/lane-wake-quarantine.test.js). Every case in this file
    // carries a block WITHOUT `deterministic:false`, so the explicit-wake branch is never entered and
    // today's replay is what these cases still measure.
    recordLifecycle: { _isExplicitWake: () => true },
    // The REAL seam, with only its presence check stubbed — so the revalidation itself
    // (short-circuit on a foreign code, clear + record on a heal) is the code under test.
    agentCliUpdateWait: {
      revalidateAgentCliBlock: (args) => revalidateAgentCliBlock({ ...args, present: async (agentType) => { calls.present.push(agentType); return cliPresent; } }),
    },
  };
  const slice = (name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: SERVER_PATH }).text;
  // `_replayDeferredResumeBlock` and `_retryNonDeterministicBlock` are module-scope siblings in
  // the part file, so the real bodies are evaluated beside the sliced function rather than re-typed here.
  const source = `${slice('_replayDeferredResumeBlock')}\n${slice('_retryNonDeterministicBlock')}\n${slice('_startDeferredRestoreSessionNow')}\nreturn _startDeferredRestoreSessionNow;`;
  const fn = new Function(...Object.keys(deps), source)(...Object.values(deps));
  return { fn, calls };
}

function deferredSession(overrides = {}) {
  const task = { session_id: 'sess-wp3', cmd: 'claude', args: ['--resume', 'x'], _codexLinkDeferred: true };
  const session = {
    id: 'sess-wp3',
    agentType: 'claude',
    _restoreDeferred: true,
    _restoreTask: task,
    clients: [],
    _resumeBlocked: true,
    ...overrides,
  };
  return { session, task };
}

async function runToSentinel(runner, session) {
  try {
    return { stopped: false, value: await runner.fn(session, { source: 'attach' }) };
  } catch (error) {
    return { stopped: true, message: error.message };
  }
}

test('a stored agent_cli_not_found block clears once the CLI is present, and the restore continues', async () => {
  const { session } = deferredSession();
  const { fn, calls } = loadRunner({
    blocked: { sessionId: 'sess-wp3', info: { code: 'agent_cli_not_found', agentType: 'claude', message: 'The claude CLI ("claude") was not found on this host.' } },
    cliPresent: true,
  });

  const outcome = await runToSentinel({ fn }, session);

  assert.deepStrictEqual(outcome, { stopped: true, message: STOP_AFTER_REPLAY }, 'execution continued past the replay short-circuit');
  assert.deepStrictEqual(calls.present, ['claude'], 'presence is checked for the blocked agent type');
  assert.deepStrictEqual(calls.cleared, ['sess-wp3'], 'the quarantine is cleared');
  assert.strictEqual(session._resumeBlocked, false, 'the session no longer reads as resume-blocked');
  assert.deepStrictEqual(calls.diagnostics, [
    ['sess-wp3', 'resume-blocked-revalidated', { code: 'agent_cli_not_found', reason: 'agent_cli_present' }],
  ]);
  assert.ok(!calls.diagnostics.some(([, event]) => event === 'resume-blocked-set'), 'no deferred-restore-replay diagnostic is written');
  assert.strictEqual(calls.sent.length, 0, 'no resume-blocked wire frame is re-sent');
});

test('while the CLI is still absent the replay is exactly today\'s, unchanged', async () => {
  const { session } = deferredSession();
  const blockedInfo = { code: 'agent_cli_not_found', agentType: 'claude', message: 'The claude CLI ("claude") was not found on this host.' };
  const { fn, calls } = loadRunner({ blocked: { sessionId: 'sess-wp3', info: blockedInfo }, cliPresent: false });

  const outcome = await runToSentinel({ fn }, session);

  assert.deepStrictEqual(outcome, { stopped: false, value: false });
  assert.deepStrictEqual(calls.present, ['claude']);
  assert.deepStrictEqual(calls.cleared, []);
  assert.strictEqual(session._resumeBlocked, true, 'the mark is left alone');
  assert.strictEqual(calls.diagnostics.length, 1);
  assert.strictEqual(calls.diagnostics[0][1], 'resume-blocked-set');
  assert.deepStrictEqual(calls.diagnostics[0][2], { site: 'deferred-restore-replay', info: blockedInfo });
  assert.strictEqual(calls.sent.length, 1, 'exactly one resume-blocked frame, as today');
});

test('a block with any other code never consults the CLI presence check', async () => {
  const { session } = deferredSession();
  const blockedInfo = { code: 'missing_claude_transcript', agentType: 'claude', message: 'gone' };
  const { fn, calls } = loadRunner({ blocked: { sessionId: 'sess-wp3', info: blockedInfo }, cliPresent: true });

  const outcome = await runToSentinel({ fn }, session);

  assert.deepStrictEqual(outcome, { stopped: false, value: false });
  assert.deepStrictEqual(calls.present, [], 'agentCliPresent is never called for another code');
  assert.strictEqual(calls.diagnostics[0][1], 'resume-blocked-set');
  assert.strictEqual(calls.sent.length, 1);
});

// ---------------------------------------------------------------------------------------------
// A late joiner: a viewer that attaches to the deferred placeholder WHILE the restore's
// async launch pipeline runs misses `session-restore-started`, because the frame used to be sent
// only to `existingClients = session.clients.slice()` captured before that pipeline (line ~700 of
// server/parts/55-set-deferred.js). Its client-side restore latch then never clears and the tab
// sits on "Resuming - input paused / Synchronizing session..." for the whole e2e deadline
// (tests-e2e/remote-machine-box-restart-browser.test.js, liveError at :701).
//
// RED BEFORE THE FIX: the recipient set was the pre-pipeline slice alone (and no such helper
// existed), so `late` below received nothing. These cases run the REAL nested helpers that
// `_startDeferredRestoreSessionNow` declares and calls, so they pin the re-derived recipient set
// and the ONE spelling of the frame the whole path shares.
function loadLateJoinerAnnounce({ cached = false } = {}) {
  const calls = { sent: [], cached: [] };
  // Both helpers are pure functions of their arguments (the senders arrive as call arguments), so the
  // sandbox needs no module-scope bindings at all.
  const sendFrame = (client, raw) => calls.sent.push({ client, payload: JSON.parse(raw) });
  const sendSnapshot = (client, restored, sessionId) => {
    calls.cached.push({ client, sessionId, restoredId: restored && restored.id });
    return cached;
  };
  const slice = (name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: SERVER_PATH }).text;
  const source = [
    slice('_deferredRestoreStartedClients'),
    slice('_announceDeferredRestoreStarted'),
    'return { _deferredRestoreStartedClients, _announceDeferredRestoreStarted };',
  ].join('\n');
  const api = new Function(source)();
  return { api, calls, sendFrame, sendSnapshot };
}

const openClient = (id) => ({ id, readyState: 1, sentFrom: id });
const closedClient = (id) => ({ id, readyState: 3 });

test('late joiner: a client that attached during the launch pipeline still gets session-restore-started', () => {
  const { api, calls, sendFrame, sendSnapshot } = loadLateJoinerAnnounce();
  const already = openClient('pre-pipeline');
  // `late` is NOT in the pre-pipeline slice — it attached while the pipeline ran, so it is only in
  // the placeholder's `clients` (and the live session's, once handleCreate swapped it in).
  const late = openClient('late-joiner');
  const placeholder = { clients: [already, late] };
  const restored = { id: 'sess-wp0b', clients: [already] };

  const recipients = api._deferredRestoreStartedClients([already], placeholder, restored);
  assert.deepStrictEqual(recipients.map((c) => c.id), ['pre-pipeline', 'late-joiner'], 'the late joiner is a recipient; order keeps the pre-pipeline client first');

  api._announceDeferredRestoreStarted(recipients, restored, { sessionId: 'sess-wp0b', cols: 120, rows: 30, source: 'remote-activate' }, sendFrame, sendSnapshot);

  assert.deepStrictEqual(calls.sent.map((s) => s.client.id), ['pre-pipeline', 'late-joiner'], 'exactly one frame each');
  for (const { payload } of calls.sent) {
    assert.deepStrictEqual(payload, {
      type: 'session-restore-started', id: 'sess-wp0b', cached: false, restoredChunks: 0, restoredChunksPending: true,
    }, 'one spelling of the frame');
  }
  assert.deepStrictEqual(calls.cached.map((c) => c.client.id), ['pre-pipeline', 'late-joiner'], 'the interim cache is served to the same set');
});

test('late joiner: a client present in several lists is sent once, and a closed socket is skipped', () => {
  const { api, calls, sendFrame, sendSnapshot } = loadLateJoinerAnnounce({ cached: true });
  const shared = openClient('shared');
  const closed = closedClient('closed');
  const restored = { id: 'sess-wp0b', clients: [shared, closed] };

  // `shared` is in all three lists; `closed` only in the live session's.
  const recipients = api._deferredRestoreStartedClients([shared], { clients: [shared, closed] }, restored);
  assert.deepStrictEqual(recipients.map((c) => c.id), ['shared', 'closed'], 'deduped by identity, pre-pipeline order kept');

  const cacheSent = api._announceDeferredRestoreStarted(recipients, restored, { sessionId: 'sess-wp0b', source: 'attach' }, sendFrame, sendSnapshot);
  assert.strictEqual(cacheSent, true, 'cached is taken from an actually-served interim snapshot');
  assert.deepStrictEqual(calls.sent.map((s) => s.client.id), ['shared'], 'the closed socket gets no frame');
  assert.strictEqual(calls.sent[0].payload.cached, true, 'cached carries through to the verdict');
  assert.deepStrictEqual(calls.cached.map((c) => c.client.id), ['shared'], 'no cache serve for a closed socket');
});

test('late joiner: a session without a client list is tolerated, and the frame is sent at most once per client', () => {
  const { api, calls, sendFrame, sendSnapshot } = loadLateJoinerAnnounce();
  const client = openClient('only');
  const recipients = api._deferredRestoreStartedClients(null, { clients: [client] }, null);
  assert.deepStrictEqual(recipients.map((c) => c.id), ['only'], 'a null pre-pipeline slice / restored session is skipped, not thrown on');

  api._announceDeferredRestoreStarted(recipients, { id: 'sess-wp0b' }, { sessionId: 'sess-wp0b', source: 'attach' }, sendFrame, sendSnapshot);
  assert.strictEqual(calls.sent.length, 1, 'one frame for one recipient');
});

test('source: the started frames are sent from the SEND-TIME recipient set, never the pre-pipeline slice', () => {
  const text = extractFunctionSource(server, '_startDeferredRestoreSessionNow', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(text, /_deferredRestoreStartedClients\(existingClients, session, restored\)/, 'the recipients are re-derived at send time');
  assert.match(text, /_announceDeferredRestoreStarted\(restoreStartedClients, restored, \{/, 'the announce uses the re-derived set');
  assert.doesNotMatch(text, /for \(const client of existingClients\) \{\s*if \(client && client\.readyState === 1\) \{\s*wsOutbound\._wsSend\(client, JSON\.stringify\(\{\s*type: 'session-restore-started'/,
    'no stale-slice iteration of the started frame remains');
  // The senders are passed IN, and the two helpers are module-scope siblings (not nested), so
  // `_startDeferredRestoreSessionNow` stays inside its function-size budget. They are pure functions
  // of their arguments, which is what lets a bare vm sandbox that slices them out of the composed
  // source (tests/terminal-bootstrap-deferred-serves-snapshot.test.js) resolve everything.
  // The sliced text is the reassembled logical source, so `wsOutbound._wsSend` / `cachedSnapshot.sendCachedSnapshot`
  // read as the bare `_wsSend` / `sendCachedSnapshot` that this sandbox (and the other one) provides.
  assert.match(text, /\}, _wsSend, sendCachedSnapshot\);/, 'the announce gets its senders as arguments');
  assert.doesNotMatch(text, /function _deferredRestoreStartedClients\(/, 'the helpers are not nested inside the sliced function');
  const recipientsHelper = extractFunctionSource(server, '_deferredRestoreStartedClients', { kind: 'function', sourcePath: SERVER_PATH }).text;
  const announceHelper = extractFunctionSource(server, '_announceDeferredRestoreStarted', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(recipientsHelper, /^function _deferredRestoreStartedClients\(prePipeline, placeholder, restored\) \{/);
  assert.match(announceHelper, /^function _announceDeferredRestoreStarted\(recipients, restored, announceOpts, sendFrame, sendSnapshot\) \{/);
  for (const helper of [recipientsHelper, announceHelper]) {
    assert.doesNotMatch(helper, /\bwsOutbound\b|\bcachedSnapshot\b/, 'no module-scope collaborator is referenced directly');
  }
});


test('source: the replay check is async (fs.promises) — no sync fs call is added to the main thread', () => {
  const text = extractFunctionSource(server, '_startDeferredRestoreSessionNow', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(text, /agentCliUpdateWait\.revalidateAgentCliBlock\(/);
  assert.doesNotMatch(text, /resume-blocked-revalidated/, 'the record lives in the lib seam, not inline');
  assert.doesNotMatch(text, /\b(?:readdirSync|statSync|existsSync|accessSync)\s*\(/);
});
