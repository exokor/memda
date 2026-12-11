'use strict';

// ONE place that turns a
// memory-profile role into the options a fork or a worker_threads Worker is constructed with, so
// every spawn site changes by one call:
//
//   forkExecArgv(name, baseExecArgv, profile)  -> an execArgv array for a forked CHILD process
//                                                 (--max-old-space-size, +--max-semi-space-size)
//   workerOptions(role, baseOptions, profile)  -> worker_threads options with `name: 'ctm.<role>'`
//                                                 and a profile-derived `resourceLimits`
//
// The profile is injected on every call (the default is getMemoryProfile()); tests pass their own
// so they never touch process.env. The rules:
//   * null in the table = no cap: the site keeps whatever it passes today.
//   * `resourceLimits`/execArgv the site already passes are PRESERVED; when the profile gives a
//     limit it is applied only when it is LOWER than the site's own — an existing limit is never
//     raised.
//   * an explicit NODE_OPTIONS / already-present flag is respected: a flag is never duplicated.

const { getMemoryProfile } = require('./memory-profile');

function _table(profile) {
  const sizes = (profile || getMemoryProfile()).sizes;
  return sizes ? sizes : {};
}

function _childCap(name, profile) {
  const table = _table(profile).childHeapMb;
  return table && Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null;
}

function _workerCap(role, profile) {
  const table = _table(profile).workerHeapMb;
  return table && Object.prototype.hasOwnProperty.call(table, role) ? table[role] : null;
}

// Never raise: `next` wins only when there is no finite existing limit, or it is already lower.
function _lowerOrKeep(current, next) {
  return Number.isFinite(current) && current <= next ? current : next;
}

function _hasFlag(argv, flag) {
  return argv.some((arg) => String(arg) === flag || String(arg).startsWith(`${flag}=`));
}

function _nodeOptionsSets(nodeOptions, flag) {
  return typeof nodeOptions === 'string' && nodeOptions.split(/\s+/).some((token) => token === flag || token.startsWith(`${flag}=`));
}

/**
 * execArgv for a forked child of profile role `name` (a packages/ctm/lib/*-client.js fork or
 * a memda forked worker). Returns a NEW array: `baseExecArgv` plus the profile's heap flags, minus
 * any flag the site (or NODE_OPTIONS) already sets.
 * @param {string} name            the sizes.childHeapMb key (e.g. 'ctm.spawnBroker', 'memda.mcpGateway')
 * @param {string[]} [baseExecArgv]
 * @param {object} [profile]       an injected memory profile; defaults to getMemoryProfile()
 * @returns {string[]}
 */
function forkExecArgv(name, baseExecArgv, profile) {
  const out = Array.isArray(baseExecArgv) ? [...baseExecArgv] : [];
  const cap = _childCap(name, profile);
  if (!cap || cap.oldMb == null) return out;
  const nodeOptions = (profile && profile.env && profile.env.NODE_OPTIONS) || process.env.NODE_OPTIONS;
  if (!_hasFlag(out, '--max-old-space-size') && !_nodeOptionsSets(nodeOptions, '--max-old-space-size')) {
    out.push(`--max-old-space-size=${cap.oldMb}`);
  }
  if (cap.semiMb != null && !_hasFlag(out, '--max-semi-space-size') && !_nodeOptionsSets(nodeOptions, '--max-semi-space-size')) {
    out.push(`--max-semi-space-size=${cap.semiMb}`);
  }
  return out;
}

/**
 * worker_threads options for profile role `role`: `name: 'ctm.<role>'` always, plus a
 * profile-derived `resourceLimits` merged on top of `base.resourceLimits`.
 * @param {string} role            a sizes.workerHeapMb key (e.g. 'readPool', 'dbOwner')
 * @param {object} [baseOptions]   the site's own Worker options (workerData/env/resourceLimits/...)
 * @param {object} [profile]       an injected memory profile; defaults to getMemoryProfile()
 * @returns {object}
 */
function workerOptions(role, baseOptions, profile) {
  const base = baseOptions && typeof baseOptions === 'object' ? baseOptions : {};
  const options = { ...base, name: `ctm.${role}` };
  const cap = _workerCap(role, profile);
  if (!cap || cap.oldMb == null) return options;
  const limits = { ...(base.resourceLimits || {}) };
  limits.maxOldGenerationSizeMb = _lowerOrKeep(Number(limits.maxOldGenerationSizeMb), cap.oldMb);
  if (cap.semiMb != null) {
    limits.maxYoungGenerationSizeMb = _lowerOrKeep(Number(limits.maxYoungGenerationSizeMb), cap.semiMb);
  }
  options.resourceLimits = limits;
  return options;
}

module.exports = { workerOptions, forkExecArgv };
