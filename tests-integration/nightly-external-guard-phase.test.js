'use strict';

// @test-inputs: ../tools/nightly-gate.sh ../tools/nightly-receipt.js ../tools/git-test-env.js ../packages/shared/repo-root.js

// Integration tier for the nightly's EXTERNAL guard phase. Two seams are driven from the SHIPPED
// script text, never a hand-built copy:
//   * tools/nightly-gate.sh's `run_external_guard_phase` + `append_external_guard_failure`, with
//     `append_failure` stubbed so a refusal is visible as a receipt row and nothing else;
//   * tools/nightly-receipt.js's own writer + validator, so the phase entry the nightly writes is
//     judged by the same code that judges a real receipt.
//
// The guard itself is NOT in this tree: a deployment points `memda.externalGuard` at its own
// implementation, so every stub below is WRITTEN AT TEST TIME -- no marker value is ever committed,
// every git spawn goes through tools/git-test-env.js, and every scratch directory lives under
// os.tmpdir(). The stub's own vocabulary (`extcheck`, `sample-rule`) is invented for this file.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const NIGHTLY = binScript('nightly-gate.sh', __dirname, { root: REPO_ROOT });
const SCRIPT = fs.readFileSync(NIGHTLY, 'utf8');
const receipt = require('../tools/nightly-receipt');

// The same brace-counting extraction the other nightly tests use (tests-integration/nightly-node-resume.test.js,
// browser-release-operator-process.test.js). The shipped parser is written to survive it: its count
// reader parses each line instead of matching a literal brace.
function extractShellFunction(source, name) {
  const marker = `${name}() {`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${name} is kept in ONE function`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') { depth -= 1; if (depth === 0) return source.slice(start, index + 1); }
  }
  throw new Error(`${name} has no closing brace`);
}

const GUARD_PHASE = extractShellFunction(SCRIPT, 'run_external_guard_phase');
const GUARD_FAILURE = extractShellFunction(SCRIPT, 'append_external_guard_failure');

// The check names are the private guard's own vocabulary; the script promises to name them in exactly
// ONE assignment and pass it straight through, so this drives the promise rather than restating them.
const CHECKS_LINE = SCRIPT.match(/^NIGHTLY_EXTERNAL_GUARD_CHECKS=(\S.*)$/m);
const GUARD_CHECKS = CHECKS_LINE[1].replace(/^"(.*)"$/, '$1');
const TIP = 'c'.repeat(40);

function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-extguard-'));
  const repo = path.join(dir, 'repo');
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(repo);
  fs.mkdirSync(checkout);
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo], { env: sanitizedGitEnv() });
  return {
    dir, repo, checkout,
    env: { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` },
    log: path.join(dir, 'external-guard.log'),
    failures: path.join(dir, 'failures.txt'),
  };
}

function setGuard(world, value) {
  execFileSync('git', ['-C', world.repo, 'config', 'memda.externalGuard', value], { env: world.env });
}

/** Drive the SHIPPED phase + failure functions in a bash process; report what they decided. */
function runPhase(world, extra = {}) {
  const driver = [
    'set -uo pipefail',
    'ROOT="$1"; WT_DIR="$2"; PINNED_TIP="$3"; FAILURE_OUT="$4"; LOG="$5"',
    `NIGHTLY_EXTERNAL_GUARD_CHECKS=${JSON.stringify(GUARD_CHECKS)}`,
    "append_failure() { printf '%s\\n' \"$1\" >> \"$FAILURE_OUT\"; }",
    GUARD_PHASE,
    GUARD_FAILURE,
    'run_external_guard_phase "$LOG"',
    'EXTERNAL_GUARD_STATUS=$?',
    'append_external_guard_failure',
    "printf 'rc=%s\\n' \"$EXTERNAL_GUARD_STATUS\"",
    "printf 'verdict=%s\\n' \"$EXTERNAL_GUARD_VERDICT\"",
    "printf 'findings=%s\\n' \"$EXTERNAL_GUARD_FINDINGS\"",
    "printf 'reason=%s\\n' \"$EXTERNAL_GUARD_REASON\"",
  ].join('\n');
  const run = spawnSync('bash', ['-c', driver, 'bash', world.repo, world.checkout, TIP, world.failures, world.log],
    { cwd: world.repo, encoding: 'utf8', env: { ...world.env, ...extra } });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  const fields = Object.fromEntries(run.stdout.trim().split('\n').map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  return {
    ...fields,
    rc: Number(fields.rc),
    failures: fs.existsSync(world.failures) ? fs.readFileSync(world.failures, 'utf8') : '',
    log: fs.existsSync(world.log) ? fs.readFileSync(world.log, 'utf8') : '',
  };
}

/** A `.js` stub, so the phase runs it under node; its branch is chosen by GUARD_MODE. */
function writeJsGuard(world) {
  const file = path.join(world.dir, 'guard.js');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.GUARD_ARGS_LOG) fs.writeFileSync(process.env.GUARD_ARGS_LOG, JSON.stringify(args));",
    "const need = ['tree', '--rev', '--checks', '--root', '--json'];",
    "if (args[0] !== 'tree' || need.some((flag) => args.indexOf(flag) === -1)) { process.stderr.write('stub: bad argv\\n'); process.exit(8); }",
    "const findings = (n) => Array.from({ length: n }, (unused, index) => ({ locator: `sample:${index + 1}`, check: 'extcheck', rule: 'sample-rule' }));",
    "const report = (n) => JSON.stringify({ verdict: n ? 'leak' : 'clean', checks: { extcheck: 'ran' }, findings: findings(n), notRun: [] });",
    "const mode = process.env.GUARD_MODE || 'clean';",
    "if (mode === 'refuse') { process.stdout.write('sample:1 extcheck sample-rule\\n'); process.stdout.write(report(3) + '\\n'); process.exit(1); }",
    "if (mode === 'refuse-stale-report') { process.stdout.write(report(0) + '\\n'); process.stdout.write(report(2) + '\\n'); process.exit(1); }",
    "if (mode === 'refuse-malformed-then-report') { process.stdout.write('{ not json at all: verdict\\n'); process.stdout.write(report(1) + '\\n'); process.exit(1); }",
    "if (mode === 'rows-only') { process.stdout.write('sample:1 extcheck sample-rule\\n'); process.stderr.write('stub: no json report emitted\\n'); process.exit(1); }",
    "if (mode === 'silent') { process.exit(0); }",
    "if (mode === 'unmeasured') { process.stderr.write('stub: could not read its input\\n'); process.exit(2); }",
    "if (mode === 'notrun') { process.stderr.write('stub: extcheck NOT RUN: the stub could not run it\\n'); process.stdout.write(report(0) + '\\n'); process.exit(3); }",
    "if (mode === 'other') process.exit(7);",
    'process.stdout.write(report(0) + \'\\n\');',
    'process.exit(0);',
    '',
  ].join('\n'));
  return file;
}

/** The direct-exec stub: a bash script (no `.js`), so the phase executes it itself. */
function writeShGuard(world) {
  const file = path.join(world.dir, 'guard.sh');
  fs.writeFileSync(file, [
    '#!/bin/bash',
    'set -uo pipefail',
    'if [ "${1:-}" != "tree" ]; then echo "stub: bad argv" >&2; exit 8; fi',
    "echo 'sample:1 extcheck sample-rule'",
    'echo \'{"verdict":"leak","checks":{},"findings":[{"locator":"sample:1","check":"extcheck","rule":"sample-rule"}],"notRun":[]}\'',
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

// ---------------------------------------------------------------------------------------------
// The phase function

test('the check names live in ONE variable and are passed straight through', () => {
  assert.ok(CHECKS_LINE, 'NIGHTLY_EXTERNAL_GUARD_CHECKS is assigned');
  assert.equal(GUARD_CHECKS.split(',').filter(Boolean).length, 3);
  assert.equal(SCRIPT.split(GUARD_CHECKS).length - 1, 1, 'the check names appear exactly once in the script');

  const world = makeWorld();
  const argsLog = path.join(world.dir, 'args.json');
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'clean', GUARD_ARGS_LOG: argsLog });
  assert.equal(run.rc, 0, JSON.stringify(run));
  assert.deepEqual(JSON.parse(fs.readFileSync(argsLog, 'utf8')),
    ['tree', '--rev', TIP, '--checks', GUARD_CHECKS, '--root', world.checkout, '--json']);
});

test('an unset config is NOT RUN, writes the reason to the log, and appends no failure', () => {
  const run = runPhase(makeWorld());
  assert.equal(run.rc, 0);
  assert.equal(run.verdict, 'NOT RUN');
  assert.equal(run.reason, 'memda.externalGuard is not set');
  assert.equal(run.findings, '');
  assert.equal(run.failures, '');
  assert.match(run.log, /^external guard NOT RUN: memda\.externalGuard is not set$/m);
});

test('a configured-but-missing guard is NOT RUN and appends no failure', () => {
  const world = makeWorld();
  const missing = path.join(world.dir, 'no-such-guard.js');
  setGuard(world, missing);
  const run = runPhase(world);
  assert.equal(run.rc, 0);
  assert.equal(run.verdict, 'NOT RUN');
  assert.equal(run.reason, `the configured guard does not exist: ${missing}`);
  assert.equal(run.failures, '');
  assert.match(run.log, /^external guard NOT RUN: /m);
});

test('a clean tree (exit 0) is PASS, records the count 0, and appends no failure', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'clean' });
  assert.equal(run.rc, 0);
  assert.equal(run.verdict, 'PASS');
  assert.equal(run.findings, '0');
  assert.equal(run.reason, '');
  assert.equal(run.failures, '');
});

test('a refusal (exit 1) is FAIL, records the finding COUNT, and appends one failure row', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'refuse' });
  assert.equal(run.rc, 1);
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.findings, '3');
  assert.equal(run.failures, 'external-guard\n');
  assert.match(run.log, /^sample:1 extcheck sample-rule$/m, 'the guard’s own rows reach the log');
});

test('the LAST report line owns the count', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'refuse-stale-report' });
  assert.equal(run.rc, 1);
  assert.equal(run.findings, '2');
  assert.equal(run.failures, 'external-guard\n');
});

test('a malformed line between rows and the report does not hide the count', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'refuse-malformed-then-report' });
  assert.equal(run.rc, 1);
  assert.equal(run.findings, '1');
  assert.equal(run.failures, 'external-guard\n');
});

test('a guard that prints rows but no report is FAIL with no count and one failure row', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'rows-only' });
  assert.equal(run.rc, 1);
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.findings, '', 'absence of a report is not a count of zero');
  assert.equal(run.failures, 'external-guard\n');
});

test('a silent exit-0 guard is PASS and records no count', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'silent' });
  assert.equal(run.rc, 0);
  assert.equal(run.verdict, 'PASS');
  assert.equal(run.findings, '', 'no report was emitted, so no count is claimed');
  assert.equal(run.failures, '');
  assert.equal(run.log, '');
});

test('an unmeasured guard (exit 2) is FAIL with no count and one failure row', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'unmeasured' });
  assert.equal(run.rc, 1);
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.findings, '');
  assert.equal(run.failures, 'external-guard\n');
  assert.equal(run.log.includes('stub: could not read its input'), true);
});

test('any other exit code (7) is FAIL and appends one failure row', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'other' });
  assert.equal(run.rc, 1);
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.findings, '');
  assert.equal(run.failures, 'external-guard\n');
  assert.match(run.reason, /exit 7/);
});

test('exit 3 (a check NOT RUN) is NOT RUN, writes the reason, and appends no failure', () => {
  const world = makeWorld();
  setGuard(world, writeJsGuard(world));
  const run = runPhase(world, { GUARD_MODE: 'notrun' });
  assert.equal(run.rc, 0);
  assert.equal(run.verdict, 'NOT RUN');
  assert.equal(run.findings, '0');
  assert.equal(run.failures, '');
  assert.match(run.reason, /exit 3/);
  assert.equal(run.log.includes('stub: extcheck NOT RUN: the stub could not run it'), true);
});

test('a guard that is not a .js file is executed directly', () => {
  const world = makeWorld();
  setGuard(world, writeShGuard(world));
  const run = runPhase(world);
  assert.equal(run.rc, 1);
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.findings, '1');
  assert.equal(run.failures, 'external-guard\n');
});

test('a guard path containing a space still runs', () => {
  const world = makeWorld();
  const dir = path.join(world.dir, 'guard dir');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'guard.js');
  fs.writeFileSync(file, fs.readFileSync(writeJsGuard(world), 'utf8'));
  setGuard(world, file);
  const run = runPhase(world, { GUARD_MODE: 'refuse' });
  assert.equal(run.rc, 1);
  assert.equal(run.findings, '3');
  assert.equal(run.failures, 'external-guard\n');
});

test('append_external_guard_failure appends only for a non-zero status', () => {
  for (const [status, expected] of [['1', 'external-guard\n'], ['2', 'external-guard\n'], ['0', ''], ['', '']]) {
    const world = makeWorld();
    const driver = [
      'set -uo pipefail',
      'FAILURE_OUT="$1"',
      "append_failure() { printf '%s\\n' \"$1\" >> \"$FAILURE_OUT\"; }",
      GUARD_FAILURE,
      `EXTERNAL_GUARD_STATUS=${JSON.stringify(status)}`,
      'append_external_guard_failure',
    ].join('\n');
    const run = spawnSync('bash', ['-c', driver, 'bash', world.failures], { encoding: 'utf8', env: world.env });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.equal(fs.existsSync(world.failures) ? fs.readFileSync(world.failures, 'utf8') : '', expected, `status=${JSON.stringify(status)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The receipt vocabulary the phase entry is written in

const TOOLCHAIN = {
  nodeVersion: 'v25.2.1', playwrightVersion: '1.0.0',
  cliHash: 'a'.repeat(64), configHash: 'b'.repeat(64), packageJsonHash: 'c'.repeat(64),
};

function receiptWorld(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nightly-extguard-receipt-${tag}-`));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'fixture\n');
  const env = { HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const args of [['init', '--quiet', '-b', 'main', repo], ['-C', repo, 'config', 'user.email', 'f@example.test'],
    ['-C', repo, 'config', 'user.name', 'fixture'], ['-C', repo, 'add', '.'], ['-C', repo, 'commit', '--quiet', '-m', 'fixture']]) {
    execFileSync('git', args, { env: sanitizedGitEnv(env) });
  }
  return { dir, repo, env };
}

// build(logPath, sha) -> phases. The browser proof is deliberately absent, so the receipt is never a
// clean full pass and the ONLY complaint allowed is that missing proof; any other error therefore
// means the phase entry itself was rejected. The validator reports a rejected entry as the fixed
// `receipt phase is invalid` (it does not name the phase), so `phaseRejected` matches on that.
function phaseRejected(errors) {
  return /receipt phase is invalid/.test(errors);
}

function phaseErrors(tag, build, overrides = {}) {
  const world = receiptWorld(tag);
  const paths = receipt.resolveNightlyPaths({ repoRoot: world.repo, env: world.env });
  const log = path.join(world.dir, 'phase.log');
  fs.writeFileSync(log, 'phase evidence\n', { mode: 0o600 });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(log)).digest('hex');
  const runId = `run-${tag}`;
  const candidate = {
    schema: 2, runId, headOid: 'd'.repeat(40), sourceTree: 'e'.repeat(40),
    toolchain: TOOLCHAIN, tier: 'full', startedAtMs: 1000, finishedAtMs: 2000,
    verdict: 'PASS', failures: [], phases: build(log, sha), ...overrides,
  };
  const stored = receipt.writeNightlyReceipt({ paths, runId, receipt: candidate });
  const result = receipt.validateNightlyReceipt({
    paths, receiptPath: stored.receiptPath,
    expectedHeadOid: 'd'.repeat(40), expectedSourceTree: 'e'.repeat(40), expectedToolchain: TOOLCHAIN, now: 3000,
  });
  assert.equal(result.ok, false, 'the browser proof is missing by construction');
  const all = result.errors.join('\n');
  assert.match(all, /browser proof/i, `the omitted browser proof must be the only complaint, got: ${all}`);
  return { errors: all };
}

const phaser = (log, sha) => (name, verdict, extra = {}) => ({
  name, verdict, startedAtMs: 1000, finishedAtMs: 2000, logPath: log, logSha256: sha, ...extra,
});

test('a NOT RUN guard phase is a valid advisory entry (and never a failure row)', () => {
  const { errors } = phaseErrors('not-run', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [
      phaseOf('node', 'PASS'), phaseOf('parity', 'FAIL'),
      phaseOf('external-guard', 'NOT RUN', { findings: 0, reason: 'memda.externalGuard is not set' }),
      phaseOf('rendering-non-soak', 'PASS'),
    ];
  });
  assert.equal(phaseRejected(errors), false, errors);
});

test('a FAIL guard phase with its failure row is a valid diagnostic receipt', () => {
  const { errors } = phaseErrors('fail', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [
      phaseOf('node', 'PASS'), phaseOf('parity', 'PASS'),
      phaseOf('external-guard', 'FAIL', { findings: 3, reason: 'the guard refused the pinned tree (exit 1)' }),
      phaseOf('rendering-non-soak', 'PASS'),
    ];
  }, { verdict: 'FAIL', failures: ['external-guard'] });
  assert.equal(phaseRejected(errors), false, errors);
});

test('a PASS guard phase carrying a finding count is accepted', () => {
  const { errors } = phaseErrors('pass', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [phaseOf('node', 'PASS'), phaseOf('external-guard', 'PASS', { findings: 3 }), phaseOf('rendering-non-soak', 'PASS')];
  });
  assert.equal(phaseRejected(errors), false, errors);
});

test('the guard phase is an advisory phase, named exactly once, and never required', () => {
  assert.equal(receipt.ADVISORY_PHASES.filter((name) => name === 'external-guard').length, 1);
  assert.deepEqual([...receipt.ADVISORY_PHASES].sort(), ['external-guard', 'parity']);
  assert.equal(receipt.REQUIRED_PHASES.includes('external-guard'), false);
});

test('an unknown advisory verdict is rejected', () => {
  const { errors } = phaseErrors('bad-verdict', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [phaseOf('node', 'PASS'), phaseOf('external-guard', 'BOGUS'), phaseOf('rendering-non-soak', 'PASS')];
  });
  assert.equal(phaseRejected(errors), true, errors);
});

test('a non-integer or negative finding count is rejected', () => {
  for (const [tag, findings] of [['string', '3'], ['negative', -1]]) {
    const { errors } = phaseErrors(`bad-findings-${tag}`, (log, sha) => {
      const phaseOf = phaser(log, sha);
      return [phaseOf('node', 'PASS'), phaseOf('external-guard', 'PASS', { findings }), phaseOf('rendering-non-soak', 'PASS')];
    });
    assert.equal(phaseRejected(errors), true, `findings=${JSON.stringify(findings)}: ${errors}`);
  }
});

test('a non-string reason is rejected', () => {
  const { errors } = phaseErrors('bad-reason', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [phaseOf('node', 'PASS'), phaseOf('external-guard', 'NOT RUN', { reason: 5 }), phaseOf('rendering-non-soak', 'PASS')];
  });
  assert.equal(phaseRejected(errors), true, errors);
});

test('NOT RUN on a REQUIRED phase is still rejected', () => {
  const { errors } = phaseErrors('bad-required', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [phaseOf('node', 'NOT RUN'), phaseOf('rendering-non-soak', 'PASS')];
  });
  assert.equal(phaseRejected(errors), true, errors);
});

test('a fifth phase still exceeds the ceiling', () => {
  const { errors } = phaseErrors('too-many', (log, sha) => {
    const phaseOf = phaser(log, sha);
    return [
      phaseOf('node', 'PASS'), phaseOf('parity', 'PASS'), phaseOf('external-guard', 'NOT RUN'),
      phaseOf('parity', 'PASS'), phaseOf('rendering-non-soak', 'PASS'),
    ];
  });
  assert.match(errors, /phases are invalid/i);
});
