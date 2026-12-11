#!/usr/bin/env node
'use strict';

// The census, promoted from a scratch script to the tool the report quotes.
//
// WHY IT EXISTS. The naive census calls the scanner's inner function and counts record TYPES, which
// reported "no new record types" for 0.163.0 while CTM refused 265 of 505 real sessions because of
// the KEYS inside a known type (`thread_settings_applied`). This tool calls the PRODUCTION entry
// point instead: readCodexHistoryTransitionSnapshot = owned-rollout resolution + the native prefix
// reader + the scanner; when the scan completes it also runs the planner (inspectTransition), so the
// first refusal of the REAL chain is what gets reported. The naive count is wrong.
//
// Note (the census harness, not production, showed 65 `canonical_history_path_unavailable`): this
// tool derives each session's storage root from the session's OWN jsonl_path -- the directory whose
// last `sessions` segment holds the rollout -- instead of assuming one ~/.codex home for every row.
// The corresponding root receipt is built the same way CTM's launch path builds it
// (lib/codex-paths.js codexSessionsRootReceipt), so what is measured here is what production reads.
//
// READ-ONLY. The database is opened `readonly` + `fileMustExist` and is never written; no file is
// created anywhere; no port is contacted.
//
// usage:
//   node bin/census-codex-lead-history.js [--since YYYY-MM-DD] [--limit N] [--only <ctm-session-prefix>]
//                                         [--db <path to core.db>] [--explain <ctm-session-prefix>]
//
//   --since   oldest modified_at to include (default 2026-10-01)
//   --limit   newest sessions to scan (default 1000: above the table's 505 rows, so a full table by default)
//   --only    only sessions whose ctm_session_id starts with this prefix
//   --explain also print the snapshot's summary fields for the matching session(s), and for a
//             `thread_settings_applied` refusal the lineage set vs the failing record's thread_id
//
// exit 0 the table printed · 1 usage error · 2 the database could not be opened read-only.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const op = require('../lib/history-transition-read-op');
const { readNativeHistoryPrefix } = require('../lib/codex-native-history-prefix');
const { inspectTransition } = require('../lib/harness-history-transition');
const codexPaths = require('../lib/codex-paths');
const { CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT } = require('../lib/codex-harness-qualification');

const DEFAULT_DB = path.join(os.homedir(), '.memda', 'data', 'core.db');
const DEFAULT_SINCE = '2026-10-01';
const DEFAULT_LIMIT = 1000;
const EXAMPLES_PER_REASON = 4;
const EXPLAIN_GENERATION = 'census-codex-lead-history';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// The target recipe: a routed DeepSeek V4.1 Flash target (any provider id other than the
// source's; the planner only compares them) with the
// qualified harness version and the qualified compaction receipt. Per-session fields (approval
// policy, sandbox policy, cyber access program) are copied from the scanned snapshot.
const TARGET_RECIPE_BASE = Object.freeze({
  providerId: 'census-routed-target',
  routeId: 'census-routed-target',
  origin: 'routed-proxy',
  harness: 'codex-cli',
  controlAdapterVersion: CODEX_CONTROL_ADAPTER,
  harnessVersion: '0.163.0',
  wireModelId: 'deepseek-v4p1-flash',
  contextTokens: 1049000,
  usableContextTokens: 996550,
  nativeCompactThresholdTokens: 944100,
  plannedRequestOutputTokens: 65536,
  compactHash: null,
  compactHashStatus: 'known-absent-with-native-schema-receipt',
  compactHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT,
  catalogSha256: '0'.repeat(64),
});

// One row per CTM session, newest agent_sessions row first ("the newest row per session").
const SESSION_QUERY = `SELECT ctm_session_id, agent_session_id, jsonl_path, max(modified_at) AS modified_at
  FROM agent_sessions
  WHERE lower(provider) = 'codex' AND ctm_session_id IS NOT NULL AND ctm_session_id <> ''
    AND jsonl_path IS NOT NULL AND modified_at > ?
  GROUP BY ctm_session_id
  ORDER BY modified_at DESC
  LIMIT ?`;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/census-codex-lead-history.js [--since YYYY-MM-DD] [--limit N] [--only <ctm-session-prefix>] [--db <path>] [--explain <ctm-session-prefix>]',
    '  --since <date>   oldest modified_at to include (default 2026-10-01)',
    '  --limit <n>      newest sessions to scan (default 1000)',
    '  --only <prefix>  only sessions whose ctm_session_id starts with this prefix',
    '  --db <path>      core.db to read (default ~/.memda/data/core.db, opened read-only)',
    '  --explain <prefix> print the snapshot summary (and, for a thread_settings_applied refusal,',
    '                   the lineage set vs the failing record thread_id) for matching session(s)',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { help: false, since: DEFAULT_SINCE, limit: DEFAULT_LIMIT, only: null, db: DEFAULT_DB, explain: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (['--since', '--limit', '--only', '--db', '--explain'].includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--since') parsed.since = value;
      else if (arg === '--limit') parsed.limit = value;
      else if (arg === '--only') parsed.only = value;
      else if (arg === '--explain') parsed.explain = value;
      else parsed.db = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  if (!DATE_RE.test(parsed.since)) throw new UsageError(`--since must be YYYY-MM-DD, got ${parsed.since}`);
  const limit = Number(parsed.limit);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new UsageError(`--limit must be a positive integer, got ${parsed.limit}`);
  parsed.limit = limit;
  return parsed;
}

function openReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error(`${dbPath} does not exist`);
  const stat = fs.statSync(dbPath);
  if (!stat.isFile()) throw new Error(`${dbPath} is not a file`);
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

// The storage root of THIS session, taken from its own rollout path. Codex writes
// <codexHome>/sessions/<date>/rollout-<ts>-<uuid>.jsonl, so the codex home is the parent of the
// `sessions` segment; the receipt is the same object the launch path captures. A jsonl_path with no
// `sessions` segment is not a Codex rollout path this tool can speak about -- reported, not guessed.
function storageRootForSession(jsonlPath) {
  const segments = path.resolve(jsonlPath).split(path.sep);
  const index = segments.lastIndexOf('sessions');
  if (index <= 0) return { codexHome: null, sessionsDir: null, receipt: null };
  const codexHome = segments.slice(0, index).join(path.sep) || path.sep;
  const sessionsDir = segments.slice(0, index + 1).join(path.sep);
  return { codexHome, sessionsDir, receipt: codexPaths.codexSessionsRootReceipt({ codexHomePath: codexHome, sessionsDir }) };
}

// The methodology, one session at a time: the production read path, then the planner. Keeping
// only the key (never the snapshot) is what lets this run over every session in the window.
function scanSession(row) {
  const storage = storageRootForSession(row.jsonl_path);
  if (!storage.receipt) {
    return { key: `scan:${storage.codexHome ? 'history_storage_root_unavailable' : 'census_jsonl_path_unexpected'}`, storage };
  }
  let snapshot;
  try {
    snapshot = op.readCodexHistoryTransitionSnapshot({
      db: row.db,
      ctmSessionId: row.ctm_session_id,
      sourceThreadId: row.agent_session_id,
      processGeneration: 0,
      storageRootReceipt: storage.receipt,
      maxBytes: op.MAX_SCAN_BYTES,
    });
  } catch (error) {
    // expected: a rollout deleted or replaced mid-scan is reported as a throw, never as a pass
    return { key: `scan:THROW:${String(error?.message || error).slice(0, 60)}`, storage, snapshot: null };
  }
  if (!snapshot.complete) return { key: `scan:${snapshot.reason}`, storage, snapshot };
  const previousSettings = snapshot.previousSettings || {};
  const decision = inspectTransition({
    sourceRecipe: {
      providerId: previousSettings.modelProvider || 'openai',
      origin: 'native-codex',
      harness: 'codex-cli',
      controlAdapterVersion: CODEX_CONTROL_ADAPTER,
      programVersion: previousSettings.programVersion,
      cyberAccessProgram: previousSettings.cyberAccessProgram,
      approvalPolicy: previousSettings.approvalPolicy,
      sandboxPolicy: previousSettings.sandboxPolicy,
      wireModelId: previousSettings.model,
      providerThreadId: row.agent_session_id,
    },
    targetRecipe: {
      ...TARGET_RECIPE_BASE,
      approvalPolicy: previousSettings.approvalPolicy,
      sandboxPolicy: previousSettings.sandboxPolicy,
      cyberAccessProgram: previousSettings.cyberAccessProgram,
    },
    snapshot,
  });
  return { key: decision.action === 'unsupported' ? `plan:${decision.reason}` : `OK:${decision.action}`, storage, snapshot };
}

function prefixed(value) {
  return String(value || '').slice(0, 8);
}

function printTable(rows, tallies, examples, { since, limit }) {
  const lines = [];
  lines.push(`sessions ${rows.length} (since ${since}, limit ${limit})`);  const ordered = [...tallies.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const width = ordered.reduce((max, [reason]) => Math.max(max, reason.length), 6);
  for (const [reason, count] of ordered) {
    lines.push(`${String(count).padStart(4)}  ${reason.padEnd(width)}  ${examples.get(reason).join(', ')}`);
  }
  if (!ordered.length) lines.push('    (no sessions matched)');
  lines.push(`total  ${[...tallies.values()].reduce((sum, count) => sum + count, 0)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

// The refusal the scanner returns for a `thread_settings_applied` record is the generic
// `unsupported_native_history_event`, so the failing RECORD has to be located. The scanner stops at
// its first refusal, and summarizing a slice that ends after the last `compacted` record uses the
// same start index as the full list -- so "does this slice refuse" is monotone there, and a binary
// search finds the refusing index in O(log n) scans instead of one scan per record.
function firstRefusalIndex(records, { threadId, lineageIds }) {
  const lastCompaction = records.findLastIndex((record) => record?.type === 'compacted');
  const startIndex = lastCompaction >= 0 ? lastCompaction : 0;
  let low = startIndex + 1;
  let high = records.length;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const summary = op.summarizeCodexHistoryRecords(records.slice(0, mid), {
      threadId, generation: EXPLAIN_GENERATION, lineageThreadIds: lineageIds,
    });
    if (summary.complete) low = mid + 1;
    else { found = mid - 1; high = mid - 1; }
  }
  return found;
}

function describeRefusal(root, threadId) {
  const lines = [];
  const prefix = readNativeHistoryPrefix(root.jsonl_path, { expectedThreadId: threadId, storageRoots: [root.storage.receipt.canonicalPath] });
  if (!prefix.ok) {
    lines.push(`  raw prefix read refused: ${prefix.reason}`);
    return lines;
  }
  lines.push(`  lineage ids (${prefix.lineageIds.length}): ${prefix.lineageIds.join(', ')}`);
  const index = firstRefusalIndex(prefix.records, { threadId, lineageIds: prefix.lineageIds });
  if (index < 0) {
    lines.push('  no refusing record found by re-summarizing prefixes (the refusal may be outside the scanned window)');
  } else {
    const record = prefix.records[index];
    const payload = record?.payload && typeof record.payload === 'object' ? record.payload : {};
    lines.push(`  first refusing record: index ${index}, type=${record?.type}, payload.type=${payload.type}`);
    if ('thread_id' in payload) {
      const owned = new Set(prefix.lineageIds.map((id) => String(id).toLowerCase()));
      lines.push(`    payload.thread_id=${payload.thread_id} in lineage=${owned.has(String(payload.thread_id).toLowerCase())}`);
    }
  }
  // Every thread_settings_applied record's thread_id against the computed lineage,
  // with its key set, so "the known keys are accounted for, so the thread_id is outside it" is
  // answerable from this output alone.
  const settingsRecords = prefix.records
    .map((record, at) => ({ record, at }))
    .filter(({ record }) => record?.type === 'event_msg' && record.payload?.type === 'thread_settings_applied');
  const owned = new Set(prefix.lineageIds.map((id) => String(id).toLowerCase()));
  lines.push(`  thread_settings_applied records: ${settingsRecords.length}`);
  for (const { record, at } of settingsRecords.slice(0, 8)) {
    const payload = record.payload;
    const keys = payload.thread_settings && typeof payload.thread_settings === 'object' ? Object.keys(payload.thread_settings) : [];
    lines.push(`    index ${at}: thread_id=${payload.thread_id ?? '(absent)'} in lineage=${payload.thread_id === undefined || payload.thread_id === null ? 'n/a' : owned.has(String(payload.thread_id).toLowerCase())} settings_keys=${keys.length}`);
  }
  return lines;
}

function explainSessions(rows, db) {
  for (const row of rows) {
    process.stdout.write(`\nexplain ${row.ctm_session_id}\n`);
    process.stdout.write(`  agent_session_id: ${row.agent_session_id}\n`);
    process.stdout.write(`  jsonl_path: ${row.jsonl_path}\n`);
    const storage = storageRootForSession(row.jsonl_path);
    process.stdout.write(`  codex_home: ${storage.codexHome || '(no sessions segment)'}\n`);
    process.stdout.write(`  storage_root: ${storage.receipt ? storage.receipt.canonicalPath : '(no receipt)'}`
      + `${storage.receipt ? ` fingerprint=${storage.receipt.fingerprint.slice(0, 12)}` : ''}\n`);
    const result = scanSession({ ...row, db });
    process.stdout.write(`  verdict: ${result.key}\n`);
    process.stdout.write(`  snapshot: ${result.snapshot ? JSON.stringify(result.snapshot, null, 2).split('\n').join('\n  ') : '(not captured: the scan never ran or threw)'}\n`);
    if (result.key === 'scan:unsupported_native_history_event' && storage.receipt) {
      for (const line of describeRefusal({ jsonl_path: row.jsonl_path, storage }, row.agent_session_id)) {
        process.stdout.write(`${line}\n`);
      }
    }
  }
}

function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const db = openReadOnly(args.db);
  try {
    const rows = db.prepare(SESSION_QUERY).all(args.since, args.limit)
      .filter((row) => !args.only || String(row.ctm_session_id).startsWith(args.only));
    const tallies = new Map();
    const examples = new Map();
    for (const row of rows) {
      const result = scanSession({ ...row, db });
      tallies.set(result.key, (tallies.get(result.key) || 0) + 1);
      const list = examples.get(result.key) || [];
      if (list.length < EXAMPLES_PER_REASON) list.push(prefixed(row.ctm_session_id));
      examples.set(result.key, list);
    }
    printTable(rows, tallies, examples, args);
    if (args.explain) {
      const matching = rows.filter((row) => String(row.ctm_session_id).startsWith(args.explain));
      if (!matching.length) process.stdout.write(`\nexplain ${args.explain}: no matching session\n`);
      else explainSessions(matching, db);
    }
  } finally {
    db.close();
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) process.stderr.write(`census-codex-lead-history: ${error.message}\n${usage()}\n`);
    else process.stderr.write(`census-codex-lead-history: ${error?.stack || error}\n`);
    process.exitCode = error instanceof UsageError ? 1 : 2;
  }
}

module.exports = { run, parseArgs, storageRootForSession, scanSession, firstRefusalIndex };
