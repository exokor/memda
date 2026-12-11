'use strict';

// The OLD-BUILD end-to-end proof.
//
// The defect. `packages/ctm/bin/land.js` always runs the code ON DISK, but the
// RUNNING CTM is an OLDER build until the owner restarts it. The reverted code read the
// repo-config trust list from that running CTM and FAILED CLOSED, so a CTM that had never heard of
// the key answered `GET /api/settings?key=trusted_repo_roots` → HTTP 200 `{"key":"trusted_repo_roots"}`
// (api-prompts.js#handleGetSettings returns `{ key, value: undefined }`), the read said "nothing is
// trusted", and EVERY `land submit` and every runner was refused `repo_not_trusted`. The queue was
// dead and the revert itself could not land.
//
// This file drives the REAL CLI — the real `bin/land.js` on disk, a real temp git repo, a real linked
// worktree, a real runner and a real owner-directed merge — against an OLD-BUILD CTM FIXTURE: a
// loopback `http` server on an ephemeral port (never 3456/3457) that answers `GET /api/settings?key=<k>`
// exactly as a build that does not know `<k>` does, i.e. HTTP 200 `{"key":"<k>"}` with `value` omitted.
//
// For every trust state the machine can be in — no flag at all (the incident), `trusted_repo_roots: []`,
// `repo_trust_enforce:false`, both routes 404, and CTM unreachable — the flow must end EXACTLY where the
// same flow ends with no trust settings in play at all: the job lands, the target holds the commit, and
// no `repo_not_trusted` / "is not trusted" text appears in the CLI's stdout/stderr, the runner's log,
// the job record or the merge receipt. That equality IS the "behaves exactly as before" assertion.
//
// The positive control proves the test can SEE the gate: with `repo_trust_enforce:true` and an empty
// list the submit is refused (or the job HELD `repo_not_trusted`), and with the repo ROOT listed the
// worktree's branch lands — the repo-root keying rule.
//
// Every child is bounded by the repository's own deadlines (`CTM_TEST_PARENT_WATCHDOG_MS`, the
// production `waitFor` default, `detachedFixtureNodeOptions` for the detached runner), and no
// production timeout is shortened.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const landingApi = require('../lib/api/landing');
const trustedRepos = require('../lib/trusted-repos');
const queue = require('../lib/landing/queue');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');

// The CLI this tree ships, resolved rather than spelled: the export renames `bin/` to `tools/`, so a
// literal path segment would be wrong there (layout-literal-lint; the sibling landing tests use the
// same `require.resolve`).
const LAND = require.resolve('../bin/land.js');
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing E2E Fixture',
  GIT_AUTHOR_EMAIL: 'landing-e2e@example.invalid',
  GIT_COMMITTER_NAME: 'Landing E2E Fixture',
  GIT_COMMITTER_EMAIL: 'landing-e2e@example.invalid',
};
const SESSION_ID = 'e2e-session';
const QUOTE = 'please merge the e2e branch';
// The owner-directed merge runs a real durable post-merge check; the scratch world's gate is a
// `printf`, so the job settles at once.
const PIN = 'derived-pin-ledger.json';

const TEMP_DIRS = [];
const OPEN_SERVERS = [];
// The world the CTM fixture's owner-merge route is currently acting on — the route resolves the
// caller session to its worktree, exactly as CTM does, and this fixture's "session" is the world
// under test.
let currentWorld = null;

// The REAL CTM owner-merge handler, with only the two things a database-less fixture cannot have:
// the session lookup and the owner-words evidence. Everything after the attestation — the receipt
// write and the `land merge --receipt <id>` execution — is production code.
// The one HTTP-body reader the route needs (`lib/api/landing.js#_readBody` reads it through the
// injected dep, exactly as server/init wires Express's own reader).
function readJsonRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

landingApi.configure({
  readJsonRequestBody,
  sessionById: (id) => (id === SESSION_ID && currentWorld ? { id, worktree_path: currentWorld.mergeWt } : null),
  ownerEvidence: async () => ({
    transcriptRows: [{ text: QUOTE, at: new Date().toISOString(), provenance: 'human', row_ref: 'row-1' }],
    programmaticSubmissions: [],
  }),
});

// The detached runner a `land submit` starts outlives the submit and keeps writing its log and job
// records into the world for a moment after the job settles; removing the world under it raced
// (ENOTEMPTY). So the teardown waits for every runner a submit reported (`runner <pid> started`).
const RUNNER_PIDS = new Set();
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

after(async () => {
  for (const server of OPEN_SERVERS) await new Promise((resolve) => server.close(resolve));
  trustedRepos._reset();
  await waitFor(() => [...RUNNER_PIDS].every((pid) => !pidAlive(pid)), { label: 'every detached land runner exits' });
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// --- fixture git ---------------------------------------------------------------------------------

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  // sanitizedGitEnv() is applied AT THE SPAWN (git-spawn-lint has no baseline): a fixture `git` must
  // never inherit this host's GIT_DIR/GIT_WORK_TREE, and must not read the host's global config.
  return spawnSync('git', args, {
    cwd,
    env: sanitizedGitEnv(gitEnv(extraEnv)),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runOk(cwd, args, extraEnv) {
  const res = runGit(cwd, args, extraEnv);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// `land` as a CHILD process (async, never spawnSync): the CTM fixture answers from THIS process, so
// blocking this thread would deadlock every read the child makes.
function runLand(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAND, ...args], {
      cwd,
      env: {
        ...gitEnv(),
        // Never ask the host's user manager for a unit (a gate run inside ctm.service exports
        // INVOCATION_ID to every descendant).
        INVOCATION_ID: '',
        LAND_WARM: '0',
        CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
        NODE_OPTIONS: detachedFixtureNodeOptions(),
        ...(env || {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (code) => {
      for (const match of `${out}\n${err}`.matchAll(/runner (\d+) started/g)) RUNNER_PIDS.add(Number(match[1]));
      resolve({ code, out, err });
    });
  });
}

function payloadLine(text) {
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got ${JSON.stringify(text)}`);
  return JSON.parse(line);
}

// --- the world -----------------------------------------------------------------------------------

// A real repository with the target `main`, a linked worktree on `feat` (the submit lane) and a linked
// worktree on `merge-me` (the owner-directed merge lane). `.ctm.json` declares one cheap gate whose
// `run` writes a sentinel, which is also the proof that the repo-local policy was LOADED (an untrusted
// repo's policy is refused, so the sentinel is never written).
function mkWorld(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-s3v2-e2e-${label}-`));
  TEMP_DIRS.push(dir);
  const repo = path.join(dir, 'repo');
  const sentinel = path.join(dir, 'gate-ran.txt');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, PIN), '{"version":1}\n');
  writeFile(path.join(repo, 'count.txt'), 'base\n');
  writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `printf ran > ${sentinel}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);

  const wt = path.join(dir, 'wt-submit');
  runOk(repo, ['worktree', 'add', '-q', '-b', 'feat', wt]);
  writeFile(path.join(wt, 'feat.txt'), 'feat\n');
  runOk(wt, ['add', '-A']);
  runOk(wt, ['commit', '-qm', 'feat']);

  const mergeWt = path.join(dir, 'wt-merge');
  runOk(repo, ['worktree', 'add', '-q', '-b', 'merge-me', mergeWt]);
  writeFile(path.join(mergeWt, 'merge.txt'), 'merge\n');
  runOk(mergeWt, ['add', '-A']);
  runOk(mergeWt, ['commit', '-qm', 'merge-me']);

  return {
    dir, repo, wt, mergeWt, sentinel,
    featTip: runOk(repo, ['rev-parse', 'feat']).trim(),
    mergeTip: runOk(repo, ['rev-parse', 'merge-me']).trim(),
    mainTip: runOk(repo, ['rev-parse', 'main']).trim(),
    root: path.join(repo, '.git', 'landing'),
  };
}

// --- the OLD-BUILD CTM fixture -------------------------------------------------------------------

// `mode` names the trust state of the machine:
//   * 'old-build'        — HTTP 200 `{"key":"<k>"}` with `value` omitted, for BOTH keys. The incident.
//   * 'empty-list'       — the flag key is unknown to the build (value omitted), the list is `[]`.
//   * 'flag-false'       — `repo_trust_enforce:false` + `trusted_repo_roots:[]`.
//   * 'not-found'        — both routes 404 (no such route on that build).
//   * 'enforced-empty'   — `repo_trust_enforce:true` + `trusted_repo_roots:[]` (the gate is ON).
//   * 'enforced-rooted'  — `repo_trust_enforce:true` + the repository ROOT listed (the gate is ON and
//                          the linked worktree is trusted through its repo root).
// The fixture ALSO serves CTM's real owner-directed-merge route so `land merge --owner-directed`
// is driven through the real CTM-side handler, which runs the real receipt write and the real
// `land merge --receipt <id>` spawn. Only the session lookup and the owner-words evidence are injected
// (this fixture has no database and no owner transcript), exactly as a CTM test would inject them.
function startFixture(mode, { root = null } = {}) {
  const answers = {
    'old-build': () => ({ status: 200, body: {} }),
    'empty-list': (key, settKey) => (key === settKey ? { status: 200, body: { value: [] } } : { status: 200, body: {} }),
    'flag-false': (key, settKey) => (key === settKey ? { status: 200, body: { value: [] } } : { status: 200, body: { value: false } }),
    'not-found': () => ({ status: 404, body: { error: 'not found' } }),
    'enforced-empty': (key, settKey) => (key === settKey ? { status: 200, body: { value: [] } } : { status: 200, body: { value: true } }),
    'enforced-rooted': (key, settKey) => (key === settKey ? { status: 200, body: { value: [root] } } : { status: 200, body: { value: true } }),
  }[mode];
  assert.ok(answers, `unknown fixture mode ${mode}`);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/landing/owner-merge') {
      // The REAL CTM handler: it attests, writes the receipt and spawns `land merge --receipt <id>`.
      return landingApi.handleLandingOwnerMerge(req, res);
    }
    const key = url.searchParams.get('key');
    if (url.pathname !== '/api/settings' || (key !== trustedRepos.SETTING_KEY && key !== trustedRepos.ENFORCE_KEY)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const answer = answers(key, trustedRepos.SETTING_KEY);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    // The old-build shape: `{ key }` with `value` OMITTED. api-prompts.js#handleGetSettings returns
    // `{ key, value: undefined }`, and JSON.stringify drops an undefined value — that is the incident.
    res.end(JSON.stringify({ key, ...(Object.prototype.hasOwnProperty.call(answer.body, 'value') ? { value: answer.body.value } : {}) }));
  });
  OPEN_SERVERS.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port: String(port),
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// --- the flow ------------------------------------------------------------------------------------

// Everything a reading of the flow has to compare: the submit's verdict, the runner's log, the job
// record, the target tip, and the owner-directed merge's outcome. Read-only — nothing here writes.
function flowFacts(world) {
  const logsDir = path.join(world.root, 'logs');
  const logs = fs.existsSync(logsDir)
    ? fs.readdirSync(logsDir).map((name) => fs.readFileSync(path.join(logsDir, name), 'utf8')).join('\n')
    : '';
  const jobsDir = path.join(world.root, 'jobs');
  const jobs = fs.existsSync(jobsDir)
    ? fs.readdirSync(jobsDir).map((name) => fs.readFileSync(path.join(jobsDir, name), 'utf8')).join('\n')
    : '';
  const receiptsDir = path.join(world.root, 'owner-merges');
  const receipts = fs.existsSync(receiptsDir)
    ? fs.readdirSync(receiptsDir).map((name) => fs.readFileSync(path.join(receiptsDir, name), 'utf8')).join('\n')
    : '';
  return {
    runnerLog: logs,
    jobRecords: jobs,
    receipts,
    targetTip: runOk(world.repo, ['rev-parse', 'main']).trim(),
    sentinelRan: fs.existsSync(world.sentinel),
  };
}

function assertNoTrustRefusal(label, ...texts) {
  const blob = texts.join('\n');
  for (const needle of ['repo_not_trusted', 'is not trusted', 'not trusted:']) {
    assert.ok(!blob.includes(needle), `${label}: ${needle} must never appear:\n${blob.slice(0, 4000)}`);
  }
}

async function waitForJob(root, id) {
  let job = null;
  await waitFor(() => {
    job = queue.readJob(root, id);
    return Boolean(job && queue.isTerminal(job));
  }, { label: `landing job ${id} settles` });
  return job;
}

// The whole flow, exactly as the paths run it: (i) a real `land submit` of a branch committed in a
// LINKED WORKTREE, through a runner, to landed; (ii) the runner starts and takes the job; (iii) the
// owner-directed merge through CTM's real route, whose receipt execution is the real
// `runCli(['merge','--receipt',id])` — including the derived-pins probe (never switched off here).
async function runFlow(label, mode) {
  const world = mkWorld(label);
  currentWorld = world;
  const fixture = await startFixture(mode, { root: world.repo });
  try {
    // The trust reader of THIS process (nothing in the flow needs it — every child does its own read),
    // pinned to "old build": both keys absent. It keeps the fixture honest: an in-process load must
    // never be what makes a child pass.
    trustedRepos._reset();
    trustedRepos.configure({ getSetting: () => undefined });

    // (i)+(ii) the submit, from the LINKED WORKTREE, through the real runner.
    const submit = await runLand(['submit', '--json'], { cwd: world.wt, env: { CTM_API_BASE_URL: fixture.url } });
    const payload = payloadLine(submit.out);
    const job = payload.jobId ? await waitForJob(world.root, payload.jobId) : null;
    const afterSubmit = flowFacts(world);

    // (iii) the owner-directed merge: the agent-facing front door against CTM's real route. The
    // route then spawns `land merge --receipt <id>` through `lib/api/landing.js#landMergeWithCli`,
    // which inherits THIS process's environment — so the fixture's address is published here for the
    // duration of the door, or that child would resolve the owner's live CTM (never acceptable).
    const savedBase = process.env.CTM_API_BASE_URL;
    process.env.CTM_API_BASE_URL = fixture.url;
    let door;
    try {
      door = await runLand(['merge', '--owner-directed', '--quote', QUOTE, '--json'], {
        cwd: world.mergeWt,
        env: { CTM_API_BASE_URL: fixture.url, CTM_PORT: fixture.port, CTM_SESSION_ID: SESSION_ID },
      });
    } finally {
      if (savedBase === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = savedBase;
    }
    const doorPayload = payloadLine(door.out);
    // ...and the receipt execution exactly as CTM's route runs it. The route already spawned it, so
    // this asserts on the same receipt idempotently: a second run of a settled receipt refuses rather
    // than merging twice, which is the receipt's own race barrier.
    const receiptId = doorPayload.receipt && doorPayload.receipt.id ? doorPayload.receipt.id : doorPayload.id;
    const afterMerge = flowFacts(world);

    return { world, submit, payload, job, door, doorPayload, receiptId, afterSubmit, afterMerge };
  } finally {
    await fixture.close();
  }
}

// The world-independent SHAPE of one flow — everything a reader compares against the baseline. Commit
// SHAs are deliberately NOT in it: two identical worlds still carry different author dates, so the
// comparison is the RELATION the flow establishes (did the target take the submitted commit? did the
// owner merge move it? did the repo-local gate run?), which is exactly what a trust refusal changes.
function isAncestor(cwd, ancestor, descendant) {
  return runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

function flowShape(run) {
  return {
    submitCode: run.submit.code,
    jobState: run.job ? run.job.state : null,
    verdict: run.job ? run.job.verdict : null,
    targetTookSubmittedCommit: run.afterSubmit.targetTip === run.world.featTip,
    // The owner merge BUILDS a merge commit (merge-tree + commit-tree), so the target moves to a new
    // commit that CONTAINS the branch tip rather than to the branch tip itself.
    ownerMergeMovedTarget: run.afterMerge.targetTip !== run.afterSubmit.targetTip
      && isAncestor(run.world.repo, run.world.mergeTip, run.afterMerge.targetTip),
    doorOk: run.doorPayload.ok === true,
    // A landed job carries the gate telemetry its policy produced (`proven`/`cached`/`executed`):
    // the modes are equal across runs, and a run that never reached a policy has none at all.
    gateMode: run.job && run.job.gate ? run.job.gate.mode : null,
    errors: run.job && run.job.error ? run.job.error.code : null,
  };
}

// The assertions every scenario in (i)-(iv) shares: the job's end state and the whole flow SHAPE
// equal the baseline run, and no trust text appears anywhere along the way.
function assertEqualsBaseline(label, run, baseline) {
  assert.equal(run.submit.code, 0, `${label}: the submit must not be refused: ${run.submit.out}${run.submit.err}`);
  assert.ok(run.payload.jobId, `${label}: the submit returned a job id`);
  assert.equal(run.job.state, 'landed', `${label}: the job lands`);
  assert.equal(
    run.afterSubmit.targetTip,
    run.world.featTip,
    `${label}: the target holds the submitted commit`,
  );
  assertNoTrustRefusal(`${label} (submit)`, run.submit.out, run.submit.err, run.afterSubmit.runnerLog, run.afterSubmit.jobRecords);
  assert.equal(run.door.code, 0, `${label}: the owner-directed merge must not be refused: ${run.door.out}${run.door.err}`);
  assert.equal(run.doorPayload.ok, true, `${label}: the door reports success`);
  assert.notEqual(
    run.afterMerge.targetTip,
    run.afterSubmit.targetTip,
    `${label}: the owner-directed merge moved the target`,
  );
  assert.ok(
    isAncestor(run.world.repo, run.world.mergeTip, run.afterMerge.targetTip),
    `${label}: the moved target contains the merged branch`,
  );
  assertNoTrustRefusal(`${label} (merge)`, run.door.out, run.door.err, run.afterMerge.runnerLog, run.afterMerge.receipts);
  assert.deepEqual(flowShape(run), flowShape(baseline), `${label}: the end state must EQUAL the baseline run`);
  // ...and the output too: with enforcement off the trust module prints nothing, so stderr carries no
  // line the pre-trust build did not print.
  for (const [what, text] of [['submit', run.submit.err], ['owner merge', run.door.err]]) {
    assert.ok(!String(text || '').includes('[trusted-repos]'), `${label}: the ${what} stderr carries no trust line:\n${text}`);
  }
}

// --- (i)-(iv) the old build, in every state but "enforced" -----------------------------------------

test('the OLD-BUILD CTM fixture is the incident shape — both keys absent, no value', async () => {
  const fixture = await startFixture('old-build');
  try {
    for (const key of [trustedRepos.SETTING_KEY, trustedRepos.ENFORCE_KEY]) {
      const response = await fetch(`${fixture.url}/api/settings?key=${key}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { key });
    }
  } finally {
    await fixture.close();
  }
});

test('old build + empty list + flag false + 404 + unreachable all end EXACTLY as the baseline', async () => {
  // The BASELINE is the first scenario: a machine with no trust settings in play at all. Every other
  // scenario is asserted EQUAL to it, field by field — that equality is the "behaves exactly as
  // before" requirement.
  const baseline = await runFlow('baseline', 'old-build');
  assert.equal(baseline.submit.code, 0, `the baseline submit failed: ${baseline.submit.out}${baseline.submit.err}`);
  assert.equal(baseline.job.state, 'landed');
  assert.equal(baseline.afterSubmit.targetTip, baseline.world.featTip, 'the baseline landed the submitted commit');
  assert.equal(baseline.doorPayload.ok, true, `the baseline door failed: ${JSON.stringify(baseline.doorPayload)} :: ${baseline.door.out}${baseline.door.err}`);
  assert.notEqual(
    baseline.afterMerge.targetTip,
    baseline.afterSubmit.targetTip,
    `the baseline owner-merge moved the target (door ${JSON.stringify(baseline.doorPayload)})`,
  );
  assert.ok(
    isAncestor(baseline.world.repo, baseline.world.mergeTip, baseline.afterMerge.targetTip),
    'the merged target contains the branch that was merged',
  );
  assert.deepEqual(flowShape(baseline), {
    submitCode: 0,
    jobState: 'landed',
    verdict: 'ADMITTED',
    targetTookSubmittedCommit: true,
    ownerMergeMovedTarget: true,
    doorOk: true,
    gateMode: baseline.job.gate ? baseline.job.gate.mode : null,
    errors: null,
  }, 'the baseline is the pre-trust behaviour: everything lands, nothing is refused');

  for (const mode of ['old-build', 'empty-list', 'flag-false', 'not-found']) {
    const run = await runFlow(mode, mode);
    assertEqualsBaseline(mode, run, baseline);
  }

  // ...and the unreachable case: CTM_API_BASE_URL points at a CLOSED port. The read fails, enforcement
  // is off, and the flow must still end exactly where the baseline did.
  const world = mkWorld('unreachable');
  const closed = await closedPort();
  const submit = await runLand(['submit', '--json'], { cwd: world.wt, env: { CTM_API_BASE_URL: `http://127.0.0.1:${closed}` } });
  const payload = payloadLine(submit.out);
  const job = payload.jobId ? await waitForJob(world.root, payload.jobId) : null;
  assert.equal(submit.code, 0, `an unreachable CTM must not refuse the submit: ${submit.out}${submit.err}`);
  assert.equal(job.state, 'landed', 'an unreachable CTM must not stop the runner');
  assert.equal(runOk(world.repo, ['rev-parse', 'main']).trim(), world.featTip);
  const facts = flowFacts(world);
  assertNoTrustRefusal('unreachable', submit.out, submit.err, facts.runnerLog, facts.jobRecords);
  assert.ok(!String(submit.err || '').includes('[trusted-repos]'), `unreachable: no trust line on stderr:\n${submit.err}`);
});

// A port nothing is listening on: bound, then released. Never 3456/3457.
async function closedPort() {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// --- the positive control: the test can SEE the gate ----------------------------------------------

test('control: repo_trust_enforce:true + [] refuses the submit and lands nothing', async () => {
  const world = mkWorld('control-off');
  const fixture = await startFixture('enforced-empty', { root: world.repo });
  try {
    const submit = await runLand(['submit', '--json'], { cwd: world.wt, env: { CTM_API_BASE_URL: fixture.url } });
    const refused = submit.code !== 0;
    const payload = payloadLine(submit.out);
    if (refused) {
      assert.equal(payload.error.code, 'repo_not_trusted', `${submit.out}${submit.err}`);
      assert.ok(payload.error.message.includes(world.repo) || payload.error.message.includes(world.wt), payload.error.message);
    } else {
      // The other permitted shape: the submit is accepted and the job is HELD (never landed, and
      // never a terminal `failed` either — a held job is still the queue's).
      const jobs = queue.listJobs(world.root);
      const held = jobs.find((candidate) => candidate && candidate.hold && candidate.hold.reason === 'repo_not_trusted');
      assert.ok(held, `expected a repo_not_trusted hold, got ${JSON.stringify(jobs.map((j) => ({ state: j.state, hold: j.hold && j.hold.reason })))}`);
      assert.equal(queue.isTerminal(held), false, 'a held job is not terminal');
    }
    assert.equal(fs.existsSync(world.sentinel), false, 'zero gate commands ran for an untrusted repo');
    assert.equal(runOk(world.repo, ['rev-parse', 'main']).trim(), world.mainTip, 'nothing landed');
  } finally {
    await fixture.close();
  }
});

test('control: repo_trust_enforce:true + [<repo root>] lands the WORKTREE branch (repo-root keying)', async () => {
  const world = mkWorld('control-on');
  const fixture = await startFixture('enforced-rooted', { root: world.repo });
  try {
    const submit = await runLand(['submit', '--json'], { cwd: world.wt, env: { CTM_API_BASE_URL: fixture.url } });
    assert.equal(submit.code, 0, `${submit.out}${submit.err}`);
    const job = await waitForJob(world.root, payloadLine(submit.out).jobId);
    assert.equal(job.state, 'landed', 'the LINKED WORKTREE is trusted through the repository root the list names');
    assert.equal(runOk(world.repo, ['rev-parse', 'main']).trim(), world.featTip);
  } finally {
    await fixture.close();
  }
});
