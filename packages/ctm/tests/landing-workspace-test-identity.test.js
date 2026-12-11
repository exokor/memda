// @test-inputs: ../lib/landing/workspace-test-identity.js ../lib/landing/failure-identity.js ../lib/landing/train.js fixtures/workspace-node-test-gate.log.txt

'use strict';
// Failure identities
// for a WORKSPACE repo's verifier log — npm `--workspaces` output with no `[test-gate] >>> <phase>`
// header, which the gate transcript parser reads none of.
//
// Tier: unit, pure. One string in, one array out — no repository, no gate, no process, no port, no
// clock. The fixture is SYNTHETIC — written for this test, not captured from a run — in the gate's own
// line shapes (200 lines; every absolute path spelled `/w/trains/example-train/…`, package
// names and test titles genericized):
//   * a per-workspace header       `> @ws/pkg-alpha@0.1.0 test`
//   * an UNCAUGHT error before the runner starts (a workspace that never ran a test)
//   * a `node:test` run            `✔`/`✖` rows, then `✖ failing tests:` and `test at <file>:<l>:<c>`
//   * npm's failure block          `npm error path|workspace|location|command`
//   * the gate's own last line     `[gate] ws-root-gate: exited 1`
// The fixture is `.log.txt`, not `.log`: the repository's `.gitignore` ignores `*.log` globally (line
// 77), so a fixture under that extension would never be committed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { workspaceNodeTestIdentities } = require('../lib/landing/workspace-test-identity');
const { identitiesFromLog, identityKey } = require('../lib/landing/failure-identity');

const FIXTURE = path.join(__dirname, 'fixtures', 'workspace-node-test-gate.log.txt');
const TRAIN_ROOT = '/w/trains/example-train/';
const fixtureText = () => fs.readFileSync(FIXTURE, 'utf8');

// The six workspaces that crashed BEFORE running a single test — an uncaught error and npm's failure
// block, no `✖ failing tests:` summary. Each is one workspace identity.
const CRASHED = ['plugins/pkg-alpha', 'plugins/pkg-beta', 'plugins/pkg-gamma', 'plugins/pkg-delta', 'services/pkg-epsilon', 'tooling/pkg-zeta'];
// The one workspace whose runner STARTED and failed a file: a test identity, never a workspace identity.
const FAILING_FILE = 'plugins/pkg-eta/tests/example.test.js';

const keysOf = (identities, kind) => identities.filter((identity) => identity.kind === kind).map((identity) => identity.key);

// --- The fixture names six crashed workspaces and one failing file ----------------------------------

test('the workspace log yields six workspace identities and one test identity', () => {
  const { identities, readable, sawGatePhase } = identitiesFromLog(fixtureText());
  assert.equal(sawGatePhase, false, 'a workspace log carries no gate phase header');
  assert.equal(readable, true, 'a log that names real files is READABLE — the whole point');
  assert.deepEqual(keysOf(identities, 'workspace').sort(), [...CRASHED].sort());
  assert.deepEqual(keysOf(identities, 'test'), [FAILING_FILE]);
  assert.equal(identities.length, CRASHED.length + 1, 'no other identity is invented');
});

test('every identity is deduped by identityKey and carries the workspace phase (empty)', () => {
  const { identities } = identitiesFromLog(fixtureText());
  const keys = identities.map(identityKey);
  assert.equal(new Set(keys).size, keys.length, 'identityKey is unique across the set');
  for (const identity of identities) {
    assert.equal(identity.phase, '', 'a workspace log has no gate phase');
    assert.equal(identity.project, null);
    assert.deepEqual(identity.detail, []);
    assert.equal(identity.reason, null);
    assert.equal(identity.loadAttributed, false, 'nothing in these bytes attributes the kill to load');
  }
  // The two shapes, verbatim (`kind\0phase\0key` with an empty phase).
  assert.ok(keys.includes('workspace\u0000\u0000plugins/pkg-alpha'));
  assert.ok(keys.includes(`test\u0000\u0000${FAILING_FILE}`));
});

test('the segment DIRECTORY comes from `npm error path`, not from the error text', () => {
  // zeta's stack says the lookup reached `/w/trains/example-train/tooling` (its helper walks up),
  // while npm's own `path` row names the workspace. The rule is the npm row.
  const identities = workspaceNodeTestIdentities(fixtureText());
  assert.ok(keysOf(identities, 'workspace').includes('tooling/pkg-zeta'));
  assert.ok(!keysOf(identities, 'workspace').includes('tooling'));
});

// --- the train-root seam ----------------------------------------------------------------------------

test('the optional `trainRoot` prefix produces the same keys as the derived prefix', () => {
  const text = fixtureText();
  assert.deepEqual(
    workspaceNodeTestIdentities(text, { trainRoot: TRAIN_ROOT }),
    workspaceNodeTestIdentities(text),
    'the caller-supplied prefix through `/trains/<name>/` is exactly what the path itself yields',
  );
  // A prefix that does not match falls back to the path's own `/trains/<name>/` segment rather than
  // dropping the row (`workspaceDirOf`).
  assert.deepEqual(
    workspaceNodeTestIdentities(text, { trainRoot: '/somewhere/else/' }),
    workspaceNodeTestIdentities(text),
  );
});

// --- the shapes this log does NOT carry -------------------------------------------------------------

test('a `test at` row OUTSIDE a `✖ failing tests:` summary is not a failing file', () => {
  // A bare `test at` in a stack is prose. The segment still failed, so it is the WORKSPACE that is named.
  const text = [
    '> @ws/one@0.1.0 test',
    '> node --test tests/*.test.js',
    'test at tests/loose.test.js:4:1',
    'npm error code 1',
    'npm error path /w/trains/example-train/plugins/one',
  ].join('\n');
  assert.deepEqual(workspaceNodeTestIdentities(text), [
    { kind: 'workspace', phase: '', key: 'plugins/one', project: null, detail: [], reason: null, loadAttributed: false },
  ]);
});

test('the gate\'s own root script header (`test:unit`) never starts a workspace segment', () => {
  // `> example-root@0.1.0 test:unit` is a DIFFERENT npm script; the gate's own root header must
  // not be read as a workspace, or its npm error block would mint a bogus identity.
  const text = [
    '> example-root@0.1.0 test:unit',
    'npm error code 1',
    'npm error path /w/trains/example-train/example-root',
  ].join('\n');
  assert.deepEqual(workspaceNodeTestIdentities(text), []);
});

test('a segment with no `npm error path` names nothing (there is no directory to key on)', () => {
  const text = ['> @ws/quiet@0.1.0 test', '> node tests/run.js', 'all good'].join('\n');
  assert.deepEqual(workspaceNodeTestIdentities(text), []);
});

test('two failing files in ONE workspace are two test identities, never a workspace identity', () => {
  const text = [
    '> @ws/two@0.1.0 test',
    '> node --test tests/*.test.js',
    '',
    '✖ failing tests:',
    '',
    'test at tests/a.test.js:3:1',
    '✖ a',
    'test at tests/b.test.js:9:1',
    '✖ b',
    'npm error path /w/trains/example-train/plugins/two',
  ].join('\n');
  assert.deepEqual(keysOf(workspaceNodeTestIdentities(text), 'test'), ['plugins/two/tests/a.test.js', 'plugins/two/tests/b.test.js']);
  assert.deepEqual(keysOf(workspaceNodeTestIdentities(text), 'workspace'), []);
});

test('an ABSOLUTE `test at` path is made relative to the train root, never doubled up', () => {
  const text = [
    '> @ws/three@0.1.0 test',
    '✖ failing tests:',
    '',
    `test at ${TRAIN_ROOT}plugins/three/tests/a.test.js:3:1`,
    'npm error path /w/trains/example-train/plugins/three',
  ].join('\n');
  assert.deepEqual(keysOf(workspaceNodeTestIdentities(text), 'test'), ['plugins/three/tests/a.test.js']);
});

// --- never throws on junk or a truncated log --------------------------------------------------------

test('never throws: junk, empty, truncated and non-string input all yield [] or a partial list', () => {
  const junk = [undefined, null, '', 0, 42, true, {}, [], () => {}, Symbol('log'), Buffer.from('> @ws/a@1.0.0 test\nnpm error path /w/trains/t/a')];
  for (const value of junk) {
    assert.doesNotThrow(() => workspaceNodeTestIdentities(value), `workspaceNodeTestIdentities(${String(value)})`);
    assert.doesNotThrow(() => identitiesFromLog(value), `identitiesFromLog(${String(value)})`);
  }
  // A Buffer's text is read (String() decodes it) — the same rows the string form yields.
  assert.equal(workspaceNodeTestIdentities(junk[10]).length, 1);
  // A log cut off mid-write keeps every complete segment it did carry.
  const truncated = fixtureText().split('\n').slice(0, 60).join('\n');
  const partial = workspaceNodeTestIdentities(truncated);
  assert.ok(partial.length >= 1 && partial.length < CRASHED.length + 1, `partial segments only, got ${JSON.stringify(partial)}`);
  for (const identity of partial) assert.ok(CRASHED.includes(identity.key) || identity.key === FAILING_FILE);
});

test('CRLF line endings do not change the identities', () => {
  const crlf = fixtureText().split('\n').join('\r\n');
  assert.deepEqual(workspaceNodeTestIdentities(crlf), workspaceNodeTestIdentities(fixtureText()));
});
