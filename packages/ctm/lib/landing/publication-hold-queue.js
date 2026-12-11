'use strict';

// The
// QUEUE-side publication hold — the freeze that keeps a job a HELD lane queued BEFORE the hold was set
// from ever being selected into a train (and so from being auto-published to origin).
//
// WHY THIS EXISTS. The CLI refuses a held lane's `land submit` (lib/landing/publication-hold-cli.js
// #assertNotPublicationHeld) and the server route refuses too. Both are SUBMIT-TIME guards: they see
// only the moment a job is written. A job already in `queue.json` when the hold is set is untouched by
// them, and the runner would land it on its next pass — the queue auto-publishes (`publish.auto ===
// true`), so that landing reaches origin with no program guard ever having looked at it. This module is
// the missing READ-TIME half: the runner asks it, per candidate, "is this job publication-held right
// now?" — and a held job is simply not selected. It is NOT touched: no state change, no hold record, no
// escalation, no notice. When the hold is released (the lane marker is rewritten WITHOUT the
// `publicationHold` key) the next runner pass selects it exactly as it always would.
//
// ONE RULE, ONE SOURCE. The hold itself is the lane marker (`<worktree git dir>/ctm-program-lane.json`)
// read by lib/landing/publication-hold-cli.js#laneHoldOf — the same reader the submit-time guard uses, so
// the two guards can never disagree about whether a lane is held. This module only adds the "is this
// QUEUE JOB one this rule applies to?" decision on top of that read.
//
// THE ASYMMETRY IS STILL THE POINT. Every uncertainty — no marker, an unreadable marker, a marker
// naming another branch, an unresolvable submitter cwd — is a PASS: the job is NOT held, and lands
// exactly as before. Only a marker that really names THIS job's branch with `publicationHold.held ===
// true` holds it.
//
// MÉMOISATION. A runner pass asks the predicate about every candidate, and several jobs can share one
// lane (a branch's re-tip, a chain). The marker is therefore read ONCE per `(cwd, branch)` per pass, via
// `createPublicationHeldFilter` — build it at the top of the pass and let it go at the end.
//
// A PROGRAM-STAMPED
// job (`job.program = {id, ticketId}`) that was NOT submitted from a lane — a program batch runs
// from the CTM checkout, a forwarded job is queued into the integrator's own root — carries no lane
// marker on the box that queues it. For those the hold is read from the LANDING-ROOT LEDGER
// (lib/landing/publication-hold-ledger.js): `held:true` holds, `held:false` releases, and NO entry or an
// UNREADABLE ledger holds with the `publication_hold_unverified` reason (fail closed only inside
// scope).
//
// THE MARKER WINS FIRST; A LEDGER THAT SAYS HELD CAN STILL OVERRIDE A RELEASE.
// A job whose submitter checkout HAS a marker naming its own branch is judged by that marker first —
// held → `publication_hold`. A RELEASED marker is normally final (a release is a MARKER REWRITE
// and the marker is the verified source), which keeps the marker-only worlds green; believing a
// stale-or-absent ledger over a release would make a released lane job unlandable (it would read as
// "unverified") — the over-refusal to avoid. ONE case still consults the ledger under a released
// marker: a PROGRAM-STAMPED job (`job.program.id`) whose ledger is READABLE and whose entry is
// `held:true` is held — a marker mirror can FAIL (the hold route reports `mirror_failures`), and the
// landing-root ledger is the runner-side authority, so a ledger that positively says held must win. A
// released marker with no entry, an unreadable ledger, or `held:false` is not held. The ledger is
// likewise consulted where no marker speaks at all (no marker, an unreadable one, or one naming another
// branch), where fail-closed `publication_hold_unverified` applies to a KNOWN program member. An
// UNSTAMPED job with no held marker is never held, whatever the ledger says.

const path = require('node:path');

const { createEnvFlags } = require('../env-flags');
const { PUBLICATION_HOLD_FLAG } = require('../program/publication-hold');
const { laneHoldOf } = require('./publication-hold-cli');
const { readHoldLedger } = require('./publication-hold-ledger');

/**
 * The waiting reason this module's jobs carry (read-only display). The runner never writes it into
 * a job — a publication-held job is left byte-for-byte untouched — but a reader (`land status`, the CTM
 * queue view) may name it beside the existing "why is this queued job not runnable" reasons
 * (`lib/landing/queue-holds.js#isRunnableJob` → the `job.hold` vocabulary; `classifyDeferred`'s
 * `dependency_blocked`/`satisfied`/`lookahead`/`conflict`/`capacity` shapes). Spelled once here so the
 * display and any later consumer cannot drift.
 */
const PUBLICATION_HOLD_WAIT_REASON = 'publication_hold';

/**
 * The second waiting reason — a PROGRAM-STAMPED job whose hold could not be VERIFIED (no
 * ledger entry for its program, or an unreadable ledger). Inside scope an unreadable fact
 * refuses, but only for a KNOWN program member (a job the marker or the batch/forward stamp named).
 */
const PUBLICATION_HOLD_UNVERIFIED_REASON = 'publication_hold_unverified';

/**
 * How long a RELEASE that arrived through the `hold` stage (`by` starts with `forward:`) stays
 * in force without being re-sent. A forwarded release is a LEASE, not a durable fact: the box that owns
 * the program (`home`) re-sends it on cadence (`lib/program/hold-reseed.js#RELEASE_REFRESH_INTERVAL_MS`,
 * 3 min — a third of this bound), so a delivery that keeps failing can strand a stale release for at most
 * one lease. 10 min is the bound: it comfortably covers a mirror's retry cadence plus one missed tick,
 * while an abandoned home box (a decommissioned or offline CTM) stops holding a repository's jobs open
 * for ever. Locally written entries (`by` = `watchdog` / a session) and every `held:true` entry NEVER
 * expire — only a forwarded release does.
 */
const RELEASE_LEASE_MS = 600_000;

/** The caller's lease bound (`opts.leaseMs` — tests shrink it), or `RELEASE_LEASE_MS`. */
function releaseLeaseMs(opts) {
  const value = Number(opts && opts.leaseMs);
  return Number.isFinite(value) && value >= 0 ? value : RELEASE_LEASE_MS;
}

/** An entry's `writtenAt` as epoch ms, or `null` when it carries no readable stamp. */
function writtenAtMs(entry) {
  const raw = entry && entry.writtenAt;
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Is `entry` a FORWARDED release whose lease has run out? True only for an entry written through
 * the `hold` stage (`by` = `forward:<box>`) with `held:false` whose `writtenAt` is older than the lease
 * — or is missing/unreadable, which fails closed (the runner cannot show the release is fresh). A
 * locally written entry and any `held:true` entry are never expired here.
 */
function releaseLeaseExpired(entry, opts) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.held !== false) return false;
  const by = entry.by === undefined || entry.by === null ? '' : String(entry.by);
  if (!by.startsWith('forward:')) return false;
  const at = writtenAtMs(entry);
  if (at === null) return true;
  const now = Number(opts && opts.now);
  return (Number.isFinite(now) ? now : Date.now()) - at > releaseLeaseMs(opts);
}

/**
 * The job kinds the runner submits TO ITSELF, which no lane marker can speak for. Each is
 * exempt outright — a `sync` publish has no branch owner to ask, a `revert`/`regenerate`/`quarantine`
 * job carries no submitter worktree, and the queue is the one that wrote it. (`submittedBy.session` is
 * null on all of them; see lib/landing/queue-holds.js#85 for the same "the queue's own job" test.)
 *
 * An ordinary `land submit` job carries NO `kind` field at all (lib/landing/submit.js#buildJobRecord),
 * so the test is "absent kind, or a kind not listed here", never "kind === 'lane'".
 */
const RUNNER_INTERNAL_KINDS = Object.freeze(['sync', 'revert', 'regenerate', 'quarantine']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The one flag reader, against the caller's `env` when it named one, else this process's own. */
function publicationHoldOn(env) {
  const reader = env === undefined || env === null
    ? createEnvFlags({ warn: () => {} })
    : createEnvFlags({ env, warn: () => {} });
  return reader.boolFlag(PUBLICATION_HOLD_FLAG, true);
}

/**
 * Is this a job a LANE submitted — the only kind a lane marker can speak for? A job with no
 * `kind` is an ordinary `land submit` (buildJobRecord writes none). The runner-internal kinds are
 * exempt. A `kind:'resolve'` job is the one judgement call: the queue writes resolve jobs itself
 * (`submittedBy.session` null, no lane to hold) AND `land resolve` writes them for a session — so only a
 * SESSION-submitted resolve is a lane job here, and even then the marker has the last word.
 *
 * @param {object} job
 * @returns {boolean}
 */
function isOrdinaryLaneJob(job) {
  if (!job || typeof job !== 'object') return false;
  const kind = job.kind === undefined || job.kind === null ? '' : String(job.kind);
  if (kind === '') return true;
  if (RUNNER_INTERNAL_KINDS.includes(kind)) return false;
  if (kind === 'resolve') return nonEmptyString(job.submittedBy && job.submittedBy.session);
  // Any other kind is not a lane job this rule has authority over — never held (the fail-safe direction).
  return false;
}

/**
 * The program a job is stamped with (`job.program = {id, ticketId}`), or `''`. An ordinary
 * job has no `program` key at all, so its record is byte-identical to a pre-change one.
 */
function programIdOf(job) {
  const program = job && job.program;
  if (!program || typeof program !== 'object' || Array.isArray(program)) return '';
  return nonEmptyString(program.id) ? String(program.id).trim() : '';
}

/**
 * The landing root whose ledger covers `job`. The caller may hand it (`opts.root` — the
 * runner's `ctx.root`); otherwise it is derived from the job's own `repo` field (`buildJobRecord` writes
 * `repo: ctx.common`, and `landing root = <common dir>/landing`). `''` when neither is available, which
 * the caller reads as "cannot verify".
 */
function ledgerRootFor(job, root) {
  if (nonEmptyString(root)) return String(root);
  const repo = job && typeof job.repo === 'string' ? job.repo.trim() : '';
  return repo ? path.join(repo, 'landing') : '';
}

/**
 * WHY `job` is publication-held right now, or `null` when it is not. True-ish
 * verdicts carry the wait reason (`publication_hold`, or `publication_hold_unverified` for a program
 * member whose hold could not be read); the boolean predicate is `isPublicationHeldJob` below.
 *
 * The cheap facts (`isPublicationHeldJobEligible`: the flag, `publish.auto`, no `publicationAdmission`,
 * an ordinary lane job) gate everything. Then, IN ORDER:
 *   1. the job's submitter checkout's lane marker for ITS branch (`laneHoldOf` — the submit guard's own
 *      reader): `held: true` → held, `publication_hold`;
 *   2. the marker RELEASED (`held:false`) — the ledger may still override it, but ONLY a readable
 *      `held:true` entry on a PROGRAM-STAMPED job does: that → held, `publication_hold`; any other
 *      ledger state (no entry, unreadable, `held:false`) → not held (the marker is the verified source);
 *   3. NO marker named this branch, and the job is PROGRAM-STAMPED (`job.program.id`) → the
 *      landing-root ledger: `held:true` → held; `held:false` → not held; NO entry or an unreadable
 *      ledger → held, `publication_hold_unverified` (fail-closed inside scope);
 *   4. otherwise → not held.
 *
 * Pure with respect to the queue: it reads disk and writes nothing.
 *
 * @param {object} job a queue job record
 * @param {{config?:object|null, env?:object|null, root?:string|null, ledger?:object|null,
 *   readLedger?:Function|null, now?:number}} [opts] the target landing config (its `publish` block), the
 *   environment to read the flag from, the landing root, a pre-read ledger, or an injectable ledger
 *   reader (tests); `now` is the lease clock.
 * @returns {Promise<string|null>}
 */
async function publicationHoldReason(job, { config, env, root, ledger, readLedger, now } = {}) {
  if (!publicationHoldOn(env)) return null;
  if (!job || typeof job !== 'object') return null;
  if (!isPublicationHeldJobEligible(job, config, env)) return null;
  const cwd = job.submittedBy && job.submittedBy.cwd;
  let marker = LANE_NONE;
  if (nonEmptyString(cwd)) marker = laneVerdictOf(await laneHoldOf(String(cwd), job.branch));
  if (marker === LANE_HELD) return PUBLICATION_HOLD_WAIT_REASON;
  const programId = programIdOf(job);
  if (!programId) return null;
  // A released marker still consults the ledger (a marker MIRROR can fail); no marker at all does too,
  // where an unknown state fails closed. Unify both through `verdictFrom` so this path and the memoised
  // filter can never drift.
  const result = await readLedgerFor(job, { root, ledger, readLedger });
  return verdictFrom(marker, programId, result, { now });
}

/**
 * The ONE verdict rule, given a lane-marker verdict, a program id and a ledger read
 * result — shared by `publicationHoldReason` and the memoised filter so the two cannot disagree.
 *   * the marker HELD → held, whatever the ledger says;
 *   * the marker RELEASED → held ONLY by a readable `held:true` entry (a failed mirror must not leave a
 *     truly-held program landable); every other ledger state leaves the release final;
 *   * no marker → the ledger is the sole authority: `held:true`/`held:false` decide, and an unreadable
 *     ledger or a missing entry is `publication_hold_unverified` (fail closed for a known member).
 * A job with no program id is never held on the ledger's account.
 *
 * `opts.now`/`opts.leaseMs` drive the forwarded-release LEASE (`entryVerdict`).
 */
function verdictFrom(marker, programId, result, opts) {
  if (marker === LANE_HELD) return PUBLICATION_HOLD_WAIT_REASON;
  if (!programId) return null;
  const ok = Boolean(result && result.ok === true);
  const entry = ok && result.programs ? result.programs[programId] : null;
  if (marker === LANE_RELEASED) return entry && entry.held === true ? PUBLICATION_HOLD_WAIT_REASON : null;
  if (!ok) return PUBLICATION_HOLD_UNVERIFIED_REASON;
  return entryVerdict(entry, opts);
}

/** The three verdicts a lane-marker read can give a job — the memoised value of `createPublicationHeldFilter`. */
const LANE_HELD = 'held';
const LANE_RELEASED = 'released';
const LANE_NONE = 'none';

/** A `laneHoldOf` result as one of the three verdicts above (`null`/undefined = no marker named the branch). */
function laneVerdictOf(lane) {
  if (!lane) return LANE_NONE;
  return lane.held === true ? LANE_HELD : LANE_RELEASED;
}

/** One ledger entry's verdict — `true` held, `false` released, `null` "cannot verify".
 *  A KNOWN program with NO entry is unverified (fail closed inside scope), never silently released.
 *  A `false` entry written through the `hold` stage is a LEASE — once its `RELEASE_LEASE_MS`
 *  runs out it reads as unverified, so a release whose re-send keeps failing cannot stay effective. */
function entryVerdict(entry, opts) {
  if (!entry || typeof entry !== 'object') return PUBLICATION_HOLD_UNVERIFIED_REASON;
  if (entry.held === true) return PUBLICATION_HOLD_WAIT_REASON;
  if (entry.held !== false) return PUBLICATION_HOLD_UNVERIFIED_REASON;
  if (releaseLeaseExpired(entry, opts)) return PUBLICATION_HOLD_UNVERIFIED_REASON;
  return null;
}

/** The landing-root ledger for `job`, from a pre-read value, an injected reader, or the module default.
 *  A ROOT is only required when the DEFAULT reader is used: a caller that injected its own reader (a
 *  test, a future adapter) owns how it finds the document, so an unresolvable root costs it nothing. */
async function readLedgerFor(job, { root, ledger, readLedger } = {}) {
  if (ledger && typeof ledger === 'object') return ledger;
  const injected = typeof readLedger === 'function';
  const ledgerRoot = ledgerRootFor(job, root);
  if (!injected && !ledgerRoot) return { ok: false, programs: {} };
  try {
    const result = await (injected ? readLedger : readHoldLedger)(ledgerRoot);
    return result && typeof result === 'object' ? result : { ok: false, programs: {} };
  } catch {
    /* REPORT: an unreadable ledger is "cannot verify" — the caller fails closed for a known member */
    return { ok: false, programs: {} };
  }
}

/**
 * Is `job` publication-held right now? The boolean form of `publicationHoldReason`
 * (kept boolean so every existing caller is unchanged).
 *
 * @param {object} job a queue job record
 * @param {{config?:object|null, env?:object|null, root?:string|null}} [opts]
 * @returns {Promise<boolean>}
 */
async function isPublicationHeldJob(job, opts = {}) {
  return (await publicationHoldReason(job, opts)) !== null;
}

/**
 * The predicate, memoised for ONE runner pass. Several candidates can share a lane (a
 * re-tip, a chain) and a whole queue shares one landing root, so the marker under each `(cwd, branch)`
 * and the ledger for each root are read at most once per filter; the caches live only as long as it
 * does. `reason(job)` is the un-collapsed verdict a status reader shows.
 *
 * `facts(job)`/`verdictOf(facts)` split `reason` into the two halves a take-time re-check
 * needs — the pass-start MARKER verdict (memoised, never re-read) and the program/ledger identity —
 * so `heldJobIdsFromFacts` can re-derive a pass's held set SYNCHRONOUSLY from a fresh ledger read just
 * before the draw, with the async marker reads left behind. `ledgerRevOf(root)` is the revision of the
 * ledger this pass read for that root.
 *
 * @param {{config?:object|null, env?:object|null, root?:string|null, readLedger?:Function|null,
 *   now?:number}} [opts]
 * @returns {{isHeld:(job:object)=>Promise<boolean>, isPublicationHeld:(job:object)=>Promise<boolean>,
 *   reason:(job:object)=>Promise<string|null>, facts:(job:object)=>Promise<object|null>,
 *   verdictOf:(facts:object|null)=>Promise<string|null>, ledgerRevOf:(root:string)=>number}}
 */
function createPublicationHeldFilter({ config, env, root, readLedger, now } = {}) {
  const memo = new Map();
  const ledgerMemo = new Map();
  const verdictOpts = { now };
  /** The pass-start facts for `job`, or `null` when the rule does not cover it at all. */
  async function facts(job) {
    if (!job || typeof job !== 'object') return null;
    // A cached marker verdict is only usable when the cheap facts still hold for THIS job — a shared
    // lane's second job may carry an admission the first did not, and an admission always wins.
    if (!isPublicationHeldJobEligible(job, config, env)) return null;
    const cwd = job.submittedBy && job.submittedBy.cwd;
    const branch = job.branch === undefined || job.branch === null ? '' : String(job.branch);
    let marker = LANE_NONE;
    if (nonEmptyString(cwd)) {
      const key = `${cwd}\u0000${branch}`;
      if (memo.has(key)) {
        marker = memo.get(key);
      } else {
        marker = laneVerdictOf(await laneHoldOf(String(cwd), branch));
        memo.set(key, marker);
      }
    }
    const programId = programIdOf(job);
    const ledgerRoot = programId ? ledgerRootFor(job, root) : '';
    return { id: job.id, marker, programId, ledgerRoot };
  }
  async function readLedgerCached(ledgerRoot, injected) {
    if (ledgerMemo.has(ledgerRoot)) return ledgerMemo.get(ledgerRoot);
    let result;
    try {
      result = await (injected ? readLedger : readHoldLedger)(ledgerRoot);
    } catch {
      /* REPORT: an unreadable ledger is "cannot verify" — fail closed for a known member */
      result = { ok: false, programs: {} };
    }
    if (!result || typeof result !== 'object') result = { ok: false, programs: {} };
    ledgerMemo.set(ledgerRoot, result);
    return result;
  }
  /** The verdict for a pass-start `facts` record — the async half (ledger read) of `reason`. */
  async function verdictOf(f) {
    if (!f) return null;
    if (f.marker === LANE_HELD) return PUBLICATION_HOLD_WAIT_REASON;
    if (!f.programId) return null;
    // The same rule as `publicationHoldReason` (`verdictFrom`): a released marker still consults the
    // ledger, so a failed marker mirror cannot leave a truly-held program landable. A caller with an
    // injected reader and no root skips the root check (it owns how it finds the document).
    const injected = typeof readLedger === 'function';
    if (!injected && !f.ledgerRoot) return verdictFrom(f.marker, f.programId, { ok: false, programs: {} }, verdictOpts);
    const result = await readLedgerCached(f.ledgerRoot || '\u0000injected', injected);
    return verdictFrom(f.marker, f.programId, result, verdictOpts);
  }
  async function reason(job) {
    return verdictOf(await facts(job));
  }
  async function isHeld(job) {
    return (await reason(job)) !== null;
  }
  /** The `rev` this pass read for `ledgerRoot` — 0 when it was never read (or unreadable). */
  function ledgerRevOf(ledgerRoot) {
    const cached = ledgerMemo.get(ledgerRoot || '\u0000injected');
    return cached && Number.isInteger(cached.rev) ? cached.rev : 0;
  }
  return { isHeld, isPublicationHeld: isHeld, reason, facts, verdictOf, ledgerRevOf };
}

/**
 * The pass's held ids AND the facts + ledger revisions needed to re-derive them just before
 * the take. `revs` maps each distinct ledger root the pass read to its revision; `facts` are the
 * pass-start marker verdicts (never re-read).
 *
 * @returns {Promise<{ids:string[], facts:Array<object>, revs:object}>}
 */
async function heldPassSnapshot(jobs, { config, env, root, readLedger, now } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const pass = createPublicationHeldFilter({ config, env, root, readLedger, now });
  const facts = [];
  const ids = [];
  for (const job of list) {
    // eslint-disable-next-line no-await-in-loop -- one marker/ledger read per distinct key; `pass` memoises it
    const f = await pass.facts(job);
    if (!f || f.id === undefined) continue;
    facts.push(f);
    // eslint-disable-next-line no-await-in-loop -- the verdict reuses `pass`'s memoised ledger read
    if ((await pass.verdictOf(f)) !== null) ids.push(f.id);
  }
  const revs = {};
  for (const f of facts) {
    if (!f.ledgerRoot || Object.prototype.hasOwnProperty.call(revs, f.ledgerRoot)) continue;
    revs[f.ledgerRoot] = pass.ledgerRevOf(f.ledgerRoot);
  }
  return { ids, facts, revs };
}

/**
 * The held ids for a pass's `facts`, derived SYNCHRONOUSLY from freshly read ledgers —
 * the take-time re-check's recompute. `ledgers` is `(ledgerRoot) => {ok, programs, rev}` (or a plain
 * object keyed by root); a root it does not answer reads as unreadable, so a program-stamped job fails
 * closed exactly as it would have at pass start.
 *
 * @param {Array<object>} facts
 * @param {Function|object} ledgers
 * @param {{now?:number, leaseMs?:number}} [opts]
 * @returns {string[]}
 */
function heldJobIdsFromFacts(facts, ledgers, opts = {}) {
  const list = Array.isArray(facts) ? facts : [];
  const lookup = typeof ledgers === 'function' ? ledgers : (r) => (ledgers && ledgers[r]) || { ok: false, programs: {} };
  const verdictOpts = { now: opts.now, leaseMs: opts.leaseMs };
  const ids = [];
  for (const f of list) {
    if (!f || f.id === undefined) continue;
    if (f.marker === LANE_HELD || !f.programId) {
      if (f.marker === LANE_HELD) ids.push(f.id);
      continue;
    }
    const result = lookup(f.ledgerRoot);
    if (verdictFrom(f.marker, f.programId, result && typeof result === 'object' ? result : { ok: false, programs: {} }, verdictOpts) !== null) {
      ids.push(f.id);
    }
  }
  return ids;
}

/** The cheap, marker-independent half of `isPublicationHeldJob` — split out so a memoised lane verdict
 *  is never applied to a job the rule does not cover (an admitted job, a non-lane kind, a dead flag). */
function isPublicationHeldJobEligible(job, config, env) {
  if (!publicationHoldOn(env)) return false;
  const publish = config && typeof config === 'object' ? config.publish : null;
  if (!publish || publish.auto !== true) return false;
  if (job.publicationAdmission) return false;
  return isOrdinaryLaneJob(job);
}

/**
 * The ids of the `jobs` that are publication-held — the ONE call a runner pass makes.
 * The marker is read once per distinct `(cwd, branch)` and the ledger once per landing root, even
 * across a whole queue, because the pass-through filter is shared. Returns `[]` for an empty/non-array
 * input, so a caller can pass a possibly-absent list without a guard.
 *
 * @param {Array<object>} jobs the pass's candidates (usually every queued job in the store)
 * @param {{config?:object|null, env?:object|null, root?:string|null, readLedger?:Function|null,
 *   filter?:{isHeld:Function}|null, now?:number}} [opts]
 * @returns {Promise<string[]>}
 */
async function heldJobIds(jobs, { config, env, root, readLedger, filter, now } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (!list.length) return [];
  const pass = filter || createPublicationHeldFilter({ config, env, root, readLedger, now });
  const ids = [];
  for (const job of list) {
    if (!job || typeof job !== 'object' || job.id === undefined) continue;
    // eslint-disable-next-line no-await-in-loop -- one marker/ledger read per distinct key; `pass` memoises it
    if (await pass.isHeld(job)) ids.push(job.id);
  }
  return ids;
}

module.exports = {
  PUBLICATION_HOLD_WAIT_REASON,
  PUBLICATION_HOLD_UNVERIFIED_REASON,
  RELEASE_LEASE_MS,
  RUNNER_INTERNAL_KINDS,
  isOrdinaryLaneJob,
  isPublicationHeldJob,
  isPublicationHeldJobEligible,
  publicationHoldReason,
  verdictFrom,
  releaseLeaseExpired,
  programIdOf,
  createPublicationHeldFilter,
  heldJobIds,
  heldPassSnapshot,
  heldJobIdsFromFacts,
};
