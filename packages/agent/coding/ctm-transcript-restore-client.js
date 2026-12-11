'use strict';

// Memda -> CTM: ask CTM to restore an archived Memda session log by path before Memda appends to it
// (POST /api/session/restore-transcript { jsonlPath, provider: 'memda' }).

const { ctmBaseUrl } = require('../lib/ctm-endpoint');

const RESTORE_TIMEOUT_MS = 60_000;

function restoreFailed(message, extra = {}) {
  return Object.assign(new Error(`CTM transcript restore failed: ${message}`), { code: 'restore_failed', ...extra });
}

async function restoreTranscriptViaCtm({ sourcePath, baseUrl, fetchImpl = globalThis.fetch } = {}) {
  const base = String(baseUrl || ctmBaseUrl()).replace(/\/+$/, '');
  let response;
  try {
    response = await fetchImpl(`${base}/api/session/restore-transcript`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonlPath: sourcePath, provider: 'memda' }),
      signal: AbortSignal.timeout(RESTORE_TIMEOUT_MS),
    });
  } catch (error) {
    // RETHROW as restore_failed: the caller must refuse the append, never fork a fresh file.
    throw restoreFailed(String((error && error.message) || error), { cause: error });
  }
  const text = await response.text();
  let payload = {};
  if (text) {
    try { payload = JSON.parse(text); } catch { /* expected: a non-JSON body only loses the detail; the HTTP status still decides */ }
  }
  if (!response.ok) {
    throw restoreFailed(`HTTP ${response.status} ${payload.code || payload.error || payload.message || ''}`.trim(), { status: response.status });
  }
  return payload;
}

module.exports = { restoreTranscriptViaCtm };
