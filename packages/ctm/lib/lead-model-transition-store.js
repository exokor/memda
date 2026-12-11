'use strict';

const ACTIVE_STATES = new Set(['queued', 'preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn']);
const STATES = new Set([...ACTIVE_STATES, 'committed', 'failed', 'cancelled']);
const { validateModelDeployment, modelDeploymentSemanticView, canonicalJson } = require('@memda/shared/coding-model-deployment');
// The PURE approval/request contract. This module never requires the intent STORE — db.js
// injects that one instance as the explicit `modelIntentStore` dependency below.
const { validateSessionModelIntentRequest, agentTypeForHarness } = require('./session-model-intent-contract');
// The ONE existing pure spelling validator for an override model id. It is reused so a pin
// value is spelled exactly like a `--model` override would be, and `launch-model-override` requires
// nothing from this tree, so importing it here introduces no cycle.
const { isValidOverrideModel } = require('./launch-model-override');
const INTENT_INVALID_CODE = 'session_model_intent_invalid';
const REVISION_CHANGED_CODE = 'model_revision_changed';
const OWNER_CHANGED_CODE = 'model_owner_changed';
const EFFORT_CHANGED_CODE = 'model_effort_changed';
// The receipt id is one qualified-table constant, never a local literal.
const { CODEX_COMPACTION_SCHEMA_RECEIPT } = require('./codex-harness-qualification');
// The SAME one versioned proxy-filter receipt the proxy filter and the planner use.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('./model-proxy/historical-tool-declarations');
// The journaled history mode's two spellings come from the ONE history-mode module, so the
// store can never accept a third one the gates would read as 'present'.
const { HISTORY_MODES, MODEL_ORIGINS } = require('./lead-switch-history-mode');
const RECIPE_KEYS = new Set(['id', 'sessionId', 'providerThreadId', 'harness', 'providerId', 'routeId', 'wireModelId', 'sourceModelId', 'processGeneration', 'profileFingerprint', 'authReference', 'approvalPolicyReference', 'compactHash', 'compactHashStatus', 'compactHashSchemaReceipt', 'catalogSha256', 'factsRevision', 'metadataRevision', 'origin', 'controlAdapterVersion', 'programVersion', 'cyberAccessProgram', 'contextTokens', 'usableContextTokens', 'nativeCompactThresholdTokens', 'inputTokens', 'plannedRequestOutputTokens', 'outputCapSource', 'approvalPolicy', 'sandboxPolicy', 'harnessVersion', 'routeTransitionId', 'sourceEffort', 'sourceEnvironmentReference', 'historyToolFilterReceipt', 'historyMode', 'modelOrigin']);
const PHASE_EDGES = new Map([
  ['queued', new Set(['preparing', 'failed', 'cancelled'])],
  ['preparing', new Set(['compacting', 'verified', 'failed', 'cancelled'])],
  ['compacting', new Set(['verified', 'failed', 'cancelled'])],
  ['verified', new Set(['handing_off', 'failed', 'cancelled'])],
  ['handing_off', new Set(['awaiting_turn', 'failed', 'cancelled'])],
  ['awaiting_turn', new Set(['failed', 'cancelled'])],
]);

function validateRecipe(value, sessionId, generation, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const keys = Object.keys(value);
  if (keys.some((key) => !RECIPE_KEYS.has(key))) throw new TypeError(`${label} contains an unapproved field`);
  const copy = {};
  for (const key of keys) {
    const field = value[key];
    if (key === 'sandboxPolicy') {
      if (field === null) { copy[key] = null; continue; }
      if (!field || typeof field !== 'object' || Array.isArray(field)
          || Object.keys(field).some((name) => !['type', 'networkAccess', 'writableRootsRevision', 'allowedDomainsRevision'].includes(name))
          || !['read-only', 'workspace-write', 'danger-full-access'].includes(field.type)
          || typeof field.networkAccess !== 'boolean'
          || ![null, undefined].includes(field.writableRootsRevision) && !/^[a-f0-9]{64}$/.test(field.writableRootsRevision)
          || ![null, undefined].includes(field.allowedDomainsRevision) && !/^[a-f0-9]{64}$/.test(field.allowedDomainsRevision)) throw new TypeError(`${label}.sandboxPolicy is invalid`);
      copy[key] = { type: field.type, networkAccess: field.networkAccess,
        writableRootsRevision: field.writableRootsRevision || null, allowedDomainsRevision: field.allowedDomainsRevision || null };
      continue;
    }
    const numeric = ['processGeneration', 'contextTokens', 'usableContextTokens', 'nativeCompactThresholdTokens', 'inputTokens', 'plannedRequestOutputTokens'].includes(key);
    if (field !== null && (numeric ? (!Number.isSafeInteger(field) || field < 0) : typeof field !== 'string')) throw new TypeError(`${label}.${key} has an invalid value`);
    if (typeof field === 'string' && (field.length > 512 || /(?:prompt|authorization\s*:|bearer\s+|api[_-]?key\s*[:=]|token\s*[:=]|password\s*[:=])/i.test(field))) {
      throw new TypeError(`${label}.${key} is not a bounded reference`);
    }
    copy[key] = field;
  }
  if (!copy.id || !copy.sessionId || copy.sessionId !== sessionId || !copy.providerThreadId) throw new TypeError(`${label} is missing its session/thread reference`);
  if (!Number.isSafeInteger(copy.processGeneration) || copy.processGeneration !== generation) throw new TypeError(`${label} generation mismatch`);
  if (copy.profileFingerprint != null && !/^[a-f0-9]{64}$/.test(copy.profileFingerprint)) throw new TypeError(`${label} profile fingerprint is invalid`);
  if (copy.sourceModelId != null && !isValidOverrideModel(copy.sourceModelId)) throw new TypeError(`${label} source model id is invalid`);
  if (copy.sourceEffort != null && (typeof copy.sourceEffort !== 'string' || !/^[a-z]{2,12}$/.test(copy.sourceEffort))) throw new TypeError(`${label} source effort is invalid`);
  if (copy.sourceEnvironmentReference != null && !['captured-empty', 'private-owner-required'].includes(copy.sourceEnvironmentReference)) {
    throw new TypeError(`${label} source environment reference is invalid`);
  }
  // The filter receipt is a fixed, versioned capability claim, never free text. It is either
  // absent/null (no such proof) or EXACTLY the one constant the local proxy filter issues; any other
  // value or shape is refused here so a persisted row can never invent one.
  if (copy.historyToolFilterReceipt != null && copy.historyToolFilterReceipt !== CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT) {
    throw new TypeError(`${label}.historyToolFilterReceipt is not a known receipt`);
  }
  if (copy.approvalPolicy != null && !['never', 'on-request', 'on-failure', 'untrusted'].includes(copy.approvalPolicy)) throw new TypeError(`${label}.approvalPolicy is invalid`);
  if (copy.origin != null && !['native-codex', 'native-claude', 'routed-proxy', 'portable-transcript', 'unknown'].includes(copy.origin)) throw new TypeError(`${label}.origin is invalid`);
  // The journaled history mode is one of exactly two spellings. ABSENT is valid and reads
  // as 'present' (openHistoryMode), so every recipe written before this change stays loadable; an
  // unknown spelling is refused here rather than being silently read back as 'present'.
  if (copy.historyMode != null && !HISTORY_MODES.includes(copy.historyMode)) throw new TypeError(`${label}.historyMode is invalid`);
  // The source recipe records WHERE the source model came from, in exactly two
  // spellings. ABSENT stays valid (a recipe written before this change reads as 'observed'); a third
  // spelling is refused here rather than being read back as 'observed'.
  if (copy.modelOrigin != null && !MODEL_ORIGINS.includes(copy.modelOrigin)) throw new TypeError(`${label}.modelOrigin is invalid`);
  if (copy.routeTransitionId != null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(copy.routeTransitionId)) throw new TypeError(`${label}.routeTransitionId is invalid`);
  if (copy.cyberAccessProgram != null && (typeof copy.cyberAccessProgram !== 'string' || copy.cyberAccessProgram.length > 128)) throw new TypeError(`${label}.cyberAccessProgram is invalid`);
  for (const key of ['factsRevision', 'metadataRevision']) {
    if (copy[key] != null && !/^[a-f0-9]{64}$/.test(copy[key])) throw new TypeError(`${label}.${key} must be a SHA-256 digest`);
  }
  if (copy.compactHash != null && (typeof copy.compactHash !== 'string' || !copy.compactHash || copy.compactHash.length > 512)) throw new TypeError(`${label}.compactHash must be a bounded native hash`);
  const compactionMetadataPresent = ['compactHashStatus', 'compactHashSchemaReceipt', 'catalogSha256'].some((key) => Object.hasOwn(copy, key));
  if (copy.compactHash != null && !compactionMetadataPresent) {
    throw new TypeError(`${label}.compactHash requires a qualified generated-catalog receipt`);
  }
  const qualifiedCompactionValue = (copy.compactHashStatus === 'known-absent-with-native-schema-receipt'
      && copy.compactHash === null)
    || (copy.compactHashStatus === 'known-present-with-native-schema-receipt'
      && typeof copy.compactHash === 'string' && copy.compactHash.length > 0);
  if (compactionMetadataPresent && (!qualifiedCompactionValue
      || copy.compactHashSchemaReceipt !== CODEX_COMPACTION_SCHEMA_RECEIPT
      || !/^[a-f0-9]{64}$/.test(String(copy.catalogSha256 || ''))
      || copy.harness !== 'codex-cli' || !(typeof copy.harnessVersion === 'string' && copy.harnessVersion.trim())
      || !/^[a-f0-9]{64}$/.test(String(copy.profileFingerprint || '')))) {
    throw new TypeError(`${label} compaction absence lacks a qualified generated-catalog receipt`);
  }
  for (const key of ['authReference', 'approvalPolicyReference']) {
    if (copy[key] != null && !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(copy[key])) throw new TypeError(`${label}.${key} must be a sanitized host reference`);
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') > 64 * 1024) throw new TypeError(`${label} exceeds 64 KiB`);
  return copy;
}

function validateBindings(value, recipe) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw new TypeError('bindings must contain bounded exact tuples');
  const seen = new Set();
  const bindings = value.map((binding) => {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)
        || Object.keys(binding).some((key) => !['alias', 'wireModelId', 'harness', 'metadataRevision'].includes(key))) throw new TypeError('binding contains an unapproved field');
    const out = { alias: String(binding.alias || ''), wireModelId: String(binding.wireModelId || ''), harness: String(binding.harness || ''), metadataRevision: String(binding.metadataRevision || '') };
    if (!out.alias || out.alias.length > 200 || !out.wireModelId || out.wireModelId.length > 200
        || !['codex-cli', 'claude-code'].includes(out.harness) || !/^[a-f0-9]{64}$/.test(out.metadataRevision)) throw new TypeError('binding tuple is invalid');
    if (out.alias !== recipe.routeId || out.wireModelId !== recipe.wireModelId || out.harness !== recipe.harness || out.metadataRevision !== recipe.factsRevision) throw new TypeError('binding does not match target recipe');
    const key = `${out.alias}\0${out.wireModelId}\0${out.harness}\0${out.metadataRevision}`;
    if (seen.has(key)) throw new TypeError('duplicate binding tuple');
    seen.add(key);
    return out;
  });
  return bindings;
}

function validateTransitionRequest(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['modelId', 'effort', 'scope', 'effortOnly', 'approval'].includes(key))) {
    throw new TypeError('transition request contains unapproved fields');
  }
  const modelId = value.modelId;
  const effort = value.effort;
  if (!isValidOverrideModel(modelId)) throw new TypeError('transition request modelId is invalid');
  if (effort !== null && effort !== undefined && effort !== ''
      && (typeof effort !== 'string' || !/^[a-z]{2,12}$/.test(effort))) throw new TypeError('transition request effort is invalid');
  if (!['session', 'session+default'].includes(value.scope) || typeof value.effortOnly !== 'boolean') {
    throw new TypeError('transition request scope is invalid');
  }
  // A request with NO `approval` PROPERTY keeps its legacy semantics exactly (and its legacy shape:
  // the key stays absent rather than being defaulted to null). The test is property PRESENCE: a
  // request that PRESENTS `approval: null`/`undefined` is malformed, not legacy — treating it as
  // legacy would silently drop an approval the caller really wrote and let a corrupted row skip the
  // commit CAS.
  if (!Object.hasOwn(value, 'approval')) {
    return { modelId, effort: effort ?? null, scope: value.scope, effortOnly: value.effortOnly };
  }
  // A NEW-format request is validated by the one pure contract — closed keys, exact primitive
  // types, bounded 4 KiB payload, operation/effort agreement. The ORIGINAL (already closed-key
  // validated) object is what is validated, so nothing is normalized away before the shape and size
  // checks run.
  return { ...validateSessionModelIntentRequest(value) };
}

// The committed-mutation effort input, expressed in the SAME vocabulary as the immutable approved
// action: omitted/undefined means `none`, a concrete level means `set`, null/empty means `delete`.
function effortActionOfInput(effort) {
  if (effort === undefined) return { action: 'none', value: null };
  if (effort === null || effort === '') return { action: 'delete', value: null };
  if (typeof effort !== 'string' || !/^[a-z]{2,12}$/.test(effort)) throw new TypeError('commit effort is invalid');
  return { action: 'set', value: effort };
}

/*
 * Capture writer (b) of the lead model pin.
 *
 * A COMMITTED CTM lead-model transition to a native Claude target is the second and last event that
 * may write `session_lead_model` (the first is a typed `/model`). It is the pin's CTM half: the
 * user picked the model in CTM, the first turn on it completed, and the pin must follow so a later
 * cold resume replays the model the user picked instead of the managed default. It is called ONCE,
 * from `commit()`'s own transaction, directly beside the effort write — so a late failure rolls the
 * pin back with the journal, and no abort can leave a pin that a cold resume would replay.
 *
 * The persisted request is decoded DEFENSIVELY and independently of the intent CAS above: it may be
 * `'{}'` (a legacy journal), an older shape, or a malformed blob. None of those may throw, and a
 * request that does not name a string model is not a model change. The pinned value is the request's
 * `modelId` VERBATIM (an alias stays an alias and keeps following new defaults, a concrete id
 * pins, and the literal `'default'` is a third such spelling) after the ONE
 * existing override-model spelling validator.
 *
 * The only two non-write outcomes are deliberate: `request.effortOnly === true` moves the effort
 * only, so the model did not change; and a routed target owns its model through the route/token rows,
 * so a stale native pin must not outlive it (where it is DELETED — the pin's only DELETE
 * path now that "default" is stored). Non-Claude harnesses never reach this table at all (the
 * table's own CHECK pins agent='claude').
 *
 * The generation fence lives in the upsert's WHERE: a writer whose target generation is older
 * than the stored row writes nothing. A CHECK violation is DELIBERATELY not caught — it is a caller
 * bug, and aborting (and rolling back) the whole commit is the point of writing inside it.
 */
function applyLeadModelPin(db, current, target, at) {
  // A table that does not exist is not an error: a cold boot whose schema predates v54 (or a
  // CTM_DB_DOMAIN_SPLIT=0 core handle) must never have its commit broken by the pin.
  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='session_lead_model'").get()) return;
  let request = null;
  try { request = JSON.parse(current.request_json || '{}'); } catch { request = null; }
  if (!request || typeof request !== 'object' || Array.isArray(request)) return;
  const modelId = request.modelId;
  if (typeof modelId !== 'string') return;
  // An effort-only pick changes the effort, never the model, so the pin must not move.
  if (request.effortOnly === true) return;
  // The route is the model authority for a routed target; the pin is a NATIVE-lane value only.
  if (target.routeId) {
    db.prepare('DELETE FROM session_lead_model WHERE ctm_session_id=?').run(current.ctm_session_id);
    return;
  }
  // An unsupported harness is not a document — it is simply not this writer's business (and must not
  // throw: the legacy journal path never validated the harness).
  let agentType = null;
  try { agentType = agentTypeForHarness(target.harness); } catch { agentType = null; }
  if (agentType !== 'claude') return;
  // The literal `default` IS a value — on a host whose managed policy names
  // a model, "default" (the account default) and "no pin" (the policy) are different models — so this
  // shape is stored like any other spelling (the validator below admits it) and a later cold resume
  // replays `--model default`. It is no longer a DELETE: the ROUTED branch above is the one case
  // where the pin is removed, and it is the only one.
  if (!isValidOverrideModel(modelId)) return;
  db.prepare(`INSERT INTO session_lead_model (ctm_session_id,agent,model,source,evidence_id,process_generation,updated_at)
      VALUES (?, 'claude', ?, 'ctm-switch', ?, ?, ?)
      ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,model=excluded.model,source=excluded.source,
        evidence_id=excluded.evidence_id,process_generation=excluded.process_generation,updated_at=excluded.updated_at
      WHERE excluded.process_generation >= session_lead_model.process_generation`)
    .run(current.ctm_session_id, modelId, current.transition_id, Number(current.target_generation), at);
}

function createLeadModelTransitionStore({
  getCoreDb, flushWal = () => {}, now = () => new Date().toISOString(), nowMs = () => Date.now(),
  enqueueStartupTaskOutbox = () => {}, modelIntentStore,
} = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');
  // Exactly ONE injected intent store (db.js's single instance). It is required, not
  // defaulted: a store-less transition store would silently write transitions with no intent.
  if (!modelIntentStore || typeof modelIntentStore.readOnHandle !== 'function'
      || typeof modelIntentStore.commitFromTransitionOnHandle !== 'function') {
    throw new TypeError('modelIntentStore is required');
  }
  const intentInvalid = (message, cause) => {
    const error = new Error(message);
    error.code = INTENT_INVALID_CODE;
    if (cause !== undefined) error.cause = cause;
    return error;
  };
  const json = (value, name) => {
    const text = JSON.stringify(value);
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 64 * 1024) throw new TypeError(`${name} must be bounded JSON`);
    return text;
  };
  /*
   * The recovery read. A journal that carries a NEW-format approval must decode to a valid one: a
   * malformed PERSISTED approval THROWS the typed invalid-document error, never `null`/undefined
   * absence and never a silently-legacy snapshot. A legacy request (no approval key) stays exactly
   * as it always was.
   */
  const decodeRequest = (rawRequestJson) => {
    let request;
    try { request = JSON.parse(rawRequestJson || '{}'); } catch (error) { throw intentInvalid('the persisted transition request is not valid JSON', error); }
    if (!request || typeof request !== 'object' || Array.isArray(request) || !Object.keys(request).length) return null;
    // Only an ABSENT approval property is the legacy shape. A persisted `"approval": null` is a
    // malformed NEW approval and THROWS, so a corrupted row can never be returned — or committed —
    // as a usable legacy snapshot.
    if (!Object.hasOwn(request, 'approval')) return request;
    try {
      return validateSessionModelIntentRequest(request);
    } catch (error) {
      throw intentInvalid(`the persisted transition request carries a malformed approval: ${error.message}`, error);
    }
  };
  const get = (transitionId) => {
    const row = getCoreDb().prepare('SELECT * FROM coding_model_transitions WHERE transition_id = ?').get(String(transitionId || ''));
    if (!row) return null;
    const request = decodeRequest(row.request_json);
    return { ...row, source_recipe: JSON.parse(row.source_recipe_json), target_recipe: JSON.parse(row.target_recipe_json),
      request };
  };
  const getActiveForSession = (ctmSessionId) => {
    const sessionId = String(ctmSessionId || '').trim();
    if (!sessionId || sessionId.length > 128) return null;
    const db = getCoreDb();
    // An explicit CTM_DB_DOMAIN_SPLIT=0 boot never stamps v18, so the v49 journal is never
    // created there. A journal that does not exist holds no active transition: answer that
    // truthfully instead of throwing, which made every deferred restore on such a boot refuse
    // with lead-transition-reconciliation-unavailable.
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='coding_model_transitions'").get()) return null;
    const row = db.prepare(`SELECT transition_id FROM coding_model_transitions
      WHERE ctm_session_id=? AND state IN ('queued','preparing','compacting','verified','handing_off','awaiting_turn')
      ORDER BY updated_at DESC, transition_id DESC LIMIT 1`).get(sessionId);
    return row ? get(row.transition_id) : null;
  };
  // The journal
  // reader the launch-time route reconciliation needs. `getActiveForSession` excludes terminal
  // states, but the repair must find the fork a transition ACTUALLY launched even after it failed, so
  // this reads ANY state, newest revision first, with the parsed target recipe beside the row
  // identity. Read-only and bounded; a malformed recipe JSON is skipped, never surfaced.
  const listForThread = (ctmSessionId, providerThreadId) => {
    const sessionId = String(ctmSessionId || '').trim();
    const threadId = String(providerThreadId || '').trim();
    if (!sessionId || sessionId.length > 128 || !threadId || threadId.length > 512) return [];
    const rows = getCoreDb().prepare(`SELECT transition_id, revision, state, target_recipe_json
      FROM coding_model_transitions WHERE ctm_session_id = ? ORDER BY revision DESC, updated_at DESC, transition_id DESC`)
      .all(sessionId);
    const out = [];
    for (const row of rows) {
      let targetRecipe;
      try { targetRecipe = JSON.parse(row.target_recipe_json); } catch { continue; /* expected: a corrupt recipe is not a route source */ }
      out.push({
        transition_id: row.transition_id, revision: Number(row.revision), state: row.state, target_recipe: targetRecipe,
        provider_thread_id: targetRecipe?.providerThreadId || null, route_id: targetRecipe?.routeId || null,
        model: targetRecipe?.wireModelId || null, harness: targetRecipe?.harness || null,
      });
    }
    return out;
  };
  function saveProfile(profile = {}) {
    const allowed = new Set(['fingerprint', 'harness', 'cliVersion', 'adapterVersion', 'deployment', 'artifactPath', 'evidenceReceipt']);
    if (Object.keys(profile).some((key) => !allowed.has(key))) throw new TypeError('profile contains an unapproved field');
    const fingerprint = String(profile.fingerprint || '');
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) throw new TypeError('fingerprint must be a SHA-256 hex digest');
    const harness = String(profile.harness || '');
    if (!['codex-cli', 'claude-code'].includes(harness)) throw new TypeError('unsupported harness');
    const deployment = validateModelDeployment(profile.deployment, { harness });
    const cliVersion = String(profile.cliVersion || '');
    const adapterVersion = String(profile.adapterVersion || '');
    const evidenceReceipt = String(profile.evidenceReceipt || '');
    const artifactPath = profile.artifactPath == null ? null : String(profile.artifactPath);
    if (!cliVersion || cliVersion.length > 128 || !adapterVersion || adapterVersion.length > 128) throw new TypeError('profile versions are required and bounded');
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/.test(evidenceReceipt)) throw new TypeError('evidenceReceipt must be a sanitized reference');
    if (artifactPath !== null && (artifactPath.length > 1024 || /(?:authorization\s*:|bearer\s+|api[_-]?key|password)/i.test(artifactPath))) throw new TypeError('artifactPath must be a bounded host path');
    const deploymentJson = canonicalJson(deployment);
    if (Buffer.byteLength(deploymentJson, 'utf8') > 16 * 1024) throw new TypeError('deployment exceeds 16 KiB');
    const db = getCoreDb();
    const existing = db.prepare('SELECT harness,cli_version,adapter_version,deployment_json,artifact_path,evidence_receipt FROM coding_model_profiles WHERE fingerprint=?').get(fingerprint);
    if (existing) {
      const existingDeployment = validateModelDeployment(JSON.parse(existing.deployment_json), { harness });
      const same = existing.harness === harness && existing.cli_version === cliVersion && existing.adapter_version === adapterVersion
        && canonicalJson(modelDeploymentSemanticView(existingDeployment)) === canonicalJson(modelDeploymentSemanticView(deployment))
        && existing.artifact_path === artifactPath && existing.evidence_receipt === evidenceReceipt;
      if (!same) throw new Error('profile fingerprint conflicts with an existing profile');
      return fingerprint;
    }
    db.prepare(`INSERT INTO coding_model_profiles (fingerprint,harness,cli_version,adapter_version,deployment_json,artifact_path,evidence_receipt,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(fingerprint, harness, cliVersion, adapterVersion, deploymentJson, artifactPath, evidenceReceipt, now());
    flushWal();
    return fingerprint;
  }
  /*
   * The immutable SOURCE precondition of a NEW claim, proved on the caller's own handle:
   *   1. the expected intent revision still matches the durable approved intent;
   *   2. the approval's sourceOwner tuple describes the CAPTURED source recipe (session, thread,
   *      generation and harness-derived agent type);
   *   3. that source provider thread is REALLY mapped in agent_sessions to this parent with the
   *      expected provider.
   * It deliberately never compares the tuple to the live model-state owner: the precondition is the
   * original SOURCE, while completion belongs to the TARGET (proved by commit against its own target
   * recipe). The real physical live-session/adapter checks stay in separately owned runtime code.
   */
  function approvalClaimRefusal(db, { sessionId, sourceGeneration, sourceRecipe, approval }) {
    const current = modelIntentStore.readOnHandle(db, sessionId);
    if (current.revision !== approval.expectedIntentRevision) {
      return { ok: false, code: REVISION_CHANGED_CODE, intent_revision: current.revision, intent: current.intent };
    }
    const expectedAgentType = agentTypeForHarness(sourceRecipe.harness);
    if (approval.sourceOwner.ctmSessionId !== sessionId
        || approval.sourceOwner.providerSessionId !== sourceRecipe.providerThreadId
        || approval.sourceOwner.processGeneration !== sourceGeneration
        || approval.sourceOwner.agentType !== expectedAgentType) {
      return { ok: false, code: OWNER_CHANGED_CODE, intent_revision: current.revision, intent: current.intent };
    }
    const mapped = db.prepare('SELECT ctm_session_id, provider FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?')
      .get(sessionId, approval.sourceOwner.providerSessionId);
    if (!mapped || mapped.provider !== expectedAgentType) {
      return { ok: false, code: OWNER_CHANGED_CODE, intent_revision: current.revision, intent: current.intent };
    }
    return null;
  }

  function begin(input = {}) {
    const transitionId = String(input.transitionId || '');
    const sessionId = String(input.ctmSessionId || '');
    const sourceGeneration = Number(input.sourceGeneration);
    const targetGeneration = Number(input.targetGeneration);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(transitionId) || !sessionId || sessionId.length > 200) throw new TypeError('transition/session id is required and bounded');
    if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0 || !Number.isSafeInteger(targetGeneration) || targetGeneration <= sourceGeneration) throw new TypeError('source and target generations are invalid');
    const sourceRecipe = validateRecipe(input.sourceRecipe, sessionId, sourceGeneration, 'sourceRecipe');
    const targetRecipe = validateRecipe(input.targetRecipe, sessionId, targetGeneration, 'targetRecipe');
    const request = validateTransitionRequest(input.request);
    /*
     * A NEW-format claim binds BOTH recipes to the approved agent's harness. The target may
     * legitimately move to a different provider THREAD (that is what a routed/forked transition is
     * for), but a harness/agent switch is not an approved action: a caller/journal pair that agrees on
     * a cross-harness or unsupported target is malformed, so it is refused BEFORE the transaction and
     * therefore creates no journal row, no intent row and no other mutation. This is an APPROVAL
     * precondition only — `agentTypeForHarness` is what refuses an unsupported harness here, so a
     * legacy request (no approval) keeps the prior bounded-recipe behaviour exactly.
     */
    if (request && request.approval) {
      const approvedAgentType = request.approval.sourceOwner.agentType;
      if (agentTypeForHarness(sourceRecipe.harness) !== approvedAgentType) throw new TypeError('source recipe harness disagrees with the approved owner');
      if (agentTypeForHarness(targetRecipe.harness) !== approvedAgentType) throw new TypeError('target recipe harness disagrees with the approved owner');
    }
    if (sourceRecipe.id !== input.sourceRecipeId || targetRecipe.id !== input.targetRecipeId) throw new TypeError('recipe ids do not match recipe snapshots');
    if ((sourceRecipe.profileFingerprint || null) !== (input.sourceProfileFingerprint || null)) throw new TypeError('source profile fingerprint mismatch');
    if ((targetRecipe.profileFingerprint || null) !== (input.profileFingerprint || null)) throw new TypeError('target profile fingerprint mismatch');
    if (input.profileFingerprint && !/^[a-f0-9]{64}$/.test(input.profileFingerprint)) throw new TypeError('profileFingerprint is invalid');
    const db = getCoreDb();
    const insertJournalRow = () => {
      const at = now();
      db.prepare(`INSERT INTO coding_model_transitions
        (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_id,source_recipe_json,target_recipe_id,target_recipe_json,request_json,profile_fingerprint,state,created_at,updated_at)
        VALUES (?,?,0,?,?,?,?,?,?,?,?,'queued',?,?)`).run(
        transitionId, sessionId, sourceGeneration, targetGeneration,
        String(input.sourceRecipeId), json(sourceRecipe, 'sourceRecipe'), String(input.targetRecipeId),
        json(targetRecipe, 'targetRecipe'), json(request || {}, 'request'), input.profileFingerprint || null, at, at,
      );
    };
    const approval = request && request.approval ? request.approval : null;
    if (!approval) {
      // Legacy request: unchanged behaviour, and no intent is read or written by a claim.
      insertJournalRow();
      flushWal();
      return get(input.transitionId);
    }
    /*
     * A claim proves EVERY precondition on the SAME core handle inside ONE IMMEDIATE
     * transaction, and the queued journal row is inserted only after all of them hold — a refusal
     * creates no journal row, no intent row and no other mutation of any kind.
     */
    const claim = db.transaction(() => {
      const refusal = approvalClaimRefusal(db, { sessionId, sourceGeneration, sourceRecipe, approval });
      if (refusal) return refusal;
      insertJournalRow();
      return null;
    });
    const refused = claim.immediate();
    if (refused) return refused;
    flushWal();
    return get(input.transitionId);
  }
  function advance({ transitionId, expectedRevision, expectedGeneration, state, checkpoint = null, reason = null,
    sourceRecipe: sourceRecipeInput, targetRecipe: targetRecipeInput } = {}) {
    if (!STATES.has(state) || state === 'committed') throw new TypeError('invalid transition state');
    const current = get(transitionId);
    if (!current || current.revision !== Number(expectedRevision) || current.source_generation !== Number(expectedGeneration)
        || !PHASE_EDGES.get(current.state)?.has(state)) return { changed: false, transition: current };
    const sourceRecipe = sourceRecipeInput ? validateRecipe(sourceRecipeInput, current.ctm_session_id, current.source_generation, 'sourceRecipe') : null;
    const targetRecipe = targetRecipeInput ? validateRecipe(targetRecipeInput, current.ctm_session_id, current.target_generation, 'targetRecipe') : null;
    // The approved source precondition is IMMUTABLE through advance. A supplied source recipe
    // that contradicts the captured approval tuple is refused outright rather than written — the
    // precondition is the captured source owner, never "whatever the caller now claims".
    if (sourceRecipe && current.request && current.request.approval
        && (sourceRecipe.sessionId !== current.ctm_session_id
          || sourceRecipe.providerThreadId !== current.request.approval.sourceOwner.providerSessionId
          || sourceRecipe.processGeneration !== current.request.approval.sourceOwner.processGeneration
          || agentTypeForHarness(sourceRecipe.harness) !== current.request.approval.sourceOwner.agentType)) {
      return { changed: false, transition: current };
    }
    const result = getCoreDb().prepare(`UPDATE coding_model_transitions SET state=?,checkpoint=?,reason=?,
        source_recipe_json=COALESCE(?,source_recipe_json),target_recipe_json=COALESCE(?,target_recipe_json),revision=revision+1,updated_at=?
      WHERE transition_id=? AND revision=? AND source_generation=? AND state=?`)
      .run(state, checkpoint, reason, sourceRecipe ? json(sourceRecipe, 'sourceRecipe') : null,
        targetRecipe ? json(targetRecipe, 'targetRecipe') : null, now(), String(transitionId || ''), Number(expectedRevision), Number(expectedGeneration), current.state);
    if (!result.changes) return { changed: false, transition: get(transitionId) };
    flushWal();
    return { changed: true, transition: get(transitionId) };
  }
  function commit(input = {}) {
    const db = getCoreDb();
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM coding_model_transitions WHERE transition_id=? AND revision=? AND source_generation=? AND target_recipe_id=? AND state='awaiting_turn'`)
        .get(String(input.transitionId || ''), Number(input.expectedRevision), Number(input.expectedGeneration), String(input.targetRecipeId || ''));
      if (!current || current.target_generation !== Number(input.targetGeneration)) return { committed: false, revision: current ? Number(current.revision) : null };
      const target = JSON.parse(current.target_recipe_json);
      const source = JSON.parse(current.source_recipe_json);
      const factsRevision = input.factsRevision || null;
      const profileFingerprint = input.profileFingerprint || null;
      if (!String(input.completedTurnId || '').trim()
          || String(input.completedThreadId || '') !== String(target.providerThreadId || '')
          || Number(input.completedGeneration) !== Number(current.target_generation)
          || String(input.completedRouteId || '') !== String(target.routeId || '')
          || (input.completedProfileFingerprint || null) !== (current.profile_fingerprint || null)
          || profileFingerprint !== (current.profile_fingerprint || null)
          || factsRevision !== (target.factsRevision || null)) return { committed: false, revision: Number(current.revision) };
      const route = input.route || null;
      if (route && (route.routeId !== (target.routeId || null) || route.model !== (target.wireModelId || null)
          || factsRevision !== (route.factsRevision || factsRevision))) return { committed: false, revision: Number(current.revision) };
      if (!!route !== !!target.routeId || (!target.routeId && input.promoteStagedToken === true)) return { committed: false, revision: Number(current.revision) };
      /*
       * The approved-intent half of the confirmation, evaluated BEFORE any mutation of any
       * surface. For a NEW-format transition this both (a) validates the immutable persisted
       * approval and its agreement with the ACTUAL supplied effort mutation, and (b) runs the
       * bounded journal-authority commit helper, which derives and CAS-writes the next approved
       * intent. It is deliberately placed before the existing startup-pointer/agent/route/effort/
       * token writes so the effort divergence check sees the true PRE-commit execution row, and
       * before the final journal `committed` update so a deterministic late abort rolls the intent
       * write back with everything else. A legacy journal (no approval) never calls the helper.
       */
      let intentOutcome = null;
      if (current.request_json && current.request_json !== '{}') {
        let persistedRequest;
        try { persistedRequest = JSON.parse(current.request_json); } catch {
          return { committed: false, code: INTENT_INVALID_CODE, revision: Number(current.revision), intent_revision: null, intent: null };
        }
        // Property PRESENCE, not truthiness: a journal that persists `"approval": null` is a
        // malformed NEW approval and must be refused as typed corruption, never quietly committed
        // through the legacy path with no intent CAS at all.
        if (persistedRequest && typeof persistedRequest === 'object' && !Array.isArray(persistedRequest)
            && Object.hasOwn(persistedRequest, 'approval')) {
          let validatedRequest;
          try {
            validatedRequest = validateSessionModelIntentRequest(persistedRequest);
          } catch (error) {
            return { committed: false, code: INTENT_INVALID_CODE, revision: Number(current.revision), intent_revision: null, intent: null };
          }
          // The TARGET recipe is bound to the approved agent's harness too. A confirmation may
          // move the provider THREAD, never the harness/agent, so an unsupported or cross-harness
          // target is a malformed document — typed invalid with ZERO writes, before the intent read.
          let targetAgentType;
          try { targetAgentType = agentTypeForHarness(target.harness); } catch (error) {
            return { committed: false, code: INTENT_INVALID_CODE, revision: Number(current.revision), intent_revision: null, intent: null };
          }
          if (targetAgentType !== validatedRequest.approval.sourceOwner.agentType) {
            return { committed: false, code: INTENT_INVALID_CODE, revision: Number(current.revision), intent_revision: null, intent: null };
          }
          // The validated CURRENT intent context is read once, BEFORE any early typed conflict
          // return, so every refusal reports the journal revision AND the approved intent revision
          // and document it refused against. A native observation or model_state revision is still
          // never a substitute for the intent revision.
          const intentState = modelIntentStore.readOnHandle(db, current.ctm_session_id);
          const approvedAction = validatedRequest.approval.effortAction;
          let suppliedAction = null;
          try { suppliedAction = effortActionOfInput(input.effort); } catch { suppliedAction = null; }
          if (!suppliedAction || canonicalJson(suppliedAction) !== canonicalJson(approvedAction)) {
            return {
              committed: false, code: EFFORT_CHANGED_CODE, revision: Number(current.revision),
              intent_revision: intentState.revision, intent: intentState.intent,
            };
          }
          if (intentState.revision !== validatedRequest.approval.expectedIntentRevision) {
            return {
              committed: false, code: REVISION_CHANGED_CODE, revision: Number(current.revision),
              intent_revision: intentState.revision, intent: intentState.intent,
            };
          }
          intentOutcome = modelIntentStore.commitFromTransitionOnHandle(db, {
            ctmSessionId: current.ctm_session_id,
            transitionId: current.transition_id,
            approval: validatedRequest.approval,
            request: {
              modelId: validatedRequest.modelId, effort: validatedRequest.effort,
              scope: validatedRequest.scope, effortOnly: validatedRequest.effortOnly,
            },
            targetRecipe: target,
            completedTurnId: String(input.completedTurnId),
            effortAction: approvedAction,
            changedAtMs: nowMs(),
          });
          if (!intentOutcome || intentOutcome.ok !== true) {
            return {
              committed: false,
              code: (intentOutcome && intentOutcome.code) || REVISION_CHANGED_CODE,
              revision: Number(current.revision),
              intent_revision: intentOutcome ? intentOutcome.revision : null,
              intent: intentOutcome ? intentOutcome.intent : null,
            };
          }
        }
      }
      const at = now();
      if (target.providerThreadId !== source.providerThreadId) {
        const task = db.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(current.ctm_session_id);
        if (!task) throw new Error('startup task is unavailable for the target provider thread');
        let args;
        try { args = JSON.parse(task.args || '[]'); } catch { throw new Error('startup task args are not valid JSON'); }
        if (!Array.isArray(args)) throw new Error('startup task args are not an array');
        let replaced = false;
        for (let i = 0; i < args.length - 1; i += 1) {
          if ((args[i] === '--resume' || args[i] === 'resume') && String(args[i + 1]) === source.providerThreadId) {
            args[i + 1] = target.providerThreadId;
            replaced = true;
            break;
          }
        }
        if (!replaced) throw new Error('startup task does not point at the captured source provider thread');
        const updated = db.prepare('UPDATE startup_tasks SET args=? WHERE ctm_session_id=? AND args=?')
          .run(JSON.stringify(args), current.ctm_session_id, task.args);
        if (!updated.changes) throw new Error('startup task pointer changed during target commit');
        enqueueStartupTaskOutbox(db, current.ctm_session_id, 'upsert');
        const existingAgent = db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id=?').get(target.providerThreadId);
        if (existingAgent && existingAgent.ctm_session_id && existingAgent.ctm_session_id !== current.ctm_session_id) {
          throw new Error('target provider thread is already owned by another CTM session');
        }
        if (!existingAgent) {
          db.prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,provider_resume_id)
            VALUES (?,?,?,?)`).run(
            target.providerThreadId, current.ctm_session_id,
            target.harness === 'codex-cli' ? 'codex' : 'claude', target.providerThreadId,
          );
        }
      }
      if (route) db.prepare(`INSERT INTO session_lead_route (ctm_session_id,agent,route_id,model,display,context_window,updated_at,profile_fingerprint,facts_revision,process_generation,transition_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,route_id=excluded.route_id,model=excluded.model,display=excluded.display,context_window=excluded.context_window,updated_at=excluded.updated_at,profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,process_generation=excluded.process_generation,transition_id=excluded.transition_id`)
        .run(current.ctm_session_id, route.agent, route.routeId, route.model, route.display || '', route.contextWindow || null, at, profileFingerprint, factsRevision, current.target_generation, current.transition_id);
      else if (input.clearRoute && source.routeId) {
        db.prepare('DELETE FROM session_lead_route WHERE ctm_session_id=? AND route_id=? AND (process_generation=? OR process_generation IS NULL) AND transition_id IS ?')
          .run(current.ctm_session_id, source.routeId, current.source_generation, source.routeTransitionId || null);
        db.prepare('DELETE FROM session_lead_token WHERE ctm_session_id=? AND process_generation=? AND route_id=? AND transition_id IS ?')
          .run(current.ctm_session_id, current.source_generation, source.routeId, source.routeTransitionId || null);
      }
      if (input.effort !== undefined) {
        if (input.effort) db.prepare(`INSERT INTO session_lead_effort (ctm_session_id,agent,effort,updated_at) VALUES (?,?,?,?) ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,effort=excluded.effort,updated_at=excluded.updated_at`).run(current.ctm_session_id, input.agent, input.effort, at);
        else db.prepare('DELETE FROM session_lead_effort WHERE ctm_session_id=?').run(current.ctm_session_id);
      }
      // The pin follows the committed switch, in THIS transaction. It is
      // placed after the effort write (its sibling surface) and before the routed staged-token block,
      // so a failure anywhere after it rolls the pin back with everything else.
      applyLeadModelPin(db, current, target, at);
      if (target.routeId) {
        const staged = db.prepare('SELECT * FROM session_lead_token_staging WHERE ctm_session_id=? AND transition_id=? AND process_generation=?')
          .get(current.ctm_session_id, current.transition_id, Number(current.target_generation));
        if (!staged) throw new Error('staged token ownership does not match transition generation');
        if (staged.route_id !== target.routeId || staged.model !== target.wireModelId || staged.provider_thread_id !== target.providerThreadId || staged.profile_fingerprint !== profileFingerprint || staged.facts_revision !== factsRevision) throw new Error('staged token does not match confirmed target recipe');
        validateBindings(JSON.parse(staged.bindings_json), target);
        // The promoted owner is a routed-primary one, so ALL THREE native fields are reset
        // explicitly rather than inherited from whatever the promoted row replaced: a staged promotion
        // must never carry a native carrier, certificate or public settings reference into the legacy
        // lane. A NULL fingerprint and a NULL reference are required beside the legacy carrier (the v51
        // CHECK pairs all three).
        db.prepare(`INSERT INTO session_lead_token (ctm_session_id,agent,route_id,alias,model,token,created_at,profile_fingerprint,facts_revision,process_generation,transition_id,bindings_json,provider_thread_id,native_transport,native_cert_fingerprint,native_settings_ref)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'legacy-bearer',NULL,NULL) ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,route_id=excluded.route_id,alias=excluded.alias,model=excluded.model,token=excluded.token,created_at=excluded.created_at,profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,process_generation=excluded.process_generation,transition_id=excluded.transition_id,bindings_json=excluded.bindings_json,provider_thread_id=excluded.provider_thread_id,native_transport=excluded.native_transport,native_cert_fingerprint=excluded.native_cert_fingerprint,native_settings_ref=excluded.native_settings_ref`)
          .run(staged.ctm_session_id, staged.agent, staged.route_id, staged.alias, staged.model, staged.token, at, staged.profile_fingerprint, staged.facts_revision, staged.process_generation, staged.transition_id, staged.bindings_json, staged.provider_thread_id);
        db.prepare('DELETE FROM session_lead_token_staging WHERE ctm_session_id=? AND transition_id=? AND process_generation=?')
          .run(staged.ctm_session_id, staged.transition_id, staged.process_generation);
      }
      const changed = db.prepare(`UPDATE coding_model_transitions SET state='committed',checkpoint=?,completed_turn_id=?,revision=revision+1,updated_at=?
        WHERE transition_id=? AND revision=? AND source_generation=? AND target_generation=? AND state='awaiting_turn'`)
        .run(input.checkpoint || null, String(input.completedTurnId), at, current.transition_id, current.revision, current.source_generation, current.target_generation);
      if (!changed.changes) throw new Error('transition revision changed during atomic commit');
      const committed = { committed: true, revision: Number(current.revision) + 1 };
      // Only an approved NEW-format transition reports the approved intent it committed; a legacy
      // journal keeps its existing return shape (no fabricated authority fields).
      if (intentOutcome) {
        committed.intent_revision = intentOutcome.revision;
        committed.intent = intentOutcome.intent;
      }
      return committed;
    });
    // IMMEDIATE: the commit is a read-then-write on the core writer, and the intent precondition must
    // observe (and hold) the write lock for the whole transaction.
    const result = tx.immediate();
    if (result.committed) flushWal();
    return result;
  }
  function stageToken(input = {}) {
    const db = getCoreDb();
    const tx = db.transaction(() => {
      const transition = db.prepare('SELECT * FROM coding_model_transitions WHERE transition_id=? AND ctm_session_id=? AND revision=? AND source_generation=? AND target_generation=? AND state IN (\'verified\',\'handing_off\')')
        .get(String(input.transitionId || ''), String(input.ctmSessionId || ''), Number(input.expectedRevision), Number(input.sourceGeneration), Number(input.generation));
      if (!transition) return 0;
      const recipe = JSON.parse(transition.target_recipe_json);
      if (!recipe.routeId) return 0;
      if (String(input.routeId || '') !== String(recipe.routeId || '') || String(input.model || '') !== String(recipe.wireModelId || '')
          || String(input.providerThreadId || '') !== String(recipe.providerThreadId || '')
          || (input.profileFingerprint || null) !== (transition.profile_fingerprint || null)
          || (input.factsRevision || null) !== (recipe.factsRevision || null)
          || !/^ctml_[0-9a-f]{32}$/.test(String(input.token || ''))) return 0;
      const bindings = validateBindings(input.bindings, recipe);
      const existing = db.prepare('SELECT transition_id FROM session_lead_token_staging WHERE ctm_session_id=?').get(String(input.ctmSessionId));
      if (existing && existing.transition_id !== transition.transition_id) {
        const owner = db.prepare('SELECT state FROM coding_model_transitions WHERE transition_id=?').get(existing.transition_id);
        if (owner && ACTIVE_STATES.has(owner.state)) return 0;
      }
      return db.prepare(`INSERT INTO session_lead_token_staging
      (ctm_session_id,agent,route_id,alias,model,token,process_generation,transition_id,profile_fingerprint,facts_revision,bindings_json,provider_thread_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,route_id=excluded.route_id,alias=excluded.alias,model=excluded.model,token=excluded.token,process_generation=excluded.process_generation,transition_id=excluded.transition_id,profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,bindings_json=excluded.bindings_json,provider_thread_id=excluded.provider_thread_id,created_at=excluded.created_at`)
      .run(String(input.ctmSessionId || ''), String(input.agent || ''), String(input.routeId || ''), String(input.alias || ''), String(input.model || ''), String(input.token || ''), Number(input.generation), String(input.transitionId || ''), input.profileFingerprint || null, input.factsRevision || null, json(bindings, 'bindings'), String(input.providerThreadId || ''), now()).changes || 0;
    });
    const changes = tx();
    if (changes) flushWal();
    return changes;
  }
  function recordFork(input = {}) {
    const db = getCoreDb();
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM coding_model_transitions WHERE transition_id=? AND revision=? AND source_generation=? AND target_generation=? AND state='handing_off'`)
        .get(String(input.transitionId || ''), Number(input.expectedRevision), Number(input.sourceGeneration), Number(input.targetGeneration));
      if (!current) return { changed: false, transition: get(input.transitionId) };
      const source = JSON.parse(current.source_recipe_json);
      const target = JSON.parse(current.target_recipe_json);
      const receipt = input.receipt && typeof input.receipt === 'object' && !Array.isArray(input.receipt) ? input.receipt : null;
      const checkpoint = String(receipt?.sourceCheckpointId || '');
      const receiptReference = String(receipt?.receiptReference || '');
      const targetThreadId = String(receipt?.targetProviderThreadId || '');
      const sourceThreadId = String(receipt?.sourceProviderThreadId || '');
      const sameProfile = (receipt?.profileFingerprint || null) === (current.profile_fingerprint || null);
      if (!checkpoint || checkpoint.length > 1024 || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(receiptReference)
          || !targetThreadId || targetThreadId.length > 512 || targetThreadId === source.providerThreadId
          || sourceThreadId !== source.providerThreadId || receipt?.sourceGeneration !== current.source_generation
          || receipt?.targetGeneration !== current.target_generation || !sameProfile) return { changed: false, transition: get(input.transitionId) };
      const requiresStagedToken = !!target.routeId;
      const stagedOwner = requiresStagedToken
        ? db.prepare(`SELECT 1 AS owned FROM session_lead_token_staging
            WHERE ctm_session_id=? AND transition_id=? AND process_generation=? AND provider_thread_id=?`)
          .get(current.ctm_session_id, current.transition_id, current.target_generation, target.providerThreadId)
        : !db.prepare(`SELECT 1 AS owned FROM session_lead_token_staging WHERE ctm_session_id=? AND transition_id=? AND process_generation=?`)
          .get(current.ctm_session_id, current.transition_id, current.target_generation);
      if (!stagedOwner) throw new Error('fork cannot retarget a missing staged token');
      target.providerThreadId = targetThreadId;
      const changed = db.prepare(`UPDATE coding_model_transitions SET target_recipe_json=?,checkpoint=?,reason=?,revision=revision+1,updated_at=?
        WHERE transition_id=? AND revision=? AND source_generation=? AND target_generation=? AND state='handing_off'`)
        .run(json(target, 'targetRecipe'), checkpoint, `native_fork:${receiptReference}`, now(), current.transition_id, current.revision, current.source_generation, current.target_generation);
      if (!changed.changes) return { changed: false, transition: get(input.transitionId) };
      if (!requiresStagedToken) db.prepare(`UPDATE session_lead_token_staging SET provider_thread_id=?
        WHERE ctm_session_id=? AND transition_id=? AND process_generation=?`)
        .run(targetThreadId, current.ctm_session_id, current.transition_id, current.target_generation);
      else db.prepare(`UPDATE session_lead_token_staging SET provider_thread_id=?
        WHERE ctm_session_id=? AND transition_id=? AND process_generation=? AND provider_thread_id=?`)
        .run(targetThreadId, current.ctm_session_id, current.transition_id, current.target_generation, JSON.parse(current.target_recipe_json).providerThreadId);
      return { changed: true, revision: Number(current.revision) + 1, targetRecipe: target };
    });
    const result = tx();
    if (result.changed) flushWal();
    return result;
  }
  function clearStagedToken({ ctmSessionId, transitionId, token, generation } = {}) {
    const result = getCoreDb().prepare(`DELETE FROM session_lead_token_staging
      WHERE ctm_session_id=? AND transition_id=? AND token=? AND process_generation=?`)
      .run(String(ctmSessionId || ''), String(transitionId || ''), String(token || ''), Number(generation));
    if (result.changes) flushWal();
    return result.changes || 0;
  }
  function getStagedToken({ ctmSessionId, transitionId, generation } = {}) {
    const row = getCoreDb().prepare(`SELECT * FROM session_lead_token_staging
      WHERE ctm_session_id=? AND transition_id=? AND process_generation=?`)
      .get(String(ctmSessionId || ''), String(transitionId || ''), Number(generation));
    if (!row) return null;
    try { return { ...row, bindings: JSON.parse(row.bindings_json) }; } catch { return null; }
  }
  return { get, getActiveForSession, listForThread, getStagedToken, saveProfile, begin, advance, commit, stageToken, recordFork, clearStagedToken };
}

// `validateRecipe` is exported so the approved-intent store can reuse the ONE complete bounded
// journal recipe validation instead of keeping a parallel whitelist that silently drops (or refuses)
// the real producer's provider/context metadata. This module imports only the PURE intent contract,
// so the store importing this export introduces no construction cycle.
// The provider thread of a FORK the session's active transition is still trying, or null. Until
// commit() moves the startup pointer, that thread is a candidate: the startup row keeps the source so
// a cold start before the first confirmed target turn resumes the source. Every startup-pointer writer
// (db.js updateStartupTaskAgentSession) asks this on the same handle, inside its own transaction.
function activeCandidateForkThread(db, ctmSessionId) {
  // A core schema without the journal (pre-migration fixtures) has no transitions, so no candidate.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coding_model_transitions'").get()) return null;
  const row = db.prepare(`SELECT source_recipe_json, target_recipe_json FROM coding_model_transitions
    WHERE ctm_session_id=? AND state IN (${[...ACTIVE_STATES].map(() => '?').join(',')})
    ORDER BY updated_at DESC, transition_id DESC LIMIT 1`).get(String(ctmSessionId || ''), ...ACTIVE_STATES);
  if (!row) return null;
  let source, target;
  try { source = JSON.parse(row.source_recipe_json); target = JSON.parse(row.target_recipe_json); }
  catch { return null; } // expected: a malformed journal row is refused by every transition reader; it names no candidate
  const thread = String(target?.providerThreadId || '');
  return thread && thread !== String(source?.providerThreadId || '') ? thread : null;
}

// The startup-pointer writers' guard (db.js updateStartupTaskAgentSession): the commit refuses a
// `resume <target>` that points at an uncommitted fork rather than the captured source provider
// thread.
function resumesCandidateFork(db, ctmSessionId, resumeArgs) {
  const candidate = Array.isArray(resumeArgs) ? activeCandidateForkThread(db, ctmSessionId) : null;
  if (!candidate || !resumeArgs.some((arg) => String(arg) === candidate)) return false;
  console.warn(`[startup-task] kept the source pointer for ${String(ctmSessionId).slice(0, 8)}: ${candidate.slice(0, 8)} is an uncommitted fork`);
  return true;
}

module.exports = { ACTIVE_STATES, createLeadModelTransitionStore, validateRecipe, activeCandidateForkThread, resumesCandidateFork };
