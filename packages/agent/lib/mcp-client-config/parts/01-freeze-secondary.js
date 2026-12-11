'use strict';
const S = require('../state');



function _freezeSecondaryIssues(rows) {
  if (!Array.isArray(rows)) throw new TypeError('secondaryIssues must be an array');
  const seen = new Set();
  return Object.freeze(rows.map((row) => {
    if (!row || typeof row !== 'object') throw new TypeError('secondary issue rows must be objects');
    const { phase, code } = row;
    if (!S._SECONDARY_PHASE_SET.has(phase)) throw new TypeError('secondary issue phase is not one of the fixed phases');
    if (!S._SECONDARY_CODE_SET.has(code)) throw new TypeError('secondary issue code is not one of the fixed codes');
    if (seen.has(phase)) throw new TypeError('secondary issues allow at most one row per phase');
    seen.add(phase);
    return Object.freeze({ phase, code });
  }));
}

// Read ONE optional field as an own DATA property. A missing field is
// `undefined`; an accessor, a non-plain options object, an iteration/trap
// failure or any other unexpected shape refuses with a fixed TypeError.
function _readOwnDataOption(options, key) {
  let descriptor;
  let prototype;
  try {
    if (!options || typeof options !== 'object') throw new TypeError('shape');
    prototype = Object.getPrototypeOf(options);
    descriptor = Object.getOwnPropertyDescriptor(options, key);
    const names = Object.getOwnPropertyNames(options);
    for (const name of names) {
      if (!S._OPTION_NAMES.has(name)) throw new TypeError('shape');
    }
  } catch {
    throw new TypeError('ClientConfigError: invalid options');
  }
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('ClientConfigError: invalid options');
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) throw new TypeError('ClientConfigError: invalid options'); // accessor: never executed
  return descriptor.value;
}

// Read one own field THROUGH ITS DESCRIPTOR. `Object.getOwnPropertyDescriptor`
// never executes an accessor, so a throwing getter can neither hide a spoof nor
// run arbitrary code inside the predicate.
function _fixedOwnData(error, key) {
  const descriptor = Object.getOwnPropertyDescriptor(error, key);
  if (!descriptor || !('value' in descriptor)) return null;
  if (descriptor.writable || descriptor.configurable) return null; // still mutable => not a safe fixed field
  return descriptor.value;
}

function _boundedSecondaryIssues(value) {
  if (!Array.isArray(value) || !Object.isFrozen(value)) return false;
  if (value.length > S._SECONDARY_PHASE_SET.size) return false;
  const phases = new Set();
  for (const row of value) {
    if (!row || typeof row !== 'object' || !Object.isFrozen(row)) return false;
    const keys = Object.keys(row);
    if (keys.length !== 2 || !keys.includes('phase') || !keys.includes('code')) return false;
    if (!S._SECONDARY_PHASE_SET.has(row.phase) || !S._SECONDARY_CODE_SET.has(row.code)) return false;
    if (phases.has(row.phase)) return false;
    phases.add(row.phase);
  }
  return true;
}

// True only for a ClientConfigError whose fixed fields are still the immutable
// own DATA values this module installed. Deliberately never reads
// `name`/`code`/`message` as ordinary properties (a mutated instance, a
// lookalike with a spoofed prototype, or an object with throwing getters must
// all fall to the static CLIENT_CONFIG_UPDATE_FAILED), and never consults a
// module-global ownership registry.
function isClientConfigError(error) {
  try {
    // Brand first: a spoofed prototype (even with perfect-looking immutable
    // own fields) has no private slot and is never an owned safe error.
    if (!S.ClientConfigError.isOwnedBrand(error)) return false;
    if (!(error instanceof S.ClientConfigError)) return false;
    if (_fixedOwnData(error, 'name') !== 'ClientConfigError') return false;
    const code = _fixedOwnData(error, 'code');
    if (typeof code !== 'string' || !S._ERROR_CODE_SET.has(code)) return false;
    if (_fixedOwnData(error, 'message') !== S.ERROR_MESSAGES[code]) return false;
    const operationCompleted = Object.getOwnPropertyDescriptor(error, 'operationCompleted');
    if (operationCompleted && (!('value' in operationCompleted) || operationCompleted.value !== true)) return false;
    const secondary = Object.getOwnPropertyDescriptor(error, 'secondaryIssues');
    if (secondary && (!('value' in secondary) || !_boundedSecondaryIssues(secondary.value))) return false;
    // The two new fields are re-validated THROUGH THEIR DESCRIPTORS (an
    // accessor is never executed) as immutable own DATA holding a member of the
    // fixed vocabulary. A mutated/spoofed `client` or `refusal` — or one that
    // outlived its code — therefore falls to the static failure code.
    const client = Object.getOwnPropertyDescriptor(error, 'client');
    if (client && (!('value' in client) || client.writable || client.configurable || !S._CLIENT_SET.has(client.value))) return false;
    const refusal = Object.getOwnPropertyDescriptor(error, 'refusal');
    if (refusal && (!('value' in refusal) || refusal.writable || refusal.configurable
      || code !== 'CLIENT_CONFIG_PARSE_REFUSED' || !S._REFUSAL_SET.has(refusal.value))) return false;
    return true;
  } catch {
    // A Proxy whose reflection traps throw is not an owned safe error.
    return false;
  }
}

// Build a safe error. Kept here so every owner wraps with the identical code.
function configError(code, options) {
  return new S.ClientConfigError(code, options);
}

// ---------------------------------------------------------------------------
// Per-client error attribution. This module OWNS the fixed client
// vocabulary (CLIENT_CONFIG_CLIENTS), so the two helpers that put a client
// token onto an owned refusal live here too — one implementation, used by both
// per-client writers (mcp-gateway-migrate.js and mcp-integration.js).
//
// A refusal raised while handling ONE client's configuration — its capture, its
// parse/discovery, its plan, its write — is re-thrown as the SAME fixed code
// carrying that client's token, so the boot line names the failing file instead
// of only "could not be parsed safely".
//
// Only a genuinely OWNED ClientConfigError (private-field brand + immutable
// fixed fields, re-validated by isClientConfigError) is copied, and only its
// bounded fields travel with it. Anything else — a raw Error, a string, a falsy
// throw — is rethrown UNCHANGED, and no path, message, parser text or byte ever
// enters the copy (the error class refuses anything outside its fixed
// vocabulary).
// ---------------------------------------------------------------------------

// Descriptor-only read: an accessor is never executed, so a hostile getter can
// neither run nor substitute a value here.
function _readFixedField(error, key) {
  const descriptor = Object.getOwnPropertyDescriptor(error, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function attributeClient(client, error) {
  if (!isClientConfigError(error)) return error;
  if (_readFixedField(error, 'client') !== undefined) return error; // already attributed
  const code = _readFixedField(error, 'code');
  const options = attributionOptions(error);
  options.client = client;
  if (_readFixedField(error, 'operationCompleted') === true) options.operationCompleted = true;
  const secondaryIssues = _readFixedField(error, 'secondaryIssues');
  if (secondaryIssues !== undefined) options.secondaryIssues = secondaryIssues;
  return new S.ClientConfigError(code, options);
}

// The bounded WHICH-client attribution of an OWNED refusal, as a fresh options
// bag for a REBUILT error: `{client?}` plus `{refusal?}` while the code stays
// CLIENT_CONFIG_PARSE_REFUSED (the error class refuses `refusal` on any other
// code). This is the ONE place the two field NAMES are read off a refusal —
// `attributeClient` copies them onto the same error, and a caller that has to
// REBUILD one (a later fixed code, merged cleanup rows) carries them across
// with this, so a rebuild can never quietly drop the attribution again.
function attributionOptions(error) {
  const options = {};
  const client = _readFixedField(error, 'client');
  if (client !== undefined) options.client = client;
  if (_readFixedField(error, 'code') === 'CLIENT_CONFIG_PARSE_REFUSED') {
    const refusal = _readFixedField(error, 'refusal');
    if (refusal !== undefined) options.refusal = refusal;
  }
  return options;
}

// Run ONE per-client operation, attributing whatever owned refusal it raises.
function asClient(client, run) {
  try {
    return run();
  } catch (error) {
    throw attributeClient(client, error);
  }
}
exports._freezeSecondaryIssues = _freezeSecondaryIssues;
exports._readOwnDataOption = _readOwnDataOption;
exports._fixedOwnData = _fixedOwnData;
exports._boundedSecondaryIssues = _boundedSecondaryIssues;
exports.isClientConfigError = isClientConfigError;
exports.configError = configError;
exports._readFixedField = _readFixedField;
exports.attributeClient = attributeClient;
exports.attributionOptions = attributionOptions;
exports.asClient = asClient;
