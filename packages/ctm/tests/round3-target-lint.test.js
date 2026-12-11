'use strict';

// round3-target-lint.js's occludingDomWriterCount must throw when its manifest's
// fileKey was never actually scanned by the occluding-dom-writer reader (a broken/renamed
// path, or a config.roots/exclude mistake), never silently report 0 -- but it must NOT
// throw for a file that genuinely has zero occluding-writer sites today (public/index.html,
// per lint/round3-targets.json's ceiling:0 row), since countsForConfig's result map omits
// clean files exactly the same way it omits unscanned ones.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  READERS,
  occludingDomWriterCount,
} = require('../bin/round3-target-lint');

const {
  analyze: analyzeRenderUngated,
  compileTestMatchPattern,
  readBaseline: readRenderUngatedBaseline,
  DEFAULT_CONFIG_PATH: RENDER_UNGATED_CONFIG_PATH,
  DEFAULT_BASELINE_PATH: RENDER_UNGATED_BASELINE_PATH,
} = require('../bin/render-ungated-lint');

const repoRoot = path.resolve(__dirname, '..', '..', '..');

test('the registered occluding-dom-writers reader returns 0 for a genuinely clean, scanned file', () => {
  assert.equal(READERS['occluding-dom-writers-index-html'](repoRoot), 0);
});

test('occludingDomWriterCount throws when the fileKey was never scanned (reader may be broken)', () => {
  assert.throws(
    () => occludingDomWriterCount(
      repoRoot,
      'packages/ctm/lint/occluding-dom-writer.config.json',
      'public/this-file-does-not-exist.html',
    ),
    /was never scanned/,
  );
});

test('occludingDomWriterCount does not confuse an excluded (unscanned) file with a clean one', () => {
  // Build a throwaway config whose `exclude` removes the exact file we then query --
  // proves the guard checks "was this file among the scanned set", not merely
  // "does it exist on disk".
  const tmpDir = path.join(os.tmpdir(), `occluding-lint-test-${process.pid}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  // Use an isolated, empty registry fixture rather than the live production
  // public/js/presentation-projection-registry.js: this test only exercises the
  // excluded-vs-unscanned guard, and verifyNonOccludingFunctionsExist validates every
  // NON_OCCLUDING_PRESENTATION_FUNCTIONS entry against THIS config's own (deliberately
  // narrowed) roots/exclude -- so pointing at the real registry would make this test's
  // exclude:['public/index.html'] fixture brittle against any future classification
  // whose defining function lives only in index.html.
  const registryPath = path.join(tmpDir, 'empty-projection-registry.js');
  fs.writeFileSync(registryPath, 'module.exports = { REGISTERED_PROJECTION_WRITERS: [], NON_OCCLUDING_PRESENTATION_FUNCTIONS: {} };\n');
  const configPath = path.join(tmpDir, 'occluding-dom-writer.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectRoot: path.relative(tmpDir, path.join(repoRoot, 'packages/ctm')) || '.',
    baselinePath: path.join(tmpDir, 'baseline.json'),
    roots: ['public/index.html', 'public/js'],
    exclude: ['public/index.html'],
    projectionRegistry: path.relative(path.join(repoRoot, 'packages/ctm'), registryPath),
    writeVerbs: ['show'],
    coverNouns: ['Overlay'],
  }, null, 2));
  const configRel = path.relative(repoRoot, configPath);
  assert.throws(
    () => occludingDomWriterCount(repoRoot, configRel, 'public/index.html'),
    /was never scanned/,
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The render-ungated-spec ratchet lint.

test('render-ungated-lint: the real tree\'s ungated count is at or below the checked-in baseline', () => {
  // A ratchet accepts a LOWER count, never demands equality --
  // equality is the checked-in baseline's own job, lowered by an isolated chore commit
  // AFTER the commit that reduces the real count, never in the same commit (that would
  // deadlock: forbids lowering the baseline alongside other changes, and lowering it
  // first would fail this very test the other way around). See unified-terminal-history-
  // scroll landing, which deletes 3 ungated specs in one commit.
  const baseline = readRenderUngatedBaseline(RENDER_UNGATED_BASELINE_PATH);
  const result = analyzeRenderUngated({ configPath: RENDER_UNGATED_CONFIG_PATH, baseline: baseline.ungatedSpecFiles });
  assert.ok(result.ungatedSpecFiles <= baseline.ungatedSpecFiles,
    `ungated spec count ${result.ungatedSpecFiles} must not exceed the baseline ${baseline.ungatedSpecFiles}`);
  assert.equal(result.pass, true);
});

test('render-ungated-lint: one extra ungated spec file fails the ratchet', () => {
  const real = analyzeRenderUngated({ configPath: RENDER_UNGATED_CONFIG_PATH });
  const specFilesWithOneExtra = [...real.ungated, ...real.gatedBy.keys(), 'scenarios/synthetic-new-ungated-fixture.spec.js'];
  // This test proves the ratchet LOGIC, not the checked-in baseline value --
  // pass the analyzer's own real-tree count so "real + 1 > real" always fails, regardless of
  // whether the checked-in baseline has been lowered to match the real tree yet.
  const result = analyzeRenderUngated({
    configPath: RENDER_UNGATED_CONFIG_PATH,
    specFiles: specFilesWithOneExtra,
    baseline: real.ungatedSpecFiles,
  });
  assert.equal(result.ungatedSpecFiles, real.ungatedSpecFiles + 1);
  assert.equal(result.pass, false);
});

test('render-ungated-lint: a testMatch pattern form the matcher does not understand fails loudly, never silently non-matching', () => {
  assert.throws(() => compileTestMatchPattern(/scenarios\/.*\.spec\.js/), /unhandled testMatch pattern/);
  assert.throws(() => compileTestMatchPattern('scenarios/{a,b}.spec.js'), /unhandled testMatch glob syntax/);
});
