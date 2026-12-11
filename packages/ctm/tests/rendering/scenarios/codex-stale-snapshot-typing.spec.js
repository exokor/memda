'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Codex stale snapshot while typing', () => {
  const diagnosticContexts = new WeakMap();
  const INITIAL_MARKERS = [
    'ctm-render-test drove the browser keyboard path',
    'gpt-5.5 xhigh fast',
  ];

  function summarizeFrame(direction, payload, context) {
    let text = null;
    let bytes = 0;
    if (typeof payload === 'string') {
      text = payload;
      bytes = Buffer.byteLength(payload, 'utf8');
    } else if (Buffer.isBuffer(payload)) {
      bytes = payload.length;
      text = payload.toString('utf8');
    } else if (payload instanceof ArrayBuffer) {
      bytes = payload.byteLength;
      text = Buffer.from(payload).toString('utf8');
    }

    const summary = { direction, order: ++context.frameOrder, type: 'non-json', dataBytes: bytes };
    if (text === null) return summary;
    let frame;
    try { frame = JSON.parse(text); } catch { return summary; }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return summary;

    summary.type = typeof frame.type === 'string' && /^[a-z0-9_-]{1,64}$/i.test(frame.type)
      ? frame.type : 'unknown';
    const frameSessionId = typeof frame.id === 'string' ? frame.id
      : (typeof frame.sessionId === 'string' ? frame.sessionId : null);
    const isSyntheticUuid = typeof frameSessionId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(frameSessionId);
    if (direction === 'sent' && frame.type === 'create' && isSyntheticUuid) {
      context.sessionId = frameSessionId;
    }
    if (context.sessionId && frameSessionId === context.sessionId) summary.sessionId = frameSessionId;
    if (Number.isFinite(frame.seq)) summary.seq = frame.seq;
    if (Number.isFinite(frame.snapshotRequestId) || (typeof frame.snapshotRequestId === 'string'
      && /^[a-z0-9_-]{1,64}$/i.test(frame.snapshotRequestId))) {
      summary.snapshotRequestId = frame.snapshotRequestId;
    }
    if (typeof frame.stale === 'boolean') summary.stale = frame.stale;
    if (typeof frame.data === 'string') {
      summary.dataBytes = Buffer.byteLength(frame.data, 'utf8');
      summary.dataChars = frame.data.length;
      for (const [index, marker] of INITIAL_MARKERS.entries()) {
        summary[`initialMarker${index + 1}`] = frame.data.includes(marker);
      }
    }
    return summary;
  }

  async function writeFailureDiagnostics(page, testInfo, context) {
    let pageState;
    try {
      pageState = await page.evaluate((sessionId) => {
        const state = window._ctmState;
        if (!state) return { statePresent: false };
        const sessions = state.sessions instanceof Map ? state.sessions : new Map();
        const s = sessionId ? sessions.get(sessionId) : null;
        const writer = s && s.writer;
        const buffer = s && s.term && s.term.buffer && s.term.buffer.active;
        const boolOrNull = value => typeof value === 'boolean' ? value : null;
        const numberOrNull = value => Number.isFinite(value) ? value : null;
        const bufferHasMarker = marker => {
          if (!buffer || typeof buffer.getLine !== 'function') return null;
          for (let index = 0; index < buffer.length; index += 1) {
            const line = buffer.getLine(index);
            if (line && line.translateToString(true).includes(marker)) return true;
          }
          return false;
        };
        return {
          statePresent: true,
          activeTabPresent: typeof state.activeTab === 'string' && state.activeTab.length > 0,
          activeTabMatchesTarget: sessionId ? state.activeTab === sessionId : null,
          wsReadyState: Number.isFinite(state.ws?.readyState) ? state.ws.readyState : null,
          socketGeneration: numberOrNull(state._socketGeneration),
          targetSessionId: typeof sessionId === 'string' ? sessionId : null,
          sessionExists: !!s,
          sessionFlags: s ? {
            exited: boolOrNull(s._exited),
            needsAttach: boolOrNull(s.needsAttach),
            terminalBootstrapPending: boolOrNull(s._terminalBootstrapPending),
            terminalBootstrapSocketGeneration: numberOrNull(s._terminalBootstrapSocketGeneration),
            terminalBootstrapRequestSocketGeneration: numberOrNull(s._terminalBootstrapRequestSocketGeneration),
            snapshotRequestedAtPresent: Number.isFinite(s._snapshotRequestedAt),
            snapshotRequestSeq: numberOrNull(s._snapshotRequestSeq),
            snapshotRequestStateSyncSeq: numberOrNull(s._snapshotRequestStateSyncSeq),
            terminalRestoreRequestSeq: numberOrNull(s._terminalRestoreRequestSeq),
            contentAppliedSeq: numberOrNull(s._contentAppliedSeq),
            stateSyncLastRenderedSeq: numberOrNull(s._stateSyncLastRenderedSeq),
            rawTerminalInputEnabled: boolOrNull(s._terminalInputOwnership?.rawTerminalInputEnabled),
          } : null,
          writer: writer ? {
            queueLength: typeof writer.queue === 'string' ? writer.queue.length
              : (Array.isArray(writer.queue) ? writer.queue.length : null),
            writeGeneration: numberOrNull(writer._writeGeneration),
            snapshotGen: numberOrNull(writer._snapshotGen),
            chunking: boolOrNull(writer._chunking),
            scheduled: boolOrNull(writer.scheduled),
          } : null,
          terminal: s?.term ? {
            cols: Number.isFinite(s.term.cols) ? s.term.cols : null,
            rows: Number.isFinite(s.term.rows) ? s.term.rows : null,
            bufferLength: Number.isFinite(buffer?.length) ? buffer.length : null,
            baseY: Number.isFinite(buffer?.baseY) ? buffer.baseY : null,
            viewportY: Number.isFinite(buffer?.viewportY) ? buffer.viewportY : null,
            initialMarker1: bufferHasMarker('ctm-render-test drove the browser keyboard path'),
            initialMarker2: bufferHasMarker('gpt-5.5 xhigh fast'),
          } : null,
        };
      }, context.sessionId);
    } catch {
      // The page may already be closed after a fixture or wait failure.
      pageState = { stateCapture: 'unavailable' };
    }
    const artifact = {
      capturedAt: new Date().toISOString(),
      failure: true,
      pageState,
      websocketFrames: context.frames.slice(-80),
      websocketFrameCount: context.frameCount,
      websocketFramesDropped: Math.max(0, context.frameCount - context.frames.length),
    };
    try {
      fs.writeFileSync(testInfo.outputPath('codex-stale-snapshot-diagnostics.json'), JSON.stringify(artifact, null, 2));
    } catch {
      // Worker output can be unavailable during teardown; preserve the primary test failure.
    }
  }

  test.beforeEach(async ({ page }, testInfo) => {
    const context = { sessionId: null, frames: [], frameCount: 0, frameOrder: 0 };
    diagnosticContexts.set(testInfo, context);
    page.on('websocket', (socket) => {
      socket.on('framesent', (event) => {
        context.frameCount += 1;
        context.frames.push(summarizeFrame('sent', event.payload, context));
        if (context.frames.length > 80) context.frames.shift();
      });
      socket.on('framereceived', (event) => {
        context.frameCount += 1;
        context.frames.push(summarizeFrame('received', event.payload, context));
        if (context.frames.length > 80) context.frames.shift();
      });
    });
    await openCTM(page);
  });

  test('delayed restore snapshot does not reset an active Codex input line', async ({ page }, testInfo) => {
    test.setTimeout(45000);
    const diagnosticContext = diagnosticContexts.get(testInfo);

    const runner = path.join(os.tmpdir(), `ctm-codex-stale-snapshot-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
process.stdout.write('What changed:\\r\\n\\r\\n');
for (let i = 1; i <= 18; i += 1) {
  process.stdout.write('- Codex real output line ' + i + ': this mimics a completed agent answer.\\r\\n');
}
process.stdout.write('\\r\\nValidated:\\r\\n');
process.stdout.write('- ctm-render-test drove the browser keyboard path.\\r\\n');
process.stdout.write('⚠ MCP client for \\'memda\\' failed to start: stale startup warning.\\r\\n');
process.stdout.write('⚠ The slack MCP server is not logged in. Run \\'codex mcp login slack\\'.\\r\\n');
process.stdout.write('› ');
process.stdout.write('\\r\\ngpt-5.5 xhigh fast · ~/ws/project\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nAssistant follow-up received: ' + input + '\\r\\n› ');
      input = '';
    } else if (ch === '\\u007f') {
      input = input.slice(0, -1);
      process.stdout.write('\\b \\b');
    } else if (ch >= ' ') {
      input += ch;
      process.stdout.write(ch);
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24 });
      diagnosticContext.sessionId = sid;
      await waitForTerminalOutput(page, 'ctm-render-test drove the browser keyboard path', {
        sessionId: sid,
      });
      await waitForTerminalOutput(page, 'gpt-5.5 xhigh fast', { sessionId: sid });

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = {
          ...(s.meta || {}),
          cmd: 'codex exec mock',
          agentType: 'codex',
          label: 'codex stale snapshot repro',
        };
        if (typeof focusTerminalIfSafe === 'function') focusTerminalIfSafe(sessionId, { force: true });
        s._snapshotPending = Date.now() - 1000;
        s._snapshotRequestedAt = Date.now() - 1000;
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 30, y: 30 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.keyboard.type('$publish', { delay: 25 });
      await expect.poll(async () => {
        const text = await getTerminalText(page, sid);
        return text.includes('$publish');
      }).toBe(true);

      const before = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        return {
          text: Array.from({ length: buf.length }, (_, i) => {
            const line = buf.getLine(i);
            return line ? line.translateToString(true) : '';
          }).join('\n'),
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          cursorY: buf.cursorY,
        };
      }, sid);

      // Every "this restore frame was refused" stamp onSnapshot() can set (public/index.html:22341-22583).
      // None of them is read by production control flow -- they are write-only decision records -- so
      // zeroing them to observe THIS frame's decision cannot change behaviour.
      const SKIP_STAMPS = [
        '_inPlaceSnapshotSkippedAt',
        '_snapshotSkippedForActiveInputAt',
        '_snapshotSkippedForHotActivationAt',
        '_snapshotSkippedByRenderControllerAt',
        '_snapshotSkippedStaleDataAt',
        '_snapshotSkippedRoutineCleanAt',
        '_snapshotSkippedRenderHealthAt',
        '_snapshotSkippedSupersededAt',
        '_snapshotSkippedEmptyOverLiveFrameAt',
        '_snapshotStaleNoDataSkippedAt',
      ];

      await page.evaluate(({ sessionId, keys }) => {
        const s = window._ctmState.sessions.get(sessionId);
        // Clear any earlier skip stamp so the wait below observes THIS frame's decision.
        for (const k of keys) s[k] = 0;
        const staleSnapshot = [
          'STALE SNAPSHOT FROM EARLIER ATTACH',
          'What changed:',
          '- This stale frame must not replace active user input.',
          "⚠ MCP client for 'memda' failed to start: stale startup warning.",
          '› ',
          'gpt-5.5 xhigh fast · ~/ws/project',
          '',
        ].join('\\r\\n');
        onSnapshot({
          type: 'snapshot',
          id: sessionId,
          data: staleSnapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
        });
      }, { sessionId: sid, keys: SKIP_STAMPS });

      // Barrier (replaces a fixed 1000 ms sleep before the absence assertions). onSnapshot()
      // decides SYNCHRONOUSLY whether this restore frame may repaint, and every refusal path writes
      // its decision record and returns before touching the buffer -- so the buffer content the
      // assertions below read is already final once one of those records advances. The state-sync
      // live-viewport owner is the branch this frame actually takes (CTM_STATE_SYNC === true):
      // `restoreMode === 'skip'` at public/index.html:22478-22487 returns "keep the good live frame".
      // Waiting on the decision itself (any refusal record advancing) is the ordered event the sleep
      // stood in for; a frame that instead *applied* leaves every record at 0 and trips the test's own
      // 45 s hang guard rather than passing vacuously, then one paint.
      await page.waitForFunction(({ sessionId, keys }) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!s && keys.some((k) => Number(s[k] || 0) > 0);
      }, { sessionId: sid, keys: SKIP_STAMPS });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      const after = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return {
          text: lines.join('\n'),
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          cursorY: buf.cursorY,
          helperFocused: s.container.querySelector('.xterm-helper-textarea') === document.activeElement,
        };
      }, sid);

      expect(before.text).toContain('$publish');
      expect(after.text).toContain('$publish');
      expect(after.text).not.toContain('STALE SNAPSHOT FROM EARLIER ATTACH');
      expect(after.helperFocused).toBe(true);
      expect(Math.abs(after.viewportY - before.viewportY)).toBeLessThanOrEqual(1);
      expect(Math.abs(after.baseY - before.baseY)).toBeLessThanOrEqual(1);
    } catch (error) {
      await writeFailureDiagnostics(page, testInfo, diagnosticContext);
      throw error;
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
