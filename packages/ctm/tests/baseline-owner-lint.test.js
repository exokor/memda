'use strict';

// Self-test
// for bin/baseline-owner-lint.js, run in report mode against the real repo (evidence that
// check 1 currently finds the fan-out planner) and against a synthetic clean fixture (proof the
// check does NOT false-positive on a compliant fan-out).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  checkServerRoutes,
  countCheck2,
  checkCeilings,
  computeNextCeilings,
  findStateSyncBaselineWriterViolations,
  loadConfig,
  scanCheck2,
  scanCheck3,
} = require('../bin/baseline-owner-lint');

const PROJECT_ROOT = path.join(__dirname, '..');


test('a split minter is counted once while a current mutation and foreign sibling stay guarded', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-owner-split-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lib/owner/parts'), { recursive: true });
  const entry = path.join(root, 'lib/owner.js');
  const state = path.join(root, 'lib/owner/state.js');
  const part = path.join(root, 'lib/owner/parts/01.js');
  fs.writeFileSync(entry, "// Split entry loader for fixture\nconst S = require('./owner/state');\nrequire('./owner/parts/01');\n");
  fs.writeFileSync(state, 'module.exports = {};\n');
  fs.writeFileSync(part, 'obj.ackedSeq = 1;\n');
  assert.deepEqual(scanCheck2(root), { 'lib/owner.js': 1 });
  fs.appendFileSync(part, 'obj.ackedGridRevision = 1;\n');
  assert.equal(checkCeilings(scanCheck2(root), { 'lib/owner.js': 1 }, 'check 2').length, 1);
  fs.writeFileSync(part, 'obj.ackedSeq = 1;\n');
  fs.writeFileSync(path.join(root, 'lib/foreign.js'), 'obj.ackedSeq = 1;\n');
  assert.deepEqual(scanCheck2(root), { 'lib/foreign.js': 1, 'lib/owner.js': 1 });
  assert.match(checkCeilings(scanCheck2(root), { 'lib/owner.js': 1 }, 'check 2')[0], /foreign/);
  fs.unlinkSync(part);
  assert.throws(() => scanCheck2(root), /required file/);
});

test('check 1 passes on the real server.js fan-out', () => {
  const { violations, present } = checkServerRoutes(PROJECT_ROOT);
  assert.equal(present, true);
  assert.deepEqual(violations, []);
});

test('check 1 passes on a synthetic fan-out that forwards the host tuple verbatim', () => {
  const fixtureRoot = path.join(__dirname, 'fixtures', 'baseline-owner-lint-clean');
  const { violations, present } = checkServerRoutes(fixtureRoot);
  assert.equal(present, true);
  assert.deepEqual(violations, []);
});

test('countCheck2 counts an object literal with both seq: and baseSeq: keys as one minter site', () => {
  const source = "const frame = { type: 'frame', seq: 1, baseSeq: 0 };";
  assert.equal(countCheck2(source), 1);
});

test('countCheck2 counts ackedSeq = and ackedGridRevision = assignments as minter sites', () => {
  const source = 's.ackedSeq = 1;\ns.ackedGridRevision = 2;';
  assert.equal(countCheck2(source), 2);
});

// The default (no --report) fail mode the reviewer wires into
// `npm run lint`. checkCeilings is the pure per-file-count half of that mode.
test('checkCeilings: a count above its ceiling is a failure naming the delta', () => {
  const failures = checkCeilings({ 'public/js/x.js': 5 }, { 'public/js/x.js': 3 }, 'check 3');
  assert.deepEqual(failures, ['check 3 public/js/x.js: 5 occurrence(s) exceeds ceiling 3 (delta +2)']);
});

test('checkCeilings: a count at or below its ceiling is not a failure', () => {
  assert.deepEqual(checkCeilings({ 'public/js/x.js': 3 }, { 'public/js/x.js': 3 }, 'check 3'), []);
  assert.deepEqual(checkCeilings({ 'public/js/x.js': 2 }, { 'public/js/x.js': 3 }, 'check 3'), []);
});

test('checkCeilings: a file with hits but no ceiling entry is a failure (must --write-baseline first)', () => {
  const failures = checkCeilings({ 'public/js/new-file.js': 1 }, {}, 'check 2');
  assert.equal(failures.length, 1);
  assert.match(failures[0], /not in the baseline/);
});

test('findStateSyncBaselineWriterViolations: an assignment outside commitBaseline/resetFrameApplyState is a violation', () => {
  const source = [
    "function someOtherWriter(session) {",
    "  session._stateSyncBaseline = { seq: 1 };",
    "}",
  ].join('\n');
  const violations = findStateSyncBaselineWriterViolations(source, 'public/js/rogue.js');
  assert.equal(violations.length, 1);
  assert.match(violations[0], /outside commitBaseline\/resetFrameApplyState/);
});

test('findStateSyncBaselineWriterViolations: assignments inside the two sanctioned writers are clean', () => {
  const source = [
    "function commitBaseline(session) {",
    "  session._stateSyncBaseline = { seq: 1 };",
    "}",
    "function resetFrameApplyState(session) {",
    "  session._stateSyncBaseline = null;",
    "}",
  ].join('\n');
  assert.deepEqual(findStateSyncBaselineWriterViolations(source, 'public/js/state-sync-client.js'), []);
});

test('the real repo currently passes fail mode against its own committed ceilings (pure, no spawn)', () => {
  // The same three checks main() runs in default mode, over the real tree and the real config --
  // expected clean today because every count is at or below lint/baseline-owner.config.json.
  const config = loadConfig(path.join(PROJECT_ROOT, 'lint', 'baseline-owner.config.json'));
  const check1 = checkServerRoutes(PROJECT_ROOT);
  const { counts: check3Counts, writerViolations } = scanCheck3(PROJECT_ROOT);
  assert.deepEqual(check1.violations, []);
  assert.deepEqual(checkCeilings(scanCheck2(PROJECT_ROOT), config.check2Ceilings || {}, 'check 2'), []);
  assert.deepEqual(checkCeilings(check3Counts, config.check3Ceilings || {}, 'check 3'), []);
  assert.deepEqual(writerViolations, []);
});

test('computeNextCeilings: downward-ratchet only by default -- refuses to raise an existing ceiling', () => {
  const { next, refusedRaises } = computeNextCeilings({ 'a.js': 3 }, { 'a.js': 5 }, 'check 2', false);
  assert.equal(next['a.js'], 3, 'the ceiling must not silently rise');
  assert.equal(refusedRaises.length, 1);
  assert.match(refusedRaises[0], /kept ceiling 3/);
});

test('computeNextCeilings: --allow-raise is the one sanctioned escape hatch to raise a ceiling', () => {
  const { next, refusedRaises } = computeNextCeilings({ 'a.js': 3 }, { 'a.js': 5 }, 'check 2', true);
  assert.equal(next['a.js'], 5);
  assert.deepEqual(refusedRaises, []);
});

test('computeNextCeilings: a lower count always lowers the ceiling, with or without --allow-raise', () => {
  assert.equal(computeNextCeilings({ 'a.js': 5 }, { 'a.js': 2 }, 'check 2', false).next['a.js'], 2);
  assert.equal(computeNextCeilings({ 'a.js': 5 }, { 'a.js': 2 }, 'check 2', true).next['a.js'], 2);
});

test('computeNextCeilings: a file that vanished from the counts ratchets its ceiling to 0', () => {
  const { next } = computeNextCeilings({ 'gone.js': 4, 'still.js': 2 }, { 'still.js': 2 }, 'check 3', false);
  assert.equal(next['gone.js'], 0);
  assert.equal(next['still.js'], 2);
});

test('computeNextCeilings: a file with no prior ceiling adopts today\'s count regardless of --allow-raise', () => {
  assert.equal(computeNextCeilings({}, { 'new.js': 4 }, 'check 2', false).next['new.js'], 4);
});

