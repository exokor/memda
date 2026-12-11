'use strict';

/**
 * The `fact_graph` section of the memory-usage report — what Memda's extracted knowledge facts
 * cost and how much they are used. Implemented across bin/memory-usage-report.js (the three
 * `knowledge` reads and the wiring) and lib/memory-report-fact-graph.js (assembly, windows, the
 * `knowledge_recall` / `model_usage_ledger` reads and the printer).
 *
 *   On a fixture brain every number equals a value hand-computed here: active facts by
 *          extraction_method, facts with times_confirmed > 1, the 30-day recall events / distinct
 *          facts / SUM(used) totals and per-surface split (with a row OUTSIDE the window that must not
 *          count), the 30-day extraction calls and tokens from the ledger (a non-extraction feature
 *          row and an out-of-window row must not count), and the 14-day per-day add series.
 *          A brain with NO `knowledge` table yields zeros and empty arrays; a brain with an EMPTY
 *          `knowledge_recall` yields zeros and an empty by_surface list — neither ever throws.
 *   The brain is opened read-only: the fixture file is byte-identical after a run, the handle
 *          carries {readonly:true}, and a write through it is refused by SQLite.
 *   The section appears in BOTH the JSON and the text output (`## fact_graph`), and the CLI on a
 *          brain with empty `knowledge_recall` exits 0.
 *
 * "Now" is injected: every fixture instant is expressed relative to a FIXED report time (2026-11-19Z)
 * and asserted through both `buildReport({ generatedAt })` and the CLI, whose own default day math is
 * exercised for the exit code only. Everything runs against temp databases under os.tmpdir(); NOTHING
 * here opens or writes a live ~/.memda database, and no test binds 3456/3457.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { SECTIONS, buildReport, renderText, openReadonly } = require('../bin/memory-usage-report');
const { factGraphWindows, RECALL_WINDOW_DAYS, ADDED_WINDOW_DAYS } = require('../lib/memory-report-fact-graph');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');

const CLI = require.resolve('../bin/memory-usage-report.js');
// A FIXED report time: 2026-11-19T00:00:00Z. 30-day window opens 2026-10-21 00:00:00 (UTC), 14-day
// series is 2026-11-06 … 2026-11-19.
const NOW = Date.UTC(2026, 10, 19, 0, 0, 0);
const WINDOW_START = '2026-10-21 00:00:00';
const SERIES_FIRST_DAY = '2026-11-06';
const SERIES_LAST_DAY = '2026-11-19';
const SINCE = '2026-11-10';
// A LEASED port with nothing behind it, so the report's CTM read can never dial a real service.
const CTM_BASE = `http://127.0.0.1:${pickPortNumber()}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'murf-'));

// The tables the fact-graph section reads, and the few columns the report's other brain sections touch
// so those degrade to their own unavailable/empty shapes instead of raising a query error.
const BRAIN_DDL = `
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT NOT NULL, subject TEXT NOT NULL, predicate TEXT NOT NULL,
    object TEXT NOT NULL, first_seen TEXT NOT NULL, last_confirmed TEXT NOT NULL,
    times_confirmed INTEGER DEFAULT 1, status TEXT DEFAULT 'active',
    extraction_method TEXT DEFAULT 'llm', source_memory_ids TEXT, superseded_by TEXT,
    metadata_json TEXT);
  CREATE TABLE knowledge_recall (
    id INTEGER PRIMARY KEY, knowledge_id TEXT NOT NULL, surface TEXT NOT NULL,
    session_id TEXT, used INTEGER DEFAULT 0, ts TEXT NOT NULL);
  CREATE TABLE model_usage_ledger (
    id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, feature TEXT,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0);
`;
// A brain older than the knowledge graph: no `knowledge` table at all.
const NO_KNOWLEDGE_DDL = `
  CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, content TEXT, timestamp TEXT);
`;

/**
 * Seed one fixture brain.
 *   options.withKnowledge  create the `knowledge` table and its rows
 *   options.withRecall     create the `knowledge_recall` table and its rows
 * Every instant below is chosen against NOW so the window arithmetic is checkable by hand.
 */
function createBrainFixture(file, options = {}) {
  const { withKnowledge = true, withRecall = true } = options;
  const db = new Database(file);
  db.exec(withKnowledge ? BRAIN_DDL : NO_KNOWLEDGE_DDL);
  if (withKnowledge) {
    const knowledge = db.prepare(`INSERT INTO knowledge
      (id, category, subject, predicate, object, first_seen, last_confirmed, times_confirmed, status, extraction_method, metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const row = (id, firstSeen, lastConfirmed, timesConfirmed, status, method) => knowledge.run(
      id, 'cat', 'subject', 'predicate', 'object', firstSeen, lastConfirmed, timesConfirmed, status, method, null,
    );
    // ACTIVE, agent-memory: k1 confirmed 3× and k2 once.
    row('k1', '2026-11-15T10:00:00.000Z', '2026-11-18T10:00:00.000Z', 3, 'active', 'agent-memory');
    row('k2', '2026-11-15T11:00:00.000Z', '2026-11-15T11:00:00.000Z', 1, 'active', 'agent-memory');
    // ACTIVE, memory-file: k3 confirmed 2× and k4 once (k4 was added BEFORE the 14-day series).
    row('k3', '2026-11-06T09:00:00.000Z', '2026-11-17T09:00:00.000Z', 2, 'active', 'memory-file');
    row('k4', '2026-11-01T09:00:00.000Z', '2026-11-02T09:00:00.000Z', 1, 'active', 'memory-file');
    // SUPERSEDED: never an "active" fact, but it IS a row added inside the 14-day series.
    row('k5', '2026-11-19T00:30:00.000Z', '2026-11-19T00:30:00.000Z', 5, 'superseded', 'llm');
  }
  if (withKnowledge && withRecall) {
    const recall = db.prepare('INSERT INTO knowledge_recall (knowledge_id, surface, session_id, used, ts) VALUES (?,?,?,?,?)');
    recall.run('k1', 'automatic', 'session-fixture-1', 1, '2026-11-15 10:00:00');
    recall.run('k2', 'automatic', 'session-fixture-1', 0, '2026-11-15 10:00:05');
    recall.run('k1', 'automatic', 'session-fixture-1', 1, '2026-11-16 09:00:00');
    recall.run('k3', 'explicit', 'session-fixture-2', 1, '2026-11-17 09:00:00');
    recall.run('k4', 'explicit', 'session-fixture-2', 0, '2026-11-18 09:00:00');
    // BEFORE the 30-day window: must never be counted.
    recall.run('k1', 'automatic', 'session-fixture-3', 1, '2026-10-01 09:00:00');
    const ledger = db.prepare('INSERT INTO model_usage_ledger (id, occurred_at, feature, input_tokens, output_tokens) VALUES (?,?,?,?,?)');
    ledger.run('l1', '2026-11-15 10:00:00', 'knowledge-extraction', 1000, 200);
    ledger.run('l2', '2026-11-16 10:00:00', 'knowledge-extraction', 500, 100);
    // A DIFFERENT feature, and an extraction call BEFORE the window: neither may be counted.
    ledger.run('l3', '2026-11-16 10:00:00', 'chat', 9000, 9000);
    ledger.run('l4', '2026-10-01 10:00:00', 'knowledge-extraction', 70 * 1000, 7 * 1000);
  }
  db.close();
  return file;
}

// Every CLI run is pinned to the LEASED dead CTM port and to an ABSENT telemetry path under the temp
// root, so the run can never dial a real service nor open a live ~/.memda database by discovery.
function runCli(args) {
  return spawnSync(process.execPath, [
    CLI, ...args, '--ctm', CTM_BASE, '--telemetry', path.join(TMP_ROOT, 'absent', 'telemetry.db'),
  ], { encoding: 'utf8' });
}

// The hand-computed section every assertion below is written against.
const EXPECTED = {
  active_by_method: [
    { extraction_method: 'agent-memory', count: 2 },
    { extraction_method: 'memory-file', count: 2 },
  ],
  confirmed_more_than_once: 2, // k1 (3×) and k3 (2×); k5 is superseded, k2/k4 are 1×
  recall_30d: {
    events: 5,
    distinct_facts: 4, // k1, k2, k3, k4 — k1 twice
    used_sum: 3, // three rows carry used = 1
    by_surface: [
      { surface: 'automatic', events: 3, used_sum: 2 },
      { surface: 'explicit', events: 2, used_sum: 1 },
    ],
  },
  extraction_30d: { calls: 2, input_tokens: 1500, output_tokens: 300 },
};
// The 14-day series: 2026-11-06 (k3) … 2026-11-19 (k5), with k1+k2 on 2026-11-15.
const EXPECTED_SERIES = [
  ['2026-11-06', 1], ['2026-11-07', 0], ['2026-11-08', 0], ['2026-11-09', 0], ['2026-11-10', 0],
  ['2026-11-11', 0], ['2026-11-12', 0], ['2026-11-13', 0], ['2026-11-14', 0], ['2026-11-15', 2],
  ['2026-11-16', 0], ['2026-11-17', 0], ['2026-11-18', 0], ['2026-11-19', 1],
];

const fixturePaths = {};

before(() => {
  fixturePaths.brain = createBrainFixture(path.join(TMP_ROOT, 'brain.db'));
  fixturePaths.noRecall = createBrainFixture(path.join(TMP_ROOT, 'brain-no-recall.db'), { withRecall: false });
  fixturePaths.noKnowledge = createBrainFixture(path.join(TMP_ROOT, 'brain-no-knowledge.db'), { withKnowledge: false, withRecall: false });
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('memory-usage-report: the fact_graph section', () => {
  it('every fact_graph number equals the fixture value', () => {
    const report = buildReport({ brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW) });

    assert.deepEqual(report.fact_graph, {
      active_by_method: EXPECTED.active_by_method,
      confirmed_more_than_once: EXPECTED.confirmed_more_than_once,
      recall_30d: EXPECTED.recall_30d,
      extraction_30d: EXPECTED.extraction_30d,
      added_per_day_14d: EXPECTED_SERIES.map(([day, added]) => ({ day, added })),
    });
    // The section is part of the report's declared key set, not an extra.
    assert.ok(SECTIONS.includes('fact_graph'), 'fact_graph must be a report section');
    assert.ok(Object.keys(report).includes('fact_graph'));
  });

  it('the "now" that drives the windows is injectable', () => {
    const windows = factGraphWindows(NOW);
    assert.equal(windows.recallSince, WINDOW_START);
    assert.equal(windows.extractionSince, WINDOW_START);
    assert.equal(RECALL_WINDOW_DAYS, 30);
    assert.equal(ADDED_WINDOW_DAYS, 14);
    assert.equal(windows.addedDays.length, 14);
    assert.equal(windows.addedDays[0], SERIES_FIRST_DAY);
    assert.equal(windows.addedDays[windows.addedDays.length - 1], SERIES_LAST_DAY);
    assert.equal(windows.addedStartDay, SERIES_FIRST_DAY);

    // A different "now" moves the whole window: the 2026-11-15 issues leave the 30-day recall window.
    const later = buildReport({
      brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(Date.UTC(2027, 5, 1, 0, 0, 0)),
    });
    assert.equal(later.fact_graph.recall_30d.events, 0);
    assert.deepEqual(later.fact_graph.recall_30d.by_surface, []);
    assert.equal(later.fact_graph.extraction_30d.calls, 0);
    // …while the knowledge counts are lifetime, so they are unchanged.
    assert.deepEqual(later.fact_graph.active_by_method, EXPECTED.active_by_method);
  });

  it('an empty knowledge_recall yields zeros, not an error', () => {
    const report = buildReport({ brainDb: fixturePaths.noRecall, since: SINCE, generatedAt: new Date(NOW) });
    assert.deepEqual(report.fact_graph.recall_30d, { events: 0, distinct_facts: 0, used_sum: 0, by_surface: [] });
    assert.deepEqual(report.fact_graph.extraction_30d, { calls: 0, input_tokens: 0, output_tokens: 0 });
    // The knowledge side still answers normally.
    assert.deepEqual(report.fact_graph.active_by_method, EXPECTED.active_by_method);
    assert.equal(report.fact_graph.added_per_day_14d.length, 14);
  });

  it('a brain with no knowledge table yields zeros and empty arrays', () => {
    const report = buildReport({ brainDb: fixturePaths.noKnowledge, since: SINCE, generatedAt: new Date(NOW) });
    assert.deepEqual(report.fact_graph, {
      active_by_method: [],
      confirmed_more_than_once: 0,
      recall_30d: { events: 0, distinct_facts: 0, used_sum: 0, by_surface: [] },
      extraction_30d: { calls: 0, input_tokens: 0, output_tokens: 0 },
      added_per_day_14d: [],
    });
  });

  it('the brain is opened read-only', () => {
    const before = fs.statSync(fixturePaths.brain);
    buildReport({ brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW) });
    renderText(buildReport({ brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW) }));
    const run = runCli(['--brain', fixturePaths.brain, '--since', SINCE, '--json']);
    assert.equal(run.status, 0, run.stderr);
    const after = fs.statSync(fixturePaths.brain);
    assert.equal(after.size, before.size, 'the brain fixture must not grow or shrink');
    assert.equal(after.mtimeMs, before.mtimeMs, 'the brain fixture mtime must not move');

    const db = openReadonly(fixturePaths.brain);
    try {
      assert.equal(db.readonly, true, 'the handle the report uses must be read-only');
      let refused = null;
      try {
        db.prepare('INSERT INTO knowledge_recall (knowledge_id, surface, used, ts) VALUES (?,?,?,?)')
          .run('evil', 'automatic', 1, '2026-11-19 00:00:00');
      } catch (error) {
        refused = error;
      }
      assert.ok(refused, 'a write through the read-only handle must be refused');
    } finally {
      db.close();
    }
  });

  it('the section is in the JSON and the text output, and the CLI exits 0 on an empty recall ledgers', () => {
    const json = runCli(['--brain', fixturePaths.noRecall, '--since', SINCE, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(Object.keys(parsed).sort(), [...SECTIONS, 'since', 'generated_at'].sort());
    assert.deepEqual(parsed.fact_graph.recall_30d, { events: 0, distinct_facts: 0, used_sum: 0, by_surface: [] });

    const text = runCli(['--brain', fixturePaths.noRecall, '--since', SINCE]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^## fact_graph$/m);
    assert.match(text.stdout, /recall 30d: events=0 distinct_facts=0 used_sum=0/);
    assert.match(text.stdout, /extraction 30d: calls=0 input_tokens=0 output_tokens=0/);

    const seededText = renderText(buildReport({
      brainDb: fixturePaths.brain, since: SINCE, generatedAt: new Date(NOW),
    }));
    assert.match(seededText, /^## fact_graph$/m);
    assert.match(seededText, /confirmed more than once: 2/);
    assert.match(seededText, /recall 30d: events=5 distinct_facts=4 used_sum=3/);
    assert.match(seededText, /extraction 30d: calls=2 input_tokens=1500 output_tokens=300/);
    assert.match(seededText, /added per day \(14d\): 2026-11-06=1 /);
    assert.match(seededText, /2026-11-19=1/);

    // A brain source that is not there is the section's one `unavailable` shape (still printed, still
    // exit 0) — the module owns that line, so it is asserted here rather than in the bin's renderText.
    const missingBrain = path.join(TMP_ROOT, 'absent', 'brain.db');
    const missing = runCli(['--brain', missingBrain, '--since', SINCE]);
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /^## fact_graph$/m);
    assert.match(missing.stdout, /^  unavailable: missing$/m);
  });
});
