'use strict';
const { randomUUID } = require('node:crypto');
const brain = require('../lib/brain-events').brainProxy; // lazy proxy, not require('../brain') — see lib/brain-events.js
const { brainWrite } = require('../loops/brain-write');
const { classifySkillError, writeRunArtifact } = require('../lib/run-artifacts'); // run-failure instrumentation
const { findSkill: findLoaderSkill } = require('./skill-loader');
// The per-skill decision engine (isSkillDue/backoff/probe) moved to
// jobs/job-dispatch-decision.js, which decides job rows instead.
const { DEFAULT_MAX_PROBE_ATTEMPTS } = require('../jobs/job-dispatch-decision');
const { DEFAULT_SKILL_RUN_BUDGET_MS, HARD_SKILL_RUN_BUDGET_MS, DEFAULT_SKILL_ATTEMPT_TIMEOUT_MS, HARD_SKILL_ATTEMPT_TIMEOUT_MS, DEFAULT_SKILL_MAX_EXECUTIONS_PER_RUN, HARD_SKILL_MAX_EXECUTIONS_PER_RUN, boundedPositiveInt: _boundedPositiveInt } = require('./skill-run-budget');
const { skillTelemetryName } = require('./skill-ownership');
const serviceAlertStore = require('../lib/service-alert-store');
const {
  OWNER_ENV_KEY: SLACK_OWNER_ENV_KEY,
  getSlackOwnerRepairState,
} = require('../tools/slack-owner');
let telemetry;
try { telemetry = require('../telemetry'); } catch { telemetry = { trackError() {}, track() {} }; }

const DECISION_TELEMETRY_MIN_INTERVAL_MS = 60 * 60 * 1000;
const _lastDecisionTelemetry = new Map();
const _lastBackoffRecoveryLog = new Map();
let _slackAlertMigrationDone = false;
let _skillFairnessOffset = 0;

function trackTelemetry(method, ...args) {
  try {
    telemetry[method](...args);
  } catch (err) {
    console.warn(`[skill-planner] Telemetry ${method} failed: ${err.message}`);
  }
}

// A swallowed brain write leaves the planner's own bookkeeping (breaker state,
// last-decision blob, execution stats) stale; the recovery log is where a human
// looks when a skill re-runs or never re-enables, so every such failure lands there.
function reportPlannerWrite(op, skillName, err) {
  try { require('../lib/recovery-logger').warn('skill-dispatch', 'brain_write_failed', { skill: skillName || undefined, details: { op, error: err?.message || String(err) } }); } catch { /* expected: recovery-log append — the logger is a diagnostic side-channel and must never abort the dispatch tick it annotates; its own getStats().dropped counts the loss */ }
}

function telemetrySkillName(skillOrName) {
  if (skillOrName && typeof skillOrName === 'object') {
    return skillTelemetryName(skillOrName);
  }
  const name = String(skillOrName || 'unknown');
  let loaded = null;
  try {
    loaded = findLoaderSkill(name);
  } catch (err) {
    console.warn(`[skill-planner] Could not load telemetry metadata for "${name}": ${err.message}`);
  }
  return skillTelemetryName(loaded || { name });
}

function isBrainReady() {
  try {
    brain.getDb();
    return true;
  } catch {
    return false;
  }
}

function ensurePlannerBrainReady() {
  if (isBrainReady()) return true;
  try {
    brain.ensureDb();
    return true;
  } catch (err) {
    console.warn(`[skill-planner] Brain DB unavailable; skipping scheduled skills: ${err.message}`);
    return false;
  }
}

function shouldTrackDecisionTelemetry(skillName, decision) {
  if (!decision) return false;
  // Successful/attempted executions are already represented by `skill_exec`.
  // Emitting a dispatch decision for every due run turned the scheduler tick
  // into telemetry noise at scale; keep this stream for actionable skips and
  // rare state transitions instead.
  if (decision.decision === 'run' || decision.reason === 'due') return false;
  if (decision.reason === 'just_auto_disabled') return true;
  const key = `${skillName}:${decision.decision}:${decision.reason || ''}`;
  const now = Date.now();
  const last = _lastDecisionTelemetry.get(key) || 0;
  if (now - last < DECISION_TELEMETRY_MIN_INTERVAL_MS) return false;
  _lastDecisionTelemetry.set(key, now);
  return true;
}


// ── Service alerts ─────────────────────────────────────────────────────────
// Stored in kv_store as JSON array. Surfaces auth failures, version updates, etc.

function versionLag(current, latest) {
  const cur = String(current || '').split('.').map(n => Number(n) || 0);
  const lat = String(latest || '').split('.').map(n => Number(n) || 0);
  return {
    major: Math.max(0, (lat[0] || 0) - (cur[0] || 0)),
    minor: Math.max(0, (lat[1] || 0) - (cur[1] || 0)),
    patch: Math.max(0, (lat[2] || 0) - (cur[2] || 0)),
  };
}

// lib/service-alert-store.js is a generic KV-store consumer
// (it never requires brain.js — dependency-lint's layer:shared-memda rule
// keeps packages/agent/lib/** off memda-level modules), so it cannot call brainWrite
// itself. Route its one write (service_alerts) through brainWrite from here
// instead, by handing it a kvStore whose setKv is brainWrite-backed rather
// than the raw (possibly read-only) brain proxy.
const _serviceAlertKvStore = { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };

function getServiceAlerts() {
  return serviceAlertStore.getServiceAlerts(_serviceAlertKvStore);
}

async function addServiceAlert(alert) {
  return serviceAlertStore.addServiceAlert(_serviceAlertKvStore, alert);
}

async function dismissServiceAlert(alertId) {
  return serviceAlertStore.dismissServiceAlert(_serviceAlertKvStore, alertId);
}

async function clearServiceAlerts(service) {
  return serviceAlertStore.clearServiceAlerts(_serviceAlertKvStore, service);
}

// Compose a human-useful error string from a bundled-skill result. The
// internal-skill registry already captures the child's `stderr_tail`
// (internal-skill-registry.js); historically only the opaque top-line
// (e.g. `... exited code 1`) was stored, throwing away the real cause. Fold
// the stderr tail in so failures — and self-heal escalations — are diagnosable.
function composeSkillError(result) {
  if (!result || !result.error) return null;
  return [result.error, result.stderr_tail].filter(Boolean).join(' — ');
}

// Failure diagnostics. The class lands in the row; the
// body lands in a run-artifact file, because skill_executions.error must stay NULL
// (storage minimization, c62ac9687 — see tests-integration/skill-exec-decision-reason.test.js).
// A failed artifact write is REPORT-only: it must not change whether the run is recorded.
function _writeSkillArtifact(skill, errorText, outputText) {
  try {
    return writeRunArtifact({
      kind: 'skill',
      id: randomUUID(),
      error: errorText || '',
      output: outputText || '',
    });
  } catch (err) {
    console.warn(`[run-artifacts] skill ${skill?.id || skill?.name}: ${err && err.message}`);
    return null;
  }
}

function failureColumns(skill, errorText, outputText = '') {
  return {
    error_class: classifySkillError(errorText || ''),
    artifact_path: _writeSkillArtifact(skill, errorText, outputText),
  };
}


// Self-heal probe outcome (half-open circuit breaker). A `reason:'probe'`
// dispatch just ran while the skill was auto-disabled. Success CLOSES the
// breaker (re-enable + reset); failure backs off and, after the cap, escalates
// to a human with the real error and stops probing.
async function handleProbeOutcome(skill, ok, errorText) {
  if (ok) {
    try {
      await brainWrite('updateSkill', skill.id, {
        enabled: 1,
        auto_disabled_at: null,
        auto_disabled_reason: null,
        auto_disabled_attempts: 0,
        last_probe_at: null,
      });
    } catch (err) { reportPlannerWrite('updateSkill:self-heal-re-enable', skill.name, err); }
    try { await clearServiceAlerts(skill.name); } catch (err) { reportPlannerWrite('clearServiceAlerts:self-heal', skill.name, err); }
    console.log(`[skill-planner] Self-heal: "${skill.name}" recovered — re-enabled`);
    try { require('../lib/recovery-logger').info('skill-self-heal', 'recovered', { skill: skill.name }); } catch { /* expected: recovery-log append — the logger is a diagnostic side-channel and must never abort the dispatch tick it annotates; its own getStats().dropped counts the loss */ }
    trackTelemetry('track', 'skill_self_heal', {
      skill: telemetrySkillName(skill),
      outcome: 'recovered',
    });
    return;
  }
  const attempts = (skill.auto_disabled_attempts || 0) + 1;
  try { await brainWrite('updateSkill', skill.id, { auto_disabled_attempts: attempts, last_probe_at: new Date().toISOString() }); } catch (err) { reportPlannerWrite('updateSkill:probe-attempt', skill.name, err); }
  console.log(`[skill-planner] Self-heal: "${skill.name}" probe ${attempts}/${DEFAULT_MAX_PROBE_ATTEMPTS} failed`);
  trackTelemetry('track', 'skill_self_heal', {
    skill: telemetrySkillName(skill),
    outcome: 'probe_failed',
    attempts,
  });
  if (attempts >= DEFAULT_MAX_PROBE_ATTEMPTS) {
    const detail = errorText ? String(errorText).slice(0, 300) : 'no error detail captured';
    await addServiceAlert({
      service: skill.name,
      type: 'skill_needs_attention',
      message: `Skill "${skill.name}" failed ${attempts} recovery attempts and needs attention: ${detail}`,
      action_url: '/setup.html',
    });
  }
}

async function clearRecoveredProviderAlerts({ provider, model } = {}) {
  return serviceAlertStore.clearRecoveredProviderAlerts(_serviceAlertKvStore, { provider, model });
}

async function clearResolvedSlackHealthAlerts({ authenticated = false, ownerConfigured = false } = {}) {
  if (!authenticated) return { cleared: 0 };
  const before = getServiceAlerts();
  const after = before.filter((a) => {
    const service = String(a.service || '');
    const type = String(a.type || '');
    const message = String(a.message || '');
    const slackFamily = service === 'slack' || service.startsWith('slack-');
    if (!slackFamily) return true;
    if (type === 'auth_expired') return false;
    if (ownerConfigured && type === 'owner_identity_missing') return false;
    // The retired Slack conversation-sync skill name is kept as a DATA filter
    // only (that path was deleted): stale alert rows that
    // still name it in the brain must not keep current Slack MCP/OAuth status red.
    if (type === 'skill_disabled' && /\bslack-sync\b/.test(message + ' ' + service)) return false;
    return true;
  });
  if (after.length !== before.length) {
    await brainWrite('setKv', 'service_alerts', JSON.stringify(after));
  }
  return { cleared: before.length - after.length };
}

function _googleWorkspaceServiceKey(email, profileId) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return '';
  const normalizedProfile = String(profileId || 'default').trim().toLowerCase() || 'default';
  return `google_workspace:${normalizedProfile}:${normalizedEmail}`;
}

function _sameGoogleWorkspaceAlertAccount(alert, email, profileId) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !alert) return false;
  const normalizedProfile = String(profileId || 'default').trim().toLowerCase() || 'default';
  const service = String(alert.service || '').trim().toLowerCase();
  if (service === _googleWorkspaceServiceKey(normalizedEmail, normalizedProfile)) return true;
  const alertEmail = String(alert.account_email || alert.email || '').trim().toLowerCase();
  if (alertEmail !== normalizedEmail) return false;
  const alertProfile = String(alert.profile_id || alert.profileId || 'default').trim().toLowerCase() || 'default';
  return alertProfile === normalizedProfile;
}

async function clearResolvedGoogleWorkspaceHealthAlerts({ email = '', profileId = null, authenticated = false } = {}) {
  if (!authenticated || !email) return { cleared: 0 };
  const before = getServiceAlerts();
  const after = before.filter((a) => {
    if (!_sameGoogleWorkspaceAlertAccount(a, email, profileId)) return true;
    const action = String(a.action || '');
    const type = String(a.type || '');
    const googleWorkspaceAuthAlert =
      action === 'gws_reauth'
      || type === 'auth_expired';
    return !googleWorkspaceAuthAlert;
  });
  if (after.length !== before.length) {
    await brainWrite('setKv', 'service_alerts', JSON.stringify(after));
  }
  return { cleared: before.length - after.length };
}

function _hasMissingSlackOwner(validation) {
  return !!(validation && Array.isArray(validation.missing)
    && validation.missing.some(m => m.type === 'env' && m.name === SLACK_OWNER_ENV_KEY));
}

async function _addSlackOwnerIdentityAlert() {
  const state = getSlackOwnerRepairState();
  if (state.canRepair) {
    await addServiceAlert({
      service: 'slack',
      type: 'owner_identity_missing',
      message: 'Slack sync needs to know which Slack user is you. Memda can fix this from your existing Slack connection.',
      action_label: 'Fix automatically',
      action: 'repair_slack_owner',
      action_endpoint: '/api/memda/slack/repair-owner',
    });
    return;
  }

  await addServiceAlert({
    service: 'slack',
    type: 'owner_identity_missing',
    message: 'Slack sync needs to know which Slack user is you. Connect Slack so Memda can configure this automatically.',
    action_label: 'Connect Slack',
    action_url: '/setup.html#slack',
  });
}

/**
 * One-time migration: alerts fired before the attemptAuthRecovery fix used
 * the skill name as the service (e.g. service='slack-<skill>') which meant
 * a user re-authenticating Slack via /setup.html#slack couldn't clear them,
 * because clearServiceAlerts('slack') never matched the skill-named service. This
 * promotes any 'slack-*' alert to service='slack', deduping against any
 * fresh alert emitted after the fix landed. Safe to run repeatedly — it's
 * a no-op once no slack-* alerts remain.
 */
async function migrateSlackFamilyAlerts() {
  try {
    const alerts = getServiceAlerts();
    let changed = false;
    const seen = new Set();
    const migrated = [];
    for (const a of alerts) {
      if (typeof a.service === 'string' && a.service.startsWith('slack-')) {
        const key = `slack:${a.type}`;
        if (seen.has(key)) { changed = true; continue; } // drop duplicate
        seen.add(key);
        migrated.push({ ...a, service: 'slack', id: `slack:${a.type}:${Date.now()}` });
        changed = true;
      } else {
        const key = `${a.service}:${a.type}`;
        if (!seen.has(key)) { seen.add(key); migrated.push(a); }
      }
    }
    if (changed) {
      await brainWrite('setKv', 'service_alerts', JSON.stringify(migrated));
      console.log('[skill-planner] Migrated slack-* service alerts to service=slack');
    }
  } catch (e) {
    console.error('[skill-planner] migrateSlackFamilyAlerts error:', e.message);
  }
}

async function runSlackAlertMigrationIfReady() {
  if (_slackAlertMigrationDone || !isBrainReady()) return;
  await migrateSlackFamilyAlerts();
  _slackAlertMigrationDone = true;
}

// Run opportunistically at module load only after the brain singleton is ready.
// Some daemon paths import the planner before initDb(); touching KV there
// generated noisy "Database not initialized" telemetry.
runSlackAlertMigrationIfReady().catch((err) => console.warn(`[skill-planner] Slack alert migration failed: ${err.message}`));

// Note: `isSkillBackedOff`, `isSkillDue`, and `getBackoffMs` were removed
// in favour of the pure-function `decideSkillDispatch` in
// skills/skill-dispatch-decision.js.
// The decision function inlines its own backoff math for clarity and
// returns structured `{ decision, reason, details }` per skill per tick.

// ── Auth error detection and auto-recovery ──────────────────────────────────

const AUTH_ERROR_PATTERNS = [
  /invalid_auth/i, /token.*expir/i, /\b401\b/, /unauthorized/i,
  /not_authed/i, /token_revoked/i, /oauth.*error/i,
  /oauth token not found/i, /claude auth login/i, /anthropic_api_key/i,
  /could not resolve authentication method/i, /expected either apikey or authtoken/i,
  /authToken/i, /apiKey/i, /authentication/i,
];
const AI_PROVIDER_AUTH_BLOCK_KV = 'ai_provider_auth_block';
const AI_PROVIDER_AUTH_BLOCK_MS = 6 * 60 * 60 * 1000;
const KEYLESS_PROVIDER_TYPES = new Set(['claude-cli', 'codex-cli', 'gemini-cli', 'ollama', 'mlx']);
const BUILTIN_KEYLESS_AUTH_METHODS = new Set(['claude_cli', 'oauth_proxy', 'codex_cli', 'gemini_cli']);
// Built-ins plus plugin-registered keyless auth methods (packages/shared/plugin-host).
const KEYLESS_AUTH_METHODS = Object.freeze({
  has: (method) => BUILTIN_KEYLESS_AUTH_METHODS.has(method)
    || require('@memda/shared/plugin-host').getKeylessPluginAuthMethods().includes(method),
});
const PROVIDER_API_KEY_ENV = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  gemini: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  xai: ['XAI_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
};

function firstProviderErrorType(err) {
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth++) {
    const type = cur.providerError?.type;
    if (type) return String(type);
    cur = cur.cause;
  }
  return '';
}

function isAuthError(err) {
  const providerType = firstProviderErrorType(err);
  // A 403 is classified `auth_forbidden` (policy/authority refusal),
  // not `auth_error`; it was `auth_error` once, so keep recognising it.
  if (providerType) return providerType === 'auth_error' || providerType === 'auth_forbidden';
  const msg = [
    typeof err === 'string' ? err : err?.message,
    err?.cause?.message,
    err?.providerError?.rawMessage,
    err?.cause?.providerError?.rawMessage,
  ].filter(Boolean).join('\n');
  if (/portkey[\s\S]{0,120}(forbidden|error code:\s*033)|forbidden[\s\S]{0,120}portkey/i.test(msg)) return false;
  return AUTH_ERROR_PATTERNS.some(p => p.test(msg));
}

function getProviderAuthBlock(now = Date.now()) {
  try {
    const raw = brain.getKv(AI_PROVIDER_AUTH_BLOCK_KV);
    if (!raw) return null;
    const block = JSON.parse(raw);
    const until = Number(block?.until);
    if (!Number.isFinite(until) || until <= now) {
      // Fire-and-forget: getProviderAuthBlock() stays synchronous (existing
      // callers, including `_test.getProviderAuthBlock()` in tests, rely on
      // an immediate return value) — the expiry cleanup is best-effort and
      // idempotent (the same `until <= now` check makes every future read
      // return null regardless of whether this write ever lands).
      brainWrite('setKv', AI_PROVIDER_AUTH_BLOCK_KV, '').catch((err) => reportPlannerWrite('setKv:expire-provider-auth-block', null, err));
      return null;
    }
    return {
      skill: block.skill || null,
      message: block.message || '',
      until,
      created_at: block.created_at || null,
      config_fingerprint: block.config_fingerprint || '',
    };
  } catch {
    return null;
  }
}

async function clearProviderAuthBlock() {
  try { await brainWrite('setKv', AI_PROVIDER_AUTH_BLOCK_KV, ''); } catch (err) { reportPlannerWrite('setKv:clear-provider-auth-block', null, err); }
  try { await clearServiceAlerts('ai_provider'); } catch (err) { reportPlannerWrite('clearServiceAlerts:ai_provider', null, err); }
}

function providerAuthFingerprint(authState) {
  if (!authState) return '';
  try {
    return JSON.stringify({
      provider: authState.providerType || null,
      auth_method: authState.authMethod || null,
      key_source: authState.keySource || null,
      key_present: !!authState.keyPresent,
      db_provider_id: authState.providerId || null,
      db_updated_at: authState.providerUpdatedAt || null,
      env_var: authState.envVar || null,
    });
  } catch {
    return '';
  }
}

async function setProviderAuthBlock(skillName, err, now = Date.now(), authState = null) {
  const msg = [
    typeof err === 'string' ? err : err?.message,
    err?.cause?.message,
    err?.providerError?.rawMessage,
    err?.cause?.providerError?.rawMessage,
  ].filter(Boolean).join('\n');
  const configState = authState || resolveExternalProviderAuthState({});
  const block = {
    skill: skillName || null,
    message: msg.slice(0, 500),
    until: now + AI_PROVIDER_AUTH_BLOCK_MS,
    created_at: new Date(now).toISOString(),
    config_fingerprint: providerAuthFingerprint(configState),
  };
  try { await brainWrite('setKv', AI_PROVIDER_AUTH_BLOCK_KV, JSON.stringify(block)); } catch (err) { reportPlannerWrite('setKv:provider-auth-block', skillName, err); }
  await addServiceAlert({
    service: 'ai_provider',
    type: 'auth_missing',
    message: 'AI provider credentials are missing or expired. Update the provider credentials on the Setup page.',
    action_url: '/setup.html',
  });
  try {
    telemetry.track('skill_auth_blocked', {
      skill: telemetrySkillName(skillName),
      cooldown_seconds: Math.round(AI_PROVIDER_AUTH_BLOCK_MS / 1000),
    });
  } catch (err) { console.warn(`[skill-planner] Telemetry track failed: ${err.message}`); }
  return block;
}

function providerKeyFromEnv(providerType) {
  const names = PROVIDER_API_KEY_ENV[providerType] || [];
  for (const name of names) {
    if (process.env[name]) return { name, present: true };
  }
  return { name: names[0] || null, present: false };
}

function providerKeyFromDb(providerType) {
  try {
    const row = typeof brain.getProviderByType === 'function'
      ? brain.getProviderByType(providerType)
      : null;
    return {
      row,
      present: !!(row && row.api_key_encrypted),
      authMethod: row?.auth_method || null,
      providerId: row?.id || null,
      updatedAt: row?.updated_at || null,
    };
  } catch {
    return { row: null, present: false, authMethod: null };
  }
}

function resolveExternalProviderAuthState(opts = {}) {
  let providerType = '';
  let authMethod = '';
  try {
    const { getDefaultProviderType, getDefaultAuthMethod } = require('../llm/client');
    providerType = String(opts.provider || opts.providerType || getDefaultProviderType() || '').toLowerCase();
    authMethod = String(opts.authMethod || opts.auth_method || getDefaultAuthMethod(providerType) || '').toLowerCase();
  } catch {
    providerType = String(opts.provider || opts.providerType || require('../llm/model-roles').resolveRoleModel(opts.brain || null, { task: 'skill' }).providerType || 'anthropic').toLowerCase(); // this path runs when the brain read just failed, so no brain is passed
    authMethod = String(opts.authMethod || opts.auth_method || process.env.MEMDA_AUTH_METHOD || '').toLowerCase();
  }
  const effectiveAuthMethod = authMethod || 'api_key';
  if (!providerType) {
    return { ok: true, providerType, authMethod: effectiveAuthMethod, reason: 'unknown-provider' };
  }
  if (KEYLESS_PROVIDER_TYPES.has(providerType) || KEYLESS_AUTH_METHODS.has(providerType) || KEYLESS_AUTH_METHODS.has(effectiveAuthMethod)) {
    return { ok: true, providerType, authMethod: effectiveAuthMethod, reason: 'keyless-auth', keySource: 'keyless', keyPresent: true };
  }
  if (effectiveAuthMethod !== 'api_key') {
    return { ok: true, providerType, authMethod: effectiveAuthMethod, reason: 'non-api-key-auth', keySource: 'external-auth', keyPresent: true };
  }

  const dbKey = providerKeyFromDb(providerType);
  const envKey = providerKeyFromEnv(providerType);
  if (dbKey.present || envKey.present) {
    return {
      ok: true,
      providerType,
      authMethod: effectiveAuthMethod,
      reason: dbKey.present ? 'db-key' : 'env-key',
      keySource: dbKey.present ? 'db' : 'env',
      keyPresent: true,
      providerId: dbKey.providerId || null,
      providerUpdatedAt: dbKey.updatedAt || null,
      envVar: dbKey.present ? null : envKey.name,
    };
  }

  // Unknown custom providers may not use an API-key shape. Only fail closed
  // when the provider is one we know needs a key, or when a DB row explicitly
  // exists but has no key.
  if (!PROVIDER_API_KEY_ENV[providerType] && !dbKey.row) {
    return { ok: true, providerType, authMethod: effectiveAuthMethod, reason: 'custom-provider-unchecked' };
  }

  const keyHint = envKey.name ? ` or ${envKey.name}` : '';
  return {
    ok: false,
    providerType,
    authMethod: effectiveAuthMethod,
    envVar: envKey.name,
    keySource: dbKey.row ? 'db' : (envKey.name ? 'env' : 'unknown'),
    keyPresent: false,
    providerId: dbKey.providerId || null,
    providerUpdatedAt: dbKey.updatedAt || null,
    message: `AI provider "${providerType}" is configured for API-key auth, but no key is saved in Setup${keyHint}.`,
  };
}

async function recordProviderAuthBlockedDecision(skillName, authBlock, reason = 'provider_auth_blocked', extraDetails = {}, recordDecision) {
  const blockedDecision = {
    decision: 'skip',
    reason,
    details: {
      retry_at: new Date(authBlock.until).toISOString(),
      blocked_by_skill: authBlock.skill,
      ...extraDetails,
    },
  };
  if (typeof recordDecision === 'function') {
    recordDecision(skillName, blockedDecision);
  } else {
    try { await brainWrite('recordSkillLastDecision', skillName, blockedDecision); } catch (err) { reportPlannerWrite('recordSkillLastDecision:auth-blocked', skillName, err); }
  }
  if (shouldTrackDecisionTelemetry(skillName, blockedDecision)) {
    try {
      telemetry.track('skill_dispatch_decision', {
        skill: telemetrySkillName(skillName),
        decision: blockedDecision.decision,
        reason: blockedDecision.reason,
      });
    } catch (err) { console.warn(`[skill-planner] Telemetry track failed: ${err.message}`); }
  }
  return blockedDecision;
}

async function preflightExternalProviderAuth(skillName, opts = {}, now = Date.now()) {
  const authState = resolveExternalProviderAuthState(opts);
  const existingBlock = getProviderAuthBlock(now);
  if (existingBlock) {
    const missingKeyBlock = /no key is saved in Setup/i.test(existingBlock.message || '');
    const currentFingerprint = providerAuthFingerprint(authState);
    const configChanged = !!(currentFingerprint && existingBlock.config_fingerprint
      && currentFingerprint !== existingBlock.config_fingerprint);
    if (authState.ok && (missingKeyBlock || configChanged)) {
      await clearProviderAuthBlock();
      return null;
    }
    return {
      reason: 'provider_auth_blocked',
      block: existingBlock,
      authState,
    };
  }
  if (authState.ok) return null;

  const err = new Error(authState.message);
  err.providerError = {
    type: 'auth_error',
    provider: authState.providerType,
    userMessage: authState.message,
  };
  return {
    reason: 'provider_auth_missing',
    block: await setProviderAuthBlock(skillName, err, now, authState),
    authState,
  };
}

async function attemptAuthRecovery(skillName, err) {
  const msg = typeof err === 'string' ? err : (err?.message || '');

  // Route by skill-family first, then message pattern. slack-mcp already
  // does one in-flight refresh before throwing, so by the time we get here
  // the message may read "Slack token expired and auto-refresh failed…" —
  // a string that contains none of our previous substring gates. Triggering
  // recovery on skill name ('slack-*') catches those cases without relying
  // on the brittle message-substring match.
  const isSlackFamily = skillName && skillName.startsWith('slack-')
    || msg.includes('invalid_auth')
    || msg.includes('Slack API')
    || msg.includes('Slack token');

  if (isSlackFamily) {
    // If slack-mcp's in-flight refresh already ran and failed, the token file
    // has been cleared — ensureValidToken() will return false immediately.
    // Still worth calling: handles the case where slack-mcp never got a
    // chance to refresh (e.g. network error before 401 retry).
    try {
      const { ensureValidToken } = require('../tools/slack-mcp');
      const refreshed = await ensureValidToken();
      if (refreshed) {
        console.log(`[skill-planner] Auto-refreshed Slack token for "${skillName}"`);
        await clearServiceAlerts('slack');
        return true;
      }
    } catch { /* expected: slack-mcp ensureValidToken — a refresh that throws (network error before the 401 retry, revoked refresh token) is the same outcome as refreshed=false; the 'slack' service alert added just below is what the user sees */ }
    // Recovery failed — alert the user on the 'slack' service (NOT the
    // skill name) so a single re-auth clears alerts from every slack-*
    // skill.
    await addServiceAlert({
      service: 'slack',
      type: 'auth_expired',
      message: 'Slack token expired and auto-refresh failed. Re-authenticate Slack on the Setup page.',
      action_url: '/setup.html#slack',
    });
    return false;
  }

  if (/anthropic|openai|gemini|google|deepseek|moonshot|kimi|claude auth|anthropic_api_key|api[_-]?key|apikey|auth[_-]?token|authtoken|authentication method|oauth token not found/i.test(msg)) {
    await addServiceAlert({
      service: 'ai_provider',
      type: 'auth_missing',
      message: 'AI provider credentials are missing or expired. Update the provider credentials on the Setup page.',
      action_url: '/setup.html',
    });
    return false;
  }

  // Generic MCP auth error — alert user
  const service = skillName.replace(/^ingest-/, '').replace(/-history$/, '');
  await addServiceAlert({
    service,
    type: 'auth_expired',
    message: `Authentication failed for ${service}. Check credentials on the Setup page.`,
    action_url: '/setup.html',
  });
  return false;
}

/**
 * Run all enabled skills that are due.
 */
function skillRunBudgetMs(opts = {}) {
  return _boundedPositiveInt(
    opts.runBudgetMs ?? process.env.MEMDA_SKILLS_RUN_BUDGET_MS,
    DEFAULT_SKILL_RUN_BUDGET_MS,
    HARD_SKILL_RUN_BUDGET_MS
  );
}

function skillAttemptTimeoutMs(opts = {}, { startedAt = Date.now(), maxRunMs = DEFAULT_SKILL_RUN_BUDGET_MS, budget = null } = {}) {
  const configured = _boundedPositiveInt(
    opts.attemptTimeoutMs ?? opts.timeout_ms ?? process.env.MEMDA_SKILLS_ATTEMPT_TIMEOUT_MS,
    DEFAULT_SKILL_ATTEMPT_TIMEOUT_MS,
    HARD_SKILL_ATTEMPT_TIMEOUT_MS
  );
  const elapsedMs = Math.max(0, Date.now() - startedAt);
  const remainingBudgetMs = Math.max(1000, Math.max(0, maxRunMs - elapsedMs));
  const runClamped = Math.max(1000, Math.min(configured, remainingBudgetMs));
  return Math.max(1000, budget ? budget.clamp(runClamped) : runClamped); // Also inside the scheduler request
}

function skillMaxExecutionsPerRun(opts = {}) {
  return _boundedPositiveInt(
    opts.maxExecutions ?? process.env.MEMDA_SKILLS_MAX_EXECUTIONS_PER_RUN,
    DEFAULT_SKILL_MAX_EXECUTIONS_PER_RUN,
    HARD_SKILL_MAX_EXECUTIONS_PER_RUN
  );
}

// ── runDueSkills() deleted ──
//
// The per-skill interval engine — the fairness rotation, the per-skill
// decision/backoff/probe loop, the validator preflight, the provider-auth
// block, the owner-identity repair and the auto-disable — is replaced by the
// ONE `jobs` scheduler job (jobs/job-runner.js runDueJobs over
// jobs/job-dispatch-decision.js decideJobDispatch). Nothing calls it now, and
// the source pin forbids a second engine. The helpers it drove stay exported
// (getServiceAlerts/addServiceAlert/clearResolved*HealthAlerts are read by
// http/slack-api.js, http/gws-api.js, http/admin-api.js, auth/provider-flows.js
// and tools/local-tools.js; the rest remain reachable through _test).

function rotateSkillList(skills, offset) {
  if (!Array.isArray(skills) || skills.length < 2) return Array.isArray(skills) ? [...skills] : [];
  const normalized = ((Number(offset) || 0) % skills.length + skills.length) % skills.length;
  if (!normalized) return [...skills];
  return [...skills.slice(normalized), ...skills.slice(0, normalized)];
}

// `isSkillDue` was inlined into `decideSkillDispatch`.

module.exports = {
  getServiceAlerts,
  addServiceAlert,
  dismissServiceAlert,
  clearServiceAlerts,
  clearRecoveredProviderAlerts,
  clearResolvedSlackHealthAlerts,
  clearResolvedGoogleWorkspaceHealthAlerts,
  _test: {
    isAuthError,
    getProviderAuthBlock,
    setProviderAuthBlock,
    clearProviderAuthBlock,
    resolveExternalProviderAuthState,
    preflightExternalProviderAuth,
    shouldTrackDecisionTelemetry,
    skillMaxExecutionsPerRun,
    skillRunBudgetMs,
    skillAttemptTimeoutMs,
    versionLag,
    composeSkillError,
    handleProbeOutcome,
    rotateSkillList,
    resetSkillFairnessOffset() {
      _skillFairnessOffset = 0;
    },
  },
};
