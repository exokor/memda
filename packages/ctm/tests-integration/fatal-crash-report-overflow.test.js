'use strict';

// @test-inputs: ../lib/fatal-crash-report.js

// Fatal crash evidence: a crash that defeats CTM's own
// uncaughtException handler (the handler itself overflows) must still leave a diagnostic report
// naming the stack -- the evidence a stackless exit otherwise lacks.
//
//   The child exits 7 (Node's internal-handler-threw code, the observed exit)
//   Exactly one report.*.json lands in the crash dir
//   javascriptStack.message names the overflow and its stack is a non-empty array
//   The report carries no environmentVariables section, and the probe token never lands
//
// Tier: INTEGRATION -- it spawns a real child process and writes a fixture script plus a symlink
// loop into a temp dir under os.tmpdir(). Nothing in the repository tree is written.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODULE_PATH = path.join(__dirname, '..', 'lib', 'fatal-crash-report.js');
const REPORT_NAME = /^report\..*\.json$/;
const CHILD_DEADLINE_MS = 20_000;
const PROBE_TOKEN = 'crash-report-probe-token-must-not-appear';

// The fixture reproduces the crash input: require the real module by absolute path, arm it into
// the temp dir, install an uncaughtException handler that itself overflows, then overflow the
// synchronous stack in a directory walk that follows the a -> b -> a symlink loop and calls
// fs.promises.readdir (the real crash's frame) at each level. Node prints only the HANDLER's
// error and exits 7 -- exactly the observed symptom -- and the report is the only surviving witness.
const FIXTURE_SOURCE = `
'use strict';
const fs = require('node:fs');
const { armFatalCrashReport } = require(${JSON.stringify(MODULE_PATH)});
armFatalCrashReport({ dir: process.argv[2], log: () => {} });
process.on('uncaughtException', () => { function r() { return r(); } r(); });
setTimeout(() => {
  const loopDir = process.argv[3];
  function walk() {
    fs.promises.readdir(loopDir).catch(() => {});
    walk();
  }
  walk();
}, 0);
`;

let root;
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'fatal-crash-report-overflow-')); });
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('a crash that defeats the uncaughtException handler still writes a report', () => {
  const reportDir = path.join(root, 'crash-reports');
  const loopDir = path.join(root, 'loop');
  fs.mkdirSync(loopDir, { recursive: true });
  fs.symlinkSync('b', path.join(loopDir, 'a'));
  fs.symlinkSync('a', path.join(loopDir, 'b'));

  const fixture = path.join(root, 'crash-fixture.js');
  fs.writeFileSync(fixture, FIXTURE_SOURCE);

  const child = spawnSync(process.execPath, [fixture, reportDir, loopDir], {
    encoding: 'utf8',
    timeout: CHILD_DEADLINE_MS,
    // A real value in the child env, so "no environmentVariables" below proves excludeEnv rather
    // than an empty environment.
    env: { ...process.env, CTM_CRASH_REPORT_PROBE: PROBE_TOKEN },
  });

  assert.equal(child.error, undefined, `spawn failed: ${child.error && child.error.message}`);
  assert.equal(child.signal, null, `child killed by ${child.signal}: ${child.stderr}`);
  assert.equal(child.status, 7, `child exit code; stderr was:\n${child.stderr}`);

  const reports = fs.readdirSync(reportDir).filter((name) => REPORT_NAME.test(name));
  assert.equal(reports.length, 1, `expected exactly one report, got ${JSON.stringify(reports)}`);

  const reportPath = path.join(reportDir, reports[0]);
  const reportText = fs.readFileSync(reportPath, 'utf8');
  const report = JSON.parse(reportText);

  assert.match(report.javascriptStack.message, /Maximum call stack size exceeded/);
  assert.ok(Array.isArray(report.javascriptStack.stack), 'javascriptStack.stack is an array');
  assert.ok(report.javascriptStack.stack.length > 0, 'javascriptStack.stack is non-empty');

  assert.equal('environmentVariables' in report, false);
  assert.equal(reportText.includes(PROBE_TOKEN), false, 'the probe token never reaches the report');
});
