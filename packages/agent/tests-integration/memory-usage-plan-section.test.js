'use strict';

/**
 * The report's
 * `plan_telemetry` section — CTM's injection LEDGER (`memory_injections`) grouped by the
 * planner's own `plan_outcome`, with counts and p50/p95 `planner_ms`, plus the holdout's arm split.
 * Implemented across bin/memory-usage-plan-section.js (query, aggregation, printer) and
 * bin/memory-usage-report.js (registration, `--injections` discovery, wiring, one printed block).
 *
 *   Given a fixture ledger seeded with known rows, the section reports, per `plan_outcome`, the
 *          row count and the nearest-rank p50/p95 `planner_ms` hand-computed here; a NULL outcome lands
 *          in the `(none)` bucket; and `renderText` prints `## plan_telemetry` with those numbers.
 *          The `--injections` CLI flag prints the same report and exits 0.
 *   The holdout split is read off `arm`: `arm='shadow'` rows ARE the holdout turns and
 *          `inject_rows - shadow_rows` is the non-holdout count.
 *   Missing is NOT zero: no ledger path is `{unavailable: 'missing'}`, no table is `'table_missing'`,
 *          and a PRE-v85 ledger (no `plan_outcome` column) is `'plan_columns_missing'` — never zeros.
 *   Read-only: the fixture file is byte-identical after a run, the handle carries {readonly: true}, and
 *          a write through it is refused by SQLite.
 *   No text: the section selects codes, `arm` and `planner_ms` only, so a note id planted in the
 *          fixture's `note_ids_json` can never reach the rendered report.
 *
 * Everything runs against temp databases under os.tmpdir(); NOTHING here opens or writes a live
 * ~/.memda database, and the report's own CTM HTTP read is pointed at a LEASED dead port.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { SECTIONS, buildReport, renderText, openReadonly } = require('../bin/memory-usage-report');
const planSectionModule = require('../bin/memory-usage-plan-section');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');

const CLI = require.resolve('../bin/memory-usage-report.js');
const SINCE = '2026-11-10';
const NOT_RECORDED = 'not recorded';
// A LEASED port with nothing behind it, so the report's CTM reads can never dial a real service.
const CTM_BASE = `http://127.0.0.1:${pickPortNumber()}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'murp-'));

// The ledger DDL: v76's own CREATE TABLE, plus v85's two plan columns (packages/ctm/
// lib/migrations/v76-memory-injections.js, v85-memory-injection-plan.js). The PRE-v85 variant stops at
// v76's shape, which is what a CTM that has not taken v85 looks like.
const V76_COLUMNS = `
    receipt_id     TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    prompt_id      TEXT NOT NULL DEFAULT '',
    client         TEXT NOT NULL,
    arm            TEXT NOT NULL CHECK (arm IN ('inject','shadow')),
    outcome        TEXT NOT NULL CHECK (outcome IN ('selected','delivered','failed','withheld')),
    carrier_stage  TEXT NOT NULL DEFAULT 'selected',
    job_kind       TEXT,
    note_ids_json  TEXT NOT NULL,
    ranks_json     TEXT NOT NULL,
    scores_json    TEXT NOT NULL,
    notice_chars   INTEGER NOT NULL,
    elapsed_ms     INTEGER,
    holdout_u      REAL,
    at_ms          INTEGER NOT NULL,
    updated_at_ms  INTEGER NOT NULL`;
const LEDGER_DDL = `CREATE TABLE memory_injections (${V76_COLUMNS},
    plan_outcome   TEXT,
    planner_ms     INTEGER
  );`;
const PRE_V85_LEDGER_DDL = `CREATE TABLE memory_injections (${V76_COLUMNS});`;

// The report's own probe, re-declared because the bin file does not export it.
function tableExists(db, name) {
  const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

// A note id that must never surface in the report (only `plan_outcome` / `arm` / `planner_ms` are read).
const MARKER = 'PRIVATE-NOTE-ID-9d41';

// One ledger row, with every NOT NULL column filled so the fixture cannot pass on a schema accident.
function ledgerRow(over = {}) {
  return {
    receipt_id: 'rcpt', session_id: 'sess-1', prompt_id: 'turn-1', client: 'claude',
    arm: 'inject', outcome: 'selected', carrier_stage: 'selected', job_kind: 'code',
    note_ids_json: `["${MARKER}"]`, ranks_json: '[1]', scores_json: '[0.9]', notice_chars: 10,
    elapsed_ms: 3, holdout_u: null, at_ms: 1_700_000_000_000, updated_at_ms: 1_700_000_000_000,
    plan_outcome: null, planner_ms: null,
    ...over,
  };
}

function createLedger(file, rows, { ddl = LEDGER_DDL } = {}) {
  const db = new Database(file);
  try {
    db.exec(ddl);
    // The insert lists the columns the fixture's OWN schema carries, so the pre-v85 variant simply
    // leaves the two plan columns out instead of naming a column that does not exist.
    const columns = db.prepare('PRAGMA table_info(memory_injections)').all().map((row) => row.name);
    const insert = db.prepare(`INSERT INTO memory_injections (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`);
    for (const row of rows) insert.run(row);
  } finally {
    db.close();
  }
  return file;
}

const paths = {};

before(() => {
  // The seeded ledger: 7 inject rows (one per plan path) + 1 shadow sibling (the holdout turn that
  // delivered r3's lexical notes and recorded the planner's R ids).
  paths.ledger = createLedger(path.join(TMP_ROOT, 'task-manager.db'), [
    ledgerRow({ receipt_id: 'r1', plan_outcome: 'planned', planner_ms: 120 }),
    ledgerRow({ receipt_id: 'r2', plan_outcome: 'planned', planner_ms: 130 }),
    ledgerRow({ receipt_id: 'r3', plan_outcome: 'planned', planner_ms: 140 }),
    ledgerRow({ receipt_id: 'r3#shadow', arm: 'shadow', plan_outcome: 'planned', planner_ms: 140, notice_chars: 0, elapsed_ms: null }),
    ledgerRow({ receipt_id: 'r4', plan_outcome: 'declined' }),
    ledgerRow({ receipt_id: 'r5', plan_outcome: 'planner_off' }),
    ledgerRow({ receipt_id: 'r6', plan_outcome: 'fallback_timeout', planner_ms: 60000 }),
    ledgerRow({ receipt_id: 'r7' }), // written before v85: no plan telemetry at all
  ]);
  // A ledger from BEFORE v85: v76's own columns, no plan_outcome / planner_ms.
  paths.preV85 = createLedger(path.join(TMP_ROOT, 'task-manager-pre-v85.db'), [ledgerRow({ receipt_id: 'old' })], {
    ddl: PRE_V85_LEDGER_DDL,
  });
  // A ledger whose `memory_injections` table was never created.
  paths.empty = path.join(TMP_ROOT, 'task-manager-no-table.db');
  const empty = new Database(paths.empty);
  empty.exec('CREATE TABLE unrelated (id TEXT)');
  empty.close();
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('the plan_telemetry section over CTM\'s injection ledger', () => {
  it('counts and nearest-rank p50/p95 planner_ms per plan_outcome, hand-computed', () => {
    const db = openReadonly(paths.ledger);
    try {
      const section = planSectionModule.planSection(db, { tableExists });
      assert.equal(section.table, 'memory_injections');
      assert.equal(section.truncated, false);
      assert.deepEqual(section.counts, {
        rows_total: 8,
        inject_rows: 7,
        shadow_rows: 1,
        holdout_turns: 1,
        non_holdout_turns: 6,
        plan_rows: 7,
        no_plan_rows: 1,
      });
      // count desc, then outcome asc. `planned` carries 120/130/140/140 -> p50 = 130 (rank 2 of 4),
      // p95 = 140 (rank 4 of 4); a single sample is its own p50 and p95; an empty set is null.
      assert.deepEqual(section.by_outcome, [
        { outcome: 'planned', rows: 4, planner_ms: { p50: 130, p95: 140 } },
        { outcome: '(none)', rows: 1, planner_ms: { p50: null, p95: null } },
        { outcome: 'declined', rows: 1, planner_ms: { p50: null, p95: null } },
        { outcome: 'fallback_timeout', rows: 1, planner_ms: { p50: 60000, p95: 60000 } },
        { outcome: 'planner_off', rows: 1, planner_ms: { p50: null, p95: null } },
      ]);
    } finally {
      db.close();
    }
  });

  it('renderText prints ## plan_telemetry with the counts and the p50/p95 pair', () => {
    const report = buildReport({ brainDb: null, telemetryDb: null, injections: paths.ledger, since: SINCE });
    const text = renderText(report);
    assert.ok(SECTIONS.includes('plan_telemetry'), 'plan_telemetry is a report section');
    const block = text.slice(text.indexOf('## plan_telemetry'));
    assert.match(block, /rows 8: with_plan=7 no_plan=1/);
    assert.match(block, /holdout: shadow_rows=1 non_holdout_rows=6/);
    assert.match(block, /by plan_outcome:/);
    assert.match(block, /planned\s+4\s+130\/140/);
    assert.match(block, /declined\s+1\s+not recorded/);
    assert.match(block, /fallback_timeout\s+1\s+60000\/60000/);
    assert.match(block, /\(none\)\s+1\s+not recorded/);
    assert.match(block, /planner_off\s+1\s+not recorded/);
    // Exactly one header per section, in SECTIONS order (the report's own contract).
    assert.deepEqual(text.match(/^## .*$/gm), SECTIONS.map((name) => `## ${name}`));
  });

  it('the section reads CODES only: no note id from the fixture can reach the report', () => {
    const report = buildReport({ brainDb: null, telemetryDb: null, injections: paths.ledger, since: SINCE });
    assert.equal(renderText(report).includes(MARKER), false);
    assert.equal(JSON.stringify(report).includes(MARKER), false);
  });

  it('a pre-v85 ledger (no plan_outcome column) degrades to plan_columns_missing, never zeros', () => {
    const db = openReadonly(paths.preV85);
    try {
      assert.deepEqual(planSectionModule.planSection(db, { tableExists }), { unavailable: 'plan_columns_missing' });
    } finally {
      db.close();
    }
  });

  it('a missing table and a missing path degrade to table_missing / missing', () => {
    const db = openReadonly(paths.empty);
    try {
      assert.deepEqual(planSectionModule.planSection(db, { tableExists }), { unavailable: 'table_missing' });
      assert.deepEqual(planSectionModule.planSection(null, { tableExists }), { unavailable: 'missing' });
    } finally {
      db.close();
    }
  });

  it('the printer renders the degraded shape on its own line, like every other section', () => {
    assert.deepEqual(
      planSectionModule.renderPlanSection({ unavailable: 'table_missing' }, { NOT_RECORDED }),
      ['  unavailable: table_missing'],
    );
  });

  it('read-only: the fixture is byte-identical after a run and a write through the handle is refused', () => {
    const before = fs.statSync(paths.ledger);
    const db = openReadonly(paths.ledger);
    try {
      assert.equal(db.readonly, true, 'the handle is opened {readonly: true}');
      assert.throws(() => db.prepare("INSERT INTO memory_injections (receipt_id, session_id, client, arm, outcome, note_ids_json, ranks_json, scores_json, notice_chars, at_ms, updated_at_ms) VALUES ('x','s','c','inject','selected','[]','[]','[]',0,0,0)").run(),
        /readonly|attempt to write/i);
    } finally {
      db.close();
    }
    renderText(buildReport({ brainDb: null, telemetryDb: null, injections: paths.ledger, since: SINCE }));
    const after = fs.statSync(paths.ledger);
    assert.equal(after.size, before.size, 'no byte was appended');
    assert.equal(after.mtimeMs, before.mtimeMs, 'no write touched the file');
  });

  it('the --injections CLI flag prints the same numbers and exits 0', () => {
    const run = spawnSync(process.execPath, [CLI, '--injections', paths.ledger, '--since', SINCE, '--ctm', CTM_BASE], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## plan_telemetry/);
    assert.match(run.stdout, /rows 8: with_plan=7 no_plan=1/);
    assert.match(run.stdout, /planned\s+4\s+130\/140/);
    const json = spawnSync(process.execPath, [CLI, '--injections', paths.ledger, '--since', SINCE, '--ctm', CTM_BASE, '--json'], { encoding: 'utf8' });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.plan_telemetry.counts.rows_total, 8);
    assert.deepEqual(parsed.plan_telemetry.by_outcome[0], { outcome: 'planned', rows: 4, planner_ms: { p50: 130, p95: 140 } });
  });

  it('a run with no ledger path degrades the section to missing and still exits 0', () => {
    const report = buildReport({ brainDb: null, telemetryDb: null, since: SINCE });
    assert.deepEqual(report.plan_telemetry, { unavailable: 'missing' });
    assert.doesNotThrow(() => renderText(report));
  });
});
