'use strict';

// "Show final answer" no longer opens the plain-text "FINAL SUMMARY" panel --
// it switches the pane to the Conversation view and scrolls to the newest
// [data-kind="assistant_final"] row (navigate by identity, never by text).
// Its only entry point is the session actions (⋯) menu item; the toolbar ↗
// button was removed at the user's request. Modeled on
// latest-answer-enabled-stale.spec.js (fixture/session mechanics) and
// codex-durable-final.spec.js (seedStateSyncConversation for durable rows).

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
  installRenderIsolation,
  makeCodexTmpDir,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The injected frames below are dispatched synchronously through the same ws entry point production
// uses, so any handler has already run by the time the evaluate() resolves. Two animation frames order
// the read behind any frame-deferred DOM mount (the idiom of helpers/terminal-helpers.js:71) -- the
// wait the removed 100 ms spacer stood in for, with no wall clock. Nothing can mount the panel later
// anyway: the `.codex-final-panel` markup and every `latest-answer` handler are gone from the client
// bundle, which the structural assertion in the `.codex-final-panel` test below pins.
async function drainFrameWork(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// After a real tab switch the client's own restore work is the async part, so wait on its render
// ledger (window._ctmGetTerminalRenderState, public/js/terminal/runtime-15.js:841): nothing queued,
// scheduled, chunking or snapshot-pending -- a later event on the same ordered channel than the
// switch, then a paint.
async function waitForTerminalPainted(page, sessionId) {
  await page.waitForFunction((sid) => {
    const snapshot = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sid);
    return !!snapshot
      && !snapshot.scheduled && !snapshot.chunking
      && !snapshot.queuedChars && !snapshot.pendingWriteCount && !snapshot.pendingChars
      && !snapshot.snapshotPending;
  }, sessionId);
  await drainFrameWork(page);
}

function domainDbHandleFor(tableName, dataDir) {
  return new Database(resolveTableDbPath(tableName, path.join(dataDir, 'task-manager.db')));
}

// Copied from codex-durable-final.spec.js (not shared across spec files in this
// suite) -- seeds a durable conversation the way a live Codex session stores
// it, synchronously readable via /api/session/messages with no import-pipeline
// dependency (commitConversationBatchV2 bypasses the row-cursor-registry gate
// a raw INSERT would be invisible to).
function seedStateSyncConversation(dataDir, sessionId, opts = {}) {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const userCount = messages.filter(m => m && m.role === 'user').length;
  const firstMessage = (messages.find(m => m && m.role === 'user') || messages[0] || {}).text || '';
  const projectPath = opts.projectPath || '';
  const title = opts.title || 'Final-answer deep-link test';
  const createdAt = opts.createdAt || '2026-05-03T12:00:00Z';
  const modifiedAt = messages.reduce((latest, message) => {
    const timestamp = String(message?.timestamp || '');
    return timestamp > latest ? timestamp : latest;
  }, createdAt);
  const agentId = opts.agentId || crypto.randomUUID();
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
    const startIndex = Number(opts.startIndex) || 0;
    const items = messages.map((m, i) => ({
      stableKey: crypto.randomUUID(),
      sessionId,
      turnId: `turn-${Math.floor((startIndex + i) / 2) + 1}`,
      kind: m && m.role === 'user' ? 'user_prompt' : 'assistant_final',
      text: m && m.text,
      // packages/shared/conversation-admission.js: user_prompt must be 'human', assistant-side rows ''.
      provenance: m && m.role === 'user' ? 'human' : '',
      provider: 'codex',
      model: m && m.role === 'user' ? null : 'gpt-test',
      createdAtMs: m && m.timestamp ? Date.parse(m.timestamp) : baseMs + startIndex + i,
      positionKey: String(startIndex + i + 1).padStart(4, '0'),
    }));
    if (items.length) {
      commitConversationBatchV2(v2Db, {
        items,
        cursor: {
          sourceId: `codex:${agentId}`,
          provider: 'codex',
          sourceFingerprint: `final-answer-deep-link-${sessionId}-${startIndex}`,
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

function codexRunner(name) {
  const runner = path.join(makeCodexTmpDir(name), `codex-${name}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('READY\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

test.describe('Toolbar final-answer deep link', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('the ⋯ menu item deep-links from Terminal to the newest final answer in Conv view', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-a');
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      const finalText = 'The newest final answer for the deep link to land on.';
      seedStateSyncConversation(getServerInfo().dataDir, sid, {
        messages: [
          { role: 'user', text: 'Summarize the change.', timestamp: '2026-05-03T12:00:00Z' },
          { role: 'assistant', text: finalText, timestamp: '2026-05-03T12:01:00Z' },
        ],
      });

      await page.locator(`.session-toolbar[data-session-id="${sid}"] .stream-export-trigger`).click();
      await page.locator(`.session-toolbar[data-session-id="${sid}"] .stream-export-item`, { hasText: 'Show final answer' }).click();

      await expect.poll(() => page.evaluate((sessionId) => _streamState.activeView.get(sessionId), sid))
        .toBe('conversation');

      const row = page.locator(`[id="term-${sid}"] .conversation-view [data-kind="assistant_final"]`).last();
      await expect(row).toContainText(finalText);

      const scroller = page.locator(`[id="term-${sid}"] .conversation-view`);
      const rowBox = await row.boundingBox();
      const scrollerBox = await scroller.boundingBox();
      expect(rowBox).toBeTruthy();
      expect(scrollerBox).toBeTruthy();
      expect(rowBox.y).toBeGreaterThanOrEqual(scrollerBox.y - 4);
      expect(rowBox.y).toBeLessThanOrEqual(scrollerBox.y + scrollerBox.height + 4);

      expect(await page.locator('.codex-final-panel.visible').count()).toBe(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('the Conv view is never pre-opened, so the deep link must fetch before it can land', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-b');
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      // The Conv view for this session has never been opened, so its
      // .conversation-view container starts with zero rendered rows -- the
      // newest final answer is necessarily outside the (empty) initially
      // rendered window, forcing openFinalAnswerInConversation onto its
      // fetch-then-render branch rather than finding a row already there.
      const finalText = 'Only reachable once the deep link fetches fresh conversation data.';
      seedStateSyncConversation(getServerInfo().dataDir, sid, {
        messages: [
          { role: 'user', text: 'Summarize the change.', timestamp: '2026-05-03T12:00:00Z' },
          { role: 'assistant', text: finalText, timestamp: '2026-05-03T12:01:00Z' },
        ],
      });

      const result = await page.evaluate((sessionId) => openFinalAnswerInConversation(sessionId), sid);
      expect(result).toBe('loaded-then-scrolled');

      await expect.poll(() => page.evaluate((sessionId) => _streamState.activeView.get(sessionId), sid))
        .toBe('conversation');
      const row = page.locator(`[id="term-${sid}"] .conversation-view [data-kind="assistant_final"]`).last();
      await expect(row).toContainText(finalText);
      expect(await page.locator('.codex-final-panel.visible').count()).toBe(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('no final answer at all toasts and never touches the view (no switch, no revert)', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-c');
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      // openFinalAnswerInConversation resolves the
      // newest assistant_final row from server data BEFORE ever switching the
      // view, so a miss must call setSessionView zero times -- no
      // switch-to-conversation-then-revert-to-terminal cascade (which used to
      // double-fire subscribe/unsubscribe, an unawaited re-prime,
      // _renderCodexFinalPanel, and _primeLatestAnswerForTerminal).
      await page.evaluate(() => {
        window.__setSessionViewCallCount = 0;
        const original = window.setSessionView;
        window.__originalSetSessionView = original;
        window.setSessionView = function(...args) {
          window.__setSessionViewCallCount += 1;
          return original.apply(this, args);
        };
      });

      // Contract v4: a session with NO row source at all answers 503 no_canonical_source
      // ("history still importing"), which is `fetch-failed`, not a miss. A session whose durable
      // rows hold a prompt but no assistant_final is the real "no final answer yet" case.
      seedStateSyncConversation(getServerInfo().dataDir, sid, {
        messages: [
          { role: 'user', text: 'Summarize the change.', timestamp: '2026-05-03T12:00:00Z' },
        ],
      });
      const result = await page.evaluate((sessionId) => openFinalAnswerInConversation(sessionId), sid);
      expect(result).toBe('no-final-answer');

      const setSessionViewCallCount = await page.evaluate(() => window.__setSessionViewCallCount);
      expect(setSessionViewCallCount, 'a miss must never call setSessionView (no switch, no revert)').toBe(0);

      await expect(page.locator('#toast-container .toast-msg')).toContainText('No final answer yet');
      expect(await page.evaluate((sessionId) => _streamState.activeView.get(sessionId), sid)).not.toBe('conversation');
      await expect(page.locator(`[id="term-${sid}"] .xterm`)).toBeVisible();
      expect(await page.locator('.codex-final-panel.visible').count()).toBe(0);

      await page.evaluate(() => { window.setSessionView = window.__originalSetSessionView; });
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('the terminal toolbar has no ↗ final-answer button, even for a Conv-capable session', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-d');
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      await expect(page.locator(`.session-toolbar[data-session-id="${sid}"] [data-action="final-answer-open"]`)).toHaveCount(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('the .codex-final-panel element never exists, and an incoming latest-answer ws frame is ignored with no console error', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-f');
    const consoleErrors = [];
    // Filter routine resource-load noise (e.g. a favicon 404), same allowance
    // other rendering specs use (multi-tab-stress.spec.js, tab-switch-queue.spec.js) --
    // unrelated to whether the client handled the ws frame.
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => { consoleErrors.push(String(err && err.message || err)); });
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      // No panel node at all after session open: no conversation-row content
      // inside the terminal surface, and no DOM node to render it into.
      expect(await page.evaluate(() => document.querySelector('.codex-final-panel'))).toBeNull();
      // Structural half of the same property (the assertion the 100 ms spacers below used to stand
      // in for): the panel renderer itself is gone from the client, so no later event can mount it.
      expect(await page.evaluate(() => typeof window._renderCodexFinalPanel)).toBe('undefined');

      // The server emitter is deleted, so a real `latest-answer` frame can no longer
      // arrive -- this injects one synthetically through the real ws dispatch (window._ws
      // .onmessage, the same entry point production messages arrive through, per the
      // pattern in prompt-nav-cache.spec.js) to pin that an unrecognized frame type is
      // still silently dropped: no handler, no DOM, no console error (unknown msg.type
      // falls through the dispatch switch's default).
      await page.evaluate((sessionId) => {
        window._ws.onmessage({
          data: JSON.stringify({
            type: 'latest-answer',
            id: sessionId,
            text: 'A rescued answer the deleted panel would have rendered.',
            timestamp: Date.now(),
            fingerprint: 'synthetic-test-fingerprint',
            terminalMissing: true,
            source: 'task_complete',
          }),
        });
      }, sid);
      await drainFrameWork(page);
      expect(await page.evaluate(() => document.querySelector('.codex-final-panel'))).toBeNull();

      // Same for the legacy alias and the clear frame.
      await page.evaluate((sessionId) => {
        window._ws.onmessage({ data: JSON.stringify({ type: 'codex-terminal-final', id: sessionId, text: 'x', timestamp: Date.now() }) });
        window._ws.onmessage({ data: JSON.stringify({ type: 'latest-answer-clear', id: sessionId }) });
      }, sid);
      await drainFrameWork(page);
      expect(await page.evaluate(() => document.querySelector('.codex-final-panel'))).toBeNull();

      // Resume/reattach: switch to a SECOND session (switching to
      // the already-active tab is a no-op that proves nothing) and back, re-creating the
      // terminal tab (session-tab-reuse path) -- still no panel node afterward.
      const otherSid = await createSession(page, 'node', ['-e',
        'process.stdout.write("===FINAL_PANEL_OTHER_SESSION===\\n"); setInterval(()=>{}, 60000)']);
      await waitForTerminalOutput(page, '===FINAL_PANEL_OTHER_SESSION===', { sessionId: otherSid });
      await switchTab(page, otherSid);
      await switchTab(page, sid);
      await waitForTerminalPainted(page, sid);
      expect(await page.evaluate(() => document.querySelector('.codex-final-panel'))).toBeNull();

      expect(consoleErrors, `no console errors, got: ${JSON.stringify(consoleErrors)}`).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('the TERMINAL RESTORE menu "Show final answer" lands the same as the toolbar button', async ({ page }) => {
    const runner = codexRunner('final-answer-deep-link-e');
    try {
      const sid = await createSession(page, runner, [], { id: crypto.randomUUID(), cols: 100, rows: 24 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await switchTab(page, sid);

      const finalText = 'Reached via the terminal restore menu, not the toolbar button.';
      seedStateSyncConversation(getServerInfo().dataDir, sid, {
        messages: [
          { role: 'user', text: 'Summarize via the restore menu.', timestamp: '2026-05-03T12:00:00Z' },
          { role: 'assistant', text: finalText, timestamp: '2026-05-03T12:01:00Z' },
        ],
      });

      // Open the kebab (...) menu, then its "Terminal restore" section.
      const toolbar = page.locator(`.session-toolbar[data-session-id="${sid}"]`);
      await toolbar.locator('.stream-export-trigger').click();
      await toolbar.locator('.stream-export-item', { hasText: 'Show final answer' }).click();

      await expect.poll(() => page.evaluate((sessionId) => _streamState.activeView.get(sessionId), sid))
        .toBe('conversation');
      const row = page.locator(`[id="term-${sid}"] .conversation-view [data-kind="assistant_final"]`).last();
      await expect(row).toContainText(finalText);
      expect(await page.locator('.codex-final-panel.visible').count()).toBe(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
