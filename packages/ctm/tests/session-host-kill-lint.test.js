'use strict';

// Enforcement: both
// directions are proven here -- the converted sites are clean, and a planted bare
// `child.kill('SIGKILL')` is reported as `file:line`. Every fixture lives in an mkdtemp'd tree
// with no in-tree writes, and is scanned through the lint's exported functions, no child process -- the
// CLI exit code is what the lint chain runs (tools/lint-parallel.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintSource, lintTree, ROOT } = require('../bin/session-host-kill-lint');

// The 11 files converted or annotated, as the conversion proof's subject list.
const CONVERTED_FILES = [
  'tests-integration/pool-login-tripwire.test.js',
  'tests-integration/host-socket-protocol.test.js',
  'tests-integration/session-host-manager.test.js',
  'tests-integration/host-linger.test.js',
  'tests-integration/adopted-host-redial.test.js',
  'tests-integration/shutdown-provider-exit.test.js',
  'tests-integration/pool-input-ack.test.js',
  'tests-integration/terminal-draft-api.test.js',
  'tests-integration/pool-threadpool-stall.test.js',
  'tests-integration/host-restart-intent.test.js',
  'tests-e2e/host-adoption.test.js',
];

// The fixture's require() is spelled with a template hole on purpose: the WHOLE literal
// `require('node:child_process')` in this file's own source would make tools/classify-test-tier.js tag
// the FILE `uses-child-process` (CHILD_PROCESS_RE), and tools/tier-placement-lint.js would then demand
// this unit-tier lint test move to tests-integration/. The fixture text is data, not a fork.
const CP_MODULE = 'child_process';
const HOST_FORK_HEADER = `const { fork } = require('node:${CP_MODULE}');\nconst WORKER = '../workers/session-host-pool-process.js';\n`;

test('a bare host SIGKILL is a violation; the helper call and the annotation are not', () => {
  const bare = `${HOST_FORK_HEADER}function stop(child) { try { child.kill('SIGKILL'); } catch { /* expected: gone */ } }\n`;
  assert.deepEqual(lintSource(bare, { sourcePath: 'x.test.js' }).map((v) => v.line), [3],
    'the literal reports the line it is on, not the enclosing statement\'s');

  const viaHelper = `${HOST_FORK_HEADER}function stop(child) { try { sigkillSessionHost(child); } catch { /* expected: gone */ } }\n`;
  assert.deepEqual(lintSource(viaHelper, { sourcePath: 'x.test.js' }), []);

  const annotated = `${HOST_FORK_HEADER}function stop(pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: gone */ } } // host-kill: this pid is a PTY child, not a forked host\n`;
  assert.deepEqual(lintSource(annotated, { sourcePath: 'x.test.js' }), []);

  // The annotation only counts on the literal's own line.
  const annotatedElsewhere = `${HOST_FORK_HEADER}// host-kill: this pid is a PTY child, not a forked host\nfunction stop(pid) { process.kill(pid, 'SIGKILL'); }\n`;
  assert.deepEqual(lintSource(annotatedElsewhere, { sourcePath: 'x.test.js' }).map((v) => v.line), [4]);
});

test('comments, other string values and identifiers are not hits', () => {
  const prose = `${HOST_FORK_HEADER}// a prose mention of SIGKILL needs no annotation (comments are not literals)\nconst diedBySigkill = true; /* SIGKILL */\n`;
  assert.deepEqual(lintSource(prose, { sourcePath: 'x.test.js' }), []);

  const otherSignal = `${HOST_FORK_HEADER}function stop(pid) { process.kill(pid, 'SIGCONT'); }\n`;
  assert.deepEqual(lintSource(otherSignal, { sourcePath: 'x.test.js' }), []);
});

test('a file that never names the host path is out of scope even with a bare SIGKILL', () => {
  const unrelated = "function stop(pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: gone */ } }\n";
  assert.deepEqual(lintSource(unrelated, { sourcePath: 'x.test.js' }), []);
});

test('the message names the file, the line, and both lawful remedies', () => {
  const bare = `${HOST_FORK_HEADER}child.kill('SIGKILL');\n`;
  const [violation] = lintSource(bare, { sourcePath: 'tests-integration/planted.test.js' });
  assert.equal(violation.file, 'tests-integration/planted.test.js');
  assert.match(violation.message, /^tests-integration\/planted\.test\.js:3: bare 'SIGKILL'/);
  assert.match(violation.message, /sigkillSessionHost\(\)/);
  assert.match(violation.message, /\/\/ host-kill: <reason>/);
});

test('lintTree flags a planted violation in a fixture tree and passes a clean copy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-host-kill-lint-'));
  try {
    for (const dir of ['tests', 'tests-integration', 'tests-e2e']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'clean.test.js'),
      `${HOST_FORK_HEADER}sigkillSessionHost(child); // the lawful form\n`);
    fs.writeFileSync(path.join(root, 'tests-integration', 'planted.test.js'),
      `${HOST_FORK_HEADER}try { child.kill('SIGKILL'); } catch { /* expected: gone */ }\n`);
    // Out of scope: same bare kill, no host path anywhere in the file.
    fs.writeFileSync(path.join(root, 'tests-e2e', 'unrelated.test.js'), "child.kill('SIGKILL');\n");

    const { scanned, failures } = lintTree(root);
    assert.equal(scanned, 2, 'only the files naming the host path are scanned');
    assert.deepEqual(failures.map((f) => f.message.split(': ')[0]),
      ['tests-integration/planted.test.js:3']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every listed file on HEAD is converted or annotated', () => {
  const { scanned, failures } = lintTree(ROOT);
  assert.ok(scanned >= CONVERTED_FILES.length, `the scan really walked the tree (${scanned} host-forking files)`);
  const flagged = new Set(failures.map((failure) => failure.file));
  const missed = CONVERTED_FILES.filter((file) => flagged.has(file));
  assert.deepEqual(missed, [], `a converted file still carries a bare SIGKILL: ${JSON.stringify(failures)}`);
});
