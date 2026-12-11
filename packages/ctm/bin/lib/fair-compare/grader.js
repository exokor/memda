'use strict';

// The hidden grader.
//
// A grader bundle
// is built ONCE from the landed lane and then reused for every arm, so an arm is scored against
// held-out tests it can never read or edit. f2p = fails at base, passes at the fix; p2p = passes in
// both. `gradeHead` re-checks out an arm's head from its PAST-ONLY clone and copies the canonical
// test files over it (the SWE-bench reset rule), so editing a hidden test cannot help.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { binScript } = require('@memda/shared/repo-root');

const { defaultGit, ensurePastMirror, createReplayClone, prepareCloneEnv } = require('./replay-repo');
const { renderArmBrief } = require('./task');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

let cachedNodeBin = null;

/** The pinned interpreter, from tools/node-bin.sh (resolved against this checkout). */
function defaultNodeBin() {
  if (cachedNodeBin) return cachedNodeBin;
  const script = binScript('node-bin.sh', __dirname);
  // Execute the resolver through its OWN shebang (execve) instead of `bash <script>`: tools/node-bin.sh
  // is committed executable and names its interpreter itself, and a POSIX-shell program literal here
  // would be a raw platform primitive (lint/platform-seam.config.json pattern 11; the seam is
  // packages/shared/platform/). Same approach as tools/durable-job.js's resolveRuntimeNode.
  cachedNodeBin = execFileSync(script, [], { encoding: 'utf8' }).trim();
  return cachedNodeBin;
}

let cachedHome = null;
function tempHome() {
  if (!cachedHome) cachedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-home-'));
  return cachedHome;
}

/* ------------------------------------------------------------------ *
 * Keep each failing assertion's TAP YAML diagnostics
 * ------------------------------------------------------------------ */

/** The per-test cap on the kept diagnostics block ("≤ 2 KB per test"). */
const DIAGNOSTICS_MAX_BYTES = 2 * 1024;
/**
 * The assertion operators that compare the actual value to a STRING literal:
 * strictEqual/equal/deepStrictEqual/match. `==` is `assert.equal`'s operator, `match` is
 * `assert.match`. Operators comparing numbers, booleans or objects are deliberately absent.
 */
const STRING_OPERATORS = Object.freeze(['strictEqual', 'equal', '==', 'deepStrictEqual', 'deepEqual', 'match']);
/** The two values `classifyFailure` returns. */
const ORACLE_GAP_CANDIDATE = 'oracle_gap_candidate';
const BEHAVIOUR = 'behaviour';
/** The diagnostics fields a literal may be read from, in preference order, for the `text` blob. */
const DIAGNOSTIC_TEXT_KEYS = ['error', 'expected', 'actual'];

function byteLength(value) {
  return Buffer.byteLength(String(value == null ? '' : value), 'utf8');
}

/** Cut `value` to at most `bytes` UTF-8 bytes (a split multi-byte char becomes U+FFFD, never a throw). */
function truncateUtf8(value, bytes) {
  const text = String(value == null ? '' : value);
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= bytes ? text : buffer.subarray(0, Math.max(0, bytes)).toString('utf8');
}

/** Drop the common leading indent from a YAML block's content lines and join them with '\n'. */
function dedentLines(lines) {
  const nonEmpty = lines.filter((line) => line.text.trim().length);
  const min = nonEmpty.length ? Math.min(...nonEmpty.map((line) => line.indent)) : 0;
  return lines.map((line) => (line.text.length ? line.text.slice(min) : '')).join('\n');
}

/**
 * Decode one YAML value node from a TAP diagnostics block into `{value, kind}`. `kind` is:
 *   * `scalar` — a quoted or plain scalar, TYPED (true/false/null/number/string), so a boolean
 *     `expected: true` is never mistaken for the string "true";
 *   * `block` — a `|`/`|-`/`>`/`>-` literal (`|-` strips the trailing newline, `|` clips to one);
 *   * `map` — a nested block mapping (what node:test writes for `assert.deepStrictEqual` of two
 *     objects). It is kept as raw dedented text and is NOT a single string literal.
 */
function decodeYamlValue(inline, valueLines) {
  const trimmed = String(inline == null ? '' : inline).trim();
  if (/^[|>][-+]?\d*$/.test(trimmed)) {
    const content = dedentLines(valueLines);
    const folded = trimmed[0] === '>';
    let value = folded ? content.replace(/\n/g, ' ') : content;
    if (trimmed.includes('-')) value = value.replace(/\n+$/, '');
    else if (!trimmed.includes('+')) value = `${value.replace(/\n+$/, '')}\n`;
    return { value, kind: 'block' };
  }
  if (valueLines.length) return { value: dedentLines(valueLines), kind: 'map' };
  if (!trimmed) return { value: '', kind: 'scalar' };
  if (trimmed[0] === "'" && trimmed.length >= 2) return { value: trimmed.slice(1, -1).replace(/''/g, "'"), kind: 'scalar' };
  if (trimmed[0] === '"' && trimmed.length >= 2) {
    try {
      return { value: JSON.parse(trimmed), kind: 'scalar' };
    } catch (e) {
      return { value: trimmed.slice(1, -1), kind: 'scalar' }; /* expected: a malformed double-quoted scalar falls back to its raw text */
    }
  }
  if (trimmed === 'true') return { value: true, kind: 'scalar' };
  if (trimmed === 'false') return { value: false, kind: 'scalar' };
  if (trimmed === 'null' || trimmed === '~') return { value: null, kind: 'scalar' };
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { value: Number(trimmed), kind: 'scalar' };
  return { value: trimmed, kind: 'scalar' };
}

/**
 * Parse the `---`/`...` YAML block that follows a TAP point into `{key: {value, kind}}`. Keys sit at
 * the block's shallowest indent; a key's value runs to the next line at that indent. Blank lines
 * inside a block scalar (node:test writes one in the `error:` diff) stay part of the value.
 */
function parseDiagnosticsBlock(rawLines) {
  const lines = rawLines.map((text) => ({ text, indent: (/^\s*/.exec(text) || [''])[0].length }));
  const parsed = {};
  const nonEmpty = lines.filter((line) => line.text.trim().length);
  if (!nonEmpty.length) return parsed;
  const keyIndent = Math.min(...nonEmpty.map((line) => line.indent));
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.text.trim().length === '' || line.indent !== keyIndent) { i += 1; continue; }
    const match = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(line.text.slice(keyIndent));
    if (!match) { i += 1; continue; }
    const inline = match[2].replace(/^\s/, '');
    const valueLines = [];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (next.text.trim().length === '' || next.indent > keyIndent) { valueLines.push(next); i += 1; continue; }
      break;
    }
    parsed[match[1]] = decodeYamlValue(inline, valueLines);
  }
  return parsed;
}

function diagnosticsSize(diagnostics) {
  return byteLength(JSON.stringify(diagnostics));
}

/** `text` is the assertion's human-readable blob: its error, expected and actual, in order. */
function assembleDiagnostics(fields) {
  const text = DIAGNOSTIC_TEXT_KEYS.map((key) => fields[key])
    .filter((value) => typeof value === 'string' && value)
    .join('\n');
  return { ...fields, text };
}

/**
 * Trim the longest string field until the whole block fits the 2 KB cap. `text` duplicates
 * `error`/`expected`/`actual`, so those three count twice toward the serialized size and the trim
 * accounts for it (a naive per-field trim would gut the error message).
 */
function capDiagnostics(diagnostics) {
  const out = { ...diagnostics };
  const keys = ['error', 'expected', 'actual'].filter((key) => typeof out[key] === 'string');
  const overhead = diagnosticsSize({ ...out, error: '', expected: '', actual: '', text: '' });
  // Those three fields appear twice in the serialized block (once here, once inside `text`), so half
  // the remaining budget is theirs; the -8 leaves room for the '…' markers the trim appends.
  const budget = Math.max(0, Math.floor((DIAGNOSTICS_MAX_BYTES - overhead) / 2) - 8);
  for (let guard = 0; keys.length && guard < 64; guard += 1) {
    const sizes = keys.map((key) => byteLength(out[key]));
    const sum = sizes.reduce((a, b) => a + b, 0);
    if (sum <= budget) break;
    const longest = sizes.indexOf(Math.max(...sizes));
    const keep = Math.max(0, sizes[longest] - Math.ceil((sum - budget) / 2) - 1);
    out[keys[longest]] = `${truncateUtf8(out[keys[longest]], keep)}…`;
  }
  return assembleDiagnostics(out);
}

/** The `{error, operator, expected, expectedKind, actual, actualKind, text}` block for one point. */
function buildDiagnostics(parsed) {
  const errorNode = parsed.error;
  const operatorNode = parsed.operator;
  const expectedNode = parsed.expected;
  const actualNode = parsed.actual;
  return capDiagnostics({
    error: errorNode && typeof errorNode.value === 'string' ? errorNode.value : '',
    operator: operatorNode && typeof operatorNode.value === 'string' ? operatorNode.value : null,
    expected: expectedNode ? expectedNode.value : null,
    expectedKind: expectedNode ? expectedNode.kind : null,
    actual: actualNode ? actualNode.value : null,
    actualKind: actualNode ? actualNode.kind : null,
    text: '',
  });
}

/**
 * Parse a TAP stream into `[{name, ok, diagnostics}]` test points. `# Subtest: <name>` lines give the
 * nesting; a point's full name is its indent-ancestors joined with ' > ' plus the point's own name.
 * A `not ok` point's following `---`/`...` YAML block is parsed into its diagnostics.
 */
function parseTap(output) {
  const lines = String(output == null ? '' : output).split('\n');
  const tests = [];
  const stack = []; // { indent, name }
  const subRe = /^(\s*)# Subtest: (.*)$/;
  const pointRe = /^(\s*)(not ok|ok) (\d+) - (.*)$/;
  const blockStartRe = /^\s*---\s*$/;
  const blockEndRe = /^\s*\.\.\.\s*$/;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const mSub = subRe.exec(raw);
    if (mSub) {
      stack.push({ indent: mSub[1].length, name: mSub[2].trim() });
      continue;
    }
    const mPt = pointRe.exec(raw);
    if (!mPt) continue;
    const indent = mPt[1].length;
    const name = mPt[4].trim();
    const ancestors = stack.filter((s) => s.indent < indent).map((s) => s.name);
    let diagnostics = null;
    if (mPt[2] === 'not ok') {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j += 1;
      if (j < lines.length && blockStartRe.test(lines[j])) {
        const blockLines = [];
        let k = j + 1;
        for (; k < lines.length && !blockEndRe.test(lines[k]); k += 1) blockLines.push(lines[k]);
        diagnostics = buildDiagnostics(parseDiagnosticsBlock(blockLines));
        i = k;
      }
    }
    tests.push({ name: [...ancestors, name].join(' > '), ok: mPt[2] === 'ok', diagnostics });
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
  }
  return tests;
}

/* ------------------------------------------------------------------ *
 * Classify a failure as an oracle gap or behaviour
 * ------------------------------------------------------------------ */

/** True when `literal` occurs in any of the grader input classes (task text, arm brief, done criteria). */
function inputContainsLiteral(inputs, literal) {
  if (!literal) return false;
  const fields = [inputs && inputs.taskText, inputs && inputs.brief, inputs && inputs.doneCriteria];
  return fields.some((value) => {
    if (Array.isArray(value)) return value.some((entry) => String(entry).includes(literal));
    return typeof value === 'string' && value.includes(literal);
  });
}

/**
 * The string literal a failing assertion demands, or null. It is the assertion's `expected` value
 * when the operator compares against a string (strictEqual/equal/deepStrictEqual/match). For
 * `match` — where node:test writes an empty `expected` and puts the regex in the error text — it is
 * that regex, then the first quoted string in the diagnostics. An object comparison (a `map`-typed
 * `expected`) is not a string literal pin, so it yields null and classifies as `behaviour`.
 */
function literalForFailure(diagnostics) {
  if (!diagnostics || !STRING_OPERATORS.includes(diagnostics.operator)) return null;
  if (typeof diagnostics.expected === 'string' && diagnostics.expected.trim() && diagnostics.expectedKind !== 'map') {
    return diagnostics.expected;
  }
  const text = typeof diagnostics.text === 'string' && diagnostics.text ? diagnostics.text : String(diagnostics.error || '');
  if (diagnostics.operator === 'match') {
    const regex = /\/((?:[^/\\\n]|\\.){1,300})\//.exec(text);
    if (regex) return regex[1];
  }
  // Any parsed `expected` (a number, boolean, null or map) means the test pins no string literal; the
  // quoted-string fallback is only for a block that carries no `expected` at all (it could otherwise pick
  // the ACTUAL value out of the error text and call a numeric mismatch an oracle gap).
  if (diagnostics.expectedKind) return null;
  const quoted = /'([^'\n]{1,300})'|"([^"\n]{1,300})"/.exec(text);
  return quoted ? quoted[1] || quoted[2] : null;
}

/**
 * Pure: `oracle_gap_candidate` when a failing assertion's operator compares against a
 * string literal that occurs in NO input — the task text, the arm brief, the done criteria — and
 * `grepBase(literal)` does not find it in the repository at the base commit. Otherwise `behaviour`.
 * Candidates, not verdicts: the inputs and the base-commit grep are injected, so the CLI passes a
 * real `git grep` and the tests pass a stub and need no repo.
 */
function classifyFailure({ diagnostics, inputs = {}, grepBase = () => true } = {}) {
  const literal = literalForFailure(diagnostics);
  if (!literal) return BEHAVIOUR;
  if (inputContainsLiteral(inputs, literal)) return BEHAVIOUR;
  // A truthy answer means "present in the base repo" (or "could not be checked"), i.e. behaviour.
  if (grepBase(literal)) return BEHAVIOUR;
  return ORACLE_GAP_CANDIDATE;
}

/**
 * The base-commit occurrence test: `git grep -F -q -- <literal> <baseCommit>`, run with
 * execFile and an args array — never a shell string. Exit 0 is "present"; exit 1 is git's "no
 * match"; any other failure means it could not be checked, reported as PRESENT so an unverifiable
 * literal is never called an oracle gap.
 */
function baseRepoTester({ repoRoot, baseCommit, execFile = execFileSync } = {}) {
  return (literal) => {
    if (!literal || !repoRoot || !baseCommit) return true;
    try {
      execFile('git', ['grep', '-F', '-q', '--', String(literal), String(baseCommit)], { cwd: repoRoot, stdio: 'ignore' });
      return true;
    } catch (error) {
      // exit 1 = git grep found no match (the literal is ABSENT); anything else could not be checked.
      return error && error.status === 1 ? false : true;
    }
  };
}

/** The per-file working directory: a packages/ctm test runs from that dir, else the root. */
function cwdFor(cloneRoot, relFile) {
  return relFile.startsWith('packages/ctm/') ? path.join(cloneRoot, 'packages/ctm') : cloneRoot;
}

/**
 * Run one test file with the pinned node + TAP reporter. Returns {tests, loadError, exitCode}.
 * `loadError` is true when the file produced zero test points or timed out; a timeout reports
 * exitCode null.
 */
function runTestFile({ cwd, file, env, nodeBin, timeoutMs = DEFAULT_TIMEOUT_MS, spawn } = {}) {
  const bin = nodeBin || defaultNodeBin();
  const spawnFn = spawn || spawnSync;
  // Drop NODE_TEST_CONTEXT: when the grader itself runs under `node --test`, the child would
  // otherwise inherit it and node's runner would refuse to run ("called recursively") — producing
  // zero test points and a false load error. Caller overrides still win.
  const finalEnv = { ...process.env, CI: '1' };
  delete finalEnv.NODE_TEST_CONTEXT;
  Object.assign(finalEnv, env || {});
  if (!finalEnv.HOME) finalEnv.HOME = tempHome();

  const res = spawnFn(bin, ['--test', '--test-reporter=tap', file], {
    cwd,
    env: finalEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });

  const timedOut = !!(res.error && res.error.code === 'ETIMEDOUT');
  if (timedOut) return { tests: [], loadError: true, exitCode: null };

  const output = `${res.stdout || ''}\n${res.stderr || ''}`;
  const all = parseTap(output);
  const exitCode = Number.isInteger(res.status) ? res.status : res.signal ? null : 1;

  // A file that fails to LOAD (syntax error, a throw before any test) makes node emit one synthetic
  // point named after the file itself (as passed on the command line, so the full path here). Drop
  // it so it is not mistaken for a real test, and report a load error instead.
  const fileNames = new Set([file, path.basename(file)]);
  const tests = exitCode === 0 ? all : all.filter((t) => !fileNames.has(t.name));
  const loadError = tests.length === 0;
  return { tests, loadError, exitCode };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** The ok/fail state of `name` within one run (a load error or an absent name counts as a failure). */
function stateFor(run, name) {
  if (!run || run.loadError) return false;
  const t = run.tests.find((x) => x.name === name);
  return t ? t.ok : false;
}

/** The diagnostics of `name`'s first FAILING run in `runs`, or null. */
function diagnosticsForRuns(runs, name) {
  for (const run of runs) {
    if (!run || run.loadError) continue;
    const test = run.tests.find((entry) => entry.name === name);
    if (test && !test.ok && test.diagnostics) return test.diagnostics;
  }
  return null;
}

function runFileIn(cloneRoot, relFile, runFn, extra) {
  return runFn({ cwd: cwdFor(cloneRoot, relFile), file: path.join(cloneRoot, relFile), ...extra });
}

/**
 * Build the hidden grader bundle for `task` in `workDir`: a base clone carrying ONLY the landed
 * test files (against base's source) and a fix clone carrying the lane's full content. Each landed
 * test file is run `runs` times in each; a test is f2p when it fails in every base run and passes in
 * every fix run, p2p when it passes in every run of both.
 */
function buildGrader({ task, repoRoot, workDir, runs = 3, runTestFile: runFn = runTestFile, git = defaultGit, nodeBin, depsSourceRoot = repoRoot }) {
  fs.mkdirSync(workDir, { recursive: true });
  const mirrorRoot = path.join(workDir, 'mirrors');

  const mirror = ensurePastMirror({ repoRoot, base: task.base, mirrorRoot, git });
  const baseClone = path.join(workDir, 'base');
  const fixClone = path.join(workDir, 'fix');
  fs.rmSync(baseClone, { recursive: true, force: true });
  fs.rmSync(fixClone, { recursive: true, force: true });
  createReplayClone({ mirror, base: task.base, dest: baseClone, git });
  createReplayClone({ mirror, base: task.base, dest: fixClone, git });

  if (depsSourceRoot) {
    prepareCloneEnv({ clone: baseClone, depsSourceRoot, git });
    prepareCloneEnv({ clone: fixClone, depsSourceRoot, git });
  }

  const filesDir = path.join(workDir, 'files');
  fs.rmSync(filesDir, { recursive: true, force: true });

  // Landed test files: write laneTip's blob into the base clone and remember its sha256.
  const fileHashes = {};
  const testFiles = [...task.testFiles];
  for (const rel of testFiles) {
    let content;
    try {
      content = git(['show', `${task.laneTip}:${rel}`], { cwd: repoRoot });
    } catch (e) {
      // A test file that is not in laneTip (e.g. deleted) is skipped.
      continue;
    }
    const dest = path.join(baseClone, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    const filesPath = path.join(filesDir, rel);
    fs.mkdirSync(path.dirname(filesPath), { recursive: true });
    fs.writeFileSync(filesPath, content);
    fileHashes[rel] = sha256(content);
  }

  // The fix clone gets the lane's full content via a patch applied from the source repo.
  const patchFile = path.join(workDir, 'lane.patch');
  const patch = git(['diff', '--no-color', task.base, task.laneTip], { cwd: repoRoot });
  fs.writeFileSync(patchFile, patch);
  git(['apply', '--whitespace=nowarn', patchFile], { cwd: fixClone });

  // Run every landed test file `runs` times in each clone.
  const landed = Object.keys(fileHashes);
  const baseRuns = {};
  const fixRuns = {};
  for (const rel of landed) {
    baseRuns[rel] = [];
    fixRuns[rel] = [];
    for (let i = 0; i < runs; i++) {
      baseRuns[rel].push(runFileIn(baseClone, rel, runFn, { nodeBin }));
      fixRuns[rel].push(runFileIn(fixClone, rel, runFn, { nodeBin }));
    }
  }

  const tests = [];
  const dropped = [];
  for (const rel of landed) {
    const bruns = baseRuns[rel];
    const fruns = fixRuns[rel];
    const baseLoadError = bruns.some((r) => r.loadError);
    const names = new Set();
    for (const r of [...bruns, ...fruns]) for (const t of r.tests) names.add(t.name);

    for (const name of names) {
      const b = bruns.map((r) => stateFor(r, name));
      const f = fruns.map((r) => stateFor(r, name));
      const bAllPass = b.every(Boolean);
      const bAllFail = b.every((x) => !x);
      const fAllPass = f.every(Boolean);
      const fAllFail = f.every((x) => !x);

      if (bAllFail && fAllPass) {
        tests.push({
          file: rel,
          name,
          kind: 'f2p',
          loadFailAtBase: baseLoadError,
          // The base run's failing assertion text travels with the test.
          diagnostics: diagnosticsForRuns(bruns, name),
        });
      } else if (bAllPass && fAllPass) {
        tests.push({ file: rel, name, kind: 'p2p', loadFailAtBase: false, diagnostics: null });
      } else {
        let reason;
        if (!bAllPass && !bAllFail) reason = 'flaky_base';
        else if (!fAllPass && !fAllFail) reason = 'flaky_fix';
        else reason = 'fails_at_fix';
        dropped.push({ file: rel, name, reason });
      }
    }
  }

  const valid = tests.some((t) => t.kind === 'f2p');
  // The inputs an oracle-gap literal must be absent from, and the base commit the
  // grader's own clone is taken at, so `gradeHead` can classify a failure without the task object.
  const inputs = {
    taskText: task.scopeMd == null ? '' : String(task.scopeMd),
    brief: renderArmBrief(task),
    doneCriteria: Array.isArray(task.doneCriteria) ? task.doneCriteria.join('\n') : String(task.doneCriteria || ''),
  };
  // Each f2p test's prepare-time class, from the base run's diagnostics and the repository
  // at the base commit. `gradeHead` re-derives it from the ARM's own failing run when one was
  // observed, and falls back to this one when the arm could not even load the file.
  const grepBaseAtPrepare = baseRepoTester({ repoRoot, baseCommit: task.base });
  for (const t of tests) {
    if (t.kind !== 'f2p') continue;
    t.failureClass = classifyFailure({ diagnostics: t.diagnostics, inputs, grepBase: grepBaseAtPrepare });
  }
  return { taskId: task.taskId, base: task.base, inputs, tests, files: fileHashes, dir: workDir, valid, dropped };
}

/**
 * Grade an arm's `head` against the bundle: a detached worktree of `head` taken from the arm's
 * (past-only) clone, the bundle's canonical files copied over it (reset rule), then each bundle
 * test file run once; a file with any f2p/p2p failure is rerun once and the second result is used.
 * The scratch checkout is always removed.
 */
function gradeHead({
  bundle,
  clone,
  head,
  workDir,
  runTestFile: runFn = runTestFile,
  git = defaultGit,
  nodeBin,
  depsSourceRoot = null,
  inputs = null,
  grepBase = null,
}) {
  const sha = git(['-C', clone, 'rev-parse', head], { cwd: clone }).trim();
  fs.mkdirSync(workDir, { recursive: true });
  const dest = path.join(workDir, sha.slice(0, 12));
  fs.rmSync(dest, { recursive: true, force: true });
  git(['-C', clone, 'worktree', 'add', '--detach', dest, sha], { cwd: clone });

  const reruns = [];
  const used = new Map(); // file -> run result
  try {
    for (const rel of Object.keys(bundle.files)) {
      const src = path.join(bundle.dir, 'files', rel);
      const dst = path.join(dest, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    if (depsSourceRoot) prepareCloneEnv({ clone: dest, depsSourceRoot, git });

    const byFile = new Map();
    for (const t of bundle.tests) {
      if (!byFile.has(t.file)) byFile.set(t.file, []);
      byFile.get(t.file).push(t);
    }

    for (const rel of Object.keys(bundle.files)) {
      const first = runFileIn(dest, rel, runFn, { nodeBin });
      const expected = byFile.get(rel) || [];
      const anyFail = expected.some((t) => !stateFor(first, t.name));
      let result = first;
      if (anyFail) {
        result = runFileIn(dest, rel, runFn, { nodeBin });
        reruns.push(rel);
      }
      used.set(rel, result);
    }
  } finally {
    try {
      git(['-C', clone, 'worktree', 'remove', '--force', dest], { cwd: clone });
    } catch (e) {
      /* expected: the scratch worktree may already have been removed */
    }
    fs.rmSync(dest, { recursive: true, force: true });
  }

  // The classification inputs come from the bundle unless the caller overrides them; the
  // base-commit grep reads THIS arm's clone at the bundle's base commit.
  const classifyInputs = inputs || bundle.inputs || {};
  const grepBaseFn = grepBase || baseRepoTester({ repoRoot: clone, baseCommit: bundle.base });

  const evalKind = (kind) => {
    let pass = 0;
    const failed = [];
    const failures = [];
    for (const t of bundle.tests) {
      if (t.kind !== kind) continue;
      const r = used.get(t.file);
      if (stateFor(r, t.name)) {
        pass++;
        continue;
      }
      const observed = r && !r.loadError ? r.tests.find((entry) => entry.name === t.name) : null;
      const diagnostics = (observed && observed.diagnostics) || t.diagnostics || null;
      failed.push(t.name);
      failures.push({
        name: t.name,
        file: t.file,
        // The arm's own failing assertion is the evidence; the bundle's prepare-time class covers a
        // failure with no diagnostics at all (a file that never loaded).
        failureClass: diagnostics
          ? classifyFailure({ diagnostics, inputs: classifyInputs, grepBase: grepBaseFn })
          : (t.failureClass || classifyFailure({ diagnostics: null, inputs: classifyInputs, grepBase: grepBaseFn })),
        diagnostics,
      });
    }
    // `failed` stays a plain string[] (other readers pin that shape); `failures` carries the class.
    return { pass, fail: failed.length, failed, failures };
  };

  const f2p = evalKind('f2p');
  const p2p = evalKind('p2p');
  return { resolved: f2p.fail === 0 && p2p.fail === 0, f2p, p2p, rerun: reruns.length > 0, reruns };
}

module.exports = {
  runTestFile,
  buildGrader,
  gradeHead,
  parseTap,
  defaultNodeBin,
  classifyFailure,
  literalForFailure,
  baseRepoTester,
  ORACLE_GAP_CANDIDATE,
  BEHAVIOUR,
  DIAGNOSTICS_MAX_BYTES,
};
