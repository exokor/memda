'use strict';

/*
 * The pure,
 * data-only release schema authority for the two migration domains this product ships.
 *
 * Why this exists: the release/packaging surface used to rediscover each domain's schema
 * target by scanning application source (a named `migrateToVN` identifier, or a literal
 * nested inside a dependency-injected factory), which cannot see a ladder's real highest
 * version and cannot be reviewed as data. The single reviewed owner is now
 * packages/shared/release-schema.json — explicit version arrays plus each domain's version
 * authority — and this module is the only adapter over it. Both application registries
 * (packages/ctm/db.js's `_defaultMigrationSteps()` and packages/agent/brain/migrations.js's
 * `MIGRATIONS`) validate their complete callable key set against it at construction time;
 * neither the JSON nor this adapter opens a database, loads an app module, or executes a
 * migration.
 *
 * Canonical: packages/shared/release-contract.js (+ packages/shared/release-schema.json) — the former
 * byte-identical twin at packages/agent/shared/release-contract.js (+ packages/agent/shared/release-schema.json)
 * has been removed: memda now requires this file directly. The
 * packages/installer/lib copy beside this comment is a separate, still-live vendoring (so the
 * installer package can run without the rest of this repo); edit canonical first, then re-copy.
 *
 * This module requires ONLY its sibling release-schema.json — no fs, no app module, no
 * native dependency — so a require() of it can never initialize a database or a service.
 */

const METADATA = require('./release-schema.json');

const CONTRACT_CODE = 'RELEASE_SCHEMA_CONTRACT_INVALID';
const SCHEMA = 1;
const DOMAIN_AUTHORITIES = Object.freeze({
  ctm: 'ctm-settings',
  memda: 'sqlite-user-version',
});
const DOMAINS = Object.freeze(Object.keys(DOMAIN_AUTHORITIES));
const SORTED_DOMAINS = Object.freeze([...DOMAINS].sort());
const VERSION_KEY_RE = /^[1-9][0-9]*$/;

function invalid(detail) {
  const error = new Error(`[release-contract] ${detail}`);
  error.code = CONTRACT_CODE;
  return error;
}

/** A record/registry object literal — never an array, function, class instance or Date.
 * The prototype-chain test is deliberately realm-independent: a caller may hand this
 * module an object built inside a `node:vm` context (the CTM metadata VM does exactly
 * that), whose Object.prototype is a DIFFERENT object from this realm's. */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** Canonical positive integer *key* form: "7" yes, "07"/"7.0"/" 7"/"-1"/"0"/"x" no. */
function isCanonicalVersionKey(key) {
  return typeof key === 'string' && VERSION_KEY_RE.test(key) && Number.isSafeInteger(Number(key));
}

function isCanonicalVersionNumber(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function copyVersions(domain, versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    throw invalid(`${domain}: versions must be a non-empty array`);
  }
  const checked = [];
  for (let index = 0; index < versions.length; index += 1) {
    const version = versions[index];
    if (!isCanonicalVersionNumber(version)) {
      throw invalid(`${domain}: version ${String(version)} is not a canonical positive integer`);
    }
    // Ascending order, no duplicates and no gaps starting at 1 are one condition:
    // the entry at index N is N + 1.
    if (version !== index + 1) {
      throw invalid(
        `${domain}: versions must ascend from 1 with no gap or duplicate ` +
          `(index ${index} holds ${version}, expected ${index + 1})`
      );
    }
    checked.push(version);
  }
  return checked;
}

function copyDomainMetadata(domain, entry) {
  if (!isPlainObject(entry)) throw invalid(`${domain}: domain metadata must be a plain object`);
  const unknown = Object.keys(entry).filter((key) => key !== 'authority' && key !== 'versions');
  if (unknown.length > 0) throw invalid(`${domain}: unknown domain key(s): ${unknown.join(', ')}`);
  const authority = DOMAIN_AUTHORITIES[domain];
  if (entry.authority !== authority) throw invalid(`${domain}: authority must be ${authority}`);
  return { authority, versions: copyVersions(domain, entry.versions) };
}

/** Validate a release-schema metadata value and return a deep-frozen COPY of it. Never
 * returns the input, never freezes the input, and never shares a nested reference with it. */
function validateReleaseSchemaMetadata(value) {
  if (!isPlainObject(value)) throw invalid('metadata must be a plain object');
  const unknown = Object.keys(value).filter((key) => key !== 'schema' && key !== 'domains');
  if (unknown.length > 0) throw invalid(`metadata carries unknown key(s): ${unknown.join(', ')}`);
  if (value.schema !== SCHEMA) throw invalid(`metadata.schema must be ${SCHEMA}`);
  if (!isPlainObject(value.domains)) throw invalid('metadata.domains must be a plain object');
  const declared = Object.keys(value.domains).sort();
  if (declared.length !== SORTED_DOMAINS.length
    || declared.some((name, index) => name !== SORTED_DOMAINS[index])) {
    throw invalid(`metadata.domains must be exactly ${DOMAINS.join(', ')}`);
  }
  const domains = {};
  for (const domain of DOMAINS) domains[domain] = copyDomainMetadata(domain, value.domains[domain]);
  return deepFreeze({ schema: SCHEMA, domains });
}

/** The validated canonical metadata — a frozen copy of packages/shared/release-schema.json, built
 * (and therefore validated) once at module load, so a missing or malformed data file is a
 * load-time refusal rather than a surprising runtime one. */
const CANONICAL = validateReleaseSchemaMetadata(METADATA);

/**
 * The release contract derived from metadata (the canonical file by default).
 *
 * `migrationInputs` is the range a migration runner may be pointed at; `readable` is the
 * range this code claims it can read WITHOUT migrating first. They are deliberately
 * different contracts: an older database must migrate before this application uses it, so
 * readability is narrow (this code's own target) while migration input starts at 0. This is
 * a conservative refusal policy, not a claim that every older schema is directly readable.
 *
 * Returns a deep-frozen, freshly built object: no caller can reach the canonical default
 * through the result, and no two results share a nested object.
 */
function releaseSchemaContract(metadata = CANONICAL) {
  const validated = validateReleaseSchemaMetadata(metadata);
  const targets = {};
  const migrationInputs = {};
  const readable = {};
  const authorities = {};
  for (const domain of DOMAINS) {
    const { authority, versions } = validated.domains[domain];
    const target = versions[versions.length - 1];
    targets[domain] = target;
    migrationInputs[domain] = { min: 0, max: target };
    readable[domain] = { min: target, max: target };
    authorities[domain] = authority;
  }
  return deepFreeze({ schema: SCHEMA, targets, migrationInputs, readable, authorities });
}

/**
 * Refuse a live migration registry that does not exactly cover its domain's canonical
 * ladder, and hand the validated registry straight back. `steps` values are only
 * typeof-checked — never called — so this is safe to run inside application construction and
 * inside a sandboxed source slice.
 *
 * The return value is the caller's OWN `steps` object, unchanged and unfrozen: this is a
 * declarative validated construction (`return assertMigrationRegistry('ctm', { ...map });`)
 * rather than a descriptor factory, so the application keeps its own mutable registry and
 * the helper adds no second ladder representation nobody reads.
 *
 * @param {string} domain 'ctm' | 'memda'
 * @param {Object<string, Function>} steps the domain's migration map
 * @param {{reservedVersions?: number[]}} [options] versions the domain deliberately keeps
 *   OUTSIDE the map but inside its ladder (CTM's v18 domain-split boundary)
 * @returns {Object<string, Function>} the caller's own `steps` object, validated but neither
 *   copied nor frozen; no migration is executed
 */
function assertMigrationRegistry(domain, steps, options = {}) {
  if (typeof domain !== 'string' || !Object.hasOwn(DOMAIN_AUTHORITIES, domain)) {
    throw invalid(`unknown migration domain ${JSON.stringify(domain)}`);
  }
  if (!isPlainObject(options)) throw invalid(`${domain}: options must be a plain object`);
  const unknownOptions = Object.keys(options).filter((key) => key !== 'reservedVersions');
  if (unknownOptions.length > 0) throw invalid(`${domain}: unknown option(s): ${unknownOptions.join(', ')}`);

  if (!isPlainObject(steps)) throw invalid(`${domain}: migration registry must be a plain object`);
  const registered = [];
  for (const key of Object.keys(steps)) {
    if (!isCanonicalVersionKey(key)) {
      throw invalid(`${domain}: registry key ${JSON.stringify(key)} is not a canonical positive integer version`);
    }
    if (typeof steps[key] !== 'function') {
      throw invalid(`${domain}: registry version ${key} is not callable`);
    }
    registered.push(Number(key));
  }

  const { reservedVersions = [] } = options;
  if (!Array.isArray(reservedVersions)) throw invalid(`${domain}: reservedVersions must be an array`);
  const reserved = [];
  for (const version of reservedVersions) {
    if (!isCanonicalVersionNumber(version)) {
      throw invalid(`${domain}: reserved version ${String(version)} is not a canonical positive integer`);
    }
    if (reserved.includes(version)) throw invalid(`${domain}: reserved version ${version} is listed twice`);
    if (registered.includes(version)) {
      throw invalid(`${domain}: version ${version} is both a registered step and a reserved version`);
    }
    reserved.push(version);
  }

  const ladderVersions = [...registered, ...reserved].sort((a, b) => a - b);
  const expected = CANONICAL.domains[domain].versions;
  const missing = expected.filter((version) => !ladderVersions.includes(version));
  const unexpected = ladderVersions.filter((version) => !expected.includes(version));
  if (missing.length > 0 || unexpected.length > 0) {
    const detail = [
      missing.length > 0 ? `missing ${missing.join(', ')}` : null,
      unexpected.length > 0 ? `unexpected ${unexpected.join(', ')}` : null,
    ].filter(Boolean).join('; ');
    throw invalid(
      `${domain}: registry does not cover the canonical ${expected.length}-version ladder ` +
        `(1..${expected[expected.length - 1]}): ${detail}`
    );
  }

  return steps;
}

module.exports = {
  validateReleaseSchemaMetadata,
  releaseSchemaContract,
  assertMigrationRegistry,
};
