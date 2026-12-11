'use strict';

// The door lint.
// Both directions are proven — a fixture that calls the private automatic-root scope from a file that
// is not the door is REPORTED, and the two shapes that must not trip it (a prose mention, a
// namesake `createSession` on another object) are not.
//
// The fixture TEXT is data, held in no-expression template literals, and lives nowhere on disk:
// it is handed to the lint's exported pure function with a synthetic relative path, exactly the way
// the real scan calls it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { lintSource, lintTree, ALLOW_LIST, ROOT } = require('../bin/oneoff-door-lint');
// A split source (tools/split-file.js) leaves `lib/landing-fix-sessions.js` a loader stub, so a text
// assertion on the entry's bytes reads the wrong file. `readLogicalSource` reassembles the logical
// file from its parts — the repo's own answer to exactly this (see
// tools/split-file/retarget-tests.js).
const { readLogicalSource } = require('./helpers/source-slice');

// The exact fixture — a caller in lib/x.js.
const OFFENDER = `'use strict';
const policy = require('./queue-session-policy');
async function go(id, create) {
  return policy.runAutomaticRoot({ sessionId: id, agent: 'claude' }, create);
}
module.exports = { go };
`;

test('a runAutomaticRoot call from lib/x.js is a violation, named file:line', () => {
  const violations = lintSource(OFFENDER, { sourcePath: 'lib/x.js', root: ROOT });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].file, 'lib/x.js');
  assert.equal(violations[0].line, 4, 'the call site line is reported');
  assert.equal(violations[0].rule, 'oneoff-door');
  assert.match(violations[0].message, /runAutomaticRoot\(\) outside the one-off door/);
  assert.match(violations[0].message, /spawnOneOff\(\)/);
});

test('the allow-listed files pass, in both call shapes', () => {
  for (const file of ALLOW_LIST) {
    assert.deepStrictEqual(lintSource(OFFENDER, { sourcePath: file, root: ROOT }), [], `${file} is allow-listed`);
  }
  // The door itself is the one place allowed to call effects.createSession.
  assert.deepStrictEqual(lintSource('await effects.createSession({ cwd });', { sourcePath: 'lib/oneoff/spawn.js', root: ROOT }), []);
});

test('effects.createSession outside the door is a violation; a namesake on another object is not', () => {
  const offender = lintSource('await effects.createSession({ cwd });', { sourcePath: 'lib/other.js', root: ROOT });
  assert.equal(offender.length, 1);
  assert.match(offender[0].message, /effects\.createSession\(\) outside the one-off door/);
  // The three shapes that must stay quiet: another object's method, a destructured local, a property.
  const quiet = [
    'await deps.memdaTranscript.createSession(jsonlPath, {});',
    "const createSession = effect('createSession');",
    'const spec = { createSession, resolvePick };',
    "// runAutomaticRoot() is mentioned in this comment and must not trip a source lint",
  ];
  for (const source of quiet) {
    assert.deepStrictEqual(lintSource(source, { sourcePath: 'lib/landing-fix-sessions.js', root: ROOT }), [], source);
  }
});

test('a call through a member expression is still caught, and ESM parses', () => {
  const esm = lintSource("import policy from './q.js';\nexport const go = (c) => policy.runAutomaticRoot({ sessionId: 's', agent: 'claude' }, c);\n", { sourcePath: 'lib/y.js', root: ROOT });
  assert.equal(esm.length, 1);
  assert.equal(esm[0].line, 2);
});

test('the real tree is clean — both spawners go through the door', () => {
  const { failures } = lintTree(ROOT);
  assert.deepStrictEqual(failures.map((failure) => failure.message), []);
});

test('the spawners name the door, and nothing else in lib/ creates an automatic root', () => {
  const path = require('node:path');
  for (const rel of ['lib/landing-fix-sessions.js', 'lib/fleet-resolver.js']) {
    const source = readLogicalSource(path.join(ROOT, rel));
    assert.match(source, /require\('\.\/oneoff\/spawn'\)/, `${rel} imports the door`);
    assert.doesNotMatch(source, /effects\.createSession\(/, `${rel} does not call the effects' create itself`);
    assert.doesNotMatch(source, /runAutomaticRoot\(/, `${rel} does not open an automatic root itself`);
  }
});
