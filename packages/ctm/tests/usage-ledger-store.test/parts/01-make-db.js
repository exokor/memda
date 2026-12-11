'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WORKER_CTM_ID = '5e55d66f-5e55-4308-8c26-78f29def8031';



function makeDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-ledger-store-'));
  S.TMP_DIRS.push(dir);
  return path.join(dir, 'usage.db');
}

function open(dbPath) {
  const store = S.openUsageLedger(dbPath);
  S.STORES.push(store);
  return store;
}

// A call row with every NOT NULL column satisfied; `over` overrides any field.
function call(over = {}) {
  return {
    call_key: 'claude:msg_1:req_1',
    provider: 'claude',
    session_id: 's1',
    agent_id: '',
    prompt_id: null,
    ts: 1000,
    model: 'claude-opus-4-6',
    input: 10,
    output: 5,
    cache_read: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    reasoning: 0,
    output_final: 0,
    basis: 'record',
    line_offset: 0,
    ...over,
  };
}

// The recompute, spelled out here so the test compares the store's
// stored rollup against an independent computation.
function freshRollup(db, sessionIds) {
  return db
    .prepare(
      `SELECT c.session_id, COALESCE(c.prompt_id, s.prompt_id, '') AS prompt_id, c.agent_id,
              COALESCE(c.model, 'unknown') AS model, count(*) AS calls, sum(c.input) AS input,
              sum(c.output) AS output, sum(c.output_final = 0) AS output_lower_bound,
              sum(c.cache_read) AS cache_read, sum(c.cache_write_5m) AS cache_write_5m,
              sum(c.cache_write_1h) AS cache_write_1h, sum(c.reasoning) AS reasoning,
              sum(c.cost_micros) AS cost_micros, sum(c.cost_micros IS NULL) AS unpriced_calls,
              min(c.ts) AS first_ts, max(c.ts) AS last_ts
       FROM usage_calls c
       LEFT JOIN usage_agents a ON a.session_id = c.session_id AND a.agent_id = c.agent_id
       LEFT JOIN usage_spawns s ON s.session_id = c.session_id AND s.tool_use_id = a.parent_tool_use_id
       WHERE c.session_id IN (SELECT value FROM json_each(@sessions))
       GROUP BY 1, 2, 3, 4
       ORDER BY 1, 2, 3, 4`
    )
    .all({ sessions: JSON.stringify(sessionIds) });
}

function storedRollup(db, sessionIds) {
  return db
    .prepare(
      `SELECT * FROM usage_rollup WHERE session_id IN (SELECT value FROM json_each(@sessions))
       ORDER BY session_id, prompt_id, agent_id, model`
    )
    .all({ sessions: JSON.stringify(sessionIds) });
}

// Turn a freshly-migrated ledger back into a genuine pre-v3 file: the v3 columns and the
// meta table are removed and the version stamp rewound. SQLite has no DROP COLUMN IF
// EXISTS, so this list has to stay in step with schema.js's createV3.
function stripV3(db) {
  // The v3 indexes have to go BEFORE the columns they cover: SQLite refuses to drop an indexed
  // column.
  for (const table of ['usage_prompts', 'usage_spawns', 'usage_session_reported', 'usage_prompt_aliases']) {
    db.exec(`DROP INDEX IF EXISTS ${table}_source_file`);
  }
  db.exec('ALTER TABLE usage_calls DROP COLUMN request_id');
  db.exec('ALTER TABLE usage_calls DROP COLUMN identity_conflict');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN provider_message_digest');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN kind');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN text');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN text_truncated');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN source_file_id');
  db.exec('ALTER TABLE usage_prompts DROP COLUMN line_offset');
  db.exec('ALTER TABLE usage_spawns DROP COLUMN source_file_id');
  db.exec('ALTER TABLE usage_session_reported DROP COLUMN source_file_id');
  db.exec('DROP TABLE usage_ledger_meta');
  db.exec('DROP TABLE usage_prompt_purges');
  db.exec('DROP TABLE usage_prompt_aliases');
}

// N claude calls with distinct keys starting at `base` (no codex identity refinement, no price callback).
function bulkCalls(base, n) {
  const calls = [];
  for (let i = 0; i < n; i += 1) {
    const k = base + i;
    calls.push(call({ call_key: `claude:msg_${k}:req_${k}`, prompt_id: 'pA', ts: 1000000 + k, input: k % 1000, output: k % 500 }));
  }
  return calls;
}

// A better-sqlite3 handle that counts its work: `prepare` calls, run/get/all/iterate on every statement it
// prepared, and top-level transaction invocations (a transaction nested inside another is not a new one).
// Injected through openUsageLedger's existing `Database` option (lib/usage-ledger/store.js).
function countingDriver() {
  const Real = require('../../../lib/sqlite-driver').loadSqliteDriver({ source: 'usage-ledger' });
  const counts = { prepares: 0, runs: 0, transactions: 0 };
  let depth = 0;
  const STATEMENT_CALLS = new Set(['run', 'get', 'all', 'iterate']);
  const wrapStatement = (stmt) => new Proxy(stmt, {
    get(target, prop) {
      if (STATEMENT_CALLS.has(prop)) return (...args) => { counts.runs += 1; return target[prop](...args); };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  function CountingDatabase(dbPath) {
    const real = new Real(dbPath);
    return new Proxy(real, {
      get(target, prop) {
        if (prop === 'prepare') return (...args) => { counts.prepares += 1; return wrapStatement(target.prepare(...args)); };
        if (prop === 'transaction') {
          return (fn) => {
            const txn = target.transaction(fn);
            return (...args) => {
              if (depth === 0) counts.transactions += 1;
              depth += 1;
              try { return txn(...args); } finally { depth -= 1; }
            };
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  return { Database: CountingDatabase, counts };
}



// =============================================================================================
// Schema v3, response identity, prompt provenance.
// =============================================================================================

// A prompt row with every NOT NULL column satisfied; `over` overrides any field.
function prompt(over = {}) {
  return {
    session_id: 's1',
    prompt_id: 'p1',
    ts: 1000,
    preview: 'hello',
    provider_message_digest: null,
    kind: 'human',
    text: 'hello',
    text_truncated: 0,
    line_offset: 0,
    ...over,
  };
}

function taskTurn(key, over = {}) {
  const { createHash } = require('node:crypto');
  const text = `Implement distinct task ${key}`;
  return { turn_key: key, canonical_turn_id: key, position_key: key, kind: 'human', text, text_truncated: false,
    identity_basis: 'canonical_turn', source_refs: [{ session_id: 'provider', prompt_id: key }],
    content_fingerprint: createHash('sha256').update(text).digest('hex'), rule_relation: 'starts_new_task', rule_source: 'own',
    ...over };
}
function taskSnapshot(turns, over = {}) {
  const { buildJudgeContexts } = require('../../../lib/usage-ledger/task-grouping');
  const contexts = buildJudgeContexts(turns);
  const prepared = turns.map((turn, index) => ({ ...turn, judge_context_fingerprint: contexts[index].fingerprint }));
  return { ctm_session_id: 'ctm-one', turns: prepared, canonical_generation: 1, ledger_revision: 1,
    complete: true, canonical_available: true, fingerprint: 'projection-one', ...over };
}
function f5Call(over = {}) {
  return call({ call_key: 'codex:resp-1', provider: 'codex', session_id: 'sess-root', agent_id: 'thread-child', input: 10, output: 5, ...over });
}
function f5Prompt(promptId, digest, nativeTurnId, over = {}) {
  return prompt({ session_id: 'sess-root', prompt_id: promptId, source_event_digest: digest, native_turn_id: nativeTurnId,
    preview: 'q', text: 'q', ...over });
}

function edge(over = {}) {
  return {
    session_id: 's1',
    call_id: 'toolu_1',
    prompt_id: 'p-1',
    worker_ctm_session_id: WORKER_CTM_ID,
    generation: 1,
    tool: 'delegate',
    ts: 1000,
    line_offset: 5,
    ...over,
  };
}

function delegationRows(store) {
  return store.db
    .prepare('SELECT session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts, source_file_id, line_offset FROM usage_delegations ORDER BY call_id')
    .all();
}

function assertDelegationSchema(store, label) {
  const ddl = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_delegations'")
    .get();
  assert.ok(ddl, `${label}: usage_delegations exists`);
  assert.match(ddl.sql, /WITHOUT ROWID/i);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegations').get().n, 0, `${label}: starts empty`);
  const indexes = store.db.prepare('PRAGMA index_list(usage_delegations)').all().map((r) => r.name);
  for (const name of ['usage_delegations_worker', 'usage_delegations_source_file']) {
    assert.ok(indexes.includes(name), `${label}: index_list(usage_delegations) includes ${name} (saw ${indexes.join(', ')})`);
  }
}

function attemptRow(over = {}) {
  return {
    session_id: 's1',
    call_id: 'toolu_1',
    prompt_id: 'p-1',
    tool: 'delegate',
    arg_key: '/synthetic/brief.md',
    ts: 1000,
    line_offset: 5,
    ...over,
  };
}

function attemptRows(store) {
  return store.db
    .prepare('SELECT session_id, call_id, prompt_id, tool, arg_key, ts, source_file_id, line_offset FROM usage_delegation_attempts ORDER BY call_id')
    .all();
}

function assertAttemptSchema(store, label) {
  const ddl = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_delegation_attempts'")
    .get();
  assert.ok(ddl, `${label}: usage_delegation_attempts exists`);
  assert.match(ddl.sql, /WITHOUT ROWID/i);
  assert.match(ddl.sql, /PRIMARY KEY\s*\(\s*session_id\s*,\s*call_id\s*\)/i);
  assert.match(ddl.sql, /CHECK\s*\(\s*tool IN \('delegate', ?'resume'\)\s*\)/i);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegation_attempts').get().n, 0, `${label}: starts empty`);
  const indexes = store.db.prepare('PRAGMA index_list(usage_delegation_attempts)').all().map((r) => r.name);
  for (const name of ['usage_delegation_attempts_key', 'usage_delegation_attempts_source_file']) {
    assert.ok(indexes.includes(name), `${label}: index_list(usage_delegation_attempts) includes ${name} (saw ${indexes.join(', ')})`);
  }
  // The CHECK is real: a tool outside the two delegation tools is refused by SQLite itself.
  assert.throws(
    () => store.db.prepare('INSERT INTO usage_delegation_attempts VALUES (?,?,?,?,?,?,?,?)')
      .run('s1', 'toolu_bad', null, 'not-a-delegation-tool', null, 1, 1, 0),
    /CHECK/i,
    `${label}: the tool CHECK rejects anything outside ('delegate','resume')`,
  );
}

// The v8 shape: the two scratch tables a Claude re-read reconciles through. `CHECK` is
// asserted from the DDL text because it is the constraint that keeps a typo'd kind from becoming a
// silently-unreconciled row.
function assertRereadSchema(store, label) {
  for (const name of ['usage_reread_prior', 'usage_reread_seen']) {
    const ddl = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    assert.ok(ddl, `${label}: ${name} exists`);
    assert.match(ddl.sql, /WITHOUT ROWID/i);
    assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0, `${label}: ${name} starts empty`);
  }
  const prior = store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_reread_prior'").get().sql;
  assert.match(prior, /kind IN \('call','prompt','alias','spawn','delegation','attempt'\)/);
  assert.match(prior, /PRIMARY KEY\(file_id, kind, fact_key\)/);
  const seen = store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'usage_reread_seen'").get().sql;
  assert.match(seen, /kind IN \('response','prompt','tool_use'\)/);
  assert.match(seen, /PRIMARY KEY\(file_id, kind, vendor_id\)/);
}

// =============================================================================================
// A Claude auto-compaction SUMMARY row ("This session is
// being continued from a previous conversation...") REUSES the promptId of the prompt it continues.
// The KIND belongs to the row that owns the id, so a later summary may never relabel a real prompt.
// =============================================================================================

function kindOf(store, sessionId, promptId) {
  return store.db.prepare('SELECT kind FROM usage_prompts WHERE session_id = ? AND prompt_id = ?').get(sessionId, promptId).kind;
}

// The summary row as claude-parse.js classifies it: isCompactSummary/isVisibleInTranscriptOnly,
// the continued prompt's own id, and the classification `compaction`.
function summaryRow(sessionId, promptId) {
  return prompt({
    session_id: sessionId,
    prompt_id: promptId,
    ts: 2000,
    preview: 'This session is being continued from a previous conversation...',
    text: 'This session is being continued from a previous conversation...',
    kind: 'compaction',
  });
}
exports.makeDbPath = makeDbPath;
exports.open = open;
exports.call = call;
exports.freshRollup = freshRollup;
exports.storedRollup = storedRollup;
exports.stripV3 = stripV3;
exports.bulkCalls = bulkCalls;
exports.countingDriver = countingDriver;
exports.prompt = prompt;
exports.taskTurn = taskTurn;
exports.taskSnapshot = taskSnapshot;
exports.f5Call = f5Call;
exports.f5Prompt = f5Prompt;
exports.edge = edge;
exports.delegationRows = delegationRows;
exports.assertDelegationSchema = assertDelegationSchema;
exports.attemptRow = attemptRow;
exports.attemptRows = attemptRows;
exports.assertAttemptSchema = assertAttemptSchema;
exports.assertRereadSchema = assertRereadSchema;
exports.kindOf = kindOf;
exports.summaryRow = summaryRow;
