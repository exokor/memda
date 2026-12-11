'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js): the feedback ingest/submit family plus the
// generic external webhook. All three are "external event intake" routes
// (CTM feedback handoff, maintainer-hosted feedback report upload, and the
// event-bus webhook), so they're grouped as one honest domain module.
// Contiguous in the original file except for the DELETE /alerts/:id route
// that used to sit between feedback/submit and webhook — that route moved
// to http/admin-api.js instead, so this dispatch call sits where
// feedback/ingest used to be and feedback/submit + webhook were deleted from
// their later positions.
const { jsonResponse, readBody } = require('./api-utils');
const crypto = require('crypto');
const { strFlag } = require('../lib/env-flags');

// The webhook's bearer secret.
// ONE constant, exported, so the shared test reads the name instead of hardcoding it — the OSS
// export renames this variable (MEMDA_WEBHOOK_SECRET -> MEMDA_WEBHOOK_SECRET) and the same test then
// exercises the renamed spelling. The value is read through lib/env-flags.js (the sanctioned reader;
// a raw `process.env.MEMDA_*` read is a flag-lint failure).
const WEBHOOK_SECRET_ENV = 'MEMDA_WEBHOOK_SECRET';

/**
 * Constant-time `Authorization: Bearer <secret>` comparison. A missing / non-string / different-length
 * header is a plain `false` — never a throw (timingSafeEqual throws on a length mismatch, which would
 * turn a malformed probe into a 500).
 */
function webhookSecretMatches(headerValue, secret) {
  if (typeof headerValue !== 'string') return false;
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const presented = Buffer.from(headerValue, 'utf8');
  if (expected.length !== presented.length) return false;
  try {
    return crypto.timingSafeEqual(expected, presented);
  } catch {
    return false;
  }
}

function handleFeedbackApi(req, res, url, deps) {
  const {
    brain,
    dedupeFeedbackReport,
    enforceFeedbackRateLimit,
    FEEDBACK_BODY_MAX_BYTES,
    getTelemetryDb,
    normalizeFeedbackEnvelope,
    observeFeedbackIp,
    storeFeedbackReport,
    telemetryClientIp,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;

  // POST /api/memda/feedback/ingest — explicit CTM feedback handoff.
  // This route stores curated feedback as memory/knowledge. It does not ingest
  // screenshots or full transcripts unless CTM included consented previews.
  if (p === '/api/memda/feedback/ingest' && m === 'POST') {
    return readBody(req, { maxBytes: 512 * 1024 }).then(async body => {
      try {
        if (!brain || typeof brain.insertMemory !== 'function') {
          return jsonResponse(res, { ok: false, error: 'Memda brain unavailable' }, 503);
        }
        const feedbackId = String(body.id || '').slice(0, 120);
        if (!feedbackId) return jsonResponse(res, { ok: false, error: 'Feedback id required' }, 400);
        const title = String(body.title || body.type || 'CTM feedback').slice(0, 220);
        const contextPreviews = Array.isArray(body.context_previews) ? body.context_previews : [];
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        const content = [
          `CTM user feedback: ${title}`,
          `Type: ${body.type || 'unknown'}`,
          `Severity: ${body.severity || 'medium'}`,
          `Status: ${body.status || 'submitted'}`,
          body.ctm_session_id ? `CTM session: ${body.ctm_session_id}` : '',
          body.project_path ? `Project: ${body.project_path}` : '',
          body.git_branch ? `Branch: ${body.git_branch}` : '',
          body.triage_summary ? `Triage: ${body.triage_summary}` : '',
          '',
          String(body.description_text || '').slice(0, 12000),
          '',
          contextPreviews.length ? 'Context previews:' : '',
          ...contextPreviews.slice(0, 8).map((ctx, idx) =>
            `[${idx + 1}] ${ctx.label || ctx.kind || 'context'} (${ctx.sensitivity || 'unknown'})\n${String(ctx.content_preview || '').slice(0, 3000)}`
          ),
          attachments.length ? `Attachments: ${attachments.length} screenshot/image item(s)` : '',
        ].filter(Boolean).join('\n');

        const memory = await writeBrain('insertMemory', [{
          source: 'ctm-feedback',
          source_id: feedbackId,
          source_channel: body.ctm_session_id || 'ctm',
          memory_type: 'user_feedback',
          direction: 'inbound',
          participants: JSON.stringify(['user', 'ctm', 'memda']),
          subject: title,
          content,
          content_raw: JSON.stringify(body),
          metadata: JSON.stringify({
            feedback_id: feedbackId,
            type: body.type || 'unknown',
            severity: body.severity || 'medium',
            status: body.status || 'submitted',
            consent_level: body.consent_level || 'local_only',
            ctm_session_id: body.ctm_session_id || null,
            actionable_score: body.actionable_score || 0,
          }),
          importance: body.status === 'needs_clarification' ? 0.65 : 0.85,
          timestamp: body.submitted_at || new Date().toISOString(),
        }]);
        const memoryId = memory?.id || null;
        const knowledgeIds = [];
        const addKnowledge = async (predicate, object, confidence = 0.75) => {
          if (!object) return;
          const k = await writeBrain('insertKnowledge', [{
            category: 'work',
            subject: `ctm-feedback:${feedbackId}`,
            predicate,
            object: String(object).slice(0, 2000),
            confidence,
            source_memory_ids: memoryId ? JSON.stringify([memoryId]) : null,
            extraction_method: 'explicit_feedback',
          }]);
          if (k?.id) knowledgeIds.push(k.id);
        };
        await addKnowledge('has_status', body.status || 'submitted', 0.9);
        await addKnowledge('targets_session', body.ctm_session_id || '', 0.85);
        await addKnowledge('reports', `${body.type || 'feedback'}: ${title}`, 0.8);
        await addKnowledge('triage_summary', body.triage_summary || '', 0.75);
        return jsonResponse(res, { ok: true, memory_id: memoryId, knowledge_ids: knowledgeIds }), true;
      } catch (e) {
        return jsonResponse(res, { ok: false, error: e.message }, 500), true;
      }
    }).catch(err => jsonResponse(res, { ok: false, error: err.message }, err.code === 'BODY_TOO_LARGE' ? 413 : 400));
  }
  // POST /api/memda/feedback/submit — CTM maintainer feedback upload.
  // This is the maintainer-hosted report path. It stores report details in the
  // telemetry database so the telemetry skill can retrieve them later.
  if (p === '/api/memda/feedback/submit' && m === 'POST') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { ok: false, error: 'Telemetry not enabled' }, 404), true;
    return readBody(req, { maxBytes: FEEDBACK_BODY_MAX_BYTES }).then(body => {
      try {
        const envelope = normalizeFeedbackEnvelope(body, req);
        const clientIp = telemetryClientIp(req) || 'unknown';
        const ipTrust = observeFeedbackIp(tdb, envelope.identityKey, clientIp);
        envelope.ipTrust = ipTrust;
        const rate = enforceFeedbackRateLimit(tdb, [
          `feedback:identity:${envelope.identityKey}`,
          `feedback:install:${envelope.installId}`,
          `feedback:machine:${envelope.machineBucket}`,
          `feedback:${ipTrust.trusted ? 'trusted_ip' : 'untrusted_ip'}:${clientIp}`,
        ]);
        if (!rate.ok) {
          return jsonResponse(res, {
            ok: false,
            error: 'Rate limited',
            code: 'feedback_rate_limited',
            retry_after_seconds: rate.retry_after_seconds,
            ip_trusted: ipTrust.trusted,
          }, 429), true;
        }
        const dedupe = dedupeFeedbackReport(tdb, envelope.identityKey, envelope.contentHash, envelope.feedbackId);
        if (dedupe.duplicate) {
          return jsonResponse(res, {
            ok: true,
            deduped: true,
            feedback_id: dedupe.feedback_id,
            duplicate_count: dedupe.count,
            ip_trusted: ipTrust.trusted,
            received_at: new Date().toISOString(),
          }), true;
        }
        const stored = storeFeedbackReport(tdb, envelope, req);
        return jsonResponse(res, {
          ok: true,
          feedback_id: stored.feedback_id,
          ip_trusted: ipTrust.trusted,
          received_at: new Date().toISOString(),
        }), true;
      } catch (e) {
        return jsonResponse(res, { ok: false, error: e.message, code: e.code || 'feedback_submit_failed' }, e.statusCode || 500), true;
      }
    }).catch(err => jsonResponse(res, { ok: false, error: err.message }, err.code === 'BODY_TOO_LARGE' ? 413 : 400));
  }
  // POST /api/memda/webhook — receive external events
  if (p === '/api/memda/webhook' && m === 'POST') {
    // FAIL CLOSED. The route is exempt from the global bearer gate
    // (packages/agent/http/auth.js PUBLIC_ROUTES) and http/auth.js only refuses an INVALID Origin, so a
    // no-Origin caller reaches this handler. "The secret is not configured" must therefore mean
    // "refuse", never "no auth required" — the old `if (expectedToken && ...)` accepted every caller
    // when the env var was unset. Both refusals happen BEFORE the body is read.
    // Literal name (equal to WEBHOOK_SECRET_ENV): the stabilization-lint flag scanner only sees a
    // string-literal accessor argument, so a variable here orphans the flag's ownership row.
    const secret = strFlag('MEMDA_WEBHOOK_SECRET', '');
    // A whitespace-only value is the classic accidental-empty (`export MEMDA_WEBHOOK_SECRET=` plus a
    // stray space, a config-quoting slip) — treated as "not configured", never as a one-space secret.
    if (!secret || !secret.trim()) {
      jsonResponse(res, { error: 'webhook_secret_not_configured' }, 503);
      return true;
    }
    if (!webhookSecretMatches(req.headers && req.headers['authorization'], secret)) {
      jsonResponse(res, { error: 'Unauthorized' }, 401);
      return true;
    }
    readBody(req).then(body => {
      if (!body.source || !body.event) {
        return jsonResponse(res, { error: 'source and event are required' }, 400);
      }
      const eventBus = require('../events/event-bus');
      const { event, source, ...payload } = body;
      eventBus.emitWebhook(source, { event, ...payload });
      jsonResponse(res, { ok: true, message: `Webhook received from ${source}` });
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  return false;
}

module.exports = { handleFeedbackApi, WEBHOOK_SECRET_ENV, webhookSecretMatches };
