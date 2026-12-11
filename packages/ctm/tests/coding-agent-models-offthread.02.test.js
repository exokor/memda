'use strict';
// Phase 1b: syncCodingSessionModelsOffThread moves the fs/DB-heavy model/title resolution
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
const Database = require('better-sqlite3');
const { inspectTransition, computeTargetBudget } = require('../lib/harness-history-transition');
const { readCodexHistoryTransitionSnapshot, summarizeCodexHistoryRecords } = require('../lib/history-transition-read-op');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
const { buildAppServerArgs, createCodexNativeHistoryControl, QUALIFIED_ADAPTER } = require('../lib/native-history-control');
const codexPaths = require('../lib/codex-paths');
const { validateRecipe } = require('../lib/lead-model-transition-store');
// Every fixture version and adapter id comes from the qualified table.
const { LATEST_QUALIFIED_CODEX_VERSION, CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT,
  CODEX_PRE_TURN_COMPACTION_SCHEMA } = require('../lib/codex-harness-qualification');
// A recipe's Codex version string is recorded provenance, never admission to a table.
// The release installed on this host (0.165.0) and a synthetic version beyond any table row must
// reach the same successful planner/store/native-control paths; only a missing/blank version string
// is refused. Neither constant is a table row.
const INSTALLED_UNMEASURED_CODEX_VERSION = '0.165.0';
const FUTURE_UNMEASURED_CODEX_VERSION = '0.999.0';
const UNMEASURED_CODEX_VERSIONS = Object.freeze([INSTALLED_UNMEASURED_CODEX_VERSION, FUTURE_UNMEASURED_CODEX_VERSION]);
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
const TEST_NATIVE_POLICY_CONTROL = Object.freeze({ type: 'workspace-write', networkAccess: false,
  writableRoots: TEST_NATIVE_ROOTS, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  allowedDomains: TEST_NATIVE_DOMAINS });
test('history target budget combines usable context, native threshold, total less planned output, and input cap', () => {
  assert.equal(computeTargetBudget({ usableContextTokens: 900_000, contextTokens: 1_000_000,
    nativeCompactThresholdTokens: 800_000, plannedRequestOutputTokens: 40_000, inputTokens: 750_000,
    maxOutputTokens: 300_000 }), 750_000, 'only the explicit planned output reservation affects total context');
  assert.equal(computeTargetBudget({ usableContextTokens: 600_000, plannedRequestOutputTokens: 20_000 }), 600_000,
    'usable context remains usable when total context is unavailable');
  assert.equal(computeTargetBudget({ contextTokens: 1_000_000 }), null,
    'total context without a planned output reservation is not treated as fully available input');
});
test('Codex cross-provider planning refuses a missing native access receipt and mismatched compaction hashes', () => {
  const input = {
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: 'unknown-program' },
    targetRecipe: { providerId: 'route', harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, contextTokens: 1_000_000,
      approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy },
    snapshot: { complete: true, generation: 'g4', sourceThreadId: 'thread-11',
      checkpoint: { kind: 'codex-last-turn', id: 'turn-11' }, estimate: { inputTokens: 100, evidenceKind: 'native' },
      historyKinds: ['text'], toolPairsValid: true,
      previousSettings: { cyberAccessProgram: 'unknown-program', programVersion: LATEST_QUALIFIED_CODEX_VERSION, ...TEST_NATIVE_SETTINGS,
        compactionHash: 'source-hash' }, compactionHashes: [] },
  };
  assert.equal(inspectTransition(input).reason, 'native_fork_adapter_unqualified');
  assert.equal(inspectTransition({ ...input,
    sourceRecipe: { ...input.sourceRecipe, cyberAccessProgram: null },
    targetRecipe: { ...input.targetRecipe, compactHash: 'target-hash',
      compactHashStatus: 'known-present-with-native-schema-receipt',
      compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64) },
    snapshot: { ...input.snapshot,
      previousSettings: { ...TEST_NATIVE_SETTINGS, cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, compactionHash: 'source-hash' } },
  }).reason, 'compaction_hash_mismatch');
  assert.equal(inspectTransition({ ...input, sourceRecipe: { ...input.sourceRecipe, origin: 'codex' } }).reason,
    'source_origin_unsupported');
  const qualified = { ...input,
    sourceRecipe: { ...input.sourceRecipe, wireModelId: 'gpt-source', cyberAccessProgram: null },
    targetRecipe: { ...input.targetRecipe, compactHash: null, plannedRequestOutputTokens: 10000 },
    snapshot: { ...input.snapshot, previousSettings: { ...TEST_NATIVE_SETTINGS, model: 'gpt-source',
      cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, compactionHash: 'source-hash' } } };
  assert.equal(inspectTransition(qualified).reason, 'target_compaction_hash_unknown');
  const sourceHashToKnownAbsentTarget = inspectTransition({ ...qualified,
    targetRecipe: { ...qualified.targetRecipe, compactHash: null,
      compactHashStatus: 'known-absent-with-native-schema-receipt',
      compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64) },
  });
  assert.equal(sourceHashToKnownAbsentTarget.action, 'reuse', 'source Some to profile-qualified target None does not trigger hash-change compaction');
  assert.deepEqual(sourceHashToKnownAbsentTarget.preTurnCompaction, {
    schema: CODEX_PRE_TURN_COMPACTION_SCHEMA, outcome: 'not-triggered-by-qualified-limits',
    activeContextTokens: 100, targetAutoCompactLimitTokens: null, targetUsableContextTokens: null,
    targetContextWindowTokens: 1000000, targetCompactHashStatus: 'known-absent-with-native-schema-receipt',
    decisionDependsOnPreviousModelWindow: false,
  });
  assert.equal(inspectTransition({ ...qualified,
    targetRecipe: { ...qualified.targetRecipe, compactHash: null,
      compactHashStatus: 'known-absent-with-native-schema-receipt',
      compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64) },
    snapshot: { ...qualified.snapshot, previousSettings: { ...TEST_NATIVE_SETTINGS, model: 'gpt-source',
      cyberAccessProgram: null, programVersion: LATEST_QUALIFIED_CODEX_VERSION, compactionHash: null }, compactionHashes: [] },
  }).action, 'reuse', 'measured absent/null hashes remain eligible when source settings agree');
  assert.equal(inspectTransition({ ...qualified,
    targetRecipe: { ...qualified.targetRecipe, compactHash: 'different-hash',
      compactHashStatus: 'known-present-with-native-schema-receipt',
      compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'b'.repeat(64) },
  }).reason, 'compaction_hash_mismatch', 'qualified Some hashes still refuse when their values differ');
});
// The native-fork gate is adapter identity plus recorded version
// provenance, NEVER membership in a qualified-version table. A recipe carrying the version-free -q1
// adapter id reaches the policy checks on the installed release and on a synthetic future version
// absent from every table; a MISSING or BLANK version string is still refused. This is what removes
// the outage class (a new release refused for not being in a stale list).
test('native fork reaches its policy checks for the installed and any future Codex version and refuses a missing/blank one', () => {
  const sourceRecipe = (programVersion = INSTALLED_UNMEASURED_CODEX_VERSION) => ({ origin: 'native-codex', providerId: 'openai', wireModelId: 'gpt-source',
    controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion, cyberAccessProgram: null });
  const targetRecipe = (harnessVersion = INSTALLED_UNMEASURED_CODEX_VERSION) => ({ providerId: 'route', harness: 'codex-cli', harnessVersion,
    contextTokens: 1_000_000, plannedRequestOutputTokens: 10_000, compactHash: null,
    compactHashStatus: 'known-absent-with-native-schema-receipt',
    compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64),
    approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy, sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy });
  const snapshot = (programVersion = INSTALLED_UNMEASURED_CODEX_VERSION) => ({ complete: true, generation: 'g-t6', sourceThreadId: 'thread-t6',
    checkpoint: { kind: 'codex-last-turn', id: 'turn-t6' }, estimate: { inputTokens: 100, evidenceKind: 'codex-native-context-token-usage' },
    historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: false, compactionHashes: [],
    previousSettings: { model: 'gpt-source', modelProvider: 'openai', cyberAccessProgram: null,
      programVersion, ...TEST_NATIVE_SETTINGS, compactionHash: null } });

  // Both versions traverse the SAME otherwise-identical recipe to the real operation.
  for (const version of UNMEASURED_CODEX_VERSIONS) {
    const qualified = inspectTransition({ sourceRecipe: sourceRecipe(version), targetRecipe: targetRecipe(version),
      snapshot: snapshot(version), signal: new AbortController().signal });
    assert.equal(qualified.action, 'reuse', `${version}: ${JSON.stringify(qualified)}`);
    assert.equal(qualified.reason, 'history_fits_target', version);
    assert.equal(qualified.preTurnCompaction.schema, CODEX_PRE_TURN_COMPACTION_SCHEMA, version);
  }

  const baseSource = sourceRecipe(), baseTarget = targetRecipe(), baseSnapshot = snapshot();
  assert.equal(inspectTransition({ sourceRecipe: baseSource, targetRecipe: baseTarget,
    snapshot: { ...baseSnapshot, nativeCurrentPolicyStatus: 'mismatch' } }).reason, 'native_current_policy_mismatch',
  'the policy fence runs on a future unmeasured version');
  assert.equal(inspectTransition({ sourceRecipe: baseSource, targetRecipe: { ...baseTarget, approvalPolicy: 'never' }, snapshot: baseSnapshot }).reason,
    'native_transition_policy_mismatch');

  // The rollout's CREATOR version (session_meta.cli_version, surfaced as
  // sourceRecipe.programVersion / snapshot.previousSettings.programVersion) is not a gate. It records
  // where the thread was created, not which binary wrote the records being moved.
  assert.equal(inspectTransition({ sourceRecipe: { ...baseSource, programVersion: '0.147.0' }, targetRecipe: baseTarget, snapshot: baseSnapshot }).reason,
    'history_fits_target', 'a thread created by an older Codex still moves when its records are qualified');
  assert.equal(inspectTransition({ sourceRecipe: baseSource,
    snapshot: { ...baseSnapshot, previousSettings: { ...baseSnapshot.previousSettings, programVersion: '0.147.0' } },
    targetRecipe: baseTarget }).reason, 'history_fits_target');

  // A missing or blank target harness version is refused -- provenance, not admission.
  for (const blank of ['', '   ', null, undefined]) {
    assert.equal(inspectTransition({ sourceRecipe: baseSource, targetRecipe: { ...baseTarget, harnessVersion: blank }, snapshot: baseSnapshot }).reason,
      'native_fork_adapter_unqualified', `target harnessVersion ${JSON.stringify(blank)} is refused`);
  }
  // The adapter identity is still a gate: a stale generation is not an adapter id.
  assert.equal(inspectTransition({ sourceRecipe: { ...baseSource, controlAdapterVersion: 'codex-app-server-q0' },
    targetRecipe: baseTarget, snapshot: baseSnapshot }).reason, 'native_fork_adapter_unqualified');
});
test('qualified routed Codex history enforces current-policy drift when changing models on the same provider', () => {
  const sourceRecipe = { origin: 'routed-proxy', harness: 'codex-cli', providerId: 'route-a', routeId: 'route-a',
    wireModelId: 'model-a', processGeneration: 4, providerThreadId: 'thread-a',
    controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null };
  const targetRecipe = { harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, providerId: 'route-a', routeId: 'route-a',
    wireModelId: 'model-b', contextTokens: 1_000_000, usableContextTokens: 900_000,
    plannedRequestOutputTokens: 10_000, inputTokens: 800_000,
    compactHash: null, compactHashStatus: 'known-absent-with-native-schema-receipt',
    compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64),
    approvalPolicy: 'on-request', sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy };
  const snapshot = { complete: true, generation: 'same-provider-policy-drift', sourceThreadId: 'thread-a',
    checkpoint: { kind: 'codex-last-turn', id: 'turn-a' }, estimate: { inputTokens: 100, evidenceKind: 'codex-native-context-token-usage' },
    historyKinds: ['text'], toolPairsValid: true, compacted: false, opaque: false, encrypted: false,
    compactionHashes: [], nativeCurrentPolicyStatus: 'mismatch', currentThreadSettingsModel: 'model-a',
    previousSettings: { model: 'model-a', modelProvider: 'ctm-worker', programVersion: LATEST_QUALIFIED_CODEX_VERSION,
      cyberAccessProgram: null, approvalPolicy: 'on-request', sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy,
      compactionHash: null } };
  assert.equal(inspectTransition({ sourceRecipe, targetRecipe, snapshot }).reason, 'native_current_policy_mismatch',
    'a qualified routed Codex source receives the policy fence even when the provider id is unchanged');
});
test('Codex native control carries qualified source sandbox overrides into both app-server lifetimes', () => {
  const policy = { type: 'workspace-write', networkAccess: false,
    writableRootsRevision: 'a'.repeat(64), allowedDomainsRevision: 'b'.repeat(64) };
  const target = { harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, providerId: 'ctm-worker',
    providerName: 'CTM Worker', proxyPort: 3459, alias: 'route', authEnvKey: 'CTM_LEAD_TOKEN',
    modelId: 'routed-model', cyberAccessProgram: null, approvalPolicy: 'on-request', sandboxMode: 'workspace-write',
    sandboxPolicy: policy, policyOverrides: {
      'sandbox_workspace_write.network_access': false,
      'sandbox_workspace_write.writable_roots': ['/private/source'],
      'sandbox_workspace_write.allowed_domains': ['example.test'],
      'sandbox_workspace_write.exclude_tmpdir_env_var': false,
      'sandbox_workspace_write.exclude_slash_tmp': false,
    } };
  createCodexNativeHistoryControl({ sourceRecipe: { controlAdapterVersion: QUALIFIED_ADAPTER,
    programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null, approvalPolicy: 'on-request', sandboxPolicy: policy,
    executablePath: '/opt/codex', codexHome: '/tmp/codex-home', homeDir: '/tmp', workingDirectory: '/tmp' },
  targetRecipe: target });
  const args = buildAppServerArgs(target);
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(args.includes('sandbox_workspace_write.writable_roots=["/private/source"]'));
  assert.ok(args.includes('sandbox_workspace_write.allowed_domains=["example.test"]'));
  assert.ok(args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=false'));
  assert.ok(args.includes('sandbox_workspace_write.exclude_slash_tmp=false'));
  assert.throws(() => createCodexNativeHistoryControl({ sourceRecipe: { controlAdapterVersion: QUALIFIED_ADAPTER,
    programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null, approvalPolicy: 'on-request', sandboxPolicy: policy,
    executablePath: '/opt/codex', codexHome: '/tmp/codex-home', homeDir: '/tmp', workingDirectory: '/tmp' },
  targetRecipe: { ...target, policyOverrides: { 'sandbox_workspace_write.unknown': true } } }),
    { code: 'native_policy_override_unqualified' });
});
test('history snapshot read-pool operation is a bounded service read', () => {
  assert.deepEqual({
    class: READ_POOL_OPS.readHistoryTransitionSnapshot.class,
    maxRows: READ_POOL_OPS.readHistoryTransitionSnapshot.maxRows,
    maxInputBytes: READ_POOL_OPS.readHistoryTransitionSnapshot.maxInputBytes,
    maxOutputBytes: READ_POOL_OPS.readHistoryTransitionSnapshot.maxOutputBytes,
  }, { class: 'service', maxRows: 1, maxInputBytes: 16 * 1024, maxOutputBytes: 1024 * 1024 });
});
test('Codex history storage receipts bind reads to a canonical host-captured sessions root', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-storage-root-receipt-'));
  const codexHome = path.join(root, 'codex-home');
  const sessionsA = path.join(root, 'sessions-a');
  const sessionsB = path.join(root, 'sessions-b');
  const configuredSessions = path.join(root, 'configured-sessions');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(sessionsA, { recursive: true });
  fs.mkdirSync(sessionsB, { recursive: true });
  fs.symlinkSync(sessionsA, path.join(codexHome, 'sessions'), 'dir');
  fs.symlinkSync(sessionsA, configuredSessions, 'dir');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipt = codexPaths.codexSessionsRootReceipt({ codexHomePath: codexHome, sessionsDir: configuredSessions });
  assert.ok(receipt?.canonicalPath);
  assert.equal(receipt.configuredPath, path.resolve(configuredSessions));
  assert.equal(receipt.writerPath, path.join(codexHome, 'sessions'));
  assert.equal(receipt.canonicalPath, fs.realpathSync(configuredSessions));
  assert.deepEqual(codexPaths.validateCodexSessionsRootReceipt(receipt), receipt);
  assert.equal(codexPaths.validateCodexSessionsRootReceipt({ ...receipt, ino: receipt.ino + 1 }), null,
    'a stale storage-root identity cannot widen worker reads');
  assert.equal(codexPaths.validateCodexSessionsRootReceipt({ ...receipt, clientPath: root }), null,
    'the worker receipt rejects unapproved client-path fields');
  fs.unlinkSync(path.join(codexHome, 'sessions'));
  fs.symlinkSync(sessionsB, path.join(codexHome, 'sessions'), 'dir');
  assert.ok(fs.existsSync(receipt.canonicalPath), 'the old read-root tree remains present after native writer retargeting');
  assert.equal(codexPaths.validateCodexSessionsRootReceipt(receipt), null,
    'retargeting the native writer symlink is rejected even when the read override and captured tree remain unchanged');
  fs.unlinkSync(path.join(codexHome, 'sessions'));
  fs.symlinkSync(sessionsA, path.join(codexHome, 'sessions'), 'dir');
  fs.unlinkSync(configuredSessions);
  fs.symlinkSync(sessionsB, configuredSessions, 'dir');
  assert.equal(codexPaths.validateCodexSessionsRootReceipt(receipt), null,
    'retargeting the read override is also rejected while the native writer root remains unchanged');
});
test('history fences: every awaited pre-park and parked boundary rechecks the SAME source identity', async (t) => {
  const { createLeadModelTransitionRuntime } = require('../lib/lead-model-transition-runtime');
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const sourceThreadId = '41234567-89ab-cdef-0123-456789abcdef';
  const targetThreadId = '51234567-89ab-cdef-0123-456789abcdef';
  const fingerprint = 'a'.repeat(64);
  const snapshot = { sourceThreadId, generation: 'g', contentDigest: 'a'.repeat(64), checkpoint: { id: 'turn-1' } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-fence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const storageRootReceipt = codexPaths.codexSessionsRootReceipt({ codexHomePath: codexHome });
  const recipe = { version: 1, ctmSessionId: 'ctm-fence', processGeneration: 0, harness: 'codex-cli',
    providerThreadId: sourceThreadId, routeId: null, wireModelId: null, profileFingerprint: null,
    factsRevision: null, transitionId: null };
  const source = { agent: 'codex', modelId: 'm', routeId: null, processGeneration: 0, providerThreadId: sourceThreadId };

  const build = ({ parked = false, onReadback = null, onJournal = null } = {}) => {
    const session = { id: 'ctm-fence', cmd: 'codex', cwd: '/tmp', model_id: 'm',
      _modelProcessGeneration: 0, _launchPlanGeneration: 12, _claudeSessionId: sourceThreadId,
      _modelExecutionRecipe: recipe,
      ...(parked ? { _restoreDeferred: true, ptyProcess: null } : { ptyProcess: { pid: 7 } }) };
    const counters = { reads: 0, forks: 0, journals: 0 };
    const runtime = createLeadModelTransitionRuntime({
      getSession: () => session,
      dbModule: { getDbPath: () => path.join(root, 'core.sqlite'),
        recordCodingModelTransitionFork: async () => { counters.journals += 1;
          if (onJournal) await onJournal(); return { changed: true, revision: 4 }; } },
      modelStateRuntime: createCodingSessionModelRuntime({ getSession: () => session,
        requestOwner: async () => ({ revision: 0, intent: null }) }),
      codexHome, homeDir: '/tmp', proxyPort: 3459,
      runReadPoolOp: async (op) => {
        if (op === 'readHistoryTransitionSnapshot') { counters.reads += 1; return { complete: true, ...snapshot }; }
        counters.forks += 1;
        if (onReadback) await onReadback();
        return { ok: true, receiptDigest: 'b'.repeat(64),
          targetSnapshot: { complete: true, sourceThreadId: targetThreadId, checkpoint: { id: 'turn-1' } } };
      },
    });
    return { runtime, session, counters };
  };
  const preparation = ({ gate = null, release = null, hook = null, after = null } = {}) => ({
    snapshot, storageRootReceipt, ok: true, action: 'fork',
    revalidateSourceConfig: async () => { if (hook === 'config') { gate.resolve(); await release.promise; } return { ok: true }; },
    revalidateTargetProfile: async () => { if (hook === 'profile') { gate.resolve(); await release.promise; } return { ok: true }; },
    nativeControl: { forkCheckpoint: async () => { if (hook === 'fork') { gate.resolve(); await release.promise; }
      return { targetThreadId }; } },
    ...(after || {}),
  });
  const heldGate = async (gate, pending, label) => {
    const raced = await Promise.race([pending.then((v) => ({ settled: v }), (e) => ({ rejected: e })),
      gate.then(() => ({ entered: true }))]);
    assert.equal(raced.entered, true, `${label}: the held boundary must be reached: ${JSON.stringify(raced)}`);
  };

  // (A) PRE-PARK: the target-profile and source-config awaits are fenced before the read.
  for (const hook of ['profile', 'config']) {
    const { runtime, session, counters } = build();
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pending = runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-fence', source,
      historyPreparation: preparation({ gate, release, hook }) });
    pending.catch(() => {});
    let result;
    try {
      await heldGate(gate.promise, pending, `pre-park ${hook}`);
      session._modelProcessGeneration = 1;
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, `pre-park ${hook}`);
    assert.equal(result.reason, 'lead_source_changed', `pre-park ${hook}`);
    assert.equal(counters.reads, 0, `pre-park ${hook}: nothing is read under a superseded source`);
  }
  {
    const { runtime, counters } = build();
    const ok = await runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-fence', source,
      historyPreparation: preparation() });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(counters.reads, 1, 'valid control reads exactly once');
  }
  // A same-tuple RAW launch-context REPLACEMENT across the held profile await is refused: a new
  // executable/home/args object must not be substituted under an unchanged canonical owner.
  {
    const { runtime, session, counters } = build();
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    session._modelTransitionLaunchContext = { executablePath: '/opt/codex',
      args: ['resume', sourceThreadId], workingDirectory: '/work', homeDir: '/tmp/src',
      codexHome: '/tmp/src/.codex', processGeneration: 0, providerThreadId: sourceThreadId };
    const pending = runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-fence', source,
      historyPreparation: preparation({ gate, release, hook: 'profile' }) });
    pending.catch(() => {});
    let result;
    try {
      await heldGate(gate.promise, pending, 'held context replacement');
      session._modelTransitionLaunchContext = { ...session._modelTransitionLaunchContext };
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'lead_source_changed');
    assert.equal(counters.reads, 0, 'a replaced launch-context reference reads nothing');
  }
  // A HEALTH-ONLY change on the same object/context remains valid.
  {
    const { runtime, session, counters } = build();
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pending = runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-fence', source,
      historyPreparation: preparation({ gate, release, hook: 'profile' }) });
    pending.catch(() => {});
    let result;
    try {
      await heldGate(gate.promise, pending, 'held health-only change');
      session.status = 'running';
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(counters.reads, 1, 'a health-only change on the same object still reads once');
  }

  // (B) PARKED finalization: config / target-profile / forkCheckpoint / readback / journal.
  const transition = { transitionId: '6a1f0c8a-0000-4000-8000-000000000001', revision: 3,
    sourceGeneration: 0, targetGeneration: 1, profileFingerprint: fingerprint, targetRecipe: {} };
  const targetPlan = { launchPlan: { agentType: 'codex', args: ['resume', sourceThreadId],
    generation: 1, resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId } } };
  const stagedTarget = { preparedLeadRoute: { env: { CTM_LEAD_TOKEN: 'ctm_token' },
    profile: { fingerprint, factsRevision: null },
    ownership: { token: 'ctm_token', processGeneration: 1, transitionId: transition.transitionId, staged: true } } };
  for (const hook of ['config', 'profile', 'fork', 'readback', 'journal']) {
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { runtime, session, counters } = build({ parked: true,
      onReadback: hook === 'readback' ? async () => { gate.resolve(); await release.promise; } : null,
      onJournal: hook === 'journal' ? async () => { gate.resolve(); await release.promise; } : null });
    const pending = runtime.finalizeHistoryHandoff({ sessionId: 'ctm-fence', transition,
      historyPreparation: preparation({ gate, release, hook }), targetPlan, stagedTarget, source });
    pending.catch(() => {});
    let result;
    try {
      await heldGate(gate.promise, pending, `parked ${hook}`);
      session._modelProcessGeneration = 1;
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, `parked ${hook}`);
    assert.equal(result.reason, 'source_owner_changed_after_read', `parked ${hook}`);
    // The journal-held dimension ALREADY dispatched its write before the drift was observed: exactly
    // ONE invocation is the honest expectation, and the refusal must publish nothing.
    assert.equal(counters.journals, hook === 'journal' ? 1 : 0,
      `parked ${hook}: ${hook === 'journal' ? 'one dispatched journal write' : 'no journal write'}`);
    if (hook === 'journal') {
      assert.equal(result.targetPlan, undefined, 'a late drift publishes no target plan');
      assert.equal(result.preparedLeadRoute, undefined, 'a late drift publishes no prepared route');
      assert.equal(result.nativeReceipt, undefined, 'a late drift publishes no native receipt');
      assert.equal(result.transition, undefined, 'a late drift publishes no transition');
      assert.equal(counters.journals, 1, 'no additional journal mutation runs on the replacement');
    }
  }
  {
    const { runtime, counters } = build({ parked: true });
    const ok = await runtime.finalizeHistoryHandoff({ sessionId: 'ctm-fence', transition,
      historyPreparation: preparation(), targetPlan, stagedTarget, source });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(counters.journals, 1, 'valid control publishes the fork journal exactly once');
  }
  // (C) malformed raw source / foreign parked tuple: ZERO read/profile/fork.
  for (const [label, over] of [['null raw source', { processGeneration: null }],
    ['string raw source', { processGeneration: '0' }],
    ['foreign thread', { providerThreadId: targetThreadId }]]) {
    const { runtime, counters } = build({ parked: true });
    const result = await runtime.finalizeHistoryHandoff({ sessionId: 'ctm-fence', transition,
      historyPreparation: preparation(), targetPlan, stagedTarget, source: { ...source, ...over } });
    assert.equal(result.ok, false, label);
    assert.equal(counters.reads, 0, `${label}: no read`);
    assert.equal(counters.forks, 0, `${label}: no readback/fork`);
    assert.equal(counters.journals, 0, `${label}: no journal publication`);
  }
});
test('generation zero source: the history runtime proves the canonical owner through the SAME runtime', async (t) => {
  const { createLeadModelTransitionRuntime } = require('../lib/lead-model-transition-runtime');
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-zero-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const storageRootReceipt = codexPaths.codexSessionsRootReceipt({ codexHomePath: codexHome });
  const session = { id: 'ctm-zero', cmd: 'codex', cwd: '/tmp', model_id: 'm', _modelProcessGeneration: 0,
    _launchPlanGeneration: 12, _claudeSessionId: threadId, ptyProcess: { pid: 7 },
    _modelExecutionRecipe: { version: 1, ctmSessionId: 'ctm-zero', processGeneration: 0, harness: 'codex-cli',
      providerThreadId: threadId, routeId: null, wireModelId: null, profileFingerprint: null,
      factsRevision: null, transitionId: null } };
  const modelStateRuntime = createCodingSessionModelRuntime({ getSession: () => session,
    requestOwner: async () => ({ revision: 0, intent: null }) });
  let reads = 0;
  const runtime = createLeadModelTransitionRuntime({
    getSession: () => session, dbModule: { getDbPath: () => path.join(root, 'core.sqlite') },
    modelStateRuntime, codexHome, homeDir: '/tmp', proxyPort: 3459,
    runReadPoolOp: async () => { reads += 1; return { complete: true, sourceThreadId: threadId, generation: 'g',
      contentDigest: 'a'.repeat(64), checkpoint: { id: 'turn-1' } }; },
  });
  const source = { agent: 'codex', modelId: 'm', routeId: null, processGeneration: 0, providerThreadId: threadId };
  const historyPreparation = { snapshot: { sourceThreadId: threadId, generation: 'g',
      contentDigest: 'a'.repeat(64), checkpoint: { id: 'turn-1' } }, storageRootReceipt,
    revalidateTargetProfile: async () => ({ ok: true }), revalidateSourceConfig: async () => ({ ok: true }) };
  const ok = await runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-zero', source, historyPreparation });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(reads, 1, 'exactly one owned read for one accepted revalidation');
  // The SAME canonical runtime decides the current owner: losing it is not a generic counter.
  delete session._modelProcessGeneration;
  const missing = await runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-zero', source, historyPreparation });
  assert.equal(missing.ok, false, 'a missing canonical owner is never a generic counter');
  assert.equal(missing.reason, 'lead_source_changed');
  assert.equal(reads, 1, 'a refused source reads nothing further');
});
test('Codex source policy parser scans past model values and refuses unknown value-consuming flags', () => {
  const { extractCodexPolicyOverrides } = require('../lib/lead-model-transition-runtime');
  const policy = { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspace-write', networkAccess: false } };
  assert.deepEqual(extractCodexPolicyOverrides([
    '--model', 'gpt-6.1-sol', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"',
    '-c', 'sandbox_workspace_write.network_access=false', 'resume', 'source-thread',
  ], { ...policy, modelId: 'gpt-6.1-sol' }), {
    sandbox_mode: 'workspace-write', 'sandbox_workspace_write.network_access': false,
  });
  assert.throws(() => extractCodexPolicyOverrides([
    '--model', 'gpt-6.1-sol', '--unknown-value-flag', 'value',
    '-c', 'sandbox_workspace_write.network_access=true', 'resume', 'source-thread',
  ], { ...policy, modelId: 'gpt-6.1-sol' }), { code: 'source_policy_override_unqualified' });
  assert.throws(() => extractCodexPolicyOverrides(['--model', 'different-model', 'resume', 'source-thread'], {
    ...policy, modelId: 'gpt-6.1-sol',
  }), { code: 'source_policy_override_unqualified' });
  for (const malformed of ['sandbox_mode={', 'sandbox_mode=[', 'sandbox_mode="workspace-write', 'sandbox_mode=workspace-write"']) {
    assert.throws(() => extractCodexPolicyOverrides(['-c', malformed, 'resume', 'source-thread'], policy),
      { code: 'source_policy_override_unqualified' }, `malformed structured override ${malformed} must refuse`);
  }
});
test('default transition runtime scans the exact source owner and reserves output using route readiness', async (t) => {
  const { createLeadModelTransitionRuntime } = require('../lib/lead-model-transition-runtime');
  const { prepareHarnessModelProfile, ADAPTER_VERSION } = require('../lib/harness-model-profile');
  const sourceThreadId = '01234567-89ab-cdef-0123-456789abcdef';
  const targetFactsRevision = 'd'.repeat(64);
  const targetDeployment = { version: 1, providerId: 'route-b', routeId: 'route-b', wireModelId: 'arbitrary-target',
    identityId: 'arbitrary-target', factsRevision: targetFactsRevision, protocol: 'openai-responses',
    contextTokens: 1_000_000, inputTokens: 880_000, maxOutputTokens: 64_000,
    limitsSource: 'vendor', sourceKey: 'unit-profile', observedAt: '2026-10-14T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: true, reasoningLevels: [] };
  const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transition-profile-'));
  t.after(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
  const codexHome = path.join(artifactRoot, 'codex-home');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const nativeStorageRootReceipt = codexPaths.codexSessionsRootReceipt({ codexHomePath: codexHome });
  // The profile now probes the installed Codex against the catalog it wrote; this test
  // measures the transition runtime, so the probe echoes the written entry instead of spawning.
  const probeCatalog = async ({ catalogPath, wireModelId }) => {
    const written = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    return { entry: written.models.find((model) => model.slug === wireModelId) };
  };
  const preparedProfile = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment: targetDeployment,
    cliVersion: LATEST_QUALIFIED_CODEX_VERSION, adapterVersion: ADAPTER_VERSION, artifactRoot, signal: new AbortController().signal, probeCatalog });
  const sourceRecipe = { id: 'transition:source', sessionId: 'ctm-runtime', providerThreadId: sourceThreadId,
    harness: 'codex-cli', providerId: 'openai', routeId: null, wireModelId: null, processGeneration: 4,
    profileFingerprint: null, factsRevision: null, origin: 'native-codex',
    controlAdapterVersion: QUALIFIED_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: null };
  const targetRecipe = { id: 'transition:target', sessionId: 'ctm-runtime', providerThreadId: sourceThreadId,
    harness: 'codex-cli', providerId: 'route-b', routeId: 'route-b', wireModelId: 'arbitrary-target',
    processGeneration: 5, profileFingerprint: preparedProfile.fingerprint, factsRevision: targetFactsRevision,
    contextTokens: 1_000_000, usableContextTokens: 950_000, nativeCompactThresholdTokens: 900_000,
    inputTokens: 880_000, plannedRequestOutputTokens: null, outputCapSource: null };
  let readArgs;
  let policyStatus = 'not-present';
  let currentThreadSettingsModel = null;
  let completedTurnEffort = 'xhigh';
  let currentRoute = null;
  const probedBinaries = [];
  let probedSourceVersion = LATEST_QUALIFIED_CODEX_VERSION;
  let currentSourceSession = { id: 'ctm-runtime', cmd: 'codex', cwd: '/tmp', _modelProcessGeneration: 4, _launchPlanGeneration: 4,
    _claudeSessionId: sourceThreadId,
    _modelExecutionRecipe: { version: 1, ctmSessionId: 'ctm-runtime', processGeneration: 4,
      harness: 'codex-cli', providerThreadId: sourceThreadId, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null },
    _modelTransitionLaunchContext: { executablePath: process.execPath,
      args: ['--model', 'any-model-label', '--skip-git-repo-check', '-c', 'sandbox_workspace_write.network_access=false', 'resume', sourceThreadId],
      workingDirectory: '/tmp', providerThreadId: sourceThreadId, processGeneration: 4,
      homeDir: '/tmp', codexHome, nativeConfigReceipt: { state: 'missing', sha256: null }, nativeStorageRootReceipt }, ptyProcess: {} };
  // The REAL host arguments, named so a second real runtime can reuse them with ONE injection.
  const runtimeHost = {
    getSession: () => currentSourceSession,
    dbModule: { getDbPath: () => '/private/core.sqlite', getSessionLeadRoute: () => currentRoute },
    // The SAME canonical model runtime the lead runtime injects; the history fences prove the
    // source through it, never through a second raw-field resolver.
    modelStateRuntime: require('../lib/coding-session-model-runtime').createCodingSessionModelRuntime({
      getSession: () => currentSourceSession, requestOwner: async () => ({ revision: 0, intent: null }),
    }),
    codexHome, homeDir: '/tmp', proxyPort: 3459,
    // The executable here is node, so the probe reports what the measured Codex binary would.
    probeSourceProgramVersion: async (binary) => { probedBinaries.push(binary); return probedSourceVersion; },
    runReadPoolOp: async (op, args) => {
      assert.equal(op, 'readHistoryTransitionSnapshot'); readArgs = args;
      return { complete: true, sourceThreadId, generation: 'history-generation', contentDigest: 'a'.repeat(64),
        checkpoint: { kind: 'codex-last-turn', id: 'turn-1' }, estimate: { inputTokens: 426_000, evidenceKind: 'codex-native-context-token-usage' },
        historyKinds: ['text'], toolPairsValid: true, opaque: false, encrypted: false, compactionHashes: [],
        // session_meta names the binary that CREATED the thread; resumes append none (live: 0.147.0).
        previousSettings: { model: 'any-model-label', modelProvider: 'openai', programVersion: '0.147.0', cyberAccessProgram: null,
          approvalPolicy: 'on-request', sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy, compactionHash: null,
          effort: completedTurnEffort },
        nativePolicyControl: TEST_NATIVE_POLICY_CONTROL, nativeCurrentPolicyStatus: policyStatus,
        currentThreadSettingsModel };
    },
  };
  const runtime = createLeadModelTransitionRuntime(runtimeHost);
  const profileBytes = fs.readFileSync(preparedProfile.catalogPath);
  const unqualified = await runtime.prepareHistoryTransition({ transitionId: 'transition-unknown-profile', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint,
      preparedProfile: { ...preparedProfile, compactionHashStatus: 'unknown' },
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(unqualified.reason, 'target_compaction_hash_unknown', 'unqualified profile absence does not authorize pre-park history work');
  fs.writeFileSync(preparedProfile.catalogPath, Buffer.concat([profileBytes, Buffer.from(' ')]));
  const tampered = await runtime.prepareHistoryTransition({ transitionId: 'transition-tampered-profile', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(tampered.reason, 'target_compaction_hash_unknown', 'the runtime re-hashes the actual immutable artifact before permitting a transfer');
  fs.writeFileSync(preparedProfile.catalogPath, profileBytes);
  const prepared = await runtime.prepareHistoryTransition({ transitionId: 'transition', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.sourceRecipe.programVersion, LATEST_QUALIFIED_CODEX_VERSION,
    'the source version is the measured binary, never the thread creator version in session_meta');
  assert.deepEqual([...new Set(probedBinaries)], [fs.realpathSync(process.execPath)],
    'the probe measures the realpath of the executable the fork runs');
  // A measured binary whose version is absent from the historical table (0.147.0, or a
  // release newer than every row) is recorded provenance, not a refusal. Only a missing/blank
  // measured version refuses (source_binary_unavailable), and that is covered separately.
  probedSourceVersion = FUTURE_UNMEASURED_CODEX_VERSION;
  const futureBinary = await runtime.prepareHistoryTransition({ transitionId: 'transition-future-binary', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(futureBinary.ok, true, JSON.stringify(futureBinary));
  assert.equal(futureBinary.sourceRecipe.programVersion, FUTURE_UNMEASURED_CODEX_VERSION,
    'a future measured binary version is carried as provenance and reaches the real transition');
  // The target catalog-profile gate (validateTargetCatalogCompactionProfile) admits a
  // future CLI version too -- the plan's harness version is the profile's measured version.
  const futureProfile = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment: targetDeployment,
    cliVersion: FUTURE_UNMEASURED_CODEX_VERSION, adapterVersion: ADAPTER_VERSION, artifactRoot,
    signal: new AbortController().signal, probeCatalog });
  const futureProfilePlan = await runtime.prepareHistoryTransition({ transitionId: 'transition-future-profile', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: futureProfile.fingerprint, preparedProfile: futureProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(futureProfilePlan.ok, true, JSON.stringify(futureProfilePlan));
  assert.equal(futureProfilePlan.targetRecipe.harnessVersion, FUTURE_UNMEASURED_CODEX_VERSION,
    'the catalog-profile plan records the future CLI version as its harness provenance');
  probedSourceVersion = LATEST_QUALIFIED_CODEX_VERSION;
  assert.equal(prepared.sourceRecipe.sourceEffort, 'xhigh', 'qualified completed-turn effort supersedes absent stored UI effort');
  // The DEFAULT runtime's revalidateSourceConfig closure runs the GENUINE native-config checker.
  assert.equal(typeof prepared.revalidateSourceConfig, 'function');
  assert.deepEqual(await prepared.revalidateSourceConfig(), { ok: true },
    'the default runtime reaches genuine native-config verification');
  {
    // A SECOND real runtime with ONE injected wrapper: it proves the supplied home/receipt match the
    // ORIGINAL capture, delegates to the DEFAULT runtime's genuine closure (never itself), and holds on
    // explicit gates so source drift can be introduced at the immediate config fence.
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let genuineCalls = 0;
    const capturedHome = currentSourceSession._modelTransitionLaunchContext.codexHome;
    const capturedReceipt = currentSourceSession._modelTransitionLaunchContext.nativeConfigReceipt;
    const realpath = fs.promises.realpath.bind(fs.promises);
    let executableRealpaths = 0;
    const executable = currentSourceSession._modelTransitionLaunchContext.executablePath;
    const spy = t.mock.method(fs.promises, 'realpath', async (target, ...rest) => {
      if (target === executable) executableRealpaths += 1;
      return realpath(target, ...rest);
    });
    t.after(() => spy.mock.restore());
    const secondRuntime = createLeadModelTransitionRuntime({
      ...runtimeHost,
      configReceiptMatches: async (home, receipt) => {
        assert.equal(home, capturedHome, 'the wrapper sees the SAME captured effective home');
        assert.equal(receipt, capturedReceipt, 'the wrapper sees the SAME captured receipt');
        const outcome = await prepared.revalidateSourceConfig();
        genuineCalls += 1;
        assert.equal(outcome.ok, true, 'the GENUINE checker really verified this configuration');
        entered.resolve();
        await release.promise;
        return outcome.ok;
      },
    });
    const prepareArgs = () => ({ transitionId: 'transition-immediate-config-fence', sessionId: 'ctm-runtime',
      source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
        processGeneration: 4, providerThreadId: sourceThreadId }, sourceRecipe, targetRecipe,
      target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
        factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
        resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
      signal: new AbortController().signal });
    const drift = secondRuntime.prepareHistoryTransition(prepareArgs());
    drift.catch(() => {});
    let result;
    let realpathAtGate = 0;
    try {
      const raced = await Promise.race([drift.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
        entered.promise.then(() => ({ entered: true }))]);
      assert.equal(raced.entered, true, `the immediate config fence must be reached: ${JSON.stringify(raced)}`);
      realpathAtGate = executableRealpaths;
      // ONE source physical identity reference is replaced under the SAME canonical tuple.
      currentSourceSession.ptyProcess = { pid: 4242 };
      release.resolve();
      result = await drift;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'lead_source_changed');
    assert.equal(genuineCalls, 1, 'the genuine verifier really ran for the accepted attempt');
    assert.equal(executableRealpaths, realpathAtGate,
      'the immediate fence refused BEFORE the downstream realpath/policy construction read the lost source');
    // Valid control: an unchanged source reaches realpath and prepares normally.
    const control = await secondRuntime.prepareHistoryTransition(prepareArgs());
    assert.equal(control.ok, true, JSON.stringify(control));
    assert.ok(executableRealpaths > realpathAtGate, 'the valid control really executed the captured binary path');
    currentSourceSession.ptyProcess = {};
    spy.mock.restore();
  }
  completedTurnEffort = null;
  const unknownEffort = await runtime.prepareHistoryTransition({ transitionId: 'transition-unknown-effort', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'openai', routeId: null,
      processGeneration: 4, providerThreadId: sourceThreadId },
    sourceRecipe: { ...sourceRecipe, sourceEffort: 'stale-db-effort' }, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(unknownEffort.sourceRecipe.sourceEffort, null,
    'unknown completed-turn effort clears stale stored effort instead of guessing during source recovery');
  completedTurnEffort = 'xhigh';
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'approval_policy = "never"\n');
  const configDrift = await runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-runtime',
    source: { agent: 'codex', processGeneration: 4, providerThreadId: sourceThreadId, modelId: 'any-model-label' },
    historyPreparation: prepared, signal: new AbortController().signal });
  assert.equal(configDrift.reason, 'source_config_policy_unqualified', 'changed effective-home config cannot drift between source and control child');
  fs.rmSync(path.join(codexHome, 'config.toml'));
  fs.writeFileSync(preparedProfile.catalogPath, Buffer.concat([profileBytes, Buffer.from(' ')]));
  const tamperedPrePark = await runtime.revalidateHistoryBeforePark({ sessionId: 'ctm-runtime',
    source: { agent: 'codex', processGeneration: 4, providerThreadId: sourceThreadId, modelId: 'any-model-label' },
    historyPreparation: prepared, signal: new AbortController().signal });
  assert.equal(tamperedPrePark.reason, 'target_compaction_hash_unknown', 'artifact mutation is caught again at the pre-park boundary');
  fs.writeFileSync(preparedProfile.catalogPath, profileBytes);
  assert.deepEqual({ op: readArgs.sourceThreadId, generation: readArgs.processGeneration }, { op: sourceThreadId, generation: 4 });
  assert.equal(prepared.targetRecipe.plannedRequestOutputTokens, 40_000);
  assert.equal(prepared.targetRecipe.outputCapSource, 'fact');
  assert.equal(prepared.targetRecipe.compactHash, null);
  assert.equal(prepared.targetRecipe.compactHashStatus, 'known-absent-with-native-schema-receipt');
  assert.equal(prepared.targetRecipe.catalogSha256, preparedProfile.catalogSha256);
  assert.deepEqual(prepared.targetControlRecipe.policyOverrides, {
    'sandbox_workspace_write.network_access': false,
    'sandbox_workspace_write.writable_roots': ['/tmp/source'],
    'sandbox_workspace_write.exclude_tmpdir_env_var': false,
    'sandbox_workspace_write.exclude_slash_tmp': false,
    'sandbox_workspace_write.allowed_domains': ['example.test'],
  }, 'target control explicitly restores the captured source policy over same-home config');
  assert.equal(prepared.snapshot.contentDigest, 'a'.repeat(64));
  const routedSourceProfile = 'c'.repeat(64), routedSourceFacts = 'd'.repeat(64);
  currentSourceSession = { ...currentSourceSession, model_id: 'any-model-label', model_provider: 'source-route',
    _modelExecutionRecipe: { version: 1, ctmSessionId: 'ctm-runtime', processGeneration: 4,
      harness: 'codex-cli', providerThreadId: sourceThreadId, routeId: 'source-route', wireModelId: 'any-model-label',
      profileFingerprint: routedSourceProfile, factsRevision: routedSourceFacts, transitionId: null } };
  currentRoute = { route_id: 'source-route', model: 'any-model-label', profile_fingerprint: routedSourceProfile,
    facts_revision: routedSourceFacts, process_generation: 4 };
  policyStatus = 'mismatch';
  const routedDrift = await runtime.prepareHistoryTransition({ transitionId: 'routed-source-policy-drift', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'source-route', routeId: 'source-route',
      modelExecutionRecipe: currentSourceSession._modelExecutionRecipe, processGeneration: 4, providerThreadId: sourceThreadId },
    sourceRecipe: { ...sourceRecipe, id: 'routed-source', providerId: 'source-route', routeId: 'source-route',
      wireModelId: 'any-model-label', profileFingerprint: routedSourceProfile, factsRevision: routedSourceFacts,
      origin: 'routed-proxy' }, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(routedDrift.reason, 'native_current_policy_mismatch',
    'a routed Codex source with post-turn native settings drift is refused before the pre-park path');
  policyStatus = 'match'; currentThreadSettingsModel = 'other-current-model';
  const routedModelDrift = await runtime.prepareHistoryTransition({ transitionId: 'routed-source-model-drift', sessionId: 'ctm-runtime',
    source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'source-route', routeId: 'source-route',
      modelExecutionRecipe: currentSourceSession._modelExecutionRecipe, processGeneration: 4, providerThreadId: sourceThreadId },
    sourceRecipe: { ...sourceRecipe, id: 'routed-source-model', providerId: 'source-route', routeId: 'source-route',
      wireModelId: 'any-model-label', profileFingerprint: routedSourceProfile, factsRevision: routedSourceFacts,
      origin: 'routed-proxy' }, targetRecipe,
    target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
      factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
      resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
    signal: new AbortController().signal });
  assert.equal(routedModelDrift.reason, 'native_current_model_mismatch',
    'a routed Codex source with a current model setting different from the captured launch model is refused before park');
  const capturedSessionsRoot = nativeStorageRootReceipt.canonicalPath;
  const movedSessionsRoot = path.join(artifactRoot, 'captured-sessions-before-replacement');
  fs.renameSync(capturedSessionsRoot, movedSessionsRoot);
  fs.mkdirSync(capturedSessionsRoot, { recursive: true });
  try {
    const replacedRoot = await runtime.prepareHistoryTransition({ transitionId: 'replaced-source-storage-root', sessionId: 'ctm-runtime',
      source: { agent: 'codex', modelId: 'any-model-label', modelProvider: 'source-route', routeId: 'source-route',
        modelExecutionRecipe: currentSourceSession._modelExecutionRecipe, processGeneration: 4, providerThreadId: sourceThreadId },
      sourceRecipe: { ...sourceRecipe, id: 'routed-source-replaced-root', providerId: 'source-route', routeId: 'source-route',
        wireModelId: 'any-model-label', profileFingerprint: routedSourceProfile, factsRevision: routedSourceFacts,
        origin: 'routed-proxy' }, targetRecipe,
      target: { routeId: 'route-b', modelId: 'arbitrary-target', deployment: targetDeployment,
        factsRevision: targetFactsRevision, profileFingerprint: preparedProfile.fingerprint, preparedProfile,
        resolvedRoute: { maxOutputTokensFact: 40_000, routeConfiguredMaxOutput: 30_000, workerCapabilities: [] } },
      signal: new AbortController().signal });
    assert.equal(replacedRoot.reason, 'source_storage_root_changed',
      'a replacement directory cannot be silently requalified from the old source context');
  } finally {
    fs.rmSync(capturedSessionsRoot, { recursive: true, force: true });
    fs.renameSync(movedSessionsRoot, capturedSessionsRoot);
  }
});
test('native Codex control uses the captured target route and refuses unqualified adapter versions', () => {
  const args = buildAppServerArgs({ providerId: 'ctm-worker', providerName: 'CTM Worker', proxyPort: 3459,
    alias: 'target-route', authEnvKey: 'CTM_WORKER_TOKEN', modelId: 'routed-target',
    approvalPolicy: 'on-request', sandboxMode: 'workspace-write', catalogPath: '/tmp/target-models.json' });
  assert.ok(args.some((arg) => arg.includes('http://127.0.0.1:3459/r/target-route/v1')));
  assert.ok(args.includes('approval_policy="on-request"'));
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
  assert.ok(args.includes('model_catalog_json="/tmp/target-models.json"'));
  assert.equal(args.some((arg) => arg.includes('api_key') || arg.includes('token-value')), false);
  assert.throws(() => createCodexNativeHistoryControl({
    sourceRecipe: { controlAdapterVersion: 'codex-app-server-0.999.0', programVersion: '0.999.0',
      cyberAccessProgram: null, approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspace-write', networkAccess: false, writableRootsRevision: null, allowedDomainsRevision: null },
      executablePath: '/opt/codex', codexHome: '/tmp/codex-home', homeDir: '/tmp', workingDirectory: '/tmp' },
    targetRecipe: { harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, providerId: 'ctm-worker',
      providerName: 'CTM Worker', proxyPort: 3459, alias: 'route', authEnvKey: 'CTM_WORKER_TOKEN',
      modelId: 'routed-target', cyberAccessProgram: null, approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      sandboxPolicy: { type: 'workspace-write', networkAccess: false, writableRootsRevision: null, allowedDomainsRevision: null } },
  }), { code: 'native_adapter_unsupported' });
  assert.equal(QUALIFIED_ADAPTER, CODEX_CONTROL_ADAPTER);
});
// Native-history-control's two recipe validators require nonempty version
// PROVENANCE, never table membership. The installed release and a synthetic future version both
// build a control; a missing/blank version string is the only version-shaped refusal.
test('native Codex control accepts the installed and any future version and refuses a missing/blank one', () => {
  const POLICY = { type: 'workspace-write', networkAccess: false, writableRootsRevision: null, allowedDomainsRevision: null };
  const sourceRecipe = (programVersion) => ({ controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion,
    cyberAccessProgram: null, approvalPolicy: 'on-request', sandboxPolicy: POLICY,
    executablePath: '/opt/codex', codexHome: '/tmp/codex-home', homeDir: '/tmp', workingDirectory: '/tmp' });
  const targetRecipe = (harnessVersion) => ({ harness: 'codex-cli', harnessVersion, providerId: 'ctm-worker',
    providerName: 'CTM Worker', proxyPort: 3459, alias: 'route', authEnvKey: 'CTM_WORKER_TOKEN',
    modelId: 'routed-target', cyberAccessProgram: null, approvalPolicy: 'on-request',
    sandboxMode: 'workspace-write', sandboxPolicy: POLICY });

  for (const version of UNMEASURED_CODEX_VERSIONS) {
    const control = createCodexNativeHistoryControl({
      sourceRecipe: sourceRecipe(version), targetRecipe: targetRecipe(version),
    });
    assert.equal(control.adapterVersion, CODEX_CONTROL_ADAPTER, version);
    assert.equal(typeof control.forkCheckpoint, 'function', version);
  }

  for (const blank of ['', '   ', null, undefined]) {
    assert.throws(() => createCodexNativeHistoryControl({
      sourceRecipe: sourceRecipe(blank), targetRecipe: targetRecipe(INSTALLED_UNMEASURED_CODEX_VERSION),
    }), { code: 'native_adapter_unsupported' }, `source programVersion ${JSON.stringify(blank)} is refused`);
    assert.throws(() => createCodexNativeHistoryControl({
      sourceRecipe: sourceRecipe(INSTALLED_UNMEASURED_CODEX_VERSION), targetRecipe: targetRecipe(blank),
    }), { code: 'target_native_recipe_invalid' }, `target harnessVersion ${JSON.stringify(blank)} is refused`);
  }
});
// A ChatGPT account whose catalog advertises access programs records `standard` on every turn
// (rollout turn_context cyber_access_program). It is the non-elevated program, so
// both the planner and the native adapter accept it; Daybreak and unknown programs stay refused.
test('a non-elevated standard cyber access program crosses to a routed target; Daybreak does not', () => {
  const POLICY = { type: 'workspace-write', networkAccess: false, writableRootsRevision: null, allowedDomainsRevision: null };
  const plan = (program) => inspectTransition({
    sourceRecipe: { origin: 'native-codex', providerId: 'openai', controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: LATEST_QUALIFIED_CODEX_VERSION, cyberAccessProgram: program },
    targetRecipe: { providerId: 'route', harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION,
      contextTokens: 1_000_000, approvalPolicy: TEST_NATIVE_SETTINGS.approvalPolicy,
      sandboxPolicy: TEST_NATIVE_SETTINGS.sandboxPolicy, compactHash: 'target-hash',
      compactHashStatus: 'known-present-with-native-schema-receipt',
      compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64) },
    snapshot: { complete: true, generation: 'g4', sourceThreadId: 'thread-11',
      checkpoint: { kind: 'codex-last-turn', id: 'turn-11' }, estimate: { inputTokens: 100, evidenceKind: 'native' },
      historyKinds: ['text'], toolPairsValid: true, compactionHashes: [],
      previousSettings: { ...TEST_NATIVE_SETTINGS, cyberAccessProgram: program,
        programVersion: LATEST_QUALIFIED_CODEX_VERSION, compactionHash: 'source-hash' } },
  }).reason;
  assert.equal(plan('standard'), plan(null), 'standard plans exactly like an absent program');
  assert.notEqual(plan('standard'), 'native_fork_adapter_unqualified');
  for (const elevated of ['daybreak_blue', 'daybreak_red', 'unknown-program']) {
    assert.equal(plan(elevated), 'native_fork_adapter_unqualified', `${elevated} is not carried to a routed target`);
  }

  const control = (program) => createCodexNativeHistoryControl({
    sourceRecipe: { controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION,
      cyberAccessProgram: program, approvalPolicy: 'on-request', sandboxPolicy: POLICY,
      executablePath: '/opt/codex', codexHome: '/tmp/codex-home', homeDir: '/tmp', workingDirectory: '/tmp' },
    targetRecipe: { harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, providerId: 'ctm-worker',
      providerName: 'CTM Worker', proxyPort: 3459, alias: 'route', authEnvKey: 'CTM_WORKER_TOKEN',
      modelId: 'routed-target', cyberAccessProgram: program, approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write', sandboxPolicy: POLICY },
  });
  assert.equal(control('standard').adapterVersion, CODEX_CONTROL_ADAPTER);
  assert.throws(() => control('daybreak_blue'), { code: 'native_adapter_unsupported' });
});
// The transition journal round-trips the installed and any future version
// and refuses only a missing/blank one -- the recipe version is provenance, not admission.
test('transition journal recipes accept the installed and any future version, in and out of JSON, and refuse a missing/blank one', () => {
  const recipe = (harnessVersion) => ({ id: 'transition:target', sessionId: 'ctm-t6', providerThreadId: 'thread-t6',
    harness: 'codex-cli', providerId: 'route', routeId: 'route', wireModelId: 'arbitrary-target', processGeneration: 1,
    profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64), compactHash: null,
    compactHashStatus: 'known-absent-with-native-schema-receipt',
    compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64), harnessVersion });

  for (const version of UNMEASURED_CODEX_VERSIONS) {
    const accepted = validateRecipe(recipe(version), 'ctm-t6', 1, 'targetRecipe');
    assert.equal(accepted.harnessVersion, version);
    // The journal writes/reads canonical JSON; the round trip must preserve the same provenance.
    assert.deepEqual(validateRecipe(JSON.parse(JSON.stringify(accepted)), 'ctm-t6', 1, 'targetRecipe'), accepted, version);
  }
  for (const blank of ['', '   ', null]) {
    assert.throws(() => validateRecipe(recipe(blank), 'ctm-t6', 1, 'targetRecipe'),
      /lacks a qualified generated-catalog receipt/, `harnessVersion ${JSON.stringify(blank)} is refused`);
  }
});
// The durable target recipe may carry ONLY the exact versioned proxy-filter
// receipt, and it must survive the write/read (JSON) round trip the journal actually performs. A
// persisted row that decodes to anything else is refused, so a restart can never re-derive the
// receipt from client input or from a different launch path.
test('the target recipe receipt is whitelisted, exact, and survives persistence', () => {
  const recipe = (extra = {}) => ({ id: 't:target', sessionId: 'ctm-receipt', providerThreadId: 'thread-receipt',
    harness: 'codex-cli', providerId: 'route', routeId: 'route', wireModelId: 'routed-model', processGeneration: 2,
    profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64), compactHash: null,
    compactHashStatus: 'known-absent-with-native-schema-receipt',
    compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT, catalogSha256: 'a'.repeat(64),
    harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, ...extra });
  const validate = (extra) => validateRecipe(recipe(extra), 'ctm-receipt', 2, 'targetRecipe');

  // Absent and explicit null are both the "no receipt" spelling a native/no-route target writes.
  assert.equal(validate().historyToolFilterReceipt, undefined);
  assert.equal(validate({ historyToolFilterReceipt: null }).historyToolFilterReceipt, null);
  assert.equal(validate().harness, 'codex-cli');

  // The exact constant is accepted, and the persisted JSON decodes back to the SAME validated recipe
  // (what acceptClaimRow compares, canonical JSON included).
  const accepted = validate({ historyToolFilterReceipt: CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT });
  assert.equal(accepted.historyToolFilterReceipt, CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT);
  assert.deepEqual(validateRecipe(JSON.parse(JSON.stringify(accepted)), 'ctm-receipt', 2, 'targetRecipe'), accepted);

  // No other value and no other shape is ever accepted.
  for (const bad of ['ctm-proxy-historical-tools-v2', 'ctm-proxy-historical-tools-v1 ', 'historical-tools-v1', '',
    'opaque', 1, true, {}, [], ['ctm-proxy-historical-tools-v1'], undefined]) {
    assert.throws(() => validate({ historyToolFilterReceipt: bad }),
      /historyToolFilterReceipt|has an invalid value/, `receipt ${JSON.stringify(bad)} was accepted`);
  }
});
test('Codex history summary marks active unpaired tools and unknown estimate instead of guessing', () => {
  const result = summarizeCodexHistoryRecords([
    { type: 'turn_context', payload: { turn_id: 'turn-9' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call-9', name: 'tool' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-9' } },
  ], { threadId: 'thread-9', generation: 'g2' });
  assert.equal(result.estimate, null);
  assert.equal(result.toolPairsValid, false);
});
test('read-pool snapshot resolves only the DB-owned Codex thread, bounds scans, and fences file generation', (t) => {
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-transition-'));
  const file = path.join(root, `rollout-2026-10-13T01-02-03-${threadId}.jsonl`);
  const records = [
    { type: 'session_meta', payload: { id: threadId, cli_version: LATEST_QUALIFIED_CODEX_VERSION, model_provider: 'openai' } },
    { type: 'turn_context', payload: { turn_id: 'turn-owned', model: 'gpt-6.1-sol' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE_PROMPT' } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 426862, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 426862 },
      last_token_usage: { input_tokens: 426862, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 426862 }, model_context_window: 1000000,
    } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-owned' } },
  ];
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const db = new Database(':memory:');
  db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, provider_resume_id TEXT, provider TEXT, jsonl_path TEXT, ctm_session_id TEXT)');
  db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?)')
    .run(threadId, threadId, 'codex', file, 'ctm-owned');
  const rootResolver = t.mock.method(codexPaths, 'codexSessionSearchRoots', () => [root]);
  t.after(() => { rootResolver.mock.restore(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const first = readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-owned', sourceThreadId: threadId, processGeneration: 4 });
  assert.equal(first.complete, true);
  assert.equal(first.checkpoint.id, 'turn-owned');
  assert.equal(first.estimate.inputTokens, 426862);
  assert.match(first.contentDigest, /^[a-f0-9]{64}$/);
  assert.equal(first.previousSettings.modelProvider, 'openai');
  assert.equal(JSON.stringify(first).includes('PRIVATE_PROMPT'), false);
  assert.equal(JSON.stringify(first).includes(file), false, 'canonical source paths never cross the worker boundary');
  assert.equal(readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-other', sourceThreadId: threadId,
    processGeneration: 4, jsonlPath: file }).reason, 'history_owner_thread_mismatch');
  assert.equal(readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-owned', sourceThreadId: threadId,
    processGeneration: 4, maxBytes: 10 }).reason, 'native_history_prefix_incomplete');
  // Generation-zero: a canonical model generation of 0 is a real source lifetime, while a
  // string / negative / missing value stays invalid (no coercion).
  const zero = readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-owned', sourceThreadId: threadId, processGeneration: 0 });
  assert.equal(zero.complete, true, 'numeric generation 0 is accepted');
  assert.match(zero.contentDigest, /^[a-f0-9]{64}$/);
  for (const malformed of ['0', -1, null, undefined, 1.5]) {
    assert.equal(readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-owned', sourceThreadId: threadId,
      processGeneration: malformed }).reason, 'history_owner_request_invalid', String(malformed));
  }

  fs.appendFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message_delta', delta: 'new' } })}\n`);
  const second = readCodexHistoryTransitionSnapshot({ db, ctmSessionId: 'ctm-owned', sourceThreadId: threadId, processGeneration: 4 });
  assert.equal(second.complete, true);
  assert.notEqual(second.generation, first.generation, 'the plan fence changes when owned history bytes change');
  assert.notEqual(second.contentDigest, first.contentDigest, 'source checkpoint verification has a canonical byte digest');
});
