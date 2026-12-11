#!/usr/bin/env node
'use strict';

// The ONE-SHOT
// backfill for program lanes adopted BEFORE the adopt path recorded a model.
//
// Why it exists. Previously the adopt path passed no `model_choice` at all, so
// `programAdoptRemote`/`programLaneCreate` stored `{}` (`program-peer-store.js:56`) — most lanes
// carried no model, which made them invisible to the rule, to the board's tier label and to the
// per-tier cost table. The live fix records the choice from now on; this tool fills the rows already
// written.
//
//   node bin/lane-model-backfill.js [--data-dir <dir>] [--db <core.db>] [--write] [--json]
//
//   * READ-ONLY by default: it opens the store read-only, prints the plan (one line per row) and
//     writes nothing. `--write` applies the plan through the store's OWN lane writer
//     (`programLaneUpdate` — there is no second `model_choice_json` writer).
//   * A row is a CANDIDATE exactly when its stored choice names neither a tier nor a model (`{}`, or
//     an empty string). A row that already records a choice is never touched — this tool is
//     idempotent, and re-running it after a `--write` prints `0 candidates`.
//   * The choice it writes is `lib/program/lane-create.js#adoptedChoiceFor` — the SAME function the
//     live adopt path calls — so a backfilled row and a freshly adopted one can never disagree.
//
// The database is NEVER named on the command line in production use: run it on the host that owns the
// store, without `--write` first, and read the plan.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getDataDir } = require('../lib/data-dir');
const { createProgramStore } = require('../lib/storage/program-store');
const { adoptedChoiceFor } = require('../lib/program/lane-create');

const USAGE = 'usage: node bin/lane-model-backfill.js [--data-dir <dir>] [--db <core.db>] [--write] [--json]';
const EMPTY_CHOICE_RE = /^\s*\{\s*\}\s*$/;

function parseArgs(argv) {
  const args = { dataDir: '', dbPath: '', write: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index]);
    if (token === '--write') args.write = true;
    else if (token === '--json') args.json = true;
    else if (token === '--data-dir') args.dataDir = String(argv[index += 1] || '');
    else if (token === '--db') args.dbPath = String(argv[index += 1] || '');
    else if (token === '--help' || token === '-h') args.help = true;
    else throw new Error(`unknown argument: ${token}\n${USAGE}`);
  }
  return args;
}

/** The core.db this run reads: `--db`, else `<data-dir>/core.db`. */
function resolveCoreDbPath(args) {
  if (args.dbPath) return path.resolve(args.dbPath);
  return path.join(path.resolve(args.dataDir || getDataDir()), 'core.db');
}

/**
 * Is this lane row one the backfill may fill? TRUE only for a choice that names neither a tier nor a
 * model — an empty `{}` (what the adopt path wrote) or a non-object. A row that records a
 * choice is left EXACTLY as it is (idempotence, and never a rewrite of a verdict).
 * @param {string|null|undefined} modelChoiceJson the stored `model_choice_json`
 * @returns {boolean}
 */
function needsModelChoice(modelChoiceJson) {
  const raw = modelChoiceJson === null || modelChoiceJson === undefined ? '' : String(modelChoiceJson);
  if (!raw.trim() || EMPTY_CHOICE_RE.test(raw)) return true;
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { return true; /* expected: an unreadable column is a row with no choice */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  return !parsed.tier && !parsed.model;
}

/**
 * The PURE half: which rows the backfill fills, and with what. No db, no clock, no I/O — the caller
 * injects `choiceFor(row)`, which in production is `adoptedChoiceFor` over the row's own session.
 *
 * @param {Array<{ticket_id:string, model_choice_json?:string|null, ctm_session_id?:string|null}>} rows
 * @param {{choiceFor:Function}} deps `choiceFor(row) -> {modelChoice, harness}`
 * @returns {Array<{ticket_id:string, ctm_session_id:string|null, model_choice:object, harness:string}>}
 */
function planLaneModelBackfill(rows, deps = {}) {
  if (typeof deps.choiceFor !== 'function') throw new TypeError('planLaneModelBackfill: deps.choiceFor is required');
  const plan = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!needsModelChoice(row.model_choice_json)) continue;
    const { modelChoice, harness } = deps.choiceFor(row) || {};
    if (!modelChoice) continue;
    plan.push({
      ticket_id: String(row.ticket_id),
      ctm_session_id: row.ctm_session_id === undefined || row.ctm_session_id === null ? null : String(row.ctm_session_id),
      harness: harness || '',
      model_choice: modelChoice,
    });
  }
  return plan;
}

/** The `program_lanes` rows the backfill reads, or [] when this store has no program table. */
function readLaneRows(db) {
  try {
    return db.prepare(`SELECT ticket_id, program_id, slug, lane_class, harness, ctm_session_id, model_choice_json
        FROM program_lanes ORDER BY created_at ASC, ticket_id ASC`).all();
  } catch {
    return []; /* expected: a core.db with no program store (a CTM that never ran a program) */
  }
}

function programOf(db, programId) {
  try {
    const row = db.prepare('SELECT id, title, charter_json FROM programs WHERE id = ?').get(String(programId));
    if (!row) return null;
    let charter = {};
    try { charter = JSON.parse(row.charter_json || '{}') || {}; } catch { charter = {}; /* expected: a torn charter is an empty one */ }
    return { id: row.id, title: row.title || '', charter };
  } catch {
    return null; /* expected: no programs table — the lane's verdict is then computed without a charter */
  }
}

/** The production `choiceFor`: the adopt path's own builder, over the row's program + session. */
function makeChoiceFor(db) {
  const programs = new Map();
  return (row) => {
    const programId = String(row.program_id || '');
    if (!programs.has(programId)) programs.set(programId, programOf(db, programId));
    return adoptedChoiceFor({
      db,
      program: programs.get(programId),
      programId,
      sessionId: row.ctm_session_id,
      laneSlug: row.slug,
      laneClass: row.lane_class,
      harness: row.harness,
      // The settings seam is deliberately absent: this tool has no CTM settings reader, so Q1 reads
      // the policy row's DEFAULT (fail closed to today's rule) — never a widened tier.
      deps: {},
      staffingDeps: {},
    });
  };
}

/** One printable line per planned row: the lane, its session and the model the session runs. */
function renderPlan(plan) {
  return plan.map((row) => `${row.ticket_id}  session=${row.ctm_session_id || '(none)'}  `
    + `tier=${row.model_choice.tier}  model=${row.model_choice.model || '(unknown)'}  `
    + `route=${row.model_choice.route || 'native'}  refusals=[${(row.model_choice.refusals || []).join(',')}]`);
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  const dbPath = resolveCoreDbPath(args);
  // A missing store is a refusal, never a fresh empty database: SQLite would happily CREATE the file
  // and this run would then report "0 lanes read" against a store that does not exist.
  if (!fs.existsSync(dbPath)) throw new Error(`no such store: ${dbPath}`);
  // READ-ONLY unless --write: the plan is safe to run against the real store, and running it is the
  // way to see what a --write would do.
  const db = new Database(dbPath, { readonly: !args.write });
  try {
    const rows = readLaneRows(db);
    const plan = planLaneModelBackfill(rows, { choiceFor: makeChoiceFor(db) });
    if (args.write && plan.length) {
      const store = createProgramStore({ getCoreDb: () => db });
      const at = new Date().toISOString();
      for (const row of plan) {
        store.mutate('programLaneUpdate', {
          ticketId: row.ticket_id, modelChoiceJson: JSON.stringify(row.model_choice), updatedAt: at,
        });
      }
    }
    const summary = {
      db: dbPath, write: args.write, lanes: rows.length, candidates: plan.length, plan,
    };
    if (args.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    else {
      process.stdout.write(`lane-model-backfill  ${dbPath}  (${args.write ? 'WRITE' : 'read-only'})\n`);
      for (const line of renderPlan(plan)) process.stdout.write(`  ${line}\n`);
      process.stdout.write(`${rows.length} lane(s) read, ${plan.length} candidate(s)`
        + `${args.write ? ' written' : ' (pass --write to apply)'}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

module.exports = {
  parseArgs, resolveCoreDbPath, needsModelChoice, planLaneModelBackfill, readLaneRows, programOf, makeChoiceFor, renderPlan, run, USAGE,
};

if (require.main === module) {
  run(process.argv.slice(2))
    .then(() => { process.exitCode = 0; })
    .catch((error) => {
      process.stderr.write(`lane-model-backfill: ${(error && error.stack) || error}\n${USAGE}\n`);
      process.exitCode = 1;
    });
}
