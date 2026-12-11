// @ts-check
// Render reconciler scenarios.
//
// Validates the client-side render self-evaluation wired into index.html:
//   - heartbeat frames carry the server's authoritative {fp, seq}
//   - the client computes the SAME fingerprint over its xterm grid
//   - on divergence (and only when caught up + quiescent) it requests ONE
//     'reconcile' snapshot, which the server answers authoritatively
//   - the proactive self-redraw band-aid is gone (no spontaneous rewrite of
//     idle content)
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, waitForTerminalActivationSettled,
  getTerminalText, screenshotTerminal, installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Count non-overlapping occurrences of `needle` in `haystack`.
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

// An earlier failure could not say
// whether the marker was lost to a wrong grid geometry or to a reconcile replay, so the message
// carries the geometry captured right BEFORE the corruption write. Messages only -- no wait,
// timeout or control flow is touched.
const bounded = (text, limit = 2000) => {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit)}... [truncated ${value.length - limit} chars]` : value;
};

function boundedJson(value, limit = 2000) {
  return bounded(JSON.stringify(value), limit);
}

// Every client heal is report-only -- it writes ONE terminal-render-divergence client-diag
// row (with a `site`) and sends no reflow / reconcile / keyframe-req. This spy records exactly those
// outgoing messages so a test can assert the row and the absence of any recovery send.
async function installRecoveryWireSpy(page) {
  await page.evaluate(() => {
    window.__ctmRecoveryWire = [];
    if (window.__ctmRecoveryWireHooked) return;
    window.__ctmRecoveryWireHooked = true;
    const origSend = window.WebSocket.prototype.send;
    window.WebSocket.prototype.send = function (data) {
      try {
        const msg = JSON.parse(data);
        const isRecovery = msg && ['reflow', 'reconcile', 'keyframe-req'].includes(msg.type);
        const isRow = msg && msg.type === 'client-diag' && msg.event === 'terminal-render-divergence';
        if (isRecovery || isRow) {
          window.__ctmRecoveryWire.push({
            type: msg.type, id: msg.id, redraw: !!msg.redraw,
            // `reason` names WHICH path asked (wire field, runtime-16.js:39) and
            // `event` names the row kind, so a caller can pin the convergence keyframe
            // (`surface-digest-mismatch`) rather than only the fact that some request was sent.
            reason: typeof msg.reason === 'string' ? msg.reason : '',
            event: typeof msg.event === 'string' ? msg.event : '',
            site: msg.details && msg.details.site, trigger: msg.details && msg.details.trigger,
          });
        }
      } catch (_) { /* non-JSON frame */ }
      return origSend.apply(this, arguments);
    };
  });
}

async function recoveryWire(page, id) {
  return page.evaluate((sid) => (window.__ctmRecoveryWire || []).filter((m) => m.id === sid), id);
}

// The surface-convergence path's own request, read off the same page→server spy. The
// record carries the request's `reason`, so the default-path test pins WHICH path asked
// (`surface-digest-mismatch`, 02-note-episode.js:744) and not merely that one did.
async function surfaceConvergeKeyframeCount(page, id) {
  return page.evaluate((sid) => (window.__ctmRecoveryWire || [])
    .filter((m) => m.id === sid && m.type === 'keyframe-req' && m.reason === 'surface-digest-mismatch')
    .length, id);
}

async function keyframeRequests(page, id) {
  return page.evaluate((sid) => (window.__ctmRecoveryWire || [])
    .filter((m) => m.id === sid && m.type === 'keyframe-req'), id);
}

// --- Barriers: the events each removed waitForTimeout() stood in for -----------------------------
// Every wait below is a poll on the state the NEXT assertion in the test reads, with no explicit
// deadline: it is bounded only by the calling test's own hang guard (playwright.config.js:24
// `timeout: 60000`, plus the per-test test.setTimeout(N) where a test raises it). None of them
// reads or compares an elapsed duration.

// The client's terminal write pipeline for this session has drained and painted, with no
// restore/snapshot apply still in flight. `window._ctmGetTerminalRenderState` (runtime-15.js:841)
// is the write pipeline's own read of that state.
async function waitForTerminalRenderQuiescent(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    const render = window._ctmGetTerminalRenderState?.(sid) || {};
    if (render.chunking || render.scheduled || render.queuedChars || render.pendingWriteCount) return false;
    return !render.snapshotPending && !render.interimPending;
  }, sessionId);
}

// The steady state the divergence cases start from: the writer has drained AND the server's
// output-quiet fingerprint heartbeat has been handled for this session at the client's CURRENT dims
// (`onHeartbeat`, index.html:20942, sets _serverFp/_serverFpCols/_serverFpRows and runs
// _maybeReconcile synchronously). Dims matter: _maybeReconcile's dims guard (index.html:21077)
// early-returns while the server's measurement is still at a stale width, so a divergence forced
// before they match would exercise a different branch than the one under test.
async function waitForHeartbeatSteadyState(page, sessionId) {
  await waitForTerminalRenderQuiescent(page, sessionId);
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    if (s._serverFp == null || s._serverFpCols == null || s._serverFpRows == null) return false;
    return s._serverFpCols === s.term.cols && s._serverFpRows === s.term.rows;
  }, sessionId);
}

// The client's applied-position state: the numeric frame seq the last accepted frame carried
// (`_contentAppliedSeq`; index.html:19132 seeds _localSeq from it and the heartbeat adoption at
// index.html:20738 re-reads it), once the write pipeline has drained. This is exactly the value the
// stale-snapshot case reads back as `seqInfo.frameSeq` before it builds a behind-the-guard marker.
async function waitForFrameSeqApplied(page, sessionId) {
  await waitForTerminalRenderQuiescent(page, sessionId);
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    return Number(s._contentAppliedSeq || s._stateSyncLastRenderedSeq || 0) > 0;
  }, sessionId);
}

// Count the client's periodic idle self-check ticks (FINGERPRINT_SELFCHECK_INTERVAL_MS = 3000,
// index.html:21479) per session, by wrapping the probe recorder those ticks report through
// (_recordTerminalReconcileProbe, runtime-16.js:1187). The timer is report-only,
// so a tick is exactly the periodic production event an idle redraw WOULD run on, and it fires on
// its own schedule -- counting ticks never depends on how long anything took. Installed once/page.
async function watchSelfCheckTicks(page) {
  await page.evaluate(() => {
    if (window.__ctmSelfCheckTicks) return;
    const orig = window._recordTerminalReconcileProbe;
    if (typeof orig !== 'function') throw new Error('_recordTerminalReconcileProbe is not a global');
    const ticks = Object.create(null);
    window._recordTerminalReconcileProbe = function (s, id, probe) {
      if (probe && probe.reason === 'selfcheck' && id) ticks[id] = (ticks[id] || 0) + 1;
      return orig.apply(this, arguments);
    };
    window.__ctmSelfCheckTicks = ticks;
  });
}

// Barrier for "nothing rewrites this idle buffer": wait until the client has handled `count` of
// its own periodic self-check ticks (a later ordered event on the same channel). The wait ends on
// the ticks themselves; no delay is produced and no duration is compared.
async function waitForSelfCheckTicks(page, sessionId, count) {
  await watchSelfCheckTicks(page);
  await page.waitForFunction(({ sid, want }) => (window.__ctmSelfCheckTicks?.[sid] || 0) >= want,
    { sid: sessionId, want: count });
}

// Count the recovery replies this page RECEIVES per session: a reconcile/reflow/snapshot request is
// answered on the same socket by a 'snapshot' frame, or -- when the state-sync route owns recovery
// (runtime-05.js:5) -- by authoritative 'frame'/'frame-v2' pushes. The wrapper runs the app's own
// onmessage first, so a count advances only once that reply has been HANDLED. Installed once/page.
async function watchRecoveryReplies(page) {
  await page.evaluate(() => {
    if (window.__ctmRecoveryReplies) return;
    const ws = window._ctmState.ws;
    const orig = ws.onmessage;
    const counts = Object.create(null);
    ws.onmessage = function (event) {
      try {
        return orig.apply(this, arguments);
      } finally {
        try {
          const msg = JSON.parse(event.data);
          if (msg && msg.id && (msg.type === 'snapshot' || msg.type === 'frame' || msg.type === 'frame-v2')) {
            counts[msg.id] = (counts[msg.id] || 0) + 1;
          }
        } catch (_) { /* non-JSON frame */ }
      }
    };
    window.__ctmRecoveryReplies = counts;
  });
}

async function recoveryReplyCount(page, sessionId) {
  await watchRecoveryReplies(page);
  return page.evaluate((sid) => (window.__ctmRecoveryReplies || {})[sid] || 0, sessionId);
}

// The request/reply round trip IS the ordered-channel event: the reply to the request this
// test just sent is what proves the round trip completed.
async function waitForRecoveryReplyAfter(page, sessionId, repliesBefore) {
  await watchRecoveryReplies(page);
  await page.waitForFunction(({ sid, before }) => ((window.__ctmRecoveryReplies || {})[sid] || 0) > before,
    { sid: sessionId, before: repliesBefore });
}

// One beat of the SAME guarded path the product's own heartbeat/self-check drives. Returns true
// once this page's send spy holds a terminal-render-divergence row for the session (optionally for
// one `site`), so expect.poll can wait on the recorded row itself.
async function driveReconcileBeat(page, sessionId, site) {
  return page.evaluate(({ id, wantSite }) => {
    const s = window._ctmState.sessions.get(id);
    if (!s) return false;
    // decide() defers while localSeq (numeric frame seq) is behind serverSeq (heartbeat
    // "<bytes>:<life>"); with the byte path retired, nothing closes that gap at lifecycle
    // 0. Caught-up is set explicitly, exactly as the sibling heal specs do.
    s._localSeq = s._serverSeq;
    window._ctmMaybeReconcile(s, id, 'selfcheck');
    const rows = (window.__ctmRecoveryWire || [])
      .filter((m) => m.id === id && m.type === 'client-diag')
      .concat((window.__ctmRestoreSends || []).filter((m) => m.id === id && m.type === 'divergence-row'));
    return rows.some((m) => !wantSite || m.site === wantSite);
  }, { id: sessionId, wantSite: site });
}

test.describe('Render reconciler', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('no self-redraw after output stops', async ({ page }) => {
    test.setTimeout(60000);
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("SUMMARY_LINE_ABC\\n> "); setInterval(()=>{},1e9)',
    ]);
    await waitForTerminalOutput(page, 'SUMMARY_LINE_ABC', { sessionId: sid });
    // Let the writer flush and paint -- the state `first` below reads.
    await waitForTerminalRenderQuiescent(page, sid);

    // The property under test is an ABSENCE, so record the writes themselves: every rewrite of this
    // buffer (a proactive snapshot, a RIS-reset restore, a reflow replay) goes through term.write.
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      window.__idleBufferWrites = [];
      s.__idleBufferOrigWrite = s.term.write.bind(s.term);
      s.term.write = function (data, cb) {
        window.__idleBufferWrites.push(typeof data === 'string' ? data : String(data));
        return s.__idleBufferOrigWrite(data, cb);
      };
    }, sid);

    const first = await getTerminalText(page, sid);
    expect(first).toContain('SUMMARY_LINE_ABC');

    // Idle. With the proactive-snapshot self-redraw removed, the buffer must NOT be
    // rewritten under the user — the summary + prompt stay put. A barrier, not 10s of wall clock:
    // the client's own periodic self-check ticks (the production event an idle redraw would run on)
    // are handled three times, and not one of them wrote a byte to this terminal.
    await waitForSelfCheckTicks(page, sid, 3);
    await waitForTerminalRenderQuiescent(page, sid);
    expect(await page.evaluate(() => window.__idleBufferWrites), 'an idle buffer is never rewritten').toEqual([]);

    const second = await getTerminalText(page, sid);
    expect(second).toContain('SUMMARY_LINE_ABC');
    // Prompt row preserved (no spontaneous reflow that drops the trailing prompt).
    expect(second).toContain('>');

    // Stability: the meaningful lines (trailing whitespace ignored) are unchanged.
    const meaningful = (t) => t.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.length).join('\n');
    expect(meaningful(second)).toBe(meaningful(first));

    try { await screenshotTerminal(page, sid); } catch {}
  });

  // The LEGACY flash path. The shipped default is the whole-surface convergence
  // keyframe (the sibling test below), which heals an out-of-band corruption before
  // this flash episode can form -- so this test turns that path OFF for this page. The flag is a page
  // global re-read on every hello (index.html:4113), and the steady state below is reached after the
  // page's hello, so the per-page override is exact.
  test('out-of-band buffer divergence is reported as a divergence row and stays on screen until a real frame (legacy flash path, surface convergence off)', async ({ page }) => {
    test.setTimeout(60000);
    // `cat` echoes stdin so we can (a) seed authoritative content the server's
    // fingerprint knows about, and (b) later emit a tiny output burst to trigger
    // a fresh heartbeat — the server's fingerprint heartbeat is output-quiet
    // driven (FINGERPRINT_QUIET_FLOOR_MS after the last byte), so a purely
    // client-side corruption is reconciled on the NEXT heartbeat, which the
    // output burst provokes.
    // The plain reconcile send is deleted, so an out-of-band divergence is REPORTED, not
    // erased. The session echoes stdin like `cat` and, on a line containing OVERWRITE, paints a real
    // frame over the home row so the test can prove the corruption leaves only when output does.
    const sid = await createSession(page, 'node', ['-e',
      'process.stdin.on("data",d=>{const m=String(d);'
      + 'if(m.includes("OVERWRITE"))process.stdout.write("\\x1b[1;1H\\x1b[2KREAL_FRAME_OVERWRITE");'
      + 'else process.stdout.write(m)});setInterval(()=>{},1e9)']);
    // The wire spy goes on only once the session's own activation restore has settled: that restore
    // is a request the "no recovery send" assertion below must not read as a divergence send.
    await waitForTerminalActivationSettled(page, sid);
    await installRecoveryWireSpy(page);
    // Hello is done; take the convergence path out of this page for the rest of the test. Read
    // again at the beat below, so a reconnect inside the test (which would restore the server default)
    // cannot silently re-enable it.
    await page.evaluate(() => { window.CTM_STATE_SYNC_SURFACE_CONVERGE = false; });
    expect(await page.evaluate(() => window.CTM_STATE_SYNC_SURFACE_CONVERGE)).toBe(false);
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'RECONCILE_MARKER_XYZ\n' }));
    }, sid);
    await waitForTerminalOutput(page, 'RECONCILE_MARKER_XYZ', { sessionId: sid });
    // Reach a quiescent, caught-up steady state (client resize settled, first
    // heartbeat delivered, measured at the client's dims) before we diverge.
    await waitForHeartbeatSteadyState(page, sid);

    const before = await getTerminalText(page, sid);
    expect(before).toContain('RECONCILE_MARKER_XYZ');

    // Geometry AS OF the pre-corruption steady state: the assertion at the end of this
    // test needs to know which grid the marker was written on.
    const preCorruptionGeometry = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const term = s && s.term;
      const buffer = term && term.buffer.active;
      return {
        rows: term ? term.rows : null,
        cols: term ? term.cols : null,
        bufferLength: buffer ? buffer.length : null,
        baseY: buffer ? buffer.baseY : null,
        viewportY: buffer ? buffer.viewportY : null,
      };
    }, sid);
    const preCorruptionText = bounded(before);

    // Corrupt ONLY the rendered xterm buffer, out-of-band from the server, at the
    // HOME row (row 0). The marker + cat's echo live near the bottom, so a later
    // output burst (appended at the cursor) cannot itself overwrite this — only a
    // true authoritative reconcile/snapshot replay can erase it. The server's
    // fingerprint will no longer match the client grid.
    const corrupted = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      s.term.write('\x1b[1;1H@@@CORRUPT@@@');
      return true;
    }, sid);
    expect(corrupted).toBe(true);

    // The corruption is now visible in the buffer.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('@@@CORRUPT@@@')) return true;
      }
      return false;
    }, sid);

    // Provoke a fresh fingerprint heartbeat with a tiny output burst. The server
    // recomputes its authoritative fp; the client compares it against its (now
    // corrupted) grid, sees a mismatch while caught-up + quiescent, and requests
    // ONE reconcile snapshot.
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'RECONCILE_NUDGE_BURST\n' }));
    }, sid);

    // "A real divergence stays on screen until the next output or a manual Reload". The
    // client detects the mismatch (caught-up + quiescent, persisting across the self-check ticks until
    // the flash-loop breaker trips) and records exactly ONE terminal-render-divergence row for the
    // episode; it requests no reflow / reconcile / keyframe.
    // The 3s self-check timer is report-only (it no longer calls _maybeReconcile), so the
    // real _maybeReconcile is driven directly: damping beats, the 1s persistence confirm, then the
    // flash-loop breaker trips on the 3rd in-window event and records the (single) episode row.
    // expect.poll runs one beat per attempt and waits on the row itself -- the state the assertions
    // below read -- so the beat spacing is the poll's, never a sleep of ours.
    // The flag is re-read on every hello; assert it is STILL off at the beat, so a reconnect
    // (which would restore the server's default ON and heal the corruption first) cannot pass silently.
    expect(await page.evaluate(() => window.CTM_STATE_SYNC_SURFACE_CONVERGE)).toBe(false);
    await expect.poll(() => driveReconcileBeat(page, sid)).toBe(true);
    // Give any (wrongly) surviving requester its chance, then count. Every recovery action
    // _maybeReconcile can take is synchronous inside a beat, so the two self-check ticks that follow
    // the recorded episode -- the client's own periodic idle events, the channel a survivor would
    // use -- are the barrier; no fixed 4s window is read.
    await waitForSelfCheckTicks(page, sid, 2);
    const wire = await recoveryWire(page, sid);
    const rows = wire.filter((m) => m.type === 'client-diag');
    expect(rows, JSON.stringify(wire)).toHaveLength(1);
    expect(rows[0].site, JSON.stringify(wire)).toBe('_maybeReconcile.flash');
    expect(wire.filter((m) => m.type !== 'client-diag'), JSON.stringify(wire)).toEqual([]);

    // The corruption is STILL on screen (nothing erased it), and the real marker is intact.
    const stillCorrupt = await getTerminalText(page, sid);
    expect(stillCorrupt).toContain('@@@CORRUPT@@@');
    expect(
      stillCorrupt,
      `RECONCILE_MARKER_XYZ gone after the divergence episode; geometry before the corruption write: `
        + `${boundedJson(preCorruptionGeometry)}; pre-corruption buffer text: ${preCorruptionText}`,
    ).toContain('RECONCILE_MARKER_XYZ');

    // A real frame (PTY output that paints the home row) overwrites it -- the only way it leaves.
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'OVERWRITE\n' }));
    }, sid);
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      let hasReal = false;
      let hasCorrupt = false;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text.includes('@@@CORRUPT@@@')) hasCorrupt = true;
        if (text.includes('REAL_FRAME_OVERWRITE')) hasReal = true;
      }
      return hasReal && !hasCorrupt;
    }, sid);
    const after = await getTerminalText(page, sid);
    expect(after).not.toContain('@@@CORRUPT@@@');
    expect(after).toContain('REAL_FRAME_OVERWRITE');

    try { await screenshotTerminal(page, sid); } catch {}
  });

  // The SHIPPED default -- whole-surface convergence ON.
  // The legacy flash path
  // above is the flag-off half; this is the half production runs. The SAME out-of-band corruption is
  // detected by the quiet-window whole-surface digest compare, which sends ONE keyframe-req
  // (reason `surface-digest-mismatch`, 02-note-episode.js:744) and the answering keyframe rewrites
  // the surface, erasing the corruption while the real marker survives.
  test('out-of-band buffer divergence heals via one surface-digest keyframe (default convergence path)', async ({ page }) => {
    test.setTimeout(60000);
    const sid = await createSession(page, 'cat', []);
    // The wire spy goes on only once the session's own activation restore has settled: that restore
    // is a request the "exactly one keyframe-req" assertion below must not read as a convergence send.
    await waitForTerminalActivationSettled(page, sid);
    await installRecoveryWireSpy(page);
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'RECONCILE_MARKER_XYZ\n' }));
    }, sid);
    await waitForTerminalOutput(page, 'RECONCILE_MARKER_XYZ', { sessionId: sid });
    // Reach a quiescent, caught-up steady state (client resize settled, first heartbeat delivered,
    // measured at the client's dims) before we diverge.
    await waitForHeartbeatSteadyState(page, sid);

    const before = await getTerminalText(page, sid);
    expect(before).toContain('RECONCILE_MARKER_XYZ');

    // Corrupt ONLY the rendered xterm buffer, out-of-band from the server, at the HOME row (row 0) --
    // the identical write the legacy test above makes. The marker + cat's echo live near the bottom,
    // so a later output burst (appended at the cursor) cannot itself overwrite this: only an
    // authoritative full-surface keyframe can erase it.
    const corrupted = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      s.term.write('\x1b[1;1H@@@CORRUPT@@@');
      return true;
    }, sid);
    expect(corrupted).toBe(true);

    // The corruption is now visible in the buffer.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('@@@CORRUPT@@@')) return true;
      }
      return false;
    }, sid);

    // Provoke one content frame. The convergence check is armed from a frame's own rendered() edge
    // (02-note-episode.js:783-800) and fires after SURFACE_CONVERGE_QUIET_MS (400 ms) of quiet, so
    // without a fresh frame the corruption would never be digested. Nothing about the corruption is
    // told to the server; the burst is ordinary echoed input.
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'CONVERGE_NUDGE_BURST\n' }));
    }, sid);

    // (a) The convergence path asks ONCE and names itself. expect.poll waits on the recorded request
    // itself -- the state the assertions read -- never on a clock.
    await expect.poll(() => surfaceConvergeKeyframeCount(page, sid)).toBe(1);
    const keyframes = await keyframeRequests(page, sid);
    expect(keyframes, JSON.stringify(await recoveryWire(page, sid))).toHaveLength(1);
    expect(keyframes[0].reason).toBe('surface-digest-mismatch');

    // (b) The answering keyframe rewrote the surface: the corruption is gone and the real marker is
    // intact. Waits on the buffer state itself.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      let hasMarker = false;
      let hasCorrupt = false;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text.includes('@@@CORRUPT@@@')) hasCorrupt = true;
        if (text.includes('RECONCILE_MARKER_XYZ')) hasMarker = true;
      }
      return hasMarker && !hasCorrupt;
    }, sid);
    const after = await getTerminalText(page, sid);
    expect(after).not.toContain('@@@CORRUPT@@@');
    expect(after).toContain('RECONCILE_MARKER_XYZ');

    // (c) No second keyframe-req inside the 5 s limiter window (SURFACE_CONVERGE_MIN_INTERVAL_MS,
    // 02-note-episode.js:656). A barrier, not a sleep: the client's own periodic self-check ticks
    // (3 s each, index.html:21479) are later ordered events on its timer channel, so two handled ticks
    // bound the window past the limiter -- the same barrier the legacy test above uses for the same
    // "no survivor" question. expect.poll waits on the tick COUNT itself, never on elapsed time.
    await watchSelfCheckTicks(page, sid);
    await expect.poll(
      () => page.evaluate((id) => (window.__ctmSelfCheckTicks?.[id] || 0), sid),
    ).toBeGreaterThanOrEqual(2);
    expect(await surfaceConvergeKeyframeCount(page, sid)).toBe(1);

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('idle buffer corruption auto-heals via periodic self-check (no new output)', async ({ page }) => {
    test.setTimeout(60000);
    // A session that prints ONE marker then idles forever. After the post-burst
    // heartbeat lands (server fp == client fp, dims matched), we corrupt ONLY the
    // rendered xterm buffer out-of-band and then emit NO further PTY output. The
    // one-shot output-driven heartbeat will never fire again, so the heal can only
    // be driven by the periodic client self-check ticking _maybeReconcile against
    // the LAST-KNOWN server fingerprint.
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("IDLE_BASE_LINE\\n"); setInterval(()=>{},1e9)',
    ]);
    await waitForTerminalOutput(page, 'IDLE_BASE_LINE', { sessionId: sid });
    // Let the writer flush and the post-burst heartbeat land so _serverFp is
    // populated and the server measured at the client's current dims.
    await waitForHeartbeatSteadyState(page, sid);

    const before = await getTerminalText(page, sid);
    expect(before).toContain('IDLE_BASE_LINE');

    // Corrupt ONLY the rendered xterm buffer at the HOME row, out-of-band. No PTY
    // output follows — nothing the server sends can overwrite this except a true
    // authoritative reconcile/snapshot replay.
    const corrupted = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      s.term.write('\x1b[1;1H@@@IDLE_CORRUPT@@@');
      return true;
    }, sid);
    expect(corrupted).toBe(true);

    // Confirm the corruption is visible in the buffer.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('@@@IDLE_CORRUPT@@@')) return true;
      }
      return false;
    }, sid);

    // No new output is emitted. Within ~2 self-check ticks (3s each) plus a
    // reconcile round-trip, the periodic self-check must detect the mismatch and
    // replay an authoritative snapshot that erases the corruption while preserving
    // the real marker. This proves the self-check (not a heartbeat) drove the heal.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      let hasMarker = false;
      let hasCorrupt = false;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text.includes('@@@IDLE_CORRUPT@@@')) hasCorrupt = true;
        if (text.includes('IDLE_BASE_LINE')) hasMarker = true;
      }
      return hasMarker && !hasCorrupt;
    }, sid);

    const after = await getTerminalText(page, sid);
    expect(after).not.toContain('@@@IDLE_CORRUPT@@@');
    expect(after).toContain('IDLE_BASE_LINE');

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('codex idle divergence is reported by _maybeReconcile.codex and sends nothing', async ({ page }) => {
    test.setTimeout(60000);
    // The Codex branch of _maybeReconcile is REPORT-ONLY now -- it records one
    // `_maybeReconcile.codex` terminal-render-divergence row and sends neither a reflow nor a reconcile.
    // (Original intent, kept as the negative half: a plain `reconcile` must never be sent.)
    // Codex-specific repair path. A plain `reconcile` re-serializes the server's
    // headless terminal, which for a finished Codex turn mirrors its UN-SETTLED idle
    // bytes — so the client must instead escalate to a redraw-reflow (SIGWINCH settle).
    // This proves _maybeReconcile routes a diverged + quiescent CODEX session to a
    // `reflow` request (redraw:true), never a plain `reconcile` that would revert a
    // just-settled frame (the "reflow fixes it, then it reverts" class).
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("CODEX_IDLE_BASE\\n"); setInterval(()=>{},1e9)',
    ]);
    await waitForTerminalOutput(page, 'CODEX_IDLE_BASE', { sessionId: sid });
    // Let the writer flush and the post-burst heartbeat land so _serverFp is populated
    // and the server measured at the client's current dims (else the dims-guard skips).
    await waitForHeartbeatSteadyState(page, sid);

    // Classify the session as codex (explicit agentType wins over cmd detection) and
    // install a wire recorder for outgoing restore requests BEFORE we diverge.
    const classified = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return { ok: false };
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      window.__ctmRestoreSends = [];
      if (!window.__ctmReconcileOrigWsOnMessage && window._ctmState.ws) {
        window.__ctmReconcileOrigWsOnMessage = window._ctmState.ws.onmessage;
        window._ctmState.ws.onmessage = () => {};
      }
      if (!window.__ctmWsSendHooked) {
        window.__ctmWsSendHooked = true;
        const origSend = window.WebSocket.prototype.send;
        window.WebSocket.prototype.send = function (data) {
          try {
            const msg = JSON.parse(data);
            if (msg && (msg.type === 'reflow' || msg.type === 'reconcile' || msg.type === 'keyframe-req')) {
              window.__ctmRestoreSends.push({ type: msg.type, id: msg.id, redraw: !!msg.redraw });
            } else if (msg && msg.type === 'client-diag' && msg.event === 'terminal-render-divergence') {
              window.__ctmRestoreSends.push({ type: 'divergence-row', id: msg.id, site: msg.details && msg.details.site });
            }
          } catch (_) { /* non-JSON frame */ }
          return origSend.apply(this, arguments);
        };
      }
      return { ok: true, isCodex: s.meta.agentType === 'codex' };
    }, sid);
    expect(classified.ok).toBe(true);
    expect(classified.isCodex).toBe(true);

    // Corrupt ONLY the rendered buffer out-of-band; no PTY output follows, so the
    // divergence persists until the periodic self-check repairs it.
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      s.term.write('\x1b[1;1H@@@CODEX_CORRUPT@@@');
    }, sid);

    // The codex branch must record a `_maybeReconcile.codex` divergence row for THIS
    // session (the report), where it used to emit a `reflow` (redraw:true) request.
    // The report-only state-sync self-check timer removed the periodic driver, so the test
    // drives the real _maybeReconcile directly through the damping beats + the 1s persistence confirm.
    // expect.poll runs one beat per attempt and waits on the `_maybeReconcile.codex` row itself.
    try {
      await expect.poll(() => driveReconcileBeat(page, sid, '_maybeReconcile.codex')).toBe(true);
    } catch (err) {
      const debug = await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        return {
          sends: window.__ctmRestoreSends || [],
          reconcile: typeof window._ctmTerminalReconcileDebug === 'function'
            ? window._ctmTerminalReconcileDebug(id)
            : null,
          session: s ? {
            agentType: s.agentType || null,
            metaAgentType: s.meta && s.meta.agentType || null,
            serverFp: s._serverFp || null,
            serverSeq: s._serverSeq || null,
            localSeq: s._localSeq || null,
            serverCols: s._serverFpCols || null,
            serverRows: s._serverFpRows || null,
            cols: s.term && s.term.cols || null,
            rows: s.term && s.term.rows || null,
            divergedSince: s._reconcileDivergedSince || 0,
            divergedKey: s._reconcileDivergedKey || null,
            inFlightUntil: s._reconcileInFlightUntil || 0,
          } : null,
        };
      }, sid);
      await page.evaluate(() => {
        if (window.__ctmReconcileOrigWsOnMessage && window._ctmState.ws) {
          window._ctmState.ws.onmessage = window.__ctmReconcileOrigWsOnMessage;
          window.__ctmReconcileOrigWsOnMessage = null;
        }
      });
      throw new Error(`expected a _maybeReconcile.codex divergence row; debug=${JSON.stringify(debug)}`);
    }

    const sends = await page.evaluate(
      (id) => (window.__ctmRestoreSends || []).filter((m) => m.id === id),
      sid,
    );
    const rows = sends.filter((m) => m.type === 'divergence-row');
    // One row per (session, site) episode, and not a single reflow / reconcile / keyframe request.
    expect(rows, JSON.stringify(sends)).toEqual([expect.objectContaining({ site: '_maybeReconcile.codex' })]);
    expect(sends.filter((m) => m.type !== 'divergence-row'), JSON.stringify(sends)).toEqual([]);
    await page.evaluate(() => {
      if (window.__ctmReconcileOrigWsOnMessage && window._ctmState.ws) {
        window._ctmState.ws.onmessage = window.__ctmReconcileOrigWsOnMessage;
        window.__ctmReconcileOrigWsOnMessage = null;
      }
    });

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('snapshot identical to current content does not re-render (no flicker)', async ({ page }) => {
    test.setTimeout(60000);
    // Drive a session to a known, settled state, then ask the server for a fresh
    // reconcile snapshot WITHOUT corrupting the buffer first. The snapshot's content
    // fingerprint will equal the client's current buffer fingerprint, so the client
    // must take the non-destructive fp-match skip path — NOT the destructive RIS-reset
    // + full rewrite. We detect the skip directly by spying on term.write for RIS
    // (\x1bc, TERMINAL_FULL_RESET) during the matching-snapshot window.
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("STABLE_CONTENT_LINE\\n> "); setInterval(()=>{},1e9)',
    ]);
    await waitForTerminalOutput(page, 'STABLE_CONTENT_LINE', { sessionId: sid });
    // Settle: writer flushed, dims matched, the server's fingerprint heartbeat handled.
    await waitForHeartbeatSteadyState(page, sid);

    const before = await getTerminalText(page, sid);
    expect(before).toContain('STABLE_CONTENT_LINE');
    const beforeLen = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return s && s.term ? s.term.buffer.active.length : -1;
    }, sid);

    // Install a RIS spy on term.write. RIS ('\x1bc') is the first thing a
    // destructive _restoreSnapshotData writes (TERMINAL_FULL_RESET + data). If the
    // fp-match skip works, no RIS is written while we apply the matching snapshot.
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return;
      window.__risWrites = 0;
      const orig = s.term.write.bind(s.term);
      s.__origWrite = orig;
      s.term.write = function (data, cb) {
        try {
          if (typeof data === 'string' && data.indexOf('\x1bc') !== -1) {
            window.__risWrites = (window.__risWrites || 0) + 1;
          }
        } catch {}
        return orig(data, cb);
      };
    }, sid);

    // Explicitly request a reconcile snapshot. The server serializes fresh at the
    // client's dims; its content equals what the client already shows, so the
    // snapshot frame's fp matches the client buffer fingerprint.
    const repliesBefore = await recoveryReplyCount(page, sid);
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const cols = s && s.term ? s.term.cols : 80;
      const rows = s && s.term ? s.term.rows : 24;
      window._ctmState.ws.send(JSON.stringify({ type: 'reconcile', id, cols, rows }));
    }, sid);

    // The reconcile round-trip + snapshot apply is complete when the server's reply has been
    // handled and the write pipeline has drained -- the state the assertions below read.
    await waitForRecoveryReplyAfter(page, sid, repliesBefore);
    await waitForTerminalRenderQuiescent(page, sid);

    const risWrites = await page.evaluate(() => window.__risWrites || 0);
    // Primary assertion: the matching snapshot did NOT trigger a destructive
    // RIS-reset rewrite. The fp-match skip ran instead.
    expect(risWrites).toBe(0);

    // Content stability: the buffer is unchanged (no reflow / re-render churn).
    const after = await getTerminalText(page, sid);
    const afterLen = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return s && s.term ? s.term.buffer.active.length : -1;
    }, sid);
    expect(after).toContain('STABLE_CONTENT_LINE');
    expect(afterLen).toBe(beforeLen);
    const meaningful = (t) => t.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.length).join('\n');
    expect(meaningful(after)).toBe(meaningful(before));

    // Restore the original write (cleanliness for any post-test teardown).
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      if (s && s.__origWrite) { s.term.write = s.__origWrite; delete s.__origWrite; }
    }, sid);

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('reflow result stays stable past the old 8s window', async ({ page }) => {
    test.setTimeout(60000);
    // Regression guard for removing the 8s reflow snapshot-suppression
    // windows. Previously, a reflow set s._manualReflowPending
    // and incoming snapshots were blocked for 8s to avoid clobbering the freshly
    // reflowed state. That time-based suppression is now superseded by the
    // fingerprint non-destructive skip + no proactive pushes. This test
    // triggers a real reflow request, then waits PAST the old 8s window and asserts the
    // reflowed content is still present, stable, and not garbled/blank — proving
    // that removing the suppression did NOT reintroduce a post-reflow clobber.
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("REFLOW_STABLE_LINE\\n> "); setInterval(()=>{},1e9)',
    ]);
    await waitForTerminalOutput(page, 'REFLOW_STABLE_LINE', { sessionId: sid });
    // Settle: writer flushed, dims matched, the server's fingerprint heartbeat handled.
    await waitForHeartbeatSteadyState(page, sid);

    const before = await getTerminalText(page, sid);
    expect(before).toContain('REFLOW_STABLE_LINE');

    // Trigger a reflow restore request (the Reflow toolbar button is gone).
    const repliesBefore = await recoveryReplyCount(page, sid);
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      window._sendTerminalRestoreRequest(id, 'reflow', {
        cols: s.term.cols, rows: s.term.rows, redraw: true,
      });
    }, sid);

    // Let the reflow round-trip complete and repaint: the server's reply has been handled and the
    // write pipeline has drained.
    await waitForRecoveryReplyAfter(page, sid, repliesBefore);
    await waitForTerminalRenderQuiescent(page, sid);
    const afterReflow = await getTerminalText(page, sid);
    expect(afterReflow).toContain('REFLOW_STABLE_LINE');
    expect(afterReflow).toContain('>');

    // Past the old 8s suppression window. If removing the suppression had
    // reintroduced a clobber, a stale/mismatched snapshot could blank or garble
    // the buffer in this window. It must not. A barrier: a late clobber would have to arrive
    // through the client's periodic self-check (the ordered event this old window stood for), so
    // three handled self-check ticks -- not 10s -- bound the window.
    await waitForSelfCheckTicks(page, sid, 3);

    const after = await getTerminalText(page, sid);
    expect(after).toContain('REFLOW_STABLE_LINE');
    expect(after).toContain('>');
    // Not blanked: there is meaningful content.
    expect(after.replace(/\s+/g, '').length).toBeGreaterThan(0);
    // Stable: meaningful lines (trailing whitespace ignored) unchanged vs the
    // immediately-post-reflow state — no late clobber/reflow churn.
    const meaningful = (t) => t.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.length).join('\n');
    expect(meaningful(after)).toBe(meaningful(afterReflow));

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('stale snapshot is rejected (no revert to old content)', async ({ page }) => {
    test.setTimeout(60000);
    // The seq contract: a snapshot whose marker is strictly BEHIND what the
    // client has already applied (s._localSeq) must be dropped — applying it would
    // revert good content to stale state (the "reflow fixes it, then it reverts a
    // few seconds later" symptom). A user-forced reflow is exempt and always
    // applies. We drive the buffer to STATE_BETA, then inject a synthetic snapshot
    // carrying OLD STATE_ALPHA content at a BEHIND marker; the guard must reject it.
    // The differential check: the SAME old-content frame tagged restoreSource:'reflow'
    // (a forced reflow) IS applied — proving the guard rejects on staleness alone,
    // not because the frame was otherwise unrenderable.
    const sid = await createSession(page, 'cat', []);
    await waitForTerminalActivationSettled(page, sid);

    // State A, then state B — each echoed line bumps the server output counter and
    // advances the client's s._localSeq via onOutput.
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'STATE_ALPHA\n' }));
    }, sid);
    await waitForTerminalOutput(page, 'STATE_ALPHA', { sessionId: sid });
    // STATE_ALPHA's own paint has drained before STATE_BETA is written (the writer coalesces).
    await waitForTerminalRenderQuiescent(page, sid);
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: 'STATE_BETA\n' }));
    }, sid);
    await waitForTerminalOutput(page, 'STATE_BETA', { sessionId: sid });
    // _localSeq has settled to the post-BETA applied frame seq (the marker read below).
    await waitForFrameSeqApplied(page, sid);

    const beforeText = await getTerminalText(page, sid);
    expect(beforeText).toContain('STATE_BETA');

    // The type:'output' byte path is retired, so onOutput no longer advances _localSeq with a
    // "<bytes>:<lifecycle>" marker (that is why seqInfo.bytes was 0). The applied position is now the
    // numeric frame-v2 seq (index.html:19132 seeds _localSeq from it; heartbeats adopt it). Read THAT,
    // require it positive (the two echoed lines were applied as frames), and align the guard's operand
    // _localSeq to it exactly as the heartbeat adoption does (index.html:20738), then build a marker
    // strictly BEHIND it so the seq guard (index.html:22447) -- not an unrelated branch -- must reject.
    const seqInfo = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const frameSeq = Number(s && (s._contentAppliedSeq || s._stateSyncLastRenderedSeq) || 0);
      if (s && frameSeq > Number(s._localSeq || 0)) s._localSeq = frameSeq;
      const str = String(s ? s._localSeq : '');
      const idx = str.indexOf(':');
      const bytes = idx < 0 ? (Number(str) || 0) : (Number(str.slice(0, idx)) || 0);
      const life = idx < 0 ? 0 : (Number(str.slice(idx + 1)) || 0);
      return { local: s ? s._localSeq : null, frameSeq, bytes, life };
    }, sid);
    expect(seqInfo.local).not.toBeNull();
    expect(seqInfo.frameSeq, JSON.stringify(seqInfo)).toBeGreaterThan(0);
    expect(seqInfo.bytes, JSON.stringify(seqInfo)).toBeGreaterThan(0);

    const staleMarker = `${Math.max(0, seqInfo.bytes - 1)}:${seqInfo.life}`;

    // The seq guard's own footprint: it calls _acceptCurrentTerminalContentAsRestore(s,
    // 'snapshot-behind-local-seq-skip') (index.html:22449) and nothing else does. Under
    // content-v2-authority the browser writes no snapshot content for a v2 session, so
    // "STATE_BETA survived" alone no longer proves the GUARD rejected the frame -- the call below does.
    await page.evaluate(() => {
      window.__seqGuardSkips = [];
      const orig = window._acceptCurrentTerminalContentAsRestore;
      window._acceptCurrentTerminalContentAsRestore = function (s, reason) {
        if (reason === 'snapshot-behind-local-seq-skip') window.__seqGuardSkips.push(reason);
        return orig.apply(this, arguments);
      };
    });

    // Inject a STALE snapshot frame through the real client handler. Its data is the
    // OLD content (STATE_ALPHA, no STATE_BETA) and its current-marker is BEHIND
    // _localSeq. The guard must drop it: STATE_BETA stays, STATE_ALPHA-only revert
    // does NOT happen.
    const staleData = '\x1b[2J\x1b[H' + 'STATE_ALPHA\r\n' + '$ ';
    await page.evaluate((args) => {
      const { id, data, marker } = args;
      const s = window._ctmState.sessions.get(id);
      if (window._ctmState.activeTab !== id && typeof activateTab === 'function') activateTab(id);
      window._ctmState.activeTab = id;
      const cols = s && s.term ? s.term.cols : 80;
      const rows = s && s.term ? s.term.rows : 24;
      onSnapshot({
        type: 'snapshot', id, data,
        ptyCols: cols, ptyRows: rows,
        restoreSource: 'reconcile', restoreReason: 'reconcile',
        snapshotCurrentMarker: marker,
      });
    }, { id: sid, data: staleData, marker: staleMarker });
    // The guard's decision IS the ordered event the two assertions below read: wait for the skip to
    // have been recorded, then let the write pipeline drain before reading the buffer. No duration
    // is compared — the wait ends on the guard's own observable.
    await page.waitForFunction(() => (window.__seqGuardSkips || []).length > 0);
    await waitForTerminalRenderQuiescent(page, sid);

    const afterStale = await getTerminalText(page, sid);
    // STATE_BETA must survive — the stale snapshot was rejected.
    expect(afterStale).toContain('STATE_BETA');
    // The stale frame was rejected BY the seq guard, exactly once.
    expect(await page.evaluate(() => window.__seqGuardSkips)).toEqual(['snapshot-behind-local-seq-skip']);

    // Differential: the SAME old-content frame, but tagged as a user-forced reflow,
    // is exempt from the guard and DOES apply (STATE_ALPHA is reinstated, the buffer
    // is replaced). This proves the rejection above was due to the seq guard, not an
    // unrelated earlier branch refusing the frame.
    await page.evaluate((args) => {
      const { id, data, marker } = args;
      const s = window._ctmState.sessions.get(id);
      if (window._ctmState.activeTab !== id && typeof activateTab === 'function') activateTab(id);
      window._ctmState.activeTab = id;
      const cols = s && s.term ? s.term.cols : 80;
      const rows = s && s.term ? s.term.rows : 24;
      onSnapshot({
        type: 'snapshot', id, data,
        ptyCols: cols, ptyRows: rows,
        restoreSource: 'reflow',
        snapshotCurrentMarker: marker,
      });
      window.__forcedReflowSnapshotDebug = s ? {
        activeTab: window._ctmState.activeTab,
        hasTerm: !!s.term,
        stateSyncResumeSeedPending: !!s._stateSyncResumeSeedPending,
        stateSyncResumeSeedAttempts: s._stateSyncResumeSeedAttempts || 0,
        snapshotSkippedByRenderControllerAt: s._snapshotSkippedByRenderControllerAt || 0,
        snapshotSkippedByRenderControllerSeq: s._snapshotSkippedByRenderControllerSeq || 0,
        snapshotSkippedForActiveInputAt: s._snapshotSkippedForActiveInputAt || 0,
        snapshotSkippedForHotActivationAt: s._snapshotSkippedForHotActivationAt || 0,
        snapshotSkippedSupersededAt: s._snapshotSkippedSupersededAt || 0,
        inPlaceSnapshotSkippedAt: s._inPlaceSnapshotSkippedAt || 0,
        inPlaceSnapshotSkippedReason: s._inPlaceSnapshotSkippedReason || '',
        snapshotRestoreLastAppliedSource: s._snapshotRestoreLastAppliedSource || '',
        snapshotRestoreLastAppliedAt: s._snapshotRestoreLastAppliedAt || 0,
        snapshotRestoreSkipCount: s._snapshotRestoreSkipCount || 0,
        snapshotPending: s._snapshotPending || null,
      } : null;
    }, { id: sid, data: staleData, marker: staleMarker });

    // content-v2-authority: a v2 session's browser never writes snapshot content, so the
    // forced reflow can no longer REPLAY the old content (STATE_ALPHA-only) as it did before. The
    // differential that remains is the guard itself: the forced reflow is EXEMPT from the seq guard
    // (it does not hit 'snapshot-behind-local-seq-skip' -- the count stays 1) and is dispatched as a
    // forced restore, while the live content is untouched. (_snapshotRestoreLastAppliedSource is
    // recorded as 'reflow' even though nothing was written, so it is deliberately NOT asserted.)
    // Barrier for "the skip count stays 1": the forced reflow is dispatched through the same
    // synchronous snapshot handler, and the client's periodic self-check -- the only timer that
    // re-enters reconciliation -- is report-only (index.html:21519), so ONE handled tick after the
    // dispatch is a later ordered event on that channel that proves no guard re-entry was pending.
    await waitForTerminalRenderQuiescent(page, sid);
    await waitForSelfCheckTicks(page, sid, 1);
    expect(await page.evaluate(() => window.__seqGuardSkips)).toEqual(['snapshot-behind-local-seq-skip']);
    const afterReflow = await getTerminalText(page, sid);
    expect(afterReflow).toContain('STATE_BETA');

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('typed input is not duplicated', async ({ page }) => {
    test.setTimeout(60000);
    // `cat` echoes its stdin back, so typed input appears exactly once on screen
    // (terminal echo), with no snapshot-replay duplicate.
    const sid = await createSession(page, 'cat', []);
    await waitForTerminalActivationSettled(page, sid);

    // Focus the active terminal, then type a recognizable string.
    await page.evaluate((id) => {
      if (typeof focusTerminalIfSafe === 'function') focusTerminalIfSafe(id);
      const s = window._ctmState.sessions.get(id);
      if (s && s.term && typeof s.term.focus === 'function') s.term.focus();
    }, sid);
    // Focus is a precondition, not a duration: the xterm helper textarea must BE the active
    // element before the keys below are sent (page.keyboard types into the focused element).
    await expect(page.locator(`[id="term-${sid}"] .xterm-helper-textarea`)).toBeFocused();

    const TYPED = 'UNIQUE_INPUT_TOKEN_42';
    await page.keyboard.type(TYPED);
    // cat echoes back; wait for the echoed token to land in the buffer.
    await waitForTerminalOutput(page, TYPED, { sessionId: sid });
    // Settle: a heartbeat/reconcile cycle could (incorrectly) add a duplicate. A barrier: two
    // handled periodic self-check ticks (index.html:21479) are the later ordered events on the only
    // client timer that re-enters reconciliation, so a duplicate from one would have landed.
    await waitForSelfCheckTicks(page, sid, 2);

    const text = await getTerminalText(page, sid);
    const occurrences = countOccurrences(text, TYPED);
    expect(occurrences).toBe(1);

    try { await screenshotTerminal(page, sid); } catch {}
  });
});
