// @test-inputs: ../../../public/index.html ../../../public/js/core/machine-owner-label.js ../../../public/js/core/session-commands.js ../../../public/js/machine-pool-hub-bridge.js ../../../public/js/machine-pool-shared.js ../../../public/js/new-session-machine-section.js ../../../public/js/new-session-worktree-gate.js ../../../public/m/app.js ../../../public/js/index/
'use strict';
const S = require('../state');
const loadPhone = require('../parts/01-load-phone');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');








{ const __split_t = require('../../helpers/dashboard-client-source'); S.readDashboardClientSource = __split_t.readDashboardClientSource; }
{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }
S.WorkspaceTracking = require('../../../public/js/session-workspace-tracking.js');
{ const __split_t = require('../../../lib/session-workspace-projection'); S.projectSessionWorkspaceTracking = __split_t.projectSessionWorkspaceTracking; S.workspaceTrackingCompatibility = __split_t.workspaceTrackingCompatibility; }

test('blocked worktree merge clicks show a toast instead of opening the modal', () => {
  const { context, elements, toasts } = loadPhone.loadMergeHelpers();

  context._wtOpenMergeOrExplain({
    branch: 'feature',
    sessionId: 's1',
    sessionLabel: 'active feature session',
    ahead: 1,
    unmergedCommits: 1,
  });

  assert.strictEqual(toasts.length, 1);
  assert.match(toasts[0].message, /Close the active session before merging/);
  assert.strictEqual(toasts[0].opts.title, 'Merge unavailable');
  assert.deepStrictEqual(elements.get('wt-merge-modal')?.classList.removed || [], []);
});

test('eligible worktree merge clicks still open the merge modal', () => {
  const { context, elements, toasts } = loadPhone.loadMergeHelpers();

  context._wtOpenMergeOrExplain({
    branch: 'feature',
    ahead: 1,
    behind: 0,
    dirtyFiles: 0,
    unmergedCommits: 1,
  });

  assert.strictEqual(toasts.length, 0);
  assert.strictEqual(elements.get('wt-merge-summary').textContent, 'Merge "feature" into main.');
  assert.strictEqual(elements.get('wt-merge-strategy').value, 'squash');
  assert.deepStrictEqual(elements.get('wt-merge-modal').classList.removed, ['hidden']);
  assert.deepStrictEqual({ ...context._wtModalState }, {
    branch: 'feature',
    name: 'feature',
    worktreeName: '',
    mode: 'merge',
    cwd: '/repo',
  });
});

test('idle active worktree sync opens guarded sync modal', () => {
  const { context, elements, toasts } = loadPhone.loadSyncHelpers();

  context._wtOpenSyncOrExplain({
    branch: 'feature',
    sessionId: 's1',
    sessionLabel: 'active feature session',
    activeSyncEligible: true,
    head: 'abc123',
    ahead: 0,
    behind: 2,
    dirtyFiles: 0,
    state: 'behind',
  });

  assert.strictEqual(toasts.length, 0);
  assert.match(elements.get('wt-sync-summary').textContent, /idle active session/);
  assert.strictEqual(elements.get('wt-sync-strategy').value, 'merge');
  assert.strictEqual(elements.get('wt-sync-strategy').disabled, true);
  assert.strictEqual(elements.get('wt-sync-active-warning').style.display, 'block');
  assert.deepStrictEqual(elements.get('wt-sync-modal').classList.removed, ['hidden']);
  assert.deepStrictEqual({ ...context._wtModalState }, {
    branch: 'feature',
    name: 'feature',
    mode: 'sync',
    cwd: '/repo',
    allowActive: true,
    expectedSessionId: 's1',
    expectedHead: 'abc123',
  });
});

test('untracked-only worktree sync is allowed and explains overwrite guard', () => {
  const { context, elements, toasts } = loadPhone.loadSyncHelpers();

  context._wtOpenSyncOrExplain({
    branch: 'slides',
    ahead: 0,
    behind: 373,
    dirtyFiles: 10,
    trackedDirtyFiles: 0,
    untrackedFiles: 10,
    state: 'behind',
  });

  assert.strictEqual(toasts.length, 0);
  assert.match(elements.get('wt-sync-summary').textContent, /Untracked files will be kept local/);
  assert.deepStrictEqual(elements.get('wt-sync-modal').classList.removed, ['hidden']);
});

test('tracked dirty worktree sync remains blocked', () => {
  const { context, elements, toasts } = loadPhone.loadSyncHelpers();

  context._wtOpenSyncOrExplain({
    branch: 'feature',
    ahead: 0,
    behind: 1,
    dirtyFiles: 2,
    trackedDirtyFiles: 1,
    untrackedFiles: 1,
    state: 'dirty',
  });

  assert.strictEqual(toasts.length, 1);
  assert.match(toasts[0].message, /tracked dirty/);
  assert.deepStrictEqual(elements.get('wt-sync-modal')?.classList.removed || [], []);
});

test('non-idle active worktree sync remains blocked', () => {
  const { context, elements, toasts } = loadPhone.loadSyncHelpers();

  context._wtOpenSyncOrExplain({
    branch: 'feature',
    sessionId: 's1',
    sessionLabel: 'active feature session',
    activeSyncEligible: false,
    activeSyncBlockReason: 'Wait for the active session to become idle before syncing from main.',
    ahead: 0,
    behind: 2,
    dirtyFiles: 0,
    state: 'behind',
  });

  assert.strictEqual(toasts.length, 1);
  assert.match(toasts[0].message, /become idle/);
  assert.strictEqual(toasts[0].opts.title, 'Sync unavailable');
  assert.deepStrictEqual(elements.get('wt-sync-modal')?.classList.removed || [], []);
});

test('resume cwd helpers build a recreate-worktree request from missing cwd metadata', () => {
  const context = loadPhone.loadResumeCwdHelpers();
  const info = {
    cwd: '/repo/.claude/worktrees/feature-a',
    projectRoot: '/repo',
    worktreeName: 'feature-a',
    namespace: 'claude',
  };

  assert.strictEqual(context._resumeWorktreeNameFromPath('/repo/.memda/worktrees/agent-a'), 'agent-a');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(context._resumeCreateWorktreeBody(info, 'codex'))), {
    name: 'feature-a',
    cwd: '/repo',
    namespace: 'claude',
    agentType: 'codex',
  });
});

test('worktree creation recovers when the accepted create response is lost', async () => {
  const createBodies = [];
  let callCount = 0;
  let abortedAt = null;
  const fetchImpl = (url, options = {}) => {
    callCount++;
    if (String(url).includes('/api/worktrees/create?')) {
      createBodies.push(JSON.parse(options.body));
      if (createBodies.length === 1) {
        return new Promise((resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            abortedAt = clock.now;
            const error = new Error('request aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 202,
        json: async () => ({ jobId: 'job-1', status: 'running', name: 'feature' }),
      });
    }
    if (String(url).includes('/api/worktrees/create-jobs/job-1')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          jobId: 'job-1',
          status: 'succeeded',
          result: { path: '/repo/.memda/worktrees/feature', branch: 'feature' },
        }),
      });
    }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  };
  const clock = loadPhone.createFakeTimerClock();
  const context = loadPhone.loadWorktreeCreateProgressHelpers(fetchImpl, clock);
  const progress = context._wtCreateWithProgress(
    { name: 'feature', cwd: '/repo', namespace: 'memda' },
    { requestTimeoutMs: 10, retryDelayMs: 1, pollMs: 1, showAfterMs: 1000 },
  );
  assert.strictEqual(clock.nextDue(), 10, 'the transport deadline is armed at 10ms');
  clock.advance(9);
  assert.strictEqual(abortedAt, null, 'the transport deadline does not fire early');
  clock.advance(1);
  assert.strictEqual(abortedAt, 10, 'the transport deadline aborts at 10ms');
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(clock.nextDue(), 11, 'the retry is delayed by 1ms after the timeout');

  const result = await loadPhone.settleWithFakeTimers(progress, clock);

  assert.strictEqual(result.path, '/repo/.memda/worktrees/feature');
  assert.strictEqual(createBodies.length, 2, 'create request retried after its response was lost');
  assert.strictEqual(createBodies[0].request_id, 'create-request-1');
  assert.strictEqual(createBodies[1].request_id, createBodies[0].request_id, 'retry is idempotent');
  assert.strictEqual(callCount, 3);
});

test('a machine-scoped worktree create names the SAME box on the create, its progress poll and its cancel', async () => {
  const urls = [];
  const fetchImpl = (url) => {
    urls.push(String(url));
    if (String(url).includes('/api/worktrees/create?')) {
      return Promise.resolve({ ok: true, status: 202, json: async () => ({ jobId: 'job-m', status: 'running' }) });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ jobId: 'job-m', status: 'succeeded', result: { path: '/box/wt', branch: 'feature' } }),
    });
  };
  const clock = loadPhone.createFakeTimerClock();
  const context = loadPhone.loadWorktreeCreateProgressHelpers(fetchImpl, clock);
  const result = await loadPhone.settleWithFakeTimers(context._wtCreateWithProgress(
    { name: 'feature', cwd: '/box/repo', namespace: 'memda' },
    { requestTimeoutMs: 10, retryDelayMs: 1, pollMs: 1, showAfterMs: 1000, machine: 'box-1' },
  ), clock);
  assert.strictEqual(result.path, '/box/wt');
  assert.ok(urls.length >= 2, `create + poll happened: ${urls.join(' | ')}`);
  for (const url of urls) assert.match(url, /[?&]machine=box-1(&|$)/, `every job URL names the box: ${url}`);
  assert.strictEqual(context._wtProgressApi('/api/worktrees/create-jobs/j/cancel', 'box-1').includes('machine=box-1'), true);
  assert.strictEqual(context._wtProgressApi('/api/worktrees/create-jobs/j', '').includes('machine='), false,
    'a local job URL is unchanged');
});

test('worktree creation does not retry a rejected HTTP request', async () => {
  let callCount = 0;
  const context = loadPhone.loadWorktreeCreateProgressHelpers(async () => {
    callCount++;
    return {
      ok: false,
      status: 400,
      json: async () => ({ error: 'Invalid worktree name.' }),
    };
  });

  await assert.rejects(
    () => context._wtCreateWithProgress(
      { name: 'feature', cwd: '/repo', namespace: 'memda' },
      { requestTimeoutMs: 10, retryDelayMs: 1 },
    ),
    /Invalid worktree name/,
  );
  assert.strictEqual(callCount, 1, 'only transport failures should be retried');
});

test('overlapping worktree creates both settle even when progress display ownership changes', async () => {
  const clock = loadPhone.createFakeTimerClock();
  const context = loadPhone.loadWorktreeCreateProgressHelpers(async (url, options = {}) => {
    if (String(url).includes('/api/worktrees/create?')) {
      const body = JSON.parse(options.body);
      return {
        ok: true,
        status: 202,
        json: async () => ({ jobId: `job-${body.name}`, status: 'running', name: body.name }),
      };
    }
    const jobId = decodeURIComponent(String(url).match(/create-jobs\/([^?]+)/)[1]);
    if (jobId === 'job-first') await new Promise((resolve) => clock.setTimeout(resolve, 10));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        jobId,
        status: 'succeeded',
        result: { path: `/repo/.memda/worktrees/${jobId.slice(4)}` },
      }),
    };
  }, clock);

  const first = context._wtCreateWithProgress(
    { name: 'first', cwd: '/repo', namespace: 'memda' },
    { pollMs: 1, showAfterMs: 1000 },
  );
  const second = context._wtCreateWithProgress(
    { name: 'second', cwd: '/repo', namespace: 'memda' },
    { pollMs: 1, showAfterMs: 1000 },
  );

  const results = await loadPhone.settleWithFakeTimers(Promise.all([first, second]), clock);
  assert.deepStrictEqual(results.map((result) => result.path), [
    '/repo/.memda/worktrees/first',
    '/repo/.memda/worktrees/second',
  ]);
  assert.deepStrictEqual(context.__closedModals, ['wt-progress-modal'], 'older job does not close the newer progress surface');
});

test('non-git folder disables and clears the Use Worktree option', () => {
  const { context, checkbox, row, label, calls } = loadPhone.loadWorktreeAvailability();
  checkbox.checked = true; // user had it checked before switching to a non-repo path

  context._nsSetWorktreeAvailable(false);

  assert.strictEqual(checkbox.disabled, true, 'checkbox is disabled');
  assert.strictEqual(checkbox.checked, false, 'checkbox is unchecked');
  assert.strictEqual(context._nsWorktreeUnavailable, true, 'unavailable flag set');
  assert.strictEqual(row.style.opacity, '0.5', 'row is dimmed');
  assert.strictEqual(label.style.cursor, 'not-allowed');
  assert.strictEqual(calls.toggle, 1, 'fields collapsed once after unchecking');
  assert.match(calls.hints[calls.hints.length - 1], /Git repository/);
});

test('git-tracked folder re-enables the Use Worktree option', () => {
  const { context, checkbox, row, label } = loadPhone.loadWorktreeAvailability();
  context._nsSetWorktreeAvailable(false);
  context._nsSetWorktreeAvailable(true);

  assert.strictEqual(checkbox.disabled, false, 'checkbox is enabled');
  assert.strictEqual(context._nsWorktreeUnavailable, false, 'unavailable flag cleared');
  assert.strictEqual(row.style.opacity, '', 'dimming removed');
  assert.strictEqual(label.style.cursor, 'pointer');
});

// The projection's `workspaceTracking` row: the selected version's durable v2 identity plus the
// selection it belongs to. `git` is a snapshot ONLY of the selected version — a row whose top
// level identity is B never carries A's snapshot as its own.
S.SELECTED_B = Object.freeze({
  workspaceKey: 'repo-b', workspaceIncarnation: 'v2:3554154422:3554154424', path: '/repo/b',
  evidence: 'executor-cwd', ordering: 'completion-observed', observedAt: '2026-10-14T18:39:24.161Z',
  phase: 'execution-completed',
  lastActivityCheckout: { kind: 'branch', ref: 'refs/heads/feature/b', branch: 'feature/b', oid: 'b'.repeat(40) },
});

test('workspace tracking keeps the selected verified checkout visible while its counts are pending', () => {
  // RED: `checking` used to be derived from "no matching snapshot", so the branch
  // disappeared the moment a count refresh started. Pending is now the backend's own
  // git.state === 'checking' for THIS selected version.
  const pending = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: { state: 'checking', freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' },
  }));
  assert.strictEqual(pending.state, 'checking');
  assert.strictEqual(pending.branch.kind, 'branch', 'the selected verified checkout stays visible');
  assert.strictEqual(pending.branch.ref, 'feature/b');
  assert.strictEqual(pending.provenance, 'last-observed');
  assert.match(pending.branch.label, /last observed/, 'the fallback is labelled, never presented as current');
  assert.strictEqual(pending.counts.trackedDirtyPaths, null, 'pending counts are unknown, not zero');
  assert.strictEqual(pending.comparison.kind, 'checking');

  // A snapshot of ANOTHER workspace is not this version's observation: A's branch and A's
  // numbers are never copied onto B, whatever the foreign snapshot claims.
  const foreign = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: {
      workspaceKey: 'repo-a', workspaceIncarnation: 'v2:9:9', freshness: 'fresh',
      checkout: { kind: 'branch', branch: 'wrong/a' },
      tracked: { state: 'known', dirtyPaths: 9, staged: 9, unstaged: 0, conflicts: 0 },
      integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 4, rawAhead: 4, mergeEffect: 'changes' },
    },
  }));
  assert.strictEqual(foreign.matching, false);
  assert.strictEqual(foreign.branch.ref, 'feature/b', 'B keeps its own verified checkout');
  assert.notStrictEqual(foreign.branch.ref, 'wrong/a');
  assert.strictEqual(foreign.counts.trackedDirtyPaths, null);
  assert.notStrictEqual(foreign.comparison.kind, 'patches');

  // The projection's own mismatched shape (a snapshot exists but is not this version's).
  const mismatched = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: { state: 'checking', stale: true, freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' },
  }));
  assert.strictEqual(mismatched.branch.ref, 'feature/b');
  assert.strictEqual(mismatched.counts.trackedDirtyPaths, null);

  // An UNVALIDATED legacy identity (v1 device-inclusive form) has no branch fallback at all,
  // even while the probe for it is pending.
  const legacySelection = { ...S.SELECTED_B, workspaceIncarnation: '16777234:3554154422:16777234:3554154424' };
  const legacy = S.WorkspaceTracking.present(loadPhone.trackingRow(legacySelection, {
    git: { state: 'checking', freshness: null, checkout: null, checkoutProvenance: 'last-observed' },
  }));
  assert.ok(!legacy.branch.ref, 'a legacy hydration never shows its old checkout');
  assert.strictEqual(legacy.branch.kind, 'checking');
  assert.strictEqual(legacy.counts.trackedDirtyPaths, null);

  // An identity refusal is terminal even when the keys happen to match: no branch, no counts,
  // and never a permanent "checking".
  const refused = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: {
      workspaceKey: S.SELECTED_B.workspaceKey, workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
      state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED',
      checkout: { kind: 'branch', branch: 'must-not-surface' }, checkoutProvenance: 'unavailable',
      tracked: { state: 'known', dirtyPaths: 7 }, integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 2 },
    },
  }));
  assert.strictEqual(refused.state, 'unavailable');
  assert.notStrictEqual(refused.freshness, 'checking');
  assert.strictEqual(refused.branch.ref, '', 'a refused identity never displays an old checkout');
  assert.match(refused.branch.label, /identity changed/);
  assert.strictEqual(refused.counts.trackedDirtyPaths, null);
  assert.notStrictEqual(refused.comparison.kind, 'patches');
});

test('workspace tracking withholds files and commits unless the selected snapshot is fresh and known', () => {
  const snapshot = (overrides = {}) => ({
    workspaceKey: S.SELECTED_B.workspaceKey, workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
    freshness: 'fresh', checkout: { kind: 'branch', branch: 'feature/b' },
    tracked: { state: 'known', dirtyPaths: 2, staged: 1, unstaged: 1, conflicts: 0 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 3, rawAhead: 3, mergeEffect: 'changes' },
    ...overrides,
  });

  const fresh = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: snapshot() }));
  assert.strictEqual(fresh.state, 'known');
  assert.strictEqual(fresh.provenance, 'current-snapshot');
  assert.strictEqual(fresh.branch.ref, 'feature/b');
  assert.strictEqual(fresh.branch.label, 'feature/b', 'a current checkout carries no provenance suffix');
  assert.strictEqual(fresh.counts.trackedDirtyPaths, 2);
  assert.strictEqual(fresh.counts.staged, 1);
  assert.strictEqual(fresh.counts.unstaged, 1);
  assert.strictEqual(fresh.counts.conflicts, 0);
  assert.strictEqual(fresh.comparison.kind, 'patches');
  assert.strictEqual(fresh.comparison.count, 3);

  // Stale, for the SAME identity: the branch is still that identity's last observation, but
  // neither files nor commits are eligible merely because the keys match.
  const stale = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: snapshot({ freshness: 'stale' }) }));
  assert.strictEqual(stale.branch.ref, 'feature/b');
  assert.strictEqual(stale.provenance, 'last-observed');
  assert.match(stale.branch.label, /last observed/);
  assert.strictEqual(stale.counts.trackedDirtyPaths, null);
  assert.strictEqual(stale.counts.staged, null);
  assert.strictEqual(stale.counts.unstaged, null);
  assert.strictEqual(stale.counts.conflicts, null);
  assert.strictEqual(stale.comparison.kind, 'unknown', 'stale commits are not eligible just because the keys match');
  assert.strictEqual(stale.comparison.count, undefined);

  // Unknown is unknown — never zero/clean.
  const unknownTracked = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: snapshot({ tracked: { state: 'unknown' } }) }));
  assert.strictEqual(unknownTracked.counts.trackedDirtyPaths, null);
  assert.notStrictEqual(unknownTracked.counts.trackedDirtyPaths, 0);

  // A bounded probe failure degrades to a finite state with no numbers.
  const failed = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: snapshot({ state: 'unknown', freshness: 'stale', errorCode: 'WORKSPACE_PROBE_FAILED' }),
  }));
  assert.strictEqual(failed.state, 'unknown');
  assert.strictEqual(failed.provenance, 'last-observed');
  assert.strictEqual(failed.counts.trackedDirtyPaths, null);
  assert.strictEqual(failed.comparison.kind, 'unknown');

  // Unchanged count semantics on the current path: no patch-unique commits means the merge
  // effect (and the existing no-op arrow) is what decides, not a new metric.
  const noop = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: snapshot({ integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 0, rawAhead: 2, mergeEffect: 'unchanged' } }),
  }));
  assert.strictEqual(noop.comparison.kind, 'none');
  assert.strictEqual(noop.counts.trackedDirtyPaths, 2);
});

test('workspace tracking presents main, detached, unborn, comparison, safe text, and bounded foreground history', () => {
  const main = S.WorkspaceTracking.present({
    workspaceKey: 'one', workspaceIncarnation: 'a', selection: { workspaceKey: 'one', workspaceIncarnation: 'a', path: '/repo/main' },
    git: { workspaceKey: 'one', workspaceIncarnation: 'a', freshness: 'fresh', checkout: { kind: 'branch', branch: 'main' }, tracked: { state: 'known', dirtyPaths: 0 }, untracked: { state: 'not-requested' }, integration: { state: 'known', baseRef: 'origin/main', patchUniqueCommits: 0, rawAhead: 1, mergeEffect: 'changes' } },
    history: Array.from({ length: 14 }, (_, i) => ({ workspaceKey: `w${i}`, workspaceIncarnation: 'x', path: `/repo/${i}`, actorRole: 'foreground' })),
  });
  assert.strictEqual(main.branch.kind, 'branch');
  assert.strictEqual(main.branch.ref, 'main');
  assert.strictEqual(main.counts.trackedDirtyPaths, 0);
  assert.strictEqual(main.comparison.kind, 'merge-content');
  assert.strictEqual(main.untracked.label, 'not requested');
  assert.strictEqual(main.history.length, 12);

  const detached = S.WorkspaceTracking.present({ workspaceKey: 'one', workspaceIncarnation: 'a', git: { workspaceKey: 'one', workspaceIncarnation: 'a', freshness: 'fresh', checkout: { kind: 'detached', oid: 'abcdef123456' }, tracked: { state: 'unknown' }, integration: { state: 'unavailable' } } });
  assert.strictEqual(detached.branch.kind, 'detached');
  assert.strictEqual(detached.branch.display, 'abcdef12');
  assert.strictEqual(detached.comparison.kind, 'unavailable');

  const unborn = S.WorkspaceTracking.present({ workspaceKey: 'one', workspaceIncarnation: 'a', git: { workspaceKey: 'one', workspaceIncarnation: 'a', freshness: 'fresh', checkout: { kind: 'unborn', branch: 'new/repo' } } });
  assert.strictEqual(unborn.branch.kind, 'unborn');
  assert.match(unborn.branch.label, /no commits/);
});

test('workspace tracking escapes untrusted labels and excludes worker history', () => {
  const view = S.WorkspaceTracking.present({
    workspaceKey: 'one', workspaceIncarnation: 'a', selection: { workspaceKey: 'one', workspaceIncarnation: 'a', path: '<img src=x>', evidence: '<script>x</script>' },
    git: { workspaceKey: 'one', workspaceIncarnation: 'a', freshness: 'fresh', checkout: { kind: 'branch', branch: 'feat/<bad>' }, tracked: { state: 'known', dirtyPaths: 1 } },
    history: [{ workspaceKey: 'worker', workspaceIncarnation: 'x', actorRole: 'worker', path: '/worker' }],
  });
  assert.strictEqual(view.history.length, 0);
  assert.match(S.WorkspaceTracking.escapeHtml(view.branch.ref), /&lt;bad&gt;/);
  assert.match(S.WorkspaceTracking.escapeHtml(view.selection.path), /&lt;img/);
});

test('workspace tracking renders the fallback checkout through the existing chip and escapes it', () => {
  const context = loadPhone.loadBranchBadgeRenderer();
  // The exact fallback path: pending counts for a validated v2 selection whose recorded
  // checkout is hostile. The chip must render (existing renderer) and escape everything.
  const hostile = { kind: 'branch', ref: 'refs/heads/feat/<img src=x onerror=alert(1)>',
    branch: 'feat/<img src=x onerror=alert(1)>" onmouseover="alert(2)' };
  const row = loadPhone.trackingRow({ ...S.SELECTED_B, lastActivityCheckout: hostile }, {
    git: { state: 'checking', freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' },
  });
  const chip = S.WorkspaceTracking.branchBadgeHtml(row, '☍', context.branchBadgeHtml);
  const view = S.WorkspaceTracking.present(row);
  assert.strictEqual(view.branch.ref, hostile.branch, 'the presenter passes the raw ref to the existing renderer');
  assert.match(chip, /&lt;img src=x/, 'branch text is escaped, never markup');
  assert.ok(!chip.includes('<img'), 'no raw markup from a branch label');
  assert.ok(!chip.includes('onmouseover="'), 'a quote in the branch label cannot break out of the attribute');
  assert.match(chip, /last observed/, 'the title states the fallback provenance');
  assert.strictEqual((chip.match(/ title="/g) || []).length, 1, 'the existing single title attribute is reused');

  // The details panel states the same provenance in words, for each closed provenance value.
  const rowsFor = (provenance) => S.WorkspaceTracking.detailRows(S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
    git: { workspaceKey: S.SELECTED_B.workspaceKey, workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
      state: provenance === 'current-snapshot' ? 'known' : 'checking',
      freshness: provenance === 'current-snapshot' ? 'fresh' : null,
      checkoutProvenance: provenance,
      checkout: provenance === 'current-snapshot' ? { kind: 'branch', branch: 'feature/b' } : null },
  })));
  const source = (provenance) => rowsFor(provenance).find(([name]) => name === 'Checkout source')[1];
  assert.strictEqual(source('current-snapshot'), 'current snapshot');
  assert.strictEqual(source('last-observed'), 'last observed checkout');
  assert.strictEqual(source('unavailable'), 'unavailable');

  // A configured launch checkout is displayed as configured — never as the current checkout.
  const configured = S.WorkspaceTracking.present(loadPhone.trackingRow(
    { ...S.SELECTED_B, phase: 'configured', lastActivityCheckout: { kind: 'branch', branch: 'launch-context' } },
    { git: { state: 'checking', freshness: null, checkout: null, checkoutProvenance: 'configured' } },
  ));
  assert.strictEqual(configured.branch.ref, 'launch-context');
  assert.match(configured.branch.label, /configured checkout/);
  assert.strictEqual(configured.provenance, 'configured');
  assert.strictEqual(S.WorkspaceTracking.detailRows(configured).find(([name]) => name === 'Checkout source')[1], 'configured launch checkout');
});

test('workspace tracking shows the amber attention badge only for known, fresh, matching counts', () => {
  const context = loadPhone.loadBranchBadgeRenderer();
  const attentionFor = (git) => context.workspaceTrackingAttentionStatus(loadPhone.trackingRow(S.SELECTED_B, { git }));
  const snapshot = (overrides = {}) => ({
    workspaceKey: S.SELECTED_B.workspaceKey, workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
    state: 'known', freshness: 'fresh', checkout: { kind: 'branch', branch: 'feature/b' },
    tracked: { state: 'known', dirtyPaths: 2, staged: 1, unstaged: 1, conflicts: 0 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 1, rawAhead: 1, mergeEffect: 'changes' },
    ...overrides,
  });

  const fresh = attentionFor(snapshot());
  // Field-by-field: the status object is built inside a vm realm, so its prototype is not this
  // realm's Object.prototype and deepStrictEqual would compare realms, not values.
  assert.strictEqual(fresh?.needsAttention, true);
  assert.strictEqual(fresh?.branch, 'feature/b');
  assert.strictEqual(fresh?.trackedDirtyFiles, 2);
  assert.strictEqual(fresh?.unmergedCommits, 1);
  assert.strictEqual(fresh?.netContentDiffers, true);
  assert.strictEqual(fresh?.mergeContent, false);
  // Pending counts are not current counts.
  assert.strictEqual(attentionFor({ state: 'checking', freshness: null, checkout: null, checkoutProvenance: 'last-observed' }), null);
  // A stale snapshot of the same identity keeps its branch but never its numbers.
  assert.strictEqual(attentionFor(snapshot({ state: 'unknown', freshness: 'stale' })), null);
  // A mismatched snapshot is not this selection's observation at all.
  assert.strictEqual(attentionFor(snapshot({ workspaceIncarnation: 'v2:1:1' })), null);
  // A refused identity withholds every number, however close its keys look.
  assert.strictEqual(attentionFor(snapshot({ state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED' })), null);
  // A clean current workspace (no dirty files, no unmerged commits) shows no attention badge.
  assert.strictEqual(attentionFor(snapshot({ tracked: { state: 'known', dirtyPaths: 0 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' } })), null);
});

test('workspace tracking never invents freshness and never reads a missing count as clean', () => {
  const current = (overrides = {}) => ({
    workspaceKey: S.SELECTED_B.workspaceKey, workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
    state: 'known', freshness: 'fresh', checkout: { kind: 'branch', branch: 'feature/b' },
    tracked: { state: 'known', dirtyPaths: 0, staged: 0, unstaged: 0, conflicts: 0 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
    ...overrides,
  });

  // An explicit, matching, fresh snapshot with explicit zeroes is a genuine clean reading.
  const clean = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: current() }));
  assert.strictEqual(clean.provenance, 'current-snapshot');
  assert.strictEqual(clean.counts.trackedDirtyPaths, 0);
  assert.strictEqual(clean.counts.staged, 0);
  assert.strictEqual(clean.comparison.kind, 'none');

  // `state: 'known'` with NO stated freshness must not be promoted to fresh: no counts, no
  // comparison, whatever the tracked state says.
  const unstated = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: current({ freshness: undefined }) }));
  assert.strictEqual(unstated.freshness, 'unknown', 'freshness is never inferred from git.state');
  assert.strictEqual(unstated.counts.trackedDirtyPaths, null);
  assert.strictEqual(unstated.counts.staged, null);
  assert.strictEqual(unstated.comparison.kind, 'unknown');
  assert.notStrictEqual(unstated.provenance, 'current-snapshot');

  // A missing/null/non-numeric dirty count is unknown, never a clean 0.
  for (const dirtyPaths of [undefined, null, '', '2', NaN]) {
    const view = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, {
      git: current({ tracked: { state: 'known', dirtyPaths, staged: dirtyPaths } }),
    }));
    assert.strictEqual(view.counts.trackedDirtyPaths, null, `dirtyPaths ${String(dirtyPaths)} stays unknown`);
    assert.strictEqual(view.counts.staged, null, `staged ${String(dirtyPaths)} stays unknown`);
  }
  // ...while a numeric 0 remains 0 (not null) on the same path.
  const zero = S.WorkspaceTracking.present(loadPhone.trackingRow(S.SELECTED_B, { git: current({ tracked: { state: 'known', dirtyPaths: 0 } }) }));
  assert.strictEqual(zero.counts.trackedDirtyPaths, 0);
});

test('workspace tracking projection gates every checkout fallback on the validated selected identity', () => {
  const selectionFor = (incarnation, extra = {}) => ({
    workspaceKey: 'repo-b', workspaceIncarnation: incarnation, path: '/repo/b',
    evidence: 'executor-cwd', ordering: 'completion-observed', observedAt: '2026-10-14T18:39:24.161Z',
    phase: 'execution-completed',
    lastActivityCheckout: { kind: 'branch', ref: 'refs/heads/feature/b', branch: 'feature/b', oid: 'b'.repeat(40) },
    ...extra,
  });
  const stateFor = (selection) => ({ sessionEpoch: 2, selectionVersion: 3, selection });

  // A validated v2 selection may show its own last observation while its probe is pending...
  const pending = S.projectSessionWorkspaceTracking(stateFor(selectionFor('v2:3554154422:3554154424')), null);
  assert.strictEqual(pending.git.state, 'checking');
  assert.strictEqual(pending.git.checkoutProvenance, 'last-observed');
  assert.strictEqual(S.workspaceTrackingCompatibility(pending).branch, 'feature/b');
  // ...and its configured launch checkout, labelled as configured and never as current.
  const configured = S.projectSessionWorkspaceTracking(stateFor(selectionFor('v2:3554154422:3554154424',
    { phase: 'configured', lastActivityCheckout: { kind: 'branch', branch: 'launch-context' } })), null);
  const configuredCompat = S.workspaceTrackingCompatibility(configured);
  assert.strictEqual(configuredCompat.binding.checkoutProvenance, 'configured');
  assert.strictEqual(configuredCompat.branch, 'launch-context');
  assert.strictEqual(configuredCompat.binding.currentRuntime, false);

  // An unvalidated legacy (v1) identity falls back to nothing — the configured phase included.
  const legacyConfigured = S.projectSessionWorkspaceTracking(stateFor(selectionFor('16777234:3554154422:16777234:3554154424',
    { phase: 'configured', lastActivityCheckout: { kind: 'branch', branch: 'launch-context' } })), null);
  assert.strictEqual(legacyConfigured.git.checkoutProvenance, 'unavailable');
  assert.strictEqual(S.workspaceTrackingCompatibility(legacyConfigured).branch, '', 'a legacy launch checkout is not shown');

  // A row whose published identity is not this selection may not borrow its checkout either.
  const wrongTop = { ...pending, workspaceKey: '/other/.git\u0000/other/.git' };
  assert.strictEqual(S.workspaceTrackingCompatibility(wrongTop).branch, '', 'a mismatched top-level identity has no fallback');

  // A matching FRESH legacy snapshot stays compatible: its own checkout is this selection's,
  // with its own counts — the snapshot, not the fallback, is the evidence.
  const legacyFresh = S.projectSessionWorkspaceTracking(stateFor(selectionFor('16777234:3554154422:16777234:3554154424')), {
    workspaceKey: 'repo-b', workspaceIncarnation: '16777234:3554154422:16777234:3554154424', freshness: 'fresh',
    checkout: { kind: 'branch', branch: 'legacy-observed' },
    tracked: { state: 'known', dirtyPaths: 1 },
    integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
  });
  const legacyCompat = S.workspaceTrackingCompatibility(legacyFresh);
  assert.strictEqual(legacyCompat.branch, 'legacy-observed');
  assert.strictEqual(legacyCompat.binding.checkoutProvenance, 'current-snapshot');
  assert.strictEqual(legacyCompat.binding.currentRuntime, true);
  assert.strictEqual(legacyCompat.status.trackedDirtyFiles, 1);
});

test('workspace tracking projection scopes an identity refusal to the selector it refused', () => {
  const selection = { workspaceKey: 'repo-b', workspaceIncarnation: 'v2:3554154422:3554154424', path: '/repo/b',
    evidence: 'executor-cwd', ordering: 'completion-observed', observedAt: '2026-10-14T18:39:24.161Z',
    phase: 'execution-completed', lastActivityCheckout: { kind: 'branch', branch: 'feature/b' } };
  const state = { sessionEpoch: 2, selectionVersion: 3, selection };
  const refusal = { state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED', checkout: null };

  // A refusal fenced to THIS selector is terminal for it, even though its snapshot identity is
  // the independently verified (different) workspace.
  const scoped = S.projectSessionWorkspaceTracking(state, { ...refusal, workspaceKey: '/verified/.git\u0000/verified/.git',
    workspaceIncarnation: 'v2:9:9',
    refusedSelection: { sessionEpoch: 2, selectionVersion: 3, workspaceKey: 'repo-b', workspaceIncarnation: 'v2:3554154422:3554154424' } });
  assert.strictEqual(scoped.git.state, 'unavailable');
  assert.strictEqual(scoped.git.checkoutProvenance, 'unavailable');
  assert.strictEqual(S.workspaceTrackingCompatibility(scoped).branch, '');

  // A fence naming an OLDER selection version of the same workspace is not promoted to current.
  const olderFence = S.projectSessionWorkspaceTracking(state, { ...refusal, workspaceKey: 'repo-b',
    workspaceIncarnation: 'v2:3554154422:3554154424',
    refusedSelection: { sessionEpoch: 2, selectionVersion: 2, workspaceKey: 'repo-b', workspaceIncarnation: 'v2:3554154422:3554154424' } });
  assert.strictEqual(olderFence.git.state, 'checking', 'the current selector is pending, not refused');
  assert.strictEqual(olderFence.git.errorCode, null, 'another selector version’s refusal is not republished as current');
  assert.strictEqual(olderFence.git.checkoutProvenance, 'last-observed', 'it degrades to the ordinary labelled fallback');

  // A's refusal for A's own selector must not poison B: B stays pending with ITS OWN checkout,
  // and never A's branch or A's counts.
  const refusedA = S.projectSessionWorkspaceTracking(state, { ...refusal, workspaceKey: '/repo-a/.git\u0000/repo-a/.git',
    workspaceIncarnation: 'v2:9:9',
    refusedSelection: { sessionEpoch: 1, selectionVersion: 1, workspaceKey: '/repo-a/.git\u0000/repo-a/.git', workspaceIncarnation: 'v2:9:9' } });
  assert.strictEqual(refusedA.git.state, 'checking');
  assert.strictEqual(refusedA.git.errorCode, null);
  const refusedACompat = S.workspaceTrackingCompatibility(refusedA);
  assert.strictEqual(refusedACompat.branch, 'feature/b', 'B keeps its own verified checkout');
  assert.strictEqual(refusedACompat.binding.currentRuntime, false);
  assert.strictEqual(refusedACompat.status.trackedDirtyFiles, null, 'A’s counts never join B');

  // A producer predating the fence may only refuse the selection whose own observation it is.
  const unfencedForeign = S.projectSessionWorkspaceTracking(state, { ...refusal, workspaceKey: '/repo-a/.git\u0000/repo-a/.git', workspaceIncarnation: 'v2:9:9' });
  assert.strictEqual(unfencedForeign.git.state, 'checking');
  assert.strictEqual(unfencedForeign.git.errorCode, null);
  const unfencedMatching = S.projectSessionWorkspaceTracking(state, { ...refusal, workspaceKey: 'repo-b',
    workspaceIncarnation: 'v2:3554154422:3554154424' });
  assert.strictEqual(unfencedMatching.git.state, 'unavailable', 'a matching-workspace error still refuses the current identity');
  assert.strictEqual(S.workspaceTrackingCompatibility(unfencedMatching).branch, '');
  assert.strictEqual(S.workspaceTrackingCompatibility(unfencedMatching).status.trackedDirtyFiles, null);
});

test('workspace tracking projection never renders a fenced snapshot from another selector version', () => {
  // Measured defect (lead probe): the snapshot's workspace identity MATCHES the selection and its
  // error code is a general probe failure, but its explicit refusedSelection names an OLDER
  // selectionVersion — and it still carries the previous selector's checkout (branch A). Only the
  // selected version's own checkout may be rendered, with every count withheld.
  const selection = { workspaceKey: '/repo/.git\u0000/repo/.git', workspaceIncarnation: 'v2:1:2', path: '/repo',
    phase: 'execution-completed', lastActivityCheckout: { kind: 'branch', branch: 'B' } };
  const tracking = { sessionEpoch: 1, selectionVersion: 2, selection };
  const fence = { sessionEpoch: 1, selectionVersion: 1, workspaceKey: selection.workspaceKey,
    workspaceIncarnation: selection.workspaceIncarnation };
  const snapshot = { workspaceKey: selection.workspaceKey, workspaceIncarnation: selection.workspaceIncarnation,
    freshness: 'stale', state: 'unknown', errorCode: 'WORKSPACE_PROBE_FAILED',
    checkout: { kind: 'branch', branch: 'A' }, refusedSelection: fence };

  const projected = S.projectSessionWorkspaceTracking(tracking, snapshot);
  assert.strictEqual(projected.git.state, 'checking', 'another selector version’s fence is not this selection’s observation');
  assert.strictEqual(projected.git.errorCode, null, 'its error is not republished as current');
  assert.strictEqual(projected.git.checkoutProvenance, 'last-observed');
  const compat = S.workspaceTrackingCompatibility(projected);
  assert.strictEqual(compat.branch, 'B', 'the selected version’s own checkout is presented');
  assert.notStrictEqual(compat.branch, 'A', 'the fenced snapshot’s checkout is never rendered');
  assert.strictEqual(compat.binding.currentRuntime, false);
  assert.strictEqual(compat.status.trackedDirtyFiles, null, 'all counts stay withheld');
  assert.strictEqual(compat.status.unmergedCommits, null);
  assert.strictEqual(compat.status.state, 'unknown');

  // The same snapshot fenced to the CURRENT selector is this selector's own failed observation,
  // whatever its error code: the code is published and nothing is dropped.
  const currentFence = { ...fence, selectionVersion: tracking.selectionVersion };
  const current = S.projectSessionWorkspaceTracking(tracking, { ...snapshot, refusedSelection: currentFence });
  assert.strictEqual(current.git.errorCode, 'WORKSPACE_PROBE_FAILED');
  assert.notStrictEqual(current.git.state, 'checking');
  assert.strictEqual(S.workspaceTrackingCompatibility(current).status.trackedDirtyFiles, null,
    'a stale matching observation still claims no current counts');

  // A snapshot with no fence at all keeps the matching-workspace rule (unchanged behavior).
  const unfenced = S.projectSessionWorkspaceTracking(tracking, { ...snapshot, refusedSelection: undefined });
  assert.strictEqual(unfenced.git.errorCode, 'WORKSPACE_PROBE_FAILED');
  assert.notStrictEqual(unfenced.git.state, 'checking');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Machine UI — box picker routing, chip, registry.
//
// The slices below run the SHIPPED presenters out of public/js/core/session-commands.js and
// public/index.html against a small DOM, so a client regression fails here rather than in a copy of
// the client. This is load-bearing: with zero machines nothing renders and the new-session modal
// is exactly its pre-hub self.
// ─────────────────────────────────────────────────────────────────────────────────────────────
S.COMMANDS_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'session-commands.js'), 'utf8');
S.INDEX_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
// Every DOM-free machine presenter (the name order, the search text, the groups, the
// load line, the sparkline, the pairing container) is ONE copy in this classic script, loaded by
// BOTH pages before their own renderers. The slices below therefore have to run it into the vm first,
// exactly as public/index.html and public/m/index.html do — the harness follows the page, not the
// other way round.
S.MACHINE_POOL_SHARED_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'machine-pool-shared.js'), 'utf8');
S.MACHINE_POOL_HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
// The ONE owner-label helper is a classic script
// both shells load FIRST — public/index.html:40, public/m/index.html:554 — before every module that names
// a machine. A realm without it takes the no-helper branch (a raw id or the fallback word) and can
// never exercise the name ladder, so the two realms below run it in the page's own order.
S.MACHINE_OWNER_LABEL_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'machine-owner-label.js'), 'utf8');
// The new-session machine section's disclosure +
// inline filter is its own classic script (session-commands.js is at its file-size freeze), loaded by
// public/index.html after session-commands.js. The harness loads it the same way.
S.MACHINE_SECTION_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'new-session-machine-section.js'), 'utf8');
// The New Session "Use Worktree" gate
// moved out of index.html (at its file-size freeze ceiling) into its own classic script, loaded by
// public/index.html after js/new-session-machine-section.js. The harness loads it the same way.
S.WORKTREE_GATE_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'new-session-worktree-gate.js'), 'utf8');

S.MACHINE_REACHABLE = { instanceId: 'box-1', displayName: 'Box Alpha', url: 'http://192.0.2.20:3456', health: 'reachable', lastSeenAt: 0 };
S.MACHINE_UNKNOWN = { instanceId: 'box-2', displayName: 'Box 2', url: 'http://192.0.2.21:3456', health: 'unknown', lastSeenAt: 0 };
S.MACHINE_UNHEALTHY = { instanceId: 'box-3', displayName: 'Box 3', url: 'http://192.0.2.22:3456', health: 'unhealthy', lastSeenAt: 0 };
S.MACHINE_UNREACHABLE = { instanceId: 'box-4', displayName: 'Attic', url: 'http://192.0.2.23:3456', health: 'unreachable', lastSeenAt: 0 };

S.flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('with zero machines the new-session modal renders no machine grid at all', () => {
  const client = loadPhone.loadMachineClient();
  assert.strictEqual(client.context.renderNewSessionMachineCards([]), false);
  const grid = client.elements.get('ns-machine-grid');
  assert.strictEqual(grid.style.display, 'none', 'no grid');
  assert.strictEqual(grid.children.length, 0, 'and nothing in it');
  assert.strictEqual(client.elements.get('ns-machine-toggle').style.display, 'none');
  assert.strictEqual(client.elements.get('ns-machine-hint').style.display, 'none');
  assert.strictEqual(client.elements.get('ns-machine').value, '', 'no machine selection exists');
  assert.strictEqual(client.context.machineSelection(), '');
  assert.strictEqual(client.context.machineQueryParam(), '', 'every request keeps its exact current URL');
  // The static markup hides the block too, so the modal is unchanged before any JS runs.
  // The toggle is the disclosure button and it names the grid it discloses — it gives
  // the disclosure no wrapper element of its own.
  assert.match(S.INDEX_SOURCE, /<button type="button" id="ns-machine-toggle"[^>]*aria-expanded="true" aria-controls="ns-machine-grid" style="display:none">Choose Machine<\/button>/);
  assert.doesNotMatch(S.INDEX_SOURCE, /id="ns-machine-section"/);
  assert.match(S.INDEX_SOURCE, /<div id="ns-machine-grid"[^>]*style="display:none"/);
  assert.match(S.INDEX_SOURCE, /<input type="hidden" id="ns-machine" value="" \/>/);
});

test('only unusable rows (unreachable, id-less, unknown state) also render nothing', () => {
  const client = loadPhone.loadMachineClient();
  const rendered = client.context.renderNewSessionMachineCards(
    [S.MACHINE_UNREACHABLE, { displayName: 'no id' }, null, { instanceId: 'box-9', health: 'reticulating' }]);
  assert.strictEqual(rendered, false);
  assert.strictEqual(client.elements.get('ns-machine-grid').style.display, 'none');
  assert.strictEqual(client.elements.get('ns-machine').value, '');
});

test('the card-state table — reachable selects, unknown/unhealthy carry their reason, unreachable is absent', () => {
  const client = loadPhone.loadMachineClient();
  assert.strictEqual(client.context.machineCardView(S.MACHINE_REACHABLE).disabled, false);
  const unknown = client.context.machineCardView(S.MACHINE_UNKNOWN);
  assert.strictEqual(unknown.disabled, true);
  assert.match(unknown.note, /not answering probes/);
  const unhealthy = client.context.machineCardView(S.MACHINE_UNHEALTHY);
  assert.strictEqual(unhealthy.disabled, true);
  assert.match(unhealthy.note, /hub is degraded/);
  assert.strictEqual(client.context.machineCardView(S.MACHINE_UNREACHABLE), null, 'an unreachable box is not offered');
  assert.strictEqual(client.context.machineCardView(null), null);
  assert.strictEqual(client.context.machineCardView({ instanceId: 'box-9', health: 'reticulating' }), null);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A reachable box whose coding CLI is signed
// out still says so on the card. The hub refuses the create itself
// (lib/remote-machine-create.js: machine_agent_signed_out), so the card only has to name it.
// ─────────────────────────────────────────────────────────────────────────────────────────────
S.MACHINE_SIGNED_OUT_CLAUDE = {
  instanceId: 'box-5', displayName: 'Box Alpha', url: 'http://192.0.2.24:3456', health: 'reachable', lastSeenAt: 0,
  agents: { claude: 'signed_out', codex: 'signed_in', checkedAt: 1750000000000 },
};
S.MACHINE_SIGNED_OUT_BOTH = {
  instanceId: 'box-6', displayName: 'Box Alpha', url: 'http://192.0.2.24:3456', health: 'reachable', lastSeenAt: 0,
  agents: { claude: 'signed_out', codex: 'signed_out', checkedAt: 1750000000000 },
};

// The view is built inside the vm realm, so compare it structurally (its prototype is not ours).
S.plainView = (view) => JSON.parse(JSON.stringify(view));

test('a reachable box names its signed-out agents and stays selectable', () => {
  const client = loadPhone.loadMachineClient();
  const claude = client.context.machineCardView(S.MACHINE_SIGNED_OUT_CLAUDE);
  assert.deepStrictEqual(S.plainView(claude.signInNeeded), ['Claude']);
  assert.strictEqual(claude.disabled, false, 'the card stays selectable — shell sessions still work');
  const both = client.context.machineCardView(S.MACHINE_SIGNED_OUT_BOTH);
  assert.deepStrictEqual(S.plainView(both.signInNeeded), ['Claude', 'Codex']);
  assert.strictEqual(both.disabled, false);
});

test('signed_in / unknown / missing agents add no field at all — the view is today\'s shape', () => {
  const client = loadPhone.loadMachineClient();
  const today = { id: 'box-1', name: 'Box Alpha', health: 'reachable', sub: 'reachable', disabled: false, note: 'http://192.0.2.20:3456' };
  assert.deepStrictEqual(S.plainView(client.context.machineCardView(S.MACHINE_REACHABLE)), today, 'no agents field');
  assert.deepStrictEqual(S.plainView(client.context.machineCardView({ ...S.MACHINE_REACHABLE, agents: { claude: 'signed_in', codex: 'signed_in', checkedAt: 1 } })), today);
  assert.deepStrictEqual(S.plainView(client.context.machineCardView({ ...S.MACHINE_REACHABLE, agents: { claude: 'unknown', codex: 'unknown', checkedAt: 0 } })), today);
  // The property is ABSENT, not undefined: a truthiness check is not enough.
  assert.strictEqual(Object.prototype.hasOwnProperty.call(client.context.machineCardView(S.MACHINE_REACHABLE), 'signInNeeded'), false);
  // A disabled card keeps its single reason even when the row carries a signed-out verdict.
  assert.deepStrictEqual(
    S.plainView(client.context.machineCardView({ ...S.MACHINE_UNKNOWN, agents: { claude: 'signed_out', codex: 'signed_out', checkedAt: 1 } })),
    { id: 'box-2', name: 'Box 2', health: 'unknown', sub: 'Health unknown — the box is not answering probes', disabled: true, note: 'Health unknown — the box is not answering probes' });
});

test('the desktop card sub line reads sign in: Claude, keeps its click and its accent', () => {
  const client = loadPhone.loadMachineClient();
  const card = client.context._nsMachineCardNode(client.context.machineCardView(S.MACHINE_SIGNED_OUT_CLAUDE));
  const sub = loadPhone.machineCardLines(card, 'ns-card-sub')[0];
  assert.strictEqual(sub.textContent, 'sign in: Claude');
  assert.strictEqual(typeof card.onclick, 'function', 'the card is still clickable');
  assert.strictEqual(card.classList.contains('disabled'), false, 'and keeps the reachable accent');
  // The tooltip names the page that fixes it: that page is the
  // hub's own Machines page, which signs the box's agent in through the proxy — never the box's own
  // url, which a phone cannot open.
  assert.strictEqual(card.title, 'Create this session on Box Alpha — not signed in there: Claude (Sign in from the Machines page)');
  // A row with no url reads the same: the instruction no longer depends on the box's url.
  const noUrl = client.context._nsMachineCardNode(client.context.machineCardView({ ...S.MACHINE_SIGNED_OUT_CLAUDE, url: '' }));
  assert.strictEqual(noUrl.title, 'Create this session on Box Alpha — not signed in there: Claude (Sign in from the Machines page)');
  // Both agents signed out, and the untouched path is byte-identical to today.
  const both = client.context._nsMachineCardNode(client.context.machineCardView(S.MACHINE_SIGNED_OUT_BOTH));
  assert.strictEqual(loadPhone.machineCardLines(both, 'ns-card-sub')[0].textContent, 'sign in: Claude, Codex');
  const ready = client.context._nsMachineCardNode(client.context.machineCardView(S.MACHINE_REACHABLE));
  assert.strictEqual(loadPhone.machineCardLines(ready, 'ns-card-sub')[0].textContent, 'ready');
  assert.strictEqual(ready.title, 'Create this session on Box Alpha');
});

S.MOBILE_APP_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.js'), 'utf8');

test('the phone option names the signed-out agents and stays enabled', () => {
  const client = loadPhone.loadPhoneMachineClient();
  const claude = client.phoneMachineOptionsHtml([S.MACHINE_SIGNED_OUT_CLAUDE]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(claude.views[0].signInNeeded)), ['Claude'], 'the view carries the same field');
  assert.match(claude.html, /<option value="box-5">◈ Box Alpha — sign in: Claude<\/option>/);
  assert.doesNotMatch(claude.html, /disabled/, 'the option is not disabled — shell sessions still work there');
  const both = client.phoneMachineOptionsHtml([S.MACHINE_SIGNED_OUT_BOTH]);
  assert.match(both.html, /<option value="box-6">◈ Box Alpha — sign in: Claude, Codex<\/option>/);
  // Nothing signed out: byte-identical to today, on both the reachable and the disabled branches.
  assert.strictEqual(
    client.phoneMachineOptionsHtml([S.MACHINE_REACHABLE]).html,
    '<option value="">This computer</option><option value="box-1">◈ Box Alpha</option>');
  assert.strictEqual(
    client.phoneMachineOptionsHtml([S.MACHINE_UNKNOWN]).html,
    '<option value="">This computer</option><option value="box-2" disabled>◈ Box 2 — health unknown — the box is not answering probes</option>');
  assert.strictEqual(
    client.phoneMachineOptionsHtml([S.MACHINE_UNREACHABLE]).html,
    '<option value="">This computer</option>');
});

test('the phone names a machine from the registry row, never from the option text', () => {
  const client = loadPhone.loadPhoneMachineClient([S.MACHINE_SIGNED_OUT_CLAUDE, S.MACHINE_UNKNOWN, S.MACHINE_REACHABLE]);
  assert.strictEqual(client.phoneMachineDisplayName('box-5'), 'Box Alpha');
  assert.strictEqual(client.phoneMachineDisplayName('box-1'), 'Box Alpha');
  assert.doesNotMatch(client.phoneMachineDisplayName('box-5'), /◈|sign in/, 'the option glyph/suffix can never reach a hint');
  // An id the list has never seen (or no registry at all) has no name the ladder can reach, so it
  // reads the fallback word for a peer this browser holds no row for — never the raw id.
  assert.strictEqual(client.phoneMachineDisplayName('box-9'), 'another machine');
  assert.strictEqual(client.phoneMachineDisplayName(''), '');
  assert.strictEqual(loadPhone.loadPhoneMachineClient().phoneMachineDisplayName('box-5'), 'another machine');
});

test('phone: a machine failure frame is toasted with the hub message; other error frames stay silent', () => {
  const { context, toasts } = loadPhone.loadPhoneErrorFrameClient();
  const message = 'Claude Code is not signed in on Box Alpha — open http://192.0.2.24:3456 → AI Providers → Coding Agents → Sign in';
  assert.strictEqual(context.showMobileMachineError({ type: 'error', code: 'machine_agent_signed_out', message }), true);
  assert.deepStrictEqual(toasts, [message], 'the hub message is shown verbatim');
  // The hub also tags frames with the machine id, and a code-less frame still names the box.
  context.showMobileMachineError({ type: 'error', machine: 'box-5', message: 'machine box-5 is unreachable' });
  context.showMobileMachineError({ type: 'error', code: 'machine_unreachable' });
  assert.deepStrictEqual(toasts.slice(1), ['machine box-5 is unreachable', 'machine_unreachable']);
  // Every NON-machine error frame keeps today's behaviour: nothing new is shown.
  const before = toasts.length;
  for (const frame of [
    { type: 'error', code: 'invalid_json', message: 'nope' },
    { type: 'error', code: 'lead_route_invalid', message: 'nope' },
    { type: 'error', message: 'unnamed failure' },
    { type: 'error' },
    {},
  ]) {
    assert.strictEqual(context.showMobileMachineError(frame), false);
  }
  assert.strictEqual(toasts.length, before, 'a non-machine error frame shows nothing');
  // The dispatcher really routes 'error' frames here, before any other frame type.
  const dispatchStart = S.MOBILE_APP_SOURCE.indexOf('  function dispatchMobileWsMessage(msg) {');
  const branch = S.MOBILE_APP_SOURCE.slice(dispatchStart, S.MOBILE_APP_SOURCE.indexOf("if (msg.type === 'hello')", dispatchStart));
  assert.match(branch, /if \(msg\.type === 'error'\) \{/);
  assert.match(branch, /showMobileMachineError\(msg\);[\s\S]*return;/);
});

// --- The delete dialog keeps the row's real path (incident) -----------------
const ROW_PATH = '/tmp/ctm-worktree-refresh/.claude/worktrees/feature-a';

function deleteQuery(request) {
  const url = new URL(request.url, 'http://ctm.test');
  return { method: request.method, pathname: url.pathname, params: Object.fromEntries(url.searchParams) };
}

test('the delete dialog captures the row path, shows it, and sends it as an authoritative query', async () => {
  const { context, elements, toasts, closedModals, refreshes, requests } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 200, body: { ok: true } }],
  });

  context.openDeleteModal({ branch: 'feature-a', worktreeName: 'feature-a', path: ROW_PATH, cwd: '/ignored' });

  assert.strictEqual(context._wtModalState.path, ROW_PATH);
  assert.strictEqual(elements.get('wt-delete-summary').textContent,
    'Delete worktree "feature-a" at ' + ROW_PATH + '.');
  assert.deepStrictEqual(elements.get('wt-delete-modal').classList.removed, ['hidden']);

  await context.submitDeleteWorktree();

  assert.deepStrictEqual(requests.map(deleteQuery), [{
    method: 'DELETE',
    pathname: '/api/worktrees/feature-a',
    params: { token: 'test-token', delete_branch: '1', path: ROW_PATH, cwd: '/repo' },
  }]);
  // Success keeps today's behaviour: close, toast, refresh.
  assert.deepStrictEqual(closedModals, ['wt-delete-modal']);
  assert.strictEqual(toasts.length, 1);
  assert.strictEqual(toasts[0].opts.type, 'success');
  assert.strictEqual(refreshes.length, 1);
});

test('a pathless row still sends name/cwd/delete_branch with no path key', async () => {
  const { context, requests } = loadPhone.loadDeleteHelpers({ responses: [{ status: 200, body: { ok: true } }] });

  context.openDeleteModal({ branch: 'legacy-branch' });
  assert.strictEqual(context._wtModalState.path, '');

  await context.submitDeleteWorktree();

  assert.deepStrictEqual(requests.map(deleteQuery), [{
    method: 'DELETE',
    pathname: '/api/worktrees/legacy-branch',
    params: { token: 'test-token', delete_branch: '1', cwd: '/repo' },
  }]);
});

test('a typed WORKTREE_NOT_FOUND refusal refreshes the stale list and keeps the deletion error', async () => {
  const { context, elements, toasts, closedModals, refreshes, requests } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 404, ok: false, body: { error: 'No registered worktree matches path ' + ROW_PATH + '.', code: 'WORKTREE_NOT_FOUND' } }],
  });

  context.openDeleteModal({ branch: 'feature-a', worktreeName: 'feature-a', path: ROW_PATH });
  context.document.getElementById('wt-delete-confirm').value = 'feature-a';

  await context.submitDeleteWorktree();

  assert.strictEqual(requests.length, 1, 'the delete is never retried');
  assert.strictEqual(refreshes.length, 1, 'the stale panel is refreshed');
  assert.strictEqual(elements.get('wt-delete-err').textContent, 'No registered worktree matches path ' + ROW_PATH + '.');
  assert.strictEqual(elements.get('wt-delete-confirm').value, 'feature-a', 'the typed confirmation survives');
  assert.deepStrictEqual(closedModals, [], 'the modal stays open');
  assert.deepStrictEqual(toasts, [], 'no success toast for a deletion that did not happen');
});

// The API refuses a DELETE that names neither a repository nor a path with 400
// WORKTREE_CWD_REQUIRED (server/parts/51-compute-worktree.js). Every panel request carries `cwd`
// asserted by the two tests above — so the refusal is only reachable on a page whose panel never
// loaded (`_wtCache.repoRoot === ''`); it must read as an ordinary inline failure and NOT as a stale
// row, which is what a WORKTREE_NOT_FOUND/WORKTREE_AMBIGUOUS reply means.
test('a 400 WORKTREE_CWD_REQUIRED is an ordinary inline failure, never a stale-row refresh', async () => {
  const missing = "Missing ?cwd=. Pass the repository's absolute path (the panel sends ?cwd=<repo>);"
    + ' without it this route would read the worktree inventory from the CTM install directory,'
    + ' which does not hold your worktrees.';
  const { context, elements, toasts, closedModals, refreshes, requests } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 400, ok: false, body: { error: missing, code: 'WORKTREE_CWD_REQUIRED', cwd: '' } }],
  });

  context.openDeleteModal({ branch: 'feature-a', worktreeName: 'feature-a', path: ROW_PATH });
  await context.submitDeleteWorktree();

  assert.strictEqual(requests.length, 1);
  assert.strictEqual(deleteQuery(requests[0]).params.cwd, '/repo', 'the panel always names the workspace it is looking at');
  assert.strictEqual(elements.get('wt-delete-err').textContent, missing, 'the server message is shown verbatim');
  assert.strictEqual(refreshes.length, 0, 'a missing cwd is not a stale row');
  assert.deepStrictEqual(closedModals, []);
  assert.deepStrictEqual(toasts, []);
});

test('a typed WORKTREE_AMBIGUOUS refusal refreshes the stale list exactly the same way', async () => {
  const { context, elements, toasts, closedModals, refreshes, requests } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 409, ok: false, body: { error: '2 registered worktrees match name "feature-a".', code: 'WORKTREE_AMBIGUOUS' } }],
  });

  context.openDeleteModal({ branch: 'feature-a', worktreeName: 'feature-a', path: ROW_PATH });

  await context.submitDeleteWorktree();

  assert.strictEqual(requests.length, 1);
  assert.strictEqual(refreshes.length, 1);
  assert.strictEqual(elements.get('wt-delete-err').textContent, '2 registered worktrees match name "feature-a".');
  assert.deepStrictEqual(closedModals, []);
  assert.deepStrictEqual(toasts, []);
});

test('an ordinary 409 refusal is unchanged — inline error, no refresh, no toast', async () => {
  const { context, elements, toasts, closedModals, refreshes, requests } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 409, ok: false, body: { error: 'Worktree is in use by an active session.' } }],
  });

  context.openDeleteModal({ branch: 'feature-a', path: ROW_PATH });

  await context.submitDeleteWorktree();

  assert.strictEqual(requests.length, 1);
  assert.strictEqual(refreshes.length, 0);
  assert.strictEqual(elements.get('wt-delete-err').textContent, 'Worktree is in use by an active session.');
  assert.deepStrictEqual(closedModals, []);
  assert.deepStrictEqual(toasts, []);
});

test('a failed refresh never replaces the original deletion error', async () => {
  const { context, elements, toasts, refreshes } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 404, ok: false, body: { error: 'Nothing was deleted.', code: 'WORKTREE_NOT_FOUND' } }],
    refreshError: new Error('Failed to load worktrees: HTTP 500'),
  });

  context.openDeleteModal({ branch: 'feature-a', path: ROW_PATH });

  await context.submitDeleteWorktree();

  assert.strictEqual(refreshes.length, 1);
  assert.strictEqual(elements.get('wt-delete-err').textContent, 'Nothing was deleted.');
  assert.deepStrictEqual(toasts, []);
});

test('the unmerged-commits guard still wins a blocked 409 and never refreshes', async () => {
  const { context, elements, toasts, closedModals, refreshes } = loadPhone.loadDeleteHelpers({
    responses: [{ status: 409, ok: false, body: { blocked: true, commitList: [{ sha: 'abc1234', subject: 'wip' }], unmergedCommits: 1 } }],
  });

  context.openDeleteModal({ branch: 'feature-a', path: ROW_PATH });

  await context.submitDeleteWorktree();

  assert.strictEqual(elements.get('wt-delete-unmerged').style.display, '');
  assert.strictEqual(elements.get('wt-delete-unmerged-list').children.length, 1);
  assert.strictEqual(refreshes.length, 0);
  assert.deepStrictEqual(closedModals, []);
  assert.deepStrictEqual(toasts, []);
});
