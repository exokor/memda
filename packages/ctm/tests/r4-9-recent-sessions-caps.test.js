'use strict';

// R4-9: unbounded content fields + unprobed stringify in recent-sessions.
// (1) lib/all-sessions-query.js now caps last_user_content / first_assistant_text /
//     first_message at 2000 chars in SQL (they only feed pickDisplayTitle/previews).
// (2) apiRecentSessions serializes through runSyncProbed('apiRecentSessions:serialize') and
//     caches the serialized body keyed by the stamped inputs (list/rows-map/starred cache times).
// See main-loop-round4-blockers-spec R4-9.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { queryAllSessionsData } = require('../lib/all-sessions-query');

function seedDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, starred INTEGER DEFAULT 0
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
  `);
  db.prepare("INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at) VALUES ('ctm-1','/p','/p','T','2026-01-01T00:00:00Z')").run();
  db.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, first_message, last_user_content, first_assistant_text,
    user_msg_count, file_size, modified_at, created_at, updated_at
  ) VALUES ('agent-1','ctm-1','claude',?,?,?,3,100,'2026-01-01T00:00:01Z','2026-01-01T00:00:00Z','2026-01-01T00:00:01Z')`)
    .run('F'.repeat(50_000), 'U'.repeat(80_000), 'A'.repeat(60_000));
  return db;
}

test('R4-9(1): content fields are capped at 2000 chars at the SQL layer (both queries)', () => {
  const db = seedDb();
  const rows = queryAllSessionsData(db);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.first_message.length, 2000, 'first_message capped');
  assert.equal(row.last_user_content.length, 2000, 'last_user_content capped');
  assert.equal(row.first_assistant_text.length, 2000, 'first_assistant_text capped');
  assert.equal(row.first_message, 'F'.repeat(2000), 'cap is a prefix, not a mangle');
  // The joined per-agent rows are capped too.
  const agent = row.agent_sessions[0];
  assert.equal(agent.first_message.length, 2000);
  assert.equal(agent.last_user_content.length, 2000);
  assert.equal(agent.first_assistant_text.length, 2000);
  db.close();
});

test('R4-9(1): short values and NULLs pass through unchanged', () => {
  const db = seedDb();
  db.prepare("INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at) VALUES ('ctm-2','/p','/p','T2','2026-01-01T00:00:00Z')").run();
  db.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, first_message, last_user_content, first_assistant_text,
    user_msg_count, file_size, modified_at, created_at, updated_at
  ) VALUES ('agent-2','ctm-2','claude','short first', NULL, '', 1, 10, '2026-01-01T00:00:02Z','2026-01-01T00:00:00Z','2026-01-01T00:00:02Z')`).run();
  const rows = queryAllSessionsData(db);
  const row = rows.find((r) => r.id === 'ctm-2');
  assert.equal(row.first_message, 'short first');
  // Without session_conversations, cLastUser = COALESCE(last_user_content,'') → '' for NULL.
  assert.equal(row.last_user_content, '');
  assert.equal(row.first_assistant_text, '');
  db.close();
});

test('durable model state follows its exact linked root agent, not the newest child row', () => {
  const db = seedDb();
  db.exec(`
    ALTER TABLE ctm_sessions ADD COLUMN provider TEXT DEFAULT 'claude';
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at) VALUES ('ctm-2','/p','/p','T2','2026-01-01T00:00:00Z');
    CREATE TABLE coding_session_model_state (
      ctm_session_id TEXT, agent_type TEXT, provider_session_id TEXT, process_generation INTEGER, revision INTEGER,
      selection_json TEXT, resolved_json TEXT, completed_turn_json TEXT
    );
  `);
  db.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, provider, modified_at, thread_source, parent_agent_session_id)
    VALUES ('agent-child','ctm-1','claude','2026-01-02T00:00:00Z','subagent','agent-1')`).run();
  const fact = { value: 'claude-opus-4-8', providerId: 'anthropic', selectionKind: 'concrete', effort: null,
    source: 'transcript:identity', observedAtMs: 10, sourceRevision: null };
  const putState = db.prepare(`INSERT INTO coding_session_model_state
    VALUES (?, 'claude', ?, 1, 2, NULL, ?, NULL)`);
  putState.run('ctm-1', 'agent-1', JSON.stringify(fact));
  let row = queryAllSessionsData(db).find((candidate) => candidate.id === 'ctm-1');
  assert.equal(row.agent_session_id, 'agent-child', 'legacy primary still reflects the newest row');
  assert.equal(row.model_state.providerSessionId, 'agent-1', 'durable state follows its linked root row');

  db.prepare('UPDATE agent_sessions SET ctm_session_id=? WHERE agent_session_id=?').run('ctm-2', 'agent-1');
  row = queryAllSessionsData(db).find((candidate) => candidate.id === 'ctm-1');
  assert.equal(row.model_state, undefined, 'moved provider identity is no longer attached to its former CTM session');
  putState.run('ctm-2', 'agent-1', JSON.stringify(fact));
  db.prepare("UPDATE agent_sessions SET provider='codex' WHERE agent_session_id='agent-1'").run();
  row = queryAllSessionsData(db).find((candidate) => candidate.id === 'ctm-2');
  assert.equal(row.model_state, undefined, 'provider mismatch does not attach stale model truth');
  db.close();
});

test('recent-catalog conversion retains the committed model state object', () => {
  const { mapRecentSessionRow } = require('../lib/recent-catalog-query');
  const modelState = { ctmSessionId: 'ctm-map', agentType: 'opencode', providerSessionId: 'opencode-root',
    processGeneration: 4, revision: 7, selection: null, resolved: null, lastCompletedTurn: null };
  const mapped = mapRecentSessionRow({
    id: 'ctm-map', provider: 'opencode', project_path: '/repo', cwd: '/repo', title: 'OpenCode',
    created_at: '2026-01-01T00:00:00Z', agent_session_id: 'opencode-root',
    agent_sessions: [{ agent_session_id: 'opencode-root', ctm_session_id: 'ctm-map', provider: 'opencode', model: '' }],
    model_state: modelState,
  });
  assert.equal(mapped.model_state, modelState);
  assert.equal(mapped.modelState, modelState);
});

test('all-sessions read rejects malformed model ledger JSON and invalid fact shapes', () => {
  const db = seedDb();
  db.exec(`ALTER TABLE ctm_sessions ADD COLUMN provider TEXT DEFAULT 'claude';
    CREATE TABLE coding_session_model_state (ctm_session_id TEXT, agent_type TEXT, provider_session_id TEXT,
      process_generation INTEGER, revision INTEGER, selection_json TEXT, resolved_json TEXT, completed_turn_json TEXT);
    INSERT INTO coding_session_model_state VALUES ('ctm-1','claude','agent-1',1,1,NULL,'{',NULL);`);
  assert.throws(() => queryAllSessionsData(db), (error) => error.code === 'INVALID_MODEL_STATE');
  db.prepare('UPDATE coding_session_model_state SET resolved_json=? WHERE ctm_session_id=?')
    .run(JSON.stringify({ value: '<synthetic>' }), 'ctm-1');
  assert.throws(() => queryAllSessionsData(db), (error) => error.code === 'INVALID_MODEL_STATE');
  db.close();
});

test('R4-9(2) source guard: apiRecentSessions serves published worker bytes without request assembly', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const fnStart = source.indexOf('async function apiRecentSessions(req, res, url) {');
  assert.notEqual(fnStart, -1);
  // shard S3: _apiRecentSessionsLegacy (the old boundary) now lives in lib/api/session-messages.js;
  // bound the slice at the next top-level function that still follows apiRecentSessions in server.js.
  const fnEnd = source.indexOf('\nfunction _recentStreamEventsForConversation(', fnStart);
  const fn = source.slice(fnStart, fnEnd);
  assert.match(fn, /_recentCatalogPublished\.variants\.get/, 'request is an O(1) published-buffer lookup');
  assert.match(fn, /res\.end\(body\)/, 'worker-produced bytes are handed directly to the response');
  assert.doesNotMatch(fn, /JSON\.stringify|dbModule\.|\.map\(|\.sort\(/,
    'default request path does no serialization, DB access, or catalog rebuild');
  assert.match(fn, /X-Recent-Cache/, 'cache hits are observable via header');
  assert.match(source, /CTM_RECENT_PUBLISHED_CATALOG !== '0'/, 'published catalog defaults on');
  assert.match(source, /buildRecentCatalogVariants/, 'catalog variants are built by the read service');
  assert.match(source, /poolHasCapacity\('batch'\)/,
    'catalog publication checks batch admission before dispatch');
  assert.match(source, /error\?\.code === 'QUEUE_FULL'/,
    'pressure admission rejections are treated as deferrals rather than worker failures');
  assert.match(source, /_recentCatalogRetryTimer\.unref\?\.\(\)/,
    'pressure retries are coalesced and do not keep the process alive');
});
