'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { classifyCodexThreadOwner, reclaimOptionsFor, OWNER_STATES } = require('../lib/codex-thread-ownership');

function makeDb({ withProviderResumeId = true, withStartupTasks = true } = {}) {
  const db = new Database(':memory:');
  const providerResumeCol = withProviderResumeId ? ', provider_resume_id TEXT' : '';
  db.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT
      ${providerResumeCol}
    )
  `);
  if (withStartupTasks) {
    db.exec('CREATE TABLE startup_tasks (ctm_session_id TEXT PRIMARY KEY)');
  }
  return db;
}

function insertAgentRow(db, { agentSessionId, ctmSessionId, providerResumeId, hasProviderResumeCol }) {
  if (hasProviderResumeCol) {
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id) VALUES (?, ?, ?, ?)')
      .run(agentSessionId, ctmSessionId, 'codex', providerResumeId || '');
  } else {
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
      .run(agentSessionId, ctmSessionId, 'codex');
  }
}

test('OWNER_STATES lists the four classification states', () => {
  assert.deepStrictEqual(OWNER_STATES, ['unowned', 'owned_by_requester', 'self_linked', 'owned_by_other']);
});

test('empty agentSessionId is unowned/no-row without touching the db', () => {
  const db = makeDb();
  const result = classifyCodexThreadOwner(db, { agentSessionId: '', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(result, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  db.close();
});

test('missing agent_sessions table is unowned/no-row', () => {
  const db = new Database(':memory:');
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(result, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  db.close();
});

test('no matching row is unowned/no-row', () => {
  const db = makeDb();
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(result, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  db.close();
});

test('owner is the requesting tab -> owned_by_requester/same-tab', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'T1', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(result, { state: 'owned_by_requester', ownerCtmSessionId: 'T1', reclaimable: true, reason: 'same-tab' });
  db.close();
});

test('self-linked row with no startup task and not live -> self_linked/self-link-no-tab, reclaimable', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'A1', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T2', liveCtmSessionIds: [] });
  assert.deepStrictEqual(result, { state: 'self_linked', ownerCtmSessionId: 'A1', reclaimable: true, reason: 'self-link-no-tab' });
  assert.deepStrictEqual(reclaimOptionsFor(result), { allowReclaim: true });
  db.close();
});

test('self-linked row with a startup_tasks row for the owner -> owned_by_other/self-link-has-startup-task', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'A1', hasProviderResumeCol: true });
  db.prepare('INSERT INTO startup_tasks (ctm_session_id) VALUES (?)').run('A1');
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T2', liveCtmSessionIds: [] });
  assert.deepStrictEqual(result, { state: 'owned_by_other', ownerCtmSessionId: 'A1', reclaimable: false, reason: 'self-link-has-startup-task' });
  assert.strictEqual(reclaimOptionsFor(result), undefined);
  db.close();
});

test('self-linked row that is itself a live CTM session -> owned_by_other/self-link-is-live-tab', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'A1', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T2', liveCtmSessionIds: ['A1'] });
  assert.deepStrictEqual(result, { state: 'owned_by_other', ownerCtmSessionId: 'A1', reclaimable: false, reason: 'self-link-is-live-tab' });
  db.close();
});

test('self-linked row with no startup_tasks table at all -> treated as no startup task, reclaimable', () => {
  const db = makeDb({ withStartupTasks: false });
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'A1', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T2', liveCtmSessionIds: [] });
  assert.deepStrictEqual(result, { state: 'self_linked', ownerCtmSessionId: 'A1', reclaimable: true, reason: 'self-link-no-tab' });
  db.close();
});

test('foreign owner (not self-linked, not requester) -> owned_by_other/foreign-owner', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'T2', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1', liveCtmSessionIds: ['T2'] });
  assert.deepStrictEqual(result, { state: 'owned_by_other', ownerCtmSessionId: 'T2', reclaimable: false, reason: 'foreign-owner' });
  assert.strictEqual(reclaimOptionsFor(result), undefined);
  db.close();
});

test('schema without provider_resume_id falls back to the simple agent_session_id query', () => {
  const db = makeDb({ withProviderResumeId: false });
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'T2', hasProviderResumeCol: false });
  const result = classifyCodexThreadOwner(db, {
    agentSessionId: 'A1', providerResumeId: 'R1', requestingCtmSessionId: 'T1', liveCtmSessionIds: [],
  });
  assert.deepStrictEqual(result, { state: 'owned_by_other', ownerCtmSessionId: 'T2', reclaimable: false, reason: 'foreign-owner' });
  db.close();
});

test('provider_resume_id alias match: owner keyed by provider_resume_id, agent_session_id differs -> self-link via alias', () => {
  const db = makeDb();
  // A row whose agent_session_id != our canonical id, but whose provider_resume_id
  // matches the thread id we were asked about, and whose ctm_session_id equals
  // OUR agentSessionId (the alias case: the rollout's canonical id itself is the
  // self-linked owner via the provider_resume_id column).
  insertAgentRow(db, { agentSessionId: 'ALIAS1', ctmSessionId: 'A1', providerResumeId: 'R1', hasProviderResumeCol: true });
  const result = classifyCodexThreadOwner(db, {
    agentSessionId: 'A1', providerResumeId: 'R1', requestingCtmSessionId: 'T2', liveCtmSessionIds: [],
  });
  assert.deepStrictEqual(result, { state: 'self_linked', ownerCtmSessionId: 'A1', reclaimable: true, reason: 'self-link-no-tab' });
  db.close();
});

test('onError is invoked and lookup fails open to unowned when the owner query throws', () => {
  // A fake db handle: schema probes (sqlite_master / PRAGMA table_info) succeed
  // so classification reaches the real owner SELECT, which throws. The module
  // must report via onError and fail OPEN (unowned), never block a real tab.
  const fakeDb = {
    prepare(sql) {
      if (/sqlite_master/.test(sql)) return { get: () => ({ 1: 1 }) };
      if (/PRAGMA table_info/.test(sql)) return { all: () => [{ name: 'provider_resume_id' }] };
      return { get: () => { throw new Error('disk I/O error'); } };
    },
  };
  let captured = null;
  const result = classifyCodexThreadOwner(fakeDb, {
    agentSessionId: 'A1', requestingCtmSessionId: 'T1', onError: (err) => { captured = err; },
  });
  assert.deepStrictEqual(result, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  assert.ok(captured instanceof Error);
  assert.match(captured.message, /disk I\/O error/);
});

// The three schema probes (agent_sessions table,
// provider_resume_id column, startup_tasks table) must be memoized per db handle -- a second
// classifyCodexThreadOwner() call against the SAME handle must not re-issue any
// sqlite_master / PRAGMA table_info prepare.
test('schema probes are memoized per db handle: a second call issues no PRAGMA/sqlite_master prepare', () => {
  const db = makeDb();
  insertAgentRow(db, { agentSessionId: 'A1', ctmSessionId: 'T1', hasProviderResumeCol: true });
  const realPrepare = db.prepare.bind(db);
  const schemaProbeSqls = [];
  db.prepare = (sql) => {
    if (/sqlite_master/.test(sql) || /PRAGMA table_info/.test(sql)) schemaProbeSqls.push(sql);
    return realPrepare(sql);
  };

  const first = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(first, { state: 'owned_by_requester', ownerCtmSessionId: 'T1', reclaimable: true, reason: 'same-tab' });
  assert.ok(schemaProbeSqls.length > 0, 'the first call must probe the schema at least once');

  schemaProbeSqls.length = 0;
  const second = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(second, { state: 'owned_by_requester', ownerCtmSessionId: 'T1', reclaimable: true, reason: 'same-tab' });
  assert.deepStrictEqual(schemaProbeSqls, [], 'the second call on the same handle must not re-probe the schema');

  db.close();
});

test('a db handle without agent_sessions/startup_tasks still classifies unowned, memoized across calls', () => {
  const db = new Database(':memory:');
  const realPrepare = db.prepare.bind(db);
  const schemaProbeSqls = [];
  db.prepare = (sql) => {
    if (/sqlite_master/.test(sql) || /PRAGMA table_info/.test(sql)) schemaProbeSqls.push(sql);
    return realPrepare(sql);
  };

  const first = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(first, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  const firstProbeCount = schemaProbeSqls.length;
  assert.ok(firstProbeCount > 0);

  schemaProbeSqls.length = 0;
  const second = classifyCodexThreadOwner(db, { agentSessionId: 'A1', requestingCtmSessionId: 'T1' });
  assert.deepStrictEqual(second, { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' });
  assert.deepStrictEqual(schemaProbeSqls, [], 'a schema-less handle must also memoize its (negative) probe result');

  db.close();
});
