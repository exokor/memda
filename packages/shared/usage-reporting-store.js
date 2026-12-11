'use strict';

const crypto = require('node:crypto');
const { ensureUsageReportingSchema } = require('./usage-reporting-schema');
const { createUsageStore, sanitizeUsageObservation } = require('./usage-store');
const { createTariffSnapshot, priceCanonicalUsage } = require('./usage-pricing');
const { normalizeUsageProvider } = require('./usage-tariff-catalog');
const { readCanonicalUsage } = require('./usage-canonical-read');
const { normalizeTokenUsage } = require('./usage-contract');

const TOKEN = /^[A-Za-z0-9._:@/+\-]+$/;
const MAX_ROWS = 50000;
// Snapshots cross bounded owner/read-pool transports. Larger exports are explicit
// partial snapshots instead of an unbounded RPC payload.
const MAX_BYTES = 1024 * 1024;
const MAX_BATCH = 500;
const VIEWS = new Set(['original_estimate', 'explicit_reprice']);
const BACKFILL_STATES = new Set(['planned', 'running', 'paused', 'complete_with_gaps', 'failed']);
const TRANSITIONS = { planned: new Set(['running', 'paused', 'failed']), running: new Set(['paused', 'complete_with_gaps', 'failed']), paused: new Set(['running', 'failed']), complete_with_gaps: new Set(), failed: new Set() };

function token(value, name, required = true, max = 160) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || !TOKEN.test(value.trim())) throw new TypeError(`invalid ${name}`);
  return value.trim();
}
function integer(value, name, { min = 0, fallback = null } = {}) { if (value == null) return fallback; if (!Number.isSafeInteger(value) || value < min) throw new TypeError(`invalid ${name}`); return value; }
function iso(value, name) { if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || Number.isNaN(Date.parse(value))) throw new TypeError(`invalid ${name}`); return new Date(value).toISOString(); }
function decimal(value, name = 'amount_decimal') { if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) || value.length > 80) throw new TypeError(`invalid ${name}`); return value; }
function stable(value) { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])); return value; }
function bytes(value) { return Buffer.byteLength(JSON.stringify(value)); }
function exists(db, name) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
function conflict(message) { return Object.assign(new Error(message), { code: 'USAGE_REPORT_CONFLICT' }); }
function parse(row) { return row ? { ...row, payload: JSON.parse(row.payload_json) } : null; }
function hash(value) { return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
function json(value, fallback = null) { try { return value == null ? fallback : JSON.parse(value); } catch { return fallback; } }
function exportedObservation(row, owner) {
  const flags = Object.fromEntries(['usage_final', 'active', 'reset', 'baseline', 'pricing_complete'].map(key => [key, row[key] == null ? null : row[key] === 1]));
  return sanitizeUsageObservation({ ...row, ...flags, correction: row.correction === 1, id: row.observation_id, usage: json(row.usage_json, {}), cache: json(row.cache_json),
    accounting_metadata: json(row.accounting_metadata_json), billing_dimensions: json(row.billing_dimensions_json) }, { owner });
}
function physicalRowsForCanonicalCall(db, owner, row) {
  if (row.source !== 'usage_canonical') return [row];
  const members = json(row.canonical_member_observation_ids_json, []);
  if (!Array.isArray(members) || !members.length || members.length > MAX_BATCH || members.some((id) => typeof id !== 'string')) throw new TypeError('canonical export is missing bounded physical source members');
  const rows = db.prepare(`SELECT * FROM usage_observations WHERE owner=? AND observation_id IN (${members.map(() => '?').join(',')})`).all(owner, ...members);
  if (rows.length !== members.length || rows.some((member) => member.source === 'usage_canonical')) throw new TypeError('canonical export source member proof is incomplete');
  return rows;
}
function verifiedBundle(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('evidence bundle is required');
  const { bundle_hash: declared, ...body } = input;
  if (body.schema_version !== 2 || !Array.isArray(body.calls) || !Array.isArray(body.observations) || !Array.isArray(body.tariff_snapshots)
    || typeof declared !== 'string' || !/^[a-f0-9]{64}$/.test(declared) || hash(body) !== declared) throw new TypeError('evidence bundle hash does not match complete schema-2 evidence');
  if (bytes(input) > 2 * 1024 * 1024) throw new RangeError('evidence bundle exceeds bounds');
  const calls = new Map(body.calls.map((call) => [call?.observation_id, call]));
  const observations = new Map(body.observations.map((observation) => [observation?.id, observation]));
  if (calls.size !== body.calls.length || observations.size !== body.observations.length) throw new TypeError('evidence bundle has duplicate identities');
  const proofs = body.proof_refs && typeof body.proof_refs === 'object' && !Array.isArray(body.proof_refs) ? body.proof_refs : {};
  for (const call of body.calls) {
    const members = proofs[call?.observation_id];
    if (!call || call.observation_id == null || (!observations.has(call.observation_id) && (!Array.isArray(members) || !members.length || members.some((id) => !observations.has(id))))) throw new TypeError('evidence bundle call is missing physical source proof');
  }
  const snapshots = new Map(body.tariff_snapshots.map((snapshot) => [snapshot?.tariff_snapshot_id, snapshot]));
  if (snapshots.size !== body.tariff_snapshots.length) throw new TypeError('evidence bundle has duplicate tariff snapshots');
  for (const [id, snapshot] of snapshots) if (!id || createTariffSnapshot(snapshot).tariff_snapshot_id !== id) throw new TypeError('evidence tariff snapshot hash does not match payload');
  return { body, hash: declared, calls, observations, snapshots, proofs };
}
function safeUrl(value) { if (typeof value !== 'string') return null; if (!/^https?:\/\//i.test(value)) return token(value, 'source', true, 1024); const url = new URL(value); if (url.username || url.password || url.search || url.hash) throw new TypeError('unsafe source URL'); return `${url.protocol}//${url.host}${url.pathname}`; }
function normalizeExportFilters(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('export filters must be an object');
  const allowed = new Set(['sessionId', 'promptId', 'agentRunId', 'taskId', 'source', 'provider', 'servedModel', 'route', 'accountScope', 'project', 'scope', 'grouping', 'from', 'to', 'priceView', 'identityRevision']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new TypeError(`unsupported export filter: ${key}`);
  const out = {};
  for (const key of ['sessionId', 'promptId', 'agentRunId', 'taskId', 'source', 'provider', 'servedModel', 'route', 'accountScope', 'project']) if (input[key] != null) out[key] = token(input[key], key);
  if (input.scope != null) { if (!['session','prompt_tree','agent_direct','agent_tree','task_tree'].includes(input.scope)) throw new TypeError('invalid export scope'); out.scope = input.scope; }
  if (input.grouping != null) { if (!['heuristics','jev'].includes(input.grouping)) throw new TypeError('invalid export grouping'); out.grouping = input.grouping; }
  if (input.from != null || input.to != null) {
    if (input.from == null || input.to == null) throw new TypeError('export range requires from and to');
    out.from = iso(input.from, 'from'); out.to = iso(input.to, 'to');
    if (Date.parse(out.to) <= Date.parse(out.from) || Date.parse(out.to) - Date.parse(out.from) > 366 * 86400000) throw new RangeError('invalid export half-open range');
  }
  if (!out.sessionId && !out.from) throw new TypeError('export needs exact sessionId or from/to');
  out.priceView = input.priceView == null ? 'original_estimate' : token(input.priceView, 'priceView', true, 40);
  if (!VIEWS.has(out.priceView)) throw new TypeError('invalid priceView');
  if (input.identityRevision != null) out.identityRevision = integer(input.identityRevision, 'identityRevision', { min: 0 });
  return out;
}

function createUsageReportingStore(db, { owner = 'ctm', now = () => new Date().toISOString() } = {}) {
  const cleanOwner = token(owner, 'owner');
  const timestamp = () => iso(now(), 'now');
  const available = () => ['usage_reporting_jobs', 'usage_tariff_snapshots', 'usage_price_evidence', 'usage_budget_targets', 'usage_billing_reports'].every((table) => exists(db, table));
  const ready = () => { if (!available()) throw new Error('usage reporting unavailable: schema missing'); };
  const usage = createUsageStore(db, { owner: cleanOwner });
  function legacy(empty) { return available() ? null : { available: false, diagnostic: 'legacy_usage_reporting_schema_unavailable', ...empty }; }
  function tariff(id) { const row = db.prepare('SELECT payload_json FROM usage_tariff_snapshots WHERE owner=? AND id=?').get(cleanOwner, token(id, 'tariffSnapshotId')); return row ? JSON.parse(row.payload_json) : null; }
  function snapshotProjection(item) {
    const validity = item.schema_version === 2 ? item.validity : { kind: 'legacy_asserted', effective_from: item.effective_from, effective_to: item.effective_to };
    return { schema_version: item.schema_version || 1, provider: item.provider, served_model: item.served_model, route: item.route, currency: item.currency,
      captured_at: item.captured_at, validity_kind: validity.kind, effective_from: validity.effective_from, effective_to: validity.effective_to, source_version: item.source_version };
  }
  function saveTariffSnapshot(input) {
    ready(); const suppliedId = input?.tariff_snapshot_id; const item = createTariffSnapshot(input);
    if (suppliedId != null && suppliedId !== item.tariff_snapshot_id) throw new TypeError('tariff snapshot ID does not match its payload');
    const payload = JSON.stringify(stable(item)); const projection = snapshotProjection(item);
    const found = db.prepare('SELECT payload_json FROM usage_tariff_snapshots WHERE owner=? AND id=?').get(cleanOwner, item.tariff_snapshot_id);
    if (found && found.payload_json !== payload) throw conflict('tariff snapshot identity conflict');
    if (!found) db.prepare('INSERT INTO usage_tariff_snapshots(owner,id,payload_json,created_at,schema_version,provider,served_model,route,currency,captured_at,validity_kind,effective_from,effective_to,source_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(cleanOwner, item.tariff_snapshot_id, payload, timestamp(), projection.schema_version, projection.provider, projection.served_model, projection.route, projection.currency, projection.captured_at, projection.validity_kind, projection.effective_from, projection.effective_to, projection.source_version);
    return item;
  }
  function getTariffSnapshot(id) { const missing = legacy({ tariff_snapshot: null }); if (missing) return missing; return { available: true, tariff_snapshot: tariff(id) }; }
  function savePriceEvidence({ observationId, attemptId = null, view = 'original_estimate', snapshot, estimate, usage: canonicalUsage } = {}, { transactionNeutral = false } = {}) {
    ready();
    if (!transactionNeutral) return db.transaction(() => { const result = savePriceEvidence({ observationId, attemptId, view, snapshot, estimate, usage: canonicalUsage }, { transactionNeutral: true }); usage.advanceRevision(result.changed); return result; })();
    if (!db.inTransaction) throw new Error('transactionNeutral price evidence requires an active transaction');
    const observation = token(observationId, 'observationId');
    const cleanView = token(view, 'view', true, 40);
    if (!VIEWS.has(cleanView)) throw new TypeError('a valid price view is required');
    const suppliedSnapshotId = snapshot?.tariff_snapshot_id; const normalizedSnapshot = createTariffSnapshot(snapshot);
    if (suppliedSnapshotId != null && suppliedSnapshotId !== normalizedSnapshot.tariff_snapshot_id) throw new TypeError('tariff snapshot ID does not match its payload');
    const saved = normalizedSnapshot;
    const source = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(cleanOwner, observation);
    if (!source) throw new TypeError('price evidence requires an existing owner observation');
    if (source.observation_type !== 'attempt') throw new TypeError('price evidence requires an attempt observation');
    const selected = source.event_kind === 'price_correction' && source.usage_source_observation_id
      ? db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(cleanOwner, source.usage_source_observation_id) : source;
    if (!selected) throw new TypeError('price correction requires selected usage source');
    const committedUsage = JSON.parse(selected.usage_json || '{}');
    const suppliedUsage = canonicalUsage === undefined ? undefined : normalizeTokenUsage(canonicalUsage, { provider: selected.provider, shape: 'canonical' });
    if (suppliedUsage !== undefined && JSON.stringify(stable(suppliedUsage)) !== JSON.stringify(stable(normalizeTokenUsage(committedUsage, { provider: selected.provider, shape: 'canonical' })))) throw new TypeError('price evidence must use committed canonical usage');
    const provider = normalizeUsageProvider(source.provider); if (!provider || provider !== normalizeUsageProvider(saved.provider)) throw new TypeError('tariff provider does not match observation');
    const dimensions = JSON.parse(source.billing_dimensions_json || '{}');
    const metadata = JSON.parse(source.accounting_metadata_json || '{}');
    const route = dimensions.route ?? metadata.route_id ?? null;
    const standardEstimate = ['api_equivalent_estimate', 'configured_model_estimate', 'list_estimate', 'local_token_fee_estimate'].includes(saved.billing_basis);
    if (!route && (!standardEstimate || saved.route !== 'default')) throw new TypeError('price evidence requires route proof');
    if (route && route !== saved.route) throw new TypeError('tariff route does not match observation');
    const served = source.served_model || selected.served_model;
    const allowedRequested = saved.billing_basis === 'configured_model_estimate' && !served && source.requested_model && source.requested_model_source === 'turn_configuration';
    if (served ? served !== saved.served_model : !allowedRequested || source.requested_model !== saved.served_model) throw new TypeError('tariff model does not match observation');
    if (cleanView === 'original_estimate' && metadata.unpriced_reason === 'original_rate_evidence_missing'
      && (!metadata.tariff_snapshot_id || metadata.tariff_snapshot_id !== saved.tariff_snapshot_id)) {
      return { unavailable: true, reason: 'original_rate_evidence_missing', changed: false };
    }
    if (cleanView === 'explicit_reprice' && (source.event_kind !== 'price_correction' || !source.usage_source_observation_id)) throw new TypeError('explicit reprice requires a bound price correction');
    if (cleanView === 'original_estimate' && source.event_kind === 'price_correction') throw new TypeError('original estimate requires source usage');
    // The incoming estimate attests the supplied catalog snapshot.  An existing
    // original view may deliberately persist an older frozen tariff instead.
    const priceContext = { view: cleanView, billingDimensions: dimensions, occurredAt: selected.occurred_at };
    const candidateRecomputed = priceCanonicalUsage(committedUsage, saved, priceContext);
    if (JSON.stringify(stable(candidateRecomputed)) !== JSON.stringify(stable(estimate))) throw new TypeError('estimate does not match committed canonical usage and tariff');
    let effectiveSnapshot = saved;
    const canonicalCall = source.canonical_call_id || selected.canonical_call_id || null;
    if (cleanView === 'original_estimate' && canonicalCall) {
      const frozen = db.prepare("SELECT tariff_snapshot_id FROM usage_price_evidence WHERE owner=? AND canonical_call_id=? AND view='original_estimate' ORDER BY created_at,observation_id LIMIT 1").get(cleanOwner, canonicalCall);
      if (frozen) effectiveSnapshot = tariff(frozen.tariff_snapshot_id);
      else if (metadata.tariff_snapshot_id && metadata.tariff_snapshot_id !== saved.tariff_snapshot_id) {
        const preserved = tariff(metadata.tariff_snapshot_id);
        if (preserved) effectiveSnapshot = preserved;
      }
    }
    if (!effectiveSnapshot || normalizeUsageProvider(effectiveSnapshot.provider) !== provider || effectiveSnapshot.route !== saved.route
      || effectiveSnapshot.served_model !== saved.served_model || effectiveSnapshot.billing_basis !== saved.billing_basis) {
      return { unavailable: true, reason: 'original_tariff_inapplicable', changed: false };
    }
    const recomputed = priceCanonicalUsage(committedUsage, effectiveSnapshot, priceContext);
    const actualAttempt = source.attempt_id == null ? null : token(source.attempt_id, 'attemptId');
    if (attemptId != null && token(attemptId, 'attemptId') !== actualAttempt) throw new TypeError('attempt does not match observation');
    if (!actualAttempt) throw new TypeError('price evidence requires an attempt observation');
    const tariffPayload = JSON.stringify(stable(effectiveSnapshot));
    const payload = JSON.stringify(stable(recomputed));
    const run = () => {
      const existing = db.prepare('SELECT payload_json FROM usage_price_evidence WHERE owner=? AND observation_id=? AND view=?').get(cleanOwner, observation, cleanView);
      if (existing && existing.payload_json !== payload) throw conflict('immutable price evidence conflict');
      const found = db.prepare('SELECT payload_json FROM usage_tariff_snapshots WHERE owner=? AND id=?').get(cleanOwner, effectiveSnapshot.tariff_snapshot_id);
      if (found && found.payload_json !== tariffPayload) throw conflict('tariff snapshot identity conflict');
      if (!found) saveTariffSnapshot(effectiveSnapshot);
      if (!existing) db.prepare('INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(cleanOwner, observation, actualAttempt, cleanView, effectiveSnapshot.tariff_snapshot_id, payload, timestamp(), canonicalCall, recomputed.currency, recomputed.complete ? 1 : 0, recomputed.known_estimate_decimal, 2);
      return { ...recomputed, changed: !existing || !found };
    };
    return run();
  }
  function getPriceEvidence(observationIds, { view = 'original_estimate' } = {}) {
    const missing = legacy({ evidence: [] }); if (missing) return missing; const ids = [...new Set((Array.isArray(observationIds) ? observationIds : []).map((id) => token(id, 'observationId')))]; if (ids.length > MAX_BATCH) throw new RangeError('observationIds exceeds 500'); if (!ids.length) return { available: true, evidence: [] };
    const rows = db.prepare(`SELECT * FROM usage_price_evidence WHERE owner=? AND view=? AND observation_id IN (${ids.map(() => '?').join(',')})`).all(cleanOwner, token(view, 'view', true, 40), ...ids);
    return { available: true, evidence: rows.map((row) => ({ observation_id: row.observation_id, attempt_id: row.attempt_id, tariff_snapshot_id: row.tariff_snapshot_id, canonical_call_id: row.canonical_call_id, ...JSON.parse(row.payload_json) })) };
  }
  function getOriginalTariffForAttempt(attemptId) { const missing = legacy({ tariff_snapshot: null }); if (missing) return missing; const row = db.prepare("SELECT tariff_snapshot_id FROM usage_price_evidence WHERE owner=? AND attempt_id=? AND view='original_estimate' ORDER BY created_at, observation_id LIMIT 1").get(cleanOwner, token(attemptId, 'attemptId')); return { available: true, tariff_snapshot: row ? tariff(row.tariff_snapshot_id) : null }; }
  function getOriginalTariffForCall(canonicalCallId) { const missing = legacy({ tariff_snapshot: null }); if (missing) return missing; const row = db.prepare("SELECT tariff_snapshot_id FROM usage_price_evidence WHERE owner=? AND canonical_call_id=? AND view='original_estimate' ORDER BY created_at, observation_id LIMIT 1").get(cleanOwner, token(canonicalCallId, 'canonicalCallId')); return { available: true, tariff_snapshot: row ? tariff(row.tariff_snapshot_id) : null }; }
  function readCanonical(filters = {}) { ready(); return readCanonicalUsage({ db, owner: cleanOwner, ...filters }); }
  function saveBudgetTarget(input, { expectedVersion } = {}) {
    ready(); let normalizeBudgetTarget; try { ({ normalizeBudgetTarget } = require('./usage-budget')); } catch { throw new Error('usage budget normalizer unavailable'); }
    const normalized = normalizeBudgetTarget({ ...input, effective_from: input?.effective_from || timestamp() });
    const target = { ...normalized, session_id: normalized.session_id || (normalized.scope_kind === 'session' ? normalized.scope_identity : null) };
    const expected = expectedVersion == null ? null : integer(expectedVersion, 'expectedVersion', { min: 0 });
    const tx = db.transaction(() => {
      const current = db.prepare('SELECT MAX(version) AS version FROM usage_budget_targets WHERE owner=? AND budget_id=?').get(cleanOwner, target.budget_id).version || 0;
      if (expected !== null && current !== expected) throw conflict('budget target version conflict');
      if (target.version !== current + 1) throw conflict('budget target version must be current plus one');
      if (target.scope_kind === 'prompt_tree' || target.scope_kind === 'session') {
        const fence = db.prepare("SELECT 1 FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id IN (?, '*')").get(cleanOwner, target.session_id, target.scope_kind === 'prompt_tree' ? target.scope_identity : '*');
        if (fence) throw Object.assign(new Error('budget target rejected by purge fence'), { code: 'USAGE_PURGED' });
      }
      db.prepare('INSERT INTO usage_budget_targets(owner,budget_id,version,session_id,scope_kind,scope_identity,effective_from,payload_json) VALUES(?,?,?,?,?,?,?,?)').run(cleanOwner, target.budget_id, target.version, target.session_id, target.scope_kind, target.scope_identity, target.effective_from, JSON.stringify(stable(target)));
      return target;
    }); return tx();
  }
  function listBudgetTargets({ sessionId, budgetId, limit = 100, history = false } = {}) {
    const missing = legacy({ targets: [], has_more: false }); if (missing) return missing;
    const take = Math.min(MAX_BATCH, Math.max(1, integer(limit, 'limit', { min: 1 })));
    const id = sessionId == null ? null : token(sessionId, 'sessionId');
    const rows = db.prepare('SELECT payload_json FROM usage_budget_targets WHERE owner=? ORDER BY budget_id,version DESC').all(cleanOwner).map((r) => JSON.parse(r.payload_json));
    const scoped = rows.filter((target) => !budgetId || target.budget_id === token(budgetId, 'budgetId')).filter((target) => !id || target.session_id === id || target.scope_identity === id || target.session_ids?.includes(id));
    const selected = history ? scoped : scoped.filter((target, index) => index === scoped.findIndex((item) => item.budget_id === target.budget_id));
    return { available: true, targets: selected.slice(0, take), has_more: selected.length > take };
  }
  function getBudgetTarget(budgetId, { version } = {}) { const missing = legacy({ target: null }); if (missing) return missing; const row = version == null ? db.prepare('SELECT payload_json FROM usage_budget_targets WHERE owner=? AND budget_id=? ORDER BY version DESC LIMIT 1').get(cleanOwner, token(budgetId, 'budgetId')) : db.prepare('SELECT payload_json FROM usage_budget_targets WHERE owner=? AND budget_id=? AND version=?').get(cleanOwner, token(budgetId, 'budgetId'), integer(version, 'version', { min: 1 })); return { available: true, target: row ? JSON.parse(row.payload_json) : null }; }
  function saveBillingReport(report) { ready(); const reportId = token(report?.report_id, 'report_id'); const revision = integer(report?.revision, 'revision', { min: 1 }); const scope = report?.scope; if (!scope || typeof scope !== 'object') throw new TypeError('billing report scope is required'); const scopeFields = ['provider', 'billing_basis', 'from', 'to', 'account_scope', 'project_id', 'served_model', 'session_id', 'provider_api', 'billing_provider', 'service_tier', 'speed_tier', 'processing_geo', 'pricing_region', 'context_regime', 'rate_plan', 'route']; if (Object.keys(scope).some(key => !scopeFields.includes(key))) throw new TypeError('unsupported billing scope dimension'); const currency = token(report.currency, 'currency', true, 3); if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError('invalid currency'); const payload = { report_id: reportId, revision, amount_decimal: decimal(report.amount_decimal), currency, scope: { provider: token(scope.provider, 'scope.provider'), billing_basis: token(scope.billing_basis, 'scope.billing_basis'), from: iso(scope.from, 'scope.from'), to: iso(scope.to, 'scope.to') }, source: safeUrl(report.source) }; if (Date.parse(payload.scope.to) <= Date.parse(payload.scope.from)) throw new TypeError('invalid report period'); for (const key of scopeFields.filter(key => !['provider', 'billing_basis', 'from', 'to'].includes(key))) if (scope[key] != null) payload.scope[key] = token(scope[key], `scope.${key}`); const json = JSON.stringify(stable(payload)); const old = db.prepare('SELECT payload_json FROM usage_billing_reports WHERE owner=? AND report_id=? AND revision=?').get(cleanOwner, reportId, revision); if (old && old.payload_json !== json) throw conflict('billing report revision conflict'); if (!old) db.prepare('INSERT INTO usage_billing_reports(owner,report_id,revision,payload_json,created_at) VALUES(?,?,?,?,?)').run(cleanOwner, reportId, revision, json, timestamp()); return payload; }
  function listBillingReports({ limit = 100 } = {}) { const missing = legacy({ reports: [] }); if (missing) return missing; return { available: true, reports: db.prepare('SELECT payload_json FROM usage_billing_reports WHERE owner=? ORDER BY created_at DESC,report_id,revision DESC LIMIT ?').all(cleanOwner, Math.min(MAX_BATCH, Math.max(1, integer(limit, 'limit', { min: 1 })))).map((r) => JSON.parse(r.payload_json)) }; }
  function putJob(job) { db.prepare('INSERT INTO usage_reporting_jobs(owner,job_id,kind,session_id,prompt_id,status,payload_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)').run(cleanOwner, job.job_id, job.kind, job.session_id || null, job.prompt_id || null, job.status, JSON.stringify(stable(job.payload)), timestamp(), job.expires_at || null); }
  function createExportSnapshot({ jobId, filters = {}, format = 'json', ttlMs = 86400000, maxRows = MAX_ROWS } = {}) {
    ready();
    const id = token(jobId || crypto.randomUUID(), 'jobId');
    if (!['json', 'csv'].includes(format)) throw new TypeError('invalid export format');
    const cleanFilters = normalizeExportFilters(filters);
    const cap = Math.min(MAX_ROWS, Math.max(1, integer(maxRows, 'maxRows', { min: 1 })));
    const request = { filters: cleanFilters, format, max_rows: cap };
    const requestJson = JSON.stringify(stable(request));
    const expiry = new Date(Date.parse(timestamp()) + Math.min(30 * 86400000, Math.max(1, integer(ttlMs, 'ttlMs', { min: 1 })))).toISOString();
    const tx = db.transaction(() => {
      const old = parse(db.prepare('SELECT * FROM usage_reporting_jobs WHERE owner=? AND job_id=?').get(cleanOwner, id));
      if (old) {
        if (old.kind !== 'export_snapshot' || old.status === 'purged' || (old.expires_at && Date.parse(old.expires_at) <= Date.parse(timestamp()))) throw conflict('export job cannot be recreated');
        if (old.payload.request_json !== requestJson) throw conflict('export job request conflict');
        return { job_id: id, ...old.payload, reused: true };
      }
      const calls = []; const observations = []; const proofRefs = {}; const snapshots = new Map(); let after = null; let previous = null; let truncated = false;
      const { priceView: selectedView, identityRevision: selectedIdentity, ...canonicalFilters } = cleanFilters;
      canonicalFilters.scope ||= cleanFilters.promptId ? 'prompt_tree' : cleanFilters.agentRunId ? 'agent_direct' : 'session';
      let selection = null;
      while (!truncated) {
        const page = readCanonicalUsage({ db, owner: cleanOwner, filters: canonicalFilters, limit: Math.min(MAX_BATCH, Math.max(1, cap - calls.length)), after, priceView: cleanFilters.priceView, groupLimit: 100 });
        selection ||= page;
        if (after && JSON.stringify(page.next_key) === JSON.stringify(after)) throw new Error('export cursor made no forward progress');
        for (const call of page.calls) {
          const raw = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(cleanOwner, call.observation_id);
          if (!raw) throw new Error('canonical export observation disappeared during snapshot');
          const pendingSnapshots = new Map(snapshots);
          if (call.price?.tariff_snapshot_id) {
            const snapshot = tariff(call.price.tariff_snapshot_id);
            if (!snapshot) throw new Error('canonical export tariff snapshot missing');
            pendingSnapshots.set(snapshot.tariff_snapshot_id, snapshot);
          }
          const physical = physicalRowsForCanonicalCall(db, cleanOwner, raw).map((member) => exportedObservation(member, cleanOwner));
          const candidateCalls = [...calls, call]; const candidateObservations = [...observations, ...physical.filter((member) => !observations.some((known) => known.id === member.id))];
          const candidateProofs = { ...proofRefs, ...(raw.source === 'usage_canonical' ? { [call.observation_id]: physical.map((member) => member.id) } : {}) };
          const candidateBundle = { schema_version: 2, mapping_version: 2, price_view: cleanFilters.priceView, calls: candidateCalls,
            observations: candidateObservations, proof_refs: candidateProofs, tariff_snapshots: [...pendingSnapshots.values()] };
          const estimated = bytes({ schema_version: 2, owner: cleanOwner, request_json: requestJson, filters: cleanFilters, calls: candidateCalls,
            totals: selection.totals, coverage: selection.coverage, by_role: selection.byRole, by_agent_model: selection.byAgentModel,
            tariff_snapshots: [...pendingSnapshots.values()], evidence_bundle: { ...candidateBundle, bundle_hash: '0'.repeat(64) } }) + 2048;
          if (calls.length >= cap || estimated > MAX_BYTES) { truncated = true; break; }
          calls.push(call); observations.splice(0, observations.length, ...candidateObservations); Object.assign(proofRefs, candidateProofs); snapshots.clear(); for (const [id, snapshot] of pendingSnapshots) snapshots.set(id, snapshot);
        }
        if (truncated || calls.length >= cap || !page.has_more) { truncated = truncated || page.has_more; break; }
        previous = after; after = page.next_key;
        if (!after || after === previous) throw new Error('export cursor made no forward progress');
      }
      const evidenceBundle = { schema_version: 2, mapping_version: 2, price_view: cleanFilters.priceView, calls, observations, proof_refs: proofRefs, tariff_snapshots: [...snapshots.values()] };
      evidenceBundle.bundle_hash = hash(evidenceBundle);
      const payload = { schema_version: 2, mapping_version: 2, identity_revision: cleanFilters.identityRevision ?? null, owner: cleanOwner, request_json: requestJson, filters: cleanFilters, format, occurrence_basis: 'occurred_at_half_open', owner_revision: selection?.revision || 0, revision_vector: { [cleanOwner]: selection?.revision || 0 }, price_view: cleanFilters.priceView,
        calls, totals: selection?.totals || null, coverage: selection?.coverage || null, by_role: selection?.byRole || [], by_agent_model: selection?.byAgentModel || [], tariff_snapshots: [...snapshots.values()], evidence_bundle: evidenceBundle,
        truncated, partial: truncated, status: truncated ? 'truncated' : 'complete', capacity: { max_rows: cap, max_bytes: MAX_BYTES, bytes: 0 } };
      payload.capacity.bytes = bytes(payload);
      if (payload.capacity.bytes > MAX_BYTES) throw new Error('export envelope exceeded its transport bound');
      putJob({ job_id: id, kind: 'export_snapshot', session_id: cleanFilters.sessionId || null, status: payload.status, payload, expires_at: expiry });
      return { job_id: id, ...payload, reused: false };
    }); return tx();
  }
  function readReportingJob(jobId) { const missing = legacy({ job: null }); if (missing) return missing; const row = parse(db.prepare('SELECT * FROM usage_reporting_jobs WHERE owner=? AND job_id=?').get(cleanOwner, token(jobId, 'jobId'))); if (!row) return { available: true, job: null }; if (row.status === 'purged' || (row.expires_at && Date.parse(row.expires_at) <= Date.parse(timestamp()))) return { available: true, job: { job_id: row.job_id, kind: row.kind, status: row.status === 'purged' ? 'purged' : 'expired' } }; return { available: true, job: { job_id: row.job_id, kind: row.kind, status: row.status, session_id: row.session_id, payload: row.payload, expires_at: row.expires_at } }; }
  function listReportingJobs({ sessionId, kind, limit = 100 } = {}) { const missing = legacy({ jobs: [] }); if (missing) return missing; const where = ['owner=?']; const args = [cleanOwner]; if (sessionId != null) { where.push('session_id=?'); args.push(token(sessionId, 'sessionId')); } if (kind != null) { where.push('kind=?'); args.push(token(kind, 'kind', true, 40)); } return { available: true, jobs: db.prepare(`SELECT job_id,kind,status,session_id,created_at,expires_at FROM usage_reporting_jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...args, Math.min(MAX_BATCH, Math.max(1, integer(limit, 'limit', { min: 1 })))) }; }
  function beginBackfillJob(input = {}) {
    ready();
    const jobId = token(input.jobId, 'jobId');
    const session = token(input.sessionId, 'sessionId');
    const stream = token(input.sourceStreamId, 'sourceStreamId', false);
    const fingerprint = token(input.sourceFingerprint, 'sourceFingerprint');
    const bundle = input.evidenceBundle == null ? null : verifiedBundle(input.evidenceBundle);
    const manifest = {
      source: token(input.source, 'source'), source_stream_id: stream,
      source_fingerprint: fingerprint, parser_version: token(input.parserVersion, 'parserVersion'),
      content_generation: integer(input.contentGeneration, 'contentGeneration'),
      source_incarnation: token(input.sourceIncarnation || stream || fingerprint, 'sourceIncarnation'),
      bundle_hash: bundle?.hash || null,
    };
    return db.transaction(() => {
      const prior = parse(db.prepare('SELECT * FROM usage_reporting_jobs WHERE owner=? AND job_id=?').get(cleanOwner, jobId));
      if (prior) {
        if (prior.kind !== 'backfill' || prior.status === 'purged' || prior.session_id !== session
          || JSON.stringify(stable(prior.payload.manifest || {})) !== JSON.stringify(stable(manifest))) {
          throw conflict('backfill job request conflict');
        }
        return { job_id: jobId, status: prior.status, payload: prior.payload, reused: true };
      }
      const fenced = db.prepare("SELECT 1 FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id='*'").get(cleanOwner, session);
      if (fenced) throw Object.assign(new Error('backfill rejected by purge fence'), { code: 'USAGE_PURGED' });
      const payload = { ...manifest, manifest, bundle: bundle?.body || null, cursor: null, accepted: 0, duplicates: 0, conflicts: 0, rejected: 0,
        recovered: 0, unrecoverable: 0, fenced: 0, conflicted: 0, witness: null };
      putJob({ job_id: jobId, kind: 'backfill', session_id: session, status: 'planned', payload });
      return { job_id: jobId, status: 'planned', payload };
    })();
  }
  function appendBackfillBatch({ jobId, observations, calls = [], cursor, sourceFingerprint, bundleHash } = {}) {
    ready();
    if (!Array.isArray(observations) || !Array.isArray(calls) || observations.length + calls.length > MAX_BATCH || bytes({ observations, calls, bundleHash }) > 2 * 1024 * 1024) {
      throw new RangeError('backfill batch exceeds bounds');
    }
    const id = token(jobId, 'jobId');
    const cleanCursor = {
      byte_offset: integer(cursor?.byte_offset, 'cursor.byte_offset'),
      record_index: integer(cursor?.record_index, 'cursor.record_index'),
      source_incarnation: token(cursor?.source_incarnation, 'cursor.source_incarnation'),
    };
    if (cleanCursor.byte_offset === null || cleanCursor.record_index === null) throw new TypeError('backfill cursor is required');
    const fingerprint = token(sourceFingerprint, 'sourceFingerprint');
    const sanitized = observations.map((item) => {
      if (item?.owner != null && item.owner !== cleanOwner) throw new TypeError('backfill owner mismatch');
      return sanitizeUsageObservation(item, { owner: cleanOwner });
    });
    const batchHash = hash({ observations: sanitized, calls, bundle_hash: bundleHash || null });
    return db.transaction(() => {
      const row = parse(db.prepare("SELECT * FROM usage_reporting_jobs WHERE owner=? AND job_id=? AND kind='backfill'").get(cleanOwner, id));
      if (!row || ['paused', 'failed', 'purged'].includes(row.status)) throw new TypeError('backfill job is not writable');
      if (row.payload.source_fingerprint !== fingerprint || cleanCursor.source_incarnation !== row.payload.source_incarnation) {
        throw conflict('backfill source identity changed');
      }
      if (row.payload.bundle_hash !== (bundleHash || null)) throw conflict('backfill evidence bundle changed');
      const old = row.payload.cursor;
      if (old && old.byte_offset === cleanCursor.byte_offset && old.record_index === cleanCursor.record_index) {
        if (row.payload.witness?.hash !== batchHash) throw conflict('backfill batch witness conflict');
        return row.payload.witness.receipt;
      }
      if (row.status === 'complete_with_gaps' || (old && (cleanCursor.byte_offset < old.byte_offset
        || cleanCursor.record_index < old.record_index || (cleanCursor.byte_offset === old.byte_offset && cleanCursor.record_index <= old.record_index)))) {
        throw conflict('stale backfill cursor');
      }
      const full = row.payload.bundle ? verifiedBundle({ ...row.payload.bundle, bundle_hash: row.payload.bundle_hash }) : null;
      if (full && full.hash !== bundleHash) throw conflict('backfill evidence bundle changed');
      const callByObservation = new Map(calls.map((call) => [call?.observation_id, call]));
      const healthy = [];
      let rejected = 0;
      for (const item of sanitized) {
        if (item.session_id !== row.session_id || item.source !== row.payload.source
          || (item.source_stream_id ?? null) !== row.payload.source_stream_id
          || (item.content_generation ?? null) !== row.payload.content_generation) {
          throw new TypeError('backfill observation escapes manifest');
        }
        const fences = db.prepare('SELECT content_generation FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id IN (?,?)')
          .all(cleanOwner, row.session_id, item.origin_prompt_id || '', '*');
        if (fences.some((fence) => item.content_generation == null || fence.content_generation == null || item.content_generation <= fence.content_generation)) rejected++;
        else {
          const call = callByObservation.get(item.id);
          if (full) {
            const exported = full.observations.get(item.id);
            const referencedByCanonical = Object.values(full.proofs).some((members) => members.includes(item.id));
            if (!exported || JSON.stringify(stable(exported)) !== JSON.stringify(stable(item)) || (!call && !referencedByCanonical)
              || (call && JSON.stringify(stable(full.calls.get(item.id))) !== JSON.stringify(stable(call)))) throw conflict('backfill batch is not a member of its evidence bundle');
          } else if (call) throw new TypeError('legacy observation-only backfill cannot include price evidence');
          healthy.push({ item, call });
        }
      }
      const result = healthy.length ? usage.recordObservations(healthy.map(({ item }) => item)) : { inserted: 0, duplicates: 0, conflicts: [] };
      if (result.conflicts.length) throw conflict('backfill source conflict');
      let recovered = 0; let unrecoverable = 0; let evidenceChanged = false;
      for (const { item, call } of healthy) {
        if (!call?.price) { unrecoverable += 1; continue; }
        if (call.price.view !== 'original_estimate') throw new TypeError('backfill only restores original tariff evidence');
        const snapshot = full?.snapshots.get(call.price.tariff_snapshot_id);
        if (!snapshot) { unrecoverable += 1; continue; }
        const historicalTariff = item.accounting_metadata?.tariff_snapshot_id;
        if (historicalTariff && historicalTariff !== snapshot.tariff_snapshot_id) { unrecoverable += 1; continue; }
        const estimate = priceCanonicalUsage(item.usage, snapshot, { view: 'original_estimate', billingDimensions: item.billing_dimensions, occurredAt: item.occurred_at });
        if (estimate.known_estimate_decimal !== call.price.amount || estimate.currency !== call.price.currency
          || JSON.stringify(stable(estimate.components)) !== JSON.stringify(stable(call.price.components))) throw conflict('backfill price evidence does not recompute from the frozen tariff');
        const saved = savePriceEvidence({ observationId: item.id, attemptId: item.attempt_id, view: 'original_estimate', snapshot, estimate, usage: item.usage }, { transactionNeutral: true });
        if (saved.unavailable) { unrecoverable += 1; continue; }
        evidenceChanged = evidenceChanged || saved.changed === true;
        recovered += 1;
      }
      if (!result.changed && evidenceChanged) usage.advanceRevision(true);
      const receipt = { job_id: id, status: 'running', ...result, new: result.inserted, fenced: rejected, recovered, unrecoverable, conflicted: 0, rejected_fenced: rejected, cursor: cleanCursor };
      row.payload.cursor = cleanCursor;
      row.payload.accepted += result.inserted;
      row.payload.duplicates += result.duplicates;
      row.payload.conflicts += result.conflicts.length;
      row.payload.rejected += rejected;
      row.payload.recovered += recovered; row.payload.unrecoverable += unrecoverable; row.payload.fenced += rejected;
      row.payload.witness = { hash: batchHash, receipt };
      db.prepare('UPDATE usage_reporting_jobs SET status=?,payload_json=? WHERE owner=? AND job_id=?')
        .run('running', JSON.stringify(stable(row.payload)), cleanOwner, id);
      return receipt;
    })();
  }
  function setBackfillState(jobId, state) {
    ready();
    const id = token(jobId, 'jobId');
    if (!BACKFILL_STATES.has(state)) throw new TypeError('invalid backfill state');
    return db.transaction(() => {
      const row = db.prepare("SELECT status FROM usage_reporting_jobs WHERE owner=? AND job_id=? AND kind='backfill'").get(cleanOwner, id);
      if (!row) throw new TypeError('backfill job not found');
      if (row.status === state) return { job_id: id, status: state, reused: true };
      if (!TRANSITIONS[row.status]?.has(state)) throw new TypeError('invalid backfill state transition');
      db.prepare('UPDATE usage_reporting_jobs SET status=? WHERE owner=? AND job_id=?').run(state, cleanOwner, id);
      return { job_id: id, status: state };
    })();
  }
  function purge({ sessionId, promptIds = [], turnIds = [], contentGeneration } = {}) {
    ready();
    const session = token(sessionId, 'sessionId');
    if (!Array.isArray(promptIds) || promptIds.length > MAX_BATCH) throw new TypeError('invalid promptIds');
    const prompts = [...new Set(promptIds.map((id) => token(id, 'promptId')))];
    const wholeSession = prompts.length === 0 && turnIds.length === 0;
    const affected = (row, ids = new Set(), pairs = new Set()) => row && row.session_id === session
      && (wholeSession || prompts.includes(row.origin_prompt_id) || ids.has(row.observation_id || row.id)
        || pairs.has(`${row.source || ''}\u0000${row.source_record_id || ''}`));
    return db.transaction(() => {
      const turnPurge = require('./usage-turn-purge');
      turnPurge.createUsageTurnPurgeTargets(db, { owner: cleanOwner, sessionId: session, promptIds: prompts, turnIds, generation: contentGeneration ?? null });
      const targetWhere = wholeSession ? '1' : `o.origin_prompt_id IN (${prompts.map(() => '?').join(',')}) OR EXISTS (SELECT 1 FROM temp.usage_turn_purge_targets t WHERE t.source=o.source AND t.source_record_id=o.source_record_id)`;
      const targetCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_observations o WHERE o.owner=? AND o.session_id=? AND (${targetWhere})`).get(cleanOwner, session, ...(wholeSession ? [] : prompts)).n || 0);
      if (targetCount > turnPurge.MAX_TARGETS) throw Object.assign(new RangeError(`usage reporting purge target set exceeds ${turnPurge.MAX_TARGETS}`), { code: 'USAGE_PURGE_TARGETS_TOO_LARGE' });
      const removedRows = db.prepare(`SELECT o.observation_id,o.source,o.source_record_id,o.origin_prompt_id,o.attempt_id,o.served_model,o.accounting_metadata_json
        FROM usage_observations o WHERE o.owner=? AND o.session_id=? AND (${targetWhere})`)
        .all(cleanOwner, session, ...(wholeSession ? [] : prompts));
      const removed = removedRows.filter((row) => row.attempt_id).map((row) => ({ served_model: row.served_model, route_id: row.accounting_metadata_json ? JSON.parse(row.accounting_metadata_json).route_id || null : null }));
      const targetIds = new Set(removedRows.map((row) => row.observation_id));
      const targetPairs = new Set(removedRows.map((row) => `${row.source}\u0000${row.source_record_id}`));
      db.exec('DROP TABLE IF EXISTS temp.usage_turn_purge_observation_ids; CREATE TEMP TABLE usage_turn_purge_observation_ids(observation_id TEXT PRIMARY KEY) WITHOUT ROWID;');
      const addId = db.prepare('INSERT OR IGNORE INTO temp.usage_turn_purge_observation_ids(observation_id) VALUES(?)');
      for (const id of targetIds) addId.run(id);
      const result = usage.purge({ sessionId: session, promptIds: prompts, turnIds, contentGeneration });
      db.prepare('DELETE FROM usage_price_evidence WHERE owner=? AND observation_id NOT IN (SELECT observation_id FROM usage_observations WHERE owner=?)')
        .run(cleanOwner, cleanOwner);
      if (removedRows.length) {
        const ids = removedRows.map((row) => row.observation_id);
        db.prepare(`DELETE FROM usage_call_links WHERE owner=? AND (local_observation_id IN (${ids.map(() => '?').join(',')}) OR equivalent_observation_id IN (${ids.map(() => '?').join(',')}))`).run(cleanOwner, ...ids, ...ids);
      }
      const jobs = db.prepare("SELECT * FROM usage_reporting_jobs WHERE owner=? AND status!='purged'").all(cleanOwner);
      for (const row of jobs) {
        const payload = JSON.parse(row.payload_json);
        const intersects = row.kind === 'export_snapshot'
          ? Array.isArray(payload.calls) && payload.calls.some((item) => affected(item, targetIds, targetPairs))
          : row.kind === 'backfill'
            ? row.session_id === session && (wholeSession || !payload.bundle || (payload.bundle.observations || []).some((item) => affected(item, targetIds, targetPairs)))
            : row.session_id === session && (wholeSession || (row.prompt_id && prompts.includes(row.prompt_id)));
        if (intersects) db.prepare("UPDATE usage_reporting_jobs SET status='purged',payload_json='{}',session_id=NULL,prompt_id=NULL,expires_at=NULL WHERE owner=? AND job_id=?")
          .run(cleanOwner, row.job_id);
      }
      if (targetIds.size) db.prepare(`DELETE FROM usage_call_links WHERE owner=? AND (
        local_observation_id IN (SELECT observation_id FROM temp.usage_turn_purge_observation_ids) OR
        equivalent_observation_id IN (SELECT observation_id FROM temp.usage_turn_purge_observation_ids))`).run(cleanOwner);
      const targets = db.prepare('SELECT * FROM usage_budget_targets WHERE owner=?').all(cleanOwner);
      for (const row of targets) {
        const target = JSON.parse(row.payload_json);
        const exactPrompt = target.scope_kind === 'prompt_tree' && target.session_id === session;
        const exactSession = target.scope_kind === 'session' && target.scope_identity === session;
        if ((exactPrompt && (wholeSession || prompts.includes(target.scope_identity))) || (wholeSession && exactSession)) {
          db.prepare('DELETE FROM usage_budget_targets WHERE owner=? AND budget_id=? AND version=?').run(cleanOwner, row.budget_id, row.version);
          continue;
        }
        const projectContains = target.scope_kind === 'project' && (target.session_ids || []).includes(session);
        const modelOrRouteAffected = (target.scope_kind === 'model' && removed.some((item) => !item.served_model || item.served_model === target.scope_identity))
          || (target.scope_kind === 'route' && removed.some((item) => !item.route_id || item.route_id === target.scope_identity));
        if (exactSession || projectContains || modelOrRouteAffected) {
          if (wholeSession && projectContains) target.session_ids = target.session_ids.filter((id) => id !== session);
          target.historical_evidence_gap = true;
          target.evidence_gap_reason = 'usage_history_purged';
          db.prepare('UPDATE usage_budget_targets SET payload_json=? WHERE owner=? AND budget_id=? AND version=?')
            .run(JSON.stringify(stable(target)), cleanOwner, row.budget_id, row.version);
        }
      }
      // A tariff is immutable shared evidence; remove it only after every evidence
      // view that references it has been removed.
      db.prepare('DELETE FROM usage_tariff_snapshots WHERE owner=? AND id NOT IN (SELECT tariff_snapshot_id FROM usage_price_evidence WHERE owner=?)').run(cleanOwner, cleanOwner);
      return result;
    })();
  }
  function prune({ before } = {}) {
    ready();
    const cutoff = iso(before, 'before');
    const current = timestamp();
    return db.transaction(() => {
      const jobs = db.prepare("DELETE FROM usage_reporting_jobs WHERE owner=? AND created_at<? AND status IN ('complete_with_gaps','failed','purged','complete','partial') AND (kind='backfill' OR status='purged' OR (expires_at IS NOT NULL AND expires_at<=?))")
        .run(cleanOwner, cutoff, current).changes;
      const prices = db.prepare('DELETE FROM usage_price_evidence WHERE owner=? AND created_at<? AND observation_id NOT IN (SELECT observation_id FROM usage_observations WHERE owner=?)')
        .run(cleanOwner, cutoff, cleanOwner).changes;
      const tariffs = db.prepare('DELETE FROM usage_tariff_snapshots WHERE owner=? AND created_at<? AND id NOT IN (SELECT tariff_snapshot_id FROM usage_price_evidence WHERE owner=?)')
        .run(cleanOwner, cutoff, cleanOwner).changes;
      return { jobs, prices, tariffs };
    })();
  }
  return { available, ensureSchema: () => ensureUsageReportingSchema(db), saveTariffSnapshot, getTariffSnapshot, savePriceEvidence, getPriceEvidence, getOriginalTariffForAttempt, getOriginalTariffForCall, readCanonicalUsage: readCanonical, saveBudgetTarget, listBudgetTargets, getBudgetTarget, saveBillingReport, listBillingReports, createExportSnapshot, readReportingJob, listReportingJobs, beginBackfillJob, appendBackfillBatch, setBackfillState, purge, prune };
}

module.exports = { createUsageReportingStore };
