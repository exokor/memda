'use strict';
// @test-inputs: ../server.js ../server/

// Every local Recent surface must carry the `program: {id, label, role, ticketId} | null` stamp
// (lib/program/payload-program.js) —
//   * the published catalog, built off-thread in workers/read-pool-worker.js;
//   * the persisted cold-boot snapshot (lib/recent-session-catalog-response.js);
//   * the legacy main-thread projection (server/parts/17-schedule-recent.js).
//
// Tier: unit. No port, no server boot, no child process, no module-level env mutation. The worker
// op runs on a REAL read-pool worker thread (its own module registry) whose `require` calls are
// recorded by a probe wrapper supplied through the client's own `workerPath` option — that is how
// the first test's "the worker never loads packages/ctm/db.js" is observed from inside the worker.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const Database = require('better-sqlite3');

const { createReadPoolClient } = require('../lib/read-pool-client');
const {
  decodeRecentSessionCatalogVariantBundle,
  snapshotRecentCatalogSessions,
} = require('../lib/recent-session-catalog-response');
// The lane slug and the label in the payload value.
const { annotateProgramRows, invalidateProgramCache } = require('../lib/program/payload-program');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');

const CTM_ROOT = path.resolve(__dirname, '..');
// The CTM workspace directory, off the layout table (the tools checkout's spelling here, `packages/ctm`
// in the OSS export): the logical-source read and its prose control name repository-relative files.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const WORKER_PATH = path.join(CTM_ROOT, 'workers', 'read-pool-worker.js');
// The frozen line budget for the file (the last test below): the file may shrink (a cohesive extraction moves code
// out of it) but it must not GROW. The catalog stamp wrapped one EXISTING line and deliberately did not change the
// count; the later extraction of the conversation change feed / prompt-origin reads into
// workers/conversation-read-operations.js legitimately took a few lines back out.
const READ_POOL_WORKER_LINES = 3313;

const MEMBER_ID = 'ctm-recent-member';
const PLAIN_ID = 'ctm-recent-plain';
const PROGRAM_ID = 'prog-recent';
const PROGRAM_SLUG = 'recent-program';
// The member is a TL whose membership row names this lane, so its payload `program`
// carries `lane: 'recent-lane'` (the lane slug) through the real worker + catalog path.
const LANE_TICKET_ID = 'ticket-recent-lane';
const LANE_SLUG = 'recent-lane';

// The durable catalog tables the worker's `buildRecentCatalogVariants` reads (the same fixture
// shape tests-integration/recent-session-catalog-response.test.js uses), plus the program tables the
// repo's own DDL module owns (`lib/migrations/v64-program-store.js`, ensure-only — no ladder step).
const CATALOG_DDL = `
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
`;

/** A catalog DB with ONE program member (`MEMBER_ID`) and one non-member (`PLAIN_ID`). */
function seedCatalogDb(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec(CATALOG_DDL);
    db.exec(PROGRAM_STORE_DDL);
    const insertSession = db.prepare(
      'INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, 0)',
    );
    const insertAgent = db.prepare(`
      INSERT INTO agent_sessions (
        agent_session_id, ctm_session_id, provider, first_message, user_msg_count,
        file_size, modified_at, hostname, model, created_at, updated_at
      ) VALUES (?, ?, 'claude-code', ?, 1, 1024, ?, 'fixture-host', 'claude-opus-5', ?, ?)
    `);
    for (const id of [MEMBER_ID, PLAIN_ID]) {
      insertSession.run(id, '/workspace', '/workspace', `Catalog ${id}`, '2026-07-21T00:00:00Z');
      insertAgent.run(`agent-${id}`, id, `Prompt ${id}`, '2026-07-21T00:00:02Z',
        '2026-07-21T00:00:00Z', '2026-07-21T00:00:02Z');
    }
    db.prepare(`
      INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
      VALUES (?, ?, 'Recent Program', 'ctm-em', '{"goal_md":"go"}', 1, 'active', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z', NULL)
    `).run(PROGRAM_ID, PROGRAM_SLUG);
    db.prepare(`
      INSERT INTO program_lanes (
        ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md,
        repo_root, model_choice_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'implementation', 'multi_wp', 'scope', 'source', '/workspace', '{}',
                '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z')
    `).run(LANE_TICKET_ID, PROGRAM_ID, LANE_SLUG, `${PROGRAM_SLUG}/${LANE_SLUG}`);
    db.prepare(`
      INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
      VALUES (?, ?, 'tl', ?, 0, '2026-11-05T00:00:00Z')
    `).run(MEMBER_ID, PROGRAM_ID, LANE_TICKET_ID);
  } finally {
    db.close();
  }
}

/**
 * A stand-in for the real read-pool worker that records every module it loads (in the WORKER
 * THREAD's own registry) and writes the list out on each outgoing message, then boots the real
 * worker. The write happens before the message is posted, so the list is complete by the time the
 * pool's promise resolves.
 */
function writeProbeWorker(dir) {
  const probePath = path.join(dir, 'recent-probe-worker.js');
  fs.writeFileSync(probePath, `
'use strict';
const Module = require('node:module');
const fs = require('node:fs');
const { MessagePort } = require('node:worker_threads');
const loaded = [];
const baseLoad = Module._load;
Module._load = function (request, parent, isMain) {
  try { loaded.push(Module._resolveFilename(request, parent, isMain)); } catch { loaded.push(String(request)); }
  return baseLoad.apply(this, arguments);
};
let lastWritten = -1;
const basePost = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (value, ...rest) {
  if (loaded.length !== lastWritten) {
    lastWritten = loaded.length;
    try { fs.writeFileSync(process.env.CTM_RECENT_PROBE_OUT, JSON.stringify(loaded)); } catch { /* probe only */ }
  }
  return basePost.apply(this, [value, ...rest]);
};
require(process.env.CTM_RECENT_WORKER_PATH);
`);
  return probePath;
}

/** The legacy projection, sliced out of the logical server source with its real `S.`-free deps. */
function loadLegacyProjection(requireFn) {
  const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
  const text = readLogicalSource(`${CTM_DIR}/server.js`);
  const body = extractFunctionSource(text, '_mapRecentSessionRows').text;
  assert.equal(typeof body, 'string');
  assert.match(body, /annotateProgramRows/, 'the legacy projection wraps itself in annotateProgramRows');
  const deps = {
    require: requireFn,
    HOSTNAME: 'fixture-host',
    _SESSION_CATALOG_SLICE_MS: 0,
    sessions: new Map(),
    remoteMachineCatalog: { machineTagInputs: () => ({ machines: [], localIds: [] }) },
  };
  return new Function(...Object.keys(deps), `${body}\nreturn _mapRecentSessionRows;`)(...Object.values(deps));
}

// --- the off-thread catalog ------------------------------------------------------------

test('the worker stamps `program` on catalog rows and never loads db.js', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recent-stamp-'));
  const previousProbe = process.env.CTM_RECENT_PROBE_OUT;
  const previousWorker = process.env.CTM_RECENT_WORKER_PATH;
  let pool = null;
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    seedCatalogDb(dbPath);
    const probeOut = path.join(dir, 'worker-requires.json');
    process.env.CTM_RECENT_PROBE_OUT = probeOut;
    process.env.CTM_RECENT_WORKER_PATH = WORKER_PATH;

    // `bulkProcessEnabled: false` puts this batch-class op on the pooled worker thread itself
    // (production spends it on the bulk-read child process, which hosts this same worker file), so
    // the probe — installed through the client's own `workerPath` — is the one that runs.
    pool = createReadPoolClient({
      size: 1,
      requestTimeoutMs: 0,
      bulkProcessEnabled: false,
      workerPath: writeProbeWorker(dir),
    });
    await pool.start();
    const result = await pool.request('buildRecentCatalogVariants', {
      dbPath,
      generation: 7,
      limits: [50],
      hostname: 'fixture-host',
    });
    const body = JSON.parse(decodeRecentSessionCatalogVariantBundle(result.__resultBuffer).get('50|0'));
    const byId = new Map(body.sessions.map((session) => [session.sessionId, session]));
    assert.deepEqual([...byId.keys()].sort(), [MEMBER_ID, PLAIN_ID]);
    assert.deepEqual(byId.get(MEMBER_ID).program, {
      id: PROGRAM_ID, label: 'Recent Program', role: 'tl', ticketId: LANE_TICKET_ID, lane: LANE_SLUG,
      emSessionId: 'ctm-em', // The program's own EM session rides the same stamp
    });
    assert.equal(byId.get(PLAIN_ID).program, null);

    const loaded = JSON.parse(fs.readFileSync(probeOut, 'utf8'));
    assert.ok(
      loaded.some((file) => file.endsWith('/lib/program/payload-program.js')),
      'positive control: the probe saw the op’s own requires',
    );
    assert.ok(
      loaded.some((file) => file.endsWith('/lib/recent-catalog-query.js')),
      'positive control: the catalog projection ran in this worker',
    );
    const dbLoads = loaded.filter((file) => file.endsWith(`/${CTM_DIR}/db.js`));
    assert.deepEqual(dbLoads, [], `the read-pool worker must never load ${CTM_DIR}/db.js`);
  } finally {
    if (pool) await pool.close();
    if (previousProbe === undefined) delete process.env.CTM_RECENT_PROBE_OUT;
    else process.env.CTM_RECENT_PROBE_OUT = previousProbe;
    if (previousWorker === undefined) delete process.env.CTM_RECENT_WORKER_PATH;
    else process.env.CTM_RECENT_WORKER_PATH = previousWorker;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the persisted snapshot ------------------------------------------------------------

test('the persisted catalog snapshot keeps `program` through encode -> decode', () => {
  const rows = [
    { sessionId: MEMBER_ID, title: 'member', program: { id: PROGRAM_ID, label: 'Recent Program', role: 'tl', ticketId: null } },
    { sessionId: PLAIN_ID, title: 'plain', program: null },
  ];
  const snapshot = snapshotRecentCatalogSessions(rows);
  assert.deepEqual(snapshot[0].program, { id: PROGRAM_ID, label: 'Recent Program', role: 'tl', ticketId: null });
  assert.equal(snapshot[1].program, null);
  // The snapshot is a JSON blob on disk: the group survives the round trip.
  const decoded = JSON.parse(JSON.stringify(snapshot));
  assert.deepEqual(decoded[0].program, { id: PROGRAM_ID, label: 'Recent Program', role: 'tl', ticketId: null });
  assert.equal(decoded[1].program, null);
  // A row that never carried the field gains no key (writers from before the field existed stay byte-identical).
  const bare = snapshotRecentCatalogSessions([{ sessionId: PLAIN_ID, title: 'plain' }]);
  assert.equal('program' in bare[0], false);
});

// --- the lane slug in the payload value --------------------------------------

const LANE_FIX_EM_ID = 'ctm-lanefix-em';
const LANE_FIX_TL_ID = 'ctm-lanefix-tl';
const LANE_FIX_WORKER_ID = 'ctm-lanefix-worker';
const LANE_FIX_PLAIN_ID = 'ctm-lanefix-plain';
const LANE_FIX_PROGRAM_ID = 'prog-lanefix';
const LANE_FIX_PROGRAM_SLUG = 'lanefix-program';
const LANE_FIX_TICKET_ID = 'ticket-lanefix-lane-one';
// The payload label is the program's EM SESSION title, not the start-time copy.
const LANE_FIX_EM_TITLE = 'Lane EM title';

/** An in-memory program schema: one program, one EM, one TL whose membership row names `lane-one`. */
function seedLaneSchema(db) {
  db.exec(PROGRAM_STORE_DDL);
  // The label JOIN reads ctm_sessions on the same core handle — the program's EM title.
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(LANE_FIX_EM_ID, LANE_FIX_EM_TITLE);
  db.prepare(`
    INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
    VALUES (?, ?, 'Lane Program', ?, '{"goal_md":"go"}', 1, 'active', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z', NULL)
  `).run(LANE_FIX_PROGRAM_ID, LANE_FIX_PROGRAM_SLUG, LANE_FIX_EM_ID);
  db.prepare(`
    INSERT INTO program_lanes (
      ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md,
      repo_root, model_choice_json, created_at, updated_at
    ) VALUES (?, ?, 'lane-one', ?, 'implementation', 'multi_wp', 'scope', 'source', '/workspace', '{}',
              '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z')
  `).run(LANE_FIX_TICKET_ID, LANE_FIX_PROGRAM_ID, `${LANE_FIX_PROGRAM_SLUG}/lane-one`);
  db.prepare(`
    INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
    VALUES (?, ?, 'tl', ?, 0, '2026-11-05T00:00:00Z')
  `).run(LANE_FIX_TL_ID, LANE_FIX_PROGRAM_ID, LANE_FIX_TICKET_ID);
  db.prepare(`
    INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
    VALUES (?, ?, 'em', NULL, 0, '2026-11-05T00:00:00Z')
  `).run(LANE_FIX_EM_ID, LANE_FIX_PROGRAM_ID);
}

test('annotateProgramRows puts the lane slug on a TL row (and its worker) and null on the EM', () => {
  const db = new Database(':memory:');
  try {
    seedLaneSchema(db);
    const rows = [
      { sessionId: LANE_FIX_EM_ID },
      { sessionId: LANE_FIX_TL_ID },
      { sessionId: LANE_FIX_WORKER_ID, parentAgentSessionId: LANE_FIX_TL_ID },
      { sessionId: LANE_FIX_PLAIN_ID },
    ];
    const out = annotateProgramRows(rows, { db });
    assert.equal(out, rows, 'in place');
    assert.deepEqual(rows[0].program, {
      id: LANE_FIX_PROGRAM_ID, label: 'Lane EM title', role: 'em', ticketId: null, lane: null,
      emSessionId: LANE_FIX_EM_ID, // the program's own EM session
      emPinned: false, // The EM row is in this list, so its pin rides every local member row
    }, 'the EM row has no lane and reads its label from the EM session title');
    assert.deepEqual(rows[1].program, {
      id: LANE_FIX_PROGRAM_ID, label: 'Lane EM title', role: 'tl', ticketId: LANE_FIX_TICKET_ID, lane: 'lane-one',
      emSessionId: LANE_FIX_EM_ID, // a TL row of the same program names the same EM
      emPinned: false, // And carries the same pin, read off the EM's own row
    });
    assert.deepEqual(rows[2].program, rows[1].program, 'a worker inherits its TL’s lane through the parent object');
    assert.equal(rows[3].program, null, 'a non-member is still null');
  } finally {
    try { db.close(); } catch { /* the fixture is done */ }
  }
});

test('the persisted catalog snapshot keeps `program.lane` through encode -> decode', () => {
  const tl = {
    id: LANE_FIX_PROGRAM_ID, label: 'Lane EM title', role: 'tl', ticketId: LANE_FIX_TICKET_ID, lane: 'lane-one',
  };
  const snapshot = snapshotRecentCatalogSessions([{ sessionId: LANE_FIX_TL_ID, title: 'tl', program: tl }]);
  assert.deepEqual(snapshot[0].program, tl, 'the allow-list copies `lane` too');
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot))[0].program, tl, 'and it survives the JSON round trip');

  // An explicit null lane stays a PRESENT key — a client can tell "EM" from "not asked".
  const em = snapshotRecentCatalogSessions([{
    sessionId: LANE_FIX_EM_ID, title: 'em',
    program: { id: LANE_FIX_PROGRAM_ID, label: 'Lane EM title', role: 'em', ticketId: null, lane: null },
  }]);
  assert.deepEqual(em[0].program, {
    id: LANE_FIX_PROGRAM_ID, label: 'Lane EM title', role: 'em', ticketId: null, lane: null,
  });
  assert.equal('lane' in em[0].program, true);
});

// --- the payload label ---------------

const LABEL_FIX_EM_ID = 'ctm-label-em';
const LABEL_FIX_TL_ID = 'ctm-label-tl';
const LABEL_FIX_PROGRAM_ID = 'prog-label';
const LABEL_FIX_TICKET_ID = 'ticket-label-lane';

/** One program whose EM session IS on this host, so its payload label is that session's title. */
function seedLabelSchema(db) {
  db.exec(PROGRAM_STORE_DDL);
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(LABEL_FIX_EM_ID, 'demo session');
  db.prepare(`
    INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
    VALUES (?, ?, 'start-time copy', ?, '{"goal_md":"go"}', 1, 'active', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z', NULL)
  `).run(LABEL_FIX_PROGRAM_ID, LABEL_FIX_PROGRAM_ID, LABEL_FIX_EM_ID);
  db.prepare(`
    INSERT INTO program_lanes (
      ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md,
      repo_root, model_choice_json, created_at, updated_at
    ) VALUES (?, ?, 'lane-one', 'lane-one', 'implementation', 'multi_wp', 'scope', 'source', '/workspace', '{}',
              '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z')
  `).run(LABEL_FIX_TICKET_ID, LABEL_FIX_PROGRAM_ID);
  db.prepare(`
    INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
    VALUES (?, ?, 'tl', ?, 0, '2026-11-05T00:00:00Z')
  `).run(LABEL_FIX_TL_ID, LABEL_FIX_PROGRAM_ID, LABEL_FIX_TICKET_ID);
}

test('the payload program carries `label` (the EM session title) and no `slug`', () => {
  const db = new Database(':memory:');
  try {
    seedLabelSchema(db);
    const rows = [{ sessionId: LABEL_FIX_TL_ID }];
    annotateProgramRows(rows, { db, ttlMs: 0 });
    const program = rows[0].program;
    assert.equal(program.label, 'demo session', 'the label IS the EM session title');
    assert.equal('slug' in program, false, 'the retired `slug` key is gone');
    // The key set is the earlier one plus `emSessionId` — nothing moved.
    assert.deepEqual(Object.keys(program).sort(),
      ['emSessionId', 'id', 'label', 'lane', 'role', 'ticketId'].sort());
    assert.equal(program.emSessionId, LABEL_FIX_EM_ID, 'the stamp names this program\'s EM session');

    // The label is READ, never stored — renaming the EM session moves it on the next read.
    // (The cached map is dropped the way a membership writer drops it, then the read runs again.)
    db.prepare('UPDATE ctm_sessions SET title = ? WHERE id = ?').run('renamed oss work', LABEL_FIX_EM_ID);
    invalidateProgramCache({ db });
    const after = [{ sessionId: LABEL_FIX_TL_ID }];
    annotateProgramRows(after, { db, ttlMs: 0 });
    assert.equal(after[0].program.label, 'renamed oss work', 'the label follows an EM rename');
  } finally {
    try { db.close(); } catch { /* the fixture is done */ }
  }
});

// --- the legacy path -------------------------------------------------------------------

/**
 * A db double installed at db.js's OWN module path — the idiom tests/approval-auto-pause.test.js and
 * tests/program-board-route.test.js use to keep a program-schema test in the unit tier.
 *
 * It is what the legacy projection's wrap needs: `annotateProgramRows(rows, {})` names NO deps, so it resolves the
 * production module through its own `defaultDeps()` and then routes `resolveProgramDb` ->
 * `dbFor('programs')`. Installing the double there exercises that real routing branch while keeping
 * the real db.js (and its migration ladder) out of this process.
 */
function installProgramDbDouble() {
  const dbPath = require.resolve('../db');
  const saved = require.cache[dbPath];
  const db = new Database(':memory:');
  db.exec(PROGRAM_STORE_DDL);
  // The label JOIN needs the program's EM session row on the same core handle.
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run('ctm-em', 'Legacy EM');
  db.prepare(`
    INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
    VALUES (?, ?, 'Legacy Program', 'ctm-em', '{"goal_md":"go"}', 1, 'active', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z', NULL)
  `).run(PROGRAM_ID, PROGRAM_SLUG);
  db.prepare(`
    INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
    VALUES (?, ?, 'em', 'ticket-7b', 0, '2026-11-05T00:00:00Z')
  `).run(MEMBER_ID, PROGRAM_ID);
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { db, dbFor: () => db, getDomainDb: () => db },
  };
  return () => {
    if (saved) require.cache[dbPath] = saved;
    else delete require.cache[dbPath];
    try { db.close(); } catch { /* the double is done */ }
  };
}

test('the legacy main-thread projection stamps `program` from real membership', async () => {
  const restore = installProgramDbDouble();
  try {
    // The wrap under test is `annotateProgramRows(<projection>, {})`; the projection
    // itself is stubbed to a 1:1 `{sessionId}` map so this test asserts the STAMP (real membership
    // read, real routing) without re-deriving the catalog row shape. The projection is exercised
    // for real by the worker test above and by tests-integration/recent-session-catalog-response.test.js.
    const realRequire = createRequire(path.join(CTM_ROOT, 'server.js'));
    const requireFn = (id) => (id === './lib/recent-catalog-query'
      ? { mapRecentSessionRowsCooperatively: async (rows) => rows.map((row) => ({ sessionId: row.sessionId })) }
      : realRequire(id));
    const project = loadLegacyProjection(requireFn);
    const rows = await project([{ sessionId: MEMBER_ID }, { sessionId: PLAIN_ID }]);
    assert.deepEqual(rows[0].program, {
      id: PROGRAM_ID, label: 'Legacy EM', role: 'em', ticketId: 'ticket-7b', lane: null, emSessionId: 'ctm-em',
      emPinned: false, // The legacy projection stamps the pin too, off the EM's own local row
    }, 'a ticket that is not a lane row leaves `lane` null, never missing');
    assert.equal(rows[1].program, null);
    assert.equal('program' in rows[1], true, 'the field is SET (null), never omitted');
  } finally {
    restore();
  }
});

// --- the frozen file -------------------------------------------------------------------

// Split files (docs/contributing/split-files.md): a tree may carry a SPLIT entry — the physical file is then
// the generated entry (markers + section files) and the unsplit source this pin froze exists only as
// the entry's reconstructed VIRTUAL text (tools/lib/a4-test-fs.js serves that to a utf8 read from a
// test module). The pin's intent is "the UNSPLIT file has not grown", and a split entry is a
// deliberate, different thing, so the case skips there. Detected the way tools/lib/a4-test-fs.js and
// the split tooling do, on a BUFFER read: a utf8 read would hand back the virtual text, which is
// exactly what this pin must not measure.
const A4_ENTRY_MARKERS = ['// @a4-link-begin', '/* @a4-link-begin', '// @a4-plain-begin', '// @a4-moved ', '/* @a4-moved '];

// The current physical family: this entry no longer implements every op inline. Its `_runOp` keeps
// the op NAMES and delegates whole groups to the worker-private leaf modules beside it, so the unsplit
// pin stops describing the tree. The guard below is the truthful replacement for THIS layout: the
// canonical manifest's own files, the three bound leaf modules and the exact worker env leaf must all
// be real files and every one of them -- the entry included, with no size exemption, no directory
// fallback and no skip -- must stay under 90% of the global line cap. A broken family FAILS here.
const { createReadPoolOperationSources, ENTRY_REL, ENV_LEAF_REL, MODULE_ROLES, moduleRel } =
  require('./helpers/read-pool-operation-sources');
const REPO_ROOT = require('../../../tools/logical-source.js').repoRoot();
const GLOBAL_LINE_CAP = Number(require('../lint/file-size.config.json').maxFileLines);

test('workers/read-pool-worker.js keeps the unsplit line pin, or its split family stays under the cap', (t) => {
  const sources = createReadPoolOperationSources();
  if (sources.hasSplitLayout) {
    // The entry delegates to worker-private leaves: pinned against the ACTUAL family, not a guess.
    const family = sources.familyFiles();
    assert.equal(new Set(family).size, family.length, 'the read-pool family declares no duplicate member');
    assert.ok(family.includes(ENTRY_REL), 'the canonical entry is itself a real member of its family');
    for (const role of MODULE_ROLES) {
      assert.ok(family.includes(moduleRel(role)), `${role} is a real bound member of the family`);
    }
    assert.ok(family.includes(ENV_LEAF_REL), 'the env leaf the worker imports is a real member');
    for (const member of family) {
      const moved = sources.lineCount(fs.readFileSync(path.join(REPO_ROOT, member)).toString('utf8'));
      assert.ok(moved < GLOBAL_LINE_CAP * 0.9,
        `${member} stays under 90% of the ${GLOBAL_LINE_CAP}-line cap (${moved})`);
    }
    return;
  }
  const physical = require('node:buffer').Buffer.from(require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(WORKER_PATH)), 'utf8').toString('utf8');
  if (A4_ENTRY_MARKERS.some((marker) => physical.includes(marker))) {
    t.skip('read-pool-worker.js is a split entry in this tree; the line pin applies to the unsplit tools file');
    return;
  }
  const lines = physical.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  assert.ok(
    lines.length <= READ_POOL_WORKER_LINES,
    `read-pool-worker.js grew to ${lines.length} lines; the frozen budget is ${READ_POOL_WORKER_LINES} `
      + '— shrink it (extract cohesively) or ratchet the pin deliberately, never pad or raise it here',
  );
});
