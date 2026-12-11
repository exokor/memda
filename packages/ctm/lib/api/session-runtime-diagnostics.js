'use strict';

// Prompt-submission diagnostics needs only the bounded read-pool dispatcher,
// remote-submission public shaper, and shared JSON responder.
// unlike most of lib/api/diagnostics.js, these handlers own their full bodies here rather
// than dispatching to a server.js-defined function, matching the apiDiagnosticsRestarts
// precedent in that file (nothing left in server.js to gain from a dispatch-only split).
// db-owner-client resolves the database path; prompt-submission-contract shapes statuses.

const dbModule = require('../../db-owner-client');
const promptSubmissionContract = require('../prompt-submission-contract');

let _deps = {};

function configure({ runReadPoolOp, remoteSubmissionPublic, sendJsonResponse } = {}) {
  _deps = {
    runReadPoolOp,
    remoteSubmissionPublic,
    sendJsonResponse,
  };
}

async function apiDiagnosticsSubmissions(req, res, url) {
  const sessionId = String(url.searchParams.get('session') || url.searchParams.get('sessionId') || '').trim();
  const messageIds = Array.from(new Set(url.searchParams.getAll('messageId')
    .map(value => String(value || '').trim())
    .filter(Boolean)))
    .slice(0, 200);
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
  const diagnostics = await _deps.runReadPoolOp('readPromptSubmissionDiagnostics', {
    dbPath: dbModule.getDbPath(), sessionId, messageIds, limit,
  }, { timeoutMs: 1000 });
  const submissions = (diagnostics?.submissions || [])
    .map(row => ({
      ..._deps.remoteSubmissionPublic(row),
      clientMessageId: row.message_id,
      ...promptSubmissionContract.publicSubmissionStatus(row.status, row.result || {}),
    }));
  return _deps.sendJsonResponse(res, 200, {
    ok: true,
    sessionId,
    submissions,
    envelopes: diagnostics?.envelopes || [],
  });
}

module.exports = { configure, apiDiagnosticsSubmissions };
