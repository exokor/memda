'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { queryRequestControl } = require('../lib/request-control-query');

function fixtureDb() {
  const Database = loadSqliteDriver({ source: 'request-control-query-test' });
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, title TEXT, content TEXT, parent_id INTEGER,
      sort_order INTEGER DEFAULT 0, updated_at TEXT
    );
    CREATE TABLE images (
      id INTEGER PRIMARY KEY, prompt_id INTEGER, filename TEXT, file_path TEXT, created_at TEXT
    );
    CREATE TABLE prompt_usage (
      id INTEGER PRIMARY KEY, prompt_id INTEGER, session_id TEXT, result TEXT,
      effectiveness_score REAL, used_at TEXT
    );
    CREATE TABLE prompt_versions (id INTEGER PRIMARY KEY, prompt_id INTEGER, version INTEGER);
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT, project_path TEXT, cwd TEXT, title TEXT, updated_at TEXT
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, model TEXT,
      project_path TEXT, first_message TEXT, modified_at TEXT, user_msg_count INTEGER,
      updated_at TEXT, created_at TEXT
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE permission_log (
      id INTEGER PRIMARY KEY, session_id TEXT, tool_name TEXT, timestamp TEXT
    );
    CREATE TABLE approval_decisions (
      id INTEGER PRIMARY KEY, session_id TEXT, decision TEXT, memda_request_id TEXT,
      turn_id TEXT, created_at TEXT
    );
  `);
  db.prepare('INSERT INTO prompts (id,title,content,parent_id,sort_order,updated_at) VALUES (1,?,?,?,?,?)')
    .run('parent', 'body', null, 0, '2026-01-01');
  db.prepare('INSERT INTO prompts (id,title,content,parent_id,sort_order,updated_at) VALUES (2,?,?,?,?,?)')
    .run('child', 'child body', 1, 0, '2026-01-02');
  db.prepare('INSERT INTO images (id,prompt_id,created_at) VALUES (7,1,?)').run('2026-01-01');
  db.prepare(`
    INSERT INTO prompt_usage (prompt_id,session_id,result,effectiveness_score,used_at)
    VALUES (1,?,?,?,?)
  `).run('s1', 'ok', 0.8, '2026-01-03');
  return db;
}

test('request control query returns a complete prompt bundle from one readonly boundary', () => {
  const db = fixtureDb();
  try {
    const result = queryRequestControl(db, 'promptBundle', { id: 1 });
    assert.equal(result.prompt.title, 'parent');
    assert.equal(result.prompt.child_count, 1);
    assert.equal(result.prompt.images[0].id, 7);
    assert.equal(result.prompt.children[0].id, 2);
    assert.equal(result.prompt.usage.use_count, 1);
  } finally {
    db.close();
  }
});

test('request control query bounds filters and rejects unknown actions', () => {
  const db = fixtureDb();
  try {
    db.prepare('INSERT INTO permission_log (session_id,tool_name,timestamp) VALUES (?,?,?)')
      .run('s1', 'Bash', '2026-01-01');
    assert.equal(queryRequestControl(db, 'permissionLog', {
      sessionId: 's1', toolName: 'Bash', limit: 99999,
    }).rows.length, 1);
    assert.throws(
      () => queryRequestControl(db, 'rawSql', { sql: 'SELECT * FROM settings' }),
      { code: 'CTM_REQUEST_CONTROL_READ_UNKNOWN' },
    );
  } finally {
    db.close();
  }
});

test('pending escalation query scopes Memda reapers without hiding provider rows', () => {
  const db = fixtureDb();
  try {
    db.prepare('INSERT INTO approval_decisions (session_id,decision,memda_request_id,turn_id,created_at) VALUES (?,?,?,?,?)')
      .run('s1', 'escalated', '', 'codex-turn', '2026-01-01');
    db.prepare('INSERT INTO approval_decisions (session_id,decision,memda_request_id,turn_id,created_at) VALUES (?,?,?,?,?)')
      .run('s1', 'escalated', 'memda-request', 'memda-turn', '2026-01-02');
    assert.equal(queryRequestControl(db, 'pendingEscalations', { sessionId: 's1' }).rows.length, 2);
    const scoped = queryRequestControl(db, 'pendingEscalations', { sessionId: 's1', memdaOnly: true });
    assert.deepEqual(scoped.rows.map(row => row.memda_request_id), ['memda-request']);
  } finally {
    db.close();
  }
});

test('request control resolves a managed draft basename to its durable image row', () => {
  const db = fixtureDb();
  try {
    const attachmentId = '11111111-1111-4111-8111-111111111111';
    db.exec(`
      CREATE TABLE terminal_draft_images (
        attachment_id TEXT PRIMARY KEY, revision INTEGER, current_filename TEXT,
        current_image_id INTEGER, working_path TEXT
      )
    `);
    db.prepare('INSERT INTO images (id,prompt_id,filename,file_path,created_at) VALUES (8,0,?,?,?)')
      .run('hash.webp', '/data/images/hash.webp', '2026-01-04');
    db.prepare(`
      INSERT INTO terminal_draft_images
        (attachment_id,revision,current_filename,current_image_id,working_path)
      VALUES (?,1,'hash.webp',8,?)
    `).run(attachmentId, `/data/terminal-drafts/${attachmentId}-r1.webp`);

    assert.deepEqual(
      queryRequestControl(db, 'terminalDraftImageByAttachment', { attachmentId }),
      {
        draft: {
          attachment_id: attachmentId,
          revision: 1,
          current_filename: 'hash.webp',
          current_image_id: 8,
          image_file_path: '/data/images/hash.webp',
          working_path: `/data/terminal-drafts/${attachmentId}-r1.webp`,
        },
      },
    );
  } finally {
    db.close();
  }
});

test('request control query builds resource maps through a readonly facade', () => {
  const db = fixtureDb();
  try {
    const result = queryRequestControl(db, 'resourceContext', {
      type: 'prompt', id: '1', limit: 10,
    });
    assert.equal(result.data.resource.type, 'prompt');
    assert.equal(result.data.resource.id, '1');
    assert.equal(result.data.outgoing[0].relation, 'has_child_prompt');

    const invalid = queryRequestControl(db, 'resourceContext', { type: 'unknown', id: '1' });
    assert.deepEqual(invalid.error, { code: 'EINVAL', message: 'Unsupported resource type' });
  } finally {
    db.close();
  }
});
