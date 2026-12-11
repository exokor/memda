'use strict';

// a compressed Codex lead whose last compaction holds an OpenAI-encrypted `compaction`
// item is carried over by a plaintext handoff the SOURCE model writes. These tests pin the three
// unit-level halves of that contract:
// - the scanner tracks the sealed ciphertext by digest and proves coverage from the readback
// itself, instead of collapsing it into the blanket `encrypted` refusal;
// - the planner decides who may produce the handoff (`handoff: {required, compactionSha256}`) and
// keeps a named refusal for everyone else;
// - the injected developer message is the ONE marker grammar the scanner, the fork injection and
// the proxy all read.
// The real-Codex half of lives in tests-slow/codex-handoff-transition.test.js.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { summarizeCodexHistoryRecords } = require('../lib/history-transition-read-op');
const { inspectTransition, HANDOFF_TOKEN_RESERVE } = require('../lib/harness-history-transition');
const { handoffMessage, SUMMARY_PREFIX, buildAppServerEnv } = require('../lib/native-history-control');
const { writeSourceHandoff, HANDOFF_PROMPT, HANDOFF_MIN_CHARS, HANDOFF_MAX_CHARS } =
  require('../lib/codex-source-handoff');
const { LATEST_QUALIFIED_CODEX_VERSION, CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT } =
  require('../lib/codex-harness-qualification');
const { historyPreparationMessage } = require('../lib/session-model-action-preconditions');

const THREAD_ID = '01234567-89ab-cdef-0123-456789abcdef';
const SOURCE_SHA = crypto.createHash('sha256').update('sealed-compaction').digest('hex');
const TEST_NATIVE_SETTINGS = Object.freeze({
  approvalPolicy: 'on-request',
  sandboxPolicy: Object.freeze({ type: 'workspace-write', networkAccess: false,
    writableRootsRevision: crypto.createHash('sha256').update('[]').digest('hex'),
    allowedDomainsRevision: crypto.createHash('sha256').update('[]').digest('hex') }),
});
const QUALIFIED_ABSENT_TARGET_PROFILE = Object.freeze({
  harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, compactHash: null,
  compactHashStatus: 'known-absent-with-native-schema-receipt',
  compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64),
});

function sealedCompactionRecord(payload = {}) {
  return { type: 'compacted', payload: { comp_hash: 'hash-compaction', replacement_history: [
    { type: 'text', text: 'fixture summary' },
    { type: 'compaction', id: 'compaction-1', encrypted_content: 'sealed-compaction' },
  ], ...payload } };
}

function developerMarker(sha, text) {
  return { type: 'response_item', payload: { type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: `<ctm_handoff compaction_sha256="${sha}" source_model="gpt-source">\n${text}` }] } };
}

function coveringRecord() {
  return { type: 'response_item', payload: handoffMessage({ compactionSha256: SOURCE_SHA,
    text: 'fixture handoff summary', sourceModel: 'gpt-source' }) };
}

const markerBody = `<ctm_handoff compaction_sha256="${SOURCE_SHA}" source_model="gpt-source">\n`
  + `${SUMMARY_PREFIX}\n\nfixture handoff summary\n</ctm_handoff>`;
const markerBodySha256 = crypto.createHash('sha256').update(markerBody).digest('hex');

function scannerSnapshot(overrides = {}) {
  return { complete: true, generation: 'g-handoff', sourceThreadId: THREAD_ID,
    checkpoint: { kind: 'codex-last-turn', id: 'turn-7' },
    estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
    historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: false,
    encryptedCompactions: [SOURCE_SHA], handoffCovers: false, handoffTextSha256: null,
    compactionHashes: [],
    previousSettings: { model: 'gpt-source', modelProvider: 'openai', cyberAccessProgram: null,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, compactionHash: null, ...TEST_NATIVE_SETTINGS },
    ...overrides };
}

function plannerTransition(snapshot, overrides = {}) {
  return inspectTransition({
    sourceRecipe: { origin: 'native-codex', harness: 'codex-cli', providerId: 'openai',
      wireModelId: 'gpt-source', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null, ...overrides.sourceRecipe },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE, modelId: 'routed-1',
      contextTokens: 1_000_000, plannedRequestOutputTokens: 4_000, nativeCompactThresholdTokens: null,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy,
      ...overrides.targetRecipe },
    snapshot,
  });
}

test('a sealed compaction item is tracked by digest and coverage comes from the readback', () => {
  const uncovered = summarizeCodexHistoryRecords([sealedCompactionRecord()], { threadId: THREAD_ID, generation: 'g-a' });
  assert.equal(uncovered.complete, true, JSON.stringify(uncovered));
  assert.equal(uncovered.encrypted, false, 'the sealed item itself is never the blanket refusal');
  assert.deepEqual(uncovered.encryptedCompactions, [SOURCE_SHA]);
  assert.equal(uncovered.handoffCovers, false);
  assert.equal(uncovered.handoffTextSha256, null);
  assert.equal(uncovered.historyKinds.includes('text'), true);
  assert.equal(JSON.stringify(uncovered).includes('sealed-compaction'), false,
    'only digests leave the scanner, never the ciphertext');

  const covered = summarizeCodexHistoryRecords([
    sealedCompactionRecord(),
    coveringRecord(),
  ], { threadId: THREAD_ID, generation: 'g-b' });
  assert.equal(covered.complete, true, JSON.stringify(covered));
  assert.equal(covered.encrypted, false);
  assert.deepEqual(covered.encryptedCompactions, [SOURCE_SHA]);
  assert.equal(covered.handoffCovers, true);
  assert.equal(covered.handoffTextSha256, markerBodySha256);
  assert.equal(JSON.stringify(covered).includes('fixture handoff summary'), false,
    'the summary text never leaves the scanner either');

  // A marker for a DIFFERENT digest never counts as coverage, and a marker inside a USER message
  // (or one whose text does not start at the marker) is not the handoff at all.
  for (const [label, records] of [
    ['other digest', [sealedCompactionRecord(), developerMarker('b'.repeat(64), 'fixture handoff summary')]],
    ['user role', [sealedCompactionRecord(),
      { type: 'response_item', payload: { type: 'message', role: 'user',
        content: [{ type: 'input_text', text: markerBody }] } }]],
    ['marker not at the start', [sealedCompactionRecord(),
      { type: 'response_item', payload: { type: 'message', role: 'developer',
        content: [{ type: 'input_text', text: `preamble ${markerBody}` }] } }]],
  ]) {
    const summary = summarizeCodexHistoryRecords(records, { threadId: THREAD_ID, generation: `g-${label}` });
    assert.equal(summary.complete, true, `${label}: ${summary.reason}`);
    assert.equal(summary.handoffCovers, false, label);
    assert.equal(summary.handoffTextSha256, null, label);
  }
});

test('ciphertext outside a compaction item still refuses, including in the same record', () => {
  const otherCiphertext = summarizeCodexHistoryRecords([
    sealedCompactionRecord({ latest_token_usage_record: { encrypted_content: 'sealed-elsewhere' } }),
  ], { threadId: THREAD_ID, generation: 'g-other' });
  assert.equal(otherCiphertext.complete, true, JSON.stringify(otherCiphertext));
  assert.equal(otherCiphertext.encrypted, true, 'other ciphertext in the compacted record still refuses');
  assert.deepEqual(otherCiphertext.encryptedCompactions, [SOURCE_SHA]);

  // An agent_message PART that carries its own ciphertext is not a compaction seal: it refuses the
  // whole history (`encrypted`) while the seal beside it is still tracked by digest.
  const nestedPart = summarizeCodexHistoryRecords([
    sealedCompactionRecord(),
    { type: 'response_item', payload: { type: 'agent_message', id: 'agent-1', author: 'lead', recipient: 'peer',
      content: [{ type: 'input_text', text: 'collaboration' }, { type: 'encrypted_content', encrypted_content: 'sealed-part' }] } },
  ], { threadId: THREAD_ID, generation: 'g-nested' });
  assert.equal(nestedPart.complete, true, JSON.stringify(nestedPart));
  assert.equal(nestedPart.encrypted, true);
  assert.deepEqual(nestedPart.encryptedCompactions, [SOURCE_SHA]);
  assert.equal(nestedPart.handoffCovers, false);
});

// A codex rollout's compacted record can also carry
// `guardian_history`, the auto-reviewer's transcript checkpoint, with reasoning items each holding
// its own encrypted_content. Those are droppable reasoning ciphertext, exactly as top-level reasoning
// response_items are; only ciphertext nested elsewhere in a checkpoint item still refuses.
test('guardian_history reasoning ciphertext is droppable; other guardian ciphertext still refuses', () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], content: null, encrypted_content: 'gAAAA-reasoning' };
  const withGuardian = summarizeCodexHistoryRecords([
    sealedCompactionRecord({ guardian_history: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture' }] }, reasoning] }),
  ], { threadId: THREAD_ID, generation: 'g-guardian' });
  assert.equal(withGuardian.complete, true, JSON.stringify(withGuardian));
  assert.equal(withGuardian.encrypted, false, 'reasoning ciphertext in guardian_history is not a refusal');
  assert.deepEqual(withGuardian.encryptedCompactions, [SOURCE_SHA]);

  const nested = summarizeCodexHistoryRecords([
    sealedCompactionRecord({ guardian_history: [{ ...reasoning,
      summary: [{ type: 'summary_text', text: 'x', encrypted_content: 'gAAAA-nested' }] }] }),
  ], { threadId: THREAD_ID, generation: 'g-guardian-nested' });
  assert.equal(nested.encrypted, true, 'ciphertext nested inside a guardian reasoning item still refuses');

  const message = summarizeCodexHistoryRecords([
    sealedCompactionRecord({ guardian_history: [{ type: 'message', role: 'assistant', encrypted_content: 'gAAAA-msg',
      content: [{ type: 'output_text', text: 'x' }] }] }),
  ], { threadId: THREAD_ID, generation: 'g-guardian-message' });
  assert.equal(message.encrypted, true, 'a non-reasoning guardian item with ciphertext still refuses');
});

test('only a native openai Codex source gets a required handoff, and two seals never do', () => {
  const reuse = plannerTransition(scannerSnapshot({ handoffCovers: false }));
  assert.equal(reuse.action, 'reuse', JSON.stringify(reuse));
  assert.deepEqual(reuse.handoff, { required: true, compactionSha256: SOURCE_SHA });

  // A routed source cannot be asked for a summary by the proxy path, so it keeps a named refusal.
  const routed = plannerTransition(scannerSnapshot(), { sourceRecipe: { origin: 'routed-proxy', providerId: 'route-a' } });
  assert.equal(routed.action, 'unsupported');
  assert.equal(routed.reason, 'encrypted_compaction_handoff_unavailable');

  // Two sealed digests: one handoff cannot cover both.
  const multiple = plannerTransition(scannerSnapshot({ encryptedCompactions: [SOURCE_SHA, 'b'.repeat(64)] }));
  assert.equal(multiple.action, 'unsupported');
  assert.equal(multiple.reason, 'encrypted_compaction_multiple');

  // Already covered: no second handoff is written, and the field is still present and null.
  const alreadyCovered = plannerTransition(scannerSnapshot({ handoffCovers: true, handoffTextSha256: 'c'.repeat(64) }));
  assert.equal(alreadyCovered.action, 'reuse', JSON.stringify(alreadyCovered));
  assert.equal(alreadyCovered.handoff, null);

  // Some other provider on a native Codex source is not the native openai source.
  const otherProvider = plannerTransition(scannerSnapshot(), { sourceRecipe: { providerId: 'anthropic' } });
  assert.equal(otherProvider.reason, 'encrypted_compaction_handoff_unavailable');

  // The injected summary is target context the source estimate cannot see, so the comparison reserves
  // it while every reported evidence field keeps the measured source value.
  const tight = plannerTransition(scannerSnapshot({ estimate: { inputTokens: 996_000 - HANDOFF_TOKEN_RESERVE + 1,
    evidenceKind: 'codex-native-context-token-usage' } }));
  assert.equal(tight.action, 'unsupported', JSON.stringify(tight));
  assert.equal(tight.reason, 'source_compaction_unqualified');
  assert.equal(tight.estimateTokens, 996_000 - HANDOFF_TOKEN_RESERVE + 1, 'the measured estimate is reported unchanged');
  const fits = plannerTransition(scannerSnapshot({ estimate: { inputTokens: 996_000 - HANDOFF_TOKEN_RESERVE,
    evidenceKind: 'codex-native-context-token-usage' } }));
  assert.equal(fits.action, 'reuse', JSON.stringify(fits));
  assert.deepEqual(fits.handoff, { required: true, compactionSha256: SOURCE_SHA });
  assert.equal(HANDOFF_TOKEN_RESERVE, 8_192);
});

test('every new refusal reason reaches the person as a sentence that names it', () => {
  const generic = 'History could not be verified for this provider change. The current session is still running unchanged.';
  for (const reason of ['encrypted_compaction_multiple', 'encrypted_compaction_handoff_unavailable',
    'handoff_fork_failed', 'handoff_turn_failed', 'handoff_empty', 'handoff_too_long',
    'handoff_marker_in_text', 'handoff_timeout', 'native_handoff_inject_failed']) {
    const message = historyPreparationMessage(reason);
    assert.notEqual(message, generic, `${reason} fell back to the generic sentence`);
    assert.match(message, /handoff|encrypted compaction/, reason);
  }
  // Post-park each of these is its own sentence too, and both sides end by saying what happens next.
  for (const reason of ['native_handoff_inject_failed', 'fork_target_handoff_missing', 'handoff_empty',
    'encrypted_compaction_multiple', 'handoff_timeout']) {
    const parked = historyPreparationMessage(reason, '', { postPark: true });
    assert.match(parked, /handoff|encrypted compaction/, reason);
    assert.match(parked, /CTM is restoring the captured source session\.$/, reason);
  }
  assert.notEqual(historyPreparationMessage('native_handoff_inject_failed', '', { postPark: true }),
    historyPreparationMessage('fork_target_handoff_missing', '', { postPark: true }),
    'the inject failure and the missing readback proof are different problems');
});

test('the injected handoff message is the one marker grammar, and its digests are of the full text', () => {
  const message = handoffMessage({ compactionSha256: SOURCE_SHA, text: 'fixture handoff summary', sourceModel: 'gpt-source' });
  assert.equal(message.type, 'message');
  assert.equal(message.role, 'developer');
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].type, 'input_text');
  assert.equal(message.content[0].text, markerBody);
  assert.equal(message.content[0].text.startsWith(`<ctm_handoff compaction_sha256="${SOURCE_SHA}"`), true);
  assert.ok(message.content[0].text.includes(SUMMARY_PREFIX));

  // The scanner reads exactly what handoffMessage writes.
  const roundTrip = summarizeCodexHistoryRecords([sealedCompactionRecord(),
    { type: 'response_item', payload: message }], { threadId: THREAD_ID, generation: 'g-round-trip' });
  assert.equal(roundTrip.complete, true, JSON.stringify(roundTrip));
  assert.equal(roundTrip.handoffCovers, true);
  assert.equal(roundTrip.handoffTextSha256, crypto.createHash('sha256').update(markerBody).digest('hex'));

  // An unusable handoff is refused before anything is spawned or forked.
  assert.throws(() => handoffMessage({ compactionSha256: SOURCE_SHA, text: '   ', sourceModel: 'gpt-source' }),
    { code: 'native_handoff_inject_failed' });
  assert.throws(() => handoffMessage({ compactionSha256: 'not-a-sha', text: 'x', sourceModel: 'gpt-source' }),
    { code: 'native_handoff_inject_failed' });
  assert.throws(() => handoffMessage({ compactionSha256: SOURCE_SHA, text: 'x', sourceModel: '' }),
    { code: 'native_handoff_inject_failed' });
});

test('the handoff prompt is the Codex compact prompt plus the CTM addition', () => {
  assert.ok(HANDOFF_PROMPT.startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION.'));
  assert.ok(HANDOFF_PROMPT.includes('What remains to be done (clear next steps)'));
  assert.ok(HANDOFF_PROMPT.endsWith('Do not call tools. Reply with the summary only.'));
  assert.equal(HANDOFF_PROMPT.includes('<ctm_handoff'), false,
    'the prompt must not teach the model the marker it is not allowed to contain');
  assert.equal(HANDOFF_MIN_CHARS, 200);
  assert.equal(HANDOFF_MAX_CHARS, 32_768);
});

test('writeSourceHandoff refuses unusable input without spawning a child', async () => {
  const source = { executablePath: '/nonexistent/codex', homeDir: '/tmp', codexHome: '/tmp',
    workingDirectory: '/tmp', tmpDir: '/tmp' };
  const checkpoint = { sourceThreadId: THREAD_ID, lastTurnId: 'turn-7' };
  assert.deepEqual(await writeSourceHandoff({ ...source, executablePath: 'codex' }, checkpoint),
    { ok: false, reason: 'handoff_fork_failed' });
  assert.deepEqual(await writeSourceHandoff(source, { sourceThreadId: 'not-a-uuid', lastTurnId: 'turn-7' }),
    { ok: false, reason: 'handoff_fork_failed' });
  assert.deepEqual(await writeSourceHandoff(source, { sourceThreadId: THREAD_ID, lastTurnId: '' }),
    { ok: false, reason: 'handoff_fork_failed' });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await writeSourceHandoff(source, checkpoint, { signal: controller.signal }),
    { ok: false, reason: 'transition_cancelled' });
});

// the journal walk and the published phase detail. The handoff turn can take minutes, so
// the ONLY durable trace of it is the `compacting` phase; the summary text itself stays in memory.

test('the durable journal walks preparing -> compacting -> verified, and only that walk', (t) => {
  const Database = require('better-sqlite3');
  const { createLeadModelTransitionStore } = require('../lib/lead-model-transition-store');
  const db = new Database(':memory:');
  t.after(() => db.close());
  // The real v49 shape (lib/migrations/v49-coding-model-transitions.js) minus the cross-table
  // references: the walk this test proves is enforced by the state CHECK and PHASE_EDGES.
  db.exec(`CREATE TABLE coding_model_transitions (
    transition_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
    source_generation INTEGER NOT NULL CHECK(source_generation >= 0),
    target_generation INTEGER NOT NULL CHECK(target_generation > source_generation),
    source_recipe_id TEXT NOT NULL, source_recipe_json TEXT NOT NULL CHECK(json_valid(source_recipe_json)),
    target_recipe_id TEXT NOT NULL, target_recipe_json TEXT NOT NULL CHECK(json_valid(target_recipe_json)),
    request_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(request_json)),
    profile_fingerprint TEXT,
    state TEXT NOT NULL CHECK(state IN ('queued','preparing','compacting','verified','handing_off','awaiting_turn','committed','failed','cancelled')),
    checkpoint TEXT, completed_turn_id TEXT, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;`);
  const store = createLeadModelTransitionStore({ getCoreDb: () => db,
    // A legacy (approval-free) walk never reads or writes the intent store; the seam is still
    // required so a store-less journal can never exist.
    modelIntentStore: { readOnHandle: () => null, commitFromTransitionOnHandle: () => ({}) } });
  const recipe = (id, processGeneration) => ({ id, sessionId: 'ctm-handoff', providerThreadId: THREAD_ID,
    harness: 'codex-cli', providerId: 'openai', processGeneration });
  const transitionId = 't-handoff-1';
  assert.equal(store.begin({ transitionId, ctmSessionId: 'ctm-handoff', sourceGeneration: 0, targetGeneration: 1,
    sourceRecipeId: `${transitionId}:source`, sourceRecipe: recipe(`${transitionId}:source`, 0),
    targetRecipeId: `${transitionId}:target`, targetRecipe: recipe(`${transitionId}:target`, 1) }).state, 'queued');
  let revision = 0;
  for (const state of ['preparing', 'compacting', 'verified']) {
    const step = store.advance({ transitionId, expectedRevision: revision, expectedGeneration: 0, state });
    assert.equal(step.changed, true, `${state} must be reachable: ${JSON.stringify(step.transition)}`);
    assert.equal(step.transition.state, state);
    revision = step.transition.revision;
  }
  // The walk is the ONLY one allowed: a skip and a rewind are both refused without a write.
  assert.equal(store.advance({ transitionId, expectedRevision: 0, expectedGeneration: 0, state: 'handing_off' }).changed, false);
  assert.equal(store.advance({ transitionId, expectedRevision: revision, expectedGeneration: 0, state: 'preparing' }).changed, false);
  assert.equal(store.get(transitionId).state, 'verified');
});

test('the switch journals preparing -> compacting -> verified and publishes the source-model detail', async () => {
  const { createLeadModelSwitch } = require('../lib/lead-model-switch');
  const journals = [];
  const broadcasts = [];
  const sessionId = 's-handoff';
  const info = { type: 'pty', agent: 'codex', modelId: 'gpt-source', modelProvider: 'openai',
    resumeId: THREAD_ID, providerThreadId: THREAD_ID, processGeneration: 5, live: true, routeId: null,
    launchEnvironment: { state: 'captured', values: {} } };
  const owner = { ctmSessionId: sessionId, agentType: 'codex', providerSessionId: THREAD_ID, processGeneration: 5 };
  const deployment = { version: 1, providerId: 'route-b', routeId: 'route-b', wireModelId: 'routed-1',
    identityId: 'routed-1', factsRevision: 'd'.repeat(64), protocol: 'openai-responses',
    contextTokens: 1_000_000, inputTokens: 880_000, maxOutputTokens: 64_000, limitsSource: 'vendor',
    sourceKey: 'unit-profile', observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: true, reasoningLevels: [] };
  const preparedProfile = { harness: 'codex-cli', cliVersion: LATEST_QUALIFIED_CODEX_VERSION,
    fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision, catalogPath: '/nonexistent/catalog.json',
    catalogSha256: 'a'.repeat(64), compactionHash: null,
    compactionHashStatus: 'known-absent-with-native-schema-receipt',
    compactionHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT };
  const svc = createLeadModelSwitch({
    getSessionInfo: (id) => (id === sessionId ? info : null),
    // Never idle: the request settles at `queued`, so the walk observed here is the pre-park one.
    isIdle: async () => false,
    park: async () => ({ ok: true }),
    restore: async () => true,
    getLeadRoute: () => null,
    resolveLeadRoute: async () => ({ ok: true, display: 'Target', contextWindow: 1_000_000, deployment,
      profileFingerprint: preparedProfile.fingerprint, factsRevision: deployment.factsRevision,
      preparedProfile, efforts: { values: [], model_default: null } }),
    captureActionContext: (id) => (id === sessionId ? { owner, isCurrent: () => true } : null),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    beginTransition: async ({ transitionId, sessionId: id, source, target }) => ({ ok: true, transition: {
      transitionId, revision: 0, state: 'queued', sourceGeneration: 5, targetGeneration: 6,
      sourceRecipeId: `${transitionId}:source`, sourceRecipe: { id: `${transitionId}:source`, sessionId: id,
        providerThreadId: THREAD_ID, harness: 'codex-cli', providerId: 'openai', processGeneration: 5 },
      targetRecipeId: `${transitionId}:target`, targetRecipe: { id: `${transitionId}:target`, sessionId: id,
        providerThreadId: THREAD_ID, harness: 'codex-cli', providerId: target.routeId,
        routeId: target.routeId, wireModelId: target.modelId, processGeneration: 6 } } }),
    advanceTransition: async (input) => { journals.push(input.state);
      return { changed: true, transition: { revision: input.expectedRevision + 1 } }; },
    prepareHistory: async ({ onPhase }) => {
      await onPhase('compacting', 'Writing a handoff summary with gpt-source');
      return { ok: true, action: 'fork',
        snapshot: { checkpoint: { kind: 'codex-last-turn', id: 'source-turn' }, generation: 'g',
          contentDigest: 'a'.repeat(64) },
        sourceRecipe: { id: 'x', sessionId, providerThreadId: THREAD_ID, harness: 'codex-cli', processGeneration: 5 },
        targetRecipe: { id: 'y', sessionId, providerThreadId: THREAD_ID, harness: 'codex-cli', processGeneration: 6 },
        // In memory only: the journal never carries the summary text.
        handoff: { compactionSha256: SOURCE_SHA, text: 'fixture handoff summary',
          textSha256: markerBodySha256, sourceModel: 'gpt-source' } };
    },
    broadcast: (message) => broadcasts.push(message),
    now: () => 1_000,
    // The server's own request id is the approval's user action id, so it must be a real UUID.
    newId: () => crypto.randomUUID(),
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
    relaunchDeadlineMs: 1_000,
  });
  const result = await svc.request(sessionId, { client_request_id: 'c1', expected_owner: owner,
    expected_intent_revision: 0, model_id: 'routed-1', route_id: 'route-b', scope: 'session' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(journals, ['preparing', 'compacting', 'verified']);
  assert.equal(result.request.phase, 'verified');
  assert.ok(result.request.detail.startsWith('Writing a handoff summary with'),
    `the request keeps the bounded phase detail: ${JSON.stringify(result.request.detail)}`);
  const phases = broadcasts.filter((message) => message?.type === 'lead-model-request')
    .map((message) => message.request.phase);
  assert.ok(phases.includes('compacting'), `the client is told about the handoff phase: ${phases.join(',')}`);
  const compacting = broadcasts.find((message) => message?.request?.phase === 'compacting');
  assert.equal(compacting.request.detail, 'Writing a handoff summary with gpt-source');
  assert.equal(compacting.request.model_id, 'routed-1');
  assert.equal(compacting.request.state, 'preparing', 'the handoff is not target proof: the state stays on the source side');
});

// The startup pointer during a fork. A fork relaunch can persist `resume <target>` while the
// commit refuses "startup task does not point at the captured source provider thread". Until
// commit() moves it, the row keeps the source; the guard names the candidate on the writer's handle.

test('an active fork transition names its target thread as a candidate the startup row may not resume yet', (t) => {
  const Database = require('better-sqlite3');
  const { activeCandidateForkThread } = require('../lib/lead-model-transition-store');
  const db = new Database(':memory:');
  t.after(() => db.close());
  assert.equal(activeCandidateForkThread(db, 'ctm-fork'), null, 'a schema without the journal has no candidate');
  db.exec(`CREATE TABLE coding_model_transitions (transition_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL,
    source_recipe_json TEXT NOT NULL, target_recipe_json TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const FORK_ID = '89abcdef-0123-4567-89ab-cdef01234567';
  const insert = (id, state, targetThread, updatedAt) => db.prepare(`INSERT INTO coding_model_transitions
    (transition_id, ctm_session_id, source_recipe_json, target_recipe_json, state, updated_at) VALUES (?,?,?,?,?,?)`)
    .run(id, 'ctm-fork', JSON.stringify({ providerThreadId: THREAD_ID }), JSON.stringify({ providerThreadId: targetThread }), state, updatedAt);
  insert('t-failed', 'failed', FORK_ID, '2026-10-21T12:00:00.000Z');
  assert.equal(activeCandidateForkThread(db, 'ctm-fork'), null, 'a settled transition names no candidate');
  insert('t-same-thread', 'awaiting_turn', THREAD_ID, '2026-10-21T12:01:00.000Z');
  assert.equal(activeCandidateForkThread(db, 'ctm-fork'), null, 'a same-thread switch never moves the pointer');
  db.prepare("UPDATE coding_model_transitions SET state='committed' WHERE transition_id='t-same-thread'").run();
  for (const state of ['handing_off', 'awaiting_turn']) {
    db.prepare('DELETE FROM coding_model_transitions WHERE transition_id=?').run('t-fork');
    insert('t-fork', state, FORK_ID, '2026-10-21T12:02:00.000Z');
    assert.equal(activeCandidateForkThread(db, 'ctm-fork'), FORK_ID, `${state}: the fork is still a candidate`);
  }
  assert.equal(activeCandidateForkThread(db, 'ctm-other'), null, 'another session has no candidate');
  db.prepare("UPDATE coding_model_transitions SET state='committed' WHERE transition_id='t-fork'").run();
  assert.equal(activeCandidateForkThread(db, 'ctm-fork'), null, 'after commit the pointer belongs to the target');
});

// a Codex source
// that was never prompted has NO rollout file yet -- Codex writes it at the first turn
// (openai/codex#31158) -- so there is no history to read and nothing to hand off. The resolved
// `historyMode: 'none'` must skip history preparation entirely, exactly like the Claude path:
// `historyPreparation` stays null, the journal still advances to `verified`, the source is still
// parked, and not one of the `action === 'fork'` readers runs. `'present'` is unchanged.

function codexRoutedSwitchHarness({ historyMode }) {
  const { createLeadModelSwitch } = require('../lib/lead-model-switch');
  const calls = { prepareHistory: 0, finalizeHistoryHandoff: 0, revalidateHistoryBeforePark: 0,
    park: [], journals: [] };
  const sessionId = 's-never-prompted';
  const info = { type: 'pty', agent: 'codex', modelId: 'gpt-source', modelProvider: 'openai',
    resumeId: THREAD_ID, providerThreadId: THREAD_ID, processGeneration: 5, live: true, routeId: null,
    launchEnvironment: { state: 'captured', values: {} } };
  const owner = { ctmSessionId: sessionId, agentType: 'codex', providerSessionId: THREAD_ID, processGeneration: 5 };
  const deployment = { version: 1, providerId: 'route-b', routeId: 'route-b', wireModelId: 'routed-1',
    identityId: 'routed-1', factsRevision: 'd'.repeat(64), protocol: 'openai-responses',
    contextTokens: 1_000_000, inputTokens: 880_000, maxOutputTokens: 64_000, limitsSource: 'vendor',
    sourceKey: 'unit-profile', observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: true, reasoningLevels: [] };
  const preparedProfile = { harness: 'codex-cli', cliVersion: LATEST_QUALIFIED_CODEX_VERSION,
    fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision, catalogPath: '/nonexistent/catalog.json',
    catalogSha256: 'a'.repeat(64), compactionHash: null,
    compactionHashStatus: 'known-absent-with-native-schema-receipt',
    compactionHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT };
  const svc = createLeadModelSwitch({
    getSessionInfo: (id) => (id === sessionId ? info : null),
    isIdle: async () => true,
    park: async (id) => { calls.park.push(id); return { ok: true }; },
    restore: async () => true,
    getLeadRoute: () => null,
    // A host with no resolver at all is the pre-default: 'present', so the gate must not skip.
    ...(historyMode ? { resolveSourceHistoryMode: async () => historyMode } : {}),
    // The handoff reader replaces `entry.transition` with what finalizeHistoryHandoff returns, so the
    // stub must hand the same journal row back or the wait for the completed turn loses its owner.
    finalizeHistoryHandoff: async () => { calls.finalizeHistoryHandoff += 1;
      return { ok: true, transition: calls.transition, preparedLeadRoute: { providerThreadId: THREAD_ID,
        profile: { fingerprint: preparedProfile.fingerprint, factsRevision: deployment.factsRevision } } }; },
    resolveLeadRoute: async () => ({ ok: true, display: 'Target', contextWindow: 1_000_000, deployment,
      profileFingerprint: preparedProfile.fingerprint, factsRevision: deployment.factsRevision,
      preparedProfile, efforts: { values: [], model_default: null } }),
    captureActionContext: (id) => (id === sessionId ? { owner, isCurrent: () => true } : null),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    beginTransition: async ({ transitionId, sessionId: id, source, target }) => {
      calls.transition = { transitionId, revision: 0, state: 'queued', sourceGeneration: 5, targetGeneration: 6,
        sourceRecipeId: `${transitionId}:source`, sourceRecipe: { id: `${transitionId}:source`, sessionId: id,
          providerThreadId: THREAD_ID, harness: 'codex-cli', providerId: 'openai', processGeneration: 5 },
        targetRecipeId: `${transitionId}:target`, targetRecipe: { id: `${transitionId}:target`, sessionId: id,
          providerThreadId: THREAD_ID, harness: 'codex-cli', providerId: target.routeId,
          routeId: target.routeId, wireModelId: target.modelId, processGeneration: 6 } };
      return { ok: true, transition: calls.transition };
    },
    advanceTransition: async (input) => { calls.journals.push(input.state);
      return { changed: true, transition: { revision: input.expectedRevision + 1 } }; },
    prepareHistory: async ({ onPhase }) => {
      calls.prepareHistory += 1;
      await onPhase('compacting', 'Writing a handoff summary with gpt-source');
      return { ok: true, action: 'fork',
        snapshot: { checkpoint: { kind: 'codex-last-turn', id: 'source-turn' }, generation: 'g',
          contentDigest: 'a'.repeat(64), sourceThreadId: THREAD_ID },
        sourceRecipe: { id: 'x', sessionId, providerThreadId: THREAD_ID, harness: 'codex-cli', processGeneration: 5 },
        targetRecipe: { id: 'y', sessionId, providerThreadId: THREAD_ID, harness: 'codex-cli', processGeneration: 6 },
        revalidateTargetProfile: async () => ({ ok: true }),
        revalidateSourceConfig: async () => ({ ok: true }),
        handoff: { compactionSha256: SOURCE_SHA, text: 'fixture handoff summary',
          textSha256: markerBodySha256, sourceModel: 'gpt-source' } };
    },
    revalidateHistoryBeforePark: async () => { calls.revalidateHistoryBeforePark += 1; return { ok: true }; },
    broadcast: () => {},
    now: () => 1_000,
    newId: () => crypto.randomUUID(),
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
    relaunchDeadlineMs: 1_000,
  });
  return { svc, calls, sessionId, owner,
    body: (extra = {}) => ({ client_request_id: 'c1', expected_owner: owner, expected_intent_revision: 0,
      model_id: 'routed-1', route_id: 'route-b', scope: 'session', ...extra }) };
}

test('a never-prompted Codex source (history mode none) skips history prep and still parks', async () => {
  const { waitFor } = require('../../../tools/wait-for');
  const h = codexRoutedSwitchHarness({ historyMode: 'none' });
  const result = await h.svc.request(h.sessionId, h.body());
  assert.equal(result.ok, true, JSON.stringify(result));
  await waitFor(() => h.svc.get(h.sessionId)?.state === 'awaiting_turn',
    { label: 'the never-prompted switch reaches its relaunched target' });
  assert.equal(h.calls.prepareHistory, 0, 'with no rollout file there is nothing to prepare');
  // not one `action === 'fork'` reader is entered (lib/lead-model-switch.js ~L1161/L1240/L1272).
  assert.equal(h.calls.revalidateHistoryBeforePark, 0, 'the pre-park history revalidation is never read');
  assert.equal(h.calls.finalizeHistoryHandoff, 0, 'the post-park handoff is never finalized');
  assert.equal(h.calls.park.length, 1, 'the source is still parked');
  assert.deepEqual(h.calls.journals, ['preparing', 'verified', 'handing_off', 'awaiting_turn'],
    'the journal still advances through verified, with no compacting handoff phase');
  const settled = h.svc.get(h.sessionId);
  assert.equal(settled.state, 'awaiting_turn');
  assert.equal(settled.reason ?? null, null, `no history/native/fork refusal: ${settled.reason}`);
  assert.equal(settled.failure_detail ?? '', '', `no failure detail: ${settled.failure_detail}`);
  assert.equal(/(?:^|_)(?:history|native|fork)_/.test(String(settled.reason || '')), false);
});

test('the same Codex switch with history mode present is unchanged', async () => {
  const { waitFor } = require('../../../tools/wait-for');
  const h = codexRoutedSwitchHarness({ historyMode: 'present' });
  const result = await h.svc.request(h.sessionId, h.body());
  assert.equal(result.ok, true, JSON.stringify(result));
  await waitFor(() => h.svc.get(h.sessionId)?.state === 'awaiting_turn',
    { label: 'the prepared-history switch reaches its relaunched target' });
  assert.equal(h.calls.prepareHistory, 1, 'present history is still prepared exactly once');
  assert.equal(h.calls.revalidateHistoryBeforePark, 1, 'and the fork readers still run');
  assert.equal(h.calls.finalizeHistoryHandoff, 1, 'the post-park handoff is still finalized');
  assert.equal(h.calls.park.length, 1);
  assert.deepEqual(h.calls.journals, ['preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn']);
});

test('a host with no history-mode resolver keeps preparing history (absent means present)', async () => {
  const { waitFor } = require('../../../tools/wait-for');
  const h = codexRoutedSwitchHarness({ historyMode: null });
  const result = await h.svc.request(h.sessionId, h.body());
  assert.equal(result.ok, true, JSON.stringify(result));
  await waitFor(() => h.svc.get(h.sessionId)?.state === 'awaiting_turn',
    { label: 'the resolver-less switch reaches its relaunched target' });
  assert.equal(h.calls.prepareHistory, 1, 'the default is present, so history is still prepared');
  assert.equal(h.calls.finalizeHistoryHandoff, 1);
  assert.deepEqual(h.calls.journals, ['preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn']);
});

// egress: `buildAppServerEnv` is
// one of the three fixed-env spawn builders. With no active env proxy its bytes are EXACTLY the
// pre-change literal; with one, it carries the switch + the proxy URL
// only — an EMPTY NO_PROXY is dropped because an empty mask is a no-op that would only hide the
// proxy from a reader. The spawn-side siblings live in tests-integration (they patch
// child_process); this one is pure.

const os = require('node:os');
const path = require('node:path');

const LOOPBACK = '127.0.0.1';
const TMP_HOME = path.join(os.tmpdir(), 'ctm-egress-home');
const PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

/** Run `fn` with `values` overlaid on the proxy env keys, restoring the exact previous state after. */
async function withEnv(values, fn) {
  const saved = new Map();
  for (const key of PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty.*/
function activeEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** The exact pre-change env literal, computed independently of the module under test. */
function preChangeEnv(extra) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: TMP_HOME,
    CODEX_HOME: TMP_HOME,
    LANG: process.env.LANG || 'C',
    ...extra,
  };
}

test('inactive: buildAppServerEnv is byte-identical to the pre-change literal', () => {
  const source = { homeDir: TMP_HOME, codexHome: TMP_HOME };
  const env = buildAppServerEnv(source, {}, undefined);
  assert.deepEqual(env, preChangeEnv({ CTM_PROCESS_ROLE: 'ctm-native-history-control' }));
});

test('inactive: a tmpDir still rides along, and no proxy key appears', () => {
  const source = { homeDir: TMP_HOME, codexHome: TMP_HOME, tmpDir: '/tmp/ctm-egress-tmp' };
  const env = buildAppServerEnv(source, {}, undefined);
  assert.deepEqual(env, preChangeEnv({ CTM_PROCESS_ROLE: 'ctm-native-history-control', TMPDIR: '/tmp/ctm-egress-tmp' }));
});

test('active: buildAppServerEnv carries HTTPS_PROXY + NODE_USE_ENV_PROXY', async () => {
  const source = { homeDir: TMP_HOME, codexHome: TMP_HOME };
  const env = await withEnv(activeEnv(9997), () => buildAppServerEnv(source, {}, undefined));
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.HTTPS_PROXY, `http://${LOOPBACK}:9997`);
  assert.equal(env.HTTP_PROXY, `http://${LOOPBACK}:9997`);
  assert.equal(env.NO_PROXY, undefined, 'an EMPTY value is not copied: it would be a no-op mask');
  assert.equal(env.CTM_PROCESS_ROLE, 'ctm-native-history-control', 'the role is still set');
});
