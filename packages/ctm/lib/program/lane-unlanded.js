'use strict';

// "is this lane's branch holding commits that are not on its target, and does any landing job carry
// them?" — the ONE reading the lane-end refusal and the box-wide sweep both stand on.
//
// WHY IT EXISTS. Program lanes were ended `stopped` while their branches held
// commits that were not on main. `program_lane_end` evidence gate ran only for `completed`, so a
// `stopped`/`dropped`/`failed` end walked past it; the watchdog then closed each session and the work
// sat unlanded with nobody told. This module closes that: for EVERY outcome except an adopted lane's
// release,
// the end first asks THIS function whether the lane's branch is ahead of its target with no carrying
// job, and refuses `unlanded_work` when it is.
//
// TWO HARD RULES.
//   * "Cannot check" never refuses (the same rule as openQuestionCountOf,
//     lib/program/watchdog-lane-steps.js:236): a lane with no worktree/branch, a repo with no landing
//     config, or an unreadable git answers `{checked:false, why}` and the end proceeds.
//   * The read is ASYNC and forking-free: on CTM's single event loop a sync git child would stall every
//     session (main-thread rule). lib/program/main-divergence.js#createGitRunner is the repo's bounded
//     async runner, and `.ctm.json` landing policy is read through the SAME async reader the
//     watchdog's divergence check uses (readLandingPolicy), never the sync lib/landing/config.js loader.
//
// WHERE THE FACTS COME FROM (reused, never re-derived):
//   * worktree + branch — the lane row's `placement.workspace` (`{kind:'git'|'folder', path, branch}`),
//     written once by lib/program/lane-workspace.js#workspaceRecord ("the workspace is RECORDED, not
//     re-derived"). A folder lane has no branch and is `no_worktree` here.
//   * target — the repo's landing config `target` (lib/program/main-divergence.js#readLandingPolicy,
//     the async reduction of lib/landing/config.js the watchdog already trusts).
//   * ahead + tip — the same `git rev-list <target>..<branch>` / `git rev-parse <branch>^{commit}`
//     pair lib/program/batch.js#productionGitDeps uses for a hand-in ("is the tip on the target").
//   * carriedBy — the landing queue's own job files (`<git common dir>/landing/jobs/`), the same set
//     lib/landing/ctm-view.js#pickJob and lib/landing/queue.js#listJobs read.

const path = require('node:path');
const { registerFlag, boolFlag } = require('../env-flags');
// the landing state vocabulary is
// DECLARED once, in the queue's own module — read it, never re-spell it.
const { ACTIVE_STATES, HANDED_OFF_STATES } = require('../landing/queue');

// the flag. Default ON (`boolFlag(name, true)`); '0' restores the pre-change door exactly.
registerFlag('CTM_LANE_END_UNLANDED_GATE', {
  kind: 'bool',
  default: true,
  desc: 'Ending a '
    + 'lane whose branch is ahead of its landing target with no landing job carrying the tip is refused '
    + '`unlanded_work` for every outcome except an adopted lane\'s release, unless the EM passes '
    + '`unlanded_ack` (a follow-up or a discard). 0 restores the pre-change door exactly: no refusal.',
});

/** switch. True (the source default) = the unlanded-work gate is ON. */
function laneEndUnlandedGateEnabled() {
  return boolFlag('CTM_LANE_END_UNLANDED_GATE', true);
}

// a tip is CARRIED when a landing job for exactly that tip is queued, running, handed off or landed —
// the queue's own ACTIVE states (`in_progress` is its name for "running"), the HANDED_OFF states
// (`forwarded` while the integrator holds the outcome, `forwarding` while the forward is parked for
// replay), plus `landed`. A handed-off job is NOT terminal locally: its record keeps `state:'forwarded'`
// until the integrator's own outcome is read back, so while it exists this box has NOT been told the
// work is unlanded — counting it as a carrier stops the false "no landing job carries them" notice.
// The terminal non-landed states (`failed`, `canceled`, `blocked`, `parked_conflict`) are deliberately
// NOT carriers: those ARE this box's verdict that the work did not land. Imported, never re-spelled
// (bin/landing-state-vocab-lint.js), so a new active or handed-off state is carried here too.
const CARRYING_STATES = Object.freeze([...ACTIVE_STATES, ...HANDED_OFF_STATES, 'landed']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The lane's git workspace record, or null: `{kind:'git', path, branch}` from the row, never re-derived. */
function gitWorkspaceOf(lane) {
  const workspace = lane && lane.placement && typeof lane.placement === 'object' ? lane.placement.workspace : null;
  if (!workspace || typeof workspace !== 'object') return null;
  if (String(workspace.kind || '') !== 'git') return null;
  return workspace;
}

/**
 * The lane's SESSION cwd, when a `getSession` reader is wired. The lane-end
 * door hands `deps.getSession` (lib/program/program-ops.js#laneEnd) so a lane whose
 * `placement.workspace` was never recorded can still be read from the directory its session runs in —
 * the same route lib/unlanded-work-sweep.js#productionUnlandedDeps takes (`worktreeOf: session.cwd`).
 * No reader, no session or no cwd -> `''` ("cannot check"), which never refuses.
 * @param {object} lane the lane row
 * @param {{getSession?:Function}} [deps]
 * @returns {string}
 */
function sessionCwdForLane(lane, deps) {
  const getSession = deps && typeof deps.getSession === 'function' ? deps.getSession : null;
  if (!getSession) return '';
  let session = null;
  try {
    session = getSession(lane && lane.ctmSessionId);
  } catch {
    return ''; // HANDLE: a throwing session reader is "cannot check" — never a refusal.
  }
  return session && nonEmptyString(session.cwd) ? String(session.cwd).trim() : '';
}

/**
 * The lane-end door's `deps.getSession` — a session's cwd read from the durable `ctm_sessions` row
 * (the same "durable half" lib/program/session-exists.js names). It exists so a lane whose
 * `placement.workspace` was never recorded is still read from the directory its session ran in
 * (`sessionCwdForLane` above), exactly as the box-wide sweep reads a session's worktree. It lives HERE,
 * beside the two readings that consume it, so the lane-end door and the already-ended amend door
 * (lib/program/lane-ended-ack.js) hand the gate the SAME reader rather than two copies.
 * A caller that wires its own runtime `deps.getSession` wins; a missing row/table answers null.
 * @param {object|null} db an already-open core handle
 * @returns {(id:string) => {cwd:string}|null}
 */
function sessionCwdReader(db) {
  return (ctmSessionId) => {
    const id = String(ctmSessionId || '').trim();
    if (!id || !db || typeof db.prepare !== 'function') return null;
    try {
      const row = db.prepare('SELECT cwd FROM ctm_sessions WHERE id = ?').get(id);
      return row ? { cwd: row.cwd == null ? '' : String(row.cwd) } : null;
    } catch {
      return null; // expected: no ctm_sessions table — there is no cwd to read
    }
  };
}

/**
 * the id of a landing job for EXACTLY this branch and tip in a carrying state, else null.
 * Pure — the only job signal the refusal needs. `jobs` is what the landing queue's own reader returned.
 */
function carriedByJob(jobs, branch, tip) {
  if (!nonEmptyString(branch) || !nonEmptyString(tip)) return null;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || typeof job !== 'object') continue;
    if (String(job.branch || '') !== branch) continue;
    if (String(job.tip || '') !== tip) continue;
    if (!CARRYING_STATES.includes(String(job.state || ''))) continue;
    if (nonEmptyString(job.id)) return String(job.id);
  }
  return null;
}

/**
 * The unlanded-work reading of ONE lane.
 * @param {{repoRoot?:string, placement?:object}} lane
 * @param {{git?:{aheadOf:Function}, landingView?:Function, now?:Function}} [deps]
 * @returns {Promise<{checked:true, repo:string, branch:string, tip:string, target:string, ahead:number,
 *   carriedBy:string|null}|{checked:false, why:'no_worktree'|'no_branch'|'no_target'|'git_failed'}>}
 */
async function laneUnlandedWork(lane, deps = {}) {
  const git = deps.git || productionGit();
  const landingView = typeof deps.landingView === 'function' ? deps.landingView : productionLandingView;
  const workspace = gitWorkspaceOf(lane);
  if (!workspace || !nonEmptyString(workspace.path)) return { checked: false, why: 'no_worktree' };
  const branch = nonEmptyString(workspace.branch) ? String(workspace.branch).trim() : '';
  if (!branch) return { checked: false, why: 'no_branch' };
  const repoRoot = nonEmptyString(lane && lane.repoRoot) ? String(lane.repoRoot).trim() : String(workspace.path).trim();
  let view = null;
  try {
    view = await landingView({ repoRoot, branch, worktreePath: String(workspace.path).trim() });
  } catch {
    // HANDLE: no landing config / an unreadable one is "cannot check the target" — never a refusal.
    return { checked: false, why: 'no_target' };
  }
  const target = view && nonEmptyString(view.target) ? String(view.target).trim() : '';
  if (!target) return { checked: false, why: 'no_target' };
  let aheadResult = null;
  try {
    aheadResult = await git.aheadOf({ repoRoot, branch, base: target });
  } catch {
    return { checked: false, why: 'git_failed' };
  }
  const ahead = aheadResult && Number.isFinite(Number(aheadResult.ahead)) ? Math.trunc(Number(aheadResult.ahead)) : null;
  const tip = aheadResult && nonEmptyString(aheadResult.tip) ? String(aheadResult.tip).trim() : '';
  // A tip we could not read is not zero commits — it is "cannot check".
  if (ahead === null || !tip) return { checked: false, why: 'git_failed' };
  // The notice names the ref the count actually ran against.
  // A reader that did not report one keeps the raw landing target.
  const countedBase = aheadResult && nonEmptyString(aheadResult.base) ? String(aheadResult.base).trim() : target;
  return {
    checked: true,
    repo: repoRoot,
    branch,
    tip,
    target: countedBase,
    ahead,
    carriedBy: carriedByJob(view && view.jobs, branch, tip),
  };
}

/** The async git runner (lazy: a process that never asks for a lane's unlanded state loads nothing). */
function productionGit() {
  const { createGitRunner } = require('./main-divergence');
  const git = createGitRunner(require('node:util').promisify(require('../process-launch').execFile));
  return {
    // The count runs
    // through lib/integration-base.js — the fresher of local <target> and its upstream — not
    // against local <target> alone. A branch created at origin/main on a forwarding box (local main
    // stale is therefore ahead 0, so the false "1 commit not on main" notice stops; a branch with
    // its own commits keeps its count. The counted base LABEL rides back as `base` so the notice names
    // the ref it actually counted (`origin/main`), never the raw target name.
    aheadOf: async ({ repoRoot, branch, base }) => {
      const { resolveIntegrationBase, countAgainstBase } = require('../integration-base');
      const resolved = await resolveIntegrationBase({ cwd: repoRoot, git, target: base || null });
      if (resolved.state !== 'known' || !resolved.bases.length) {
        throw Object.assign(new Error('no integration base for the lane branch'), { code: 'NO_INTEGRATION_BASE' });
      }
      const tip = String(await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])).trim();
      if (!tip) throw Object.assign(new Error('the lane branch has no commit'), { code: 'NO_BRANCH_TIP' });
      const counts = await countAgainstBase({ cwd: repoRoot, git, headOid: tip, base: resolved });
      if (counts.state !== 'known' || counts.patchUniqueCommits === null) {
        throw Object.assign(new Error('the lane branch count is unavailable'), { code: 'NO_INTEGRATION_COUNT' });
      }
      return { ahead: counts.patchUniqueCommits, tip, base: resolved.label, baseMode: resolved.mode };
    },
    // the box-wide sweep starts from a session's `cwd`, not a lane row, so it needs
    // the two reads that turn a directory into "which repo, which branch" — the same `rev-parse` pair
    // lib/program/main-divergence.js and lib/program/lane-workspace.js already trust.
    toplevelOf: async ({ repoRoot }) => String(await git(repoRoot, ['rev-parse', '--show-toplevel'])).trim(),
    branchOf: async ({ repoRoot }) => String(await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(),
  };
}

/**
 * The repo's landing view, async and forking-free: the policy `{target}` from readLandingPolicy and the
 * queue's own job files from `<git common dir>/landing/jobs` (queue.listJobs — the same reader
 * lib/landing/ctm-view.js and lib/program/lane-outcome.js stand on). A repo with no `.ctm.json` (or a
 * non-git root) answers `{target:null, jobs:[]}` — the caller then reads `no_target`.
 */
async function productionLandingView({ repoRoot }) {
  const { readLandingPolicy, createGitRunner } = require('./main-divergence');
  const git = createGitRunner(require('node:util').promisify(require('../process-launch').execFile));
  let target = null;
  try {
    const policy = await readLandingPolicy(repoRoot);
    target = policy && nonEmptyString(policy.target) ? String(policy.target).trim() : null;
  } catch {
    // HANDLE: an unreadable policy is no target (the caller answers no_target), never a throw here.
    return { target: null, jobs: [] };
  }
  if (!target) return { target: null, jobs: [] };
  let jobs = [];
  try {
    const commonDir = String(await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (commonDir) jobs = require('../landing/queue').listJobs(path.join(commonDir, 'landing'));
  } catch {
    // HANDLE: no queue / an unreadable jobs dir is an empty queue — the tip is simply not carried.
    jobs = [];
  }
  return { target, jobs };
}

/**
 * the `unlanded_ack` an EM passes, field by field. Present and exactly one of `followup` / `discard` (a non-blank string ≤ 500 chars) is `{ok:true, ack:{key,text}}`; anything else is a typed
 * refusal naming the field. A missing/blank value is `{ok:true, ack:null}` (no ack) — never an error,
 * so an end that never mentions the field posts the earlier body.
 * @returns {{ok:true, ack:{key:'followup'|'discard', text:string}|null}|{ok:false, code:string, message:string, field:string}}
 */
function parseUnlandedAck(value) {
  if (value === undefined || value === null) return { ok: true, ack: null };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: 'invalid_request', message: 'unlanded_ack must be an object naming exactly one of followup (a string) or discard (a string).', field: 'unlanded_ack' };
  }
  const hasFollowup = nonEmptyString(value.followup);
  const hasDiscard = nonEmptyString(value.discard);
  // Neither field named (or a blank one) is NO ack, not a malformed one: the gate then answers with its
  // own refusal, which names the field and the two ways forward — a more useful reply than a parse
  // error about a field the EM did not mean to name.
  if (!hasFollowup && !hasDiscard) return { ok: true, ack: null };
  if (hasFollowup && hasDiscard) {
    return { ok: false, code: 'invalid_request', message: 'unlanded_ack must name exactly one of followup or discard.', field: 'unlanded_ack' };
  }
  const key = hasFollowup ? 'followup' : 'discard';
  const text = String(value[key]);
  if (text.length > 500) {
    return { ok: false, code: 'invalid_request', message: `unlanded_ack.${key} must be at most 500 characters.`, field: `unlanded_ack.${key}` };
  }
  return { ok: true, ack: { key, text } };
}

/** verbatim: the refusal an EM reads when a lane is ended over commits that are not on its target. */
function unlandedWorkMessage(lane, unlanded) {
  const slug = (lane && nonEmptyString(lane.slug)) ? String(lane.slug) : String((lane && lane.ticketId) || 'lane');
  const tip = String(unlanded.tip || '').slice(0, 8);
  return `Lane ${slug} has ${unlanded.ahead} commit(s) on ${unlanded.branch} (tip ${tip}) that are not on `
    + `${unlanded.target}, and no landing job carries them. Land it (memda_landing_submit from the lane), `
    + 'keep the lane open and waiting, or end it with unlanded_ack:{followup:"…"} (files a follow-up that '
    + 'reminds until settled) or unlanded_ack:{discard:"why"}.';
}

/**
 * The lane-end door's whole decision, in one await. An ADOPTED lane's end is a
 * RELEASE (its code path never reaches the closer) and is never refused; with the flag off the earlier
 * door is restored exactly; a lane whose unlanded state cannot be read (`checked:false`) is never
 * refused. Only `checked && ahead>0 && !carriedBy` without a valid ack refuses — and it refuses with the
 * sentence and `{field:'unlanded_ack', branch, tip, ahead}`.
 * PURE besides the reads: it writes nothing, so the caller can throw its refusal before its first write.
 * A lane with no recorded `placement.workspace` is read from its session
 * cwd (`deps.getSession`) before the door gives up — so a worktree lane that never recorded its
 * workspace is still refused. No reader/no cwd is still `checked:false`, never a refusal.
 * @param {{lane?:object, args?:object, adopted?:boolean, deps?:{git?:object, landingView?:Function,
 *   getSession?:Function}}} [input]
 * @returns {Promise<{refuse:{code:string,message:string,extra:object}|null, ack:{key:string,text:string}|null,
 *   unlanded:object|null, blocked:boolean}>}
 */
async function laneEndUnlandedCheck({ lane, args = {}, adopted = false, deps = {} } = {}) {
  const idle = { refuse: null, ack: null, unlanded: null, blocked: false };
  if (!laneEndUnlandedGateEnabled() || adopted) return idle;
  const parsed = parseUnlandedAck(args.unlandedAck);
  // A malformed ack is refused even when there is no work to carry — the EM named a field CTM cannot use.
  if (!parsed.ok) return { ...idle, refuse: { code: parsed.code, message: parsed.message, extra: { field: parsed.field } } };
  let unlanded = await laneUnlandedWork(lane, deps);
  // No recorded workspace is not the same as "no work to carry". Fall back to the lane's
  // session cwd — the exact reading the box-wide sweep stands on — before accepting `no_worktree`.
  if (!unlanded.checked && unlanded.why === 'no_worktree') {
    const cwd = sessionCwdForLane(lane, deps);
    if (cwd) unlanded = await worktreeUnlandedWork({ cwd, git: deps.git, landingView: deps.landingView });
  }
  const blocked = Boolean(unlanded.checked && unlanded.ahead > 0 && !unlanded.carriedBy);
  if (blocked && !parsed.ack) {
    return {
      refuse: {
        code: 'unlanded_work',
        message: unlandedWorkMessage(lane, unlanded),
        extra: { field: 'unlanded_ack', branch: unlanded.branch, tip: unlanded.tip, ahead: unlanded.ahead },
      },
      ack: null,
      unlanded,
      blocked: true,
    };
  }
  return { refuse: null, ack: parsed.ack, unlanded, blocked };
}

/**
 * the same reading for an arbitrary WORKTREE DIRECTORY — the box-wide
 * sweep's entry (`unlanded-work-sweep.js`), where the repo and the branch are discovered from `cwd`
 * rather than read off a lane row. Identical result shape and identical "cannot check never refuses"
 * rule; the only difference is where `branch` comes from (`git rev-parse --abbrev-ref HEAD`).
 * @param {{cwd?:string, git?:object, landingView?:Function}} [args]
 * @returns {Promise<object>} see `laneUnlandedWork`
 */
async function worktreeUnlandedWork({ cwd, git, landingView } = {}) {
  const useGit = git || productionGit();
  const view = typeof landingView === 'function' ? landingView : productionLandingView;
  const dir = nonEmptyString(cwd) ? String(cwd).trim() : '';
  if (!dir) return { checked: false, why: 'no_worktree' };
  let repoRoot = '';
  let branch = '';
  try {
    repoRoot = String(await useGit.toplevelOf({ repoRoot: dir })).trim();
    branch = String(await useGit.branchOf({ repoRoot: dir })).trim();
  } catch {
    return { checked: false, why: 'git_failed' };
  }
  if (!repoRoot) return { checked: false, why: 'no_worktree' };
  // A detached HEAD names no branch to land and no branch to carry — "cannot check".
  if (!branch || branch === 'HEAD') return { checked: false, why: 'no_branch' };
  let landing = null;
  try {
    landing = await view({ repoRoot, branch, worktreePath: dir });
  } catch {
    return { checked: false, why: 'no_target' };
  }
  const target = landing && nonEmptyString(landing.target) ? String(landing.target).trim() : '';
  if (!target) return { checked: false, why: 'no_target' };
  let aheadResult = null;
  try {
    aheadResult = await useGit.aheadOf({ repoRoot, branch, base: target });
  } catch {
    return { checked: false, why: 'git_failed' };
  }
  const ahead = aheadResult && Number.isFinite(Number(aheadResult.ahead)) ? Math.trunc(Number(aheadResult.ahead)) : null;
  const tip = aheadResult && nonEmptyString(aheadResult.tip) ? String(aheadResult.tip).trim() : '';
  if (ahead === null || !tip) return { checked: false, why: 'git_failed' };
  // Same as laneUnlandedWork — the sweep's notice names the ref the count ran against.
  const countedBase = aheadResult && nonEmptyString(aheadResult.base) ? String(aheadResult.base).trim() : target;
  return { checked: true, repo: repoRoot, branch, tip, target: countedBase, ahead, carriedBy: carriedByJob(landing && landing.jobs, branch, tip) };
}

module.exports = {
  laneUnlandedWork,
  worktreeUnlandedWork,
  laneEndUnlandedGateEnabled,
  laneEndUnlandedCheck,
  sessionCwdReader,
  carriedByJob,
  parseUnlandedAck,
  unlandedWorkMessage,
  CARRYING_STATES,
};
