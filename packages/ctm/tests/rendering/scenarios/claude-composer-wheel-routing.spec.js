// @ts-check
'use strict';

// A normal Claude composer can have xterm mouse reporting, but that alone does
// not mean it owns the viewport. In the normal buffer CTM must retain the
// wheel locally: xterm otherwise bubbles the event and emits an SGR mouse
// report, while CTM's old bottom-of-history route independently forwards one.
// A genuine server-reported alternate pager is intentionally not modeled here:
// `_tuiAltScreen` stays false throughout this fixture.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

installRenderIsolation(test);

// The wheel listener decides and acts synchronously (public/js/terminal-wheel.js:1-15 keeps every
// effect -- preventDefault, send, handleLiveWheel -- in the listener), and page.mouse.wheel()
// resolves once chromium has dispatched the event. Two animation frames therefore run after the
// gesture has been handled, which is the state the retired fixed delays (250 ms / 120 ms) stood
// for: a span the client cannot be relied on to outlive under load. Same barrier
// openCTM applies (helpers/terminal-helpers.js:71).
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// helpers/fake-agent-node.js: a claude-classified launch carries CTM's own
// `--plugin-dir <tree>`, which a bare `node` symlink rejects ("bad option"), so the fixture is an
// executable shim that drops the pair and runs this scenario's Node args in a child.
function fakeComposerClaudeNodePath() {
  const directory = fs.mkdtempSync(path.join(getServerInfo().dataDir, 'composer-claude-'));
  const command = path.join(directory, 'ctm-fake-claude-node');
  // Claude launch options belong to the fixture's argv, not Node's own options.
  fs.writeFileSync(command, `#!${process.execPath}\n${COMPOSER_WITH_MOUSE}\n`, { mode: 0o755 });
  return command;
}

const COMPOSER_WITH_MOUSE = [
  'process.stdout.write("__CLAUDE_FIXTURE_OPTION_NAMES__" + JSON.stringify(process.argv.slice(2).filter(arg => arg.startsWith("--")).map(arg => arg.split("=")[0])) + "\\r\\n");',
  'process.stdout.write("===CLAUDE_COMPOSER_READY===\\r\\n");',
  'if (process.stdin.isTTY) process.stdin.setRawMode(true); process.stdin.resume();',
  'process.stdin.on("data", data => process.stdout.write("__PTY_INPUT_HEX__" + Buffer.from(data).toString("hex") + "\\r\\n"));',
  'setInterval(() => {}, 60000);',
].join(' ');

test('Claude normal-buffer composer keeps mouse-wheel input local even at history bottom', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error.message || error)));
  await installSessionListObserver(page);
  await openCTM(page);
  await page.evaluate(() => {
    window.__composerServerIdentity = new Map();
    // After the page's first full list the row arrives inside a `sessions-delta`, so the frames are
    // resolved through the client's own delta reconstruction. The observer was installed before the
    // page opened its socket, so its cursor is seeded by the same first full list the page's own
    // cursor starts from.
    window.__composerIdentityListener = window.__ctmSessionListObserver.onFrame((message) => {
      if (!Array.isArray(message.sessions)) return;
      for (const row of message.sessions) window.__composerServerIdentity.set(row.id, { cmd: row.cmd, agentType: row.agentType });
    });
  });
  try {
  const command = fakeComposerClaudeNodePath();
  const sid = await createSession(page, command, [], {
    // The owned executable fixture is classified by the server, without opting into
    // provider startup that would replace this deterministic PTY program.
    readyText: '===CLAUDE_COMPOSER_READY===',
  });
  await expect.poll(() => page.evaluate(id => window.__composerServerIdentity.get(id), sid))
    .toEqual({ cmd: command, agentType: 'claude' });
  const screen = page.locator(`#term-${sid} .xterm-screen`);
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Prove the Claude-classified input path reaches the PTY before seeding history.
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__claudeWheelInputs = [];
    const send = ws.send.bind(ws);
    ws.send = payload => {
      try { const m = JSON.parse(payload); if (m.type === 'input') window.__claudeWheelInputs.push(m.data); }
      catch { /* expected: non-JSON WebSocket payload */ }
      return send(payload);
    };
  });

  const setup = await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const term = s && s.term;
    if (!s || !term) throw new Error('Claude terminal unavailable');
    // This pair is the server-side mode model for an ordinary Claude composer:
    // mouse reporting is on, but the provider did not enter a pager/alt view.
    s._tuiAppMouse = true;
    s._tuiAltScreen = false;
    term.scrollToBottom();
    // Seed normal-buffer history locally. State-sync's initial projection is a
    // viewport, so the PTY's startup burst alone is not a reliable scrollback
    // fixture for the browser routing branch under test.
    const history = Array.from({ length: 160 }, (_, i) => `LOCAL_HISTORY_${i}`).join('\r\n') + '\r\n';
    // The server deliberately strips provider mouse-mode control sequences
    // before browser fan-out. Turn it on in the live xterm for this browser
    // route repro; this is the other half of the mode, not a mocked service.
    return new Promise(resolve => term.write(history, () => term.write('\x1b[?1000h\x1b[?1006h', () => resolve({
      baseY: term.buffer.active.baseY,
      viewportY: term.buffer.active.viewportY,
      bufferType: term.buffer.active.type,
      mouseProtocol: term._core?.coreMouseService?.activeProtocol || 'NONE',
      hasNativeWheelDelegate: typeof term._core?._viewport?._scrollableElement?.delegateScrollFromMouseWheelEvent === 'function',
    }))));
  }, sid);

  expect(setup.bufferType).toBe('normal');
  expect(setup.baseY).toBeGreaterThan(0);
  expect(setup.viewportY).toBe(setup.baseY);
  expect(setup.mouseProtocol).not.toBe('NONE');
  expect(setup.hasNativeWheelDelegate).toBe(true);

  // Real browser input avoids a synthetic-event-only pass and exercises both
  // the screen listener and xterm's native mouse protocol listener.
  await page.mouse.wheel(0, 120);
  await waitForPaint(page);

  const observed = await page.evaluate(id => {
    const buf = window._ctmState.sessions.get(id).term.buffer.active;
    return { baseY: buf.baseY, viewportY: buf.viewportY };
  }, sid);

  // RED before the fix: a wheel-down report (`1b5b3c36353b...4d`) reaches the
  // PTY. Neither CTM's explicit route nor xterm bubbling may enter composer input.
  expect(await page.evaluate(() => window.__claudeWheelInputs.join(''))).toBe('');
  expect(observed.viewportY).toBe(observed.baseY);

  // Both directions browse local normal-buffer history and still emit no PTY bytes.
  await page.mouse.wheel(0, -120);
  await expect.poll(() => page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return b.viewportY < b.baseY;
  }, sid)).toBe(true);
  const afterUp = await page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return { baseY: b.baseY, viewportY: b.viewportY };
  }, sid);
  expect(afterUp.viewportY).toBeLessThan(afterUp.baseY);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.viewportY, sid))
    .toBeGreaterThan(afterUp.viewportY);
  const afterDown = await page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return { baseY: b.baseY, viewportY: b.viewportY };
  }, sid);
  expect(afterDown.viewportY).toBeGreaterThan(afterUp.viewportY);
  expect(await page.evaluate(() => window.__claudeWheelInputs.join(''))).toBe('');

  // The archive handoff remains reachable only at xterm's top boundary.
  await page.evaluate(id => {
    const term = window._ctmState.sessions.get(id).term;
    term.scrollToLine(1);
    window.__claudeTopWheelHandoffs = 0;
    window.TerminalHistoryViewport = {
      ...(window.TerminalHistoryViewport || {}),
      handleLiveWheel: () => { window.__claudeTopWheelHandoffs++; return true; },
    };
  }, sid);
  await expect.poll(() => page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.viewportY, sid)).toBe(1);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.viewportY, sid)).toBe(0);
  expect(await page.evaluate(() => window.__claudeTopWheelHandoffs)).toBe(0);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => page.evaluate(() => window.__claudeTopWheelHandoffs)).toBe(1);
  expect(await page.evaluate(() => window.__claudeWheelInputs.join(''))).toBe('');
  // `{ timeout: 5000 }` is gone: page.screenshot falls back to the context default, which this
  // config leaves unset (actionTimeout = 0 = the test lifetime), so the per-test hang guard is the
  // only bound and it is no shorter than the 5 s it replaces.
  await page.screenshot({ path: testInfo.outputPath('claude-composer-wheel-local.png') });

  // Empty normal buffer is also consumed locally: no xterm mouse report may leak.
  await page.evaluate(id => new Promise(resolve => {
    const term = window._ctmState.sessions.get(id).term;
    term.reset();
    term.write('\x1b[?1000h\x1b[?1006h', resolve);
  }), sid);
  const emptySetup = await page.evaluate(id => {
    const term = window._ctmState.sessions.get(id).term;
    return { baseY: term.buffer.active.baseY, mouse: term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid);
  expect(emptySetup.baseY).toBe(0);
  expect(emptySetup.mouse).not.toBe('NONE');
  await page.mouse.wheel(0, 120);
  await waitForPaint(page);
  const emptyBufferInput = await page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) || '')
      .filter(line => line.includes('__PTY_INPUT_HEX__'));
  }, sid);
  expect(emptyBufferInput).toEqual([]);
  expect(await page.evaluate(() => window.__claudeWheelInputs.join(''))).toBe('');
  expect(await page.evaluate(id => window.__composerServerIdentity.get(id), sid))
    .toEqual({ cmd: command, agentType: 'claude' });
  expect(pageErrors).toEqual([]);
  } finally {
    await page.evaluate(() => {
      // The observer's onFrame returns its own unsubscribe (no WebSocket listener to remove).
      if (typeof window.__composerIdentityListener === 'function') window.__composerIdentityListener();
      delete window.__composerIdentityListener;
      delete window.__composerServerIdentity;
    });
  }
});
