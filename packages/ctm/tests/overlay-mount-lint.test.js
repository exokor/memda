'use strict';

// Self-test for bin/overlay-mount-lint.js. The rule: `_mountOverlay`
// is the ONLY place `this.active` becomes true and the only caller of
// `_buildDom(` — this test proves the lint actually catches a regression of
// that rule (a stray mount site injected into an in-memory copy of the real
// controller source), that it fails when a second overlay reader file
// reappears, and that it does not false-positive on the real, compliant
// files.
//
// Deliberately stays unit-tier: scanFile() is exercised directly against
// spliced-in-memory source strings (a "temp copy" of the real file's text,
// never written to disk) rather than spawning the CLI as a subprocess —
// spawning would pull this file into the integration/e2e tier for no
// behavioral gain, since scanFile()/run() are exactly what the CLI entry
// point in bin/overlay-mount-lint.js calls. The "second reader reappears"
// case DOES need a throwaway fixture tree on disk (run()'s existsSync check
// is file-system-shaped), so it uses CTM_OVERLAY_MOUNT_LINT_ROOT the way the
// module header documents.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FILES, run, scanFile, formatViolation } = require('../bin/overlay-mount-lint');

const PROJECT_ROOT = path.join(__dirname, '..');

function realSource(relPath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
}

test('lint passes (zero violations) against the real controller file', () => {
  for (const relPath of FILES) {
    const result = scanFile(relPath, realSource(relPath));
    assert.equal(result.mountOverlayDefCount, 1);
    assert.deepEqual(result.violations, []);
  }
});

test('run() against the real project root reports zero violations', () => {
  assert.deepEqual(run(PROJECT_ROOT), []);
});

test('lint fails with the right file:line when a stray "this.active = true" is injected outside _mountOverlay', () => {
  const relPath = FILES[0];
  const source = realSource(relPath);
  const marker = 'Controller.prototype._mountOverlay = function _mountOverlay(live) {';
  assert.ok(source.includes(marker), 'fixture setup: expected _mountOverlay definition marker not found');
  const injected = source.replace(marker, `this.active = true; // STRAY_INJECTED_SITE\n  ${marker}`);
  const strayLine = injected.slice(0, injected.indexOf('STRAY_INJECTED_SITE')).split('\n').length;

  const result = scanFile(relPath, injected);
  assert.equal(result.mountOverlayDefCount, 1);
  const violation = result.violations.find(v => v.kind.includes('.active = true'));
  assert.ok(violation, `expected an .active=true violation, got: ${JSON.stringify(result.violations)}`);
  assert.equal(violation.line, strayLine);
  assert.equal(formatViolation(violation), `${relPath}:${strayLine} .active = true assignment outside _mountOverlay`);
});

test('lint fails with the right file:line when a stray _buildDom( call is injected outside _mountOverlay', () => {
  const relPath = FILES[0];
  const source = realSource(relPath);
  const marker = 'Controller.prototype._mountOverlay = function _mountOverlay(live) {';
  assert.ok(source.includes(marker), 'fixture setup: expected _mountOverlay definition marker not found');
  const injected = source.replace(marker, `this._buildDom(live); // STRAY_INJECTED_CALL\n  ${marker}`);
  const strayLine = injected.slice(0, injected.indexOf('STRAY_INJECTED_CALL')).split('\n').length;

  const result = scanFile(relPath, injected);
  const violation = result.violations.find(v => v.kind.includes('_buildDom('));
  assert.ok(violation, `expected a _buildDom( violation, got: ${JSON.stringify(result.violations)}`);
  assert.equal(violation.line, strayLine);
  assert.equal(formatViolation(violation), `${relPath}:${strayLine} _buildDom( call outside _mountOverlay`);
});

test('run() fails when a second _mountOverlay definition is added (count check)', () => {
  const relPath = FILES[0];
  const source = realSource(relPath);
  const marker = 'Controller.prototype._mountOverlay = function _mountOverlay(live) {';
  const bodyEnd = source.indexOf(marker) + source.slice(source.indexOf(marker)).indexOf('};') + 2;
  const duplicated = `${source.slice(0, bodyEnd)}\n  Controller.prototype._mountOverlayDup = function _mountOverlay(live) {\n    this._buildDom(live);\n    this.active = true;\n  };\n${source.slice(bodyEnd)}`;

  const result = scanFile(relPath, duplicated);
  assert.equal(result.mountOverlayDefCount, 2);
  assert.deepEqual(result.violations, []); // the duplicate's own body is internally consistent

  // run()'s cross-file total-count check is what actually catches this —
  // exercise it against a real project root whose file content is patched
  // in place via a monkey-patched read, mirroring what a temp-copy CLI
  // invocation would see without touching disk or spawning a process.
  const originalReadFileSync = fs.readFileSync;
  const patchedFull = path.join(PROJECT_ROOT, relPath);
  fs.readFileSync = (file, ...rest) => {
    if (file === patchedFull) return duplicated;
    return originalReadFileSync(file, ...rest);
  };
  let violations;
  try {
    violations = run(PROJECT_ROOT);
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
  const countViolation = violations.find(v => v.kind.includes('expected exactly 1'));
  assert.ok(countViolation, `expected a count violation, got: ${JSON.stringify(violations)}`);
  assert.match(countViolation.kind, /found 2/);
});

test('_buildDom\'s own function definition is exempt (not treated as a call)', () => {
  for (const relPath of FILES) {
    const result = scanFile(relPath, realSource(relPath));
    assert.equal(result.violations.filter(v => v.kind.includes('_buildDom(')).length, 0);
  }
});

// Red-first: the whole point was deleting the second overlay reader
// (public/js/history-window-controller.js). Prove the lint fails closed if that file ever
// reappears -- a revert, a bad merge, a stray recreate -- independent of what it contains.
test('run() fails when public/js/history-window-controller.js reappears in the scanned root', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-mount-lint-fixture-'));
  try {
    const publicJsDir = path.join(tmpRoot, 'public', 'js');
    fs.mkdirSync(publicJsDir, { recursive: true });
    for (const relPath of FILES) {
      const dest = path.join(tmpRoot, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, realSource(relPath));
    }
    // Content is irrelevant -- the lint fails on the file's mere EXISTENCE, and this fixture
    // proves that: an empty stub is not the real controller's `_mountOverlay`/`_buildDom`
    // shape, so if the lint were (wrongly) scanning its contents it would report a totally
    // different violation, not "a second overlay reader has reappeared".
    fs.writeFileSync(path.join(publicJsDir, 'history-window-controller.js'), '// planted fixture, not the real v2/v3 controller\n');

    const violations = run(tmpRoot);
    const reappearance = violations.find(v => v.file === 'public/js/history-window-controller.js');
    assert.ok(reappearance, `expected a second-reader-reappeared violation, got: ${JSON.stringify(violations)}`);
    assert.match(reappearance.kind, /second overlay reader has reappeared/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
