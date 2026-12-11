#!/usr/bin/env node
'use strict';

// The ONE-TIME,
// per-box migration of the owner's stored STAFFING WORDS into the routing-rule store, plus the
// TL-default ask.
//
//   node bin/lane-model-rules-migrate.js [--db <path>] [--session <asker>] [--program <id>] [--dry-run] [--json]
//
// WHAT IT READS. Exactly two things, both through the readers the program already uses:
//   1. `staffing_defaults` through lib/program/staffing.js#readStaffing (the ONE reader — this file
//      never spells a settings SELECT for that row);
//   2. the delegate default through lib/program/economy-wiring.js#buildEconomyDeps(...).delegateDefault
//      (the delegate-pref mirror the program already folds), to decide the TL-default ask.
//
// WHAT IT WRITES. Nothing but ONE owner question per box ("one owner question per box"), and
// only when `--dry-run` is absent. It NEVER writes a routing rule and NEVER writes a setting — the
// owner's answer is applied by the EM (the sa skill's Part B text), not here. The dry run opens
// nothing at all.
//
// HOW A PROPOSAL IS BUILT ("Do not add keyword or cue lists that map brief words to
// models"; "Do not hard-code a 'strong model' anywhere"). Every DISTINCT `set_by[].said` becomes ONE
// proposal. There is deliberately NO word→model mapping and NO word→scope cue list: a `set_by` row
// carries only {role, harness, said, at}, so the words cannot be tied to a ticket from structure
// alone. Every proposal therefore shows the GLOBAL `memda_routing_rule set` call AND offers the owner
// the per-lane alternative in the same question, and the owner picks.
//
// IDEMPOTENT BY CONSTRUCTION: the question text is a pure function of the stored words (no clock, no
// id), so a second run asks the identical question and the owner-question store's dedupe returns
// the row already open (`reused: true`) instead of a second row.
//
// A share of the plumbing is a test seam (`{io, getSetting, delegateDefault, openQuestion}`), never a
// feature: a test drives `main(argv, deps)` in process and never touches `~/.memda/data`.

const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('../lib/data-dir');
const { readStaffing, HARNESSES } = require('../lib/program/staffing');
const { OWNER_QUESTION_TEXT_MAX, HOW_TO_ANSWER_MAX, ASK_MAX } = require('../lib/program/owner-questions');

const USAGE = [
  'usage: node bin/lane-model-rules-migrate.js [--db <path>] [--session <asker>] [--program <id>] [--dry-run] [--json]',
  '',
  '  --db <path>        core.db to read (default: <data dir>/core.db)',
  '  --session <id>     the session that ASKS the owner (required unless --dry-run)',
  '  --program <id>     the program the question belongs to (optional)',
  '  --dry-run          print the proposals and open NOTHING (writes nothing)',
  '  --json             print the report as JSON',
].join('\n');

// The three proposal choices. `keep_global` is the only one that creates anything.
const CHOICE_KEEP_GLOBAL = 'keep as a global rule';
const CHOICE_ONE_LANE_ONLY = 'it was for one lane only (drop it)';
const CHOICE_REMOVE = 'remove';
const PROPOSAL_CHOICES = Object.freeze([CHOICE_KEEP_GLOBAL, CHOICE_ONE_LANE_ONLY, CHOICE_REMOVE]);

/**
 * `--db`, `--session`, `--program`, the two flags. Unknown arguments are an error (exit 2), never
 * ignored — a typo'd flag must not silently become a dry run.
 */
function parseArgs(argv) {
  const opts = { db: null, session: null, program: null, dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') { opts.db = argv[i + 1]; i += 1; }
    else if (arg === '--session') { opts.session = argv[i + 1]; i += 1; }
    else if (arg === '--program') { opts.program = argv[i + 1]; i += 1; }
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else return { error: `unknown argument: ${arg}` };
  }
  return opts;
}

/** The distinctness key: lower-cased, whitespace collapsed. The VERBATIM text is what is proposed. */
function normalizeSaid(value) {
  return String(value === null || value === undefined ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * PURE. One entry per DISTINCT `set_by[].said`, in first-seen order, carrying the VERBATIM words and
 * the role/harness rows they were written for. A blank saying is skipped (there is nothing to quote).
 * @param {{set_by?:Array<{role:string,harness:string,said:string,at?:string}>}} staffing
 * @returns {Array<{said:string, norm:string, rows:Array<object>}>}
 */
function distinctSayings(staffing) {
  const rows = Array.isArray(staffing && staffing.set_by) ? staffing.set_by : [];
  const byNorm = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const said = String(row.said === null || row.said === undefined ? '' : row.said).trim();
    if (!said) continue;
    const norm = normalizeSaid(said);
    const entry = byNorm.get(norm);
    if (entry) entry.rows.push(row);
    else byNorm.set(norm, { said, norm, rows: [row] });
  }
  return [...byNorm.values()];
}

/** The exact `memda_routing_rule set` call the owner's "keep as a global rule" answer would make. */
function globalSetCall(said) {
  return { action: 'set', text: said, scope: 'global' };
}

/**
 * PURE. ONE proposal per distinct saying. The text quotes the words verbatim, shows the exact global
 * `memda_routing_rule set` call, and offers the per-lane alternative — no cue list decides for the
 * owner (the words cannot be tied to a ticket from structure alone).
 */
function proposalFor(said, index) {
  const call = globalSetCall(said);
  const text = `${index}. "${said}" — ${CHOICE_KEEP_GLOBAL} -> memda_routing_rule ${JSON.stringify(call)}; `
    + `${CHOICE_ONE_LANE_ONLY} -> no rule; ${CHOICE_REMOVE} -> no rule`;
  return { index, said, scope: 'global', choices: [...PROPOSAL_CHOICES], set_call: call, text };
}

/**
 * PURE. The TL-default ask: present ONLY when a TL staffing entry runs the delegate default
 * model, because then an escalation to the TL default can never move a lane up. The model is
 * read at runtime from the owner's own stored entry, never named by code.
 */
function tlDefaultAsk(staffing, delegateDefault) {
  if (typeof delegateDefault !== 'function') return null;
  const tl = (staffing && staffing.tl) || {};
  const matched = [];
  for (const harness of HARNESSES) {
    const entry = tl[harness];
    if (!entry || !entry.model) continue;
    let fallback = null;
    try { fallback = delegateDefault(harness); } catch { fallback = null; /* expected: no mirror row -> no delegate default to compare */ }
    if (fallback && typeof fallback === 'object' && fallback.model && fallback.model === entry.model) {
      matched.push({ harness, model: entry.model });
    }
  }
  if (!matched.length) return null;
  const named = matched.map((row) => `${row.harness} (${row.model})`).join(', ');
  return {
    harnesses: matched.map((row) => row.harness),
    current: matched,
    text: `Also: your TL staffing default equals the delegate default for ${named} — which model should the TL default be? Reply with a model id or phrase.`,
  };
}

/**
 * PURE. The two halves of the one question: the proposals and (when it applies) the TL-default ask.
 * @returns {{proposals:Array<object>, tl_ask:object|null}}
 */
function buildProposals({ staffing, delegateDefault } = {}) {
  const proposals = distinctSayings(staffing).map((entry, i) => proposalFor(entry.said, i + 1));
  return { proposals, tl_ask: tlDefaultAsk(staffing, delegateDefault) };
}

const QUESTION_HEADER = 'Owner-confirmed migration: your stored staffing words become routing rules. '
  + 'For each set of your own words below, pick one.';
const HOW_TO_ANSWER = "Answer each numbered set: 'keep' (a global rule), 'one lane' (it was for one lane "
  + 'only — no rule), or \'remove\' (no rule). If the TL ask is present, name the model the TL should '
  + 'default to. I apply exactly your choice with memda_routing_rule.';

/** PURE. The single owner question: every proposal, then the TL-default ask when it applies. */
function buildQuestion({ proposals = [], tl_ask: tlAsk = null } = {}) {
  const lines = [QUESTION_HEADER];
  for (const proposal of proposals) lines.push(proposal.text);
  if (tlAsk) lines.push(tlAsk.text);
  return { question: lines.join('\n'), how_to_answer: HOW_TO_ANSWER, ask: buildAsk({ count: proposals.length, tlAsk }) };
}

/**
 * The ONE line the owner answers — the same decision QUESTION_HEADER/HOW_TO_ANSWER above
 * describe, in a single sentence: keep each set as a global rule, keep it for one lane, or remove it, plus
 * the TL default model when that ask applies. The set count is the only interpolation, and the
 * count-free wording is used if it ever would not fit, so the result is always 12..200 chars ending in
 * "?". PURE.
 * @returns {string}
 */
function buildAsk({ count = 0, tlAsk = null } = {}) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.round(Number(count))) : 0;
  const sets = `${n} stored staffing word set${n === 1 ? '' : 's'}`;
  const body = tlAsk
    ? `Should your ${sets} become routing rules — keep, one lane, or remove each — and which model should the TL default to?`
    : `Should your ${sets} become routing rules — keep, one lane, or remove each?`;
  if (body.length <= ASK_MAX) return body;
  return (tlAsk
    ? 'Should your stored staffing words become routing rules — keep, one lane, or remove each — and which model should the TL default to?'
    : 'Should your stored staffing words become routing rules — keep, one lane, or remove each?').slice(0, ASK_MAX);
}

/**
 * The whole migration, over injected readers. NEVER writes a rule and NEVER writes a setting: the only
 * write is the one owner question, and only when `dryRun` is false.
 *
 * @param {{getSetting:Function, delegateDefault?:Function, openQuestion?:Function, dryRun?:boolean,
 *          askerSessionId?:string, programId?:string|null}} deps
 * @returns {Promise<object>} the report
 */
async function runMigration(deps = {}) {
  const { getSetting, delegateDefault = null, openQuestion = null, dryRun = true } = deps;
  const askerSessionId = String(deps.askerSessionId === null || deps.askerSessionId === undefined ? '' : deps.askerSessionId).trim();
  const programId = deps.programId === null || deps.programId === undefined || String(deps.programId).trim() === ''
    ? null : String(deps.programId).trim();
  const staffing = readStaffing({ getSetting });
  const { proposals, tl_ask: tlAsk } = buildProposals({ staffing, delegateDefault });
  const { question, how_to_answer: howToAnswer, ask } = buildQuestion({ proposals, tl_ask: tlAsk });
  const report = {
    proposals, tl_ask: tlAsk, question, how_to_answer: howToAnswer, ask,
    distinct_words: proposals.length, opened: 0, reused: 0, dry_run: Boolean(dryRun),
  };
  if (!proposals.length && !tlAsk) return { ...report, nothing_to_do: true };
  if (question.length > OWNER_QUESTION_TEXT_MAX || howToAnswer.length > HOW_TO_ANSWER_MAX) {
    return { ...report, ok: false, code: 'question_too_long', length: question.length };
  }
  // DRY RUN: print and stop. Nothing is opened, nothing is written.
  if (dryRun) return { ...report, would_open: true };
  if (!askerSessionId) return { ...report, ok: false, code: 'asker_session_required' };
  if (typeof openQuestion !== 'function') return { ...report, ok: false, code: 'store_unavailable' };
  const result = await openQuestion({ askerSessionId, programId, ask, question, howToAnswer });
  if (!result || result.ok !== true) {
    return { ...report, ok: false, code: (result && result.code) || 'store_unavailable' };
  }
  return { ...report, ok: true, opened: result.reused ? 0 : 1, reused: result.reused ? 1 : 0, question_id: result.question ? result.question.id : null };
}

// ---------------------------------------------------------------------------------------------
// Production plumbing. A read-only handle (never a write handle: `{readonly: true}`), so the script
// adds no SQLite writer surface. The one write — the owner question — rides CTM's own db module.
// ---------------------------------------------------------------------------------------------

/** The settings reader the program's own readers take, over an already-open READ-ONLY handle. */
function settingReader(db) {
  return (key, defaultValue) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key));
    if (!row) return defaultValue;
    return JSON.parse(row.value);
  };
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(name));
  } catch {
    /* expected: a handle that cannot answer sqlite_master has no table -- the mirror then answers null */
    return false;
  }
}

/** `buildEconomyDeps(...).delegateDefault` over the SAME read-only handle. */
function delegateDefaultReader(db) {
  const { createDelegatePrefMirrorStore } = require('../lib/storage/delegate-pref-mirror-store');
  const { buildEconomyDeps } = require('../lib/program/economy-wiring');
  const mirror = createDelegatePrefMirrorStore({
    getCoreDb: () => db,
    tableExists: (name) => tableExists(db, name),
  });
  return buildEconomyDeps({ dbModule: { delegatePrefMirror: mirror } }).delegateDefault;
}

/**
 * The production owner-question open. Lazy: a dry run never loads the CTM db module. The row is
 * written through CTM's OWN owner mutation (`db.programStoreMutate`), so this file holds no write
 * handle and no second program-store writer exists.
 */
function productionOpenQuestion({ askerSessionId, programId, ask, question, howToAnswer }) {
  const { createOwnerQuestions } = require('../lib/program/owner-questions');
  const dbModule = require('../db');
  if (typeof dbModule.programStoreMutate !== 'function') {
    return Promise.resolve({ ok: false, code: 'store_unavailable' });
  }
  const ownerQuestions = createOwnerQuestions({
    store: (op, args) => dbModule.programStoreMutate(op, args),
    db: () => (typeof dbModule.dbFor === 'function' ? dbModule.dbFor('programs') : null),
  });
  return ownerQuestions.open({ askerSessionId, programId, ask, question, howToAnswer });
}

/** The read-only handle this run uses: `--db`, else `<data dir>/core.db`. */
function resolveDbPath(dbArg) {
  if (dbArg) return path.resolve(dbArg);
  return path.join(path.resolve(getDataDir()), 'core.db');
}

function reportLines(report) {
  if (report.nothing_to_do) return ['lane-model-rules-migrate: nothing to migrate (no stored staffing words, no TL-default ask).'];
  const lines = [
    `lane-model-rules-migrate: ${report.distinct_words} distinct staffing word(s)${report.tl_ask ? ' + TL-default ask' : ''}`,
    report.question,
  ];
  if (report.ok === false) lines.push(`REFUSED: ${report.code}`);
  else if (report.dry_run) lines.push('(dry run: nothing was opened, nothing was written)');
  else lines.push(report.reused ? 'the owner question is already open (reused; no second row).' : 'opened ONE owner question.');
  return lines;
}

/**
 * `io` is a test seam, not a feature: `{stdout, stderr}` receive the report text; `deps` may inject
 * `{getSetting, delegateDefault, openQuestion}` so a test never opens the live store.
 */
async function main(argv, deps = {}) {
  const stdout = typeof deps.stdout === 'function' ? deps.stdout : (text) => { process.stdout.write(text); };
  const stderr = typeof deps.stderr === 'function' ? deps.stderr : (text) => { process.stderr.write(text); };
  const parsed = parseArgs(argv);
  if (parsed.error) { stderr(`lane-model-rules-migrate: ${parsed.error}\n${USAGE}\n`); return 2; }
  if (parsed.help) { stdout(`${USAGE}\n`); return 0; }
  const dbPath = resolveDbPath(parsed.db);
  if (!fs.existsSync(dbPath)) { stderr(`lane-model-rules-migrate: database not found: ${dbPath}\n`); return 2; }
  // Read-only, always: this script never writes the store.
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true });
  let report;
  try {
    report = await runMigration({
      getSetting: deps.getSetting || settingReader(db),
      delegateDefault: deps.delegateDefault || delegateDefaultReader(db),
      openQuestion: deps.openQuestion !== undefined ? deps.openQuestion : productionOpenQuestion,
      dryRun: parsed.dryRun,
      askerSessionId: parsed.session,
      programId: parsed.program,
    });
  } finally {
    db.close();
  }
  if (parsed.json) stdout(`${JSON.stringify({ db: dbPath, ...report }, null, 2)}\n`);
  else stdout(`${reportLines(report).join('\n')}\n`);
  return report.ok === false ? 1 : 0;
}

module.exports = {
  parseArgs, normalizeSaid, distinctSayings, globalSetCall, proposalFor, tlDefaultAsk, buildProposals,
  buildQuestion, runMigration, main, settingReader, delegateDefaultReader, resolveDbPath,
  PROPOSAL_CHOICES, CHOICE_KEEP_GLOBAL, CHOICE_ONE_LANE_ONLY, CHOICE_REMOVE, QUESTION_HEADER, HOW_TO_ANSWER, USAGE,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`lane-model-rules-migrate: ${(error && error.stack) || error}\n`);
    process.exitCode = 1;
  });
}
