'use strict';

// @test-inputs: ../db/parts/20-update-startup.js ../db/parts/03-write-lock.js ../db/parts/01-sync-outbox.js ../db/state.js
//
// better-sqlite3
// `prepare()` compiles a Statement on every call, and `getCtmSessionOwnerRow()` ran once per session
// row per session-list broadcast (a measured hot path). The fix compiles the owner-row
// SELECT once per (db handle, SQL text) and reuses the Statement: the cache is a
// `WeakMap<db, Map<sql, Statement>>`, consulted only while no DDL is in flight
// (`S._schemaMutationDepth === 0`, the rule db/parts/03-write-lock.js's own memos use), and a
// Statement whose `.get()` throws is evicted before the error propagates.
//
//   100 calls → 1 `prepare()` of the owner-row SELECT (spy on the fake domain db's prepare).
//   The answer is byte-identical to the pre-cache function for an owned row, a title-only stub
//         and a missing row — the three shapes the read distinguishes.
//
// This file drives the REAL db parts (db/parts/20-update-startup.js, 03-write-lock.js, 01-sync-outbox.js)
// against a fake sqlite handle installed as `S.db` (the seam tests/table-columns-memo.test.js uses), so
// only the sqlite driver and the domain router are stubbed. No database is opened (never a bare
// db.initDb()); no port, process, timer or wall-clock decision is involved, and nothing is written
// inside the tree.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const state = require('../db/state');
const writeLock = require('../db/parts/03-write-lock');
const updateStartup = require('../db/parts/20-update-startup');

const TABLE_INFO_RE = /^\s*PRAGMA\s+table_info\(\s*([A-Za-z0-9_]+)\s*\)/i;
const OWNER_SELECT_RE = /FROM\s+ctm_sessions\s+WHERE\s+id\s*=\s*\?/i;
// The batched sibling's SELECT (db.js getCtmSessionOwnerRows): the ids travel as one JSON array
// through json_each(?) — never N placeholders — so this is the shape the fake handle must recognise.
const OWNER_BATCH_SELECT_RE = /FROM\s+ctm_sessions\s+WHERE\s+id\s+IN\s*\(\s*SELECT\s+value\s+FROM\s+json_each\(\?\)\s*\)/i;

// A minimal better-sqlite3-shaped handle: `PRAGMA table_info` from an in-memory column map,
// `sqlite_master` existence from the same map, and a fixed owner-row answer for the SELECT.
// Every owner-row SELECT prepare is counted — that count IS the cost the cache removes. `throwOnOwnerGet`
// lets a test make the first `.get()` throw so the eviction path can be exercised.
function createFakeHandle(tables, ownerRows, options = {}) {
  const cols = new Map(Object.entries(tables).map(([name, list]) => [name, [...list]]));
  const counts = { tableInfo: 0, ownerSelect: 0, ownerSelectBySql: [], ownerBatchSelect: 0, ownerBatchBySql: [] };
  const flags = { throwOnOwnerGet: Boolean(options.throwOnOwnerGet) };
  return {
    counts, flags, tables: cols,
    columnsFor: (name) => [...(cols.get(name) || [])],
    prepare(sql) {
      const text = String(sql);
      const pragma = TABLE_INFO_RE.exec(text);
      if (pragma) {
        counts.tableInfo += 1;
        const name = pragma[1];
        return { all: () => (cols.get(name) || []).map((c) => ({ name: c })), get: () => undefined, run: () => ({ changes: 0 }) };
      }
      if (/FROM\s+sqlite_master/i.test(text)) {
        return {
          get: (name) => (cols.has(String(name)) ? { 1: 1 } : undefined),
          all: () => [...cols.keys()].map((name) => ({ name })),
          run: () => ({ changes: 0 }),
        };
      }
      if (OWNER_SELECT_RE.test(text)) {
        counts.ownerSelect += 1;
        counts.ownerSelectBySql.push(text);
        return {
          get: (id) => {
            if (flags.throwOnOwnerGet) { flags.throwOnOwnerGet = false; throw new Error('fake owner-row read failed'); }
            return ownerRows.has(String(id)) ? { ...ownerRows.get(String(id)) } : undefined;
          },
          all: () => [],
          run: () => ({ changes: 0 }),
        };
      }
      if (OWNER_BATCH_SELECT_RE.test(text)) {
        counts.ownerBatchSelect += 1;
        counts.ownerBatchBySql.push(text);
        return {
          get: () => undefined,
          // Resolve the JSON array parameter the way json_each(?) would — one row per id present in
          // the table, each carrying its `id` (the column the batched read keys its Map by).
          all: (jsonArg) => {
            let ids = [];
            try { ids = JSON.parse(String(jsonArg)); } catch { ids = []; }
            if (!Array.isArray(ids)) return [];
            const out = [];
            for (const raw of ids) {
              const id = String(raw);
              if (ownerRows.has(id)) out.push({ id, ...ownerRows.get(id) });
            }
            return out;
          },
          run: () => ({ changes: 0 }),
        };
      }
      return { get: () => undefined, all: () => [], run: () => ({ changes: 0 }) };
    },
  };
}

function installFakeState(handle) {
  state.db = handle;
  state.isKnownTable = () => false;
  state.isDomainSplitEnabled = () => false;
  state._tableExistsMemo = new Map();
  state._schemaMutationDepth = 0;
  delete state._tableColumnsMemo; // created lazily by _tableColumns
}

function clearFakeState() {
  for (const key of ['db', 'isKnownTable', 'isDomainSplitEnabled', '_tableExistsMemo', '_schemaMutationDepth', '_tableColumnsMemo']) {
    delete state[key];
  }
}

const FULL_TABLES = {
  ctm_sessions: ['id', 'title', 'current_owner_instance_id', 'provider', 'project_path', 'cwd', 'origin_instance_id'],
  agent_sessions: ['id', 'ctm_session_id'],
};

// The SHAPE of a real owned row (a hub ledger row naming itself as owner, with a live agent row).
const OWNED = { current_owner_instance_id: 'ctm-lead', provider: 'claude', project_path: '/proj', cwd: '/proj', origin_instance_id: 'ctm-lead', has_agent: 1 };
// The title-only stub that is refused: every ownership column blank and no agent row.
const STUB = { current_owner_instance_id: '', provider: '', project_path: '', cwd: '', origin_instance_id: '', has_agent: 0 };

// The pre-fix function, verbatim in shape: it prepares the SELECT on every call. Used as the oracle
// ("byte-identical to the old function").
function legacyOwnerRow(handle, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return { exists: false, currentOwner: '' };
  const d5 = ['provider', 'project_path', 'cwd', 'origin_instance_id'];
  const missing = d5.filter((c) => !writeLock._tableHasColumn('ctm_sessions', c));
  const hasAgent = writeLock._tableExists('agent_sessions') && writeLock._tableHasColumn('agent_sessions', 'ctm_session_id');
  const row = handle.prepare(`
    SELECT current_owner_instance_id, ${d5.map((c) => (missing.includes(c) ? `NULL AS ${c}` : c)).join(', ')},
           ${hasAgent ? 'EXISTS(SELECT 1 FROM agent_sessions a WHERE a.ctm_session_id = ctm_sessions.id)' : '0'} AS has_agent
    FROM ctm_sessions WHERE id = ?
  `).get(id);
  if (!row) return { exists: false, currentOwner: '' };
  const blank = (v) => String(v == null ? '' : v).trim() === '';
  const evaluable = !missing.length;
  if (evaluable && !Number(row.has_agent) && blank(row.provider) && blank(row.project_path)
    && blank(row.cwd) && blank(row.origin_instance_id) && blank(row.current_owner_instance_id)) {
    return { exists: false, currentOwner: '', titleOnlyStub: true };
  }
  return { exists: true, currentOwner: String(row.current_owner_instance_id || '').trim() };
}

describe('one owner-row Statement compile per (db, SQL)', () => {
  test('100 getCtmSessionOwnerRow calls run exactly one owner-row prepare()', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    installFakeState(handle);
    try {
      let last = null;
      for (let i = 0; i < 100; i += 1) last = updateStartup.getCtmSessionOwnerRow('sess-1');

      assert.equal(handle.counts.ownerSelect, 1,
        '100 owner-row reads must compile the SELECT once, not 100 times');
      assert.deepEqual(last, { exists: true, currentOwner: 'ctm-lead' },
        'sanity: the cached Statement still drives the real predicate to its normal answer');
    } finally { clearFakeState(); }
  });

  test('a second, distinct db handle (a reopen or a test db) never reuses the first Statement', () => {
    const first = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    const second = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    installFakeState(first);
    try {
      updateStartup.getCtmSessionOwnerRow('sess-1');
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(first.counts.ownerSelect, 1, 'sanity: warm on the first handle');

      installFakeState(second); // a different handle must key its own cache entry
      updateStartup.getCtmSessionOwnerRow('sess-1');
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(second.counts.ownerSelect, 1, 'the second handle compiles its own Statement once');
      assert.equal(first.counts.ownerSelect, 1, 'and never touched the first handle again');
    } finally { clearFakeState(); }
  });
});

describe('getCtmSessionOwnerRows — one batched statement answers many ids', () => {
  test('many ids compile the batched SELECT once, and the per-id SELECT never runs', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED], ['sess-2', STUB], ['sess-3', { ...OWNED, current_owner_instance_id: 'ctm-x' }]]));
    installFakeState(handle);
    try {
      const ids = [];
      for (let i = 0; i < 44; i += 1) ids.push(`sess-${(i % 3) + 1}`);
      const first = updateStartup.getCtmSessionOwnerRows(ids);
      const second = updateStartup.getCtmSessionOwnerRows(ids);

      assert.equal(handle.counts.ownerBatchSelect, 1,
        'the 44-id read compiles the batched SELECT exactly once');
      assert.equal(handle.counts.ownerSelect, 0,
        'and never falls back to the per-id SELECT');
      assert.equal(first.size, 3, 'the Map holds only the distinct ids the table has');
      assert.deepEqual(second, first, 'a second call reuses the cached statement and answers identically');
    } finally { clearFakeState(); }
  });

  test('a batched Map value is byte-identical to the per-id answer (owned, stub, missing)', () => {
    const rows = new Map([['owned', OWNED], ['stub', STUB]]);
    const batched = createFakeHandle(FULL_TABLES, rows);
    installFakeState(batched);
    const got = updateStartup.getCtmSessionOwnerRows(['owned', 'stub', 'missing']);
    clearFakeState();

    const perId = createFakeHandle(FULL_TABLES, rows);
    installFakeState(perId);
    try {
      const owned = updateStartup.getCtmSessionOwnerRow('owned');
      const stub = updateStartup.getCtmSessionOwnerRow('stub');
      const missing = updateStartup.getCtmSessionOwnerRow('missing');

      assert.deepEqual(got.get('owned'), owned, 'an owned row matches the per-id read');
      assert.deepEqual(got.get('stub'), stub, 'a title-only stub matches the per-id read');
      assert.equal(got.has('missing'), false, 'a missing id is absent from the Map (the caller reads the null shape)');
      assert.deepEqual(missing, { exists: false, currentOwner: '' }, 'sanity: the per-id miss is the null shape');
      assert.equal(JSON.stringify(got.get('owned')), JSON.stringify(owned), 'byte-identical (same key order)');
      assert.equal(JSON.stringify(got.get('stub')), JSON.stringify(stub), 'byte-identical (same key order)');
    } finally { clearFakeState(); }
  });

  test('blank/duplicate/non-array input answers an empty or de-duplicated Map and never compiles on empty', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    installFakeState(handle);
    try {
      assert.equal(updateStartup.getCtmSessionOwnerRows([]).size, 0, 'an empty list is an empty Map');
      assert.equal(updateStartup.getCtmSessionOwnerRows('nope').size, 0, 'a non-array is an empty Map');
      assert.equal(updateStartup.getCtmSessionOwnerRows(['', '  ', null, undefined]).size, 0, 'blank ids are dropped');
      assert.equal(handle.counts.ownerBatchSelect, 0, 'none of those issued a statement');
      const deduped = updateStartup.getCtmSessionOwnerRows(['sess-1', 'sess-1', ' sess-1 ']);
      assert.equal(deduped.size, 1, 'duplicate ids collapse to one Map entry');
      assert.equal(handle.counts.ownerBatchSelect, 1, 'and one statement serves them');
    } finally { clearFakeState(); }
  });

  test('in-flight DDL (_schemaMutationDepth !== 0) bypasses the batched cache too', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    installFakeState(handle);
    try {
      updateStartup.getCtmSessionOwnerRows(['sess-1']);
      assert.equal(handle.counts.ownerBatchSelect, 1, 'sanity: warm');
      state._schemaMutationDepth = 1;
      updateStartup.getCtmSessionOwnerRows(['sess-1']);
      assert.equal(handle.counts.ownerBatchSelect, 2, 'in-flight DDL compiles fresh');
      state._schemaMutationDepth = 0;
      updateStartup.getCtmSessionOwnerRows(['sess-1']);
      assert.equal(handle.counts.ownerBatchSelect, 2, 'the cached Statement is reused after DDL');
    } finally { clearFakeState(); }
  });
});

describe('the cached answer is byte-identical to the pre-cache function', () => {
  const shapes = [
    ['an owned row', new Map([['owned', OWNED]])],
    ['a title-only stub', new Map([['stub', STUB]])],
    ['a missing row', new Map()],
    ['a blank row WITH an agent row', new Map([['agent', { ...STUB, has_agent: 1 }]])],
  ];

  for (const [label, rows] of shapes) {
    test(`${label} matches the pre-cache function`, () => {
      const id = rows.size ? [...rows.keys()][0] : 'absent';
      const cached = createFakeHandle(FULL_TABLES, rows);
      installFakeState(cached);
      const got = updateStartup.getCtmSessionOwnerRow(id);
      const gotAgain = updateStartup.getCtmSessionOwnerRow(id); // the cached second read
      clearFakeState();

      const oracle = createFakeHandle(FULL_TABLES, rows);
      installFakeState(oracle);
      const expected = legacyOwnerRow(oracle, id);
      clearFakeState();

      assert.deepEqual(got, expected, `${label}: cached result equals the pre-cache result`);
      assert.deepEqual(gotAgain, expected, `${label}: the second (cached) read equals it too`);
      assert.equal(JSON.stringify(got), JSON.stringify(expected), `${label}: byte-identical (same key order)`);
    });
  }

  test('a schema missing an ownership column is never newly called a stub', () => {
    const handle = createFakeHandle({ ctm_sessions: ['id', 'current_owner_instance_id'] }, new Map([['old', { current_owner_instance_id: '' }]]));
    installFakeState(handle);
    try {
      assert.deepEqual(updateStartup.getCtmSessionOwnerRow('old'), { exists: true, currentOwner: '' });
    } finally { clearFakeState(); }
  });
});

describe('the cache never hides DDL, and a throwing Statement is evicted', () => {
  test('in-flight DDL (_schemaMutationDepth !== 0) bypasses the cache', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]));
    installFakeState(handle);
    try {
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 1, 'sanity: warm');

      state._schemaMutationDepth = 1;
      updateStartup.getCtmSessionOwnerRow('sess-1');
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 3, 'each in-flight call compiles fresh');

      state._schemaMutationDepth = 0;
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 3, 'the pre-mutation Statement (same SQL text) is reused');
    } finally { clearFakeState(); }
  });

  test('a column the DDL just added yields a different SQL text and a fresh compile', () => {
    const syncOutbox = require('../db/parts/01-sync-outbox');
    const handle = createFakeHandle(
      { ctm_sessions: ['id', 'current_owner_instance_id'], agent_sessions: ['id', 'ctm_session_id'] },
      new Map([['sess-1', { current_owner_instance_id: 'ctm-lead' }]]),
    );
    installFakeState(handle);
    try {
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 1, 'sanity: one compile for the pre-DDL shape');

      // The migration ladder wraps its ALTER in _enterSchemaMutation()/_exitSchemaMutation(), which
      // clears the schema memos: the next call re-probes, sees `provider`, and builds a DIFFERENT SQL.
      syncOutbox._enterSchemaMutation();
      handle.tables.get('ctm_sessions').push('provider');
      syncOutbox._exitSchemaMutation();

      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 2, 'the new schema shape is a new cache entry, not a stale hit');
      updateStartup.getCtmSessionOwnerRow('sess-1');
      assert.equal(handle.counts.ownerSelect, 2, 'and the new entry then memoizes');
      assert.notEqual(handle.counts.ownerSelectBySql[0], handle.counts.ownerSelectBySql[1],
        'proving the two compiles key different SQL text');
    } finally { clearFakeState(); }
  });

  test('a Statement whose .get() throws is evicted, the error propagates, and the next call recompiles', () => {
    const handle = createFakeHandle(FULL_TABLES, new Map([['sess-1', OWNED]]), { throwOnOwnerGet: true });
    installFakeState(handle);
    try {
      assert.throws(() => updateStartup.getCtmSessionOwnerRow('sess-1'), /fake owner-row read failed/,
        'the read throws through exactly as prepare().get() did before');
      assert.equal(handle.counts.ownerSelect, 1, 'sanity: the throwing Statement was compiled once');

      assert.deepEqual(updateStartup.getCtmSessionOwnerRow('sess-1'), { exists: true, currentOwner: 'ctm-lead' },
        'the evicted entry forces a fresh compile that then succeeds');
      assert.equal(handle.counts.ownerSelect, 2, 'proving the bad Statement was evicted, not reused');
    } finally { clearFakeState(); }
  });
});

describe('getCtmSessionOwnerRows against a real cloned DB (the per-id oracle)', () => {
  let dir = null;
  let dbModule = null;

  before(() => {
    // Required LAZILY so the hermetic fake-handle describes above never pull db.js in. The helper's
    // default dbModule IS the canonical db.js, which Node caches under ../db — so the module handle
    // here is the exact one whose parts updateStartup drives, and its closeDb() tears the clone down.
    const tempDb = require('./helpers/temp-db');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-rows-'));
    dbModule = require.cache[require.resolve('../db')].exports;
    tempDb.cloneDb(dir, { dbModule });
  });

  after(() => {
    try { dbModule.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
  });

  function insertSession(id, owner, origin) {
    writeLock.getDomainDb('core').prepare(`INSERT INTO ctm_sessions
        (id, title, provider, project_path, cwd, origin_instance_id, current_owner_instance_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'example synthetic row', 'claude', '/proj/example', '/proj/example', origin, owner);
  }

  test('getCtmSessionOwnerRows([a,b,missing]) deep-equals the per-id reads for a and b', () => {
    insertSession('wr-a', 'ctm-lead', 'ctm-lead');
    insertSession('wr-b', '', '');

    const batched = updateStartup.getCtmSessionOwnerRows(['wr-a', 'wr-b', 'wr-missing']);
    const oracle = new Map([
      ['wr-a', updateStartup.getCtmSessionOwnerRow('wr-a')],
      ['wr-b', updateStartup.getCtmSessionOwnerRow('wr-b')],
    ]);

    assert.deepEqual(batched, oracle, 'the batched Map equals the per-id Map, key for key');
    assert.equal(batched.has('wr-missing'), false, 'the id with no ctm_sessions row is absent');
    assert.deepEqual(updateStartup.getCtmSessionOwnerRow('wr-missing'), { exists: false, currentOwner: '' },
      'and the per-id miss is the null shape the caller substitutes for an absent Map key');
  });

  // Unlisted shapes a real box frame can carry: a listing wider than SQLite's host-variable ceiling,
  // ids whose JSON round-trip is not a bare word, and the normalisation the per-id read applies.
  test('a wide frame, JSON-hostile ids and normalisation all match the per-id oracle', () => {
    // 1) 1500 distinct ids in ONE call — more than SQLite's 999 host variables, so this proves the
    //    `json_each(?)` parameter (and not N placeholders) is what carries them, and that every
    //    answer still equals the per-id read for the same id.
    const wide = [];
    for (let i = 0; i < 1500; i++) {
      const id = `wr-wide-${i}`;
      wide.push(id);
      if (i % 3 === 0) insertSession(id, `ctm-own-${i}`, `ctm-own-${i}`);
    }
    const wideMap = updateStartup.getCtmSessionOwnerRows(wide);
    assert.equal(wideMap.size, 500, 'only the inserted every-third row is present');
    for (const id of wide) {
      // An id with no row is ABSENT from the Map; the caller substitutes the per-id null shape.
      const fromBatch = wideMap.has(id) ? wideMap.get(id) : { exists: false, currentOwner: '' };
      assert.deepEqual(fromBatch, updateStartup.getCtmSessionOwnerRow(id), `wide id ${id} matches its per-id read`);
    }

    // 2) ids whose JSON encoding needs escaping (quote, backslash, unicode, newline, tab) survive the
    //    JSON.stringify → json_each round-trip byte-for-byte.
    const hostile = ['wr-q"uote', 'wr-back\\slash', 'wr-uni-✓-😀', 'wr-nl\nline', 'wr-tab\tx', "wr-single'quote"];
    for (const id of hostile) insertSession(id, 'ctm-hostile', 'ctm-hostile');
    const hostileMap = updateStartup.getCtmSessionOwnerRows(hostile);
    assert.equal(hostileMap.size, hostile.length, 'every JSON-hostile id is answered, none is lost');
    for (const id of hostile) {
      assert.deepEqual(hostileMap.get(id), updateStartup.getCtmSessionOwnerRow(id), `hostile id ${JSON.stringify(id)} matches`);
    }

    // 3) the per-id normalisation (trim, de-duplicate) is what keys the Map; an all-blank/absent set
    //    is an empty Map, never a throw.
    insertSession('wr-trim', 'ctm-trim', 'ctm-trim');
    const trimmed = updateStartup.getCtmSessionOwnerRows(['  wr-trim  ', 'wr-trim', 'wr-trim']);
    assert.equal(trimmed.size, 1, 'padding and duplicates collapse to one trimmed key');
    assert.deepEqual(trimmed.get('wr-trim'), updateStartup.getCtmSessionOwnerRow('wr-trim'), 'trimmed key keeps the value');
    assert.equal(updateStartup.getCtmSessionOwnerRows(['', '   ', null, undefined, 'wr-absent']).size, 0,
      'blanks and absent ids yield an empty Map, never a throw');
  });
});

after(() => { clearFakeState(); });
