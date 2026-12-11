'use strict';
// (external guard at merge-first admission): an admission may be required to ask an EXTERNAL guard
// — a tool this repository does not ship — whether a train may land, BEFORE the CAS, instead of landing
// it and letting the publish/post-merge side notice.
//
// WHY IT IS HERE. merge-first admission lands a merged train with NO gate run for the members it admits
// (that is the whole point of the path: ONE lint pass + ONE combination test pass instead of a full gate
// per member), and the clean-sync route lands a merge with no gate at all. Neither path runs the guard,
// so a train the guard would refuse could land unexamined. This module is that missing question, asked at
// the same seam `admission-privacy.js` asks its own, and answered the same way.
//
// NOTHING ABOUT THE RULE LIVES HERE. This tree is public: the vocabulary of what a guard refuses (and the
// guard itself) lives in the repository that configures it. What stays here is the GENERIC mechanism —
// discover the tool, run it on each member's own commits, and act on its answer. This module must never
// name what the guard looks for.
//
// DISCOVERY. The guard is named by the landing repository's OWN git config:
//
//   git config --get memda.externalGuard
//
// read from `workdir`, the landing worktree — the same root `admission-privacy.js` treats as the repo
// (it runs `runGitRaw(workdir, …)` and passes `--repo workdir`), and the repository the landing is
// operating on. The value is either a `.js` file (run with `process.execPath`) or an executable
// (run directly). There is no default path and no path into this tree: an unset key means this box has
// no guard configured, which is REPORTED, never silently read as a pass.
//
// THE CONTRACT. One run per member job, on that member's OWN range:
//
//   <guard> range <base> <tip> --root <workdir> --json
//     stdout rows `<locator> <check> <rule>` (never the matched text);
//     --json       the LAST stdout line is
//                  {"verdict":…,"checks":{…},"findings":[{"locator","check","rule","commit"?}],
//                   "notRun":[{"check","reason"}]}.
//     exit 0 clean · 1 refuse · 2 unmeasured · 3 clean but some check NOT RUN
//        (stderr `<guard>: <check> NOT RUN: <reason>`).
//
// The guard is a separate process, so the admission's decision is exactly "what did the guard answer for
// THIS member's range?" — the runner is injected in tests, and the ranges are read from a real repository.
//
//   * exit 1 (refused) — REFUSES the train exactly as a failing admission lint does: the members whose own
//                      commits carry a finding are HELD `gate_failed` through the queue's own
//                      `ejectMembers` writer (the same writer `admission-privacy.js` uses), carrying the
//                      finding rows and a wake paragraph whose `fix:` line tells the author what to do —
//                      never to add an exemption; every other member is requeued UNHARMED (this scan
//                      judged nothing about it).
//   * exit 2 (unmeasured) — NEVER a pass: requeue every member under the counted reason
//                      `external_guard_unmeasured`, bounded by `merge-first-tests.js#INCONCLUSIVE_LIMIT`
//                      exactly as `admission-privacy.js`'s unmeasured path is; at the bound the train is
//                      admitted and the post-merge verifier covers the tip.
//   * exit 3 (not run) — PROCEED, but emit one progress line per not-run check
//                      (`admission: external guard <check> NOT RUN: <reason>`) so a check that did not run
//                      is REPORTED, never silently read as a pass.
//   * no config — PROCEED, with the ONE line `admission: external guard NOT RUN: memda.externalGuard is
//     not set`; a config that names a missing file PROCEEDS the same way with `<path> not found`. The
//     guard repository can legitimately be absent on a box; that is reported, never a silent pass.
//   * REQUIRED — the repository's OWN git config may turn a NOT RUN case into a REFUSAL:
//
//       git config --bool memda.leakScanRequired   -> "true"
//
//     read from `workdir` alongside the guard path, the same rule both commit hooks already apply
//     (tools/pre-commit-hook.sh, tools/commit-msg-hook.sh). When it is `true` and the guard is
//     unset, missing, or switched off by `LAND_ADMISSION_EXTERNAL_GUARD=0`, the draw is REFUSED (the
//     whole draw is held `gate_failed`, never requeued — a configuration state no retry can clear) and
//     the ONE line `admission: external guard required (memda.leakScanRequired=true) but NOT RUN: <why>`
//     is emitted. Unset/false reproduces the proceeding report above byte for byte, and a guard that RAN
//     and exited 3 keeps its behaviour.
//
// `LAND_ADMISSION_EXTERNAL_GUARD=0` switches the whole thing off (no config read, no spawn), read per call
// through lib/env-flags. It is ON in source (`!== '0'`).

// Async forms only: lib/landing runs on the server main thread, so the existence probe is `fs/promises` and
// the ONE child this module starts goes through the repo's own launch seam (lib/process-launch.js) — the
// same choice, and the same reason, `admission-privacy.js` makes.
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const { boolFlag } = require('../env-flags');
const queue = require('./queue');
const { runGitRaw } = require('./git');
// The `lint_inconclusive` retry bound, reused name for name: this module's unmeasured bound is that same
// rule (the dry run and the privacy scan read it the same way).
const { INCONCLUSIVE_LIMIT } = require('./merge-first-tests');

// The two reasons this module writes. `external_guard_failed` is a verdict about a member (and the family
// the refusal reads by); `external_guard_unmeasured` never is (a scan that could not run judged nobody, so
// its members are requeued, never blamed).
const EXTERNAL_GUARD_FAILED_REASON = 'external_guard_failed';
const EXTERNAL_GUARD_UNMEASURED_REASON = 'external_guard_unmeasured';
// The git config key that names the guard. No default path exists on purpose: the tool is not part of this
// repository, and its absence is a state to report, not to paper over.
const CONFIG_KEY = 'memda.externalGuard';
// The git config key a POLICY MACHINE sets (`git config --bool`) to make the two "NOT RUN" cases below a
// REFUSAL rather than a proceeding report — the same rule both commit hooks already apply,
// tools/pre-commit-hook.sh, tools/commit-msg-hook.sh). Read from the SAME workdir the guard path is.
const REQUIRED_CONFIG_KEY = 'memda.leakScanRequired';
// The wake paragraph the required-but-not-run refusal carries. It says what to DO (restore the guard or
// drop the requirement) and the one thing that is NOT a fix (rewriting the train's commits). Copy of the
// neighbour `FIX_LINE`'s shape — a `fix:` sentence — never naming what the guard looks for.
const REQUIRED_FIX_LINE = 'fix: configure memda.externalGuard for this repository, or unset memda.leakScanRequired; this refusal is not resolved by changing the train\'s commits.';
// A scan of one member's range is seconds, not minutes; this is the "something is wrong" bound, wide
// enough that a saturated host is not read as a verdict about a member.
const SCAN_TIMEOUT_MS = 180000;
// How many finding rows the wake paragraph spells out before eliding the rest.
const MAX_NAMED_FINDINGS = 12;
// The author's half of the refusal. It says what to DO, and it says the one thing that is NOT a fix (an
// exemption written by the train itself). Deliberately says nothing about what the guard looks for.
const FIX_LINE = 'fix: remove or rewrite the offending commit content and re-commit with a clean author before re-submitting; never add an external-guard exemption or policy entry from a landing train.';

// The switch, read per call (`LAND_ADMISSION_EXTERNAL_GUARD=0` is today's admission byte for byte).
function externalGuardEnabled() {
  return boolFlag('LAND_ADMISSION_EXTERNAL_GUARD', true);
}

// One finding row `<locator> <check> <rule>` — never the matched text. The guard's own summary lines start
// with `[` and never match.
const FINDING_ROW = /^(\S+)\s+(\S+)\s+(\S+)$/;
// The stderr line a guard prints for a check it did not run: `<guard>: <check> NOT RUN: <reason>`. The
// guard's own name is captured and ignored, so the line is read whatever the tool is called.
const NOT_RUN_LINE = /^[^\s:]+:\s*(.+?)\s+NOT RUN:\s*(.*)$/;

/** The finding rows a report's stdout names, in log order. Pure. */
function findingRows(stdout) {
  const rows = [];
  for (const raw of String(stdout === undefined || stdout === null ? '' : stdout).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('[') || line.startsWith('{')) continue;
    const found = FINDING_ROW.exec(line);
    if (found) rows.push({ locator: found[1], check: found[2], rule: found[3] });
  }
  return rows;
}

/** The `--json` payload the guard appends as its last stdout line, or `null` when there is none. Pure. */
function jsonReport(stdout) {
  const lines = String(stdout === undefined || stdout === null ? '' : stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  try {
    const parsed = JSON.parse(lines[lines.length - 1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    /* expected: the guard ran without `--json`, or its report is not the last line — the caller falls back
       to the exit code and the plain rows */
    void error;
    return null;
  }
}

/** The not-run checks a report names, from its `--json` `notRun` array or its stderr lines. Pure. */
function notRunChecks(stderr, report) {
  if (report && Array.isArray(report.notRun)) {
    return report.notRun
      .map((entry) => ({ check: String((entry && entry.check) || ''), reason: String((entry && entry.reason) || '') }))
      .filter((entry) => entry.check);
  }
  const out = [];
  for (const raw of String(stderr === undefined || stderr === null ? '' : stderr).split('\n')) {
    const found = NOT_RUN_LINE.exec(raw.trim());
    if (found) out.push({ check: found[1].trim(), reason: found[2].trim() });
  }
  return out;
}

// The locator/check/rule triples a report names, de-duplicated in order. Prefers the `--json` findings
// (they carry the guard's own view); falls back to the plain rows.
function reportFindings(report, stdout) {
  const source = report && Array.isArray(report.findings) && report.findings.length
    ? report.findings.map((entry) => ({
      locator: String((entry && entry.locator) || ''),
      check: String((entry && entry.check) || ''),
      rule: String((entry && entry.rule) || ''),
    }))
    : findingRows(stdout);
  const seen = new Set();
  const out = [];
  for (const finding of source) {
    if (!finding.locator) continue;
    const key = `${finding.locator} ${finding.check} ${finding.rule}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}

/**
 * The verdict one member's run reached, from its exit code and its report. Pure.
 *
 * The exit code is the guard's OWN answer (0 clean · 1 refused · 2 unmeasured · 3 clean-with-not-run).
 * Anything the guard did not answer 0/1/2/3 with (a spawn failure, a killed child) is UNMEASURED — never a
 * pass. An exit 1 with no finding at all is UNMEASURED too: `node <file>` exits 1 for a
 * missing or broken file, so a refusal that names no finding is not read as this member's verdict.
 */
function interpret(result) {
  const status = result && Number.isInteger(result.status) ? result.status : 2;
  const stdout = (result && result.stdout) || '';
  const stderr = (result && result.stderr) || '';
  const report = jsonReport(stdout);
  const rows = reportFindings(report, stdout);
  // An explicit `unmeasured` verdict in the report is honoured whatever the exit code (never a pass).
  const reported = report && typeof report.verdict === 'string' ? report.verdict.toLowerCase() : '';
  if (status === 2 || reported === 'unmeasured') return { verdict: 'unmeasured', findings: [], notRun: [] };
  // A refusal must name at least one finding: a bare exit 1 is `node <file>` failing to start.
  if (status === 1) return rows.length ? { verdict: 'refused', findings: rows, notRun: [] } : { verdict: 'unmeasured', findings: [], notRun: [] };
  if (status === 0 || status === 3) return { verdict: 'clean', findings: [], notRun: notRunChecks(stderr, report) };
  return { verdict: 'unmeasured', findings: [], notRun: [] };
}

/**
 * The argv one member's range is judged by. Pure.
 *
 * A `.js` path is run with the current node (`process.execPath`); anything else is run directly as an
 * executable. `--root <workdir>` is passed EXPLICITLY (the guard otherwise defaults to its own cwd, and
 * the child's cwd is not something this module should rely on when it already knows the tree): the same
 * choice `admission-privacy.js#scanArgs` makes when it passes `--repo <workdir>`.
 */
function guardArgv({ guard, base, tip, workdir }) {
  const args = ['range', String(base), String(tip), '--root', String(workdir), '--json'];
  return /\.js$/i.test(String(guard)) ? [process.execPath, guard, ...args] : [guard, ...args];
}

// The default runner: ONE child per member, cwd = the landing worktree, awaited by `gate` (the admission
// is async end to end). Exit 0 clean · 1 refused · 2 unmeasured · 3 clean-with-not-run; a spawn failure or
// a timeout is reported as 2 (unmeasured), never as a pass.
async function runExternalGuard({ guard, workdir, base, tip, timeoutMs = SCAN_TIMEOUT_MS }) {
  const argv = guardArgv({ guard, base, tip, workdir });
  // Reached as an inline MEMBER expression, the way lib/landing/admission-privacy.js reaches it: brokered
  // in the server process, node's own child_process in the land CLI, and no new main-thread-lint
  // process-launch binding either way.
  const execFileAsync = promisify(require('../process-launch').execFile);
  try {
    const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
      cwd: workdir, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, stdout: stdout || '', stderr: stderr || '', error: null };
  } catch (error) {
    // execFile rejects on a non-zero exit (`code` is that exit code) and on a spawn failure or timeout
    // (`code` is a string like ENOENT, or null with `killed` set) — only a number is a verdict the guard
    // gave; everything else is the unmeasured 2.
    return {
      status: typeof (error && error.code) === 'number' ? error.code : 2,
      stdout: (error && error.stdout) || '',
      stderr: (error && error.stderr) || '',
      error,
    };
  }
}

/** The runnable line the wake paragraph carries — the same argv `runExternalGuard` runs. Pure. */
function guardCommandText({ guard, base, tip, workdir }) {
  const head = /\.js$/i.test(String(guard)) ? `node ${guard}` : String(guard);
  return `${head} range ${base} ${tip} --root ${workdir} --json`;
}

/**
 * The guard this repository names in its own git config, or `null` when it names none. Read from
 * `workdir` — the landing worktree, i.e. the repo `admission-privacy.js` treats as the repo. A git
 * failure ("no git", "not a repository", key absent) is `null`: the caller reports NOT RUN and proceeds.
 */
function readGuardConfig(workdir) {
  let res;
  try {
    res = runGitRaw(workdir, ['config', '--get', CONFIG_KEY]);
  } catch (error) {
    /* REPORT: git could not run here — treated as "no guard configured" (the caller emits NOT RUN) */
    void error;
    return null;
  }
  if (!res || res.status !== 0) return null;
  const value = String(res.stdout || '').trim();
  return value || null;
}

/**
 * Whether this repository REQUIRES the guard (`git config --bool memda.leakScanRequired`), read from
 * `workdir` — the same repository the guard path is read from, exactly as the two commit hooks read it.
 * A git failure, a missing key, or any value other than `true` is `false`: the proceeding report below is
 * unchanged for every tree that does not turn the requirement on (an exported tree carries no git config).
 */
function readLeakScanRequired(workdir) {
  let res;
  try {
    res = runGitRaw(workdir, ['config', '--bool', REQUIRED_CONFIG_KEY]);
  } catch (error) {
    /* REPORT: git could not run here — treated as "not required" (today's proceeding behaviour) */
    void error;
    return false;
  }
  if (!res || res.status !== 0) return false;
  return String(res.stdout || '').trim().toLowerCase() === 'true';
}

/** The ONE line the required-but-not-run refusal is reported by, in every caller. Pure. */
function requiredNotRunLine(why) {
  return `admission: external guard required (${REQUIRED_CONFIG_KEY}=true) but NOT RUN: ${why}`;
}

/** The paragraph the submitter is woken with when the requirement, not the commits, is the problem. Pure. */
function requiredRefusalWake({ jobId, why }) {
  return `Landing train ${jobId} was refused at admission: memda.leakScanRequired=true requires the external guard, but it did not run (${why}). ${REQUIRED_FIX_LINE}`;
}

/**
 * The settle the required-but-NOT-RUN case reaches (`memda.leakScanRequired=true`, but no guard ran): the
 * WHOLE draw is refused, exactly as the guard's own refusal above refuses it — every member is HELD
 * `gate_failed` through the queue's own `ejectMembers` writer (no member's own commits were judged, so
 * every member is named, the way `admission-privacy.js` names every member when attribution fails), and
 * none is requeued. A missing, unset or switched-off guard is a configuration state that no retry of the
 * same train can clear, so the draw is not handed back.
 */
function requiredRefusal({ ctx, deps, jobId, members, rest, why }) {
  const progress = progressOf(deps);
  progress(requiredNotRunLine(why));
  const ids = members.map((job) => job.id);
  const settled = queue.ejectMembers(ctx.root, ids, {
    batchId: jobId,
    failingFiles: [],
    attribution: ids,
    members: ids,
    wake: requiredRefusalWake({ jobId, why }),
    gateSeconds: null,
  });
  progress(`train ${jobId}: admission REFUSED — memda.leakScanRequired=true but the external guard did NOT RUN: ${why}; ${settled.length} member(s) held ${EXTERNAL_GUARD_FAILED_REASON}`);
  return { settled, rest, requeued: [] };
}

function progressOf(deps) {
  return deps && typeof deps.progress === 'function' ? deps.progress : () => {};
}

/** Whether a path exists — async, so the guard probe costs the main thread nothing. */
async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch (error) {
    /* expected: a box with no guard installed is the usual case — absence IS the answer */
    void error;
    return false;
  }
}

function findingText(finding) {
  return `${finding.locator} ${finding.check} ${finding.rule}`;
}

function listFindings(findings) {
  const named = findings.slice(0, MAX_NAMED_FINDINGS).map(findingText).join('; ');
  return findings.length > MAX_NAMED_FINDINGS ? `${named}; +${findings.length - MAX_NAMED_FINDINGS} more` : named;
}

/** The paragraph the submitter is woken with: which member, WHICH findings, and how to fix them. Pure. */
function refusalWake({ job = {}, findings = [], command = '' } = {}) {
  const id = job.id || '';
  const branch = job.branch || '';
  const tip = String(job.tip || '').slice(0, 12);
  return `Landing job ${id} (${branch}@${tip}) was refused at admission by the external guard (${EXTERNAL_GUARD_FAILED_REASON}): ${findings.length} finding(s): ${listFindings(findings)}.`
    + ` ${FIX_LINE}`
    + (command ? ` Re-run: ${command}.` : '');
}

// The one progress line a not-run set is reported by, per check: `admission: external guard <check> NOT
// RUN: <reason>`. That is how "not run" is surfaced instead of silently passing.
function sayNotRun(progress, entries) {
  for (const entry of entries) progress(`admission: external guard ${entry.check} NOT RUN: ${entry.reason}`);
}

// A scan that could not run is NOT a member's verdict: requeue every member unharmed (bounded — at the
// bound, admit, and let the post-merge verifier cover the tip, exactly as the privacy scan's bound does).
function unmeasured({ ctx, jobId, members, rest, deps, reason }) {
  const exhausted = members.some((job) => {
    const fresh = queue.readJob(ctx.root, job.id);
    const count = fresh && Number.isInteger(fresh.externalGuardUnmeasured) ? fresh.externalGuardUnmeasured : 0;
    return count >= INCONCLUSIVE_LIMIT;
  });
  if (exhausted) {
    progressOf(deps)(`train ${jobId}: the external guard could not measure this train ${reason}, ${INCONCLUSIVE_LIMIT}x — admitting; the verifier covers the tip`);
    return null;
  }
  const requeued = queue.requeueHalf(ctx.root, members, { batchId: jobId, reason: EXTERNAL_GUARD_UNMEASURED_REASON, refund: true }).map((job) => job.id);
  for (const id of requeued) {
    const fresh = queue.readJob(ctx.root, id);
    if (fresh) queue.updateJob(ctx.root, id, { externalGuardUnmeasured: (Number.isInteger(fresh.externalGuardUnmeasured) ? fresh.externalGuardUnmeasured : 0) + 1 });
  }
  progressOf(deps)(`train ${jobId}: the external guard could not measure this train ${reason} — ${requeued.length} member(s) requeued ${EXTERNAL_GUARD_UNMEASURED_REASON}, none refused`);
  return { settled: [], rest, requeued };
}

/**
 * The admission external-guard gate for one built train (the merge-first route's half).
 *
 * @param {{ctx: {root: string}, deps: object, config: object, workdir: string, base: string,
 *          builtTrain: {train: string}, inTrain: object[], rest: object[], jobId: string, signal: object}} args
 *          `builtTrain.train` is the commit that WOULD land (the caller has already run its refresh
 *          pass), `base` its base. `deps.readExternalGuard` and `deps.runExternalGuard` are the injectable
 *          seams (config read and the one child).
 * @returns {Promise<null|{settled: object[], rest: object[], requeued: string[]}>} `null` means "proceed
 *          exactly as before"; an admitTrain-shaped early return means the draw was settled (the culprits
 *          held, the innocent requeued).
 */
async function gate({ ctx, deps = {}, config, workdir, base, builtTrain, inTrain, rest = [], jobId, signal }) {
  const members = (Array.isArray(inTrain) ? inTrain : []).map((entry) => entry && entry.job).filter(Boolean);
  const trainCommit = builtTrain && builtTrain.train;
  if (!ctx || !ctx.root || !members.length || !base || !trainCommit || !workdir) return null;
  const progress = progressOf(deps);
  // `memda.leakScanRequired` is read from the SAME workdir the guard path is (the two hooks' rule), so a
  // policy machine that requires the guard cannot have a NOT RUN case below read as a pass. `deps` is the
  // injectable seam beside `deps.readExternalGuard`; the default reads `git config --bool`.
  const readRequired = typeof deps.readLeakScanRequired === 'function' ? deps.readLeakScanRequired : readLeakScanRequired;
  const required = await readRequired(workdir);
  if (!externalGuardEnabled()) {
    if (required) return requiredRefusal({ ctx, deps, jobId, members, rest, why: 'LAND_ADMISSION_EXTERNAL_GUARD=0' });
    progress(`train ${jobId}: admission: external guard disabled (LAND_ADMISSION_EXTERNAL_GUARD=0)`);
    return null;
  }
  const readConfig = typeof deps.readExternalGuard === 'function' ? deps.readExternalGuard : readGuardConfig;
  const configured = await readConfig(workdir);
  // A box that names no guard has no opinion to run against: proceed, and say so (never a silent pass) —
  // unless the repository REQUIRES the guard, in which case the non-run is itself the refusal.
  if (!configured) {
    if (required) return requiredRefusal({ ctx, deps, jobId, members, rest, why: `${CONFIG_KEY} is not set` });
    progress(`admission: external guard NOT RUN: ${CONFIG_KEY} is not set`);
    return null;
  }
  const guard = path.isAbsolute(configured) ? configured : path.resolve(workdir, configured);
  // A configured guard that is not on this box (the guard repository may not be checked out here) is
  // REPORTED and the train proceeds — again, never a silent pass; a required guard makes it a refusal.
  if (!(await exists(guard))) {
    if (required) return requiredRefusal({ ctx, deps, jobId, members, rest, why: `${configured} not found` });
    progress(`admission: external guard NOT RUN: ${configured} not found`);
    return null;
  }
  // A stop is the OPERATOR's, not this module's verdict.
  if (signal && signal.aborted) return null;

  // One run per member, on that member's OWN range, so a refusal names the culprit.
  const run = typeof deps.runExternalGuard === 'function' ? deps.runExternalGuard : runExternalGuard;
  const results = [];
  for (const job of members) {
    let result;
    try {
      result = await run({ guard, workdir, base, tip: job.tip, signal });
    } catch (error) {
      // REPORT: the runner itself threw — "cannot tell" is never a member's verdict (route below).
      result = { status: 2, stdout: '', stderr: `external guard: scan error (${(error && (error.code || error.message)) || 'unknown'})` };
    }
    results.push({ job, report: interpret(result) });
  }

  // ── a refusal on at least one member (checked FIRST, so a definite refusal is never admitted on an
  //    unmeasured sibling's bound — the unmeasured path admits at its bound, and a refusal must not ride it)
  const culprits = results.filter((entry) => entry.report.verdict === 'refused').map((entry) => entry.job);
  if (culprits.length) {
    const findings = [];
    const seen = new Set();
    for (const entry of results) {
      if (entry.report.verdict !== 'refused') continue;
      for (const finding of entry.report.findings) {
        const key = `${finding.locator} ${finding.check} ${finding.rule}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
      }
    }
    const blamedIds = culprits.map((job) => job.id);
    const innocent = members.filter((job) => !blamedIds.includes(job.id));
    const command = guardCommandText({ guard, base, tip: culprits[0].tip, workdir });
    const wake = refusalWake({ job: culprits[0], findings, command });
    const settled = queue.ejectMembers(ctx.root, blamedIds, {
      batchId: jobId,
      failingFiles: findings.map((finding) => finding.locator),
      attribution: blamedIds,
      members: members.map((job) => job.id),
      wake,
      gateSeconds: null,
    });
    const requeued = innocent.length
      ? queue.requeueHalf(ctx.root, innocent, { batchId: jobId, reason: EXTERNAL_GUARD_FAILED_REASON, refund: true }).map((job) => job.id)
      : [];
    // The finding ROWS are named here exactly as `admission-privacy.js` names its own paths
    // (`${listPaths(findings)}`), never a matched value.
    progress(`train ${jobId}: the external guard REFUSED the train — ${findings.length} finding(s) (${listFindings(findings)}) on ${blamedIds.length} member(s) (${blamedIds.join(', ')}); ${settled.length} member(s) held ${EXTERNAL_GUARD_FAILED_REASON}${requeued.length ? `, ${requeued.length} requeued unharmed` : ''}`);
    return { settled, rest, requeued };
  }

  // ── no refusal, but an unmeasured sibling: the draw goes back (never a pass) ─────────────────────
  const unmeasuredMember = results.find((entry) => entry.report.verdict === 'unmeasured');
  if (unmeasuredMember) {
    return unmeasured({ ctx, jobId, members, rest, deps, reason: `external_guard_unmeasured (${unmeasuredMember.job.id})` });
  }

  // ── clean: PROCEED, but report every check that did not run ────────────────────────────────────
  for (const entry of results) sayNotRun(progress, entry.report.notRun);
  progress(`train ${jobId}: the external guard is clean (${members.length} member(s) scanned)`);
  return null;
}

/**
 * The clean-sync route's half (`sync-cli.js#settleCleanSyncMember`): the SAME scan, run before that
 * route's CAS, answered the way that route refuses a failing merged-tree lint — `null` means "proceed
 * exactly as before", a truthy refusal means "do NOT land here: the caller's gate-first path owns the
 * job". It emits the ONE progress line the refusal is read by, naming the findings and the same `fix:`
 * line, and is off under `LAND_ADMISSION_EXTERNAL_GUARD=0`.
 *
 * An `unmeasured` scan is NOT a pass: this route treats it exactly as it treats an inconclusive lint —
 * the job is not landed here, so the caller's gate-first path settles it.
 */
async function syncRefusal({ ctx, job, workdir, built, signal, progress, deps = {} } = {}) {
  const base = built && built.base;
  const train = built && built.train;
  const say = typeof progress === 'function' ? progress : progressOf(deps);
  if (!ctx || !ctx.root || !job || !base || !train || !workdir) return null;
  // The same `memda.leakScanRequired` rule the merge-first half reads: a required guard that did not run
  // is a REFUSAL here too (the job goes to the caller's gate-first path), never a proceeding report.
  const readRequired = typeof deps.readLeakScanRequired === 'function' ? deps.readLeakScanRequired : readLeakScanRequired;
  const required = await readRequired(workdir);
  if (!externalGuardEnabled()) {
    if (required) {
      say(requiredNotRunLine('LAND_ADMISSION_EXTERNAL_GUARD=0'));
      return { verdict: 'refused', findings: [] };
    }
    say(`job ${job.id}: admission: external guard disabled (LAND_ADMISSION_EXTERNAL_GUARD=0)`);
    return null;
  }
  const readConfig = typeof deps.readExternalGuard === 'function' ? deps.readExternalGuard : readGuardConfig;
  const configured = await readConfig(workdir);
  if (!configured) {
    if (required) {
      say(requiredNotRunLine(`${CONFIG_KEY} is not set`));
      return { verdict: 'refused', findings: [] };
    }
    say(`admission: external guard NOT RUN: ${CONFIG_KEY} is not set`);
    return null;
  }
  const guard = path.isAbsolute(configured) ? configured : path.resolve(workdir, configured);
  if (!(await exists(guard))) {
    if (required) {
      say(requiredNotRunLine(`${configured} not found`));
      return { verdict: 'refused', findings: [] };
    }
    say(`admission: external guard NOT RUN: ${configured} not found`);
    return null;
  }
  if (signal && signal.aborted) return null;
  const run = typeof deps.runExternalGuard === 'function' ? deps.runExternalGuard : runExternalGuard;
  let result;
  try {
    result = await run({ guard, workdir, base, tip: train, signal });
  } catch (error) {
    /* REPORT: the runner threw — treated as unmeasured below (never a pass) */
    result = { status: 2, stdout: '', stderr: `external guard: scan error (${(error && (error.code || error.message)) || 'unknown'})` };
  }
  const report = interpret(result);
  if (report.verdict === 'unmeasured') {
    say(`job ${job.id}: clean sync merge, but the external guard could not measure this train (${EXTERNAL_GUARD_UNMEASURED_REASON}) — gate-first`);
    return { verdict: report.verdict, findings: report.findings, reason: report.notRun };
  }
  if (report.verdict !== 'refused') {
    sayNotRun(say, report.notRun);
    return null;
  }
  const command = guardCommandText({ guard, base, tip: train, workdir });
  say(`job ${job.id}: clean sync merge REFUSED (${EXTERNAL_GUARD_FAILED_REASON}) — the external guard reports ${report.findings.length} finding(s): ${listFindings(report.findings)}. ${FIX_LINE} Re-run: ${command}.`);
  return { verdict: report.verdict, findings: report.findings };
}

module.exports = {
  EXTERNAL_GUARD_FAILED_REASON,
  EXTERNAL_GUARD_UNMEASURED_REASON,
  CONFIG_KEY,
  REQUIRED_CONFIG_KEY,
  FIX_LINE,
  REQUIRED_FIX_LINE,
  externalGuardEnabled,
  findingRows,
  jsonReport,
  notRunChecks,
  reportFindings,
  interpret,
  guardArgv,
  guardCommandText,
  readGuardConfig,
  readLeakScanRequired,
  requiredNotRunLine,
  requiredRefusalWake,
  refusalWake,
  runExternalGuard,
  gate,
  syncRefusal,
};
