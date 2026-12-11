'use strict';

// Remote-lane placement: a two-machine,
// in-process harness for "a lane created on ANOTHER pool machine".
//
//   home  the EM's machine. Owns the `program_lanes` row, renders the brief, sends
//         `program.lane_launch` over the ONE pool transport and applies the receipt.
//   box   the machine the lane runs on. Cuts the worktree, launches the lane session and writes its
//         claim + launch receipt.
//
// Both machines are real modules over their OWN per-machine database (`lib/storage/program-store.js` +
// `better-sqlite3`), wired to each other by a transport stub that dispatches a program op straight into
// the other side's `registerProgramOps` registry — the SAME registry `server/init/13.js` fills
// (lib/program/peer-handlers.js#createProgramPeerHandlers). No port is opened, no socket exists, and no
// `claude`/`codex`/`gh`/`gemini` process is ever spawned: `createSession` is a spy and the CLI argv is
// only ever inspected, never run (the CTM repo rules forbid a real CLI spawn in tests).
//
// REPO LAYOUT. The placement filter compares the HOME's `repo_root` string with the
// BOX's own checkout path (`repos[]`), and the box resolves `repo_remote_key` to its OWN checkout.
// Production satisfies this because pool boxes check the repo out at the same path; in
// one process the harness realizes it with ONE real temp git repository used by BOTH machines, so the
// box's resolved path equals the home's `repo_root`. The divergent-path case is exercised explicitly in
// the test file.
//
// Reusable on purpose: `program.lane_control` and other cases add on top of these helpers.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../../lib/storage/program-store');
const { createProgramPeerHandlers } = require('../../lib/program/peer-handlers');
const { registerProgramOps } = require('../../lib/program/peer-transport');
const { machinesFor } = require('../../lib/program/lane-placement-pool');
const { isOverloaded } = require('../../lib/program/placement');
const { prepareLaneWorkspace } = require('../../lib/program/lane-workspace');
const { launchLaneSession } = require('../../lib/program/lane-launch');
// The box's lifecycle primitives — the REAL ones, so a `program.lane_control` resume/end
// exercises the same core the EM door and the watchdog step run. Only their OUTERMOST readers are fakes
// (`resumeLaneRuntime`, `closeLaneRuntime`, the marker writer), exactly as `createSession` is.
const { createLaneResumeCore } = require('../../lib/program/lane-resume-core');
const { closeLaneSession } = require('../../lib/program/lane-close');
const { clearLaneMarker } = require('../../lib/program/lane-marker');
const { laneLiveness } = require('../../lib/program/lane-liveness');
const { normalizeGitRemote, resolveMainBranch, gitRemoteKey } = require('../../git-utils');
const { makeRepoTracker, gitIn } = require('../../tests/helpers/git-repo-fixture');

const HOME_ID = 'ctm-home-1234';
const BOX_ID = 'ctm-box-5678';
const EM = 'sess-em';
const AT = '2026-12-07T00:00:00.000Z';
const AT_MS = Date.parse(AT);
const DEFAULT_HARNESS = 'claude-code';
const DEFAULT_REMOTE_URL = 'https://github.com/example/prog-one.git';

/** A placement-shaped machine row (the shape `lib/program/placement.js` reads). */
function machineRow(overrides = {}) {
  return {
    id: '',
    instanceId: HOME_ID,
    name: 'home',
    healthy: true,
    harnesses: {
      'claude-code': { installed: true, authed: true },
      'codex-cli': { installed: true, authed: true },
    },
    repos: [],
    sample: { cores: 10, load1: 0.3, memTotalBytes: 100, memUsedBytes: 30, tasks: { running: 0 } },
    testSlots: { capacity: 15, free: 10 },
    ...overrides,
  };
}

/** The landing block a REMOTE machine needs (`landingFilterReason`): `integrator`, or a pool mirror. */
function landingRow(machineId) {
  return { role: 'integrator', transport: 'pool', integratorMachine: machineId };
}

/** The row a BOX answers probes with. `repos` is its OWN checkout path — the home's `repo_root`. */
function boxRow({ repo, overrides = {} } = {}) {
  return machineRow({
    id: BOX_ID,
    instanceId: BOX_ID,
    name: 'box',
    remote: true,
    repos: repo ? [repo] : [],
    sample: { cores: 16, load1: 1, memTotalBytes: 100, memUsedBytes: 20, tasks: { running: 0 } },
    testSlots: { capacity: 15, free: 12 },
    landing: landingRow(BOX_ID),
    ...overrides,
  });
}

/** The staffing row `resolveLaneHarness`/`recommendLaneModel` read; one claude-code default. */
function staffingRow(overrides = {}) {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
    ...overrides,
  };
}

/**
 * `git worktree add -b <branch> <repoRoot>/.claude/worktrees/<flattened> HEAD` — production's
 * `createWorktree` seam (`server/init/14.js` -> `runCtm._runWorktreeWorkerOp('createWorktree', …)` ->
 * `server/git-utils/part-01.js#createWorktree`), reduced to the one behaviour a lane create needs: a NEW
 * branch `<branch>` checked out in its own worktree. The spawns live in this helper, never in a
 * `tests/**.test.js` file (tools/tier-placement-lint.js).
 */
function realCreateWorktree(spies) {
  return function createWorktree({ repoRoot, name, branch }) {
    const wanted = String(branch || name);
    const target = path.join(repoRoot, '.claude', 'worktrees', wanted.replace(/[^\w.-]+/g, '-'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    gitIn(repoRoot)('worktree', 'add', '-b', wanted, target, 'HEAD');
    if (spies) spies.worktrees.push({ repoRoot, branch: wanted, path: target });
    return { path: target, branch: wanted };
  };
}

/**
 * One in-process machine: its own store, its own peer-handler registry and a settable fact row.
 *
 * @param {{id:string, name:string, repo:string, launchSpies:object, factsRef:{value:object|Function,
 *   remoteUrl:string, sendRef?:{fn:Function|null}}} options
 */
function makeMachine({ id, name, repo, launchSpies, factsRef, clock }) {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);

  // THIS machine's pending lane-approval registry. Production is ONE machine per process, so
  // lib/program/lane-approvals.js's own module map is that machine's; in one process the harness hands
  // each machine its own `{byId, byTicket}` so the box's pending row (its ask site's `deliver`) and the
  // home's (the answer that reaches back over `program.lane_control`) never clobber each other.
  const approvals = { byId: new Map(), byTicket: new Map() };

  // (dialog half): THIS machine's pending lane-DIALOG registry, for the same one-machine-per-
  // process reason as `approvals` above. The box registers a pending row when it forwards a dialog raise
  // home, and the home's `program.lane_control dialog_answer` runs that row's own `resolve` on the box.
  const dialogs = { byId: new Map(), byTicket: new Map() };

  // (dialog half): the HOME's owner-question producer — the seam `installLaneEventRouter(S)`'s
  // `openOwnerQuestion` reads in production. A recording stand-in, so a case can prove the home opened
  // EXACTLY one question (and read the composed text) without standing up the real owner-questions store.
  const ownerQuestions = { opened: [] };

  // The seams the home's INTERNAL raise writes and answers through — the same bundle
  // `installLaneEventRouter(S)` publishes in production, bound here to THIS machine's store and the
  // shared transport (late-bound, since `send` is built after both machines exist).
  const seams = {
    approvals,
    dialogs,
    openOwnerQuestion: (args) => {
      ownerQuestions.opened.push(args);
      return Promise.resolve({ ok: true, question_id: `oq-${ownerQuestions.opened.length}`, reused: false });
    },
    db: () => db,
    mutate: (op, args) => mutate(op, args),
    sendToMachine: (req) => {
      const send = factsRef.sendRef && factsRef.sendRef.fn;
      return send ? send(req) : Promise.resolve({ ok: false, code: 'bridge_not_wired' });
    },
    selfInstanceId: () => id,
  };

  // The machine's `program.call` runner. Production wires this to the REAL home route runner
  // (lib/api/programs.js#dispatchInternal); the harness's default stub answers `route_unknown` for every
  // call, which is what the approval/dialog cases (which return before the runner) need. A case that
  // wants the real home route to run points this at the api module — the holder is read
  // at CALL time, so the assignment can happen after the peer handlers exist.
  const dispatchRef = { fn: null };

  // This machine's lifecycle surface, in ONE object a case can read.
  //   sessions    the machine's OWN runtime session map — a lane reads `absent` until something puts a
  //               session in it (the box resumes into it, or a case seeds one).
  //   resumes     one entry per `laneResumeCore` call, with its lane stub and opts (the actor).
  //   relaunches  the `resumeLaneRuntime` args — what the core asked the runtime to relaunch.
  //   closes      the session ids the machine's `closeLaneRuntime` was asked to close.
  //   markers     the worktree paths the machine cleared a lane marker in.
  const lifecycle = {
    sessions: new Map(),
    resumes: [],
    relaunches: [],
    closes: [],
    markers: [],
    putSession(sessionId, patch = {}) {
      lifecycle.sessions.set(String(sessionId), { id: String(sessionId), ...patch });
    },
  };
  // The box's resume primitive is the REAL core, over this machine's own session map. Its three
  // readers are the harness's spies; nothing here spawns a process (rules: no real CLI in tests).
  const resumeCore = createLaneResumeCore({
    laneLiveness: (sessionId) => laneLiveness(lifecycle.sessions.get(String(sessionId)) || null),
    wakeSession: async (sessionId) => {
      lifecycle.putSession(sessionId);
      return true;
    },
    resumeLaneRuntime: async (args) => {
      lifecycle.relaunches.push(args);
      // The OUTERMOST reader is the shared `createSession` spy, exactly as a launch is — the relaunch is
      // recorded and its argv inspected, never run.
      await launchSpies.createSession({ id: String(args.ctmSessionId), args: ['--resume'], cwd: repo || '' });
      lifecycle.putSession(args.ctmSessionId);
      return { ok: true, id: String(args.ctmSessionId) };
    },
    relaunchDeadLead: async () => ({ ok: false, code: 'resume_launch_failed', message: 'no dead-lead relauncher in the harness' }),
  });

  // The probe/launch fact builder seam: the box answers with ITS OWN row (repos = its checkout), and
  // `factsRef.value` lets a case swap the row (an empty `repos` for the `repo_missing` refusal) or hand
  // in a function that drifts between the probe and the launch.
  const factsFor = async (query = {}) => {
    if (typeof factsRef.value === 'function') return factsRef.value(query);
    return { ...factsRef.value };
  };

  const createWorktree = realCreateWorktree(launchSpies);

  // The launch deps BOTH paths hand the SAME launcher/workspace modules — the box's own set and
  // the home's local path are the same object, exactly as `02-handle-post.js#laneLaunchDeps` is one.
  const launchDeps = {
    createSession: launchSpies.createSession,
    recordBriefSubmission: launchSpies.recordBriefSubmission,
    newSessionId: launchSpies.newSessionId,
    writeLeadRoute: async () => {},
    watchBriefDelivery: async () => {},
    createWorktree,
  };

  // The peer deps this machine's handlers close over, kept in a NAME the caller can reach: the
  // `laneLaunchDeps` seam is read at CALL time, so a case about an unwired box deletes the key rather
  // than rebuilding a handler (see the "no launch deps" probe in program-remote-lane.test.js).
  const peerDeps = {
    db,
    mutate,
    selfInstanceId: () => id,
    now: () => clock.now(),
    // The machine reads ITS OWN session map: a lane's `liveness` verdict is this box's own truth.
    getSession: (sessionId) => lifecycle.sessions.get(String(sessionId)) || null,
    // The box resolves the home's `repo_remote_key` to its OWN checkout through the same
    // `attachGitRemoteKeys` rows `GET /api/projects` returns.
    listProjects: async () => (repo ? [{ path: repo, gitRemoteKey: normalizeGitRemote(factsRef.remoteUrl) }] : []),
    laneMachineFacts: factsFor,
    laneLaunchDeps: () => launchDeps,
    prepareLaneWorkspace,
    launchLaneSession,
    closeSession: async (sessionId) => { launchSpies.closed.push(String(sessionId)); },
    resolveBaseSha: async (repoRoot, requested) => {
      // The harness's one repo holds the home's HEAD, so the box "has" the requested base verbatim.
      if (String(requested || '')) return String(requested);
      return String((await resolveMainBranch(repoRoot)) || '').trim();
    },
    // The lifecycle primitives `program.lane_control` runs. Same four the server wires in
    // `server/lane-peer-deps.js`; the core/close/marker are the REAL modules, and only the outermost I/O
    // (the runtime relaunch, the runtime close, the marker write) is a spy.
    laneResumeCore: (lane, opts) => {
      lifecycle.resumes.push({ lane, opts });
      return resumeCore.resumeLaneCore(lane, opts);
    },
    closeLaneSession,
    closeLaneRuntime: async (sessionId) => {
      lifecycle.closes.push(String(sessionId));
      lifecycle.sessions.delete(String(sessionId));
      return { state: 'closed' };
    },
    clearLaneMarker: async (args) => {
      lifecycle.markers.push(String((args && args.worktreePath) || ''));
      return { removed: true };
    },
    // This machine's pending-approval registry (see `approvals` above) and its `program.call`
    // runner — the SAME `lib/program/tl-forward.js#dispatchInternal` the server injects through
    // `server/init/13.js`. A forwarded internal raise therefore runs the REAL home-side handler with no
    // port and no socket; `dispatchApi` is a stub because the internal paths return before it — except
    // when a case points `dispatchRef.fn` at the real api runner (the report path).
    approvals,
    dialogs,
    dispatchInternal: (args) => {
      if (typeof dispatchRef.fn === 'function') return dispatchRef.fn(args);
      return require('../../lib/program/tl-forward').dispatchInternal(args, () => ({
        dispatchApi: async () => false,
        db: () => db,
        readBody: async () => ({}),
        respond: () => {},
        seams,
      }));
    },
  };

  const handlers = createProgramPeerHandlers(peerDeps);

  // The op registry `registerProgramOps` fills — one per machine, exactly like a live process's.
  const registry = new Map();
  registerProgramOps({ registerOp: (op, def) => registry.set(op, def) }, { handlers });

  return { id, name, db, store, mutate, registry, factsRef, launchDeps, createWorktree, handlers, peerDeps, lifecycle, approvals, dialogs, ownerQuestions, seams, dispatchRef };
}

/**
 * Build the two-machine world.
 *
 * @param {{remoteUrl?:string, box?:object}} [options] `box` overrides the box's probe row.
 * @returns {object} the world — `home`, `box`, `repo`, `repoRemoteKey`, `send`, `homeMachines`, …
 */
function createTwoMachineLane(options = {}) {
  const tracker = makeRepoTracker();
  const remoteUrl = String(options.remoteUrl || DEFAULT_REMOTE_URL);
  const repo = tracker.make({ remoteUrl }).dir;
  const repoRemoteKey = normalizeGitRemote(remoteUrl);

  const launchSpies = {
    create: [], records: [], closed: [], worktrees: [],
    createSession: async (msg) => { launchSpies.create.push(msg); return { id: msg.id }; },
    recordBriefSubmission: async (args) => { launchSpies.records.push(args); return { message_id: args.messageId }; },
    newSessionId: () => `sess-box-${launchSpies.create.length + 1}`,
  };

  // The transport both machines' seams read, filled in once `send` exists (below). One holder,
  // one function — a machine never has its own copy of the transport.
  const sendRef = { fn: null };

  const homeFacts = { remoteUrl, sendRef, value: machineRow({ id: '', instanceId: HOME_ID, name: 'home', repos: [repo] }) };
  const boxFacts = { remoteUrl, sendRef, value: boxRow({ repo, overrides: options.box || {} }) };

  // ONE mutable clock both machines read, so a case can prove the home does NOT wait
  // for a 15 s control deadline — the fake clock only moves when the case moves it.
  let nowMs = AT_MS;
  const clock = {
    now: () => nowMs,
    set: (ms) => { nowMs = Number(ms); },
    advance: (ms) => { nowMs += Number(ms); },
  };

  const home = makeMachine({ id: HOME_ID, name: 'home', repo, launchSpies, factsRef: homeFacts, clock });
  const box = makeMachine({ id: BOX_ID, name: 'box', repo, launchSpies, factsRef: boxFacts, clock });

  // The transport stub: one `sendToMachine` that dispatches the named op to the TARGET's own registry
  // and wraps the handler's answer exactly as `registerProgramOps`/hub-bridge deliver it. Every probe
  // and every launch rides this one function; `probeCalls`/`launchCalls` count them so a caller can
  // prove "zero probes", and `dropNextLaunchAnswer`/`failNextProbe` inject the transport's two failures.
  const probeCalls = [];
  const launchCalls = [];
  const controlCalls = [];
  // Every forwarded `program.call` (the box→home internal raise), so a case can assert the
  // path/body that crossed without reaching into either machine's store.
  const callCalls = [];
  // Every home→box `program.deliver` (the member's own delivery of a rendered lane prompt),
  // so a test can prove a `lane_message` from the EM reaches the box exactly once.
  const deliverCalls = [];
  let dropLaunchOnce = false;
  let failProbes = 0;
  let failControl = 0;
  let dropControlOnce = false;
  // A machine that is DOWN answers the transport's `machine_unreachable`, so a case
  // can prove the box buffers its report instead of losing it.
  const downMachines = new Set();
  const send = async (req) => {
    const toBox = String(req.machineInstanceId) === BOX_ID;
    const target = toBox ? box : (String(req.machineInstanceId) === HOME_ID ? home : null);
    if (downMachines.has(String(req.machineInstanceId))) {
      return { ok: false, code: 'machine_unreachable', message: 'machine is down', retryable: true };
    }
    if (req.op === 'program.call') {
      callCalls.push(req);
    }
    if (req.op === 'program.deliver') {
      deliverCalls.push(req);
    }
    if (req.op === 'program.lane_probe') {
      probeCalls.push(req);
      if (failProbes > 0) {
        failProbes -= 1;
        return { ok: false, code: 'op_failed', message: 'probe transport failure', retryable: true };
      }
    }
    if (req.op === 'program.lane_launch') {
      launchCalls.push(req);
    }
    if (req.op === 'program.lane_control') {
      controlCalls.push(req);
      // The deadline the home passed — the one place the home's 15 s promise is visible.
      if (failControl > 0) {
        failControl -= 1;
        return { ok: false, code: 'machine_unreachable', message: 'control transport timeout', retryable: true };
      }
    }
    if (!target) return { ok: false, code: 'machine_not_wired', message: 'no such machine in the harness', retryable: false };
    const def = target.registry.get(req.op);
    if (!def) return { ok: false, code: 'op_not_ready', message: 'op not registered', retryable: false };
    // The caller frame the hub attests: the ORIGIN machine id and the caller session, never the target's.
    const callCtx = {
      machineInstanceId: toBox ? HOME_ID : BOX_ID,
      callerSessionId: String(req.callerSessionId || EM),
      op: req.op,
      tier: 'none',
      now: clock.now(),
    };
    try {
      const result = await def.run(req.args === undefined ? {} : req.args, callCtx);
      // A LOST ACK is not a lost launch. The box has already done the work — the
      // answer is what the transport dropped, so the drop happens AFTER the dispatch, exactly as a real
      // severed connection leaves the box launched and the home in the dark.
      if (req.op === 'program.lane_launch' && dropLaunchOnce) {
        dropLaunchOnce = false;
        return { ok: false, code: 'machine_unreachable', message: 'ack lost', retryable: true };
      }
      // The same drop for a control op: the box acted, the home never heard (a lost answer).
      if (req.op === 'program.lane_control' && dropControlOnce) {
        dropControlOnce = false;
        return { ok: false, code: 'machine_unreachable', message: 'control ack lost', retryable: true };
      }
      return { ok: true, result: result === undefined ? null : result };
    } catch (error) {
      return {
        ok: false,
        code: String((error && (error.code || error.detail)) || 'op_failed'),
        message: String((error && error.message) || error),
        retryable: false,
      };
    }
  };

  // Both machines' seams read the ONE transport from here (see `sendRef` above).
  sendRef.fn = send;

  /** The home's `machines` function — the SAME composition `lib/program/lane-placement-wiring.js` builds. */
  async function homeMachines({ requested = '', localOverloaded = null, harness = DEFAULT_HARNESS, callerSessionId = EM } = {}) {
    const local = { ...homeFacts.value };
    const boxes = [{ instanceId: BOX_ID, name: boxFacts.value.name || 'box' }];
    return machinesFor({
      local,
      requested,
      localOverloaded: localOverloaded === null ? isOverloaded(local) : localOverloaded,
      candidates: boxes,
      programId: 'prog-harness',
      harness,
      repoRemoteKey,
      homePluginsHash: '',
      callerSessionId,
    }, { sendToMachine: send, callerSessionId });
  }

  /**
   * The three SERVER-scope seams the home's remote create takes from `ctx.deps` — exactly the
   * values `lib/program/lane-placement-wiring.js#buildRemoteLaneDeps(S)` supplies in production (the
   * transport, the home HEAD reader, the remote-key reader). The test's `laneDeps` spreads this object,
   * the way `server/init/14.js` spreads the production one into the programs `configure({...})` call, so a
   * case about a half-wired hub deletes a key here rather than rebuilding the deps.
   */
  const homeSeams = {
    sendToMachine: send,
    homeHeadSha: async (root) => String(gitIn(String(root || repo))('rev-parse', 'HEAD')).trim(),
    repoRemoteKeyOf: async (root) => {
      if (!String(root || '').trim()) return '';
      try {
        const key = await gitRemoteKey(String(root));
        return typeof key === 'string' ? key : '';
      } catch {
        return ''; // expected: not a checkout / no origin -> no remote key (local-only)
      }
    },
  };

  /** Every branch a LANE worktree holds — the repo's OWN main checkout (`worktree list` entry 0) is not
   *  a lane, so it is dropped: the branch name is the only thing counted. */
  function worktreeBranches() {
    return String(gitIn(repo)('worktree', 'list', '--porcelain'))
      .split('\n\n')
      .filter((entry) => entry.trim())
      .slice(1) // entry 0 is the main checkout
      .map((entry) => (entry.split('\n').find((line) => line.startsWith('branch refs/heads/')) || ''))
      .map((line) => line.slice('branch refs/heads/'.length))
      .filter((name) => name);
  }

  /** How many worktrees hold `branch` — 1 for a correct launch, 2 for a double-cut regression. */
  function worktreesOn(branch) {
    return worktreeBranches().filter((name) => name === branch).length;
  }

  /** The repo's own HEAD — the `base_sha` the home sends and the box's receipt records. */
  function headSha() {
    return gitIn(repo)('rev-parse', 'HEAD').trim();
  }

  return {
    repo, repoRemoteKey, home, box, send, launchSpies, homeMachines, homeSeams,
    probeCalls, launchCalls, controlCalls, callCalls, deliverCalls, worktreeBranches, worktreesOn, headSha,
    HOME_ID, BOX_ID, EM, AT, AT_MS,
    homeFacts, boxFacts,
    /** The two machines' own seams (`{approvals, db, mutate, sendToMachine, selfInstanceId}`). */
    seams: { home: home.seams, box: box.seams },
    /** The two machines' pending-approval registries (never shared — see `makeMachine`). */
    approvals: { home: home.approvals, box: box.approvals },
    /** (dialog half): the two machines' pending-dialog registries (never shared). */
    dialogs: { home: home.dialogs, box: box.dialogs },
    /** (dialog half): each machine's owner-question producer seam — `opened` records every open. */
    ownerQuestions: { home: home.ownerQuestions, box: box.ownerQuestions },
    /** The two machines' lifecycle surfaces (`sessions`, `resumes`, `relaunches`, `closes`, `markers`). */
    lifecycle: { home: home.lifecycle, box: box.lifecycle },
    /** The ONE fake clock both machines read — `now()` never moves unless a case moves it. */
    now: () => clock.now(),
    setNow: (ms) => clock.set(ms),
    advanceClock: (ms) => clock.advance(ms),
    /** Drop the next launch answer (a lost ack), once. */
    dropNextLaunchAnswer() { dropLaunchOnce = true; },
    /** Make the next probe fail at the TRANSPORT (a box that never answered). */
    failNextProbe(code = 'op_failed') { void code; failProbes += 1; },
    /** Make the next `program.lane_control` fail at the TRANSPORT (a box that never answered). */
    failNextControl(code = 'machine_unreachable') { void code; failControl += 1; },
    /** Drop the next `program.lane_control` ANSWER after the box acted (a lost ack). */
    dropNextControlAnswer() { dropControlOnce = true; },
    /** Turn a machine's transport reachability on/off (`machine_unreachable`). */
    setDown(instanceId, isDown = true) {
      const key = String(instanceId);
      if (isDown) downMachines.add(key); else downMachines.delete(key);
    },
    cleanup() { tracker.cleanup(); },
  };
}

module.exports = {
  createTwoMachineLane,
  machineRow,
  boxRow,
  landingRow,
  staffingRow,
  HOME_ID,
  BOX_ID,
  EM,
  AT,
  AT_MS,
  DEFAULT_HARNESS,
  DEFAULT_REMOTE_URL,
};
