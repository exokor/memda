'use strict';

const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const { probeWorkerCapability, ProbeError } = require('../llm/worker-capability-probe');

const BASE_PATH = '/api/models/worker-route-capabilities';
const POST_FIELDS = new Set([
  'provider_id', 'model_id', 'harness', 'state', 'revision', 'expires_at', 'capabilities', 'evidence',
]);
const PROBE_FIELDS = new Set(['provider_id', 'model_id', 'harness', 'generation_protocol']);
const CAPABILITY_FIELDS = [
  'generation_protocol', 'count_tokens_mode', 'max_output_tokens', 'reasoning_field', 'reasoning_replay', 'count_tokenizer', 'effort_params', 'default_effort',
];
const EVIDENCE_FIELDS = ['source', 'observed_at', 'checked_at', 'verifier', 'artifact_sha256'];

function publicRecord(row) {
  const capabilities = {};
  for (const key of CAPABILITY_FIELDS) if (Object.hasOwn(row, key)) capabilities[key] = row[key];
  const evidence = {};
  for (const key of EVIDENCE_FIELDS) if (Object.hasOwn(row.evidence || {}, key)) evidence[key] = row.evidence[key];
  return {
    provider_id: row.provider_id,
    model_id: row.model_id,
    harness: row.harness,
    state: row.state,
    revision: row.revision,
    expires_at: row.expires_at,
    capabilities,
    evidence,
  };
}

function validateIdentity(body) {
  for (const key of ['provider_id', 'model_id']) {
    if (typeof body[key] !== 'string' || !body[key].trim() || body[key] !== body[key].trim()) {
      throw new ProbeError(`${key} must be an exact non-empty string`, 400);
    }
  }
  if (!['claude-code', 'codex-cli'].includes(body.harness)) throw new ProbeError('harness must be claude-code or codex-cli', 400);
}

function publicEvidenceRecord(row) {
  const evidence = {};
  for (const key of EVIDENCE_FIELDS) if (Object.hasOwn(row.evidence || {}, key)) evidence[key] = row.evidence[key];
  return {
    provider_id: row.provider_id,
    model_id: row.model_id,
    harness: row.harness,
    revision: row.revision,
    state: row.state,
    recorded_at: row.recorded_at,
    evidence,
  };
}

async function handleWorkerCapabilityAdminRoute({ req, res, p, m, brainApi, url, fetchImpl } = {}) {
  if (p === `${BASE_PATH}/evidence` && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const identity = {
      provider_id: url?.searchParams.get('provider_id'),
      model_id: url?.searchParams.get('model_id'),
      harness: url?.searchParams.get('harness'),
    };
    try {
      validateIdentity(identity);
      const rows = brainApi.listWorkerRouteCapabilityEvidence(identity.provider_id, identity.model_id, identity.harness);
      return jsonResponse(res, 200, { evidence: rows.map(publicEvidenceRecord) });
    } catch (error) {
      return jsonResponse(res, error.status || 400, { error: error.message || 'Invalid worker capability identity' });
    }
  }
  if (p === BASE_PATH && m === 'GET') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    const providerId = url?.searchParams.get('provider_id');
    if (typeof providerId !== 'string' || !providerId.trim() || providerId !== providerId.trim()) {
      return jsonResponse(res, 400, { error: 'provider_id must be an exact non-empty string' });
    }
    try {
      const rows = brainApi.listWorkerRouteCapabilities({ provider_id: providerId });
      return jsonResponse(res, 200, { capabilities: rows.map(publicRecord) });
    } catch (error) {
      return jsonResponse(res, 400, { error: error.message });
    }
  }

  if (p === BASE_PATH && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      for (const key of Object.keys(body || {})) {
        if (!POST_FIELDS.has(key)) throw new ProbeError(`field ${key} is not allowed`, 400);
      }
      const row = brainApi.upsertWorkerRouteCapability(body);
      return jsonResponse(res, 200, { ok: true, capability: publicRecord(row) });
    } catch (error) {
      return jsonResponse(res, error.status || 400, { error: error.message || 'Invalid worker capability' });
    }
  }

  if (p === `${BASE_PATH}/probe` && m === 'POST') {
    if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
    try {
      const body = await readSmallJsonBody(req);
      for (const key of Object.keys(body || {})) {
        if (!PROBE_FIELDS.has(key)) throw new ProbeError(`field ${key} is not allowed`, 400);
      }
      validateIdentity(body || {});
      if (typeof body.generation_protocol !== 'string') throw new ProbeError('generation_protocol is required', 400);
      const provider = brainApi.getModelProviderWithKey(body.provider_id);
      if (!provider || provider.id !== body.provider_id) return jsonResponse(res, 404, { error: 'Provider not found' });
      const candidate = typeof brainApi.getWorkerRouteCapability === 'function'
        ? brainApi.getWorkerRouteCapability(body.provider_id, body.model_id, body.harness) : null;
      const result = await probeWorkerCapability({
        provider,
        model_id: body.model_id,
        harness: body.harness,
        generation_protocol: body.generation_protocol,
        candidate,
        fetchImpl,
      });
      return jsonResponse(res, 200, result);
    } catch (error) {
      return jsonResponse(res, error.status || 400, { error: error.message || 'Worker capability probe failed' });
    }
  }
  return false;
}

module.exports = { handleWorkerCapabilityAdminRoute, publicRecord };
