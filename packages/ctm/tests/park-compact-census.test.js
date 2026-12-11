'use strict';

// @test-inputs: ../bin/park-compact-census.js ../lib/program/park.js ../lib/migrations/v64-program-store.js

// The census script runs on a
// FIXTURE db and prints the before/after table. The live measurement is the lead's job, not this file's.
//
// Tier: unit. The script is required as a module (never spawned) and driven with two in-memory handles,
// so nothing binds a port, spawns a child, or touches the real data dir. `main()` writes to an injected
// sink, so even the CLI path is exercised without a child process — and never near ports 3456/3457.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const census = require('../bin/park-compact-census');
const { PARK_COMPACT_TOKENS } = require('../lib/program/park');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = (minutes) => new Date(Date.UTC(2026, 10, 6, 0, minutes)).toISOString();

function coreFixture({ withAgentSessions = false } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL);
  db.prepare('INSERT INTO programs VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('prog-1', 'sa-prog', 'Super Agent', 'sess-em', '{}', 1, 'active', AT(0), AT(0), null);
  const lane = (ticketId, slug, sessionId) => db.prepare(`INSERT INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
     stall_count, delivery_error, ended_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ticketId, 'prog-1', slug, slug, 'implementation', 'multi_wp', 'scope', '', '/repo',
      sessionId, 'm-1', 'claude-code', '{}', null, null, 0, null, null, AT(0), AT(0));
  lane('T-1', 'lane-one', 'sess-tl-1');
  lane('T-2', 'lane-two', 'sess-tl-2');
  const fact = (ticketId, state, minutes) => db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, question, waiting_on_json, landing_job_id, at) VALUES (?,?,?,?,?,?,?,?)')
    .run(ticketId, 'sess-tl-1', state, 's', null, null, null, AT(minutes));
  fact('T-1', 'progress', 1);
  fact('T-1', 'ready', 2);   // terminal, before the 00:03 compaction
  fact('T-1', 'ready', 30);  // terminal, after it
  fact('T-2', 'progress', 2);
  if (withAgentSessions) {
    db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, parent_agent_session_id TEXT)');
    db.prepare('INSERT INTO agent_sessions VALUES (?,?,?)').run('provider-1', 'sess-tl-1', '');
  }
  return db;
}

function usageFixture(rows) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE usage_calls (session_id TEXT NOT NULL, call_key TEXT NOT NULL, ts INTEGER NOT NULL,
            cache_read INTEGER NOT NULL, cost_micros INTEGER)`);
  const insert = db.prepare('INSERT INTO usage_calls VALUES (?,?,?,?,?)');
  rows.forEach((row, index) => insert.run(row.sessionId, `k${index}`, row.ts, row.cacheRead, row.costMicros == null ? null : row.costMicros));
  return db;
}

/** ts in epoch ms a few minutes into the fixture day, so the split can be reasoned about in minutes. */
const TS = (minutes) => Date.parse(AT(minutes));

test('the before/after table splits at the first call over PARK_COMPACT_TOKENS', () => {
  const coreDb = coreFixture();
  const usageDb = usageFixture([
    // lane one: three small parked calls, then the park that crosses the threshold, then two small ones.
    { sessionId: 'sess-tl-1', ts: TS(1), cacheRead: 100000, costMicros: 1000000 },
    { sessionId: 'sess-tl-1', ts: TS(2), cacheRead: 200000, costMicros: 1000000 },
    { sessionId: 'sess-tl-1', ts: TS(3), cacheRead: 300000, costMicros: 1000000 },
    { sessionId: 'sess-tl-1', ts: TS(6), cacheRead: 150000, costMicros: 1000000 },
    { sessionId: 'sess-tl-1', ts: TS(7), cacheRead: 50000, costMicros: 1000000 },
    // lane two: never crosses the threshold.
    { sessionId: 'sess-tl-2', ts: TS(1), cacheRead: 10000, costMicros: 500000 },
    { sessionId: 'sess-tl-2', ts: TS(2), cacheRead: 20000, costMicros: 500000 },
  ]);
  const result = census.runCensus({ coreDb, usageDb });
  assert.equal(result.lanes, 2);
  assert.equal(result.rows.length, 4, 'one before row and one after row per lane');

  const [oneBefore, oneAfter] = result.rows;
  assert.deepEqual(
    { ticket: oneBefore.ticketId, window: oneBefore.window, calls: oneBefore.calls, median: oneBefore.medianCacheRead, facts: oneBefore.facts },
    { ticket: 'T-1', window: 'before', calls: 3, median: 200000, facts: 1 },
  );
  // Before: $3.00 / 1 terminal fact (the 00:02 ready report).
  assert.equal(oneBefore.usdPerFact, 3);
  assert.deepEqual(
    { window: oneAfter.window, calls: oneAfter.calls, median: oneAfter.medianCacheRead, facts: oneAfter.facts },
    { window: 'after', calls: 2, median: 100000, facts: 1 },
  );
  // After: $2.00 / 1 terminal fact (the 00:30 ready report).
  assert.equal(oneAfter.usdPerFact, 2);

  const [twoBefore, twoAfter] = result.rows.slice(2);
  assert.equal(twoBefore.calls, 2);
  assert.equal(twoBefore.medianCacheRead, 15000);
  assert.equal(twoBefore.compacted, false);
  assert.equal(twoAfter.calls, 0, 'a lane that never compacted has no after window');
  assert.equal(twoAfter.medianCacheRead, null);
  assert.equal(twoAfter.facts, 0);
  assert.equal(twoAfter.usdPerFact, null, 'zero facts is never a fake $0.00/fact');
});

test('the printed table is the before/after table (header, one line per window)', () => {
  const coreDb = coreFixture();
  const usageDb = usageFixture([
    // The split is the TS(5) call: the two calls bracket the 00:02 / 00:30 ready facts one each.
    { sessionId: 'sess-tl-1', ts: TS(5), cacheRead: 300000, costMicros: 1000000 },
    { sessionId: 'sess-tl-1', ts: TS(6), cacheRead: 1000, costMicros: 1000000 },
  ]);
  const table = census.formatTable(census.runCensus({ coreDb, usageDb }).rows);
  const lines = table.split('\n');
  assert.match(lines[0], /^lane\s+window\s+calls\s+median cache_read\s+\$ per terminal fact\s+facts$/);
  assert.match(table, /lane-one \(T-1\)\s+before\s+1\s+300000\s+\$1\.0000\s+1/);
  assert.match(table, /lane-one \(T-1\)\s+after\s+1\s+1000\s+\$1\.0000\s+1/);
  assert.match(table, /lane-two \(T-2\)\s+before\s+0\s+n\/a\s+n\/a\s+0/);
});

test('an unpriced ledger reports n/a for $ and still reports the cache_read medians', () => {
  const coreDb = coreFixture();
  const usageDb = usageFixture([
    { sessionId: 'sess-tl-1', ts: TS(1), cacheRead: PARK_COMPACT_TOKENS + 1, costMicros: null },
  ]);
  const rows = census.runCensus({ coreDb, usageDb }).rows;
  assert.equal(rows[0].medianCacheRead, PARK_COMPACT_TOKENS + 1);
  assert.equal(rows[0].usdPerFact, null, 'unpriced is n/a, never 0');
});

test('the lane scope maps through agent_sessions when the mapping table exists', () => {
  const coreDb = coreFixture({ withAgentSessions: true });
  assert.deepEqual(census.laneProviderSessions(coreDb, 'sess-tl-1'), ['provider-1']);
  assert.deepEqual(census.laneProviderSessions(coreDb, 'sess-tl-2'), ['sess-tl-2'], 'no mapping -> the CTM id itself');
  const usageDb = usageFixture([
    { sessionId: 'provider-1', ts: TS(1), cacheRead: 400000, costMicros: 2000000 },
  ]);
  const rows = census.runCensus({ coreDb, usageDb }).rows;
  assert.equal(rows[0].calls, 1, 'the mapped provider session is what the ledger is read through');
  assert.equal(rows[0].medianCacheRead, 400000);
});

test('an absent ledger/db is reported as lanes with no calls, never as a crash', () => {
  const coreDb = coreFixture();
  const result = census.runCensus({ coreDb, usageDb: null });
  assert.equal(result.rows.length, 4);
  assert.equal(result.rows[0].calls, 0);
  assert.equal(result.rows[0].medianCacheRead, null);
  assert.deepEqual(census.runCensus({ coreDb: null, usageDb: null }), { lanes: 0, rows: [] });
});

test('main() prints the table for a fixture data dir and writes --json only when asked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'park-census-'));
  const coreFile = path.join(dir, 'core.db');
  const usageFile = path.join(dir, 'usage.db');
  // Real files: main() opens them read-only by path (the production path), then closes them.
  const coreDb = new Database(coreFile);
  coreDb.exec(PROGRAM_STORE_DDL);
  coreDb.prepare('INSERT INTO programs VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('prog-1', 'sa-prog', 'Super Agent', 'sess-em', '{}', 1, 'active', AT(0), AT(0), null);
  coreDb.prepare(`INSERT INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
     stall_count, delivery_error, ended_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('T-9', 'prog-1', 'lane-nine', 'Lane Nine', 'implementation', 'multi_wp', 'scope', '', '/repo',
      'sess-9', 'm-1', 'claude-code', '{}', null, null, 0, null, null, AT(0), AT(0));
  // The store's CHECK admits 'ready' as the review-terminal member of the terminal set (see
  // TERMINAL_FACT_STATES); it is the state the census counts here.
  coreDb.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, question, waiting_on_json, landing_job_id, at) VALUES (?,?,?,?,?,?,?,?)')
    .run('T-9', 'sess-9', 'ready', 'done', null, null, null, AT(9));
  coreDb.close();
  const usageDb = new Database(usageFile);
  usageDb.exec(`CREATE TABLE usage_calls (session_id TEXT NOT NULL, call_key TEXT NOT NULL, ts INTEGER NOT NULL,
                 cache_read INTEGER NOT NULL, cost_micros INTEGER)`);
  usageDb.prepare('INSERT INTO usage_calls VALUES (?,?,?,?,?)').run('sess-9', 'k1', TS(1), 300000, 1000000);
  usageDb.close();

  const chunks = [];
  const jsonPath = path.join(dir, 'out.json');
  const code = census.main(['--data-dir', dir, '--json', jsonPath], { out: { write: (text) => chunks.push(text) } });
  assert.equal(code, 0);
  const printed = chunks.join('');
  assert.match(printed, /\[park-compact-census\] data-dir /);
  assert.match(printed, /lane-nine \(T-9\)\s+before\s+1\s+300000\s+n\/a\s+0/, 'no terminal fact landed before the compaction');
  assert.match(printed, /lane-nine \(T-9\)\s+after\s+0\s+n\/a\s+n\/a\s+1/, 'the 00:09 landed report is the after fact');
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(parsed.lanes, 1);
  assert.equal(parsed.rows.length, 2);
});

test('a bad option is refused with usage, and --help prints it', () => {
  assert.throws(() => census.parseArgs(['--nope']), /unknown option/);
  assert.throws(() => census.parseArgs(['--data-dir']), /needs a value/);
  const chunks = [];
  assert.equal(census.main(['--help'], { out: { write: (text) => chunks.push(text) } }), 0);
  assert.match(chunks.join(''), /usage: node bin\/park-compact-census\.js/);
});
