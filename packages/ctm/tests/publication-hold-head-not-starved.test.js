'use strict';

// @test-inputs: ../lib/landing/publication-hold-queue.js ../lib/landing/publication-hold-ledger.js ../lib/program/hold-reseed.js ../lib/program/hold-propagate.js

// A queued POSITION-1 PROGRAM job must not be skipped indefinitely while
// later, program-less jobs keep landing. The fix is a data flow, not a runner change: the runner's
// fail-closed rule already excludes a program-stamped job with no ledger entry (`publication_hold_
// unverified`), so the mirror's reseed tick must SHIP the entry to the integrator (machine = the
// pool member, callerSessionId = the program EM session), where the receiver writes it through
// `writeHoldEntry` (the `land hold-ledger record` verb). Once the entry lands, the take draws the head.
//
// The shape here is the brief's: an integrator landing root with a program-stamped head job and a later
// program-less job, run at the `heldPassSnapshot` + reseed level (an end-to-end `land run --once` take
// is exercised in tests-integration/landing-fix-request-git-probe.test.js).
//
// Tier: unit. A fake core handle, two real temp checkouts and an injected bridge — no sqlite, no git, no
// child process, no port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe } = require('node:test');

const {
  heldPassSnapshot, heldJobIdsFromFacts, publicationHoldReason,
  PUBLICATION_HOLD_UNVERIFIED_REASON,
} = require('../lib/landing/publication-hold-queue');
const { writeHoldEntry, readHoldLedger } = require('../lib/landing/publication-hold-ledger');
const { createHoldReseedStep } = require('../lib/program/hold-reseed');
const holdPropagate = require('../lib/program/hold-propagate');

const PROGRAM = 'prg_0123456789abcdef';
const EM_SESSION = 'sess-em-1';
const POOL_MEMBER = 'ctm-integrator-1';
const AUTO_CONFIG = { publish: { remote: 'origin', branch: 'main', auto: true } };
const TEMP_DIRS = [];

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** A checkout whose `.git` is a real dir — the integrator's landing root and the mirror's lane share it. */
function checkout(prefix) {
  const dir = tempDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

/** The integrator's landing root — where the runner reads the ledger. */
function integratorRoot(mirror) {
  return path.join(mirror, '.git', 'landing');
}

/** A program-stamped job (the forwarded hand-in): no marker, a program id, POSITION 1 in the queue. */
function programJob(id, overrides = {}) {
  return { id, branch: `program-batch/${id}`, state: 'queued', submittedBy: { session: 's', pid: 1, cwd: '/nowhere' }, program: { id: PROGRAM, ticketId: '' }, ...overrides };
}

/** A later, program-LESS job — the one that kept landing during the starvation. */
function plainJob(id) {
  return { id, branch: `plain/${id}`, state: 'queued', submittedBy: { session: 's', pid: 1, cwd: '/nowhere' } };
}

/** The mirror's core handle: one active program (with its EM session) and one local git lane. */
function mirrorDb(program, worktreePath, branch) {
  return {
    prepare(sql) {
      if (/FROM programs WHERE state = 'active'/.test(sql)) return { all: () => [program] };
      if (/publication_hold_json FROM programs/.test(sql)) return { get: () => program };
      if (/FROM program_lanes/.test(sql)) {
        return { all: () => [{ ticket_id: 'lane_r1', program_id: program.id, placement_json: JSON.stringify({ workspace: { kind: 'git', path: worktreePath, branch } }) }] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

/** The F1 machine read: answer only `landing.integratorMachine`, so no real git is spawned. */
const machineGit = (value) => async (cwd, args) => (Array.isArray(args) && args.some((arg) => String(arg).includes('integratorMachine')) ? value : '');

/** The take's deterministic draw: the first job the pass does NOT hold, in queue order. */
function firstDrawable(queue, heldIds) {
  const held = new Set(heldIds);
  return queue.find((job) => !held.has(job.id)) || null;
}

describe('a queued POSITION-1 program job is not skipped indefinitely', () => {
  test('with no ledger entry the head is excluded (fail closed); after the mirror ships, the take draws the head first', async () => {
    const mirror = checkout('ctm-starve-mirror-');
    const intRoot = integratorRoot(mirror);
    const head = programJob('job_head');
    const later = plainJob('job_later');
    const queue = [head, later];

    // (1) TODAY, BEFORE THE SHIP: the integrator has no entry for the program, so the head is held
    // `publication_hold_unverified` and only the later, program-less job is drawable.
    const before = await heldPassSnapshot(queue, { config: AUTO_CONFIG, env: {}, root: intRoot });
    assert.deepEqual(before.ids, ['job_head'], 'the program-stamped head is held, unverified');
    assert.equal(await publicationHoldReason(head, { config: AUTO_CONFIG, env: {}, root: intRoot }), PUBLICATION_HOLD_UNVERIFIED_REASON);
    assert.equal(firstDrawable(queue, before.ids).id, 'job_later', 'the later job draws first — the starvation');

    // (2) THE MIRROR SHIPS. The reseed tick runs the REAL `holdPropagate.propagateHold` with a fake
    // bridge; the fake receiver writes the integrator's ledger through `writeHoldEntry` (the exact effect
    // of `land hold-ledger record`). The machine must be the resolvable pool member; the caller
    // session must be the program's EM session.
    const program = { id: PROGRAM, publication_hold_json: null, em_ctm_session_id: EM_SESSION };
    const db = mirrorDb(program, mirror, 'lane-r');
    const seen = [];
    const callBridge = async (request) => {
      seen.push(request);
      const written = await writeHoldEntry(intRoot, request.args.programId, {
        held: request.args.held === true,
        at: request.args.at,
        reason: request.args.reason,
        by: `forward:${request.args.from}`,
        home: request.args.from,
      }, { home: request.args.from });
      return { ok: true, result: { ok: true, rev: written.rev } };
    };
    const step = createHoldReseedStep({
      db, env: {}, intervalMs: 1,
      readRole: async () => ({ role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true }),
      propagate: holdPropagate.propagateHold,
      propagateDeps: { git: machineGit(POOL_MEMBER), integratorRepo: '/tmp/integrator-tools', callBridge },
    });
    const summary = await step.tickOnce();
    assert.equal(summary.sent, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].machine, POOL_MEMBER, 'the pool member the hub can resolve, not the box id');
    assert.equal(seen[0].callerSessionId, EM_SESSION, 'the program EM session, not (none)');
    assert.equal((await readHoldLedger(intRoot)).programs[PROGRAM].by, 'forward:bx-mirror-1', 'the integrator now has the entry');

    // (3) THE NEXT TAKE draws the head FIRST.
    const after = await heldPassSnapshot(queue, { config: AUTO_CONFIG, env: {}, root: intRoot });
    assert.deepEqual(after.ids, [], 'the program head is no longer held');
    assert.equal(firstDrawable(queue, after.ids).id, 'job_head', 'the POSITION-1 head draws first — no starvation');

    // The take-time recompute agrees with a fresh read of the same ledger.
    const fresh = await readHoldLedger(intRoot);
    assert.deepEqual(heldJobIdsFromFacts(after.facts, () => fresh), []);
  });
});
