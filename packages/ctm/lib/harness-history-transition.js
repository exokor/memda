'use strict';

const NATIVE_ORIGINS = new Set(['native-codex', 'native-claude', 'native-opencode', 'native-gemini']);
const KNOWN_ORIGINS = new Set([...NATIVE_ORIGINS, 'routed-proxy', 'portable-transcript']);
// The adapter/schema ids and the non-elevated cyber program set come from the one table. A
// Codex version is recorded provenance only: the gates below refuse a missing/blank version
// string but never compare it against a qualified-version table, range or floor.
const { CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT, CODEX_PRE_TURN_COMPACTION_SCHEMA,
  isNonElevatedCyberAccessProgram } = require('./codex-harness-qualification');
// The ONE versioned
// proxy-filter receipt. A cross-provider Codex target may carry historical tool declarations only
// when its durable recipe proves the local authenticated proxy launch path issued this exact receipt.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('./model-proxy/historical-tool-declarations');
// The ONE portable-kind set. `native-media` is a message whose only non-text content parts are
// input_image parts; it is portable only to a Codex target, which is the planner's job below.
// `native-tool-declarations` is listed because its portability is CONDITIONAL, and the condition is
// evaluated below (routed Codex target plus the exact durable receipt); membership here only stops
// the generic `history_kind_unsupported` refusal from firing first.
// `native-configuration-update` is the harness-authored reasoning-configuration control record.
// Codex keeps it for the native OpenAI models that advertise support and drops it from the outgoing
// request copy for non-OpenAI / unsupported-override targets -- not for all targets -- so it travels
// only to a Codex target; membership here keeps the generic refusal from firing first and the
// condition is evaluated below, exactly like `native-media`.
const PORTABLE_HISTORY_KINDS = new Set(['text', 'tool-pair', 'native-world-state', 'native-lifecycle',
  'native-media', 'native-tool-declarations', 'native-configuration-update']);
// The plaintext handoff
// the source model writes is injected into the forked target, so it consumes target context that the
// source estimate does not count. 32 KiB of summary text is 8_192 tokens at four characters each.
const HANDOFF_TOKEN_RESERVE = 8_192;

function inspectTransition({ sourceRecipe, targetRecipe, snapshot, signal } = {}) {
  if (signal?.aborted) return refuse('transition_cancelled');
  if (!isRecord(sourceRecipe)) return refuse('source_recipe_unknown');
  if (!isRecord(targetRecipe)) return refuse('target_recipe_unknown');
  if (!isRecord(snapshot) || snapshot.complete !== true) return refuse('history_scan_incomplete');

  const sourceProviderId = nonempty(sourceRecipe.providerId);
  const targetProviderId = nonempty(targetRecipe.providerId);
  const origin = nonempty(sourceRecipe.origin);
  const codexHistorySource = origin === 'native-codex' || sourceRecipe.harness === 'codex-cli';
  // Admission is per record plus the adapter identity of the binary that performs
  // the fork. The rollout's CREATOR version (session_meta.cli_version, written once at creation) is
  // not the writer of its later records, so it is never a gate; the target wire version below is
  // required provenance only, not membership in a qualified-version table.
  const qualifiedCodexHistorySource = codexHistorySource
    && sourceRecipe.controlAdapterVersion === CODEX_CONTROL_ADAPTER;
  if (!origin) return refuse('source_origin_unknown');
  if (!KNOWN_ORIGINS.has(origin)) return refuse('source_origin_unsupported');
  if (!sourceProviderId || !targetProviderId) return refuse('provider_identity_unknown');

  const sourceCheckpoint = normalizeCheckpoint(snapshot.checkpoint);
  const estimateTokens = positiveInteger(snapshot.estimate?.inputTokens);
  const evidenceKind = nonempty(snapshot.estimate?.evidenceKind) || null;
  const nativeSource = NATIVE_ORIGINS.has(origin);
  if (nativeSource && sourceProviderId === targetProviderId) {
    return {
      action: 'reuse', reason: 'same_provider_native_history', sourceCheckpoint,
      estimateTokens, targetBudgetTokens: null, evidenceKind, handoff: null,
    };
  }

  if (!nonempty(snapshot.generation)) return refuse('history_generation_unknown');
  if (!nonempty(snapshot.sourceThreadId)) return refuse('source_thread_unknown');
  if (!sourceCheckpoint) return refuse('source_checkpoint_unknown');
  if (codexHistorySource && sourceProviderId !== targetProviderId
      && (!qualifiedCodexHistorySource
        || !isNonElevatedCyberAccessProgram(sourceRecipe.cyberAccessProgram)
        || !isNonElevatedCyberAccessProgram(snapshot.previousSettings?.cyberAccessProgram)
        || targetRecipe.harness !== 'codex-cli' || !nonempty(targetRecipe.harnessVersion))) {
    return refuse('native_fork_adapter_unqualified', { sourceCheckpoint });
  }
  if (qualifiedCodexHistorySource) {
    if (snapshot.nativeCurrentPolicyStatus === 'mismatch') {
      return refuse('native_current_policy_mismatch', { sourceCheckpoint });
    }
    if (snapshot.nativeCurrentPolicyStatus === 'unknown') {
      return refuse('native_current_policy_unknown', { sourceCheckpoint });
    }
    const currentModel = nonempty(snapshot.currentThreadSettingsModel);
    const sourceModel = nonempty(sourceRecipe.wireModelId || sourceRecipe.sourceModelId);
    if (currentModel && sourceModel && currentModel !== sourceModel) {
      return refuse('native_current_model_mismatch', { sourceCheckpoint });
    }
    if (!nonempty(snapshot.previousSettings?.approvalPolicy) || !nonempty(targetRecipe.approvalPolicy)
        || !isRecord(snapshot.previousSettings?.sandboxPolicy) || !isRecord(targetRecipe.sandboxPolicy)) {
      return refuse('native_transition_policy_unknown', { sourceCheckpoint });
    }
    if (snapshot.previousSettings.approvalPolicy !== targetRecipe.approvalPolicy
        || !sameSandboxPolicy(snapshot.previousSettings.sandboxPolicy, targetRecipe.sandboxPolicy)) {
      return refuse('native_transition_policy_mismatch', { sourceCheckpoint });
    }
  }
  if (snapshot.opaque === true || has(snapshot.historyKinds, 'opaque')) return refuse('opaque_history_not_portable', { sourceCheckpoint });
  // A persisted AdditionalTools declaration is its own kind and is portable ONLY to the local
  // authenticated proxy Codex target whose durable recipe carries the exact versioned filter receipt
  // (the target that proved it strips the source declaration before the upstream request). Anything
  // else -- a non-Codex target, a route-less native target, or a missing/foreign receipt -- keeps a
  // fixed refusal instead of forwarding an unexamined tool schema across providers. Same-provider
  // native reuse was already decided above, and this never widens the generic opaque allowance.
  // The name is deliberately in the `target_` refusal family so the existing user-facing sentence map
  // (lib/session-model-action-preconditions.js, out of this package's file list) already names it.
  if (has(snapshot.historyKinds, 'native-tool-declarations')
      && !(targetRecipe.harness === 'codex-cli' && nonempty(targetRecipe.routeId)
        && targetRecipe.historyToolFilterReceipt === CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT)) {
    return refuse('target_tool_declarations_filter_unqualified', { sourceCheckpoint });
  }
  // Native media is portable exactly when the target is Codex, which strips images the target
  // cannot accept (core/src/context_manager/normalize.rs:346 @ rust-v0.163.0). A non-Codex target
  // gets a plain refusal instead of a silent rewrite of the source history.
  if (has(snapshot.historyKinds, 'native-media') && targetRecipe.harness !== 'codex-cli') {
    return refuse('history_media_not_portable', { sourceCheckpoint });
  }
  // The harness-authored reasoning-configuration control record is portable exactly when the
  // target is Codex: the only harness that produced it, and the one whose request copy drops this
  // item before the provider on non-OpenAI / unsupported-override targets
  // (core/src/client.rs:596-599,935-939 @ rust-v0.165.0), so a routed Codex target never forwards
  // it upstream. Any other target keeps a named refusal rather than a silent rewrite of the source
  // history, and no replacement-history form of this record is accepted: no producer of one has been
  // observed. The same-provider native reuse above already decided the matching case, and the
  // earlier source/harness gates are untouched, so they can still refuse first.
  if (has(snapshot.historyKinds, 'native-configuration-update') && targetRecipe.harness !== 'codex-cli') {
    return refuse('history_configuration_not_portable', { sourceCheckpoint });
  }
  // A sealed `compaction` item is carried by a plaintext handoff the SOURCE model writes
  // before the switch. Exactly one sealed digest can be covered, and only the native openai source
  // (whose own model can be asked to write it) can produce one; everything else keeps a named refusal.
  const sealed = (Array.isArray(snapshot.encryptedCompactions) ? snapshot.encryptedCompactions : [])
    .filter((sha) => typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha));
  if (sealed.length > 1) return refuse('encrypted_compaction_multiple', { sourceCheckpoint });
  const handoff = sealed.length === 1 && snapshot.handoffCovers !== true
    ? (qualifiedCodexHistorySource && origin === 'native-codex' && sourceProviderId === 'openai'
      ? { required: true, compactionSha256: sealed[0] } : null)
    : null;
  if (sealed.length === 1 && snapshot.handoffCovers !== true && !handoff) {
    return refuse('encrypted_compaction_handoff_unavailable', { sourceCheckpoint });
  }
  // A plaintext compaction is portable. Codex fork rebuilds the window from
  // replacement_history, and no test, doc or incident ever justified the blanket refusal.
  if (snapshot.encrypted === true || has(snapshot.historyKinds, 'encrypted')) return refuse('encrypted_history_not_portable', { sourceCheckpoint });
  if (!Array.isArray(snapshot.historyKinds) || snapshot.historyKinds.length === 0
      || snapshot.historyKinds.some((kind) => !PORTABLE_HISTORY_KINDS.has(kind))) {
    return refuse('history_kind_unsupported', { sourceCheckpoint });
  }
  if (snapshot.toolPairsValid !== true) return refuse('unpaired_tool_history', { sourceCheckpoint });
  const hashes = (Array.isArray(snapshot.compactionHashes) ? snapshot.compactionHashes : [])
    .filter((hash) => typeof hash === 'string' && hash.trim()).map((hash) => hash.trim());
  if (hashes.length > 1 && hashes.some((hash) => hash !== hashes[0])) {
    return refuse('compaction_hash_mismatch', { sourceCheckpoint });
  }
  const sourceHash = nonempty(snapshot.previousSettings?.compactionHash) || hashes.at(-1) || '';
  const targetHash = nonempty(targetRecipe.compactHash || targetRecipe.compactionHash);
  const targetHashKnownAbsent = targetHash === ''
    && targetRecipe.compactHash === null
    && targetRecipe.compactHashStatus === 'known-absent-with-native-schema-receipt'
    && targetRecipe.compactHashSchemaReceipt === CODEX_COMPACTION_SCHEMA_RECEIPT
    && /^[a-f0-9]{64}$/.test(String(targetRecipe.catalogSha256 || ''))
    && targetRecipe.harness === 'codex-cli' && !!nonempty(targetRecipe.harnessVersion);
  const targetHashKnownPresent = targetHash !== ''
    && targetRecipe.compactHashStatus === 'known-present-with-native-schema-receipt'
    && targetRecipe.compactHashSchemaReceipt === CODEX_COMPACTION_SCHEMA_RECEIPT
    && /^[a-f0-9]{64}$/.test(String(targetRecipe.catalogSha256 || ''))
    && targetRecipe.harness === 'codex-cli' && !!nonempty(targetRecipe.harnessVersion);
  if (!targetHashKnownAbsent && !targetHashKnownPresent) return refuse('target_compaction_hash_unknown', { sourceCheckpoint });
  // In pinned Codex 0.162.1, compaction for a hash change is triggered only
  // when both turns declare hashes and those hashes differ. A qualified
  // generated catalog with no comp_hash therefore does not trigger it.
  if (targetHashKnownPresent && !sourceHash) return refuse('source_compaction_hash_unknown', { sourceCheckpoint });
  if (sourceHash && targetHash && sourceHash !== targetHash) return refuse('compaction_hash_mismatch', { sourceCheckpoint });
  const previousModel = nonempty(snapshot.previousSettings?.model);
  const knownSourceModel = nonempty(sourceRecipe.wireModelId || sourceRecipe.sourceModelId);
  if (previousModel && knownSourceModel && previousModel !== knownSourceModel) {
    return refuse('source_previous_model_mismatch', { sourceCheckpoint });
  }
  if (estimateTokens === null) return refuse('history_estimate_unknown', { sourceCheckpoint });
  if (!evidenceKind) return refuse('history_estimate_evidence_unknown', { sourceCheckpoint, estimateTokens });

  const targetBudgetTokens = computeTargetBudget(targetRecipe);
  if (targetBudgetTokens === null) return refuse('target_budget_unknown', { sourceCheckpoint, estimateTokens, evidenceKind });
  const preTurnCompaction = qualifiedCodexHistorySource && targetRecipe.harness === 'codex-cli'
    ? {
      schema: CODEX_PRE_TURN_COMPACTION_SCHEMA,
      outcome: estimateTokens <= targetBudgetTokens ? 'not-triggered-by-qualified-limits' : 'unqualified',
      activeContextTokens: estimateTokens,
      targetAutoCompactLimitTokens: positiveInteger(targetRecipe.nativeCompactThresholdTokens),
      targetUsableContextTokens: positiveInteger(targetRecipe.usableContextTokens),
      targetContextWindowTokens: positiveInteger(targetRecipe.contextTokens),
      targetCompactHashStatus: targetRecipe.compactHashStatus,
      decisionDependsOnPreviousModelWindow: false,
    }
    : null;
  const evidence = { sourceCheckpoint, estimateTokens, targetBudgetTokens, evidenceKind,
    ...(preTurnCompaction ? { preTurnCompaction } : {}) };
  // The injected handoff is target context the source estimate cannot see, so the comparison
  // reserves it while every reported evidence field keeps the measured source value.
  const budgetTokens = handoff?.required ? estimateTokens + HANDOFF_TOKEN_RESERVE : estimateTokens;
  if (budgetTokens <= targetBudgetTokens) return { action: 'reuse', reason: 'history_fits_target', ...evidence, handoff };

  // Phase A has no qualified source-owned compact adapter. Native API acknowledgements alone
  // are not durable checkpoint receipts, so a recipe flag cannot authorize mutation here.
  return refuse('source_compaction_unqualified', evidence);
}

function computeTargetBudget(recipe = {}) {
  const usable = positiveInteger(recipe.usableContextTokens);
  const total = positiveInteger(recipe.totalContextTokens) || positiveInteger(recipe.contextTokens);
  if (usable === null && total === null) return null;
  const bounds = [];
  if (usable !== null) bounds.push(usable);
  if (total !== null) bounds.push(total);
  const nativeThreshold = positiveInteger(recipe.nativeCompactThresholdTokens);
  if (nativeThreshold !== null) bounds.push(nativeThreshold);
  if (total !== null && (recipe.plannedRequestOutputTokens === undefined || recipe.plannedRequestOutputTokens === null)) return null;
  if (recipe.plannedRequestOutputTokens !== undefined && recipe.plannedRequestOutputTokens !== null) {
    const planned = recipe.plannedRequestOutputTokens;
    if (!Number.isSafeInteger(planned) || planned < 0) return null;
    if (total !== null) {
      if (planned >= total) return null;
      bounds.push(total - planned);
    }
  }
  if (recipe.inputTokens !== undefined && recipe.inputTokens !== null) {
    const input = positiveInteger(recipe.inputTokens);
    if (input === null) return null;
    bounds.push(input);
  }
  return bounds.length ? Math.min(...bounds) : null;
}

function normalizeCheckpoint(checkpoint) {
  if (!isRecord(checkpoint)) return null;
  const id = nonempty(checkpoint.id);
  return id ? { kind: nonempty(checkpoint.kind) || 'native', id } : null;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonempty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function has(values, value) {
  return Array.isArray(values) && values.includes(value);
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameSandboxPolicy(a, b) {
  return a.type === b.type && a.networkAccess === b.networkAccess
    && a.writableRootsRevision === b.writableRootsRevision
    && a.allowedDomainsRevision === b.allowedDomainsRevision;
}

function refuse(reason, details = {}) {
  return { action: 'unsupported', reason, ...details };
}

module.exports = { inspectTransition, computeTargetBudget, PORTABLE_HISTORY_KINDS, HANDOFF_TOKEN_RESERVE };
