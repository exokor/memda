'use strict';

// The owner identity that crosses the main-thread → read-pool boundary for model sync.
// Both the producer (lib/coding-session-model-runtime snapshot()) and the consumer
// (workers/read-pool-model-collector) read THIS declaration. Add a key here, nowhere else.
const OWNER_CORE_KEYS = Object.freeze(['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration']);
const OWNER_ROUTE_KEYS = Object.freeze(['profileFingerprint', 'factsRevision', 'routeId']);
const OWNER_AGENT_TYPES = Object.freeze(['claude', 'codex', 'gemini', 'opencode', 'dsh']);
const OWNER_TEXT_CAP_BYTES = 256; // same cap as read-pool-model-collector safeText

// Trimmed, non-empty string of ≤256 UTF-8 bytes, else null — the collector's safeText(value, 256) rule.
function safeOwnerText(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return clean && Buffer.byteLength(clean, 'utf8') <= OWNER_TEXT_CAP_BYTES ? clean : null;
}

function coreValueValid(key, value) {
  if (key === 'processGeneration') return Number.isSafeInteger(value) && value >= 0;
  if (key === 'agentType') return OWNER_AGENT_TYPES.includes(value);
  return typeof value === 'string' && safeOwnerText(value) === value;
}

// Returns null when any core field is invalid; otherwise an object with exactly the 7 keys in
// CORE then ROUTE order. Route values are a safe string or null (empty/invalid → null).
function buildOwner(fields) {
  const source = fields && typeof fields === 'object' ? fields : {};
  for (const key of OWNER_CORE_KEYS) if (!coreValueValid(key, source[key])) return null;
  return {
    ctmSessionId: source.ctmSessionId,
    agentType: source.agentType,
    providerSessionId: source.providerSessionId,
    processGeneration: source.processGeneration,
    profileFingerprint: safeOwnerText(source.profileFingerprint),
    factsRevision: safeOwnerText(source.factsRevision),
    routeId: safeOwnerText(source.routeId),
  };
}

// null when the owner is acceptable, else the FIRST failing check, in this order:
//   not_object, unknown_key:<k>, missing_key:<k>, bad_value:<k>, agent_type_mismatch
function ownerRejection(owner, expectedAgentType) {
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return 'not_object';
  for (const key of Object.keys(owner)) {
    if (!OWNER_CORE_KEYS.includes(key) && !OWNER_ROUTE_KEYS.includes(key)) return `unknown_key:${key}`;
  }
  for (const key of OWNER_CORE_KEYS) if (!Object.hasOwn(owner, key)) return `missing_key:${key}`;
  for (const key of OWNER_CORE_KEYS) if (!coreValueValid(key, owner[key])) return `bad_value:${key}`;
  for (const key of OWNER_ROUTE_KEYS) {
    if (!Object.hasOwn(owner, key)) continue;
    const value = owner[key];
    if (value !== null && value !== safeOwnerText(value)) return `bad_value:${key}`;
  }
  if (owner.agentType !== expectedAgentType) return 'agent_type_mismatch';
  return null;
}

function validOwner(owner, expectedAgentType) { return ownerRejection(owner, expectedAgentType) === null; }

module.exports = { OWNER_CORE_KEYS, OWNER_ROUTE_KEYS, OWNER_AGENT_TYPES, buildOwner, ownerRejection, validOwner };
