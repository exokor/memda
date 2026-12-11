#!/usr/bin/env node
'use strict';

// The program-message CENSUS — the readability measurements, promoted from ad-hoc queries
// into a repeatable tool.
//
// WHY IT EXISTS. Several message-rendering defect classes — event lines naming a raw
// UUID instead of a readable label, lane messages rendered with no sender, delivered
// batches carrying a footer that names no lane, harness output that reads as pidgin —
// are what the advisory signal and the message-rendering work exist for. A number in a
// report is only checkable if someone can re-run it, so this file is the re-run.
//
// READ-ONLY, ALWAYS. The database is opened `readonly: true, fileMustExist: true` and is never written —
// no row, no pragma, no temp file. The tests drive `census()` on their own in-memory fixture; the CLI's
// default path (`~/.memda/data/core.db`) is for the human running a real census.
//
// usage:
//   node bin/program-message-census.js [--db <path to core.db>] [--since <ISO instant>] [--json]
//
//   --db     the CTM core database (default ~/.memda/data/core.db)
//   --since  only rows created at/after this instant (ISO 8601; default: every row)
//   --json   print the four tables as one JSON object instead of the human tables
//
// exit 0 the tables printed · 1 usage error · 2 the database could not be opened read-only.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { messageReadability } = require('../lib/program/message-readability');

const DEFAULT_DB = path.join(os.homedir(), '.memda', 'data', 'core.db');
/** A `from_title` that is a raw 36-char session id — the sender the reader cannot name. */
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
/** The rename rule (lib/program/events-render.js#isAskEvent): the two kinds that ARE an ask. */
const ASK_KINDS = Object.freeze(['session.ask', 'session.reply']);
const ASK_KIND_SET = new Set(ASK_KINDS);
/** The footer rule: the kinds that name a lane, so a footer derived from them fits. */
const LANE_KINDS = Object.freeze(['lane.stage', 'landing.settled', 'lane.question', 'lane.message', 'lane.unreachable']);
const LANE_KIND_SET = new Set(LANE_KINDS);
/** The label a delivered batch with no non-ask row gets ("asks/replies only"). */
const ASKS_ONLY = '(asks only)';
/** Joins the AUTHOR to ctm_sessions.provider; an author with no row is reported honestly. */
const NO_PROVIDER = 'unknown';
const MAX_EXAMPLES = 5;

class UsageError extends Error {}

/** The census population: one row per program event in the window. */
function readEvents(db, sinceMs) {
  return db.prepare(`SELECT id, program_id, target_ctm_session_id, kind, payload_json, state,
                            created_at_ms, delivered_at_ms
                       FROM program_events
                      WHERE created_at_ms >= ?
                      ORDER BY id ASC`).all(Number(sinceMs) || 0).map((row) => ({ ...row, payload: parsePayload(row) }));
}

/** A payload that is not JSON contributes no fields; the row itself still counts. */
function parsePayload(row) {
  try {
    const parsed = JSON.parse(row.payload_json || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // expected: an unreadable payload is "this row names nothing", never a reason to stop the census
    return {};
  }
}

const textOf = (value) => (typeof value === 'string' ? value : '');
const share = (part, whole) => (whole ? part / whole : 0);

/** Ask/reply events whose `from_title` is a raw UUID, out of every ask/reply event. */
function fromTitleTable(events) {
  const asks = events.filter((event) => ASK_KIND_SET.has(event.kind));
  const uuidTitle = asks.filter((event) => UUID_SHAPED.test(textOf(event.payload.from_title).trim()));
  return {
    events: asks.length,
    uuid_from_title: uuidTitle.length,
    share: share(uuidTitle.length, asks.length),
    examples: uuidTitle.slice(0, MAX_EXAMPLES).map((event) => String(event.id)),
  };
}

/** lane.message rows with no `from_line` — the message that renders with no sender at all. */
function laneMessageTable(events) {
  const rows = events.filter((event) => event.kind === 'lane.message');
  const missing = rows.filter((event) => !textOf(event.payload.from_line).trim());
  return {
    events: rows.length,
    without_from_line: missing.length,
    share: share(missing.length, rows.length),
    examples: missing.slice(0, MAX_EXAMPLES).map((event) => String(event.id)),
  };
}

/**
 * Delivered batches grouped by `(target_ctm_session_id, delivered_at_ms)`, keeping the ones whose
 * NON-ASK kinds include no lane kind — the deliveries whose footer rule (events-render.js's
 * "is it an ask / all attention?" pick) can produce a sentence that names no lane. Counted by the kind
 * set itself, so the shape of the problem is visible: `watchdog.alert` vs `ruling.changed` vs asks only.
 */
function batchTable(events) {
  const batches = new Map();
  for (const event of events) {
    if (event.state !== 'delivered' || event.delivered_at_ms === null || event.delivered_at_ms === undefined) continue;
    const key = `${event.target_ctm_session_id}\u0000${event.delivered_at_ms}`;
    let kinds = batches.get(key);
    if (!kinds) {
      kinds = new Set();
      batches.set(key, kinds);
    }
    kinds.add(event.kind);
  }
  const byKindSet = new Map();
  let mismatched = 0;
  for (const kinds of batches.values()) {
    const nonAsk = [...kinds].filter((kind) => !ASK_KIND_SET.has(kind)).sort();
    if (nonAsk.some((kind) => LANE_KIND_SET.has(kind))) continue;
    mismatched += 1;
    const label = nonAsk.length ? nonAsk.join('+') : ASKS_ONLY;
    byKindSet.set(label, (byKindSet.get(label) || 0) + 1);
  }
  const ordered = [...byKindSet.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { batches: batches.size, no_lane_kind: mismatched, by_kind_set: Object.fromEntries(ordered) };
}

/** `ctm_sessions.id -> provider` for the whole table (the authorship join). */
function readProviders(db) {
  const map = new Map();
  for (const row of db.prepare('SELECT id, provider FROM ctm_sessions').all()) {
    map.set(String(row.id), String(row.provider || '') || NO_PROVIDER);
  }
  return map;
}

/**
 * The flagged share per author harness, one block per text-bearing source. The AUTHOR is the
 * sender of the text, read the way each source writes it:
 *   lane.message  the program's `em_ctm_session_id` (the EM is the only lane writer);
 *   lane.stage    the lane's `ctm_session_id` (the report is the TL's);
 *   session.ask   the payload's `from`, with the ask row's `from_ctm_session_id` as fallback;
 *   session.reply the payload's `from` (the target that answered).
 * A row with no text at all (a null summary, a missing answer) is not a message and is skipped.
 */
function flaggedByHarness(db, events) {
  const programs = new Map();
  for (const row of db.prepare('SELECT id, em_ctm_session_id FROM programs').all()) {
    programs.set(String(row.id), String(row.em_ctm_session_id || ''));
  }
  const lanes = new Map();
  for (const row of db.prepare('SELECT ticket_id, ctm_session_id FROM program_lanes').all()) {
    lanes.set(String(row.ticket_id), String(row.ctm_session_id || ''));
  }
  const askAuthors = new Map();
  for (const row of db.prepare('SELECT id, from_ctm_session_id FROM session_asks').all()) {
    askAuthors.set(String(row.id), String(row.from_ctm_session_id || ''));
  }
  const providers = readProviders(db);
  const tallies = new Map(ASK_KINDS.concat(['lane.message', 'lane.stage']).map((source) => [source, new Map()]));
  const note = (source, authorId, text) => {
    if (typeof text !== 'string' || !text.trim()) return;
    const harness = providers.get(String(authorId)) || NO_PROVIDER;
    const buckets = tallies.get(source);
    let bucket = buckets.get(harness);
    if (!bucket) {
      bucket = { flagged: 0, total: 0 };
      buckets.set(harness, bucket);
    }
    bucket.total += 1;
    if (messageReadability(text).flagged) bucket.flagged += 1;
  };
  for (const event of events) {
    const payload = event.payload;
    if (event.kind === 'lane.message') {
      note('lane.message', programs.get(String(event.program_id)) || '', payload.text);
    } else if (event.kind === 'lane.stage') {
      const report = payload.report && typeof payload.report === 'object' ? payload.report : {};
      note('lane.stage', lanes.get(String(payload.ticket_id)) || '', report.summary);
    } else if (event.kind === 'session.ask') {
      const author = textOf(payload.from).trim() || askAuthors.get(String(payload.ask_id)) || '';
      note('session.ask', author, payload.question);
    } else if (event.kind === 'session.reply') {
      note('session.reply', textOf(payload.from).trim(), payload.answer);
    }
  }
  const out = {};
  for (const [source, buckets] of tallies) {
    const block = {};
    for (const [harness, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      block[harness] = { flagged: bucket.flagged, total: bucket.total, share: share(bucket.flagged, bucket.total) };
    }
    out[source] = block;
  }
  return out;
}

/**
 * The four census tables over one open, READ-ONLY handle. The caller owns the handle's lifetime (the CLI
 * closes it; a test closes its own fixture). Nothing here writes.
 * @param {import('better-sqlite3').Database} db
 * @param {{sinceMs?: number}} [opts]
 * @returns {{from_title:object, lane_message:object, batches:object, flagged_by_harness:object}}
 */
function census(db, { sinceMs = 0 } = {}) {
  const events = readEvents(db, sinceMs);
  return {
    from_title: fromTitleTable(events),
    lane_message: laneMessageTable(events),
    batches: batchTable(events),
    flagged_by_harness: flaggedByHarness(db, events),
  };
}

/** Open the core database the one way this tool ever opens it: read-only, and it must exist. */
function openReadOnly(dbPath) {
  const resolved = path.resolve(String(dbPath || DEFAULT_DB));
  if (!fs.existsSync(resolved)) throw new Error(`${resolved} does not exist`);
  if (!fs.statSync(resolved).isFile()) throw new Error(`${resolved} is not a file`);
  return new Database(resolved, { readonly: true, fileMustExist: true });
}

function parseArgs(argv) {
  const parsed = { db: DEFAULT_DB, since: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--db' || arg === '--since') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--db') parsed.db = value;
      else parsed.since = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  if (parsed.since !== null && !Number.isFinite(Date.parse(parsed.since))) {
    throw new UsageError(`--since must be an ISO instant, got ${parsed.since}`);
  }
  return parsed;
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;

function printTables(result, { db, sinceMs }, write) {
  write(`program-message-census  db=${db}  since=${sinceMs ? new Date(sinceMs).toISOString() : '(all rows)'}\n`);
  const { from_title: fromTitle, lane_message: laneMessage, batches, flagged_by_harness: byHarness } = result;
  write(`\n(a) ask/reply events whose from_title is a raw UUID\n`);
  write(`    ${fromTitle.uuid_from_title} / ${fromTitle.events} (${pct(fromTitle.share)})${fromTitle.examples.length ? `  e.g. event ids ${fromTitle.examples.join(', ')}` : ''}\n`);
  write(`\n(b) lane.message rows with no from_line\n`);
  write(`    ${laneMessage.without_from_line} / ${laneMessage.events} (${pct(laneMessage.share)})\n`);
  write(`\n(c) delivered batches whose non-ask kinds name no lane (${batches.no_lane_kind} / ${batches.batches})\n`);
  for (const [kindSet, count] of Object.entries(batches.by_kind_set)) write(`    ${String(count).padStart(6)}  ${kindSet}\n`);
  write(`\n(d) flagged share by author harness (${MAX_EXAMPLES} examples are the readability module's)\n`);
  for (const [source, block] of Object.entries(byHarness)) {
    const harnesses = Object.entries(block);
    if (!harnesses.length) { write(`    ${source}: (no text rows in the window)\n`); continue; }
    write(`    ${source}:\n`);
    for (const [harness, bucket] of harnesses) {
      write(`      ${harness.padEnd(10)} ${bucket.flagged} / ${bucket.total} (${pct(bucket.share)})\n`);
    }
  }
}

function run(argv, { stdout = process.stdout } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    stdout.write('usage: node bin/program-message-census.js [--db PATH] [--since ISO] [--json]\n');
    return 0;
  }
  const sinceMs = args.since === null ? 0 : Date.parse(args.since);
  const db = openReadOnly(args.db);
  try {
    const result = census(db, { sinceMs });
    if (args.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printTables(result, { db: args.db, sinceMs }, (line) => stdout.write(line));
  } finally {
    db.close();
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) process.stderr.write(`program-message-census: ${error.message}\n`);
    else process.stderr.write(`program-message-census: ${(error && error.stack) || error}\n`);
    process.exitCode = error instanceof UsageError ? 1 : 2;
  }
}

module.exports = {
  census,
  run,
  parseArgs,
  openReadOnly,
  readEvents,
  DEFAULT_DB,
  ASK_KINDS,
  LANE_KINDS,
  ASKS_ONLY,
  NO_PROVIDER,
  UsageError,
};
