'use strict';

// Verbatim-moved out of handleMemdaApi
// (api-memda.js) — trusted-directory + coding permission-request routes. Deps
// injected per-call from api-memda.js's module state (same pattern as
// handleListeningApi's { brain, ensureBrainInit }) — no circular require back
// onto api-memda.js.
const { jsonResponse, readBody } = require('./api-utils');

function handlePermissionsApi(req, res, url, deps) {
  const { _permissionRegistry } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/trust — list trusted directories
  if (p === '/api/memda/trust' && m === 'GET') {
    try {
      const { listTrustedDirectories } = require('../tools/permission-checker');
      return jsonResponse(res, { data: listTrustedDirectories() }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // POST /api/memda/trust — add a trusted directory
  if (p === '/api/memda/trust' && m === 'POST') {
    readBody(req).then(body => {
      if (!body.path) return jsonResponse(res, { error: 'path required' }, 400);
      try {
        const { trustDirectory } = require('../tools/permission-checker');
        trustDirectory(body.path);
        jsonResponse(res, { ok: true });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // DELETE /api/memda/trust — remove a trusted directory
  if (p === '/api/memda/trust' && m === 'DELETE') {
    readBody(req).then(body => {
      if (!body.path) return jsonResponse(res, { error: 'path required' }, 400);
      try {
        const { untrustDirectory } = require('../tools/permission-checker');
        untrustDirectory(body.path);
        jsonResponse(res, { ok: true });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // ── Coding Permission Requests ──

  // GET /api/memda/permissions?session_id=... — list pending approvals
  if (p === '/api/memda/permissions' && m === 'GET') {
    try {
      return jsonResponse(res, {
        data: _permissionRegistry.list({ sessionId: params.get('session_id') || '' }),
      }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // POST /api/memda/permissions/reevaluate — re-check parked requests against the
  // current rules and auto-resolve any now-allowed. CTM calls this after adding an
  // allow rule (Pending-tab whitelist) so a matching park self-heals without a
  // poller. Must precede the /:id/reply matcher (which would otherwise swallow it).
  if (p === '/api/memda/permissions/reevaluate' && m === 'POST') {
    readBody(req).then(body => {
      const sessionId = body.session_id || body.sessionId || '';
      Promise.resolve(_permissionRegistry.reEvaluatePending({ sessionId }))
        .then(() => jsonResponse(res, { ok: true }))
        .catch(e => jsonResponse(res, { error: e.message }, 500));
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // POST /api/memda/permissions/clear: release every parked `_sharedPending` Promise
  // for a session. CTM calls this from its own turn-finally/watchdog-trip
  // paths after it has already terminalized the DB rows, so a dead card on
  // the browser is never left with a live Memda-side park no reply can ever
  // reach. Wraps the existing `_permissionRegistry.clear()` (previously dead
  // code, zero production callers). Idempotent: nothing pending -> cleared: 0.
  //
  // sessionId is REQUIRED and rejected when empty. PermissionService.clear()
  // treats a falsy sessionId as "no filter" (`if (sessionId && entry.sessionId
  // !== sessionId) continue`), so an empty/missing value would silently widen
  // this from "release this run's parks" to "deny every parked permission in
  // every session in the process" — the degenerate input producing the maximally
  // destructive result. Fail with 400 instead; the caller always knows its session.
  if (p === '/api/memda/permissions/clear' && m === 'POST') {
    readBody(req).then(body => {
      const sessionId = String(body.sessionId || body.session_id || '').trim();
      const reason = body.reason || '';
      if (!sessionId) {
        return jsonResponse(res, { error: 'sessionId is required', code: 'session_id_required' }, 400);
      }
      try {
        const before = _permissionRegistry.list({ sessionId }).length;
        _permissionRegistry.clear({ sessionId, reason });
        return jsonResponse(res, { ok: true, cleared: before });
      } catch (e) {
        return jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // POST /api/memda/permissions/:id/reply — reply once/project/user/reject.
  // The legacy `always` value remains project-scoped for compatibility.
  const permissionReplyMatch = p.match(/^\/api\/memda\/permissions\/([^/]+)\/reply$/);
  if (permissionReplyMatch && m === 'POST') {
    readBody(req).then(async body => {
      const reply = body.reply || body.decision;
      if (!['once', 'always', 'always_project', 'always_user', 'allow', 'deny', 'allow_once', 'allow_always_project', 'allow_always_user', 'reject'].includes(reply)) {
        return jsonResponse(res, { error: 'unsupported permission reply' }, 400);
      }
      const replyMode = reply === 'always_user' || reply === 'allow_always_user' ? 'always_user'
        : (reply === 'always' || reply === 'always_project' || reply === 'allow_always_project' ? 'always_project' : 'once');
      const allowReply = !['reject', 'deny'].includes(reply);
      const outcome = _permissionRegistry.reply({
        requestId: decodeURIComponent(permissionReplyMatch[1]),
        schemaVersion: Number(body.schemaVersion || 1),
        resolutionId: body.resolutionId || '',
        expected: body.expected || null,
        reply,
        decision: allowReply ? 'allow' : 'deny',
        mode: replyMode,
        message: body.message || '',
        sandboxAction: body.sandboxAction || body.action || '',
        returnOutcome: true,
      });
      if (outcome?.ok) return jsonResponse(res, {
        ok: true,
        resumed: true,
        code: outcome.code || 'permission_resolved',
        duplicate: Boolean(outcome.duplicate),
        persistRefused: Boolean(outcome.persistRefused),
        persistReason: outcome.persistReason || '',
        persistMessage: outcome.persistMessage || '',
      });
      const code = outcome?.code || 'permission_expired';
      const status = code === 'permission_forwarding' ? 202
        : (code === 'permission_expired' ? 410 : 409);
      return jsonResponse(res, {
        ok: false,
        resumed: false,
        orphaned: code === 'permission_expired',
        code,
        field: outcome?.field || '',
      }, status);
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  return false;
}

module.exports = {
  handlePermissionsApi,
};
