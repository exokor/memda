'use strict';

const { validateWorkerRouteCapability } = require('./model-worker-capability-schema');
const MAX_WORKER_ROUTE_CAPABILITIES = 500;

// Route capability records are their own persistence domain so the large model
// registry module and frozen brain facade stay within their size contracts.
function createWorkerRouteCapabilitiesModule({ getDb }) {
  function _workerRouteCapabilityFromRow(row, now = Date.now()) {
    const capabilities = JSON.parse(row.capabilities_json || '{}');
    const evidence = JSON.parse(row.evidence_json || '{}');
    const expired = !Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= now;
    const state = row.state === 'quarantined' ? 'quarantined' : expired ? 'unknown' : row.state;
    return {
      provider_id: row.provider_id,
      model_id: row.model_id,
      harness: row.harness,
      state,
      revision: row.revision,
      expires_at: row.expires_at,
      generation_protocol: expired ? null : (capabilities.generation_protocol ?? null),
      count_tokens_mode: expired ? null : (capabilities.count_tokens_mode ?? null),
      max_output_tokens: expired ? null : (capabilities.max_output_tokens ?? null),
      reasoning_field: expired ? null : (capabilities.reasoning_field ?? null),
      reasoning_replay: expired ? null : (capabilities.reasoning_replay ?? null),
      count_tokenizer: expired ? null : (capabilities.count_tokenizer ?? null),
      effort_params: expired ? null : (capabilities.effort_params ?? null),
      default_effort: expired ? null : (capabilities.default_effort ?? null),
      evidence,
    };
  }

  function _stableCapabilityJson(value) {
    if (Array.isArray(value)) return `[${value.map(_stableCapabilityJson).join(',')}]`;
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${_stableCapabilityJson(value[key])}`).join(',')}}`;
  }

  function upsertWorkerRouteCapability(input = {}) {
    const record = validateWorkerRouteCapability(input);
    const now = new Date().toISOString();
    const db = getDb();
    const write = db.transaction(() => {
    const current = db.prepare(`
      SELECT provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json
        FROM worker_route_capabilities WHERE provider_id = ? AND model_id = ? AND harness = ?
    `).get(record.provider_id, record.model_id, record.harness);
    if (current && record.revision < current.revision) throw new Error('worker capability revision must increase');
    if (current && record.revision === current.revision) {
      const currentCapabilities = JSON.parse(current.capabilities_json);
      if (currentCapabilities.default_effort === undefined) currentCapabilities.default_effort = null;
      if (currentCapabilities.reasoning_replay === undefined) currentCapabilities.reasoning_replay = null;
      if (currentCapabilities.count_tokenizer === undefined) currentCapabilities.count_tokenizer = null;
      const same = current.state === record.state && current.expires_at === record.expires_at
        && _stableCapabilityJson(currentCapabilities) === _stableCapabilityJson(record.capabilities)
        && _stableCapabilityJson(JSON.parse(current.evidence_json)) === _stableCapabilityJson(record.evidence);
      if (!same) throw new Error('worker capability revision already exists with different content');
      return _workerRouteCapabilityFromRow(current);
    }
    db.prepare(`
      INSERT INTO worker_route_capabilities (
        provider_id, model_id, harness, state, revision, expires_at,
        capabilities_json, evidence_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_id, model_id, harness) DO UPDATE SET
        state = excluded.state, revision = excluded.revision, expires_at = excluded.expires_at,
        capabilities_json = excluded.capabilities_json, evidence_json = excluded.evidence_json,
        updated_at = excluded.updated_at
    `).run(record.provider_id, record.model_id, record.harness, record.state, record.revision,
      record.expires_at, JSON.stringify(record.capabilities), JSON.stringify(record.evidence), now, now);
    db.prepare(`
      INSERT INTO worker_route_capability_evidence
        (provider_id, model_id, harness, revision, state, evidence_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(record.provider_id, record.model_id, record.harness, record.revision,
      record.state, JSON.stringify(record.evidence), now);
    return getWorkerRouteCapability(record.provider_id, record.model_id, record.harness);
    });
    return write.immediate();
  }

  function listWorkerRouteCapabilityEvidence(providerId, modelId, harness) {
    if (typeof providerId !== 'string' || !providerId.trim() || providerId !== providerId.trim()) throw new TypeError('provider_id must be an exact non-empty string');
    if (typeof modelId !== 'string' || !modelId.trim() || modelId !== modelId.trim()) throw new TypeError('model_id must be an exact non-empty string');
    if (!['claude-code', 'codex-cli'].includes(harness)) throw new TypeError('invalid harness');
    return getDb().prepare(`
      SELECT provider_id, model_id, harness, revision, state, evidence_json, recorded_at
        FROM worker_route_capability_evidence
       WHERE provider_id = ? AND model_id = ? AND harness = ?
       ORDER BY revision DESC LIMIT 100
    `).all(providerId, modelId, harness).map((row) => ({
      provider_id: row.provider_id,
      model_id: row.model_id,
      harness: row.harness,
      revision: row.revision,
      state: row.state,
      evidence: JSON.parse(row.evidence_json),
      recorded_at: row.recorded_at,
    }));
  }

  function getWorkerRouteCapability(providerId, modelId, harness) {
    if (typeof providerId !== 'string' || !providerId.trim() || providerId !== providerId.trim()) throw new TypeError('provider_id must be an exact non-empty string');
    if (typeof modelId !== 'string' || !modelId.trim() || modelId !== modelId.trim()) throw new TypeError('model_id must be an exact non-empty string');
    if (!['claude-code', 'codex-cli'].includes(harness)) throw new TypeError('invalid harness');
    const row = getDb().prepare(`
      SELECT provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json
        FROM worker_route_capabilities WHERE provider_id = ? AND model_id = ? AND harness = ?
    `).get(providerId, modelId, harness);
    return row ? _workerRouteCapabilityFromRow(row) : null;
  }

  function listWorkerRouteCapabilities({ provider_id, model_id, harness } = {}) {
    const where = [];
    const values = [];
    if (provider_id !== undefined) {
      if (typeof provider_id !== 'string' || !provider_id.trim() || provider_id !== provider_id.trim()) throw new TypeError('provider_id must be an exact non-empty string');
      where.push('provider_id = ?'); values.push(provider_id);
    }
    if (model_id !== undefined) {
      if (typeof model_id !== 'string' || !model_id.trim() || model_id !== model_id.trim()) throw new TypeError('model_id must be an exact non-empty string');
      where.push('model_id = ?'); values.push(model_id);
    }
    if (harness !== undefined) {
      if (!['claude-code', 'codex-cli'].includes(harness)) throw new TypeError('invalid harness');
      where.push('harness = ?'); values.push(harness);
    }
    const sql = `SELECT provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json
      FROM worker_route_capabilities${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY provider_id, model_id, harness LIMIT ${MAX_WORKER_ROUTE_CAPABILITIES + 1}`;
    const rows = getDb().prepare(sql).all(...values);
    if (rows.length > MAX_WORKER_ROUTE_CAPABILITIES) {
      const error = new Error('Worker route capability list exceeds 500 records');
      error.code = 'WORKER_ROUTE_CAPABILITIES_OVERFLOW';
      throw error;
    }
    return rows.map((row) => _workerRouteCapabilityFromRow(row));
  }

  return { getWorkerRouteCapability, listWorkerRouteCapabilities, listWorkerRouteCapabilityEvidence, upsertWorkerRouteCapability };
}

module.exports = createWorkerRouteCapabilitiesModule;
