'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const CLI = path.join(__dirname, '..', 'bin', 'session-runtime-evidence-lint.js');

function fixture(ctmPort = 4211, dataDir, home) {
  return {
    schemaVersion: 1,
    candidateBuildSha: 'a'.repeat(40),
    generatedBy: 'session-runtime-episode-lab-v1',
    // Item C: isolatedHome/isolatedData are DERIVED from real dataDir/home paths via
    // assertIsolatedPath -- a caller-asserted boolean is rejected outright.
    resources: {
      ctmPort, memdaPort: 4212, dataDir, home,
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
  };
}

test('evidence lint accepts a qualified manifest and rejects primary resources', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-authority-manifest-'));
  try {
    const valid = path.join(dir, 'valid.json');
    const invalid = path.join(dir, 'invalid.json');
    const home = path.join(dir, 'home');
    fs.writeFileSync(valid, JSON.stringify(fixture(4211, dir, home)));
    fs.writeFileSync(invalid, JSON.stringify(fixture(3456, dir, home)));
    const pass = spawnSync(process.execPath, [CLI, valid], { encoding: 'utf8' });
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /PASS/);
    const fail = spawnSync(process.execPath, [CLI, invalid], { encoding: 'utf8' });
    assert.notEqual(fail.status, 0);
    assert.match(fail.stderr, /primary CTM or Memda port/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
