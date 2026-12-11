#!/usr/bin/env node
'use strict';

// Mutant (proves it fails): the failing-first proof for the hermetic property table.
//
// For each mutant in eval/memory-replay/mutants.json this runs the hermetic file with the mutant's
// source substitution applied IN MEMORY (eval/memory-replay/mutant-loader.js is a `--require` preload;
// no file on disk is touched) and CLASSIFIES the run. It also runs ONCE with no mutant and expects a
// clean PASS. Exit 0 only when every mutant is `killed` AND the clean run passes.
//
//   node packages/agent/bin/memory-retrieval-mutants.js [--only P1,P4] [--json]
//
//   killed   — the PROPERTY'S OWN test failed with an assertion (`testCodeFailure`) or with its own
//              per-test bound (`testTimeoutFailure`, the P6 case: a never-settling planner can only be
//              caught by the test's `{ timeout: … }`), the module loaded, and other tests in the file
//              still PASSED. That last clause is what makes the kill meaningful: the mutation changed
//              behaviour the property observes, it did not break the file.
//   crashed  — the mutation broke loading, compiling or requiring (a SyntaxError / missing module /
//              nothing left to run), or the run never finished, or NOTHING passed at all. A crash
//              proves nothing about the property, so it fails this runner with a message to fix the
//              mutation.
//   survived — the module loaded and the property's own test did not fail.
//
// A child that never got a host slot emits NO TAP record (`[with-test-slots] admission expired …`,
// exit 3) — no evidence either way — so that run is retried once (runOnce), and a second empty run is
// reported `crashed` with the refusal named rather than as a mutation that "broke the file".
//
// `expect_failing_test` is matched as a SUBSTRING of a failing test's name (the contract for
// the field), so every entry anchors it at the property prefix itself — `P2:`, never `P2` — which is
// what stops the P2 mutant from being "killed" by P2b's test (`P2b: …` does not contain `P2:`).
//
// `--require` does NOT survive the wrapper's own arg handling reliably, so the loader is reached
// through NODE_OPTIONS (inherited by the child `node --test`), which is the repo-supported preload
// path. The child is started the sanctioned way: `node ../../tools/with-test-slots.js -- node --test <file>`
// (packages/agent/CLAUDE.md, never a bare `node --test`).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binScript } = require('@memda/shared/repo-root');

const MEMDA_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MEMDA_DIR, '../..');
const MUTANTS_PATH = path.join(MEMDA_DIR, 'eval', 'memory-replay', 'mutants.json');
const LOADER_PATH = path.join(MEMDA_DIR, 'eval', 'memory-replay', 'mutant-loader.js');
const TEST_FILE = 'tests-integration/memory-retrieval-replay.test.js';
// The gate's slot wrapper is a REPO-ROOT entry script, and the export RENAMES that directory
// (`bin/` → `tools/`), so it is asked for by SCRIPT NAME through the tree's own resolver
// (packages/shared/repo-root.js#binScript) instead of joining the literal segment (repo-root-join-lint).
const WITH_TEST_SLOTS = binScript('with-test-slots.js', __dirname, { root: REPO_ROOT });
// A single hermetic file is ~4 s on the pinned Node. The one slow mutant is P6's: removing the
// planner's deadline turns its own test into a per-test timeout at the Tier hang guard (135000 ms for
// tests-integration), so the bound here must clear that plus startup. Anything past this is a
// mutation that HANGS the file, which is a crash, not a kill.
const RUN_TIMEOUT_MS = 240_000;
// A run with no TAP record at all carries no evidence (the broker refused admission under host load),
// so it is retried once after this pause — see runOnce. Two attempts, never more: a second empty run
// is reported as a crash that names the refusal, not silently retried until the host quiets down.
const RUN_ATTEMPTS = 2;
const ADMISSION_RETRY_MS = 5_000;
// A load/compile/require failure, i.e. the mutation broke the module rather than its behaviour. It is
// matched against the ERROR TEXT OF A FAILING TEST, never against the whole output: the harness itself
// prints unrelated `[plugin-host] … Cannot find module …` noise on stderr in every run, clean ones
// included.
const LOAD_ERROR = /SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_|does not compile/;

/**
 * Parse a TAP report into `{ passed, failed }`, one record per LEAF test (a `describe` block is
 * reported as its own `not ok` line with `type: 'suite'` and is not a test).
 *
 * @param {string} tap the child's combined output
 * @returns {{ passed: string[], failed: Array<{ name: string, failureType: string|null, error: string }> }}
 */
function parseTap(tap) {
  const lines = tap.split('\n');
  const passed = [];
  const failed = [];
  for (let i = 0; i < lines.length; i += 1) {
    const ok = /^[ \t]*ok\s+\d+\s+-\s+(.*)$/.exec(lines[i]);
    const notOk = /^[ \t]*not ok\s+\d+\s+-\s+(.*)$/.exec(lines[i]);
    if (!ok && !notOk) continue;
    // The YAML block that follows carries `type:` and, for a failure, `failureType:` and the error.
    let type = null;
    let failureType = null;
    const error = [];
    let inError = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const raw = lines[j];
      const line = raw.trim();
      if (line === '...') break;
      if (inError) {
        // The error body is the indented text under `error: |-`, up to the next key at the same level.
        if (/^[a-zA-Z_]+:/.test(line) && !/^-/.test(line)) { inError = false; } else { error.push(line); continue; }
      }
      const t = /^type:\s*'?([a-zA-Z]+)'?/.exec(line);
      if (t) type = t[1];
      const f = /^failureType:\s*'?([a-zA-Z]+)'?/.exec(line);
      if (f) failureType = f[1];
      if (line.startsWith('error:')) inError = true;
    }
    if (type === 'suite') continue;
    if (ok) { passed.push(ok[1].trim()); continue; }
    failed.push({ name: notOk[1].trim(), failureType, error: error.join(' ').trim() });
  }
  return { passed, failed };
}

/**
 * Classify one mutant run. `killed` needs the property's own test to fail for a behavioural reason
 * AND the file to be otherwise healthy; anything that broke loading, or left nothing passing, is a
 * `crashed` mutation (a mutation that proves nothing) rather than a kill.
 *
 * @param {{ code: number|null, timedOut: boolean, output: string }} run
 * @param {{ expect_failing_test: string }} mutant
 * @returns {{ status: 'killed'|'crashed'|'survived', failing: string[], reason: string }}
 */
function classify(run, mutant) {
  const { passed, failed } = parseTap(run.output);
  const own = failed.find((item) => item.name.includes(mutant.expect_failing_test));
  const behaviourallyFailed = own && (own.failureType === 'testCodeFailure' || own.failureType === 'testTimeoutFailure');
  if (run.timedOut) {
    return { status: 'crashed', failing: [], reason: `the run never finished (${RUN_TIMEOUT_MS} ms): the mutation hangs the file` };
  }
  if (!hasTapRecords(run.output)) {
    // Nothing ran: the slot broker refused admission (or the wrapper died before the file loaded), so
    // the run proves nothing about the mutation. Named as infrastructure, not as "the mutation broke
    // the file", which is what a reader would otherwise conclude from an empty report.
    const broker = (run.output.match(/^.*\[with-test-slots\].*$/m) || [])[0] || '';
    return {
      status: 'crashed', failing: [],
      reason: `the run produced no test output at all (exit ${run.code}): the child never started — slot-broker admission refused or the wrapper failed before the file loaded`
        + (broker ? `: ${broker.trim().slice(0, 200)}` : ''),
    };
  }
  const load = failed.find((item) => LOAD_ERROR.test(item.error));
  if (load) {
    return { status: 'crashed', failing: failed.map((item) => item.name), reason: `the mutation broke loading or compiling: ${load.error.slice(0, 200)}` };
  }
  if (passed.length === 0) {
    return { status: 'crashed', failing: failed.map((item) => item.name), reason: 'no test passed: the mutation broke the file rather than a property' };
  }
  if (failed.length > 0 && failed.every((item) => item.failureType !== 'testCodeFailure' && item.failureType !== 'testTimeoutFailure')) {
    return { status: 'crashed', failing: failed.map((item) => item.name), reason: `every failing test failed for the same non-assertion reason (\`${failed[0].failureType}\`): ${failed[0].error.slice(0, 200)}` };
  }
  if (!own) {
    return { status: 'survived', failing: failed.map((item) => item.name), reason: `the property's own test did not fail (${mutant.expect_failing_test})` };
  }
  if (!behaviourallyFailed) {
    return { status: 'crashed', failing: failed.map((item) => item.name), reason: `the property's own test failed as \`${own.failureType}\`, not as an assertion: ${own.error.slice(0, 200)}` };
  }
  return { status: 'killed', failing: failed.map((item) => item.name), reason: `${own.name} failed as \`${own.failureType}\`` };
}

/** The child produced at least one TAP leaf record (`ok N - …` / `not ok N - …`). */
function hasTapRecords(output) {
  return /^[ \t]*(?:not )?ok\s+\d+\s+-\s+/m.test(output);
}

/** A synchronous pause that never touches stdin (`sleep N |` is forbidden by the repo rules). */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run the hermetic file once, with an optional mutant id. Returns { code, timedOut, output }.
 *
 * A run that produced NO TAP record at all carries no evidence either way, and the common cause is
 * infrastructure, not the code under test: the slot broker refuses admission under host load
 * (`[with-test-slots] admission expired after 120s`, exit 3, no test output). Such a run is retried
 * ONCE after a short pause; a second empty run is reported as it stands — `classify` calls it
 * `crashed` and names the refusal, never a kill (see the `no test output at all` branch there).
 */
function runOnce({ mutantId = null } = {}) {
  const env = { ...process.env };
  const requireFlag = `--require ${LOADER_PATH}`;
  env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${requireFlag}` : requireFlag;
  if (mutantId) env.MEMORY_MUTANT = mutantId;
  else delete env.MEMORY_MUTANT;
  // `--test-reporter=tap` is forced: the default reporter is the human `spec` view, whose `✖` lines
  // are not a stable contract, while TAP's `not ok N - <name>` plus its YAML block is.
  let run = null;
  for (let attempt = 1; attempt <= RUN_ATTEMPTS; attempt += 1) {
    const result = spawnSync(process.execPath, [WITH_TEST_SLOTS, '--', process.execPath, '--test-reporter=tap', '--test', TEST_FILE], {
      cwd: MEMDA_DIR, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    run = { code: result.status, timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'), output, attempts: attempt };
    if (run.timedOut || hasTapRecords(output)) break;
    if (attempt < RUN_ATTEMPTS) pause(ADMISSION_RETRY_MS);
  }
  return run;
}

function parseArgs(argv) {
  const opts = { only: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--only') { opts.only = String(argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean); i += 1; continue; }
    if (arg.startsWith('--only=')) { opts.only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean); continue; }
    if (arg === '--json') { opts.json = true; continue; }
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const table = JSON.parse(fs.readFileSync(MUTANTS_PATH, 'utf8'));
  const selected = opts.only ? table.filter((m) => opts.only.includes(m.property)) : table;

  // The clean run first: with no mutant the file must PASS (exit 0, no failures).
  const clean = runOnce({ mutantId: null });
  const cleanTap = parseTap(clean.output);
  const cleanOk = clean.code === 0 && cleanTap.failed.length === 0;

  const rows = [];
  for (const mutant of selected) {
    const run = runOnce({ mutantId: mutant.id });
    const verdict = classify(run, mutant);
    rows.push({ mutant: mutant.id, property: mutant.property, ...verdict, exit: run.code, timed_out: run.timedOut });
  }

  const allKilled = rows.every((row) => row.status === 'killed');
  const pass = cleanOk && allKilled;

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ clean_pass: cleanOk, mutants: rows, pass }, null, 2)}\n`);
    return pass ? 0 : 1;
  }

  const width = Math.max(6, ...rows.map((row) => row.mutant.length));
  process.stdout.write(`clean run: ${cleanOk ? 'PASS' : 'FAIL'}\n`);
  if (!cleanOk) {
    // The clean run carries the diagnostics a bare FAIL hides: a non-zero exit with NO TAP at all is
    // the slot broker refusing admission (host load), not a property failure — so print both the exit
    // and whatever the run did say, and keep the summary line's shape for the pass case.
    process.stdout.write(`  clean run exit=${clean.code}${clean.timedOut ? ', timed out' : ''}, `
      + `failing tests: ${cleanTap.failed.map((item) => item.name).join('; ') || '(none reported)'}\n`);
    for (const line of clean.output.split('\n').filter((l) => /not ok|Error|error:|refus|slot/i.test(l)).slice(0, 12)) {
      process.stdout.write(`  | ${line.trim()}\n`);
    }
  }
  process.stdout.write('\n');
  process.stdout.write(`${'mutant'.padEnd(width)} | property | status   | failing tests\n`);
  process.stdout.write(`${'-'.repeat(width)}-+----------+----------+--------------\n`);
  for (const row of rows) {
    process.stdout.write(`${row.mutant.padEnd(width)} | ${row.property.padEnd(8)} | ${row.status.padEnd(8)} | ${row.failing.join('; ') || '(none)'}\n`);
  }
  for (const row of rows.filter((item) => item.status !== 'killed')) {
    process.stdout.write(`\n${row.status.toUpperCase()} ${row.mutant} (exit=${row.exit}${row.timed_out ? ', timed out' : ''}): ${row.reason}\n`);
    if (row.status === 'crashed') {
      process.stdout.write('  fix the mutation: it must change the property\'s behaviour (a semantic edit), not break the module;\n');
      process.stdout.write('  a load/compile/require failure or a hung file proves nothing about the property.\n');
    }
  }
  return pass ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { main, classify, parseTap, parseArgs };
