'use strict';

const fs = require('node:fs/promises');
const transcriptSource = require('./transcript-source');
const { buildConversationMaterialization } = require('./memda-conversation-materializer');
const { withTranscriptMutation } = require('./memda-transcript-mutation');
const {
  canonicalMaterializationMetrics,
  coverageStatusForEnvelope,
} = require('./memda-canonical-rollout');

function deleteError(code, message, status = 409, details) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.retryable = code === 'source_session_busy'
    || code === 'source_transcript_changed'
    || code === 'source_transcript_unavailable';
  if (details !== undefined) error.details = details;
  return error;
}

function stableStat(stat) {
  return {
    size: Number(stat?.size || 0),
    mtimeMs: Number(stat?.mtimeMs || 0),
  };
}

function sameStat(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

async function loadStableTranscript(source, { loadHistory, statTranscript }) {
  const stat = statTranscript || (async () => stableStat(await transcriptSource.statTranscriptOrThrow(source.jsonlPath)));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = stableStat(await stat(source.jsonlPath));
    const history = await loadHistory(source.jsonlPath);
    const after = stableStat(await stat(source.jsonlPath));
    if (Array.isArray(history) && sameStat(before, after)) return history;
    if (history === null) {
      throw deleteError(
        'source_transcript_unavailable', 'The complete source transcript is temporarily unavailable', 503,
      );
    }
  }
  throw deleteError(
    'source_transcript_changed', 'The source transcript changed while canonical history was being enrolled', 409,
  );
}

function buildEnvelope(history, source, conversationSessionId) {
  return buildConversationMaterialization(history, {
    sessionId: conversationSessionId,
    title: source.title || source.label || '',
  });
}

async function auditConversationSource({
  source,
  conversationSessionId,
  loadHistory,
  requestJson,
  statTranscript,
} = {}) {
  if (!source?.jsonlPath || typeof loadHistory !== 'function' || typeof requestJson !== 'function') {
    throw deleteError('source_transcript_unavailable', 'A complete live transcript is required for coverage audit', 503);
  }
  let envelope;
  try {
    const history = await loadStableTranscript(source, { loadHistory, statTranscript });
    envelope = buildEnvelope(history, source, conversationSessionId);
  } catch (error) {
    const status = coverageStatusForEnvelope({ error }, null);
    canonicalMaterializationMetrics.recordCoverage(status);
    return { status, error: { code: error.code || 'canonical_source_invalid', message: error.message } };
  }
  const basePath = `/api/memda/conversations/${encodeURIComponent(conversationSessionId)}`;
  const upstream = await requestJson(`${basePath}/materialization`, { method: 'GET' });
  if (upstream.status >= 500) {
    throw deleteError(
      upstream.json?.code || 'canonical_service_unavailable',
      upstream.json?.error || 'Memda coverage lookup failed', upstream.status,
    );
  }
  const coverage = upstream.status === 404 ? null : (upstream.json?.data || null);
  const status = coverageStatusForEnvelope(envelope, coverage);
  canonicalMaterializationMetrics.recordCoverage(status);
  return { status, envelope, coverage };
}

async function materializeConversationSource({
  source,
  conversationSessionId,
  loadHistory,
  requestJson,
  statTranscript,
  checkCoverage = true,
  withLease = true,
} = {}) {
  const run = async () => {
    let audit = null;
    let envelope;
    if (checkCoverage) {
      audit = await auditConversationSource({
        source, conversationSessionId, loadHistory, requestJson, statTranscript,
      });
      if (audit.status === 'complete') {
        return { replayed: true, coverage: audit.coverage, envelope: audit.envelope };
      }
      if (!audit.envelope) {
        throw deleteError(
          audit.error?.code || 'canonical_materialization_incomplete',
          audit.error?.message || 'The source transcript cannot be materialized', 409,
        );
      }
      envelope = audit.envelope;
    } else {
      const history = await loadStableTranscript(source, { loadHistory, statTranscript });
      envelope = buildEnvelope(history, source, conversationSessionId);
    }
    if (source.abortController) {
      throw deleteError('source_session_busy', 'A Memda turn started while history was being prepared', 409);
    }
    const startedAt = Date.now();
    const basePath = `/api/memda/conversations/${encodeURIComponent(conversationSessionId)}`;
    const materialized = await requestJson(`${basePath}/materialize`, {
      method: 'POST', body: { ...envelope, materializer: 'ctm' },
    });
    canonicalMaterializationMetrics.recordMaterialization({
      durationMs: Date.now() - startedAt, rows: envelope.source.row_count,
    });
    if (materialized.status < 200 || materialized.status >= 300
      || materialized.json?.data?.coverage?.status !== 'complete') {
      const code = materialized.json?.code || 'canonical_materialization_failed';
      canonicalMaterializationMetrics.recordConflict(code);
      throw deleteError(
        code,
        materialized.json?.error || 'Memda could not atomically enroll the complete transcript',
        Number(materialized.status) || 502,
        materialized.json?.details,
      );
    }
    canonicalMaterializationMetrics.recordCoverage('complete');
    return { ...materialized.json?.data, envelope, replayed: false };
  };
  return withLease ? withTranscriptMutation(source, 'canonical-prewarm', run) : run();
}

async function deleteConversationItemWithMaterialization({
  source,
  conversationSessionId,
  body,
  loadHistory,
  requestJson,
  statTranscript,
} = {}) {
  if (!source?.jsonlPath) {
    throw deleteError(
      'source_session_not_live', 'The source Memda transcript must be live before it can be materialized', 409,
    );
  }
  if (!body?.item_type || (!body.item_id && !body.source_message_id)) {
    throw deleteError(
      'canonical_item_identity_required', 'item_type and item_id or source_message_id are required', 400,
    );
  }
  if (!['turn', 'attempt'].includes(String(body.item_type))) {
    throw deleteError('canonical_item_type_invalid', 'item_type must be turn or attempt', 400);
  }
  if (typeof requestJson !== 'function') {
    throw deleteError('canonical_service_unavailable', 'Memda canonical storage is unavailable', 503);
  }

  return withTranscriptMutation(source, 'canonical-delete', async () => {
    if (source.abortController) {
      throw deleteError(
        'source_session_busy', 'Wait for the active Memda turn to finish before deleting history', 409,
      );
    }
    const basePath = `/api/memda/conversations/${encodeURIComponent(conversationSessionId)}`;
    if (!body.item_id) {
      if (typeof loadHistory !== 'function') {
        throw deleteError(
          'source_transcript_unavailable', 'The complete source transcript loader is unavailable', 503,
        );
      }
      const materialized = await materializeConversationSource({
        source, conversationSessionId, loadHistory, requestJson, statTranscript,
        checkCoverage: true, withLease: false,
      });
      canonicalMaterializationMetrics.recordDeleteResolution(
        materialized.replayed ? 'alias_lookup' : 'newly_materialized',
      );
    } else {
      canonicalMaterializationMetrics.recordDeleteResolution('direct_canonical');
    }

    return requestJson(`${basePath}/items/delete`, {
      method: 'POST',
      body: {
        item_type: body.item_type,
        ...(body.item_id ? { item_id: body.item_id } : {}),
        ...(body.source_message_id ? { source_message_id: body.source_message_id } : {}),
      },
    });
  });
}

module.exports = {
  auditConversationSource,
  deleteConversationItemWithMaterialization,
  deleteError,
  loadStableTranscript,
  materializeConversationSource,
};
