#!/usr/bin/env node
'use strict';
// The EXPORT-LAYOUT proof producer.
//
//   node tools/export-layout-deflake.js --file <tools path> [--file <tools path>...] [--runs N] [--repo <root>]
//                                   [--rev <rev>] [--date <YYYYMMDD>] [--cli <path>] [--batch]
//                                   [--timeout-ms <n>] [--help]
//
// BATCH MODE (`--batch`, opt-in; default behaviour unchanged). Proving 56 files one at a time is 168
// export builds; the phase CLI already names MANY files in one invocation (`--only-named --file f1
// --file f2 ...`) and judges each of them in its one `--json`
// object (`ran`/`failures`/`skipped`). With `--batch`, each attempt makes ONE such invocation naming
// every file still being proved, then judges EACH file from that one JSON with the SAME `judgeRun`, and
// writes each file's own proof log and receipt in exactly the format the single-file path writes. So a
// batch of N files costs ONE export build per attempt, not N.
//
// TIMEOUT PER INVOCATION (`--timeout-ms <n>`, positive integer). One child invocation exports the tree,
// `npm ci --offline`s it and runs the named file(s); `DEFAULT_TIMEOUT_MS` (30 min) is the single-file
// ceiling. A batch's ONE invocation exports ONCE but runs EVERY still-pending file, so a batch of 20+
// files can outlive 30 min: the child would be SIGTERMed and then EVERY file in the batch reads NOT RUN,
// so the batch silently proves nothing. In batch mode, `--timeout-ms` defaults per attempt to
// `DEFAULT_TIMEOUT_MS * max(1, ceil(active / BATCH_FILES_PER_TIMEOUT))` (`BATCH_FILES_PER_TIMEOUT` is a
// CONSERVATIVE 4 files per 30 min), capped at `BATCH_TIMEOUT_CAP_MS` (6 h); the timeout actually used is
// named on stderr once per attempt. `--timeout-ms` overrides both paths.
//
// A quarantine release of an OSS-routed test file must carry an export-layout green proof beside the
// tools-layout one, because the export renames directories and re-spells paths, so the same test can
// pass in this layout and fail in the exported memda-oss one: a tools-layout-only log proves nothing
// about the export. `tools/quarantine-release-guard.js` is the rule that demands the proof; this is
// the one tool that writes it.
//
// It runs the `export-layout` phase's OWN CLI `--runs` times
// (default 3) and writes a campaign log in `tools/deflake.sh`'s own shape:
//
//   META: export-layout; runs=3; rev=HEAD
//   SOURCE: {"phase":"export-layout","selectedFile":"tests-integration/x.test.js","repo":"...","rev":"HEAD"}
//   === run 1/3: PASS (2026-11-30T12:00:00.000Z, exit 0, 12.3s) ===
//   === run 2/3: NOT RUN (inconclusive (exit 3); 2026-11-30T12:00:20.000Z, exit 3, 12.1s) ===
//   ...
//   TALLY: 2/3 passed, 0/3 failed, 1 not run
//
// THE VERDICT IS THE NAMED FILE'S OWN, NEVER THE CLI's EXIT CODE. The phase's CLI unions `--file` with
// every non-expired row of its per-destination ledger, so its exit code says nothing about this file: it
// can exit 0 while the named file was never run (every selected entry `not carried by the export`), and
// it can exit 1 for a failure in an unrelated file. Each run is therefore judged from the CLI's `--json`
// object (`ran` / `failures` / `skipped`) by `judgeRun`: PASS only when the named file is in `ran`, is
// not in `failures`, and the run was neither skipped nor inconclusive. A non-zero exit caused only by
// OTHER files still PASSES, with the count recorded in the run line; a FAIL line carries the short reason
// (`failed`; or, when there is no JSON at all, the CAUSE -- `maxBuffer overflow (<n>)`,
// `timeout (signal SIGTERM)`, `killed by <signal>`, `spawn error <code>`, else `no json (exit N)`) and a
// NOT RUN line carries its own (`not run` / `inconclusive (exit 3)`).
//
// The producer runs its child with `--only-named` (the phase CLI's single-file mode), so the phase skips
// its per-destination quarantine UNION and runs ONLY the file named by `--file`: a single-file proof is
// not silently widened to every unexpired ledger row (the incident this flag fixes: a proof of one file
// ran six entries, two of them tests-e2e whose ~1860 s per-entry hang guard outlives this producer's
// 1800 s per-run timeout, so the child was SIGTERMed with no output).
//
// Every non-passing run's raw stdout+stderr is written, neutralized, to `<stem>-export-<date>.run<i>.stderr.log`
// beside the proof log (the proof log's own format is fixed -- the release guard scans it -- so the raw
// bytes go in a sibling file) and its path is named on THIS command's stderr.
//
// AN ATTEMPT THAT NEVER STARTED A TEST IS NOT A FAILURE. Under host load the phase's
// exit 3 (`SKIP_EXIT_CODE`) -- a broker admission expiry, an offline cache miss, a vanished export root
// -- is "this judged nothing", and so is a `not run` selection. That is NOT RUN: it is never counted in
// `passed` or `failed`, it can never become a PASS, and the campaign RETRIES it (up to `--retry-budget`
// extra attempts, `DEFAULT_RETRY_BUDGET` by default) so the campaign still aims for `--runs` JUDGED
// attempts. An all-NOT-RUN campaign (or one whose budget ran out with fewer than `--runs` judged) writes
// no receipt and exits non-zero -- "no receipt", never a release. A real `failed` is never retried and
// still counts against the campaign.
//
// The log goes beside the ledger whose row is being released -- `<project>/tests/.deflake/
// <file-stem>-export-<YYYYMMDD>.log`, the same relative place `tools/deflake.sh` keeps the tools log (the
// project directory comes from this tree's own layout table, `tools/lib-repo-layout.js`, never a literal).
// The `not run` TALLY field is appended ONLY when non-zero and WITHOUT a denominator (`, k not run`),
// so a campaign with no not-run attempt is byte-for-byte the earlier log, and a not-run count that a
// retry pushed above `runs` is never misread as a share of the JUDGED target.
//
// Exit 0 when every JUDGED run PASSED the named file, 1 otherwise (the NOT RUN / FAIL run line is still
// written, so a human sees which run went red or never started), 2 on a usage error.
//
// Raw run output is deliberately NOT written into the proof log: the log is the release fence's evidence
// and its format is fixed (the guard scans it), so a failing run's stdout/stderr goes to THIS command's
// stderr instead.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { owningDirectory, layoutFor } = require('./lib-repo-layout');
// The ONE evidence-log neutralizer. A proof log is LOCAL, gitignored scratch (never committed); the
// `quarantine.json` cites the settled run by content hash, so the log goes through the same writer
// `tools/deflake.sh` routes its own log through, with the same two roots (`--in-place "$ROOT"
// "${TMPDIR:-/tmp}"` -> the repo root and this platform's temp root).
const { neutralizeLog, defaultOptions } = require('./deflake-log-sanitize');
// The whole-file pass receipt writer. An all-pass export campaign
// writes a `layout: 'export'` receipt (beside the tools-layout one `tools/deflake.sh` writes) into the
// machine evidence store, and the release commit carries it as a `Whole-File-Pass-Receipt:` trailer --
// one proof format with two readers.
const { writeReceipt, blobAt, defaultRun: gitRun } = require('./whole-file-pass-receipt');

const PHASE = 'export-layout';
const DEFAULT_RUNS = 3;
// How many EXTRA attempts a campaign may spend replacing a not-run attempt, so the
// campaign still reaches `--runs` JUDGED attempts when the host's admission expires mid-campaign. The
// cap is `runs + retryBudget` physical attempts; a not-run attempt never counts as a failure, so this is
// the only way a campaign can take longer than `--runs`. `--retry-budget` overrides it.
const DEFAULT_RETRY_BUDGET = 2;
// One run of the phase exports the tree, `npm ci --offline`s it and runs the file; 30 min is a generous
// ceiling that still stops a hung child rather than hanging the producer forever.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
// Batch mode's ONE invocation runs EVERY still-pending file inside a single export-build. This ratio is
// a CONSERVATIVE default: `DEFAULT_TIMEOUT_MS` covers this many files per invocation, so 4 files get 30
// min, 9 files 90 min, 60 files 6 h (the cap below). `--timeout-ms` overrides it exactly.
const BATCH_FILES_PER_TIMEOUT = 4;
// The batch auto-timeout's ceiling: past 6 h a hung invocation is worth giving up on rather than letting
// one batch run pin a slot for the rest of the day. `--timeout-ms` overrides it.
const BATCH_TIMEOUT_CAP_MS = 6 * 60 * 60 * 1000;
// The child's captured stdout/stderr cap (bytes). The phase prints its human lines AND its `--json`
// object on stdout; its stderr carries the selection notices and the per-entry progress lines. A failing
// entry's `--json` `failures[].evidence[].records[].message` is ONE TAP `error:` line read with no cap
// (tools/tap-failure-text.js#tapRowErrorMessage), so the theoretical worst case is unbounded; the constant
// is sized from a measured realistic worst case instead.
//
// A measured worst case: the phase's full `--json` object for a whole quarantine union is a large
// block of stdout, far larger than its human-readable lines, while the per-entry progress stderr is
// small. stdout dominates. 64 MiB leaves ample headroom, and matches this repo's own git-read cap
// (tools/check-isolated-split-move.js `64 * 1024 * 1024`). spawnSync's maxBuffer is per-stream.
const CHILD_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
// The phase CLI's "could not judge" exit code (`SKIP_EXIT_CODE` in the phase's own runner): a
// cache-miss skip, a runner admission refusal, or a vanished export root. It is never a pass.
const SKIP_EXIT_CODE = 3;
// The phase's own CLI, DERIVED from the phase id -- `<phase dir>/<phase>-tests.js` beside this file in
// the repo-root script directory -- rather than spelling a path into the export pipeline, which a tree
// that ships without the pipeline simply does not carry (there the default child is absent, and `--cli`
// names another). Overridable with `--cli`/`runCampaign({cli})` so tests can drive a fake child.
const DEFAULT_CLI = path.join(__dirname, PHASE.split('-')[0], `${PHASE}-tests.js`);
const USAGE = 'usage: node tools/export-layout-deflake.js --file <tools path> [--file <tools path>...] '
  + `[--runs N=${DEFAULT_RUNS}] [--retry-budget K=${DEFAULT_RETRY_BUDGET}] [--repo <root>] [--rev <rev>=HEAD] `
  + '[--date <YYYYMMDD>] [--cli <path>] [--batch] [--timeout-ms <n>] [--help]';
// The producer's own label, derived from this file's location (never a literal): `tools...` in tools,
// `tools/...` in the OSS export. It is the receipt's `producer` field and holds no absolute path.
const PRODUCER_LABEL = path.relative(path.resolve(__dirname, '..'), __filename).split(path.sep).join('/');

// The 40-hex commit `rev` names, or the literal `rev` when this tree cannot answer (a non-git fixture
// root, a bare `HEAD`). Only a real 40-hex commit earns a receipt, because the fence reads a receipt that
// names a TREE; the proof log itself keeps whatever this returns, so its format is unchanged either way.
function resolveRev(root, rev) {
  if (typeof rev === 'string' && /^[0-9a-f]{40}$/.test(rev)) return rev;
  const top = spawnSync('git', ['--no-optional-locks', '-C', String(root), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const toplevel = top.status === 0 ? String(top.stdout || '').trim() : '';
  // `root` is the repo root by contract (`logPathFor` assumes it); a subdirectory of some outer repo is
  // NOT this proof's tree, so the resolution is refused rather than silently borrowed.
  if (!toplevel || path.resolve(toplevel) !== path.resolve(String(root))) return rev;
  const sha = spawnSync('git', ['--no-optional-locks', '-C', String(root), 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const out = sha.status === 0 ? String(sha.stdout || '').trim() : '';
  return /^[0-9a-f]{40}$/.test(out) ? out : rev;
}

function parseArgs(argv) {
  const o = { files: [], runs: DEFAULT_RUNS, retryBudget: DEFAULT_RETRY_BUDGET, repo: process.cwd(), rev: 'HEAD', date: null, cli: DEFAULT_CLI, batch: false, timeoutMs: null, help: false, error: null };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (typeof v !== 'string' || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === '--file') { o.files.push(value(i, arg)); i += 1; } else if (arg === '--runs') {
        const n = Number(value(i, arg)); i += 1;
        if (!Number.isSafeInteger(n) || n < 1) throw new Error('--runs must be a positive integer');
        o.runs = n;
      } else if (arg === '--retry-budget') {
        // Extra attempts a not-run attempt may consume. Zero is legal (no retry); a negative or
        // non-integer is a usage error, never a silent default.
        const k = Number(value(i, arg)); i += 1;
        if (!Number.isSafeInteger(k) || k < 0) throw new Error('--retry-budget must be a non-negative integer');
        o.retryBudget = k;
      } else if (arg === '--repo') { o.repo = path.resolve(value(i, arg)); i += 1; } else if (arg === '--rev') { o.rev = value(i, arg); i += 1; } else if (arg === '--date') {
        const d = value(i, arg); i += 1;
        if (!/^\d{8}$/.test(d)) throw new Error('--date must be YYYYMMDD');
        o.date = d;
      } else if (arg === '--cli') { o.cli = path.resolve(value(i, arg)); i += 1;
      } else if (arg === '--timeout-ms') {
        // The per-invocation child timeout, in ms. Positive integer only: 0 or a non-integer is a usage
        // error, never a silent default (a 0 ms timeout would SIGTERM every child before it ran).
        const ms = Number(value(i, arg)); i += 1;
        if (!Number.isSafeInteger(ms) || ms < 1) throw new Error('--timeout-ms must be a positive integer');
        o.timeoutMs = ms;
      } else if (arg === '--batch') { o.batch = true;
      } else if (arg === '--help' || arg === '-h') { o.help = true;
      } else throw new Error(`unknown argument: ${arg}`);
    }
  } catch (error) {
    o.error = error.message;
  }
  if (!o.error && !o.help && !o.files.length) o.error = '--file is required';
  return o;
}

// The `<rev>`/`<tools>`/`<dest>` spellings of one path compared on equal footing: a leading `./` is
// noise, everything else is compared verbatim (the tools and destination spellings of the same file
// differ by design, so each is matched on its own).
function normalizeRelPath(p) {
  const s = String(p === undefined || p === null ? '' : p);
  return s.startsWith('./') ? s.slice(2) : s;
}

// Whether one `ran`/`failures` entry names `file`: its TOOLS spelling (`entry.tools`) or its
// DESTINATION spelling (`entry.mapped`, the export transform's rewrite) -- the caller may name either.
function namesFile(entry, file) {
  if (!entry || typeof entry !== 'object') return false;
  const want = normalizeRelPath(file);
  if (!want) return false;
  return normalizeRelPath(entry.tools) === want || normalizeRelPath(entry.mapped) === want;
}

// The CLI prints its human lines, then `JSON.stringify(result, null, 2)` on stdout. Pull the object out
// WITHOUT a regex: `JSON.stringify(_, null, 2)` puts the top-level `{` alone on a line, and so does every
// NESTED object's `{` (deeper-indented), so scan the bare-`{` lines and take the tail that parses to the
// result object. Only the top level parses -- a nested `{`'s tail carries its own closing `}` AND the
// rest of the enclosing object, which is never valid JSON on its own. Returns null when no such object is
// present (a usage error, a crash, an empty stdout).
function parseJsonResult(stdout) {
  const lines = String(stdout === undefined || stdout === null ? '' : stdout).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '{') continue;
    let parsed;
    try {
      parsed = JSON.parse(lines.slice(i).join('\n'));
    } catch (error) {
      continue; /* expected: a nested object's `{` is not the result object's own opener */
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.ran)) return parsed;
  }
  return null;
}

// One run's verdict for `file`, from the CLI's parsed `--json` object and its exit code -- NEVER from the
// exit code alone. Three outcomes:
//   * `{ok: true, othersFailed: N}` -- the named file ran and passed (N counts failures that were OTHER
//     files');
//   * `{ok: false, notRun: true, reason}` -- NOTHING about the named file was proved: the phase could not
//     judge (its own exit 3 / `skipped` / a runner entry carrying the skip convention) or the named file
//     was never selected (`not run`). This is never a failure and never a pass; the campaign retries it;
//   * `{ok: false, reason}` -- a judged outcome. A real failure (`failed`), or a phase that crashed
//     with no parseable result at all, whose `reason` NAMES THE CAUSE when the run carried one
//     (`maxBuffer overflow (<n>)`, `timeout (signal <sig>)`, `killed by <sig>`, `spawn error <code>`),
//     falling back to `no json (exit N)`.
//
// `runInfo` (optional) is `defaultRun`'s `{signal, error: {code}, maxBuffer}` -- the termination facts
// that tell a maxBuffer overflow apart from a timeout kill from a spawn error. Overflow, a signal kill
// and a spawn error are FAIL lines, never NOT RUN; only exit 3 (the phase's own "could not judge") stays
// NOT RUN.
function noJsonReason(runInfo, exitCode) {
  const info = runInfo || {};
  const code = info.error && info.error.code;
  if (code === 'ENOBUFS') return `maxBuffer overflow (${info.maxBuffer || CHILD_MAX_BUFFER_BYTES})`;
  if (code === 'ETIMEDOUT') return `timeout (signal ${info.signal || 'SIGTERM'})`;
  if (info.signal) return `killed by ${info.signal}`;
  if (code) return `spawn error ${code}`;
  return `no json (exit ${Number(exitCode)})`;
}

// A no-JSON result whose ONLY fact is its exit code: `noJsonReason`'s own fallback -- no maxBuffer
// overflow, no timeout kill, no signal kill and no spawn error. This is the ONE no-JSON shape that says
// "the child produced nothing to judge" rather than "the child crashed", and it is what a whole-batch
// attempt that starved in setup (a broker admission/slot-wait expiry, an offline cache miss, a vanished
// export root) looks like. `runBatch` reads it for every file in the attempt (see there); signal /
// timeout / overflow / spawn error are NOT this shape and stay FAIL in both paths.
function isPlainNoJson(runInfo) {
  const info = runInfo || {};
  return !(info.error && info.error.code) && !info.signal;
}

function judgeRun(parsed, exitCode, file, runInfo) {
  if (!parsed || typeof parsed !== 'object') {
    // A phase that exited 3 proved nothing about the named file (the admission/cache-miss outcome),
    // so a no-JSON result at exit 3 is NOT RUN rather than a failure. Any other exit with no JSON is a
    // genuine crash and stays a failure, its reason naming whatever the run's termination facts say.
    return Number(exitCode) === SKIP_EXIT_CODE
      ? { ok: false, notRun: true, reason: `inconclusive (exit ${SKIP_EXIT_CODE})` }
      : { ok: false, reason: noJsonReason(runInfo, exitCode) };
  }
  const ran = Array.isArray(parsed.ran) ? parsed.ran : [];
  const failures = Array.isArray(parsed.failures) ? parsed.failures : [];
  const mine = ran.find((entry) => namesFile(entry, file)) || null;
  // The phase as a whole could not judge (a cache-miss skip, a runner admission refusal, a vanished
  // export root -- `skipped` or exit 3), or THIS file's own runner entry returned the skip convention:
  // either way nothing about the named file is proved, and that is NOT RUN, never a failure.
  const mineInconclusive = !!mine && Number(mine.status) === SKIP_EXIT_CODE;
  if (parsed.skipped === true || Number(exitCode) === SKIP_EXIT_CODE || mineInconclusive) {
    return { ok: false, notRun: true, reason: `inconclusive (exit ${SKIP_EXIT_CODE})` };
  }
  if (!mine) return { ok: false, notRun: true, reason: 'not run' };
  if (failures.some((entry) => namesFile(entry, file))) return { ok: false, reason: 'failed' };
  return { ok: true, othersFailed: failures.filter((entry) => !namesFile(entry, file)).length };
}

function stamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

// The proof log's path for `relFile` under `root`: the `.deflake` directory of the project that owns the
// file, from the tree's own layout table (a repo-root file -- `tests/`, `tests-integration/` -- has no
// owning directory and lands at `tests/.deflake`, exactly where `tools/deflake.sh` keeps its log).
function logPathFor(root, relFile, date = stamp()) {
  const dir = owningDirectory(relFile, layoutFor(root));
  const base = String(relFile).split('/').pop();
  const stem = base.endsWith('.test.js') ? base.slice(0, -'.test.js'.length) : base;
  return path.join(root, dir || '', 'tests', '.deflake', `${stem}-export-${date}.log`);
}

// One run of the phase's CLI. Returns `{status, signal, error, stdout, stderr, maxBuffer}`; `status`
// stays NUMERIC for compatibility (a spawn failure or timeout kill reads as 1, never a pass), while the
// termination facts (`signal`, and `error`'s code -- `ENOBUFS` for a maxBuffer overflow, `ETIMEDOUT`
// for the timeout kill, `ENOENT`/... for a spawn error) are returned SEPARATELY so the run line, the
// stderr report and `judgeRun` can name the cause instead of a bare `no json`. `--json` is appended so
// the caller can judge the NAMED file (below); `--only-named` keeps the phase to that one file (it
// otherwise unions in every unexpired quarantine-ledger row); `cli` and `maxBuffer` let a test drive a
// fake child and force an overflow cheaply. `files` (batch mode) names MANY files in the one invocation
// -- the phase CLI accepts repeated `--file` under `--only-named` -- so the argv is `--file f1 --file
// f2 ...`; a single-file call keeps passing `file`, byte-for-byte the argv it always built.
function defaultRun({ root, rev, file, files, cli = DEFAULT_CLI, timeoutMs = DEFAULT_TIMEOUT_MS, maxBuffer = CHILD_MAX_BUFFER_BYTES, execPath = process.execPath }) {
  const named = Array.isArray(files) && files.length ? files : [file];
  const args = [cli, '--repo', root, '--rev', rev, '--only-named'];
  for (const namedFile of named) args.push('--file', namedFile);
  args.push('--json');
  const res = spawnSync(execPath, args, {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: typeof res.status === 'number' ? res.status : 1,
    signal: res.signal || null,
    error: res.error ? { code: res.error.code || null, message: res.error.message || String(res.error) } : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    maxBuffer,
  };
}

function tail(text, count = 20) {
  const rows = String(text || '').trimEnd().split('\n');
  return rows.slice(-count).join('\n');
}

// The campaign state for ONE file: its proof log's header lines, its path, and its counters. Built by
// `runCampaign` (one file) and by `runBatch` (N files judged from one invocation per attempt). The two
// paths share `appendRunLine` and `finishCampaign`, so the run line, the proof log, the raw-output
// evidence file and the receipt are written in exactly ONE place.
function newCampaign(file, { runs, root, date, provenRev }) {
  return {
    file,
    runs,
    root,
    provenRev,
    // The proof log's path is known up front: a non-passing run's raw output is written BESIDE it.
    logPath: logPathFor(root, file, date),
    lines: [
      `META: export-layout; runs=${runs}; rev=${provenRev}`,
      `SOURCE: ${JSON.stringify({ phase: PHASE, selectedFile: file, repo: root, rev: provenRev })}`,
    ],
    passed: 0,
    failed: 0,
    notRun: 0,
    attempts: 0,
    done: false,
  };
}

// Append ONE run's line to `state.lines`, counting the verdict, and -- for a NON-PASSING run (a FAIL or a
// NOT RUN) -- write that run's raw stdout+stderr, neutralized, to `<log>.runK.stderr.log` beside the proof
// log and name it on `out`. `attempt` is THIS file's own attempt number (its `run i/N`); `nowIso`/`seconds`
// are the invocation's timestamp and duration, so every file judged from one batch shares them, exactly as
// the single-file path stamps its own run.
function appendRunLine(state, { attempt, runs, res, runInfo, verdict, out, nowIso, seconds }) {
  const ok = verdict.ok === true;
  const isNotRun = verdict.notRun === true;
  if (ok) state.passed += 1; else if (isNotRun) state.notRun += 1; else state.failed += 1;
  // The termination facts, in the run line's detail (the line's `===` frame and label are unchanged --
  // the release guard scans them) and in the stderr report below.
  const facts = `${runInfo.signal ? `, signal ${runInfo.signal}` : ''}${runInfo.error && runInfo.error.code ? `, error ${runInfo.error.code}` : ''}`;
  const detail = ok
    ? `${nowIso}, exit ${res.status}${facts}, ${seconds}s${verdict.othersFailed ? `, other files failed: ${verdict.othersFailed}` : ''}`
    : `${verdict.reason}; ${nowIso}, exit ${res.status}${facts}, ${seconds}s`;
  // A not-run attempt says NOT RUN, never FAIL -- the run line is the evidence, and a reader must
  // be able to tell "this proved nothing" from "this proved a failure" without guessing.
  const label = ok ? 'PASS' : (isNotRun ? 'NOT RUN' : 'FAIL');
  state.lines.push(`=== run ${attempt}/${runs}: ${label} (${detail}) ===`);
  if (!ok && out && typeof out.write === 'function') {
    // Every non-passing run's raw stdout+stderr is kept BESIDE the proof log (the proof log's own
    // format is fixed -- the guard scans it), neutralized through the same writer, and named here.
    const evidencePath = `${state.logPath.replace(/\.log$/, '')}.run${attempt}.stderr.log`;
    const raw = `${res.stdout || ''}${res.stderr ? `\n${res.stderr}` : ''}`;
    let naming = '';
    try {
      fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
      fs.writeFileSync(evidencePath, neutralizeLog(raw, defaultOptions(state.root, os.tmpdir())));
      naming = `; raw output: ${evidencePath}`;
    } catch (error) {
      // REPORT: evidence that could not be kept must not change the verdict; the code is named in the
      // stderr report and the run line is unaffected.
      naming = `; raw output could not be written (${error && error.code ? error.code : 'error'})`;
    }
    out.write(`[export-layout-deflake] run ${attempt}/${runs} of ${state.file} ${isNotRun ? 'NOT RUN' : 'FAILED'} (${verdict.reason}; exit ${res.status}${facts}${naming})\n${tail(res.stdout)}\n${tail(res.stderr)}\n`);
  }
}

// Close ONE file's campaign: append the TALLY, write the (neutralized) proof log, mint the
// `layout: 'export'` receipt when `runs` JUDGED passes were earned against a real 40-hex commit, and
// return the result object `runCampaign`/`runBatch` hand back. The proof log is written NEUTRAL: the
// finished text passes through `neutralizeLog` with the same two roots `tools/deflake.sh` hands its own
// sanitizer (the repo root, and this platform's temp root), so the writer's home directory, host name,
// login name or a policy term never lands in the local evidence log. Neutralizing the FINISHED text (not
// each field) is deliberate: a field added later is covered without a second edit here.
function finishCampaign(state) {
  // `not run` is appended ONLY when non-zero, so a campaign with no not-run attempt keeps the exact
  // pre-existing TALLY bytes (and `failed` counts JUDGED failures only -- never a not-run attempt). Its
  // count is PHYSICAL not-run attempts, so it can exceed `runs`: a not-run attempt that a retry
  // replaced is still one attempt that proved nothing, and a mixed campaign must say so. It is
  // therefore printed WITHOUT a denominator (`, k not run`) -- `k/N` would read as a share of the
  // JUDGED target and hide that k can be larger than N.
  state.lines.push(`TALLY: ${state.passed}/${state.runs} passed, ${state.failed}/${state.runs} failed${state.notRun ? `, ${state.notRun} not run` : ''}`);
  const text = neutralizeLog(`${state.lines.join('\n')}\n`, defaultOptions(state.root, os.tmpdir()));
  fs.mkdirSync(path.dirname(state.logPath), { recursive: true });
  fs.writeFileSync(state.logPath, text);
  // An all-pass campaign writes the `layout: 'export'` receipt
  // into the LOCAL machine evidence store (`${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/
  // deflake-evidence/receipts/`, never the repo tree) -- only for a real 40-hex commit (a fixture root
  // that cannot resolve `rev` gets none). The fence then reads the same JSON from the release commit
  // MESSAGE (`Whole-File-Pass-Receipt:` trailer), which the release carries. A write failure throws to
  // the caller, exactly as the log write above does: the caller decided to run.
  let receipt = { written: false, reason: 'unresolved_rev' };
  // Unchanged gate -- only N JUDGED passes earn a receipt. `passed === runs` already refuses a
  // campaign with a not-run attempt that never became a pass, and `failed` is 0 whenever it holds.
  if (state.passed === state.runs && /^[0-9a-f]{40}$/.test(state.provenRev)) {
    receipt = writeReceipt({
      file: state.file, layout: 'export', sha: state.provenRev,
      testBlob: blobAt(gitRun, state.root, state.provenRev, state.file) || '',
      runs: state.runs, passed: state.passed, failed: state.failed, producer: PRODUCER_LABEL,
    });
  }
  return {
    file: state.file, logPath: state.logPath, runs: state.runs, passed: state.passed, failed: state.failed,
    notRun: state.notRun, status: state.passed === state.runs ? 0 : 1, receipt,
    lines: text.replace(/\n$/, '').split('\n'),
  };
}

// The per-file retry allowance: `runs` JUDGED attempts plus at most `retryBudget` retries, so a
// campaign's physical attempts are capped at `runs + attemptBudget(...)`. A negative or non-integer
// budget is treated as 0 (never a silent extra retry).
function attemptBudget(retryBudget) {
  return Number.isSafeInteger(retryBudget) && retryBudget > 0 ? retryBudget : 0;
}

// The per-invocation timeout batch mode uses when `--timeout-ms` is NOT given: `DEFAULT_TIMEOUT_MS`
// covers `BATCH_FILES_PER_TIMEOUT` files, so `count` files get that many times the base, capped at
// `BATCH_TIMEOUT_CAP_MS`. A count of 0 or 1 keeps `DEFAULT_TIMEOUT_MS` (`Math.max(1, ...)`). This is a
// CONSERVATIVE default, not a measurement per file; `--timeout-ms` overrides it exactly.
function batchTimeoutMs(count) {
  const n = Number.isSafeInteger(count) && count > 0 ? count : 1;
  return Math.min(BATCH_TIMEOUT_CAP_MS, DEFAULT_TIMEOUT_MS * Math.max(1, Math.ceil(n / BATCH_FILES_PER_TIMEOUT)));
}

/**
 * Run the campaign for ONE tools file and write its proof log. `run` is injectable (tests drive the
 * format and the failure path with a fake); `out` receives a failing run's raw output.
 *
 * @returns {{file: string, logPath: string, runs: number, passed: number, failed: number, notRun: number,
 *            status: number, receipt: {written: boolean, path?: string, reason?: string, trailer?: string}, lines: string[]}}
 */
function runCampaign({ file, runs = DEFAULT_RUNS, retryBudget = DEFAULT_RETRY_BUDGET, root = process.cwd(), rev = 'HEAD', date = stamp(), cli = DEFAULT_CLI, run = defaultRun, out = process.stderr, resolve = resolveRev, maxBuffer = CHILD_MAX_BUFFER_BYTES, execPath, timeoutMs = null } = {}) {
  if (!file) throw new Error('runCampaign: --file is required');
  // resolve `rev` to the commit it names, so an all-pass campaign can mint a receipt
  // that names the exact TREE it proved. A tree that cannot answer keeps the literal (the log format is
  // unchanged; no receipt is written then).
  const provenRev = resolve(root, rev);
  const state = newCampaign(file, { runs, root, date, provenRev });
  // The single-file path's per-invocation timeout: an explicit `--timeout-ms` wins, else
  // `DEFAULT_TIMEOUT_MS` (one file per child, exactly the pre-batch ceiling).
  const perRunTimeoutMs = timeoutMs == null ? DEFAULT_TIMEOUT_MS : timeoutMs;
  // The campaign aims for `runs` JUDGED attempts. A not-run attempt is retried, so the loop is
  // bounded by `runs + retryBudget` physical attempts and stops as soon as `runs` attempts were judged
  // (a judged FAIL counts, exactly as before -- a failure is never retried).
  const budget = attemptBudget(retryBudget);
  for (let attempt = 1; attempt <= runs + budget && state.passed + state.failed < runs; attempt += 1) {
    const started = Date.now();
    const res = run({ root, rev: provenRev, file, cli, attempt, maxBuffer, execPath, timeoutMs: perRunTimeoutMs }) || { status: 1 };
    // The verdict is the NAMED file's own (`judgeRun`); the CLI's exit code is only the phase's, which
    // unions `--file` with its ledger's rows and can go non-zero for an unrelated file. The run's
    // termination facts (signal, spawn error code, the maxBuffer the child ran under) are handed in so a
    // no-JSON result names its CAUSE instead of a bare `no json`.
    const runInfo = { signal: res.signal || null, error: res.error || null, maxBuffer: res.maxBuffer || maxBuffer };
    const verdict = judgeRun(parseJsonResult(res.stdout), res.status, file, runInfo);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    appendRunLine(state, { attempt, runs, res, runInfo, verdict, out, nowIso: new Date().toISOString(), seconds });
  }
  return finishCampaign(state);
}

/**
 * Run the campaign for N tools files with ONE CLI invocation per attempt. Like `runCampaign`, `run` is
 * injectable (tests drive a fake child) and `out` receives a non-passing run's raw output.
 *
 * Each attempt names every file STILL BEING PROVED (`--only-named --file f1 --file f2 ... --json`), then
 * judges EACH file from that one JSON object with the SAME `judgeRun`, writing each file's own proof log
 * and receipt in exactly the format the single-file path writes. Per-file verdicts are INDEPENDENT: file
 * A failing never makes file B fail (`judgeRun` passes a file when only OTHER files failed, and the
 * `other files failed: k` detail is kept).
 *
 * A file stops being named once it is DONE:
 *   * a judged FAIL -- final, never retried (a real failure is decided);
 *   * `runs` judged PASSes -- its receipt is minted (with a real 40-hex commit) exactly as `runCampaign`
 *     requires;
 *   * its own attempt budget (`runs + retryBudget`) is spent -- it cannot reach `runs` passes, no receipt.
 * Every pending file is named on every attempt, so a WHOLE-INVOCATION not-run (exit 3 / `skipped`, no
 * parseable JSON) is NOT RUN for every file in it and advances each pending file by exactly one attempt
 * (one retry apiece, from the shared attempt event); a file ABSENT from `ran` is NOT RUN for that file
 * only and is retried on the next attempt, within its own budget, the others unaffected. A whole
 * invocation that produced NO parseable JSON and NO termination fact (`isPlainNoJson` -- the child
 * exited with a code but printed nothing judgeable, e.g. it starved in the phase's setup) is the SAME
 * whole-invocation NOT RUN, with the reason `<no json (exit N)>, whole batch`; a signal kill, a
 * timeout, a maxBuffer overflow and a spawn error stay FAIL.
 *
 * TIMEOUT: one attempt is ONE child invocation that runs every still-pending file, so an explicit
 * `timeoutMs` is used unchanged; without one, EACH attempt gets `batchTimeoutMs(active.length)` and the
 * timeout actually used is named on `out` once per attempt (a 20+ file batch would otherwise outlive the
 * single-file 30 min ceiling, be SIGTERMed, and read NOT RUN for every file -- proving nothing).
 *
 * @returns {{files: Array<{file: string, logPath: string, runs: number, passed: number, failed: number,
 *            notRun: number, status: number, receipt: {written: boolean, path?: string, reason?: string, trailer?: string},
 *            lines: string[]}>}}
 */
function runBatch(files, { runs = DEFAULT_RUNS, retryBudget = DEFAULT_RETRY_BUDGET, root = process.cwd(), rev = 'HEAD', date = stamp(), cli = DEFAULT_CLI, run = defaultRun, out = process.stderr, resolve = resolveRev, maxBuffer = CHILD_MAX_BUFFER_BYTES, execPath, timeoutMs = null } = {}) {
  if (!Array.isArray(files) || !files.length) throw new Error('runBatch: --file is required');
  const provenRev = resolve(root, rev);
  const budget = attemptBudget(retryBudget);
  const maxAttempts = runs + budget;
  const states = files.map((file) => newCampaign(file, { runs, root, date, provenRev }));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const active = states.filter((state) => !state.done);
    if (!active.length) break;
    // An explicit `--timeout-ms` is used unchanged; otherwise the batch size picks a conservative ceiling
    // so the ONE invocation runs the WHOLE active set rather than being killed at the single-file 30 min.
    const perRunTimeoutMs = timeoutMs == null ? batchTimeoutMs(active.length) : timeoutMs;
    if (out && typeof out.write === 'function') {
      // Name the timeout each attempt runs under, once per attempt (the shared run line's per-file detail
      // does not carry it, and a reader must be able to tell a generous batch ceiling from the default).
      out.write(`[export-layout-deflake] batch attempt ${attempt}/${maxAttempts}: ${active.length} file(s), timeout ${perRunTimeoutMs}ms\n`);
    }
    const started = Date.now();
    const res = run({ root, rev: provenRev, files: active.map((state) => state.file), cli, attempt, maxBuffer, execPath, timeoutMs: perRunTimeoutMs }) || { status: 1 };
    const runInfo = { signal: res.signal || null, error: res.error || null, maxBuffer: res.maxBuffer || maxBuffer };
    const parsed = parseJsonResult(res.stdout);
    // A WHOLE-invocation result with NO parseable JSON and no crash proved NOTHING about any file it
    // named: the phase never got to judge one. Judge every pending file NOT RUN for this attempt -- so
    // each is retried inside its OWN attempt budget (`state.attempts`, below) -- instead of FAIL, which
    // dropped the whole batch although nothing about any file was decided. NOT RUN can never earn a
    // receipt, so this cannot release anything falsely. A signal kill, a timeout, a maxBuffer overflow
    // and a spawn error are NOT this shape and stay FAIL; the phase's own exit 3 with no JSON is
    // already NOT RUN with its `inconclusive (exit 3)` reason (judgeRun's rule), so it is left to it.
    const wholeBatchNoJson = !parsed && Number(res.status) !== SKIP_EXIT_CODE && isPlainNoJson(runInfo);
    const wholeBatchReason = wholeBatchNoJson ? `${noJsonReason(runInfo, res.status)}, whole batch` : null;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const nowIso = new Date().toISOString();
    for (const state of active) {
      state.attempts += 1;
      const verdict = wholeBatchNoJson
        ? { ok: false, notRun: true, reason: wholeBatchReason }
        : judgeRun(parsed, res.status, state.file, runInfo);
      appendRunLine(state, { attempt: state.attempts, runs, res, runInfo, verdict, out, nowIso, seconds });
      // DONE, per file: a judged FAIL is final; a PASS counts until `runs` are reached; a NOT RUN keeps
      // the file pending until its own attempt budget is spent.
      if (verdict.ok) state.done = state.passed >= runs;
      else if (verdict.notRun) state.done = state.attempts >= maxAttempts;
      else state.done = true;
    }
  }
  return { files: states.map((state) => finishCampaign(state)) };
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (o.error) {
    process.stderr.write(`[export-layout-deflake] ${o.error}\n${USAGE}\n`);
    return 2;
  }
  // The campaign options every path shares; `--batch` chooses ONE CLI invocation naming all files per
  // attempt (the default stays one file per invocation, unchanged).
  const campaignOptions = { runs: o.runs, retryBudget: o.retryBudget, root: o.repo, rev: o.rev, date: o.date || stamp(), cli: o.cli, timeoutMs: o.timeoutMs };
  const results = o.batch
    ? runBatch(o.files, campaignOptions).files
    : o.files.map((file) => runCampaign({ file, ...campaignOptions }));
  let status = 0;
  for (const result of results) {
    const label = result.status === 0 ? 'PASS' : (result.passed === 0 && result.failed === 0 ? 'NOT RUN' : 'FAIL');
    process.stdout.write(`[export-layout-deflake] ${label} ${result.passed}/${result.runs} ${result.logPath}\n`);
    // The receipt now rides the release commit MESSAGE, so print its exact trailer line
    // for pasting there -- the same line `tools/deflake.sh` echoes for the tools layout. The local log
    // path above is scratch (gitignored); the receipt is the content-addressed proof.
    if (result.receipt && result.receipt.written && result.receipt.trailer) {
      process.stdout.write('[export-layout-deflake] release receipt trailer (paste into the release commit message):\n');
      process.stdout.write(`  ${result.receipt.trailer}\n`);
    }
    if (result.status !== 0) status = 1;
  }
  return status;
}

module.exports = {
  PHASE, DEFAULT_RUNS, DEFAULT_RETRY_BUDGET, SKIP_EXIT_CODE, DEFAULT_CLI, PRODUCER_LABEL,
  CHILD_MAX_BUFFER_BYTES, DEFAULT_TIMEOUT_MS, BATCH_FILES_PER_TIMEOUT, BATCH_TIMEOUT_CAP_MS, batchTimeoutMs,
  parseArgs, stamp, logPathFor, resolveRev, parseJsonResult, judgeRun, noJsonReason, isPlainNoJson, namesFile, defaultRun, runCampaign, runBatch, main,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
