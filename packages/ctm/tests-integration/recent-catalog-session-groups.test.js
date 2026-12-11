'use strict';

// @test-inputs: ../lib/recent-session-catalog-response.js ../lib/session-group-stamp.js
//   ../lib/storage/session-group-store.js ../workers/read-pool-worker/parts/04-run-op.js
//   ../lib/oneoff/payload.js ../lib/program/payload-program.js

// The PUBLISHED Recent catalog —
// the path production actually serves (`server/parts/20-api-session.js` reads
// `S._recentCatalogPublished.variants`, built off-thread by
// `workers/read-pool-worker/parts/04-run-op.js#buildRecentCatalogVariants`).
//
// Put the user-group stamp inside `annotateProgramRows`; the reaped one-off pass sits beside
// the live one on the legacy projection. Both have to hold on THIS path too:
//   * a grouped Recent row carries `group` ({id, name, pinned, position, kind}) — resolved from the
//     worker's OWN read-only handle, never by `require('../../db')`-ing db.js inside the worker;
//   * a REAPED one-off attempt's Recent row carries `parentService` ({kind, key, label, machineLocal,
//     target, counts}) with no `oneoff` (a closed attempt has no live work state);
//   * and both survive `snapshotRecentCatalogSessions` — the persisted cold-boot snapshot
//     (server/parts/17-schedule-recent.js) is an allow-list, so a field missing from
//     RECENT_SESSION_FIELDS (or without a bounded copier) is stripped on the next warm start.
//
// Everything here is an invented id and an invented repository path: no real session id, no
// host name, no user path, no port, no CTM service.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  snapshotRecentCatalogSessions,
  decodeRecentSessionCatalogVariantBundle,
} = require('../lib/recent-session-catalog-response');
const { ensureSessionGroups } = require('../lib/migrations/v74-session-groups');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { groupStore, resetGroupStore } = require('../lib/session-group-stamp');
const { createReadPoolClient } = require('../lib/read-pool-client');

/** The fixture world's own absolute instance id — an invented one, never a real machine id. */
const LOCAL = 'inst-catalog-local';
const NOW_MS = Date.parse('2026-11-17T00:00:00Z');
const NOW = new Date(NOW_MS).toISOString();
const INVENTED_LANDING_ROOT = '/tmp/invented-git/acme/.git/landing';

const GROUPED_SESSION = 'ctm-catalog-grouped';
const REAPED_SESSION = 'ctm-catalog-reaped';
const PLAIN_SESSION = 'ctm-catalog-plain';

/**
 * A file-backed core database holding exactly what the worker op reads: the catalog tables
 * (ctm_sessions/agent_sessions/settings), the runtime identity row, the two session-group tables and the
 * one-off ledger. Returns the path so the read pool worker opens it the production way (read-only).
 */
function catalogFixture({ withFeatureTables = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recent-catalog-groups-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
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
    CREATE TABLE instance_identity (instance_id TEXT, created_at TEXT);
  `);
  db.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run(LOCAL, NOW);
  const insertSession = db.prepare('INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, 0)');
  for (const id of [GROUPED_SESSION, REAPED_SESSION, PLAIN_SESSION]) {
    insertSession.run(id, '/workspace', '/workspace', `Catalog fixture ${id}`, NOW);
    db.prepare(`
      INSERT INTO agent_sessions (
        agent_session_id, ctm_session_id, provider, first_message, user_msg_count,
        file_size, modified_at, hostname, model, created_at, updated_at
      ) VALUES (?, ?, 'codex', 'First prompt', 3, 1024, ?, 'fixture-host', 'gpt-5.6', ?, ?)
    `).run(`agent-${id}`, id, NOW, NOW, NOW);
  }
  // A CTM that never made a group (and never spawned a one-off) has neither table pair: the worker
  // must still build its catalog, with the stamps simply absent (the inert behaviour this case asks
  // for) — the ensure-only DDL is reached on a READ-ONLY handle there and cannot create anything.
  if (!withFeatureTables) {
    db.close();
    return { dir, dbPath, groupId: '' };
  }
  ensureSessionGroups(db);
  ensureOneOffAttempts(db);
  db.close();

  // The group and its membership go through the store's OWN write path (the production shape, valid
  // HLCs), then the handle is closed so the worker opens the file fresh.
  resetGroupStore();
  const writable = new Database(dbPath);
  const store = groupStore({ db: writable, instanceId: () => LOCAL });
  const created = store.create({ name: 'Alpha', members: [{ machine: LOCAL, ctmSessionId: GROUPED_SESSION }] });
  writable.close();
  resetGroupStore();

  const ledgerDb = new Database(dbPath);
  ledgerDb.prepare(`
    INSERT INTO oneoff_attempts (
      id, family, work_kind, work_keys, landing_root, repo_root, ctm_session_id,
      state, terminal_state, created_at, hard_cap_at, progress_at, work_label
    ) VALUES ('oo_catalog_reaped', 'red_fixer', 'fix_request', '[]', ?, '/tmp/invented-git/acme', ?,
      'reaped', 'landed', ?, ?, ?, 'Fixing red on main')
  `).run(INVENTED_LANDING_ROOT, REAPED_SESSION, NOW_MS, NOW_MS, NOW_MS);
  ledgerDb.close();

  return { dir, dbPath, groupId: created.group.id };
}

/** The published catalog variant the hub serves for `limit=50`, decoded to its JSON body. */
async function publishedCatalog(dbPath) {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const result = await pool.request('buildRecentCatalogVariants', {
      dbPath,
      generation: 21,
      limits: [50],
      hostname: 'fixture-host',
    });
    const variants = decodeRecentSessionCatalogVariantBundle(result.__resultBuffer);
    return JSON.parse(variants.get('50|0'));
  } finally {
    await pool.close();
  }
}

function rowOf(body, sessionId) {
  return (body.sessions || []).find((session) => session.sessionId === sessionId);
}

test('(published catalog): a grouped Recent row carries group, built from the worker read-only handle', async () => {
  const fixture = catalogFixture();
  try {
    const body = await publishedCatalog(fixture.dbPath);
    const grouped = rowOf(body, GROUPED_SESSION);
    assert.ok(grouped, 'the grouped session is in the published catalog');
    assert.deepEqual(grouped.group, {
      id: fixture.groupId, name: 'Alpha', pinned: false, position: 0, kind: 'user',
    }, 'the worker-built catalog stamps row.group exactly like a main-process payload');
    assert.equal('group' in rowOf(body, PLAIN_SESSION), false, 'a non-member carries no group key');
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('(published catalog): a REAPED one-off attempt\'s Recent row carries parentService and no oneoff', async () => {
  const fixture = catalogFixture();
  try {
    const body = await publishedCatalog(fixture.dbPath);
    const reaped = rowOf(body, REAPED_SESSION);
    assert.ok(reaped, 'the reaped attempt is in the published catalog');
    assert.deepEqual(reaped.parentService, {
      kind: 'merge_queue',
      key: 'merge_queue:acme',
      label: 'Merge queue · main',
      machineLocal: true,
      target: 'main',
      counts: { running: 0, queued: 0, red: false, redTest: '' },
    }, 'a closed attempt keeps the same stamp shape, with no live count');
    assert.equal(reaped.oneoff, undefined, 'a reaped attempt has no live work state');
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('(published catalog): with neither feature table the catalog still builds and stamps nothing', async () => {
  const fixture = catalogFixture({ withFeatureTables: false });
  try {
    const body = await publishedCatalog(fixture.dbPath);
    assert.equal(body.sessions.length, 3, 'every session is still published');
    for (const session of body.sessions) {
      assert.equal('group' in session, false, 'no group store, no group key — the feature is inert');
      assert.equal('parentService' in session, false, 'no ledger, no service stamp');
    }
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('(snapshot): the persisted cold-boot snapshot keeps the worker-built group and parentService', async () => {
  const fixture = catalogFixture();
  try {
    const body = await publishedCatalog(fixture.dbPath);
    const snapshot = snapshotRecentCatalogSessions(body.sessions);
    const grouped = snapshot.find((session) => session.sessionId === GROUPED_SESSION);
    const reaped = snapshot.find((session) => session.sessionId === REAPED_SESSION);
    assert.deepEqual(grouped.group, {
      id: fixture.groupId, name: 'Alpha', pinned: false, position: 0, kind: 'user',
    }, 'the group survives the allow-list snapshot, so a warm restart does not ungroup the row');
    assert.deepEqual(reaped.parentService, {
      kind: 'merge_queue',
      key: 'merge_queue:acme',
      label: 'Merge queue · main',
      machineLocal: true,
      target: 'main',
      counts: { running: 0, queued: 0, red: false, redTest: '' },
    }, 'the service stamp survives too — counts and types included');
    assert.equal('group' in snapshot.find((session) => session.sessionId === PLAIN_SESSION), false,
      'a non-member is still persisted without a group key');
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('(snapshot): the two copiers are bounded — own keys only, text capped, own types kept', () => {
  const huge = 'x'.repeat(9000);
  const [snapshot] = snapshotRecentCatalogSessions([{
    sessionId: GROUPED_SESSION,
    group: {
      id: 'grp_0123456789abcdef', name: huge, pinned: true, position: 2, kind: 'user',
      internal: 'must not be persisted',
    },
    parentService: {
      kind: 'merge_queue',
      key: 'merge_queue:acme',
      label: huge,
      machineLocal: true,
      target: 'main',
      counts: { running: 2, queued: 3, red: true, redTest: 'tests/x.test.js', internal: 9 },
      internal: 'must not be persisted',
    },
  }]);
  assert.deepEqual(Object.keys(snapshot.group).sort(), ['id', 'kind', 'name', 'pinned', 'position']);
  assert.equal(snapshot.group.name.length, 4096, 'every text key is bounded like the other text fields');
  assert.equal(snapshot.group.pinned, true, 'pinned keeps its boolean');
  assert.equal(snapshot.group.position, 2, 'position keeps its number');
  assert.deepEqual(Object.keys(snapshot.parentService).sort(), ['counts', 'key', 'kind', 'label', 'machineLocal', 'target']);
  assert.equal(snapshot.parentService.label.length, 4096);
  assert.deepEqual(snapshot.parentService.counts, {
    running: 2, queued: 3, red: true, redTest: 'tests/x.test.js',
  }, 'the counts object is copied boundedly, one level down');
  // A row with neither key is untouched — the snapshot only ever drops what it does not know.
  assert.deepEqual(snapshotRecentCatalogSessions([{ sessionId: PLAIN_SESSION, title: 't' }]), [{ sessionId: PLAIN_SESSION, title: 't' }]);
});
