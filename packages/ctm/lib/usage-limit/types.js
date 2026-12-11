'use strict';

// Provider-neutral usage-limit core types.
//
// The core (this directory, minus `adapters/`) is deliberately provider-agnostic: it holds no
// provider branch, string or path, and reads no provider-internal file. Every provider
// difference lives behind a `UsageLimitAdapter`; the registry in `./adapters` maps a provider id
// to one. An unknown provider resolves to `null`, and nothing here runs for it.
//
// The only sources a fact may come from are the adapter's own `readUi`/`factFromScreen`/
// `factFromHook` (documented hook payloads, documented CLI output, terminal text). The core never
// touches the filesystem.

/**
 * The kinds of limit a provider can hit.
 * @typedef {'session'|'weekly'|'model'|'unknown'} LimitKind
 */

/**
 * The states a screen can be in when the resumer looks at it. `exited` is the relaunch row:
 * the session is gone and must be restored before the composer rule applies.
 * @typedef {'menu'|'waiting'|'stale'|'composer'|'unknown'|'exited'} LimitUiState
 */

/**
 * One limit fact, produced by an adapter from an allowed source.
 * @typedef {{
 *   providerId: string,
 *   limitKind: LimitKind,
 *   resetsAtMs: number|null,
 *   resetText: string,
 *   paidOptionOffered: boolean,
 *   source: 'hook'|'screen',
 *   at: number,
 * }} LimitFact
 */

/**
 * An adapter's reading of one screen. `cancelKey` is the advertised cancel key when the
 * screen is a menu, `null` otherwise; `draft` is the composer's current text, `null` elsewhere.
 * @typedef {{
 *   ui: LimitUiState,
 *   cancelKey: 'esc'|null,
 *   draft: string|null,
 * }} LimitUi
 */

/**
 * What the server hands an adapter: the screen text and the headless mirror's visible rows
 * (`null` when unreadable). Adapters read the composer from `rows` with lib/terminal-composer.js.
 * @typedef {{text: string, rows: Array<{text: string, wrapped: boolean, dim: boolean}>|null}} Screen
 */

/**
 * The provider contract. `providerId`, `resumeText`, `selfContinues`, `readUi` and `factFromScreen`
 * are required; the rest are optional capabilities.
 *
 * `displayName` is the provider's human name for the typed excerpt line, e.g.
 * "Claude Code". It is OPTIONAL: when absent the service line falls back to the provider id, so a
 * provider table never lives inside the generic core (the adapter owns the spelling, the core owns
 * none). A non-empty string when present.
 *
 * `harnesses` is the list of CLI harness names this provider serves — the launcher's
 * own spelling, e.g. `['claude-code']` or `['codex-cli']` — so the harness→provider mapping is the
 * PROVIDER's data and the core (and its callers) need no harness table of their own. OPTIONAL, but a
 * non-empty array of non-empty strings when present.
 * @typedef {{
 *   providerId: string,
 *   displayName?: string,
 *   harnesses?: string[],
 *   resumeText: string,
 *   selfContinues: boolean,
 *   readUi(screen: Screen): LimitUi,
 *   factFromScreen(screen: Screen, at: number, opts?: {timeZone?: string}): LimitFact|null,
 *   factFromHook?(event: {route: string, payload: object, at: number}, opts?: {timeZone?: string}): LimitFact|null,
 *   selfContinueFromHook?(event: {route: string, payload: object}): boolean,
 *   probeIdentity?(): Promise<{identityRef: string|null}>,
 *   usageSource?: null,
 * }} UsageLimitAdapter
 */

/** @type {ReadonlyArray<LimitKind>} */
const LIMIT_KINDS = Object.freeze(['session', 'weekly', 'model', 'unknown']);

/** @type {ReadonlyArray<LimitUiState>} */
const UI_STATES = Object.freeze(['menu', 'waiting', 'stale', 'composer', 'unknown', 'exited']);

// Fields every adapter must carry, and how each is validated.
const REQUIRED_STRING_FIELDS = Object.freeze(['providerId', 'resumeText']);
const REQUIRED_FUNCTION_FIELDS = Object.freeze(['readUi', 'factFromScreen']);
const OPTIONAL_FUNCTION_FIELDS = Object.freeze(['factFromHook', 'selfContinueFromHook', 'probeIdentity']);
// The provider's human name for the typed excerpt line. Optional, but a non-empty
// string when present — never an object, a number or an empty string that would render as nothing.
const OPTIONAL_STRING_FIELDS = Object.freeze(['displayName']);
// The CLI harness names the provider serves (`claude-code`, `codex-cli`, …). Optional,
// but a non-empty ARRAY OF NON-EMPTY STRINGS when present — the registry's `adapterForHarness` reads it,
// so a malformed entry (a string, an empty array, a hole) is caught at load time like every other field.
const OPTIONAL_STRING_ARRAY_FIELDS = Object.freeze(['harnesses']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Throw when an adapter is missing a required field or carries a malformed optional one. The
 * registry calls this on every `registerAdapter`; the adapters rely on it to catch a bad literal
 * adapter at load time.
 * @param {Partial<UsageLimitAdapter>} adapter
 * @returns {UsageLimitAdapter} the same adapter, when valid
 */
function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('usage-limit adapter must be an object');
  }
  const label = isNonEmptyString(adapter.providerId) ? adapter.providerId : '<unknown>';
  for (const field of REQUIRED_STRING_FIELDS) {
    if (!isNonEmptyString(adapter[field])) {
      throw new TypeError(`usage-limit adapter ${label}: missing or invalid required field "${field}"`);
    }
  }
  if (typeof adapter.selfContinues !== 'boolean') {
    throw new TypeError(`usage-limit adapter ${label}: missing or invalid required field "selfContinues"`);
  }
  for (const field of REQUIRED_FUNCTION_FIELDS) {
    if (typeof adapter[field] !== 'function') {
      throw new TypeError(`usage-limit adapter ${label}: missing or invalid required field "${field}"`);
    }
  }
  for (const field of OPTIONAL_FUNCTION_FIELDS) {
    if (adapter[field] != null && typeof adapter[field] !== 'function') {
      throw new TypeError(`usage-limit adapter ${label}: optional field "${field}" must be a function when present`);
    }
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (adapter[field] != null && !isNonEmptyString(adapter[field])) {
      throw new TypeError(`usage-limit adapter ${label}: optional field "${field}" must be a non-empty string when present`);
    }
  }
  for (const field of OPTIONAL_STRING_ARRAY_FIELDS) {
    const value = adapter[field];
    if (value == null) continue;
    if (!Array.isArray(value) || value.length === 0 || !value.every(isNonEmptyString)) {
      throw new TypeError(
        `usage-limit adapter ${label}: optional field "${field}" must be a non-empty array of non-empty strings when present`,
      );
    }
  }
  return /** @type {UsageLimitAdapter} */ (adapter);
}

module.exports = {
  LIMIT_KINDS,
  UI_STATES,
  validateAdapter,
};
