'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { collectRunArtifactClassification } = require('../coding-orchestrator');

// An embedded repository (a nested `.baseline/` repo copy) is reported by git as
// a single directory entry rather than expanded. A directory must never reach the
// artifact manifest, where validateArtifactManifestFiles rejects anything that is
// not a regular file and throws — that would fail the turn over the harness's own
// bookkeeping.
test('an embedded-repo directory created during the run never fails the turn', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-dir-artifact-'));
  const git = (args, at = cwd) => execFileSync('git', args, { env: sanitizedGitEnv(), cwd: at });
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 't@example.com']);
    git(['config', 'user.name', 'T']);
    fs.writeFileSync(path.join(cwd, 'seed.txt'), 'seed\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'seed']);

    // A genuine file deliverable...
    fs.writeFileSync(path.join(cwd, 'real.js'), 'module.exports = 1;\n');
    // ...alongside a nested repo, which git reports as a single directory entry.
    const nested = path.join(cwd, '.baseline');
    fs.mkdirSync(nested);
    git(['init', '-q'], nested);
    fs.writeFileSync(path.join(nested, 'copy.js'), 'module.exports = 2;\n');

    // Prove the fixture actually reproduces the condition, so this test can
    // never pass vacuously if git's reporting of nested repos ever changes.
    const porcelain = execFileSync('git', ['status', '--porcelain'], { env: sanitizedGitEnv(), cwd, encoding: 'utf8' });
    assert.match(porcelain, /\.baseline\/?$/m, 'fixture must produce a bare directory entry');

    const result = await collectRunArtifactClassification({
      cwd,
      baseline: null,
      successfulEditTargets: ['real.js'],
      artifactObservations: [],
      requestedPaths: [],
    });

    assert.ok(result, 'classification must be produced, not thrown away');
    assert.ok(!result.changedFiles.includes('.baseline'), 'a directory must not be admitted as an artifact');
    assert.ok(result.changedFiles.includes('real.js'), 'the genuine file deliverable must survive the filter');
    assert.ok(!result.finalizationFiles.includes('.baseline'), 'a directory must not reach finalization');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
