'use strict';

/**
 * Differential oracle for the coding-agent benchmark suite.
 *
 * A case is "admitted" only if its oracle demonstrably FAILS on the pristine
 * fixture and PASSES once the reference solution patch is applied. This is
 * what makes `correctness` measure the thing the prompt actually asked for,
 * instead of a hand-written tool-call wish list (the recorded proof:
 * testsBefore === testsAfter === totalTests === 12, yet correctness
 * scored 1.0 because the fixture's tests never exercised the requested
 * behavior).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { resolveTestRun, resolveProjectFixture } = require('./case-test-runner');
const { restoreFixtureMetadata } = require('./fixture-assets');

/**
 * Parse per-test names + pass/fail outcomes from a test command's stdout+stderr.
 * Must handle both formats present in this repo's fixtures:
 *   - the fixtures' hand-rolled harness: "  PASS: <name>" / "  FAIL: <name>"
 *   - node:test output: "✔ <name> (...)" / "✖ <name> (...)" (spec reporter)
 *     and "ok N - <name>" / "not ok N - <name>" (tap reporter), with a
 *     summary block containing lines like "# pass N" / "# tests N" / "# fail N"
 *     (tap reporter) or "ℹ pass N" / "ℹ tests N" (spec reporter).
 *
 * Individual named PASS/FAIL lines always win over summary counters — the
 * summary is only used as a fallback when no individual test names could be
 * extracted (e.g. a reporter we don't recognize, or zero tests ran).
 */
function parseTestResults(output) {
  const tests = [];
  const raw = output == null ? '' : String(output);
  if (!raw) return { tests, passed: 0, total: 0 };

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    let m;

    // Hand-rolled fixture harness: "  PASS: <name>" / "  FAIL: <name>"
    m = line.match(/^\s*PASS:\s*(.+?)\s*$/);
    if (m) { tests.push({ name: m[1], passed: true }); continue; }
    m = line.match(/^\s*FAIL:\s*(.+?)\s*$/);
    if (m) { tests.push({ name: m[1], passed: false }); continue; }

    // node:test spec reporter: "✔ <name> (12.3ms)" / "✖ <name> (12.3ms)"
    m = line.match(/^\s*✔\s+(.+?)(?:\s*\([\d.]+m?s\))?\s*$/);
    if (m) { tests.push({ name: m[1], passed: true }); continue; }
    m = line.match(/^\s*✖\s+(.+?)(?:\s*\([\d.]+m?s\))?\s*$/);
    if (m) { tests.push({ name: m[1], passed: false }); continue; }

    // node:test tap reporter: "ok 1 - <name>" / "not ok 2 - <name>"
    m = line.match(/^\s*not ok\s+\d+\s*-\s*(.+?)\s*$/);
    if (m) { tests.push({ name: m[1], passed: false }); continue; }
    m = line.match(/^\s*ok\s+\d+\s*-\s*(.+?)\s*$/);
    if (m) { tests.push({ name: m[1], passed: true }); continue; }
  }

  if (tests.length > 0) {
    const passed = tests.filter((t) => t.passed).length;
    return { tests, passed, total: tests.length };
  }

  // Fallback: no individually-named tests were found — use summary counters.
  // Accepts both "# pass N" / "# tests N" (tap) and "ℹ pass N" / "ℹ tests N"
  // (spec reporter's info footer).
  const passMatch = raw.match(/^[#ℹ]\s*pass\s+(\d+)\s*$/m);
  const failMatch = raw.match(/^[#ℹ]\s*fail\s+(\d+)\s*$/m);
  const totalMatch = raw.match(/^[#ℹ]\s*tests\s+(\d+)\s*$/m);

  if (!passMatch && !totalMatch) {
    return { tests, passed: 0, total: 0 };
  }

  const passed = passMatch ? Number(passMatch[1]) : 0;
  const total = totalMatch ? Number(totalMatch[1]) : passed + (failMatch ? Number(failMatch[1]) : 0);
  return { tests, passed, total };
}

/**
 * `runTests` is called via `execFileSync('sh', ...)` — a real shell
 * spawn per admission trial — from `admitCase()` (twice per case: pristine +
 * patched) and directly by own-history-suite.js/its test. The same case gets
 * admitted repeatedly within a single test process (e.g. run-campaign.test.js
 * and campaign-capability-void.test.js call `runCampaign` with the SAME
 * `ids: ['agent-001']` from several `it()` blocks), so the identical fixture
 * tree + identical patch + identical testCommand gets re-executed for no
 * reason. `runTestsCache` memoizes for the process lifetime, keyed on the
 * actual tree CONTENT at `cwd` (not the tmpdir path, which is unique per
 * copy) + testCommand + an optional `trial` nonce. A caller that wants an
 * intentional, non-deduplicated re-run (e.g. to measure oracle flakiness)
 * passes a distinct `trial` value; nothing in this repo currently does, so
 * omitting it is safe and every existing caller is unaffected in behavior,
 * only in speed.
 */
const runTestsCache = new Map();

function hashTree(dir) {
  const hash = crypto.createHash('sha256');
  function walk(current, rel) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return; /* expected: directory vanished/unreadable mid-hash — treat as empty, cache miss is safe */
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, relPath);
      } else if (entry.isFile()) {
        hash.update(relPath);
        hash.update('\0');
        try {
          hash.update(fs.readFileSync(abs));
        } catch {
          /* expected: file vanished/unreadable mid-hash — content omitted, cache miss is safe */
        }
        hash.update('\0');
      }
    }
  }
  walk(dir, '');
  return hash.digest('hex');
}

/**
 * Run a test command in a directory and parse its output. Memoized (see
 * `runTestsCache` above) — pass a `trial` value to force a fresh,
 * non-deduplicated run.
 */
function runTests({ cwd, testCommand, timeoutMs = 30000, trial }) {
  const cacheKey = `${hashTree(cwd)}::${testCommand}::${trial === undefined ? '' : String(trial)}`;
  if (runTestsCache.has(cacheKey)) {
    return runTestsCache.get(cacheKey);
  }
  let raw = '';
  let timedOut = false;
  try {
    raw = execFileSync('sh', ['-c', `${testCommand} 2>&1`], {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (err) {
    raw = (err.stdout ? String(err.stdout) : '') + (err.stderr ? String(err.stderr) : '');
    if (!raw && err.message) raw = String(err.message);
    timedOut = Boolean(err.signal === 'SIGTERM' && err.killed) || /ETIMEDOUT/.test(String(err.code || ''));
  }
  const parsed = parseTestResults(raw);
  const result = { ...parsed, raw, timedOut };
  runTestsCache.set(cacheKey, result);
  return result;
}

/**
 * Copy a fixture directory into a fresh temp dir.
 */
function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    // A fixture must never carry runner scaffolding. A leftover node_modules
    // SYMLINK (linked in to run a case's tests) made this plain copy throw
    // `ENOTSUP: operation not supported on socket` when it walked into the real
    // node_modules and hit a socket file — the whole case then failed admission
    // for a reason that had nothing to do with the case. Symlinks are skipped,
    // not dereferenced.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function copyPristineFixture(fixturesDir, projectFixture, opts = {}) {
  // Resolution goes through case-test-runner.js's ONE resolver so
  // admission and scoring can never disagree about where a case's fixture
  // lives: a v2 { kind, id } object resolves under the fixture root
  // (fixtureRoot option > MEMDA_BENCH_FIXTURE_ROOT env > default), a
  // relative string resolves under `fixturesDir` (unchanged for
  // non-own-history fixtures), and an absolute string (v1 legacy) is
  // refused rather than silently trusted.
  const resolved = resolveProjectFixture(projectFixture, { fixturesDir, ...opts });
  if (resolved.refused) {
    const err = new Error(resolved.detail);
    err.refused = true;
    err.reason = resolved.reason;
    throw err;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-oracle-'));
  try {
    copyDirSync(resolved.dir, tmpDir);
    // The same transport restoration the scoring sandbox runs, so admission and
    // scoring see identical admission rules (a fixture whose `.gitignore` never came back would
    // admit cases on a tree that reports different file changes than the scored one). A
    // custom/external fixture source is a no-op and its bytes are never rewritten.
    restoreFixtureMetadata(resolved.dir, tmpDir);
  } catch (err) {
    // This directory is owned by this call: remove it on failure so a refused fixture cannot
    // leave an orphan copy of the reviewed bytes in the temp root.
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort cleanup of the temp dir this call just created */
    }
    throw err;
  }
  return tmpDir;
}

/**
 * Apply a reference-solution patch file to a directory using `git apply`.
 * Initializes a throwaway git repo if one doesn't already exist so
 * `git apply` has a tree to work against.
 */
function applyPatchFile(dir, patchPath) {
  if (!fs.existsSync(patchPath)) {
    throw new Error(`Reference solution not found: ${patchPath}`);
  }
  if (!fs.existsSync(path.join(dir, '.git'))) {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.email=oracle@test', '-c', 'user.name=oracle', 'commit', '-q', '-m', 'pristine'], {
      cwd: dir,
      stdio: 'pipe',
    });
  }
  execFileSync('git', ['apply', '--whitespace=nowarn', patchPath], { cwd: dir, stdio: 'pipe' });
}

/**
 * The admission gate. Never throws for a non-conforming case —
 * callers report the failure via `admitted: false` + `reason`.
 *
 * `catalogDir` and `fixtureRoot` are additive: `catalogDir` is where
 * `oracle.referenceSolution` resolves from when it's a relative path (the
 * catalog directory the case JSON itself lives in, e.g.
 * eval/benchmarks/own-history/). Omitted AND the case carries an
 * `ownHistory` block (every own-history case does), it defaults to
 * `<fixturesDir>/../benchmarks/own-history` — the fixed layout
 * own-history-suite.js writes to — so callers that admit a mixed-tier
 * pool without knowing which catalog each case came from (run-campaign.js)
 * still resolve own-history referenceSolutions correctly. Any other case
 * without `ownHistory` falls back to the pre-v2 legacy resolution (relative
 * to `fixturesDir`'s sibling `benchmarks/` dir), unchanged.
 * `fixtureRoot` is forwarded to resolveProjectFixture() for v2 `{kind,id}`
 * fixtures.
 */
async function admitCase({ caseDef, fixturesDir, catalogDir, fixtureRoot, applyPatch = applyPatchFile }) {
  const oracle = caseDef && caseDef.oracle;
  if (!oracle) {
    return { admitted: false, reason: 'no oracle defined on case', failToPassVerified: [], passToPassVerified: [] };
  }
  const { testCommand, failToPass = [], passToPass = [], referenceSolution } = oracle;
  if (!testCommand) {
    return { admitted: false, reason: 'oracle missing testCommand', failToPassVerified: [], passToPassVerified: [] };
  }
  // Admission must resolve the test run through the SAME path scoring uses
  // (eval/test-execution.js). When admission had its own unguarded exec, every
  // own-history case was admitted on a command the runner then refused, so the suite
  // reported 30 verified cases that scored with no tests run at all.
  const testRuntime = caseDef.testRuntime || {};
  const resolveRun = (dir) => resolveTestRun({ sandboxDir: dir, testCommand, testRuntime });
  if (!failToPass.length) {
    return { admitted: false, reason: 'oracle has no failToPass tests', failToPassVerified: [], passToPassVerified: [] };
  }
  if (!referenceSolution) {
    return { admitted: false, reason: 'oracle missing referenceSolution', failToPassVerified: [], passToPassVerified: [] };
  }

  const fixtureName = caseDef.projectFixture;
  if (!fixtureName) {
    return { admitted: false, reason: 'case missing projectFixture', failToPassVerified: [], passToPassVerified: [] };
  }

  let pristineDir = null;
  let patchedDir = null;
  try {
    // --- Step 1: pristine copy, before any patch. ---
    try {
      pristineDir = copyPristineFixture(fixturesDir, fixtureName, { fixtureRoot });
    } catch (err) {
      return {
        admitted: false,
        reason: `fixture setup failed: ${err.message}`,
        refused: Boolean(err.refused),
        refusalReason: err.reason,
        failToPassVerified: [],
        passToPassVerified: [],
      };
    }

    const beforeRun = resolveRun(pristineDir);
    if (!beforeRun.runnable) {
      return { admitted: false, reason: `test run not resolvable: ${beforeRun.reason}`, failToPassVerified: [], passToPassVerified: [] };
    }
    const before = runTests({ cwd: beforeRun.cwd, testCommand: beforeRun.command });
    const beforeByName = new Map(before.tests.map((t) => [t.name, t.passed]));

    for (const name of failToPass) {
      if (!beforeByName.has(name)) {
        return {
          admitted: false,
          reason: `failToPass test not found: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
      if (beforeByName.get(name) === true) {
        return {
          admitted: false,
          reason: `failToPass test passes on pristine fixture (should fail): ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
    }

    for (const name of passToPass) {
      if (!beforeByName.has(name)) {
        return {
          admitted: false,
          reason: `passToPass test not found on pristine fixture: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
      if (beforeByName.get(name) !== true) {
        return {
          admitted: false,
          reason: `passToPass test does not pass on pristine fixture: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
    }

    // --- Step 2: second pristine copy, with the reference solution applied. ---
    try {
      patchedDir = copyPristineFixture(fixturesDir, fixtureName, { fixtureRoot });
    } catch (err) {
      return {
        admitted: false,
        reason: `fixture setup failed: ${err.message}`,
        refused: Boolean(err.refused),
        refusalReason: err.reason,
        failToPassVerified: [],
        passToPassVerified: [],
      };
    }

    // Resolve to an ABSOLUTE path. `git apply` runs with cwd set to the temp
    // workspace, so a relative patch path silently fails to apply and the case
    // is reported "not admitted" for a reason that has nothing to do with its
    // oracle — a silent measurement failure. A relative `fixturesDir` (easy to
    // pass by accident) used to be enough to trigger it for every case.
    //
    // `catalogDir` (when passed) is the catalog directory the case JSON
    // itself lives in (e.g. eval/benchmarks/own-history/) — referenceSolution
    // is relative to THAT, per the portable v2 schema, not to
    // `fixturesDir`. Without `catalogDir`, an own-history-shaped case (has
    // `ownHistory`) defaults to `<fixturesDir>/../benchmarks/own-history` —
    // see the admitCase doc comment. Any other case falls back to the
    // pre-v2 legacy resolution (relative to `fixturesDir`'s sibling
    // `benchmarks/` dir), unchanged for non-own-history callers.
    const effectiveCatalogDir = catalogDir
      || (caseDef.ownHistory ? path.join(path.resolve(fixturesDir), '..', 'benchmarks', 'own-history') : null);
    const patchPath = path.resolve(
      path.isAbsolute(referenceSolution)
        ? referenceSolution
        : effectiveCatalogDir
          ? path.join(effectiveCatalogDir, referenceSolution)
          : path.join(path.resolve(fixturesDir), '..', 'benchmarks', referenceSolution),
    );

    try {
      applyPatch(patchedDir, patchPath);
    } catch (err) {
      return {
        admitted: false,
        reason: `reference solution failed to apply: ${err.message.split('\n')[0]}`,
        failToPassVerified: [],
        passToPassVerified: [],
      };
    }

    const afterRun = resolveRun(patchedDir);
    if (!afterRun.runnable) {
      return { admitted: false, reason: `test run not resolvable after patch: ${afterRun.reason}`, failToPassVerified: [], passToPassVerified: [] };
    }
    const after = runTests({ cwd: afterRun.cwd, testCommand: afterRun.command });
    const afterByName = new Map(after.tests.map((t) => [t.name, t.passed]));

    for (const name of failToPass) {
      if (!afterByName.has(name)) {
        return {
          admitted: false,
          reason: `failToPass test not found after reference solution: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
      if (afterByName.get(name) !== true) {
        return {
          admitted: false,
          reason: `failToPass test still fails after reference solution: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
    }

    for (const name of passToPass) {
      if (!afterByName.has(name)) {
        return {
          admitted: false,
          reason: `passToPass test not found after reference solution: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
      if (afterByName.get(name) !== true) {
        return {
          admitted: false,
          reason: `passToPass test broke under reference solution: ${name}`,
          failToPassVerified: [],
          passToPassVerified: [],
        };
      }
    }

    return {
      admitted: true,
      reason: 'ok',
      failToPassVerified: failToPass.slice(),
      passToPassVerified: passToPass.slice(),
    };
  } finally {
    // eslint-disable-next-line no-empty
    if (pristineDir) { try { fs.rmSync(pristineDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp-dir cleanup, nothing to react to */ } }
    // eslint-disable-next-line no-empty
    if (patchedDir) { try { fs.rmSync(patchedDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp-dir cleanup, nothing to react to */ } }
  }
}

module.exports = {
  parseTestResults,
  runTests,
  admitCase,
  applyPatchFile,
  copyPristineFixture,
};
