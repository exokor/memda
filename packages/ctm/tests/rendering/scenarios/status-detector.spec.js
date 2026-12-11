// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getServerInfo } = require('../helpers/dev-server');
const { fakeAgentNodePath } = require('../helpers/fake-agent-node');
const {
  openCTM,
  createSession,
  getTerminalText,
  waitForTerminalOutput,
  switchTab,
  installRenderIsolation,
  getBaseURL,
} = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

installRenderIsolation(test);

// helpers/fake-agent-node.js: the classic bare `node` symlink is the right shape for a
// codex/claude-classified launch only until CTM appends its own argv (`--plugin-dir`
// for every claude launch), which node rejects outright. The shim drops that pair and execs the
// scenario's own Node args, so the fixture stays deterministic. A per-run mkdtemp directory also
// replaces the old fixed `os.tmpdir()/ctm-fake-*-node` path, which two concurrent runs shared.
function fakeCodexNodePath() {
  return fakeAgentNodePath(getServerInfo().dataDir, 'status-codex-', 'ctm-fake-codex-node');
}

function fakeClaudeNodePath(script) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-choice-claude-'));
  const target = path.join(directory, 'ctm-fake-claude-node');
  // Keep injected Claude options in script argv so Node never interprets them.
  fs.writeFileSync(target, `#!${process.execPath}\n`
    + 'process.stdout.write("__CLAUDE_FIXTURE_OPTION_NAMES__" + JSON.stringify(process.argv.slice(2).filter(arg => arg.startsWith("--")).map(arg => arg.split("=")[0])) + "\\n");\n'
    + script, { mode: 0o755 });
  return target;
}

// The contract is cls==='running'; the source only has to belong to the SSOT's running-evidence vocabulary (the server's ledger verdict reasons, e.g. probable:* / turn:*), not one incidental label.
const RUNNING_EVIDENCE_SOURCE_RE = /^(server-phase:|authoritative:|turn-open:|bus:running|server-working|stream$|terminal-busy|codex-running-hold|provider-running-hold|recent-(output|input)|activation-preserved)/;

// Test-side instrumentation: a compact log of every status-bearing WS message (the
// `sessions` list carries the server phase; session-status / session-activity carry the
// authoritative pushes) so a failing status assertion names the push that produced the
// state instead of a bare "expected running, got idle".
// `sessions`/`sessions-delta` are logged by the session-list observer below (which rebuilds the
// full row set from the delta), so the raw wrapper must not log them a second time.
const WS_LOG_SKIP = ['frame', 'snapshot', 'output', 'history', 'files-changed', 'heartbeat', 'pong', 'cursor', 'sessions', 'sessions-delta'];
async function installWsStatusLog(page) {
  // The server list is now
  // a `sessions-delta` after the page's first full frame, so it is read through the client's own
  // delta reconstruction. The observer is installed as its own init script FIRST, so its cursor is
  // seeded by the same first full list the page's own cursor starts from.
  await installSessionListObserver(page);
  await page.addInitScript((skip) => {
    window.__ctmWsLog = [];
    window.__ctmSessionListObserver.onFrame((message) => {
      const log = window.__ctmWsLog;
      const at = Date.now();
      if (!Array.isArray(message.sessions)) return;
      for (const s of message.sessions) log.push({ t: 'sessions', id: s.id, ls: s.liveStatus, ph: s.phase, ps: s.phaseSource, pr: s.phaseReason, at });
      if (log.length > 4000) log.splice(0, log.length - 4000);
    });
    const skipSet = new Set(skip);
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = function(...args) {
      const ws = new NativeWebSocket(...args);
      ws.addEventListener('message', (e) => {
        let m;
        try { m = JSON.parse(String(e.data)); } catch { return; }
        if (!m || skipSet.has(m.type)) return;
        const log = window.__ctmWsLog;
        const at = Date.now();
        if (m.type === 'session-activity' && Array.isArray(m.sessions)) {
          for (const e of m.sessions) log.push({ t: 'session-activity', id: e.id, st: e.status, ph: e.phase, ps: e.phaseSource, wf: e.waitingForInput, wr: e.waitingReason, at });
        } else if (m.type === 'session.status') {
          log.push({ t: 'session.status', id: m.id || m.sessionId, st: m.status || m.liveStatus, rs: m.reason, at });
        } else {
          log.push({ t: m.type, id: m.id || m.sessionId, st: m.status || m.liveStatus, ph: m.phase, rs: m.reason || m.statusReason, at });
        }
        if (log.length > 4000) log.splice(0, log.length - 4000);
      });
      return ws;
    };
    Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  }, WS_LOG_SKIP);
}

function wsLogFor(page, sid, limit = 40) {
  return page.evaluate(({ sid, limit }) => (window.__ctmWsLog || []).filter(e => !e.id || e.id === sid).slice(-limit), { sid, limit });
}

function sessionStatusDump(page, sid) {
  return page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s) return { missing: true };
    const status = window.getSessionStatus(s);
    return {
      cls: status.cls,
      source: status.source || '',
      serverPhase: s._serverPhase || '',
      serverPhaseSource: s._serverPhaseSource || '',
      serverPhaseAgeMs: s._serverPhaseAt ? Date.now() - s._serverPhaseAt : null,
      serverLiveStatus: s._serverLiveStatus || '',
      lastOutputAgeMs: s._lastOutputAt ? Date.now() - s._lastOutputAt : null,
      // Frame-v2 sessions (every session in this suite) never set the legacy
      // `_lastOutputAt` clock (only the retired `onOutput` path does, runtime-16.js:1026);
      // their write clock is `_lastTerminalWriteAt` (runtime-10.js:870). Keep both for contrast.
      lastTerminalWriteAgeMs: s._lastTerminalWriteAt ? Date.now() - s._lastTerminalWriteAt : null,
      // The terminal-bootstrap paint path sets only the writer's own
      // `lastWriteDoneAt` (not `_lastTerminalWriteAt`, which stays 0 until the
      // first state-sync frame write) -- surface it separately so a stuck-at-0
      // `lastTerminalWriteAgeMs` doesn't read as "no write happened".
      lastWriteDoneAgeMs: (() => {
        const render = window._ctmGetTerminalRenderState ? window._ctmGetTerminalRenderState(sid) : null;
        return render && render.lastWriteDoneAt ? Date.now() - render.lastWriteDoneAt : null;
      })(),
      render: window._ctmGetTerminalRenderState ? window._ctmGetTerminalRenderState(sid) : null,
      waitingForInput: !!s._waitingForInput,
      waitingReason: s._waitingReason || '',
      tag: document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`)?.textContent.trim() || '',
      promptChoice: s._waitingReason === 'choice',
    };
  }, sid);
}

// Compact keys pulled from each ring entry when present -- the server's own
// vocabulary for why a reconcile did or didn't run (recordSessionDiagnostic,
// GET /api/sessions/:id/diagnostics, enabled in the harness by CTM_TEST_DIAGNOSTICS=1).
const DIAGNOSTIC_EVIDENCE_FIELDS = ['reason', 'source', 'decision', 'intent', 'structural', 'skipped', 'shedding'];
function formatDiagnosticsEvidence(diagnostics) {
  return diagnostics.slice(-60).map((entry) => {
    const kv = DIAGNOSTIC_EVIDENCE_FIELDS
      .filter((k) => entry[k] !== undefined)
      .map((k) => `${k}=${JSON.stringify(entry[k])}`)
      .join(',');
    return `${entry.event}@${entry.ts}{${kv}}`;
  }).join(' ');
}

async function failWithStatusEvidence(page, sid, err) {
  const dump = await sessionStatusDump(page, sid).catch(e => ({ dumpError: String(e && e.message || e) }));
  const ws = await wsLogFor(page, sid).catch(() => []);
  let diagnostics = '';
  try {
    const res = await page.request.get(`${getBaseURL()}/api/sessions/${sid}/diagnostics`);
    const body = await res.json();
    diagnostics = formatDiagnosticsEvidence(Array.isArray(body?.diagnostics) ? body.diagnostics : []);
  } catch (e) {
    diagnostics = `diagnostics-error:${String(e && e.message || e)}`;
  }
  throw new Error(`${err.message}\nsession=${JSON.stringify(dump)}\nws=${JSON.stringify(ws)}\ndiagnostics=[${diagnostics}]`);
}

test.describe('Client session status detector', () => {
  test.beforeEach(async ({ page }) => {
    await installWsStatusLog(page);
    await openCTM(page);
  });

  test('keeps Codex Working redraws active while suppressing idle redraw noise', async ({ page }) => {
    const result = await page.evaluate(() => {
      const claude = { meta: { cmd: 'claude' } };
      const codex = { meta: { cmd: 'codex' } };
      const opencode = { meta: { cmd: 'opencode' } };
      const cursor = { meta: { cmd: 'cursor-agent' } };
      const codexIdlePrompt = '\x1b[?2026h\x1b[41;2H\x1b[0m\x1b[m\x1b[K' +
        '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
        '\x1b[45;1H  gpt-5.5 xhigh fast · ~/ws/project';
      const claudeIdlePrompt = '\x1b[?2026h' +
        '\x1b[37;1H\x1b[K› $demo-skill check the output of this session' +
        '\x1b[39;1H\x1b[K* Worked for 1m 51s' +
        '\x1b[41;1H\x1b[K⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · * for agents';
      const cursorIdlePrompt = '\x1b[?2026h' +
        '\x1b[37;2H\x1b[K› Add a follow-up' +
        '\x1b[40;2H\x1b[KComposer 2.5 Fast · ~/ws/project/.claude/worktrees/agent · agent';
      const cursorSplitIdlePrompt = '\x1b[?2026h' +
        '\x1b[4;1H\x1b[KCursor Agent' +
        '\x1b[5;1H\x1b[Kv2026.05.28-a70ca7c' +
        '\x1b[6;1H\x1b[KUse /plan to iterate on an implementation plan before code changes.' +
        '\x1b[10;1H\x1b[K→ Plan, search, build anything' +
        '\x1b[14;1H\x1b[KComposer 2.5 Fast' +
        '\x1b[15;1H\x1b[K~/ws/project/.claude/worktrees/agent · agent';
      const passiveSkillWarning = 'Skipped loading 1 skill(s) due to invalid SKILL.md files.\n';
      return {
        claudeIdle: window._isClientActiveOutput(claude, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KRunning'),
        claudeHint: window._isClientActiveOutput(claude, '\x1b[23;2H\x1b[Kesc to interrupt'),
        claudeIdlePrompt: window._isClientActiveOutput(claude, claudeIdlePrompt),
        claudeIdlePromptStatusOnly: window._isClientClaudeStatusOnlyOutput(claude, claudeIdlePrompt),
        codexWorking: window._isClientActiveOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking'),
        codexCompactWorking: window._isClientActiveOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking 5'),
        codexTimedWorking: window._isClientActiveOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'),
        codexBackgroundTerminal: window._isClientActiveOutput(codex, '\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'),
        codexSplitWorking: window._isClientActiveOutput(codex, '\x1b[?2026h\x1b[23;2H\x1b[Kking\x1b[24;2H\x1b[KWorking'),
        codexSpinnerOnly: window._isClientActiveOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[K•◦g'),
        codexWorkingStatusOnly: window._isClientCodexStatusOnlyOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking'),
        codexCompactWorkingStatusOnly: window._isClientCodexStatusOnlyOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking 5'),
        codexCompactWorkingVisible: window._isCodexVisibleBusyTerminalLine('• Working 5'),
        codexTimedWorkingStatusOnly: window._isClientCodexStatusOnlyOutput(codex, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'),
        codexBackgroundTerminalStatusOnly: window._isClientCodexStatusOnlyOutput(codex, '\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'),
        codexBackgroundTerminalVisible: window._isCodexVisibleBusyTerminalLine('Waiting for background terminal (15m 01s · esc to interrupt)'),
        codexIdlePrompt: window._isClientActiveOutput(codex, codexIdlePrompt),
        codexIdlePromptStatusOnly: window._isClientCodexStatusOnlyOutput(codex, codexIdlePrompt),
        codexSkillWarning: window._isClientActiveOutput(codex, passiveSkillWarning),
        opencodeIdlePrompt: window._isClientActiveOutput(opencode, '\x1b[23;2H\x1b[K> Run /review on my current changes\x1b[24;2H\x1b[Kgpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/opencode'),
        opencodeBusy: window._isClientActiveOutput(opencode, '\x1b[23;2H\x1b[KWorking (12s · esc to interrupt)'),
        opencodeBackgroundTerminal: window._isClientActiveOutput(opencode, '\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'),
        cursorIdlePrompt: window._isClientActiveOutput(cursor, cursorIdlePrompt),
        cursorSplitIdlePrompt: window._isClientActiveOutput(cursor, cursorSplitIdlePrompt),
        cursorBusy: window._isClientActiveOutput(cursor, '\x1b[23;2H\x1b[KComposing (12s · ctrl+c to stop)'),
        cursorBackgroundTerminal: window._isClientActiveOutput(cursor, '\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'),
        claudeReal: window._isClientActiveOutput(claude, '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KRead 1 file'),
        codexReal: window._isClientActiveOutput(codex, 'Reading file server.js\n'),
      };
    });

    expect(result).toEqual({
      claudeIdle: false,
      claudeHint: false,
      claudeIdlePrompt: false,
      claudeIdlePromptStatusOnly: true,
      codexWorking: true,
      codexCompactWorking: true,
      codexTimedWorking: true,
      codexBackgroundTerminal: true,
      codexSplitWorking: true,
      codexSpinnerOnly: false,
      codexWorkingStatusOnly: true,
      codexCompactWorkingStatusOnly: true,
      codexCompactWorkingVisible: true,
      codexTimedWorkingStatusOnly: true,
      codexBackgroundTerminalStatusOnly: true,
      codexBackgroundTerminalVisible: true,
      codexIdlePrompt: false,
      codexIdlePromptStatusOnly: true,
      codexSkillWarning: false,
      opencodeIdlePrompt: false,
      opencodeBusy: true,
      opencodeBackgroundTerminal: true,
      cursorIdlePrompt: false,
      cursorSplitIdlePrompt: false,
      cursorBusy: true,
      cursorBackgroundTerminal: true,
      claudeReal: true,
      codexReal: true,
    });
  });

  test('treats a width-reflow-garbled Codex "Working" status line as busy without matching prose', async ({ page }) => {
    const result = await page.evaluate(() => {
      const v = (line) => window._isCodexVisibleBusyTerminalLine(line);
      return {
        // A reflow strand overwrites the "(elapsed • esc to interrupt)" tail of the
        // Codex status line with scrollback content (here, a TLS cipher list). The
        // surviving "Working" prefix must still count as busy so a genuinely-running
        // turn is not demoted to Idle while the PTY is briefly quiet.
        cipherGarble: v('Working RSA-1ES046-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!'),
        cipherGarbleSpinner: v('• Working ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256'),
        // Strict forms still detected (no regression)
        bareWorking: v('Working'),
        timedWorking: v('Working (6m16s • esc to interrupt)'),
        // Prose / command output that merely starts with "working" must NOT be busy
        gitWorkingTree: v('Working tree clean'),
        nothingToCommit: v('nothing to commit, working tree clean'),
        workingDirectory: v('Working directory: /Users/example/ws/project'),
        workingOnIt: v('Working on the fix now: almost done'),
        workingReallyHard: v('Working really hard right now'),
        workingThrough: v('I am working through the list'),
      };
    });
    expect(result).toEqual({
      cipherGarble: true,
      cipherGarbleSpinner: true,
      bareWorking: true,
      timedWorking: true,
      gitWorkingTree: false,
      nothingToCommit: false,
      workingDirectory: false,
      workingOnIt: false,
      workingReallyHard: false,
      workingThrough: false,
    });
  });

  test('does not mark Claude Code idle prompt redraws as running output', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = `claude-idle-prompt-${Date.now()}`;
      const before = Date.now() - 60000;
      const session = {
        _id: sid,
        id: sid,
        meta: { cmd: 'claude' },
        _lastOutputAt: before,
        writer: { queue: '', scheduled: false, _chunking: false, followMode: false, _userScrollLocked: false },
        term: { write() {}, scrollToBottom() {} },
      };
      const idlePrompt = '\x1b[?2026h' +
        '\x1b[37;1H\x1b[K› $demo-skill check the output of this session' +
        '\x1b[39;1H\x1b[K* Worked for 1m 51s' +
        '\x1b[41;1H\x1b[K⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · * for agents';
      window._ctmState.sessions.set(sid, session);
      window._ctmState.activeTab = 'not-' + sid;

      const statusBefore = getSessionStatus(session).cls;
      onOutput({ id: sid, data: idlePrompt });
      const statusAfter = getSessionStatus(session).cls;
      const lastOutputUnchanged = session._lastOutputAt === before;
      const holdRenewed = (session._providerRunningHoldUntil || 0) > Date.now();
      window._ctmState.sessions.delete(sid);
      return { statusBefore, statusAfter, lastOutputUnchanged, holdRenewed };
    });

    expect(result).toEqual({
      statusBefore: 'idle',
      statusAfter: 'idle',
      lastOutputUnchanged: true,
      holdRenewed: false,
    });
  });

  test('marks Claude question choice cards as needing user input', async ({ page }) => {
    test.setTimeout(45000);
    const runner = fakeClaudeNodePath(`
      const lines = [
        'Planning: /Users/example-testuser/.claude/plans/1-take-a-look-synthetic-rain.md',
        '',
        '□ Fit timing  □ Apply to  ✓ Submit →',
        '',
        'How should the panel re-fit when the window is resized?',
        '',
        '❯ 1. Force always (simplest)',
        '  2. Force only when safe',
        '  3. Type something.',
        '  4. Chat about this',
        '',
        'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      ];
      process.stdout.write(lines.join('\\n') + '\\n');
      setInterval(() => {}, 60000);
    `);
    const sessionId = await createSession(page, runner, [], { cols: 140, rows: 32 });

    await waitForTerminalOutput(page, 'Force only when safe', { sessionId });
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      if (!s || !item) return false;
      return !!s._waitingForInput &&
        window.getSessionStatus(s).cls === 'waiting' &&
        item.textContent.trim() === 'Needs You';
    }, sessionId).catch(err => failWithStatusEvidence(page, sessionId, err));

    const status = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      return {
        computed: window.getSessionStatus(s).cls,
        tag: item ? item.textContent.trim() : '',
        waitingForInput: !!s._waitingForInput,
        reason: s._waitingReason || '',
      };
    }, sessionId);

    expect(status).toEqual({
      computed: 'waiting',
      tag: 'Needs You',
      waitingForInput: true,
      reason: 'choice',
    });
  });

  test('does not mark Codex idle prompt redraws or skill warnings as running output', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = `codex-idle-prompt-${Date.now()}`;
      const before = Date.now() - 60000;
      const session = {
        _id: sid,
        id: sid,
        meta: { cmd: 'codex' },
        _lastOutputAt: before,
        writer: { queue: '', scheduled: false, _chunking: false, followMode: false, _userScrollLocked: false },
        term: { write() {}, scrollToBottom() {} },
      };
      const idlePrompt = '\x1b[?2026h\x1b[41;2H\x1b[0m\x1b[m\x1b[K' +
        '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
        '\x1b[45;1H  gpt-5.5 xhigh fast · ~/ws/project';
      window._ctmState.sessions.set(sid, session);
      window._ctmState.activeTab = 'not-' + sid;

      const statusBefore = getSessionStatus(session).cls;
      onOutput({ id: sid, data: idlePrompt });
      onOutput({ id: sid, data: 'Skipped loading 1 skill(s) due to invalid SKILL.md files.\n' });
      const statusAfter = getSessionStatus(session).cls;
      const lastOutputUnchanged = session._lastOutputAt === before;
      window._ctmState.sessions.delete(sid);
      return { statusBefore, statusAfter, lastOutputUnchanged };
    });

    expect(result).toEqual({
      statusBefore: 'idle',
      statusAfter: 'idle',
      lastOutputUnchanged: true,
    });
  });

  // Rewritten (decision a): the session is backgrounded (activeTab points
  // elsewhere), and CTM_BACKGROUND_OUTPUT_LANE (public/js/terminal/runtime-16.js
  // onOutput) now queues bytes for later paint and returns BEFORE reaching any
  // local evidence-marking function when the session isn't the active/split-visible
  // tab — so raw terminal-text output no longer overrides status for a backgrounded
  // session (this gate predates the current delivery design; confirmed via
  // `git log -S CTM_BACKGROUND_OUTPUT_LANE`). The real, still-live mechanism for a
  // backgrounded session's status to flip from idle to running is the server's
  // `authoritative-status` push (onAuthoritativeStatus, public/index.html:35440,
  // fed by hook/telemetry events) — session-phase.js:239-245 consumes exactly
  // `_authoritativeSource`/`_working`/`_authoritativeStatusAt`, which only
  // onAuthoritativeStatus ever assigns in production (public/index.html:35443-45).
  // This rewrite drives that real handler twice (idle, then a newer working push)
  // instead of hand-setting the fields and calling onOutput.
  test('tab activation suppresses Codex status-only output before subscribe completes', async ({ page }) => {
    test.setTimeout(70000);

    const fakeCodexNode = fakeCodexNodePath();
    const idle = await createSession(page, fakeCodexNode, ['-e',
      'process.stdout.write("===SUBSCRIBE_RACE_IDLE===\\n"); setInterval(() => {}, 60000);']);
    await waitForTerminalOutput(page, '===SUBSCRIBE_RACE_IDLE===', { sessionId: idle });
    // Zero this session's status inputs and wait for the classifier to answer idle -- the
    // pre-state the activation race below is measured against. The old 8 s sleep was a
    // guess at "the server's own pushes have gone quiet"; the waitForFunction is the state.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) return false;
      s._waitingForInput = false;
      s._waitingForInputAt = 0;
      s._serverLiveStatus = '';
      s._serverLiveStatusAt = 0;
      s._streamStatus = '';
      s._streamStatusAt = 0;
      s._lastOutputAt = Date.now() - 60000;
      s._codexRunningHoldUntil = 0;
      s._uiRefreshStatusOnlySuppressUntil = 0;
      return window.getSessionStatus(s).cls === 'idle';
    }, idle);

    const filler = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SUBSCRIBE_RACE_FILLER===\\n"); setInterval(() => {}, 60000);']);
    await waitForTerminalOutput(page, '===SUBSCRIBE_RACE_FILLER===', { sessionId: filler });
    await switchTab(page, filler);

    const status = await page.evaluate((sid) => {
      const originalSend = window.send;
      let injected = false;
      let suppressionActiveDuringSubscribe = false;
      const session = window._ctmState.sessions.get(sid);
      session._uiRefreshStatusOnlySuppressUntil = 0;
      session._serverLiveStatus = '';
      session._serverLiveStatusAt = 0;
      session._serverWorkingAt = 0;
      session._serverWorkingEventAt = 0;
      session._streamStatus = '';
      session._streamStatusAt = 0;
      session._authoritativeSource = '';
      session._authoritativeStatusAt = 0;
      session._working = false;
      session._lastOutputAt = Date.now() - 60000;
      const outputStamp = session._lastOutputAt;
      session._codexRunningHoldUntil = 0;
      // This race is specifically about output arriving between activation
      // and the view declaration. Force the session out of the declared view so
      // activation's declaration carries it as a gained id.
      window._ctmState.terminalHotOrder = (window._ctmState.terminalHotOrder || []).filter(id => id !== sid);
      window._ctmState._lastDeclaredView?.ids?.delete?.(sid);
      session._hotRealtimeEligible = false;
      const sample = '\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking';
      window.send = function(msg) {
        // The activation's `view` declaration (carrying sid) is the wire message
        // that replaced the deleted per-id subscribe -- inject output at that exact point.
        if (!injected && msg && msg.type === 'view' && Array.isArray(msg.ids) && msg.ids.includes(sid)) {
          injected = true;
          suppressionActiveDuringSubscribe = Date.now() < (session._uiRefreshStatusOnlySuppressUntil || 0);
          window.onOutput({ id: sid, data: sample });
        }
        return originalSend.apply(this, arguments);
      };
      try {
        window.activateTab(sid);
      } finally {
        window.send = originalSend;
      }
      const s = window._ctmState.sessions.get(sid);
      return {
        injected,
        computed: window.getSessionStatus(s).cls,
        lastOutputAt: s._lastOutputAt || 0,
        outputStamp,
        holdUntil: s._codexRunningHoldUntil || 0,
        suppressionActiveDuringSubscribe,
      };
    }, idle);

    expect(status.injected).toBe(true);
    expect(status.suppressionActiveDuringSubscribe).toBe(true);
    expect(status.computed).toBe('idle');
    // The status-only redraw never refreshed the write clock: the same stamp it held before
    // activation, not an "older than 30 s" reading of the wall clock (the covering
    // assertion for the old lastOutputAgeMs > 30000 bound).
    expect(status.lastOutputAt).toBe(status.outputStamp);
    expect(status.holdUntil).toBe(0);
  });

  // ---------------------------------------------------------------------------------------------
  // The client RENDERS the server's verdict row; it derives nothing.
  // 29 cases that pinned the deleted client derivation (Codex/provider/activation running holds,
  // pending-non-running demotion, stale-heartbeat drops, server-phase TTL + optimistic overlay,
  // active-turn hydration, local waiting/prompt-typing ladder, Overview overlay, recent-output /
  // terminal-busy running) were deleted; their surviving intent is covered by the cases below and by
  // tests/session-phase.test.js, tests/rendering/scenarios/session-status-parity.spec.js. Server
  // detector behaviour (the pure _isClient*Output classifiers above) is kept unchanged.
  // ---------------------------------------------------------------------------------------------
  test('the row is the status: output bytes and a busy footer never promote an idle row to running', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = `row-only-${Date.now()}`;
      const now = Date.now();
      const session = {
        _id: sid, id: sid,
        meta: { id: sid, cmd: 'codex', label: 'row only', lastActivity: now, lastPtyActivity: now },
        _lastOutputAt: now, _lastTerminalWriteAt: now, _waitingForInput: false,
        writer: { queue: '', scheduled: false, _chunking: false },
      };
      window._ctmState.sessions.set(sid, session);
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'idle', statusReason: 'idle:hook-stop', verdictAt: now, statusTimestamp: now }] });
      const idle = getSessionStatus(session);
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'running', statusReason: 'turn:hook-start', verdictAt: Date.now(), statusTimestamp: Date.now() }] });
      const running = getSessionStatus(session);
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'waiting_input', statusReason: 'waiting:approval', verdictAt: Date.now(), statusTimestamp: Date.now() }] });
      const waiting = getSessionStatus(session);
      window._ctmState.sessions.delete(sid);
      return { idle: [idle.cls, idle.text], running: [running.cls, running.text], waiting: [waiting.cls, waiting.text] };
    });
    expect(result).toEqual({ idle: ['idle', 'Idle'], running: ['running', 'Running'], waiting: ['waiting', 'Needs You'] });
  });

  test('a stalled row renders Stalled and a server idle row is not held Running by a Codex hold', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = `no-hold-${Date.now()}`;
      const session = { _id: sid, id: sid, meta: { id: sid, cmd: 'codex', label: 'no hold' }, writer: { queue: '' } };
      window._ctmState.sessions.set(sid, session);
      const feed = (f) => onSessionActivity({ __test: true, sessions: [{ id: sid, verdictAt: Date.now(), statusTimestamp: Date.now(), ...f }] });
      feed({ status: 'running', statusReason: 'turn:hook-start' });
      feed({ status: 'idle', statusReason: 'idle:hook-stop' });
      const afterIdle = getSessionStatus(session).cls;
      feed({ status: 'waiting_input', statusReason: 'stalled:no-agent-evidence', stalled: true });
      const stalled = getSessionStatus(session);
      window._ctmState.sessions.delete(sid);
      return { afterIdle, stalled: [stalled.cls, stalled.text, !!stalled.stalled] };
    });
    expect(result).toEqual({ afterIdle: 'idle', stalled: ['waiting', 'Stalled', true] });
  });

  test('a fresh stream status clears stale restore state; the status stays the server row', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = `stale-restore-stream-${Date.now()}`;
      const previousReady = window._ctmState._serverReady;
      const now = Date.now();
      const session = {
        _id: sid, id: sid,
        meta: { id: sid, cmd: 'codex', label: 'stale restore', liveStatus: 'resuming', restoreResuming: true, restore_resuming: true, restoreStatus: 'resuming', restore_status: 'resuming' },
        _restoreResuming: true, _restoreStatus: 'resuming',
        writer: { queue: '', scheduled: false, _chunking: false, followMode: false, _userScrollLocked: false },
        term: { write() {}, scrollToBottom() {} },
      };
      window._ctmState.sessions.set(sid, session);
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'idle', statusReason: 'idle:hook-stop', verdictAt: now, statusTimestamp: now }] });
      window._ctmState._serverReady = true;
      applyStreamStatus({ type: 'stream-status', sessionId: sid, ctmSessionId: sid, status: 'idle', timestamp: now, lastActivity: now - 60000 });
      const after = getSessionStatus(session);
      window._ctmState.sessions.delete(sid);
      window._ctmState._serverReady = previousReady;
      return {
        after: after.cls,
        restoreResuming: !!(session._restoreResuming || session.meta.restoreResuming || session.meta.restore_resuming),
        restoreStatus: session._restoreStatus || session.meta.restoreStatus || session.meta.restore_status || '',
      };
    });
    expect(result).toEqual({ after: 'idle', restoreResuming: false, restoreStatus: '' });
  });

  test('quiet Memda sessions are idle in the active session list', async ({ page }) => {
    const result = await page.evaluate(() => {
      const quiet = { meta: { type: 'memda' }, memdaState: { isGenerating: false } };
      const generating = { meta: { type: 'memda' }, memdaState: { isGenerating: true } };
      const q = getSessionStatus(quiet);
      const g = getSessionStatus(generating);
      return { quiet: [q.cls, q.text], generating: [g.cls, g.text] };
    });
    expect(result).toEqual({ quiet: ['idle', 'Idle'], generating: ['running', 'Running'] });
  });
});
