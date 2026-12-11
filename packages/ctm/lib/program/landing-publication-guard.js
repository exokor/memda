'use strict';

// The SERVER-side landing publication guard — the authoritative layer that decides a
// `POST /api/landing/submit` against the program's publication hold BEFORE the `land submit` child is
// ever started.
//
// WHY. The queue auto-publishes (`.ctm.json` `landing.publish.auto === true`), and `land submit`
// contains no `git push`, so the PreToolUse lane push guard — which parses the TEXT of a Bash command —
// never sees it. This guard closes that channel at the one
// place every MCP/Memda submit goes through.
//
// SHAPE. `createLandingPublicationGuard(deps)` returns
// `async ({sessionId, cwd, branch}) -> {decision, reason, message, next_step?, grant_id?, standing?,
// programId?, admission?}`. It gathers the facts `decideLandingPublish` decides over and delegates the
// verdict to it, so the server layer and the CLI layer cannot drift.
//
// CHEAP FACTS FIRST. flag → lane → hold: a non-member or a not-held program returns
// `pass` after ZERO child processes. Only inside the full-check scope does the guard pay for the target publish
// policy, the publish remote URL and the branch tip.
//
// NO SYNC WORK ON CTM'S THREAD. `lib/landing/config.js#loadTargetLandingConfig` is SYNCHRONOUS (it
// spawns git up to four times) and must never run here, so the guard reads the same policy through a
// short-lived child (`node -e`) — the same shape `lib/api/landing.js` already uses to run the land CLI
// — and every other fact comes from `lib/program/main-divergence.js#createGitRunner`
// (lib/process-launch.js's promisified async execFile). bin/main-thread-lint.js is the ratchet.
//
// That child reader now lives in `lib/landing/target-publish-policy-async.js`, a
// landing-side LEAF (node built-ins + lib/process-launch only), so the CTM-side
// `lib/landing/unaccounted-alarm.js` can reach it without the program layer. It is re-exported from
// here unchanged below, so this module's own callers and tests are untouched.
//
// FAIL CLOSED, ONLY INSIDE SCOPE. Past the lane and hold reads, an unreadable publish policy, an
// unresolvable remote URL or an unresolvable tip is a refusal (`program_publication_hold_unverified`),
// never a pass: "cannot compare" must not read as "matches". Outside scope nothing here can refuse.

const util = require('node:util');
const { execFile } = require('../process-launch');
const { resolveProgramDb } = require('./membership');
const {
  readPublicationHold, decideLandingPublish, publicationHoldEnabled, REASON, NEXT_STEP,
} = require('./publication-hold');
// Import-graph reach: the decision's program-side values — the push guard's OWN matcher and its
// NO_MATCHING_GRANT code, the ref canonicaliser and the standing-grant switch — are injected from here
// (see the require-block note in lib/program/publication-hold.js). This module is the only caller that
// reaches the full-check scope, and it already sits on the program side, so it owns the one real copy the pure
// decision uses, and a landing publish and a `git push` stay admitted by the same rule.
const { matchPushGrant, REASON: PUSH_REASON } = require('./push-guard');
const { canonicalRef } = require('./ref-canonical');
const { standingGrantsEnabled } = require('./grants');
const { programLane, localPushGuardInputs } = require('./push-grant-inputs');

/** The one `deps` object `decideLandingPublish` reads inside the full-check scope. Frozen: shared by every call. */
const PUBLICATION_HOLD_DEPS = Object.freeze({
  matchPushGrant,
  pushNoMatchingGrant: PUSH_REASON.NO_MATCHING_GRANT,
  canonicalRef,
  standingGrantsEnabled,
});
const { createGitRunner } = require('./main-divergence');
// The async policy child (and its constants) was lifted to a landing-side leaf so the CTM
// server can use it too. Re-exported below, so this module's public surface is unchanged.
const { readTargetPublishPolicy, GIT_CONTEXT_ENV_KEYS } = require('../landing/target-publish-policy-async');

/**
 * The resolved URL of `publish.remote` — `git remote get-url --push` for a NAME, and the literal
 * itself for a URL or a filesystem path (the rule lib/api/permissions.js#gitResolver uses, so a landing
 * publish and a `git push` compare the same string). `null` when it cannot be resolved.
 */
async function resolveRemoteUrl(git, cwd, remote) {
  const raw = String(remote == null ? '' : remote);
  if (!raw) return null;
  if (raw.includes('/') || raw.includes(':')) return raw;
  try {
    const out = String(await git(cwd, ['remote', 'get-url', '--push', raw])).trim();
    return out || null;
  } catch {
    /* expected: a remote name this repository does not have — the caller reads null as unverified */
    return null;
  }
}

/** The submitted branch's tip (`branch` or HEAD), or `null` when it cannot be resolved. */
async function resolveTip(git, cwd, branch) {
  const src = branch ? String(branch) : 'HEAD';
  try {
    const out = String(await git(cwd, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`])).trim();
    return out || null;
  } catch {
    /* expected: a branch that does not exist here (or no repository) is unverified, never a pass */
    return null;
  }
}

/** The production db module, resolved lazily so requiring this file never boots the database. */
let _defaultDbModule = null;
function _defaultDeps() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return { dbModule: _defaultDbModule };
}

// The same rule lib/program/em-lane-work.js#_effectiveDeps applies: a caller that NAMED a handle owns it
// (including an explicit `{dbModule: null}`, i.e. "no program db here"), and a caller that named none —
// lib/api/landing.js holds no db dep at all — reads through the process's own module.
function _effectiveDeps(deps) {
  if (deps && typeof deps === 'object' && ('db' in deps || 'dbModule' in deps)) return deps;
  return { ...(deps || {}), ..._defaultDeps() };
}

/** The refusal result for a fact that could not be read INSIDE scope: fail closed. */
function unverified(programId, what, detail) {
  return {
    decision: 'deny',
    reason: REASON.DENY_UNVERIFIED,
    programId,
    next_step: NEXT_STEP,
    message: `Program ${programId || '(unknown)'} is under a publication hold and its ${what} could not be resolved`
      + `${detail ? ` (${detail})` : ''}. ${NEXT_STEP}`,
  };
}

/**
 * @param {object} [deps]
 * @param {Function} [deps.execFileAsync] promisified execFile (default: brokered lib/process-launch)
 * @param {Function} [deps.git] `(cwd, args) => Promise<string>` (default: createGitRunner(execFileAsync))
 * @param {Function} [deps.programLane] `(sessionId) => lane|null` (default: the shared reader)
 * @param {Function} [deps.readPublicationHold] `(programId) => hold` (default: the shared reader)
 * @param {Function} [deps.readPublishPolicy] `(cwd) => Promise<policy>` (default: the policy child)
 * @param {Function} [deps.pushGuardInputs] `(lane) => {grants, readyTargets, consume}` (default: local)
 * @param {object|null} [deps.db] @param {object|null} [deps.dbModule] the program-store handle
 * @param {Function|number} [deps.now] @param {boolean} [deps.enabled] injections for tests
 * @returns {(args:{sessionId:string, cwd:string, branch?:string|null}) => Promise<object>}
 */
function createLandingPublicationGuard(deps = {}) {
  // The production db module is resolved only when a default reader is actually used (a test that
  // injects every reader never loads it) — the same lazy rule lib/program/em-lane-work.js keeps.
  let resolvedCache = null;
  const resolvedDeps = () => {
    if (!resolvedCache) resolvedCache = _effectiveDeps(deps);
    return resolvedCache;
  };
  const run = typeof deps.execFileAsync === 'function' ? deps.execFileAsync : util.promisify(execFile);
  const git = typeof deps.git === 'function' ? deps.git : createGitRunner(run);
  const readLane = typeof deps.programLane === 'function' ? deps.programLane : (sessionId) => programLane(sessionId, resolvedDeps());
  const readHold = typeof deps.readPublicationHold === 'function'
    ? deps.readPublicationHold
    : (programId) => readPublicationHold(resolveProgramDb(resolvedDeps()), programId);
  const readPolicy = typeof deps.readPublishPolicy === 'function' ? deps.readPublishPolicy : (cwd) => readTargetPublishPolicy(cwd, run);
  const pushGuardInputs = typeof deps.pushGuardInputs === 'function' ? deps.pushGuardInputs : (lane) => localPushGuardInputs(lane, resolvedDeps());
  const enabled = deps.enabled === undefined ? undefined : deps.enabled === true;
  const now = deps.now;

  return async function landingPublicationGuard({ sessionId, cwd, branch = null } = {}) {
    // Cheap facts first: no child process is started for a non-member or a not-held program.
    if (enabled === false || (enabled === undefined && !publicationHoldEnabled())) {
      return decideLandingPublish({ enabled: false }, PUBLICATION_HOLD_DEPS);
    }
    const lane = await readLane(sessionId);
    if (!lane || lane.isProgram !== true) {
      return { ...await decideLandingPublish({ lane: null, enabled: true }, PUBLICATION_HOLD_DEPS), programId: null };
    }
    const hold = await readHold(lane.programId);
    if (!hold || hold.held !== true) {
      return { ...await decideLandingPublish({ lane, hold, enabled: true }, PUBLICATION_HOLD_DEPS), programId: lane.programId };
    }

    // Inside the full-check scope from here on: every unreadable fact refuses.
    const policy = await readPolicy(cwd);
    if (!policy || policy.ok !== true) {
      return unverified(lane.programId, 'publish policy', (policy && policy.code) || 'policy_unreadable');
    }
    const publish = policy.publish || null;
    if (!publish || publish.auto !== true) {
      return { ...await decideLandingPublish({ lane, hold, publish, enabled: true }, PUBLICATION_HOLD_DEPS), programId: lane.programId };
    }

    const [remoteUrl, tip] = await Promise.all([
      resolveRemoteUrl(git, cwd, publish.remote),
      resolveTip(git, cwd, branch),
    ]);
    if (!remoteUrl) return unverified(lane.programId, `publish remote (${publish.remote})`, 'remote_unresolved');
    if (!tip) return unverified(lane.programId, `branch tip (${branch || 'HEAD'})`, 'tip_unresolved');

    const inputs = await pushGuardInputs(lane);
    const nowValue = Number(typeof now === 'function' ? now() : now);
    const verdict = await decideLandingPublish({
      lane, hold, publish, remoteUrl, tip,
      grants: inputs && inputs.grants, readyTargets: inputs && inputs.readyTargets, consume: inputs && inputs.consume,
      now: Number.isFinite(nowValue) ? nowValue : Date.now(),
      enabled: true,
    }, PUBLICATION_HOLD_DEPS);
    if (verdict.decision !== 'allow') return { ...verdict, programId: lane.programId, next_step: NEXT_STEP };
    // The admission the server hands the CLI child (its env pair) and the caller records.
    return {
      ...verdict,
      programId: lane.programId,
      admission: { kind: 'grant', grantId: verdict.grant_id, standing: verdict.standing === true, programId: lane.programId },
    };
  };
}

module.exports = {
  createLandingPublicationGuard,
  readTargetPublishPolicy,
  resolveRemoteUrl,
  resolveTip,
  GIT_CONTEXT_ENV_KEYS,
};
