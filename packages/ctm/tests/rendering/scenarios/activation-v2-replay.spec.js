'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('device-query replay', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('activation-v2 replay cannot inject xterm replies into the provider composer', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===INCIDENT_REPLAY_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===INCIDENT_REPLAY_READY===', { sessionId: sid });

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState?.sessions?.get(sessionId);
      const ws = window._ctmState?.ws;
      if (!s?.term || !ws || typeof _terminalWriteTrackedAsync !== 'function') {
        return { error: 'missing replay harness' };
      }
      const originalId = s._id;
      const isolatedId = `${sessionId}:incident-replay-test`;
      window._ctmState.sessions.delete(sessionId);
      s._id = isolatedId;
      window._ctmState.sessions.set(isolatedId, s);
      const sent = [];
      const originalSend = ws.send;
      ws.send = payload => sent.push(JSON.parse(String(payload)));
      try {
        const beforeHits = Number(s._terminalRestoreParserGuardHits || 0);
        await _terminalWriteTrackedAsync(
          s,
          '\x1b]10;?\x1b\\\x1b]11;?\x1b\\INCIDENT_REPLAY_CLEAN\r\n',
          'terminal-activation-v2',
        );
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return {
          inputs: sent.filter(message => message.type === 'input'),
          consumed: sent.filter(message => message.type === 'client-diag' && message.event === 'device-query-consumed'),
          hitsDelta: Number(s._terminalRestoreParserGuardHits || 0) - beforeHits,
          text: lines.join('\n'),
        };
      } finally {
        ws.send = originalSend;
        window._ctmState.sessions.delete(isolatedId);
        s._id = originalId;
        window._ctmState.sessions.set(sessionId, s);
      }
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.inputs).toHaveLength(0);
    expect(result.consumed.length).toBeGreaterThanOrEqual(2);
    expect(result.hitsDelta).toBeGreaterThanOrEqual(2);
    expect(result.text).toContain('INCIDENT_REPLAY_CLEAN');
    expect(result.text).not.toMatch(/]1[01];rgb:/);
  });
});
