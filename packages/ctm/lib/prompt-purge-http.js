'use strict';

function _json(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function _header(req, name) {
  const value = req?.headers?.[String(name).toLowerCase()];
  return Array.isArray(value) ? value[0] : String(value || '').trim();
}

function _publicError(error) {
  const code = String(error?.code || 'prompt_purge_failed');
  const status = Number(error?.status || error?.statusCode)
    || (code === 'generation_changed' ? 409 : (code === 'active_turn' ? 423 : 503));
  return {
    status,
    body: {
      error: code,
      code,
      retryable: !!error?.retryable,
      ...(Array.isArray(error?.remediation) ? { remediation: error.remediation.slice(0, 12).map(String) } : {}),
    },
  };
}

async function handlePromptPurgePreflight(req, res, coordinator, params) {
  try {
    const result = await coordinator.preflight(params);
    return _json(res, 200, result, result.generationEtag ? { ETag: result.generationEtag } : {});
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

async function handlePromptPurgeReadiness(_req, res, coordinator, params) {
  try {
    return _json(res, 200, await coordinator.readiness(params));
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

async function handlePromptPurgeDelete(req, res, coordinator, params) {
  const hasBody = Number(_header(req, 'content-length') || 0) > 0 || !!_header(req, 'transfer-encoding');
  if (hasBody) return _json(res, 400, { error: 'delete_body_not_allowed', code: 'delete_body_not_allowed' });
  const ifMatch = _header(req, 'if-match');
  const idempotencyKey = _header(req, 'idempotency-key');
  const intentId = _header(req, 'x-ctm-purge-intent');
  if (!ifMatch || !idempotencyKey || !intentId) {
    return _json(res, 400, {
      error: 'purge_headers_required',
      code: 'purge_headers_required',
      required: ['If-Match', 'Idempotency-Key', 'X-CTM-Purge-Intent'],
    });
  }
  try {
    const result = await coordinator.execute({
      ...params,
      ifMatch,
      idempotencyKey,
      intentId,
    });
    if (result?.complete) {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    return _json(res, 202, {
      status: 'deleting',
      phase: String(result?.phase || 'accepted'),
      job: String(result?.job || ''),
    });
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

async function handleLegacyPurgeMigrationStatus(_req, res, coordinator) {
  try {
    return _json(res, 200, await coordinator.legacyMigrationStatus());
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

async function handleLegacyPurgeMigrationPreflight(req, res, coordinator) {
  const hasBody = Number(_header(req, 'content-length') || 0) > 0 || !!_header(req, 'transfer-encoding');
  if (hasBody) return _json(res, 400, { error: 'migration_body_not_allowed', code: 'migration_body_not_allowed' });
  try {
    return _json(res, 200, await coordinator.legacyMigrationPreflight());
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

async function handleLegacyPurgeMigrationExecute(req, res, coordinator) {
  const hasBody = Number(_header(req, 'content-length') || 0) > 0 || !!_header(req, 'transfer-encoding');
  if (hasBody) return _json(res, 400, { error: 'migration_body_not_allowed', code: 'migration_body_not_allowed' });
  const intent = _header(req, 'x-ctm-legacy-purge-intent');
  if (!intent) {
    return _json(res, 400, {
      error: 'legacy_migration_intent_required',
      code: 'legacy_migration_intent_required',
    });
  }
  try {
    return _json(res, 200, await coordinator.executeLegacyMigration({ intent }));
  } catch (error) {
    const response = _publicError(error);
    return _json(res, response.status, response.body);
  }
}

module.exports = {
  handleLegacyPurgeMigrationExecute,
  handleLegacyPurgeMigrationPreflight,
  handleLegacyPurgeMigrationStatus,
  handlePromptPurgeDelete,
  handlePromptPurgePreflight,
  handlePromptPurgeReadiness,
};
