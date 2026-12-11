'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { extractReplicaDeleteDiagnostics } = require('../tests/helpers/replica-delete-diagnostic');
const Database = require('better-sqlite3');

const db = require('../db');
const domainSplit = require('../lib/domain-split-migration');

function recordingSink() {
  const reports = [];
  const expectedScopes = [];
  return {
    reports,
    expectedScopes,
    report(scope, error, details) {
      reports.push({ scope, error, details });
    },
    expected(scope) {
      expectedScopes.push(scope);
    },
  };
}

function statement({ get = () => null, all = () => [], run = () => ({ changes: 1 }) } = {}) {
  return { get, all, run };
}

test('retains the synced-entity tombstone and throws retryable after a domain delete fails', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const runs = [];
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  const dbForTable = table => ({
    prepare(sql) {
      if (/^SELECT origin_instance_id/.test(sql.trim())) return statement();
      return statement({
        run(...args) {
          runs.push({ table, sql, args });
          if (table === 'session_messages') throw busy;
          return { changes: 1 };
        },
      });
    },
  });

  assert.throws(
    () => db._discardStaleSessionReplicaOnHandle({}, 'session-1', 'peer-1', { dbForTable }),
    error => error.code === 'CTM_SYNC_REPLICA_DELETE_RETRY' && error.retryable === true,
  );
  assert.equal(runs.some(item => item.table === 'synced_entities'), false);
  assert.equal(
    sink.reports.some(item => item.scope === 'db:replica-discard:session_messages'),
    true,
  );
});

test('suppresses a missing prompt FTS relation but rethrows and reports other failures', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const missing = new Error('no such table: prompts_fts');
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

  assert.doesNotThrow(() => db._deletePromptFtsOnHandle({
    prepare() { return statement({ run() { throw missing; } }); },
  }, 1, {}));
  assert.deepEqual(sink.expectedScopes, ['db:prompt-fts:delete-missing']);

  assert.throws(() => db._deletePromptFtsOnHandle({
    prepare() { return statement({ run() { throw busy; } }); },
  }, 1, {}), busy);
  assert.equal(sink.reports.at(-1).scope, 'db:prompt-fts:delete');
});

test('startup-task column failure is reported without poisoning the cache', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  db._resetStartupTaskColumnCache();
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

  const failed = db._startupTaskColumns({
    prepare() { return statement({ all() { throw busy; } }); },
  });
  const recovered = db._startupTaskColumns({
    prepare() { return statement({ all: () => [{ name: 'ctm_session_id' }, { name: 'status' }] }); },
  });

  assert.deepEqual(Array.from(failed), []);
  assert.deepEqual(Array.from(recovered), ['ctm_session_id', 'status']);
  assert.equal(sink.reports.at(-1).scope, 'db:startup-task-columns');
  db._resetStartupTaskColumnCache();
});

test('schema version only suppresses a missing settings relation', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const missing = new Error('no such table: settings');
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

  assert.equal(db._getSchemaVersionOnHandle({
    prepare() { return statement({ get() { throw missing; } }); },
  }), 0);
  assert.equal(sink.expectedScopes.at(-1), 'db:schema-version:settings-missing');
  assert.throws(() => db._getSchemaVersionOnHandle({
    prepare() { return statement({ get() { throw busy; } }); },
  }), busy);
  assert.equal(sink.reports.at(-1).scope, 'db:schema-version');
});

test('startup-task reads only suppress a missing relation', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const missing = new Error('no such table: startup_tasks');
  const io = Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_READ' });

  assert.equal(db._startupTaskRawOnHandle({
    prepare() { return statement({ get() { throw missing; } }); },
  }, 'session-1'), null);
  assert.equal(sink.expectedScopes.at(-1), 'db:startup-task-read:missing');
  assert.throws(() => db._startupTaskRawOnHandle({
    prepare() { return statement({ get() { throw io; } }); },
  }, 'session-1'), io);
  assert.equal(sink.reports.at(-1).scope, 'db:startup-task-read');
});

test('legacy backfill failures report at error severity while missing tables stay expected', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const missing = new Error('no such table: session_index');
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

  db._handleLegacyBackfillFailure(
    'legacy-backfill:session-index',
    'legacy-backfill:session-index-missing',
    missing,
  );
  assert.equal(sink.expectedScopes.at(-1), 'db:legacy-backfill:session-index-missing');

  for (const scope of [
    'legacy-backfill:session-index',
    'legacy-backfill:session-titles',
    'legacy-backfill:stars',
  ]) {
    db._handleLegacyBackfillFailure(scope, `${scope}-missing`, busy);
    const report = sink.reports.at(-1);
    assert.equal(report.scope, `db:${scope}`);
    assert.equal(report.details.severity, 'error');
  }
});

test('reports the exact failed hot index and continues ensuring later indexes', () => {
  const sink = recordingSink();
  db.setErrorSink(sink);
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  const executed = [];
  const handle = {
    prepare(sql) {
      if (/type='table'/.test(sql)) return statement({ get: () => ({ ok: 1 }) });
      if (/type='index'/.test(sql)) return statement({ get: () => null });
      throw new Error(`unexpected statement: ${sql}`);
    },
    exec(sql) {
      executed.push(sql);
      if (sql.includes('idx_hot_failure')) throw busy;
    },
  };

  const created = db._ensureDeclaredIndexes({
    indexes: [
      { name: 'idx_hot_failure', table: 'prompt_executions', sql: 'CREATE INDEX idx_hot_failure ON prompt_executions(executed_at)' },
      { name: 'idx_after_failure', table: 'prompt_executions', sql: 'CREATE INDEX idx_after_failure ON prompt_executions(session_id)' },
    ],
    dbForTable: () => handle,
  });

  assert.equal(created, 1);
  assert.equal(executed.length, 2);
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'db:declared-index:idx_hot_failure');
  assert.deepEqual(sink.reports[0].details, {
    severity: 'error',
    classification: 'sqlite_busy',
    indexName: 'idx_hot_failure',
    table: 'prompt_executions',
  });
});

test('migration CLI exits nonzero when a startup pragma fails', () => {
  const filename = path.join(__dirname, '..', 'bin', 'run-domain-split-migration.js');
  const script = fs.readFileSync(filename, 'utf8').replace(/^#![^\n]*\n/, '');
  const exits = [];
  const closed = [];
  const migrationCalls = [];
  function FakeDatabase() {
    return {
      pragma() { throw Object.assign(new Error('pragma failed'), { code: 'SQLITE_IOERR' }); },
      close() { closed.push(true); },
    };
  }
  const sandbox = {
    process: {
      argv: ['node', filename, '--domain', 'core', '--db', '/tmp/task-manager.db'],
      exit(code) { exits.push(code); },
    },
    console: { log() {}, error() {} },
    require(id) {
      if (id === 'os') return os;
      if (id === 'path') return path;
      if (id === 'better-sqlite3') return FakeDatabase;
      if (id === '../lib/domain-split-migration') {
        return new Proxy({}, { get: (_target, key) => (...args) => migrationCalls.push({ key, args }) });
      }
      if (id === '../lib/domain-db-paths') return { resolveDomainDbPath: () => '/tmp/core.db' };
      throw new Error(`unexpected require: ${id}`);
    },
  };

  vm.runInNewContext(script, sandbox, { filename });

  assert.deepEqual(exits, [1]);
  assert.equal(closed.length, 1);
  assert.deepEqual(migrationCalls, []);
});

function copiedDomainPair(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const base = new Database(path.join(dir, 'task-manager.db'));
  const dest = new Database(path.join(dir, 'core.db'));
  base.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  base.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run('session-1', 'source');
  domainSplit.enrollOrFastForwardDomain(base, dest, 'core');
  domainSplit.runCopyToCompletion(base, dest, 'core', { batchSize: 10 });
  return { dir, base, dest };
}

function wrappedDb(base, overrides = {}) {
  return {
    get name() { return base.name; },
    prepare: overrides.prepare || base.prepare.bind(base),
    pragma: overrides.pragma || base.pragma.bind(base),
    transaction: overrides.transaction || base.transaction.bind(base),
    exec: overrides.exec || base.exec.bind(base),
  };
}

test('attach failure disables the fast gate and conservatively completes the merge', () => {
  const pair = copiedDomainPair('ctm-d12-attach-');
  const sink = recordingSink();
  domainSplit.setErrorSink(sink);
  const prior = process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER;
  process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER = '1';
  try {
    const base = wrappedDb(pair.base, {
      exec(sql) {
        if (/^ATTACH DATABASE/.test(sql)) throw new Error('attach unavailable');
        return pair.base.exec(sql);
      },
    });
    const result = domainSplit.finalizeConvergingCutover(base, pair.dest, 'core');
    assert.equal(result.flipped, true);
    assert.equal(sink.reports.at(-1).scope, 'gate:attach-failed');
    assert.equal(pair.dest.prepare('SELECT title FROM ctm_sessions WHERE id = ?').get('session-1').title, 'source');
  } finally {
    if (prior === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER;
    else process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER = prior;
    pair.base.close();
    pair.dest.close();
    fs.rmSync(pair.dir, { recursive: true, force: true });
  }
});

test('comparison failure conservatively merges instead of declaring tables identical', () => {
  const pair = copiedDomainPair('ctm-d12-compare-');
  const sink = recordingSink();
  domainSplit.setErrorSink(sink);
  const prior = process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER;
  process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER = '1';
  pair.base.prepare("UPDATE ctm_sessions SET title = 'changed' WHERE id = 'session-1'").run();
  try {
    const base = wrappedDb(pair.base, {
      prepare(sql) {
        if (/SELECT EXISTS\(SELECT 1 FROM/.test(sql)) throw new Error('comparison unavailable');
        return pair.base.prepare(sql);
      },
    });
    const result = domainSplit.finalizeConvergingCutover(base, pair.dest, 'core');
    assert.equal(result.flipped, true);
    assert.equal(sink.reports.some(item => item.scope === 'gate:comparison-failed'), true);
    assert.equal(pair.dest.prepare('SELECT title FROM ctm_sessions WHERE id = ?').get('session-1').title, 'changed');
  } finally {
    if (prior === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER;
    else process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER = prior;
    pair.base.close();
    pair.dest.close();
    fs.rmSync(pair.dir, { recursive: true, force: true });
  }
});

test('transport: native stale-replica delete failure reaches the worker log before IPC drops its table/code', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-d2-replica-delete-'));
  const sessionId = 'd2-replica-session';
  const sourceInstanceId = 'd2-peer';
  const peerToken = 'd2-peer-token';
  let server;
  async function applySnapshot(contentGeneration) {
    const response = await testFetch(`${server.url}/api/sync/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${peerToken}`,
        'X-CTM-Sync-Peer': sourceInstanceId,
      },
      body: JSON.stringify({
        sourceInstanceId,
        snapshot: true,
        resetHwmTo: contentGeneration,
        entries: [{
          entityType: 'ctm_session',
          entityId: sessionId,
          op: 'upsert',
          contentGeneration,
          payload: { sessionId, task: { label: 'd2 replica', status: 'exited' } },
        }],
      }),
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* the route contract below requires JSON */ }
    return { status: response.status, body };
  }

  try {
    server = await startServer({
      dataDir,
      readyTimeoutMs: hangGuardMsFor(),
      env: {
        CTM_INSTANCE_ID: 'd2-receiver',
        CTM_SYNC_PEER_TOKENS: `${sourceInstanceId}=${peerToken}`,
      },
    });
    const seeded = await applySnapshot(1);
    assert.equal(seeded.status, 200, 'precondition: generation one creates the remote replica');
    assert.equal(seeded.body?.ok, true);

    const basePath = path.join(dataDir, 'task-manager.db');
    const base = new Database(basePath, { readonly: true, fileMustExist: true });
    try {
      const phase = base.prepare('SELECT phase FROM ctm_domain_split_state WHERE domain = ?').get('core')?.phase;
      assert.ok(phase === 'flipped' || phase === 'reclaimed', 'precondition: core cutover metadata is stable');
    } finally {
      base.close();
    }
    const corePath = resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped: true });
    const core = new Database(corePath, { fileMustExist: true });
    try {
      assert.equal(core.prepare('SELECT ctm_session_id FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId)?.ctm_session_id, sessionId,
        'precondition: the sync materializer wrote the remote replica into authoritative core startup_tasks');
      core.exec(`CREATE TRIGGER d2_replica_delete_fault
        BEFORE DELETE ON startup_tasks WHEN OLD.ctm_session_id = '${sessionId}'
        BEGIN SELECT RAISE(ABORT, 'd2-private-marker'); END`);
    } finally {
      core.close();
    }

    const failed = await applySnapshot(2);
    assert.equal(failed.status, 400, 'the controlled delete fault reaches the sync apply handler');
    assert.equal(failed.body?.ok, false);
    assert.equal(failed.body?.error, 'Stale session replica cleanup will retry after 1 failed delete(s)');

    await waitFor(() => {
      const log = server.getLog();
      return log.includes('[error-sink:db] db:replica-discard:startup_tasks')
        && log.includes('SQLITE_CONSTRAINT_TRIGGER');
    }, { label: 'native replica-delete error sink witness' });
    const actual = extractReplicaDeleteDiagnostics(server.getLog());
    const frameLine = server.getLog().split(/\r?\n/).find((line) => line.includes('[error-sink:db] db:replica-discard:startup_tasks')) || '';
    const scopeAt = frameLine.indexOf('[error-sink:db]');
    const codeAt = frameLine.lastIndexOf('SQLITE_CONSTRAINT_TRIGGER');
    const punctuationOnly = (text) => text.replace(/[^\[\]():, ]+/g, 'X').slice(0, 120);
    const frameWitness = {
      scopeAtLineStart: scopeAt === 0,
      prefixShape: punctuationOnly(frameLine.slice(0, Math.max(0, scopeAt))),
      hasCodeCountTuple: /\(SQLITE_CONSTRAINT_TRIGGER, x\d+\)/.test(frameLine),
      codeTailShape: punctuationOnly(codeAt < 0 ? '' : frameLine.slice(codeAt + 'SQLITE_CONSTRAINT_TRIGGER'.length)),
    };
    assert.deepEqual(actual, [{ table: 'startup_tasks', code: 'SQLITE_CONSTRAINT_TRIGGER' }],
      `safe transport framing only: ${JSON.stringify(frameWitness)}`);
    assert.deepEqual(extractReplicaDeleteDiagnostics(
      '[error-sink:db] db:unrelated: db:replica-discard:startup_tasks: d2-private-marker (SQLITE_FORGED, x1)',
    ), [], 'a scope/code-shaped message is not trusted record metadata');
    assert.equal(JSON.stringify(actual).includes('d2-private-marker'), false,
      'the operational witness never retains the synthetic driver message');
  } finally {
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('transport: ambiguous trusted-scope message and stack tuples report an unknown code', () => {
  assert.deepEqual(extractReplicaDeleteDiagnostics(
    '[error-sink:db] db:replica-discard:startup_tasks: d2-private-marker (SQLITE_BUSY, x7) (SQLITE_CONSTRAINT_TRIGGER, x1) SqliteError: d2-private-marker (SQLITE_BUSY, x7)',
  ), [{ table: 'startup_tasks', code: 'unknown' }],
  'ambiguous message/stack suffixes cannot supply a driver code');
});
