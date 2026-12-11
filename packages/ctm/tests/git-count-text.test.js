'use strict';

// @test-inputs: ../public/js/git-count-text.js

// The ONE source for a git
// count chip's text, shared by the desktop dashboard and the phone. The helper is pure, so this file
// exercises it directly -- browser and phone call it with the same arguments (proven in
// git-chip-unknown-absent.test.js by running both renderers against one payload).

const test = require('node:test');
const assert = require('node:assert/strict');

const GitCountText = require('../public/js/git-count-text.js');

test('count() accepts only a real, non-negative integer — never coerces', () => {
  assert.equal(GitCountText.count(0), 0, 'a genuine 0 is a known count');
  assert.equal(GitCountText.count(3), 3);
  assert.equal(GitCountText.count(42), 42);
  for (const bad of [undefined, null, '', NaN, -1, -0.5, 1.5, '2', '0', Infinity, -Infinity, true, false, {}, [], () => {}]) {
    assert.equal(GitCountText.count(bad), null, `${String(bad)} must read null, never a number`);
  }
});

test('title() is exactly "" when the count is unknown', () => {
  for (const n of [undefined, null, '', NaN, -3, 2.5, '7']) {
    assert.equal(
      GitCountText.title({ n, head: { branch: 'lane-x' }, base: 'origin/main', repoRoot: '/r/example-repo' }),
      '',
      `n=${String(n)} renders no title`,
    );
  }
});

test('the title names head, base and repo; singular for 1, plural otherwise', () => {
  const base = { head: { branch: 'lane-x' }, base: 'origin/main', repoRoot: '/home/me/ws/example-repo' };
  assert.equal(GitCountText.title({ n: 1, ...base }), '1 commit on lane-x not on origin/main in example-repo');
  assert.equal(GitCountText.title({ n: 2, ...base }), '2 commits on lane-x not on origin/main in example-repo');
  assert.equal(GitCountText.title({ n: 0, ...base }), '0 commits on lane-x not on origin/main in example-repo');
});

test('" in <repo>" is omitted when there is no repoRoot; base falls back to "configured base"', () => {
  assert.equal(
    GitCountText.title({ n: 3, head: 'lane-x', base: 'main' }),
    '3 commits on lane-x not on main',
  );
  assert.equal(
    GitCountText.title({ n: 1, head: 'lane-x' }),
    '1 commit on lane-x not on configured base',
  );
});

test('a detached head reads "detached HEAD <oid7>"', () => {
  assert.equal(
    GitCountText.title({ n: 2, head: { oid: '4f13a92deadbeef' }, base: 'origin/main', repoRoot: '/r/example-repo' }),
    '2 commits on detached HEAD 4f13a92 not on origin/main in example-repo',
  );
  // A branch name always wins over the oid when both are present.
  assert.equal(
    GitCountText.title({ n: 1, head: { branch: 'lane-x', oid: '4f13a92deadbeef' }, base: 'origin/main', repoRoot: '/r/example-repo' }),
    '1 commit on lane-x not on origin/main in example-repo',
  );
});

test('the foreign fixture reads "Last worked in ~/ws/example-repo" then the count line', () => {
  const title = GitCountText.title({
    n: 2,
    head: { branch: 'lane-x' },
    base: 'origin/main',
    repoRoot: '/home/example-user/ws/example-repo',
    foreignOf: '/home/example-user/ws/project',
    home: '/home/example-user',
  });
  assert.equal(title, 'Last worked in ~/ws/example-repo\n2 commits on lane-x not on origin/main in example-repo');
});

test('without a home the foreign path stays absolute; a non-foreign payload never gets the line', () => {
  assert.equal(
    GitCountText.title({ n: 2, head: 'lane-x', base: 'origin/main', repoRoot: '/home/me/ws/example-repo', foreignOf: '/home/me/ws/project' }),
    'Last worked in /home/me/ws/example-repo\n2 commits on lane-x not on origin/main in example-repo',
  );
  assert.equal(
    GitCountText.title({ n: 2, head: 'lane-x', base: 'origin/main', repoRoot: '/home/me/ws/example-repo', foreignOf: null }),
    '2 commits on lane-x not on origin/main in example-repo',
  );
  // home with a trailing slash still shortens cleanly.
  assert.equal(
    GitCountText.title({ n: 1, head: 'lane-x', base: 'main', repoRoot: '/home/me/ws/x', foreignOf: '/other', home: '/home/me/' }),
    'Last worked in ~/ws/x\n1 commit on lane-x not on main in x',
  );
});

test('patchEquivalence === false appends the dedupe caveat; true/undefined do not', () => {
  const base = { n: 4, head: 'lane-x', base: 'main or origin/main', repoRoot: '/r/example-repo' };
  assert.equal(
    GitCountText.title({ ...base, patchEquivalence: false }),
    '4 commits on lane-x not on main or origin/main in example-repo (patch-equivalent commits not deduplicated)',
  );
  assert.equal(GitCountText.title({ ...base, patchEquivalence: true }), '4 commits on lane-x not on main or origin/main in example-repo');
  assert.equal(GitCountText.title({ ...base }), '4 commits on lane-x not on main or origin/main in example-repo');
});

test('firstKnownCount() walks fallback names but a KNOWN 0 never falls through', () => {
  assert.equal(GitCountText.firstKnownCount(), null, 'no operands is unknown');
  assert.equal(GitCountText.firstKnownCount(undefined, null, ''), null, 'absent fields stay null');
  assert.equal(GitCountText.firstKnownCount(0), 0, 'a known 0 is a value');
  assert.equal(GitCountText.firstKnownCount(0, 5), 0, 'a known 0 wins over a later count');
  assert.equal(GitCountText.firstKnownCount(undefined, 5, 0), 5, 'the first KNOWN count wins');
  // Non-number junk is skipped exactly as count() would reject it — never coerced.
  assert.equal(GitCountText.firstKnownCount('2', -1, 2.5, 3), 3);
});

test('diffCountTitle() builds title() from a phone sessionWorktreeDiff() shape', () => {
  const diff = {
    branch: 'lane-x', headOid: '4f13a92deadbeef', baseRef: 'origin/main',
    repoRoot: '/home/me/ws/example-repo', foreignOf: '/home/me/ws/project', home: '/home/me',
    unmergedCommits: 2,
  };
  assert.equal(
    GitCountText.diffCountTitle(diff),
    'Last worked in ~/ws/example-repo\n2 commits on lane-x not on origin/main in example-repo',
  );
  // A detached head (no branch) reads the oid; an unknown count renders nothing.
  assert.equal(
    GitCountText.diffCountTitle({ ...diff, branch: '', unmergedCommits: 1 }),
    'Last worked in ~/ws/example-repo\n1 commit on detached HEAD 4f13a92 not on origin/main in example-repo',
  );
  assert.equal(GitCountText.diffCountTitle({ ...diff, unmergedCommits: null }), '');
});

test('the UMD surface matches on both lanes (window and module.exports are the same object)', () => {
  assert.equal(typeof GitCountText.count, 'function');
  assert.equal(typeof GitCountText.title, 'function');
  assert.equal(typeof GitCountText.firstKnownCount, 'function');
  assert.equal(typeof GitCountText.diffCountTitle, 'function');
  assert.ok(Object.isFrozen(GitCountText));
});
