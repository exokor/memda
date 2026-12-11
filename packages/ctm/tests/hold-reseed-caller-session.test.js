'use strict';

// @test-inputs: ../lib/program/hold-reseed.js ../lib/program/hold-propagate.js ../lib/program/publication-hold-wiring.js ../lib/api/program-publication-hold.js ../lib/landing/publication-hold-ledger.js

// F2 (queue-starvation): the hold FORWARD must name a real session of THIS box, or the hub refuses
// it (`caller_session_not_on_machine` — "session (none) is not mirrored from machine <box>") and no
// entry reaches the integrator. `reseedProgram` /
// `createHoldReseedStep` therefore pass the program's EM session (`programs.em_ctm_session_id`, carried by
// `activePrograms`' SELECT) as `propagateDeps.callerSessionId`, unless the caller injected its own.
//
// Tier: unit. A fake core handle, a real temp checkout and injected `readRole`/`propagate` seams — no
// sqlite, no git, no child process.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe } = require('node:test');

const {
  createHoldReseedStep, reseedProgram, startHoldReseedLoop, RELEASE_REFRESH_INTERVAL_MS, BOOT_RESEED_DELAY_MS, BOOT_RESEED_RETRY_MS,
} = require('../lib/program/hold-reseed');
const { buildHoldReseedStep } = require('../lib/program/publication-hold-wiring');
const holdRoute = require('../lib/api/program-publication-hold');

const PROGRAM = 'prg_0123456789abcdef';
const EM_SESSION = 'sess-em-1';
const TEMP_DIRS = [];

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** A main-checkout worktree (its `.git` a real dir) so `resolveLandingRoot` yields `<dir>/.git/landing`. */
function worktree() {
  const dir = tempDir('ctm-reseed-session-');
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

/** A LINKED worktree of `common` (its `.git` a `gitdir:` pointer, its git dir carrying a `commondir`
 *  file), so it resolves to the SAME landing root as `common` — the ended lane and the live lane of one
 *  program share a root (queue-starvation). */
function linkedWorktree(common, name) {
  const dir = tempDir(`ctm-reseed-wt-${name}-`);
  const gitDir = path.join(common, '.git', 'worktrees', name);
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
  return dir;
}

/** A core handle answering exactly the reads `hold-reseed` makes, carrying `em_ctm_session_id`. */
function coreDb(programs, lanes) {
  return {
    prepare(sql) {
      if (/FROM programs WHERE state = 'active'/.test(sql)) return { all: () => programs };
      if (/publication_hold_json FROM programs/.test(sql)) {
        return { get: (id) => programs.find((row) => String(row.id) === String(id)) || null };
      }
      if (/FROM program_lanes/.test(sql)) {
        return { all: (id) => lanes.filter((row) => String(row.program_id) === String(id)) };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

function programRow(emSession) {
  const row = { id: PROGRAM, publication_hold_json: null };
  if (emSession !== undefined) row.em_ctm_session_id = emSession;
  return row;
}

function gitLane(worktreePath, { ticketId = 'lane_r1', ended = false } = {}) {
  const lane = {
    ticket_id: ticketId,
    program_id: PROGRAM,
    placement_json: JSON.stringify({ workspace: { kind: 'git', path: worktreePath, branch: 'lane-r' } }),
  };
  // A lane row's `ended` column: non-null exactly when the lane has ENDED (store-read.js#toLaneRow).
  if (ended) lane.ended_json = JSON.stringify({ at: '2026-12-01T00:00:00.000Z', outcome: 'closed' });
  return lane;
}

/** A `propagate` seam recording every `(request, deps)` and answering `{sent:true, failures:[]}`. */
function recordingPropagate() {
  const calls = [];
  const propagate = async (request, deps) => { calls.push({ request, deps }); return { sent: true, failures: [] }; };
  return { calls, propagate };
}

describe('F2 the hold forward names the program EM session as callerSessionId', () => {
  test('reseedProgram forwards with the program\'s em_ctm_session_id when the caller injects none', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const { calls, propagate } = recordingPropagate();
    const out = await reseedProgram(db, programRow(EM_SESSION), {
      readRole: async () => ({ role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true }),
      propagate,
    });
    assert.deepEqual(out.sent, [wt]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deps.callerSessionId, EM_SESSION, 'a real session, so the hub can mirror it');
  });

  test('an injected callerSessionId WINS over the program row', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const { calls, propagate } = recordingPropagate();
    await reseedProgram(db, programRow(EM_SESSION), {
      readRole: async () => ({ role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true }),
      propagate,
      propagateDeps: { callerSessionId: 'sess-injected' },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deps.callerSessionId, 'sess-injected');
  });

  test('a program with no EM session forwards with callerSessionId undefined (an honest "none")', async () => {
    const wt = worktree();
    const db = coreDb([programRow('')], [gitLane(wt)]);
    const { calls, propagate } = recordingPropagate();
    await reseedProgram(db, programRow(''), {
      readRole: async () => ({ role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true }),
      propagate,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deps.callerSessionId, undefined);
  });

  test('the tick passes the EM session the `activePrograms` SELECT carries', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const { calls, propagate } = recordingPropagate();
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    const step = createHoldReseedStep({
      db, now: () => clock, env: {}, intervalMs: 60_000,
      readRole: async () => ({ role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true }),
      propagate,
    });
    const summary = await step.tickOnce();
    assert.equal(summary.sent, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deps.callerSessionId, EM_SESSION);
  });

  test('the hold ROUTE names the program EM session the same way (its own test lives here: the route\'s integration file is at its size cap)', async () => {
    // `mirrorHoldToLanes` is the route half of F2: it reuses the program row it already loaded rather
    // than a second read, and hands `propagateHold` the same `callerSessionId`. The real hub rig is
    // exercised in tests-integration/landing-fix-request-git-probe.test.js; this is its unit seam.
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const sent = [];
    const callBridge = async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 1 } }; };
    const roleChild = { execFile: (file, argv, options, callback) => callback(null, `${JSON.stringify({ contract: 2, ok: true, role: 'mirror', integrator: 'bx-home-1', integratorConfigured: true, boxId: 'bx-mirror-1', repair: null, ahead: 0, behind: 0, target: 'main' })}\n`, '') };
    const machineGit = async (cwd, args) => (Array.isArray(args) && args.some((arg) => String(arg).includes('integratorMachine')) ? 'ctm-integrator-1' : '');

    holdRoute.configure({ propagateDeps: { execFile: roleChild.execFile, git: machineGit, integratorRepo: '/tmp/integrator-tools', callBridge } });
    const program = { id: PROGRAM, emCtmSessionId: EM_SESSION };
    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, program);
    assert.deepEqual(out.integratorAcked, [wt], 'the integrator acknowledged');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].callerSessionId, EM_SESSION, 'the program row EM session, not (none)');
    assert.equal(sent[0].machine, 'ctm-integrator-1', 'F1: the resolvable pool member');

    // An injected callerSessionId still wins.
    sent.length = 0;
    holdRoute.configure({ propagateDeps: { execFile: roleChild.execFile, git: machineGit, integratorRepo: '/tmp/integrator-tools', callBridge, callerSessionId: 'sess-injected' } });
    await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, program);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].callerSessionId, 'sess-injected');
  });
});

// --- queue-starvation: an ENDED lane must not own a shared root's forward ---------------------
//
// A program's ended lane and its live lane can share ONE landing root (a linked worktree's `commondir`
// resolves both to `<common>/.git/landing`). `listLanes` orders by `created_at`, so the ENDED lane —
// created first — was the root's representative; its stale worktree answered `role:'integrator'` with
// `integrator:null`, and `propagateHold` read that as "this box integrates" and skipped, so the release
// never reached the integrator with NOTHING warned. The fix: a live lane is preferred, an ENDED lane is
// the fallback (a lane can end while its job is still queued), and a role that reports `configured:false`
// is never trusted as "the integrator".

describe('queue-starvation the reseed prefers a LIVE lane and falls back to an ended one', () => {
  test('an ended lane created first on the shared root does not become the send target', async () => {
    const common = worktree(); // main checkout -> root <common>/.git/landing
    const live = linkedWorktree(common, 'live'); // linked worktree -> the SAME root
    const root = path.join(common, '.git', 'landing');
    const lanes = [
      gitLane(common, { ticketId: 'lane_ended', ended: true }), // created FIRST, but ended
      gitLane(live, { ticketId: 'lane_live' }),
    ];
    const db = coreDb([programRow(EM_SESSION)], lanes);
    const { calls, propagate } = recordingPropagate();
    const roleReads = [];
    const readRole = async (worktreePath) => {
      roleReads.push(worktreePath);
      return worktreePath === live
        ? { role: 'mirror', integrator: 'bx-000002', boxId: 'bx-000001', configured: true }
        : { role: 'integrator', integrator: null, boxId: 'bx-000001', configured: false };
    };
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.written, [root], 'the shared root is still seeded exactly once');
    assert.deepEqual(out.sent, [live], 'the forward used the LIVE worktree, not the ended lane\'s');
    assert.deepEqual(roleReads, [live], 'the ended lane\'s stale worktree is never even read for a role');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.repo, live);
    assert.equal(calls[0].request.role.configured, true);
  });

  test('a role reporting configured:false is a role_unconfigured sendFailure, not a silent skip', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const { calls, propagate } = recordingPropagate();
    const readRole = async () => ({ role: 'integrator', integrator: null, boxId: 'bx-000001', configured: false });
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.sent, [], 'nothing is forwarded from a role that cannot name an integrator');
    assert.equal(calls.length, 0, 'propagate is never reached — no silent `skipped: integrator`');
    assert.equal(out.sendFailures.length, 1);
    assert.equal(out.sendFailures[0].code, 'role_unconfigured');
    assert.equal(out.sendFailures[0].repo, wt, 'the line names the worktree that could not say its role');
  });

  test('the tick WARNS about role_unconfigured, so the dead path is visible', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const warns = [];
    let clock = Date.parse('2026-12-06T00:00:00.000Z');
    let forwarded = 0;
    const step = createHoldReseedStep({
      db, now: () => clock, env: {}, intervalMs: 1, warn: (line) => warns.push(line),
      readRole: async () => ({ role: 'integrator', integrator: null, boxId: 'bx-000001', configured: false }),
      propagate: async () => { forwarded += 1; return { sent: true, failures: [] }; },
    });
    const out = await step.tickOnce();
    assert.equal(out.send_failures, 1);
    assert.equal(forwarded, 0);
    assert.equal(warns.length, 1, 'the unconfigured role is reported, not dropped');
    assert.match(warns[0], /role_unconfigured/);
    assert.ok(warns[0].includes(wt), 'the line names the worktree');
  });

  test('a configured:false live lane is passed over for the NEXT live lane on the same root', async () => {
    const common = worktree();
    const first = linkedWorktree(common, 'unconfigured');
    const second = linkedWorktree(common, 'configured');
    const lanes = [gitLane(first, { ticketId: 'lane_a' }), gitLane(second, { ticketId: 'lane_b' })];
    const db = coreDb([programRow(EM_SESSION)], lanes);
    const { calls, propagate } = recordingPropagate();
    const readRole = async (worktreePath) => (worktreePath === second
      ? { role: 'mirror', integrator: 'bx-000002', boxId: 'bx-000001', configured: true }
      : { role: 'integrator', integrator: null, boxId: 'bx-000001', configured: false });
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.sent, [second], 'the next live lane with a configured role is the target');
    assert.deepEqual(out.sendFailures, []);
    assert.equal(calls[0].request.repo, second);
  });

  test('a root whose lanes have ALL ended forwards through the ended lane when its role is trusted', async () => {
    // A lane can END while the job it forwarded is still queued on the integrator, and clearing that
    // queue depends on the hold still reaching the integrator — so an ended lane with a TRUSTED role is a
    // valid forward target, never a silent skip.
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt, { ended: true })]);
    const { calls, propagate } = recordingPropagate();
    const readRole = async () => ({ role: 'mirror', integrator: 'bx-000002', boxId: 'bx-000001', configured: true });
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.sent, [wt], 'the ended lane with a trusted role is the forward target');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.repo, wt);
    assert.equal(out.written.length, 1, 'the local write still happens');
  });

  test('a root whose lanes have ALL ended and answer configured:false is a role_unconfigured sendFailure', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt, { ended: true })]);
    const { calls, propagate } = recordingPropagate();
    const readRole = async () => ({ role: 'integrator', integrator: null, boxId: 'bx-000001', configured: false });
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.sent, [], 'nothing is forwarded from a role that cannot name an integrator');
    assert.equal(calls.length, 0, 'no silent `skipped: integrator`');
    assert.equal(out.sendFailures.length, 1);
    assert.equal(out.sendFailures[0].code, 'role_unconfigured');
    assert.equal(out.sendFailures[0].repo, wt, 'the failure names the ended worktree that could not say its role');
    assert.equal(out.written.length, 1, 'the local write still happens (unchanged behaviour)');
  });

  test('a live lane is preferred over an ended one on the SAME root; ended roots still forward', async () => {
    const endedRoot = worktree();
    const liveRoot = worktree();
    const lanes = [
      gitLane(endedRoot, { ticketId: 'lane_ended', ended: true }),
      gitLane(liveRoot, { ticketId: 'lane_live' }),
    ];
    const db = coreDb([programRow(EM_SESSION)], lanes);
    const { calls, propagate } = recordingPropagate();
    const readRole = async () => ({ role: 'mirror', integrator: 'bx-000002', boxId: 'bx-000001', configured: true });
    const out = await reseedProgram(db, programRow(EM_SESSION), { readRole, propagate });
    assert.deepEqual(out.written.sort(), [path.join(endedRoot, '.git', 'landing'), path.join(liveRoot, '.git', 'landing')].sort());
    assert.deepEqual(out.sent.sort(), [endedRoot, liveRoot].sort(), 'both roots forward — the ended root through its ended lane');
  });
});

// --- queue-starvation: the hold ROUTE has the SAME per-root rule ------------------------------
//
// `mirrorHoldToLanes` (POST /api/programs/:id/publication-hold) grouped lanes by root but took the
// FIRST lane of the root as its send target — an ENDED lane created first shares the root and its stale
// worktree answers `role:'integrator'` with `integrator:null`/`configured:false`, so `propagateHold`
// answered `state:'local'`/`acked:true` and the release was reported EFFECTIVE at an integrator that
// never received it. The route now reuses the reseed tick's `groupLanesByRoot`/`representativeOf`: a live
// lane is preferred, an ended lane with a trusted role is the fallback (its queued job still needs the
// hold), and `role_unconfigured` is reported when no lane can say it integrates. The route's integration
// file is at its size cap, so this unit seam lives here.

describe('queue-starvation the hold ROUTE prefers a LIVE lane and falls back to an ended one', () => {
  /** A role child answering per-worktree, keyed by the child's `cwd` (forward-op runs it in the repo). */
  function roleChildByCwd(roleByCwd) {
    const seen = [];
    const execFile = (file, argv, options, callback) => {
      seen.push(options.cwd);
      const payload = roleByCwd[options.cwd];
      if (!payload) {
        callback(Object.assign(new Error(`unexpected cwd: ${options.cwd}`), { code: 'ENOENT' }));
        return;
      }
      callback(null, `${JSON.stringify(payload)}\n`, '');
    };
    return { execFile, seen };
  }

  /** The route's `_deps`: an injected role child and a bridge that records every send. */
  function configureRoute(execFile, sent) {
    holdRoute.configure({
      propagateDeps: {
        execFile,
        git: async () => '',
        integratorRepo: '/tmp/integrator-tools',
        callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 1 } }; },
      },
    });
  }

  const ROLE_INTEGRATOR_MIRROR = { contract: 2, ok: true, role: 'mirror', integrator: 'bx-home-1', integratorConfigured: true, boxId: 'bx-mirror-1' };
  const ROLE_UNCONFIGURED = { contract: 2, ok: true, role: 'integrator', integrator: null, integratorConfigured: false, boxId: 'bx-000001' };
  const ROW = () => ({ id: PROGRAM, emCtmSessionId: EM_SESSION });

  test('an ended lane created first on the shared root is not the send target', async () => {
    const common = worktree(); // main checkout -> root <common>/.git/landing
    const live = linkedWorktree(common, 'live'); // linked worktree -> the SAME root
    const root = path.join(common, '.git', 'landing');
    const lanes = [
      gitLane(common, { ticketId: 'lane_ended', ended: true }), // created FIRST, but ended
      gitLane(live, { ticketId: 'lane_live' }),
    ];
    const db = coreDb([programRow(EM_SESSION)], lanes);
    const sent = [];
    const { execFile, seen } = roleChildByCwd({ [live]: ROLE_INTEGRATOR_MIRROR, [common]: ROLE_UNCONFIGURED });
    configureRoute(execFile, sent);

    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, ROW());

    assert.deepEqual(out.ledgerWritten, [root], 'the shared root is still seeded exactly once');
    assert.equal(out.roots.length, 1);
    assert.equal(out.roots[0].worktree_path, live, 'the LIVE worktree is the send target');
    assert.equal(out.roots[0].role, 'mirror');
    assert.deepEqual(out.integratorAcked, [live], 'the forward went through the live lane');
    assert.deepEqual(out.integratorFailures, [], 'no silent skip and no named failure');
    assert.deepEqual(seen, [live], 'the ended lane\'s stale worktree is never even read for a role');
    assert.equal(sent.length, 1);
  });

  test('a configured:false role is a role_unconfigured integrator failure, never a silent local ack', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const sent = [];
    const { execFile } = roleChildByCwd({ [wt]: ROLE_UNCONFIGURED });
    configureRoute(execFile, sent);

    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, ROW());

    assert.deepEqual(sent, [], 'nothing is forwarded from a role that cannot name an integrator');
    assert.deepEqual(out.integratorSent, []);
    assert.deepEqual(out.integratorAcked, [], 'never a silent `local` ack');
    assert.equal(out.integratorFailures.length, 1);
    assert.equal(out.integratorFailures[0].code, 'role_unconfigured');
    assert.equal(out.integratorFailures[0].worktreePath, wt, 'the failure names the worktree that could not say its role');
    assert.equal(out.roots.length, 1);
    assert.equal(out.roots[0].integrator.state, 'failed');
    assert.equal(out.roots[0].integrator.code, 'role_unconfigured');
    // …and the EM's response body does NOT read `effective`.
    const body = holdRoute.holdResponse({ held: true }, out);
    assert.equal(body.effective, false);
    assert.equal(body.landing_roots.length, 1);
  });

  test('a configured:false live lane on one root is passed over for the NEXT live lane', async () => {
    const common = worktree();
    const first = linkedWorktree(common, 'unconfigured');
    const second = linkedWorktree(common, 'configured');
    const lanes = [gitLane(first, { ticketId: 'lane_a' }), gitLane(second, { ticketId: 'lane_b' })];
    const db = coreDb([programRow(EM_SESSION)], lanes);
    const sent = [];
    const { execFile, seen } = roleChildByCwd({ [first]: ROLE_UNCONFIGURED, [second]: ROLE_INTEGRATOR_MIRROR });
    configureRoute(execFile, sent);

    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, ROW());

    assert.equal(out.roots[0].worktree_path, second, 'the next live lane with a configured role is the target');
    assert.deepEqual(out.integratorAcked, [second]);
    assert.deepEqual(out.integratorFailures, []);
    assert.deepEqual(seen, [first, second], 'the unconfigured lane is read, then the next live one is tried');
  });

  test('a root whose lanes have ALL ended forwards through the ended lane when its role is trusted', async () => {
    // The ended lane may still own a job queued on the integrator, so its hold must still be shipped —
    // and `effective` must not read false for a program whose only local root has ended.
    const wt = worktree();
    const root = path.join(wt, '.git', 'landing');
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt, { ticketId: 'lane_ended', ended: true })]);
    const sent = [];
    const { execFile, seen } = roleChildByCwd({ [wt]: ROLE_INTEGRATOR_MIRROR });
    configureRoute(execFile, sent);

    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, ROW());

    assert.deepEqual(out.ledgerWritten, [root], 'the local ledger write still happens');
    assert.deepEqual(seen, [wt], 'the ended lane is read for its role and trusted');
    assert.equal(sent.length, 1, 'the hold IS forwarded through the ended lane');
    assert.equal(out.roots[0].worktree_path, wt);
    assert.deepEqual(out.integratorAcked, [wt], 'the ended lane’s integrator acknowledged');
    assert.deepEqual(out.integratorFailures, [], 'a trusted ended lane is not a failure');
    assert.equal(holdRoute.holdResponse({ held: true }, out).effective, true, 'a trusted ended lane is effective');
  });

  test('an ended lane answering configured:false with no live lane is a role_unconfigured failure', async () => {
    const wt = worktree();
    const root = path.join(wt, '.git', 'landing');
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt, { ticketId: 'lane_ended', ended: true })]);
    const sent = [];
    const { execFile, seen } = roleChildByCwd({ [wt]: ROLE_UNCONFIGURED });
    configureRoute(execFile, sent);

    const out = await holdRoute.mirrorHoldToLanes(db, PROGRAM, { held: true, at: null, reason: '', by_session: EM_SESSION }, ROW());

    assert.deepEqual(out.ledgerWritten, [root], 'the local ledger write still happens');
    assert.deepEqual(seen, [wt], 'the ended lane is read for its role');
    assert.deepEqual(sent, [], 'nothing is forwarded from an untrusted role');
    assert.deepEqual(out.integratorAcked, [], 'never a silent `local` ack');
    assert.equal(out.integratorFailures.length, 1);
    assert.equal(out.integratorFailures[0].code, 'role_unconfigured');
    assert.equal(out.integratorFailures[0].worktreePath, wt);
    assert.equal(out.roots[0].integrator.state, 'failed');
    assert.equal(out.roots[0].integrator.code, 'role_unconfigured');
  });
});

// The DRIVER — why the loop exists ------------------------------------------
//
// The refresh in `tickOnce` is real only if something CALLS it inside the 10 min release lease. A
// progress-ledger tick with a period (`CTM_PROGRAM_LEDGER_MS`, default 15 min, floored at 5 min)
// LONGER than the lease could not: no refresh would arrive before the lease expired. The step
// therefore carries its own `startHoldReseedLoop` (3 min); these cases pin the cadence, the
// non-overlap, the stop, the production wiring that starts it, and that a released, mirrored
// program is re-sent by the loop alone.

const MIRROR_ROLE = { role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true };

/** A deterministic `setInterval`/`clearInterval`: the test fires the beat by hand and awaits its pass. */
function fakeTimers() {
  const timers = [];
  const cleared = [];
  const setTimer = (fn, ms) => {
    const timer = { fn, ms, unrefd: false, unref() { timer.unrefd = true; } };
    timers.push(timer);
    return timer;
  };
  const clearTimer = (timer) => { cleared.push(timer); };
  return { timers, cleared, setTimer, clearTimer };
}

describe('the hold-reseed refresh loop', () => {
  test('a non-step is a no-op stop', () => {
    assert.equal(typeof startHoldReseedLoop(null), 'function');
    assert.equal(typeof startHoldReseedLoop({}), 'function');
  });

  test('schedules on RELEASE_REFRESH_INTERVAL_MS, unref\'d, and stop clears it', () => {
    const { timers, cleared, setTimer, clearTimer } = fakeTimers();
    const stop = startHoldReseedLoop({ tickOnce: async () => ({}) }, { setTimer, clearTimer });
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, RELEASE_REFRESH_INTERVAL_MS, '3 min: two full windows inside the 10 min lease');
    assert.equal(timers[0].unrefd, true, 'unref\'d: the beat never holds the process open');
    stop();
    assert.deepEqual(cleared, [timers[0]], 'stop clears the timer');
  });

  test('one pass at a time — a fire during an open pass is skipped, not stacked', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const { timers, setTimer, clearTimer } = fakeTimers();
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const stop = startHoldReseedLoop({ tickOnce: async () => { calls += 1; await gate; } }, { setTimer, clearTimer });
    const first = timers[0].fn();
    await flush();
    assert.equal(calls, 1, 'the first fire runs');
    assert.equal(timers[0].fn(), undefined, 'a fire while the pass is open returns without ticking');
    await flush();
    assert.equal(calls, 1, 'the open pass is not stacked');
    release();
    await first;
    timers[0].fn();
    await flush();
    assert.equal(calls, 2, 'after the open pass settles the next fire ticks');
    stop();
  });

  test('the loop RE-SENDS a released program inside the lease with NO other tick', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    let clock = Date.parse('2026-12-06T04:38:00.000Z');
    const { calls, propagate } = recordingPropagate();
    const step = createHoldReseedStep({ db, now: () => clock, env: {}, readRole: async () => MIRROR_ROLE, propagate });
    const { timers, setTimer, clearTimer } = fakeTimers();
    const stop = startHoldReseedLoop(step, { setTimer, clearTimer });
    assert.equal(timers[0].ms, RELEASE_REFRESH_INTERVAL_MS);
    await timers[0].fn();
    assert.equal(calls.length, 1, 'the first beat seeds and sends the released entry');
    // Advance past the per-program re-assert gate (RESEED_INTERVAL_MS, 60 s) but inside the refresh
    // window: the program runs, yet a steady release is not re-sent.
    clock += 60_001;
    await timers[0].fn();
    assert.equal(calls.length, 1, 'inside the window a steady release is not re-sent');
    clock += 180_000;
    await timers[0].fn();
    assert.equal(calls.length, 2, 'the next beat re-sends well inside the 10 min lease');
    stop();
  });

  // A restart cadence shorter than the 3 min beat leaves the interval never fired: every forwarded
  // release outlives RELEASE_LEASE_MS and the queue freezes.
  function fakeOnce() {
    const pending = [];
    const cleared = [];
    return {
      pending,
      cleared,
      setOnce: (fn, ms) => { const t = { fn, ms, unrefd: false, unref() { this.unrefd = true; } }; pending.push(t); return t; },
      clearOnce: (t) => { cleared.push(t); },
    };
  }

  test('crash-loop cadence: a boot shorter-lived than the beat still sends the release', async () => {
    const wt = worktree();
    const db = coreDb([programRow(EM_SESSION)], [gitLane(wt)]);
    const clock = Date.parse('2026-12-06T09:26:00.000Z');
    const { calls, propagate } = recordingPropagate();
    // Three boots, each living ~2 min (< RELEASE_REFRESH_INTERVAL_MS): the interval never fires in any.
    for (let boot = 0; boot < 3; boot += 1) {
      const step = createHoldReseedStep({ db, now: () => clock + boot * 120_000, env: {}, readRole: async () => MIRROR_ROLE, propagate });
      const { setTimer, clearTimer } = fakeTimers();
      const once = fakeOnce();
      const stop = startHoldReseedLoop(step, { setTimer, clearTimer, setOnce: once.setOnce, clearOnce: once.clearOnce });
      assert.equal(once.pending.length, 1, 'a boot send is scheduled');
      assert.equal(once.pending[0].ms, BOOT_RESEED_DELAY_MS);
      assert.ok(BOOT_RESEED_DELAY_MS < 120_000, 'the boot send fires well inside a 2 min crash-loop life');
      assert.equal(once.pending[0].unrefd, true);
      await once.pending[0].fn();
      assert.equal(calls.length, boot + 1, `boot ${boot + 1} sent the release without waiting for the beat`);
      stop();
    }
  });

  test('a failed boot send is retried at BOOT_RESEED_RETRY_MS, and stop cancels the retry', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const { setTimer, clearTimer } = fakeTimers();
    const once = fakeOnce();
    let ticks = 0;
    const step = { tickOnce: async () => { ticks += 1; return { send_failures: ticks < 3 ? 1 : 0 }; } };
    const stop = startHoldReseedLoop(step, { setTimer, clearTimer, setOnce: once.setOnce, clearOnce: once.clearOnce });
    once.pending[0].fn();
    await flush(); await flush();
    assert.equal(ticks, 1);
    assert.equal(once.pending.length, 2, 'a failed boot send schedules a retry');
    assert.equal(once.pending[1].ms, BOOT_RESEED_RETRY_MS);
    assert.ok(BOOT_RESEED_RETRY_MS >= 60_000, 'the retry is not swallowed by the per-program 60 s gate');
    once.pending[1].fn();
    await flush(); await flush();
    assert.equal(once.pending.length, 3, 'still failing: one more retry');
    once.pending[2].fn();
    await flush(); await flush();
    assert.equal(ticks, 3);
    assert.equal(once.pending.length, 3, 'a delivered send stops the retries; the beat takes over');
    stop();

    const again = fakeOnce();
    const stop2 = startHoldReseedLoop({ tickOnce: async () => ({}) }, { setTimer, clearTimer, setOnce: again.setOnce, clearOnce: again.clearOnce });
    stop2();
    assert.deepEqual(again.cleared, [again.pending[0]], 'stop cancels a pending boot send');
  });

  test('the production build starts the loop and exposes stop; an injected step gets none', () => {
    const { timers, cleared, setTimer, clearTimer } = fakeTimers();
    const db = coreDb([], []);
    const built = buildHoldReseedStep({ holdReseedLoop: { setTimer, clearTimer } }, { db, now: () => 0, env: {} });
    assert.equal(typeof built.tickOnce, 'function');
    assert.equal(typeof built.stop, 'function');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, RELEASE_REFRESH_INTERVAL_MS);
    built.stop();
    assert.deepEqual(cleared, [timers[0]]);

    // An injected step is returned untouched — the caller owns its cadence, so no timer is created.
    const before = timers.length;
    const mine = { tickOnce: async () => ({}) };
    assert.equal(buildHoldReseedStep({ holdReseedStep: mine }, { db, now: () => 0, env: {} }), mine);
    assert.equal(timers.length, before);
  });
});
