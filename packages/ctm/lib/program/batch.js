'use strict';

// The program
// BATCH — the store-level hand-in and the code-owned close rule.
//
// A TL finishing a change does NOT run the full gate and does NOT `land submit`. It calls
// `program_handin`, which records the lane's branch tip, its base and its changed paths, plus the
// pre-check receipt ({command, verdict:'PASS', receipt_path}) — the focused tier
// (`tools/test-gate.sh --fast --changed` plus the lane's own new tests) — and joins the program's batch.
//
// The batch closes on code, not on a session: eight members (BATCH_MAX, the queue's own
// `landing.batch.max`), or the deadline (BATCH_WAIT_MIN after the FIRST hand-in), or because every
// ACTIVE lane of the program has handed in. `closeDue` is the sweep; it runs inside the program
// watchdog's existing 60 s tick (lib/program/watchdog.js#tickOnce, injected as `closeDue`) rather than
// on a timer of its own. The EM may close early with a reason (`program_batch_close`).
//
// WHAT THIS MODULE IS NOT: the integrator. Merging the members in hand-in order, regenerating the
// generated-file families and committing the batch is the integrator's job; attribution/verdict handling
// is the verdict handler's. Batch SELECTION and gate evidence stay the landing queue's own modules
// (lib/landing/batch-selector.js, lib/landing/batch-evidence.js): this module adds no parallel
// selector, and
// `program_batch_status.gate` stays null until the integrator records a gate run.
//
// EVERY DEPENDENCY IS INJECTED — the store mutation surface, the core handle, the clock and BOTH git
// readers — so the acceptance criteria run on an in-memory SQLite handle with fake git facts and a
// fake clock, never a repository and never a port. Production git (`createBatchRoutes`'s default) is
// read-only `git --no-optional-locks` through an ASYNC, time-bounded execFile (gitRead below): the doors
// run on CTM's single event loop, so a sync spawn (lib/landing/git.js#runGitRaw) is not usable here.
//
//   * gitAheadOf({branch, base, repoRoot}) -> {ahead:number, tip?:string} | number | boolean
//     "is this branch ahead of its base" — zero, false, null or an unresolvable name is NOT ahead.
//   * gitChangedPaths({branch, base, repoRoot, tip}) -> string[] | {paths:string[]}

const { ProgramError } = require('./staffing');
const {
  getMember, getLane, listLanes, getOpenBatch, latestBatch, listOpenBatches, listBatchMembers,
} = require('./store-read');

// BATCH_MAX = 8 members (the queue's landing.batch.max) and
// BATCH_WAIT_MIN = 30 after the first hand-in. Provisional values; the acceptance test measures and tunes them.
const BATCH_MAX = 8;
const BATCH_WAIT_MIN = 30;
const BATCH_WAIT_MS = BATCH_WAIT_MIN * 60_000;

// The pre-check verdict that admits a hand-in (the focused tier passed).
const PRECHECK_PASS = 'PASS';

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireMutate(deps) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/batch: deps.mutate is required');
  return deps.mutate;
}

function requireDb(deps) {
  if (!deps.db) throw new TypeError('program/batch: deps.db is required');
  return deps.db;
}

/**
 * Is this lane recorded as a PLAIN FOLDER lane? `placement.workspace.kind` is the
 * record the create door writes (lib/program/lane-workspace.js); a row without one — every lane
 * created before this change, and every adopted lane — is never read as a folder lane, so the git-only
 * doors keep admitting them and only an explicit `folder` is refused.
 * @param {object|null} lane a store-read lane row
 * @returns {boolean}
 */
function isFolderLane(lane) {
  const placement = lane && lane.placement;
  return Boolean(placement && placement.workspace && placement.workspace.kind === 'folder');
}

/** Epoch ms from the injected clock (a Date, an epoch number, or null → now). */
function nowMsOf(deps) {
  if (typeof deps.now !== 'function') return Date.now();
  const value = deps.now();
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** `{ahead:2, tip:'abc'}` / `2` / `true` → ahead (and the tip when the reader supplied one). */
function readAhead(result) {
  if (result === null || result === undefined || result === false) return { ahead: 0, tip: null };
  if (typeof result === 'boolean') return { ahead: result ? 1 : 0, tip: null };
  if (typeof result === 'number') return { ahead: Number.isFinite(result) ? result : 0, tip: null };
  const ahead = Number(result.ahead);
  return {
    ahead: Number.isFinite(ahead) ? ahead : 0,
    tip: nonEmptyString(result.tip) ? String(result.tip).trim() : null,
  };
}

/**
 * `program_handin`. The caller must be the TL member of THAT ticket (`lane_not_member`
 * otherwise — naming another lane's ticket buys nothing); the pre-check must have PASSED with a
 * receipt (`precheck_missing`); and the branch must be ahead of its base (`branch_not_ahead`).
 *
 * @returns {Promise<{batch_id:string, position:number, closes_at:string}>}
 */
async function handin(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'program_handin needs the caller session identity.', {});
  const ticketId = String(args.ticketId || '').trim();
  if (!ticketId) throw refuse('invalid_request', 'program_handin needs a ticket_id.', { field: 'ticket_id' });

  const lane = getLane(db, ticketId);
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });

  // The caller's identity is the door's, never an argument: a TL may hand in its OWN lane only.
  const member = getMember(db, callerSessionId);
  if (!member || member.role !== 'tl' || String(member.ticketId || '') !== ticketId) {
    throw refuse('lane_not_member', 'Only the TL of this lane may hand it in.', { ticket_id: ticketId, ctm_session_id: callerSessionId });
  }

  const precheck = args.precheck && typeof args.precheck === 'object' ? args.precheck : {};
  if (String(precheck.verdict || '') !== PRECHECK_PASS || !nonEmptyString(precheck.receipt_path)) {
    throw refuse('precheck_missing', 'A hand-in needs a PASSED pre-check with a receipt_path.', {
      ticket_id: ticketId, verdict: precheck.verdict === undefined ? null : String(precheck.verdict),
    });
  }

  // A plain-folder lane has no branch, so a hand-in could only ever answer
  // `branch_not_ahead` — a misleading refusal that names the wrong fix. It is refused by its OWN code,
  // before any git read (gitAheadOf is never called for a lane that has no git).
  if (isFolderLane(lane)) {
    throw refuse('lane_not_git', `Lane ${lane.slug} works in a plain folder: it has no branch to hand in. Deliver with program_report and let the EM end the lane.`, { ticket_id: ticketId });
  }

  const branch = String(args.branch || '').trim();
  if (!branch) throw refuse('invalid_request', 'program_handin needs a branch.', { field: 'branch' });
  const base = String(args.base || deps.baseBranch || 'main').trim();
  if (typeof deps.gitAheadOf !== 'function') throw new TypeError('program/batch: deps.gitAheadOf is required');
  const gitChangedPaths = typeof deps.gitChangedPaths === 'function' ? deps.gitChangedPaths : null;

  const ahead = readAhead(await deps.gitAheadOf({ branch, base, repoRoot: lane.repoRoot }));
  if (ahead.ahead < 1) {
    throw refuse('branch_not_ahead', `Branch ${branch} is not ahead of ${base}.`, { ticket_id: ticketId, branch, base });
  }
  const tip = ahead.tip || (nonEmptyString(args.tip) ? String(args.tip).trim() : branch);
  const changed = gitChangedPaths ? await gitChangedPaths({ branch, base, repoRoot: lane.repoRoot, tip }) : [];
  const paths = Array.isArray(changed) ? changed.map(String) : (Array.isArray(changed && changed.paths) ? changed.paths.map(String) : []);

  const at = nowMsOf(deps);
  let batch = getOpenBatch(db, lane.programId);
  if (!batch) {
    // After a close a hand-in opens a NEW batch — the closed one is never reopened, and its
    // members are untouched. `closes_at` is measured from the FIRST hand-in of this batch.
    const opened = await mutate('programBatchOpen', {
      programId: lane.programId,
      openedAt: toIso(at),
      closesAt: toIso(at + BATCH_WAIT_MS),
    });
    const batchId = opened && opened.id ? opened.id : opened;
    batch = getOpenBatch(db, lane.programId) || { id: batchId, closesAt: toIso(at + BATCH_WAIT_MS) };
  }
  await mutate('programBatchAddMember', {
    batchId: batch.id,
    ticketId,
    branch,
    tip,
    base,
    pathsJson: JSON.stringify(paths),
    precheckJson: JSON.stringify({
      command: precheck.command === undefined || precheck.command === null ? null : String(precheck.command),
      verdict: PRECHECK_PASS,
      receipt_path: String(precheck.receipt_path),
    }),
    state: 'pending',
    // The member's own hand-in clock. The integrator reads it back as
    // `handedInAt` and reports the batch's hand-in spread as last - first.
    handedInAt: toIso(at),
  });
  const members = listBatchMembers(db, batch.id);
  const position = Math.max(members.findIndex((row) => row.ticketId === ticketId) + 1, 1);
  return { batch_id: batch.id, position, closes_at: batch.closesAt };
}

/**
 * The code-owned sweep: close every open batch that has reached BATCH_MAX members, whose
 * deadline has passed, or whose program has handed in on every ACTIVE lane.
 *
 * @param {number} nowMs the tick's clock
 * @returns {Promise<string[]>} the batch ids this call closed (in oldest-first order)
 */
async function closeDue(nowMs, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const at = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const closed = [];
  for (const batch of listOpenBatches(db)) {
    const members = listBatchMembers(db, batch.id);
    const handedIn = new Set(members.map((row) => row.ticketId));
    // "all ACTIVE lanes have handed in": an ended lane never blocks the batch. A program
    // with no active lane left and at least one member has nothing else to wait for.
    // A plain-folder lane is never a batch member, so leaving it in `active` would let a
    // mixed program never reach `all_handed_in` — it is not a lane with work to integrate.
    const active = listLanes(db, batch.programId).filter((lane) => !lane.ended && !isFolderLane(lane));
    const allHandedIn = active.length
      ? active.every((lane) => handedIn.has(lane.ticketId))
      : members.length > 0;
    const deadlineMs = Date.parse(String(batch.closesAt || ''));
    let reason = null;
    if (allHandedIn) reason = 'all_handed_in';
    else if (members.length >= BATCH_MAX) reason = 'size';
    else if (Number.isFinite(deadlineMs) && at >= deadlineMs) reason = 'deadline';
    if (!reason) continue;
    const result = await mutate('programBatchClose', { id: batch.id, closedReason: reason, closedAt: toIso(at) });
    // A guarded close reports changes 0 when another caller got there first (the EM, or the previous
    // tick): the batch is closed either way, but only the caller that closed it reports it.
    if (!result || Number(result.changes) !== 0) closed.push(batch.id);
  }
  return closed;
}

/**
 * `program_batch_close` — the EM's "GO build now". EM of THAT program only (`not_em`).
 * @returns {Promise<{batch_id:string, closed_reason:string}>}
 */
async function closeBatch(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const programId = String(args.programId || '').trim();
  if (!programId) throw refuse('invalid_request', 'program_batch_close needs a program_id.', { field: 'program_id' });
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!member || member.role !== 'em' || String(member.programId) !== programId) {
    throw refuse('not_em', 'Only the program EM may close its batch.', { ctm_session_id: callerSessionId, program_id: programId });
  }
  const batch = getOpenBatch(db, programId);
  if (!batch) throw refuse('no_open_batch', 'This program has no open batch.', { program_id: programId });
  const reason = nonEmptyString(args.reason) ? String(args.reason).trim() : 'em';
  await mutate('programBatchClose', { id: batch.id, closedReason: reason, closedAt: toIso(nowMsOf(deps)) });
  return { batch_id: batch.id, closed_reason: reason };
}

/**
 * `program_batch_status` — the program's newest batch, whatever its state. `gate` is null until
 * the integrator records a gate run; `ejected` is the list of members the gate will eject.
 * @returns {{program_id:string, batch_id:string|null, state:string|null, members:Array<object>,
 *   gate:object|null, ejected:Array<object>, closes_at:string|null, closed_reason:string|null}}
 */
function batchStatus(args = {}, deps = {}) {
  const db = requireDb(deps);
  const programId = String(args.programId || '').trim();
  if (!programId) throw refuse('invalid_request', 'program_batch_status needs a program_id.', { field: 'program_id' });
  const batch = latestBatch(db, programId);
  if (!batch) {
    return { program_id: programId, batch_id: null, state: null, members: [], gate: null, ejected: [], closes_at: null, closed_reason: null };
  }
  const members = listBatchMembers(db, batch.id).map((row) => ({
    ticket_id: row.ticketId, branch: row.branch, tip: row.tip, base: row.base, state: row.state,
  }));
  return {
    program_id: batch.programId,
    batch_id: batch.id,
    state: batch.state,
    members,
    gate: null, // {run_id, phase}
    ejected: listBatchMembers(db, batch.id)
      .filter((row) => row.state === 'ejected')
      .map((row) => ({ ticket_id: row.ticketId, reason: row.ejectReason })),
    closes_at: batch.closesAt,
    closed_reason: batch.closedReason,
  };
}

// --- the HTTP doors ------------------------------------------------------------------------
//
// The three route rows are BUILT here and registered by lib/api/programs.js, which is inside its
// file-size budget: the per-request plumbing (the runtime bearer, the caller session, the JSON body,
// the JSON writer) is injected, and every line of the door's behaviour — including the refusal →
// status map — lives in this module, the same split lib/program/rulings.js and lib/program/grants.js
// use for their own surfaces. `depsThunk()` is called per REQUEST, so a late configure() is seen.

/** A typed batch refusal → its HTTP status. */
function batchRefusalStatus(code) {
  switch (code) {
    case 'not_em': case 'lane_not_member': return 403;
    case 'lane_unknown': case 'program_unknown': case 'program_not_found': return 404;
    // `lane_not_git` is the folder-lane hand-in — a conflict with the lane's own shape, not
    // a server fault.
    case 'no_open_batch': case 'precheck_missing': case 'branch_not_ahead': case 'lane_not_git': return 409;
    case 'invalid_request': case 'caller_unresolved': return 400;
    default: return 500;
  }
}

/** `git` with `--no-optional-locks`, degrading to "no evidence" instead of a 500 on a bad checkout. */
// Async git, bounded: a hand-in runs on CTM's single event loop, so a SYNC git read here would stall every
// session for its duration (main-thread rule; the same shape lib/api/permissions.js uses).
const GIT_READ_TIMEOUT_MS = 5000;
const execFileAsync = require('node:util').promisify(require('node:child_process').execFile);

async function gitRead(repoRoot, args) {
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd: repoRoot, timeout: GIT_READ_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
    });
    return { status: 0, stdout: String(stdout || '') };
  } catch {
    /* expected: a lane root that is not a readable git checkout (or a git that timed out) has no git evidence — the door answers its own typed refusal (branch_not_ahead / an empty path list), never a 500 */
    return { status: 1, stdout: '' };
  }
}

function productionGitDeps() {
  return {
    gitAheadOf: async ({ branch, base, repoRoot }) => {
      const count = await gitRead(repoRoot, ['rev-list', '--count', `${base}..${branch}`]);
      const tip = await gitRead(repoRoot, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
      return {
        ahead: count.status === 0 ? Number(count.stdout.trim()) || 0 : 0,
        tip: (tip.status === 0 && tip.stdout.trim()) || branch,
      };
    },
    gitChangedPaths: async ({ branch, base, repoRoot }) => (await gitRead(repoRoot, ['diff', '--name-only', `${base}...${branch}`])).stdout
      .split('\n').map((line) => line.trim()).filter(Boolean),
  };
}

/**
 * Build the three route rows for registerApiRoutes('programs', …).
 * @param {Function} depsThunk () => {db, mutate, git, baseBranch, readBody, sendJson, requireBearer,
 *   callerSessionIdOf, enabled, now, maxBodyBytes}
 * @returns {Array<{method:string, regex:RegExp, handler:Function}>}
 */
function createBatchRoutes(depsThunk) {
  const doors = (deps) => {
    const git = deps.git || productionGitDeps();
    const send = deps.sendJson;
    const core = () => ({
      db: typeof deps.db === 'function' ? deps.db() : deps.db,
      mutate: deps.mutate,
      now: deps.now,
      baseBranch: deps.baseBranch,
      gitAheadOf: git.gitAheadOf,
      gitChangedPaths: git.gitChangedPaths,
    });
    const callerSessionIdOf = typeof deps.callerSessionIdOf === 'function' ? deps.callerSessionIdOf : () => '';

    function refused(res, error) {
      if (error instanceof ProgramError) {
        return send(res, batchRefusalStatus(error.code), { ok: false, code: error.code, message: error.message });
      }
      throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
    }

    /** The shared prefix: the flag, the runtime bearer, the JSON body. Null = already answered. */
    async function open(req, res) {
      if (typeof deps.enabled === 'function' && !deps.enabled()) {
        send(res, 404, { ok: false, code: 'not_found' });
        return null;
      }
      if (typeof deps.requireBearer === 'function' && !deps.requireBearer(req, res)) return null;
      try {
        const body = await deps.readBody(req);
        return body && typeof body === 'object' ? body : {};
      } catch {
        /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
        send(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.' });
        return null;
      }
    }

    return {
      async handin(req, res, ticketId) {
        const data = await open(req, res);
        if (!data) return undefined;
        try {
          const result = await handin({ ...data, callerSessionId: callerSessionIdOf(req, data), ticketId }, core());
          return send(res, 200, { ok: true, ...result });
        } catch (error) {
          return refused(res, error);
        }
      },
      async close(req, res, programId) {
        const data = await open(req, res);
        if (!data) return undefined;
        try {
          const result = await closeBatch({ ...data, callerSessionId: callerSessionIdOf(req, data), programId }, core());
          return send(res, 200, { ok: true, ...result });
        } catch (error) {
          return refused(res, error);
        }
      },
      // A read: the caller must be a MEMBER of that program (naming another program buys nothing).
      async status(req, res, programId) {
        if (typeof deps.enabled === 'function' && !deps.enabled()) return send(res, 404, { ok: false, code: 'not_found' });
        if (typeof deps.requireBearer === 'function' && !deps.requireBearer(req, res)) return undefined;
        const db = typeof deps.db === 'function' ? deps.db() : deps.db;
        const callerSessionId = callerSessionIdOf(req, {});
        const member = callerSessionId && db ? getMember(db, callerSessionId) : null;
        if (!member || String(member.programId) !== String(programId)) {
          return send(res, 403, { ok: false, code: 'not_member', message: 'This session is not a member of that program.' });
        }
        try {
          return send(res, 200, { ok: true, ...batchStatus({ programId }, { db }) });
        } catch (error) {
          return refused(res, error);
        }
      },
    };
  };

  const route = (method, regex, key) => ({
    method,
    regex,
    handler: (req, res, url, params) => doors(depsThunk() || {})[key](req, res, params['1']),
  });
  return Object.freeze([
    route('POST', /^\/api\/programs\/lanes\/([^/]+)\/handin$/, 'handin'),
    route('POST', /^\/api\/programs\/([^/]+)\/batch\/close$/, 'close'),
    route('GET', /^\/api\/programs\/([^/]+)\/batch$/, 'status'),
  ]);
}

module.exports = {
  handin,
  closeDue,
  closeBatch,
  batchStatus,
  createBatchRoutes,
  productionGitDeps,
  batchRefusalStatus,
  BATCH_MAX,
  BATCH_WAIT_MIN,
  BATCH_WAIT_MS,
  PRECHECK_PASS,
};
