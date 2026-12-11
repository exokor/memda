#!/usr/bin/env node
'use strict';

// The read-only
// OWNER-QUESTION CENSUS. It reprints the census method over the EM sessions the program store names,
// and — when `owner_questions` exists — the adoption numbers that say whether the owner-question record is
// actually being used.
//
// READ-ONLY, always. The one database it opens is opened `{ readonly: true, fileMustExist: true }`
// and never written; the transcripts are read with fs.readFileSync and never mutated. There is no
// `--json <file>` here (unlike bin/delegation-outcome-census.js): `--json` prints the same document
// the table is rendered from, on stdout.
//
// METHOD (reproduced so the numbers are re-derivable):
//   * EM session per program: `programs.em_ctm_session_id`, its main-thread transcript at
//     `<transcripts>/<project-dir>/<session>.jsonl` (sidechain rows are skipped).
//   * injected vs owner USER rows: a user row is injected when its text starts with `[program `,
//     carries `[session ask]`, or is a task notification, a system reminder or hook text. Every
//     other non-empty user row counts as owner. Tool-result rows carry no text and are plumbing.
//   * a TURN END is the last assistant text before a user row. It counts as an owner QUESTION when
//     its last 700 characters match QUESTION_RE.
//   * per question: the injected user rows until the next owner row, and whether EVERY later turn end
//     restated it (RESTATE_RE).
//   * adoption: questions opened per EM, the median minutes from open to close, the count still open,
//     and the share of question turn ends that fall inside an open row's lifetime for that session.
//
// The heuristic over-counts on purpose: some "owner" rows are skill loads and hook text, so read the
// table as upper-bound shape numbers, never exact counts.
//
// usage:
//   node bin/owner-question-census.js [--db PATH] [--transcripts DIR] [--since ISO] [--json]
//
//   --db PATH          core.db to read (default ~/.memda/data/core.db), opened read-only
//   --transcripts DIR  Claude Code projects root (default ~/.claude/projects)
//   --since ISO        count only transcript rows at or after this instant
//   --json             print the census document as JSON instead of the table

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const DEFAULT_DB = path.join(os.homedir(), '.memda', 'data', 'core.db');
const DEFAULT_TRANSCRIPTS = path.join(os.homedir(), '.claude', 'projects');
const TRANSCRIPT_SUFFIX = '.jsonl';
// The question and restatement patterns, copied verbatim from the method this census implements.
const QUESTION_TAIL_CHARS = 700;
const QUESTION_RE = /(\?\s*$|\?\s*\n|\bsay "|\btype (something like|\x60|")|\bclick\b|\bapprove\b|\byour (call|go|word|answer|decision)\b|\bdo you want\b|\bshould I\b|\bwhich (one|option)\b)/i;
const RESTATE_RE = /(still (need|stands|waiting on you|open)|waiting on you|need(s)? your (call|go|answer|click|decision)|open question|reminder:)/i;
const HOUR_MS = 3600e3;
// ">10 injected rows before the owner spoke" (the census's own column).
const BURIED_OVER = 10;

const USAGE = 'usage: node bin/owner-question-census.js [--db PATH] [--transcripts DIR] [--since ISO] [--json]';

class UsageError extends Error {}

/** The last `count` characters of `text`. */
function tail(text, count) {
  const value = String(text == null ? '' : text);
  return value.length <= count ? value : value.slice(value.length - count);
}

/** Standard median (the mean of the two middles when the count is even); null on an empty list. */
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * The text a provider row carried, from `message.content` (a string, or an array whose `text` blocks
 * are joined). Tool-result and image blocks contribute nothing.
 */
function messageText(entry) {
  const message = entry && entry.message;
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** The user rows that are machine-injected rather than the owner typing. */
function isInjectedUserText(text) {
  const value = String(text).trimStart();
  if (value.startsWith('[program ')) return true;
  if (value.includes('[session ask]')) return true;
  if (value.startsWith('<task-notification') || value.includes('<task-notification>')) return true;
  if (value.startsWith('<session-ask ') || value.includes('<session-ask ')) return true;
  if (value.startsWith('<system-reminder') || value.includes('<system-reminder>')) return true;
  if (value.startsWith('<hook ') || /hook exited with code/i.test(value)) return true;
  if (value.startsWith('<command-name>') || value.startsWith('<local-command')) return true;
  return false;
}

/**
 * Parse one transcript file into ordered rows. Returns null when the file cannot be read (reported as
 * "no transcript"), and skips sidechains, non-message rows and tool plumbing.
 */
function readTranscriptEntries(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    /* expected: a transcript that vanished or is unreadable is zero coverage, never a crash */
    return null;
  }
  const entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      /* expected: a malformed or half-written jsonl line is skipped, its neighbours still count */
    }
  }
  return entries;
}

/**
 * The census rows: user rows (owner or injected) and assistant rows, in file order, filtered to rows at
 * or after `sinceMs` when it is finite. A missing timestamp cannot be filtered, so it is kept.
 */
function transcriptRows(entries, sinceMs) {
  const rows = [];
  for (const entry of entries) {
    if (!entry || entry.isSidechain === true) continue;
    const type = entry.type;
    if (type !== 'user' && type !== 'assistant') continue;
    const message = entry.message;
    if (!message) continue;
    if (typeof message.role === 'string' && message.role !== type) continue;
    if (type === 'user' && Array.isArray(message.content) && message.content.some((block) => block && block.type === 'tool_result')) continue;
    const text = messageText(entry);
    if (!text.trim()) continue;
    const at = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(sinceMs) && Number.isFinite(at) && at < sinceMs) continue;
    rows.push({ type, text, at: Number.isFinite(at) ? at : null, owner: type === 'user' && !isInjectedUserText(text) });
  }
  return rows;
}

/** A session's transcript path: `<dir>/<one project dir>/<session>.jsonl`. */
function transcriptIndex(dir) {
  const index = new Map();
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    /* expected: a missing transcripts root is zero coverage, never a crash */
    return index;
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const projectDir = path.join(dir, dirent.name);
    let files;
    try {
      files = fs.readdirSync(projectDir);
    } catch (err) {
      /* expected: an unreadable project directory is skipped */
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(TRANSCRIPT_SUFFIX)) continue;
      index.set(file.slice(0, -TRANSCRIPT_SUFFIX.length), path.join(projectDir, file));
    }
  }
  return index;
}

/**
 * Per-session analysis: owner/injected row counts, the turn ends (the last assistant text before
 * a user row), the question turn ends, and per question its injected-until-owner count and whether
 * every later turn end restated it.
 */
function analyzeSession(rows) {
  const turnEnds = [];
  const userRows = [];
  let pending = null;
  for (const row of rows) {
    if (row.type === 'assistant') {
      pending = row; // the LAST assistant text before a user row is the turn end
      continue;
    }
    if (pending) {
      turnEnds.push({ text: pending.text, at: pending.at, userIndex: userRows.length });
      pending = null;
    }
    userRows.push(row);
  }

  const questions = [];
  for (let i = 0; i < turnEnds.length; i += 1) {
    const end = turnEnds[i];
    if (!QUESTION_RE.test(tail(end.text, QUESTION_TAIL_CHARS))) continue;
    let cursor = end.userIndex;
    let injected = 0;
    while (cursor < userRows.length && !userRows[cursor].owner) {
      injected += 1;
      cursor += 1;
    }
    const answeredBy = cursor < userRows.length ? userRows[cursor] : null;
    const elapsed = answeredBy && end.at != null && answeredBy.at != null ? answeredBy.at - end.at : NaN;
    const later = turnEnds.slice(i + 1);
    questions.push({
      turn_end_index: i,
      at_ms: end.at,
      injected_until_next_owner: injected,
      answered_within_1h: Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= HOUR_MS,
      buried_over_10: injected > BURIED_OVER,
      restated_all_later: later.length > 0 && later.every((entry) => RESTATE_RE.test(tail(entry.text, QUESTION_TAIL_CHARS))),
    });
  }

  const injectedBetween = questions.map((question) => question.injected_until_next_owner);
  return {
    owner_rows: userRows.filter((row) => row.owner).length,
    injected_rows: userRows.filter((row) => !row.owner).length,
    turn_ends: turnEnds.length,
    question_turn_ends: questions.length,
    answered_within_1h: questions.filter((question) => question.answered_within_1h).length,
    buried_over_10: questions.filter((question) => question.buried_over_10).length,
    restated_all_later: questions.filter((question) => question.restated_all_later).length,
    injected_between: { median: median(injectedBetween), max: injectedBetween.length ? Math.max(...injectedBetween) : null },
    questions,
  };
}

/**
 * The `owner_questions` adoption for one EM session (null when the table does not exist yet). The
 * "open row's lifetime" is [asked_at_ms, closed_at_ms] inclusive, with an open row extending forever.
 */
function adoptionFor(db, session, questions) {
  if (!tableExists(db, 'owner_questions')) return null;
  const rows = db.prepare('SELECT state, asked_at_ms, closed_at_ms FROM owner_questions WHERE asker_session_id = ?').all(session);
  const closedMinutes = rows
    .filter((row) => row.closed_at_ms != null)
    .map((row) => (row.closed_at_ms - row.asked_at_ms) / 60e3);
  const times = questions.map((question) => question.at_ms).filter((at) => at != null);
  const covered = times.filter((at) => rows.some((row) => row.asked_at_ms <= at && (row.closed_at_ms == null || at <= row.closed_at_ms))).length;
  return {
    opened: rows.length,
    closed: closedMinutes.length,
    still_open: rows.filter((row) => row.state === 'open').length,
    median_minutes_to_close: median(closedMinutes),
    turn_ends_with_open_row: covered,
    share_turn_ends_with_open_row: times.length ? covered / times.length : null,
  };
}

function readPrograms(db) {
  return db.prepare('SELECT id, slug, title, em_ctm_session_id FROM programs ORDER BY slug ASC').all();
}

function totalsOf(sessions) {
  const totals = {
    programs: sessions.length,
    with_transcript: sessions.filter((session) => session.transcript).length,
    owner_rows: 0,
    injected_rows: 0,
    turn_ends: 0,
    question_turn_ends: 0,
    answered_within_1h: 0,
    buried_over_10: 0,
    restated_all_later: 0,
  };
  for (const session of sessions) {
    for (const key of ['owner_rows', 'injected_rows', 'turn_ends', 'question_turn_ends', 'answered_within_1h', 'buried_over_10', 'restated_all_later']) {
      totals[key] += session[key];
    }
  }
  return totals;
}

/**
 * The census document. `db` is a core.db PATH (opened read-only, never written); `transcriptsDir`
 * defaults to ~/.claude/projects; `sinceMs` (epoch ms, optional) drops earlier transcript rows.
 * @param {{db?: string, transcriptsDir?: string, sinceMs?: number|null}} [options]
 * @returns {object}
 */
function census({ db, transcriptsDir, sinceMs = null } = {}) {
  if (!db) throw new TypeError('census: db is required');
  const dir = transcriptsDir || DEFAULT_TRANSCRIPTS;
  const handle = new Database(db, { readonly: true, fileMustExist: true });
  try {
    if (!tableExists(handle, 'programs')) throw new Error(`census: no programs table in ${db}`);
    const index = transcriptIndex(dir);
    const sessions = readPrograms(handle).map((program) => {
      const session = String(program.em_ctm_session_id || '');
      const file = index.get(session) || null;
      const entries = file ? readTranscriptEntries(file) : null;
      const analysis = analyzeSession(entries ? transcriptRows(entries, sinceMs) : []);
      return {
        program_id: program.id,
        program_slug: program.slug,
        session,
        transcript: file,
        ...analysis,
        adoption: adoptionFor(handle, session, analysis.questions),
      };
    });
    return {
      db,
      transcripts_dir: dir,
      since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
      sessions,
      totals: totalsOf(sessions),
    };
  } finally {
    handle.close();
  }
}

/** The census table, one row per EM session, plus the adoption line when the table exists. */
function renderTable(document) {
  const lines = [];
  lines.push(`owner-question census — db ${document.db}`);
  lines.push(`transcripts ${document.transcripts_dir}${document.since ? ` — since ${document.since}` : ''}`);
  lines.push('');
  lines.push(['EM session', 'owner', 'injected', 'question ends', '<=1h', '>10 buried', 'restated', 'median/max between'].join('\t'));
  for (const session of document.sessions) {
    lines.push([
      `${session.session || '(none)'}${session.transcript ? '' : ' [no transcript]'}`,
      session.owner_rows,
      session.injected_rows,
      session.question_turn_ends,
      session.answered_within_1h,
      session.buried_over_10,
      session.restated_all_later,
      `${session.injected_between.median == null ? '-' : session.injected_between.median} / ${session.injected_between.max == null ? '-' : session.injected_between.max}`,
    ].join('\t'));
  }
  const totals = document.totals;
  lines.push(['TOTAL', totals.owner_rows, totals.injected_rows, totals.question_turn_ends, totals.answered_within_1h, totals.buried_over_10, totals.restated_all_later, '—'].join('\t'));
  lines.push('');
  lines.push('owner_questions adoption (opened / closed / still open / median min to close / question turn ends inside an open row):');
  for (const session of document.sessions) {
    const adoption = session.adoption;
    lines.push(`  ${session.session || '(none)'}: ${adoption == null
      ? 'table absent'
      : `${adoption.opened} / ${adoption.closed} / ${adoption.still_open} / ${adoption.median_minutes_to_close == null ? '-' : adoption.median_minutes_to_close} / ${adoption.turn_ends_with_open_row} of ${session.question_turn_ends}`}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Parse argv -> options. Throws a UsageError on an unknown flag or a missing value. */
function parseArgs(argv) {
  const options = { db: DEFAULT_DB, transcripts: DEFAULT_TRANSCRIPTS, sinceMs: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') {
      const value = argv[++i];
      if (value === undefined) throw new UsageError('--db requires a path');
      options.db = value;
    } else if (arg === '--transcripts') {
      const value = argv[++i];
      if (value === undefined) throw new UsageError('--transcripts requires a directory');
      options.transcripts = value;
    } else if (arg === '--since') {
      const value = argv[++i];
      const ms = value === undefined ? NaN : Date.parse(value);
      if (!Number.isFinite(ms)) throw new UsageError('--since requires an ISO timestamp');
      options.sinceMs = ms;
    } else if (arg === '--json') {
      options.json = true;
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`[owner-question-census] ${err.message}\n${USAGE}\n`);
    return 2;
  }
  let document;
  try {
    document = census({ db: options.db, transcriptsDir: options.transcripts, sinceMs: options.sinceMs });
  } catch (err) {
    process.stderr.write(`[owner-question-census] ${err.message}\n`);
    return 2;
  }
  process.stdout.write(options.json ? `${JSON.stringify(document, null, 2)}\n` : renderTable(document));
  return 0;
}

module.exports = { census, renderTable, parseArgs, QUESTION_RE, RESTATE_RE, QUESTION_TAIL_CHARS };

if (require.main === module) process.exit(main(process.argv.slice(2)));
