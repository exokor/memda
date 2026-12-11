'use strict';

// Fallback-chain link eligibility.
// chatLinkVerdict() answers, synchronously and with no I/O beyond the registry
// row and one indexed ledger read, whether a (provider, model) link can serve a
// chat call. It is consumed later (a separate lane) by buildDefaultProviderChain;
// nothing here is wired into a caller yet.
//
// The predicate never special-cases a model id or a provider: every decision is a
// registry fact, the shared decide-only identity rule, or served evidence.

const { isDecideOnlyModel } = require('./decide-only');

// The reason vocabulary, in the exact order the checks run.
const LINK_REASONS = Object.freeze([
  'no_model',
  'decide_only',
  'no_registry_row',
  'disabled',
  'no_chat_capability',
  'inferred_unserved',
]);

// Served evidence: one row in the usage ledger for this exact link that
// succeeded. The (provider_type, model_id) prefix is the live index
// idx_model_usage_ledger_provider_model (brain/model-usage-schema.js); provider_id
// and status are residual filters. Exported so a test plans this exact text.
const HAS_SERVED_CHAT_SQL = 'SELECT 1 FROM model_usage_ledger WHERE provider_type = ? AND model_id = ? AND provider_id = ? AND status = \'success\' LIMIT 1';

// One prepared statement per db handle, cached for the life of the handle.
const preparedStatements = new WeakMap();

function isBlankModelId(modelId) {
  return typeof modelId !== 'string' || modelId.trim() === '';
}

// An array of length 1 whose only element is 'chat' is the sync default,
// indistinguishable from an inferred label before capabilities_source exists.
function isExactlyChatDefault(capabilities) {
  return Array.isArray(capabilities) && capabilities.length === 1 && capabilities[0] === 'chat';
}

// true when capabilities is an array containing 'chat', a plain object with
// chat === true, or a JSON string that parses to one of those.
function hasChatCapability(capabilities) {
  if (Array.isArray(capabilities)) return capabilities.includes('chat');
  if (capabilities && typeof capabilities === 'object') return capabilities.chat === true;
  if (typeof capabilities === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(capabilities);
    } catch {
      /* expected: a legacy non-JSON capabilities string on a registry row -- it is not a
         chat declaration, so the link is not chat-capable. */
      return false;
    }
    return hasChatCapability(parsed);
  }
  return false;
}

// At least one successful ledger row for this exact link.
function hasServedChat(brain, { providerId, providerType, modelId } = {}) {
  const db = brain && typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db) return false;
  let statement = preparedStatements.get(db);
  if (!statement) {
    statement = db.prepare(HAS_SERVED_CHAT_SQL);
    preparedStatements.set(db, statement);
  }
  return !!statement.get(providerType, modelId, providerId);
}

/**
 * @param {object} brain  the brain shape: getModelRegistryEntry(id) and getDb()
 * @param {{ providerId?: string, providerType?: string, modelId?: string }} link
 * @returns {{ ok: true, source: 'declared'|'catalog'|'inferred'|'served' }
 *         | { ok: false, reason: 'no_model'|'decide_only'|'no_registry_row'|'disabled'
 *                               |'no_chat_capability'|'inferred_unserved' }}
 */
function chatLinkVerdict(brain, { providerId, providerType, modelId } = {}) {
  // no_model
  if (isBlankModelId(modelId)) return { ok: false, reason: 'no_model' };
  // decide_only (so a decide-only id with no row reports decide_only, not no_registry_row)
  if (isDecideOnlyModel({ providerType, modelId })) return { ok: false, reason: 'decide_only' };
  // no_registry_row (also when providerId is empty -- the key is "${providerId}:${modelId}")
  const row = brain.getModelRegistryEntry(`${providerId}:${modelId}`);
  if (!row) return { ok: false, reason: 'no_registry_row' };
  // Disabled
  if (row.enabled === 0 || row.enabled === false) return { ok: false, reason: 'disabled' };
  // no_chat_capability
  if (!hasChatCapability(row.capabilities)) return { ok: false, reason: 'no_chat_capability' };

  // provenance: a missing/unknown source column falls back to
  // exactly-["chat"] => inferred, anything richer => declared.
  let source = row.capabilities_source;
  if (source !== 'declared' && source !== 'catalog' && source !== 'inferred') {
    source = isExactlyChatDefault(row.capabilities) ? 'inferred' : 'declared';
  }
  if (source === 'inferred') {
    return hasServedChat(brain, { providerId, providerType, modelId })
      ? { ok: true, source: 'served' }
      : { ok: false, reason: 'inferred_unserved' };
  }
  return { ok: true, source };
}

module.exports = { chatLinkVerdict, hasChatCapability, hasServedChat, LINK_REASONS, HAS_SERVED_CHAT_SQL };
