'use strict';

// The cross-box-landing-drift case: the read-only
// landing-drift report. This is an INTEGRATION test -- it spawns `git` and the report CLI against
// a throwaway repository under os.tmpdir() (never the real landing store, never an in-tree write).
// Every `git` spawn goes through tools/git-test-env.js#sanitizedGitEnv.
//
// The four facts name are each pinned by a fixture, not by the live store:
// orphan inbox refs, holds attempted vs escalated, refusals by submitter locality, and the
// landed-but-not-running line derived from a ctm-boot row and a `main` commit time.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const ruleBreakers = require('../lib/landing/rule-breakers');
const { runGitRaw } = require('../lib/landing/git');

// CTM's own bin dir keeps its name in the export (packages/ctm/bin); binDirName names the REPO's
// (`tools` there), so resolve the report as a module specifier relative to this project.
const REPORT = require.resolve('../bin/landing-drift-report.js');

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-drift-report-'));
  const git = (args, env) => execFileSync('git', args, {
    cwd: dir,
    env: sanitizedGitEnv(env ? { ...process.env, ...env } : process.env),
    encoding: 'utf8',
  });
  git(['init', '-q', '-b', 'main', '.']);
  git(['config', 'user.email', 'drift-test@example.com']);
  git(['config', 'user.name', 'Drift Test']);
  return { dir, git };
}

function commitFile(repo, name, body, env) {
  fs.writeFileSync(path.join(repo.dir, name), body);
  repo.git(['add', name]);
  repo.git(['commit', '-q', '-m', `add ${name}`], env);
  return repo.git(['rev-parse', 'HEAD']).trim();
}

function landingDir(repo, sub) {
  return path.join(repo.dir, '.git', 'landing', sub);
}

function writeJobs(repo, jobs) {
  fs.mkdirSync(landingDir(repo, 'jobs'), { recursive: true });
  for (const job of jobs) {
    fs.writeFileSync(path.join(landingDir(repo, 'jobs'), `${job.id}.json`), `${JSON.stringify(job)}\n`);
  }
}

function writeMetrics(repo, rows) {
  fs.mkdirSync(landingDir(repo, 'metrics'), { recursive: true });
  fs.writeFileSync(
    path.join(landingDir(repo, 'metrics'), '2026-01-01.jsonl'),
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );
}

function writeLifecycle(file, rows) {
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function runReport(args) {
  try {
    const stdout = execFileSync(process.execPath, [REPORT, ...args], {
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    return { stdout, stderr: '', status: 0 };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || '', status: error.status };
  }
}

function runJson(repo, extra = []) {
  const result = runReport(['--cwd', repo.dir, ...extra, '--json']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function treeSnapshot(dir) {
  const out = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out.push(`${rel}:${fs.statSync(full).size}:${fs.statSync(full).mtimeMs}`);
    }
  };
  walk(dir, '');
  return out;
}

// - fact 1: orphan import refs ------------------------------------------------------

test('counts inbox refs no job carries as its importRef', () => {
  const repo = mkRepo();
  const sha = commitFile(repo, 'a.txt', 'a');
  repo.git(['update-ref', 'refs/landing/inbox/bx-aaaa/01job-with', sha]);
  repo.git(['update-ref', 'refs/landing/inbox/bx-aaaa/01job-orphan', sha]);
  writeJobs(repo, [
    { id: '01job-with', state: 'queued', branch: 'b1', importRef: 'refs/landing/inbox/bx-aaaa/01job-with' },
  ]);

  const result = runReport(['--cwd', repo.dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /orphan import refs: 1/);
  assert.match(result.stdout, /refs\/landing\/inbox\/bx-aaaa\/01job-orphan/);
  assert.doesNotMatch(result.stdout, /refs\/landing\/inbox\/bx-aaaa\/01job-with/);

  const json = runJson(repo);
  assert.equal(json.orphanImportRefs.count, 1);
  assert.deepEqual(json.orphanImportRefs.refs, ['refs/landing/inbox/bx-aaaa/01job-orphan']);
});

// - fact 2: holds attempted vs escalated --------------------------------------------

test('splits CONFLICT holds into attempted (firstAttemptAt/conflictAttempt) and escalated, excluding other reasons', () => {
  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  writeJobs(repo, [
    { id: '01h-attempted', state: 'queued', branch: 'b1', hold: { reason: 'conflict', firstAttemptAt: '2026-01-01T00:00:00.000Z' } },
    { id: '01h-attempted-job', state: 'queued', branch: 'b2', hold: { reason: 'conflict' }, conflictAttempt: { at: '2026-01-01T00:00:00.000Z', tip: 'abc' } },
    { id: '01h-escalations', state: 'queued', branch: 'b3', hold: { reason: 'conflict', escalations: [{ why: 'submitter_not_local', at: '2026-01-01T01:00:00.000Z' }] } },
    { id: '01h-legacy-escalated', state: 'queued', branch: 'b4', hold: { reason: 'conflict', escalated: { why: 'target_gone' } } },
    { id: '01h-plain', state: 'queued', branch: 'b5', hold: { reason: 'conflict' } },
    // Not conflict holds -- must not dilute the conflict-hold count (main_red / gate_failed).
    { id: '01h-main-red', state: 'queued', branch: 'b6', hold: { reason: 'main_red' } },
    { id: '01h-main-red-escalated', state: 'queued', branch: 'b7', hold: { reason: 'main_red', escalated: { why: 'target_gone' } } },
    { id: '01h-gate-failed', state: 'queued', branch: 'b8', hold: { reason: 'gate_failed', firstAttemptAt: '2026-01-01T00:00:00.000Z' } },
  ]);

  const json = runJson(repo);
  assert.equal(json.conflictHolds.total, 5, 'only reason:"conflict" holds are counted');
  assert.equal(json.conflictHolds.attempted, 2);
  assert.equal(json.conflictHolds.escalated, 2);

  const result = runReport(['--cwd', repo.dir]);
  assert.match(result.stdout, /conflict holds: total=5 attempted=2 escalated=2/);
});

// --- fact 3: refusals by submitter locality --------------------------------------------------

test('refusal rows split remote (forwarded session) vs local, ignoring other reasons', () => {
  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  writeJobs(repo, [
    { id: '01fwd', state: 'forwarded', branch: 'remote-branch', forwarded: { from: 'bx-9c6d05', session: 'sess-remote', originalJobId: '01orig' } },
    { id: '01local', state: 'queued', branch: 'local-branch' },
  ]);
  writeMetrics(repo, [
    { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 'sess-remote', branch: 'remote-branch', at: '2026-01-01T00:00:00.000Z' },
    { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 'sess-local', branch: 'local-branch', at: '2026-01-01T00:01:00.000Z' },
    { contract: 2, event: 'refused', reason: 'tip_not_descendant', session: 'sess-local', branch: 'local-branch', at: '2026-01-01T00:02:00.000Z' },
    { contract: 2, event: 'landed', jobId: '01local', at: '2026-01-01T00:03:00.000Z' },
  ]);

  const json = runJson(repo);
  assert.deepEqual(json.refusals, { total: 2, remote: 1, local: 1 });
  const result = runReport(['--cwd', repo.dir]);
  assert.match(result.stdout, /refusals \(conflict_at_submit\): total=2 remote=1 local=1/);
});

// - fact 4: landed-but-not-running --------------------------------------------------

test('prints the sha and duration when main was authored after the newest boot', () => {
  const repo = mkRepo();
  const env = { GIT_AUTHOR_DATE: '2026-01-01T05:04:00Z', GIT_COMMITTER_DATE: '2026-01-01T05:04:00Z' };
  const sha = commitFile(repo, 'a.txt', 'a', env);
  const lifecycle = path.join(repo.dir, 'lifecycle.jsonl');
  writeLifecycle(lifecycle, [
    { ts: '2026-01-01T00:00:00.000Z', event: 'ctm-boot', pid: 1, reason: 'unknown' },
  ]);

  const result = runReport([
    '--cwd', repo.dir, '--lifecycle-log', lifecycle, '--now', '2026-01-01T11:08:00Z',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`landed-not-running: ${sha.slice(0, 12)} \\(6h04m\\)`));

  const json = runJson(repo, ['--lifecycle-log', lifecycle, '--now', '2026-01-01T11:08:00Z']);
  assert.equal(json.landedNotRunning.sha, sha.slice(0, 12));
  assert.equal(json.landedNotRunning.duration, '6h04m');
});

test('prints none when main predates the newest boot, and picks the newest boot row', () => {
  const repo = mkRepo();
  const env = { GIT_AUTHOR_DATE: '2025-12-31T00:00:00Z', GIT_COMMITTER_DATE: '2025-12-31T00:00:00Z' };
  commitFile(repo, 'a.txt', 'a', env);
  const lifecycle = path.join(repo.dir, 'lifecycle.jsonl');
  writeLifecycle(lifecycle, [
    { ts: '2025-12-31T23:00:00.000Z', event: 'ctm-boot', pid: 1, reason: 'unknown' },
    { ts: '2026-01-01T00:30:00.000Z', event: 'ctm-boot', pid: 2, reason: 'unknown' },
    { ts: '2026-01-01T00:31:00.000Z', event: 'ctm-shutdown', pid: 2, reason: 'unknown' },
  ]);

  const result = runReport(['--cwd', repo.dir, '--lifecycle-log', lifecycle]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /landed-not-running: none\n$/);
  const json = runJson(repo, ['--lifecycle-log', lifecycle]);
  assert.equal(json.landedNotRunning.sha, null);
  assert.equal(json.landedNotRunning.bootTs, '2026-01-01T00:30:00.000Z');
});

// - read-only, empty store is a success ---------------------------------------------

test('an empty store prints zeros and exits 0, and the report writes nothing', () => {
  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  const before = treeSnapshot(repo.dir);
  const result = runReport(['--cwd', repo.dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /orphan import refs: 0/);
  assert.match(result.stdout, /refusals \(conflict_at_submit\): total=0 remote=0 local=0/);
  assert.deepEqual(treeSnapshot(repo.dir), before, 'report must not write into the repository');
});

test('exits non-zero only for an unreadable store (unreadable jobs dir, and not-a-repo)', () => {
  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  // `landing/jobs` as a FILE: readdir fails ENOTDIR -> an unreadable store, exit 1.
  fs.mkdirSync(landingDir(repo, ''), { recursive: true });
  fs.writeFileSync(landingDir(repo, 'jobs'), 'not a directory\n');
  const result = runReport(['--cwd', repo.dir]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /landing-drift-report: /);

  const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-drift-norepo-'));
  const bare = runReport(['--cwd', notRepo]);
  assert.equal(bare.status, 1, bare.stdout);
});

test('usage errors exit 2 with the usage line; --json prints the four facts', () => {
  const bad = runReport(['--nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: landing-drift-report\.js/);

  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  const json = runJson(repo);
  assert.equal(json.contract, 1);
  assert.deepEqual(Object.keys(json).sort(), [
    'conflictHolds', 'contract', 'generatedAt', 'landedNotRunning', 'landingRoot', 'orphanImportRefs', 'refusals',
  ]);
});

test('the duration renders the three documented shapes (18m, 6h04m, 3d02h)', () => {
  const repo = mkRepo();
  commitFile(repo, 'a.txt', 'a');
  const lifecycle = path.join(repo.dir, 'lifecycle.jsonl');

  const cases = [
    { boot: '2026-01-01T00:00:00Z', commit: '2026-01-01T00:18:00Z', now: '2026-01-01T00:36:00Z', want: '18m' },
    { boot: '2026-01-01T00:00:00Z', commit: '2026-01-01T05:04:00Z', now: '2026-01-01T11:08:00Z', want: '6h04m' },
    { boot: '2025-12-29T20:00:00Z', commit: '2025-12-29T22:00:00Z', now: '2026-01-02T00:00:00Z', want: '3d02h' },
  ];
  for (const item of cases) {
    // Re-author main's tip at the wanted instant, then boot the process before it.
    const env = { GIT_AUTHOR_DATE: item.commit, GIT_COMMITTER_DATE: item.commit };
    repo.git(['commit', '-q', '--allow-empty', '-m', `at ${item.commit}`], env);
    writeLifecycle(lifecycle, [{ ts: item.boot, event: 'ctm-boot', pid: 1, reason: 'unknown' }]);
    const result = runReport(['--cwd', repo.dir, '--lifecycle-log', lifecycle, '--now', item.now]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`landed-not-running: [0-9a-f]{12} \\(${item.want}\\)`));
  }
});

// - the per-rule circuit breaker (needs a REAL repository) ----------------
//
// These are put here, not in
// tests/landing-queue-self-check.test.js, because the fault they pin is in `git log` itself: a merge
// commit lists no files without `--diff-merges`, and `--since` filters on the commit date. A unit file
// must not spawn a process (tier-placement-lint), so the repo-backed proof lives in the integration
// tier; the unit file keeps the ARGV/stdout pin against a recorded probe. Every `git` spawn below goes
// through sanitizedGitEnv (tools/git-test-env.js) — the incident.

const T0 = Date.parse('2026-12-02T07:00:00Z');
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const RULE_MODULE = 'lib/landing/revert-pending-admission.js';

// A pinned AUTHOR/COMMITTER date per call, so the fixture is deterministic and independent of the box
// clock (the `--since` fallback filters on the commit date).
function gitEnvAt(ms) {
  const iso = new Date(ms).toISOString();
  return {
    GIT_AUTHOR_NAME: 'ctm-test', GIT_AUTHOR_EMAIL: 'ctm@test',
    GIT_COMMITTER_NAME: 'ctm-test', GIT_COMMITTER_EMAIL: 'ctm@test',
    GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso,
  };
}

/** A repo whose `main` carries one base commit with the rule module present. `git(args, ms)` spawns with
 *  sanitizedGitEnv and a pinned date. Returns `{dir, git, base}`. */
function ruleRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rule-merge-'));
  const git = (args, ms) => execFileSync('git', args, {
    cwd: dir,
    env: sanitizedGitEnv(ms === undefined ? process.env : { ...process.env, ...gitEnvAt(ms) }),
    encoding: 'utf8',
  });
  git(['init', '-q', '-b', 'main', '.'], T0 - 3 * HOUR);
  fs.mkdirSync(path.join(dir, 'lib', 'landing'), { recursive: true });
  fs.writeFileSync(path.join(dir, RULE_MODULE), 'module.exports = {};\n');
  git(['add', '-A'], T0 - 3 * HOUR);
  git(['commit', '-q', '-m', 'base'], T0 - 3 * HOUR);
  return { dir, git, base: git(['rev-parse', 'HEAD'], T0 - 3 * HOUR).trim() };
}

/** A lane branch off `main` touching `file`, committed at `atMs`; merged back with `--no-ff` at
 *  `mergeMs`. Returns the MERGE sha. */
function landLaneAsMerge(repo, { file, atMs, mergeMs }) {
  repo.git(['checkout', '-q', '-b', 'lane'], atMs);
  const full = path.join(repo.dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.appendFileSync(full, `// lane repair @ ${new Date(atMs).toISOString()}\n`);
  repo.git(['add', '-A'], atMs);
  repo.git(['commit', '-q', '-m', 'lane repair'], atMs);
  repo.git(['checkout', '-q', 'main'], mergeMs);
  repo.git(['merge', '--no-ff', '-m', 'merge lane', 'lane'], mergeMs);
  return repo.git(['rev-parse', 'HEAD'], mergeMs).trim();
}

const ruleRoot = (repo) => path.join(repo.dir, '.git', 'landing');

test('fix-2a: a repair landing as a --no-ff MERGE after the breaker opened closes it, recording the MERGE sha', () => {
  const repo = ruleRepo();
  const mergeSha = landLaneAsMerge(repo, { file: RULE_MODULE, atMs: T0 - HOUR, mergeMs: T0 + 5 * MIN });
  const root = ruleRoot(repo);
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: repo.base });

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: repo.dir, target: 'main', now: T0 + 10 * MIN, gitRun: runGitRaw });
  assert.deepEqual(result.closed, [{ reason: 'revert_pending', commit: mergeSha }],
    'the repair is seen THROUGH the merge and the MERGE sha is the commit recorded');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, false, 'screened again');
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.closedBy, 'repair_landed');
});

test('fix-2b: a merge authored BEFORE the breaker opened still closes it — the range probe is by graph, not date', () => {
  const repo = ruleRepo();
  // Both the lane commit and the merge predate `openedAt` (T0), so a `--since <openedAt>` probe would
  // list nothing; the `<tipAtOpen>..<target>` range does not look at the date at all.
  const mergeSha = landLaneAsMerge(repo, { file: RULE_MODULE, atMs: T0 - 2 * HOUR, mergeMs: T0 - HOUR });
  const root = ruleRoot(repo);
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: repo.base });

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: repo.dir, target: 'main', now: T0 + 10 * MIN, gitRun: runGitRaw });
  assert.deepEqual(result.closed, [{ reason: 'revert_pending', commit: mergeSha }]);
});

test('fix-2c: a merge that does not touch the rule module leaves the breaker open', () => {
  const repo = ruleRepo();
  landLaneAsMerge(repo, { file: 'src/other.js', atMs: T0 - HOUR, mergeMs: T0 + 5 * MIN });
  const root = ruleRoot(repo);
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: repo.base });

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: repo.dir, target: 'main', now: T0 + 10 * MIN, gitRun: runGitRaw });
  assert.deepEqual(result.closed, [], 'a merge touching only other files is not the repair');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, true, 'still open');
});

test('fix-2d: with no targetTipAtOpen the probe falls back to --since and still sees a merge', () => {
  const repo = ruleRepo();
  const mergeSha = landLaneAsMerge(repo, { file: RULE_MODULE, atMs: T0 - HOUR, mergeMs: T0 + 5 * MIN });
  const root = ruleRoot(repo);
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE] }); // no tip recorded
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.targetTipAtOpen, null);

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: repo.dir, target: 'main', now: T0 + 10 * MIN, gitRun: runGitRaw });
  assert.deepEqual(result.closed, [{ reason: 'revert_pending', commit: mergeSha }], 'the --since fallback sees the merge');
});

test('`land rule status|close <reason>` runs through rule-breakers.cmdRule on a scratch repository', () => {
  const repo = ruleRepo();
  const root = ruleRoot(repo);
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE] });

  const chunks = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  process.stderr.write = () => true;
  try {
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: ['status'] }, repo.dir), 0);
    assert.match(chunks.join(''), /revert_pending\s+open/, 'status lists the open breaker');
    chunks.length = 0;
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: ['close', 'revert_pending'] }, repo.dir), 0, 'close exits 0');
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: ['close', 'revert_pending'] }, repo.dir), 1, 'closing a non-open breaker exits 1');
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: [] }, repo.dir), 2, 'no subcommand is a usage error');
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  const entry = ruleBreakers.readBreakers(root).rules.revert_pending;
  assert.equal(entry.state, 'closed');
  assert.equal(entry.closedBy, 'operator');
});
