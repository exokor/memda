'use strict';
// incident: the landing runner kept running landing code OLDER than main.
//
// A long-lived `node <ctm>/bin/land.js run` process (started 11:24) was still draining at 18:00 while
// main took a fix to `tools/quarantine-release-guard.js` at 16:17. That guard is loaded LAZILY by
// `lib/landing/gate.js#loadReleaseGuard` (`require('../../../../tools/quarantine-release-guard')`), so
// the running process kept the 11:24 copy in its module cache — but `landingCodeRevision` only
// fingerprinted `packages/ctm/lib/landing` and `packages/ctm/bin/land.js`, so `shouldHandOff` never
// saw the guard move and the runner never handed off. Both its admission
// (`quarantine-release-admission.js#refusalForMember`) and the automatic sweep
// (`queue-holds.js#releaseFenceHolds`) kept refusing a release the CURRENT guard accepts.
//
// This file pins the fix: the runner's landing-code revision must move when the FENCE files the runner
// loads (`tools/quarantine-release-guard.js` and its load-time closure) change on the target, so
// `shouldHandOff` reports a hand-off — while an unrelated change (a README, a non-fence tool) still
// does NOT move it (the fingerprint stays a fingerprint of the code the runner executes, never of the
// whole repository).
//
// SCRATCH repositories only, built through tests/helpers/landing-world.js (its own identity, host git
// config off, temp dirs and teardown). `landingCodeRevision` drives REAL `git` processes through
// `lib/landing/git.js`, so this file's own signal puts it in `tests/` beside the other landing fixtures
// that spawn git (e.g. tests/landing-gate-quarantine.test.js) — not a bare `node --test`.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { landingCodeRevision, shouldHandOff, FENCE_GUARD_FILES } = require('../lib/landing/runner-code');

const world = createWorldRegistry();

// Every layout name comes from the layout table / the bin-dir probe, never from a literal: the OSS
// export moves this project's directory and renames `bin/`, so a fixture that spells them would be red
// there (tools/layout-literal-lint.js) and would also model the wrong tree.
const CTM_DIR = projectDirs().ctm;
const RUNNER_REL = path.join(CTM_DIR, path.basename(path.dirname(require.resolve('../bin/land.js'))), 'land.js');
const LANDING_LIB_REL = path.join(CTM_DIR, 'lib', 'landing');

// The guard the incident was about, named from the module's OWN exported list (so the test spells no
// repo-root layout literal and cannot drift from what the fingerprint covers).
const GUARD_REL = FENCE_GUARD_FILES.find((rel) => rel.endsWith('quarantine-release-guard.js'));
// A fence file in the guard's LOAD-TIME closure but not the guard itself (the same class of miss).
const GUARD_DEP_REL = FENCE_GUARD_FILES.find((rel) => rel.endsWith('quarantine-lib.js'));

function scratchRepo(name) {
  const base = fs.realpathSync(world.mkTmp(`runner-code-stale-guard-${name}-`));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  world.initRepo(repo);
  return repo;
}

// The three paths `landingCodeRevision` requires to answer at all (its two core components) plus the
// guard, so a guard commit is the ONLY thing that can move the revision below.
function committedTree(repo) {
  world.commitFile(repo, RUNNER_REL, '// runner v1\n', 'base runner');
  world.commitFile(repo, path.join(LANDING_LIB_REL, 'git.js'), '// landing lib v1\n', 'landing lib');
  world.commitFile(repo, GUARD_REL, '// guard v1\n', 'guard v1');
}

after(async () => {
  await world.cleanup();
});

describe('the runner code revision covers the release-fence files it loads', () => {
  test('a guard fix committed on the target moves the revision and forces a hand-off', () => {
    assert.ok(GUARD_REL, 'the guard is part of the covered set');
    const repo = scratchRepo('guard');
    committedTree(repo);

    const start = landingCodeRevision(repo);
    assert.strictEqual(typeof start, 'string', 'the baseline tree answers with a revision');

    // The incident: main takes a fix to the guard, and nothing else.
    world.commitFile(repo, GUARD_REL, '// guard v2: the fix that landed on main\n', 'fix(quarantine-release-guard): R1 skips a released row');
    const now = landingCodeRevision(repo);
    assert.notStrictEqual(now, start, 'a guard-only commit moves the code the runner executes');
    assert.strictEqual(shouldHandOff(start, now), true, 'and a runner that loaded guard v1 hands off');
  });

  test('a change to a file the guard loads at load time also moves it', () => {
    assert.ok(GUARD_DEP_REL, 'the guard closure is part of the covered set');
    const repo = scratchRepo('guard-dep');
    committedTree(repo);
    const start = landingCodeRevision(repo);

    world.commitFile(repo, GUARD_DEP_REL, '// quarantine-lib v2\n', 'a fence-dependency fix');
    assert.strictEqual(shouldHandOff(start, landingCodeRevision(repo)), true, 'the closure is covered too');
  });

  test('an unrelated commit — a README, a non-fence tool — does NOT move it', () => {
    const repo = scratchRepo('unrelated');
    committedTree(repo);
    const start = landingCodeRevision(repo);

    world.commitFile(repo, 'README.md', 'notes\n', 'docs');
    assert.strictEqual(landingCodeRevision(repo), start, 'docs never force a hand-off');

    // A repo-root tool that is NOT part of the fence: covered by neither this list nor lib/landing.
    world.commitFile(repo, path.join(path.dirname(GUARD_REL), 'dev.sh'), '#!/bin/sh\necho hi\n', 'a dev tool');
    assert.strictEqual(landingCodeRevision(repo), start, 'unrelated tools are not the runner code');
  });

  test('the landing-library and CLI components still move it (the pre-existing fingerprint)', () => {
    const repo = scratchRepo('landing');
    committedTree(repo);
    const start = landingCodeRevision(repo);

    world.commitFile(repo, path.join(LANDING_LIB_REL, 'runner-code.js'), '// lib v2\n', 'a landing-lib commit');
    const afterLib = landingCodeRevision(repo);
    assert.notStrictEqual(afterLib, start, 'a lib/landing commit still moves it');

    world.commitFile(repo, RUNNER_REL, '// runner v2\n', 'a CLI commit');
    assert.notStrictEqual(landingCodeRevision(repo), afterLib, 'a bin/land.js commit still moves it');
  });

  test('a checkout with no landing tree at all still answers null ("cannot tell", never a hand-off)', () => {
    const repo = scratchRepo('incomplete');
    // The guard and the CLI exist, but there is no lib/landing tree at HEAD...
    world.commitFile(repo, RUNNER_REL, '// runner v1\n', 'runner without a landing lib');
    world.commitFile(repo, GUARD_REL, '// guard v1\n', 'guard without a landing lib');
    assert.strictEqual(landingCodeRevision(repo), null, 'no landing lib at HEAD is still null');
    assert.strictEqual(shouldHandOff(null, 'a'), false, 'and null never stops a runner');
  });
});
