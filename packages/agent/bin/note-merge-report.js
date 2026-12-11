#!/usr/bin/env node
'use strict';

// The READ-ONLY
// note-merge report.
//
// It prints the meaning-level merge proposals the `note-maintenance` job recorded under
// `note-maintenance:proposals` (ids only) with BOTH TEXTS side by side, so the owner can judge them.
// Proposals are never applied by this command or by the job: `applyProposals`
// (memory/note-dedupe.js) exists, is tested, and is not called here.
//
//   node packages/agent/bin/note-merge-report.js --brain <path> [--limit 20] [--json]
//
// READ-ONLY, ALWAYS: the file is opened through the exported opener of bin/memory-usage-report.js
// ({readonly:true, fileMustExist:true}, no PRAGMA — the bin/agent-memory-audit.js pattern), and
// nothing here writes a row or a byte.
//
// IT NEVER OPENS THE LIVE BRAIN BY DEFAULT and it refuses one outright: `--brain` is required, and a
// path that resolves to this host's live brain or to a file inside a live/data directory is refused
// (bin/router-eval.js:136-151 `assertNotLiveBrain`). Copy the brain first.

const fs = require('node:fs');
const path = require('node:path');
const { openReadonly } = require('./memory-usage-report');
const { defaultLiveDataDir } = require('../lib/boot-preflight');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
const { PROPOSALS_KEY } = require('../memory/note-dedupe');
const { rowView } = require('../brain/note-set-rows');

const EXIT = { ok: 0, usage: 2, refused: 3 };
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const USAGE = 'usage: node packages/agent/bin/note-merge-report.js --brain <path> [--limit 20] [--json]';

class LiveBrainRefused extends Error {
  constructor(message) {
    super(message);
    this.code = 'NOTE_MERGE_REPORT_LIVE_BRAIN';
  }
}

function _resolve(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p); // expected: a path that does not exist yet cannot alias an existing live file
  }
}

/** Refuse this host's live brain, by the resolved file AND by any file under a live/data directory. */
function assertNotLiveBrain(brainPath, env = process.env) {
  const live = path.join(defaultLiveDataDir(env) || '', BRAIN_DB_FILENAME);
  const dirs = [defaultLiveDataDir(env), resolveCtmDataDir(env)].filter(Boolean).map(_resolve);
  const target = _resolve(brainPath);
  const inside = dirs.find((dir) => target === dir || target.startsWith(dir + path.sep));
  if (!inside && (!live || target !== _resolve(live))) return;
  throw new LiveBrainRefused(`refusing this host's live brain (${inside || live}); copy it first, e.g. cp ${inside || live} /tmp/brain-copy.db`);
}

function parseArgv(argv) {
  const opts = { brain: null, limit: DEFAULT_LIMIT, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--brain') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || !value) throw new Error('--brain needs a path');
      opts.brain = value;
      i += 1;
      continue;
    }
    if (arg === '--limit') {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit needs a positive integer');
      opts.limit = Math.min(MAX_LIMIT, n);
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function _json(value) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed;
  } catch {
    return null; // expected: an unparsable proposals blob holds no proposals
  }
}

// The TEXT printed is the very text maintenance compared, so one definition of "the note text" serves
// both sides: brain/note-set-rows.js `rowView` (the file note's `metadata.body`, a canonical note's
// `agent_memory.summary`). Printing `object` here would show the description and hide the text the
// proposal is about.
function _noteTexts(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT id, rowid, object, first_seen, last_confirmed, extraction_method, metadata_json
         FROM knowledge WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids);
  } catch {
    rows = []; // expected: a fixture without the knowledge table has no texts to print
  }
  for (const row of rows) {
    const view = rowView(row);
    out.set(String(row.id), view ? view.text : String(row.object ?? ''));
  }
  return out;
}

/**
 * The recorded proposals with both texts, newest first, at most `limit`.
 *
 * @returns {{proposals:Array<object>, available:boolean}}
 */
function buildReport(db, { limit = DEFAULT_LIMIT } = {}) {
  let raw = null;
  try {
    raw = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(PROPOSALS_KEY);
  } catch {
    return { proposals: [], available: false }; // expected: a fixture without kv_store has no proposals
  }
  const stored = _json(raw && raw.value);
  if (!Array.isArray(stored)) return { proposals: [], available: false };
  const slice = stored.filter((entry) => entry && typeof entry.a === 'string' && typeof entry.b === 'string')
    .slice(0, limit);
  const texts = _noteTexts(db, [...new Set(slice.flatMap((entry) => [entry.a, entry.b]))]);
  return {
    available: true,
    proposals: slice.map((entry) => ({
      set: typeof entry.set === 'string' ? entry.set : null,
      a: { id: entry.a, text: texts.get(entry.a) ?? null },
      b: { id: entry.b, text: texts.get(entry.b) ?? null },
      at: typeof entry.at === 'string' ? entry.at : null,
    })),
  };
}

function renderText(report) {
  const lines = ['# note-merge-report', ''];
  if (!report.available) return `${lines.concat(['no proposals recorded (kv_store has no note-maintenance:proposals row)']).join('\n')}\n`;
  if (!report.proposals.length) return `${lines.concat(['no proposals recorded']).join('\n')}\n`;
  for (const p of report.proposals) {
    lines.push(`set: ${p.set ?? '(unknown)'}  at: ${p.at ?? '(unknown)'}`);
    lines.push(`  A ${p.a.id}: ${p.a.text ?? '(row gone)'}`);
    lines.push(`  B ${p.b.id}: ${p.b.text ?? '(row gone)'}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }) {
  let opts;
  try {
    opts = parseArgv(argv);
  } catch (error) {
    // expected: a malformed flag is a usage error, never a partial run
    io.err.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (opts.help) {
    io.out.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  if (!opts.brain) {
    // expected: no --brain means no brain to open -- usage goes to stderr, never to stdout
    io.err.write(`${USAGE}\n`);
    return EXIT.usage;
  }
  try {
    assertNotLiveBrain(opts.brain);
  } catch (error) {
    // expected: the live brain is refused before it is ever opened
    io.err.write(`${error.message}\n`);
    return EXIT.refused;
  }
  const db = openReadonly(opts.brain);
  try {
    const report = buildReport(db, { limit: opts.limit });
    io.out.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
    return EXIT.ok;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { EXIT, USAGE, DEFAULT_LIMIT, LiveBrainRefused, parseArgv, assertNotLiveBrain, buildReport, renderText, main };
