#!/usr/bin/env node
'use strict';

// The writing-knowledge inventory — one line per store with `rows`, `live` and `newest`,
// the writing notes by surface/origin/status, the writing-rules job's last run, and (with --ctm)
// the turn-route ledger's counts.
//
//   node packages/agent/bin/writing-inventory.js --brain <brain.db> [--ctm <task-manager.db>] [--json]
//
// READ-ONLY, ALWAYS. Both files are opened through bin/memory-usage-report.js's exported
// `openReadonly` — `{readonly:true, fileMustExist:true, timeout:0}` (the bin/router-eval.js
// pattern) — and no PRAGMA is ever run, so journal_mode is never changed and neither file's bytes
// move. A missing table or column prints `-`; it is never an error.
//
// The opener lives HERE, not in lib/writing-inventory.js: that module only reads through a handle
// its caller opened, which keeps it off the stabilization registry's sqlite-writer surface list
// (release/ownership-registry.json).
//
// PRINTS NO ROW TEXT. Counts, keys, statuses, dates and list names only — never a note's
// summary/body/object or a message's content.
//
// Exit 0 covers every degraded section; a missing/unusable --brain is the only usage error (exit 2).

const { openReadonly } = require('./memory-usage-report');
const {
  collectBrainInventory,
  collectCtmInventory,
  renderInventoryText,
  tableExists,
  columnsOf,
  countRows,
  scalarOf,
  groupCounts,
  jsonPath,
  EMPTY_WRITING_NOTES,
} = require('../lib/writing-inventory');

const EXIT = { ok: 0, usage: 2 };
const USAGE = 'usage: node packages/agent/bin/writing-inventory.js --brain <brain.db> [--ctm <task-manager.db>] [--json]';

// An agent-memory note of type 'writing' is one agent-memory row whose
// metadata_json.agent_memory carries `type`. That table is read only from the storage layer, so its
// single query lives HERE (see the lib module header) and its result is injected into
// collectBrainInventory as `writingNotes`. The type does not exist on this branch yet, so the count
// is 0 — the query must not fail either way, and a missing table/column degrades to `-`.
const WRITING_NOTE_TYPE = 'writing';

/** The writing-notes section: rows/live/newest plus the surface, origin and status breakdowns. */
function writingNoteStats(db) {
  if (!db || typeof db.prepare !== 'function' || !tableExists(db, 'knowledge')) return EMPTY_WRITING_NOTES;
  const columns = columnsOf(db, 'knowledge') || new Set();
  const has = (name) => columns.has(name);
  if (!has('metadata_json')) return EMPTY_WRITING_NOTES;
  const typeWhere = `${jsonPath('metadata_json', '$.agent_memory.type')} = '${WRITING_NOTE_TYPE}'`;
  const group = (path) => groupCounts(db,
    `SELECT COALESCE(${jsonPath('metadata_json', path)}, '-') AS k, COUNT(*) AS n FROM knowledge WHERE ${typeWhere} GROUP BY k ORDER BY n DESC, k`);
  return {
    rows: countRows(db, `SELECT COUNT(*) AS n FROM knowledge WHERE ${typeWhere}`),
    live: has('status') ? countRows(db, `SELECT COUNT(*) AS n FROM knowledge WHERE ${typeWhere} AND status = 'active'`) : null,
    newest: has('last_confirmed') ? scalarOf(db, `SELECT MAX(last_confirmed) AS v FROM knowledge WHERE ${typeWhere}`) : null,
    surface: group('$.agent_memory.applies_to.surface'),
    origin: group('$.agent_memory.origin'),
    status: has('status')
      ? groupCounts(db, `SELECT COALESCE(status, '-') AS k, COUNT(*) AS n FROM knowledge WHERE ${typeWhere} GROUP BY k ORDER BY n DESC, k`)
      : null,
  };
}

/**
 * The whole inventory. `brainDb`/`ctmDb` are already-open handles (this file owns opening them);
 * `brainPath`/`ctmPath` are only labels. A null `ctmPath` leaves the CTM half out entirely.
 */
function collectInventory({ brainDb, brainPath = null, ctmDb = null, ctmPath = null } = {}) {
  return {
    brain: collectBrainInventory(brainDb, { path: brainPath, writingNotes: writingNoteStats(brainDb) }),
    ctm: ctmPath ? collectCtmInventory(ctmDb, { path: ctmPath }) : null,
  };
}

function fail(message) {
  process.stderr.write(`writing-inventory: ${message}\n\n${USAGE}\n`);
  process.exit(EXIT.usage);
}

function parseArgs(argv) {
  const options = { brain: '', ctm: '', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--json') { options.json = true; continue; }
    if (arg === '--brain' || arg === '--ctm') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) fail(`${arg} needs a path`);
      options[arg === '--brain' ? 'brain' : 'ctm'] = value;
      i += 1;
      continue;
    }
    fail(`unknown argument ${arg}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (!options.brain) fail('--brain is required');

  let brainDb;
  try {
    brainDb = openReadonly(options.brain);
  } catch (error) {
    fail(`cannot open --brain ${options.brain} read-only (${error && error.message})`);
  }
  let ctmDb = null;
  let ctmPath = options.ctm || null;
  try {
    if (options.ctm) {
      // An unreadable --ctm degrades to a `-` line, exactly like a missing table.
      try {
        ctmDb = openReadonly(options.ctm);
      } catch {
        ctmDb = null; // expected: an unreadable CTM file is reported as '-', never fatal
      }
    }
    const inventory = collectInventory({
      brainDb,
      brainPath: options.brain,
      ctmDb,
      ctmPath,
    });
    process.stdout.write(options.json ? `${JSON.stringify(inventory, null, 2)}\n` : renderInventoryText(inventory));
  } finally {
    if (ctmDb) ctmDb.close();
    brainDb.close();
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // REPORT: the run failed as a whole (I/O, a broken handle); the message is the whole result.
    process.stderr.write(`writing-inventory: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs, collectInventory, writingNoteStats, WRITING_NOTE_TYPE };