'use strict';

// Remote-lane placement
// the HOME's placement wiring — `deps.machines` for `lib/api/programs`.
//
// WHY THIS MODULE. `lib/program/lane-placement-pool.js#machinesFor` already knows the rule ("probe
// nothing unless you must") and `lib/program/lane-machine-facts.js#laneMachineFacts` already knows how
// to build a machine row. What neither of them may do is reach into SERVER state (this hub's own host
// stats, its instance identity, its pool registry, its peer transport): the pool module is deliberately
// a pure function of its inputs, and the fact builder is a leaf. This module is the ONE place that turns
// `S` into those inputs, so `server/init/14.js` can spread it into the programs `configure({...})` call
// the same way it spreads `buildEconomyDeps(S)`.
//
// WHAT IT RETURNS. `{machines}` — the async function the lane door assigns to `deps.machines`, whose
// result is the machine list ONE placement is decided over: `[local, ...probed remotes]`. The local row
// is built by `laneMachineFacts` with `deps.localOnly = true` (the REMOTE-only `plugins`/`landing`
// comparisons are skipped for the hub, which is never filtered on either). Remote rows are the hub's
// pool machines other than itself, probed in parallel by `machinesFor` — and only when the local box is
// overloaded or a remote was NAMED, so a healthy, un-named hub spends ZERO probes.
//
// FOLDER LANES. A lane that is not a git
// checkout has no `repo_remote_key` for a box to match, so it is never placed remotely: `machines`
// answers the local candidate alone.
//
// THE KILL SWITCH. `CTM_PROGRAM_REMOTE_LANES === '0'` (`lib/program/remote-lanes-flag.js`)
// makes `machines` answer `[local]` — no probe, no candidate. The refusal a NAMED remote then gets is
// `lane-create.js`'s own, so the switch and the refusal site stay in one place.

const { machinesFor } = require('./lane-placement-pool');
const { isOverloaded } = require('./placement');
const { laneMachineFacts } = require('./lane-machine-facts');
const { remoteLanesEnabled } = require('./remote-lanes-flag');
const { HARNESSES } = require('./staffing');

/** This hub's own pool instance id, or '' before the DB is open. Prefers the hub-bridge identity
 *  (the SAME id the pool registry and `hubBridgeBox` address a machine by), falling back to the
 *  instance-identity accessor for a process with no hub bridge. */
function selfInstanceIdOf(S) {
  try {
    const bridge = S && S.hubBridge;
    if (bridge && typeof bridge.selfIdentity === 'function') {
      const id = String(((bridge.selfIdentity() || {}).instanceId) || '');
      if (id) return id;
    }
  } catch {
    /* expected: no hub-bridge identity yet -> fall through to the accessor below */
  }
  try {
    const access = S && S._instanceIdentityAccess;
    return String((access && typeof access.getCachedInstanceId === 'function' ? access.getCachedInstanceId() : '') || '');
  } catch {
    return ''; // expected: instance identity not wired yet -> '' ("unknown"), never a throw on the request path
  }
}

/** The readers `laneMachineFacts` takes for the LOCAL row. `localOnly: true` skips the plugin report and
 * the three landing reads; `testSlots` is kept because `isOverloaded` reads it. The coding-agent
 * probe is left to the builder's own default (the same real probe the lane door used before this change).
 */
function localFactsDeps(S) {
  return {
    hostSample: () => (S && S._hostStats && typeof S._hostStats.latest === 'function' ? S._hostStats.latest() : null),
    instanceIdentityAccess: S && S._instanceIdentityAccess,
    machineSelfStore: S && S.machineSelfStore,
    hostname: S && S.HOSTNAME,
    localOnly: true,
  };
}

/** This hub's pool machines OTHER than itself, as the `{instanceId, name}` candidates `machinesFor`
 * probes. Read from the SAME registry the hub board / `hub_machine_state` render (`lib/machine-registry.js`
 * `listMachines`), so a machine the owner sees on the board is a machine a lane may be placed on. A row
 * that is disabled or names no instance id is dropped; a row that merely fails to ANSWER is NOT — the
 * probe reports it as a named `unreachable` candidate.
 */
function poolCandidates(S) {
  try {
    const registry = require('../machine-registry');
    const db = S && S.dbModule;
    const rows = ((registry.listMachines({ db }) || {}).machines) || [];
    const self = selfInstanceIdOf(S);
    const out = [];
    for (const row of rows) {
      const instanceId = String((row && row.instanceId) || '').trim();
      if (!instanceId || instanceId === self) continue;
      if (row && row.enabled === false) continue;
      out.push({ instanceId, name: String((row && (row.displayName || row.hostname)) || instanceId) });
    }
    return out;
  } catch {
    return []; // expected: no registry (pre-boot / tests) -> no remote candidates, never a throw
  }
}

/** The home's `repo_remote_key` for `repoRoot` — `normalizeGitRemote(origin)`, the SAME string
 * `attachGitRemoteKeys` stamps on a box's project rows, so `matchBoxProject` matches. ASYNC and via the
 * existing git execution authority (`gitRemoteKey`, async `execFile`), never a sync read on the event
 * loop (bin/main-thread-lint.js). '' for a non-repo / no-origin / unreadable cwd — and a folder lane is
 * then local-only.
 */
async function repoRemoteKeyOf(repoRoot) {
  const root = String(repoRoot || '').trim();
  if (!root) return '';
  try {
    const key = await require('../../git-utils').gitRemoteKey(root);
    return typeof key === 'string' ? key : '';
  } catch {
    return ''; // expected: not a git checkout / no origin / unreadable -> no remote key (local-only)
  }
}

/** The production sender, or the caller's own seam (`S.programLaneProbeSender`) for a unit test. */
function senderOf(S) {
  if (S && typeof S.programLaneProbeSender === 'function') return S.programLaneProbeSender;
  return (req) => require('./peer-transport').sendToMachine(req, { hubBridgeBox: require('../hub-bridge-box') });
}

/** The home's HEAD for the lane's `base_sha` — `git rev-parse HEAD` through the git execution
 * authority (`gitStrict`, async `execFile`), the SAME reader `lib/program/lane-create-remote.js#readHeadSha`
 * used to `require('../../git-utils')` for itself. It lives HERE, in the server-scope wiring, because that
 * module is required by `lib/program/lane-create.js` and a `../../git-utils` require there would put the
 * git authority (and its `db.js` closure) in every program test (tools/test-reach-lint.js
 * `hubFilesOver25Pct`). '' for a non-repo / no-commit / unreadable checkout: the box then picks its own
 * base (`main`), never a fabricated sha.
 */
async function homeHeadSha(repoRoot) {
  const root = String(repoRoot || '').trim();
  if (!root) return '';
  try {
    const out = await require('../../git-utils').gitStrict(root, ['rev-parse', 'HEAD'], 1024 * 64);
    return String(out || '').trim();
  } catch {
    return ''; // expected: not a checkout / no commits / detached -> the box chooses the base itself
  }
}

/** the programs `configure({...})` fragment.
 * @param {object} S the server state — reads `dbModule`, `_instanceIdentityAccess`, `_hostStats`,
 *   `machineSelfStore`, `HOSTNAME`; optional `env` (the kill switch's own env) and
 *   `programLaneProbeSender` (a test seam for the peer transport).
 * @returns {{machines: (q: object) => Promise<Array<object>>, selfInstanceId: () => string}} `q` =
 *   `{repoRoot, requested, harness, programId, callerSessionId}` — the lane door's own inputs (harness is
 *   the REQUESTED one; the probe reports BOTH harnesses regardless, so the arg only satisfies the box's
 *   `invalid_request` guard). `selfInstanceId` is this hub's own pool id — the `home_instance_id` a remote
 *   `program.lane_launch` names so the box can check its caller (read lazily: identity is not ready at
 *   configure time).
 */
function buildRemoteLaneDeps(S) {
  const state = S && typeof S === 'object' ? S : {};
  return {
    selfInstanceId: () => selfInstanceIdOf(state),
    // the three seams `lib/program/lane-create-remote.js` takes from its `ctx.deps` — the transport,
    // the home HEAD reader and the remote-key reader. Supplied from HERE (server scope: this module is
    // required only by `server/init/14.js`) so nothing under `lib/program` has to require the transport,
    // `../hub-bridge-box` or `../../git-utils`, which is what keeps `db.js` out of the program suite
    // (tools/test-reach-lint.js `hubFilesOver25Pct`).
    sendToMachine: (req) => senderOf(state)(req),
    homeHeadSha,
    repoRemoteKeyOf,
    machines: async (q = {}) => {
      const repoRoot = String(q.repoRoot || '').trim();
      const requested = String(q.requested || '').trim();
      const local = await laneMachineFacts({ repoRoot, deps: localFactsDeps(state) });
      // the switch answers the local candidate alone — no registry read, no probe, no op.
      if (!remoteLanesEnabled(state.env)) return [local];
      const repoRemoteKey = await repoRemoteKeyOf(repoRoot);
      if (!repoRemoteKey) return [local]; // a folder lane is never placed remotely
      const candidates = poolCandidates(state);
      if (!candidates.length) return [local];
      const callerSessionId = String(q.callerSessionId || '');
      return machinesFor({
        local,
        requested,
        // probe only when the local box is overloaded (a remote is the only way the lane runs now)
        // or a remote was NAMED (machinesFor itself decides the named case; the flag below is its other).
        localOverloaded: isOverloaded(local),
        candidates,
        programId: String(q.programId || ''),
        // The probe reports BOTH harnesses' installed/authed facts; the arg only has to be a non-empty
        // harness the box accepts, so an unresolved request falls back to the first supported one.
        harness: String(q.harness || '').trim() || HARNESSES[0],
        repoRemoteKey,
        // The home's plugin hash is a best-effort comparison: '' makes `matchesHome` null, so
        // `plugins_differ` never filters a candidate on an unread fact.
        homePluginsHash: '',
        callerSessionId,
      }, { sendToMachine: senderOf(state), callerSessionId });
    },
  };
}

module.exports = { buildRemoteLaneDeps, selfInstanceIdOf, poolCandidates, repoRemoteKeyOf, homeHeadSha, localFactsDeps };
