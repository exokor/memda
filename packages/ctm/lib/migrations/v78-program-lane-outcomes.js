'use strict';

// The lane OUTCOME LEDGER —
// exactly ONE row per ended program lane, holding the strict label, the closed-set failure codes,
// the EM's `drop_cause`, the observed needs and the counts the label was computed from.
//
// WHY A NEW TABLE (and not a column on program_lanes). The ledger is a DERIVED record with its own
// reader (`bin/lead-scorecard.js`'s lane table, and the home job that will read it through the
// population layer), its own key (`ticket_id`) and its own recomputation rule: the backfill
// (`bin/lane-outcomes-backfill.js`) writes the same row over every ended lane. A JSON column on
// `program_lanes` would put a second, unrelated reader on a row that already carries five JSON columns
// (`placement_json`, `waiting_on_json`, `model_choice_json`, `ended_json`, `brief_json`); the ledger is
// one more FACT, so it gets one row of its own.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v64 for this
// release line (packages/shared/release-schema.json `domains.ctm.versions`), so a new table cannot add a step to
// it: the recent vNN modules (v62-session-edit-paths, v70-owner-questions, v71-oneoff-attempts,
// v72-turn-routes, v74-session-groups, v75-lead-model-pin-scans, v76-memory-injections) are all
// ensure-only and created by their own store/feature module the first time it touches a handle.
// lib/migrations/** is the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json), so the text lives here and lib/program/lane-outcome.js calls
// it on its first write. A database that never ends a lane never grows the table.
//
// DOMAIN. `program_lane_outcomes` is classified 'core' in lib/db-domain-tables.js, exactly like the
// `program_lanes` rows its `ticket_id` references — same file, same domain (v64's header: the hub's
// program state sits beside the `ctm_sessions` rows it names).
//
// PRIMARY KEY ticket_id: the key fixes the row per LANE, and the lane is the unit of the label — a
// recomputation (a second end path, a backfill re-run) updates its own row rather than stacking one.
//
// `settled` (0/1) — WHY A ROW CAN BE RE-WRITTEN AT ALL. A lane ends as soon as its turn is over, but its
// landing jobs are frequently still queued or running at that moment (the landing queue is asynchronous
// and a gate can take an hour). A label computed then would call the lane `unmeasured`/`not_delivered`
// forever, even though it lands five minutes later. So the row records whether the lane's landing story
// is FINISHED: `settled = 1` means the lane ended AND none of its landing jobs is in a non-terminal
// state (`lib/landing/queue.js#TERMINAL_STATES`). An unsettled row always carries the `unmeasured` label
// (`labelFor`'s `landingPending` fact), and `lib/program/lane-outcome.js#refreshUnsettledLaneOutcomes`
// recomputes the unsettled rows later — from the ledger's own queue files, never from a second opinion.
//
// Idempotent by construction: `CREATE TABLE IF NOT EXISTS`, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.

const PROGRAM_LANE_OUTCOMES_DDL = `
    CREATE TABLE IF NOT EXISTS program_lane_outcomes (
      ticket_id      TEXT PRIMARY KEY REFERENCES program_lanes(ticket_id),
      machine_id     TEXT NOT NULL,
      role           TEXT NOT NULL CHECK (role IN ('tl')),
      harness        TEXT,
      model          TEXT,
      route          TEXT,
      lane_class     TEXT NOT NULL,
      work_shape     TEXT,
      needs_declared TEXT NOT NULL DEFAULT '[]',
      needs_observed TEXT NOT NULL DEFAULT '[]',
      label          TEXT NOT NULL CHECK (label IN ('delivered','not_delivered','unmeasured')),
      failure_codes  TEXT NOT NULL DEFAULT '[]',
      drop_cause     TEXT,
      model_history  TEXT NOT NULL DEFAULT '[]',
      rule_ids       TEXT NOT NULL DEFAULT '[]',
      choice_source  TEXT,
      counts_json    TEXT NOT NULL DEFAULT '{}',
      ended_at       TEXT NOT NULL,
      computed_at    TEXT NOT NULL,
      settled        INTEGER NOT NULL DEFAULT 0
    );
`;

// The idempotent schema ensure. The ONLY caller is lib/program/lane-outcome.js#recordLaneOutcome, once
// per db handle. A getDb that is missing is a programming error and throws (never a silent no-op that
// would leave the ledger uncreated and every later write failing).
function ensureProgramLaneOutcomesSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROGRAM_LANE_OUTCOMES_DDL);
  return db;
}

module.exports = {
  ensureProgramLaneOutcomesSchema,
  PROGRAM_LANE_OUTCOMES_DDL,
};
