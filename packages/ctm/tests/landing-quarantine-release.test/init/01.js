'use strict';
const S = require('../state');
const pgitIn = require('../parts/01-git-in');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT_LEDGER = 'tests/quarantine.json';


// RELEASE A QUARANTINE ENTRY AUTOMATICALLY, ON PROOF.
//
// The gap this closes: nothing anywhere REMOVES an entry. The runners already count
// consecutive passes per quarantined test (`tools/test-runner-adapter.js#recordOutcome`,
// `REMOVAL_STREAK_THRESHOLD = 5`) and stop at a printed prompt; `writeQuarantine` only normalises in place;
// `auto-quarantine.js` only ever appends. Release was manual-only.
//
// What this file proves:
//   (a) an entry with N consecutive passes (or a sealed deflake proof) is released, and the change is a
//       single-path diff in its own isolated commit;
//   (b) an entry with fewer passes is NOT released;
//   (c) a six-field legacy entry still validates and is never released on a guess;
//   (d) an entry with no evidence at all is not released (the two CTM `(exit-hang)` rows have no tally);
//   plus: `mode === 'release'` still forbids accepting a quarantine entry.
//
// Every case runs against a SCRATCH repository under os.tmpdir() (`tests/helpers/landing-world.js`
// `mkWorld`), with the ledger paths built from `tools/lib-repo-layout.js#projectDirs()`, never a literal
// (`tools/layout-literal-lint.js`). The check calls `tools/check-isolated-commit.js`'s own exported
// `classifyFiles` / `checkIsolatedCommit` in-process (a spawn would reclassify this file's tier).

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }




{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }

S.loadCache = require('../../../../../tools/test-runner-adapter/parts/01-load-cache');
{ const __split_t = require('../../../../../tools/test-runner-adapter'); S.runProjectTestFiles = __split_t.runProjectTestFiles; }

S.autoQuarantine = require('../../../lib/landing/auto-quarantine');
S.autoRevert = require('../../../lib/landing/auto-revert');
S.queue = require('../../../lib/landing/queue');
S.verifyQuarantine = require('../../../lib/landing/verify-quarantine');
S.quarantineLib = require('../../../../../tools/quarantine-lib');
// The release fence's own predicate (`carriesFixInV` / `findLandingCommit`), driven directly here
// so the rule is readable without re-deriving it from git.
S.releaseGuard = require('../../../../../tools/quarantine-release-guard');
// The export-layout proof PRODUCER (`--file`), driven in-process with an injected
// runner so its campaign log format and its failure path are pinned without exporting a real tree.
S.exportDeflake = require('../../../../../tools/export-layout-deflake');
// The whole-file pass receipt -- its `receiptPath` names the file the producers write
// (so this file never spells a `.deflake/receipts` path by hand), and its reader is what the fence uses.
S.receiptLib = require('../../../../../tools/whole-file-pass-receipt');
S.checkIsolated = require('../../../../../tools/check-isolated-commit');
S.taskVerdict = require('../../../../../tools/task-verdict');
{ const __split_t = require('../../../../../tools/lib-repo-layout'); S.projectDirs = __split_t.projectDirs; }
{ const __split_t = require('@memda/shared/repo-root'); S.resolveAgentDir = __split_t.resolveAgentDir; }
{ const __split_t = require('../../../lib/landing/git'); S.runGitRaw = __split_t.runGitRaw; }

{ const __split_t = require('../../helpers/landing-world').createWorldRegistry(); S.mkWorld = __split_t.mkWorld; S.commitFile = __split_t.commitFile; S.landingDir = __split_t.landingDir; S.jobs = __split_t.jobs; S.jobById = __split_t.jobById; S.seedJob = __split_t.seedJob; S.cleanup = __split_t.cleanup; S.killChildren = __split_t.killChildren; }

S.afterEach(async () => {
  await S.killChildren();
});

S.after(async () => {
  await S.cleanup();
});

// The projects whose ledgers/exports this tree carries, from the tree's own layout table.
S.DIRS = S.projectDirs();
S.REPO_ROOT = path.resolve(S.__dirname, '..', '..', '..');
S.CTM_DIR = S.DIRS.ctm;
S.CTM_PROJECT = Object.keys(S.DIRS).find((id) => S.DIRS[id] === S.CTM_DIR) || 'ctm';
S.CTM_LEDGER = `${S.CTM_DIR}/tests/quarantine.json`;
// The agent project's directory, resolved the sanctioned way (`packages/shared/repo-root.js`) so no project
// directory name is spelled here.
S.AGENT_DIR = path.relative(S.REPO_ROOT, S.resolveAgentDir(S.__dirname)).split(path.sep).join('/');
S.AGENT_LEDGER = `${S.AGENT_DIR}/tests/quarantine.json`;


// The fixture row dates are anchored on the wall clock: the ledger they land in is read by the
// release sweep (`lib/landing/auto-quarantine.js#releaseExecute` -> `tools/quarantine-release-guard.js
// #filterReleaseCandidates`), which defaults `now` to the wall clock and takes no `now` argument here.
// A literal expiry would (once past it) classify the row EXPIRED -- which the fence KEEPS and
// releases -- turning the held-release case green for the wrong reason. Created a month ago, expires a
// month from now: always active.
S.day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

// A whole-file pass receipt (`whole-file-pass-receipt/v1`), the shape both producers
// write. `extra` overrides any field so a case can forge a stale/case-only/malformed one.


// -------------------------------------------------------------------------------------------------
// Schema — the two new fields are optional and back-compatible, and a MALFORMED value is refused loudly.
// -------------------------------------------------------------------------------------------------
S.describe('validateQuarantine — release/proof fields', () => {
  S.test('a six-field legacy entry still validates UNCHANGED', () => {
    const legacy = pgitIn.entryFor('tests/x.test.js', 'the legacy case');
    const validated = S.quarantineLib.validateQuarantine({ entries: [legacy] }, { now: new Date('2026-11-19T00:00:00Z') });
    assert.strictEqual(validated.entries.length, 1);
    // Nothing was added to the entry — the validator never reads unknown keys and this one writes none.
    assert.deepStrictEqual(validated.entries[0], legacy);
  });

  S.test('the three checked-in ledgers still validate (no release/proof field required)', () => {
    for (const ledger of [ROOT_LEDGER, S.CTM_LEDGER, S.AGENT_LEDGER]) {
      const file = path.join(S.REPO_ROOT, ledger);
      if (!fs.existsSync(file)) continue;
      const loaded = S.quarantineLib.loadQuarantine(file, { now: new Date('2026-11-19T00:00:00Z') });
      assert.ok(Array.isArray(loaded.entries), ledger);
    }
  });

  S.test('a well-formed release/proof entry validates', () => {
    const e = pgitIn.entryFor('tests/x.test.js', 'the case', {
      release: { consecutivePasses: 3 },
      proof: { kind: 'deflake-seal', runId: 'run-1', passes: 10, runs: 10 },
    });
    assert.strictEqual(S.quarantineLib.validateQuarantine({ entries: [e] }, { now: new Date('2026-11-19T00:00:00Z') }).entries.length, 1);
  });

  S.test('a malformed NEW field is refused loudly, never silently', () => {
    const cases = [
      { release: 'nope' },
      { release: { consecutivePasses: 0 } },
      { release: { consecutivePasses: '3' } },
      { proof: 'deflake-seal' },
      { proof: { kind: 'nonsense' } },
      { proof: {} },
      { proof: { kind: 'deflake-seal', runId: '' } },
      { proof: { kind: 'deflake-seal', runId: 'r', passes: 0, runs: 10 } },
      { proof: { kind: 'passes', passes: 11, runs: 10 } },
    ];
    for (const extra of cases) {
      assert.throws(
        () => S.quarantineLib.validateQuarantine({ entries: [pgitIn.entryFor('tests/x.test.js', 'the case', extra)] }),
        S.quarantineLib.QuarantineValidationError,
        JSON.stringify(extra),
      );
    }
  });
});

// -------------------------------------------------------------------------------------------------
// The decision — pure, no I/O, no clock.
// -------------------------------------------------------------------------------------------------
S.describe('releaseCandidates — the pure decision', () => {
  S.test('N consecutive passes release the entry; fewer do not', () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'passes');
    const red = pgitIn.entryFor('tests/red.test.js', 'passes');
    const streaks = {
      [pgitIn.streakKey(green.file, green.test)]: 3,
      [pgitIn.streakKey(red.file, red.test)]: 2,
    };
    const released = S.quarantineLib.releaseCandidates([green, red], streaks, { passes: 3 });
    assert.deepStrictEqual(released, [
      { file: green.file, test: green.test, reason: 'consecutive_passes', passes: 3 },
    ]);
  });

  S.test('the entry’s own release.consecutivePasses overrides the default', () => {
    const e = pgitIn.entryFor('tests/x.test.js', 'the case', { release: { consecutivePasses: 5 } });
    const streaks = { [pgitIn.streakKey(e.file, e.test)]: 3 };
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([e], streaks, { passes: 3 }), []);
    streaks[pgitIn.streakKey(e.file, e.test)] = 5;
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([e], streaks, { passes: 3 }), [
      { file: e.file, test: e.test, reason: 'consecutive_passes', passes: 5 },
    ]);
  });

  S.test('a missing or unparseable streak entry is NOT a pass', () => {
    const missing = pgitIn.entryFor('tests/missing.test.js', 'the case');
    const junk = pgitIn.entryFor('tests/junk.test.js', 'the case');
    const streaks = { [pgitIn.streakKey(junk.file, junk.test)]: 'ten' };
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([missing, junk], streaks, { passes: 3 }), []);
    // A recorded ZERO (the run failed) is a real tally, and still not a pass.
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([missing], { [pgitIn.streakKey(missing.file, missing.test)]: 0 }, { passes: 3 }), []);
  });

  S.test('an entry with NO evidence is never released — the (exit-hang) rows have no tally', () => {
    // The exact shape the CTM ledger carries for its two synthetic `(exit-hang)` rows: no proof field,
    // and a synthetic test name no TAP record ever produces, so the streak store can never hold its key.
    const exitHang = pgitIn.entryFor('tests-e2e/agent-bundle-drift-reconcile.test.js', '(exit-hang)');
    assert.strictEqual(exitHang.proof, undefined);
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([exitHang], {}, { passes: 3 }), []);
    // Even a store full of OTHER keys releases nothing.
    assert.deepStrictEqual(
      S.quarantineLib.releaseCandidates([exitHang], { 'some/other.test.js\tother case': 99 }, { passes: 3 }),
      [],
    );
  });

  S.test('the two real CTM (exit-hang) entries are not released by this rule', () => {
    const file = path.join(S.REPO_ROOT, S.CTM_LEDGER);
    if (!fs.existsSync(file)) return;
    const { entries } = S.quarantineLib.loadQuarantine(file, { now: new Date('2026-11-19T00:00:00Z') });
    const synth = entries.filter((e) => e.test === '(exit-hang)');
    // A store that would release everything else: no synthetic key is ever in it.
    const released = S.quarantineLib.releaseCandidates(synth, {}, { passes: 3 });
    assert.deepStrictEqual(released, []);
  });

  S.test('a sealed deflake proof releases; an incomplete seal does not', () => {
    const sealed = pgitIn.entryFor('tests/sealed.test.js', 'the case', {
      proof: { kind: 'deflake-seal', runId: 'run-7', passes: 10, runs: 10 },
    });
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([sealed], {}, { passes: 3 }), [
      { file: sealed.file, test: sealed.test, reason: 'deflake_seal', runId: 'run-7', passes: 10, runs: 10 },
    ]);
    const partial = pgitIn.entryFor('tests/partial.test.js', 'the case', {
      proof: { kind: 'deflake-seal', runId: 'run-8', passes: 8, runs: 10 },
    });
    const noRun = pgitIn.entryFor('tests/norun.test.js', 'the case', { proof: { kind: 'deflake-seal', passes: 10, runs: 10 } });
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([partial, noRun], {}, { passes: 3 }), []);
  });

  S.test('an entry-recorded `passes` proof releases at the threshold and not below', () => {
    const at = pgitIn.entryFor('tests/at.test.js', 'the case', { proof: { kind: 'passes', passes: 3 } });
    const below = pgitIn.entryFor('tests/below.test.js', 'the case', { proof: { kind: 'passes', passes: 2 } });
    assert.deepStrictEqual(S.quarantineLib.releaseCandidates([at, below], {}, { passes: 3 }), [
      { file: at.file, test: at.test, reason: 'recorded_passes', passes: 3 },
    ]);
  });

  S.test('passes: 0 disables counting (the flag’s `!== 0` polarity), so nothing is released on a tally', () => {
    const e = pgitIn.entryFor('tests/x.test.js', 'the case');
    assert.deepStrictEqual(
      S.quarantineLib.releaseCandidates([e], { [pgitIn.streakKey(e.file, e.test)]: 100 }, { passes: 0 }),
      [],
    );
  });

  S.test('releasePassesFromEnv: default 3, ON unless an explicit 0, malformed falls back', () => {
    assert.strictEqual(S.quarantineLib.releasePassesFromEnv({}), 3);
    assert.strictEqual(S.quarantineLib.releasePassesFromEnv({ LAND_QUARANTINE_RELEASE_PASSES: '5' }), 5);
    assert.strictEqual(S.quarantineLib.releasePassesFromEnv({ LAND_QUARANTINE_RELEASE_PASSES: '0' }), 0);
    assert.strictEqual(S.quarantineLib.releasePassesFromEnv({ LAND_QUARANTINE_RELEASE_PASSES: 'garbage' }), 3);
  });
});

// -------------------------------------------------------------------------------------------------
// The write — one isolated commit, exactly one path.
// -------------------------------------------------------------------------------------------------
S.describe('buildQuarantineReleaseCommit — the isolated release write', () => {
  S.test('the released entry is gone, the diff is exactly the one ledger path, it says isolated', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'the green case');
    const red = pgitIn.entryFor('tests/red.test.js', 'the red case');
    const world = pgitIn.ctmLedgerWorld([green, red]);
    const tip = pgitIn.head(world);

    const candidates = S.quarantineLib.releaseCandidates([green, red], { [pgitIn.streakKey(green.file, green.test)]: 3 }, { passes: 3 });
    assert.strictEqual(candidates.length, 1);

    const built = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: S.CTM_LEDGER, candidates });
    assert.ok(built.commit, JSON.stringify(built));

    // Exactly the one ledger path changed, and the parent is the tip.
    const changed = pgitIn.gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit]).split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [S.CTM_LEDGER]);
    assert.strictEqual(pgitIn.gitIn(world.repo, ['rev-parse', `${built.commit}^`]).trim(), tip);

    // The released entry is gone; the other is untouched; the ledger still validates.
    const written = JSON.parse(pgitIn.gitIn(world.repo, ['show', `${built.commit}:${S.CTM_LEDGER}`]));
    S.quarantineLib.validateQuarantine(written);
    assert.deepStrictEqual(written.entries.map((entry) => entry.test), [red.test]);

    // The isolated-commit checker's own two functions call it isolated.
    assert.deepStrictEqual(S.checkIsolated.classifyFiles(changed), { batchFiles: [], followupFiles: [S.CTM_LEDGER] });
    assert.strictEqual(S.checkIsolated.checkIsolatedCommit(changed).ok, true);
    assert.strictEqual(built.ledger, S.CTM_LEDGER);
    assert.match(built.ref, new RegExp(`^refs/heads/land-quarantine-release/${S.CTM_PROJECT}-[0-9a-f]{12}$`));

    // The commit body names the released identities and the release trailer.
    const body = pgitIn.gitIn(world.repo, ['log', '-1', '--format=%B', built.commit]);
    assert.match(body, /land: release 1 quarantined case\(s\) \(auto\)/);
    assert.match(body, /Released-By: land-verifier/);
    assert.match(body, /Released: tests\/green\.test\.js :: the green case/);
  });

  S.test('a second build for the same proof is { skipped: "exists" }, creating no second commit', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'the case');
    const world = pgitIn.ctmLedgerWorld([green]);
    const tip = pgitIn.head(world);
    const candidates = S.quarantineLib.releaseCandidates([green], { [pgitIn.streakKey(green.file, green.test)]: 3 }, { passes: 3 });
    const first = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: S.CTM_LEDGER, candidates });
    assert.ok(first.commit, JSON.stringify(first));
    const second = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: S.CTM_LEDGER, candidates });
    assert.deepStrictEqual(second, { skipped: 'exists' });
    assert.strictEqual(pgitIn.gitIn(world.repo, ['rev-parse', first.ref]).trim(), first.commit);
  });

  S.test('candidates the tip’s ledger does not hold → { skipped: "nothing_removed" }', async () => {
    const world = pgitIn.ctmLedgerWorld([pgitIn.entryFor('tests/other.test.js', 'other')]);
    const tip = pgitIn.head(world);
    const ghost = pgitIn.entryFor('tests/ghost.test.js', 'ghost');
    const candidates = S.quarantineLib.releaseCandidates([ghost], { [pgitIn.streakKey(ghost.file, ghost.test)]: 9 }, { passes: 3 });
    assert.strictEqual(candidates.length, 1);
    const built = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: S.CTM_LEDGER, candidates });
    assert.deepStrictEqual(built, { skipped: 'nothing_removed' });
  });

  S.test('an unreadable ledger refuses rather than replacing it', async () => {
    const world = S.mkWorld();
    S.commitFile(world.repo, S.CTM_LEDGER, 'not json at all\n', 'bad ledger');
    const tip = pgitIn.head(world);
    const e = pgitIn.entryFor('tests/x.test.js', 'x');
    const candidates = S.quarantineLib.releaseCandidates([e], { [pgitIn.streakKey(e.file, e.test)]: 3 }, { passes: 3 });
    const built = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip, ledger: S.CTM_LEDGER, candidates });
    assert.deepStrictEqual(built, { skipped: 'unreadable_ledger' });
  });
});

// -------------------------------------------------------------------------------------------------
// The sweep — from the queue's own machinery, no scheduler.
// -------------------------------------------------------------------------------------------------
S.describe('releaseExecute — the release sweep', () => {
  S.test('a proven-green entry is released and enqueued as one urgent release job', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'the green case');
    const red = pgitIn.entryFor('tests/red.test.js', 'the red case');
    const world = pgitIn.ctmLedgerWorld([green, red]);
    const tip = pgitIn.head(world);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, {
      [pgitIn.streakKey(green.file, green.test)]: 4,
      [pgitIn.streakKey(red.file, red.test)]: 1,
    });

    const out = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(out.skipped, []);
    const [release] = out.released;
    assert.strictEqual(release.ledger, S.CTM_LEDGER);
    assert.deepStrictEqual(release.removed, [{ file: green.file, test: green.test }]);

    const queued = S.jobs(world);
    assert.strictEqual(queued.length, 1);
    assert.strictEqual(queued[0].id, release.jobId);
    assert.strictEqual(queued[0].kind, 'quarantine');
    assert.strictEqual(queued[0].priority, 'urgent');
    assert.strictEqual(queued[0].quarantineOf.release, true);
    assert.match(queued[0].branch, /^land-quarantine-release\//);
    const changed = pgitIn.gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', queued[0].tip]).split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [S.CTM_LEDGER]);
    const written = JSON.parse(pgitIn.gitIn(world.repo, ['show', `${queued[0].tip}:${S.CTM_LEDGER}`]));
    assert.deepStrictEqual(written.entries.map((entry) => entry.test), [red.test]);
  });

  S.test('a sweep with nothing proven releases nothing and enqueues nothing', async () => {
    const red = pgitIn.entryFor('tests/red.test.js', 'the red case');
    const world = pgitIn.ctmLedgerWorld([red]);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(red.file, red.test)]: 1 });
    const out = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: pgitIn.head(world) } });
    assert.deepStrictEqual(out, { released: [], skipped: [] });
    assert.strictEqual(S.jobs(world).length, 0);
  });

  S.test('invalid input refuses without touching the repository', async () => {
    assert.deepStrictEqual(await S.autoQuarantine.releaseExecute({}), { skipped: 'invalid_input' });
  });

  S.test('execute() runs the sweep from the same queue call and attaches the released jobs', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'the green case');
    const world = pgitIn.ctmLedgerWorld([green]);
    const tip = pgitIn.head(world);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(green.file, green.test)]: 5 });
    // One real quarantine decision (a NEW failing file) beside the proven-green entry already held.
    const out = await S.autoQuarantine.execute({
      ctx: { root: S.landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, config: {} },
      decision: { entries: [{ file: `${S.CTM_DIR}/tests/fresh.test.js`, test: 'a fresh failure' }], units: [] },
      identities: [],
    });
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(out.jobs.length, 1);
    // The sweep ran from the SAME call and released the proven-green entry in its own commit.
    assert.strictEqual(out.releases.length, 1, JSON.stringify(out));
    assert.strictEqual(out.releases[0].ledger, S.CTM_LEDGER);
    assert.deepStrictEqual(out.releases[0].removed, [{ file: green.file, test: green.test }]);
    const releaseChanged = pgitIn.gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', out.releases[0].commit]).split('\n').filter(Boolean);
    assert.deepStrictEqual(releaseChanged, [S.CTM_LEDGER]);
    // Two jobs: the release and the append — neither replaces the other.
    assert.strictEqual(S.jobs(world).length, 2);
  });
});

// -------------------------------------------------------------------------------------------------
// The "probe-skip" incident: RELEASE REQUIRES POSITIVE EVIDENCE.
//
// An auto-release ("land: release 1 quarantined case(s) (auto)",
// `Released-By: land-verifier`) lifted `tests/curated-render-budget.test.js :: (file)` off main with no
// fix and no deflake. The hold probe had replayed that file on the quarantine commit, the
// quarantined case was SKIPPED, the skip was read as a pass, and the fence V advanced ONTO the quarantine
// commit itself (`reason: probe_green`) — where the release guard's `isAncestor(add, V)` said yes, because
// `git merge-base --is-ancestor X X` is true. Both halves of the rule are pinned here:
//   (a) a case that was not EXECUTED is not a pass (`parseTapAllResults` + `recordOutcome`); and
//   (b) V must carry a FIX after the row landed (`filterReleaseCandidates` -> `carriesFixInV`,
//       reason `no_fix_in_v`).
// -------------------------------------------------------------------------------------------------
S.describe('release requires positive evidence (probe-skip incident)', () => {
  S.test('a `# SKIP` / `# TODO` TAP line is not a pass, and a skip adds nothing and resets nothing', () => {
    const tap = [
      'TAP version 13',
      '# Subtest: a real pass',
      'ok 1 - a real pass',
      '# Subtest: the four phone specs are in the curated Playwright project',
      'ok 2 - the four phone specs are in the curated Playwright project and their case counts are in the budget # SKIP quarantined: tests/curated-render-budget.test.js :: the four phone specs',
      'ok 3 - a deferred case # TODO later',
      'not ok 4 - a real failure',
    ].join('\n');
    const results = S.quarantineLib.parseTapAllResults(tap);
    assert.strictEqual(results.length, 4, JSON.stringify(results));
    assert.deepStrictEqual(results.map((row) => row.ok), [true, false, false, false]);
    assert.strictEqual(results[1].skipped, 'SKIP', JSON.stringify(results[1]));
    assert.match(results[1].skipReason, /quarantined: tests\/curated-render-budget\.test\.js/);
    assert.strictEqual(results[1].name, 'the four phone specs are in the curated Playwright project and their case counts are in the budget');
    assert.strictEqual(results[2].skipped, 'TODO');
    assert.strictEqual(results[0].skipped, null);
    // The runner's own record shape (`{ok, skip}`), which is what the streak writer hands over.
    const streaks = { 'x\ty': 3 };
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'x\ty', { ok: true, skip: 'SKIP' }), 3, 'a skip adds nothing to the count it did not earn');
    assert.strictEqual(streaks['x\ty'], 3, 'a skip RESETS nothing either: the passes a case genuinely earned survive');
    // A skip on a key with no tally does not invent one.
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'fresh\tcase', { ok: true, skipped: 'SKIP' }), 0);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(streaks, 'fresh\tcase'), false);
    // A real pass increments, and every other non-pass still resets — the original contract, untouched.
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'x\ty', { ok: true }), 4);
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'x\ty', { ok: false }), 0);
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'x\ty', true), 1);
    assert.strictEqual(S.quarantineLib.recordOutcome(streaks, 'x\ty', false), 0);
  });

  S.test('replay a re-mint — V advanced ONTO the quarantine merge builds NO release', async () => {
    const row = pgitIn.entryFor('tests/curated-render-budget.test.js', '(file)', { note: 'fix-request 0000000000000000' });
    const world = S.mkWorld();
    const main = pgitIn.gitIn(world.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    // The quarantine lands the way the queue lands one: a `land-quarantine/<fixRequestId>-<project>`
    // branch adds the row, a MERGE brings it onto main. The ADD commit is the merge's second parent; the
    // LANDING commit is the merge itself.
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', 'land-quarantine/0000000000000000-ctm']);
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([row]), 'land(land-quarantine/0000000000000000-ctm): Quarantine 2 case(s) for fix-request 0000000000000000 (auto)');
    const add = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['checkout', '-q', main]);
    S.commitFile(world.repo, 'lib/other-landing.js', 'module.exports = 1;\n', 'land(other-work): an unrelated landing, no fix for the quarantined case');
    pgitIn.gitIn(world.repo, ['merge', '--no-ff', '-q', '-m', 'land(land-quarantine/0000000000000000-ctm): Quarantine 2 case(s) for fix-request 0000000000000000 (auto)', 'land-quarantine/0000000000000000-ctm']);
    const quarantine = pgitIn.head(world);
    assert.notStrictEqual(quarantine, add);
    // What the incident looked like from the fence: V advanced ONTO the quarantine commit by the false
    // probe pass, and the row carries passes (the skip read as a pass) — the release's whole evidence.
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', quarantine]);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(row.file, row.test)]: 3 });

    const held = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: quarantine } });
    assert.deepStrictEqual(held.released, [], 'no release commit may be built on a probe pass alone');
    assert.strictEqual(held.skipped.length, 1, JSON.stringify(held.skipped));
    assert.strictEqual(held.skipped[0].skipped, 'no_fix_in_v');
    assert.strictEqual(held.skipped[0].file, row.file);
    assert.strictEqual(held.skipped[0].test, row.test);
    assert.strictEqual(held.skipped[0].add, quarantine, 'the hold names the commit that LANDED the row');
    assert.strictEqual(S.jobs(world).length, 0, 'nothing was enqueued');
    // The row is still quarantined on main — the release never happened.
    assert.strictEqual(JSON.parse(pgitIn.gitIn(world.repo, ['show', `${quarantine}:${S.CTM_LEDGER}`])).entries.length, 1);

    // BOTH halves of the rule, on the same world: a real fix (a non-ledger change after the landing)
    // travelling with a V that has moved PAST the landing releases the row. Only the fix is new.
    S.commitFile(world.repo, 'tests/curated-render-budget.test.js', '// fixed\n', 'fix(ctm): correct the phone-spec budget count');
    // The sweep also demands a whole-file pass receipt at `tip` -- store one for the row's tools path.
    const fix = pgitIn.head(world);
    pgitIn.storeReceiptFor(world, S.CTM_LEDGER, row, 'tools', fix);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    const released = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: fix } });
    assert.strictEqual(released.released.length, 1, JSON.stringify(released));
    assert.deepStrictEqual(released.released[0].removed, [{ file: row.file, test: row.test }]);
    assert.strictEqual(S.jobs(world).length, 1);
  });

  S.test('on a linear history, V at the quarantine commit itself is `no_fix_in_v`, and a ledger-only descendant is too', async () => {
    const row = pgitIn.entryFor('tests/curated-render-budget.test.js', '(file)');
    const world = pgitIn.ctmLedgerWorld([row]);
    const quarantine = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', quarantine]);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(row.file, row.test)]: 3 });

    const atQuarantine = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: quarantine } });
    assert.deepStrictEqual(atQuarantine.released, []);
    assert.strictEqual(atQuarantine.skipped[0].skipped, 'no_fix_in_v');

    // A descendant whose ONLY change since the quarantine commit is the ledger (an append, a re-release)
    // proves the row was written, never that its red was fixed.
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([row, pgitIn.entryFor('tests/other.test.js', 'another case')]), 'land: quarantine another case');
    const ledgerOnly = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', ledgerOnly]);
    const stillHeld = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: ledgerOnly } });
    assert.deepStrictEqual(stillHeld.released, []);
    assert.strictEqual(stillHeld.skipped[0].skipped, 'no_fix_in_v');

    // The rule the guard exports is what the sweep asked: the landing commit is the quarantine commit.
    const run = (_cwd, args) => S.runGitRaw(world.repo, args);
    assert.strictEqual(S.releaseGuard.findLandingCommit(run, world.repo, S.CTM_LEDGER, row, quarantine), quarantine);
    assert.strictEqual(S.releaseGuard.carriesFixInV(run, world.repo, S.CTM_LEDGER, row, quarantine).reason, 'no_fix_in_v');
  });

  // THE RELEASE CLOCK STARTS AT ZERO.
  //
  // The persistent store is never pruned, so a tally a row earned BEFORE it was released survives the
  // release. A row's stale key is the evidence: `tests/curated-render-budget.test.js\t(file)` held a tally
  // (quarantined, then released) and the store file's mtime
  // — hours before the re-quarantine — proves no run rewrote it in
  // between. The next sweep then read that stale tally as the FRESH row's proof. With
  // `carriesFixInV` accepting ANY non-ledger commit on V, a stale tally is a release waiting for an
  // unrelated merge, so the fix is a reset at the moment the row ENTERS a ledger
  // (`auto-quarantine.js#resetReleaseStreaks`).
  S.test('a quarantine resets the row’s tally to 0, so a stale proof cannot release it', async () => {
    const rel = 'tests/curated-render-budget.test.js';
    const world = pgitIn.ctmLedgerWorld([]);
    const tip = pgitIn.head(world);
    // 10:21 AM: the tally the store already holds for this row, from the quarantine released the day
    // before. Nothing ever cleared it — that is the defect.
    const staleKey = pgitIn.streakKey(rel, '(file)');
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [staleKey]: 3 });

    // 6:58 PM: the same red is quarantined AGAIN.
    const out = await S.autoQuarantine.execute({
      ctx: { root: S.landingDir(world), cwd: world.repo },
      due: { tip, config: {} },
      decision: {
        action: 'quarantine',
        entries: [{ file: `${S.CTM_DIR}/${rel}`, test: '(file)' }],
        units: [{ kind: 'test', phase: '', file: `${S.CTM_DIR}/${rel}`, cases: ['(file)'], paths: [] }],
      },
    });
    assert.ok(out.jobId, JSON.stringify(out));
    const store = JSON.parse(fs.readFileSync(pgitIn.persistentStreaksFile(world, S.CTM_LEDGER), 'utf8'));
    assert.strictEqual(store[staleKey], 0, `a quarantine starts the clock at zero: ${JSON.stringify(store)}`);

    // Land the append, put a REAL fix past it, and move V to that fix: the fence is satisfied, so the ZERO
    // tally is the only thing standing between the row and a release.
    const quarantine = out.jobs[0].commit;
    pgitIn.gitIn(world.repo, ['reset', '--hard', quarantine]);
    S.commitFile(world.repo, 'lib/recurring-fix.js', 'module.exports = 1;\n', 'fix(ctm): fix the recurring case');
    // A whole-file pass receipt must ride the tip the sweep reads (`filterReleaseCandidates` -> the store).
    const fix = pgitIn.head(world);
    pgitIn.storeReceiptFor(world, S.CTM_LEDGER, { file: `${S.CTM_DIR}/${rel}`, test: '(file)' }, 'tools', fix);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    const held = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: fix } });
    assert.deepStrictEqual(held.released, [], JSON.stringify(held));
    assert.deepStrictEqual(held.skipped, [], 'nothing was refused — the row simply has no proof yet');

    // Three EXECUTED passes recorded AFTER the quarantine are the proof the 7:00 PM sweep only thought it
    // had. Nothing else about the world changed.
    for (let i = 0; i < 3; i += 1) S.quarantineLib.recordOutcome(store, staleKey, true);
    fs.writeFileSync(pgitIn.persistentStreaksFile(world, S.CTM_LEDGER), JSON.stringify(store, null, 2));
    const released = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip: fix } });
    assert.strictEqual(released.released.length, 1, JSON.stringify(released));
    assert.deepStrictEqual(released.released[0].removed, [{ file: rel, test: '(file)' }]);
  });
});

// -------------------------------------------------------------------------------------------------
// The PERSISTENT, per-project streak store + the queue-side `releaseSweep` the
// verifier PASS path calls (merge-first.js#afterValidated). Before it the gate's tally died with the
// throwaway train worktree (`lib/landing/gate.js` removes `.worktrees/land-verify-main-<tip12>` after
// the run) and the reader looked beside the ledger, so the streak never reached RELEASE_PASSES_DEFAULT
// and NO row ever released.
// -------------------------------------------------------------------------------------------------
S.describe('persistent streak store + releaseSweep (verifier PASS seam)', () => {
  S.test('persistentStreaksPath: one file per project, top-level ledger bucketed as root, slashes kept', () => {
    assert.strictEqual(
      S.quarantineLib.persistentStreaksPath('/land', S.CTM_DIR),
      path.join('/land', S.CTM_DIR, '.quarantine-streaks.json'),
    );
    assert.strictEqual(
      S.quarantineLib.persistentStreaksPath('/land', ''),
      path.join('/land', 'root', '.quarantine-streaks.json'),
    );
    assert.strictEqual(
      S.quarantineLib.persistentStreaksPath('/land', './x/y/'),
      path.join('/land', 'x', 'y', '.quarantine-streaks.json'),
    );
    // Two projects never share a file: the `file\ttest` keys collide across projects.
    assert.notStrictEqual(
      S.quarantineLib.persistentStreaksPath('/land', 'a'),
      S.quarantineLib.persistentStreaksPath('/land', 'b'),
    );
  });

  S.test('the sweep reads the PERSISTENT store: >= 3 with V past the add commit releases one job', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'streak green');
    const world = pgitIn.ctmLedgerWorld([green]);
    // V must have moved PAST the commit that landed the row, with a non-ledger change since it
    // (`tools/quarantine-release-guard.js#carriesFixInV`) — a real fix, not the quarantine commit itself.
    const quarantine = pgitIn.head(world);
    const fix = S.commitFile(world.repo, 'tests/green.test.js', '// fixed\n', 'fix(ctm): fix the green case');
    // The whole-file pass receipt the sweep reads from the producer STORE (its sha names the fixed tip).
    const tip = fix;
    pgitIn.storeReceiptFor(world, S.CTM_LEDGER, green, 'tools', fix);
    assert.notStrictEqual(fix, quarantine);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    const file = pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(green.file, green.test)]: 3 });
    assert.strictEqual(file, pgitIn.persistentStreaksFile(world, S.CTM_LEDGER));

    const out = await S.autoQuarantine.releaseSweep({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.strictEqual(out.released[0].ledger, S.CTM_LEDGER);
    assert.deepStrictEqual(out.released[0].removed, [{ file: green.file, test: green.test }]);
    assert.strictEqual(S.jobs(world).length, 1);
  });

  S.test('< 3 releases nothing; a second sweep does not enqueue the same rows twice', async () => {
    const below = pgitIn.entryFor('tests/below.test.js', 'streak below');
    const low = pgitIn.ctmLedgerWorld([below]);
    S.commitFile(low.repo, 'tests/below.test.js', '// fixed\n', 'fix(ctm): fix the below case');
    const lowTip = pgitIn.head(low);
    pgitIn.gitIn(low.repo, ['update-ref', 'refs/landing/validated/main', lowTip]);
    pgitIn.writePersistentStreaks(low, S.CTM_LEDGER, { [pgitIn.streakKey(below.file, below.test)]: 2 });
    const belowOut = await S.autoQuarantine.releaseSweep({ ctx: { root: S.landingDir(low), cwd: low.repo }, due: { tip: lowTip } });
    assert.deepStrictEqual(belowOut, { released: [], skipped: [] });
    assert.strictEqual(S.jobs(low).length, 0);

    const green = pgitIn.entryFor('tests/green.test.js', 'streak green');
    const world = pgitIn.ctmLedgerWorld([green]);
    S.commitFile(world.repo, 'tests/green.test.js', '// fixed\n', 'fix(ctm): fix the green case');
    // The receipt rides the tip the sweep reads from the producer STORE.
    const tip = pgitIn.head(world);
    pgitIn.storeReceiptFor(world, S.CTM_LEDGER, green, 'tools', tip);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(green.file, green.test)]: 3 });
    const first = await S.autoQuarantine.releaseSweep({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    assert.strictEqual(first.released.length, 1, JSON.stringify(first));
    // Idempotent: the release ref digest already exists, so a second sweep enqueues nothing new.
    const second = await S.autoQuarantine.releaseSweep({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    assert.strictEqual(second.released.length, 0, JSON.stringify(second));
    assert.ok(second.skipped.some((row) => row.skipped === 'exists'), JSON.stringify(second.skipped));
    assert.strictEqual(S.jobs(world).length, 1);
  });

  S.test('a V that has not passed the add commit holds the release (the fence still gates)', async () => {
    const green = pgitIn.entryFor('tests/green.test.js', 'streak green');
    const world = pgitIn.ctmLedgerWorld([green]);
    const tip = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', `${tip}^`]);
    pgitIn.writePersistentStreaks(world, S.CTM_LEDGER, { [pgitIn.streakKey(green.file, green.test)]: 3 });
    const out = await S.autoQuarantine.releaseSweep({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    assert.strictEqual(out.released.length, 0, JSON.stringify(out));
    assert.ok(out.skipped.some((row) => row.skipped === 'quarantine_release_unvalidated'), JSON.stringify(out.skipped));
    assert.strictEqual(S.jobs(world).length, 0);
  });

  S.test('no landing root: the reader falls back to the checkout-local store', () => {
    const world = S.mkWorld();
    const root = S.landingDir(world);
    // With the landing root known, the persistent per-project path wins (one dir per project).
    assert.strictEqual(
      S.autoQuarantine.streaksPathFor(world.repo, S.CTM_LEDGER, root),
      path.join(root, 'quarantine-streaks', S.CTM_DIR, '.quarantine-streaks.json'),
    );
    // The top-level ledger buckets under `root`, never a colliding project directory.
    assert.strictEqual(
      S.autoQuarantine.streaksPathFor(world.repo, ROOT_LEDGER, root),
      path.join(root, 'quarantine-streaks', 'root', '.quarantine-streaks.json'),
    );
    // An unknown landing root keeps the older checkout-local path beside the ledger.
    assert.strictEqual(
      S.autoQuarantine.streaksPathFor(world.repo, S.CTM_LEDGER, undefined),
      path.join(world.repo, S.CTM_DIR, 'tests', '.quarantine-streaks.json'),
    );
  });
});

// -------------------------------------------------------------------------------------------------
// The new predicate does not weaken release mode.
// -------------------------------------------------------------------------------------------------
S.describe('release mode still forbids accepting a quarantine entry', () => {
  S.test('a quarantined PASS is still FAIL under mode === "release"', () => {
    const verdict = S.taskVerdict.computeTaskVerdict({
      mode: 'release',
      attempts: [{ verdict: 'PASS' }],
      quarantined: [{ file: 'tests/x.test.js', test: 'the case' }],
    });
    assert.strictEqual(verdict.verdict, 'FAIL');
    assert.ok(verdict.reasons.some((reason) => /quarantine/.test(reason)), JSON.stringify(verdict.reasons));
  });

  S.test('the release decision reads the ledger only — it never skips or hides a test', () => {
    // `releaseCandidates` returns identity rows; it has no way to mark a test skipped, and the removal
    // streak threshold the runners gate on is untouched.
    assert.strictEqual(S.quarantineLib.REMOVAL_STREAK_THRESHOLD, 5);
    const e = pgitIn.entryFor('tests/x.test.js', 'the case');
    const [row] = S.quarantineLib.releaseCandidates([e], { [pgitIn.streakKey(e.file, e.test)]: 3 }, { passes: 3 });
    assert.deepStrictEqual(Object.keys(row).sort(), ['file', 'passes', 'reason', 'test']);
  });
});

// -------------------------------------------------------------------------------------------------
// The WRITER end — the gate exports `CTM_TEST_QUARANTINE_STREAKS_DIR` (under the
// landing root) and the runner resolves its store through `tools/quarantine-lib.js#persistentStreaksPath`,
// one file per project, so the tally survives the throwaway train worktree.
// -------------------------------------------------------------------------------------------------
S.describe('the runner writes the persistent per-project streak store', () => {
  S.test('streaksStorePath honours _DIR (per project) and falls back to the checkout-local default', () => {
    const repo = '/repo';
    const ctmRoot = path.join(repo, S.CTM_DIR);
    // Explicit _PATH wins over everything.
    assert.strictEqual(
      S.loadCache.streaksStorePath(ctmRoot, repo, { CTM_TEST_QUARANTINE_STREAKS_PATH: 'x/streaks.json' }, 'CTM_TEST_QUARANTINE_STREAKS_PATH', 'CTM_TEST_QUARANTINE_STREAKS_DIR', 'tests/.quarantine-streaks.json'),
      path.resolve(ctmRoot, 'x/streaks.json'),
    );
    // _DIR splits per project (project dir relative to the repo root).
    assert.strictEqual(
      S.loadCache.streaksStorePath(ctmRoot, repo, { CTM_TEST_QUARANTINE_STREAKS_DIR: '/land/qs' }, 'CTM_TEST_QUARANTINE_STREAKS_PATH', 'CTM_TEST_QUARANTINE_STREAKS_DIR', 'tests/.quarantine-streaks.json'),
      S.quarantineLib.persistentStreaksPath('/land/qs', S.CTM_DIR),
    );
    // The root tier (projectRoot === repoRoot) buckets under `root`.
    assert.strictEqual(
      S.loadCache.streaksStorePath(repo, repo, { CTM_TEST_QUARANTINE_STREAKS_DIR: '/land/qs' }, 'CTM_TEST_QUARANTINE_STREAKS_PATH', 'CTM_TEST_QUARANTINE_STREAKS_DIR', 'tests/.quarantine-streaks.json'),
      S.quarantineLib.persistentStreaksPath('/land/qs', ''),
    );
    // Neither set: the historical checkout-local file beside the ledger.
    assert.strictEqual(
      S.loadCache.streaksStorePath(ctmRoot, repo, {}, 'CTM_TEST_QUARANTINE_STREAKS_PATH', 'CTM_TEST_QUARANTINE_STREAKS_DIR', 'tests/.quarantine-streaks.json'),
      path.join(ctmRoot, 'tests/.quarantine-streaks.json'),
    );
  });

  S.test('with CTM_TEST_QUARANTINE_STREAKS_DIR set, a passing quarantined test writes <dir>/<projectRel>/', async () => {
    const name = 'a passing fixture test';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f2-streaks-'));
    const streaksDir = path.join(root, 'streaks');
    const projectRoot = path.join(root, S.CTM_DIR);
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'quarantine.json'), JSON.stringify({ entries: [] }));
    fs.mkdirSync(path.join(projectRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'tests', 'quarantine.json'), JSON.stringify({
      entries: [pgitIn.entryFor('tests/x.test.js', name)],
    }));
    fs.writeFileSync(path.join(projectRoot, 'tests', 'x.test.js'), '// fixture\n');
    try {
      await S.runProjectTestFiles({
        noBroker: true,
        project: 'ctm',
        projectRoot,
        repoRoot: root,
        files: [path.join(projectRoot, 'tests', 'x.test.js')],
        concurrency: 1,
        mode: 'development',
        runRoot: path.join(root, 'run'),
        resultPath: path.join(root, 'result.json'),
        timingsPath: path.join(root, 'timings.json'),
        flakyLedgerPath: path.join(root, 'flaky-ledger.jsonl'),
        attempts: 1,
        tree: 'a'.repeat(40),
        baseEnv: { PATH: process.env.PATH, CTM_TEST_QUARANTINE_STREAKS_DIR: streaksDir },
        fileTimeoutMs: 20_000,
        processTimeoutMs: 20_250,
        postTestStallGraceMs: 100,
        reportGraceMs: 100,
        cancelGraceMs: 100,
        spawnImpl: () => {
          const child = new S.EventEmitter();
          child.pid = 999999997; child.exitCode = null; child.signalCode = null;
          child.stdout = new S.EventEmitter(); child.stderr = new S.EventEmitter(); child.kill = () => true;
          process.nextTick(() => {
            child.stdout.emit('data', Buffer.from(['TAP version 13', `ok 1 - ${name}`, '  ---', '  duration_ms: 1.0', "  type: 'test'", '  ...', '1..1', '# tests 1', '# pass 1', '# fail 0', ''].join('\n')));
            child.exitCode = 0;
            child.emit('close', 0, null);
          });
          return child;
        },
        execFileImpl: (file, args, options, callback) => {
          setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999997 1 999999997 1:00:00.00 fake\n'));
          return { on: () => {} };
        },
        sampleIdleCoresImpl: async () => 8,
        loadavgImpl: () => [0, 0, 0],
        quiet: true,
      });
      const file = path.join(streaksDir, S.CTM_DIR, '.quarantine-streaks.json');
      assert.ok(fs.existsSync(file), `streak store must be written at ${file}`);
      const streaks = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(streaks[pgitIn.streakKey('tests/x.test.js', name)], 1, JSON.stringify(streaks));
      // The checkout-local file is NOT written when the env dir is set.
      assert.strictEqual(fs.existsSync(path.join(projectRoot, 'tests', '.quarantine-streaks.json')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------------------------------------
// A RELEASE MUST NOT OUTLIVE ITS FIX. When the never_block responder reverts a
// fix C, the quarantine releases that relied on C have already lifted their rows off main; the revert
// must put them back. The rule forbids mixing the ledger edit with the revert's code, so the rows ride an
// ISOLATED companion job (`auto-quarantine.js#reintroduceReleased`) enqueued beside the revert.
// -------------------------------------------------------------------------------------------------
S.describe('a revert re-quarantines what its fix released', () => {
  S.test('releasedRowsDependingOn reads the rows a fix\'s releases lifted, and reintroduceReleased puts them back in an isolated commit', async () => {
    const green = pgitIn.entryFor('tests/x.test.js', 'the flaky case');
    const world = S.mkWorld();
    // The row is quarantined...
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([green]), 'quarantine the row');
    // ...the FIX lands (a code commit stamped with the red-fixer id)...
    S.commitFile(world.repo, 'lib/fix.js', 'module.exports = 1;\n', 'fix(ctm): the thing (red-fixer deadbeefdeadbeef)');
    const fix = pgitIn.head(world);
    // ...the RELEASE lifts the row, naming the same red-fixer id (the observed convention)...
    const release = S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([]), 'chore(quarantine): release tests/x.test.js (red-fixer deadbeefdeadbeef, isolated)');
    // ...and the responder reverts the fix.
    pgitIn.gitIn(world.repo, ['revert', '--no-edit', fix]);
    const revertTip = pgitIn.head(world);

    const rows = S.autoRevert.releasedRowsDependingOn(world.repo, { commit: fix, rev: revertTip });
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].ledger, S.CTM_LEDGER);
    assert.strictEqual(rows[0].entry.file, green.file);
    assert.strictEqual(rows[0].entry.test, green.test);
    assert.strictEqual(rows[0].release, release);

    const out = await S.autoQuarantine.reintroduceReleased(S.landingDir(world), world.repo, {
      tip: revertTip, rows, revertJobId: 'job-01',
    });
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    const companion = out[0];
    assert.strictEqual(companion.kind, 'quarantine');
    assert.strictEqual(companion.state, 'queued');
    assert.strictEqual(companion.quarantineOf.reintroduce, true);
    assert.strictEqual(companion.quarantineOf.revertJobId, 'job-01');
    assert.deepStrictEqual(
      companion.quarantineOf.entries.map((entry) => ({ file: entry.file, test: entry.test })),
      [{ file: green.file, test: green.test }],
    );
    // The companion commit changes EXACTLY the one ledger path (no code) and puts the row back.
    const changed = pgitIn.gitIn(world.repo, ['diff', '--name-only', `${companion.tip}^`, companion.tip]).split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [S.CTM_LEDGER]);
    const restored = JSON.parse(pgitIn.gitIn(world.repo, ['show', `${companion.tip}:${S.CTM_LEDGER}`]));
    assert.ok(restored.entries.some((entry) => entry.file === green.file && entry.test === green.test), JSON.stringify(restored));
    // Enqueued through the queue's own writer, once.
    assert.strictEqual(S.jobs(world).length, 1);

    // Idempotent: the same (revert job, rows) pair owns one ref, so a second attempt is `exists`.
    const again = await S.autoQuarantine.buildReintroduceCommit(world.repo, {
      tip: revertTip, ledger: S.CTM_LEDGER, entries: [green], revertJobId: 'job-01',
    });
    assert.strictEqual(again.skipped, 'exists');
  });

  S.test('a release that names no fix (the queue\'s own streak release) restores nothing', async () => {
    const green = pgitIn.entryFor('tests/y.test.js', 'another case');
    const world = S.mkWorld();
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([green]), 'quarantine the row');
    S.commitFile(world.repo, 'lib/other.js', 'module.exports = 2;\n', 'fix(ctm): unrelated code change');
    const fix = pgitIn.head(world);
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([]), 'land: release 1 quarantined case(s) (auto)');
    pgitIn.gitIn(world.repo, ['revert', '--no-edit', fix]);
    const revertTip = pgitIn.head(world);
    assert.deepStrictEqual(S.autoRevert.releasedRowsDependingOn(world.repo, { commit: fix, rev: revertTip }), []);
  });

  // -----------------------------------------------------------------------------------------------
  // The defect this closes. A fix request
  // had quarantined the peer-tunnel / phone-owner-upload-forward rows; a release
  // lifted them off main; the fix was then reverted and the reds came back. The responder saw
  // the fix request's own ref plus its LANDED job and answered `action:quarantine, reason:already_quarantined`
  // with an EMPTY `ledgerNotHonoured` — so NOTHING was re-added and the fence advanced V onto an uncovered
  // red. Coverage must be read from `git show <tip>:<ledger>`, never from the ref or the job that owns it.
  // -----------------------------------------------------------------------------------------------
  S.test('quarantine → release → revert → red: the responder re-quarantines, and never reports `already_quarantined`', async () => {
    const FIX_REQUEST = '0000000000000000';
    const row = pgitIn.entryFor('tests/x.test.js', 'the flaky case');
    const world = S.mkWorld();
    // 1) quarantined: the row is in the ledger, under this fix request's own ref, with a LANDED job —
    //    the "covered ref" the incident trusted.
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([row]), 'land: quarantine 1 case(s) for fix-request (auto)');
    const quarantinedTip = pgitIn.head(world);
    const ref = `refs/heads/land-quarantine/${FIX_REQUEST}-${S.CTM_PROJECT}`;
    pgitIn.gitIn(world.repo, ['update-ref', ref, quarantinedTip]);
    const landed = S.seedJob(world, { id: 'job-quarantine-1', branch: `land-quarantine/${FIX_REQUEST}`, tip: quarantinedTip });
    S.queue.updateJob(S.landingDir(world), landed.id, {
      state: 'landed',
      quarantineOf: { ref, branch: `land-quarantine/${FIX_REQUEST}`, ledger: S.CTM_LEDGER, fixRequestId: FIX_REQUEST, verifierTip: quarantinedTip },
    });
    // 2) the FIX lands, 3) the RELEASE lifts the row, 4) the fix is REVERTED — the red is back at the tip.
    S.commitFile(world.repo, 'lib/fix.js', 'module.exports = 1;\n', 'fix(ctm): the thing (red-fixer deadbeefdeadbeef)');
    const fix = pgitIn.head(world);
    S.commitFile(world.repo, S.CTM_LEDGER, pgitIn.ledgerText([]), 'chore(quarantine): release tests/x.test.js (red-fixer deadbeefdeadbeef, isolated)');
    pgitIn.gitIn(world.repo, ['revert', '--no-edit', fix]);
    const tip = pgitIn.head(world);
    // The premise the responder must read: the TIP ledger does not carry the row (the release lifted it,
    // the revert did not put it back), even though the ref and its landed job are still there.
    assert.deepStrictEqual(JSON.parse(pgitIn.gitIn(world.repo, ['show', `${tip}:${S.CTM_LEDGER}`])).entries, []);
    assert.strictEqual(pgitIn.gitIn(world.repo, ['rev-parse', ref]).trim(), quarantinedTip, 'the quarantine ref is untouched');

    // The responder's own executor, exactly as `never-block-settle.js#executeDecision` calls it.
    const out = await S.autoQuarantine.execute({
      ctx: { root: S.landingDir(world), cwd: world.repo },
      due: { tip },
      decision: {
        action: 'quarantine',
        reason: 'main_red',
        units: [{ kind: 'test', phase: '', file: `${S.CTM_DIR}/tests/x.test.js`, cases: [row.test], paths: [] }],
        entries: [{ file: `${S.CTM_DIR}/tests/x.test.js`, test: row.test }],
        members: [],
      },
      fixRequestId: FIX_REQUEST,
    });
    // A NEW job was built under a fresh `-r<N>` ref, so the row is quarantined again — never a false
    // `already_quarantined` (which needs `jobId:null` + a covered refusal) standing in for real coverage.
    assert.ok(out.jobId, JSON.stringify(out));
    assert.strictEqual(out.requarantined, true, JSON.stringify(out));
    assert.strictEqual(out.jobs.length, 1, JSON.stringify(out));
    assert.strictEqual(out.jobs[0].ref, `${ref}-r2`);
    assert.ok(!out.refusals, 'nothing was refused: the released row is quarantined again, not waved through');
    // The rebuild changes EXACTLY the one ledger path, and puts the row back.
    const job = S.jobById(world, out.jobId);
    assert.strictEqual(job.kind, 'quarantine');
    const changed = pgitIn.gitIn(world.repo, ['diff', '--name-only', `${job.tip}^`, job.tip]).split('\n').filter(Boolean);
    assert.deepStrictEqual(changed, [S.CTM_LEDGER]);
    const restored = JSON.parse(pgitIn.gitIn(world.repo, ['show', `${job.tip}:${S.CTM_LEDGER}`]));
    assert.ok(restored.entries.some((entry) => entry.test === row.test), JSON.stringify(restored));

    // The fence-protective consequence available today: with this quarantine QUEUED, the next verify tick
    // is HELD (`verify-quarantine.js#holdForQuarantine`) instead of gating — and advancing V — on the
    // uncovered red. (The advance ITSELF is decided by the pure `fence-decision.js`, which never reads the
    // responder’s reason.)
    const previous = process.env.LAND_VERIFY_QUARANTINE_AWARE;
    process.env.LAND_VERIFY_QUARANTINE_AWARE = '1';
    try {
      assert.strictEqual(S.verifyQuarantine.holdForQuarantine({ root: S.landingDir(world) }, { target: 'main' }, { sinceMs: 0 }), true);
    } finally {
      if (previous === undefined) delete process.env.LAND_VERIFY_QUARANTINE_AWARE;
      else process.env.LAND_VERIFY_QUARANTINE_AWARE = previous;
    }
  });
});