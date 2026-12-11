// @ts-check
'use strict';

// A CTM browser xterm on the ALTERNATE buffer (Claude Code fullscreen) has no local
// scrollback. A wheel over the part of `.xterm` OUTSIDE `.xterm-screen` -- the right
// gutter or the bottom strip -- never reaches CTM's wheel router, which listens on
// `.xterm-screen` (public/index.html). The event still reaches xterm's own scrollable
// element, and the vendored xterm's built-in alternate-scroll fallback then synthesises
// `ESC[A` / `ESC[B` into the PTY, walking Claude's prompt history. The fix makes the live
// Terminal's custom wheel handler (HistoryScroller.liveWheelVeto) always return false, so
// that fallback and xterm's mouse-report path never run: a wheel CTM does not route
// produces nothing.
//
// RED before the fix: `liveWheelVeto` returns `!isMountedFor(id)` -- TRUE while the reader
// is closed -- so the gutter/strip wheel reaches the PTY as `\u001b[A` / `\u001b[B`.
// GREEN after: the same gesture sends nothing.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Same shim as claude-composer-wheel-routing.spec.js: a claude-classified launch carries
// CTM's own `--plugin-dir <tree>`, which a bare `node` symlink rejects ("bad option"), so
// the fixture is an executable shim that drops the pair and runs this scenario's Node args
// in a child.
function fakeComposerClaudeNodePath() {
  const directory = fs.mkdtempSync(path.join(getServerInfo().dataDir, 'altscreen-claude-'));
  const command = path.join(directory, 'ctm-fake-claude-node');
  fs.writeFileSync(command, `#!${process.execPath}\n${COMPOSER_WITH_MOUSE}\n`, { mode: 0o755 });
  return command;
}

const COMPOSER_WITH_MOUSE = [
  'process.stdout.write("__CLAUDE_FIXTURE_OPTION_NAMES__" + JSON.stringify(process.argv.slice(2).filter(arg => arg.startsWith("--")).map(arg => arg.split("=")[0])) + "\\r\\n");',
  'process.stdout.write("===CLAUDE_ALTSCREEN_READY===\\r\\n");',
  'if (process.stdin.isTTY) process.stdin.setRawMode(true); process.stdin.resume();',
  'process.stdin.on("data", data => process.stdout.write("__PTY_INPUT_HEX__" + Buffer.from(data).toString("hex") + "\\r\\n"));',
  'setInterval(() => {}, 60000);',
].join(' ');

// Event-bound paint barrier: the browser has handled the preceding physical wheel once two
// animation frames have run. It stands in for a fixed settle sleep, which
// test-timing-lint TM-1 forbids in a browser spec ("X did not happen" is
// asserted after a causal barrier, never after a delay).
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

const MIN_GAP_PX = 2;

// One gutter/strip gesture: record every `input` frame the client sends, wheel UP then DOWN
// over `point`, and return the frames. The recorder is the same `ws.send` wrapper the
// sibling spec uses.
async function wheelAt(page, point) {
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
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, -120);
  await page.mouse.wheel(0, 120);
  await waitForPaint(page);
  return page.evaluate(() => window.__claudeWheelInputs.slice());
}

function hexFrames(frames) {
  return (frames || []).map((data) => Buffer.from(String(data), 'utf8').toString('hex')).join(' ');
}

test('alternate-buffer Claude: a wheel over the gutter/strip outside .xterm-screen emits no arrow keys', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error.message || error)));
  await openCTM(page);
  const command = fakeComposerClaudeNodePath();
  const sid = await createSession(page, command, [], { readyText: '===CLAUDE_ALTSCREEN_READY===' });

  // Put this browser xterm on the ALTERNATE buffer exactly as a Claude fullscreen session
  // does -- a direct `\x1b[?1049h` write, with `\x1b[?1000h` deliberately NOT enabled, so
  // the browser xterm's mouse protocol stays NONE and its alternate-scroll fallback is the
  // consumer under test. Assert the buffer landed before doing anything else.
  const shape = await page.evaluate((id) => new Promise((resolve) => {
    const term = window._ctmState.sessions.get(id).term;
    term.write('\x1b[?1049h', () => resolve({
      type: term.buffer.active.type,
      baseY: term.buffer.active.baseY,
      readerActive: window.TerminalHistoryViewport.isActive(id),
    }));
  }), sid);
  expect(shape.type).toBe('alternate');
  expect(shape.baseY).toBe(0);
  expect(shape.readerActive).toBe(false);

  // Meta check: prove the harness viewport actually exposes a gutter or a
  // bottom strip -- a point inside `.xterm` but outside `.xterm-screen`. Without at least one
  // such point the gesture below would land on the screen (CTM's router) and the spec would
  // be vacuous, so fail naming both rects.
  const geom = await page.evaluate((id) => {
    const xtermEl = document.querySelector(`#term-${id} .xterm`);
    const screenEl = document.querySelector(`#term-${id} .xterm-screen`);
    if (!xtermEl || !screenEl) throw new Error('missing .xterm / .xterm-screen');
    const x = xtermEl.getBoundingClientRect();
    const s = screenEl.getBoundingClientRect();
    return {
      xterm: { left: x.left, right: x.right, top: x.top, bottom: x.bottom },
      screen: { left: s.left, right: s.right, top: s.top, bottom: s.bottom },
    };
  }, sid);
  const gutterGapPx = geom.xterm.right - geom.screen.right;
  const stripGapPx = geom.xterm.bottom - geom.screen.bottom;
  const points = [];
  if (gutterGapPx >= MIN_GAP_PX) {
    points.push({ label: 'gutter', x: (geom.screen.right + geom.xterm.right) / 2, y: (geom.screen.top + geom.screen.bottom) / 2 });
  } else {
    testInfo.annotations.push({ type: 'gutter-absent', description: `right gutter ${gutterGapPx.toFixed(1)}px < ${MIN_GAP_PX}px; using the bottom strip` });
  }
  if (stripGapPx >= MIN_GAP_PX) {
    points.push({ label: 'strip', x: (geom.screen.left + geom.screen.right) / 2, y: (geom.screen.bottom + geom.xterm.bottom) / 2 });
  } else {
    testInfo.annotations.push({ type: 'strip-absent', description: `bottom strip ${stripGapPx.toFixed(1)}px < ${MIN_GAP_PX}px; using the right gutter` });
  }
  expect(
    points.length,
    `harness viewport exposes neither an outside-screen gutter nor an outside-screen strip: `
      + `xterm=${JSON.stringify(geom.xterm)} screen=${JSON.stringify(geom.screen)}`,
  ).toBeGreaterThan(0);

  for (const point of points) {
    const frames = await wheelAt(page, point);
    const arrows = frames.filter((data) => String(data).includes('\u001b[A') || String(data).includes('\u001b[B'));
    expect(
      frames,
      `${point.label} wheel input frames at ${JSON.stringify(point)}: got [${hexFrames(frames)}]`
        + (arrows.length ? ` -- arrow keys leaked: [${hexFrames(arrows)}]` : ''),
    ).toEqual([]);
  }

  expect(await page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.type, sid)).toBe('alternate');
  expect(pageErrors).toEqual([]);
});
