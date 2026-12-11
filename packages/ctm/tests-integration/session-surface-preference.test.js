'use strict';

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');
const { migrateToV48 } = require('../lib/migrations/v48-delegate-pref-mirror');
const { migrateToV49 } = require('../lib/migrations/v49-coding-model-transitions');
const { migrateToV50 } = require('../lib/migrations/v50-subagent-launch-effort');
const { CLAUDE_ALIASES } = require('../lib/claude-model-selection-vocabulary');
// The store may pin the literal `default` only because the ONE
// replay-side spelling validator admits it — asserted where the pin row is asserted.
const { isValidOverrideModel } = require('../lib/launch-model-override');
// The producer's control-adapter id is version-free and owned by the qualification table; the
// 'REAL producer shape' fixture below must use the same id the runtime writes.
const { CODEX_CONTROL_ADAPTER } = require('../lib/codex-harness-qualification');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-surface-'));
let db;

before(() => {
  process.env.CTM_DEV_ALLOW_NON_TMP_DB = '1';
  db = require('../db');
  tempDb.cloneDb(root, { name: "task-manager.db", dbModule: db });
});

after(() => {
  db.closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

function makeMigrationFixture() {
  const fixture = new Database(':memory:');
  fixture.pragma('foreign_keys = ON');
  fixture.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE session_lead_route (
      ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      agent TEXT NOT NULL, route_id TEXT NOT NULL, model TEXT NOT NULL, display TEXT NOT NULL DEFAULT '',
      context_window INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
    );
    CREATE TABLE session_lead_token (
      ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL, model TEXT NOT NULL,
      token TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO ctm_sessions(id) VALUES ('migration-session');
  `);
  let version = 47;
  const stamped = [];
  const deps = {
    getDb: () => fixture,
    setSchemaVersion(next) { version = next; stamped.push(next); },
    log: { log() {} },
  };
  return { db: fixture, deps, get version() { return version; }, stamped, close() { fixture.close(); } };
}

function insertTransitionFixtureRow(d, id = 'migration-transition') {
  d.prepare(`INSERT INTO coding_model_transitions
    (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_id,source_recipe_json,
     target_recipe_id,target_recipe_json,request_json,profile_fingerprint,state,checkpoint,completed_turn_id,reason,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'migration-session', 0, 1, 2, 'source', '{}', 'target', '{}', '{}', null,
    'queued', null, null, null, 'now', 'now',
  );
}

test('schema v48 to v49 keeps deployed mirrors and source transition data while ensuring both schemas', () => {
  const fx = makeMigrationFixture();
  try {
    migrateToV48(fx.deps);
    assert.equal(fx.version, 48);
    fx.db.prepare(`INSERT INTO delegate_pref_mirror
      (scope_key,agent,lane,model,mirrored_at) VALUES ('session:migration-session','claude','native','saved-model','now')`).run();
    fx.db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id,agent,kind,model,launched_at) VALUES ('migration-session','claude','native','saved-model','now')`).run();

    migrateToV49(fx.deps);
    assert.equal(fx.version, 49);
    assert.deepEqual(
      fx.db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().map((row) => row.name),
      ['ctm_session_id', 'agent', 'kind', 'model', 'source', 'origin', 'reason', 'route_id', 'launched_at', 'process_generation', 'harness', 'provider_thread_id'],
    );
    const preserved = fx.db.prepare("SELECT scope_key,model FROM delegate_pref_mirror WHERE scope_key='session:migration-session'").get();
    assert.deepEqual(preserved, { scope_key: 'session:migration-session', model: 'saved-model' });
    assert.deepEqual(fx.db.prepare("SELECT process_generation,harness,provider_thread_id FROM session_subagent_pick_launch WHERE ctm_session_id='migration-session'").get(), {
      process_generation: null, harness: null, provider_thread_id: null,
    }, 'legacy launch rows remain present but unqualified');

    insertTransitionFixtureRow(fx.db);
    migrateToV49(fx.deps);
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM coding_model_transitions').get().n, 1, 'v49 replay preserves transition rows');
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM delegate_pref_mirror').get().n, 1, 'v49 replay preserves mirror rows');
  } finally { fx.close(); }
});

test('schema v49 repairs a source-v48 transition database missing deployed mirror tables without losing transition rows', () => {
  const fx = makeMigrationFixture();
  try {
    migrateToV49(fx.deps);
    insertTransitionFixtureRow(fx.db, 'source-v48-transition');
    fx.db.exec('DROP TABLE session_subagent_pick_launch; DROP TABLE delegate_pref_mirror;');
    fx.stamped.length = 0;
    migrateToV49(fx.deps);
    assert.equal(fx.version, 49);
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM coding_model_transitions WHERE transition_id=?').get('source-v48-transition').n, 1);
    assert.ok(fx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegate_pref_mirror'").get());
    assert.ok(fx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_subagent_pick_launch'").get());
    assert.deepEqual(fx.stamped, [49]);
  } finally { fx.close(); }
});

test('schema v49 refuses a malformed partial mirror schema without stamping the version', () => {
  const fx = makeMigrationFixture();
  try {
    fx.db.exec('CREATE TABLE delegate_pref_mirror (scope_key TEXT PRIMARY KEY);');
    assert.throws(() => migrateToV49(fx.deps), /schema is incomplete/);
    assert.equal(fx.version, 47);
    assert.deepEqual(fx.stamped, []);
  } finally { fx.close(); }
});

// v50 adds ONE nullable
// effort column to the shipped launch row. Old rows stay NULL (unknown) -- never converted to the
// separate '' "known no-role-override" claim -- and a replay over an already-v50 table is a no-op.
test('schema v49 to v50 adds a nullable native launch effort, keeps old rows unknown, and is replay safe', () => {
  const fx = makeMigrationFixture();
  try {
    migrateToV48(fx.deps);
    migrateToV49(fx.deps);
    assert.equal(fx.version, 49);
    // A pre-v50 launch row (v49's column set, no effort column yet).
    fx.db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at,
       process_generation, harness, provider_thread_id)
      VALUES ('migration-session','codex','native','gpt-6-luna','session','memda','','','2026-10-01T00:00:00.000Z',4,'codex-cli','thread-1')`).run();

    migrateToV50(fx.deps);
    assert.equal(fx.version, 50);
    assert.deepEqual(
      fx.db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().map((row) => row.name),
      ['ctm_session_id', 'agent', 'kind', 'model', 'source', 'origin', 'reason', 'route_id', 'launched_at',
        'process_generation', 'harness', 'provider_thread_id', 'effort'],
      'effort is the LAST column and nothing shipped before it moved',
    );
    const column = fx.db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().find((row) => row.name === 'effort');
    assert.deepEqual({ type: column.type, notnull: column.notnull, dflt_value: column.dflt_value },
      { type: 'TEXT', notnull: 0, dflt_value: null }, 'nullable TEXT with no default-based backfill');
    const preserved = fx.db.prepare("SELECT kind, model, process_generation, effort FROM session_subagent_pick_launch WHERE ctm_session_id='migration-session'").get();
    assert.deepEqual(preserved, { kind: 'native', model: 'gpt-6-luna', process_generation: 4, effort: null },
      "the pre-v50 row is preserved and its effort stays UNKNOWN, never coerced to ''");
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get().n, 1);

    // Replay: an already-v50 table is not re-altered, re-validated or re-versioned twice.
    fx.stamped.length = 0;
    migrateToV50(fx.deps);
    assert.equal(fx.version, 50);
    assert.deepEqual(fx.stamped, [50]);
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get().n, 1);
    // v49's own tables are untouched by v50.
    assert.ok(fx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coding_model_transitions'").get());
    assert.equal(fx.db.prepare('PRAGMA table_info(coding_model_transitions)').all().length, 17);
  } finally { fx.close(); }
});

test('schema v50 refuses a malformed or defaulted effort column without stamping the version', () => {
  const notNull = makeMigrationFixture();
  try {
    migrateToV48(notNull.deps);
    migrateToV49(notNull.deps);
    notNull.db.exec("ALTER TABLE session_subagent_pick_launch ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
    notNull.stamped.length = 0;
    assert.throws(() => migrateToV50(notNull.deps), /effort column is incompatible/);
    assert.equal(notNull.version, 49);
    assert.deepEqual(notNull.stamped, []);
  } finally { notNull.close(); }

  const defaulted = makeMigrationFixture();
  try {
    migrateToV48(defaulted.deps);
    migrateToV49(defaulted.deps);
    defaulted.db.exec("ALTER TABLE session_subagent_pick_launch ADD COLUMN effort TEXT DEFAULT ''");
    defaulted.stamped.length = 0;
    assert.throws(() => migrateToV50(defaulted.deps), /effort column is incompatible/);
    assert.equal(defaulted.version, 49);
    assert.deepEqual(defaulted.stamped, []);
  } finally { defaulted.close(); }

  const missingTable = makeMigrationFixture();
  try {
    missingTable.db.exec('DROP TABLE IF EXISTS session_subagent_pick_launch');
    migrateToV48(missingTable.deps);
    // v48's ensure recreates the launch table without the v50 column; v50 then adds it.
    migrateToV50(missingTable.deps);
    assert.equal(missingTable.version, 50);
    assert.ok(missingTable.db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().some((row) => row.name === 'effort'));
  } finally { missingTable.close(); }
});

test('schema v16 persists an independent per-session surface preference', () => {
  assert.ok(db.getSchemaVersion() >= 16);
  // session_surface_preferences is core-domain — route through dbFor().
  const columns = db.dbFor('session_surface_preferences').prepare('PRAGMA table_info(session_surface_preferences)').all().map((row) => row.name);
  assert.deepEqual(columns, [
    'ctm_session_id', 'agent_type', 'surface', 'source', 'created_at', 'updated_at',
  ]);

  const saved = db.upsertSessionSurfacePreference({
    ctmSessionId: 'surface-session-1', agentType: 'codex', surface: 'conv', source: 'user',
  });
  assert.equal(saved.surface, 'conv');
  assert.equal(saved.agentType, 'codex');
  assert.equal(db.getSessionSurfacePreference('surface-session-1').surface, 'conv');

  db.upsertSessionSurfacePreference({
    ctmSessionId: 'surface-session-1', agentType: 'codex', surface: 'web', source: 'user',
  });
  assert.equal(db.getSessionSurfacePreference('surface-session-1').surface, 'web');
  assert.equal(db.clearSessionSurfacePreference('surface-session-1'), 1);
  assert.equal(db.getSessionSurfacePreference('surface-session-1'), null);
});

test('surface persistence rejects unknown surfaces', () => {
  assert.throws(
    () => db.upsertSessionSurfacePreference({ ctmSessionId: 'surface-session-2', surface: 'activity' }),
    /surface must be one of web, conv, cli/
  );
});

// Lead effort (migration v40): one row per session, removed with the session.
test('schema v40: session_lead_effort stores one effort per session, replaces it, deletes it, and cascades with the session', () => {
  assert.ok(db.getSchemaVersion() >= 40);
  const columns = db.dbFor('session_lead_effort').prepare('PRAGMA table_info(session_lead_effort)').all().map((row) => row.name);
  assert.deepEqual(columns, ['ctm_session_id', 'agent', 'effort', 'updated_at']);

  const id = 'effort-session-0000-0000-0000-000000000001';
  db.createSessionWithStartupTask({
    sessionId: id, label: 'Effort', cmd: 'claude', args: ['--resume', 'agent-effort-1'], cwd: '/tmp/effort', model_id: null,
    sessionData: { agentSessionId: 'agent-effort-1', provider: 'claude', cwd: '/tmp/effort', title: 'Effort', projectPath: '/tmp/effort' },
  });
  assert.equal(db.getSessionLeadEffort(id), null);
  db.setSessionLeadEffort(id, 'claude', 'high');
  assert.deepEqual({ ...db.getSessionLeadEffort(id), updatedAt: 'x' }, { ctmSessionId: id, agent: 'claude', effort: 'high', updatedAt: 'x' });
  db.setSessionLeadEffort(id, 'claude', 'low');
  assert.equal(db.getSessionLeadEffort(id).effort, 'low');
  assert.equal(db.dbFor('session_lead_effort').prepare('SELECT COUNT(*) AS n FROM session_lead_effort').get().n, 1);
  assert.equal(db.deleteSessionLeadEffort(id), 1);
  assert.equal(db.getSessionLeadEffort(id), null);
  assert.equal(db.setSessionLeadEffort(id, 'claude', ''), 0, 'an empty effort is never stored');

  db.setSessionLeadEffort(id, 'claude', 'max');
  db.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);
  assert.equal(db.getSessionLeadEffort(id), null, 'ON DELETE CASCADE removes the row with the session');
});

// Lead route (migration v45): one gateway route per session, removed with
// the session, and re-applied on every launch (with a fresh token) by the launch path.
test('schema v45: session_lead_route stores one route per session, replaces it, deletes it, and cascades with the session', () => {
  assert.ok(db.getSchemaVersion() >= 45);
  const columns = db.dbFor('session_lead_route').prepare('PRAGMA table_info(session_lead_route)').all().map((row) => row.name);
  assert.deepEqual(columns, ['ctm_session_id', 'agent', 'route_id', 'model', 'display', 'context_window', 'updated_at', 'profile_fingerprint', 'facts_revision', 'process_generation', 'transition_id']);

  const id = 'route-session-0000-0000-0000-000000000001';
  db.createSessionWithStartupTask({
    sessionId: id, label: 'Route', cmd: 'claude', args: ['--resume', 'agent-route-1'], cwd: '/tmp/route', model_id: null,
    sessionData: { agentSessionId: 'agent-route-1', provider: 'claude', cwd: '/tmp/route', title: 'Route', projectPath: '/tmp/route' },
  });
  assert.equal(db.getSessionLeadRoute(id), null);
  db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: 'portkey-openai', model: 'gpt-5-codex', display: 'GPT-5 Codex @ Portkey', contextWindow: 1000000 });
  assert.deepEqual({ ...db.getSessionLeadRoute(id), updated_at: 'x' }, {
    ctm_session_id: id, agent: 'claude', route_id: 'portkey-openai', model: 'gpt-5-codex', display: 'GPT-5 Codex @ Portkey', context_window: 1000000, updated_at: 'x',
    profile_fingerprint: null, facts_revision: null, process_generation: null, transition_id: null,
  });
  db.setSessionLeadRoute({ ctmSessionId: id, agent: 'codex', routeId: 'bedrock-kimi', model: 'kimi-k3', display: 'Kimi K3 @ Bedrock' });
  assert.equal(db.getSessionLeadRoute(id).route_id, 'bedrock-kimi');
  assert.equal(db.getSessionLeadRoute(id).agent, 'codex');
  assert.equal(db.getSessionLeadRoute(id).context_window, null, 'an omitted context window stores NULL');
  assert.throws(
    () => db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: 'portkey-openai', model: 'gpt-5-codex', contextWindow: 0 }),
    /contextWindow must be a positive integer/,
  );
  assert.equal(db.dbFor('session_lead_route').prepare('SELECT COUNT(*) AS n FROM session_lead_route').get().n, 1);
  assert.equal(db.deleteSessionLeadRoute(id), 1);
  assert.equal(db.getSessionLeadRoute(id), null);

  // The migration's CHECK rejects an agent CTM never routes, and the store never stores an
  // empty route_id.
  assert.throws(
    () => db.dbFor('session_lead_route').prepare(
      'INSERT INTO session_lead_route (ctm_session_id, agent, route_id, model, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, 'gemini', 'r', 'm', 'now'),
    /CHECK constraint/,
  );
  assert.throws(
    () => db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: '', model: 'm' }),
    /routeId is required/,
  );

  db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: 'native', model: 'opus' });
  db.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);
  assert.equal(db.getSessionLeadRoute(id), null, 'ON DELETE CASCADE removes the row with the session');
});

// Lead token (migration v46): one live ctml_ token per session, so a CTM
// restart that adopts a surviving PTY host can re-register it; removed with the session.
test('schema v46: session_lead_token round-trips one token per session, replaces it, deletes it, and cascades with the session', () => {
  assert.ok(db.getSchemaVersion() >= 46);
  const columns = db.dbFor('session_lead_token').prepare('PRAGMA table_info(session_lead_token)').all().map((row) => row.name);
  assert.deepEqual(columns, ['ctm_session_id', 'agent', 'route_id', 'alias', 'model', 'token', 'created_at', 'profile_fingerprint', 'facts_revision', 'process_generation', 'transition_id', 'bindings_json', 'provider_thread_id', 'native_transport', 'native_cert_fingerprint', 'native_settings_ref']);

  const id = 'token-session-0000-0000-0000-000000000001';
  db.createSessionWithStartupTask({
    sessionId: id, label: 'Token', cmd: 'claude', args: ['--resume', 'agent-token-1'], cwd: '/tmp/token', model_id: null,
    sessionData: { agentSessionId: 'agent-token-1', provider: 'claude', cwd: '/tmp/token', title: 'Token', projectPath: '/tmp/token' },
  });
  assert.equal(db.getSessionLeadToken(id), null);
  const tokenA = 'ctml_' + 'a'.repeat(32);
  db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'portkey-openai', alias: 'portkey-openai', model: 'gpt-5-codex', token: tokenA });
  assert.deepEqual({ ...db.getSessionLeadToken(id), created_at: 'x' }, {
    ctm_session_id: id, agent: 'claude', route_id: 'portkey-openai', alias: 'portkey-openai', model: 'gpt-5-codex', token: tokenA, created_at: 'x',
    profile_fingerprint: null, facts_revision: null, process_generation: null, transition_id: null, bindings: [], provider_thread_id: null,
    native_transport: 'legacy-bearer', native_cert_fingerprint: null, native_settings_ref: null,
  });
  // A relaunch replaces the stored token in place (still one row).
  const tokenB = 'ctml_' + 'b'.repeat(32);
  db.setSessionLeadToken({ ctmSessionId: id, agent: 'codex', routeId: 'bedrock-kimi', alias: 'bedrock-kimi', model: 'kimi-k3', token: tokenB });
  assert.equal(db.getSessionLeadToken(id).token, tokenB);
  assert.equal(db.getSessionLeadToken(id).agent, 'codex');
  assert.equal(db.dbFor('session_lead_token').prepare('SELECT COUNT(*) AS n FROM session_lead_token').get().n, 1);
  assert.equal(db.deleteSessionLeadToken(id), 1);
  assert.equal(db.getSessionLeadToken(id), null);

  // The store never stores an empty alias, and the DDL CHECK rejects a non-ctml_ token.
  assert.throws(
    () => db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: '', model: 'm', token: tokenA }),
    /alias is required/,
  );
  assert.throws(
    () => db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: 'r', model: 'm', token: 'nope' }),
    /token must match/,
  );
  assert.throws(
    () => db.dbFor('session_lead_token').prepare(
      'INSERT INTO session_lead_token (ctm_session_id, agent, route_id, alias, model, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, 'claude', 'r', 'r', 'm', 'notactml', 'now'),
    /CHECK constraint/,
  );

  db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: 'r', model: 'm', token: tokenA });
  db.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);
  assert.equal(db.getSessionLeadToken(id), null, 'ON DELETE CASCADE removes the row with the session');
});

test('schema v49: transition commit atomically promotes the staged generation and active route', () => {
  assert.ok(db.getSchemaVersion() >= 49);
  const id = 'transition-session-0000-0000-0000-000000000001';
  db.createSessionWithStartupTask({
    sessionId: id, label: 'Transition', cmd: 'claude', args: ['--resume', 'agent-transition-1'], cwd: '/tmp/transition', model_id: null,
    sessionData: { agentSessionId: 'agent-transition-1', provider: 'claude', cwd: '/tmp/transition', title: 'Transition', projectPath: '/tmp/transition' },
  });
  const profileFingerprint = 'a'.repeat(64);
  const factsRevision = 'b'.repeat(64);
  const deployment = {
    version: 1, providerId: 'r2', routeId: 'r2', wireModelId: 'target-model', identityId: 'target-model', factsRevision,
    protocol: 'anthropic-messages', contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536,
    limitsSource: 'vendor', sourceKey: 'test-deployment', observedAt: '2026-10-13T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: true, reasoningLevels: [],
  };
  db.saveCodingModelProfile({ fingerprint: profileFingerprint, harness: 'claude-code', cliVersion: 'test', adapterVersion: 'test', deployment, evidenceReceipt: 'fixture-receipt' });
  assert.equal(db.saveCodingModelProfile({ fingerprint: profileFingerprint, harness: 'claude-code', cliVersion: 'test', adapterVersion: 'test', deployment: { ...deployment, observedAt: '2026-10-14T00:00:00.000Z' }, evidenceReceipt: 'fixture-receipt' }), profileFingerprint, 'an observation-time refresh keeps the same semantic fingerprint');
  assert.throws(() => db.saveCodingModelProfile({ fingerprint: profileFingerprint, harness: 'claude-code', cliVersion: 'test', adapterVersion: 'test', deployment: { ...deployment, contextTokens: 900000 }, evidenceReceipt: 'fixture-receipt' }), /conflicts/);
  const activeToken = `ctml_${'1'.repeat(32)}`;
  const stagedToken = `ctml_${'2'.repeat(32)}`;
  db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r1', alias: 'r1', model: 'source-model', token: activeToken });
  db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: 'r1', model: 'source-model', display: 'Source' });
  const transitionId = 'transition-v48-1';
  assert.throws(() => db.beginCodingModelTransition({
    transitionId: 'transition-v48-bad-recipe', ctmSessionId: id, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: 'bad-source', sourceRecipe: { id: 'bad-source', sessionId: id, providerThreadId: 'source-thread', processGeneration: 1, prompt: 'never journal this' },
    targetRecipeId: 'bad-target', targetRecipe: { id: 'bad-target', sessionId: id, providerThreadId: 'target-thread', processGeneration: 2 },
  }), /unapproved field/);
  db.beginCodingModelTransition({
    transitionId, ctmSessionId: id, sourceGeneration: 1, targetGeneration: 2, sourceRecipeId: 'recipe-source',
    sourceRecipe: { id: 'recipe-source', sessionId: id, providerThreadId: 'agent-transition-1', harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: 'r1', wireModelId: 'source-model', sourceEnvironmentReference: 'captured-empty' },
    targetRecipeId: 'recipe-target', targetRecipe: { id: 'recipe-target', sessionId: id, providerThreadId: 'target-thread', harness: 'claude-code', processGeneration: 2, profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision }, profileFingerprint,
    request: { modelId: 'target-model', effort: 'high', scope: 'session', effortOnly: false },
  });
  assert.equal(db.getActiveCodingModelTransitionForSession(id).transition_id, transitionId,
    'restart reconciliation can discover an active transition from the CTM session without a host receipt id');
  assert.equal(db.getCodingModelTransition(transitionId).source_recipe.sourceEnvironmentReference, 'captured-empty',
    'the source environment availability marker survives without storing environment values');
  assert.deepEqual(db.getCodingModelTransition(transitionId).request,
    { modelId: 'target-model', effort: 'high', scope: 'session', effortOnly: false },
    'requested scope and effort survive restart in bounded journal metadata');
  assert.equal(db.advanceCodingModelTransition({ transitionId, expectedRevision: 0, expectedGeneration: 1, state: 'preparing' }).changed, true);
  assert.equal(db.advanceCodingModelTransition({ transitionId, expectedRevision: 1, expectedGeneration: 1, state: 'verified' }).changed, true);
  const bindings = [{ alias: 'r2', wireModelId: 'target-model', harness: 'claude-code', metadataRevision: factsRevision }];
  db.stageSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r2', alias: 'r2', model: 'target-model', token: stagedToken, generation: 2, transitionId, expectedRevision: 2, sourceGeneration: 1, profileFingerprint, factsRevision, bindings, providerThreadId: 'target-thread' });
  assert.equal(db.getSessionLeadToken(id).token, activeToken, 'preparing the target leaves active token ownership intact');
  assert.equal(db.advanceCodingModelTransition({ transitionId, expectedRevision: 2, expectedGeneration: 1, state: 'handing_off' }).changed, true);
  const staleFork = db.recordCodingModelTransitionFork({ transitionId, expectedRevision: 3, sourceGeneration: 1, targetGeneration: 2,
    receipt: { sourceCheckpointId: 'checkpoint-1', sourceProviderThreadId: 'wrong-source', targetProviderThreadId: 'target-thread-2', sourceGeneration: 1, targetGeneration: 2, profileFingerprint, receiptReference: 'host-fork-receipt-1' } });
  assert.equal(staleFork.changed, false);
  assert.equal(db.getCodingModelTransition(transitionId).source_recipe.providerThreadId, 'agent-transition-1', 'a rejected fork receipt never mutates source ownership');
  db.dbFor('session_lead_token_staging').prepare('DELETE FROM session_lead_token_staging WHERE ctm_session_id=?').run(id);
  assert.throws(() => db.recordCodingModelTransitionFork({ transitionId, expectedRevision: 3, sourceGeneration: 1, targetGeneration: 2,
    receipt: { sourceCheckpointId: 'checkpoint-1', sourceProviderThreadId: 'agent-transition-1', targetProviderThreadId: 'target-thread-2', sourceGeneration: 1, targetGeneration: 2, profileFingerprint, receiptReference: 'host-fork-receipt-1' }, requireStagedToken: false }), /missing staged token/);
  assert.equal(db.getCodingModelTransition(transitionId).revision, 3, 'failed retarget rolls back journal revision');
  assert.equal(db.getCodingModelTransition(transitionId).target_recipe.providerThreadId, 'target-thread', 'failed retarget does not mutate target without its token');
  assert.equal(db.stageSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r2', alias: 'r2', model: 'target-model', token: stagedToken, generation: 2, transitionId, expectedRevision: 3, sourceGeneration: 1, profileFingerprint, factsRevision, bindings, providerThreadId: 'target-thread' }), 1);
  const fork = db.recordCodingModelTransitionFork({ transitionId, expectedRevision: 3, sourceGeneration: 1, targetGeneration: 2,
    receipt: { sourceCheckpointId: 'checkpoint-1', sourceProviderThreadId: 'agent-transition-1', targetProviderThreadId: 'target-thread-2', sourceGeneration: 1, targetGeneration: 2, profileFingerprint, receiptReference: 'host-fork-receipt-1' }, requireStagedToken: true });
  assert.equal(fork.changed, true);
  const { authorizeLiveTargetRestore, classifyBootTransitionOwner, projectDeferredRestoreLaunch,
    forwardControllerRestoreClaim } = require('../lib/lead-model-restore-reconciliation');
  const forkedTransition = db.getCodingModelTransition(transitionId);
  assert.equal(classifyBootTransitionOwner({ transition: forkedTransition, actualRecipe: {
    processGeneration: 1, providerThreadId: 'agent-transition-1', routeId: 'r1', wireModelId: 'source-model',
    profileFingerprint: null, factsRevision: null, transitionId: null,
  } }), 'source-owner', 'a restart with the exact source generation/thread is reconciled as source recovery');
  const forkedStaged = db.getCodingModelTransitionStagedToken({ ctmSessionId: id, transitionId, generation: 2 });
  const routeProfile = { fingerprint: profileFingerprint, factsRevision };
  const preparedLeadRoute = { alias: 'r2', model: 'target-model', profile: routeProfile,
    env: { ANTHROPIC_AUTH_TOKEN: stagedToken }, ownership: { token: stagedToken, processGeneration: 2,
      transitionId, staged: true, routeId: 'r2', model: 'target-model', providerThreadId: 'target-thread-2',
      profileFingerprint, factsRevision } };
  const targetLaunchPlan = { generation: 2, agentType: 'claude', args: ['--resume', 'target-thread-2'],
    resume: { sessionId: 'target-thread-2' } };
  const controllerOptions = { source: 'lead-model',
    leadModelTransition: { transitionId, revision: fork.revision, sourceGeneration: 1, targetGeneration: 2 } };
  const normalizedRestoreOptions = { source: 'remote-activate', launchModelOverride: 'target-model',
    preparedLaunchPlan: targetLaunchPlan, launchLeadRoute: { routeId: 'r2', model: 'target-model',
      transitionId, transitionRevision: fork.revision, sourceGeneration: 1, targetGeneration: 2,
      providerThreadId: 'target-thread-2', profileFingerprint, factsRevision, preparedPlan: preparedLeadRoute } };
  const authorizedRestoreOptions = forwardControllerRestoreClaim(normalizedRestoreOptions, controllerOptions);
  assert.equal(Object.keys(authorizedRestoreOptions).includes('leadModelTransition'), false,
    'the private claim is forwarded as a host-owned non-enumerable reference');
  assert.deepEqual(authorizeLiveTargetRestore({ transition: forkedTransition, options: authorizedRestoreOptions,
    launchPlan: targetLaunchPlan, stagedToken: forkedStaged }),
  { authorized: true, ownerKind: 'routed-target' }, 'a real journal row plus its staged token and reserved target plan authorize the server restore path');
  assert.equal(authorizeLiveTargetRestore({ transition: forkedTransition, options: authorizedRestoreOptions,
    launchPlan: targetLaunchPlan, stagedToken: { ...forkedStaged, token: `ctml_${'9'.repeat(32)}` },
  }).authorized, false, 'a guessed/mismatched staged nonce cannot bypass source reconciliation');
  const forgedRestoreOptions = forwardControllerRestoreClaim(normalizedRestoreOptions,
    { source: 'remote-activate', leadModelTransition: controllerOptions.leadModelTransition });
  assert.equal(authorizeLiveTargetRestore({ transition: forkedTransition, options: forgedRestoreOptions,
    launchPlan: targetLaunchPlan, stagedToken: forkedStaged }).authorized, false,
  'a matching descriptor without the trusted controller wrapper cannot bypass source reconciliation');
  const recoveredLaunch = projectDeferredRestoreLaunch({
    task: { model_id: 'target-model', args: ['resume', 'target-thread-2'], cmd: '/tmp/target-codex', cwd: '/tmp/target' },
    sessionLaunchContext: { homeDir: '/tmp/source-home', codexHome: '/tmp/source-codex-home' },
    sessionLaunchOverrides: { HOME: '/tmp/untrusted-stale-home' },
    options: { expectedProviderThreadId: 'agent-transition-1', launchArgsOverride: ['--yolo', 'resume', 'agent-transition-1'],
      launchModelOverride: 'source-model', launchCmdOverride: '/tmp/source-codex', launchCwdOverride: '/tmp/source' },
  });
  assert.deepEqual(recoveredLaunch.task, { model_id: 'source-model',
    args: ['--yolo', 'resume', 'agent-transition-1'], cmd: '/tmp/source-codex', cwd: '/tmp/source' },
  'the real deferred restore projection replaces target startup intent with the captured source recipe');
  assert.deepEqual(recoveredLaunch.env, { HOME: '/tmp/source-home', CODEX_HOME: '/tmp/source-codex-home' },
    'actual source launch context outranks stale per-session environment values');
  assert.equal(db.getCodingModelTransition(transitionId).source_recipe.providerThreadId, 'agent-transition-1');
  assert.equal(db.getCodingModelTransition(transitionId).target_recipe.providerThreadId, 'target-thread-2');
  assert.equal(db.dbFor('session_lead_token_staging').prepare('SELECT provider_thread_id FROM session_lead_token_staging WHERE ctm_session_id=?').get(id).provider_thread_id, 'target-thread-2');
  assert.equal(db.advanceCodingModelTransition({ transitionId, expectedRevision: 4, expectedGeneration: 1, state: 'awaiting_turn' }).changed, true);
  assert.equal(classifyBootTransitionOwner({ transition: db.getCodingModelTransition(transitionId), actualRecipe: {
    processGeneration: 2, providerThreadId: 'target-thread-2', routeId: 'r2', wireModelId: 'target-model',
    profileFingerprint, factsRevision, transitionId,
  } }), 'awaiting-target');

  const failed = {
    transitionId, expectedRevision: 5, expectedGeneration: 1, targetGeneration: 2, targetRecipeId: 'recipe-target',
    profileFingerprint, factsRevision, completedTurnId: 'turn-1', completedThreadId: 'target-thread-2', completedGeneration: 2,
    completedRouteId: 'r2', completedProfileFingerprint: profileFingerprint, promoteStagedToken: true,
    route: { agent: 'invalid', routeId: 'r2', model: 'target-model', factsRevision }, effort: 'high', agent: 'claude',
  };
  assert.throws(() => db.commitCodingModelTransition(failed), /CHECK constraint/);
  assert.equal(db.getCodingModelTransition(transitionId).state, 'awaiting_turn', 'failed owner commit rolls journal state back');
  assert.equal(db.getSessionLeadToken(id).token, activeToken, 'failed owner commit retains the source token');
  assert.equal(db.getSessionLeadToken(id).native_transport, 'legacy-bearer',
    'a routed source owner keeps the legacy lane through a rolled-back commit');
  assert.equal(db.getSessionLeadToken(id).native_cert_fingerprint, null);
  assert.equal(db.getSessionLeadToken(id).native_settings_ref, null, 'and names no reserved settings directory');
  assert.equal(db.getSessionLeadRoute(id).route_id, 'r1', 'failed owner commit retains the source route');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(id).args), ['--resume', 'agent-transition-1'], 'failed owner commit retains the source provider-thread startup pointer');
  assert.equal(db.dbFor('agent_sessions').prepare('SELECT 1 FROM agent_sessions WHERE agent_session_id=?').get('target-thread'), undefined, 'failed owner commit does not publish target agent identity');

  const committed = db.commitCodingModelTransition({ ...failed, promoteStagedToken: false,
    route: { agent: 'claude', routeId: 'r2', model: 'target-model', display: 'Target', contextWindow: 1000000, factsRevision } });
  assert.deepEqual(committed, { committed: true, revision: 6 });
  assert.equal(db.getCodingModelTransition(transitionId).state, 'committed');
  assert.equal(db.getSessionLeadToken(id).token, stagedToken);
  assert.equal(db.getSessionLeadToken(id).process_generation, 2);
  assert.equal(db.getSessionLeadToken(id).native_transport, 'legacy-bearer',
    'a promoted routed-primary owner is on the legacy lane, with no certificate invented for it');
  assert.equal(db.getSessionLeadToken(id).native_cert_fingerprint, null);
  assert.equal(db.getSessionLeadToken(id).native_settings_ref, null, 'and no settings directory is invented for it either');
  assert.equal(db.getSessionLeadRoute(id).route_id, 'r2');
  assert.equal(db.getSessionLeadRoute(id).transition_id, transitionId);
  assert.equal(db.getSessionLeadEffort(id).effort, 'high');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(id).args), ['--resume', 'target-thread-2'], 'confirmed owner commit atomically moves the startup pointer to the target thread');
  assert.deepEqual(db.dbFor('agent_sessions').prepare('SELECT ctm_session_id,provider,provider_resume_id FROM agent_sessions WHERE agent_session_id=?').get('target-thread-2'), { ctm_session_id: id, provider: 'claude', provider_resume_id: 'target-thread-2' });
  assert.equal(classifyBootTransitionOwner({ transition: db.getCodingModelTransition(transitionId), actualRecipe: {
    processGeneration: 2, providerThreadId: 'target-thread-2', routeId: 'r2', wireModelId: 'target-model',
    profileFingerprint, factsRevision, transitionId,
  } }), 'committed-target', 'a committed target is an ordinary live owner on restart, not a candidate to roll back');

  // The SAME atomic
  // rollback + staged promotion, but over a genuinely NATIVE source owner. Its row is the real native
  // tuple (@subagent-pick / anthropic-oauth / memda-worker) with no routed route, and its recipe carries
  // no route or wire model either — so nothing here is a routed row wearing native fields. The promotion
  // target is an ordinary routed deployment, which is exactly the transition that must move the durable
  // transport identity: a failed commit leaves the native tuple, carrier, certificate and public settings
  // locator untouched; a confirmed staged promotion replaces all of them and inherits none.
  const nativeSourceId = 'transition-session-0000-0000-0000-000000000002';
  db.createSessionWithStartupTask({
    sessionId: nativeSourceId, label: 'Native source', cmd: 'claude', args: ['--resume', 'agent-native-source-1'],
    cwd: '/tmp/native-source', model_id: null,
    sessionData: { agentSessionId: 'agent-native-source-1', provider: 'claude', cwd: '/tmp/native-source',
      title: 'Native source', projectPath: '/tmp/native-source' },
  });
  const nativeSourceCertificate = 'd7'.repeat(32);
  const nativeSourceSettingsRef = 'f7'.repeat(16);
  const nativeSourceToken = `ctml_${'6'.repeat(32)}`;
  const nativeSourceStagedToken = `ctml_${'7'.repeat(32)}`;
  db.setSessionLeadToken({ ctmSessionId: nativeSourceId, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: nativeSourceToken, nativeTransport: 'mtls-v1',
    nativeCertFingerprint: nativeSourceCertificate, nativeSettingsRef: nativeSourceSettingsRef,
    processGeneration: 1, providerThreadId: 'agent-native-source-1' });
  const nativeSourceTransitionId = 'transition-v51-native-source';
  db.beginCodingModelTransition({
    transitionId: nativeSourceTransitionId, ctmSessionId: nativeSourceId, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: 'recipe-native-source',
    sourceRecipe: { id: 'recipe-native-source', sessionId: nativeSourceId, providerThreadId: 'agent-native-source-1',
      harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null },
    sourceProfileFingerprint: null,
    targetRecipeId: 'recipe-native-source-target',
    targetRecipe: { id: 'recipe-native-source-target', sessionId: nativeSourceId,
      providerThreadId: 'native-source-target-thread', harness: 'claude-code', processGeneration: 2,
      profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision },
    profileFingerprint,
    request: { modelId: 'target-model', effort: null, scope: 'session', effortOnly: false },
  });
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeSourceTransitionId, expectedRevision: 0,
    expectedGeneration: 1, state: 'preparing' }).changed, true);
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeSourceTransitionId, expectedRevision: 1,
    expectedGeneration: 1, state: 'verified' }).changed, true);
  assert.equal(db.stageSessionLeadToken({ ctmSessionId: nativeSourceId, agent: 'claude', routeId: 'r2', alias: 'r2',
    model: 'target-model', token: nativeSourceStagedToken, generation: 2, transitionId: nativeSourceTransitionId,
    expectedRevision: 2, sourceGeneration: 1, profileFingerprint, factsRevision, bindings,
    providerThreadId: 'native-source-target-thread' }), 1);
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeSourceTransitionId, expectedRevision: 2,
    expectedGeneration: 1, state: 'handing_off' }).changed, true);
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeSourceTransitionId, expectedRevision: 3,
    expectedGeneration: 1, state: 'awaiting_turn' }).changed, true);
  assert.equal(db.getSessionLeadToken(nativeSourceId).token, nativeSourceToken,
    'a native source owner is untouched while its routed target is staged');

  const failedNativeSource = { transitionId: nativeSourceTransitionId, expectedRevision: 4, expectedGeneration: 1,
    targetGeneration: 2, targetRecipeId: 'recipe-native-source-target', profileFingerprint, factsRevision,
    completedTurnId: 'native-source-turn-1', completedThreadId: 'native-source-target-thread', completedGeneration: 2,
    completedRouteId: 'r2', completedProfileFingerprint: profileFingerprint, promoteStagedToken: false,
    route: { agent: 'invalid', routeId: 'r2', model: 'target-model', factsRevision }, effort: null, agent: 'claude' };
  assert.throws(() => db.commitCodingModelTransition(failedNativeSource), /CHECK constraint/);
  assert.equal(db.getCodingModelTransition(nativeSourceTransitionId).state, 'awaiting_turn',
    'failed native-to-routed commit rolls the journal back');
  const preservedNativeSource = db.getSessionLeadToken(nativeSourceId);
  assert.equal(preservedNativeSource.token, nativeSourceToken, 'failed commit retains the native source token');
  assert.equal(preservedNativeSource.route_id, '@subagent-pick');
  assert.equal(preservedNativeSource.alias, 'anthropic-oauth');
  assert.equal(preservedNativeSource.model, 'memda-worker');
  assert.equal(preservedNativeSource.process_generation, 1);
  assert.equal(preservedNativeSource.provider_thread_id, 'agent-native-source-1');
  assert.equal(preservedNativeSource.native_transport, 'mtls-v1', 'failed commit retains the native source carrier');
  assert.equal(preservedNativeSource.native_cert_fingerprint, nativeSourceCertificate,
    'failed commit retains the native source certificate');
  assert.equal(preservedNativeSource.native_settings_ref, nativeSourceSettingsRef,
    'failed commit retains the native source public settings locator');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(nativeSourceId).args),
    ['--resume', 'agent-native-source-1'], 'failed commit retains the native source startup pointer');

  assert.deepEqual(db.commitCodingModelTransition({ ...failedNativeSource,
    route: { agent: 'claude', routeId: 'r2', model: 'target-model', display: 'Target', contextWindow: 1000000, factsRevision } }),
  { committed: true, revision: 5 });
  const promotedNativeSource = db.getSessionLeadToken(nativeSourceId);
  assert.equal(db.getCodingModelTransition(nativeSourceTransitionId).state, 'committed');
  assert.equal(promotedNativeSource.token, nativeSourceStagedToken, 'the confirmed promotion installs the staged routed owner');
  assert.equal(promotedNativeSource.process_generation, 2);
  assert.equal(promotedNativeSource.native_transport, 'legacy-bearer',
    'the promoted routed-primary owner is on the legacy lane: a staged promotion never carries the native carrier');
  assert.equal(promotedNativeSource.native_cert_fingerprint, null,
    'and clears the native source certificate rather than inheriting it');
  assert.equal(promotedNativeSource.native_settings_ref, null,
    'and clears the reserved settings directory locator rather than inheriting it');
  assert.equal(db.getSessionLeadRoute(nativeSourceId).route_id, 'r2');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(nativeSourceId).args),
    ['--resume', 'native-source-target-thread'], 'the confirmed commit moves the startup pointer to the routed target thread');

  const nativeTransitionId = 'transition-v48-native-target';
  db.beginCodingModelTransition({ transitionId: nativeTransitionId, ctmSessionId: id, sourceGeneration: 2,
    targetGeneration: 3, sourceRecipeId: 'recipe-routed-source',
    sourceRecipe: { id: 'recipe-routed-source', sessionId: id, providerThreadId: 'target-thread-2',
      harness: 'claude-code', processGeneration: 2, profileFingerprint, routeId: 'r2', wireModelId: 'target-model',
      routeTransitionId: transitionId }, sourceProfileFingerprint: profileFingerprint,
    targetRecipeId: 'recipe-native-target',
    targetRecipe: { id: 'recipe-native-target', sessionId: id, providerThreadId: 'target-thread-2',
      harness: 'claude-code', processGeneration: 3, profileFingerprint: null, routeId: null, wireModelId: null },
    request: { modelId: 'native-target-model', effort: null, scope: 'session', effortOnly: false },
  });
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeTransitionId, expectedRevision: 0,
    expectedGeneration: 2, state: 'preparing' }).changed, true);
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeTransitionId, expectedRevision: 1,
    expectedGeneration: 2, state: 'verified' }).changed, true);
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeTransitionId, expectedRevision: 2,
    expectedGeneration: 2, state: 'handing_off' }).changed, true);
  const nativeJournal = db.getCodingModelTransition(nativeTransitionId);
  const nativePlan = { generation: 3, agentType: 'claude', args: ['--resume', 'target-thread-2'],
    resume: { sessionId: 'target-thread-2' } };
  const nativeOptions = { source: 'remote-activate', launchModelOverride: 'native-target-model',
    leadModelTransition: { transitionId: nativeTransitionId, revision: 3, sourceGeneration: 2, targetGeneration: 3 },
    preparedLaunchPlan: nativePlan, launchLeadRoute: null };
  const nativeRestoreOptions = forwardControllerRestoreClaim(nativeOptions,
    { source: 'lead-model', leadModelTransition: nativeOptions.leadModelTransition });
  assert.deepEqual(authorizeLiveTargetRestore({ transition: nativeJournal, options: nativeRestoreOptions,
    launchPlan: nativePlan, stagedToken: null }),
  { authorized: true, ownerKind: 'native-target' }, 'native same-thread target restore is authorized from the exact host generation/thread/journal claim without fake route metadata');
  const nativeHostReceipt = { processGeneration: 3, providerThreadId: 'target-thread-2', routeId: null,
    wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: nativeTransitionId };
  assert.equal(classifyBootTransitionOwner({ transition: nativeJournal, actualRecipe: nativeHostReceipt }),
    'awaiting-target', 'native candidates use host thread/generation/transition receipts while the request remains in the journal');
  assert.equal(db.advanceCodingModelTransition({ transitionId: nativeTransitionId, expectedRevision: 3,
    expectedGeneration: 2, state: 'awaiting_turn' }).changed, true);
  assert.equal(db.commitCodingModelTransition({ transitionId: nativeTransitionId, expectedRevision: 4,
    expectedGeneration: 2, targetGeneration: 3, targetRecipeId: 'recipe-native-target',
    completedTurnId: 'native-turn', completedThreadId: 'target-thread-2', completedGeneration: 3,
    completedRouteId: '', completedProfileFingerprint: null, profileFingerprint: null,
    factsRevision: null, clearRoute: true, promoteStagedToken: false,
  }).committed, true);
  assert.equal(classifyBootTransitionOwner({ transition: db.getCodingModelTransition(nativeTransitionId),
    actualRecipe: nativeHostReceipt }), 'committed-target',
  'a committed native target remains the owner on restart without inventing a native wire-model receipt');
  assert.equal(db.getSessionLeadRoute(id), null, 'the native target clears a source route captured under its previous transition id');
  assert.equal(db.getSessionLeadToken(id), null, 'the native target clears the source token by captured route ownership');

  assert.throws(() => db.advanceCodingModelTransition({ transitionId, expectedRevision: 6, expectedGeneration: 1, state: 'committed' }), /invalid transition state/);
  const staleId = 'transition-v48-stale';
  db.beginCodingModelTransition({
    transitionId: staleId, ctmSessionId: id, sourceGeneration: 2, targetGeneration: 3, sourceRecipeId: 'recipe-target',
    sourceProfileFingerprint: profileFingerprint,
    sourceRecipe: { id: 'recipe-target', sessionId: id, providerThreadId: 'target-thread', harness: 'claude-code', processGeneration: 2, profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision },
    targetRecipeId: 'recipe-stale', targetRecipe: { id: 'recipe-stale', sessionId: id, providerThreadId: 'target-thread', harness: 'claude-code', processGeneration: 3, profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision }, profileFingerprint,
  });
  db.advanceCodingModelTransition({ transitionId: staleId, expectedRevision: 0, expectedGeneration: 2, state: 'preparing' });
  db.advanceCodingModelTransition({ transitionId: staleId, expectedRevision: 1, expectedGeneration: 2, state: 'verified' });
  const staleBindings = [{ alias: 'r2', wireModelId: 'target-model', harness: 'claude-code', metadataRevision: factsRevision }];
  db.stageSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r2', alias: 'r2', model: 'target-model', token: `ctml_${'3'.repeat(32)}`, generation: 3, transitionId: staleId, expectedRevision: 2, sourceGeneration: 2, profileFingerprint, factsRevision, bindings: staleBindings, providerThreadId: 'target-thread' });
  db.advanceCodingModelTransition({ transitionId: staleId, expectedRevision: 2, expectedGeneration: 2, state: 'cancelled' });
  const failedTargetId = 'transition-v48-failed-target';
  db.beginCodingModelTransition({ transitionId: failedTargetId, ctmSessionId: id, sourceGeneration: 3,
    targetGeneration: 4, sourceRecipeId: 'failed-source',
    sourceRecipe: { id: 'failed-source', sessionId: id, providerThreadId: 'target-thread-2',
      harness: 'claude-code', processGeneration: 3, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null },
    targetRecipeId: 'failed-target', targetRecipe: { id: 'failed-target', sessionId: id,
      providerThreadId: 'target-thread-2', harness: 'claude-code', processGeneration: 4,
      profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision }, profileFingerprint,
    request: { modelId: 'target-model', effort: null, scope: 'session', effortOnly: false } });
  assert.equal(db.advanceCodingModelTransition({ transitionId: failedTargetId, expectedRevision: 0,
    expectedGeneration: 3, state: 'failed', reason: 'target_start_failed' }).changed, true);
  assert.equal(classifyBootTransitionOwner({ transition: db.getCodingModelTransition(failedTargetId),
    actualRecipe: { processGeneration: 4, providerThreadId: 'target-thread-2', routeId: 'r2',
      wireModelId: 'target-model', profileFingerprint, factsRevision, transitionId: failedTargetId } }),
  'orphan-target', 'a failed target host receipt is routed through source recovery, never adopted as committed');
  const newerId = 'transition-v48-newer';
  db.beginCodingModelTransition({
    transitionId: newerId, ctmSessionId: id, sourceGeneration: 2, targetGeneration: 3, sourceRecipeId: 'recipe-target', sourceProfileFingerprint: profileFingerprint,
    sourceRecipe: { id: 'recipe-target', sessionId: id, providerThreadId: 'target-thread', harness: 'claude-code', processGeneration: 2, profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision },
    targetRecipeId: 'recipe-newer', targetRecipe: { id: 'recipe-newer', sessionId: id, providerThreadId: 'target-thread', harness: 'claude-code', processGeneration: 3, profileFingerprint, routeId: 'r2', wireModelId: 'target-model', factsRevision }, profileFingerprint,
  });
  db.advanceCodingModelTransition({ transitionId: newerId, expectedRevision: 0, expectedGeneration: 2, state: 'preparing' });
  db.advanceCodingModelTransition({ transitionId: newerId, expectedRevision: 1, expectedGeneration: 2, state: 'verified' });
  db.stageSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r2', alias: 'r2', model: 'target-model', token: `ctml_${'4'.repeat(32)}`, generation: 3, transitionId: newerId, expectedRevision: 2, sourceGeneration: 2, profileFingerprint, factsRevision, bindings: staleBindings, providerThreadId: 'target-thread' });
  assert.equal(db.stageSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r2', alias: 'r2', model: 'target-model', token: `ctml_${'5'.repeat(32)}`, generation: 3, transitionId: staleId, expectedRevision: 2, sourceGeneration: 2, profileFingerprint, factsRevision, bindings: staleBindings, providerThreadId: 'target-thread' }), 0);
  assert.equal(db.dbFor('session_lead_token_staging').prepare('SELECT token FROM session_lead_token_staging WHERE ctm_session_id=?').get(id).token, `ctml_${'4'.repeat(32)}`);
});

test('pending Codex candidate receipt cannot overwrite durable source startup args before transition terminal state', () => {
  const id = 'candidate-startup-pointer-0000-000000000001';
  const threadId = '01234567-89ab-cdef-0123-456789abcdef';
  db.createSessionWithStartupTask({ sessionId: id, label: 'Candidate', cmd: 'codex', args: ['resume', threadId], cwd: '/tmp/candidate', model_id: null,
    sessionData: { agentSessionId: threadId, provider: 'codex', cwd: '/tmp/candidate', title: 'Candidate', projectPath: '/tmp/candidate' } });
  const transitionId = 'candidate-pointer-transition';
  db.beginCodingModelTransition({
    transitionId, ctmSessionId: id, sourceGeneration: 4, targetGeneration: 5,
    sourceRecipeId: `${transitionId}:source`, targetRecipeId: `${transitionId}:target`,
    sourceRecipe: { id: `${transitionId}:source`, sessionId: id, providerThreadId: threadId,
      harness: 'codex-cli', processGeneration: 4, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null },
    targetRecipe: { id: `${transitionId}:target`, sessionId: id, providerThreadId: threadId,
      harness: 'codex-cli', processGeneration: 5, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null },
    request: { modelId: 'target-native-model', effort: null, scope: 'session', effortOnly: false },
  });
  const { persistCodexStartupResumeFromLink } = require('../lib/session-create/codex-startup-pointer');
  const candidate = { _modelExecutionRecipe: { transitionId } };
  assert.equal(persistCodexStartupResumeFromLink({ session: candidate, dbModule: db,
    persist: () => db.updateStartupTaskAgentSession(id, 'candidate-thread', '/tmp/candidate', ['resume', 'candidate-thread']) }),
  false, 'pending target linking does not dispatch the real startup-row write before first target turn');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(id).args),
    ['resume', threadId], 'the durable startup pointer still identifies the original source');
  assert.equal(db.advanceCodingModelTransition({ transitionId, expectedRevision: 0, expectedGeneration: 4,
    state: 'failed', reason: 'target_failed' }).changed, true);
  assert.equal(persistCodexStartupResumeFromLink({ session: candidate, dbModule: db,
    persist: () => db.updateStartupTaskAgentSession(id, 'candidate-thread', '/tmp/candidate', ['resume', 'candidate-thread']) }),
  false, 'a failed candidate still cannot advance durable source identity');
  assert.equal(persistCodexStartupResumeFromLink({ session: {}, dbModule: db,
    persist: () => db.updateStartupTaskAgentSession(id, 'source-linked-thread', '/tmp/candidate', ['resume', 'source-linked-thread']) }), true,
  'ordinary non-transition Codex linking still persists its source identity');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(id).args),
    ['resume', 'source-linked-thread']);
});

test('ordinary routed launch ownership refresh atomically binds the exact token to the new route generation and resume thread', async () => {
  const id = 'route-launch-owner-0000-0000-000000000001';
  const threadId = '11234567-89ab-cdef-0123-456789abcdef';
  const profileFingerprint = 'c'.repeat(64);
  const factsRevision = 'd'.repeat(64);
  db.createSessionWithStartupTask({ sessionId: id, label: 'Route owner', cmd: 'codex', args: ['resume', threadId], cwd: '/tmp/route-owner', model_id: null,
    sessionData: { agentSessionId: threadId, provider: 'codex', cwd: '/tmp/route-owner', title: 'Route owner', projectPath: '/tmp/route-owner' } });
  const ownership = { token: `ctml_${'e'.repeat(32)}`, processGeneration: 9,
    transitionId: null, staged: false, routeId: 'route-new', model: 'target-model',
    providerThreadId: threadId, profileFingerprint, factsRevision };
  const bindings = [{ alias: 'route-new', wireModelId: 'target-model', harness: 'codex-cli', metadataRevision: factsRevision }];
  const recorded = db.recordLeadRouteLaunchOwnership({ ctmSessionId: id, agent: 'codex', routeId: 'route-new',
    model: 'target-model', display: 'Target', contextWindow: 100000, ownership, bindings });
  assert.ok(recorded);
  assert.equal(db.getSessionLeadRoute(id).process_generation, 9);
  assert.equal(db.getSessionLeadRoute(id).profile_fingerprint, profileFingerprint);
  assert.equal(db.getSessionLeadToken(id).provider_thread_id, threadId);
  const { adoptLeadRouteForSession, actualLeadRouteOwner, _internals } = require('../lib/session-create/lead-route-launch');
  const actualOwner = actualLeadRouteOwner(id, {
    version: 1, ctmSessionId: id, harness: 'codex-cli', processGeneration: 9,
    providerThreadId: threadId, routeId: 'route-new', wireModelId: 'target-model',
    profileFingerprint, factsRevision, transitionId: null,
  }, () => true);
  const adopted = await adoptLeadRouteForSession(id, { store: db,
    supervisor: { adoptLeadToken: async () => ({ ok: true }) } }, actualOwner);
  assert.equal(adopted?.route_id, 'route-new', 'ordinary null-transition route/token rows adopt after restart');
  _internals._leadTokensBySession.delete(id);
  const before = db.getSessionLeadRoute(id);
  assert.equal(db.recordLeadRouteLaunchOwnership({ ctmSessionId: id, agent: 'codex', routeId: 'route-new',
    model: 'target-model', display: 'Target', contextWindow: 100000,
    ownership: { ...ownership, processGeneration: 8 }, bindings }), false,
  'a stale token generation cannot publish a route owner');
  assert.equal(db.getSessionLeadRoute(id).process_generation, before.process_generation);
});

// ---------------------------------------------------------------------------
// The approved session-model
// intent that drives the cases below.
//
// Everything below drives the EXISTING transition journal (begin/advance/stage/fork/commit) against
// real SQLite state. There is deliberately NO fixture that writes an arbitrary approval blob: the
// only intent writer is the confirmed-transition path, and every missing Stage-B API is required
// INSIDE a test body so a missing module/export fails one case instead of preventing the whole file
// from loading.
// ---------------------------------------------------------------------------

const SURFACE_USER_ACTION_ID = '5e558b50-5e55-4823-8a34-e6a9cd040258';
const SURFACE_CLIENT_REQUEST_ID = 'wp2a-client-request-0001';
const SURFACE_CHANGED_AT_MS = 1760000000000;
const SURFACE_INTENT_KEYS = Object.freeze([
  'revision', 'selection', 'selectionKind', 'routeId', 'effort', 'authority', 'evidenceId', 'userActionId', 'changedAtMs',
]);

function surfaceSha256(value) { return createHash('sha256').update(String(value), 'utf8').digest('hex'); }

// assert.throws() returns nothing, so a typed-code contract needs the error object back.
function surfaceThrown(fn) {
  try { fn(); } catch (error) { return error; }
  throw new assert.AssertionError({ message: 'expected the call to throw' });
}

// A typed refusal is a RETURN ({ok:false,...} / {committed:false,...}); this captures either shape
// without silently accepting a throw where the contract promises a value.
function surfaceOutcome(fn) {
  try { return { returned: true, value: fn() }; } catch (error) { return { returned: false, error }; }
}

// A NEGATIVE case is only proved if the call was refused. A successful begin returns its journal
// ROW (which has no `ok` field at all), so "ok !== true" is not a refusal check — this requires
// either a typed throw or an explicit {ok:false,code} refusal, and never an undefined success value.
function surfaceAssertRefused(outcome, label) {
  if (!outcome.returned) {
    assert.ok(outcome.error instanceof Error, `${label} must fail with a real error`);
    return outcome.error;
  }
  assert.ok(outcome.value && typeof outcome.value === 'object', `${label} must not return a bare success value`);
  assert.equal(outcome.value.ok, false, `${label} must be refused, never accepted as a journal row`);
  assert.equal(typeof outcome.value.code, 'string', `${label} refusal must carry a typed code`);
  return null;
}

// The ONE approval object of a NEW request. Model/effort/scope/effortOnly stay the
// existing request fields; the route comes from the target recipe; nothing here is an independently
// authoritative target model/route.
function surfaceApproval({
  ctmSessionId, providerSessionId, processGeneration,
  operation = 'set-selection', effortAction = { action: 'none', value: null }, agentType = 'claude', overrides = {},
}) {
  return {
    version: 1,
    expectedIntentRevision: 0,
    sourceOwner: { ctmSessionId, agentType, providerSessionId, processGeneration },
    userActionId: SURFACE_USER_ACTION_ID,
    clientRequestId: SURFACE_CLIENT_REQUEST_ID,
    authority: 'ctm-action',
    operation,
    effortAction,
    ...overrides,
  };
}

function surfaceRawIntent(sessionId) {
  return db.dbFor('session_model_intent').prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(sessionId) || null;
}

function surfaceIntentJson(revision, overrides = {}) {
  return JSON.stringify({
    revision, selection: 'opus', selectionKind: 'alias', routeId: null, effort: null, authority: 'ctm-action',
    evidenceId: `transition:wp2a-fixture-transition:${'a'.repeat(64)}`, userActionId: SURFACE_USER_ACTION_ID,
    changedAtMs: SURFACE_CHANGED_AT_MS, ...overrides,
  });
}

// Every mutation surface a rejection must leave untouched: intent row + getter,
// journal rows/state/revision/request JSON, startup args, agent mappings, lead route, lead effort,
// active token, staged token and this session's sync_outbox rows.
function surfaceSnapshot(sessionId) {
  return {
    getter: db.getSessionModelIntent(sessionId),
    rawIntent: surfaceRawIntent(sessionId),
    journal: db.dbFor('coding_model_transitions').prepare(
      'SELECT transition_id,revision,state,source_generation,target_generation,source_recipe_json,target_recipe_json,request_json FROM coding_model_transitions WHERE ctm_session_id=? ORDER BY transition_id'
    ).all(sessionId),
    startupArgs: (db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(sessionId) || {}).args ?? null,
    agentSessions: db.dbFor('agent_sessions').prepare(
      'SELECT agent_session_id,provider,provider_resume_id FROM agent_sessions WHERE ctm_session_id=? ORDER BY agent_session_id'
    ).all(sessionId),
    leadRoute: db.getSessionLeadRoute(sessionId),
    leadEffort: db.getSessionLeadEffort(sessionId),
    leadToken: db.getSessionLeadToken(sessionId),
    stagedTokens: db.dbFor('session_lead_token_staging').prepare('SELECT * FROM session_lead_token_staging WHERE ctm_session_id=? ORDER BY transition_id').all(sessionId),
    outbox: db.dbFor('sync_outbox').prepare('SELECT operation_id,entity_type,entity_id,op,payload FROM sync_outbox WHERE entity_id=? ORDER BY operation_id').all(sessionId),
  };
}

function surfaceDeployment(routeId, wireModelId, factsRevision) {
  return {
    version: 1, providerId: routeId, routeId, wireModelId, identityId: wireModelId, factsRevision,
    protocol: 'anthropic-messages', contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536,
    limitsSource: 'vendor', sourceKey: 'wp2a-fixture', observedAt: '2026-10-13T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: true, reasoningLevels: [],
  };
}

function surfaceCreateSession({ sessionId, thread, label = 'Surface', provider = 'claude', cmd = 'claude' }) {
  db.createSessionWithStartupTask({
    sessionId, label, cmd, args: ['--resume', thread], cwd: '/tmp/wp2a', model_id: null,
    sessionData: { agentSessionId: thread, provider, cwd: '/tmp/wp2a', title: label, projectPath: '/tmp/wp2a' },
  });
}

// One real ROUTED transition driven through the EXISTING phase edges (begin -> preparing ->
// verified -> staged token -> handing_off -> [fork] -> awaiting_turn). Returns the ACTUAL returned
// revisions, never a guessed one.
function surfaceDriveRoutedTransition({
  sessionId, transitionId, sourceGeneration = 1, targetGeneration = 2,
  sourceThread, targetThread,
  sourceRouteId = 'wp2a-source-route', sourceWireModel = 'wp2a-source-model',
  sourceProfileFingerprint = null, sourceFactsRevision = null,
  targetRouteId = 'wp2a-target-route', targetWireModel = 'wp2a-target-wire-model',
  profileFingerprint, factsRevision, request, approval, forkTo = null, drivePhases = true,
  createSession = true, seedOwner = true,
}) {
  const fingerprint = profileFingerprint || surfaceSha256(`${sessionId}:profile`);
  const facts = factsRevision || surfaceSha256(`${sessionId}:facts`);
  if (createSession) surfaceCreateSession({ sessionId, thread: sourceThread });
  db.saveCodingModelProfile({
    fingerprint, harness: 'claude-code', cliVersion: 'wp2a-fixture', adapterVersion: 'wp2a-fixture',
    deployment: surfaceDeployment(targetRouteId, targetWireModel, facts), evidenceReceipt: 'wp2a-fixture-receipt',
  });
  if (seedOwner) {
    db.setSessionLeadToken({
      ctmSessionId: sessionId, agent: 'claude', routeId: sourceRouteId, alias: sourceRouteId, model: sourceWireModel,
      token: `ctml_${'1'.repeat(32)}`,
    });
    db.setSessionLeadRoute({ ctmSessionId: sessionId, agent: 'claude', routeId: sourceRouteId, model: sourceWireModel, display: 'Fixture Source' });
  }
  const sourceRecipe = {
    id: `${transitionId}:source`, sessionId, providerThreadId: sourceThread, harness: 'claude-code',
    processGeneration: sourceGeneration, profileFingerprint: sourceProfileFingerprint, routeId: sourceRouteId,
    wireModelId: sourceWireModel, factsRevision: sourceFactsRevision,
  };
  const targetRecipe = {
    id: `${transitionId}:target`, sessionId, providerThreadId: targetThread, harness: 'claude-code',
    processGeneration: targetGeneration, profileFingerprint: fingerprint, routeId: targetRouteId,
    wireModelId: targetWireModel, factsRevision: facts,
  };
  const beginResult = db.beginCodingModelTransition({
    transitionId, ctmSessionId: sessionId, sourceGeneration, targetGeneration,
    sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe,
    // The captured SOURCE profile fingerprint is a top-level begin input in production
    // (lead-model-transition-store.js compares it against sourceRecipe.profileFingerprint), so a
    // fixture that only sets it INSIDE the recipe is a contradiction, not a stricter test.
    sourceProfileFingerprint, profileFingerprint: fingerprint, request: { ...request, approval },
  });
  const base = {
    sessionId, transitionId, sourceGeneration, targetGeneration, sourceRecipe, targetRecipe,
    profileFingerprint: fingerprint, factsRevision: facts, targetRouteId, targetWireModel, sourceThread,
    effectiveTargetThread: forkTo || targetThread, stagedToken: null, bindings: [], awaitingRevision: null, beginResult,
  };
  assert.equal(beginResult.revision, 0, 'a successful claim returns its existing queued row shape');
  assert.equal(beginResult.state, 'queued');
  if (!drivePhases) return base;
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 0, expectedGeneration: sourceGeneration, state: 'preparing' });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 1, expectedGeneration: sourceGeneration, state: 'verified' });
  const stagedToken = `ctml_${'2'.repeat(32)}`;
  const bindings = [{ alias: targetRouteId, wireModelId: targetWireModel, harness: 'claude-code', metadataRevision: facts }];
  db.stageSessionLeadToken({
    ctmSessionId: sessionId, agent: 'claude', routeId: targetRouteId, alias: targetRouteId, model: targetWireModel,
    token: stagedToken, generation: targetGeneration, transitionId, expectedRevision: 2, sourceGeneration,
    profileFingerprint: fingerprint, factsRevision: facts, bindings, providerThreadId: targetThread,
  });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 2, expectedGeneration: sourceGeneration, state: 'handing_off' });
  let awaitingRevision = 3;
  if (forkTo) {
    const fork = db.recordCodingModelTransitionFork({
      transitionId, expectedRevision: 3, sourceGeneration, targetGeneration,
      receipt: {
        sourceCheckpointId: `${transitionId}:checkpoint`, sourceProviderThreadId: sourceThread,
        targetProviderThreadId: forkTo, sourceGeneration, targetGeneration, profileFingerprint: fingerprint,
        receiptReference: `${transitionId}:fork-receipt`,
      },
    });
    assert.equal(fork.changed, true, 'the fixture fork legitimately retargets the journal before the turn');
    awaitingRevision = 4;
  }
  const advanced = db.advanceCodingModelTransition({
    transitionId, expectedRevision: awaitingRevision, expectedGeneration: sourceGeneration, state: 'awaiting_turn',
  });
  assert.equal(advanced.changed, true, 'the fixture reaches awaiting_turn through the real phase edges');
  return { ...base, stagedToken, bindings, awaitingRevision: awaitingRevision + 1 };
}

// One real NATIVE same-thread transition (no route/profile/token receipt needed) — the shape an
// effort-only or legacy confirmation uses.
function surfaceDriveNativeTransition({ sessionId, transitionId, generation, thread, request, approval, harness = 'claude-code' }) {
  const sourceRecipe = {
    id: `${transitionId}:source`, sessionId, providerThreadId: thread, harness,
    processGeneration: generation, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
  };
  const targetRecipe = {
    id: `${transitionId}:target`, sessionId, providerThreadId: thread, harness,
    processGeneration: generation + 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
  };
  const requestBody = approval ? { ...request, approval } : { ...request };
  db.beginCodingModelTransition({
    transitionId, ctmSessionId: sessionId, sourceGeneration: generation, targetGeneration: generation + 1,
    sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe, request: requestBody,
  });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 0, expectedGeneration: generation, state: 'preparing' });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 1, expectedGeneration: generation, state: 'verified' });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 2, expectedGeneration: generation, state: 'handing_off' });
  db.advanceCodingModelTransition({ transitionId, expectedRevision: 3, expectedGeneration: generation, state: 'awaiting_turn' });
  return {
    sessionId, transitionId, sourceGeneration: generation, targetGeneration: generation + 1, sourceRecipe, targetRecipe,
    targetRouteId: null, targetWireModel: null, sourceThread: thread, effectiveTargetThread: thread,
    stagedToken: null, bindings: [], profileFingerprint: null, factsRevision: null, awaitingRevision: 4,
  };
}

function surfaceRoutedCommitInput(fixture, overrides = {}) {
  return {
    transitionId: fixture.transitionId,
    expectedRevision: fixture.awaitingRevision,
    expectedGeneration: fixture.sourceGeneration,
    targetGeneration: fixture.targetGeneration,
    targetRecipeId: fixture.targetRecipe.id,
    profileFingerprint: fixture.profileFingerprint,
    factsRevision: fixture.factsRevision,
    completedTurnId: `${fixture.sessionId}:turn-1`,
    completedThreadId: fixture.effectiveTargetThread,
    completedGeneration: fixture.targetGeneration,
    completedRouteId: fixture.targetRouteId,
    completedProfileFingerprint: fixture.profileFingerprint,
    promoteStagedToken: true,
    route: {
      agent: 'claude', routeId: fixture.targetRouteId, model: fixture.targetWireModel,
      display: 'Fixture Target', contextWindow: 1000000, factsRevision: fixture.factsRevision,
    },
    effort: 'high',
    agent: 'claude',
    ...overrides,
  };
}

function surfaceNativeCommitInput(fixture, overrides = {}) {
  return {
    transitionId: fixture.transitionId,
    expectedRevision: fixture.awaitingRevision,
    expectedGeneration: fixture.sourceGeneration,
    targetGeneration: fixture.targetGeneration,
    targetRecipeId: fixture.targetRecipe.id,
    profileFingerprint: null,
    factsRevision: null,
    completedTurnId: `${fixture.transitionId}:turn`,
    completedThreadId: fixture.effectiveTargetThread,
    completedGeneration: fixture.targetGeneration,
    completedRouteId: '',
    completedProfileFingerprint: null,
    promoteStagedToken: false,
    agent: 'claude',
    ...overrides,
  };
}

test('the intent store rejects malformed schemas/rows with typed errors and never reads corruption as absence', () => {
  const { createSessionModelIntentStore } = require('../lib/storage/session-model-intent-store');
  const store = createSessionModelIntentStore({
    getCoreDb: () => { throw new Error('readOnHandle cases must not use the factory handle'); },
  });
  const strictDdl = `CREATE TABLE session_model_intent (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>=1),
    intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
  ) STRICT`;
  const fixture = (ddl) => {
    const handle = new Database(':memory:');
    handle.pragma('foreign_keys = ON');
    handle.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);');
    if (ddl) handle.exec(ddl);
    return handle;
  };
  const insertRow = (handle, id, revision, json) => handle
    .prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)').run(id, revision, json);

  // A missing table is UNAVAILABLE — never the revision0/intent:null successful-absence shape.
  const missing = fixture(null);
  try {
    assert.equal(surfaceThrown(() => store.readOnHandle(missing, 'wp2a-store-session')).code, 'session_model_intent_unavailable');
    assert.equal(surfaceThrown(() => store.assertRevisionOnHandle(missing, 'wp2a-store-session', 0)).code, 'session_model_intent_unavailable');
  } finally { missing.close(); }

  // The ONE successful absence shape, plus a valid row read back through the caller's own handle.
  const empty = fixture(strictDdl);
  try {
    empty.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-store-session')").run();
    assert.deepEqual(store.readOnHandle(empty, 'wp2a-store-session'), { revision: 0, intent: null });
    assert.deepEqual(store.assertRevisionOnHandle(empty, 'wp2a-store-session', 0), { ok: true, revision: 0, intent: null });
    const stale = store.assertRevisionOnHandle(empty, 'wp2a-store-session', 7);
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'model_revision_changed');
    assert.deepEqual({ revision: stale.revision, intent: stale.intent }, { revision: 0, intent: null });
    insertRow(empty, 'wp2a-store-session', 3, surfaceIntentJson(3));
    assert.deepEqual(store.readOnHandle(empty, 'wp2a-store-session'), { revision: 3, intent: JSON.parse(surfaceIntentJson(3)) });
  } finally { empty.close(); }

  // Lookalike schemas: without exact replay validation a read is never trustworthy.
  for (const [label, ddl] of [
    ['a non-STRICT table', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL CHECK(json_valid(intent_json)))`],
    ['a missing FK/cascade', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL CHECK(json_valid(intent_json))) STRICT`],
    ['a nullable revision', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER CHECK(revision>=1), intent_json TEXT NOT NULL CHECK(json_valid(intent_json))) STRICT`],
    ['no revision floor check', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL, intent_json TEXT NOT NULL CHECK(json_valid(intent_json))) STRICT`],
    ['no json_valid check', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL) STRICT`],
    ['an extra private column', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL CHECK(json_valid(intent_json)), native_actor TEXT) STRICT`],
    // A CHECK clause quoted only inside a COMMENT is not a constraint. The column list, types,
    // nullability, PK and FK below are byte-for-byte the real ones, so only a bounded SQL-aware scan
    // that strips comment text before matching the required clauses can refuse these two.
    ['a revision floor check that is only a block comment', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL /* CHECK(revision>=1) */, intent_json TEXT NOT NULL CHECK(json_valid(intent_json))) STRICT`],
    ['a json_valid check that is only a line comment', `CREATE TABLE session_model_intent (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL -- CHECK(json_valid(intent_json))
    ) STRICT`],
  ]) {
    const handle = fixture(ddl);
    try {
      handle.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-store-session')").run();
      assert.equal(surfaceThrown(() => store.readOnHandle(handle, 'wp2a-store-session')).code, 'session_model_intent_invalid', `${label} must fail closed`);
    } finally { handle.close(); }
  }

  // Corrupt durable DTOs on the EXACT schema are invalid — never absence, never silently repaired.
  for (const [label, revision, json] of [
    ['a revision that disagrees with the column', 1, surfaceIntentJson(2)],
    ['a missing required key', 1, JSON.stringify({ revision: 1, selection: 'opus' })],
    ['an unknown/private field', 1, surfaceIntentJson(1, { prompt: 'never durable' })],
    ['an unbounded payload', 1, surfaceIntentJson(1, { evidenceId: `transition:${'x'.repeat(5000)}` })],
    ['a native-authority intent', 1, surfaceIntentJson(1, { authority: 'correlated-native-action' })],
  ]) {
    const handle = fixture(strictDdl);
    try {
      handle.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-store-session')").run();
      insertRow(handle, 'wp2a-store-session', revision, json);
      assert.equal(surfaceThrown(() => store.readOnHandle(handle, 'wp2a-store-session')).code, 'session_model_intent_invalid', `${label} must fail closed`);
    } finally { handle.close(); }
  }

  // The internal commit helper is gated on the ACTUAL journal transition id: a missing/foreign
  // (or unqualified) transition must never write intent, whatever approval blob is supplied. The
  // fixture uses the ACTUAL v49 journal schema plus the exact intent DDL and otherwise-VALID matching
  // inputs, so the ONLY reason to refuse is the absent/foreign journal row — never a malformed
  // effort tuple, a wrong-shaped journal table, or some other confound.
  const journalFixture = makeMigrationFixture();
  try {
    journalFixture.db.exec(strictDdl);
    migrateToV49(journalFixture.deps);
    journalFixture.db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL, provider TEXT NOT NULL, provider_resume_id TEXT)');
    const insertAgent = journalFixture.db.prepare('INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,provider_resume_id) VALUES (?,?,?,?)');
    insertAgent.run('wp2a-store-thread', 'migration-session', 'claude', 'wp2a-store-thread');
    insertAgent.run('wp2a-store-target-thread', 'migration-session', 'claude', 'wp2a-store-target-thread');
    const validApproval = surfaceApproval({
      ctmSessionId: 'migration-session', providerSessionId: 'wp2a-store-thread', processGeneration: 1,
      effortAction: { action: 'set', value: 'high' },
    });
    // Canonical, otherwise-VALID documents: the SAME source/target recipes, request and approval the
    // positive control confirms. A negative may differ ONLY in the owning session or the journal
    // phase — never in recipe/approval/ effort validity, and never as a '{}' JSON stub.
    const validSourceRecipe = {
      id: 'wp2a-store-source', sessionId: 'migration-session', providerThreadId: 'wp2a-store-thread',
      harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    };
    const validTargetRecipe = {
      id: 'wp2a-store-target', sessionId: 'migration-session', providerThreadId: 'wp2a-store-target-thread',
      harness: 'claude-code', processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    };
    const validRequest = { modelId: 'opus', effort: 'high', scope: 'session', effortOnly: false };
    const insertJournalRow = ({ transitionId, sessionId: rowSessionId, state }) => journalFixture.db.prepare(`INSERT INTO coding_model_transitions
      (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_id,source_recipe_json,
       target_recipe_id,target_recipe_json,request_json,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      transitionId, rowSessionId, 4, 1, 2, validSourceRecipe.id, JSON.stringify(validSourceRecipe),
      validTargetRecipe.id, JSON.stringify(validTargetRecipe), JSON.stringify({ ...validRequest, approval: validApproval }),
      state, 'now', 'now',
    );
    const commitCall = (transitionId) => store.commitFromTransitionOnHandle(journalFixture.db, {
      ctmSessionId: 'migration-session', transitionId,
      approval: validApproval,
      request: validRequest,
      targetRecipe: validTargetRecipe,
      completedTurnId: 'wp2a-store-turn', effortAction: { action: 'set', value: 'high' }, changedAtMs: SURFACE_CHANGED_AT_MS,
    });
    // The helper's contract is "run inside the CALLER's IMMEDIATE core transaction", so every call
    // below is made from inside one: a transaction-required refusal can then never be mistaken for
    // the journal-authority refusal this case is about.
    const callInImmediateTransaction = (transitionId) => {
      let inTransaction = null;
      const error = surfaceThrown(() => {
        journalFixture.db.transaction(() => {
          inTransaction = journalFixture.db.inTransaction;
          commitCall(transitionId);
        }).immediate();
      });
      return { error, inTransaction };
    };
    assert.equal(journalFixture.db.prepare('SELECT COUNT(*) AS n FROM coding_model_transitions').get().n, 0, 'the fixture really has no journal row');
    const missing = callInImmediateTransaction('wp2a-store-missing-transition');
    assert.equal(missing.inTransaction, true, 'the helper really ran inside the caller-owned IMMEDIATE transaction');
    assert.equal(missing.error.code, 'session_model_intent_invalid', 'an absent journal row is a typed invalid document, never a silent no-op');
    assert.deepEqual(store.readOnHandle(journalFixture.db, 'migration-session'), { revision: 0, intent: null }, 'no intent was written');

    // A row that EXISTS, with otherwise-valid documents, but belongs to another session.
    journalFixture.db.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-store-other-session')").run();
    insertAgent.run('wp2a-store-foreign-thread', 'wp2a-store-other-session', 'claude', 'wp2a-store-foreign-thread');
    insertJournalRow({ transitionId: 'wp2a-store-foreign-transition', sessionId: 'wp2a-store-other-session', state: 'awaiting_turn' });
    const foreign = callInImmediateTransaction('wp2a-store-foreign-transition');
    assert.equal(foreign.inTransaction, true);
    assert.equal(foreign.error.code, 'session_model_intent_invalid', 'a journal row owned by another session is refused, not adopted');
    assert.deepEqual(store.readOnHandle(journalFixture.db, 'migration-session'), { revision: 0, intent: null });

    // A row for THIS session with valid documents but the WRONG PHASE must never be confirmed.
    insertJournalRow({ transitionId: 'wp2a-store-unqualified-transition', sessionId: 'migration-session', state: 'queued' });
    const unqualified = callInImmediateTransaction('wp2a-store-unqualified-transition');
    assert.equal(unqualified.inTransaction, true);
    assert.equal(unqualified.error.code, 'session_model_intent_invalid', 'a journal row that is not awaiting_turn is not a confirmable document');
    assert.deepEqual(store.readOnHandle(journalFixture.db, 'migration-session'), { revision: 0, intent: null });

    // Retire that deliberately seeded queued row to its terminal phase BEFORE adding another live row
    // for the same session: the v49 partial UNIQUE index `coding_model_transition_one_active` covers
    // queued/preparing/compacting/verified/handing_off/awaiting_turn, so a second active row for one
    // session is illegal and the positive INSERT would fail before the helper ever ran. The REAL
    // index is kept — no schema is disabled, relaxed or dropped.
    const retired = journalFixture.db.prepare("UPDATE coding_model_transitions SET state='cancelled' WHERE transition_id=? AND state='queued'")
      .run('wp2a-store-unqualified-transition');
    assert.equal(retired.changes, 1, 'the queued negative fixture row is retired to its terminal phase');
    assert.equal(
      journalFixture.db.prepare('SELECT state FROM coding_model_transitions WHERE transition_id=?').get('wp2a-store-unqualified-transition').state,
      'cancelled', 'the retirement really moved the row out of the active set',
    );

    // POSITIVE CONTROL in the same transaction context and on the same fixture: the otherwise-
    // identical row in the confirmable awaiting_turn phase DOES commit its intent, so a generic
    // refusal cannot pass the negatives above.
    insertJournalRow({ transitionId: 'wp2a-store-positive-transition', sessionId: 'migration-session', state: 'awaiting_turn' });
    assert.equal(
      journalFixture.db.prepare('SELECT state FROM coding_model_transitions WHERE transition_id=?').get('wp2a-store-positive-transition').state,
      'awaiting_turn', 'the positive control row really exists in the confirmable phase',
    );
    const positive = journalFixture.db.transaction(() => {
      assert.equal(journalFixture.db.inTransaction, true);
      return commitCall('wp2a-store-positive-transition');
    }).immediate();
    assert.equal(positive.ok, true, 'the same helper accepts an identical row in the confirmable phase');
    assert.equal(positive.changed, true);
    assert.equal(positive.revision, 1);
    assert.equal(positive.intent.selection, 'opus');
    assert.deepEqual(store.readOnHandle(journalFixture.db, 'migration-session'), { revision: 1, intent: positive.intent });
  } finally { journalFixture.close(); }

  // A historically approved alias reads back VERBATIM even when it is not a member of the CURRENT
  // catalog: the parser bounds the type grammar, not catalog membership (the writer classifies
  // canonical native aliases at acceptance time). An immutable approved alias may outlive the list.
  const historical = fixture(strictDdl);
  try {
    historical.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-store-session')").run();
    assert.equal(CLAUDE_ALIASES.includes('opus-legacy'), false, 'the fixture alias really is absent from the current catalog');
    const row = surfaceIntentJson(2, { selection: 'opus-legacy', selectionKind: 'alias' });
    insertRow(historical, 'wp2a-store-session', 2, row);
    assert.deepEqual(store.readOnHandle(historical, 'wp2a-store-session'), { revision: 2, intent: JSON.parse(row) });
  } finally { historical.close(); }
});

test('session_model_intent is an exact STRICT core table with a cascading FK and no historical backfill', () => {
  assert.ok(db.getSchemaVersion() >= 49);
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const intent = db.dbFor('session_model_intent');
  const declared = intent.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_model_intent'").get();
  assert.ok(declared, 'the boot-ensure lane must create the core intent table');
  assert.match(declared.sql, /STRICT/i);
  assert.equal(intent.prepare("SELECT strict FROM pragma_table_list WHERE name='session_model_intent' AND type='table'").get().strict, 1);
  assert.deepEqual(
    intent.prepare('PRAGMA table_info(session_model_intent)').all()
      .map((row) => ({ name: row.name, type: row.type, notnull: row.notnull, dflt_value: row.dflt_value, pk: row.pk })),
    [
      // In a STRICT table a non-INTEGER PRIMARY KEY column is implicitly NOT NULL
      // (sqlite3.c sets notNull = OE_Abort for STRICT non-rowid PK columns), so PRAGMA reports 1.
      { name: 'ctm_session_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
      { name: 'revision', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0 },
      { name: 'intent_json', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    ],
  );
  assert.deepEqual(
    intent.prepare('PRAGMA foreign_key_list(session_model_intent)').all()
      .map((row) => ({ table: row.table, from: row.from, to: row.to, on_delete: row.on_delete })),
    [{ table: 'ctm_sessions', from: 'ctm_session_id', to: 'id', on_delete: 'CASCADE' }],
  );

  const id = 'wp2a-schema-session-0000-000000000001';
  surfaceCreateSession({ sessionId: id, thread: 'wp2a-schema-thread-1', label: 'Intent schema' });
  // Legacy route/effort/model evidence is NOT approval: no backfill, no revision0 row invented.
  db.setSessionLeadEffort(id, 'claude', 'high');
  db.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId: 'wp2a-legacy-route', model: 'legacy-model' });
  assert.equal(db.bindCodingSessionModelState({
    ctmSessionId: id, agentType: 'claude', providerSessionId: 'wp2a-schema-thread-1', processGeneration: 1,
  }).changed, true, 'the fixture establishes a real legacy model-state owner');
  assert.deepEqual(db.getSessionModelIntent(id), { revision: 0, intent: null }, 'legacy evidence never becomes approved intent');
  assert.equal(surfaceRawIntent(id), null);

  assert.throws(
    () => intent.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)').run(id, 0, '{}'),
    /CHECK constraint/, 'revision>=1 is enforced by the table, not only by the store',
  );
  assert.throws(
    () => intent.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)').run(id, 1, 'not-json'),
    /CHECK constraint/, 'json_valid is enforced by the table, not only by the store',
  );

  // Cascade mechanics (the real-transition cascade is asserted in the commit case below).
  intent.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
    .run(id, 1, surfaceIntentJson(1));
  db.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);
  assert.equal(surfaceRawIntent(id), null, 'ON DELETE CASCADE removes the intent row with its core parent');
});

test('a new accepted transition claims revision0 with the exact approval snapshot and commits no intent by itself', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-claim-session-0000-000000000001';
  const transitionId = 'wp2a-claim-transition-1';
  const sourceThread = 'wp2a-claim-source-thread';
  // request.effort 'high' and the immutable approved action agree: this is a VALID accepted plan,
  // not an example of contradictory accepted planning.
  const approval = surfaceApproval({
    ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1,
    effortAction: { action: 'set', value: 'high' },
  });
  surfaceDriveRoutedTransition({
    sessionId, transitionId, sourceThread, targetThread: 'wp2a-claim-target-thread',
    request: { modelId: 'wp2a-target-wire-model', effort: 'high', scope: 'session', effortOnly: false },
    approval, drivePhases: false,
  });
  const journal = db.getCodingModelTransition(transitionId);
  assert.deepEqual(journal.request.approval, approval, 'the queued journal row carries the exact approval snapshot');
  assert.equal(journal.request.approval.expectedIntentRevision, 0, 'a brand new claim requires revision0, never a defaulted current revision');
  assert.equal(journal.request.approval.sourceOwner.providerSessionId, sourceThread, 'the immutable precondition is the captured SOURCE thread');
  assert.equal(journal.request.approval.userActionId, SURFACE_USER_ACTION_ID);
  assert.equal(journal.request.approval.clientRequestId, SURFACE_CLIENT_REQUEST_ID);
  assert.equal(journal.request.approval.authority, 'ctm-action');
  assert.equal(journal.request.approval.operation, 'set-selection');
  assert.deepEqual(journal.request.approval.effortAction, { action: 'set', value: 'high' });
  assert.equal(journal.request.effort, 'high', 'the request effort agrees with the captured immutable action');
  assert.deepEqual(db.getSessionModelIntent(sessionId), { revision: 0, intent: null }, 'a claim alone never commits approved intent');
  assert.equal(surfaceRawIntent(sessionId), null, 'a claim alone never inserts an intent row');
  assert.equal(db.getSessionLeadToken(sessionId).token, `ctml_${'1'.repeat(32)}`, 'claiming a target does not promote a staged token');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(sessionId).args),
    ['--resume', sourceThread], 'claiming a target never moves the durable startup pointer');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT state FROM coding_model_transitions WHERE transition_id=?').get(transitionId).state, 'queued');
});

test('a stale expected intent revision or a mismatched source owner is refused with ZERO writes', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-stale-session-0000-000000000001';
  const sourceThread = 'wp2a-stale-thread-1';
  const targetThread = 'wp2a-stale-thread-2';
  const first = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-stale-transition-1', sourceThread, targetThread,
    request: { modelId: 'wp2a-target-wire-model', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1,
      effortAction: { action: 'set', value: 'high' },
    }),
  });
  const committed = db.commitCodingModelTransition(surfaceRoutedCommitInput(first));
  assert.equal(committed.committed, true, `the prior approval must commit for real (${JSON.stringify(committed)})`);
  assert.equal(committed.intent_revision, 1);
  assert.equal(committed.intent.selection, 'wp2a-target-wire-model');
  const before = surfaceSnapshot(sessionId);

  const claim = (transitionId, approval) => {
    const outcome = surfaceOutcome(() => db.beginCodingModelTransition({
      transitionId, ctmSessionId: sessionId, sourceGeneration: 2, targetGeneration: 3,
      sourceRecipeId: `${transitionId}:source`,
      sourceRecipe: { id: `${transitionId}:source`, sessionId, providerThreadId: targetThread, harness: 'claude-code', processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
      targetRecipeId: `${transitionId}:target`,
      targetRecipe: { id: `${transitionId}:target`, sessionId, providerThreadId: targetThread, harness: 'claude-code', processGeneration: 3, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
      request: { modelId: 'wp2a-next-model', effort: null, scope: 'session', effortOnly: false, approval },
    }));
    return outcome;
  };

  // (a) A syntactically valid second claim that still expects revision0.
  const stale = claim('wp2a-stale-transition-2', surfaceApproval({ ctmSessionId: sessionId, providerSessionId: targetThread, processGeneration: 2 }));
  assert.equal(stale.returned, true, 'a precondition refusal is a typed return, not a throw');
  assert.equal(stale.value.ok, false, 'a successful claim is a row; a refusal is ok:false');
  assert.equal(stale.value.code, 'model_revision_changed');
  assert.equal(stale.value.intent_revision, 1);
  assert.equal(stale.value.intent.selection, 'wp2a-target-wire-model');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT transition_id FROM coding_model_transitions WHERE transition_id=?').get('wp2a-stale-transition-2'), undefined,
    'a stale claim inserts no journal row at all');
  assert.deepEqual(surfaceSnapshot(sessionId), before, 'a stale claim mutates no intent/journal/route/effort/token/startup/outbox surface');

  // (b) A syntactically valid sourceOwner bound to a different thread disagrees with the source recipe.
  const mismatch = claim('wp2a-stale-transition-3', {
    ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: 'wp2a-foreign-thread', processGeneration: 2 }),
    expectedIntentRevision: 1,
  });
  assert.equal(mismatch.returned, true, 'an owner mismatch is a typed return too');
  assert.equal(mismatch.value.code, 'model_owner_changed');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT transition_id FROM coding_model_transitions WHERE transition_id=?').get('wp2a-stale-transition-3'), undefined);
  assert.deepEqual(surfaceSnapshot(sessionId), before, 'an owner-mismatched claim mutates nothing');

  // (c) A valid second claim at the CURRENT revision is accepted, and a third live claim is then
  // refused by the EXISTING unique active-transition index — asserted as-is, never bypassed.
  const accepted = claim('wp2a-stale-transition-4', { ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: targetThread, processGeneration: 2 }), expectedIntentRevision: 1 });
  assert.equal(accepted.returned, true);
  assert.equal(accepted.value.ok === false, false, 'the claim at the real current revision is accepted');
  assert.equal(db.getActiveCodingModelTransitionForSession(sessionId).transition_id, 'wp2a-stale-transition-4');
  const liveBefore = surfaceSnapshot(sessionId);
  const duplicate = claim('wp2a-stale-transition-5', { ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: targetThread, processGeneration: 2 }), expectedIntentRevision: 1 });
  const duplicateRefused = duplicate.returned === false
    ? /UNIQUE|constraint/i.test(String(duplicate.error.message))
    : duplicate.value.ok === false;
  assert.equal(duplicateRefused, true, 'two live claims for one session are refused by the existing active-row constraint');
  assert.deepEqual(surfaceSnapshot(sessionId), liveBefore, 'the refused duplicate leaves every surface as the accepted claim left it');

  // (d) Generation 0 is legitimate when the CAPTURED source supplied it; the fixture never invents
  // a provider id or rounds 0 up to "no owner".
  const zeroSession = 'wp2a-generation-zero-session-000000000001';
  const zeroThread = `${zeroSession}-thread`;
  surfaceCreateSession({ sessionId: zeroSession, thread: zeroThread });
  const zeroClaim = surfaceOutcome(() => db.beginCodingModelTransition({
    transitionId: 'wp2a-generation-zero-transition', ctmSessionId: zeroSession, sourceGeneration: 0, targetGeneration: 1,
    sourceRecipeId: 'wp2a-generation-zero-transition:source',
    sourceRecipe: { id: 'wp2a-generation-zero-transition:source', sessionId: zeroSession, providerThreadId: zeroThread, harness: 'claude-code', processGeneration: 0, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
    targetRecipeId: 'wp2a-generation-zero-transition:target',
    targetRecipe: { id: 'wp2a-generation-zero-transition:target', sessionId: zeroSession, providerThreadId: zeroThread, harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false,
      approval: surfaceApproval({ ctmSessionId: zeroSession, providerSessionId: zeroThread, processGeneration: 0 }) },
  }));
  assert.equal(zeroClaim.returned, true, 'a generation-0 source owner is a legitimate captured owner');
  assert.equal(zeroClaim.value.ok === false, false, 'the generation-0 claim is accepted');
  assert.equal(zeroClaim.value.source_generation, 0);
  assert.equal(zeroClaim.value.request.approval.sourceOwner.processGeneration, 0);
});

test('the accepted turn commits the exact intent DTO, preserving the REQUESTED alias/policy/concrete/default and the journal-derived evidence', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  // Classified from the canonical vocabulary — never a second hardcoded alias list.
  const aliasCases = CLAUDE_ALIASES.map((alias) => ({ label: alias, modelId: alias, selection: alias, selectionKind: 'alias' }));
  const cases = [
    ...aliasCases,
    // [1m] changes neither alias membership nor the exact stored selection.
    { label: 'fable[1m]', modelId: 'fable[1m]', selection: 'fable[1m]', selectionKind: 'alias' },
    { label: 'the opusplan policy', modelId: 'opusplan', selection: 'opusplan', selectionKind: 'policy' },
    // Only `opusplan` is a policy; a `[1m]` decoration does not change the classification.
    { label: 'the opusplan[1m] decorated policy', modelId: 'opusplan[1m]', selection: 'opusplan[1m]', selectionKind: 'policy' },
    // `auto` and `auto[1m]` are NOT policies: they stay explicit CONCRETE selections of exactly the
    // requested string (never re-classified into the policy/alias vocabulary to fit the fixture).
    { label: 'the auto concrete selection', modelId: 'auto', selection: 'auto', selectionKind: 'concrete' },
    { label: 'the auto[1m] concrete selection', modelId: 'auto[1m]', selection: 'auto[1m]', selectionKind: 'concrete' },
    { label: 'a concrete model', modelId: 'claude-sonnet-4-5-20250929', selection: 'claude-sonnet-4-5-20250929', selectionKind: 'concrete' },
    // A ROUTED target whose wire id is literally spelled `default` is still an explicit CONCRETE
    // request for that model — default-following (selection:null) is a native-target rule only, and
    // is driven by its own real native transition below.
    { label: 'a routed wire model literally named default', modelId: 'default', selection: 'default', selectionKind: 'concrete' },
  ];
  const committedSessions = [];
  cases.forEach((entry, index) => {
    const sessionId = `wp2a-commit-session-${String(index).padStart(4, '0')}`;
    const transitionId = `wp2a-commit-transition-${index}`;
    const sourceThread = `${sessionId}-source`;
    const targetThread = `${sessionId}-target`;
    const approval = surfaceApproval({
      ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1,
      effortAction: { action: 'set', value: 'high' },
    });
    const fixture = surfaceDriveRoutedTransition({
      sessionId, transitionId, sourceThread, targetThread,
      request: { modelId: entry.modelId, effort: 'high', scope: 'session', effortOnly: false }, approval,
    });
    assert.equal(CLAUDE_ALIASES.includes(entry.modelId), entry.selectionKind === 'alias' && entry.modelId !== 'fable[1m]',
      `${entry.label}: alias membership comes from the canonical vocabulary, and [1m] does not join it`);
    const committed = db.commitCodingModelTransition(surfaceRoutedCommitInput(fixture, {
      completedTurnId: `${sessionId}:turn-1`,
    }));
    assert.equal(committed.committed, true, `${entry.label} must commit (${JSON.stringify(committed)})`);
    assert.equal(committed.revision, fixture.awaitingRevision + 1, 'the existing journal revision increment is retained');
    assert.equal(committed.intent_revision, 1);
    const intent = committed.intent;
    assert.deepEqual(Object.keys(intent).sort(), [...SURFACE_INTENT_KEYS].sort(), `${entry.label}: the public DTO has exactly the approved keys`);
    assert.equal(intent.revision, 1);
    assert.equal(intent.selection, entry.selection, `${entry.label}: the REQUESTED semantic value is stored, never the served wire model`);
    assert.equal(intent.selectionKind, entry.selectionKind);
    assert.equal(intent.routeId, fixture.targetRouteId, 'routeId is the exact target recipe route');
    assert.equal(intent.effort, 'high');
    assert.equal(intent.authority, 'ctm-action');
    assert.equal(intent.userActionId, SURFACE_USER_ACTION_ID);
    assert.equal(intent.evidenceId, `transition:${transitionId}:${surfaceSha256(`${sessionId}:turn-1`)}`,
      'evidence is transition:<actual journal transitionId>:<sha256 of the exact completedTurnId>');
    assert.ok(intent.evidenceId.includes(transitionId), 'the evidence reference carries the real journal transition id');
    assert.equal(intent.evidenceId.includes(SURFACE_USER_ACTION_ID), false,
      'the evidence id differs from userActionId: it is derived from the journal transition, never inferred from the action id');
    assert.ok(Number.isSafeInteger(intent.changedAtMs) && intent.changedAtMs > 0);
    // The REQUESTED value is stored exactly (asserted above); the target recipe's own concrete wire
    // model (a DIFFERENT string in this fixture) must never substitute for it — for a concrete
    // request too, the stored selection is the requested model, not the confirming deployment.
    assert.notEqual(intent.selection, fixture.targetWireModel,
      `${entry.label}: the target recipe wire model never replaces the requested selection`);
    const raw = surfaceRawIntent(sessionId);
    assert.equal(raw.revision, 1, 'the column revision equals intent.revision');
    assert.equal(JSON.parse(raw.intent_json).revision, 1);
    assert.equal(db.dbFor('session_model_intent').prepare('SELECT COUNT(*) AS n FROM session_model_intent WHERE ctm_session_id=?').get(sessionId).n, 1);
    assert.equal(db.getSessionLeadEffort(sessionId).effort, 'high', 'the committed intent agrees with the actual session_lead_effort row');
    assert.equal(db.getSessionLeadRoute(sessionId).transition_id, transitionId);
    assert.equal(db.getSessionLeadToken(sessionId).transition_id, transitionId);
    committedSessions.push({ sessionId, transitionId });
  });

  // FK cascade on a REAL approved row.
  const [firstCommitted] = committedSessions;
  assert.ok(surfaceRawIntent(firstCommitted.sessionId), 'the real approved row exists before the parent is deleted');
  db.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(firstCommitted.sessionId);
  assert.equal(surfaceRawIntent(firstCommitted.sessionId), null, 'deleting the core ctm_sessions parent removes the approved intent');

  // --- Default-following is a NATIVE-TARGET rule, proved through real transitions -----------------
  // (a) Native Claude, same thread: routeId null and NO staged token. `default` here means "follow
  // the native default", so the stored intent is a PRESENT {selection:null,selectionKind:'default'}.
  const nativeClaude = { sessionId: 'wp2a-native-default-session-000000000001', thread: 'wp2a-native-default-thread' };
  surfaceCreateSession({ sessionId: nativeClaude.sessionId, thread: nativeClaude.thread, label: 'Native default' });
  const nativeClaudeFixture = surfaceDriveNativeTransition({
    sessionId: nativeClaude.sessionId, transitionId: 'wp2a-native-default-transition-1', generation: 1, thread: nativeClaude.thread,
    request: { modelId: 'default', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: nativeClaude.sessionId, providerSessionId: nativeClaude.thread, processGeneration: 1,
      effortAction: { action: 'none', value: null },
    }),
  });
  const nativeClaudeCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(nativeClaudeFixture));
  assert.equal(nativeClaudeCommit.committed, true);
  assert.deepEqual(Object.keys(nativeClaudeCommit.intent).sort(), [...SURFACE_INTENT_KEYS].sort());
  assert.equal(nativeClaudeCommit.intent.selection, null, 'a native default-following request stores null, never the literal string');
  assert.equal(nativeClaudeCommit.intent.selectionKind, 'default');
  assert.equal(nativeClaudeCommit.intent.routeId, null, 'a native target has no route');
  assert.equal(nativeClaudeCommit.intent.effort, null, 'an omitted native effort stays unknown');
  assert.equal(db.getSessionLeadRoute(nativeClaude.sessionId), null, 'a native target never invents a route row');
  assert.equal(db.getSessionLeadToken(nativeClaude.sessionId), null, 'a native target never invents a token row');
  assert.equal(db.getCodingModelTransitionStagedToken({
    ctmSessionId: nativeClaude.sessionId, transitionId: nativeClaudeFixture.transitionId, generation: nativeClaudeFixture.targetGeneration,
  }), null, 'a native target never stages a routed token');
  assert.equal(nativeClaudeCommit.intent.evidenceId,
    `transition:${nativeClaudeFixture.transitionId}:${surfaceSha256(`${nativeClaudeFixture.transitionId}:turn`)}`,
    'the native commit still derives its evidence from the actual journal transition and completed turn');

  // (b) Native Codex, same thread, with REAL codex-cli recipes and a real codex provider mapping:
  // the literal model id `default` is a CONCRETE selection for that harness.
  const nativeCodex = { sessionId: 'wp2a-native-codex-session-000000000001', thread: 'wp2a-native-codex-thread' };
  surfaceCreateSession({ sessionId: nativeCodex.sessionId, thread: nativeCodex.thread, label: 'Native codex', provider: 'codex', cmd: 'codex' });
  assert.deepEqual(
    db.dbFor('agent_sessions').prepare('SELECT ctm_session_id,provider FROM agent_sessions WHERE agent_session_id=?').get(nativeCodex.thread),
    { ctm_session_id: nativeCodex.sessionId, provider: 'codex' },
    'the fixture really maps the codex thread to its own session with the codex provider',
  );
  const nativeCodexFixture = surfaceDriveNativeTransition({
    sessionId: nativeCodex.sessionId, transitionId: 'wp2a-native-codex-transition-1', generation: 1, thread: nativeCodex.thread,
    harness: 'codex-cli',
    request: { modelId: 'default', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: nativeCodex.sessionId, providerSessionId: nativeCodex.thread, processGeneration: 1, agentType: 'codex',
      effortAction: { action: 'none', value: null },
    }),
  });
  assert.equal(nativeCodexFixture.sourceRecipe.harness, 'codex-cli');
  assert.equal(nativeCodexFixture.targetRecipe.harness, 'codex-cli');
  const nativeCodexCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(nativeCodexFixture));
  assert.equal(nativeCodexCommit.committed, true);
  assert.equal(nativeCodexCommit.intent.selection, 'default', 'for codex the literal model id is a concrete selection');
  assert.equal(nativeCodexCommit.intent.selectionKind, 'concrete');
  assert.equal(nativeCodexCommit.intent.routeId, null);
  assert.equal(db.getSessionLeadRoute(nativeCodex.sessionId), null);
  assert.equal(db.getSessionLeadToken(nativeCodex.sessionId), null);
});

test('a stale intent revision, a wrong completed proof or a malformed new approval refuses with every mutation surface unchanged', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-refuse-session-0000-000000000001';
  const T1 = 'wp2a-refuse-thread-1';
  const T2 = 'wp2a-refuse-thread-2';
  const first = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-refuse-transition-1', sourceThread: T1, targetThread: T2,
    request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T1, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  const firstCommit = db.commitCodingModelTransition(surfaceRoutedCommitInput(first));
  assert.equal(firstCommit.committed, true, `the prior approval must commit for real (${JSON.stringify(firstCommit)})`);

  // (1) Intent changes between claim and confirmation: SQL-only fixture interference that
  // simulates an EXTERNAL committed authority advancing to another VALID higher revision. This is
  // deliberately not an approval API and proves no approval path exists inside the store.
  const second = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-refuse-transition-2', createSession: false, seedOwner: false,
    sourceGeneration: 2, targetGeneration: 3, sourceThread: T2, targetThread: T2,
    sourceRouteId: first.targetRouteId, sourceWireModel: first.targetWireModel,
    sourceProfileFingerprint: first.profileFingerprint, sourceFactsRevision: first.factsRevision,
    targetRouteId: first.targetRouteId, targetWireModel: first.targetWireModel,
    profileFingerprint: first.profileFingerprint, factsRevision: first.factsRevision,
    request: { modelId: 'opus', effort: 'high', scope: 'session', effortOnly: false },
    approval: { ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T2, processGeneration: 2, effortAction: { action: 'set', value: 'high' } }), expectedIntentRevision: 1 },
  });
  const externalIntent = { ...firstCommit.intent, revision: 2, changedAtMs: firstCommit.intent.changedAtMs + 1000 };
  db.dbFor('session_model_intent').prepare('UPDATE session_model_intent SET revision=?, intent_json=? WHERE ctm_session_id=?')
    .run(2, JSON.stringify(externalIntent), sessionId);
  const beforeStale = surfaceSnapshot(sessionId);
  const stale = db.commitCodingModelTransition(surfaceRoutedCommitInput(second));
  assert.equal(stale.committed, false, 'a newer committed intent cannot be overwritten');
  assert.equal(stale.code, 'model_revision_changed');
  assert.equal(stale.revision, second.awaitingRevision, 'the refusal reports the JOURNAL revision, never a fabricated one');
  assert.equal(stale.intent_revision, 2);
  assert.equal(stale.intent.selection, externalIntent.selection);
  assert.deepEqual(surfaceSnapshot(sessionId), beforeStale, 'a stale-intent refusal mutates no pointer/route/effort/token/journal/intent surface');

  // (2) A wrong completed proof: real target recipe, wrong completed thread.
  const thirdSession = 'wp2a-refuse-session-0000-000000000002';
  const third = surfaceDriveRoutedTransition({
    sessionId: thirdSession, transitionId: 'wp2a-refuse-transition-3', sourceThread: `${thirdSession}-source`, targetThread: `${thirdSession}-target`,
    request: { modelId: 'opus', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: thirdSession, providerSessionId: `${thirdSession}-source`, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  const beforeWrongProof = surfaceSnapshot(thirdSession);
  const wrongProof = db.commitCodingModelTransition(surfaceRoutedCommitInput(third, { completedThreadId: `${thirdSession}-wrong-thread` }));
  assert.equal(wrongProof.committed, false, 'a wrong completed proof never partially commits');
  assert.deepEqual(surfaceSnapshot(thirdSession), beforeWrongProof, 'no partial intent update, route, effort, token or pointer change');

  // (2b) The actual input effort action must AGREE with the immutable approval.effortAction.
  const disagreeing = db.commitCodingModelTransition(surfaceRoutedCommitInput(third, { effort: 'max' }));
  assert.equal(disagreeing.committed, false, 'an input effort that contradicts the accepted effective action is refused');
  // The EARLY effort conflict returns the complete approved refusal shape — the journal
  // revision AND the validated current intent revision/document — not just a bare committed/code pair.
  assert.equal(disagreeing.code, 'model_effort_changed', 'the contradiction is the typed effort conflict');
  assert.equal(disagreeing.revision, third.awaitingRevision, 'the refusal reports the JOURNAL revision');
  assert.equal(disagreeing.intent_revision, 0, 'the approved intent revision is reported on the early effort refusal too');
  assert.equal(disagreeing.intent, null, 'the validated current intent document is reported (this session has none)');
  assert.deepEqual(Object.keys(disagreeing).sort(), ['code', 'committed', 'intent', 'intent_revision', 'revision'],
    'the early effort refusal carries the same complete shape as every other typed conflict');
  assert.deepEqual(surfaceSnapshot(thirdSession), beforeWrongProof, 'a contradictory effort input changes nothing');
  const omittedEffort = db.commitCodingModelTransition(surfaceRoutedCommitInput(third, { effort: undefined }));
  assert.equal(omittedEffort.committed, false, 'an OMITTED input effort that disagrees with an accepted set is refused too');
  assert.equal(omittedEffort.code, 'model_effort_changed', 'an omitted input is `none`, which contradicts an accepted set');
  assert.equal(omittedEffort.intent_revision, 0);
  assert.equal(omittedEffort.intent, null);
  assert.deepEqual(surfaceSnapshot(thirdSession), beforeWrongProof, 'an omitted contradictory effort input changes nothing');

  // (3) A malformed new approval is refused at the claim boundary and writes nothing at all.
  const malformedSession = 'wp2a-refuse-session-0000-000000000003';
  surfaceCreateSession({ sessionId: malformedSession, thread: `${malformedSession}-thread` });
  const baseApproval = surfaceApproval({ ctmSessionId: malformedSession, providerSessionId: `${malformedSession}-thread`, processGeneration: 1 });
  const malformed = [
    ['an array instead of an object', [baseApproval]],
    ['an unknown key', { ...baseApproval, nativeActor: 'human' }],
    ['a missing version', (({ version, ...rest }) => rest)(baseApproval)],
    ['a wrong authority', { ...baseApproval, authority: 'correlated-native-action' }],
    ['an operation that disagrees with effortOnly', { ...baseApproval, operation: 'effort-only' }],
    ['a set effort action without a level', { ...baseApproval, effortAction: { action: 'set', value: null } }],
    ['a none effort action with a level', { ...baseApproval, effortAction: { action: 'none', value: 'high' } }],
    ['a fractional expected revision', { ...baseApproval, expectedIntentRevision: 1.5 }],
    ['a negative expected revision', { ...baseApproval, expectedIntentRevision: -1 }],
    ['an unsafe expected revision', { ...baseApproval, expectedIntentRevision: Number.MAX_SAFE_INTEGER + 2 }],
    ['a non-finite expected revision', { ...baseApproval, expectedIntentRevision: Number.POSITIVE_INFINITY }],
    ['a NaN expected revision', { ...baseApproval, expectedIntentRevision: Number.NaN }],
    ['a malformed owner tuple', { ...baseApproval, sourceOwner: { ctmSessionId: malformedSession, agentType: 'gemini', providerSessionId: '', processGeneration: -1 } }],
    ['an oversized payload', { ...baseApproval, clientRequestId: 'r'.repeat(5000) }],
    ['a malformed action id', { ...baseApproval, userActionId: 'not-a-uuid' }],
    ['an empty client request id', { ...baseApproval, clientRequestId: '' }],
  ];
  malformed.forEach(([label, approval], index) => {
    const transitionId = `wp2a-refuse-malformed-${index}`;
    const outcome = surfaceOutcome(() => db.beginCodingModelTransition({
      transitionId, ctmSessionId: malformedSession, sourceGeneration: 1, targetGeneration: 2,
      sourceRecipeId: `${transitionId}:source`,
      sourceRecipe: { id: `${transitionId}:source`, sessionId: malformedSession, providerThreadId: `${malformedSession}-thread`, harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
      targetRecipeId: `${transitionId}:target`,
      targetRecipe: { id: `${transitionId}:target`, sessionId: malformedSession, providerThreadId: `${malformedSession}-thread`, harness: 'claude-code', processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
      request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false, approval },
    }));
    surfaceAssertRefused(outcome, label);
    assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT transition_id FROM coding_model_transitions WHERE transition_id=?').get(transitionId), undefined,
      `${label} writes no journal row`);
  });
  // A malformed REQUEST model (not just a malformed approval) is refused with the same zero writes.
  const malformedModel = surfaceOutcome(() => db.beginCodingModelTransition({
    transitionId: 'wp2a-refuse-malformed-model', ctmSessionId: malformedSession, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: 'wp2a-refuse-malformed-model:source',
    sourceRecipe: { id: 'wp2a-refuse-malformed-model:source', sessionId: malformedSession, providerThreadId: `${malformedSession}-thread`, harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
    targetRecipeId: 'wp2a-refuse-malformed-model:target',
    targetRecipe: { id: 'wp2a-refuse-malformed-model:target', sessionId: malformedSession, providerThreadId: `${malformedSession}-thread`, harness: 'claude-code', processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null },
    request: { modelId: 'not a model!', effort: null, scope: 'session', effortOnly: false, approval: baseApproval },
  }));
  surfaceAssertRefused(malformedModel, 'a malformed request model');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT transition_id FROM coding_model_transitions WHERE transition_id=?').get('wp2a-refuse-malformed-model'), undefined,
    'a malformed request model writes no journal row (a queued row with no intent would otherwise pass)');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT COUNT(*) AS n FROM coding_model_transitions WHERE ctm_session_id=?').get(malformedSession).n, 0,
    'not one malformed claim reached the journal');
  assert.deepEqual(db.getSessionModelIntent(malformedSession), { revision: 0, intent: null }, 'malformed approvals never manufacture intent');
  assert.equal(surfaceRawIntent(malformedSession), null);
});

test('a late transactional failure rolls the intent write back with route/effort/token/startup/journal', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-rollback-session-0000-000000000001';
  const sourceThread = `${sessionId}-source`;
  const targetThread = `${sessionId}-target`;
  const fixture = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-rollback-transition-1', sourceThread, targetThread,
    forkTo: targetThread,
    request: { modelId: 'opus', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  const before = surfaceSnapshot(sessionId);
  assert.equal(before.journal.find((row) => row.transition_id === fixture.transitionId).state, 'awaiting_turn', 'the fixture really is mid-transition');
  const transitions = db.dbFor('coding_model_transitions');
  // A deterministic late SQL failure AFTER the intent writer has had its chance: the final
  // committed-state update aborts, so every write in the same core transaction must roll back.
  transitions.exec(`CREATE TRIGGER wp2a_late_commit_abort BEFORE UPDATE ON coding_model_transitions
    WHEN NEW.state='committed' AND NEW.transition_id='${fixture.transitionId}'
    BEGIN SELECT RAISE(ABORT,'wp2a-late-commit'); END`);
  try {
    const error = surfaceThrown(() => db.commitCodingModelTransition(surfaceRoutedCommitInput(fixture)));
    assert.match(String(error.message), /wp2a-late-commit/, 'the fixture failure is the intended late transaction abort');
  } finally {
    transitions.exec('DROP TRIGGER IF EXISTS wp2a_late_commit_abort');
  }
  assert.deepEqual(surfaceSnapshot(sessionId), before,
    'rollback restores intent, journal state/revision/request, startup args, agent mappings, route, effort, active token, staged token and outbox');
  assert.equal(db.getCodingModelTransition(fixture.transitionId).state, 'awaiting_turn');
  assert.equal(db.getCodingModelTransitionStagedToken({ ctmSessionId: sessionId, transitionId: fixture.transitionId, generation: fixture.targetGeneration }).token,
    fixture.stagedToken, 'the staged token is restored, so a later legitimate commit can still confirm');
  assert.equal(db.getSessionLeadToken(sessionId).token, `ctml_${'1'.repeat(32)}`, 'the active token was never promoted');
  assert.deepEqual(JSON.parse(db.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id=?').get(sessionId).args),
    ['--resume', sourceThread], 'the startup pointer still identifies the source thread');
});

test('divergence refuses, explicit repair advances, a consistent pair no-ops, and an unknown prior effort never imports a legacy row', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-effort-session-0000-000000000001';
  const T1 = `${sessionId}-thread-1`;
  const T2 = `${sessionId}-thread-2`;
  const first = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-effort-transition-1', sourceThread: T1, targetThread: T2,
    request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T1, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  const firstCommit = db.commitCodingModelTransition(surfaceRoutedCommitInput(first));
  assert.equal(firstCommit.committed, true);
  assert.equal(firstCommit.intent.selection, 'sonnet', 'the requested alias is preserved, not the serving wire model');
  assert.equal(firstCommit.intent.effort, 'high');
  const approvedRouteId = firstCommit.intent.routeId;

  const effortOnly = (transitionId, generation, effort, effortAction, expectedIntentRevision) => surfaceDriveNativeTransition({
    sessionId, transitionId, generation, thread: T2,
    request: { modelId: 'sonnet', effort, scope: 'session', effortOnly: true },
    approval: {
      ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T2, processGeneration: generation, operation: 'effort-only', effortAction }),
      expectedIntentRevision,
    },
  });

  // (1) A prior KNOWN nonnull approved effort diverging from the ACTUAL effective row, with an
  // immutable `none` action, is refused with the finalized effort code — NOT a revision conflict.
  // The interference below simulates the execution side (a legacy/other-path row), never an approval
  // API: no public writer may change approved intent.
  db.dbFor('session_lead_effort').prepare('UPDATE session_lead_effort SET effort=?, updated_at=? WHERE ctm_session_id=?')
    .run('low', new Date(0).toISOString(), sessionId);
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'low', 'the fixture really diverges the execution row from the approved high');
  const diverging = effortOnly('wp2a-effort-transition-2', 2, null, { action: 'none', value: null }, 1);
  const beforeDivergence = surfaceSnapshot(sessionId);
  const divergenceCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(diverging));
  assert.equal(divergenceCommit.committed, false, 'a divergent actual effort cannot be confirmed with an immutable none');
  assert.equal(divergenceCommit.code, 'model_effort_changed');
  assert.notEqual(divergenceCommit.code, 'model_revision_changed', 'the intent revision itself has NOT changed, so the revision code would be wrong');
  assert.equal(divergenceCommit.intent_revision, 1, 'the intent revision is reported unchanged');
  assert.deepEqual(surfaceSnapshot(sessionId), beforeDivergence,
    'a refused divergence writes nothing to intent/journal/route/effort/token/startup/outbox');
  // Release the still-active request through a REAL phase edge before the next request.
  assert.equal(db.advanceCodingModelTransition({
    transitionId: diverging.transitionId, expectedRevision: diverging.awaitingRevision,
    expectedGeneration: diverging.sourceGeneration, state: 'cancelled',
  }).changed, true, 'the refused request is cancelled through the real phase edge');

  // (2) An EXPLICIT set/high repairs the divergence and MUST advance revision/action metadata even
  // though 'high' is already the approved value.
  const repair = effortOnly('wp2a-effort-transition-3', 3, 'high', { action: 'set', value: 'high' }, 1);
  const beforeRepair = db.getSessionModelIntent(sessionId);
  const repairCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(repair, { effort: 'high' }));
  assert.equal(repairCommit.committed, true);
  assert.equal(repairCommit.intent_revision, 2, 'an explicit repair advances the intent revision');
  assert.notDeepEqual(db.getSessionModelIntent(sessionId), beforeRepair, 'the action metadata is not identical to the pre-repair intent');
  assert.equal(repairCommit.intent.effort, 'high');
  assert.equal(repairCommit.intent.selection, 'sonnet', 'effort-only keeps the approved alias');
  assert.equal(repairCommit.intent.selectionKind, 'alias');
  assert.equal(repairCommit.intent.routeId, approvedRouteId, 'an effort-only change never rewrites the approved route');
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'high', 'the execution row is repaired to the approved value');

  // (3) With BOTH sides consistent, the same pair is the true full intent no-op; the journal commits.
  const consistent = effortOnly('wp2a-effort-transition-4', 4, 'high', { action: 'set', value: 'high' }, 2);
  const beforeNoop = db.getSessionModelIntent(sessionId);
  const consistentCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(consistent, { effort: 'high' }));
  assert.equal(consistentCommit.committed, true, 'the explicit effort request is still recorded by the journal');
  assert.equal(consistentCommit.intent_revision, 2);
  assert.deepEqual(db.getSessionModelIntent(sessionId), beforeNoop, 'a consistent approved/actual pair does not churn revision or action metadata');

  // (4) A genuine value change advances the intent revision and the execution row.
  const setLow = effortOnly('wp2a-effort-transition-5', 5, 'low', { action: 'set', value: 'low' }, 2);
  const setLowCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(setLow, { effort: 'low' }));
  assert.equal(setLowCommit.committed, true);
  assert.equal(setLowCommit.intent_revision, 3);
  assert.equal(setLowCommit.intent.effort, 'low');
  assert.equal(setLowCommit.intent.selection, 'sonnet');
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'low', 'the committed intent agrees with the ACTUAL session_lead_effort row');

  // (4b) ABSENCE of the execution row is effective '': the same immutable `none` is refused against
  // the approved 'low', and an explicit set/low then repairs the divergence.
  db.dbFor('session_lead_effort').prepare('DELETE FROM session_lead_effort WHERE ctm_session_id=?').run(sessionId);
  assert.equal(db.getSessionLeadEffort(sessionId), null, 'the fixture really removes the execution row (effective "")');
  const absent = effortOnly('wp2a-effort-transition-6', 6, null, { action: 'none', value: null }, 3);
  const beforeAbsent = surfaceSnapshot(sessionId);
  const absentCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(absent));
  assert.equal(absentCommit.committed, false);
  assert.equal(absentCommit.code, 'model_effort_changed', 'an absent execution row is effective "", not "unchanged"');
  assert.equal(absentCommit.intent_revision, 3);
  assert.deepEqual(surfaceSnapshot(sessionId), beforeAbsent, 'the refused absent-row divergence writes nothing');
  assert.equal(db.advanceCodingModelTransition({
    transitionId: absent.transitionId, expectedRevision: absent.awaitingRevision,
    expectedGeneration: absent.sourceGeneration, state: 'cancelled',
  }).changed, true, 'the refused absent-row request is cancelled through the real phase edge');
  const repairLow = effortOnly('wp2a-effort-transition-7', 7, 'low', { action: 'set', value: 'low' }, 3);
  const repairLowCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(repairLow, { effort: 'low' }));
  assert.equal(repairLowCommit.committed, true, 'an explicit set repairs the absent execution row');
  assert.equal(repairLowCommit.intent_revision, 4, 'the repair advances the intent revision');
  assert.equal(repairLowCommit.intent.effort, 'low');
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'low');

  // (5) `none` preserves the prior approved effort when the execution row agrees.
  const none = effortOnly('wp2a-effort-transition-8', 8, null, { action: 'none', value: null }, 4);
  const noneCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(none));
  assert.equal(noneCommit.committed, true);
  assert.equal(noneCommit.intent.effort, 'low', 'none preserves the prior approved effort');
  assert.equal(noneCommit.intent_revision, 4);
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'low');

  // (6) `delete` (explicit model default) sets intent effort to '' and removes the effort row.
  const del = effortOnly('wp2a-effort-transition-9', 9, null, { action: 'delete', value: null }, 4);
  const delCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(del, { effort: null }));
  assert.equal(delCommit.committed, true);
  assert.equal(delCommit.intent_revision, 5);
  assert.equal(delCommit.intent.effort, '', 'delete stores the explicit model default, not null and not a drop-to-none');
  assert.equal(delCommit.intent.selection, 'sonnet');
  assert.equal(db.getSessionLeadEffort(sessionId), null, 'the session_lead_effort row is removed with the accepted delete');
  assert.equal(db.getSessionModelIntent(sessionId).intent.effort, '', 'recovery reads the persisted effective action, not a recomputation');

  // (7) A prior UNKNOWN effort (null) with `none` stays unknown: a legacy execution row is never
  // imported into approved intent, and a consistent null/null pair is a no-op.
  const unknownId = 'wp2a-effort-unknown-0000-000000000001';
  const unknownThread = `${unknownId}-thread`;
  surfaceCreateSession({ sessionId: unknownId, thread: unknownThread });
  db.setSessionLeadEffort(unknownId, 'claude', 'high');
  assert.equal(db.getSessionLeadEffort(unknownId).effort, 'high', 'the fixture really carries a legacy execution-only effort row');
  const unknownFirst = surfaceDriveNativeTransition({
    sessionId: unknownId, transitionId: 'wp2a-effort-unknown-transition-1', generation: 1, thread: unknownThread,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: unknownId, providerSessionId: unknownThread, processGeneration: 1,
      effortAction: { action: 'none', value: null },
    }),
  });
  const unknownFirstCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(unknownFirst));
  assert.equal(unknownFirstCommit.committed, true);
  assert.equal(unknownFirstCommit.intent.selection, 'opus');
  assert.equal(unknownFirstCommit.intent.effort, null, 'an unknown prior effort stays null: the legacy execution row is never imported');
  assert.equal(db.getSessionLeadEffort(unknownId).effort, 'high', 'the legacy execution row itself is untouched by approved intent');
  const unknownSecond = surfaceDriveNativeTransition({
    sessionId: unknownId, transitionId: 'wp2a-effort-unknown-transition-2', generation: 2, thread: unknownThread,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: true },
    approval: {
      ...surfaceApproval({
        ctmSessionId: unknownId, providerSessionId: unknownThread, processGeneration: 2,
        operation: 'effort-only', effortAction: { action: 'none', value: null },
      }),
      expectedIntentRevision: 1,
    },
  });
  const beforeUnknownNoop = db.getSessionModelIntent(unknownId);
  const unknownSecondCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(unknownSecond));
  assert.equal(unknownSecondCommit.committed, true);
  assert.equal(unknownSecondCommit.intent.effort, null, 'none keeps the unknown prior effort unknown');
  assert.equal(unknownSecondCommit.intent_revision, 1);
  assert.deepEqual(db.getSessionModelIntent(unknownId), beforeUnknownNoop);

  // (8) Effort-only with NO prior approved intent keeps the intent absent at revision0 — even though
  // the explicit session_lead_effort behavior is retained.
  const freshId = 'wp2a-effort-fresh-0000-000000000001';
  surfaceCreateSession({ sessionId: freshId, thread: `${freshId}-thread` });
  const fresh = surfaceDriveNativeTransition({
    sessionId: freshId, transitionId: 'wp2a-effort-fresh-transition-1', generation: 1, thread: `${freshId}-thread`,
    request: { modelId: 'opus', effort: 'max', scope: 'session', effortOnly: true },
    approval: surfaceApproval({ ctmSessionId: freshId, providerSessionId: `${freshId}-thread`, processGeneration: 1, operation: 'effort-only', effortAction: { action: 'set', value: 'max' } }),
  });
  const freshCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(fresh, { effort: 'max' }));
  assert.equal(freshCommit.committed, true);
  assert.equal(db.getSessionLeadEffort(freshId).effort, 'max', 'existing explicit effort behavior is preserved');
  assert.deepEqual(db.getSessionModelIntent(freshId), { revision: 0, intent: null }, 'an effort action alone never manufactures approval');
  assert.equal(surfaceRawIntent(freshId), null, 'no approved row is invented from the observed/routed model');
});

test('advance/fork keep the approved source precondition byte-equivalent and cannot smuggle a contradictory source tuple', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-fork-session-0000-000000000001';
  const sourceThread = `${sessionId}-source`;
  const targetThread = `${sessionId}-target`;
  const forkedThread = `${sessionId}-forked`;
  const approval = surfaceApproval({ ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1, effortAction: { action: 'set', value: 'high' } });
  const fixture = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-fork-transition-1', sourceThread, targetThread, forkTo: forkedThread,
    request: { modelId: 'opusplan', effort: 'high', scope: 'session', effortOnly: false }, approval,
  });
  const forked = db.getCodingModelTransition(fixture.transitionId);
  assert.deepEqual(forked.request.approval, approval, 'fork/advance leave the approval snapshot byte-equivalent');
  assert.equal(forked.request.approval.sourceOwner.providerSessionId, sourceThread, 'the immutable precondition stays the SOURCE, never the forked target');
  assert.equal(forked.request.approval.expectedIntentRevision, 0);
  assert.equal(forked.request.approval.clientRequestId, SURFACE_CLIENT_REQUEST_ID);
  assert.equal(forked.request.approval.userActionId, SURFACE_USER_ACTION_ID);
  assert.deepEqual(forked.request.approval.effortAction, { action: 'set', value: 'high' });
  assert.deepEqual(forked.source_recipe, fixture.sourceRecipe, 'the fork changes only legitimate target recipe/token thread ownership');
  assert.equal(forked.target_recipe.providerThreadId, forkedThread);
  assert.notEqual(forked.target_recipe.providerThreadId, forked.source_recipe.providerThreadId);
  assert.equal(db.getCodingModelTransitionStagedToken({ ctmSessionId: sessionId, transitionId: fixture.transitionId, generation: fixture.targetGeneration })
    .provider_thread_id, forkedThread, 'the staged token follows the legitimate forked target thread');

  // An advance that tries to replace the source tuple with a different thread must not mutate the
  // approved journal (the precondition is the captured source owner, not "whatever is current").
  const contradictory = surfaceOutcome(() => db.advanceCodingModelTransition({
    transitionId: fixture.transitionId, expectedRevision: fixture.awaitingRevision, expectedGeneration: 1, state: 'cancelled',
    sourceRecipe: { ...fixture.sourceRecipe, providerThreadId: 'wp2a-contradictory-thread' },
  }));
  const afterAttempt = db.getCodingModelTransition(fixture.transitionId);
  assert.equal(afterAttempt.source_recipe.providerThreadId, sourceThread, 'advance cannot smuggle a contradictory source tuple into an approved journal');
  assert.deepEqual(afterAttempt.request.approval, approval);
  if (contradictory.returned) assert.equal(contradictory.value.changed, false, 'a contradictory source-tuple advance is refused, not applied');

  // A real mapped TARGET owner is the live model-state owner — the commit must still compare the
  // approval against the captured SOURCE recipe, not merely reject because the owner moved.
  db.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,provider_resume_id)
    VALUES (?,?,?,?) ON CONFLICT(agent_session_id) DO UPDATE SET ctm_session_id=excluded.ctm_session_id`)
    .run(forkedThread, sessionId, 'claude', forkedThread);
  const foreign = db.bindCodingSessionModelState({
    ctmSessionId: sessionId, agentType: 'claude', providerSessionId: forkedThread, processGeneration: fixture.targetGeneration,
  });
  assert.equal(foreign.changed, true, 'the fixture really establishes the target generation as the live model-state owner');
  const committed = db.commitCodingModelTransition(surfaceRoutedCommitInput(fixture));
  assert.equal(committed.committed, true, 'a live TARGET owner does not invalidate the approved SOURCE precondition');
  assert.equal(committed.intent.selection, 'opusplan');
  assert.equal(committed.intent.selectionKind, 'policy');
  assert.equal(committed.intent.routeId, fixture.targetRouteId);
});

test('native observations and failed/cancelled/legacy transitions never create or change approved intent', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-evidence-session-0000-000000000001';
  const T1 = `${sessionId}-thread-1`;
  const T2 = `${sessionId}-thread-2`;
  const first = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-evidence-transition-1', sourceThread: T1, targetThread: T2,
    request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T1, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  assert.equal(db.commitCodingModelTransition(surfaceRoutedCommitInput(first)).committed, true);
  const approved = db.getSessionModelIntent(sessionId);
  assert.equal(approved.revision, 1);

  // The LAST OBSERVED model turning into another value is evidence, never approval. Binding alone
  // is NOT an observation proof, so this drives the REAL persist path with a valid native selection
  // fact (an actor-unknown PostModelSwitch hook) for the exact owner tuple.
  const observed = db.bindCodingSessionModelState({
    ctmSessionId: sessionId, agentType: 'claude', providerSessionId: T2, processGeneration: 9,
  });
  assert.equal(observed.changed, true, 'the fixture really establishes the owner tuple');
  // A session with no prior model-state row binds at revision 0 (the existing canonical store
  // contract), so the FIRST durable fact below is the one that advances it to revision 1.
  assert.equal(observed.revision, 0);
  const persisted = db.persistCodingSessionModelObservation(observed.revision, {
    ctmSessionId: sessionId, agentType: 'claude', providerSessionId: T2, processGeneration: 9,
    kind: 'selection', value: 'claude-opus-4-8', providerId: null, selectionKind: 'concrete',
    effort: null, source: 'hook:PostModelSwitch', sourceRevision: null, observedAtMs: 100, outcome: null,
  });
  assert.equal(persisted.changed, true, 'the fixture really persists a durable native model fact');
  assert.equal(persisted.revision, 1, 'the durable model-state revision advanced from the bound revision 0');
  assert.equal(db.getCodingSessionModelState(sessionId).selection.value, 'claude-opus-4-8',
    'the observed native model really landed in durable model state');
  assert.deepEqual(db.getSessionModelIntent(sessionId), approved, 'a native model-state observation never changes approved intent');
  assert.equal(surfaceRawIntent(sessionId).revision, 1);

  // A failed transition keeps the prior approval.
  const failed = surfaceDriveNativeTransition({
    sessionId, transitionId: 'wp2a-evidence-transition-failed', generation: 9, thread: T2,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: { ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T2, processGeneration: 9 }), expectedIntentRevision: 1 },
  });
  assert.equal(db.advanceCodingModelTransition({
    transitionId: failed.transitionId, expectedRevision: 4, expectedGeneration: 9, state: 'failed', reason: 'target_start_failed',
  }).changed, true);
  assert.deepEqual(db.getSessionModelIntent(sessionId), approved, 'a failed transition retains the previous committed intent');

  // A cancelled transition keeps the prior approval.
  const cancelled = surfaceDriveNativeTransition({
    sessionId, transitionId: 'wp2a-evidence-transition-cancelled', generation: 9, thread: T2,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: { ...surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T2, processGeneration: 9 }), expectedIntentRevision: 1 },
  });
  assert.equal(db.advanceCodingModelTransition({
    transitionId: cancelled.transitionId, expectedRevision: 4, expectedGeneration: 9, state: 'cancelled',
  }).changed, true);
  assert.deepEqual(db.getSessionModelIntent(sessionId), approved, 'a cancelled transition retains the previous committed intent');

  // A legacy journal with NO approval keeps its existing success semantics but can never
  // manufacture or change an approved intent row.
  const legacy = surfaceDriveNativeTransition({
    sessionId, transitionId: 'wp2a-evidence-transition-legacy', generation: 9, thread: T2,
    request: { modelId: 'legacy-model', effort: null, scope: 'session', effortOnly: false }, approval: null,
  });
  assert.equal(db.getCodingModelTransition(legacy.transitionId).request.approval, undefined, 'the legacy journal really carries no approval');
  const legacyCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(legacy, { clearRoute: false }));
  assert.equal(legacyCommit.committed, true, 'legacy transitions keep their existing committed/revision shape');
  assert.equal(legacyCommit.revision, legacy.awaitingRevision + 1);
  if ('intent_revision' in legacyCommit) {
    assert.equal(legacyCommit.intent_revision, 1, 'a legacy journal reports the EXISTING revision, never a new one');
    assert.deepEqual(legacyCommit.intent, approved.intent, 'a legacy journal never invents approval metadata');
  }
  assert.deepEqual(db.getSessionModelIntent(sessionId), approved);
  assert.equal(surfaceRawIntent(sessionId).revision, 1);
});

test('a CTM_DB_DOMAIN_SPLIT=0 boot ensures only the intent table and never fabricates the v49 journal', async () => {
  const savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const savedTemplateRoot = process.env.CTM_TEST_TEMPLATE_ROOT;
  const savedDataDir = process.env.CTM_DATA_DIR;
  // A PRIVATE template root: the flag-off topology is not the shared template's topology
  // (temp-db.js namespaces templates by topology), and it lives under os.tmpdir() only.
  const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp2a-flagoff-template-'));
  const dbModulePath = require.resolve('../db');
  const previousCacheEntry = require.cache[dbModulePath];
  let coldDb = null;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    process.env.CTM_TEST_TEMPLATE_ROOT = templateRoot;
    // A SEPARATE db.js instance: tempDb.withClonedDb() closes its own module handle at the end and
    // the file-level before-hook clone must stay open for every other case in this file.
    delete require.cache[dbModulePath];
    coldDb = require('../db');
    await tempDb.withClonedDb(async (opened, dir) => {
      const base = coldDb.getDb();
      assert.equal(opened, base, 'withClonedDb hands back the module handle it opened');
      assert.equal(coldDb.getSchemaVersion(), 17, 'CTM_DB_DOMAIN_SPLIT=0 never stamps 18, so no post-v18 ladder step ran');
      assert.equal(coldDb.dbFor('session_model_intent'), base, 'flag off: the intent table routes at the base handle');
      assert.equal(typeof coldDb.getSessionModelIntent, 'function', 'the bounded intent getter must exist on a cold flag-off boot');
      assert.deepEqual(coldDb.getSessionModelIntent('wp2a-cold-session'), { revision: 0, intent: null }, 'a cold boot reports successful absence');
      const declared = base.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_model_intent'").get();
      assert.ok(declared, 'the boot ensure creates the intent table even though the v49 ladder step never ran');
      assert.match(declared.sql, /STRICT/i);
      assert.equal(base.prepare("SELECT strict FROM pragma_table_list WHERE name='session_model_intent' AND type='table'").get().strict, 1);
      assert.equal(base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coding_model_transitions'").get(), undefined,
        'a cold17 boot must not fabricate v49 journal support as a side effect of the intent ensure');
      assert.equal(coldDb.getSchemaVersion(), 17, 'the ensure stamps no version');

      // A restart of the SAME file keeps 17 and the same schema object.
      process.env.CTM_DATA_DIR = dir;
      assert.equal(tempDb.restartClonedDb(coldDb, path.join(dir, 'task-manager.db')), coldDb.getDb());
      assert.equal(coldDb.getSchemaVersion(), 17, 'a flag-off restart still never stamps 18');
      assert.equal(coldDb.dbFor('session_model_intent'), coldDb.getDb());

      // A SQL-seeded VALID row here is explicitly LABELED legacy retention — it is NOT evidence of a
      // newly approved action at schema 17 (cold17 new approval requires a real journal, which does
      // not exist on this topology).
      // The real parent row is created first: the schema carries a cascading ctm_sessions FK and the
      // real base handle enforces foreign_keys=ON, so a parentless seed would not be a valid fixture.
      coldDb.getDb().prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)')
        .run('wp2a-cold-session', 'claude', 'Cold retention');
      coldDb.getDb().prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
        .run('wp2a-cold-session', 1, surfaceIntentJson(1));
      const seeded = coldDb.getDb().prepare('SELECT ctm_session_id,revision,intent_json FROM session_model_intent').all();
      assert.deepEqual(seeded, [{ ctm_session_id: 'wp2a-cold-session', revision: 1, intent_json: surfaceIntentJson(1) }]);
      assert.equal(coldDb.getDb().prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id=?').get('wp2a-cold-session').n, 1,
        'the retention row really has its FK parent');

      // A further boot/ensure preserves it byte-for-byte and never invents another row.
      process.env.CTM_DATA_DIR = dir;
      assert.equal(tempDb.restartClonedDb(coldDb, path.join(dir, 'task-manager.db')), coldDb.getDb());
      assert.equal(coldDb.getSchemaVersion(), 17);
      assert.deepEqual(coldDb.getDb().prepare('SELECT ctm_session_id,revision,intent_json FROM session_model_intent').all(),
        [{ ctm_session_id: 'wp2a-cold-session', revision: 1, intent_json: surfaceIntentJson(1) }],
        'replay preserves a retained valid row without reinterpreting it as new approval');
      assert.deepEqual(coldDb.getSessionModelIntent('wp2a-cold-session'), { revision: 1, intent: JSON.parse(surfaceIntentJson(1)) });
    }, { dbModule: coldDb });
  } finally {
    if (previousCacheEntry) require.cache[dbModulePath] = previousCacheEntry;
    else delete require.cache[dbModulePath];
    if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
    if (savedTemplateRoot === undefined) delete process.env.CTM_TEST_TEMPLATE_ROOT; else process.env.CTM_TEST_TEMPLATE_ROOT = savedTemplateRoot;
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(templateRoot, { recursive: true, force: true });
  }
});

test('a restored immutable delete action commits without copying the prior effort, and a malformed persisted approval is refused', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');

  // --- (a) A NEW selection whose accepted plan drops an unsupported prior effort -----------
  const sessionId = 'wp2a-recovery-session-0000-000000000001';
  const T1 = `${sessionId}-thread-1`;
  const T2 = `${sessionId}-thread-2`;
  const T3 = `${sessionId}-thread-3`;
  const first = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-recovery-transition-1', sourceThread: T1, targetThread: T2,
    request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: sessionId, providerSessionId: T1, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
  });
  const firstCommit = db.commitCodingModelTransition(surfaceRoutedCommitInput(first));
  assert.equal(firstCommit.committed, true);
  assert.equal(firstCommit.intent.effort, 'high', 'the prior approved intent really carries a supported-at-the-time effort');
  assert.equal(db.getSessionLeadEffort(sessionId).effort, 'high');

  // The accepted plan for the NEW selection drops that effort: request.effort is OMITTED (null) and
  // the immutable accepted action is `delete`. The NEW target is deliberately a DIFFERENT
  // route/wire/profile/facts so a copied prior route/selection is visible: the source identity stays
  // the first confirmed target (profile/facts included), while the target gets its own deployment.
  const secondRouteId = 'wp2a-recovery-route-2';
  const secondWireModel = 'wp2a-recovery-wire-model-2';
  const secondProfile = surfaceSha256(`${sessionId}:profile-2`);
  const secondFacts = surfaceSha256(`${sessionId}:facts-2`);
  const second = surfaceDriveRoutedTransition({
    sessionId, transitionId: 'wp2a-recovery-transition-2', createSession: false, seedOwner: false,
    sourceGeneration: 2, targetGeneration: 3, sourceThread: T2, targetThread: T3,
    sourceRouteId: first.targetRouteId, sourceWireModel: first.targetWireModel,
    sourceProfileFingerprint: first.profileFingerprint, sourceFactsRevision: first.factsRevision,
    targetRouteId: secondRouteId, targetWireModel: secondWireModel,
    profileFingerprint: secondProfile, factsRevision: secondFacts,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: {
      ...surfaceApproval({
        ctmSessionId: sessionId, providerSessionId: T2, processGeneration: 2,
        effortAction: { action: 'delete', value: null },
      }),
      expectedIntentRevision: 1,
    },
  });
  assert.notEqual(secondRouteId, first.targetRouteId, 'the fixture really uses a distinguishable new target route');

  // Reread the ACTUAL journal (what recovery hands back) — the immutable action survives unmodified.
  const restored = db.getCodingModelTransition(second.transitionId);
  assert.deepEqual(restored.request.approval.effortAction, { action: 'delete', value: null },
    'the accepted immutable action survives the journal round-trip');
  assert.equal(restored.request.effort, null, 'omitted effort stays null, never collapsed to the explicit default');
  assert.equal(restored.request.approval.expectedIntentRevision, 1);
  assert.equal(restored.state, 'awaiting_turn');

  // Commit from the RESTORED snapshot, with the matching actual delete input (`null`).
  const recoveredCommit = db.commitCodingModelTransition({
    transitionId: restored.transition_id,
    expectedRevision: restored.revision,
    expectedGeneration: restored.source_generation,
    targetGeneration: restored.target_generation,
    targetRecipeId: restored.target_recipe_id,
    profileFingerprint: restored.profile_fingerprint,
    factsRevision: restored.target_recipe.factsRevision,
    completedTurnId: `${sessionId}:recovered-turn`,
    completedThreadId: restored.target_recipe.providerThreadId,
    completedGeneration: restored.target_generation,
    completedRouteId: restored.target_recipe.routeId,
    completedProfileFingerprint: restored.profile_fingerprint,
    promoteStagedToken: true,
    route: {
      agent: 'claude', routeId: restored.target_recipe.routeId, model: restored.target_recipe.wireModelId,
      display: 'Recovered Target', contextWindow: 1000000, factsRevision: restored.target_recipe.factsRevision,
    },
    effort: null,
    agent: 'claude',
  });
  assert.equal(recoveredCommit.committed, true, 'the restored snapshot commits');
  assert.equal(recoveredCommit.intent_revision, 2);
  // This is a NEW set-selection request (modelId 'opus'), so the recovered intent carries the
  // RESTORED request's selection and the NEW target route — only an effort-only action preserves the
  // previous selection/route.
  assert.equal(recoveredCommit.intent.selection, 'opus', 'the restored request selection is committed');
  assert.equal(recoveredCommit.intent.selectionKind, 'alias');
  assert.notEqual(recoveredCommit.intent.selection, firstCommit.intent.selection, 'the previous selection is not copied for a new selection');
  assert.equal(recoveredCommit.intent.routeId, secondRouteId, 'the NEW target recipe route is committed');
  assert.notEqual(recoveredCommit.intent.routeId, firstCommit.intent.routeId, 'the previous route is not copied');
  assert.equal(db.getSessionLeadRoute(sessionId).route_id, secondRouteId, 'the real route row follows the new target');
  assert.equal(db.getSessionLeadToken(sessionId).token, second.stagedToken, 'the new target token is promoted');
  assert.equal(recoveredCommit.intent.effort, '', 'the accepted delete stores the explicit model default');
  assert.notEqual(recoveredCommit.intent.effort, firstCommit.intent.effort, 'the old supported effort is NOT copied into the new intent');
  assert.equal(db.getSessionLeadEffort(sessionId), null, 'the real session_lead_effort row is removed');

  // --- (b) A malformed PERSISTED new approval ---------------------------------------------
  const persistedId = 'wp2a-persisted-session-0000-000000000001';
  const persistedThread = `${persistedId}-thread`;
  surfaceCreateSession({ sessionId: persistedId, thread: persistedThread });
  const legacy = surfaceDriveNativeTransition({
    sessionId: persistedId, transitionId: 'wp2a-persisted-legacy', generation: 1, thread: persistedThread,
    request: { modelId: 'legacy-model', effort: null, scope: 'session', effortOnly: false }, approval: null,
  });
  assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(legacy, { clearRoute: false })).committed, true);
  const corrupt = surfaceDriveNativeTransition({
    sessionId: persistedId, transitionId: 'wp2a-persisted-corrupt', generation: 2, thread: persistedThread,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: persistedId, providerSessionId: persistedThread, processGeneration: 2 }),
  });
  // SQL fixture interference: persist a MALFORMED new-format approval in the journal itself.
  const malformedPersisted = {
    ...surfaceApproval({ ctmSessionId: persistedId, providerSessionId: persistedThread, processGeneration: 2 }),
    authority: 'correlated-native-action',
  };
  db.dbFor('coding_model_transitions').prepare('UPDATE coding_model_transitions SET request_json=? WHERE transition_id=?')
    .run(JSON.stringify({ modelId: 'opus', effort: null, scope: 'session', effortOnly: false, approval: malformedPersisted }), corrupt.transitionId);
  const beforeMalformed = surfaceSnapshot(persistedId);

  const got = surfaceOutcome(() => db.getCodingModelTransition(corrupt.transitionId));
  // A returned null/undefined would CONCEAL corrupt durable data as "no journal", so the recovery
  // read must THROW the typed invalid-document error.
  assert.equal(got.returned, false, 'a malformed persisted new approval must throw, never read back as absence or as a snapshot');
  assert.equal(got.error.code, 'session_model_intent_invalid', 'the recovery read fails with the typed invalid document error');
  const refused = surfaceOutcome(() => db.commitCodingModelTransition(surfaceNativeCommitInput(corrupt)));
  if (refused.returned) {
    assert.equal(refused.value.committed, false, 'a malformed persisted approval is refused by commit');
    assert.equal(refused.value.code, 'session_model_intent_invalid', 'the commit refusal carries the typed corruption code, not an unrelated error');
  } else {
    assert.equal(refused.error.code, 'session_model_intent_invalid', 'a thrown commit refusal must be the typed corruption error, not an unrelated SQL/TypeError');
  }
  assert.deepEqual(surfaceSnapshot(persistedId), beforeMalformed, 'a malformed persisted approval mutates nothing');
  // Legacy omission stays explicitly legacy and safe.
  assert.equal(db.getCodingModelTransition(legacy.transitionId).request.approval, undefined, 'a legacy journal still carries no approval');
  assert.equal(db.getCodingModelTransition(legacy.transitionId).state, 'committed');
  assert.deepEqual(db.getSessionModelIntent(persistedId), { revision: 0, intent: null }, 'no intent is invented by either path');
});

test('an approval whose tuple AGREES with the source recipe is still refused when the real thread maps to another CTM session', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const ownerSession = 'wp2a-mapping-session-0000-000000000001';
  const foreignSession = 'wp2a-mapping-session-0000-000000000002';
  const ownerThread = `${ownerSession}-thread`;
  const foreignThread = `${foreignSession}-thread`;
  surfaceCreateSession({ sessionId: ownerSession, thread: ownerThread });
  surfaceCreateSession({ sessionId: foreignSession, thread: foreignThread });
  const before = surfaceSnapshot(ownerSession);
  const transitionId = 'wp2a-mapping-transition-1';
  // approval.sourceOwner and sourceRecipe AGREE (same session id, thread and generation): the ONLY
  // disagreement is the real agent_sessions mapping, which points the thread at ANOTHER CTM session.
  const outcome = surfaceOutcome(() => db.beginCodingModelTransition({
    transitionId, ctmSessionId: ownerSession, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: `${transitionId}:source`,
    sourceRecipe: {
      id: `${transitionId}:source`, sessionId: ownerSession, providerThreadId: foreignThread, harness: 'claude-code',
      processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    targetRecipeId: `${transitionId}:target`,
    targetRecipe: {
      id: `${transitionId}:target`, sessionId: ownerSession, providerThreadId: ownerThread, harness: 'claude-code',
      processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    request: {
      modelId: 'opus', effort: null, scope: 'session', effortOnly: false,
      approval: surfaceApproval({ ctmSessionId: ownerSession, providerSessionId: foreignThread, processGeneration: 1 }),
    },
  }));
  assert.equal(outcome.returned, true, 'a mismatched real mapping is a typed refusal');
  assert.equal(outcome.value.ok, false);
  assert.equal(outcome.value.code, 'model_owner_changed', 'the store must query the REAL mapping, not just compare two equal tuples');
  assert.equal(db.dbFor('coding_model_transitions').prepare('SELECT transition_id FROM coding_model_transitions WHERE transition_id=?').get(transitionId), undefined,
    'no queued journal row is created for a foreign mapping');
  assert.deepEqual(surfaceSnapshot(ownerSession), before, 'nothing on the claiming session is mutated');
  assert.deepEqual(
    db.dbFor('agent_sessions').prepare('SELECT ctm_session_id,provider FROM agent_sessions WHERE agent_session_id=?').get(foreignThread),
    { ctm_session_id: foreignSession, provider: 'claude' },
    'the real mapping is never re-pointed, deleted or adopted to make the claim pass',
  );
});

test('the longest permitted journal transition id and an untrimmed turn id still derive a bounded reference', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');
  const sessionId = 'wp2a-evidence-bounds-session-000000000001';
  const sourceThread = `${sessionId}-source`;
  const targetThread = `${sessionId}-target`;
  // 128 characters: exactly the journal's own bounded transition-id contract.
  const transitionId = `t${'a'.repeat(127)}`;
  assert.equal(transitionId.length, 128);
  assert.match(transitionId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  const completedTurnId = '  turn-with-space  ';
  const fixture = surfaceDriveRoutedTransition({
    sessionId, transitionId, sourceThread, targetThread,
    request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1,
      effortAction: { action: 'set', value: 'high' },
    }),
  });
  const committed = db.commitCodingModelTransition(surfaceRoutedCommitInput(fixture, { completedTurnId }));
  assert.equal(committed.committed, true);
  assert.equal(committed.intent.evidenceId, `transition:${transitionId}:${surfaceSha256(completedTurnId)}`,
    'the turn id is hashed EXACTLY as supplied, never trimmed or normalized');
  assert.equal(committed.intent.evidenceId.includes(surfaceSha256(completedTurnId.trim())), false,
    'a trimmed hash is a different evidence reference and must not be produced');
  assert.ok(Buffer.byteLength(committed.intent.evidenceId, 'utf8') <= 256,
    'the derived evidence reference stays inside the 256-byte bounded reference');
  assert.equal(db.getCodingModelTransition(transitionId).completed_turn_id, completedTurnId);
});

// ---------------------------------------------------------------------------
// Storage corrections. Each case below is a REGRESSION for one
// reviewed defect. No earlier
// assertion is weakened, and the ONLY intent writer exercised is still the confirmed-transition
// helper.
// ---------------------------------------------------------------------------

// The REAL producer shape (lib/lead-model-switch-runtime.js): a genuine approved recipe always
// carries provider/origin/control-adapter/auth/context metadata beside the routing fields. A store
// validator with a narrower whitelist either refuses this outright or silently drops the extra
// fields — both are wrong, so the store reuses the ONE complete bounded journal validator.
function surfaceProducerRecipe({
  id, sessionId, providerThreadId, harness = 'claude-code', processGeneration,
  routeId = null, wireModelId = null, profileFingerprint = null, factsRevision = null, overrides = {},
}) {
  return {
    id, sessionId, providerThreadId, harness,
    providerId: routeId || 'unknown',
    origin: routeId ? 'routed-proxy' : 'native-claude',
    controlAdapterVersion: routeId ? CODEX_CONTROL_ADAPTER : null,
    programVersion: null,
    cyberAccessProgram: null,
    routeTransitionId: routeId ? `${id}:route-transition` : null,
    routeId,
    wireModelId,
    sourceModelId: routeId ? null : 'sonnet',
    processGeneration,
    profileFingerprint,
    factsRevision,
    sourceEffort: null,
    sourceEnvironmentReference: 'captured-empty',
    authReference: routeId ? `route:${routeId}` : 'native-auth:claude',
    approvalPolicyReference: 'host:session-policy',
    compactHash: null,
    contextTokens: 1000000,
    usableContextTokens: null,
    nativeCompactThresholdTokens: null,
    inputTokens: null,
    plannedRequestOutputTokens: 65536,
    outputCapSource: 'route-configured',
    ...overrides,
  };
}

const SURFACE_GEN2_STRICT_DDL = `CREATE TABLE session_model_intent (
  ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
) STRICT`;

test('the commit helper reuses the ONE bounded journal recipe validation and re-proves the real SOURCE mapping before any mutation', () => {
  const { createSessionModelIntentStore } = require('../lib/storage/session-model-intent-store');
  const { validateRecipe } = require('../lib/lead-model-transition-store');
  const store = createSessionModelIntentStore({
    getCoreDb: () => { throw new Error('the handle-local helper must never fall back to the factory handle'); },
  });
  const fx = makeMigrationFixture();
  const handle = fx.db;
  const SESSION = 'migration-session';
  const SOURCE_THREAD = 'wp2a-gen2-source-thread';
  const TARGET_THREAD = 'wp2a-gen2-target-thread';
  const OTHER_SESSION = 'wp2a-gen2-other-session';
  const PROF = surfaceSha256('wp2a-gen2-profile');
  const FACTS = surfaceSha256('wp2a-gen2-facts');
  const request = { modelId: 'opus', effort: null, scope: 'session', effortOnly: false };
  const approval = surfaceApproval({
    ctmSessionId: SESSION, providerSessionId: SOURCE_THREAD, processGeneration: 1,
    effortAction: { action: 'none', value: null },
  });
  const source = surfaceProducerRecipe({ id: 'wp2a-gen2-source', sessionId: SESSION, providerThreadId: SOURCE_THREAD, processGeneration: 1 });
  const target = surfaceProducerRecipe({
    id: 'wp2a-gen2-target', sessionId: SESSION, providerThreadId: TARGET_THREAD, processGeneration: 2,
    routeId: 'wp2a-gen2-route', wireModelId: 'wp2a-gen2-wire', profileFingerprint: PROF, factsRevision: FACTS,
  });
  try {
    handle.exec(SURFACE_GEN2_STRICT_DDL);
    migrateToV49(fx.deps);
    // coding_model_transitions.profile_fingerprint REFERENCES coding_model_profiles(fingerprint), and
    // this fixture keeps FK enforcement ON, so the referenced profile must exist BEFORE any journal row
    // is written. Seeding it through the REAL validated store — rather than writing profile_fingerprint
    // NULL — is what keeps this a producer-shaped journal instead of a shortcut around the projection
    // case. `saveProfile` is the existing approved writer for that table.
    const { createLeadModelTransitionStore } = require('../lib/lead-model-transition-store');
    const transitionStore = createLeadModelTransitionStore({ getCoreDb: () => handle, modelIntentStore: store });
    transitionStore.saveProfile({
      fingerprint: PROF, harness: 'claude-code', cliVersion: 'wp2a-gen2-fixture', adapterVersion: 'wp2a-gen2-fixture',
      deployment: surfaceDeployment('wp2a-gen2-route', 'wp2a-gen2-wire', FACTS), evidenceReceipt: 'wp2a-gen2-fixture-receipt',
    });
    assert.equal(handle.prepare('SELECT COUNT(*) AS n FROM coding_model_profiles WHERE fingerprint=?').get(PROF).n, 1,
      'the referenced target profile really exists before the journal row, with the FK never disabled');
    handle.exec("CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude', provider_resume_id TEXT DEFAULT '')");
    handle.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(OTHER_SESSION);
    const insertAgent = handle.prepare('INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,provider_resume_id) VALUES (?,?,?,?)');
    insertAgent.run(SOURCE_THREAD, SESSION, 'claude', SOURCE_THREAD);
    insertAgent.run(TARGET_THREAD, SESSION, 'claude', TARGET_THREAD);
    const insertRow = ({
      transitionId, sourceRecipe = source, targetRecipe = target,
      requestJson = JSON.stringify({ ...request, approval }), state = 'awaiting_turn', rowSession = SESSION,
    }) => handle.prepare(`INSERT INTO coding_model_transitions
      (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_id,source_recipe_json,target_recipe_id,target_recipe_json,request_json,profile_fingerprint,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      transitionId, rowSession, 0, 1, 2, sourceRecipe.id, JSON.stringify(sourceRecipe), targetRecipe.id, JSON.stringify(targetRecipe),
      requestJson, PROF, state, 'now', 'now',
    );
    const dropRow = (transitionId) => handle.prepare('DELETE FROM coding_model_transitions WHERE transition_id=?').run(transitionId);
    const call = (transitionId, overrides = {}) => {
      let result = null;
      let error = null;
      try {
        handle.transaction(() => {
          assert.equal(handle.inTransaction, true, 'the helper really runs inside the caller-owned IMMEDIATE transaction');
          result = store.commitFromTransitionOnHandle(handle, {
            ctmSessionId: SESSION, transitionId, approval, request, targetRecipe: target,
            completedTurnId: 'wp2a-gen2-turn', effortAction: { action: 'none', value: null }, changedAtMs: SURFACE_CHANGED_AT_MS,
            ...overrides,
          });
        }).immediate();
      } catch (thrown) { error = thrown; }
      return { result, error };
    };
    const intentAfter = () => store.readOnHandle(handle, SESSION);
    const expectInvalid = (outcome, label) => {
      assert.equal(outcome.result, null, `${label}: the helper must not return a value`);
      assert.equal(outcome.error && outcome.error.code, 'session_model_intent_invalid', `${label}: typed invalid, never an untyped throw`);
      assert.deepEqual(intentAfter(), { revision: 0, intent: null }, `${label}: zero intent writes`);
    };

    // The real producer recipe round-trips the SHARED bounded validator with all of its metadata.
    const produced = validateRecipe(target, SESSION, 2, 'targetRecipe');
    assert.equal(produced.providerId, 'wp2a-gen2-route', 'the real producer metadata survives the shared validator');
    assert.equal(produced.approvalPolicyReference, 'host:session-policy');
    assert.equal(Object.hasOwn(produced, 'contextTokens'), true, 'the producer context metadata is retained, never silently dropped');

    // --- NEGATIVES (all evaluated against revision 0, so a refusal can never write) -------------
    // The CALLER recipe carries a field the producer never writes.
    insertRow({ transitionId: 'wp2a-gen2-unknown-caller-field' });
    expectInvalid(call('wp2a-gen2-unknown-caller-field', { targetRecipe: { ...target, promptText: 'never durable' } }),
      'an unknown caller recipe field');
    dropRow('wp2a-gen2-unknown-caller-field');

    // The CALLER recipe is malformed under the complete validator (a bogus origin enum).
    insertRow({ transitionId: 'wp2a-gen2-malformed-caller-recipe' });
    expectInvalid(call('wp2a-gen2-malformed-caller-recipe', { targetRecipe: { ...target, origin: 'bogus-origin' } }),
      'a malformed caller recipe');
    dropRow('wp2a-gen2-malformed-caller-recipe');

    // The JOURNAL recipe itself is malformed: a well-shaped caller recipe cannot rescue it.
    const malformedJournalTarget = { ...target, origin: 'bogus-origin' };
    insertRow({ transitionId: 'wp2a-gen2-malformed-journal-recipe', targetRecipe: malformedJournalTarget });
    expectInvalid(call('wp2a-gen2-malformed-journal-recipe', { targetRecipe: malformedJournalTarget }),
      'a malformed journal recipe');
    dropRow('wp2a-gen2-malformed-journal-recipe');

    // BOTH recipes must name a SUPPORTED harness bound to the approved agent. A Claude approval
    // cannot confirm a codex-cli target, and an arbitrary harness string is not a document at all.
    const crossTarget = { ...target, harness: 'codex-cli' };
    insertRow({ transitionId: 'wp2a-gen2-cross-harness-target', targetRecipe: crossTarget });
    expectInvalid(call('wp2a-gen2-cross-harness-target', { targetRecipe: crossTarget }),
      'a codex-cli target under a Claude approval');
    dropRow('wp2a-gen2-cross-harness-target');

    const unsupportedTarget = { ...target, harness: 'gemini-cli' };
    insertRow({ transitionId: 'wp2a-gen2-unsupported-target-harness', targetRecipe: unsupportedTarget });
    expectInvalid(call('wp2a-gen2-unsupported-target-harness', { targetRecipe: unsupportedTarget }),
      'an unsupported target harness');
    dropRow('wp2a-gen2-unsupported-target-harness');

    insertRow({ transitionId: 'wp2a-gen2-cross-harness-source', sourceRecipe: { ...source, harness: 'codex-cli' } });
    expectInvalid(call('wp2a-gen2-cross-harness-source'), 'a codex-cli SOURCE recipe under a Claude approval');
    dropRow('wp2a-gen2-cross-harness-source');

    insertRow({ transitionId: 'wp2a-gen2-unsupported-source-harness', sourceRecipe: { ...source, harness: 'not-a-harness' } });
    expectInvalid(call('wp2a-gen2-unsupported-source-harness'), 'an unsupported SOURCE harness');
    dropRow('wp2a-gen2-unsupported-source-harness');

    // A well-shaped approval document that names ANOTHER session is corruption, not drift:
    // the journal and the caller agree, so only the explicit session binding can refuse it.
    const foreignApproval = surfaceApproval({
      ctmSessionId: OTHER_SESSION, providerSessionId: SOURCE_THREAD, processGeneration: 1,
      effortAction: { action: 'none', value: null },
    });
    insertRow({ transitionId: 'wp2a-gen2-foreign-approval', requestJson: JSON.stringify({ ...request, approval: foreignApproval }) });
    expectInvalid(call('wp2a-gen2-foreign-approval', { approval: foreignApproval }), 'an approval naming another session');
    dropRow('wp2a-gen2-foreign-approval');

    // The caller approval must be the SAME document the journal persisted.
    insertRow({ transitionId: 'wp2a-gen2-approval-disagreement' });
    expectInvalid(call('wp2a-gen2-approval-disagreement', {
      approval: { ...approval, userActionId: '5e557529-5e55-4f68-8e25-01f4f348cb69' },
    }), 'a caller approval that differs from the persisted one');
    dropRow('wp2a-gen2-approval-disagreement');

    // A journal whose expected session/generation disagrees with its own recipe columns.
    insertRow({ transitionId: 'wp2a-gen2-journal-generation-drift', sourceRecipe: { ...source, processGeneration: 0 } });
    expectInvalid(call('wp2a-gen2-journal-generation-drift'), 'a journal source recipe with the wrong generation');
    dropRow('wp2a-gen2-journal-generation-drift');

    // The DIRECT helper call carries one extra (private) request field — the original closed
    // shape is validated BEFORE any normalization, so the extra field cannot be dropped away.
    insertRow({ transitionId: 'wp2a-gen2-extra-request-field' });
    expectInvalid(call('wp2a-gen2-extra-request-field', { request: { ...request, privateExtra: 'never durable' } }),
      'an extra request field');
    assert.deepEqual(store.readOnHandle(handle, SESSION), { revision: 0, intent: null });
    dropRow('wp2a-gen2-extra-request-field');

    // A request that presents a CONTRADICTORY approval beside the immutable one is refused.
    insertRow({ transitionId: 'wp2a-gen2-contradictory-request-approval' });
    expectInvalid(call('wp2a-gen2-contradictory-request-approval', {
      request: { ...request, approval: { ...approval, operation: 'effort-only' } },
    }), 'a contradictory supplied request approval');
    dropRow('wp2a-gen2-contradictory-request-approval');

    // A journal whose request PRESENTS no approval at all is not a confirmable document.
    insertRow({ transitionId: 'wp2a-gen2-no-approval-journal', requestJson: JSON.stringify(request) });
    expectInvalid(call('wp2a-gen2-no-approval-journal'), 'a journal request with no approval property');
    dropRow('wp2a-gen2-no-approval-journal');

    // A journal that PRESENTS `approval: null` is malformed, never a quiet legacy downgrade.
    insertRow({ transitionId: 'wp2a-gen2-null-approval-journal', requestJson: JSON.stringify({ ...request, approval: null }) });
    expectInvalid(call('wp2a-gen2-null-approval-journal'), 'a journal request presenting a null approval');
    dropRow('wp2a-gen2-null-approval-journal');

    // SOURCE ownership DRIFT in the real mapping: reassigned, re-provider-ed or deleted after
    // a valid claim. The document stays syntactically valid, so this is the typed owner-changed
    // refusal — with the CURRENT intent context and zero writes.
    const driftMutations = [
      ['reassigned to another CTM session', () => handle.prepare('UPDATE agent_sessions SET ctm_session_id=? WHERE agent_session_id=?').run(OTHER_SESSION, SOURCE_THREAD),
        () => handle.prepare('UPDATE agent_sessions SET ctm_session_id=? WHERE agent_session_id=?').run(SESSION, SOURCE_THREAD)],
      ['re-provider-ed', () => handle.prepare('UPDATE agent_sessions SET provider=? WHERE agent_session_id=?').run('codex', SOURCE_THREAD),
        () => handle.prepare('UPDATE agent_sessions SET provider=? WHERE agent_session_id=?').run('claude', SOURCE_THREAD)],
      ['deleted', () => handle.prepare('DELETE FROM agent_sessions WHERE agent_session_id=?').run(SOURCE_THREAD),
        () => insertAgent.run(SOURCE_THREAD, SESSION, 'claude', SOURCE_THREAD)],
    ];
    driftMutations.forEach(([label, mutate, restore], index) => {
      const transitionId = `wp2a-gen2-drift-${index}`;
      insertRow({ transitionId });
      mutate();
      const drift = call(transitionId);
      assert.equal(drift.error, null, `${label}: syntactic drift is a typed REFUSAL, never a throw`);
      assert.deepEqual(drift.result, { ok: false, code: 'model_owner_changed', revision: 0, intent: null },
        `${label}: the source-mapping recheck refuses before any mutation`);
      assert.deepEqual(intentAfter(), { revision: 0, intent: null }, `${label}: zero intent writes`);
      restore();
      dropRow(transitionId);
    });

    // --- POSITIVES ------------------------------------------------------------------------------
    // The real producer-shaped approved target confirms, and the helper never consults a live TARGET
    // owner: removing the TARGET thread's own mapping changes nothing here.
    assert.notEqual(target.providerThreadId, source.providerThreadId,
      'the positive control really moves the provider THREAD, which stays legitimate');
    insertRow({ transitionId: 'wp2a-gen2-positive' });
    const positive = call('wp2a-gen2-positive');
    assert.equal(positive.error, null, `the producer-shaped approval must confirm (${positive.error && positive.error.message})`);
    assert.equal(positive.result.ok, true);
    assert.equal(positive.result.changed, true);
    assert.equal(positive.result.revision, 1);
    assert.equal(positive.result.intent.selection, 'opus');
    assert.equal(positive.result.intent.selectionKind, 'alias');
    assert.equal(positive.result.intent.routeId, 'wp2a-gen2-route');
    assert.equal(positive.result.intent.effort, null);
    dropRow('wp2a-gen2-positive');
    handle.prepare('DELETE FROM session_model_intent').run();

    handle.prepare('DELETE FROM agent_sessions WHERE agent_session_id=?').run(TARGET_THREAD);
    insertRow({ transitionId: 'wp2a-gen2-positive-without-target-mapping' });
    const noTargetMapping = call('wp2a-gen2-positive-without-target-mapping');
    assert.equal(noTargetMapping.error, null, 'the helper never compares against a live TARGET owner');
    assert.equal(noTargetMapping.result.ok, true);
    dropRow('wp2a-gen2-positive-without-target-mapping');
    handle.prepare('DELETE FROM session_model_intent').run();
    insertAgent.run(TARGET_THREAD, SESSION, 'claude', TARGET_THREAD);
  } finally {
    fx.close();
  }
});

test('the declaration boundary is exact, a durable default may not carry a route, and a routed literal default stays concrete', () => {
  const { createSessionModelIntentStore } = require('../lib/storage/session-model-intent-store');
  const { assertSessionModelIntentSchema, sessionModelIntentTableExists } = require('../lib/migrations/v53-session-model-intent');
  const store = createSessionModelIntentStore({
    getCoreDb: () => { throw new Error('these handle-local reads must use the supplied handle'); },
  });
  const open = (ddl) => {
    const handle = new Database(':memory:');
    handle.pragma('foreign_keys = ON');
    handle.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);');
    if (ddl) handle.exec(ddl);
    return handle;
  };
  const seed = (handle, json) => {
    handle.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-gen2-session')").run();
    handle.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
      .run('wp2a-gen2-session', 1, json);
  };

  // The migration's OWN literal — leading newline and indentation included — must satisfy its
  // own normalized declaration check, so a fresh/cold/replay boot reaches its assertions instead of
  // rejecting the exact schema it just created. The `(` that the normalization leaves immediately
  // after the table name keeps the identifier boundary exact.
  const real = open(SURFACE_GEN2_STRICT_DDL);
  try {
    real.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-gen2-session')").run();
    assert.equal(sessionModelIntentTableExists(real), true, 'the real table name is found exactly');
    assert.equal(assertSessionModelIntentSchema(real), 'session_model_intent',
      'the exact declared table passes the normalized declaration check');
    assert.deepEqual(store.readOnHandle(real, 'wp2a-gen2-session'), { revision: 0, intent: null },
      'an empty exact table is a successful absence');
  } finally { real.close(); }

  // The identifier match is EXACT: an otherwise identical declaration under a longer name is simply
  // not this table, so no prefix of a lookalike identifier can ever satisfy the declaration check.
  const lookalike = open(`CREATE TABLE session_model_intent_lookalike (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>=1),
    intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
  ) STRICT`);
  try {
    assert.equal(sessionModelIntentTableExists(lookalike), false, 'the table-name match is exact, never a prefix');
    assert.equal(surfaceThrown(() => store.readOnHandle(lookalike, 'wp2a-gen2-session')).code, 'session_model_intent_unavailable',
      'a lookalike name is genuine unavailability, not corruption');
  } finally { lookalike.close(); }

  // An otherwise identical declaration whose PRIMARY KEY adds `COLLATE NOCASE` is NOT this
  // schema: the collation silently changes session-ownership lookup, so it is refused outright.
  const nocase = open(`CREATE TABLE session_model_intent (
    ctm_session_id TEXT PRIMARY KEY COLLATE NOCASE REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>=1),
    intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
  ) STRICT`);
  try {
    nocase.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-gen2-session')").run();
    assert.throws(() => assertSessionModelIntentSchema(nocase), /not the exact v53 DDL/,
      'a primary-key collation is part of the declaration, not a formatting detail');
    assert.equal(surfaceThrown(() => store.readOnHandle(nocase, 'wp2a-gen2-session')).code, 'session_model_intent_invalid',
      'the lookalike is typed corruption, never a readable schema');
    // The hazard is real, and is proved only with the RAW lookup — the store never performs it: the
    // NOCASE lookalike genuinely matches a distinct-cased key.
    nocase.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
      .run('wp2a-gen2-session', 1, surfaceIntentJson(1));
    assert.equal(
      nocase.prepare('SELECT ctm_session_id FROM session_model_intent WHERE ctm_session_id = ?').get('WP2A-GEN2-SESSION')?.ctm_session_id,
      'wp2a-gen2-session',
      'the NOCASE lookalike really would borrow a distinct-cased session, which is why it is refused',
    );
  } finally { nocase.close(); }

  // A CHECK whose text is only a STRING LITERAL is not the floor constraint either.
  const quoted = open(`CREATE TABLE session_model_intent (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK('check(revision>=1)'),
    intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
  ) STRICT`);
  try {
    quoted.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-gen2-session')").run();
    assert.throws(() => assertSessionModelIntentSchema(quoted), /not the exact v53 DDL/,
      'quoted CHECK text can never stand in for the real floor constraint');
    assert.equal(surfaceThrown(() => store.readOnHandle(quoted, 'wp2a-gen2-session')).code, 'session_model_intent_invalid');
  } finally { quoted.close(); }

  // The module's OWN DDL (the positive control) validates and re-validates identically on replay,
  // reads its exact key, and reports explicit ABSENCE — never another session's intent — for a
  // distinct-cased key, because the real primary key is BINARY.
  const own = open(SURFACE_GEN2_STRICT_DDL);
  try {
    own.prepare("INSERT INTO ctm_sessions (id) VALUES ('wp2a-gen2-session')").run();
    own.prepare('INSERT INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
      .run('wp2a-gen2-session', 1, surfaceIntentJson(1));
    assert.equal(assertSessionModelIntentSchema(own), 'session_model_intent', 'the own literal DDL validates');
    assert.equal(assertSessionModelIntentSchema(own), 'session_model_intent', 'and revalidates identically on replay');
    assert.equal(store.readOnHandle(own, 'wp2a-gen2-session').revision, 1, 'the exact key reads its own row');
    assert.deepEqual(store.readOnHandle(own, 'WP2A-GEN2-SESSION'), { revision: 0, intent: null },
      'a distinct-cased key is an exact mismatch: explicit absence, never the other session intent');
  } finally { own.close(); }

  // Durable DTO consistency: a default-following selection is {selection:null, routeId:null} and
  // nothing else, so a default that still names a route (or a string) is a contradictory document.
  for (const [label, json] of [
    ['a default selection that still names a route', surfaceIntentJson(1, { selection: null, selectionKind: 'default', routeId: 'wp2a-gen2-route' })],
    ['a default selection that still names a string selection', surfaceIntentJson(1, { selection: 'default', selectionKind: 'default', routeId: null })],
  ]) {
    const handle = open(SURFACE_GEN2_STRICT_DDL);
    try {
      seed(handle, json);
      assert.equal(surfaceThrown(() => store.readOnHandle(handle, 'wp2a-gen2-session')).code, 'session_model_intent_invalid', `${label} must fail closed`);
    } finally { handle.close(); }
  }

  // POSITIVES: the native default-following document reads back verbatim, and a ROUTED literal
  // `default` stays a CONCRETE selection of exactly that string (never re-classified to null).
  for (const [label, json, expected] of [
    ['native default-following',
      surfaceIntentJson(1, { selection: null, selectionKind: 'default', routeId: null }),
      { selection: null, selectionKind: 'default', routeId: null }],
    ['a routed literal default',
      surfaceIntentJson(1, { selection: 'default', selectionKind: 'concrete', routeId: 'wp2a-gen2-route' }),
      { selection: 'default', selectionKind: 'concrete', routeId: 'wp2a-gen2-route' }],
  ]) {
    const handle = open(SURFACE_GEN2_STRICT_DDL);
    try {
      seed(handle, json);
      const read = store.readOnHandle(handle, 'wp2a-gen2-session');
      assert.equal(read.revision, 1, label);
      assert.deepEqual(
        { selection: read.intent.selection, selectionKind: read.intent.selectionKind, routeId: read.intent.routeId },
        expected, label,
      );
    } finally { handle.close(); }
  }
});

test('a persisted null approval, an explicit empty effort and a source mapping mutated after a valid claim are all refused with every surface unchanged', () => {
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the store must expose the validated intent getter');

  // A journal that PRESENTS `"approval": null` is malformed. The recovery read must THROW the
  // typed invalid-document error and the commit must refuse typed — never downgrade it to a usable
  // legacy snapshot that skips the intent CAS entirely.
  const nullSession = 'wp2a-gen2-null-session-000000000001';
  const nullThread = `${nullSession}-thread`;
  surfaceCreateSession({ sessionId: nullSession, thread: nullThread });
  const nullFixture = surfaceDriveNativeTransition({
    sessionId: nullSession, transitionId: 'wp2a-gen2-null-transition', generation: 1, thread: nullThread,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({ ctmSessionId: nullSession, providerSessionId: nullThread, processGeneration: 1 }),
  });
  db.dbFor('coding_model_transitions').prepare('UPDATE coding_model_transitions SET request_json=? WHERE transition_id=?')
    .run(JSON.stringify({ modelId: 'opus', effort: null, scope: 'session', effortOnly: false, approval: null }), nullFixture.transitionId);
  const beforeNull = surfaceSnapshot(nullSession);
  const nullRead = surfaceOutcome(() => db.getCodingModelTransition(nullFixture.transitionId));
  assert.equal(nullRead.returned, false, 'a persisted null approval must THROW, never read back as a legacy snapshot');
  assert.equal(nullRead.error.code, 'session_model_intent_invalid', 'the recovery read reports the typed corruption');
  const nullCommit = surfaceOutcome(() => db.commitCodingModelTransition(surfaceNativeCommitInput(nullFixture)));
  assert.equal(nullCommit.returned, true, 'the commit path reports its refusal as a typed value');
  assert.equal(nullCommit.value.committed, false, 'a persisted null approval cannot be confirmed');
  assert.equal(nullCommit.value.code, 'session_model_intent_invalid', 'the refusal is typed corruption, not a legacy success');
  assert.equal(nullCommit.value.revision, nullFixture.awaitingRevision, 'the refusal reports the journal revision');
  assert.deepEqual(surfaceSnapshot(nullSession), beforeNull, 'a persisted null approval mutates no surface');
  assert.deepEqual(db.getSessionModelIntent(nullSession), { revision: 0, intent: null }, 'no intent is written or dropped');

  // Omitted-key legacy control: a request with NO `approval` property stays legacy, still commits, and
  // never fabricates the new authority fields.
  const legacySession = 'wp2a-gen2-legacy-session-000000000001';
  const legacyThread = `${legacySession}-thread`;
  surfaceCreateSession({ sessionId: legacySession, thread: legacyThread });
  const legacyFixture = surfaceDriveNativeTransition({
    sessionId: legacySession, transitionId: 'wp2a-gen2-legacy-transition', generation: 1, thread: legacyThread,
    request: { modelId: 'legacy-model', effort: null, scope: 'session', effortOnly: false }, approval: null,
  });
  assert.equal(db.getCodingModelTransition('wp2a-gen2-legacy-transition').request.approval, undefined,
    'an omitted approval property stays legacy');
  const legacyCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(legacyFixture, { clearRoute: false }));
  assert.equal(legacyCommit.committed, true, 'the omitted-key legacy control still commits');
  assert.equal(Object.hasOwn(legacyCommit, 'intent_revision'), false, 'a legacy commit fabricates no authority fields');
  assert.deepEqual(db.getSessionModelIntent(legacySession), { revision: 0, intent: null }, 'a legacy transition writes no intent');

  // A SOURCE mapping that moved AFTER a valid claim must refuse the confirmation on the same
  // handle, before ANY mutation, with the current approved intent context — and the mapping is never
  // re-pointed to make the confirmation pass. No live TARGET owner is consulted.
  const foreignSession = 'wp2a-gen2-foreign-owner-session-000000000001';
  surfaceCreateSession({ sessionId: foreignSession, thread: `${foreignSession}-thread` });
  const driftMutations = [
    ['deleted', (thread) => db.dbFor('agent_sessions').prepare('DELETE FROM agent_sessions WHERE agent_session_id=?').run(thread)],
    ['re-provider-ed', (thread) => db.dbFor('agent_sessions').prepare('UPDATE agent_sessions SET provider=? WHERE agent_session_id=?').run('codex', thread)],
    ['reassigned', (thread) => db.dbFor('agent_sessions').prepare('UPDATE agent_sessions SET ctm_session_id=? WHERE agent_session_id=?').run(foreignSession, thread)],
  ];
  driftMutations.forEach(([label, mutate], index) => {
    const sessionId = `wp2a-gen2-drift-${index}-session-000000000001`;
    const sourceThread = `${sessionId}-source`;
    const targetThread = `${sessionId}-target`;
    const fixture = surfaceDriveRoutedTransition({
      sessionId, transitionId: `wp2a-gen2-drift-transition-${index}`, sourceThread, targetThread,
      request: { modelId: 'opus', effort: 'high', scope: 'session', effortOnly: false },
      approval: surfaceApproval({
        ctmSessionId: sessionId, providerSessionId: sourceThread, processGeneration: 1,
        effortAction: { action: 'set', value: 'high' },
      }),
    });
    assert.deepEqual(
      db.dbFor('agent_sessions').prepare('SELECT ctm_session_id,provider FROM agent_sessions WHERE agent_session_id=?').get(sourceThread),
      { ctm_session_id: sessionId, provider: 'claude' },
      `${label}: the claim really mapped the SOURCE thread to this session with its provider`,
    );
    mutate(sourceThread);
    // The snapshot is the POST-CLAIM, drift-already-applied, PRE-CONFIRMATION state: the refusal below
    // must not move a single surface off it.
    const before = surfaceSnapshot(sessionId);
    const outcome = db.commitCodingModelTransition(surfaceRoutedCommitInput(fixture));
    assert.equal(outcome.committed, false, `${label}: a drifted source mapping cannot confirm`);
    assert.equal(outcome.code, 'model_owner_changed',
      `${label}: the conflict is an OWNER change, not a fabricated revision/effort conflict`);
    assert.equal(outcome.revision, fixture.awaitingRevision, `${label}: the refusal reports the JOURNAL revision`);
    assert.equal(outcome.intent_revision, 0, `${label}: the current approved intent revision is reported`);
    assert.equal(outcome.intent, null, `${label}: the current approved intent document is reported`);
    assert.deepEqual(surfaceSnapshot(sessionId), before,
      `${label}: no intent/journal/route/effort/token/startup/agent/outbox surface changed`);
  });

  // An EXPLICIT empty request effort requires the immutable `delete` action: `''` + `none` is
  // contradictory, while `''` + `delete` is the intended explicit-default request.
  const emptySession = 'wp2a-gen2-empty-session-000000000001';
  const emptyThread = `${emptySession}-thread`;
  surfaceCreateSession({ sessionId: emptySession, thread: emptyThread });
  const emptyBegin = (transitionId, effort, effortAction) => db.beginCodingModelTransition({
    transitionId, ctmSessionId: emptySession, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: `${transitionId}:source`,
    sourceRecipe: {
      id: `${transitionId}:source`, sessionId: emptySession, providerThreadId: emptyThread, harness: 'claude-code',
      processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    targetRecipeId: `${transitionId}:target`,
    targetRecipe: {
      id: `${transitionId}:target`, sessionId: emptySession, providerThreadId: emptyThread, harness: 'claude-code',
      processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    request: {
      modelId: 'opus', effort, scope: 'session', effortOnly: false,
      approval: surfaceApproval({ ctmSessionId: emptySession, providerSessionId: emptyThread, processGeneration: 1, effortAction }),
    },
  });
  const emptyNone = surfaceOutcome(() => emptyBegin('wp2a-gen2-empty-none', '', { action: 'none', value: null }));
  surfaceAssertRefused(emptyNone, 'an explicit empty effort with an immutable none');
  assert.equal(
    db.dbFor('coding_model_transitions').prepare('SELECT COUNT(*) AS n FROM coding_model_transitions WHERE ctm_session_id=?').get(emptySession).n, 0,
    'the contradictory empty/none claim writes no journal row at all',
  );
  assert.deepEqual(db.getSessionModelIntent(emptySession), { revision: 0, intent: null });
  const emptyDelete = surfaceDriveNativeTransition({
    sessionId: emptySession, transitionId: 'wp2a-gen2-empty-delete', generation: 1, thread: emptyThread,
    request: { modelId: 'opus', effort: '', scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: emptySession, providerSessionId: emptyThread, processGeneration: 1,
      effortAction: { action: 'delete', value: null },
    }),
  });
  assert.equal(db.getCodingModelTransition('wp2a-gen2-empty-delete').request.effort, '',
    'the explicit empty request effort survives the journal round-trip as an empty string, not null');
  const emptyDeleteCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(emptyDelete, { effort: null }));
  assert.equal(emptyDeleteCommit.committed, true, 'the explicit empty/default request commits under the accepted delete action');
  assert.equal(emptyDeleteCommit.intent.effort, '', 'the accepted delete stores the explicit model default');
  assert.equal(db.getSessionLeadEffort(emptySession), null, 'the execution effort row is removed with the accepted delete');
  // A `null` request effort under the SAME delete action stays valid (the supported-drop recovery
  // shape is preserved, not tightened into a contradiction).
  const nullDeleteSession = 'wp2a-gen2-nulldel-session-000000000001';
  const nullDeleteThread = `${nullDeleteSession}-thread`;
  surfaceCreateSession({ sessionId: nullDeleteSession, thread: nullDeleteThread });
  const nullDelete = surfaceDriveNativeTransition({
    sessionId: nullDeleteSession, transitionId: 'wp2a-gen2-null-delete', generation: 1, thread: nullDeleteThread,
    request: { modelId: 'opus', effort: null, scope: 'session', effortOnly: false },
    approval: surfaceApproval({
      ctmSessionId: nullDeleteSession, providerSessionId: nullDeleteThread, processGeneration: 1,
      effortAction: { action: 'delete', value: null },
    }),
  });
  const nullDeleteCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(nullDelete, { effort: null }));
  assert.equal(nullDeleteCommit.committed, true, 'a null request effort still permits the accepted supported drop');
  assert.equal(nullDeleteCommit.intent.effort, '');

  // A NEW claim binds BOTH recipes to the approved agent's harness. A Claude approval with a
  // cross-harness or unsupported TARGET recipe is malformed and is refused BEFORE the transaction, so it
  // creates no journal row, no intent row and no other mutation. (A different provider THREAD remains
  // legitimate — every routed case in this file moves it — and the live source/target owner distinction
  // is unchanged.)
  const harnessSession = 'wp2a-gen3-harness-session-000000000001';
  const harnessThread = `${harnessSession}-thread`;
  surfaceCreateSession({ sessionId: harnessSession, thread: harnessThread });
  const harnessClaim = (transitionId, harness) => db.beginCodingModelTransition({
    transitionId, ctmSessionId: harnessSession, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: `${transitionId}:source`,
    sourceRecipe: {
      id: `${transitionId}:source`, sessionId: harnessSession, providerThreadId: harnessThread, harness: 'claude-code',
      processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    targetRecipeId: `${transitionId}:target`,
    targetRecipe: {
      id: `${transitionId}:target`, sessionId: harnessSession, providerThreadId: `${harnessThread}-next`, harness,
      processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null,
    },
    request: {
      modelId: 'opus', effort: null, scope: 'session', effortOnly: false,
      approval: surfaceApproval({ ctmSessionId: harnessSession, providerSessionId: harnessThread, processGeneration: 1 }),
    },
  });
  for (const [transitionId, harness, label] of [
    ['wp2a-gen3-harness-cross', 'codex-cli', 'a cross-harness codex-cli target under a Claude approval'],
    ['wp2a-gen3-harness-unsupported', 'gemini-cli', 'an unsupported target harness'],
  ]) {
    surfaceAssertRefused(surfaceOutcome(() => harnessClaim(transitionId, harness)), label);
    assert.equal(
      db.dbFor('coding_model_transitions').prepare('SELECT COUNT(*) AS n FROM coding_model_transitions WHERE ctm_session_id=?').get(harnessSession).n, 0,
      `${label}: the contradictory claim creates no journal row at all`,
    );
  }
  assert.deepEqual(db.getSessionModelIntent(harnessSession), { revision: 0, intent: null },
    'a contradictory-harness claim never manufactures approved intent');

  // Scope control for the check above: the supported/same-agent harness rule is an APPROVAL
  // precondition, not a new global recipe rule. A LEGACY (no-approval) transition keeps the prior
  // bounded-recipe behaviour exactly — an arbitrary bounded harness string is still accepted — and the
  // intent writer is never invoked for it.
  const legacyHarnessSession = 'wp2a-gen3-legacy-harness-session-000000000001';
  const legacyHarnessThread = `${legacyHarnessSession}-thread`;
  surfaceCreateSession({ sessionId: legacyHarnessSession, thread: legacyHarnessThread });
  const legacyHarnessFixture = surfaceDriveNativeTransition({
    sessionId: legacyHarnessSession, transitionId: 'wp2a-gen3-legacy-harness', generation: 1, thread: legacyHarnessThread,
    harness: 'portable-transcript-harness',
    request: { modelId: 'legacy-model', effort: null, scope: 'session', effortOnly: false }, approval: null,
  });
  assert.equal(legacyHarnessFixture.sourceRecipe.harness, 'portable-transcript-harness',
    'the legacy fixture really uses an otherwise-unsupported bounded harness');
  assert.equal(db.getCodingModelTransition('wp2a-gen3-legacy-harness').request.approval, undefined,
    'the legacy journal really omits the approval property');
  const legacyHarnessCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(legacyHarnessFixture, { clearRoute: false }));
  assert.equal(legacyHarnessCommit.committed, true, 'a legacy bounded recipe keeps its prior begin/advance/commit behaviour');
  assert.equal(Object.hasOwn(legacyHarnessCommit, 'intent_revision'), false,
    'the legacy commitment fabricates no approved-intent authority fields');
  assert.deepEqual(db.getSessionModelIntent(legacyHarnessSession), { revision: 0, intent: null },
    'no intent writer is invoked for a legacy journal');
});

test('a missing, unreadable or malformed effective-effort table fails closed with ZERO writes, and only an ABSENT ROW is the default', () => {
  const { createSessionModelIntentStore } = require('../lib/storage/session-model-intent-store');
  const store = createSessionModelIntentStore({
    getCoreDb: () => { throw new Error('the handle-local helper must never fall back to the factory handle'); },
  });
  const fx = makeMigrationFixture();
  const handle = fx.db;
  const SESSION = 'migration-session';
  const SOURCE_THREAD = 'wp2a-gen2-effort-source-thread';
  const TARGET_THREAD = 'wp2a-gen2-effort-target-thread';
  const request = { modelId: 'opus', effort: null, scope: 'session', effortOnly: false };
  const approval = surfaceApproval({
    ctmSessionId: SESSION, providerSessionId: SOURCE_THREAD, processGeneration: 1,
    effortAction: { action: 'none', value: null }, overrides: { expectedIntentRevision: 1 },
  });
  const source = { id: 'wp2a-gen2-effort-source', sessionId: SESSION, providerThreadId: SOURCE_THREAD, harness: 'claude-code', processGeneration: 1, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null };
  const target = { id: 'wp2a-gen2-effort-target', sessionId: SESSION, providerThreadId: TARGET_THREAD, harness: 'claude-code', processGeneration: 2, profileFingerprint: null, routeId: null, wireModelId: null, factsRevision: null };
  try {
    handle.exec(SURFACE_GEN2_STRICT_DDL);
    migrateToV49(fx.deps);
    handle.exec("CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude', provider_resume_id TEXT DEFAULT '')");
    const insertAgent = handle.prepare('INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,provider_resume_id) VALUES (?,?,?,?)');
    insertAgent.run(SOURCE_THREAD, SESSION, 'claude', SOURCE_THREAD);
    insertAgent.run(TARGET_THREAD, SESSION, 'claude', TARGET_THREAD);
    handle.prepare(`INSERT INTO coding_model_transitions
      (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_id,source_recipe_json,target_recipe_id,target_recipe_json,request_json,profile_fingerprint,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'wp2a-gen2-effort-transition', SESSION, 0, 1, 2, source.id, JSON.stringify(source), target.id, JSON.stringify(target),
      JSON.stringify({ ...request, approval }), null, 'awaiting_turn', 'now', 'now',
    );
    const seedIntent = (effort) => handle
      .prepare('INSERT OR REPLACE INTO session_model_intent (ctm_session_id,revision,intent_json) VALUES (?,?,?)')
      .run(SESSION, 1, surfaceIntentJson(1, { effort }));
    seedIntent('high');
    const intentAfter = () => store.readOnHandle(handle, SESSION);
    // The immutable journal request/approval pair is part of the fixture for EACH call: a different
    // accepted action needs its own matching journal document, exactly as recovery would find it.
    const approvalFor = (effortAction) => surfaceApproval({
      ctmSessionId: SESSION, providerSessionId: SOURCE_THREAD, processGeneration: 1,
      effortAction, overrides: { expectedIntentRevision: 1 },
    });
    const requestFor = (effortAction) => ({
      modelId: 'opus',
      effort: effortAction.action === 'set' ? effortAction.value : null,
      scope: 'session',
      effortOnly: false,
    });
    const callWith = (effortAction) => {
      const journalApproval = approvalFor(effortAction);
      const journalRequest = requestFor(effortAction);
      handle.prepare('UPDATE coding_model_transitions SET request_json=? WHERE transition_id=?')
        .run(JSON.stringify({ ...journalRequest, approval: journalApproval }), 'wp2a-gen2-effort-transition');
      let result = null;
      let error = null;
      try {
        handle.transaction(() => {
          assert.equal(handle.inTransaction, true, 'the helper really runs inside the caller-owned IMMEDIATE transaction');
          result = store.commitFromTransitionOnHandle(handle, {
            ctmSessionId: SESSION, transitionId: 'wp2a-gen2-effort-transition', approval: journalApproval,
            request: journalRequest,
            targetRecipe: target, completedTurnId: 'wp2a-gen2-effort-turn',
            effortAction, changedAtMs: SURFACE_CHANGED_AT_MS,
          });
        }).immediate();
      } catch (thrown) { error = thrown; }
      return { result, error };
    };
    const call = () => callWith({ action: 'none', value: null });
    const expectInvalid = (outcome, label) => {
      assert.equal(outcome.result, null, `${label}: the helper must not return a value`);
      assert.equal(outcome.error && outcome.error.code, 'session_model_intent_invalid',
        `${label}: an unreadable effective effort is a typed failure, never an observed default`);
      assert.equal(intentAfter().revision, 1, `${label}: the approved intent row is untouched`);
    };

    // NO effort table at all: the read never happened, so "no table" must not be mistaken
    // for the explicit default and let the confirmation through.
    expectInvalid(call(), 'a missing effective-effort table');

    // A table that cannot answer the read at all (no `effort` column) is a read FAILURE.
    handle.exec('CREATE TABLE session_lead_effort (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, updated_at TEXT NOT NULL)');
    expectInvalid(call(), 'an unreadable effective-effort table');
    handle.exec('DROP TABLE session_lead_effort');

    // A malformed (non-text) stored effort is not the default either.
    handle.exec('CREATE TABLE session_lead_effort (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, effort BLOB, updated_at TEXT NOT NULL)');
    handle.prepare('INSERT INTO session_lead_effort (ctm_session_id,agent,effort,updated_at) VALUES (?,?,?,?)')
      .run(SESSION, 'claude', Buffer.from([0, 1, 2]), 'now');
    expectInvalid(call(), 'a malformed stored effective effort');
    handle.exec('DROP TABLE session_lead_effort');

    // `session_lead_effort.effort` is `TEXT NOT NULL` with NO CHECK, so a present empty,
    // whitespace-only or arbitrary text value is REPRESENTABLE. None of them is the default and none of
    // them may be silently repaired by an explicit set/delete: the read itself fails typed with zero
    // writes, under every accepted action. The grammar is the journal's own bounded level grammar — not
    // current-catalog membership.
    for (const effortAction of [
      { action: 'none', value: null }, { action: 'set', value: 'high' }, { action: 'delete', value: null },
    ]) {
      for (const [label, stored] of [['an empty string', ''], ['whitespace only', '   '], ['arbitrary text', 'HIGH-ish!']]) {
        handle.exec('DROP TABLE IF EXISTS session_lead_effort');
        handle.exec('CREATE TABLE session_lead_effort (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, effort TEXT NOT NULL, updated_at TEXT NOT NULL)');
        handle.prepare('INSERT INTO session_lead_effort (ctm_session_id,agent,effort,updated_at) VALUES (?,?,?,?)')
          .run(SESSION, 'claude', stored, 'now');
        seedIntent('high');
        expectInvalid(callWith(effortAction), `${label} stored effort under the ${effortAction.action} action`);
      }
    }
    // A bounded HISTORICAL level name that is no longer served stays a valid read: it simply diverges
    // from the approved effort, so the immutable `none` is refused with the effort code.
    handle.exec('DROP TABLE IF EXISTS session_lead_effort');
    handle.exec('CREATE TABLE session_lead_effort (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, effort TEXT NOT NULL, updated_at TEXT NOT NULL)');
    handle.prepare('INSERT INTO session_lead_effort (ctm_session_id,agent,effort,updated_at) VALUES (?,?,?,?)')
      .run(SESSION, 'claude', 'historicmax', 'now');
    seedIntent('high');
    const historicLevel = callWith({ action: 'none', value: null });
    assert.equal(historicLevel.error, null, 'a bounded historical level name is a valid read, never a catalog-membership failure');
    assert.equal(historicLevel.result.ok, false);
    assert.equal(historicLevel.result.code, 'model_effort_changed', 'it simply diverges from the approved effort');
    handle.exec('DROP TABLE IF EXISTS session_lead_effort');

    // Only an ABSENT ROW is the explicit default (''), and the prior approved 'high' really diverges
    // from it: the SAME immutable `none` is refused with the effort code and zero writes.
    handle.exec('CREATE TABLE session_lead_effort (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, effort TEXT NOT NULL, updated_at TEXT NOT NULL)');
    const absentRow = call();
    assert.equal(absentRow.error, null, 'an absent ROW is a legitimate default observation');
    assert.equal(absentRow.result.ok, false);
    assert.equal(absentRow.result.code, 'model_effort_changed', 'an absent execution row is effective "", not "unknown"');
    assert.equal(absentRow.result.revision, 1);
    assert.equal(absentRow.result.intent.effort, 'high');
    assert.equal(intentAfter().revision, 1, 'the refused divergence writes nothing');

    // A prior approved effort of '' agrees with the absent row: the genuine no-op path is unaffected.
    seedIntent('');
    const noop = call();
    assert.equal(noop.error, null, 'the consistent default pair is not a read failure');
    assert.equal(noop.result.ok, true);
    assert.equal(noop.result.changed, false, 'the consistent default pair is a full intent no-op');
    assert.equal(noop.result.revision, 1);
    assert.equal(noop.result.intent.effort, '');
  } finally {
    fx.close();
  }
});

test('DTOs are closed plain objects, a present null approval is malformed, and only an explicit empty effort requires the delete action', () => {
  const {
    validateSessionModelApproval, validateSessionModelIntent, validateSessionModelIntentRequest,
    validateSessionModelEffortAction, classifySessionModelIntentSelection,
  } = require('../lib/session-model-intent-contract');
  const approval = {
    version: 1, expectedIntentRevision: 0,
    sourceOwner: { ctmSessionId: 'wp2a-gen2-owner', agentType: 'claude', providerSessionId: 'wp2a-gen2-thread', processGeneration: 0 },
    userActionId: SURFACE_USER_ACTION_ID, clientRequestId: SURFACE_CLIENT_REQUEST_ID, authority: 'ctm-action',
    operation: 'set-selection', effortAction: { action: 'none', value: null },
  };
  const request = (overrides = {}) => ({ modelId: 'opus', effort: null, scope: 'session', effortOnly: false, ...overrides });
  const withAction = (action) => request({ approval: { ...approval, effortAction: action } });

  // Generation zero is a legitimate captured owner, never "no owner".
  assert.equal(validateSessionModelApproval(approval).sourceOwner.processGeneration, 0);
  assert.equal(validateSessionModelIntentRequest(request({ approval })).approval.authority, 'ctm-action');

  // A DTO is a JSON record: arrays, Date, Map and class instances are refused, not coerced.
  class NotARecord {}
  for (const [label, value] of [
    ['an array', []], ['a Date', new Date(0)], ['a Map', new Map()], ['a class instance', new NotARecord()],
  ]) {
    assert.throws(() => validateSessionModelApproval(value), /plain object/, `approval must refuse ${label}`);
    assert.throws(() => validateSessionModelIntent(value), /plain object/, `intent must refuse ${label}`);
    assert.throws(() => validateSessionModelIntentRequest(value), /plain object/, `request must refuse ${label}`);
    assert.throws(() => validateSessionModelEffortAction(value), /plain object/, `effortAction must refuse ${label}`);
  }
  // A NULL-PROTOTYPE record is still a JSON-shaped object and stays supported.
  assert.equal(validateSessionModelIntentRequest(Object.assign(Object.create(null), request())).modelId, 'opus',
    'a null-prototype record is a plain JSON object and is supported');

  // Legacy means the approval property is ABSENT. A PRESENT null/undefined approval is malformed — a
  // silent downgrade would drop an approval the caller really wrote and bypass the commit CAS.
  for (const [label, value] of [['null', null], ['undefined', undefined]]) {
    assert.throws(() => validateSessionModelIntentRequest(request({ approval: value })), /plain object/,
      `a present ${label} approval is malformed, never legacy`);
  }
  assert.equal(Object.hasOwn(validateSessionModelIntentRequest(request()), 'approval'), false,
    'an omitted approval property keeps the legacy semantics exactly');

  // Effort agreement: '' requires delete; null permits none or an accepted delete; a level requires set.
  assert.throws(() => validateSessionModelIntentRequest({ ...withAction({ action: 'none', value: null }), effort: '' }),
    /empty only for the approved delete action/, 'an explicit empty effort with an immutable none is contradictory');
  assert.equal(validateSessionModelIntentRequest({ ...withAction({ action: 'delete', value: null }), effort: '' }).effort, '',
    'an explicit empty effort with the accepted delete is the intended explicit-default request');
  assert.equal(validateSessionModelIntentRequest({ ...withAction({ action: 'none', value: null }), effort: null }).effort, null,
    'a null effort permits none');
  assert.equal(validateSessionModelIntentRequest({ ...withAction({ action: 'delete', value: null }), effort: null }).effort, null,
    'a null effort permits an accepted supported drop');
  assert.throws(() => validateSessionModelIntentRequest({ ...withAction({ action: 'set', value: 'high' }), effort: 'low' }),
    /agree with the approved set action/, 'a concrete level must match the approved set action');

  // Classification is driven by the validated target ROUTE CONTEXT, not a model-id spelling heuristic.
  assert.deepEqual(classifySessionModelIntentSelection({ agentType: 'claude', modelId: 'default', routeId: null }),
    { selection: null, selectionKind: 'default' });
  assert.deepEqual(classifySessionModelIntentSelection({ agentType: 'claude', modelId: 'default', routeId: 'wp2a-gen2-route' }),
    { selection: 'default', selectionKind: 'concrete' });
  assert.deepEqual(classifySessionModelIntentSelection({ agentType: 'codex', modelId: 'default', routeId: null }),
    { selection: 'default', selectionKind: 'concrete' });
});

// ---------------------------------------------------------------------------
// A COMMITTED CTM lead-model switch writes or clears the pin in the SAME
// transaction as the journal state, so a cold resume replays the model the user picked in CTM.
//
// Everything here drives the real transition journal (begin/advance/stage/commit) through the db.js
// exports and the surface fixtures above, so the pin is observed on the same core handle the commit
// writes through — never through a second, weaker path.
// ---------------------------------------------------------------------------
describe('Claude resume model pin: capture from a committed CTM switch', () => {
  const PIN_TABLE = 'session_lead_model';
  const PIN_PRIOR_SOURCE = 'native-command';
  const PIN_SWITCH_SOURCE = 'ctm-switch';

  // The RAW pin row (snake_case, straight off the core handle) — the public getter is asserted beside
  // it so a mapping bug in either direction cannot hide.
  function pinRow(sessionId) {
    return db.dbFor(PIN_TABLE).prepare(
      'SELECT ctm_session_id,agent,model,source,evidence_id,process_generation FROM session_lead_model WHERE ctm_session_id=?'
    ).get(sessionId) || null;
  }

  // A pin that already existed before the switch below: seeded through the store so the CHECKs are
  // really exercised. `processGeneration` defaults to the generation the committing transition will
  // then write, so the fence is not what decides these cases.
  function seedPriorPin(sessionId, model = 'claude-opus-5-5', processGeneration = 1) {
    assert.equal(db.setSessionLeadModel(sessionId, 'claude', model, {
      source: PIN_PRIOR_SOURCE, evidenceId: 'pin-wp2-prior-event', processGeneration,
    }), 1, 'the prior pin really exists before the switch');
    return pinRow(sessionId);
  }

  // One native Claude switch driven to `awaiting_turn` through the real phase edges.
  function driveNativeSwitch({
    sessionId, transitionId, generation = 1, modelId, effort = null, effortOnly = false, approval = null, harness = 'claude-code',
  }) {
    const thread = `${sessionId}-thread`;
    surfaceCreateSession({ sessionId, thread });
    return surfaceDriveNativeTransition({
      sessionId, transitionId, generation, thread, harness,
      request: { modelId, effort, scope: 'session', effortOnly },
      ...(approval ? { approval } : {}),
    });
  }

  test('a committed native Claude switch writes the pin in the same transaction as the committed state', () => {
    const sessionId = 'pin-wp2-ac2a-session-0001';
    const fixture = driveNativeSwitch({
      sessionId, transitionId: 'pin-wp2-ac2a-transition-1', modelId: 'claude-opus-5-5',
    });
    assert.equal(fixture.targetGeneration, 2);
    assert.equal(db.getSessionLeadModel(sessionId), null, 'nothing is pinned before the switch commits');
    assert.equal(db.getCodingModelTransition(fixture.transitionId).state, 'awaiting_turn');

    const committed = db.commitCodingModelTransition(surfaceNativeCommitInput(fixture));
    assert.equal(committed.committed, true, `the native switch must commit (${JSON.stringify(committed)})`);
    // The journal state and the pin are both observable, together, from the one transaction.
    assert.equal(db.getCodingModelTransition(fixture.transitionId).state, 'committed');
    assert.deepEqual(pinRow(sessionId), {
      ctm_session_id: sessionId,
      agent: 'claude',
      model: 'claude-opus-5-5',
      source: PIN_SWITCH_SOURCE,
      evidence_id: fixture.transitionId,
      process_generation: fixture.targetGeneration,
    }, 'the pin names the committed switch, its model verbatim, the CTM source and the target generation');
    const pin = db.getSessionLeadModel(sessionId);
    assert.equal(pin.model, 'claude-opus-5-5');
    assert.equal(pin.evidenceId, fixture.transitionId, 'the journal transition id is the durable evidence');
    assert.equal(pin.processGeneration, fixture.targetGeneration);
    assert.match(pin.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'updated_at is an ISO timestamp');

    // A verbatim alias stays an alias: the pin is what the request said, never a normalisation.
    const aliasSession = 'pin-wp2-ac2a-alias-0001';
    const aliasFixture = driveNativeSwitch({
      sessionId: aliasSession, transitionId: 'pin-wp2-ac2a-transition-2', modelId: 'opus[1m]',
    });
    assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(aliasFixture)).committed, true);
    assert.equal(pinRow(aliasSession).model, 'opus[1m]', 'an alias (and its [1m] decoration) is stored verbatim');
  });

  test('a late transactional abort rolls the pin back with the committed state', () => {
    const sessionId = 'pin-wp2-ac2a-rollback-0001';
    const thread = `${sessionId}-thread`;
    surfaceCreateSession({ sessionId, thread });
    // A first, legitimate switch really writes the pin …
    const first = surfaceDriveNativeTransition({
      sessionId, transitionId: 'pin-wp2-ac2a-transition-rollback-1', generation: 1, thread,
      request: { modelId: 'claude-opus-5-5', effort: null, scope: 'session', effortOnly: false },
    });
    assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(first)).committed, true);
    const survivedPin = pinRow(sessionId);
    assert.equal(survivedPin.model, 'claude-opus-5-5', 'the first switch really pinned its model');
    assert.equal(survivedPin.process_generation, 2);
    // … and a second switch at a HIGHER generation (4 >= 2, so the fence is not what decides) aborts
    // AFTER its own pin write: the journal's committed-state update is the last statement of the
    // transaction, so a failure there must roll the pin back with everything else.
    const second = surfaceDriveNativeTransition({
      sessionId, transitionId: 'pin-wp2-ac2a-transition-rollback-2', generation: 3, thread,
      request: { modelId: 'claude-sonnet-4-5-20250929', effort: null, scope: 'session', effortOnly: false },
    });
    assert.equal(second.targetGeneration, 4);
    const transitions = db.dbFor('coding_model_transitions');
    transitions.exec(`CREATE TRIGGER pin_wp2_late_commit_abort BEFORE UPDATE ON coding_model_transitions
      WHEN NEW.state='committed' AND NEW.transition_id='${second.transitionId}'
      BEGIN SELECT RAISE(ABORT,'pin-wp2-late-commit'); END`);
    try {
      const error = surfaceThrown(() => db.commitCodingModelTransition(surfaceNativeCommitInput(second)));
      assert.match(String(error.message), /pin-wp2-late-commit/, 'the fixture failure is the intended late transaction abort');
    } finally {
      transitions.exec('DROP TRIGGER IF EXISTS pin_wp2_late_commit_abort');
    }
    assert.equal(db.getCodingModelTransition(second.transitionId).state, 'awaiting_turn', 'the journal state rolled back');
    assert.deepEqual(pinRow(sessionId), survivedPin,
      'the aborted switch left the PREVIOUS pin: neither its model nor its generation moved');
    assert.equal(db.dbFor(PIN_TABLE).prepare('SELECT COUNT(*) AS n FROM session_lead_model WHERE ctm_session_id=?').get(sessionId).n, 1,
      'exactly the one surviving row exists — no extra row was created by the aborted commit');
  });

  test('a refused switch (revision conflict, wrong completed turn, moved intent) leaves a previously stored pin unchanged', () => {
    // (a) The journal revision moved on: the commit CAS refuses before any mutation, and the same
    // transition then still commits for real — the refusal is non-destructive, not a burned switch.
    const revisionSession = 'pin-wp2-ac2b-revision-0001';
    const revisionFixture = driveNativeSwitch({
      sessionId: revisionSession, transitionId: 'pin-wp2-ac2b-transition-revision-1', modelId: 'claude-sonnet-4-5-20250929',
    });
    const priorRevisionPin = seedPriorPin(revisionSession);
    const stale = db.commitCodingModelTransition(surfaceNativeCommitInput(revisionFixture, { expectedRevision: revisionFixture.awaitingRevision + 3 }));
    assert.equal(stale.committed, false, 'a stale journal revision never commits');
    assert.deepEqual(pinRow(revisionSession), priorRevisionPin, 'a stale-revision refusal leaves the pin exactly as it was');
    assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(revisionFixture)).committed, true, 'the switch was not burned by the refusal');
    assert.equal(pinRow(revisionSession).model, 'claude-sonnet-4-5-20250929', 'the legitimately committed switch does move the pin');

    // (b) A completed turn that does not prove the target: refused, and the pin is untouched.
    const turnSession = 'pin-wp2-ac2b-turn-0001';
    const turnFixture = driveNativeSwitch({
      sessionId: turnSession, transitionId: 'pin-wp2-ac2b-transition-turn-1', modelId: 'claude-sonnet-4-5-20250929',
    });
    const priorTurnPin = seedPriorPin(turnSession);
    const wrongTurn = db.commitCodingModelTransition(surfaceNativeCommitInput(turnFixture, { completedTurnId: '   ' }));
    assert.equal(wrongTurn.committed, false, 'a blank completed turn never confirms a switch');
    const wrongGeneration = db.commitCodingModelTransition(surfaceNativeCommitInput(turnFixture, { completedGeneration: turnFixture.targetGeneration + 1 }));
    assert.equal(wrongGeneration.committed, false, 'a completed generation that is not the target one never confirms a switch');
    assert.deepEqual(pinRow(turnSession), priorTurnPin, 'a wrong completed proof leaves the pin exactly as it was');
    assert.equal(pinRow(turnSession).process_generation, priorTurnPin.process_generation);

    // (c) The approved intent moved between the claim and the confirmation: the typed revision conflict
    // is refused, so a switch that WOULD have moved the pin to another model moves nothing.
    const intentSession = 'pin-wp2-ac2b-intent-0001';
    const intentThread = `${intentSession}-thread`;
    surfaceCreateSession({ sessionId: intentSession, thread: intentThread });
    const first = surfaceDriveNativeTransition({
      sessionId: intentSession, transitionId: 'pin-wp2-ac2b-transition-intent-1', generation: 1, thread: intentThread,
      request: { modelId: 'claude-opus-5-5', effort: null, scope: 'session', effortOnly: false },
      approval: surfaceApproval({ ctmSessionId: intentSession, providerSessionId: intentThread, processGeneration: 1, effortAction: { action: 'none', value: null } }),
    });
    const firstCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(first));
    assert.equal(firstCommit.committed, true, `the prior approved switch must commit for real (${JSON.stringify(firstCommit)})`);
    const priorIntentPin = pinRow(intentSession);
    assert.equal(priorIntentPin.model, 'claude-opus-5-5');
    assert.equal(priorIntentPin.process_generation, 2);
    const second = surfaceDriveNativeTransition({
      sessionId: intentSession, transitionId: 'pin-wp2-ac2b-transition-intent-2', generation: 2, thread: intentThread,
      request: { modelId: 'claude-sonnet-4-5-20250929', effort: null, scope: 'session', effortOnly: false },
      approval: {
        ...surfaceApproval({ ctmSessionId: intentSession, providerSessionId: intentThread, processGeneration: 2, effortAction: { action: 'none', value: null } }),
        expectedIntentRevision: 1,
      },
    });
    // SQL-only fixture interference, exactly like the earlier refusal case: an EXTERNAL authority
    // committed a newer VALID intent revision between the claim and the confirmation.
    const currentIntent = db.dbFor('session_model_intent').prepare('SELECT intent_json FROM session_model_intent WHERE ctm_session_id=?').get(intentSession);
    db.dbFor('session_model_intent').prepare('UPDATE session_model_intent SET revision=?, intent_json=? WHERE ctm_session_id=?')
      .run(2, JSON.stringify({ ...JSON.parse(currentIntent.intent_json), revision: 2 }), intentSession);
    const movedIntent = db.commitCodingModelTransition(surfaceNativeCommitInput(second));
    assert.equal(movedIntent.committed, false, 'a newer committed intent cannot be overwritten');
    assert.equal(movedIntent.code, 'model_revision_changed');
    assert.deepEqual(pinRow(intentSession), priorIntentPin, 'the refused switch left the pin on the prior choice and generation');
  });

  test('a routed target clears the pin; an effort-only, legacy or malformed request leaves it alone', () => {
    // (a) Routed target: the route owns the model, so a stale native pin must not outlive it.
    const routedSession = 'pin-wp2-ac2c-routed-0001';
    const routed = surfaceDriveRoutedTransition({
      sessionId: routedSession, transitionId: 'pin-wp2-ac2c-transition-routed-1',
      sourceThread: `${routedSession}-source`, targetThread: `${routedSession}-target`,
      request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
      approval: surfaceApproval({ ctmSessionId: routedSession, providerSessionId: `${routedSession}-source`, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
    });
    assert.ok(seedPriorPin(routedSession), 'the native pin exists before the routed switch');
    const routedCommit = db.commitCodingModelTransition(surfaceRoutedCommitInput(routed));
    assert.equal(routedCommit.committed, true, `the routed switch must commit (${JSON.stringify(routedCommit)})`);
    assert.equal(db.getSessionLeadModel(routedSession), null, 'a committed routed target deletes the native pin');

    // The delete is inside the transaction: a routed commit that aborts in its own staged-token block
    // restores the native pin it replaced (the existing staged-token mismatch fixture).
    const abortedSession = 'pin-wp2-ac2c-routed-abort-0001';
    const aborted = surfaceDriveRoutedTransition({
      sessionId: abortedSession, transitionId: 'pin-wp2-ac2c-transition-routed-abort-1',
      sourceThread: `${abortedSession}-source`, targetThread: `${abortedSession}-target`,
      request: { modelId: 'sonnet', effort: 'high', scope: 'session', effortOnly: false },
      approval: surfaceApproval({ ctmSessionId: abortedSession, providerSessionId: `${abortedSession}-source`, processGeneration: 1, effortAction: { action: 'set', value: 'high' } }),
    });
    const priorAbortedPin = seedPriorPin(abortedSession);
    db.dbFor('session_lead_token_staging').prepare('DELETE FROM session_lead_token_staging WHERE ctm_session_id=?').run(abortedSession);
    const abortError = surfaceThrown(() => db.commitCodingModelTransition(surfaceRoutedCommitInput(aborted)));
    assert.match(String(abortError.message), /staged token ownership does not match transition generation/);
    assert.deepEqual(pinRow(abortedSession), priorAbortedPin, 'the pin delete rolled back with the aborted routed commit');

    // (a2) The transition's "model default": the literal `default` is
    // a model the CLI resolves (the account default) and NOT the absence of a pin, so this native
    // Claude switch STORES it verbatim — clearing instead would make the next cold resume follow the
    // managed policy (opusplan → Sonnet) while the CLI had displayed Opus 5.5 "(default)". Driven
    // through the approved path, so the pin writer and the intent writer are proved to agree on the
    // same request document.
    const defaultSession = 'pin-wp2-ac2c-default-0001';
    const defaultThread = `${defaultSession}-thread`;
    surfaceCreateSession({ sessionId: defaultSession, thread: defaultThread });
    const priorDefaultPin = seedPriorPin(defaultSession);
    assert.ok(priorDefaultPin, 'the pin exists before the default-following switch');
    const defaultFixture = surfaceDriveNativeTransition({
      sessionId: defaultSession, transitionId: 'pin-wp2-ac2c-transition-default-1', generation: 1, thread: defaultThread,
      request: { modelId: 'default', effort: null, scope: 'session', effortOnly: false },
      approval: surfaceApproval({ ctmSessionId: defaultSession, providerSessionId: defaultThread, processGeneration: 1, effortAction: { action: 'none', value: null } }),
    });
    const defaultCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(defaultFixture));
    assert.equal(defaultCommit.committed, true, `the default-following switch must commit (${JSON.stringify(defaultCommit)})`);
    assert.equal(defaultCommit.intent.selection, null, 'the intent really is the default-following selection');
    assert.equal(defaultCommit.intent.selectionKind, 'default');
    assert.deepEqual(pinRow(defaultSession), {
      ctm_session_id: defaultSession,
      agent: 'claude',
      model: 'default',
      source: PIN_SWITCH_SOURCE,
      evidence_id: defaultFixture.transitionId,
      process_generation: defaultFixture.targetGeneration,
    }, 'a "model default" switch STORES the literal default: the pin replays --model default on the next cold resume');
    // The store row is only replayable because the ONE spelling validator admits the literal.
    assert.equal(isValidOverrideModel('default'), true, 'the override-model validator admits the literal default');

    // (b) An effort-only request moves the effort, never the model.
    const effortSession = 'pin-wp2-ac2c-effort-0001';
    const effortFixture = driveNativeSwitch({
      sessionId: effortSession, transitionId: 'pin-wp2-ac2c-transition-effort-1', modelId: 'claude-sonnet-4-5-20250929',
      effort: 'high', effortOnly: true,
    });
    const priorEffortPin = seedPriorPin(effortSession);
    const effortCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(effortFixture, { effort: 'high' }));
    assert.equal(effortCommit.committed, true, 'an effort-only switch still commits');
    assert.equal(db.getSessionLeadEffort(effortSession).effort, 'high', 'the effort really moved');
    assert.deepEqual(pinRow(effortSession), priorEffortPin, 'an effort-only pick is not a model change');

    // (c) A legacy or malformed persisted request neither pins nor breaks the commit.
    const legacySession = 'pin-wp2-ac2c-legacy-0001';
    surfaceCreateSession({ sessionId: legacySession, thread: `${legacySession}-thread` });
    const priorLegacyPin = seedPriorPin(legacySession);
    const requestShapes = [
      ['the empty legacy request object', '{}'],
      ['a request whose modelId is not a string', '{"modelId":42,"effort":null,"scope":"session","effortOnly":false}'],
      ['a JSON array', '[]'],
      ['JSON null', 'null'],
      ['a request with no modelId at all', '{"effort":"high","scope":"session","effortOnly":false}'],
    ];
    requestShapes.forEach(([label, raw], index) => {
      const fixture = driveNativeSwitch({
        sessionId: legacySession, transitionId: `pin-wp2-ac2c-transition-legacy-${index}`, modelId: 'claude-sonnet-4-5-20250929',
      });
      db.dbFor('coding_model_transitions').prepare('UPDATE coding_model_transitions SET request_json=? WHERE transition_id=?')
        .run(raw, fixture.transitionId);
      const committed = db.commitCodingModelTransition(surfaceNativeCommitInput(fixture));
      assert.equal(committed.committed, true, `${label} must not break the commit (${JSON.stringify(committed)})`);
      assert.deepEqual(pinRow(legacySession), priorLegacyPin, `${label} leaves the pin untouched`);
    });

    // A request_json that is not JSON AT ALL cannot even be stored: the journal's own
    // `CHECK(json_valid(request_json))` refuses it at the schema, so the writer's defensive parse is
    // belt-and-braces for a shape the table cannot hold (and the commit's intent CAS refuses it typed
    // first). The schema refusal is asserted rather than assumed.
    const unparseable = driveNativeSwitch({
      sessionId: legacySession, transitionId: 'pin-wp2-ac2c-transition-unparseable', modelId: 'claude-sonnet-4-5-20250929',
    });
    assert.throws(() => db.dbFor('coding_model_transitions')
      .prepare('UPDATE coding_model_transitions SET request_json=? WHERE transition_id=?')
      .run('{"modelId":', unparseable.transitionId), /json_valid\(request_json\)/,
    'an unparseable persisted request is refused by the journal schema itself');
    assert.deepEqual(pinRow(legacySession), priorLegacyPin, 'the refused fixture write leaves the pin untouched');
  });

  test('a Codex or otherwise non-Claude harness never writes the pin', () => {
    // (a) A real codex-cli target with a real codex provider mapping.
    const codexSession = 'pin-wp2-ac2d-codex-0001';
    const codexThread = `${codexSession}-thread`;
    surfaceCreateSession({ sessionId: codexSession, thread: codexThread, label: 'pinned codex', provider: 'codex', cmd: 'codex' });
    const codexFixture = surfaceDriveNativeTransition({
      sessionId: codexSession, transitionId: 'pin-wp2-ac2d-transition-codex-1', generation: 1, thread: codexThread, harness: 'codex-cli',
      request: { modelId: 'gpt-5.6-terra', effort: null, scope: 'session', effortOnly: false },
    });
    const codexCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(codexFixture));
    assert.equal(codexCommit.committed, true, `a Codex switch still commits (${JSON.stringify(codexCommit)})`);
    assert.equal(db.getSessionLeadModel(codexSession), null, 'a Codex target is never a Claude pin');
    assert.equal(db.dbFor(PIN_TABLE).prepare('SELECT COUNT(*) AS n FROM session_lead_model WHERE ctm_session_id=?').get(codexSession).n, 0);

    // (b) An UNSUPPORTED harness on a legacy journal: the pin writer adds no throw path, so the commit
    // still succeeds and simply pins nothing (the legacy path never validated a harness).
    const otherSession = 'pin-wp2-ac2d-other-0001';
    const otherFixture = driveNativeSwitch({
      sessionId: otherSession, transitionId: 'pin-wp2-ac2d-transition-other-1', modelId: 'gemini-3-pro', harness: 'gemini-cli',
    });
    const otherCommit = db.commitCodingModelTransition(surfaceNativeCommitInput(otherFixture));
    assert.equal(otherCommit.committed, true, `an unsupported harness still commits (${JSON.stringify(otherCommit)})`);
    assert.equal(db.getSessionLeadModel(otherSession), null, 'an unsupported harness pins nothing');
  });

  test('a newer pin generation is not overwritten by an older committed switch', () => {
    const sessionId = 'pin-wp2-ac2e-session-0001';
    // The session (and its core row) exists first: a pin is a child of ctm_sessions, so seeding one
    // for a session that does not exist is a FOREIGN KEY error, not a pin.
    surfaceCreateSession({ sessionId, thread: `${sessionId}-thread` });
    const newerPin = seedPriorPin(sessionId, 'claude-opus-5-5', 9);
    const older = driveNativeSwitch({
      sessionId, transitionId: 'pin-wp2-ac2e-transition-1', modelId: 'claude-sonnet-4-5-20250929',
    });
    assert.equal(older.targetGeneration, 2, 'the switch really commits at a LOWER generation than the stored pin');
    assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(older)).committed, true, 'the switch itself still commits');
    assert.deepEqual(pinRow(sessionId), newerPin, 'a lower generation cannot replace a newer pin');

    // An EQUAL generation is not stale: it replaces the row (last accepted event wins within a generation).
    const equal = surfaceDriveNativeTransition({
      sessionId, transitionId: 'pin-wp2-ac2e-transition-2', generation: 8, thread: `${sessionId}-thread`,
      request: { modelId: 'claude-sonnet-4-5-20250929', effort: null, scope: 'session', effortOnly: false },
    });
    assert.equal(equal.targetGeneration, 9);
    assert.equal(db.commitCodingModelTransition(surfaceNativeCommitInput(equal)).committed, true);
    assert.equal(pinRow(sessionId).model, 'claude-sonnet-4-5-20250929', 'an equal generation replaces the pin');
    assert.equal(pinRow(sessionId).process_generation, 9);
    assert.equal(pinRow(sessionId).evidence_id, equal.transitionId, 'the winning row names its own transition');
  });

  test('a core handle without the pin table still commits (a cold pre-v54 boot)', () => {
    const sessionId = 'pin-wp2-ac2f-session-0001';
    const fixture = driveNativeSwitch({
      sessionId, transitionId: 'pin-wp2-ac2f-transition-1', modelId: 'claude-opus-5-5',
    });
    // The commit runs on the CORE handle and the pin lives on the core handle, so the absence is
    // simulated by renaming that one table out of the way for the duration of the commit.
    const core = db.dbFor('coding_model_transitions');
    core.exec('ALTER TABLE session_lead_model RENAME TO session_lead_model_wp2f_absent');
    try {
      assert.equal(db.dbFor('session_lead_model').prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='session_lead_model'").get(), undefined,
        'the fixture really removes the table the writer guards on');
      const committed = db.commitCodingModelTransition(surfaceNativeCommitInput(fixture));
      assert.equal(committed.committed, true, `a commit on a pin-less schema must still succeed (${JSON.stringify(committed)})`);
      assert.equal(db.getCodingModelTransition(fixture.transitionId).state, 'committed');
    } finally {
      core.exec('ALTER TABLE session_lead_model_wp2f_absent RENAME TO session_lead_model');
    }
    assert.equal(db.getSessionLeadModel(sessionId), null, 'nothing was pinned while the table was absent');
  });
});
