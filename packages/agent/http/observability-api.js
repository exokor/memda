'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js): the /api/memda/activity*,
// /api/memda/recovery-log/recent, and /api/memda/diagnostics* (causal trace,
// memory, processes, write-lock) routes. Only the write-lock route touches
// api-memda.js's mutable module state (`brain`), injected via deps — same
// pattern as handleListeningApi's { brain, ensureBrainInit }.
const { jsonResponse } = require('./api-utils');
const { handleMemoryDiagnostics } = require('./memory-diagnostics-handler');
const memoryInventoryModule = require('../lib/memory-inventory');
const { causalTraceDiagnostics } = require('@memda/shared/causal-trace');

function handleObservabilityApi(req, res, url, deps) {
  const { brain } = deps || {};
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  if (p === '/api/memda/diagnostics/causal-trace' && m === 'GET') {
    const traceId = String(params.get('trace_id') || '');
    if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) {
      return jsonResponse(res, { ok: false, error: 'valid trace_id is required' }, 400), true;
    }
    return jsonResponse(res, { ok: true, ...causalTraceDiagnostics(traceId) }), true;
  }

  if (p === '/api/memda/diagnostics/memory' && m === 'GET') {
    return handleMemoryDiagnostics(res, jsonResponse, { loadInventory: () => memoryInventoryModule });
  }

  // GET /api/memda/diagnostics/processes — opt-in process inventory.
  if (p === '/api/memda/diagnostics/processes' && m === 'GET') {
    try {
      const { getRuntimeProcessInventory } = require('../lib/runtime-process-inventory');
      getRuntimeProcessInventory()
        .then((inventory) => jsonResponse(res, inventory))
        .catch((e) => jsonResponse(res, { enabled: false, error: e.message }, 500));
    } catch (e) {
      jsonResponse(res, { enabled: false, error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/recovery-log/recent — recovery events
  // Returns the last N entries
  // from recovery.log so the UI/operator can answer "why did X back off?"
  // or "did key rotation kick in last hour?" without ssh+grep.
  if (p === '/api/memda/recovery-log/recent' && m === 'GET') {
    try {
      const limit = Math.max(1, Math.min(parseInt(params.get('limit') || '200', 10) || 200, 1000));
      const componentFilter = params.get('component');
      const { readRecent, getStats } = require('../lib/recovery-logger');
      let entries = readRecent(limit);
      if (componentFilter) {
        entries = entries.filter(e => e.component === componentFilter);
      }
      jsonResponse(res, { data: entries, stats: getStats() });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/diagnostics/write-lock — brain.db write-lock probes (mirrors CTM's
  // /api/diagnostics/write-lock). Reports THIS process's (the daemon's) acquire/busy/hold/
  // wait stats by label. Cross-process contention from skill subprocesses shows up in the
  // `[sqlite-write-lock] busy fail-fast … pid=… holder=… caller=…` log lines. ?reset=1
  // snapshots and clears (for windowed deltas).
  if (p === '/api/memda/diagnostics/write-lock' && m === 'GET') {
    try {
      const b = brain || require('../brain');
      const reset = params.get('reset') === '1' || params.get('reset') === 'true';
      const stats = reset ? b.resetWriteLockStats() : b.getWriteLockStats();
      jsonResponse(res, { ok: true, generatedAt: Date.now(), reset, stats });
    } catch (e) {
      jsonResponse(res, { ok: false, error: e.message }, 500);
    }
    return true;
  }

  // ── Activity Log ──

  // GET /api/memda/activity — list activity entries
  if (p === '/api/memda/activity' && m === 'GET') {
    try {
      const activityLog = require('../lib/activity-log');
      const limit = parseInt(params.get('limit') || '50', 10);
      const offset = parseInt(params.get('offset') || '0', 10);
      const type = params.get('type') || undefined;
      const unreadOnly = params.get('unread_only') === '1' || params.get('unread_only') === 'true';
      const data = activityLog.list({ limit, offset, type, unreadOnly });
      return jsonResponse(res, { data }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // GET /api/memda/activity/unread-count — get unread count
  if (p === '/api/memda/activity/unread-count' && m === 'GET') {
    try {
      const activityLog = require('../lib/activity-log');
      return jsonResponse(res, { data: { count: activityLog.unreadCount() } }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // POST /api/memda/activity/read-all — mark all as read
  // markAllRead() is async (routed through brainWrite) — this handler
  // stays synchronous (its `!== false` return contract with api-memda.js's dispatcher
  // can't become a Promise) so the write is sequenced via .then()/.catch() instead of await.
  if (p === '/api/memda/activity/read-all' && m === 'POST') {
    try {
      const activityLog = require('../lib/activity-log');
      activityLog.markAllRead()
        .then(() => jsonResponse(res, { ok: true }))
        .catch((e) => jsonResponse(res, { error: e.message }, 500));
      return true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // POST /api/memda/activity/:id/read — mark single entry as read
  if (m === 'POST' && p.startsWith('/api/memda/activity/') && p.endsWith('/read')) {
    const activityReadMatch = p.match(/^\/api\/memda\/activity\/(\d+)\/read$/);
    if (activityReadMatch) {
      try {
        const activityLog = require('../lib/activity-log');
        activityLog.markRead(parseInt(activityReadMatch[1], 10))
          .then(() => jsonResponse(res, { ok: true }))
          .catch((e) => jsonResponse(res, { error: e.message }, 500));
        return true;
      } catch (e) {
        return jsonResponse(res, { error: e.message }, 500), true;
      }
    }
  }

  return false;
}

module.exports = { handleObservabilityApi };
