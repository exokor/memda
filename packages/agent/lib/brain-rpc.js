'use strict';

/**
 * Brain write RPC for skill subprocesses (Phase 3 single-writer consolidation).
 *
 * Script skills run as short-lived subprocesses that historically opened their
 * own brain.db connection and contended on the cross-process write lock, so a
 * write could stall on the lock and count against the skill budget. This client
 * routes whitelisted writes to the daemon instead, where they execute on the
 * owner-worker thread — one writer, no file-lock fight.
 *
 * Availability contract: skill RPC failures are unknown commit outcomes and
 * never replay locally. A non-skill standalone caller owns its direct write.
 */

// The single canonical copy (../../shared); the former packages/agent/shared/ vendored twin has
// been removed. The dependency ladder allows packages/agent/lib to reach
// root packages/shared/ but not another memda module.
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

const DEFAULT_TIMEOUT_MS = Math.max(
  500,
  Number.parseInt(process.env.MEMDA_BRAIN_RPC_TIMEOUT_MS || '3000', 10) || 3000,
);
const MAX_CONSECUTIVE_FAILURES = 3;

let _consecutiveFailures = 0;
let _disabledReason = null;

function rpcBaseUrl() {
  const port = Number.parseInt(process.env.MEMDA_PORT || '3457', 10) || 3457;
  return `http://127.0.0.1:${port}`;
}

function enabled() {
  if (/^(0|false|off)$/i.test(String(process.env.MEMDA_SKILL_BRAIN_RPC || ''))) return false;
  if (_disabledReason) return false;
  // Only meaningful inside a skill subprocess; the daemon and its workers
  // already own better paths.
  return Boolean(process.env.MEMDA_SKILL_DIR || process.env.MEMDA_BUNDLED_SKILL_NAME);
}

async function call(method, args = [], opts = {}) {
  if (!enabled()) return { ok: false, skipped: true, reason: _disabledReason || 'rpc-disabled' };
  try {
    const headers = { 'Content-Type': 'application/json' };
    const token = process.env.MEMDA_API_TOKEN || '';
    if (token) headers.Authorization = `Bearer ${token}`;
    // We ARE the token holder, so the brain-op door's internal-caller proof is ours to compute.
    if (token) headers[INTERNAL_CALLER_PROOF_HEADER] = internalCallerProof(token);
    const resp = await fetch(`${rpcBaseUrl()}/api/memda/internal/brain-op`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ method, args }),
      signal: AbortSignal.timeout(opts.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
    if (!resp.ok) {
      // 403 (not whitelisted) and 404 (older daemon) are permanent for this
      // process — stop retrying immediately.
      if (resp.status === 403 || resp.status === 404) {
        _disabledReason = `http-${resp.status}`;
      } else {
        _consecutiveFailures += 1;
      }
      return { ok: false, status: resp.status };
    }
    const data = await resp.json();
    if (!data || data.ok !== true) {
      _consecutiveFailures += 1;
      return { ok: false, error: data?.error || 'rpc-error' };
    }
    _consecutiveFailures = 0;
    return { ok: true, result: data.result, via: data.via };
  } catch (err) {
    _consecutiveFailures += 1;
    if (_consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      _disabledReason = `unreachable: ${String(err?.message || err).slice(0, 120)}`;
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

/** Call through the owner transport. Unknown transport outcomes never replay a write locally. */
async function callOrFallback(method, args, directFn, opts = {}) {
  if (opts.offlineOwner === true) return directFn();
  if (!process.env.MEMDA_SKILL_DIR && !process.env.MEMDA_BUNDLED_SKILL_NAME) return directFn();
  const rpc = await call(method, args);
  if (rpc.ok) return rpc.result;
  const error = new Error(`brain RPC unavailable for ${method}: ${rpc.reason || rpc.status || rpc.error || 'unknown-commit'}`);
  error.code = 'MEMDA_BRAIN_RPC_COMMIT_UNKNOWN';
  error.outcome = 'commit_unknown';
  throw error;
}

function _resetForTests() {
  _consecutiveFailures = 0;
  _disabledReason = null;
}

module.exports = { call, callOrFallback, enabled, rpcBaseUrl, _resetForTests };
