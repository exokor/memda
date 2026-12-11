'use strict';
// @test-inputs: ../lib/landing/submit.js ../lib/landing/git.js

// `land submit` accepted a branch that stood at the
// landing target's own tip (the author's commit had not finished), and the failure only surfaced on
// the FORWARD path — `lib/landing/forward.js#buildPacket` runs `git bundle create … refs/heads/<branch>
// --not <base>` and git refuses an EMPTY range ("Refusing to create empty bundle"), so the job failed
// `forward_failed` long after the author walked away. `submit.assertCommitsPastTarget` decides the
// same condition at submit time, where the author is still standing there.
//
// The check must never refuse for any reason other than a PROVEN-empty branch, so every unresolvable
// input (a target ref that does not resolve, a `rev-list` that did not run) fails OPEN.
//
// Tier: unit. Every fixture is a REAL throwaway git repository built through the shared fixture helper
// (`tests/helpers/git-repo-fixture.js` owns the only spawn call, so this file stays unit-tier) and the
// one git seam case injects its runner outright.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeRepoTracker } = require('./helpers/git-repo-fixture');
const { runGitRaw } = require('../lib/landing/git');
const submit = require('../lib/landing/submit');

const tracker = makeRepoTracker();
after(() => tracker.cleanup());

/** The subset of the target policy this check reads (`landing.target` / `landing.publish.remote`). */
function config(overrides = {}) {
  return { target: 'main', configDir: '.', gates: [{ name: 'sentinel' }], regenerate: [], refresh: [], ...overrides };
}

const headOf = (repo) => repo.git('rev-parse', 'HEAD').trim();

/** A commit of its own on the CURRENT branch; returns the new tip. */
function commit(repo, name, message = 'work') {
  fs.writeFileSync(path.join(repo.dir, name), `${message}\n`);
  repo.git('add', name);
  repo.git('commit', '-q', '-m', message);
  return headOf(repo);
}

/** The refusal thrown for `args`, or null — a helper so a case can assert BOTH directions cheaply. */
function refusal(args) {
  try {
    // land.js uses the return value as the submitted tip, so every non-refusing path must return it unchanged.
    assert.equal(submit.assertCommitsPastTarget(args), args.tip);
    return null;
  } catch (error) {
    return error;
  }
}

describe('assertCommitsPastTarget: the submit-time empty-branch refusal', () => {
  test('the check is exported from lib/landing/submit.js', () => {
    assert.equal(typeof submit.assertCommitsPastTarget, 'function');
  });

  test('a branch AT the target tip is refused with no_commits_to_land and the "did the commit finish?" remedy', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-a-' });
    repo.git('checkout', '-q', '-b', 'feat'); // created AT main: no commit of its own yet
    const tip = repo.git('rev-parse', 'feat').trim();

    const error = refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip });

    assert.ok(error, 'the submit is refused');
    assert.equal(error.code, 'no_commits_to_land');
    // The message names the branch, the short tip, the ref that contains it, and the one remedy.
    assert.equal(
      error.message,
      `no commits to land: feat@${tip.slice(0, 12)} is already contained in refs/heads/main; did the commit finish?`,
    );
    assert.equal(error.branch, 'feat');
    assert.equal(error.tip, tip);
    assert.equal(error.targetRef, 'refs/heads/main');
  });

  test('one commit past the target is admitted', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-b-' });
    repo.git('checkout', '-q', '-b', 'feat');
    const tip = commit(repo, 'work.txt');

    assert.equal(refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip }), null, 'a branch with a commit of its own lands');
  });

  test('a target that does not resolve is NOT a refusal (fail open)', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-c-' });
    repo.git('checkout', '-q', '-b', 'feat');
    const tip = repo.git('rev-parse', 'feat').trim();

    // The named target branch does not exist in this repository.
    assert.equal(refusal({ cwd: repo.dir, config: config({ target: 'no-such-target' }), branch: 'feat', tip }), null);
    // …and neither does a config that names no target at all.
    assert.equal(refusal({ cwd: repo.dir, config: config({ target: '' }), branch: 'feat', tip }), null);
    assert.equal(refusal({ cwd: repo.dir, config: {}, branch: 'feat', tip }), null);
    assert.equal(refusal({ cwd: repo.dir, config: null, branch: 'feat', tip }), null);
  });

  test('a branch BEHIND the target (its tip is an ancestor of it) is refused — there is still nothing to land', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-d-' });
    const base = repo.git('rev-parse', 'main').trim();
    commit(repo, 'main.txt', 'the target moved on'); // main advances past the commit `feat` will stand on
    repo.git('branch', 'feat', base); // `feat` hangs at an ancestor of main, with no commit of its own

    const error = refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip: base });

    assert.ok(error, 'a branch with no commit past the target is refused');
    assert.equal(error.code, 'no_commits_to_land');
    assert.equal(error.targetRef, 'refs/heads/main');
    // Sanity: the branch really does carry nothing `main` lacks.
    assert.equal(repo.git('rev-list', '--count', 'refs/heads/main..refs/heads/feat').trim(), '0');
  });

  test('the REMOTE ref is preferred over the local target branch (the ref forward.js bundles against)', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-e-' });
    repo.git('checkout', '-q', '-b', 'feat');
    const tip = commit(repo, 'work.txt');
    // The mirror's view of the target has moved to the branch's own tip: `origin/main..feat` is empty
    // even though the LOCAL main still lacks the commit. forward.js#buildPacket would bundle nothing.
    repo.git('update-ref', 'refs/remotes/origin/main', tip);

    const error = refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip });

    assert.ok(error, 'the empty range against the remote ref is refused');
    assert.equal(error.code, 'no_commits_to_land');
    assert.equal(error.targetRef, 'refs/remotes/origin/main');
    // The same shape WITHOUT the remote ref is admitted — so the refusal above really is the remote
    // preference, not the local branch (which still lacks the commit).
    repo.git('update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip }), null);
    assert.equal(repo.git('rev-list', '--count', 'refs/heads/main..refs/heads/feat').trim(), '1');
  });

  test('a configured publish.remote is the one probed, and the local branch is the fallback', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-f-' });
    repo.git('checkout', '-q', '-b', 'feat');
    const base = repo.git('rev-parse', 'main').trim();
    const tip = commit(repo, 'work.txt');
    repo.git('update-ref', 'refs/remotes/origin/main', base); // present but NOT at the tip
    repo.git('update-ref', 'refs/remotes/upstream/main', tip);

    // `origin` is resolvable and says "one commit to land" → admitted, so the configured remote is not
    // what decided here.
    assert.equal(refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip }), null);
    // Pointed at the configured remote, the same branch is already contained → refused, naming it.
    const error = refusal({ cwd: repo.dir, config: config({ publish: { remote: 'upstream', branch: 'main' } }), branch: 'feat', tip });
    assert.ok(error, 'the configured remote ref is the one probed');
    assert.equal(error.targetRef, 'refs/remotes/upstream/main');
  });

  test('an injected run seam is used, and a rev-list that did not run fails OPEN', () => {
    const repo = tracker.make({ branch: 'main', prefix: 'ctm-landing-empty-g-' });
    repo.git('checkout', '-q', '-b', 'feat');
    const tip = repo.git('rev-parse', 'feat').trim(); // the refusable shape: feat IS main's tip
    const calls = [];
    // Every call except `rev-list` goes to the real runner (so the ref probe is genuine); the count
    // itself is made to fail, which is NOT evidence of an empty branch.
    const run = (cwd, args) => {
      calls.push(args.join(' '));
      return args[0] === 'rev-list' ? { status: 128, stdout: '', stderr: 'boom' } : runGitRaw(cwd, args);
    };

    assert.equal(refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip, run }), null, 'an unreadable count refuses nothing');
    // The remote ref is probed FIRST (the forward base), then the local target branch: both are real
    // probes against this repository, where neither ref is at the branch tip.
    assert.deepEqual(calls, [
      'rev-parse --verify --quiet refs/remotes/origin/main',
      'rev-parse --verify --quiet refs/heads/main',
      `rev-list --count refs/heads/main..${tip}`,
    ]);

    // A ref probe that does not resolve is the other fail-open path: rev-list is never even run.
    const unpromising = [];
    const missing = (cwd, args) => {
      unpromising.push(args.join(' '));
      return { status: 1, stdout: '', stderr: '' };
    };
    assert.equal(refusal({ cwd: repo.dir, config: config(), branch: 'feat', tip, run: missing }), null);
    assert.deepEqual(unpromising, ['rev-parse --verify --quiet refs/remotes/origin/main', 'rev-parse --verify --quiet refs/heads/main']);
  });
});
