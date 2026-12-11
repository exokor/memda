'use strict';

// WHERE a lane runs, decided
// from the folder the EM named rather than demanded of it.
//
// The rule this file replaces, and why: `program_lane_create` used to refuse
// every lane whose `repo_root` was not a git top level with a commit, and a folder that passed the
// refusal still died in `git worktree add … HEAD` on an unborn HEAD (exit 128, observed). An EM with a
// document-review lane had to run `git init` in the owner's home to get past it. A lane that commits
// needs git; a lane that writes a report does not.
//
//     `git -C F rev-parse --show-toplevel` fails (exit != 0)  -> `folder`: the lane runs in F itself,
//        with no worktree, no branch and no lane marker.
//        The top level equals `realpath(F)` and `rev-parse --verify --quiet HEAD^{commit}` succeeds
//        -> `git`: today's path, unchanged (worktree `<slug>-<hex6>`, marker, failure handling).
//     `repo_root` is OPTIONAL: '' means `fresh` and the caller gets a CTM-owned folder under its own
//        data dir (`freshLaneFolderPath`), created mode 0700 where the worktree is created today.
//     The ambiguous shapes are TYPED refusals, raised before any write (no row, no mkdir, no
//        worktree): a missing path, a subfolder of a checkout (which names the top level to pass), and a
//        repository with no commits (which names both fixes).
//
// Git reads are ASYNC (`promisify(execFile)` from ../process-launch, the same shape
// lib/program/lane-launch.js#gitCommonDirOf uses): main-thread-lint forbids a sync spawn anywhere in
// lib/**, and CTM's server must never block on a child process. Both result shapes are read, because
// lib/hermetic-agent-child-process-preload.js keeps the callback and drops `util.promisify.custom`.
//
// I/O only through the injected `deps` (git / stat / realpath / createWorktree / writeLaneMarker), so the
// classification unit-tests against real temp folders and real git, and the preparation against spies.
//
// ADOPT: an EM hands a half-done item
// to a lane in ONE call — `adopt: { worktree }` runs the lane in a worktree that already exists,
// `adopt: { branch }` reuses the worktree a branch is checked out in (or attaches a new one to that
// branch, never `-b`). An in-progress merge (`MERGE_HEAD`) and uncommitted changes are KEPT: nothing in
// the adopted worktree resets, stashes or re-merges anything. The five refusals are raised by the
// CLASSIFIER — before the lane row, before any folder or worktree — so a refused adopt writes nothing.

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('../process-launch');
const { writeLaneMarker, clearLaneMarker } = require('./lane-marker');
// The closed set of review policies the
// marker may carry — the ONE definition, shared with the create site and the marker writer.
const { REVIEW_POLICIES } = require('../lane-review/constants');

// ASYNC, promisified into a variable: a bare `execFile(` call site and a sync spawn are both lint
// failures in lib/** (see lane-launch.js:40-43 for the same pattern).
const execFileAsync = promisify(execFile);
const GIT_READ_TIMEOUT_MS = 5000;
// `git worktree add` copies a checkout: the read bound is too tight for it.
const GIT_WRITE_TIMEOUT_MS = 120000;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The refusal both classification and preparation raise (a ProgramError, injected by the caller). */
function requireRefuse(deps) {
  if (typeof deps.refuse !== 'function') throw new TypeError('program/lane-workspace: deps.refuse is required');
  return deps.refuse;
}

/**
 * The default git read: `git -C <cwd> …`, bounded. Never rejects — an unreadable folder, a missing git
 * or a timeout is `{ok:false}`, which the classifier reads as "not this shape" and answers with its own
 * typed refusal  rather than a stack trace.
 * @returns {Promise<{ok:boolean, stdout:string}>}
 */
async function readGit(cwd, args) {
  try {
    const result = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', timeout: GIT_READ_TIMEOUT_MS,
    });
    // `promisify(execFile)` resolves `{stdout, stderr}`, but the hermetic test preload resolves the bare
    // stdout string — read both, exactly as lib/program/lane-launch.js:88-92 does.
    const stdout = result && typeof result === 'object' ? result.stdout : result;
    return { ok: true, stdout: String(stdout == null ? '' : stdout) };
  } catch {
    // HANDLE: not a repository / no git / an unusable cwd — the classifier's own typed refusals 
    // are the answer, never a crash. A folder lane needs no git at all.
    return { ok: false, stdout: '' };
  }
}

/**
 * first refusal: `F` is not an existing folder, so nothing can be classified. Raised before any
 * write (no row, no mkdir).
 */
function missingFolderRefusal(refuse, dir) {
  return refuse('invalid_request', `repo_root ${dir} does not exist or is not a folder.`, { field: 'repo_root' });
}

/** `realpath`, and the caller's own path when it cannot be resolved — a vanished path is compared as given. */
async function realpathOr(realpath, target) {
  try {
    return await realpath(target);
  } catch {
    // HANDLE: the folder disappeared between stat and realpath (or the platform cannot resolve it); the
    // caller's own path stands, so the comparison below is made on the best evidence available.
    return target;
  }
}

// --- ADOPT: the typed refusals, the reads that decide them, and nothing that writes -----------------

function gitReader(deps) {
  return typeof deps.git === 'function' ? deps.git : readGit;
}

function realpathReader(deps) {
  return typeof deps.realpath === 'function' ? deps.realpath : ((target) => fs.promises.realpath(target));
}

/** One `adopt` refusal: always `field:'adopt'`, plus the extras names. */
function adoptRefusal(refuse, code, message, extra = {}) {
  return refuse(code, message, { field: 'adopt', ...extra });
}

/**
 * `adopt_invalid` cases 1 and 2: `adopt` is an object carrying EXACTLY ONE of `worktree` * `branch`. A non-object, both, and neither are the same 400-class refusal.
 * @returns {{kind:'worktree'|'branch', value:string}|null}
 */
function parseAdoptArgument(raw, refuse) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw adoptRefusal(refuse, 'adopt_invalid', 'adopt must be an object carrying exactly one of worktree or branch.');
  }
  const worktree = nonEmptyString(raw.worktree) ? String(raw.worktree).trim() : '';
  const branch = nonEmptyString(raw.branch) ? String(raw.branch).trim() : '';
  if (Boolean(worktree) === Boolean(branch)) {
    throw adoptRefusal(refuse, 'adopt_invalid', 'adopt needs exactly one of worktree (an existing worktree path) or branch (an existing local branch).');
  }
  return worktree ? { kind: 'worktree', value: worktree } : { kind: 'branch', value: branch };
}

/** `git worktree list --porcelain` -> `[{path, branch}]` (`branch` is `refs/heads/<name>`, null detached). */
function parseWorktreeList(stdout) {
  const entries = [];
  let current = null;
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null };
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** Every registered worktree of `repoRoot` — a READ (`git worktree list`), never a write. */
async function worktreeEntriesOf(repoRoot, deps) {
  const listed = await gitReader(deps)(repoRoot, ['worktree', 'list', '--porcelain']);
  return listed && listed.ok ? parseWorktreeList(listed.stdout) : [];
}

/** "must not be the cwd of another LIVE lane (of any program)" — the caller reads its store. */
async function assertNotLiveLaneCwd(targetReal, deps, refuse) {
  const lanes = typeof deps.adoptLanes === 'function' ? await deps.adoptLanes() : [];
  const realpath = realpathReader(deps);
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    if (!lane || !nonEmptyString(lane.path)) continue;
    if (await realpathOr(realpath, lane.path) === targetReal) {
      throw adoptRefusal(refuse, 'adopt_owned_by_lane', `${targetReal} is the workspace of live lane ${lane.slug}.`, { lane_slug: String(lane.slug || '') });
    }
  }
}

/** `adopt.worktree`: an existing worktree of repo_root, and not the shared checkout. A read only. */
async function resolveAdoptedWorktree(worktreePath, repoRoot, deps, refuse) {
  const realpath = realpathReader(deps);
  const [targetReal, rootReal] = await Promise.all([
    realpathOr(realpath, path.resolve(String(worktreePath))), realpathOr(realpath, repoRoot),
  ]);
  const listed = await worktreeEntriesOf(repoRoot, deps);
  const known = [];
  for (const entry of listed) known.push(await realpathOr(realpath, entry.path));
  if (!known.includes(targetReal)) {
    throw adoptRefusal(refuse, 'adopt_not_a_worktree', `${worktreePath} is not a git worktree of ${repoRoot}.`, { worktree: targetReal });
  }
  if (targetReal === rootReal) {
    throw adoptRefusal(refuse, 'adopt_is_repo_root', `${worktreePath} is ${repoRoot} itself; a lane must not run in the shared checkout.`, { worktree: targetReal });
  }
  await assertNotLiveLaneCwd(targetReal, deps, refuse);
  return { kind: 'worktree', path: targetReal };
}

/** `adopt.branch`: the branch must exist; its worktree (if any) is reused, else created at step 8. */
async function resolveAdoptedBranch(branch, repoRoot, deps, refuse) {
  const ref = await gitReader(deps)(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!ref || !ref.ok || !String(ref.stdout || '').trim()) {
    throw adoptRefusal(refuse, 'adopt_branch_unknown', `${repoRoot} has no local branch ${branch}.`, { branch });
  }
  const realpath = realpathReader(deps);
  const existing = (await worktreeEntriesOf(repoRoot, deps))
    .find((entry) => entry.branch === `refs/heads/${branch}` || entry.branch === branch) || null;
  if (!existing) return { kind: 'branch', branch, worktree_path: null };
  const existingReal = await realpathOr(realpath, existing.path);
  if (existingReal === await realpathOr(realpath, repoRoot)) {
    throw adoptRefusal(refuse, 'adopt_is_repo_root', `Branch ${branch} is checked out at ${repoRoot}; a lane must not run in the shared checkout.`, { branch });
  }
  await assertNotLiveLaneCwd(existingReal, deps, refuse);
  return { kind: 'branch', branch, worktree_path: existingReal };
}

/**
 * classify the folder a lane will run in. Never throws for a git answer; the ambiguous shapes
 * throw the injected `refuse` ProgramError, and nothing is written or created on any of them.
 *
 * Order (each step is the cheapest read that can settle the question):
 *   stat (missing / not a directory) -> `rev-parse --show-toplevel` (fail => folder) -> compare
 *   `realpath` of both (different => a subfolder of a checkout) -> `rev-parse --verify --quiet HEAD^{commit}`
 *   (fail => a repository with no commits) -> git.
 *
 * @param {string} dir absolute path ('' or null = none given => `fresh`)
 * @param {{git?:Function, stat?:Function, realpath?:Function, refuse:Function}} deps
 * @returns {Promise<{kind:'git', path:string} | {kind:'folder', path:string} | {kind:'fresh'}>}
 *   `fresh` = no folder was named: the caller assigns the CTM-owned folder .
 */
async function classifyLaneFolderShape(dir, deps = {}) {
  const refuse = requireRefuse(deps);
  const git = typeof deps.git === 'function' ? deps.git : readGit;
  const stat = typeof deps.stat === 'function' ? deps.stat : ((target) => fs.promises.stat(target));
  const realpath = typeof deps.realpath === 'function' ? deps.realpath : ((target) => fs.promises.realpath(target));

  if (!nonEmptyString(dir)) return { kind: 'fresh' };
  const folder = path.resolve(String(dir).trim());
  let info = null;
  try {
    info = await stat(folder);
  } catch {
    // expected: the EM named a folder that is not there — the caller's 400, never a 500.
    throw missingFolderRefusal(refuse, folder);
  }
  if (!info || typeof info.isDirectory !== 'function' || !info.isDirectory()) {
    throw missingFolderRefusal(refuse, folder);
  }

  const top = await git(folder, ['rev-parse', '--show-toplevel']);
  const toplevel = top && top.ok ? String(top.stdout || '').trim() : '';
  if (!toplevel) return { kind: 'folder', path: folder };

  // a subfolder of a checkout is NEVER silently run in place (that is what the worktree exists to
  // prevent) and never silently re-rooted (the EM named a different cwd than it would get) — it is a
  // typed refusal naming the top level .
  const [here, topReal] = await Promise.all([realpathOr(realpath, folder), realpathOr(realpath, toplevel)]);
  if (here !== topReal) {
    throw refuse(
      'repo_root_not_toplevel',
      `${folder} is inside the git checkout ${toplevel}. Pass ${toplevel} for a git lane, or a folder outside any checkout (or omit repo_root) for a lane that does not use git.`,
      { field: 'repo_root', toplevel: topReal },
    );
  }

  const head = await git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (!head || !head.ok || !String(head.stdout || '').trim()) {
    throw refuse(
      'repo_has_no_commits',
      `${folder} is a git repository with no commits, so a lane branch cannot be cut from it. Commit once, or pass a folder that is not a repository (or omit repo_root) for a lane that does not use git.`,
      { field: 'repo_root', toplevel: topReal },
    );
  }
  // The path the EM named (resolved), NOT its realpath: placement's machine fact is built from the raw
  // repo_root (lib/api/programs/parts/02-handle-post.js laneMachines → placement.js normalizeRepoPath, which
  // only trims slashes), so a symlinked checkout path must stay byte-identical to keep git lanes placeable.
  return { kind: 'git', path: folder };
}

/**
 * the classification the caller reads, plus the ADOPTED workspace when the EM named one. Every
 * refusal here is raised BEFORE the lane row, the CTM-owned folder and the worktree (it is step 2b's
 * own position), so a refused adopt leaves the store and the filesystem exactly as they were.
 *
 * `deps.adopt` is the raw `adopt` argument; `deps.adoptLanes` is the caller's async reader of the LIVE
 * lanes ({slug, path}[] across every program — the store is the caller's, this module has no handle).
 *
 * @returns {Promise<{kind:'git', path:string, adopt?:object} | {kind:'folder', path:string} | {kind:'fresh'}>}
 */
async function classifyLaneWorkspace(dir, deps = {}) {
  const refuse = requireRefuse(deps);
  const classified = await classifyLaneFolderShape(dir, deps);
  const adopt = parseAdoptArgument(deps.adopt, refuse);
  if (!adopt) return classified;
  if (classified.kind !== 'git') {
    throw adoptRefusal(refuse, 'adopt_invalid', 'adopt needs the top of a git checkout as repo_root: a worktree or a branch belongs to one.',
      { repo_root: String(dir == null ? '' : dir) });
  }
  const record = adopt.kind === 'worktree'
    ? await resolveAdoptedWorktree(adopt.value, classified.path, deps, refuse)
    : await resolveAdoptedBranch(adopt.value, classified.path, deps, refuse);
  return { ...classified, adopt: record };
}

/**
 * the CTM-owned folder for a lane that named none — path only, no I/O (the caller creates it at
 * step 8, where the worktree is created today). The random hex keeps two lanes of one program apart.
 * @param {{root:string, programId:string, slug:string, randomHex:string}} args
 * @returns {string}
 */
function freshLaneFolderPath({ root, programId, slug, randomHex }) {
  return path.join(String(root), String(programId), `${String(slug)}-${String(randomHex)}`);
}

/** The workspace record: `branch` is null for a folder lane, and `fresh` never reaches the row. */
function workspaceRecord(kind, workspacePath, branch) {
  return { kind, path: workspacePath, branch: kind === 'git' ? branch : null };
}

// --- ADOPT at step 8: the cwd, the state READ from the worktree, and the one write git needs ----

/** The branch the adopted worktree really has checked out (`HEAD` when detached — never an invention). */
async function adoptedBranchOf(cwd, deps) {
  const head = await gitReader(deps)(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = head && head.ok ? String(head.stdout || '').trim() : '';
  return name || 'HEAD';
}

/** MERGE_HEAD exists in that worktree's git dir, and `git status --porcelain` is non-empty. Reads only. */
async function adoptedWorktreeState(cwd, deps) {
  const git = gitReader(deps);
  const [mergeHead, status] = await Promise.all([
    git(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD']),
    git(cwd, ['status', '--porcelain']),
  ]);
  const mergePath = mergeHead && mergeHead.ok ? String(mergeHead.stdout || '').trim() : '';
  let mergeInProgress = false;
  if (mergePath) {
    const absolute = path.isAbsolute(mergePath) ? mergePath : path.resolve(cwd, mergePath);
    try {
      await fs.promises.stat(absolute);
      mergeInProgress = true;
    } catch {
      // expected: no MERGE_HEAD — no merge is in progress in this worktree
    }
  }
  return { mergeInProgress, dirty: Boolean(status && status.ok && String(status.stdout || '').trim()) };
}

/**
 * `git worktree add <path> <branch>` — NO `-b`: the branch already exists, so the lane ATTACHES
 * to it. The path mirrors the worktree creator's own convention (`<repo>.claude/worktrees/<name>`),
 * with the branch's separators flattened so a `feat/x` branch cannot nest a worktree two deep.
 * @returns {Promise<{path:string}>}
 */
async function defaultAddWorktree({ repoRoot, branch }) {
  const target = path.join(repoRoot, '.claude', 'worktrees', String(branch).replace(/[^\w.-]+/g, '-'));
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await execFileAsync('git', ['-C', repoRoot, 'worktree', 'add', target, branch], {
    encoding: 'utf8', timeout: GIT_WRITE_TIMEOUT_MS,
  });
  return { path: target };
}

/** The `adopt.branch` worktree with no checkout yet is created here (`deps.addWorktree` is the seam). */
async function createAdoptedBranchWorktree(branch, repoRoot, deps) {
  const add = typeof deps.addWorktree === 'function' ? deps.addWorktree : defaultAddWorktree;
  const result = await add({ repoRoot, branch });
  const worktreePath = result && (result.path || result.worktreePath);
  if (!nonEmptyString(worktreePath)) throw new Error('the adopted-branch worktree creator returned no path');
  return String(worktreePath);
}

/**
 * adopted workspace, prepared. The cwd is the adopted worktree (or the one CTM just attached to
 * the adopted branch); MERGE_HEAD and the dirty flag are READ from it; ONE `programLaneUpdate` records
 * `{adopted:true, merge_in_progress, dirty}`; nothing is reset, stashed or re-merged.
 *
 * The lane marker is written ONLY when CTM created this worktree for the lane. A worktree the EM
 * already had is shared with its own session, and a marker there would run that session's commits — not
 * this lane's — through the focused pre-check tier, which is the fail-safe direction this guard forbids.
 */
async function prepareAdoptedWorkspace(request) {
  const { adopt, repoRoot, programId, ticketId, placement, mutate, now, deps = {}, endLaneAfterFailure, refuse, publicationHold } = request;
  let cwd = adopt.kind === 'worktree' ? adopt.path : adopt.worktree_path;
  let writesMarker = false;
  if (!cwd) {
    try {
      cwd = await realpathOr(realpathReader(deps), await createAdoptedBranchWorktree(adopt.branch, repoRoot, deps));
      writesMarker = true;
    } catch (error) {
      await endLaneAfterFailure(mutate, ticketId, {
        code: 'worktree_failed', message: String((error && error.message) || error), now: now(),
      });
      throw refuse('launch_failed', `Could not attach a worktree to branch ${adopt.branch}: ${String((error && error.message) || error)}`, { detail: 'worktree_failed', ticket_id: ticketId });
    }
  }
  const branch = await adoptedBranchOf(cwd, deps);
  const state = await adoptedWorktreeState(cwd, deps);
  const record = {
    kind: 'git', path: cwd, branch, adopted: true, merge_in_progress: state.mergeInProgress, dirty: state.dirty,
  };
  await mutate('programLaneUpdate', {
    ticketId,
    placementJson: JSON.stringify({ ...(placement || {}), workspace: record }),
    updatedAt: now(),
  });
  if (writesMarker) {
    const writeMarker = typeof deps.writeLaneMarker === 'function' ? deps.writeLaneMarker : writeLaneMarker;
    try {
      await writeMarker({ worktreePath: cwd, programId, ticketId, branch, ...(publicationHold ? { publicationHold } : {}) });
    } catch (error) {
      // REPORT: an unwritable marker costs this lane its pre-check, never its session.
      console.error('[program-lane-create] could not write the program lane marker (this lane will run the full commit gate):', (error && error.message) || error);
    }
  } else {
    // The worktree is SHARED with the session that already runs there (nothing was created for this
    // lane), so no marker is written. But it may still carry the marker of a lane that ENDED here
    // without cleaning up: that stale marker names the OLD lane's ticket (and trial arm), and the
    // pre-commit hook would gate THIS lane's commits as the old one. Removing a marker whose ticket is
    // not ours can only move commits onto the full commit gate -- the stricter direction -- so it is
    // safe, and a failure is REPORTED, never fatal (same as the write above).
    const clearMarker = typeof deps.clearLaneMarker === 'function' ? deps.clearLaneMarker : clearLaneMarker;
    try {
      const result = await clearMarker({ worktreePath: cwd, keepTicketId: ticketId });
      if (result && result.removed) {
        console.error(`[program-lane-create] cleared a stale program lane marker left on this worktree by ticket ${result.previousTicketId || '(unknown)'}; this lane runs the full commit gate for its own commits`);
      }
    } catch (error) {
      // REPORT: a marker we could not clear costs this lane nothing it is entitled to; it may run the
      // focused tier as the old lane, which is no worse than before this cleanup existed.
      console.error('[program-lane-create] could not clear a stale program lane marker on the adopted worktree:', (error && error.message) || error);
    }
  }
  return { cwd, workspace: record };
}

/**
 * Step 8 of `createLane`, moved out of it (that function is at its own-line budget): turn the classified
 * workspace into the cwd the session is launched in, and return the record the caller stores/reports.
 *
 *   git    today's block: `deps.createWorktree({repoRoot, name: branch, branch})` chooses the cwd, the
 *          workspace is recorded, the lane marker is written, and a failure ends the lane and throws the
 *          existing `launch_failed`/`worktree_failed` refusal.
 *   folder the folder IS the cwd: a fresh CTM-owned folder is created here (mode 0700), a folder the EM
 *          named is already there. No worktree, no branch, no marker — nothing to mark.
 *
 * @param {{workspace:object, repoRoot:string, branch:string, programId:string, ticketId:string,
 *   placement:object, mutate:Function, now:Function, deps:object, endLaneAfterFailure:Function,
 *   refuse:Function, adopt?:object}} request `placement` is the step-5 record the row carries; `deps.createWorktree` `deps.writeLaneMarker` are the lane's own
 *   injected deps; `adopt` is the record the classifier resolved (also carried on `workspace.adopt`).
 * @returns {Promise<{cwd:string, workspace:{kind:'git'|'folder', path:string, branch:string|null}}>}
 */
async function prepareLaneWorkspace(request = {}) {
  const {
    workspace = {}, repoRoot, branch, programId, ticketId, placement, mutate, now, deps = {}, endLaneAfterFailure, refuse,
    // The program publication hold MIRROR handed to the marker writer.
    publicationHold,
    // The trial identity rides
    // the request AND the marker, both omitted when the lane is not enrolled.
    trialId = null, trialArm = null,
    // The lane's review policy rides
    // the request AND the marker, omitted when the create site resolved `'none'`.
    reviewPolicy = null,
    // The decided review LEVEL
    // — the create site's record, or null when the rule decided none.
    reviewLevel = null,
    // The (strong, economy) role
    // pair the create site resolved — and the lane's CELL, carried alongside it
    // as `lanePolicy = { rolePair, cell }`; both null when the create site resolved none.
    lanePolicy = null,
  } = request;
  if (workspace.kind !== 'git') {
    if (workspace.fresh) await fs.promises.mkdir(workspace.path, { recursive: true, mode: 0o700 });
    const folder = workspaceRecord('folder', workspace.path, null);
    return { cwd: folder.path, workspace: folder };
  }

  // an ADOPTED workspace is never created and never reset — its cwd, its merge state and its
  // uncommitted changes are the EM's, and this lane continues them.
  const adopt = request.adopt || workspace.adopt || null;
  if (adopt) {
    return prepareAdoptedWorkspace({
      adopt, repoRoot, programId, ticketId, placement, mutate, now, deps, endLaneAfterFailure, refuse, publicationHold,
    });
  }

  let cwd = repoRoot;
  if (typeof deps.createWorktree === 'function') {
    try {
      const result = await deps.createWorktree({ repoRoot, name: branch, branch });
      const worktreePath = result && (result.path || result.worktreePath);
      // A lane without its own worktree would edit the shared checkout — refuse, and leave no live lane.
      if (!nonEmptyString(worktreePath)) throw new Error('the worktree creator returned no path');
      cwd = String(worktreePath);
    } catch (error) {
      await endLaneAfterFailure(mutate, ticketId, {
        code: 'worktree_failed', message: String((error && error.message) || error), now: now(),
      });
      // `detail` and not `code`: ProgramError assigns its extras over itself, so an extra `code` would
      // REPLACE the typed refusal the route maps to a status.
      throw refuse('launch_failed', `Could not create the lane worktree: ${String((error && error.message) || error)}`, { detail: 'worktree_failed', ticket_id: ticketId });
    }

    // the workspace is RECORDED, not re-derived — the worktree path is the record's path and the
    // branch is the one git just cut. ONE update, and only once the worktree really exists.
    await mutate('programLaneUpdate', {
      ticketId,
      placementJson: JSON.stringify({ ...(placement || {}), workspace: workspaceRecord('git', cwd, branch) }),
      updatedAt: now(),
    });

    // The lane marker — the only thing that lets this lane's commits run
    // the focused pre-check tier instead of the full commit gate (tools/program-precheck-mode.js reads it,
    // lib/program/lane-marker.js writes it). Written ONLY when the lane really has its own worktree: a
    // marker in the shared checkout would downgrade commits that are not the lane's.
    //
    // A failure is REPORTED and does NOT fail lane creation: without a marker the lane simply runs the
    // full commit gate, which is the fail-safe direction.
    const writeMarker = typeof deps.writeLaneMarker === 'function' ? deps.writeLaneMarker : writeLaneMarker;
    // The trial identity rides the marker REQUEST only when this lane really is enrolled, so a lane with
    // no trial hands the writer (and the pinned call-site tests) exactly today's four fields.
    const markerRequest = { worktreePath: cwd, programId, ticketId, branch };
    // The program's current publication hold rides the marker only when the lane
    // really has one, so a lane created while not held keeps a byte-for-byte today's marker (the writer
    // omits the key unless `held === true` — see holdMirrorOf).
    if (publicationHold) markerRequest.publicationHold = publicationHold;
    if (nonEmptyString(trialId) && (trialArm === 'A' || trialArm === 'B')) {
      markerRequest.trialId = String(trialId).trim();
      markerRequest.trialArm = trialArm;
    }
    // The review policy rides the marker only when it is a
    // real REVIEW_POLICIES value — a `'none'` lane hands nothing, so its marker is byte-for-byte today's.
    if (REVIEW_POLICIES.includes(reviewPolicy)) markerRequest.reviewPolicy = reviewPolicy;
    // The decided LEVEL rides the marker key by key — `workType`,
    // `reviewLevel` and `allowedWrites` always, `transformCmd`/`reviewLevelFallback` only when the rule
    // set them. A lane the rule did not cover hands nothing, so its marker is byte-for-byte today's.
    if (reviewLevel && typeof reviewLevel === 'object') {
      markerRequest.workType = reviewLevel.workType;
      markerRequest.reviewLevel = reviewLevel.level;
      markerRequest.allowedWrites = reviewLevel.allowedWrites;
      //   the EXACT protected list create matched on rides the marker, so the commit
      // hook and the `land submit` gate re-classify a drifting lane against the same list (the writer
      // keeps it only when it is a non-empty array, so an uncovered/lists-less lane is unchanged).
      markerRequest.protectedGlobs = reviewLevel.protectedGlobs;
      if (reviewLevel.transformCmd) markerRequest.transformCmd = reviewLevel.transformCmd;
      if (reviewLevel.reviewLevelFallback) markerRequest.reviewLevelFallback = reviewLevel.reviewLevelFallback;
    }
    // The (strong, economy) role
    // pair rides the marker request only when it is a REAL pair — two distinct roles. A DEGENERATE pair
    // (no strong lead, no economy pick, or the same model twice) is not a pair at all, so a lane that
    // has one hands nothing and keeps a byte-for-byte today's marker. All three fields ride together,
    // with the economy model `''` when the lane has no economy pick (the writer omits an empty one).
    const rolePair = lanePolicy && typeof lanePolicy === 'object' ? lanePolicy.rolePair : null;
    if (rolePair && rolePair.degenerate === false && nonEmptyString(rolePair.pairKey)) {
      markerRequest.pairKey = rolePair.pairKey;
      markerRequest.strongModel = rolePair.strong ? rolePair.strong.model : '';
      markerRequest.economyModel = rolePair.economy ? rolePair.economy.model : '';
    }
    // The lane's CELL,
    // key by key. A lane with no cell (an adopted lane, or a work_type that did not resolve) hands
    // nothing, so its marker stays byte-for-byte what it was.
    const cell = lanePolicy && typeof lanePolicy === 'object' ? lanePolicy.cell : null;
    if (cell && typeof cell === 'object' && nonEmptyString(cell.cell)) {
      markerRequest.cell = cell.cell;
      markerRequest.nature = cell.nature;
      markerRequest.natureReason = cell.natureReason;
      markerRequest.risk = cell.risk;
      markerRequest.judgementKinds = cell.judgementKinds;
      markerRequest.recipeRef = cell.recipeRef;
    }
    // The LEAD POLICY decision
    // rides the marker only when the recommender actually made one — its role (`policyLead`) and why
    // (`policyBasis`, the basis the ledger reads). A lane with no policy (flag off, no cell/pair, or a
    // stated/ticket rule that decided instead) hands nothing, keeping a byte-for-byte today's marker.
    const policy = lanePolicy && typeof lanePolicy === 'object' ? lanePolicy.policy : null;
    if (policy && typeof policy === 'object') {
      markerRequest.policyBasis = policy.basis;
      markerRequest.policyLead = policy.lead;
    }
    try {
      await writeMarker(markerRequest);
    } catch (error) {
      // REPORT: an unwritable marker costs this lane its pre-check, never its session.
      console.error('[program-lane-create] could not write the program lane marker (this lane will run the full commit gate):', (error && error.message) || error);
    }
  }
  return { cwd, workspace: workspaceRecord('git', cwd, branch) };
}

module.exports = { classifyLaneWorkspace, freshLaneFolderPath, prepareLaneWorkspace };
