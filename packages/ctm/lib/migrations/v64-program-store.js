'use strict';

// The Super
// Agent program store — programs, program_lanes, program_reports, program_members, program_rulings,
// program_events and program_grants (the owner's go for one irreversible action), plus
// session_asks (session-to-session ask/reply) and program_watches (the /sa watch list).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this change ships these tables exactly the
// way v62-session-edit-paths.js and v63-machine-self-outbound-only.js do: the DDL lives in
// lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and lib/storage/program-store.js reaches it on first use
// through its ensureOnce(). Nothing calls this module at boot; a database that never runs a program
// never grows a program table.
//
// DOMAIN. Every table is classified 'core' in lib/db-domain-tables.js: the hub's program state sits
// beside the ctm_sessions/machines rows it names, so one core handle serves the whole feature. The
// table names are therefore declared here and this file is a SCHEMA_SOURCE_FILE
// (lib/db-schema-source-files.js) — domain-tagging-gate's Gate 2a-full requires the two lists to
// agree in both directions.
//
// RETENTION. program_members is keyed by ctm_session_id, so it is also a CORE_CLEANUP_TABLES entry
// in lib/delete-ctm-session-saga.js: retiring a session must not leave a membership row that would
// keep answering for an id no session owns. The other tables are program-scoped, not
// session-scoped (they merely reference a session id), and are never swept by session deletion —
// program_grants included: it is keyed by its own id, so a dead lane's grant is revoked or expires,
// never silently orphaned by a session sweep.
//
// Idempotent by construction: every statement is IF NOT EXISTS, so a re-run (a restored snapshot, a
// partially upgraded file, or a database that already took this step) writes nothing.

const PROGRAM_STORE_DDL = `
    CREATE TABLE IF NOT EXISTS programs (
      id                TEXT PRIMARY KEY,
      slug              TEXT NOT NULL UNIQUE,
      title             TEXT NOT NULL,
      em_ctm_session_id TEXT NOT NULL,
      charter_json      TEXT NOT NULL,
      charter_version   INTEGER NOT NULL DEFAULT 1,
      state             TEXT NOT NULL CHECK (state IN ('active','paused','ended')),
      created_at        TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT
    );

    CREATE TABLE IF NOT EXISTS program_lanes (
      ticket_id         TEXT PRIMARY KEY,
      program_id        TEXT NOT NULL REFERENCES programs(id),
      slug              TEXT NOT NULL,
      title             TEXT NOT NULL,
      lane_class        TEXT NOT NULL CHECK (lane_class IN ('design','risky','owner_facing','implementation','fanout','mechanical')),
      why_session       TEXT NOT NULL CHECK (why_session IN ('owner_conversation','multi_wp','repo_home')),
      scope_md          TEXT NOT NULL,
      source_md         TEXT NOT NULL,
      repo_root         TEXT NOT NULL,
      ctm_session_id    TEXT,
      machine_id        TEXT,
      harness           TEXT CHECK (harness IN ('claude-code','codex-cli')),
      model_choice_json TEXT NOT NULL,
      placement_json    TEXT,
      waiting_on_json   TEXT,
      stall_count       INTEGER NOT NULL DEFAULT 0,
      delivery_error    TEXT,
      ended_json        TEXT,
      created_at        TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (program_id, slug)
    );

    CREATE TABLE IF NOT EXISTS program_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL REFERENCES program_lanes(ticket_id),
      ctm_session_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('progress','waiting','ready','blocked','failed','dropped')),
      summary TEXT NOT NULL, question TEXT, waiting_on_json TEXT, landing_job_id TEXT,
      push_json TEXT,
      at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS program_members (
      ctm_session_id TEXT PRIMARY KEY,
      program_id     TEXT NOT NULL REFERENCES programs(id),
      role           TEXT NOT NULL CHECK (role IN ('em','tl')),
      ticket_id      TEXT,
      rulings_seen_version INTEGER NOT NULL DEFAULT 0,
      joined_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS program_rulings (
      id            TEXT PRIMARY KEY,
      scope         TEXT NOT NULL,
      version       INTEGER NOT NULL,
      text_verbatim TEXT NOT NULL,
      said_at       TEXT NOT NULL, said_in_session TEXT,
      revoked_at    TEXT
    );

    CREATE TABLE IF NOT EXISTS program_events (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      program_id         TEXT NOT NULL,
      target_ctm_session_id TEXT NOT NULL,
      kind               TEXT NOT NULL,
      payload_json       TEXT NOT NULL,
      state              TEXT NOT NULL CHECK (state IN ('pending','delivered','target_gone')),
      attempt_count      INTEGER NOT NULL DEFAULT 0,
      next_retry_at_ms   INTEGER NOT NULL,
      lease_owner        TEXT, lease_expires_at_ms INTEGER,
      last_error         TEXT,
      created_at_ms      INTEGER NOT NULL, delivered_at_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS program_events_due ON program_events(state, next_retry_at_ms);
    CREATE INDEX IF NOT EXISTS program_lanes_program ON program_lanes(program_id, ended_json);
    CREATE INDEX IF NOT EXISTS program_members_program ON program_members(program_id);

    -- The owner's grant — one go for ONE irreversible action, scoped by action,
    -- target, grantee lane, expiry and uses. Keyed by id, NOT by session: a grant outlives the row
    -- of the session that asked for it, and lib/program/grants.js checks it against the grantee.
    CREATE TABLE IF NOT EXISTS program_grants (
      id                  TEXT PRIMARY KEY,
      program_id          TEXT NOT NULL REFERENCES programs(id),
      grantee_session_id  TEXT NOT NULL,
      requested_by        TEXT NOT NULL,
      action              TEXT NOT NULL CHECK (action IN ('git_push','npm_publish','restart_primary','other')),
      target_json         TEXT NOT NULL,
      quote               TEXT NOT NULL DEFAULT '',
      state               TEXT NOT NULL CHECK (state IN ('pending','active','consumed','expired','revoked','denied')),
      attestation_json    TEXT,
      expires_at          TEXT NOT NULL,
      max_uses            INTEGER NOT NULL DEFAULT 1,
      consumed_uses       INTEGER NOT NULL DEFAULT 0,
      result_json         TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS program_grants_grantee ON program_grants(grantee_session_id, state);

    -- The program BATCH — the lanes that hand in together so ONE integrator
    -- commit runs ONE gate. A batch opens on the first hand-in of a program whose open
    -- batch is gone, and closes_at = first hand-in + BATCH_WAIT_MIN (lib/program/batch.js).
    -- base_sha/commit_sha/followup_sha/landing_job_id/gate_run_id/attempt are the batch row's columns:
    -- The batch row only ever writes state, closed_reason and updated_at. evidence_json is the integrator's: the
    -- integrator records the hand-in spread and the batch size there beside the
    -- generators it ran and the members it ejected.
    CREATE TABLE IF NOT EXISTS program_batches (
      id             TEXT PRIMARY KEY,
      program_id     TEXT NOT NULL REFERENCES programs(id),
      state          TEXT NOT NULL CHECK (state IN ('open','closed','integrating','gating','landing','landed','failed')),
      opened_at      TEXT NOT NULL,
      closes_at      TEXT NOT NULL,
      closed_reason  TEXT,
      base_sha       TEXT,
      commit_sha     TEXT,
      followup_sha   TEXT,
      landing_job_id TEXT,
      gate_run_id    TEXT,
      attempt        INTEGER NOT NULL DEFAULT 0,
      evidence_json  TEXT,
      updated_at     TEXT NOT NULL
    );

    -- One row per lane that handed in. paths_json is the lane's changed paths and precheck_json
    -- its pre-check receipt ({command, verdict, receipt_path}); hand-in ORDER is the insertion
    -- order, which is what the integrator merges in. handed_in_at is the batch's clock reading
    -- for the hand-in spread (last - first); the rowid already orders the batch.
    CREATE TABLE IF NOT EXISTS program_batch_members (
      batch_id      TEXT NOT NULL REFERENCES program_batches(id),
      ticket_id     TEXT NOT NULL REFERENCES program_lanes(ticket_id),
      branch        TEXT NOT NULL,
      tip           TEXT NOT NULL,
      base          TEXT NOT NULL,
      paths_json    TEXT NOT NULL,
      precheck_json TEXT NOT NULL,
      state         TEXT NOT NULL CHECK (state IN ('pending','merged','ejected','landed')),
      eject_reason  TEXT,
      handed_in_at  TEXT,
      PRIMARY KEY (batch_id, ticket_id)
    );

    CREATE INDEX IF NOT EXISTS program_batches_program ON program_batches(program_id, state);

    -- Session ask/reply: one row
    -- per ask BETWEEN SESSIONS — the request/response record every CTM session (Claude or Codex) can
    -- write through the program event queue. program_id has no FK here (the queue column carries the
    -- constant 'session-asks'), so an ask outlives any program. The state machine is:
    -- queued -> delivered -> answered | needs_owner | declined | unanswered | expired.
    CREATE TABLE IF NOT EXISTS session_asks (
      id                    TEXT PRIMARY KEY,
      from_ctm_session_id   TEXT NOT NULL,
      to_ctm_session_id     TEXT NOT NULL,
      question              TEXT NOT NULL,
      state                 TEXT NOT NULL CHECK (state IN ('queued','delivered','answered','needs_owner','declined','unanswered','expired')),
      answer                TEXT,
      ask_event_id          INTEGER, reply_event_id INTEGER,
      created_at_ms         INTEGER NOT NULL, delivered_at_ms INTEGER,
      expires_at_ms         INTEGER NOT NULL, settled_at_ms INTEGER);

    CREATE INDEX IF NOT EXISTS session_asks_to   ON session_asks(to_ctm_session_id, state);
    CREATE INDEX IF NOT EXISTS session_asks_from ON session_asks(from_ctm_session_id, state);

    -- program_watches: the sa
    -- watch list — a program the owner handed a session to, WITHOUT making it a member. There is no
    -- role/ticket column on purpose: a watch is not membership, so program_members and the
    -- push-guard are never touched by it. One row per (program, session); removed_at is the soft
    -- delete, and re-adding a removed row clears it (owner_quote carries the owner's own words).
    CREATE TABLE IF NOT EXISTS program_watches (
      program_id     TEXT NOT NULL REFERENCES programs(id),
      ctm_session_id TEXT NOT NULL,
      owner_quote    TEXT NOT NULL,
      added_at       TEXT NOT NULL,
      removed_at     TEXT,
      PRIMARY KEY (program_id, ctm_session_id)
    );

    CREATE INDEX IF NOT EXISTS program_watches_session ON program_watches(ctm_session_id);
`;

// The two columns this store gained after the first databases were already
// created. `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that exists, so the ensure
// also reconciles these by name — ensure-only, never a rewrite, and never a ladder step (the ladder
// is frozen at v61; see the module header).
//
// `program_reports.push_json` is the
// third such column — the READY report's push target ({remote_url, ref, sha}, written by
// lib/storage/program-store.js#programReportAppend and read back by lib/program/report.js#
// listReadyPushTargets). Same ensure-only path: an install that already ran a program gains the column
// on its next program write, and a database whose reports table predates it simply answers "no READY
// push targets" (the feature degrades to the owner's click card, never to an acceptance).
//
// `program_reports.
// unverified_ready` is the fourth — the DERIVED "this `ready` carried nothing a machine could check"
// flag lib/program/report.js computes (no landing job, no push target, nothing saying the tip is on
// main) and lib/storage/program-store.js#programReportAppend writes. Same ensure-only path: an install
// that already ran a program gains the column on its next program write, and a database whose reports
// table predates it keeps appending (the flag degrades to absent, exactly as push_json does) rather
// than failing a report on a missing column.
//
// Items 2/3/6: the
// DEFINITION OF DONE at handoff adds three more, and all three take this same path —
//   * `program_lanes.done_criteria_json`   `[{id:'C1', text:'…'}]`, the EM's lines in order (written by
//     lib/program/lane-create.js through `programLaneCreate`/`programLaneUpdate`);
//   * `program_reports.criteria_json`      `[{id, met, evidence}]`, what a report mapped (written by
//     lib/program/report.js through `programReportAppend`);
//   * `program_reports.criteria_ack`       1 when the lane's first report played the criteria back.
// The reads/shape live in lib/storage/program-criteria-store.js (`readLaneCriteria`,
// `readLaneCriteriaReports`), which answers `[]` for a database that predates them: the board shows a
// lane with no criteria rather than failing, exactly as it does for `push_json` above.
const ENSURE_ONLY_COLUMNS = Object.freeze([
  ['program_batches', 'evidence_json', 'TEXT'],
  ['program_batch_members', 'handed_in_at', 'TEXT'],
  ['program_reports', 'push_json', 'TEXT'],
  ['program_reports', 'unverified_ready', 'INTEGER'],
  ['program_lanes', 'done_criteria_json', 'TEXT'],
  ['program_reports', 'criteria_json', 'TEXT'],
  ['program_reports', 'criteria_ack', 'INTEGER'],
  // Clause 2: the read-only
  // review worker's verdict — {verdict, findings[], at, worker_ctm_session_id, report_id} — recorded on
  // the lane, read by lib/program/lane-evidence-readers.js#createReadLaneReview and published as
  // `lane.evidence.review`. Ensure-only, like the criteria pair above: the column is added on first use
  // and nothing here runs at boot.
  ['program_lanes', 'review_json', 'TEXT'],
  // The program's
  // publication hold — `{"held":true,"at":"<ISO>","by_session":"<id>","reason":"<≤500 chars>"}`, or the
  // same object with `held:false`. The EM sets/releases it; the landing guard reads it. Ensure-only,
  // like every column above: a database whose `programs` table predates it keeps reading as "not held"
  // (lib/program/publication-hold.js#readPublicationHold answers `{held:false}` on a missing column)
  // and gains the column on the next program write, rather than failing at boot.
  ['programs', 'publication_hold_json', 'TEXT'],
  // The program
  // MEMBER's machine id — the second pointer a re-mint must move beside `program_lanes.machine_id`
  // (lib/storage/hub-role-store.js#PROGRAM_MACHINE_POINTER_COLUMNS, moved by `rekeyProgramMachines`).
  // v64's `program_members` DDL predates it, so it takes the same ensure-only path as every column
  // above: a database whose `program_members` predates the column gains it on its next program write,
  // and the re-key's own column guard skips the table until then (never an error on a missing column).
  ['program_members', 'machine_id', 'TEXT'],
]);

function ensureColumns(db) {
  for (const [table, column, type] of ENSURE_ONLY_COLUMNS) {
    const present = db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
    if (!present) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

// The idempotent schema ensure. The ONLY caller is lib/storage/program-store.js, once per db handle.
function ensureProgramStoreSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROGRAM_STORE_DDL);
  ensureColumns(db);
  return db;
}

module.exports = { ensureProgramStoreSchema, PROGRAM_STORE_DDL, ENSURE_ONLY_COLUMNS };
