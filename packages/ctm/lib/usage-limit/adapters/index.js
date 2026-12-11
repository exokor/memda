'use strict';

// The adapter registry. It maps a provider id to its `UsageLimitAdapter`; an unknown provider
// resolves to null, and then nothing here runs for that session -- it keeps today's
// generic dialog path unchanged.
//
// Populating the registry: every provider id the detector registry
// (`workers/state-detectors/index.js:18-27`) uses for a provider maps to that provider's adapter, so
// `session._providerId` — whatever spelling the launcher wrote — resolves to ONE adapter. A provider
// with no entry (gemini, opencode, cursor, …) resolves to null and keeps today's generic dialog path.
// The keys are the detector registry's ids verbatim.

const { validateAdapter } = require('../types');

// A null-prototype object so a provider id like `toString` can never resolve to an inherited member.
/** @type {Record<string, object>} */
const ADAPTERS = Object.create(null);

/**
 * The adapter for a provider id, or null when none is registered.
 * @param {string} providerId
 * @returns {object|null}
 */
function adapterFor(providerId) {
  if (typeof providerId !== 'string' || providerId.length === 0) return null;
  return Object.prototype.hasOwnProperty.call(ADAPTERS, providerId) ? ADAPTERS[providerId] : null;
}

/**
 * The adapter that DECLARES a CLI harness name, or null when none does. The mapping
 * is the provider's own data (`adapter.harnesses`, e.g. `['codex-cli']` on the `codex` adapter), so a
 * caller that knows only the lane's harness — lib/program/lane-create.js asking whether THIS box sits
 * on that provider's limit — derives the provider id here instead of keeping a harness table in the
 * core. Aliases resolve to the same object, so the scan de-duplicates by identity.
 * @param {string} harness
 * @returns {object|null}
 */
function adapterForHarness(harness) {
  const name = typeof harness === 'string' ? harness : '';
  if (!name) return null;
  for (const adapter of new Set(Object.values(ADAPTERS))) {
    if (Array.isArray(adapter.harnesses) && adapter.harnesses.includes(name)) return adapter;
  }
  return null;
}

/**
 * Register an adapter after validating it, plus any extra provider ids that name the SAME adapter.
 * @param {object} adapter
 * @param {string[]} [aliases] further provider ids that resolve to this adapter
 * @returns {object} the same adapter
 */
function registerAdapter(adapter, aliases) {
  validateAdapter(adapter);
  ADAPTERS[adapter.providerId] = adapter;
  // A provider has more than one id in the detector registry (`claude-code`/`claude`,
  // `codex`/`codex-mcp`). Every alias resolves to the SAME adapter object, so the canonical
  // `providerId` — and therefore the episode key — never depends on the spelling the launcher
  // happened to write.
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    if (typeof alias === 'string' && alias.length > 0) ADAPTERS[alias] = adapter;
  }
  return adapter;
}

// The four provider ids the detector registry maps to these two adapters.
const claudeCodeAdapter = require('./claude-code');
const codexAdapter = require('./codex');
registerAdapter(claudeCodeAdapter, ['claude']);
registerAdapter(codexAdapter, ['codex-mcp']);

module.exports = { ADAPTERS, adapterFor, adapterForHarness, registerAdapter };
