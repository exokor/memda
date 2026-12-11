'use strict';

// resolveResumeAlias keeps an explicit known Codex thread of this CTM session, and only
// substitutes the linked thread for an unknown id (the CTM id); the launch-metadata projection
// orders agent rows by parsed epoch so mixed ISO / 'YYYY-MM-DD HH:MM:SS' stamps compare right.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { resolveResumeAlias } = require('../lib/launch-plan-worker');
const { _launchMetadataProjectionForTests: project } = require('../workers/read-pool-worker');

const OLD = 'old-thread-0000';
const NEW = 'new-thread-1111';

test('an explicit known thread of this session is kept over latestCodexAgentSession', () => {
  const metadata = {
    ctmSessionId: 'ctm-1',
    resumeAgent: { agent_session_id: NEW, ctm_session_id: 'ctm-1' },
    latestCodexAgentSession: { agent_session_id: OLD },
  };
  const out = resolveResumeAlias('codex', ['resume', NEW], metadata);
  assert.equal(out.args[1], NEW);
  assert.equal(out.resume.sessionId, NEW);
});

test('a thread owned by another CTM session is not kept', () => {
  const metadata = {
    ctmSessionId: 'ctm-1',
    resumeAgent: { agent_session_id: NEW, ctm_session_id: 'ctm-other' },
    latestCodexAgentSession: { agent_session_id: OLD },
  };
  assert.equal(resolveResumeAlias('codex', ['resume', NEW], metadata).args[1], OLD);
});

test('a non-thread id (the CTM id) still gets the linked thread', () => {
  const metadata = {
    ctmSessionId: 'ctm-1',
    resumeAgent: null,
    latestCodexAgentSession: { agent_session_id: NEW },
  };
  assert.equal(resolveResumeAlias('codex', ['resume', 'ctm-1'], metadata).args[1], NEW);
});

test('projection ranks updated_at-only row above an older ISO modified_at row', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, provider_resume_id TEXT,
      jsonl_path TEXT, file_size INTEGER, modified_at TEXT, updated_at TEXT, created_at TEXT, project_path TEXT)`);
    const ins = db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?,?,?,?,?,?)');
    ins.run(OLD, 'ctm-1', 'codex', '', '/o.jsonl', 10, '2026-09-30T20:59:43.277Z', '2026-09-30 20:59:44', '2026-09-30 20:00:00', '');
    ins.run(NEW, 'ctm-1', 'codex', '', '/n.jsonl', 0, '', '2026-09-30 21:57:44', '2026-09-30 21:57:44', '');
    const out = project(db, { sessionId: 'ctm-1', resumeId: NEW });
    assert.equal(out.latestCodexAgentSession.agent_session_id, NEW);
  } finally { db.close(); }
});
