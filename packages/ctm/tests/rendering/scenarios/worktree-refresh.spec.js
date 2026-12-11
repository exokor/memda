// @ts-check
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  makeCodexTmpDir,
  restartServer,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { sanitizedGitEnv } = require('../../../../../tools/git-test-env');
// The CTM workspace directory, off the layout table: the native fixture creates its nested checkout at
// this tree's own project directory.
const NATIVE_SUBDIR = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
installRenderIsolation(test);

function worktreesPayload(behind, opts = {}) {
  const isBehind = behind > 0;
  const active = opts.active === true;
  const activeSyncEligible = opts.activeSyncEligible === true;
  const mainRemote = {
    branch: 'main',
    remote: 'origin/main',
    ahead: 0,
    behind: 0,
    state: 'synced',
    summary: 'main is synced with origin/main',
  };
  return {
    cwd: '/tmp/ctm-worktree-refresh',
    mainRemote,
    counts: {
      total: 2,
      ghost: 0,
      ahead: 0,
      behind: isBehind ? 1 : 0,
      diverged: 0,
      dirty: 0,
      clean: isBehind ? 0 : 1,
      detached: 0,
      active: active ? 1 : 0,
      readyToFinish: 0,
      safeCleanup: isBehind ? 0 : 1,
      nonCanonical: 0,
      mainIssue: 0,
      needsAction: isBehind ? 1 : 0,
    },
    worktrees: [
      {
        path: '/tmp/ctm-worktree-refresh',
        branch: 'main',
        worktreeName: 'tools',
        isMain: true,
        state: 'primary',
        isCanonical: true,
        isGhost: false,
        mainRemote,
        summary: 'Primary worktree',
      },
      {
        path: '/tmp/ctm-worktree-refresh/.claude/worktrees/feature-a',
        branch: 'feature-a',
        worktreeName: 'feature-a',
        isMain: false,
        state: isBehind ? 'behind' : 'clean',
        isCanonical: true,
        isGhost: false,
        ahead: 0,
        behind,
        dirtyFiles: 0,
        unmergedCommits: 0,
        safeCleanup: !isBehind,
        lastActivity: '2026-04-29T12:00:00.000Z',
        lastActivityRel: '1m ago',
        mainRemote,
        summary: isBehind ? '1 behind - sync from main' : 'Clean - synced with main',
        sessionId: active ? 'session-active-feature-a' : undefined,
        sessionLabel: active ? 'active feature session' : undefined,
        sessionStatus: active ? (activeSyncEligible ? 'idle' : 'running') : undefined,
        activeSyncEligible: active ? activeSyncEligible : undefined,
        activeSyncBlockReason: active && !activeSyncEligible ? 'Wait for the active session to become idle before syncing from main.' : undefined,
        recommendedAction: active
          ? activeSyncEligible
            ? { kind: 'sync_active_idle', label: 'Sync while idle', tone: 'warning', reason: 'Active session is idle and tracked files are clean; sync can proceed with confirmation.' }
            : { kind: 'open_session', label: 'Open session', tone: 'info', reason: 'Active session is using this worktree: active feature session' }
          : isBehind
          ? { kind: 'sync_branch', label: 'Sync', tone: 'warning', reason: 'Branch is behind main.' }
          : { kind: 'cleanup', label: 'Clean up', tone: 'neutral', reason: 'No unmerged commits or dirty files.' },
      },
    ],
  };
}

function worktreeInventoryPayload() {
  return {
    cwd: '/tmp/ctm-worktree-refresh',
    mainBranch: 'main',
    counts: {
      totalBranches: 6,
      bareBranches: 4,
      orphanBranches: 4,
      safeBranches: 1,
      orphanWorktrees: 0,
      safeWorktrees: 0,
      orphanTotal: 4,
      safeTotal: 1,
    },
    worktrees: [
      { path: '/tmp/ctm-worktree-refresh', branch: 'main', isMain: true },
      { path: '/tmp/ctm-worktree-refresh/.claude/worktrees/feature-a', branch: 'feature-a', safeToClean: false },
    ],
    branches: [
      {
        ref: 'main',
        head: 'aaaaaaa',
        hasWorktree: true,
        worktreePath: '/tmp/ctm-worktree-refresh',
        merged: true,
        isMain: true,
        internal: false,
        linked: true,
        isOrphan: false,
        safeToClean: false,
      },
      {
        ref: 'fix-safe-branch',
        head: 'bbbbbbb',
        ageDays: 2,
        hasWorktree: false,
        worktreePath: '',
        merged: true,
        isMain: false,
        internal: false,
        linked: false,
        isOrphan: true,
        safeToClean: true,
      },
      {
        ref: 'example-attempt1-backup',
        head: 'ccccccc',
        ageDays: 1,
        hasWorktree: false,
        worktreePath: '',
        merged: false,
        isMain: false,
        internal: false,
        linked: false,
        isOrphan: true,
        safeToClean: false,
      },
      {
        ref: 'example/pre-sync/remote/20260101000000-abcdef1234',
        head: 'ddddddd',
        ageDays: 3,
        hasWorktree: false,
        worktreePath: '',
        merged: true,
        isMain: false,
        internal: true,
        linked: false,
        isOrphan: true,
        safeToClean: false,
      },
      {
        ref: '_remote_main',
        head: 'eeeeeee',
        ageDays: 5,
        hasWorktree: false,
        worktreePath: '',
        merged: true,
        isMain: false,
        internal: true,
        linked: false,
        isOrphan: true,
        safeToClean: false,
      },
      {
        ref: 'linked-history-branch',
        head: 'fffffff',
        ageDays: 4,
        hasWorktree: false,
        worktreePath: '',
        merged: true,
        isMain: false,
        internal: false,
        linked: true,
        linkedSource: 'agent_session',
        sessionLabel: 'past task',
        isOrphan: false,
        safeToClean: false,
      },
    ],
  };
}

function jsonResponse(payload) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
}

test.describe('Worktrees panel refresh', () => {
  test('post-sync refresh wins over stale in-flight worktree lists', async ({ page }) => {
    let listCalls = 0;
    const listUrls = [];
    let heldRoute;
    let releaseHeldRoute;
    const heldRouteCaptured = new Promise(resolve => { releaseHeldRoute = resolve; });

    await page.route('**/api/worktrees?**', async (route) => {
      listCalls += 1;
      listUrls.push(route.request().url());
      if (listCalls === 1) {
        await route.fulfill(jsonResponse(worktreesPayload(1)));
        return;
      }
      if (listCalls === 2) {
        heldRoute = route;
        releaseHeldRoute();
        return;
      }
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });

    await page.route('**/api/worktrees/sync-all?**', async (route) => {
      await route.fulfill(jsonResponse({
        ok: true,
        strategy: 'merge',
        total: 1,
        synced: 1,
        failed: 0,
        skipped: 0,
        results: [{ ok: true, branch: 'feature-a', merged: true, strategy: 'merge' }],
        skippedBranches: [],
      }));
    });

    page.on('dialog', dialog => dialog.accept());

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));
    await expect(page.locator('#worktrees-body')).toContainText('1 behind');

    await page.evaluate(() => { window.__heldWorktreeLoad = loadWorktreesPanel(); });
    await heldRouteCaptured;

    await page.click('#wt-sync-all-btn');
    await expect(page.locator('#worktrees-body')).toContainText('Clean - synced with main');
    await expect(page.locator('#worktrees-body')).toContainText('Sync all finished: 1 synced.');
    expect(listCalls).toBe(3);
    expect(listUrls[2]).toContain('_wt_refresh=');

    await heldRoute.fulfill(jsonResponse(worktreesPayload(1)));
    // A barrier (replaces a fixed 150 ms sleep). The held response is deliberately stale, so
    // its load is dropped by the panel's sequence guard (`if (requestId !== _wtLoadSeq) return;`,
    // public/js/app/worktrees-panel.js:243) and must not repaint the body. Wait for that exact
    // ordered event -- the held load promise (assigned at :251) settling -- instead of a delay.
    await page.evaluate(() => window.__heldWorktreeLoad);
    await expect(page.locator('#worktrees-body')).toContainText('Clean - synced with main');
    await expect(page.locator('#worktrees-body')).not.toContainText('1 behind');
  });

  test('active behind worktrees show sync as blocked, not as an available action', async ({ page }) => {
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(1, { active: true })));
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('1 behind - sync from main - Wait for the active session to become idle before syncing from main.');
    await expect(body.getByRole('button', { name: 'Sync blocked' })).toBeVisible();
    await expect(body.getByRole('button', { name: '↓ Sync' })).toHaveCount(0);
    await expect(page.locator('#wt-sync-all-btn')).toBeHidden();
  });

  test('idle active behind worktrees expose guarded sync while idle', async ({ page }) => {
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(1, { active: true, activeSyncEligible: true })));
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('1 behind - sync from main');
    await expect(body.getByRole('button', { name: 'Sync while idle' })).toBeVisible();
    await expect(body.getByRole('button', { name: 'Sync blocked' })).toHaveCount(0);
    await expect(page.locator('#wt-sync-all-btn')).toBeVisible();
    await expect(page.locator('#wt-sync-all-btn')).toHaveAttribute('title', /tracked-clean/);
  });

  test('renders fallback list when remembered cwd cannot list worktrees', async ({ page }) => {
    await page.route('**/api/worktrees?**', async (route) => {
      const payload = worktreesPayload(0);
      payload.cwdWarning = {
        requestedCwd: '/Users/example-test/ws/home',
        fallbackCwd: payload.cwd,
        reason: 'cwd must be inside a Git work tree',
      };
      await route.fulfill(jsonResponse(payload));
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('Showing default worktrees');
    await expect(body).toContainText('cwd must be inside a Git work tree');
    await expect(body).toContainText('Clean - synced with main');
    await expect(body).not.toContainText('Failed to load worktrees');
  });

  test('groups bare branch cleanup states by safety', async ({ page }) => {
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/inventory?**', async (route) => {
      await route.fulfill(jsonResponse(worktreeInventoryPayload()));
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('Bare branches');
    await expect(body).toContainText('1 safe to clean');
    await expect(body).toContainText('1 need review');
    await expect(body).toContainText('2 internal snapshots kept');
    await expect(body).toContainText('Safe to clean (1)');
    await expect(body).toContainText('Needs review (1)');
    await expect(body).toContainText('Internal snapshots (2)');
    await expect(body).toContainText('fix-safe-branch');
    await expect(body).toContainText('example-attempt1-backup');
    await expect(body).not.toContainText('example/pre-sync/remote/20260101000000-abcdef1234');
    await expect(page.locator('#wt-clean-orphans-btn')).toHaveText('Clean safe orphans (1)');

    await body.getByRole('button', { name: 'Show', exact: true }).click();
    await expect(body).toContainText('example/pre-sync/remote/20260101000000-abcdef1234');
    await expect(body).toContainText('_remote_main');
  });
});

// --- native branch tracking ----------------------------------------------------------
// The session is a REAL Codex-style resume launch whose canonical rollout is written to
// disk and appended to from OUTSIDE the browser process. Every value asserted below is
// produced by the production chain (WS session payload -> tracking runtime -> durable
// owner -> Git observation -> projection -> render): no state.sessions metadata, no
// workspaceTracking injection, and no stubbed WS handler.
// primary `repo` on main, linked `a` on branch-a (1 tracked dirty file), nested linked
// `b` inside `a` on branch-b (2 tracked dirty files). The untracked nested `.worktrees/`
// directory never changes A's tracked count.
function buildNativeBranchFixture(rootDir) {
  const repo = path.join(rootDir, 'repo');
  const a = path.join(rootDir, 'a');
  const b = path.join(a, '.worktrees', 'nested-b');
  const git = (args, cwd = repo) => execFileSync('git', args, { cwd, env: sanitizedGitEnv(), stdio: 'pipe' });
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'core.hooksPath', path.join(rootDir, 'empty-hooks')]);
  fs.writeFileSync(path.join(repo, 'first.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'second.txt'), 'base\n');
  git(['add', 'first.txt', 'second.txt']);
  git(['commit', '-qm', 'fixture']);
  git(['worktree', 'add', '-qb', 'branch-a', a]);
  git(['worktree', 'add', '-qb', 'branch-b', b]);
  fs.writeFileSync(path.join(a, 'first.txt'), 'changed a\n');
  fs.writeFileSync(path.join(b, 'first.txt'), 'changed b\n');
  fs.writeFileSync(path.join(b, 'second.txt'), 'changed b\n');
  for (const dir of [a, b]) fs.mkdirSync(path.join(dir, NATIVE_SUBDIR));
  return { repo, a, b };
}

// The runner's basename contains "codex" so production classifies the session as Codex. It
// ignores resume arguments (production resolves the provider thread from argv) and never
// truncates an existing rollout, so a relaunch preserves the same transcript/thread.
function nativeRunnerSource({ threadId, rolloutDir, rolloutPath, cwd }) {
  return `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const threadId = ${JSON.stringify(threadId)};
const rolloutDir = ${JSON.stringify(rolloutDir)};
const rolloutPath = ${JSON.stringify(rolloutPath)};
const startedAt = ${JSON.stringify(new Date().toISOString())};
fs.mkdirSync(rolloutDir, { recursive: true, mode: 0o700 });
if (!fs.existsSync(rolloutPath)) {
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ type: 'session_meta', timestamp: startedAt, payload: { id: threadId, cwd: ${JSON.stringify(cwd)}, timestamp: startedAt, model: 'gpt-5.5', originator: 'codex-tui' } }),
    JSON.stringify({ type: 'event_msg', timestamp: startedAt, payload: { type: 'user_message', message: 'native rollout fixture prompt', turn_id: 'turn-fixture' } }),
  ].join('\\n') + '\\n', 'utf8');
}
process.stdout.write('NATIVE_READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', () => {});
setInterval(() => {}, 60000);
`;
}

// One native completed-item record in the observed wire shape. Commands/output are never
// branch evidence, so none is emitted here.
function nativeCompletionRecord({ threadId, worktreePath, itemId, subdir = NATIVE_SUBDIR }) {
  const completedAtMs = Date.now();
  return {
    type: 'event_msg',
    timestamp: new Date(completedAtMs).toISOString(),
    payload: {
      type: 'item_completed',
      thread_id: threadId,
      turn_id: `turn-${itemId}`,
      started_at_ms: completedAtMs - 1000,
      completed_at_ms: completedAtMs,
      item: {
        type: 'CommandExecution',
        id: itemId,
        cwd: pathToFileURL(path.join(worktreePath, subdir)).href,
        source: 'unified_exec_startup',
        status: 'completed',
        exit_code: 0,
      },
    },
  };
}

// Deterministic append/wait through the production stream diagnostic: the linked canonical
// rollout is drained and its byte cursor reported, so no test ever sleeps.
async function nativeStreamProgress(port, sessionId) {
  const response = await fetch(`http://127.0.0.1:${port}/api/diagnostics/test/session-stream-progress?sessionId=${encodeURIComponent(sessionId)}`);
  expect(response.status).toBe(200);
  return (await response.json())?.progress || null;
}

async function appendNativeAndDrain(port, sessionId, rolloutPath, record) {
  fs.appendFileSync(rolloutPath, `${JSON.stringify(record)}\n`, 'utf8');
  const size = fs.statSync(rolloutPath).size;
  await expect.poll(async () => Number((await nativeStreamProgress(port, sessionId))?.cursor || 0), {
    timeout: test.info().timeout,
    message: `native record drained to ${size} bytes`,
  }).toBeGreaterThanOrEqual(size);
}

async function waitForNativeLink(port, sessionId, rolloutPath) {
  const expected = path.basename(rolloutPath);
  await expect.poll(async () => (await nativeStreamProgress(port, sessionId))?.file || '', {
    timeout: test.info().timeout,
    message: 'production linked the canonical native rollout to this CTM session',
  }).toBe(expected);
}

// Read-only durable owner state: the same table lib/storage/session-workspace-activity-store
// writes. No bare db.initDb()/brain.initDb(); the isolated dev dataDir only.
function readDurableWorkspaceState(sessionId) {
  const dbPath = resolveTableDbPath(
    'session_workspace_activity',
    path.join(getServerInfo().dataDir, 'task-manager.db'),
  );
  const handle = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = handle.prepare('SELECT session_epoch, state_json FROM session_workspace_activity WHERE session_id = ?').get(sessionId);
    return row ? { sessionEpoch: Number(row.session_epoch), state: JSON.parse(row.state_json) } : null;
  } finally {
    handle.close();
  }
}

async function readDurableStateWhen(sessionId, predicate, message) {
  let row = null;
  await expect.poll(() => {
    row = readDurableWorkspaceState(sessionId);
    return !!row && predicate(row.state);
  // No test-local deadline. expect.timeout is 60000 (tests/rendering/playwright.config.js),
  // no shorter than the removed 30000; the poll already waits on the asserted durable state.
  }, { message }).toBe(true);
  return row;
}

async function expectNativeRow(page, sid, branchFull, dirty, dir) {
  const row = page.locator(`#session-list .session-item[data-session-id="${sid}"]`);
  const sidebar = row.locator('.branch-badge');
  const attention = row.locator('.worktree-attn-badge');
  const tab = page.locator(`#tabbar .tab[data-session-id="${sid}"] .branch-badge`);
  const short = branchFull.split('/').pop();
  // The site's timeout: 60000 equalled the fallback (expect.timeout 60000,
  // tests/rendering/playwright.config.js), so dropping the option is byte-equivalent for the
  // deadline and no shorter.
  await expect(sidebar).toHaveAttribute('data-branch-full', branchFull);
  await expect(sidebar).toHaveAttribute('data-branch-short', short);
  await expect(sidebar).toHaveAttribute('data-branch-namespace', '');
  await expect(attention).toContainText(`✎${dirty}`);
  await expect(tab).toContainText(short);
  await expect(tab).not.toContainText('✎');
  const selectionPath = await page.evaluate((id) => window._ctmState?.sessions?.get(id)?.meta?.workspaceTracking?.selection?.path || '',
    sid);
  expect(selectionPath).toBe(fs.realpathSync(dir));
}

// The selected-row palette (public/css/app.css:2258 branch chip, :2311 amber attention).
async function expectSelectedNativeColors(page, sid) {
  await page.evaluate((id) => {
    if (typeof activateTab === 'function') activateTab(id);
    if (typeof renderSessionList === 'function') renderSessionList(true);
    if (typeof renderTabs === 'function') renderTabs(true);
  }, sid);
  await expect(page.locator(`#session-list .session-item[data-session-id="${sid}"]`)).toHaveClass(/active/);
  const colors = await page.evaluate((id) => {
    const style = (selector) => { const css = getComputedStyle(document.querySelector(selector)); return { color: css.color }; };
    return {
      branch: style(`#session-list [data-session-id="${id}"] .branch-badge`),
      attention: style(`#session-list [data-session-id="${id}"] .worktree-attn-badge`),
    };
  }, sid);
  expect(colors.branch.color).toBe('rgb(17, 24, 39)');
  expect(colors.attention.color).toBe('rgb(63, 42, 5)');
}

async function expectNativeBranchInBothRenderModes(page, sid, dirty) {
  for (const coalesce of ['0', '1']) {
    await page.evaluate((value) => { window.CTM_STREAM_CHROME_COALESCE = value; }, coalesce);
    // Normal renders are used only to flush pending work in this mode.
    await page.evaluate(() => {
      if (typeof renderSessionList === 'function') renderSessionList(true);
      if (typeof renderTabs === 'function') renderTabs(true);
    });
    const row = page.locator(`#session-list .session-item[data-session-id="${sid}"]`);
    await expect(row.locator('.branch-badge')).toHaveAttribute('data-branch-full', 'branch-b');
    await expect(row.locator('.worktree-attn-badge')).toContainText(`✎${dirty}`);
    await page.screenshot({ path: test.info().outputPath(`native-branch-coalesce-${coalesce}.png`) });
  }
}

async function waitForRestoredSession(page, sid) {
  // No test-local deadline. Its only caller is the restart test below, which sets its own
  // hang guard (test.setTimeout(600000) at :569) -- strictly longer than the removed 120000 --
  // and the wait already waits on the exact restored-session state it asserts.
  await page.waitForFunction((id) => {
    const session = window._ctmState?.sessions?.get(id);
    return !!(session && session.term && document.querySelector(`[id="term-${id}"] .xterm-screen`));
  }, sid);
}

// The Codex root THIS isolated dev server owns. Derived ONLY from the isolated dev dataDir's fake
// HOME — never from the host's CODEX_HOME / CTM_CODEX_SESSIONS_DIR, which _renderEnv spreads
// through unmodified, so inferring a path from them could write the user's real transcript root.
function nativeCodexHomeForTest() {
  return path.join(getServerInfo().dataDir, 'home', '.codex');
}

function nativeCodexSessionsRootForTest() {
  return path.join(nativeCodexHomeForTest(), 'sessions');
}

// EVERY native restart (setup + both measured continuity restarts) must re-pin the isolated Codex
// root: dev-server's restartServer takes `envOverrides: options.env || {}`, so a previous restart's
// env is NOT carried forward — _spawnRenderPair rebuilds _renderEnv plus only THIS call's overrides.
// Omitting it on a later restart would drop the fake source root and the restored server would no
// longer link the fixture rollout. The setup call also re-runs the watcher's boot scan, which
// attaches the day directory created below immediately instead of waiting for the next 60 s scan.
async function restartNativeCodexRoot() {
  await restartServer({
    env: {
      CODEX_HOME: nativeCodexHomeForTest(),
      CTM_CODEX_SESSIONS_DIR: nativeCodexSessionsRootForTest(),
    },
  });
}

test.describe('Native Codex branch tracking', () => {
  test('real native rollout keeps the executor worktree through two isolated CTM restarts', async ({ page }) => {
    test.setTimeout(600000);
    const fixtureRoot = makeCodexTmpDir('native-branch');
    const runnerDir = makeCodexTmpDir('native-branch-runner');
    const { a, b } = buildNativeBranchFixture(fixtureRoot);
    const threadId = crypto.randomUUID();
    const startedAt = new Date();
    const dateParts = startedAt.toISOString().slice(0, 10).split('-');
    const rolloutDir = path.join(nativeCodexSessionsRootForTest(), dateParts[0], dateParts[1], dateParts[2]);
    fs.mkdirSync(rolloutDir, { recursive: true, mode: 0o700 });
    const rolloutStamp = startedAt.toISOString().replace(/\..*$/, '').replace(/:/g, '-');
    const rolloutPath = path.join(rolloutDir, `rollout-${rolloutStamp}-${threadId}.jsonl`);
    const runner = path.join(runnerDir, 'codex-native-branch-runner');
    fs.writeFileSync(runner, nativeRunnerSource({ threadId, rolloutDir, rolloutPath, cwd: a }), 'utf8');
    fs.chmodSync(runner, 0o755);
    // No Codex state DB row is fabricated here: lib/codex-link-preparation.js builds the async
    // rollout index before its indexOnly source
    // lookup, so the rollout FILE above is resolved on the initial link and on every restored boot
    // without a state row. This directory therefore stays state-DB-free, like a real CODEX_HOME
    // whose state_5.sqlite is missing or unreadable.
    try {
      // Pin the isolated Codex root and attach the watcher to the day directory above BEFORE the
      // session exists (setup restart, not one of the two measured restarts).
      await restartNativeCodexRoot();
      await openCTM(page);
      // A Codex resume launch: production resolves the provider thread from argv and links
      // the canonical rollout this fixture writes. The runner ignores the resume arguments.
      const sid = await createSession(page, runner, ['resume', threadId], { cwd: a, cols: 120, rows: 24 });
      await waitForTerminalOutput(page, 'NATIVE_READY', { sessionId: sid });
      await waitForNativeLink(getServerInfo().port, sid, rolloutPath);

      // 1. Native completion in the nested linked worktree B, appended outside the browser.
      await appendNativeAndDrain(getServerInfo().port, sid, rolloutPath,
        nativeCompletionRecord({ threadId, worktreePath: b, itemId: `exec-${crypto.randomUUID()}` }));
      await expectNativeRow(page, sid, 'branch-b', 2, b);
      await expectSelectedNativeColors(page, sid);
      await page.screenshot({ path: test.info().outputPath('native-branch-b.png') });
      await expectNativeBranchInBothRenderModes(page, sid, 2);

      // 2. Isolated CTM restart #1: the selection survives, the source binding epoch,
      // fingerprint and cursor do not move merely because the old tail replays.
      const before1 = await readDurableStateWhen(sid, (state) => state.selection?.path === fs.realpathSync(b), 'durable selection B before restart 1');
      expect(before1.state.selection.workspaceIncarnation.startsWith('v2:')).toBe(true);
      await restartNativeCodexRoot();
      await openCTM(page);
      await waitForRestoredSession(page, sid);
      // Re-pin proves the restored server actually re-linked the canonical native rollout before any
      // continuity snapshot: durable B state alone could pass without the replay/live-source path.
      await waitForNativeLink(getServerInfo().port, sid, rolloutPath);
      await expectNativeRow(page, sid, 'branch-b', 2, b);
      const after1 = await readDurableStateWhen(sid, (state) => state.selection?.path === fs.realpathSync(b), 'durable selection B after restart 1');
      expectRestartContinuity(before1, after1);

      // 3. Second isolated restart proves the same for a restarted session context.
      await restartNativeCodexRoot();
      await openCTM(page);
      await waitForRestoredSession(page, sid);
      await waitForNativeLink(getServerInfo().port, sid, rolloutPath);
      await expectNativeRow(page, sid, 'branch-b', 2, b);
      const after2 = await readDurableStateWhen(sid, (state) => state.selection?.path === fs.realpathSync(b), 'durable selection B after restart 2');
      expectRestartContinuity(before1, after2);

      // 4. Replay fencing must not disable updates: a NEW completion for A still replaces B.
      await appendNativeAndDrain(getServerInfo().port, sid, rolloutPath,
        nativeCompletionRecord({ threadId, worktreePath: a, itemId: `exec-${crypto.randomUUID()}` }));
      await expectNativeRow(page, sid, 'branch-a', 1, a);
      const afterNew = await readDurableStateWhen(sid, (state) => state.selection?.path === fs.realpathSync(a), 'durable selection A after a new completion');
      expect(afterNew.state.nextActivitySeq).toBeGreaterThan(after2.state.nextActivitySeq);
      await page.screenshot({ path: test.info().outputPath('native-branch-a-after-restarts.png') });
    } finally {
      try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* best effort */ }
      try { fs.rmSync(runnerDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
});

function expectRestartContinuity(before, after) {
  expect(after.state.selection.workspaceIncarnation).toBe(before.state.selection.workspaceIncarnation);
  expect(after.state.selection.workspaceKey).toBe(before.state.selection.workspaceKey);
  expect(after.state.sourceBindings).toEqual(before.state.sourceBindings);
  expect(after.state.sourceCursors).toEqual(before.state.sourceCursors);
  expect(after.state.selectionVersion).toBe(before.state.selectionVersion);
  expect(after.state.nextActivitySeq).toBe(before.state.nextActivitySeq);
  // The CTM session epoch is recreated per process and must advance across a restart.
  expect(after.sessionEpoch).toBeGreaterThan(before.sessionEpoch);
}

// --- the delete dialog carries the row's real
// path. The API deletes by path, so a stale row can never fall back to a reusable name.
const DELETE_ROW_PATH = '/tmp/ctm-worktree-refresh/.claude/worktrees/feature-a';

function worktreesPayloadWithoutFeatureA() {
  const payload = worktreesPayload(0);
  payload.worktrees = payload.worktrees.filter((wt) => wt.isMain);
  payload.counts = { ...payload.counts, total: 1, clean: 0, safeCleanup: 0, needsAction: 0 };
  return payload;
}

async function routeWorktreeDelete(page, deleteUrls, response) {
  await page.route('**/api/worktrees/*', async (route) => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
    deleteUrls.push(route.request().url());
    await route.fulfill(response);
  });
}

function sentDeleteQuery(rawUrl) {
  const url = new URL(rawUrl, 'http://ctm.test');
  return { pathname: url.pathname, params: Object.fromEntries(url.searchParams) };
}

test.describe('worktree delete identity', () => {
  test('the dialog shows the row path, sends it, and still closes + toasts + refreshes on success', async ({ page }) => {
    let listCalls = 0;
    const deletes = [];
    await page.route('**/api/worktrees?**', async (route) => {
      listCalls += 1;
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await routeWorktreeDelete(page, deletes, jsonResponse({ ok: true, branchDeleted: true }));

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('Clean - synced with main');

    await body.getByRole('button', { name: 'Clean up' }).click();
    const modal = page.locator('#wt-delete-modal');
    await expect(modal).toBeVisible();
    await expect(page.locator('#wt-delete-summary')).toHaveText('Delete worktree "feature-a" at ' + DELETE_ROW_PATH + '.');

    const listCallsBefore = listCalls;
    await page.click('#wt-delete-btn');

    await expect.poll(() => deletes.length).toBe(1);
    const sent = sentDeleteQuery(deletes[0]);
    expect(sent.pathname).toBe('/api/worktrees/feature-a');
    expect(Object.keys(sent.params).sort()).toEqual(['cwd', 'delete_branch', 'path', 'token']);
    expect(sent.params.path).toBe(DELETE_ROW_PATH);
    expect(sent.params.cwd).toBe('/tmp/ctm-worktree-refresh');
    expect(sent.params.delete_branch).toBe('1');

    await expect(modal).toBeHidden();
    await expect(page.locator('#toast-container .toast-msg').filter({ hasText: 'Deleted worktree: feature-a' })).toHaveCount(1);
    await expect.poll(() => listCalls).toBeGreaterThan(listCallsBefore);
  });

  test('a typed 404 refusal refreshes the stale row, keeps the inline error, and never claims success', async ({ page }) => {
    let listCalls = 0;
    // The panel may list worktrees more than once before the click (boot restore + nav), so the
    // mocked registry is keyed on whether the row was actually removed, never on a call count.
    let rowGone = false;
    const deletes = [];
    await page.route('**/api/worktrees?**', async (route) => {
      listCalls += 1;
      await route.fulfill(jsonResponse(rowGone ? worktreesPayloadWithoutFeatureA() : worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/*', async (route) => {
      if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
      deletes.push(route.request().url());
      rowGone = true;
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'No registered worktree matches path ' + DELETE_ROW_PATH + '.', code: 'WORKTREE_NOT_FOUND' }),
      });
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));

    const body = page.locator('#worktrees-body');
    await expect(body).toContainText('Clean - synced with main');

    await body.getByRole('button', { name: 'Clean up' }).click();
    const modal = page.locator('#wt-delete-modal');
    await expect(modal).toBeVisible();
    await expect(page.locator('#wt-delete-summary')).toHaveText('Delete worktree "feature-a" at ' + DELETE_ROW_PATH + '.');

    const listCallsBefore = listCalls;
    await page.click('#wt-delete-btn');

    // The inline error is written AFTER the refresh resolves, so it is the causal barrier for
    // every reading below: the list has already been re-fetched and re-rendered by then.
    await expect(page.locator('#wt-delete-err')).toHaveText('No registered worktree matches path ' + DELETE_ROW_PATH + '.');
    expect(deletes.length).toBe(1);
    await expect.poll(() => listCalls).toBeGreaterThan(listCallsBefore);
    await expect(body).not.toContainText(DELETE_ROW_PATH);
    await expect(modal).toBeVisible();
    await expect(page.locator('#toast-container .toast-msg').filter({ hasText: 'Deleted worktree' })).toHaveCount(0);
  });
});
