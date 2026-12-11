'use strict';
// syncCodingSessionModelsOffThread moves the fs/DB-heavy model/title resolution
// (claude JSONL scan + Codex state-DB reads) onto the read-pool worker, keeping only the small
// DECIDE/APPLY work on the main loop. These tests pin the routing contract that makes that safe:
//  - the legacy no-owner path does not dispatch Gemini argv to the provider-file reader;
//  - claude/codex/opencode descriptors ARE sent to the worker with the right fields
//    (opencode reads OpenCode's own SQLite store off-thread, keyed by working directory);
//  - a null worker result (pool down) SKIPS the tick instead of throwing or mutating wrongly;
//  - worker results are applied back to the in-memory session.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCodingAgentModelSync, resolveModelToRegistry } = require('../lib/coding-agent-models');
const { resolveAgentModelsRead } = require('../lib/coding-agent-models-read-op');
const { inspectTransition, computeTargetBudget } = require('../lib/harness-history-transition');
const { readCodexHistoryTransitionSnapshot, summarizeCodexHistoryRecords } = require('../lib/history-transition-read-op');
const { readNativeHistoryPrefix } = require('../lib/codex-native-history-prefix');
// The user-facing sentence for a planner reason is owned by the pure preconditions module.
const { historyPreparationMessage } = require('../lib/session-model-action-preconditions');
// Every fixture version and adapter id comes from the qualified table.
const { LATEST_QUALIFIED_CODEX_VERSION, CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT,
  CODEX_PRE_TURN_COMPACTION_SCHEMA } = require('../lib/codex-harness-qualification');
// The ONE versioned proxy-filter receipt. The scanner/planner/store tests below read the
// constant from the committed pure helper instead of re-spelling it.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('../lib/model-proxy/historical-tool-declarations');
const TEST_NATIVE_ROOTS = Object.freeze(['/tmp/source']);
const TEST_NATIVE_DOMAINS = Object.freeze(['example.test']);
const TEST_NATIVE_SETTINGS = Object.freeze({
  approvalPolicy: 'on-request',
  sandboxPolicy: Object.freeze({ type: 'workspace-write', networkAccess: false,
    writableRootsRevision: crypto.createHash('sha256').update(JSON.stringify(TEST_NATIVE_ROOTS)).digest('hex'),
    allowedDomainsRevision: crypto.createHash('sha256').update(JSON.stringify(TEST_NATIVE_DOMAINS)).digest('hex') }),
});
const QUALIFIED_ABSENT_TARGET_PROFILE = Object.freeze({
  harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, compactHash: null,
  compactHashStatus: 'known-absent-with-native-schema-receipt',
  compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64),
});
// An invented `thread_settings` object carrying every field the scanner reads from Codex's
// `thread_settings_applied` record, so a ThreadSettingsSnapshot field the scanner must accept cannot
// be lost. (The captured per-version rollout fixtures were removed by the privacy scrub.)
function codexThreadSettingsFixture(overrides = {}) {
  const settings = {
    model: 'gpt-example',
    model_provider_id: 'ctm-worker',
    service_tier: 'default',
    approval_policy: 'never',
    approvals_reviewer: 'user',
    permission_profile: {
      type: 'managed',
      file_system: {
        type: 'restricted',
        entries: [
          { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
          { path: { type: 'path', path: '/tmp/fixture/1' }, access: 'write' },
          { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
        ],
      },
      network: 'enabled',
    },
    cwd: '/tmp/fixture/1',
    runtime_workspace_roots: ['/tmp/fixture/1'],
    reasoning_effort: 'high',
    collaboration_mode: {
      mode: 'default',
      settings: { model: 'gpt-example', reasoning_effort: 'high', developer_instructions: null },
    },
    disabled_plugin_ids: [],
  };
  return { ...structuredClone(settings), ...overrides };
}
function makeDeps(overrides = {}) {
  const broadcasts = [];
  const titleWrites = [];
  const modelWrites = [];
  const dbModule = {
    getSessionTitleNew: () => null,
    setSessionTitleNew: (id, title, userRenamed) => titleWrites.push({ id, title, userRenamed }),
    updateCodingSessionModel: (...args) => modelWrites.push(args),
    getSessionIdentity: () => null,
    ...overrides.dbModule,
  };
  const sessions = overrides.sessions || new Map();
  const persistCalls = [];
  const defaultPersistModelSelections = async (intents, metadata = {}) => {
    persistCalls.push(intents);
    for (const intent of intents) {
      if (intent.modelId) {
        modelWrites.push([
          intent.id,
          intent.modelProvider || '',
          intent.modelId,
          intent.agentSessionId || '',
        ]);
      }
      if (intent.title) titleWrites.push({ id: intent.id, title: intent.title, userRenamed: false });
    }
    return {
      entries: intents.map((intent) => ({
        id: intent.id,
        generation: intent.generation,
        capturedSignature: intent.capturedSignature,
        modelPersisted: !!intent.modelId,
        titleApplied: !!intent.title,
        title: intent.title || '',
        titleSynced: intent.agentType === 'codex',
      })),
      generation: metadata.generation,
    };
  };
  const persistModelSelections = overrides.disablePersistModelSelections
    ? undefined
    : (overrides.persistModelSelections || defaultPersistModelSelections);
  return {
    broadcasts,
    titleWrites,
    modelWrites,
    persistCalls,
    sessions,
    factoryArgs: {
      sessions,
      dbModule,
      broadcastSessionList: () => broadcasts.push(Date.now()),
      resolveClaudeJsonlPath: () => '/fake/path.jsonl',
      resolveAgentModelsOffThread: overrides.resolveAgentModelsOffThread,
      persistModelSelections,
      modelSyncYield: overrides.modelSyncYield,
      modelSyncNow: overrides.modelSyncNow,
      reportModelSyncDiagnostic: overrides.reportModelSyncDiagnostic,
    },
  };
}
// Codex 0.164.0 tags the source of each content position in
// `internal_chat_message_metadata_passthrough.content_item_metadata[].provenance.type`
// (codex-rs/protocol/src/models/item_metadata.rs @ rust-v0.164.0). The recursive text check read
// that label as a content modality and refused every measured 0.164.0 rollout. These cases pin the
// content/metadata boundary: text content is complete, and an unmeasured or malformed sidecar is
// still an explicit refusal, on all three text-bearing paths.
function codex164Sidecar(extra = {}) {
  return { turn_id: 'turn-metadata', create_time: 1791936000.5, ...extra };
}
function codex164Message({ id, sidecar, content, type = 'message' }) {
  const payload = { type, id, role: 'user', content: content || [{ type: 'input_text', text: 'fixture text' }] };
  if (sidecar !== undefined) payload.internal_chat_message_metadata_passthrough = sidecar;
  return { type: 'response_item', payload };
}
test('Gemini stays out of provider file reads; Claude/Codex/OpenCode are sent to the worker', async () => {
  let capturedItems = null;
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1' }],
    ['x1', { id: 'x1', cmd: 'codex', _claudeSessionId: 'thread-x1' }],
    ['g1', { id: 'g1', cmd: 'gemini', args: ['--model', 'gemini-2.5-pro'] }],
    ['o1', { id: 'o1', cmd: 'opencode', cwd: '/work/wt', args: ['--model', 'zai/glm-5.2'] }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async (items) => { capturedItems = items; return []; },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  assert.ok(Array.isArray(capturedItems), 'worker was called');
  const ids = capturedItems.map((i) => i.id).sort();
  assert.deepEqual(ids, ['c1', 'o1', 'x1'], 'gemini inline; claude+codex+opencode sent to worker');
  assert.equal('model_id' in sessions.get('g1'), false, 'argv does not fabricate Gemini model evidence');
  const claudeItem = capturedItems.find((i) => i.id === 'c1');
  assert.equal(claudeItem.agentType, 'claude');
  assert.equal(claudeItem.claudeJsonlPath, '/fake/path.jsonl', 'claude jsonl path resolved on main');
  const codexItem = capturedItems.find((i) => i.id === 'x1');
  assert.equal(codexItem.agentType, 'codex');
  assert.equal(codexItem.codexThreadId, 'thread-x1');
  const opencodeItem = capturedItems.find((i) => i.id === 'o1');
  assert.equal(opencodeItem.agentType, 'opencode');
  assert.equal(opencodeItem.directory, '/work/wt', 'opencode cwd forwarded so the worker can key its store');
});
test('read-pool model op routes native owners and refuses OpenCode cwd-only descriptors', () => {
  const owner = { ctmSessionId: 'g', agentType: 'gemini', providerSessionId: 'gemini-session', processGeneration: 3 };
  const results = resolveAgentModelsRead({ items: [
    { id: 'g', agentType: 'gemini', owner, geminiTranscriptPath: '/no-such-gemini-home/session.json', providerEnv: { GEMINI_CLI_HOME: '/no-such-gemini-home' } },
    { id: 'o', agentType: 'opencode', directory: '/work/wt' },
  ] });
  assert.deepEqual(results[0].owner, owner);
  assert.deepEqual(results[0].observations, []);
  assert.equal(results[0].reason, 'root_unavailable');
  assert.equal(results[1].reason, 'session_id_required');
  assert.equal('modelName' in results[1], false);
  assert.throws(() => resolveAgentModelsRead({ items: Array(33).fill({ id: 'g', agentType: 'gemini' }) }), { code: 'CTM_READ_POOL_PAGE_TOO_LARGE' });
});
test('history transition planner admits fitting portable history without a destination preturn', () => {
  const result = inspectTransition({
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', modelId: 'gpt-6.1-sol',
      controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE,
      modelId: 'routed-1', contextTokens: 1_000_000,
      maxOutputTokens: 20_000, plannedRequestOutputTokens: 4_000, nativeCompactThresholdTokens: null,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread',
      checkpoint: { kind: 'last-turn', id: 'turn-7' }, estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
      historyKinds: ['text', 'tool-pair'], toolPairsValid: true, opaque: false, encrypted: false,
      compactionHashes: [], previousSettings: { cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS } },
    signal: new AbortController().signal,
  });
  assert.equal(result.action, 'reuse');
  assert.equal(result.reason, 'history_fits_target');
  assert.equal(result.sourceCheckpoint.id, 'turn-7');
  assert.equal(result.targetBudgetTokens, 996_000);
  assert.equal(result.evidenceKind, 'codex-native-context-token-usage');
});
test('history transition planner refuses unknown or unsafe cross-provider history precisely', () => {
  const base = {
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', sourceModelId: 'source-model', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE,
      contextTokens: 200_000, plannedRequestOutputTokens: 4_000,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread',
      checkpoint: { kind: 'last-turn', id: 'turn-7' }, estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
      historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: false,
      compactionHashes: [], previousSettings: { cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS } },
  };
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, estimate: null } }).reason,
    'history_estimate_unknown');
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, nativeCurrentPolicyStatus: 'mismatch' } }).reason,
    'native_current_policy_mismatch');
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, currentThreadSettingsModel: 'different-model' } }).reason,
    'native_current_model_mismatch');
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, opaque: true } }).reason,
    'opaque_history_not_portable');
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, encrypted: true } }).reason,
    'encrypted_history_not_portable');
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, toolPairsValid: false } }).reason,
    'unpaired_tool_history');
});
// The rename is
// dropped — the gate keeps `encrypted_history_not_portable` — and only the copy changes, so the
// reason an encrypted-history refusal names is the reason its sentence explains.
test('the encrypted-history refusal keeps its name and explains the encrypted summary', () => {
  const reason = inspectTransition({
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE,
      contextTokens: 200_000, plannedRequestOutputTokens: 4_000,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread',
      checkpoint: { kind: 'last-turn', id: 'turn-7' }, estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
      historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: true,
      compactionHashes: [], previousSettings: { cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS } },
    signal: new AbortController().signal,
  }).reason;
  assert.equal(reason, 'encrypted_history_not_portable', 'the reason name is kept: no rename lands with this change');
  assert.equal(historyPreparationMessage(reason),
    'Earlier history exists only as an encrypted summary that the target model cannot read, so it cannot be carried over. The current session is still running unchanged.');
});
test('history transition planner refuses unqualified source compaction and never invents a checkpoint', () => {
  const result = inspectTransition({
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE,
      contextTokens: 200_000, plannedRequestOutputTokens: 4_000,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread',
      checkpoint: { kind: 'last-turn', id: 'turn-7' }, estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
      historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: false,
      compactionHashes: [], previousSettings: { cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS } },
    signal: new AbortController().signal,
  });
  assert.equal(result.action, 'unsupported');
  assert.equal(result.reason, 'source_compaction_unqualified');
  const unknown = inspectTransition({
    sourceRecipe: { origin: 'native-codex', providerId: 'openai' },
    targetRecipe: { providerId: 'fixture-route', harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, contextTokens: 1_000_000 },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread', checkpoint: null,
      estimate: { inputTokens: 1 }, historyKinds: ['text'], toolPairsValid: true },
    signal: new AbortController().signal,
  });
  assert.equal(unknown.reason, 'source_checkpoint_unknown');
});
// the distinct `native-tool-declarations` kind crosses only to an authenticated routed Codex target
// whose durable recipe carries the EXACT versioned proxy-filter receipt. Everything else keeps its
// refusal: no receipt, a wrong receipt, no route, a non-Codex target, or any other opaque content.
test('native tool declarations need a routed Codex target carrying the exact proxy receipt', () => {
  const base = {
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', sourceModelId: 'source-model',
      controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION,
      cyberAccessProgram: null },
    targetRecipe: { providerId: 'fixture-route', ...QUALIFIED_ABSENT_TARGET_PROFILE, routeId: 'fixture-route',
      historyToolFilterReceipt: CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT,
      contextTokens: 200_000, plannedRequestOutputTokens: 4_000, nativeCompactThresholdTokens: null,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g1', sourceThreadId: 'source-thread',
      checkpoint: { kind: 'last-turn', id: 'turn-7' },
      estimate: { inputTokens: 100, evidenceKind: 'codex-native-context-token-usage' },
      historyKinds: ['text', 'native-tool-declarations'], toolPairsValid: true, opaque: false, encrypted: false,
      compactionHashes: [], nativeCurrentPolicyStatus: 'not-present',
      previousSettings: { cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS } },
  };
  const withRecipe = (overrides) => ({ ...base, targetRecipe: { ...base.targetRecipe, ...overrides } });
  const withoutReceipt = () => {
    const recipe = { ...base.targetRecipe };
    delete recipe.historyToolFilterReceipt;
    return { ...base, targetRecipe: recipe };
  };

  // The exact receipt on a routed Codex target passes through the ordinary checks and reuses.
  const admitted = inspectTransition(base);
  assert.equal(admitted.action, 'reuse', JSON.stringify(admitted));
  assert.equal(admitted.reason, 'history_fits_target');

  // Missing / null / wrong receipts are the fixed refusal -- never a silent pass.
  assert.equal(inspectTransition(withoutReceipt()).reason, 'target_tool_declarations_filter_unqualified');
  assert.equal(inspectTransition(withRecipe({ historyToolFilterReceipt: null })).reason,
    'target_tool_declarations_filter_unqualified');
  for (const wrong of ['ctm-proxy-historical-tools-v2', 'historical-tools-v1', '', 'opaque', 1, true, {}]) {
    assert.equal(inspectTransition(withRecipe({ historyToolFilterReceipt: wrong })).reason,
      'target_tool_declarations_filter_unqualified', String(wrong));
  }
  // A native (route-less) Codex target is not the authenticated proxy launch path either.
  assert.equal(inspectTransition(withRecipe({ routeId: null })).reason, 'target_tool_declarations_filter_unqualified');
  assert.equal(inspectTransition(withRecipe({ routeId: '' })).reason, 'target_tool_declarations_filter_unqualified');

  // Same-provider native reuse still wins BEFORE the receipt gate: the history never moves providers.
  const nativeReuse = inspectTransition({ ...withoutReceipt(),
    targetRecipe: { ...withoutReceipt().targetRecipe, providerId: 'openai' } });
  assert.equal(nativeReuse.action, 'reuse');
  assert.equal(nativeReuse.reason, 'same_provider_native_history');

  // A non-Codex target refuses the kind even with the exact receipt: the filter is proven only for
  // the local CTM proxy Codex launch path.
  const claudeTarget = {
    ...base,
    sourceRecipe: { origin: 'routed-proxy', harness: null, providerId: 'source-route', sourceModelId: 'source-model' },
    targetRecipe: { ...base.targetRecipe, harness: 'claude-code', harnessVersion: null },
  };
  assert.equal(inspectTransition(claudeTarget).reason, 'target_tool_declarations_filter_unqualified');

  // Other opaque content in the same snapshot still refuses as opaque, and an unqualified kind is
  // still refused -- the change never launders generic history.
  assert.equal(inspectTransition({ ...base, snapshot: { ...base.snapshot, opaque: true } }).reason,
    'opaque_history_not_portable');
  assert.equal(inspectTransition({ ...base,
    snapshot: { ...base.snapshot, historyKinds: ['text', 'some-unqualified-kind'] } }).reason,
    'history_kind_unsupported');
  assert.equal(inspectTransition({ ...base,
    snapshot: { ...base.snapshot, historyKinds: ['text', 'native-tool-declarations', 'opaque'], opaque: true } }).reason,
    'opaque_history_not_portable');
  // The filtered declaration is not media: the media rule keeps its own refusal.
  assert.equal(inspectTransition({ ...claudeTarget,
    snapshot: { ...base.snapshot, historyKinds: ['text', 'native-media'] } }).reason,
    'history_media_not_portable');
});
test('Codex history summary uses only active post-compaction records and returns metadata only', () => {
  const records = [
    { type: 'response_item', payload: { type: 'function_call', call_id: 'old-call', name: 'private-tool' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'old-turn' } },
    { type: 'compacted', payload: { compaction_hash: 'same-hash', turn_id: 'compact-turn' } },
    { type: 'turn_context', payload: { turn_id: 'turn-8', model: 'gpt-6.1-sol', comp_hash: 'same-hash',
      cyber_access_program: 'codex-test-program', approval_policy: 'on-request',
      sandbox_policy: { type: 'workspace-write', network_access: false, writable_roots: ['/private/source'], allowed_domains: [] } } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call-8', name: 'private-tool' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-8', output: 'private result' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-8' } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 426000, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 426000 },
      last_token_usage: { input_tokens: 426000, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 426000 }, model_context_window: 1000000,
    } } },
  ];
  const result = summarizeCodexHistoryRecords(records, { threadId: 'thread-8', generation: 'g1' });
  assert.equal(result.complete, true);
  assert.equal(result.checkpoint.id, 'turn-8');
  assert.equal(result.estimate.inputTokens, 426000);
  assert.equal(result.estimate.evidenceKind, 'codex-native-context-token-usage');
  assert.equal(result.previousSettings.cyberAccessProgram, 'codex-test-program');
  assert.equal(result.previousSettings.approvalPolicy, 'on-request');
  assert.equal(result.previousSettings.sandboxPolicy.type, 'workspace-write');
  assert.equal(JSON.stringify(result.previousSettings).includes('/private/source'), false,
    'persistable settings metadata represents sandbox paths by a digest');
  assert.deepEqual(result.nativePolicyControl.writableRoots, ['/private/source'],
    'the private in-memory control projection carries only bounded values needed to reproduce the source sandbox');
  assert.deepEqual(result.historyKinds, ['native-lifecycle', 'text', 'tool-pair']);
  assert.equal(result.toolPairsValid, true);
  assert.deepEqual(result.compactionHashes, ['same-hash']);
  assert.equal(JSON.stringify(result).includes('private result'), false);
  assert.equal(JSON.stringify(result).includes('private-tool'), false);
});
test('thin native forks inherit bounded rollout prefixes and preserve completed-turn settings across thread settings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-prefix-'));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousSessions = process.env.CTM_CODEX_SESSIONS_DIR;
  const sessionsRoot = path.join(root, '.codex', 'sessions');
  const day = path.join(sessionsRoot, '2026', '10', '14');
  fs.mkdirSync(day, { recursive: true });
  process.env.HOME = root; delete process.env.CODEX_HOME; delete process.env.CTM_CODEX_SESSIONS_DIR;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
    if (previousSessions === undefined) delete process.env.CTM_CODEX_SESSIONS_DIR; else process.env.CTM_CODEX_SESSIONS_DIR = previousSessions;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ids = {
    grandparent: '10000000-0000-4000-8000-000000000001',
    parent: '10000000-0000-4000-8000-000000000002',
    child: '10000000-0000-4000-8000-000000000003',
    grandparentRollout: '10000000-0000-4000-8000-000000000004',
    parentRollout: '10000000-0000-4000-8000-000000000005',
    turn: '20000000-0000-4000-8000-000000000001',
  };
  const rollout = (id) => path.join(day, `rollout-2026-10-14T12-00-00-${id}.jsonl`);
  const write = (file, records) => fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const nativeSettings = codexThreadSettingsFixture();
  const grandparentRecords = [
    { type: 'session_meta', ordinal: 0, timestamp: '2026-10-14T12:00:00Z', payload: { id: ids.grandparent, model_provider: 'openai' } },
    { type: 'turn_context', ordinal: 1, timestamp: '2026-10-14T12:00:01Z', payload: { turn_id: ids.turn, model: 'gpt-source', effort: 'medium', cyber_access_program: null,
      approval_policy: nativeSettings.approval_policy, approvals_reviewer: nativeSettings.approvals_reviewer, cwd: nativeSettings.cwd,
      permission_profile: structuredClone(nativeSettings.permission_profile),
      collaboration_mode: { ...structuredClone(nativeSettings.collaboration_mode),
        settings: { ...structuredClone(nativeSettings.collaboration_mode.settings), model: 'gpt-source' } },
      disabled_plugin_ids: structuredClone(nativeSettings.disabled_plugin_ids), sandbox_policy: { type: 'workspace-write' } } },
    { type: 'world_state', ordinal: 2, timestamp: '2026-10-14T12:00:02Z', payload: { full: true, state: { metadata: { opaque: true } } } },
    { type: 'event_msg', ordinal: 3, timestamp: '2026-10-14T12:00:03Z', payload: { type: 'task_complete', turn_id: ids.turn } },
  ];
  write(rollout(ids.grandparentRollout), grandparentRecords);
  const grandparentBytes = fs.statSync(rollout(ids.grandparentRollout)).size;
  const parentRecords = [
    { type: 'session_meta', ordinal: 4, timestamp: '2026-10-14T12:00:04Z', payload: { id: ids.parent, forked_from_id: ids.grandparent,
      forked_from_ordinal_exclusive: 4, history_base: { thread_id: ids.grandparentRollout, end_ordinal_exclusive: 4, end_byte_offset: grandparentBytes } } },
    { type: 'event_msg', ordinal: 5, timestamp: '2026-10-14T12:00:05Z', payload: { type: 'thread_settings_applied', thread_id: ids.parent,
      thread_settings: codexThreadSettingsFixture({ model: 'gpt-parent', model_provider_id: 'openai' }) } },
  ];
  write(rollout(ids.parentRollout), parentRecords);
  const parentBytes = fs.statSync(rollout(ids.parentRollout)).size;
  const childRecords = [
    { type: 'session_meta', ordinal: 6, timestamp: '2026-10-14T12:00:06Z', payload: { id: ids.child, forked_from_id: ids.parent,
      forked_from_ordinal_exclusive: 6, history_base: { thread_id: ids.parentRollout, end_ordinal_exclusive: 6, end_byte_offset: parentBytes } } },
    { type: 'event_msg', ordinal: 7, timestamp: '2026-10-14T12:00:07Z', payload: { type: 'thread_settings_applied', thread_id: ids.child,
      thread_settings: codexThreadSettingsFixture({ model: 'gpt-target', model_provider_id: 'ctm-worker' }) } },
  ];
  write(rollout(ids.child), childRecords);
  const first = readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.lineageIds.sort(), [ids.child, ids.parent, ids.grandparent, ids.parentRollout, ids.grandparentRollout].sort());
  const summary = summarizeCodexHistoryRecords(first.records, { threadId: ids.child, generation: 'native-prefix-test', lineageThreadIds: first.lineageIds });
  assert.equal(summary.complete, true);
  assert.equal(summary.checkpoint.id, ids.turn);
  assert.equal(summary.previousSettings.model, 'gpt-source', 'thread_settings_applied remains current selection and does not replace completed-turn truth');
  assert.equal(summary.currentThreadSettingsModel, 'gpt-target', 'current settings are exposed separately from completed-turn model truth');
  assert.equal(summary.nativeCurrentPolicyStatus, 'match', 'the settings preserve the completed turn permission and workspace policy');
  assert.ok(summary.historyKinds.includes('native-lifecycle'));
  assert.equal(summary.opaque, true, 'an opaque nested marker inherited from the native ancestor remains unsafe');
  const changedCurrentPolicy = structuredClone(first.records);
  changedCurrentPolicy.findLast((record) => record.type === 'event_msg' && record.payload?.type === 'thread_settings_applied')
    .payload.thread_settings.cwd = '/tmp/other-workspace';
  const changedSummary = summarizeCodexHistoryRecords(changedCurrentPolicy, { threadId: ids.child,
    generation: 'native-prefix-test-changed', lineageThreadIds: first.lineageIds });
  assert.equal(changedSummary.nativeCurrentPolicyStatus, 'mismatch', 'changed current permissions remain explicit and block planning');
  const stableDigest = JSON.stringify(first.ancestryDigests);
  fs.appendFileSync(rollout(ids.parentRollout), `${JSON.stringify({ type: 'event_msg', ordinal: 6, timestamp: '2026-10-14T12:01:00Z', payload: { type: 'task_started', turn_id: '30000000-0000-4000-8000-000000000001' } })}\n`);
  const afterParentAppend = readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child });
  assert.equal(afterParentAppend.ok, true, JSON.stringify(afterParentAppend));
  assert.equal(JSON.stringify(afterParentAppend.ancestryDigests), stableDigest, 'ancestor appends after the native offset do not alter the inherited snapshot');
  // Codex can compress an idle ancestor to `.jsonl.zst`, then append to a re-materialized plain
  // `.jsonl`, leaving the stale compressed copy beside it. Codex hides a compressed sibling while the
  // plain file exists, so the base is the plain file, never native_history_base_ambiguous.
  fs.writeFileSync(`${rollout(ids.parentRollout)}.zst`, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  const besideStaleCompressed = readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child });
  assert.equal(besideStaleCompressed.ok, true, JSON.stringify(besideStaleCompressed));
  assert.equal(JSON.stringify(besideStaleCompressed.ancestryDigests), stableDigest, 'the plain ancestor is the one read');
  fs.rmSync(`${rollout(ids.parentRollout)}.zst`);

  const malformed = structuredClone(childRecords);
  malformed[0].payload.history_base.end_byte_offset -= 1;
  write(rollout(ids.child), malformed);
  assert.equal(readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child }).ok, false,
    'a prefix offset that does not end at a newline is refused');
  malformed[0].payload.history_base.thread_id = ids.child;
  malformed[0].payload.forked_from_id = ids.child;
  malformed[0].payload.history_base.end_byte_offset = fs.statSync(rollout(ids.child)).size;
  malformed[0].payload.history_base.end_ordinal_exclusive = 8;
  malformed[0].payload.forked_from_ordinal_exclusive = 8;
  write(rollout(ids.child), malformed);
  assert.equal(readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child }).ok, false,
    'a cyclic native ancestry pointer is refused');
  malformed[0].payload.history_base.thread_id = '90000000-0000-4000-8000-000000000009';
  malformed[0].payload.forked_from_id = '90000000-0000-4000-8000-000000000009';
  write(rollout(ids.child), malformed);
  assert.equal(readNativeHistoryPrefix(rollout(ids.child), { expectedThreadId: ids.child }).ok, false,
    'a parent rollout outside the canonical Codex sessions roots is refused');
});
// Every rollout on a pinned qualified Codex holds a world_state line larger than the old 1 MiB
// per-line bound, so the production prefix reader refused every rollout before the scanner ever ran.
// The line bound is a sanity limit; the whole prefix stays bounded by MAX_BYTES.
test('the native history prefix reads multi-megabyte native record lines and still bounds a line above MAX_LINE', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-line-bound-'));
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousSessions = process.env.CTM_CODEX_SESSIONS_DIR;
  const day = path.join(root, '.codex', 'sessions', '2026', '10', '14');
  fs.mkdirSync(day, { recursive: true });
  process.env.HOME = root; delete process.env.CODEX_HOME; delete process.env.CTM_CODEX_SESSIONS_DIR;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
    if (previousSessions === undefined) delete process.env.CTM_CODEX_SESSIONS_DIR; else process.env.CTM_CODEX_SESSIONS_DIR = previousSessions;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const threadId = '40000000-0000-4000-8000-000000000001';
  const rolloutId = '40000000-0000-4000-8000-000000000002';
  const file = path.join(day, `rollout-2026-10-14T12-00-00-${rolloutId}.jsonl`);
  const write = (records) => fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const worldState = (bytes) => ({ type: 'world_state', ordinal: 1, timestamp: '2026-10-14T12:00:01Z',
    payload: { full: true, state: { environment: { blob: 'x'.repeat(bytes) } } } });
  const meta = { type: 'session_meta', ordinal: 0, timestamp: '2026-10-14T12:00:00Z', payload: { id: threadId, cli_version: LATEST_QUALIFIED_CODEX_VERSION } };

  write([meta, worldState(3 * 1024 * 1024)]);
  const accepted = readNativeHistoryPrefix(file, { expectedThreadId: threadId });
  assert.equal(accepted.ok, true, `a ~3 MiB native line reads: ${JSON.stringify(accepted.reason || null)}`);
  assert.equal(accepted.records.length, 2);

  write([meta, worldState(9 * 1024 * 1024)]);
  const refused = readNativeHistoryPrefix(file, { expectedThreadId: threadId });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'native_history_prefix_record_invalid', 'a line beyond the sanity bound is still refused');
});
// A subagent rollout's token_usage_record carries the PARENT session in
// payload.session_id, announced by that rollout's own session_meta. Only that announced value is
// accepted, and only for session ownership: thread_id ownership still has to come from lineage.
test('a subagent usage record may carry the session id announced by its own session_meta', () => {
  const threadId = '50000000-0000-4000-8000-000000000001';
  const parentSessionId = '50000000-0000-4000-8000-000000000002';
  const unrelatedSessionId = '50000000-0000-4000-8000-000000000003';
  const usage = (inputTokens) => ({ input_tokens: inputTokens, cached_input_tokens: 0, cache_write_input_tokens: 0,
    output_tokens: 2, reasoning_output_tokens: 1, total_tokens: inputTokens + 3 });
  const records = ({ sessionId, usageThreadId = threadId }) => [
    { type: 'session_meta', payload: { id: threadId, session_id: parentSessionId, cli_version: LATEST_QUALIFIED_CODEX_VERSION } },
    { type: 'turn_context', payload: { turn_id: 'turn-subagent', model: 'any-model' } },
    { type: 'token_usage_record', timestamp: '2026-10-14T00:00:02.000Z', ordinal: 3, payload: {
      thread_id: usageThreadId, session_id: sessionId, turn_id: 'turn-subagent',
      root_turn_id: 'turn-subagent', response_id: 'response-subagent',
      usage: usage(9), turn_token_usage: usage(9), thread_token_usage: usage(50),
    } },
  ];

  const accepted = summarizeCodexHistoryRecords(records({ sessionId: parentSessionId }), { threadId, generation: 'g-1c' });
  assert.equal(accepted.complete, true, `the announced parent session id is accepted: ${JSON.stringify(accepted.reason || null)}`);

  const refused = summarizeCodexHistoryRecords(records({ sessionId: unrelatedSessionId }), { threadId, generation: 'g-1c-unrelated' });
  assert.equal(refused.complete, false);
  assert.equal(refused.reason, 'native_token_usage_record_invalid');

  const wrongThread = summarizeCodexHistoryRecords(records({ sessionId: parentSessionId, usageThreadId: parentSessionId }),
    { threadId, generation: 'g-1c-thread' });
  assert.equal(wrongThread.reason, 'native_token_usage_record_invalid',
    'the announced session id never widens thread_id ownership, which still comes from lineage');
});
test('Codex world-state and token-usage records require the measured native schema and preserve replay state', () => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const records = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-world', root_turn_id: 'turn-world',
      started_at: 1791936000, model_context_window: 1000000, collaboration_mode_kind: 'default' } },
    { type: 'turn_context', payload: { turn_id: 'turn-world', model: 'any-model' } },
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', ordinal: 1, payload: { full: true, state: { environment: { revision: 3 }, tools: ['native-tool-state'] } } },
    { type: 'world_state', timestamp: '2026-10-14T00:00:01.000Z', ordinal: 2, payload: { full: false, state: { environment: { revision: 4 } } } },
    { type: 'token_usage_record', timestamp: '2026-10-14T00:00:02.000Z', ordinal: 3, payload: {
      thread_id: threadId, session_id: threadId, turn_id: 'turn-world',
      root_turn_id: 'turn-world', response_id: 'response-world',
      usage: { input_tokens: 9, cached_input_tokens: 2, cache_write_input_tokens: 0,
        output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 12 },
      turn_token_usage: { input_tokens: 9, cached_input_tokens: 2, cache_write_input_tokens: 0,
        output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 12 },
      thread_token_usage: { input_tokens: 50, cached_input_tokens: 4, cache_write_input_tokens: 0,
        output_tokens: 40, reasoning_output_tokens: 3, total_tokens: 90 },
    } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: 'turn-world',
      item: { type: 'AgentMessage', id: 'agent-message-1', content: [{ type: 'Text', text: 'answer' }] },
      started_at_ms: 1, completed_at_ms: 2 } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-world', root_turn_id: 'turn-world',
      last_agent_message: 'answer', started_at: 1791936000, completed_at: 1791936001,
      duration_ms: 1000, time_to_first_token_ms: 100 } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 9, cached_input_tokens: 2, cache_write_input_tokens: 0,
        output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 12 },
      last_token_usage: { input_tokens: 9, cached_input_tokens: 2, cache_write_input_tokens: 0,
        output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 12 }, model_context_window: 1000000,
    } } },
  ];
  const result = summarizeCodexHistoryRecords(records, { threadId, generation: 'g-world' });
  assert.equal(result.complete, true);
  assert.equal(result.estimate.inputTokens, 12, 'thread-cumulative usage is not substituted for active context usage');
  assert.ok(result.historyKinds.includes('native-world-state'), 'native state survives only through the native fork path');
  assert.ok(result.historyKinds.includes('native-lifecycle'), 'typed item_completed lifecycle metadata is recognized without treating it as a response_item');
  assert.equal(JSON.stringify(result).includes('native-tool-state'), false, 'state contents never leave the scanner');

  const missingBaseline = summarizeCodexHistoryRecords([
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', ordinal: 1, payload: { full: false, state: { environment: { revision: 4 } } } },
  ], { threadId, generation: 'g-world-patch' });
  assert.equal(missingBaseline.reason, 'native_world_state_patch_without_baseline');
  const encrypted = summarizeCodexHistoryRecords([
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', ordinal: 1, payload: { full: true, state: { plugins: [{ encrypted_content: 'sealed' }] } } },
  ], { threadId, generation: 'g-world-encrypted' });
  assert.equal(encrypted.encrypted, true);
  const unknown = summarizeCodexHistoryRecords([
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', payload: { full: true, state: {}, newMeaningfulField: true } },
  ], { threadId, generation: 'g-world-unknown' });
  assert.equal(unknown.reason, 'native_world_state_schema_unknown');
  const invalidOrdinal = summarizeCodexHistoryRecords([
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', ordinal: -1, payload: { full: true, state: {} } },
  ], { threadId, generation: 'g-world-invalid-ordinal' });
  assert.equal(invalidOrdinal.reason, 'native_world_state_schema_unknown');
  const unknownEnvelope = summarizeCodexHistoryRecords([
    { type: 'world_state', timestamp: '2026-10-14T00:00:00.000Z', ordinal: 1, provider_secret: 'must-refuse', payload: { full: true, state: {} } },
  ], { threadId, generation: 'g-world-unknown-envelope' });
  assert.equal(unknownEnvelope.reason, 'native_world_state_schema_unknown');
  const unsupportedCompletedItem = summarizeCodexHistoryRecords([
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: 'turn-world',
      item: { type: 'Extension', id: 'extension-item', kind: 'unknown.extension', opaque_payload: { value: true } },
      completed_at_ms: 2 } },
  ], { threadId, generation: 'g-world-unsupported-completed-item' });
  assert.equal(unsupportedCompletedItem.reason, 'unsupported_native_item_completed_event');
  const encryptedCompletedItem = summarizeCodexHistoryRecords([
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: 'turn-world',
      item: { type: 'AgentMessage', id: 'agent-message-sealed', content: [{ type: 'Text', encrypted_content: 'sealed' }] },
      completed_at_ms: 2 } },
  ], { threadId, generation: 'g-world-encrypted-completed-item' });
  assert.equal(encryptedCompletedItem.encrypted, true);
  const malformedCompletedItem = summarizeCodexHistoryRecords([
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: 'turn-world',
      item: { type: 'AgentMessage', id: 'agent-message-unknown', content: [] }, completed_at_ms: 2,
      newMeaningfulField: true } },
  ], { threadId, generation: 'g-world-malformed-completed-item' });
  assert.equal(malformedCompletedItem.reason, 'unsupported_native_item_completed_event');
});
test('Codex history transition records the actual session_meta provider origin without guessing from model names', () => {
  const result = summarizeCodexHistoryRecords([
    { type: 'session_meta', payload: { id: 'thread-origin', model_provider: 'openai', cli_version: LATEST_QUALIFIED_CODEX_VERSION } },
    { type: 'turn_context', payload: { turn_id: 'turn-origin', model: 'any-model-label' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-origin' } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 8, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 2, reasoning_output_tokens: 0, total_tokens: 10 },
      last_token_usage: { input_tokens: 8, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 2, reasoning_output_tokens: 0, total_tokens: 10 }, model_context_window: null,
    } } },
  ], { threadId: 'thread-origin', generation: 'g-origin' });
  assert.equal(result.previousSettings.modelProvider, 'openai');
  assert.equal(result.previousSettings.programVersion, LATEST_QUALIFIED_CODEX_VERSION);
});
test('Codex compaction replacement remains subject to opaque, hash, and unknown-item refusal', () => {
  const base = [
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'old' }] } },
    { type: 'compacted', payload: { comp_hash: 'new-hash', replacement_history: [{ type: 'text', text: 'summary' }] } },
    { type: 'turn_context', payload: { turn_id: 'turn-10', comp_hash: 'new-hash' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-10' } },
  ];
  const good = summarizeCodexHistoryRecords(base, { threadId: 'thread-10', generation: 'g3' });
  assert.equal(good.opaque, false, 'pre-compaction details do not poison a known replacement');
  assert.deepEqual(good.compactionHashes, ['new-hash']);
  const encrypted = summarizeCodexHistoryRecords([
    ...base.slice(0, 1),
    { type: 'compacted', payload: { comp_hash: 'new-hash', replacement_history: [{ type: 'message', content: [{ encrypted_content: 'sealed' }] }] } },
  ], { threadId: 'thread-10', generation: 'g3' });
  assert.equal(encrypted.complete, true);
  assert.equal(encrypted.encrypted, true, 'encrypted replacement payload is surfaced after compaction reset');
  const unknownItem = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'provider_custom_unknown', data: 'opaque-by-default' } },
  ], { threadId: 'thread-10', generation: 'g3' });
  assert.equal(unknownItem.reason, 'unsupported_native_history_item');
});
test(`Codex ${LATEST_QUALIFIED_CODEX_VERSION} history shapes split droppable reasoning ciphertext from blocking ciphertext`, () => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const messageItem = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] } };

  // Reasoning ciphertext alone is droppable and counted.
  const reasoningCiphertext = summarizeCodexHistoryRecords([
    { type: 'session_meta', payload: { id: threadId, cli_version: LATEST_QUALIFIED_CODEX_VERSION } },
    { type: 'response_item', payload: { type: 'reasoning', id: 'reasoning-1', encrypted_content: 'sealed-reasoning', summary: [] } },
    messageItem,
  ], { threadId, generation: 'g-1a' });
  assert.equal(reasoningCiphertext.complete, true, JSON.stringify(reasoningCiphertext));
  assert.equal(reasoningCiphertext.encrypted, false, 'reasoning ciphertext alone never blocks the portable-history gate');
  assert.equal(reasoningCiphertext.droppableReasoningCount, 1);
  assert.deepEqual(reasoningCiphertext.historyKinds, ['text']);
  assert.equal(JSON.stringify(reasoningCiphertext).includes('sealed-reasoning'), false, 'ciphertext never leaves the scanner');

  // Readable reasoning plaintext beside the ciphertext stays droppable, not blocking.
  const reasoningWithPlaintext = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'reasoning', id: 'reasoning-2', encrypted_content: 'sealed-reasoning',
      summary: [{ type: 'summary_text', text: 'readable reasoning summary' }] } },
  ], { threadId, generation: 'g-1e' });
  assert.equal(reasoningWithPlaintext.complete, true, JSON.stringify(reasoningWithPlaintext));
  assert.equal(reasoningWithPlaintext.encrypted, false);
  assert.equal(reasoningWithPlaintext.droppableReasoningCount, 1);

  // Ciphertext nested below the item's own top-level encrypted_content still blocks.
  const nestedReasoningCiphertext = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'reasoning', id: 'reasoning-3', encrypted_content: 'sealed-reasoning',
      content: [{ type: 'reasoning_text', text: 'readable reasoning', encrypted_content: 'sealed-nested-reasoning' }] } },
  ], { threadId, generation: 'g-1e-nested' });
  assert.equal(nestedReasoningCiphertext.complete, true, JSON.stringify(nestedReasoningCiphertext));
  assert.equal(nestedReasoningCiphertext.encrypted, true, 'nested reasoning ciphertext is not droppable');
  assert.equal(nestedReasoningCiphertext.droppableReasoningCount, 1);

  // A `compaction` item inside replacement_history is tracked by digest
  // instead of collapsing into the blanket `encrypted` flag. The source model's plaintext handoff
  // (lib/codex-source-handoff.js) is what makes that digest portable, so the flag alone no longer
  // refuses -- the planner decides, from `encryptedCompactions` + `handoffCovers`.
  const compactionCiphertext = summarizeCodexHistoryRecords([
    { type: 'compacted', payload: { comp_hash: 'hash-compaction', replacement_history: [
      { type: 'text', text: 'summary' },
      { type: 'compaction', id: 'compaction-1', encrypted_content: 'sealed-compaction',
        internal_chat_message_metadata_passthrough: { channel: 'internal' } },
    ] } },
  ], { threadId, generation: 'g-1b' });
  assert.equal(compactionCiphertext.complete, true, JSON.stringify(compactionCiphertext));
  assert.equal(compactionCiphertext.encrypted, false, 'a sealed compaction is tracked, not blanket-refused');
  assert.deepEqual(compactionCiphertext.encryptedCompactions,
    ['7cdceec5b8313b86c690c4f886f695a45899914e5affbb02a167a94f530c1976']);
  assert.equal(compactionCiphertext.handoffCovers, false);
  assert.equal(compactionCiphertext.handoffTextSha256, null);
  assert.equal(compactionCiphertext.droppableReasoningCount, 0);
  assert.ok(compactionCiphertext.historyKinds.includes('text'));
  assert.deepEqual(compactionCiphertext.compactionHashes, ['hash-compaction']);
  assert.equal(JSON.stringify(compactionCiphertext).includes('sealed-compaction'), false,
    'the compaction ciphertext never leaves the scanner');
  const compactionPlain = summarizeCodexHistoryRecords([
    { type: 'compacted', payload: { replacement_history: [{ type: 'compaction', id: 'compaction-2' }] } },
  ], { threadId, generation: 'g-1b-plain' });
  assert.equal(compactionPlain.complete, true, JSON.stringify(compactionPlain));
  assert.equal(compactionPlain.encrypted, false, 'a plaintext compaction item is portable');
  assert.deepEqual(compactionPlain.encryptedCompactions, [], 'an item with no ciphertext seals nothing');

  // Inter_agent_communication_metadata is benign only in its measured shape.
  const interAgentMetadata = summarizeCodexHistoryRecords([
    { timestamp: '2026-10-14T00:00:00Z', ordinal: 8, type: 'inter_agent_communication_metadata', payload: { trigger_turn: true } },
    messageItem,
  ], { threadId, generation: 'g-1c' });
  assert.equal(interAgentMetadata.complete, true, JSON.stringify(interAgentMetadata));
  assert.ok(interAgentMetadata.historyKinds.includes('native-lifecycle'));
  const interAgentExtraKey = summarizeCodexHistoryRecords([
    { type: 'inter_agent_communication_metadata', payload: { trigger_turn: true, extra_key: 'unknown' } },
  ], { threadId, generation: 'g-1c-extra' });
  assert.equal(interAgentExtraKey.complete, false);
  assert.equal(interAgentExtraKey.reason, 'unsupported_native_history_record');
  const interAgentNonBoolean = summarizeCodexHistoryRecords([
    { type: 'inter_agent_communication_metadata', payload: { trigger_turn: 'yes' } },
  ], { threadId, generation: 'g-1c-nonboolean' });
  assert.equal(interAgentNonBoolean.reason, 'unsupported_native_history_record');
  const interAgentNoPayload = summarizeCodexHistoryRecords([
    { type: 'inter_agent_communication_metadata' },
  ], { threadId, generation: 'g-1c-nopayload' });
  assert.equal(interAgentNoPayload.reason, 'unsupported_native_history_record');

  // Response-item agent_message carries readable collaboration prose (shape measured on
  // Qualified Codex rollouts: author/recipient + content parts typed input_text).
  const agentMessage = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'agent_message', id: 'agent-message-1', author: 'lead', recipient: 'peer',
      content: [{ type: 'input_text', text: 'collaboration message' }],
      internal_chat_message_metadata_passthrough: { turn_id: 'turn-agent-message', create_time: 1791936000 } } },
  ], { threadId, generation: 'g-1d' });
  assert.equal(agentMessage.complete, true, JSON.stringify(agentMessage));
  assert.ok(agentMessage.historyKinds.includes('text'));
  assert.equal(agentMessage.estimate, null, 'an agent message is not a context-size estimate');
  const agentMessageEncrypted = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'agent_message', id: 'agent-message-2', author: 'lead', recipient: 'peer',
      content: [{ type: 'input_text', text: 'collaboration message' }, { type: 'encrypted_content', encrypted_content: 'sealed-agent-message' }],
      internal_chat_message_metadata_passthrough: { turn_id: 'turn-agent-message-sealed' } } },
  ], { threadId, generation: 'g-1d-encrypted' });
  assert.equal(agentMessageEncrypted.complete, true, JSON.stringify(agentMessageEncrypted));
  assert.equal(agentMessageEncrypted.encrypted, true, 'agent_message ciphertext stays non-droppable');
  assert.equal(agentMessageEncrypted.droppableReasoningCount, 0);
  assert.equal(JSON.stringify(agentMessageEncrypted).includes('sealed-agent-message'), false, 'ciphertext never leaves the scanner');
  const agentMessageNonText = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'agent_message', id: 'agent-message-3', author: 'lead', recipient: 'peer',
      content: [{ type: 'input_text', text: 'collaboration message' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] } },
  ], { threadId, generation: 'g-1d-nontext' });
  assert.equal(agentMessageNonText.reason, 'unsupported_native_history_item_content');

  // The counter resets with the active window (like `encrypted`) at a compacted record.
  const countAcrossCompaction = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'reasoning', id: 'reasoning-pre', encrypted_content: 'sealed-pre' } },
    { type: 'compacted', payload: { replacement_history: [{ type: 'text', text: 'summary' }] } },
    { type: 'response_item', payload: { type: 'reasoning', id: 'reasoning-post', encrypted_content: 'sealed-post' } },
    messageItem,
  ], { threadId, generation: 'g-1-reset' });
  assert.equal(countAcrossCompaction.complete, true, JSON.stringify(countAcrossCompaction));
  assert.equal(countAcrossCompaction.droppableReasoningCount, 1);
  assert.equal(countAcrossCompaction.encrypted, false);
});
// A validated AdditionalTools record is its OWN kind -- it is no longer the generic `opaque` flag --
// so the planner can gate exactly that kind behind the versioned proxy-filter receipt while every
// other opaque/encrypted/media refusal stays untouched. Values never leave the scanner.
test('Codex additional_tools is a distinct native-tool-declarations kind without exposing tool schemas', () => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const secretSchema = { name: 'PRIVATE_SCHEMA_SENTINEL', parameters: { secret: 'PRIVATE_VALUE_SENTINEL' } };
  for (const [name, id] of [['absent', undefined], ['null', null], ['present', 'item-id']]) {
    const payload = { type: 'additional_tools', role: 'developer', tools: [secretSchema] };
    if (id !== undefined) payload.id = id;
    const summary = summarizeCodexHistoryRecords([{ type: 'response_item', payload }],
      { threadId, generation: `g-additional-tools-${name}` });
    assert.equal(summary.complete, true, `${name}: ${summary.reason}`);
    assert.ok(summary.historyKinds.includes('native-tool-declarations'), name);
    assert.equal(summary.historyKinds.includes('opaque'), false,
      `${name}: a validated declaration is not the generic opaque flag`);
    assert.equal(summary.opaque, false, `${name}: the item never sets the generic flag by itself`);
    assert.equal(summary.estimate, null, `${name}: no context estimate is invented for the item`);
    assert.equal(JSON.stringify(summary).includes('PRIVATE_SCHEMA_SENTINEL'), false);
    assert.equal(JSON.stringify(summary).includes('PRIVATE_VALUE_SENTINEL'), false);
  }

  for (const [name, metadata] of [
    ['metadata-absent', undefined],
    ['metadata-null', null],
    ['client-authored', { client_authored: true }],
    ['mcp-null', { mcp_attribution: null }],
    ['mcp-opaque', { mcp_attribution: { opaque_value: 'PRIVATE_ATTRIBUTION_SENTINEL' } }],
  ]) {
    const record = { type: 'response_item', payload: { type: 'additional_tools', role: 'developer', tools: [secretSchema] } };
    if (metadata !== undefined) record.metadata = metadata;
    const summary = summarizeCodexHistoryRecords([record],
      { threadId, generation: `g-additional-tools-${name}` });
    assert.equal(summary.complete, true, `${name}: ${summary.reason}`);
    assert.ok(summary.historyKinds.includes('native-tool-declarations'), name);
    assert.equal(summary.opaque, false, name);
    assert.equal(JSON.stringify(summary).includes('PRIVATE_SCHEMA_SENTINEL'), false);
    assert.equal(JSON.stringify(summary).includes('PRIVATE_ATTRIBUTION_SENTINEL'), false);
  }

  // Only the measured envelope is portable: a malformed declaration keeps the existing refusal, and
  // a declaration that ALSO carries a different opaque reason still marks the window opaque.
  const nested = summarizeCodexHistoryRecords([
    { type: 'response_item', payload: { type: 'additional_tools', role: 'developer', tools: [secretSchema] } },
    { type: 'response_item', payload: { type: 'message', id: 'sealed', role: 'user',
      content: [{ type: 'input_text', text: 'fixture text' }], opaque: true } },
  ], { threadId, generation: 'g-additional-tools-nested-opaque' });
  assert.equal(nested.complete, true, JSON.stringify(nested));
  assert.ok(nested.historyKinds.includes('native-tool-declarations'));
  assert.equal(nested.opaque, true, 'some other opaque content still marks the window opaque');
  assert.equal(JSON.stringify(nested).includes('PRIVATE_SCHEMA_SENTINEL'), false);

  for (const [name, payload] of [
    ['wrong-role', { type: 'additional_tools', role: 'user', tools: [] }],
    ['tools-not-array', { type: 'additional_tools', role: 'developer', tools: {} }],
    ['extra-key', { type: 'additional_tools', role: 'developer', tools: [], extra: true }],
    ['empty-id', { type: 'additional_tools', role: 'developer', tools: [], id: '' }],
    ['nonstring-id', { type: 'additional_tools', role: 'developer', tools: [], id: 7 }],
  ]) {
    const summary = summarizeCodexHistoryRecords([{ type: 'response_item', payload }],
      { threadId, generation: `g-additional-tools-invalid-${name}` });
    assert.equal(summary.complete, false, name);
    assert.equal(summary.reason, 'unsupported_native_history_item', name);
  }

  for (const [name, metadata, extra] of [
    ['unknown-envelope-key', undefined, { extra: true }],
    ['unknown-metadata-key', { unmeasured: true }, {}],
    ['metadata-array', [], {}],
    ['metadata-string', 'invalid', {}],
    ['client-authored-wrong-type', { client_authored: 'yes' }, {}],
    ['mcp-attribution-nonobject', { mcp_attribution: 'invalid' }, {}],
    ['mcp-attribution-array', { mcp_attribution: [] }, {}],
  ]) {
    const record = { type: 'response_item', payload: { type: 'additional_tools', role: 'developer', tools: [] }, ...extra };
    if (metadata !== undefined) record.metadata = metadata;
    const summary = summarizeCodexHistoryRecords([record],
      { threadId, generation: `g-additional-tools-invalid-${name}` });
    assert.equal(summary.complete, false, name);
    assert.equal(summary.reason, 'unsupported_native_history_item', name);
  }
});
test('Codex 0.164.0 content-item provenance metadata is metadata, never a content modality', () => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const attributed = (provenance) => codex164Sidecar({ content_item_kinds: ['user.text'],
    content_item_metadata: [{ provenance }] });
  const accepted = [
    ['user', attributed({ type: 'user' })],
    ['agents_md', attributed({ type: 'agents_md' })],
    ['skills', attributed({ type: 'skills' })],
    ['harness', attributed({ type: 'harness' })],
    ['harness-hook', attributed({ type: 'harness', hook: true })],
    ['harness-hook-false', attributed({ type: 'harness', hook: false })],
    ['unknown', attributed({ type: 'unknown' })],
    ['developer_instructions', attributed({ type: 'developer_instructions', from_additional_requirements: true })],
    ['tool-namespace', attributed({ type: 'tool', namespace: 'functions' })],
    ['tool-null-namespace', attributed({ type: 'tool', namespace: null })],
    ['tool-unlisted-namespace', attributed({ type: 'tool' })],
    ['sidecar-without-positional-arrays', codex164Sidecar()],
  ];
  for (const [name, sidecar] of accepted) {
    const summary = summarizeCodexHistoryRecords([codex164Message({ id: `msg-${name}`, sidecar })],
      { threadId, generation: `g-164-${name}` });
    assert.equal(summary.complete, true, `${name} refused: ${summary.reason}`);
    assert.ok(summary.historyKinds.includes('text'), `${name} did not record a text kind`);
  }
});
test('the message metadata boundary is fail-closed on every text-bearing path', () => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const twoParts = [{ type: 'input_text', text: 'fixture text' }, { type: 'input_text', text: 'fixture text' }];

  // Missing positional metadata and sidecar arrays shorter than the content are Unknown positions
  // (the provider's own comment), so an absent or empty sidecar is never a refusal.
  for (const [name, sidecar] of [
    ['absent-sidecar', undefined],
    ['empty-sidecar', {}],
    ['turn-id-only', { turn_id: 'turn-metadata' }],
    ['empty-positional-arrays', codex164Sidecar({ content_item_kinds: [], content_item_metadata: [] })],
    ['legacy-harness-injected', codex164Sidecar({ content_item_metadata: [{ harness_injected: true }] })],
    ['legacy-source-tool-namespace', codex164Sidecar({ content_item_metadata: [{ source_tool_namespace: 'functions' }] })],
    ['legacy-harness-injected-false', codex164Sidecar({ content_item_metadata: [{ harness_injected: false }] })],
    ['legacy-absent-provenance', codex164Sidecar({ content_item_metadata: [{}] })],
  ]) {
    const summary = summarizeCodexHistoryRecords([codex164Message({ id: `ok-${name}`, sidecar, content: twoParts })],
      { threadId, generation: `g-164-ok-${name}` });
    assert.equal(summary.complete, true, `${name} refused: ${summary.reason}`);
  }

  const hostile = [
    ['unknown-provenance-variant', { content_item_kinds: ['user.text'], content_item_metadata: [{ provenance: { type: 'root' } }] }],
    ['provenance-not-an-object', { content_item_metadata: ['user'] }],
    ['provenance-type-not-a-string', { content_item_metadata: [{ provenance: { type: 7 } }] }],
    ['nested-media-in-metadata', { content_item_metadata: [{ provenance: { type: 'user' }, data: 'AAAA' }] }],
    ['unrecognized-nested-key', { content_item_metadata: [{ provenance: { type: 'user', level: 'high' } }] }],
    ['unrecognized-sidecar-key', { content_item_kinds: ['user.text'], channel: 'internal' }],
    ['excess-kinds-length', codex164Sidecar({ content_item_kinds: ['user.text', 'user.text'] })],
    ['excess-metadata-length', codex164Sidecar({ content_item_metadata: [{ provenance: { type: 'user' } },
      { provenance: { type: 'user' } }] })],
    ['kinds-entry-not-a-string', { content_item_kinds: [7] }],
    ['missing-required-attribution', { content_item_metadata: [{ provenance: { type: 'developer_instructions' } }] }],
    ['harness-hook-not-a-boolean', { content_item_metadata: [{ provenance: { type: 'harness', hook: 'yes' } }] }],
    // `Harness { #[serde(default)] hook: bool }`: `#[serde(default)]` fills an ABSENT field only, so
    // an explicit null is not a boolean and refuses (unlike the `Option<_>` fields, which accept it).
    ['harness-hook-null', { content_item_metadata: [{ provenance: { type: 'harness', hook: null } }] }],
    ['tool-namespace-not-a-string', { content_item_metadata: [{ provenance: { type: 'tool', namespace: 5 } }] }],
    ['legacy-harness-injected-not-a-boolean', { content_item_metadata: [{ harness_injected: 'true' }] }],
    ['legacy-entry-extra-key', { content_item_metadata: [{ harness_injected: true, extra: 1 }] }],
    ['unmeasured-cell-id', codex164Sidecar({ cell_id: 'cell-1' })],
    ['unmeasured-executed-tool-calls', codex164Sidecar({ executed_tool_calls: [] })],
    ['unmeasured-tool-calls-complete', codex164Sidecar({ tool_calls_complete: true })],
  ];
  for (const [name, sidecar] of hostile) {
    const summary = summarizeCodexHistoryRecords([codex164Message({ id: `bad-${name}`, sidecar })],
      { threadId, generation: `g-164-bad-${name}` });
    assert.equal(summary.reason, 'unsupported_native_history_item_content', name);
  }

  // A hostile sidecar can never ride in behind the native-media exception, and a valid sidecar
  // still records native media.
  const imageOnly = [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }];
  const mediaHostile = summarizeCodexHistoryRecords([
    codex164Message({ id: 'media-hostile', sidecar: codex164Sidecar({ tool_calls_complete: true }), content: imageOnly })],
    { threadId, generation: 'g-164-media-hostile' });
  assert.equal(mediaHostile.reason, 'unsupported_native_history_item_content');
  const mediaValid = summarizeCodexHistoryRecords([
    codex164Message({ id: 'media-valid', content: imageOnly,
      sidecar: codex164Sidecar({ content_item_kinds: ['user.image'],
        content_item_metadata: [{ provenance: { type: 'user' } }] }) })],
    { threadId, generation: 'g-164-media-valid' });
  assert.equal(mediaValid.complete, true, JSON.stringify(mediaValid));
  assert.ok(mediaValid.historyKinds.includes('native-media'), JSON.stringify(mediaValid.historyKinds));

  // The valid sidecar does not disturb the existing non-reasoning ciphertext accounting.
  const ciphertext = summarizeCodexHistoryRecords([
    codex164Message({ id: 'ciphertext', sidecar: codex164Sidecar({ content_item_kinds: ['user.text'] }),
      content: [{ type: 'input_text', text: 'fixture text' },
        { type: 'encrypted_content', encrypted_content: 'sealed-message-ciphertext' }] })],
    { threadId, generation: 'g-164-ciphertext' });
  assert.equal(ciphertext.complete, true, JSON.stringify(ciphertext));
  assert.equal(ciphertext.encrypted, true, 'non-reasoning ciphertext stays non-droppable');
  assert.equal(JSON.stringify(ciphertext).includes('sealed-message-ciphertext'), false, 'ciphertext never leaves the scanner');

  // The event-message text path takes the same boundary.
  const eventAccepted = summarizeCodexHistoryRecords([
    { type: 'event_msg', payload: { type: 'user_message', message: 'fixture text',
      internal_chat_message_metadata_passthrough: codex164Sidecar({ content_item_kinds: [], content_item_metadata: [] }) } },
  ], { threadId, generation: 'g-164-event-ok' });
  assert.equal(eventAccepted.complete, true, JSON.stringify(eventAccepted));
  // The sidecar's positional arrays are bounded by the item's `content` entries, and a
  // `user_message` event has no `content` array (the tagged `UserMessageEvent` carries `message`
  // plus image/audio fields and no sidecar at all). `contentCount` is therefore 0, so a NONEMPTY
  // `content_item_kinds` or `content_item_metadata` is an unmeasured positional claim and refuses.
  // That bound is deliberately fail-closed rather than permissive; no such record is measured.
  for (const [name, sidecar] of [['unknown-key', { channel: 'internal' }],
    ['unmeasured-field', codex164Sidecar({ cell_id: 'cell-1' })],
    ['nonempty-kinds-beside-no-content', codex164Sidecar({ content_item_kinds: ['user.text'] })],
    ['nonempty-metadata-beside-no-content', codex164Sidecar({ content_item_metadata: [{ provenance: { type: 'user' } }] })],
    ['nested-media', { content_item_metadata: [{ provenance: { type: 'user' }, data: 'AAAA' }] }]]) {
    const summary = summarizeCodexHistoryRecords([
      { type: 'event_msg', payload: { type: 'user_message', message: 'fixture text',
        internal_chat_message_metadata_passthrough: sidecar } },
    ], { threadId, generation: `g-164-event-${name}` });
    assert.equal(summary.reason, 'unsupported_native_history_event_content', name);
  }

  // The compaction-replacement message path takes the same boundary.
  const replacementMessage = (sidecar) => ({ type: 'compacted', payload: { replacement_history: [
    { type: 'text', text: 'summary' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture text' }],
      internal_chat_message_metadata_passthrough: sidecar }] } });
  const replacementAccepted = summarizeCodexHistoryRecords([
    replacementMessage(codex164Sidecar({ content_item_kinds: ['user.text'],
      content_item_metadata: [{ provenance: { type: 'user' } }] }))],
  { threadId, generation: 'g-164-replacement-ok' });
  assert.equal(replacementAccepted.complete, true, JSON.stringify(replacementAccepted));
  for (const [name, sidecar] of [['unmeasured-field', codex164Sidecar({ executed_tool_calls: [] })],
    ['unknown-provenance-variant', { content_item_metadata: [{ provenance: { type: 'root' } }] }]]) {
    const summary = summarizeCodexHistoryRecords([replacementMessage(sidecar)],
      { threadId, generation: `g-164-replacement-${name}` });
    assert.equal(summary.reason, 'compaction_replacement_unknown', name);
  }
});
