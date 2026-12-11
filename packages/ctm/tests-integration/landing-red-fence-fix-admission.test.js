'use strict';
// A RED fence does not keep a job off the target.
//
// That gap is the whole subject, and it is a READ of today's code, not a change:
//   * the take filter (`lib/landing/queue-batches.js:412-415`) reads `isHeld` (the publication hold),
//     `heldByTargetMove`/`heldByNotBefore`/`heldByTargetDirty` and the exclusion set — never
//     `fence-state.json` and never `refs/landing/validated/<target>`;
//   * `lib/landing/train.js#landTrain` is a compare-and-swap on the target ref with no fence reference;
//   * the fence gates PUBLISHING (`lib/landing/fence.js#fenceTip` / `originHalfTip`): a job can land
//     under a red fence and then have its origin publish refused with `unvalidated_tip`.
//
// So the contract these cases pin is: a job is judged by its OWN merged-tree verdict, and
// `refs/landing/validated/<target>` moves only when a VERIFIER run PASSes. A red fence is evidence about
// main, never a lock on the queue.
//
// The red fence is written through the production writer (`fence-status.js#noteFenceObservation`, the
// one writer of `fence-state.json`): `lastVerdict: 'FAIL'`, `holdReason: 'unclassified_fail'`,
// `identities: []`.
//
// The gate is a scripted fixture (`never this repository’s own suite`), pointed at by the world's
// committed `.ctm.json`, exactly as the sibling merge-first integration file does it. It keys on
// `LAND_JOB_KIND` (`lib/landing/gate.js:919` — `'verifier'` for the main verifier, `'train'` for every
// other run), so one world can script the verifier's own gate independently of any admission gate.
//
// WHICH ADMISSION PATH DECIDES "unchanged" — read before editing an assertion here
// --------------------------------------------------------------------------------
// `refs/landing/validated` is advanced in ONE place that matters: `merge-first.js#acceptCachedPass` /
// `#runVerifier` -> `advanceValidated`. The verifier takes the tip's tree and asks
// `gate.readCachedVerdict(root, tree, hash)` FIRST ("gate-once"): a tree the gate already PASSed is
// verified BY CONSTRUCTION, with no second gate run. So:
//
//   * a GATE-FIRST landing (the world's default: the helper passes `LAND_FIRST:'0'`, and an unproven job
//     is refused by merge-first with `unproven_commits`) gates the job's merged tree as `kind=train`,
//     caches that PASS, lands, and the verifier then accepts the CACHE — one gate row, `kind=train`, and
//     the fence legitimately moves. That is pinned as the complement below.
//   * a MERGE-FIRST landing (`LAND_FIRST:'1'`, the SOURCE default — the helper turns it off so legacy
//     fixtures keep gating) runs NO gate at admission, so the world's only gate run is the VERIFIER's and
//     the fence is untouched until that run decides. is written in THIS world: it is the one where
//     "the landing did not touch the ref" and "the ref moves on a verifier PASS" are both observable.
//
// What forbids is only this: that the red fence be consulted to keep the job off the target.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const queue = require('../lib/landing/queue');
const fenceStatus = require('../lib/landing/fence-status');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { writeHoldEntry } = require('../lib/landing/publication-hold-ledger');
const { publicationHoldReason, PUBLICATION_HOLD_UNVERIFIED_REASON } = require('../lib/landing/publication-hold-queue');
const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The repo-relative path of the red test the job's branch adds, spelled from the layout resolver.
const RED_FENCE_NEW = `${projectDirs().ctm}/tests/red-fence-new.test.js`;

const {
  mkTmp, mkWorld, runOk, gitEnv, seedJob, branchWith, landingDir, jobById,
  landSync, killChildren, cleanup, readSentinel,
} = createWorldRegistry();

// (`lib/landing/publication-hold-queue.js#programIdOf`): the stamp a forwarded/program job
// carries. The value is opaque here — it is only ever a ledger key.
const PROGRAM = 'prg_fence6a0000000000000000';
const TICKET = 'lane_fence6a00000000000000';
const VALIDATED_REF = 'refs/landing/validated/main';

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- the fixture gate ------------------------------------------------------------------------------

// The bookkeeping every fixture gate in this repo writes, so a case can tell WHICH run gated: one
// `gate-count` bump and one `gates.log` line per invocation.
const RECORD = [
  'count="$LAND_SENTINEL_DIR/gate-count"',
  'n=$(cat "$count" 2>/dev/null || echo 0)',
  "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
  "printf 'job=%s kind=%s train=%s base=%s tip=%s gate=%s\\n' \"$LAND_JOB\" \"$LAND_JOB_KIND\" \"$LAND_TRAIN\" \"$LAND_BASE\" \"$LAND_TIP\" \"$((n + 1))\" >> \"$LAND_SENTINEL_DIR/gates.log\"",
];

// gate: the verifier's own run FAILs with NO output at all, so `failure-identity.js#identitiesFromLog`
// finds nothing to name (`unclassified_fail` / `identities: []`). The `train`
// half is kept so the same fixture also works in the gate-first world (the complement below), where the
// job's merged tree PASSes.
const GATE_JOB_PASS_VERIFIER_BARE_FAIL = [
  ...RECORD,
  'if [ "$LAND_JOB_KIND" = verifier ]; then exit 1; fi',
  'exit 0',
];

// second half: every run PASSes, so the verifier's own run is what moves the fence.
const GATE_ALL_PASS = [...RECORD, 'exit 0'];

// gate: a FAIL whose log NAMES a test file, in the shape the identity parser reads
// (`[test-gate] >>> <phase>` + `[test-suite] FAILED (N file(s)):` + `  - <file>` + the `failing:` row).
// The named `tests/red-fence-new.test.js` is committed by the job's own branch (at the
// `packages/ctm/tests/...` path the identity key resolves to), so it is a failure the BASE does not have
// the "new red" the queue must refuse.
const GATE_NAMED_NEW_RED = [
  ...RECORD,
  "printf '[test-gate] >>> ctm-tests\\n'",
  "printf '[test-suite] FAILED (1 file(s)):\\n'",
  "printf '  - tests/red-fence-new.test.js\\n'",
  "printf '[test-gate] failing: phase=ctm-tests rc=1\\n'",
  'exit 1',
];

// --- the scratch world -----------------------------------------------------------------------------

// A scratch world whose `.ctm.json` points the landing gate at a scripted fixture. `publish` adds a
// `landing.publish` block (needs `publish.auto` for the publication hold to be consulted at all —
// `publication-hold-queue.js#isPublicationHeldJobEligible`), re-committing the policy so `world.base` is
// the tip that carries it.
function mkFenceWorld({ gateLines, publish = null } = {}) {
  const gateFile = path.join(mkTmp('landing-red-fence-gate-'), 'gate.sh');
  fs.writeFileSync(gateFile, ['#!/bin/sh', '# fixture gate — never this repository’s own suite.', ...gateLines, ''].join('\n'));
  const world = mkWorld({ gateRun: `/bin/sh ${gateFile}` });
  if (publish) {
    const file = path.join(world.repo, '.ctm.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.landing.publish = publish;
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'fixture: publish policy']);
    world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  }
  world.gateRows = () => readSentinel(world, 'gates.log').split('\n').filter(Boolean);
  world.gateRowsOfKind = (kind) => world.gateRows().filter((line) => line.includes(`kind=${kind}`));
  return world;
}

// --- readers ---------------------------------------------------------------------------------------

// A ref that may legitimately not exist, so `runOk` (which asserts status 0) cannot be used. Both
// readers take the same sanitized environment `runOk` does (`tools/git-test-env.js`, the repo's one
// rule — no leaked `GIT_*`, no system or user-global config).
function refOrNull(world, ref) {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], {
    cwd: world.repo, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8',
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function isAncestor(world, ancestor, descendant) {
  const res = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: world.repo, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8',
  });
  return res.status === 0;
}

// The production writer of `fence-state.json` (`fence-status.js#noteFenceObservation`, its one writer),
// writing a FAIL at V with nothing named. Returns the V the fence holds.
function writeRedFence(world) {
  runOk(world.repo, ['update-ref', VALIDATED_REF, world.base]);
  fenceStatus.noteFenceObservation(landingDir(world), {
    validated: world.base, tip: world.base, verdict: 'FAIL', identities: [], holdReason: 'unclassified_fail',
  });
  return world.base;
}

// The admission's own lane marker is absent from `world.repo`, so a seeded job's `submittedBy.cwd`
// (the main worktree) speaks for nothing — see the ledger/lane rules in `publication-hold-queue.js`.
function stampProgram(world, id) {
  return queue.updateJob(landingDir(world), id, { program: { id: PROGRAM, ticketId: TICKET } });
}

function redFenceOf(world) {
  return fenceStatus.readFenceState(landingDir(world));
}

// ==================================================================================================
// a red fence does not refuse a job whose own merged-tree check passes
// ==================================================================================================

describe('a red fence refuses nobody — the job lands, the validated ref does not follow it', () => {
  test('a merge-first job lands under a FAIL / unclassified_fail / [] fence and the ref stays where the fence put it', async () => {
    // `LAND_FIRST:'1'` (the SOURCE default; the helper turns it off for its legacy fixtures): the draw is
    // admitted on its own merged tree with no admission gate, so the world's gate runs are the
    // VERIFIER's alone and "the landing did not touch the ref" is observable at all.
    const world = mkFenceWorld({ gateLines: GATE_JOB_PASS_VERIFIER_BARE_FAIL });
    const validatedBefore = writeRedFence(world);
    assert.strictEqual(refOrNull(world, VALIDATED_REF), validatedBefore, 'the fixture fence is at the world base');
    const tip = branchWith(world.repo, 'fix-red-fence', 'fix-red-fence.txt', 'fix\n');
    const job = seedJob(world, { branch: 'fix-red-fence', tip });

    const ran = landSync(world, world.repo, ['run', '--once'], { LAND_FIRST: '1' });
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);

    const landed = jobById(world, job.id);
    assert.strictEqual(landed.state, 'landed', `the red fence must not refuse the fix job: ${JSON.stringify(landed)}`);
    assert.strictEqual(landed.reason, 'merge_first', 'the job was admitted on its own merged tree, with no gate deciding it');
    assert.strictEqual(landed.admission, 'merge_first');
    assert.ok(isAncestor(world, job.tip, 'main'), 'the job tip is on the target');
    assert.notStrictEqual(refOrNull(world, 'refs/heads/main'), world.base, 'the target advanced');

    // the fence moves only on a VERIFIER PASS, and the landing itself runs no gate at all — the ONE
    // gate row this world produced is the verifier's, and it FAILed. So the ref is exactly where the red
    // fence left it.
    assert.strictEqual(world.gateRowsOfKind('train').length, 0, `no admission gate ran: ${JSON.stringify(world.gateRows())}`);
    assert.strictEqual(world.gateRowsOfKind('verifier').length, 1, `the verifier ran exactly once: ${JSON.stringify(world.gateRows())}`);
    assert.strictEqual(refOrNull(world, VALIDATED_REF), validatedBefore, 'the landing must not advance the validated ref');
    const fence = redFenceOf(world);
    assert.strictEqual(fence.lastVerdict, 'FAIL', 'the fence is still red after the landing');
    assert.strictEqual(fence.holdReason, 'unclassified_fail');
    assert.deepStrictEqual(fence.identities, []);
  });

  test('…and the fence DOES advance on a verifier PASS (the "untouched until" half)', async () => {
    const world = mkFenceWorld({ gateLines: GATE_ALL_PASS });
    const validatedBefore = writeRedFence(world);
    const tip = branchWith(world.repo, 'fix-red-fence-pass', 'fix-red-fence-pass.txt', 'fix\n');
    const job = seedJob(world, { branch: 'fix-red-fence-pass', tip });

    const ran = landSync(world, world.repo, ['run', '--once'], { LAND_FIRST: '1' });
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, job.id).state, 'landed');

    const main = refOrNull(world, 'refs/heads/main');
    assert.strictEqual(refOrNull(world, VALIDATED_REF), main, 'a verifier PASS moves the fence onto the tip it gated');
    assert.notStrictEqual(refOrNull(world, VALIDATED_REF), validatedBefore);
    assert.strictEqual(redFenceOf(world).lastVerdict, 'PASS');
    assert.ok(world.gateRowsOfKind('verifier').length >= 1, `the verifier run is on the record: ${JSON.stringify(world.gateRows())}`);
  });

  test('complement: the gate-first world moves the ref because gate-once makes its gate the verifier\'s', async () => {
    // The world's default (`LAND_FIRST:'0'`): the job is unproven, so merge-first hands it to the
    // gate-first path, which gates the SAME merged tree as `kind=train`. That PASS is cached, and
    // `readCachedVerdict` then serves it to the verifier — one run, one row, no `kind=verifier` row.
    // This is why "unchanged" needs the merge-first world above: the ref is untouched by a
    // LANDING, but a gate the landing already ran for this very tree IS the verifier's verdict.
    const world = mkFenceWorld({ gateLines: GATE_JOB_PASS_VERIFIER_BARE_FAIL });
    const validatedBefore = writeRedFence(world);
    const tip = branchWith(world.repo, 'fix-red-fence-gf', 'fix-red-fence-gf.txt', 'fix\n');
    const job = seedJob(world, { branch: 'fix-red-fence-gf', tip });

    const ran = landSync(world, world.repo, ['run', '--once']);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    const landed = jobById(world, job.id);
    assert.strictEqual(landed.state, 'landed', 'the red fence refuses nobody here either');
    assert.strictEqual(landed.verdict, 'PASS', 'the gate-first path decided it');
    assert.strictEqual(world.gateRowsOfKind('verifier').length, 0, `no second gate run: ${JSON.stringify(world.gateRows())}`);
    assert.strictEqual(world.gateRowsOfKind('train').length, 1);
    assert.strictEqual(refOrNull(world, VALIDATED_REF), refOrNull(world, 'refs/heads/main'), 'the cached PASS advanced the fence with the landing');
    assert.notStrictEqual(refOrNull(world, VALIDATED_REF), validatedBefore);
  });
});

// ==================================================================================================
// a job that adds a NEW red is not landed, and the target ref does not move
// ==================================================================================================

describe('a job whose merged-tree gate FAILs with a new red is refused', () => {
  test('the job is failed with the refusal named; the target ref does not move', async () => {
    // Gate-first is the world where the refusal happens BEFORE the target moves (`LAND_FIRST:'0'`, the
    // helper's default). Under the land-first source default the same job is admitted and it is the
    // VERIFIER's FAIL that keeps main unvalidated (mechanism) — a different, later refusal.
    const world = mkFenceWorld({ gateLines: GATE_NAMED_NEW_RED });
    writeRedFence(world);
    // The job's branch commits the file the gate names, at the path the identity key resolves to — the
    // gate log says `tests/red-fence-new.test.js` and the parser keys it against the `packages/ctm`
    // project root, so this file exists on the JOB's tree and nowhere on base. That is the "new red".
    const tip = branchWith(world.repo, 'fix-red-fence-new-red', RED_FENCE_NEW, "'use strict';\n");
    const job = seedJob(world, { branch: 'fix-red-fence-new-red', tip });
    const targetBefore = refOrNull(world, 'refs/heads/main');

    const ran = landSync(world, world.repo, ['run', '--once']);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);

    const after = jobById(world, job.id);
    assert.strictEqual(after.state, 'failed', `a new red must not land: ${JSON.stringify(after)}`);
    // "its state names the refusal": the gate-first refusal is the terminal `gate_failed` state, and the
    // `triage` block the same path writes carries the file the log named and the base rerun's proof that
    // main does not have it.
    assert.strictEqual(after.reason, 'gate_failed', 'the state names the gate refusal');
    assert.strictEqual(after.verdict, 'FAIL', 'the gate decided against it');
    // "a failure the base lacks": the base rerun reports this file `absent` on base, which is why the
    // refusal is a `gate_failed` blame and not the `base_unproven` an unjudged base rerun gives.
    assert.deepStrictEqual(after.triage.failedOnBase, [], 'the failure is NOT one main already has');
    assert.strictEqual(after.triage.outcomes[RED_FENCE_NEW], 'absent',
      'the file the gate named does not exist on the base tree at all');
    assert.ok(
      (after.triage.files || []).some((file) => file.includes('red-fence-new.test.js')),
      `the refusal names the file the log named: ${JSON.stringify(after.triage)}`,
    );
    assert.strictEqual(refOrNull(world, 'refs/heads/main'), targetBefore, 'the target ref must not move');
  });
});

// ==================================================================================================
// a program-stamped job is held until its ledger entry says held:false
// ==================================================================================================

describe('a program-stamped job with no ledger entry is not drawn; held:false releases it', () => {
  test('no entry → publication_hold_unverified (not drawn); held:false → drawn and landed', async () => {
    const world = mkFenceWorld({
      gateLines: GATE_JOB_PASS_VERIFIER_BARE_FAIL,
      publish: { remote: 'origin', branch: 'main', auto: true },
    });
    writeRedFence(world);
    const tip = branchWith(world.repo, 'fix-red-fence-c', 'fix-red-fence-c.txt', 'c\n');
    const job = seedJob(world, { branch: 'fix-red-fence-c', tip });
    stampProgram(world, job.id);

    const reasonOf = () => publicationHoldReason(jobById(world, job.id), {
      config: loadTargetLandingConfig(world.repo), root: landingDir(world),
    });
    assert.strictEqual(await reasonOf(), PUBLICATION_HOLD_UNVERIFIED_REASON, 'an unknown program member fails closed');

    let ran = landSync(world, world.repo, ['run', '--once']);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, job.id).state, 'queued', 'a publication-held job is never drawn');
    assert.strictEqual(refOrNull(world, 'refs/heads/main'), world.base, 'the target never moved');

    // The releasing machine's ledger entry arrives (here: written directly, the same production writer
    // the `hold` stage uses). `held:false` is a positive "known here, not held" fact, never a delete.
    await writeHoldEntry(landingDir(world), PROGRAM, { held: false });
    assert.strictEqual(await reasonOf(), null, 'a readable held:false entry releases the job');

    ran = landSync(world, world.repo, ['run', '--once']);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, job.id).state, 'landed', 'the release lets the next pass draw and land it');
    assert.ok(isAncestor(world, job.tip, 'main'), 'the job tip is on the target');
  });
});
