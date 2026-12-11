'use strict';

// One-way-latch ceiling.
// The render/input predicates that gate what the user sees during a resume/switch —
// restoreActive, inputEnabled, hotReady, and the 'parked' lifecycle classification — are all
// derived from a handful of underlying session flags. The bug class here was exactly this:
// _restoreDeferred was set true by _retryBlockedResume with NO clear site anywhere in the
// client, so a single "Retry" on a blocked resume permanently classified the session as
// resuming/parked for the lifetime of the page. The fix gives _setSessionRestoreUiState
// a falsy assignment.
//
// This gate is a count-ceiling inventory in the tools/silent-catch-lint.js idiom
// (lint/render-input-latches.json): removing a flag from the JSON is free; tracking a NEW flag
// requires adding it there explicitly. For every flag currently tracked, this test asserts it has
// at least one assignment to a falsy value SOMEWHERE in its listed client files — a flag with only
// truthy assignments is, by construction, a one-way latch.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const REPO_ROOT = path.join(__dirname, '..');
const INVENTORY_PATH = path.join(REPO_ROOT, 'lint', 'render-input-latches.json');

// Mask comments before matching, following the convention established by
// tests/wake-paint-watchdog.test.js's maskComments (itself following
// tests/activation-cover-debt.test.js's structural test) — a raw source-text assertion that
// ignores comments produces false positives on ordinary prose (e.g. this very file's own doc
// comments quoting flag names and "= false").
function maskComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

// Regex-based, not a parser (same accepted-limitation class as auditReleaseOrdering): looks
// for `<flag> = <rhs>;` (rejecting `==`/`===`/`!==` via the lookbehind/lookahead around the `=`)
// where the right-hand side textually contains a falsy literal (`false`, `null`, `undefined`, or a
// bare `0`), or a `delete obj.<flag>` statement. A flag cleared only through some indirection this
// regex can't see (e.g. assigned from a variable whose OWN falsiness is proven three lines up,
// as with `_restoreResuming`/`_restoreStarting` in _setSessionRestoreUiState) is deliberately left
// OUT of the tracked inventory rather than given a claim this check can't back up — see the JSON's
// `_comment` and each flag's own `note`.
function hasFalsyAssignment(source, flagName) {
  const masked = maskComments(source);
  const escaped = flagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignPattern = new RegExp(`\\b${escaped}\\s*(?<![=!<>])=(?!=)\\s*([^;\\n]*);`, 'g');
  let m;
  while ((m = assignPattern.exec(masked))) {
    const rhs = m[1];
    if (/\bfalse\b/.test(rhs) || /\bnull\b/.test(rhs) || /\bundefined\b/.test(rhs) || /(^|[^.\w])0\b/.test(rhs)) {
      return true;
    }
  }
  const deletePattern = new RegExp(`delete\\s+\\S*\\.${escaped}\\b`);
  return deletePattern.test(masked);
}

function loadInventory() {
  const raw = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8'));
  assert.ok(Array.isArray(raw.flags) && raw.flags.length > 0, 'lint/render-input-latches.json must list at least one flag');
  return raw.flags;
}

const sourceCache = new Map();
function readRepoFile(relPath) {
  if (!sourceCache.has(relPath)) {
    sourceCache.set(relPath, relPath === 'public/index.html'
      ? readDashboardClientSource(REPO_ROOT)
      : fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
  }
  return sourceCache.get(relPath);
}

test('every inventoried render/input flag has a falsy assignment in the client (fails today if reverted)', () => {
  const flags = loadInventory();
  const missing = [];
  for (const entry of flags) {
    assert.ok(entry.name, 'inventory entry missing "name"');
    assert.ok(Array.isArray(entry.files) && entry.files.length, `${entry.name}: inventory entry missing "files"`);
    const combined = entry.files.map(readRepoFile).join('\n');
    if (!hasFalsyAssignment(combined, entry.name)) {
      missing.push(`${entry.name} (predicate: ${entry.predicate || 'unspecified'}, files: ${entry.files.join(', ')})`);
    }
  }
  assert.deepEqual(missing, [],
    `flag(s) with NO falsy assignment found — a write-once-true one-way latch:\n${missing.join('\n')}`);
});

test('sensitivity: removing the clear site from a COPY of the real source makes _restoreDeferred fail (fixture, working tree untouched)', () => {
  const real = readRepoFile('public/index.html');
  assert.equal(hasFalsyAssignment(real, '_restoreDeferred'), true, 'sanity: passes against the real, unmodified source today');
  const reverted = real.replace('s._restoreDeferred = false;', '/* clear site removed for this test */');
  assert.notEqual(reverted, real, 'the exact clear-site text must exist in the source for this fixture to mean anything');
  assert.equal(hasFalsyAssignment(reverted, '_restoreDeferred'), false,
    'must go false if the clear site (_setSessionRestoreUiState) is ever reverted — this is the regression this test exists to catch');
});

test('the detector fails a write-once-true flag added to a render/input predicate (fixture, real source untouched)', () => {
  const fixture = [
    'function markSomethingBusyForever(s) {',
    '  s._exampleOneWayLatchFlag = true;',
    '  if (weird) { s._exampleOneWayLatchFlag = true; }',
    '}',
  ].join('\n');
  assert.equal(hasFalsyAssignment(fixture, '_exampleOneWayLatchFlag'), false,
    'a flag with only truthy assignments must be reported as having no falsy assignment');
});

test('the falsy-assignment detector does not confuse `==`/`===` comparisons with assignment', () => {
  const fixture = 'function f(s) { if (s._exampleFlag === false) return; if (s._exampleFlag == false) return; }';
  assert.equal(hasFalsyAssignment(fixture, '_exampleFlag'), false,
    'comparisons must not be mistaken for a falsy assignment');
});

test('the falsy-assignment detector accepts a bare `= false;` assignment and a `delete` clear', () => {
  assert.equal(hasFalsyAssignment('s._exampleFlag = false;', '_exampleFlag'), true);
  assert.equal(hasFalsyAssignment('delete s._exampleFlag;', '_exampleFlag'), true);
});
