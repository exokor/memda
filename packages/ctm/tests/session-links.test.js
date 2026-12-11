'use strict';

// The session-links ledger: the ensure-only v98 DDL, the store's upsert/read contract,
// the read route, the raw-input GATE, the camelCase listener payload, and the cache/darwin seams.
//
// The process-tree half spawns real children and
// binds a real loopback port, so it lives in tests-integration/session-links-attribution.test.js; this
// file is the unit-tier remainder and spawns nothing.
//
// Hermetic: in-memory SQLite throughout, `withClonedDb` for the one assertion that has to see the REAL
// core file. No port is ever bound on 3456/3457, and no CTM instance is started or restarted.
//
// The darwin socket table / process table is answered on this linux box only through the
// `platform` + `launch` seams — the probe itself (packages/shared/platform/proc-info.js#tcpPeerPid /
// #processParentPidDarwin) is unit-driven through an injected launcher, and the report records the
// on-a-Mac measurement as unmeasured.
// @test-inputs: ../lib/migrations/v98-session-links.js ../lib/session-links.js ../lib/peer-process.js ../lib/api/session-links.js ../db/parts/05-migrate-to.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js ../server/init/08.js ../lib/ws/terminal-attach.js ../lib/ws/input.js ../lib/auth-rules/init/02.js ../lib/ws-router.js ../lib/program/membership.js ../lib/migrations/v64-program-store.js ../lib/api/remote-sessions/state.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const Database = require('better-sqlite3');

const { ensureSessionLinksSchema, SESSION_LINKS_DDL } = require('../lib/migrations/v98-session-links');
const {
  recordSessionLink, recordSessionLinkRouted, readSessionLinks, setOnLinkRecorded, getOnLinkRecorded, DEFAULT_LIMIT,
} = require('../lib/session-links');
const peerProcess = require('../lib/peer-process');
const sessionLinksRoute = require('../lib/api/session-links');

const CTM_ROOT = path.resolve(__dirname, '..');

// The column list, verbatim and in order — the contract this file pins.
const DESIGN_COLUMNS = Object.freeze([
  'caller_ctm_session_id', 'target_ctm_session_id', 'kind', 'via', 'machine_id', 'attribution',
  'count', 'first_at', 'last_at',
]);

/** A bare in-memory handle carrying the v98 schema (the store needs nothing else). */
function memoryDb() {
  const db = new Database(':memory:');
  ensureSessionLinksSchema({ getDb: () => db });
  return db;
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function indexNames(db, table) {
  return db.prepare(`PRAGMA index_list(${table})`).all().map((i) => i.name);
}

/** A minimal ServerResponse stand-in: captures status + parsed body. */
function fakeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { res.statusCode = status; res.headers = headers; return res; },
    end(text) { res.body = String(text == null ? '' : text); return res; },
  };
  res.json = () => JSON.parse(res.body);
  return res;
}

/** A loopback ws + request snapshot, the shape server/init/08.js builds. */
function loopbackWs({ origin = '' } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  return { auth: { source: 'loopback' }, _ctmRequest: { headers, socket: {} } };
}

// ================================================================================================
// The ledger, its store and its read route
// ================================================================================================

describe('the v98 ensure creates the table and the index, idempotently', () => {
  it('runs twice with no error and no schema drift, and matches the DDL exactly', () => {
    const db = new Database(':memory:');
    try {
      ensureSessionLinksSchema({ getDb: () => db });
      const columns = db.prepare("PRAGMA table_info('session_links')").all();
      const indexes = indexNames(db, 'session_links');
      const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_links'").get().sql;

      // The SECOND run is a no-op — no throw, no drift.
      ensureSessionLinksSchema({ getDb: () => db });
      assert.deepEqual(columnNames(db, 'session_links'), columns.map((c) => c.name));
      assert.deepEqual(indexNames(db, 'session_links'), indexes);

      // Column set, in order: no extra column, none missing.
      assert.deepEqual(columnNames(db, 'session_links'), [...DESIGN_COLUMNS]);

      // Types / nullability / defaults.
      const byName = new Map(columns.map((c) => [c.name, c]));
      assert.equal(byName.get('kind').type, 'TEXT');
      assert.equal(byName.get('via').type, 'TEXT');
      assert.equal(byName.get('machine_id').dflt_value, "''");
      assert.equal(byName.get('attribution').dflt_value, "''");
      assert.equal(byName.get('count').dflt_value, '1');
      for (const name of ['caller_ctm_session_id', 'target_ctm_session_id', 'kind', 'via', 'first_at', 'last_at']) {
        assert.equal(byName.get(name).notnull, 1, `${name} is NOT NULL`);
      }

      // The primary key is the (caller, target, kind) TRIPLE — the upsert key.
      assert.deepEqual(
        columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
        ['caller_ctm_session_id', 'target_ctm_session_id', 'kind'],
      );

      // The two CHECK vocabularies, verbatim (the store validates too; the table is the wall).
      assert.match(ddl, /CHECK \(kind IN \('spawn','drive'\)\)/);
      assert.match(ddl, /CHECK \(via IN \('ws_create','ws_input','lane_create','queue_send','session_ask'\)\)/);
      assert.match(SESSION_LINKS_DDL, /CREATE TABLE IF NOT EXISTS session_links/);
      assert.match(SESSION_LINKS_DDL, /CREATE INDEX IF NOT EXISTS idx_session_links_target ON session_links\(target_ctm_session_id\)/);
      assert.ok(indexes.includes('idx_session_links_target'), 'idx_session_links_target exists');

      // The table-level enforcement is real: a bad kind/via is refused by SQLite itself.
      assert.throws(() => db.prepare(
        "INSERT INTO session_links (caller_ctm_session_id, target_ctm_session_id, kind, via, first_at, last_at) VALUES ('a','b','nope','ws_input','t','t')",
      ).run(), /CHECK constraint failed/);

      // The getDb seam is required, and a failure to resolve is an error, never a silent no-op.
      assert.throws(() => ensureSessionLinksSchema({}), TypeError);
      assert.throws(() => ensureSessionLinksSchema(), TypeError);
    } finally {
      db.close();
    }
  });

  it('is registered in the boot ensures catalog and classified in the flip-aware table map', () => {
    // The ladder is FROZEN at v64; v98 reaches a real box only through _bootEnsuresCatalog().
    const catalog = fs.readFileSync(path.join(CTM_ROOT, 'db', 'parts', '05-migrate-to.js'), 'utf8');
    assert.match(catalog, /label: 'session-links'/);
    assert.match(catalog, /v98-session-links'\)\.ensureSessionLinksSchema\(\{ getDb: \(\) => writeLock\.dbFor\('session_links'\) \}\)/);
    // A new table must be classified or writeLock.dbFor() fails loud on a real box.
    const domains = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'db-domain-tables.js'), 'utf8');
    assert.match(domains, /^\s*session_links: 'core',$/m);
    // ...and the schema-source list must name the file that owns its CREATE TABLE.
    const sources = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'db-schema-source-files.js'), 'utf8');
    assert.match(sources, /'lib\/migrations\/v98-session-links\.js'/);
  });
  // The other half opens the production db ladder on a cloned store; it lives in
  // tests-integration/session-links-attribution.test.js, because a literal `require('../db')` from a
  // unit-tier file is the tier-placement lint's `requires-heavy-module` signal.
});

describe('recordSessionLink upserts on (caller, target, kind)', () => {
  it('inserts once, then bumps count and last_at and returns inserted:false', () => {
    const db = memoryDb();
    try {
      const first = recordSessionLink(db, {
        callerSessionId: 'caller-1', targetSessionId: 'target-1', kind: 'spawn', via: 'ws_create',
        machineId: 'machine-1', attribution: 'proc', now: '2026-12-02T00:00:00.000Z',
      });
      assert.equal(first.inserted, true);
      assert.equal(first.row.count, 1);
      assert.equal(first.row.first_at, '2026-12-02T00:00:00.000Z');
      assert.equal(first.row.last_at, '2026-12-02T00:00:00.000Z');
      assert.equal(first.row.machine_id, 'machine-1');
      assert.equal(first.row.attribution, 'proc');

      const second = recordSessionLink(db, {
        callerSessionId: 'caller-1', targetSessionId: 'target-1', kind: 'spawn', via: 'ws_create',
        machineId: 'machine-1', attribution: 'proc', now: '2026-12-02T00:00:05.000Z',
      });
      assert.equal(second.inserted, false, 'a second call is a bump, not an insert');
      assert.equal(second.row.count, 2);
      assert.equal(second.row.first_at, '2026-12-02T00:00:00.000Z', 'first_at is never rewritten');
      assert.equal(second.row.last_at, '2026-12-02T00:00:05.000Z', 'last_at is bumped');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_links').get().n, 1, 'one row per key');

      // `kind` is part of the key: the same pair driven is a SECOND row.
      const driven = recordSessionLink(db, {
        callerSessionId: 'caller-1', targetSessionId: 'target-1', kind: 'drive', via: 'ws_input',
        now: '2026-12-02T00:00:06.000Z',
      });
      assert.equal(driven.inserted, true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_links').get().n, 2);

      // An unattributed caller is '' by default (the column is NOT NULL, so '' is the empty word).
      const unattributed = recordSessionLink(db, { targetSessionId: 'target-9', kind: 'spawn', via: 'ws_create' });
      assert.equal(unattributed.row.caller_ctm_session_id, '');
      assert.equal(unattributed.row.attribution, '');

      // Validation: the store is a wall of its own, and it never writes on a bad call.
      assert.throws(() => recordSessionLink(db, { targetSessionId: 't', kind: 'nope', via: 'ws_create' }), TypeError);
      assert.throws(() => recordSessionLink(db, { targetSessionId: 't', kind: 'spawn', via: 'nope' }), TypeError);
      assert.throws(() => recordSessionLink(db, { kind: 'spawn', via: 'ws_create' }), TypeError);
      assert.throws(() => recordSessionLink(null, { targetSessionId: 't', kind: 'spawn', via: 'ws_create' }), TypeError);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_links').get().n, 3);
    } finally {
      db.close();
    }
  });

  it('requires an injected dbModule — an absent seam THROWS rather than falling back to a require', async () => {
    const db = memoryDb();
    try {
      // No `require('../db')` fallback exists (the lib/api/lane-probe.js precedent): tools/test-impact-graph.js
      // counts EVERY static require call site in a file, nested or not, and that fallback was a hub edge.
      assert.throws(
        () => recordSessionLinkRouted({ targetSessionId: 't-1', kind: 'spawn', via: 'ws_create' }),
        (error) => error instanceof TypeError && /requires an injected dbModule/.test(error.message),
      );
      assert.throws(
        () => recordSessionLinkRouted({ targetSessionId: 't-1', kind: 'spawn', via: 'ws_create' }, { label: 'recordTestLink' }),
        TypeError,
      );

      // ...and the INJECTED module is the one the row goes through.
      const enqueued = [];
      const dbModule = {
        enqueueOwnerWrite: (label, fn) => { enqueued.push(label); return Promise.resolve().then(() => fn(db)); },
      };
      const result = await recordSessionLinkRouted(
        { callerSessionId: 'c-1', targetSessionId: 't-1', kind: 'spawn', via: 'ws_create', now: '2026-12-02T00:00:00.000Z' },
        { dbModule, label: 'recordTestLink' },
      );
      assert.equal(result.inserted, true);
      assert.deepEqual(enqueued, ['recordTestLink']);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_links').get().n, 1);
    } finally {
      db.close();
    }
  });

  it('reports a listener fault instead of throwing it into the recorder', () => {
    const db = memoryDb();
    const original = getOnLinkRecorded();
    try {
      setOnLinkRecorded(() => { throw new Error('listener boom'); });
      assert.equal(typeof getOnLinkRecorded(), 'function');
      const result = recordSessionLink(db, { targetSessionId: 't-1', kind: 'spawn', via: 'ws_create' });
      assert.equal(result.inserted, true, 'a throwing listener never fails the write');
      setOnLinkRecorded(async () => { throw new Error('async listener boom'); });
      const second = recordSessionLink(db, { targetSessionId: 't-2', kind: 'spawn', via: 'ws_create' });
      assert.equal(second.inserted, true, 'a rejecting listener never fails the write either');
    } finally {
      setOnLinkRecorded(original);
      db.close();
    }
    assert.equal(getOnLinkRecorded(), original, 'the seam is restored for other tests');
  });
});

describe('GET /api/sessions/:id/links returns links where the session is caller OR target', () => {
  it('answers both sides of the ledger, newest first, and never the whole table', () => {
    const db = memoryDb();
    try {
      recordSessionLink(db, { callerSessionId: 'me', targetSessionId: 'child-1', kind: 'spawn', via: 'ws_create', now: '2026-12-02T00:00:01.000Z' });
      recordSessionLink(db, { callerSessionId: 'me', targetSessionId: 'child-2', kind: 'spawn', via: 'ws_create', now: '2026-12-02T00:00:02.000Z' });
      recordSessionLink(db, { callerSessionId: 'agent-9', targetSessionId: 'me', kind: 'drive', via: 'ws_input', now: '2026-12-02T00:00:03.000Z' });
      recordSessionLink(db, { callerSessionId: 'other-1', targetSessionId: 'other-2', kind: 'spawn', via: 'ws_create', now: '2026-12-02T00:00:04.000Z' });

      // The store read: caller OR target, newest first, and nothing unrelated.
      const rows = readSessionLinks(db, 'me');
      assert.deepEqual(rows.map((r) => `${r.caller_ctm_session_id}->${r.target_ctm_session_id}:${r.kind}`),
        ['agent-9->me:drive', 'me->child-2:spawn', 'me->child-1:spawn']);
      assert.deepEqual(readSessionLinks(db, ''), [], 'an empty id reads nothing, never the whole table');
      assert.equal(readSessionLinks(db, 'me', { limit: 1 }).length, 1);
      assert.equal(DEFAULT_LIMIT, 50);

      // The route, driven through its REAL handler with an injected handle.
      sessionLinksRoute.configure({ dbModule: { dbFor: () => db }, sendJsonResponse: (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return true; } });
      const res = fakeRes();
      sessionLinksRoute.handleSessionLinks({}, res, 'me');
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(Array.isArray(body.links));
      assert.deepEqual(body.links.map((r) => r.target_ctm_session_id), ['me', 'child-2', 'child-1']);
      assert.equal(body.links.length, 3, 'the unrelated pair is not in the answer');

      // The route is registered under the one path the auth row spells.
      assert.equal(sessionLinksRoute.ROUTE_RE.source, '^\\/api\\/sessions\\/([^/]+)\\/links$');
      assert.ok(sessionLinksRoute.ROUTE_RE.test('/api/sessions/abc/links'));
      assert.ok(!sessionLinksRoute.ROUTE_RE.test('/api/sessions/abc/links/extra'));

      // An empty id is a typed 400; a missing handle is a typed 503 — never an empty-list lie.
      const bad = fakeRes();
      sessionLinksRoute.handleSessionLinks({}, bad, '');
      assert.equal(bad.statusCode, 400);
      sessionLinksRoute.configure({});
      const unavailable = fakeRes();
      sessionLinksRoute.handleSessionLinks({}, unavailable, 'me');
      assert.equal(unavailable.statusCode, 503);
      assert.equal(unavailable.json().error, 'session_links_unavailable');

      // ...and the two FAILURE paths of the calls the handler makes: an unclassifiable handle read
      // (`dbFor` throws — the flip-aware resolver's own failure mode) is the same typed 503, and a
      // statement fault behind a good handle is a 500, never a silent empty list.
      sessionLinksRoute.configure({ dbModule: { dbFor: () => { throw new Error('unknown table session_links'); } } });
      const unclassified = fakeRes();
      sessionLinksRoute.handleSessionLinks({}, unclassified, 'me');
      assert.equal(unclassified.statusCode, 503);
      sessionLinksRoute.configure({
        dbModule: { dbFor: () => ({ prepare: () => { throw new Error('database is locked'); } }) },
        sendJsonResponse: (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); return true; },
      });
      const broken = fakeRes();
      sessionLinksRoute.handleSessionLinks({}, broken, 'me');
      assert.equal(broken.statusCode, 500);
      assert.equal(broken.json().error, 'session_links_read_failed');
    } finally {
      sessionLinksRoute.configure({});
      db.close();
    }
  });
});

// ================================================================================================
// Raw loopback socket attribution (the process-tree cases live in
// tests-integration/session-links-attribution.test.js; the seams the resolver reads are unit-driven here)
// ================================================================================================

describe('a browser socket (Origin present) is never resolved', () => {
  it('makes ZERO resolver calls and still answers (cached), for the browser and the non-loopback door', async () => {
    let calls = 0;
    const resolvePid = async () => { calls += 1; return { pid: 4242, method: 'proc', ms: 1 }; };

    const browser = loopbackWs({ origin: 'http://localhost:3456' });
    const first = await peerProcess.attributeWs(browser, browser._ctmRequest, { resolvePid });
    const second = await peerProcess.attributeWs(browser, browser._ctmRequest, { resolvePid });
    assert.equal(calls, 0, 'an Origin-bearing upgrade is never probed');
    assert.equal(first.callerSessionId, null);
    assert.equal(first.method, 'none');
    assert.equal(second.method, 'none');

    const remote = { auth: { source: 'public' }, _ctmRequest: { headers: {}, socket: {} } };
    await peerProcess.attributeWs(remote, remote._ctmRequest, { resolvePid });
    assert.equal(calls, 0, 'a non-loopback door is never probed');

    // And the write path writes nothing at all for either socket.
    const written = [];
    for (const ws of [browser, remote]) {
      const link = await peerProcess.recordLinkForSocket({
        ws, targetSessionId: 'target-1', kind: 'spawn', via: 'ws_create', resolvePid,
        record: async (row) => { written.push(row); return { inserted: true, row }; },
      });
      assert.equal(link, null);
    }
    assert.equal(written.length, 0);
    assert.equal(calls, 0);
  });
});

describe('resolution runs at most once per socket', () => {
  it('caches the answer and the in-flight promise, even when frames race', async () => {
    let calls = 0;
    const resolvePid = async () => { calls += 1; return { pid: 4242, method: 'proc', ms: 1 }; };
    const ws = loopbackWs();
    const map = async () => new Map([[4242, 'caller-sess']]);

    const [a, b] = await Promise.all([
      peerProcess.attributeWs(ws, ws._ctmRequest, { resolvePid, getSessionPidMap: map }),
      peerProcess.attributeWs(ws, ws._ctmRequest, { resolvePid, getSessionPidMap: map }),
    ]);
    const c = await peerProcess.attributeWs(ws, ws._ctmRequest, { resolvePid, getSessionPidMap: map });
    assert.equal(calls, 1, 'one resolution for three calls');
    assert.equal(a.callerSessionId, 'caller-sess');
    assert.equal(a, b, 'a racing frame joins the cached answer object');
    assert.equal(a, c);
    assert.equal(ws._callerAttribution, a);
  });
});

describe('the darwin branch runs through packages/shared/platform/proc-info.js', () => {
  // An execFile-shape launcher: records every launch, answers per program name (string = stdout, Error =
  // launch failure). Mirrors node's callback contract, which runFromLaunch adapts to proc-info's `run`.
  function fakeLaunch(byProgram) {
    const calls = [];
    const launch = (file, args, options, cb) => {
      calls.push({ file, args, options });
      const answer = byProgram[file];
      if (answer === undefined) { cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', ''); return; }
      if (answer instanceof Error) { cb(answer, '', ''); return; }
      cb(null, answer, '');
    };
    launch.calls = calls;
    return launch;
  }

  it('names the client pid from the socket table (method socket-table) and excludes this process', async () => {
    const launch = fakeLaunch({ lsof: `p${process.pid}\np4242\n` });
    const resolved = await peerProcess.resolveLoopbackPeerPid(
      { remotePort: 55086, localPort: 4706 }, { platform: 'darwin', launch },
    );
    assert.deepEqual({ ...resolved, ms: 0 }, { pid: 4242, method: 'socket-table', ms: 0 });
    assert.equal(launch.calls.length, 1);
    assert.equal(launch.calls[0].file, 'lsof');
    assert.deepEqual(launch.calls[0].args, ['-nP', '-iTCP@127.0.0.1:55086', '-sTCP:ESTABLISHED', '-Fp']);
  });

  it('degrades to {pid:null, method:none} when the socket-table probe fails', async () => {
    const launch = fakeLaunch({ lsof: new Error('lsof: command not found') });
    const resolved = await peerProcess.resolveLoopbackPeerPid(
      { remotePort: 55086, localPort: 4706 }, { platform: 'darwin', launch },
    );
    assert.deepEqual({ ...resolved, ms: 0 }, { pid: null, method: 'none', ms: 0 });
  });

  it('answers none when the socket table names only this process', async () => {
    const launch = fakeLaunch({ lsof: `p${process.pid}\n` });
    const resolved = await peerProcess.resolveLoopbackPeerPid(
      { remotePort: 1, localPort: 2 }, { platform: 'darwin', launch },
    );
    assert.equal(resolved.pid, null);
    assert.equal(resolved.method, 'none');
  });

  it('walks a darwin ppid chain through ps -o ppid= and names the session ancestor', async () => {
    const launch = fakeLaunch({ ps: '400\n' });
    const ancestor = await peerProcess.nearestSessionAncestor(500, new Map([[400, 'sess-x']]), { platform: 'darwin', launch });
    assert.deepEqual(ancestor, { pid: 400, sessionId: 'sess-x' });
    assert.equal(launch.calls.length, 1);
    assert.equal(launch.calls[0].file, 'ps');
    assert.deepEqual(launch.calls[0].args, ['-o', 'ppid=', '-p', '500']);
  });

  it('ends the darwin walk at {pid:null} when the process probe fails', async () => {
    const launch = fakeLaunch({ ps: new Error('ps failed') });
    const ancestor = await peerProcess.nearestSessionAncestor(500, new Map([[400, 'sess-x']]), { platform: 'darwin', launch });
    assert.equal(ancestor, null);
  });
});

describe('meta-test — 200 frames from one attributed socket', () => {
  it('resolves once and leaves ONE ledger row with count 200', async () => {
    const db = memoryDb();
    try {
      let resolutions = 0;
      const ws = loopbackWs();
      const resolvePid = async () => { resolutions += 1; return { pid: 4242, method: 'proc', ms: 1 }; };
      const getSessionPidMap = async () => new Map([[4242, 'caller-sess']]);

      for (let i = 0; i < 200; i += 1) {
        const link = await peerProcess.recordLinkForSocket({
          ws, targetSessionId: 'target-1', kind: 'drive', via: 'ws_input',
          record: (row) => recordSessionLink(db, row),
          resolvePid, getSessionPidMap, machineId: 'machine-1',
        });
        assert.equal(link.row.caller_ctm_session_id, 'caller-sess');
      }

      assert.equal(resolutions, 1, 'one resolution for 200 frames');
      const rows = db.prepare('SELECT * FROM session_links').all();
      assert.equal(rows.length, 1, 'one row, not 200');
      assert.equal(rows[0].count, 200);
      assert.ok(rows[0].last_at >= rows[0].first_at, 'first_at is never moved forward by a bump');
      assert.equal(rows[0].attribution, 'proc');
      assert.equal(rows[0].machine_id, 'machine-1');
    } finally {
      db.close();
    }
  });
});

// ================================================================================================
// The raw-input gate
// ================================================================================================
//
// The gate lives in lib/ws/input.js's 'input' arrow. These cases drive the REAL handler through the
// REAL router (dispatchWs), with three seams stubbed: the program store (an in-memory DB carrying only
// the v64 program tables the lane read touches), CTM's submission blocker (read from the
// remote-sessions deps table exactly as lib/api/remote-sessions/parts/01-functions.js reads it), and
// the owner-presence runtime (so "was presence noted?" is observable). No port is bound on 3456/3457
// and no CTM instance is started.

const WS_INPUT = require('../lib/ws/input');
const { dispatchWs, listRegisteredWsTypes } = require('../lib/ws-router');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const remoteSessionsState = require('../lib/api/remote-sessions/state');

const GATE_CALLER = 'sess-caller';
const GATE_TARGET = 'sess-target';
const GATE_OTHER_EM = 'sess-other-em';
const GATE_AT = '2026-12-02T00:00:00.000Z';
// Verbatim — the ONE refusal frame.
const USE_LANE_DOORS_MESSAGE = 'This session is a lane of your program. Send work with memda_program_lane_message, keys with memda_program_lane_key, approvals with memda_program_lane_approval. Raw WebSocket input to a lane is refused.';

/** The v64 program tables: one program whose EM is the caller, and (optionally) an OTHER EM's program. */
function gateDb({ lane, otherLane } = {}) {
  const db = new Database(':memory:');
  db.exec(PROGRAM_STORE_DDL);
  const addProgram = db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)');
  addProgram.run('prg_self', 'prg-self', 'Self', GATE_CALLER, '{}', 'active', GATE_AT, GATE_AT);
  addProgram.run('prg_other', 'prg-other', 'Other', GATE_OTHER_EM, '{}', 'active', GATE_AT, GATE_AT);
  const addMember = db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)');
  addMember.run(GATE_CALLER, 'prg_self', 'em', null, GATE_AT);
  if (lane) addMember.run(lane, 'prg_self', 'tl', 'lane_self', GATE_AT);
  if (otherLane) addMember.run(otherLane, 'prg_other', 'tl', 'lane_other', GATE_AT);
  return db;
}

// The one stable fake db module: `_programRead()` caches the module OBJECT after its first call, so a
// per-test db is reached through this indirection rather than a fresh require cache entry.
let _gateDb = null;
const GATE_DB_MODULE = { dbFor: () => _gateDb };
const GATE_DB_PATH = require.resolve('../db');
let _savedDbCache = null;

// The presence spy: `_presence()` caches the runtime after its first call, so the spy is installed in
// the describe's `before()` — before any later frame — and proves the attributed path never notes it.
const GATE_PRESENCE_CALLS = [];
const GATE_PRESENCE_PATH = require.resolve('../lib/owner-presence-runtime');
let _savedPresenceCache = null;

const GATE_DBS = [];

function gateRig({ lane, otherLane, blocker } = {}) {
  const db = gateDb({ lane, otherLane });
  GATE_DBS.push(db);
  _gateDb = db;
  const savedDeps = remoteSessionsState._deps;
  remoteSessionsState._deps = blocker ? { _remoteTerminalSubmissionBlocker: blocker } : {};
  const frames = [];
  const writes = [];
  WS_INPUT.configure({ handleInput: (_ws, msg) => { writes.push(String(msg.data)); return { ok: true, id: msg.id }; } });
  const ws = loopbackWs();
  ws.readyState = 1;
  // Pre-seed the cached attribution the real path would have resolved: no /proc walk, no real resolver.
  ws._callerAttribution = { callerSessionId: GATE_CALLER, method: 'proc', ms: 1 };
  const ctx = { ws, send: (body) => frames.push(JSON.parse(body)), getSession: () => ({ type: 'claude' }) };
  return {
    db, frames, writes, ctx, ws,
    restore() { remoteSessionsState._deps = savedDeps; },
  };
}

describe('attributed agent input to another session is gated', () => {
  before(() => {
    _savedDbCache = require.cache[GATE_DB_PATH];
    require.cache[GATE_DB_PATH] = { id: GATE_DB_PATH, filename: GATE_DB_PATH, loaded: true, exports: GATE_DB_MODULE };
    _savedPresenceCache = require.cache[GATE_PRESENCE_PATH];
    require.cache[GATE_PRESENCE_PATH] = {
      id: GATE_PRESENCE_PATH, filename: GATE_PRESENCE_PATH, loaded: true,
      exports: { noteSocketInput: (ws) => { GATE_PRESENCE_CALLS.push(ws); } },
    };
    if (!listRegisteredWsTypes().some((entry) => entry.type === 'input')) WS_INPUT.register();
  });

  after(() => {
    if (_savedDbCache) require.cache[GATE_DB_PATH] = _savedDbCache; else delete require.cache[GATE_DB_PATH];
    if (_savedPresenceCache) require.cache[GATE_PRESENCE_PATH] = _savedPresenceCache; else delete require.cache[GATE_PRESENCE_PATH];
    WS_INPUT.configure({ handleInput: () => {} });
    for (const db of GATE_DBS.splice(0)) { try { db.close(); } catch { /* expected: already closed */ } }
    _gateDb = null;
  });

  it('attributed input to an adopted lane is refused use_lane_doors with zero PTY writes', async () => {
    GATE_PRESENCE_CALLS.length = 0;
    const r = gateRig({ lane: GATE_TARGET });
    try {
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'esc' });
      assert.equal(r.writes.length, 0, 'the lane received no PTY write');
      assert.deepEqual(r.frames, [{
        type: 'error', id: GATE_TARGET, code: 'use_lane_doors', message: USE_LANE_DOORS_MESSAGE, ticket_id: 'lane_self',
      }]);
      assert.equal(GATE_PRESENCE_CALLS.length, 0, 'an agent script never notes owner presence');
    } finally {
      r.restore();
    }
  });

  it('a lane of ANOTHER program is NOT refused by the lane rule — the blocker decides', async () => {
    const seen = [];
    const r = gateRig({ otherLane: GATE_TARGET, blocker: (sessionId, session, now, options) => { seen.push({ sessionId, options }); return null; } });
    try {
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'x' });
      assert.equal(seen.length, 1, 'the blocker ran for a lane of another EM\'s program');
      assert.equal(seen[0].sessionId, GATE_TARGET);
      assert.deepEqual(seen[0].options, { text: 'x' }, 'the blocker is handed the frame text');
      assert.deepEqual(r.frames, [], 'nothing is refused');
      assert.deepEqual(r.writes, ['x'], 'the frame is delivered unchanged');
    } finally {
      r.restore();
    }
  });

  it('a dialog/readiness blocker refuses with its own code and zero PTY writes', async () => {
    const r = gateRig({
      blocker: () => ({
        ok: false, error: 'session_waiting_for_approval',
        message: 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
      }),
    });
    try {
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'x' });
      assert.equal(r.writes.length, 0, 'a blocked target receives no PTY write');
      assert.equal(r.frames.length, 1);
      assert.equal(r.frames[0].type, 'error');
      assert.equal(r.frames[0].id, GATE_TARGET);
      assert.equal(r.frames[0].code, 'session_waiting_for_approval');
      assert.match(r.frames[0].message, /waiting for an approval or choice/);
    } finally {
      r.restore();
    }
  });

  it('ordering: the FIRST frame goes through the blocker, and the promotion it triggers makes the NEXT frame a lane refusal', async () => {
    const seen = [];
    const r = gateRig({ blocker: (sessionId) => { seen.push(sessionId); return null; } }); // GATE_TARGET is not a lane yet
    try {
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'first' });
      assert.deepEqual(seen, [GATE_TARGET], 'the first frame ran the blocker');
      assert.deepEqual(r.writes, ['first'], '...and was delivered');
      assert.deepEqual(r.frames, [], 'with no refusal');
      // The promotion lands between frames: GATE_TARGET becomes a 'tl' of the caller's program.
      r.db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
        .run(GATE_TARGET, 'prg_self', 'tl', 'lane_self', GATE_AT);
      seen.length = 0;
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'second' });
      assert.deepEqual(seen, [], 'the later frame never reaches the blocker');
      assert.equal(r.writes.length, 1, 'and writes nothing more');
      assert.equal(r.frames[0].code, 'use_lane_doors');
      assert.equal(r.frames[0].ticket_id, 'lane_self');
    } finally {
      r.restore();
    }
  });

  it('owner/ticket/browser/non-loopback sockets keep today\'s path — every byte written once, no frame', async () => {
    GATE_PRESENCE_CALLS.length = 0;
    const w = gateRig(); // a world the unowned sockets never read
    try {
      const writes = [];
      WS_INPUT.configure({ handleInput: (_ws, msg) => { writes.push(String(msg.data)); return { ok: true }; } });
      const unowned = [
        { auth: { source: 'microsoft-owner-session' }, _ctmRequest: { headers: {} } }, // owner cookie
        loopbackWs({ origin: 'http://localhost:3456' }), // browser: an Origin ⇒ not attributable
        { auth: { source: 'public' }, _ctmRequest: { headers: {} } }, // ticket/phone/other door
      ];
      for (let i = 0; i < unowned.length; i += 1) {
        const ctx = { ws: unowned[i], send: () => assert.fail('an unowned socket is never answered'), getSession: () => ({ type: 'claude' }) };
        await dispatchWs(ctx, { type: 'input', id: GATE_TARGET, data: `k${i}` });
      }
      assert.deepEqual(writes, ['k0', 'k1', 'k2'], 'same bytes, same order, one write each');
      assert.equal(GATE_PRESENCE_CALLS.length, 3, 'an owner/browser/non-loopback keystroke still notes presence');
    } finally {
      w.restore();
    }
  });

  it('attributed input to the caller\'s OWN session is delivered, with no presence note', async () => {
    GATE_PRESENCE_CALLS.length = 0;
    const r = gateRig(); // GATE_TARGET is not a member: S === T is the only reason nothing is refused
    try {
      r.ws._callerAttribution = { callerSessionId: GATE_TARGET, method: 'proc', ms: 1 };
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'self' });
      assert.deepEqual(r.writes, ['self'], 'the write is unchanged');
      assert.deepEqual(r.frames, [], 'no refusal');
      assert.equal(GATE_PRESENCE_CALLS.length, 0, 'an agent socket never notes owner presence');
    } finally {
      r.restore();
    }
  });

  it('an unattributed caller on an attributable socket is delivered, and its frame is still gated', async () => {
    const r = gateRig({ lane: GATE_TARGET, blocker: () => { throw new Error('the blocker must not run for an anonymous caller'); } });
    try {
      r.ws._callerAttribution = { callerSessionId: null, method: 'none', ms: 1 };
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'anon' });
      assert.deepEqual(r.writes, ['anon'], 'no caller named ⇒ today\'s delivery — even for a lane');
      assert.deepEqual(r.frames, []);
      assert.equal(GATE_PRESENCE_CALLS.length, 0, 'an origin-less loopback socket is never the owner door');
    } finally {
      r.restore();
    }
  });

  it('failure paths: a throwing blocker and an unreadable program store both degrade to delivery', async () => {
    GATE_PRESENCE_CALLS.length = 0;
    const throwing = gateRig({ blocker: () => { throw new Error('blocker boom'); } });
    try {
      await dispatchWs(throwing.ctx, { type: 'input', id: GATE_TARGET, data: 'b' });
      assert.deepEqual(throwing.writes, ['b'], 'a blocker fault never refuses the keystroke');
      assert.deepEqual(throwing.frames, []);
    } finally {
      throwing.restore();
    }

    const unreadable = gateRig();
    try {
      _gateDb = { prepare: () => { throw new Error('no such table: program_members'); } };
      await dispatchWs(unreadable.ctx, { type: 'input', id: GATE_TARGET, data: 'u' });
      assert.deepEqual(unreadable.writes, ['u'], 'an unreadable store never invents a refusal');
      assert.deepEqual(unreadable.frames, []);
    } finally {
      _gateDb = unreadable.db;
      unreadable.restore();
    }
  });

  it('a refusal on a closed socket writes no frame, and still no PTY write', async () => {
    const r = gateRig({ lane: GATE_TARGET });
    try {
      r.ws.readyState = 3;
      await dispatchWs(r.ctx, { type: 'input', id: GATE_TARGET, data: 'x' });
      assert.deepEqual(r.frames, [], 'a closed socket is answered with nothing');
      assert.equal(r.writes.length, 0, 'and the lane is still not written');
    } finally {
      r.restore();
    }
  });
});

describe('the onLinkRecorded listener payload is camelCase, translated by the store', () => {
  // The store used to hand listeners the raw `SELECT *` row (`caller_ctm_session_id`, …) while the
  // reader keyed on `callerSessionId`, so every promotion came back `unattributed`. This pins the ONE
  // shape the seam speaks, straight out of a REAL recordSessionLink call — no hand-built fixture.
  it('hands the listener exactly the documented camelCase keys, never the raw sqlite row', () => {
    const db = memoryDb();
    const original = getOnLinkRecorded();
    const seen = [];
    try {
      setOnLinkRecorded((link) => { seen.push(link); });
      const result = recordSessionLink(db, {
        callerSessionId: 'caller-A', targetSessionId: 'target-B', kind: 'spawn', via: 'ws_create',
        machineId: 'machine-1', attribution: 'proc', now: '2026-12-02T01:00:00.000Z',
      });
      assert.equal(result.inserted, true);
      assert.equal(seen.length, 1, 'the listener fired once for the real call');
      const link = seen[0];
      assert.deepEqual(Object.keys(link).sort(), [
        'attribution', 'callerSessionId', 'count', 'firstAt', 'inserted', 'kind', 'lastAt', 'machineId', 'targetSessionId', 'via',
      ].sort(), 'the payload has exactly the documented camelCase key set');
      assert.equal(link.callerSessionId, 'caller-A');
      assert.equal(link.targetSessionId, 'target-B');
      assert.equal(link.kind, 'spawn');
      assert.equal(link.via, 'ws_create');
      assert.equal(link.machineId, 'machine-1');
      assert.equal(link.attribution, 'proc');
      assert.equal(link.count, 1);
      assert.equal(link.inserted, true);
      assert.equal(link.firstAt, '2026-12-02T01:00:00.000Z');
      assert.equal(link.lastAt, '2026-12-02T01:00:00.000Z');
      // The snake_case column names must NOT leak through: lib/program/session-promotion.js reads only
      // camelCase, so a leaked snake_case row is a silent "unattributed" promotion, not a loud error.
      assert.equal(link.caller_ctm_session_id, undefined, 'no snake_case caller key');
      assert.equal(link.target_ctm_session_id, undefined, 'no snake_case target key');

      // A bump notifies too, with inserted:false and the bumped count — the payload tracks the row.
      recordSessionLink(db, {
        callerSessionId: 'caller-A', targetSessionId: 'target-B', kind: 'spawn', via: 'ws_create', now: '2026-12-02T01:00:09.000Z',
      });
      assert.equal(seen.length, 2);
      assert.equal(seen[1].inserted, false);
      assert.equal(seen[1].count, 2);
      assert.equal(seen[1].firstAt, '2026-12-02T01:00:00.000Z');
      assert.equal(seen[1].lastAt, '2026-12-02T01:00:09.000Z');
    } finally {
      setOnLinkRecorded(original);
      db.close();
    }
  });
});

describe('defaultSessionPidMap reads the real server-state module', () => {
  // Every other call site injects getSessionPidMap, so a wrong require path in the default
  // stayed invisible: the real run attributed nothing. This pins the default itself.
  it('maps each live session pid from server-state.listSessions()', () => {
    const resolved = require.resolve('../server-state');
    const prior = require.cache[resolved];
    require.cache[resolved] = {
      id: resolved, filename: resolved, loaded: true,
      exports: { listSessions: () => [{ id: 'lane-a', ptyProcess: { pid: 4242 } }, { id: 'lane-b', pid: 4343 }] },
    };
    try {
      const map = peerProcess.defaultSessionPidMap();
      assert.equal(map.get(4242), 'lane-a', 'the PTY pid of a live session is mapped');
      assert.equal(map.get(4343), 'lane-b', 'a bare pid is mapped too');
    } finally {
      if (prior) require.cache[resolved] = prior; else delete require.cache[resolved];
    }
  });

  it('drops a pid shared by several sessions as ambiguous — it never names an arbitrary one', () => {
    const resolved = require.resolve('../server-state');
    const prior = require.cache[resolved];
    // Under the shared session-host POOL every pooled session reports the SAME `hostPid`
    // (lib/session-host-adapters.js#_poolPid) while each keeps its own provider pid. Mapping the shared
    // pid to whichever session happened to be listed first would attribute a pooled connection to a
    // stranger; the honest answer is "ambiguous".
    require.cache[resolved] = {
      id: resolved, filename: resolved, loaded: true,
      exports: {
        listSessions: () => [
          { id: 'lane-a', ptyProcess: { pid: 5001, hostPid: 9000 } },
          { id: 'lane-b', ptyProcess: { pid: 5002, hostPid: 9000 } },
        ],
      },
    };
    try {
      const map = peerProcess.defaultSessionPidMap();
      assert.equal(map.get(5001), 'lane-a', 'the per-session provider pid is mapped');
      assert.equal(map.get(5002), 'lane-b', 'and so is the other session\'s');
      assert.equal(map.has(9000), false, 'the shared pool pid is ambiguous: it maps to no session');
    } finally {
      if (prior) require.cache[resolved] = prior; else delete require.cache[resolved];
    }
  });
});
