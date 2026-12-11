'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const sessionHistory = require('./session-history');
const codexPaths = require('./codex-paths');
const { readNativeHistoryPrefix, findCanonicalRolloutsByFilenameId } = require('./codex-native-history-prefix');
// The
// ONE pure shape definition for the Codex 0.165.0 reasoning-configuration control record.
const { isNativeConfigurationUpdate } = require('./codex-configuration-history');
// One definition of the portable history kinds, in the planner. This module only reads it.
const { PORTABLE_HISTORY_KINDS } = require('./harness-history-transition');
// Codex's recorded model obeys the ONE rule.
const { isValidOverrideModel } = require('./model-id-rule');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const DEFAULT_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 200_000;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The plaintext
// handoff a source GPT model writes before the switch, exactly as lib/native-history-control.js
// injects it. Only the marker sha is parsed here; the summary text itself never leaves the digest.
const HANDOFF_MARKER = /^<ctm_handoff compaction_sha256="([0-9a-f]{64})"/;
const COMPACTION_ITEM_KEYS = Object.freeze(['replacement_history', 'replacementHistory', 'summary']);
const TOOL_PAIRS = Object.freeze({
  function_call: 'function_call_output', custom_tool_call: 'custom_tool_call_output',
  computer_call: 'computer_call_output', local_shell_call: 'local_shell_call_output',
});
const TOOL_OUTPUTS = new Set(Object.values(TOOL_PAIRS));
const SAFE_EVENT_TYPES = new Set([
  'task_started', 'task_complete', 'turn_aborted', 'token_count', 'user_message',
  'agent_message_delta', 'agent_reasoning_delta', 'agent_reasoning_section_break', 'item_completed',
  'thread_settings_applied',
]);
// Exact core TurnItem variants from the pinned Codex protocol. Extension-owned
// items remain unsupported because their payload schemas are not owned here.
const SAFE_COMPLETED_ITEM_TYPES = new Set([
  'UserMessage', 'FunctionCallOutput', 'HookPrompt', 'AgentMessage', 'Plan', 'Reasoning',
  'CommandExecution', 'DynamicToolCall', 'CollabAgentToolCall', 'SubAgentActivity',
  'WebSearch', 'ImageView', 'ImageGeneration', 'EnteredReviewMode', 'ExitedReviewMode',
  'FileChange', 'McpToolCall', 'ContextCompaction',
]);

function summarizeCodexHistoryRecords(records, { threadId, generation, lineageThreadIds = [threadId] } = {}) {
  if (!Array.isArray(records) || !nonempty(threadId) || !nonempty(generation)) return unsupported('history_identity_unknown');
  const lineage = new Set(lineageThreadIds.filter((id) => THREAD_ID.test(String(id || ''))).map((id) => String(id).toLowerCase()));
  lineage.add(threadId.toLowerCase());
  const active = freshActive();
  let worldStateBaseline = false;
  const lastCompactionIndex = records.findLastIndex((record) => record?.type === 'compacted');
  const startIndex = lastCompactionIndex >= 0 ? lastCompactionIndex : 0;
  // A subagent rollout's token_usage_record carries the PARENT session in payload.session_id
  // (equal to its own session_meta.payload.session_id) while payload.thread_id is this rollout's
  // thread. Accept exactly the session id announced by the session_meta record that owns this
  // thread. It is deliberately kept out of `lineage`, which also gates thread_id ownership and
  // session_meta identity checks.
  const usageSessionIds = new Set();
  for (const record of records) {
    if (record?.type !== 'session_meta' || !isRecord(record.payload)) continue;
    if (String(record.payload.id || '').toLowerCase() !== threadId.toLowerCase()) continue;
    const announcedSessionId = String(record.payload.session_id || '').toLowerCase();
    if (THREAD_ID.test(announcedSessionId)) usageSessionIds.add(announcedSessionId);
  }
  for (let index = 0; index < startIndex; index += 1) {
    const record = records[index];
    if (record?.type === 'session_meta' && isRecord(record.payload)) {
      active.programVersion = nonempty(record.payload.cli_version || record.payload.version) || active.programVersion;
      active.modelProvider = nonempty(record.payload.model_provider) || active.modelProvider;
    }
  }
  const sawCompaction = lastCompactionIndex >= 0;
  for (let recordIndex = startIndex; recordIndex < records.length; recordIndex += 1) {
    const record = records[recordIndex];
    if (!isRecord(record) || typeof record.type !== 'string') return unsupported('history_record_invalid');
    if (record.type === 'compacted') {
      resetActive(active);
      worldStateBaseline = false;
      const payload = isRecord(record.payload) ? record.payload : {};
      active.kinds.add('text');
      collectHashes(record, active.hashes);
      if (containsFlag(payload, /^opaque$/i)) active.opaque = true;
      // A `compaction` item inside the replacement history is the ONLY ciphertext that a
      // source-written plaintext handoff can cover, so it is tracked by digest instead of being
      // collapsed into the blanket `encrypted` flag. The record-level flag is evaluated on a copy
      // with those items removed, so every OTHER ciphertext still marks the window non-portable.
      const withoutSealed = withoutSealedCompactionItems(payload);
      if (containsFlag(withoutSealed, /^(encrypted|ciphertext|encrypted_content)$/i)) active.encrypted = true;
      const replacement = payload.replacement_history ?? payload.replacementHistory ?? payload.summary;
      if (replacement !== undefined) {
        const status = classifyReplacement(replacement, active);
        if (status) return unsupported(status);
      }
      const compactUsage = payload.latest_token_usage_record || payload.latestTokenUsageRecord;
      if (isRecord(compactUsage)) setUsage(compactUsage, active);
      const turnId = nonempty(payload.last_turn_id || payload.lastTurnId);
      if (turnId) active.compactTurnId = turnId;
      continue;
    }
    const payload = isRecord(record.payload) ? record.payload : {};
    if (record.type === 'session_meta') {
      if (nonempty(payload.id) && !lineage.has(payload.id.toLowerCase())) return unsupported('history_thread_metadata_mismatch');
      active.programVersion = nonempty(payload.cli_version || payload.version) || active.programVersion;
      active.modelProvider = nonempty(payload.model_provider) || active.modelProvider;
      continue;
    }
    if (record.type === 'turn_context') {
      const turnId = nonempty(payload.turn_id || payload.turnId);
      active.latestContext = turnId ? { id: turnId, model: nonempty(payload.model || payload.model_id) || null,
        effort: nonempty(payload.effort) || null,
        cyberAccessProgram: nonempty(payload.cyber_access_program || payload.program) || null,
        approvalPolicy: nonempty(payload.approval_policy) || null,
        sandboxPolicy: sandboxPolicyMetadata(payload.sandbox_policy),
        nativePolicyControl: nativePolicyControl(payload.sandbox_policy),
        compactionHash: nonempty(payload.comp_hash || payload.compaction_hash) || null,
        nativePolicyFingerprint: nativePolicyFingerprint(payload) } : null;
      collectHashes(record, active.hashes);
      continue;
    }
    if (record.type === 'world_state') {
      // Codex 0.162.1 persists WorldStateItem { full: bool, state: map }. Native fork keeps
      // and replays these records; they are not transcript prose to flatten or discard.
      const worldState = record.payload;
      if (Object.keys(record).some((key) => !['type', 'payload', 'timestamp', 'ordinal'].includes(key))
          || typeof record.timestamp !== 'string'
          || (record.ordinal !== undefined && record.ordinal !== null
            && (!Number.isSafeInteger(record.ordinal) || record.ordinal < 0))
          || !isRecord(worldState)
          || Object.keys(worldState).some((key) => key !== 'full' && key !== 'state')
          || typeof worldState.full !== 'boolean' || !isRecord(worldState.state)) {
        return unsupported('native_world_state_schema_unknown');
      }
      if (!worldState.full && !worldStateBaseline) return unsupported('native_world_state_patch_without_baseline');
      if (worldState.full) worldStateBaseline = true;
      const inspection = inspectNativeState(worldState.state);
      if (!inspection.ok) return unsupported('native_world_state_uninspectable');
      if (inspection.opaque) active.opaque = true;
      if (inspection.encrypted) active.encrypted = true;
      active.kinds.add('native-world-state');
      continue;
    }
    if (record.type === 'event_msg') {
      const eventType = nonempty(payload.type);
      if (!SAFE_EVENT_TYPES.has(eventType)) return unsupported('unsupported_native_history_event');
      if (eventType === 'task_started') {
        if (!validTaskStarted(payload)) return unsupported('unsupported_native_history_event');
        active.kinds.add('native-lifecycle');
      } else if (eventType === 'task_complete') {
        if (!validTaskComplete(payload)) return unsupported('unsupported_native_history_event');
        if (!payload.error) {
          const turnId = nonempty(payload.turn_id || payload.turnId);
          if (turnId) {
            if (active.latestContext?.id === turnId) active.lastCompletedContext = active.latestContext;
          }
        }
        active.kinds.add('native-lifecycle');
      } else if (eventType === 'token_count') {
        if (!validTokenCount(payload)) return unsupported('unsupported_native_history_event');
        setUsage(payload.info || {}, active);
        active.kinds.add('native-lifecycle');
      } else if (eventType === 'item_completed') {
        const completion = inspectCompletedItemEvent(payload, lineage);
        if (!completion.ok) return unsupported('unsupported_native_item_completed_event');
        active.kinds.add('native-lifecycle');
        if (completion.opaque) active.opaque = true;
        if (completion.encrypted) active.encrypted = true;
      } else if (eventType === 'user_message') {
        if (!portableMessageContent(payload)
            || !portableMessageMetadata(payload.internal_chat_message_metadata_passthrough, messageContentCount(payload))) {
          return unsupported('unsupported_native_history_event_content');
        }
        active.kinds.add('text');
        active.estimateValid = false;
      } else if (eventType === 'agent_message_delta' || eventType === 'agent_reasoning_delta') {
        active.kinds.add('text');
      } else if (eventType === 'turn_aborted') {
        if (!validTurnAborted(payload)) return unsupported('unsupported_native_history_event');
        active.kinds.add('native-lifecycle');
      } else if (eventType === 'thread_settings_applied') {
        const settings = inspectThreadSettingsApplied(payload, lineage);
        if (!settings.ok) return unsupported('unsupported_native_history_event');
        active.currentThreadSettings = settings;
        active.kinds.add('native-lifecycle');
        if (settings.opaque) active.opaque = true;
        if (settings.encrypted) active.encrypted = true;
      }
      if (containsFlag(payload, /^(opaque|encrypted|ciphertext|encrypted_content)$/i)) {
        if (containsFlag(payload, /^opaque$/i)) active.opaque = true;
        if (containsFlag(payload, /^(encrypted|ciphertext|encrypted_content)$/i)) active.encrypted = true;
      }
      continue;
    }
    if (record.type === 'response_item') {
      const itemType = nonempty(payload.type);
      if (itemType === 'additional_tools') {
        // Codex 0.164
        // persists prompt-only tool declarations in the rollout. A record matching the MEASURED
        // envelope is its OWN history kind -- never the generic `opaque` flag, which would be an
        // unconditional cross-provider refusal -- so the planner can gate exactly this kind behind
        // the versioned proxy-filter receipt. Schemas are still never inspected or copied into the
        // scanner summary, and no context estimate is invented for the item.
        const allowedEnvelopeKeys = new Set(['type', 'payload', 'timestamp', 'ordinal', 'metadata']);
        const allowedPayloadKeys = new Set(['type', 'role', 'tools', 'id']);
        const idValid = !Object.hasOwn(payload, 'id') || payload.id === null
          || (typeof payload.id === 'string' && payload.id.length > 0);
        const metadata = record.metadata;
        const metadataValid = !Object.hasOwn(record, 'metadata') || metadata === null
          || (isRecord(metadata)
            && Object.keys(metadata).every((key) => key === 'client_authored' || key === 'mcp_attribution')
            && (!Object.hasOwn(metadata, 'client_authored') || typeof metadata.client_authored === 'boolean')
            && (!Object.hasOwn(metadata, 'mcp_attribution') || metadata.mcp_attribution === null
              || isRecord(metadata.mcp_attribution)));
        if (Object.keys(record).some((key) => !allowedEnvelopeKeys.has(key))
            || (Object.hasOwn(record, 'timestamp') && typeof record.timestamp !== 'string')
            || (record.ordinal !== undefined && record.ordinal !== null
              && (!Number.isSafeInteger(record.ordinal) || record.ordinal < 0))
            || !metadataValid
            || Object.keys(payload).some((key) => !allowedPayloadKeys.has(key))
            || payload.role !== 'developer' || !Array.isArray(payload.tools) || !idValid) {
          return unsupported('unsupported_native_history_item');
        }
        active.estimateValid = false;
        active.kinds.add('native-tool-declarations');
        continue;
      }
      if (isNativeConfigurationUpdate(record)) {
        // Codex 0.165.0 writes a harness-authored reasoning-configuration control record, and the
        // tagged native source strips exactly this item from the outgoing request copy for every
        // target that is not a native OpenAI model (core/src/client.rs:596-599,935-939 @
        // rust-v0.165.0). It is its OWN history kind, never the generic refusal: the measured shape
        // is validated by the pure helper, the source bytes are left untouched, and the selected
        // effort stays in Codex's history -- it is never copied into this summary or adopted as
        // CTM's own setting.
        active.estimateValid = false;
        active.kinds.add('native-configuration-update');
        continue;
      }
      if (!KNOWN_RESPONSE_ITEMS.has(itemType)) return unsupported('unsupported_native_history_item');
      const pairKind = TOOL_PAIRS[itemType] ? 'call' : (TOOL_OUTPUTS.has(itemType) ? 'output' : '');
      if (pairKind) {
        active.kinds.add('tool-pair');
        const id = nonempty(payload.call_id || payload.id);
        if (!id) return unsupported('tool_call_identity_missing');
        if (pairKind === 'call') {
          if (active.calls.has(id) || active.outputs.has(id)) return unsupported('tool_call_pair_invalid');
          active.calls.add(id);
        } else {
          if (!active.calls.has(id) || active.outputs.has(id)) return unsupported('tool_call_pair_invalid');
          active.outputs.add(id);
        }
        if (pairKind === 'output') active.estimateValid = false;
      } else if (itemType === 'message' || itemType === 'agent_message' || itemType === 'reasoning') {
        // A `message` whose only non-text content parts are input_image parts is native media,
        // not a refusal -- Codex strips an image the target cannot accept
        // (core/src/context_manager/normalize.rs:346 @ rust-v0.163.0) and CTM declares
        // input_modalities:['text'] for routed models (lib/harness-model-profile.js:85). Any other
        // modality (input_audio, file, ...) and an agent_message carrying media still refuse.
        // Content and the `internal_chat_message_metadata_passthrough` sidecar are the
        // two different contracts they are. The sidecar is validated as metadata on the text AND the
        // media path, so a hostile sidecar can never ride in behind this image exception.
        if (itemType === 'reasoning') {
          active.kinds.add('text');
        } else {
          const contentPortable = portableMessageContent(payload);
          const metadataPortable = portableMessageMetadata(payload.internal_chat_message_metadata_passthrough,
            messageContentCount(payload));
          if (contentPortable && metadataPortable) active.kinds.add('text');
          else if (itemType === 'message' && metadataPortable && imageOnlyNonText(payload)) active.kinds.add('native-media');
          else return unsupported('unsupported_native_history_item_content');
        }
        if (itemType === 'agent_message') active.estimateValid = false;
        if (payload.role === 'user' || payload.role === 'developer' || payload.role === 'system') active.estimateValid = false;
      }
      if (itemType === 'reasoning' && ownsTopLevelFlag(payload, 'encrypted_content')) active.droppableReasoningCount += 1;
      // The covering proof for a sealed compaction is a developer message the source model wrote
      // after it. Only its digests are recorded; the summary text stays out of this object.
      const marker = handoffMarkerOf(payload);
      if (marker) active.handoffMarkers.push(marker);
      // A reasoning item's own ciphertext is droppable (the issuer omits incompatible reasoning
      // itself); nested ciphertext in its content/summary parts still marks the window non-portable.
      const ciphertextScope = itemType === 'reasoning' ? withoutTopLevelFlag(payload, 'encrypted_content') : payload;
      if (containsFlag(ciphertextScope, /^opaque$/i)) active.opaque = true;
      if (containsFlag(ciphertextScope, /^(encrypted|ciphertext|encrypted_content)$/i)) active.encrypted = true;
      continue;
    }
    if (record.type === 'token_count') {
      setUsage(record, active);
      continue;
    }
    if (record.type === 'token_usage_record') {
      // Codex's durable response usage record is not the latest context estimate: its
      // thread_token_usage is cumulative. Validate ownership and shape, while context sizing
      // continues to use last_token_usage from token_count.
      const usageRecord = record.payload;
      const allowedEnvelopeKeys = new Set(['type', 'payload', 'timestamp', 'ordinal']);
      const turnId = nonempty(usageRecord?.turn_id);
      const usageSessionId = String(usageRecord?.session_id || '').toLowerCase();
      const usages = [usageRecord?.usage, usageRecord?.turn_token_usage, usageRecord?.thread_token_usage];
      if (Object.keys(record).some((key) => !allowedEnvelopeKeys.has(key))
          || typeof record.timestamp !== 'string'
          || (record.ordinal !== undefined && record.ordinal !== null
            && (!Number.isSafeInteger(record.ordinal) || record.ordinal < 0))
          || !isRecord(usageRecord)
          || Object.keys(usageRecord).some((key) => !['thread_id', 'turn_id', 'session_id', 'root_turn_id',
            'response_id', 'usage', 'turn_token_usage', 'thread_token_usage'].includes(key))
        || !lineage.has(String(usageRecord.thread_id || '').toLowerCase())
          || !(lineage.has(usageSessionId) || usageSessionIds.has(usageSessionId))
          || !turnId || !nonempty(usageRecord.root_turn_id) || !nonempty(usageRecord.response_id)
          || (active.latestContext?.id && active.latestContext.id !== turnId)
          || !usages.every(isCodexTokenUsage)) {
        return unsupported('native_token_usage_record_invalid');
      }
      continue;
    }
    if (record.type === 'inter_agent_communication_metadata') {
      // Codex 0.162.1 writes this native collaboration hint with a measured payload of exactly
      // { trigger_turn: boolean }. It carries no history content; any other shape stays refused.
      if (!isRecord(record.payload)
          || Object.keys(record.payload).some((key) => key !== 'trigger_turn')
          || typeof record.payload.trigger_turn !== 'boolean') {
        return unsupported('unsupported_native_history_record');
      }
      active.kinds.add('native-lifecycle');
      continue;
    }
    return unsupported('unsupported_native_history_record');
  }

  const completedContext = active.lastCompletedContext;
  const checkpointId = completedContext?.id || active.compactTurnId;
  const hashSet = [...new Set(active.hashes)];
  const previousSettings = {
    model: completedContext?.model || null,
    modelProvider: active.modelProvider || null,
    effort: completedContext?.effort || null,
    programVersion: active.programVersion || null,
    cyberAccessProgram: completedContext?.cyberAccessProgram || null,
    approvalPolicy: completedContext?.approvalPolicy || null,
    sandboxPolicy: completedContext?.sandboxPolicy || null,
    compactionHash: completedContext?.compactionHash || null,
  };
  const nativeCurrentPolicyStatus = !active.currentThreadSettings ? 'not-present'
    : !completedContext?.nativePolicyFingerprint || !active.currentThreadSettings.policyFingerprint ? 'unknown'
      : completedContext.nativePolicyFingerprint === active.currentThreadSettings.policyFingerprint ? 'match' : 'mismatch';
  // Coverage is proven from the readback itself -- every sealed compaction digest must have a
  // marker at or after it, and the marker covering the first one identifies the exact text.
  const encryptedCompactions = [...new Set(active.encryptedCompactions)];
  const coveredShas = new Set(active.handoffMarkers.map((marker) => marker.sha));
  const coveringMarker = active.handoffMarkers.find((marker) => marker.sha === encryptedCompactions[0]) || null;
  return {
    complete: true, sourceThreadId: threadId, generation,
    compacted: sawCompaction,
    checkpoint: checkpointId ? { kind: 'codex-last-turn', id: checkpointId } : null,
    estimate: active.estimateValid && active.estimatedTokens !== null
      ? { inputTokens: active.estimatedTokens, evidenceKind: 'codex-native-context-token-usage' } : null,
    historyKinds: [...active.kinds].sort().length ? [...active.kinds].sort() : [sawCompaction ? 'text' : 'unknown'],
    toolPairsValid: active.calls.size === active.outputs.size && [...active.calls].every((id) => active.outputs.has(id)),
    opaque: active.opaque, encrypted: active.encrypted,
    encryptedCompactions,
    handoffCovers: encryptedCompactions.every((sha) => coveredShas.has(sha)),
    handoffTextSha256: coveringMarker ? coveringMarker.textSha256 : null,
    droppableReasoningCount: active.droppableReasoningCount, compactionHashes: hashSet,
    previousSettings, nativePolicyControl: completedContext?.nativePolicyControl || null,
    nativeCurrentPolicyStatus, currentThreadSettingsModel: active.currentThreadSettings?.model || null,
    nativeProgramVersion: active.programVersion || null,
    activeRecordCount: records.length,
  };
}

// The digest of a `compaction` replacement item's ciphertext, or '' when the item is not one.
// `type` is read the same way classifyReplacement reads it, so the two can never disagree.
function sealedCompactionSha(item) {
  if (!isRecord(item) || nonempty(item.type || item.kind) !== 'compaction') return '';
  const content = item.encrypted_content;
  return typeof content === 'string' && content.length > 0 ? digest(content) : '';
}

// A copy of a `compacted` payload without the ciphertext this scanner already accounts for, so the
// record-level probe sees every OTHER encrypted value:
//  - a sealed `compaction` replacement item, which a source-written handoff can cover;
//  - a `reasoning` item's own top-level encrypted_content, droppable exactly as for a top-level
//    reasoning response_item. Codex >= 0.163 checkpoints the auto-reviewer's transcript as
//    `guardian_history` (core/src/session/guardian_checkpoint.rs @ rust-v0.163.0), and its
//    reasoning items carry their own ciphertext; nested ciphertext inside them still counts.
const CHECKPOINT_ITEM_KEYS = Object.freeze([...COMPACTION_ITEM_KEYS, 'guardian_history']);

function withoutSealedCompactionItems(payload) {
  if (typeof payload !== 'object' || payload === null) return payload;
  let copy = null;
  for (const key of CHECKPOINT_ITEM_KEYS) {
    const value = payload[key];
    if (!Array.isArray(value)) continue;
    let changed = false;
    const kept = [];
    for (const item of value) {
      if (sealedCompactionSha(item)) { changed = true; continue; }
      if (isRecord(item) && item.type === 'reasoning' && ownsTopLevelFlag(item, 'encrypted_content')) {
        changed = true;
        kept.push(withoutTopLevelFlag(item, 'encrypted_content'));
        continue;
      }
      kept.push(item);
    }
    if (!changed) continue;
    if (!copy) copy = { ...payload };
    copy[key] = kept;
  }
  return copy || payload;
}

// The covering proof: a developer message whose first content part is input_text starting at the
// handoff marker. Returns digests only -- never the summary text.
function handoffMarkerOf(payload) {
  if (!isRecord(payload) || payload.type !== 'message' || payload.role !== 'developer') return null;
  const content = payload.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (!isRecord(first) || first.type !== 'input_text' || typeof first.text !== 'string') return null;
  const match = HANDOFF_MARKER.exec(first.text);
  return match ? { sha: match[1], textSha256: digest(first.text) } : null;
}

function readCodexHistoryTransitionSnapshot({ db, ctmSessionId, sourceThreadId, processGeneration, signal, assertLive,
  maxBytes = DEFAULT_SCAN_BYTES, storageRootReceipt } = {}) {
  if (cancelled(signal)) return unsupported('transition_cancelled');
  assertLive?.();
  const sessionId = nonempty(ctmSessionId), threadId = nonempty(sourceThreadId);
  if (!db || !sessionId || !THREAD_ID.test(threadId)
      // A canonical model generation of 0 is a real source lifetime.
      // Missing / string / negative / unsafe values stay invalid -- there is no coercion here.
      || !Number.isSafeInteger(processGeneration) || processGeneration < 0) return unsupported('history_owner_request_invalid');
  const storageRoots = storageRootsForRead(storageRootReceipt);
  if (!storageRoots.length) return unsupported('history_storage_root_unavailable', { sourceThreadId: threadId });
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, MAX_SCAN_BYTES) : DEFAULT_SCAN_BYTES;
  const owner = resolveOwnedCodexRollouts(db, sessionId, threadId, storageRoots);
  if (owner.error) return unsupported(owner.error);
  if (cancelled(signal)) return unsupported('transition_cancelled');
  assertLive?.();
  const prefixes = [];
  for (const filePath of owner.files) {
    if (cancelled(signal)) return unsupported('transition_cancelled', { sourceThreadId: threadId });
    const prefix = readNativeHistoryPrefix(filePath, { expectedThreadId: threadId, maxBytes: cap, signal, assertLive, storageRoots });
    if (!prefix.ok) return unsupported(prefix.reason, { sourceThreadId: threadId });
    prefixes.push(prefix);
  }
  const ancestryDigests = prefixes.flatMap((prefix) => prefix.ancestryDigests);
  const records = prefixes.flatMap((prefix) => prefix.records);
  const lineageThreadIds = [...new Set(prefixes.flatMap((prefix) => prefix.lineageIds))];
  const contentDigest = prefixes.length === 1 ? prefixes[0].contentDigest : digest(JSON.stringify(ancestryDigests));
  const generation = digest(JSON.stringify({ ctmSessionId: sessionId, sourceThreadId: threadId, processGeneration, ancestryDigests }));
  return { ...summarizeCodexHistoryRecords(records, { threadId, generation, lineageThreadIds }), contentDigest };
}

function verifyCodexTransitionFork({ db, transitionId, expectedRevision, sessionId, sourceThreadId,
  sourceGeneration, targetGeneration, sourceCheckpointId, sourceContentDigest, targetThreadId,
  expectedHandoff, signal, assertLive, storageRootReceipt } = {}) {
  if (cancelled(signal)) return unsupported('transition_cancelled');
  assertLive?.();
  if (!db || !nonempty(transitionId) || !nonempty(sessionId) || !THREAD_ID.test(String(sourceThreadId || ''))
      || !THREAD_ID.test(String(targetThreadId || '')) || targetThreadId === sourceThreadId
      || !Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(sourceGeneration)
      || !Number.isSafeInteger(targetGeneration) || !nonempty(sourceCheckpointId)
      || !/^[a-f0-9]{64}$/.test(String(sourceContentDigest || ''))) return unsupported('fork_verification_request_invalid');
  let journal;
  try {
    journal = db.prepare(`SELECT ctm_session_id,revision,source_generation,target_generation,state,checkpoint,source_recipe_json,target_recipe_json
      FROM coding_model_transitions WHERE transition_id=?`).get(String(transitionId));
  } catch { return unsupported('fork_journal_unavailable'); }
  if (!journal || journal.ctm_session_id !== sessionId || Number(journal.revision) !== expectedRevision
      || Number(journal.source_generation) !== sourceGeneration || Number(journal.target_generation) !== targetGeneration
      || journal.state !== 'handing_off') return unsupported('fork_journal_owner_mismatch');
  let sourceRecipe, targetRecipe;
  try { sourceRecipe = JSON.parse(journal.source_recipe_json); targetRecipe = JSON.parse(journal.target_recipe_json); }
  catch { return unsupported('fork_journal_owner_mismatch'); }
  if (sourceRecipe.providerThreadId !== sourceThreadId || targetRecipe.providerThreadId !== sourceThreadId
      || targetRecipe.routeId == null || !targetRecipe.wireModelId) return unsupported('fork_journal_owner_mismatch');
  const storageRoots = storageRootsForRead(storageRootReceipt);
  if (!storageRoots.length) return unsupported('history_storage_root_unavailable');
  const source = readCodexHistoryTransitionSnapshot({ db, ctmSessionId: sessionId, sourceThreadId,
    processGeneration: sourceGeneration, signal, assertLive, storageRootReceipt });
  if (!source.complete || source.checkpoint?.id !== sourceCheckpointId
      || source.contentDigest !== sourceContentDigest) return unsupported('fork_source_readback_mismatch');
  if (cancelled(signal)) return unsupported('transition_cancelled');
  assertLive?.();
  const files = findCanonicalRolloutsByFilenameId(targetThreadId, storageRoots);
  if (files.length !== 1) return unsupported(files.length ? 'fork_target_ambiguous' : 'fork_target_not_canonical');
  const filePath = files[0];
  const targetPrefix = readNativeHistoryPrefix(filePath, { expectedThreadId: targetThreadId,
    maxBytes: MAX_SCAN_BYTES, signal, assertLive, storageRoots });
  if (!targetPrefix.ok) return unsupported(targetPrefix.reason === 'native_history_lineage_unavailable'
    ? 'fork_target_not_canonical' : 'fork_target_snapshot_incomplete', { nativeReadbackReason: targetPrefix.reason });
  if (targetPrefix.forkedFromId?.toLowerCase() !== sourceThreadId.toLowerCase()) return unsupported('fork_target_checkpoint_mismatch');
  const generation = digest(JSON.stringify({ transitionId, targetGeneration, threadId: targetThreadId,
    ancestryDigests: targetPrefix.ancestryDigests }));
  const target = summarizeCodexHistoryRecords(targetPrefix.records, { threadId: targetThreadId, generation,
    lineageThreadIds: targetPrefix.lineageIds });
  if (!target.complete || target.sourceThreadId !== targetThreadId || target.checkpoint?.id !== sourceCheckpointId) {
    return unsupported('fork_target_checkpoint_mismatch');
  }
  // A sealed compaction in the FORKED history is accepted only when the readback itself
  // proves the exact plaintext handoff that covers it. Trusting the inject call would accept a lost
  // or partial inject, so the coverage digests are compared against what the controller wrote.
  const sealedTarget = Array.isArray(target.encryptedCompactions) ? target.encryptedCompactions : [];
  if (sealedTarget.length && (target.handoffCovers !== true
      || !isRecord(expectedHandoff)
      || !/^[a-f0-9]{64}$/.test(String(expectedHandoff.compactionSha256 || ''))
      || !/^[a-f0-9]{64}$/.test(String(expectedHandoff.textSha256 || ''))
      || sealedTarget[0] !== expectedHandoff.compactionSha256
      || target.handoffTextSha256 !== expectedHandoff.textSha256)) {
    return unsupported('fork_target_handoff_missing');
  }
  if (target.opaque || target.encrypted || target.toolPairsValid !== true
      || !Array.isArray(target.historyKinds) || target.historyKinds.length === 0
      || target.historyKinds.some((kind) => !PORTABLE_HISTORY_KINDS.has(kind))) return unsupported('fork_target_history_unsafe');
  // The fork intentionally preserves the source's last completed turn. The requested target
  // model is launch metadata; its first completed target turn is verified by the controller.
  if (target.previousSettings?.model !== source.previousSettings?.model) return unsupported('fork_target_source_settings_mismatch');
  const rolloutIdentity = sessionHistory.codexRolloutFileInfo(filePath);
  const rolloutStat = transcriptSource.statTranscriptSync(filePath);
  if (!rolloutIdentity || !rolloutStat.exists || !Number.isSafeInteger(rolloutStat.size)
      || !Number.isFinite(rolloutStat.mtimeMs)) {
    return unsupported('fork_target_rollout_unavailable');
  }
  const rolloutInfo = { ...rolloutIdentity, rolloutPath: filePath,
    fileSize: rolloutStat.size, modifiedAt: new Date(Math.round(rolloutStat.mtimeMs)).toISOString(), mtimeMs: rolloutStat.mtimeMs };
  const targetSnapshot = {
    ...target,
    contentDigest: targetPrefix.contentDigest,
    rolloutInfo,
    resolved: { ctmSessionId: sessionId, agent_session_id: targetThreadId,
      provider_resume_id: targetThreadId, jsonl_path: filePath },
  };
  return { ok: true, sourceContentDigest: source.contentDigest, targetThreadId,
    targetContentDigest: targetSnapshot.contentDigest, targetSnapshot,
    receiptDigest: digest(JSON.stringify({ transitionId, expectedRevision, sourceThreadId, targetThreadId,
      sourceCheckpointId, sourceContentDigest: source.contentDigest, targetContentDigest: targetSnapshot.contentDigest,
      targetGeneration: targetSnapshot.generation })) };
}

function resolveOwnedCodexRollouts(db, sessionId, threadId, storageRoots) {
  if (!tableExists(db, 'agent_sessions')) return { error: 'history_owner_unavailable' };
  let rows;
  try { rows = db.prepare('SELECT agent_session_id, provider_resume_id, provider, jsonl_path FROM agent_sessions WHERE ctm_session_id = ?').all(sessionId); }
  catch { return { error: 'history_owner_unavailable' }; }
  const ownedRows = rows.filter((row) => String(row.provider || '').toLowerCase() === 'codex'
    && [row.agent_session_id, row.provider_resume_id].some((id) => String(id || '').trim().toLowerCase() === threadId.toLowerCase()));
  const registered = new Set(ownedRows.map((row) => String(row.jsonl_path || '').trim()).filter(Boolean).map((value) => path.resolve(value)));
  if (!registered.size) return { error: 'history_owner_thread_mismatch' };
  // The owning DB row is the authority for this logical thread. After Codex REVERT, its
  // rollout filename UUID can differ from session_meta.id, so resolving only by filename
  // loses the owned source path. The prefix reader rechecks the logical session_meta id.
  const files = [...registered].filter((file) => inCodexRoot(file, storageRoots));
  if (!files.length || files.some((file) => !inCodexRoot(file, storageRoots))) return { error: 'canonical_history_path_unavailable' };
  files.sort((a, b) => {
    const aa = sessionHistory.codexRolloutFileInfo(a)?.rolloutPrefix || '';
    const bb = sessionHistory.codexRolloutFileInfo(b)?.rolloutPrefix || '';
    return aa.localeCompare(bb) || a.localeCompare(b);
  });
  return { files };
}

function classifyReplacement(value, active) {
  if (typeof value === 'string') { active.kinds.add('text'); return ''; }
  if (!Array.isArray(value)) return 'compaction_replacement_unknown';
  for (const item of value) {
    if (typeof item === 'string') { active.kinds.add('text'); continue; }
    if (!isRecord(item)) return 'compaction_replacement_unknown';
    const type = nonempty(item.type || item.kind);
    if (type === 'text' || type === 'summary') active.kinds.add('text');
    else if (type === 'compaction') {
      // Codex 0.162.1 keeps the pre-window digest in a `compaction` item. It is a known shape,
      // but its ciphertext is the only record of earlier context, so it is never droppable.
      // The SOURCE model can write a plaintext handoff covering exactly this ciphertext, so
      // the item is tracked by digest; the coverage decision belongs to the planner.
      active.kinds.add('text');
      const sealed = sealedCompactionSha(item);
      if (sealed) {
        if (!active.encryptedCompactions.includes(sealed)) active.encryptedCompactions.push(sealed);
        continue;
      }
    }
    else if (type === 'message') {
      // Applies inside a compaction replacement too: an image-only message is native media.
      // The same content/metadata boundary holds here as on the response-item path.
      if (!portableMessageMetadata(item.internal_chat_message_metadata_passthrough, messageContentCount(item))) {
        return 'compaction_replacement_unknown';
      }
      if (portableMessageContent(item)) active.kinds.add('text');
      else if (imageOnlyNonText(item)) active.kinds.add('native-media');
      else return 'compaction_replacement_unknown';
    }
    else if (type === 'function_call' || type === 'custom_tool_call' || type === 'computer_call' || type === 'local_shell_call') {
      const id = nonempty(item.call_id || item.id);
      if (!id || active.calls.has(id)) return 'tool_call_pair_invalid';
      active.calls.add(id); active.kinds.add('tool-pair');
    } else if (TOOL_OUTPUTS.has(type)) {
      const id = nonempty(item.call_id || item.id);
      if (!id || !active.calls.has(id) || active.outputs.has(id)) return 'tool_call_pair_invalid';
      active.outputs.add(id); active.kinds.add('tool-pair');
    } else return 'compaction_replacement_unknown';
    if (containsFlag(item, /^opaque$/i)) active.opaque = true;
    if (containsFlag(item, /^(encrypted|ciphertext|encrypted_content)$/i)) active.encrypted = true;
  }
  return '';
}

function setUsage(value, active) {
  const payload = value?.payload;
  const usage = value?.info?.last_token_usage || value?.info?.usage || value?.info
    || payload?.info?.last_token_usage || payload?.info?.usage || payload?.info
    || value?.last_token_usage || value?.usage || value;
  const total = Number(usage?.total_tokens);
  active.estimatedTokens = Number.isSafeInteger(total) && total > 0 ? total : null;
  active.estimateValid = active.estimatedTokens !== null;
}

function collectHashes(record, out) {
  const visit = (value, depth = 0) => {
    if (depth > 8) return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (/^(?:comp_hash|compaction_hash)$/i.test(key) && typeof child === 'string' && child.trim()) out.push(child.trim());
      else visit(child, depth + 1);
    }
  };
  visit(record);
}

function sandboxPolicyMetadata(policy) {
  if (!isRecord(policy)) return null;
  const roots = Array.isArray(policy.writable_roots) ? policy.writable_roots.filter((value) => typeof value === 'string') : null;
  const domains = Array.isArray(policy.allowed_domains) ? policy.allowed_domains.filter((value) => typeof value === 'string') : null;
  return {
    type: nonempty(policy.type) || null,
    networkAccess: typeof policy.network_access === 'boolean' ? policy.network_access : null,
    writableRootsRevision: roots ? digest(JSON.stringify([...roots].sort())) : null,
    allowedDomainsRevision: domains ? digest(JSON.stringify([...domains].sort())) : null,
  };
}

function nativePolicyControl(policy) {
  if (!isRecord(policy)) return null;
  const type = nonempty(policy.type);
  const networkAccess = policy.network_access;
  if (type !== 'workspace-write' || typeof networkAccess !== 'boolean') return null;
  const writableRoots = policy.writable_roots ?? [];
  if (!Array.isArray(writableRoots) || writableRoots.length > 256
      || writableRoots.some((value) => typeof value !== 'string' || !path.isAbsolute(value) || value.length > 2048)) return null;
  const excludeTmpdirEnvVar = policy.exclude_tmpdir_env_var ?? false;
  const excludeSlashTmp = policy.exclude_slash_tmp ?? false;
  if (typeof excludeTmpdirEnvVar !== 'boolean' || typeof excludeSlashTmp !== 'boolean') return null;
  let allowedDomains = null;
  if (Object.hasOwn(policy, 'allowed_domains')) {
    allowedDomains = policy.allowed_domains;
    if (!Array.isArray(allowedDomains) || allowedDomains.length > 256
        || allowedDomains.some((value) => typeof value !== 'string' || !value || value.length > 253 || /[\u0000-\u0020]/.test(value))) return null;
  }
  return { type, networkAccess, writableRoots: [...writableRoots], excludeTmpdirEnvVar,
    excludeSlashTmp, allowedDomains: allowedDomains ? [...allowedDomains] : null };
}

// Key presence with the same non-empty semantics as containsFlag, restricted to the record's
// own top level (no recursion).
function ownsTopLevelFlag(value, name) {
  return isRecord(value) && Object.entries(value).some(([key, child]) => key.toLowerCase() === name
    && child !== false && child !== null && child !== '');
}

function withoutTopLevelFlag(value, name) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key.toLowerCase() !== name));
}

function containsFlag(value, pattern, depth = 0) {
  if (depth > 8) return false;
  if (Array.isArray(value)) return value.some((item) => containsFlag(item, pattern, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) => (pattern.test(key) && child !== false && child !== null && child !== '')
    || containsFlag(child, pattern, depth + 1));
}

function inspectNativeState(value) {
  let remaining = 20_000;
  let opaque = false;
  let encrypted = false;
  const visit = (node, depth) => {
    if (--remaining < 0 || depth > 64) return false;
    if (Array.isArray(node)) return node.every((child) => visit(child, depth + 1));
    if (!isRecord(node)) return true;
    for (const [key, child] of Object.entries(node)) {
      if (/^opaque$/i.test(key) && child !== false && child !== null && child !== '') opaque = true;
      if (/^(encrypted|ciphertext|encrypted_content)$/i.test(key) && child !== false && child !== null && child !== '') encrypted = true;
      if (!visit(child, depth + 1)) return false;
    }
    return true;
  };
  return { ok: visit(value, 0), opaque, encrypted };
}

function inspectCompletedItemEvent(payload, lineage) {
  const allowedKeys = new Set(['type', 'thread_id', 'turn_id', 'item', 'started_at_ms', 'completed_at_ms']);
  if (!isRecord(payload) || Object.keys(payload).some((key) => !allowedKeys.has(key))
      || payload.type !== 'item_completed' || !lineage.has(String(payload.thread_id || '').toLowerCase()) || !nonempty(payload.turn_id)
      || !Number.isSafeInteger(payload.completed_at_ms) || payload.completed_at_ms < 0
      || (payload.started_at_ms !== undefined && payload.started_at_ms !== null
        && (!Number.isSafeInteger(payload.started_at_ms) || payload.started_at_ms < 0))
      || !isRecord(payload.item) || !SAFE_COMPLETED_ITEM_TYPES.has(payload.item.type)
      || !nonempty(payload.item.id)) return { ok: false, opaque: false, encrypted: false };
  const inspection = inspectNativeState(payload.item);
  return { ok: inspection.ok, opaque: inspection.opaque, encrypted: inspection.encrypted };
}

// Exactly the field set of Codex ThreadSettingsSnapshot
// (codex-rs/protocol/src/protocol.rs:2335-2362 @ rust-v0.163.0). The fields below are the ones the
// struct requires; the rest carry a serde default (runtime_workspace_roots, disabled_plugin_ids,
// active_permission_profile) or are Option. The payload's own thread_id is Option<ThreadId>
// (protocol.rs:2329), so it is optional but must be in the lineage when present.
const THREAD_SETTINGS_REQUIRED = Object.freeze(['model', 'model_provider_id', 'approval_policy',
  'approvals_reviewer', 'permission_profile', 'cwd', 'collaboration_mode']);
const THREAD_SETTINGS_OPTIONAL = Object.freeze(['service_tier', 'active_permission_profile',
  'runtime_workspace_roots', 'reasoning_effort', 'reasoning_summary', 'personality', 'disabled_plugin_ids']);
const THREAD_SETTINGS_KEYS = new Set([...THREAD_SETTINGS_REQUIRED, ...THREAD_SETTINGS_OPTIONAL]);
const THREAD_SETTINGS_PAYLOAD_KEYS = new Set(['type', 'thread_id', 'thread_settings']);

function inspectThreadSettingsApplied(payload, lineage) {
  const settings = payload.thread_settings;
  const invalid = () => ({ ok: false, opaque: false, encrypted: false });
  if (!hasOnlyKeys(payload, THREAD_SETTINGS_PAYLOAD_KEYS)
      || payload.type !== 'thread_settings_applied'
      || (payload.thread_id !== undefined && payload.thread_id !== null
        && !lineage.has(String(payload.thread_id).toLowerCase()))
      || !isRecord(settings) || Object.keys(settings).some((key) => !THREAD_SETTINGS_KEYS.has(key))) return invalid();
  const boundedString = (value, max, pattern = null) => typeof value === 'string' && value.length > 0
    && value.length <= max && (!pattern || pattern.test(value));
  const optionalBoundedString = (value, max, pattern) => value === undefined || value === null
    || boundedString(value, max, pattern);
  const collaboration = settings.collaboration_mode;
  const collaborationSettings = collaboration?.settings;
  const permissionKeys = settings.permission_profile && isRecord(settings.permission_profile)
    ? Object.keys(settings.permission_profile) : [];
  const profileType = settings.permission_profile?.type;
  const validPermissionProfile = profileType === 'managed'
    ? permissionKeys.length === 3 && permissionKeys.includes('file_system') && permissionKeys.includes('network')
      && isRecord(settings.permission_profile.file_system) && ['enabled', 'restricted'].includes(settings.permission_profile.network)
    : profileType === 'external'
      ? permissionKeys.length === 2 && permissionKeys.includes('network') && ['enabled', 'restricted'].includes(settings.permission_profile.network)
      : profileType === 'disabled' && permissionKeys.length === 1;
  // A serde-defaulted Vec is absent in real records with an empty list; the two are the same value.
  const disabledPluginIds = settings.disabled_plugin_ids ?? [];
  const runtimeWorkspaceRoots = settings.runtime_workspace_roots;
  const activePermissionProfile = settings.active_permission_profile;
  if (!isValidOverrideModel(settings.model)
      || !boundedString(settings.model_provider_id, 128, /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      || !['never', 'on-request', 'on-failure', 'untrusted'].includes(settings.approval_policy)
      || !['user', 'auto_review', 'guardian_subagent'].includes(settings.approvals_reviewer)
      || !validPermissionProfile
      || !boundedString(settings.cwd, 4096) || !path.isAbsolute(settings.cwd)
      || !optionalBoundedString(settings.service_tier, 64, /^[a-z0-9_-]{1,64}$/)
      || !optionalBoundedString(settings.reasoning_effort, 32, /^[a-z]{1,32}$/)
      || !optionalBoundedString(settings.reasoning_summary, 32, /^[a-z]{1,32}$/)
      || !optionalBoundedString(settings.personality, 64, /^[a-z0-9_-]{1,64}$/)
      || (activePermissionProfile !== undefined && activePermissionProfile !== null
        && !isRecord(activePermissionProfile))
      || (runtimeWorkspaceRoots !== undefined && runtimeWorkspaceRoots !== null
        && (!Array.isArray(runtimeWorkspaceRoots) || runtimeWorkspaceRoots.length > 256
          || runtimeWorkspaceRoots.some((value) => !boundedString(value, 4096) || !path.isAbsolute(value))))
      || !isRecord(collaboration) || Object.keys(collaboration).some((key) => !['mode', 'settings'].includes(key))
      || !['default', 'plan'].includes(collaboration.mode)
      || !isRecord(collaborationSettings)
      || Object.keys(collaborationSettings).some((key) => !['model', 'reasoning_effort', 'developer_instructions'].includes(key))
      || !isValidOverrideModel(collaborationSettings.model)
      || !(collaborationSettings.reasoning_effort === undefined || collaborationSettings.reasoning_effort === null
        || boundedString(collaborationSettings.reasoning_effort, 128, /^[A-Za-z0-9._-]+$/))
      || !(collaborationSettings.developer_instructions === undefined || collaborationSettings.developer_instructions === null
        || boundedString(collaborationSettings.developer_instructions, 64 * 1024))
      || !Array.isArray(disabledPluginIds) || disabledPluginIds.length > 256
      || disabledPluginIds.some((value) => !boundedString(value, 256, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/))) return invalid();
  const permission = inspectNativeState(settings.permission_profile);
  const collaborationInspection = inspectNativeState(collaboration);
  const activeInspection = activePermissionProfile === undefined || activePermissionProfile === null
    ? { ok: true, opaque: false, encrypted: false } : inspectNativeState(activePermissionProfile);
  if (!permission.ok || !collaborationInspection.ok || !activeInspection.ok) return invalid();
  return { ok: true, model: settings.model, policyFingerprint: nativePolicyFingerprint(settings),
    opaque: permission.opaque || collaborationInspection.opaque || activeInspection.opaque,
    encrypted: permission.encrypted || collaborationInspection.encrypted || activeInspection.encrypted };
}

function nativePolicyFingerprint(value) {
  // An absent (serde-default) disabled_plugin_ids is the same policy as an explicit empty list.
  const disabledPluginIds = value?.disabled_plugin_ids === undefined || value?.disabled_plugin_ids === null
    ? [] : (Array.isArray(value.disabled_plugin_ids) ? value.disabled_plugin_ids : null);
  if (!isRecord(value) || !isRecord(value.permission_profile) || !nonempty(value.cwd)
      || !nonempty(value.approval_policy) || !nonempty(value.approvals_reviewer)
      || !isRecord(value.collaboration_mode) || disabledPluginIds === null) return null;
  return digest(JSON.stringify({ permissionProfile: stableValue(value.permission_profile), cwd: value.cwd,
    approvalPolicy: value.approval_policy, approvalsReviewer: value.approvals_reviewer,
    collaborationMode: { mode: value.collaboration_mode.mode,
      developerInstructions: value.collaboration_mode.settings?.developer_instructions ?? null },
    disabledPluginIds: [...disabledPluginIds].sort() }));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function isCodexTokenUsage(usage) {
  if (!isRecord(usage)) return false;
  const allowed = new Set(['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
    'output_tokens', 'reasoning_output_tokens', 'total_tokens']);
  const required = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
  return !Object.keys(usage).some((key) => !allowed.has(key))
    && required.every((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
    && (usage.cache_write_input_tokens === undefined
      || (Number.isSafeInteger(usage.cache_write_input_tokens) && usage.cache_write_input_tokens >= 0));
}

function validTaskStarted(payload) {
  const allowed = new Set(['type', 'turn_attribution', 'turn_id', 'root_turn_id', 'trace_id',
    'started_at', 'model_context_window', 'collaboration_mode_kind']);
  return payload.type === 'task_started' && hasOnlyKeys(payload, allowed)
    && !!nonempty(payload.turn_id)
    && optionalString(payload.root_turn_id) && optionalString(payload.trace_id)
    && optionalSafeInteger(payload.started_at) && optionalSafeInteger(payload.model_context_window)
    && (payload.collaboration_mode_kind === undefined
      || ['default', 'plan'].includes(payload.collaboration_mode_kind))
    && (payload.turn_attribution === undefined || payload.turn_attribution === null
      || (isRecord(payload.turn_attribution) && inspectNativeState(payload.turn_attribution).ok));
}

function validTaskComplete(payload) {
  const allowed = new Set(['type', 'root_turn_id', 'turn_id', 'last_agent_message', 'error',
    'started_at', 'completed_at', 'duration_ms', 'time_to_first_token_ms']);
  return payload.type === 'task_complete' && hasOnlyKeys(payload, allowed)
    && !!nonempty(payload.turn_id) && optionalString(payload.root_turn_id)
    && optionalString(payload.last_agent_message) && optionalSafeInteger(payload.started_at)
    && optionalSafeInteger(payload.completed_at) && optionalSafeInteger(payload.duration_ms)
    && optionalSafeInteger(payload.time_to_first_token_ms)
    && (payload.error === undefined || payload.error === null || isRecord(payload.error));
}

function validTokenCount(payload) {
  const allowed = new Set(['type', 'info', 'rate_limits']);
  if (payload.type !== 'token_count' || !hasOnlyKeys(payload, allowed)) return false;
  if (payload.info !== undefined && payload.info !== null) {
    const infoKeys = new Set(['total_token_usage', 'last_token_usage', 'model_context_window']);
    if (!isRecord(payload.info) || !hasOnlyKeys(payload.info, infoKeys)
        || !isCodexTokenUsage(payload.info.total_token_usage)
        || !isCodexTokenUsage(payload.info.last_token_usage)
        || !optionalSafeInteger(payload.info.model_context_window)) return false;
  }
  return payload.rate_limits === undefined || payload.rate_limits === null
    || (isRecord(payload.rate_limits) && inspectNativeState(payload.rate_limits).ok);
}

function validTurnAborted(payload) {
  const allowed = new Set(['type', 'root_turn_id', 'turn_id', 'reason', 'error', 'started_at', 'completed_at', 'duration_ms']);
  return payload.type === 'turn_aborted' && hasOnlyKeys(payload, allowed)
    && optionalString(payload.root_turn_id) && optionalString(payload.turn_id)
    && ['interrupted', 'replaced', 'review_ended', 'budget_limited'].includes(payload.reason)
    && optionalSafeInteger(payload.started_at) && optionalSafeInteger(payload.completed_at)
    && optionalSafeInteger(payload.duration_ms)
    && (payload.error === undefined || payload.error === null || isRecord(payload.error));
}

function hasOnlyKeys(value, allowed) {
  return isRecord(value) && !Object.keys(value).some((key) => !allowed.has(key));
}

function optionalString(value) { return value === undefined || value === null || typeof value === 'string'; }
function optionalSafeInteger(value) { return value === undefined || value === null || Number.isSafeInteger(value); }

function freshActive() {
  return { kinds: new Set(), calls: new Set(), outputs: new Set(), hashes: [], opaque: false, encrypted: false,
    droppableReasoningCount: 0, encryptedCompactions: [], handoffMarkers: [],
    latestContext: null, lastCompletedContext: null, currentThreadSettings: null, compactTurnId: '', estimatedTokens: null, estimateValid: false, programVersion: '', modelProvider: '' };
}

function resetActive(active) {
  active.kinds.clear(); active.calls.clear(); active.outputs.clear(); active.hashes.length = 0;
  active.opaque = false; active.encrypted = false; active.droppableReasoningCount = 0;
  active.encryptedCompactions.length = 0; active.handoffMarkers.length = 0;
  active.latestContext = null; active.lastCompletedContext = null;
  active.currentThreadSettings = null;
  active.compactTurnId = ''; active.estimatedTokens = null; active.estimateValid = false;
}

function inCodexRoot(filePath, storageRoots) {
  let resolved;
  try { resolved = fs.realpathSync.native(filePath); } catch { return false; }
  return storageRoots.some((root) => {
    const validated = codexPaths.resolveCodexSessionsRoot({ configuredPath: root });
    if (validated.validationStatus !== 'validated' || !validated.canonicalPath) return false;
    const relative = path.relative(validated.canonicalPath, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    // The resolver only yields regular files reached through non-symlink directory entries;
    // map the relative name onto the resolver's realpath-validated root for containment.
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  });
}

function storageRootsForRead(receipt) {
  if (receipt !== undefined && receipt !== null) {
    const validated = codexPaths.validateCodexSessionsRootReceipt(receipt);
    return validated ? [validated.canonicalPath] : [];
  }
  // Direct unit-level reader calls use their test-scoped environment. Production runtime
  // always supplies its host-captured receipt and never falls back to worker-global storage.
  return codexPaths.codexSessionSearchRoots(homeDir()).map((root) => {
    const resolved = codexPaths.resolveCodexSessionsRoot({ configuredPath: root });
    return resolved.validationStatus === 'validated' ? resolved.canonicalPath : '';
  }).filter(Boolean);
}

function portableTextOnly(value) {
  const visit = (node, depth = 0) => {
    if (depth > 8) return false;
    if (typeof node === 'string' || node == null || typeof node === 'number' || typeof node === 'boolean') return true;
    if (Array.isArray(node)) return node.every((item) => visit(item, depth + 1));
    if (!isRecord(node)) return false;
    for (const [key, child] of Object.entries(node)) {
      if (['content', 'text', 'message', 'summary'].includes(key)) {
        if (!visit(child, depth + 1)) return false;
      } else if (key === 'type' && typeof child === 'string') {
        // Codex 0.162.1 writes a collaboration message as a response item whose own type is
        // `agent_message` and whose ciphertext travels in a content part typed `encrypted_content`
        // (measured over 1036 rollouts: 6738 such items, 6396 carrying that part). Both names are
        // protocol labels, not non-text modalities; a non-empty encrypted_content is still
        // surfaced by containsFlag, and any real media key (`image_url`, `data`, ...) still refuses.
        if (!['message', 'user_message', 'agent_message', 'text', 'input_text', 'output_text',
          'refusal', 'summary', 'encrypted_content'].includes(child)) return false;
      } else if (/^(image|audio|video|file|attachment|attachments|bytes|base64|input_image|input_audio|path|uri|url|data)$/i.test(key)) {
        return false;
      } else if (['role', 'turn_id', 'turnId', 'id', 'call_id', 'timestamp', 'model', 'effort'].includes(key)) {
        continue;
      } else if (isRecord(child) || Array.isArray(child)) {
        // Metadata and protocol objects can hide non-text modalities at any depth.
        if (!visit(child, depth + 1)) return false;
      } else if (typeof child === 'string' && !['role', 'type', 'model', 'effort'].includes(key)) {
        continue;
      }
    }
    return true;
  };
  return visit(value);
}

// A message's
// `content` and its `internal_chat_message_metadata_passthrough` sidecar are two independent
// contracts. Codex 0.164.0 tags the source of every content position in
// `content_item_metadata[].provenance.type` (codex-rs/protocol/src/models/item_metadata.rs @
// rust-v0.164.0), and the recursive text check above read that label as a content modality -- which
// refused every measured 0.164.0 rollout while the catalog probe passed. Content keeps the exact
// modality rules it always had; the sidecar is validated below, and an unmeasured or malformed
// sidecar stays an explicit refusal rather than a silent accept.
//
// The tagged provenance variants, each with the exact fields the provider serializes for it. A
// provenance `type` is a source label, never a content modality, so it is deliberately NOT added to
// the `type` whitelist above.
const CONTENT_ITEM_PROVENANCE_KEYS = new Map([
  ['unknown', ['type']],
  ['developer_instructions', ['type', 'from_additional_requirements']],
  ['skills', ['type']],
  ['agents_md', ['type']],
  ['harness', ['type', 'hook']],
  ['tool', ['type', 'namespace']],
  ['user', ['type']],
]);
// The 0.164.0 sidecar: exactly these four fields across the rollouts of that version.
// Positional arrays may be missing or shorter than `content`; the missing
// positions are Unknown (the provider's own comment). Codex can also serialize `cell_id`,
// `executed_tool_calls` and `tool_calls_complete` on this struct
// (codex-rs/protocol/src/models.rs @ rust-v0.164.0); refusing those is deliberate -- this allowlist
// is the whole CTM contract, so an unmeasured field is never accepted silently.
//
// This allowlist is a FIELD-NAME and SHAPE contract only, never a value vocabulary: a
// `content_item_kinds` entry is any string, because the tagged provider type is
// `#[serde(transparent)] ContentItemKind(pub String)` (item_metadata.rs @ rust-v0.164.0) and its
// values are open dotted labels (`user.text`, `agents_md.instructions`, `hooks.additional_context`,
// `unknown`, ...). Only the array shape and its positional length are enforced here.
const MESSAGE_METADATA_KEYS = Object.freeze(['turn_id', 'create_time', 'content_item_kinds',
  'content_item_metadata']);
// The older attribution form `ContentItemMetadata::deserialize` still accepts: an entry may omit its
// provenance entirely, or carry `harness_injected` / `source_tool_namespace` in its place.
const LEGACY_METADATA_ENTRY_KEYS = Object.freeze(['provenance', 'harness_injected',
  'source_tool_namespace']);

function portableProvenance(provenance) {
  if (!isRecord(provenance)) return false;
  const allowed = typeof provenance.type === 'string' ? CONTENT_ITEM_PROVENANCE_KEYS.get(provenance.type) : null;
  if (!allowed) return false;
  if (Object.keys(provenance).some((key) => !allowed.includes(key))) return false;
  if (provenance.type === 'developer_instructions' && typeof provenance.from_additional_requirements !== 'boolean') return false;
  // `Harness { #[serde(default)] hook: bool }` (rust-v0.164.0): `#[serde(default)]` fills an ABSENT
  // field only, so an explicit null is not a boolean and refuses -- unlike the `Option<_>` fields
  // below, which do accept null as absent.
  if (provenance.type === 'harness' && provenance.hook !== undefined && typeof provenance.hook !== 'boolean') return false;
  if (provenance.type === 'tool' && !optionalString(provenance.namespace)) return false;
  return true;
}

function portableMetadataEntry(entry) {
  if (!isRecord(entry)) return false;
  if (entry.provenance !== undefined && entry.provenance !== null) {
    // A tagged provenance owns its entry: it is the labeled source of one content position.
    return Object.keys(entry).length === 1 && portableProvenance(entry.provenance);
  }
  for (const [key, value] of Object.entries(entry)) {
    if (!LEGACY_METADATA_ENTRY_KEYS.includes(key)) return false;
    if (value === undefined || value === null) continue;
    if (key === 'harness_injected' && typeof value !== 'boolean') return false;
    if (key === 'source_tool_namespace' && typeof value !== 'string') return false;
  }
  return true;
}

// A message's `internal_chat_message_metadata_passthrough` sidecar. `contentCount` is the number of
// content positions the sidecar may describe; the provider aligns both arrays with `content`.
function portableMessageMetadata(metadata, contentCount) {
  if (metadata === undefined || metadata === null) return true;
  if (!isRecord(metadata)) return false;
  if (Object.keys(metadata).some((key) => !MESSAGE_METADATA_KEYS.includes(key))) return false;
  if (!optionalString(metadata.turn_id)) return false;
  if (metadata.create_time !== undefined && metadata.create_time !== null
      && !(typeof metadata.create_time === 'number' && Number.isFinite(metadata.create_time))) return false;
  const kinds = metadata.content_item_kinds;
  if (kinds !== undefined && kinds !== null) {
    if (!Array.isArray(kinds) || kinds.length > contentCount) return false;
    if (!kinds.every((kind) => typeof kind === 'string')) return false;
  }
  const items = metadata.content_item_metadata;
  if (items !== undefined && items !== null) {
    if (!Array.isArray(items) || items.length > contentCount) return false;
    if (!items.every(portableMetadataEntry)) return false;
  }
  return true;
}

// The content half of the boundary. `value` is a message record; its metadata sidecar is validated
// by portableMessageMetadata, so a provenance `type` never reaches the content check.
function portableMessageContent(value) {
  if (!isRecord(value)) return false;
  const content = { ...value };
  delete content.internal_chat_message_metadata_passthrough;
  return portableTextOnly(content);
}

function messageContentCount(value) {
  return isRecord(value) && Array.isArray(value.content) ? value.content.length : 0;
}

// A `message` item whose content carries at least one Codex InputImage part and no other
// non-text modality. A part is an image part only when its key set is exactly type/image_url/detail;
// anything else (input_audio, file, nested media, extra keys) falls back to portableTextOnly and
// therefore refuses, exactly as before.
function imageOnlyNonText(value) {
  if (!isRecord(value) || !Array.isArray(value.content) || value.content.length === 0) return false;
  let images = 0;
  for (const part of value.content) {
    if (isInputImagePart(part)) { images += 1; continue; }
    if (!portableTextOnly(part)) return false;
  }
  return images > 0;
}

function isInputImagePart(part) {
  return isRecord(part) && part.type === 'input_image'
    && typeof part.image_url === 'string' && part.image_url.length > 0
    && Object.keys(part).every((key) => ['type', 'image_url', 'detail'].includes(key))
    && (part.detail === undefined || part.detail === null || typeof part.detail === 'string');
}

function tableExists(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); } catch { return false; }
}
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function cancelled(signal) { return !!signal?.aborted; }
function nonempty(value) { return typeof value === 'string' && value.trim() ? value.trim() : ''; }
function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function unsupported(reason, details = {}) { return { complete: false, reason, ...details }; }

const KNOWN_RESPONSE_ITEMS = new Set([
  'message', 'reasoning', 'agent_message', 'function_call', 'function_call_output', 'custom_tool_call',
  'custom_tool_call_output', 'computer_call', 'computer_call_output', 'local_shell_call',
  'local_shell_call_output',
]);

module.exports = { readCodexHistoryTransitionSnapshot, verifyCodexTransitionFork, summarizeCodexHistoryRecords, DEFAULT_SCAN_BYTES, MAX_SCAN_BYTES };
