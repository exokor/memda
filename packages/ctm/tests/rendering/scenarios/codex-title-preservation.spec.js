// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
installRenderIsolation(test);

function withTitleDatabases(callback) {
  const base = path.join(getServerInfo().dataDir, 'task-manager.db');
  const handles = new Map();
  const dbFor = (table) => {
    const file = resolveTableDbPath(table, base);
    if (!handles.has(file)) handles.set(file, new Database(file, { fileMustExist: true }));
    return handles.get(file);
  };
  try {
    return callback(dbFor);
  } finally {
    for (const handle of handles.values()) handle.close();
  }
}

function commitTitleConversation(db, { sessionId, sourceId, provider, messages, timestamp }) {
  const items = messages.map((message, index) => ({
    stableKey: randomUUID(),
    sessionId,
    turnId: `turn-${Math.floor(index / 2) + 1}`,
    kind: message.role === 'user' ? 'user_prompt' : 'assistant_final',
    text: message.text,
    provider,
    provenance: message.role === 'user' ? 'human' : '',
    model: message.role === 'user' ? null : 'gpt-5.5',
    createdAtMs: Date.parse(message.timestamp || timestamp),
    positionKey: String(index + 1).padStart(4, '0'),
  }));
  const result = commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId,
      provider,
      sourceFingerprint: `title-fixture-${sessionId}`,
      byteOffset: messages.length,
      sourceSize: messages.length,
      parserVersion: 1,
    },
    nowMs: Math.max(...items.map((item) => item.createdAtMs)),
  });
  if (!result || result.result !== 'new' || Number(result.inserted) !== messages.length) {
    throw new Error(`title fixture v2 admission failed: ${JSON.stringify(result)}`);
  }
}

async function waitForRecentSessionRow(page, requiredIds, { rescan = true, timeoutMs = 5000 } = {}) {
  const ids = requiredIds.map(String);
  let catalog = null;
  let invalidResponse = null;
  let requestRescan = rescan;
  try {
    await expect.poll(async () => {
      if (invalidResponse) throw invalidResponse;
      try {
        // One rescan establishes the discovery obligation. Repeating rescan=1 on
        // every poll can advance the catalog generation faster than it publishes.
        const forceRescan = requestRescan;
        requestRescan = false;
        catalog = await page.evaluate(async forceRescan => {
          const token = window._ctmState.token;
          const response = await fetch(`/api/recent-sessions?token=${token}&limit=500${forceRescan ? '&rescan=1' : ''}`);
          if (![200, 202].includes(response.status)) throw new Error(`Recent catalog HTTP ${response.status}`);
          const data = await response.json();
          if (!data || !Array.isArray(data.sessions)
              || (data.pending !== undefined && typeof data.pending !== 'boolean')
              || (response.status === 202 && data.pending !== true)) throw new Error('Malformed recent catalog response');
          return { status: response.status, pending: data.pending === true, sessions: data.sessions,
            generation: response.headers.get('X-Recent-Catalog-Generation'), cache: response.headers.get('X-Recent-Cache') };
        }, forceRescan);
      } catch (error) { invalidResponse = error; throw error; }
      if (catalog.status !== 200 || catalog.pending) return false;
      return catalog.sessions.some((session) => {
        const sessionIds = [
          session.sessionId,
          session.provisionalId,
          session.ctmSessionId,
          session.agentSessionId,
          ...(session.agentSessionIds || []),
          ...(session.agentSessions || []).flatMap((agent) => [
            agent.agentSessionId,
            agent.ctmSessionId,
          ]),
        ].filter(Boolean).map(String);
        return ids.every((id) => sessionIds.includes(id));
      });
    }, { intervals: [100, 250, 500], timeout: timeoutMs }).toBe(true);
  } catch (error) {
    error.message += `\nRecent publication: ${JSON.stringify(catalog && { status: catalog.status, pending: catalog.pending, generation: catalog.generation, cache: catalog.cache })}`;
    throw error;
  }
  return catalog.sessions;
}

function seedCodexSession({ ctmId, agentId, title, firstPrompt, cwd }) {
  const { dataDir } = getServerInfo();
  const home = path.join(dataDir, 'home');
  const codexDir = path.join(home, '.codex');
  const sessionsDir = path.join(codexDir, 'sessions', '2026', '05', '01');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const stateDb = new Database(path.join(codexDir, 'state_5.sqlite'));
  try {
    stateDb.exec(`CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      first_user_message TEXT,
      model TEXT,
      cwd TEXT,
      git_branch TEXT,
      created_at INTEGER,
      updated_at INTEGER
    )`);
    stateDb.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(agentId, firstPrompt, firstPrompt, 'gpt-5.5', cwd, 'main', 1777600000, 1777600005);
  } finally {
    stateDb.close();
  }

  const rolloutPath = path.join(sessionsDir, `rollout-${agentId}.jsonl`);
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-05-01T12:00:00.000Z', payload: { id: agentId, cwd, model: 'gpt-5.5', git_branch: 'main' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-05-01T12:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: firstPrompt }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-05-01T12:00:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } }),
  ].join('\n') + '\n');

  const now = '2026-05-01 12:00:00';
  withTitleDatabases((dbFor) => {
    const coreDb = dbFor('ctm_sessions');
    coreDb.prepare(`INSERT INTO ctm_sessions
      (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at)
      VALUES (?, 'codex', ?, ?, ?, 1, 0, ?, ?)`)
      .run(ctmId, cwd, cwd, title, now, now);
    coreDb.prepare(`INSERT INTO agent_sessions
      (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message,
       file_size, modified_at, hostname, model, git_branch, user_msg_count, created_at, updated_at)
      VALUES (?, ?, 'codex', ?, ?, ?, ?, ?, ?, 'gpt-5.5', 'main', 1, ?, ?)`)
      .run(agentId, ctmId, cwd, rolloutPath, firstPrompt, fs.statSync(rolloutPath).size,
        '2026-05-01T12:00:02.000Z', 'render-test', now, now);
    commitTitleConversation(dbFor('conversation_text_items_v2'), {
      sessionId: ctmId,
      sourceId: `codex:${agentId}`,
      provider: 'codex',
      messages: [
        { role: 'user', text: firstPrompt, timestamp: '2026-05-01T12:00:01.000Z' },
        { role: 'assistant', text: 'Done.', timestamp: '2026-05-01T12:00:02.000Z' },
      ],
      timestamp: '2026-05-01T12:00:01.000Z',
    });
  });
}

test.describe('Codex title preservation', () => {
  test('recent sessions hide conversation-only auto-title stubs', async ({ page }) => {
    test.setTimeout(120_000);
    const now = '2026-05-01 12:05:00';
    const autoStubId = randomUUID();
    const renamedStubId = randomUUID();
    withTitleDatabases((dbFor) => {
      const coreDb = dbFor('ctm_sessions');
      coreDb.prepare(`INSERT INTO ctm_sessions
        (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at)
        VALUES (?, 'claude', '', '', ?, 0, 0, ?, ?)`)
        .run(autoStubId, 'Active session review workflow UX design', now, now);
      coreDb.prepare(`INSERT INTO ctm_sessions
        (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at)
        VALUES (?, 'claude', '', '', ?, 1, 0, ?, ?)`)
        .run(renamedStubId, 'User kept session name', now, now);
      commitTitleConversation(dbFor('conversation_text_items_v2'), {
        sessionId: autoStubId,
        sourceId: `title-auto-stub:${autoStubId}`,
        provider: 'claude',
        messages: [{ role: 'user', text: 'review active sessions' }],
        timestamp: '2026-05-01T12:05:00.000Z',
      });
    });

    await openCTM(page);

    const sessions = await waitForRecentSessionRow(page, [renamedStubId], { timeoutMs: 90_000 });
    const result = {
      autoStub: sessions.find(s => s.sessionId === autoStubId),
      renamedStub: sessions.find(s => s.sessionId === renamedStubId),
    };

    expect(result.autoStub).toBeUndefined();
    expect(result.renamedStub?.displayTitle || result.renamedStub?.title).toBe('User kept session name');
  });

  test('reviewing by Codex agent id keeps the explicit CTM label', async ({ page }) => {
    test.setTimeout(120_000);
    const ctmId = randomUUID();
    const agentId = randomUUID();
    const cwd = path.join(getServerInfo().dataDir, 'repo');
    const firstPrompt = '$demo-skill review this test result and tidy the parser.';

    await openCTM(page);

    seedCodexSession({ ctmId, agentId, title: 'bug', firstPrompt, cwd });

    // Discovery may wait for two 30s batch-progress slices (scan, then catalog)
    // plus the 5s pressure retry. This is fixture setup, not a 5s UI SLA.
    const sessions = await waitForRecentSessionRow(page, [ctmId, agentId], { timeoutMs: 90_000 });
    await page.evaluate(({ agentId, sessions }) => {
      allRecentSessions = sessions;
      window.renderFilteredSessions();
      window.openSessionReview(agentId);
    }, { agentId, sessions });

    await expect(page.locator('#review-title')).toHaveText('bug');
    await expect(page.locator('#review-messages')).toContainText(firstPrompt);

    const finalSessions = await waitForRecentSessionRow(page, [ctmId, agentId], { rescan: false });
    const result = await page.evaluate(({ agentId, ctmId, sessions }) => {
      const session = sessions.find(s => s.sessionId === agentId || s.provisionalId === ctmId);
      return {
        // signature: (session, showTitles, fallback). This call wants the rendered title with
        // no fallback text, so the flag is explicit and the fallback is '' (the old `(s, fallback)`
        // positional call would now be read as the flag).
        title: session && window.sessionDisplayText(session, true, ''),
        aiTitle: session?.aiTitle || '',
        displayTitle: session?.displayTitle || '',
        userRenamed: !!session?.userRenamed,
        provisionalId: session?.provisionalId || '',
        agentSessionId: session?.agentSessionId || '',
      };
    }, { agentId, ctmId, sessions: finalSessions });

    expect(result.title).toBe('bug');
    expect(result.aiTitle).toBe('bug');
    expect(result.displayTitle).toBe('bug');
    expect(result.userRenamed).toBe(true);
    expect(result.provisionalId).toBe(ctmId);
    expect(result.agentSessionId).toBe(agentId);
  });

  test('recent sessions collapse stale Codex agent-id stubs after a tab rename', async ({ page }) => {
    test.setTimeout(120_000);
    const ctmId = randomUUID();
    const agentId = randomUUID();
    const cwd = path.join(getServerInfo().dataDir, 'repo');
    const firstPrompt = 'study a sample teammate work in memory and help write feedback';
    seedCodexSession({ ctmId, agentId, title: 'work - feedback', firstPrompt, cwd });

    const now = '2026-05-01 12:01:00';
    withTitleDatabases((dbFor) => {
      dbFor('ctm_sessions').prepare(`INSERT INTO ctm_sessions
        (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at)
        VALUES (?, 'codex', ?, ?, ?, 0, 0, ?, ?)`)
        .run(agentId, cwd, cwd, firstPrompt, now, now);
    });

    await openCTM(page);

    const sessions = await waitForRecentSessionRow(page, [ctmId, agentId], { timeoutMs: 90_000 });
    const result = await page.evaluate(({ agentId, ctmId, sessions }) => {
      const matches = sessions.filter(s => s.sessionId === agentId || s.provisionalId === ctmId);
      return {
        count: matches.length,
        row: matches[0] ? {
          sessionId: matches[0].sessionId,
          provisionalId: matches[0].provisionalId || '',
          agentSessionId: matches[0].agentSessionId || '',
          title: matches[0].title || '',
          aiTitle: matches[0].aiTitle || '',
          displayTitle: matches[0].displayTitle || '',
          userRenamed: !!matches[0].userRenamed,
        } : null,
      };
    }, { agentId, ctmId, sessions });

    expect(result.count).toBe(1);
    expect(result.row).toMatchObject({
      provisionalId: ctmId,
      agentSessionId: agentId,
      title: 'work - feedback',
      aiTitle: 'work - feedback',
      displayTitle: 'work - feedback',
      userRenamed: true,
    });
  });
});
