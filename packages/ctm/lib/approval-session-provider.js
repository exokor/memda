'use strict';

function resolveApprovalSessionProvider({
  authoritativeProviderId,
  observedProviderId,
  isRegistered,
} = {}) {
  const authoritative = String(authoritativeProviderId || '').trim();
  const observed = String(observedProviderId || '').trim();
  if (!authoritative || authoritative === 'shell') {
    return { ok: false, reasonCode: 'session_provider_unknown' };
  }
  if (typeof isRegistered !== 'function' || !isRegistered(authoritative)) {
    return { ok: false, reasonCode: 'session_provider_unregistered' };
  }
  // Codex owns both its native overlay and the delegated Codex MCP overlay.
  // The session command remains authoritative; the observed alias may narrow
  // diagnosis but never replace the owning adapter.
  const observedMatches = !observed
    || observed === authoritative
    || (authoritative === 'codex' && observed === 'codex-mcp');
  if (!observedMatches) return { ok: false, reasonCode: 'cross_provider_match' };
  return { ok: true, providerId: authoritative };
}

module.exports = { resolveApprovalSessionProvider };
