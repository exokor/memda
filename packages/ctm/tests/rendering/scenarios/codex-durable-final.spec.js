'use strict';

const { test, expect } = require('@playwright/test');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getServerInfo } = require('../helpers/dev-server');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  switchTab,
  getTerminalText,
  installRenderIsolation,
  makeCodexTmpDir,
} = require('../helpers/terminal-helpers');

// ctm_sessions/agent_sessions are 'core'-domain tables while
// session_message_rows is 'firehose' (lib/db-domains.js) — under the
// default-ON DB domain split (CTM_DB_DOMAIN_SPLIT, lib/domain-db-paths.js) a
// fresh dev instance creates core/agent_sessions in a sibling core.db file
// while firehose tables physically stay in task-manager.db. Harness fix
// (test-only): resolve each table's real file instead of hardcoding the
// pre-split single-file path, so seedStateSyncConversation can actually find
// the tables it writes to (works identically when the split is off, since
// both resolve to the same base path in that case).
function domainDbHandleFor(tableName, dataDir) {
  return new Database(resolveTableDbPath(tableName, path.join(dataDir, 'task-manager.db')));
}

installRenderIsolation(test);

function encodeClaudeProjectEntry(cwd) {
  return fs.realpathSync(cwd).replace(/\/\./g, '/-').replace(/\//g, '-');
}

function claudeJsonlPathForSession(cwd, sessionId) {
  const fakeHome = path.join(getServerInfo().dataDir, 'home');
  const projectDir = path.join(fakeHome, '.claude', 'projects', encodeClaudeProjectEntry(cwd));
  fs.mkdirSync(projectDir, { recursive: true });
  return path.join(projectDir, `${sessionId}.jsonl`);
}

// Seed a real conversation the way a live Codex session stores it. Harness
// fix (test-only, unrelated to the latest-answer demotion contract): earlier
// this seeded raw rows straight into session_message_rows, but the read path
// (lib/conversation-read-protocol.js, the Conv-page gate the final-answer-open
// deep link and apiSessionMessages both go through) now gates on the in-memory
// row-cursor registry (lib/row-cursor-registry.js) that only a real import
// populates — a raw INSERT is invisible to it and the API answers
// {status:'degraded', reason:'canonical_rows_not_ready'} forever. Seed via
// commitConversationBatchV2 (lib/conversation-store-v2.js) instead — the same
// v2-store path tests/rendering/scenarios/conversation-v3-endpoint.spec.js
// already uses successfully for exactly this reason; it is synchronously
// readable with no import-pipeline dependency.
function seedStateSyncConversation(dataDir, sessionId, opts = {}) {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const userCount = messages.filter(m => m && m.role === 'user').length;
  const firstMessage = (messages.find(m => m && m.role === 'user') || messages[0] || {}).text || '';
  const projectPath = opts.projectPath || '';
  const title = opts.title || 'State-sync conversation';
  const createdAt = opts.createdAt || '2026-05-03T12:00:00Z';
  const modifiedAt = messages.reduce((latest, message) => {
    const timestamp = String(message?.timestamp || '');
    return timestamp > latest ? timestamp : latest;
  }, createdAt);
  const agentId = crypto.randomUUID();
  const db = domainDbHandleFor('ctm_sessions', dataDir);
  const v2Db = domainDbHandleFor('conversation_text_items_v2', dataDir);
  try {
  db.prepare(`INSERT INTO ctm_sessions
    (id, provider, project_path, cwd, title, created_at, updated_at)
    VALUES (?, 'codex', ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider=excluded.provider,
      project_path=excluded.project_path,
      title=excluded.title,
      updated_at=excluded.updated_at`)
    .run(sessionId, projectPath, projectPath, title, createdAt, modifiedAt);
  db.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, provider, project_path, title, first_message, file_size, modified_at, hostname, import_parser_version, user_msg_count)
    VALUES (?, ?, 'codex', ?, ?, ?, 1, ?, ?, 3, ?)
    ON CONFLICT(agent_session_id) DO UPDATE SET
      ctm_session_id=excluded.ctm_session_id,
      provider=excluded.provider,
      project_path=excluded.project_path,
      title=excluded.title,
      first_message=excluded.first_message,
      modified_at=excluded.modified_at,
      user_msg_count=excluded.user_msg_count`)
    .run(agentId, sessionId, projectPath, title, firstMessage, modifiedAt, os.hostname(), userCount);
  const baseMs = Date.parse(createdAt) || Date.now();
  const items = messages.map((m, i) => ({
    stableKey: crypto.randomUUID(),
    sessionId,
    turnId: `turn-${Math.floor(i / 2) + 1}`,
    kind: m && m.role === 'user' ? 'user_prompt' : 'assistant_final',
    text: m && m.text,
    // packages/shared/conversation-admission.js: user_prompt must be 'human', assistant-side rows ''.
    provenance: m && m.role === 'user' ? 'human' : '',
    provider: 'codex',
    model: m && m.role === 'user' ? null : 'gpt-test',
    createdAtMs: m && m.timestamp ? Date.parse(m.timestamp) : baseMs + i,
    positionKey: String(i + 1).padStart(4, '0'),
  }));
  if (items.length) {
    commitConversationBatchV2(v2Db, {
      items,
      cursor: {
        sourceId: `codex:${agentId}`,
        provider: 'codex',
        sourceFingerprint: `latest-answer-fixture-${sessionId}`,
        byteOffset: items.length,
        sourceSize: items.length,
        parserVersion: 1,
      },
      nowMs: Date.now(),
    });
  }
  } finally {
    db.close();
    if (v2Db !== db) v2Db.close();
  }
}

async function isolateSyntheticSnapshots(page) {
  await page.evaluate(() => {
    if (window.__ctmOriginalOnSnapshotForSyntheticScreenTest || typeof onSnapshot !== 'function') return;
    window.__ctmOriginalOnSnapshotForSyntheticScreenTest = onSnapshot;
    onSnapshot = function(msg) {
      if (msg && msg.__ctmSyntheticScreenTest) {
        return window.__ctmOriginalOnSnapshotForSyntheticScreenTest(msg);
      }
    };
  });
}

async function restoreSyntheticSnapshots(page) {
  try {
    await page.evaluate(() => {
      if (!window.__ctmOriginalOnSnapshotForSyntheticScreenTest) return;
      onSnapshot = window.__ctmOriginalOnSnapshotForSyntheticScreenTest;
      delete window.__ctmOriginalOnSnapshotForSyntheticScreenTest;
    });
  } catch {}
}

test.describe('Codex durable final answer recovery', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      showCodingAgentHookSetupDialog = async function() {};
      if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
    });
  });

  test('exited Codex burst preserves the final result summary', async ({ page }) => {
    test.setTimeout(90000);

    const fakeDir = makeCodexTmpDir('exit-burst');
    const cwd = makeCodexTmpDir('exit-burst-cwd');
    const runner = path.join(fakeDir, 'codex-final-summary');
    const sentinel = `FINAL_RESULT_SUMMARY_${crypto.randomUUID()}`;
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const threadId = '${crypto.randomUUID()}';
const timestamp = new Date().toISOString();
const finalText = [
  'What changed:',
  '- Fixed the finish-time Codex output pipeline.',
  'Verified:',
  '- ${sentinel}',
].join('\\n');
const day = timestamp.slice(0, 10).split('-');
const rolloutDir = path.join(process.env.HOME, '.codex', 'sessions', day[0], day[1], day[2]);
fs.mkdirSync(rolloutDir, { recursive: true });
const rolloutPath = path.join(rolloutDir, 'rollout-' + threadId + '.jsonl');
fs.writeFileSync(rolloutPath, [
  JSON.stringify({ type: 'session_meta', timestamp, payload: { id: threadId, cwd: process.cwd(), timestamp, model: 'gpt-5.5' } }),
  JSON.stringify({ type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run final summary' }] } }),
  JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 'turn-test', duration_ms: 123, last_agent_message: finalText } }),
].join('\\n') + '\\n', 'utf8');
process.stdout.write('READY\\r\\n› previous task\\r\\ngpt-5.5 xhigh fast · ~/ws/project\\r\\n');
setTimeout(() => {
  const lines = [];
  for (let i = 0; i < 950; i += 1) {
    lines.push('codex background verification line ' + String(i).padStart(4, '0') + ' ' + 'x'.repeat(96));
  }
  lines.push('What changed:');
  lines.push('- Fixed the finish-time Codex output pipeline.');
  lines.push('Verified:');
  lines.push('- ${sentinel}');
  lines.push('› ');
  lines.push('gpt-5.5 xhigh fast · ~/ws/project');
  process.stdout.write(lines.join('\\r\\n') + '\\r\\n', () => process.exit(0));
}, 1600);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s) throw new Error('missing session');
        s._hotActivationSnapshotBypassUntil = Date.now() + 15000;
      }, sid);

      // Re-pinned (the conversation view owns the final answer):
      // the client panel is deleted entirely -- no
      // .codex-final-panel node exists at all, and the exit summary's
      // real home is the terminal buffer + the Conversation view (asserted
      // below), not a terminal-pane overlay panel.
      expect(await page.evaluate(() => document.querySelector('.codex-final-panel'))).toBeNull();
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'final-exit clean snapshot should render into the terminal without requiring manual reflow',
      }).toContain(sentinel);
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'exit banner should be rendered after the final-exit snapshot finishes',
      }).toContain('[Process exited with code 0]');

      const finalTextState = await page.evaluate(({ sessionId, sentinelText }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const lines = [];
        if (s && s.term && s.term.buffer && s.term.buffer.active) {
          const buf = s.term.buffer.active;
          for (let i = 0; i < buf.length; i += 1) {
            const line = buf.getLine(i);
            if (line) lines.push(line.translateToString(true));
          }
        }
        const text = lines.join('\n');
        const saved = (s && s._savedScrollbackText) || '';
        return {
          text,
          saved,
          sentinelIndex: text.indexOf(sentinelText),
          exitIndex: text.indexOf('[Process exited with code 0]'),
          savedSentinelIndex: saved.indexOf(sentinelText),
          savedExitIndex: saved.indexOf('[Process exited with code 0]'),
          renderState: typeof window._ctmGetTerminalRenderState === 'function'
            ? window._ctmGetTerminalRenderState(sessionId)
            : null,
        };
      }, { sessionId: sid, sentinelText: sentinel });
      expect(finalTextState.sentinelIndex).toBeGreaterThanOrEqual(0);
      expect(finalTextState.exitIndex).toBeGreaterThan(finalTextState.sentinelIndex);
      expect(finalTextState.savedSentinelIndex).toBeGreaterThanOrEqual(0);
      expect(finalTextState.savedExitIndex).toBeGreaterThan(finalTextState.savedSentinelIndex);
      // Under frame-v2 authority the final screen is the server's; the client's codex-final-exit restore
      // is refused by design, and a refused restore is no longer recorded as applied.
      await expect.poll(async () => {
        const renderState = await page.evaluate((sessionId) => (
          typeof window._ctmGetTerminalRenderState === 'function'
            ? window._ctmGetTerminalRenderState(sessionId)
            : null
        ), sid);
        return {
          fullyRendered: !!(renderState && renderState.fullyRendered),
          lastBlocking: (renderState && renderState.lastBlocking) || '',
        };
      }, {
        message: 'terminal render ledger should settle after Codex exit summary and banner',
      }).toEqual({ fullyRendered: true, lastBlocking: '' });
    } finally {
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('settled live Codex turn repairs browser-only duplicate terminal rows from a clean snapshot', async ({ page }) => {
    test.setTimeout(90000);

    const fakeDir = makeCodexTmpDir('turn-snapshot');
    const cwd = makeCodexTmpDir('turn-snapshot-cwd');
    const runner = path.join(fakeDir, 'codex-live-turn');
    const sentinel = `TURN_SETTLE_SNAPSHOT_${crypto.randomUUID()}`;
    const finalText = [
      'Implemented the live turn snapshot repair.',
      '',
      'What changed:',
      `- ${sentinel}`,
      '',
      'Validated with:',
      '- Rendered once in the canonical terminal model.',
      '› ',
      'gpt-5.5 xhigh fast · ~/ws/project',
    ].join('\\r\\n');

    // The runner echoes stdin so the test can emit a tiny PTY output burst
    // ("nudge") on demand. The server's fingerprint heartbeat is output-quiet
    // driven, so a purely browser-side buffer corruption is only reconciled on
    // the NEXT heartbeat — which the nudge provokes. (Same technique the passing
    // reconciliation.spec "out-of-band buffer divergence" scenario uses.)
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('READY\\r\\n');
setTimeout(() => {
  process.stdout.write(${JSON.stringify(finalText)} + '\\r\\n');
}, 250);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => { process.stdout.write(chunk); });
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cwd });
      await waitForTerminalOutput(page, sentinel, { sessionId: sid });

      // Reach a quiescent, caught-up steady state: the writer has flushed and the
      // first fingerprint heartbeat has landed (so s._serverFp is populated and the
      // reconciler has an authoritative fingerprint to compare against).
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!(s && s._serverFp);
      }, sid), {
        message: 'server fingerprint heartbeat should land before injecting corruption',
      }).toBe(true);

      // Establish a known-good authoritative baseline directly. A state-sync health
      // snapshot can supersede a manual reflow request, so the stable contract is the
      // rendered grid matching the server fingerprint at matching dimensions with no
      // queued writes, not whichever restore source happened to complete last.
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term || !window.TerminalReconciler || !s._serverFp) return false;
        const writer = s.writer || {};
        if (writer.queue || writer.scheduled || writer._chunking || s._snapshotPending) return false;
        if (s._serverFpCols !== s.term.cols || s._serverFpRows !== s.term.rows) return false;
        return window.TerminalReconciler.clientFingerprint(s.term) === s._serverFp;
      }, sid), {
        intervals: [250],
        message: 'client grid should converge to the authoritative server fingerprint before corruption',
      }).toBe(true);
      expect((await getTerminalText(page, sid)).split(sentinel).length - 1).toBe(1);
      const baselineStateSyncSeq = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return Math.max(Number(s && s._stateSyncLastSeq || 0), Number(s && s._stateSyncLastRenderedSeq || 0));
      }, sid);

      // Inject browser-only corruption: duplicate the final answer rows directly in
      // the xterm buffer, out-of-band from the server. The server fingerprint no
      // longer matches the client grid.
      await page.evaluate(({ sessionId, marker }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.write(`\\r\\nWhat changed:\\r\\n- ${marker}\\r\\n`);
        s._terminalMutationSeq = Number(s._terminalMutationSeq || 0) + 1;
      }, { sessionId: sid, marker: sentinel });

      await expect.poll(async () => {
        const text = await getTerminalText(page, sid);
        return text.split(sentinel).length - 1;
      }, {
        message: 'test must first reproduce browser-only duplicate terminal rows',
      }).toBeGreaterThanOrEqual(2);

      // Provoke a fresh fingerprint heartbeat with a tiny output burst. The server
      // recomputes its authoritative fp; the client sees the divergence while
      // caught-up + quiescent and requests ONE authoritative reconcile snapshot.
      await page.evaluate((sessionId) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sessionId, data: '\\r' }));
      }, sid);

      // Architecture-agnostic: the duplicate must be REPAIRED (sentinel count back to
      // exactly 1) via an authoritative restore. The repair source is now 'reconcile'
      // (divergence-driven resync) — the old 'clean-snapshot' proactive push was
      // removed. Accept any non-interim authoritative restore source.
      const AUTHORITATIVE_REPAIR_SOURCES = ['reconcile', 'clean-snapshot', 'reflow', 'snapshot-response'];
      await expect.poll(async () => {
        const text = await getTerminalText(page, sid);
        return text.split(sentinel).length - 1;
      }, {
        intervals: [1000],
        message: 'browser-only duplicate rows must be repaired back to a single canonical copy',
      }).toBe(1);

      const repairState = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          source: (s && s._snapshotRestoreLastAppliedSource) || '',
          stateSyncSeq: Math.max(Number(s && s._stateSyncLastSeq || 0), Number(s && s._stateSyncLastRenderedSeq || 0)),
        };
      }, sid);
      expect(
        AUTHORITATIVE_REPAIR_SOURCES.includes(repairState.source)
          || repairState.stateSyncSeq > baselineStateSyncSeq,
        `repair should come from an authoritative snapshot or state-sync frame, got: ${JSON.stringify(repairState)}`,
      ).toBe(true);

      const repairedText = await getTerminalText(page, sid);
      expect(repairedText.split(sentinel).length - 1).toBe(1);
    } finally {
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('equivalent clean snapshot is cached without replaying the visible Codex terminal', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-noop-snapshot-${process.pid}-`));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-noop-snapshot-cwd-${process.pid}-`));
    const runner = path.join(fakeDir, 'codex-noop-turn');
    const sentinel = `NOOP_CLEAN_SNAPSHOT_${crypto.randomUUID()}`;
    const cleanSnapshot = [
      'Ready for review.',
      `Already rendered marker ${sentinel}`,
      'What changed:',
      '- The browser terminal already contains the clean snapshot.',
      '',
      '> ',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('BOOT\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, 'BOOT', { sessionId: sid });
      await page.evaluate(async ({ sessionId, snapshot }) => {
        if (!window.__ctmOriginalOnSnapshotForEquivalentCleanTest && typeof onSnapshot === 'function') {
          window.__ctmOriginalOnSnapshotForEquivalentCleanTest = onSnapshot;
          onSnapshot = function() {};
        }
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.reset();
        await new Promise((resolve) => s.term.write(snapshot, resolve));
        if (s.writer) {
          s.writer.queue = '';
          s.writer.scheduled = 0;
          s.writer._chunking = false;
          s.writer._queueTruncated = false;
          s.writer.followMode = false;
          s.writer._userScrollLocked = true;
        }
        s._serverDroppedOutput = false;
        s._needsAuthoritativeSnapshot = false;
        s._needsLifecycleSnapshot = false;
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastAppliedSource = '';
        s._testCleanSnapshotResetWrites = 0;
        s._testCleanSnapshotFitCalls = 0;
        s._testCleanSnapshotRefreshCalls = 0;
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          if (String(data || '').includes('\x1bc')) s._testCleanSnapshotResetWrites += 1;
          return originalWrite(data, cb);
        };
        const originalRefresh = s.term.refresh.bind(s.term);
        s.term.refresh = (...args) => {
          s._testCleanSnapshotRefreshCalls += 1;
          return originalRefresh(...args);
        };
        if (s.fitAddon && typeof s.fitAddon.fit === 'function') {
          const originalFit = s.fitAddon.fit.bind(s.fitAddon);
          s.fitAddon.fit = (...args) => {
            s._testCleanSnapshotFitCalls += 1;
            return originalFit(...args);
          };
        }
      }, { sessionId: sid, snapshot: cleanSnapshot });

      const stateAfterSnapshot = await page.evaluate(({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s._testCleanSnapshotResetWrites = 0;
        s._testCleanSnapshotFitCalls = 0;
        s._testCleanSnapshotRefreshCalls = 0;
        window.__ctmOriginalOnSnapshotForEquivalentCleanTest({
          type: 'snapshot',
          id: sessionId,
          data: snapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'clean-snapshot',
        });
        const buf = s && s.term && s.term.buffer && s.term.buffer.active;
        return {
          applied: s && s._snapshotRestoreLastAppliedSource,
          skipped: s && s._snapshotRestoreLastSkippedSource,
          resetWrites: s && s._testCleanSnapshotResetWrites,
          fitCalls: s && s._testCleanSnapshotFitCalls,
          refreshCalls: s && s._testCleanSnapshotRefreshCalls,
          cachedMatches: !!(s && s._cachedSnapshot && s._cachedSnapshot.includes('NOOP_CLEAN_SNAPSHOT_')),
          viewportY: buf ? buf.viewportY : null,
          snapshotSig: _terminalRestorePlainSignature(snapshot),
          localSig: _terminalBufferPlainSignature(s),
          localText: _terminalBufferPlainStats(s)?.text || '',
        };
      }, { sessionId: sid, snapshot: cleanSnapshot });
      expect(stateAfterSnapshot.skipped, JSON.stringify(stateAfterSnapshot)).toBe('clean-snapshot-equivalent');
      expect(stateAfterSnapshot.applied).toBe('');
      expect(stateAfterSnapshot.resetWrites).toBe(0);
      expect(stateAfterSnapshot.fitCalls).toBe(0);
      expect(stateAfterSnapshot.refreshCalls).toBe(0);
      expect(stateAfterSnapshot.cachedMatches).toBe(true);
      expect(stateAfterSnapshot.viewportY).toBe(0);
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'no-op clean snapshot should leave the existing terminal content visible',
      }).toContain(sentinel);
    } finally {
      try {
        await page.evaluate(() => {
          if (window.__ctmOriginalOnSnapshotForEquivalentCleanTest) {
            onSnapshot = window.__ctmOriginalOnSnapshotForEquivalentCleanTest;
            delete window.__ctmOriginalOnSnapshotForEquivalentCleanTest;
          }
        });
      } catch {}
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('idle Codex terminal rejects delayed tiny reflow and clean snapshots over a healthier screen', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-render-health-${process.pid}-`));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-render-health-cwd-${process.pid}-`));
    const runner = path.join(fakeDir, 'codex-render-health');
    const sentinel = `RENDER_HEALTH_FINAL_${crypto.randomUUID()}`;
    const healthyScreen = [
      'Implementation complete.',
      '',
      'What changed:',
      '- Added the terminal restore arbiter.',
      '- Added per-xterm render health self-evaluation.',
      '',
      'Validated:',
      `- ${sentinel}`,
      '',
      '› ',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';
    const tinyReflow = '\x1bc\r\n› \r\ngpt-5.5 xhigh fast - ~/ws/project\r\n';
    const tinyClean = '\x1bc\r\nUse /skills to list available skills\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write(${JSON.stringify(healthyScreen)});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, sentinel, { sessionId: sid });

      await page.evaluate(async ({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s._serverDroppedOutput = false;
        s._needsAuthoritativeSnapshot = false;
        s._needsLifecycleSnapshot = false;
        s._waitingForInput = true;
        s._serverLiveStatus = 'idle';
        s._serverLiveStatusAt = Date.now();
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastSkippedReason = '';
        s._snapshotRestoreLastAppliedSource = 'reflow';
        s._cachedSnapshot = snapshot;
        if (typeof _recordTerminalRenderHealthBaseline === 'function') {
          _recordTerminalRenderHealthBaseline(s, 'test-healthy-idle-screen', {
            source: 'reflow',
            rawSnapshot: snapshot,
            force: true,
          });
        }
      }, { sessionId: sid, snapshot: healthyScreen });

      await expect.poll(() => getTerminalText(page, sid), {
        message: 'test must start from a healthy final-like visible terminal',
      }).toContain(sentinel);

      const afterTinyReflow = await page.evaluate(({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        window.onSnapshot({
          type: 'snapshot',
          id: sessionId,
          data: snapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'reflow',
          restoreReason: 'reflow',
          snapshotMarker: '12252970:2',
          snapshotCurrentMarker: '12252970:2',
        });
        return {
          applied: s._snapshotRestoreLastAppliedSource || '',
          skipped: s._snapshotRestoreLastSkippedSource || '',
          skippedReason: s._snapshotRestoreLastSkippedReason || '',
          healthReason: s._snapshotSkippedRenderHealthReason || '',
          cachedContainsTiny: !!(s._cachedSnapshot && s._cachedSnapshot.includes('Use /skills')),
        };
      }, { sessionId: sid, snapshot: tinyReflow });

      expect(afterTinyReflow.applied).toBe('reflow');
      expect(afterTinyReflow.skipped).toBe('terminal-render-health-regression');
      expect([
        'tiny-snapshot-over-meaningful-terminal',
        'snapshot-loses-final-cues',
      ]).toContain(afterTinyReflow.skippedReason);
      expect(afterTinyReflow.healthReason).toBe(afterTinyReflow.skippedReason);

      // The rejected reflow must leave the healthy screen in place: wait for that state (the
      // event the retired settle delay stood in for) instead of a fixed delay; a wipe shows up
      // here as a timeout on the content the asserts below read.
      await waitForTerminalOutput(page, sentinel, { sessionId: sid });

      const afterTinyClean = await page.evaluate(({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastSkippedReason = '';
        window.onSnapshot({
          type: 'snapshot',
          id: sessionId,
          data: snapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'clean-snapshot',
          restoreReason: 'output-quiet:ui-refresh-suppressed',
          snapshotMarker: '12252970:2',
          snapshotCurrentMarker: '12252970:2',
        });
        return {
          applied: s._snapshotRestoreLastAppliedSource || '',
          skipped: s._snapshotRestoreLastSkippedSource || '',
          skippedReason: s._snapshotRestoreLastSkippedReason || '',
          cachedContainsTiny: !!(s._cachedSnapshot && s._cachedSnapshot.includes('Use /skills')),
        };
      }, { sessionId: sid, snapshot: tinyClean });

      expect(afterTinyClean.applied).toBe('reflow');
      expect(afterTinyClean.skipped).toBe('terminal-render-health-regression');
      expect([
        'tiny-snapshot-over-meaningful-terminal',
        'snapshot-loses-final-cues',
      ]).toContain(afterTinyClean.skippedReason);
      expect(afterTinyClean.cachedContainsTiny).toBe(false);

      // The rejected clean snapshot must not have rewritten the pane: wait for the healthy
      // content the asserts below read rather than a fixed 1.2 s settle.
      await waitForTerminalOutput(page, sentinel, { sessionId: sid });
      const text = await getTerminalText(page, sid);
      expect(text).toContain(sentinel);
      expect(text).toContain('Added the terminal restore arbiter');
      expect(text).not.toContain('Use /skills to list available skills');
    } finally {
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('routine clean snapshot cannot rewind a settled Codex terminal to an older busy screen', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = makeCodexTmpDir('stale-busy-snapshot');
    const cwd = makeCodexTmpDir('stale-busy-snapshot-cwd');
    const runner = path.join(fakeDir, 'codex-stale-busy-snapshot');
    const sentinel = `SETTLED_AFTER_FINAL_${crypto.randomUUID()}`;
    const staleMarker = `STALE_BUSY_WORKING_${crypto.randomUUID()}`;
    const settledSnapshot = [
      'What changed:',
      '- Finished the requested implementation.',
      'Verified:',
      `- ${sentinel}`,
      '',
      '> ',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';
    const staleBusySnapshot = [
      staleMarker,
      'Working 9',
      '* Working (7m 05s * esc to interrupt)',
      '> stale previous prompt',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('BOOT\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, 'BOOT', { sessionId: sid });
      await isolateSyntheticSnapshots(page);

      await page.evaluate(async ({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.reset();
        await new Promise((resolve) => s.term.write(snapshot, resolve));
        s._serverDroppedOutput = false;
        s._needsAuthoritativeSnapshot = false;
        s._needsLifecycleSnapshot = false;
        s._waitingForInput = true;
        s._serverLiveStatus = 'idle';
        s._serverLiveStatusAt = Date.now();
        s._terminalFinalSnapshotProtectedAt = Date.now();
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastSkippedReason = '';
        s._snapshotRestoreLastAppliedSource = 'codex-final-exit';
      }, { sessionId: sid, snapshot: settledSnapshot });

      const stateAfterSnapshot = await page.evaluate(({ sessionId, staleSnapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s._terminalFinalSnapshotProtectedAt = Date.now();
        s._snapshotRestoreLastAppliedSource = 'codex-final-exit';
        window.onSnapshot({
          __ctmSyntheticScreenTest: true,
          type: 'snapshot',
          id: sessionId,
          data: staleSnapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'clean-snapshot',
          restoreReason: 'status-bus:idle',
          snapshotMarker: '10:4',
          snapshotCurrentMarker: '10:4',
        });
        return {
          applied: s._snapshotRestoreLastAppliedSource || '',
          skipped: s._snapshotRestoreLastSkippedSource || '',
          skippedReason: s._snapshotRestoreLastSkippedReason || '',
          cachedContainsStale: !!(s._cachedSnapshot && s._cachedSnapshot.includes('STALE_BUSY_WORKING_')),
        };
      }, { sessionId: sid, staleSnapshot: staleBusySnapshot });

      expect(stateAfterSnapshot.applied).toBe('codex-final-exit');
      expect(stateAfterSnapshot.skipped).toBe('clean-snapshot-regression');
      expect(stateAfterSnapshot.skippedReason).toBe('post-final-busy-regression');
      expect(stateAfterSnapshot.cachedContainsStale).toBe(false);
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'stale busy clean snapshot should not replace the settled final result',
      }).toContain(sentinel);
      const text = await getTerminalText(page, sid);
      expect(text).not.toContain(staleMarker);
    } finally {
      await restoreSyntheticSnapshots(page);
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('routine clean snapshot cannot erase a protected final-exit summary', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = makeCodexTmpDir('short-final-snapshot');
    const cwd = makeCodexTmpDir('short-final-snapshot-cwd');
    const runner = path.join(fakeDir, 'codex-short-final-snapshot');
    const sentinel = `PROTECTED_FINAL_SUMMARY_${crypto.randomUUID()}`;
    const finalSnapshot = [
      'What changed:',
      '- Implemented the terminal render controller recovery path.',
      'Validated:',
      `- ${sentinel}`,
      '',
      '[Process exited with code 0]',
      '',
      '> ',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';
    const staleShortSnapshot = [
      'Earlier prompt only',
      '> ',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('BOOT\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, 'BOOT', { sessionId: sid });
      await isolateSyntheticSnapshots(page);

      await page.evaluate(async ({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.reset();
        await new Promise((resolve) => s.term.write(snapshot, resolve));
        s._serverDroppedOutput = false;
        s._needsAuthoritativeSnapshot = false;
        s._needsLifecycleSnapshot = false;
        s._waitingForInput = false;
        s._exited = true;
        s._serverLiveStatus = 'exited';
        s._serverLiveStatusAt = Date.now();
        s._authoritativeSource = 'exit';
        s._authoritativeStatusAt = Date.now();
        s._terminalFinalSnapshotProtectedAt = Date.now();
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastSkippedReason = '';
        s._snapshotRestoreLastAppliedSource = 'codex-final-exit';
      }, { sessionId: sid, snapshot: finalSnapshot });

      const stateAfterSnapshot = await page.evaluate(({ sessionId, staleSnapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s._terminalFinalSnapshotProtectedAt = Date.now();
        s._snapshotRestoreLastAppliedSource = 'codex-final-exit';
        window.onSnapshot({
          __ctmSyntheticScreenTest: true,
          type: 'snapshot',
          id: sessionId,
          data: staleSnapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'clean-snapshot',
          restoreReason: 'status-bus:exited',
          snapshotMarker: '20:4',
          snapshotCurrentMarker: '20:4',
        });
        return {
          applied: s._snapshotRestoreLastAppliedSource || '',
          skipped: s._snapshotRestoreLastSkippedSource || '',
          skippedReason: s._snapshotRestoreLastSkippedReason || '',
          cachedContainsSentinel: !!(s._cachedSnapshot && s._cachedSnapshot.includes('PROTECTED_FINAL_SUMMARY_')),
        };
      }, { sessionId: sid, staleSnapshot: staleShortSnapshot });

      expect(stateAfterSnapshot.applied).toBe('codex-final-exit');
      expect(stateAfterSnapshot.skipped).toBe('clean-snapshot-regression');
      expect(stateAfterSnapshot.skippedReason).toBe('post-final-short-regression');
      expect(stateAfterSnapshot.cachedContainsSentinel).toBe(false);
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'short routine clean snapshot should not replace the protected final result',
      }).toContain(sentinel);
      const text = await getTerminalText(page, sid);
      expect(text).toContain('[Process exited with code 0]');
      expect(text).not.toContain('Earlier prompt only');
    } finally {
      await restoreSyntheticSnapshots(page);
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('protected final-exit screen ignores delayed synthetic Codex repair writers', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = makeCodexTmpDir('final-synthetic-repair');
    const cwd = makeCodexTmpDir('final-synthetic-repair-cwd');
    const runner = path.join(fakeDir, 'codex-final-synthetic-repair');
    const prompt = 'Improve documentation in @filename';
    const sentinel = `SYNTHETIC_REPAIR_FINAL_${crypto.randomUUID()}`;
    const protectedScreen = [
      'Final summary:',
      `- ${sentinel}`,
      '',
      `› ${prompt}`,
      'Working (16s • esc to interrupt)',
      `› ${prompt}`,
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('BOOT\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, 'BOOT', { sessionId: sid });

      const repairState = await page.evaluate(async ({ sessionId, snapshot, promptText }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.reset();
        await new Promise((resolve) => s.term.write(snapshot, resolve));
        s._waitingForInput = false;
        s._exited = true;
        s._serverLiveStatus = 'exited';
        s._serverLiveStatusAt = Date.now();
        s._authoritativeSource = 'exit';
        s._authoritativeStatusAt = Date.now();
        s._terminalFinalSnapshotProtectedAt = Date.now();
        s._snapshotRestoreLastAppliedSource = 'codex-final-exit';
        s._codexNativeComposerSubmittedDraft = promptText;
        s._codexNativeComposerSubmittedAt = Date.now();
        s._codexSubmittedPromptRowsReconciledAt = 0;
        s._codexTransientStatusReconciledAt = 0;

        const writes = [];
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          writes.push(String(data || ''));
          if (typeof cb === 'function') cb();
        };
        let submitted = false;
        let transient = false;
        let compacted = false;
        try {
          submitted = typeof _reconcileCodexStaleSubmittedPromptRows === 'function'
            ? _reconcileCodexStaleSubmittedPromptRows(s, sessionId, 'protected-final-test')
            : null;
          transient = typeof _reconcileCodexTransientStatusRows === 'function'
            ? _reconcileCodexTransientStatusRows(s, sessionId, 'non-running-protected-final-test')
            : null;
          compacted = typeof _compactCodexInternalBlankGap === 'function'
            ? _compactCodexInternalBlankGap(s)
            : null;
        } finally {
          s.term.write = originalWrite;
        }
        return {
          submitted,
          transient,
          compacted,
          writes,
          submittedBlockedReason: s._codexSubmittedPromptRowsReconcileBlockedReason || '',
          transientBlockedReason: s._codexTransientStatusReconcileBlockedReason || '',
          compactBlockedReason: s._codexBlankGapCompactBlockedReason || '',
        };
      }, { sessionId: sid, snapshot: protectedScreen, promptText: prompt });

      expect(repairState.submitted, JSON.stringify(repairState)).toBe(false);
      expect(repairState.transient, JSON.stringify(repairState)).toBe(false);
      expect(repairState.compacted, JSON.stringify(repairState)).toBe(false);
      expect(repairState.writes, JSON.stringify(repairState)).toEqual([]);
      // Both refusals are legitimate: content-v2-authority wins once a frame-v2 has applied, else final-snapshot-protected.
      expect(repairState.submittedBlockedReason).toMatch(/^(final-snapshot-protected|content-v2-authority)$/);
      expect(repairState.transientBlockedReason).toMatch(/^(final-snapshot-protected|content-v2-authority)$/);
      expect(repairState.compactBlockedReason).toMatch(/^(final-snapshot-protected|content-v2-authority)$/);

      const text = await getTerminalText(page, sid);
      expect(text).toContain(sentinel);
      expect(text).toContain(prompt);
    } finally {
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  test('stale snapshot data is not cached or replayed over newer live output', async ({ page }) => {
    test.setTimeout(45000);

    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-stale-data-snapshot-${process.pid}-`));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-stale-data-cwd-${process.pid}-`));
    const runner = path.join(fakeDir, 'codex-stale-data-snapshot');
    const liveSentinel = `LIVE_OUTPUT_AFTER_SNAPSHOT_REQUEST_${crypto.randomUUID()}`;
    const staleMarker = `OLD_FRAME_SHOULD_NOT_RETURN_${crypto.randomUUID()}`;
    const liveSnapshot = [
      'Running current task',
      `- ${liveSentinel}`,
      '> current prompt',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';
    const staleSnapshot = [
      staleMarker,
      'Working from an earlier terminal state',
      '> old prompt',
      'gpt-5.5 xhigh fast - ~/ws/project',
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('BOOT\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24, cwd });
      await waitForTerminalOutput(page, 'BOOT', { sessionId: sid });
      await isolateSyntheticSnapshots(page);

      await page.evaluate(async ({ sessionId, snapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.term.reset();
        await new Promise((resolve) => s.term.write(snapshot, resolve));
        s._serverDroppedOutput = false;
        s._needsAuthoritativeSnapshot = false;
        s._needsLifecycleSnapshot = false;
        s._serverLiveStatus = 'running';
        s._serverLiveStatusAt = Date.now();
        s._snapshotRestoreLastSkippedSource = '';
        s._snapshotRestoreLastSkippedReason = '';
        s._snapshotRestoreLastAppliedSource = 'live-output';
        s._cachedSnapshot = '';
      }, { sessionId: sid, snapshot: liveSnapshot });

      const stateAfterSnapshot = await page.evaluate(({ sessionId, staleSnapshot }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        window.onSnapshot({
          __ctmSyntheticScreenTest: true,
          type: 'snapshot',
          id: sessionId,
          data: staleSnapshot,
          ptyCols: s.term.cols,
          ptyRows: s.term.rows,
          restoreSource: 'clean-snapshot',
          restoreReason: 'output-quiet',
          snapshotMarker: '100:1',
          snapshotCurrentMarker: '140:1',
          stale: true,
        });
        return {
          applied: s._snapshotRestoreLastAppliedSource || '',
          skipped: s._snapshotRestoreLastSkippedSource || '',
          skippedReason: s._snapshotRestoreLastSkippedReason || '',
          cachedContainsStale: !!(s._cachedSnapshot && s._cachedSnapshot.includes('OLD_FRAME_SHOULD_NOT_RETURN_')),
        };
      }, { sessionId: sid, staleSnapshot });

      expect(stateAfterSnapshot.applied).toBe('live-output');
      expect(stateAfterSnapshot.skipped).toBe('stale-snapshot-data');
      expect(stateAfterSnapshot.skippedReason).toBe('output-quiet');
      expect(stateAfterSnapshot.cachedContainsStale).toBe(false);
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'stale clean snapshot data should not replace newer visible output',
      }).toContain(liveSentinel);
      const text = await getTerminalText(page, sid);
      expect(text).not.toContain(staleMarker);
    } finally {
      await restoreSyntheticSnapshots(page);
      try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    }
  });

  // Restored (the conversation view owns the final answer):
  // this case's real subject is Codex
  // terminal rendering after real typed input -- a genuinely typed prompt, the
  // reply, and the render-shape assertions below (no giant blank gap, the prompt
  // and its model footer both stay near the visible bottom, the footer renders
  // after the prompt) are not covered by any other spec. Only the deleted panel's
  // tail (the `_codexFinal` reset and the toggle/toast/panel assertions) is gone;
  // the title no longer references the deleted "latest-answer fallback" feature.
  test('Codex terminal rendering after real typed input keeps the prompt and model footer near the visible bottom', async ({ page }) => {
    test.setTimeout(45000);

    const runner = path.join(makeCodexTmpDir('real-typed-footer-latest'), 'codex-real-typed-footer-latest.js');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let answered = false;
process.stdout.write('READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      const submitted = input;
      input = '';
      if (!answered) {
        answered = true;
        process.stdout.write('\\r\\nWhat changed:\\r\\n\\r\\n');
        process.stdout.write('- Fixed the Codex terminal rendering path for real typed input.\\r\\n');
        process.stdout.write('- Verified the prompt and footer stay attached after output stops.\\r\\n\\r\\n');
        for (let i = 1; i <= 80; i += 1) {
          process.stdout.write('- Render verification line ' + i + ': Codex output remains contiguous.\\r\\n');
        }
        process.stdout.write('Verified:\\r\\n- ctm-render-test covered the Codex prompt/footer shape.\\r\\n');
        process.stdout.write('⚠ MCP client for \\'memda\\' failed to start: test warning that should not become the latest answer.\\r\\n');
        process.stdout.write('› ' + submitted + '\\r\\n');
        process.stdout.write('gpt-5.5 xhigh fast · ~/ws/project\\r\\n');
      } else {
        process.stdout.write('\\r\\nAccepted follow-up: ' + submitted + '\\r\\n› ');
      }
    } else if (ch === '\\u007f') {
      input = input.slice(0, -1);
      process.stdout.write('\\b \\b');
    } else if (ch >= ' ') {
      input += ch;
      process.stdout.write(ch);
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const firstPrompt = 'real codex final answer please';
      const sid = await createSession(page, runner, [], { cols: 120, rows: 18 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });

      await page.evaluate((sessionId) => {
        if (typeof activateTab === 'function') activateTab(sessionId);
        if (typeof focusTerminalIfSafe === 'function') {
          focusTerminalIfSafe(sessionId, { force: true });
        }
      }, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 20 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.keyboard.type(firstPrompt, { delay: 8 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'ctm-render-test covered the Codex prompt/footer shape', {
        sessionId: sid,
      });
      await waitForTerminalOutput(page, 'gpt-5.5 xhigh fast', { sessionId: sid });

      const renderMetrics = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const rows = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          rows.push(line ? line.translateToString(true).trim() : '');
        }
        let maxBlankRun = 0;
        let currentBlankRun = 0;
        let seenText = false;
        let lastPrompt = -1;
        let lastFooter = -1;
        const visibleStart = buf.viewportY || 0;
        const visibleEnd = visibleStart + s.term.rows - 1;
        for (let i = visibleStart; i <= visibleEnd; i++) {
          const text = rows[i];
          if (text) {
            if (seenText) maxBlankRun = Math.max(maxBlankRun, currentBlankRun);
            seenText = true;
            currentBlankRun = 0;
            if (text.startsWith('›')) lastPrompt = i;
            if (/^gpt-[\w.-]+\s+/i.test(text)) lastFooter = i;
          } else if (seenText) {
            currentBlankRun += 1;
          }
        }
        return {
          text: rows.join('\\n'),
          maxBlankRun,
          lastPromptFromBottom: visibleEnd - lastPrompt,
          footerAfterPrompt: lastFooter > lastPrompt,
          cursorY: buf.cursorY,
          rows: s.term.rows,
          viewportY: buf.viewportY,
          baseY: buf.baseY,
        };
      }, sid);
      expect(renderMetrics.text).toContain('What changed:');
      expect(renderMetrics.text).toContain(firstPrompt);
      expect(renderMetrics.maxBlankRun).toBeLessThan(8);
      expect(renderMetrics.lastPromptFromBottom).toBeLessThanOrEqual(4);
      expect(renderMetrics.footerAfterPrompt).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
