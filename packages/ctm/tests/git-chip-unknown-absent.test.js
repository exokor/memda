'use strict';

// @test-inputs: ../public/index.html ../public/m/app.js ../public/js/git-count-text.js ../public/js/reviews.js ../public/js/app/worktrees-panel/parts/01.js ../lib/session-standup.js ../lib/git-count-values.js ../lib/review-repo-registry.js

// Every renderer that shows a git
// count renders NOTHING when the count is unknown, and the phone and the desktop print the
// SAME title for the same payload because both call the ONE helper.
//
// The renderers are classic-script functions with no module boundary, so each case slices the REAL
// shipped source of the function under test and runs it inside a vm/`new Function` with stubs — the
// same technique the panel's own tests use (tests/worktree-ui.test/parts/01-load-phone.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CTM = path.join(__dirname, '..');
const GitCountText = require('../public/js/git-count-text.js');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');

function read(rel) {
  return fs.readFileSync(path.join(CTM, rel), 'utf8');
}

// The source text from `startMarker` up to (not including) `endMarker`. Both are unique substrings.
function slice(file, startMarker, endMarker) {
  const source = read(file);
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing "${startMarker}" in ${file}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing "${endMarker}" after "${startMarker}" in ${file}`);
  return source.slice(start, end);
}

// --- the worktrees panel (public/js/app/worktrees-panel/parts/01.js) ------------------

function loadWorktreePanel() {
  const source = slice(
    'public/js/app/worktrees-panel/parts/01.js',
    'function _wtCounted(value) {',
    'function _wtActionStyle(tone) {',
  );
  return new Function(`${source}\nreturn { _wtCounted, _wtVsMainText, _wtMainRemoteText };`)();
}

test('the worktrees panel "vs main" metric shows no number when ahead/behind are unknown', () => {
  const panel = loadWorktreePanel();
  assert.equal(panel._wtVsMainText({}), 'unknown');
  assert.equal(panel._wtVsMainText({ ahead: null, behind: null }), 'unknown');
  assert.equal(panel._wtVsMainText({ ahead: undefined, behind: '' }), 'unknown');
  // One known side still names the other as unknown — never a fabricated 0.
  assert.equal(panel._wtVsMainText({ ahead: 3, behind: null }), '+3 / -?');
  assert.equal(panel._wtVsMainText({ ahead: 0, behind: 2 }), '+0 / -2');
  assert.equal(panel._wtVsMainText({ ahead: 0, behind: 0 }), '+0 / -0');
  for (const text of [panel._wtVsMainText({}), panel._wtVsMainText({ ahead: 3, behind: null })]) {
    assert.doesNotMatch(text, /undefined|NaN/, 'never "+undefined" / "+NaN"');
  }
});

test('the worktrees panel main-upstream line never prints +undefined', () => {
  const panel = loadWorktreePanel();
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'ahead' }), 'main upstream unknown');
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'ahead', summary: 'custom' }), 'custom');
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'behind', behind: null }), 'main upstream unknown');
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'diverged', ahead: 2, behind: null }), 'main upstream unknown');
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'ahead', ahead: 2 }), 'main +2 unpushed');
  assert.equal(panel._wtMainRemoteText({ remote: 'origin/main', state: 'diverged', ahead: 2, behind: 1 }), 'main diverged from origin/main (+2 / -1)');
});

// --- standup evidence line (lib/session-standup.js) ------------------------------------------

function loadStandupEvidence() {
  // The count readers moved to lib/git-count-values.js when session-standup.js shrank to its size
  // ceiling; bind the module's real `worktreeCounts` into the sliced `worktreeEvidence`.
  const { worktreeCounts } = require('../lib/git-count-values.js');
  const source = slice('lib/session-standup.js', 'function worktreeEvidence(worktree) {', 'function hasReviewableWork(');
  return new Function('worktreeCounts', `${source}\nreturn { worktreeEvidence };`)(worktreeCounts);
}

test('a standup worktree line renders no digit for an unknown count', () => {
  const { worktreeEvidence } = loadStandupEvidence();
  assert.equal(worktreeEvidence(null), '');
  // Every count absent → no number at all (no "0 dirty", no "0 unmerged").
  assert.equal(worktreeEvidence({ branch: 'lane-x' }), '');
  assert.equal(worktreeEvidence({ branch: 'lane-x', summary: 'carried summary' }), 'worktree carried summary');
  // This line only reports EVIDENCE: a known 0 is "nothing to report" (the pre-existing renderer
  // suppresses falsy parts), so it renders no digit either — but never because a value was coerced.
  assert.equal(worktreeEvidence({ dirtyFiles: 0, untrackedFiles: 0, unmergedCommits: 0 }), '');
  assert.equal(worktreeEvidence({ trackedDirtyFiles: 2 }), 'worktree 2 dirty');
  // With the tracked/untracked split unknown the KNOWN dirty total is reported as-is (the old code
  // subtracted a coerced `untrackedFiles || 0`); the split is derived only when both sides are known.
  assert.equal(worktreeEvidence({ dirtyFiles: 5, trackedDirtyFiles: null, untrackedFiles: null }), 'worktree 5 dirty');
  assert.equal(worktreeEvidence({ dirtyFiles: 5, trackedDirtyFiles: null, untrackedFiles: 1 }), 'worktree 4 dirty, 1 untracked');
  for (const text of [worktreeEvidence({ branch: 'x' }), worktreeEvidence({ dirtyFiles: null, untrackedFiles: null, unmergedCommits: null })]) {
    assert.doesNotMatch(text, /\d/, 'no digit when every count is unknown');
  }
});

// --- review repo card (lib/review-repo-registry.js) ------------------------------------------

function loadBuildCard() {
  const source = slice('lib/review-repo-registry.js', 'function _cardKey(row) {', 'function _memoCard(');
  const sandbox = {
    path,
    _parseStatusJson: (row) => row.status_json || {},
  };
  return new Function('path', '_parseStatusJson', `${source}\nreturn { _buildCard };`)(sandbox.path, sandbox._parseStatusJson);
}

test('a review repo card keeps ahead/behind null when the status omits them', () => {
  const { _buildCard } = loadBuildCard();
  const absent = _buildCard({ path: '/r/example-repo', status_json: { branch: 'main' } });
  assert.equal(absent.ahead, null);
  assert.equal(absent.behind, null);
  const known = _buildCard({ path: '/r/example-repo', status_json: { branch: 'main', ahead: 0, behind: 3 } });
  assert.equal(known.ahead, 0);
  assert.equal(known.behind, 3);
});

// The WRITE side of the registry (lib/review-repo-registry.js:905-914): what statusV2 hands it is
// what the card later reads back through _buildCard, so an unmeasured ahead/behind must be PERSISTED
// as null — a `Number(x) || 0` there would fabricate the 0 the card then draws. Driven through the REAL
// registry with an injected fake db/gitRead, the same harness the card-memo test uses.
function buildReviewRegistry({ rows, gitRead }) {
  const writes = [];
  const registry = createReviewRepoRegistry({
    db: {
      listReviewRepos: () => rows,
      updateReviewRepoStatus: async (repoPath, patch) => { writes.push({ repoPath, patch }); },
      upsertReviewRepo: async () => {},
      deleteReviewRepo: async () => {},
    },
    gitRead,
    sessionFeed: async () => ({ entries: [], stale: false }),
    readSources: () => ({ auto: true, roots: [], hidden: [] }),
    broadcast: () => {},
    now: () => 10,
  }, {
    watch: () => ({ close() {}, on() {}, unref() {} }),
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    sweepIntervalMs: 3_600_000,
  });
  return { registry, writes };
}

function reviewRowFor(repoPath, statusJson) {
  return {
    path: repoPath, kind: 'primary', repo_root: repoPath, git_dir: '',
    source: 'sessions', admitted: 1, reject_reason: '',
    first_seen: '2026-01-01T00:00:00.000Z', last_seen: '2026-01-01T00:00:00.000Z',
    last_session_at: '', status_key: 'k1', status_json: statusJson, status_at: 10,
  };
}

async function refreshWithStatusV2(statusV2) {
  const repoPath = '/repos/unknown-ab';
  const { registry, writes } = buildReviewRegistry({
    rows: [reviewRowFor(repoPath, JSON.stringify({ branch: 'main', upstream: 'origin/main' }))],
    gitRead: async (op) => {
      if (op === 'statusV2') return statusV2;
      throw new Error(`unexpected gitRead op ${op}`);
    },
  });
  try {
    registry.snapshot(); // admit the row into the mirror so refresh() resolves the target
    await registry.refresh({ project: repoPath, force: true });
  } finally { registry.close(); }
  return writes;
}

test('the registry WRITE side persists an unmeasured ahead/behind as null, never a 0', async () => {
  const writes = await refreshWithStatusV2({
    branch: 'main', upstream: 'origin/main', changed: 0, untracked: 0, wtSig: 's', staged: 0, unstaged: 0,
  });
  assert.equal(writes.length, 1, 'one status write for the refreshed repo');
  const persisted = JSON.parse(writes[0].patch.status_json);
  assert.equal(persisted.ahead, null, 'an unmeasured ahead is persisted null');
  assert.equal(persisted.behind, null, 'an unmeasured behind is persisted null');
});

test('the registry WRITE side keeps a measured ahead/behind as the number it was given', async () => {
  const writes = await refreshWithStatusV2({
    branch: 'main', upstream: 'origin/main', ahead: 0, behind: 3, changed: 0, untracked: 0, wtSig: 's', staged: 0, unstaged: 0,
  });
  assert.equal(writes.length, 1, 'one status write for the refreshed repo');
  const persisted = JSON.parse(writes[0].patch.status_json);
  assert.equal(persisted.ahead, 0, 'a measured 0 stays 0');
  assert.equal(persisted.behind, 3, 'a measured behind stays its number');
});

// --- review project card (public/js/reviews.js) ----------------------------------------------

function reviewAheadBehind(p) {
  const block = slice(
    'public/js/reviews.js',
    'const aheadBehind = p.upstream',
    'const branchChip',
  );
  const escAttr = (value) => String(value);
  const info = { repoName: 'example-repo' };
  return new Function('p', 'escAttr', 'info', `${block}\nreturn aheadBehind;`)(p, escAttr, info);
}

test('the review project card draws no ↑↓ when ahead/behind are unknown, and names upstream + repo', () => {
  assert.equal(reviewAheadBehind({ upstream: 'origin/main', path: '/r/example-repo' }), '');
  assert.equal(reviewAheadBehind({ upstream: 'origin/main', ahead: 2, path: '/r/example-repo' }), '');
  assert.equal(reviewAheadBehind({ upstream: 'origin/main', behind: 1, path: '/r/example-repo' }), '');
  const html = reviewAheadBehind({ upstream: 'origin/main', ahead: 0, behind: 3, path: '/r/example-repo' });
  assert.match(html, /↑0 ↓3/);
  assert.match(html, /relative to origin\/main in example-repo/, 'the title names the upstream and the repo');
});

// --- Phone and desktop print the SAME title for the same payload ----------------------

// The desktop title builder, extracted from the shipped index.html (`worktreeAttentionBadge`).
function desktopBadgeTitle(session) {
  const source = read('public/index.html');
  const start = source.indexOf('function workspaceTrackingAttentionStatus(tracking) {');
  const end = source.indexOf('function branchDisplayParts(', start);
  assert.ok(start >= 0 && end > start, 'worktreeAttentionBadge is present in index.html');
  const client = require('../public/js/session-workspace-tracking.js');
  const sandbox = {
    window: { CTMGitCountText: GitCountText, CTMLandingChipText: { queueText: () => '', titleText: () => '' } },
    SessionWorkspaceTracking: { trackingForSession: (s) => s.meta.workspaceTracking, present: client.present },
    escHtml: (value) => String(value),
    activeSessionBranchName: () => '',
  };
  const fn = vm.runInNewContext(`${source.slice(start, end)}\nthis.badge = worktreeAttentionBadge;`, sandbox);
  void fn;
  return sandbox.badge(session);
}

// The phone title builder, extracted from the shipped public/m/app.js.
function phoneDiffTitle(card) {
  const appSource = read('public/m/app.js');
  const start = appSource.indexOf('function isMainBranch(branch, wt) {');
  const end = appSource.indexOf('function worktreeFinishTarget(', start);
  assert.ok(start >= 0 && end > start, 'the phone diff helpers are present in m/app.js');
  const sandbox = { window: { CTMGitCountText: GitCountText } };
  vm.runInNewContext(
    `${appSource.slice(start, end)}\nthis.diffTitle = (c) => window.CTMGitCountText.diffCountTitle(sessionWorktreeDiff(c));`,
    sandbox,
  );
  return sandbox.diffTitle(card);
}

test('the phone row/sheet title is the desktop title for the same payload', () => {
  const worktreeStatus = {
    branch: 'lane-x', repoRoot: '/home/me/ws/example-repo', ownRepoRoot: '/home/me/ws/project',
    home: '/home/me', baseRef: 'origin/main', headOid: null,
    dirtyFiles: 0, trackedDirtyFiles: 0, untrackedFiles: 0, unmergedCommits: 2,
  };
  const expected = 'Last worked in ~/ws/example-repo\n2 commits on lane-x not on origin/main in example-repo';

  // Desktop: a tracking snapshot whose comparison is the "patches" kind with a known count.
  const tracking = {
    ownRepoRoot: '/home/me/ws/project',
    home: '/home/me',
    workspaceKey: 'k',
    workspaceIncarnation: 'i',
    git: {
      state: 'known', freshness: 'fresh', workspaceKey: 'k', workspaceIncarnation: 'i',
      checkout: { kind: 'branch', branch: 'lane-x', oid: 'abc1234' },
      tracked: { state: 'known', dirtyPaths: 0 },
      integration: { state: 'known', patchUniqueCommits: 2, baseRef: 'origin/main', repoRoot: '/home/me/ws/example-repo', baseTarget: 'main', mergeEffect: 'changes' },
    },
    selection: { workspaceKey: 'k', workspaceIncarnation: 'i', path: '/home/me/ws/example-repo', phase: 'active' },
    history: [],
  };
  // Drive the real desktop presenter + badge through the real client module.
  const client = require('../public/js/session-workspace-tracking.js');
  const view = client.present(tracking);
  assert.equal(view.comparison.kind, 'patches');
  assert.equal(view.comparison.count, 2);
  assert.equal(view.ownRepoRoot, '/home/me/ws/project');
  assert.equal(view.home, '/home/me');

  const desktopHtml = desktopBadgeTitle({ meta: { workspaceTracking: tracking } });
  const desktopTitle = /title="([^"]*)"/.exec(desktopHtml)?.[1];
  const phoneTitle = phoneDiffTitle({ id: 's1', worktreeStatus });
  assert.equal(desktopTitle, expected);
  assert.equal(phoneTitle, expected);
  assert.equal(phoneTitle, desktopTitle, 'one payload, the same title on both surfaces');
});
