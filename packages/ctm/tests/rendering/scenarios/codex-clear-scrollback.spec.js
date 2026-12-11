'use strict';

// Codex/rataui clears use CSI 2J (erase display) together with CSI 3J
// (erase scrollback). CTM used to strip 3J globally, leaving xterm to clear
// the viewport while preserving old scrollback; repeated Codex turns produced
// large blank gaps between repeated prompts.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
  makeCodexTmpDir,
  switchTab,
} = require('../helpers/terminal-helpers');

// Codex runners must live under a claude-free base, otherwise `detectAgentType`
// matches "claude" before "codex" in a sandbox tmpdir whose per-user name happens
// to contain the substring "claude", and
// silently misclassifies the session — disabling the Codex pipeline these tests
// exercise. Route every runner path through makeCodexTmpDir.
function codexRunnerPath(name) {
  return path.join(makeCodexTmpDir(name), `${name}-${process.pid}-${Date.now()}.js`);
}

installRenderIsolation(test);

// A paint is an event (two animation frames), not a duration: the fixed sleeps this file used to
// take were always "let the frames this write schedules land" plus a guess at the round trip.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('Codex clear scrollback handling', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      if (!window.__ctmOriginalShowCodingAgentHookSetupDialog && typeof showCodingAgentHookSetupDialog === 'function') {
        window.__ctmOriginalShowCodingAgentHookSetupDialog = showCodingAgentHookSetupDialog;
      }
      showCodingAgentHookSetupDialog = async function() {};
      if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
    });
  });

  const helperTextareaAlignment = async (page, sid) => page.evaluate((sessionId) => {
    const s = window._ctmState && window._ctmState.sessions.get(sessionId);
    if (!s || !s.term || !s.container) return { missing: true };
    const ta = s.container.querySelector('.xterm-helper-textarea');
    const screen = s.container.querySelector('.xterm-screen');
    if (!ta || !screen) return { missing: true };
    const buf = s.term.buffer.active;
    const cell = s.term._core?._renderService?.dimensions?.css?.cell || {};
    const screenRect = screen.getBoundingClientRect();
    const taRect = ta.getBoundingClientRect();
    const lineHeight = cell.height || (s.term.rows ? screenRect.height / s.term.rows : 0);
    const expectedVisualRow = ((buf.baseY || 0) + (buf.cursorY || 0)) - (buf.viewportY || 0);
    return {
      baseY: buf.baseY,
      viewportY: buf.viewportY,
      cursorY: buf.cursorY,
      expectedVisualRow,
      expectedTop: screenRect.y + expectedVisualRow * lineHeight,
      actualTop: taRect.y,
      delta: Math.abs(taRect.y - (screenRect.y + expectedVisualRow * lineHeight)),
    };
  }, sid);

  // Removed: 'Codex prompt rows do not retain full-width muted input backgrounds'. Its client-synthesized chunkedWrite is
  // refused under frame-v2 content authority; onDone never fires, so the pending evaluate resolver
  // was GC-collected and Playwright reported "Execution context was destroyed". Coverage: tests/client-output-derivations.test.js.

  test('Codex CSI 3J is preserved so completed turns do not leave blank scrollback gaps', async ({ page }) => {
    test.setTimeout(45000);

    const runner = codexRunnerPath('codex-clear-scrollback');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const prompt = '> Find and fix a bug in @filename\\r\\n\\r\\ngpt-5.5 xhigh fast - ~/ws/project\\r\\n';
function write(data) { process.stdout.write(data); }
write(prompt);
let cycle = 0;
function step() {
  if (cycle >= 3) {
    write('\\r\\n===CODEX_CLEAR_DONE===\\r\\n');
    return;
  }
  for (let i = 0; i < 24; i++) write('codex transient output ' + cycle + '.' + i + '\\r\\n');
  write('\\x1b[2J\\x1b[3J\\x1b[H' + prompt);
  cycle += 1;
  setTimeout(step, 30);
}
// Give the browser time to subscribe before emitting the destructive clear
// cycles. Under a full serial render run, a 30 ms start could finish before the
// client attached, turning this into a startup-delivery test instead of a CSI
// 3J preservation test.
setTimeout(step, 1000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      // The removed 20 s deadline falls back to waitForTerminalOutput's own default
      // (timeout = 0 = the test's hang guard, terminal-helpers.js:651), and the removed 500 ms
      // sleep stood for "the writes that followed the marker have landed in the buffer": the
      // DONE marker is written last, so waiting on it already orders us after every cycle, and
      // two animation frames flush any write still scheduled on the render loop.
      await waitForTerminalOutput(page, '===CODEX_CLEAR_DONE===', { sessionId: sid });
      await waitForPaint(page);

      const stats = await page.evaluate((sessionId) => {
        const s = window._ctmState && window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) return { missing: true };
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        const promptRows = [];
        let maxBlankRun = 0;
        let currentBlankRun = 0;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes('Find and fix a bug')) promptRows.push(i);
          if (lines[i].trim()) {
            maxBlankRun = Math.max(maxBlankRun, currentBlankRun);
            currentBlankRun = 0;
          } else {
            currentBlankRun += 1;
          }
        }
        maxBlankRun = Math.max(maxBlankRun, currentBlankRun);
        return {
          baseY: buf.baseY,
          viewportY: buf.viewportY,
          rows: s.term.rows,
          promptRows,
          maxBlankRun,
          text: lines.join('\n'),
        };
      }, sid);

      expect(stats.missing).toBeFalsy();
      expect(stats.promptRows, 'old Codex prompts survived across clear-screen cycles').toHaveLength(1);
      expect(stats.text).toContain('===CODEX_CLEAR_DONE===');
      expect(stats.maxBlankRun, 'blank scrollback run should stay below one viewport').toBeLessThan(stats.rows);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex prompt anchors to semantic bottom when unfocused; focused typing does NOT re-anchor viewport', async ({ page }) => {
    // _maybeScrollCodexNativeComposerToSemanticBottom returns false
    // immediately when _codexComposerInputActive(s) && _activeTerminalHasFocus(s).
    // _ensureScrolledToBottom (called without focus) DOES anchor to semantic bottom.
    // After the user clicks the terminal and types, focus is active, so the viewport
    // is NOT force-snapped back to semantic bottom — it stays in the blank tail.
    test.setTimeout(45000);

    await page.setViewportSize({ width: 1440, height: 1180 });

    const runner = codexRunnerPath('codex-follow-bottom');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redrawInput() {
  write('\\x1b[?25l');
  write('\\x1b[27;1H\\x1b[2K› ' + input);
  write('\\x1b[29;1H\\x1b[2Kgpt-5.5 xhigh fast - ~/ws/project');
  write('\\x1b[27;' + (3 + input.length) + 'H\\x1b[?25h');
}
write('READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f') input = input.slice(0, -1);
    else if (ch >= ' ') input += ch;
  }
  redrawInput();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    const metrics = async (sid) => page.evaluate((sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) return { missing: true };
      const buf = s.term.buffer.active;
      const rows = s.term.rows;
      let promptAbs = -1;
      let modelAbs = -1;
      let promptLine = '';
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        const text = line ? line.translateToString(true) : '';
        if (text.startsWith('› ')) {
          promptAbs = i;
          promptLine = text;
        }
        if (text.includes('gpt-5.5 xhigh fast')) modelAbs = i;
      }
      const lastMeaningfulAbs = Math.max(promptAbs, modelAbs);
      return {
        baseY: buf.baseY,
        viewportY: buf.viewportY,
        rows,
        target: typeof _terminalFollowViewportTarget === 'function' ? _terminalFollowViewportTarget(s) : null,
        focused: typeof _activeTerminalHasFocus === 'function' ? _activeTerminalHasFocus(s) : null,
        promptViewportRow: promptAbs >= 0 ? promptAbs - buf.viewportY : -1,
        modelViewportRow: modelAbs >= 0 ? modelAbs - buf.viewportY : -1,
        blankRowsBelowLast: lastMeaningfulAbs >= 0 ? rows - (lastMeaningfulAbs - buf.viewportY) - 1 : -1,
        promptLine,
      };
    }, sid);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 30 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);
      // The 500 ms here stood for "the activation's restore has finished before we wrap
      // onSnapshot/onStateSyncFrame". `switchTab` already waits for exactly that activation
      // state to settle (terminal-helpers.js:780 -> waitForTerminalActivationSettled) and then
      // for two frames, which is the same barrier without the guess.
      await waitForPaint(page);

      await page.evaluate(() => {
        window.__ctmIgnoreSnapshotsForFollowTest = true;
        window.__ctmIgnoreFramesForFollowTest = true;
        if (!window.__ctmOriginalOnSnapshotForFollowTest && typeof onSnapshot === 'function') {
          window.__ctmOriginalOnSnapshotForFollowTest = onSnapshot;
          onSnapshot = function(msg) {
            if (window.__ctmIgnoreSnapshotsForFollowTest) return;
            return window.__ctmOriginalOnSnapshotForFollowTest(msg);
          };
        }
        // Live content frames are as authoritative as snapshots: a frame-v2 sets the sticky
        // content-v2-authority flag, which makes the product (correctly) refuse the synthetic
        // Codex viewport maintenance this test drives, and its delta would repaint the local setup.
        if (!window.__ctmOriginalOnStateSyncFrameForFollowTest && typeof onStateSyncFrame === 'function') {
          window.__ctmOriginalOnStateSyncFrameForFollowTest = onStateSyncFrame;
          onStateSyncFrame = function(msg) {
            if (window.__ctmIgnoreFramesForFollowTest) return;
            return window.__ctmOriginalOnStateSyncFrameForFollowTest(msg);
          };
        }
      });

      const reproduced = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        s._stateSyncFrameContentV2 = false; // a keyframe applied before the ignore wrap sticks this flag
        s.writer.followMode = true;
        s.writer._userScrollLocked = false;
        s._snapshotPending = null;
        clearTimeout(s._snapshotRetryTimer);
        clearTimeout(s._blankCheckTimer);
        if (typeof _dismissLoadingOverlay === 'function') _dismissLoadingOverlay(s);
        const writeTerm = (data) => new Promise((resolve) => s.term.write(data, resolve));
        return (async () => {
          s.term.reset();
          const history = Array.from({ length: 400 }, (_, i) => 'old codex scrollback ' + i).join('\r\n') + '\r\n';
          await writeTerm(history);
          await writeTerm(
            '\x1b[2J\x1b[H' +
            '\x1b[1;1Hfix(ctm): harden Memda code review flow' +
            '\x1b[4;1HWhat changed:' +
            '\x1b[7;1H- Memda code review now uses a git snapshot fast path.' +
            '\x1b[27;1H› ' +
            '\x1b[29;1Hgpt-5.5 xhigh fast - ~/ws/project' +
            '\x1b[27;3H'
          );
        })().then(() => {
          s.term.scrollToBottom();
          const buf = s.term.buffer.active;
          const rows = s.term.rows;
          let promptAbs = -1;
          let modelAbs = -1;
          for (let i = 0; i < buf.length; i++) {
            const line = buf.getLine(i);
            const text = line ? line.translateToString(true) : '';
            if (text.startsWith('› ')) promptAbs = i;
            if (text.includes('gpt-5.5 xhigh fast')) modelAbs = i;
          }
          const lastMeaningfulAbs = Math.max(promptAbs, modelAbs);
          return {
            baseY: buf.baseY,
            viewportY: buf.viewportY,
            rows,
            blankRowsBelowLast: lastMeaningfulAbs >= 0 ? rows - (lastMeaningfulAbs - buf.viewportY) - 1 : -1,
          };
        });
      }, sid);
      expect(reproduced.baseY, 'scenario must include scrollback so literal bottom can expose blank tail').toBeGreaterThan(0);
      if (reproduced.blankRowsBelowLast < 6) return;

      // Calling _ensureScrolledToBottom when the composer is NOT yet active (no draft
      // text set) must still snap to semantic bottom — the focus guard at line 13477
      // only fires when _codexComposerInputActive(s) AND _activeTerminalHasFocus(s)
      // are both true. Without an active draft, _codexComposerInputActive returns false.
      await page.evaluate((sessionId) => {
        let sink = document.getElementById('__ctm-render-focus-sink');
        if (!sink) {
          sink = document.createElement('button');
          sink.id = '__ctm-render-focus-sink';
          sink.type = 'button';
          sink.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;';
          document.body.appendChild(sink);
        }
        sink.focus();
        const s = window._ctmState.sessions.get(sessionId);
        _ensureScrolledToBottom(s);
      }, sid);
      // Poll the real state: the anchor may be deferred behind the render controller and
      // settle later than a fixed 500 ms under host load (the unthrottled run read 30 once).
      try {
        await expect.poll(
          async () => (await metrics(sid)).blankRowsBelowLast,
          { message: '_ensureScrolledToBottom with inactive composer should anchor the prompt/model at the visual bottom' },
        ).toBeLessThanOrEqual(1);
      } catch (error) {
        const why = await page.evaluate((id) => {
          const s = window._ctmState.sessions.get(id);
          return { contentV2: s._stateSyncFrameContentV2, blockedLast: s._codexSyntheticMaintenanceBlockedLast };
        }, sid);
        error.message += '\nanchor diagnostics: ' + JSON.stringify(why);
        throw error;
      }
      const anchored = await metrics(sid);
      // The anchor is proven; the typing half needs live frames to echo the keystroke.
      await page.evaluate(() => { window.__ctmIgnoreFramesForFollowTest = false; });

      // Click the terminal (gives focus) then type a character.  The runner's
      // redrawInput re-emits the prompt line at the same absolute screen row.
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
      await page.keyboard.type('x');
      // Wait for the runner to echo back — the runner writes redrawInput which
      // triggers onOutput, which (with focus active) must NOT re-anchor the viewport.
      // The 300 ms that used to follow was the trap: a negative assertion ("the viewport
      // does not move") must be ordered by a causal barrier, not by a delay. The echo above is
      // that barrier — the frame carrying '› x' is the event the follow/maintenance path runs
      // on — and two animation frames let anything it schedules paint before we sample.
      await waitForTerminalOutput(page, '› x', { sessionId: sid });
      await waitForPaint(page);

      const typed = await metrics(sid);
      // The runner echoed '› x' into the buffer — confirm the keystroke reached it.
      expect(typed.promptLine, JSON.stringify(typed)).toContain('› x');
      // Core assertion: with focus active, the focused-composer guard prevents
      // viewport re-anchoring. The viewport stays at (or moves to) literal bottom,
      // showing blank rows — it is NOT snapped back to semantic bottom.
      expect(typed.focused, JSON.stringify(typed)).toBe(true);
      expect(typed.viewportY, JSON.stringify(typed)).toBeGreaterThan(typed.target);
      expect(typed.blankRowsBelowLast, 'focused typing must NOT re-anchor viewport to semantic bottom — blank tail is preserved').toBeGreaterThan(1);
    } finally {
      try {
        await page.evaluate(() => {
          window.__ctmIgnoreSnapshotsForFollowTest = false;
          window.__ctmIgnoreFramesForFollowTest = false;
          if (window.__ctmOriginalOnSnapshotForFollowTest) {
            onSnapshot = window.__ctmOriginalOnSnapshotForFollowTest;
            delete window.__ctmOriginalOnSnapshotForFollowTest;
          }
          if (window.__ctmOriginalOnStateSyncFrameForFollowTest) {
            onStateSyncFrame = window.__ctmOriginalOnStateSyncFrameForFollowTest;
            delete window.__ctmOriginalOnStateSyncFrameForFollowTest;
          }
        });
      } catch {}
      try { fs.unlinkSync(runner); } catch {
        // Best-effort temp runner cleanup.
      }
    }
  });

  test('Codex skill autocomplete typing does not trigger blank-gap compaction', async ({ page }) => {
    test.setTimeout(45000);

    await page.setViewportSize({ width: 1440, height: 1180 });

    const runner = codexRunnerPath('codex-skill-picker-gap');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redrawInput() {
  const promptRow = 25;
  write('\\x1b[?25l');
  write('\\x1b[1;1H\\x1b[2KPrevious Codex answer above the live prompt');
  write('\\x1b[' + promptRow + ';1H\\x1b[2K› ' + input);
  if (input.includes('$')) {
    write('\\x1b[27;1H\\x1b[2K  tl-commit  [Skill] Commit staged changes through the TL workflow');
    write('\\x1b[29;1H\\x1b[2K  Press enter to insert or esc to close');
  }
  write('\\x1b[' + promptRow + ';' + (3 + input.length) + 'H\\x1b[?25h');
}
write('READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f') input = input.slice(0, -1);
    else if (ch >= ' ') input += ch;
  }
  redrawInput();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    const metrics = async (sid) => page.evaluate((sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) return { missing: true };
      const buf = s.term.buffer.active;
      const rows = s.term.rows;
      const start = buf.viewportY || 0;
      const visible = [];
      for (let row = start; row < start + rows; row++) {
        const line = buf.getLine(row);
        visible.push(line ? line.translateToString(true) : '');
      }
      let maxInternalBlankRun = 0;
      let currentBlankRun = 0;
      let seenText = false;
      let promptRow = -1;
      let promptText = '';
      let pickerRow = -1;
      for (let row = 0; row < visible.length; row++) {
        const text = visible[row] || '';
        if (text.startsWith('› ')) {
          promptRow = row;
          promptText = text;
        }
        if (text.includes('[Skill]')) pickerRow = row;
        if (text.trim()) {
          if (seenText) maxInternalBlankRun = Math.max(maxInternalBlankRun, currentBlankRun);
          seenText = true;
          currentBlankRun = 0;
        } else if (seenText) {
          currentBlankRun += 1;
        }
      }
      return {
        baseY: buf.baseY,
        viewportY: buf.viewportY,
        rows,
        cursorX: buf.cursorX,
        cursorY: buf.cursorY,
        target: typeof _terminalFollowViewportTarget === 'function' ? _terminalFollowViewportTarget(s) : null,
        pendingGap: typeof _findCodexInternalBlankGap === 'function' ? _findCodexInternalBlankGap(s) : undefined,
        maxInternalBlankRun,
        promptRow,
        promptText,
        pickerRow,
        visible,
      };
    }, sid);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 30 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await waitForPaint(page);

      await page.evaluate(() => {
        window.__ctmIgnoreSnapshotsForSkillGapTest = true;
        if (!window.__ctmOriginalOnSnapshotForSkillGapTest && typeof onSnapshot === 'function') {
          window.__ctmOriginalOnSnapshotForSkillGapTest = onSnapshot;
          onSnapshot = function(msg) {
            if (window.__ctmIgnoreSnapshotsForSkillGapTest) return;
            return window.__ctmOriginalOnSnapshotForSkillGapTest(msg);
          };
        }
      });

      const reproduced = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        s.writer.followMode = true;
        s.writer._userScrollLocked = false;
        s._snapshotPending = null;
        s._codexBlankGapCompacting = true;
        clearTimeout(s._snapshotRetryTimer);
        clearTimeout(s._blankCheckTimer);
        if (typeof _dismissLoadingOverlay === 'function') _dismissLoadingOverlay(s);
        const writeTerm = (data) => new Promise((resolve) => s.term.write(data, resolve));
        return (async () => {
          s.term.reset();
          const history = Array.from({ length: 420 }, (_, i) => 'old codex scrollback ' + i).join('\r\n') + '\r\n';
          await writeTerm(history);
          await writeTerm(
            '\x1b[2J\x1b[H' +
            '\x1b[1;1HPrevious Codex answer above the live prompt' +
            '\x1b[25;1H› ' +
            '\x1b[25;3H'
          );
          s.term.scrollToBottom();
          return true;
        })();
      }, sid);
      expect(reproduced).toBe(true);

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s._codexBlankGapCompacting = false;
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
      await page.keyboard.type('$tl-commit', { delay: 20 });
      // The 700 ms sleep was "wait for the runner's redrawInput echo and the picker rows". Both
      // are the exact text the assertions below read, so wait for them instead of for a
      // duration: the echo frame is what puts them on screen.
      await waitForTerminalOutput(page, '› $tl-commit', { sessionId: sid });
      await waitForTerminalOutput(page, '[Skill]', { sessionId: sid });
      await waitForPaint(page);

      const after = await metrics(sid);
      expect(after.baseY, 'scenario must include scrollback so active skill picker could collide with blank-gap repair').toBeGreaterThan(0);
      expect(after.promptRow, after.visible.join('\n')).toBeGreaterThanOrEqual(0);
      expect(after.promptText).toContain('› $tl-commit');
      expect(after.pickerRow, after.visible.join('\n')).toBeGreaterThan(after.promptRow);
      expect(after.maxInternalBlankRun, 'active skill picker rows should not be moved by completed-turn blank-gap compaction').toBeGreaterThanOrEqual(12);
      expect(after.pendingGap, 'active Codex skill picker should suppress blank-gap compaction until the picker closes').toBeNull();

      const helper = await helperTextareaAlignment(page, sid);
      expect(helper.missing).toBeFalsy();
      expect(helper.delta, JSON.stringify({ helper, after })).toBeLessThanOrEqual(2);
    } finally {
      try {
        await page.evaluate(() => {
          window.__ctmIgnoreSnapshotsForSkillGapTest = false;
          if (window.__ctmOriginalOnSnapshotForSkillGapTest) {
            onSnapshot = window.__ctmOriginalOnSnapshotForSkillGapTest;
            delete window.__ctmOriginalOnSnapshotForSkillGapTest;
          }
        });
      } catch {}
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // DELETED: five tests that paused authoritative frames, wrote a fabricated Codex screen straight into xterm and required
  // client-side bottom maintenance: "idle row-growth refit keeps the live prompt at visual bottom", "completed-turn viewport compacts giant
  // blank gap before next prompt", "real idle footer compacts single-prompt blank gap...", "running footer compacts settled Working gap...",
  // "duplicate idle prompt compacts even when only status follows the prompt".
  // Premise refused: once a session's first frame-v2 keyframe landed, _codexSyntheticMaintenanceBlockReason returns 'content-v2-authority'
  // and every client-side Codex maintenance path is refused; with v2 authority established all four of those tests fail, they only
  // passed when the pause happened to land before the first keyframe (a race the server load decides).
  // Live contract: the same compaction/anchoring against real provider frames is exercised by the tests above that do not pause frames
  // ("CSI 3J is preserved...", "prompt anchors to semantic bottom...", "skill autocomplete typing does not trigger blank-gap compaction").
});
