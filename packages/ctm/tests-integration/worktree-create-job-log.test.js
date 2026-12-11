'use strict';

//
// Before this change the only `[worktree-job]` lines came from an HTTP response observer in
// lib/api/worktrees.js that wrapped `res.end` on the two DISPATCH routes and parsed the
// response body. The GET poll route (the one the browser actually polls while it waits)
// was never wrapped, so 9 of the 13 job transitions never printed at all -- a red
// new-session-cwd artifact could show "queued" and then nothing.
//
// The lines now come from the single state chokepoint every transition passes through,
// `_recordWorktreeCreateJobProgress` in server.js. That chokepoint is only reachable
// inside a booted server (the job state machine lives in server.js and runs on
// setImmediate + a worker thread), so this file drives a REAL server through the HTTP
// routes and reads the child's captured stdout/stderr -- the same surface the red
// artifacts read. `before()` also taps the fixture's two pipes separately: its
// `getLog()` merges them, and console.log vs console.warn is exactly the distinction
// this is about, so the split is collected here rather than inferred.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// CRITICAL: every git invocation uses a scrubbed env so a leaked ambient GIT_DIR can't
// redirect this file's git init/commit onto the real repo (tools/git-test-env.js).
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

const JOB_LINE_PREFIX = '[worktree-job] ';
// `elapsedMs` and `quietMs` are numbers, everything else is either bare or JSON-quoted.
const KV_RE = /(\w+)=("[^"]*"|[^\s]*)/g;

let server = null;
let dataDir = '';
// Two repos: a plain one for the happy path, and one whose checkout blocks in a smudge
// filter so a cancel can land while the job is genuinely still running (a cancel that
// arrives after the job already succeeded is a no-op in apiCancelWorktreeCreateJob and
// would make the assertion a race).
let repoDir = '';
let slowRepoDir = '';
const _tmpDirs = [];
const _streams = { out: '', err: '' };

function mkTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  _tmpDirs.push(dir);
  return dir;
}

function git(args, cwd) {
  execFileSync('git', args, { cwd, env: sanitizedGitEnv(), stdio: 'pipe' });
}

function mkRepo({ slowCheckoutSeconds = 0 } = {}) {
  const dir = mkTempDir('ctm-worktree-job-log-repo-');
  git(['init', '-q', '--initial-branch=main'], dir);
  git(['config', 'user.email', 'ctm@test'], dir);
  git(['config', 'user.name', 'CTM Test'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  if (slowCheckoutSeconds > 0) {
    // The smudge filter is what makes a partially-completed checkout the only thing that
    // can settle the call for `slowCheckoutSeconds`.
    git(['config', 'filter.ctm-slow.smudge', `sh -c "sleep ${slowCheckoutSeconds}; cat"`], dir);
    git(['config', 'filter.ctm-slow.clean', 'cat'], dir);
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.slow filter=ctm-slow\n');
    fs.writeFileSync(path.join(dir, 'checkout.slow'), 'slow checkout\n');
  }
  git(['add', '.'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

before(async () => {
  repoDir = mkRepo();
  slowRepoDir = mkRepo({ slowCheckoutSeconds: 60 });
  dataDir = mkTempDir('ctm-worktree-job-log-data-');
  server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor() });
  // The fixture already drains both pipes; an extra data listener on a flowing stream gets
  // the same chunks, so this split is additive and does not steal bytes from getLog().
  server.proc.stdout.on('data', (chunk) => { _streams.out += chunk.toString(); });
  server.proc.stderr.on('data', (chunk) => { _streams.err += chunk.toString(); });
});

after(async () => {
  if (server) await server.stop();
  server = null;
  for (const dir of _tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a killed checkout can still hold a file */ }
  }
  _tmpDirs.length = 0;
});

function parseJobLine(line) {
  const fields = {};
  KV_RE.lastIndex = 0;
  let match;
  while ((match = KV_RE.exec(line)) !== null) {
    fields[match[1]] = match[2].startsWith('"') ? JSON.parse(match[2]) : match[2];
  }
  return fields;
}

function jobLines(text, jobId) {
  const lines = [];
  for (const raw of text.split('\n')) {
    // lib/timestamped-output.js prefixes every stdout/stderr line with `[<iso>] `
    // (CTM_LOG_TIMESTAMPS defaults on), so anchor on the marker, not on line start.
    const at = raw.indexOf(JOB_LINE_PREFIX);
    if (at === -1) continue;
    const line = raw.slice(at);
    if (jobId && !line.startsWith(`${JOB_LINE_PREFIX}id=${jobId} `)) continue;
    lines.push(line);
  }
  return lines;
}

function stageStatusPairs(lines) {
  return lines.map((line) => {
    const fields = parseJobLine(line);
    return `${fields.stage}/${fields.status}`;
  });
}

async function postJson(pathname, body) {
  const res = await fetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function getJson(pathname) {
  const res = await fetch(`${server.url}${pathname}`);
  return { status: res.status, body: await res.json() };
}

async function waitForJob(jobId, predicate, label) {
  let last = null;
  await waitFor(async () => {
    const res = await getJson(`/api/worktrees/create-jobs/${jobId}`);
    if (res.status !== 200) return false;
    last = res.body;
    return predicate(res.body) ? true : false;
  }, { intervalMs: 50, label: label || `job ${jobId} predicate` });
  return last;
}

async function dispatchAsyncJob(name, cwd) {
  const dispatch = await postJson('/api/worktrees/create?async=1', { name, cwd });
  assert.equal(dispatch.status, 202, `async dispatch should be accepted: ${JSON.stringify(dispatch)}`);
  assert.ok(dispatch.body.jobId, `dispatch response carries a jobId: ${JSON.stringify(dispatch.body)}`);
  return dispatch.body;
}

test('an async create job logs one line per distinct (stage,status), queued through complete', async () => {
  const name = `wp4-log-${Date.now().toString(36)}`;
  const jobId = (await dispatchAsyncJob(name, repoDir)).jobId;

  const final = await waitForJob(
    jobId,
    (job) => ['succeeded', 'failed', 'cancelled'].includes(job.status),
    `job ${jobId} reaches a terminal status`,
  );
  assert.equal(final.status, 'succeeded', `job should succeed: ${JSON.stringify(final.error)}`);

  const lines = jobLines(server.getLog(), jobId);
  const pairs = stageStatusPairs(lines);

  assert.ok(pairs.length >= 3, `expected several [worktree-job] lines, got ${JSON.stringify(pairs)}`);
  assert.equal(new Set(pairs).size, pairs.length, `one line per distinct (stage,status); got ${JSON.stringify(pairs)}`);
  assert.equal(pairs[0], 'queued/queued', `first line is the dispatch: ${JSON.stringify(pairs)}`);
  assert.ok(pairs.includes('starting/running'), `the worker start is logged: ${JSON.stringify(pairs)}`);
  assert.equal(pairs[pairs.length - 1], 'complete/succeeded', `last line is completion: ${JSON.stringify(pairs)}`);

  // The dispatch line is the one that has to identify the job a browser artifact is about.
  const first = parseJobLine(lines[0]);
  assert.equal(first.name, name);
  assert.equal(first.namespace, 'claude');
  assert.equal(first.cwd, fs.realpathSync(repoDir));
  assert.match(first.elapsedMs, /^\d+$/);

  // Dedupe bookkeeping must not leak into the payload clients (and the browser) read.
  const polled = await getJson(`/api/worktrees/create-jobs/${jobId}`);
  assert.equal(polled.status, 200);
  assert.ok(!('_loggedStage' in polled.body), 'public job payload must not expose _loggedStage');
  assert.ok(!('_loggedStatus' in polled.body), 'public job payload must not expose _loggedStatus');
});

test('a cancelled job warns (console.warn) with status=cancelled', async () => {
  const name = `wp4-cancel-${Date.now().toString(36)}`;
  const jobId = (await dispatchAsyncJob(name, slowRepoDir)).jobId;

  // Wait until the blocking checkout is genuinely in flight, so the cancel is not a no-op.
  await waitForJob(
    jobId,
    (job) => job.progress && job.progress.stage === 'git_worktree_add',
    `job ${jobId} reaches the blocking git checkout`,
  );

  const cancel = await postJson(`/api/worktrees/create-jobs/${jobId}/cancel`, {});
  assert.equal(cancel.status, 202, `cancel accepted: ${JSON.stringify(cancel)}`);

  const final = await waitForJob(
    jobId,
    (job) => job.status === 'cancelled',
    `job ${jobId} settles as cancelled`,
  );
  assert.equal(final.status, 'cancelled');

  const warnLines = jobLines(_streams.err, jobId).filter((line) => line.includes('status=cancelled'));
  const outLines = jobLines(_streams.out, jobId).filter((line) => line.includes('status=cancelled'));
  assert.equal(warnLines.length, 1, `exactly one cancelled line on stderr; stderr had ${JSON.stringify(jobLines(_streams.err, jobId))}`);
  assert.deepEqual(outLines, [], 'the cancelled line must not be a console.log');
});

test('guard: dispatch refusals log a [worktree-job] rejected line', async () => {
  const name = `wp4-reject-${Date.now().toString(36)}`;
  const bad = await postJson('/api/worktrees/create?async=1', { name: `${name} bad name`, cwd: repoDir });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));

  const rejected = jobLines(_streams.err).filter((line) => line.startsWith(`${JOB_LINE_PREFIX}rejected `));
  assert.ok(
    rejected.some((line) => line.includes('code=invalid_name')),
    `refused dispatches log their own line: ${JSON.stringify(rejected)}`,
  );
});

test('no res.end wrapping (or observer) remains in lib/api/worktrees.js', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'worktrees.js'), 'utf8');
  assert.doesNotMatch(source, /res\.end\s*=/, 'the response-body observer must be gone');
  assert.doesNotMatch(source, /_observeWorktreeJobRoute|_logWorktreeJobPhase|_worktreeJobPhases/);
  // The two dispatch routes call the handlers directly again (the original shape).
  assert.ok(source.includes('handler: (req, res) => _deps.apiCreateWorktree(req, res),'));
  assert.ok(source.includes('handler: (req, res) => _deps.apiCancelWorktreeCreateJob(req, res),'));
});
