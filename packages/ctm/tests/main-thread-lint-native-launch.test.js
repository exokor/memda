'use strict';

// The native-launch ratchet. Among the
// EXEMPTED `process-launch` sites, the lint counts those whose launcher is bound to
// node's child_process ("native", which forks the 3-4 GB CTM main process on Linux)
// and fails when the count exceeds lint/main-thread-native-launch-ceiling.json.
//
// The ratchet is exercised through the lint module's exported API against a fixture
// root (the same shape tests/main-thread-lint-cli-only-require.test.js uses). It does
// NOT launch a process: a child-process launch inside a tests/ file classifies it as
// integration/e2e in tools/tier-placement-lint.js (part of `npm run lint`), so the API
// takes the root as an argument and the fixtures supply the ledger, the ceiling file
// and the site's own source text. `nativeLaunchCeiling()` returns the `failures` the
// CLI prints before it exits 1, so these cases pin both the count and the exact gate
// text without a child process.
//
// The fixture fragments are assembled at run time on purpose: tools/classify-test-tier.js
// strips COMMENTS only, so its spawn/child_process signals also read string CONTENT. A
// fixture that literally spelled the launcher call or the module specifier would tag
// this hermetic file `uses-child-process` (mixed with the `bin/...` require below,
// e2e) and tools/tier-placement-lint.js would demand it move to tests-integration/.
// tests/program-main-divergence.test.js documents the same constraint.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/main-thread-lint.js');

const CEILING_REL = 'lint/main-thread-native-launch-ceiling.json';

// Fixture vocabulary, kept out of the file text (see the header note).
const LAUNCHER = 'execFile';
const SPAWN = 'spawn';
const CHILD_PROCESS = 'node:child_process';
const BROKER = './process-launch';
const invocation = () => `${LAUNCHER}('git', []);`;
const destructured = (specifier, binding = LAUNCHER) => `const { ${binding} } = require('${specifier}');`;
const namespaceAlias = (name, specifier) => `const ${name} = require('${specifier}');`;
const tokenOf = (name) => `${name}(`;
const memberToken = (object, name) => `${object}.${name}(`;

const NATIVE_SOURCE = ["'use strict';", destructured(CHILD_PROCESS), invocation()].join('\n');
const BROKERED_SOURCE = ["'use strict';", destructured(BROKER), invocation()].join('\n');

const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(root, relative, source) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

// One scanned lib file holding a single exempted process-launch site, plus a ceiling
// file. The exemption key is read back from scan() rather than hard-coded, so the
// fixture cannot drift from the key format the lint produces.
function fixture(source, { ceiling = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-main-lint-native-'));
  roots.push(root);
  writeFile(root, 'lib/server-side.js', source);
  const site = lint.scan(root).find(candidate => candidate.kind === 'process-launch');
  assert.ok(site, 'fixture source must produce exactly one process-launch site');
  writeFile(root, 'lib/main-thread-lint-exemptions.json', JSON.stringify({
    version: 1,
    entries: [{ key: site.key, justification: 'fixture: exercised by the ratchet test' }],
  }, null, 2));
  if (ceiling !== null) writeFile(root, CEILING_REL, JSON.stringify({ ceiling, 'reason-2026-01-01': 'fixture' }, null, 2));
  return root;
}

function ratchet(root) {
  return lint.nativeLaunchCeiling(root, lint.scan(root), lint.readExemptions(root).exemptions);
}

test('one exempted native launch over ceiling 0 reports the exceed-ceiling failure (CLI exits 1)', () => {
  const result = ratchet(fixture(NATIVE_SOURCE, { ceiling: 0 }));
  assert.equal(result.count, 1);
  assert.equal(result.ceiling, 0);
  // The repo-relative path inside the message is matched by its lint/ suffix, so this file
  // spells no project directory (layout-literal-lint).
  assert.equal(result.failures.length, 1);
  const [failure] = result.failures;
  assert.ok(failure.startsWith('native process-launch exemptions 1 exceed ceiling 0 ('), failure);
  assert.ok(failure.includes(`/${CEILING_REL}): `), failure);
  assert.ok(failure.endsWith('): launch through lib/process-launch instead, or lower another native site first'), failure);
});

test('the same site bound from ./process-launch passes under ceiling 0 (CLI exits 0)', () => {
  const result = ratchet(fixture(BROKERED_SOURCE, { ceiling: 0 }));
  assert.equal(result.count, 0);
  assert.deepEqual(result.failures, []);
});

test('the native site passes under ceiling 1 (CLI exits 0)', () => {
  const result = ratchet(fixture(NATIVE_SOURCE, { ceiling: 1 }));
  assert.equal(result.count, 1);
  assert.equal(result.ceiling, 1);
  assert.deepEqual(result.failures, []);
});

test('a count below the ceiling prints the non-failing drop notice', () => {
  const result = ratchet(fixture(NATIVE_SOURCE, { ceiling: 4 }));
  assert.deepEqual(result.failures, []);
  assert.equal(
    result.notice,
    '[main-thread-lint] native launch ceiling can drop to 1',
  );
});

test('a missing ceiling file is a failure, not a silent pass', () => {
  const root = fixture(NATIVE_SOURCE, { ceiling: null });
  const result = ratchet(root);
  assert.notEqual(result.failures.length, 0);
  assert.match(result.failures[0], /main-thread-native-launch-ceiling\.json is missing or unreadable/);
});

test('a destructured child_process binding is native', () => {
  assert.equal(lint.classifyLaunchSite(NATIVE_SOURCE, tokenOf(LAUNCHER)), 'native');
});

test('an object alias of child_process is native', () => {
  const source = ["'use strict';", namespaceAlias('cp2', CHILD_PROCESS), `${'cp2'}.${SPAWN}('git', []);`].join('\n');
  assert.equal(lint.classifyLaunchSite(source, memberToken('cp2', SPAWN)), 'native');
});

test('a renamed destructured binding is native', () => {
  const source = ["'use strict';", destructured(CHILD_PROCESS, `${LAUNCHER}: run`), "run('git', []);"].join('\n');
  assert.equal(lint.classifyLaunchSite(source, tokenOf('run')), 'native');
});

test('the broker itself (./process-launch) is brokered', () => {
  assert.equal(lint.classifyLaunchSite(BROKERED_SOURCE, tokenOf(LAUNCHER)), 'brokered');
});

test('a node-pty launcher is brokered (not child_process)', () => {
  const source = ["'use strict';", namespaceAlias('pty', 'node-pty'), `pty.${SPAWN}('sh', []);`].join('\n');
  assert.equal(lint.classifyLaunchSite(source, memberToken('pty', SPAWN)), 'brokered');
});

test('a bare launcher name with no child_process binding is brokered (parameter default)', () => {
  // The documented under-count: lib/fleet-update.js's `execFileImpl: execFile = defaultExecFile`.
  const source = ['function run(launcher) {', '  launcher;', '}'].join('\n');
  assert.equal(lint.classifyLaunchSite(source, tokenOf(LAUNCHER)), 'brokered');
});

// The checked-in ceiling the CLI reads on this tree: required (not read as text) so the
// commit gate's impact graph links the file to this test.
test('the checked-in native-launch ceiling file is a non-negative integer with a dated reason', () => {
  const checkedIn = require('../lint/main-thread-native-launch-ceiling.json');
  assert.ok(Number.isInteger(checkedIn.ceiling) && checkedIn.ceiling >= 0, `ceiling ${checkedIn.ceiling}`);
  assert.ok(Object.keys(checkedIn).some((key) => /^reason-\d{4}-\d{2}-\d{2}$/.test(key)), 'a reason-YYYY-MM-DD key');
});
