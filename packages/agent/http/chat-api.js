'use strict';

const fs = require('fs');
const path = require('path');
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads both id forms)
const {
  BODY_LIMIT_LARGE,
  jsonResponse,
  parseLimit,
  readBody,
  send413,
} = require('./api-utils');
const {
  normalizeLocationInput,
  summarizeLocation,
} = require('../location-awareness');
const {
  inferLocationFromRequest,
} = require('../location-inference');
const { createActionMemoryPurgeAdapter } = require('../conversation/action-memory-purge-adapter');
const { createTrainingPurgeAdapter } = require('../conversation/training-purge-adapter');
const { getForegroundContract } = require('../lib/foreground-contract');
const { resolveModelFacts } = require('../lib/model-facts');
const { safeSegment } = require('../session-files');
const { agentSessionReadRoots } = require('@memda/shared/memda-sessions-dir');
const { firstUserLineTitle } = require('./first-user-title');
const transcriptSource = require('@memda/ctm/lib/transcript-source');
const { isDecideOnlyProviderType, isDecideOnlyModel } = require('../llm/decide-only');
const {
  createSseSender,
  writeSseFrame,
  SSE_INLINE_MAX_BYTES,
  CHUNKING_ENABLED,
} = require('../lib/sse-sender');

// A 404 on
// GET /conversations/:id means `conversation_sessions` was never registered for a session whose
// jsonl transcript exists and IS readable — chat.js's registration in persistUserTurn can fail
// silently. This is the durable NET: before answering 404, look
// for the session's jsonl on disk and lazily register it. Rate-limited to one attempt per id per
// process lifetime (this Set) — a session whose jsonl genuinely does not exist must keep 404ing
// on every request, not retry a directory walk every time.
const _conversation404BackfillAttempted = new Set();

function _memdaSessionJsonlCandidateIds(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return [];
  return sessionIds.sessionIdCandidates(id);
}

// Session jsonl files live under agentSessionReadRoots()/<projectSlug>/<safeSegment(id)>.jsonl
// (session-files.js resolveSessionFile) — the project slug is not known at this call site, so
// this walks the (bounded, local) session root looking for either id form's filename, exactly
// the way chat.js's own MemdaSessionRecorder would have named the file it wrote.
async function _findMemdaSessionJsonlPath(sessionId) {
  const targets = new Set(
    _memdaSessionJsonlCandidateIds(sessionId).map((id) => `${safeSegment(id)}.jsonl`),
  );
  if (targets.size === 0) return null;
  const stack = agentSessionReadRoots().reverse(); // pop() visits the current root first
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(fullPath); continue; }
      if (entry.isFile() && targets.has(transcriptSource.logicalTranscriptPath(entry.name))) return transcriptSource.logicalTranscriptPath(fullPath); // an archived log is `<id>.jsonl.zst`
    }
  }
  return null;
}

async function _lazyBackfillConversationSession(sessionId, writeBrain) {
  const id = String(sessionId || '').trim();
  if (!id || _conversation404BackfillAttempted.has(id)) return false;
  _conversation404BackfillAttempted.add(id);
  const jsonlPath = await _findMemdaSessionJsonlPath(id);
  if (!jsonlPath) return false;
  try {
    await writeBrain('createConversationSession', [{ id, title: await firstUserLineTitle(jsonlPath) }]);
    return true;
  } catch (err) {
    console.error(`[chat-api] lazy conversation session backfill failed for ${id}:`, err.message);
    return false;
  }
}

// Exposed for tests only: reset the once-per-process latch between
// isolated test cases without needing a fresh process.
function _resetConversation404BackfillLatchForTest() {
  _conversation404BackfillAttempted.clear();
}

const trainingPurgeByBrain = new WeakMap();

function _trainingPurgeAdapter(brain) {
  if (!brain || (typeof brain !== 'object' && typeof brain !== 'function')) {
    return createTrainingPurgeAdapter();
  }
  if (!trainingPurgeByBrain.has(brain)) {
    trainingPurgeByBrain.set(brain, createTrainingPurgeAdapter({
      listTrainingRuns: (options) => brain.getTrainingRuns?.(options) || [],
    }));
  }
  return trainingPurgeByBrain.get(brain);
}

function ensureChatBrain(res, brain, ensureBrainInit) {
  if (!brain || !ensureBrainInit()) {
    jsonResponse(res, { error: 'Brain module not available' }, 503);
    return false;
  }
  return true;
}

const LOCAL_PROVIDER_TYPES = new Set(['ollama', 'mlx']);
const CLOUD_KEY_ENV = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  zai: ['ZAI_API_KEY'],
};

function providerHasRuntimeAccess(provider) {
  if (!provider || provider.enabled === 0) return false;
  const type = String(provider.type || '').toLowerCase();
  if (LOCAL_PROVIDER_TYPES.has(type)) return true;
  if (provider.api_key_encrypted) return true;
  const envVars = CLOUD_KEY_ENV[type] || [];
  return envVars.some((name) => !!process.env[name]);
}

function modelQualityRank(model) {
  const haystack = `${model.display_name || model.displayName || ''} ${model.model_id || model.modelId || ''}`.toLowerCase();
  if (/sonnet|gpt-5|gemini.*pro|deepseek.*pro|kimi.*k2\.6|kimi.*k2\.5/.test(haystack)) return 0;
  if (/flash|haiku|mini|fast/.test(haystack)) return 1;
  if (/opus|ultra|max/.test(haystack)) return 2;
  return 3;
}

function buildSmartRoutingCandidates({ models = [], providers = new Map() } = {}, opts = {}) {

  const currentProvider = String(opts.currentProvider || '').toLowerCase();
  const currentModel = String(opts.currentModel || '').toLowerCase();
  const providerOrder = [currentProvider, 'openai', 'google', 'zai', 'moonshot', 'deepseek', 'anthropic', 'ollama', 'mlx']
    .filter(Boolean)
    .filter((value, idx, arr) => arr.indexOf(value) === idx);
  let providerHealth = null;
  try {
    const { default: providerAvailability } = require('../llm/provider-availability');
    providerHealth = new Map(
      providerAvailability.getConfiguredProviders().map((provider) => [provider.providerId, provider]),
    );
  } catch {}

  const candidates = [];
  for (const model of models) {
    if (!model || model.enabled === 0 || model.enabled === false) continue;
    const provider = providers.get(model.provider_id);
    if (!providerHasRuntimeAccess(provider) || isDecideOnlyProviderType(provider.type)) continue;
    // A Jev row is decide-only on ANY provider type — an
    // openrouter-style row carrying 'typesafe/jev-1.13' never becomes a
    // chat/smart-routing candidate.
    if (isDecideOnlyModel({ providerType: provider.type, modelId: model.model_id })) continue;
    const providerId = provider.id || model.provider_id;
    if (providerHealth?.get(providerId)?.status === 'unhealthy') continue;
    // Source the cost from the one resolver (route override ->
    // model_facts), not the raw registry column — a Portkey route with a
    // NULL column still ranks by its real model_facts price. +Infinity for
    // a still-unresolved NULL is unchanged (sorts last, never first).
    const facts = resolveModelFacts({ registryRow: model, modelId: model.model_id, providerId: model.provider_id });
    candidates.push({
      registryId: model.id,
      providerType: String(provider.type || model.provider_type || '').toLowerCase(),
      providerId,
      modelId: model.model_id,
      displayName: model.display_name,
      speedTier: model.speed_tier == null ? 3 : Number(model.speed_tier),
      cost: facts.cost.input == null ? Number.POSITIVE_INFINITY : Number(facts.cost.input),
    });
  }

  candidates.sort((a, b) => {
    const ap = providerOrder.indexOf(a.providerType);
    const bp = providerOrder.indexOf(b.providerType);
    const providerCmp = (ap === -1 ? 99 : ap) - (bp === -1 ? 99 : bp);
    if (providerCmp) return providerCmp;
    const qualityCmp = modelQualityRank(a) - modelQualityRank(b);
    if (qualityCmp) return qualityCmp;
    const speedCmp = a.speedTier - b.speedTier;
    if (speedCmp) return speedCmp;
    return a.cost - b.cost;
  });

  const selected = [];
  const seenProviders = new Set();
  for (const candidate of candidates) {
    if (!candidate.providerType || seenProviders.has(candidate.providerType)) continue;
    seenProviders.add(candidate.providerType);
    selected.push(candidate);
  }

  if (opts.includeAutoFirst) {
    const isCurrentModel = (candidate) => {
      if (!currentModel) return false;
      return String(candidate.modelId || '').toLowerCase() === currentModel
        || String(candidate.registryId || '').toLowerCase() === currentModel;
    };
    const sameProviderAlternative = currentProvider && currentModel
      ? candidates.find((candidate) => candidate.providerType === currentProvider && !isCurrentModel(candidate))
      : null;
    const alternatives = selected
      .filter((candidate) => !sameProviderAlternative || candidate.registryId !== sameProviderAlternative.registryId)
      .filter((candidate) => !currentProvider || candidate.providerType !== currentProvider)
      .map((candidate) => candidate.registryId)
      .filter(Boolean);
    const ordered = [
      sameProviderAlternative?.registryId,
      ...alternatives,
    ].filter(Boolean);
    return ordered.length > 0 ? [null, ...ordered.slice(0, 5)] : [];
  }

  return selected.map((candidate) => candidate.registryId).filter(Boolean).slice(0, 6);
}

async function buildSmartRoutingCandidatesFromQueryService(readBrain, opts = {}) {
  const models = await readBrain('listAllModels');
  const providerIds = [...new Set((models || []).map((model) => model?.provider_id).filter(Boolean))];
  const providers = new Map(await Promise.all(providerIds.map(async (id) => [
    id,
    await readBrain('getModelProvider', [id]),
  ])));
  return buildSmartRoutingCandidates({ models: models || [], providers }, opts);
}

function buildChatOptionsFromRequestBody(body = {}, {
  req = null,
  parsedAttachments = [],
  abortSignal = null,
} = {}) {
  const context = body.context || undefined;
  const cwd = body.cwd || context?.cwd || context?.projectPath || undefined;
  const chatSessionId = body.chatSessionId || body.chat_session_id || body.session_id || undefined;
  return {
    channel: body.channel || 'ctm',
    session_id: body.session_id || 'default',
    chatSessionId,
    ctmSessionId: body.ctmSessionId || body.ctm_session_id || context?.ctmSessionId || context?.ctm_session_id || undefined,
    agentSessionId: body.agentSessionId || body.agent_session_id || context?.agentSessionId || context?.agent_session_id || chatSessionId,
    agentMode: body.agentMode || body.agent_mode || context?.agentMode || context?.agent_mode || undefined,
    agentKind: body.agentKind || body.agent_kind || context?.agentKind || context?.agent_kind || undefined,
    taskType: body.taskType || body.task_type || context?.taskType || context?.task_type || undefined,
    jsonlPath: body.jsonlPath || body.jsonl_path || context?.jsonlPath || context?.jsonl_path || undefined,
    provider: body.provider || undefined,
    model: body.model || undefined,
    // The CTM session chip pin, honored as an exact row.
    registryId: body.model_registry_id || body.modelRegistryId || undefined,
    providerId: body.model_provider_id || body.modelProviderId || undefined,
    modelPinned: body.modelPinned === true || body.modelExplicit === true,
    allowProviderFallback: body.modelPinned === true || body.modelExplicit === true
      ? false
      : (body.allowProviderFallback === true || body.providerFallback === 'auto'),
    providerFallback: body.providerFallback || undefined,
    thinking: body.thinking || undefined,
    reasoningEffort: body.reasoningEffort || undefined,
    codeReviewMode: body.codeReviewMode || undefined,
    context,
    cwd,
    contextMessages: body.contextMessages || body.context_messages || body.historyOverride || body.history_override || undefined,
    externalActionApprovals: body.externalActionApprovals || body.external_action_approvals || undefined,
    locationRequest: req,
    allowNetworkLocationInference: require('../location-inference').networkLocationLookupEnabled(), // opt-in: MEMDA_IP_LOCATION_LOOKUP
    abortSignal,
    attachments: parsedAttachments.length ? parsedAttachments : undefined,
    // Durable branch-tree identity for the default chat: the client mints a stable
    // message id (so the optimistic bubble, the durable jsonl/db record, and the echo
    // share identity) and, for an edit-resend, the parent the new prompt is a sibling
    // under. Absent on a normal turn → the user message gets a uuid + the session head
    // as parent (linear append).
    clientMessageId: body.clientMessageId || body.client_message_id || undefined,
    parentUuid: body.parentUuid !== undefined ? body.parentUuid
      : (body.parent_uuid !== undefined ? body.parent_uuid : undefined),
    branchEdit: body.branchEdit === true || body.branch_edit === true,
    projectionRequested: body.projectionRequested === true || body.projection_requested === true,
    editOfMessageId: body.editOfMessageId || body.edit_of_message_id || body.forkedFromMessageId
      || body.forked_from_message_id || undefined,
    retryOfMessageId: body.retryOfMessageId || body.retry_of_message_id || undefined,
    contextPolicy: body.contextPolicy || body.context_policy || context?.contextPolicy || undefined,
    branchId: body.branchId || body.branch_id || context?.branchId || undefined,
    forkedFromMessageId: body.forkedFromMessageId || body.forked_from_message_id
      || context?.forkedFromMessageId || undefined,
  };
}

function handleMemdaChatApi(req, res, url, {
  brain,
  ensureBrainInit,
  readBrain = (method, args = []) => brain[method](...args),
  writeBrain = (method, args = []) => brain[method](...args),
  actionMemoryPurge = createActionMemoryPurgeAdapter(),
  trainingPurge = null,
}) {
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;
  const trainingArtifacts = trainingPurge || createTrainingPurgeAdapter({
    listTrainingRuns: (options) => readBrain('getTrainingRuns', [options]),
  });

  if (p === '/api/memda/conversations/orphans' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const data = await readBrain('listOrphanConversationSessions', [{
        live_session_ids: params.getAll('live_session_id'),
      }]);
      jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  const conversationMatch = p.match(/^\/api\/memda\/conversations\/([^/]+)$/);
  if (conversationMatch && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const sessionId = decodeURIComponent(conversationMatch[1]);
      const projectionOptions = { include_deleted: params.get('include_deleted') === '1' };
      let data = await readBrain('getConversationProjection', [sessionId, projectionOptions]);
      if (!data && await _lazyBackfillConversationSession(sessionId, writeBrain)) {
        data = await readBrain('getConversationProjection', [sessionId, projectionOptions]);
      }
      if (!data) jsonResponse(res, { error: 'Conversation session not found' }, 404);
      else jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  const projectionMatch = p.match(/^\/api\/memda\/conversations\/([^/]+)\/(activity|context|context-generations|lineage|integrity|materialization)$/);
  if (projectionMatch && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const sessionId = decodeURIComponent(projectionMatch[1]);
      const readers = {
        activity: 'listConversationActivity',
        context: 'listConversationContext',
        'context-generations': 'listConversationContextGenerations',
        lineage: 'getConversationLineage',
        integrity: 'getConversationIntegrity',
        materialization: 'getConversationMaterialization',
      };
      const data = await readBrain(readers[projectionMatch[2]], [sessionId]);
      if (data == null && projectionMatch[2] !== 'materialization') {
        jsonResponse(res, { error: 'Conversation session not found' }, 404);
      }
      else jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  const retiredItemCommand = p.match(/^\/api\/memda\/conversations\/([^/]+)\/items\/(delete|restore|erase)$/);
  if (retiredItemCommand && m === 'POST') {
    jsonResponse(res, {
      error: 'prompt_delete_contract_replaced',
      code: 'prompt_delete_contract_replaced',
      replacement: 'Delete prompt',
    }, 410);
    return true;
  }

  const conversationCommand = p.match(/^\/api\/memda\/conversations\/([^/]+)\/(fork|discard|materialize|turns\/append|revert|restore|context-generations|purge\/preflight|purge\/legacy-inventory|purge\/fence|purge\/apply|purge\/media-readiness|purge\/media-apply|purge\/media-verify|purge\/backup-inventory|purge\/backup-delete|purge\/backup-baseline|purge\/backup-verify|purge\/sanitize|purge\/verify|purge\/release)$/);
  if (conversationCommand && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    const sessionId = decodeURIComponent(conversationCommand[1]);
    const command = conversationCommand[2];
    readBody(req).then(async body => {
      try {
        let data;
        if (command === 'purge/preflight') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          const closure = await readBrain('resolvePromptFamilyClosure', [{
              sessionId,
              sourceMessageId: body.source_message_id,
            }]);
          const brainReadiness = await readBrain('getPromptPurgeReadiness');
          const actionMemory = closure?.absent
            ? { ready: true, exactEntries: 0, exactSelections: 0, unqualified: 0 }
            : await actionMemoryPurge.readiness(closure);
          const training = closure?.absent
            ? { ready: true, exactSamples: 0, unqualified: 0, malformed: 0, linkedTrainingRuns: 0 }
            : await trainingArtifacts.readiness(closure);
          data = {
            closure,
            readiness: {
              ...brainReadiness,
              ready: brainReadiness.ready === true && actionMemory.ready === true && training.ready === true,
              reason: brainReadiness.reason || actionMemory.reason || training.reason || '',
              actionMemory: {
                ready: actionMemory.ready === true,
                unqualified: Number(actionMemory.unqualified || 0),
              },
              training: {
                ready: training.ready === true,
                unqualified: Number(training.unqualified || 0),
                malformed: Number(training.malformed || 0),
                linkedTrainingRuns: Number(training.linkedTrainingRuns || 0),
              },
            },
          };
        } else if (command === 'purge/legacy-inventory') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Legacy purge migration is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await readBrain('getLegacyPromptPurgeInventory');
        } else if (command === 'purge/fence') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('fencePromptFamily', [body.closure, {
            expectedGenerations: body.expected_generations || {},
          }]);
        } else if (command === 'purge/apply') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          await actionMemoryPurge.purge(body.closure);
          await trainingArtifacts.purge(body.closure);
          data = await writeBrain('purgePromptFamily', [body.closure, {
            expectedGenerations: body.expected_generations || {},
          }]);
        } else if (command === 'purge/media-readiness') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await readBrain('getPromptMediaReadiness', [body.closure]);
        } else if (command === 'purge/media-apply') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('purgePromptMedia', [body.closure]);
        } else if (command === 'purge/media-verify') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('verifyPromptMediaAbsent', [body.closure]);
        } else if (command === 'purge/backup-inventory') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await readBrain('listPromptPurgeBackupVersions');
        } else if (command === 'purge/backup-delete') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('deletePromptPurgeBackupVersion', [body.version || {}]);
        } else if (command === 'purge/backup-baseline') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('createPromptPurgeBackupBaseline', [body.job_id || '']);
        } else if (command === 'purge/backup-verify') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('restoreAndVerifyPromptPurgeBackupAbsent', [
            body.baseline || {}, body.closure || {},
          ]);
        } else if (command === 'purge/sanitize') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          const [brainStorage, actionMemory] = await Promise.all([
            writeBrain('sanitizePromptPurgeStorage'),
            actionMemoryPurge.sanitize(),
          ]);
          data = { verified: brainStorage.verified === true && actionMemory.verified === true };
        } else if (command === 'purge/verify') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          const [brainVerification, actionMemory, training] = await Promise.all([
            readBrain('verifyPromptFamilyAbsent', [body.closure]),
            actionMemoryPurge.verify(body.closure),
            trainingArtifacts.verify(body.closure),
          ]);
          data = {
            absent: brainVerification.absent === true && actionMemory.absent === true && training.absent === true,
            hits: {
              brain: brainVerification.hits || {},
              actionMemory: actionMemory.hits || {},
              training: training.hits || {},
            },
          };
        } else if (command === 'purge/release') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, { error: 'Prompt purge is coordinated by CTM', code: 'not_materializable' }, 400);
            return;
          }
          data = await writeBrain('releasePromptFamilyFence', [body.closure]);
        } else if (command === 'turns/append') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, {
              error: 'Conversation turn bridge is reserved for CTM materialization',
              code: 'not_materializable',
            }, 400);
            return;
          }
          if (body.prompt == null || !body.source_message_id) {
            throw new Error('prompt and source_message_id are required');
          }
          const editOf = body.edit_of_source_message_id
            ? await readBrain('resolveConversationTurnBySourceMessage', [sessionId, body.edit_of_source_message_id])
            : null;
          const retryOf = body.retry_of_source_message_id
            ? await readBrain('resolveConversationTurnBySourceMessage', [sessionId, body.retry_of_source_message_id])
            : null;
          if (body.edit_of_source_message_id && !editOf) {
            const error = new Error('Edited source message has not been materialized into the canonical ledger');
            error.code = 'canonical_source_not_materialized';
            error.status = 409;
            throw error;
          }
          if (body.retry_of_source_message_id && !retryOf) {
            const error = new Error('Retried source message has not been materialized into the canonical ledger');
            error.code = 'canonical_source_not_materialized';
            error.status = 409;
            throw error;
          }
          data = await writeBrain('appendConversationTurn', [{
            session_id: sessionId,
            prompt: body.prompt,
            attachments: Array.isArray(body.attachments) ? body.attachments : [],
            source_key: `chat-message:${body.source_message_id}`,
            source_message_id: body.source_message_id,
            parent_turn_id: editOf ? (editOf.parent_turn_id || null)
              : (body.parent_turn_id !== undefined ? body.parent_turn_id : undefined),
            ...(editOf ? { edit_of_turn_id: editOf.id } : {}),
            ...(retryOf ? { retry_of_turn_id: retryOf.id } : {}),
          }]);
        } else if (command === 'materialize') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, {
              error: 'Conversation transcript materialization must be performed by CTM',
              code: 'not_materializable',
            }, 400);
            return;
          }
          if (body.session_id && String(body.session_id) !== sessionId) {
            jsonResponse(res, {
              error: 'Conversation materialization session does not match the request path',
              code: 'canonical_session_mismatch',
            }, 409);
            return;
          }
          const materialization = { ...body, session_id: sessionId };
          delete materialization.materializer;
          data = await writeBrain('materializeConversationTranscript', [materialization]);
        } else if (command === 'fork') {
          const forkMode = body.fork_mode || 'conversation_only';
          if (!['conversation_only', 'snapshot', 'worktree'].includes(forkMode)) {
            jsonResponse(res, {
              error: `Unsupported fork mode ${forkMode}`,
              code: 'unsupported_fork_mode',
            }, 400);
            return;
          }
          if (body.materializer !== 'ctm') {
            jsonResponse(res, {
              error: 'Conversation forks must be materialized by CTM',
              code: 'not_materializable',
            }, 400);
            return;
          }
          if (!body.through_turn_id && body.source_message_id) {
            const turn = await readBrain('resolveConversationTurnBySourceMessage', [sessionId, body.source_message_id]);
            body.through_turn_id = turn?.id;
          }
          if (!body.through_turn_id) throw new Error('through_turn_id is required');
          data = await writeBrain('forkConversationSession', [{
            source_session_id: sessionId,
            through_turn_id: body.through_turn_id,
            replacement_prompt: body.replacement_prompt,
            replacement_source_message_id: body.replacement_source_message_id,
            title: body.title,
            fork_mode: forkMode,
            worktree_path: body.worktree_path,
          }]);
        } else if (command === 'discard') {
          if (body.materializer !== 'ctm') {
            jsonResponse(res, {
              error: 'Conversation discard must be materialized by CTM',
              code: 'not_materializable',
            }, 400);
            return;
          }
          data = await writeBrain('discardConversationSession', [{ session_id: sessionId }]);
        } else if (command === 'revert') {
          if (!body.through_turn_id) throw new Error('through_turn_id is required');
          data = await writeBrain('revertConversationSession', [{ session_id: sessionId, through_turn_id: body.through_turn_id }]);
        } else if (command === 'restore') {
          data = await writeBrain('restoreConversationSession', [{ session_id: sessionId }]);
        } else if (command === 'context-generations') {
          data = await writeBrain('appendConversationContextGeneration', [{
            session_id: sessionId,
            reason: body.reason,
            summary: body.summary,
            messages: body.messages,
            token_count: body.token_count,
          }]);
        }
        jsonResponse(res, { data });
      } catch (e) {
        const canonicalConflict = /^canonical_(source|session)/.test(String(e.code || ''));
        const status = Number(e.status) || (canonicalConflict ? 409
          : (/required|item_type/.test(e.message) ? 400 : 500));
        jsonResponse(res, {
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
          ...(e.details !== undefined ? { details: e.details } : {}),
        }, status);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/location/status' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const stored = await readBrain('getCurrentLocation', [{ includeExpired: true }]);
      const summary = summarizeLocation(stored);
      jsonResponse(res, {
        data: {
          available: !!summary?.fresh,
          location: summary?.fresh ? summary : null,
          stale: summary && !summary.fresh ? summary : null,
        },
      });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  if (p === '/api/memda/location' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req, { maxBytes: 32 * 1024 }).then(async body => {
      try {
        const location = normalizeLocationInput(body);
        await writeBrain('setCurrentLocation', [location]);
        jsonResponse(res, { data: { ok: true, location: summarizeLocation(location) } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/location/infer' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    inferLocationFromRequest(req).then(async location => {
      await writeBrain('setCurrentLocation', [location]);
      jsonResponse(res, { data: { ok: true, location: summarizeLocation(location) } });
    }).catch(e => jsonResponse(res, { error: e.message }, 424));
    return true;
  }

  if (p === '/api/memda/location' && m === 'DELETE') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const removed = await writeBrain('clearCurrentLocation');
      jsonResponse(res, { data: { ok: true, removed } });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  if (p === '/api/memda/chat' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    const wantsStream = params.get('stream') === '1' || (req.headers.accept || '').includes('text/event-stream');
    const sendStreamEvent = wantsStream ? createSseSender(res) : null;
    readBody(req, { maxBytes: BODY_LIMIT_LARGE }).then(async body => {
      if (!body.message) {
        jsonResponse(res, { error: 'message is required' }, 400);
        return;
      }
      let requestFinished = false;
      return getForegroundContract().runDetached(async () => {
        try {
        const abortController = new AbortController();
        if (typeof res.on === 'function') {
          res.on('close', () => {
            if (!requestFinished) abortController.abort();
          });
        }
        const chatModule = require('../chat');
        // Validate + parse attachments before invoking chat. The validator
        // throws AttachmentError with .code + .status so we can surface 4xx
        // upfront instead of silently dropping or 500-ing inside chat.
        // The allowed set was later expanded to ALL_ALLOWED (image + pdf +
        // audio). Per-attachment capability is still enforced by the
        // resolver below — e.g. audio attachments will 412 if the
        // active provider lacks audio support.
        const { parseAndValidateAttachments, AttachmentError, ALL_ALLOWED, requiredCapabilities } = require('../chat/attachments');
        let parsedAttachments = [];
        try {
          parsedAttachments = parseAndValidateAttachments(body.attachments, { allowed: ALL_ALLOWED });
        } catch (e) {
          if (e instanceof AttachmentError) {
            jsonResponse(res, { error: e.message, code: e.code }, e.status || 400);
            return;
          }
          throw e;
        }

        // Capability resolution: when attachments are present, ensure the
        // active provider can serve them. If not, return 412 with the list
        // of configured alternative providers so the frontend can prompt
        // the user. The user's confirmation re-POSTs with
        // `allowAutoModelSwitch: true` plus the chosen provider/model.
        if (parsedAttachments.length > 0 && !body.allowAutoModelSwitch) {
          try {
            const { resolveCapability } = require('../chat/capability-resolver');
            const { getDefaultProviderType } = require('../llm/client');
            const { default: provAvail } = require('../llm/provider-availability');
            const currentProviderType = body.provider || getDefaultProviderType();
            const needed = requiredCapabilities(parsedAttachments);
            const configured = provAvail.getConfiguredProviders();
            const resolved = resolveCapability(needed, currentProviderType, configured);
            if (!resolved.ok) {
              if (resolved.alternatives.length > 0) {
                jsonResponse(res, {
                  error: `Current provider "${currentProviderType}" lacks required capability(ies): ${resolved.missing.join(', ')}`,
                  code: 'MODEL_CAPABILITY_MISSING',
                  needed: [...needed],
                  missing: resolved.missing,
                  currentProvider: currentProviderType,
                  alternatives: resolved.alternatives,
                }, 412);
                return;
              }
              // No alternatives — caller can't recover; surface 415.
              const providerHint = resolved.missing.includes('audio')
                ? 'OpenAI or Google Gemini'
                : (resolved.missing.includes('pdf')
                  ? 'Anthropic or Google Gemini'
                  : 'Anthropic, OpenAI, Google Gemini, or Moonshot/Kimi');
              jsonResponse(res, {
                error: `No installed provider supports capability(ies): ${resolved.missing.join(', ')}. Install ${providerHint} to use this attachment type.`,
                code: 'NO_CAPABLE_PROVIDER',
                needed: [...needed],
                missing: resolved.missing,
              }, 415);
              return;
            }
          } catch (e) {
            // Resolver bugs must not block real chat traffic — log loudly
            // but fall through to chat.chat which will throw if it can't
            // build content blocks.
            console.error('[chat-api] capability resolver error (non-blocking):', e.message);
          }
        }

        const chatOpts = buildChatOptionsFromRequestBody(body, {
          req,
          parsedAttachments,
          abortSignal: abortController.signal,
        });
        const shouldSmartFallback = !body.model && parsedAttachments.length === 0;
        if (shouldSmartFallback) {
          try {
            const { getDefaultModel, getDefaultProviderType } = require('../llm/client');
            const [storedProvider, storedModel] = await Promise.all([
              readBrain('getKv', ['memda_provider']),
              readBrain('getKv', ['memda_model']),
            ]);
            const currentProvider = body.provider
              || storedProvider
              || getDefaultProviderType();
            const currentModel = body.model
              || storedModel
              || await readBrain('getKv', ['memda_model_' + currentProvider])
              || getDefaultModel();
            const candidates = await buildSmartRoutingCandidatesFromQueryService(readBrain, {
              currentProvider,
              currentModel,
              includeAutoFirst: true,
            });
            if (candidates.length > 1) {
              chatOpts.model_candidates = candidates;
              chatOpts._reason = 'auto_tier';
            }
          } catch (e) {
            console.error('[chat-api] smart fallback candidate build failed:', e.message);
          }
        }
        if (wantsStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          });
          const { chatWithFallback } = require('../chat-fallback');
          const call = chatOpts.model_candidates
            ? chatWithFallback(chatModule.chat, body.message, { ...chatOpts, onProgress: sendStreamEvent })
            : chatModule.chat(body.message, { ...chatOpts, onProgress: sendStreamEvent });
          const result = await call;
          requestFinished = true;
          sendStreamEvent({ type: 'done', reply: result.reply, data: result });
          await sendStreamEvent.end();
        } else {
          try { require('../compat').recordCompatUsage('chat_json_mode'); } catch {}
          const { chatWithFallback } = require('../chat-fallback');
          const result = chatOpts.model_candidates
            ? await chatWithFallback(chatModule.chat, body.message, chatOpts)
            : await chatModule.chat(body.message, chatOpts);
          requestFinished = true;
          jsonResponse(res, { data: result });
        }
        } catch (err) {
        requestFinished = true;
        const isUserCancelled = err?.code === 'MEMDA_CANCELLED'
          || err?.message === 'Cancelled'
          || (err?.name === 'AbortError' && abortController.signal.aborted);
        if (isUserCancelled) {
          if (wantsStream) {
            sendStreamEvent({ type: 'cancelled', code: 'MEMDA_CANCELLED' });
            await sendStreamEvent.end();
          } else {
            jsonResponse(res, { error: 'Cancelled', code: 'MEMDA_CANCELLED' }, 499);
          }
          return;
        }
        try { require('../telemetry').trackError('chat-api', err); } catch {}
        // ALWAYS classify the failure into a clear, human message naming the
        // provider/model — e.g. "AI provider network error: Anthropic (claude-opus-4-8):
        // Memda could not reach the provider endpoint…" or "AI model unavailable: …" —
        // instead of leaking a raw, cryptic "fetch failed". classifyProviderError handles
        // any error shape; when the error wasn't decorated deeper in the stack (the path
        // that leaked "fetch failed"), pass the request's provider/model so the message
        // can still name them.
        let providerPayload;
        try {
          const providerErrorMod = require('../llm/provider-error');
          if (err && err.providerError) {
            providerPayload = providerErrorMod.toApiPayload(err); // already carries the resolved provider/model
          } else {
            let defaultProviderType;
            try { defaultProviderType = require('../llm/client').getDefaultProviderType(); } catch {}
            providerPayload = providerErrorMod.toApiPayload(err, {
              provider: body.provider || defaultProviderType || undefined,
              model: body.model || undefined,
            });
          }
        } catch {
          providerPayload = { error: 'AI provider error', message: err.message, code: 'AI_PROVIDER_ERROR' };
        }
        if (wantsStream) {
          sendStreamEvent({
            type: 'error',
            error: providerPayload.message || err.message,
            ...providerPayload,
          });
          await sendStreamEvent.end();
        } else {
          const status = providerPayload?.providerError?.status || err.status || 500;
          jsonResponse(res, providerPayload, status);
        }
        }
      });
    }).catch(e => {
      try { require('../telemetry').trackError('chat-api-outer', e); } catch {}
      if (e.code === 'BODY_TOO_LARGE') {
        if (wantsStream && res.headersSent) {
          sendStreamEvent({ type: 'error', error: e.message, code: 'BODY_TOO_LARGE' });
          sendStreamEvent.end();
        } else {
          send413(res, e);
        }
        return;
      }
      if (wantsStream) {
        sendStreamEvent({ type: 'error', error: e.message });
        sendStreamEvent.end();
      } else {
        jsonResponse(res, { error: e.message }, 400);
      }
    });
    return true;
  }

  // Chat threads. A thread IS a conversation —
  // chat_threads.id === chat_messages.session_id — so these are thin wrappers
  // over brain/chat-thread-store.js, the single writer of chat_threads.
  if (p === '/api/memda/chat/threads' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const includeArchived = params.get('include_archived') === '1';
      const limit = parseLimit(params, 200);
      const threads = await readBrain('listChatThreads', [{ includeArchived, limit }]);
      jsonResponse(res, { threads });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  if (p === '/api/memda/chat/threads' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      try {
        // Only 'chat' is client-creatable — home/review/job/slack threads
        // are minted by their owners (the live path in brain.js), never by an
        // arbitrary client body.
        const kind = body.kind == null ? 'chat' : String(body.kind);
        if (kind !== 'chat') {
          jsonResponse(res, { error: 'only chat threads can be created' }, 400);
          return;
        }
        const thread = await writeBrain('createChatThread', [{
          title: body.title == null ? null : body.title,
          kind,
          ref: body.ref == null ? null : body.ref,
        }]);
        jsonResponse(res, { thread });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  const chatThreadMatch = p.match(/^\/api\/memda\/chat\/threads\/([^/]+)$/);
  if (chatThreadMatch && m === 'PATCH') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      const id = decodeURIComponent(chatThreadMatch[1]);
      const patch = {};
      if ('title' in body) patch.title = body.title;
      if ('pinned' in body) patch.pinned = body.pinned;
      if ('archived' in body) patch.archived = body.archived;
      try {
        const thread = await writeBrain('updateChatThread', [id, patch]);
        if (!thread) { jsonResponse(res, { error: 'Chat thread not found' }, 404); return; }
        jsonResponse(res, { thread });
      } catch (e) {
        // Home may be renamed but never archived — the store throws
        // `chat_thread_home_immutable` and the wire answer is 409.
        if (e.code === 'chat_thread_home_immutable' || /cannot be archived/.test(e.message || '')) {
          jsonResponse(res, { error: e.message }, 409);
          return;
        }
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/chat/history' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      // A thread is an explicit conversation id — no silent 'default'
      // fallback, so a reader that forgot the id is told, not served Home.
      const rawSessionId = params.get('session_id');
      if (rawSessionId == null || rawSessionId === '') {
        jsonResponse(res, { error: 'session_id required' }, 400);
        return;
      }
      const sessionId = rawSessionId;
      const limit = parseLimit(params, 100);
      const data = await readBrain('listChatMessagesWithParts', [{ session_id: sessionId, limit }]);
      jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  if (p === '/api/memda/chat/delete' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      try {
        await writeBrain('deleteChatMessages', [{
          session_id: body.session_id || 'default',
          user_content: body.user_content,
          assistant_content: body.assistant_content,
        }]);
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/chat/clear' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      try {
        await writeBrain('clearChatSession', [body.session_id || 'default']);
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/chat/insert' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      try {
        await writeBrain('insertChatMessage', [{
          role: body.role,
          content: body.content,
          session_id: body.session_id || 'default',
          channel: body.channel || 'ctm',
        }]);
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // Branch state is tree-only now: the conversation tree is rebuilt from the
  // chat_messages parent_uuid edges, so the ONLY persisted branch state is the
  // head-leaf pointer (KV memda_session_head:<sid>). No index blob.
  if (p === '/api/memda/chat/branches' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    const sid = params.get('session_id') || 'default';
    (async () => { try {
      let headUuid = '';
      let headFrozen = false;
      try { headUuid = await readBrain('getKv', ['memda_session_head:' + sid]) || ''; } catch (_) { /* best-effort */ }
      // The "stop here" marker set by an explicit delete; absent (falsy) on legacy heads.
      try { headFrozen = await readBrain('getKv', ['memda_session_head_frozen:' + sid]) === '1'; } catch (_) { /* best-effort */ }
      jsonResponse(res, { data: { head_uuid: headUuid, head_frozen: headFrozen } });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  if (p === '/api/memda/chat/branch-state' && m === 'POST') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    readBody(req).then(async body => {
      try {
        if (typeof body.head_uuid === 'string') {
          try { await writeBrain('setKv', ['memda_session_head:' + (body.session_id || 'default'), body.head_uuid]); } catch (_) { /* best-effort */ }
        }
        // Persist the explicit-delete "stop here" marker alongside the head so a frozen
        // delete-view survives reload (and clears the instant the head moves forward).
        if (typeof body.head_frozen !== 'undefined') {
          try { await writeBrain('setKv', ['memda_session_head_frozen:' + (body.session_id || 'default'), body.head_frozen ? '1' : '']); } catch (_) { /* best-effort */ }
        }
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => {
      if (e && e.code === 'BODY_TOO_LARGE') { send413(res, e); return; }
      jsonResponse(res, { error: e.message }, 400);
    });
    return true;
  }

  // Composer dictation's only server call. Moved here from
  // http/listening-api.js when the Listening product was deleted; the
  // post-processor itself is lib/dictation-refine.js. `{text, lang?,
  // context?}` -> `{text}`; empty/whitespace text is echoed back with NO model
  // call, and an LLM failure degrades to the raw text rather than erroring.
  if (p === '/api/memda/dictation/refine' && m === 'POST') {
    readBody(req).then(async body => {
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) {
        jsonResponse(res, { text: text });
        return;
      }
      try {
        const { refine } = require('../lib/dictation-refine');
        const result = await refine(text, body.lang, body.context);
        jsonResponse(res, { text: result && typeof result.refined === 'string' ? result.refined : text });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => {
      if (e && e.code === 'BODY_TOO_LARGE') { send413(res, e); return; }
      jsonResponse(res, { error: e.message }, 400);
    });
    return true;
  }

  if (p === '/api/memda/chat/search' && m === 'GET') {
    if (!ensureChatBrain(res, brain, ensureBrainInit)) return true;
    (async () => { try {
      const q = params.get('q') || '';
      const limit = parseLimit(params, 50);
      const data = await readBrain('searchChatMessages', [{ query: q, limit }]);
      jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    } })();
    return true;
  }

  return false;
}

module.exports = {
  handleMemdaChatApi,
  buildChatOptionsFromRequestBody,
  buildSmartRoutingCandidates,
  providerHasRuntimeAccess,
  // SSE frame chunking — exported for direct unit/integration testing
  // of the writer half of the wire protocol implemented by the reader in
  // packages/ctm/lib/memda-client.js.
  createSseSender,
  writeSseFrame,
  SSE_INLINE_MAX_BYTES,
  CHUNKING_ENABLED,
  // Lazy 404 backfill — exported for direct unit testing.
  _findMemdaSessionJsonlPath,
  _memdaSessionJsonlCandidateIds, // both-brand jsonl candidate ids (packages/shared/session-id.js), for unit tests
  _firstUserLineTitle: firstUserLineTitle,
  _lazyBackfillConversationSession,
  _resetConversation404BackfillLatchForTest,
};
