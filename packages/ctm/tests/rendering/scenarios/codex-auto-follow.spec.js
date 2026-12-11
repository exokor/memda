'use strict';

// Codex sessions should auto-follow live output unless the user explicitly
// locked a scrollback position. Stale internal followMode=false drift must not
// pin a running session to an old viewport.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  switchTab,
  pauseAuthoritativeTerminalFrames,
  installRenderIsolation,
  makeCodexTmpDir,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function makeIdleRunner(name) {
  // Claude-free base so the runner cmd path is classified as "codex", not "claude"
  // (sandbox os.tmpdir() is /tmp/claude-501 — contains the substring "claude").
  const runner = path.join(makeCodexTmpDir('auto-follow'), `${name}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('READY\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

// Wait for the xterm terminal to reach a stable row count before seeding. The
// FitAddon resizes asynchronously after createSession resolves, so writing the
// scrollback body too early gives a non-deterministic baseY (the body is sized
// against the wrong row count and the seed scroll snaps to the bottom). Polling
// for two consecutive equal row reads removes that race deterministically.
async function waitForTerminalRowsSettled(page, sid) {
  await page.waitForFunction((sessionId) => {
    const s = window._ctmState && window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) return false;
    const rows = s.term.rows;
    const prev = s.__ctmTestPrevRows;
    s.__ctmTestPrevRows = rows;
    return Number.isFinite(rows) && rows > 0 && prev === rows;
  }, sid, { polling: 100 });
}

// --- Causal barrier ------------------------------------------------------------------------
// These call sites all sit in front of an ABSENCE assertion ("the viewport did not move"), so the
// event to wait for is the viewport coming to rest -- read from the page, not guessed from a clock.
// Every byte that reaches `s.term` goes through this session's writer (`scheduled`/`_chunking`/
// queue, public/js/terminal/runtime-15.js:867-869) and is accounted in its render ledger
// (`pendingWriteCount`), and the writer's frame loop (public/js/terminal/runtime-10.js:837) is what
// applies a follow pass; `viewportY`/`baseY` come from `window._ctmGetTerminalRenderState`
// (public/js/terminal/runtime-15.js:841, exposed in public/index.html:20100). So: no queued write
// left, and two consecutive animation frames with an unchanged viewport. Polling on frames (not on
// a clock) is what makes this terminate: a scroll every N ms still leaves the frames between two
// of them equal, while any in-flight write keeps the ledger non-empty. No deadline of its own --
// bounded by the calling test's hang guard (playwright.config.js per-test timeout, or that test's
// own test.setTimeout).
//
// Note on the composer-maintenance timer chain (runtime-10.js:237): it is NOT a barrier. In the
// focused-composer state it re-arms itself continuously (observed: the reason string grows
// `retry:...:alt-buffer-normal` for 5 s without pause), so "the timer is idle" never happens. Its
// scroll call is `_maybeScrollCodexNativeComposerToSemanticBottom` (runtime-10.js:106), which
// returns false while `_codexComposerInputActive(s) && _activeTerminalHasFocus(s)` -- the state the
// focused-composer cases assert directly.
async function waitForFollowPipelineSettled(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term || !s.writer) return false;
    const render = window._ctmGetTerminalRenderState?.(sid);
    if (!render) return false;
    if (render.pendingWriteCount || render.scheduled || render.chunking || render.queuedChars) {
      s.__ctmFollowSettleViewport = null;
      return false;
    }
    const now = `${render.viewportY}:${render.baseY}`;
    const prev = s.__ctmFollowSettleViewport;
    s.__ctmFollowSettleViewport = now;
    return prev === now;
  }, sessionId);
}

async function seedCodexScrollback(page, sid, opts = {}) {
  await waitForTerminalRowsSettled(page, sid);
  await pauseAuthoritativeTerminalFrames(page);
  return page.evaluate(async ({ sessionId, locked, followMode, viewportLine }) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) throw new Error('missing terminal session');
    s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
    // The seed pauses authoritative frames and takes ownership of the terminal content. A
    // frame-v2 applied before the pause leaves content-v2 authority set, and then
    // _terminalWriteTrackedAsync would drop this test's raw onOutput as 'content-v2-authority'.
    s._stateSyncFrameContentV2 = false;
    s.writer.queue = '';
    s.writer.scheduled = false;
    s.writer._chunking = false;
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
    const scrollbackRows = Math.max(150, Number(s.term.rows || 0) + 80);
    const lines = Array.from(
      { length: scrollbackRows },
      (_, i) => `codex scrollback ${String(i + 1).padStart(3, '0')}`,
    );
    const body = lines.join('\r\n') + '\r\n› \r\ngpt-5.5 xhigh fast · ~/ws/project\r\n';
    await new Promise((resolve) => s.term.write('\x1bc' + body, resolve));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // Pin the viewport while we position it: lock + followMode=false so no
    // follow/maintenance pass can steal the scroll position back to the bottom
    // during the settle window (the source of the in-file flakiness — the seed
    // wrote with followMode=true, leaving a scheduled scroll-to-bottom that
    // raced the test's scrollToLine).
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    const targetLine = viewportLine || 40;
    // Poll until the programmatic scroll holds at the requested line (two stable
    // reads), instead of hoping a fixed 250ms timeout lands after reflow. The retry
    // pace is the frame barrier itself: each pass re-reads the state it
    // samples after two animation frames, so the loop waits on that state rather
    // than on a delay.
    for (let i = 0; i < 40; i += 1) {
      _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(targetLine), 'test-seed-scrollback');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (Math.abs(s.term.buffer.active.viewportY - targetLine) <= 1) {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (Math.abs(s.term.buffer.active.viewportY - targetLine) <= 1) break;
      }
    }
    // Apply the intended final follow/lock state and read synchronously — no
    // further rAF, so no follow/maintenance pass can move the viewport between
    // setting the flags and the test reading them.
    s.writer.followMode = !!followMode;
    s.writer._userScrollLocked = !!locked;
    const buf = s.term.buffer.active;
    return {
      viewportY: buf.viewportY,
      baseY: buf.baseY,
      target: _terminalFollowViewportTarget(s),
      followMode: !!s.writer.followMode,
      locked: !!s.writer._userScrollLocked,
    };
  }, {
    sessionId: sid,
    locked: !!opts.locked,
    followMode: opts.followMode !== false,
    viewportLine: opts.viewportLine || 40,
  });
}

async function seedCodexNativeComposerBlankTail(page, sid, opts = {}) {
  await switchTab(page, sid);
  await page.waitForFunction((sessionId) => {
    const s = window._ctmState && window._ctmState.sessions.get(sessionId);
    const rect = s && s.container && s.container.getBoundingClientRect();
    const writer = s && s.writer;
    return window._ctmState.activeTab === sessionId
      && !!(rect && rect.width > 0 && rect.height > 0)
      && !s._snapshotPending
      && !s._snapshotInterimPendingAt
      && !s._restorePlaceholderActive
      && !(writer && (writer.queue || writer.scheduled || writer._chunking));
  }, sid, { polling: 100 });
  await waitForTerminalRowsSettled(page, sid);
  await pauseAuthoritativeTerminalFrames(page);
  return page.evaluate(async ({ sessionId, locked, followMode, reason, draftText }) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) throw new Error('missing terminal session');
    s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
    s.writer.queue = '';
    s.writer.scheduled = false;
    s.writer._chunking = false;
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
    _terminalInputDraftState(s).text = draftText;
    const lines = Array.from({ length: 90 }, (_, i) => `codex native composer scrollback ${String(i + 1).padStart(3, '0')}`);
    const body = [
      lines.join('\r\n'),
      '› ' + draftText,
      'gpt-5.5 xhigh fast · ~/ws/project',
      '\r\n\r\n\r\n\r\n\r\n\r\n\r\n\r\n\r\n\r\n',
    ].join('\r\n');
    await new Promise((resolve) => s.term.write('\x1bc' + body, resolve));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const helper = s.container.querySelector('.xterm-helper-textarea');
    if (helper) helper.focus();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const buf = s.term.buffer.active;
    const target = _terminalFollowViewportTarget(s);
    const startLine = locked ? Math.max(0, target - 4) : buf.baseY;
    _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(startLine), 'test-seed-native-composer');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const quietAt = draftText ? Date.now() - 1000 : 0;
    s._lastTerminalInputAt = quietAt;
    s._lastInputAt = quietAt;
    s._lastTerminalWriteAt = quietAt;
    s.writer._lastInputAt = quietAt;
    s.writer._lastTerminalWriteAt = quietAt;
    s.writer.followMode = !!followMode;
    s.writer._userScrollLocked = !!locked;
    s._codexNativeSemanticBottomScrollReason = '';
    const scheduled = _scheduleCodexNativeComposerMaintenance(s, reason || 'test-semantic-follow', 0);
    return {
      scheduled,
      viewportY: s.term.buffer.active.viewportY,
      baseY: s.term.buffer.active.baseY,
      target,
      followMode: !!s.writer.followMode,
      locked: !!s.writer._userScrollLocked,
      focused: _activeTerminalHasFocus(s),
      draft: _terminalInputDraftState(s).text,
      composerActive: _codexComposerInputActive(s),
      inputOwnsViewport: _terminalInputOwnsViewport(s),
      promptMarker: _codexViewportHasPromptMarker(s),
      recentInput: _terminalRecentUserInputActive(s),
    };
  }, {
    sessionId: sid,
    locked: !!opts.locked,
    followMode: opts.followMode !== false,
    reason: opts.reason || 'test-semantic-follow',
    draftText: opts.draftText === undefined ? '$demo-skill keep following' : String(opts.draftText),
  });
}

async function terminalViewportState(page, sid, marker) {
  return page.evaluate(({ sessionId, markerText }) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) return { missing: true };
    const buf = s.term.buffer.active;
    const visible = [];
    for (let row = buf.viewportY; row < buf.viewportY + s.term.rows; row += 1) {
      const line = buf.getLine(row);
      visible.push(line ? line.translateToString(true) : '');
    }
    return {
      viewportY: buf.viewportY,
      baseY: buf.baseY,
      target: _terminalFollowViewportTarget(s),
      followMode: !!s.writer.followMode,
      locked: !!s.writer._userScrollLocked,
      markerVisible: visible.join('\n').includes(markerText),
      visible: visible.join('\n'),
    };
  }, { sessionId: sid, markerText: marker });
}

// The first failing run on the
// current-prompt chip click said only "locator.click: Timeout ... waiting for element to be
// visible/stable/receive events" with no state, so it could not be told apart from "the chip
// is constantly re-created" or "something transparent covers it". These two helpers record
// chip-node replacements and read the chip's box + computed visibility at failure time.
// Diagnostics only: no wait, timeout or control flow is changed, and the original error is
// rethrown with the diagnostics appended (the repo's error.message += ... convention).
async function installChipReplacementRecorder(page, sid) {
  await page.evaluate((sessionId) => {
    window.__codexAutoFollowChipReplacements = [];
    if (window.__codexAutoFollowChipObserver) window.__codexAutoFollowChipObserver.disconnect();
    const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
    window.__codexAutoFollowChipObserver = null;
    if (!container) return;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1 && node.classList
            && node.classList.contains('terminal-current-prompt-chip')) {
            window.__codexAutoFollowChipReplacements.push(performance.now());
          }
        }
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    window.__codexAutoFollowChipObserver = observer;
  }, sid);
}

async function chipClickDiagnostics(page, sid, chip) {
  const dom = await page.evaluate((sessionId) => {
    const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
    const el = container ? container.querySelector('.terminal-current-prompt-chip') : null;
    const rect = el ? el.getBoundingClientRect() : null;
    const style = el ? getComputedStyle(el) : null;
    const now = performance.now();
    const replacements = window.__codexAutoFollowChipReplacements || [];
    return {
      chipInDom: !!el,
      chipCountInContainer: container ? container.querySelectorAll('.terminal-current-prompt-chip').length : null,
      rect: rect && {
        x: rect.x, y: rect.y, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height,
      },
      display: style ? style.display : null,
      visibility: style ? style.visibility : null,
      opacity: style ? style.opacity : null,
      pointerEvents: style ? style.pointerEvents : null,
      chipReplacementsLast2s: replacements.filter((t) => now - t <= 2000).length,
      chipReplacementsTotal: replacements.length,
    };
  }, sid);
  let locatorBox = null;
  try { locatorBox = await chip.boundingBox(); } catch { /* detached during teardown */ }
  return JSON.stringify({ ...dom, locatorBoundingBox: locatorBox });
}

test.describe('Codex auto-follow scroll policy', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('live output repairs stale non-follow state when the user did not scroll back', async ({ page }) => {
    test.setTimeout(30000);

    const runner = makeIdleRunner('ctm-codex-auto-follow');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      const before = await seedCodexScrollback(page, sid, {
        viewportLine: 35,
        followMode: false,
        locked: false,
      });
      expect(before.locked, JSON.stringify(before)).toBe(false);
      expect(before.followMode, JSON.stringify(before)).toBe(false);
      expect(before.viewportY, JSON.stringify(before)).toBeLessThan(before.baseY - 5);

      const marker = `AUTO_FOLLOW_MARKER_${Date.now()}`;
      await page.evaluate(({ sessionId, markerText }) => {
        onOutput({ id: sessionId, data: markerText + '\r\n' });
      }, { sessionId: sid, markerText: marker });
      await waitForTerminalOutput(page, marker, { sessionId: sid });
      await page.waitForFunction(({ sessionId, markerText }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) return false;
        const buf = s.term.buffer.active;
        const visible = [];
        for (let row = buf.viewportY; row < buf.viewportY + s.term.rows; row += 1) {
          const line = buf.getLine(row);
          visible.push(line ? line.translateToString(true) : '');
        }
        return !s.writer._userScrollLocked &&
          !!s.writer.followMode &&
          Math.abs(buf.viewportY - _terminalFollowViewportTarget(s)) <= 1 &&
          visible.join('\n').includes(markerText);
      }, { sessionId: sid, markerText: marker }, { polling: 100 });

      const after = await terminalViewportState(page, sid, marker);
      expect(after.locked, JSON.stringify(after)).toBe(false);
      expect(after.followMode, JSON.stringify(after)).toBe(true);
      expect(Math.abs(after.viewportY - after.target), JSON.stringify(after)).toBeLessThanOrEqual(1);
      expect(after.markerVisible, after.visible).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('live output preserves viewport while an explicit user scroll hold is active', async ({ page }) => {
    test.setTimeout(30000);

    const runner = makeIdleRunner('ctm-codex-user-scroll-hold');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      const before = await seedCodexScrollback(page, sid, {
        viewportLine: 42,
        followMode: false,
        locked: true,
      });
      expect(before.locked, JSON.stringify(before)).toBe(true);
      expect(before.followMode, JSON.stringify(before)).toBe(false);

      const marker = `USER_HOLD_MARKER_${Date.now()}`;
      await page.evaluate(({ sessionId, markerText }) => {
        onOutput({ id: sessionId, data: markerText + '\r\n' });
      }, { sessionId: sid, markerText: marker });
      await waitForTerminalOutput(page, marker, { sessionId: sid });
      // The asserts below prove an ABSENCE (the locked viewport did not move), so they must run
      // after any follow pass the marker output could have triggered -- not after a fixed
      // 500 ms.
      await waitForFollowPipelineSettled(page, sid);

      const after = await terminalViewportState(page, sid, marker);
      expect(after.locked, JSON.stringify(after)).toBe(true);
      expect(after.followMode, JSON.stringify(after)).toBe(false);
      expect(Math.abs(after.viewportY - before.viewportY), JSON.stringify(after)).toBeLessThanOrEqual(1);
      expect(after.markerVisible, after.visible).toBe(false);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('off-bottom terminal keeps the latest prompt visible at top and jumps to the prompt', async ({ page }) => {
    test.setTimeout(30000);

    const runner = makeIdleRunner('ctm-codex-current-prompt-chip');
    try {
      await page.evaluate(() => {
        localStorage.setItem('ctm:otelSetupPrompt:dismissed:codex', '1');
      });
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await seedCodexScrollback(page, sid, {
        viewportLine: 42,
        followMode: false,
        locked: true,
      });

      const promptText = 'when I scroll up, the last/current prompt stays visible';
      const unmappedPrompt = 'prompt from transcript that is not mapped into xterm';
      let promptApiTruth = promptText;
      await page.route('**/api/session/prompts**', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('id') !== sid) return route.fallback();
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            prompts: [{ role: 'user', text: promptApiTruth }],
            count: 1,
            cacheFresh: true,
            promptFingerprint: `codex-auto-follow-${promptApiTruth}`,
          }),
        });
      });
      await page.route('**/api/session/prompt-version**', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('id') !== sid) return route.fallback();
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            userPromptCount: 1,
            lastPromptPreview: promptApiTruth,
            promptFingerprint: `codex-auto-follow-${promptApiTruth}`,
          }),
        });
      });
      const promptLine = await page.evaluate(async ({ sessionId, prompt }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s) throw new Error('missing session');
        const answer = Array.from(
          { length: Math.max(70, Number(s.term.rows || 0) + 40) },
          (_, i) => `current prompt answer ${String(i + 1).padStart(2, '0')}`,
        ).join('\r\n');
        await new Promise((resolve) => {
          s.term.write(`\r\n› ${prompt}\r\n${answer}\r\n`, resolve);
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        let line = -1;
        const buf = s.term.buffer.active;
        for (let i = 0; i < buf.length; i += 1) {
          const row = buf.getLine(i);
          if (row && row.translateToString(true).includes(`› ${prompt}`)) {
            line = i;
            break;
          }
        }
        if (line < 0) throw new Error('prompt echo not found in terminal buffer');
        s.promptPreviews = [prompt];
        s.promptLines = [-1];
        s.promptNavIdx = -1;
        invalidatePromptScanCacheForSession(sessionId);
        _applyPromptCache(sessionId, { force: true });
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
        const targetLine = line + 20;
        for (let i = 0; i < 40; i += 1) {
          _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(targetLine), 'current-prompt-mapped-test');
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          if (Math.abs(s.term.buffer.active.viewportY - targetLine) <= 1) break;
        }
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
        promptNavUpdateBadge(sessionId);
        return line;
      }, { sessionId: sid, prompt: promptText });

      const chip = page.locator(`.term-container[data-session-id="${sid}"] .terminal-current-prompt-chip`);
      await expect(chip).toBeVisible();
      await expect(chip).toContainText(promptText);
      await expect(chip.locator('.terminal-current-prompt-jump')).toHaveText('Jump to prompt');
      const readPlacement = () => chip.evaluate((el) => {
        const chipRect = el.getBoundingClientRect();
        const containerRect = el.closest('.term-container').getBoundingClientRect();
        return {
          topGap: chipRect.top - containerRect.top,
          bottomGap: containerRect.bottom - chipRect.bottom,
        };
      });
      await expect.poll(async () => {
        const placement = await readPlacement();
        return placement.topGap >= 0 && placement.topGap < 40 && placement.bottomGap > 120;
      }).toBe(true);
      const placement = await readPlacement();
      expect(placement.topGap, JSON.stringify(placement)).toBeGreaterThanOrEqual(0);
      expect(placement.topGap, JSON.stringify(placement)).toBeLessThan(40);
      expect(placement.bottomGap, JSON.stringify(placement)).toBeGreaterThan(120);

      await installChipReplacementRecorder(page, sid);
      try {
        await chip.click();
      } catch (error) {
        if (error instanceof Error) {
          error.message += `\n[codex-auto-follow] chip click diagnostics: ${await chipClickDiagnostics(page, sid, chip)}`;
        }
        throw error;
      }
      await page.waitForFunction(({ sessionId, line }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term || !s.writer) return false;
        return s.promptNavIdx === 0 &&
          s.writer._userScrollLocked === true &&
          s.writer.followMode === false &&
          !_isAtTerminalFollowBottom(s) &&
          Math.abs(s.term.buffer.active.viewportY - Math.max(0, line - 3)) <= 1;
      }, { sessionId: sid, line: promptLine });

      promptApiTruth = unmappedPrompt;
      const unmappedBefore = await page.evaluate(({ sessionId, prompt }) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.promptPreviews = [prompt];
        s.promptLines = [-1];
        s.promptNavIdx = -1;
        _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(42), 'current-prompt-unmapped-test');
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
        promptNavUpdateBadge(sessionId);
        return {
          viewportY: s.term.buffer.active.viewportY,
          atBottom: _isAtTerminalFollowBottom(s),
          followMode: s.writer.followMode,
          locked: s.writer._userScrollLocked,
        };
      }, { sessionId: sid, prompt: unmappedPrompt });
      await expect(chip).toBeVisible();
      try {
        await chip.click();
      } catch (error) {
        if (error instanceof Error) {
          error.message += `\n[codex-auto-follow] chip click diagnostics (2nd click): ${await chipClickDiagnostics(page, sid, chip)}`;
        }
        throw error;
      }
      // The asserts below prove an ABSENCE (the unmapped prompt's click did not yank the viewport
      // to the bottom), so read them once the click's writes and any follow pass have drained,
      // not after a fixed 250 ms.
      await waitForFollowPipelineSettled(page, sid);
      const unmappedAfter = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          viewportY: s.term.buffer.active.viewportY,
          atBottom: _isAtTerminalFollowBottom(s),
          followMode: s.writer.followMode,
          locked: s.writer._userScrollLocked,
        };
      }, sid);
      expect(unmappedAfter.atBottom, JSON.stringify({ unmappedBefore, unmappedAfter })).toBe(false);
      expect(unmappedAfter.followMode, JSON.stringify({ unmappedBefore, unmappedAfter })).toBe(false);
      expect(unmappedAfter.locked, JSON.stringify({ unmappedBefore, unmappedAfter })).toBe(true);
      expect(Math.abs(unmappedAfter.viewportY - unmappedBefore.viewportY), JSON.stringify({ unmappedBefore, unmappedAfter })).toBeLessThanOrEqual(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('focused Codex native composer does NOT get force-scrolled to semantic bottom — viewport stays at blank tail', async ({ page }) => {
    // _maybeScrollCodexNativeComposerToSemanticBottom returns false
    // immediately when _codexComposerInputActive(s) && _activeTerminalHasFocus(s).
    // A focused, active composer must NOT be yanked to semantic bottom — it stays put.
    test.setTimeout(30000);

    const runner = makeIdleRunner('ctm-codex-native-composer-follow');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      const reason = `test-semantic-follow-${Date.now()}`;
      const before = await seedCodexNativeComposerBlankTail(page, sid, {
        followMode: true,
        locked: false,
        reason,
      });
      expect(before.focused, JSON.stringify(before)).toBe(true);
      expect(before.locked, JSON.stringify(before)).toBe(false);
      expect(before.followMode, JSON.stringify(before)).toBe(true);
      // Semantic bottom (target) must be above literal bottom (baseY) for the
      // blank-tail scenario to be meaningful.
      expect(before.target, JSON.stringify(before)).toBeLessThan(before.baseY);

      // The seed called _scheduleCodexNativeComposerMaintenance with delayMs=0, so wait for that
      // pass (and anything it chains) to drain instead of guessing 700 ms: the asserts below
      // prove an ABSENCE (no semantic-bottom scroll was applied) and must be read after it.
      await waitForFollowPipelineSettled(page, sid);

      // With the focused-composer guard, the viewport must NOT have moved to semantic
      // bottom. _codexNativeSemanticBottomScrollReason should remain empty, and
      // viewportY should be ABOVE target (sitting in the blank tail, not at target).
      const after = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) return { missing: true };
        const buf = s.term.buffer.active;
        return {
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          target: _terminalFollowViewportTarget(s),
          followMode: !!s.writer.followMode,
          locked: !!s.writer._userScrollLocked,
          focused: _activeTerminalHasFocus(s),
          semanticScrollReason: s._codexNativeSemanticBottomScrollReason || '',
        };
      }, sid);
      expect(after.focused, JSON.stringify(after)).toBe(true);
      expect(after.locked, JSON.stringify(after)).toBe(false);
      expect(after.followMode, JSON.stringify(after)).toBe(true);
      // Core assertion: viewport is NOT at semantic bottom — the blank tail is preserved.
      expect(after.target, JSON.stringify(after)).toBeLessThan(after.baseY);
      expect(after.viewportY, JSON.stringify(after)).toBeGreaterThan(after.target);
      // The scroll reason must be empty — no semantic-bottom scroll was applied.
      expect(after.semanticScrollReason, JSON.stringify(after)).toBe('');

      // Verify the positive complement: _maybeScrollCodexNativeComposerToSemanticBottom
      // returns false when called directly with focus active.
      const blockedResult = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) return { missing: true };
        const scrolled = _maybeScrollCodexNativeComposerToSemanticBottom(s, 'direct-call-focused-test');
        return {
          scrolled,
          semanticScrollReason: s._codexNativeSemanticBottomScrollReason || '',
          focused: _activeTerminalHasFocus(s),
        };
      }, sid);
      expect(blockedResult.focused, JSON.stringify(blockedResult)).toBe(true);
      expect(blockedResult.scrolled, JSON.stringify(blockedResult)).toBe(false);
      expect(blockedResult.semanticScrollReason, JSON.stringify(blockedResult)).toBe('');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('focused idle Codex prompt follows semantic bottom despite a visible prompt marker', async ({ page }) => {
    test.setTimeout(30000);
    const runner = makeIdleRunner('ctm-codex-idle-semantic-follow');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      const before = await seedCodexNativeComposerBlankTail(page, sid, {
        followMode: true,
        locked: false,
        draftText: '',
      });
      expect(before.focused, JSON.stringify(before)).toBe(true);
      expect(before.composerActive, JSON.stringify(before)).toBe(false);
      expect(before.inputOwnsViewport, JSON.stringify(before)).toBe(false);
      expect(before.recentInput, JSON.stringify(before)).toBe(false);
      expect(before.promptMarker, JSON.stringify(before)).toBe(true);
      expect(before.target, JSON.stringify(before)).toBeLessThan(before.baseY);

      const follow = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        // Seed and invoke in one browser task: normal CTM maintenance may also
        // follow an idle prompt between separate Playwright evaluations.
        _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(s.term.buffer.active.baseY), 'test-seed-focused-idle');
        const initial = {
          viewportY: s.term.buffer.active.viewportY,
          target: _terminalFollowViewportTarget(s),
          promptMarker: _codexViewportHasPromptMarker(s),
        };
        s._lastTerminalInputAt = Date.now();
        _scrollTerminalToFollowBottom(s);
        const held = {
          viewportY: s.term.buffer.active.viewportY,
          recentInput: _terminalRecentUserInputActive(s),
        };
        s._lastTerminalInputAt = 0;
        _scrollTerminalToFollowBottom(s);
        const buf = s.term.buffer.active;
        const after = {
          viewportY: buf.viewportY,
          target: _terminalFollowViewportTarget(s),
          promptVisible: _codexViewportHasPromptMarker(s),
        };
        return { initial, held, after };
      }, sid);
      expect(follow.initial.promptMarker, JSON.stringify({ before, follow })).toBe(true);
      expect(follow.initial.viewportY, JSON.stringify({ before, follow })).toBeGreaterThan(follow.initial.target);
      expect(follow.held.recentInput, JSON.stringify({ before, follow })).toBe(true);
      expect(follow.held.viewportY, JSON.stringify({ before, follow })).toBe(follow.initial.viewportY);
      expect(Math.abs(follow.after.viewportY - follow.after.target), JSON.stringify({ before, follow })).toBeLessThanOrEqual(1);
      expect(follow.after.promptVisible, JSON.stringify({ before, follow })).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('focused Codex native composer preserves explicit scroll lock', async ({ page }) => {
    test.setTimeout(30000);

    const runner = makeIdleRunner('ctm-codex-native-composer-scroll-lock');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      const reason = `test-scroll-lock-${Date.now()}`;
      const before = await seedCodexNativeComposerBlankTail(page, sid, {
        followMode: false,
        locked: true,
        reason,
      });
      expect(before.focused, JSON.stringify(before)).toBe(true);
      expect(before.locked, JSON.stringify(before)).toBe(true);
      expect(before.followMode, JSON.stringify(before)).toBe(false);
      expect(before.target, JSON.stringify(before)).toBeLessThan(before.baseY);
      expect(before.viewportY, JSON.stringify(before)).toBeLessThan(before.target);

      // The seed armed the composer-maintenance pass (delayMs=0); wait for it to drain rather than
      // for 700 ms -- the asserts below prove an ABSENCE (the lock held, nothing scrolled).
      await waitForFollowPipelineSettled(page, sid);

      const after = await page.evaluate(({ sessionId }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        return {
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          target: _terminalFollowViewportTarget(s),
          followMode: !!s.writer.followMode,
          locked: !!s.writer._userScrollLocked,
          reason: s._codexNativeSemanticBottomScrollReason || '',
        };
      }, { sessionId: sid });
      expect(after.locked, JSON.stringify(after)).toBe(true);
      expect(after.followMode, JSON.stringify(after)).toBe(false);
      expect(after.reason, JSON.stringify(after)).toBe('');
      expect(Math.abs(after.viewportY - before.viewportY), JSON.stringify(after)).toBeLessThanOrEqual(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
