'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const feedback = require('../lib/feedback-store');
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const tempDb = require('../tests/helpers/temp-db');

function seedV2(db, sessionId, provider, messages) {
  const sourceId = `${provider}:${sessionId}`;
  commitConversationBatchV2(db, {
    // The adapter reads provenance off the message; a fixture's user row
    // is the human's prompt unless the test says otherwise.
    items: messagesToDurableItems(messages.map((message) => ({
      ...message,
      provenance: message.provenance || (message.role === 'user' ? 'human' : ''),
    })), {
      provider,
      canonicalSessionId: sessionId,
      sourceId,
    }),
    cursor: {
      sourceId,
      provider,
      sourceFingerprint: `feedback:${sessionId}`,
      byteOffset: messages.length,
      sourceSize: messages.length,
      parserVersion: 1,
    },
  });
}

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-feedback-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  feedback.ensureFeedbackSchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('feedback draft links session context and triages actionable reports', () => {
  const { db, dir } = initTempDb();
  try {
    // ctm_sessions/agent_sessions are core-domain — route through dbFor();
    // feedback_* (used below via `db`, the base handle) is base-resident and
    // correctly served by initDb()'s returned handle regardless of the split.
    dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, 'claude', ?, ?, ?)")
      .run('sess-1', '/repo/project', '/repo/project', 'Broken prompt flow');
    dbModule.dbFor('agent_sessions').prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, model, git_branch, file_size)
      VALUES (?, ?, 'claude', ?, ?, ?, ?)
    `).run('agent-1', 'sess-1', '/repo/project', 'claude-sonnet', 'feedback-branch', 1234);
    seedV2(db, 'sess-1', 'claude', [
      {
        role: 'user',
        text: 'Open the prompt editor and attach a screenshot.',
        timestamp: '2026-09-13T10:00:00Z',
        uuid: 'feedback-u1',
      },
      {
        role: 'assistant',
        text: 'The screenshot button failed silently.',
        timestamp: '2026-09-13T10:00:01Z',
        uuid: 'feedback-a1',
      },
    ]);

    const draft = feedback.createFeedbackDraft(db, {
      type: 'bug',
      title: 'Screenshot button fails',
      description_text: 'When I click the screenshot button in the prompt editor, I expected it to attach a screenshot, but nothing appears.',
      ctm_session_id: 'sess-1',
    });
    const triaged = feedback.triageFeedback(db, draft.id);

    assert.equal(triaged.ctm_session_id, 'sess-1');
    assert.equal(triaged.agent_session_id, 'agent-1');
    assert.equal(triaged.project_path, '/repo/project');
    assert.equal(triaged.git_branch, 'feedback-branch');
    assert.ok(triaged.actionable_score >= 0.65);
    assert.ok(['actionable', 'evidence_ready'].includes(triaged.status));
    assert.ok(triaged.context_items.some((item) => item.kind === 'transcript_excerpt'));
  } finally {
    closeTempDb(dir);
  }
});

test('feedback clarification can move a vague report toward actionable', () => {
  const { db, dir } = initTempDb();
  try {
    const draft = feedback.createFeedbackDraft(db, {
      type: 'bug',
      title: 'Bad behavior',
      description_text: 'It broke.',
    });
    const first = feedback.triageFeedback(db, draft.id);
    assert.equal(first.status, 'needs_clarification');
    assert.ok(first.clarification_questions.length > 0);

    const clarified = feedback.appendClarification(
      db,
      draft.id,
      'Expected the session review to open after clicking Review, but instead the panel stayed blank after I selected the active session.'
    );
    assert.ok(clarified.actionable_score > first.actionable_score);
    assert.match(clarified.description_text, /Clarification:/);
  } finally {
    closeTempDb(dir);
  }
});

test('feedback transcript context resolves CTM tab id through linked agent sessions', () => {
  const { db, dir } = initTempDb();
  try {
    // ctm_sessions/agent_sessions are core-domain — route through dbFor().
    dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, 'codex', ?, ?, ?)")
      .run('ctm-linked', '/repo/project', '/repo/project', 'Linked transcript');
    dbModule.dbFor('agent_sessions').prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, model, git_branch, file_size, modified_at)
      VALUES (?, ?, 'codex', ?, ?, ?, ?, ?)
    `).run('agent-old', 'ctm-linked', '/repo/project', 'gpt-5.5', 'old-branch', 100, '2026-04-20T10:00:00Z');
    dbModule.dbFor('agent_sessions').prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, model, git_branch, file_size, modified_at)
      VALUES (?, ?, 'codex', ?, ?, ?, ?, ?)
    `).run('agent-new', 'ctm-linked', '/repo/project', 'gpt-5.5', 'new-branch', 200, '2026-04-24T10:00:00Z');
    seedV2(db, 'agent-new', 'openai', [
      {
        role: 'user',
        text: 'The latest linked agent prompt should appear in feedback context.',
        timestamp: '2026-04-24T10:00:01Z',
        uuid: 'feedback-linked-u1',
      },
      {
        role: 'assistant',
        text: 'The linked agent response should appear too.',
        timestamp: '2026-04-24T10:00:02Z',
        uuid: 'feedback-linked-a1',
      },
    ]);

    const draft = feedback.createFeedbackDraft(db, {
      type: 'bug',
      title: 'Missing transcript context',
      description_text: 'Feedback should include the active agent transcript even when the feedback only knows the CTM tab id.',
      ctm_session_id: 'ctm-linked',
    });
    const refreshed = feedback.refreshContextItems(db, draft.id);

    const transcript = refreshed.context_items.find((item) => item.kind === 'transcript_excerpt');
    assert.ok(transcript, 'transcript context item exists');
    assert.match(transcript.content_preview, /latest linked agent prompt/);
    assert.match(transcript.content_preview, /linked agent response/);
    assert.equal(refreshed.agent_session_id, 'agent-new');
    assert.equal(refreshed.git_branch, 'new-branch');
  } finally {
    closeTempDb(dir);
  }
});
