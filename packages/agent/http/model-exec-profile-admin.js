'use strict';

// Worker execution profiles: one record per (model identity, harness).
// GET/PUT/DELETE /api/models/exec-profiles[/:identity_id/:harness]. An absent
// row reads as the baseline. All writes go through brain/model-identity-store.
const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const store = require('../brain/model-identity-store');

const BASE_PATH = '/api/models/exec-profiles';
const ITEM_RE = /^\/api\/models\/exec-profiles\/([^/]+)\/([^/]+)$/;
const PUT_FIELDS = [
  'max_turns', 'max_provider_requests', 'max_output_tokens_total', 'deadline_ms',
  'no_progress_terminal_turns', 'source', 'evidence',
];

function decodeOnce(part) {
  try { return decodeURIComponent(part); } catch { return null; /* expected: malformed percent-encoding is a 400 */ }
}

function profileOrBaseline(db, identityId, harness) {
  return store.getExecProfile(db, identityId, harness)
    || { identity_id: identityId, harness, ...store.EXEC_PROFILE_BASELINE, evidence: {}, updated_at: null };
}

async function handleExecProfileAdminRoute({ req, res, p, m, brainApi } = {}) {
  const item = ITEM_RE.exec(p || '');
  if (p !== BASE_PATH && !item) return null;
  if (!['GET', 'PUT', 'DELETE'].includes(m)) return null;
  if (p === BASE_PATH && m !== 'GET') return null;
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  try {
    const db = brainApi.getDb();
    if (p === BASE_PATH) {
      return jsonResponse(res, 200, { ok: true, baseline: store.EXEC_PROFILE_BASELINE, profiles: store.listExecProfiles(db) });
    }
    const identityId = decodeOnce(item[1]);
    const harness = decodeOnce(item[2]);
    if (!identityId || !harness || !['claude-code', 'codex-cli'].includes(harness)) {
      return jsonResponse(res, 400, { error: 'exec_profile_invalid', message: 'harness: must be claude-code or codex-cli' });
    }
    if (m === 'GET') return jsonResponse(res, 200, { ok: true, profile: profileOrBaseline(db, identityId, harness) });
    if (m === 'DELETE') return jsonResponse(res, 200, store.deleteExecProfile(db, identityId, harness));
    let body;
    try {
      body = await readSmallJsonBody(req);
    } catch {
      return jsonResponse(res, 400, { error: 'exec_profile_invalid', message: 'body: must be a JSON object' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(res, 400, { error: 'exec_profile_invalid', message: 'body: must be a JSON object' });
    }
    const values = {};
    for (const key of PUT_FIELDS) values[key] = body[key];
    try {
      const result = store.putExecProfile(db, identityId, harness, values);
      return jsonResponse(res, 200, { ok: true, revision: result.revision });
    } catch (error) {
      if (error.code === 'exec_profile_invalid') return jsonResponse(res, 400, { error: 'exec_profile_invalid', message: error.message });
      if (error.code === 'exec_profile_identity_unknown') return jsonResponse(res, 404, { error: 'identity_not_found', message: error.message });
      throw error;
    }
  } catch (error) {
    return jsonResponse(res, 500, { error: error.message || 'exec profile admin failed' });
  }
}

module.exports = { handleExecProfileAdminRoute };
