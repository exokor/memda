'use strict';
// @test-inputs: ../tools/no-file-shipping-lint.js ../packages/ctm/lint/no-file-shipping-baseline.json ../packages/shared/repo-root.js
//
// The no-file-shipping lint's mechanism.
// Each case builds a TINY throwaway fixture tree
// under os.tmpdir() (never in-tree) that mimics the scanned layout
// (`packages/ctm/lib|db|server`), so the shapes the rule names are proven against the REAL bin:
//   * a producer OBJECT (`{ entityType: 'transcript_file' }`) fails;
//   * a producer CALL (`enqueueTranscriptFilesForSession(...)`) fails;
//   * the retired CONSUMER (`case 'transcript_file': case 'transcript_manifest':` returning the
//     retirement answer) is clean;
//   * the receiver's op ALLOW-LIST array is clean;
//   * the real repository, at its checked-in baseline 0, is clean.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// The bin directory is resolved, never spelled: repo-root-join-lint / layout-literal-lint refuse a
// literal `tools` segment on the repo root, and the OSS export renames that directory.
const { binScript } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT = binScript('no-file-shipping-lint.js', __dirname);

// Build a fixture tree `<tmp>/<case>/packages/ctm/<area>/<file>` from { area -> { relPath: source } }
// and return its root. The tree is always removed again (no residue).
function buildFixture(caseName, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `no-file-shipping-lint-${caseName}-`));
  for (const [area, byRelPath] of Object.entries(files)) {
    for (const [relPath, source] of Object.entries(byRelPath)) {
      const abs = path.join(root, 'packages', 'ctm', area, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, source);
    }
  }
  return root;
}

function run(root) {
  const args = root ? [LINT, '--root', root] : [LINT];
  return spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8' });
}

function withFixture(caseName, files, fn) {
  const root = buildFixture(caseName, files);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a producer object naming transcript_file fails', () => {
  withFixture('producer-object', {
    lib: { 'producer.js': "module.exports = (id) => ({ entityType: 'transcript_file', entityId: id, op: 'upsert' });\n" },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /N-1/);
    assert.match(result.stderr, /transcript_file/);
  });
});

test('a producer object naming transcript_manifest fails', () => {
  withFixture('producer-manifest', {
    lib: { 'manifest.js': "module.exports = (id) => ({ entityType: 'transcript_manifest', entityId: id });\n" },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /transcript_manifest/);
  });
});

test('a producer call (enqueueTranscriptFilesForSession) fails', () => {
  withFixture('producer-call', {
    lib: { 'enqueue.js': "module.exports = (id) => enqueueTranscriptFilesForSession(id, true, {});\n" },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /N-2/);
    assert.match(result.stderr, /enqueueTranscriptFilesForSession/);
  });
});

test('the retired consumer case labels (27-set-session shape) are clean', () => {
  withFixture('retired-consumer', {
    db: {
      'parts/27-set-session.js': [
        "'use strict';",
        'function apply(entityType) {',
        '  switch (entityType) {',
        "    case 'transcript_file':",
        "    case 'transcript_manifest':",
        "      return { materialized: false, retired: 'transcript_copy_removed' };",
        '    default:',
        '      return { materialized: false, unsupported: true };',
        '  }',
        '}',
        'module.exports = apply;',
        '',
      ].join('\n'),
    },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /\[no-file-shipping-lint\] OK/);
  });
});

test('a receiver op allow-list array is clean (a vocabulary, not an enqueue)', () => {
  withFixture('op-allowlist', {
    lib: { 'ops.js': "module.exports = Object.freeze(['cursor', 'upload', 'replica', 'transcriptWants', 'transcriptChunk']);\n" },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});

test('a same-machine store helper whose verb and token are separated is clean', () => {
  withFixture('local-store', {
    lib: { 'store.js': "module.exports = (db, p) => seedBakTranscriptFileCursor(db, p);\n" },
  }, (root) => {
    const result = run(root);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});

test('the real repository passes at its checked-in baseline 0', () => {
  const result = run();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[no-file-shipping-lint\] OK: 0 pre-existing transcript-shipping site\(s\)/);
});
