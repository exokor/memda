// Even if a chrome toggle slips past the layout-overlay fix, an agent TUI must never
// receive a SIGWINCH for a same-width, <=3-row "micro flap"
// (it would re-emit its in-flight block and bake a duplicate scrollback paragraph). The
// client keeps the stable already-sent grid instead. Real cols changes, larger row
// deltas, fresh (no-baseline) sessions, forced/deferred-apply sends, and plain shells are
// all exempt — those still reach the PTY. We drive the REAL exposed client function
// (_sendTerminalResizeIfChanged) in a real browser and count the PTY `resize` frames.
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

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
      try { const m = JSON.parse(raw); if (m && m.type === 'resize') window.__rs.resize.push({ id: m.id, cols: m.cols, rows: m.rows }); } catch {}
      return window.__rsOrig(raw);
    };
  });
}
const markAgent = (page, sid, agentType = 'claude') => page.evaluate(({ s, t }) => {
  const sess = window._ctmState.sessions.get(s);
  if (sess) sess.meta = { ...(sess.meta || {}), agentType: t, cmd: t === 'shell' ? '/bin/bash' : '/usr/local/bin/claude' };
}, { s: sid, t: agentType });

// The runtime reset deleted activation V2 (_terminalActivationV2Enabled /
// _terminalActivationV2State / TerminalActivationController) — the local poll below
// always took the `typeof !== 'function'` early-true branch, i.e. it never actually
// waited. Use the shared helper, which polls the live resume-state reducer instead.
const waitForActivationSettled = waitForTerminalActivationSettled;

// Reset the PTY-dims baseline, clear the resize log, then call the real client send fn
// with explicit dims. Returns { sent: <bool>, frames: <count for this session> }.
const callSend = (page, sid, baseCols, baseRows, cols, rows) => page.evaluate(({ s, baseCols, baseRows, cols, rows }) => {
  const sess = window._ctmState.sessions.get(s);
  // These cases isolate the idle micro-flap classifier. Session-status delivery can
  // briefly leave the independent streaming hold asserted after the READY marker;
  // clear that transient state here so this helper cannot test two policies at once.
  sess._working = false;
  sess._claudeTuiFrameHoldUntil = 0;
  sess._waitingForInput = false;
  sess._lastResizeSentCols = baseCols;
  sess._lastResizeSentRows = baseRows;
  window.__rs.resize = [];
  const sent = window._sendTerminalResizeIfChanged(sess, s, 'spec', { cols, rows });
  return { sent: !!sent, frames: window.__rs.resize.filter((r) => r.id === s).length };
}, { s: sid, baseCols, baseRows, cols, rows });

// Under the v2 geometry-claim protocol, `_sendTerminalResizeIfChanged`
// (runtime-02.js:993-1019) now requires an ACCEPTED claim ack for a live-measured
// (real xterm/DOM fit) grid before ANY non-suppressed resize reaches the PTY — a claim
// this file's synthetic arbitrary-dims calls can never win, because the measurement
// ledger only recognizes a grid it actually measured via a real fit (recordFit), never
// the caller's opts.cols/rows (public/js/terminal-geometry-claim.js:65-104). That
// mandatory arbitration is orthogonal to what THIS file verifies (whether the belt-
// and-suspenders micro-rows-flap heuristic classifies a resize as suppressible), so
// assert at the claim layer instead of end-to-end: call
// the exact suppression predicate `_isAgentMicroRowsFlapDims` (index.html:8459, the
// call site inside `_sendTerminalResizeIfChanged` itself) directly, and separately
// confirm a non-suppressed request actually proceeds to request geometry ownership
// (`_terminalGeometryPendingResizeV2` gets set for these exact dims) rather than being
// silently dropped — the same "did it reach the PTY-bound path" intent the deleted
// `frames`/`sent` end-to-end assertions were checking for.
const checkMicroFlap = (page, sid, baseCols, baseRows, cols, rows) => page.evaluate(({ s, baseCols, baseRows, cols, rows }) => {
  const sess = window._ctmState.sessions.get(s);
  sess._working = false;
  sess._claudeTuiFrameHoldUntil = 0;
  sess._waitingForInput = false;
  sess._lastResizeSentCols = baseCols;
  sess._lastResizeSentRows = baseRows;
  sess._terminalGeometryPendingResizeV2 = null;
  window.__rs.resize = [];
  const isMicroFlap = window._isAgentMicroRowsFlapDims(sess, cols, rows);
  const sent = window._sendTerminalResizeIfChanged(sess, s, 'spec', { cols, rows });
  const frames = window.__rs.resize.filter((r) => r.id === s).length;
  const pending = sess._terminalGeometryPendingResizeV2;
  const reachedClaimLayer = sent === true
    || !!(pending && pending.opts && pending.opts.cols === cols && pending.opts.rows === rows);
  return { isMicroFlap, sent: !!sent, frames, reachedClaimLayer };
}, { s: sid, baseCols, baseRows, cols, rows });

async function newAgentSession(page) {
  const sid = await createSession(page, 'node', ['-e', "process.stdout.write('===READY===\\r\\n');setInterval(()=>{},60000);"]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForActivationSettled(page, sid);
  await instrument(page);
  return sid;
}

test('same-width <=3-row flap is suppressed for an agent TUI (no SIGWINCH)', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  // cols unchanged, rows -2: the chrome-flap signature.
  const r = await callSend(page, sid, 120, 40, 120, 38);
  expect(r.sent, 'micro-flap must NOT be sent').toBe(false);
  expect(r.frames, 'zero PTY resize frames for a micro rows-flap').toBe(0);
  // boundary: exactly the small-rows-delta (3) is still suppressed.
  const r3 = await callSend(page, sid, 120, 40, 120, 37);
  expect(r3.frames, '3-row flap still suppressed').toBe(0);
});

test('a real cols change IS sent (not a micro-flap)', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const r = await checkMicroFlap(page, sid, 120, 40, 110, 40);
  expect(r.isMicroFlap, 'a cols change must not be classified as a micro-flap').toBe(false);
  expect(r.reachedClaimLayer, 'a non-suppressed cols change must proceed toward the PTY').toBe(true);
});

test('a large (>3) rows delta IS sent', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const r = await checkMicroFlap(page, sid, 120, 40, 120, 34); // -6 rows
  expect(r.isMicroFlap, 'a deliberate >3-row change must not be classified as a micro-flap').toBe(false);
  expect(r.reachedClaimLayer, 'a non-suppressed >3-row change must proceed toward the PTY').toBe(true);
});

test('a fresh session with no baseline IS sized (not suppressed)', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const r = await checkMicroFlap(page, sid, 0, 0, 120, 38); // no prior sent dims
  expect(r.isMicroFlap, 'a session with no resize baseline must not be classified as a micro-flap').toBe(false);
  expect(r.reachedClaimLayer, 'first sizing must proceed toward the PTY').toBe(true);
});

test('a plain shell PTY is NOT suppressed for a small rows flap', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  await markAgent(page, sid, 'shell'); // re-tag as a plain shell
  const r = await checkMicroFlap(page, sid, 120, 40, 120, 38);
  expect(r.isMicroFlap, 'shells handle SIGWINCH natively and must never be classified as a micro-flap').toBe(false);
  expect(r.reachedClaimLayer, 'a non-suppressed shell resize must proceed toward the PTY').toBe(true);
});

test('a forced send punches through the micro-flap suppression', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  // `force: true` bypasses the stream-hold AND micro-flap heuristics at
  // their call sites in `_sendTerminalResizeIfChanged` (both gated on `!opts.force`) —
  // it does NOT and never did bypass the v2 geometry-claim ownership arbitration below
  // them (that block has no `force` exemption; a forced resize still must not conflict
  // with another owner). So "punches through the micro-flap suppression" now means: the
  // suppression check is never even reached/never drops the request — verified here by
  // confirming the request still proceeds to request geometry ownership for these exact
  // dims, the same live signal the other retargeted tests in this file use.
  const r = await page.evaluate((s) => {
    const sess = window._ctmState.sessions.get(s);
    sess._lastResizeSentCols = 120; sess._lastResizeSentRows = 40;
    sess._terminalGeometryPendingResizeV2 = null;
    window.__rs.resize = [];
    const sent = window._sendTerminalResizeIfChanged(sess, s, 'spec-force', { cols: 120, rows: 38, force: true });
    const frames = window.__rs.resize.filter((r) => r.id === s).length;
    const pending = sess._terminalGeometryPendingResizeV2;
    const reachedClaimLayer = sent === true
      || !!(pending && pending.opts && pending.opts.cols === 120 && pending.opts.rows === 38);
    return { sent: !!sent, frames, reachedClaimLayer };
  }, sid);
  expect(r.reachedClaimLayer, 'force must bypass the micro-flap suppression and proceed toward the PTY').toBe(true);
});
