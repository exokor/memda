// Regression: the micro rows-flap guard must not strand a client SHORT of the PTY grid.
//
// A fresh page can measure fewer rows pre-layout-settle and seed the resize baseline there while the
// PTY/mirror sits taller. Every settled fit then has the flap signature (same cols, |Δrows| ≤ 3 vs
// last-sent) and is suppressed forever — taller state-sync frames clamped into a shorter terminal
// (stranded "Working (…)" ghost rows, content painted below the status line).
//
// Contract under test:
//   1. A proposal EQUAL to the mirror/PTY grid (stamped from state-sync frame dims) is
//      NOT a micro-flap — the guarded fit path applies it and sends the (server no-op)
//      resize. Without mirror info the same proposal stays suppressed (control).
//   2. A state-sync frame taller than the local grid kicks the converge fit on its own
//      (no incidental layout event needed) — the full frame → stamp → kick → fit chain.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, waitForTerminalActivationSettled, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openCTM(page);
});

async function instrument(page) {
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__rs = { resize: [] };
    if (!window.__rsOrig) window.__rsOrig = ws.send.bind(ws);
    ws.send = function (raw) {
      try {
        const m = JSON.parse(raw);
        if (m && m.type === 'resize') window.__rs.resize.push({ id: m.id, cols: m.cols, rows: m.rows });
      } catch {}
      return window.__rsOrig(raw);
    };
  });
}

// The agent-TUI identity the flap policy is written for. A plain `node -e` fixture row carries
// cmd 'node', which _clientAgentTypeForSession detects as 'shell' — and _isAgentMicroRowsFlapDims
// returns false for a non-agent PTY before it ever consults the flap policy.
const AGENT_TUI_META = { agentType: 'claude', cmd: '/usr/local/bin/claude' };

const markAgent = (page, sid) => page.evaluate(({ s, meta }) => {
  const sess = window._ctmState.sessions.get(s);
  if (sess) sess.meta = { ...(sess.meta || {}), ...meta };
}, { s: sid, meta: AGENT_TUI_META });

// Seed the live repro's shape on an idle session: baseline == current grid, the mirror
// grid 2 rows taller, and a fit that proposes the mirror grid (the settled container truth).
const seedStrandedShort = (page, sid, withMirror) => page.evaluate(({ s, withMirror, meta }) => {
  const sess = window._ctmState.sessions.get(s);
  const cols = sess.term.cols;
  const rows = sess.term.rows;
  const target = rows + 2;
  // Identity, re-asserted on the MEASUREMENT tick (the app's own session-list hydration can rewrite
  // `meta` from the server row, which for this `node -e` fixture is a non-agent command, after
  // markAgent()'s earlier evaluate). A non-agent PTY is never a micro-flap, so without this the
  // control would describe the fixture's command line instead of the agent TUI this scenario is about.
  sess.meta = { ...(sess.meta || {}), ...meta };
  sess._lastResizeSentCols = cols;
  sess._lastResizeSentRows = rows;
  delete sess._stateSyncMirrorGrid;
  if (withMirror) sess._stateSyncMirrorGrid = { cols, rows: target };
  // Second, independent wall-clock input to the same predicate: _isAgentMicroRowsFlapDims() also
  // returns false while the escape is active, i.e. once the LIVE term dims have disagreed
  // with the committed claim grid continuously for MICRO_FLAP_MISMATCH_ESCAPE_MS
  // (public/index.html:8289-8322). Any fit call during the settle arms that clock, so a slow settle
  // could flip the control on elapsed time. Restart it on the measurement tick, so neither the
  // identity nor the clock can decide this assertion instead of the flap policy's dims decision.
  sess._microFlapMismatchSince = 0;
  sess.fitAddon.proposeDimensions = () => ({ cols, rows: target });
  sess.fitAddon.fit = () => sess.term.resize(cols, target);
  // Every input the control assertion reads, so a failure names the sub-condition instead of just
  // reporting false.
  const microFlap = window._isAgentMicroRowsFlapDims(sess, cols, target);
  return {
    cols, preRows: rows, target,
    microFlap,
    agentType: window._clientAgentTypeForSession(sess),
    isAgentTui: window._isAgentTuiSession(sess),
    metaAgentType: (sess.meta && sess.meta.agentType) || null,
    metaCmd: (sess.meta && sess.meta.cmd) || null,
    escapeActive: window._microFlapMismatchEscapeActive(sess),
    escapeSince: Number(sess._microFlapMismatchSince) || 0,
    lastSent: [sess._lastResizeSentCols, sess._lastResizeSentRows],
    termDims: [sess.term.cols, sess.term.rows],
  };
}, { s: sid, withMirror, meta: AGENT_TUI_META });

async function idleAgentSession(page) {
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  // Wait on the activation-settle fit itself (its pending timer + a settled resume state),
  // not a fixed delay: the fit re-arms while the grid is still settling.
  await waitForTerminalActivationSettled(page, sid);
  await instrument(page);
  return sid;
}

test('a proposal equal to the mirror grid converges instead of being suppressed as a flap', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await idleAgentSession(page);

  // Control: without mirror info the taller proposal is a suppressed micro-flap (old behavior).
  const control = await seedStrandedShort(page, sid, false);
  expect(control.microFlap, 'without mirror info the +2-row proposal must stay a flap: '
    + JSON.stringify(control)).toBe(true);

  // With the mirror grid stamped, the same proposal is convergence — the guard lets it through…
  const seeded = await seedStrandedShort(page, sid, true);
  expect(seeded.microFlap, 'proposal equal to the mirror grid must NOT be a flap').toBe(false);

  // …and the fully-guarded fit path applies it end-to-end (local grid + resize send).
  await page.evaluate((s) => {
    const sess = window._ctmState.sessions.get(s);
    window._fitTerminalPreservingViewport(sess, s, { sendResize: true, resizeReason: 'test-converge' });
  }, sid);
  await expect.poll(async () => page.evaluate((s) => window._ctmState.sessions.get(s).term.rows, sid))
    .toBe(seeded.target);
  const log = await page.evaluate((s) => window.__rs.resize.filter((r) => r.id === s), sid);
  expect(log.map((r) => r.rows), 'the converge resize reaches the server: ' + JSON.stringify(log)).toContain(seeded.target);
});

test('a state-sync frame taller than the local grid kicks the converge fit by itself', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await idleAgentSession(page);
  const seeded = await seedStrandedShort(page, sid, false); // no manual mirror stamp — the frame provides it

  // Deliver a keyframe at the mirror/PTY grid (2 rows taller): onStateSyncFrame must stamp
  // _stateSyncMirrorGrid, tolerate the small divergence, and schedule the converge fit.
  await page.evaluate(({ s, cols, target }) => {
    window.onStateSyncFrame({ id: s, seq: 1, baseSeq: 0, cols, rows: target, ansiPatch: '' });
  }, { s: sid, cols: seeded.cols, target: seeded.target });

  await expect.poll(async () => page.evaluate((s) => window._ctmState.sessions.get(s).term.rows, sid))
    .toBe(seeded.target);
  const stamped = await page.evaluate((s) => window._ctmState.sessions.get(s)._stateSyncMirrorGrid, sid);
  expect(stamped, 'frame dims stamped as the mirror grid').toEqual({ cols: seeded.cols, rows: seeded.target });
});

// Delivery-path reset: the 'a persistent full-frame mismatch capitulates by
// the second rejected keyframe' test was DELETED here -- it read _stateSyncGridMismatchEpisode and
// _stateSyncLastSeq, which no longer exist under public/ (the reseed-and-drop mechanism is gone).
