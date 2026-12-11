#!/usr/bin/env node
'use strict';

// A per-report wheel timeline harness against a REAL Claude Code fullscreen session on a
// /ctm-dev instance. NOT a test (no assertions, no *.test.js membership) — it drives a
// headless page, dispatches synthetic wheel gestures, records every DOM wheel event / ws
// 'input' send / term.write / onRender inside the page, then reads the server's
// wheel-rtt-split + client-wheel-gesture-summary rows back and prints a before/after-able
// JSON summary + table. Read-only on the app: it never changes routing, it only observes
// and dispatches the same synthetic events a real trackpad/wheel would produce.
//
// `maxFrameSeqJump` is the largest increase, between two consecutive term.onRender calls
// whose seq differs, of `session._stateSyncLastRenderedSeq` — the state-sync FRAME-APPLY
// sequence number (bumped once per applied server frame, server.js:19103). It is NOT a
// steps-per-repaint proxy: one applied frame can carry any number of the app's own scroll
// lines, so a jump of 1 does not mean "one line scrolled per repaint" — it means one frame
// was skipped/coalesced between two renders. Read it as frame-coalescing evidence only.
//
// CLI: node bin/wheel-timeline-probe.js --port <P> [--session <id>] [--create] [--json <out>]
//   --port    dev CTM port (REQUIRED). Never 3456/3457/3458 (refused below).
//   --session an existing session id to attach the probe to instead of creating one
//   --create  create a new real `claude` fullscreen session (default when --session absent)
//   --json    also write the JSON summary to this path
//   --clicks  run the click-forwarding checks instead of the wheel
//             timeline: real Jump-to-bottom / collapsed-tool-result click, drag/shift/
//             double-click stay-local, and (with --agent codex) a Codex session never
//             forwards a click. Prints one JSON result block; not a *.test.js file.
//   --agent   agentType for a --clicks --create session (default 'claude'); 'codex' selects the Codex click path
//   --click-variant A|B|C|D  with --clicks: instead of the normal click checks, sends the
//             SAME controlled banner click (proven claim, quiescent buffer, label cells) as raw
//             SGR bytes through the input funnel, testing whether Claude Code needs a motion
//             report before the press (real terminals in any-event mode, DECSET 1003, send one as
//             the pointer travels) and/or human-scale press/release timing, which today's
//             attachClickForwarder does not send:
//               A motion:none, one write  press+release            [control -- today's shape]
//               B motion:same-cell in the SAME write  motion+press+release
//               C motion:same-cell, 3 separate writes  motion, +30ms press, +80ms release
//               D two motions 16ms apart (neighbour cell, then target), then press, +80ms release
//             Runs the variant twice; prints rowBefore/reportsSent/rowAfter/bannerGone per run.
//             Diagnostic only -- sends raw bytes via ws directly (bypassing DOM dispatch) so B-D
//             (which need a motion report the real click path does not produce) can be tested
//             without first changing any shipped client code.

const fs = require('fs');
const http = require('http');

const FORBIDDEN_PORTS = new Set([3456, 3457, 3458]);

// Pure: never calls process.exit (so it's safe to import from a test). Validation failures
// (missing/non-numeric port, or one of the primary CTM/Memda ports) come back as
// `out.error`, a plain string; the CLI entrypoint (main(), below) is the only place that
// turns that into an exit code.
function parseArgs(argv) {
  const out = {
    port: null, session: null, create: false, json: null, error: null,
    clicks: false, agent: 'claude', clickVariant: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--session') out.session = String(argv[++i]);
    else if (a === '--create') out.create = true;
    else if (a === '--json') out.json = String(argv[++i]);
    else if (a === '--clicks') out.clicks = true;
    else if (a === '--agent') out.agent = String(argv[++i]);
    else if (a === '--click-variant') out.clickVariant = String(argv[++i]).toUpperCase();
  }
  if (!out.port || !Number.isFinite(out.port)) {
    out.error = 'usage: node bin/wheel-timeline-probe.js --port <P> [--session <id>] [--create] [--json <out>]';
  } else if (FORBIDDEN_PORTS.has(out.port)) {
    out.error = `refusing port ${out.port}: primary CTM/Memda ports are never a probe target`;
  }
  return out;
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); } // RETHROW: caller needs the real parse failure, not a silent {}
      });
    }).on('error', reject); // RETHROW: network failure must surface to the caller, not be swallowed
  });
}

// Deterministic LCG so the same gesture shape is dispatched on every run (before/after
// comparability, "on HEAD" implies a stable, repeatable input).
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return s / 0xffffffff;
  };
}

function buildGestureG1() {
  // 120 events, one every 8ms, deltaY in [-30,-6] (scroll up), then a momentum tail of 20
  // events with |deltaY| decaying 6 -> 1 at 16ms spacing. Seeded so the sequence is
  // identical on every run.
  const rng = makeRng(0x51EED0);
  const events = [];
  let t = 0;
  for (let i = 0; i < 120; i++) {
    const deltaY = -(6 + Math.round(rng() * 24)); // [-30,-6]
    events.push({ t, deltaY });
    t += 8;
  }
  for (let i = 0; i < 20; i++) {
    const frac = i / 19; // 0..1
    const mag = Math.max(1, Math.round(6 - frac * 5)); // 6 -> 1
    events.push({ t, deltaY: -mag });
    t += 16;
  }
  return { name: 'G1-trackpad', events };
}

function buildGestureG2(sign) {
  // 10 events, deltaY = sign*100, 120ms apart.
  const events = [];
  let t = 0;
  for (let i = 0; i < 10; i++) {
    events.push({ t, deltaY: 100 * sign });
    t += 120;
  }
  return { name: sign < 0 ? 'G2-notch' : 'G2-notch-down', events };
}

function buildGestureG3() {
  // 600 events at 8ms, deltaY -20.
  const events = [];
  let t = 0;
  for (let i = 0; i < 600; i++) {
    events.push({ t, deltaY: -20 });
    t += 8;
  }
  return { name: 'G3-fling', events };
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}

// FIFO-match each send timestamp to the next onRender with an advanced applied seq,
// mirroring createWheelGestureRecorder's noteSendAt/noteApplied pairing (terminal-wheel.js).
function matchRtts(sendTimes, renders) {
  const rtts = [];
  let renderIdx = 0;
  // renders: [{ t, seq }] already filtered to seq-changed entries, sorted by t.
  for (const sendT of sendTimes) {
    while (renderIdx < renders.length && renders[renderIdx].t < sendT) renderIdx++;
    if (renderIdx >= renders.length) break;
    rtts.push(Math.max(0, renders[renderIdx].t - sendT));
    renderIdx++;
  }
  return rtts;
}

function summarizeGesture(name, raw, serverRows) {
  const { wheelEvents, sends, renders, gestureStart, gestureEnd, timeOrigin } = raw;
  const inWindow = (t) => t >= gestureStart && t <= gestureEnd + 50; // small trailing slack for late renders/sends
  // Server rows are wall-clock (SQLite datetime('now')); the page's timestamps are
  // performance.now() (monotonic since navigation). Convert the gesture window to wall-clock
  // ms via performance.timeOrigin so the two timelines are comparable.
  const gestureWallStart = timeOrigin + gestureStart;
  const gestureMemdand = timeOrigin + gestureEnd;
  const events = wheelEvents.filter((w) => inWindow(w.t)).length;
  const sendsInWindow = sends.filter((s) => inWindow(s.t));
  const reportsSent = sendsInWindow.reduce((acc, s) => acc + (Number(s.reports) || 0), 0);
  // seq-changed renders only, in window, sorted.
  const rendersInWindow = renders
    .filter((r) => inWindow(r.t))
    .sort((a, b) => a.t - b.t);
  const seqChanged = [];
  let lastSeq = null;
  for (const r of rendersInWindow) {
    if (lastSeq === null || r.seq !== lastSeq) {
      seqChanged.push(r);
      lastSeq = r.seq;
    }
  }
  const frames = seqChanged.length;
  let maxFrameSeqJump = 0;
  for (let i = 1; i < seqChanged.length; i++) {
    const jump = Number(seqChanged[i].seq) - Number(seqChanged[i - 1].seq);
    if (jump > maxFrameSeqJump) maxFrameSeqJump = jump;
  }
  const sendTimes = sendsInWindow.map((s) => s.t).sort((a, b) => a - b);
  const rtts = matchRtts(sendTimes, seqChanged).sort((a, b) => a - b);
  const rttP50 = percentile(rtts, 50);
  const rttP99 = percentile(rtts, 99);

  let drainMs = null;
  if (name === 'G3-fling') {
    const lastEventT = wheelEvents.length ? wheelEvents[wheelEvents.length - 1].t : gestureEnd;
    const lastRender = seqChanged.length ? seqChanged[seqChanged.length - 1].t : null;
    drainMs = lastRender != null ? Math.max(0, lastRender - lastEventT) : null;
  }

  const splitRows = (serverRows || []).filter((r) => r.event === 'wheel-rtt-split'
    && r._atMs >= gestureWallStart && r._atMs <= gestureMemdand + 2000);
  const recvToFirst = splitRows.map((r) => Number(r.payload.recvToFirstOutputMs)).filter(Number.isFinite).sort((a, b) => a - b);
  const reportsInBatchMax = splitRows.reduce((acc, r) => Math.max(acc, Number(r.payload.reportsInBatch) || 0), 0);

  return {
    name,
    events,
    reportsSent,
    reportsPerEvent: events ? reportsSent / events : null,
    frames,
    maxFrameSeqJump,
    rttP50,
    rttP99,
    drainMs,
    server: {
      recvToFirstOutputMsP50: percentile(recvToFirst, 50),
      recvToFirstOutputMsP99: percentile(recvToFirst, 99),
      reportsInBatchMax,
      sampleCount: splitRows.length,
    },
  };
}

// The click-forwarding checks against the SAME live session/page the
// caller already bootstrapped. Installs its own mouse-report send counter (isPureMouseReportInput,
// same classifier the server/client both use) so a "zero reports" assertion is the real wire
// contract, not an inference from DOM state. Never asserts inside the page; every check returns a
// plain result the caller prints/JSON-dumps -- this is a tool, not a test.
async function installClickCounter(page, sid) {
  await page.evaluate((id) => {
    window.__clickProbe = window.__clickProbe || { sends: [] };
    if (window.__clickProbeInstalled) return;
    window.__clickProbeInstalled = true;
    const wsObj = window._ctmState.ws;
    const origSend = wsObj.send.bind(wsObj);
    wsObj.send = (data) => {
      try {
        const m = JSON.parse(data);
        if (m && m.type === 'input' && m.id === id && window.MouseInputClass
          && window.MouseInputClass.isPureMouseReportInput(m.data)) {
          window.__clickProbe.sends.push({ t: performance.now(), reports: window.MouseInputClass.countMouseReports(m.data) });
        }
      } catch { /* expected: non-JSON/non-input ws frames are not mouse-report sends */ }
      return origSend(data);
    };
  }, sid);
}

async function sendCountSince(page, markT) {
  return page.evaluate((since) => (window.__clickProbe.sends || []).filter((s) => s.t >= since).length, markT);
}

// Finds the viewport row (0-based, relative to the CURRENT scroll position) whose text contains
// `needle`, reading the real xterm buffer the app itself renders -- not a screenshot/OCR guess.
// Also returns `matchCol`, the 0-based character offset of the match in the
// UNTRIMMED row text -- Claude Code's "(click)" / expand affordances are small centred labels,
// not full-row buttons, so a click has to land ON the label's cells, not merely somewhere on its
// row (a forwarded click elsewhere on that row is delivered faithfully and simply ignored by the
// app -- that was the prior false read on "nothing changed").
async function findViewportRow(page, sid, needle) {
  return page.evaluate(({ id, text }) => {
    const s = window._ctmState.sessions.get(id);
    const t = s.term || s._term;
    const buf = t.buffer.active;
    for (let r = 0; r < t.rows; r++) {
      const line = buf.getLine(buf.viewportY + r);
      const rowText = line ? line.translateToString(true) : '';
      const idx = rowText.indexOf(text);
      if (idx !== -1) return { row: r, rowText: rowText.trim(), matchCol: idx, matchText: text };
    }
    return null;
  }, { id: sid, text: needle });
}

async function bufferHasText(page, sid, needle) {
  const hit = await findViewportRow(page, sid, needle);
  return !!hit;
}

// The literal "ctrl+o to expand" copy is version-specific;
// this build may spell it differently. Prefer the literal string case-insensitively; fall back to
// any row containing "expand" (case-insensitive) that sits AT OR BELOW a row carrying a tool-call
// marker (so unrelated UI copy elsewhere never false-matches). Also returns `matchCol` so the
// caller can click inside the label rather than at a fixed/guessed column.
async function findExpandAffordanceRow(page, sid) {
  return page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const t = s.term || s._term;
    const buf = t.buffer.active;
    const lines = [];
    for (let r = 0; r < t.rows; r++) {
      const line = buf.getLine(buf.viewportY + r);
      lines.push(line ? line.translateToString(true) : '');
    }
    for (let r = 0; r < lines.length; r++) {
      const m = lines[r].match(/ctrl\+o to expand/i);
      if (m) return { row: r, rowText: lines[r].trim(), matchCol: lines[r].toLowerCase().indexOf(m[0].toLowerCase()), matchText: m[0] };
    }
    let sawToolMarker = false;
    for (let r = 0; r < lines.length; r++) {
      if (/⏺|⎿|Ran \d+/.test(lines[r])) sawToolMarker = true;
      if (!sawToolMarker) continue;
      const m = lines[r].match(/expand/i);
      if (m) return { row: r, rowText: lines[r].trim(), matchCol: lines[r].toLowerCase().indexOf('expand'), matchText: m[0] };
    }
    return null;
  }, sid);
}

// The earlier "reportsSent=1, nothing changed" reading conflated a click
// landing mid-repaint with a click landing off-target. This waits until the FULL viewport text
// stops changing for `stableMs` before the caller clicks, so the click lands on a settled frame,
// not a transient one. Best-effort: returns false (never throws) if the buffer never settles
// within `timeoutMs` -- the caller still proceeds and the raw before/after rows tell the truth.
async function waitForBufferQuiescence(page, sid, { stableMs = 500, timeoutMs = 5000, pollMs = 100 } = {}) {
  const dumpText = () => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const t = s.term || s._term;
    const buf = t.buffer.active;
    let out = '';
    for (let r = 0; r < t.rows; r++) { const l = buf.getLine(buf.viewportY + r); out += (l ? l.translateToString(true) : '') + '\n'; }
    return out;
  }, sid);
  let last = await dumpText();
  let stableSince = Date.now();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(pollMs);
    const cur = await dumpText();
    if (cur !== last) { last = cur; stableSince = Date.now(); } else if (Date.now() - stableSince >= stableMs) return true;
  }
  return false;
}

// Polls (rather than a single fixed wait) for up to `timeoutMs` for
// `checkFn()` to report the affordance gone / the row changed, so a slow repaint is not misread
// as "the click did nothing".
async function waitUntil(checkFn, timeoutMs = 2000, pollMs = 100) {
  const start = Date.now();
  for (;;) {
    if (await checkFn()) return true;
    if (Date.now() - start >= timeoutMs) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// Debug diagnostic (root-caused a false "reportsSent=0"): right after activateTab, `s._mouse`
// (the frame-sourced belief attachClickForwarder's getFacts reads, _terminalClickFacts)
// can take 1-2s to settle after a tab switch/heavy synthetic wheel burst, before which
// terminalMouseState reads `appMouse:false`/`isAlt:false` even on an already-bootstrapped alt-
// screen session -- a plain click during that window is correctly refused client-side (facts gate
// in attachClickForwarder), not silently dropped. This polls the SAME facts computation the real
// click forwarder uses before every click attempt, so a transient dip is waited out instead of
// misread as "the click did nothing".
async function currentClickFacts(page, sid) {
  return page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const t = s.term || s._term;
    const cms = t._core && t._core.coreMouseService;
    const ms = window.StateSyncClient.terminalMouseState({
      frameMouse: s._mouse, tuiAppMouse: s._tuiAppMouse, tuiMouseEnc: s._tuiMouseEnc,
      xtermProtocol: cms && cms.activeProtocol, xtermEncoding: cms && cms.activeEncoding,
    });
    return { appMouse: ms.active, mouse: ms.mouse, source: ms.source, isAlt: t.buffer.active.type === 'alternate' };
  }, sid);
}

async function waitForProvenMouseClaim(page, sid, timeoutMs = 3000) {
  let last = null;
  const ok = await waitUntil(async () => { last = await currentClickFacts(page, sid); return last.appMouse && last.isAlt; }, timeoutMs, 150);
  return { ok, facts: last };
}

// Dispatches a real mousedown+mouseup pair at the given viewport row (col defaults near the
// left edge, past any gutter) -- the SAME event shape a trackpad/mouse click produces, through
// the actual `.xterm-screen` element attachClickForwarder listens on.
async function dispatchScreenClick(page, sid, screenBox, row, opts = {}) {
  await page.evaluate(({ id, row, box, opts }) => {
    const s = window._ctmState.sessions.get(id);
    const t = s.term || s._term;
    const d = t._core._renderService.dimensions.css.cell;
    const col = opts.col != null ? opts.col : 3;
    const x = box.x + d.width * col;
    const y = box.y + d.height * (row + 0.5);
    const screenEl = t.element.querySelector('.xterm-screen');
    const base = { clientX: x, clientY: y, bubbles: true, cancelable: true, button: opts.button || 0, detail: opts.detail || 1,
      shiftKey: !!opts.shiftKey, altKey: !!opts.altKey, ctrlKey: !!opts.ctrlKey, metaKey: !!opts.metaKey };
    screenEl.dispatchEvent(new MouseEvent('mousedown', base));
    if (opts.dragCols) {
      const x2 = x + d.width * opts.dragCols;
      screenEl.dispatchEvent(new MouseEvent('mousemove', { ...base, clientX: x2 }));
      screenEl.dispatchEvent(new MouseEvent('mouseup', { ...base, clientX: x2 }));
    } else {
      screenEl.dispatchEvent(new MouseEvent('mouseup', base));
    }
  }, { id: sid, row, box: screenBox, opts });
}

// --- Click-variant experiment (coordinator review: motion-before-press / human timing) -------
// SGR (DECSET 1006) byte forms, mirroring altScreenClickReports' own sgr arm exactly:
//   press:   CSI < 0  ; Cx ; Cy M    (button 0, "M" = press)
//   release: CSI < 0  ; Cx ; Cy m    (button 0, "m" = release)
//   motion:  CSI < 35 ; Cx ; Cy M    (32 + 3 = button-less "any-event" motion, DECSET 1003; "M")
// These are diagnostic sends straight to the input funnel (bypassing DOM dispatch entirely) so
// variants B-D, which need a motion report attachClickForwarder does not produce today, can be
// tested BEFORE touching any shipped client code (coordinator: "Do NOT change public/ code yet").
function sgrPress(col, row) { return '\x1b[<0;' + col + ';' + row + 'M'; }
function sgrRelease(col, row) { return '\x1b[<0;' + col + ';' + row + 'm'; }
function sgrMotion(col, row) { return '\x1b[<35;' + col + ';' + row + 'M'; }

async function sendRawInput(page, sid, data) {
  await page.evaluate(({ id, data }) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data }));
  }, { id: sid, data });
}

async function scrollAwayFromBottom(page, sid, screenBox, notches = 15) {
  for (let i = 0; i < notches; i++) {
    await page.evaluate(({ sid: s2, cx, cy }) => {
      const s = window._ctmState.sessions.get(s2);
      const screenEl = (s.term || s._term).element.querySelector('.xterm-screen');
      screenEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
    }, { sid: sid, cx: screenBox.x + screenBox.width / 2, cy: screenBox.y + screenBox.height / 2 });
    await page.waitForTimeout(120);
  }
}

// One controlled attempt: proven claim + quiescent buffer + label-cell targeting (same guards as
// the re-verified click), then sends the requested variant's raw SGR bytes instead of a DOM
// click, and reports the exact same before/after shape the review asked for.
async function runClickVariantOnce(page, id, screenBox, variant) {
  await waitForBufferQuiescence(page, id, { stableMs: 500, timeoutMs: 5000 });
  const jumpRow = (await findViewportRow(page, id, '(click)')) || (await findViewportRow(page, id, 'Jump to bottom'));
  if (!jumpRow) return { variant, found: false, note: 'no banner visible after scrolling up' };
  const claim = await waitForProvenMouseClaim(page, id, 3000);
  const col = jumpRow.matchCol + 2; // inside the label, same targeting as the re-verified click
  const row = jumpRow.row + 1;      // 0-based viewport row -> 1-based terminal row (SGR convention)
  const before = await sendCountSince(page, 0);
  const rowBefore = jumpRow.rowText;

  if (variant === 'A') {
    await sendRawInput(page, id, sgrPress(col, row) + sgrRelease(col, row));
  } else if (variant === 'B') {
    await sendRawInput(page, id, sgrMotion(col, row) + sgrPress(col, row) + sgrRelease(col, row));
  } else if (variant === 'C') {
    await sendRawInput(page, id, sgrMotion(col, row));
    await page.waitForTimeout(30);
    await sendRawInput(page, id, sgrPress(col, row));
    await page.waitForTimeout(80);
    await sendRawInput(page, id, sgrRelease(col, row));
  } else if (variant === 'D') {
    await sendRawInput(page, id, sgrMotion(Math.max(1, col - 1), row));
    await page.waitForTimeout(16);
    await sendRawInput(page, id, sgrMotion(col, row));
    await sendRawInput(page, id, sgrPress(col, row));
    await page.waitForTimeout(80);
    await sendRawInput(page, id, sgrRelease(col, row));
  } else {
    return { variant, found: true, error: `unknown click-variant ${variant}, expected A|B|C|D` };
  }

  const gone = await waitUntil(async () => !(await bufferHasText(page, id, '(click)')) && !(await bufferHasText(page, id, 'Jump to bottom')), 2000, 100);
  const after = await sendCountSince(page, 0);
  const rowAfterObj = (await findViewportRow(page, id, '(click)')) || (await findViewportRow(page, id, 'Jump to bottom'));
  return {
    variant, found: true, col, row, mouseClaimProvenBeforeClick: claim.ok,
    rowBefore, reportsSent: after - before,
    rowAfter: rowAfterObj ? rowAfterObj.rowText : null, bannerGone: gone,
  };
}

async function runClickVariantMode(page, id, args, bootstrap) {
  await installClickCounter(page, id);
  const screenLocator = page.locator('.xterm-screen:visible').first();
  const screenBox = await screenLocator.boundingBox();
  const results = { sessionId: id, variant: args.clickVariant, bootstrap, runs: [] };

  await page.evaluate((sid) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '! seq 1 600\r' }));
  }, id);
  await page.waitForTimeout(1500);

  for (let iter = 1; iter <= 2; iter++) {
    await scrollAwayFromBottom(page, id, screenBox, 15);
    const r = await runClickVariantOnce(page, id, screenBox, args.clickVariant);
    results.runs.push({ iter, ...r });
  }
  return results;
}

async function runClicksMode(page, id, BASE, args, bootstrap) {
  await installClickCounter(page, id);
  const results = { sessionId: id, agent: args.agent, bootstrap, checks: [] };

  const screenLocator = page.locator('.xterm-screen:visible').first();
  const screenBox = await screenLocator.boundingBox();

  if (args.agent === 'codex') {
    // Codex never claims the mouse -- a plain click must forward zero reports regardless
    // of anything else about the session (it never even reaches the appMouse/isAlt gate live).
    const before = await sendCountSince(page, 0);
    await dispatchScreenClick(page, id, screenBox, Math.floor((await page.evaluate((sid) => (window._ctmState.sessions.get(sid).term || window._ctmState.sessions.get(sid)._term).rows, id)) / 2));
    await page.waitForTimeout(500);
    const after = await sendCountSince(page, 0);
    results.checks.push({ id: 'codex-click', reportsSent: after - before, pass: after === before });
    return results;
  }

  // Fill scrollback and scroll away from the bottom. Claude Code fullscreen draws a
  // "click to catch up" affordance whenever the viewport is not following the tail; the exact
  // copy is version-dependent (observed live: "N new message(s) (click) ↓"; some builds call it
  // "Jump to bottom"), so this looks for the "(click)" substring both share.
  await page.evaluate((sid) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '! seq 1 600\r' }));
  }, id);
  await page.waitForTimeout(1500);
  for (let i = 0; i < 15; i++) {
    await page.evaluate(({ sid, cx, cy }) => {
      const s = window._ctmState.sessions.get(sid);
      const screenEl = (s.term || s._term).element.querySelector('.xterm-screen');
      screenEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
    }, { sid: id, cx: screenBox.x + screenBox.width / 2, cy: screenBox.y + screenBox.height / 2 });
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(500);

  // Part 1: click the drawn "jump to bottom" affordance row -- ON the label (matchCol + 2),
  // after the buffer settles, polling afterward for it to actually clear. Run TWICE per the
  // review, each iteration re-scrolling away from the bottom first so there is a fresh affordance
  // to click (the review's fix is to the CLICK TARGET/timing, not the code, so this reproduces the
  // exact same real code path attachClickForwarder/altScreenClickReports each time).
  for (let iter = 1; iter <= 2; iter++) {
    if (iter > 1) {
      for (let i = 0; i < 10; i++) {
        await page.evaluate(({ sid, cx, cy }) => {
          const s = window._ctmState.sessions.get(sid);
          const screenEl = (s.term || s._term).element.querySelector('.xterm-screen');
          screenEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        }, { sid: id, cx: screenBox.x + screenBox.width / 2, cy: screenBox.y + screenBox.height / 2 });
        await page.waitForTimeout(120);
      }
    }
    await waitForBufferQuiescence(page, id, { stableMs: 500, timeoutMs: 5000 });
    const jumpRow = (await findViewportRow(page, id, '(click)')) || (await findViewportRow(page, id, 'Jump to bottom'));
    if (!jumpRow) {
      results.checks.push({ id: 'jump-to-bottom', iter, found: false, pass: null, note: 'no jump-to-bottom affordance row visible after scrolling up' });
      continue;
    }
    // Wait out the (up to ~1-2s, observed live) window after activateTab/a wheel burst where
    // `s._mouse` has not yet settled -- clicking before it does is client-side refused (facts
    // gate) and reads as a false "reportsSent=0", not evidence of a real send failure.
    const claim = await waitForProvenMouseClaim(page, id, 3000);
    const before = await sendCountSince(page, 0);
    const clickCol = jumpRow.matchCol + 2;
    await dispatchScreenClick(page, id, screenBox, jumpRow.row, { col: clickCol });
    const gone = await waitUntil(async () => !(await bufferHasText(page, id, '(click)')) && !(await bufferHasText(page, id, 'Jump to bottom')), 2000, 100);
    const after = await sendCountSince(page, 0);
    const rowAfter = (await findViewportRow(page, id, '(click)')) || (await findViewportRow(page, id, 'Jump to bottom'));
    results.checks.push({
      id: 'jump-to-bottom', iter,
      found: true, clickCol, mouseClaimProvenBeforeClick: claim.ok, mouseFactsBeforeClick: claim.facts,
      rowBefore: jumpRow.rowText, reportsSent: after - before,
      rowAfter: rowAfter ? rowAfter.rowText : null, jumpToBottomGoneAfterClick: gone,
      pass: (after - before) > 0 && gone,
    });
  }

  // Part 2: click a collapsed tool result / expand affordance, ON the matched label text,
  // after settling, polling afterward for the row to change. Also run TWICE.
  for (let iter = 1; iter <= 2; iter++) {
    await waitForBufferQuiescence(page, id, { stableMs: 500, timeoutMs: 5000 });
    const collapsedRow = await findExpandAffordanceRow(page, id);
    if (!collapsedRow) {
      results.checks.push({ id: 'collapsed-tool-result', iter, found: false, pass: null, note: 'no collapsed tool-result / expand affordance row on screen (needs a real tool call in the transcript)' });
      continue;
    }
    const claim = await waitForProvenMouseClaim(page, id, 3000);
    const before = await sendCountSince(page, 0);
    const beforeText = collapsedRow.rowText;
    const clickCol = collapsedRow.matchCol + 2;
    await dispatchScreenClick(page, id, screenBox, collapsedRow.row, { col: clickCol });
    const changed = await waitUntil(async () => {
      const r = await findExpandAffordanceRow(page, id);
      return !r || r.rowText !== beforeText;
    }, 2000, 100);
    const after = await sendCountSince(page, 0);
    const afterRow = await findExpandAffordanceRow(page, id);
    results.checks.push({
      id: 'collapsed-tool-result', iter,
      found: true, clickCol, mouseClaimProvenBeforeClick: claim.ok, mouseFactsBeforeClick: claim.facts,
      rowBefore: beforeText, reportsSent: after - before,
      rowAfter: afterRow ? afterRow.rowText : null, changed,
      pass: (after - before) > 0,
    });
  }

  // Drag over three cells -> local selection, ZERO reports.
  {
    const before = await sendCountSince(page, 0);
    await dispatchScreenClick(page, id, screenBox, 10, { dragCols: 3 });
    await page.waitForTimeout(400);
    const after = await sendCountSince(page, 0);
    const selection = await page.evaluate((sid) => { const s = window._ctmState.sessions.get(sid); return (s.term || s._term).getSelection(); }, id);
    results.checks.push({ id: 'drag', reportsSent: after - before, selectionNonEmpty: !!selection, pass: (after - before) === 0 && !!selection });
  }

  // Shift-click -> zero reports.
  {
    const before = await sendCountSince(page, 0);
    await dispatchScreenClick(page, id, screenBox, 11, { shiftKey: true });
    await page.waitForTimeout(400);
    const after = await sendCountSince(page, 0);
    results.checks.push({ id: 'shift-click', reportsSent: after - before, pass: (after - before) === 0 });
  }

  // Double-click (detail: 2) -> zero reports.
  {
    const before = await sendCountSince(page, 0);
    await dispatchScreenClick(page, id, screenBox, 12, { detail: 2 });
    await page.waitForTimeout(400);
    const after = await sendCountSince(page, 0);
    results.checks.push({ id: 'double-click', reportsSent: after - before, pass: (after - before) === 0 });
  }

  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    process.exit(1);
  }
  const PORT = args.port;
  const BASE = `http://127.0.0.1:${PORT}`;
  // bin/ is inside packages/ctm, so Node's module resolution finds
  // node_modules/playwright from here — a literal specifier,
  // not a computed path (dynamic-require-lint requires declared sites for the latter).
  const { chromium } = require('playwright');

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1 && window._ctmState._serverReady === true,
    null,
    { timeout: 60000 },
  );
  await page.evaluate(() => {
    try { window.showCodingAgentHookSetupDialog = async function () {}; window.closeCodingAgentHookSetupDialog && window.closeCodingAgentHookSetupDialog(); } catch { /* expected: best-effort dialog suppression on pages that don't define it */ }
  });

  let id = args.session;
  if (!id || args.create) {
    id = await page.evaluate(({ cmd, args: cliArgs, agentType }) => new Promise((resolve, reject) => {
      const newId = crypto.randomUUID();
      const ws = window._ctmState.ws;
      const t = setTimeout(() => reject(new Error('create timeout')), 30000);
      ws.addEventListener('message', function on(ev) {
        try {
          const m = JSON.parse(ev.data);
          if (m.type === 'created' && m.id === newId) { clearTimeout(t); ws.removeEventListener('message', on); resolve(newId); }
          if (m.type === 'error' && m.id === newId) { clearTimeout(t); reject(new Error(m.message)); }
        } catch { /* expected: non-JSON or unrelated ws frames are not this create's answer */ }
      });
      ws.send(JSON.stringify({ type: 'create', id: newId, cmd, args: cliArgs, agentType, cols: 120, rows: 30 }));
    }), { cmd: args.agent, args: [], agentType: args.agent });
  }

  await page.evaluate((sid) => activateTab(sid), id);
  await page.waitForFunction((sid) => window._ctmState.activeTab === sid, id, { timeout: 30000 });

  // Wait for the real Claude Code fullscreen bootstrap: alternate buffer + a proven mouse claim.
  // "may take a few seconds" per the brief -- poll rather than a single fixed sleep.
  const bootstrap = await page.waitForFunction((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const t = s && (s.term || s._term);
    if (!s || !t) return false;
    const isAlt = t.buffer.active.type === 'alternate' || s._tuiAltScreen === true;
    const mouse = s._mouse;
    // A proven CLAIM (terminalMouseState's `active`): tracking !== 'none' and a
    // recognized encoding. A truthy-but-'none' tracking string is NOT a claim.
    if (isAlt && mouse && mouse.tracking && mouse.tracking !== 'none' && mouse.encoding) {
      return { isAlt, mouse: { tracking: mouse.tracking, encoding: mouse.encoding } };
    }
    return false;
  }, id, { timeout: 30000, polling: 250 }).then((h) => h.jsonValue()).catch((e) => ({ error: String(e && e.message || e) }));

  if (args.clicks && args.clickVariant) {
    const result = await runClickVariantMode(page, id, args, bootstrap);
    console.log(JSON.stringify(result, null, 2));
    if (args.json) fs.writeFileSync(args.json, JSON.stringify(result, null, 2));
    await browser.close();
    return;
  }

  if (args.clicks) {
    const result = await runClicksMode(page, id, BASE, args, bootstrap);
    console.log(JSON.stringify(result, null, 2));
    if (args.json) fs.writeFileSync(args.json, JSON.stringify(result, null, 2));
    await browser.close();
    return;
  }

  // Fill the transcript without spending model tokens: `!` runs a shell command whose output
  // becomes transcript rows.
  await page.evaluate((sid) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '! seq 1 400\r' }));
  }, id);
  await page.waitForTimeout(1500);
  await page.evaluate((sid) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '! seq 401 800\r' }));
  }, id);
  await page.waitForTimeout(1500);

  // Verify scrolling works at all: one wheel-up, confirm a repaint.
  const screenLocator = page.locator('.xterm-screen:visible').first();
  const box = await screenLocator.boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const preCheckSeq = await page.evaluate((sid) => Number(window._ctmState.sessions.get(sid)._stateSyncLastRenderedSeq) || 0, id);
  let postCheckSeq = preCheckSeq;
  for (let attempt = 0; attempt < 3 && postCheckSeq === preCheckSeq; attempt++) {
    await page.evaluate(({ sid, cx, cy }) => {
      const s = window._ctmState.sessions.get(sid);
      const screenEl = s.term.element.querySelector('.xterm-screen');
      screenEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
    }, { sid: id, cx, cy });
    await page.waitForTimeout(700);
    postCheckSeq = await page.evaluate((sid) => Number(window._ctmState.sessions.get(sid)._stateSyncLastRenderedSeq) || 0, id);
  }
  const scrollVerified = postCheckSeq !== preCheckSeq;

  // Install instrumentation ONCE: DOM wheel events, ws 'input' sends matching
  // isPureMouseReportInput, term.write byte counts, onRender seq timeline. All relative to
  // performance.now(); read back per gesture window.
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const t = s.term || s._term;
    window.__probe = { wheelEvents: [], sends: [], writes: [], renders: [] };
    const screenEl = t.element.querySelector('.xterm-screen');
    screenEl.addEventListener('wheel', (e) => {
      window.__probe.wheelEvents.push({ t: performance.now(), deltaY: e.deltaY });
    }, { capture: false, passive: true }); // HANDLE: observation-only listener; passive so it never competes with the app listener's preventDefault
    const wsObj = window._ctmState.ws;
    const origSend = wsObj.send.bind(wsObj);
    wsObj.send = (data) => {
      try {
        const m = JSON.parse(data);
        if (m && m.type === 'input' && m.id === sid && window.MouseInputClass && window.MouseInputClass.isPureMouseReportInput(m.data)) {
          window.__probe.sends.push({ t: performance.now(), reports: window.MouseInputClass.countMouseReports(m.data) });
        }
      } catch { /* expected: non-JSON or non-input ws frames are not wheel-report sends */ }
      return origSend(data);
    };
    const origWrite = t.write.bind(t);
    t.write = (data, cb) => {
      const len = typeof data === 'string' ? data.length : (data && data.byteLength) || 0;
      window.__probe.writes.push({ t: performance.now(), bytes: len });
      return origWrite(data, cb);
    };
    t.onRender(() => {
      window.__probe.renders.push({ t: performance.now(), seq: Number(s._stateSyncLastRenderedSeq) || 0 });
    });
  }, id);

  async function runGesture(gesture) {
    const gestureStartWall = await page.evaluate(() => performance.now());
    const result = await page.evaluate(({ sid, events, cx, cy }) => new Promise((resolve) => {
      const s = window._ctmState.sessions.get(sid);
      const screenEl = s.term.element.querySelector('.xterm-screen');
      const startAt = performance.now();
      let dispatched = 0;
      function fire(i) {
        if (i >= events.length) { resolve({ dispatched, endAt: performance.now() }); return; }
        const ev = events[i];
        const delay = Math.max(0, ev.t - (performance.now() - startAt));
        setTimeout(() => {
          screenEl.dispatchEvent(new WheelEvent('wheel', {
            deltaY: ev.deltaY, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true,
          }));
          dispatched++;
          fire(i + 1);
        }, delay);
      }
      fire(0);
    }), { sid: id, events: gesture.events, cx, cy });
    // Drain window: G3 needs up to 20s for the last onRender with a seq change; others settle fast.
    const drainBudgetMs = gesture.name === 'G3-fling' ? 20000 : 1500;
    const startPoll = Date.now();
    let lastSeq = await page.evaluate((sid) => Number(window._ctmState.sessions.get(sid)._stateSyncLastRenderedSeq) || 0, id);
    let lastChangeAt = Date.now();
    while (Date.now() - startPoll < drainBudgetMs) {
      await page.waitForTimeout(150);
      const seq = await page.evaluate((sid) => Number(window._ctmState.sessions.get(sid)._stateSyncLastRenderedSeq) || 0, id);
      if (seq !== lastSeq) { lastSeq = seq; lastChangeAt = Date.now(); }
      else if (Date.now() - lastChangeAt > 600) break; // settled: 600ms with no further applied-seq change
    }
    const gestureEndWall = await page.evaluate(() => performance.now());
    return { gestureStart: gestureStartWall, gestureEnd: gestureEndWall, dispatched: result.dispatched };
  }

  const gestures = [buildGestureG1(), buildGestureG2(-1), buildGestureG3()];
  const gestureWindows = [];
  for (const g of gestures) {
    const win = await runGesture(g);
    gestureWindows.push({ name: g.name, ...win });
    await page.waitForTimeout(3000); // quiet gap between gestures
  }
  // Return-to-bottom gesture (not part of the measured numbers, but keeps the rig repeatable run-to-run).
  const g2down = buildGestureG2(1);
  const returnWin = await runGesture(g2down);
  gestureWindows.push({ name: g2down.name, ...returnWin });

  await page.waitForTimeout(2200); // let the server's session-diagnostics batcher flush (1500ms default)

  const probeData = await page.evaluate(() => window.__probe);
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  const diagResp = await httpGetJson(`${BASE}/api/diagnostics/session-diagnostics?session=${id}&hours=1&limit=500`);
  const serverRows = (diagResp.rows || []).map((r) => ({ ...r, _atMs: Date.parse(`${r.at.replace(' ', 'T')}Z`) }));

  const summaries = gestureWindows.map((w) => summarizeGesture(w.name, {
    wheelEvents: probeData.wheelEvents,
    sends: probeData.sends,
    renders: probeData.renders,
    gestureStart: w.gestureStart,
    gestureEnd: w.gestureEnd,
    timeOrigin,
  }, serverRows));

  const clientGestureSummaryRows = serverRows.filter((r) => r.event === 'client-wheel-gesture-summary');

  // HEAD reproduces reports != events, AND p99 >= 150ms, on at least one measured gesture
  // (G1/G2/G3 -- not the unmeasured return gesture).
  const measured = summaries.filter((s) => s.name === 'G1-trackpad' || s.name === 'G2-notch' || s.name === 'G3-fling');
  const reportsNeqEvents = measured.some((s) => s.events > 0 && s.reportsSent !== s.events);
  const p99Over150 = measured.some((s) => Number.isFinite(s.rttP99) && s.rttP99 >= 150);
  const gateHeld = reportsNeqEvents && p99Over150;

  const summaryJson = {
    port: PORT,
    sessionId: id,
    bootstrap,
    scrollVerified,
    pageErrors,
    gestures: summaries,
    clientGestureSummaryRowsSeen: clientGestureSummaryRows.length,
    ac0b: { held: gateHeld, reportsNeqEvents, p99Over150 },
  };

  console.log(JSON.stringify(summaryJson, null, 2));
  console.log('');
  console.log('gesture         events  reports  reportsPerEvent  frames  maxFrameSeqJump  rttP50  rttP99  drainMs  srv_p50  srv_p99  srv_maxBatch');
  for (const s of summaries) {
    console.log([
      s.name.padEnd(15),
      String(s.events).padEnd(7),
      String(s.reportsSent).padEnd(8),
      (s.reportsPerEvent == null ? '-' : s.reportsPerEvent.toFixed(2)).padEnd(16),
      String(s.frames).padEnd(7),
      String(s.maxFrameSeqJump).padEnd(11),
      (s.rttP50 == null ? '-' : Math.round(s.rttP50)).toString().padEnd(7),
      (s.rttP99 == null ? '-' : Math.round(s.rttP99)).toString().padEnd(7),
      (s.drainMs == null ? '-' : Math.round(s.drainMs)).toString().padEnd(8),
      (s.server.recvToFirstOutputMsP50 == null ? '-' : Math.round(s.server.recvToFirstOutputMsP50)).toString().padEnd(8),
      (s.server.recvToFirstOutputMsP99 == null ? '-' : Math.round(s.server.recvToFirstOutputMsP99)).toString().padEnd(8),
      s.server.reportsInBatchMax,
    ].join(' '));
  }
  console.log('');
  console.log(`gate: ${gateHeld ? 'HELD' : 'NOT HELD'} (reports!=events on some gesture: ${reportsNeqEvents}; p99>=150ms on some gesture: ${p99Over150})`);

  if (args.json) {
    fs.writeFileSync(args.json, JSON.stringify(summaryJson, null, 2));
  }

  // Best-effort: leave the real Claude session running for the caller to inspect/clean up
  // (the caller owns the dev instance lifecycle, per the brief). Only close our own page.
  await browser.close();
}

if (require.main === module) {
  main().catch((e) => {
    console.error('FAIL', e && e.stack || e); // REPORT: top-level probe failure, printed for the operator running the tool
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  makeRng,
  buildGestureG1,
  buildGestureG2,
  buildGestureG3,
  percentile,
  matchRtts,
  summarizeGesture,
};
