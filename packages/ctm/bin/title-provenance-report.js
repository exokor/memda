#!/usr/bin/env node
'use strict';

// The provenance REPORT — dry run only. It names the rows whose STORED provenance looks wrong so a
// human can decide, and it never infers or rewrites provenance ("Repair = dry-run report only";
// "provenance is never inferred from the text").
//
//   node bin/title-provenance-report.js --db <path> [--json]
//
// The database is opened READ-ONLY (`{ readonly: true }`), the same way bin/repair-resume-echo-titles.js
// opens its files. There is no write flag, no write statement and no journal-mode change in this file:
// it cannot mutate the database it reads. Missing/bad arguments and a database that resolves to
// the primary instance refuse with exit 2 (see `main`), exactly as bin/repair-resume-echo-titles.js
// refuses (its getDataDir()/resolveDomainDbPath() primary-path rule plus its "looks live" -wal rule).
//
// Output:
//   * counts of ctm_sessions by (title_source, title_status);
//   * four lists (id, title, source, status; capped at LIST_CAP rows each, with each list's total):
//     a. program members (EM/TL via program_members, or a delegated worker via agent_role='worker')
//        whose stored source is not 'program' but looks like the same bug (source 'user', a legacy
//        `user_renamed` flag, or title_status_reason 'new_session_title');
//     b. resume-echo candidates — the SAME predicate bin/repair-resume-echo-titles.js exports
//        (`isResumeEchoTitle`);
//     c. stored titles matching the policy envelope rule (`isEnvelopeTitle` / ENVELOPE_TITLE_RE);
//     d. `ai_title` rows due for a drift re-title now (`dueForDriftRetitle`).
//
// Exit codes: 0 success, 2 refusal (bad args, missing file, primary instance), 1 error.

// No CTM_PROCESS_ROLE here on purpose: like bin/repair-resume-echo-titles.js, this script never calls
// db.js initDb() — it opens the sqlite files itself — so the process identity CTM_PROCESS_ROLE exists
// for has no reader here, and setting it would be a new raw flag read for nothing (tools/flag-lint.js).

const fs = require('node:fs');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { getDataDir } = require('../lib/data-dir');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { isEnvelopeTitle, dueForDriftRetitle } = require('../lib/session-title/policy');
// The resume-echo predicate and the read-only helpers this report shares with the repair script that
// owns them, so the two can never disagree about what a resume echo is.
const { looksLive, resolveCorePath, isResumeEchoTitle } = require('./repair-resume-echo-titles');

const LIST_CAP = 50;              // Every list is capped; the total is always reported
const LIST_KEYS = ['programMembers', 'resumeEcho', 'envelopeTitles', 'driftDue'];
const LEGACY_REASON = 'new_session_title'; // the legacy status reason a user "rename" carried

/**
 * Parse the CLI strictly: `--db <path>`, `--json`, `--help`, nothing else. Any other flag or a bare
 * positional is a bad argument (exit 2), so a typo can never silently read the wrong database.
 * @returns {{db:string, json:boolean, help:boolean}}
 */
function parseArgs(argv) {
  const out = { db: '', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = String(argv[i]);
    if (item === '--db') {
      const value = argv[i + 1];
      if (value == null || String(value).startsWith('--')) refuse('--db requires a path');
      out.db = String(value);
      i += 1;
      continue;
    }
    if (item === '--json') { out.json = true; continue; }
    if (item === '--help') { out.help = true; continue; }
    if (item.startsWith('--')) refuse(`unknown flag: ${item}`);
    refuse(`unexpected argument: ${item}`);
  }
  return out;
}

function refuse(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

/** The primary instance's own database files, derived exactly as the repair script derives them. */
function primaryDbPaths() {
  const base = path.join(getDataDir(), 'task-manager.db');
  return [base, resolveDomainDbPath('core', base, { flipped: true })];
}

/** True when `candidate` is (path-for-path) one of the primary's databases. */
function isPrimaryPath(candidate) {
  const resolved = path.resolve(String(candidate || ''));
  return primaryDbPaths().some((primary) => path.resolve(primary) === resolved);
}

/** True when this sqlite file has a `table` of that name (a `:memory:`/foreign file has none). */
function tableExists(handle, table) {
  try {
    return !!handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: an unreadable/foreign sqlite file has no tables here, never a crash
  }
}

/**
 * Column names of `table`, or null when this schema has no such table. `sqlite_master` is the
 * authority: `PRAGMA table_info(<missing table>)` returns an EMPTY ROW SET rather than raising, so
 * the pragma alone cannot tell "no such table" from "table with no columns" (a db without
 * ctm_sessions must refuse, not fall through to a confusing `no such table: agent_sessions`).
 */
function columns(handle, table) {
  if (!tableExists(handle, table)) return null;
  try {
    return new Set(handle.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch {
    return null; // expected: an unreadable table simply reports no columns
  }
}

/** `COALESCE(<column>, <literal>) AS <column>` when the schema has it, else the literal alone. */
function colOr(columnSet, name, literal) {
  return columnSet.has(name) ? `COALESCE(${name}, ${literal}) AS ${name}` : `${literal} AS ${name}`;
}

/** Keep at most `LIST_CAP` rows and always carry the true total. */
function capped(rows) {
  return { total: rows.length, rows: rows.slice(0, LIST_CAP) };
}

/** A usable sort expression for `agent_sessions`, or `''` when the schema lacks every timestamp. */
function sortTimestampExpr(agentCols) {
  const parts = ['modified_at', 'updated_at', 'created_at']
    .filter((name) => agentCols.has(name))
    .map((name) => `NULLIF(${name}, '')`);
  return parts.length ? `COALESCE(${parts.join(', ')})` : "''";
}

/**
 * The latest `agent_sessions` row per ctm_session_id: `user_msg_count` and `agent_role`. "Latest"
 * is the display path's own rule (freshest timestamp first, tie-broken by the two other stamps).
 */
function latestAgentFacts(handle) {
  const out = new Map();
  const agentCols = columns(handle, 'agent_sessions');
  if (!agentCols) return out;
  const roleExpr = agentCols.has('agent_role') ? "COALESCE(agent_role, '')" : "''";
  const msgExpr = agentCols.has('user_msg_count') ? 'COALESCE(user_msg_count, 0)' : '0';
  const ts = sortTimestampExpr(agentCols);
  const rows = handle.prepare(`
    SELECT ctm_session_id, user_msg_count, agent_role FROM (
      SELECT ctm_session_id, ${msgExpr} AS user_msg_count, ${roleExpr} AS agent_role,
             ROW_NUMBER() OVER (
               PARTITION BY ctm_session_id
               ORDER BY ${ts} DESC
             ) AS rn
        FROM agent_sessions
    ) WHERE rn = 1
  `).all();
  for (const row of rows) {
    out.set(String(row.ctm_session_id || ''), {
      userMsgCount: Number(row.user_msg_count) || 0,
      agentRole: String(row.agent_role == null ? '' : row.agent_role),
    });
  }
  return out;
}

/** The ctm_session_ids that hold a `program_members` row (EM/TL). */
function programMemberIds(handle) {
  const out = new Set();
  if (!columns(handle, 'program_members')) return out;
  for (const row of handle.prepare('SELECT ctm_session_id FROM program_members').all()) {
    out.add(String(row.ctm_session_id || ''));
  }
  return out;
}

/** The `(source, status) -> count` histogram over ctm_sessions. */
function countsBySourceStatus(handle) {
  const sessionCols = columns(handle, 'ctm_sessions') || new Set();
  const sourceExpr = sessionCols.has('title_source') ? "COALESCE(title_source, '')" : "''";
  const statusExpr = sessionCols.has('title_status') ? "COALESCE(title_status, '')" : "''";
  return handle.prepare(`
    SELECT ${sourceExpr} AS source, ${statusExpr} AS status, COUNT(*) AS count
      FROM ctm_sessions
     GROUP BY source, status
     ORDER BY count DESC, source ASC, status ASC
  `).all().map((row) => ({
    source: String(row.source || ''),
    status: String(row.status || ''),
    count: Number(row.count) || 0,
  }));
}

/**
 * The whole report, computed from a read-only handle. Pure apart from its reads, so the test can call
 * it with a throwaway handle or the CLI can print it.
 * @param {import('better-sqlite3').Database} handle readonly handle carrying ctm_sessions
 * @returns {{sessions:number, counts:Array, lists:object}}
 */
function buildReport(handle) {
  const sessionCols = columns(handle, 'ctm_sessions');
  if (!sessionCols) throw new Error('no ctm_sessions table in this database');
  const agentFacts = latestAgentFacts(handle);
  const members = programMemberIds(handle);
  const sessions = Number(handle.prepare('SELECT COUNT(*) AS n FROM ctm_sessions').get().n) || 0;

  const select = [
    colOr(sessionCols, 'title', "''"),
    colOr(sessionCols, 'title_source', "''"),
    colOr(sessionCols, 'title_status', "''"),
    colOr(sessionCols, 'title_status_reason', "''"),
    colOr(sessionCols, 'user_renamed', '0'),
    colOr(sessionCols, 'title_ai_msg_count', '0'),
    colOr(sessionCols, 'title_ai_generations', '0'),
    colOr(sessionCols, 'title_updated_at', 'NULL'),
  ].join(', ');
  const rows = handle.prepare(`SELECT id, ${select} FROM ctm_sessions`).all();

  const programMembers = [];
  const resumeEcho = [];
  const envelopeTitles = [];
  const driftDue = [];
  const now = Date.now();
  for (const row of rows) {
    const id = String(row.id || '');
    const facts = agentFacts.get(id) || { userMsgCount: 0, agentRole: '' };
    const source = String(row.title_source || '');
    const status = String(row.title_status || '');
    const shaped = { id, title: String(row.title || ''), source, status };
    const isMember = members.has(id) || facts.agentRole === 'worker';
    const isUserProvenance = row.user_renamed === 1 || row.user_renamed === '1'
      || row.user_renamed === true
      || source === 'user'
      || String(row.title_status_reason || '') === LEGACY_REASON;
    if (isMember && source !== 'program' && isUserProvenance) {
      programMembers.push(shaped);
    }
    if (isResumeEchoTitle(row.title)) resumeEcho.push(shaped);
    if (isEnvelopeTitle(row.title)) envelopeTitles.push(shaped);
    if (dueForDriftRetitle({
      titleSource: source,
      userMsgCount: facts.userMsgCount,
      titleAiMsgCount: Number(row.title_ai_msg_count) || 0,
      titleAiGenerations: Number(row.title_ai_generations) || 0,
      titleUpdatedAt: row.title_updated_at,
    }, now)) driftDue.push(shaped);
  }

  return {
    sessions,
    counts: countsBySourceStatus(handle),
    lists: {
      programMembers: capped(programMembers),
      resumeEcho: capped(resumeEcho),
      envelopeTitles: capped(envelopeTitles),
      driftDue: capped(driftDue),
    },
  };
}

function printText(dbPath, report) {
  const none = (value) => (value === '' ? '(none)' : value);
  console.log('title-provenance-report (read-only)');
  console.log(`db: ${dbPath}`);
  console.log(`sessions: ${report.sessions}`);
  console.log(`generated: ${new Date().toISOString()}`);
  console.log('');
  console.log('counts by (title_source, title_status):');
  if (report.counts.length === 0) console.log('  (none)');
  for (const entry of report.counts) {
    console.log(`  ${entry.count}\t${none(entry.source)} / ${none(entry.status)}`);
  }
  const titles = {
    programMembers: "program members stored as user/new_session_title (source not 'program')",
    resumeEcho: 'resume-echo candidates',
    envelopeTitles: 'envelope titles',
    driftDue: 'ai_title rows due for drift',
  };
  for (const key of LIST_KEYS) {
    const list = report.lists[key];
    console.log('');
    console.log(`[${key}] ${titles[key]}: ${list.total}`);
    for (const row of list.rows) {
      console.log(`  ${row.id}\t${row.title}\t${row.source}\t${row.status}`);
    }
  }
}

function main() {
  const { db, json, help } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log('usage: node bin/title-provenance-report.js --db <path> [--json]');
    return;
  }
  const dbArg = String(db || '').trim();
  if (!dbArg) refuse('--db <path> is required (this report reads one database file, read-only)');
  const basePath = path.resolve(dbArg);
  if (!fs.existsSync(basePath)) refuse(`db not found: ${basePath}`);
  // The primary-ownership refusal comes BEFORE any open, so the primary's file is never touched.
  if (isPrimaryPath(basePath)) {
    refuse(`${basePath} is the primary instance's database; copy it (e.g. to a temp dir) and point --db there`);
  }
  if (looksLive(basePath)) {
    console.error(`ERROR: ${basePath} looks like a LIVE database (recent -wal writes).`);
    console.error('       Stop CTM and re-run, or work on a copy.');
    process.exit(2);
  }

  const corePath = resolveCorePath(basePath);
  if (!fs.existsSync(corePath)) refuse(`core db not found: ${corePath} (resolved from ${basePath})`);
  if (isPrimaryPath(corePath)) {
    refuse(`${corePath} is the primary instance's database; copy it (e.g. to a temp dir) and point --db there`);
  }
  if (looksLive(corePath)) {
    console.error(`ERROR: ${corePath} looks like a LIVE database (recent -wal writes).`);
    console.error('       Stop CTM and re-run, or work on a copy.');
    process.exit(2);
  }

  const Database = loadSqliteDriver({ source: 'title-provenance-report' });
  const handle = new Database(corePath, { readonly: true });
  let report;
  try {
    report = buildReport(handle);
  } finally {
    try { handle.close(); } catch { /* expected: closing an already-closed read-only handle is not an error here */ }
  }
  if (json) {
    console.log(JSON.stringify({ db: corePath, generatedAt: new Date().toISOString(), ...report }));
  } else {
    printText(corePath, report);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    // REPORT: print the failure and exit 1; nothing is retried.
    console.error(`[title-provenance-report] ${error && error.stack ? error.stack : String(error)}`);
    process.exitCode = 1;
  }
}

module.exports = { buildReport, primaryDbPaths, isPrimaryPath, LIST_CAP, LEGACY_REASON };
