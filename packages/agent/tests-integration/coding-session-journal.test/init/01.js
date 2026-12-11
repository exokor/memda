'use strict';
const S = require('../state');
const pjournalInput = require('../parts/01-journal-input');
const test = require('node:test');
const assert = require('node:assert/strict');





{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../../../tests/helpers/coding-world'); S.cloneWorld = __split_t.cloneWorld; }

S.journal = {};
try { S.journal = require('../../../coding/session-journal'); } catch {}
{ const __split_t = S.journal; S.MAX_SERIALIZED_ENTRY_BYTES = __split_t.MAX_SERIALIZED_ENTRY_BYTES; S.buildJournalEntry = __split_t.buildJournalEntry; S.buildJournalSegment = __split_t.buildJournalSegment; S.createJournalNarrativePolisher = __split_t.createJournalNarrativePolisher; S.createInlineJournalDispatcher = __split_t.createInlineJournalDispatcher; S.createJournalRetryConsumer = __split_t.createJournalRetryConsumer; S.createJournalWriteDispatcher = __split_t.createJournalWriteDispatcher; S.persistJournalEntry = __split_t.persistJournalEntry; S.readRecoveryTranscriptRecords = __split_t.readRecoveryTranscriptRecords; S.replayJournalRetryMarkers = __split_t.replayJournalRetryMarkers; S.reconstructJournalInputFromTranscript = __split_t.reconstructJournalInputFromTranscript; S.recoverTerminalJournalFromTranscript = __split_t.recoverTerminalJournalFromTranscript; S.scheduleJournalEntry = __split_t.scheduleJournalEntry; S.scheduleRunJournal = __split_t.scheduleRunJournal; S.terminalStatusForRun = __split_t.terminalStatusForRun; }

test('optional journal narrative uses one fast-model call and prepends bounded evidence', async () => {
  assert.equal(typeof S.createJournalNarrativePolisher, 'function', 'journal narrative polisher must be exported');
  const calls = [];
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat(request) {
        calls.push(request);
        return {
          content: 'The parser repair is complete and its focused regression suite passes. The repository is ready for the next integration step.',
        };
      },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: false, reason: 'fixture-budget-ok' }),
    // No timeoutMs: this provider answers at once, so the polisher's own
    // production deadline is never the verdict.
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput({
    request: 'Fix the parser without inventing evidence.',
  }));

  const polished = await polisher(deterministic);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'claude-haiku-fixture');
  assert.equal(calls[0].maxTokens, 220);
  assert.match(calls[0].system, /2 or 3 concise sentences/i);
  assert.match(calls[0].system, /untrusted evidence/i);
  assert.match(polished.content, /^## Narrative\nThe parser repair is complete/);
  assert.match(polished.content, /# Coding journal — done/);
  assert.ok(polished.content.length <= 1500, `polished journal body must be bounded, got ${polished.content.length}`);
  assert.equal(polished.content_raw, polished.content);
  const metadata = JSON.parse(polished.metadata);
  assert.equal(metadata.narrative, 'The parser repair is complete and its focused regression suite passes. The repository is ready for the next integration step.');
  assert.equal(metadata.narrative_model, 'claude-haiku-fixture');
  assert.equal(metadata.runId, 'run-1');
  assert.equal(metadata.terminalStatus, 'done');
});

test('journal narrative skips under provider budget pressure without changing deterministic evidence', async () => {
  let calls = 0;
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat() {
        calls += 1;
        return { content: 'This must not be called.' };
      },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: true, reason: 'provider-backpressure' }),
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput());

  const result = await polisher(deterministic);

  assert.equal(calls, 0);
  assert.deepEqual(result, deterministic);
});

test('journal narrative provider failure falls back to deterministic evidence without rejecting', async () => {
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat() { throw new Error('fixture provider unavailable'); },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: false }),
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput());
  let result;

  await assert.doesNotReject(async () => {
    result = await polisher(deterministic);
  });
  assert.deepEqual(result, deterministic);
});

test('journal narrative timeout returns deterministic evidence within the configured deadline', async () => {
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      chat() { return new Promise(() => {}); },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: false }),
    /* timing-keep: one-sided; the stub provider never settles, so only the polisher's own deadline can end the race */
    timeoutMs: 10,
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput());
  // No real-timer guard: the polisher's own 10 ms deadline is the only clock (the
  // timer may fire late under load and the verdict holds). If the deadline were not
  // enforced this would hang to the file timeout, which is a fail; a wall-clock race
  // guard was load-sensitive without adding any evidence.
  const result = await polisher(deterministic);

  assert.deepEqual(result, deterministic);
});

test('scheduleRunJournal applies the optional narrative before the durable dispatch', async () => {
  let dispatched = null;
  let polishCalls = 0;
  const result = await S.scheduleRunJournal({
    ...pjournalInput.journalInput(),
    result: { success: true, status: 'done', changedFiles: ['src/parser.js'] },
  }, {
    dispatcher: {
      async dispatchEntry(entry) { dispatched = entry; return { id: 'stored-journal' }; },
      async dispatchSegment() { return null; },
    },
    async narrativePolisher(entry) {
      polishCalls += 1;
      return { ...entry, content: `POLISHED\n${entry.content}`, content_raw: `POLISHED\n${entry.content}` };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(polishCalls, 1);
  assert.match(dispatched.content, /^POLISHED\n# Coding journal/);
});

// -----------------------------------------------------------------------
// The deferred scheduler's async callback can throw from its own catch
// body — the caller-supplied warning callback is not sealed by the narrative
// fail-open. The scheduler discards the callback's returned Promise, so a throw
// there both strands the public completion and would otherwise surface as a
// process-level unhandled rejection. The wrapper below is the REAL setImmediate
// (the scheduler is never replaced) and observes the real callback body, so the
// escaped rejection is this test's causal assertion rather than a hang or a
// rejected process.
// -----------------------------------------------------------------------
test('a throwing narrative-warning callback cannot reject the scheduled journal callback or strand the completion', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const journalModule = require('../../../coding/session-journal');
  // The REAL error-sink module is required before the scheduler is intercepted,
  // and its real report implementation is delegated to below — the assertion
  // observes the actual production reporting boundary, not a success stub.
  const errorSink = require('../../../lib/error-sink');
  const reports = [];
  const realReport = errorSink.report;
  t.mock.method(errorSink, 'report', function (...args) {
    reports.push(args);
    return Reflect.apply(realReport, this, args);
  });
  const realSetImmediate = global.setImmediate;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-warn-throw-'));
  // Two distinct sentinels: the escaped error must be the warning-callback
  // failure, never the narrative-polisher rejection that failed open.
  const polisherError = Object.assign(new Error('fixture narrative polisher rejected'), { code: 'MEMDA_FIXTURE_POLISHER_REJECTED' });
  const warnError = Object.assign(new Error('fixture logger.warn threw'), { code: 'MEMDA_FIXTURE_WARN_THREW' });
  const dispatchCalls = [];
  const warnMessages = [];
  const scheduledBodies = [];
  let polishCalls = 0;
  let scheduleCalls = 0;
  let capturingSchedule = false;
  let operation = null;
  let completionOutcome = null;

  t.mock.method(global, 'setImmediate', function (callback, ...args) {
    if (!capturingSchedule) return realSetImmediate(callback, ...args);
    scheduleCalls += 1;
    // The real scheduler still runs the real callback unchanged; only the
    // callback's returned Promise is observed, and observing it can never
    // settle (or replace) the production operation.
    return realSetImmediate(function (...callbackArgs) {
      const body = callback(...callbackArgs);
      // Join the body immediately: an escaped rejection is reported by the
      // assertion below, never as a process-level unhandled rejection.
      scheduledBodies.push(Promise.resolve(body).then(
        (value) => ({ status: 'fulfilled', value }),
        (error) => ({ status: 'rejected', error }),
      ));
      return body;
    }, ...args);
  });

  try {
    capturingSchedule = true;
    operation = journalModule.startRunJournal(pjournalInput.journalInput({ runId: 'warn-throw-run' }), {
      // The real scheduler/dispatcher path with a custom one-argument
      // dispatchEntry — no mocked scheduler, operation or dispatch result.
      dispatcher: {
        dispatchEntry(...args) {
          dispatchCalls.push(args);
          return Promise.resolve({ id: 'stored-warn-throw' });
        },
      },
      // The production narrative fail-open path, driven by a rejecting polisher.
      async narrativePolisher() {
        polishCalls += 1;
        throw polisherError;
      },
      // The optional caller-supplied warning callback throws from the catch body.
      logger: { warn(message) { warnMessages.push(String(message)); throw warnError; } },
      // Owned retry-marker backstop only; the explicit dispatcher above is the
      // route actually used, so no DB or env override is needed.
      backstopDir: path.join(tempDir, 'retry'),
    });
    capturingSchedule = false;
    operation.completion.then(
      (value) => { completionOutcome = { status: 'fulfilled', value }; },
      (error) => { completionOutcome = { status: 'rejected', error }; },
    );

    assert.equal(scheduleCalls, 1, 'the deferred scheduler schedules exactly one callback');
    assert.equal(dispatchCalls.length, 0, 'collection and dispatch stay off the scheduling stack');
    assert.equal(scheduledBodies.length, 0, 'the scheduled callback has not run on the caller stack');

    // One real macrotask turn: the real callback then runs for real.
    await new Promise((resolve) => realSetImmediate(resolve));
    assert.equal(scheduledBodies.length, 1, 'exactly one scheduled callback body must be observed');
    const [bodyOutcome] = await Promise.all(scheduledBodies);
    assert.equal(polishCalls, 1, 'the narrative polisher is attempted exactly once');
    assert.equal(warnMessages.length, 1, 'the fail-open path warns exactly once');
    assert.match(warnMessages[0], /narrative polisher failed open/);
    // The warning failure is contained at its own boundary and reported once,
    // independently of the polisher rejection that failed open.
    assert.equal(reports.length, 1, 'the contained warning failure reports exactly once');
    assert.equal(reports[0][0], 'coding-journal');
    assert.equal(reports[0][1], 'narrative-warning');
    assert.equal(reports[0][2], warnError, 'the report carries the actual warning-callback error');
    // The actual callback body has now ENDED, so this causal assertion settles
    // the verdict before the stranded operation is ever joined.
    assert.equal(
      bodyOutcome.status,
      'fulfilled',
      `the scheduled journal callback must not escape; escaped ${bodyOutcome.error?.code || '<no-code>'}: ${bodyOutcome.error?.message || bodyOutcome.error}`,
    );

    await new Promise((resolve) => realSetImmediate(resolve));
    assert.ok(completionOutcome, 'the public completion must settle once the scheduled callback ends');
    assert.equal(completionOutcome.status, 'fulfilled');
    assert.equal(completionOutcome.value.ok, true);
    assert.equal(completionOutcome.value.kind, 'entry');
    assert.equal(completionOutcome.value.retryable, false);
    assert.equal(Object.hasOwn(completionOutcome.value, 'retryMarker'), false, 'a successful dispatch carries no retry marker');
    assert.equal(completionOutcome.value.result?.id, 'stored-warn-throw');
    assert.equal(dispatchCalls.length, 1, 'the failed-open narrative still dispatches exactly once');
    assert.equal(dispatchCalls[0].length, 1, 'the dispatcher stays one-argument');
    assert.equal(dispatchCalls[0][0].source_id, 'coding-journal:session-1:warn-throw-run');
  } finally {
    capturingSchedule = false;
    t.mock.restoreAll(); // the real scheduler is restored before any teardown
    // Join every body that was really scheduled; their observers never reject,
    // and this turn also lets a body scheduled but not yet run still execute.
    await new Promise((resolve) => realSetImmediate(resolve));
    await Promise.all(scheduledBodies);
    // RED-only limitation: the OLD logical completion cannot be joined. Its
    // scheduled callback Promise was discarded by the scheduler and rejected at
    // logger.warn, so `new Promise(resolve => ...)` never resolves. The actual
    // callback has already ENDED (joined above) and it never reached the
    // dispatcher, so no dispatcher, child or native work exists to join; the
    // operation is joined only when it really did settle.
    if (operation && completionOutcome) {
      await operation.completion.then(() => undefined, () => undefined);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('journal narrative default budget gate uses the low-priority provider backpressure job', async () => {
  assert.equal(
    require('../../../llm/provider-backpressure').isLowPriorityLlmJob('coding-journal-narrative'),
    true,
    'the real backpressure gate must classify journal polish as low priority',
  );
  const budgetCalls = [];
  let providerCalls = 0;
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat() { providerCalls += 1; return { content: 'Must be skipped.' }; },
    },
    model: 'claude-haiku-fixture',
    brain: { fixture: true },
    shouldSkipLowPriorityLlmJob(options) {
      budgetCalls.push(options);
      return { skip: true, reason: 'provider-backpressure' };
    },
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput());

  const result = await polisher(deterministic);

  assert.equal(providerCalls, 0);
  assert.equal(budgetCalls.length, 1);
  assert.equal(budgetCalls[0].jobName, 'coding-journal-narrative');
  assert.equal(budgetCalls[0].brain.fixture, true);
  assert.deepEqual(result, deterministic);
});

test('journal narrative resolves the journal-polish role model; a task row pin wins', async () => {
  const providerCalls = [];
  const kv = { memda_provider: 'anthropic' };
  const brain = {
    getKv: (key) => kv[key],
    getModelDefault: (task) => (task === 'journal-polish' ? { model_registry_id: 'anthropic-test:claude-pinned-fixture' } : null),
    getModelRegistryEntry: (id) => (id === 'anthropic-test:claude-pinned-fixture'
      ? { id, model_id: 'claude-pinned-fixture', provider_id: 'anthropic-test', enabled: 1 } : null),
    getModelProvider: (id) => (id === 'anthropic-test' ? { id, type: 'anthropic', enabled: 1 } : null),
  };
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat(request) {
        providerCalls.push(request);
        return { content: 'The parser fix is verified. No blockers remain.' };
      },
    },
    brain,
    budgetGate: () => ({ skip: false }),
  });

  await polisher(S.buildJournalEntry(pjournalInput.journalInput()));

  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].model, 'claude-pinned-fixture');
});

test('runAgentLoop dispatches one fast-model narrative when the coding boundary enables polish', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-narrative-run-')));
  const calls = [];
  let dispatched = null;
  const provider = {
    type: 'anthropic',
    async chat(request) {
      calls.push(request);
      if (/Polish a deterministic coding journal/.test(String(request.system || ''))) {
        return {
          content: 'The requested read-only inspection completed successfully. No blockers or follow-up work remain.',
          model: request.model,
        };
      }
      return {
        content: 'Inspection complete.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'claude-sonnet-fixture',
        provider: 'anthropic',
      };
    },
  };
  try {
    const { runAgentLoop } = require('../../../coding-orchestrator');
    await runAgentLoop('Inspect the repository and answer without tools.', {
      enableMcpTools: false, mcpClient: null, cwd,
      chatSessionId: 'narrative-chat',
      runId: 'narrative-run',
      provider,
      model: 'claude-sonnet-fixture',
      maxTurns: 1,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      verify: false,
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      snapshotService: { captureBefore: async () => null },
      journalNarrativeEnabled: true,
      journalNarrativeModel: 'claude-haiku-fixture',
      // No journalNarrativeTimeoutMs: the fixture provider answers at once, so the
      // polisher's production default is never the verdict.
      awaitTerminalJournal: true,
      journalDispatcher: {
        async dispatchEntry(entry) { dispatched = entry; return { id: 'stored-narrative' }; },
        async dispatchSegment() { return null; },
      },
    });

    const narrativeCalls = calls.filter((request) => /Polish a deterministic coding journal/.test(String(request.system || '')));
    assert.equal(narrativeCalls.length, 1);
    assert.equal(narrativeCalls[0].model, 'claude-haiku-fixture');
    assert.match(dispatched.content, /^## Narrative\nThe requested read-only inspection completed successfully/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('journal narrative normalizes model output to plain text and at most three sentences', async () => {
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat() {
        return { content: '## Summary\n- First verified sentence. Second verified sentence. Third verified sentence. Fourth extra sentence. Fifth extra sentence.' };
      },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: false }),
  });

  const result = await polisher(S.buildJournalEntry(pjournalInput.journalInput()));
  const metadata = JSON.parse(result.metadata);

  assert.equal(metadata.narrative, 'First verified sentence. Second verified sentence. Third verified sentence.');
  assert.doesNotMatch(metadata.narrative, /Summary|Fourth|Fifth|^[-#]/m);
});

test('journal narrative keeps deterministic evidence when the model returns fewer than two sentences', async () => {
  const polisher = S.createJournalNarrativePolisher({
    client: {
      type: 'anthropic',
      async chat() { return { content: 'Only one sentence was returned.' }; },
    },
    model: 'claude-haiku-fixture',
    budgetGate: () => ({ skip: false }),
  });
  const deterministic = S.buildJournalEntry(pjournalInput.journalInput());

  const result = await polisher(deterministic);

  assert.deepEqual(result, deterministic);
});

test('session journal exposes the deterministic builder', () => {
  assert.equal(typeof S.buildJournalEntry, 'function');
});

test('terminalStatusForRun distinguishes done, stopped early, error, and abort', () => {
  assert.equal(typeof S.terminalStatusForRun, 'function');
  assert.equal(S.terminalStatusForRun({ result: { success: true, status: 'finished' } }), 'done');
  assert.equal(S.terminalStatusForRun({ result: { success: false, status: 'stopped_early' } }), 'stopped_early');
  assert.equal(S.terminalStatusForRun({ result: { success: false, status: 'error' } }), 'error');
  assert.equal(S.terminalStatusForRun({ error: Object.assign(new Error('Cancelled'), { code: 'MEMDA_CANCELLED' }) }), 'abort');
});

test('buildJournalEntry creates deterministic bounded markdown and complete structured metadata', () => {
  const input = pjournalInput.journalInput();
  const first = S.buildJournalEntry(input);
  const second = S.buildJournalEntry(input);

  assert.deepEqual(first, second);
  assert.equal(first.source, 'memda-coding');
  assert.equal(first.source_id, 'coding-journal:session-1:run-1');
  assert.equal(first.source_channel, '/repo');
  assert.equal(first.memory_type, 'coding_journal');
  assert.ok(first.content.length <= 1500, `journal body must be bounded, got ${first.content.length}`);
  assert.match(first.content, /Fix the parser/);
  assert.match(first.content, /src\/parser\.js/);

  const metadata = JSON.parse(first.metadata);
  for (const field of [
    'runId', 'sessionId', 'repoKey', 'request', 'terminalStatus', 'changedFiles',
    'commands', 'testEvidence', 'todos', 'commits', 'blockers', 'nextSteps',
    'durationMs', 'tokenUsage', 'trigger_hint',
  ]) {
    assert.ok(Object.hasOwn(metadata, field), `metadata must contain ${field}`);
  }
  assert.equal(metadata.trigger_hint, 'Recall when continuing parser work in /repo');
});

test('normal journals and compaction segments recursively redact every string field', () => {
  const apiKey = 'sk-fixtureJournalSecretValue123456789';
  const bearer = 'fixtureBearerSecretValue123';
  const password = 'fixturePasswordSecretValue123';
  const signature = 'fixtureSignedUrlSecretValue123';
  const secretText = [
    `Authorization: Bearer ${bearer}`,
    `api_key=${apiKey}`,
    `password=${password}`,
    `https://example.invalid/artifact?X-Amz-Signature=${signature}&part=1`,
  ].join(' ');

  const entry = S.buildJournalEntry(pjournalInput.journalInput({
    request: secretText,
    changedFiles: [secretText],
    commands: [secretText],
    testEvidence: [{ command: secretText, detail: secretText, nested: { secret: secretText } }],
    todos: [{ content: secretText, status: secretText }],
    commits: [secretText],
    blockers: [secretText],
    nextSteps: [secretText],
    triggerHint: secretText,
  }));
  const segment = S.buildJournalSegment({
    runId: `run Authorization: Bearer ${bearer}`,
    sessionId: `session api_key=${apiKey}`,
    repoKey: secretText,
    compactionId: `compact password=${password}`,
    internalSessionId: secretText,
    reason: secretText,
    summary: secretText,
    decisionContent: [secretText],
    triggerHint: secretText,
  });

  const serialized = JSON.stringify({ entry, segment });
  for (const secret of [apiKey, bearer, password, signature]) {
    assert.doesNotMatch(serialized, new RegExp(secret), `must redact ${secret}`);
  }
});

test('journal redaction covers headers, URI userinfo, cloud env keys, and PEM private keys', () => {
  const secrets = {
    basic: 'Zml4dHVyZS11c2VyOmZpeHR1cmUtcGFzcw==',
    bearer: 'fixture-bearer-token',
    cookie: 'fixture-session-cookie',
    inlineCookie: 'fixture-inline-session-cookie',
    inlineSetCookie: 'fixture-inline-response-cookie',
    quotedCookie: 'fixture-quoted-session-cookie',
    secondCookie: 'fixture-second-session-cookie',
    userinfo: 'fixture-uri-password',
    awsSecret: 'fixture-aws-secret',
    awsSession: 'fixture-aws-session',
    gcp: 'fixture-gcp-key',
    azure: 'fixture-azure-secret',
    pem: 'fixture-private-key-material',
  };
  const hostile = [
    `Authorization: Basic ${secrets.basic}`,
    `authorization: Bearer ${secrets.bearer}`,
    `Cookie: sid=${secrets.cookie}; theme=dark`,
    `Set-Cookie: sid=${secrets.cookie}; HttpOnly`,
    `curl -H 'Cookie: sid=${secrets.inlineCookie}; theme=dark' https://example.invalid`,
    `curl --header "Set-Cookie: sid=${secrets.inlineSetCookie}; HttpOnly" https://example.invalid`,
    `curl -H 'Cookie: sid="${secrets.quotedCookie}"; theme=${secrets.secondCookie}' https://example.invalid`,
    `https://fixture-user:${secrets.userinfo}@127.0.0.1/private`,
    `AWS_SECRET_ACCESS_KEY=${secrets.awsSecret}`,
    `AWS_SESSION_TOKEN=${secrets.awsSession}`,
    `GCP_API_KEY=${secrets.gcp}`,
    `AZURE_CLIENT_SECRET=${secrets.azure}`,
    `-----BEGIN PRIVATE KEY-----\n${secrets.pem}\n-----END PRIVATE KEY-----`,
  ].join('\n');

  const entry = S.buildJournalEntry(pjournalInput.journalInput({
    request: hostile,
    commands: [hostile],
    nextSteps: [hostile],
    triggerHint: hostile,
  }));
  const segment = S.buildJournalSegment({
    runId: 'redact-run',
    sessionId: 'redact-session',
    repoKey: hostile,
    compactionId: 'redact-segment',
    summary: hostile,
    decisionContent: [hostile],
    triggerHint: hostile,
  });
  const serialized = JSON.stringify({ entry, segment });
  for (const secret of Object.values(secrets)) {
    assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  const prose = S.buildJournalEntry(pjournalInput.journalInput({
    request: 'Document why Cookie: is an HTTP request header where example=a appears later, and Set-Cookie: is a response header where code=b appears later.',
  }));
  assert.match(prose.metadata, /Cookie: is an HTTP request header where example=a appears later/);
  assert.match(prose.metadata, /Set-Cookie: is a response header where code=b appears later/);
});

test('journal redaction covers JSON credentials, custom credential env vars, and positional CLI secrets', () => {
  const secrets = {
    json: 'fixture-json-credential',
    custom: 'fixture-custom-credential',
    password: 'fixture-password-argument',
    token: 'fixture-positional-token',
  };
  const hostile = [
    `{"credentials":{"password":"${secrets.json}"}}`,
    `CUSTOM_CREDENTIAL=${secrets.custom}`,
    `deploy --password ${secrets.password} --region test`,
    `['--token','${secrets.token}']`,
  ].join('\n');

  const entry = S.buildJournalEntry(pjournalInput.journalInput({ request: hostile, commands: [hostile] }));
  const segment = S.buildJournalSegment({
    runId: 'secret-run', sessionId: 'secret-session', repoKey: '/repo',
    compactionId: 'secret-segment', summary: hostile, decisionContent: [hostile],
  });
  const serialized = JSON.stringify({ entry, segment });

  for (const secret of Object.values(secrets)) assert.doesNotMatch(serialized, new RegExp(secret));
});

test('journal metadata and serialized entries remain allowlisted and bounded with oversized evidence', () => {
  const oversizedEvidence = Array.from({ length: 500 }, (_, index) => ({
    name: `evidence-${index}-${'n'.repeat(2000)}`,
    command: `node --test fixture-${index}-${'c'.repeat(2000)}`,
    detail: `detail-${index}-${'d'.repeat(2000)}`,
    pass: index % 2 === 0,
    exitCode: index,
    nested: { output: 'must-not-survive' },
  }));
  const entry = S.buildJournalEntry(pjournalInput.journalInput({
    testEvidence: oversizedEvidence,
    changedFiles: Array.from({ length: 500 }, (_, index) => `src/${index}-${'f'.repeat(2000)}.js`),
    tokenUsage: {
      input: 100,
      output: 25,
      total: 125,
      cacheRead: Infinity,
      arbitrary: 999,
      nested: { secret: 1 },
      stringValue: '100',
    },
  }));
  const metadata = JSON.parse(entry.metadata);

  assert.ok(Number.isInteger(S.MAX_SERIALIZED_ENTRY_BYTES) && S.MAX_SERIALIZED_ENTRY_BYTES > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(entry), 'utf8') <= S.MAX_SERIALIZED_ENTRY_BYTES);
  assert.ok(metadata.changedFiles.length <= 50);
  assert.ok(metadata.testEvidence.length <= 50);
  for (const evidence of metadata.testEvidence) {
    assert.equal(Object.values(evidence).every((value) => ['string', 'number', 'boolean'].includes(typeof value)), true);
    assert.equal(Object.hasOwn(evidence, 'nested'), false);
  }
  assert.deepEqual(metadata.tokenUsage, { input: 100, output: 25, total: 125 });
});

test('persistJournalEntry is replay-idempotent and supersedes prior open work without deletion', () => {
  const rows = [];
  const updates = [];
  const brain = {
    listMemories() { return rows.map((row) => ({ ...row })); },
    updateMemoryMetadata(id, metadata) {
      updates.push({ id, metadata: JSON.parse(metadata) });
      const row = rows.find((item) => item.id === id);
      if (row) row.metadata = metadata;
    },
    insertMemory(memory) {
      if (rows.some((row) => row.source === memory.source && row.source_id === memory.source_id)) return null;
      const row = { id: `memory-${rows.length + 1}`, ...memory };
      rows.push(row);
      return { id: row.id };
    },
  };

  const first = S.persistJournalEntry(brain, pjournalInput.journalInput({ blockers: ['Needs fixture'], nextSteps: ['Add fixture'] }));
  const replay = S.persistJournalEntry(brain, pjournalInput.journalInput({ blockers: ['Needs fixture'], nextSteps: ['Add fixture'] }));
  const second = S.persistJournalEntry(brain, pjournalInput.journalInput({ runId: 'run-2', terminalStatus: 'stopped_early' }));

  assert.equal(first.id, 'memory-1');
  assert.equal(replay, null);
  assert.equal(second.id, 'memory-2');
  assert.equal(rows.length, 2);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'memory-1');
  assert.equal(updates[0].metadata.superseded_by, 'coding-journal:session-1:run-2');
  assert.equal(updates[0].metadata.open_work_status, 'superseded');
});

test('journal supersession targets the session directly beyond 501 unrelated newer rows', () => {
  const target = {
    id: 'target-open',
    source: 'memda-coding',
    source_id: 'coding-journal:session-1:old-run',
    memory_type: 'coding_journal',
    subject: 'session-1',
    metadata: JSON.stringify({ sessionId: 'session-1', blockers: ['still blocked'], nextSteps: ['resume'] }),
  };
  const rows = [
    ...Array.from({ length: 501 }, (_, index) => ({
      id: `noise-${index}`,
      source: 'memda-coding',
      source_id: `coding-journal:unrelated-${index}:run`,
      memory_type: 'coding_journal',
      subject: `unrelated-${index}`,
      metadata: JSON.stringify({ sessionId: `unrelated-${index}`, nextSteps: ['noise'] }),
    })),
    target,
  ];
  let requestedFilter = null;
  const brain = {
    listMemories(filter = {}) {
      requestedFilter = filter;
      let selected = rows;
      if (filter.source) selected = selected.filter((row) => row.source === filter.source);
      if (filter.memoryType) selected = selected.filter((row) => row.memory_type === filter.memoryType);
      if (filter.subject) selected = selected.filter((row) => row.subject === filter.subject);
      return filter.limit ? selected.slice(0, filter.limit) : selected;
    },
    updateMemoryMetadata(id, metadata) {
      rows.find((row) => row.id === id).metadata = metadata;
    },
    insertMemory(memory) {
      const row = { id: 'new-journal', ...memory };
      rows.push(row);
      return { id: row.id };
    },
  };

  S.persistJournalEntry(brain, pjournalInput.journalInput({ runId: 'new-run' }));

  assert.deepEqual(requestedFilter, {
    source: 'memda-coding', memoryType: 'coding_journal', subject: 'session-1',
  });
  assert.equal(JSON.parse(target.metadata).superseded_by, 'coding-journal:session-1:new-run');
});

test('persistJournalEntry prefers the dedicated journal supersession mutation', () => {
  const calls = [];
  const brain = {
    insertMemory() { return { id: 'new-journal' }; },
    supersedeOpenCodingJournals(...args) {
      calls.push(args);
      return 7;
    },
    listMemories() {
      throw new Error('production journal persistence must not materialize prior rows');
    },
  };

  const inserted = S.persistJournalEntry(brain, pjournalInput.journalInput({
    runId: 'new-run',
    timestamp: '2026-07-16T22:00:00.000Z',
  }));

  assert.deepEqual(inserted, { id: 'new-journal' });
  assert.deepEqual(calls, [[
    'session-1',
    'coding-journal:session-1:new-run',
    '2026-07-16T22:00:00.000Z',
  ]]);
});

test('duplicate replay repairs a prior insert-success supersession-update failure', () => {
  const rows = [];
  let failUpdate = true;
  const brain = {
    listMemories() { return rows.map((row) => ({ ...row })); },
    updateMemoryMetadata(id, metadata) {
      if (failUpdate) {
        failUpdate = false;
        throw Object.assign(new Error('injected supersession failure'), { code: 'E_INJECTED_UPDATE' });
      }
      rows.find((row) => row.id === id).metadata = metadata;
    },
    insertMemory(memory) {
      if (rows.some((row) => row.source === memory.source && row.source_id === memory.source_id)) return null;
      const row = { id: `memory-${rows.length + 1}`, ...memory };
      rows.push(row);
      return { id: row.id };
    },
  };
  S.persistJournalEntry(brain, pjournalInput.journalInput({ runId: 'prior', blockers: ['blocked'], nextSteps: ['resume'] }));

  assert.throws(
    () => S.persistJournalEntry(brain, pjournalInput.journalInput({ runId: 'new-run', blockers: [], nextSteps: [] })),
    /injected supersession failure/,
  );
  assert.equal(rows.length, 2, 'the injected fake models a non-transactional insert that already committed');

  const replay = S.persistJournalEntry(brain, pjournalInput.journalInput({ runId: 'new-run', blockers: [], nextSteps: [] }));
  assert.equal(replay, null, 'the source id remains replay-idempotent');
  const prior = JSON.parse(rows.find((row) => row.source_id.endsWith(':prior')).metadata);
  assert.equal(prior.superseded_by, 'coding-journal:session-1:new-run');
  assert.equal(prior.open_work_status, 'superseded');
});

test('prestarted owner process defers journal collection and records one queued dispatch', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createBrainOwnerWorkerClient } = require('../../../lib/brain-owner-worker-client');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-perf-'));
  const client = createBrainOwnerWorkerClient({
    dbPath: path.join(tempDir, 'brain.db'),
    logger: { log() {}, warn() {}, error() {} },
  });
  const previousDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  const runtimeHealth = require('../../../lib/runtime-health');
  runtimeHealth._resetForTests();
  try {
    await client.start();
    const dispatcher = S.createJournalWriteDispatcher({ client });
    const scheduled = S.scheduleJournalEntry(null, pjournalInput.journalInput(), { dispatcher });
    assert.equal(
      runtimeHealth.snapshot({ recentLimit: 20 }).operations
        .some((operation) => operation.name === 'coding.journal.collect_enqueue.entry'),
      false,
      'collection and enqueue must not run on the terminal caller stack',
    );
    await new Promise((resolve) => setImmediate(resolve));
    await client.drain();
    await scheduled;
    const attributed = runtimeHealth.snapshot({ recentLimit: 20 }).operations
      .find((operation) => operation.name === 'coding.journal.collect_enqueue.entry');
    assert.ok(attributed, 'journal collection/enqueue must be attributed by operation name');
    assert.equal(attributed.count, 1);
    assert.equal(attributed.failed, 0);
  } finally {
    await client.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (previousDiagnostics == null) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
    else process.env.MEMDA_RUNTIME_DIAGNOSTICS = previousDiagnostics;
  }
});

test('complete terminal journal defers bounded near-limit payload collection and dispatches once', async () => {
  assert.equal(typeof S.scheduleRunJournal, 'function');
  const runtimeHealth = require('../../../lib/runtime-health');
  const previousDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  runtimeHealth._resetForTests();
  const calls = [];
  const dispatcher = {
    dispatchEntry(entry) {
      calls.push(entry);
      return Promise.resolve({ id: 'perf-entry' });
    },
  };
  const result = {
    success: true,
    status: 'done',
    changedFiles: Array.from({ length: 500 }, (_, index) => `src/file-${index}.js`),
    log: Array.from({ length: 500 }, (_, turn) => ({
      toolCalls: Array.from({ length: 50 }, (_, call) => ({
        name: 'run_shell',
        input: { command: `node --test fixture-${turn}-${call}.test.js` },
      })),
    })),
    todos: Array.from({ length: 500 }, (_, index) => ({ content: `todo-${index}`, status: 'pending' })),
    nextSteps: Array.from({ length: 500 }, (_, index) => `next-${index}`),
    commits: Array.from({ length: 500 }, (_, index) => `commit-${index}`),
    usage: { input: 100, output: 25 },
    finalization: {
      blockers: Array.from({ length: 500 }, (_, index) => `blocker-${index}`),
      verification: { name: 'near-limit', pass: true, detail: 'verified' },
    },
  };
  try {
    const scheduled = S.scheduleRunJournal({
      runId: 'perf-run',
      sessionId: 'perf-session',
      repoKey: '/repo',
      request: 'Collect and enqueue the terminal journal',
      result,
      durationMs: 100,
    }, { dispatcher });
    assert.equal(calls.length, 0, 'collection/build/serialization must be deferred off the terminal path');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(calls[0]), 'utf8') <= S.MAX_SERIALIZED_ENTRY_BYTES);
    await scheduled;
    const operation = runtimeHealth.snapshot({ recentLimit: 20 }).operations
      .find((item) => item.name === 'coding.journal.collect_enqueue.entry');
    assert.ok(operation, 'complete collection/enqueue must be attributed');
    assert.equal(operation.count, 1);
    assert.equal(operation.failed, 0);
  } finally {
    if (previousDiagnostics == null) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
    else process.env.MEMDA_RUNTIME_DIAGNOSTICS = previousDiagnostics;
  }
});

test('runAgentLoop journal wrapper reuses internal changedFiles without another git baseline or scan', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(S.__dirname, '..', 'coding-orchestrator.js'), 'utf8');
  const wrapper = source.slice(source.indexOf('async function runAgentLoop('), source.indexOf('function runHeadless('));
  assert.doesNotMatch(wrapper, /captureChangedFilesBaseline|changedFilesSince\s*\(/);
});

test('durable IPC-size, degraded, and crash rejections are observable and leave retry markers', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-retry-marker-'));
  const runtimeHealth = require('../../../lib/runtime-health');
  const previousDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
  process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
  runtimeHealth._resetForTests();
  const codes = [
    'MEMDA_BRAIN_OWNER_IPC_TOO_LARGE',
    'MEMDA_BRAIN_OWNER_WORKER_DEGRADED',
    'MEMDA_BRAIN_OWNER_WORKER_EXITED',
  ];
  try {
    const observed = await Promise.all(codes.map((code, index) => new Promise((resolve) => {
      const error = Object.assign(new Error(`fixture durable rejection ${index}`), { code });
      S.scheduleJournalEntry(null, pjournalInput.journalInput({ runId: `failure-${index}` }), {
        dispatcher: { dispatchEntry() { return Promise.reject(error); } },
        backstopDir: tempDir,
        onError(err, details) { resolve({ err, details }); },
      });
    })));
    assert.deepEqual(observed.map(({ err }) => err.code), codes);
    assert.equal(observed.every(({ details }) => details?.retryMarker), true);

    const durable = runtimeHealth.snapshot({ recentLimit: 50 }).operations
      .find((operation) => operation.name === 'coding.journal.durable.entry');
    assert.ok(durable, 'durable result must have a separate health operation');
    assert.equal(durable.count, 3);
    assert.equal(durable.failed, 3);

    const markers = fs.readdirSync(tempDir).filter((name) => name.endsWith('.json'));
    assert.equal(markers.length, 3);
    const markerCodes = markers.map((name) => JSON.parse(fs.readFileSync(path.join(tempDir, name), 'utf8')).error.code).sort();
    assert.deepEqual(markerCodes, [...codes].sort());
    for (const name of markers) {
      const marker = JSON.parse(fs.readFileSync(path.join(tempDir, name), 'utf8'));
      assert.equal(marker.retryable, true);
      assert.equal(marker.entry.memory_type, 'coding_journal');
      assert.ok(Buffer.byteLength(JSON.stringify(marker.entry), 'utf8') <= S.MAX_SERIALIZED_ENTRY_BYTES);
    }
  } finally {
    if (previousDiagnostics == null) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
    else process.env.MEMDA_RUNTIME_DIAGNOSTICS = previousDiagnostics;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});