'use strict';
// The follow-up to "the red fixer must never silently fail to start": THE SPAWN
// GUARD — the two helpers a failed spawn needs so it cannot leak a worktree + a branch and cannot die
// on a name that is already taken. Both callers hand in their own `runGit`
// (`(args, {cwd}) -> stdout`, production `lib/fleet-resolver-tick.js runGitAsync`):
//
//   freeAttemptNames(runGit, {repoRoot, branchName, worktreeName})
//                        the attempt's worktree/branch names, guaranteed free. The failure: a fix
//                        request was reopened, `attemptForCluster`
//                        answered attempt 1 again, `git branch -m fix/red-<id>-a1` failed with "a
//                        branch named … already exists" (the earlier attempt's branch, already merged),
//                        and the worktree the prepared-create had just made was never removed — one
//                        leaked worktree+branch per 30 s pass until every slot `-a1-2..-a1-20` was
//                        gone.
//   removeWorktreeAndBranch(runGit, {repoRoot, cwd, branch, baseRef})
//                        the rollback: `git worktree remove --force <cwd>` run FROM THE REPO ROOT, then
//                        delete the temp branch — and only when that branch carries no commit past
//                        `baseRef`, so a spawn that failed late can never throw away work.
//
// ASYNC GIT ONLY for the two name helpers below (`bin/main-thread-lint.js` bans SYNC fs and every
// child-process launch on CTM's main thread; the claim helpers further down go through
// `lib/landing/state.js`'s sanctioned readers/writers and `state.withMutex`, exactly as
// `verifier-claim.js`/`train-claim.js` do). It lives in its own module because
// `lib/landing-fix-sessions.js` sits under its file-size ceiling and `lib/fleet-resolver-effects.js`
// must not grow either.

const path = require('node:path');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const landingState = require('./state');
const { intFlag } = require('../env-flags');

// How many candidate names ONE attempt may try: the base name plus `-2` … `-10`. A bound, not a target
// — the observed leak walked all the way to `fix-red-<id>-a1-20` before every pass failed.
const SPAWN_NAME_TRIES = 10;

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function messageOf(error) {
  return (error && error.message) || stringOf(error);
}

/**
 * Is this branch name already taken? `git rev-parse --verify --quiet refs/heads/<name>` prints the id
 * for a ref that is there and exits non-zero (so the injected async runner THROWS, `runGitAsync` uses
 * `execFile`) with no output for one that is not — the ordinary "the name is free" answer, and the
 * common case. Either signal counts as before: a throw or an empty answer is "free".
 * @param {(args: string[], options: {cwd: string}) => Promise<string>} runGit
 * @param {string} cwd the checkout to probe in
 * @param {string} name the branch name (WITHOUT `refs/heads/`)
 * @returns {Promise<boolean>}
 */
async function branchExists(runGit, cwd, name) {
  try {
    const printed = String(await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { cwd }) || '').trim();
    return printed.length > 0;
  } catch (error) {
    /* expected: `git rev-parse --verify --quiet` exits 1 for a branch that does not exist — "the name
       is free" is exactly the answer being asked for here, and it is the common case */
    void error;
    return false;
  }
}

/**
 * The attempt-scoped names, made collision-free: the base `<worktreeName>`/`<branchName>` if that
 * branch does not exist, else `-2`, `-3`, … The SAME final suffix is appended to the worktree name, so
 * the directory a human sees and the branch the pre-commit hook reads are one name.
 *
 * Throws a typed `spawn_name_exhausted` (never returns a name it has not verified) once every candidate
 * is taken — a caller that cannot name its worktree must fail loudly instead of re-driving the collision.
 *
 * @param {(args: string[], options: {cwd: string}) => Promise<string>} runGit
 * @param {{repoRoot?: string, branchName?: string, worktreeName?: string}} names
 * @returns {Promise<{branchName: string, worktreeName: string, suffix: string}>}
 */
async function freeAttemptNames(runGit, { repoRoot = '', branchName = '', worktreeName = '' } = {}) {
  const branch = stringOf(branchName);
  if (!branch) throw typedError('spawn_name_required', 'a fixer spawn needs a branch name');
  const worktree = stringOf(worktreeName);
  for (let index = 1; index <= SPAWN_NAME_TRIES; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`;
    const candidate = `${branch}${suffix}`;
    // Names an attempt TWICE (branch `fix/red-<id>-a<n>`, directory `fix-red-<id>-a<n>`), and the
    // name that actually lands on disk is the DIRECTORY spelling: `git-utils.js#createWorktree` runs
    // `git worktree add -b <candidateName> <candidatePath>` with `candidateName` = the directory name
    // (no `fix/`), and `lib/fleet-resolver-effects.js#prepareWorkspace` renames it to the `fix/…`
    // spelling only AFTER the create returns. A rolled-back create, or a request that closes with its
    // tree still on disk, therefore leaves the dashed twin behind — which the `refs/heads/<branch>`
    // probe above never sees, so the guard kept calling the name free and every 30 s pass consumed one
    // more slot (leaked `fix-red-*` worktrees). Probe BOTH spellings: a name is
    // free only when neither the branch nor its directory twin holds it.
    const twin = worktree ? `${worktree}${suffix}` : '';
    const taken = await branchExists(runGit, repoRoot, candidate)
      || (twin && twin !== candidate ? await branchExists(runGit, repoRoot, twin) : false);
    if (!taken) {
      return { branchName: candidate, worktreeName: `${worktree}${suffix}`, suffix };
    }
  }
  throw typedError(
    'spawn_name_exhausted',
    `no free branch name for ${branch} (tried ${SPAWN_NAME_TRIES})`,
  );
}

/** True when `branch`'s tip is reachable from `baseRef` — i.e. the branch carries no commit of its own.
 *  A missing/unresolvable ref, or any git failure, reads as `false`: never delete on doubt. */
async function isBranchAtBase(runGit, repoRoot, branch, baseRef) {
  const base = stringOf(baseRef);
  if (!base || base === branch) return false;
  try {
    await runGit(['merge-base', '--is-ancestor', branch, base], { cwd: repoRoot });
    return true;
  } catch (error) {
    /* expected: `git merge-base --is-ancestor` exits 1 for the common "the branch HAS its own commits"
       answer, which is the safe direction — the branch is kept */
    void error;
    return false;
  }
}

/**
 * The rollback for a spawn that did not finish: remove the worktree it just created (from the repo root)
 * and delete the branch the prepared-create gave it — but ONLY when that branch has no commits past
 * `baseRef`, so no work is ever destroyed. Best-effort by design: every step's failure is RETURNED
 * (`['<step>: <message>', …]`) rather than thrown, because a rollback failure must never mask the
 * original spawn error the caller is about to rethrow, and the caller is the one that reports it.
 *
 * @param {(args: string[], options: {cwd: string}) => Promise<string>} runGit
 * @param {{repoRoot?: string, cwd?: string, branch?: string, baseRef?: string}} target
 * @returns {Promise<string[]>} the failed steps, named (empty when the rollback was clean)
 */
async function removeWorktreeAndBranch(runGit, { repoRoot = '', cwd = '', branch = '', baseRef = '' } = {}) {
  const failures = [];
  const worktree = stringOf(cwd);
  if (worktree) {
    try {
      await runGit(['worktree', 'remove', '--force', worktree], { cwd: repoRoot });
    } catch (error) {
      // REPORT (returned): the caller names this in its own warn line; the branch step below still runs.
      failures.push(`worktree remove ${worktree}: ${messageOf(error)}`);
    }
  }
  const name = stringOf(branch);
  if (name && name !== 'HEAD' && name !== stringOf(baseRef)) {
    try {
      if (await isBranchAtBase(runGit, repoRoot, name, baseRef)) {
        await runGit(['branch', '-D', name], { cwd: repoRoot });
      }
    } catch (error) {
      // REPORT (returned): a branch left behind is the leak this module exists to prevent — named, never
      // swallowed.
      failures.push(`branch -D ${name}: ${messageOf(error)}`);
    }
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------------
// THE FIXER CLAIM: two live red fixers on one request set.
//
// WHAT WAS WRONG. The red fixer's single-flight lock was the `fixer` STAMP on the request records, and
// that stamp was written only AFTER the session existed (`02-is-ancestor.js#spawnOne` records it once
// `spawnOneOff` returns) and deleted the moment an attempt was settled. Two consequences:
//
//   * TWO fixers for one request set. Fix-request `<request-id>` carries two attempts —
//     session `aaaa1111…` (an earlier attempt, ended `why:'budget'`) and session
//     `bbbb2222…`. The second was spawned shortly after the first attempt was
//     SETTLED, but the first session's `claude` process was still running (pid <pid>, still alive
//     later) because nothing on disk said "this request set is still owned by a live session".
//   * A fixer that never loses its claim. `planFixer`'s only age bound (`why:'stale'`) fired solely on
//     `alive === null`; a session this process can SEE (`alive === true`) was never ended on age. One
//     fixer (pid <pid>, request `<request-id>`) stayed alive for days.
//
// THE CLAIM: a SET of per-cluster claims, not one record. `<landing root>/fixer-claim.json` holds
// `{contract, claims: [{token, pid, startedAt, sessionId, requests, expiredAt, expiredReason}, …]}`.
//
// WHY A SET. The first revision kept ONE record per repository and REPLACED it when a
// new, DISJOINT request set was acquired. That silently un-owned the first set while its fixer was still
// live, so the very next tick could spawn a second fixer for it — the original defect, reintroduced in
// a new shape. Ownership is per CLUSTER now: `acquireFixerClaim` REFUSES when ANY live, in-bound claim
// overlaps the incoming set and otherwise APPENDS; `attach`/`expire`/`release` act on the ONE claim
// named by its token; `readClaimFacts` returns the UNION of every live claim's request ids and expires
// each over-age claim on its own. An expired claim stays on disk (an operator can see the hand-off);
// `acquireFixerClaim` may replace it after the fact, and the request ids stay owned by whatever live
// claim still names them.
//
// LIVENESS — NO PID PROBE. A claim records the pid of the CTM process that spawned it,
// NOT the fixer session's own process, so `kill(pid, 0)` on it proves only that CTM is alive: after a
// CTM restart (a new pid) every still-live claim would read as a DEAD owner and be taken over while its
// fixer ran on — exactly the defect this claim exists to stop. The honest signals are used instead:
//   * AGE — a claim EXPIRES at `fixerClaimMaxAgeMs()`; and
//   * the claim's own SESSION liveness — `readClaimFacts` RELEASES a claim whose `sessionId` the probe
//     answers `gone` (the same `sessionLiveness` fact `planFixer` reads).
// `pid` stays on the record as operator evidence, never as the blocking decision.
//
// THE MAX AGE, justified from the store (`.git/landing/fix-requests/`): both attempts that ended
// `why:'budget'` and successful fixer attempts are far shorter than two hours, so 2 h is a safe
// ceiling — the same ceiling, for the same reason, that `FIXER_STALE_ATTEMPT_MS` already chose for an
// attempt this
// process cannot see. Overridable with `LAND_RED_FIXER_CLAIM_MAX_MS`.
const FIXER_CLAIM_FILENAME = 'fixer-claim.json';
// A SEPARATE mutex name from the queue's `.mutex` and from `verifier-claim`/`train-claim`, so an
// acquire made while another mutex of this root is held can never deadlock on it.
const FIXER_CLAIM_MUTEX_NAME = 'fixer-claim';
// v2: the record is `{contract, claims: [...]}` (v1 was a single claim object).
const FIXER_CLAIM_CONTRACT = 2;
const FIXER_CLAIM_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const REQUEST_IDS_MAX = 64;
// A safety valve, not a target: how many claims the store keeps. Normal operation holds 1–2 (one live
// fixer, plus the most recent hand-off); over the bound the OLDEST expired claims are dropped first.
const CLAIMS_MAX = 32;

/** The fixer-claim max age (ms) — `LAND_RED_FIXER_CLAIM_MAX_MS` overrides the measured default. */
function fixerClaimMaxAgeMs() {
  return intFlag('LAND_RED_FIXER_CLAIM_MAX_MS', FIXER_CLAIM_MAX_AGE_MS);
}

/** `<landing root>/fixer-claim.json`. */
function fixerClaimPath(root) {
  return path.join(stringOf(root), FIXER_CLAIM_FILENAME);
}

// One cluster's claim. `requests` is the request SET this attempt took (one cluster per
// attempt) — bounded, so a huge cluster can never grow the claim without bound. `expiredAt`/`expiredReason`
// are set (never cleared) when the claim is handed off, so an operator can read the hand-off.
function fixerClaimRecord({ token, pid, startedAt, sessionId = '', requests = [], expiredAt = '', expiredReason = '' } = {}) {
  const record = {
    contract: FIXER_CLAIM_CONTRACT,
    token: stringOf(token),
    pid: Number(pid),
    startedAt: stringOf(startedAt),
    sessionId: stringOf(sessionId),
    requests: (Array.isArray(requests) ? requests : []).map(stringOf).filter(Boolean).slice(0, REQUEST_IDS_MAX),
  };
  if (stringOf(expiredAt)) {
    record.expiredAt = stringOf(expiredAt);
    record.expiredReason = stringOf(expiredReason);
  }
  return record;
}

// Read-side states, kept apart the way `verifier-claim.js` keeps them: 'absent' (ENOENT, or a store
// with no claims — genuinely free), 'unreadable' (a file exists whose content cannot be used —
// OCCUPIED, never free) and 'ok'. This is the STRICT reader: callers whose safety property is "never
// treat unknown as free" (the acquire) use it. `readFixerClaims` is the LENIENT display reader.
function fixerClaimStatus(root) {
  let parsed;
  try {
    parsed = landingState.readJson(fixerClaimPath(root));
  } catch (error) {
    /* expected: bad JSON / an unreadable file — deliberately OCCUPIED, never treated as free */
    void error;
    return { status: 'unreadable', claims: [] };
  }
  if (parsed === null) return { status: 'absent', claims: [] };
  if (typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.claims)) {
    return { status: 'unreadable', claims: [] };
  }
  const claims = parsed.claims.filter((claim) => claim && typeof claim === 'object' && stringOf(claim.token));
  return { status: claims.length ? 'ok' : 'absent', claims };
}

/** Every claim on disk, newest first. LENIENT: a missing OR unreadable store reads as `[]`. */
function readFixerClaims(root) {
  const { status, claims } = fixerClaimStatus(root);
  if (status !== 'ok') return [];
  return [...claims].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** The newest claim, or `null`. Display-only convenience beside `readFixerClaims`. */
function readFixerClaim(root) {
  return readFixerClaims(root)[0] || null;
}

/** How old this claim is in ms. PURE. A missing/unparseable `startedAt` is `0` ("we cannot tell how old
 *  this claim is"), which can never reach the max age and so can never hand off a live attempt by itself. */
function fixerClaimAgeMs(claim, nowMsValue) {
  if (!claim) return 0;
  const began = Date.parse(stringOf(claim.startedAt));
  if (!Number.isFinite(began)) return 0;
  const age = Number(nowMsValue) - began;
  return Number.isFinite(age) ? Math.max(0, age) : 0;
}

/** Is this claim past its max age? PURE. An already-expired claim is expired for ever. */
function fixerClaimExpired(claim, nowMsValue, maxAgeMsValue = FIXER_CLAIM_MAX_AGE_MS) {
  if (!claim) return false;
  if (stringOf(claim.expiredAt)) return true;
  const max = Number(maxAgeMsValue);
  if (!Number.isFinite(max) || max <= 0) return false;
  return fixerClaimAgeMs(claim, nowMsValue) >= max;
}

/**
 * Does this claim still OWN its requests? PURE. `true` — a claim that is not expired: no second fixer
 * may take the requests it names. `false` — no claim, or an EXPIRED claim (its requests are handed off).
 *
 * NO pid PROBE: see the header. The recorded pid is CTM's, not the fixer's; probing it
 * would take over a live fixer after a CTM restart. A claim whose session has DIED is released by
 * `readClaimFacts` (the session-liveness read), not here.
 */
function fixerClaimBlocking(claim, { nowMs = Date.now(), maxAgeMs = FIXER_CLAIM_MAX_AGE_MS } = {}) {
  if (!claim || !stringOf(claim.token)) return false;
  return !fixerClaimExpired(claim, nowMs, maxAgeMs);
}

/** Does this claim already name any of `ids`? PURE. Ownership is per request: a live claim refuses
 *  only when the incoming set overlaps the requests it holds. */
function fixerClaimOverlaps(claim, ids) {
  const held = new Set((claim && Array.isArray(claim.requests) ? claim.requests : []).map(stringOf).filter(Boolean));
  if (!held.size) return false;
  return (Array.isArray(ids) ? ids : []).some((id) => held.has(stringOf(id)));
}

/** Keep the store bounded: every blocking claim survives; expired claims are dropped oldest-first once
 *  the list is over `CLAIMS_MAX`. PURE. */
function pruneClaims(claims, nowMs, maxAgeMs) {
  if (claims.length <= CLAIMS_MAX) return claims;
  const blocking = claims.filter((claim) => fixerClaimBlocking(claim, { nowMs, maxAgeMs }));
  const expired = claims
    .filter((claim) => !fixerClaimBlocking(claim, { nowMs, maxAgeMs }))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return [...blocking, ...expired].slice(0, CLAIMS_MAX);
}

// One atomic compare-and-set under the claim's own mutex: `mutate(claims, status)` returns the next
// array to write (or `null` to write nothing). The write is re-read, so a caller that receives `ok:true`
// really holds what is on disk. A busy/timed-out mutex is a REFUSAL (`ok:false`), never a throw — the
// critical section is a few ms, so a timeout means another acquirer.
function withFixerClaims(root, mutate) {
  const outcome = { ok: false, status: 'absent', claims: [] };
  try {
    landingState.withMutex(root, () => {
      const { status, claims } = fixerClaimStatus(root);
      outcome.status = status;
      outcome.claims = claims;
      const next = mutate(claims, status);
      if (!next) return;
      landingState.writeJsonAtomic(fixerClaimPath(root), { contract: FIXER_CLAIM_CONTRACT, claims: next });
      const back = fixerClaimStatus(root);
      outcome.ok = true;
      outcome.status = back.status;
      outcome.claims = back.claims;
    }, { name: FIXER_CLAIM_MUTEX_NAME });
  } catch (error) {
    if (error && error.code === 'mutex_timeout') { outcome.status = 'busy'; return outcome; }
    throw error;
  }
  return outcome;
}

/**
 * Take a fixer claim for a request SET, atomically, BEFORE any workspace exists. Returns the claim
 * record written on success, or `null` when ANOTHER LIVE, IN-BOUND claim already names a request in this
 * set (nothing is written and no session may start) — or when the store exists but cannot be read
 * (OCCUPIED, never silently overwritten).
 *
 * Ownership is per request AND per cluster: a live claim refuses the acquire only when the incoming set
 * OVERLAPS the requests it already names; a DISJOINT set is APPENDED beside it, so acquiring B never
 * un-owns A. An EXPIRED claim, or one whose session was released, never refuses.
 *
 * @param {string} root the landing root
 * @param {{requests?: string[], sessionId?: string, startedAt?: string, token?: string, pid?: number,
 *          nowMs?: number, maxAgeMs?: number}} [args]
 */
function acquireFixerClaim(root, {
  requests = [], sessionId = '', startedAt = new Date().toISOString(), token = crypto.randomBytes(12).toString('hex'),
  pid = process.pid, nowMs = Date.now(), maxAgeMs = fixerClaimMaxAgeMs(),
} = {}) {
  const want = (Array.isArray(requests) ? requests : []).map(stringOf).filter(Boolean);
  const outcome = withFixerClaims(root, (current, status) => {
    // Same-token re-acquire is idempotent: the claim we already hold is returned untouched.
    if (current.some((claim) => claim.token === token)) return current;
    // An unreadable store is OCCUPIED: refuse rather than overwrite somebody else's live run.
    if (!current.length && status === 'unreadable') return null;
    const blocked = current.some((claim) => fixerClaimBlocking(claim, { nowMs, maxAgeMs }) && fixerClaimOverlaps(claim, want));
    if (blocked) return null;
    return pruneClaims([...current, fixerClaimRecord({ token, pid, startedAt, sessionId, requests: want })], nowMs, maxAgeMs);
  });
  if (!outcome.ok) return null;
  return outcome.claims.find((claim) => claim.token === token) || null;
}

/** Record the session this claim owns, once the door has created it. Token-scoped: a claim that was
 *  taken over (or released) meanwhile is left alone. Returns the record or `null`. */
function attachFixerSession(root, { token, sessionId } = {}) {
  const wanted = stringOf(token);
  let found = null;
  const outcome = withFixerClaims(root, (current) => {
    const index = current.findIndex((claim) => claim.token === wanted);
    if (index < 0) return null;
    const next = current.slice();
    next[index] = { ...next[index], sessionId: stringOf(sessionId) };
    found = next[index];
    return next;
  });
  return outcome.ok ? found : null;
}

/** Mark the claim EXPIRED on disk — the recorded hand-off an operator can see — and keep it. Token-scoped,
 *  and a no-op on an already-expired claim (the first expiry instant is the record). Returns the marked
 *  record, or `null` when it was not ours / was already expired. */
function expireFixerClaim(root, { token, reason = '', at = new Date().toISOString() } = {}) {
  const wanted = stringOf(token);
  let found = null;
  const outcome = withFixerClaims(root, (current) => {
    const index = current.findIndex((claim) => claim.token === wanted);
    if (index < 0 || stringOf(current[index].expiredAt)) return null;
    const next = current.slice();
    next[index] = { ...next[index], expiredAt: stringOf(at), expiredReason: stringOf(reason) };
    found = next[index];
    return next;
  });
  return outcome.ok ? found : null;
}

/** Remove the claim named by `token` — but only while it is still OURS; the other claims are untouched.
 *  ASYNC only for the file removal: the retirement itself is the SYNCHRONOUS atomic write of the
 *  remaining array, and an empty store reads as "no claim". Returns `true` when this call removed one,
 *  `false` when the token was not present. */
async function releaseFixerClaim(root, { token } = {}) {
  const wanted = stringOf(token);
  let removed = false;
  let empty = false;
  const outcome = withFixerClaims(root, (current) => {
    const next = current.filter((claim) => claim.token !== wanted);
    if (next.length === current.length) return null;
    removed = true;
    empty = next.length === 0;
    return next;
  });
  if (!removed || !outcome.ok) return false;
  if (empty) {
    try {
      // ASYNC on purpose: the empty store already reads as "no claim", and `lib/main-thread-lint.js`
      // would ledger a SYNC `fs.rmSync` here as a new main-hot site.
      await fsp.rm(fixerClaimPath(root), { force: true });
    } catch (error) {
      /* expected: an empty store is harmless — every reader treats it as "no claim" */
      void error;
    }
  }
  return true;
}

/**
 * THE TICK'S ONE READ of the claim store. Returns
 * `{claims, claimedIds, expiredClaims}`:
 *   `claimedIds`     the UNION of every live, in-bound claim's request ids — `planFixer` refuses a
 *                    cluster that OVERLAPS them (the requests are already owned, even though a settled
 *                    attempt's stamp is gone).
 *   `expiredClaims`  the claims past `maxAgeMs` (each marked expired ON DISK here). The tick drives
 *                    each one's SESSION end through the reaper — nothing is signalled.
 * Two bookkeeping writes, both RECORDS an operator can see and neither a signal to any process: an
 * EXPIRED claim is marked expired ON DISK (per claim, once), and an unexpired claim whose own SESSION is
 * confirmed `gone` (via the injected `liveness`) is RELEASED so nothing is held after its session died.
 *
 * @param {string} root the landing root
 * @param {{liveness?: Function, nowMs?: Function|number, maxAgeMs?: number, logger?: object}} [deps]
 */
async function readClaimFacts(root, {
  liveness = null, nowMs = Date.now, maxAgeMs = fixerClaimMaxAgeMs(), logger = console,
} = {}) {
  const claims = readFixerClaims(root);
  if (!claims.length) return { claims: [], claimedIds: [], expiredClaims: [] };
  const now = typeof nowMs === 'function' ? Number(nowMs()) : Number(nowMs);
  const claimed = new Set();
  const expiredClaims = [];
  for (const claim of claims) {
    if (fixerClaimExpired(claim, now, maxAgeMs)) {
      await expireFixerClaim(root, { token: claim.token, reason: 'max_age', at: new Date(now).toISOString() });
      if (!expiredClaims.some((seen) => seen.token === claim.token)) expiredClaims.push(claim);
      if (logger && typeof logger.warn === 'function') {
        const minutes = Math.round(fixerClaimAgeMs(claim, now) / 60000);
        logger.warn(`[landing-fix-sessions] fixer claim ${claim.token} EXPIRED after ${minutes} min (session ${claim.sessionId || '(none)'}): its requests are handed off; the process is not signalled`);
      }
      continue;
    }
    if (claim.sessionId && typeof liveness === 'function' && stringOf(liveness(claim.sessionId)) === 'gone') {
      await releaseFixerClaim(root, { token: claim.token });
      continue;
    }
    for (const id of (Array.isArray(claim.requests) ? claim.requests : [])) claimed.add(stringOf(id));
  }
  return { claims, claimedIds: [...claimed], expiredClaims };
}

module.exports = {
  SPAWN_NAME_TRIES,
  freeAttemptNames,
  removeWorktreeAndBranch,
  branchExists,
  // The fixer claim: the atomic, bounded, per-cluster single-flight lease.
  FIXER_CLAIM_FILENAME,
  FIXER_CLAIM_MUTEX_NAME,
  FIXER_CLAIM_CONTRACT,
  FIXER_CLAIM_MAX_AGE_MS,
  CLAIMS_MAX,
  fixerClaimMaxAgeMs,
  fixerClaimPath,
  readFixerClaim,
  readFixerClaims,
  fixerClaimAgeMs,
  fixerClaimExpired,
  fixerClaimBlocking,
  fixerClaimOverlaps,
  acquireFixerClaim,
  attachFixerSession,
  expireFixerClaim,
  releaseFixerClaim,
  readClaimFacts,
};
