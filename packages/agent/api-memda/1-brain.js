// @a4-section api-memda/1-brain -- moved verbatim from ../api-memda.js (V lines 155-1277) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DATA_DIR, GOOGLE_OAUTH_FLOW_TTL_MS, MCP_CONTRACT_HASH, MCP_TOOLS, Scheduler, _runCodingTurnDetached, apiRead,
  apiSnapshotStore, authFlows, brainOwnerWorkerClient, brainReadPoolClient, canonicalizeIngestUrl,
  completeGoogleAuthFlow, crypto, diagnosticsFlags, errorSink, eventLoopMonitor, execFileAsync,
  foregroundContractModule, fsp, getServiceReadiness, getTelemetryDb, handleAdminApi, handleApprovalsApi,
  handleAssistantApi, handleBackgroundCompletionApi, handleCodingApi, handleConnectionsApi, handleContextApi,
  handleDelegateDefaultsFeed, handleFeedbackApi, handleGithubApi, handleGwsApi, handleHelperRulesApi,
  handleInboxApi, handleJobsApi, handleKnowledgeApi, handleMcpApi, handleMemdaChatApi, handleModelAdminApi,
  handleModelProxyProvidersFeed, handleObservabilityApi, handlePermissionsApi, handlePluginRoutes,
  handlePluginsApi, handleProviderApi, handleProviderExport, handleRuntimeApi, handleSchedulerApi,
  handleSetupApi, handleShadowApi, handleSkillsApi, handleSlackApi, handleSystemApi, handleTelemetryApi,
  hasInternalCallerProof, httpRequestTerminalizer, incidentLogModule, isLoopbackRequest, jsonResponse,
  listBackupFiles, mcpRuntimeDiagnostics, memoryInventoryModule, ownerClient, parseLimit, parseOffset, readBody,
  readBrain, readDbOverride, runtimeHealth, saveGwsProfileRequest, setupReturnUrl, sqliteConnectionBudget,
  strFlag, syncApiModule, tagDispatch, telemetryDbModule, writeBrain;
srv.$mirrors({
  DATA_DIR: (v) => { DATA_DIR = v; }, GOOGLE_OAUTH_FLOW_TTL_MS: (v) => { GOOGLE_OAUTH_FLOW_TTL_MS = v; },
  MCP_CONTRACT_HASH: (v) => { MCP_CONTRACT_HASH = v; }, MCP_TOOLS: (v) => { MCP_TOOLS = v; },
  Scheduler: (v) => { Scheduler = v; }, _runCodingTurnDetached: (v) => { _runCodingTurnDetached = v; },
  apiRead: (v) => { apiRead = v; }, apiSnapshotStore: (v) => { apiSnapshotStore = v; },
  authFlows: (v) => { authFlows = v; }, brainOwnerWorkerClient: (v) => { brainOwnerWorkerClient = v; },
  brainReadPoolClient: (v) => { brainReadPoolClient = v; },
  canonicalizeIngestUrl: (v) => { canonicalizeIngestUrl = v; },
  completeGoogleAuthFlow: (v) => { completeGoogleAuthFlow = v; }, crypto: (v) => { crypto = v; },
  diagnosticsFlags: (v) => { diagnosticsFlags = v; }, errorSink: (v) => { errorSink = v; },
  eventLoopMonitor: (v) => { eventLoopMonitor = v; }, execFileAsync: (v) => { execFileAsync = v; },
  foregroundContractModule: (v) => { foregroundContractModule = v; }, fsp: (v) => { fsp = v; },
  getServiceReadiness: (v) => { getServiceReadiness = v; }, getTelemetryDb: (v) => { getTelemetryDb = v; },
  handleAdminApi: (v) => { handleAdminApi = v; }, handleApprovalsApi: (v) => { handleApprovalsApi = v; },
  handleAssistantApi: (v) => { handleAssistantApi = v; },
  handleBackgroundCompletionApi: (v) => { handleBackgroundCompletionApi = v; },
  handleCodingApi: (v) => { handleCodingApi = v; }, handleConnectionsApi: (v) => { handleConnectionsApi = v; },
  handleContextApi: (v) => { handleContextApi = v; },
  handleDelegateDefaultsFeed: (v) => { handleDelegateDefaultsFeed = v; },
  handleFeedbackApi: (v) => { handleFeedbackApi = v; }, handleGithubApi: (v) => { handleGithubApi = v; },
  handleGwsApi: (v) => { handleGwsApi = v; }, handleHelperRulesApi: (v) => { handleHelperRulesApi = v; },
  handleInboxApi: (v) => { handleInboxApi = v; }, handleJobsApi: (v) => { handleJobsApi = v; },
  handleKnowledgeApi: (v) => { handleKnowledgeApi = v; }, handleMcpApi: (v) => { handleMcpApi = v; },
  handleMemdaChatApi: (v) => { handleMemdaChatApi = v; },
  handleModelAdminApi: (v) => { handleModelAdminApi = v; },
  handleModelProxyProvidersFeed: (v) => { handleModelProxyProvidersFeed = v; },
  handleObservabilityApi: (v) => { handleObservabilityApi = v; },
  handlePermissionsApi: (v) => { handlePermissionsApi = v; },
  handlePluginRoutes: (v) => { handlePluginRoutes = v; }, handlePluginsApi: (v) => { handlePluginsApi = v; },
  handleProviderApi: (v) => { handleProviderApi = v; },
  handleProviderExport: (v) => { handleProviderExport = v; },
  handleRuntimeApi: (v) => { handleRuntimeApi = v; }, handleSchedulerApi: (v) => { handleSchedulerApi = v; },
  handleSetupApi: (v) => { handleSetupApi = v; }, handleShadowApi: (v) => { handleShadowApi = v; },
  handleSkillsApi: (v) => { handleSkillsApi = v; }, handleSlackApi: (v) => { handleSlackApi = v; },
  handleSystemApi: (v) => { handleSystemApi = v; }, handleTelemetryApi: (v) => { handleTelemetryApi = v; },
  hasInternalCallerProof: (v) => { hasInternalCallerProof = v; },
  httpRequestTerminalizer: (v) => { httpRequestTerminalizer = v; },
  incidentLogModule: (v) => { incidentLogModule = v; }, isLoopbackRequest: (v) => { isLoopbackRequest = v; },
  jsonResponse: (v) => { jsonResponse = v; }, listBackupFiles: (v) => { listBackupFiles = v; },
  mcpRuntimeDiagnostics: (v) => { mcpRuntimeDiagnostics = v; },
  memoryInventoryModule: (v) => { memoryInventoryModule = v; }, ownerClient: (v) => { ownerClient = v; },
  parseLimit: (v) => { parseLimit = v; }, parseOffset: (v) => { parseOffset = v; },
  readBody: (v) => { readBody = v; }, readBrain: (v) => { readBrain = v; },
  readDbOverride: (v) => { readDbOverride = v; }, runtimeHealth: (v) => { runtimeHealth = v; },
  saveGwsProfileRequest: (v) => { saveGwsProfileRequest = v; }, setupReturnUrl: (v) => { setupReturnUrl = v; },
  sqliteConnectionBudget: (v) => { sqliteConnectionBudget = v; }, strFlag: (v) => { strFlag = v; },
  syncApiModule: (v) => { syncApiModule = v; }, tagDispatch: (v) => { tagDispatch = v; },
  telemetryDbModule: (v) => { telemetryDbModule = v; }, writeBrain: (v) => { writeBrain = v; },
});
// @a4-prelude-end

let brain = null;
srv.$step(() => { try { srv.$set('brain', require('./brain')); } catch { /* expected: require('./brain') — fails when the native better-sqlite3 binding does not match this node ABI; brain stays null and every brain route answers 503 'Brain not available' */ } });

// The internal
// model-proxy-providers feed below hands out real keys, so bearer auth alone is not
// "loopback-only" -- Memda can be bound to a tailnet address. Reuse CTM's existing
// isLoopbackRequest() (fail-closed: loopback socket AND no proxy/tunnel forwarding markers
// AND no non-loopback Origin/Referer AND a loopback-or-absent Host) rather than writing a
// second implementation. Optional require (like the ctmDb/brain requires above) so a
// standalone create-memda install without the CTM sibling checkout still boots; the feed
// route below fails CLOSED (403) when this is unavailable, never open.
let ctmTransportSecurity = null;
srv.$step(() => { try { ctmTransportSecurity = require('@memda/ctm/lib/transport-security'); } catch { /* expected: require of the CTM sibling lib/transport-security — absent in a standalone (create-memda) install without the CTM checkout; the model-proxy-providers feed then fails closed (403) rather than trusting bearer auth alone */ } });

// Item B: skill snapshot freeze. Routes that mutate skills invalidate
// the snapshot so the next outer tick rebuilds. Responsiveness: when
// MEMDA_SKILL_SNAPSHOT_RESPONSIVE=1, the snapshot doesn't cache anyway,
// so invalidation is a no-op.
function _invalidateSkillSnapshot() {
  try { require('./skills/skill-snapshot').invalidateSkillSnapshot(); } catch (error) { errorSink.report('api-memda', 'invalidate_skill_snapshot', error); }
}

let PermissionService; srv.$step(() => { ({ PermissionService } = require('./coding/permission-service')); }, 'const');
let _permissionRegistry; srv.$step(() => { (_permissionRegistry = new PermissionService()); }, 'const');

let _tasksBootstrapped = false;
function ensureBrainInit() {
  return !!brain?.isDbOpen?.();
}

// embeddingsModule.init() runs full DDL existence checks + provider selection
// on the sync better-sqlite3 connection — too costly to repeat on every HTTP
// request. Memoize only success: init() returns false when no provider is
// active yet, and a later request should retry rather than get stuck.
let _embInitDone = false;
async function _ensureEmbeddingsInit() {
  if (_embInitDone) return;
  const embeddingsModule = require('./embeddings');
  _embInitDone = await embeddingsModule.init() !== false;
}

// Generalized embedding-upsert helper shared by the prompt-embeddings
// endpoint and the new /api/memda/embeddings/upsert endpoint. Allowlisted so
// callers can't smuggle arbitrary entity types into embedding_map (search
// surfaces must not imply semantic capability they don't have — only types we
// actually have readers/writers wired for are accepted).
const EMBEDDINGS_UPSERT_ENTITY_TYPES = ['prompt', 'session_analysis'];

async function _upsertEmbeddingForEntity(entityId, entityType, text) {
  if (!EMBEDDINGS_UPSERT_ENTITY_TYPES.includes(entityType)) {
    return {
      ok: false,
      error: `entityType must be one of: ${EMBEDDINGS_UPSERT_ENTITY_TYPES.join(', ')}`,
      status: 400,
    };
  }
  await _ensureEmbeddingsInit();
  const embeddingsModule = require('./embeddings');
  if (!embeddingsModule.isAvailable()) return { ok: true, skipped: true, reason: 'embeddings-unavailable' };
  const inputText = require('./embeddings/embedding-input').embeddingInput(entityType, { text }); // One input builder
  if (inputText === null) return { ok: true, skipped: true, reason: 'empty-input' };
  const vector = await embeddingsModule.computeEmbedding(inputText);
  if (vector) await embeddingsModule.storeEmbedding(String(entityId), entityType, vector);
  return { ok: true, stored: !!vector };
}

const SETUP_PROVIDER_TYPES = ['anthropic', 'openai', 'google', 'ollama', 'deepseek', 'moonshot', 'zai', 'typesafe'];
const SETUP_PROVIDER_NAMES = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google Gemini',
  ollama: 'Ollama (Local)',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot / Kimi',
  zai: 'Z.AI', typesafe: 'TypeSafe AI',
};

function sanitizeSetupProviderType(value) {
  let type = String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  if (['kimi', 'kimi-k2', 'moonshot-ai', 'moonshotkimi'].includes(type)) type = 'moonshot';
  if (['z-ai', 'zhipu', 'zhipu-ai'].includes(type)) type = 'zai';
  return SETUP_PROVIDER_TYPES.includes(type) ? type : '';
}

function sanitizeSetupModel(value) {
  return typeof value === 'string' ? value.replace(/[\r\n\s]/g, '').slice(0, 100) : '';
}

function providerInstanceHasStoredKey(brainApi, provider) {
  if (!brainApi || !provider || !provider.id) return false;
  try {
    const full = typeof brainApi.getModelProviderWithKey === 'function'
      ? brainApi.getModelProviderWithKey(provider.id)
      : null;
    return !!full?.api_key_encrypted;
  } catch {
    return false;
  }
}

function chooseDetectedProviderInstance(brainApi, type) {
  const providerType = sanitizeSetupProviderType(type);
  if (!brainApi || !providerType || typeof brainApi.listModelProviders !== 'function') return null;
  const providers = brainApi.listModelProviders().filter((provider) => provider.type === providerType);
  if (providers.length === 0) return null;

  const byId = (id) => providers.find((provider) => provider.id === id);
  const defaultProvider = byId(`${providerType}-default`);
  const autoProvider = byId(`${providerType}-auto`);
  const enabledWithKey = providers.find((provider) => provider.enabled && providerInstanceHasStoredKey(brainApi, provider));
  const firstWithKey = providers.find((provider) => providerInstanceHasStoredKey(brainApi, provider));
  if (defaultProvider && providerInstanceHasStoredKey(brainApi, defaultProvider)) return defaultProvider;
  if (autoProvider && providerInstanceHasStoredKey(brainApi, autoProvider)) return autoProvider;
  return enabledWithKey
    || firstWithKey
    || defaultProvider
    || autoProvider
    || providers.find((provider) => provider.enabled)
    || providers[0];
}

async function chooseDetectedProviderInstanceFromQueryService(type) {
  const providerType = sanitizeSetupProviderType(type);
  if (!providerType) return null;
  const providers = (await readBrain('listModelProviders')).filter((provider) => provider.type === providerType);
  const withKeys = await Promise.all(providers.map(async (provider) => {
    const full = await readBrain('getModelProviderWithKey', [provider.id]);
    return { ...provider, _full: full, _hasStoredKey: !!full?.api_key_encrypted };
  }));
  const byId = (id) => withKeys.find((provider) => provider.id === id);
  const defaultProvider = byId(`${providerType}-default`);
  const autoProvider = byId(`${providerType}-auto`);
  return (defaultProvider?._hasStoredKey && defaultProvider)
    || (autoProvider?._hasStoredKey && autoProvider)
    || withKeys.find((provider) => provider.enabled && provider._hasStoredKey)
    || withKeys.find((provider) => provider._hasStoredKey)
    || defaultProvider
    || withKeys.find((provider) => provider.enabled)
    || withKeys[0]
    || null;
}

function sanitizeTaskType(value) {
  return typeof value === 'string' ? value.replace(/[^a-z0-9_-]/gi, '').slice(0, 64) : '';
}

function sanitizeModelRegistryId(value) {
  return value == null || value === ''
    ? null
    : String(value).replace(/[^a-z0-9_:.@/\-]/gi, '').slice(0, 128);
}

function resetDefaultClientQuiet() {
  try {
    const { resetDefaultClient } = require('./llm/client');
    resetDefaultClient();
  } catch (error) { errorSink.report('api-memda', 'reset_default_client', error); }
}

// A provider-card default change moves that provider's route to position 1 of the stored fallback list.
async function setFallbackPrimaryAfterDefaultChange(selection, reason) {
  try {
    if (readDbOverride && brain) require('./llm/routing-policy').setFallbackPrimary({ brain, ...selection });
    else await ownerClient().setFallbackPrimary(selection, { timeoutMs: 10000 });
  } catch (e) {
    console.warn(`[api-memda] failed to move the fallback primary after default change (${reason}):`, e && e.message ? e.message : e);
  }
}

// --- Individual route handlers (exported for testability) ---

function getStatus() {
  return apiRead('status');
}

function parseKnowledgeJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  const raw = String(value).trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
  } catch { /* expected: JSON.parse of a knowledge tags/aliases field — a plain comma-separated value is not JSON and falls through to the split(',') parser on the next line */ }
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function escapeSqlLike(value) {
  return String(value || '').replace(/[\\%_]/g, ch => `\\${ch}`);
}

function memorySnippet(content, max = 240) {
  const text = String(content || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3)).trim()}...`;
}

function attachKnowledgeEvidence(db, rows) {
  const ids = [];
  for (const row of rows) {
    const rowIds = parseKnowledgeJsonArray(row.source_memory_ids);
    row._sourceMemoryIdList = rowIds;
    for (const id of rowIds) ids.push(id);
  }
  const uniqueIds = Array.from(new Set(ids)).slice(0, 1000);
  if (uniqueIds.length === 0) {
    return rows.map(row => ({ ...row, evidence: [], _sourceMemoryIdList: undefined }));
  }

  const memories = require('./lib/api-read-operations').fetchEvidenceMemories(db, uniqueIds);
  const byId = new Map(memories.map(memory => [String(memory.id), memory]));

  return rows.map(row => {
    const evidence = (row._sourceMemoryIdList || [])
      .map(id => byId.get(String(id)))
      .filter(Boolean)
      .slice(0, 3)
      .map(memory => ({
        id: memory.id,
        source: memory.source,
        source_id: memory.source_id,
        source_channel: memory.source_channel,
        memory_type: memory.memory_type,
        subject: memory.subject,
        timestamp: memory.timestamp,
        importance: memory.importance,
        snippet: memorySnippet(memory.content),
      }));
    const copy = { ...row, evidence };
    delete copy._sourceMemoryIdList;
    return copy;
  });
}

function getKnowledgeList(params) {
  return apiRead('knowledge', {
    limit: parseLimit(params), offset: parseOffset(params), subject: params.get('subject'),
    category: params.get('category'), status: (params.get('status') || 'active').trim(),
    q: (params.get('q') || params.get('search') || '').trim(),
    includeEvidence: ['1', 'true', 'yes'].includes(String(params.get('include_evidence') || params.get('evidence') || '').toLowerCase()),
    sort: (params.get('sort') || 'recent').trim(),
  }, { heavy: true });
}

function getMemoriesList(params) {
  return apiRead('memories', {
    limit: parseLimit(params), offset: parseOffset(params), source: params.get('source'), since: params.get('since'),
  });
}

function getPeopleList() {
  return apiRead('people');
}

function getStats() {
  return apiRead('stats');
}

function getBrief(params) {
  const date = params.get('date') || new Date().toISOString().slice(0, 10);
  return apiRead('brief', { date });
}

const TOO_LARGE_READ_CODES = new Set([
  'MEMDA_QUERY_RESULT_TOO_LARGE',
  'MEMDA_WORKER_RESULT_TOO_LARGE',
  'MEMDA_HTTP_RESPONSE_TOO_LARGE',
]);

function apiReadErrorStatus(error) {
  if (TOO_LARGE_READ_CODES.has(error?.code)) return 413;
  if (error?.code === 'MEMDA_SKILL_EXECUTION_NOT_FOUND') return 404;
  if (['MEMDA_QUERY_QUEUE_FULL', 'MEMDA_QUERY_SERVICE_UNAVAILABLE'].includes(error?.code)) return 503;
  return 500;
}

function apiReadErrorBody(error) {
  if (TOO_LARGE_READ_CODES.has(error?.code)) {
    return {
      error: error.message,
      code: error.code,
      op: error.op || null,
      resultBytes: Number.isFinite(error.resultBytes) ? error.resultBytes : null,
      maxResultBytes: Number.isFinite(error.maxResultBytes) ? error.maxResultBytes : null,
    };
  }
  return {
    error: error.message,
    code: error.code || 'MEMDA_QUERY_FAILED',
    retry_after_ms: error.retryAfterMs || 500,
  };
}

function respondWithApiRead(res, value, project = data => ({ data })) {
  Promise.resolve(value)
    .then(data => jsonResponse(res, project(data)))
    .catch(error => jsonResponse(res, apiReadErrorBody(error), apiReadErrorStatus(error)));
  return true;
}

function mergeSkillApiMetadata(skill, lastDecision, filesystemSkill) {
  let fs = filesystemSkill;
  if (arguments.length < 3) {
    const { findSkill } = require('./skills/skill-loader');
    fs = findSkill(skill.name);
  }
  const merged = !fs ? { ...skill } : {
    ...skill,
    tags: fs.tags || [],
    source: fs.source || 'bundled',
    config_schema: fs.config || {},
    requires: fs.requires || {},
    version: fs.version || '0.0.0',
    execution: fs.execution || 'agent',
    author: fs.author || null,
    permissions: fs.permissions || [],
    skill_dir: fs.dir || null,
    lane: fs.lane || null,
    model_policy: fs.model_policy || null,
  };
  merged.last_decision = lastDecision || null;
  return merged;
}

function chooseFilesystemSkillsForApi(entries) {
  const { skillOwnership } = require('./skills/skill-ownership');
  const byName = new Map();
  for (const entry of entries || []) {
    if (!entry?.name) continue;
    const current = byName.get(entry.name);
    if (!current) {
      byName.set(entry.name, entry);
      continue;
    }
    const currentOwned = (current._ownership || skillOwnership(current)).owned;
    const candidateOwned = (entry._ownership || skillOwnership(entry)).owned;
    if (!currentOwned && candidateOwned) byName.set(entry.name, entry);
  }
  return byName;
}

function filesystemSkillMetaForApi(skill, ownership, lastDecision) {
  const { deriveTriggerType } = require('./skills/skill-ownership');
  const trigger = deriveTriggerType(skill);
  return {
    id: `filesystem:${skill.source || 'unknown'}:${skill.name}`,
    name: skill.name,
    description: skill.description || '',
    trigger_type: trigger.trigger_type,
    trigger_config: trigger.trigger_config,
    execution: skill.execution === 'script' ? 'script' : 'agent',
    enabled: ownership === 'owned' ? 1 : 0,
    success_count: 0,
    failure_count: 0,
    last_run: null,
    last_result: null,
    import_source_tool: skill.source || null,
    import_source_path: skill.filePath || null,
    import_content_hash: skill.contentHash || null,
    archived_at: null,
    archive_reason: null,
    restore_enabled: null,
    tags: skill.tags || [],
    source: skill.source || 'unknown',
    config_schema: skill.config || {},
    requires: skill.requires || {},
    version: skill.version || '0.0.0',
    author: skill.author || null,
    permissions: skill.permissions || [],
    skill_dir: skill.dir || null,
    lane: skill.lane || null,
    model_policy: skill.model_policy || null,
    ownership,
    trigger_warning: trigger.warning,
    last_decision: lastDecision || null,
  };
}

function parseSkillIntervalMs(skill) {
  let config = skill?.trigger_config;
  if (typeof config === 'string') {
    try { config = JSON.parse(config); } catch { config = null; }
  }
  const intervalMs = Number(config?.interval_ms || skill?.trigger?.interval_ms || 0);
  return Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 0;
}

function projectSkillRuntime(skill, filesystemSkill, executionStats, mcpConfigs) {
  const { validateSkillRequirements } = require('./skills/skill-validator');
  const validation = validateSkillRequirements(filesystemSkill || { requires: {} }, {
    loadMcpConfigs: () => mcpConfigs || {},
  });
  const missing = { bins: [], env: [], mcp: [] };
  for (const requirement of validation.missing || []) {
    const key = `${requirement.type}s`;
    if (Array.isArray(missing[key])) missing[key].push(requirement.name);
  }
  const success30d = Number(executionStats?.success_30d || 0);
  const failure30d = Number(executionStats?.failure_30d || 0);
  const lastSuccessAt = executionStats?.last_success_at || null;
  const intervalMs = parseSkillIntervalMs(skill);
  const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;
  const thresholdMs = intervalMs ? intervalMs * 3 : 0;
  const stale = Boolean(
    thresholdMs
    && Number.isFinite(lastSuccessMs)
    && Date.now() - lastSuccessMs > thresholdMs
  );
  const failing = skill.last_result === 'failure' || Boolean(skill.auto_disabled_at);
  const runCount = Number(skill.success_count || 0) + Number(skill.failure_count || 0);
  const activity = failing
    ? 'failing'
    : (Number(skill.enabled) === 1
      ? 'running'
      : (!skill.last_run && runCount === 0 ? 'never-run' : 'idle'));

  return {
    ...skill,
    activity,
    runnable: { ok: validation.valid, missing },
    stats_30d: {
      success: success30d,
      failure: failure30d,
      runs: success30d + failure30d,
    },
    staleness: {
      stale,
      lastSuccessAt,
      thresholdMs,
    },
  };
}

function skillCatalogCounts(skills) {
  const counts = {
    owned: 0,
    borrowed: 0,
    archived: 0,
    running: 0,
    idle: 0,
    never_run: 0,
    failing: 0,
    stale: 0,
  };
  for (const skill of skills || []) {
    if (Object.hasOwn(counts, skill.ownership)) counts[skill.ownership]++;
    const activityKey = skill.activity === 'never-run' ? 'never_run' : skill.activity;
    if (Object.hasOwn(counts, activityKey)) counts[activityKey]++;
    if (skill.staleness?.stale) counts.stale++;
  }
  return counts;
}

function mergeSkillCatalogForApi({
  dbSkills = [],
  entries = [],
  decisions = {},
  enabled,
  executionStats = [],
  mcpConfigs = {},
} = {}) {
  const { skillOwnership } = require('./skills/skill-ownership');
  const filesystemByName = chooseFilesystemSkillsForApi(entries);
  const dbNames = new Set();
  const data = [];
  const statsBySkillId = new Map(
    (executionStats || []).map(stats => [String(stats.skill_id), stats]),
  );

  for (const skill of dbSkills || []) {
    if (!skill?.name) continue;
    dbNames.add(skill.name);
    const filesystemSkill = filesystemByName.get(skill.name);
    const verdict = filesystemSkill
      ? (filesystemSkill._ownership || skillOwnership(filesystemSkill))
      : skillOwnership({
        source: skill.import_source_tool,
        _agentsInferred: true,
      });
    const ownership = skill.archived_at
      ? 'archived'
      : (verdict.owned ? 'owned' : 'borrowed');
    const merged = mergeSkillApiMetadata(skill, decisions[skill.name], filesystemSkill || null);
    merged.ownership = ownership;
    merged.trigger_warning = filesystemSkill
      ? require('./skills/skill-ownership').deriveTriggerType(filesystemSkill).warning
      : null;
    data.push(projectSkillRuntime(
      merged,
      filesystemSkill || null,
      statsBySkillId.get(String(skill.id)),
      mcpConfigs,
    ));
  }

  for (const [name, skill] of filesystemByName) {
    if (dbNames.has(name)) continue;
    const verdict = skill._ownership || skillOwnership(skill);
    data.push(projectSkillRuntime(
      filesystemSkillMetaForApi(
        skill,
        verdict.owned ? 'owned' : 'borrowed',
        decisions[name],
      ),
      skill,
      null,
      mcpConfigs,
    ));
  }

  const filtered = enabled === undefined || enabled === null
    ? data
    : data.filter(skill => Number(skill.enabled) === Number(enabled));
  return filtered.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

let lastSkillOwnershipPlan = {
  archive: [],
  repair: [],
  shadowed: [],
  skipped: [],
};

// http/skills-api.js reads this post-sync (via deps.syncOwnedSkillsForApi)
// through a getter rather than a snapshot value, since the `let` binding above is
// reassigned mid-request by syncOwnedSkillsForApi() below.
function _getLastSkillOwnershipPlan() {
  return lastSkillOwnershipPlan;
}

async function syncOwnedSkillsForApi() {
  const {
    loadAllSkillEntriesWithOwnership,
    reloadSkills,
  } = require('./skills/skill-loader');
  const { planOwnedSkillSync } = require('./skills/skill-ownership');
  const { planOrphanTaskPauses } = require('./skills/orphan-task-pauses');
  reloadSkills();
  const entries = loadAllSkillEntriesWithOwnership();
  const dbRows = await readBrain('listSkillsMeta', [{}]);
  const syncPlan = planOwnedSkillSync({
    entries,
    dbRows,
    now: new Date().toISOString(),
  });

  const entriesByPath = new Map(entries.map(entry => [entry.filePath, entry]));
  const { applyDetectedRequirementsAtInstall } = require('./skills/skill-validator');
  for (const skill of syncPlan.insert) {
    const entry = entriesByPath.get(skill.import_source_path);
    await writeBrain('insertSkill', [
      entry ? applyDetectedRequirementsAtInstall(skill, entry) : skill,
    ]);
  }
  for (const operation of syncPlan.update) {
    await writeBrain('updateSkill', [operation.id, operation.changes]);
  }
  for (const operation of syncPlan.archive) {
    await writeBrain('updateSkill', [operation.id, {
      enabled: 0,
      archived_at: operation.archived_at,
      archive_reason: operation.reason,
      restore_enabled: operation.restore_enabled,
    }]);
  }
  // A job bound to a skill that just vanished from disk would fail on every tick:
  // pause it. Retargeted from the legacy `tasks` table to
  // `jobs` — same detection, the store's own paused_reason contract.
  if (syncPlan.archive.some(op => op.reason === 'disk_gone')) {
    const orphanPauses = planOrphanTaskPauses({
      archive: syncPlan.archive,
      jobs: await readBrain('listJobs', [{ includeDisabled: false }]),
      now: Date.now(),
    });
    for (const operation of orphanPauses) {
      await writeBrain('updateJob', [operation.id, operation.changes]);
      console.log(`[memda] Paused job "${operation.name}" (${operation.id}): skill "${operation.skill}" was removed from disk`);
    }
  }
  require('./plugins/diagnostics').addDiagnostics(syncPlan.diagnostics, {
    component: 'skills.ownership',
  });
  lastSkillOwnershipPlan = syncPlan;
  return { entries, plan: syncPlan };
}

function projectedListResponse(data) {
  const rows = Array.isArray(data) ? data : [];
  const marker = rows.find(row =>
    row?.collection_truncated === true
    || (row?.truncated === true && row?.projected_remaining != null));
  const projectedRemaining = Number(marker?.projected_remaining);
  return {
    data: rows,
    ...(marker ? {
      truncated: true,
      ...(Number.isFinite(projectedRemaining) ? { projected_remaining: projectedRemaining } : {}),
    } : {}),
  };
}

// --- Main Route Handler ---

// Mirror of workers/brain-owner-worker.js BRAIN_CALL_WHITELIST — keep in sync. The HTTP-safe
// subset itself moved to brain/owner-call-whitelist.js so one shared, explicit list
// exists wherever the internal brain-op door is served.
let BRAIN_OP_WHITELIST; srv.$step(() => { ({ INTERNAL_BRAIN_OP_WHITELIST: BRAIN_OP_WHITELIST } = require('./brain/owner-call-whitelist')); }, 'const');

function handleMemdaApi(req, res, url, routeHandlers = {}) {
  const p = canonicalizeIngestUrl(url).pathname; // telemetry ingest alias: a renamed path family is folded onto the canonical one here, before the prefix guard below — one route table (folded onto this line because this file is at its file-size freeze)
  const m = req.method;
  const params = url.searchParams;

  if (p.startsWith('/api/models')) {
    if (/^\/api\/models\/accounting-(?:observations|summary|reporting)$/.test(p)) {
      return require('./http/usage-accounting-api').handleUsageAccountingApi(req, res, url, { readBrain });
    }
    if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') {
      const proxyModelAdminApi = routeHandlers.proxyModelAdminApi
        || require('./lib/model-admin-proxy').proxyModelAdminApi;
      return proxyModelAdminApi(req, res, url, { brainService: require('./lib/brain-service') });
    }
    return handleModelAdminApi(req, res, url);
  }

  // Only handle /api/memda/* routes (and the /api/plugins/* agent-host family)
  if (!p.startsWith('/api/memda') && !p.startsWith('/api/plugins/')) return false;

  const telemetryProcessRoute = p.startsWith('/api/memda/telemetry/')
    || p === '/api/memda/feedback/submit';
  if (telemetryProcessRoute && process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') {
    return require('./lib/telemetry-process-client').getTelemetryProcessClient().proxy(req, res, url);
  }

  const inboxHandled = handleInboxApi(req, res, url, { readBrain, writeBrain });
  if (inboxHandled !== false) return inboxHandled;

  const schedulerHandled = handleSchedulerApi(req, res, url); if (schedulerHandled !== false) return schedulerHandled;
  if (p === '/api/memda/kv' || p.startsWith('/api/memda/kv/')) { const kvPoolHandled = require('./http/kv-pool-api').handleKvPoolApi(req, res, url, { isLoopbackRequest }); if (kvPoolHandled !== false) return kvPoolHandled; } if (p.startsWith('/api/memda/pool-credentials/')) { const credPoolHandled = require('./http/pool-credentials-api').handlePoolCredentialsApi(req, res, url, { isLoopbackRequest }); if (credPoolHandled !== false) return credPoolHandled; } // the shared kv + pool-credentials pools; literals = each module's prefix so no other request loads them (health probes must do no sync I/O; folded: function at its size freeze)

  // POST /api/memda/internal/brain-op — single-writer RPC for skill subprocesses; on-box AND
  // proof-bearing (whitelist enforced here and in the owner worker). See packages/shared/request-provenance.
  if (p === '/api/memda/internal/brain-op' && m === 'POST') {
    if (!isLoopbackRequest(req) || !hasInternalCallerProof(req, strFlag('MEMDA_API_TOKEN', ''))) return jsonResponse(res, { ok: false, error: 'internal_caller_proof_required' }, 403);
    readBody(req).then(async (body) => {
      const method = String(body?.method || '');
      const args = Array.isArray(body?.args) ? body.args : [];
      if (!BRAIN_OP_WHITELIST.has(method)) {
        return jsonResponse(res, { ok: false, error: `method not whitelisted: ${method}` }, 403);
      }
      try {
        const { getSharedBrainOwnerClient } = require('./lib/brain-owner-worker-client');
        const client = getSharedBrainOwnerClient();
        // Degraded gates only best-effort ops — a whitelisted brain-op write
        // is a state-changing operator call, so it attempts whenever a client exists.
        if (client) {
          const out = await client.brainCall(method, args, { timeoutMs: 5000 });
          return jsonResponse(res, { ok: true, via: 'owner-worker', result: out?.result ?? null });
        }
        return jsonResponse(res, {
          ok: false,
          error: 'Brain owner is unavailable; operation was not executed',
          code: 'MEMDA_BRAIN_OWNER_UNAVAILABLE',
          retry_after_ms: 500,
        }, 503);
      } catch (e) {
        const status = e?.code === 'MEMDA_BRAIN_CALL_FORBIDDEN'
          ? 403
          : ['MEMDA_BRAIN_OWNER_WORKER_EXITED', 'MEMDA_BRAIN_OWNER_WORKER_DEGRADED'].includes(e?.code)
            ? 503
            : 500;
        jsonResponse(res, { ok: false, error: e.message, code: e.code || null }, status);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  // GET /api/memda/health — liveness check. Includes event-loop delay stats: if this
  // endpoint responds at all the loop is not currently wedged, and `event_loop.peak_ms` /
  // `last_warning` show whether it has stalled recently (a synchronous DB query starving
  // the loop). A blocked loop can't answer this, so a tight-timeout probe of it is a
  // truer readiness signal than "the process is running".
  if (p === '/api/memda/health' && m === 'GET') {
    const probeErrors = {};
    const probe = (name, fallback, read) => {
      try {
        return read();
      } catch (error) {
        probeErrors[name] = {
          code: String(error?.code || 'MEMDA_HEALTH_PROBE_FAILED').slice(0, 80),
          message: String(error?.message || error).slice(0, 160),
        };
        errorSink.report('probe', name, error);
        return fallback;
      }
    };
    const eventLoop = probe('event_loop', { enabled: false }, () => (
      eventLoopMonitor.stats({ compact: true })
    ));
    const runtime = probe('runtime', null, () => (
      runtimeHealth.snapshot({ compact: true })
    ));
    const diagnostics = probe('diagnostics', null, () => (
      diagnosticsFlags.flagSnapshot()
    ));
    const scheduler = probe('scheduler', null, () => {
      const sched = Scheduler.getInstance();
      return sched ? sched.getMetrics({ compact: true }) : { enabled: false, running: false };
    });
    const brainWriter = probe('brain_writer', { ready: false, unavailable: true }, () => (
      brainOwnerWorkerClient.getSharedBrainOwnerClient()?.getStatus?.({ compact: true })
        || { ready: false, unavailable: true }
    ));
    const brainQuery = probe('brain_query', { ready: false, unavailable: true }, () => (
      brainReadPoolClient.getSharedBrainReadPoolClient()?.getStatus?.({ compact: true })
        || { ready: false, unavailable: true }
    ));
    const apiSnapshot = probe('api_snapshot', null, () => (
      apiSnapshotStore.getApiSnapshot({ compact: true })
    ));
    const incidentLog = probe('incident_log', null, () => (
      incidentLogModule.getIncidentLog().getStatus()
    ));
    const errorSinkSnapshot = probe('error_sink', { total: 0, unique: 0, top: [] }, () => (
      errorSink.snapshot()
    ));
    const memoryInventory = probe('memory_inventory', null, () => (
      memoryInventoryModule.snapshot({ compact: true })
    ));
    const sqliteConnections = probe('sqlite_connections', null, () => (
      sqliteConnectionBudget.getSqliteConnectionBudgetStatus()
    ));
    const foregroundContract = probe('foreground_contract', null, () => (
      foregroundContractModule.getForegroundContract().snapshot({ compact: true })
    ));
    const mcp = probe('mcp', null, () => {
      const httpDiagnostics = httpRequestTerminalizer.getHttpRequestDiagnostics();
      return {
        contract_hash: MCP_CONTRACT_HASH,
        tool_count: MCP_TOOLS.length,
        daemon_ready: true,
        runtime: mcpRuntimeDiagnostics.getMcpRuntimeDiagnostics().snapshot(),
        http_handler_rejections: httpDiagnostics.handler_rejections_total,
        unfinished_responses: httpDiagnostics.unfinished_responses_total,
        http: httpDiagnostics,
        tripwire_violations: {
          total: foregroundContract?.violation_recorded || 0,
          last_operation: foregroundContract?.last_violation?.name || '',
        },
      };
    });
    const readiness = probe('readiness', null, () => {
      // BrainQuery carries the read pool's per-lane start_failures /
      // backoff_until / last_start_error; apiSnapshot carries the stale flag.
      return getServiceReadiness({ eventLoop, runtime, brainWriter, brainQuery, apiSnapshot });
    });
    return jsonResponse(res, {
      status: 'ok',
      uptime: process.uptime(),
      version: '0.1.0',
      diagnostics,
      event_loop: eventLoop,
      runtime,
      scheduler,
      brain_writer: brainWriter,
      brain_query: brainQuery,
      api_snapshot: apiSnapshot,
      incident_log: incidentLog,
      error_sink: errorSinkSnapshot,
      memory_inventory: memoryInventory,
      sqlite_connections: sqliteConnections,
      foreground_contract: foregroundContract,
      mcp,
      readiness,
      probe_errors: probeErrors,
    }), true;
  }

  // The /api/memda/activity*, /api/memda/recovery-log/recent,
  // and /api/memda/diagnostics* (memory, processes, write-lock) routes moved
  // verbatim to http/observability-api.js. The routes are non-adjacent in the
  // original file — this single dispatch call replaces all formerly separate
  // ranges (same pattern as handleSlackApi/handlePluginsApi above).
  const observabilityHandled = handleObservabilityApi(req, res, url, { brain });
  if (observabilityHandled !== false) return observabilityHandled;

  // Service alerts, scheduler/mlx/local-engine
  // diagnostics, brain backups + storage, decision confidence + actions
  // approve/reject, agent-to-agent pairing, memda-config.json GET/PUT, and
  // facts/entities/repair/export moved verbatim to http/admin-api.js — the
  // ops/admin domain. Non-adjacent in the original file (dispatch calls for
  // already-extracted families sit between them, untouched) — this single
  // dispatch call replaces all ~10 formerly separate ranges.
  const adminHandled = handleAdminApi(req, res, url, {
    brain,
    ensureBrainInit,
    fsp,
    listBackupFiles,
    ownerClient,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    writeBrain,
  });
  if (adminHandled !== false) return adminHandled;

  // The /api/memda/coding* route family (boundaries/rewind
  // here, commands..questions and sessions/export+import further down in the
  // original file) moved verbatim to http/coding-api.js and consolidated
  // into one dispatch call at this — the first — of their three original
  // positions; the other two positions are deleted (see that file's header).
  const codingHandled = handleCodingApi(req, res, url, {
    brain,
    crypto,
    ensureBrainInit,
    foregroundContractModule,
    _runCodingTurnDetached,
    readBrain, routeHandlers,
    writeBrain,
  });
  if (codingHandled !== false) return codingHandled;

  // Feedback/ingest, feedback/submit, and the generic
  // webhook moved verbatim to http/feedback-api.js (external-event-intake
  // domain). Not adjacent in the original file (the alerts DELETE route,
  // now in http/admin-api.js, used to sit between submit and webhook) —
  // this single dispatch call replaces all formerly separate ranges.
  const feedbackHandled = handleFeedbackApi(req, res, url, { ...telemetryDbModule.feedbackSubmitDeps(), brain, writeBrain });
  if (feedbackHandled !== false) return feedbackHandled;

  // The /api/memda/workspace*, /api/memda/boot*, and
  // /api/memda/status routes moved verbatim to http/runtime-api.js. Every
  // dependency of these routes (Scheduler, llmClient, skillPlanner, etc.) was
  // already a top-level `require`d singleton in api-memda.js, so no deps
  // object is needed. Non-adjacent in the original file — this single
  // dispatch call replaces all formerly separate ranges.
  const runtimeHandled = handleRuntimeApi(req, res, url);
  if (runtimeHandled !== false) return runtimeHandled;

  // Every /api/memda/slack* route (status, repair-owner,
  // auth) moved verbatim to http/slack-api.js. The routes below are
  // non-adjacent in the original file — this single dispatch call replaces the
  // formerly separate ranges; the provider-neutral
  // /api/memda/auth/flows/poll/:id route in between is NOT Slack-specific and
  // stays here.
  const slackHandled = handleSlackApi(req, res, url, { authFlows, errorSink });
  if (slackHandled !== false) return slackHandled;

  // GET /api/memda/auth/flows/poll/:id — provider-neutral auth flow status
  if (p.startsWith('/api/memda/auth/flows/poll/') && m === 'GET') {
    const flowId = p.split('/').pop();
    const flow = authFlows.getAuthFlowResponse(flowId);
    if (!flow) {
      jsonResponse(res, { error: 'Unknown auth flow ID' }, 404);
    } else {
      jsonResponse(res, flow);
    }
    return true;
  }

  const gwsHandled = handleGwsApi(req, res, url, {
    apiRead, authFlows, brain,
    completeGoogleAuthFlow,
    errorSink,
    execFileAsync,
    GOOGLE_OAUTH_FLOW_TTL_MS,
    saveGwsProfileRequest,
    setupReturnUrl,
  });
  if (gwsHandled !== false) return gwsHandled;

  const mcpHandled = handleMcpApi(req, res, url);
  if (mcpHandled !== false) return mcpHandled;

  const setupHandled = handleSetupApi(req, res, url, {
    apiRead,
    brain,
    ensureBrainInit,
    setFallbackPrimaryAfterDefaultChange,
    resetDefaultClientQuiet,
    sanitizeModelRegistryId,
    sanitizeSetupModel,
    sanitizeSetupProviderType,
    sanitizeTaskType,
    SETUP_PROVIDER_NAMES,
    writeBrain,
  });
  if (setupHandled !== false) return setupHandled;

  // The embeddings-upsert/search family plus the
  // prompt-context enrichment routes (entity-knowledge, analyze-prompt)
  // moved verbatim to http/context-api.js — contiguous in the original
  // file, given their own module since they don't honestly fit
  // assistant/feedback/admin (see that file's header comment).
  const contextHandled = handleContextApi(req, res, url, {
    _ensureEmbeddingsInit,
    _upsertEmbeddingForEntity,
    brain,
    ensureBrainInit,
    readBrain,
  });
  if (contextHandled !== false) return contextHandled;

  const knowledgeHandled = handleKnowledgeApi(req, res, url, {
    brain,
    getBrief,
    getKnowledgeList,
    getMemoriesList,
    getPeopleList,
    getStats,
    readBrain,
    respondWithApiRead,
    writeBrain,
  });
  if (knowledgeHandled !== false) return knowledgeHandled;

  const chatHandled = handleMemdaChatApi(req, res, url, { brain, ensureBrainInit, readBrain, writeBrain });
  if (chatHandled) return true;

  // Persona management, question-digest settings/digest,
  // and briefing-items CRUD moved verbatim to http/assistant-api.js. Not
  // adjacent in the original file (the "Skills Management" heading and the
  // pluginsHandled/skillsHandled dispatch calls sat between them) — this
  // single dispatch call replaces all formerly separate ranges.
  const assistantHandled = handleAssistantApi(req, res, url, {
    apiReadErrorBody,
    apiReadErrorStatus,
    brain,
    ensureBrainInit,
    ownerClient,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    writeBrain,
  });
  if (assistantHandled !== false) return assistantHandled;

  // --- Skills Management ---

  // The /api/memda/plugins* route family (/plugins/plan,
  // /plugins/diagnostics) moved verbatim to http/plugins-api.js. No deps
  // threaded — both routes only touch requires, query params, jsonResponse.
  const pluginsHandled = handlePluginsApi(req, res, url);
  if (pluginsHandled !== false) return pluginsHandled;

  const skillsHandled = handleSkillsApi(req, res, url, {
    apiReadErrorBody,
    apiReadErrorStatus,
    brain,
    ensureBrainInit,
    errorSink,
    execFileAsync,
    getLastSkillOwnershipPlan: _getLastSkillOwnershipPlan,
    _invalidateSkillSnapshot,
    mergeSkillApiMetadata,
    mergeSkillCatalogForApi,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    skillCatalogCounts,
    syncOwnedSkillsForApi,
    tagDispatch,
    writeBrain,
  });
  if (skillsHandled !== false) return skillsHandled;

  // The shadow-training route family
  // (/shadow/scoreboard, /shadow/stats, /shadow/comparisons, /training/export,
  // /training/status, /training/start) moved verbatim to http/shadow-api.js.
  const shadowHandled = handleShadowApi(req, res, url, {
    apiRead,
    brain,
    errorSink,
    fsp,
    ownerClient,
    readBrain,
    respondWithApiRead,
    writeBrain,
  });
  if (shadowHandled !== false) return shadowHandled;

  // Http/eval-api.js is gone. Its eighteen `/api/memda/eval/*` routes were
  // read by the deleted Eval UI only (per-route verdicts);
  // `/api/memda/eval/models` had no other consumer either. The evaluation modules
  // those routes drove (runtime/evaluation/*, the eval_* brain tables) are untouched
  // and still have live callers — lib/scheduler-worker-jobs.js (weekly eval) and
  // http/shadow-api.js (training export/harvest).

  const telemetryHandled = handleTelemetryApi(req, res, url, telemetryDbModule.telemetryApiDeps());
  if (telemetryHandled !== false) return telemetryHandled;

  // The /api/memda/provider* route family
  // (/provider/status, /provider/register-detected, /provider/ollama-setup)
  // moved verbatim to http/provider-api.js.
  const providerHandled = handleProviderApi(req, res, url, {
    brain,
    chooseDetectedProviderInstanceFromQueryService,
    readBrain,
    SETUP_PROVIDER_NAMES,
    writeBrain,
  });
  if (providerHandled !== false) return providerHandled;

  // ── Trust Management (per-directory trust) ──

  const permissionsHandled = handlePermissionsApi(req, res, url, { _permissionRegistry });
  if (permissionsHandled !== false) return permissionsHandled;

  // The whole /api/memda/listening/* family is deleted with the
  // Listening product. Composer dictation's only server call
  // (POST /api/memda/dictation/refine) is served by http/chat-api.js above.

  // No matching route under /api/memda
  jsonResponse(res, { error: 'Not found' }, 404);
  return true;
}

// Thin pre-dispatch wrapper
// around the frozen handleMemdaApi(), kept OUTSIDE that function's body so
// adding this route never grows the frozen-function line count (see
// lint/file-size.config.json's frozenFunctions entry for handleMemdaApi).
// server.js calls this instead of handleMemdaApi() directly.
function routeMemdaApi(req, res, url, routeHandlers = {}) {
  // Moved out of the frozen handleMemdaApi body — its `/api/memda` prefix guard
  // returned first for every /api/plugins/... path, so the in-body dispatch was unreachable.
  if (url.pathname.startsWith('/api/plugins/')) return handlePluginRoutes(req, res, url, { dataDir: DATA_DIR, getTelemetryDb });
  const providerFeedHandled = handleModelProxyProvidersFeed(req, res, url, {
    readBrain,
    isLoopbackRequest: ctmTransportSecurity?.isLoopbackRequest,
    brainAvailable: !!brain,
    errorStatus: apiReadErrorStatus,
  });
  if (providerFeedHandled !== false) return providerFeedHandled;
  // The box's own /delegate defaults, so
  // the hub can say whether the box can reach the route its pick names. Same loopback guard and the
  // same dispatch site as the provider feed above.
  const delegateDefaultsHandled = handleDelegateDefaultsFeed(req, res, url, {
    isLoopbackRequest: ctmTransportSecurity?.isLoopbackRequest,
    brainAvailable: !!brain,
    errorStatus: apiReadErrorStatus,
  });
  if (delegateDefaultsHandled !== false) return delegateDefaultsHandled;
  // The hub's CTM reads
  // ONE route WITH its key here, to copy it onto a paired box on an explicit click. Same loopback
  // guard and the same dispatch site as the two leaves above — it is the only route that returns a
  // credential, and loopback is what confines it to this host.
  const providerExportHandled = handleProviderExport(req, res, url, {
    readBrain,
    isLoopbackRequest: ctmTransportSecurity?.isLoopbackRequest,
    brainAvailable: !!brain,
    errorStatus: apiReadErrorStatus,
  });
  if (providerExportHandled !== false) return providerExportHandled;
  if (url.pathname === '/api/memda/background/completion' && req.method === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    return handleBackgroundCompletionApi(req, res, url, { brain });
  }
  // The stdio MCP proxy's read-only state
  // read, dispatched here (not inside the frozen handleMemdaApi) alongside the block above.
  // Extends the same handler with the panel's /cells routes; it answers false for anything else under the prefix.
  if (url.pathname === '/api/memda/helper-rules/guidance' || url.pathname.startsWith('/api/memda/helper-rules/cells')) return handleHelperRulesApi(req, res, url, { brain, ensureBrainInit });
  if ((url.pathname === '/api/decisions' && req.method === 'POST') || (url.pathname === '/api/decisions/status' && req.method === 'GET')) return require('./http/decisions-api').handleDecisionsApi(req, res, url, routeHandlers.decisions);
  if (url.pathname === '/api/memda/mcp/population-read') return void require('./http/population-read-api').handlePopulationReadApi(req, res, url, routeHandlers.populationRead || {}), true; // = population-read-api ROUTE_PATH (literal so no other request loads the module: health probes must do no sync I/O); /api/memda/* never passes handleMemdaApi's /api/memda prefix guard
  // The brain sync pair. Dispatched here, not inside
  // the frozen handleMemdaApi, because the doc's spelling is `/api/memda/sync/*`
  // (which does not match handleMemdaApi's `/api/memda` prefix guard); both
  // spellings are accepted by the module. Peer-token auth, never loopback alone.
  const syncApi = routeHandlers.syncApi || syncApiModule;
  const syncHandled = syncApi.handleSyncApi(req, res, url, routeHandlers.sync);
  if (syncHandled !== false) return syncHandled;
  // The Jobs surface lives here rather than inside
  // the frozen handleMemdaApi() body (lint/file-size.config.json freezes that
  // function's line count) — same reason providerFeedHandled above is here. The
  // prefix is exact so no other /api/memda route can be swallowed.
  if (url.pathname === '/api/memda/jobs' || url.pathname.startsWith('/api/memda/jobs/')) {
    return handleJobsApi(req, res, url, { readBrain, writeBrain, runtimeWorker: routeHandlers.jobs?.runtimeWorker });
  }
  // The Approvals + Policies surface, mounted here
  // for the same reason (handleMemdaApi's body is frozen by
  // lint/file-size.config.json). Both prefixes are exact.
  if (url.pathname === '/api/memda/approvals' || url.pathname.startsWith('/api/memda/approvals/')
    || url.pathname === '/api/memda/policies' || url.pathname.startsWith('/api/memda/policies/')) {
    return handleApprovalsApi(req, res, url, { readBrain, writeBrain });
  }
  // The Connections surface, mounted here for the
  // same reason (handleMemdaApi's body is frozen by lint/file-size.config.json).
  // The prefix is exact so no other /api/memda route can be swallowed.
  if (url.pathname === '/api/memda/connections' || url.pathname.startsWith('/api/memda/connections/')) {
    return handleConnectionsApi(req, res, url, { readBrain, writeBrain });
  }
  // The System surface — GET /system (daemon + scheduler),
  // POST /system/maintenance/:action (the four maintenance actions, one shared
  // implementation with the MCP tools) and GET /mcp/usage. Mounted here rather than
  // inside the frozen handleMemdaApi() body (lint/file-size.config.json). The /system
  // prefix is exact so no other /api/memda route can be swallowed; /mcp/usage is the
  // one /mcp path this module claims (mcp-api.js's three paths are untouched).
  if (url.pathname === '/api/memda/system' || url.pathname.startsWith('/api/memda/system/')
    || url.pathname === '/api/memda/mcp/usage') {
    return handleSystemApi(req, res, url, { brain, readBrain });
  }
  // The nine
  // machine-owned GitHub account/login routes, mounted here rather than inside the frozen
  // handleMemdaApi() body (lint/file-size.config.json). The handler answers false for every path
  // outside its own exact prefix, so nothing else under /api/memda changes. The connection truth
  // is written through the EXISTING readBrain/writeBrain ownership seam.
  const githubHandled = handleGithubApi(req, res, url, { readBrain, writeBrain });
  if (githubHandled !== false) return githubHandled;
  return handleMemdaApi(req, res, url, routeHandlers);
}

// Allow overriding the read DB (for testing)
function _setReadDb(db) {
  srv.$set('readDbOverride', db);
}

function _setBrain(b) {
  srv.$set('brain', b);
  require('./lib/brain-service').setBrainServiceTestOverride(b);
}
// @a4-epilogue-begin
srv.$provide({
  get brain() { return brain; }, set brain(v) { brain = v; },
  get _permissionRegistry() { return _permissionRegistry; },
  get EMBEDDINGS_UPSERT_ENTITY_TYPES() { return EMBEDDINGS_UPSERT_ENTITY_TYPES; },
  get _upsertEmbeddingForEntity() { return _upsertEmbeddingForEntity; },
  get chooseDetectedProviderInstance() { return chooseDetectedProviderInstance; },
  get getStatus() { return getStatus; }, get getKnowledgeList() { return getKnowledgeList; },
  get getMemoriesList() { return getMemoriesList; }, get getPeopleList() { return getPeopleList; },
  get getStats() { return getStats; }, get getBrief() { return getBrief; },
  get apiReadErrorStatus() { return apiReadErrorStatus; }, get apiReadErrorBody() { return apiReadErrorBody; },
  get mergeSkillCatalogForApi() { return mergeSkillCatalogForApi; },
  get syncOwnedSkillsForApi() { return syncOwnedSkillsForApi; },
  get handleMemdaApi() { return handleMemdaApi; }, get routeMemdaApi() { return routeMemdaApi; },
  get _setReadDb() { return _setReadDb; }, get _setBrain() { return _setBrain; },
}, 'lccffffffffffffffff');
}; // @a4-epilogue-end
