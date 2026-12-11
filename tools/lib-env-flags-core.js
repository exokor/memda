'use strict';

// Shared core for packages/ctm/lib/env-flags.js and packages/agent/lib/env-flags.js.
// Why this exists: today there are 4 incompatible truthiness parsers
// across the two projects, and
// `FLAG=false` means ON at `!== '0'` sites and OFF at others. This module is the
// single canonical parser both projects delegate to. Zero deps, CommonJS.
//
// registerFlag(name, spec) is idempotent for an IDENTICAL spec and throws on a
// conflicting re-register (different kind/default/desc/expires) — that is the
// guard against two owners silently disagreeing about what a flag means.
//
// Reading an unregistered name via boolFlag/intFlag/strFlag is intentionally
// allowed (falls back to the caller-supplied `def`) so migration can happen
// incrementally, file by file, without a big-bang registration pass.

const TRUTHY_TOKENS = new Set(['1', 'true', 'yes', 'on']);
const FALSY_TOKENS = new Set(['0', 'false', 'no', 'off']);
const VALID_KINDS = new Set(['bool', 'int', 'string']);

function createEnvFlags({ env = process.env, warn = (msg) => process.stderr.write(`${msg}\n`) } = {}) {
  const registry = new Map();
  const warnedUnrecognized = new Set();

  function specsEqual(a, b) {
    return a.kind === b.kind
      && a.default === b.default
      && a.desc === b.desc
      && a.expires === b.expires;
  }

  // Best-effort caller-file capture: the immediate caller of registerFlag,
  // derived from an Error stack. Never throws — returns '' on any failure
  // (unparseable stack shapes, environments without stack traces, etc).
  function callerFile() {
    try {
      const original = Error.prepareStackTrace;
      const holder = {};
      Error.prepareStackTrace = (_err, stack) => stack;
      Error.captureStackTrace(holder, callerFile);
      const stack = holder.stack;
      Error.prepareStackTrace = original;
      if (!Array.isArray(stack)) return '';
      // stack[0] is this function's own caller frame (registerFlag), so the
      // *owner* of the call is one frame further out.
      const frame = stack[1];
      const file = frame && typeof frame.getFileName === 'function' ? frame.getFileName() : '';
      return file || '';
    } catch {
      return '';
    }
  }

  function registerFlag(name, spec) {
    if (!name || typeof name !== 'string') throw new Error('registerFlag: name must be a non-empty string');
    if (!spec || !VALID_KINDS.has(spec.kind)) throw new Error(`registerFlag(${name}): kind must be one of bool|int|string`);
    const normalized = {
      kind: spec.kind,
      default: spec.default,
      desc: spec.desc || '',
      expires: spec.expires || null,
    };
    const existing = registry.get(name);
    if (existing) {
      if (!specsEqual(existing, normalized)) {
        throw new Error(`registerFlag(${name}): conflicting re-register (existing owner: ${existing.owner || 'unknown'})`);
      }
      return;
    }
    registry.set(name, { ...normalized, owner: callerFile() });
  }

  function rawValue(name) {
    const value = env[name];
    return value === undefined || value === null ? undefined : String(value);
  }

  function registeredDefault(name) {
    const entry = registry.get(name);
    return entry ? entry.default : undefined;
  }

  function boolFlag(name, def = undefined) {
    const fallback = def !== undefined ? def : (registeredDefault(name) !== undefined ? registeredDefault(name) : false);
    const raw = rawValue(name);
    if (raw === undefined || raw.trim() === '') return fallback;
    const token = raw.trim().toLowerCase();
    if (TRUTHY_TOKENS.has(token)) return true;
    if (FALSY_TOKENS.has(token)) return false;
    // Warn once per flag NAME (not per value) — a flag flapping between two
    // garbage values should not re-warn on every read.
    if (!warnedUnrecognized.has(name)) {
      warnedUnrecognized.add(name);
      warn(`[env-flags] unrecognized value for ${name}=${JSON.stringify(raw)}; using default (${fallback})`);
    }
    return fallback;
  }

  function intFlag(name, def = undefined) {
    const fallback = def !== undefined ? def : (registeredDefault(name) !== undefined ? registeredDefault(name) : 0);
    const raw = rawValue(name);
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  }

  function strFlag(name, def = undefined) {
    const fallback = def !== undefined ? def : (registeredDefault(name) !== undefined ? registeredDefault(name) : '');
    const raw = rawValue(name);
    if (raw === undefined || raw === '') return fallback;
    return raw;
  }

  function listFlags() {
    return [...registry.entries()].map(([name, entry]) => {
      const isSet = rawValue(name) !== undefined && rawValue(name) !== '';
      let currentValue;
      if (entry.kind === 'bool') currentValue = boolFlag(name, entry.default);
      else if (entry.kind === 'int') currentValue = intFlag(name, entry.default);
      else currentValue = strFlag(name, entry.default);
      return {
        name,
        kind: entry.kind,
        default: entry.default,
        desc: entry.desc,
        expires: entry.expires,
        owner: entry.owner,
        currentValue,
        isSet,
      };
    });
  }

  return { registerFlag, boolFlag, intFlag, strFlag, listFlags };
}

// Process-wide singleton so every require() of lib/env-flags.js in a given
// project shares one registry (duplicate-spec detection only works if
// callers land in the same instance).
const singleton = createEnvFlags();

module.exports = { createEnvFlags, ...singleton };
