'use strict';

const { getOwnerActionRule, resolveOwnerAction } = require('./owner-action-manifest');

const OWNER_SCOPES = new Set(['read', 'respond', 'create', 'admin']);

function isVerifiedOwner(auth) {
  // `auth` must be the server-created context from owner-session verification,
  // never a request/header/payload object deserialized by this policy.
  return !!auth
    && typeof auth === 'object'
    && auth.authenticated === true
    && auth.isLoopback === false
    && auth.source === 'microsoft-owner-session'
    && auth.principal?.kind === 'owner'
    && typeof auth.ownerSessionId === 'string'
    && auth.ownerSessionId.length > 0
    && auth.ownerSessionId === auth.ownerSessionId.trim()
    && Number.isSafeInteger(auth.ownerGeneration)
    && auth.ownerGeneration >= 0;
}

function hasOwnerScope(auth, scope) {
  if (!OWNER_SCOPES.has(scope)) return false;
  const scopes = auth?.scopes;
  if (scopes instanceof Set) return scopes.has(scope);
  return Array.isArray(scopes) && scopes.includes(scope);
}

function matchesRule(rule, expected) {
  if (!rule || typeof rule !== 'object' || !expected) return false;
  for (const field of [
    'id', 'actionId', 'kind', 'scope', 'ownerAccess', 'localHumanException',
    'mutation', 'stepUp', 'loopbackOnly',
  ]) {
    if (rule[field] !== expected[field]) return false;
  }
  if (expected.kind === 'http') {
    return rule.method === expected.method && rule.path === expected.path;
  }
  return rule.type === expected.type;
}

function denied(status, code) {
  return { ok: false, status, code };
}

function authorizeOwner(auth, rule, actionInput) {
  if (!isVerifiedOwner(auth)) return denied(401, 'owner_auth_required');

  const action = resolveOwnerAction(actionInput);
  if (!action || action.ownerAccess !== 'human') return denied(403, 'owner_action_denied');

  const expectedRule = getOwnerActionRule(actionInput);
  if (!expectedRule || !matchesRule(rule, expectedRule)
    || expectedRule.id !== action.id || expectedRule.actionId !== action.id
    || expectedRule.kind !== action.kind || expectedRule.scope !== action.scope) {
    return denied(403, 'owner_action_denied');
  }

  if (!hasOwnerScope(auth, action.scope)) return denied(403, 'owner_scope_required');
  return { ok: true };
}

module.exports = {
  isVerifiedOwner,
  authorizeOwner,
};
