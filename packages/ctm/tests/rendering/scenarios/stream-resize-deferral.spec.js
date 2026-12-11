// Regression: resizing the PTY (SIGWINCH) while an agent is actively streaming makes
// the TUI re-emit its in-flight message at a new width, leaving duplicate copies in
// scrollback (an earlier width's frame can't be erased once it scrolls into history).
// The client must DEFER the fit+resize during a stream, coalesce to the latest dims,
// and apply per StreamResizePolicy: a cols change (real user resize) applies on
// output-quiet or a bounded ~10s max-hold; a small rows-only delta (the status-driven
// chrome flap that baked duplicates) holds for deep quiet and
// CANCELS outright when the container bounces back. See _isSessionStreaming /
// _deferResizeDuringStream / _armStreamResizeQuietCheck / _applyPendingStreamResize.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openCTM(page);
});

// Wrap ws.send to record resize/reflow frames; reset the log.
async function instrument(page) {
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__rs = { resize: [], reflow: [] };
    if (!window.__rsOrig) window.__rsOrig = ws.send.bind(ws);
    ws.send = function (raw) {
      try {
        const m = JSON.parse(raw);
        if (m && m.type === 'resize') window.__rs.resize.push({ id: m.id, cols: m.cols, rows: m.rows, at: Date.now() });
        if (m && m.type === 'reflow') window.__rs.reflow.push({ id: m.id, cols: m.cols, rows: m.rows, redraw: !!m.redraw, at: Date.now() });
      } catch {}
      return window.__rsOrig(raw);
    };
  });
}
// Per-session views: the shared dev server restores other sessions whose own
// legitimate resizes (tab-steal + reactivation fits) would pollute global counts.
const getLog = (page, sid) => page.evaluate((s) => ({
  resize: window.__rs.resize.filter((r) => !s || r.id === s),
  reflow: window.__rs.reflow.filter((r) => !s || r.id === s),
}), sid || null);
// Pin _working with a non-writable property: the shared dev server broadcasts the
// session's REAL status (idle — the node mock is quiet) every few seconds, and a
// plain assignment gets clobbered mid-test, silently releasing the hold under test.
const setWorking = (page, sid, v) => page.evaluate(({ s, v }) => {
  const sess = window._ctmState.sessions.get(s);
  if (sess) Object.defineProperty(sess, '_working', { value: v, writable: false, configurable: true });
}, { s: sid, v });
// The hold is scoped to agent TUIs (plain shell PTYs get SIGWINCH immediately), so
// the node mock must present as a Claude session for the deferral paths to engage.
// Pinned through a `meta` accessor, like `_working` above: the server's sessions list
// (onSessionsList) REPLACES `s.meta` wholesale with its own view (`node` -> agentType
// 'shell') a few seconds after creation -- measured 3-13 s after the mark -- which would
// silently turn the hold off mid-test. Every replacement keeps the agent identity.
const markAgent = (page, sid) => page.evaluate((s) => {
  const sess = window._ctmState.sessions.get(s);
  if (!sess) return;
  const agent = { agentType: 'claude', cmd: '/usr/local/bin/claude' };
  let meta = { ...(sess.meta || {}), ...agent };
  Object.defineProperty(sess, 'meta', {
    configurable: true,
    get: () => meta,
    set: (v) => { meta = { ...(v || {}), ...agent }; },
  });
}, sid);
// Shrink the terminal container and request a fit (would SIGWINCH if not deferred).
// Re-activates the session first: on the shared dev server a deferred-restore stub
// can steal the active tab mid-test, and fitActiveTerminal no-ops on stubs.
const triggerResize = (page, sid, width, height) => page.evaluate(({ s }) => {
  if (window._ctmState.activeTab !== s && typeof window.activateTab === 'function') window.activateTab(s);
  const sess = window._ctmState.sessions.get(s);
  window.__preCols = sess ? sess.term.cols : 0;
  window.__preRows = sess ? sess.term.rows : 0;
}, { s: sid }).then(() => page.setViewportSize({ width, height: height || 900 }))
  .then(() => page.evaluate(() => { if (window.fitActiveTerminal) window.fitActiveTerminal(); }));

// The streaming hold's contract starts at an ESTABLISHED PTY grid. A fresh session's first
// grid goes out as a geometry CLAIM; the claim ACK replays the first real `resize` through
// _sendTerminalResizeIfChanged, which writes the `_lastResizeSentCols/Rows` baseline, and only
// then does the hold engage (before that a fresh session is exempt and a flap goes straight to
// the PTY). The flap can leave the ws.send inside that handshake window under load. Wait for the
// real state, not a wall-clock stand-in.
const waitForPtyGridEstablished = (page, sid) => expect.poll(() => page.evaluate((s) => {
  const x = window._ctmState.sessions.get(s);
  return !!(x && Number(x._lastResizeSentCols) > 0 && Number(x._lastResizeSentRows) > 0);
}, sid), { message: 'PTY grid established (first resize sent; the streaming hold only engages after the claim ACK)' }).toBe(true);

// The stream-resize poll is the ONLY path that can apply or drop a held resize, and it re-arms its own
// timer on every decision it does not resolve (`_armStreamResizeQuietCheck`, index.html;
// CLAUDE_TUI_DEFERRED_FIT_RETRY_MS = 500). `_pendingStreamResize` and `_streamResizeQuietTimer` are
// always in step: an armed handle means a poll is coming, both null means the client resolved the
// queued resize (applied/dropped) and nothing further will happen on its own. One completed decision is
// therefore observable as the "next scheduler tick observed through its own event": the poll re-armed
// with a different, non-null handle, or the pending went away. A hold is proven against the decisions
// that could have released it, never against elapsed time, and the wait never outlives the queue
// it is watching.
const readStreamResizeState = (page, sid) => page.evaluate((s) => {
  const session = window._ctmState.sessions.get(s);
  return {
    handle: session && session._streamResizeQuietTimer ? Number(session._streamResizeQuietTimer) : 0,
    pending: !!(session && session._pendingStreamResize),
  };
}, sid);

// One completed poll. Returns false once the client has resolved the queued resize (or nothing was
// queued): there is then no further decision to observe and the caller's assertions are the verdict.
// True means the poll re-armed, i.e. the hold survived this decision.
async function waitForStreamResizeDecision(page, sid) {
  const seen = await readStreamResizeState(page, sid);
  if (!seen.pending) return false;
  await page.waitForFunction(({ s, seen: was }) => {
    const session = window._ctmState.sessions.get(s);
    const handle = session && session._streamResizeQuietTimer ? Number(session._streamResizeQuietTimer) : 0;
    const pending = !!(session && session._pendingStreamResize);
    // The poll nulls its handle for the length of its own body, so a non-null handle is not enough on
    // its own: it must differ from the one we observed.
    return !pending || (handle > 0 && handle !== was.handle);
  }, { s: sid, seen });
  return (await readStreamResizeState(page, sid)).pending;
}

// Observe up to `decisions` completed polls, stopping early if the client resolves the queue.
// Returns true only when every one of them was survived.
async function waitForStreamResizeDecisions(page, sid, decisions) {
  for (let i = 0; i < decisions; i += 1) {
    if (!(await waitForStreamResizeDecision(page, sid))) return false;
  }
  return true;
}

// The deferral chokepoint refused the send and queued it: that queued entry IS the state the
// "no resize" assertions below read. Waiting for it (and then for `decisions` survived polls) proves
// the hold engaged and outlived the only path that could have applied it.
async function waitForStreamResizeHold(page, sid, decisions) {
  await page.waitForFunction((s) => {
    const session = window._ctmState.sessions.get(s);
    return !!(session && session._pendingStreamResize);
  }, sid);
  const held = await waitForStreamResizeDecisions(page, sid, decisions);
  expect(held, `the held resize survives ${decisions} completed stream-resize polls`).toBe(true);
}

test('mid-stream container-narrow on an agent TUI is deferred, then fits the pane at quiet', async ({ page }) => {
  // Fit-the-pane defers a narrow WHILE streaming (narrowing mid-turn would clear/disrupt
  // the in-flight output — same philosophy as the stream-resize deferral), so no SIGWINCH
  // mid-stream; then at output-quiet the deferred narrow APPLIES — the grid fits the pane
  // and the user-fit path clears scrollback + redraws clean (no strand).
  test.setTimeout(45000);
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  // Begin "streaming", then narrow the layout mid-stream.
  await setWorking(page, sid, true);
  await triggerResize(page, sid, 760);

  // While streaming: no SIGWINCH (deferral hold). The hold is proven against the client's own
  // decisions (the queued entry + two completed stream-resize polls), not against 800 ms of delay;
  // the send log is read after them.
  await waitForStreamResizeHold(page, sid, 2);
  let log = await getLog(page, sid);
  expect(log.resize, 'no resize during stream: ' + JSON.stringify(log)).toHaveLength(0);

  // Stream ends -> output quiet -> the deferred narrow APPLIES: fit-the-pane narrows the
  // grid to the pane and sends the narrowing resize (the user-fit path also clears
  // scrollback + redraws clean). Legacy pin would keep the width — see the flag-off path.
  const pre = await page.evaluate(() => window.__preCols);
  await setWorking(page, sid, false);
  // The narrowing resize on the wire is the state the assertions below read.
  await expect.poll(async () => (await getLog(page, sid)).resize.filter((r) => r.cols < pre).length,
    { message: 'a narrowing resize is applied at quiet' }).toBeGreaterThan(0);
  log = await getLog(page, sid);
  const post = await page.evaluate((s) => window._ctmState.sessions.get(s).term.cols, sid);
  expect(post, 'agent grid narrowed to fit the pane after quiet (pre=' + pre + ' post=' + post + ')').toBeLessThan(pre);
  expect(log.resize.filter((r) => r.cols < pre).length, 'a narrowing resize is applied at quiet: ' + JSON.stringify(log)).toBeGreaterThan(0);
});

test('continuous-stream container-narrow on an agent TUI never opens a width gap (pinned)', async ({ page }) => {
  // The old design closed the PTY/viewer gap by applying the narrow promptly (which
  // still reflowed scrollback). The pin closes it by never narrowing: the grid stays
  // == the PTY (both wide), so there is no gap and no lossy reflow — even
  // under a sustained stream where the deferred-apply would otherwise fire.
  test.setTimeout(45000);
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  await setWorking(page, sid, true); // never clears — output never goes quiet
  await triggerResize(page, sid, 760); // a real cols-narrow request

  // Well past the coalesce/apply window: the grid is STILL pinned at its width and no narrowing
  // SIGWINCH was sent — the agent and the PTY never diverge in width. Six completed stream-resize
  // decisions (>= the 1500 ms real max-hold, STREAM_RESIZE_MAX_HOLD_MS) are what "well past" means
  // here; the verdict is the pinned grid and the empty send log, never elapsed time.
  await waitForStreamResizeHold(page, sid, 6);
  const pre = await page.evaluate(() => window.__preCols);
  const post = await page.evaluate((s) => window._ctmState.sessions.get(s).term.cols, sid);
  const log = await getLog(page, sid);
  expect(post, 'agent grid pinned (pre=' + pre + ' post=' + post + ')').toBe(pre);
  expect(log.resize.filter((r) => r.cols < pre), 'no narrowing SIGWINCH: ' + JSON.stringify(log)).toHaveLength(0);
});

test('small rows-only flap that bounces back mid-stream never SIGWINCHes', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  await setWorking(page, sid, true);
  // The live bug's shape: status-driven chrome shrinks the container ~2 rows...
  await triggerResize(page, sid, 1400, 870);
  await waitForStreamResizeHold(page, sid, 2);
  // ...then it bounces back a little later.
  await triggerResize(page, sid, 1400, 900);

  // THE contract: the whole oscillation reaches the PTY zero times while streaming.
  // (An exact-equality bounce drops the pending outright; a 1-row measurement
  // residual correctly stays HELD instead — either way, no mid-stream SIGWINCH.)
  // Both halves are observed through the client's own decisions (up to five completed polls, fewer if
  // the client resolves the pending outright), not through 2.5 s of delay.
  await waitForStreamResizeDecisions(page, sid, 5);
  let log = await getLog(page, sid);
  expect(log.resize, 'zero mid-stream resizes for a bounced rows flap: ' + JSON.stringify(log)).toHaveLength(0);

  // Stream ends -> the pending resolves (drop or one settle-time fit), promptly.
  await setWorking(page, sid, false);
  await expect.poll(async () => page.evaluate((s) => !!window._ctmState.sessions.get(s)._pendingStreamResize, sid))
    .toBe(false);
  log = await getLog(page, sid);
  expect(log.resize.length, 'at most one settle-time fit after the stream ends: ' + JSON.stringify(log)).toBeLessThanOrEqual(1);
});

test('sustained small rows-only flap holds well past the old 1.5s cap while streaming', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  await setWorking(page, sid, true);
  await triggerResize(page, sid, 1400, 870); // ~2 rows shorter, cols unchanged

  // Past the real-resize max-hold (1.5s): a chrome-flap-shaped change must STILL be held — these are
  // exactly the resizes that baked duplicate scrollback blocks. The old cap fired on the poll tick
  // where queuedAt+1500 had elapsed, so six completed polls (>= 3 s at the 500 ms retry) are the
  // load-independent form of "well past the cap": the hold is judged by the decisions that
  // could have released it, never by elapsed time.
  await waitForStreamResizeHold(page, sid, 6);
  const log = await getLog(page, sid);
  expect(log.resize, 'rows-only flap never reaches the PTY mid-stream: ' + JSON.stringify(log)).toHaveLength(0);
  const pending = await page.evaluate((s) => !!window._ctmState.sessions.get(s)._pendingStreamResize, sid);
  expect(pending, 'still pending (waiting for deep quiet)').toBe(true);

  // Turn ends -> deep output-quiet (15s since READY) satisfied -> applies.
  await setWorking(page, sid, false);
  await expect.poll(async () => (await getLog(page, sid)).resize.length)
    .toBe(1);
});

test('idle resize is applied immediately (no regression)', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await createSession(page, 'node', ['-e', `
    process.stdout.write('===READY===\\r\\n');
    setInterval(()=>{},60000);
  `]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  // The session's own first grid (send baseline) is the state the instrumented log is read against
  // (a settled baseline): once it is out, every resize recorded below is this test's own trigger, not the
  // activation fit — the settle delay this used to be is gone.
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  // Not streaming -> resize should go out promptly (no deferral).
  await triggerResize(page, sid, 760);
  await expect.poll(async () => (await getLog(page, sid)).resize.length, { message: 'idle resize sent immediately' })
    .toBeGreaterThanOrEqual(1);
});

// The narrow an agent TUI owes while it streams is held
// for the whole stream, then applied within a bounded time even though output keeps arriving
// (keystroke echo / a status ticker must not starve the owed fit).
const OUTPUT_EVERY_300MS = `
  process.stdout.write('===READY===\\r\\n');
  setInterval(() => process.stdout.write('.'), 300);
`;
const termCols = (page, sid) => page.evaluate((s) => window._ctmState.sessions.get(s).term.cols, sid);
// The session's own last terminal write (runtime-10.js): the client's record that output arrived,
// used below as a structural proof that a release happened while output was still flowing.
const lastTerminalWriteAt = (page, sid) => page.evaluate((s) => {
  const sess = window._ctmState.sessions.get(s);
  return Number(sess && sess._lastTerminalWriteAt || 0);
}, sid);
const proposalCols = (page, sid) => page.evaluate((s) => {
  const sess = window._ctmState.sessions.get(s);
  const d = sess.fitAddon.proposeDimensions();
  return d ? d.cols : 0;
}, sid);

test('an owed narrow is held while streaming, then applied within 8 s while output keeps arriving', async ({ page }) => {
  test.setTimeout(60000);
  const sid = await createSession(page, 'node', ['-e', OUTPUT_EVERY_300MS]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);

  const outputAtStart = await lastTerminalWriteAt(page, sid);
  await setWorking(page, sid, true);
  await triggerResize(page, sid, 760);
  const pre = await page.evaluate(() => window.__preCols);
  // Sample the grid across the client's own decisions: seven completed stream-resize polls (>= the
  // 1500 ms max-hold) must not move it. The count of decisions is the invariant, not
  // 3.5 s of wall clock.
  for (let i = 0; i < 7; i += 1) {
    await waitForStreamResizeDecisions(page, sid, 1);
    expect(await termCols(page, sid), 'grid pinned while streaming').toBe(pre);
  }
  expect((await getLog(page, sid)).resize.filter((r) => r.cols < pre), 'no narrowing resize while streaming').toHaveLength(0);

  await setWorking(page, sid, false);
  await expect.poll(async () => (await termCols(page, sid)) === (await proposalCols(page, sid)), { intervals: [250] })
    .toBe(true);
  expect(await termCols(page, sid)).toBeLessThan(pre);
  // Structural proof of the property this case is named for: output kept arriving across the whole
  // run (the mock writes every 300 ms), so the release above is not an output-quiet apply.
  expect(await lastTerminalWriteAt(page, sid), 'output kept arriving through the owed fit')
    .toBeGreaterThan(outputAtStart);
});

test('abuse: pane width changes every 2 s through a stream that ends; the grid ends on the pane with no sideways scroll', async ({ page }) => {
  test.setTimeout(120000);
  const sid = await createSession(page, 'node', ['-e', OUTPUT_EVERY_300MS]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  await waitForPtyGridEstablished(page, sid);
  await instrument(page);
  const startCols = await termCols(page, sid);

  await setWorking(page, sid, true);
  let workingEndedAt = 0;
  // The abuse is a COUNT of resize cycles, decided by the client itself, not a wall-clock loop
  // of elapsed time: 29 cycles is what the old 58 s / 2 s pacing produced and the stream ends at cycle 10
  // (the old 20 s mark). Every cycle waits for one completed stream-resize poll -- the only path that
  // can apply or drop the hold. A cycle whose target repeats the dims already sent is a legitimate
  // no-op (nothing is owed on the wire), so the per-cycle wait is on the client's decision, never on a
  // frame count; the contract assertions after the loop are the verdict.
  const ABUSE_CYCLES = 29;
  const STREAM_END_CYCLE = 10;
  for (let i = 0; i < ABUSE_CYCLES; i += 1) {
    if (i === STREAM_END_CYCLE) {
      await setWorking(page, sid, false);
      workingEndedAt = Date.now();
    }
    await triggerResize(page, sid, i % 2 === 0 ? 760 : 1400);
    await waitForStreamResizeDecisions(page, sid, 1);
  }
  // Last width is whatever the loop left; let the owed fit land.
  await expect.poll(async () => (await termCols(page, sid)) === (await proposalCols(page, sid)), { intervals: [250] })
    .toBe(true);
  const log = await getLog(page, sid);
  expect(log.resize.filter((r) => r.at < workingEndedAt && r.cols < startCols), 'no narrowing resize while working: ' + JSON.stringify(log.resize))
    .toHaveLength(0);
  const scrollLeft = await page.evaluate((s) => {
    const el = window._ctmState.sessions.get(s).container.querySelector('.xterm');
    return el ? el.scrollLeft : 0;
  }, sid);
  expect(scrollLeft).toBe(0);
});
