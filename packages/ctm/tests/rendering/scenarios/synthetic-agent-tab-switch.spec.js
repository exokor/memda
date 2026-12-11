'use strict';
// Provider-shaped byte streams through tab-switch restore. These tests replay synthetic
// Claude Code / Codex PTY bytes (fixtures/synthetic-cc/, fixtures/synthetic-codex/) instead
// of mock ANSI programs: the bugs here are caused by the real TUI control sequences,
// terminal queries, snapshot dimensions, and disposed-tab restore timing that those bytes
// reproduce.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  switchTab,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures');
const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

// The client's terminal write pipeline for this session has drained and painted, with no
// restore/snapshot apply still in flight. `window._ctmGetTerminalRenderState`
// (public/index.html:20100, runtime-15.js) is the pipeline's own read of that state, so this is
// the event a settle sleep stood in for -- with no deadline of its own.
async function waitForTerminalRenderQuiescent(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    const render = window._ctmGetTerminalRenderState?.(sid) || {};
    if (render.chunking || render.scheduled || render.queuedChars || render.pendingWriteCount) return false;
    return !render.snapshotPending && !render.interimPending;
  }, sessionId);
}

async function terminalStats(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions.get(sid);
    if (!s) return { missing: true };
    let nonBlank = 0;
    if (s.term) {
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).trim()) nonBlank++;
      }
    }
    return {
      active: window._ctmState.activeTab === sid,
      hasTerm: !!s.term,
      nonBlank,
      cachedLen: s._cachedSnapshot?.length || 0,
      cachedCols: s._cachedSnapshotCols || null,
      cachedRows: s._cachedSnapshotRows || null,
    };
  }, sessionId);
}

async function expectVisible(page, sessionId, expectedText) {
  await page.waitForFunction(({ sid, expected }) => {
    const s = window._ctmState?.sessions.get(sid);
    if (!s || !s.term) return false;
    const buf = s.term.buffer.active;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).includes(expected)) return true;
    }
    return false;
  }, { sid: sessionId, expected: expectedText });

  const stats = await terminalStats(page, sessionId);
  expect(stats.hasTerm).toBe(true);
  expect(stats.nonBlank).toBeGreaterThan(0);
}

test.describe('Provider-shaped agent byte streams across tab switching', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Claude Code tool-turn fixture stays visible and well-formed after cold tab restore', async ({ page }) => {
    test.setTimeout(90000);

    const claude = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=25000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: claude });
    await expectVisible(page, claude, '⎿');

    const filler = await createSession(page, 'node', ['-e',
      'process.stdout.write("===REAL_AGENT_FILLER===\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, '===REAL_AGENT_FILLER===', { sessionId: filler });

    for (let i = 0; i < 2; i++) {
      await switchTab(page, claude);
      await expectVisible(page, claude, '⎿');
      const text = await getTerminalText(page, claude);
      expect(text).not.toContain(String.fromCharCode(0x1b));
      for (const literal of ['?2026h', '?2026l', '?2004h', '?1004h']) {
        expect(text, `Claude escape fragment "${literal}" leaked after tab restore`).not.toContain(literal);
      }

      await switchTab(page, filler);
      await expectVisible(page, filler, '===REAL_AGENT_FILLER===');
      // The 500 ms settle this replaces stood in for the restores the two switches above kicked
      // off. Wait for BOTH write pipelines to drain and paint instead of a fixed span, so nothing
      // late can land in either buffer after the next switch-back (a barrier; the calling
      // test's own guard is the only bound).
      await waitForTerminalRenderQuiescent(page, claude);
      await waitForTerminalRenderQuiescent(page, filler);
    }
  });

  test('Codex terminal-query fixture remains consumed after tab restore', async ({ page }) => {
    test.setTimeout(60000);

    const codex = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-codex', 'dsr-query.bin'),
      '--keep-alive-ms=20000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: codex });

    const filler = await createSession(page, 'node', ['-e',
      'process.stdout.write("===CODEX_FILLER===\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, '===CODEX_FILLER===', { sessionId: filler });

    await switchTab(page, codex);
    await expectVisible(page, codex, '===FIXTURE_DONE===');

    const text = await getTerminalText(page, codex);
    expect(text).toContain('===FIXTURE_START===');
    expect(text).toContain('===FIXTURE_DONE===');
    for (const literal of ['?2004h', '>7u', '?1004h', '[6n', '?u', '[c', ']10;?']) {
      expect(text, `Codex query fragment "${literal}" leaked after tab restore`).not.toContain(literal);
    }
  });

  test('late real snapshot data is cached for an explicitly cold terminal', async ({ page }) => {
    test.setTimeout(60000);

    const target = await createSession(page, 'node', ['-e',
      'process.stdout.write("===CACHE_TARGET===\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, '===CACHE_TARGET===', { sessionId: target });

    const other = await createSession(page, 'node', ['-e',
      'process.stdout.write("===CACHE_OTHER===\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, '===CACHE_OTHER===', { sessionId: other });
    await switchTab(page, other);

    const realClaudeSnapshot = fs.readFileSync(
      path.join(FIXTURES_DIR, 'synthetic-cc', 'startup.ansi'),
      'utf8',
    );

    const cached = await page.evaluate(({ sid, data }) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) return { missing: true };
      s._cachedSnapshot = null;
      s._cachedSnapshotCols = null;
      s._cachedSnapshotRows = null;
      _getSessionSurfaceRuntime()?.markLive(sid, false);
      // Activation V2 (`_terminalActivationV2State`) was deleted.
      // Nothing replaces it here: the resume-state reducer (public/js/resume-state.js)
      // recomputes fresh from session signals on every call rather than storing mutable
      // activation state on the session, so there is no analogous field to reset — the
      // "explicitly cold terminal" fault is already fully expressed by the term dispose
      // + needsTerminal + markLive(false) below.
      if (s.term) {
        try { s.term.dispose(); } catch {}
        s.term = null;
        s.fitAddon = null;
        s.needsTerminal = true;
      }
      onSnapshot({ type: 'snapshot', id: sid, data, ptyCols: 120, ptyRows: 30 });
      return {
        hasTerm: !!s.term,
        cachedLen: s._cachedSnapshot?.length || 0,
        cachedCols: s._cachedSnapshotCols,
        cachedRows: s._cachedSnapshotRows,
      };
    }, { sid: target, data: realClaudeSnapshot });

    expect(cached.hasTerm).toBe(false);
    expect(cached.cachedLen).toBeGreaterThan(1000);
    expect(cached.cachedCols).toBe(120);
    expect(cached.cachedRows).toBe(30);
  });
});
