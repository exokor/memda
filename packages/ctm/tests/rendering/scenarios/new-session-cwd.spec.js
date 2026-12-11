// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalLogicalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
// The CTM project's own directory name for the fixture project folder below: the picker's fixture
// names a project directory, so it comes from the layout table rather than from a spelled segment
// (tools/layout-literal-lint.js).
const { projectDirs } = require('../../../../../tools/lib-repo-layout');
const PROJECT_DIR = path.basename(projectDirs().ctm);

installRenderIsolation(test);

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'ctm@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'CTM Test'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# external repo\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  commitStaged(dir, 'init');
}

// `git commit` with an unchanged (or empty) index exits 1, which made every fixture below
// single-shot: a repeat of the same test in the same data dir (--repeat-each, a retry, a second
// run of the file against the same server) threw out of the fixture instead of exercising the
// behavior. Commit only when the index really differs from HEAD.
function commitStaged(dir, message) {
  try {
    execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: dir, stdio: 'ignore' });
    return;
  } catch (e) {
    if (e.status !== 1) throw e;
  }
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
}

// The slow checkout is a BARRIER, not a delay: the smudge filter blocks until the test drops
// the gate file, so "the checkout is slow" holds for exactly as long as the test needs to
// observe the progress UI. The previous form slept a fixed 5 s and hoped the progress
// assertions finished first — a wall-clock race in BOTH directions (if the checkout wins, the
// modal closes before the assertions run; if the host is loaded, the checkout outlives the
// deadline the test gave the session to appear — the night-1 failure), and 5 s of real time
// burned on every run. The loop is bounded far above this test's own hang guard, so the gate
// can delay a run but can never turn a hang into a pass.
function addSlowCheckoutFile(dir, gateFile) {
  const smudge = `sh -c 'i=0; while [ ! -e "${gateFile}" ] && [ $i -lt 1200 ]; do sleep 0.2; i=$((i+1)); done; cat'`;
  execFileSync('git', ['config', 'filter.ctm-slow.smudge', smudge], { cwd: dir });
  execFileSync('git', ['config', 'filter.ctm-slow.clean', 'cat'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.slow filter=ctm-slow\n');
  fs.writeFileSync(path.join(dir, 'checkout.slow'), 'slow checkout\n');
  execFileSync('git', ['add', '.gitattributes', 'checkout.slow'], { cwd: dir });
  commitStaged(dir, 'add slow checkout');
}

// Writing the field opens the picker's dropdown: `_nsPathHandleInput`
// (public/js/terminal/runtime-21.js:105) sets `_nsPathPickerState.open = true` on every `input`
// event, and `#ns-path-suggestions` is a real overlay (public/css/app.css:7889 —
// `position:absolute; z-index:140; top:calc(100% + 10px)` of `.ns-path-picker`) that covers the
// form fields below it. Playwright's actionability check for every later action on those fields
// ("Receives Events") then retries until the test's own timeout (this config sets no action
// timeout), which is a hang, not a failure. Whether the list is tall enough to reach the next
// field depends on how many projects/sessions the shared data dir has accumulated, so the overlap
// is data-dependent — the hang appeared from the third repeat on. A real user dismisses the
// dropdown with Escape (public/index.html:29467); do the same and wait for the settled hidden
// state instead of hoping the list stays short.
// Writing the field opens the picker dropdown — `_nsPathHandleInput`
// (public/js/terminal/runtime-21.js:105) sets `_nsPathPickerState.open = true` on every `input`
// event — and `#ns-path-suggestions` is an absolutely-positioned overlay (public/css/app.css:7889:
// `position:absolute; z-index:140; top:calc(100% + 10px)` of `.ns-path-picker`) that covers the
// fields below it. Measured on a failing run: the menu spanned y 565–650 while `#ns-label` spanned
// y 584–617, and the hit test at the label's centre landed on `ns-path-option-0`; Playwright's
// actionability check ("Receives Events") then retried until the test's own 60 s timeout — a hang,
// never a failure — and the overlap only appears once the shared data dir has accumulated enough
// options, which is why it showed up from the third repeat on. So drive the picker the way a user
// does — focus the field, type the path, click away — and wait for the settled closed state the
// app's own blur handler produces (public/index.html:29428, 120 ms later). Escape is NOT usable
// here: the global keydown handler (public/index.html:31048) closes every open modal overlay.
async function setNewSessionCwd(page, value) {
  const input = page.locator('#ns-cwd');
  await input.click();
  await input.fill(value);
  await page.locator('#new-session-modal h3').click();
  await expect(page.locator('#ns-path-suggestions')).toHaveClass(/hidden/);
}

// ── The REAL round trip ──
//
// Every case above drives the dialog's create path indirectly (the `worktree-ui.test` harness stubs
// `_wtCreateWithProgress` and `send`), so none of them proves a genuine HTTP round trip. The
// cases below do: the real dev server answers the real `GET /api/worktrees` probe and the real
// `POST /api/worktrees/create`, and the dialog's own live state is the evidence.

// The incident's exact input: a folder that exists on disk but is inside no Git work tree. It lives
// under the harness data dir (os.tmpdir(), never the repository), so no ancestor is a checkout.
function makeNonGitFolder(dataDir, name) {
  const dir = path.join(dataDir, 'external-projects', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Record every WS frame this page sends, so "no create was attempted" can be asserted at the layer
// the no-worktree path uses (the session `create` frame) as well as at the HTTP layer.
async function installSendRecorder(page) {
  await page.evaluate(() => {
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws || ws.__ctmSentFrames) return;
    const sent = [];
    const original = ws.send.bind(ws);
    ws.send = function (data) { sent.push(String(data)); return original(data); };
    ws.__ctmSentFrames = sent;
  });
}

async function sentCreateFrames(page) {
  return page.evaluate(() => (window._ctmState?.ws?.__ctmSentFrames || []).filter((frame) => {
    try { return JSON.parse(frame).type === 'create'; }
    catch { /* expected: a non-JSON frame is never a create */ return false; }
  }));
}

test.describe('new session cwd', () => {
  test('new session modal calls the editable name a session title', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());

    await expect(page.locator('#new-session-modal')).toBeVisible();
    await expect(page.locator('#new-session-modal label').filter({ hasText: 'Session Title (optional)' })).toBeVisible();
    await expect(page.locator('#new-session-modal label').filter({ hasText: 'Label (optional)' })).toHaveCount(0);
    await expect(page.locator('#ns-label')).toHaveAttribute('placeholder', 'Auto-generated');
    await expect(page.locator('#new-session-modal')).toContainText('Rename later by double-clicking the session tab title.');

    await page.locator('#ns-worktree').setChecked(true);
    await expect(page.locator('#ns-worktree-name')).toHaveAttribute('placeholder', 'Auto-generated from session title');
    await expect(page.locator('#ns-worktree-fields')).toContainText('Leave blank to generate a branch-safe name from the session title.');
  });

  test('smart path picker filters known folders and accepts keyboard selection', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const activeDir = path.join(dataDir, 'home', 'ws', 'active-path-picker-project');
    const knownDir = path.join(dataDir, 'home', 'ws', 'known-path-picker-project');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(knownDir, { recursive: true });

    await page.route('**/api/projects**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'known-path-picker-project', path: knownDir, exists: true }]),
      });
    });

    await openCTM(page);
    await page.evaluate(({ activeDir }) => {
      const now = Date.now();
      window._ctmState.sessions.set('smart-path-active', {
        id: 'smart-path-active',
        label: 'Active path picker',
        meta: { cwd: activeDir, lastActivity: now },
        status: 'running',
      });
    }, { activeDir });

    await page.evaluate(() => window.showNewSessionModal());
    const cwdInput = page.locator('#ns-cwd');
    await cwdInput.click();

    await expect(page.locator('#ns-path-suggestions')).toBeVisible();
    await expect(page.locator('#ns-path-suggestions')).toContainText('active-path-picker-project');
    await expect(page.locator('#ns-path-suggestions .ns-path-chip').filter({ hasText: '1 active' })).toBeVisible();
    const rowSeparation = await page.locator('#ns-path-suggestions .ns-path-option').filter({ hasText: 'active-path-picker-project' }).first().evaluate((el) => {
      const title = el.querySelector('.ns-path-title');
      const subtitle = el.querySelector('.ns-path-subtitle');
      const titleRect = title.getBoundingClientRect();
      const subtitleRect = subtitle.getBoundingClientRect();
      return {
        titleDisplay: getComputedStyle(title).display,
        subtitleDisplay: getComputedStyle(subtitle).display,
        verticalGap: subtitleRect.top - titleRect.bottom,
      };
    });
    expect(rowSeparation.titleDisplay).toBe('block');
    expect(rowSeparation.subtitleDisplay).toBe('block');
    expect(rowSeparation.verticalGap).toBeGreaterThanOrEqual(2);

    await cwdInput.fill('known-path-picker');
    await expect(page.locator('#ns-path-suggestions')).toContainText('known-path-picker-project');
    await expect(page.locator('#ns-path-suggestions .ns-path-chip.good').filter({ hasText: 'exists' })).toBeVisible();

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(cwdInput).toHaveValue(knownDir);
    await expect(page.locator('#ns-cwd-status')).toContainText('Known CTM project folder.');
    await expect(page.locator('#ns-path-suggestions')).toHaveClass(/hidden/);
  });

  test('smart path picker highlights the prefilled project instead of the first sorted project', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const toolsDir = path.join(dataDir, 'home', 'ws', PROJECT_DIR);
    const contosoDir = path.join(dataDir, 'home', 'ws', 'contoso');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.mkdirSync(contosoDir, { recursive: true });

    await page.route('**/api/projects**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: PROJECT_DIR, path: toolsDir, exists: true },
          { id: 'contoso', path: contosoDir, exists: true },
        ]),
      });
    });

    await openCTM(page);
    await page.evaluate(({ toolsDir, contosoDir, projectDirName }) => {
      const now = Date.now();
      window._ctmState.sessions.set('active-tools-tab', {
        id: 'active-tools-tab',
        label: `${projectDirName} active tab`,
        meta: { cwd: toolsDir, lastActivity: now - 10000 },
        status: 'running',
      });
      window._ctmState.sessions.set('latest-contoso-session', {
        id: 'latest-contoso-session',
        label: 'contoso latest session',
        meta: { cwd: contosoDir, lastActivity: now },
        status: 'idle',
      });
      window._ctmState.activeTab = 'active-tools-tab';
    }, { toolsDir, contosoDir, projectDirName: PROJECT_DIR });

    await page.evaluate(() => window.showNewSessionModal());
    const cwdInput = page.locator('#ns-cwd');
    await expect(cwdInput).toHaveValue(contosoDir);
    await cwdInput.click();
    await expect(page.locator('#ns-path-suggestions')).toBeVisible();
    await expect(page.locator('#ns-path-suggestions .ns-path-option').first()).toContainText(PROJECT_DIR);
    await expect(page.locator('#ns-path-suggestions .ns-path-option.active .ns-path-title')).toHaveText('contoso');

    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#ns-path-suggestions .ns-path-option.active .ns-path-title')).not.toHaveText('contoso');
  });

  test('smart path picker excludes folders that only exist on another CTM host', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const hostDir = path.join(dataDir, 'home', 'ws', 'demo-project');
    const laptopDir = '/Users/example-tester/ws/laptop-only-project';
    fs.mkdirSync(hostDir, { recursive: true });

    await page.route('**/api/projects**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'demo-project', path: hostDir, exists: true }]),
      });
    });
    await openCTM(page);
    await page.evaluate(({ hostDir, laptopDir }) => {
      const now = Date.now();
      window._ctmState.sessions.set('remote-host-session', {
        id: 'remote-host-session',
        meta: { cwd: hostDir, lastActivity: now - 1000 },
        status: 'idle',
      });
      window._ctmState.sessions.set('laptop-mirror-session', {
        id: 'laptop-mirror-session',
        meta: { cwd: laptopDir, lastActivity: now },
        status: 'idle',
      });
      window.allRecentSessions = [
        { sessionId: 'laptop-recent', cwd: laptopDir, project: laptopDir, modifiedAt: new Date(now).toISOString() },
      ];
    }, { hostDir, laptopDir });

    await page.evaluate(() => window.showNewSessionModal());
    const cwdInput = page.locator('#ns-cwd');
    await expect(cwdInput).toHaveValue(hostDir);
    await cwdInput.click();

    await expect(page.locator('#ns-path-suggestions')).toBeVisible();
    await expect(page.locator('#ns-path-suggestions')).toContainText('demo-project');
    await expect(page.locator('#ns-path-suggestions')).not.toContainText('laptop-only-project');
  });

  test('smart path picker preserves manual typed paths when dismissed', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const manualDir = path.join(dataDir, 'home', 'ws', 'manual-path-picker-project');
    fs.mkdirSync(manualDir, { recursive: true });

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    const cwdInput = page.locator('#ns-cwd');
    await cwdInput.click();
    await cwdInput.fill(manualDir);

    await expect(page.locator('#ns-path-suggestions')).toBeVisible();
    await expect(page.locator('#ns-cwd-status')).toContainText('Typed path.');

    await page.keyboard.press('Escape');
    await expect(page.locator('#ns-path-suggestions')).toHaveClass(/hidden/);
    await expect(cwdInput).toHaveValue(manualDir);
  });

  test('allows selecting Cursor even when CLI detection is stale', async ({ page }) => {
    await page.route('**/api/models/available-agents**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          agents: {
            claude: { available: true, path: '/usr/local/bin/claude' },
            codex: { available: true, path: '/opt/homebrew/bin/codex' },
            gemini: { available: true, path: '/opt/homebrew/bin/gemini' },
            'cursor-agent': { available: false, path: null },
          },
        }),
      });
    });

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());

    const cursorCard = page.locator('.ns-agent-card[data-value="cursor:"]');
    await expect(cursorCard).toContainText('not found');
    await expect(cursorCard).not.toHaveClass(/unavailable/);
    await cursorCard.click();
    await expect(cursorCard).toHaveClass(/selected/);
    await expect(page.locator('#ns-agent')).toHaveValue('cursor:');
    await expect.poll(async () => cursorCard.evaluate((el) => getComputedStyle(el).borderColor)).toBe('rgb(122, 162, 247)');
  });

  test('sets PWD to the requested cwd when launching a session', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const projectDir = path.join(dataDir, 'home', 'ws', PROJECT_DIR);
    fs.mkdirSync(projectDir, { recursive: true });
    const realProjectDir = fs.realpathSync(projectDir);

    await openCTM(page);

    const script = "setTimeout(() => { console.log('CTM_CWD=' + process.cwd()); console.log('CTM_PWD=' + process.env.PWD); }, 750); setTimeout(() => {}, 30000);";
    // The requested cwd must be the folder this test created above: the harness's HOME is
    // `dataDir/home` (helpers/dev-server.js), so `~/ws/<project dir>` is exactly `projectDir`.
    // The fixture folder was renamed to the layout table's CTM directory but the launch
    // cwd stayed spelled `~/ws/project`, which no longer exists in that HOME — the server answers
    // launch_cwd_unavailable (lib/launch-plan-worker.js:617) before any PTY starts.
    const sessionId = await createSession(page, process.execPath, ['-e', script], {
      cwd: `~/ws/${PROJECT_DIR}`,
    });

    await waitForTerminalOutput(page, `CTM_CWD=${realProjectDir}`, { sessionId });
    await waitForTerminalOutput(page, `CTM_PWD=${projectDir}`, { sessionId });

    // These two values are paths under the harness's data dir, so they can be wider than the
    // terminal and wrap onto the next row. Read LOGICAL lines (isWrapped joined), or the newline
    // xterm's physical rows carry lands in the middle of the path and the assertion fails on a
    // long-enough data dir even though the session printed the right thing.
    const text = await getTerminalLogicalText(page, sessionId);
    expect(text).toContain(`CTM_CWD=${realProjectDir}`);
    expect(text).toContain(`CTM_PWD=${projectDir}`);
  });

  test('creates a worktree-backed session for an external project cwd', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const projectDir = path.join(dataDir, 'external-projects', 'worktree-modal');
    initGitRepo(projectDir);
    const realProjectDir = fs.realpathSync(projectDir);
    const branch = 'external-ui-worktree';
    const expectedWorktree = path.join(realProjectDir, '.claude', 'worktrees', branch);

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    await page.locator('.ns-agent-card[data-value="shell:"]').click();
    await setNewSessionCwd(page, projectDir);
    await page.locator('#ns-label').fill('External worktree session');
    await page.locator('#ns-worktree').setChecked(true);
    await expect(page.locator('#ns-worktree-fields')).toBeVisible();
    await page.locator('#ns-worktree-name').fill(branch);

    // Instead of racing a raw WS 'created' message against a manual timeout,
    // snapshot the current session ids and poll _ctmState (the same client
    // state onCreated populates) for the new one — a real condition wait
    // bounded by the test's own hang guard, not a literal setTimeout.
    const existingIds = await page.evaluate(
      () => [...(window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.keys() : [])],
    );

    await page.locator('#new-session-modal .btn.primary').click();
    const sessionIdHandle = await page.waitForFunction((prevIds) => {
      const sessions = window._ctmState && window._ctmState.sessions;
      if (!sessions) return false;
      for (const id of sessions.keys()) {
        if (!prevIds.includes(id)) return id;
      }
      return false;
    }, existingIds);
    const sessionId = await sessionIdHandle.jsonValue();

    await expect(page.locator('#new-session-modal')).toHaveClass(/hidden/);
    await expect.poll(() => fs.existsSync(expectedWorktree)).toBe(true);
    await page.waitForFunction(({ sid, cwd }) => {
      const session = window._ctmState && window._ctmState.sessions.get(sid);
      return session && session.meta && session.meta.cwd === cwd;
    }, { sid: sessionId, cwd: expectedWorktree });
    await expect(page.locator('#toast-container')).not.toContainText('cwd must be within project root');
    await expect(page.locator('#toast-container')).not.toContainText('Worktree creation failed');
  });

  test('shows progress controls while a worktree checkout is slow', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const projectDir = path.join(dataDir, 'external-projects', 'worktree-progress');
    initGitRepo(projectDir);
    // The checkout blocks on this file until the test releases it (see addSlowCheckoutFile):
    // "the checkout is slow" is a condition the test owns, not a 5 s delay it hopes outlasts
    // its own assertions.
    const gateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-checkout-gate-')), 'release');
    addSlowCheckoutFile(projectDir, gateFile);
    const realProjectDir = fs.realpathSync(projectDir);
    // Unique per run: the data dir (and this repo) outlives a single test, and a worktree left at
    // a fixed name makes the next run take CTM's reuse path — no checkout at all, so the job
    // finishes before the progress modal is due and the test then waits on a modal that will
    // never appear. A fresh name is what makes "the checkout is slow" true on every run.
    const branch = `slow-progress-worktree-${Date.now().toString(36)}`;
    const expectedWorktree = path.join(realProjectDir, '.claude', 'worktrees', branch);

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    await page.locator('.ns-agent-card[data-value="shell:"]').click();
    await setNewSessionCwd(page, projectDir);
    await page.locator('#ns-label').fill('Slow worktree progress');
    await page.locator('#ns-worktree').setChecked(true);
    await page.locator('#ns-worktree-name').fill(branch);

    const existingIds = await page.evaluate(
      () => [...(window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.keys() : [])],
    );
    // Same real-condition poll as the other worktree-modal tests: the "created" arrival is
    // proven by the new id showing up in _ctmState, not by a raw WS message racing a literal
    // setTimeout. It carries no deadline literal either — this test's own timeout is the hang
    // guard, so a loaded host can make this test hang but never lose a race to a number.
    const created = page.waitForFunction((prevIds) => {
      const sessions = window._ctmState && window._ctmState.sessions;
      if (!sessions) return false;
      for (const id of sessions.keys()) {
        if (!prevIds.includes(id)) return id;
      }
      return false;
    }, existingIds).then((handle) => handle.jsonValue());

    try {
      await page.locator('#new-session-modal .btn.primary').click();
      // The checkout is held at the gate, so the progress UI is observed deterministically —
      // nothing below races the checkout completing. Wait on the real condition (the modal is
      // un-hidden) with no deadline of its own; every assertion after it then resolves against
      // state that is already true.
      await page.waitForFunction(() => {
        const modal = document.getElementById('wt-progress-modal');
        return !!modal && !modal.classList.contains('hidden');
      });
      await expect(page.locator('#wt-progress-modal')).toBeVisible();
      await expect.poll(async () => page.evaluate(() => {
        const modal = document.getElementById('wt-progress-modal');
        if (!modal || modal.classList.contains('hidden')) return false;
        const rect = modal.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return Boolean(top && top.closest('#wt-progress-modal'));
      })).toBe(true);
      await expect.poll(async () => page.evaluate(() => {
        const modal = document.getElementById('wt-progress-modal');
        return modal ? Number(getComputedStyle(modal).zIndex) : 0;
      })).toBeGreaterThan(100);
      await expect(page.locator('#wt-progress-modal')).toContainText('Preparing session worktree');
      await expect(page.locator('#wt-progress-branch')).toContainText(branch);
      await expect(page.locator('#wt-progress-kill-btn')).toBeVisible();
      await expect(page.locator('#wt-progress-wait-btn')).toBeVisible();
    } finally {
      // Release the real checkout — also when an assertion above threw, so the gate's smudge
      // filter never outlives the test.
      fs.writeFileSync(gateFile, 'go');
    }

    // From here the verdict is on the real completion, not on elapsed time: the session is
    // created with the checkout's cwd, and the progress modal is gone by then.
    const sessionId = await created;

    await expect(page.locator('#wt-progress-modal')).toHaveClass(/hidden/);
    await expect.poll(() => fs.existsSync(expectedWorktree)).toBe(true);
    await page.waitForFunction(({ sid, cwd }) => {
      const session = window._ctmState && window._ctmState.sessions.get(sid);
      return session && session.meta && session.meta.cwd === cwd;
    }, { sid: sessionId, cwd: expectedWorktree });
  });

  test('creates Memda worktree-backed sessions under .memda/worktrees', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const projectDir = path.join(dataDir, 'external-projects', 'memda-worktree-modal');
    initGitRepo(projectDir);
    const realProjectDir = fs.realpathSync(projectDir);
    const branch = 'memda-ui-worktree';
    const expectedWorktree = path.join(realProjectDir, '.memda', 'worktrees', branch);

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    await page.locator('.ns-agent-card[data-value="memda:"]').click();
    await setNewSessionCwd(page, projectDir);
    await page.locator('#ns-label').fill('Memda code summary');
    await page.locator('#ns-worktree').setChecked(true);
    await expect(page.locator('#ns-worktree-fields')).toBeVisible();
    await page.locator('#ns-worktree-name').fill(branch);

    const existingIds = await page.evaluate(
      () => [...(window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.keys() : [])],
    );

    await page.locator('#new-session-modal .btn.primary').click();

    await expect(page.locator('#new-session-modal')).toHaveClass(/hidden/);
    await expect.poll(() => fs.existsSync(expectedWorktree)).toBe(true);
    // Same real-condition poll as the other worktree-modal tests, folding the
    // "created" detection and the final-cwd assertion into one wait: a new
    // Memda session appearing in _ctmState with the worktree cwd already
    // applied, bounded by the test's own hang guard rather than a literal
    // setTimeout racing a raw WS message.
    await page.waitForFunction(({ prevIds, cwd }) => {
      const sessions = window._ctmState && window._ctmState.sessions;
      if (!sessions) return false;
      for (const [id, s] of sessions.entries()) {
        if (!prevIds.includes(id) && s?.meta?.type === 'memda' && s?.meta?.cwd === cwd) return id;
      }
      return false;
    }, { prevIds: existingIds, cwd: expectedWorktree });
    await expect(page.locator('#toast-container')).not.toContainText('Worktree creation failed');
  });

  // ── Real dev server, real dialog, real HTTP. ──────────────────────

  test('a non-git folder disables Use Worktree, shows the hint, and attempts no create', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const folder = makeNonGitFolder(dataDir, 'no-git-gate');

    // The HTTP create the worktree path would make (POST /api/worktrees/create). It must never be
    // reached here; the recorder is honest about it if it ever is.
    const createPosts = [];
    await page.route('**/api/worktrees/create**', async (route) => {
      createPosts.push(route.request().url());
      await route.continue();
    });

    await openCTM(page);
    await installSendRecorder(page);
    await page.evaluate(() => window.showNewSessionModal());
    await setNewSessionCwd(page, folder);

    // The REAL probe answered "not a Git repository", so the option is disabled and explains itself.
    await expect(page.locator('#ns-worktree')).toBeDisabled();
    await expect(page.locator('#ns-worktree-row')).toHaveCSS('opacity', '0.5');
    await expect(page.locator('#ns-worktree-hint')).toContainText('not a Git repository');

    // "No create is attempted": neither the worktree POST nor a session `create` frame left.
    expect(createPosts).toEqual([]);
    expect(await sentCreateFrames(page)).toEqual([]);
  });

  test('the gate probes the SELECTED machine; a box-local non-git folder gates identically', async ({ page }) => {
    const BOX = 'box-fixture';
    // A path that exists only on the box — the incident's exact shape. The harness runs ONE CTM
    // instance with no pairable pool member, so the box's own HTTP answer is SIMULATED below (named
    // as such in the report); what is REAL is the machine-scoped request the client sends and the
    // dialog it renders from the box's answer.
    const boxFolder = '/srv/fixture/ws/no-git-on-box';
    const boxHint = 'This folder is not a Git repository. Create the session here without a worktree, or pick a folder inside a repository.';
    const probes = [];

    await page.route('**/api/machines**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ machines: [{ instanceId: BOX, displayName: BOX, health: 'reachable', url: 'http://127.0.0.1:9' }] }),
    }));
    await page.route('**/api/worktrees*', (route) => {
      const url = new URL(route.request().url());
      probes.push(url);
      if (url.pathname === '/api/worktrees' && url.searchParams.get('machine') === BOX) {
        // The simulated box: exactly what lib/worktree-cwd.js + apiListWorktrees answer for a
        // non-git folder on that machine (200, gitTracked:false, typed code + the shared hint).
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, cwd: boxFolder, gitTracked: false, code: 'cwd_not_a_git_work_tree', fallbackCwd: '/srv/fixture/ws/repo', hint: boxHint }),
        });
      }
      return route.continue();
    });

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    const card = page.locator(`#ns-machine-grid .ns-machine-card[data-value="${BOX}"]`);
    await expect(card).toBeVisible();
    await card.click();
    await expect(page.locator('#ns-machine')).toHaveValue(BOX);

    await setNewSessionCwd(page, boxFolder);

    await expect(page.locator('#ns-worktree')).toBeDisabled();
    await expect(page.locator('#ns-worktree-hint')).toContainText('not a Git repository');

    // The machine-scoped request the gate now sends: the box's OWN folder is judged on
    // the box's identity, never with an omitted machine param.
    const probe = probes.find((u) => u.pathname === '/api/worktrees');
    expect(probe, 'the gate must probe /api/worktrees').toBeTruthy();
    expect(probe.searchParams.get('machine')).toBe(BOX);
    expect(probe.searchParams.get('cwd')).toBe(boxFolder);
  });

  test('a bypassed gate keeps the dialog open on the typed refusal, and "Create without a worktree" creates the session there', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const folder = makeNonGitFolder(dataDir, 'no-git-bypass');

    // Capture the 400 body across the failing create.
    const createResponses = [];
    page.on('response', (response) => {
      let pathname = '';
      try { pathname = new URL(response.url()).pathname; } catch { /* expected: a non-URL response is not the create */ return; }
      if (pathname !== '/api/worktrees/create') return;
      response.text()
        .then((body) => createResponses.push({ status: response.status(), body }))
        .catch(() => { /* expected: a body already consumed by the client is reported as unread */ });
    });

    await openCTM(page);
    await page.evaluate(() => window.showNewSessionModal());
    await setNewSessionCwd(page, folder);
    // The gate really ran first (this is the prevention it proves).
    await expect(page.locator('#ns-worktree')).toBeDisabled();
    // Use a shell session so the create needs no provider fixture (the worktree branch is on the
    // checkbox, not the agent) — the incident's own shape is the folder, not the CLI.
    await page.locator('.ns-agent-card[data-value="shell:"]').click();
    // Bypass the gate the way a stale client build would: the
    // preflight is prevention, not the gate — force the checkbox ON by hand.
    await page.locator('#ns-worktree').evaluate((el) => {
      el.disabled = false;
      el.checked = true;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('#ns-worktree-fields')).toBeVisible();

    // The pre-create measurements.
    const navBefore = await page.evaluate(() => performance.getEntriesByType('navigation').length);
    await page.evaluate(() => {
      window.__ctmBeforeUnload = false;
      window.addEventListener('beforeunload', () => {
        window.__ctmBeforeUnload = true;
        try { sessionStorage.setItem('ctm-beforeunload', '1'); } catch { /* expected: storage may be unavailable in the fixture */ }
      });
    });

    await page.locator('#new-session-modal .btn.primary').click();

    // The heart of the package: the dialog is STILL OPEN and offers the recovery choice.
    await expect(page.locator('#new-session-modal')).not.toHaveClass(/hidden/);
    await expect(page.locator('#ns-cwd-status')).toContainText('not a Git repository');
    await expect(page.locator('#ns-create-blocked-continue')).toBeVisible();
    await expect(page.locator('#ns-create-blocked-continue')).toHaveText('Create without a worktree');
    await expect(page.locator('#ns-create-blocked-cancel')).toBeVisible();
    await expect(page.locator('#ns-cwd')).toHaveValue(folder);

    // The measurement across the failed create (numbers printed verbatim into the run log).
    await expect.poll(() => createResponses.length).toBeGreaterThan(0);
    const navAfter = await page.evaluate(() => performance.getEntriesByType('navigation').length);
    const beforeUnloadFired = await page.evaluate(
      () => window.__ctmBeforeUnload === true || sessionStorage.getItem('ctm-beforeunload') === '1',
    );
    console.log('[worktree-cwd] navigationEntriesBefore=' + navBefore
      + ' navigationEntriesAfter=' + navAfter
      + ' beforeunloadFired=' + beforeUnloadFired
      + ' createResponse=' + JSON.stringify(createResponses[0]));

    // "Create without a worktree" creates the session in THAT folder...
    await page.locator('#ns-create-blocked-continue').click();
    await expect(page.locator('#new-session-modal')).toHaveClass(/hidden/);
    await expect.poll(() => page.evaluate(
      (cwd) => [...window._ctmState.sessions.values()].some((s) => s?.meta?.cwd === cwd),
      folder,
    )).toBe(true);

    // ...and the session then appears in the session list.
    const sessionId = await page.evaluate((cwd) => {
      for (const [id, s] of window._ctmState.sessions.entries()) if (s?.meta?.cwd === cwd) return id;
      return null;
    }, folder);
    expect(sessionId).toBeTruthy();
    await expect.poll(() => page.locator(`#session-list [data-session-id="${sessionId}"]`).count()).toBeGreaterThan(0);
  });
});
