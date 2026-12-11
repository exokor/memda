'use strict';

// One PRAGMA table_info per table per TTL.
//
// `getCtmSessionOwnerRow()` asks `_tableHasColumn()` four times plus once for agent_sessions,
// and `_tableColumns()` ran a fresh `PRAGMA table_info(<table>)` every single time, several
// PRAGMA prepares per box row per session-list message. The fix gives `_tableColumns` exactly the rule its sibling `_tableExists` already has:
// a memo under the SAME TTL source (`_tableExistsMemoTtlMs()`) and the SAME bypass while
// `_schemaMutationDepth !== 0`, cleared by `_invalidateTableExistsMemo()` /
// `_enterSchemaMutation()` / `_exitSchemaMutation()`.
//
// This file drives the REAL db parts (db/parts/03-write-lock.js, db/parts/01-sync-outbox.js,
// db/parts/20-update-startup.js) against a fake sqlite handle installed as `S.db`, so both the
// memo and the invalidation sites under test are production code — only the sqlite driver and
// the domain router (`_resolveTableDb` → base handle) are stubbed. No database is opened and no
// real schema is involved (never a bare db.initDb()).

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');

const state = require('../db/state');
const writeLock = require('../db/parts/03-write-lock');
const syncOutbox = require('../db/parts/01-sync-outbox');
const updateStartup = require('../db/parts/20-update-startup');

const TABLE_INFO_RE = /^\s*PRAGMA\s+table_info\(\s*([A-Za-z0-9_]+)\s*\)/i;
const ALTER_ADD_RE = /^\s*ALTER\s+TABLE\s+([A-Za-z0-9_]+)\s+ADD\s+COLUMN\s+([A-Za-z0-9_]+)/i;

// A minimal better-sqlite3-shaped handle: table_info from an in-memory column map, sqlite_master
// existence from the same map, ALTER TABLE ADD COLUMN mutating it (the DDL the migration ladder
// performs), and a fixed owner-row answer for the owner-row SELECT. Every PRAGMA table_info prepare is
// counted — that count IS the cost the memo removes.
function createFakeHandle(tables) {
  const cols = new Map(Object.entries(tables).map(([name, list]) => [name, [...list]]));
  const counts = { tableInfo: 0, tableInfoByTable: new Map() };
  const ownerRows = new Map([['sess-1', {
    current_owner_instance_id: 'ctm-owner-example', provider: 'claude', project_path: '/proj', cwd: '/proj',
    origin_instance_id: 'ctm-owner-example', has_agent: 1,
  }]]);
  const handle = {
    counts,
    tables: cols,
    columnsFor: (name) => [...(cols.get(name) || [])],
    prepare(sql) {
      const text = String(sql);
      const pragma = TABLE_INFO_RE.exec(text);
      if (pragma) {
        const name = pragma[1];
        counts.tableInfo += 1;
        counts.tableInfoByTable.set(name, (counts.tableInfoByTable.get(name) || 0) + 1);
        return {
          all: () => (cols.get(name) || []).map((column) => ({ name: column })),
          get: () => undefined,
          run: () => ({ changes: 0 }),
        };
      }
      const alter = ALTER_ADD_RE.exec(text);
      if (alter) {
        return {
          run: () => {
            const list = cols.get(alter[1]) || [];
            list.push(alter[2]);
            cols.set(alter[1], list);
            return { changes: 1 };
          },
          all: () => [],
          get: () => undefined,
        };
      }
      if (/FROM\s+sqlite_master/i.test(text)) {
        return {
          get: (name) => (cols.has(String(name)) ? { 1: 1 } : undefined),
          all: () => [...cols.keys()].map((name) => ({ name })),
          run: () => ({ changes: 0 }),
        };
      }
      return {
        get: (id) => (ownerRows.has(String(id)) ? { ...ownerRows.get(String(id)) } : undefined),
        all: () => [],
        run: () => ({ changes: 0 }),
      };
    },
  };
  return handle;
}

function installFakeState(handle) {
  state.db = handle;
  // The parts resolve a table to a domain handle through the router; with the split off (or a
  // table the domain map does not know) every read lands on the base handle = S.db.
  state.isKnownTable = () => false;
  state.isDomainSplitEnabled = () => false;
  // These two are what db/init/01.js installs at boot (the module under test only consumes them).
  state._tableExistsMemo = new Map();
  state._schemaMutationDepth = 0;
  delete state._tableColumnsMemo; // created lazily by _tableColumns — the rule under test
}

function clearFakeState() {
  for (const key of ['db', 'isKnownTable', 'isDomainSplitEnabled', '_tableExistsMemo', '_schemaMutationDepth', '_tableColumnsMemo']) {
    delete state[key];
  }
}

function probesFor(handle, table) {
  return handle.counts.tableInfoByTable.get(table) || 0;
}

describe('_tableColumns memo — one PRAGMA per table per TTL', () => {
  test('100 getCtmSessionOwnerRow calls run one PRAGMA table_info(ctm_sessions)', () => {
    const handle = createFakeHandle({
      ctm_sessions: ['id', 'title', 'current_owner_instance_id', 'provider', 'project_path', 'cwd', 'origin_instance_id'],
      agent_sessions: ['id', 'ctm_session_id'],
    });
    installFakeState(handle);
    try {
      let last = null;
      for (let i = 0; i < 100; i += 1) last = updateStartup.getCtmSessionOwnerRow('sess-1');

      assert.equal(probesFor(handle, 'ctm_sessions'), 1,
        '100 owner-row reads must probe the ctm_sessions schema once, not 500 times');
      assert.equal(probesFor(handle, 'agent_sessions'), 1,
        'and the agent_sessions existence probe is memoized the same way');
      assert.deepEqual(last, { exists: true, currentOwner: 'ctm-owner-example' },
        'sanity: the fake handle still drives the real predicate to its normal answer');
    } finally { clearFakeState(); }
  });

  test('a repeated _tableColumns call is a pure memo hit returning the same array', () => {
    const handle = createFakeHandle({ ctm_sessions: ['id', 'title'] });
    installFakeState(handle);
    try {
      const first = writeLock._tableColumns('ctm_sessions');
      assert.deepEqual(first, ['id', 'title']);
      assert.equal(probesFor(handle, 'ctm_sessions'), 1);

      const second = writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 1, 'the second call must not prepare the PRAGMA again');
      assert.equal(second, first, 'the cached column list itself is reused');

      assert.equal(writeLock._tableHasColumn('ctm_sessions', 'title'), true, 'sanity: the has-column predicate rides the memo');
      assert.equal(probesFor(handle, 'ctm_sessions'), 1, 'and does not re-probe');
    } finally { clearFakeState(); }
  });

  test('_invalidateTableExistsMemo() drops the columns memo too', () => {
    const handle = createFakeHandle({ ctm_sessions: ['id'] });
    installFakeState(handle);
    try {
      writeLock._tableColumns('ctm_sessions');
      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 1, 'sanity: warm');

      syncOutbox._invalidateTableExistsMemo();

      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 2, 'the invalidation hook clears both memos');
    } finally { clearFakeState(); }
  });

  test('the memo expires on the _tableExists TTL source (CTM_TABLE_EXISTS_MEMO_TTL_MS)', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const previousTtl = process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
    process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = '1000'; // the enforced minimum
    const handle = createFakeHandle({ ctm_sessions: ['id'] });
    installFakeState(handle);
    try {
      writeLock._tableColumns('ctm_sessions');
      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 1, 'within the TTL the entry is a memo hit');

      t.mock.timers.tick(1100);

      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 2, 'past the TTL it re-probes exactly once');
      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 2, 'and the fresh result memoizes again');
    } finally {
      clearFakeState();
      if (previousTtl === undefined) delete process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
      else process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = previousTtl;
    }
  });
});

describe('a schema mutation bypasses the memo', () => {
  test('no caching while _schemaMutationDepth !== 0', () => {
    const handle = createFakeHandle({ ctm_sessions: ['id'] });
    installFakeState(handle);
    try {
      syncOutbox._enterSchemaMutation();
      writeLock._tableColumns('ctm_sessions');
      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 2, 'in-flight DDL must never be served a cached column list');
      syncOutbox._exitSchemaMutation();

      writeLock._tableColumns('ctm_sessions');
      writeLock._tableColumns('ctm_sessions');
      assert.equal(probesFor(handle, 'ctm_sessions'), 3, 'and the next post-mutation call re-probes then memoizes');
    } finally { clearFakeState(); }
  });

  test('an ALTER TABLE ADD COLUMN inside a schema mutation is visible to the next _tableHasColumn', () => {
    const handle = createFakeHandle({ ctm_sessions: ['id', 'title'] });
    installFakeState(handle);
    try {
      // Warm the memo with the pre-ALTER answer: provider does not exist yet.
      assert.equal(writeLock._tableHasColumn('ctm_sessions', 'provider'), false);
      const warmProbes = probesFor(handle, 'ctm_sessions');
      assert.equal(writeLock._tableHasColumn('ctm_sessions', 'provider'), false);
      assert.equal(probesFor(handle, 'ctm_sessions'), warmProbes, 'sanity: the negative answer is memoized');

      // The migration ladder's DDL pass: createTables()/runMigrations() wrap their ALTERs in
      // _enterSchemaMutation()/_exitSchemaMutation() (db/parts/13-run-migrations-2.js).
      syncOutbox._enterSchemaMutation();
      const added = writeLock._safeAlterAddColumn('ctm_sessions', 'provider TEXT');
      syncOutbox._exitSchemaMutation();

      assert.equal(added, true, 'sanity: the ALTER ran');
      assert.deepEqual(handle.columnsFor('ctm_sessions'), ['id', 'title', 'provider']);
      assert.equal(writeLock._tableHasColumn('ctm_sessions', 'provider'), true,
        'the memo must not hide the column the DDL just added');
      assert.ok(probesFor(handle, 'ctm_sessions') > warmProbes, 'and it took a fresh probe to see it');
    } finally { clearFakeState(); }
  });
});

after(() => { clearFakeState(); });
