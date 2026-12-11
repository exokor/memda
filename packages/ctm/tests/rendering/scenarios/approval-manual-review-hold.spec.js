// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  getBaseURL,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// One line per fixture redraw. A negative assertion ("CTM still holds
// exactly one escalated decision") is taken after a later redraw on the same
// ordered channel, never after a wall-clock sleep: the redraw is the event the
// duplicate would have been produced by. Load can only stretch this fixture's
// cadence, never shrink it, so the barrier is one-sided.
function countFixtureDraws(eventLog) {
  if (!fs.existsSync(eventLog)) return 0;
  return fs.readFileSync(eventLog, 'utf8').split('\n').filter(line => line.includes('"draw"')).length;
}

function writeRepeatingCodexNetworkApprovalPrompt(
  host = 'blocked-egress.example.invalid',
  resolvedScreen = 'Working on the approved request...',
  // The provider must outlive the enclosing test; its exit is not approval.
  lifetimeMs = test.info().timeout + 5000,
) {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-repeat-'));
  // Provider admission is authoritative. Name the executable like the provider
  // this captured prompt belongs to instead of relying on output-shape guessing.
  const runner = path.join(fixtureDir, 'codex');
  const inputLog = path.join(fixtureDir, 'provider-input.log');
  const eventLog = path.join(fixtureDir, 'repeat-events.jsonl');
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const host = ${JSON.stringify(host)};
const inputLog = ${JSON.stringify(inputLog)};
const eventLog = ${JSON.stringify(eventLog)};
const resolvedScreen = ${JSON.stringify(resolvedScreen)};
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
function w(s) { process.stdout.write(s); }
function draw() {
  fs.appendFileSync(eventLog, JSON.stringify({ type: 'draw' }) + '\\n');
  w([
    '\\x1b[?1049h\\x1b[2J\\x1b[H',
    '\\r\\nDo you want to approve network access to "' + host + '"?\\r\\n',
    '\\r\\n',
    'Environment: local\\r\\n',
    'Reason: ' + host + ' is not in the allowed_domains\\r\\n',
    '\\r\\n',
    '\\x1b[36m❯\\x1b[0m \\x1b[32m1. Yes, just this once (y)\\x1b[0m\\r\\n',
    '  2. Yes, and allow this host for this conversation (a)\\r\\n',
    '  3. Yes, and allow this host in the future (p)\\r\\n',
    '  4. No, and tell Codex what to do differently (esc)\\r\\n',
    'Press enter to confirm or esc to cancel or o to open thread\\r\\n',
  ].join(''));
}
draw();
const timer = setInterval(draw, 1000);
process.stdin.on('data', (data) => {
  fs.appendFileSync(inputLog, Buffer.from(data).toString('hex') + '\\n');
  clearInterval(timer);
  w('\\x1b[2J\\x1b[H' + resolvedScreen + '\\r\\n');
});
setTimeout(() => process.exit(0), ${lifetimeMs});
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return { fixtureDir, runner, inputLog, eventLog };
}

function writeSequencedCodexNetworkApprovalPrompts(
  hosts,
  resolvedScreen = 'Working on the approved request...',
) {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-sequence-'));
  const runner = path.join(fixtureDir, 'codex');
  const inputLog = path.join(fixtureDir, 'provider-input.log');
  const advanceFile = path.join(fixtureDir, 'advance-next-host');
  const readyFile = path.join(fixtureDir, 'ready-for-next-host');
  const eventLog = path.join(fixtureDir, 'sequence-events.jsonl');
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const hosts = ${JSON.stringify(hosts)};
const inputLog = ${JSON.stringify(inputLog)};
const advanceFile = ${JSON.stringify(advanceFile)};
const readyFile = ${JSON.stringify(readyFile)};
const eventLog = ${JSON.stringify(eventLog)};
const resolvedScreen = ${JSON.stringify(resolvedScreen)};
let hostIndex = 0;
let redrawTimer = null;
function event(type, details = {}) {
  fs.appendFileSync(eventLog, JSON.stringify({ type, hostIndex, ...details }) + '\\n');
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
function w(s) { process.stdout.write(s); }
function draw() {
  const host = hosts[hostIndex];
  event('draw', { host });
  w([
    '\\x1b[?1049h\\x1b[2J\\x1b[H',
    '\\r\\nDo you want to approve network access to "' + host + '"?\\r\\n',
    '\\r\\n',
    'Environment: local\\r\\n',
    'Reason: ' + host + ' is not in the allowed_domains\\r\\n',
    '\\r\\n',
    '\\x1b[36m❯\\x1b[0m \\x1b[32m1. Yes, just this once (y)\\x1b[0m\\r\\n',
    '  2. Yes, and allow this host for this conversation (a)\\r\\n',
    '  3. Yes, and allow this host in the future (p)\\r\\n',
    '  4. No, and tell Codex what to do differently (esc)\\r\\n',
    'Press enter to confirm or esc to cancel or o to open thread\\r\\n',
  ].join(''));
}
function armPrompt() {
  draw();
  redrawTimer = setInterval(draw, 1000);
}
function waitForAdvance() {
  w('\\x1b[?1049h\\x1b[2J\\x1b[H' + resolvedScreen + '\\r\\n');
  let advanced = false;
  const advance = () => {
    if (advanced || !fs.existsSync(advanceFile)) return;
    advanced = true;
    event('advance');
    clearInterval(advanceTimer);
    armPrompt();
  };
  const advanceTimer = setInterval(advance, 100);
  fs.writeFileSync(readyFile, String(hostIndex));
  event('ready');
  advance();
}
armPrompt();
process.stdin.on('data', (data) => {
  event('input', { hex: Buffer.from(data).toString('hex') });
  fs.appendFileSync(inputLog, hostIndex + ':' + Buffer.from(data).toString('hex') + '\\n');
  clearInterval(redrawTimer);
  hostIndex += 1;
  event('accepted-chunk');
  if (hostIndex < hosts.length) {
    waitForAdvance();
    return;
  }
  w('\\x1b[2J\\x1b[H' + resolvedScreen + '\\r\\n');
});
setTimeout(() => process.exit(0), ${test.info().timeout + 5000});
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return { fixtureDir, runner, inputLog, advanceFile, readyFile, eventLog };
}

async function captureApprovalEvents(page) {
  await page.evaluate(() => {
    window.__approvalEvents = [];
    window._ctmState.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg?.type === 'approval-decision') window.__approvalEvents.push(msg);
      } catch {}
    });
  });
}

test.describe('Approval manual-review hold', () => {
  test('dedupes an unresolved prompt and closes its runtime row only after the provider moves on', async ({ page }) => {
    test.setTimeout(70_000);
    await openCTM(page);
    await page.waitForFunction(() => window._ctmState?._serverReady === true);

    await captureApprovalEvents(page);

    const { fixtureDir, runner, eventLog } = writeRepeatingCodexNetworkApprovalPrompt();
    try {
      const sessionId = await createSession(page, runner, [], {
        env: {
          HOME: fixtureDir,
          CODEX_HOME: path.join(fixtureDir, '.codex'),
          CTM_TEST_HERMETIC: '1',
        },
      });
      try {
        await expect.poll(async () => {
          return page.evaluate((sid) => (window.__approvalEvents || [])
            .filter(evt => evt.sessionId === sid && evt.decision === 'escalated').length, sessionId);
        }, {
          intervals: [100, 250, 500],
        }).toBe(1);
      } catch (error) {
        const debug = await page.evaluate(async (sid) => {
          const response = await fetch(`/api/approver/debug/${encodeURIComponent(sid)}`);
          return response.json();
        }, sessionId);
        error.message += `\nApprover debug: ${JSON.stringify(debug)}`;
        throw error;
      }

      // The old behavior reprocessed the same prompt after the 3s dedupe
      // expired. Keep the prompt redrawing past that window and verify CTM
      // still has exactly one escalated decision for this unresolved prompt.
      // The barrier is a later redraw on the fixture's own ordered channel, not
      // a sleep: four redraws after the one that escalated the prompt are past
      // the old 3 s window at the fixture's 1 s cadence, and load can only make
      // that longer.
      const drawsAtEscalation = countFixtureDraws(eventLog);
      await expect.poll(() => countFixtureDraws(eventLog), {
        intervals: [100, 250, 500],
      }).toBeGreaterThanOrEqual(drawsAtEscalation + 4);

      const events = await page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid && evt.decision === 'escalated'), sessionId);
      expect(events.length).toBe(1);
      expect(events[0].decidedBy).toBe('heuristic');

      const pendingBefore = await page.evaluate(async (sid) => {
        const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`);
        return (await response.json()).approvals || [];
      }, sessionId);
      expect(pendingBefore).toHaveLength(1);
      expect(pendingBefore[0].approval_id).toMatch(/^shadow:/);

      // User input only releases the manual-review hold. The durable row
      // remains pending until the provider redraw proves the prompt is gone.
      const terminalInput = page.locator(`[id="term-${sessionId}"] .xterm-helper-textarea`);
      await terminalInput.focus();
      await page.keyboard.press('1');

      await expect.poll(async () => page.evaluate(async (sid) => {
        const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`);
        return ((await response.json()).approvals || []).length;
      }, sessionId), {
        intervals: [100, 250, 500],
      }).toBe(0);

      const resolved = await page.evaluate(async (sid) => {
        const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=resolved`);
        return (await response.json()).approvals || [];
      }, sessionId);
      expect(resolved).toHaveLength(1);
      expect(resolved[0].status).toBe('resolved');
      expect(resolved[0].resolved_at_ms).toBeGreaterThan(0);
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('re-evaluate replaces the assessment within the same pending approval without provider bytes', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    await page.waitForFunction(() => window._ctmState?._serverReady === true);
    await captureApprovalEvents(page);
    const { fixtureDir, runner, inputLog } = writeRepeatingCodexNetworkApprovalPrompt('blocked-egress.example.invalid', 'Working...');
    try {
      const sessionId = await createSession(page, runner, [], { env: { HOME: fixtureDir, CODEX_HOME: path.join(fixtureDir, '.codex'), CTM_TEST_HERMETIC: '1' } });
      await expect.poll(async () => page.evaluate(sid => (window.__approvalEvents || []).filter(e => e.sessionId === sid && e.decision === 'escalated').length, sessionId)).toBe(1);
      let pending;
      await expect.poll(async () => {
        const observed = await page.evaluate(async sid => {
          const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`);
          const body = await response.json();
          return { status: response.status, body, requestId: window._ctmState.sessions.get(sid)?._approvalAttention?.requestId || '' };
        }, sessionId);
        expect(observed.status).toBe(200);
        expect(observed.body.ok).toBe(true);
        expect(Array.isArray(observed.body.approvals)).toBe(true);
        pending = observed.body.approvals;
        return pending.length === 1 && pending[0].approval_id === observed.requestId;
      }).toBe(true);
      expect(pending).toHaveLength(1);
      const oldId = pending[0].approval_id;
      const reeval = page.locator('.session-intervention-action[data-action="reevaluate"]');
      await expect(reeval).toHaveCount(1);
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url().includes(`/api/approvals/${encodeURIComponent(oldId)}/action`)),
        reeval.click(),
      ]);
      expect(response.status(), await response.text()).toBe(202);
      await expect.poll(async () => page.evaluate(sid => (window.__approvalEvents || []).filter(e => e.sessionId === sid && e.decision === 'escalated').length, sessionId)).toBe(2);
      expect(fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8') : '').toBe('');
      const decisions = await page.evaluate(async sid => (await (await fetch(`/api/approval-decisions?sessionId=${encodeURIComponent(sid)}&limit=10`)).json()).decisions || [], sessionId);
      expect(decisions.some(row => row.decision === 'expired')).toBe(true);
      expect(decisions.filter(row => row.decision === 'escalated')).toHaveLength(1);
      const rechecked = await page.evaluate(async sid => (await (await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`)).json()).approvals || [], sessionId);
      expect(rechecked.map(row => row.approval_id)).toEqual([oldId]);
      await page.locator(`[id="term-${sessionId}"] .xterm-helper-textarea`).focus();
      await page.keyboard.press('1');
      await expect.poll(() => fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8') : '').toBe('31\n');
      await waitForTerminalOutput(page, 'Working...', { sessionId });
      await expect.poll(async () => page.evaluate(async id => ((await (await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(id)}&status=pending`)).json()).approvals || []).length, sessionId)).toBe(0);
      const stale = await page.request.post(`${getBaseURL()}/api/approvals/${encodeURIComponent(oldId)}/action`, {
        data: { session_id: sessionId, action: 'reevaluate' },
      });
      expect(stale.status()).toBe(409);
    } finally { fs.rmSync(fixtureDir, { recursive: true, force: true }); }
  });

  test('auto-approves the captured Google Workspace content host once and closes the runtime row', async ({ page }) => {
    test.setTimeout(70_000);
    await openCTM(page);
    await page.waitForFunction(() => window._ctmState?._serverReady === true);
    await captureApprovalEvents(page);

    const { fixtureDir, runner, inputLog } = writeRepeatingCodexNetworkApprovalPrompt(
      'lh7-us.googleusercontent.com',
      'Task running\r\nesc to interrupt',
    );
    try {
      const sessionId = await createSession(page, runner, [], {
        env: {
          HOME: fixtureDir,
          CODEX_HOME: path.join(fixtureDir, '.codex'),
          CTM_TEST_HERMETIC: '1',
        },
      });

      await expect.poll(async () => page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid && evt.decision === 'approved'), sessionId), {
        intervals: [100, 250, 500],
      }).toHaveLength(1);

      const events = await page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid), sessionId);
      expect(events).toHaveLength(1);
      expect(events[0].decidedBy).toBe('auto');
      expect(events[0].policyProfile).toBe('google-workspace-content');
      expect(events[0].reasoning).toContain('trusted google-workspace-content host');

      await expect.poll(() => fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8').trim() : '', {
        intervals: [100, 250, 500],
      }).not.toBe('');

      await expect.poll(async () => page.evaluate(async (sid) => {
        const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`);
        return ((await response.json()).approvals || []).length;
      }, sessionId), {
        intervals: [100, 250, 500],
      }).toBe(0);

      const approved = await page.evaluate(async (sid) => {
        const response = await fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=approved`);
        return (await response.json()).approvals || [];
      }, sessionId);
      expect(approved).toHaveLength(1);
      expect(approved[0].resolved_at_ms).toBeGreaterThan(0);
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('auto-approves the documented Google Slides API and thumbnail-content host sequence', async ({ page }) => {
    test.setTimeout(70_000);
    await openCTM(page);
    await page.waitForFunction(() => window._ctmState?._serverReady === true);
    await captureApprovalEvents(page);

    const { fixtureDir, runner, inputLog, advanceFile, readyFile, eventLog } = writeSequencedCodexNetworkApprovalPrompts([
      'slides.googleapis.com',
      'lh7-us.googleusercontent.com',
    ], 'Task running\r\nesc to interrupt');
    try {
      const sessionId = await createSession(page, runner, [], {
        env: {
          HOME: fixtureDir,
          CODEX_HOME: path.join(fixtureDir, '.codex'),
          CTM_TEST_HERMETIC: '1',
        },
      });

      await expect.poll(async () => page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid && evt.decision === 'approved'), sessionId), {
        intervals: [100, 250, 500],
      }).toHaveLength(1);
      await expect.poll(() => fs.existsSync(readyFile), {
        intervals: [100, 250, 500],
      }).toBe(true);
      fs.writeFileSync(advanceFile, 'advance');
      await expect.poll(async () => page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid && evt.decision === 'approved'), sessionId), {
        intervals: [100, 250, 500],
      }).toHaveLength(2);

      const events = await page.evaluate((sid) => (window.__approvalEvents || [])
        .filter(evt => evt.sessionId === sid), sessionId);
      expect(events.map(evt => evt.policyProfile)).toEqual([
        'google-slides-api',
        'google-workspace-content',
      ]);
      expect(events.every(evt => evt.decidedBy === 'auto')).toBe(true);

      await expect.poll(() => fs.existsSync(inputLog)
        ? fs.readFileSync(inputLog, 'utf8').trim().split('\n').filter(Boolean).length
        : 0, {
        intervals: [100, 250, 500],
      }).toBe(2);

      const projections = await page.evaluate(async (sid) => {
        const [pendingResponse, approvedResponse] = await Promise.all([
          fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=pending`),
          fetch(`/api/runtime/approvals?session_id=${encodeURIComponent(sid)}&status=approved`),
        ]);
        return {
          pending: (await pendingResponse.json()).approvals || [],
          approved: (await approvedResponse.json()).approvals || [],
        };
      }, sessionId);
      expect(projections.pending).toHaveLength(0);
      expect(projections.approved).toHaveLength(2);
      expect(new Set(projections.approved.map(row => row.approval_id)).size).toBe(2);
    } finally {
      try {
        await test.info().attach('synthetic-provider-sequence', {
          body: Buffer.from(JSON.stringify({
            input: fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8').slice(0, 65536) : '',
            events: fs.existsSync(eventLog) ? fs.readFileSync(eventLog, 'utf8').slice(0, 65536) : '',
            ready: fs.existsSync(readyFile) ? fs.readFileSync(readyFile, 'utf8') : null,
            advance: fs.existsSync(advanceFile) ? fs.readFileSync(advanceFile, 'utf8') : null,
          })), contentType: 'application/json',
        });
      } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  });
});
