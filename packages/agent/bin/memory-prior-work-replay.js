#!/usr/bin/env node
'use strict';

// The OFFLINE replay for the prior-work lookup. The pointer
// does NOT ship (no variant reached the 80% precision bar), so there is no
// live recall path and no env flag. This tool is the ONE remaining caller of memory/prior-work.js — a
// MEASUREMENT LIBRARY — and its whole job is to re-run `lookupPriorWork` + `decidePriorWork` over
// recorded turns and print the verdict counts and the two latency distributions, so a future decision
// can be made from live data instead of a probe.
//
// READ-ONLY, NO WRITES, NO INJECTION. Every database (`--ledger`, `--telemetry`, `--brain`) is opened
// read-only (`openCtmDb` / `brain.initReadonlyDb`, `query_only=ON`); this tool never writes a row and
// never injects a pointer anywhere — it prints a summary and exits. It may open the CTM database file
// directly (read-only) because that is the one supported offline read (`offlineCliReadEnv`).
//
// TWO INPUT MODES.
//   1. `--prompts <jsonl>` — the pre-telemetry path (and the only fully self-contained one): a JSONL
//      file of `{prompt, at_ms, session_id}` records, one per turn.
//   2. `--telemetry <telemetry.db>` (+ `--ledger <task-manager.db>`) — after `task_kind` telemetry
//      lands: read recent automatic attempts (`session_diagnostics.event='agent-memory-attempt'`) whose
//      bounded observation carries `task_kind` `bug` or `feature`, then resolve each turn's PROMPT text
//      read-only from CTM's conversation projection (`conversation_text_items_v2`, `kind='user_prompt'`).
//      A turn whose prompt text cannot be resolved is COUNTED as a skipped sample, never guessed.
//
// THE DECIDER IS THE PRODUCTION ONE. Completion goes through `llm/model-roles.js#completeForRole` with
// task `memory-prior-work` (role `background`), exactly as a live caller would; tests inject a fake
// `complete`, so the pure parts run with ZERO provider requests.

const fs = require('node:fs');
const priorWork = require('../memory/prior-work');
const { openCtmDb, offlineCliReadEnv } = require('../memory/ctm-session-context');

const DEFAULT_LIMIT = 50;
const DEFAULT_SINCE_DAYS = 7;
// The one automatic-attempt diagnostic event (`lib/api/agent-memory.js#ATTEMPT_DIAGNOSTIC`).
const ATTEMPT_EVENT = 'agent-memory-attempt';
// The task_kinds this tool selects (a bug/feature turn is the only kind the pointer was ever for).
const WANTED_KINDS = Object.freeze(['bug', 'feature']);

// ── pure argument parsing ────────────────────────────────────────────────────────────────────────
/**
 * Parse argv (no side effects). Returns every recognised field, or `{help:true}` for `--help`/`-h`.
 * A bare `--flag` with no value yields `null` (never `undefined`), so a missing value is visible.
 */
function parseArgs(argv = []) {
  const out = {
    ledger: null, telemetry: null, brain: null, prompts: null,
    since: null, repo: null, limit: DEFAULT_LIMIT, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => (i + 1 < argv.length ? argv[++i] : null);
    if (arg === '--ledger') out.ledger = value();
    else if (arg === '--telemetry') out.telemetry = value();
    else if (arg === '--brain') out.brain = value();
    else if (arg === '--prompts') out.prompts = value();
    else if (arg === '--since') out.since = value();
    else if (arg === '--repo') out.repo = value();
    else if (arg === '--limit') out.limit = Number(value());
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  if (!Number.isSafeInteger(out.limit) || out.limit <= 0) out.limit = DEFAULT_LIMIT;
  return out;
}

/** `--since <iso>` -> epoch ms; an absent/unparseable value falls back to `days` before `now`. */
function parseSince(value, { now = Date.now(), days = DEFAULT_SINCE_DAYS } = {}) {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return now - days * 86400000;
}

// ── pure summary ─────────────────────────────────────────────────────────────────────────────────
/** Nearest-rank percentile over an ASCENDING array (the same convention as bin/memory-retrieval-replay). */
function percentile(sorted, p) {
  if (!Array.isArray(sorted) || !sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/**
 * Count verdicts and the two latency distributions over the replay rows. Pure: `rows` is an array of
 * `{verdict, lookup_ms, decider_ms}`. An unrecognised verdict is counted under `error` (fail closed —
 * the same rule the decider itself applies).
 */
function summarize(rows = []) {
  const verdicts = { yes: 0, no: 0, error: 0, skipped: 0 };
  const lookup = [];
  const decider = [];
  let total = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    total += 1;
    const verdict = Object.prototype.hasOwnProperty.call(verdicts, row.verdict) ? row.verdict : 'error';
    verdicts[verdict] += 1;
    if (Number.isFinite(row.lookup_ms)) lookup.push(row.lookup_ms);
    if (Number.isFinite(row.decider_ms)) decider.push(row.decider_ms);
  }
  lookup.sort((a, b) => a - b);
  decider.sort((a, b) => a - b);
  return {
    total,
    verdicts,
    lookup_ms: { p50: percentile(lookup, 50), p95: percentile(lookup, 95), samples: lookup.length },
    decider_ms: { p50: percentile(decider, 50), p95: percentile(decider, 95), samples: decider.length },
  };
}

function formatSummary(summary, { title = 'Prior-work replay' } = {}) {
  const v = summary.verdicts;
  return [
    title,
    `  turns: ${summary.total}   yes=${v.yes} no=${v.no} error=${v.error} skipped=${v.skipped}`,
    `  lookup latency:  p50=${summary.lookup_ms.p50} ms p95=${summary.lookup_ms.p95} ms (n=${summary.lookup_ms.samples})`,
    `  decider latency: p50=${summary.decider_ms.p50} ms p95=${summary.decider_ms.p95} ms (n=${summary.decider_ms.samples})`,
  ].join('\n');
}

// ── record loading ───────────────────────────────────────────────────────────────────────────────
/** Parse a `--prompts` JSONL file into `{prompt, at_ms, session_id}` records (bad lines dropped). */
function parsePromptsJsonl(text) {
  const records = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row = null;
    try { row = JSON.parse(trimmed); } catch { row = null; } // expected: a malformed line is dropped
    if (!row || typeof row !== 'object' || typeof row.prompt !== 'string') continue;
    records.push({
      prompt: row.prompt,
      at_ms: Number.isFinite(Number(row.at_ms)) ? Number(row.at_ms) : null,
      session_id: typeof row.session_id === 'string' ? row.session_id : null,
    });
  }
  return records;
}

/** The bounded `task_kind` inside a stored observation, or null. Never trusts an out-of-set literal. */
function observationTaskKind(detailsJson) {
  let parsed = null;
  try { parsed = JSON.parse(String(detailsJson || '')); } catch { return null; } // expected: bad JSON -> no kind
  const obs = parsed && typeof parsed === 'object' ? parsed.observation : null;
  const kind = obs && typeof obs === 'object' && typeof obs.task_kind === 'string' ? obs.task_kind : null;
  return kind && WANTED_KINDS.includes(kind) ? kind : null;
}

/** SQLite `datetime('now')` ('YYYY-MM-DD HH:MM:SS', UTC) -> epoch ms. */
function sqliteDateToMs(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Recent automatic attempts whose observation carries a wanted `task_kind`, newest first. Read-only;
 * never throws — an unreadable database yields `[]`.
 */
function readAttempts(dbPath, { sinceMs, limit = DEFAULT_LIMIT } = {}) {
  const opened = openCtmDb({ dbPath, readonly: true, env: offlineCliReadEnv() });
  if (!opened.db) return [];
  const { db } = opened;
  try {
    const rows = db.prepare(
      'SELECT session_id, details_json, created_at FROM session_diagnostics '
      + 'WHERE event = ? ORDER BY created_at DESC LIMIT ?'
    ).all(ATTEMPT_EVENT, Math.max(limit * 20, limit));
    const out = [];
    for (const row of rows) {
      const kind = observationTaskKind(row.details_json);
      if (!kind) continue;
      const atMs = sqliteDateToMs(row.created_at);
      if (sinceMs != null && atMs != null && atMs < sinceMs) continue;
      out.push({ session_id: typeof row.session_id === 'string' ? row.session_id : null, at_ms: atMs, task_kind: kind });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    // expected: a missing/older table is an empty attempt set, never a throw
    return [];
  } finally {
    db.close();
  }
}

/** The nearest `user_prompt` text at/before `atMs` for a session, read-only from the CTM projection. */
function readPromptText(dbPath, sessionId, atMs) {
  if (!sessionId) return null;
  const opened = openCtmDb({ dbPath, readonly: true, env: offlineCliReadEnv() });
  if (!opened.db) return null;
  const { db } = opened;
  try {
    const row = db.prepare(
      "SELECT text FROM conversation_text_items_v2 WHERE session_id = ? AND kind = 'user_prompt' "
      + 'AND (? IS NULL OR created_at_ms <= ?) ORDER BY created_at_ms DESC LIMIT 1'
    ).get(sessionId, atMs, atMs);
    return row && typeof row.text === 'string' ? row.text : null;
  } catch {
    // expected: a database without the projection table yields no prompt text
    return null;
  } finally {
    db.close();
  }
}

// ── the replay ───────────────────────────────────────────────────────────────────────────────────
/**
 * Run the lookup + the decider over `records` and collect one row per turn. Pure over its injected
 * seams (`lookup`, `decide`), so a test drives the whole sweep with fakes and no provider.
 */
async function replay({ records, lookup, decide, remainingMs = null }) {
  const rows = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec.prompt !== 'string') continue;
    const found = await lookup({
      prompt: rec.prompt, promptAtMs: rec.at_ms, sessionId: rec.session_id,
      workspaceRoot: rec.workspace_root || null, remainingMs,
    });
    const hits = (found && Array.isArray(found.hits)) ? found.hits : [];
    const decision = await decide({ prompt: rec.prompt, hits, remainingMs });
    rows.push({
      session_id: rec.session_id || null,
      task_kind: rec.task_kind || null,
      verdict: decision && decision.verdict ? decision.verdict : 'error',
      hitIndex: decision && Number.isInteger(decision.hitIndex) ? decision.hitIndex : null,
      hits: hits.length,
      lookup_ms: found && Number.isFinite(found.ms) ? found.ms : null,
      decider_ms: decision && Number.isFinite(decision.ms) ? decision.ms : null,
    });
  }
  return rows;
}

const HELP = [
  'memory-prior-work-replay — offline replay for the prior-work lookup (measurement only)',
  '',
  'Usage:',
  '  node bin/memory-prior-work-replay.js --prompts <turns.jsonl> [--repo <path>] [--brain <db>]',
  '  node bin/memory-prior-work-replay.js --telemetry <telemetry.db> --ledger <task-manager.db> [--brain <db>]',
  '',
  'Options:',
  '  --prompts <jsonl>    turns ({prompt, at_ms, session_id}); the pre-telemetry input',
  '  --telemetry <db>     CTM telemetry.db (session_diagnostics); read-only',
  '  --ledger <db>        CTM task-manager.db (prompt-text projection); read-only',
  '  --brain <db>         memda brain database; read-only',
  '  --repo <path>        working directory for the one `git log` call',
  '  --since <iso>        only attempts at/after this time (default: 7 days ago)',
  '  --limit <n>          max turns to replay (default: 50)',
  '  --json               print the summary as JSON',
].join('\n');

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { process.stdout.write(`${HELP}\n`); return null; }

  const sinceMs = opts.since ? parseSince(opts.since) : null;
  let records = [];
  if (opts.prompts) {
    records = parsePromptsJsonl(fs.readFileSync(opts.prompts, 'utf8')).slice(0, opts.limit);
  } else if (opts.telemetry) {
    const attempts = readAttempts(opts.telemetry, { sinceMs, limit: opts.limit });
    for (const a of attempts) {
      const prompt = readPromptText(opts.ledger, a.session_id, a.at_ms);
      if (!prompt) continue; // a turn with no resolvable prompt text is not guessed at
      records.push({ prompt, at_ms: a.at_ms, session_id: a.session_id, task_kind: a.task_kind });
    }
  } else {
    throw new Error('nothing to do: pass --prompts <jsonl> or --telemetry <db> (see --help)');
  }
  for (const rec of records) rec.workspace_root = opts.repo || null;

  const brain = require('../brain');
  const brainPath = opts.brain || brain.getDbPath();
  if (brainPath) brain.initReadonlyDb(brainPath);
  const complete = (args) => require('../llm/model-roles').completeForRole({ ...args, brain });

  const rows = await replay({
    records,
    lookup: (input) => priorWork.lookupPriorWork({ ...input, deps: { brain, ctm: opts.ledger || undefined } }),
    decide: (input) => priorWork.decidePriorWork({ ...input, complete }),
  });
  const summary = summarize(rows);
  const text = opts.json ? JSON.stringify(summary, null, 2)
    : formatSummary(summary, { title: `Prior-work replay (${records.length} turns)` });
  process.stdout.write(`${text}\n`);
  return summary;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`memory-prior-work-replay: ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs, parseSince, percentile, summarize, formatSummary,
  parsePromptsJsonl, observationTaskKind, sqliteDateToMs, readAttempts, readPromptText,
  replay, main, HELP, DEFAULT_LIMIT, DEFAULT_SINCE_DAYS, ATTEMPT_EVENT, WANTED_KINDS,
};
