'use strict';

// Remote-lane placement: the BOX half of
// "lanes that run on another pool machine", as handlers on the EXISTING program peer transport.
//
//   program.lane_probe   read-only facts about THIS box, at placement time
//
// This module shipped the PROBE; it adds `program.lane_launch` beside it, and
// `program.lane_control`, whose handler body lives in lib/program/peer-handlers-lane-control.js
// (its own guard, actions and primitives) and is installed here so the op set stays ONE map.
//
// WHY THE FACTS ARE BUILT HERE. The home cannot see this box's load, test slots, plugin pin or landing
// role: it has a registry row, not a runtime verdict. So the
// machine that knows answers, and it answers with EXACTLY the row `lib/program/placement.js` scores —
// `lib/program/lane-machine-facts.js#laneMachineFacts`, the SAME builder `lib/api/programs.js`'s local
// candidate uses ("one fact builder"). Nothing in this module re-derives a fact the builder owns.
//
// IDENTITY: `callCtx.callerSessionId` is the EM, hub-attested (the relay or the hub-bridge link). The
// probe is READ-ONLY — it reads this box's own state and returns it; it writes nothing, claims nothing
// and takes no test slot (the census only READS the broker directory). A caller that is not the program's
// EM is a membership concern: it needs a membership read this primitive has no reader for.
//
// BUDGET: the home clamps its own deadline to 5 s, and this handler gives the fact build 4 s.
// The probe itself (`lib/coding-agent-auth.js`) is cached for 30 s, but the host sample, the plugin
// report and the landing role are live reads, so the build is raced against PROBE_BUDGET_MS and a build
// that does not finish in time answers `probe_failed` — a named state, never a hung frame.

/** The handler's own budget, inside the home's 5 s op deadline. */
const PROBE_BUDGET_MS = 4000;

// The shared bounded-timer helper — one implementation, and it clears its own timer in `.finally`, so
// the budget never leaves a live timer behind (lib/concurrency-pool.js).
const { withTimeout } = require('../concurrency-pool');

/** The `withTimeout` sentinel — distinct from every legitimate fact payload. */
const PROBE_TIMEOUT = Symbol('lane-probe-timeout');

/** A protocol-shaped refusal: `{ok:false, error:{code}}`. */
function probeRefusal(code) {
  return { ok: false, error: { code } };
}

// =====================================================================================================
// `program.lane_launch` — the BOX half of a remote lane create.
//
// The seven steps below ARE the contract, in order, and every one of them is idempotent:
//   1. a stored receipt for `delivery_id` wins — the box answers what it answered before
//   2. this box's own facts + feasibility -> `not_feasible` (with `filtered`) / `repo_missing`
//   3. the `in_progress` receipt, written BEFORE any work, so a concurrent duplicate cannot race a worktree
//   4. the base commit: the home's `base_sha` if this box has it, else a best-effort fetch, else `main`
//   5. `prepareLaneWorkspace` — the SAME module `lane-create.js` cuts a local worktree with
//   6. `launchLaneSession` — the SAME launcher the local path uses, with this box's own launch deps
//   7. the claim (`origin:'launched'`) AND the `launched` receipt in ONE transaction
//
// A FAILURE AFTER STEP 5 IS CLEANED UP AND REMEMBERED: the worktree is removed, the session (if it was
// created) is closed, and the refusal is stored as the receipt, so a resend gets the same refusal
// rather than a second worktree. Nothing here overlaps `lane_probe`'s readers: the probe reports facts,
// this op does work.
// =====================================================================================================

/** The launch's own budget — the home's op deadline is 30 s, so the work gets 25 s of it. */
const LAUNCH_BUDGET_MS = 25000;

/** The store handle this box's program tables live on — the caller's, never a second one. */
function boxDb(deps) {
  try {
    const named = typeof deps.db === 'function' ? deps.db() : deps.db;
    if (named && typeof named.prepare === 'function') return named;
    return require('./membership').resolveProgramDb(deps);
  } catch {
    return null; // expected: no program handle resolves -> the refusal is `store_unavailable`
  }
}

function intOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** `{ok:false, error:{code,message}}` — the shape the home reads as a STORED refusal. */
function launchRefusal(code, message, extra = {}) {
  return { ok: false, error: { code, message: String(message || code) }, ...extra };
}

/** This box's own instance id (the key the home addresses it by) and display name. */
function boxIdentity(deps, facts) {
  const instanceId = typeof deps.selfInstanceId === 'function' ? String(deps.selfInstanceId() || '') : '';
  const id = instanceId || (facts && facts.instanceId ? String(facts.instanceId) : '');
  const name = String((facts && facts.name) || (deps.machineSelfStore && deps.machineSelfStore.displayName) || '');
  return { instanceId: id, name };
}

/**
 * Step 2: can THIS box host the lane? `repo_missing` when the home named a repo this box does not
 * hold; otherwise the SAME filter `lib/program/placement.js` applies at the home (`choosePlacement` over
 * this one row), so a box and a home never disagree about feasibility. Returns the box-local checkout.
 */
function boxFeasibility(facts, harness, repoRemoteKey) {
  const repos = Array.isArray(facts && facts.repos) ? facts.repos : [];
  // The home sends `repo_remote_key` for every git lane (a folder lane is never placed remotely), so a
  // key with no local checkout is exactly the `repo_missing` refusal.
  if (repoRemoteKey && !repos.length) {
    return { refusal: launchRefusal('repo_missing', 'This machine does not hold the lane repository.') };
  }
  const repoRoot = repos.length ? String(repos[0]) : '';
  const row = require('./placement').choosePlacement({ machines: [facts], localId: '', requested: '', harness, repoRoot });
  const filtered = Array.isArray(row.filtered) ? row.filtered : [];
  if (filtered.length) {
    return { refusal: launchRefusal('not_feasible', 'This machine cannot host this lane.', { filtered }) };
  }
  return { repoRoot };
}

/** Step 4: the commit the worktree is cut from. The home's sha if this box has it; else a
 *  best-effort fetch and a re-check; else the repo's main branch; else '' (the checkout's own HEAD). */
async function resolveBaseSha(repoRoot, requested, deps) {
  if (typeof deps.resolveBaseSha === 'function') return String((await deps.resolveBaseSha(repoRoot, requested)) || '');
  const wanted = String(requested || '').trim();
  const git = require('../../git-utils');
  const has = async (sha) => {
    if (!sha) return false;
    try {
      await git.gitStrict(repoRoot, ['cat-file', '-e', `${sha}^{commit}`], 1024 * 16);
      return true;
    } catch {
      return false; // expected: an object this box does not have -> try the next source
    }
  };
  try {
    if (await has(wanted)) return wanted;
    try {
      await git.gitStrict(repoRoot, ['fetch', '--quiet', 'origin'], 1024 * 1024);
    } catch {
      /* expected: a fetch that fails is not fatal — the box still has its own main/HEAD to offer */
    }
    if (await has(wanted)) return wanted;
    const main = String((await git.resolveMainBranch(repoRoot)) || '').trim();
    return (await has(main)) ? main : '';
  } catch {
    return ''; // expected: not a checkout -> no base; the launcher refuses with its own code
  }
}

/**
 * `program.lane_launch` — the BOX side.
 *
 * @param {object} args the argument object (`delivery_id`, `program_id`, `ticket_id`, …, `brief_text`,
 *   `home_instance_id`)
 * @param {{machineInstanceId?:string, callerSessionId?:string}} callCtx the hub-attested call frame
 * @param {object} deps the resolved peer deps — `db`/`dbModule`, `mutate`, `selfInstanceId`,
 *   `laneMachineFacts`, `listProjects` (the peer readers), `laneLaunchDeps` (this box's own launch deps:
 *   `createSession`/`recordBriefSubmission`/`watchBriefDelivery`/`writeLeadRoute`/`newSessionId`/
 *   `createWorktree`), `prepareLaneWorkspace`/`launchLaneSession`/`removeWorktree`/`closeSession` seams
 * @returns {Promise<object>} the three receipts: `{ok:true, state:'launched', …}`,
 *   `{ok:true, state:'in_progress'}`, or `{ok:false, error:{code,message}}`
 */
async function laneLaunchHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const nowMs = Date.now();
  const deliveryId = String(a.delivery_id == null ? '' : a.delivery_id).trim();
  const ticketId = String(a.ticket_id == null ? '' : a.ticket_id).trim();
  const programId = String(a.program_id == null ? '' : a.program_id).trim();
  const homeInstanceId = String(a.home_instance_id == null ? '' : a.home_instance_id).trim();
  // The fields a launch cannot be guessed from. A malformed frame never reaches a worktree.
  if (!deliveryId || !ticketId || !programId || !homeInstanceId) {
    return launchRefusal('invalid_request', 'delivery_id, ticket_id, program_id and home_instance_id are required.');
  }
  // The caller must be the home the frame names — the hub-attested id, never a client-claimed one.
  if (String(ctx.machineInstanceId == null ? '' : ctx.machineInstanceId) !== homeInstanceId) {
    return launchRefusal('not_a_member_here', 'This launch was not sent by the home it names.');
  }
  const db = boxDb(deps);
  if (!db) return launchRefusal('launch_failed', 'This machine has no program store.');
  const launchStore = require('../storage/program-launch-store');
  // THIS handler owns the ensure for the whole launch path — the receipt table and the claim's
  // ensure-only `origin` column — because the store ops cannot reach lib/migrations/** with dragging the
  // schema into the `db.js` forward closure (see lib/storage/program-launch-store.js's header). A box
  // whose FIRST program op is this launch has neither object yet.
  try {
    launchStore.ensureProgramLaunchStore(db);
  } catch (error) {
    // REPORT: a handle that cannot take the ensure cannot take the claim either — answer with the named
    // refusal the home reads as a stored result, never an unhandled throw through the transport.
    return launchRefusal('launch_failed', `could not ensure the launch schema: ${(error && error.message) || error}`);
  }

  // 1. the stored receipt wins — `in_progress`, `launched` and `refused` alike.
  const stored = launchStore.readLaunchReceipt(db, ticketId);
  if (stored && stored.result) return stored.result;

  const harness = String(a.harness == null ? '' : a.harness).trim();
  const repoRemoteKey = String(a.repo_remote_key == null ? '' : a.repo_remote_key).trim();
  const laneSlug = String(a.lane_slug == null ? '' : a.lane_slug).trim();
  const branch = String(a.branch == null ? '' : a.branch).trim();
  const briefText = String(a.brief_text == null ? '' : a.brief_text);
  const label = String(a.label == null ? '' : a.label) || laneSlug;
  const modelChoice = a.model_choice && typeof a.model_choice === 'object' ? a.model_choice : {};
  const memberRevision = intOr(a.member_revision, 1);
  const charterRepos = Array.isArray(a.charter_repos) ? a.charter_repos.map((repo) => String(repo)) : [];
  if (!branch) return launchRefusal('invalid_request', 'branch is required.');

  // 2. this box's own facts, then the feasibility filter.
  const buildFacts = typeof deps.laneMachineFacts === 'function' ? deps.laneMachineFacts : require('./lane-machine-facts').laneMachineFacts;
  let facts = null;
  try {
    facts = await buildFacts({ repoRoot: '', repoRemoteKey, deps });
  } catch (error) {
    console.error('[program-peers] lane launch fact build failed:', (error && error.message) || error);
    facts = null;
  }
  if (!facts || typeof facts !== 'object') return launchRefusal('not_feasible', 'This machine could not report its own facts.');
  const feasibility = boxFeasibility(facts, harness, repoRemoteKey);
  if (feasibility.refusal) {
    return storeRefusal(deps, { ticketId, homeInstanceId, nowMs, receipt: feasibility.refusal });
  }
  const repoRoot = feasibility.repoRoot;
  const identity = boxIdentity(deps, facts);

  // 3. the `in_progress` receipt, BEFORE the work — a duplicate that arrives now sees it and answers.
  await storeRefusal(deps, {
    ticketId, homeInstanceId, nowMs, state: 'in_progress', receipt: { ok: true, state: 'in_progress' },
  });

  // 4-6. the work: base commit, worktree, session. Any failure is cleaned up and STORED.
  let worktree = '';
  let sessionId = '';
  let baseSha = '';
  try {
    baseSha = await resolveBaseSha(repoRoot, a.base_sha, deps); // Step 4 — what the worktree is cut from
    const cwd = await prepareBoxWorkspace({ deps, repoRoot, branch, programId, ticketId, placement: {}, nowMs });
    worktree = String(cwd || '');
    sessionId = await launchBoxSession({
      deps, ticketId, laneSlug, cwd: worktree, harness, modelChoice, briefText,
    });
  } catch (error) {
    const outcome = String((error && (error.detail || error.code)) || 'launch_failed');
    const code = outcome === 'worktree_failed' ? 'worktree_failed' : 'launch_failed';
    const refusal = launchRefusal(code, String((error && error.message) || error));
    await cleanupBoxLaunch({ deps, repoRoot, worktree, sessionId });
    return storeRefusal(deps, { ticketId, homeInstanceId, nowMs, receipt: refusal });
  }

  // 7. the claim AND the receipt in ONE transaction.
  const receipt = {
    ok: true,
    state: 'launched',
    ctm_session_id: sessionId,
    worktree,
    branch,
    base_sha_used: baseSha || (await resolveHeadSha(repoRoot)),
    machine: { instanceId: identity.instanceId, name: identity.name },
  };
  const outcome = await deps.mutate('programClaimApply', {
    deliveryId,
    kind: 'program.lane_launch',
    nowMs,
    result: receipt,
    claim: {
      ctmSessionId: sessionId,
      homeInstanceId,
      programId,
      ticketId,
      label,
      laneSlug,
      charterRepos,
      memberRevision,
      joinedAtMs: nowMs,
      origin: 'launched',
    },
    launchReceipt: { ticketId, homeInstanceId, result: receipt },
  });
  if (outcome && outcome.applied === false) {
    try {
      const parsed = JSON.parse(String(outcome.resultJson));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* expected: an unparsable stored result falls back to the receipt we just wrote */
    }
  }
  return receipt;
}

/** Persist a receipt and answer with it (in_progress / refused / not_feasible all go through here). */
async function storeRefusal(deps, { ticketId, homeInstanceId, nowMs, state = 'refused', receipt }) {
  try {
    await deps.mutate('programLaunchReceipt', { ticketId, homeInstanceId, state, result: receipt, nowMs });
  } catch (error) {
    // REPORT: a receipt this box could not persist is still this call's answer; the next resend re-runs
    // the (idempotent) step and tries again rather than silently repeating the work.
    console.error('[program-peers] could not store a launch receipt:', (error && error.message) || error);
  }
  return receipt;
}

/** The typed-refusal factory `prepareLaneWorkspace` calls with (`lib/program/lane-create.js`'s own shape). */
function programRefuse(code, message, extra) {
  return new (require('./staffing').ProgramError)(code, message, extra);
}

/** Step 5: the worktree, through the SAME module the local path uses. */
async function prepareBoxWorkspace({ deps, repoRoot, branch, programId, ticketId, placement, nowMs }) {
  // The seam comes ONLY from the composition site (`server/lane-peer-deps.js`, spread into these deps by
  // `server/init/13.js`) — there is no `require` fallback, on purpose: this module is on the test-reach
  // path, and the ratchet wants the launch modules injected, not imported (tools/test-reach-lint.js's
  // `REMEDY_LINE`). A bare unit-test handler that never wired it gets a NAMED refusal below, not a
  // TypeError.
  const prepare = deps.prepareLaneWorkspace;
  if (typeof prepare !== 'function') {
    const error = new Error('this machine has no lane workspace seam (prepareLaneWorkspace)');
    error.detail = 'launch_failed';
    throw error;
  }
  const launchDeps = launchDepsOf(deps);
  if (typeof launchDeps.createWorktree !== 'function') {
    const error = new Error('this machine has no worktree creator');
    error.detail = 'worktree_failed';
    throw error;
  }
  const result = await prepare({
    workspace: { kind: 'git', path: repoRoot },
    repoRoot,
    branch,
    programId,
    ticketId,
    placement,
    mutate: deps.mutate,
    now: () => new Date(nowMs),
    deps: { createWorktree: launchDeps.createWorktree },
    // The home owns the lane row; there is nothing here to end on this side.
    endLaneAfterFailure: async () => {},
    refuse: programRefuse,
  });
  return result && result.cwd;
}

/** Step 6: the session, through the SAME launcher the local path uses. */
async function launchBoxSession({ deps, ticketId, laneSlug, cwd, harness, modelChoice, briefText }) {
  const launchDeps = launchDepsOf(deps);
  if (typeof launchDeps.createSession !== 'function') {
    const error = new Error('this machine has no lane launch deps (createSession)');
    error.detail = 'launch_failed';
    throw error;
  }
  // The launcher seam too comes only from the composition site — no `require` fallback (see
  // `prepareBoxWorkspace` above for the ratchet reason and the named refusal shape).
  const launch = deps.launchLaneSession;
  if (typeof launch !== 'function') {
    const error = new Error('this machine has no lane launch seam (launchLaneSession)');
    error.detail = 'launch_failed';
    throw error;
  }
  const launched = await launch({
    ticketId,
    // The session title is the LANE's own name (the local path's step 7 uses `laneSlug` verbatim) —
    // never the program label, which is only the display name the claim carries.
    title: laneSlug,
    cwd,
    harness,
    model: modelChoice.model,
    effort: modelChoice.effort,
    route: modelChoice.route,
    briefText,
  }, { ...launchDeps });
  if (!launched || launched.ok !== true || !launched.ctm_session_id) {
    const error = new Error(String((launched && launched.message) || 'the lane session could not be launched'));
    error.detail = 'launch_failed';
    throw error;
  }
  return String(launched.ctm_session_id);
}

/**
 * This box's own launch deps: the caller's seam, wired at the composition site
 * (`server/init/13.js`, on the same `createProgramPeerHandlers` call as `listProjects`). The value is
 * the program API's own exported accessor (`lib/api/programs/parts/02-handle-post.js#laneLaunchDeps`) —
 * one definition of "the launch deps", never a second copy of the key list here.
 *
 * WHY THERE IS NO FALLBACK `require`. The obvious fallback — requiring
 * `../api/programs/parts/02-handle-post` for its exported accessor — closes a require cycle the
 * dependency lint forbids (ceiling 0):
 *   peer-handlers-lane -> api/programs/parts/02-handle-post -> api/session-asks -> peer-handlers ->
 *   peer-handlers-lane,
 * i.e. `cycles: 1 exceeds baseline ceiling 0`. Server scope owns that require instead: an init file may
 * reach `lib/api` freely, exactly as `server/init/03.js` already does for `programOpsDeps()`.
 * Unwired, nothing is invented: the launcher refuses the launch itself (no `createSession` is a stored
 * `launch_failed` receipt), never a silent local launch.
 */
function launchDepsOf(deps) {
  if (typeof deps.laneLaunchDeps === 'function') {
    try {
      return deps.laneLaunchDeps() || {};
    } catch {
      return {}; // expected: an accessor that throws is "no launch deps", and the launcher then refuses
    }
  }
  return {}; // expected: no seam wired (a bare unit-test handler) -> the launcher's own launch_failed
}

/** The checkout's own HEAD, for `base_sha_used` when neither the home's sha nor `main` resolved. */
async function resolveHeadSha(repoRoot) {
  try {
    const out = await require('../../git-utils').gitStrict(repoRoot, ['rev-parse', 'HEAD'], 1024 * 16);
    return String(out || '').trim();
  } catch {
    return ''; // expected: unreadable HEAD is "unknown base", never a failed launch
  }
}

/** A failed launch leaves NOTHING behind — the worktree goes, and the session (if any) closes. */
async function cleanupBoxLaunch({ deps, repoRoot, worktree, sessionId }) {
  if (worktree && worktree !== repoRoot) {
    try {
      if (typeof deps.removeWorktree === 'function') await deps.removeWorktree({ repoRoot, worktree });
      else await require('../../git-utils').gitStrict(repoRoot, ['worktree', 'remove', '--force', worktree], 1024 * 1024);
    } catch (error) {
      console.error('[program-peers] could not remove a failed lane worktree:', (error && error.message) || error);
    }
  }
  if (sessionId && typeof deps.closeSession === 'function') {
    try {
      await deps.closeSession(sessionId);
    } catch (error) {
      console.error('[program-peers] could not close a failed lane session:', (error && error.message) || error);
    }
  }
}

/**
 * The `plugins` block: this box's config hash, plus whether it equals the HOME's.
 *
 * `matchesHome` is `null` — "could not compare" — whenever either side is unknown (no home hash in the
 * args, or a report this box could not build). `lib/program/placement.js#pluginsFilterReason` excludes
 * only a positive `false`, so an unread fact never costs a candidate (an unread fact is never read as a
 * bad one).
 *
 * @param {string} configHash this box's hash, or null when the report could not be built
 * @param {string} homeHash the home's hash from the args, or ''
 * @returns {{configHash:string|null, matchesHome:boolean|null}}
 */
function pluginsBlock(configHash, homeHash) {
  const mine = typeof configHash === 'string' && configHash ? configHash : null;
  const home = typeof homeHash === 'string' ? homeHash.trim() : '';
  return { configHash: mine, matchesHome: mine && home ? mine === home : null };
}

/**
 * `program.lane_probe`: this box's placement facts for `repo_remote_key`, as the home's
 * `lib/program/placement.js` reads them.
 *
 * @param {object} args `{program_id, harness, repo_remote_key, home_plugins_hash}` — a missing
 *   `program_id` or `harness` is `invalid_request`; the other two are optional strings
 * @param {{machineInstanceId?:string, callerSessionId?:string}} callCtx the hub-attested call frame
 * @param {object} deps the handler deps — `laneMachineFacts` (the builder), `selfInstanceId` (this
 *   box's instance id), and every reader `laneMachineFacts` takes (`listProjects`, `hostSample`,
 *   `probeAll`, `instanceIdentityAccess`, `machineSelfStore`, `hostname`, `testSlotDir`, `env`, …)
 * @returns {Promise<{ok:true, machine:object} | {ok:false, error:{code:string}}>}
 */
async function laneProbeHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const programId = String(a.program_id == null ? '' : a.program_id).trim();
  const harness = String(a.harness == null ? '' : a.harness).trim();
  // The two fields the caller must name. The probe is not a discovery door — a caller that cannot
  // name the program it is placing for, or the harness it wants, is malformed.
  if (!programId || !harness) return probeRefusal('invalid_request');
  const repoRemoteKey = String(a.repo_remote_key == null ? '' : a.repo_remote_key).trim();
  const homePluginsHash = String(a.home_plugins_hash == null ? '' : a.home_plugins_hash);

  const build = typeof deps.laneMachineFacts === 'function'
    ? deps.laneMachineFacts
    : require('./lane-machine-facts').laneMachineFacts;
  let facts = PROBE_TIMEOUT;
  try {
    facts = await withTimeout(build({ repoRoot: '', repoRemoteKey, deps }), PROBE_BUDGET_MS, PROBE_TIMEOUT);
  } catch (error) {
    // REPORT: a build that THROWS is `probe_failed` too — the caller needs a named state, and the
    // reason string stays on this box's log rather than in the frame.
    console.error('[program-peers] lane probe fact build failed:', (error && error.message) || error);
    facts = PROBE_TIMEOUT;
  }
  if (!facts || facts === PROBE_TIMEOUT || typeof facts !== 'object') return probeRefusal('probe_failed');

  const identity = typeof deps.selfInstanceId === 'function' ? String(deps.selfInstanceId() || '') : '';
  const instanceId = identity || (facts.instanceId ? String(facts.instanceId) : '');
  const configHash = facts.plugins && typeof facts.plugins === 'object' ? facts.plugins.configHash : null;

  return {
    ok: true,
    machine: {
      ...facts,
      // On the home the LOCAL candidate is the hub and carries `id: ''`; a probe answer is
      // always about THIS BOX, so its own instance id is the key the home addresses it by.
      ...(instanceId ? { id: instanceId, instanceId } : {}),
      healthy: true,
      plugins: pluginsBlock(configHash, homePluginsHash),
    },
  };
}

/**
 * The handler set installed beside the six program ops. Both the direct op and its `relay.` form
 * are derived from this map by lib/program/peer-transport.js#registerProgramOps.
 *
 * @param {object} deps the resolved peer deps (see `laneProbeHandler`)
 * @returns {Record<string, Function>} `{'program.lane_probe': fn, 'program.lane_launch': fn,
 *   'program.lane_control': fn}` — the probe/launch of this module and the lifecycle op beside them
 */
function createLanePeerHandlers(deps = {}) {
  const resolved = { ...deps };
  return {
    'program.lane_probe': (args, callCtx) => laneProbeHandler(args, callCtx, resolved),
    'program.lane_launch': (args, callCtx) => laneLaunchHandler(args, callCtx, resolved),
    // The lifecycle op. Built by its own module (its own guard, actions and primitives) and
    // installed here so the op set stays ONE map.
    'program.lane_control': require('./peer-handlers-lane-control').createLaneControlHandler(resolved),
  };
}

module.exports = {
  createLanePeerHandlers,
  laneProbeHandler,
  laneLaunchHandler,
  pluginsBlock,
  PROBE_BUDGET_MS,
  LAUNCH_BUDGET_MS,
};
