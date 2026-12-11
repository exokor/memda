'use strict';

// The RECEIVER of
// the purpose-scoped hub-bridge op `landing.forward` — the integrator's half of a mirror's forward.
// `lib/landing/forward-pool-transport.js` is the mirror's half.
//
// Why a new op instead of the general-purpose relay ops: a forward used to ride `fs.put` + `exec`,
// both tier `exec`, which this machine only allows behind a user grant — so every forward depended on
// an owner click on every box. A forward is
// ONE narrow act — take a git bundle and a proofs packet, run `land import` — so it gets one op, tier
// `none`, whose handler checks its own preconditions, exactly like every `program.*` and `ask.*` op.
//
//   ONE fixed argv, never a command and never a shell: execFile(process.execPath, [<repo>/…/bin/
//       land.js, 'import', '--repo', repo, '--bundle', <inbox>/bundle, '--proofs', <inbox>/proofs.json,
//       '--from', from, '--json', '--by-machine', <caller>, ('--session', session)?]), cwd <repo>,
//       120 s timeout, 1 MiB maxBuffer. The argv is literals plus validated segments — a caller can
//       never add an argument.
//       The op's OTHER child is its read-only twin, stage `inspect`: the same execFile of
//       `<repo>/<CTM_DIR>/bin/land.js inspect <jobId> --repo <repo>`, 30 s, so a mirror's `land wait`
//       reads the state of the job it forwarded through the SAME op instead of an `exec` grant. It
//       writes nothing, and returns the same `{status, stdout, stderr}` the import answers with.
//   The inbox is DERIVED: <dataDir>/landing-inbox/<from>/<jobId>/{bundle,proofs.json}. The caller
//       names neither the directory nor the file — `file` is the enum 'bundle' | 'proofs'. The
//       chunked write path (part file, whole-file SHA-256, atomic rename, sweep, 64 MiB) is
//       lib/hub-bridge-put-op.js's `createChunkedInbox`, the same one `fs.put` uses.
//   The receiver authorizes on facts it OWNS: the caller identity is `callCtx.machineInstanceId`
//       (never an args field — a forged `args.byMachine` is ignored), and `repo` must realpath to a
//       directory holding a `.ctm.json` whose committed config names THIS box as the integrator. That
//       last fact is read ASYNCHRONOUSLY, from one child: `land integrator status --json` — never from
//       `requireIntegrator`/`loadTargetLandingConfig`, which shell out to git SYNCHRONOUSLY and would
//       block CTM's event loop once per 160 KiB chunk (the production stall class this avoids). The
//       verdict is cached per realpath for `FORWARD_ROLE_CACHE_MS`, so a probe/chunk/commit sequence
//       costs exactly one child.
//   Nothing here reads or writes a trust file: the owner's `never` still refuses at the relay
//       route (lib/api/hub-bridge.js), and no grant row is created for the allow path.
//   The ACTOR is recorded: `--by-machine` carries the verified caller, and `land import` stores it
//       as `job.forwarded.byMachine` beside `from`/`session` (RFC 8693's actor/subject pair).
//
// This module runs INSIDE the CTM server, so it requires nothing from the landing CLI: node built-ins,
// `../data-dir`, `../hub-bridge-put-op` (the shared inbox) and `../process-launch` (the launcher) only.
// Everything else — the role verdict, the import and the inspect — is a child process.
//
// Every refusal is `Object.assign(new Error(msg), { code })` with a name: `stage_invalid`,
// `repo_invalid`, `not_integrator`, `segment_invalid`, `session_invalid`, `file_invalid`, `too_large`
// (via the inbox), `files_missing`, `caller_invalid`, `import_failed`, `inspect_failed`, and
// stage `hold` — `program_invalid`, `held_invalid`, `at_invalid`, `reason_invalid`, `hold_failed`.
//
// The launcher is lib/process-launch's `execFile` — the same async, brokered drop-in node's
// `child_process.execFile` that lib/api/landing.js uses for ITS `land.js` child. It is a drop-in with
// the same `(file, argv, options, callback)` contract, so this op adds no main-thread native-launch
// site (bin/main-thread-lint.js: "launch through lib/process-launch instead") and the injected
// `deps.execFile` a test passes is called the same way. `shell` is deliberately NOT passed: node's
// execFile has no shell by default (`shell: false` is its default), the argv is an array rather than a
// command string, and lib/process-launch treats an explicit `shell` option as one it cannot broker.

const path = require('node:path');
const fs = require('node:fs');

const { getDataDir } = require('../data-dir');
const { createChunkedInbox } = require('../hub-bridge-put-op');
const { execFile: processExecFile } = require('../process-launch');

const FORWARD_OP = 'landing.forward';
const FORWARD_OP_VERSION = 1;
// The inbox root under the data dir, the two files it may hold, and their caps.
const FORWARD_INBOX_DIR = 'landing-inbox';
const FORWARD_FILES = Object.freeze({
  bundle: Object.freeze({ name: 'bundle', max: 64 * 1024 * 1024 }),
  proofs: Object.freeze({ name: 'proofs.json', max: 1024 * 1024 }),
});
// The one argv this op runs, and its bounds.
const FORWARD_IMPORT_TIMEOUT_MS = 120_000;
const FORWARD_IMPORT_MAX_BUFFER = 1 << 20;
// The READ-ONLY twin of the import — `land inspect <jobId> --repo <repo>` — which a mirror
// runs to follow a job it forwarded. It reads this box's queue and prints JSON, so it is bounded like
// a read (the role probe's own 30 s), never like a gate.
const FORWARD_INSPECT_TIMEOUT_MS = 30_000;
// Stage `hold` runs the SAME one-shot shape as `inspect` — a quick, boundable write (one
// `land hold-ledger record`) — so it takes the same 30 s bound.
const FORWARD_HOLD_TIMEOUT_MS = 30_000;
// The role probe is one short-lived child, and its verdict is trusted for a minute — long enough
// that a probe/chunk/commit sequence costs ONE child, short enough that a `land integrator identify`
// on the box is honoured without a CTM restart.
const FORWARD_ROLE_TIMEOUT_MS = 30_000;
const FORWARD_ROLE_CACHE_MS = 60 * 1000;
const FORWARD_STAGES = Object.freeze(['probe', 'chunk', 'commit', 'import', 'inspect', 'abort', 'hold']);
// The ref-path segment rule lib/landing/forward.js validates `from`/`jobId` with (SEGMENT_RE
// there), and the two session shapes `land import --session` accepts:
//   - a caller CTM STARTED is a uuid (`FORWARD_SESSION_RE`), passed through unchanged;
//   - a caller CTM did NOT start is `ext:<harness>:<id>`, which the op QUALIFIES
//     with the link identity before it reaches the CLI.
const FORWARD_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORWARD_SESSION_RE = /^[0-9a-f-]{8,64}$/;
// Stage `hold`'s own bounds. A program id / box id is an opaque token-ish string
// (`<host>-<name>`); the reason that rides the ledger entry is bounded so one hold cannot bloat it.
const FORWARD_HOLD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORWARD_HOLD_REASON_MAX = 500;
// The ONE ext-caller id shape (a single definition site).
const { EXT_CALLER_ID_RE } = require('./ext-caller');
// The CTM project directory inside the tools checkout, derived (never a literal) so the OSS export
// (`packages/ctm`) resolves too — the same `__dirname` walk lib/landing/forward.js does, so
// `importArgv` and this op name the SAME CLI.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CTM_DIR = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')).split(path.sep).join('/');

// The process-wide role cache a caller that passes no `roleCache` of its own gets (the CTM server is
// the only production caller, and it registers once). `registerForwardOps` builds its own Map, so a
// test can hold two registrations apart.
const ROLE_CACHE = new Map();

/** A refusal as the lane speaks it: the code rides the error (lib/hub-bridge.js maps it by name). */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** One ref-path segment (`from`, `jobId`), or `segment_invalid`. */
function segment(value, label) {
  const text = typeof value === 'string' ? value : '';
  if (!FORWARD_SEGMENT_RE.test(text)) {
    throw _namedError('segment_invalid', `${label} ${JSON.stringify(value)} is not a plain ref-path segment`);
  }
  return text;
}

/**
 * The forwarding session, when the caller gives one. Two accepted shapes:
 *   - a uuid (`FORWARD_SESSION_RE`) is the caller's own CTM-started session — returned UNCHANGED, so a
 *     uuid caller takes exactly today's code path;
 *   - an `ext:<harness>:<id>` id (a caller CTM did not start) is qualified with `machine` — the LINK
 *     identity (`ctx.machineInstanceId`), NEVER an args field — so the re-tip key `ownActiveJob(root,
 *     session, branch)` (lib/landing/submit.js) separates machines: a bare id would let machine M
 *     re-tip machine N's job if it guessed N's id.
 * Anything else — including a caller-supplied qualifier (`ext:…@other`) — is `session_invalid`.
 */
function sessionId(value, machine) {
  const text = typeof value === 'string' ? value : '';
  if (FORWARD_SESSION_RE.test(text)) return text;
  // The hub-is-target relay runs the op as `<caller>#relay-self` (lib/hub-bridge-relay-ops.js step (d));
  // the qualifier names the MACHINE, so that lane suffix is dropped and every lane qualifies alike.
  if (EXT_CALLER_ID_RE.test(text)) return `${text}@${String(machine || '').replace(/#relay-self$/, '')}`;
  throw _namedError('session_invalid', `session ${JSON.stringify(value)} is not a session id`);
}

/** The file enum. Nothing but these two names can ever be written. */
function forwardFile(value) {
  const file = typeof value === 'string' ? value : '';
  if (!Object.prototype.hasOwnProperty.call(FORWARD_FILES, file)) {
    throw _namedError('file_invalid', `file must be 'bundle' or 'proofs' (got ${JSON.stringify(value)})`);
  }
  return file;
}

/**
 * Stage `hold`'s four validated payload values, checked BEFORE the argv is built so a malformed
 * call never starts a child. Each throws its own name: `program_invalid`, `held_invalid`, `at_invalid`,
 * `reason_invalid`.
 */
function holdProgramId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!FORWARD_HOLD_ID_RE.test(text)) {
    throw _namedError('program_invalid', `programId ${JSON.stringify(value)} is not a program id`);
  }
  return text;
}

function holdHeld(value) {
  if (value === true || value === false) return value;
  throw _namedError('held_invalid', `held must be a boolean (got ${JSON.stringify(value)})`);
}

/** The optional ISO `at` the entry carries; `null` when the caller gave none. */
function holdAt(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value);
  if (Number.isNaN(Date.parse(text))) {
    throw _namedError('at_invalid', `at ${JSON.stringify(value)} is not an ISO date`);
  }
  return text;
}

/** The optional reason; `''` when the caller gave none, refused past the ledger's own bound. */
function holdReason(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : String(value);
  if (text.length > FORWARD_HOLD_REASON_MAX) {
    throw _namedError('reason_invalid', `reason is longer than ${FORWARD_HOLD_REASON_MAX} characters`);
  }
  return text;
}

/**
 * The whole `hold` payload, validated in ONE place so a malformed call is refused BEFORE the repo
 * check and therefore before ANY child — the fixed `land hold-ledger record` argv is only ever built
 * from values that already passed. `at`/`reason` are optional and come back `null`/`''`.
 */
function holdPayload(args) {
  const programId = holdProgramId(args.programId);
  const held = holdHeld(args.held);
  const at = holdAt(args.at);
  const reason = holdReason(args.reason);
  const from = segment(args.from, 'the owning box id');
  return { programId, held, at, reason, from };
}

/** The op's dependencies, every one injectable (a unit test never touches the real data dir or clock). */
function forwardDeps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    dataDir: typeof d.dataDir === 'function' ? d.dataDir : getDataDir,
    execFile: typeof d.execFile === 'function' ? d.execFile : processExecFile,
    realpath: typeof d.realpath === 'function' ? d.realpath : fs.promises.realpath,
    stat: typeof d.stat === 'function' ? d.stat : fs.promises.stat,
    rm: typeof d.rm === 'function' ? d.rm : fs.promises.rm,
    // The op's clock: the role cache's expiry AND the inbox's stale sweep read it.
    now: typeof d.now === 'function' ? d.now : Date.now,
    roleCache: d.roleCache instanceof Map ? d.roleCache : ROLE_CACHE,
    inbox: d.inbox && typeof d.inbox === 'object' ? d.inbox : null,
  };
}

async function _statOrNull(deps, file) {
  try {
    return await deps.stat(file);
  } catch (error) {
    // REPORT via null: "there is nothing at this path" is the caller's answer (files_missing /
    // repo_invalid), and a permission fault reads the same way rather than as an op crash.
    return null;
  }
}

/**
 * One `execFile` child. The callback is the only exit path, so a caller always gets the
 * `{status, stdout, stderr}` shape `forward.js`'s `send()` already parses — `status` is the exit code
 * node reports, or `null` for a child that never exited normally (a timeout, a signal). A launcher
 * FAULT (ENOENT/EACCES, the broker's exit code, a stdio cap) is not a verdict any child produced, so
 * it is refused with `faultCode`.
 */
function runChild(argv, options, deps, faultCode) {
  return new Promise((resolve, reject) => {
    const done = (error, stdout, stderr) => {
      if (error && typeof error.code === 'string') {
        // REPORT: a launcher fault is not an exit status a child reported — name it rather than
        // dressing it as a forward verdict or a bare `op_failed`.
        reject(_namedError(faultCode, `${argv[0]} could not run: ${String((error && error.message) || error.code)}`));
        return;
      }
      resolve({
        status: error ? (Number.isInteger(error.code) ? Number(error.code) : null) : 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr || ''),
      });
    };
    try {
      deps.execFile(process.execPath, argv, options, done);
    } catch (error) {
      /* RETHROW as a named refusal: a synchronous throw here is a malformed call, never a verdict the
         child sent, so it must not reach the caller as a bare `op_failed`. */
      reject(_namedError(faultCode, `${argv[0]} could not be started: ${String((error && error.message) || error)}`));
    }
  });
}

/** The last JSON object on a stream (a child may print progress lines before its payload). */
function parseJsonLine(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a non-JSON line on the channel is skipped — the caller treats "no payload" as a
         refusal, never as a silent success */
    }
  }
  return null;
}

// This core's OWN `land` CLI, resolved from `__dirname` — the fallback for a repo
// whose tree carries no core checkout. `packages/ctm/bin/land.js` here, `packages/ctm/bin/land.js` in
// the OSS export; never a caller-named path.
const OWN_LAND_CLI = path.join(__dirname, '..', '..', 'bin', 'land.js');

/**
 * The `land` CLI that answers for `repo`.
 *
 * A CORE checkout carries its own CLI at `<repo>/<CTM_DIR>/bin/land.js` — byte-for-byte the path
 * lib/landing/forward.js's `importArgv` (its ssh carrier) names, so the core integrator keeps exactly
 * today's argv. A WORKSPACE repo has no core tree (`packages/ctm/`), and its role read answered
 * `role_unreadable` for ever because of it; there this core's own CLI answers instead, with `cwd:
 * repo` / `--repo repo` unchanged. `stat` FOLLOWS symlinks, so a checkout whose CLI is provisioned as
 * a symlink to the running core still resolves to its own path (today's behaviour).
 *
 * ASYNC fs ONLY: this runs on CTM's single event loop, so it never blocks it with a synchronous stat.
 */
async function landCliFor(repo, deps = {}) {
  const inRepo = path.posix.join(repo, CTM_DIR, 'bin', 'land.js');
  const stat = deps && typeof deps.stat === 'function' ? deps.stat : fs.promises.stat;
  try {
    if ((await stat(inRepo)).isFile()) return inRepo;
  } catch {
    /* expected: a workspace repo has no core tree — this core's own CLI answers for it, below */
  }
  return OWN_LAND_CLI;
}

/**
 * This box's role for `repo`, read ASYNCHRONOUSLY from `land integrator status --json`.
 *
 * Why a child and not `requireIntegrator`: that path (`loadTargetLandingConfig` → `runGitRaw`) is
 * SYNCHRONOUS git, and this op runs on CTM's main thread — one call per 160 KiB chunk is exactly the
 * event-loop stall the spawn-broker work removed. The child is bounded (30 s, 1 MiB) and its verdict
 * is the same fact, from the same repo config.
 */
async function readRepoRole(repo, deps) {
  const result = await runChild(
    [await landCliFor(repo, deps), 'integrator', 'status', '--json'],
    { cwd: repo, timeout: FORWARD_ROLE_TIMEOUT_MS, maxBuffer: FORWARD_IMPORT_MAX_BUFFER, encoding: 'utf8' },
    deps,
    'repo_invalid',
  );
  const payload = parseJsonLine(result.stdout);
  if (result.status !== 0 || !payload || typeof payload.role !== 'string') {
    throw _namedError('repo_invalid', `repo ${repo}: \`land integrator status --json\` did not answer a role (status ${String(result.status)}): ${String(result.stderr || '').trim().slice(0, 300)}`);
  }
  return {
    role: payload.role,
    integrator: payload.integrator === undefined || payload.integrator === null ? null : String(payload.integrator),
    boxId: payload.boxId === undefined || payload.boxId === null ? null : String(payload.boxId),
    configured: payload.integratorConfigured !== false,
  };
}

/**
 * The caller's `repo` is the integrator checkout, or a named refusal. Absolute, realpathable, a
 * directory, holding a `.ctm.json`, and — the load-bearing one — its OWN committed config names this
 * box as the integrator. There is no second allowlist to keep in sync, and no synchronous git: the
 * verdict comes from one child and is then CACHED per realpath for `FORWARD_ROLE_CACHE_MS`, so the
 * chunk/commit/abort stages after a probe cost no child process at all.
 *
 * @returns {Promise<{repo: string, role: object}>}
 */
async function validateRepo(rawRepo, deps = {}) {
  const d = forwardDeps(deps);
  const raw = typeof rawRepo === 'string' ? rawRepo : '';
  if (!raw || !path.isAbsolute(raw)) {
    throw _namedError('repo_invalid', `repo ${JSON.stringify(raw)} must be an absolute path to the integrator checkout`);
  }
  let real = '';
  try {
    real = await d.realpath(raw);
  } catch (error) {
    throw _namedError('repo_invalid', `repo ${raw} cannot be resolved: ${String((error && error.message) || error)}`);
  }
  const stat = await _statOrNull(d, real);
  if (!stat || !stat.isDirectory()) {
    throw _namedError('repo_invalid', `repo ${raw} is not an existing directory`);
  }
  const config = await _statOrNull(d, path.join(real, '.ctm.json'));
  if (!config || !config.isFile()) {
    throw _namedError('repo_invalid', `repo ${raw} has no .ctm.json — it is not a landing checkout`);
  }
  const cached = d.roleCache.get(real);
  if (cached && d.now() < cached.expiresAt) return { repo: real, role: cached.role };
  const role = await readRepoRole(real, d);
  if (role.role !== 'integrator') {
    throw _namedError('not_integrator', `this box (${role.boxId || 'no landing.boxId'}) is not the integrator for ${real} (${role.integrator || 'none configured'}); only the integrator accepts a forward`);
  }
  // Only an ACCEPTED verdict is cached: a refusal ends the forward on its first chunk, so re-checking
  // it costs nothing, and a `land integrator identify` on this box is honoured immediately.
  d.roleCache.set(real, { role, expiresAt: d.now() + FORWARD_ROLE_CACHE_MS });
  return { repo: real, role };
}

/**
 * Stage `hold` itself — ONE `land hold-ledger record` child, factored out of `runForwardOp` so a
 * SAME-HOST caller runs EXACTLY this stage in process instead of re-building the argv. That caller is
 * `lib/program/hold-propagate.js` when local git config `landing.transport = local`: the integrator
 * checkout is on THIS machine, so the hold is recorded here through this async, shell-less child —
 * never through `localTransport`'s synchronous `spawnSync` (a main-thread stall `bin/main-thread-lint.js`
 * forbids), and never through the hub bridge (the bridge cannot address a pool member for a box that is
 * not on a hub).
 *
 * `args` is the validated payload (`holdPayload`) and `repo` the integrator checkout. The result is
 * `{status, stdout, stderr, ok, program, held, home, rev, error}`, byte-for-byte what the op's own
 * `hold` stage returns. `ok` is the ACKNOWLEDGEMENT: `land hold-ledger record` prints `{ok:true}`
 * and exits 0 only after `writeHoldEntry`'s atomic rename completed (`publication-hold-ledger.js`), so
 * `ok` means "the hold is IN FORCE on this box", not merely "the child was reached".
 */
async function runHoldStage(args, repo, deps = {}) {
  const d = forwardDeps(deps);
  const holdArgv = [
    await landCliFor(repo, d), 'hold-ledger', 'record', '--repo', repo, '--program', args.programId, '--held', args.held ? 'true' : 'false',
    ...(args.at ? ['--at', args.at] : []), ...(args.reason ? ['--reason', args.reason] : []), '--from', args.from, '--json',
  ];
  const result = await runChild(holdArgv, {
    cwd: repo,
    timeout: FORWARD_HOLD_TIMEOUT_MS,
    maxBuffer: FORWARD_IMPORT_MAX_BUFFER,
    encoding: 'utf8',
  }, d, 'hold_failed');
  const payload = parseJsonLine(result.stdout);
  return {
    ...result,
    ok: result.status === 0 && Boolean(payload && payload.ok === true),
    program: args.programId,
    held: args.held,
    home: args.from,
    rev: payload && Number.isInteger(payload.rev) ? payload.rev : null,
    error: payload && typeof payload.error === 'string' ? payload.error : null,
  };
}

/**
 * The op body. `callCtx.machineInstanceId` is the VERIFIED caller (the relay route takes it
 * from the peer bearer), never an args field.
 *
 * @param {{stage: string, repo: string, from?: string, jobId?: string, session?: string, file?: string}} rawArgs
 * @param {{machineInstanceId?: string}} callCtx
 * @param {object} [deps]
 * @returns {Promise<object>} the stage's result — `{ok:true, …}` for probe/chunk/commit/abort, and
 *   `{status, stdout, stderr}` for import AND inspect (the shape `forward.js` parses unchanged).
 */
async function runForwardOp(rawArgs, callCtx = {}, deps = {}) {
  const d = forwardDeps(deps);
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const stage = typeof args.stage === 'string' ? args.stage : '';
  if (!FORWARD_STAGES.includes(stage)) {
    throw _namedError('stage_invalid', `stage must be one of ${FORWARD_STAGES.join(', ')} (got ${JSON.stringify(args.stage)})`);
  }
  // A malformed `hold` payload is refused before ANY child — the repo check below included — so a
  // forged program id / non-boolean `held` / bad `at` never even reaches the box's role read.
  const holdArgs = stage === 'hold' ? holdPayload(args) : null;
  // First, for EVERY stage: no stage of this op runs against a repo this box does not integrate.
  const { repo, role } = await validateRepo(args.repo, d);
  if (stage === 'probe') {
    return { ok: true, op_version: FORWARD_OP_VERSION, role: 'integrator', boxId: role.boxId || null, integrator: role.integrator || null };
  }
  // --- stage 'hold': the home box's hold reached the integrator's own ledger ---------
  // A program whose home box is a MIRROR has no ledger entry here, so its forwarded jobs would wait as
  // `publication_hold_unverified` for ever. This stage is how the home box's CTM ships the entry over:
  // ONE fixed argv — `land hold-ledger record --repo <repo> --program <id> --held <true|false>
  // [--at <iso>] [--reason <text>] --from <boxId> --json` — the same async, shell-less execFile shape
  // as `import`/`inspect`. Every value was validated above (and the `from` is a ref-path segment) BEFORE
  // the argv is built, so a malformed call starts no child; the answer is the child's own
  // `{status, stdout, stderr}`, so the sender parses a `hold_home_mismatch` exactly as it parses any
  // other refusal. Authorization is unchanged: pool membership plus `validateRepo`'s `requireIntegrator`.
  if (stage === 'hold') return runHoldStage(holdArgs, repo, d);
  // --- stage 'inspect': the READ-ONLY twin of the import ------------------------------------
  // A mirror's `land wait` / rewake watcher follows its forwarded job through THIS stage: the exact
  // read-only argv `[<repo>/<CTM_DIR>/bin/land.js, 'inspect', <jobId>, '--repo', repo]` (the argv
  // lib/landing/forward.js#remoteJobState used to run through `exec`), one child, and the same
  // `{status, stdout, stderr}` shape — so the caller's parsing is unchanged. It reads this box's queue
  // and WRITES NOTHING: no session, no import, no inbox, no trust. `jobId` is the INTEGRATOR-side id
  // the mirror recorded in `forwarded.integratorJobId`, validated like every other ref-path segment.
  if (stage === 'inspect') {
    const inspected = segment(args.jobId, 'the inspected job id');
    return runChild([await landCliFor(repo, d), 'inspect', inspected, '--repo', repo], {
      cwd: repo,
      timeout: FORWARD_INSPECT_TIMEOUT_MS,
      maxBuffer: FORWARD_IMPORT_MAX_BUFFER,
      encoding: 'utf8',
    }, d, 'inspect_failed');
  }
  const from = segment(args.from, 'the forwarding box id');
  const jobId = segment(args.jobId, 'the forwarded job id');
  const subdir = `${from}/${jobId}`;
  const inbox = d.inbox || createChunkedInbox({
    rootDir: path.join(String(d.dataDir()), FORWARD_INBOX_DIR),
    tooLargeCode: 'too_large',
    ...(d.now ? { now: d.now } : {}),
  });
  if (stage === 'chunk') {
    const file = FORWARD_FILES[forwardFile(args.file)];
    return inbox.chunk({
      subdir, name: file.name, uploadId: args.uploadId, offset: args.offset, data: args.data, chunkSha256: args.chunkSha256, max: file.max,
    });
  }
  if (stage === 'commit') {
    const file = FORWARD_FILES[forwardFile(args.file)];
    // A re-forward of the SAME job re-commits the same two derived names, so its own file is
    // replaced rather than refused `dest_exists`; the caller cannot name a path, so this is safe.
    return inbox.commit({ subdir, name: file.name, uploadId: args.uploadId, size: args.size, sha256: args.sha256, overwrite: true });
  }
  if (stage === 'abort') {
    const file = FORWARD_FILES[forwardFile(args.file)];
    return inbox.abort({ subdir, name: file.name, uploadId: args.uploadId });
  }

  // --- stage 'import': both files committed, then exactly one execFile ---------------------
  const machine = String(ctx.machineInstanceId || '');
  if (!machine) {
    throw _namedError('caller_invalid', 'import requires an authenticated caller machine identity');
  }
  const session = args.session === undefined || args.session === null || args.session === '' ? null : sessionId(args.session, ctx.machineInstanceId);
  const dir = inbox.dirFor(subdir);
  const bundlePath = path.join(dir, FORWARD_FILES.bundle.name);
  const proofsPath = path.join(dir, FORWARD_FILES.proofs.name);
  for (const [file, filePath] of [[FORWARD_FILES.bundle.name, bundlePath], [FORWARD_FILES.proofs.name, proofsPath]]) {
    const stat = await _statOrNull(d, filePath);
    if (!stat || !stat.isFile()) {
      throw _namedError('files_missing', `${file} was never committed for ${from}/${jobId}`);
    }
  }
  const argv = [
    await landCliFor(repo, d), 'import', '--repo', repo, '--bundle', bundlePath, '--proofs', proofsPath, '--from', from,
    '--json', '--by-machine', machine,
    ...(session ? ['--session', session] : []),
  ];
  // The ONE argv, and no shell — this is the import, the only stage that writes to the queue.
  const result = await runChild(argv, {
    cwd: repo,
    timeout: FORWARD_IMPORT_TIMEOUT_MS,
    maxBuffer: FORWARD_IMPORT_MAX_BUFFER,
    encoding: 'utf8',
  }, d, 'import_failed');
  if (result.status === 0) {
    // A successful import has consumed the packet, so the job's inbox dir goes (best effort — a
    // failed removal is housekeeping the sweep will pick up, never a reason to un-answer the import).
    try {
      await d.rm(dir, { recursive: true, force: true });
      result.inboxRemoved = true;
    } catch (error) {
      /* REPORT via the returned payload: the import already succeeded on the integrator; a leftover
         inbox dir is stale state the next offset-0 chunk's sweep removes, not a forward failure. */
      result.inboxRemoved = false;
    }
  }
  return result;
}

/**
 * Register `landing.forward` (tier `none`) on a hub bridge. Its relay form
 * (`relay.landing.forward`) is registered beside the other relay ops in lib/hub-bridge-ops.js, which
 * is where the fs/exec relays live; `landing.forward` is in lib/hub-bridge.js's RELAYABLE_OPS.
 *
 * Called from lib/hub-bridge-ops.js's `registerHostOps` — the fs ops' own registration site, which
 * server/init/13.js calls — NOT from server/init/13.js itself: that file sits at its 1500-line size cap
 * (tools/file-size-lint.js) and its freeze ledger is lead-only, and the brief allows either site.
 *
 * The role cache lives in THIS closure (one per registration), so two registrations in one process —
 * a test's, or a future second bridge — cannot serve each other's verdicts.
 */
function registerForwardOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerForwardOps: hubBridge.registerOp must be a function');
  }
  const d = forwardDeps({
    ...(deps && typeof deps === 'object' ? deps : {}),
    // One cache per registration unless the caller brings its own (a test narrowing the clock does).
    roleCache: deps && deps.roleCache instanceof Map ? deps.roleCache : new Map(),
  });
  hubBridge.registerOp(FORWARD_OP, {
    // Membership authorizes the CALL; this handler then decides for itself, exactly as the
    // tier-'none' program ops do. No trust file is read and no grant row is created.
    tier: 'none',
    run: (args, callCtx) => runForwardOp(args, callCtx, d),
    /**
     * The fs.put rule, applied to this
     * op: a 64 MiB bundle is ~410 chunks and the commit row already names the file, so a SUCCESSFUL
     * chunk is the one unaudited run; every commit, abort, import, inspect and failure is written.
     */
    audit: (args, outcome) => {
      const stage = args && typeof args === 'object' ? args.stage : '';
      return stage !== 'chunk' || !(outcome && outcome.ok);
    },
  });
  return hubBridge;
}

module.exports = {
  FORWARD_OP,
  FORWARD_OP_VERSION,
  FORWARD_INBOX_DIR,
  FORWARD_FILES,
  FORWARD_IMPORT_TIMEOUT_MS,
  FORWARD_IMPORT_MAX_BUFFER,
  FORWARD_INSPECT_TIMEOUT_MS,
  FORWARD_HOLD_TIMEOUT_MS,
  FORWARD_ROLE_TIMEOUT_MS,
  FORWARD_ROLE_CACHE_MS,
  FORWARD_STAGES,
  FORWARD_SEGMENT_RE,
  FORWARD_SESSION_RE,
  FORWARD_HOLD_ID_RE,
  FORWARD_HOLD_REASON_MAX,
  runForwardOp,
  runHoldStage,
  validateRepo,
  readRepoRole,
  landCliFor,
  OWN_LAND_CLI,
  registerForwardOps,
};
