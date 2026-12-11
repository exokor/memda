'use strict';

// The additive `api.harness` namespace. A plugin contributes DATA here that core
// interprets with its own code — core never names a real backend, CLI, company, marketplace or
// plugin: every such name arrives from a plugin at `activate()` time and is read back through the
// query functions exported from `@memda/shared/plugin-host` (`listHarnessPlugins`,
// `listBackendSelectors`, `applyBackendSelections`, `listReadinessProbes`; the readiness runner lives
// in `./harness-readiness.js`). With no plugin registered every list is empty and core is inert.
//
// This module is a leaf: it requires nothing from the split parts (so the api object in
// `index/parts/01-plugin-error.js` can require it without a cycle). The registries are module-level
// and cleared by `reset()`, which `resetPluginHost()` calls.

const path = require('node:path');

// A plugin or marketplace name: lower-case, starts alphanumeric, up to 81 chars. Core only ever reads
// these back as data.
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;
// A selector / probe id: the second half of the `<pluginId>.<id>` registry key, so a `.` cannot be
// part of it.
const ID_RE = /^[a-z0-9_]{1,60}$/;
// The hosts a harness plugin may target. Core names none of them as a vendor; both are opaque labels.
const HARNESS_HOSTS = Object.freeze(['claude', 'codex']);
// A bare binary name (no path separators); an absolute path is also accepted (see validateProbeCommand).
const BARE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;
// Lower-cased substrings a probe command or argument may NEVER carry: a readiness probe asks "is the
// backend authenticated?", it never logs in. `auth-status` passes; `auth login` does not.
const LOGIN_WORDS = Object.freeze(['login', 'logout', 'signin', 'sign-in', 'reauth']);
// The exit-code → state map a probe gets when it declares none. Any other exit is `error`.
const DEFAULT_EXIT_MAP = Object.freeze({ 0: 'authenticated', 1: 'not_authenticated', 3: 'unverified' });
const DEFAULT_PROBE_TIMEOUT_MS = 20000;
// The states `apply()` may report for a backend selection.
const SELECTION_STATUSES = Object.freeze(['applied', 'not_installed', 'error']);

// ── Registries (module-level; one process shares them, reset() clears them) ────────────────────────
let expectedPlugins = []; // { host, marketplace: { name, source }, plugin, enabled, pluginId } in load order
let backendSelectors = new Map(); // `<pluginId>.<id>` -> { key, id, label, values, apply, pluginId }
let readinessProbes = new Map(); // `<pluginId>.<id>` -> { key, id, label, command, args, exitMap, timeoutMs, pluginId }

function pushUndo(undo, fn) {
  if (Array.isArray(undo)) undo.push(fn);
}

function requireString(value, what) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${what} must be a non-empty string`);
  return value.trim();
}

/** Add a one-entry-per-key row, refusing a duplicate; returns the rollback fn. */
function mapAdd(map, key, entry, kind) {
  if (map.has(key)) {
    throw new Error(`${kind} "${key}" is already registered by plugin "${map.get(key).pluginId}"`);
  }
  map.set(key, entry);
  return () => { if (map.get(key) === entry) map.delete(key); };
}

/** Append one row, returning the rollback fn. */
function listAdd(list, entry) {
  list.push(entry);
  return () => { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); };
}

// ── Validation helpers ─────────────────────────────────────────────────────────────────────────────

function validateName(value, what) {
  const name = requireString(value, what);
  if (!PLUGIN_NAME_RE.test(name)) throw new Error(`invalid ${what} "${name}"`);
  return name;
}

/** A non-empty string with no URL userinfo (a bare path or package name is fine; a URL may not carry credentials). */
function validateSource(value) {
  const source = requireString(value, 'marketplace.source');
  let parsed = null;
  try {
    parsed = new URL(source);
  } catch {
    parsed = null; // expected: not a URL (a path / package spec) -- nothing to inspect
  }
  if (parsed && (parsed.username || parsed.password)) {
    throw new Error('marketplace.source must not carry URL userinfo (credentials)');
  }
  return source;
}

function validateSelectorId(value, what) {
  const id = requireString(value, what);
  if (!ID_RE.test(id)) throw new Error(`invalid ${what} "${id}"`);
  return id;
}

function validateProbeCommand(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('readiness probe command must be a non-empty string');
  const command = value.trim();
  // An absolute path or a bare binary name; anything else (relative path, shell metacharacters) is refused.
  if (!path.isAbsolute(command) && !BARE_COMMAND_RE.test(command)) {
    throw new Error(`invalid readiness probe command "${command}"`);
  }
  return command;
}

/**
 * Refuse a probe whose command or any argument, lower-cased, contains a login word or IS `auth`.
 * This is the load-bearing safety rule: a readiness probe may only ASK whether a backend is
 * authenticated — it can never open a sign-in flow. `auth-status` passes; `auth login` does not.
 */
function assertNoLogin(parts) {
  for (const part of parts) {
    const low = String(part).toLowerCase();
    if (low === 'auth' || LOGIN_WORDS.some((word) => low.includes(word))) {
      const error = new TypeError(`readiness probe may not run a login command (${part})`);
      error.code = 'harness_probe_login_refused';
      throw error;
    }
  }
}

function validateExitMap(value) {
  const map = value === undefined ? DEFAULT_EXIT_MAP : value;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new TypeError('readiness probe exitMap must be an object mapping exit codes to states');
  }
  const out = {};
  for (const [code, state] of Object.entries(map)) {
    if (!/^\d+$/.test(code)) throw new Error(`readiness probe exitMap key "${code}" must be a non-negative integer`);
    out[code] = requireString(state, `readiness probe exitMap["${code}"]`);
  }
  return out;
}

// ── api.harness registration (called by the api object in index/parts/01-plugin-error.js) ─────────

/**
 * `api.harness.addExpectedPlugin({ host, marketplace: { name, source }, plugin, enabled = true })`.
 * Declares a plugin core should expect on a host from a marketplace source — DATA only.
 */
function addExpectedPlugin(pluginId, spec, undo) {
  const s = spec || {};
  const host = requireString(s.host, 'harness.addExpectedPlugin host');
  if (!HARNESS_HOSTS.includes(host)) {
    throw new Error(`harness.addExpectedPlugin host must be one of ${HARNESS_HOSTS.join(', ')}`);
  }
  const marketplace = s.marketplace || {};
  const name = validateName(marketplace.name, 'marketplace.name');
  const source = validateSource(marketplace.source);
  const plugin = validateName(s.plugin, 'plugin');
  if (s.enabled !== undefined && typeof s.enabled !== 'boolean') {
    throw new TypeError('harness.addExpectedPlugin enabled must be a boolean');
  }
  const entry = Object.freeze({
    host,
    marketplace: Object.freeze({ name, source }),
    plugin,
    enabled: s.enabled !== false,
    pluginId,
  });
  pushUndo(undo, listAdd(expectedPlugins, entry));
}

/**
 * `api.harness.registerBackendSelector({ id, label, values, apply(value, ctx) })`. The registry key
 * is `<pluginId>.<id>`; `apply` returns (or resolves to) `{ status, detail? }`.
 */
function registerBackendSelector(pluginId, spec, undo) {
  const s = spec || {};
  const id = validateSelectorId(s.id, 'backend selector id');
  const label = requireString(s.label, 'backend selector label');
  if (!Array.isArray(s.values) || s.values.length === 0 || s.values.some((v) => typeof v !== 'string' || !v)) {
    throw new TypeError('backend selector values must be a non-empty array of strings');
  }
  if (typeof s.apply !== 'function') throw new TypeError('backend selector apply must be a function');
  const key = `${pluginId}.${id}`;
  const entry = Object.freeze({
    key,
    id,
    label,
    values: Object.freeze(s.values.slice()),
    apply: s.apply,
    pluginId,
  });
  pushUndo(undo, mapAdd(backendSelectors, key, entry, 'backend selector'));
}

/**
 * `api.harness.registerReadinessProbe({ id, label, command, args = [], exitMap?, timeoutMs = 20000 })`.
 * Refuses (TypeError, code `harness_probe_login_refused`) a command or argument that could log in.
 */
function registerReadinessProbe(pluginId, spec, undo) {
  const s = spec || {};
  const id = validateSelectorId(s.id, 'readiness probe id');
  const label = requireString(s.label, 'readiness probe label');
  const command = validateProbeCommand(s.command);
  const args = s.args === undefined ? [] : s.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    throw new TypeError('readiness probe args must be an array of strings');
  }
  assertNoLogin([command, ...args]);
  const exitMap = validateExitMap(s.exitMap);
  const timeoutMs = s.timeoutMs === undefined ? DEFAULT_PROBE_TIMEOUT_MS : s.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('readiness probe timeoutMs must be an integer > 0');
  }
  const key = `${pluginId}.${id}`;
  const entry = Object.freeze({
    key,
    id,
    label,
    command,
    args: Object.freeze(args.slice()),
    exitMap: Object.freeze(exitMap),
    timeoutMs,
    pluginId,
  });
  pushUndo(undo, mapAdd(readinessProbes, key, entry, 'readiness probe'));
}

// ── Queries (raw; the lazy-loading wrappers live where ensureLoaded does) ──────────────────────────

function listHarnessPlugins() {
  return expectedPlugins.map((entry) => ({
    host: entry.host,
    marketplace: { name: entry.marketplace.name, source: entry.marketplace.source },
    plugin: entry.plugin,
    enabled: entry.enabled,
    pluginId: entry.pluginId,
  }));
}

function listBackendSelectors() {
  return [...backendSelectors.values()].map((entry) => ({
    key: entry.key,
    label: entry.label,
    values: [...entry.values],
    pluginId: entry.pluginId,
  }));
}

function listReadinessProbes() {
  return [...readinessProbes.values()].map((entry) => ({
    key: entry.key,
    id: entry.id,
    label: entry.label,
    command: entry.command,
    args: [...entry.args],
    exitMap: { ...entry.exitMap },
    timeoutMs: entry.timeoutMs,
    pluginId: entry.pluginId,
  }));
}

/** The registered selector for `key`, or null (internal — the runner below uses it). */
function getBackendSelector(key) {
  return backendSelectors.get(key) || null;
}

/**
 * `applyBackendSelections(map, { now })`. For each own key of `map` that names a registered selector
 * AND whose value is one of its `values`, calls `apply(value, ctx)` ONCE. Anything else is reported,
 * never applied: an unknown selector or invalid value is `{ status: 'skipped', reason }`, and a throw
 * or a bad return is `{ status: 'error', detail }`. Always resolves — never rejects.
 */
async function applyBackendSelections(map, { now } = {}) {
  const selections = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  const keys = Object.keys(selections);
  if (keys.length === 0) return [];
  const nowValue = typeof now === 'function' ? now() : (now === undefined ? new Date().toISOString() : now);
  const out = [];
  for (const key of keys) {
    const value = selections[key];
    const selector = backendSelectors.get(key);
    if (!selector) {
      out.push({ key, value, status: 'skipped', reason: 'unknown_selector' });
      continue;
    }
    if (typeof value !== 'string' || !selector.values.includes(value)) {
      out.push({ key, value, status: 'skipped', reason: 'invalid_value' });
      continue;
    }
    let result;
    try {
      result = await selector.apply(value, { now: nowValue, key, pluginId: selector.pluginId });
    } catch (error) {
      out.push({ key, value, status: 'error', detail: String((error && error.message) || error) });
      continue;
    }
    if (!result || typeof result !== 'object' || !SELECTION_STATUSES.includes(result.status)) {
      out.push({ key, value, status: 'error', detail: 'apply() returned an unexpected result' });
      continue;
    }
    const row = { key, value, status: result.status };
    if (result.detail !== undefined) row.detail = String(result.detail);
    out.push(row);
  }
  return out;
}

/** Drop every harness registry (called by resetPluginHost()). */
function reset() {
  expectedPlugins = [];
  backendSelectors = new Map();
  readinessProbes = new Map();
}

module.exports = {
  addExpectedPlugin,
  registerBackendSelector,
  registerReadinessProbe,
  listHarnessPlugins,
  listBackendSelectors,
  listReadinessProbes,
  getBackendSelector,
  applyBackendSelections,
  reset,
};
