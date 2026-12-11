'use strict';

const feedbackStore = require('./feedback-store');

function jsonResponse(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// A client without isFeedbackConfigured (older shape, test doubles) is treated
// as configured; the real client reports false when no feedback URL is set.
function remoteFeedbackConfigured(client) {
  if (!client || typeof client.submitFeedback !== 'function') return false;
  if (typeof client.isFeedbackConfigured !== 'function') return true;
  try {
    return client.isFeedbackConfigured() === true;
  } catch {
    /* expected: a throwing probe means we cannot send; report not configured */
    return false;
  }
}

function extractFeedbackId(pathname) {
  const m = pathname.match(/^\/api\/feedback\/([^/]+)(?:\/|$)/);
  return m ? decodeURIComponent(m[1]) : '';
}

// A client without isFeedbackConfigured (older shape, test doubles) is treated
// as configured; the real client reports false when no feedback URL is set
// (there is no default endpoint in the shipped code).
function remoteFeedbackConfigured(client) {
  if (!client || typeof client.submitFeedback !== 'function') return false;
  if (typeof client.isFeedbackConfigured !== 'function') return true;
  try {
    return client.isFeedbackConfigured() === true;
  } catch {
    /* expected: a throwing probe means we cannot send; report not configured */
    return false;
  }
}

async function handleFeedbackApi(req, res, url, { db, memdaClient, remoteFeedbackClient, telemetry } = {}) {
  if (!url.pathname.startsWith('/api/feedback')) return false;
  if (!db) {
    jsonResponse(res, 503, { ok: false, error: 'Feedback DB unavailable' });
    return true;
  }
  feedbackStore.ensureFeedbackSchema(db);

  try {
    if (url.pathname === '/api/feedback/capabilities' && req.method === 'GET') {
      jsonResponse(res, 200, {
        ok: true,
        attachments: true,
        screenshots: true,
        triage: true,
        context_preview: true,
        remote_feedback: remoteFeedbackConfigured(remoteFeedbackClient),
        memda_ingest: true,
        inbox_available: false,
        admin_board: {
          implemented: false,
          recommended_gate: 'separate_admin_token_plus_owner_allowlist',
        },
      });
      return true;
    }

    if (url.pathname === '/api/feedback/drafts' && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        const draft = await feedbackStore.createFeedbackDraft(db, body);
        const triaged = await feedbackStore.triageFeedback(db, draft.id);
        telemetry?.track?.('ctm_feedback_created', {
          source: triaged.source,
          surface: triaged.surface,
          type: triaged.type,
          has_session: triaged.ctm_session_id ? 1 : 0,
        });
        jsonResponse(res, 201, { ok: true, feedback: triaged });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    const feedbackId = extractFeedbackId(url.pathname);
    if (!feedbackId) {
      jsonResponse(res, 404, { ok: false, error: 'Not found' });
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}` && req.method === 'GET') {
      const feedback = feedbackStore.getFeedback(db, feedbackId);
      if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
      jsonResponse(res, 200, { ok: true, feedback });
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}` && req.method === 'PUT') {
      readJsonBody(req).then(async (body) => {
        const feedback = await feedbackStore.updateFeedback(db, feedbackId, body);
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
        jsonResponse(res, 200, { ok: true, feedback });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/attachments` && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        const feedback = await feedbackStore.addAttachment(db, feedbackId, body);
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
        const triaged = await feedbackStore.triageFeedback(db, feedbackId);
        jsonResponse(res, 201, { ok: true, feedback: triaged });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    const attachmentMatch = url.pathname.match(/^\/api\/feedback\/([^/]+)\/attachments\/([^/]+)$/);
    if (attachmentMatch && req.method === 'DELETE') {
      const removed = await feedbackStore.removeAttachment(db, feedbackId, decodeURIComponent(attachmentMatch[2]));
      jsonResponse(res, removed ? 200 : 404, { ok: removed });
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/triage` && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        if (body && Object.keys(body).length) await feedbackStore.updateFeedback(db, feedbackId, body);
        const feedback = await feedbackStore.triageFeedback(db, feedbackId);
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
        jsonResponse(res, 200, { ok: true, feedback, triage: feedback.triage_result });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    // A preview is a READ. It used to call
    // `refreshContextItems`, which upserts `feedback_context_items` (and appends a
    // `feedback.context_refreshed` event) on every GET, so a blind cross-site GET wrote rows.
    // The write path already refreshes: `POST /api/feedback/drafts` and
    // `POST /api/feedback/:id/triage` both call `triageFeedback`, which calls
    // `refreshContextItems` (lib/feedback-store/parts/01-functions.js:572-573). This route now
    // returns what is stored, so the client sees the same shape with no state change. A caller
    // that wants a re-scan POSTs the triage route.
    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/context-preview` && req.method === 'GET') {
      const feedback = feedbackStore.getFeedback(db, feedbackId);
      if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
      jsonResponse(res, 200, {
        ok: true,
        feedback_id: feedbackId,
        context_items: feedback.context_items,
        evidence_manifest: feedbackStore._private.evidenceManifest(feedback),
      });
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/context-items` && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        const feedback = await feedbackStore.updateContextItems(db, feedbackId, body.items || []);
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
        jsonResponse(res, 200, { ok: true, feedback, evidence_manifest: feedbackStore._private.evidenceManifest(feedback) });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/clarifications` && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        const feedback = await feedbackStore.appendClarification(db, feedbackId, body.message || body.text || '');
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });
        jsonResponse(res, 200, { ok: true, feedback, triage: feedback.triage_result });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    if (url.pathname === `/api/feedback/${encodeURIComponent(feedbackId)}/submit` && req.method === 'POST') {
      readJsonBody(req).then(async (body) => {
        if (Array.isArray(body.context_items)) await feedbackStore.updateContextItems(db, feedbackId, body.context_items);
        if (body && Object.keys(body).some((k) => !['context_items', 'send_to_remote', 'send_to_memda'].includes(k))) {
          await feedbackStore.updateFeedback(db, feedbackId, body);
        }
        let feedback = await feedbackStore.submitFeedback(db, feedbackId);
        if (!feedback) return jsonResponse(res, 404, { ok: false, error: 'Feedback not found' });

        const remoteConsent = feedback.consent_level === 'maintainer_report'
          || feedback.consent_level === 'diagnostic_bundle'
          || feedback.consent_level === 'anonymous_aggregate';
        const remoteConfigured = remoteFeedbackConfigured(remoteFeedbackClient);
        const shouldSendRemote = body.send_to_remote !== false && remoteConsent;
        let remote = {
          ok: false,
          skipped: true,
          reason: !remoteConsent
            ? feedback.consent_level
            : (remoteFeedbackClient && !remoteConfigured ? 'not_configured' : 'remote_unavailable'),
        };
        if (shouldSendRemote && remoteConfigured) {
          const payload = feedbackStore.buildRemotePayload(feedback);
          try {
            remote = await remoteFeedbackClient.submitFeedback(payload);
            feedback = await feedbackStore.markRemoteResult(db, feedbackId, remote);
          } catch (err) {
            remote = { ok: false, error: err.message };
            feedback = await feedbackStore.markRemoteResult(db, feedbackId, remote);
          }
        }

        const shouldSendToMemda = body.send_to_memda === true || feedback.consent_level === 'local_memda';
        let memda = {
          ok: false,
          skipped: true,
          reason: shouldSendToMemda ? 'memda_unavailable' : feedback.consent_level,
        };
        if (shouldSendToMemda && memdaClient?.requestJson) {
          const payload = feedbackStore.buildMemdaPayload(feedback);
          try {
            const upstream = await memdaClient.requestJson('/api/memda/feedback/ingest', {
              method: 'POST',
              body: payload,
            });
            memda = upstream.json || { ok: upstream.status >= 200 && upstream.status < 300, status: upstream.status };
            feedback = await feedbackStore.markMemdaResult(db, feedbackId, memda);
          } catch (err) {
            memda = { ok: false, error: err.message };
            feedback = await feedbackStore.markMemdaResult(db, feedbackId, memda);
          }
        }

        telemetry?.track?.('ctm_feedback_submitted', {
          type: feedback.type,
          status: feedback.status,
          consent: feedback.consent_level,
          remote: remote.ok ? 1 : 0,
          memda: memda.ok ? 1 : 0,
        });
        jsonResponse(res, 200, { ok: true, feedback, remote, memda });
      }).catch((err) => jsonResponse(res, err.statusCode || 400, { ok: false, error: err.message }));
      return true;
    }

    jsonResponse(res, 404, { ok: false, error: 'Feedback route not found' });
    return true;
  } catch (err) {
    jsonResponse(res, 500, { ok: false, error: err.message });
    return true;
  }
}

module.exports = {
  handleFeedbackApi,
  _private: { readJsonBody, jsonResponse },
};
