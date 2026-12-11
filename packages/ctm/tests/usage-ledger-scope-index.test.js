'use strict';

// resolveScope's owner match must resolve through INDEXES. The legacy form
// `a.ctm_session_id = @ctm OR c.id = @ctm` cannot use an index for the OR across the LEFT JOIN, so
// SQLite full-scans `agent_sessions` once per visited CTM session — a cost that grows with the table
// and the delegation tree, and is what overruns the read deadline. This file
// pins the indexed IN-subquery form: (a) the plan, (b) exact result parity with the legacy OR form,
// (c) the per-column presence guards, (d) scale.
//
// PURE fixtures: an in-memory better-sqlite3 db, synthetic ids only (`ctm-root-1`, `prov-a`, ...).
// No server, no read pool, no HTTP, no real data.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
// The composed entry populates the shared split state (`S`), which the part reads for its dsh and
// metric-column constants; load it first so a bare require of the part sees a live `S`.
const { resolveScope } = require('../lib/usage-ledger/read');
const { _scopeOwnerSql } = require('../lib/usage-ledger/read/parts/01-table-columns');

// The exact legacy predicate this change replaced, for a core db carrying BOTH the ctm_session_id
// column and the ctm_sessions table (the only shape that has both arms).
const LEGACY_OWNER = '(a.ctm_session_id = @ctm OR c.id = @ctm)';

// ---------------------------------------------------------------------------
// A minimal synthetic core db: agent_sessions / ctm_sessions / worker_sessions.
// ---------------------------------------------------------------------------

function buildCoreDb({ agentSessions = [], ctmSessions = [], workerSessions = [], ctmColumn = true, ctmSessionsTable = true } = {}) {
  const db = new Database(':memory:');
  if (ctmSessionsTable) db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
  db.exec(`CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      provider TEXT,
      ${ctmColumn ? 'ctm_session_id TEXT,' : ''}
      parent_agent_session_id TEXT DEFAULT ''
    );
    CREATE TABLE worker_sessions (
      ctm_session_id TEXT,
      parent_ctm_session_id TEXT
    );`);
  // The real db's index (packages/ctm/lib/schema-indexes.js), the one the fix leans on.
  if (ctmColumn) db.exec('CREATE INDEX idx_agent_ctm ON agent_sessions(ctm_session_id)');
  fixtures(db).insert({ agentSessions, ctmSessions, workerSessions, ctmColumn, ctmSessionsTable });
  return db;
}

// Bulk inserts run inside one transaction (a fixture, not the code under test).
function fixtures(db) {
  return {
    insert({ agentSessions, ctmSessions, workerSessions, ctmColumn, ctmSessionsTable }) {
      const insCtm = ctmSessionsTable ? db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)') : null;
      const agentCols = ['agent_session_id', 'provider', ...(ctmColumn ? ['ctm_session_id'] : []), 'parent_agent_session_id'];
      const insAgent = db.prepare(`INSERT INTO agent_sessions (${agentCols.join(', ')})`
        + ` VALUES (${agentCols.map(() => '?').join(', ')})`);
      const insWorker = db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)');
      db.transaction(() => {
        if (insCtm) for (const id of ctmSessions) insCtm.run(id);
        for (const row of agentSessions) {
          insAgent.run(...[
            row.session_id, row.provider ?? 'claude', ...(ctmColumn ? [row.ctm_session_id ?? null] : []), row.parent ?? '',
          ]);
        }
        for (const row of workerSessions) insWorker.run(row.ctm_session_id, row.parent_ctm_session_id);
      })();
    },
  };
}

// Run resolveScope while capturing every prepared statement; return the scope and the exact
// provider-query SQL text (the only statement that binds @ctm).
function runScopeCapturingSql(db, ctmId) {
  const captured = [];
  const original = db.prepare.bind(db);
  db.prepare = (sql) => { captured.push(sql); return original(sql); };
  let scope;
  try {
    scope = resolveScope(db, ctmId);
  } finally {
    db.prepare = original;
  }
  const sql = captured.find((text) => text.includes('@ctm'));
  assert.ok(sql, 'resolveScope prepared a provider statement binding @ctm');
  return { scope, sql };
}

function planLines(db, sql, params) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => String(row.detail));
}

// A full scan of the outer alias `a` is the regression this file exists to catch. The regex is
// anchored on the alias boundary so `SCAN agent_sessions` (a subquery detail) would not match.
function assertNoFullScanOfA(lines) {
  const scanned = lines.filter((line) => /\bSCAN a\b/.test(line));
  assert.deepEqual(scanned, [], `provider query must not full-scan agent_sessions; plan was:\n${lines.join('\n')}`);
}

// The legacy OR-form statement text for the same schema, built by replacing the new owner predicate
// with the old one -- so ONLY the owner match differs between the two resolvers.
function legacyCoreDb(db) {
  const owner = _scopeOwnerSql(db);
  assert.ok(owner, 'schema carries an owner predicate');
  return {
    prepare(sql) {
      return db.prepare(sql.includes(owner) ? sql.replace(owner, LEGACY_OWNER) : sql);
    },
  };
}

// ---------------------------------------------------------------------------
// (a) Query plan
// ---------------------------------------------------------------------------

test('the scope owner query seeks agent_sessions through an index, never scans it', () => {
  const db = buildCoreDb({
    ctmSessions: ['ctm-root-1'],
    agentSessions: [
      { session_id: 'prov-a', provider: 'claude', ctm_session_id: 'ctm-root-1' },
      { session_id: 'ctm-root-1', provider: 'codex', ctm_session_id: '' },
    ],
  });
  const { sql } = runScopeCapturingSql(db, 'ctm-root-1');
  const lines = planLines(db, sql, { ctm: 'ctm-root-1' });
  assertNoFullScanOfA(lines);
  assert.ok(lines.some((line) => /^SEARCH a USING INDEX/.test(line)),
    `expected an index seek on the outer alias; plan was:\n${lines.join('\n')}`);
  db.close();
});

// ---------------------------------------------------------------------------
// (b) Parity with the legacy OR form, over a tree with both owner arms, a cycle, a dsh row and a
// non-provider row.
// ---------------------------------------------------------------------------

function parityTree() {
  return {
    ctmSessions: ['ctm-root-1', 'ctm-worker-1', 'ctm-worker-2', 'ctm-orphan-1'],
    workerSessions: [
      { ctm_session_id: 'ctm-worker-1', parent_ctm_session_id: 'ctm-root-1' },
      { ctm_session_id: 'ctm-worker-2', parent_ctm_session_id: 'ctm-worker-1' },
      // A cycle back to the root: the walk must visit it once and terminate.
      { ctm_session_id: 'ctm-root-1', parent_ctm_session_id: 'ctm-worker-2' },
      // No provider mapping at all -> reported as missing coverage.
      { ctm_session_id: 'ctm-orphan-1', parent_ctm_session_id: 'ctm-root-1' },
    ],
    agentSessions: [
      // First arm: matched through ctm_session_id.
      { session_id: 'prov-a', provider: 'claude', ctm_session_id: 'ctm-root-1' },
      // Second arm: matched through ctm_sessions.id = agent_session_id.
      { session_id: 'ctm-root-1', provider: 'codex', ctm_session_id: '' },
      // dsh row: its ledger session id IS the CTM id, resolved through dshScopeEntry.
      { session_id: 'dsh-root-1', provider: 'dsh', ctm_session_id: 'ctm-root-1' },
      // Non-provider row: filtered out by the provider IN-list in both forms.
      { session_id: 'gemini-root-1', provider: 'gemini', ctm_session_id: 'ctm-root-1' },
      // A native child (non-empty parent): excluded by the parent guard in both forms.
      { session_id: 'prov-native', provider: 'claude', ctm_session_id: 'ctm-root-1', parent: 'prov-a' },
      // Delegated sessions.
      { session_id: 'prov-w1', provider: 'claude', ctm_session_id: 'ctm-worker-1' },
      { session_id: 'prov-w2', provider: 'codex', ctm_session_id: 'ctm-worker-2' },
    ],
  };
}

test('the indexed owner match returns exactly what the legacy OR form returned', () => {
  const tree = parityTree();
  const db = buildCoreDb(tree);
  const after = resolveScope(db, 'ctm-root-1');
  const before = resolveScope(legacyCoreDb(db), 'ctm-root-1');

  for (const field of ['provider_sessions', 'delegated_ctm_sessions', 'missing_mappings', 'truncation_reasons']) {
    assert.deepEqual(after[field], before[field], `${field} must be identical between the two forms`);
  }
  // Sanity: the tree actually exercised both owner arms, the dsh path and the exclusions.
  const providers = after.provider_sessions.map((row) => row.provider);
  assert.ok(after.provider_sessions.some((row) => row.session_id === 'prov-a' && row.provider === 'claude'),
    'first arm (ctm_session_id) must resolve');
  assert.ok(after.provider_sessions.some((row) => row.session_id === 'ctm-root-1' && row.provider === 'codex'),
    'second arm (ctm_sessions.id = agent_session_id) must resolve');
  assert.ok(providers.includes('dsh'), 'the dsh row must resolve');
  assert.ok(!providers.includes('gemini'), 'a non-provider row must be excluded');
  assert.ok(!after.provider_sessions.some((row) => row.session_id === 'prov-native'),
    'a native child (non-empty parent) must be excluded');
  assert.ok(after.missing_mappings.some((row) => row.ctm_session_id === 'ctm-orphan-1' && row.reason === 'no_provider_mapping'),
    'the unmapped worker must be reported as missing coverage');
  db.close();
});

// ---------------------------------------------------------------------------
// (c) The per-column presence guards
// ---------------------------------------------------------------------------

test('a core db with no ctm_session_id column still resolves through the ctm_sessions arm', () => {
  const db = buildCoreDb({
    ctmColumn: false,
    ctmSessions: ['ctm-root-1'],
    agentSessions: [
      // Only the second arm (agent_session_id = @ctm with a ctm_sessions row) can match here.
      { session_id: 'ctm-root-1', provider: 'codex' },
      { session_id: 'prov-other', provider: 'claude' },
    ],
  });
  const { scope, sql } = runScopeCapturingSql(db, 'ctm-root-1');
  assert.deepEqual(scope.provider_sessions.map((row) => row.session_id), ['ctm-root-1']);
  assertNoFullScanOfA(planLines(db, sql, { ctm: 'ctm-root-1' }));
  db.close();
});

test('a core db with no ctm_sessions table keeps only the ctm_session_id arm', () => {
  const db = buildCoreDb({
    ctmSessionsTable: false,
    agentSessions: [
      { session_id: 'prov-a', provider: 'claude', ctm_session_id: 'ctm-root-1' },
      { session_id: 'prov-b', provider: 'claude', ctm_session_id: 'ctm-other' },
    ],
  });
  // The per-column guard this change owns: with no ctm_sessions table only the first arm is emitted
  // and the second arm's `ctm_sessions` reference never appears.
  assert.equal(_scopeOwnerSql(db),
    'a.agent_session_id IN (SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = @ctm)');
  // And the provider statement resolveScope builds references no ctm_sessions at all.
  const captured = [];
  const original = db.prepare.bind(db);
  db.prepare = (sql) => { captured.push(sql); return original(sql); };
  try {
    resolveScope(db, 'ctm-root-1');
  } catch {
    /* expected: pre-existing single-argument COALESCE in this schema's SELECT list; the owner
       predicate this change owns is captured before that statement is compiled */
  } finally {
    db.prepare = original;
  }
  const sql = captured.find((text) => text.includes('@ctm'));
  assert.ok(sql, 'the provider statement was built');
  assert.ok(!/ctm_sessions/.test(sql), `no ctm_sessions reference without the table:\n${sql}`);
  db.close();
});

// ---------------------------------------------------------------------------
// (d) Scale: 5,000 filler rows plus a 150-worker tree. The claim is pinned by the query PLAN, not
// by a wall-clock bound (which the test-timing ratchet counts and which is flaky on a loaded host).
// ---------------------------------------------------------------------------

test('a 150-worker tree over 5,000 filler rows walks without full-scanning agent_sessions', () => {
  const agentSessions = [{ session_id: 'prov-root', provider: 'claude', ctm_session_id: 'ctm-root-1' }];
  for (let i = 0; i < 5000; i += 1) {
    agentSessions.push({ session_id: `filler-${i}`, provider: 'claude', ctm_session_id: `ctm-filler-${i}` });
  }
  const workerSessions = [];
  for (let i = 0; i < 150; i += 1) {
    workerSessions.push({ ctm_session_id: `ctm-w-${i}`, parent_ctm_session_id: 'ctm-root-1' });
    agentSessions.push({ session_id: `prov-w-${i}`, provider: 'claude', ctm_session_id: `ctm-w-${i}` });
  }
  const db = buildCoreDb({ ctmSessions: ['ctm-root-1'], agentSessions, workerSessions });

  const { scope, sql } = runScopeCapturingSql(db, 'ctm-root-1');
  assert.equal(scope.provider_sessions.length, 151); // root + 150 workers
  assertNoFullScanOfA(planLines(db, sql, { ctm: 'ctm-root-1' }));
  db.close();
});
