'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');

const { ActionMemoryStore } = require('../coding/action-memory-store');
const {
  ActionMemoryOwnerStore,
  ActionMemoryWriterClient,
  buildLiveActionMemoryEntry,
  closeSharedActionMemoryWriterClient,
  getSharedActionMemoryWriterClient,
  setSharedActionMemoryWriterClient,
} = require('../lib/action-memory-writer-client');
const { ActionMemoryPolicy } = require('../coding/action-memory-policy');
const TEST_REAL_CHILD_STARTUP_TIMEOUT_MS = 30_000;

function tempPaths(prefix = 'memda-action-memory-live-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    dbPath: path.join(dir, 'action-memory.db'),
    artifactsDir: path.join(dir, 'artifacts'),
  };
}

test('real action-memory owner persists successful and failed live-session outcomes', async () => {
  const paths = tempPaths();
  const client = new ActionMemoryWriterClient({
    ...paths,
    startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS,
    logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    assert.equal(client.enqueueToolOutcome({
      sessionId: 'live-session-1',
      toolCallId: 'tool-ok',
      tool: 'run_shell',
      input: { command: 'npm test' },
      context: { taskText: 'verify the fix', repoKey: '/repo/a', intent: 'verify' },
      model: { provider: 'anthropic', modelId: 'claude-test' },
      outcome: { success: true, status: 'succeeded', durationMs: 42 },
    }), true);
    assert.equal(client.enqueueToolOutcome({
      sessionId: 'live-session-1',
      toolCallId: 'tool-fail',
      tool: 'run_shell',
      input: { command: 'npm run missing' },
      context: { taskText: 'verify the fix', repoKey: '/repo/a', intent: 'verify' },
      model: { provider: 'anthropic', modelId: 'claude-test' },
      outcome: { success: false, status: 'failed', error: 'exit 1', durationMs: 17 },
    }), true);
    const drained = await client.drain();
    assert.equal(drained.pendingClientRequests, 0);
    await client.close();

    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      const rows = store.requireDb().prepare(`
        SELECT source_kind, source_session_id, source_tool_call_id, outcome_status
        FROM action_memory_entries
        ORDER BY source_tool_call_id
      `).all();
      assert.deepEqual(rows, [
        { source_kind: 'live-session', source_session_id: 'live-session-1', source_tool_call_id: 'tool-fail', outcome_status: 'failed' },
        { source_kind: 'live-session', source_session_id: 'live-session-1', source_tool_call_id: 'tool-ok', outcome_status: 'succeeded' },
      ]);
      const positive = store.searchActionMemoryCandidates({ toolName: 'run_shell', positiveOnly: true, limit: 10 });
      assert.deepEqual(positive.map((candidate) => candidate.sourceToolCallId), ['tool-ok']);
    } finally {
      store.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('live entry is allowlisted, byte bounded, and redacts credentials without retaining tool output', () => {
  const entry = buildLiveActionMemoryEntry({
    sessionId: 's-secret',
    toolCallId: 'tc-secret',
    tool: 'run_shell',
    input: {
      command: "curl -H 'Authorization: Bearer top-secret-token' https://example.test",
      password: 'hunter2',
      ignored_private_blob: 'x'.repeat(100_000),
    },
    context: {
      taskText: 'deploy with token=private-value',
      repoKey: '/Users/example-alice/private-repo',
      intent: 'deploy',
      metadata: { mode: 'build', apiKey: 'sk-private' },
      arbitrary: 'must not survive',
    },
    model: { provider: 'anthropic', modelId: 'claude', apiKey: 'private' },
    outcome: {
      success: false,
      status: 'failed',
      error: 'Cookie: sid=private-cookie',
      result: { stdout: 'private tool output must not be retained' },
      durationMs: 3,
    },
  });
  const encoded = JSON.stringify(entry);
  assert.ok(Buffer.byteLength(encoded, 'utf8') <= 16 * 1024);
  assert.equal(entry.source.kind, 'live-session');
  assert.equal(entry.action.input.password, '[REDACTED]');
  assert.doesNotMatch(encoded, /top-secret-token|hunter2|private-value|private-cookie|private tool output|sk-private/);
  assert.doesNotMatch(encoded, /arbitrary|apiKey/);
  assert.match(encoded, /\[REDACTED\]/);
});

test('live redaction covers basic auth, multi-cookie headers, auth tokens, and key material', () => {
  const entry = buildLiveActionMemoryEntry({
    sessionId: 's-redact-shapes',
    toolCallId: 'tc-redact-shapes',
    tool: 'run_shell',
    input: {
      command: [
        "curl -H 'Authorization: Basic dXNlcjpwYXNz' -H 'Cookie: sid=one; csrf=two' https://example.test",
        'npm config set //registry.example.test/:_authToken=npm_private',
        'echo ghp_abcdefghijklmnopqrstuvwxyz1234567890',
        'echo sk-proj-abcdefghijklmnopqrstuvwxyz',
        'echo -----BEGIN PRIVATE KEY----- private-key-bytes -----END PRIVATE KEY-----',
      ].join(' && '),
      args: { accessToken: 'nested_access_private', refresh_token: 'nested_refresh_private' },
    },
    outcome: { success: true },
  });
  const encoded = JSON.stringify(entry);
  assert.doesNotMatch(encoded, /dXNlcjpwYXNz|sid=one|csrf=two|npm_private|ghp_abcdefghijklmnopqrstuvwxyz|sk-proj-abcdefghijklmnopqrstuvwxyz|private-key-bytes|nested_access_private|nested_refresh_private/);
  assert.match(encoded, /\[REDACTED\]/);
});

test('live redaction covers JSON credentials, generic credential env vars, shell flags, and positional argv', () => {
  const entry = buildLiveActionMemoryEntry({
    sessionId: 's-redact-structured',
    toolCallId: 'tc-redact-structured',
    tool: 'run_shell',
    input: {
      command: '{"password":"json_hunter2"} CUSTOM_CREDENTIAL=env_hunter2 --password flag_hunter2',
      args: ['deploy', '--token', 'argv_hunter2'],
    },
    context: { taskText: 'Recover {"credential":"context_hunter2"}' },
    outcome: { success: false, error: '--client-secret error_hunter2' },
  });
  const encoded = JSON.stringify(entry);
  for (const secret of ['json_hunter2', 'env_hunter2', 'flag_hunter2', 'argv_hunter2', 'context_hunter2', 'error_hunter2']) {
    assert.doesNotMatch(encoded, new RegExp(secret));
  }
  assert.match(encoded, /\[REDACTED\]/);
});

test('live entry enforces the hard byte bound after compacting every allowed context and model field', () => {
  const huge = 'allowed-field-value-'.repeat(300);
  const entry = buildLiveActionMemoryEntry({
    sessionId: huge,
    toolCallId: huge,
    rowId: huge,
    id: huge,
    timestamp: huge,
    tool: huge,
    input: Object.fromEntries([
      'command', 'file_path', 'path', 'target_file', 'old_string', 'new_string', 'patch',
      'content', 'query', 'description', 'args', 'options',
    ].map((key) => [key, huge])),
    context: Object.fromEntries([
      'familyId', 'workflowFamilyId', 'repoKey', 'repo', 'intent', 'intendedTool',
      'taskText', 'task', 'taskPreview', 'sequence', 'stateSequence', 'lastTool',
      'toolCatalogId', 'sessionId', 'cwd',
    ].map((key) => [key, huge])),
    model: Object.fromEntries(['provider', 'providerId', 'modelId', 'model', 'name', 'toolFormat'].map((key) => [key, huge])),
    outcome: { success: false, error: huge, resultType: huge },
  });
  const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
  assert.ok(bytes <= 16 * 1024, `entry must be <= 16 KiB, got ${bytes}`);
});

test('owner IPC and persisted side artifact contain redactions, never raw command or error credentials', async () => {
  const paths = tempPaths('memda-action-memory-persisted-redaction-');
  const client = new ActionMemoryWriterClient({
    ...paths, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    assert.equal(client.enqueueToolOutcome({
      sessionId: 's-persist-redact',
      toolCallId: 'tc-persist-redact',
      tool: 'run_shell',
      input: { command: "curl -H 'Authorization: Bearer bearer_private_value' https://example.test" },
      outcome: { success: false, error: 'Cookie: sid=cookie_private; csrf=csrf_private' },
    }), true);
    await client.close();
    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      const row = store.requireDb().prepare('SELECT payload_artifact_path, payload_preview FROM action_memory_entries').get();
      const artifact = fs.readFileSync(row.payload_artifact_path, 'utf8');
      const persisted = `${row.payload_preview}\n${artifact}`;
      assert.doesNotMatch(persisted, /bearer_private_value|cookie_private|csrf_private/);
      assert.match(persisted, /\[REDACTED\]/);
    } finally {
      store.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('bounded enqueue rejects backpressure observably', async () => {
  const paths = tempPaths('memda-action-memory-backpressure-');
  const events = [];
  const client = new ActionMemoryWriterClient({
    ...paths,
    maxPending: 1,
    startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS,
    onEvent: (event) => events.push(event),
    logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    // The property is the accepted/rejected outcome (the queue is full on the
    // second call, backpressure is counted and signalled), not how long the
    // first enqueue took (no CPU-time verdicts).
    assert.equal(client.enqueueToolOutcome({
      sessionId: 's', toolCallId: 'a', tool: 'read_file', input: { file_path: 'a.js' }, outcome: { success: true },
    }), true);
    assert.equal(client.enqueueToolOutcome({
      sessionId: 's', toolCallId: 'b', tool: 'read_file', input: { file_path: 'b.js' }, outcome: { success: true },
    }), false);
    assert.equal(client.getStatus().droppedBackpressure, 1);
    assert.ok(events.some((event) => event.type === 'action_memory_writer_backpressure'));
    await client.drain();
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('unexpected owner exit is observable and an explicit restart restores service', async () => {
  const paths = tempPaths('memda-action-memory-crash-');
  const workerPath = path.join(paths.dir, 'crashing-worker.js');
  fs.writeFileSync(workerPath, `
    process.send({ type: 'ready' });
    process.on('message', (message) => {
      if (message.type === 'request') process.exit(23);
      if (message.type === 'close') process.send({ type: 'closed' }, () => process.disconnect());
    });
  `);
  const events = [];
  const client = new ActionMemoryWriterClient({
    ...paths,
    workerPath,
    onEvent: (event) => events.push(event),
    logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    assert.equal(client.enqueueToolOutcome({
      sessionId: 's-crash', toolCallId: 'tc-crash', tool: 'read_file', input: { file_path: 'a.js' }, outcome: { success: true },
    }), true);
    await waitFor(() => client.getStatus().ready === false && client.getStatus().lastError);
    assert.ok(events.some((event) => event.type === 'action_memory_writer_error'));
    await client.start();
    assert.equal(client.getStatus().ready, true);
    assert.equal(client.getStatus().restarts, 1);
    assert.equal(client.getStatus().lastError, '');
    assert.equal(client.getStatus().lastErrorCode, '');
    assert.notEqual(client.getStatus().lastStartedPid, null);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('never-ready owner startup times out, is reaped, and the next start can retry', async () => {
  const paths = tempPaths('memda-action-memory-start-timeout-');
  const countPath = path.join(paths.dir, 'starts.txt');
  const workerPath = path.join(paths.dir, 'never-ready-then-ready.js');
  fs.writeFileSync(workerPath, `
    const fs = require('node:fs');
    const countPath = ${JSON.stringify(countPath)};
    const count = Number(fs.existsSync(countPath) ? fs.readFileSync(countPath, 'utf8') : 0) + 1;
    fs.writeFileSync(countPath, String(count));
    if (count === 1) setInterval(() => {}, 1000);
    else {
      process.send({ type: 'ready', status: { pid: process.pid } });
      process.on('message', (message) => {
        if (message.type === 'close') process.send({ type: 'closed' }, () => process.disconnect());
      });
    }
  `);
  const events = [];
  const client = new ActionMemoryWriterClient({
    ...paths,
    workerPath,
    // The startup timeout IS the subject of this case, and it is one-sided: the
    // first fixture process never sends 'ready' and never exits on its own, so
    // only that timer can settle start().
    /* timing-keep: one-sided — the first fixture worker never sends ready, so no real event can win the race */
    startupTimeoutMs: 2_000,
    onEvent: (event) => events.push(event),
    logger: { warn() {}, error() {} },
  });
  try {
    // The rejection itself is the verdict; no test-side race timer is needed
    // (the wait is bounded by the file's hang guard).
    await assert.rejects(
      client.start(),
      (error) => error?.code === 'ACTION_MEMORY_WRITER_START_TIMEOUT',
    );
    const timedOutPid = client.getStatus().lastStartedPid;
    assert.ok(Number.isInteger(timedOutPid));
    assert.throws(() => process.kill(timedOutPid, 0), (error) => error?.code === 'ESRCH');
    assert.equal(client.getStatus().ready, false);
    assert.match(client.getStatus().lastError, /start timed out/i);
    assert.ok(events.some((event) => event.code === 'ACTION_MEMORY_WRITER_START_TIMEOUT'));

    // The first bound is intentionally shorter than a normal Node fork can
    // reliably boot. Keep the retry bounded too, but give the ready worker a
    // realistic startup budget.
    client.startupTimeoutMs = TEST_REAL_CHILD_STARTUP_TIMEOUT_MS;
    await client.start();
    assert.equal(client.getStatus().ready, true);
    assert.notEqual(client.getStatus().workerPid, timedOutPid);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('close drains every accepted live row before the owner exits', async () => {
  const paths = tempPaths('memda-action-memory-close-drain-');
  const client = new ActionMemoryWriterClient({
    ...paths, maxPending: 32, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    for (let index = 0; index < 20; index += 1) {
      assert.equal(client.enqueueToolOutcome({
        sessionId: 's-drain', toolCallId: `tc-${index}`, tool: 'read_file', input: { file_path: `${index}.js` }, outcome: { success: true },
      }), true);
    }
    const closed = await client.close();
    assert.equal(closed.pendingClientRequests, 0);
    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      assert.equal(store.requireDb().prepare('SELECT count(*) AS count FROM action_memory_entries').get().count, 20);
    } finally {
      store.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('owner-backed exemplar retrieval injects a nonempty row and persists exactly one selection audit', async () => {
  const paths = tempPaths('memda-action-memory-owner-recall-');
  const client = new ActionMemoryWriterClient({
    ...paths, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  try {
    await client.start();
    assert.equal(client.enqueueToolOutcome({
      sessionId: 'source-session',
      toolCallId: 'source-tool',
      tool: 'run_shell',
      input: { command: 'npm test' },
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      outcome: { success: true, status: 'verified_passed', verified: true },
    }), true);
    await client.drain();
    const policy = new ActionMemoryPolicy({ store: new ActionMemoryOwnerStore(client), mode: 'exemplar' });
    const retrieved = await policy.retrieveExemplars({
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      toolName: 'run_shell',
      sessionId: 'current-session',
      prompt: 'verify repo',
      auditInjection: true,
    });
    assert.equal(retrieved.exemplars.length, 1);
    assert.match(retrieved.text, /npm test/);
    await client.drain();
    assert.equal(client.enqueueToolOutcome({
      sessionId: 'source-session-2',
      toolCallId: 'source-tool-2',
      tool: 'run_shell',
      input: { command: 'npm run lint' },
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      outcome: { success: true, status: 'verified_passed', verified: true },
    }), true);
    await client.drain();
    const replayed = await policy.retrieveExemplars({
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      toolName: 'run_shell',
      sessionId: 'current-session',
      prompt: 'verify repo',
      auditInjection: true,
    });
    assert.equal(replayed.exemplars.length, 2);
    await policy.retrieveExemplars({
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      toolName: 'run_shell', sessionId: 'current-session', prompt: 'different prompt', auditInjection: true,
    });
    await policy.retrieveExemplars({
      context: { taskText: 'verify repo', repoKey: 'repo-a', intent: 'verify', familyId: 'build' },
      toolName: 'run_shell', sessionId: 'different-session', prompt: 'verify repo', auditInjection: true,
    });
    await client.drain();
    await client.close();

    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      const audits = store.requireDb().prepare('SELECT mode, session_id, candidate_count, selected_entry_id, selected_score, reason FROM action_memory_selection_log').all();
      assert.equal(audits.length, 3, 'candidate changes must not change identity; prompt/session changes must');
      const firstAudit = audits.find((row) => row.session_id === 'current-session' && row.candidate_count === 1);
      assert.equal(firstAudit.mode, 'exemplar');
      assert.match(firstAudit.selected_entry_id, /^live_/);
      assert.ok(Number.isFinite(firstAudit.selected_score));
      assert.equal(firstAudit.reason, 'exemplars_injected');
    } finally {
      store.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('runAgentLoop persists honest success and failure rows through the real shared owner', async () => {
  const paths = tempPaths('memda-action-memory-real-run-');
  const client = new ActionMemoryWriterClient({
    ...paths, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  const previousShared = getSharedActionMemoryWriterClient();
  const previousAllow = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const previousSessions = process.env.MEMDA_SESSION_DIR;
  try {
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    process.env.MEMDA_SESSION_DIR = path.join(paths.dir, 'sessions');
    await client.start();
    setSharedActionMemoryWriterClient(client);
    const orchestrator = require('../coding-orchestrator');
    const { CodingMiddleware } = require('../tools/coding-middleware');
    const middleware = new CodingMiddleware();
    await middleware.registerTool('live_success', {
      description: 'Succeed for live action-memory E2E.',
      input_schema: { type: 'object', properties: { value: { type: 'string' } } },
      execute: async ({ value }) => ({ value, ok: true }),
    });
    await middleware.registerTool('live_failure', {
      description: 'Fail for live action-memory E2E.',
      input_schema: { type: 'object', properties: { value: { type: 'string' } } },
      execute: async () => { throw new Error('expected live tool failure'); },
    });
    let turn = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', data: { id: 'tc-real-success', name: 'live_success', input: { value: 'ok' } } };
          yield { type: 'tool_call', data: { id: 'tc-real-failure', name: 'live_failure', input: { value: 'fail' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'handled both outcomes' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', model: 'fake-1', provider: 'fake' } };
      },
    };
    const result = await orchestrator.runAgentLoop('exercise live action memory', {
      cwd: paths.dir,
      provider,
      model: 'fake-1',
      middleware,
      tools: [
        { name: 'live_success', input_schema: { type: 'object' } },
        { name: 'live_failure', input_schema: { type: 'object' } },
      ],
      actionMemoryAuditWrites: true,
      actionMemoryWriter: client,
      actionMemoryDbPath: paths.dbPath,
      actionMemoryArtifactsDir: paths.artifactsDir,
      maxTurns: 3,
      benchmark: true,
      chatSessionId: 'conversation-real',
      currentMessageId: 'source-real',
      currentTurnId: 'turn-real',
      contentGeneration: 4,
    });
    // Preserve the actual verdict inputs if this assertion recurs; success alone
    // cannot distinguish a skipped finalizer from a passing completion gate.
    const completionGate = Array.isArray(result.finalization?.gates)
      ? result.finalization.gates.find(gate => gate.name === 'completion_audit') : null;
    const verdictFacts = {
      status: result.status,
      stoppedEarly: result.stoppedEarly?.reason,
      finalizationPresent: result.finalization != null,
      finalizationSuccess: result.finalization?.success,
      completionAudit: result.completionAudit,
      completionGate,
    };
    assert.equal(result.success, false,
      `a failed tool plus unverified completion must not become run success; ${JSON.stringify(verdictFacts)}`);
    // Pre-existing at HEAD this asserted 'verification_failed' (and was
    // already broken there too — HEAD actually produced
    // 'verification_unavailable', a reason string the branch's
    // verification-outcome split retired entirely). No verify command is
    // configured in this fixture, so the verification gate is
    // not-applicable/unverified and never blocks; the run is stopped by the
    // completion_audit gate instead, because a tool call genuinely failed
    // and the audit cannot attest the requested work is proven done.
    assert.equal(result.stoppedEarly?.reason, 'completion_audit');
    await client.drain();
    setSharedActionMemoryWriterClient(null);
    await client.close();
    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      const rows = store.requireDb().prepare(`
        SELECT source_kind, source_session_id, source_tool_call_id, outcome_status,
          conversation_session_id, source_message_id, source_turn_id, content_generation
        FROM action_memory_entries
        WHERE source_session_id = ?
        ORDER BY source_tool_call_id
      `).all(result.sessionId);
      assert.deepEqual(rows, [
        { source_kind: 'live-session', source_session_id: result.sessionId, source_tool_call_id: 'tc-real-failure', outcome_status: 'failed', conversation_session_id: 'conversation-real', source_message_id: 'source-real', source_turn_id: 'turn-real', content_generation: 4 },
        { source_kind: 'live-session', source_session_id: result.sessionId, source_tool_call_id: 'tc-real-success', outcome_status: 'succeeded', conversation_session_id: 'conversation-real', source_message_id: 'source-real', source_turn_id: 'turn-real', content_generation: 4 },
      ]);
    } finally {
      store.close();
    }
  } finally {
    if (getSharedActionMemoryWriterClient() === client) setSharedActionMemoryWriterClient(null);
    await client.close().catch(() => {});
    if (previousShared) setSharedActionMemoryWriterClient(previousShared);
    if (previousAllow === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllow;
    if (previousSessions === undefined) delete process.env.MEMDA_SESSION_DIR;
    else process.env.MEMDA_SESSION_DIR = previousSessions;
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('near-limit live payload collection and enqueue completes every accepted entry across interleaved sessions', async () => {
  const paths = tempPaths('memda-action-memory-live-perf-');
  const client = new ActionMemoryWriterClient({
    ...paths, maxPending: 256, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  const nearLimit = {
    tool: 'apply_patch',
    input: {
      patch_text: 'p'.repeat(7000),
      old_string: 'o'.repeat(2200),
      new_string: 'n'.repeat(2200),
    },
    context: { taskText: 't'.repeat(1400), repoKey: 'repo-perf', intent: 'edit' },
    outcome: { success: true, status: 'succeeded' },
  };
  try {
    const built = buildLiveActionMemoryEntry({ ...nearLimit, sessionId: 'warm', toolCallId: 'warm' });
    const bytes = Buffer.byteLength(JSON.stringify(built), 'utf8');
    assert.ok(bytes >= 12 * 1024 && bytes <= 16 * 1024, `fixture must exercise near-limit serialization, got ${bytes} bytes`);
    await client.start();
    let accepted = 0;
    for (let index = 0; index < 8; index += 1) {
      assert.equal(client.enqueueToolOutcome({ ...nearLimit, sessionId: 'warm', toolCallId: `warm-${index}` }), true);
      accepted += 1;
    }
    await client.drain();

    for (let batch = 0; batch < 6; batch += 1) {
      for (let index = 0; index < 16; index += 1) {
        assert.equal(client.enqueueToolOutcome({
          ...nearLimit,
          sessionId: `parallel-session-${index % 8}`,
          toolCallId: `batch-${batch}-call-${index}`,
        }), true);
        accepted += 1;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Work counter instead of a CPU budget: every accepted near-limit
    // payload must actually reach the owner, and nothing may still be pending.
    const drained = await client.drain();
    assert.equal(drained.completed, accepted, `every accepted near-limit enqueue must complete (${accepted} accepted)`);
    assert.equal(drained.pendingClientRequests, 0);
    await client.close();
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('shared owner close is single-flight and clears the daemon singleton after draining', async () => {
  let closeCalls = 0;
  let finishClose;
  const fake = {
    enqueueToolOutcome() { return true; },
    async close() {
      closeCalls += 1;
      await new Promise((resolve) => { finishClose = resolve; });
      return { pendingClientRequests: 0, completed: 3 };
    },
  };
  setSharedActionMemoryWriterClient(fake);
  assert.strictEqual(getSharedActionMemoryWriterClient(), fake);
  const first = closeSharedActionMemoryWriterClient();
  const second = closeSharedActionMemoryWriterClient();
  await waitFor(() => closeCalls === 1);
  finishClose();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(closeCalls, 1);
  assert.deepEqual(firstResult, { pendingClientRequests: 0, completed: 3 });
  assert.deepEqual(secondResult, firstResult);
  assert.equal(getSharedActionMemoryWriterClient(), null);
});

test('agent prestarts one shared action-memory owner before serving and drains it on shutdown and fatal boot', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
  const createAt = source.indexOf('const actionMemoryWriterClient = new ActionMemoryWriterClient');
  const startAt = source.indexOf('await actionMemoryWriterClient.start()');
  const shareAt = source.indexOf('setSharedActionMemoryWriterClient(actionMemoryWriterClient)');
  const serveAt = source.indexOf('httpServer = startServer()');
  assert.ok(createAt >= 0 && createAt < startAt);
  assert.ok(startAt < shareAt);
  assert.ok(shareAt < serveAt, 'writer must be ready before coding HTTP traffic is accepted');
  assert.match(source, /const shutdown = async \((?:signal)?\) =>[\s\S]*await closeSharedActionMemoryWriterClient\(\)[\s\S]*brain\.closeDb/);
  assert.match(source, /main\(\)\.catch\(async err =>[\s\S]*await closeSharedActionMemoryWriterClient\(\)/);
});

// Merged from an earlier action-memory repo-identity test file
// (≥ 80 % surface pair).
//
// The gap: action-memory-store.js kept keying by raw cwd/`git
// rev-parse --show-toplevel` (coding-orchestrator.js's `actionMemoryContextForCall`),
// never routed through coding/repo-identity.js's canonicalRepoKey (the
// --git-common-dir collapse the journal already uses). One
// repo checked out as several linked worktrees therefore wrote action
// memory under several DIFFERENT repo_key values — the main checkout,
// .memda/worktrees/<one>, and .memda/worktrees/<two> each held separate rows
// for the SAME repo, so a run in one worktree could never see what a run in a
// sibling worktree of the same repo already learned.
//
// This test proves the fix end to end through runAgentLoop: two runs in two
// REAL linked git worktrees of the same repo write action-memory rows under
// the SAME repo_key.
function git(args, cwd) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8' }).trim();
}

test('two linked worktrees of the same repo write action memory under the same canonical repo_key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repo-identity-'));
  const mainRepo = path.join(root, 'main');
  const worktree = path.join(root, 'linked-worktree');
  fs.mkdirSync(mainRepo);
  git(['init'], mainRepo);
  git(['config', 'user.email', 'test@example.com'], mainRepo);
  git(['config', 'user.name', 'Test'], mainRepo);
  fs.writeFileSync(path.join(mainRepo, 'README.md'), '# fixture\n');
  git(['add', '.'], mainRepo);
  git(['commit', '-m', 'init'], mainRepo);
  git(['branch', 'side'], mainRepo);
  git(['worktree', 'add', worktree, 'side'], mainRepo);
  const canonicalMainRepo = fs.realpathSync(mainRepo);

  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repo-identity-db-'));
  const paths = { dir: dbDir, dbPath: path.join(dbDir, 'action-memory.db'), artifactsDir: path.join(dbDir, 'artifacts') };
  const client = new ActionMemoryWriterClient({
    ...paths, startupTimeoutMs: TEST_REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
  });
  const previousShared = getSharedActionMemoryWriterClient();
  try {
    await client.start();
    setSharedActionMemoryWriterClient(client);
    const orchestrator = require('../coding-orchestrator');
    const { CodingMiddleware } = require('../tools/coding-middleware');
    const middleware = new CodingMiddleware();
    await middleware.registerTool('probe', {
      description: 'Probe for action-memory repo identity.',
      input_schema: { type: 'object', properties: { value: { type: 'string' } } },
      execute: async ({ value }) => ({ value, ok: true }),
    });
    const providerFor = (toolCallId) => ({
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: toolCallId, name: 'probe', input: { value: 'x' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
      },
    });
    const commonOpts = {
      model: 'fake-1',
      middleware,
      tools: [{ name: 'probe', input_schema: { type: 'object' } }],
      actionMemoryAuditWrites: true,
      actionMemoryWriter: client,
      actionMemoryDbPath: paths.dbPath,
      actionMemoryArtifactsDir: paths.artifactsDir,
      maxTurns: 1,
      benchmark: true,
    };
    const runMain = await orchestrator.runAgentLoop('probe from main repo', {
      ...commonOpts, cwd: mainRepo, chatSessionId: 'repo-identity-main', provider: providerFor('tc-main'),
    });
    const runWorktree = await orchestrator.runAgentLoop('probe from linked worktree', {
      ...commonOpts, cwd: worktree, chatSessionId: 'repo-identity-worktree', provider: providerFor('tc-worktree'),
    });
    await client.drain();
    setSharedActionMemoryWriterClient(null);
    await client.close();

    const store = new ActionMemoryStore({ ...paths, logger: { warn() {} } }).init();
    try {
      const rows = store.requireDb().prepare(`
        SELECT source_session_id, repo_key FROM action_memory_entries
        WHERE source_session_id IN (?, ?)
        ORDER BY source_session_id
      `).all(runMain.sessionId, runWorktree.sessionId);
      assert.equal(rows.length, 2, `expected one row per run, got: ${JSON.stringify(rows)}`);
      const [mainRow, worktreeRow] = rows[0].source_session_id === runMain.sessionId ? rows : [rows[1], rows[0]];
      assert.equal(mainRow.repo_key, canonicalMainRepo, 'main checkout writes under its canonical repo key');
      assert.equal(worktreeRow.repo_key, canonicalMainRepo, 'linked worktree must collapse onto the SAME canonical repo key as the main checkout');
    } finally {
      store.close();
    }
  } finally {
    if (getSharedActionMemoryWriterClient() === client) setSharedActionMemoryWriterClient(null);
    await client.close().catch(() => {});
    if (previousShared) setSharedActionMemoryWriterClient(previousShared);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});
