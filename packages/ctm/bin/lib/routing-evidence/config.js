'use strict';

// The `<dataDir>/routing-evidence.config.json` reader. Every role's statistical floors and margins are
// constants with a code default (packages/shared/routing-rule-compute.js `DEFAULTS`); a user overrides any of
// them per role in one file. The file is DATA:
//
//   { "roles": { "reviewer": { "margin": 0.10, "nMinPerClass": 10, "guardrailBreachP": 0.80 },
//                "worker":   { "margin": 0.10 },
//                "lead":     { "nMinPerClass": 10 } } }
//
// A missing file, a missing role and a missing field each fall back to the code default with NO warning
// ("a missing or partial file falls back to the code defaults"). An unreadable file, invalid JSON,
// a wrong shape, or an out-of-range value falls back for THAT field and appends a warning string — the
// reader never throws ("an invalid file is reported and ignored, never thrown"). This module names
// no model, route or provider: every value it returns is a statistical constant.

const fs = require('node:fs');
const path = require('node:path');

const { DEFAULTS } = require('@memda/shared/routing-rule-compute');

/** The file's name inside the data dir. */
const CONFIG_FILENAME = 'routing-evidence.config.json';

/** The roles a config may carry — the same closed set a study declares (study-format.js `ROLES`). */
const ROLES = Object.freeze(['lead', 'worker', 'reviewer']);

/**
 * Every tunable field, with its validity predicate and the phrase a warning names it by. The ranges are
 * fixed here: a margin is a non-inferiority margin in (0, 0.5]; a floor is a positive
 * integer count; every probability is strictly in (0, 1).
 */
const FIELD_RULES = Object.freeze({
  margin: { ok: (v) => Number.isFinite(v) && v > 0 && v <= 0.5, phrase: 'a number in (0, 0.5]' },
  nMinPerClass: { ok: (v) => Number.isInteger(v) && v > 0, phrase: 'a positive integer' },
  pDecide: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  guardrailBreachP: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  guardrailDelta: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  kappaMin: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  kappaSampleShare: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  stageShare: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
  defaultPd: { ok: (v) => Number.isFinite(v) && v > 0 && v < 1, phrase: 'a probability in (0, 1)' },
});

/** The code defaults, one fresh copy per role so a caller can mutate its own object freely. */
function defaultRoles() {
  const roles = {};
  for (const role of ROLES) roles[role] = { ...DEFAULTS };
  return roles;
}

/**
 * Read and validate one role object, mutating `roles[role]`. A bad value is skipped (the default
 * stands) and one warning is appended.
 * @param {object} target the role's resolved config (already carrying the defaults)
 * @param {object} rawRole the role object from the file
 * @param {string} role
 * @param {string[]} warnings
 */
function applyRole(target, rawRole, role, warnings) {
  for (const field of Object.keys(FIELD_RULES)) {
    if (!(field in rawRole)) continue;
    const value = rawRole[field];
    if (FIELD_RULES[field].ok(value)) {
      target[field] = value;
      continue;
    }
    warnings.push(
      `${CONFIG_FILENAME}: roles.${role}.${field} must be ${FIELD_RULES[field].phrase} `
      + `(got ${JSON.stringify(value)}); using ${JSON.stringify(DEFAULTS[field])}`,
    );
  }
}

/**
 * Resolve the per-role routing config.
 *
 * @param {string} dataDir the directory that holds `routing-evidence.config.json` (the CLI uses the
 *   directory of its `--db` file, so a test's temp dir is self-contained)
 * @returns {{roles: Record<'lead'|'worker'|'reviewer', object>, warnings: string[]}}
 */
function readRoutingConfig(dataDir) {
  const roles = defaultRoles();
  const warnings = [];
  if (typeof dataDir !== 'string' || dataDir === '') return { roles, warnings };

  const file = path.join(dataDir, CONFIG_FILENAME);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a missing config file is the normal case — the code defaults stand, with no warning
    if (error && error.code === 'ENOENT') return { roles, warnings };
    warnings.push(`could not read ${CONFIG_FILENAME} (${error && error.code ? error.code : 'read_error'}); using defaults`);
    return { roles, warnings };
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // expected: invalid JSON is REPORTED and ignored, never thrown
    warnings.push(`${CONFIG_FILENAME} is not valid JSON; using defaults`);
    return { roles, warnings };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${CONFIG_FILENAME} must be a JSON object; using defaults`);
    return { roles, warnings };
  }
  if (raw.roles === undefined) return { roles, warnings };
  if (!raw.roles || typeof raw.roles !== 'object' || Array.isArray(raw.roles)) {
    warnings.push(`${CONFIG_FILENAME}: "roles" must be an object; using defaults`);
    return { roles, warnings };
  }

  for (const role of ROLES) {
    const rawRole = raw.roles[role];
    if (rawRole === undefined) continue;
    if (!rawRole || typeof rawRole !== 'object' || Array.isArray(rawRole)) {
      warnings.push(`${CONFIG_FILENAME}: roles.${role} must be an object; using defaults`);
      continue;
    }
    applyRole(roles[role], rawRole, role, warnings);
  }
  return { roles, warnings };
}

module.exports = {
  CONFIG_FILENAME,
  ROLES,
  FIELD_RULES,
  readRoutingConfig,
};
