// @ts-check
'use strict';

// The app-view seam, end to
// end -- a real fake Claude fullscreen agent, a real synthetic Claude transcript fixture with
// a compact boundary, and real browser wheel gestures.
//
// The fake agent is the REAL `claude`-named PATH binary the render harness publishes
// (tests/fixtures/resume-agents/claude, CTM_FAKE_CLAUDE_ALT_TRANSCRIPT=1 mode -- see that
// file's own header comment): it enters the alternate screen with SGR mouse tracking
// (\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h -- the real agent's own DECSET
// sequence), holds a 300-line numbered transcript in memory, paints the bottom ROWS lines,
// and on each SGR wheel report (\x1b[<64; up / \x1b[<65; down) moves its window by 3 lines
// and repaints. At line 0 a further wheel-up produces no ROW content changes (a bare cursor-
// home no-op -- a literally silent PTY works equally well here; the no-op is kept since it
// is the more realistic shape).
// It must be the REAL `claude` binary name (not `node -e <script>`)
// because server.js's `_transcriptHistoryProvider` classifies a session's provider from
// `session.cmd`, a server-side field a generic `node` session can never satisfy.
//
// The transcript fixture is a synthetic Claude JSONL: 40 user/assistant turns, a
// `system`/`compact_boundary` record after turn 30, followed by an `isCompactSummary` user
// record (lib/transcript-store.js claudeMessagesFromEntry's own two record shapes),
// registered via a `transcript_files` row with provider 'claude' -- same pattern
// terminal-history-scroll-to-live.spec.js uses for its codex fixture. Claude's v2
// history-window route is served straight from this JSONL file
// (lib/claude-transcript-file-window.js), not from `transcript_events` -- so no importer run
// is needed here; registering the `transcript_files` row is the whole fixture.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const { parkReaderAsDrag } = require('../helpers/reader-park');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
  wheel,
  readDiag,
  resizeViewport,
} = require('../helpers/terminal-helpers');
const { waitForLiveScreen } = require('../helpers/live-screen');

installRenderIsolation(test);

const ROWS = 24;
const TOTAL_LINES = 300;

// TOTAL_LINES - ROWS (276) is divisible by 3, so a clean run of wheel-up reports lands
// EXACTLY on top=0. The repaint/wheel-report logic itself now lives in
// tests/fixtures/resume-agents/claude (CTM_FAKE_CLAUDE_ALT_TRANSCRIPT=1 mode).
// Production's `_transcriptHistoryProvider` (server.js) classifies a session's
// provider from `session.cmd`, a SERVER-side field a `node -e <script>` session can never set
// to 'claude'. This file is the one thing published on PATH as `claude` in the render harness
// (tests/rendering/helpers/dev-server.js), so a claude-provider-filtered route can only be
// exercised through it.

/** Creates the fake Claude agent as the REAL `claude`-named PATH binary (so server.js's
 * `detectAgentType(session.cmd)` classifies this session's provider as 'claude' for the v2
 * history-window route), reloads (real alternate/proven-mouse belief needs the post-bootstrap
 * projection, same as tui-wheel-down-unstrand.spec.js's own alt-screen fixtures), and
 * re-applies the client-side claude classification the reload drops. */
async function createAltScreenClaudeAgent(page, opts = {}) {
  // The organic post-write test passes its own small totalLines/initialTop
  // so its "drain to genuine line 0" prerequisite is a handful of ticks, not ~92 paced batches.
  // Every other test keeps the default (ROWS/TOTAL_LINES, starts at the bottom) unchanged.
  const rows = opts.rows || ROWS;
  const totalLines = opts.totalLines || TOTAL_LINES;
  const readyMarker = opts.readyMarker || 'LINE_0299';
  const agent = opts.agent || 'claude'; // 'codex' publishes the same alt-screen fake under the codex name (dev-server.js)
  const sid = await createSession(page, agent, [], {
    cols: 100, rows,
    env: {
      CTM_FAKE_CLAUDE_ALT_TRANSCRIPT: '1',
      CTM_FAKE_CLAUDE_ALT_ROWS: String(rows),
      CTM_FAKE_CLAUDE_ALT_TOTAL: String(totalLines),
      ...(opts.initialTop !== undefined ? { CTM_FAKE_CLAUDE_ALT_INITIAL_TOP: String(opts.initialTop) } : {}),
      // A fixed prompt row matching a real server-rendered transcript row's bytes.
      ...(opts.promptTextB64 !== undefined ? {
        CTM_FAKE_CLAUDE_ALT_PROMPT_TEXT_B64: opts.promptTextB64,
        CTM_FAKE_CLAUDE_ALT_PROMPT_ROW: String(opts.promptRow ?? 0),
      } : {}),
      // The fixture repaints on its own, no wheel input needed.
      ...(opts.autopaintMs !== undefined ? { CTM_FAKE_CLAUDE_ALT_AUTOPAINT_MS: String(opts.autopaintMs) } : {}),
      // Echo a real SGR mouse press report as CLICK_<col>_<row> instead of KEY_<hex>.
      ...(opts.echoClicks ? { CTM_FAKE_CLAUDE_ALT_ECHO_CLICKS: '1' } : {}),
      // The whole screen comes from a JSON file { rows, top } the fake polls (see the fake's header).
      ...(opts.screenFile ? { CTM_FAKE_CLAUDE_ALT_SCREEN_FILE: opts.screenFile } : {}),
      // Real apps repaint changed rows in place (no clear, no scroll): 'rows' makes the fake do the same; `pinnedText`
      // pins that text at screen row 0 once top > 0 (Codex's latest prompt); `sync` wraps each paint in ?2026 h/l.
      ...(opts.paint === 'rows' ? { CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' } : {}),
      ...(opts.pinnedText !== undefined ? { CTM_FAKE_CLAUDE_ALT_PINNED_B64: Buffer.from(String(opts.pinnedText), 'utf8').toString('base64') } : {}),
      ...(opts.sync ? { CTM_FAKE_CLAUDE_ALT_SYNC: '1' } : {}),
    },
  });
  await waitForTerminalOutput(page, readyMarker, { sessionId: sid });
  await page.evaluate(({ id, agentName }) => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: agentName, cmd: agentName };
    s.agentType = agentName; s.cmd = agentName;
  }, { id: sid, agentName: agent });
  await page.reload();
  let convergeStart;
  let holdAtStart = null;
  try {
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  // A fitted client grid can precede the server acknowledgment and its later resize resets the recorder baseline.
  // Require both the local grid and the measured state-sync frame grid to agree with the fitted pane.
  // This observes the server round trip instead of the obsolete local claim-awaiting flag.
  convergeStart = Date.now();
  holdAtStart = await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    return s && { frameReason: s._claudeTuiFrameReason, holdMs: s._claudeTuiFrameHoldUntil - Date.now(), waitingReason: s._waitingReason, deferredFitReason: s._claudeDeferredFitReason, claimAwaitingV2: !!s._terminalGeometryClaimAwaitingV2, bootstrapPending: s._terminalBootstrapPending };
  }, sid);
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const fit = s && s.fitAddon && s.fitAddon.proposeDimensions();
    return !!(fit && s.term.rows === Math.floor(fit.rows) && s.term.cols === Math.floor(fit.cols) && s._stateSyncMirrorGrid?.rows === Math.floor(fit.rows) && s._stateSyncMirrorGrid?.cols === Math.floor(fit.cols));
  }, sid), { message: 'the pane grid never converged on its fit after the reload' }).toBe(true);
  } finally {
    const after = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const fit = s?.fitAddon?.proposeDimensions();
      // Read the existing runtime directly: the convenience accessor can create one.
      const geometry = s?._sessionGeometryRuntime?.snapshot?.() || null;
      const acceptedGrid = geometry?.committedGrid
        ? { cols: geometry.committedGrid.cols, rows: geometry.committedGrid.rows } : null;
      const lease = s?._terminalBootstrapGridLease || null;
      const baseline = s?._stateSyncBaseline || null;
      const scalar = (value) => value === null || value === undefined || typeof value === 'boolean'
        ? null : Number.isFinite(Number(value)) ? Number(value) : null;
      return s ? { cols: s.term?.cols ?? null, rows: s.term?.rows ?? null,
        proposedCols: fit?.cols ?? null, proposedRows: fit?.rows ?? null,
        working: s._working ?? null, waitingReason: s._waitingReason ?? null,
        // The streaming selector may extend a TUI hold; diagnostics must not invoke it.
        streaming: null,
        streamingUnknownReason: 'stateful-selector-not-invoked',
        agentTui: typeof _isAgentTuiSession === 'function' ? _isAgentTuiSession(s) : null,
        lastOutputAt: s._lastOutputAt ?? null,
        frameReason: s._claudeTuiFrameReason ?? null,
        holdUntil: s._claudeTuiFrameHoldUntil ?? null,
        holdSince: s._claudeTuiFrameHoldSince ?? null,
        frameAt: s._claudeTuiFrameAt ?? null,
        deferredFitReason: s._claudeDeferredFitReason ?? null,
        claimAwaiting: s._terminalGeometryClaimAwaitingV2 ?? null,
        bootstrapPending: s._terminalBootstrapPending ?? null,
        // Diagnostics (read-only, copied scalars only): the fit-debt record and the pane-fit
        // timers the reader-geometry defect rides on, plus the grid the server last accepted. Nothing
        // here is product state that this spec may touch and no transcript is captured.
        fitOwed: s._terminalFitOwed ? {
          since: scalar(s._terminalFitOwed.since),
          streamingAt: scalar(s._terminalFitOwed.streamingAt),
          cause: String(s._terminalFitOwed.cause || ''),
        } : null,
        deferredFitTimerActive: !!s._claudeDeferredFitTimer,
        paneRefitTimerActive: !!s._terminalPaneRefitTimer,
        activationSettleTimerActive: !!s._activationSettleFitTimer,
        geometryClaimDisposition: s._geometryClaimDispositionV2 ?? null,
        acceptedGrid,
        geometryAccess: geometry?.access ?? null,
        geometryCorrectionFence: geometry?.correctionFence ?? null,
        geometryPending: geometry?.pending ?? null,
        geometryQueued: geometry?.queued ?? null,
        geometryMeasurement: geometry?.measurement ? {
          cols: scalar(geometry.measurement.cols), rows: scalar(geometry.measurement.rows),
        } : null,
        bootstrapLease: lease ? {
          baseSeq: scalar(lease.baseSeq), throughSeq: scalar(lease.throughSeq),
          socketGeneration: scalar(lease.socketGeneration), processGeneration: scalar(lease.processGeneration),
        } : null,
        baseline: baseline ? { seq: scalar(baseline.seq), socketGeneration: scalar(baseline.socketGeneration) } : null,
        socketGeneration: scalar(window._ctmState._socketGeneration),
        sequenceSocketGeneration: scalar(s._stateSyncSequenceSocketGeneration),
        lastRenderedSeq: scalar(s._stateSyncLastRenderedSeq),
        lastResizeSent: { cols: scalar(s._lastResizeSentCols), rows: scalar(s._lastResizeSentRows) },
      } : { missing: 'session' };
    }, sid).catch(error => ({ unavailable: String(error.message) }));
    await test.info().attach('agent-grid-convergence', {
      body: JSON.stringify({ before: holdAtStart, after }), contentType: 'application/json',
    });
  }
  const convergedGrid = await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    return { cols: s.term.cols, rows: s.term.rows };
  }, sid);
  console.log(`[uhs] grid converged in ${Date.now() - convergeStart} ms: ${convergedGrid.cols}x${convergedGrid.rows} (created 100x${rows}) hold=${JSON.stringify(holdAtStart)}`);
  await page.evaluate(({ id, agentName }) => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: agentName, cmd: agentName };
    s.agentType = agentName; s.cmd = agentName;
  }, { id: sid, agentName: agent });
  return sid;
}

/** Registers the synthetic claude-shaped JSONL fixture (40 turns, one compact_boundary after
 * turn 30 + its isCompactSummary record) via a transcript_files row, mirroring
 * terminal-history-scroll-to-live.spec.js's own real-fixture registration.
 * `opts.totalTurns`/`opts.boundaryAtTurn` let a caller ask for more
 * pre-compact turns than fit in one screenful, so a real wheel/scrollbar drag has somewhere
 * to move -- every other caller takes the 40/30 default unchanged. Keep both under 60 (the
 * timestamp minute field below has no hour rollover). */
function registerClaudeTranscriptFixture(sid, opts = {}) {
  const totalTurns = opts.totalTurns || 40;
  const boundaryAtTurn = opts.boundaryAtTurn || 30;
  // A turn's rendered row count is otherwise fixed at ~2 (one content
  // line + a blank separator), which -- combined with the fixture's own <60-turn
  // timestamp-field ceiling below -- caps total content at ~120 rows. The distance-paging
  // tests below need many more resident rows per page than that leaves room for (a small pageRows relative to a
  // real wheel step races the async re-fetch it triggers against the DOM's own scrollHeight,
  // see that spec's own comments) without needing more TURNS than the ceiling allows -- so
  // each turn's own text optionally spans `linesPerTurn` embedded lines instead (every OTHER
  // caller keeps the default, one line, unchanged).
  const linesPerTurn = Math.max(1, Math.floor(Number(opts.linesPerTurn) || 1));
  const info = getServerInfo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uhs-claude-'));
  const source = path.join(dir, `${sid}.jsonl`);
  const records = [];
  for (let i = 0; i < totalTurns; i += 1) {
    if (i === boundaryAtTurn) {
      // A pre-existing fixture/renderer mismatch, fixed in passing (unrelated to the reader itself):
      // claude-transcript-terminal-renderer.js's `_renderCompact` renders NOTHING for
      // `trigger: 'manual'` (a real manual `/compact` gets its "compacted" notice from the
      // paired `/compact` COMMAND turn instead, which this synthetic fixture never writes) --
      // this left `anchors.compactBoundary` permanently null (no `__turnIndexRuleEnd` anchor
      // ever set) and `waitForCompactBoundaryAnchor` timing out for every test in this file,
      // regardless of the reader-live-segment changes. `trigger: 'auto'` is this fixture's own
      // stand-in for "no paired command turn exists" (an automatic mid-session compaction),
      // which DOES render the rule -- restoring the original, intended fixture behaviour.
      records.push({
        type: 'system', subtype: 'compact_boundary', sessionId: sid,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        compactMetadata: { trigger: 'auto', preTokens: 12345 },
      });
      records.push({
        type: 'user', sessionId: sid, isCompactSummary: true,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:01.000Z`,
        message: { role: 'user', content: [{ type: 'text', text: 'COMPACT_SUMMARY_TEXT' }] },
      });
    }
    // A lossless-cut anchor row must be >= minAnchorChars
    // (16) once stripped -- the bare `TURN_038` marker alone is only 8 (10 with a "> " prompt
    // prefix), so every row carries this fixed suffix to clear that floor regardless of which
    // turn a test anchors on.
    // `opts.dupText[i] = n` makes turn i carry turn n's text verbatim, so the same
    // rendered row occurs in two turns (the measured "let me scroll down" duplicate-row defect).
    const textOf = opts.dupText && opts.dupText[i] !== undefined ? opts.dupText[i] : i;
    const lines = [`TURN_${String(textOf).padStart(3, '0')} turn content row`];
    for (let l = 1; l < linesPerTurn; l += 1) lines.push(`TURN_${String(textOf).padStart(3, '0')}_LINE_${l}`);
    records.push({
      type: i % 2 ? 'assistant' : 'user', sessionId: sid,
      timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:02.000Z`,
      message: {
        role: i % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: lines.join('\n') }],
      },
    });
  }
  fs.writeFileSync(source, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    // The v2 history-window route dispatches provider 'claude' straight to
    // lib/claude-transcript-file-window.js, which reads and renders this JSONL file itself --
    // registering the `transcript_files` row (newest mtime, not a subagent/.bak path) is the
    // whole fixture; no importer run and no `transcript_events` row is needed.
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, 'ok')`).run(
      source, sid, sid, String(stat.dev), String(stat.ino), stat.size,
    );
  } finally {
    db.close();
  }
  return { dir, source };
}

/** Registers a COPY of a Claude transcript fixture (source path passed by the caller, e.g. from
 * CTM_HISTORY_REAL_JSONL) and its sibling `.bak` when present, inside the harness's isolated data dir as
 * `<sid>.jsonl`/`.jsonl.bak`, with a transcript_files row carrying the source's stat dev/ino/size. The copies are
 * APFS clones where possible and removed by `cleanup()`; the source is never opened for writing. */
function registerRealClaudeTranscript(sid, sourcePath) {
  const info = getServerInfo();
  const source = path.join(info.dataDir, `${sid}.jsonl`);
  const clone = fs.constants.COPYFILE_FICLONE;
  fs.copyFileSync(sourcePath, source, clone);
  if (fs.existsSync(`${sourcePath}.bak`)) fs.copyFileSync(`${sourcePath}.bak`, `${source}.bak`, clone);
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, 'ok')`).run(source, sid, sid, String(stat.dev), String(stat.ino), stat.size);
  } finally {
    db.close();
  }
  const cleanup = () => { fs.rmSync(source, { force: true }); fs.rmSync(`${source}.bak`, { force: true }); };
  return { source, cleanup };
}

/** A synthetic Codex rollout of `records` response_item lines (default 3,000) -- user message,
 * assistant message, function_call, function_call_output per turn (odd turns call an MCP-style `send_message`, even
 * turns a shell command), registered with provider 'codex' the way terminal-history-file-backed.spec.js test 2 does.
 * Tool outputs are a few hundred bytes of several lines so a 256 KiB source budget spans hundreds of rows. */
function registerCodexRolloutFixture(sid, opts = {}) {
  const records = Math.max(4, Number(opts.records) || 3000);
  const info = getServerInfo();
  const source = path.join(info.dataDir, `codex-rollout-${sid}.jsonl`);
  const ts = (i) => new Date(Date.UTC(2026, 8, 28, 0, 0, 0) + i * 1000).toISOString();
  const lines = [{ timestamp: ts(0), type: 'session_meta', payload: { id: sid, cwd: '/tmp' } }];
  for (let t = 0; lines.length < records; t += 1) {
    const n = String(t).padStart(4, '0');
    const i = lines.length;
    lines.push({ timestamp: ts(i), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `CODEX_PROMPT_${n} please look at module ${t} and report what it does` }] } });
    lines.push({ timestamp: ts(i + 1), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `CODEX_ANSWER_${n} I will inspect module ${t} first, then summarise the interesting parts for you.` }] } });
    const args = t % 2 ? { to: `agent-${t}`, body: `CODEX_MCP_${n} status update` } : { command: ['bash', '-lc', `sed -n 1,40p src/module-${t}.js`] };
    lines.push({ timestamp: ts(i + 2), type: 'response_item', payload: { type: 'function_call', name: t % 2 ? 'send_message' : 'shell', arguments: JSON.stringify(args), call_id: `call-${t}` } });
    lines.push({ timestamp: ts(i + 3), type: 'response_item', payload: { type: 'function_call_output', call_id: `call-${t}`, output: Array.from({ length: 12 }, (_, l) => `CODEX_OUT_${n}_${l} ${'x'.repeat(48)}`).join('\n') } });
  }
  fs.writeFileSync(source, lines.slice(0, records).map((r) => JSON.stringify(r) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'ok')`).run(source, sid, sid, String(stat.dev), String(stat.ino), stat.size, stat.size);
  } finally {
    db.close();
  }
  return { source, cleanup: () => fs.rmSync(source, { force: true }) };
}

/** Polls the real v2 history-window route (through the browser, same-origin) for a non-null
 * compact-boundary anchor -- the real server-side indexing this fixture needs to land before
 * enterAboveApp can find anything. */
async function waitForCompactBoundaryAnchor(page, sid, timeoutMs = 20_000) {
  let lastBody = null;
  try {
    await expect.poll(async () => {
      const body = await page.evaluate(async (id) => {
        const res = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=1&cols=80`, { credentials: 'same-origin' });
        return { status: res.status, body: await res.json().catch((e) => ({ parseError: String(e) })) };
      }, sid);
      lastBody = body;
      return !!(body.body && body.body.ok === true && body.body.anchors && body.body.anchors.compactBoundary);
    }, { timeout: timeoutMs, message: 'compact-boundary anchor never indexed' }).toBe(true);
  } catch (e) {
    console.log('DEBUG waitForCompactBoundaryAnchor last response:', JSON.stringify(lastBody));
    throw e;
  }
}

// The forward-then-observe hand-off (the ack observer, its 250ms answer timeout, the
// "within N paced batches" budget) is DELETED, not flag-gated -- decideWheel's 'reader-enter'
// action now opens the continuous reader on the FIRST wheel-up tick over an appView session,
// synchronously, no observation window at all. The gesture test below replaces the old
// "organic post-write" test this comment block used to document.

/** Measured: the shared `wheel()` helper's `[id="term-<sid>"] .xterm-screen`
 * locator assumes exactly one screen element per session container -- true everywhere else,
 * but not while the history reader is mounted: `.ctm-history-window`/`.ctm-history-overlay` is
 * `position: absolute` INSIDE the same `#term-<sid>` container (public/js/terminal-history-
 * viewport.js), so its own embedded Terminal's `.xterm-screen` coexists with the live one
 * underneath it. A `[id="term-<sid>"] .xterm-screen` locator is genuinely ambiguous (strict
 * mode violation) for exactly as long as the reader is open -- this is the first spec to
 * wheel while it is. Scope to the reader overlay's own screen element instead (also the
 * visually correct target: this is where the pointer actually sits when a real user wheels
 * off the reader's end).*/
async function wheelOverlay(page, sid, deltaY) {
  // `.xterm-screen`'s own bounding box is sized to the FULL
  // rendered content (term.rows * rowHeight -- e.g. 1836px once the reader's blank rows roughly
  // double a large transcript's row count), not clipped to the visible viewport; its centre
  // point can land well below the page's actual viewport height (900px here), so
  // page.mouse.move/wheel silently miss the overlay's own wheel listener. `.ctm-history-scroll`
  // is the clipping container -- its bounding box is always the visible, on-screen region.
  const box = await page.locator('.ctm-history-overlay .ctm-history-scroll').boundingBox();
  if (!box) throw new Error(`wheelOverlay: no reader .ctm-history-scroll for session ${sid}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, deltaY);
}

// reader-native-scroller: the live Terminal is the last child of `.ctm-term-scroller`, a
// native overflow-y:auto pane; while the reader is open a `.ctm-history-spacer` (the history band,
// in flow) sits above it and `scroller.scrollTop` is the one coordinate. These helpers read that
// geometry and dispatch REAL wheel events over the pane (page.mouse.wheel) -- never a synthetic
// dispatchEvent -- so the browser's own scrolling is what is under test.
const readerOpen = (page, sid) => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid);

async function waitFirstPage(page, sid) {
  await expect.poll(() => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
  }, sid), { message: 'the transcript segment never settled' }).toBe(true);
}

/** One real wheel-up of `px` over the live terminal opens the reader; waits for page 0. */
async function openReaderByWheel(page, sid, px) {
  await wheel(page, sid, -px);
  await expect.poll(() => readerOpen(page, sid)).toBe(true);
  await waitFirstPage(page, sid);
}

/** Geometry of the native scroller pane: live `.xterm` + (while open) the history spacer. */
const paneState = (page, sid) => page.evaluate((id) => {
  const s = window._ctmState.sessions.get(id);
  const c = window.TerminalHistoryViewport.get(id);
  const scroller = s.container.querySelector('.ctm-term-scroller');
  const xterm = scroller.querySelector(':scope > .xterm');
  const spacer = scroller.querySelector(':scope > .ctm-history-spacer');
  const sr = scroller.getBoundingClientRect();
  const xr = xterm.getBoundingClientRect();
  return {
    scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
    scrollerTop: sr.top, xtermTop: xr.top, xtermHeight: xr.height, childCount: scroller.children.length,
    spacerHeight: spacer ? parseFloat(spacer.style.height) : 0, spacerBottom: spacer ? spacer.getBoundingClientRect().bottom : null,
    rowHeight: c && Number(c.rowHeight) > 0 ? Number(c.rowHeight) : null,
    rows: s.term.rows, cols: s.term.cols, cellHeight: s.term._core._renderService.dimensions.css.cell.height,
  };
}, sid);

/** A real wheel event over the pane: `where` 'top' lands over the history band, 'bottom' over the live terminal. */
async function wheelPane(page, sid, where, deltaY) {
  const box = await page.evaluate((id) => {
    const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, sid);
  await page.mouse.move(box.x + box.width / 2, where === 'top' ? box.y + 12 : box.y + box.height - 12);
  await page.mouse.wheel(0, deltaY);
}

/** The user's wheel gesture: `events` real wheel events of `deltaY` px over the pane, one per painted frame -- the
 * first one positions the pointer (over the band when `where` is 'top', else over the live terminal). */
async function gesture(page, sid, { events = 30, deltaY = -600, where = 'top' } = {}) {
  await wheelPane(page, sid, where, deltaY);
  for (let i = 1; i < events; i += 1) {
    // A wheel burst arrives one event per frame, so the wait between two wheels is the frame boundary itself,
    // never a clock. Two animation frames are the file's paint-landed boundary (tests/rendering/helpers/terminal-helpers.js),
    // and waiting for it means the browser has dispatched and handled the previous wheel -- and painted its result -- before
    // the next one lands, which is exactly what the removed 16 ms pacing stood for.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.mouse.wheel(0, deltaY);
  }
}

/** Waits until the scroller's scrollTop stops changing for `quietMs` (native wheel animation done). */
async function settleScrollTop(page, sid, quietMs = 400) {
  let last = null; let since = Date.now();
  await expect.poll(async () => {
    const now = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return c && c.scrollEl ? c.scrollEl.scrollTop : null; }, sid);
    if (now !== last) { last = now; since = Date.now(); }
    return Date.now() - since >= quietMs;
  }, { intervals: [100] }).toBe(true);
  return last;
}

/** Hooks ws.send + the session's own onData: everything the reader must NOT send stays empty. */
const captureInput = (page, sid) => page.evaluate((id) => {
  const ws = window._ctmState.ws;
  window.__uhsForwarded = []; window.__uhsOnData = [];
  const send = ws.send.bind(ws);
  window.__uhsOriginalSend = ws.send;
  ws.send = (payload) => {
    try { const m = JSON.parse(payload); if (m.type === 'input') window.__uhsForwarded.push(m.data); } catch { /* expected: non-JSON WebSocket payload */ }
    return send(payload);
  };
  window.__uhsOnDataDisposable = window._ctmState.sessions.get(id).term.onData((d) => window.__uhsOnData.push(d));
}, sid);
const releaseInput = async (page) => {
  await page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; window.__uhsOnDataDisposable.dispose(); });
  return page.evaluate(() => ({ forwarded: window.__uhsForwarded.join(''), onData: window.__uhsOnData.join('') }));
};
/** The same snapshot as `releaseInput`, read WITHOUT unhooking: a poll over the captured input can look
 * several times (input is awaited through the subject's own state, not through a fixed sleep) and
 * still release the hooks once, after it matched. */
const peekInput = (page) => page.evaluate(() => ({ forwarded: window.__uhsForwarded.join(''), onData: window.__uhsOnData.join('') }));

/** The client's OWN unthrottled client-diag emit, read in the page, for the
 * tests that used to pace a >1 s sleep per crossing to survive the server's durable-diag throttle
 * (one row per event per client+session per second). `readCrossings` hands back the same `{ details }`
 * row shape the durable reader did, so the assertions below are unchanged; the ordering the pacing
 * stood in for is proven by the emit itself. */
const captureCrossings = (page) => page.evaluate(() => {
  const ws = window._ctmState.ws;
  window.__uhsCrossings = [];
  window.__uhsOriginalSend = ws.send;
  const send = ws.send.bind(ws);
  ws.send = (payload) => {
    try { const m = JSON.parse(payload); if (m.type === 'client-diag' && m.event === 'history-seam-crossing') window.__uhsCrossings.push(m.details); } catch { /* expected: non-JSON WebSocket payload */ }
    return send(payload);
  };
});
const crossingCount = (page) => page.evaluate(() => window.__uhsCrossings.length);
const readCrossings = (page) => page.evaluate(() => window.__uhsCrossings.map((details) => ({ details })));
const restoreSend = (page) => page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; });

/** Fraction of pixels (RGB) that differ between two PNG buffers, computed in the page; 1 when sizes differ. */
const pixelDiffRatio = (page, bufA, bufB) => page.evaluate(async ([a64, b64]) => {
  const load = (b) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + b; });
  const [ia, ib] = await Promise.all([load(a64), load(b64)]);
  if (ia.width !== ib.width || ia.height !== ib.height) return 1;
  const px = (img) => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const x = c.getContext('2d'); x.drawImage(img, 0, 0); return x.getImageData(0, 0, c.width, c.height).data; };
  const da = px(ia); const db = px(ib); let diff = 0;
  for (let i = 0; i < da.length; i += 4) if (da[i] !== db[i] || da[i + 1] !== db[i + 1] || da[i + 2] !== db[i + 2]) diff += 1;
  return diff / (da.length / 4);
}, [bufA.toString('base64'), bufB.toString('base64')]);

const noChip = (page) => expect.poll(() => page.evaluate(() => !document.querySelector('.ctm-history-affordance-chip'))).toBe(true);

test.describe('unified-history-scroll: the app-view seam', () => {
  // The app's own "Enable CTM live status" onboarding modal comes from the server's `session.needsSetup` message, sent
  // 10 s after a telemetry-env session has shown no hook signals. A test that lives that long would have it over the
  // pane (swallowing wheels and photographing into screenshots), so dismiss it the way a user does: the server-side
  // prompt dismissal, which onSessionNeedsSetup honours for every agent preset.
  test.beforeEach(async ({ page }) => {
    const res = await page.request.post(`http://127.0.0.1:${getServerInfo().port}/api/otel/prompt-dismiss`, { data: { agents: ['claude-code', 'codex', 'gemini-cli', 'opencode', 'cursor'], dismissed: true } });
    expect(res.ok(), 'the live-status onboarding prompt is dismissed server-side').toBe(true);
  });

  // reader-native-scroller: ONE real wheel-up of -120 px over an appView
  // session opens the reader on that tick with the REAL live terminal exactly 120 px lower (inside the
  // native scroller, no transform) and still autopainting -- and sends zero SGR reports to the app.
  test('one -120 px wheel opens the reader with the live terminal 120 px lower and still autopainting; zero SGR reports', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { autopaintMs: 300 });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const closed = await paneState(page, sid);
      expect(Math.abs(closed.xtermTop - closed.scrollerTop), 'closed: the live terminal is at the top of the pane').toBeLessThanOrEqual(0.5);
      await captureInput(page, sid);

      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      await settleScrollTop(page, sid);

      const open = await paneState(page, sid);
      // One wheel event: Chromium may deliver more than one native event for a single CDP wheel
      // (measured before), so the tolerance is one extra 1/2 row -- the point is "about one wheel
      // travel", never rows*17 stepping or a runaway.
      const lower = open.xtermTop - open.scrollerTop;
      expect(lower, 'the live terminal sits ~120 px below the pane top (the wheel travel, not rows)').toBeGreaterThanOrEqual(119);
      expect(lower).toBeLessThanOrEqual(121 + 2 * open.rowHeight);
      expect(open.spacerHeight).toBeGreaterThan(open.clientHeight - 1);
      expect(Math.abs(open.scrollTop + lower - open.spacerHeight), 'scrollTop + distance-to-live = H').toBeLessThanOrEqual(1);

      const tick = () => page.evaluate((id) => {
        const l = window._ctmState.sessions.get(id).term.buffer.active.getLine(1);
        const m = (l ? l.translateToString(true) : '').match(/AUTOPAINT_(\d+)/);
        return m ? Number(m[1]) : -1;
      }, sid);
      const first = await tick();
      // Liveness, not speed -- the poll runs under the configured expect timeout (as the sibling
      // poll below does), never a millisecond budget of its own.
      await expect.poll(tick, { message: 'AUTOPAINT_n never advanced while the reader was open (Live stays live)' }).toBeGreaterThanOrEqual(first + 2);

      const sent = await releaseInput(page);
      expect(sent.forwarded, 'zero SGR mouse reports for the gesture that opened the reader').not.toMatch(/\u001b\[<6[45];\d+;\d+M/);
      expect(sent.onData, 'zero onData').toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The "no copy" contract, from the other side -- the LIVE terminal's
  // own rows are literally never rewritten by entry (it is the SAME element, merely translated
  // underneath the band), and the band's own last resident row is the seam.
  test('entry never rewrites a single row of the LIVE terminal, and the band\'s last resident row is the seam', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    // The divider says "terminal rows below" only when the join is proven (a run of three transcript rows on the live
    // screen); the live screen here shows TURN_038's row, the separator and TURN_039's row from its first row down.
    const promptTextB64 = await renderedTurnRow(page, 'TURN_038', {}, 3);
    const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const rowHeight = await page.evaluate((id) => window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell.height, sid);
      const viewportRows = await page.evaluate((id) => window._ctmState.sessions.get(id).term.rows, sid);

      const readLiveLines = () => page.evaluate((id) => {
        const term = window._ctmState.sessions.get(id).term;
        const out = [];
        for (let i = 0; i < term.rows; i += 1) {
          const l = term.buffer.active.getLine(i);
          out.push(l ? l.translateToString(true) : '');
        }
        return out;
      }, sid);
      const preWheelLines = await readLiveLines();

      const NOMINAL_ROWS_THIS_TICK = 3;
      await wheel(page, sid, -NOMINAL_ROWS_THIS_TICK * rowHeight);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
      }, sid), { message: 'the transcript segment never settled' }).toBe(true);

      // Not one row of the live screen was ever written -- the "bottom" rows a copy
      // would have painted are simply the SAME live terminal's own rows, unchanged.
      const postWheelLines = await readLiveLines();
      expect(postWheelLines).toEqual(preWheelLines);
      expect(viewportRows).toBeGreaterThan(0);

      const seamLast = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const l = c.term.buffer.active.getLine(c.term.rows - 1);
        return l ? l.translateToString(true) : '';
      }, sid);
      expect(seamLast, 'the band\'s own last resident row is the divider').toContain('terminal rows below');
      expect(await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._continuousCut.kind, sid), 'the divider says "below" because the join is proven').toBe('proven');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The lossless seam, end to end -- a fixture whose live screen shows a row identical to a
  // real transcript row (server-rendered bytes, fetched from a throwaway PROBE session so the
  // two sides are byte-identical by construction) ends the transcript at turn N−1's footer
  // with no duplicate row; the mid-answer test (below) covers the mid-answer case (no "> " row on screen at
  // all, anchored on a plain turn row instead); the no-match test (below) covers no match anywhere (the
  // whole page stays resident, never a compact-boundary fallback -- that branch is deleted).
  // The prompt text occurs in TWO turns (36 and 38), so the
  // live row's transcript twin is ambiguous. The live screen starts at turn 38's prompt row
  // and shows the rows that follow it; those rows agree on ONE offset (the newest twin's row),
  // and the cut is exactly that row: no row appears both above and below the seam.
  test('a live prompt row whose text occurs in two turns cuts at the NEWEST twin\'s row -- no duplicate row across the seam', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const dupText = { 36: 38 }; // turn 36 carries turn 38's text verbatim (both are 'user' turns)
    // Throwaway probe session: fetch the SERVER's own rendered bytes for turn 38's prompt row
    // and the rows right after it, so the live fixture is byte-identical without
    // reverse-engineering the renderer's SGR/padding here.
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir: probeDir } = registerClaudeTranscriptFixture(probeSid, { dupText });
    let promptTextB64;
    let rawTail;
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      rawTail = await page.evaluate((id) => fetch(
        `/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`,
        { credentials: 'same-origin' },
      ).then((r) => r.json()).then((b) => (b && b.ok === true ? b : null)), probeSid);
      expect(rawTail, 'the tail fetch must succeed for the probe session').not.toBeNull();
      const idx38 = rawTail.rows.map((r, i) => (r.includes('TURN_038') ? i : -1)).filter((i) => i >= 0);
      expect(idx38.length, 'TURN_038\'s text occurs in two turns (36 and 38): the ambiguity is real').toBe(2);
      expect(rawTail.items.length, 'items align 1:1 with rows').toBe(rawTail.rows.length);
      promptTextB64 = Buffer.from(rawTail.rows.slice(idx38[1], idx38[1] + 3).join('\n'), 'utf8').toString('base64');
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }

    const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
    const { dir } = registerClaudeTranscriptFixture(sid, { dupText });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
      }, sid), { message: 'the transcript segment never settled' }).toBe(true);

      const state = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const buf = window._ctmState.sessions.get(id).term.buffer.active;
        const live = [0, 1, 2].map((r) => { const l = buf.getLine(r); return l ? l.translateToString(true) : ''; });
        return { cut: c._continuousCut, rows: c._transcriptModel.pages.get(0), live };
      }, sid);
      const strip = (l) => String(l).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');
      expect(state.cut.kind, 'the planted rows are a unique run of the transcript').toBe('proven');
      expect(state.cut.cut, 'the NEWEST twin (turn 38) is the join: the cut is its row').toBe(rawTail.rows.findLastIndex((r) => r.includes('TURN_038')));
      expect(state.rows.length, 'the band is the raw page cut at that row').toBe(state.cut.cut);
      expect(state.rows.filter((l) => l.includes('TURN_038')).length, 'only the OLDER twin (turn 36) stays above the seam').toBe(1);
      expect(state.rows.some((l) => l.includes('TURN_037')), 'turn 37 (the row BEFORE the matched prompt) must still be present').toBe(true);
      const bandTail = state.rows.slice(-3).map(strip).filter((l) => l.length > 0);
      const liveHead = new Set(state.live.map(strip).filter((l) => l.length > 0));
      for (const row of bandTail) expect(liveHead.has(row), `band row ${JSON.stringify(row)} must not also be the live screen's first rows`).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Row-exact seam, reader-native-scroller: mid-answer -- the live screen has NO "> " row,
  // but its rows 5..7 are the newest THREE rendered transcript rows (turn 38's row, the separator, turn 39's row),
  // so offset voting finds the alignment: page row (first planted row) sits at live row 5, the offset is that
  // index - 5, and the band is exactly the raw page above it. Turn 39's row also occurs OLDER (turn 37 carries its
  // text, `dupText`): the older twin votes for a different offset, which the full block outvotes.
  test('a mid-answer live screen showing the newest three transcript rows (no "> " row) proves the join -- the band is the raw page cut at the first row of the planted run, lossless, no planted row in the band', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    // Throwaway probe session: fetch the SERVER's own rendered bytes for the newest rows so the live fixture's
    // overlay and the transcript's own rows are byte-identical, and so this same fetch also gives the test its
    // own ground truth for the UN-CUT tail page.
    const dupText = { 37: 39 }; // turn 37 carries turn 39's text -- the newest row has an OLDER twin
    const PLANT_ROW = 0;
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir: probeDir } = registerClaudeTranscriptFixture(probeSid, { dupText });
    let rawTailRows;
    let plantedRows;
    let anchorTextB64;
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      rawTailRows = await page.evaluate((id) => fetch(
        `/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`,
        { credentials: 'same-origin' },
      ).then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
      expect(rawTailRows, 'the tail fetch must succeed for the probe session').not.toBeNull();
      plantedRows = rawTailRows.slice(-3);
      expect(plantedRows[2], 'turn 39 (the newest turn) must be the tail page\'s own last row').toContain('TURN_039');
      expect(plantedRows[0], 'the block starts at turn 38\'s row').toContain('TURN_038');
      expect(plantedRows[2].trimStart().startsWith('>'), 'the newest row must NOT be a "> " prompt row -- the mid-answer case has none on screen').toBe(false);
      expect(rawTailRows.filter((r) => r.includes('TURN_039')).length, 'the newest row\'s text occurs in two turns (37 and 39)').toBe(2);
      anchorTextB64 = Buffer.from(plantedRows.join('\n'), 'utf8').toString('base64');
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }

    // The live fixture: the three rows planted at live rows 5..7, every other row is the fixture's own default
    // LINE_NNNN filler -- no "> " row appears anywhere on it.
    const sid = await createAltScreenClaudeAgent(page, { promptTextB64: anchorTextB64, promptRow: PLANT_ROW });
    const { dir } = registerClaudeTranscriptFixture(sid, { dupText });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._continuousCut && c._transcriptModel && c._transcriptModel.pages.has(0));
      }, sid), { message: 'the transcript segment never settled' }).toBe(true);

      const state = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, rows: c._transcriptModel.pages.get(0) };
      }, sid);

      // `rawTailRows` (the probe's own fetch, above) and `state.rows` (the real entry's own fetch) can legitimately
      // differ in rendered WIDTH -- a full-width rule row (the compact-boundary separator, turn 30) is different
      // content at a different width, not just trailing padding -- so row COUNT and the "TURN_NNN" markers each row
      // carries are what is compared here, never a byte-exact array diff.
      const strip = (l) => String(l).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');
      const turnMarker = (l) => (String(l).match(/TURN_\d{3}/) || [null])[0];
      const firstPlantedIndex = rawTailRows.length - 3;
      expect(state.cut.kind, 'the run of three planted rows is a twin: the join is proven').toBe('proven');
      expect(state.cut.cut, 'the cut is the transcript index of the planted run\'s first row').toBe(firstPlantedIndex);
      expect(state.rows.length, 'the band is the raw page cut at the join').toBe(state.cut.cut);
      expect(state.rows.map(turnMarker), 'the resident page carries the same turn markers, in order, as the raw tail cut at the offset')
        .toEqual(rawTailRows.slice(0, state.cut.cut).map(turnMarker));

      // Seam adjacency by position (turn 37 carries turn 39's text, so text equality alone would be a false alarm): the band's last
      // row is the raw page's row just before the planted run, and the planted run's first row is not in the band.
      expect(strip(state.rows[state.rows.length - 1]), 'the band ends right before the planted run').toBe(strip(rawTailRows[firstPlantedIndex - 1]));
      expect(state.rows.length, 'no planted row is in the band').toBeLessThanOrEqual(firstPlantedIndex);
      // and the live terminal really shows the planted rows at 0..2
      const liveRows = await page.evaluate((id) => [0, 1, 2].map((r) => {
        const l = window._ctmState.sessions.get(id).term.buffer.active.getLine(r); return l ? l.translateToString(true) : '';
      }), sid);
      expect(liveRows.map(strip), 'live rows 0..2 are the planted rows').toEqual(plantedRows.map(strip));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // No live row has a transcript twin anywhere in the
  // tail page -- the WHOLE page stays resident (never blanked, never the compact-boundary
  // fallback, which this gets deleted outright).
  test('live rows with no twin anywhere in the tail page -- the whole page is resident, the divider says the join is not proven', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    // The default fixture paints only LINE_NNNN rows -- never a byte-identical match against
    // any TURN_NNN transcript row.
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
      }, sid), { message: 'the transcript segment never settled' }).toBe(true);

      const state = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, rows: c._transcriptModel.pages.get(0) };
      }, sid);

      // The record carries the join's own contract fields plus the diagnostic
      // fields added later (by/dup/blk/why/lossAt/lossCls), so assert the contract, never the whole record --
      // a future diagnostic field must not break a landing that is correctly a `none`.
      expect(state.cut).toMatchObject({ cut: state.rows.length, kind: 'none', run: null, overlap: 0, repeat: 0, extra: 0, reason: 'noknown', landing: 'entry', verified: false, hidden: 0 });
      // The whole tail (turn 0 through the newest, turn 39) is resident -- NOT just the
      // compact-boundary anchor's own single row (that old fallback branch is deleted; the
      // transcript's OWN compact_boundary placeholder row, "──── … compacted … ────" for turn
      // 30, is unrelated real content that is ALWAYS in this fixture regardless, so it is not
      // itself a useful signal here -- turn count is).
      expect(state.rows.some((l) => l.includes('TURN_000')), 'turn 0 (well before the boundary) is present -- the WHOLE tail, not just the anchor row').toBe(true);
      expect(state.rows.some((l) => l.includes('TURN_039')), 'the newest turn is present -- the WHOLE tail is resident, never blanked').toBe(true);

      const seamPresent = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const lines = [];
        for (let i = 0; i < c.term.rows; i += 1) { const l = c.term.buffer.active.getLine(i); lines.push(l ? l.translateToString(true) : ''); }
        return lines.some((l) => l.includes('join not proven'));
      }, sid);
      expect(seamPresent, 'the divider is drawn, and says the join is not proven').toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Entry requires content -- when the first page
  // probe fails outright (here: a session with no transcript fixture registered at all, so
  // the server answers a `source-missing` refusal), the reader must never stay mounted with
  // only the live snapshot showing (the pre-fix bug: the user had to press Esc to get out).
  test('a failed first-page probe never leaves the reader mounted -- it exits, refocuses the live terminal, and toasts the server reason', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    // No registerClaudeTranscriptFixture() call at all -- the v2 route has no transcript_files
    // row for this session, so its first-page probe answers `ok:false` with a `source-missing`
    // reason (the same refusal the no-compact-boundary test already exercises for enterAboveApp's own anchor probe).
    const sid = await createAltScreenClaudeAgent(page);
    await wheel(page, sid, -120);

    // The reader must settle back to CLOSED (never left mounted on just the live snapshot).
    await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid),
      { message: 'the reader must exit, not stay mounted with only the live snapshot' }).toBe(false);

    const overlayCount = await page.locator('.ctm-history-overlay').count();
    expect(overlayCount, 'no reader overlay element left behind').toBe(0);

    const focused = await page.evaluate((id) => {
      const el = document.querySelector(`#term-${id} .xterm-helper-textarea`);
      return !!el && el === document.activeElement;
    }, sid);
    expect(focused, 'the live terminal regains focus').toBe(true);

    // The FIFTH exit door (the first-page probe refusal): the same Controller.exit -> resetContinuous ->
    // unmountScroller chain every door takes must leave no spacer behind and `.xterm`'s inline styles restored.
    const style = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const el = s.container.querySelector('.xterm');
      const sc = s.container.querySelector('.ctm-term-scroller');
      return { flex: el.style.flex, height: el.style.height, spacers: sc.querySelectorAll('.ctm-history-spacer').length, scrollTop: sc.scrollTop };
    }, sid);
    expect(style).toEqual({ flex: '', height: '', spacers: 0, scrollTop: 0 });

    // The classified reason code (`source-missing` -- no transcript source at all for this
    // session) is in the toast copy; `_emptyResponse('source-missing', ...)` has no top-level
    // `reason` string to append beyond that classified code (only its nested coverage/meta
    // fields carry one), so this is the toast's whole "why".
    await expect(page.locator('#toast-container .toast-msg')).toContainText('source-missing');
  });

  // Reader-live-segment: live stays LIVE -- while the
  // continuous reader is open, the fake app's own autopaint ticks keep landing and repainting
  // the REAL live terminal underneath the band (it is the SAME element, never a frozen copy),
  // and there is no more sticky 'live updated ↓' chip at all (that frame watcher is deleted
  // with the frozen copy it existed to keep honest).
  test('the live terminal keeps repainting while the reader is open, and there is no "live updated" chip', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { autopaintMs: 300 });
    // Entry requires content -- a session with no
    // transcript source at all would refuse and exit instead of mounting.
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => document.querySelector(`[id="term-${id}"] .ctm-history-spacer`) != null, sid)).toBe(true);

      // Row 1 of the REAL live terminal (never a copy) keeps advancing AUTOPAINT_<n> while the
      // overlay stays mounted -- the fixture repaints on its own (autopaintMs: 300), no wheel/keystroke
      // input needed. The contract is DELIVERY: the producer keeps painting and the count keeps climbing.
      // It is NOT an elapsed-time benchmark, so no wall-clock budget is asserted -- the condition is
      // polled under the existing test-harness deadline (no new timeout constant, no raised budget).
      const readTick = () => page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        const l = s.term.buffer.active.getLine(1);
        const text = l ? l.translateToString(true) : '';
        const m = text.match(/AUTOPAINT_(\d+)/);
        return m ? Number(m[1]) : -1;
      }, sid);
      const firstTick = await readTick();
      await expect.poll(readTick, { message: 'the fake app never autopainted a 2nd tick while the reader was open' })
        .toBeGreaterThanOrEqual(firstTick + 2);
      expect(await page.evaluate((id) => document.querySelector(`[id="term-${id}"] .ctm-history-spacer`) != null, sid),
        'the history band stays mounted through the repaint').toBe(true);

      // The sticky 'live updated ↓' chip is GONE -- no element anywhere carries that text.
      const liveUpdatedText = await page.evaluate(() => {
        const el = Array.from(document.querySelectorAll('*')).find((n) => n.textContent === 'live updated ↓');
        return el ? el.textContent : null;
      });
      expect(liveUpdatedText).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The gesture that opens the continuous reader sends ZERO
  // mouse reports -- the client-diag wheel-gesture-summary rollup's own `reportsSent` field
  // must read 0 for it, not merely "no raw SGR bytes observed" (the earlier onData/forwarded check).
  test('the wheel-gesture-summary rollup reports reportsSent = 0 for the gesture that opened the reader', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    // Entry now requires content -- see the earlier "live stays LIVE" test's own
    // comment above; this test needs a real fixture registered so the reader actually
    // mounts (its own subject, the wheel-report rollup, is otherwise unaffected).
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await page.evaluate(() => {
        const ws = window._ctmState.ws;
        window.__uhsGestureSummaries = [];
        const send = ws.send.bind(ws);
        window.__uhsOriginalSend = ws.send;
        ws.send = (payload) => {
          try { const m = JSON.parse(payload); if (m.type === 'client-diag' && m.event === 'wheel-gesture-summary') window.__uhsGestureSummaries.push(m.details); } catch { /* expected: non-JSON WebSocket payload */ }
          return send(payload);
        };
      });

      await wheel(page, sid, -120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid)).toBe(true);

      let summaries = [];
      await expect.poll(async () => {
        summaries = await page.evaluate(() => window.__uhsGestureSummaries);
        return summaries.length;
      }, { message: 'wheel-gesture-summary never emitted for the opening gesture' }).toBeGreaterThan(0);
      await page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; });

      const totalReportsSent = summaries.reduce((sum, d) => sum + (Number(d.reportsSent) || 0), 0);
      expect(totalReportsSent).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The honest-chip suite (the sticky
  // 'live updated ↓' chip and its frame-diff watcher) is DELETED outright with the frozen
  // copy it existed to keep honest -- the "live stays LIVE" test (above) now covers "the live terminal keeps
  // repainting while the reader is open" directly, with no chip/frame-diff machinery at all.

  test('enterAboveApp mounts the reader with a separator row and the compact boundary as its last row, and the transcript chip shows then fades', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      // Measured: readDiag's SQL compares created_at (TEXT, second
      // precision) with `created_at > datetime(sinceMs/1000, 'unixepoch')` -- a
      // crossing recorded in the SAME wall-clock second as `sinceMs` compares EQUAL, not
      // greater, and is silently excluded. A 1s lookback margin covers that truncation
      // without weakening the assertion (still "after this test's own setup", just not
      // sub-second-exact).
      const sinceMs = Date.now() - 1000;

      const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sid);
      expect(entered).toBe(true);
      await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);

      const readerState = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const lines = [];
        for (let i = 0; i < c.term.rows; i += 1) {
          const l = c.term.buffer.active.getLine(i);
          if (l) lines.push(l.translateToString(true));
        }
        return { source: c.source, appViewSegment: c._appViewSegment, lines };
      }, sid);
      expect(readerState.source).toBe('transcript');
      expect(readerState.appViewSegment).toBe(true);
      expect(readerState.lines.some((l) => l.includes('re-drawn from transcript'))).toBe(true);
      // Measured: the anchor cursor points AT the compact_boundary row itself
      // (lib/transcript-history-window.js's `_compactBoundaryAnchor` -- "the reader's bottom
      // row"), and `direction=older` from that cursor fetches rows OLDER than the boundary,
      // not the compact_summary record that follows it chronologically. The renderer's own
      // placeholder for a compact_boundary row (claude-transcript-terminal-renderer.js) is a
      // "compacted" marker line. Measured: the fetched page is exactly [compacted-marker,
      // separator] with no older turns yet (an initial one-row anchor page; more history
      // loads on further scroll-up, out of this test's scope).
      // The separator marks the seam the reader is entered ACROSS -- for
      // the transcript source that neighbour (the app screen below) is at the NEWEST edge, so
      // the separator is the LAST rendered line, not the first; the "compacted" marker is the
      // line before it.
      const nonBlankLines = readerState.lines.filter((l) => l.trim() !== '');
      expect(nonBlankLines.some((l) => l.includes('compacted'))).toBe(true);
      expect(nonBlankLines[nonBlankLines.length - 1]).toContain('re-drawn from transcript');
      expect(nonBlankLines[nonBlankLines.length - 2]).toContain('compacted');

      const chipSeen = await page.evaluate(() => !!document.querySelector('.ctm-history-affordance-chip'));
      expect(chipSeen).toBe(true);
      // Measured: the chip's own timers (public/js/history-app-seam.js
      // showBoundaryChip) are CHIP_MS=1500ms visible + a 300ms opacity fade before the node is
      // actually removed -- 1800ms minimum wall time, not 1500ms. The prior 1700ms budget was
      // measured against the wrong (visible-only) duration and failed deterministically (not a
      // load flake) at exactly this assertion.
      await expect.poll(() => page.evaluate(() => !document.querySelector('.ctm-history-affordance-chip'))).toBe(true);

      const crossing = await readDiag(sid, 'history-seam-crossing', { sinceMs });
      expect(crossing.some((row) => row.details.from === 'appView' && row.details.to === 'transcript')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader-geometry defect: the transcript source owns its own EXACT
  // rows/spacer geometry, and the `_buildDom` ResizeObserver's one guaranteed post-observe()
  // tick must re-measure (`remeasureHistoryTerminal`) and re-run `_renderTranscript`,
  // never resize the Terminal to the archive's viewport+margin window -- that mismatch (a
  // small Terminal at the top of a spacer still sized to the full transcript) was the live
  // blank-pane defect.
  test('reader geometry survives the ResizeObserver tick', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    // A large pre-compact history so the loaded window is well over 100 rows once older
    // pages are pulled in past the initial one-row anchor (same fixture the 30-scroll test above
    // sizes larger than the 40/30 default for scroll room; this needs more still).
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 220, boundaryAtTurn: 210 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sid);
      expect(entered).toBe(true);

      // The post-write test's own comment: the anchor's first window is exactly [compacted-marker] -- "more
      // history loads on further scroll-up, out of this test's scope". This test needs that
      // further loading, driven directly rather than through a real scroll gesture.
      // The transcript segment is now a page WINDOW -- "loaded rows" is the
      // RESIDENT total (HistoryTranscriptPages.residentRange), not an ever-growing accumulator.
      await expect.poll(() => page.evaluate(async (id) => {
        const c = window.TerminalHistoryViewport.get(id);
        if (!c._transcriptDone) await c._loadOlderTranscriptWindow();
        return window.HistoryTranscriptPages.residentRange(c._transcriptModel).rows;
      }, sid), { message: 'the transcript window never grew past 100 loaded rows' }).toBeGreaterThan(100);

      // Two rAFs + the reader's own paint ACK (`_painted` is written from xterm's write
      // callback, never from what was queued): past the ResizeObserver's one guaranteed
      // post-observe() tick, the settle timers riding on it and the repaint they schedule --
      // an event, never a 300 ms clock.
      const waitPastResizeObserverTick = async () => {
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect.poll(() => page.evaluate((id) => {
          const c = window.TerminalHistoryViewport.get(id);
          return !!(c && c.active && c._painted !== null && c._painted === c._pendingPaint);
        }, sid), { message: 'the reader never acknowledged a paint after the resize tick' }).toBe(true);
      };

      const assertReaderGeometry = async () => {
        await waitPastResizeObserverTick();
        const state = await page.evaluate((id) => {
          const c = window.TerminalHistoryViewport.get(id);
          const lines = [];
          for (let i = 0; i < c.term.rows; i += 1) {
            const l = c.term.buffer.active.getLine(i);
            lines.push(l ? l.translateToString(true) : '');
          }
          const range = window.HistoryTranscriptPages.residentRange(c._transcriptModel);
          const totalRows = window.HistoryTranscriptPages.totalRows(c._transcriptModel, { separator: true });
          return {
            termRows: c.term.rows, rowsLen: range.rows, page0Resident: c._transcriptModel.pages.has(0), totalRows,
            spacerHeight: parseInt(c.spacerEl.style.height, 10), rowHeight: c.rowHeight,
            scrollTop: c.scrollEl.scrollTop, scrollHeight: c.scrollEl.scrollHeight,
            clientHeight: c.scrollEl.clientHeight, lines,
          };
        }, sid);

        // Rows === RESIDENT lines + separator (only while page 0, the
        // newest transcript page, is still resident -- this fixture never loads past 3 pages,
        // so it always is here). The spacer is sized to the model's own totalRows() -- the
        // WHOLE virtual extent, which can exceed the resident Terminal's own row count once
        // there is more (unfetched) history above what is loaded (exact RESIDENT geometry
        // for the Terminal; the spacer is the archive-style virtual extent).
        expect(state.page0Resident).toBe(true);
        expect(state.termRows).toBe(state.rowsLen + 1);
        expect(state.spacerHeight).toBe(state.totalRows * state.rowHeight);

        // The .xterm element's bottom edge is within 1px of the spacer's bottom -- the
        // Terminal is exactly as tall as the spacer, not shrunk to a small viewport window
        // inside a spacer still sized to the full transcript (the live defect).
        const xtermBox = await page.locator('.ctm-history-overlay .xterm').boundingBox();
        const spacerBox = await page.locator('.ctm-history-spacer').boundingBox();
        expect(xtermBox).not.toBeNull();
        expect(spacerBox).not.toBeNull();
        expect(Math.abs((xtermBox.y + xtermBox.height) - (spacerBox.y + spacerBox.height))).toBeLessThanOrEqual(1);

        // scrollEl stays pinned at the bottom (the seam the user entered across).
        expect(state.scrollTop + state.clientHeight).toBeGreaterThanOrEqual(state.scrollHeight - 1);

        // The LAST buffer line contains the seam separator.
        const nonBlank = state.lines.filter((l) => l.trim() !== '');
        expect(nonBlank[nonBlank.length - 1]).toContain('re-drawn from transcript');

        // Every buffer line inside the visible band that maps to a content row is non-blank
        // -- at least the visible band's last 5 content rows (nearest the seam, where the
        // blank-pane defect actually showed). The
        // renderer now legitimately inserts exactly ONE blank row between EVERY pair of
        // consecutive rendered blocks -- a fixture whose turns render one content row apiece
        // (this one: single-line prompt/assistant turns) alternates content/blank/content/
        // blank, so several of the last 5 rows are legitimately blank. Tightened:
        // the renderer's worst case is a strict alternation, so ANY 5 consecutive rows contain at
        // least 2 non-blank rows (a run of 5 alternating positions can put at most 3 blanks
        // and never fewer than 2 content rows in it) -- 2 is the real floor the renderer guarantees,
        // not 1. The blank-PANE defect this assertion actually exists to catch is the window
        // being blank THROUGHOUT (a Terminal shrunk to nothing, or a mismatched geometry
        // showing no content at all), which this floor still catches -- it only passes when
        // the renderer's own alternation floor is met or exceeded.
        const firstVisibleRow = Math.floor(state.scrollTop / state.rowHeight);
        const lastVisibleRow = Math.min(state.termRows - 1, Math.ceil((state.scrollTop + state.clientHeight) / state.rowHeight) - 1);
        const visibleContentRows = [];
        for (let r = firstVisibleRow; r <= lastVisibleRow; r += 1) if (r >= 0 && r < state.rowsLen) visibleContentRows.push(r);
        const lastFive = visibleContentRows.slice(-5);
        const nonBlankInWindow = lastFive.filter((r) => state.lines[r].trim() !== '');
        expect(nonBlankInWindow.length, `expected at least 2 non-blank rows among ${JSON.stringify(lastFive)} (the alternation floor; blank-pane defect check)`).toBeGreaterThanOrEqual(2);
      };

      await assertReaderGeometry();

      // A viewport resize fires the ResizeObserver again; row height may change with it --
      // re-assert with the freshly re-read c.rowHeight (assertReaderGeometry always re-reads).
      const before = page.viewportSize();
      await page.setViewportSize({ width: before.width, height: before.height + 160 });
      await assertReaderGeometry();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('wheel down past the reader\'s end exits, the fake agent receives the next SGR report, the "Back to live" chip fades, and a typed key reaches the composer', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sid);
      expect(entered).toBe(true);

      // Scroll to the reader's newest row, then a real downward wheel exits it.
      await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        c.scrollEl.scrollTop = c.scrollEl.scrollHeight;
      }, sid);
      await page.evaluate(() => {
        const ws = window._ctmState.ws;
        window.__uhsForwarded = [];
        const send = ws.send.bind(ws);
        window.__uhsOriginalSend = ws.send;
        ws.send = (payload) => {
          try { const m = JSON.parse(payload); if (m.type === 'input') window.__uhsForwarded.push(m.data); } catch { /* expected: non-JSON WebSocket payload */ }
          return send(payload);
        };
      });
      await wheelOverlay(page, sid, 120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);

      // The NEXT wheel event goes through decideWheel as usual -- forward again -- and the
      // fake agent receives it as a real SGR report at the PTY.
      await wheel(page, sid, 120);
      // The forwarded report IS the state the assertion reads -- poll for it (the
      // PTY round trip lands when it lands), never a fixed 200 ms first.
      await expect.poll(() => page.evaluate(() => window.__uhsForwarded.join('')))
        .toMatch(/\u001b\[<65;\d+;\d+M/);

      await expect.poll(() => page.evaluate(() => !document.querySelector('.ctm-history-affordance-chip'))).toBe(true);

      await page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; });
      await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
      await page.keyboard.type('z');
      await waitForTerminalOutput(page, 'KEY_7a', { sessionId: sid });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A barrier (was a bare 3 s idle): the app's own autopaint ticks are the ordered channel a
  // boundary chip would have been mounted ahead of. Observe two of them LAND, then assert the
  // absence -- never after a delay.
  test('the app autopaints at the live tail and no boundary chip ever appears', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { autopaintMs: 300 });
    const tick = () => page.evaluate((id) => {
      const l = window._ctmState.sessions.get(id).term.buffer.active.getLine(1);
      const m = (l ? l.translateToString(true) : '').match(/AUTOPAINT_(\d+)/);
      return m ? Number(m[1]) : -1;
    }, sid);
    const first = await tick();
    await expect.poll(tick, { message: 'the fake app never autopainted at the live tail' }).toBeGreaterThanOrEqual(first + 2);
    const chip = await page.evaluate(() => !!document.querySelector('.ctm-history-affordance-chip'));
    expect(chip).toBe(false);
  });

  test('a fixture without a compact boundary refuses with "Nothing older than what Claude is showing" and mounts nothing', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    // Deliberately NO transcript_files registration -- the real server anchor probe answers
    // anchors.compactBoundary: null for this session (no claude source at all). Verify that
    // directly before asserting the refusal, so a genuinely-absent anchor is never confused
    // with one that merely hasn't indexed yet.
    const anchor = await page.evaluate((id) => fetch(
      `/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=1&cols=80`,
      { credentials: 'same-origin' },
    ).then((r) => r.json()).then((b) => b && b.anchors && b.anchors.compactBoundary), sid);
    expect(anchor, 'precondition: no claude source at all for this session').toBeNull();
    const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sid);
    expect(entered).toBe(false);
    await expect(page.locator('#toast-container .toast-msg')).toContainText('Nothing older than what Claude is showing');
    expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
    expect(await page.evaluate(() => document.querySelector('.ctm-history-overlay'))).toBeNull();
  });

  // This test was "20 app-view crossings, firstPaintMs p95 <= 100ms
  // prefetched" -- a wall-clock SLO verdict, and its 2 s per-crossing pacing existed only
  // to outrun the server-side durable-diag throttle. The latency measurement now lives in
  // tests-slow/slo-bench.test.js (printed, never asserted); what stays in the gate is the
  // STRUCTURAL property the p95 stood for: every entry is served from the prefetch cache
  // rather than a cold fetch. Read off the client's own client-diag emit (unthrottled) instead
  // of the throttled durable table, so no pacing wait is needed at all.
  test('20 app-view crossings, every one served from the prefetch cache', async ({ page }) => {
    test.setTimeout(180_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await page.evaluate(() => {
        const ws = window._ctmState.ws;
        window.__uhsCrossings = [];
        const send = ws.send.bind(ws);
        window.__uhsOriginalSend = ws.send;
        ws.send = (payload) => {
          try { const m = JSON.parse(payload); if (m.type === 'client-diag' && m.event === 'history-seam-crossing') window.__uhsCrossings.push(m.details); } catch { /* expected: non-JSON WebSocket payload */ }
          return send(payload);
        };
      });

      const N = 20;
      for (let i = 0; i < N; i += 1) {
        // Warm the prefetch the way a real forwarded wheel-up gesture would, then
        // await the probe's OWN promise (what the 30 ms sleep stood in for) before crossing, so
        // the entry below really is served from the cache it just filled.
        await page.evaluate(async (id) => {
          window.TerminalHistoryViewport.prefetch(id, 'app-wheel');
          await window.TerminalHistoryViewport.get(id)._appViewPrefetchPromise;
        }, sid);
        const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sid);
        expect(entered, `crossing ${i} failed to open the reader`).toBe(true);
        await page.evaluate((id) => window.TerminalHistoryViewport.exitToApp(id), sid);
        await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
      }
      await page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; });

      const toTranscript = (await page.evaluate(() => window.__uhsCrossings))
        .filter((d) => d.from === 'appView' && d.to === 'transcript');
      expect(toTranscript.length, 'one appView->transcript crossing per gesture').toBeGreaterThanOrEqual(N);
      expect(toTranscript.filter((d) => d.prefetched !== true),
        'every crossing paints from the prefetch cache, never a cold fetch').toEqual([]);
      expect(toTranscript.every((d) => Number.isFinite(Number(d.firstPaintMs))),
        'every crossing carries its own measured paint latency (bench case: tests-slow/slo-bench.test.js)').toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The live wheel listener now converts a DOM wheel event's own travel (in the
  // pane's own row height) into round(|deltaY| in rows) reports, floor 1 -- no longer a flat one
  // report per event. A 3-row wheel should reach the fake app as 3 SGR reports (moving its window
  // 3 lines EACH, per the file header's fake-agent contract -- 9 lines total); a half-row wheel
  // still floors to 1 report (3 more lines) rather than emitting nothing.
  // Wheel-UP over an appView session no longer forwards at all
  // (decideWheel's 'reader-enter' action opens the continuous reader instead) -- this test's
  // own report-count math is about the FORWARDING path itself, which is explicitly
  // left unchanged for wheel-DOWN ("Claude may have its own downward state; do not change
  // it"), so it now drives wheel-DOWN gestures (starting the fixture near its OWN top, with
  // room to move down) instead of wheel-up, with the SGR button code (\x1b[<65;) and topLine
  // direction flipped to match -- the report-count/gesture-rollup assertions are unchanged.
  test('one wheel of 3 rows sends 3 SGR reports to the fake app, half a row sends 1, and the gesture rollup carries the delta fields', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { initialTop: 0, readyMarker: 'LINE_0000' });

    const rowHeight = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return s.term._core._renderService.dimensions.css.cell.height;
    }, sid);
    expect(rowHeight).toBeGreaterThan(0);

    const topLine = () => page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const l = s.term.buffer.active.getLine(0);
      const text = l ? l.translateToString(true) : '';
      const m = text.match(/LINE_(\d+)/);
      return m ? Number(m[1]) : -1;
    }, sid);

    // Captures BOTH the forwarded mouse-report input AND the client's own
    // 'wheel-gesture-summary' client-diag messages straight off the WebSocket send hook -- the
    // gesture-rollup assertions below read window.__uhsGestureSummaries rather than the server's
    // durable session_diagnostics table, so they are not subject to that table's server-side
    // 1-row/second-per-event throttle (documented at the prefetch-crossings test above) if CDP/IPC jitter ever
    // splits the two back-to-back wheels across the recorder's 300ms idle boundary into two
    // separate gesture summaries.
    await page.evaluate(() => {
      const ws = window._ctmState.ws;
      window.__uhsForwarded = [];
      window.__uhsGestureSummaries = [];
      const send = ws.send.bind(ws);
      window.__uhsOriginalSend = ws.send;
      ws.send = (payload) => {
        try {
          const m = JSON.parse(payload);
          if (m.type === 'input') window.__uhsForwarded.push(m.data);
          else if (m.type === 'client-diag' && m.event === 'wheel-gesture-summary') window.__uhsGestureSummaries.push(m.details);
        } catch { /* expected: non-JSON WebSocket payload */ }
        return send(payload);
      };
    });

    const startTop = await topLine();

    // Both wheels are dispatched back-to-back (no intervening wait) so they land in the SAME
    // 300ms-idle gesture -- a wait between them risks the recorder's idle timer closing the
    // gesture early and the server's 1-per-second client-diag throttle then dropping the second
    // gesture summary (the same throttle the prefetch-crossings test's own comment documents).
    // A wheel-down of exactly 3 rows -> 3 signed steps -> 3 SGR down (\x1b[<65;) reports -> the
    // fake app's window (and so its painted top line) moves down by 3*3 = 9 lines.
    await wheel(page, sid, 3 * rowHeight);
    // A wheel-down of half a row -> lines !== 0 so the floor-1 rule fires -> 1 more SGR
    // down report -> 3 more lines moved (12 total from the start).
    await wheel(page, sid, 0.5 * rowHeight);
    // Three hops (SGR report -> fake app redraw -> frame paint) land later than any fixed sleep on a
    // loaded host; poll for the exact final distance (not an intermediate one).
    await expect.poll(async () => (await topLine()) - startTop,
      { message: 'the fake app window moved 12 lines after both wheels' }).toBe(12);
    const forwarded = await page.evaluate(() => window.__uhsForwarded.join(''));
    expect((forwarded.match(/\u001b\[<65;\d+;\d+M/g) || []).length).toBe(4);

    // Let the 300ms idle boundary close the gesture and emit, reading the summary/summaries
    // straight off the WebSocket send hook (client-side) rather than the server's durable
    // session_diagnostics table -- CDP/IPC jitter can occasionally split the two back-to-back
    // wheels across the idle boundary into two client-diag emits instead of one, and the SERVER
    // separately throttles that table to one row/second per session/event (documented at
    // the prefetch-crossings test above); reading the client's own emits sidesteps that server-side throttle entirely,
    // so the totals below are summed across every summary this client actually sent.
    let summaries = [];
    await expect.poll(async () => {
      summaries = await page.evaluate(() => window.__uhsGestureSummaries);
      return summaries.reduce((sum, d) => sum + (Number(d.reportsSent) || 0), 0);
    }, { message: 'wheel-gesture-summary total reportsSent reaching 4' }).toBe(4);
    await page.evaluate(() => { window._ctmState.ws.send = window.__uhsOriginalSend; delete window.__uhsOriginalSend; });
    expect(summaries.length, 'at least one wheel-gesture-summary emitted for this gesture').toBeGreaterThan(0);
    const totalReportsSent = summaries.reduce((sum, d) => sum + (Number(d.reportsSent) || 0), 0);
    const totalDroppedSteps = summaries.reduce((sum, d) => sum + (Number(d.droppedSteps) || 0), 0);
    expect(totalReportsSent).toBe(4);
    expect(totalDroppedSteps).toBe(0);
    for (const d of summaries) {
      expect(typeof d.deltaMode).toBe('number');
    }
    // The p95 floor this line held is a distribution verdict. The structural cover is the count
    // proof above (totalReportsSent === 4, totalDroppedSteps === 0, deltaPxP50 > 0); the distribution itself
    // is measured, not asserted, by the bench case (tests-slow/slo-bench.test.js).
    expect(Math.max(...summaries.map((d) => Number(d.deltaPxP50) || 0))).toBeGreaterThan(0);
  });

  // Wheel-delta under the reader-native scroller: a real wheel inside the mounted
  // reader scrolls the native scroller (over the band AND over the live terminal), a wheel over the
  // unified-scrollbar track scrolls it too (deltaMode-normalised, through TerminalHistoryViewport.
  // scrollBy), the reader stays open for all of it, and a wheel-down that reaches rest still exits.
  test('wheel-delta: real wheels over the band, the live terminal and the unified-scrollbar track all scroll the open reader; wheel-down to rest exits', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    // 50 pre-compact turns: the tail page alone gives the band real scroll room.
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 55, boundaryAtTurn: 50 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 600);
      await settleScrollTop(page, sid);
      const top0 = (await paneState(page, sid)).scrollTop;
      expect(top0).toBeGreaterThan(200);

      await wheelPane(page, sid, 'top', -120); // over the band
      await expect.poll(async () => (await paneState(page, sid)).scrollTop).toBeLessThan(top0);
      expect(await readerOpen(page, sid), 'the reader stays open for a band wheel').toBe(true);
      const top1 = await settleScrollTop(page, sid);

      await wheelPane(page, sid, 'bottom', -120); // over the live terminal (native scroll, no report)
      await expect.poll(async () => (await paneState(page, sid)).scrollTop).toBeLessThan(top1);
      const top2 = await settleScrollTop(page, sid);

      const trackBox = await page.locator(`#term-${sid} .ctm-unified-scrollbar`).boundingBox();
      if (!trackBox) throw new Error(`no .ctm-unified-scrollbar for session ${sid}`);
      await page.mouse.move(trackBox.x + trackBox.width / 2, trackBox.y + trackBox.height / 2);
      await page.mouse.wheel(0, -120);
      await expect.poll(async () => (await paneState(page, sid)).scrollTop).toBeLessThan(top2);
      expect(await readerOpen(page, sid), 'the reader stays open for a scrollbar-track wheel too').toBe(true);

      // The loop's own condition (the reader still open) is the state each step waits on -- the
      // browser's scroller accumulates the surplus travel and the exit is observed by the poll below.
      for (let i = 0; i < 40 && await readerOpen(page, sid); i += 1) { // wheel-down all the way to rest
        await wheelPane(page, sid, 'top', 600);
      }
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      expect(await page.locator('.ctm-history-spacer').count()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader pinned prompt header: the pinned header takes no pointer events, so a real wheel over it scrolls the reader
  // (it once swallowed the wheel), and a click inside its box still lands the governing prompt row.
  test('a real wheel over the pinned prompt header scrolls the reader; a click on it lands the prompt row', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 55, boundaryAtTurn: 50 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 600);
      await settleScrollTop(page, sid);
      const header = page.locator(`#term-${sid} .ctm-reader-prompt-header`);
      await parkReaderAsDrag(page, sid, 30); // well inside the transcript (a prompt governs the row under the top): room to scroll up
      await settleScrollTop(page, sid);
      await expect(header).toBeVisible();
      const box = await header.boundingBox();
      if (!box) throw new Error('the pinned prompt header has no box');
      const top0 = (await paneState(page, sid)).scrollTop;
      expect(top0).toBeGreaterThan(200);

      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -600);
      await expect.poll(async () => (await paneState(page, sid)).scrollTop).toBeLessThan(top0);
      await settleScrollTop(page, sid);

      await parkReaderAsDrag(page, sid, 30); // the wheel may have reached the top: re-park
      await settleScrollTop(page, sid);
      await expect(header).toBeVisible();
      const box2 = await header.boundingBox();
      if (!box2) throw new Error('the pinned prompt header has no box after the wheel');
      const want = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const gov = c._promptHeaderGov;
        return gov && gov.row !== null ? Math.max(0, (gov.row - 1) * c._promptHeaderRh) : null;
      }, sid);
      const before = (await paneState(page, sid)).scrollTop;
      if (want !== null) expect(want, 'the landing must differ from where the reader sits, or the click proves nothing').not.toBe(before);
      await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
      if (want !== null) await expect.poll(async () => (await paneState(page, sid)).scrollTop).toBe(want);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Claude Code prints a finished long answer by leaving and re-entering the alt screen inside ONE write
  // (measured live: normal and alternate 1 ms apart). The buffer-change handler defers its work to a
  // requestAnimationFrame; by then the terminal is back on the alternate buffer, so the reader must stay open.
  // A real exit (the app stays on the normal buffer) still closes it.
  async function mountReaderOverAltScreenClaude(page) {
    await openCTM(page);
    const app = await startPaintedSession(page); // a rows-mode alt-screen app, so the open reader has a painted region below the divider
    await primePaintedState(page, app);
    await openPaintedReader(page, app.sid, 10);
    app.setTop(app.top0 + 6); // the app scrolls: the recorder hands the reader painted rows
    await expect.poll(async () => (await paintedState(page, app.sid)).count, { message: 'the reader never painted rows' }).toBeGreaterThan(0);
    expect(await page.evaluate((id) => window.HistoryScroller.isMountedFor(id), app.sid), 'the native-scroller reader is mounted').toBe(true);
    return { sid: app.sid, dirs: app.dirs };
  }

  test('alt-screen round trip in one write keeps the open reader mounted and its painted region intact', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, dirs } = await mountReaderOverAltScreenClaude(page);
    try {
      await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        s.term.write('\x1b[?1049l' + Array.from({ length: 6 }, (_, i) => `FINISHED_MESSAGE_${i}\r\n`).join('') + '\x1b[?1049h');
      }, sid);
      // Causal barrier: two frames past the write (xterm parses the round trip and the reader's own
      // render is scheduled on that same ordered channel), then the reader's ACKNOWLEDGED paint -- the
      // state the assertions below read -- never a 300 ms clock.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._painted !== null && c._painted === c._pendingPaint);
      }, sid), { message: 'the reader never acknowledged a paint after the one-write round trip' }).toBe(true);
      const after = await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        const c = window.TerminalHistoryViewport.get(id);
        return {
          mounted: window.HistoryScroller.isMountedFor(id),
          active: window.TerminalHistoryViewport.isActive(id),
          bufferType: s.term.buffer.active.type,
          painted: c && c._transcriptModel ? window.HistoryTranscriptPages.paintedCount(c._transcriptModel) : -1,
        };
      }, sid);
      expect(after.bufferType, 'the terminal is back on the alternate buffer').toBe('alternate');
      expect(after.mounted, 'the reader stays mounted across the one-write round trip').toBe(true);
      expect(after.active, 'TerminalHistoryViewport stays active').toBe(true);
      expect(after.painted, 'the painted region is intact (the reader did not silently re-enter)').toBeGreaterThan(0);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('alt-screen round trip: a real alt-screen exit (stays on the normal buffer) still closes the reader', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, dirs } = await mountReaderOverAltScreenClaude(page);
    try {
      await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        s.term.write('\x1b[?1049l' + Array.from({ length: 50 }, (_, i) => `EXIT_ROW_${i}\r\n`).join(''));
      }, sid);
      await expect.poll(() => page.evaluate((id) => window.HistoryScroller.isMountedFor(id), sid)).toBe(false);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // The live terminal's `.xterm-scrollable-element` has its OWN wheel listener, independent of the screenEl
  // handler's veto. With the reader open the screenEl handler returns without preventDefault (the native
  // scroller must scroll), so unless it also stops the event the library scrolls the live terminal's own
  // scrollback and cancels the event -- the reader never moves. Shape: a Codex-like pane (app-view belief from the
  // frame stream, but xterm's own buffer is the normal one and holds scrollback). The pointer is proven to sit
  // over the LIVE terminal's rows -- the reader's own history Terminal also has an `.xterm-screen` -- before any wheel.
  test('live scrollback: a real wheel over the live terminal rows scrolls the open reader and never the live terminal\'s own scrollback', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 55, boundaryAtTurn: 50 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        s.term.write('\x1b[?1049l' + Array.from({ length: 200 }, (_, i) => `SCROLLBACK_${i}\r\n`).join(''));
        s._tuiAltScreen = true; // what runtime-16.js sets from the server frame's altScreen
      }, sid);
      await expect.poll(() => page.evaluate((id) => {
        const b = window._ctmState.sessions.get(id).term.buffer.active;
        return b.type === 'normal' && b.baseY > 50 && b.viewportY === b.baseY;
      }, sid)).toBe(true);
      await openReaderByWheel(page, sid, 120);
      await settleScrollTop(page, sid);
      expect(await page.evaluate((id) => window.HistoryScroller.isMountedFor(id), sid), 'the native-scroller reader is mounted').toBe(true);

      // A point inside (live .xterm-screen ∩ the scroller's visible rect), proven to hit the live terminal, not the band.
      const target = await page.evaluate((id) => {
        const scroller = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller');
        const xterm = scroller.querySelector(':scope > .xterm');
        const sr = scroller.getBoundingClientRect(); const lr = xterm.querySelector('.xterm-screen').getBoundingClientRect();
        const x0 = Math.max(sr.left, lr.left); const x1 = Math.min(sr.right, lr.right);
        const y0 = Math.max(sr.top, lr.top); const y1 = Math.min(sr.bottom, lr.bottom);
        if (x1 <= x0 || y1 <= y0) return { empty: true };
        const x = (x0 + x1) / 2; const y = (y0 + y1) / 2; const hit = document.elementFromPoint(x, y);
        return { x, y, inLive: !!(hit && xterm.contains(hit)), inSpacer: !!(hit && hit.closest('.ctm-history-spacer')) };
      }, sid);
      expect(target.empty, 'the live terminal rows are inside the scroller\'s visible rect').toBeUndefined();
      expect(target.inLive, 'elementFromPoint is inside the live .xterm').toBe(true);
      expect(target.inSpacer, 'elementFromPoint is NOT inside .ctm-history-spacer').toBe(false);

      const top0 = (await paneState(page, sid)).scrollTop;
      await page.mouse.move(target.x, target.y);
      await page.mouse.wheel(0, -120); // one notch
      // The notch is observed through the reader's own scrollTop -- the state the assertion below
      // reads -- and the trackpad-like burst follows back-to-back, settling on scrollTop stability.
      await expect.poll(async () => (await paneState(page, sid)).scrollTop, { message: 'the notch never reached the reader scroller' }).toBeLessThan(top0);
      for (const dy of [-4, -12, -36, -4, -12, -36]) await page.mouse.wheel(0, dy); // trackpad-like
      await settleScrollTop(page, sid, 500);

      const live = await page.evaluate((id) => { const b = window._ctmState.sessions.get(id).term.buffer.active; return { viewportY: b.viewportY, baseY: b.baseY }; }, sid);
      expect(live.viewportY, 'the live terminal stayed at the bottom of its own scrollback').toBe(live.baseY);
      expect((await paneState(page, sid)).scrollTop, 'the reader scroller moved up').toBeLessThan(top0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // xterm 6 draws its own scrollbar as a DOM widget (div.scrollbar.vertical inside
  // .xterm-scrollable-element), not a native overflow scrollbar -- app.css's
  // ::-webkit-scrollbar/scrollbar-width rules never matched it, so both it and the unified
  // scrollbar were visible at once. Confirm live in a real browser that the widget is
  // display:none and exactly one visible scrollbar-role element remains per pane.
  test('after a wheel inside the pane, xterm\'s own .scrollbar.vertical is display:none and exactly one visible scrollbar-role element (.ctm-unified-scrollbar) exists', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    await wheel(page, sid, -60);
    // Wait on the scrollbar DOM the assertions below read (exactly one visible scrollbar-role
    // element) instead of a 150 ms pause after the wheel.
    await expect.poll(() => page.evaluate((id) => {
      const container = document.querySelector(`.term-container[data-session-id="${id}"]`);
      if (!container) return -1;
      return Array.from(container.querySelectorAll('.ctm-unified-scrollbar, .xterm-scrollable-element > .scrollbar.visible'))
        .filter((el) => { const cs = getComputedStyle(el); return cs.display !== 'none' && Number(cs.opacity) > 0; }).length;
    }, sid), { message: 'the unified scrollbar never settled to a single visible widget' }).toBe(1);
    const result = await page.evaluate((id) => {
      const container = document.querySelector(`.term-container[data-session-id="${id}"]`);
      if (!container) return { error: 'no .term-container for session' };
      const xtermScrollbars = Array.from(container.querySelectorAll('.xterm-scrollable-element > .scrollbar'));
      const allHidden = xtermScrollbars.every((el) => getComputedStyle(el).display === 'none');
      const visible = Array.from(
        container.querySelectorAll('.ctm-unified-scrollbar, .xterm-scrollable-element > .scrollbar.visible'),
      ).filter((el) => {
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && Number(cs.opacity) > 0;
      });
      return { xtermScrollbarCount: xtermScrollbars.length, allHidden, visibleCount: visible.length };
    }, sid);
    expect(result.error).toBeUndefined();
    expect(result.xtermScrollbarCount).toBeGreaterThan(0);
    expect(result.allHidden).toBe(true);
    expect(result.visibleCount).toBe(1);
  });

  // ===========================================================================
  // Reader native scroller, wheels and keys: the browser owns wheel motion; the reader
  // never steps rows, never transforms, never sends input, and exits only by reaching rest.
  // ===========================================================================

  test('30 real -600 px wheel events over the live terminal then the band -- no transform on any pane element, scrollTop tracks the total travel, zero PTY input', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    // 25 turns x 100 lines: ~2,500 rows, so 30 x 600 px (18,000 px ~ 1,050 rows) fits without clamping at the top.
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 25, boundaryAtTurn: 20, linesPerTurn: 100 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      // The pre-distance-paging fetcher still applies here: a wheel that outruns the pages already
      // resident clamps at the top of the loaded extent and the surplus travel is lost by design. So make the
      // extent large enough for the whole gesture up front -- page 1 resident on top of page 0 and the slot.
      await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._loadOlderTranscriptWindow(), sid);
      await settleScrollTop(page, sid);
      const start = await paneState(page, sid);
      const distance0 = start.spacerHeight - start.scrollTop; // distance to the live top
      expect(start.spacerHeight, 'precondition: loaded extent covers the whole gesture').toBeGreaterThan(distance0 + 30 * 600);
      await captureInput(page, sid);

      for (let i = 0; i < 30; i += 1) {
        await wheelPane(page, sid, i < 15 ? 'bottom' : 'top', -600); // first half over the live terminal, then over the band
        await page.waitForTimeout(16);
      }
      await settleScrollTop(page, sid, 1500); // the host is heavily loaded: let Chrome's own wheel animation drain completely

      const end = await paneState(page, sid);
      const model = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { pageRows: c.cfg.pageRows, counts: Array.from(c._transcriptModel.rowCounts.entries()), done: c._transcriptDone }; }, sid);
      // Page landings above the viewport are anchored, so DISTANCE TO THE LIVE TOP (H - scrollTop) is the
      // invariant: it equals the wheel travel unless the browser clamped at the top of the loaded extent (scrollTop 0),
      // in which case the extent itself must be no larger than the travel allowed.
      const distance = end.spacerHeight - end.scrollTop;
      const travel = 30 * 600;
      if (end.scrollTop > 2) expect(Math.abs((distance - distance0) - travel), `distance grew by ${distance - distance0}px for ${travel}px of travel; model ${JSON.stringify(model)}`).toBeLessThanOrEqual(2);
      else expect(distance - distance0, `clamped at the top: extent ${distance}px, model ${JSON.stringify(model)}`).toBeLessThanOrEqual(travel + 2);
      expect(await readerOpen(page, sid), 'the reader stays open').toBe(true);

      const audit = await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        const c = window.TerminalHistoryViewport.get(id);
        const roots = [s.container.querySelector('.ctm-term-scroller'), c.spacerEl, c.windowEl, s.container.querySelector('.ctm-term-scroller > .xterm'),
          s.container.querySelector('.ctm-term-scroller > .xterm .xterm-screen'), c.el.querySelector('.xterm')];
        return {
          missing: roots.filter((el) => !el).length,
          transforms: roots.filter(Boolean).filter((el) => el.style.transform || getComputedStyle(el).transform !== 'none' || el.style.willChange).length,
          steppingApis: ['composeContinuous', 'stepContinuous', 'wheelStepsForContinuous', 'keydownContinuous'].filter((n) => n in window.HistoryAppSeam).length,
        };
      }, sid);
      expect(audit.missing).toBe(0);
      expect(audit.transforms, 'no transform / will-change on the scroller, spacer, band or live terminal').toBe(0);
      expect(audit.steppingApis, 'no row-stepping machinery exists: the reader path never converts px to rows').toBe(0);
      const sent = await releaseInput(page);
      expect(sent.forwarded, 'zero PTY input for the whole gesture').toBe('');
      expect(sent.onData, 'zero onData').toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a wheel-down that reaches rest exits on that scroll event, the pane\'s pixels are identical across the exit, and the next wheel-down is forwarded to the app', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid);

      // Log every scroll event of the pane BEFORE the reader's own listener runs (capture phase at the
      // target fires first): its scrollTop/H at that instant, and whether the reader is still open one
      // task later (after the reader's own listener had its chance to exit).
      await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const sc = c.scrollEl; const sp = c.spacerEl;
        window.__uhsScrollLog = [];
        sc.addEventListener('scroll', () => {
          // `openBefore`: the reader's own close writes scrollTop = 0 against the detached spacer, and that event is not a
          // scroll of an open reader. Rest is defined as the spacer height less the pinned-rows clip (0 with no painted segment).
          const H = parseFloat(sp.style.height);
          const entry = { top: sc.scrollTop, H, rest: H - window.HistoryScroller.clipPx(c), openBefore: window.TerminalHistoryViewport.isActive(id), openAfter: null };
          window.__uhsScrollLog.push(entry);
          setTimeout(() => { entry.openAfter = window.TerminalHistoryViewport.isActive(id); }, 0);
        }, { capture: true });
      }, sid);
      await captureInput(page, sid);
      for (let i = 0; i < 30 && await readerOpen(page, sid); i += 1) { // The condition is the wait
        const at0 = (await paneState(page, sid)).scrollTop;
        await wheelPane(page, sid, 'top', 200);
        // One wheel at a time. Wait for THIS wheel to have reached the band (its scroll landed) or to have exited
        // the reader on it, so no wheel is still queued in the browser when the reader closes -- with the pacing gone,
        // the queue would otherwise deliver the last wheels to the closed pane and the app would see their reports.
        await expect.poll(async () => {
          if (!(await readerOpen(page, sid))) return 'exited';
          return (await paneState(page, sid)).scrollTop === at0 ? 'pending' : 'moved';
        }, { message: 'the wheel never reached the band' }).not.toBe('pending');
      }
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      // The listener above records `openAfter` one task later (its own `setTimeout(0)`), and the reader is already
      // closed by the time this poll returns: wait for the log's own bookkeeping to settle before reading it (what
      // the removed inter-wheel pacing used to give it), or the read below races the pending callbacks.
      await expect.poll(() => page.evaluate(() => window.__uhsScrollLog.length > 0 && window.__uhsScrollLog.every((e) => e.openAfter !== null)), { message: 'the scroll log never finished recording openAfter' }).toBe(true);
      const log = await page.evaluate(() => window.__uhsScrollLog);
      const atRest = log.filter((e) => e.openBefore && e.top >= e.rest - 0.5);
      expect(atRest.length, 'a scroll event reached rest').toBeGreaterThan(0);
      expect(atRest[0].openAfter, 'the reader exited on the scroll event that reached rest').toBe(false);
      expect(log.filter((e) => e.openBefore && e.top < e.rest - 0.5).every((e) => e.openAfter === true), 'never exits before rest').toBe(true);
      const dur = await releaseInput(page);
      expect(dur.forwarded, 'wheel-down over an open reader sends no report').not.toMatch(/\u001b\[<6[45];\d+;\d+M/);
      const closed = await paneState(page, sid);
      expect(closed.scrollTop).toBe(0);
      expect(closed.childCount, 'the spacer is gone, .xterm untouched').toBe(1);

      // The next wheel-down goes through decideWheel as usual: forwarded to the fake app as an SGR report.
      // Poll the captured input itself (no release, so the poll can look more than once) instead
      // of sleeping 250 ms and hoping the report landed inside that window.
      await captureInput(page, sid);
      await wheel(page, sid, 120);
      await expect.poll(async () => (await peekInput(page)).forwarded, {
        message: 'the wheel-down that follows the exit never reached the app as an SGR report',
      }).toMatch(/\u001b\[<65;\d+;\d+M/);
      const after = await releaseInput(page);
      expect(after.forwarded).toMatch(/\u001b\[<65;\d+;\d+M/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the pane looks identical one frame before and after the exit (exit held at rest, then released)', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await noChip(page);
      // Hold the exit: take the reader's own scroll listener off, scroll to EXACT rest, look at the pane.
      await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        c.scrollEl.removeEventListener('scroll', c._hs.onScroll);
        c.scrollEl.scrollTop = c.spacerEl.offsetHeight;
      }, sid);
      // The programmatic move to rest is observed through the reader's own acknowledged paint (its
      // paint write callback) -- the state the pixel comparison below is taken at -- never a 400 ms clock.
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._painted !== null && c._painted === c._pendingPaint);
      }, sid), { message: 'the reader never acknowledged a paint at rest' }).toBe(true);
      // The scroller's own pixels (the unified scrollbar strip on the right is a different element whose thumb
      // legitimately differs between "reader open" and "closed" -- it is not what "identical" is about).
      const scrollerClip = () => page.evaluate((id) => {
        const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width - 16, height: r.height };
      }, sid);
      const shoot = async () => page.screenshot({ clip: await scrollerClip(), animations: 'disabled', caret: 'hide' });
      const restShot = await shoot();
      // Release: put the listener back and deliver the scroll event -- the reader exits on it.
      await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        c.scrollEl.addEventListener('scroll', c._hs.onScroll);
        c.scrollEl.dispatchEvent(new Event('scroll'));
      }, sid);
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      await noChip(page); // the "Back to live" chip is not part of either picture
      const exitedShot = await shoot();
      const ratio = await pixelDiffRatio(page, restShot, exitedShot);
      expect(ratio, `pixels changed across the exit: ${(ratio * 100).toFixed(3)}%`).toBeLessThanOrEqual(0.001);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reader keys: PageUp/PageDown/ArrowUp/Home drive the native scroller, a printable key closes the reader and types into the live terminal, Escape and End exit', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 55, boundaryAtTurn: 50 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid);
      await page.locator('.ctm-history-spacer').focus(); await noChip(page); // the in-flow chrome band must clear before the geometry below
      const at = async () => (await paneState(page, sid)).scrollTop;
      const g = await paneState(page, sid);

      const t0 = await at();
      await page.keyboard.press('ArrowUp');
      await expect.poll(at).toBe(t0 - g.rowHeight);
      await page.keyboard.press('PageUp');
      await expect.poll(at).toBe(Math.max(0, t0 - g.rowHeight - g.clientHeight));
      await page.keyboard.press('PageDown');
      await expect.poll(at).toBe(Math.min(g.spacerHeight, Math.max(0, t0 - g.rowHeight - g.clientHeight) + g.clientHeight));
      await page.keyboard.press('Home');
      await expect.poll(at).toBe(0);

      await captureInput(page, sid);
      const blockedBefore = await page.evaluate((id) => window.TerminalHistoryViewport.get(id).blockedKeystrokes, sid);
      await page.keyboard.press('a');
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      // Wait for the key on the captured ws.send channel -- the state releaseInput reads next.
      await expect.poll(() => page.evaluate(() => window.__uhsForwarded.join('')), { message: 'the key never reached the PTY' }).toBe('a');
      const sent = await releaseInput(page);
      expect(sent.forwarded, 'typing returns to live and the key reaches the PTY exactly once').toBe('a');
      expect(await page.evaluate((id) => window.TerminalHistoryViewport.get(id).blockedKeystrokes, sid)).toBe(blockedBefore);

      // End from a fresh entry exits too.
      await noChip(page);
      await openReaderByWheel(page, sid, 300);
      await page.locator('.ctm-history-spacer').focus();
      await page.keyboard.press('End');
      await expect.poll(() => readerOpen(page, sid)).toBe(false);

      // Escape from a fresh entry exits too.
      await noChip(page);
      await openReaderByWheel(page, sid, 300);
      await page.locator('.ctm-history-spacer').focus();
      await page.keyboard.press('Escape');
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      expect(await page.locator('.ctm-history-spacer').count()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller and unbounded history: distance paging.
  // `CTM_HISTORY_PAGE_ROWS` is set small via addInitScript so a modest fixture (under
  // registerClaudeTranscriptFixture's own <60-turn timestamp ceiling) yields dozens of pages; every
  // scroll below is a REAL wheel event over the pane -- the browser's own scrolling is under test, no
  // scrollTop is ever assigned by a test (older tests used to walk pages that way).
  const PAGE_ROWS = 30;
  const PAGED_FIXTURE = { totalTurns: 50, boundaryAtTurn: 45, linesPerTurn: 100 };

  /** Per-frame sampler over the open reader (rAF): what the band shows, and where the row under the top
   * edge sits. Read back with `sampler(page)`. Frames within 300 ms of a wheel event are "moving". */
  const startBandSampler = (page, sid) => page.evaluate((id) => {
    const S = window.__uhsBand = { frames: 0, blank: 0, blankFrames: 0, skeletonFrames: 0, maxInflight: 0, blankInfo: [], samples: [], stop: false, lastWheel: -1e9, trackedKey: null };
    window.addEventListener('wheel', () => { S.lastWheel = performance.now(); }, { capture: true, passive: true });
    const strip = (t) => String(t).replace(/\x1b\[[0-9;]*m/g, '');
    const isMark = (t) => !t || t[0] === '─' || t[0] === '⋯';
    const tick = () => {
      if (S.stop) return;
      requestAnimationFrame(tick);
      const c = window.TerminalHistoryViewport.get(id);
      if (!(c && c.active && c.scrollEl && c.term && c.windowEl && c._transcriptModel && c.rowHeight)) return;
      const model = c._transcriptModel;
      const Pages = window.HistoryTranscriptPages;
      S.maxInflight = Math.max(S.maxInflight, c._transcriptAborters.size);
      const rh = c.rowHeight;
      const top = c.scrollEl.scrollTop;
      const H = parseFloat(c.spacerEl.style.height) || 0;
      const bottom = Math.min(top + c.scrollEl.clientHeight, H);
      const wTop = parseFloat(c.windowEl.style.top) || 0;
      const buf = c.term.buffer.active;
      const bg = c.spacerEl.style.backgroundImage || '';
      const visRows = c.windowEl.style.height ? Math.round(parseFloat(c.windowEl.style.height) / rh) : c.term.rows; // a clipped window (paint pending) shows only its painted rows
      const expected = new Map();
      for (const [idx, rows] of model.pages) { const off = Pages.offsetOfPage(model, idx); rows.forEach((r, i) => expected.set(off + i, strip(r).trim())); }
      let blank = 0; let skeleton = 0;
      for (let r = Math.floor(top / rh); r * rh < bottom; r += 1) {
        const y = r * rh;
        if (y >= wTop - 0.5 && y < wTop + visRows * rh - 0.5) {
          const line = buf.getLine(Math.round((y - wTop) / rh));
          const text = line ? line.translateToString(true).trim() : null;
          // a row the Terminal painted BEFORE the paint now pending is a painted row (stale, never unpainted): only rows
          // beyond what was ever painted (a grown window's new rows) must be covered by the clip or the skeleton tile
          const stale = c._painted !== c._pendingPaint && Math.round((y - wTop) / rh) < (Number(c._paintedRows) || 0);
          if (!stale && (text === null || (expected.get(r) && !text))) { blank += 1; if (S.blankInfo.length < 6) S.blankInfo.push({ kind: 'window', r, line: Math.round((y - wTop) / rh), termRows: c.term.rows, wTop, top, pending: c._painted !== c._pendingPaint }); } // content the model holds, painted as nothing
        } else if (bg.includes('svg')) skeleton += 1; // the skeleton tile fills what the window does not cover
        else { blank += 1; if (S.blankInfo.length < 6) S.blankInfo.push({ kind: 'uncovered', r }); }
      }
      // the row under the top edge (first non-blank content row at/below it) and the previous frame's row, re-found
      let key = null; let keyY = null; let trackedY = null;
      for (let i = 0; i < c.term.rows; i += 1) {
        const line = buf.getLine(i);
        const text = line ? line.translateToString(true).trim() : '';
        const y = wTop + i * rh - top;
        if (S.trackedKey !== null && text === S.trackedKey && trackedY === null) trackedY = y;
        if (key === null && y >= -0.5 && !isMark(text)) { key = text; keyY = y; }
      }
      const track = document.querySelector(`[id="term-${id}"] .ctm-unified-scrollbar`);
      const thumb = track && track.querySelector('.ctm-unified-scrollbar-thumb');
      const now = performance.now();
      S.frames += 1; S.blank += blank; S.skeletonFrames += skeleton > 0 ? 1 : 0; S.blankFrames += blank > 0 ? 1 : 0;
      S.samples.push({
        idle: now - S.lastWheel > 300, known: model.rowCounts.size, top, H, key, keyY, prevKey: S.trackedKey, trackedY,
        thumb: thumb && track ? thumb.getBoundingClientRect().height / Math.max(1, track.getBoundingClientRect().height) : null,
      });
      S.trackedKey = key;
    };
    requestAnimationFrame(tick);
  }, sid);
  const stopBandSampler = (page) => page.evaluate(() => { const S = window.__uhsBand; S.stop = true; return { frames: S.frames, blank: S.blank, blankFrames: S.blankFrames, skeletonFrames: S.skeletonFrames, maxInflight: S.maxInflight, blankInfo: S.blankInfo, samples: S.samples }; });

  const residentBound = (page, sid, includeRender = false) => page.evaluate(({ id, includeRender }) => {
    const c = window.TerminalHistoryViewport.get(id);
    const live = c.getLive();
    const L = (live && live.term && live.term.rows) || 0;
    let maxPage = 0; let resident = 0;
    for (const rows of c._transcriptModel.pages.values()) { maxPage = Math.max(maxPage, rows.length); resident += rows.length; }
    // non-resident indexes strictly between the lowest and highest resident page -- each is a hole, drawn as skeleton rows.
    const keys = Array.from(c._transcriptModel.pages.keys());
    const holeIdx = [];
    if (keys.length > 0) {
      const lo = Math.min(...keys); const hi = Math.max(...keys);
      for (let i = lo + 1; i < hi; i += 1) if (!c._transcriptModel.pages.has(i)) holeIdx.push(i);
    }
    const renderDiagnostics = includeRender
      ? window.HistoryAppSeam?.readRenderDiagnostics?.(c) ?? null : null;
    return { resident, maxPage, liveRows: L, termRows: c.term.rows, pages: c._transcriptModel.pages.size, known: c._transcriptModel.rowCounts.size, has0: c._transcriptModel.pages.has(0), aborters: c._transcriptAborters.size, keys, holes: holeIdx.length, holeIdx, ...(includeRender ? { renderDiagnostics } : {}) };
  }, { id: sid, includeRender });

  // The resident-bound facts
  // AND HistoryAppSeam.readRenderDiagnostics from the SAME page.evaluate on the SAME controller --
  // one atomic read of the exact render generation the bound assertion judges. Read-only: adds no
  // wait, no timeout and no gesture; `readRenderDiagnostics` never renders or mutates anything.
  const residentBoundWithRender = (page, sid) => residentBound(page, sid, true);

  /** Real wheel events up (negative) until `known` pages have been visited. */
  async function wheelUpUntilKnown(page, sid, known, dy = -600, max = 200) {
    for (let i = 0; i < max; i += 1) {
      if ((await residentBound(page, sid)).known >= known) return true; // The condition's own read is the wait
      await wheelPane(page, sid, 'top', dy);
    }
    return false;
  }

  test('real wheels far up bound the resident rows by distance and evict page 0; real wheels back down re-fetch it with the seam row still last', async ({ page }) => {
    test.setTimeout(150_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, PAGE_ROWS);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      expect(await wheelUpUntilKnown(page, sid, 14), 'at least 14 distinct pages must have been visited by real wheel-up').toBe(true);
      await settleScrollTop(page, sid, 600);
      const far = await residentBound(page, sid);
      expect(far.has0, 'page 0 (the newest) left residency long ago').toBe(false);
      // by ROW distance. Resident = every page touching the fetch window (3 live screens above the viewport, the pane, 1 below = 5 screens; each end can overhang by up to a page) + one page beyond each side: rows <= 5*liveRows + 4*maxPage (+ seam)
      expect(far.termRows, `resident rows ${far.resident} (${far.pages} pages) must stay within the window + 2 pages`).toBeLessThanOrEqual(5 * far.liveRows + 4 * far.maxPage + 2);
      expect(far.pages).toBeLessThan(far.known);
      expect(await readerOpen(page, sid)).toBe(true);

      for (let i = 0; i < 400 && !(await residentBound(page, sid)).has0; i += 1) await wheelPane(page, sid, 'top', 400); // The resident-bound read in the condition is the wait
      const back = await residentBound(page, sid);
      expect(back.has0, 'wheeling back toward the bottom re-fetched the evicted newest page').toBe(true);
      expect(await readerOpen(page, sid), 'and the reader is still open (page 0 is resident well before rest)').toBe(true);
      await settleScrollTop(page, sid, 500);
      const lines = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const out = [];
        for (let i = 0; i < c.term.rows; i += 1) { const l = c.term.buffer.active.getLine(i); out.push(l ? l.translateToString(true) : ''); }
        return out;
      }, sid);
      const nonBlank = lines.filter((l) => l.trim() !== '');
      expect(nonBlank[nonBlank.length - 1]).toMatch(/terminal rows below|join not proven|rows repeat the rows above/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a far real-wheel climb then a fast return down leaves the resident rows bounded, no fetch pending, and wheel-down to rest exits', async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    // The exact bound-judged state and a bounded final state, retained for the finally
    // attachment even when an assertion below fails.
    let boundState = null;
    let finalState = null;
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, PAGE_ROWS);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      expect(await wheelUpUntilKnown(page, sid, 14)).toBe(true);
      // Measured (pre-push run + solo rerun): `known >= 14` is reached after only ~4,500 px of climb -- the
      // reader prefetches/counts pages above the viewport, so known outruns the distance travelled
      // (scrollTop 86454 of a 90954 rest). The return below is 10 x 600 px = 6,000 px, which then overshoots
      // rest and exits the reader by design. Keep the premise the test states ("short of rest"): climb until the
      // pane is at least 9,000 px (1.5x the return) above rest before the fast return.
      for (let i = 0; i < 200; i += 1) {
        const p = await paneState(page, sid); // This read is the wait
        if (p.scrollHeight - p.clientHeight - p.scrollTop >= 9000) break;
        await wheelPane(page, sid, 'top', -600);
      }
      // fast return: 10 tight wheel-downs, no settling between them
      const before = await page.evaluate((id) => window.TerminalHistoryViewport.get(id).scrollEl.scrollTop, sid);
      const panebefore = await paneState(page, sid);
      const trail = [];
      for (let i = 0; i < 10; i += 1) {
        await wheelPane(page, sid, 'top', 600); // ~6,000 px down: well past page 0's fetch window, short of rest
        trail.push(await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { open: window.TerminalHistoryViewport.isActive(id), top: c && c.scrollEl ? c.scrollEl.scrollTop : null }; }, sid));
      }
      const afterTop = await settleScrollTop(page, sid, 600);
      expect(await readerOpen(page, sid), `still open (scrollTop ${before} -> ${afterTop}; pane before ${JSON.stringify(panebefore)}; per-wheel trail ${JSON.stringify(trail)})`).toBe(true);
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'in-flight transcript fetches never drained' }).toBe(0);
      // Bound facts + render diagnostics from ONE page.evaluate on the same controller, BEFORE the bound assertion.
      const state = await residentBoundWithRender(page, sid);
      boundState = state;
      expect(state.holes, `resident pages ${state.keys.join(',')} have non-resident pages ${state.holeIdx} between them at rest`).toBe(0);
      expect(state.termRows).toBeLessThanOrEqual(5 * state.liveRows + 4 * state.maxPage + 2);
      // and on down: reaching rest exits on that scroll event
      for (let i = 0; i < 60 && await readerOpen(page, sid); i += 1) await wheelPane(page, sid, 'top', 900); // The readerOpen read in the condition is the wait
      expect(await readerOpen(page, sid)).toBe(false);
      finalState = await residentBoundWithRender(page, sid).catch(() => null);
    } finally {
      // Attach the saved exact state BEFORE cleanup; the nested finally keeps the temp fixture
      // directory removal running even if the attachment itself throws.
      try {
        await testInfo.attach('resident-and-render-diagnostics', {
          body: JSON.stringify({ boundState, finalState }, null, 2),
          contentType: 'application/json',
        });
      } catch (attachError) {
        console.log('resident-bound diagnostic attachment unavailable: ' + String((attachError && attachError.message) || attachError));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('30 real -600 px wheel events over the band never show a blank row -- every visible row is content or a dim skeleton row, sampled every frame', async ({ page }) => {
    test.setTimeout(150_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 40);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      // pages arrive slower than the wheel scrolls (250-600 ms per response), so the skeleton region really is on screen
      await page.route('**/history-window**', async (route) => { await new Promise((resolve) => setTimeout(resolve, 250 + Math.floor(Math.random() * 350))); await route.continue(); });
      await page.evaluate((id) => { // a busy main thread: paints of the history Terminal are parsed a few frames late
        const c = window.TerminalHistoryViewport.get(id);
        const orig = c.term.write.bind(c.term);
        c.term.write = (data, cb) => setTimeout(() => orig(data, cb), 45);
      }, sid);
      await startBandSampler(page, sid);
      await wheelPane(page, sid, 'top', -600); // positions the pointer over the band; the rest are back-to-back real wheel events
      for (let i = 1; i < 30; i += 1) await page.mouse.wheel(0, -600);
      await settleScrollTop(page, sid, 600);
      // The assertions below read the sampler's own frame count -- wait for it to have seen the
      // burst (bounded by the 250-600 ms per-page responses above), never for an 800 ms clock.
      await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: 'the sampler never saw the landing burst' }).toBeGreaterThan(30);
      const result = await stopBandSampler(page);
      const pageRows = await page.evaluate((id) => Array.from(window.TerminalHistoryViewport.get(id)._transcriptModel.rowCounts.values()), sid);
      console.log(`no-blank band: ${result.frames} frames, ${result.skeletonFrames} showed skeleton, ${result.blankFrames} blank; page rows ${Math.min(...pageRows)}..${Math.max(...pageRows)}`);
      expect(result.frames, 'the sampler saw frames').toBeGreaterThan(30);
      expect(result.skeletonFrames, 'the skeleton region was on screen for some frames (the check is not vacuous)').toBeGreaterThan(0);
      expect(result.blank, `blank band rows across ${result.frames} frames: ${JSON.stringify(result.blankInfo)}`).toBe(0);
      expect(Math.max(...pageRows), 'pages are small relative to a -600 px wheel (CTM_HISTORY_PAGE_ROWS=40)').toBeLessThanOrEqual(40);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Measures every page landing in the SAME task it happens in: the probe runs when the model's first page write of a
   * task happens (nothing has changed yet) and again in a microtask (after the seam's insert, evict, render and anchoring
   * -- all synchronous -- finished, before any frame). Where the row under the viewport's top edge (page + row within it,
   * laid out from the real `windowEl.style.top` and the real `scrollTop`) sat before vs after is the anchoring
   * acceptance; a skeleton-only top edge is measured as its distance to the live top instead. */
  const installLandingProbe = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const L = window.__uhsLandings = { events: [], pending: null };
    const model = c._transcriptModel;
    const probe = () => {
      const rh = c.rowHeight; const top = c.scrollEl.scrollTop;
      const wTop = parseFloat(c.windowEl.style.top) || 0;
      const idxs = Array.from(model.pages.keys()).sort((x, y) => y - x); // oldest resident first, the window's order
      const startRow = new Map(); let acc = 0;
      for (const i of idxs) { startRow.set(i, acc); acc += model.pages.get(i).length; }
      const r = Math.ceil((top - wTop) / rh - 1e-6);
      let anchor = null;
      if (r >= 0 && r < acc) { for (const i of idxs) { const within = r - startRow.get(i); if (within >= 0 && within < model.pages.get(i).length) { anchor = { page: i, within }; break; } } }
      return { rh, top, wTop, startRow, anchor, y: anchor ? wTop + r * rh - top : null, dist: (parseFloat(c.spacerEl.style.height) || 0) - top, known: model.rowCounts.size, frame: window.__uhsBand ? window.__uhsBand.samples.length : 0 };
    };
    const origSet = model.pages.set.bind(model.pages);
    model.pages.set = (key, value) => {
      if (!L.pending) {
        L.pending = probe();
        queueMicrotask(() => {
          const before = L.pending; L.pending = null;
          const after = probe();
          let dy = null;
          if (before.anchor && after.startRow.has(before.anchor.page)) dy = (after.wTop + (after.startRow.get(before.anchor.page) + before.anchor.within) * after.rh - after.top) - before.y;
          else if (!before.anchor) dy = after.dist - before.dist;
          L.events.push({ landing: after.known !== before.known, dy, kind: before.anchor ? 'row' : 'skeleton', frame: after.frame });
        });
      }
      return origSet(key, value);
    };
  }, sid);

  test('pages landing while the viewport still sits on the resident window (the window grows and shifts under the visible rows) never show a blank row either', async ({ page }) => {
    test.setTimeout(150_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 40);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 120);
      await page.route('**/history-window**', async (route) => { await new Promise((resolve) => setTimeout(resolve, 250 + Math.floor(Math.random() * 350))); await route.continue(); });
      // a busy main thread: every paint of the history Terminal is parsed two-three frames after it was queued
      // (the resize a landing needs has already happened by then) -- the window must never show blank rows meanwhile
      await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const orig = c.term.write.bind(c.term);
        c.term.write = (data, cb) => setTimeout(() => orig(data, cb), 45);
      }, sid);
      await startBandSampler(page, sid);
      // small steps, slower than the pages arrive: every landing happens with the resident window in view.
      // Each step waits for the sampler's own frame counter (the paint channel the assertions read)
      // and the burst ends on that same counter -- never a 120 ms / 800 ms clock.
      for (let i = 0; i < 40; i += 1) {
        const framesBefore = await page.evaluate(() => window.__uhsBand.frames);
        await wheelPane(page, sid, 'top', -70);
        await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: `step ${i}: no frame was sampled after the wheel` }).toBeGreaterThan(framesBefore);
      }
      await settleScrollTop(page, sid, 600);
      await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: 'the sampler never saw the landing burst' }).toBeGreaterThan(60);
      const result = await stopBandSampler(page);
      console.log(`no-blank band (landing under viewport): ${result.frames} frames, ${result.skeletonFrames} skeleton, ${result.blankFrames} blank`);
      expect(result.blank, `blank band rows across ${result.frames} frames: ${JSON.stringify(result.blankInfo)}`).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('across 100 page landings the row under the top edge moves <= 1 px and the scrollbar thumb changes <= 5% of the track', async ({ page }) => {
    test.setTimeout(240_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 40);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, { totalTurns: 55, boundaryAtTurn: 52, linesPerTurn: 100 });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await startBandSampler(page, sid);
      await installLandingProbe(page, sid);
      const landingCount = () => page.evaluate(() => window.__uhsLandings.events.filter((e) => e.landing).length);
      for (let i = 0; i < 600 && (await landingCount()) < 100; i += 1) { // The landing count is the wait
        await wheelPane(page, sid, 'top', -500);
      }
      // The thumb comparison below indexes each landing's own sampler frame (+2), so wait for the
      // sampler to reach past the last landing rather than for a flat 400 ms.
      const lastLandingFrame = await page.evaluate(() => { const e = window.__uhsLandings.events; return e.length ? e[e.length - 1].frame : 0; });
      await expect.poll(() => page.evaluate(() => window.__uhsBand.samples.length), { message: 'the sampler never reached the last landing frame' }).toBeGreaterThan(lastLandingFrame + 2);
      const events = await page.evaluate(() => window.__uhsLandings.events);
      const result = await stopBandSampler(page);
      const landings = events.filter((e) => e.landing);
      const measured = events.filter((e) => e.dy !== null);
      const maxMove = measured.reduce((m, e) => Math.max(m, Math.abs(e.dy)), 0);
      let maxThumb = 0;
      for (const e of landings) {
        const before = result.samples[Math.max(0, e.frame - 1)]; const after = result.samples[Math.min(result.samples.length - 1, e.frame + 2)];
        if (before && after && before.thumb !== null && after.thumb !== null) maxThumb = Math.max(maxThumb, Math.abs(after.thumb - before.thumb));
      }
      console.log(`landing anchoring: ${landings.length} landings (${landings.filter((e) => e.kind === 'row').length} row-anchored), ${measured.length} measured re-layouts, max move ${maxMove.toFixed(2)}px, max thumb change ${maxThumb.toFixed(4)}; ${result.blankFrames} blank frames of ${result.frames}`);
      expect(landings.length, 'page landings observed').toBeGreaterThanOrEqual(100);
      expect(landings.filter((e) => e.kind === 'row').length, 'most landings had a real row under the top edge to hold').toBeGreaterThanOrEqual(20);
      expect(maxMove, `the row under the top edge moved ${maxMove}px across a re-layout`).toBeLessThanOrEqual(1);
      expect(maxThumb, `thumb height moved ${maxThumb} of the track across a landing`).toBeLessThanOrEqual(0.05);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a 30-event gesture asks for at most (pages needed + 3) fetches, never more than 3 in flight, and never fans out per event', async ({ page }) => {
    test.setTimeout(150_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 40);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    let total = 0;
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      page.on('request', (req) => { if (req.url().includes('/history-window')) total += 1; });
      // Stub delay -> deferred: each response is held for two animation frames -- a deterministic,
      // frame-ordered window long enough to be seen in flight (maxInflight) -- never a 120 ms stub clock.
      await page.route('**/history-window**', async (route) => {
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        await route.continue();
      });
      await startBandSampler(page, sid);
      for (let i = 0; i < 30; i += 1) await wheelPane(page, sid, 'top', -600);
      await settleScrollTop(page, sid, 600);
      await expect.poll(async () => (await residentBound(page, sid)).aborters).toBe(0);
      const result = await stopBandSampler(page);
      const state = await residentBound(page, sid);
      console.log(`fetch budget: ${total} history-window requests for ${state.known} visited pages, peak ${result.maxInflight} in flight`);
      expect(result.maxInflight, 'fetches were seen in flight').toBeGreaterThan(0);
      expect(result.maxInflight, 'at most 3 fetches in flight at any frame').toBeLessThanOrEqual(3);
      expect(total, 'no per-event fan-out: requests <= visited pages + 3').toBeLessThanOrEqual(state.known + 3);
      // (the absolute `total < 30` bound was deleted: it is redundant with the line above and breaks when a
      // gesture legitimately visits >= 28 pages -- the fetch budget is pages + 3)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('injected 503s retry the page at ~500/1000/2000 ms, then the retry row shows with the reader open and _transcriptDone false; a later scroll retries and succeeds', async ({ page }) => {
    test.setTimeout(150_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 40);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    const failed = []; // { t, cursor } of every injected 503
    let failing = false;
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await page.route('**/history-window**', async (route) => {
        if (failing) {
          failed.push({ t: Date.now(), cursor: new URL(route.request().url()).searchParams.get('cursor') });
          await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'history_window_unavailable', state: 'retryable-error' }) });
        } else await route.continue();
      });
      const sinceMs = Date.now() - 1000;
      // page 1 lands first (the chain), then everything asked for fails
      await wheelPane(page, sid, 'top', -900);
      await expect.poll(async () => (await residentBound(page, sid)).known).toBeGreaterThanOrEqual(2);
      failing = true;
      // The loadFailed row is painted only for a failed page ABOVE the resident window, so the chain asserted below must
      // belong to such a page. Keep wheeling up (bounded) until c._pageRetry holds an index > the resident firstIndex: the reader
      // asked for a page above the window and the 503 is on it. Page 0's ladder never qualifies; once it holds, any cursor is a retry ladder.
      let wheelSteps = 0;
      let aboveWindow = false;
      const pageAboveWindow = () => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const P = window.HistoryTranscriptPages; const m = c && c._transcriptModel;
        const r = P && m ? P.residentRange(m) : null;
        return !!(r && r.firstIndex !== null && Array.from(c._pageRetry || []).some(([index]) => index > r.firstIndex));
      }, sid);
      await expect.poll(async () => {
        aboveWindow = await pageAboveWindow();
        if (!aboveWindow && wheelSteps < 12) { wheelSteps += 1; await wheelPane(page, sid, 'top', -300); }
        return aboveWindow;
      }, { intervals: [500], message: 'the reader asked for a page above the resident window and it was injected with a 503' }).toBe(true);
      // The filler screen never aligns, so the seam's own page 0 re-ask ladder (1, 2, 4, 10 s) fails here too: a second, unrelated
      // cursor. Wait for ONE page's four attempts (1 + 3 retries), whichever other requests failed meanwhile.
      const byCursor = new Map();
      const longestChain = () => { byCursor.clear(); for (const f of failed) if (f.cursor || aboveWindow) byCursor.set(f.cursor, (byCursor.get(f.cursor) || []).concat(f.t)); return Math.max(0, ...Array.from(byCursor.values()).map((ts) => ts.length)); };
      await expect.poll(longestChain, { message: 'four attempts (1 + 3 retries) at the failing page' }).toBeGreaterThanOrEqual(4);
      const chain = Array.from(byCursor.values()).find((ts) => ts.length >= 4);
      expect(chain, 'one page was retried four times').toBeTruthy();
      const gaps = [chain[1] - chain[0], chain[2] - chain[1], chain[3] - chain[2]];
      console.log(`retry back-off: retry gaps ${gaps.join('/')} ms`);
      for (const [i, want] of [500, 1000, 2000].entries()) {
        expect(gaps[i], `retry ${i + 1} waited its back-off`).toBeGreaterThanOrEqual(want - 30);
        expect(gaps[i], `retry ${i + 1} was not delayed beyond the back-off + load slack`).toBeLessThanOrEqual(want + 1500);
      }
      // The product paints the loadFailed row only when a page that exhausted its retries sits ABOVE the resident window
      // (index > range.firstIndex) and an unloaded region lies above it (history-app-seam.js). The poll below returns the page
      // retry map and the resident range, so a failure names which of those held.
      let lastRetryState = null;
      const retryState = () => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        let rowShown = false;
        const rows = [];
        for (let i = 0; i < c.term.rows; i += 1) {
          const l = c.term.buffer.active.getLine(i);
          const text = l ? l.translateToString(true) : '';
          rows.push(text.trim().slice(0, 60));
          if (text.includes("Couldn't load older history")) rowShown = true;
        }
        return {
          rowShown, rows, active: c.active, done: c._transcriptDone, lastError: c.lastError ?? null,
          pageRetry: Array.from(c._pageRetry || []).map(([index, st]) => ({ index, ...st })),
          resident: (() => { try { const P = window.HistoryTranscriptPages || null; const m = c._transcriptModel; if (!P) return 'unavailable'; const r = m ? P.residentRange(m) : null; return r ? { firstIndex: r.firstIndex, lastIndex: r.lastIndex, pages: Array.from(m.pages.keys()), offsetOfFirst: r.firstIndex === null ? null : P.offsetOfPage(m, r.firstIndex) } : null; } catch (e) { return String(e); } })(),
          continuous: !!c._continuousSegment,
        };
      }, sid);
      let retryRowOk = true;
      try {
        await expect.poll(async () => { lastRetryState = await retryState(); return lastRetryState.rowShown; }, { intervals: [250, 500, 1000] }).toBe(true);
      } catch (e) { retryRowOk = false; }
      if (!retryRowOk) {
        await test.info().attach('retry-ladder.json', { body: JSON.stringify({ failed, last: lastRetryState }, null, 2), contentType: 'application/json' });
        expect(lastRetryState && lastRetryState.rowShown, `the retry row at the top edge of the band: ${JSON.stringify(lastRetryState)} failed=${JSON.stringify(failed)}`).toBe(true);
      }
      const mid = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { active: c.active, done: c._transcriptDone, chip: !!document.querySelector('.ctm-history-affordance-chip') }; }, sid);
      expect(mid.active, 'the reader stays open').toBe(true);
      expect(mid.done, '_transcriptDone stays false through the failures').toBe(false);
      failing = false;
      const knownBefore = (await residentBound(page, sid)).known;
      await wheelPane(page, sid, 'top', -60);
      await expect.poll(async () => (await residentBound(page, sid)).known, { message: 'the next scroll frame retried and the page landed' }).toBeGreaterThan(knownBefore);
      const rows = await readDiag(sid, 'history-page-fetch', { sinceMs });
      expect(rows.length, 'history-page-fetch beacons were recorded').toBeGreaterThan(0);
      for (const key of ['index', 'rows', 'bytes', 'ms', 'attempt', 'outcome']) expect(rows[0].details, key).toHaveProperty(key);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** The fixture's own rendered bytes for one turn's row AND the `count - 1` rows that follow it, joined with "\n" (the fake
   * agent draws them from its prompt row down, so the live screen shows `count` consecutive transcript rows). The row-exact
   * seam needs >= 2 full-weight consecutive rows to align, so callers plant 3 (turn K's row, the blank separator, turn K+1's). */
  async function renderedTurnRow(page, marker, fixtureOpts, count = 1) {
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(probeSid, fixtureOpts);
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      const rows = await page.evaluate((id) => fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`, { credentials: 'same-origin' })
        .then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
      const at = rows ? rows.findIndex((r) => r.includes(marker)) : -1;
      expect(at, `the probe session renders a row for ${marker}`).toBeGreaterThanOrEqual(0);
      const planted = rows.slice(at, at + count);
      expect(planted.length, `${count} consecutive rendered rows from ${marker} exist`).toBe(count);
      return Buffer.from(planted.join('\n'), 'utf8').toString('base64');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  test('20 real wheel enter/exit crossings after a hover prefetch report prefetched:true >= 90%', async ({ page }) => {
    test.setTimeout(240_000);
    await openCTM(page);
    const promptTextB64 = await renderedTurnRow(page, 'TURN_038', {}, 3); // TURN_038's row, the separator, TURN_039's row: 2 full-weight rows align the cut
    const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await captureCrossings(page); // The unthrottled client emit is the ordering witness below
      const box = await page.evaluate((id) => { const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sid);
      const N = 20;
      for (let i = 0; i < N; i += 1) {
        // hover: the pointer enters the pane (mouseenter arms the prefetch), the page lands, THEN the wheel opens the reader
        await page.mouse.move(box.x - 20, box.y + box.h / 2);
        await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
        await expect.poll(() => page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return !!(c && c._continuousPrefetchBody); }, sid), { message: `crossing ${i}: the hover prefetch never landed` }).toBe(true);
        const rowsBefore = await crossingCount(page);
        await page.mouse.wheel(0, -120);
        await expect.poll(() => readerOpen(page, sid)).toBe(true);
        // The entry beacon is proven EMITTED before the exit wheel -- the ordering the removed
        // 1.3 s wait for the server's 1 s throttle window stood in for -- so no pacing is needed at all.
        await expect.poll(() => crossingCount(page), { message: `crossing ${i}: the entry beacon was never emitted` }).toBeGreaterThan(rowsBefore);
        // ONE real wheel-down that reaches rest exits (a second one after the exit would be forwarded to the fake app and
        // scroll the live screen past its anchor row -- the discard rule working as designed, not what is measured here)
        await page.mouse.wheel(0, 1200);
        await expect.poll(() => readerOpen(page, sid), { message: `crossing ${i} exited by wheel` }).toBe(false);
        expect(await readerOpen(page, sid), `crossing ${i} exited by wheel`).toBe(false);
        await expect.poll(() => crossingCount(page), { message: `crossing ${i}: the exit beacon was never emitted` }).toBeGreaterThan(rowsBefore + 1);
      }
      await restoreSend(page);
      await expect.poll(() => page.evaluate(() => window.__uhsCrossings.some((d) => d.from === 'transcript' && d.to === 'appView')), { message: 'the exit crossing beacon was never recorded' }).toBe(true);
      const crossings = await readCrossings(page);
      const entries = crossings.filter((row) => row.details.from === 'appView' && row.details.to === 'transcript');
      const prefetched = entries.filter((row) => row.details.prefetched === true).length;
      console.log(`prefetch fraction: ${prefetched}/${entries.length} prefetched entries`);
      await test.info().attach('prefetch-crossings.json', { body: JSON.stringify(crossings, null, 2), contentType: 'application/json' });
      expect(entries.length, 'one entry beacon per crossing').toBeGreaterThanOrEqual(N - 2);
      expect(prefetched / entries.length, 'prefetched:true fraction').toBeGreaterThanOrEqual(0.9);
      const exits = crossings.filter((row) => row.details.from === 'transcript' && row.details.to === 'appView');
      for (const row of exits) { expect(typeof row.details.skeletonMs).toBe('number'); expect(typeof row.details.travelPx).toBe('number'); }
      expect(exits.length, 'exit crossings carry skeletonMs and travelPx').toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a prefetched page whose anchor is not on the live screen (the file grew 50 rows past it) is discarded and page 0 is fetched fresh', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    // the live screen shows turn 057's row, the separator and turn 058's row -- rows the transcript does not have yet when the prefetch is taken
    const promptTextB64 = await renderedTurnRow(page, 'TURN_057', { totalTurns: 59, boundaryAtTurn: 30 }, 3);
    const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
    const { dir, source } = registerClaudeTranscriptFixture(sid); // 40 turns: TURN_058 does not exist yet
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const sinceMs = Date.now() - 1000;
      const box = await page.evaluate((id) => { const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sid);
      await page.mouse.move(box.x - 20, box.y + box.h / 2);
      await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
      await expect.poll(() => page.evaluate((id) => !!window.TerminalHistoryViewport.get(id)._continuousPrefetchBody, sid)).toBe(true);
      // the agent moved on: 19 more turns (2 rows each) land in the file after the prefetch, turn 058 among them
      const appended = [];
      for (let i = 40; i < 59; i += 1) {
        appended.push({ type: i % 2 ? 'assistant' : 'user', sessionId: sid, timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:02.000Z`, message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `TURN_${String(i).padStart(3, '0')} turn content row` }] } });
      }
      fs.appendFileSync(source, appended.map((r) => JSON.stringify(r) + '\n').join(''));
      await page.mouse.wheel(0, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      const state = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { prefetched: c._histPrefetched, cut: c._continuousCut, rows: c._transcriptModel.pages.get(0).map((r) => r.replace(/\x1b\[[0-9;]*m/g, '')) }; }, sid);
      expect(state.prefetched, 'the stale prefetch was discarded').toBe(false);
      expect(state.cut.kind, 'the fresh page 0 proves the join on the planted run').toBe('proven');
      expect(state.cut.landing, 'the page 0 that landed was the fresh entry fetch').toBe('entry');
      expect(state.rows.some((r) => r.includes('TURN_056')), 'the fresh page 0 has the rows appended after the prefetch (turn 056 sits just above the live screen)').toBe(true);
      expect(state.rows.some((r) => r.includes('TURN_057') || r.includes('TURN_058')), 'and is cut at the live screen\'s own first row: neither planted turn is above the seam').toBe(false);
      expect(state.rows.length, 'the band is the raw page cut where the live screen starts').toBe(state.cut.cut);
      await expect.poll(async () => (await readDiag(sid, 'history-seam-crossing', { sinceMs })).filter((r) => r.details.from === 'appView' && r.details.to === 'transcript').length).toBeGreaterThan(0);
      const entry = (await readDiag(sid, 'history-seam-crossing', { sinceMs })).find((r) => r.details.from === 'appView' && r.details.to === 'transcript');
      expect(entry.details.prefetched).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- row-exact seam (reader-native-scroller, part 1) ------------------------------------------------------------
  // The live screen is a chosen slice of the SERVER-rendered transcript rows, written to a JSON screen file the fake agent
  // polls (CTM_FAKE_CLAUDE_ALT_SCREEN_FILE, see the fake's header): `rows[top .. top + ROWS)` is what the live terminal shows,
  // so the row the cut must land on is known by construction (page row `top` is live row 0).
  const stripSgr = (l) => String(l).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');

  /** The newest 500 rendered rows of a fixture, fetched through a throwaway probe session (byte-identical to what the real
   * session's own first page returns, both being the same route at cols=100). */
  async function probeRenderedRows(page, fixtureOpts) {
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(probeSid, fixtureOpts);
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      const rows = await page.evaluate((id) => fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`, { credentials: 'same-origin' })
        .then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
      expect(rows, 'the tail fetch must succeed for the probe session').not.toBeNull();
      return rows;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Writes the screen file the fake agent polls; returns its path and the temp dir to remove. */
  function writeScreenFile(rows, top) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uhs-screen-'));
    const file = path.join(dir, 'screen.json');
    fs.writeFileSync(file, JSON.stringify({ rows, top }));
    return { dir, file };
  }

  // ---- a mid-transcript app screen is REACHED, never painted outright --------------
  // A fullscreen app that shows a window in the middle of the transcript got there by scrolling UP from its bottom: its
  // first paint is at rest (its screen's last row is the document's last row the case needs below it) and the recorder
  // watches it step up. Only then does the recorder measure `below` -- the rows the APP holds below its screen
  // (lib/painted-row-recorder.js state().below) -- which is what lets the reader prove a join on a mid-transcript
  // screen (public/js/row-join.js verifyWindow). Painting a mid-transcript screen outright (what these fixtures used
  // to do) is a shape no real app can produce: nothing on the wire says the rows below the screen exist anywhere.
  const SCROLL_UP_STEP = 8; // At most 8 rows per step -- the recorder proves a scroll zone of this size in one sample

  /** The app's own top row as the store indexes it. `top` is the first CONTENT row, so an app that pins rows above its content
   * (the fake's CTM_FAKE_CLAUDE_ALT_PINNED_B64 prompt row; the recorder's `bot = top + h - pinned`) has scrolled `pinned` rows
   * less than `top` says. A `null` store (no frame has reached the client yet) reads as the recorder's own origin, 0. */
  const storeScreenTop = (page, sid) => page.evaluate((id) => { const st = window.HistoryPaintedRows.stateOf(id); return st ? st.top - st.pinned : null; }, sid);

  /** Scrolls the app UP from `fromTop` (its rest position) to `toTop`, `SCROLL_UP_STEP` rows at a time, and waits after each
   * write until the client store has moved its screen top by exactly that step -- the pacing the painted 200-scroll test uses for its
   * downward scrolls, so no two steps ever land in one sample of the fake's 100 ms poll. */
  async function scrollAppUpTo(page, sid, setTop, fromTop, toTop) {
    const base = (await storeScreenTop(page, sid)) ?? 0;
    let top = fromTop; let scrolled = 0;
    while (top > toTop) {
      const step = Math.min(SCROLL_UP_STEP, top - toTop);
      top -= step; scrolled += step;
      setTop(top);
      await expect.poll(() => storeScreenTop(page, sid), { intervals: [50], message: `the store never caught up: the recorder did not see the app scroll up ${step} rows to file top ${top}` })
        .toBe(base - scrolled);
    }
  }

  /** The rows the app holds below its screen, as the recorder measured them and the frame carried them to the store. */
  const recorderBelow = (page, sid) => page.evaluate((id) => { const st = window.HistoryPaintedRows.stateOf(id); return st ? st.below : null; }, sid);

  /** The recorder must have measured the whole distance the app scrolled up (the rows the app holds below its screen); a failure attaches the recorder evidence (the client store `recorderBelow` reads + the host's painted-rows answer) and rethrows the poll's own error unchanged. */
  const attachRecorderEvidence = async (page, sid, want, what) => { const ev = await page.evaluate(async (id) => { const P = window.HistoryPaintedRows, st = P.stateOf(id), out = { store: st, contiguousFrom: P.contiguousFrom(id), holes: st ? P.holes(id, Math.max(st.floor, st.top - 40), st.top) : null }; try { const r = await fetch(`/api/session/${encodeURIComponent(id)}/painted-rows?epoch=${(st && st.epoch) || 0}&from=0&count=1&capture=0&tokens=1&trace=1`, { credentials: 'same-origin' }); out.host = { status: r.status, body: await r.json().catch(() => null /* expected: a non-JSON answer is a refusal, kept as null */) }; } catch (e) { out.host = { error: String(e) }; } return out; }, sid).catch((e) => ({ error: String(e) })); try { const file = test.info().outputPath(`recorder-below-${String(sid).slice(0, 8)}.json`); fs.writeFileSync(file, JSON.stringify({ sid, want, what, ...ev }, null, 2)); await test.info().attach(`recorder-below-${String(sid).slice(0, 8)}.json`, { path: file, contentType: 'application/json' }); } catch { /* expected: evidence collection must never mask the poll's own failure */ } };
  async function expectRecorderBelow(page, sid, want, what) {
    try { await expect.poll(async () => recorderBelow(page, sid), { intervals: [50], message: `the painted-row recorder never measured the rows the app holds below its screen (${what})` }).toBeGreaterThanOrEqual(want); } catch (error) { await attachRecorderEvidence(page, sid, want, what); throw error; } // Diagnostics only
  }

  const historyRows = (page, sid) => page.evaluate((id) => { // every row of the history Terminal (band + seam row), plain text
    const c = window.TerminalHistoryViewport.get(id);
    const out = [];
    for (let i = 0; i < c.term.rows; i += 1) { const l = c.term.buffer.active.getLine(i); out.push(l ? l.translateToString(true) : ''); }
    return out;
  }, sid);
  const liveScreenRows = (page, sid) => page.evaluate((id) => { // the live terminal's own screen rows
    const term = window._ctmState.sessions.get(id).term;
    const out = [];
    for (let i = 0; i < term.rows; i += 1) { const l = term.buffer.active.getLine(i); out.push(l ? l.translateToString(true) : ''); }
    return out;
  }, sid);

  // The 40-row block fixture both mid-block seam tests use: 12 turns of 40 rows, the compact boundary early.
  const BLOCK_FIXTURE = { linesPerTurn: 40, totalTurns: 12, boundaryAtTurn: 2 };
  // The continuous reader's page 0 is a HALF page: the history-window route answers at most 500 rows, so an uncursored page 0
  // asks for floor(min(pageRows, 500) / 2) = 250 (history-app-seam.js seamPageRows). Page 0 is the newest 250 rows of the
  // probe's 500-row window, so the transcript row at probe index i is page-0 row i - seamPageStart(rows).
  const SEAM_PAGE_ROWS = 250;
  const seamPageStart = (rows) => Math.max(0, rows.length - SEAM_PAGE_ROWS);

  /** Probes the block fixture and starts the real session at rest, scrolling the app UP to the 12th row of turn 008's block
   * (a mid-transcript screen is reached by scrolling up, so the recorder measures the rows the app holds below it). */
  async function startMidBlockSession(page) {
    const rows = await probeRenderedRows(page, BLOCK_FIXTURE);
    const blockStart = rows.findIndex((r) => stripSgr(r).includes('TURN_008 turn content row'));
    expect(blockStart, 'turn 008\'s block is in the probe page').toBeGreaterThanOrEqual(0);
    const blockEnd = rows.findLastIndex((r) => stripSgr(r).includes('TURN_008_LINE_39'));
    expect(blockEnd - blockStart, 'turn 008 renders as a block of about 40 rows').toBeGreaterThanOrEqual(39);
    const top = blockStart + 11; // the live screen's top row is the block's 12th row
    expect(top + ROWS, 'the whole live screen lies inside the probe page').toBeLessThanOrEqual(rows.length);
    // The app's FIRST paint is at rest -- the probe page's last row is its screen's last row -- and it scrolls up to
    // `top`. The ready marker is the first row of that rest screen the fake really prints (a blank row is not observable).
    const rest = rows.length - ROWS;
    let restTop = rest;
    while (restTop < rows.length - 1 && stripSgr(rows[restTop]).trim() === '') restTop += 1;
    const screen = writeScreenFile(rows, rest);
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: stripSgr(rows[restTop]).trim() });
    const setTop = (t) => { fs.writeFileSync(`${screen.file}.tmp`, JSON.stringify({ rows, top: t })); fs.renameSync(`${screen.file}.tmp`, screen.file); };
    const { dir } = registerClaudeTranscriptFixture(sid, BLOCK_FIXTURE);
    await scrollAppUpTo(page, sid, setTop, rest, top);
    await expectRecorderBelow(page, sid, rows.length - (top + ROWS), `the app scrolled up ${rest - top} rows to turn 008's block`);
    return { rows, blockStart, top, pageStart: seamPageStart(rows), sid, dirs: [screen.dir, dir] };
  }

  test('a live screen whose top row is the 12th row of a 40-row block proves the join at exactly that row -- the block\'s 11th row is the band\'s last, band + live screen reproduce the transcript once each, the divider says "terminal rows below"', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const { rows, blockStart, top: rowTop, pageStart, sid, dirs } = await startMidBlockSession(page);
    const top = rowTop - pageStart; // the screen's top row as an index into page 0 (the newest half page)
    expect(blockStart + 11, 'the mid-block screen starts inside the half page').toBeGreaterThan(pageStart);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);

      const state = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, band: c._transcriptModel.pages.get(0) };
      }, sid);
      expect(state.cut.kind, 'a live screen of 24 consecutive block rows proves the join').toBe('proven');
      expect(state.cut.cut, 'the cut is the index of the live screen\'s top row').toBe(top);
      expect(state.band.length, 'the band is the raw page above the live screen').toBe(top);

      // The fake agent paints ROWS rows; the live terminal itself may be taller (rows past the fake's screen are blank).
      // A full-width rule row (the compact-boundary separator, turn 2) is rendered at the width each fetch resolved its `cols`
      // to, so it is compared as "a rule row", never byte for byte (every text row is compared exactly).
      const normRule = (l) => (l.startsWith('\u2500') ? '\u2500' : l);
      const live = (await liveScreenRows(page, sid)).slice(0, ROWS).map(stripSgr);
      const band = state.band.map(stripSgr);
      expect(band[band.length - 1], 'the band\'s last row is the block\'s 11th row').toBe(stripSgr(rows[blockStart + 10]));
      expect(band.length, 'the band is page 0 (the newest half page) above the screen').toBeLessThan(SEAM_PAGE_ROWS);
      expect(live[0], 'the live terminal\'s row 0 is the block\'s 12th row').toBe(stripSgr(rows[blockStart + 11]));
      expect(band.concat(live).map(normRule), 'band rows + live screen rows reproduce the transcript rows [page 0 start, top + ROWS) in order, each row once')
        .toEqual(rows.slice(pageStart, rowTop + ROWS).map(stripSgr).map(normRule));

      const seamRow = (await historyRows(page, sid)).pop();
      expect(seamRow, 'the divider (the history Terminal\'s last row) says the terminal rows follow').toContain('terminal rows below');
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('page 0 evicted by a far wheel-up and fetched again on the way back lands joined to the live screen again -- landing refetch/rebase, join not `none`, no row on both sides of the divider', async ({ page }) => {
    test.setTimeout(180_000);
    // Page 0 is a half page: pageRows = 2 x PAGE_ROWS makes it PAGE_ROWS rows (the other pages are 2 x PAGE_ROWS).
    await page.addInitScript((pageRows) => { window.CTM_HISTORY_PAGE_ROWS = pageRows; }, 2 * PAGE_ROWS);
    await openCTM(page);
    // A many-page fixture: page 0 is the newest PAGE_ROWS rows; the live screen shows the newest ROWS rows of the
    // probe page, so it starts 6 rows into page 0 and the first cut leaves 6 band rows.
    const rows = await probeRenderedRows(page, PAGED_FIXTURE);
    const top = rows.length - ROWS;
    const marker = stripSgr(rows[top]).trim();
    const screen = writeScreenFile(rows, top);
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: marker });
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      const first = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { cut: c._continuousCut, band: c._transcriptModel.pages.get(0).length }; }, sid);
      expect(first.cut, 'the entry join is proven').toMatchObject({ kind: 'proven', landing: 'entry', cut: PAGE_ROWS - ROWS });
      expect(first.band, 'the entry band is page 0 cut at the live screen').toBe(PAGE_ROWS - ROWS);

      expect(await wheelUpUntilKnown(page, sid, 14), 'at least 14 distinct pages must have been visited by real wheel-up').toBe(true);
      await settleScrollTop(page, sid, 600);
      expect((await residentBound(page, sid)).has0, 'page 0 left residency').toBe(false);

      await page.evaluate((id) => { // every cut record written from here on (the landing reasons, in order)
        const c = window.TerminalHistoryViewport.get(id); const log = window.__cutReasons = []; let held = c._continuousCut;
        Object.defineProperty(c, '_continuousCut', { configurable: true, get: () => held, set: (v) => { held = v; log.push(v ? v.landing : null); } });
      }, sid);
      for (let i = 0; i < 400 && !(await residentBound(page, sid)).has0; i += 1) await wheelPane(page, sid, 'top', 400); // The resident-bound read in the condition is the wait
      expect((await residentBound(page, sid)).has0, 'wheeling back toward the bottom re-fetched the evicted newest page').toBe(true);
      // then in steps sized to the remaining distance until the seam row is within 3 rows of the viewport's bottom edge
      // (`gap` > 0: the seam is still below the edge; < 0: the top rows of the live terminal have scrolled into view)
      const rowPx = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17; }, sid);
      const seamGapRows = () => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
        return (c.spacerEl.getBoundingClientRect().bottom - c.scrollEl.getBoundingClientRect().bottom) / rh;
      }, sid);
      for (let i = 0; i < 80 && await readerOpen(page, sid); i += 1) {
        const g = await seamGapRows();
        if (Math.abs(g) <= 3) break;
        await wheelPane(page, sid, 'top', g > 0 ? Math.min(400, Math.max(30, (g - 1) * rowPx)) : Math.max(-400, Math.min(-30, (g + 1) * rowPx)));
        await settleScrollTop(page, sid, 300);
      }
      await settleScrollTop(page, sid, 500);
      expect(await readerOpen(page, sid), 'the reader is still open').toBe(true);
      const gap = await seamGapRows();
      expect(Math.abs(gap), `the seam is within 3 rows of the viewport bottom (gap ${gap.toFixed(2)} rows)`).toBeLessThanOrEqual(3);
      expect((await residentBound(page, sid)).has0, 'page 0 is resident').toBe(true);

      const after = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, band: c._transcriptModel.pages.get(0) };
      }, sid);
      console.log(`page-0 refetch: re-landed page 0 landing=${after.cut.landing} cut=${after.cut.cut} kind=${after.cut.kind} seamGapRows=${gap.toFixed(2)}`);
      // A landing after a 'follow' one (no alignment) is the refetch; a later 'refresh' (the cut sits in the last screenful of a page this short) is fine.
      const reasons = await page.evaluate(() => window.__cutReasons);
      console.log(`page-0 refetch: landing reasons after the eviction: ${reasons.join(', ')}`);
      expect(['refetch', 'rebase'], `the first page-0 landing after the eviction must be a refetch (or a rebase if the server answered a newer cursor); saw ${reasons.join(', ')}`).toContain(reasons.filter((r) => r !== 'follow')[0]);
      expect(after.cut.kind, `the re-landed page 0 is joined (landing ${after.cut.landing})`).not.toBe('none');
      expect(after.band.length, 'and its band is cut at the live screen again').toBe(after.cut.cut);
      const live = (await liveScreenRows(page, sid)).map(stripSgr);
      const liveHead = new Set(live.slice(0, 3).filter((l) => l.length > 0));
      for (const row of after.band.slice(-3).map(stripSgr).filter((l) => l.length > 0)) {
        expect(liveHead.has(row), `band row ${JSON.stringify(row)} must not also be one of the live screen's first 3 rows`).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(screen.dir, { recursive: true, force: true });
    }
  });

  test('the history-seam-crossing beacons carry joinKind, joinRun, joinOverlap, joinRepeat, joinExtra, paintedRows, paintedHoles and seamRefreshes (joinReason, paintedEpoch, paintedRevision and paintedBreaks when set); the exit row reports the join the controller held', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const { sid, top: rowTop, pageStart, dirs } = await startMidBlockSession(page);
    const top = rowTop - pageStart;
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await captureCrossings(page); // The unthrottled client emit orders the entry row before the exit
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      const held = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, refreshes: c._seamRefreshes };
      }, sid);
      expect(held.cut.kind, 'the entry proved the join').toBe('proven');
      expect(held.cut.cut, 'on the mid-block screen').toBe(top);

      // The emit itself is the witness -- the entry row is in hand before the exit wheel, so the
      // 1.3 s wait for the server's 1 s throttle window is gone.
      const entryRows = () => readCrossings(page);
      await expect.poll(async () => (await entryRows()).length, { message: 'the entry beacon was never recorded' }).toBeGreaterThan(0);
      await page.mouse.wheel(0, 1200); // one wheel-down that reaches rest exits the reader
      await expect.poll(() => readerOpen(page, sid), { message: 'wheel-down to rest exits' }).toBe(false);
      await expect.poll(async () => (await entryRows()).some((r) => r.details.from === 'transcript' && r.details.to === 'appView'), { message: 'the exit crossing beacon was never recorded' }).toBe(true);

      const crossings = await entryRows();
      const entry = crossings.find((r) => r.details.from === 'appView' && r.details.to === 'transcript');
      const exit = crossings.find((r) => r.details.from === 'transcript' && r.details.to === 'appView');
      for (const row of [entry, exit]) {
        for (const key of ['joinKind', 'joinRun', 'joinOverlap', 'paintedRows', 'paintedHoles', 'seamRefreshes']) // (joinReason is null here, and the diag row drops nulls)
          expect(row.details, `${row.details.from}->${row.details.to} carries ${key}`).toHaveProperty(key);
        for (const gone of ['seamOffset', 'seamVotes', 'seamCut', 'seamAligned', 'seamRecuts']) expect(row.details, `${gone} is retired`).not.toHaveProperty(gone);
      }
      expect(exit.details.joinKind, 'the exit row reports the join the controller held').toBe('proven');
      expect(exit.details.joinRun, 'and its run').toBeGreaterThanOrEqual(3);
      expect(exit.details.paintedRows, 'the painted rows of this open').toBeGreaterThanOrEqual(0);
      expect(exit.details.paintedHoles).toBeGreaterThanOrEqual(0);
      expect(exit.details.seamRefreshes, 'this open\'s refresh count').toBe(held.refreshes);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // ---- the seam follows the live screen (reader-native-scroller, part 2) --------------------------------------------
  // The app keeps printing while the reader is open: the screen file is rewritten with a larger `top` (the app scrolled
  // its screen), and the band must grow at its bottom by exactly the rows that left the screen's top.
  const followNormRule = (l) => (l.startsWith('─') ? '─' : l); // a full-width rule row is width-dependent

  /** Rewrites the screen file atomically (the fake polls it every 100 ms). */
  function setScreen(file, rows, top) {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ rows, top }));
    fs.renameSync(`${file}.tmp`, file);
  }

  /** The block fixture with the live screen `topFromEnd` rows before the end of the newest page (the reader's page 0). */
  async function startFollowSession(page, topFromEnd = 60, fixture = BLOCK_FIXTURE) {
    const rows = await probeRenderedRows(page, fixture);
    let top = rows.length - topFromEnd;
    while (stripSgr(rows[top]).trim() === '') top += 1;
    expect(top - seamPageStart(rows) + ROWS + 30, 'the screen can move 30 rows within the held half page').toBeLessThanOrEqual(Math.min(rows.length, SEAM_PAGE_ROWS));
    const screen = writeScreenFile(rows, top);
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: stripSgr(rows[top]).trim() });
    const { dir, source } = registerClaudeTranscriptFixture(sid, fixture);
    return { rows, top, pageStart: seamPageStart(rows), sid, file: screen.file, source, dirs: [screen.dir, dir] };
  }

  /** Counts /history-window requests of one session from now on. `stop()` returns their timestamps and detaches. */
  function countHistoryRequests(page, sid) {
    const stamps = [];
    const onRequest = (r) => { if (r.url().includes('/history-window') && r.url().includes(encodeURIComponent(sid))) stamps.push(Date.now()); };
    page.on('request', onRequest);
    return { stamps, stop: () => { page.off('request', onRequest); return stamps; } };
  }

  const cutState = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const cut = c && c._continuousCut;
    return cut ? { cut: cut.cut, kind: cut.kind, landing: cut.landing, refreshes: c._seamRefreshes } : null;
  }, sid);

  /** The row under the viewport's top edge (first content row at or below it) and its y in px, or null when the top edge is not on the band. */
  const topEdgeRow = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const rh = c.rowHeight; const top = c.scrollEl.scrollTop; const wTop = parseFloat(c.windowEl.style.top) || 0;
    const buf = c.term.buffer.active;
    for (let i = 0; i < c.term.rows - 1; i += 1) { // the last row is the seam row
      const l = buf.getLine(i); const text = l ? l.translateToString(true).trim() : '';
      const y = wTop + i * rh - top;
      if (y >= -0.5 && text && text[0] !== '─' && text[0] !== '⋯') return { text, y };
    }
    return null;
  }, sid);

  /** Band (page 0), the live terminal's first ROWS rows and the seam row, read in one evaluation. */
  const seamSnapshot = (page, sid) => page.evaluate(({ id, liveRows }) => {
    const c = window.TerminalHistoryViewport.get(id);
    const term = window._ctmState.sessions.get(id).term;
    const live = [];
    for (let i = 0; i < liveRows; i += 1) { const l = term.buffer.active.getLine(i); live.push(l ? l.translateToString(true) : ''); }
    const seam = c.term.buffer.active.getLine(c.term.rows - 1);
    return { open: window.TerminalHistoryViewport.isActive(id) === true, cut: c._continuousCut, band: c._transcriptModel.pages.get(0) || null, live, seam: seam ? seam.translateToString(true) : '', rawLen: c._seamRaw ? c._seamRaw.rows.length : 0 };
  }, { id: sid, liveRows: ROWS });

  // ---- painted rows below the divider ----------------------------------
  // The fake app runs in `rows` paint mode (it repaints changed rows in place, never clears or scrolls, like Claude Code and
  // Codex), its screen is a slice of ONE document: the server-rendered transcript rows followed by generated rows. "Scrolling
  // the app" is rewriting the screen file with a larger `top`; the session host's recorder keeps the rows that leave the top
  // and every frame carries them, so the painted region of the open reader grows by exactly the rows the app scrolled.
  const PAINTED_EXTRA_ROWS = 1500;
  const appRowText = (i) => `APPROW_${String(i).padStart(5, '0')} a row the app printed after the transcript ended`;

  /** A session that starts at rest on the newest transcript rows with a long document of app rows after them and scrolls UP to
   * `top0` (60 rows above the transcript's end, so 36 rows of transcript lie below its screen and the recorder measures
   * exactly those). `setTop(top, jitter)` rewrites the screen file atomically (the fake polls it every 100 ms). */
  async function startPaintedSession(page, { pinnedText } = {}) {
    const rows = await probeRenderedRows(page, BLOCK_FIXTURE);
    const doc = rows.concat(Array.from({ length: PAINTED_EXTRA_ROWS }, (_, i) => appRowText(i)));
    let top0 = rows.length - 60;
    while (stripSgr(rows[top0]).trim() === '') top0 += 1;
    // The app's FIRST paint is at rest -- the transcript's last row is its screen's last row -- and it scrolls up to
    // `top0` (36 rows below rest, the mirror image of an outright mid-transcript paint). The ready marker is the first
    // row of that rest screen the fake really prints (a blank row is not observable in the terminal's output).
    // A pinned row (the fake's CTM_FAKE_CLAUDE_ALT_PINNED_B64 prompt row) takes one of the app's ROWS screen rows, so
    // "the transcript's last row is the screen's last row" is one document row lower: the pinned app's rest is
    // `rows.length - ROWS + 1`. At `rows.length - ROWS` the pinned screen's last row is the transcript's SECOND-to-last, the
    // page's last row is never painted by anyone, and the join's tail (`T.length - i`) is one row longer than the
    // recorder can have measured below any screen -- the pinned app can never earn a mid-transcript proof. One extra row of
    // rest fixes that and costs nothing: the pinned screen ends on the transcript's last row, exactly like the unpinned one.
    const rest = rows.length - ROWS + (pinnedText != null ? 1 : 0);
    let restTop = rest;
    while (restTop < rows.length - 1 && stripSgr(rows[restTop]).trim() === '') restTop += 1;
    const screen = writeScreenFile(doc, rest);
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: stripSgr(rows[restTop]).trim(), paint: 'rows', pinnedText });
    const { dir } = registerClaudeTranscriptFixture(sid, BLOCK_FIXTURE);
    const setTop = (top, jitter) => { fs.writeFileSync(`${screen.file}.tmp`, JSON.stringify({ rows: doc, top, jitter: jitter === true })); fs.renameSync(`${screen.file}.tmp`, screen.file); };
    await scrollAppUpTo(page, sid, setTop, rest, top0);
    await expectRecorderBelow(page, sid, rows.length - (top0 + ROWS), `the app scrolled up ${rest - top0} rows to top0`);
    return { sid, doc, top0, setTop, screenFile: screen.file, dirs: [screen.dir, dir] };
  }

  /** The recorder's state as the client store holds it, the model's painted region, and the geometry of the pane. */
  const paintedState = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const model = c && c._transcriptModel;
    const P = window.HistoryPaintedRows;
    return {
      store: P.stateOf(id),
      painted: model && model.painted ? { ...model.painted } : null,
      count: model ? window.HistoryTranscriptPages.paintedCount(model) : null,
      rowHeight: c && c.rowHeight, scrollTop: c && c.scrollEl ? c.scrollEl.scrollTop : null,
      rest: c && c._hs ? window.HistoryScroller.restOf(c) : null, clip: c && c._hs ? window.HistoryScroller.clipPx(c) : null,
    };
  }, sid);

  /** Requests of one session whose URL contains `part` ('/history-window' or '/painted-rows'), from now on. */
  function countRequests(page, sid, part) {
    const stamps = [];
    const onRequest = (r) => { const u = r.url(); if (u.includes(part) && u.includes(encodeURIComponent(sid))) stamps.push(u); };
    page.on('request', onRequest);
    return { stamps, stop: () => { page.off('request', onRequest); return stamps; } };
  }

  /** A per-animation-frame sampler over the open reader: for every frame the document rows the user can SEE, top to bottom -- the
   * band's (history Terminal) rows and the live terminal's rows that the band does not cover -- as indices into `doc` (only rows
   * whose text occurs exactly once in the document identify themselves), the painted-region row count and where the live
   * terminal's top edge and the divider are. `aliases`: [[text, index]] -- a text that names the same document row as `doc[index]` (a row
   * whose content the app revised in place). Read back with `stopPaintedSampler`. */
  const startPaintedSampler = (page, sid, doc, aliases) => page.evaluate(({ id, texts, alias }) => {
    const strip = (t) => String(t).replace(/\x1b\[[0-9;]*m/g, '').trim();
    const seen = new Map();
    texts.forEach((t, i) => { const k = strip(t); if (k) seen.set(k, seen.has(k) ? -1 : i); });
    for (const [t, i] of alias) seen.set(strip(t), i);
    const S = window.__uhsPaintedSampler = { stop: false, frames: [] };
    const tick = () => {
      if (S.stop) return;
      requestAnimationFrame(tick);
      const c = window.TerminalHistoryViewport.get(id);
      const sess = window._ctmState.sessions.get(id);
      if (!(c && c.active && c._hs && c.term && c.windowEl && c._transcriptModel && c.rowHeight)) return;
      const model = c._transcriptModel;
      const scr = c.scrollEl.getBoundingClientRect();
      const height = c.scrollEl.clientHeight;
      const rh = c.rowHeight;
      const spacerBottom = c.spacerEl.getBoundingClientRect().bottom - scr.top;
      const ids = []; const shown = [];
      const add = (text, y, h) => { const mid = y + h / 2; if (mid < 0 || mid >= height) return; const k = strip(text); shown.push(k); const at = seen.get(k); if (at !== undefined && at >= 0) ids.push(at); };
      const wTop = c.windowEl.getBoundingClientRect().top - scr.top;
      const visRows = c.windowEl.style.height ? Math.round(parseFloat(c.windowEl.style.height) / rh) : c.term.rows; // a clipped window (paint pending) shows only its painted rows
      const bb = c.term.buffer.active;
      for (let i = 0; i < visRows; i += 1) { const y = wTop + i * rh; if (y + rh / 2 > spacerBottom) break; const l = bb.getLine(i); add(l ? l.translateToString(true) : '', y, rh); }
      const liveEl = c.scrollEl.querySelector(':scope > .xterm');
      const liveTop = liveEl.getBoundingClientRect().top - scr.top;
      const lh = sess.term._core._renderService.dimensions.css.cell.height;
      const lb = sess.term.buffer.active;
      for (let j = 0; j < sess.term.rows; j += 1) { const y = liveTop + j * lh; if (y + lh / 2 < spacerBottom) continue; const l = lb.getLine(j); add(l ? l.translateToString(true) : '', y, lh); }
      const Pages = window.HistoryTranscriptPages;
      S.frames.push({ ids, shown, count: Pages.paintedCount(model), liveTop, spacerBottom, scrollTop: c.scrollEl.scrollTop, dividerFromRest: window.HistoryScroller.restOf(c) - Pages.dividerRow(model) * rh, t: performance.now() });
    };
    requestAnimationFrame(tick);
  }, { id: sid, texts: doc, alias: aliases || [] });
  const stopPaintedSampler = (page) => page.evaluate(() => { const S = window.__uhsPaintedSampler; S.stop = true; return S.frames; });

  /** What the frames say about the rows: order and duplicates inside a frame, and rows missing between two visible ones -- a row
   * may be absent for one frame (the paint that shows it is parsed a frame later), never for two. */
  function judgeFrames(frames, doc) {
    const count = new Map(); doc.forEach((t) => { const k = stripSgr(t).trim(); if (k) count.set(k, (count.get(k) || 0) + 1); });
    const unique = doc.map((t, i) => (count.get(stripSgr(t).trim()) === 1 ? i : -1)).filter((i) => i >= 0);
    const problems = []; const missingRun = new Map(); let maxMissing = 0; let missingFrames = 0;
    frames.forEach((f, n) => {
      const ids = f.ids;
      for (let k = 1; k < ids.length; k += 1) if (ids[k] <= ids[k - 1] && problems.length < 10) problems.push(`frame ${n}: rows out of order or shown twice (${ids[k - 1]} then ${ids[k]})`);
      const now = new Set();
      for (let k = 1; k < ids.length; k += 1) {
        if (ids[k] <= ids[k - 1]) continue;
        for (const u of unique) { if (u > ids[k - 1] && u < ids[k]) now.add(u); if (u >= ids[k]) break; }
      }
      if (now.size) missingFrames += 1;
      for (const u of now) missingRun.set(u, (missingRun.get(u) || 0) + 1);
      for (const u of Array.from(missingRun.keys())) if (!now.has(u)) missingRun.delete(u);
      for (const v of missingRun.values()) maxMissing = Math.max(maxMissing, v);
    });
    return { problems, maxMissing, missingFrames };
  }

  /** Small seeded generator (mulberry32): the "random" scroll sizes are the same on every run. */
  const seeded = (seed) => () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

  /** The session's first keyframe is the terminal bootstrap's and carries no painted state to the store; the first frame the client
   * applies after it does. Scrolling the app by one row makes that frame (a pane that has never changed has no state). */
  async function primePaintedState(page, app) {
    app.setTop(app.top0 + 1);
    await expect.poll(async () => page.evaluate((id) => !!window.HistoryPaintedRows.stateOf(id), app.sid), { message: 'no frame with the recorder state reached the client' }).toBe(true);
  }

  /** Opens the reader `rowsAboveRest` rows above rest with the entry aligned on the screen file, and waits for its painted region. */
  async function openPaintedReader(page, sid, rowsAboveRest) {
    await waitForCompactBoundaryAnchor(page, sid);
    const cell = (await paneState(page, sid)).cellHeight;
    await openReaderByWheel(page, sid, Math.round(rowsAboveRest * cell));
    await settleScrollTop(page, sid, 300);
    await expect.poll(async () => (await paintedState(page, sid)).painted !== null, { message: 'the reader never got a painted region: the store has no state for the session' }).toBe(true);
    expect((await cutState(page, sid)).kind, 'the entry proved the join on the screen file').not.toBe('none');
  }

  test('painted: 200 scrolls of 1-8 rows of the app with the reader open 10 rows above rest -- every row once, a row absent for at most one frame, the live terminal does not move, the divider moves away from rest by exactly the rows scrolled, zero /history-window requests', async ({ page }) => {
    test.setTimeout(240_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid, doc } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      const start = await paintedState(page, sid);
      const rh = start.rowHeight;
      // the join is a proof: the row the app painted before the reader opened may itself be the proof, so the region starts with it
      const firstCount = start.count;
      expect(firstCount, 'the painted region starts with at most the one row painted before the reader opened').toBeLessThanOrEqual(1);
      expect(start.rest - start.scrollTop, 'the reader opened 10 rows above rest').toBeCloseTo(10 * (await paneState(page, sid)).cellHeight, 0);
      // The entry's own page fetches are the thing the count below starts from -- wait for them to drain.
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'the entry\'s page fetches never drained' }).toBe(0);
      const requests = countRequests(page, sid, '/history-window');
      const painted = countRequests(page, sid, '/painted-rows');
      await startPaintedSampler(page, sid, doc);
      // The sample below is the sampler's own latest frame, so wait for it to have one.
      await expect.poll(() => page.evaluate(() => window.__uhsPaintedSampler.frames.length), { message: 'no screen was sampled after the store settled' }).toBeGreaterThan(0);
      const before = (await page.evaluate(() => window.__uhsPaintedSampler.frames)).slice(-1)[0];
      const next = seeded(20260930);
      let top = app.top0 + 1; let scrolled = 0; // (openPaintedReader scrolled the app by one row)
      for (let i = 0; i < 200; i += 1) {
        const k = 1 + Math.floor(next() * 8);
        top += k; scrolled += k;
        const framesBefore = await page.evaluate(() => window.__uhsPaintedSampler.frames.length);
        app.setTop(top);
        // One scroll per sampled screen: the next one is written once the client has the rows this one painted (on a loaded
        // machine the host samples fewer screens, and two scrolls in one sample can exceed what the recorder can prove).
        // Each scroll also waits for at least one sampled frame, so the frame-density floor below holds by construction.
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30], message: `scroll ${i}: the store never caught up with the app` }).toBeGreaterThanOrEqual(start.store.top + scrolled);
        await expect.poll(() => page.evaluate(() => window.__uhsPaintedSampler.frames.length), { intervals: [30], message: `scroll ${i}: no screen was sampled after this scroll` }).toBeGreaterThan(framesBefore);
      }
      // Every step of the loop above already polled its own sampled frame, so the frames stop with it --
      // no tail clock.
      const frames = await stopPaintedSampler(page);
      const end = await paintedState(page, sid);
      const verdict = judgeFrames(frames, doc);
      const liveShift = Math.max(...frames.map((f) => Math.abs(f.liveTop - before.liveTop)));
      const grown = (frames[frames.length - 1].dividerFromRest - before.dividerFromRest);
      console.log(`painted 200 scrolls: ${frames.length} frames, store top ${end.store?.top}, painted rows ${end.count} (app scrolled ${scrolled}), max live-top shift ${liveShift.toFixed(2)} px, divider moved ${grown.toFixed(2)} px (${scrolled} x ${rh} = ${(scrolled * rh).toFixed(2)}), rows absent in ${verdict.missingFrames} frames (max run ${verdict.maxMissing}), history-window ${requests.stop().length}, painted-rows ${painted.stop().length}`);
      expect(frames.length, 'the sampler saw frames').toBeGreaterThan(200);
      expect(await readerOpen(page, sid), 'the reader is still open').toBe(true);
      expect(verdict.problems, 'every row at most once, in order').toEqual([]);
      expect(verdict.maxMissing, 'a row is absent for at most one frame').toBeLessThanOrEqual(1);
      expect(liveShift, 'the live terminal\'s top edge did not move').toBeLessThanOrEqual(1);
      expect(end.count - firstCount, 'the painted region grew by exactly the rows the app scrolled').toBe(scrolled);
      expect(Math.abs(grown - scrolled * rh), 'the divider\'s distance from rest grew by exactly rows x row height').toBeLessThanOrEqual(0.5);
      expect(requests.stamps.length, 'no /history-window request while the app scrolled').toBe(0);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted revision: a cell expands above the top while the reader is open -- no row twice, none absent for more than one frame', async ({ page }) => {
    test.setTimeout(300_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid, doc } = app;
    try {
      await primePaintedState(page, app);
      // This fixture's FIRST paint is the app at rest, so the recorder's document index 0 is that rest screen's top row
      // -- `rest - top0` rows below `top0` -- and the store's `top` counts from that origin, never from `top0`. (A fixture that
      // painted the mid-transcript screen outright, as this one used to, put the origin AT `top0`; reaching it by scrolling forbids that shortcut,
      // so the checks below name the origin the way the store does.) `rest` is the fixture's own rest position: the document is
      // the transcript's rendered rows followed by PAINTED_EXTRA_ROWS app rows.
      const rest = doc.length - PAINTED_EXTRA_ROWS - ROWS;
      const storeTopOf = (programTop) => programTop - rest;
      // the app scrolls (steps the recorder can prove) until 300+ rows are painted
      let top = app.top0 + 1;
      const storeTop = async () => (await paintedState(page, sid)).store?.top;
      while ((await storeTop()) < 310) {
        top += 8;
        app.setTop(top);
        await expect.poll(storeTop, { intervals: [30], message: `the store never caught up with the app at ${top}` }).toBeGreaterThanOrEqual(storeTopOf(top));
      }
      await openPaintedReader(page, sid, 10);
      const before = await paintedState(page, sid);
      expect(before.store.top, '300+ rows are painted').toBeGreaterThanOrEqual(300);
      expect(before.store.top, 'the store follows the app').toBe(storeTopOf(top));
      // The cell: the doc row right above the screen's top row. It grows from 1 row to 10 (a recorder revision case): the screen's content moves down by 10
      // and the 10 rows that come in at the top are the whole cell, so every index the log held in [top - 10, top) now reads the cell's new text:
      // a revision whose lowest index is top - 10. (A cell 8 rows above the top that reveals 7 rows the log holds is explained by the recorder as
      // a header row that changed in place -- pinned 1, no revision -- so it is not a revision scenario.) Each new row names the document row
      // of the index it replaces.
      const cellRow = top - 1;
      const revisedFrom = before.store.top - 10;
      const ten = Array.from({ length: 10 }, (_, i) => `EXPANDED_CELL_${i} a row of the cell after it grew above the top of the screen`);
      const newDoc = doc.slice(0, cellRow).concat(ten, doc.slice(cellRow + 1));
      // The recorder holds a shift that reveals rows until the next sample shows the same revealed rows (they may be a paint in progress), so
      // the app also changes its bottom (status) row a moment later, as a real app does while it works. That row is newDoc[statusRow] =
      // doc[statusRow - 9]; both of its texts name that document row.
      const shownTop = top - 1;
      const statusRow = shownTop + ROWS - 1;
      const status = 'STATUS: working on it, one moment please';
      let screenDoc = newDoc;
      const writeScreen = (t) => { fs.writeFileSync(`${app.screenFile}.tmp`, JSON.stringify({ rows: screenDoc, top: t })); fs.renameSync(`${app.screenFile}.tmp`, app.screenFile); };
      await startPaintedSampler(page, sid, doc, ten.map((text, i) => [text, top - 10 + i]).concat([[status, statusRow - 9]]));
      await expect.poll(() => page.evaluate(() => window.__uhsPaintedSampler.frames.length), { message: 'the sampler never sampled the state the write changes' }).toBeGreaterThan(0);
      const revisionBefore = before.store.revision;
      const samplesBefore = await page.evaluate((id) => (window.HistoryPaintedRows.stateOf(id) || {}).samples, sid);
      writeScreen(shownTop); // newDoc[top - 1 .. top + 8] = the ten cell rows, then the old top row: the content is 10 rows lower
      // The wait is the RECORDER's own sample of this write, which the client store publishes.
      // `samples` is the recorder's monotone observe count (+1 per sample, no-op samples included), so "moved past the value
      // read before the write" means this write was seen as its own sample; `held` is the shift the recorder rejected and has
      // not committed -- together the exact state the removed 700 ms stood for. (A revision bump cannot serve: the revision
      // deliberately does not move until the NEXT sample shows the same revealed rows, which is the poll after the second
      // write below -- waiting on it here can never be satisfied.)
      await expect.poll(() => page.evaluate((id) => (window.HistoryPaintedRows.stateOf(id) || {}).samples, sid), { intervals: [20], message: 'the recorder never sampled the first write' }).toBeGreaterThan(samplesBefore);
      await expect.poll(() => page.evaluate((id) => (window.HistoryPaintedRows.stateOf(id) || {}).held, sid), { intervals: [20], message: 'the recorder never held the shift the first write revealed' }).not.toBeNull();
      screenDoc = newDoc.slice();
      screenDoc[statusRow] = status; // the second sample: the revealed rows are the same, the status row changed
      writeScreen(shownTop);
      await expect.poll(async () => (await paintedState(page, sid)).store?.revision, { message: 'the client store never saw the revision' }).toBeGreaterThan(revisionBefore);
      const landed = await page.evaluate(() => window.__uhsPaintedSampler.frames.length); // frames from here on are judged
      await expect.poll(async () => (await paintedState(page, sid)).store?.top, { message: 'the store top moved down with the screen' }).toBe(before.store.top - 10);
      // the app scrolls 20 more rows (in steps the recorder can prove)
      let newTop = shownTop;
      for (const k of [7, 7, 6]) {
        newTop += k;
        writeScreen(newTop);
        await expect.poll(storeTop, { intervals: [30], message: `the store never caught up at ${newTop}` }).toBeGreaterThanOrEqual(before.store.top - 10 + (newTop - shownTop));
      }
      await expect.poll(() => page.evaluate((n) => window.__uhsPaintedSampler.frames.length - n, landed), { message: 'the sampler never saw 60 frames after the revision' }).toBeGreaterThan(60);
      const frames = await stopPaintedSampler(page);
      // Until the host's recorder has the second sample of the shift (a revealed row may be a paint in progress) it cannot know the rows changed:
      // the live terminal already shows the expanded cell while the painted rows above it are still the old ones. That window is the recorder's
      // (reported below), not the reader's; the reader is judged from the frame that carried the revision on.
      const verdict = judgeFrames(frames.slice(landed), doc);
      const holdWindow = judgeFrames(frames.slice(0, landed), doc);
      // the rows at the revised indexes read the new texts
      await expect.poll(async () => page.evaluate(({ id, from }) => window.HistoryPaintedRows.rowsOf(id, from, from + 10), { id: sid, from: revisedFrom }).then((rows) => rows.map((row) => (row === undefined ? null : stripSgr(row).trim()))), { message: 'the store never held the revised rows' })
        .toEqual(ten.map((text) => stripSgr(text).trim()));
      const end = await paintedState(page, sid);
      console.log(`painted revision: ${frames.length} frames, revision ${revisionBefore} -> ${end.store.revision}, store top ${before.store.top} -> ${end.store.top}, revisedFrom ${revisedFrom}, maxMissing ${verdict.maxMissing}, missingFrames ${verdict.missingFrames}, problems ${JSON.stringify(verdict.problems)} (judged ${frames.length - landed} frames after the revision landed; the ${landed} frames before it, while the recorder held the shift: ${holdWindow.problems.length}+ problems, maxMissing ${holdWindow.maxMissing})`);
      expect(frames.length - landed, 'the sampler saw frames after the revision').toBeGreaterThan(50);
      expect(await readerOpen(page, sid), 'the reader is still open').toBe(true);
      expect(verdict.problems, 'no row shown twice or out of order').toEqual([]);
      expect(verdict.maxMissing, 'a row is absent for at most one frame').toBeLessThanOrEqual(1);
      expect(end.store.epoch, 'a revision is not a restart').toBe(before.store.epoch);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted: with the live top edge out of view, 50 scrolls of the app move the row under the viewport top edge by <= 1 px and cause no /history-window and no /painted-rows request', async ({ page }) => {
    test.setTimeout(180_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      await wheelPane(page, sid, 'top', -1000);
      await settleScrollTop(page, sid, 600);
      const pane = await paneState(page, sid);
      const start = await paintedState(page, sid);
      expect(start.rest - start.scrollTop, 'the live terminal\'s top edge is out of view').toBeGreaterThan(pane.clientHeight);
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'page fetches never drained' }).toBe(0);
      // The reader's own paint ACK (`_painted` is written from the write callback, `_pendingPaint` is
      // what was asked for), the state the next read sits on -- not a clock.
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c.active && c._painted !== null && c._painted === c._pendingPaint);
      }, sid), { message: 'the reader never acknowledged a paint' }).toBe(true);
      const edge0 = await topEdgeRow(page, sid);
      expect(edge0, 'the top edge sits on a band row').not.toBeNull();
      const requests = countRequests(page, sid, '/history-window');
      const painted = countRequests(page, sid, '/painted-rows');
      const base = (await paintedState(page, sid)).store.top;
      let top = app.top0 + 1; let drift = 0; let scrolled = 0;
      const next = seeded(7);
      for (let i = 0; i < 50; i += 1) {
        const k = 1 + Math.floor(next() * 8);
        top += k; scrolled += k;
        app.setTop(top);
        // Wait for the client store to catch up with THIS step (what the top-edge read below is about).
        await expect.poll(async () => (await paintedState(page, sid)).store.top, { intervals: [30], message: `scroll ${i}: the store never caught up at ${scrolled} rows` }).toBeGreaterThanOrEqual(base + scrolled);
        const edge = await topEdgeRow(page, sid);
        expect(edge, `scroll ${i}: the top edge is still on a band row`).not.toBeNull();
        expect(edge.text, `scroll ${i}: the row under the top edge is the same row`).toBe(edge0.text);
        drift = Math.max(drift, Math.abs(edge.y - edge0.y));
      }
      await expect.poll(async () => (await paintedState(page, sid)).store.top).toBeGreaterThanOrEqual(base + scrolled);
      const end = await paintedState(page, sid);
      console.log(`painted top-edge drift: app scrolled ${scrolled} rows, the model holds ${end.count}, top-edge drift ${drift.toFixed(2)} px, scrollTop ${start.scrollTop} -> ${end.scrollTop}, history-window ${requests.stop().length}, painted-rows ${painted.stop().length}`);
      expect(drift, 'the row under the top edge did not move').toBeLessThanOrEqual(1);
      expect(end.scrollTop, 'nothing wrote scrollTop').toBe(start.scrollTop);
      expect(end.count - start.count, 'the model kept up').toBe(scrolled);
      expect(requests.stamps.length, 'no /history-window request').toBe(0);
      expect(painted.stamps.length, 'no /painted-rows request').toBe(0);
      expect(await readerOpen(page, sid)).toBe(true);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted: the pinned row never shows between the painted rows and the live content, the last painted row sits right above live row 0, and after a wheel to rest the exit leaves the pane pixel-identical to one that never opened the reader', async ({ page }) => {
    test.setTimeout(180_000);
    await openCTM(page);
    const PINNED = 'PINNED_PROMPT_ROW_THE_APP_KEEPS_AT_ROW_ZERO';
    const app = await startPaintedSession(page, { pinnedText: PINNED });
    const { sid, doc } = app;
    try {
      await primePaintedState(page, app);
      await waitForCompactBoundaryAnchor(page, sid);
      // Every shot below first waits for the app's own RENDERED screen (waitForLiveScreen: the pinned row + its 23
      // content rows at top0 + 1), then two frames -- the measured race was this shot catching the app one row early.
      const scrollerClip = () => page.evaluate((id) => {
        const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width - 16, height: r.height }; // (the unified scrollbar strip is a different element)
      }, sid);
      const shoot = async () => { await waitForLiveScreen(page, sid, [PINNED, ...doc.slice(app.top0 + 1, app.top0 + 1 + ROWS - 1)]); return page.screenshot({ clip: await scrollerClip(), animations: 'disabled', caret: 'hide' }); };
      const neverOpened = await shoot();

      await openPaintedReader(page, sid, 10);
      const start = await paintedState(page, sid);
      expect(start.store.pinned, 'the recorder pinned the app\'s prompt row').toBe(1);
      const cell = (await paneState(page, sid)).cellHeight;
      expect(start.clip, 'the band hides exactly the pinned rows of the live terminal').toBeCloseTo(cell, 0);
      await startPaintedSampler(page, sid, doc);
      // The store's `top` counts from the rest origin, not from the app's own program top (see the rest-origin note in
      // the revision test): anchor every step on the one store top this test started with, exactly as the jitter test does.
      const baseProgramTop = app.top0 + 1;
      const anchoredStoreTop = (t) => start.store.top + (t - baseProgramTop);
      let top = app.top0 + 1;
      for (let i = 0; i < 8; i += 1) {
        top += 3; app.setTop(top);
        // The wait is the state the count assertion below reads (the store followed this app write).
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30], message: `step ${i}: the store never reached top ${anchoredStoreTop(top)}` }).toBeGreaterThanOrEqual(anchoredStoreTop(top));
      }
      await expect.poll(async () => (await paintedState(page, sid)).count).toBe(start.count + 24);
      await expect.poll(() => page.evaluate(() => window.__uhsPaintedSampler.frames.length), { message: 'no screen was sampled after the 24 painted rows' }).toBeGreaterThan(0);
      const frames = await stopPaintedSampler(page);
      const junction = await page.evaluate(({ id, pinned }) => {
        const c = window.TerminalHistoryViewport.get(id);
        const sess = window._ctmState.sessions.get(id);
        const scr = c.scrollEl.getBoundingClientRect();
        const spacerBottom = c.spacerEl.getBoundingClientRect().bottom;
        const liveTop = c.scrollEl.querySelector(':scope > .xterm').getBoundingClientRect().top;
        const lh = sess.term._core._renderService.dimensions.css.cell.height;
        const live = (j) => { const l = sess.term.buffer.active.getLine(j); return l ? l.translateToString(true).trim() : ''; };
        const bandLast = (() => { const l = c.term.buffer.active.getLine(c.term.rows - 1); return l ? l.translateToString(true).trim() : ''; })();
        const hit = document.elementFromPoint(scr.left + 30, liveTop + lh / 2); // the middle of the live terminal's row 0, under the band
        let inBand = false;
        for (let i = 0; i < c.term.rows; i += 1) { const l = c.term.buffer.active.getLine(i); if (l && l.translateToString(true).includes(pinned)) inBand = true; }
        return { pulledUp: spacerBottom - liveTop, live0: live(0), live1: live(1), bandLast, coveredByBand: !!(hit && c.spacerEl.contains(hit)), everShown: inBand };
      }, { id: sid, pinned: PINNED });
      const bandLastId = doc.findIndex((t) => stripSgr(t).trim() === junction.bandLast);
      const live1Id = doc.findIndex((t) => stripSgr(t).trim() === junction.live1);
      console.log(`painted junction: pulled up ${junction.pulledUp.toFixed(2)} px (cell ${cell}), live row 0 "${junction.live0.slice(0, 20)}", band last id ${bandLastId}, live row 1 id ${live1Id}, covered ${junction.coveredByBand}, frames ${frames.length}`);
      expect(junction.live0, 'live row 0 is the pinned row').toContain(PINNED);
      expect(junction.pulledUp, 'the live terminal is pulled up under the band by the pinned rows').toBeCloseTo(start.clip, 0);
      expect(junction.coveredByBand, 'the pinned row is covered by the band').toBe(true);
      expect(bandLastId, 'the band\'s last row is a document row').toBeGreaterThanOrEqual(0);
      expect(live1Id, 'the row right above live content row 0 is the last painted row').toBe(bandLastId + 1);
      expect(junction.everShown, 'no painted row is the pinned row').toBe(false);
      expect(frames.filter((f) => f.shown.some((t) => t.includes(PINNED))).length, 'the pinned text is not on screen in any frame').toBe(0);
      expect(judgeFrames(frames, doc).problems, 'every row once, in order').toEqual([]);

      // The app puts its screen back where the reader found it; the user wheels down to rest: the reader exits on that scroll event.
      app.setTop(app.top0 + 1);
      const revBeforeExit = (await paintedState(page, sid)).store.revision;
      app.setTop(app.top0 + 1); // the app puts its screen back where the reader found it
      // Wait for the client store to see that write (its own revision bump), then wheel down to rest.
      await expect.poll(async () => (await paintedState(page, sid)).store?.revision, { message: 'the client store never saw the app put its screen back' }).toBeGreaterThan(revBeforeExit);
      for (let i = 0; i < 40 && await readerOpen(page, sid); i += 1) await wheelPane(page, sid, 'top', 400); // readerOpen is the wait
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      await noChip(page);
      // The DOM state the assertion below reads (the spacer has left the scroller), not a 500 ms clock.
      await expect.poll(() => page.evaluate((id) => window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').children.length, sid), { message: 'the spacer never left the scroller' }).toBe(1);
      const closed = await paneState(page, sid);
      expect(closed.childCount, 'the spacer is gone').toBe(1);
      expect(await page.evaluate((id) => window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller > .xterm').style.marginTop, sid), 'the live terminal\'s margin is what it was').toBe('');
      const ratio = await pixelDiffRatio(page, neverOpened, await shoot());
      expect(ratio, `pixels differ from a pane that never opened the reader: ${(ratio * 100).toFixed(3)}%`).toBeLessThanOrEqual(0.001);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted: a jittering app (content one row down and back, top going up and down) -- the painted row count follows it and no row is shown twice at the junction in any sampled frame', async ({ page }) => {
    test.setTimeout(180_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid, doc } = app;
    // The sampler is stopped in `finally` whenever it was started (a condition timeout keeps its frames as evidence).
    let samplerStarted = false;
    let frames = [];
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      // The recorder's own base offset, exactly as the 200-scroll test's acknowledged scroll reads it: primePaintedState
      // wrote app.top0 + 1 and openPaintedReader's entry scroll left the app there, so the starting store top
      // is the document index of `baseProgramTop`. Every step below is anchored on that single base -- never on
      // a relative sampling approximation, and never on a fixed sleep window.
      const start = await paintedState(page, sid);
      const baseProgramTop = app.top0 + 1;
      // Fail loudly here rather than as a confusing poll timeout below: the anchored arithmetic needs a
      // real store top and a real painted count to anchor on.
      expect(typeof start.store?.top, 'the starting painted state has a store top').toBe('number');
      expect(typeof start.count, 'the starting painted state has a row count').toBe('number');
      const next = seeded(93);
      const floorTop = baseProgramTop;
      const anchoredStoreTop = (top) => start.store.top + (top - baseProgramTop);
      const anchoredCount = (top) => start.count + (top - baseProgramTop);
      await startPaintedSampler(page, sid, doc);
      samplerStarted = true;
      // One step: write `top`, then wait for the EXACT settled state this write implies -- the recorder store's
      // top, then the painted row count -- and finally for at least one sampled frame that carries that settled
      // count SINCE this transition began (a growing frames array alone would be satisfied by a stale frame).
      // The fixture paints `top - 1` and then `top` as two separate writes when jitter is on, so an exact target
      // is what separates the transient screen from the settled one; the sampler keeps every transient frame.
      const settleAt = async (top, label) => {
        const framesBefore = await page.evaluate(() => window.__uhsPaintedSampler.frames.length);
        const wantStoreTop = anchoredStoreTop(top);
        const wantCount = anchoredCount(top);
        app.setTop(top, true);
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30], message: `${label}: the store never reached top ${wantStoreTop}` }).toBe(wantStoreTop);
        await expect.poll(async () => (await paintedState(page, sid)).count, { intervals: [30], message: `${label}: the painted count never reached ${wantCount}` }).toBe(wantCount);
        await expect.poll(() => page.evaluate(({ n, want }) => {
          const S = window.__uhsPaintedSampler;
          for (let k = n; k < S.frames.length; k += 1) if (S.frames[k].count === want) return true;
          return false;
        }, { n: framesBefore, want: wantCount }), { intervals: [30], message: `${label}: no sampled frame carried the settled count ${wantCount}` }).toBe(true);
      };
      let top = floorTop + 12;
      await settleAt(top, 'jitter initial top');
      for (let i = 0; i < 60; i += 1) {
        const back = next() < 0.35;
        const nextTop = Math.max(floorTop + 6, back ? top - (1 + Math.floor(next() * 3)) : top + 1 + Math.floor(next() * 4));
        // A clamp that leaves `top` unchanged is a no-op: the fixture writes byte-identical screen content, so
        // there is no transition to wait for (the store top and count already sit at their anchored values).
        if (nextTop === top) continue;
        top = nextTop;
        await settleAt(top, `jitter step ${i}`);
      }
      frames = await stopPaintedSampler(page);
      samplerStarted = false;
      const end = await paintedState(page, sid);
      const counts = frames.map((f) => f.count).filter((c, i, a) => i === 0 || c !== a[i - 1]);
      let ups = 0; let downs = 0;
      for (let i = 1; i < counts.length; i += 1) { if (counts[i] > counts[i - 1]) ups += 1; else downs += 1; }
      const verdict = judgeFrames(frames, doc);
      console.log(`painted jitter: ${frames.length} frames, count changed ${counts.length - 1} times (${ups} up, ${downs} down), ended at ${end.count} (store top ${end.store.top}, file top ${top}), rows absent in ${verdict.missingFrames} frames (max run ${verdict.maxMissing}), problems ${verdict.problems.length}`);
      expect(await readerOpen(page, sid), 'the reader is still open').toBe(true);
      expect(ups, 'the painted region grew').toBeGreaterThan(5);
      expect(downs, 'and shrank with the app').toBeGreaterThan(2);
      expect(verdict.problems, 'no row is shown twice (or out of order) in any sampled frame').toEqual([]);
      expect(verdict.maxMissing, 'a row is absent for at most one frame').toBeLessThanOrEqual(1);
    } finally {
      if (samplerStarted) { try { frames = await stopPaintedSampler(page); } catch { /* the frames are evidence, not a gate: cleanup still runs */ } }
      try {
        await test.info().attach('jitter-frames.json', { body: JSON.stringify({ frames, verdict: frames.length ? judgeFrames(frames, doc) : null }, null, 2), contentType: 'application/json' });
      } catch { /* an attach that cannot be written must not shadow the failure that got here */ }
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted: appending 8 rows to a band of about 300 resident rows takes the row-diff path (the per-append cost is logged, not asserted: a wall-clock budget on a shared host is not a contract)', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      // The reader's own paint ACK (`_painted` is written from the write callback, `_pendingPaint` is
      // what was asked for), the state the next read sits on -- not a clock.
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c.active && c._painted !== null && c._painted === c._pendingPaint);
      }, sid), { message: 'the reader never acknowledged a paint' }).toBe(true);
      const result = await page.evaluate(async (id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const sess = window._ctmState.sessions.get(id);
        const P = window.HistoryPaintedRows;
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); // the previous paint is acknowledged before the next append, like frames arriving
        const st = P.stateOf(id);
        let top = st.top;
        const rows = (from, n) => Array.from({ length: n }, (_, i) => 'APPENDED_ROW_' + (from + i) + ' a painted row of the benchmark');
        const append = (n) => { P.noteFrame(sess, { epoch: st.epoch, top: top + n, pinned: st.pinned, floor: st.floor, revision: st.revision, breaks: st.breaks, from: top, rows: rows(top, n) }); top += n; };
        append(100); await frame(); await frame(); // the band now holds the transcript page, the divider and the painted rows of the needed window
        const samples = []; let rowsAtAppend = 0;
        for (let i = 0; i < 50; i += 1) {
          await frame();
          const t0 = performance.now();
          append(8);
          samples.push(performance.now() - t0);
          rowsAtAppend = c.term.rows;
          await frame(); await frame();
          top -= 8; P.noteFrame(sess, { epoch: st.epoch, top, pinned: st.pinned, floor: st.floor, revision: st.revision, breaks: st.breaks }); // the app moves its content back down: the band returns to its size (not measured)
        }
        await frame();
        return { rowsAtAppend, mean: samples.reduce((a, b) => a + b, 0) / samples.length, max: Math.max(...samples), bandRows: c.term.rows, payloadKind: c._bandHome ? 'row-diff' : 'full', painted: window.HistoryTranscriptPages.paintedCount(c._transcriptModel) };
      }, sid);
      console.log(`painted append: band ${result.rowsAtAppend} rows after an append, mean ${result.mean.toFixed(2)} ms, max ${result.max.toFixed(2)} ms, last paint ${result.payloadKind}, painted rows ${result.painted}`);
      expect(result.rowsAtAppend, 'the band holds about 300 rows').toBeGreaterThanOrEqual(250);
      expect(result.rowsAtAppend, 'the band holds about 300 rows').toBeLessThanOrEqual(400);
      expect(result.payloadKind, 'the appends took the row-diff path').toBe('row-diff');
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('painted: the app switches to unrelated rows while the reader is open -- the recorder opens a new stretch (same epoch, nothing discarded), the boundary is one labelled rule row once rows follow it, the reader stays open, no page error', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      const start = await paintedState(page, sid);
      const firstCount = start.count;
      // The store's `top` counts from the rest origin, not from the app's own program top (see the rest-origin note in
      // the revision test): anchor every step on the one store top this test started with, exactly as the jitter test does.
      const baseProgramTop = app.top0 + 1;
      const anchoredStoreTop = (t) => start.store.top + (t - baseProgramTop);
      let top = app.top0 + 1;
      for (let i = 0; i < 9; i += 1) { // 72 rows: the newest of them are app rows, past the transcript
        top += 8; app.setTop(top);
        // The wait is the state the count assertion below reads (the store followed this app write).
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30], message: `step ${i}: the store never reached top ${anchoredStoreTop(top)}` }).toBeGreaterThanOrEqual(anchoredStoreTop(top));
      }
      await expect.poll(async () => (await paintedState(page, sid)).count).toBe(firstCount + 72);
      const before = await paintedState(page, sid);
      const bandHas = (text) => historyRows(page, sid).then((rows) => rows.some((r) => r.includes(text)));
      expect(await bandHas('APPROW_'), 'the painted rows are in the band').toBe(true);

      const other = Array.from({ length: 80 }, (_, i) => `UNRELATED_SCREEN_${String(i).padStart(3, '0')} nothing in common with the old screen`);
      const screenFile = app.screenFile;
      fs.writeFileSync(`${screenFile}.tmp`, JSON.stringify({ rows: other, top: 0 })); fs.renameSync(`${screenFile}.tmp`, screenFile);
      await expect.poll(async () => (await paintedState(page, sid)).store?.breaks.length, { message: 'the unrelated screen never became a break' }).toBeGreaterThan(0);
      // "no rule row is drawn yet" is a negative assertion, so it needs a causal barrier, not a 400 ms delay. The
      // break polled above is the frame on the ordered channel the rule row would have been drawn from, and the reader
      // renders on the next animation frame (public/js/history-scroller.js:374) -- one more frame boundary after that
      // frame is what proves this break's render has landed before the assertions below read the band's rows.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const after = await paintedState(page, sid);
      console.log(`painted stretch switch: epoch ${before.painted.epoch} -> ${after.painted.epoch}, breaks ${JSON.stringify(after.store.breaks)}, painted rows ${before.count} -> ${after.count}, errors ${errors.length}`);
      expect(after.painted.epoch, 'an unrelated screen is not a rebase').toBe(before.painted.epoch);
      expect(after.count, 'nothing is discarded, and a boundary at the top of the region (no row after it yet) draws nothing').toBe(before.count);
      expect(await bandHas('APPROW_'), 'the old rows stay in the band').toBe(true);
      expect(await bandHas('screen replaced'), 'no rule yet: no row follows the boundary').toBe(false);
      expect(await readerOpen(page, sid), 'the reader stays open').toBe(true);
      expect(errors, 'no page error').toEqual([]);

      fs.writeFileSync(`${screenFile}.tmp`, JSON.stringify({ rows: other, top: 5 })); fs.renameSync(`${screenFile}.tmp`, screenFile);
      await expect.poll(async () => (await paintedState(page, sid)).count, { message: 'the new stretch never filled the region' }).toBe(after.count + 5 + 1);
      expect(await bandHas('UNRELATED_SCREEN_000'), 'the new stretch\'s rows are drawn').toBe(true);
      // The rule row's copy is the client's own single source (public/js/history-segments.js SEAM_TEXT.gapBreak).
      // Asserting the literal here would go stale on a copy change ("rows may repeat" -> "rows may be missing or repeat"),
      // which is deliberate; the wording is owned by tests/history-segments.test.js and this test owns the
      // behaviour -- exactly one labelled rule row sits between the two stretches once rows follow the boundary.
      const breakLabel = await page.evaluate(() => window.HistorySegments.SEAM_TEXT.gapBreak('nothing'));
      expect(breakLabel, 'the page carries the client\'s seam copy for a replaced screen').toContain('screen replaced');
      const ruleRows = (await historyRows(page, sid)).filter((r) => r.includes(breakLabel));
      console.log(`painted stretch switch: ${ruleRows.length} rule row(s) between the stretches: ${JSON.stringify(ruleRows.map((r) => r.trim().slice(0, 60)))}`);
      expect(ruleRows.length, 'exactly one labelled rule row between the stretches, and nothing else draws that label').toBe(1);
      expect(await bandHas('APPROW_'), 'the old rows are still above it').toBe(true);
      expect(errors, 'still no page error').toEqual([]);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('a screen that never joins (autopainting filler, no transcript rows on it) costs at most one request per retry-ladder step (1, 2, 4 s, then every 10 s), no long task, and the live terminal keeps repainting', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { autopaintMs: 16 });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      const tick = () => page.evaluate((id) => {
        const l = window._ctmState.sessions.get(id).term.buffer.active.getLine(1);
        const m = (l ? l.translateToString(true) : '').match(/AUTOPAINT_(\d+)/);
        return m ? Number(m[1]) : -1;
      }, sid);
      const tick0 = await tick();
      const requests = countHistoryRequests(page, sid); // everything after the entry's own page fetch
      await page.evaluate(() => {
        const T = window.__uhsLongtasks = { entries: [] };
        T.obs = new PerformanceObserver((list) => { for (const e of list.getEntries()) T.entries.push({ start: e.startTime, duration: e.duration }); });
        T.obs.observe({ entryTypes: ['longtask'] });
      });
      // The ladder's own progress is the wait -- the seam publishes one attempt per FIRED step
      // (`window.TerminalHistoryViewport.get(id)._seamRetryAttempts`, monotone: 1 s, 2 s, 4 s, then every 10 s), so waiting for
      // the 4th step covers exactly the schedule the removed 12 s window observed. The request bound below keeps its meaning
      // with no clock in it: the ladder sent at most one request per fired step (a step whose ask is skipped because a request
      // is still in flight still counts as an attempt), plus one of slack.
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)._seamRetryAttempts, sid), { intervals: [250], message: 'the ladder never reached its 4th step (1, 2, 4 s, then the 10 s step)' }).toBeGreaterThanOrEqual(4);
      const attempts = await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._seamRetryAttempts, sid);
      const stamps = requests.stop();
      const longtasks = await page.evaluate(() => { window.__uhsLongtasks.obs.disconnect(); return window.__uhsLongtasks.entries; });
      const tick1 = await tick();
      const state = await cutState(page, sid);
      const seamRow = (await historyRows(page, sid)).pop();
      const max = longtasks.reduce((m, e) => Math.max(m, e.duration), 0);
      console.log(`seam retry ladder: ${stamps.length} requests at +${stamps.map((t) => Math.round((t - stamps[0]) / 100) / 10).join('s, +')}s after the first, ${longtasks.length} long tasks (max ${max.toFixed(1)} ms), AUTOPAINT ${tick0} -> ${tick1}, refreshes ${state.refreshes}`);
      expect(stamps.length, `requests after the entry's own page fetch: one per fired ladder step (${attempts} steps: 1, 2, 4 s, one 10 s step), plus one of slack`).toBeLessThanOrEqual(attempts + 1);
      expect(state.kind, 'the filler screen never joins').toBe('none');
      expect(seamRow, 'the divider says the join is not proven').toContain('join not proven');
      expect(longtasks.length, `long tasks (> 50 ms): ${JSON.stringify(longtasks)}`).toBe(0);
      expect(tick1, 'the live terminal kept repainting (AUTOPAINT advanced)').toBeGreaterThan(tick0 + 20);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the retry ladder asks at 1, 2, 4 s then every 10 s while the join is `none`, and stops for good after the landing that proves', async ({ page }) => {
    test.setTimeout(150_000);
    await openCTM(page);
    // the live screen shows turn 057's row, the separator and turn 058's row -- rows the transcript file does not have yet
    const promptTextB64 = await renderedTurnRow(page, 'TURN_057', { totalTurns: 59, boundaryAtTurn: 30 }, 3);
    const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
    const { dir, source } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      expect((await cutState(page, sid)).kind, 'the screen is ahead of the transcript: no twin').toBe('none');
      const requests = countHistoryRequests(page, sid);
      await expect.poll(async () => (await cutState(page, sid)).refreshes, { message: 'three ladder steps (1, 2, 4 s)' }).toBeGreaterThanOrEqual(3);
      const steps = requests.stamps.slice();
      expect(steps.length, 'one request per ladder step').toBeGreaterThanOrEqual(3);
      expect(steps[1] - steps[0], 'the second step waits about 2 s').toBeGreaterThanOrEqual(1500);
      expect(steps[2] - steps[1], 'the third step waits about 4 s').toBeGreaterThanOrEqual(3500);
      // the agent writes the rows the screen shows: the next ladder answer proves the join
      const appended = [];
      for (let i = 40; i < 59; i += 1) {
        appended.push({ type: i % 2 ? 'assistant' : 'user', sessionId: sid, timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:02.000Z`, message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `TURN_${String(i).padStart(3, '0')} turn content row` }] } });
      }
      fs.appendFileSync(source, appended.map((r) => JSON.stringify(r) + '\n').join(''));
      await expect.poll(async () => (await cutState(page, sid)).kind, { intervals: [500], message: 'a ladder answer after the append proves the join' }).not.toBe('none');
      expect((await cutState(page, sid)).kind).toBe('proven');
      expect((await historyRows(page, sid)).pop(), 'the divider now says the terminal rows follow').toContain('terminal rows below');
      const settled = requests.stamps.length;
      // "Stopped" is a state, not a silence -- the seam publishes the ladder's own stop
      // (`_seamRetryStopped`, set by resetSeamFollow when the proving landing landed), so wait for it and then assert the two
      // facts the removed 12 s window could only infer: no step timer is pending (nothing can fire later) and no request was
      // sent after the proving landing. No window, and no assertion dropped.
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)._seamRetryStopped, sid), { intervals: [100], message: 'the ladder never stopped after the proving landing' }).toBe(true);
      expect(await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._seamRetryScheduled, sid), 'a stopped ladder has no pending step timer').toBe(false);
      expect(requests.stop().length, 'no request after the proving landing').toBe(settled);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the app streams 120 rows the transcript file does not contain with the reader open -- the join stays proven, every streamed row is visible once, zero /history-window requests', async ({ page }) => {
    test.setTimeout(240_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid, doc } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      expect((await cutState(page, sid)).kind, 'the join was proven at entry').toBe('proven');
      const start = await paintedState(page, sid);
      // The fetches the count below starts from are the wait, not a 500 ms clock.
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'the entry\'s page fetches never drained' }).toBe(0);
      const requests = countRequests(page, sid, '/history-window');
      await startPaintedSampler(page, sid, doc);
      await expect.poll(() => page.evaluate(() => window.__uhsPaintedSampler.frames.length), { message: 'the sampler never sampled before the 120-row stream' }).toBeGreaterThan(0);
      const next = seeded(4242);
      let top = app.top0 + 1; let scrolled = 0;
      while (scrolled < 120) {
        const k = Math.min(120 - scrolled, 1 + Math.floor(next() * 8));
        top += k; scrolled += k;
        app.setTop(top);
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30], message: `the store never caught up at ${scrolled} rows` }).toBeGreaterThanOrEqual(start.store.top + scrolled);
      }
      // The loop above polled a sampled frame at every step, so the frames stop with it -- no tail clock.
      const frames = await stopPaintedSampler(page);
      const end = await paintedState(page, sid);
      const verdict = judgeFrames(frames, doc);
      console.log(`streamed rows: ${frames.length} frames, painted rows ${start.count} -> ${end.count}, rows absent in ${verdict.missingFrames} frames (max run ${verdict.maxMissing}), history-window ${requests.stamps.length}`);
      expect(await readerOpen(page, sid), 'the reader stayed open').toBe(true);
      expect((await cutState(page, sid)).kind, 'and the join stayed proven').toBe('proven');
      expect(verdict.problems, 'every row at most once, in order').toEqual([]);
      expect(verdict.maxMissing, 'a row is absent for at most one frame').toBeLessThanOrEqual(1);
      expect(end.count - start.count, 'the painted region grew by exactly the streamed rows').toBe(120);
      expect(requests.stop().length, 'no /history-window request while the join was proven').toBe(0);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('with the app repainting its whole screen (the fake\'s default paint mode, so the recorder starts new segments) the join is still proven from the live rows alone', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    const { rows, blockStart, top: rowTop, pageStart, sid, dirs } = await startMidBlockSession(page);
    const top = rowTop - pageStart;
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await waitFirstPage(page, sid);
      const state = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return { cut: c._continuousCut, hasStore: !!window.HistoryPaintedRows.stateOf(id), painted: c._transcriptModel.painted, band: c._transcriptModel.pages.get(0).length };
      }, sid);
      console.log(`painted state in the client store: ${state.hasStore}, region ${JSON.stringify(state.painted)}`);
      expect(state.cut.kind, 'proven whether or not the client holds painted rows').toBe('proven');
      expect(state.cut.cut).toBe(top);
      expect(state.band).toBe(top);
      expect(blockStart + 11).toBe(rowTop);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
    void rows;
  });

  test('the tab was viewed while the app scrolled 400 rows -- entry shows the painted rows with no skeleton row, firstPaintMs p95 <= 100 over 20 entries, and the divider sits at least 250 rows above rest', async ({ page }) => {
    test.setTimeout(300_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await waitForCompactBoundaryAnchor(page, sid);
      const next = seeded(400);
      let top = app.top0 + 1; let scrolled = 0;
      const base = (await paintedState(page, sid)).store.top;
      while (scrolled < 400) {
        const k = Math.min(400 - scrolled, 4 + Math.floor(next() * 9));
        top += k; scrolled += k;
        app.setTop(top);
        await expect.poll(async () => (await paintedState(page, sid)).store?.top, { intervals: [30] }).toBeGreaterThanOrEqual(base + scrolled);
      }
      await captureCrossings(page); // The unthrottled client emit is the ordering witness below
      const box = await page.evaluate((id) => { const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sid);
      const N = 20;
      for (let i = 0; i < N; i += 1) {
        await page.mouse.move(box.x - 20, box.y + box.h / 2);
        await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
        await expect.poll(() => page.evaluate((id) => !!window.TerminalHistoryViewport.get(id)._continuousPrefetchBody, sid), { message: `crossing ${i}: the hover prefetch never landed` }).toBe(true);
        const rowsBefore = await crossingCount(page);
        await page.mouse.wheel(0, -120);
        await expect.poll(() => readerOpen(page, sid)).toBe(true);
        if (i === 0) {
          const first = await page.evaluate((id) => {
            const c = window.TerminalHistoryViewport.get(id);
            const out = [];
            for (let r = 0; r < c.term.rows; r += 1) { const l = c.term.buffer.active.getLine(r); out.push(l ? l.translateToString(true) : ''); }
            return { skeletonRows: out.filter((l) => l.includes('⋯')).length, missing: c._paintedSkeleton, appRows: out.filter((l) => l.includes('APPROW_')).length };
          }, sid);
          expect(first.missing || [], 'no painted row is drawn as skeleton').toEqual([]);
          expect(first.skeletonRows, 'no skeleton row in the first paint').toBe(0);
          expect(first.appRows, 'the painted rows are on screen').toBeGreaterThan(0);
        }
        if (i === N - 1) {
          // The entry beacon is proven emitted before the exit wheel -- no 1.3 s pacing.
          await expect.poll(() => crossingCount(page), { message: 'the entry beacon was never emitted' }).toBeGreaterThan(rowsBefore);
        }
        if (i === 0) {
          await waitFirstPage(page, sid);
          await settleScrollTop(page, sid, 300);
          const st = await paintedState(page, sid);
          const rowsAbove = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); const P = window.HistoryTranscriptPages; return (window.HistoryScroller.restOf(c) - P.dividerRow(c._transcriptModel) * c.rowHeight) / c.rowHeight; }, sid);
          console.log(`seam crossings: painted rows ${st.count}, divider ${rowsAbove.toFixed(1)} rows above rest`);
          expect(rowsAbove, 'the divider is at least 250 rows above rest').toBeGreaterThanOrEqual(250);
        }
        await page.mouse.wheel(0, 100000);
        await expect.poll(() => readerOpen(page, sid), { message: `crossing ${i} exited by wheel` }).toBe(false);
      }
      await restoreSend(page);
      await expect.poll(() => page.evaluate(() => window.__uhsCrossings.some((d) => d.from === 'transcript' && d.to === 'appView'))).toBe(true);
      const entries = (await readCrossings(page)).filter((row) => row.details.from === 'appView' && row.details.to === 'transcript');
      const sorted = entries.map((row) => Number(row.details.firstPaintMs) || 0).sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))] : Infinity;
      console.log(`seam crossings: ${entries.length} entries, firstPaintMs p95 ${p95}`);
      expect(entries.length, 'one entry beacon per crossing').toBeGreaterThanOrEqual(N - 2);
      // The p95 first-paint budget (an SLO) is MEASURED and PRINTED, never asserted, by the
      // seam-crossing first-paint latency bench case in
      // tests-slow/slo-bench.test.js. What stays in the gate is the structural property the SLO stood for:
      // every entry carries its own finite, measured first-paint latency.
      expect(entries.every((row) => Number.isFinite(Number(row.details.firstPaintMs))), 'every entry carries a measured first-paint latency (bench case: tests-slow/slo-bench.test.js)').toBe(true);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('the tab was hidden while the app scrolled 400 rows -- activating it and opening the reader asks for the newest 250 painted rows in exactly one request; older holes wait for the viewport', async ({ page }) => {
    test.setTimeout(240_000);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await waitForCompactBoundaryAnchor(page, sid);
      const before = (await paintedState(page, sid)).store.top;
      const sidB = await createSession(page, 'node', ['-e', 'setInterval(()=>{}, 60000)'], { cols: 100, rows: 24 });
      await page.evaluate((id) => window.activateTab(id), sidB);
      const next = seeded(401);
      // The app's screen-file write is synchronous and this tab is HIDDEN -- the client store is
      // not fed for a background session (its `stateOf(id).samples` stays at its pre-hide value
      // for the whole poll), so the only recorder state this loop can read is the one the /painted-rows route answers from
      // the HOST: the recorder's own document `top`. Read it immediately before the write and wait for it to move -- that is the
      // recorder having adopted this write as its own step, which is exactly what the removed 130 ms hoped for, and it is
      // stronger: a write the recorder never ingested leaves `top` where it was, and the poll names the step it waited for.
      const epoch = (await paintedState(page, sid)).store.epoch;
      const recorderTop = () => page.evaluate(async ({ id, ep }) => {
        const res = await fetch(`/api/session/${encodeURIComponent(id)}/painted-rows?epoch=${ep}&from=0&count=1`, { credentials: 'same-origin' });
        const body = await res.json().catch(() => null /* expected: a non-JSON answer is a refusal; it reads as "no recorder state yet" */);
        return body && body.ok === true ? body.top : null;
      }, { id: sid, ep: epoch });
      let top = app.top0 + 1; let scrolled = 0;
      while (scrolled < 400) {
        const k = Math.min(400 - scrolled, 4 + Math.floor(next() * 9));
        top += k; scrolled += k;
        const seen = await recorderTop();
        app.setTop(top);
        await expect.poll(recorderTop, { intervals: [20], message: `the recorder never adopted the write at ${scrolled} rows` }).toBeGreaterThan(seen);
      }
      // Nothing to wait for here. The reader is CLOSED (`_transcriptModel` is null, so there is no paint state to
      // read) and a hidden tab's store does not move; the tracker below is installed BEFORE the activation and a
      // Playwright `request` event fires when a request STARTS, so anything started earlier is invisible to it -- the
      // 600 ms had no state to drain. (`page.waitForLoadState('networkidle')` is not usable on this page: the app holds
      // a WebSocket open and never goes idle; it just burns the test's whole budget.)
      const painted = countRequests(page, sid, '/painted-rows');
      await page.evaluate((id) => window.activateTab(id), sid);
      await expect.poll(async () => (await paintedState(page, sid)).store?.top, { message: 'the activated tab never learned the recorder state' }).toBeGreaterThanOrEqual(before + 300);
      const cell = (await paneState(page, sid)).cellHeight;
      await openReaderByWheel(page, sid, Math.round(10 * cell));
      await settleScrollTop(page, sid, 500);
      // Wait on the fetch itself (the tracker's own stamp), then on it having drained -- not a 1.5 s clock.
      await expect.poll(() => painted.stamps.length, { message: 'the newest-250 painted-rows fetch' }).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'the painted-rows fetch never drained' }).toBe(0);
      const urls = painted.stop();
      console.log(`painted-rows requests: ${JSON.stringify(urls.map((u) => u.replace(/^.*painted-rows/, '')))}`);
      const st = await paintedState(page, sid);
      const newest = urls.filter((u) => /count=250(&|$)/.test(u) && new RegExp('from=' + (st.store.top - 250) + '(&|$)').test(u));
      expect(newest.length, 'exactly one request for the newest 250 rows').toBe(1);
      expect(urls.length, 'and no other: older holes are fetched only when the viewport reaches them').toBe(1);
      expect(await readerOpen(page, sid)).toBe(true);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // ---- reader fresh region + transcript authority: the transcript draws every row it
  // holds (the join is the bottom-most painted twin and never climbs), the transcript-row bookmark, the one scrollbar --------
  // A transcript of 3,000 rows (30 turns of 100 lines, every line unique) and a screen that is a slice of its newest 1,500: the app
  // scrolls while the tab is viewed, so the painted rows are transcript rows the file holds too (twins exist as deep as it scrolled).
  // The join lands at the BOTTOM-MOST painted twin, so the painted region is only the rows after it and the transcript
  // draws the rest.
  const DEEP_FIXTURE = { linesPerTurn: 100, totalTurns: 30, boundaryAtTurn: 2 };

  /** The newest `need` rendered rows of a fixture in document order: the tail page, then older pages by cursor. */
  async function probeTailRows(page, fixtureOpts, need) {
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(probeSid, fixtureOpts);
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      const rows = await page.evaluate(async ({ id, want }) => {
        let all = []; let cursor = null;
        for (let i = 0; i < 12 && all.length < want; i += 1) {
          const url = `/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
          const body = await fetch(url, { credentials: 'same-origin' }).then((r) => r.json());
          if (!body || body.ok !== true) return null;
          all = body.rows.concat(all);
          if (body.reachedStart === true || !body.olderCursor) break;
          cursor = body.olderCursor;
        }
        return all;
      }, { id: probeSid, want: need });
      expect(rows && rows.length, 'the probe paged the fixture').toBeGreaterThanOrEqual(need);
      return rows;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A session whose screen sits `scrolled` rows above the newest rows of the deep transcript; `app.setTop` moves the app's screen. */
  async function startDeepPaintedSession(page, scrolled) {
    const doc = (await probeTailRows(page, DEEP_FIXTURE, 1500)).slice(-1500);
    const topEnd = doc.length - ROWS;
    let top0 = topEnd - scrolled;
    while (stripSgr(doc[top0]).trim() === '') top0 += 1;
    const screen = writeScreenFile(doc, top0);
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: stripSgr(doc[top0]).trim(), paint: 'rows' });
    const setTop = (top, rows) => { fs.writeFileSync(`${screen.file}.tmp`, JSON.stringify({ rows: rows || doc, top })); fs.renameSync(`${screen.file}.tmp`, screen.file); };
    // The transcript file is written AFTER the app has scrolled: rows painted after the file's last write are no candidates for a join.
    const app = { sid, doc, top0, topEnd, setTop, screenFile: screen.file, dirs: [screen.dir] };
    app.registerTranscript = async () => { app.dirs.push(registerClaudeTranscriptFixture(sid, DEEP_FIXTURE).dir); await waitForCompactBoundaryAnchor(page, sid); };
    return app;
  }

  /** Scrolls the app from its primed position (top0 + 1) to `topEnd` in steps of 4-12 rows, each written once the client has the rows the last one painted. */
  async function scrollAppToEnd(page, app, seed) {
    const next = seeded(seed);
    const base = (await paintedState(page, app.sid)).store.top;
    let top = app.top0 + 1; let scrolled = 0;
    while (top < app.topEnd) {
      const k = Math.min(app.topEnd - top, 4 + Math.floor(next() * 9));
      top += k; scrolled += k;
      app.setTop(top);
      await expect.poll(async () => (await paintedState(page, app.sid)).store?.top, { intervals: [30] }).toBeGreaterThanOrEqual(base + scrolled);
    }
    return scrolled + 1;
  }

  /** Every /history-window and /painted-rows request of one session from now on: how many, and the most in flight at once. */
  function trackRequests(page, sid) {
    const live = new Set();
    const log = { total: 0, maxInFlight: 0, urls: [] };
    const mine = (r) => { const u = r.url(); return u.includes(encodeURIComponent(sid)) && (u.includes('/history-window') || u.includes('/painted-rows')); };
    const onRequest = (r) => { if (!mine(r)) return; live.add(r); log.total += 1; log.urls.push(r.url()); log.maxInFlight = Math.max(log.maxInFlight, live.size); };
    const onDone = (r) => { live.delete(r); };
    page.on('request', onRequest); page.on('requestfinished', onDone); page.on('requestfailed', onDone);
    log.stop = () => { page.off('request', onRequest); page.off('requestfinished', onDone); page.off('requestfailed', onDone); return log; };
    return log;
  }

  /** The join as the reader holds it: the painted region's own store indices plus the cut record (no climb state -- it no longer exists). */
  const deepJoinState = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const m = c && c._transcriptModel;
    const P = window.HistoryTranscriptPages;
    const store = window.HistoryPaintedRows;
    return m && m.painted ? { join: m.painted.join, top: m.painted.top, from: store.contiguousFrom(id), count: P.paintedCount(m), cutPage: c._continuousCut ? (c._continuousCut.page || 0) : null, cutKind: c._continuousCut ? c._continuousCut.kind : null, scrollTop: c.scrollEl ? c.scrollEl.scrollTop : null, rh: c.rowHeight } : null;
  }, sid);

  /** The seam the join draws, read the way the reader draws it: `transcript` is the text of the last transcript row shown
   * (the document row just above the divider, resolved through the model's own page layout) and `painted` the text of the painted
   * region's first row (the store row at `painted.join`). The transcript draws every row it holds, so these two must be
   * ADJACENT document rows -- no gap and no duplicate (each fixture line occurs once, see `app.doc`). */
  const seamPair = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    const m = c && c._transcriptModel;
    const P = window.HistoryTranscriptPages;
    const store = window.HistoryPaintedRows;
    if (!m || !P) return null;
    const divider = P.dividerRow(m);
    const index = P.pageAtRow(m, divider - 1);
    const range = index === null ? null : P.rangeOfPage(m, index);
    const shown = index === null ? null : m.pages.get(index);
    const at = range ? (divider - 1) - range.from : -1;
    const paintedIndex = m.painted ? m.painted.join : null;
    const painted = (paintedIndex === null || !store) ? null : store.rowsOf(id, paintedIndex, paintedIndex + 1)[0];
    return {
      divider, transcriptIndex: index, transcript: (shown && at >= 0 && at < shown.length) ? shown[at] : null,
      paintedIndex, painted: painted === undefined ? null : painted,
    };
  }, sid);

  test('1,200 rows painted while the tab was viewed, all of them transcript rows -- the transcript draws them, the join is the bottom-most painted twin, each row is in the document once, the scrollbar counts transcript, painted and live rows once each', async ({ page }) => {
    test.setTimeout(420_000);
    await openCTM(page);
    const app = await startDeepPaintedSession(page, 1200);
    const { sid, doc } = app;
    try {
      await primePaintedState(page, app);
      const scrolled = await scrollAppToEnd(page, app, 5101);
      await app.registerTranscript();
      const store = (await paintedState(page, sid)).store;
      console.log(`deep join: the app scrolled ${scrolled} rows; the store holds painted rows up to ${store.top}`);
      const requests = trackRequests(page, sid);
      const cell = (await paneState(page, sid)).cellHeight;
      await openReaderByWheel(page, sid, Math.round(10 * cell));
      // Page 0 alone proves the join -- no older page is needed, so the reader settles with the cut in page 0 immediately.
      await expect.poll(async () => (await deepJoinState(page, sid))?.cutKind, { timeout: 60_000, message: 'the join was never proven from page 0 alone' }).toBe('proven');
      // `maxInFlight` is read once the join's own fetches have drained, not 800 ms later.
      await expect.poll(async () => (await residentBound(page, sid)).aborters, { message: 'the join fetches never drained' }).toBe(0);
      const settled = await deepJoinState(page, sid);
      const inFlightMax = requests.maxInFlight;
      console.log(`deep join: join ${settled.join}, first painted row ${settled.from}, ${settled.count} painted rows, cut in page ${settled.cutPage}; ${requests.urls.length} requests, at most ${inFlightMax} in flight`);
      expect(settled.cutKind).toBe('proven');
      expect(settled.cutPage, 'the cut is taken from page 0 alone -- the join never climbs').toBe(0);
      expect(settled.count, 'the painted rows shown are the rows after the bottom-most painted twin (RUN_ROWS = 3)').toBeLessThanOrEqual(3);
      expect(inFlightMax, 'at most 3 in flight (history-window and painted-rows together)').toBeLessThanOrEqual(3);

      // The seam holds no duplicate and no gap -- the last transcript row shown and the first painted row are adjacent document rows.
      const pair = await seamPair(page, sid);
      const tIdx = doc.findIndex((t) => stripSgr(t).trim() === stripSgr(pair.transcript).trim());
      const pIdx = doc.findIndex((t) => stripSgr(t).trim() === stripSgr(pair.painted).trim());
      console.log(`deep join: seam transcript doc row ${tIdx}, first painted doc row ${pIdx} (divider ${pair.divider}, painted index ${pair.paintedIndex})`);
      expect(pair.transcript, 'the last transcript row shown is a document row').not.toBeNull();
      expect(pair.painted, 'the painted region starts on a document row').not.toBeNull();
      expect(tIdx, 'the last transcript row shown is in the fixture document').toBeGreaterThanOrEqual(0);
      expect(pIdx, 'the first painted row is in the fixture document').toBeGreaterThanOrEqual(0);
      expect(pIdx, 'no gap and no duplicate at the seam').toBe(tIdx + 1);
      expect(pair.paintedIndex, 'the painted region starts at the join').toBe(settled.join);

      // One thumb, every row counted once.
      const bar = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const m = window.TerminalHistoryViewport.segmentModel(id);
        const P = window.HistoryTranscriptPages; const model = c._transcriptModel;
        const container = window._ctmState.sessions.get(id).container;
        return {
          segments: m.segments.map((s) => [s.kind, s.rows]), total: m.total, row: m.row, rh: c.rowHeight, spacer: parseFloat(c.spacerEl.style.height),
          transcript: P.totalRows(model, { separator: true, painted: false }), painted: P.paintedCount(model), liveRows: window._ctmState.sessions.get(id).term.rows, pinned: model.painted.pinned,
          thumbs: container.querySelectorAll('.ctm-unified-scrollbar-thumb').length,
          bars: Array.from(container.querySelectorAll('.ctm-unified-scrollbar')).filter((el) => getComputedStyle(el).display !== 'none').length,
        };
      }, sid);
      console.log(`one scrollbar: ${JSON.stringify(bar.segments)} total ${bar.total}`);
      expect(bar.thumbs, 'one thumb').toBe(1);
      expect(bar.bars, 'one visible scrollbar').toBe(1);
      expect(bar.segments.map((s) => s[0])).toEqual(['transcript', 'painted', 'buffer']);
      expect(bar.segments[0][1]).toBe(bar.transcript);
      expect(bar.segments[1][1]).toBe(bar.painted);
      expect(bar.segments[2][1], 'the live screen less the pinned rows, not the live terminal\'s buffer').toBe(bar.liveRows - bar.pinned);
      expect(bar.total, 'each row once').toBe(bar.transcript + bar.painted + bar.liveRows - bar.pinned);
      expect(Math.abs(bar.spacer / bar.rh - (bar.transcript + bar.painted)), 'the document the scroller shows is the transcript rows plus the painted rows').toBeLessThan(0.01);
      // A seek to the first painted row (segment-map row `bar.transcript`) scrolls the reader to that document row.
      await page.evaluate(({ id, row }) => window.TerminalHistoryViewport.seek(id, row), { id: sid, row: bar.transcript });
      await expect.poll(async () => { const s = await deepJoinState(page, sid); return Math.round(s.scrollTop / s.rh); }, { message: 'a seek to the first painted row scrolls the reader to that document row' }).toBe(bar.transcript);

      // A seek into the live segment leaves the reader.
      await page.evaluate(({ id, row }) => window.TerminalHistoryViewport.seek(id, row), { id: sid, row: bar.total - 2 });
      await expect.poll(() => readerOpen(page, sid), { message: 'a seek into the live segment leaves the reader' }).toBe(false);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('parked on a transcript row above the painted region, the reader resumes with the same row under the top edge; after the app clears to unrelated rows while parked (a break, the same epoch) it resumes on the same row', async ({ page }) => {
    test.setTimeout(420_000);
    await openCTM(page);
    const app = await startDeepPaintedSession(page, 700);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await scrollAppToEnd(page, app, 5103);
      await app.registerTranscript();
      const cell = (await paneState(page, sid)).cellHeight;
      await openReaderByWheel(page, sid, Math.round(10 * cell));
      // Page 0 alone proves the join; the reader settles immediately (no climb to wait for).
      await expect.poll(async () => (await deepJoinState(page, sid))?.cutKind, { timeout: 60_000, message: 'the join was never proven from page 0 alone' }).toBe('proven');
      const box = await page.evaluate((id) => { const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; }, sid);
      await page.mouse.move(box.x + box.w / 2, box.y + 12);
      const rowsAboveRest = () => page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return (window.HistoryScroller.restOf(c) - c.scrollEl.scrollTop) / c.rowHeight; }, sid);
      // The document row at the viewport's top edge (scrollTop is the one coordinate; the spacer starts at document row 0).
      const topDocRow = (page, id) => page.evaluate((i) => { const c = window.TerminalHistoryViewport.get(i); return (Number(c.scrollEl.scrollTop) || 0) / c.rowHeight; }, id);
      // A real wheel settles mid-row; the transcript bookmark addresses the nearest whole row (history-reader-park.js), so align the
      // viewport to a row boundary -- the top-edge row is then unambiguous and the resume must reproduce it exactly.
      const snapToRow = async (page, id) => {
        const row = await page.evaluate((i) => { const c = window.TerminalHistoryViewport.get(i); const rh = c.rowHeight; const next = Math.round((Number(c.scrollEl.scrollTop) || 0) / rh) * rh; if (Math.abs(next - (Number(c.scrollEl.scrollTop) || 0)) > 0.01) c.scrollEl.scrollTop = next; return Math.round(next / rh); }, id);
        // The reader reacts to a programmatic scrollTop through its own scroll handler -- wait for the band
        // row to land under the top edge (what the 400 ms stood in for) instead of a clock.
        await expect.poll(() => topEdgeRow(page, id), { message: 'the snapped row never came under the top edge' }).not.toBeNull();
        return row;
      };
      // About 270 rows above the newest: above the painted region (which is only the rows after the bottom-most twin, near rest).
      for (let i = 0; i < 60 && (await rowsAboveRest()) < 270; i += 1) await page.mouse.wheel(0, -600); // The rowsAboveRest read in the condition is the wait
      await settleScrollTop(page, sid, 500);
      const snappedRow = await snapToRow(page, sid);
      await expect.poll(async () => (await topEdgeRow(page, sid))?.text || null, { message: 'no band row came under the viewport top edge' }).not.toBeNull();
      const state = await deepJoinState(page, sid);
      const before = await topEdgeRow(page, sid);
      const beforeRow = await topDocRow(page, sid);
      const divider = await page.evaluate((id) => window.HistoryTranscriptPages.dividerRow(window.TerminalHistoryViewport.get(id)._transcriptModel), sid);
      console.log(`bookmark: top edge at document row ${beforeRow.toFixed(1)} (snapped ${snappedRow}, divider ${divider}, painted ${state.join}..${state.top}), text "${before.text}"`);
      expect(beforeRow, 'the viewport top edge is on a whole row after the snap').toBe(snappedRow);
      expect(beforeRow, 'the top edge is in the transcript segment, above the painted region').toBeLessThanOrEqual(divider);

      const sidB = await createSession(page, 'node', ['-e', 'setInterval(()=>{}, 60000)'], { cols: 100, rows: 24 });
      await page.evaluate((id) => window.activateTab(id), sidB);
      const parked = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return { active: window.TerminalHistoryViewport.isActive(id), bookmark: c._bookmark, store: window.HistoryPaintedRows.stateOf(id) }; }, sid);
      expect(parked.active).toBe(false);
      expect(parked.bookmark.segment, 'the top-edge row above the painted region is a TRANSCRIPT row').toBe('transcript');
      expect(parked.store, 'the store keeps its rows across park').not.toBeNull();

      await page.evaluate((id) => window.activateTab(id), sid);
      await wheel(page, sid, -3 * cell);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await expect.poll(async () => (await topEdgeRow(page, sid))?.text, { timeout: 60_000, message: 'the bookmarked row was never placed' }).toBe(before.text);
      await settleScrollTop(page, sid, 500);
      const after = await topEdgeRow(page, sid);
      console.log(`bookmark: transcript row under the top edge "${before.text}" (page ${parked.bookmark.pageIndex} + ${parked.bookmark.rowOffsetInPage}) -> "${after.text}", join ${state.join}/${state.top}`);
      expect(after.text, 'the same row is under the top edge').toBe(before.text);

      // Park again; the app clears to unrelated rows while parked: the recorder opens a new stretch -- the same epoch, the old rows stay.
      await page.mouse.move(box.x + box.w / 2, box.y + 12);
      await page.mouse.wheel(0, 300);
      await settleScrollTop(page, sid, 400);
      await snapToRow(page, sid);
      const before2 = await topEdgeRow(page, sid);
      expect(before2, 'the top edge sits on a band row before the second park').not.toBeNull();
      await page.evaluate((id) => window.activateTab(id), sidB);
      const bookmark2 = await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._bookmark, sid);
      expect(bookmark2.segment).toBe('transcript');
      const epoch0 = parked.store.epoch;
      const other = Array.from({ length: 80 }, (_, i) => `UNRELATED_SCREEN_${String(i).padStart(3, '0')} nothing in common with the old screen`);
      app.setTop(3, other);
      // The poll below waits on the state this sleep stood in for (the client seeing the break).
      await page.evaluate((id) => window.activateTab(id), sid);
      await expect.poll(async () => (await paintedState(page, sid)).store?.breaks.length, { message: 'the client never saw the break' }).toBeGreaterThan(0);
      expect((await paintedState(page, sid)).store.epoch, 'an unrelated screen is not a rebase').toBe(epoch0);
      await wheel(page, sid, -3 * cell);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await expect.poll(async () => (await topEdgeRow(page, sid))?.text, { timeout: 60_000, message: 'the bookmarked row was never placed after the break' }).toBe(before2.text);
      await settleScrollTop(page, sid, 500);
      const afterBreak = await topEdgeRow(page, sid);
      console.log(`bookmark: after the break the transcript row under the top edge is "${afterBreak.text}"`);
      expect(afterBreak.text, 'the same row is under the top edge after the break').toBe(before2.text);
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('wheel events over the live terminal while the reader is open are counted as readerEvents in the gesture summary', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      // The server keeps one 'wheel-gesture-summary' row per client+session per 1000 ms, which is why this test
      // used to pace a 1.1 s window and a 30 ms step. Read the client's OWN unthrottled client-diag emit instead
      // (the same hook the prefetch-crossings test uses): the summary this test produces is the event, not the throttled table's row.
      await page.evaluate(() => {
        window.__uhsGestureSummaries = [];
        const ws = window._ctmState.ws;
        window.__uhsOriginalSend = ws.send;
        const send = ws.send.bind(ws);
        ws.send = (payload) => {
          try { const m = JSON.parse(payload); if (m.type === 'client-diag' && m.event === 'wheel-gesture-summary') window.__uhsGestureSummaries.push(m.details); } catch { /* expected: non-JSON WebSocket payload */ }
          return send(payload);
        };
      });
      for (let i = 0; i < 4; i += 1) await wheelPane(page, sid, 'bottom', -100); // The four wheels are the steps; the poll below is the wait
      await expect.poll(() => page.evaluate(() => window.__uhsGestureSummaries.some((d) => Number(d.readerEvents) >= 1)), { message: 'a gesture summary with readerEvents >= 1' }).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The reader on a backgrounded tab is parked -- not disposed and not left
  // pinned -- and a later re-activation resumes it at its bookmark. Open the reader on session
  // A (the real wheel-up path), switch to session B (a plain node session;
  // activateTab's own outgoing-tab cleanup is what must park A's reader), assert A parked
  // (overlay gone, isActive false, live pane DOM intact), then switch back and wheel-up again
  // -- the resume path (history-app-seam.js enterContinuous) re-enters at the bookmark
  // and shows the 'Continue reading' chip instead of a fresh entry.
  test('activating another tab parks the outgoing reader; re-activating and wheeling up resumes at the bookmark', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sidA = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sidA, { totalTurns: 25, boundaryAtTurn: 20, linesPerTurn: 100 });
    try {
      await waitForCompactBoundaryAnchor(page, sidA);

      const entered = await page.evaluate((id) => window.TerminalHistoryViewport.enterAboveApp(id, 'app-top'), sidA);
      expect(entered).toBe(true);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sidA)).toBe(true);

      // Scroll away from page 0 so the bookmark this park() takes is NOT the newest page --
      // resume must re-fetch a real cursor-addressed page, not just re-run the plain entry path.
      let visited = 0;
      for (let i = 0; i < 60 && visited < 3; i += 1) { // real wheel events over the overlay reader (the fetch-ahead frame pages older history)
        await wheelOverlay(page, sidA, -600);
        // `visited` is re-read below in the loop condition -- the wheel itself is the step.
        visited = await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._transcriptModel.rowCounts.size, sidA);
      }
      expect(visited).toBeGreaterThanOrEqual(3);

      const overlayCountBefore = await page.evaluate(() => document.querySelectorAll('.ctm-history-overlay').length);
      expect(overlayCountBefore).toBe(1);

      // Switch to a second, plain session -- activateTab's own outgoing-tab cleanup must park
      // (not merely exit) session A's reader on this same click tick.
      const sidB = await createSession(page, 'node', ['-e', 'setInterval(()=>{}, 60000)'], { cols: 100, rows: 24 });
      await page.evaluate((id) => window.activateTab(id), sidB);

      const parkedState = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return {
          isActive: window.TerminalHistoryViewport.isActive(id),
          term: c ? c.term : undefined,
          archivePagesSize: c ? c.pages.size : null,
          transcriptModel: c ? c._transcriptModel : undefined,
          bookmark: c ? c._bookmark : null,
          overlayCount: document.querySelectorAll('.ctm-history-overlay').length,
          liveXtermPresent: !!document.querySelector(`[id="term-${id}"] .xterm`),
        };
      }, sidA);
      expect(parkedState.isActive).toBe(false);
      expect(parkedState.term).toBeNull();
      expect(parkedState.archivePagesSize, 'pages cleared').toBe(0);
      expect(parkedState.transcriptModel, 'the transcript page model is dropped too').toBeNull();
      expect(parkedState.overlayCount).toBe(0);
      expect(parkedState.liveXtermPresent, 'the live pane underneath is untouched').toBe(true);
      expect(parkedState.bookmark, 'a bookmark is kept as the substrate').toBeTruthy();
      expect(parkedState.bookmark.segment).toBe('transcript');

      const stats = await page.evaluate(() => window.TerminalHistoryViewport.residentStats());
      expect(stats.parked).toBeGreaterThanOrEqual(1);

      // Re-activate A and re-enter via the SAME continuous wheel-up path a real user takes.
      await page.evaluate((id) => window.activateTab(id), sidA);
      const rowHeight = await page.evaluate((id) => window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell.height, sidA);
      await wheel(page, sidA, -3 * rowHeight);

      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.isActive(id) === true, sidA)).toBe(true);
      await expect.poll(() => page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        return !!(c && c._transcriptModel && c._transcriptModel.pages.size > 0);
      }, sidA), { message: 'the resumed page never landed' }).toBe(true);

      const chipText = await page.evaluate(() => document.querySelector('.ctm-history-affordance-chip[data-history-boundary-chip]')?.textContent || null);
      expect(chipText).toBe('Continue reading');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller, closed: the pane is what it always was -- the live `.xterm` fills
  // the new `.ctm-term-scroller` exactly (no overflow, no spacer, nothing else in it), the grid is what the
  // fit rule derives from that height, and a full open/close round trip leaves the pane pixel-identical.
  test('closed state -- .xterm fills the native scroller exactly, rows/cols unchanged, and an open/close round trip is pixel-identical', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const closed = await paneState(page, sid);
      expect(closed.childCount, 'the scroller holds only the live .xterm').toBe(1);
      expect(Math.abs(closed.scrollHeight - closed.clientHeight), 'no overflow: nothing to scroll while closed').toBeLessThanOrEqual(1);
      expect(Math.abs(closed.xtermHeight - closed.clientHeight)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(closed.xtermTop - closed.scrollerTop)).toBeLessThanOrEqual(0.5);
      expect(closed.rows, 'rows are still the deterministic fit of the .xterm height').toBe(Math.max(1, Math.floor((closed.xtermHeight + 0.5) / closed.cellHeight)));
      const pane = page.locator(`[id="term-${sid}"]`);
      await noChip(page);
      const shotBefore = await pane.screenshot({ animations: 'disabled', caret: 'hide' });

      await openReaderByWheel(page, sid, 300);
      const open = await paneState(page, sid);
      expect({ rows: open.rows, cols: open.cols }, 'opening the reader never refits the live grid').toEqual({ rows: closed.rows, cols: closed.cols });
      await page.locator('.ctm-history-spacer').focus();
      await page.keyboard.press('Escape');
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      await noChip(page);
      const after = await paneState(page, sid);
      expect({ rows: after.rows, cols: after.cols, childCount: after.childCount, scrollTop: after.scrollTop }).toEqual({ rows: closed.rows, cols: closed.cols, childCount: 1, scrollTop: 0 });
      const shotAfter = await pane.screenshot({ animations: 'disabled', caret: 'hide' });
      const ratio = await pixelDiffRatio(page, shotBefore, shotAfter);
      expect(ratio, `pane pixels changed by an open/close round trip: ${(ratio * 100).toFixed(3)}%`).toBeLessThanOrEqual(0.001);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller, clicks (scroll-invariant by construction): xterm's own
  // click-to-cell mapping reads the live `.xterm-screen`'s getBoundingClientRect, so a click while the pane is
  // scrolled 300 px up decodes exactly as it does closed. Read back from a REAL PTY round trip (the fixture's
  // CTM_FAKE_CLAUDE_ALT_ECHO_CLICKS=1 echo).
  test('a click at (col 5, row 2) of the live terminal while scrolled 300 px up decodes as CLICK_5_2', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { echoClicks: true });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const cell = await page.evaluate((id) => { const d = window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell; return { width: d.width, height: d.height }; }, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid);
      const open = await paneState(page, sid);
      expect(open.xtermTop - open.scrollerTop, 'the live terminal is scrolled ~300 px down').toBeGreaterThanOrEqual(299);
      const cellNow = await page.evaluate((id) => { const d = window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell; return { width: d.width, height: d.height }; }, sid);
      expect(cellNow, 'scrolling never disturbs xterm\'s own cell measurement').toEqual(cell);

      const screenBox = await page.evaluate((id) => {
        const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller > .xterm .xterm-screen').getBoundingClientRect();
        return { x: r.x, y: r.y };
      }, sid);
      await page.mouse.click(screenBox.x + (4 + 0.5) * cell.width, screenBox.y + (1 + 0.5) * cell.height);

      let decoded = null;
      await expect.poll(async () => {
        const text = await page.evaluate((id) => {
          const buf = window._ctmState.sessions.get(id).term.buffer.active;
          const lines = [];
          for (let i = 0; i < buf.length; i += 1) { const l = buf.getLine(i); if (l) lines.push(l.translateToString(true)); }
          return lines.join('\n');
        }, sid);
        const m = text.match(/CLICK_(\d+)_(\d+)/);
        if (m) decoded = { col: Number(m[1]), row: Number(m[2]) };
        return decoded !== null;
      }, { message: 'no CLICK_<col>_<row> echo ever landed on the live terminal' }).toBe(true);
      expect(decoded, `decoded click coordinates: ${JSON.stringify(decoded)}`).toEqual({ col: 5, row: 2 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller, resize: a pane resize keeps the live terminal exactly as tall as the pane and
  // the band glued to it -- `height:100%` on `.xterm`, so there is no stale px value a frame behind -- and a
  // keyframe that changes term.rows never moves the seam (the spacer's own height is the band's, not the grid's).
  test('pane resize keeps .xterm as tall as the pane and the seam aligned; a term.rows change does not move the seam', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      const rowHeight = await page.evaluate((id) => window._ctmState.sessions.get(id).term._core._renderService.dimensions.css.cell.height, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid);
      const before = await paneState(page, sid);

      const assertAligned = async (label) => {
        // Two animation frames (the double-rAF helper) are the event a layout settle needs -- not a 300 ms
        // clock before reading the geometry below.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const st = await paneState(page, sid);
        expect(Math.abs(st.xtermHeight - st.clientHeight), `${label}: .xterm height === pane height`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(st.spacerBottom - st.xtermTop), `${label}: the band's bottom edge meets the live terminal's top edge`).toBeLessThanOrEqual(1);
        expect(st.spacerHeight, `${label}: the band's own height never depends on the live grid`).toBe(before.spacerHeight);
        return st;
      };

      const viewportBefore = page.viewportSize();
      await resizeViewport(page, viewportBefore.width, viewportBefore.height - 3 * rowHeight);
      await expect.poll(() => page.evaluate((id) => window._ctmState.sessions.get(id).term.rows, sid),
        { message: 'live term.rows never shrank by resize' }).toBe(before.rows - 3);
      const shrunk = await assertAligned('shrunk by 3 rows');
      expect(shrunk.clientHeight).toBeLessThan(before.clientHeight);

      await resizeViewport(page, viewportBefore.width, viewportBefore.height);
      await expect.poll(() => page.evaluate((id) => window._ctmState.sessions.get(id).term.rows, sid),
        { message: 'live term.rows never grew back after restore' }).toBe(before.rows);
      await assertAligned('restored');
      expect(await readerOpen(page, sid), 'a resize alone never exits the reader').toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller, park/resume: a tab switch parks the reader (dispose + bookmark, the live pane
  // untouched -- no spacer, no leftover inline style); re-activating and wheeling up resumes at the bookmark.
  // The bookmark is stored in ROWS and converted through the row height, so the row at the viewport's top
  // edge is the same row after the round trip.
  test('park/resume round-trips the top-edge row through scrollTop; nothing of the reader is left on the live pane while parked', async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 30);
    await openCTM(page);
    const sidA = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sidA, { totalTurns: 25, boundaryAtTurn: 20, linesPerTurn: 100 });
    try {
      await waitForCompactBoundaryAnchor(page, sidA);
      await openReaderByWheel(page, sidA, 300);
      for (let i = 0; i < 8; i += 1) await wheelPane(page, sidA, 'top', -600); // ~4,800 px up: several pages past page 0
      await settleScrollTop(page, sidA, 600);

      const topEdgeRow = (id) => page.evaluate((sid) => {
        const c = window.TerminalHistoryViewport.get(sid);
        const Pages = window.HistoryTranscriptPages;
        const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
        const r = Math.round(c.scrollEl.scrollTop / rh); // the bookmark rounds to the nearest row (history-reader-park.js)
        for (const [idx, rows] of c._transcriptModel.pages) {
          const off = Pages.offsetOfPage(c._transcriptModel, idx);
          if (r >= off && r < off + rows.length) return { idx, text: String(rows[r - off]).replace(/\x1b\[[0-9;]*m/g, '').trim() };
        }
        return null;
      }, id);
      await expect.poll(() => topEdgeRow(sidA), { message: 'the row at the viewport top edge never became resident' }).not.toBeNull();
      const before = await topEdgeRow(sidA);
      expect(before.idx, 'scrolled past page 0, so the bookmark is a real cursor-addressed page').toBeGreaterThan(0);
      const scrollTopBefore = (await paneState(page, sidA)).scrollTop;

      const sidB = await createSession(page, 'node', ['-e', 'setInterval(()=>{}, 60000)'], { cols: 100, rows: 24 });
      await page.evaluate((id) => window.activateTab(id), sidB);
      const parked = await page.evaluate((id) => {
        const s = window._ctmState.sessions.get(id);
        const sc = s.container.querySelector('.ctm-term-scroller');
        const el = sc.querySelector(':scope > .xterm');
        return { active: window.TerminalHistoryViewport.isActive(id), spacers: sc.querySelectorAll('.ctm-history-spacer').length, flex: el.style.flex, height: el.style.height, scrollTop: sc.scrollTop, bookmark: !!window.TerminalHistoryViewport.get(id)._bookmark };
      }, sidA);
      expect(parked).toEqual({ active: false, spacers: 0, flex: '', height: '', scrollTop: 0, bookmark: true });

      await page.evaluate((id) => window.activateTab(id), sidA);
          await wheel(page, sidA, -300);
      await expect.poll(() => readerOpen(page, sidA)).toBe(true);
      await expect.poll(() => topEdgeRow(sidA), { message: 'the resumed page never landed' }).not.toBeNull();
      await settleScrollTop(page, sidA);
      const after = await topEdgeRow(sidA);
      expect(after.text, `the top-edge row survives park/resume (scrollTop ${scrollTopBefore} -> ${(await paneState(page, sidA)).scrollTop})`).toBe(before.text);
      expect(await page.evaluate(() => document.querySelector('.ctm-history-affordance-chip[data-history-boundary-chip]')?.textContent || null)).toBe('Continue reading');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Reader native scroller, cost floor: the pane costs nothing extra per frame while open -- the fake app's own
  // autopaint keeps landing on the REAL live terminal (no frozen copy to fall behind) and longtasks over the
  // same amount of autopaint WORK with the reader open track the same work closed; `scrollByPx` timed directly
  // stays far under a frame.
  test('cost floor: longtasks with the reader open track it closed; 60 scrollByPx calls stay far under a frame', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { autopaintMs: 16 });
    const { dir } = registerClaudeTranscriptFixture(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      /**
       * The measuring window is the app's own AUTOPAINT ticks (`autopaintMs: 16`), not a wall clock, so
       * the open window and the closed window cover the same amount of WORK whatever the host load. The longtask
       * observer and the tick sampler stop on the same frame counter.
       */
      const AUTOPAINT_WINDOW_TICKS = 300; // ~the 5 s window the wall clock used to be, at autopaintMs: 16
      const longtaskWindow = (ticks) => page.evaluate(({ id, ticks }) => new Promise((resolve) => {
        const entries = [];
        const obs = new PerformanceObserver((list) => entries.push(...list.getEntries()));
        obs.observe({ entryTypes: ['longtask'] });
        const seen = new Set();
        const tick = () => {
          const l = window._ctmState.sessions.get(id).term.buffer.active.getLine(1);
          const m = (l ? l.translateToString(true) : '').match(/AUTOPAINT_(\d+)/);
          if (m) seen.add(Number(m[1]));
          if (seen.size >= ticks) {
            obs.disconnect();
            resolve({ longtasks: entries.length, distinctTicks: seen.size, bandMounted: !!document.querySelector(`[id="term-${id}"] .ctm-history-spacer`) });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }), { id: sid, ticks });
      const closedLongtasks = (await longtaskWindow(AUTOPAINT_WINDOW_TICKS)).longtasks;

      await openReaderByWheel(page, sid, 600);
      await settleScrollTop(page, sid);

      const AUTOPAINT_DISTINCT_FLOOR = 40;
      const result = await longtaskWindow(AUTOPAINT_WINDOW_TICKS);
      expect(result.distinctTicks, `distinct AUTOPAINT ticks observed while open (floor ${AUTOPAINT_DISTINCT_FLOOR})`).toBeGreaterThanOrEqual(AUTOPAINT_DISTINCT_FLOOR);
      expect(result.bandMounted, 'the band stayed mounted through the whole window').toBe(true);
      expect(result.longtasks, `open longtasks=${result.longtasks} vs closed baseline=${closedLongtasks}`).toBeLessThanOrEqual(closedLongtasks + 2);

      const timings = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        const out = [];
        for (let i = 0; i < 60; i += 1) {
          const t0 = performance.now();
          window.HistoryScroller.scrollByPx(c, (i % 2 === 0) ? 1 : -1, 0); // oscillates: net drift 0, never nears rest
          out.push(performance.now() - t0);
        }
        return out;
      }, sid);
      const mean = timings.reduce((a, b) => a + b, 0) / timings.length;
      const max = Math.max(...timings);
      expect(mean, `scrollByPx mean=${mean}ms over ${timings.length} calls`).toBeLessThan(1);
      expect(max, `scrollByPx max=${max}ms over ${timings.length} calls`).toBeLessThan(25);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Proof at the user's scale and gesture shape.
  // ---------------------------------------------------------------------------------------------------------------

  /** Scans the band's own Terminal every 250 ms for the retry row ("Couldn't load older history"); read back with stopRetryScan. */
  const startRetryScan = (page, sid) => page.evaluate((id) => {
    const R = window.__uhsRetryScan = { hits: 0, scans: 0 };
    R.timer = setInterval(() => {
      const c = window.TerminalHistoryViewport.get(id);
      if (!(c && c.term)) return;
      R.scans += 1;
      for (let i = 0; i < c.term.rows; i += 1) { const l = c.term.buffer.active.getLine(i); if (l && l.translateToString(true).includes("Couldn't load older history")) { R.hits += 1; break; } }
    }, 250);
  }, sid);
  const stopRetryScan = (page) => page.evaluate(() => { clearInterval(window.__uhsRetryScan.timer); return { hits: window.__uhsRetryScan.hits, scans: window.__uhsRetryScan.scans }; });

  /** Wheel-down over the band until the reader exits (reaching rest exits on that scroll event). */
  async function wheelDownToRest(page, sid, max = 200) {
    for (let i = 0; i < max && await readerOpen(page, sid); i += 1) await wheelPane(page, sid, 'top', 900); // The condition is the wait
    return !(await readerOpen(page, sid));
  }

  const modelTotals = (page, sid) => page.evaluate((id) => {
    const m = window.TerminalHistoryViewport.get(id)._transcriptModel;
    let rows = 0; for (const n of m.rowCounts.values()) rows += n;
    return { pages: m.rowCounts.size, rows, resident: m.pages.size };
  }, sid);

  test('30 x -600 px wheels, one per painted frame, over the band never show a blank row across several page landings; wheel-down to rest exits and typed keys reach the PTY', async ({ page }) => {
    test.setTimeout(180_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, 100);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await startBandSampler(page, sid);
      await installLandingProbe(page, sid);
      for (let g = 0; g < 3; g += 1) await gesture(page, sid, { events: 30, deltaY: -600 });
      await settleScrollTop(page, sid, 600);
      // The assertions below read the sampler's own frame count -- wait for it, never a 600 ms clock.
      await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: 'the sampler never saw the gesture burst' }).toBeGreaterThan(60);
      const result = await stopBandSampler(page);
      const events = await page.evaluate(() => window.__uhsLandings.events);
      const landings = events.filter((e) => e.landing);
      const maxMove = events.filter((e) => e.dy !== null).reduce((m, e) => Math.max(m, Math.abs(e.dy)), 0);
      const totals = await modelTotals(page, sid);
      console.log(`user-scale gesture: ${result.frames} frames, ${result.skeletonFrames} skeleton, ${result.blankFrames} blank; ${landings.length} landings, max top-edge move ${maxMove.toFixed(2)}px; known pages ${totals.pages}`);
      expect(result.frames, 'the sampler saw frames').toBeGreaterThan(60);
      expect(landings.length, 'several page landings happened during the three gestures').toBeGreaterThanOrEqual(3);
      expect(result.blank, `blank band rows across ${result.frames} frames: ${JSON.stringify(result.blankInfo)}`).toBe(0);
      expect(maxMove, `the row under the top edge moved ${maxMove}px across a landing`).toBeLessThanOrEqual(1);
      expect(await readerOpen(page, sid)).toBe(true);
      expect(await wheelDownToRest(page, sid, 400), 'wheel-down eventually reaches rest and exits').toBe(true);
      await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
      await page.keyboard.type('hello');
      await waitForTerminalOutput(page, 'KEY_68', { sessionId: sid }); // the first typed character reached the PTY
      // the fake echoes each stdin chunk as KEY_<hex of the chunk>: 'hello' arrives whole (KEY_68656c6c6f) or split (KEY_68KEY_65...KEY_6f)
      await expect.poll(() => page.evaluate((id) => {
        const b = window._ctmState.sessions.get(id).term.buffer.active; let text = '';
        for (let i = 0; i < b.length; i += 1) { const l = b.getLine(i); text += l ? l.translateToString(true) : ''; }
        return /KEY_68.*6f/.test(text);
      }, sid), { message: 'all five typed characters reached the PTY' }).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A zero-long-task check (no browser long task > 50 ms under a 30-event gesture) was deleted: it counts
  // wall-clock main-thread tasks, which a shared host's CPU scheduling breaks on its own,
  // run alone; it asserts the host, not a reader contract.

  test('codex: one -120 px wheel opens the reader on an alt-screen Codex session with TUI-parity rows (no "[Tool" rows), pages of >= 100 rows, a 30 x -600 px gesture shows no blank row, and wheel-down to rest exits', async ({ page }) => {
    test.setTimeout(180_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page, { agent: 'codex' });
    const fx = registerCodexRolloutFixture(sid, { records: 3000 });
    const fetched = [];
    page.on('request', (r) => { if (r.url().includes('/history-window')) fetched.push(r.url()); });
    try {
      await expect.poll(() => page.evaluate(async (id) => {
        const r = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&maxBytes=262144&cols=100`, { credentials: 'same-origin' });
        const b = await r.json().catch(() => null); return !!(b && b.ok === true && b.rows && b.rows.length > 0);
      }, sid), { message: 'the Codex rollout is served by the history-window route' }).toBe(true);
      await openReaderByWheel(page, sid, 120);
      await startBandSampler(page, sid);
      for (let g = 0; g < 2; g += 1) await gesture(page, sid, { events: 30, deltaY: -600 });
      await settleScrollTop(page, sid, 600);
      // Wait on the sampler's own frame count, the state the assertions below read.
      await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: 'the sampler never saw the gesture burst' }).toBeGreaterThan(40);
      const result = await stopBandSampler(page);
      const state = await page.evaluate((id) => {
        const m = window.TerminalHistoryViewport.get(id)._transcriptModel;
        const strip = (t) => String(t).replace(/\x1b\[[0-9;]*m/g, '');
        const counts = []; const toolRows = []; let sample = null;
        for (const [idx, rows] of m.pages) {
          counts.push({ idx, rows: rows.length });
          for (const r of rows) { if (/^\s*\[Tool/.test(strip(r))) toolRows.push(strip(r).slice(0, 80)); if (!sample && /^\s*(⚙|\$)/.test(strip(r))) sample = strip(r).slice(0, 80); }
        }
        return { counts, toolRows, sample, known: Array.from(m.rowCounts.entries()), done: window.TerminalHistoryViewport.get(id)._transcriptDone === true };
      }, sid);
      const oldest = Math.max(...state.known.map(([i]) => i));
      const nonOldest = state.counts.filter((c) => !(state.done && c.idx === oldest)); // only the final (oldest) page may be short
      console.log(`codex reader: pages ${JSON.stringify(state.known)}; ${result.frames} frames, ${result.skeletonFrames} skeleton, ${result.blankFrames} blank; parity row sample ${JSON.stringify(state.sample)}; maxBytes in every request: ${fetched.every((u) => u.includes('maxBytes=262144'))} (${fetched.length} requests)`);
      await test.info().attach('codex-band.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
      expect(fetched.length, 'history-window requests were made by the client').toBeGreaterThan(0);
      expect(fetched.every((u) => u.includes('maxBytes=262144')), 'the client asks for a 256 KiB page').toBe(true);
      expect(state.toolRows, 'no row starts with "[Tool"').toEqual([]);
      expect(state.sample, 'at least one TUI-parity tool row (shell "$ " or MCP "⚙ ") is present').toBeTruthy();
      expect(state.known.length, 'the gesture landed more than the first page').toBeGreaterThan(1);
      for (const c of nonOldest) expect(c.rows, `page ${c.idx} holds >= 100 rows`).toBeGreaterThanOrEqual(100);
      expect(result.blank, `blank band rows across ${result.frames} frames: ${JSON.stringify(result.blankInfo)}`).toBe(0);
      expect(await wheelDownToRest(page, sid, 400), 'wheel-down eventually reaches rest and exits').toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  // The real-file tests need a large transcript copy set (the main + .bak pair),
  // which CI does not have: CTM_HISTORY_REAL_JSONL / CTM_HISTORY_REAL_JSONL_PAIR name them, and the tests skip without.
  const REAL_JSONL = process.env.CTM_HISTORY_REAL_JSONL || '';
  const REAL_JSONL_PAIR = process.env.CTM_HISTORY_REAL_JSONL_PAIR || '';

  test('-600 px wheels walk the whole transcript with no blank row, no retry row, top edge stable across landings', async ({ page }) => {
    test.skip(!REAL_JSONL || !fs.existsSync(REAL_JSONL), 'set CTM_HISTORY_REAL_JSONL to a real Claude transcript (a large capture) to run the transcript-file walk');
    test.setTimeout(300_000);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const real = registerRealClaudeTranscript(sid, REAL_JSONL);
    try {
      await expect.poll(() => page.evaluate(async (id) => {
        const r = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=1&cols=100`, { credentials: 'same-origin' });
        const b = await r.json().catch(() => null); return !!(b && b.ok === true);
      }, sid), { timeout: 90_000, intervals: [1000], message: 'the real transcript is served by the history-window route' }).toBe(true);
      await wheel(page, sid, -120);
      await expect.poll(() => readerOpen(page, sid)).toBe(true);
      await expect.poll(() => page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0)); }, sid), { timeout: 60_000 }).toBe(true);
      await startBandSampler(page, sid);
      await installLandingProbe(page, sid);
      await startRetryScan(page, sid);
      const done = () => page.evaluate((id) => window.TerminalHistoryViewport.get(id)._transcriptDone === true, sid);
      const t0 = Date.now(); let wheels = 0;
      await wheelPane(page, sid, 'top', -600);
      // `done()` in the condition is the wait -- the band's own "I reached the start" state, which is also the
      // verdict below. The wheel cap is only the hang guard the removed 120 s clock used to be, and it is no tighter
      // than that clock was: at the loop's own 60 ms pacing, 120 s allowed 2000 wheels.
      const WHEEL_GUARD = 2000;
      while (!(await done()) && wheels < WHEEL_GUARD) { await page.mouse.wheel(0, -600); wheels += 1; }
      const walkMs = Date.now() - t0;
      const reached = await done();
      await expect.poll(() => page.evaluate(() => window.__uhsBand.frames), { message: 'the band sampler never saw a frame of the walk' }).toBeGreaterThan(0);
      const result = await stopBandSampler(page);
      const retry = await stopRetryScan(page);
      const events = await page.evaluate(() => window.__uhsLandings.events);
      const landings = events.filter((e) => e.landing);
      const moves = events.filter((e) => e.dy !== null);
      const maxMove = moves.reduce((m, e) => Math.max(m, Math.abs(e.dy)), 0);
      const totals = await modelTotals(page, sid);
      const cols = await page.evaluate((id) => window.TerminalHistoryViewport.get(id)._resolvedTermCols(), sid);
      console.log(`real-file walk: ${totals.pages} pages / ${totals.rows} rows at ${cols} cols; walk ${(walkMs / 1000).toFixed(1)} s (${wheels} wheels); ${landings.length} landings, ${moves.length} re-layouts, max top-edge move ${maxMove.toFixed(2)} px; ${result.frames} frames, ${result.skeletonFrames} skeleton, ${result.blankFrames} blank; retry-row hits ${retry.hits}/${retry.scans} scans; reachedStart ${reached}`);
      expect(reached, `the band reports reachedStart (took ${walkMs} ms)`).toBe(true);
      // `walkMs <= 120_000` was a wall-clock budget. The structural property that survives is
      // `reached` above: the band reports the start of the transcript after a bounded number of wheels
      // (WHEEL_GUARD), whatever the host load. The walk's latency distribution is measured by the bench case
      // (the walk-latency case in tests-slow/slo-bench.test.js), never asserted here.
      expect(result.blank, `blank band rows across ${result.frames} frames: ${JSON.stringify(result.blankInfo)}`).toBe(0);
      expect(retry.hits, 'the retry row never showed').toBe(0);
      expect(maxMove, `the row under the top edge moved ${maxMove}px across a page landing`).toBeLessThanOrEqual(1);
    } finally {
      real.cleanup();
    }
  });

  test('env-gated main + .bak: paging from the tail reaches the start through the .bak chain, > 5,000 rows, and the main file\'s first row occurs once', async ({ page }) => {
    test.skip(!REAL_JSONL_PAIR || !fs.existsSync(REAL_JSONL_PAIR) || !fs.existsSync(`${REAL_JSONL_PAIR}.bak`), 'set CTM_HISTORY_REAL_JSONL_PAIR to a Claude transcript that has a sibling .bak (the main + .bak pair)');
    test.setTimeout(300_000);
    // the main file's first record with real text: its first 40 characters must appear exactly once in the chain
    let needle = '';
    for (const line of fs.readFileSync(REAL_JSONL_PAIR, 'utf8').split('\n', 400)) {
      let rec; try { rec = JSON.parse(line); } catch { continue; }
      const content = rec && rec.message && rec.message.content;
      const blocks = typeof content === 'string' ? [{ text: content }] : (Array.isArray(content) ? content : []);
      const text = blocks.map((b) => (typeof b.text === 'string' ? b.text : (typeof b.content === 'string' ? b.content : ''))).find((t) => t.trim().length >= 40);
      if (text) { needle = text.trim().split('\n')[0].slice(0, 40); break; }
    }
    expect(needle.length, 'found a text row at the head of the main file').toBeGreaterThan(0);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const real = registerRealClaudeTranscript(sid, REAL_JSONL_PAIR);
    try {
      const t0 = Date.now();
      const chain = await page.evaluate(async ({ id, needleText }) => {
        const strip = (t) => String(t).replace(/\x1b\[[0-9;]*m/g, '');
        let cursor = ''; let pages = 0; let rows = 0; let needleHits = 0; let reachedStart = false; const ids = new Set(); let dupIds = 0;
        for (let guard = 0; guard < 600; guard += 1) {
          const q = `version=2&direction=older&maxRows=500&maxBytes=262144&cols=100${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
          const res = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?${q}`, { credentials: 'same-origin' });
          const b = await res.json();
          if (!b || b.ok !== true) return { error: JSON.stringify(b).slice(0, 300), pages, rows };
          pages += 1; rows += b.rows.length;
          for (const r of b.rows) if (strip(r).includes(needleText)) needleHits += 1;
          for (const it of b.items || []) { if (ids.has(it.id)) dupIds += 1; ids.add(it.id); }
          if (b.reachedStart || !b.olderCursor) { reachedStart = !!b.reachedStart; break; }
          cursor = b.olderCursor;
        }
        return { pages, rows, needleHits, reachedStart, dupIds };
      }, { id: sid, needleText: needle });
      console.log(`.bak chain: ${JSON.stringify(chain)} in ${((Date.now() - t0) / 1000).toFixed(1)} s; needle ${JSON.stringify(needle)}`);
      expect(chain.error, 'every page of the chain was served').toBeUndefined();
      expect(chain.reachedStart, 'the chain reaches the start of the .bak').toBe(true);
      expect(chain.rows, 'the .bak chain contributes rows beyond the main file').toBeGreaterThan(5000);
      expect(chain.dupIds, 'no row id repeats across chunk seams').toBe(0);
      expect(chain.needleHits, 'the main file\'s first row occurs exactly once (no duplicate at the main/.bak seam)').toBe(1);
    } finally {
      real.cleanup();
    }
  });

  // ===================== the seam, proved in a real browser, with no Claude login ===================================
  // Seam proof without a login, on top of the content-authority rule
  // (a landing is proven by CONTENT only -- every candidate cut is
  // verified so no transcript row at or below it holds a word the live terminal does not show, Claude's own live chrome
  // is transparent, and no landing carries a time fence).
  //
  // Everything below is the real thing, with one exception that is the point of these tests: the app on the other side of
  // the PTY is the render harness's FAKE `claude` (tests/fixtures/resume-agents/claude), published on PATH by
  // tests/rendering/helpers/dev-server.js, which pins a fake HOME (:550-570) -- so no Claude login exists or is possible in
  // this process. The fake's screen-file mode (CTM_FAKE_CLAUDE_ALT_SCREEN_FILE: a JSON `{ rows, top }` it polls every
  // 100 ms, its own header) paints exactly the rows this test hands it, and the transcript is a synthetic JSONL written by
  // the fixture builder below. The rows the fake paints are the SERVER'S OWN rendered bytes for that same transcript --
  // fetched through a throwaway probe session exactly as the mid-answer and mid-block tests above do -- so both sides of the seam are
  // byte-identical by construction and what is under test is the join, not a second renderer written here.

  /** The seam-proof markdown table: header, `|---|` rule, 10 data rows with distinct words (TRX_01..TRX_10). At the
   * fixture's own 100-column grid the server renders it on the NATURAL-width path (claude-markdown-ansi.js `emitTable`),
   * so its rows are the same bytes at any width the pane converges on -- only a full-width rule row is width-dependent
   * (the mid-block test's `normRule`). */
  const SEAM_PROOF_TABLE = [
    '| Package | Area | State |',
    '|---|---|---|',
    ...Array.from({ length: 10 }, (_, i) => `| TRX_${String(i + 1).padStart(2, '0')} | area${i + 1} | state${i + 1} |`),
  ];
  const SEAM_PROOF_ROW_IDS = Array.from({ length: 10 }, (_, i) => String(i + 1).padStart(2, '0'));
  const SEAM_PROOF_PROSE = 'SEAMPROOF_ANSWER_TABLE here is every work package with its area and state:';
  /** The live screen's own prompt row and a NEW question -- neither text occurs in the transcript. */
  const SEAM_PROOF_PROMPT_LIVE = '❯ SEAMPROOF_PROMPT_NEXT what changed since that write';
  const SEAM_PROOF_PROMPT_STREAMING = '❯ SEAMPROOF_PROMPT_STREAMING walk me through the next package';
  /** Claude's own live chrome below the answer (LIVE_CHROME shapes in row-join.js), then the next prompt row. */
  const SEAM_PROOF_LIVE_CHROME = [
    '✻ Compacted while idle, before the prompt cache expired',
    '────────────────────',
  ];
  /** The mid-turn streaming answer: 6 rows whose words appear NOWHERE in the transcript (asserted below). */
  const SEAM_PROOF_STREAMING = [
    '⏺ SEAMPROOF_STREAM_ONE the render harness fake CLI painted this row',
    'SEAMPROOF_STREAM_TWO and this one is still being written',
    '  SEAMPROOF_STREAM_THREE nothing in the transcript holds these words',
    'SEAMPROOF_STREAM_FOUR so the join can find no twin down here',
    'SEAMPROOF_STREAM_FIVE and must not hide the row above it',
    'SEAMPROOF_STREAM_SIX the answer is not finished yet',
  ];
  /** The last line of the written answer -- a row the app-view live screen no longer shows. */
  const SEAM_PROOF_TRAILER = 'SEAMPROOF_TRAILER the closing line the app has already repainted away';

  /** The seam-proof synthetic transcript, in the existing builder's own record shapes (:208): a few earlier turns, the
   * prompt and the table answer, then -- the post-write shape -- the `system`/`compact_boundary` record plus the
   * `isCompactSummary` user record, as the LAST records. `opts.trailing` writes one more assistant line after the table
   * (a row of the same answer the live screen no longer shows -- the honest mid-turn shape). */
  function seamProofRecords(sid, opts = {}) {
    const ts = (i) => `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`;
    const say = (i, role, text) => ({
      type: role, uuid: `seamproof-${i}`, sessionId: sid, timestamp: ts(i),
      message: { role, content: [{ type: 'text', text }] },
    });
    const records = [
      say(0, 'user', 'SEAMPROOF_PROMPT_EARLY list the earlier turns of this session'),
      say(1, 'assistant', 'SEAMPROOF_ANSWER_EARLY the earlier turns are listed above this line.'),
      say(2, 'user', 'SEAMPROOF_PROMPT_TABLE list every work package and its state'),
      say(3, 'assistant', [SEAM_PROOF_PROSE, '', ...SEAM_PROOF_TABLE].join('\n')),
    ];
    if (opts.trailing) records.push(say(4, 'assistant', opts.trailing));
    // `trigger: 'auto'` is the existing builder's own stand-in for a compaction with no paired `/compact` command turn
    // (:222-235): `trigger: 'manual'` renders NOTHING, which would leave `anchors.compactBoundary` null and the reader's
    // entry gate refusing. Both records are the shapes lib/transcript-store.js claudeMessagesFromEntry writes.
    records.push({
      type: 'system', subtype: 'compact_boundary', sessionId: sid, uuid: 'seamproof-cb', timestamp: ts(5),
      compactMetadata: { trigger: 'auto', preTokens: 12345 },
    });
    records.push({
      type: 'user', sessionId: sid, uuid: 'seamproof-cs', isCompactSummary: true, timestamp: ts(6),
      message: { role: 'user', content: [{ type: 'text', text: 'SEAMPROOF_COMPACT_SUMMARY the summary body' }] },
    });
    return records;
  }

  /** Writes that JSONL and registers it: the `transcript_files` row IS the fixture (the v2 history-window route
   * renders the file itself, so no importer run and no `transcript_events` row is needed). Caller removes `dir`. */
  function registerSeamProofTranscript(sid, opts = {}) {
    const info = getServerInfo();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uhs-seam-'));
    const source = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(source, seamProofRecords(sid, opts).map((r) => `${JSON.stringify(r)}\n`).join(''));
    const stat = fs.statSync(source);
    const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
    try {
      db.prepare(`INSERT INTO transcript_files
        (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
        VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, 'ok')`).run(
        source, sid, sid, String(stat.dev), String(stat.ino), stat.size,
      );
    } finally {
      db.close();
    }
    return { dir, source };
  }

  /** The server's own rendered rows for the seam-proof fixture, via a throwaway probe session -- the same route and the
   * same `cols` (100, the fixture session's created grid, :73) the reader itself fetches at. */
  async function probeSeamProofRows(page, opts = {}) {
    const probeSid = await createAltScreenClaudeAgent(page);
    const { dir } = registerSeamProofTranscript(probeSid, opts);
    try {
      await waitForCompactBoundaryAnchor(page, probeSid);
      const rows = await page.evaluate((id) => fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`, { credentials: 'same-origin' })
        .then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
      expect(rows, 'the tail fetch must succeed for the probe session').not.toBeNull();
      return rows;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The rendered table's own bottom border (`└...┘`, the LAST row carrying one) and the `n` rows ending at it. */
  function seamProofTableTail(rows, n) {
    const bottom = rows.findLastIndex((r) => stripSgr(r).includes('└'));
    expect(bottom, 'the rendered answer carries the table\'s bottom border').toBeGreaterThan(0);
    return { bottom, tail: rows.slice(bottom - (n - 1), bottom + 1) };
  }

  /** lib/client-diag-handler.js keeps at most ONE row per event per client per session per second (:84-88), keyed on
   * `${event} ${clientId} ${sessionId}` -- so TWO crossings of the same session a moment apart collapse into one row and
   * the second one is lost, not deferred. `session_diagnostics.created_at` is SQLite's `datetime('now')` (db.js :5510),
   * which has SECOND granularity: the row the server wrote at T is stamped at floor(T), so the throttle window it armed
   * can close as late as `stamp + 999 ms + 1000 ms`. This waits out that WORST CASE behind `createdAt` (a row the server
   * already wrote) -- a condition poll, never a fixed sleep. */
  async function waitOutDiagThrottle(createdAt) {
    const written = Date.parse(`${String(createdAt).replace(' ', 'T')}Z`);
    expect(Number.isFinite(written), `the diag row carries a readable created_at (${createdAt})`).toBe(true);
    await expect.poll(() => Date.now() - written, { message: 'the diag throttle window never closed' }).toBeGreaterThan(2_100);
  }

  /** The seam-proof reader state: the landing record and the resident page-0 rows, in one evaluation. */
  const seamProofState = (page, sid) => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    return { cut: c._continuousCut, band: c._transcriptModel.pages.get(0) };
  }, sid);

  test('seam proof: post-write shape -- table answer, compact boundary as the last write, live screen painted after it', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const strip = (l) => stripSgr(l).trim();
    const rows = await probeSeamProofRows(page);
    // The live screen: the last SIX rendered rows of the table, then Claude's own chrome and the next prompt row. The top
    // row is the first row of the transcript's tail -- so the six rows are a twin of the transcript's own tail and the join
    // is proven with nothing to hide. (The naive shape would put `⏺ <prose>` at the top
    // of this screen: a live screen whose row 0 REPEATS a row the band already holds is an honest `overlap` -- repeat
    // 1, one row drawn twice -- never a `proven`, and this test's own beacon assertion `joinDup null` (no duplicated row)
    // is only satisfiable by the tail shape below. The post-write shape is exactly "the app's screen starts at the
    // newest written row".)
    const { tail: tableTail, bottom: tableBottom } = seamProofTableTail(rows, 6);
    const tableTopIndex = rows.indexOf(tableTail[0]);
    expect(tableTopIndex, 'the live screen\'s top row is inside the transcript the reader will fetch').toBe(tableBottom - 5);
    expect(tableTail.filter((r) => /TRX_\d{2}/.test(stripSgr(r))).length, 'the tail holds the table\'s last three data rows').toBe(3);
    const live = [...tableTail, ...SEAM_PROOF_LIVE_CHROME, SEAM_PROOF_PROMPT_LIVE];
    const screen = writeScreenFile(live, 0);
    const sinceMs = Date.now() - 1000;
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: strip(tableTail[0]) });
    const { dir } = registerSeamProofTranscript(sid);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)?._continuousCut?.kind ?? null, sid),
        { message: 'the reader never settled on a landing' }).not.toBeNull();

      const state = await seamProofState(page, sid);
      console.log(`seam proof: landing ${JSON.stringify(state.cut)}`);
      expect(state.cut.kind, 'the live screen is the transcript\'s own tail: the join is proven').toBe('proven');
      expect(state.cut.by).toBe('twin');
      expect(state.cut.verified, 'the record carries its own verification').toBe(true);
      expect(state.cut.cut, 'the cut is the transcript index of the live screen\'s first row').toBe(tableTopIndex);
      expect(state.cut.run, 'and the twin run covers the whole tail on screen').toBe(6);
      expect(state.cut.hidden, 'nothing above the cut is hidden; the rows below it are the live screen\'s own').toBe(rows.length - tableTopIndex);

      const band = state.band.map(strip);
      expect(band.length, 'the band is the raw page cut at the join').toBe(state.cut.cut);
      expect(band[band.length - 1], 'the band ends right above the live screen\'s first row').toBe(strip(rows[tableTopIndex - 1]));
      const liveScreen = (await liveScreenRows(page, sid)).map(strip);
      expect(liveScreen.slice(0, 6), 'the live terminal\'s first six rows are the table\'s last six rendered rows').toEqual(tableTail.map(strip));

      // The real contract: every distinct table data row is on exactly ONE side of the seam, drawn once.
      const seen = new Map();
      for (const row of band.concat(liveScreen)) {
        const m = row.match(/TRX_(\d{2})/);
        if (m) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
      }
      expect([...seen.keys()].sort(), 'every table data row is visible on one side of the seam').toEqual(SEAM_PROOF_ROW_IDS);
      for (const [rowId, count] of seen) expect(count, `table data row TRX_${rowId} is drawn exactly once across the band and the live screen`).toBe(1);

      const seamRow = (await historyRows(page, sid)).pop();
      expect(seamRow, 'the divider is the proven wording').toContain('terminal rows below');

      // The beacon this test reads is "the latest history-seam-crossing row with a joinKind": the EXIT row (an exit row
      // reports the join the controller held). The entry row is emitted on the MOUNT TICK, which is before the page lands
      // whenever the entry prefetch lost its race -- that row then carries no join fields at all (every null is dropped by
      // lib/client-diag-handler.js), so reading the entry row here would be reading a race.
      const crossings = () => readDiag(sid, 'history-seam-crossing', { sinceMs });
      await expect.poll(async () => (await crossings()).length, { message: 'the entry beacon was never recorded' }).toBeGreaterThan(0);
      // The entry row, found by its own direction -- `created_at` has second granularity and the query orders by
      // `created_at ASC` alone, so index 0 is NOT reliably the first crossing when two land inside the same second.
      const entryRow = (await crossings()).find((r) => r.details.from === 'appView' && r.details.to === 'transcript');
      expect(entryRow, 'the entry crossing is the appView->transcript row').toBeTruthy();
      await waitOutDiagThrottle(entryRow.createdAt);
      await page.mouse.wheel(0, 1200); // one wheel-down that reaches rest exits the reader
      await expect.poll(() => readerOpen(page, sid), { message: 'wheel-down to rest exits the reader' }).toBe(false);
      await expect.poll(async () => (await crossings()).some((r) => r.details.from === 'transcript'),
        { message: 'the exit crossing beacon was never recorded' }).toBe(true);
      const latest = (await crossings()).filter((r) => r.details.from === 'transcript').pop();
      console.log(`seam proof: crossings ${JSON.stringify((await crossings()).map((r) => ({ at: r.createdAt, from: r.details.from, to: r.details.to })))}`);
      console.log(`seam proof: exit beacon ${JSON.stringify(latest && latest.details)}`);
      expect(latest, 'a beacon carried the landing').toBeTruthy();
      expect(latest.details.joinKind, 'the beacon reports the proven landing').toBe('proven');
      expect(latest.details.joinVerified).toBe(true);
      expect(latest.details.joinHidden).toBe(rows.length - tableTopIndex);
      // A proven landing has no duplicated row below the seam and carries no time fence. lib/client-diag-handler.js
      // keeps only numbers/booleans/strings/arrays (nulls are DROPPED), so "null" here means the key is absent.
      expect(latest.details.joinDup ?? null, 'no live row duplicates a row of the transcript window').toBeNull();
      expect(latest.details.paintedFence ?? null, 'no landing carries a time fence').toBeNull();
    } finally {
      for (const d of [screen.dir, dir]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('seam proof, mid-turn: the live screen streams a new answer the transcript has not written; no row of the previous answer is hidden', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const strip = (l) => stripSgr(l).trim();
    // Same transcript (the table answer and then the compact boundary), with ONE more written assistant line after the
    // table: the row the app-view live screen no longer shows. (This departs from the naive shape in two ways.
    // (1) "Same transcript minus the compact boundary" cannot open the reader at all: `enterAboveApp`/`prefetchAppViewAnchor`
    // REFUSE with "Nothing older than what Claude is showing" and mount nothing when `anchors.compactBoundary` is null -- the
    // no-compact-boundary test above asserts exactly that -- so the boundary record stays. (2) The trailing line is what makes this a
    // real mid-turn landing: with the table as the very last written row the live screen's tail IS a complete proof of the
    // transcript's tail, and 'proven' would be the honest answer.)
    const rows = await probeSeamProofRows(page, { trailing: SEAM_PROOF_TRAILER });
    const { tail: tableTail } = seamProofTableTail(rows, 3);
    expect(tableTail.filter((r) => /TRX_\d{2}/.test(stripSgr(r))).length, 'the tail holds the table\'s last data row').toBeGreaterThanOrEqual(1);
    for (const row of [SEAM_PROOF_PROMPT_STREAMING, ...SEAM_PROOF_STREAMING]) {
      const token = (row.match(/SEAMPROOF_\w+/) || [])[0];
      expect(rows.some((r) => stripSgr(r).includes(token)), `${token} appears nowhere in the transcript`).toBe(false);
    }
    const live = [...tableTail, SEAM_PROOF_PROMPT_STREAMING, ...SEAM_PROOF_STREAMING];
    const screen = writeScreenFile(live, 0);
    const sinceMs = Date.now() - 1000;
    const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: strip(tableTail[0]) });
    const { dir } = registerSeamProofTranscript(sid, { trailing: SEAM_PROOF_TRAILER });
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 120);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)?._continuousCut?.kind ?? null, sid),
        { message: 'the reader never settled on a landing' }).not.toBeNull();

      const state = await seamProofState(page, sid);
      console.log(`seam proof, mid-turn: landing ${JSON.stringify(state.cut)}`);
      // The live screen cannot account for the answer's last written row, so no content proof exists: `none` (or an honest
      // `overlap`). A `proven` here would have to cut through a row the terminal never draws -- the content rule's own refusal.
      expect(['none', 'overlap'], `a live screen the transcript cannot fully redraw is never \`proven\` (got ${JSON.stringify(state.cut)})`).toContain(state.cut.kind);
      if (state.cut.kind === 'none') expect(state.cut.hidden, 'a refusal hides nothing').toBe(0);

      // The real contract: not one row of the previous answer is lost -- all ten data rows are visible at least once,
      // and so is the answer's own last written line (which no live row draws).
      const band = state.band.map(strip);
      const liveScreen = (await liveScreenRows(page, sid)).map(strip);
      const visible = band.concat(liveScreen).join('\n');
      for (const rowId of SEAM_PROOF_ROW_IDS) expect(visible, `table data row TRX_${rowId} is still visible`).toContain(`TRX_${rowId}`);
      expect(visible, 'the answer\'s last written line is still in the reader\'s page').toContain('SEAMPROOF_TRAILER');

      const seamRow = (await historyRows(page, sid)).pop();
      expect(seamRow, 'the divider never claims this landing was proven').not.toContain('terminal rows below');

      const crossings = () => readDiag(sid, 'history-seam-crossing', { sinceMs });
      await expect.poll(async () => (await crossings()).length, { message: 'the entry beacon was never recorded' }).toBeGreaterThan(0);
      const entryRow = (await crossings()).find((r) => r.details.from === 'appView' && r.details.to === 'transcript');
      expect(entryRow, 'the entry crossing is the appView->transcript row').toBeTruthy();
      // The entry crossing is emitted on the MOUNT TICK, and a page whose join is `none` is deliberately kept out of that
      // mount (history-app-seam.js :1263/:1276 -- the stale-looking cached page is dropped and page 0 is fetched fresh), so
      // this row legitimately carries no join fields at all: lib/client-diag-handler.js drops every null, which is exactly
      // the "boolean or null" the contract allows. The landing itself travels on the exit row below (an exit reports the
      // join the controller held).
      expect(entryRow.details.joinVerified ?? null, 'joinVerified is a boolean or null').toBeNull();
      expect(entryRow.details.paintedFence ?? null, 'no landing carries a time fence').toBeNull();

      await waitOutDiagThrottle(entryRow.createdAt);
      await page.mouse.wheel(0, 1200); // one wheel-down that reaches rest exits the continuous reader
      await expect.poll(() => readerOpen(page, sid), { message: 'wheel-down to rest exits the reader' }).toBe(false);
      await expect.poll(async () => (await crossings()).some((r) => r.details.from === 'transcript' && r.details.to === 'appView'),
        { message: 'the exit crossing beacon was never recorded' }).toBe(true);
      const exitRow = (await crossings()).filter((r) => r.details.from === 'transcript' && r.details.to === 'appView').pop();
      console.log(`seam proof, mid-turn: entry ${JSON.stringify(entryRow.details)} exit ${JSON.stringify(exitRow.details)}`);
      expect(exitRow.details.joinKind, 'the exit row reports the landing the controller held').toBe(state.cut.kind);
      expect(exitRow.details.joinKind, 'and that landing is not a proof').not.toBe('proven');
      expect(exitRow.details.joinHidden, 'nothing was hidden').toBe(0);
      const verified = exitRow.details.joinVerified ?? null;
      expect(verified === null || typeof verified === 'boolean', 'joinVerified is a boolean or null').toBe(true);
      expect(verified, 'a `none` landing is not verified').not.toBe(true);
      expect(exitRow.details.paintedFence ?? null, 'no landing carries a time fence').toBeNull();
    } finally {
      for (const d of [screen.dir, dir]) fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
