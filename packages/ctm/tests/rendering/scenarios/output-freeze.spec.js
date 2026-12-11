'use strict';
// Tests for the output freeze bug: terminal becomes unresponsive after heavy output + TUI exit.
// Bug: user switches to a running session, waits for it to finish, and the terminal freezes.
// Symptoms: can't scroll, can't type, even though Claude is waiting for input.

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText,
  sendInput, switchTab, getTerminalDimensions, installRenderIsolation } = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

// A wait stands in for the EVENT it used to
// stand in for, never for a duration. The writer pipeline draining is the event the state
// assertions below read (chunking finished, nothing queued, nothing scheduled), so wait on
// it: no inner deadline, bounded only by the calling test's own hang guard. A writer that
// never drains is exactly the output freeze this spec exists to catch, and it now fails the
// test with that reason instead of passing a settle sleep on a fast host.
async function waitForWriterDrained(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    const writer = s && s.writer;
    return !!(writer && !writer._chunking && !writer.scheduled && !(writer.queue || '').length);
  }, sessionId);
}

// One paint (two animation frames) — the same event terminal-helpers.js's openCTM waits on.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('output freeze after heavy output', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('terminal remains scrollable after heavy output + TUI exit', async ({ page }) => {
    test.setTimeout(90000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'heavy-output-then-wait.js'),
    ]);

    await waitForTerminalOutput(page, '===READY_FOR_HEAVY_OUTPUT===', { sessionId: sid });
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'go\r' }));
    }, sid);

    // Wait for the TUI to start and finish
    await waitForTerminalOutput(page, '===WAITING_FOR_INPUT===', { sessionId: sid });
    // The TUI burst is over once the writer pipeline drains (the state read just below).
    await waitForWriterDrained(page, sid);

    // Check terminal state
    const state = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) return { error: 'no session' };
      return {
        hasTerminal: !!s.term,
        chunking: !!s.writer._chunking,
        queueLen: (s.writer.queue || '').length,
        scheduled: !!s.writer.scheduled,
        followMode: s.writer.followMode,
        userScrollLocked: s.writer._userScrollLocked,
        bufferBaseY: s.term ? s.term.buffer.active.baseY : -1,
        viewportY: s.term ? s.term.buffer.active.viewportY : -1,
        termRows: s.term ? s.term.rows : -1,
        termCols: s.term ? s.term.cols : -1,
      };
    }, sid);

    console.log('Terminal state after heavy output:', JSON.stringify(state, null, 2));

    // Verify terminal isn't stuck
    expect(state.hasTerminal).toBe(true);
    expect(state.chunking).toBe(false); // Should not be stuck in chunking
    expect(state.queueLen).toBe(0); // Queue should be drained

    // The terminal should have scrollback (baseY > 0 means content exceeds viewport)
    expect(state.bufferBaseY).toBeGreaterThan(0);

    // Verify output contains expected content
    const text = await getTerminalText(page, sid);
    expect(text).toContain('Review Results');
    expect(text).toContain('WAITING_FOR_INPUT');

    // Test 1: Can we type? Send input via WS and check for echo
    await page.evaluate((sid) => {
      const ws = window._ctmState.ws;
      ws.send(JSON.stringify({ type: 'input', id: sid, data: 'hello\r' }));
    }, sid);
    await waitForTerminalOutput(page, 'echo: hello', { sessionId: sid });

    // Test 2: Can we scroll? Check viewport changes through the same wheel
    // path users exercise in the browser. A direct term.scrollLines() call can
    // race with follow-mode bottom anchoring after the preceding input echo.
    const beforeScroll = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s.term.buffer.active.viewportY;
    }, sid);

    await page.locator(`[id="term-${sid}"] .xterm-screen`).hover();
    await page.mouse.wheel(0, -500);

    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s.term.buffer.active.viewportY;
    }, sid)).toBeLessThan(beforeScroll);

    const afterScroll = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s.term.buffer.active.viewportY;
    }, sid);

    console.log(`Scroll test: viewportY before=${beforeScroll}, after=${afterScroll}`);
  });

  test('terminal responds to input after heavy output without TUI', async ({ page }) => {
    test.setTimeout(60000);

    // Simpler case: just heavy output, no alt screen
    const script = `
      for (let i = 0; i < 200; i++) {
        process.stdout.write('Line ' + i + ': ' + 'x'.repeat(100) + '\\n');
      }
      process.stdout.write('===DONE===\\n> ');
      process.stdin.resume();
      process.stdin.on('data', d => {
        process.stdout.write('echo: ' + d.toString().trim() + '\\n> ');
      });
      setTimeout(() => process.exit(0), 60000);
    `;

    const sid = await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===DONE===', { sessionId: sid });
    // Heavy output is fully written once the writer pipeline drains (the state read below).
    await waitForWriterDrained(page, sid);

    // Check that chunking completed and queue is drained
    const writerState = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        chunking: s.writer._chunking,
        queueLen: (s.writer.queue || '').length,
        scheduled: s.writer.scheduled,
        followMode: s.writer.followMode,
      };
    }, sid);
    console.log('Writer state after heavy output:', writerState);
    expect(writerState.chunking).toBe(false);
    expect(writerState.queueLen).toBe(0);

    // Send input and verify echo
    await sendInput(page, 'test\r');
    await waitForTerminalOutput(page, 'echo: test', { sessionId: sid });
  });

  test('terminal responds after watching session from background then it finishes', async ({ page }) => {
    test.setTimeout(90000);

    // Create TWO sessions — first is the "heavy" one, second is a placeholder
    const heavyScript = `
      // Run for 5 seconds producing output, then stop
      let count = 0;
      const iv = setInterval(() => {
        for (let i = 0; i < 20; i++) {
          process.stdout.write('Output batch ' + count + ' line ' + i + ': ' + 'data '.repeat(15) + '\\n');
        }
        count++;
        if (count >= 5) {
          clearInterval(iv);
          process.stdout.write('===FINISHED===\\n> ');
          process.stdin.resume();
          process.stdin.on('data', d => {
            process.stdout.write('echo: ' + d.toString().trim() + '\\n> ');
          });
        }
      }, 1000);
      setTimeout(() => process.exit(0), 60000);
    `;

    const sid1 = await createSession(page, 'node', ['-e', heavyScript]);
    // Create a second session and switch to it (so sid1 runs in background)
    const sid2 = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    // Now switch BACK to sid1 while it's still running
    await switchTab(page, sid1);
    // switchTab already waited for the activation to settle; one paint is all the retired
    // 500 ms delay stood in for (the switch itself is the event, not the elapsed time).
    await waitForPaint(page);

    // Wait for it to finish
    await waitForTerminalOutput(page, '===FINISHED===', { sessionId: sid1 });
    // The 5 s burst is done once the writer pipeline drains (the state read below).
    await waitForWriterDrained(page, sid1);

    // Check state
    const state = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) return { error: 'no session' };
      return {
        chunking: s.writer._chunking,
        queueLen: (s.writer.queue || '').length,
        followMode: s.writer.followMode,
        activeTab: window._ctmState.activeTab,
        isActiveSession: window._ctmState.activeTab === sid,
      };
    }, sid1);
    console.log('State after session finished:', state);
    expect(state.chunking).toBe(false);
    expect(state.isActiveSession).toBe(true);

    // Test input
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'ping\r' }));
    }, sid1);
    await waitForTerminalOutput(page, 'echo: ping', { sessionId: sid1 });
  });

  test('mouse wheel scroll works after heavy output', async ({ page }) => {
    test.setTimeout(60000);

    const script = `
      process.stdout.write('===READY_FOR_OUTPUT===\\n');
      process.stdin.resume();
      process.stdin.once('data', () => {
        for (let i = 0; i < 300; i++) {
          process.stdout.write('Line ' + i.toString().padStart(3, '0') + ': ' + 'x'.repeat(80) + '\\n');
        }
        process.stdout.write('===BOTTOM===\\n');
      });
      setTimeout(() => process.exit(0), 60000);
    `;

    const sid = await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===READY_FOR_OUTPUT===', { sessionId: sid });
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'go\r' }));
    }, sid);
    await waitForTerminalOutput(page, '===BOTTOM===', { sessionId: sid });
    // All 300 lines are written once the writer pipeline drains.
    await waitForWriterDrained(page, sid);

    // Get the xterm-screen element for wheel events
    const termSelector = `[id="term-${sid}"] .xterm-screen`;
    await page.waitForSelector(termSelector);

    // Record starting viewport position
    const before = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        viewportY: s.term.buffer.active.viewportY,
        baseY: s.term.buffer.active.baseY,
        followMode: s.writer.followMode,
        userScrollLocked: s.writer._userScrollLocked,
      };
    }, sid);
    console.log('Before wheel:', before);

    // Dispatch wheel event (scroll UP). On a normal-buffer session with no
    // xterm mouse protocol, decideWheel returns native-fallthrough and the scroll is the browser's
    // own default action -- which an untrusted dispatchEvent('wheel') never performs -- so drive a
    // trusted wheel through the mouse, as the sibling 'real mouse wheel' test does.
    const wheelBox = await page.locator(termSelector).boundingBox();
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(0, -300);
    // A trusted wheel scrolls the browser's own viewport: wait for the scroll to land in the
    // buffer (the state the assert below reads), not for a fixed settle interval.
    await page.waitForFunction(({ sessionId, from }) => {
      const s = window._ctmState.sessions.get(sessionId);
      return s.term.buffer.active.viewportY < from;
    }, { sessionId: sid, from: before.viewportY });

    const after = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        viewportY: s.term.buffer.active.viewportY,
        baseY: s.term.buffer.active.baseY,
        followMode: s.writer.followMode,
        userScrollLocked: s.writer._userScrollLocked,
      };
    }, sid);
    console.log('After wheel up:', after);

    // Viewport should have moved up
    expect(after.viewportY).toBeLessThan(before.viewportY);

    // Now scroll back DOWN to bottom
    await page.mouse.wheel(0, 50000);
    // Wait for the wheel to reach the buffer bottom (the state the assert below reads).
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const buf = s.term.buffer.active;
      return buf.viewportY >= buf.baseY;
    }, sid);

    const atBottom = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s.term.buffer.active;
      return {
        viewportY: buf.viewportY,
        baseY: buf.baseY,
        atBottom: buf.viewportY >= buf.baseY,
        followMode: s.writer.followMode,
      };
    }, sid);
    console.log('After wheel down:', atBottom);

    expect(atBottom.atBottom).toBe(true);
  });

  test('real keyboard input works after heavy output + TUI exit', async ({ page }) => {
    test.setTimeout(90000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'heavy-output-then-wait.js'),
    ]);

    await waitForTerminalOutput(page, '===READY_FOR_HEAVY_OUTPUT===', { sessionId: sid });
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'go\r' }));
    }, sid);

    // Wait for TUI to finish and prompt to appear
    await waitForTerminalOutput(page, '===WAITING_FOR_INPUT===', { sessionId: sid });
    // The TUI burst is over once the writer pipeline drains.
    await waitForWriterDrained(page, sid);

    // Check focus state BEFORE clicking
    const focusBefore = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return { error: 'no session' };
      const container = s.container || document.querySelector(`[id="term-${sid}"]`);
      const textarea = container ? container.querySelector('.xterm-helper-textarea') : null;
      return {
        textareaExists: !!textarea,
        textareaFocused: textarea === document.activeElement,
        xtermElementVisible: container ? container.querySelector('.xterm')?.style.display !== 'none' : false,
        containerVisible: container ? getComputedStyle(container).display !== 'none' : false,
        activeTab: window._ctmState.activeTab,
        isActive: window._ctmState.activeTab === sid,
      };
    }, sid);
    console.log('Focus state before click:', JSON.stringify(focusBefore, null, 2));

    // Click on the terminal to focus it (as a user would)
    const termSelector = `[id="term-${sid}"] .xterm-screen`;
    await page.locator(termSelector).click();
    // The click is what focuses the session's xterm textarea, and the typing below goes to
    // that element: wait for the focus to land instead of for a fixed settle interval.
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const container = s.container || document.querySelector(`[id="term-${sessionId}"]`);
      const textarea = container ? container.querySelector('.xterm-helper-textarea') : null;
      return !!textarea && textarea === document.activeElement;
    }, sid);

    // Check focus state AFTER clicking
    const focusAfter = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const container = s.container || document.querySelector(`[id="term-${sid}"]`);
      const textarea = container ? container.querySelector('.xterm-helper-textarea') : null;
      return {
        textareaFocused: textarea === document.activeElement,
      };
    }, sid);
    console.log('Focus state after click:', focusAfter);

    // Now try typing via real keyboard (50ms delay = realistic human speed)
    await page.keyboard.type('hello', { delay: 50 });
    await page.keyboard.press('Enter');
    // The echo is the event this test is about; wait for it rather than a fixed delay.
    await waitForTerminalOutput(page, 'echo: hello', { sessionId: sid });

    // Check if the echo appeared
    const text = await getTerminalText(page, sid);
    const hasEcho = text.includes('echo: hello');
    console.log('Has echo after keyboard type:', hasEcho);

    if (!hasEcho) {
      // Debug: check if input reached the server
      console.log('Terminal buffer last 10 lines:');
      const lastLines = text.split('\n').slice(-10);
      for (const line of lastLines) {
        console.log('  |' + line + '|');
      }
    }

    expect(hasEcho).toBe(true);
  });

  test('real mouse wheel scroll works after heavy output', async ({ page }) => {
    test.setTimeout(60000);

    const script = `
      process.stdout.write('===READY_FOR_OUTPUT===\\n');
      process.stdin.resume();
      process.stdin.once('data', () => {
        for (let i = 0; i < 300; i++) {
          process.stdout.write('Line ' + i.toString().padStart(3, '0') + ': ' + 'x'.repeat(80) + '\\n');
        }
        process.stdout.write('===BOTTOM===\\n');
      });
      setTimeout(() => process.exit(0), 60000);
    `;

    const sid = await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===READY_FOR_OUTPUT===', { sessionId: sid });
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'go\r' }));
    }, sid);
    await waitForTerminalOutput(page, '===BOTTOM===', { sessionId: sid });
    // All 300 lines are written once the writer pipeline drains.
    await waitForWriterDrained(page, sid);

    const termSelector = `[id="term-${sid}"] .xterm-screen`;
    await page.waitForSelector(termSelector);

    // Get initial viewport position (should be at bottom)
    const before = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s.term.buffer.active.viewportY;
    }, sid);

    // Use page.mouse.wheel for real mouse wheel event
    const box = await page.locator(termSelector).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -500); // Scroll up
    // A trusted wheel scrolls the browser's own viewport: wait for the scroll to land in the
    // buffer (the state the assert below reads).
    await page.waitForFunction(({ sessionId, from }) => {
      const s = window._ctmState.sessions.get(sessionId);
      return s.term.buffer.active.viewportY < from;
    }, { sessionId: sid, from: before });

    const after = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s.term.buffer.active.viewportY;
    }, sid);

    console.log(`Real mouse wheel: viewportY before=${before}, after=${after}`);
    expect(after).toBeLessThan(before);
  });

  test('output resumes after multiple budget-exceeding bursts', async ({ page }) => {
    test.setTimeout(90000);

    // This mock writes 5 x 80KB bursts with 300ms gaps — each burst exceeds
    // the 64KB output budget. The final marker MUST be visible.
    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'budget-burst.js'),
    ]);

    // Wait for the final marker (proves output resumed after all budget cycles)
    await waitForTerminalOutput(page, '===FINAL_MARKER===', { sessionId: sid });

    const text = await getTerminalText(page, sid);
    expect(text).toContain('===ALL_BURSTS_DONE===');
    expect(text).toContain('===FINAL_MARKER===');
    expect(text).toContain('Final output after all budget-exceeding bursts.');

    // Verify at least some burst markers are visible (snapshot restores them)
    const burstEndCount = (text.match(/===BURST_\d+_END===/g) || []).length;
    console.log(`Visible burst end markers: ${burstEndCount}/5`);
    // At least the final marker must be present — intermediate ones may be
    // replaced by snapshot restores, but the last state must be correct.
    expect(burstEndCount).toBeGreaterThanOrEqual(1);
  });

  test('live output preserves the scrollback row the user is reviewing', async ({ page }) => {
    test.setTimeout(60000);

    const script = `
      process.stdout.write('===BOOT===\\n> ');
      process.stdin.resume();
      process.stdin.on('data', d => {
        const text = d.toString();
        if (text.includes('go')) {
          for (let i = 0; i < 180; i++) {
            process.stdout.write('ANCHOR-LINE-' + i.toString().padStart(3, '0') + ' ' + 'history '.repeat(10) + '\\n');
          }
          process.stdout.write('===LIVE_READY===\\n> ');
          setTimeout(() => {
            let n = 0;
            const iv = setInterval(() => {
              for (let i = 0; i < 4; i++) {
                process.stdout.write('LIVE-LINE-' + n.toString().padStart(3, '0') + '-' + i + ' ' + 'stream '.repeat(12) + '\\n');
              }
              n++;
              if (n >= 16) {
                clearInterval(iv);
                process.stdout.write('===LIVE_DONE===\\n> ');
              }
            }, 80);
          }, 1500);
        }
      });
      setTimeout(() => process.exit(0), 60000);
    `;

    const sid = await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===BOOT===', { sessionId: sid });

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s.term.options.scrollback = 120;
    }, sid);

    await sendInput(page, 'go\n');
    await waitForTerminalOutput(page, '===LIVE_READY===', { sessionId: sid });

    const before = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s.term.buffer.active;
      let target = -1;
      for (let row = 0; row <= buf.baseY + s.term.rows; row++) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (text.includes('ANCHOR-LINE-130')) { target = row; break; }
      }
      if (target < 0) return { error: 'anchor not found' };
      s.writer.followMode = false;
      s.writer._userScrollLocked = true;
      s.term.scrollToLine(target);
      const topLine = buf.getLine(s.term.buffer.active.viewportY);
      return {
        target,
        viewportY: s.term.buffer.active.viewportY,
        baseY: buf.baseY,
        topText: topLine ? topLine.translateToString(true).trim() : '',
        locked: s.writer._userScrollLocked,
      };
    }, sid);

    expect(before.error).toBeFalsy();
    expect(before.locked).toBe(true);
    expect(before.topText).toContain('ANCHOR-LINE-130');

    await waitForTerminalOutput(page, '===LIVE_DONE===', { sessionId: sid });
    // The live stream is fully written once the writer pipeline drains (the state read below).
    await waitForWriterDrained(page, sid);

    const after = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < Math.min(6, s.term.rows); i++) {
        const line = buf.getLine(buf.viewportY + i);
        lines.push(line ? line.translateToString(true).trim() : '');
      }
      return {
        viewportY: buf.viewportY,
        baseY: buf.baseY,
        locked: s.writer._userScrollLocked,
        text: lines.join('\\n'),
      };
    }, sid);

    expect(after.locked).toBe(true);
    expect(after.text).toContain('ANCHOR-LINE-130');
  });
});
