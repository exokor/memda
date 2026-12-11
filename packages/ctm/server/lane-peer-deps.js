'use strict';

// Remote-lane placement: the SERVER-SCOPE
// composition of the deps the program peer handlers take — the one place that is allowed to reach BOTH
// `lib/api/**` and `lib/program/**` at once.
//
// WHY A MODULE AND NOT ANOTHER LINE IN server/init/13.js. Two reasons, and only the first is cosmetic:
//   1. `server/init/13.js` is a split entry at its 1,500-line cap (tools/file-size-lint.js). The block
//      this replaces (a comment + `listProjects` + `laneLaunchDeps`) is four declarations deep in a
//      registration call; the spread keeps the entry a readable list of compositions.
//   2. THE DEPENDENCY RULE THAT FORCES SERVER SCOPE. `lib/program/**` may never require `lib/api/**` back
//      (dependency-lint cycle ceiling 0): the obvious fallback — having lib/program/peer-handlers-lane.js
//      require `lib/api/programs/parts/02-handle-post.js` for its own `laneLaunchDeps` accessor — would
//      close exactly that cycle. Server scope owns the require instead, exactly as `server/init/03.js`
//      already does for `programOpsDeps()`.
//
// WHAT IT HANDS OVER (all four are seams the box's handlers call, never re-implementations):
//   * `listProjects`        — this box's `GET /api/projects` rows with their git remotes, so a probe can
//                             answer "do I hold this repo?" by the home's `repo_remote_key`.
//   * `laneLaunchDeps`      — THIS process's own launch deps, read through the accessor the program API
//                             already exports (one definition of the key list, never a second copy).
//   * `prepareLaneWorkspace`— the worktree cutter the local path uses.
//   * `launchLaneSession`   — the launcher the local path uses.
//
// THE LIFECYCLE PAIR: `laneResumeCore`, `closeLaneSession`, `closeLaneRuntime` and
// `clearLaneMarker` — the box's own resume/close primitives, resolved HERE for the same two reasons as
// the launch seams: `lib/program/peer-handlers-lane-control.js` must not require `lane-close.js` /
// `lane-resume-core.js` itself (tools/test-reach-lint.js `hubFilesOver25Pct`), and the readers that build
// the resume core live on the server state, not in `lib/program/**`. Every one is the SAME function the
// EM door and the watchdog step run, so a remote `resume`/`end` cannot drift from a local one.
//
// Every read here is lazy (a call, not a module-load side effect) where it touches process state, so
// requiring this module is free; the two seams it *does* resolve eagerly are pure function values from
// leaf modules (`lane-workspace` / `lane-launch`) that the local create path already loads.

/**
 * Build the program peer handlers' deps from this process's own server state.
 *
 * @param {object} input
 * @param {object} input.S             the server state (`server/state.js`) — `serverConfig`, `dbModule`,
 *                                     `getSession`, `hubBridge`
 * @param {object} input.path          the `node:path` module (injected so the caller keeps its own import)
 * @param {object} input.runCtm        `server/parts/06-run-ctm.js` — its `_runWorktreeWorkerOp` reads the
 *                                     project rows off a worker so the directory scan never blocks the loop
 * @param {object} input.recentSession `server/parts/16-recent-session.js` — its `readClaudeProjectEntries`
 *                                     is THE reader of `~/.claude/projects` (one implementation)
 * @returns {{listProjects: Function, laneLaunchDeps: Function, prepareLaneWorkspace: Function, launchLaneSession: Function, laneResumeCore: Function, closeLaneSession: Function, closeLaneRuntime: Function, clearLaneMarker: Function}}
 */
function buildLanePeerDeps({ S, path, runCtm, recentSession }) {
  // The ONE resume primitive, built over THIS process's own readers — the same three the
  // watchdog's survival step (lib/program/watchdog-wiring-deps.js#createSurvivalStep) wires for the system
  // actor, plus the DETAILED wake the EM door prefers (so a quarantined session answers `resume_blocked`
  // rather than a bare `false`). `boardLaneLiveness` is the block-aware classifier the board and the
  // resume door already share (lib/api/programs/parts/04-board-deps.js) — reached at server scope, which
  // is allowed to hold both `lib/api/**` and `lib/program/**` (see the header).
  const recordLifecycle = require('./parts/26-record-lifecycle');
  const { createLaneResumeCore } = require('../lib/program/lane-resume-core');
  const { boardLaneLiveness } = require('../lib/api/programs/parts/04-board-deps');
  const resumeLaneCore = createLaneResumeCore({
    laneLiveness: boardLaneLiveness,
    wakeSessionDetailed: (id, opts) => recordLifecycle._wakeLifecycleSessionDetailed(id, opts),
    wakeSession: (id, opts) => (typeof S.wakeLifecycleSession === 'function' ? S.wakeLifecycleSession(id, opts) : Promise.resolve(false)),
    // S.resumeLaneRuntime / S.closeLaneRuntime are published by server/init/14.js, a LATER split step than
    // the one that calls this factory (init/13), so both are read through a thunk at call time; unwired is
    // the same typed refusal the survival step's own fallbacks give, never a silent success.
    resumeLaneRuntime: (args) => (S && typeof S.resumeLaneRuntime === 'function'
      ? S.resumeLaneRuntime(args)
      : Promise.resolve({ ok: false, code: 'resume_launch_failed', message: 'no lane runtime on this box' })),
    relaunchDeadLead: (id) => (S && typeof S.relaunchDeadLead === 'function'
      ? S.relaunchDeadLead(id)
      : Promise.resolve({ ok: false, code: 'resume_launch_failed', message: 'no dead-lead relauncher on this box' })),
  });

  return {
    // The probe and the launch handler both ask THIS box whether it holds the lane's repo by
    // matching the home's `repo_remote_key` against this box's project rows — the SAME rows
    // `GET /api/projects` returns, keyed through `attachGitRemoteKeys`. Unwired, `deps.listProjects`
    // defaults to `[]` and every remote repo reads as missing.
    listProjects: async () => {
      const dir = path.join(S.serverConfig.HOME, '.claude', 'projects');
      // The shared single-flight reader (lib/project-rows-flight.js): a probe never issues its own
      // full ~/.claude/projects decode on the worktree worker. Its row objects are shared, so copy
      // them before attachGitRemoteKeys stamps a key on each.
      const { rows } = await recentSession.getProjectRowsFlight().projectRows(dir);
      return require('../git-utils').attachGitRemoteKeys(rows.map((row) => ({ ...row })));
    },
    // The box launches the lead with THIS process's own launch deps, through the accessor its
    // program API already exports. Read at SERVER scope on purpose (see the header): lib/program/* may not
    // require lib/api/programs back.
    laneLaunchDeps: () => require('../lib/api/programs/parts/02-handle-post').laneLaunchDeps(),
    // The two heavy seams, resolved to the LOCAL create path's own implementations — the
    // box must cut and launch exactly as the local path does, never through a second copy.
    prepareLaneWorkspace: require('../lib/program/lane-workspace').prepareLaneWorkspace,
    launchLaneSession: require('../lib/program/lane-launch').launchLaneSession,
    // The box's lifecycle primitive `program.lane_control` runs — the SAME
    // `createLaneResumeCore(...).resumeLaneCore` body `program_lane_resume` and the watchdog's lane-resume
    // step call, so a remote resume behaves exactly like a local one.
    laneResumeCore: (lane, opts) => resumeLaneCore.resumeLaneCore(lane, opts),
    // `end`: the same closer the EM door uses, plus the runtime it takes (published late, so thunked)
    // and the marker clear the local end path runs in the lane's own worktree.
    closeLaneSession: require('../lib/program/lane-close').closeLaneSession,
    closeLaneRuntime: (sessionId, opts) => (S && typeof S.closeLaneRuntime === 'function'
      ? S.closeLaneRuntime(sessionId, opts)
      : { state: 'failed', code: 'close_unavailable' }),
    clearLaneMarker: (args, deps) => require('../lib/program/lane-marker').clearLaneMarker(args, deps),
  };
}

module.exports = { buildLanePeerDeps };
