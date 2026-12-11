'use strict';

// lib/all-sessions-query.js's `last_message_at` fallbacks used to be SQLite
// datetime()-style strings with no zone, e.g. '2026-10-30 21:07:24'. The browser parses an
// unzoned string as LOCAL time, so on a UTC+offset host it lands in the future and timeAgo
// printed "just now" for a session that had ended hours earlier. The ELSE branch
// now formats the updated_at/created_at fallbacks through strftime('%Y-%m-%dT%H:%M:%SZ').
//
// Fixture topology: agent_sessions/ctm_sessions are CORE-domain tables, so on a split clone
// they live in the core.db sibling, not the clone's base file. The fixture resolves that
// sibling with the SAME module db.js's getDomainDb() consults (lib/domain-db-paths.js) and
// ATTACHes it, the technique tests/transcript-link-backfill.test.js already uses — keeping
// this file in the UNIT tier (no `require('../db')` of its own, no file-backed better-sqlite3).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { queryAllSessionsData, queryAllSessionsPage } = require('../lib/all-sessions-query');
const { createStreamingByteBound } = require('../lib/read-pool-output-bound');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
// The SAME driver db.js opens its domain connections with: it re-exports the
// better-sqlite3 constructor. Requiring it (instead of a file-backed
// `require('better-sqlite3')`) keeps this file in the UNIT tier — see
// tools/classify-test-tier.js's requires-sqlite-module / file-backed-sqlite signals.
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const tempDb = require('./helpers/temp-db');

const CORE_ALIAS = 'ctm_core_fixture';

// Runs `fn(base)` against a cloned DB whose core-domain tables are reachable by their
// UNqualified names from the clone's base handle (either native, or via the attached alias).
async function withCoreFixture(fn) {
  await tempDb.withClonedDb(async (base, dir) => {
    const basePath = path.join(dir, 'task-manager.db');
    const corePath = resolveDomainDbPath('core', basePath);
    if (path.resolve(corePath) !== path.resolve(basePath)) {
      base.exec(`ATTACH DATABASE '${corePath.replace(/'/g, "''")}' AS ${CORE_ALIAS}`);
    }
    await fn(base);
  });
}

function insertSession(base, id, { starred = 0 } = {}) {
  base.prepare(
    'INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, '/p', '/p', 'T', '2026-10-30T00:00:00Z', starred);
}

function insertAgent(base, agentSessionId, ctmSessionId, { modifiedAt, updatedAt, createdAt }) {
  base.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, modified_at, updated_at, created_at
  ) VALUES (?, ?, 'claude', ?, ?, ?)`).run(agentSessionId, ctmSessionId, modifiedAt, updatedAt, createdAt);
}

test('an unzoned updated_at fallback becomes ISO-8601 UTC (Z) with seconds', async () => {
  await withCoreFixture((base) => {
    insertSession(base, 'ctm-1');
    insertAgent(base, 'agent-1', 'ctm-1', {
      modifiedAt: '',
      updatedAt: '2026-10-30 21:07:24',
      createdAt: '2026-10-01T00:00:00Z',
    });

    const rows = queryAllSessionsData(base);
    const row = rows.find((r) => r.id === 'ctm-1');
    assert.ok(row, 'ctm-1 row exists');
    assert.equal(row.last_message_at, '2026-10-30T21:07:24Z');
    // The per-agent query carries the same fallback chain.
    assert.equal(row.agent_sessions[0].last_message_at, '2026-10-30T21:07:24Z');
  });
});

test('an ISO modified_at passes through unchanged (including milliseconds)', async () => {
  await withCoreFixture((base) => {
    insertSession(base, 'ctm-2');
    insertAgent(base, 'agent-2', 'ctm-2', {
      modifiedAt: '2026-10-30T21:07:24.123Z',
      updatedAt: '2026-10-30 22:00:00',
      createdAt: '2026-10-01T00:00:00Z',
    });

    const rows = queryAllSessionsData(base);
    const row = rows.find((r) => r.id === 'ctm-2');
    assert.ok(row, 'ctm-2 row exists');
    assert.equal(row.last_message_at, '2026-10-30T21:07:24.123Z');
    assert.equal(row.agent_sessions[0].last_message_at, '2026-10-30T21:07:24.123Z');
  });
});

test('created_at is the last fallback and is also ISO-8601 UTC', async () => {
  await withCoreFixture((base) => {
    insertSession(base, 'ctm-3');
    insertAgent(base, 'agent-3', 'ctm-3', {
      modifiedAt: '',
      updatedAt: '',
      createdAt: '2026-10-05 08:09:10',
    });

    const rows = queryAllSessionsData(base);
    const row = rows.find((r) => r.id === 'ctm-3');
    assert.ok(row, 'ctm-3 row exists');
    assert.equal(row.last_message_at, '2026-10-05T08:09:10Z');
  });
});

test('a memda-provider session still reports an empty last_message_at', async () => {
  await withCoreFixture((base) => {
    insertSession(base, 'ctm-4');
    base.prepare(`INSERT INTO agent_sessions (
      agent_session_id, ctm_session_id, provider, modified_at, updated_at, created_at
    ) VALUES ('agent-4', 'ctm-4', 'memda', '', '2026-10-30 21:07:24', '2026-10-01T00:00:00Z')`).run();

    const rows = queryAllSessionsData(base);
    const row = rows.find((r) => r.id === 'ctm-4');
    assert.ok(row, 'ctm-4 row exists');
    assert.equal(row.last_message_at, '');
  });
});

// The browser-parsing bug this fixes: new Date() on the OLD unzoned form is interpreted as
// LOCAL time; the NEW form carries Z and is unambiguous. Assert the effective instant is the
// same UTC second, so a regression to the unzoned form is observable here.
test('the emitted timestamp parses to the same UTC instant the DB meant', async () => {
  await withCoreFixture((base) => {
    insertSession(base, 'ctm-5');
    insertAgent(base, 'agent-5', 'ctm-5', {
      modifiedAt: '',
      updatedAt: '2026-10-30 21:07:24',
      createdAt: '2026-10-01T00:00:00Z',
    });

    const row = queryAllSessionsData(base).find((r) => r.id === 'ctm-5');
    assert.equal(new Date(row.last_message_at).toISOString(), '2026-10-30T21:07:24.000Z');
  });
});

// ---------------------------------------------------------------------------
// Keyset paging
//
// queryAllSessionsPage must partition the WHOLE catalog into keyset pages whose
// union is identical — as a Map keyed by ctm_sessions.id — to the unpaged
// queryAllSessionsData read: no duplicated row, no missing row, no drifted value.
// Both partition shapes are checked: a small pageRows (row-count cursor) and a
// small pageBytes (byte-budget cursor).
//
// Fixture: 3 000 ctm_sessions, 2-3 agent_sessions each, 2 000-char content text on
// every agent row, and a coding_session_model_state row on every 7th session.
//
// Topology: ctm_sessions / agent_sessions / coding_session_model_state are CORE
// domain tables, so a split clone keeps them in the core.db sibling that
// lib/domain-db-paths.js resolves. Both readers address them by their UNqualified
// names, so this file opens that sibling directly using the same driver db.js uses
// (lib/sqlite-driver.js re-exports the better-sqlite3 constructor) rather than
// writing its own `require('better-sqlite3')` — keeping the file in the UNIT tier
// per tools/classify-test-tier.js (requires-sqlite-module / file-backed-sqlite).
// ---------------------------------------------------------------------------
const CATALOG_SESSIONS = 3000;
const PAD_2000 = `${'L'.repeat(1994)}END0`; // exactly 2000 chars

async function withCoreDb(fn) {
  await tempDb.withClonedDb(async (_base, dir) => {
    const corePath = resolveDomainDbPath('core', path.join(dir, 'task-manager.db'));
    const Database = loadSqliteDriver();
    const core = new Database(corePath);
    try {
      await fn(core);
    } finally {
      core.close();
    }
  });
}

function seedCatalog(db) {
  const insertSession = db.prepare(
    'INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, 0)'
  );
  const insertAgent = db.prepare(`INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, provider, first_message, last_user_content,
    first_assistant_text, modified_at, updated_at, created_at, model, user_msg_count, file_size
  ) VALUES (?, ?, 'claude', ?, ?, ?, '', ?, ?, 'sonnet', 3, ?)`);
  const insertState = db.prepare(`INSERT INTO coding_session_model_state (
    ctm_session_id, agent_type, provider_session_id, process_generation, revision
  ) VALUES (?, 'claude', ?, 0, 0)`);
  const seed = db.transaction(() => {
    for (let i = 0; i < CATALOG_SESSIONS; i += 1) {
      const id = `ctm-${String(i).padStart(5, '0')}`;
      insertSession.run(id, `/p/${i}`, `/p/${i}`, `title ${i}`, '2026-01-01T00:00:00Z');
      const agents = 2 + (i % 2); // 2 or 3 agent_sessions
      for (let a = 0; a < agents; a += 1) {
        const stamp = `2026-01-0${1 + (a % 9)}T0${a}:00:00Z`;
        // first_assistant_text is longer than the 2000-char SQL cap on purpose, so
        // the shared builder's substr() cap is exercised on every row.
        insertAgent.run(`${id}-a${a}`, id, PAD_2000, PAD_2000, `${PAD_2000}#${i}-${a}`, stamp, stamp, 1000 + i);
      }
      if (i % 7 === 0) insertState.run(id, `${id}-a0`);
    }
  });
  seed();
}

function indexById(rows, label) {
  const map = new Map();
  for (const row of rows) {
    assert.ok(!map.has(row.id), `${label}: duplicate row id ${row.id}`);
    map.set(row.id, row);
  }
  return map;
}

function collectPages(db, options) {
  const pages = [];
  let cursor = 0;
  for (;;) {
    const page = queryAllSessionsPage(db, { ...options, afterRowid: cursor });
    pages.push(page);
    if (!page.hasMore) break;
    assert.ok(page.rows.length >= 1, `non-final page ${pages.length} must carry rows`);
    assert.ok(
      page.nextAfterRowid > cursor,
      `cursor must advance (${cursor} -> ${page.nextAfterRowid})`
    );
    cursor = page.nextAfterRowid;
    assert.ok(pages.length <= CATALOG_SESSIONS + 1, 'pagination must terminate');
  }
  return pages;
}

function assertPagesCoverCatalog(db, options, label) {
  const expected = indexById(queryAllSessionsData(db), `${label} unpaged`);
  assert.equal(expected.size, CATALOG_SESSIONS, `${label}: unpaged read sees every session`);
  const pages = collectPages(db, options);
  const union = indexById(pages.flatMap((page) => page.rows), `${label} union`);
  assert.equal(union.size, expected.size, `${label}: union covers every session exactly once`);
  for (const [id, row] of expected) {
    assert.deepEqual(union.get(id), row, `${label}: row ${id} identical to the unpaged read`);
  }
  return pages;
}

test('a small pageRows partitions the catalog and the union deep-equals the unpaged read', async () => {
  await withCoreDb((db) => {
    seedCatalog(db);
    const pages = assertPagesCoverCatalog(
      db,
      { pageRows: 250, pageBytes: 16 * 1024 * 1024 },
      'pageRows=250'
    );
    assert.ok(pages.length >= 12, `3000 rows / 250 per page needs >= 12 pages, got ${pages.length}`);
  });
});

test('a small pageBytes budget partitions the catalog and the union deep-equals the unpaged read', async () => {
  await withCoreDb((db) => {
    seedCatalog(db);
    const budget = 4 * 1024 * 1024;
    const pages = assertPagesCoverCatalog(
      db,
      { pageRows: 100000, pageBytes: budget },
      'pageBytes=4MiB'
    );
    assert.ok(pages.length > 1, `a ${budget}-byte budget must force several pages, got ${pages.length}`);
    for (const page of pages) {
      assert.ok(page.rows.length >= 1, 'a byte-bounded page always keeps at least one row');
      if (page.rows.length > 1) {
        assert.ok(
          page.pageBytes < budget * 2,
          `page kept ${page.rows.length} rows for ${page.pageBytes} bytes (budget ${budget})`
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// heap-OOM fix (a read-pool worker aborted on Node's heap limit): queryAllSessionsData
// gains an optional { byteBound } so a caller (the read-pool worker) can charge each SQLite row
// as it STREAMS out of `.iterate()`, throwing the typed bound error while the result is still
// small — instead of building the whole result with a native, uninterruptible `.all()` that can
// abort the process when it outgrows the worker heap.
//
// The child-process pins (the real read-pool worker op under a small heap) live in
// tests-integration/read-pool-output-bound.test.js. This file stays in the UNIT tier: no
// child_process, no direct better-sqlite3 require.
// ---------------------------------------------------------------------------

// Pin (a): with a byte bound that crosses on the first charge, the query throws the typed error
// part-way — proving it stops reading rows instead of materializing the full result first.
test('a tiny byteBound throws CTM_READ_POOL_OUTPUT_TOO_LARGE before all rows are read', async () => {
  await withCoreFixture((base) => {
    const SESSIONS = 40;
    for (let i = 0; i < SESSIONS; i += 1) {
      insertSession(base, `ctm-bound-${i}`);
      insertAgent(base, `agent-bound-${i}-1`, `ctm-bound-${i}`, {
        modifiedAt: '', updatedAt: '2026-10-30T00:00:00Z', createdAt: '2026-10-01T00:00:00Z',
      });
      insertAgent(base, `agent-bound-${i}-2`, `ctm-bound-${i}`, {
        modifiedAt: '', updatedAt: '2026-10-29T00:00:00Z', createdAt: '2026-10-01T00:00:00Z',
      });
    }
    // `1` byte: the running total starts at 2, so the VERY FIRST charge already crosses.
    const bound = createStreamingByteBound('getAllSessionsData', 1);
    let charges = 0;
    const realCharge = bound.charge.bind(bound);
    bound.charge = (row) => { charges += 1; return realCharge(row); };
    const totalRows = SESSIONS * 3; // 1 ctm row + 2 agent rows per session

    assert.throws(
      () => queryAllSessionsData(base, { byteBound: bound }),
      (err) => err && err.code === 'CTM_READ_POOL_OUTPUT_TOO_LARGE',
    );
    assert.ok(charges > 0, 'the bound was charged at least once');
    assert.ok(charges < totalRows, `threw after ${charges} charges, before all ${totalRows} rows were read`);
  });
});
