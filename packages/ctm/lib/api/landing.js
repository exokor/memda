'use strict';

// The
// landing-queue HTTP surface.
//
//   GET  /api/landing/status?repo=<path>&session=<id>  -> { ok, repo, queue, runner, jobs, radar,
//                                                          forSession }
//   GET  /api/landing/status?session=<id>&cached=1     -> { ok, cached:true, repo, forSession } (no CLI)
//   POST /api/landing/run    { repo }                  -> 202 { ok, started:true, pid }
//                                                       | 409 { ok:false, error:'runner_live', runner }
//                                                       | 502 { ok:false, error:'runner_launch_failed',
//                                                               reason }
//   POST /api/landing/submit { session,                 -> 200 <the CLI's own --json payload>
//                              branch?, priority?,        | 409 (CLI exit 1) | 400 (CLI exit 2)
//                              reason?, worktree? }       | 400 worktree_invalid (a bad path) /
//                                                         |     worktree_foreign_repo (a worktree of
//                                                         |     another repository)
//   POST /api/landing/owner-merge { session, quote,      -> 200 <the CLI's own --json payload>
//                                   branch? }             | 403 <typed reason> (no receipt)
//                                                         | 409 (CLI exit 1, or exit 3
//                                                         |      { error:'conflict', files })
//                                                         |      | detached_head (no branch checkout,
//                                                         |      |   no `branch`: repo facts refused)
//                                                         |      | branch_worktree_unavailable /
//                                                         |      |   _ambiguous / _changed (a
//                                                         |      |   named branch's checkout is not
//                                                         |      |   one verifiable worktree)
//                                                         | 404 owner_merge_disabled
//                                                         | 503 { error:'evidence_unavailable', cause }
//                                                         |      (the read runs through the read
//                                                         |       pool; `cause` is the fault's code)
//   (A DIRECT merge of the caller session's
//    branch into the landing target, authorized only by the owner's own typed words — see
//    lib/landing/owner-merge-authority.js. Off with CTM_OWNER_DIRECTED_MERGE=0.)
//   (`branch` is the ref to submit instead of the session worktree's checked-out branch; it must be
//    a ref name (`git check-ref-format`), and anything else is 400 `branch_invalid`.)
//   (`priority`/`reason` are optional passthrough flags — a non-string value is 400
//    `priority_invalid` / `reason_invalid`; the level and the reason requirement are the CLI's own
//    call, and its exit 2 is the 400 above.)
//
// The CLI is the single source of truth and the server never RUNS the synchronous landing
// library on its thread — a radar sweep is N merge-trees, and this loop is the same one that relays
// terminals. Every fact here comes from `process.execPath <...>/bin/land.js --json` run as an ASYNC
// child, with a timeout and a maxBuffer. The parsing helpers are exported so the probe can be
// exercised against a real scratch repository.
//
// The owner-merge door is the one
// exception, and it is now async too — `readOwnerMergeFacts` reads its facts through the spawn broker
// (lib/process-launch.js) and lib/program/main-divergence.js's pure policy reader, so no synchronous
// git child runs on this thread there either.
//
// `run` is the ONE detached launch: `land submit` starts its own runner when it wins the lease, but
// a queue whose runner died with nothing to submit needs a way to be restarted, and that way must
// never be "run the drain loop inside the server". On a systemd host the child is handed to a
// transient scope (lib/landing/runner-launch.js) so a CTM restart cannot reap it, and `pid` is then
// `null` — the launcher PID is not the lease holder.
//
// Like lib/api/host-stats.js this is NEW surface: the handler bodies live here, so there is no
// legacy handleApi branch to delete and tests-integration/api-router-parity.test.js's no-dual-
// dispatch rule is satisfied by construction. Auth is NOT evaluated here: lib/auth-rules.js carries
// the three rows (all `{ loopbackOnly: true }`) and a route with no rule is 403 auth_rule_missing by
// design, so the rule rows and this registration must land together.

const path = require('node:path');
const util = require('node:util');
const fsp = require('node:fs').promises;
const { spawn } = require('node:child_process');
// The land.js status/read calls route through the
// boot-time spawn broker; the detached runner child stays a plain node spawn.
const { execFile } = require('../process-launch');
const { registerApiRoutes } = require('../api-router');
const { landingStatusForRepo } = require('../landing/ctm-view');
// The soft em_lane_work notice a
// program EM's successful submit carries. A pure in-memory counter plus ONE membership read.
const { emLaneWorkField } = require('../program/em-lane-work');
// The named-branch checkout binding. PURE apart from its injected async git runner —
// it requires no synchronous landing library, so the server thread keeps its property.
const { BINDING_CODES, resolveOwnerMergeWorktree } = require('../landing/owner-merge-worktree');
// The PURE launch planner only (see `spawnDetachedRunner`): argv, unit name and the systemd-scope
// decision, with no filesystem, git or service call of its own.
const runnerLaunch = require('../landing/runner-launch');
// The box-role DECISION (`integratorOf` / `isIntegrator`) is reused verbatim from the
// landing library — the same pure pair `land integrator` and `bin/land.js` read — and the pool
// transport's own deadlines are the ones a forward is bounded by. Neither module spawns anything at
// load, and neither is read synchronously here (see `submitChildTimeoutMs`).
const integrator = require('../landing/integrator');
const forwardPool = require('../landing/forward-pool-transport');

// The real launcher under a second name: the `spawn` PARAMETER of `spawnDetachedRunner` shadows the
// import, so the call site reads `spawn(...)` and bin/main-thread-lint.js keeps SEEING the launch
// (lib/fleet-update.js does the same for the same reason).
const defaultSpawn = spawn;
// This endpoint starts ONE drain pass, not the CLI's endless drain.
const ONCE_RUNNER_ARGS = Object.freeze(['run', '--once']);

// Resolved from THIS file: lib/api/ -> packages/ctm/bin/land.js.
const CLI_PATH = path.join(__dirname, '..', '..', 'bin', 'land.js');
// A radar probe is merge-base + merge-tree per uncached pair; a submit does a handful of git reads.
// Both are bounded, and the bound is what makes an async child safe to hold on the request path.
const PROBE_TIMEOUT_MS = 30000;
const SUBMIT_TIMEOUT_MS = 60000;
// The bound for a submit that is FORWARDED. On a MIRROR `land submit` builds a packet,
// copies it to the integrator and runs `land import` there, so the pool transport's own ceilings —
// `PUT_DEADLINE_MS` (a put streams up to 64 MiB) + `EXEC_MAX_TIMEOUT_MS` (the remote import) +
// `DEADLINE_GRACE_MS` — are the honest bound; the local 60 s would kill a healthy forward mid-packet.
// DERIVED from those exported constants (never a second literal), and the integrator's own path keeps
// `SUBMIT_TIMEOUT_MS` exactly as it was.
const FORWARD_SUBMIT_TIMEOUT_MS = forwardPool.PUT_DEADLINE_MS + forwardPool.EXEC_MAX_TIMEOUT_MS + forwardPool.DEADLINE_GRACE_MS;
const MAX_BUFFER = 8 * 1024 * 1024;

// tools/git-test-env.js GIT_CONTEXT_ENV_KEYS. COPIED, not required: lib/ must not depend on bin/
// (its files are pinned by the test-broker protocol manifest). A test in
// tests-integration/landing-ctm-api.test.js asserts this list still equals the CLI's own scrub list,
// so drift is caught instead of assumed.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

let _deps = null;

function configure({
  probeLanding,
  liveSessions,
  sessionById,
  worktreePathForSession,
  runLandSubmit,
  spawnRunner,
  sendJsonResponse,
  readJsonRequestBody,
  onRunnerError,
  cachedLandingForSession,
  // The owner-directed merge door. Every one of these has a production default the
  // handler reaches for when it is absent, so a caller that wires nothing keeps the earlier
  // behaviour of the other three routes byte for byte.
  ownerEvidence,
  createReceipt,
  spawnLandMerge,
  readOwnerMergeFacts,
  // The deps the submit response's
  // soft em_lane_work notice asks through. All three are optional and absent in production, where
  // lib/program/em-lane-work.js binds the process's own db module lazily; the route tests inject them.
  programContextFor,
  recordSessionDiagnostic,
  // The program publication-hold guard. Wired by the boot pass — server/init/13.js
  // builds the real `createLandingPublicationGuard(...)` and hands it in beside the other landing deps.
  // Optional: a tree that configured none (the route tests) gets no guard, and the submit then behaves
  // exactly as it did before (pass). This module therefore holds NO static edge to the guard or the
  // hold-route module — that edge lives in the composition root, where it costs no test's require graph.
  publicationHoldGuard,
} = {}) {
  _deps = {
    probeLanding, liveSessions, sessionById, worktreePathForSession,
    runLandSubmit, spawnRunner, sendJsonResponse, readJsonRequestBody, onRunnerError, cachedLandingForSession,
    ownerEvidence, createReceipt, spawnLandMerge, readOwnerMergeFacts,
    programContextFor, recordSessionDiagnostic, publicationHoldGuard,
  };
  // A re-configured API must not serve a previous configuration's coalesced probe payload.
  _probeCoalesce = null;
}

// The deps lib/program/em-lane-work.js#emLaneWorkField is handed: only the entries this module was
// actually given, so a production instance (which wires none of them) reads through the module's own
// lazy production db module rather than through a named-but-empty handle.
function _emLaneWorkDeps() {
  const deps = {};
  if (typeof _dep('programContextFor') === 'function') deps.programContextFor = _dep('programContextFor');
  if (typeof _dep('recordSessionDiagnostic') === 'function') deps.recordSessionDiagnostic = _dep('recordSessionDiagnostic');
  // The EM's OWN checkout, so a handover is offered only when the item is someone else's
  // worktree -- the same session reader this route already resolves `body.session` through.
  if (typeof _dep('sessionById') === 'function') deps.sessionById = _dep('sessionById');
  if (typeof _dep('worktreePathForSession') === 'function') deps.worktreePathForSession = _dep('worktreePathForSession');
  return deps;
}

function _dep(name) {
  return _deps ? _deps[name] : null;
}

function _send(res, status, payload) {
  const send = _dep('sendJsonResponse');
  if (typeof send === 'function') return send(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function _query(url, name) {
  const value = url && url.searchParams ? url.searchParams.get(name) : null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function _readBody(req) {
  const read = _dep('readJsonRequestBody');
  if (typeof read !== 'function') return {};
  const body = await read(req);
  return body && typeof body === 'object' ? body : {};
}

// --- the CLI child ------------------------------------------------------------------------------

// process.env minus the GIT_* list. The CLI scrubs again for its own git children
// (lib/landing/git.js#childEnv); this scrub is for the CLI process itself, whose `cwd` is the
// repository we were asked about and whose inherited GIT_DIR would otherwise point somewhere else.
function cliEnv(extra) {
  const env = { ...process.env };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  if (extra) Object.assign(env, extra);
  return env;
}

// One result shape for every exit path, so no caller parses stdout or stderr itself. Exit codes are
// the CLI's own contract: 0 ok · 1 typed refusal (JSON `error.code`) · 2 usage · 75 timeout.
function interpretCliResult(error, stdout, stderr) {
  const out = typeof stdout === 'string' ? stdout : String(stdout || '');
  const err = (typeof stderr === 'string' ? stderr : String(stderr || '')).trim();
  let payload = null;
  try {
    payload = JSON.parse(out);
  } catch {
    // expected: a non-JSON stdout. The CLI writes USAGE to stderr and nothing to stdout on a usage
    // error, and a killed child may write nothing at all; the exit code and stderr below carry the
    // answer in both cases.
    payload = null;
  }
  if (error) {
    if (error.killed === true || error.signal || error.code === 'ETIMEDOUT') {
      return { ok: false, exitCode: null, error: { code: 'cli_timeout', message: err || 'the land CLI did not finish in time' } };
    }
    if (typeof error.code === 'number') {
      // A refusal comes in one of two payload shapes — the submit path's
      // `error: {code, message}` (bin/land.js reportFailure) and the owner-merge/resolve paths'
      // `error: '<code>'` string (lib/landing/owner-merge.js, the same shape every refusal there
      // uses). Both keep their typed code here; anything else is the generic `cli_refused`. `reds`
      // (the derived-pin refusal's per-check rows) rides beside it when the CLI sent one.
      const refused = payload && payload.ok === false ? payload.error : null;
      let failure;
      if (refused && typeof refused === 'object' && typeof refused.code === 'string') failure = refused;
      else if (typeof refused === 'string' && refused) failure = { code: refused, message: '' };
      else failure = { code: 'cli_refused', message: err || `land exited ${error.code}` };
      const reds = payload && Array.isArray(payload.reds) ? payload.reds : null;
      return {
        ok: false,
        exitCode: error.code,
        error: { code: failure.code, message: failure.message || '' },
        ...(reds ? { reds } : {}),
      };
    }
    return { ok: false, exitCode: null, error: { code: 'cli_spawn_failed', message: err || error.message } };
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, exitCode: null, error: { code: 'cli_output_invalid', message: out.trim().slice(0, 500) } };
  }
  if (payload.ok === false && payload.error && typeof payload.error.code === 'string') {
    return { ok: false, exitCode: 1, error: payload.error };
  }
  return { ok: true, exitCode: 0, payload };
}

// The async child. `execFile`'s callback is the only exit path — the promise never rejects —
// so every caller gets the same result object without a try/catch of its own.
function runCli(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [options.cliPath || CLI_PATH, ...args], {
      cwd: options.cwd || CLI_PATH,
      env: cliEnv(options.env),
      timeout: options.timeoutMs || PROBE_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    }, (error, stdout, stderr) => resolve(interpretCliResult(error, stdout, stderr)));
  });
}

/**
 * A full (non-cache-only) `land status --json` for one repository, restricted to the given branches
 * The flag is always passed: plain `land status` carries no radar, and `branches`
 * empty/absent is an empty restriction — no worktree swept, no pair — which is the honest answer
 * for a repository with no live session on any branch: there is no pair to join to a session.
 */
/**
 * Whether this instance runs the per-session landing probe. A probe sweeps the session's
 * repository and writes the radar cache under that repository's `.git/landing`, which belongs to the
 * landing host (the primary). Dev and sandbox instances stay off unless CTM_LANDING_PROBE opts in
 * (e.g. a /ctm-dev instance testing the radar-chip UI). `boolFlag` is injectable for tests.
 */
function landingProbeEnabled({ isPrimary, boolFlag = require('../env-flags').boolFlag } = {}) {
  return isPrimary === true || boolFlag('CTM_LANDING_PROBE', false) === true;
}

function probeRepoWithCli({ repo, branches }) {
  const names = Array.isArray(branches) ? branches : [];
  const args = ['status', '--json', '--repo', repo, '--radar-for', names.join(',')];
  return runCli(args, { cwd: repo, timeoutMs: PROBE_TIMEOUT_MS });
}

/**
 * The three optional passthrough flags, built in ONE pure place so the exact argv is
 * assertable without a child process. Only non-empty strings count — and with none of them the array
 * is the historical `['submit', '--json']` byte-for-byte, so no existing caller's CLI invocation
 * changes. The server does NOT validate the level or the reason: the CLI is the one validator, and
 * its exit 2 already maps to HTTP 400 below. `branch` is the one exception: the handler refuses a
 * name that is not a ref (`branch_invalid`) before it ever builds an argv.
 */
function landSubmitArgv({ branch, priority, reason } = {}) {
  const optional = (name, value) => (typeof value === 'string' && value ? [`--${name}`, value] : []);
  return [
    'submit', '--json',
    ...optional('priority', priority),
    ...optional('reason', reason),
    ...optional('branch', branch),
  ];
}

/**
 * Is the box the child will run on a MIRROR (so its submit forwards, and needs the
 * forwarding bound)? Read ASYNCHRONOUSLY on purpose: `lib/landing/integrator.js#role` answers the
 * same question with an `execFileSync`, and this module runs on CTM's main thread, where a new
 * synchronous child is exactly what bin/main-thread-lint.js exists to refuse.
 *
 * The DECISION is not duplicated — `integratorOf` / `isIntegrator` are the landing library's own pure
 * functions. Only the two facts they need are read here: the committed `.ctm.json` (`landing.integrator`)
 * and the clone's local `landing.boxId`, both through the async git runner the owner-merge door
 * already uses. Anything unreadable falls back to the integrator bound, i.e. exactly today's
 * behaviour, so a broken read can only ever produce the old timeout.
 */
async function submitChildTimeoutMs(cwd, { readFile = fsp.readFile, execFileAsync = null } = {}) {
  try {
    const raw = await readFile(path.join(cwd, '.ctm.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const integratorId = integrator.integratorOf(parsed && parsed.landing);
    if (!integratorId) return SUBMIT_TIMEOUT_MS;
    const { createGitRunner } = require('../program/main-divergence');
    const run = execFileAsync || util.promisify(execFile);
    const git = createGitRunner(run);
    let boxId = null;
    try {
      boxId = (await git(cwd, ['config', '--get', 'landing.boxId'])).trim() || null;
    } catch {
      /* expected: an unset key exits 1, which is "this clone has not identified itself" — a mirror */
      boxId = null;
    }
    return integrator.isIntegrator({ integrator: integratorId }, boxId) ? SUBMIT_TIMEOUT_MS : FORWARD_SUBMIT_TIMEOUT_MS;
  } catch (error) {
    /* REPORT: no readable `.ctm.json`, or no usable git — there is no integrator to compare against,
       so the box is treated as one and the historical bound is used (never a shorter one) */
    return SUBMIT_TIMEOUT_MS;
  }
}

async function submitWithCli({ cwd, sessionId, branch, priority, reason, timeoutMs = null, admission = null }) {
  const limit = Number.isFinite(timeoutMs) ? timeoutMs : await submitChildTimeoutMs(cwd);
  // The ONE environment the server hands a submit child beside its session id — the
  // owner-grant admission the guard just proved. The CLI (lib/landing/publication-hold-cli.js) accepts it
  // only when its `programId` equals the lane marker's, so a stale admission for another program cannot
  // admit a held lane, and the record it writes (job.publicationAdmission) names the grant.
  const env = {};
  if (sessionId) env.CTM_SESSION_ID = String(sessionId);
  if (admission) env.CTM_LANDING_PUBLICATION_ADMISSION = JSON.stringify(admission);
  return runCli(landSubmitArgv({ branch, priority, reason }), {
    cwd,
    timeoutMs: limit,
    env: Object.keys(env).length ? env : null,
  });
}

// The fix: an optional `worktree` names ANOTHER worktree of the CALLER SESSION's own
// repository for the submit to run in. The path must exist (realpath, so a symlinked/relative
// spelling resolves to the real checkout) AND name a git worktree whose common dir equals the
// session worktree's common dir — a path in a foreign repository is refused rather than silently
// ignored (allowing it would queue nothing the caller asked for, or worse, a different repo).
//
// ASYNC and brokered, like readOwnerMergeFacts: the git reads go through lib/process-launch.js's
// promisified execFile and lib/program/main-divergence.js#createGitRunner (the ONE async runner the
// owner-merge door already uses), so no synchronous git runs on this thread.
//
// A failure is a typed `worktree_invalid` / `worktree_foreign_repo` the route maps to 400; the code
// rides on `error.worktreeCode` so the caller never has to read a message to tell them apart.
async function resolveSubmitWorktree({ cwd, worktree, execFileAsync = null } = {}) {
  const { createGitRunner } = require('../program/main-divergence');
  const run = execFileAsync || util.promisify(execFile);
  const git = createGitRunner(run);
  const fail = (code, message, extra) => {
    const error = new Error(message);
    error.worktreeCode = code;
    if (extra) Object.assign(error, extra);
    return error;
  };
  let real;
  try {
    real = await fsp.realpath(worktree);
  } catch (error) {
    // HANDLE: a path that cannot be resolved (missing, permission) is this door's own refusal.
    throw fail('worktree_invalid', `worktree ${JSON.stringify(worktree)} does not exist`, { worktree, cause: error });
  }
  let passedCommon;
  try {
    passedCommon = (await git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  } catch (error) {
    // HANDLE: a directory that is not a git worktree at all is `worktree_invalid`.
    throw fail('worktree_invalid', `${real} is not a git worktree`, { worktree: real, cause: error });
  }
  const sessionCommon = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  if (!passedCommon || !sessionCommon || path.resolve(passedCommon) !== path.resolve(sessionCommon)) {
    throw fail('worktree_foreign_repo', `${real} is not a worktree of this session's repository`, { worktree: real, cwd, sessionCommon });
  }
  return real;
}

// --- The owner-directed merge --------------------------------------------------------------------

// Step 5: the receipt-bound merge child. Longer than a submit's — it may make a merge commit
// and settle the branch's queued job — and it is NOT the agent-facing path (`land merge
// --owner-directed` is the front door in lib/landing/owner-merge-client.js).
const OWNER_MERGE_TIMEOUT_MS = 120000;

/**
 * The last-known-good landing CLI, when the
 * runner has recorded one, or null.
 *
 * ASYNC ONLY, and no synchronous landing library: the `git` is lib/program/main-divergence.js's
 * promisified runner (the one `readOwnerMergeFacts` already uses) and the record is read with
 * node:fs/promises. The module reused for the record's SHAPE — lib/landing/lkg-exec.js#lkgCliForRecord
 * — is node-builtins only by construction and takes its filesystem from the caller, so loading it here
 * cannot pull a synchronous git child onto this thread.
 *
 * Every failure is "no record": a missing file, a garbled one, a checkout that is gone. The caller
 * then runs its own CLI, which is exactly the earlier behaviour.
 */
async function lkgCliFor(cwd, { execFileAsync = null, readFile = fsp.readFile, access = fsp.access } = {}) {
  try {
    const { createGitRunner } = require('../program/main-divergence');
    const git = createGitRunner(execFileAsync || util.promisify(execFile));
    const common = String(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (!common) return null;
    const lkgExec = require('../landing/lkg-exec');
    const record = JSON.parse(await readFile(path.join(lkgExec.lkgRootOf(common), lkgExec.CURRENT_FILENAME), 'utf8'));
    const cli = lkgExec.lkgCliForRecord(common, record);
    if (!cli) return null;
    await access(cli);
    return cli;
  } catch (error) {
    /* expected: no record, a torn record, no git, or a recorded checkout that is gone — the caller
       keeps its own CLI */
    return null;
  }
}

/**
 * Step 5: the receipt-bound merge child, run from the last-known-good CLI when one is recorded.
 *
 * The whole point of this verb is to undo a landing change that broke the CLI (`land` started
 * throwing `repo_not_trusted`, including the merge of its own revert), so a
 * recorded LKG wins over the CLI in this checkout — a main whose bin/land.js cannot even PARSE still
 * merges a revert. With no record the behaviour is byte-for-byte the historical one.
 *
 * `landEnv` is the caller's `LAND_*` allowlist from the owner-merge request body, already
 * validated by the handler; it rides on top of the env `runCli` already built.
 */
async function landMergeWithCli({ cwd, receiptId, sessionId, landEnv = null, ...lkgOptions }) {
  const lkgCli = await lkgCliFor(cwd, lkgOptions);
  const extra = { ...(landEnv || {}) };
  if (sessionId) extra.CTM_SESSION_ID = String(sessionId);
  return runCli(['merge', '--receipt', String(receiptId), '--json'], {
    cwd,
    cliPath: lkgCli || CLI_PATH,
    timeoutMs: OWNER_MERGE_TIMEOUT_MS,
    env: Object.keys(extra).length ? extra : null,
  });
}

// lib/landing/git.js's own `landingError` shape — a plain Error carrying `.code` — reproduced in two
// lines instead of requiring that module on the server thread: the whole point is that the
// owner-merge door no longer loads the synchronous landing library (its `spawnSync` git) at all.
// The route reads only `.message` (502 `repo_facts_failed`); `.code` is what a caller asserts on.
function gitFactsError(message, extra) {
  const error = new Error(message);
  error.code = 'git_failed';
  if (extra) Object.assign(error, extra);
  return error;
}

/**
 * The repository facts the receipt and the authority check need. ASYNC, BROKERED, and free of
 * any synchronous git.
 *
 * Where this used to run ~19 synchronous git children on the CTM main thread — freezing every other
 * request for that long — every read now goes through lib/process-launch.js's promisified
 * execFile (the boot-time spawn broker, `--no-optional-locks`, no-prompt env, 10 s / 1 MiB bounds),
 * and the `target` comes from lib/program/main-divergence.js#readLandingPolicy: the landing policy
 * reduced to the two facts this door uses, with no tracked/ignored-path validation and no
 * synchronous library. The requirements are loaded lazily, so a deployment that never calls the
 * owner-merge door never loads them; the module graph it does load holds no synchronous git.
 *
 * The behaviour difference is intended: only an invalid `landing.target`/`landing.publish` refuses
 * this door now. A `.ctm.json` whose `landing.regenerate` globs name nothing is caught by the merge
 * itself (`land merge --owner-directed`, a CLI child), which validates the whole policy.
 *
 * `branch` names another local branch (`--branch`); absent, the worktree's own checkout answers —
 * resolved with `git.currentBranch` (plumbing: `symbolic-ref -q --short HEAD`), never with
 * `revParse(cwd, '--abbrev-ref HEAD')`, which passes the option string as ONE argv element and can
 * only fail (: every no-`--branch` owner-merge answered 502 `repo_facts_failed`). A
 * detached HEAD has no branch to name and is the typed `detached_head` refusal, not a merge of the
 * literal `HEAD`.
 * Only the committed tip is reported: `dirty` is `git status --porcelain --untracked-files=no`
 * non-empty, i.e. tracked modifications are REPORTED, never merged. A git step that fails
 * THROWS a typed `git_failed` error; the route maps it to 502 `repo_facts_failed`.
 *
 * A NAMED branch may be checked out in a linked worktree rather than in the
 * session's own checkout. The receipt's executor (`lib/landing/owner-merge.js#receiptRefusal`) proves
 * the executing checkout is on the receipt's branch, so the execution directory is resolved here —
 * `lib/landing/owner-merge-worktree.js` binds the named ref to its ONE verified existing checkout —
 * and every fact below is then read THERE. `executionCwd` is additive and internal: it is never
 * supplied by the HTTP client (the handler ignores a body `executionCwd`), and with no `branch` it is
 * exactly the caller's `cwd`, so the no-`--branch` behaviour is unchanged. Binding problems THROW
 * their own fixed codes (`branch_worktree_unavailable` / `_ambiguous` / `_changed`, mapped to 409 by
 * the route); a genuine git read failure still propagates as `git_failed` (502).
 *
 * @param {{cwd:string, branch?:string|null, execFileAsync?:Function}} args
 * @returns {Promise<{common:string, branch:string, tip:string, target:string, dirty:boolean,
 *   executionCwd:string}>}
 */
async function readOwnerMergeFacts({ cwd, branch = null, execFileAsync = null } = {}) {
  // Required lazily, like every other landing dependency of this door: the module is small and pure,
  // but a deployment that never merges from the UI should not pay for it at boot.
  const { createGitRunner, readLandingPolicy, resolveMainBranchAsync } = require('../program/main-divergence');
  const run = execFileAsync || util.promisify(execFile);
  const git = createGitRunner(run);
  const common = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  const namedBranch = typeof branch === 'string' && branch ? branch : null;
  let effective = namedBranch;
  if (!effective) {
    try {
      effective = (await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'])).trim() || null;
    } catch (error) {
      // HANDLE: `symbolic-ref -q` exits 1 exactly when HEAD is not a symbolic ref (detached);
      // any other failure is a git failure the route reports as 502.
      if (!error || error.code !== 1) throw gitFactsError(`cannot read the current branch in ${cwd}`, { cwd, cause: error });
    }
    if (!effective) {
      const detached = new Error('HEAD is detached; pass --branch <ref>');
      detached.code = 'detached_head';
      detached.cwd = cwd;
      throw detached;
    }
  }
  // The checkout the merge must run in — the named branch's own worktree when one was
  // named, the caller's cwd otherwise (and then no listing is run at all). Runs BEFORE the reads
  // below so tip/status/policy all describe the directory the CLI will actually execute in.
  const executionCwd = await resolveOwnerMergeWorktree({ cwd, branch: namedBranch, common, git });
  let tip;
  try {
    tip = (await git(executionCwd, ['rev-parse', '--verify', effective])).trim();
  } catch (error) {
    // HANDLE: an unresolvable revision is this door's own typed refusal (the message the route
    // reports as the 502 detail), never an untyped rejection.
    throw gitFactsError(`cannot resolve revision ${JSON.stringify(effective)} in ${executionCwd}`, {
      rev: effective, cwd: executionCwd, cause: error,
    });
  }
  const status = await git(executionCwd, ['status', '--porcelain', '--untracked-files=no']);
  const top = (await git(executionCwd, ['rev-parse', '--show-toplevel'])).trim();
  const policy = await readLandingPolicy(top, { execFileAsync: run });
  const target = policy.target === null ? await resolveMainBranchAsync(top, run) : policy.target;
  return {
    common,
    branch: effective,
    tip,
    target,
    dirty: String(status || '').trim() !== '',
    executionCwd,
  };
}

/**
 * Production owner-words evidence for a session: the ONE reader, bound to this process's
 * `dbModule` by `lib/api/programs.js` — its `configure({ dbModule })` re-exports the 3-argument form
 * (`productionOwnerEvidence`, lib/api/programs.js:1366), so no second binding, and no second
 * authority, exists here. Required lazily: `lib/api/programs.js` is a large module and this door is
 * the only caller.
 *
 * A reader that THROWS is never an allow: the handler answers 503 `evidence_unavailable`.
 */
function productionOwnerEvidenceForSession() {
  const programsApi = require('./programs');
  return (sessionId, sinceIso) => programsApi.productionOwnerEvidence(sessionId, sinceIso);
}

/**
 * The detached runner (the "Run queue" button): `land run --once` in its own process group,
 * unref'd, stdio ignored — it claims the per-repository lease itself, so a racing second child
 * simply exits. Never in-process: the drain loop runs gates for as long as they take.
 *
 * Runner lifetime (incident): on a systemd host this endpoint's child is in ctm.service's
 * cgroup, so a CTM restart reaps it mid-gate exactly as it reaped the CLI's. The decision (and the
 * argv) therefore comes from lib/landing/runner-launch.js's PURE planner — `planRunnerLaunch`, which
 * reads no filesystem, spawns nothing and talks to no service — and this function only spawns what
 * the plan names. The API deliberately does NOT call `launchRunner`: that one opens a log fd
 * synchronously and is the CLI's own shape.
 *
 * `platform`/`env`/`spawn` are optional deps so a test can pin every branch with a fake child. There
 * is NO fallback: a plan that cannot start answers `failed: true` and the handler refuses (502)
 * instead of answering 202 as though a runner had started. Later asynchronous failures (an `error`
 * event, or a launcher that exits non-zero or on a signal — which says nothing about what the runner
 * did before that) are REPORTED once through `onRunnerError`, the 202 having already been sent, and
 * are never replaced by a second, in-cgroup child.
 */
function spawnDetachedRunner({ repo, platform = process.platform, env = null, spawn = defaultSpawn } = {}) {
  const childEnv = env || cliEnv();
  const plan = runnerLaunch.planRunnerLaunch({
    platform,
    env: childEnv,
    nodePath: process.execPath,
    script: CLI_PATH,
    runnerArgs: ONCE_RUNNER_ARGS,
  });
  let reported = false;
  // One report per launch, whatever the child does afterwards (an 'error' is normally followed by an
  // 'exit', and both would otherwise log the same failure twice).
  const report = (why) => {
    const reason = runnerLaunch.failureReason(why);
    if (reported) return reason;
    reported = true;
    const reportFn = _dep('onRunnerError');
    if (typeof reportFn === 'function') reportFn(reason);
    return reason;
  };
  let child;
  try {
    child = spawn(plan.command, plan.argv, { cwd: repo, env: childEnv, detached: true, stdio: 'ignore' });
  } catch (error) {
    // A launcher that cannot start at all is the HANDLER's to report: it still has a response to send.
    return { mode: plan.mode, scope: plan.mode === 'scope', pid: null, launchPid: null, unit: plan.unit, failed: true, reason: runnerLaunch.failureReason(error) };
  }
  // A detached child reports a bad cwd/executable as an 'error' EVENT, not a throw; without a
  // listener it would be an uncaught exception in the server. The caller has already answered 202,
  // so this path can only report — and, unlike the CLI, it must not write a log file on this thread.
  child.on('error', (error) => report(error));
  child.on('exit', (code, signal) => {
    if (code !== 0 || signal) report(signal ? `signal ${signal}` : `exit ${code}`);
  });
  child.unref();
  return {
    mode: plan.mode,
    scope: plan.mode === 'scope',
    // In the scope shape the launcher PID is NOT the process that holds the lease, so nothing here
    // may present it as the runner (the CLI's `runnerPid` rule, on the HTTP surface).
    pid: plan.mode === 'scope' ? null : (typeof child.pid === 'number' ? child.pid : null),
    launchPid: typeof child.pid === 'number' ? child.pid : null,
    unit: plan.unit,
    failed: false,
    reason: null,
  };
}

// --- handlers -----------------------------------------------------------------------------------

function _probe(args) {
  const probe = _dep('probeLanding');
  return (typeof probe === 'function' ? probe : probeRepoWithCli)(args);
}

// The STATUS route is a GET whose probe starts a
// `node bin/land.js status --radar-for...` CLI child (probeRepoWithCli,:270) and fills the
// repository's radar cache under `<repo>/.git/landing`. Both are DERIVED from repository state --
// no lease, no queue action, nothing an outside page can steer beyond asking for a repository that
// is already a live session's -- so the write itself is harmless and is reviewed in
// tests/get-writers-census.test.js's GET_WRITERS_REVIEWED. What is NOT harmless is the RATE: an
// outside page can fire blind GETs, and one GET per request means one CLI child per request. This
// coalescer bounds that: while a probe for a repository is in flight, every caller joins it (the
// tracking runtime's own single-flight slot does the same one layer down), and for
// PROBE_COALESCE_MS after it settles the settled answer is reused instead of starting another
// child. A different repository is never served another repository's payload -- the key is the
// caller's own `repo` string.
//
// `configure()` clears the cache, so a re-configured API (tests, a dev reload) never serves a
// previous configuration's payload.
const PROBE_COALESCE_MS = 3000;
let _probeCoalesce = null; // { repo, settledAt, promise }

function _probeCoalesced(args) {
  const repo = typeof args.repo === 'string' ? args.repo : '';
  const now = Date.now();
  const cached = _probeCoalesce;
  if (cached && cached.repo === repo
    && (cached.settledAt === 0 || (now - cached.settledAt) < PROBE_COALESCE_MS)) {
    return cached.promise;
  }
  const entry = { repo, settledAt: 0, promise: null };
  entry.promise = Promise.resolve()
    .then(() => _probe(args))
    .catch((error) => ({
      ok: false,
      payload: null,
      error: { code: (error && error.code) || 'landing_probe_failed', message: (error && error.message) || String(error) },
    }))
    .then((result) => { entry.settledAt = Date.now(); return result; });
  _probeCoalesce = entry;
  return entry.promise;
}

function _describedSessions() {
  const list = _dep('liveSessions');
  const entries = typeof list === 'function' ? list() : null;
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.id !== undefined && entry.id !== null && entry.repo)
    .map((entry) => ({
      id: String(entry.id),
      repo: entry.repo,
      branch: typeof entry.branch === 'string' ? entry.branch : null,
      // The session's WORK TREE (`describeSession().path`). A caller may name either the repository's
      // common dir or one of its worktree paths (`?repo=` accepts both), and the two must resolve to
      // the same session set for the chip to be attributable.
      path: typeof entry.path === 'string' && entry.path ? entry.path : null,
    }));
}

// The sessions CTM will say are "on" this repository — the ones a landing chip can be attributed to.
// A caller may name the repository by its common dir OR by one of its worktree paths, and the probe
// echoes the repository's real common dir back, so the caller's names and the probe's answer are both
// consulted: only one of them has to line up for every session of that repository to be included.
// Comparison is textual first (the runtime keys its own cache the same way) with a resolved-path
// fallback for the caller's own spelling.
function _sessionsForRepo(...repos) {
  const wanted = repos.filter((value) => typeof value === 'string' && value);
  if (!wanted.length) return [];
  const sessions = _describedSessions();
  const names = (entry) => [entry.repo, entry.path].filter((value) => typeof value === 'string' && value);
  const exact = sessions.filter((entry) => names(entry).some((value) => wanted.includes(value)));
  const matching = exact.length
    ? exact
    : sessions.filter((entry) => names(entry).some((value) => wanted.some((repo) => path.resolve(value) === path.resolve(repo))));
  return matching.map((entry) => ({ id: entry.id, branch: entry.branch }));
}

// `?session=<id>` with no `?repo=`: the repository comes from the session's own git snapshot. A
// session CTM cannot describe yet falls back to its worktree path, which the CLI resolves itself
// (`git rev-parse --show-toplevel`) — the same arm as an explicit `?repo=` path.
function _repoForSession(sessionId) {
  if (!sessionId) return null;
  const described = _describedSessions().find((entry) => entry.id === String(sessionId));
  if (described) return described.repo;
  const lookup = _dep('sessionById');
  const session = typeof lookup === 'function' ? lookup(sessionId) : null;
  if (!session) return null;
  const dir = _dep('worktreePathForSession');
  const candidate = typeof dir === 'function' ? dir(session) : (session.worktree_path || session.cwd);
  return typeof candidate === 'string' && candidate ? candidate : null;
}

async function handleLandingStatus(req, res, url) {
  // `?session=<id>&cached=1` (the Memda context hint): the session's view exactly as the last sweep
  // left it, with no CLI child — a preflight on every agent turn must not start a radar probe.
  if (_query(url, 'cached') === '1') return _sendCachedLanding(res, _query(url, 'session'));
  const repo = _query(url, 'repo') || _repoForSession(_query(url, 'session'));
  if (!repo) return _send(res, 404, { ok: false, error: 'repo_unknown' });
  // Coalesced, so an outside page's GET cannot start one CLI child per call
  // (see `_probeCoalesced`). The payload is unchanged; only the spawn rate is bounded.
  const probe = await _probeCoalesced({ repo, sessions: _describedSessions() });
  if (!probe || probe.ok !== true) {
    const code = probe && probe.error ? probe.error.code : 'landing_probe_failed';
    // `not_a_repo` is the CLI's own refusal for a path git cannot resolve — the one case the caller
    // can fix by naming a different repository, so it is a 404 and not a server fault.
    if (code === 'not_a_repo') return _send(res, 404, { ok: false, error: 'repo_unknown', detail: probe.error });
    return _send(res, 502, { ok: false, error: 'landing_probe_failed', detail: (probe && probe.error) || null });
  }
  const payload = probe.payload || {};
  // The probe answers with the repository's real common dir, which is how every session description
  // names it; the caller's own spelling is consulted too, so `?repo=<worktree path>` attributes the
  // whole repository rather than only the worktree it happened to name.
  const body = landingStatusForRepo(payload, _sessionsForRepo(repo, payload.repo));
  return _send(res, 200, { ok: true, repo: payload.repo || repo, ...body });
}

function _sendCachedLanding(res, sessionId) {
  if (!sessionId) return _send(res, 400, { ok: false, error: 'session_required' });
  const read = _dep('cachedLandingForSession');
  const cached = typeof read === 'function' ? read(String(sessionId)) : null;
  if (!cached) return _send(res, 404, { ok: false, error: 'session_unknown' });
  const forSession = cached.view ? { [String(sessionId)]: cached.view } : {};
  return _send(res, 200, { ok: true, cached: true, repo: cached.repo || null, forSession });
}

async function handleLandingRun(req, res) {
  let body;
  try {
    body = await _readBody(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const repo = typeof body.repo === 'string' && body.repo
    ? body.repo
    : (body.session ? _repoForSession(String(body.session)) : null);
  if (!repo) return _send(res, 404, { ok: false, error: 'repo_unknown' });
  // The lease is the queue's own truth, and it is read from the same probe the status route uses:
  // one runner per repository means "is one live?" is answered by the record holder, not by a guess.
  // This is a POST: it keeps the uncoalesced read, so a run always sees the current lease.
  const probe = await _probe({ repo, sessions: _describedSessions() });
  if (!probe || probe.ok !== true) {
    const code = probe && probe.error ? probe.error.code : 'landing_probe_failed';
    if (code === 'not_a_repo') return _send(res, 404, { ok: false, error: 'repo_unknown', detail: probe.error });
    return _send(res, 502, { ok: false, error: 'landing_probe_failed', detail: (probe && probe.error) || null });
  }
  const runner = probe.payload && probe.payload.runner ? probe.payload.runner : null;
  if (runner && runner.alive === true) return _send(res, 409, { ok: false, error: 'runner_live', runner });
  const spawnRunner = _dep('spawnRunner');
  const started = (typeof spawnRunner === 'function' ? spawnRunner : spawnDetachedRunner)({ repo });
  // A launcher that could not start is NOT a started runner: 502 with a typed code, never the 202
  // below (which promises a runner and a pid).
  if (started && started.failed === true) {
    return _send(res, 502, { ok: false, error: 'runner_launch_failed', reason: started.reason || null });
  }
  return _send(res, 202, { ok: true, started: true, pid: started ? started.pid : null });
}

// `priority` / `reason` are optional and unvalidated here (the CLI owns level-validity
// and the reason requirement). A key that is absent (or null, how JSON spells "not sent") is simply
// left out of the call, so a request without them reaches the run dependency — and the CLI argv —
// exactly as it did before this change. A key that is present with a non-string value is the one thing
// the server can answer itself: the CLI would see a coerced `[object Object]`, so it is a 400 here.
function _optionalSubmitField(body, name) {
  const value = body[name];
  if (value === undefined || value === null) return { invalid: false, present: false };
  if (typeof value !== 'string') return { invalid: true, present: true };
  return { invalid: false, present: true, value };
}

// `--branch` is the one submit field the server refuses itself, because a name the CLI cannot
// resolve is a repo-level `git_failed` that reads like a queue problem. The rule is
// `git check-ref-format --allow-onelevel`'s, minus the parts git only applies to `refs/...` paths: a
// non-empty name, no whitespace or ASCII control character, none of `~ ^: ? * [ \`, no `..`, no
// `@{`, no leading/trailing `/` or `.`, no empty or dot- or `.lock`-terminated component. A
// well-formed name that names nothing is still the CLI's own refusal, not ours.
const BRANCH_REF_CHARS = /[\s\x00-\x1f\x7f~^:?*[\\]/;
// The ONLY environment a caller may hand the owner-merge child.
//
// The owner-directed merge of the reverting commit ran `land merge --receipt` from
// main's land.js (`runCli` in this file), and the emergency `LAND_MERGE_PIN_CHECK=0` the EM had
// exported never reached that child — `runCli`'s env is CTM's own process env. `landEnv` on the
// request body is the sanctioned way to hand the child a landing flag, and this is its whole
// surface: `LAND_*` names, string values, a fixed character set, and nothing else. A name or value
// the allowlist does not cover is REFUSED BY NAME (`land_env_invalid`) — never silently dropped,
// and no other environment key can enter the child this way.
const LAND_ENV_KEY_RE = /^LAND_[A-Z0-9_]{1,64}$/;
const LAND_ENV_VALUE_RE = /^[A-Za-z0-9_.:,=/-]{0,256}$/;

// `{ ok: true, env }` with `env` null when the body carries no `landEnv` (or an empty object), or
// `{ ok: false, key }` naming the offending key (null when the value is not an object of strings at
// all). Pure: no child, no filesystem.
function landEnvField(body) {
  const raw = body ? body.landEnv : undefined;
  if (raw === undefined || raw === null) return { ok: true, env: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, key: null };
  const env = {};
  for (const key of Object.keys(raw)) {
    if (!LAND_ENV_KEY_RE.test(key)) return { ok: false, key };
    const value = raw[key];
    if (typeof value !== 'string' || !LAND_ENV_VALUE_RE.test(value)) return { ok: false, key };
    env[key] = value;
  }
  return { ok: true, env: Object.keys(env).length ? env : null };
}

function isValidBranchName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (BRANCH_REF_CHARS.test(name)) return false;
  if (name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.startsWith('-')) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  return name.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

async function handleLandingSubmit(req, res) {
  let body;
  try {
    body = await _readBody(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const fields = {};
  for (const name of ['priority', 'reason']) {
    const field = _optionalSubmitField(body, name);
    if (field.invalid) return _send(res, 400, { ok: false, error: `${name}_invalid` });
    if (field.present) fields[name] = field.value;
  }
  // `branch` is optional and names the ref to land instead of the worktree's checked-out branch. An
  // empty string means "not sent" (the CLI's own `opts.values.branch || currentBranch` fallback); a
  // non-string or a name that is not a ref is refused here, never handed to the CLI.
  const branchField = _optionalSubmitField(body, 'branch');
  if (branchField.invalid) return _send(res, 400, { ok: false, error: 'branch_invalid' });
  if (branchField.present && branchField.value) {
    if (!isValidBranchName(branchField.value)) return _send(res, 400, { ok: false, error: 'branch_invalid' });
    fields.branch = branchField.value;
  }
  const sessionId = body.session === undefined || body.session === null ? null : String(body.session);
  if (!sessionId) return _send(res, 400, { ok: false, error: 'session_required' });
  const lookup = _dep('sessionById');
  const session = typeof lookup === 'function' ? lookup(sessionId) : null;
  if (!session) return _send(res, 404, { ok: false, error: 'session_unknown' });
  const dir = _dep('worktreePathForSession');
  const cwd = typeof dir === 'function' ? dir(session) : (session.worktree_path || session.cwd);
  if (typeof cwd !== 'string' || !cwd) return _send(res, 409, { ok: false, error: 'session_has_no_worktree' });
  // `worktree` is optional and names ANOTHER checkout of this session's own repository. A non-string
  // value is refused here (the CLI would see `[object Object]`); a real path is resolved and bound to
  // the session's repository below. Absent/empty means "the session's own worktree" (unchanged).
  const worktreeField = _optionalSubmitField(body, 'worktree');
  if (worktreeField.invalid) return _send(res, 400, { ok: false, error: 'worktree_invalid' });
  let executionCwd = cwd;
  if (worktreeField.present && worktreeField.value) {
    try {
      executionCwd = await resolveSubmitWorktree({ cwd, worktree: worktreeField.value });
    } catch (error) {
      const code = (error && error.worktreeCode) || 'worktree_invalid';
      return _send(res, 400, { ok: false, error: code, detail: (error && error.message) || '' });
    }
  }
  const run = _dep('runLandSubmit');
  // The program publication hold is decided HERE, on the request, BEFORE the CLI
  // child is started — so a held lane's submit is refused (409 `program_publication_held`) without ever
  // reaching the queue. The guard owns the lane/hold/grants reads and the async git facts; a pass or an
  // owner-grant admission are the only outcomes that start the child. A refused submit writes nothing.
  // The guard is optional (server/init/13.js supplies the real one); with none configured the submit is
  // exactly the earlier one.
  const guard = _dep('publicationHoldGuard');
  const verdict = typeof guard === 'function' ? await guard({ sessionId, cwd: executionCwd, branch: fields.branch || null }) : null;
  if (verdict && verdict.decision === 'deny') {
    return _send(res, 409, {
      ok: false,
      error: {
        code: verdict.reason || 'program_publication_held',
        message: verdict.message || '',
        ...(verdict.next_step ? { next_step: verdict.next_step } : {}),
      },
    });
  }
  // An admitted submit rides to the CLI as its env pair (CTM_LANDING_PUBLICATION_ADMISSION);
  // every other field is relayed exactly as before.
  const admission = verdict && verdict.decision === 'allow' && verdict.admission ? verdict.admission : null;
  // The CLI runs in the VERIFIED directory, so the job's `submittedBy.cwd` (the CLI writes it from
  // its own process cwd) names the worktree the caller asked for -- never the session's by surprise.
  const result = await (typeof run === 'function' ? run : submitWithCli)({
    cwd: executionCwd, sessionId, ...fields, ...(admission ? { admission } : {}),
  });
  if (result && result.ok === true) {
    // A program EM that lands in
    // its own session is doing lane-sized work, so the 200 gains ONE soft notice beside the CLI's own
    // payload — which is otherwise relayed verbatim (the MCP tool reads it through unchanged). Only a
    // successful submit counts: a refusal is not a landing, and nothing here is ever a refusal itself.
    // A payload that is not an object (the CLI printed nothing parseable) is passed through as before
    // rather than replaced by an object carrying only the notice.
    // Item = the checkout the submit actually ran in, realpath'd so two spellings of one
    // worktree are one item (a path that does not resolve keeps its raw form -- never a refusal).
    const emLaneWorkItem = {
      key: await fsp.realpath(executionCwd).catch(() => executionCwd),
      cwd: executionCwd,
    };
    const emLaneWork = await emLaneWorkField(sessionId, 'landing', _emLaneWorkDeps(), emLaneWorkItem);
    if (emLaneWork && result.payload && typeof result.payload === 'object') {
      return _send(res, 200, { ...result.payload, em_lane_work: emLaneWork });
    }
    return _send(res, 200, result.payload);
  }
  const exitCode = result ? result.exitCode : null;
  const payload = { ok: false, error: result && result.error ? result.error : { code: 'cli_failed', message: '' } };
  // The CLI's two refusal classes are genuinely different: 1 = a typed refusal the caller can read
  // and act on (duplicate submitter, unmerged paths, missing gates), 2 = a usage error in what we
  // asked for. Anything else (the child timed out, could not be started) is our fault, not theirs.
  if (exitCode === 2) return _send(res, 400, payload);
  if (exitCode === 1) return _send(res, 409, payload);
  return _send(res, 502, payload);
}

// --- POST /api/landing/owner-merge ----------------------------------------------------------------

// The `files` list of a conflict refusal, wherever the CLI put it (`error.files` in its own payload,
// `payload.files` at the top level). Never invented: no CLI answer, no list.
function _conflictFiles(result) {
  const error = result && result.error && typeof result.error === 'object' ? result.error : {};
  const payload = result && result.payload && typeof result.payload === 'object' ? result.payload : {};
  if (Array.isArray(error.files)) return error.files;
  if (Array.isArray(payload.files)) return payload.files;
  const nested = payload.error && typeof payload.error === 'object' ? payload.error : {};
  return Array.isArray(nested.files) ? nested.files : [];
}

/**
 * The owner-directed merge door. The ORDER is fixed, and every step refuses rather than
 * degrades: the flag, the caller session, its worktree, the repository facts, the owner-words
 * evidence, the (pure) attestation, the receipt, then the CLI that performs the move.
 *
 * Nothing here authorizes on an agent's claim: the quote is checked by CTM against CTM's own
 * transcript and ledger, and an evidence read that fails is a 503, never an allow.
 */
async function handleLandingOwnerMerge(req, res) {
  // The door is ON unless the flag says `0` (the env-flags parser's contract).
  if (require('../env-flags').strFlag('CTM_OWNER_DIRECTED_MERGE') === '0') {
    return _send(res, 404, { ok: false, error: 'owner_merge_disabled' });
  }
  let body;
  try {
    body = await _readBody(req);
  } catch {
    return _send(res, 400, { ok: false, error: 'invalid_json' });
  }
  const sessionId = body.session === undefined || body.session === null ? null : String(body.session);
  if (!sessionId) return _send(res, 400, { ok: false, error: 'session_required' });
  const { OWNER_WORDS_WINDOW_MS, MAX_QUOTE_CHARS } = require('../program/grants');
  const quote = typeof body.quote === 'string' ? body.quote : '';
  if (!quote.trim()) return _send(res, 400, { ok: false, error: 'quote_required' });
  if (quote.length > MAX_QUOTE_CHARS) return _send(res, 400, { ok: false, error: 'quote_too_long' });
  // `branch` names ANOTHER local branch; a name that is not a ref is refused here, never
  // handed to git. Absent/empty means "the worktree's own checkout".
  const branchField = _optionalSubmitField(body, 'branch');
  if (branchField.invalid) return _send(res, 400, { ok: false, error: 'branch_invalid' });
  const namedBranch = branchField.present && branchField.value ? branchField.value : null;
  if (namedBranch && !isValidBranchName(namedBranch)) return _send(res, 400, { ok: false, error: 'branch_invalid' });
  // The `LAND_*` allowlist the child may be handed. Validated HERE, before any receipt is
  // written or any git child is started, so a bad key can never reach the merge.
  const landEnv = landEnvField(body);
  if (!landEnv.ok) return _send(res, 400, { ok: false, error: 'land_env_invalid', key: landEnv.key });
  const lookup = _dep('sessionById');
  const session = typeof lookup === 'function' ? lookup(sessionId) : null;
  if (!session) return _send(res, 404, { ok: false, error: 'session_unknown' });
  const dir = _dep('worktreePathForSession');
  const cwd = typeof dir === 'function' ? dir(session) : (session.worktree_path || session.cwd);
  if (typeof cwd !== 'string' || !cwd) return _send(res, 409, { ok: false, error: 'session_has_no_worktree' });
  // The receipt needs the repository's common dir, branch, committed tip, target and dirty state
  // BEFORE the move; a repository that cannot answer those is not merged into (HANDLE, 502). A
  // detached HEAD is the one refusal the caller can act on — it names its own remedy (`--branch`),
  // so it is 409 and not the generic 502. The three binding codes are ALSO 409 — they
  // are refusals about where the named branch lives, and each has a remedy the caller can act on —
  // while every genuine git fault keeps its existing 502.
  const readFacts = _dep('readOwnerMergeFacts');
  let facts;
  try {
    facts = await (typeof readFacts === 'function' ? readFacts : readOwnerMergeFacts)({ cwd, branch: namedBranch });
  } catch (error) {
    const detail = (error && error.message) || String(error);
    const code = error && error.code;
    if (code === 'detached_head') return _send(res, 409, { ok: false, error: 'detached_head', detail });
    if (BINDING_CODES.includes(code)) return _send(res, 409, { ok: false, error: code, detail });
    return _send(res, 502, { ok: false, error: 'repo_facts_failed', detail });
  }
  // The facts reader must name the VERIFIED execution checkout. It is the one input the
  // HTTP body can never supply, and there is no fallback to the session worktree: a reader that does
  // not answer it is a facts failure (no receipt, no merge), never a silent merge in the wrong tree.
  const executionCwd = facts && typeof facts.executionCwd === 'string' ? facts.executionCwd : '';
  if (!executionCwd) {
    return _send(res, 502, { ok: false, error: 'repo_facts_failed', detail: 'the repository facts carry no verified execution checkout' });
  }
  // Step 2: the evidence window is OWNER_WORDS_WINDOW_MS. A THROW is 503, never an allow.
  // The reader is ASYNC and runs through the read pool, so the main-DB
  // request-zone guard can no longer be what refuses this door; a genuine read fault is still 503,
  // and the body now names the fault's own code (`cause`) instead of hiding it.
  const evidenceReader = _dep('ownerEvidence') || productionOwnerEvidenceForSession();
  let evidence;
  try {
    evidence = await evidenceReader(sessionId, new Date(Date.now() - OWNER_WORDS_WINDOW_MS).toISOString());
  } catch (error) {
    return _send(res, 503, { ok: false, error: 'evidence_unavailable', cause: (error && error.code) || 'unknown' });
  }
  const { attestOwnerMerge } = require('../landing/owner-merge-authority');
  const verdict = attestOwnerMerge({
    quote,
    branch: namedBranch,
    transcriptRows: evidence && evidence.transcriptRows,
    programmaticSubmissions: evidence && evidence.programmaticSubmissions,
  });
  // Step 3: the refusal is typed and NO receipt exists for it.
  if (!verdict || verdict.ok !== true) {
    return _send(res, 403, { ok: false, error: (verdict && verdict.reason) || 'quote_not_found' });
  }
  // Step 4: the receipt records the attested order; it is what the CLI is allowed to act on.
  const create = _dep('createReceipt');
  let receipt;
  try {
    const makeReceipt = typeof create === 'function' ? create : (args) => require('../landing/owner-merge').createReceipt(args);
    receipt = await makeReceipt({
      common: facts.common,
      session: sessionId,
      quote,
      rowRef: verdict.row_ref,
      saidAt: verdict.at,
      branch: facts.branch,
      tip: facts.tip,
      target: facts.target,
      dirty: facts.dirty,
      now: new Date(),
    });
  } catch (error) {
    return _send(res, 502, { ok: false, error: 'receipt_write_failed', detail: (error && error.message) || String(error) });
  }
  // Steps 5-6: the CLI performs the move; this thread only maps its exit code. It
  // runs in the VERIFIED execution checkout — the caller identity and the exact quote above are
  // unchanged, and the CLI's own `receiptRefusal` remains the race barrier.
  const spawnMerge = _dep('spawnLandMerge');
  const result = await (typeof spawnMerge === 'function' ? spawnMerge : landMergeWithCli)({
    cwd: executionCwd,
    receiptId: receipt && receipt.id,
    sessionId,
    // Only present when the body carried one, so the historical call shape (cwd/receiptId/
    // sessionId) is byte-for-byte unchanged for every caller that does not use it.
    ...(landEnv.env ? { landEnv: landEnv.env } : {}),
  });
  if (result && result.ok === true) return _send(res, 200, result.payload);
  const exitCode = result ? result.exitCode : null;
  if (exitCode === 3) return _send(res, 409, { ok: false, error: 'conflict', files: _conflictFiles(result) });
  if (exitCode === 1) {
    // The refusal is relayed with its typed code — and, for a
    // `derived_pins_red` refusal, with the per-check `reds` rows the CLI measured — so the caller
    // reads WHICH ceiling is red and WHICH command regenerates it without re-running the check.
    const reds = result && Array.isArray(result.reds) ? result.reds : null;
    return _send(res, 409, {
      ok: false,
      error: (result && result.error) || { code: 'cli_refused', message: '' },
      ...(reds ? { reds } : {}),
    });
  }
  return _send(res, 502, { ok: false, error: (result && result.error) || { code: 'cli_failed', message: '' } });
}

function register() {
  registerApiRoutes('landing', [
    { method: 'GET', path: '/api/landing/status', handler: (req, res, url) => handleLandingStatus(req, res, url) },
    { method: 'POST', path: '/api/landing/run', handler: (req, res) => handleLandingRun(req, res) },
    { method: 'POST', path: '/api/landing/submit', handler: (req, res) => handleLandingSubmit(req, res) },
    { method: 'POST', path: '/api/landing/owner-merge', handler: (req, res) => handleLandingOwnerMerge(req, res) },
  ]);
  // The program publication-hold routes (GET/POST /api/programs/:id/publication-hold) live
  // in `lib/api/program-publication-hold.js` (its own module — `lib/api/programs/` is a frozen split)
  // and are registered by the boot pass, server/init/13.js, right after this call. They are NOT
  // registered here: api-router.js only dispatches, and keeping the require out of this module keeps the
  // guard/hold graph off the many tests that only load lib/api/landing.js.
}

module.exports = {
  configure,
  register,
  handleLandingStatus,
  handleLandingRun,
  handleLandingSubmit,
  probeRepoWithCli,
  PROBE_COALESCE_MS,
  landingProbeEnabled,
  submitWithCli,
  landSubmitArgv,
  resolveSubmitWorktree,
  handleLandingOwnerMerge,
  landMergeWithCli,
  lkgCliFor,
  landEnvField,
  readOwnerMergeFacts,
  productionOwnerEvidenceForSession,
  OWNER_MERGE_TIMEOUT_MS,
  spawnDetachedRunner,
  interpretCliResult,
  cliEnv,
  GIT_CONTEXT_ENV_KEYS,
  CLI_PATH,
  PROBE_TIMEOUT_MS,
  SUBMIT_TIMEOUT_MS,
  // The forwarded-submit bound and the role read behind it, exported for the tests.
  FORWARD_SUBMIT_TIMEOUT_MS,
  submitChildTimeoutMs,
};
