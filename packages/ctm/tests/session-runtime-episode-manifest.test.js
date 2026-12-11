'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  validateAuthorityEpisodeManifest,
} = require('../lib/session-runtime/authority-episode-manifest');

const BUILD = 'a'.repeat(40);
const DATA_DIR = path.join(os.tmpdir(), 'ctm-episode-manifest-test');
const HOME_DIR = path.join(DATA_DIR, 'home');

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    candidateBuildSha: BUILD,
    generatedBy: 'session-runtime-episode-lab-v1',
    resources: {
      ctmPort: 4211,
      memdaPort: 4212,
      dataDir: DATA_DIR,
      home: HOME_DIR,
    },
    authorities: {
      attachment: {
        candidateEpisodes: 30,
        rollbackEpisodes: 5,
        postDeletionEpisodes: 30,
        mismatches: 0,
        incomplete: 0,
        criticalFailures: 0,
        skipped: 0,
        missingScenarioClasses: [],
      },
    },
    ...overrides,
  };
}

test('episode manifests accept one committed build with isolated resources and no missing evidence', () => {
  const normalized = validateAuthorityEpisodeManifest(manifest());
  assert.equal(normalized.candidateBuildSha, BUILD);
  assert.equal(normalized.resources.ctmPort, 4211);
  assert.equal(normalized.resources.isolatedHome, true);
  assert.equal(normalized.resources.isolatedData, true);
  assert.equal(Object.isFrozen(normalized), true);
});

// Item C: isolatedHome/isolatedData must be DERIVED from resources.dataDir/resources.home via
// assertIsolatedPath, never accepted as a caller-asserted boolean -- a manifest producer could
// otherwise hardcode `true` without either root ever actually living under os.tmpdir().
test('a caller-asserted isolatedHome/isolatedData boolean is rejected outright', () => {
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      resources: {
        ctmPort: 4211, memdaPort: 4212, dataDir: DATA_DIR, home: HOME_DIR, isolatedHome: true,
      },
    })),
    /caller-asserted boolean/,
  );
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      resources: {
        ctmPort: 4211, memdaPort: 4212, dataDir: DATA_DIR, home: HOME_DIR, isolatedData: true,
      },
    })),
    /caller-asserted boolean/,
  );
});

test('a dataDir/home outside tmpdir (or under .memda) fails closed even though the manifest never said "isolated: true"', () => {
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      resources: {
        ctmPort: 4211, memdaPort: 4212, dataDir: path.join(os.homedir(), '.memda', 'data'), home: HOME_DIR,
      },
    })),
    /requires isolated home and data roots/,
  );
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      resources: {
        ctmPort: 4211, memdaPort: 4212, dataDir: DATA_DIR, home: path.join(DATA_DIR, '.memda'),
      },
    })),
    /requires isolated home and data roots/,
  );
});

test('primary ports, dirty builds, skips, and incomplete evidence fail closed', () => {
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      resources: {
        ctmPort: 3456, memdaPort: 4212, dataDir: DATA_DIR, home: HOME_DIR,
      },
    })),
    /primary CTM or Memda port/,
  );
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({ candidateBuildSha: 'dirty' })),
    /committed 40-character build/,
  );
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      authorities: {
        attachment: {
          ...manifest().authorities.attachment,
          skipped: 1,
        },
      },
    })),
    /attachment has skipped episodes/,
  );
  assert.throws(
    () => validateAuthorityEpisodeManifest(manifest({
      authorities: {
        attachment: {
          ...manifest().authorities.attachment,
          incomplete: 1,
        },
      },
    })),
    /attachment is not qualified/,
  );
});
