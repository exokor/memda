'use strict';

const { AUTHORITIES } = require('./authority-evidence-store');
const { assertIsolatedPath } = require('../test-isolation');

const BUILD_RE = /^[a-f0-9]{40}$/;
const PRIMARY_PORTS = new Set([3456, 3457]);
const COUNT_FIELDS = Object.freeze([
  'candidateEpisodes',
  'rollbackEpisodes',
  'postDeletionEpisodes',
  'mismatches',
  'incomplete',
  'criticalFailures',
  'skipped',
]);

function count(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(label + ' must be a non-negative integer');
  }
  return number;
}

function validateAuthorityEpisodeManifest(input = {}) {
  if (input.schemaVersion !== 1) throw new TypeError('authority episode manifest schemaVersion must be 1');
  const candidateBuildSha = String(input.candidateBuildSha || '').toLowerCase();
  if (!BUILD_RE.test(candidateBuildSha)) {
    throw new TypeError('authority episode manifest requires a committed 40-character build');
  }
  if (input.generatedBy !== 'session-runtime-episode-lab-v1') {
    throw new TypeError('authority episode manifest generator is invalid');
  }
  const resources = input.resources || {};
  const ctmPort = count(resources.ctmPort, 'resources.ctmPort');
  const memdaPort = count(resources.memdaPort, 'resources.memdaPort');
  if (PRIMARY_PORTS.has(ctmPort) || PRIMARY_PORTS.has(memdaPort)) {
    throw new Error('authority episode manifest cannot use a primary CTM or Memda port');
  }
  if (ctmPort < 1024 || memdaPort < 1024 || ctmPort === memdaPort) {
    throw new Error('authority episode manifest requires distinct non-privileged ports');
  }
  // Item C: mirror tests/helpers/session-runtime-episode.js's assertResources -- isolation
  // must be DERIVED from the real dataDir/home paths via assertIsolatedPath, never trusted as
  // a caller-asserted boolean (which a manifest producer could simply hardcode to `true`
  // without the roots ever actually living under os.tmpdir()).
  if (typeof resources.isolatedHome === 'boolean' || typeof resources.isolatedData === 'boolean') {
    throw new Error('authority episode manifest must carry resources.dataDir/resources.home, not a caller-asserted boolean');
  }
  const isolatedData = assertIsolatedPath(resources.dataDir);
  const isolatedHome = assertIsolatedPath(resources.home);
  if (!isolatedData || !isolatedHome) {
    throw new Error('authority episode manifest requires isolated home and data roots');
  }
  if (!input.authorities || typeof input.authorities !== 'object' || Array.isArray(input.authorities)) {
    throw new TypeError('authority episode manifest authorities are required');
  }
  const authorities = {};
  for (const [authority, raw] of Object.entries(input.authorities)) {
    if (!AUTHORITIES.includes(authority)) {
      throw new TypeError('unknown SessionRuntime authority: ' + authority);
    }
    const row = {};
    for (const field of COUNT_FIELDS) row[field] = count(raw?.[field], authority + '.' + field);
    if (!Array.isArray(raw?.missingScenarioClasses)) {
      throw new TypeError(authority + '.missingScenarioClasses must be an array');
    }
    row.missingScenarioClasses = Object.freeze(raw.missingScenarioClasses.map(String));
    if (row.skipped > 0) throw new Error(authority + ' has skipped episodes');
    const qualified = row.candidateEpisodes >= 30
      && row.rollbackEpisodes >= 5
      && row.postDeletionEpisodes >= 30
      && row.mismatches === 0
      && row.incomplete === 0
      && row.criticalFailures === 0
      && row.missingScenarioClasses.length === 0;
    if (!qualified) throw new Error(authority + ' is not qualified');
    authorities[authority] = Object.freeze(row);
  }
  if (Object.keys(authorities).length === 0) {
    throw new Error('authority episode manifest requires at least one qualified authority');
  }
  return Object.freeze({
    schemaVersion: 1,
    candidateBuildSha,
    generatedBy: input.generatedBy,
    resources: Object.freeze({
      ctmPort,
      memdaPort,
      isolatedHome,
      isolatedData,
    }),
    authorities: Object.freeze(authorities),
  });
}

module.exports = { validateAuthorityEpisodeManifest };
