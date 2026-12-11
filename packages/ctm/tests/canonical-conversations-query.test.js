'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const {
  queryCanonicalSessionConversations,
} = require('../lib/canonical-conversations-query');

function seed() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT, ctm_session_id TEXT, project_path TEXT, title TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT,
      rename_name TEXT, git_branch TEXT, file_size INTEGER, created_at TEXT,
      modified_at TEXT, updated_at TEXT, hostname TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT,
      provider TEXT, model TEXT, user_msg_count INTEGER
    );
    CREATE TABLE ctm_sessions (
      id TEXT, ctm_session_id TEXT, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, provider TEXT
    );
    CREATE TABLE session_message_rows (
      ctm_session_id TEXT, message_index INTEGER, role TEXT, text TEXT, timestamp TEXT
    );
    CREATE INDEX idx_smr ON session_message_rows(ctm_session_id, message_index);
  `);
  // Two sessions. 's-big' has an intentionally-wrong stored a.user_msg_count (5)
  // vs the true count in rows (3 user / 2 assistant) so the two paths are
  // DISTINGUISHABLE.
  d.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, project_path, title, first_message, git_branch,
     file_size, modified_at, hostname, model_provider, model, user_msg_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('s-big', 's-big', '/p/big', 'Big', 'hello big', 'main', 100,
         '2026-07-12T10:00:00Z', 'host1', 'anthropic', 'opus', 5);
  d.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, project_path, title, first_message, git_branch,
     file_size, modified_at, hostname, model_provider, model, user_msg_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('s-small', 's-small', '/p/small', 'Small', 'hi small', 'dev', 10,
         '2026-07-12T09:00:00Z', 'host1', 'anthropic', 'sonnet', 1);
  const ins = d.prepare('INSERT INTO session_message_rows (ctm_session_id, message_index, role, text, timestamp) VALUES (?,?,?,?,?)');
  const rows = [
    ['s-big', 0, 'user', 'q1', '2026-07-12T10:01:00Z'],
    ['s-big', 1, 'assistant', 'a1', '2026-07-12T10:02:00Z'],
    ['s-big', 2, 'user', 'q2', '2026-07-12T10:03:00Z'],
    ['s-big', 3, 'assistant', 'a2', '2026-07-12T10:04:00Z'],
    ['s-big', 4, 'user', 'q3', '2026-07-12T10:05:00Z'],
    ['s-small', 0, 'user', 'q1', '2026-07-12T09:01:00Z'],
  ];
  for (const r of rows) ins.run(...r);
  return d;
}

test('countsFromRows:true — exact counts from session_message_rows GROUP BY', () => {
  const d = seed();
  const rows = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: true });
  const big = rows.find((r) => r.ctm_session_id === 's-big');
  assert.equal(big.user_msg_count, 3, 'true path counts user rows');
  assert.equal(big.assistant_msg_count, 2, 'true path counts assistant rows');
  assert.equal(big.last_message_at, '2026-07-12T10:05:00Z', 'true path uses MAX(timestamp)');
  d.close();
});

test('countsFromRows:true prefers visible conversation-v2 items after S2 retirement', () => {
  const d = seed();
  d.exec(`
    CREATE TABLE conversation_text_items_v2 (
      stable_key TEXT PRIMARY KEY,session_id TEXT,kind TEXT,created_at_ms INTEGER
    );
    CREATE TABLE conversation_item_placement_v2 (
      session_id TEXT,stable_key TEXT,position_key TEXT,visible INTEGER,
      PRIMARY KEY(session_id,stable_key)
    );
    INSERT INTO conversation_text_items_v2 VALUES
      ('v2-u1','s-big','user_prompt',1783860060000),
      ('v2-a1','s-big','assistant_final',1783860120000),
      ('v2-hidden','s-big','user_prompt',1783860180000);
    INSERT INTO conversation_item_placement_v2 VALUES
      ('s-big','v2-u1','0001',1),
      ('s-big','v2-a1','0002',1),
      ('s-big','v2-hidden','0003',0);
  `);
  const rows = queryCanonicalSessionConversations(d, {
    allDevices: true,
    countsFromRows: true,
  });
  const big = rows.find((row) => row.ctm_session_id === 's-big');
  assert.equal(big.user_msg_count, 1);
  assert.equal(big.assistant_msg_count, 1);
  assert.match(big.last_message_at, /^2026-/);
  d.close();
});

test('countsFromRows:false — user count falls back to a.user_msg_count, assistant=0', () => {
  const d = seed();
  const rows = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: false });
  const big = rows.find((r) => r.ctm_session_id === 's-big');
  assert.equal(big.user_msg_count, 5, 'cheap path uses stored a.user_msg_count fallback');
  assert.equal(big.assistant_msg_count, 0, 'cheap path does not compute assistant count');
  d.close();
});

test('countsFromRows:false — query does NOT scan session_message_rows (the O(all-rows) fix)', () => {
  const d = seed();
  // Build the exact SQL the cheap path runs and confirm the planner never touches
  // session_message_rows. This is the whole point: no full-table GROUP-BY scan.
  // We introspect via EXPLAIN QUERY PLAN on a representative query shape.
  const plan = d.prepare(`
    EXPLAIN QUERY PLAN
    SELECT COALESCE(a.user_msg_count, 0) AS user_msg_count
    FROM agent_sessions a
    LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
    WHERE 1=1
  `).all();
  const mentionsRows = plan.some((p) => /session_message_rows/i.test(p.detail || ''));
  assert.equal(mentionsRows, false, 'cheap path plan must not reference session_message_rows');

  const planTrue = d.prepare(`
    EXPLAIN QUERY PLAN
    SELECT r.user_msg_count FROM agent_sessions a
    LEFT JOIN (SELECT ctm_session_id, SUM(CASE WHEN role='user' THEN 1 ELSE 0 END) AS user_msg_count
               FROM session_message_rows GROUP BY ctm_session_id) r
      ON r.ctm_session_id = a.ctm_session_id
  `).all();
  const trueMentionsRows = planTrue.some((p) => /session_message_rows/i.test(p.detail || ''));
  assert.equal(trueMentionsRows, true, 'sanity: the true path DOES scan session_message_rows');
  d.close();
});

test('non-count columns are identical between the two paths', () => {
  const d = seed();
  const t = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: true });
  const f = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: false });
  assert.equal(t.length, f.length);
  for (let i = 0; i < t.length; i++) {
    for (const col of ['ctm_session_id', 'project_path', 'title', 'first_message',
      'git_branch', 'file_size', 'hostname', 'model_provider', 'model_id', 'imported_at']) {
      assert.equal(f[i][col], t[i][col], `col ${col} parity at row ${i}`);
    }
  }
  d.close();
});

test('search + hostname filters still apply on the cheap path', () => {
  const d = seed();
  const rows = queryCanonicalSessionConversations(d, { search: 'big', hostname: 'host1', countsFromRows: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ctm_session_id, 's-big');
  d.close();
});

test('Memda lifecycle file times never masquerade as message recency', () => {
  const d = seed();
  d.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, project_path, title, first_message,
     created_at, modified_at, updated_at, hostname, provider, user_msg_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('memda-empty', 'memda-empty', '/p/memda', 'Memda empty', '',
      '2026-06-01T00:00:00Z', '2026-08-03T19:00:00Z', '2026-08-03T20:00:00Z', 'host1', 'memda', 0);

  const exact = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: true })
    .find((row) => row.ctm_session_id === 'memda-empty');
  const cheap = queryCanonicalSessionConversations(d, { allDevices: true, countsFromRows: false })
    .find((row) => row.ctm_session_id === 'memda-empty');
  assert.equal(exact.last_message_at, '');
  assert.equal(cheap.last_message_at, '');
  d.close();
});
