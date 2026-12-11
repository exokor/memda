'use strict';

// The PROBE
// DOOR. One entrypoint, `runProbe(request, ctx)`, that CTM runs on a model's behalf — the model never
// executes the code itself through this door.
//
//   kind:'test'  — 1..5 existing repo test files at a rev, run by `runFilesAtRev` on a locked
//                  detached temp worktree, outside any sandbox (repo code at a lane commit — the same
//                  trust the pre-commit gate gives it).
//   kind:'probe' — a model-written script (<= 16 KiB; node|python3|sh) and optionally one extra file
//                  (<= 64 KiB) written into the temp worktree, run under the bwrap sandbox:
//                  read-only root, two writable binds, no network. Model-written code never runs
//                  unsandboxed.
//   revs          — 1..2 DISTINCT labels of {head, merge_base}; the differential probe.
//
// Every run writes one receipt row and returns it. Budget is per
// (session id, generation): at most PROBE_CALLS_MAX calls and PROBE_WALL_MS of summed duration since
// the generation began, counted from the receipts table itself (NO schema change — keyed by
// requester_session and a `created_at >= generationStartedAt` filter).
//
// EVERYTHING is injected through `ctx`, so a test drives the whole door with no real git, no bwrap
// and no process: `{ db, session:{id, role, cwd, laneTicketId, generationStartedAt}, privateTmpRoot,
// resolveRevs(cwd), runFilesAtRev(input), runGit(check), probeArgv(input), spawnBounded(argv, opts),
// makeWorktree(rev), now() }`. `productionContext(session, deps)` builds the real ones.

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { insertReceipt, REQUESTER_ROLES } = require('../storage/probe-receipt-store');
const { probeArgv: sandboxProbeArgv, PROBE_SCRIPT_MAX, PROBE_EXTRA_FILE_MAX, PROBE_DEADLINE_MS } = require('./sandbox');
const { boolFlag } = require('./flags');
// The lane probe's spawns ride the boot-time spawn broker instead of forking
// on the server main thread. lib/process-launch.js is payload `lib/` (it ships with create-memda), so
// this load is payload-safe -- unlike the repo-root `tools/fast-precommit.js` runner it replaces, which
// stays lazily guarded behind loadDeveloperTooling().
const processLaunch = require('../process-launch');

// ── the payload rule ──────────────────────────────────────────────────────────────────
//
// `packages/ctm/lib/` SHIPS in the create-memda public payload; the repo-root `bin/` does not.
// So no module here may require a repo-root `bin/` module AT LOAD TIME: in a payload install the
// require throws MODULE_NOT_FOUND and the CTM server fails to boot (the public runtime closure check
// refuses the build for exactly that reason — tools/check-public-runtime-closure.js). Two constants used
// to be imported from tools/fast-precommit.js; they are COPIED here instead, and
// tests/lane-probe-door.test.js pins each copy equal to its source (tests are not payload, so the test
// may require the repo-root module). The repo-root modules this file still names are loaded lazily and
// guarded (see `loadDeveloperTooling`) so a payload install degrades to `deps_unavailable` rather than
// crashing at require time.
//
// `PROBE_WALL_MS` IS the fast pre-commit's focused-test wall, so a review round can never spend
// more wall here than the gate spends there.
const PROBE_CALLS_MAX = 8;
const PROBE_WALL_MS = 600_000; // = tools/fast-precommit.js DEFAULTS.testBudgetMs
// The broker's own "judged nothing" exit code (rc=3). A probe run that reaches it is
// `slot_busy`, never a receipt ("never queues").
const ADMISSION_EXIT_CODE = 3; // = tools/fast-precommit.js ADMISSION_EXIT_CODE

// The `test` kind's own deadline — the sum of the files' unit-tier budgets, capped at 900 s.
// (The unit budget itself is `PROBE_DEADLINE_MS`, imported from ./sandbox, which is the same table.)
const PROBE_TEST_DEADLINE_CAP_MS = 900_000;

// The two files the `test` kind cannot run without — the repo-root dependency doctor
// and CTM's own suite runner. `runFilesAtRev` already reports `ran:false` when its tree cannot run,
// but its reason is a runner-internal string; this list is what lets the door NAME the missing file
// (`detail: 'test dependency missing: tools/deps-doctor.js'`) instead of a bare reason.
const TEST_DEPS_REL = Object.freeze([
  path.join('tools', 'deps-doctor.js'),
  path.join('packages', 'ctm', 'bin', 'run-test-suite.js'),
]);

// A git call (worktree add/remove, cat-file) is bounded well under the run budgets; the same 60 s the
// base rerun uses.
const GIT_DEADLINE_MS = 60_000;

const REV_LABELS = Object.freeze(['head', 'merge_base']);
const KIND_VALUES = Object.freeze(['test', 'probe']);
const INTERPRETERS = Object.freeze(['node', 'python3', 'sh']);
const MAX_TEST_FILES = 5;

// The `extra_file` write is the ONE host-side write the door makes into a worktree checked out
// from the LANE'S OWN BRANCH — content another model authored, which may have committed a symlink.
// The walk in `writeExtraFile` refuses to follow one; these are the two details it can report.
const EXTRA_FILE_SYMLINK_DETAIL = 'extra_file path crosses a symlink';
const EXTRA_FILE_NOT_DIR_DETAIL = 'extra_file path crosses a non-directory';

/** `sha256` of `value` as lowercase hex — the FULL output's digest (the store keeps only a tail). */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

/** The door flag, read at CALL time so a test can flip CTM_PROBE_DOOR per-process. */
function probeDoorEnabled() {
  return boolFlag('CTM_PROBE_DOOR', true);
}

/**
 * Which of the `test` kind's own dependencies (TEST_DEPS_REL) are absent under `root`
 * — the session's cwd, the same root `productionContext` derives. Never throws: an unreadable path is
 * an absent one, and the door answers `deps_unavailable` naming it either way.
 *
 * @returns {Promise<string[]>} repo-relative paths, in TEST_DEPS_REL order, possibly empty.
 */
async function missingTestDeps(root) {
  const missing = [];
  for (const rel of TEST_DEPS_REL) {
    try {
      await fsp.access(path.join(String(root), rel));
    } catch {
      // expected: the file is not there — this is the dependency the refusal names
      missing.push(rel);
    }
  }
  return missing;
}

/** A repo-relative, non-escaping path refusal reason, or null. Pure. */
function pathRefusal(rel) {
  if (typeof rel !== 'string' || rel === '') return 'path must be a non-empty string';
  if (path.isAbsolute(rel)) return `path must be repo-relative: ${rel}`;
  if (rel.split(/[\\/]+/).includes('..')) return `path must not contain '..': ${rel}`;
  return null;
}

/**
 * Validate a request body. Returns `{ ok:true, value:{ kind, revs, files, interpreter, script,
 * extraFile } }` or `{ ok:false, detail }` — never throws, so a malformed body is a `bad_request`
 * reply and not a 500.
 */
function validateRequest(request) {
  const req = request && typeof request === 'object' ? request : {};
  const kind = req.kind;
  if (!KIND_VALUES.includes(kind)) {
    return { ok: false, detail: `kind must be one of ${KIND_VALUES.join(', ')}` };
  }

  // revs: default ['head']; 1..2 DISTINCT of {head, merge_base}.
  let revs = req.revs === undefined ? ['head'] : req.revs;
  if (!Array.isArray(revs) || revs.length < 1 || revs.length > 2) {
    return { ok: false, detail: 'revs must be an array of 1..2 labels' };
  }
  for (const label of revs) {
    if (!REV_LABELS.includes(label)) return { ok: false, detail: `revs may only contain ${REV_LABELS.join(', ')}` };
  }
  revs = [...new Set(revs)];
  if (revs.length !== (Array.isArray(req.revs) ? req.revs.length : 1)) {
    return { ok: false, detail: 'revs must be distinct' };
  }

  if (kind === 'test') {
    const files = req.files;
    if (!Array.isArray(files) || files.length < 1 || files.length > MAX_TEST_FILES) {
      return { ok: false, detail: `test files must be an array of 1..${MAX_TEST_FILES} paths` };
    }
    for (const file of files) {
      const refusal = pathRefusal(file);
      if (refusal) return { ok: false, detail: refusal };
    }
    return { ok: true, value: { kind, revs, files: [...files] } };
  }

  // kind === 'probe'
  const interpreter = req.interpreter;
  if (!INTERPRETERS.includes(interpreter)) {
    return { ok: false, detail: `interpreter must be one of ${INTERPRETERS.join(', ')}` };
  }
  if (typeof req.script !== 'string') {
    return { ok: false, detail: 'script must be a string' };
  }
  if (Buffer.byteLength(req.script, 'utf8') > PROBE_SCRIPT_MAX) {
    return { ok: false, detail: `script exceeds PROBE_SCRIPT_MAX (${PROBE_SCRIPT_MAX} bytes)` };
  }
  let extraFile = null;
  if (req.extra_file !== undefined && req.extra_file !== null) {
    const raw = req.extra_file;
    if (typeof raw !== 'object') return { ok: false, detail: 'extra_file must be an object' };
    const refusal = pathRefusal(raw.path);
    if (refusal) return { ok: false, detail: refusal };
    if (typeof raw.content !== 'string') return { ok: false, detail: 'extra_file.content must be a string' };
    if (Buffer.byteLength(raw.content, 'utf8') > PROBE_EXTRA_FILE_MAX) {
      return { ok: false, detail: `extra_file.content exceeds PROBE_EXTRA_FILE_MAX (${PROBE_EXTRA_FILE_MAX} bytes)` };
    }
    extraFile = { path: raw.path, content: raw.content };
  }
  return { ok: true, value: { kind, revs, interpreter, script: req.script, extraFile } };
}

/** The session's generation start (ms), or 0 — count every receipt of the session. */
function generationStart(session) {
  const value = session && session.generationStartedAt;
  return Number.isFinite(value) && value > 0 ? Number(value) : 0;
}

/**
 * The budget already spent this generation, read from the receipts table (NO schema change): the row
 * count and the summed `duration_ms` for this session since its generation began.
 */
function readBudget(ctx) {
  const row = ctx.db.prepare(
    'SELECT COUNT(*) AS calls, COALESCE(SUM(duration_ms), 0) AS wallMs FROM probe_receipts WHERE requester_session = ? AND created_at >= ?',
  ).get(String(ctx.session.id), generationStart(ctx.session));
  return { calls: Number(row.calls) || 0, wallMs: Number(row.wallMs) || 0 };
}

/** The public receipt shape, mapped off a stored row. */
function toPublicReceipt(stored) {
  return {
    receipt_id: stored.id,
    rev_label: stored.rev_label,
    rev_sha: stored.rev_sha,
    exit: stored.exit_code,
    timed_out: stored.timed_out,
    duration_ms: stored.duration_ms,
    output_tail: stored.output_tail,
    output_sha256: stored.output_sha256,
  };
}

/** Write one receipt row and return the public shape. */
async function recordReceipt(ctx, row) {
  const output = row.output == null ? '' : String(row.output);
  const fullRow = {
    lane_ticket_id: ctx.session.laneTicketId == null ? null : String(ctx.session.laneTicketId),
    requester_session: String(ctx.session.id),
    requester_role: ctx.session.role,
    kind: row.kind,
    rev_label: row.rev_label,
    rev_sha: row.rev_sha,
    files_json: row.files_json == null ? null : row.files_json,
    script_sha256: row.script_sha256 == null ? null : row.script_sha256,
    interpreter: row.interpreter == null ? null : row.interpreter,
    exit_code: row.exit_code == null ? null : row.exit_code,
    timed_out: row.timed_out ? 1 : 0,
    duration_ms: Number.isInteger(row.duration_ms) ? row.duration_ms : 0,
    output_tail: output,
    output_sha256: sha256Hex(output),
    created_at: Number(ctx.now()),
  };
  // Production contexts carry `insertReceipt`, which routes the write through the
  // db-owner worker (`dbModule.insertProbeReceipt`) where the core.db write lock waits 5,000 ms.
  // A ctx WITHOUT the seam is a test ctx: it writes on its own (unlocked) handle, exactly as before.
  const stored = typeof ctx.insertReceipt === 'function'
    ? await ctx.insertReceipt(fullRow)
    : insertReceipt(ctx.db, fullRow);
  return toPublicReceipt(stored);
}

/** Resolve each requested label to a sha. A label git could not answer is `deps_unavailable`. */
async function resolveRevShas(revs, ctx) {
  const resolved = (await ctx.resolveRevs(ctx.session.cwd)) || {};
  const map = {};
  for (const label of revs) {
    const sha = label === 'head' ? resolved.head : resolved.merge_base;
    if (typeof sha !== 'string' || !sha) return { ok: false, detail: `could not resolve ${label}` };
    map[label] = sha;
  }
  return { ok: true, map };
}

/** `git cat-file -e <sha>:<file>` through the injected git runner — true when the path is at the rev. */
async function fileExistsAtRev(sha, file, ctx) {
  const result = await ctx.runGit({
    name: 'probe-cat-file',
    argv: ['git', 'cat-file', '-e', `${sha}:${file}`],
    cwd: ctx.session.cwd,
    deadlineMs: GIT_DEADLINE_MS,
  });
  return Boolean(result) && result.code === 0;
}

/**
 * The exit code the ctx's runner uses for "the broker admitted nothing" (`ADMISSION_EXIT_CODE`, which
 * `runProbeKind`/`runTestKind` map to `slot_busy` with NO receipt: a probe never queues).
 *
 * A ctx that names `admissionExitCode` owns its own runner's code table. The docker PACKET backend
 * (lib/lane-probe/packet-backend.js) runs in an image with no slot broker at all, so a packet test
 * that genuinely exits 3 (pytest's own usage error) is a REAL verdict that must be recorded against
 * the rev rather than swallowed as `slot_busy`; it passes `admissionExitCode: null` to disable the
 * mapping. Absent from the ctx (every existing ctx, production and test alike) ⇒ the constant.
 */
function admissionExitCodeFor(ctx) {
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'admissionExitCode')) return ctx.admissionExitCode;
  return ADMISSION_EXIT_CODE;
}

/** The `test` kind's `runFilesAtRev` deadline: Σ per-file unit budgets, capped at 900 s. */
function testDeadlineMs(fileCount) {
  return Math.min(PROBE_TEST_DEADLINE_CAP_MS, Math.max(1, fileCount) * PROBE_DEADLINE_MS);
}

/** One `test`-kind run at `sha`. `{ slotBusy:true }` when the broker refused admission (rc=3). */
async function runTestKind({ label, sha, files, ctx }) {
  const startedAt = Number(ctx.now());
  const admission = admissionExitCodeFor(ctx);
  const outcome = await ctx.runFilesAtRev({ rev: sha, files, remainingMs: testDeadlineMs(files.length) });
  if (admission !== null && outcome && outcome.code === admission) return { slotBusy: true };
  if (!outcome || outcome.ran !== true) {
    return { ok: false, reason: 'deps_unavailable', detail: (outcome && outcome.reason) || 'runFilesAtRev could not run' };
  }
  return {
    ok: true,
    receipt: await recordReceipt(ctx, {
      kind: 'test',
      rev_label: label,
      rev_sha: sha,
      files_json: JSON.stringify(files),
      exit_code: outcome.code == null ? null : outcome.code,
      timed_out: outcome.killed === true,
      output: outcome.output,
      duration_ms: Math.max(0, Number(ctx.now()) - startedAt),
    }),
  };
}

/**
 * Write one `extra_file` under `rootReal` WITHOUT ever following a symlink.
 *
 * The worktree is checked out from the lane's own branch, so every path inside it is content another
 * model authored: it can commit `evil -> /home/<user>`, and a naive `mkdir(…, {recursive:true})` or
 * `writeFile` would follow that link and land this host-side write OUTSIDE the worktree. Three
 * defences, in order:
 *
 *   1. the caller `realpath`s the worktree root ONCE, so the walk starts from a directory that really
 *      is the worktree rather than from a path that may itself be a link;
 *   2. every component — the FINAL one included — is `lstat`ed and refused when it is a symlink; a
 *      missing directory component is created ONE level at a time, never `{ recursive: true }`, which
 *      would happily traverse a link created between the `lstat` and the `mkdir`;
 *   3. the file is opened with `O_NOFOLLOW`, so the last component cannot be a symlink even if one
 *      appears after the walk (the `lstat`-then-`open` race).
 *
 * A refusal is an ordinary door verdict, never a throw: `{ ok:false, detail }`, with the detail naming
 * which of the two shapes was hit.
 *
 * @param {string} rootReal `await fsp.realpath(worktree.dir)`
 * @param {string} relPath the validated repo-relative `extra_file.path`
 * @param {string} content the `extra_file.content`
 * @returns {Promise<{ ok: true } | { ok: false, detail: string }>}
 */
async function writeExtraFile(rootReal, relPath, content) {
  const refuse = (detail) => ({ ok: false, detail });
  // `.`/`` components are dropped: both are the directory itself, so neither is a link to follow.
  const parts = String(relPath).split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) return refuse(EXTRA_FILE_SYMLINK_DETAIL);

  let dir = rootReal;
  for (const part of parts.slice(0, -1)) {
    const next = path.join(dir, part);
    let stats = null;
    try {
      stats = await fsp.lstat(next);
    } catch (error) {
      // expected: the component does not exist yet — the mkdir below creates it, one level at a time
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (stats && stats.isSymbolicLink()) return refuse(EXTRA_FILE_SYMLINK_DETAIL);
    if (stats && !stats.isDirectory()) return refuse(EXTRA_FILE_NOT_DIR_DETAIL);
    if (!stats) await fsp.mkdir(next);
    dir = next;
  }

  const target = path.join(dir, parts[parts.length - 1]);
  let finalStats = null;
  try {
    finalStats = await fsp.lstat(target);
  } catch (error) {
    // expected: no file at the target yet — O_CREAT below makes it
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (finalStats && finalStats.isSymbolicLink()) return refuse(EXTRA_FILE_SYMLINK_DETAIL);

  let handle;
  try {
    handle = await fsp.open(
      target,
      fsp.constants.O_WRONLY | fsp.constants.O_CREAT | fsp.constants.O_TRUNC | fsp.constants.O_NOFOLLOW,
      0o644,
    );
  } catch (error) {
    // expected: O_NOFOLLOW refused a final-component symlink (ELOOP) — the same refusal the lstat
    // above reports, reached through the race the lstat cannot close
    if (error && error.code === 'ELOOP') return refuse(EXTRA_FILE_SYMLINK_DETAIL);
    throw error;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return { ok: true };
}

/** One `probe`-kind run at `sha`. The worktree and the private tmp are removed in `finally`, always. */
async function runProbeKind({ label, sha, interpreter, script, extraFile, ctx }) {
  const worktree = await ctx.makeWorktree(sha);
  try {
    // The optional extra file lands in the worktree before the probe runs, so a probe can import it.
    // The path was validated repo-relative/non-escaping, but VALIDATION IS NOT ENOUGH: the worktree is
    // the lane's own branch, so `writeExtraFile` — not path.resolve — owns the safety argument.
    if (extraFile) {
      const rootReal = await fsp.realpath(worktree.dir);
      const written = await writeExtraFile(rootReal, extraFile.path, extraFile.content);
      if (!written.ok) return { ok: false, reason: 'bad_request', detail: written.detail };
    }
    const { argv, cleanup } = await ctx.probeArgv({
      worktreeDir: worktree.dir,
      interpreter,
      script,
      privateTmpRoot: ctx.privateTmpRoot,
    });
    try {
      const startedAt = Number(ctx.now());
      const admission = admissionExitCodeFor(ctx);
      const run = (await ctx.spawnBounded(argv, { deadlineMs: PROBE_DEADLINE_MS })) || {};
      const duration = Math.max(0, Number(ctx.now()) - startedAt);
      if (admission !== null && run.code === admission) return { slotBusy: true };
      return {
        ok: true,
        receipt: await recordReceipt(ctx, {
          kind: 'probe',
          rev_label: label,
          rev_sha: sha,
          files_json: extraFile ? extraFile.path : null,
          script_sha256: sha256Hex(script),
          interpreter,
          exit_code: run.code == null ? null : run.code,
          timed_out: run.killed === true,
          output: run.output,
          duration_ms: duration,
        }),
      };
    } finally {
      await cleanup();
    }
  } finally {
    try {
      await worktree.remove();
    } catch (error) {
      // REPORT: a worktree CTM could not deregister is reclaimed on the next run; the run's own
      // verdict is unaffected.
      console.warn(`[lane-probe] worktree remove failed: ${error && error.message ? error.message : error}`);
    }
  }
}

/**
 * Swap in the DOCKER PACKET CTX when this session's cwd is a registered packet root.
 *
 * Every other ctx — the unit tests' fakes, and a production ctx whose session is not a packet root —
 * has no `resolvePacketContext`, so it is returned untouched and today's behaviour is byte-for-byte.
 * The swap happens BEFORE any seam runs, so the budget gate, the rev resolution, the worktrees and
 * the receipts below are all the packet backend's.
 *
 * A resolver failure (a broken backend, an unreadable registry root) is REPORTED and the git ctx is
 * kept: a degraded probe route is a probe that answers `deps_unavailable` from its own git seams,
 * never a 500 on the request path.
 */
async function packetCtxFor(ctx) {
  if (!ctx || typeof ctx.resolvePacketContext !== 'function') return ctx;
  try {
    return (await ctx.resolvePacketContext()) || ctx;
  } catch (error) {
    // REPORT: the resolver itself threw (a bug in the packet backend, not a docker verdict).
    console.warn(`[lane-probe] packet backend resolver failed for ${ctx.session && ctx.session.cwd}: ${error && error.message ? error.message : error}`);
    return ctx;
  }
}

/**
 * Run one probe-door request. Never throws for a caller-shaped problem (bad body, budget, a
 * missing file) — those are `{ ok:false, reason, detail? }` replies.
 *
 * @param {object} request the request body
 * @param {object} ctx the injected context (see the module header)
 * @returns {Promise<object>} `{ ok:true, receipts, budget:{calls_left, wall_ms_left} }` or
 *   `{ ok:false, reason:'bad_request'|'door_unavailable'|'budget_exhausted'|'file_not_at_rev'|'deps_unavailable'|'slot_busy', detail? }`
 */
async function runProbe(request, ctx) {
  if (!probeDoorEnabled()) return { ok: false, reason: 'door_unavailable' };
  ctx = await packetCtxFor(ctx);

  const validation = validateRequest(request);
  if (!validation.ok) return { ok: false, reason: 'bad_request', detail: validation.detail };
  const value = validation.value;

  // The budget gate runs BEFORE any side effect — over budget is `budget_exhausted`, and
  // nothing runs.
  const before = readBudget(ctx);
  if (before.calls >= PROBE_CALLS_MAX || before.wallMs >= PROBE_WALL_MS) {
    return { ok: false, reason: 'budget_exhausted' };
  }

  // The `test` kind's own dependencies, checked BEFORE any rev resolution or worktree
  // work, so a tree missing `tools/deps-doctor.js` or `packages/ctm/bin/run-test-suite.js`
  // answers `{ ok:false, reason:'deps_unavailable', detail:'test dependency missing: <file>' }` —
  // never a silent empty receipt list. The seam is productionContext's; a ctx without it keeps the
  // pre-existing behaviour (the `runFilesAtRev` verdict below is still `deps_unavailable`).
  if (value.kind === 'test' && typeof ctx.missingTestDeps === 'function') {
    const missing = await ctx.missingTestDeps();
    if (Array.isArray(missing) && missing.length > 0) {
      const noun = missing.length === 1 ? 'test dependency' : 'test dependencies';
      return { ok: false, reason: 'deps_unavailable', detail: `${noun} missing: ${missing.join(', ')}` };
    }
  }

  const resolved = await resolveRevShas(value.revs, ctx);
  if (!resolved.ok) return { ok: false, reason: 'deps_unavailable', detail: resolved.detail };

  // A `test` file absent at a rev is `file_not_at_rev`, checked with `git cat-file -e` before
  // anything runs — so a bad path costs no worktree and writes no receipt.
  if (value.kind === 'test') {
    for (const label of value.revs) {
      for (const file of value.files) {
        const exists = await fileExistsAtRev(resolved.map[label], file, ctx);
        if (!exists) {
          return { ok: false, reason: 'file_not_at_rev', detail: `${file} is not present at ${label}` };
        }
      }
    }
  }

  const receipts = [];
  for (const label of value.revs) {
    const sha = resolved.map[label];
    const outcome = value.kind === 'test'
      ? await runTestKind({ label, sha, files: value.files, ctx })
      : await runProbeKind({ label, sha, interpreter: value.interpreter, script: value.script, extraFile: value.extraFile, ctx });
    if (outcome.slotBusy) return { ok: false, reason: 'slot_busy' };
    if (!outcome.ok) return { ok: false, reason: outcome.reason, detail: outcome.detail };
    receipts.push(outcome.receipt);
  }

  const after = readBudget(ctx);
  return {
    ok: true,
    receipts,
    budget: {
      calls_left: Math.max(0, PROBE_CALLS_MAX - after.calls),
      wall_ms_left: Math.max(0, PROBE_WALL_MS - after.wallMs),
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Production wiring (never exercised by the unit tests — they inject every seam)
// ---------------------------------------------------------------------------------------------------

// git's own context vars (tools/fast-precommit.js GIT_CONTEXT_ENV_KEYS): a child that inherits GIT_DIR
// can act on the WRONG repository, so the door's own git calls run with them
// gone.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

/** `process.env` with git's own context vars removed. */
function scrubbedGitEnv() {
  const env = { ...process.env };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  return env;
}

/**
 * The repo-root `bin/` modules the door's PRODUCTION wiring needs, resolved LAZILY and GUARDED.
 *
 * Why guarded: `packages/ctm/lib/` ships in the create-memda public payload and the repo-root
 * `bin/` does not, so in a payload install these four loads throw MODULE_NOT_FOUND. They are resolved
 * here — on the first probe request, never at module load — and a missing tree answers
 * `deps_unavailable` instead of taking the CTM server down at boot.
 *
 * EACH of the four specifiers below must ALSO carry an `optional_absent_owner_overlay` absent-target
 * row in packages/installer/lib/runtime-closure-policy.json. The public runtime closure check is a purely
 * STATIC walk of every payload source file (tools/split-file/runtime-closure-check.js refuses the first
 * literal relative load that leaves the payload, whatever function it sits in), so laziness alone
 * never admits one — and a path-built specifier is refused as an unreviewed nonliteral loader.
 * `tools/lib-repo-layout` and `tools/test-plan` already carry rows, which is why they are spelled here
 * WITHOUT their `.js` (the row path is what the checker compares); `tools/fast-precommit` and
 * `tools/lib-precommit-base-rerun` need their rows added alongside this change. Precedent for exactly
 * this shape: the sibling landing modules that already carry their own rows.
 *
 * @returns {{ fastPrecommit: object, repoLayout: object, testPlan: object, baseRerun: object } | null}
 *   null when this tree carries no repo-root `bin/` (a payload install).
 */
let developerTooling; // undefined = not resolved yet, null = absent from this tree
function loadDeveloperTooling() {
  if (developerTooling !== undefined) return developerTooling;
  try {
    developerTooling = {
      fastPrecommit: require('../../../../tools/fast-precommit'),
      repoLayout: require('../../../../tools/lib-repo-layout'),
      testPlan: require('../../../../tools/test-plan'),
      baseRerun: require('../../../../tools/lib-precommit-base-rerun'),
    };
  } catch (error) {
    if (!error || error.code !== 'MODULE_NOT_FOUND') throw error;
    // REPORT (via the caller's `deps_unavailable`): a payload install has no repo-root bin/, so the
    // door's `test` kind cannot run there. Never a throw — the door must not take the server down.
    developerTooling = null;
  }
  return developerTooling;
}

/**
 * Build the real `runFilesAtRev` input adapter for one repo root. tools/fast-precommit.js exports the
 * runner table (`runnerFor`, `rootRunnerArgv`) and the process runner (`runCheck`) but NO builder for
 * the rest of `runFilesAtRev`'s inputs, so the door composes them here from the same exports
 * (`projectDirs` from tools/lib-repo-layout, `projectFor` from tools/test-plan) — the rule forbids adding
 * a builder to fast-precommit.js. Every module comes from `tooling` (see `loadDeveloperTooling`), so
 * this file names no repo-root `bin/` module outside that one guarded resolver.
 */
function realRunFilesAtRev({ root, runCheck, runGit, tooling }) {
  const dirs = tooling.repoLayout.projectDirs(root);
  // The door's `test` files are handed to ONE `runFilesAtRev` call, which takes a single project; the
  // first file names it (a request mixing projects is the caller's, not something this adapter can
  // split — the runner table is per-project by design).
  return (input) => tooling.baseRerun.runFilesAtRev({
    root,
    repoRoot: root,
    project: tooling.testPlan.projectFor((input.files && input.files[0]) || '', root) || 'ctm',
    projectDirs: dirs,
    runnerFor: tooling.fastPrecommit.runnerFor,
    rootRunnerArgv: tooling.fastPrecommit.rootRunnerArgv,
    prepareRootInvocation: tooling.fastPrecommit.prepareRootInvocation,
    runCheck,
    runGit,
    rev: input.rev,
    files: input.files,
    remainingMs: input.remainingMs,
  });
}

// ── the door's own runCheck: the same child, forked by the broker ────────────────────────────────
//
// The door used to run git and the sandbox through
// `tools/fast-precommit.js#runCheck`, whose `spawn(argv[0], ..., { detached: true })` forks on the CTM
// main thread -- on Linux libuv's fork() copies the 4.4 GB server's page tables on the calling
// thread, ~1.5 s of frozen typing per 60 s of probe work. `runCheck` is now THIS function built
// on lib/process-launch.js#spawnStreaming, which sends the launch over IPC to the boot-time spawn
// broker (workers/spawn-broker-process.js) so the fork happens in the broker's ~60 MB address space.
//
// The result shape is tools/fast-precommit.js#runCheck's exactly -- `{ name, code, signal, killed,
// seconds, output }` (`hint` was never part of the door's contract) -- so `runGit`, `spawnBounded`
// and runFilesAtRev's `runCheck` input are unchanged:
//   * `output` is the FIRST 256 KiB of stdout+stderr (runCheck's own CAP: a lint chain's full
//     transcript is not evidence, its verdict is) -- the same prefix `if (output.length < CAP) output
//     += chunk` keeps, so lib-precommit-base-rerun's receipt parse reads the same bytes -- assembled
//     from the onChunk stream, never an IPC buffer.
//   * on the deadline the WHOLE process group is killed: SIGTERM, then SIGKILL after the grace.
//     spawnStreaming launches POSIX children detached (their own group leader) and signals `-pid`, so
//     a shell's grandchildren die too -- fast-precommit's group-kill semantics, kept.
// `spawnStreaming` is injectable (makeBrokeredRunCheck / deps.spawnStreaming) so a test proves the
// routing, the cap and the escalation with no real fork.
const RUN_CHECK_OUTPUT_CAP = 256 * 1024; // = tools/fast-precommit.js runCheck CAP
const RUN_CHECK_KILL_GRACE_MS = 1_000; // = tools/fast-precommit.js DEFAULTS.killGraceMs

function makeBrokeredRunCheck({ spawnStreaming = processLaunch.spawnStreaming, killGraceMs = RUN_CHECK_KILL_GRACE_MS } = {}) {
  return function brokeredRunCheck({ name, argv, cwd, deadlineMs, env = process.env }) {
    return new Promise((resolve) => {
      const started = Date.now();
      const chunks = [];
      let bytes = 0;
      // Bounded in-memory HEAD: keep the FIRST RUN_CHECK_OUTPUT_CAP bytes of stdout+stderr -- the same
      // prefix tools/fast-precommit.js#runCheck keeps (`if (output.length < CAP) output += chunk`), so
      // lib-precommit-base-rerun parses receipts out of the same bytes. Append until the cap is held,
      // then drop the rest.
      const onChunk = (_fd, data) => {
        if (bytes >= RUN_CHECK_OUTPUT_CAP) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        const room = RUN_CHECK_OUTPUT_CAP - bytes;
        chunks.push(buf.length <= room ? buf : buf.subarray(0, room));
        bytes += Math.min(buf.length, room);
      };
      let settled = false;
      const finish = (extra) => {
        if (settled) return;
        settled = true;
        resolve({ name, seconds: (Date.now() - started) / 1000, killed: false, output: '', ...extra });
      };
      let handle;
      try {
        handle = spawnStreaming(argv[0], argv.slice(1), {
          cwd,
          env,
          onChunk,
          // The escalation is this seam's, so spawnStreaming's own timer stays off.
          timeoutMs: 0,
          killSignal: 'SIGTERM',
        });
      } catch (error) {
        finish({ code: 127, output: `could not start ${argv[0]}: ${error.message}` });
        return;
      }
      // Deadline -> SIGTERM the whole group, then SIGKILL after the grace (fast-precommit's runCheck).
      let killed = false;
      let graceTimer = null;
      const timer = deadlineMs > 0 ? setTimeout(() => {
        killed = true;
        handle.kill('SIGTERM');
        graceTimer = setTimeout(() => handle.kill('SIGKILL'), killGraceMs);
        graceTimer.unref();
      }, deadlineMs) : null;
      if (timer) timer.unref();
      const clearTimers = () => {
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
      };
      // spawnStreaming never rejects: a launch failure or a broker death resolves `done` with `error`,
      // exactly as runCheck's spawn-throw path resolved code 127 and its 'error' event appended a line.
      handle.done.then((result) => {
        clearTimers();
        if (result.error) {
          finish({ code: 127, output: `could not start ${argv[0]}: ${result.error.message}\n` });
          return;
        }
        finish({
          code: result.code === null || result.code === undefined ? 1 : result.code,
          signal: result.signal ?? null,
          killed,
          output: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
  };
}

/** The production seam: the door's runCheck on the real broker-backed spawnStreaming. */
const brokeredRunCheck = makeBrokeredRunCheck();

/**
 * The DOCKER PACKET CTX resolver a production ctx carries — `runProbe` awaits it (see
 * packetCtxFor) and uses the packet ctx instead when this session's cwd is a registered packet root.
 *
 * WHY IT IS NOT INLINE IN productionContext: `productionContext` is SYNCHRONOUS — lib/api/lane-probe.js
 * calls it directly on the request path — while reading the registry is ASYNC (main-thread-lint counts
 * every sync fs call in `lib/**`, and `readPacketRegistry` is a request-path read; a `…Sync` here would
 * be a ratchet violation and a blocked event loop). So the async work rides this one-shot closure and
 * is awaited at the top of `runProbe`, before any seam runs.
 *
 * `packet-backend.js` is required INSIDE the resolver — never at module scope — so a session that is
 * not a packet root, and every unit test, pays nothing for it (and the door keeps its test-reach
 * profile: the module is payload-safe `lib/`, no repo-root `bin/` edge).
 *
 * @returns {() => Promise<object|null>} null when the cwd names no packet (today's behaviour)
 */
function packetResolverFor({ session, deps, root, runDocker, privateTmpRoot }) {
  return async () => {
    const backend = require('./packet-backend');
    const dataDir = deps.dataDir || require('../data-dir').getDataDir();
    const registry = await backend.readPacketRegistry(dataDir);
    const packet = await backend.packetFor(root, registry);
    if (!packet) return null;
    return backend.packetContext(session, packet, {
      db: deps.db,
      insertReceipt: deps.insertReceipt,
      runDocker,
      now: deps.now,
      privateTmpRoot,
      platform: deps.platform,
    });
  };
}

/**
 * The production context for one session: the real git runners, the real `runFilesAtRev`, the real
 * sandbox argv and the real `git worktree add --detach --lock` / `remove -f -f`. The worktree lives
 * under the repo's own `.worktrees/` dir (OUTSIDE /tmp, where a /tmp bind would shadow it),
 * exactly as runFilesAtRev places its own.
 *
 * The returned object ALSO carries a non-enumerable `resolvePacketContext` — the docker packet
 * backend's switch (see packetResolverFor). Non-enumerable so a caller that knows nothing about
 * packets (`Object.keys`, a deep-equal against this shape) still sees exactly today's ctx, and there is
 * no new feature flag: the registry file's absence is what makes the resolver answer null.
 *
 * @param {object} session `{ id, role, cwd, laneTicketId?, generationStartedAt? }`
 * @param {{ db: object, runCheck?: Function, runDocker?: Function, now?: Function,
 *   privateTmpRoot?: string, platform?: string|null, dataDir?: string, spawnStreaming?: Function }} deps
 *   `dataDir` is where the packet registry is read from (default `getDataDir()`), so a caller
 *   can point the switch at a tree of its own — and a unit test needs no `process.env` write.
 *   `spawnStreaming` injects the launcher the broker-backed runCheck rides (default
 *   lib/process-launch.js#spawnStreaming), so a test proves the routing with no real fork.
 */
function productionContext(session, deps = {}) {
  const root = String(session.cwd || process.cwd());
  // Lazy + guarded: `null` in a payload install (no repo-root bin/), where every repo-root-bin seam
  // below answers `deps_unavailable` instead of throwing at require time.
  const tooling = loadDeveloperTooling();
  // The door's runCheck is the broker-backed seam above, NOT
  // tools/fast-precommit.js#runCheck, which forks on the CTM main thread. `deps.runCheck` (a test's
  // fake runner) and `deps.spawnStreaming` (a test's injected launcher) both win over it.
  const runCheck = deps.runCheck
    || (tooling && makeBrokeredRunCheck(deps.spawnStreaming ? { spawnStreaming: deps.spawnStreaming } : {}));
  // A payload install (no repo-root bin/) gives every git call a non-zero code, so `resolveRevs`
  // yields empty shas and `runProbe` refuses with `deps_unavailable` — a verdict, never a throw.
  const runGit = tooling
    ? (check) => runCheck({ ...check, env: scrubbedGitEnv() })
    : async () => ({ code: 1, output: '', killed: false });
  const privateTmpRoot = deps.privateTmpRoot
    || path.join(require('../data-dir').getDataDir(), 'lane-probe', 'tmp');
  const makeWorktree = async (rev) => {
    if (!tooling) throw new Error('deps_unavailable: this tree carries no repo-root bin/ (a payload install)');
    const { BASE_WORKTREE_PREFIX, BASE_LOCK_REASON } = tooling.baseRerun;
    const worktreesDir = path.join(root, '.worktrees');
    await fsp.mkdir(worktreesDir, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(worktreesDir, BASE_WORKTREE_PREFIX));
    const added = await runGit({
      name: 'probe-worktree-add',
      argv: ['git', '-C', root, 'worktree', 'add', '--detach', '--lock', '--reason', BASE_LOCK_REASON(process.pid), '--quiet', dir, rev],
      cwd: root,
      deadlineMs: GIT_DEADLINE_MS,
    });
    if (!added || added.code !== 0) {
      await fsp.rm(dir, { recursive: true, force: true });
      throw new Error(`git worktree add ${rev} failed (rc=${added && added.code})`);
    }
    return {
      dir,
      remove: async () => {
        await runGit({
          name: 'probe-worktree-remove',
          argv: ['git', '-C', root, 'worktree', 'remove', '--force', '--force', dir],
          cwd: root,
          deadlineMs: GIT_DEADLINE_MS,
        }).catch(() => { /* expected: a locked worktree we could not deregister is reclaimed on the next run */ });
        await fsp.rm(dir, { recursive: true, force: true });
      },
    };
  };
  const ctx = {
    db: deps.db,
    // The receipt write's owner seam. `lib/api/lane-probe.js#ctxFor` wires it to
    // `dbModule.insertProbeReceipt`, so the write lands in the db-owner worker (5,000 ms lock wait)
    // rather than on this thread's 0 ms core handle. `db` stays the READ handle (budget + lookups).
    insertReceipt: deps.insertReceipt,
    session,
    privateTmpRoot,
    now: deps.now || Date.now,
    // The `test` kind's dependency pre-flight, against this session's own root.
    missingTestDeps: () => missingTestDeps(root),
    runGit,
    probeArgv: sandboxProbeArgv,
    spawnBounded: async (argv, { deadlineMs }) => (runCheck
      ? runCheck({ name: 'probe-run', argv, cwd: root, deadlineMs })
      : { code: null, killed: false, output: '' }),
    makeWorktree,
    runFilesAtRev: tooling
      ? realRunFilesAtRev({ root, runCheck, runGit, tooling })
      : async () => ({ ran: false, reason: 'deps_unavailable' }),
    resolveRevs: async (cwd) => {
      const head = await runGit({ name: 'probe-rev-head', argv: ['git', 'rev-parse', 'HEAD'], cwd, deadlineMs: GIT_DEADLINE_MS });
      const base = await runGit({ name: 'probe-rev-base', argv: ['git', 'merge-base', 'HEAD', 'main'], cwd, deadlineMs: GIT_DEADLINE_MS });
      return {
        head: head && head.code === 0 ? head.output.trim() : '',
        merge_base: base && base.code === 0 ? base.output.trim() : '',
      };
    },
  };
  // The packet backend's one switch. `deps.runDocker` (a test's fake, or an operator's own
  // runner) wins; otherwise the packet ctx drives docker through this ctx's own `spawnBounded`, so the
  // door's existing spawn/deadline path is the single place a child process is launched from.
  Object.defineProperty(ctx, 'resolvePacketContext', {
    value: packetResolverFor({
      session,
      deps,
      root,
      runDocker: typeof deps.runDocker === 'function'
        ? deps.runDocker
        : (check) => ctx.spawnBounded(check.argv, { deadlineMs: check.deadlineMs }),
      privateTmpRoot,
    }),
    enumerable: false,
  });
  return ctx;
}

module.exports = {
  runProbe,
  productionContext,
  makeBrokeredRunCheck,
  brokeredRunCheck,
  validateRequest,
  missingTestDeps,
  readBudget,
  resolveRevShas,
  fileExistsAtRev,
  testDeadlineMs,
  toPublicReceipt,
  recordReceipt,
  sha256Hex,
  pathRefusal,
  probeDoorEnabled,
  PROBE_CALLS_MAX,
  PROBE_WALL_MS,
  PROBE_TEST_DEADLINE_CAP_MS,
  TEST_DEPS_REL,
  ADMISSION_EXIT_CODE,
  REV_LABELS,
  KIND_VALUES,
  INTERPRETERS,
  MAX_TEST_FILES,
  GIT_DEADLINE_MS,
  REQUESTER_ROLES,
  RUN_CHECK_OUTPUT_CAP,
  RUN_CHECK_KILL_GRACE_MS,
};
