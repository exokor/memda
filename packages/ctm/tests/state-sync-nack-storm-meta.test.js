'use strict';

// Two properties that AREN'T covered by tests/state-sync-nack-telemetry.test.js's per-call
// assertions: (1) the throttle actually bounds cardinality under a storm, not just across a
// handful of manually-sequenced calls; (2) the new row name really lands in db.js's protected
// retention lane (SESSION_DIAGNOSTIC_PROTECTED_SQL's `%-blocked` clause) rather than the
// unprotected pool that a beacon storm can evict in minutes. db.js is never `require`d directly
// in tests (it opens/migrates a real sqlite handle at module scope) -- this proves the SQL
// pattern against db.js's OWN source text instead, the same source-contract style
// tests/keyframe-nack-server-contract.test.js already uses for server.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const stateSync = require('../lib/ws/state-sync');

function makeDeps(overrides = {}) {
  return {
    recordSessionDiagnostic: () => {},
    FRAME_PROTOCOL_V2: 'v2',
    _stateSyncClientLedger: { noteSubscription: () => {} },
    _noteTypingInteraction: () => {},
    headlessWorker: { postMessage: () => {} },
    _reportWorkerIpc: () => {},
    admitV2ContentRecovery: () => true,
    markV2ContentRecoveryConsumed: () => {},
    _requestKeyframeGrant: () => {},
    _pushSecondarySnapshots: () => Promise.resolve(),
    _ackStallSeqFreezeState: new Map(),
    shouldClearHealStateOnPaintedReceipt: () => false,
    _ackStallHealState: new Map(),
    _attachmentReconcilers: {},
    geometry: { dimensions: () => ({ cols: 0, rows: 0 }) },
    frameReceiptResizeDecision: () => ({}),
    CTM_VISIBILITY_TRANSPORT_ENABLED: false,
    _resolveClientVisibility: () => 'visible',
    _subscribeStateSyncClient: () => {},
    _noteKeyframeReqDropped: () => {},
    _sendKeyframeNack: () => {},
    isV2ContentRecoveryConsumed: () => false,
    normalizeSnapshotScrollbackRows: (n) => n,
    sendTerminalSessionUnavailableSnapshot: () => {},
    isMemdaLikeSession: () => false,
    // main: handleNack now routes its fence
    // mutation through the shared _fenceClient wrapper.
    _fenceClient: () => {},
    ...overrides,
  };
}

test('storm: 10,000 identical NACKs over a simulated 60s window record <= 2 diagnostic rows', () => {
  const rows = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => {
      if (event === 'state-sync-nack-blocked') rows.push(details);
    },
  }));
  let now = 5_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const ctx = { ws: { clientId: 'storm-client', socketGeneration: 1 }, getSession: () => null };
    const msg = { id: 'storm-session', disposition: 'rejected-apply-owner-unavailable', seq: 1 };
    const totalNacks = 10_000;
    const windowMs = 60_000;
    for (let i = 0; i < totalNacks; i += 1) {
      now = 5_000_000 + Math.floor((i / totalNacks) * windowMs);
      stateSync.handleNack(ctx, { ...msg, seq: i });
    }
    assert.ok(rows.length <= 2, `expected <= 2 rows, got ${rows.length}`);
    assert.ok(rows.length >= 1, 'expected at least the first NACK to be recorded');
  } finally {
    Date.now = realNow;
  }
});

// (a later review): the throttle used to key on the LAST disposition for the session, so
// `prior.disposition !== disposition` turned ALTERNATION into a total bypass -- a client flipping
// between two dispositions every 4 ms recorded EVERY NACK (measured 250 rows/s), the exact
// cardinality the throttle exists to bound. Each disposition now owns its own 60 s window.
test('storm: 1,000 NACKs ALTERNATING two dispositions at 4ms record <= 2 rows per disposition', () => {
  const rows = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => {
      if (event === 'state-sync-nack-blocked') rows.push(details);
    },
  }));
  let now = 9_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const ctx = { ws: { clientId: 'alt-client', socketGeneration: 1 }, getSession: () => null };
    const dispositions = ['rejected-apply-owner-unavailable', 'rejected-projection-recovery-started'];
    // 1000 NACKs at 4 ms apart == 4 s of wall clock, well inside the single 60 s window.
    for (let i = 0; i < 1_000; i += 1) {
      now = 9_000_000 + (i * 4);
      stateSync.handleNack(ctx, { id: 'alt-session', disposition: dispositions[i % 2], seq: i });
    }
    for (const disposition of dispositions) {
      const forDisposition = rows.filter((row) => row.disposition === disposition);
      assert.ok(
        forDisposition.length <= 2,
        `expected <= 2 rows for ${disposition}, got ${forDisposition.length}`,
      );
      assert.ok(forDisposition.length >= 1, `expected the first ${disposition} NACK to be recorded`);
    }
    assert.ok(rows.length <= 4, `expected <= 4 rows total, got ${rows.length}`);
  } finally {
    Date.now = realNow;
  }
});

// The per-disposition window must still ELAPSE -- a client stuck on one disposition for an
// hour keeps producing one row per window, so the throttle bounds rate, not lifetime evidence.
test('each disposition gets its own window, and that window still expires', () => {
  const rows = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => {
      if (event === 'state-sync-nack-blocked') rows.push(details);
    },
  }));
  let now = 3_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const ctx = { ws: { clientId: 'win-client', socketGeneration: 1 }, getSession: () => null };
    const nack = (disposition) => stateSync.handleNack(ctx, { id: 'win-session', disposition, seq: 1 });
    nack('a-disposition');
    nack('a-disposition');
    assert.equal(rows.length, 1, 'the second NACK in the same window is throttled');
    nack('b-disposition');
    assert.equal(rows.length, 2, 'a different disposition has its own, empty window');
    now += 60_001;
    nack('a-disposition');
    assert.equal(rows.length, 3, 'once the window elapses the disposition records again');
    assert.deepEqual(rows.map((row) => row.disposition), ['a-disposition', 'b-disposition', 'a-disposition']);
  } finally {
    Date.now = realNow;
  }
});

test('state-sync-nack-blocked matches db.js SESSION_DIAGNOSTIC_PROTECTED_SQL (%-blocked lane)', () => {
  const dbSrc = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  const start = dbSrc.indexOf('const SESSION_DIAGNOSTIC_PROTECTED_SQL');
  assert.ok(start >= 0, 'SESSION_DIAGNOSTIC_PROTECTED_SQL must still be defined in db.js');
  const end = dbSrc.indexOf(';', start);
  const sqlLiteral = dbSrc.slice(start, end + 1);

  // Convert the SQL `event LIKE 'pattern'` clauses inside the fragment into regexes and check
  // that at least one whose pattern ends in `-blocked` (the reserved lane this row is DESIGNED
  // to land in) actually matches our row name -- proving both that the clause still exists and
  // that our exact row name satisfies it.
  const likeClauses = [...sqlLiteral.matchAll(/event LIKE '([^']+)'/g)].map((m) => m[1]);
  assert.ok(likeClauses.length > 0, 'expected at least one LIKE clause in the protected SQL');
  const blockedClause = likeClauses.find((pattern) => pattern.endsWith('-blocked'));
  assert.equal(blockedClause, '%-blocked', 'the %-blocked clause must still be present verbatim');

  const asRegex = new RegExp(`^${blockedClause.replace(/%/g, '.*')}$`);
  assert.match('state-sync-nack-blocked', asRegex);
  // Sanity: a row name NOT ending in -blocked must not match, so this isn't vacuously true.
  assert.doesNotMatch('state-sync-nack-clear', asRegex);
});

// `state-sync-nack-blocked` lands in the `%-blocked` protected lane, but the
// two rows that say the episode ENDED ('state-sync-client-fault-cleared') or that the client was
// fenced ('state-sync-client-fenced') matched NO clause and sat in the unprotected pool -- so
// after ordinary render/telemetry churn the census read a healed episode as still stuck.
//
// This is a real eviction test, not a source pin: it rebuilds db.js's OWN retention statements
// (extracted from its source text, since requiring db.js opens/migrates a live sqlite handle at
// module scope) against an in-memory database, floods the unprotected pool well past the total
// cap, and asserts the two rows survive.
//
// The seam-beacon lane is a FOURTH statement;
// adds a FIFTH (trimReader) plus a sixth
// bind arg on trimUnprotected; a later change adds SIXTH and SEVENTH
// statements (trimLeadPolicyAge / trimLeadPolicyCount) — an AGE/per-event-bounded lane for
// lead-wake-decided / lead-policy-applied / stop-compact / stop-compact-skipped that trimUnprotected
// excludes from BOTH halves but deliberately does NOT subtract from its budget. The mirror below is
// built from the whole statement bodies -- not just the constants -- and
// drive it through ONE sweep helper, in db.js's own order. A hand-copied statement that
// silently drifts from db.js is exactly what this avoids.
function extractDbConstant(source, name) {
  const match = source.match(new RegExp(`const ${name} = (\\d+);`));
  assert.ok(match, `${name} must be defined in db.js`);
  return Number(match[1]);
}

function extractDbSqlFragment(source, name) {
  const marker = `const ${name} = \``;
  const start = source.indexOf(marker);
  assert.ok(start > 0, `${name} must be defined in db.js`);
  const bodyStart = start + marker.length;
  const end = source.indexOf('`;', bodyStart);
  assert.ok(end > bodyStart, `${name} template literal must be closed`);
  return source.slice(bodyStart, end);
}

// One `name: d.prepare(\`...\`)` body straight out of db.js, with its ${CONSTANT} references
// resolved from the same file.
function extractDbStatement(source, name, constants) {
  const marker = `${name}: d.prepare(\``;
  const start = source.indexOf(marker);
  assert.ok(start > 0, `${name} must be defined in db.js`);
  const bodyStart = start + marker.length;
  const end = source.indexOf('`)', bodyStart);
  assert.ok(end > bodyStart, `${name} template literal must be closed`);
  return source.slice(bodyStart, end).replace(/\$\{([A-Z_0-9]+)\}/g, (_, constant) => {
    assert.ok(constant in constants, `${name} references unknown db.js constant ${constant}`);
    return String(constants[constant]);
  });
}

function createSessionDiagnosticsTable(db) {
  db.exec(`CREATE TABLE session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );`);
}

// db.js's seven shipped trim statements and its own sweep order
// (_sweepSessionDiagnosticsRetention: protected, client-memory, seam, reader, lead-policy age,
// lead-policy per-event cap, unprotected).
function buildRetentionMirror(db) {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  const constants = {
    SESSION_DIAGNOSTIC_PROTECTED_SQL: extractDbSqlFragment(source, 'SESSION_DIAGNOSTIC_PROTECTED_SQL'),
    SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL: extractDbSqlFragment(source, 'SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL'),
    SESSION_DIAGNOSTIC_SEAM_SQL: extractDbSqlFragment(source, 'SESSION_DIAGNOSTIC_SEAM_SQL'),
    SESSION_DIAGNOSTIC_READER_SQL: extractDbSqlFragment(source, 'SESSION_DIAGNOSTIC_READER_SQL'),
    SESSION_DIAGNOSTIC_LEAD_POLICY_SQL: extractDbSqlFragment(source, 'SESSION_DIAGNOSTIC_LEAD_POLICY_SQL'),
    SESSION_DIAGNOSTIC_TOTAL_CAP: extractDbConstant(source, 'SESSION_DIAGNOSTIC_TOTAL_CAP'),
    SESSION_DIAGNOSTIC_PROTECTED_RESERVE: extractDbConstant(source, 'SESSION_DIAGNOSTIC_PROTECTED_RESERVE'),
    SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE: extractDbConstant(source, 'SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE'),
    SESSION_DIAGNOSTIC_SEAM_RESERVE: extractDbConstant(source, 'SESSION_DIAGNOSTIC_SEAM_RESERVE'),
    SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE: extractDbConstant(source, 'SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE'),
    SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE: extractDbConstant(source, 'SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE'),
  };
  const statements = {
    trimProtected: db.prepare(extractDbStatement(source, 'trimProtected', constants)),
    trimClientMemory: db.prepare(extractDbStatement(source, 'trimClientMemory', constants)),
    trimSeam: db.prepare(extractDbStatement(source, 'trimSeam', constants)),
    trimReader: db.prepare(extractDbStatement(source, 'trimReader', constants)),
    trimLeadPolicyAge: db.prepare(extractDbStatement(source, 'trimLeadPolicyAge', constants)),
    trimLeadPolicyCount: db.prepare(extractDbStatement(source, 'trimLeadPolicyCount', constants)),
    trimUnprotected: db.prepare(extractDbStatement(source, 'trimUnprotected', constants)),
  };
  return {
    source,
    constants,
    sweep(sessionId) {
      statements.trimProtected.run(sessionId, sessionId);
      statements.trimClientMemory.run(sessionId, sessionId);
      statements.trimSeam.run(sessionId, sessionId);
      statements.trimReader.run(sessionId);
      statements.trimLeadPolicyAge.run(sessionId);
      statements.trimLeadPolicyCount.run(sessionId);
      statements.trimUnprotected.run(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId);
    },
  };
}

test('the client-fault-cleared and client-fenced rows survive an unprotected-row flood', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    createSessionDiagnosticsTable(db);
    const mirror = buildRetentionMirror(db);
    const TOTAL_CAP = mirror.constants.SESSION_DIAGNOSTIC_TOTAL_CAP;
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?, ?)');
    const sweep = () => mirror.sweep('sess-f2');

    // The episode's evidence lands FIRST (oldest ids), so only the protected reserve can save it.
    insert.run('sess-f2', 'state-sync-client-fenced');
    insert.run('sess-f2', 'state-sync-client-fault-cleared');
    sweep();
    // ...then a churn storm of ordinary render telemetry, comfortably past the total cap.
    for (let i = 0; i < TOTAL_CAP + 200; i += 1) {
      insert.run('sess-f2', 'mirror-restored-pty-grid');
      if (i % 50 === 0) sweep();
    }
    sweep();

    const survivors = db.prepare('SELECT event FROM session_diagnostics WHERE session_id = ?')
      .all('sess-f2').map((row) => row.event);
    assert.ok(survivors.includes('state-sync-client-fenced'),
      'state-sync-client-fenced must survive an unprotected-row flood');
    assert.ok(survivors.includes('state-sync-client-fault-cleared'),
      'state-sync-client-fault-cleared must survive an unprotected-row flood');
    // Not vacuous: an unprotected row from the same era really was evicted.
    assert.ok(survivors.length <= TOTAL_CAP + 2, `expected the cap to bite, got ${survivors.length} rows`);
    assert.ok(survivors.filter((event) => event === 'mirror-restored-pty-grid').length < TOTAL_CAP + 200,
      'the unprotected pool must actually have been trimmed');
  } finally {
    db.close();
  }
});

// The reader-seam beacon rows are the
// acceptance evidence of the reader seam designs, and today they are "unprotected" -- measured
// only 29 survived and 10 of the 14 sessions holding them sit at the cap. They get their OWN
// fourth lane (64 newest rows) instead. 70 seam rows land FIRST (oldest ids), a small protected
// and client-memory population lands beside them, and then 600 rows of ordinary render telemetry
// churn the session: the newest 64 seam rows must survive, the total must stay under the 500-row
// cap, and neither neighbouring lane may be raided to pay for it.
test('seam beacons survive a render-telemetry flood via their own 64-row lane', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    createSessionDiagnosticsTable(db);
    const mirror = buildRetentionMirror(db);
    const SEAM_RESERVE = mirror.constants.SESSION_DIAGNOSTIC_SEAM_RESERVE;
    const TOTAL_CAP = mirror.constants.SESSION_DIAGNOSTIC_TOTAL_CAP;
    // The sweep really is the shipped seven-statement order with the sixth bind arg -- the SQL
    // above is extracted, but the CALL SITES are not, so pin their shape here.
    assert.match(mirror.source, /statements\.trimSeam\.run\(sessionId, sessionId\);/,
      'db.js must run trimSeam in its sweep');
    assert.match(mirror.source, /statements\.trimReader\.run\(sessionId\);/,
      'db.js must run trimReader in its sweep, before trimUnprotected');
    assert.match(mirror.source, /statements\.trimLeadPolicyAge\.run\(sessionId\);/,
      'db.js must run the lead-policy age lane in its sweep, before trimUnprotected');
    assert.match(mirror.source, /statements\.trimLeadPolicyCount\.run\(sessionId\);/,
      'db.js must run the lead-policy per-event cap in its sweep, before trimUnprotected');
    assert.match(mirror.source, /statements\.trimUnprotected\.run\(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId\);/,
      'trimUnprotected now takes six bind args (four count subqueries)');

    const sid = 'sess-ac0a';
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?, ?)');
    insert.run(sid, 'resume-attempt');
    insert.run(sid, 'resume-transition');
    insert.run(sid, 'client-memory');
    const seamIds = [];
    for (let i = 0; i < 70; i += 1) {
      seamIds.push(Number(insert.run(sid, 'client-history-seam-crossing').lastInsertRowid));
    }
    mirror.sweep(sid);

    for (let i = 0; i < 600; i += 1) {
      insert.run(sid, 'mirror-restored-pty-grid');
      if (i % 50 === 0) mirror.sweep(sid);
    }
    mirror.sweep(sid);

    const survivors = db.prepare(
      "SELECT id FROM session_diagnostics WHERE session_id = ? AND event = 'client-history-seam-crossing' ORDER BY id",
    ).all(sid).map((row) => row.id);
    assert.equal(survivors.length, SEAM_RESERVE,
      `expected exactly ${SEAM_RESERVE} seam rows to survive the flood, got ${survivors.length}`);
    assert.deepEqual(survivors, seamIds.slice(70 - SEAM_RESERVE),
      'the NEWEST seam rows must be the survivors');

    const events = db.prepare('SELECT event FROM session_diagnostics WHERE session_id = ?')
      .all(sid).map((row) => row.event);
    assert.ok(events.includes('resume-attempt') && events.includes('resume-transition'),
      'the protected lane must be untouched by the seam lane');
    assert.ok(events.includes('client-memory'),
      'the client-memory lane must be untouched by the seam lane');
    assert.ok(events.length <= TOTAL_CAP, `the per-session total must stay within the ${TOTAL_CAP}-row cap, got ${events.length}`);
    // Not vacuous: the churn rows really were evicted, i.e. the unprotected budget is what paid.
    assert.ok(events.filter((event) => event === 'mirror-restored-pty-grid').length < 600,
      'the unprotected pool must actually have been trimmed');
  } finally {
    db.close();
  }
});

// The reader beacons land
// FIRST (oldest ids) and then 600 rows of ordinary render telemetry churn the session.
// Each of the four events must keep exactly its newest 10 rows
// (SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE), and the total must stay inside the 500-row cap.
test('each reader event keeps its newest 10 rows through a 600-row render-telemetry flood', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    createSessionDiagnosticsTable(db);
    const mirror = buildRetentionMirror(db);
    const READER_RESERVE = mirror.constants.SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE;
    const TOTAL_CAP = mirror.constants.SESSION_DIAGNOSTIC_TOTAL_CAP;
    assert.equal(READER_RESERVE, 10, 'the reader lane reserves its newest 10 rows PER EVENT');

    const READER_EVENTS = [
      'client-history-reader-scroll-write',
      'client-history-reader-chain-advance',
      'client-history-page-fetch',
      'client-history-reader-parked',
    ];
    const sid = 'sess-ac1a';
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?, ?)');
    const readerIds = new Map(READER_EVENTS.map((event) => [event, []]));
    for (const event of READER_EVENTS) {
      for (let i = 0; i < 15; i += 1) {
        readerIds.get(event).push(Number(insert.run(sid, event).lastInsertRowid));
      }
    }
    mirror.sweep(sid);

    for (let i = 0; i < 600; i += 1) {
      insert.run(sid, 'mirror-restored-pty-grid');
      if (i % 50 === 0) mirror.sweep(sid);
    }
    mirror.sweep(sid);

    const survivors = db.prepare('SELECT id, event FROM session_diagnostics WHERE session_id = ?').all(sid);
    for (const event of READER_EVENTS) {
      const ids = survivors.filter((row) => row.event === event).map((row) => row.id).sort((a, b) => a - b);
      assert.equal(ids.length, READER_RESERVE,
        `expected exactly ${READER_RESERVE} surviving rows for ${event}, got ${ids.length}`);
      assert.deepEqual(ids, readerIds.get(event).slice(15 - READER_RESERVE),
        `the NEWEST ${READER_RESERVE} ${event} rows must be the survivors`);
    }
    assert.ok(survivors.length <= TOTAL_CAP,
      `the per-session total must stay within the ${TOTAL_CAP}-row cap, got ${survivors.length}`);
    // Not vacuous: the churn rows really were evicted, i.e. the unprotected budget is what paid.
    assert.ok(survivors.filter((row) => row.event === 'mirror-restored-pty-grid').length < 600,
      'the unprotected pool must actually have been trimmed');
  } finally {
    db.close();
  }
});

// Per-event isolation inside
// the reader lane. 'client-history-page-fetch' fires once per page, so a SHARED lane would let a
// page-fetch burst evict the single
// 'client-history-reader-scroll-write' row that names the cause -- that row is exactly the evidence
// the reader jump was root-caused from, and it had already been evicted from telemetry by the time
// it was needed.
// One scroll-write row, then a 30-page-fetch burst, then the shipped sweep: the scroll-write row
// survives and exactly the newest 10 page-fetch rows remain.
test('a page-fetch burst cannot evict the scroll-write row (per-event partition)', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    createSessionDiagnosticsTable(db);
    const mirror = buildRetentionMirror(db);
    const sid = 'sess-ac1b';
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?, ?)');
    const scrollWriteId = Number(insert.run(sid, 'client-history-reader-scroll-write').lastInsertRowid);
    const pageFetchIds = [];
    for (let i = 0; i < 30; i += 1) {
      pageFetchIds.push(Number(insert.run(sid, 'client-history-page-fetch').lastInsertRowid));
    }
    mirror.sweep(sid);

    const survivors = db.prepare('SELECT id, event FROM session_diagnostics WHERE session_id = ? ORDER BY id').all(sid);
    const scrollWrites = survivors.filter((row) => row.event === 'client-history-reader-scroll-write');
    const pageFetches = survivors.filter((row) => row.event === 'client-history-page-fetch');
    assert.deepEqual(scrollWrites.map((row) => row.id), [scrollWriteId],
      'the single scroll-write row must survive a page-fetch burst -- a shared reader lane would let '
      + 'one scroll evict the one row that names the cause');
    assert.equal(pageFetches.length, 10,
      `expected exactly the newest 10 page-fetch rows to survive, got ${pageFetches.length}`);
    assert.deepEqual(pageFetches.map((row) => row.id), pageFetchIds.slice(30 - 10),
      'the NEWEST page-fetch rows must be the survivors');
  } finally {
    db.close();
  }
});

// The reader lane must be funded by the
// UNPROTECTED pool only -- it may not be paid for out of the neighbouring lanes. Same shape as
// The flood, but with 5 protected ('resume-attempt'), 5 'client-memory' and 5 seam rows seeded
// first (oldest ids, i.e. the rows only a dedicated reserve can save). All 15 must survive.
test('the reader lane is not funded by raiding the protected, client-memory or seam lanes', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    createSessionDiagnosticsTable(db);
    const mirror = buildRetentionMirror(db);
    const TOTAL_CAP = mirror.constants.SESSION_DIAGNOSTIC_TOTAL_CAP;
    const READER_EVENTS = [
      'client-history-reader-scroll-write',
      'client-history-reader-chain-advance',
      'client-history-page-fetch',
      'client-history-reader-parked',
    ];
    const sid = 'sess-ac1e';
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?, ?)');

    const seeded = [];
    for (let i = 0; i < 5; i += 1) seeded.push(Number(insert.run(sid, 'resume-attempt').lastInsertRowid));
    for (let i = 0; i < 5; i += 1) seeded.push(Number(insert.run(sid, 'client-memory').lastInsertRowid));
    for (let i = 0; i < 5; i += 1) seeded.push(Number(insert.run(sid, 'client-history-seam-crossing').lastInsertRowid));
    for (const event of READER_EVENTS) {
      for (let i = 0; i < 15; i += 1) insert.run(sid, event);
    }
    mirror.sweep(sid);

    for (let i = 0; i < 600; i += 1) {
      insert.run(sid, 'mirror-restored-pty-grid');
      if (i % 50 === 0) mirror.sweep(sid);
    }
    mirror.sweep(sid);

    const survivors = db.prepare('SELECT id, event FROM session_diagnostics WHERE session_id = ? ORDER BY id').all(sid);
    const survivorIds = new Set(survivors.map((row) => row.id));
    for (const id of seeded) {
      assert.ok(survivorIds.has(id),
        `seeded neighbour-lane row ${id} (${survivors.length} rows left) must not be evicted to fund the reader lane`);
    }
    assert.equal(survivors.filter((row) => row.event === 'resume-attempt').length, 5);
    assert.equal(survivors.filter((row) => row.event === 'client-memory').length, 5);
    assert.equal(survivors.filter((row) => row.event === 'client-history-seam-crossing').length, 5);
    for (const event of READER_EVENTS) {
      assert.equal(survivors.filter((row) => row.event === event).length, 10,
        `each reader event keeps its newest 10 rows (${event})`);
    }
    assert.ok(survivors.length <= TOTAL_CAP,
      `the per-session total must stay within the ${TOTAL_CAP}-row cap, got ${survivors.length}`);
  } finally {
    db.close();
  }
});

// The counts-only reader, run
// against a synthetic SQLite FILE (the script opens the real file read-only, no pragma, no
// write). It must print exactly the keys and never echo a string out of details_json beyond
// the enumerated categorical fields (joinKind, the joinVerified bucket, joinWhy).
const SEAM_REPORT_KEYS = [
  'window', 'rows', 'sessions', 'entries', 'landings', 'byKind', 'provenWithDup', 'provenBelow',
  'belowMax', 'dup3', 'dup3Share', 'joinWhy', 'hiddenP50', 'hiddenMax', 'fenceNonNull',
  'missingVerifiedKey', 'sessionsAtCap',
];

test('seam-beacon-report prints the counts-only key set', () => {
  const Database = require('better-sqlite3');
  const os = require('node:os');
  // In-process, no child process (unit tier): the CLI's own parseArgs + report over a read-only
  // handle opened the way main() opens it, serialised the way main() prints it.
  const seamReport = require('../bin/seam-beacon-report');
  const runScript = (args) => {
    const parsed = seamReport.parseArgs(args);
    const readonly = new Database(parsed.db, { readonly: true, fileMustExist: true });
    try {
      return `${JSON.stringify(seamReport.report(readonly, { since: parsed.since, hours: parsed.hours, session: parsed.session, now: Date.now() }), null, 2)}\n`;
    } finally {
      readonly.close();
    }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-beacon-report-'));
  const file = path.join(dir, 'telemetry.db');
  const nowStamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  try {
    const db = new Database(file);
    try {
      createSessionDiagnosticsTable(db);
      const insert = db.prepare(
        'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)',
      );
      const seam = (sessionId, details, createdAt = nowStamp) => insert.run(
        sessionId, 'client-history-seam-crossing', JSON.stringify(details), createdAt,
      );
      // 1) a PROVEN landing that repeated a block (joinDup 4) -- provenWithDup counts it.
      seam('sess-aaaa1111', {
        to: 'appView', joinKind: 'proven', joinVerified: true, joinDup: 4, joinHidden: 12, joinWhy: 'cover', paintedFence: null,
      });
      // 2) an unverified overlap landing.
      seam('sess-aaaa1111', {
        to: 'appView', joinKind: 'overlap', joinVerified: false, joinHidden: 40, paintedFence: null,
      });
      // 3) an entry (to:'transcript') with no joinKind at all.
      seam('sess-bbbb2222', { to: 'transcript', gestureMs: 5 });
      // 4) a landing whose unknown field carries row-like text -- it must never reach stdout.
      seam('sess-bbbb2222', { to: 'appView', joinKind: 'none', x: 'SECRET-ROW-TEXT' });
      // 5) a row OUTSIDE the requested window (the --hours filter must exclude it).
      seam('sess-bbbb2222', { to: 'appView', joinKind: 'proven', joinVerified: true }, '2000-01-01 00:00:00');
      // Filler so the session's TOTAL diagnostic count crosses the at-cap threshold.
      for (let i = 0; i < 490; i += 1) insert.run('sess-bbbb2222', 'snapshot-fresh-send', '{}', nowStamp);
    } finally {
      db.close();
    }

    const out = runScript(['--db', file, '--hours', '168']);
    const parsed = JSON.parse(out);
    assert.deepEqual(Object.keys(parsed).sort(), [...SEAM_REPORT_KEYS].sort(), 'exactly the keys');
    assert.match(parsed.window.since, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(parsed.window.until, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(parsed.rows, 4, 'the out-of-window row is excluded');
    assert.equal(parsed.sessions, 2);
    assert.equal(parsed.entries, 1);
    assert.equal(parsed.landings, 3);
    assert.deepEqual(parsed.byKind, { 'proven/v': 1, 'overlap/nv': 1, 'none/v?': 1 });
    assert.equal(parsed.provenWithDup, 1, 'a proven landing with joinDup 4 must be counted (and MUST be 0 in live data)');
    assert.equal(parsed.dup3, 1);
    assert.equal(parsed.dup3Share, 0.333);
    assert.deepEqual(parsed.joinWhy, { cover: 1 });
    assert.equal(parsed.hiddenP50, 12);
    assert.equal(parsed.hiddenMax, 40);
    assert.equal(parsed.fenceNonNull, 0);
    assert.equal(parsed.missingVerifiedKey, 1);
    assert.equal(parsed.sessionsAtCap, 1, 'sess-bbbb2222 is at 492 diagnostic rows');
    // Rows written by a client that predates joinBelow: both new counts stay 0, never NaN/undefined.
    assert.equal(parsed.provenBelow, 0, 'the field is optional: an older row is not a below-proof');
    assert.equal(parsed.belowMax, 0);

    // Privacy: no row text and no session id leaves the report.
    assert.ok(!out.includes('SECRET-ROW-TEXT'), 'details_json text must never be echoed');
    assert.ok(!out.includes('sess-aaaa1111') && !out.includes('sess-bbbb2222'), 'session ids must never be printed');

    // --session is a PREFIX filter, not an exact match.
    const filtered = JSON.parse(runScript(['--db', file, '--hours', '168', '--session', 'sess-aaaa']));
    assert.equal(filtered.sessions, 1);
    assert.equal(filtered.rows, 2);
    assert.equal(filtered.landings, 2);

    // The exported pure function works on a handle the caller owns (read-only, same recipe).
    const readonly = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const direct = seamReport.report(readonly, { hours: 168, now: Date.now() });
      assert.equal(direct.rows, 4);
      assert.equal(direct.provenWithDup, 1);
    } finally {
      readonly.close();
    }

    // --help is recognised and the usage names the script.
    assert.equal(seamReport.parseArgs(['--help']).help, true);
    assert.match(seamReport.USAGE, /usage: node bin\/seam-beacon-report\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // An unknown argument is a usage error (main() exits 2 on it).
  assert.throws(() => seamReport.parseArgs(['--definitely-not-a-flag']), /unknown argument/);
});
// `--since boot` locates primary's
// last boot in the RESTART LEDGER (lib/restart-ledger.js JSONL — ctm_runtime_events hashes its
// event_id, so the probe rows there cannot identify a boot), and the report counts the OPTIONAL
// joinBelow field (an older client has no such key). Temp files only — never primary's ledger or
// data dir.
function captureStream() {
  const chunks = [];
  return {
    chunks,
    write: (chunk) => { chunks.push(String(chunk)); return true; },
    text: () => chunks.join(''),
  };
}

function writeLedger(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
}

// A clean restart's own boot receipt, then its readiness stage (appendRestartReceiptStage).
function cleanRestartStages(at, restartId, newPid) {
  return [
    { at, method: 'api', restartId, stage: 'new_process_started', newPid, build: 'test-build' },
    { at, method: 'api', restartId, stage: 'ready', newPid, build: 'test-build' },
  ];
}

test('--since boot resolves from the restart ledger; provenBelow/belowMax count joinBelow', () => {
  const Database = require('better-sqlite3');
  const os = require('node:os');
  const seamReport = require('../bin/seam-beacon-report');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-boot-report-'));
  const file = path.join(dir, 'telemetry.db');
  const impliedLedger = path.join(dir, 'logs', 'restart-ledger.jsonl');
  const cleanOnlyLedger = path.join(dir, 'clean-only-ledger.jsonl');
  try {
    const db = new Database(file);
    try {
      createSessionDiagnosticsTable(db);
      const insert = db.prepare(
        'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)',
      );
      const seam = (sessionId, details, createdAt) => insert.run(
        sessionId, 'client-history-seam-crossing', JSON.stringify(details), createdAt,
      );
      // BEFORE both boots.
      seam('sess-boot02', { to: 'appView', joinKind: 'proven', joinVerified: true, joinBelow: 11 }, '2020-01-03 02:00:00');
      // After the clean restart (03:00), before the unclean boot (05:00).
      seam('sess-boot02', { to: 'appView', joinKind: 'proven', joinVerified: true, joinBelow: 5 }, '2020-01-03 04:59:59');
      // AT the unclean boot's own second (2020-01-03T05:00:00.100Z floored): must be INSIDE.
      seam('sess-boot01', { to: 'appView', joinKind: 'proven', joinVerified: true, joinBelow: 3 }, '2020-01-03 05:00:00');
      seam('sess-boot01', { to: 'appView', joinKind: 'none', joinBelow: 0 }, '2020-01-03 05:30:00');
      // A non-integer joinBelow must be ignored, and must never be echoed.
      seam('sess-boot02', { to: 'appView', joinKind: 'none', joinBelow: 'SECRET-BELOW' }, '2020-01-03 05:40:00');
      seam('sess-boot02', { to: 'appView', joinKind: 'proven', joinVerified: false, joinBelow: 7 }, '2020-01-03 08:00:00');
      // joinDiag writes null when the store had no `below`: not an integer, not counted.
      seam('sess-boot02', { to: 'appView', joinKind: 'proven', joinVerified: true, joinBelow: null }, '2020-01-03 10:00:00');
      // An older client: no joinBelow key at all.
      seam('sess-boot01', { to: 'appView', joinKind: 'overlap', joinVerified: true }, '2020-01-03 11:00:00');
      // Past [boot, boot + 24 h]: excluded, so belowMax is window-scoped.
      seam('sess-boot02', { to: 'appView', joinKind: 'proven', joinVerified: true, joinBelow: 99 }, '2020-01-05 00:00:00');
    } finally {
      db.close();
    }

    // The ledger beside the db: two clean restarts, then an UNCLEAN boot, then a launchd-respawn
    // entry with a different reason (restore complete) that must NOT be read as a boot.
    writeLedger(impliedLedger, [
      ...cleanRestartStages('2020-01-01T00:00:00.400Z', 'restart-a', 4001),
      ...cleanRestartStages('2020-01-03T03:00:00.750Z', 'restart-b', 4002),
      {
        at: '2020-01-03T05:00:00.100Z',
        method: 'launchd-respawn',
        requester: { source: 'launchd' },
        reason: 'no clean-shutdown marker found at boot (signal or kill)',
        force: false,
        guardVerdict: { blocked: false, blockers: [] },
        build: 'test-build',
      },
      {
        at: '2020-01-04T05:00:00.000Z',
        method: 'launchd-respawn',
        reason: 'restore complete (no restart id)',
        stage: 'restore_complete',
        newPid: 4003,
      },
      // A torn line (a rotation/partial write) must be skipped, not fatal.
      '{"at":"2020-01-05T00:00:00.000Z","method":"api","stage":"new_pro',
    ]);
    writeLedger(cleanOnlyLedger, [
      ...cleanRestartStages('2020-01-01T00:00:00.400Z', 'restart-a', 4001),
      ...cleanRestartStages('2020-01-03T03:00:00.750Z', 'restart-b', 4002),
    ]);

    const text = fs.readFileSync(impliedLedger, 'utf8');
    assert.equal(seamReport.bootSince(text), '2020-01-03 05:00:00', 'the unclean boot is the greatest boot entry');
    assert.equal(seamReport.bootSince(fs.readFileSync(cleanOnlyLedger, 'utf8')), '2020-01-03 03:00:00',
      'two clean restarts: the later new_process_started wins');
    assert.equal(seamReport.bootSince(''), null);
    // The restore-complete respawn is a launchd-respawn entry, but not a boot.
    assert.equal(seamReport.isBootEntry({
      at: '2020-01-04T05:00:00.000Z', method: 'launchd-respawn', reason: 'restore complete (no restart id)',
    }), false);
    assert.equal(seamReport.parseArgs(['--since', 'boot']).since, 'boot', '--since boot is a marker, not a timestamp');

    // The ledger beside --db is the default: [boot, boot + 24 h] excludes the pre-boot rows and the
    // row.
    const out24 = captureStream();
    assert.equal(seamReport.run(['--db', file, '--since', 'boot', '--hours', '24'], { out: out24, err: captureStream() }), 0);
    const r24 = JSON.parse(out24.text());
    assert.equal(r24.window.since, '2020-01-03 05:00:00', 'floored to the second');
    assert.equal(r24.window.until, '2020-01-04 05:00:00', '--since boot --hours N ends at boot + N h');
    assert.equal(r24.rows, 6);
    assert.equal(r24.landings, 6);
    assert.deepEqual(Object.keys(r24).sort(), [...SEAM_REPORT_KEYS].sort(), 'exactly the keys, plus the two new ones');
    assert.equal(r24.provenBelow, 2, 'joinBelow 3 and 7 on proven landings');
    assert.equal(r24.belowMax, 7, 'the non-integer, null, missing and out-of-window values never raise it');
    assert.ok(!out24.text().includes('SECRET-BELOW'), 'details_json text must never be echoed');
    assert.ok(!out24.text().includes('sess-boot'), 'session ids must never be printed');
    assert.ok(!out24.text().includes('restart-a') && !out24.text().includes('new_process_started'),
      'nothing from the ledger is echoed');

    // --hours with --since narrows the OTHER end: [boot, boot + 2 h] drops the 08:00 and later rows.
    const out2 = captureStream();
    assert.equal(seamReport.run(['--db', file, '--since', 'boot', '--hours', '2'], { out: out2, err: captureStream() }), 0);
    const r2 = JSON.parse(out2.text());
    assert.equal(r2.window.until, '2020-01-03 07:00:00');
    assert.equal(r2.rows, 3);
    assert.equal(r2.provenBelow, 1);
    assert.equal(r2.belowMax, 3);

    // --since boot alone keeps --hours' current "ending now" meaning.
    const outNow = captureStream();
    assert.equal(seamReport.run(['--db', file, '--since', 'boot'], { out: outNow, err: captureStream() }), 0);
    const rNow = JSON.parse(outNow.text());
    assert.equal(rNow.window.since, '2020-01-03 05:00:00');
    assert.notEqual(rNow.window.until, '2020-01-04 05:00:00');
    assert.equal(rNow.rows, 7, 'every row from boot onward, the boot+N*24h bound notwithstanding');

    // --ledger wins over the ledger beside --db: a clean-only ledger boots 2 h earlier, so the
    // 04:59:59 row is inside and the counts change.
    const outLedger = captureStream();
    assert.equal(
      seamReport.run(['--db', file, '--ledger', cleanOnlyLedger, '--since', 'boot', '--hours', '24'], { out: outLedger, err: captureStream() }),
      0,
    );
    const rLedger = JSON.parse(outLedger.text());
    assert.equal(rLedger.window.since, '2020-01-03 03:00:00');
    assert.equal(rLedger.rows, 7);
    assert.equal(rLedger.provenBelow, 3);
    assert.equal(rLedger.belowMax, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--since boot returns null and exits 2 when the ledger has no boot entry', () => {
  const Database = require('better-sqlite3');
  const os = require('node:os');
  const seamReport = require('../bin/seam-beacon-report');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-boot-report-'));
  const file = path.join(dir, 'telemetry.db');
  const noBootLedger = path.join(dir, 'no-boot-ledger.jsonl');
  const missingLedger = path.join(dir, 'not-there', 'restart-ledger.jsonl');
  try {
    const db = new Database(file);
    try { createSessionDiagnosticsTable(db); } finally { db.close(); }

    // (c) only 'restore complete (no restart id)' respawns and non-boot stages: no boot entry.
    writeLedger(noBootLedger, [
      { at: '2020-01-06T01:00:00.000Z', method: 'launchd-respawn', reason: 'restore complete (no restart id)', stage: 'restore_complete', newPid: 1 },
      ...cleanRestartStages('2020-01-06T01:00:00.100Z', 'restart-x', 5001).slice(1),
      { at: '2020-01-06T01:00:00.200Z', method: 'api', restartId: 'restart-y', stage: 'requested' },
    ]);
    assert.equal(seamReport.bootSince(fs.readFileSync(noBootLedger, 'utf8')), null);

    // `run` is the CLI itself minus the exit: main() is `process.exitCode = run(argv)`, so a 2 here
    // IS the documented exit code. No spawnSync: this file must stay in the unit tier
    // (tools/tier-placement-lint.js classifies a spawn as integration/e2e).
    const out = captureStream();
    const err = captureStream();
    assert.equal(seamReport.run(['--db', file, '--ledger', noBootLedger, '--since', 'boot', '--hours', '24'], { out, err }), 2);
    assert.equal(out.text(), '', 'nothing is printed on stdout');
    assert.equal(err.text(), `seam-beacon-report: no boot entry in ${noBootLedger}: cannot locate boot\n`);

    // A missing ledger file is the same answer, and names the path it tried.
    const missingErr = captureStream();
    assert.equal(seamReport.run(['--db', file, '--ledger', missingLedger, '--since', 'boot'], { out: captureStream(), err: missingErr }), 2);
    assert.equal(missingErr.text(), `seam-beacon-report: no boot entry in ${missingLedger}: cannot locate boot\n`);
    assert.equal(seamReport.bootSince(null), null);

    // --ledger requires a path, and both --hours meanings are documented.
    assert.throws(() => seamReport.parseArgs(['--ledger']), /--ledger requires a path/);
    assert.match(seamReport.USAGE, /--since boot/);
    assert.match(seamReport.USAGE, /--ledger PATH/);
    assert.match(seamReport.USAGE, /ENDING NOW/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
