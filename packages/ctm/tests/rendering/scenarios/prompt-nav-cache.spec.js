// @ts-check
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const path = require('path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

test.describe('Prompt navigation dropdown cache', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('lazy terminal activation keeps the stale-prone prompt dropdown hidden', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-default-lazy-session';
      const agentId = '55555555-5555-4555-8555-555555555555';
      const oldFetch = window.fetch;
      const oldActiveTab = window._ctmState.activeTab;
      const oldTabOrder = window._ctmState.tabOrder.slice();
      const urls = [];

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          urls.push(url);
          return new Response(JSON.stringify([
            { role: 'user', text: 'First default prompt', timestamp: '2026-05-06T14:00:00Z' },
            { role: 'assistant', text: 'First answer', timestamp: '2026-05-06T14:00:01Z' },
            { role: 'user', text: 'Second default prompt', timestamp: '2026-05-06T14:01:00Z' },
          ]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      _createTerminalStub(sid);
      const stub = window._ctmState.sessions.get(sid);
      stub.meta = { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId };
      window._ctmState.tabOrder.push(sid);

      try {
        activateTab(sid);
        // Proving an ABSENCE (lazy activation never schedules the prompt fetch) needs a causal
        // barrier, not a delay: two animation frames run after every task activateTab
        // could have queued, so a deferred fetch/mount would have happened before we assert it
        // never did (the same barrier openCTM uses, terminal-helpers.js).
        await new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
        const session = window._ctmState.sessions.get(sid);
        return {
          navMounted: !!session.container.querySelector('.prompt-nav'),
          badge: session.container.querySelector('.prompt-nav-badge')?.textContent || '',
          dropdownOpen: !!session.container.querySelector('.prompt-nav-list'),
          prompts: session.promptPreviews ? session.promptPreviews.slice() : [],
          urls,
        };
      } finally {
        const session = window._ctmState.sessions.get(sid);
        try { clearTimeout(session?._snapshotRetryTimer); } catch {}
        try { clearTimeout(session?._blankCheckTimer); } catch {}
        try { clearTimeout(session?._scrollBottomGuard); } catch {}
        try { session?.term?.dispose(); } catch {}
        try { session?.container?.remove(); } catch {}
        window._ctmState.sessions.delete(sid);
        window._ctmState.activeTab = oldActiveTab;
        window._ctmState.tabOrder = oldTabOrder;
        window.fetch = oldFetch;
      }
    });

    expect(result.navMounted).toBe(false);
    expect(result.dropdownOpen).toBe(false);
    expect(result.urls).toHaveLength(0);
    expect(result.prompts).toEqual([]);
    expect(result.badge).toBe('');
  });

  test('backend prompt dropdown serves durable message rows when cursor publication is stale', async ({ page }) => {
    const sid = crypto.randomUUID();
    const agentId = crypto.randomUUID();
    const equalCountSid = crypto.randomUUID();
    const equalCountAgentId = crypto.randomUUID();
    const { dataDir } = getServerInfo();
    const baseDbPath = path.join(dataDir, 'task-manager.db');
    const coreDbPath = resolveTableDbPath('ctm_sessions', baseDbPath);
    // session_message_rows is retired; the prompt index reads Conversation
    // Store v2 (conversation_text_items_v2 + placement), seeded the way codex-durable-final.spec.js does.
    const rowsDbPath = resolveTableDbPath('conversation_text_items_v2', baseDbPath);
    const coreDb = new Database(coreDbPath);
    const rowsDb = rowsDbPath === coreDbPath ? coreDb : new Database(rowsDbPath);
    const seedV2Items = (sessionId, sourceId, rows) => commitConversationBatchV2(rowsDb, {
      items: rows.map((row, i) => ({
        stableKey: crypto.randomUUID(),
        sessionId,
        turnId: `turn-${Math.floor(i / 2) + 1}`,
        kind: row.role === 'user' ? 'user_prompt' : 'assistant_final',
        provenance: row.role === 'user' ? 'human' : '',
        text: row.text,
        provider: 'codex',
        model: row.role === 'user' ? null : 'gpt-test',
        createdAtMs: Date.parse(row.timestamp),
        positionKey: String(i + 1).padStart(4, '0'),
      })),
      cursor: {
        sourceId: `codex:${sourceId}`,
        provider: 'codex',
        sourceFingerprint: `prompt-nav-stale-fixture-${sessionId}`,
        byteOffset: rows.length,
        sourceSize: rows.length,
        parserVersion: 1,
      },
      nowMs: Date.now(),
    });
    try {
      coreDb.prepare(`
        INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title)
        VALUES (?, 'codex', '/tmp/prompt-source', '/tmp/prompt-source', 'Prompt source test')
      `).run(sid);
      coreDb.prepare(`
        INSERT OR REPLACE INTO agent_sessions
          (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, last_user_content, file_size, modified_at, user_msg_count)
        VALUES (?, ?, 'codex', '/tmp/prompt-source', '', 'Old cached prompt', 'Old cached prompt', 100, '2026-05-06T14:00:00.000Z', 1)
      `).run(agentId, sid);
      seedV2Items(sid, agentId, [
        { role: 'user', text: 'Old cached prompt', timestamp: '2026-05-06T14:00:00.000Z' },
        { role: 'assistant', text: 'Old answer', timestamp: '2026-05-06T14:00:01.000Z' },
        { role: 'user', text: 'Newest prompt from durable message index', timestamp: '2026-05-06T14:02:00.000Z' },
      ]);

      coreDb.prepare(`
        INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title)
        VALUES (?, 'codex', '/tmp/prompt-source', '/tmp/prompt-source', 'Prompt source equal-count test')
      `).run(equalCountSid);
      coreDb.prepare(`
        INSERT OR REPLACE INTO agent_sessions
          (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, last_user_content, file_size, modified_at, user_msg_count)
        VALUES (?, ?, 'codex', '/tmp/prompt-source', '', 'Stale cached replacement prompt', 'Stale cached replacement prompt', 100, '2026-05-06T14:03:00.000Z', 1)
      `).run(equalCountAgentId, equalCountSid);
      seedV2Items(equalCountSid, equalCountAgentId, [
        { role: 'user', text: 'Fresh replacement prompt from durable index', timestamp: '2026-05-06T14:03:30.000Z' },
      ]);
    } finally {
      if (rowsDb !== coreDb) rowsDb.close();
      coreDb.close();
    }

    const result = await page.evaluate(async ({ sid, agentId, equalCountSid }) => {
      const promptsRaw = await fetch(`/api/session/prompts?id=${encodeURIComponent(sid)}&token=${state.token}&refresh=1`).then(r => r.json());
      const versionRaw = await fetch(`/api/session/prompt-version?id=${encodeURIComponent(sid)}&token=${state.token}`).then(r => r.json());
      const equalCountRaw = await fetch(`/api/session/prompts?id=${encodeURIComponent(equalCountSid)}&token=${state.token}&refresh=1`).then(r => r.json());
      const equalCountVersionRaw = await fetch(`/api/session/prompt-version?id=${encodeURIComponent(equalCountSid)}&token=${state.token}`).then(r => r.json());

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
        },
      };
      window._ctmState.sessions.set(sid, session);
      try {
        await scanPromptLines(sid, { force: true, noCache: true });
        await promptNavToggleList(sid);
        return {
          promptSource: promptsRaw.source,
          promptCount: promptsRaw.count,
          promptLast: promptsRaw.prompts?.[promptsRaw.prompts.length - 1]?.text || '',
          versionSource: versionRaw.source,
          versionCount: versionRaw.userPromptCount,
          versionLast: versionRaw.lastPromptPreview,
          equalCountSource: equalCountRaw.source,
          equalCountCount: equalCountRaw.count,
          equalCountPrompts: (equalCountRaw.prompts || []).map(p => p.text),
          equalCountVersionSource: equalCountVersionRaw.source,
          equalCountVersionCount: equalCountVersionRaw.userPromptCount,
          equalCountVersionLast: equalCountVersionRaw.lastPromptPreview,
          previews: session.promptPreviews ? session.promptPreviews.slice() : [],
          items: Array.from(container.querySelectorAll('.prompt-nav-list-item'))
            .map(el => (el.querySelector('.prompt-text') || el).textContent.trim()),
        };
      } finally {
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    }, { sid, agentId, equalCountSid });

    // Direct fixture SQL intentionally bypasses the production row-cursor
    // publisher. The API must report that stale control-plane state honestly
    // while still rendering the durable rows it can read.
    expect(result.promptSource).toBe('message-index-stale');
    expect(result.promptCount).toBe(2);
    expect(result.promptLast).toBe('Newest prompt from durable message index');
    expect(result.versionSource).toBe('message-index-stale');
    expect(result.versionCount).toBe(2);
    expect(result.versionLast).toBe('Newest prompt from durable message index');
    expect(result.equalCountSource).toBe('message-index-stale');
    expect(result.equalCountCount).toBe(1);
    expect(result.equalCountPrompts).toEqual(['Fresh replacement prompt from durable index']);
    expect(result.equalCountVersionSource).toBe('message-index-stale');
    expect(result.equalCountVersionCount).toBe(1);
    expect(result.equalCountVersionLast).toBe('Fresh replacement prompt from durable index');
    expect(result.previews).toEqual(['Old cached prompt', 'Newest prompt from durable message index']);
    expect(result.items[0]).toBe('Newest prompt from durable message index');
  });

  test('conversation prime updates prompt nav from the same fresh messages', async ({ page }) => {
    await installConversationV4Mock(page);
    const result = await page.evaluate(async () => {
      const sid = 'prompt-conversation-sync-session';
      const agentId = '22222222-2222-4222-8222-222222222222';
      const oldFetch = window.fetch;
      const urls = [];

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/messages')) {
          urls.push(url);
          // conversation contract v4: the Conversation prime consumes
          // whole-turn pages; a legacy `{messages}` body is rejected and the next lookup id tried.
          return window.__v4.response(window.__v4.page([
            { role: 'user', text: 'Old prompt', timestamp: '2026-05-06T14:00:00Z' },
            { role: 'assistant', text: 'Old answer', timestamp: '2026-05-06T14:00:01Z' },
            { role: 'user', text: 'Newest prompt from conversation', timestamp: '2026-05-06T14:01:00Z' },
          ]));
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      const conv = document.createElement('div');
      conv.className = 'conversation-view';
      conv.dataset.sessionId = sid;
      conv.dataset.turnMode = 'conversation';
      container.appendChild(conv);
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1],
        promptPreviews: ['Old prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await _primeConversationView(sid, conv, { force: true });
        await promptNavToggleList(sid);
        const items = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        return {
          prompts: session.promptPreviews.slice(),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
          items,
          urls,
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.urls.length).toBe(1);
    expect(result.prompts).toEqual(['Old prompt', 'Newest prompt from conversation']);
    expect(result.badge).toBe('2 prompts');
    expect(result.items[0]).toBe('Newest prompt from conversation');
  });

  test('Codex composed snapshots hydrate prompt metadata without repainting terminal history', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-codex-composed-history-session';
      const agentId = '44444444-4444-4444-8444-444444444444';
      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      let writes = 0;
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1, -1],
        promptPreviews: ['Older prompt from DB', 'Already submitted prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          write() { writes += 1; },
          refresh() {},
          scrollToLine() {},
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        const parsed = window._ctmCodexPromptPreviewsFromComposedSnapshot([
          '\x1b[1;36m> Snapshot-only older tail\x1b[0m',
          '\x1b[1;36m> Already submitted prompt\x1b[0m',
          '\x1b[1;36m> Prompt that arrived in composed history\x1b[0m',
          '\x1b[32m• assistant output\x1b[0m',
        ].join('\r\n'));
        const changed = window._ctmHydrateCodexPromptHistoryFromSnapshot(sid, {
          codexRolloutComposed: true,
          data: [
            '\x1b[1;36m> Snapshot-only older tail\x1b[0m',
            '\x1b[1;36m> Already submitted prompt\x1b[0m',
            '\x1b[1;36m> Prompt that arrived in composed history\x1b[0m',
          ].join('\r\n'),
        });
        await promptNavToggleList(sid);
        const items = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        return {
          parsed,
          changed,
          writes,
          prompts: session.promptPreviews.slice(),
          lines: session.promptLines.slice(),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
          items,
        };
      } finally {
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.parsed).toEqual([
      'Snapshot-only older tail',
      'Already submitted prompt',
      'Prompt that arrived in composed history',
    ]);
    expect(result.changed).toBe(true);
    expect(result.writes).toBe(0);
    expect(result.prompts).toEqual([
      'Older prompt from DB',
      'Snapshot-only older tail',
      'Already submitted prompt',
      'Prompt that arrived in composed history',
    ]);
    expect(result.lines).toEqual([-1, -1, -1, -1]);
    expect(result.badge).toBe('4 prompts');
    expect(result.items[0]).toBe('Prompt that arrived in composed history');
  });

  test('narrow composed snapshots overlap full durable prompts without truncated duplicates', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = 'prompt-codex-narrow-composed-history';
      const fullPrompt = 'Investigate why the terminal prompt chip points at the wrong historical turn';
      const truncatedPrompt = 'Investigate why the terminal prompt chip';
      const container = document.createElement('div');
      document.body.appendChild(container);
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex' },
        promptLines: [-1],
        promptPreviews: [fullPrompt],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };
      window._ctmState.sessions.set(sid, session);
      try {
        const changed = window._ctmHydrateCodexPromptHistoryFromSnapshot(sid, {
          codexRolloutComposed: true,
          data: [
            `> ${truncatedPrompt}`,
            '> Apply the reviewed viewport-anchor design',
          ].join('\r\n'),
        });
        return {
          changed,
          prompts: session.promptPreviews.slice(),
        };
      } finally {
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.changed).toBe(true);
    expect(result.prompts).toEqual([
      'Investigate why the terminal prompt chip points at the wrong historical turn',
      'Apply the reviewed viewport-anchor design',
    ]);
  });

  test('composed snapshots preserve distinct prompts that only share a prefix', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = 'prompt-codex-shared-prefix-history';
      const firstPrompt = 'Investigate the terminal prompt chip';
      const secondPrompt = 'Investigate the terminal prompt chip again';
      const container = document.createElement('div');
      document.body.appendChild(container);
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex' },
        promptLines: [-1],
        promptPreviews: [firstPrompt],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };
      window._ctmState.sessions.set(sid, session);
      try {
        window._ctmHydrateCodexPromptHistoryFromSnapshot(sid, {
          codexRolloutComposed: true,
          data: `> ${secondPrompt}\r\n`,
        });
        return session.promptPreviews.slice();
      } finally {
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result).toEqual([
      'Investigate the terminal prompt chip',
      'Investigate the terminal prompt chip again',
    ]);
  });

  test('role-typed websocket stream events refresh an open prompt menu', async ({ page }) => {
    await installConversationV4Mock(page);
    const result = await page.evaluate(async () => {
      const sid = 'prompt-live-role-envelope-session';
      const agentId = '33333333-3333-4333-8333-333333333333';
      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      const conv = document.createElement('div');
      conv.className = 'conversation-view';
      conv.dataset.sessionId = sid;
      conv.dataset.turnMode = 'conversation';
      container.appendChild(conv);
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1],
        promptPreviews: ['Already cached prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };

      window._ctmState.sessions.set(sid, session);
      // the turn-keyed timeline only appends a live prompt to a view whose
      // structure a v4 prime built, so prime from a mocked whole-turn page (one cached prompt).
      const oldFetch = window.fetch;
      window.fetch = async (input, init) => {
        if (String(input).startsWith('/api/session/messages')) {
          return window.__v4.response(window.__v4.page([
            { role: 'user', text: 'Already cached prompt', timestamp: '2026-05-06T14:00:00Z' },
          ]));
        }
        return oldFetch(input, init);
      };
      try {
        await _primeConversationView(sid, conv, { force: true });
        window.fetch = oldFetch;
        await promptNavToggleList(sid);
        const before = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        // Live user rows arrive stamped by the server.
        window._ws.onmessage({
          data: JSON.stringify({
            type: 'user',
            ctmSessionId: sid,
            sessionId: agentId,
            timestamp: Date.now(),
            data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: 'Live role-envelope prompt' },
          }),
        });
        // The live row lands on the client's own ordered channel: two frames run after every task
        // and microtask the frame handler queued, so the row is painted before we sample it.
        await new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
        const after = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        const turns = Array.from(conv.querySelectorAll('.prompt-turn-prompt .msg-text'))
          .map(el => el.textContent.trim());
        return {
          before,
          after,
          prompts: session.promptPreviews.slice(),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
          turns,
        };
      } finally {
        window.fetch = oldFetch;
        _streamState._primed.delete(sid);
        _streamState._primedTarget.delete(sid);
        _streamState._parentUuidSeen.delete(sid);
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.before).toEqual(['Already cached prompt']);
    expect(result.prompts).toEqual(['Already cached prompt', 'Live role-envelope prompt']);
    expect(result.after[0]).toBe('Live role-envelope prompt');
    expect(result.badge).toBe('2 prompts');
    expect(result.turns).toContain('Live role-envelope prompt');
  });

  test('cached authoritative prompt scans preserve only the not-yet-indexed live tail', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-live-tail-authoritative-scan';
      const agentId = '88888888-8888-4888-8888-888888888888';
      const oldFetch = window.fetch;
      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1],
        promptPreviews: ['Indexed prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          registerMarker() { return null; },
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };
      window._ctmState.sessions.set(sid, session);
      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          return new Response(JSON.stringify({
            prompts: [{ role: 'user', text: 'Indexed prompt' }],
            cacheFresh: true,
            promptFingerprint: 'server-v1',
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      try {
        window._ctmRecordLivePromptPreview(sid, 'Live prompt not indexed yet');
        const before = session.promptPreviews.slice();
        await scanPromptLines(sid, { force: true, noCache: true });
        const afterStaleScan = session.promptPreviews.slice();

        window.fetch = async (input, init) => {
          const url = String(input);
          if (url.startsWith('/api/session/prompts')) {
            return new Response(JSON.stringify({
              prompts: [
                { role: 'user', text: 'Indexed prompt' },
                { role: 'user', text: 'Live prompt not indexed yet' },
              ],
              cacheFresh: true,
              promptFingerprint: 'server-v2',
            }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return oldFetch(input, init);
        };
        await scanPromptLines(sid, { force: true, noCache: true });
        return {
          before,
          afterStaleScan,
          afterCaughtUpScan: session.promptPreviews.slice(),
          liveTail: Array.isArray(session._livePromptPreviewsSince)
            ? session._livePromptPreviewsSince.slice()
            : null,
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.before).toEqual(['Indexed prompt', 'Live prompt not indexed yet']);
    expect(result.afterStaleScan).toEqual(['Indexed prompt', 'Live prompt not indexed yet']);
    expect(result.afterCaughtUpScan).toEqual(['Indexed prompt', 'Live prompt not indexed yet']);
    expect(result.liveTail).toEqual([]);
  });

  test('older overlapping prompt API responses cannot overwrite newer truth', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-api-response-order';
      const agentId = '77777777-7777-4777-8777-777777777777';
      const oldFetch = window.fetch;
      const resolvers = [];
      let resolveBothRequests;
      const bothRequests = new Promise(resolve => { resolveBothRequests = resolve; });
      const container = document.createElement('div');
      container.innerHTML = '<div class="prompt-nav"><span class="prompt-nav-badge"></span></div>';
      document.body.appendChild(container);
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1],
        promptPreviews: ['Initial prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          registerMarker() { return null; },
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };
      window._ctmState.sessions.set(sid, session);
      window.fetch = async (input, init) => {
        if (String(input).startsWith('/api/session/prompts')) {
          return new Promise((resolve) => {
            resolvers.push(resolve);
            if (resolvers.length === 2) resolveBothRequests();
          });
        }
        return oldFetch(input, init);
      };

      try {
        const older = scanPromptLines(sid, { force: true, noCache: true });
        const newer = scanPromptLines(sid, { force: true, noCache: true });
        await bothRequests;
        resolvers[1](new Response(JSON.stringify({
          prompts: [
            { role: 'user', text: 'Initial prompt' },
            { role: 'user', text: 'Newest prompt' },
          ],
          promptFingerprint: 'newer',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
        await newer;
        resolvers[0](new Response(JSON.stringify({
          prompts: [{ role: 'user', text: 'Initial prompt' }],
          promptFingerprint: 'older',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
        await older;
        return {
          prompts: session.promptPreviews.slice(),
          requestSeq: session._promptNavApiRequestSeq,
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.prompts).toEqual(['Initial prompt', 'Newest prompt']);
    expect(result.requestSeq).toBe(2);
  });

  test('stream-init live tail repairs prompt menu after stale conversation prime', async ({ page }) => {
    await installConversationV4Mock(page);
    const result = await page.evaluate(async () => {
      const sid = 'prompt-stream-init-tail-session';
      const agentId = '33333333-3333-4333-8333-444444444444';
      const oldFetch = window.fetch;
      const messageUrls = [];

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/messages')) {
          messageUrls.push(url);
          // contract-v4 whole-turn page (legacy `{messages}` bodies are rejected).
          return window.__v4.response(window.__v4.page([
            { role: 'user', text: 'Old cached prompt', timestamp: '2026-05-15T10:00:00Z', id: 'old-user' },
            { role: 'assistant', text: 'Old answer', timestamp: '2026-05-15T10:00:01Z', id: 'old-assistant' },
          ]));
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      const conv = document.createElement('div');
      conv.className = 'conversation-view';
      conv.dataset.sessionId = sid;
      conv.dataset.turnMode = 'conversation';
      container.appendChild(conv);
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [-1],
        promptPreviews: ['Old cached prompt'],
        promptNavIdx: -1,
        writer: { followMode: true, _userScrollLocked: false },
        term: {
          rows: 24,
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
          refresh() {},
          scrollToLine() {},
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await promptNavToggleList(sid);
        const before = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());

        // Live user rows arrive stamped by the server.
        handleStreamMessage({
          type: 'stream-init',
          ctmSessionId: sid,
          sessionId: agentId,
          events: [{
            type: 'stream-event',
            eventType: 'user',
            sessionId: agentId,
            ctmSessionId: sid,
            timestamp: '2026-05-16T13:56:00Z',
            data: {
              type: 'user',
              kind: 'user_prompt',
              provenance: 'human',
              text: 'Newest prompt from stream init tail',
              parentUuid: 'new-user',
            },
          }],
        });

        await new Promise((resolve, reject) => {
          const started = Date.now();
          function poll() {
            const items = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
              .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
            const turns = Array.from(conv.querySelectorAll('.prompt-turn-prompt .msg-text'))
              .map(el => el.textContent.trim());
            if (items[0] === 'Newest prompt from stream init tail' && turns.includes('Newest prompt from stream init tail')) {
              resolve();
              return;
            }
            if (Date.now() - started > 2000) {
              reject(new Error('stream-init tail did not update conversation and prompt nav'));
              return;
            }
            setTimeout(poll, 20);
          }
          poll();
        });

        const after = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        const turns = Array.from(conv.querySelectorAll('.prompt-turn-prompt .msg-text'))
          .map(el => el.textContent.trim());
        return {
          before,
          after,
          prompts: session.promptPreviews.slice(),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
          turns,
          messageUrls,
        };
      } finally {
        _streamState._primed.delete(sid);
        _streamState._primedTarget.delete(sid);
        _streamState._priming.delete(sid);
        _streamState._primingTarget.delete(sid);
        _streamState._pendingEvents.delete(sid);
        _streamState._parentUuidSeen.delete(sid);
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.before).toEqual(['Old cached prompt']);
    expect(result.prompts).toEqual(['Old cached prompt', 'Newest prompt from stream init tail']);
    expect(result.after[0]).toBe('Newest prompt from stream init tail');
    expect(result.badge).toBe('2 prompts');
    expect(result.turns).toContain('Newest prompt from stream init tail');
    expect(result.messageUrls.length).toBe(1);
  });

  test('dropdown opens cached prompt list immediately, then refreshes stale data', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-cache-session';
      const agentId = '11111111-1111-4111-8111-111111111111';
      const oldFetch = window.fetch;
      const urls = [];
      const versionUrls = [];
      const messageUrls = [];
      let mode = 'old';

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompt-version')) {
          versionUrls.push(url);
          return new Response(JSON.stringify({
            cacheAvailable: true,
            cacheFresh: false,
            userPromptCount: 2,
            lastPromptPreview: 'Newest real prompt',
            promptFingerprint: 'server-new',
            fileChangedSinceCache: true,
            fileSignature: 'changed-file',
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('/api/session/messages')) messageUrls.push(url);
        if (url.startsWith('/api/session/prompts')) {
          urls.push(url);
          const messages = mode === 'old'
            ? [
                { role: 'user', text: 'Old prompt', timestamp: '2026-04-30T20:00:00Z' },
              ]
            : [
                { role: 'user', text: 'Old prompt', timestamp: '2026-04-30T20:00:00Z' },
                { role: 'assistant', text: 'Old answer', timestamp: '2026-04-30T20:00:01Z' },
                { role: 'user', text: 'Newest real prompt', timestamp: '2026-04-30T20:01:00Z' },
              ];
          return new Response(JSON.stringify(messages), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
        },
      };

      window._ctmState.sessions.set(sid, session);
      const originalBackground = window._refreshPromptNavListInBackground;
      let resolveBackground;
      const backgroundDone = new Promise(resolve => { resolveBackground = resolve; });
      window._refreshPromptNavListInBackground = async (...args) => {
        try { return await originalBackground(...args); }
        finally { resolveBackground(); }
      };
      try {
        await scanPromptLines(sid, { force: true, noCache: true });
        const seeded = session.promptPreviews.slice();
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) {
            _promptScanCache[key].ts = Date.now() - PROMPT_NAV_REVALIDATE_MS - 10;
            _promptScanCache[key].versionCheckedAt = Date.now() - PROMPT_NAV_REVALIDATE_MS - 10;
          }
        }
        mode = 'new';
        await promptNavToggleList(sid);
        const immediateItems = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        await backgroundDone;
        const refreshedItems = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        return {
          seeded,
          immediateItems,
          refreshedItems,
          urls,
          versionUrls,
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
        };
      } finally {
        window.fetch = oldFetch;
        window._refreshPromptNavListInBackground = originalBackground;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.seeded).toEqual(['Old prompt']);
    expect(result.urls.length).toBeGreaterThanOrEqual(2);
    expect(result.urls[0]).toContain('refresh=1');
    expect(result.urls[result.urls.length - 1]).toContain('refresh=1');
    expect(result.versionUrls.length).toBe(1);
    expect(result.immediateItems).toEqual(['Old prompt']);
    expect(result.refreshedItems[0]).toBe('Newest real prompt');
    expect(result.refreshedItems[1]).toBe('Old prompt');
    expect(result.badge).toBe('2 prompts');
  });

  test('stale dropdown repairs unchanged prompt version from fresh conversation tail', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-version-unchanged-session';
      const agentId = '11111111-1111-4111-8111-111111111112';
      const oldFetch = window.fetch;
      const promptUrls = [];
      const versionUrls = [];
      const messageUrls = [];

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompt-version')) {
          versionUrls.push(url);
          return new Response(JSON.stringify({
            cacheAvailable: true,
            cacheFresh: true,
            userPromptCount: 1,
            lastPromptPreview: 'Still current prompt',
            promptFingerprint: 'server-same',
            fileChangedSinceCache: false,
            fileSignature: 'same-file',
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('/api/session/messages')) {
          messageUrls.push(url);
          return new Response(JSON.stringify({
            messages: [
              { role: 'user', text: 'Still current prompt', timestamp: '2026-04-30T20:00:00Z' },
              { role: 'assistant', text: 'Still current answer', timestamp: '2026-04-30T20:00:01Z' },
              { role: 'user', text: 'Fresh conversation-only prompt', timestamp: '2026-04-30T20:01:00Z' },
            ],
            total: 3,
            has_more: false,
            next_offset: 3,
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('/api/session/prompts')) {
          promptUrls.push(url);
          return new Response(JSON.stringify([
            { role: 'user', text: 'Still current prompt', timestamp: '2026-04-30T20:00:00Z' },
          ]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
        },
      };

      window._ctmState.sessions.set(sid, session);
      const originalBackground = window._refreshPromptNavListInBackground;
      const backgroundTasks = [];
      window._refreshPromptNavListInBackground = (...args) => {
        const pending = originalBackground(...args);
        backgroundTasks.push(pending);
        return pending;
      };
      try {
        await scanPromptLines(sid, { force: true, noCache: true });
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) {
            _promptScanCache[key].ts = Date.now() - PROMPT_NAV_REVALIDATE_MS - 10;
            _promptScanCache[key].versionCheckedAt = Date.now() - PROMPT_NAV_REVALIDATE_MS - 10;
            _promptScanCache[key].serverPromptFingerprint = 'server-same';
            _promptScanCache[key].fileSignature = 'same-file';
          }
        }
        await promptNavToggleList(sid);
        const immediateItems = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        await backgroundTasks[0];
        const refreshedItems = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) {
            _promptScanCache[key].versionCheckedAt = Date.now() - PROMPT_NAV_REVALIDATE_MS - 10;
            _promptScanCache[key].conversationCheckedAt = Date.now() - 31000;
          }
        }
        await promptNavToggleList(sid);
        await promptNavToggleList(sid);
        await backgroundTasks[backgroundTasks.length - 1];
        const reopenedItems = Array.from(container.querySelectorAll('.prompt-nav-list-item'))
          .map(el => (el.querySelector('.prompt-text') || el).textContent.trim());
        return {
          immediateItems,
          refreshedItems,
          reopenedItems,
          promptUrls,
          versionUrls,
          messageUrls,
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
        };
      } finally {
        window.fetch = oldFetch;
        window._refreshPromptNavListInBackground = originalBackground;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.immediateItems).toEqual(['Still current prompt']);
    expect(result.refreshedItems).toEqual(['Fresh conversation-only prompt', 'Still current prompt']);
    expect(result.reopenedItems).toEqual(['Fresh conversation-only prompt', 'Still current prompt']);
    expect(result.promptUrls.filter(url => url.includes('&refresh=1'))).toHaveLength(1);
    expect(result.versionUrls).toHaveLength(2);
    expect(result.messageUrls).toHaveLength(2);
    expect(result.messageUrls[0]).toContain('nocache=1');
    expect(result.badge).toBe('2 prompts');
  });

  test('transcript prompt scan asks backend by CTM tab ID, not stale agent metadata', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'ctm-tab-source-of-truth';
      const staleAgentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const oldFetch = window.fetch;
      const requestedIds = [];

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          const parsed = new URL(url, location.origin);
          const requestedId = parsed.searchParams.get('id');
          requestedIds.push(requestedId);
          const messages = requestedId === sid
            ? [{ role: 'user', text: 'Prompt from canonical CTM mapping', timestamp: '2026-05-03T01:00:00Z' }]
            : [{ role: 'user', text: 'Prompt from stale agent metadata', timestamp: '2026-05-03T00:00:00Z' }];
          return new Response(JSON.stringify(messages), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: staleAgentId, agentSessionIds: [staleAgentId] },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await scanPromptLines(sid, { force: true });
        return {
          requestedIds,
          previews: session.promptPreviews.slice(),
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.requestedIds[0]).toBe('ctm-tab-source-of-truth');
    expect(result.previews).toEqual(['Prompt from canonical CTM mapping']);
  });

  test('image-first prompts use the text after the image block', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-image-session';
      const agentId = '22222222-2222-4222-8222-222222222222';
      const oldFetch = window.fetch;

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          return new Response(JSON.stringify([
            {
              role: 'user',
              text: `<image name=[Image #1]>
[input_image]
</image>
$demo-skill ok, let's dig more`,
              timestamp: '2026-05-02T05:00:00Z',
            },
          ]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          buffer: {
            active: {
              baseY: 0,
              cursorY: 0,
              getLine() { return null; },
            },
          },
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await scanPromptLines(sid, { force: true });
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) _promptScanCache[key].versionCheckedAt = Date.now();
        }
        await promptNavToggleList(sid);
        return {
          previews: session.promptPreviews.slice(),
          items: Array.from(container.querySelectorAll('.prompt-nav-list-item'))
            .map(el => (el.querySelector('.prompt-text') || el).textContent.trim()),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.previews).toEqual(["$demo-skill ok, let's dig more"]);
    expect(result.items).toEqual(["$demo-skill ok, let's dig more"]);
    expect(result.badge).toBe('1 prompt');
  });

  test('latest transcript prompt is not marked unreachable when terminal line is unmapped', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-latest-unmapped-session';
      const agentId = '33333333-3333-4333-8333-333333333333';
      const oldFetch = window.fetch;
      let scrolledTo = null;
      let refreshCount = 0;

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          return new Response(JSON.stringify([
            { role: 'user', text: 'Older prompt outside retained terminal buffer', timestamp: '2026-05-02T05:00:00Z' },
            { role: 'assistant', text: 'Older answer', timestamp: '2026-05-02T05:00:01Z' },
            { role: 'user', text: '$ux-designer $ctm-dev $demo-skill do a visual test', timestamp: '2026-05-02T05:01:00Z' },
          ]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const buffer = {
        baseY: 42,
        cursorY: 0,
        viewportY: 0,
        getLine() { return null; },
      };
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        writer: { followMode: false, _userScrollLocked: true },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          rows: 10,
          buffer: { active: buffer },
          scrollToLine(line) {
            scrolledTo = line;
            buffer.viewportY = line;
          },
          refresh() { refreshCount += 1; },
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await scanPromptLines(sid, { force: true });
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) _promptScanCache[key].versionCheckedAt = Date.now();
        }
        await promptNavToggleList(sid);
        const items = Array.from(container.querySelectorAll('.prompt-nav-list-item'));
        const before = items.map(el => ({
          text: (el.querySelector('.prompt-text') || el).textContent.trim(),
          badge: el.querySelector('[class^="prompt-nav-badge"]')?.textContent || '',
          classes: el.className,
        }));
        items[0].click();
        return {
          before,
          afterListOpen: !!container.querySelector('.prompt-nav-list'),
          promptNavIdx: session.promptNavIdx,
          followMode: session.writer.followMode,
          locked: session.writer._userScrollLocked,
          scrolledTo,
          refreshCount,
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.before[0].text).toBe('$ux-designer $ctm-dev $demo-skill do a visual test');
    expect(result.before[0].badge).toBe('latest');
    expect(result.before[0].classes).toContain('latest-unmapped');
    expect(result.before[1].badge).toBe('unreachable');
    expect(result.afterListOpen).toBe(false);
    expect(result.promptNavIdx).toBe(1);
    expect(result.followMode).toBe(true);
    expect(result.locked).toBe(false);
    expect(result.scrolledTo).toBe(42);
    expect(result.refreshCount).toBe(1);
  });

  test('Codex terminal placeholder is not appended to transcript prompt history', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'prompt-codex-placeholder-session';
      const agentId = '44444444-4444-4444-8444-444444444444';
      const oldFetch = window.fetch;

      window.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('/api/session/prompts')) {
          return new Response(JSON.stringify([
            { role: 'user', text: 'First durable prompt', timestamp: '2026-05-02T05:00:00Z' },
            { role: 'assistant', text: 'First durable answer', timestamp: '2026-05-02T05:00:01Z' },
          ]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return oldFetch(input, init);
      };

      const container = document.createElement('div');
      container.innerHTML = [
        '<div class="prompt-nav">',
        '  <button class="prompt-nav-btn" data-dir="prev"></button>',
        '  <span class="prompt-nav-badge"></span>',
        '  <button class="prompt-nav-btn" data-dir="next"></button>',
        '</div>',
      ].join('');
      document.body.appendChild(container);

      const lines = [
        '› First durable prompt',
        'First durable answer',
        '› Find and fix a bug in @filename',
        '  gpt-5.5 xhigh fast · ~/ws/project',
      ];
      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex', agentSessionId: agentId, agentSessionToken: agentId },
        promptLines: [],
        promptPreviews: null,
        promptNavIdx: -1,
        term: {
          registerMarker(offset) {
            const marker = {
              isDisposed: false,
              line: lines.length - 1 + offset,
              onDispose() {},
              dispose() { marker.isDisposed = true; },
            };
            return marker;
          },
          buffer: {
            active: {
              baseY: lines.length - 1,
              cursorY: 0,
              length: lines.length,
              getLine(i) {
                const text = lines[i];
                return text == null ? null : { translateToString: () => text };
              },
            },
          },
        },
      };

      window._ctmState.sessions.set(sid, session);
      try {
        await scanPromptLines(sid, { force: true });
        for (const key of Object.keys(_promptScanCache)) {
          if (key.startsWith(sid)) _promptScanCache[key].versionCheckedAt = Date.now();
        }
        await promptNavToggleList(sid);
        // With CTM_CODEX_SCAN_BOUNDS
        // on (default), the terminal-line anchors resolve in time-sliced rebuild slices after the
        // dropdown opens, not synchronously. Wait on the registry's own completion flag.
        await new Promise((resolve, reject) => {
          const started = Date.now();
          (function poll() {
            if (session._promptAnchors && session._promptAnchors.scanComplete
                && session.promptLines.every((line) => line >= 0)) return resolve();
            if (Date.now() - started > 5000) return reject(new Error('prompt anchors never resolved'));
            setTimeout(poll, 20);
          })();
        });
        return {
          previews: session.promptPreviews.slice(),
          lines: session.promptLines.slice(),
          items: Array.from(container.querySelectorAll('.prompt-nav-list-item'))
            .map(el => (el.querySelector('.prompt-text') || el).textContent.trim()),
          badge: container.querySelector('.prompt-nav-badge')?.textContent || '',
        };
      } finally {
        window.fetch = oldFetch;
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.previews).toEqual(['First durable prompt']);
    expect(result.lines).toEqual([0]);
    expect(result.items).toEqual(['First durable prompt']);
    expect(result.badge).toBe('1 prompt');
  });
});
