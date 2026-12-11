'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  validateArtifactManifestFiles,
  ArtifactClass,
} = require('../coding/goal/artifact-manifest');

// `git status` reports an UNTRACKED DIRECTORY as a single entry, so a directory
// path can arrive in the changed-file list looking like a file the run touched.
// validateArtifactManifestFiles() must DROP such an entry and report it, never
// throw: an unhandled error here would surface as turn_terminal {status:'failed',
// reason:'internal_error'} and kill a turn whose code work was already complete.
function withWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-artifact-dir-'));
  try {
    return fn(fs.realpathSync(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a directory artifact is dropped and reported, never thrown on', () => {
  withWorkspace((cwd) => {
    fs.mkdirSync(path.join(cwd, '.baseline'));
    fs.writeFileSync(path.join(cwd, 'real.js'), 'module.exports = 1;\n');

    const warnings = [];
    const manifest = {
      artifacts: [
        { path: '.baseline', class: ArtifactClass.SOURCE_CODE, operation: 'write' },
        { path: 'real.js', class: ArtifactClass.SOURCE_CODE, operation: 'write' },
      ],
      changedFiles: ['.baseline', 'real.js'],
    };

    const validated = validateArtifactManifestFiles(manifest, {
      cwd,
      logger: { warn: (msg) => warnings.push(String(msg)) },
    });

    const paths = validated.artifacts.map((a) => a.path);
    assert.deepEqual(paths, ['real.js'], 'the directory must be dropped, the file kept');
    assert.equal(warnings.length, 1, 'the drop must be reported, not silent');
    assert.match(warnings[0], /\.baseline/);
  });
});

test('a workspace escape still throws — the drop does not weaken containment', () => {
  withWorkspace((cwd) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-outside-'));
    try {
      fs.mkdirSync(path.join(outside, 'escaped'));
      fs.symlinkSync(path.join(outside, 'escaped'), path.join(cwd, 'link'));
      assert.throws(
        () => validateArtifactManifestFiles({
          artifacts: [{ path: 'link', class: ArtifactClass.SOURCE_CODE, operation: 'write' }],
          changedFiles: ['link'],
        }, { cwd, logger: { warn() {} } }),
        /escapes workspace/,
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('a genuinely non-regular, non-directory file still throws', (t) => {
  withWorkspace((cwd) => {
    const fifo = path.join(cwd, 'pipe');
    const { spawnSync } = require('node:child_process');
    const made = spawnSync('mkfifo', [fifo]);
    if (made.status !== 0) {
      t.skip('mkfifo unavailable');
      return;
    }
    assert.throws(
      () => validateArtifactManifestFiles({
        artifacts: [{ path: 'pipe', class: ArtifactClass.SOURCE_CODE, operation: 'write' }],
        changedFiles: ['pipe'],
      }, { cwd, logger: { warn() {} } }),
      /must resolve to a regular file/,
    );
  });
});
