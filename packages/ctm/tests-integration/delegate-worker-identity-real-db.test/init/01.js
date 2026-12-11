'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BetterSqlite = require('better-sqlite3');



// Regression test for the live finding where markWorkerAgentSession's separate INSERT
// into agent_sessions raced the still-uncommitted ctm_sessions parent row and lost to a
// FOREIGN KEY constraint failure, silently swallowed by a console.warn.
//
// The identity marker moved AGAIN, this time off agent_sessions entirely
// and into the new worker_sessions table -- one table, one writer
// (lib/session-create/delegate-worker.js). It still rides the SAME atomic write
// session-create already performs (lib/session-create/provider-process.js's `workerRow` ->
// db.js's insertWorkerSession, called from createSessionWithStartupTask's ONE transaction)
// instead of a second, later, separately-timed INSERT. This proves that write against a
// REAL sqlite DB with foreign_keys ON (tests/helpers/temp-db.js's cloneDb, never a fake
// dbModule), that agent_sessions.agent_role is left UNTOUCHED by the delegate path,
// and that a simulated restart (close/reopen the db, fresh in-memory session map)
// re-arms the in-memory markers from worker_sessions.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }






S.tempDb = require('../../../tests/helpers/temp-db');
S.delegateWorker = require('../../../lib/session-create/delegate-worker');
// createWorkerSession now calls admission.admit() on every launch --
// this file creates several 'test-route' workers across its tests and never ends them, so
// the shared in-memory admission module (a process singleton) must be reset before each
// test or a later test's launch throttles/hits-cap against an earlier test's still-open
// inflight count, which has nothing to do with what THIS file is testing.
S.workerAdmission = require('../../../lib/worker-admission');
{ const __split_t = require('../../../lib/migrations/v35-delegated-worker-runtime'); S.migrateToV35 = __split_t.migrateToV35; }
{ const __split_t = require('../../../lib/migrations/v51-native-lead-transport'); S.migrateToV51 = __split_t.migrateToV51; }

S.db = require('../../../db');
S.dbDir = undefined;

S.before(() => {
  S.dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-identity-db-'));
  S.tempDb.cloneDb(S.dbDir, { name: 'task-manager.db', dbModule: S.db });
});

S.test.beforeEach(() => {
  S.workerAdmission._reset();
});

S.after(() => {
  try { S.db.closeDb && S.db.closeDb(); } catch { /* best-effort */ }
  fs.rmSync(S.dbDir, { recursive: true, force: true });
});

S.test('v35 upgrades a minimal legacy worker_sessions table idempotently', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    isolated.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY)');
    isolated.prepare('INSERT INTO worker_sessions (ctm_session_id) VALUES (?)').run('legacy-worker');
    let schemaVersion = 32;
    const migrate = () => S.migrateToV35({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; } });
    migrate();
    migrate();

    const columns = isolated.prepare('PRAGMA table_info(worker_sessions)').all();
    const names = columns.map((column) => column.name);
    assert.equal(names.filter((name) => name === 'launch_json').length, 1);
    assert.equal(names.filter((name) => name === 'runtime_json').length, 1);
    assert.equal(names.filter((name) => name === 'generation').length, 1);
    assert.equal(schemaVersion, 35);
    assert.deepEqual(
      isolated.prepare('SELECT launch_json, runtime_json, generation FROM worker_sessions WHERE ctm_session_id = ?').get('legacy-worker'),
      { launch_json: '', runtime_json: '', generation: 1 },
    );
  } finally {
    isolated.close();
  }
});

S.test('v34 worker database clone upgrades launch/runtime metadata and route index at v35', () => {
  // `before()` cloned the existing DB fixture into dbDir. Remove only the v35 additions
  // from that isolated worker-domain copy to model a database that stopped at v34.
  const workerDb = S.db.getDomainDb('core');
  workerDb.exec('DROP INDEX IF EXISTS worker_sessions_route_terminal');
  for (const name of ['generation', 'runtime_json', 'launch_json']) {
    const columns = new Set(workerDb.prepare('PRAGMA table_info(worker_sessions)').all().map((column) => column.name));
    if (columns.has(name)) workerDb.exec(`ALTER TABLE worker_sessions DROP COLUMN ${name}`);
  }

  let schemaVersion = 34;
  S.migrateToV35({ getDb: () => workerDb, setSchemaVersion: (version) => { schemaVersion = version; } });

  const columns = new Set(workerDb.prepare('PRAGMA table_info(worker_sessions)').all().map((column) => column.name));
  assert.ok(columns.has('launch_json'));
  assert.ok(columns.has('runtime_json'));
  assert.ok(columns.has('generation'));
  assert.ok(workerDb.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worker_sessions_route_terminal'").get());
  assert.equal(schemaVersion, 35);
});

// The durable transport identity on a persisted lead-token owner. v51 is additive, so every row written
// before it — and every caller that does not name a carrier — keeps the legacy /r/ + CTM-Bearer lane
// and is never reinterpreted as an mtls-v1 owner of the fixed public /native-lead/v1 endpoint. Its third
// column is the PUBLIC settings-resource locator (`native_settings_ref`, exactly 32 lowercase hex) the
// parent reserves before dispatch: a directory reference, never a credential, and never a substitute for
// the certificate.
S.test('v51 adds the native transport carrier, certificate fingerprint and public settings reference idempotently and keeps a pre-existing row on the legacy lane', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    isolated.exec(`CREATE TABLE session_lead_token (
      ctm_session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL, model TEXT NOT NULL,
      token TEXT NOT NULL, created_at TEXT NOT NULL
    )`);
    isolated.prepare(`INSERT INTO session_lead_token
      (ctm_session_id, agent, route_id, alias, model, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-native-owner', 'claude', '@subagent-pick', 'anthropic-oauth', 'memda-worker', `ctml_${'a'.repeat(32)}`, 'now');

    let schemaVersion = 50;
    const log = { log() {} };
    const migrate = () => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log });
    migrate();
    migrate(); // a replay (restored snapshot, or a second boot) must be a no-op, not a duplicate column

    const columns = isolated.prepare('PRAGMA table_info(session_lead_token)').all();
    const carrier = columns.filter((column) => column.name === 'native_transport');
    const fingerprintColumn = columns.filter((column) => column.name === 'native_cert_fingerprint');
    const settingsRefColumn = columns.filter((column) => column.name === 'native_settings_ref');
    assert.equal(carrier.length, 1);
    assert.equal(carrier[0].type, 'TEXT');
    assert.equal(carrier[0].notnull, 1);
    assert.equal(fingerprintColumn.length, 1);
    assert.equal(fingerprintColumn[0].type, 'TEXT');
    assert.equal(fingerprintColumn[0].notnull, 0, 'the legacy lane has no certificate, so the column is nullable');
    assert.equal(settingsRefColumn.length, 1);
    assert.equal(settingsRefColumn[0].type, 'TEXT');
    assert.equal(settingsRefColumn[0].notnull, 0, 'the legacy lane has no reserved directory, so the column is nullable');
    assert.equal(settingsRefColumn[0].dflt_value, null, 'and it has no default: a locator is never invented for a row');
    assert.equal(schemaVersion, 51);
    const stored = isolated.prepare('SELECT native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?')
      .get('legacy-native-owner');
    assert.equal(stored.native_transport, 'legacy-bearer', 'a row written before v51 keeps the legacy lane');
    assert.equal(stored.native_cert_fingerprint, null, 'and carries no certificate');
    assert.equal(stored.native_settings_ref, null, 'and names no settings directory');

    const digest = 'a1'.repeat(32);
    const settingsRef = 'b1'.repeat(16);
    assert.equal(settingsRef.length, 32, 'sanity: the fixture is a 32-character locator');
    const writeIdentity = isolated.prepare('UPDATE session_lead_token SET native_transport = ?, native_cert_fingerprint = ?, native_settings_ref = ? WHERE ctm_session_id = ?');
    assert.doesNotThrow(() => writeIdentity.run('mtls-v1', digest, settingsRef, 'legacy-native-owner'),
      'the CHECK admits the mTLS carrier with a well-formed digest and settings locator');
    // The retired, unshipped capability vocabulary is NOT the mTLS carrier, and neither is any other
    // spelling of the lane.
    for (const value of ['endpoint-v1', 'plaintext', 'MTLS-V1', '', 'legacy', 7]) {
      assert.throws(() => writeIdentity.run(value, digest, settingsRef, 'legacy-native-owner'), /CHECK constraint/, JSON.stringify(value));
    }
    // Nor is any digest the CHECK cannot trust: an explicit IS NOT NULL is what stops a NULL from
    // passing the mtls-v1 branch, and the length/GLOB pair is what stops wrong-case, short and
    // non-hex values.
    for (const value of [null, '', digest.toUpperCase(), digest.slice(0, 63), `${digest}0`, `g${digest.slice(1)}`]) {
      assert.throws(() => writeIdentity.run('mtls-v1', value, settingsRef, 'legacy-native-owner'), /CHECK constraint/, JSON.stringify(value));
    }
    // A legacy row may never carry a certificate.
    assert.throws(() => writeIdentity.run('legacy-bearer', digest, settingsRef, 'legacy-native-owner'), /CHECK constraint/);
    // ...and the same rule for the public settings locator: an mTLS row must name exactly 32 lowercase
    // hex characters, and a legacy row must name none at all.
    for (const value of [null, '', settingsRef.toUpperCase(), settingsRef.slice(0, 31), `${settingsRef}0`,
      `g${settingsRef.slice(1)}`, 7, digest]) {
      assert.throws(() => writeIdentity.run('mtls-v1', digest, value, 'legacy-native-owner'), /CHECK constraint/,
        `settings ref ${JSON.stringify(value)}`);
    }
    assert.throws(() => writeIdentity.run('legacy-bearer', null, settingsRef, 'legacy-native-owner'), /CHECK constraint/,
      'the legacy lane may not name a reserved directory either');
    assert.deepEqual({ ...isolated.prepare('SELECT native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?')
      .get('legacy-native-owner') }, { native_transport: 'mtls-v1', native_cert_fingerprint: digest, native_settings_ref: settingsRef },
      'the accepted write is the one that survived; every refusal left the row intact');
  } finally {
    isolated.close();
  }
});

// A restore that stopped after one or two of the three ALTERs — the carrier column exists and the rest
// do not — must be COMPLETED rather than rejected: the ladder re-applies the missing column(s) and then
// validates the triple it just completed, leaving the pre-existing legacy row untouched.
S.test('v51 completes a restore that ran only one or two of the ALTERs before stamping it', () => {
  const carrierColumn = `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1'))`;
  const fingerprintColumn = `native_cert_fingerprint TEXT
      CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
        OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
          AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`;
  for (const [label, restored] of [['only the first ALTER', carrierColumn],
    ['only the first two ALTERs', `${carrierColumn}, ${fingerprintColumn}`]]) {
    const isolated = new BetterSqlite(':memory:');
    try {
      isolated.exec(`CREATE TABLE session_lead_token (
        ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
        model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL,
        ${restored}
      )`);
      isolated.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run('partial-owner', 'claude', '@subagent-pick', 'anthropic-oauth', 'memda-worker', `ctml_${'b'.repeat(32)}`, 'now');

      let schemaVersion = 0;
      S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log: { log() {} } });
      assert.equal(schemaVersion, 51, `${label}: the missing columns are added, then the triple is validated`);
      assert.deepEqual(isolated.prepare('PRAGMA table_info(session_lead_token)').all()
        .filter((column) => column.name.startsWith('native_'))
        .map((column) => [column.name, column.type, column.notnull]),
      [['native_transport', 'TEXT', 1], ['native_cert_fingerprint', 'TEXT', 0], ['native_settings_ref', 'TEXT', 0]], label);
      assert.equal(isolated.prepare('SELECT native_cert_fingerprint, native_settings_ref, native_transport FROM session_lead_token WHERE ctm_session_id = ?')
        .get('partial-owner').native_cert_fingerprint, null, label);
      assert.equal(isolated.prepare('SELECT native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?')
        .get('partial-owner').native_settings_ref, null, `${label}: the completed row names no reserved directory`);
      // The columns the completion added are the real constraints, not decorative ones.
      const writeIdentity = isolated.prepare('UPDATE session_lead_token SET native_transport = ?, native_cert_fingerprint = ?, native_settings_ref = ? WHERE ctm_session_id = ?');
      assert.throws(() => writeIdentity.run('mtls-v1', null, null, 'partial-owner'), /CHECK constraint/,
        'an mtls-v1 row can never hold a NULL certificate');
      assert.throws(() => writeIdentity.run('mtls-v1', 'b2'.repeat(32), null, 'partial-owner'), /CHECK constraint/,
        'nor an mTLS row with no settings reference');
      assert.doesNotThrow(() => writeIdentity.run('mtls-v1', 'b2'.repeat(32), 'c2'.repeat(16), 'partial-owner'));
      assert.throws(() => writeIdentity.run('legacy-bearer', 'b2'.repeat(32), 'c2'.repeat(16), 'partial-owner'), /CHECK constraint/,
        'and the legacy lane can never hold a certificate or a settings reference either');
      assert.throws(() => writeIdentity.run('legacy-bearer', null, 'c2'.repeat(16), 'partial-owner'), /CHECK constraint/);
    } finally {
      isolated.close();
    }
  }
});

// A missing prerequisite is not a skip. v46 owns the table this step validates, and a stamped version
// is a claim that the schema was checked — so a database without the table fails BEFORE the version
// moves rather than reporting a migration it never performed.
S.test('v51 refuses a database that is missing its v46 prerequisite table, and never stamps', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    let schemaVersion = 50;
    assert.throws(() => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log: { log() {} } }),
      /requires the v46 session_lead_token table/,
      'a database with no prerequisite table has nothing to validate, so it cannot be stamped as migrated');
    assert.equal(schemaVersion, 50, 'a refused migration never moves the version');
    assert.equal(isolated.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_lead_token'").get(), undefined,
      'and it never invents the prerequisite table it was supposed to validate');
  } finally {
    isolated.close();
  }
});

// The replay half of v51 must be as strict as the fresh path: a restored/partial column that merely
// has the right type and default, but is not CONSTRAINED to the carrier vocabulary and the fingerprint
// (or settings-reference) rule, has to fail closed — accepting it as v51 would leave the door the CHECKs exist to close
// standing open.
S.test('v51 refuses a malformed existing native column instead of stamping it', () => {
  const baseColumns = `ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
      model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL`;
  const validCarrier = `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1'))`;
  const validFingerprint = `native_cert_fingerprint TEXT
      CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
        OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
          AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`;
  for (const [label, column] of [
    ['no CHECK constraint at all', `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer'`],
    ['a CHECK that admits a value outside the vocabulary',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1','plaintext'))`],
    // The retired, unshipped capability vocabulary is not an equivalent spelling: it must never be
    // accepted as the mTLS carrier.
    ['the retired endpoint-v1 vocabulary',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','endpoint-v1'))`],
    ['a CHECK on a different column',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer', agent_guard TEXT CHECK(agent_guard IN ('claude','codex'))`],
    // The stored DDL text can lie about the constraint in two ways the bounded scan must not be
    // fooled by: a literal vocabulary whose case is not the one this schema writes (SQLite compares
    // literals case-sensitively, so that CHECK rejects both supported values), and a clause that only
    // appears inside a comment.
    ['an upper-cased literal vocabulary',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('LEGACY-BEARER','MTLS-V1'))`],
    ['a partially re-cased literal vocabulary',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('Legacy-Bearer','mtls-v1'))`],
    ['a clause that only appears in a line comment',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' -- CHECK(native_transport IN ('legacy-bearer','mtls-v1'))
      `],
    ['a clause that only appears in a block comment',
      `native_transport TEXT NOT NULL DEFAULT 'legacy-bearer', /* CHECK(native_transport IN ('legacy-bearer','mtls-v1')) */ agent_guard TEXT`],
    ['a nullable, defaultless column', 'native_transport TEXT'],
    ['a non-TEXT column',
      `native_transport INTEGER NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1'))`],
    ['a column defaulting to the mTLS lane',
      `native_transport TEXT NOT NULL DEFAULT 'mtls-v1' CHECK(native_transport IN ('legacy-bearer','mtls-v1'))`],
    // ...and the fingerprint half of the pair, with the carrier half left valid so the failure is
    // attributed to the column that actually lies.
    ['a fingerprint column with no CHECK at all', `${validCarrier}, native_cert_fingerprint TEXT`],
    // A default is not decoration: an mtls-v1 row that OMITS the certificate must come out NULL, which
    // is exactly what the paired CHECK requires. A column whose default is a digest can only ever
    // produce rows the CHECK rejects (a legacy row may not carry one), so it is unreachable schema and
    // must never be stamped as v51.
    ['a fingerprint column defaulting to a digest', `${validCarrier}, native_cert_fingerprint TEXT DEFAULT '${'c'.repeat(64)}'
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`],
    ['a fingerprint column defaulting to a non-NULL non-digest', `${validCarrier}, native_cert_fingerprint TEXT DEFAULT 'pending'
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`],
    ['a fingerprint CHECK that would let a NULL through the mtls-v1 branch',
      `${validCarrier}, native_cert_fingerprint TEXT CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
        OR (native_transport='mtls-v1' AND length(native_cert_fingerprint)=64 AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`],
    ['a fingerprint CHECK that only appears in a line comment',
      `${validCarrier}, -- native_cert_fingerprint TEXT CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL) OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64 AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))
        native_cert_fingerprint TEXT`],
    ['a NOT NULL fingerprint column', `${validCarrier}, native_cert_fingerprint TEXT NOT NULL
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`],
    ['a non-TEXT fingerprint column', `${validCarrier}, native_cert_fingerprint INTEGER
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`],
    // ...and the settings-reference half of the triple, with both earlier columns left valid so the
    // failure is attributed to the column that actually lies.
    ['a settings-reference column with no CHECK at all', `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT`],
    // A default is not decoration here either: the paired CHECK requires the value to be absent beside
    // 'legacy-bearer', so a column that manufactures one can only ever produce rows the constraint
    // rejects (or a reserved directory no caller asked for). It is unreachable schema and must never be
    // stamped as v51.
    ['a settings-reference column defaulting to a locator',
      `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT DEFAULT '${'c3'.repeat(16)}'
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
    ['a settings-reference column defaulting to a non-NULL non-locator',
      `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT DEFAULT 'pending'
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
    ['a settings-reference CHECK that would let a NULL through the mtls-v1 branch',
      `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
    ['a settings-reference CHECK that accepts a 64-character digest',
      `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=64
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
    ['a settings-reference CHECK that only appears in a block comment',
      `${validCarrier}, ${validFingerprint}, /* CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL) OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32 AND native_settings_ref NOT GLOB '*[^0-9a-f]*')) */ native_settings_ref TEXT`],
    ['a NOT NULL settings-reference column', `${validCarrier}, ${validFingerprint}, native_settings_ref TEXT NOT NULL
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
    ['a non-TEXT settings-reference column', `${validCarrier}, ${validFingerprint}, native_settings_ref INTEGER
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`],
  ]) {
    const isolated = new BetterSqlite(':memory:');
    try {
      isolated.exec(`CREATE TABLE session_lead_token (${baseColumns}, ${column})`);
      let schemaVersion = 50;
      assert.throws(
        () => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log: { log() {} } }),
        /incomplete|missing its (carrier|fingerprint|settings-reference) CHECK constraint/,
        label,
      );
      assert.equal(schemaVersion, 50, `${label}: a refused column must never be stamped as v51`);
    } finally {
      isolated.close();
    }
  }
});

// The mirror case: an equivalent spelling (different whitespace, reversed order, quoted identifier,
// reversed disjunction) is a valid replay and must stay accepted and idempotent — the strictness above
// is about a MISSING constraint, not about the exact text.
S.test('v51 accepts an equivalent native identity CHECK spelling and keeps the replay idempotent', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    isolated.exec(`CREATE TABLE session_lead_token (
      ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
      model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL,
      native_transport TEXT NOT NULL DEFAULT 'legacy-bearer'
        CHECK ( "native_transport" IN ( 'mtls-v1' , 'legacy-bearer' ) ),
      native_cert_fingerprint TEXT DEFAULT NULL
        CHECK (( "native_transport"='mtls-v1' AND "native_cert_fingerprint" IS NOT NULL
            AND length ( "native_cert_fingerprint" )=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*' )
          OR ( "native_transport"='legacy-bearer' AND "native_cert_fingerprint" IS NULL )),
      native_settings_ref TEXT DEFAULT NULL
        CHECK (( "native_transport"='mtls-v1' AND "native_settings_ref" IS NOT NULL
            AND length ( "native_settings_ref" )=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*' )
          OR ( "native_transport"='legacy-bearer' AND "native_settings_ref" IS NULL ))
    )`);
    let schemaVersion = 50;
    const log = { log() {} };
    const migrate = () => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log });
    migrate();
    assert.equal(schemaVersion, 51, 'an equivalent carrier vocabulary, fingerprint rule and settings-reference rule are a valid replay');
    migrate();
    assert.equal(schemaVersion, 51, 'the replay stays idempotent');

    isolated.prepare(`INSERT INTO session_lead_token
      (ctm_session_id, agent, route_id, alias, model, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('restored-owner', 'claude', '@subagent-pick', 'anthropic-oauth', 'memda-worker', `ctml_${'a'.repeat(32)}`, 'now');
    const restoredRow = isolated.prepare('SELECT native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?').get('restored-owner');
    assert.equal(restoredRow.native_transport, 'legacy-bearer', 'an accepted column still materializes the legacy lane for an old row');
    assert.equal(restoredRow.native_cert_fingerprint, null, 'and an explicit DEFAULT NULL is the same implicit NULL this schema requires');
    assert.equal(restoredRow.native_settings_ref, null, 'and names no reserved directory either');
    assert.throws(() => isolated.prepare('UPDATE session_lead_token SET native_transport = ? WHERE ctm_session_id = ?')
      .run('plaintext', 'restored-owner'), /CHECK constraint/, 'the accepted column still enforces the vocabulary');
    assert.throws(() => isolated.prepare('UPDATE session_lead_token SET native_transport = ? WHERE ctm_session_id = ?')
      .run('mtls-v1', 'restored-owner'), /CHECK constraint/,
    'and the accepted fingerprint rule still refuses an mTLS row with no certificate');
    assert.throws(() => isolated.prepare('UPDATE session_lead_token SET native_transport = ?, native_cert_fingerprint = ? WHERE ctm_session_id = ?')
      .run('mtls-v1', 'd2'.repeat(32), 'restored-owner'), /CHECK constraint/,
    'and the accepted settings-reference rule still refuses an mTLS row with no reserved directory');
    assert.throws(() => isolated.prepare('UPDATE session_lead_token SET native_settings_ref = ? WHERE ctm_session_id = ?')
      .run('e2'.repeat(16), 'restored-owner'), /CHECK constraint/,
    'nor may the legacy lane name one');
  } finally {
    isolated.close();
  }
});

// The row-level half of the same rule: an mTLS owner with no reserved settings directory must never
// survive a migration. On this FRESH path the column is absent, and `ALTER TABLE … ADD COLUMN … CHECK`
// validates the rows that already exist — SQLite has checked pre-existing rows for an added CHECK since
// 3.37.0 (https://www.sqlite.org/lang_altertable.html, the ALTER TABLE section), so this snapshot is refused by the ALTER
// itself. The matcher below accepts either refusal wording because the contract that matters is the
// same — the refusal lands strictly before the stamp — and the guard's own message is pinned exactly by
// the REPLAY case below. Neither path repairs the row: no invented reference, no backfill, no deletion.
S.test('v51 refuses a restored snapshot whose native mTLS row has no valid settings reference, and never fabricates one', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    isolated.exec(`CREATE TABLE session_lead_token (
      ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
      model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL,
      native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1')),
      native_cert_fingerprint TEXT
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))
    )`);
    isolated.prepare(`INSERT INTO session_lead_token
      (ctm_session_id, agent, route_id, alias, model, token, created_at, native_transport, native_cert_fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'mtls-v1', ?)`)
      .run('pre-column-native-owner', 'claude', '@subagent-pick', 'anthropic-oauth', 'memda-worker',
        `ctml_${'c'.repeat(32)}`, 'now', 'f2'.repeat(32));

    let schemaVersion = 50;
    const refused = () => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log: { log() {} } });
    assert.throws(refused, /native_settings_ref|CHECK constraint/,
      'an mTLS row that lost its settings reference is refused, not migrated over');
    assert.equal(schemaVersion, 50, 'a refused snapshot is never stamped as v51');
    // The row itself is untouched: no reference was fabricated, none was backfilled, and nothing was
    // deleted. The read tolerates the column being present or absent rather than asserting a
    // version-dependent detail of how the ALTER aborted.
    const added = isolated.prepare('PRAGMA table_info(session_lead_token)').all().some((column) => column.name === 'native_settings_ref');
    const survivor = isolated.prepare(`SELECT native_transport, native_cert_fingerprint${added ? ', native_settings_ref' : ''}
      FROM session_lead_token WHERE ctm_session_id = ?`).get('pre-column-native-owner');
    assert.deepEqual({ ...survivor, ...(added ? {} : { native_settings_ref: null }) },
      { native_transport: 'mtls-v1', native_cert_fingerprint: 'f2'.repeat(32), native_settings_ref: null },
    'the refused row is left exactly as it was: no fabricated reference, no backfill, no deletion');
    assert.equal(isolated.prepare('SELECT COUNT(*) AS n FROM session_lead_token').get().n, 1);
  } finally {
    isolated.close();
  }
});

// The other reachable form of the same rule: a REPLAY. When the column is already present — a restored
// snapshot, or one whose row was written while CHECK enforcement was off (`PRAGMA
// ignore_check_constraints`) — no ALTER runs at all, so the stored CHECK is never re-evaluated against
// that row and nothing but this step's own row query stands between an orphaned mTLS row and a v51
// stamp.
S.test('v51 refuses an unchecked orphaned mTLS row on replay, where no ALTER runs', () => {
  const isolated = new BetterSqlite(':memory:');
  try {
    isolated.exec(`CREATE TABLE session_lead_token (
      ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
      model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL,
      native_transport TEXT NOT NULL DEFAULT 'legacy-bearer' CHECK(native_transport IN ('legacy-bearer','mtls-v1')),
      native_cert_fingerprint TEXT
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*')),
      native_settings_ref TEXT
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))
    )`);
    // Write the row the CHECK exists to forbid, the only way a real database can hold one: with
    // enforcement off for that single statement.
    isolated.pragma('ignore_check_constraints = ON');
    try {
      isolated.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at, native_transport, native_cert_fingerprint)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'mtls-v1', ?)`)
        .run('unchecked-native-owner', 'claude', '@subagent-pick', 'anthropic-oauth', 'memda-worker',
          `ctml_${'d'.repeat(32)}`, 'now', 'e2'.repeat(32));
    } finally {
      isolated.pragma('ignore_check_constraints = OFF');
    }
    assert.equal(isolated.prepare('SELECT native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?')
      .get('unchecked-native-owner').native_settings_ref, null, 'the unchecked row really is orphaned');

    let schemaVersion = 50;
    assert.throws(() => S.migrateToV51({ getDb: () => isolated, setSchemaVersion: (version) => { schemaVersion = version; }, log: { log() {} } }),
      /no valid native_settings_ref for its native carrier/,
      'the step\'s own row query refuses the orphan: no ALTER runs when the column is already present');
    assert.equal(schemaVersion, 50, 'a replay over an orphaned row is never stamped as v51');
    // Refused, not repaired: the row keeps its mTLS carrier, its certificate and its missing reference.
    assert.deepEqual({ ...isolated.prepare('SELECT native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?')
      .get('unchecked-native-owner') },
    { native_transport: 'mtls-v1', native_cert_fingerprint: 'e2'.repeat(32), native_settings_ref: null },
    'no fabricated reference, no backfill, no deletion');
    assert.equal(isolated.prepare('SELECT COUNT(*) AS n FROM session_lead_token').get().n, 1);
  } finally {
    isolated.close();
  }
});

S.test('the persistent lead-token store round-trips carrier, certificate and settings reference and refuses a rebind (real db.js)', () => {
  const core = S.db.getDomainDb('core');
  assert.ok(S.db.getSchemaVersion() >= 51, 'the cloned fixture runs the ladder through v51');
  const columns = core.prepare('PRAGMA table_info(session_lead_token)').all().map((column) => column.name);
  assert.ok(columns.includes('native_transport'));
  assert.ok(columns.includes('native_cert_fingerprint'));
  assert.ok(columns.includes('native_settings_ref'));

  const id = 'carrier-session-0000-0000-0000-000000000001';
  S.db.createSessionWithStartupTask({
    sessionId: id, label: 'Carrier', cmd: 'claude', args: ['--resume', 'agent-carrier-1'], cwd: '/tmp/carrier', model_id: null,
    sessionData: { agentSessionId: 'agent-carrier-1', provider: 'claude', cwd: '/tmp/carrier', title: 'Carrier', projectPath: '/tmp/carrier' },
  });
  assert.equal(S.db.getSessionLeadToken(id), null);
  const legacyToken = `ctml_${'a'.repeat(32)}`;
  S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick', alias: 'anthropic-oauth',
    model: 'memda-worker', token: legacyToken });
  assert.equal(S.db.getSessionLeadToken(id).native_transport, 'legacy-bearer', 'an unnamed carrier persists as the legacy lane');
  assert.equal(S.db.getSessionLeadToken(id).native_cert_fingerprint, null, 'with no certificate');
  assert.equal(S.db.getSessionLeadToken(id).native_settings_ref, null, 'and no reserved settings directory');

  const digest = 'c3'.repeat(32);
  const settingsRef = 'd3'.repeat(16);
  const mtlsToken = `ctml_${'b'.repeat(32)}`;
  S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick', alias: 'anthropic-oauth',
    model: 'memda-worker', token: mtlsToken, nativeTransport: 'mtls-v1', nativeCertFingerprint: digest,
    nativeSettingsRef: settingsRef });
  const row = S.db.getSessionLeadToken(id);
  assert.equal(row.native_transport, 'mtls-v1');
  assert.equal(row.native_cert_fingerprint, digest, 'the public certificate digest round-trips byte-for-byte');
  assert.equal(row.native_settings_ref, settingsRef, 'and so does the public settings locator');
  assert.equal(row.token, mtlsToken, 'a relaunch replaces the stored owner in place');
  assert.equal(core.prepare('SELECT COUNT(*) AS n FROM session_lead_token WHERE ctm_session_id = ?').get(id).n, 1);

  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: 'r',
    model: 'm', token: legacyToken, nativeTransport: 'plaintext' }), /nativeTransport must be/);
  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: 'r',
    model: 'm', token: legacyToken, nativeTransport: 'endpoint-v1' }), /nativeTransport must be/,
  'the retired, unshipped vocabulary is not a carrier');
  // The store refuses every inconsistent pair up front, before the CHECK has to.
  for (const [label, overrides] of [
    ['mtls-v1 with no certificate', { nativeTransport: 'mtls-v1', nativeSettingsRef: settingsRef }],
    ['mtls-v1 with a malformed certificate', { nativeTransport: 'mtls-v1', nativeCertFingerprint: 'C3'.repeat(32), nativeSettingsRef: settingsRef }],
    ['mtls-v1 with no settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest }],
    ['a certificate on the legacy carrier', { nativeCertFingerprint: digest }],
    ['a certificate on an explicitly legacy carrier', { nativeTransport: 'legacy-bearer', nativeCertFingerprint: digest }],
    ['a settings reference on the legacy carrier', { nativeSettingsRef: settingsRef }],
    ['a settings reference on an explicitly legacy carrier', { nativeTransport: 'legacy-bearer', nativeSettingsRef: settingsRef }],
    // Regression (a root review probe log): `RegExp.test()` coerces, so an
    // array-wrapped digest used to pass the format check and then be persisted as an object the
    // ingress could never match against a real certificate. The store now requires a primitive string.
    ['mtls-v1 with an array-wrapped certificate', { nativeTransport: 'mtls-v1', nativeCertFingerprint: [digest], nativeSettingsRef: settingsRef }],
    ['an array-wrapped certificate on the legacy carrier', { nativeCertFingerprint: [digest] }],
    // The same boundary is enforced for the settings locator: a wrong TYPE, the wrong CASE, a too-short
    // value and a non-hex value are all refused before SQLite ever sees them.
    ['mtls-v1 with an array-wrapped settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: [settingsRef] }],
    ['mtls-v1 with a boxed settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: new String(settingsRef) }],
    ['mtls-v1 with an upper-cased settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: settingsRef.toUpperCase() }],
    ['mtls-v1 with a short settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: settingsRef.slice(0, 31) }],
    ['mtls-v1 with a long settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: `${settingsRef}0` }],
    ['mtls-v1 with a non-hex settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: `g${settingsRef.slice(1)}` }],
    ['mtls-v1 with an empty settings reference', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: '' }],
    ['mtls-v1 with a digest where the settings reference belongs', { nativeTransport: 'mtls-v1', nativeCertFingerprint: digest, nativeSettingsRef: digest }],
    ['a settings reference of the wrong type on the legacy carrier', { nativeSettingsRef: 7 }],
  ]) {
    assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: 'r', alias: 'r',
      model: 'm', token: `ctml_${'9'.repeat(32)}`, ...overrides }), TypeError, label);
  }
  assert.throws(() => core.prepare('UPDATE session_lead_token SET native_transport = ? WHERE ctm_session_id = ?')
    .run('plaintext', id), /CHECK constraint/, 'the column is the last line of defence for the carrier vocabulary');
  assert.throws(() => core.prepare('UPDATE session_lead_token SET native_cert_fingerprint = ? WHERE ctm_session_id = ?')
    .run('not-hex', id), /CHECK constraint/, 'and for the fingerprint rule');
  assert.throws(() => core.prepare('UPDATE session_lead_token SET native_settings_ref = ? WHERE ctm_session_id = ?')
    .run('not-hex', id), /CHECK constraint/, 'and for the settings-reference rule');
  assert.throws(() => core.prepare('UPDATE session_lead_token SET native_settings_ref = NULL WHERE ctm_session_id = ?')
    .run(id), /CHECK constraint/, 'and an mTLS row may not be stripped of its reference either');
  assert.equal(S.db.getSessionLeadToken(id).native_transport, 'mtls-v1', 'refused writes leave the owner untouched');
  assert.equal(S.db.getSessionLeadToken(id).native_cert_fingerprint, digest);
  assert.equal(S.db.getSessionLeadToken(id).native_settings_ref, settingsRef);

  // Regression (a root review probe): the store used to let the SAME persisted token
  // move between carriers, so an mTLS grant could be silently downgraded to the legacy
  // keychain-bearing lane (or the reverse). The same rule now covers the certificate and the public
  // settings locator.
  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: mtlsToken, nativeTransport: 'legacy-bearer' }),
  /cannot be rebound/, 'the same stored token cannot be downgraded to the legacy lane');
  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: mtlsToken }),
  /cannot be rebound/, 'an unnamed carrier resolves to the legacy lane, so it is the same refusal');
  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: mtlsToken, nativeTransport: 'mtls-v1',
    nativeCertFingerprint: 'd4'.repeat(32), nativeSettingsRef: settingsRef }),
  /cannot be rebound/, 'nor can the same stored token acquire a second certificate');
  assert.throws(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: mtlsToken, nativeTransport: 'mtls-v1',
    nativeCertFingerprint: digest, nativeSettingsRef: 'e6'.repeat(16) }),
  /cannot be rebound/, 'nor may it silently start pointing at a different reserved directory');
  const afterRefusals = S.db.getSessionLeadToken(id);
  assert.equal(afterRefusals.native_transport, 'mtls-v1', 'the original row survives a refused rebind');
  assert.equal(afterRefusals.native_cert_fingerprint, digest);
  assert.equal(afterRefusals.native_settings_ref, settingsRef);
  assert.equal(afterRefusals.token, mtlsToken);
  assert.doesNotThrow(() => S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick',
    alias: 'anthropic-oauth', model: 'memda-worker', token: mtlsToken, nativeTransport: 'mtls-v1',
    nativeCertFingerprint: digest, nativeSettingsRef: settingsRef }),
  're-registering the same owner on its own carrier, certificate and settings reference stays idempotent');
  assert.equal(S.db.getSessionLeadToken(id).native_settings_ref, settingsRef,
    'and the idempotent replay left the stored locator alone');

  assert.equal(S.db.deleteSessionLeadToken(id), 1);
  assert.equal(S.db.getSessionLeadToken(id), null);
});

// The other half of the durable identity rule: the routed-primary launch writer installs a DIFFERENT
// (fresh) token, so it is allowed to replace the row — and it must state its own carrier and clear the
// certificate and the public settings locator rather than inherit the native owner's mTLS identity
// (never reinterpret any of the three fields in place).
S.test('a routed-primary launch rewrite resets a native mTLS row to the legacy carrier with no certificate and no settings reference (db.js writer)', () => {
  const id = 'carrier-launch-rewrite-0000-0000-0000-000000000001';
  S.db.createSessionWithStartupTask({
    sessionId: id, label: 'Carrier launch', cmd: 'claude', args: ['--resume', 'agent-carrier-launch'], cwd: '/tmp/carrier-launch',
    model_id: null,
    sessionData: { agentSessionId: 'agent-carrier-launch', provider: 'claude', cwd: '/tmp/carrier-launch',
      title: 'Carrier launch', projectPath: '/tmp/carrier-launch' },
  });
  const nativeToken = `ctml_${'d'.repeat(32)}`;
  S.db.setSessionLeadToken({ ctmSessionId: id, agent: 'claude', routeId: '@subagent-pick', alias: 'anthropic-oauth',
    model: 'memda-worker', token: nativeToken, nativeTransport: 'mtls-v1', nativeCertFingerprint: 'e5'.repeat(32),
    nativeSettingsRef: 'a6'.repeat(16),
    processGeneration: 3, providerThreadId: 'native-launch-thread-3' });
  assert.equal(S.db.getSessionLeadToken(id).native_transport, 'mtls-v1');
  assert.equal(S.db.getSessionLeadToken(id).native_cert_fingerprint, 'e5'.repeat(32));
  assert.equal(S.db.getSessionLeadToken(id).native_settings_ref, 'a6'.repeat(16));

  const routedToken = `ctml_${'e'.repeat(32)}`;
  const recorded = S.db.recordLeadRouteLaunchOwnership({ ctmSessionId: id, agent: 'claude', routeId: 'portkey-openai',
    alias: 'portkey-openai', model: 'gpt-5-codex', display: 'GPT-5 Codex', contextWindow: 200000,
    bindings: [{ alias: 'portkey-openai', wireModelId: 'gpt-5-codex', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
    ownership: { token: routedToken, processGeneration: 4, providerThreadId: 'routed-launch-thread-4',
      profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) } });
  assert.equal(recorded, true);
  const row = S.db.getSessionLeadToken(id);
  assert.equal(row.token, routedToken, 'the fresh routed-primary owner replaces the native one');
  assert.equal(row.process_generation, 4);
  assert.equal(row.native_transport, 'legacy-bearer',
    'a routed-primary owner is never left on the native mTLS lane');
  assert.equal(row.native_cert_fingerprint, null, 'and never inherits the native owner\'s certificate');
  assert.equal(row.native_settings_ref, null, 'and never inherits the reserved directory either');

  // A second routed launch replaces the row again, and still leaves both native fields cleared.
  const secondToken = `ctml_${'f'.repeat(32)}`;
  assert.equal(S.db.recordLeadRouteLaunchOwnership({ ctmSessionId: id, agent: 'claude', routeId: 'portkey-openai',
    alias: 'portkey-openai', model: 'gpt-5-codex', display: 'GPT-5 Codex', contextWindow: 200000,
    bindings: [{ alias: 'portkey-openai', wireModelId: 'gpt-5-codex', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
    ownership: { token: secondToken, processGeneration: 5, providerThreadId: 'routed-launch-thread-5',
      profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) } }), true);
  const secondRow = S.db.getSessionLeadToken(id);
  assert.equal(secondRow.token, secondToken);
  assert.equal(secondRow.native_transport, 'legacy-bearer');
  assert.equal(secondRow.native_cert_fingerprint, null);
  assert.equal(secondRow.native_settings_ref, null);
});

S.test('createWorkerSession: worker_sessions row lands atomically alongside ctm_sessions; agent_sessions.agent_role stays untouched', async () => {
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  // Caller door: this test used to launch with an UNRESOLVED caller id and pin the
  // fail-open result (parent_resolution 'unresolved', empty parent row). The door refuses
  // that create outright now, so the atomic-write regression is proven from a LIVE lead
  // instead (the unresolved-caller refusal itself is unit-tested in
  // tests/delegate-worker-parent-resolution.test.js).
  const sessions = new Map();
  const deps = makeTmp.makeRealDeps(sessions);
  sessions.set('lead-live-0', { id: 'lead-live-0', cwd });
  S.delegateWorker.configure(deps);
  const result = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', agent: 'claude',
    parentAgentSessionId: 'lead-live-0',
  });
  assert.equal(result.identity, 'marked');
  assert.equal(result.parent_resolution, 'live');
  assert.equal(result.parent_ctm_session_id, 'lead-live-0');

  const workerRow = S.db.getWorkerSession(result.ctm_session_id);
  assert.ok(workerRow, 'worker_sessions row must exist');
  assert.equal(workerRow.agent, 'claude');
  assert.equal(workerRow.route_alias, 'test-route');
  assert.equal(workerRow.model, 'test-model');
  assert.equal(workerRow.parent_input, 'lead-live-0');
  assert.equal(workerRow.parent_ctm_session_id, 'lead-live-0');
  assert.equal(workerRow.report_path, result.report_path);
  const launch = JSON.parse(workerRow.launch_json);
  // workerProfile defaults to 'implementation' now, so the
  // launch carries requestPolicy (implementation-only) and capabilityBasis (from the route's
  // capability selection) alongside the unchanged base keys. One key added is leadPosture.
  assert.deepEqual(Object.keys(launch).sort(), [
    'agent', 'allowedTools', 'briefChars', 'briefPath', 'capabilityBasis', 'cleanupPeriodDays', 'cwd', 'executionProfile', 'harness', 'inheritUserSettings', 'leadPosture', 'maxTurns',
    'mcpServerNames', 'model', 'noProgressTerminalTurns', 'originalBriefPath', 'originalBriefSha256', 'ownedPaths', 'parentResolution', 'probeDoor',
    'renderedBriefPath', 'renderedBriefSha256', 'requestPolicy', 'route', 'routeDecision', 'task', 'workerProfile',
  ].sort());
  // The caller is always a LIVE lead now,
  // so the recipe stores that lead's fresh posture (a Claude lead reads ctm_launch/none --
  // today's argv exactly). The null-leadPosture leg is unreachable through the door; the
  // confined unknown_default belongs only to a live Codex lead whose evidence cannot be read.
  assert.deepEqual(launch.leadPosture, {
    source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd, writableRoots: [],
  });
  // The recipe carries the resolved limits and the rung each came from (baseline here: no request/profile/project value).
  assert.equal(launch.noProgressTerminalTurns, 40);
  assert.equal(launch.executionProfile.values.maxTurns, 60);
  assert.equal(launch.executionProfile.sources.maxTurns, 'baseline');
  assert.equal(launch.executionProfile.profile, null);
  assert.equal(launch.executionProfile.outputCapSource, 'policy'); // no capability record, no model fact, no configured route value: the worker policy's per-request limit
  assert.equal(launch.agent, 'claude');
  assert.equal(launch.model, 'test-model');
  assert.equal(launch.route, 'test-route');
  // Flipped the default profile to 'implementation', and implementation on a non-builtin
  // route is a PROXIED recipe (worker-budget-setup.isProxiedRecipe) -- cliMaxTurns then reports
  // requests x lease ceiling (128 x 8 = 1024), the CLI-side number the worker-budget setup
  // prints, not the policy's 60-turn floor.
  assert.equal(launch.maxTurns, 1024);
  assert.equal(launch.inheritUserSettings, false);
  assert.deepEqual(launch.mcpServerNames, []);
  assert.ok(launch.allowedTools.length > 0);
  assert.equal('token' in launch, false);
  const runtime = { generation: 2, turns: 4, exitCode: 0, lastActivityAt: 123, contextTokens: 45, peakContextTokens: 60, compactions: [{ trigger: 'auto' }], finalText: 'done', providerThreadId: 'thread-1' };
  assert.equal(S.db.updateWorkerSession(result.ctm_session_id, { runtime_json: JSON.stringify(runtime), generation: 2 }), true);
  const roundTrip = S.db.getWorkerSession(result.ctm_session_id);
  assert.deepEqual(JSON.parse(roundTrip.runtime_json), runtime);
  assert.equal(roundTrip.generation, 2);

  // The parent row this used to race must also exist (same transaction, same connection).
  const ctmRow = S.db.getDomainDb('core').prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(result.ctm_session_id);
  assert.ok(ctmRow, 'ctm_sessions parent row must exist alongside the worker_sessions marker');

  // The delegate path never writes agent_sessions.agent_role/parent_agent_session_id
  // anymore -- that column keeps its provider sub-agent semantics for every other caller.
  const agentRow = S.db.getAgentSessionByCtmId(result.ctm_session_id);
  assert.ok(agentRow, 'agent_sessions row must still exist (agentSessionId ties it to the worker)');
  assert.equal(agentRow.agent_role, '');
  assert.equal(agentRow.parent_agent_session_id, '');
});

S.test('execution_profiles and max_output_tokens_facts on the Memda feed row reach delegate launch and the proxy route table', async () => {
  const memdaClient = require('../../../lib/memda-client');
  const supervisor = require('../../../lib/oauth-proxy-supervisor');
  const modelRoutes = require('../../../lib/model-proxy/routes');
  const feedRow = {
    id: 'test-route', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1', routable: true,
    upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    execution_profiles: { 'glm-5.3': { 'claude-code': { max_turns: 90 } } },
    max_output_tokens_facts: { 'glm-5.3': 98304 },
  };
  const realRequestJson = memdaClient.requestJson;
  memdaClient.requestJson = async () => ({ status: 200, json: { providers: [feedRow] } });
  try {
    const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
    // Launch from a live lead (a callerless create is refused now).
    const sessions = new Map();
    const deps = makeTmp.makeRealDeps(sessions);
    sessions.set('lead-live-profiles', { id: 'lead-live-profiles', cwd });
    deps.listProviders = () => supervisor.listWorkerRoutes();
    S.delegateWorker.configure(deps);
    const result = await S.delegateWorker.createWorkerSession({ briefPath, cwd, route: 'test-route', model: 'glm-5.3', agent: 'claude', parentAgentSessionId: 'lead-live-profiles' });
    const launch = JSON.parse(S.db.getWorkerSession(result.ctm_session_id).launch_json);
    assert.equal(launch.executionProfile.values.maxTurns, 90);
    assert.equal(launch.executionProfile.sources.maxTurns, 'profile'); // the resolver's name for the route-profile rung
    assert.equal(launch.executionProfile.outputCapSource, 'fact');
    const projected = (await supervisor.listWorkerRoutes())[0];
    assert.equal('headers' in projected, false);
    const built = modelRoutes.buildRoute(supervisor._internals._rowToAdminRoute(feedRow));
    assert.deepEqual(built.executionProfiles, feedRow.execution_profiles);
    assert.deepEqual(built.maxOutputTokensFacts, feedRow.max_output_tokens_facts);
  } finally {
    memdaClient.requestJson = realRequestJson;
  }
});

S.test('createWorkerSession: parent_agent_session_id resolving to a live ctm session P is canonicalised and stored (owner branch)', async () => {
  const sessions = new Map();
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  const deps = makeTmp.makeRealDeps(sessions);
  S.delegateWorker.configure(deps);

  // A lead session already tracked in agent_sessions under a Codex-thread-shaped
  // agent_session_id, owned by the LIVE ctm session "ctm-lead-p". The caller door: the
  // owner resolution names a session that IS in the live map, so it is a valid caller -- the
  // create succeeds and the stored row records the OWNER CTM id it canonicalised to
  // (parent_resolution 'owner', not flattened to 'live'). A dead owner is still refused
  // (tests/delegate-worker-parent-resolution.test.js).
  S.db.upsertSession('ctm-lead-p', {
    agentSessionId: 'thread-lead-p', provider: 'codex', cwd, projectPath: cwd, title: 'lead',
  });
  sessions.set('ctm-lead-p', { id: 'ctm-lead-p', cwd });

  const result = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', agent: 'claude',
    parentAgentSessionId: 'thread-lead-p',
  });
  assert.equal(result.parent_resolution, 'owner');
  assert.equal(result.parent_ctm_session_id, 'ctm-lead-p');

  const workerRow = S.db.getWorkerSession(result.ctm_session_id);
  assert.equal(workerRow.parent_ctm_session_id, 'ctm-lead-p');
  // The raw caller input is kept beside the canonicalised id, and the launch record keeps the
  // resolution label the door authorised.
  assert.equal(workerRow.parent_input, 'thread-lead-p');
  assert.equal(JSON.parse(workerRow.launch_json).parentResolution, 'owner');

  // The live-id path is unchanged: the same lead named by its own CTM id still resolves 'live'.
  const direct = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', agent: 'claude',
    parentAgentSessionId: 'ctm-lead-p',
  });
  assert.equal(direct.parent_resolution, 'live');
  assert.equal(direct.parent_ctm_session_id, 'ctm-lead-p');
  assert.equal(S.db.getWorkerSession(direct.ctm_session_id).parent_input, 'ctm-lead-p');
});

S.test('createWorkerSession: getWorkerStatus reports identity=marked and the canonical parent once the row lands', async () => {
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  // A callerless create is refused now -- launch from a live lead so the
  // status-read regression still has a row to read.
  const sessions = new Map();
  const deps = makeTmp.makeRealDeps(sessions);
  sessions.set('lead-live-status', { id: 'lead-live-status', cwd });
  S.delegateWorker.configure(deps);
  const result = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', parentAgentSessionId: 'lead-live-status',
  });
  const status = S.delegateWorker.getWorkerStatus(result.ctm_session_id);
  assert.equal(status.identity, 'marked');
  assert.equal(status.parent_ctm_session_id, 'lead-live-status');
});

S.test('a later plain upsertSession (e.g. _materializeActiveAgentMapping) does not touch worker_sessions', async () => {
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  // 'parent-xyz' resolves to nothing (an unresolved caller), refused now --
  // launch from a live lead instead; the upsert-survival assertion is what this test pins.
  const sessions = new Map();
  const deps = makeTmp.makeRealDeps(sessions);
  sessions.set('lead-live-upsert', { id: 'lead-live-upsert', cwd });
  S.delegateWorker.configure(deps);
  const result = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', parentAgentSessionId: 'lead-live-upsert',
  });

  // Mirrors server.js's _materializeActiveAgentMapping (and every other ordinary,
  // non-delegate upsertSession call site) -- a plain relink touching only agent_sessions.
  S.db.upsertSession(result.ctm_session_id, {
    agentSessionId: result.agent_session_id,
    provider: 'claude',
    cwd,
    projectPath: cwd,
    title: 'relinked-by-normal-path',
    model: 'claude-sonnet-5-observed',
  });

  const workerRow = S.db.getWorkerSession(result.ctm_session_id);
  assert.ok(workerRow, 'worker_sessions row must survive an ordinary relink');
  assert.equal(workerRow.route_alias, 'test-route');
  assert.equal(workerRow.model, 'test-model');
});

S.test('restart reload: a fresh in-memory session map re-arms agentRole/_parentAgentSessionId from worker_sessions', async () => {
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  const leadSessions = new Map();
  const deps = makeTmp.makeRealDeps(leadSessions);
  S.delegateWorker.configure(deps);

  S.db.upsertSession('ctm-lead-restart', {
    agentSessionId: 'thread-lead-restart', provider: 'codex', cwd, projectPath: cwd, title: 'lead',
  });
  // Delegate from the LIVE ctm id -- the thread id 'thread-lead-restart'
  // resolves through the owner branch ('owner', its live tab is this ctm session), which
  // the door refuses; the live id canonicalises to itself.
  leadSessions.set('ctm-lead-restart', { id: 'ctm-lead-restart', cwd });

  const result = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', agent: 'codex',
    parentAgentSessionId: 'ctm-lead-restart',
  });

  // Simulate a CTM restart: the old in-memory session map is gone; a brand-new live
  // session object is created for the worker (as the boot restore loop would from
  // startup_tasks), then the boot-reload block re-arms the markers from
  // worker_sessions -- the SAME db.js function server.js calls once, at boot.
  const freshSession = { id: result.ctm_session_id, lastActivity: Date.now() };
  const liveRows = S.db.listLiveWorkerSessions();
  const row = liveRows.find((r) => r.ctm_session_id === result.ctm_session_id);
  assert.ok(row, 'listLiveWorkerSessions must include the worker row (not yet hidden)');

  // Reproduces server.js's _reloadWorkerSessionMarkersAtBoot() body against this one row.
  freshSession.agentRole = 'worker';
  freshSession._parentAgentSessionId = row.parent_ctm_session_id || '';
  freshSession._workerAlias = row.route_alias || '';
  freshSession._workerAgent = row.agent || '';
  if (row.model) freshSession.model_selected = row.model;

  assert.equal(freshSession.agentRole, 'worker');
  assert.equal(freshSession._parentAgentSessionId, 'ctm-lead-restart');
  assert.equal(freshSession._workerAlias, 'test-route');
  assert.equal(freshSession._workerAgent, 'codex');
  assert.equal(freshSession.model_selected, 'test-model');
});

S.test('worker-profile-calibrate over a cloned core.db with 9 synthetic rows: censored tasks stay in the curve', async () => {
  const workerDb = S.db.getDomainDb('core');
  const insert = workerDb.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, model, report_path, created_at, terminal_at, terminal_status, failure_json, launch_json, runtime_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const rows = [
    ...[6, 14, 14, 25].map((turns) => ({ turns, status: 'report_ready', exit: 0 })),
    ...[130, 130].map((turns) => ({ turns, status: 'failed', exit: 1, code: 'error_max_turns' })),
    ...[2, 3, 4].map((turns) => ({ turns, status: 'exited', exit: 1 })),
  ];
  rows.forEach((r, i) => insert.run(`cal-${i}`, 'claude', 'zai', 'zai/glm-5.3', `/tmp/cal-${i}.md`, '2026-10-01T00:00:00.000Z', '2026-10-01T00:05:00.000Z', r.status,
    r.code ? JSON.stringify({ code: r.code }) : '', JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code' }), JSON.stringify({ turns: r.turns, exitCode: r.exit })));
  workerDb.pragma('wal_checkpoint(TRUNCATE)');
  const coreFile = workerDb.name;
  const copy = path.join(S.dbDir, 'calibrate-copy.db');
  fs.copyFileSync(coreFile, copy);
  const lines = [];
  const code = await require('../../../bin/worker-profile-calibrate').main(['--db', copy, '--data-dir', S.dbDir, '--apply', '--memda-url', 'http://127.0.0.1:1'], { out: (s) => lines.push(s) });
  const text = lines.join('\n');
  assert.equal(code, 0);
  assert.match(text, /n_tasks 9, n_censored 2, n_excluded 3 \(other_failure 3\)/);
  assert.match(text, /p50 14, p90 undefined/);
  assert.match(text, /"max_turns":60,"max_provider_requests":256.*quantile_undefined_censored/);
  assert.match(text, /identity unknown/);
});

// ---- worker-profile-calibrate CLI end-to-end (temp sqlite files + stub Memda; never a real data dir) ----
{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.beforeAllCal = __split_t.before; S.afterAllCal = __split_t.after; }