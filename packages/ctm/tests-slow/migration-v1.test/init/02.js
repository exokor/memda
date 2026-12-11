'use strict';
const S = require('../state');
const tmpDb = require('../parts/01-tmp-db');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');



S.describe('v1 DB helper functions', () => {
  let dbPath;

  S.after(() => { if (dbPath) tmpDb.cleanup(dbPath); });

  S.it('resolveSession works by CTM ID and agent ID', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['ctm-001', 'agent-001', 'My Title', 1, 0, '/proj', '/proj', '/p.jsonl', 5000, 'Fix bug', 'claude-sonnet-4-20250514'],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);

    const byCTM = db.resolveSession('ctm-001');
    assert.ok(byCTM);
    assert.strictEqual(byCTM.id, 'ctm-001');
    assert.strictEqual(byCTM.agent_session_id, 'agent-001');
    assert.strictEqual(byCTM.title, 'My Title');
    assert.strictEqual(byCTM.file_size, 5000);

    const byAgent = db.resolveSession('agent-001');
    assert.ok(byAgent);
    assert.strictEqual(byAgent.id, 'ctm-001');
    assert.strictEqual(byAgent.title, 'My Title');

    const notFound = db.resolveSession('nonexistent');
    assert.strictEqual(notFound, null);

    db.closeDb();
  });

  S.it('getSessionIdentity preserves 1:many CTM to agent mappings', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('tab-many', {
      provider: 'codex',
      title: 'Many Agents',
      agentSessionId: 'agent-old',
      jsonlPath: '/tmp/agent-old.jsonl',
      modifiedAt: '2026-04-01T10:00:00.000Z',
      fileSize: 100,
    });
    db.upsertSession('tab-many', {
      provider: 'codex',
      agentSessionId: 'agent-new',
      jsonlPath: '/tmp/agent-new.jsonl',
      modifiedAt: '2026-04-01T11:00:00.000Z',
      fileSize: 200,
    });

    const byTab = db.getSessionIdentity('tab-many');
    assert.ok(byTab);
    assert.strictEqual(byTab.ctm_session_id, 'tab-many');
    assert.deepStrictEqual(byTab.agent_session_ids, ['agent-new', 'agent-old']);
    assert.strictEqual(byTab.primary_agent_session_id, 'agent-new');

    const byOldAgent = db.getSessionIdentity('agent-old');
    assert.ok(byOldAgent);
    assert.strictEqual(byOldAgent.ctm_session_id, 'tab-many');
    assert.deepStrictEqual(byOldAgent.agent_session_ids, ['agent-new', 'agent-old']);
    assert.strictEqual(byOldAgent.primary_agent_session_id, 'agent-old');

    const resolvedOld = db.resolveSession('agent-old');
    assert.strictEqual(resolvedOld.id, 'tab-many');
    assert.strictEqual(resolvedOld.agent_session_id, 'agent-old');
    assert.deepStrictEqual(resolvedOld.agent_session_ids, ['agent-new', 'agent-old']);

    const row = db.getAllSessionsData().find(r => r.id === 'tab-many');
    assert.ok(row);
    assert.strictEqual(row.agent_session_id, 'agent-new');
    assert.deepStrictEqual(row.agent_session_ids.split(','), ['agent-new', 'agent-old']);

    db.closeDb();
  });

  S.it('upsertSession creates CTM session + agent session', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('new-ctm', {
      provider: 'claude',
      projectPath: '/proj',
      cwd: '/proj',
      title: 'New Session',
      agentSessionId: 'new-agent',
      jsonlPath: '/path/new-agent.jsonl',
      fileSize: 2000,
      firstMessage: 'Hello',
      createdAt: '2026-04-01T12:00:00.000Z',
    });

    const d = db.getDb();
    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('new-ctm');
    assert.ok(ctm);
    assert.strictEqual(ctm.title, 'New Session');
    assert.strictEqual(ctm.created_at, '2026-04-01 12:00:00');

    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('new-agent');
    assert.ok(agent);
    assert.strictEqual(agent.ctm_session_id, 'new-ctm');
    assert.strictEqual(agent.file_size, 2000);

    db.upsertSession('bad-created-at', { provider: 'claude', createdAt: 'not-a-date' });
    const badCreatedAt = db.dbFor('ctm_sessions').prepare('SELECT created_at FROM ctm_sessions WHERE id = ?').get('bad-created-at');
    assert.match(badCreatedAt.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    db.closeDb();
  });

  S.it('setSessionStar / getStarredSessionIds', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('star-test', { title: 'Starred' });
    db.setSessionStar('star-test', true);

    const starred = db.getStarredSessionIds();
    assert.ok(starred.some(s => s.id === 'star-test'));

    db.setSessionStar('star-test', false);
    const unstarred = db.getStarredSessionIds();
    assert.ok(!unstarred.some(s => s.id === 'star-test'));

    db.closeDb();
  });

  S.it('setSessionTitleNew / getSessionTitleNew', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('title-test', { title: 'Auto Title' });
    db.setSessionTitleNew('title-test', 'Custom Title', true);

    const result = db.getSessionTitleNew('title-test');
    assert.strictEqual(result.title, 'Custom Title');
    assert.strictEqual(result.userRenamed, true);

    // AI title should not override user-renamed
    db.setSessionTitleNew('title-test', 'AI Generated', false);
    const result2 = db.getSessionTitleNew('title-test');
    assert.strictEqual(result2.title, 'Custom Title', 'user rename preserved');

    db.closeDb();
  });

  S.it('promotes active user startup titles and blocks later AI title overwrites', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('memda-trip', {
      provider: 'memda',
      title: 'Garden club newsletter draft from the spring notes',
      userRenamed: false,
    });
    db.addStartupTask('memda-trip', '202612-trip', '', [], '/Users/example/ws/home', null, 'memda', 'memda-trip');

    // A user-looking startup label is never promoted —
    // provenance is written by the rename action, never inferred from the value.
    let row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('memda-trip');
    assert.strictEqual(row.title, 'Garden club newsletter draft from the spring notes');
    assert.strictEqual(row.user_renamed, 0);

    db.setSessionTitleNew('memda-trip', 'AI-generated garden notes title', false, {
      source: 'ai_title',
      status: 'generated',
    });
    row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed, title_source, title_status FROM ctm_sessions WHERE id = ?').get('memda-trip');
    assert.strictEqual(row.title, 'AI-generated garden notes title');
    assert.strictEqual(row.user_renamed, 0);
    assert.strictEqual(row.title_source, 'ai_title');
    assert.strictEqual(row.title_status, 'generated');

    db.closeDb();
  });

  S.it('does not promote generated runtime startup titles as user titles', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('generated-title', {
      provider: 'codex',
      title: '',
      userRenamed: false,
    });
    db.addStartupTask('generated-title', 'Codex: ~/ws/project', 'codex', [], '/Users/example/ws/project', null, 'pty', null);

    // Runtime labels are not read as titles at all — the row keeps its
    // stored (empty) title until a real writer runs.
    const before = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('generated-title');
    assert.strictEqual(before.title, '');
    assert.strictEqual(before.user_renamed, 0);

    db.setSessionTitleNew('generated-title', 'Generated code review title', false, {
      source: 'ai_title',
      status: 'generated',
    });
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('generated-title');
    assert.strictEqual(row.title, 'Generated code review title');
    assert.strictEqual(row.user_renamed, 0);

    db.closeDb();
  });

  S.it('does not promote branch/worktree leaf labels as user titles without explicit rename', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('branch-title', {
      provider: 'codex',
      title: '',
      userRenamed: false,
    });
    db.addStartupTask('branch-title', 'worktree-bug', 'codex', [], '/repo/.claude/worktrees/worktree-bug', null, 'pty', null);
    db.updateStartupTaskBranch('branch-title', 'ctm/xx/codex/worktree-bug', '/repo/.claude/worktrees/worktree-bug');

    // A branch/worktree leaf label is never a user title (and is no longer
    // even inspected) — the row keeps its stored (empty) title.
    const before = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('branch-title');
    assert.strictEqual(before.title, '');
    assert.strictEqual(before.user_renamed, 0);

    db.setSessionTitleNew('branch-title', 'Generated code review title', false, {
      source: 'ai_title',
      status: 'generated',
    });
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('branch-title');
    assert.strictEqual(row.title, 'Generated code review title');
    assert.strictEqual(row.user_renamed, 0);

    db.closeDb();
  });

  S.it('does not create CTM session rows for auto titles without session identity', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    S.importConversationFixture(db, {
      session_id: 'conversation-only',
      project_path: '',
      messages: [{ role: 'user', text: 'review active sessions' }],
      user_msg_count: 1,
      assistant_msg_count: 1,
      title: '',
      first_message: 'review active sessions',
    });

    db.setSessionTitleNew('conversation-only', 'Active session review workflow UX design', false, {
      source: 'ai_title',
      status: 'generated',
    });

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT title, title_source, title_status FROM ctm_sessions WHERE id = ?').get('conversation-only');
    assert.deepStrictEqual(ctm, {
      title: 'Active session review workflow UX design',
      title_source: 'ai_title',
      title_status: 'generated',
    }, 'canonical conversation metadata is titleable without a provider session');
    const conv = db.getSessionRowConversation('conversation-only');
    assert.strictEqual(conv.title, 'Active session review workflow UX design');

    db.closeDb();
  });

  S.it('records title generation status without changing existing title semantics', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('status-ctm', { agentSessionId: 'status-agent', provider: 'codex' });
    db.setSessionTitleStatusNew('status-agent', 'failed', 'rate_limited', 'ai_title');

    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed, title_source, title_status, title_status_reason FROM ctm_sessions WHERE id = ?').get('status-ctm');
    assert.strictEqual(row.title, '');
    assert.strictEqual(row.user_renamed, 0);
    assert.strictEqual(row.title_source, 'ai_title');
    assert.strictEqual(row.title_status, 'failed');
    assert.strictEqual(row.title_status_reason, 'rate_limited');

    db.closeDb();
  });

  S.it('repairs stale Codex first_message/title metadata from rollout conversations', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const stalePrompt = '$runbook tidy up the parser module and add tests';
    const realPrompt = '$runbook extend the scheduler to retry failed runs';
    db.upsertSession('codex-tab', {
      provider: 'codex',
      agentSessionId: 'codex-rollout',
      title: stalePrompt.slice(0, 80),
      firstMessage: stalePrompt,
      userMsgCount: 1,
    });
    S.importConversationFixture(db, {
      session_id: 'codex-rollout',
      project_path: '/repo',
      messages: [{ role: 'user', content: realPrompt }],
      user_msg_count: 1,
      assistant_msg_count: 0,
      first_message: realPrompt,
    });

    const repaired = db.repairCodexSessionMetadataFromConversations();
    assert.strictEqual(repaired.repaired, 1);
    assert.strictEqual(repaired.titlesCleared, 1);

    const agent = db.dbFor('agent_sessions').prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get('codex-rollout');
    assert.strictEqual(agent.first_message, realPrompt);
    const ctm = db.dbFor('ctm_sessions').prepare('SELECT title, title_source, title_status, title_status_reason FROM ctm_sessions WHERE id = ?').get('codex-tab');
    assert.strictEqual(ctm.title, '');
    assert.strictEqual(ctm.title_source, 'repair');
    assert.strictEqual(ctm.title_status, 'needs_generation');
    assert.strictEqual(ctm.title_status_reason, 'stale_alias_mismatch');

    db.closeDb();
  });

  S.it('repairs Codex first_message without overwriting user-renamed titles', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('codex-user-title', {
      provider: 'codex',
      agentSessionId: 'codex-user-rollout',
      title: 'User title',
      userRenamed: true,
      firstMessage: 'stale prompt',
      userMsgCount: 1,
    });
    S.importConversationFixture(db, {
      session_id: 'codex-user-rollout',
      project_path: '/repo',
      messages: [{ role: 'user', content: 'real prompt' }],
      user_msg_count: 1,
      assistant_msg_count: 0,
      first_message: 'real prompt',
    });

    db.repairCodexSessionMetadataFromConversations();

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id = ?').get('codex-user-title');
    assert.strictEqual(ctm.title, 'User title');
    assert.strictEqual(ctm.user_renamed, 1);
    const agent = db.dbFor('agent_sessions').prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get('codex-user-rollout');
    assert.strictEqual(agent.first_message, 'real prompt');

    db.closeDb();
  });

  S.it('normalizes Codex rollout identity at DB upsert time', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const threadId = '5e55a5d9-5e55-7fe7-8dc6-d6f8d269601a';
    const rolloutName = `rollout-2026-05-17T13-46-05-${threadId}`;
    const dir = `/tmp/ctm-codex-rollout-upsert-${Date.now()}`;
    const rolloutPath = path.join(dir, `${rolloutName}.jsonl`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-05-17T20:51:21.825Z',
          type: 'session_meta',
          payload: { id: threadId, timestamp: '2026-05-17T20:46:05.744Z', cwd: '/repo', model_provider: 'openai' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Parser integration' } }),
      ].join('\n') + '\n');

      db.upsertSession(rolloutName, {
        provider: 'claude',
        agentSessionId: rolloutName,
        jsonlPath: rolloutPath,
        projectPath: '/repo',
        fileSize: 1234,
        modifiedAt: '2026-05-17T21:32:42.083Z',
      });

      const agents = db.dbFor('agent_sessions').prepare('SELECT agent_session_id, provider, provider_resume_id FROM agent_sessions').all();
      assert.deepStrictEqual(agents, [
        { agent_session_id: threadId, provider: 'codex', provider_resume_id: '' },
      ]);
      const ctm = db.dbFor('ctm_sessions').prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(rolloutName);
      assert.strictEqual(ctm.provider, 'codex');
    } finally {
      db.closeDb();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  S.it('stores Codex subagent lineage from rollout metadata', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const parentThreadId = '5e552cf5-5e55-7d24-82e6-2156b0b9a399';
    const childThreadId = '5e559fbd-5e55-7000-8509-fc62de6371b9';
    const dir = `/tmp/ctm-codex-subagent-upsert-${Date.now()}`;
    const rolloutPath = path.join(dir, `rollout-2026-05-24T21-41-25-${childThreadId}.jsonl`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-05-25T04:41:25.000Z',
          type: 'session_meta',
          payload: {
            id: childThreadId,
            timestamp: '2026-05-25T04:41:25.000Z',
            cwd: '/repo',
            model_provider: 'openai',
            thread_source: 'subagent',
            agent_nickname: 'Mendel',
            agent_role: 'explorer',
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: parentThreadId,
                },
              },
            },
          },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Inspect current project' } }),
      ].join('\n') + '\n');

      db.upsertSession('ctm-child', {
        provider: 'codex',
        agentSessionId: childThreadId,
        jsonlPath: rolloutPath,
        projectPath: '/repo',
      });

      const agent = db.dbFor('agent_sessions').prepare(`
        SELECT agent_session_id, provider, thread_source, parent_agent_session_id, agent_nickname, agent_role
        FROM agent_sessions
        WHERE agent_session_id = ?
      `).get(childThreadId);
      assert.deepStrictEqual(agent, {
        agent_session_id: childThreadId,
        provider: 'codex',
        thread_source: 'subagent',
        parent_agent_session_id: parentThreadId,
        agent_nickname: 'Mendel',
        agent_role: 'explorer',
      });
    } finally {
      db.closeDb();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  S.it('can index a Codex subagent identity without creating a top-level CTM session', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertAgentSessionIdentity('5e559fbd-5e55-7000-8509-fc62de6371b9', {
      provider: 'codex',
      projectPath: '/repo',
      threadSource: 'subagent',
      parentAgentSessionId: '5e552cf5-5e55-7d24-82e6-2156b0b9a399',
      agentNickname: 'Example Agent',
      agentRole: 'explorer',
    });

    const agent = db.dbFor('agent_sessions').prepare(`
      SELECT ctm_session_id, provider, thread_source, parent_agent_session_id, agent_nickname, agent_role
      FROM agent_sessions
      WHERE agent_session_id = ?
    `).get('5e559fbd-5e55-7000-8509-fc62de6371b9');
    assert.deepStrictEqual(agent, {
      ctm_session_id: null,
      provider: 'codex',
      thread_source: 'subagent',
      parent_agent_session_id: '5e552cf5-5e55-7d24-82e6-2156b0b9a399',
      agent_nickname: 'Example Agent',
      agent_role: 'explorer',
    });
    assert.strictEqual(db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) AS n FROM ctm_sessions').get().n, 0);

    db.closeDb();
  });

  S.it('detaches accidentally promoted Codex subagents without deleting their identity', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['seed', '', 'Seed', 0, 0, '/repo', '/repo', '', 0, '', '']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('parent-ctm', {
      provider: 'codex',
      agentSessionId: 'parent-agent',
      projectPath: '/repo',
      title: 'Parent Codex session',
    });
    db.upsertSession('child-ctm', {
      provider: 'codex',
      agentSessionId: 'child-agent',
      projectPath: '/repo',
      title: 'Open-source gap analysis reference',
      threadSource: 'subagent',
      parentAgentSessionId: 'parent-agent',
      agentNickname: 'Example Agent',
      agentRole: 'explorer',
    });

    const d = db.getDb();
    db.dbFor('startup_tasks').prepare('INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd) VALUES (?, ?, ?, ?, ?)')
      .run('child-ctm', 'child startup', 'codex', '[]', '/repo');
    // scrollback_log was dropped in the v10 migration (per-session files now), so it is no
    // longer a cascade target for detachPromotedProviderChildSessions().
    db.dbFor('prompt_queues').prepare('INSERT INTO prompt_queues (ctm_session_id, items) VALUES (?, ?)')
      .run('child-ctm', '[]');
    S.replaceConversationFixture(db, 'child-agent', [{
      role: 'assistant',
      text: 'subagent copy',
      timestamp: '2026-05-25T00:00:00.000Z',
    }]);
    d.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('child-agent', 0, 'assistant', 'subagent copy', '2026-05-25T00:00:00.000Z');

    const repaired = db.detachPromotedProviderChildSessions();
    assert.deepStrictEqual(
      { detached: repaired.detached, deletedCtmSessions: repaired.deletedCtmSessions, skipped: repaired.skipped },
      { detached: 1, deletedCtmSessions: 1, skipped: 0 }
    );

    assert.strictEqual(
      db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = ?').get('child-ctm').n,
      0,
      'promoted child CTM tab should be removed'
    );
    assert.strictEqual(
      db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = ?').get('parent-ctm').n,
      1,
      'parent CTM tab should remain'
    );
    const child = db.dbFor('agent_sessions').prepare(`
      SELECT ctm_session_id, provider, thread_source, parent_agent_session_id, agent_nickname, agent_role
      FROM agent_sessions WHERE agent_session_id = ?
    `).get('child-agent');
    assert.deepStrictEqual(child, {
      ctm_session_id: null,
      provider: 'codex',
      thread_source: 'subagent',
      parent_agent_session_id: 'parent-agent',
      agent_nickname: 'Example Agent',
      agent_role: 'explorer',
    });
    assert.strictEqual(db.dbFor('startup_tasks').prepare('SELECT COUNT(*) AS n FROM startup_tasks WHERE ctm_session_id = ?').get('child-ctm').n, 0);
    assert.strictEqual(db.dbFor('prompt_queues').prepare('SELECT COUNT(*) AS n FROM prompt_queues WHERE ctm_session_id = ?').get('child-ctm').n, 0);
    assert.strictEqual(d.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id = ?').get('child-agent').n, 0);
    assert.strictEqual(d.prepare('SELECT COUNT(*) AS n FROM session_messages WHERE ctm_session_id = ?').get('child-agent').n, 0);

    db.closeDb();
  });

  S.it('normalizes Codex rollout basenames when jsonl_path is missing', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const threadId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const rolloutName = `rollout-2026-05-17T13-46-05-${threadId}`;
    try {
      db.upsertSession('ctm-codex-no-path', {
        provider: 'claude',
        agentSessionId: rolloutName,
        projectPath: '/repo',
      });

      const agents = db.dbFor('agent_sessions').prepare('SELECT agent_session_id, provider, provider_resume_id FROM agent_sessions').all();
      assert.deepStrictEqual(agents, [
        { agent_session_id: threadId, provider: 'codex', provider_resume_id: '' },
      ]);
      const ctm = db.dbFor('ctm_sessions').prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get('ctm-codex-no-path');
      assert.strictEqual(ctm.provider, 'codex');
    } finally {
      db.closeDb();
    }
  });

  S.it('repairs legacy Codex rollout rows misclassified as Claude agent sessions', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const threadId = '5e55a5d9-5e55-7fe7-8dc6-d6f8d269601a';
    const rolloutName = `rollout-2026-05-17T13-46-05-${threadId}`;
    const dir = `/tmp/ctm-codex-rollout-repair-${Date.now()}`;
    const rolloutPath = path.join(dir, `${rolloutName}.jsonl`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(rolloutPath, [
        JSON.stringify({
          timestamp: '2026-05-17T20:51:21.825Z',
          type: 'session_meta',
          payload: { id: threadId, timestamp: '2026-05-17T20:46:05.744Z', cwd: '/repo', model_provider: 'openai' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Parser integration' } }),
      ].join('\n') + '\n');

      const d = db.getDb();
      db.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, 'claude', '/repo', '/repo', 'Parser integration')")
        .run(rolloutName);
      db.dbFor('agent_sessions').prepare(`
        INSERT INTO agent_sessions
          (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, file_size, modified_at)
        VALUES (?, ?, 'claude', '/repo', ?, 1234, '2026-05-17T21:32:42.083Z')
      `).run(rolloutName, rolloutName, rolloutPath);
      db.dbFor('agent_sessions').prepare(`
        INSERT INTO agent_sessions
          (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, file_size, modified_at, user_msg_count)
        VALUES (?, ?, 'codex', '/repo', ?, 'Parser integration', 1234, '2026-05-17T21:32:42.083Z', 1)
      `).run(threadId, rolloutName, rolloutPath);

      const repaired = db.repairCodexRolloutAgentIdentities();
      assert.strictEqual(repaired.repaired, 1);

      const agents = db.dbFor('agent_sessions').prepare('SELECT agent_session_id, provider, first_message FROM agent_sessions ORDER BY agent_session_id').all();
      assert.deepStrictEqual(agents, [
        { agent_session_id: threadId, provider: 'codex', first_message: 'Parser integration' },
      ]);
      const ctm = db.dbFor('ctm_sessions').prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(rolloutName);
      assert.strictEqual(ctm.provider, 'codex');
    } finally {
      db.closeDb();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  S.it('deleteCtmSession cascades to agent_sessions', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('del-ctm', {
      agentSessionId: 'del-agent',
      jsonlPath: '/path.jsonl',
      fileSize: 100,
    });
    db.upsertSession('del-ctm', {
      agentSessionId: 'del-agent-2',
      jsonlPath: '/path-2.jsonl',
      fileSize: 200,
    });
    const before = db.getDb();
    before.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('del-agent', 0, 'user', 'hello', '2026-05-01T00:00:00.000Z');

    before.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('del-agent-2', 0, 'user', 'hello 2', '2026-05-01T00:00:01.000Z');
    S.replaceConversationFixture(db, 'del-ctm', [
      { role: 'user', text: 'hello', timestamp: '2026-05-01T00:00:00.000Z' },
      { role: 'user', text: 'hello 2', timestamp: '2026-05-01T00:00:01.000Z' },
    ]);

    const paths = db.deleteCtmSession('del-ctm');
    assert.deepStrictEqual(paths.sort(), ['/path-2.jsonl', '/path.jsonl']);

    const d = db.getDb();
    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('del-ctm');
    assert.strictEqual(ctm, undefined, 'ctm_session deleted');
    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('del-agent');
    assert.strictEqual(agent, undefined, 'agent_session cascade deleted');
    const agent2 = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('del-agent-2');
    assert.strictEqual(agent2, undefined, 'second agent_session cascade deleted');
    const rows = d.prepare('SELECT * FROM conversation_text_items_v2 WHERE session_id = ?').get('del-ctm');
    assert.strictEqual(rows, undefined, 'canonical v2 conversation rows deleted');
    const msg = d.prepare('SELECT * FROM session_messages WHERE ctm_session_id = ?').get('del-agent');
    assert.strictEqual(msg, undefined, 'agent-keyed message cache deleted');
    const msg2 = d.prepare('SELECT * FROM session_messages WHERE ctm_session_id = ?').get('del-agent-2');
    assert.strictEqual(msg2, undefined, 'second agent-keyed message cache deleted');

    db.closeDb();
  });

  S.it('addStartupTask / listStartupTasks keep startup_tasks lifecycle-only on fresh schemas', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.addStartupTask('st-001', 'Label', 'claude', ['--flag'], '/cwd');
    db.updateStartupTaskAgentSession('st-001', 'agent-xyz', '/proj/dir');

    const cols = db.getDb().prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name);
    assert.ok(!cols.includes('agent_session_id'), 'fresh startup_tasks has no provider identity column');
    assert.ok(!cols.includes('claude_session_id'), 'fresh startup_tasks has no legacy provider identity column');

    const tasks = db.listStartupTasks();
    assert.strictEqual(tasks.length, 1);
    assert.strictEqual(tasks[0].ctm_session_id, 'st-001');
    assert.strictEqual(tasks[0].session_id, 'st-001'); // compat alias
    assert.strictEqual(tasks[0].agent_session_id, null);
    assert.strictEqual(tasks[0].agent_project_dir, null);
    assert.strictEqual(tasks[0].status, 'running');
    assert.ok(tasks[0].ctm_pid > 0);
    assert.ok(tasks[0].last_heartbeat);

    db.markStartupTaskExited('st-001');
    assert.strictEqual(db.listStartupTasks().length, 0);

    db.closeDb();
  });

  S.it('persists Memda model preferences separately from startup restore hints', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.addStartupTask('memda-pref-001', 'Memda', '', [], '/repo', 'deepseek-v4-pro', 'memda', 'memda-memda-pref-001');
    const pref = db.upsertSessionModelPreference({
      ctmSessionId: 'memda-pref-001',
      agentType: 'memda',
      providerType: 'moonshot',
      providerId: 'moonshot-default',
      modelId: 'kimi-k2.6',
      registryId: 'moonshot-default:kimi-k2.6',
      source: 'user',
      pinned: true,
      reasoningEffort: null,
    });

    assert.strictEqual(pref.ctm_session_id, 'memda-pref-001');
    assert.strictEqual(pref.provider_type, 'moonshot');
    assert.strictEqual(pref.provider_id, 'moonshot-default');
    assert.strictEqual(pref.model_id, 'kimi-k2.6');
    assert.strictEqual(pref.registry_id, 'moonshot-default:kimi-k2.6');
    assert.strictEqual(pref.pinned, true);
    assert.strictEqual(pref.reasoning_effort, null);

    const startup = db.getStartupTask('memda-pref-001');
    assert.strictEqual(startup.model_id, 'deepseek-v4-pro', 'startup task remains a restore hint');

    db.upsertSessionModelPreference({
      ctmSessionId: 'memda-pref-001',
      agentType: 'memda',
      providerType: 'deepseek',
      modelId: 'deepseek-v4-pro',
      registryId: 'deepseek-default:deepseek-v4-pro',
      source: 'user',
      reasoningEffort: 'max',
    });
    const updated = db.getSessionModelPreference('memda-pref-001');
    assert.strictEqual(updated.provider_type, 'deepseek');
    assert.strictEqual(updated.model_id, 'deepseek-v4-pro');
    assert.strictEqual(updated.reasoning_effort, 'max');

    const aliasPref = db.upsertSessionModelPreference({
      ctmSessionId: 'memda-pref-001',
      agentType: 'memda',
      providerType: 'anthropic',
      providerId: 'anthropic-default',
      modelId: 'claude-opus-4-7@default',
      registryId: 'anthropic-default:claude-opus-4-7@default',
      source: 'restore',
      reasoningEffort: null,
    });
    assert.strictEqual(aliasPref.provider_type, 'anthropic');
    assert.strictEqual(aliasPref.model_id, 'claude-opus-4-7');
    assert.strictEqual(aliasPref.provider_id, '');
    assert.strictEqual(aliasPref.registry_id, '');
    assert.strictEqual(aliasPref.reasoning_effort, null);

    assert.strictEqual(db.clearSessionModelPreference('memda-pref-001'), 1);
    assert.strictEqual(db.getSessionModelPreference('memda-pref-001'), null);

    db.closeDb();
  });

  S.it('migrates stale Memda @default model preferences to canonical model ids', () => {
    dbPath = tmpDb.tmpDbPath();
    const d = new Database(dbPath);
    d.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')));
      INSERT INTO settings (key, value) VALUES ('schema_version', '8');
      CREATE TABLE ctm_sessions (
        id TEXT PRIMARY KEY,
        provider TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
      );
      -- v11 (Claude Desktop fork linkage) ALTERs agent_sessions; a real DB that ever reached
      -- v8 always has this table (created at v1). Present here so the halt-on-failure ladder
      -- doesn't legitimately fail this otherwise-minimal v9-focused fixture at v11.
      -- Later steps read the full row (v42's coding-session model backfill selects ~30 columns),
      -- so the table carries every current column except forked_from_desktop_uuid, which v11
      -- itself adds with a plain ALTER.
      CREATE TABLE agent_sessions (
        agent_session_id TEXT PRIMARY KEY,
        ctm_session_id TEXT,
        origin_instance_id TEXT DEFAULT '',
        provider TEXT DEFAULT 'claude',
        model_provider TEXT DEFAULT '',
        model_selected TEXT DEFAULT '',
        model_source TEXT DEFAULT '',
        model_observed_at INTEGER DEFAULT 0,
        model_last_turn TEXT DEFAULT '',
        provider_resume_id TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        jsonl_path TEXT DEFAULT '',
        title TEXT DEFAULT '',
        first_message TEXT DEFAULT '',
        file_size INTEGER DEFAULT 0,
        modified_at TEXT DEFAULT '',
        hostname TEXT DEFAULT '',
        model TEXT DEFAULT '',
        import_parser_version INTEGER DEFAULT 0,
        compact_bak_size INTEGER DEFAULT 0,
        tokens_total INTEGER,
        tokens_ctx INTEGER,
        tokens_window INTEGER,
        tokens_exact INTEGER DEFAULT 0,
        tokens_breakdown TEXT,
        tokens_updated_at TEXT,
        git_branch TEXT DEFAULT '',
        user_msg_count INTEGER DEFAULT 0,
        slug TEXT DEFAULT '',
        thread_source TEXT DEFAULT '',
        parent_agent_session_id TEXT DEFAULT '',
        agent_nickname TEXT DEFAULT '',
        agent_role TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        last_user_content TEXT,
        first_assistant_text TEXT,
        rename_name TEXT
      );
      CREATE TABLE session_model_preferences (
        ctm_session_id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL DEFAULT 'memda',
        provider_type TEXT NOT NULL DEFAULT '',
        provider_id TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        registry_id TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'session',
        source TEXT NOT NULL DEFAULT 'user',
        pinned INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      INSERT INTO ctm_sessions (id, provider) VALUES ('memda-alias-old', 'memda');
      INSERT INTO session_model_preferences (
        ctm_session_id, agent_type, provider_type, provider_id, model_id, registry_id, scope, source, pinned
      ) VALUES (
        'memda-alias-old', 'memda', 'anthropic', 'anthropic-default', 'claude-opus-4-7@default',
        'anthropic-default:claude-opus-4-7@default', 'session', 'restore', 1
      );
    `);
    d.close();

    const db = require('../../../db');
    db.initDb(dbPath);
    assert.ok(db.getSchemaVersion() >= 10, `expected >= v10, got ${db.getSchemaVersion()}`);
    const pref = db.getSessionModelPreference('memda-alias-old');
    assert.strictEqual(pref.model_id, 'claude-opus-4-7');
    assert.strictEqual(pref.provider_type, 'anthropic');
    assert.strictEqual(pref.provider_id, '');
    assert.strictEqual(pref.registry_id, '');
    db.closeDb();
  });

  S.it('cascades Memda model preferences when a CTM session is deleted', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('memda-pref-cascade', {
      provider: 'memda',
      title: 'Memda preference cascade',
    });
    db.upsertSessionModelPreference({
      ctmSessionId: 'memda-pref-cascade',
      providerType: 'moonshot',
      modelId: 'kimi-k2.6',
    });
    assert.ok(db.getSessionModelPreference('memda-pref-cascade'));

    db.deleteCtmSession('memda-pref-cascade');
    assert.strictEqual(db.getSessionModelPreference('memda-pref-cascade'), null);

    db.closeDb();
  });

  S.it('getAllSessionsData returns merged CTM + agent data', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('all-ctm', {
      title: 'All Data',
      agentSessionId: 'all-agent',
      fileSize: 999,
      firstMessage: 'test msg',
    });

    const all = db.getAllSessionsData();
    assert.ok(all.length >= 1);
    const row = all.find(r => r.id === 'all-ctm');
    assert.ok(row);
    assert.strictEqual(row.agent_session_id, 'all-agent');
    assert.strictEqual(row.file_size, 999);
    assert.strictEqual(row.title, 'All Data');

    db.closeDb();
  });

  S.it('getAllSessionsData exposes the full one-to-many agent mapping for a CTM session', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('ctm-many', {
      title: 'Many Agents',
      agentSessionId: 'agent-old',
      provider: 'codex',
      fileSize: 1000,
      modifiedAt: '2026-05-01T10:00:00.000Z',
      userMsgCount: 1,
    });
    db.upsertSession('ctm-many', {
      title: 'Many Agents',
      agentSessionId: 'agent-new',
      provider: 'codex',
      fileSize: 2000,
      modifiedAt: '2026-05-01T11:00:00.000Z',
      userMsgCount: 2,
    });

    const row = db.getAllSessionsData().find(r => r.id === 'ctm-many');
    assert.ok(row);
    assert.strictEqual(row.agent_session_id, 'agent-new');
    assert.strictEqual(row.agent_session_count, 2);
    assert.deepStrictEqual(row.agent_sessions.map(a => a.agent_session_id), ['agent-new', 'agent-old']);

    db.closeDb();
  });

  S.it('getAllSessionsData promotes parsed conversation counts over stale agent counts', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('codex-tab', {
      title: 'Codex Session',
      agentSessionId: 'codex-agent',
      provider: 'codex',
      projectPath: '/repo',
      userMsgCount: 1,
    });
    S.importConversationFixture(db, {
      session_id: 'codex-agent',
      project_path: '/repo',
      messages: Array.from({ length: 17 }, (_, i) => ({ role: 'user', text: `prompt ${i + 1}` })),
      user_msg_count: 17,
      assistant_msg_count: 3,
      title: 'Codex Session',
      first_message: 'prompt 1',
      last_user_content: 'prompt 17',
    });

    const row = db.getAllSessionsData().find(r => r.id === 'codex-tab');
    assert.ok(row);
    assert.strictEqual(row.agent_session_id, 'codex-agent');
    assert.strictEqual(row.user_msg_count, 17);
    assert.strictEqual(row.last_user_content, 'prompt 17');

    db.closeDb();
  });

  S.it('records approval observations separately from approval decisions', () => {
    dbPath = tmpDb.tmpDbPath();
    const db = require('../../../db');
    db.initDb(dbPath);

    const id = db.addApprovalObservation({
      sessionId: 'approval-tab',
      providerId: 'claude-code',
      source: 'recheck',
      rawDetected: true,
      gated: false,
      gateReason: 'widget:no-widget-formatting',
      parseStatus: 'parsed',
      policyDecision: 'gate_miss',
      screenFingerprint: 'abc123',
      redactedScreenTail: 'Do you want to proceed?',
      debugLines: ['1. Yes', 'Esc to cancel'],
    });
    assert.ok(id > 0);

    const rows = db.listApprovalObservations({ sessionId: 'approval-tab', limit: 5 });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].provider_id, 'claude-code');
    assert.strictEqual(rows[0].raw_detected, 1);
    assert.strictEqual(rows[0].gated, 0);
    assert.strictEqual(rows[0].gate_reason, 'widget:no-widget-formatting');
    assert.strictEqual(rows[0].policy_decision, 'gate_miss');

    db.closeDb();
  });
});