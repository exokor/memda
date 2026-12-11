// @ts-check
'use strict';

// Repro + regression guard for the split-from-bottom scroll strand on a full-screen
// TUI session (Claude "fullscreen rendering" under state-sync).
//
// Under state-sync the server reports the app's private modes via onTuiMode
// (s._tuiAltScreen / s._tuiAppMouse), but it renders frames into xterm's NORMAL
// buffer — which accumulates real local scrollback (baseY > 0). The wheel handler
// keyed wheel->PTF forwarding on `isAlt = buf.type==='alternate' || _tuiAltScreen`,
// so when the server flag was set it forwarded EVERY wheel (both directions) to the
// PTY. A user parked up in local scrollback (e.g. via the scrollbar) could then never
// wheel back DOWN to the bottom — the wheel was hijacked and the viewport never moved,
// while the "Jump to bottom" affordance (followMode=false) stayed visible. That is the
// "it says I can scroll down but I can't" bug.
//
// Fix: when the viewport is parked inside the normal buffer's local scrollback
// (buf.type!=='alternate' && viewportY < baseY), handle the wheel locally instead of
// forwarding, so the user can climb back down and re-enter follow mode at the bottom.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const { fakeAgentNodePath } = require('../helpers/fake-agent-node');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { openCTM, createSession, waitForTerminalOutput, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Every `expect.poll` below runs on the config's own expect.timeout (60000 ms,
// tests/rendering/playwright.config.js:28) instead of an inner 30 s deadline: a deadline is a
// hang guard, not a verdict, and the per-test budget already bounds the poll.

// Event-bound paint barrier: the browser has painted the frame the preceding action produced --
// the wave's double-rAF idiom (tests/rendering/helpers/terminal-helpers.js:71). It stands in for
// the fixed settle sleeps this file used to take after a wheel burst.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function fakeWheelClaudeNodePath(script) {
  const directory = fs.mkdtempSync(path.join(getServerInfo().dataDir, 'wheel-claude-'));
  const command = path.join(directory, 'ctm-fake-claude-node');
  // Provider options are script arguments; they must not become Node runtime options.
  fs.writeFileSync(command, `#!${process.execPath}\n`
    + 'process.stdout.write("__CLAUDE_FIXTURE_OPTION_NAMES__" + JSON.stringify(process.argv.slice(2).filter(arg => arg.startsWith("--")).map(arg => arg.split("=")[0])) + "\\r\\n");\n'
    + script, { mode: 0o755 });
  return command;
}

// A `codex`-named fixture: the browser classifies the tab as Codex from its command, the same way the
// server does, so the identity survives the sessions-list refreshes that replace a client-only `meta`
// mark. Built with the same shim for consistency: a codex-classified launch carries no plugin flag
// today, but the shim is a transparent pass-through when it does not have one to drop.
function fakeWheelCodexNodePath() {
  return fakeAgentNodePath(getServerInfo().dataDir, 'wheel-codex-', 'ctm-fake-codex-node');
}

function registerWheelCodexRollout(sessionId) {
  const info = getServerInfo();
  // The rollout must live under the real Codex layout (`.../.codex/sessions/...`). The ingest
  // catch-up loop re-derives a transcript_files row's provider from its PATH when it has no
  // provider-map entry -- `normalizeProvider('', filePath)` (lib/transcript-store/parts/
  // 01-ensure-transcript.js:61) -- and rewrites the row (lib/transcript-store/parts/
  // 06-mark-transcript.js:426). A file anywhere else is re-labelled 'claude', so the reader's
  // `_sourceRows(sessionId, 'codex')` (lib/transcript-history-window.js:34) finds nothing and the
  // endpoint answers state:'source-missing' -> failEntry exits the reader before isActive turns
  // true. The path-based provider classification is the product's shipped rule, so the fixture
  // adopts it: under `.codex/sessions/` the rewrite is a no-op and the row keeps provider 'codex'.
  // It is still found by ctm_session_id, so nothing else depends on the old flat location.
  const source = path.join(info.dataDir, '.codex', 'sessions', '2026', '10', '06', `wheel-codex-rollout-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const ts = (i) => new Date(Date.UTC(2026, 9, 6, 0, 0, 0) + i * 1000).toISOString();
  const lines = [{ timestamp: ts(0), type: 'session_meta', payload: { id: sessionId, cwd: '/tmp' } }];
  for (let t = 0; t < 40; t += 1) {
    const n = String(t).padStart(3, '0');
    lines.push({ timestamp: ts(lines.length), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `CODEX_WHEEL_PROMPT_${n} look at module ${t}` }] } });
    lines.push({ timestamp: ts(lines.length), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `CODEX_WHEEL_ANSWER_${n} inspected module ${t}` }] } });
  }
  fs.writeFileSync(source, lines.map((r) => JSON.stringify(r) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(resolveTableDbPath('transcript_files', path.join(info.dataDir, 'task-manager.db')), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'ok')`)
      .run(source, sessionId, sessionId, String(stat.dev), String(stat.ino), stat.size, stat.size);
  } finally { db.close(); }
}

function registerWheelTranscript(sessionId, prefix) {
  const info = getServerInfo();
  const source = path.join(info.dataDir, `wheel-history-${sessionId}.jsonl`);
  fs.writeFileSync(source, Array.from({ length: 48 }, (_, i) => JSON.stringify({
    type: i % 2 ? 'assistant' : 'user', sessionId, uuid: `${prefix}-${i}`,
    timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
    message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `${prefix}_${String(i).padStart(3, '0')} history content` }] },
  })).join('\n') + '\n');
  const stat = fs.statSync(source);
  const db = new Database(resolveTableDbPath('transcript_files', path.join(info.dataDir, 'task-manager.db')), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, 'ok')`)
      .run(source, sessionId, sessionId, String(stat.dev), String(stat.ino), stat.size);
  } finally { db.close(); }
}

async function waitForWheelTranscript(page, sid, prefix) {
  await expect.poll(() => page.evaluate(async ({ id, prefix }) => {
    const response = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=40&cols=80`, { credentials: 'same-origin' });
    const body = await response.json();
    return response.status === 200 && body.ok === true && Array.isArray(body.rows)
      && body.rows.some(row => typeof row === 'string' && row.includes(prefix));
  }, { id: sid, prefix })).toBe(true);
}

async function markLiveWheelIdentity(page, sid) {
  return page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    window.__wheelLiveIdentity = { term: s.term, root: s.term.element };
    return s.term.buffer.active.getLine(0)?.translateToString(true) || '';
  }, sid);
}

async function assertReaderLiveIdentity(page, sid, prefix) {
  await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);
  expect(await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    return s.term === window.__wheelLiveIdentity.term && s.term.element === window.__wheelLiveIdentity.root
      && s.term.element.isConnected && s.container.contains(s.term.element);
  }, sid)).toBe(true);
  await expect.poll(() => page.evaluate(({ id, prefix }) => {
    const buffer = window.TerminalHistoryViewport.get(id)?.term?.buffer?.active;
    if (!buffer) return false;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) || '').join('\n').includes(prefix);
  }, { id: sid, prefix })).toBe(true);
  // The continuous reader lives on the pane's native scroller. Its mounted
  // spacer is focusable and bubbles Escape to the scroller's key handler; the
  // retired overlay exists only for the separate legacy reader path.
  const reader = page.locator(`#term-${sid} .ctm-history-spacer[data-session-id="${sid}"]`);
  await expect(reader).toHaveCount(1);
  await reader.focus();
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
}

test('wheel-down while parked in local scrollback returns toward bottom (not forwarded to PTY)', async ({ page }) => {
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e', 'process.stdout.write("READY\\n"); setInterval(()=>{},1e9);']);
  await waitForTerminalOutput(page, 'READY');

  const setup = await page.evaluate(async (id) => {
    const s = window._ctmState.sessions.get(id);
    const term = s.term;

    // Build genuine local scrollback in the NORMAL buffer (baseY > 0), the way
    // state-sync frames accumulate rendered history.
    const lines = Array.from({ length: 400 }, (_, i) => `LN${i}`).join('\r\n') + '\r\n';
    await new Promise(resolve => term.write(lines, resolve));
    term.options.smoothScrollDuration = 0;

    // Server-authoritative full-screen-TUI flag (Claude fullscreen rendering), while
    // xterm stays on the normal buffer with scrollback.
    s._tuiAltScreen = true;
    s._tuiAppMouse = false;

    // Park the user UP inside local scrollback (as a scrollbar drag would). Disable
    // follow first so a pending flush/frame can't snap the viewport back to the bottom.
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    const baseY = term.buffer.active.baseY;
    term.scrollToLine(baseY - 50);
    // `scrollToLine` may schedule a paint; sample a stable viewport before
    // using it as the directional baseline for the real browser wheel below.
    let last = term.buffer.active.viewportY;
    for (let i = 0; i < 8; i++) {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const next = term.buffer.active.viewportY;
      if (next === last) break;
      last = next;
    }
    const buf = term.buffer.active;
    const viewportYParked = buf.viewportY;
    return {
      baseY,
      viewportYParked,
      hadScrollback: baseY > 0,
      wasParkedAbove: viewportYParked < baseY,
    };
  }, sid);

  // Preconditions: we actually built scrollback and parked above the bottom.
  expect(setup.hadScrollback).toBe(true);
  expect(setup.wasParkedAbove).toBe(true);

  // The bug: wheel-down was forwarded to the PTY and the viewport never moved.
  // The fix: wheel-down is handled locally — viewport moves DOWN toward the bottom,
  // and nothing is forwarded to the PTY.
  const forwarded = await wheelInput(page, sid, 120);
  expect(forwarded.join('')).toBe('');
  await expect.poll(() => page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.viewportY, sid))
    .toBeGreaterThan(setup.viewportYParked);
  const viewportYAfter = await page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.viewportY, sid);
  expect(viewportYAfter).toBeLessThan(setup.baseY);
});

test('Claude alt view without mouse reporting never turns wheel-down into composer arrows', async ({ page }) => {
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e', INPUT_ECHO]);
  await waitForTerminalOutput(page, 'WHEEL_READY');
  await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
    s.agentType = 'claude'; s.cmd = '/opt/homebrew/bin/claude';
    s._tuiAltScreen = true; s._tuiAppMouse = false;
  }, sid);
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
  const echoCountBeforeWheel = await page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) || '')
      .filter(line => line.includes('__PTY_INPUT_HEX__')).length;
  }, sid);
  const forwarded = await wheelInput(page, sid, 120);
  // An alt-view flag without mouse support does not authorize synthetic
  // ESC[B composer navigation. Mouse-capable views have a separate control below.
  expect(forwarded.join('')).toBe('');
  const echoCountAfterWheel = await page.evaluate(id => {
    const b = window._ctmState.sessions.get(id).term.buffer.active;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) || '')
      .filter(line => line.includes('__PTY_INPUT_HEX__')).length;
  }, sid);
  expect(echoCountAfterWheel).toBe(echoCountBeforeWheel);
});

test('cold-bootstrap Claude alternate buffer without mouse: wheel-up mounts no overlay and never blanks the pane', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e', [
    'process.stdout.write("NORMAL_HISTORY_SEED\\r\\n".repeat(80));',
    'process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[HALT_BOOTSTRAP_READY\\r\\n");',
    'if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.resume();',
    'process.stdin.on("data",d=>process.stdout.write("__PTY_INPUT_HEX__"+Buffer.from(d).toString("hex")+"\\r\\n"));',
    'setInterval(()=>{},1e9);',
  ].join('')]);
  await waitForTerminalOutput(page, 'ALT_BOOTSTRAP_READY', { sessionId: sid });
  await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
    s.agentType = 'claude'; s.cmd = 'claude';
  }, sid);

  // A real reload exercises terminal-bootstrap's base projection; the alternate mode
  // comes from PTY output, not a local `term.write` or a stubbed wheel handler.
  await page.reload();
  await expect.poll(() => page.evaluate(id => {
    const s = window._ctmState.sessions.get(id); const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  // Reload reconstructs the session from the server's Node fixture; classify the
  // browser route after that lifecycle boundary rather than assuming client metadata survives.
  await page.evaluate(id => { const s = window._ctmState.sessions.get(id); s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' }; s.agentType = 'claude'; s.cmd = 'claude'; }, sid);

  const row0Before = await page.evaluate(id => {
    const term = window._ctmState.sessions.get(id).term;
    return term.buffer.active.getLine(0)?.translateToString(true) || '';
  }, sid);

  // Rule 2: an alternate buffer always forwards wheel input -- no overlay, no history
  // route, regardless of mouse support. Five wheel-up events, matching the old repro's
  // gesture shape, must not mount anything or touch the alternate pane's content.
  for (let i = 0; i < 5; i++) {
    await wheelInput(page, sid, -120);
  }

  expect(await page.evaluate(() => document.querySelector('.ctm-history-v2-overlay'))).toBeNull();
  expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
  const row0After = await page.evaluate(id => {
    const term = window._ctmState.sessions.get(id).term;
    return term.buffer.active.getLine(0)?.translateToString(true) || '';
  }, sid);
  expect(row0After).toBe(row0Before);
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.type, sid)).toBe('alternate');

  // The pane must still be live: a typed byte afterwards reaches the PTY.
  await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
});

test('cold-bootstrap Codex alternate buffer without mouse: wheel-up opens the reader with no bytes sent, wheel-down toasts once', async ({ page }) => {
  // Codex owns its
  // transcript in-app and has no local scrollback on the alt screen, so an unproven mouse must not
  // strand it. The reader sends no mouse report, so a wheel-UP opens it with nothing forwarded.
  test.setTimeout(90_000);
  await openCTM(page);
  const sid = await createSession(page, fakeWheelCodexNodePath(), ['-e', [
    'process.stdout.write("NORMAL_HISTORY_SEED\\r\\n".repeat(80));',
    'process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[HCODEX_ALT_READY\\r\\n");',
    'if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.resume();',
    'process.stdin.on("data",d=>process.stdout.write("__PTY_INPUT_HEX__"+Buffer.from(d).toString("hex")+"\\r\\n"));',
    'setInterval(()=>{},1e9);',
  ].join('')]);
  await waitForTerminalOutput(page, 'CODEX_ALT_READY', { sessionId: sid });
  registerWheelCodexRollout(sid);
  await page.reload();
  await expect.poll(() => page.evaluate(id => {
    const s = window._ctmState.sessions.get(id); const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  expect(await page.evaluate(id => _isClientCodexSession(window._ctmState.sessions.get(id)), sid)).toBe(true);

  const screen = page.locator(`#term-${sid} .xterm-screen`);
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__wheelForwarded = [];
    const send = ws.send.bind(ws);
    window.__wheelOriginalSend = ws.send;
    ws.send = payload => {
      try { const message = JSON.parse(payload); if (message.type === 'input') window.__wheelForwarded.push(message.data); } catch { /* expected: non-JSON websocket payload */ }
      return send(payload);
    };
  });
  const toastCount = () => page.locator('#toast-container .toast-msg', { hasText: 'Scrolling is off until this app reports its mouse mode' }).count();
  const readerCount = () => page.locator(`#term-${sid} .ctm-history-spacer[data-session-id="${sid}"]`).count();
  try {
    // ONE wheel-up: the reader opens, nothing reaches the PTY, no refusal toast.
    await page.mouse.wheel(0, -120);
    await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);
    expect(await page.evaluate(() => window.__wheelForwarded)).toEqual([]);
    expect(await toastCount()).toBe(0);

    // Close the reader, then ONE wheel-down: still refused (mouse unknown), nothing forwarded, toast once.
    await page.locator(`#term-${sid} .ctm-history-spacer[data-session-id="${sid}"]`).focus();
    await page.keyboard.press('Escape');
    await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 120);
    await expect.poll(toastCount).toBe(1);
    expect(await page.evaluate(() => window.__wheelForwarded)).toEqual([]);

    // Abuse: 50 wheel-up events in ~200 ms mount exactly one reader and forward nothing.
    await page.evaluate(id => { window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt = 0; }, sid);
    for (let i = 0; i < 50; i++) await page.mouse.wheel(0, -120);
    await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);
    // A reader mount is a DOM/paint event: two frames is what orders any further mount from the
    // same 50-event burst before these counts are read, instead of a 300 ms margin.
    await waitForPaint(page);
    expect(await readerCount()).toBe(1);
    expect(await page.evaluate(() => window.__wheelForwarded)).toEqual([]);
  } finally {
    await page.evaluate(() => {
      if (window.__wheelOriginalSend) window._ctmState.ws.send = window.__wheelOriginalSend;
      delete window.__wheelOriginalSend;
    });
  }
});

test('cold-bootstrap alternate Claude wheel-up enters the continuous reader without replacing the live terminal', async ({ page }) => {
  test.setTimeout(60_000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error.message || error)));
  await openCTM(page);
  // The fake fullscreen app negotiates mouse tracking the way a real one does: DECSET ?1000
  // (click tracking) + ?1006 (SGR encoding) written to the PTY. Those bytes are STRIPPED from the
  // browser fan-out (never un-stripped) but reach the headless MIRROR unstripped, which is
  // what mints `frame.surface.mouse`. It then echoes every byte it receives, so the
  // forwarded report is proven at the PTY, not merely on the websocket.
  const command = fakeWheelClaudeNodePath([
    'process.stdout.write("NORMAL_FILE_SEED\\r\\n".repeat(80));',
    'process.stdout.write("\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[2J\\x1b[HALT_FILE_READY\\r\\n");',
    'if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on("data",d=>process.stdout.write("ALT_INPUT_"+Buffer.from(d).toString("hex")+"\\r\\n"));setInterval(()=>{},1e9);',
  ].join(''));
  const sid = await createSession(page, command, []);
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).meta.cmd, sid)).toBe(command);
  await waitForTerminalOutput(page, 'ALT_FILE_READY', { sessionId: sid });
  // Register the canonical v2 file lookup as well as the agent mapping: the
  // shipped continuous reader actually reads this transcript, unlike the retired route.
  registerWheelTranscript(sid, 'ALT_FILE_HISTORY');

  await page.reload();
  // The client xterm's OWN mouse protocol stays NONE -- the enables never reach the browser. The
  // mouse mode arrives out-of-band instead, which is exactly what this test proves.
  await expect.poll(() => page.evaluate(id => {
    const s = window._ctmState.sessions.get(id); const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  // This is classifier configuration only; the TUI mode itself came through the PTY and cold bootstrap.
  await page.evaluate(id => { const s = window._ctmState.sessions.get(id); s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' }; s.agentType = 'claude'; s.cmd = 'claude'; }, sid);

  // The client's belief resolves to a PROVEN mouse with the app's own SGR encoding, from the
  // frame surface or (pre-frame) the tui-mode fast path -- never from this xterm.
  const belief = await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    return window.StateSyncClient.terminalMouseState({
      frameMouse: s._mouse, tuiAppMouse: s._tuiAppMouse, tuiMouseEnc: s._tuiMouseEnc,
      xtermProtocol: s.term._core?.coreMouseService?.activeProtocol,
      xtermEncoding: s.term._core?.coreMouseService?.activeEncoding,
    });
  }, sid);
  expect(belief.active).toBe(true);
  expect(belief.mouse.encoding).toBe('sgr');
  expect(['frame', 'tui-mode']).toContain(belief.source);
  await waitForWheelTranscript(page, sid, 'ALT_FILE_HISTORY');
  const before = await markLiveWheelIdentity(page, sid);

  // The first UP tick selects the continuous reader, not a PTY report.
  const forwarded = await wheelInput(page, sid, -120);
  expect(forwarded.join('')).toBe('');
  expect(forwarded.join('')).not.toContain('\u001b[A');
  expect(forwarded.join('')).not.toContain('\u001b[B');
  await assertReaderLiveIdentity(page, sid, 'ALT_FILE_HISTORY');
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.getLine(0)?.translateToString(true) || '', sid)).toBe(before);
  expect(await page.evaluate(() => document.querySelector('.ctm-history-v2-overlay'))).toBeNull();
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).term.buffer.active.type, sid)).toBe('alternate');
  const down = (await wheelInput(page, sid, 120)).join('');
  expect(down).toMatch(/^(?:\u001b\[<65;\d+;\d+M)+$/);
  await waitForTerminalOutput(page, 'ALT_INPUT_1b5b3c3635', { sessionId: sid });

  // The pane must still be live: a typed byte afterwards reaches the PTY.
  await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, 'ALT_INPUT_7a', { sessionId: sid });
  expect(pageErrors).toEqual([]);
});

const INPUT_ECHO = [
  'process.stdout.write("WHEEL_READY\\n");',
  'if (process.stdin.isTTY) process.stdin.setRawMode(true); process.stdin.resume();',
  'process.stdin.on("data", data => process.stdout.write("__PTY_INPUT_HEX__" + Buffer.from(data).toString("hex") + "\\n"));',
  'setInterval(() => {}, 1e9);',
].join(' ');

async function wheelInput(page, sid, deltaY) {
  const screen = page.locator(`#term-${sid} .xterm-screen`);
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__wheelForwarded = [];
    const send = ws.send.bind(ws);
    window.__wheelOriginalSend = ws.send;
    ws.send = payload => {
      try { const message = JSON.parse(payload); if (message.type === 'input') window.__wheelForwarded.push(message.data); } catch { /* expected: non-JSON websocket payload */ }
      return send(payload);
    };
  });
  // A physical browser wheel is important here: dispatchEvent alone does not
  // prove the xterm screen listener and browser wheel routing agree.
  try {
    await page.mouse.wheel(0, deltaY);
    // The wheel handler's forward/no-forward decision is what this returns; the frame barrier
    // orders any rAF-coalesced handling of the event before the read, instead of a 150 ms
    // margin.
    await waitForPaint(page);
    return await page.evaluate(() => window.__wheelForwarded);
  } finally {
    await page.evaluate(() => {
      if (window.__wheelOriginalSend) window._ctmState.ws.send = window.__wheelOriginalSend;
      delete window.__wheelOriginalSend;
    });
  }
}

test('generic no-mouse alt pager: wheel sends nothing and the mouse_mode_unknown toast shows once per 10 s', async ({ page }) => {
  // ACCEPTED REGRESSION: this
  // pager used to "scroll" because CTM synthesised ESC[B from the wheel. That was never correct --
  // it leaked a keystroke into whatever the app had focused -- so the arrow arm is DELETED and
  // an app with no proven mouse mode gets NOTHING. Silence would be its own bug, so the
  // refusal is named to the user, on the shared 10 s toast-rearm cadence.
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e', INPUT_ECHO]);
  await waitForTerminalOutput(page, 'WHEEL_READY');
  await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s._tuiAltScreen = true;
    s._tuiAppMouse = false;      // tui-mode's definite "this app did not ask for the mouse"
    s._mouse = null;             // and no frame has proven otherwise
    s._wheelMouseModeUnknownToastAt = 0;
  }, sid);

  // Positive control: this fixture's raw PTY path is live, so a quiet/failing
  // wheel assertion cannot pass merely because session input is held.
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });

  const forwarded = await wheelInput(page, sid, 120);
  expect(forwarded.join('')).toBe('');
  // Specifically: no arrow key, which is what this test used to REQUIRE.
  expect(forwarded.join('')).not.toContain('\u001b[B');
  expect(forwarded.join('')).not.toContain('\u001b[A');

  // The refusal is visible, and stamped so it can re-arm.
  await expect(page.locator('#toast-container .toast-msg'))
    .toContainText('Scrolling is off until this app reports its mouse mode. Use PgUp/PgDn or Ctrl+o in Claude.');
  const firstStampAt = await page.evaluate(id =>
    window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt, sid);
  expect(firstStampAt).toBeGreaterThan(0);

  // Once per 10 s per session: more wheeling inside the window does not re-toast.
  await wheelInput(page, sid, 120);
  await wheelInput(page, sid, 120);
  expect(await page.evaluate(id =>
    window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt, sid)).toBe(firstStampAt);

  // After the rearm window has elapsed it toasts again rather than going silent on a persisting
  // refusal (the rearm rule this reuses). Age the stamp instead of waiting 10 s of wall clock.
  await page.evaluate(id => {
    window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt = Date.now() - 10_001;
  }, sid);
  await wheelInput(page, sid, 120);
  expect(await page.evaluate(id =>
    window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt, sid)).toBeGreaterThan(firstStampAt);
});

test('Claude alt view with SGR mouse reporting still forwards wheel-down as a mouse report', async ({ page }) => {
  // Mouse mode is proven by the SERVER, from the headless mirror's own parsed
  // modes, and travels on `frame.surface.mouse`. It can no longer be faked with a client-side
  // `term.write('\x1b[?1000h')` -- the enables are stripped from the browser fan-out, so the
  // browser xterm's own protocol stays NONE for every real session, and a frame that proves
  // `tracking: 'none'` is a definite NO that must not be overridden by a client-side fiction (the
  // first-DEFINED mode). So this fixture negotiates mouse tracking where a real app does: on the PTY.
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e',
    'process.stdout.write("\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h");' + INPUT_ECHO]);
  await waitForTerminalOutput(page, 'WHEEL_READY');
  const setup = await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
    s.agentType = 'claude'; s.cmd = 'claude';
    return window.StateSyncClient.terminalMouseState({
      frameMouse: s._mouse, tuiAppMouse: s._tuiAppMouse, tuiMouseEnc: s._tuiMouseEnc,
      xtermProtocol: s.term._core?.coreMouseService?.activeProtocol,
      xtermEncoding: s.term._core?.coreMouseService?.activeEncoding,
    });
  }, sid);
  expect(setup.active).toBe(true);
  expect(setup.mouse.encoding).toBe('sgr');

  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
  const forwarded = await wheelInput(page, sid, 120);
  expect(forwarded.some(data => /^(?:\u001b\[<65;\d+;\d+M)+$/.test(data))).toBe(true);
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__1b5b3c3635', { sessionId: sid });
});

// Proven on the harness
// rather than a hand-driven /ctm-dev instance: a fake fullscreen app that enables mouse tracking and
// echoes every byte it receives. Downward reports scale with the actual CSS row height;
// upward ticks enter the shipped continuous reader. Neither path synthesizes arrows.
test('fullscreen downward reports scale by CSS rows; upward ticks enter the same live reader without arrows', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);
  // Reload puts this real mouse-negotiating fixture on a genuine alternate buffer.
  const command = fakeWheelClaudeNodePath([
    'process.stdout.write("AC3A_SEED\\r\\n".repeat(80));',
    'process.stdout.write("\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[2J\\x1b[HAC3A_READY\\r\\n");',
    'if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.resume();',
    'process.stdin.on("data",d=>process.stdout.write("__PTY_INPUT_HEX__"+Buffer.from(d).toString("hex")+"\\r\\n"));',
    'setInterval(()=>{},1e9);',
  ].join(''));
  const sid = await createSession(page, command, []);
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).meta.cmd, sid)).toBe(command);
  await waitForTerminalOutput(page, 'AC3A_READY', { sessionId: sid });
  await page.reload();
  await expect.poll(() => page.evaluate(id => {
    const b = window._ctmState.sessions.get(id)?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0 });
  await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
    s.agentType = 'claude'; s.cmd = 'claude';
  }, sid);
  // Positive control: the fixture's PTY input path is live after the reload.
  await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
  registerWheelTranscript(sid, 'AC3A_HISTORY');
  await waitForWheelTranscript(page, sid, 'AC3A_HISTORY');
  await markLiveWheelIdentity(page, sid);
  const rowHeight = await page.evaluate(id => window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell.height, sid);
  expect(rowHeight).toBeGreaterThan(0);

  // Actual CSS geometry and the production converter own report counts, not 40px.
  const perEvent = [];
  for (let i = 0; i < 8; i++) {
    const up = i % 2 === 1;
    const delta = (up ? -2 : 2) * rowHeight;
    expect(await page.evaluate(id => window._ctmState.sessions.get(id).writer._wheelCarry || 0, sid)).toBe(0);
    const data = (await wheelInput(page, sid, delta)).join('');
    perEvent.push(data);
    if (up) {
      expect(data).toBe('');
      await assertReaderLiveIdentity(page, sid, 'AC3A_HISTORY');
    } else {
      expect(data).toMatch(/^(?:\u001b\[<65;\d+;\d+M)+$/);
      expect((data.match(/\u001b\[<65;\d+;\d+M/g) || []).length).toBe(2);
    }
    expect(await page.evaluate(id => window._ctmState.sessions.get(id).writer._wheelCarry || 0, sid)).toBe(0);
  }
  const all = perEvent.join('');
  expect(all).not.toContain('\u001b[A');
  expect(all).not.toContain('\u001b[B');
  // Downward reports still reach the real PTY; reader-UP sends no bytes.
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__1b5b3c3635', { sessionId: sid });
  expect(await page.evaluate(() => document.querySelector('.ctm-history-v2-overlay'))).toBeNull();
  expect(await page.evaluate(() => document.querySelector('.ctm-history-overlay'))).toBeNull();
  expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
  // And no "mouse mode unknown" refusal ever fired: the mouse was proven the whole time.
  expect(await page.evaluate(id =>
    Number(window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt || 0), sid)).toBe(0);
});

// Keep the live state-sync shape distinct from a reload's genuine alternate
// buffer: server-alt and proven mouse over normal/baseY0 still enter the reader.
// Claude's composed seed is retired; a reload would stop testing this shape.
test('live shape: normal-buffer server-alt with proven mouse enters the live reader, never a retired composed seed', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);
  // Mouse tracking negotiated on the PTY (?1000h + ?1006h) so the headless mirror mints
  // surface.mouse -- and deliberately NO ?1049h, so the client xterm stays on the normal buffer.
  const command = fakeWheelClaudeNodePath('process.stdout.write("\\x1b[?1000h\\x1b[?1006h");' + INPUT_ECHO);
  const sid = await createSession(page, command, []);
  expect(await page.evaluate(id => window._ctmState.sessions.get(id).meta.cmd, sid)).toBe(command);
  await waitForTerminalOutput(page, 'WHEEL_READY');
  const shape = await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
    s.agentType = 'claude'; s.cmd = 'claude';
    s._tuiAltScreen = true;                 // server-authoritative alternate surface
    s.writer._deadWheelSnapshotRequestedAt = 0;
    const b = s.term.buffer.active;
    return {
      bufferType: b.type,
      baseY: b.baseY,
      belief: window.StateSyncClient.terminalMouseState({
        frameMouse: s._mouse, tuiAppMouse: s._tuiAppMouse, tuiMouseEnc: s._tuiMouseEnc,
        xtermProtocol: s.term._core?.coreMouseService?.activeProtocol,
        xtermEncoding: s.term._core?.coreMouseService?.activeEncoding,
      }),
    };
  }, sid);
  // The whole point of this test is this exact shape. Assert it, do not assume it.
  expect(shape.bufferType).toBe('normal');
  expect(shape.baseY).toBe(0);
  expect(shape.belief.active).toBe(true);
  expect(shape.belief.mouse.encoding).toBe('sgr');

  // Positive control: the fixture's PTY input path is live.
  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
  registerWheelTranscript(sid, 'LIVE_MOUSE_HISTORY');
  await waitForWheelTranscript(page, sid, 'LIVE_MOUSE_HISTORY');
  await markLiveWheelIdentity(page, sid);

  // This Claude composed seed is retired. A proven mouse/alt UP tick enters the
  // continuous reader without forwarding, then Escape returns to the same live pane.
  const up = (await wheelInput(page, sid, -40)).join('');
  expect(up).toBe('');
  expect(await page.evaluate(id =>
    Number(window._ctmState.sessions.get(id).writer._deadWheelSnapshotRequestedAt || 0), sid)).toBe(0);
  await assertReaderLiveIdentity(page, sid, 'LIVE_MOUSE_HISTORY');
  // Once returned to live, DOWN is still the app's: scaled SGR reports, no arrows.
  const down = (await wheelInput(page, sid, 40)).join('');
  expect(down).toMatch(/^(?:\u001b\[<65;\d+;\d+M)+$/);
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__1b5b3c3635', { sessionId: sid });

  expect(up + down).not.toContain('\u001b[A');
  expect(up + down).not.toContain('\u001b[B');
  // Escape retired the continuous reader; the old V2 overlay remains absent.
  expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
  expect(await page.evaluate(() => document.querySelector('.ctm-history-v2-overlay'))).toBeNull();
  expect(await page.evaluate(id =>
    Number(window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt || 0), sid)).toBe(0);
});

test('live shape, unknown mouse: both wheel directions refuse without a composed seed, arrows or reader', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);
  // Same shape, no mouse negotiation at all: the app never asked for the mouse.
  const sid = await createSession(page, 'node', ['-e', INPUT_ECHO]);
  await waitForTerminalOutput(page, 'WHEEL_READY');
  const shape = await page.evaluate(id => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
    s.agentType = 'claude'; s.cmd = 'claude';
    s._tuiAltScreen = true;
    s.writer._deadWheelSnapshotRequestedAt = 0;
    s._wheelMouseModeUnknownToastAt = 0;
    const b = s.term.buffer.active;
    return { bufferType: b.type, baseY: b.baseY };
  }, sid);
  expect(shape.bufferType).toBe('normal');
  expect(shape.baseY).toBe(0);

  await page.keyboard.type('z');
  await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });

  // No mouse proof authorizes neither reports nor reader entry; Claude has no
  // composed seed to request. Both directions name the same fail-closed refusal.
  const up = (await wheelInput(page, sid, -40)).join('');
  expect(up).toBe('');
  expect(await page.evaluate(id =>
    Number(window._ctmState.sessions.get(id).writer._deadWheelSnapshotRequestedAt || 0), sid)).toBe(0);
  // Wheel DOWN is the app's, and the app never proved a mouse mode: nothing is sent, no arrow key
  // and the refusal is named to the user rather than dropped in silence.
  const down = (await wheelInput(page, sid, 40)).join('');
  expect(down).toBe('');
  expect(up + down).not.toContain('\u001b[A');
  expect(up + down).not.toContain('\u001b[B');
  await expect(page.locator('#toast-container .toast-msg'))
    .toContainText('Scrolling is off until this app reports its mouse mode. Use PgUp/PgDn or Ctrl+o in Claude.');
  // ...and it is a REFUSAL, not a redirect: no overlay.
  expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
  expect(await page.evaluate(() => document.querySelector('.ctm-history-v2-overlay'))).toBeNull();
});
