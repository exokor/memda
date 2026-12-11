'use strict';

// Regression for malformed restored terminals where the same prompt appears
// twice with a large blank gap. The root cause was a synchronous term.reset()
// racing ahead of older queued xterm writes; those stale writes then parsed
// after the reset and before the authoritative snapshot replay.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

installRenderIsolation(test);

// The runtime reset deleted activation V2 (`window.TerminalActivationController`,
// `_terminalActivationV2State`) — `controller` was permanently undefined, so this wait
// could never resolve true and always timed out. Use the shared helper, which polls the
// live resume-state reducer instead.
const waitForActivationReady = waitForTerminalActivationSettled;

test.describe('Snapshot restore write ordering', () => {
  // The observer must exist before the page opens its socket, so its cursor is
  // seeded by the same first full list the page's own cursor starts from.
  test.beforeEach(async ({ page }) => { await installSessionListObserver(page); await openCTM(page); });

  test('a frame-v2 Codex restore refusal leaves applied metadata and terminal text unchanged', async ({ page }) => {
    const directory = fs.mkdtempSync(path.join(getServerInfo().dataDir, 'restore-codex-'));
    const command = path.join(directory, 'ctm-fake-codex-node');
    fs.symlinkSync(process.execPath, command);
    await page.evaluate(() => {
      window.__restoreServerIdentity = new Map();
      // After the page's first full list the row arrives inside a
      // `sessions-delta`; the observer (installed before the page opened its socket, so its cursor is
      // seeded by that same first list) rebuilds the same full `sessions` message.
      window.__restoreIdentityListener = window.__ctmSessionListObserver.onFrame((message) => {
        if (!Array.isArray(message.sessions)) return;
        for (const row of message.sessions) window.__restoreServerIdentity.set(row.id, { cmd: row.cmd, agentType: row.agentType });
      });
    });
    try {
      const sid = await createSession(page, command, ['-e',
        'process.stdout.write("===RESTORE_WRITE_GUARD_READY===\\r\\n› "); setInterval(()=>{}, 60000)',
      ], { readyText: '===RESTORE_WRITE_GUARD_READY===' });
      await expect.poll(() => page.evaluate(id => window.__restoreServerIdentity.get(id), sid))
        .toEqual({ cmd: command, agentType: 'codex' });
      await waitForTerminalOutput(page, '===RESTORE_WRITE_GUARD_READY===', { sessionId: sid });
      await page.waitForFunction(id => window._ctmState.sessions.get(id)?._stateSyncFrameContentV2 === true, sid);
      await waitForActivationReady(page, sid);
      const outcome = await page.evaluate(async id => {
        const s = window._ctmState.sessions.get(id);
        const metadata = () => ({
          count: s._snapshotRestoreApplyCount,
          source: s._snapshotRestoreLastAppliedSource,
          at: s._snapshotRestoreLastAppliedAt,
          scrollback: s._snapshotScrollbackFp,
          cols: s._snapshotRestoreGridCols,
          appliedAt: s._snapshotRestoreAppliedAt,
        });
        const terminalText = () => {
          const buffer = s.term.buffer.active;
          return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) || '').join('\n');
        };
        const outcomes = [];
        const originalTrackedAsync = _terminalWriteTrackedAsync;
        const trackedChunks = [];
        _terminalWriteTrackedAsync = async (...args) => {
          const status = await originalTrackedAsync(...args);
          if (args[0] === s && args[2] === 'reflow') trackedChunks.push({ bytes: args[1].length, status });
          return status;
        };
        try {
          for (const data of ['REFUSED_RESTORE_SENTINEL', 'REFUSED_RESTORE_SENTINEL' + 'r'.repeat(TERMINAL_BULK_CHUNK_SIZE * 3)]) {
            const before = metadata();
            const beforeText = terminalText();
            const chunksBefore = trackedChunks.length;
            let completions = 0;
            const result = await new Promise(resolve => _restoreSnapshotDataImpl(s, data, info => {
              completions += 1;
              resolve(info);
            }, { source: 'reflow', force: true }));
            await new Promise(resolve => requestAnimationFrame(resolve));
            outcomes.push({ result, before, after: metadata(), beforeText, afterText: terminalText(), completions,
              bytes: data.length, budget: _terminalChunkSizeForWrite(s, data, 'reflow'),
              chunks: trackedChunks.slice(chunksBefore), chunking: s.writer._chunking === true,
              syncDepth: Number(s.writer._syncFrameChunkingDepth || 0) });
          }
        } finally {
          _terminalWriteTrackedAsync = originalTrackedAsync;
        }
        return outcomes;
      }, sid);
      await test.info().attach('restore-refusal.json', { body: JSON.stringify(outcome), contentType: 'application/json' });
      for (const replay of outcome) {
        expect(replay.result).toMatchObject({ skipped: true, writeStatus: 'content-v2-authority' });
        expect(replay.after).toEqual(replay.before);
        expect(replay.afterText).toEqual(replay.beforeText);
        expect(replay.completions).toBe(1);
        expect(replay.chunking).toBe(false);
        expect(replay.syncDepth).toBe(0);
      }
      expect(outcome[0].bytes).toBeLessThanOrEqual(outcome[0].budget);
      expect(outcome[0].chunks).toHaveLength(1);
      expect(outcome[0].chunks[0]).toMatchObject({ status: 'content-v2-authority' });
      expect(outcome[0].chunks[0].bytes).toBeLessThanOrEqual(outcome[0].budget);
      expect(outcome[1].bytes).toBeGreaterThan(outcome[1].budget);
      expect(outcome[1].chunks).toHaveLength(1);
      expect(outcome[1].chunks[0]).toMatchObject({ status: 'content-v2-authority' });
      expect(await getTerminalText(page, sid)).not.toContain('REFUSED_RESTORE_SENTINEL');
    } finally {
      // The observer's onFrame returns its own unsubscribe (no WebSocket listener to remove).
      await page.evaluate(() => { if (typeof window.__restoreIdentityListener === 'function') window.__restoreIdentityListener(); });
    }
  });

  test('authoritative restore clears older queued xterm writes', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===ORDERING_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===ORDERING_READY===', { sessionId: sid });
    await waitForActivationReady(page, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof _restoreSnapshotData !== 'function') {
        return { error: 'missing terminal or restore helper' };
      }

      const originalId = s._id;
      const isolatedId = `${sessionId}:restore-ordering-test`;
      window._ctmState.sessions.delete(sessionId);
      s._id = isolatedId;
      window._ctmState.sessions.set(isolatedId, s);

      try {
        s.term.reset();

        // Do not wait for this write. It should already be in xterm's FIFO when
        // the restore starts. Before the fix, _restoreSnapshotData() called
        // term.reset() synchronously, so these stale bytes could survive ahead of
        // the snapshot replay.
        s.term.write('DUPLICATE_PROMPT\r\n'.repeat(5));

        await new Promise((resolve) => {
          _restoreSnapshotData(s, 'FINAL_PROMPT\r\n', resolve);
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return {
          text: lines.join('\n'),
          baseY: buf.baseY,
          viewportY: buf.viewportY,
        };
      } finally {
        window._ctmState.sessions.delete(isolatedId);
        s._id = originalId;
        window._ctmState.sessions.set(sessionId, s);
      }
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.text).toContain('FINAL_PROMPT');
    expect(result.text).not.toContain('DUPLICATE_PROMPT');
  });

  test('activation queue clearing preserves post-snapshot output', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===QUEUE_CLEAR_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===QUEUE_CLEAR_READY===', { sessionId: sid });
    await waitForActivationReady(page, sid);

    // Arm the isolation and deliver the post-snapshot output. The wait for it to paint is a
    // page-side barrier (below), so this leaves the renamed session in place; the reader in the
    // finally block always restores it.
    const armed = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof _restoreSnapshotData !== 'function' || typeof onOutput !== 'function') {
        return { error: 'missing terminal helpers' };
      }

      const originalId = s._id;
      const originalActiveTab = window._ctmState.activeTab;
      const isolatedId = `${sessionId}:queue-clear-test`;
      window.__queueClearIsolation = { sessionId, originalId, originalActiveTab, isolatedId };
      window._ctmState.sessions.delete(sessionId);
      s._id = isolatedId;
      window._ctmState.sessions.set(isolatedId, s);
      window._ctmState.activeTab = isolatedId;

      s.term.reset();
      s.writer.queue = 'STALE_PRE_SNAPSHOT_QUEUE\r\n';
      const decision = window.TerminalRestoreState
        ? window.TerminalRestoreState.activationRequestDecision({ needsAttach: false })
        : { clearStaleQueue: true };
      if (decision.clearStaleQueue) s.writer.queue = '';

      await new Promise((resolve) => {
        _restoreSnapshotData(s, 'SNAPSHOT_BASE\r\n', resolve);
      });

      onOutput({ id: isolatedId, data: 'POST_SNAPSHOT_BUFFER\r\n' });
      return { isolatedId };
    }, sid);

    let result;
    try {
      expect(armed.error).toBeUndefined();
      // The paint barrier the removed in-page poll stood in for: the same buffer condition,
      // no explicit deadline (the test's own hang guard bounds it).
      await page.waitForFunction((isolatedId) => {
        const s = window._ctmState.sessions.get(isolatedId);
        const active = s && s.term && s.term.buffer.active;
        if (!active) return false;
        for (let i = 0; i < active.length; i++) {
          if (active.getLine(i)?.translateToString(true).includes('POST_SNAPSHOT_BUFFER')) return true;
        }
        return false;
      }, armed.isolatedId);
    } finally {
      result = await page.evaluate(() => {
        const iso = window.__queueClearIsolation;
        if (!iso) return { error: 'isolation was not armed' };
        const s = window._ctmState.sessions.get(iso.isolatedId);
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        const snapshot = {
          text: lines.join('\n'),
          queueLen: s.writer.queue.length,
        };
        window._ctmState.sessions.delete(iso.isolatedId);
        s._id = iso.originalId;
        window._ctmState.sessions.set(iso.sessionId, s);
        window._ctmState.activeTab = iso.originalActiveTab;
        delete window.__queueClearIsolation;
        return snapshot;
      });
    }

    expect(result.error).toBeUndefined();
    expect(result.text).toContain('SNAPSHOT_BASE');
    expect(result.text).toContain('POST_SNAPSHOT_BUFFER');
    expect(result.text).not.toContain('STALE_PRE_SNAPSHOT_QUEUE');
    expect(result.queueLen).toBe(0);
  });

  test('restore strips leaked OSC color replies and suppresses generated replies', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===OSC_RESTORE_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===OSC_RESTORE_READY===', { sessionId: sid });
    await waitForActivationReady(page, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof _restoreSnapshotData !== 'function') {
        return { error: 'missing terminal or restore helper' };
      }

      const originalId = s._id;
      const isolatedId = `${sessionId}:osc-restore-test`;
      window._ctmState.sessions.delete(sessionId);
      s._id = isolatedId;
      window._ctmState.sessions.set(isolatedId, s);

      try {
        const pollutedSnapshot =
          '\x1b[1m>\x1b[1C\x1b[0m]10;rgb:c0c0/caca/f5f5\\]11;rgb:1a1a/1b1b/2626\\\r\n' +
          '\r\n\x1b[2Cgpt-5.5 xhigh fast - ~/ws/project\x1b[2A\x1b[19C\x1b[?2004h\x1b[?1004h';
        await new Promise((resolve) => {
          _restoreSnapshotData(s, pollutedSnapshot, resolve, {
            source: 'attach-cache',
            cols: s.term.cols,
            rows: s.term.rows,
          });
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const suppression = {
          colorReply: _shouldDropTerminalDeviceReply(s, '\x1b]10;rgb:c0c0/caca/f5f5\x1b\\'),
          deviceReply: _shouldDropTerminalDeviceReply(s, '\x1b[?1;2c'),
          secondaryDeviceReply: _shouldDropTerminalDeviceReply(s, '\x1b[>0;276;0c'),
          printable: _shouldDropTerminalDeviceReply(s, 'a'),
        };
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return { suppression, text: lines.join('\n') };
      } finally {
        window._ctmState.sessions.delete(isolatedId);
        s._id = originalId;
        window._ctmState.sessions.set(sessionId, s);
      }
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.suppression.colorReply).toBe(true);
    expect(result.suppression.deviceReply).toBe(true);
    expect(result.suppression.secondaryDeviceReply).toBe(true);
    expect(result.suppression.printable).toBe(false);

    expect(result.text).toContain('gpt-5.5 xhigh fast - ~/ws/project');
    expect(result.text).not.toContain(']10;rgb');
    expect(result.text).not.toContain(']11;rgb');
    expect(result.text).not.toContain('c0c0/caca');
  });

  test('live output strips echoed OSC color reply artifacts without hiding normal text', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===OSC_LIVE_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===OSC_LIVE_READY===', { sessionId: sid });
    await waitForActivationReady(page, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof onOutput !== 'function') {
        return { error: 'missing terminal or output helper' };
      }

      onOutput({
        id: sessionId,
        data: 'NORMAL_RGB_TEXT rgb:c0c0/caca/f5f5 should stay\r\n',
      });
      onOutput({
        id: sessionId,
        data:
          '\x1b[1m>\x1b[1C\x1b[0m' +
          ']10;rgb:c0c0/caca/f5f5\\' +
          ']11;rgb:1a1a/1b1b/2626\\' +
          '\r\nAFTER_OSC_ARTIFACT\r\n',
      });
      // The sanitizer stamps _liveOutputSanitizedRestoreArtifactsAt synchronously inside
      // onOutput, so this only needs the paint to land, not a fixed delay.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      return {
        sanitizedAt: Number(s._liveOutputSanitizedRestoreArtifactsAt || 0),
      };
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.sanitizedAt).toBeGreaterThan(0);

    await waitForTerminalOutput(page, 'AFTER_OSC_ARTIFACT', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('NORMAL_RGB_TEXT rgb:c0c0/caca/f5f5 should stay');
    expect(text).toContain('AFTER_OSC_ARTIFACT');
    expect(text).not.toContain(']10;rgb');
    expect(text).not.toContain(']11;rgb');
    expect(text).not.toContain('1a1a/1b1b/2626');
  });

  test('restore parser guards consume terminal query sequences before onData', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===QUERY_RESTORE_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===QUERY_RESTORE_READY===', { sessionId: sid });
    await waitForActivationReady(page, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof _restoreSnapshotData !== 'function') {
        return { error: 'missing terminal or restore helper' };
      }

      const originalId = s._id;
      const isolatedId = `${sessionId}:query-restore-test`;
      window._ctmState.sessions.delete(sessionId);
      s._id = isolatedId;
      window._ctmState.sessions.set(isolatedId, s);

      const generated = [];
      const consumed = [];
      const disposable = s.term.onData((data) => generated.push(data));
      const ws = window._ctmState && window._ctmState.ws;
      const originalSend = ws && ws.send;
      if (ws) {
        ws.send = payload => {
          const message = JSON.parse(String(payload));
          if (message.type === 'client-diag' && message.event === 'device-query-consumed') {
            consumed.push(message.details && message.details.kind);
          }
          return originalSend.call(ws, payload);
        };
      }
      try {
        const beforeHits = Number(s._terminalRestoreParserGuardHits || 0);
        const querySnapshot =
          '\x1b]10;?\x1b\\' +
          '\x1b]11;?\x1b\\' +
          '\x1b]12;?\x1b\\' +
          '\x1b]4;7;?\x1b\\' +
          '\x1b]5;0;?\x1b\\' +
          '\x1b]52;c;?\x1b\\' +
          '\x1b[6n' +
          '\x1b[?6n' +
          '\x1b[>0c' +
          '\x1b[c' +
          '\x1b[>q' +
          '\x1b[?2004$p' +
          '\x1b[18t' +
          '\x1b[?u' +
          '\x1bP$qm\x1b\\' +
          '\x1bP+q544e\x1b\\' +
          '\x1b[1;1;1;80;24*y' +
          '\x1bZ' +
          'RESTORE_QUERY_OK\r\n';

        await new Promise((resolve) => {
          _restoreSnapshotData(s, querySnapshot, resolve, {
            source: 'attach-cache',
            cols: s.term.cols,
            rows: s.term.rows,
          });
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return {
          text: lines.join('\n'),
          generated,
          consumed,
          parserInstalled: !!s._terminalRestoreParserGuardsInstalled,
          hitsDelta: Number(s._terminalRestoreParserGuardHits || 0) - beforeHits,
        };
      } finally {
        try { disposable.dispose(); } catch {}
        if (ws && originalSend) ws.send = originalSend;
        window._ctmState.sessions.delete(isolatedId);
        s._id = originalId;
        window._ctmState.sessions.set(sessionId, s);
      }
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.parserInstalled).toBe(true);
    const expectedKinds = [
      'osc-10', 'osc-11', 'osc-12', 'osc-4', 'osc-5', 'osc-52',
      'dsr', 'dec-dsr', 'da1', 'da2', 'xtversion', 'decrqm',
      'kitty-kbd', 'decrqss', 'xtgettcap', 'decrqcra',
    ];
    for (const kind of expectedKinds) {
      expect(result.consumed, `missing parser diagnostic for ${kind}`).toContain(kind);
    }
    // xterm does not dispatch CSI 18 t unless windowOptions.getWinSizeChars is
    // enabled. CTM leaves that capability disabled; the registered guard covers
    // configurations that opt in, while the production parser emits no reply.
    expect(result.hitsDelta).toBeGreaterThanOrEqual(17);
    expect(result.generated.join('')).not.toMatch(/\x1b\](?:10|11|12);/);
    expect(result.generated.join('')).not.toMatch(/\x1b\[[0-9;?=>]*[Rc]/);
    expect(result.text).toContain('RESTORE_QUERY_OK');
  });
});
