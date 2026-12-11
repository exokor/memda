'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
  makeCodexTmpDir,
  switchTab,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function runnerPath() {
  return path.join(makeCodexTmpDir('frame-owned-viewport'), `codex-frame-owned-${process.pid}-${Date.now()}.js`);
}

test('attach snapshot and forced keyframe leave one owner for a submitted image prompt', async ({ page }) => {
  test.setTimeout(90000);
  await openCTM(page);
  await page.evaluate(() => {
    if (typeof showCodingAgentHookSetupDialog === 'function') showCodingAgentHookSetupDialog = async function() {};
    if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
  });

  const runner = runnerPath();
  const prompt = 'example image prompt marker:';
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const rows = [
  '', '', '', '', '',
  '› ${prompt} /Users/example/.memda/data/images/example.png',
  '',
  '  model-x xhigh · ~/ws/project',
];
process.stdout.write(rows.join('\\r\\n') + '\\r\\n');
process.stdin.resume();
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sid = await createSession(page, runner, [], { cols: 100, rows: 8 });
    await switchTab(page, sid);
    await waitForTerminalOutput(page, 'example.png', { sessionId: sid });

    await page.locator('#topbar, #tabbar').first().click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.evaluate(({ sessionId, promptText }) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('terminal missing');
      const history = [
        '• Earlier answer line one.',
        '  Earlier answer line two.',
        '  Earlier answer line three.',
        '  Earlier answer line four.',
        '  Earlier answer line five.',
        '  Earlier answer line six.',
        '  Earlier answer line seven.',
        `› ${promptText} [Image #1]`,
        '── history re-rendered at 100 cols · full transcript in Conversation ──',
      ].join('\r\n') + '\r\n';
      onSnapshot({
        type: 'snapshot',
        id: sessionId,
        data: history,
        ptyCols: s.term.cols,
        ptyRows: s.term.rows,
        restoreSource: 'attach',
        restoreReason: 'fresh-snapshot',
        codexRolloutComposed: true,
        frameOwnedViewport: true,
      });
    }, { sessionId: sid, promptText: prompt });

    await expect.poll(async () => page.evaluate(({ sessionId, promptText }) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) return { count: -1, text: '' };
      const buffer = s.term.buffer.active;
      let text = '';
      for (let y = 0; y < buffer.length; y++) {
        text += (buffer.getLine(y)?.translateToString(true) || '') + '\n';
      }
      return {
        count: text.split(promptText).length - 1,
        text,
      };
    }, { sessionId: sid, promptText: prompt })).toMatchObject({
      count: 1,
    });

    // The negative assertions below read the live terminal buffer, so wait on the client's own render
    // ledger instead of a sleep: fully rendered with nothing queued, scheduled or snapshot-pending
    // (window._ctmGetTerminalRenderState, public/js/terminal/runtime-15.js:841) — a replayed attach
    // snapshot, had it been applied, would have had to flow through that same writer.
    await page.waitForFunction((sessionId) => {
      const snapshot = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sessionId);
      return !!snapshot
        && !snapshot.scheduled && !snapshot.chunking
        && !snapshot.queuedChars && !snapshot.pendingWriteCount && !snapshot.pendingChars
        && !snapshot.snapshotPending;
    }, sid);
    const finalText = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const buffer = s.term.buffer.active;
      let text = '';
      for (let y = 0; y < buffer.length; y++) text += (buffer.getLine(y)?.translateToString(true) || '') + '\n';
      return text;
    }, sid);
    expect(finalText).toContain('example.png');
    expect(finalText).not.toContain('[Image #1]');
    // The composed history is metadata only: it is never replayed into the live terminal (the reader owns it).
    expect(finalText).not.toContain('Earlier answer line one.');
    expect(await page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId)._inPlaceSnapshotSkippedReason, sid)).toBe('fresh-snapshot');

    const overlayResult = await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('terminal missing');
      const overlayText = 'MODEL OVERLAY ' + 'provider-owned viewport '.repeat(8);
      await new Promise((resolve) => s.term.write('\x1b[?1049h\x1b[H' + overlayText, resolve));
      s._tuiAltScreen = true;
      const priorNeedsAuthoritative = !!s._needsAuthoritativeSnapshot;
      s._needsAuthoritativeSnapshot = true;
      s._snapshotRequestedAt = Date.now();
      const appliedBefore = Number(s._terminalRestoreAppliedSeq || 0);
      const rawSend = window._ctmState.ws.send.bind(window._ctmState.ws);
      const controller = s.terminalRenderController;
      const rawShouldReject = controller && controller.shouldRejectSnapshot;
      if (controller) controller.shouldRejectSnapshot = () => false;
      const requests = [];
      window._ctmState.ws.send = (raw) => {
        const payload = JSON.parse(raw);
        if (payload.type === 'keyframe-req') {
          requests.push(payload);
          return;
        }
        rawSend(raw);
      };
      try {
        onSnapshot({
          type: 'snapshot',
          id: sessionId,
          data: 'OLD HISTORY MUST NOT REPLAY\r\n',
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          clientRestoreSeq: 9001,
          restoreSource: 'reconcile',
          restoreReason: 'reconcile',
          codexRolloutComposed: true,
          frameOwnedViewport: true,
          terminalSurface: { viewport: 'alt-screen' },
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const buffer = s.term.buffer.active;
        let text = '';
        for (let y = 0; y < buffer.length; y++) text += (buffer.getLine(y)?.translateToString(true) || '') + '\n';
        return {
          activeType: buffer.type,
          text,
          keyframeRequests: requests.length,
          appliedBefore,
          appliedAfter: Number(s._terminalRestoreAppliedSeq || 0),
          skipReason: s._inPlaceSnapshotSkippedReason || '',
        };
      } finally {
        window._ctmState.ws.send = rawSend;
        if (controller) controller.shouldRejectSnapshot = rawShouldReject;
        s._needsAuthoritativeSnapshot = priorNeedsAuthoritative;
      }
    }, sid);
    expect(overlayResult.activeType).toBe('alternate');
    expect(overlayResult.text).toContain('MODEL OVERLAY');
    expect(overlayResult.text).not.toContain('OLD HISTORY MUST NOT REPLAY');
    expect(overlayResult).toMatchObject({ keyframeRequests: 1, skipReason: 'frame-owned-keyframe' });
    expect(overlayResult.appliedAfter).toBe(overlayResult.appliedBefore);
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});

test('a Codex tab resumed in place keeps no composed scrollback: the resume seed is not requested and a pushed composed scrollback-file seed is not replayed', async ({ page }) => {
  test.setTimeout(90000);
  await openCTM(page);
  await page.evaluate(() => {
    if (typeof showCodingAgentHookSetupDialog === 'function') showCodingAgentHookSetupDialog = async function() {};
    if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
  });

  const runner = runnerPath();
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const rows = [
  '', '', '', '', '',
  '› RESUMED_PROMPT_ROW',
  '',
  '  model-x xhigh · ~/ws/project',
];
process.stdout.write(rows.join('\\r\\n') + '\\r\\n');
process.stdin.resume();
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sid = await createSession(page, runner, [], { cols: 100, rows: 8 });
    await switchTab(page, sid);
    await waitForTerminalOutput(page, 'RESUMED_PROMPT_ROW', { sessionId: sid });

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('terminal missing');
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: 'codex' };
      s.agentType = 'codex'; s.cmd = 'codex';
      const bufferText = () => {
        const buffer = s.term.buffer.active;
        let text = '';
        for (let y = 0; y < buffer.length; y++) text += (buffer.getLine(y)?.translateToString(true) || '') + '\n';
        return text;
      };
      const baseYBefore = s.term.buffer.active.baseY;
      const rawSend = window._ctmState.ws.send.bind(window._ctmState.ws);
      const seedRequests = [];
      window._ctmState.ws.send = (raw) => {
        let payload = null;
        try { payload = JSON.parse(raw); } catch { /* expected: non-JSON frames are forwarded untouched */ }
        if (payload && payload.type === 'snapshot' && payload.stateSyncScrollbackSeed === true) {
          seedRequests.push(payload);
          return;
        }
        rawSend(raw);
      };
      try {
        onSessionRestoreStarted({ id: sessionId });
        // Structural proof that the resume seed is never requested for a Codex tab, in place of
        // sleeping past its 600 ms timer: the only frame that can carry stateSyncScrollbackSeed is
        // sent by _runStateSyncResumeSeedAttempt, which is reached solely from the timer that
        // _maybeSeedStateSyncResumeScrollback arms — and that call returns before arming anything for
        // a Codex session (public/js/terminal/runtime-20.js:629) or with state-sync off (:630). Both
        // seed timers must therefore be unarmed and the seed state machine untouched.
        const seedRequestsAfterRestore = seedRequests.length;
        const seedTimerArmed = !!s._stateSyncResumeScrollbackSeedTimer;
        const seedPending = s._stateSyncResumeSeedPending === true;
        const seedHealthTimerArmed = !!s._stateSyncVisibleScrollbackHealthTimer;

        const cols = s.term.cols;
        const lines = [];
        for (let i = 0; i < 1000; i++) lines.push('HISTORY_ROW_' + i);
        lines.push(`── history re-rendered at ${cols} cols · full transcript in Conversation ──`);
        onSnapshot({
          type: 'snapshot',
          id: sessionId,
          data: lines.join('\r\n') + '\r\n',
          ptyCols: cols,
          ptyRows: s.term.rows,
          scrollback: 10000,
          restoreSource: 'snapshot',
          restoreReason: 'scrollback-file-seed',
          scrollbackFileSeed: true,
          codexRolloutComposed: true,
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const buffer = s.term.buffer.active;
        return {
          baseYBefore,
          seedRequestsAfterRestore,
          seedTimerArmed,
          seedPending,
          seedHealthTimerArmed,
          seedRequests: seedRequests.map((p) => ({ type: p.type, stateSyncScrollbackSeed: p.stateSyncScrollbackSeed, restoreReason: p.restoreReason })),
          activeType: buffer.type,
          baseY: buffer.baseY,
          hasHistoryRows: bufferText().includes('HISTORY_ROW_'),
          skipReason: s._inPlaceSnapshotSkippedReason || '',
        };
      } finally {
        window._ctmState.ws.send = rawSend;
      }
    }, sid);
    expect(result.baseYBefore).toBe(0);
    expect(result.seedRequestsAfterRestore, `no resume seed request: ${JSON.stringify(result.seedRequests)}`).toBe(0);
    // The structural half of the same property: no seed timer was left pending, so the only path that
    // could ever emit that frame was never armed (public/js/terminal/runtime-20.js:625-643).
    expect(result.seedTimerArmed, 'no resume seed timer armed').toBe(false);
    expect(result.seedPending, 'the resume seed state machine was never armed').toBe(false);
    expect(result.seedHealthTimerArmed, 'no visible-scrollback health timer armed').toBe(false);
    expect(result.activeType).toBe('normal');
    expect(result.baseY, 'the live buffer keeps no composed scrollback').toBe(0);
    expect(result.hasHistoryRows).toBe(false);
    expect(result.skipReason).toBe('scrollback-file-seed');
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});
