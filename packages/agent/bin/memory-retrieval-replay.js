#!/usr/bin/env node
'use strict';

// The replay
// tool for the memory retrieval planner — the ONE way to re-run the offline arm experiment after the
// fact, on a static brain file and the injection ledger, with no live port and no private transcript.
//
// It is the public, tracked port of an earlier internal evaluation harness. What is KEPT: the two arms
// it actually compares —
// the production lexical search (arm "lexical", the ledger's own delivered ids / the raw prompt
// through the scoped search) and the planner's rewritten queries (arm "planner", the `R` arm) — plus
// the BLIND judge (one rubric call per prompt over the union of both arms' notes, so the judge never
// sees which arm proposed a note). What is DROPPED, deliberately: a private transcript reader
// (which would read provider JSONL from a user's home), the `A'`/`F` exploratory arms, and every write
// into the repo — the harness wrote `sample.jsonl`/`results.jsonl` beside itself; this tool writes
// NOTHING and prints to stdout (or the caller's `--out`).
//
// READ-ONLY, TWO SOURCES, ONE SEAM. `--brain <path>` is a static brain file, opened read-only
// (`brain.initReadonlyDb`, `{readonly:true, fileMustExist:true}`, `query_only=ON` — the live path is
// refused by construction). `--ledger <path>` is CTM's base database, opened read-only through `openCtmDb`, or the
// ledger is fetched from CTM (no `--ledger`). Arm R uses `memory/memory-planner.js#planMemory`
// (IMPORTED, never edited — another worker owns that file) and the model completion is the injected
// `complete` seam, so a test drives the whole sweep with a fake and makes ZERO provider requests.

const judge = require('../memory/memory-judge');
const planner = require('../memory/memory-planner');
const { openCtmDb, offlineCliReadEnv } = require('../memory/ctm-session-context');
// The eval-side judging call bounds are the eval LIBRARY's to declare (`eval/memory-replay/freeze.js`,
// the ONE site), imported here so this bin never re-spells `900`/`60000`.
const { JUDGE_MAX_TOKENS, JUDGE_TIMEOUT_MS } = require('../eval/memory-replay/freeze');

const DEFAULT_LEDGER_DAYS = 7;
// The clients whose turns the
// replay can read back — the SAME set CTM's turn reader declares
// (packages/ctm/lib/memory-injection-turn.js `READABLE_CLIENTS`) and memory-judge.js re-declares.
// Codex rows are replayed and judged exactly like Claude ones; a client outside this set has no reader.
const READABLE_CLIENTS = Object.freeze(['claude', 'codex']);
const MAX_PROMPT_CHARS = 4000;
const LEXICAL_LIMIT = 5;
const LEXICAL_POOL = 5;
const DEFAULT_CONTEXT_CHARS = 4000;
// The context-width sweep the brief names, verbatim.
const SWEEP_CONTEXT_CHARS = [0, 2000, 4000, 8000];
const REL_LABELS = new Set(['relevant', 'partial', 'irrelevant', 'stale_or_wrong']);

function clip(text, max) {
  const s = typeof text === 'string' ? text : (text === null || text === undefined ? '' : String(text));
  return s.length > max ? s.slice(0, max) : s;
}

function pct(a, b) { return b ? Math.round((1000 * a) / b) / 10 : 0; }

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

// ── ledger read (read-only) ──────────────────────────────────────────────────────────────────────

const LEDGER_BASE_COLUMNS = 'receipt_id, session_id, prompt_id, at_ms, note_ids_json, ranks_json, scores_json';
const LEDGER_PLAN_COLUMNS = 'plan_outcome, planner_ms';
const LEDGER_LEGACY_PLAN_COLUMNS = 'NULL AS plan_outcome, NULL AS planner_ms';

function parseJsonArray(raw) {
  try { const v = JSON.parse(String(raw == null ? '[]' : raw)); return Array.isArray(v) ? v : []; } catch { /* expected: hand-edited JSON column reads as no notes */ return []; }
}

/** The delivered-inject ledger rows for the window, from a sqlite FILE (read-only). */
function readLedgerRows(dbPath, { sinceMs, days = DEFAULT_LEDGER_DAYS, now = Date.now() } = {}) {
  // The one sanctioned direct read of CTM's database (tests/db-access-boundaries.test.js).
  const opened = openCtmDb({ dbPath, readonly: true, env: offlineCliReadEnv() });
  if (!opened.db) throw new Error(`ledger database not found: ${opened.dbPath}`);
  const { db } = opened;
  try {
    const names = new Set(db.prepare('PRAGMA table_info(memory_injections)').all().map((r) => r && r.name));
    // A pre-v85 ledger has no plan columns: list them as NULL so the row shape is version-stable.
    const plan = names.has('plan_outcome') && names.has('planner_ms') ? LEDGER_PLAN_COLUMNS : LEDGER_LEGACY_PLAN_COLUMNS;
    const since = Number.isFinite(sinceMs) ? sinceMs : now - days * 86400000;
    // The readable-client set is bound as one parameter per entry, so the SQL and the constant cannot
    // drift.
    const clientPlaceholders = READABLE_CLIENTS.map(() => '?').join(', ');
    return db.prepare(`
      SELECT ${LEDGER_BASE_COLUMNS}, ${plan}
      FROM memory_injections
      WHERE arm = 'inject' AND outcome = 'delivered' AND client IN (${clientPlaceholders}) AND at_ms >= ?
      ORDER BY at_ms ASC
    `).all(...READABLE_CLIENTS, since).map((row) => ({
      receipt_id: String(row.receipt_id || ''),
      session_id: String(row.session_id || ''),
      prompt_id: String(row.prompt_id || ''),
      at_ms: Number(row.at_ms) || 0,
      arm_a_note_ids: parseJsonArray(row.note_ids_json),
      arm_a_ranks: parseJsonArray(row.ranks_json),
      arm_a_scores: parseJsonArray(row.scores_json),
      plan_outcome: row.plan_outcome == null ? null : String(row.plan_outcome),
      planner_ms: row.planner_ms == null ? null : Number(row.planner_ms),
    }));
  } finally {
    db.close();
  }
}

/** The reply's own text, whichever shape the injected `complete` returned. */
function replyText(reply) {
  if (typeof reply === 'string') return reply;
  if (reply && typeof reply === 'object' && typeof reply.content === 'string') return reply.content;
  return '';
}

// ── the arms ─────────────────────────────────────────────────────────────────────────────────────

/** Arm "lexical": the production scoped search over the raw prompt, top `limit`. */
async function lexicalArm(search, prompt, scope, limit = LEXICAL_LIMIT) {
  const rows = await search(prompt, limit, scope);
  return (Array.isArray(rows) ? rows : []).map((r) => ({ id: String(r.id), score: Number.isFinite(r.score) ? Number(r.score) : null }));
}

/**
 * Arm "planner" (the eval's `R`): one `planMemory` call, then each of its queries through the SAME
 * scoped search; union, dedupe, top `limit` by production score. When the planner declines
 * (`needMemory === false`) the arm abstains — zero notes, which is exactly the fairness point the
 * eval's `kept_per_prompt` yield column exists to show.
 */
async function plannerArm({ brain, search, rec, scope, contextChars, complete, limit = LEXICAL_POOL }) {
  const contextTail = contextChars > 0 ? clip(rec.context, contextChars) : null;
  const plan = await planner.planMemory({
    brain, prompt: clip(rec.prompt, MAX_PROMPT_CHARS), contextTail,
    jobKind: rec.job_kind || null, sessionId: rec.session_id || null, complete,
  });
  const scores = new Map();
  if (plan.needMemory !== false) {
    for (const query of Array.isArray(plan.queries) ? plan.queries : []) {
      const rows = await search(query, limit, scope);
      for (const r of Array.isArray(rows) ? rows : []) {
        const s = Number.isFinite(r.score) ? Number(r.score) : 0;
        if (!scores.has(String(r.id)) || scores.get(String(r.id)) < s) scores.set(String(r.id), s);
      }
    }
  }
  const picks = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, LEXICAL_LIMIT)
    .map(([id, score]) => ({ id, score }));
  return { plan, picks };
}

// ── the blind judge ──────────────────────────────────────────────────────────────────────────────

/** The judge card (prompt + context + the union of both arms' notes), the eval's `JUDGE_SYSTEM` shape. */
function buildJudgeCard(rec, notes, contextChars) {
  const lines = ['PROMPT:', clip(rec.prompt, MAX_PROMPT_CHARS) || '(empty)', ''];
  const context = contextChars > 0 ? clip(rec.context, contextChars) : '';
  lines.push('CONTEXT:', context || '(none)', '', 'NOTES:');
  if (!notes.length) lines.push('(none)');
  for (const note of notes) { lines.push(`- id=${note.id}`); lines.push(`  ${clip(note.text, 2000) || '(empty)'}`); }
  return lines.join('\n');
}

/**
 * One blind judge call per prompt over the union of both arms' note ids, so the label a note gets is
 * independent of which arm proposed it. Returns `note_id -> {relevance, usage}`. Never throws: a
 * provider failure leaves the map empty and the record carries `judge_error`.
 */
async function judgeRecord({ rec, noteIds, notes, complete, judgeModel, contextChars }) {
  if (!noteIds.length) return { labels: new Map(), error: null };
  const card = buildJudgeCard(rec, notes, contextChars);
  const messages = [{ role: 'user', content: card }];
  let raw = null;
  try {
    raw = await complete({
      task: judge.TASK, feature: judge.TASK, temperature: 0, maxTokens: JUDGE_MAX_TOKENS, timeoutMs: JUDGE_TIMEOUT_MS,
      system: judge.RUBRIC, messages, model: judgeModel || null,
    });
  } catch (error) {
    return { labels: new Map(), error: (error && error.message) || 'provider_error' };
  }
  let answer = judge.parseAnswer(raw, noteIds);
  // One bounded re-ask on a malformed answer, the same rule memory-judge.js#askJudge applies.
  if (!answer.ok && replyText(raw).trim()) {
    const retry = await complete({
      task: judge.TASK, feature: judge.TASK, temperature: 0, maxTokens: JUDGE_MAX_TOKENS, timeoutMs: JUDGE_TIMEOUT_MS, system: judge.RUBRIC,
      messages: [...messages, { role: 'assistant', content: replyText(raw) }, { role: 'user', content: 'Reply with the JSON object only.' }],
      model: judgeModel || null,
    });
    answer = judge.parseAnswer(retry, noteIds);
  }
  const labels = new Map();
  if (answer.ok) for (const n of answer.notes) labels.set(String(n.id), { relevance: n.relevance, usage: n.usage });
  return { labels, error: answer.ok ? null : (answer.reason || 'parse_error') };
}

// ── the arm table ────────────────────────────────────────────────────────────────────────────────

function emptyDist() { return { pairs: 0, judged: 0, relevant: 0, partial: 0, irrelevant: 0, stale_or_wrong: 0, unjudged: 0 }; }

function finishDist(d, prompts) {
  return {
    ...d,
    precision_relevant: pct(d.relevant, d.judged),
    precision_relevant_or_partial: pct(d.relevant + d.partial, d.judged),
    noise_share: pct(d.irrelevant + d.stale_or_wrong, d.judged),
    kept_per_prompt: prompts ? Math.round((1000 * d.pairs) / prompts) / 1000 : 0,
    relevant_per_prompt: prompts ? Math.round((1000 * d.relevant) / prompts) / 1000 : 0,
    relevant_or_partial_per_prompt: prompts ? Math.round((1000 * (d.relevant + d.partial)) / prompts) / 1000 : 0,
  };
}

function scoreBucket(dist, picks, labels) {
  for (const pick of picks) {
    dist.pairs += 1;
    const label = labels.get(String(pick.id));
    if (label && REL_LABELS.has(label.relevance)) { dist.judged += 1; dist[label.relevance] += 1; } else { dist.unjudged += 1; }
  }
}

/**
 * Run both arms and the blind judge over `records` at one context width. Pure over its injected
 * seams (`search`, `complete`), so a test reproduces the whole table on a fixture brain with a fake
 * completion and no provider. Returns `{ lexical, planner, latency_ms, per_record }`.
 */
async function runArms({ brain, records, search, complete, noteText, judgeModel = null, contextChars = DEFAULT_CONTEXT_CHARS, scopeFor }) {
  const lexical = emptyDist();
  const plannerDist = emptyDist();
  const plannerLatency = [];
  const perRecord = [];
  for (const rec of records) {
    const scope = scopeFor ? scopeFor(rec) : (rec.scope || null);
    const lex = await lexicalArm(search, clip(rec.prompt, MAX_PROMPT_CHARS), scope);
    const { plan, picks } = await plannerArm({ brain, search, rec, scope, contextChars, complete });
    if (Number.isFinite(plan.plannerMs)) plannerLatency.push(plan.plannerMs);

    const union = [...new Set([...lex.map((n) => n.id), ...picks.map((n) => n.id)])];
    // The card (and the parse's shown-id set) carries only the notes whose text the brain has: an id
    // with no row is a missing note, and judging on partial evidence is never allowed (judge rule 2).
    const notes = union.map((id) => ({ id, text: noteText(id) })).filter((n) => n.text != null);
    const { labels, error } = await judgeRecord({ rec, noteIds: notes.map((n) => n.id), notes, complete, judgeModel, contextChars });

    scoreBucket(lexical, lex, labels);
    scoreBucket(plannerDist, picks, labels);
    perRecord.push({
      receipt_id: rec.receipt_id, session_id: rec.session_id,
      plan_outcome: plan.outcome, need_memory: plan.needMemory, planner_ms: plan.plannerMs,
      lexical_ids: lex.map((n) => n.id), planner_ids: picks.map((n) => n.id), judge_error: error,
    });
  }
  plannerLatency.sort((a, b) => a - b);
  return {
    prompts: records.length,
    lexical: finishDist(lexical, records.length),
    planner: finishDist(plannerDist, records.length),
    latency_ms: { planner_p50: quantile(plannerLatency, 50), planner_p95: quantile(plannerLatency, 95), samples: plannerLatency.length },
    per_record: perRecord,
  };
}

/** The context-width sweep — arm-R precision, yield and planner latency per setting. */
async function sweep({ brain, records, search, complete, noteText, judgeModel, scopeFor, settings = SWEEP_CONTEXT_CHARS }) {
  const out = [];
  for (const contextChars of settings) {
    const table = await runArms({ brain, records, search, complete, noteText, judgeModel, contextChars, scopeFor });
    out.push({
      context_chars: contextChars,
      planner_precision_relevant: table.planner.precision_relevant,
      planner_precision_relevant_or_partial: table.planner.precision_relevant_or_partial,
      planner_yield_per_prompt: table.planner.kept_per_prompt,
      planner_relevant_per_prompt: table.planner.relevant_per_prompt,
      planner_p95_ms: table.latency_ms.planner_p95,
      prompts: table.prompts,
    });
  }
  return out;
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────────

function fmtArm(label, d) {
  return `  ${label.padEnd(9)} pairs=${String(d.pairs).padStart(5)} judged=${String(d.judged).padStart(5)} `
    + `relevant=${String(d.precision_relevant).padStart(5)}% rel+partial=${String(d.precision_relevant_or_partial).padStart(5)}% `
    + `noise=${String(d.noise_share).padStart(5)}% kept/prompt=${d.kept_per_prompt}`;
}

function formatTable(table, { title }) {
  const lines = [title, `prompts: ${table.prompts}`];
  lines.push(fmtArm('lexical', table.lexical));
  lines.push(fmtArm('planner', table.planner));
  lines.push(`  planner latency: p50=${table.latency_ms.planner_p50} ms p95=${table.latency_ms.planner_p95} ms (n=${table.latency_ms.samples})`);
  return lines.join('\n');
}

function formatSweep(rows) {
  const lines = ['Arm-R context-width sweep',
    '  ctx_chars  precision  rel+partial  yield/prompt  relevant/prompt  planner_p95'];
  for (const r of rows) {
    lines.push(`  ${String(r.context_chars).padStart(9)}  ${String(r.planner_precision_relevant).padStart(8)}%  `
      + `${String(r.planner_precision_relevant_or_partial).padStart(10)}%  ${String(r.planner_yield_per_prompt).padStart(12)}  `
      + `${String(r.planner_relevant_per_prompt).padStart(15)}  ${String(r.planner_p95_ms).padStart(11)} ms`);
  }
  return lines.join('\n');
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { brain: null, ledger: null, ctm: null, sample: null, contextChars: DEFAULT_CONTEXT_CHARS, sweep: false, out: null, days: DEFAULT_LEDGER_DAYS, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--brain') out.brain = argv[++i];
    else if (arg === '--ledger') out.ledger = argv[++i];
    else if (arg === '--ctm') out.ctm = argv[++i];
    else if (arg === '--sample') out.sample = argv[++i];
    else if (arg === '--context-chars') out.contextChars = Number(argv[++i]);
    else if (arg === '--days') out.days = Number(argv[++i]);
    else if (arg === '--out') out.out = argv[++i];
    else if (arg === '--sweep') out.sweep = true;
    else if (arg === '--json') out.json = true;
  }
  return out;
}

/** The production search seam: the brain's own scoped lexical search (embedding off). */
function productionSearch(brain) {
  return (query, limit, scope) => brain.searchKnowledge({ query, limit, embedding: false, memoryScope: scope });
}

/**
 * The production note-text seam `main` hands to `runArms`/`sweep`: the judge card's text for ONE brain
 * row id, through the judge's ONE delivered-text renderer (`memory-judge.js#noteTextForJudge`) — the
 * text the agent received, so the arm table's labels are taken on the same text the live judge grades.
 * `null` for an absent or unreadable row, so an arm drops the note from the card exactly as before.
 */
function noteTextForId(brain, id) {
  try {
    const row = brain.getKnowledge(String(id));
    return row ? judge.noteTextForJudge(row) : null;
  } catch {
    // expected: an unreadable store is a note the card cannot show — never a crash
    return null;
  }
}

/** Read the sample records: a JSONL file, or CTM turns joined to the ledger rows. */
async function loadRecords(opts, ledgerRows, readTurn) {
  if (opts.sample) {
    const fs = require('node:fs');
    return fs.readFileSync(opts.sample, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }
  const records = [];
  for (const row of ledgerRows) {
    const turn = await readTurn({ receiptId: row.receipt_id });
    if (!turn || turn.error) continue;
    records.push({ ...row, prompt: turn.prompt_text || '', context: turn.recent_context_text || '' });
  }
  return records;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const brain = require('../brain');
  const brainPath = opts.brain || brain.getDbPath();
  if (!brainPath) throw new Error('no brain path (pass --brain <path>)');
  brain.initReadonlyDb(brainPath);
  const client = require('../memory/ctm-context-client');
  const readTurn = (args) => client.getInjectionTurn(args);
  const ledgerRows = opts.ledger
    ? readLedgerRows(opts.ledger, { days: opts.days })
    : await client.listInjections({ sinceMs: Date.now() - opts.days * 86400000, limit: 500 }).then((a) => (Array.isArray(a && a.rows) ? a.rows : []));
  const records = await loadRecords(opts, ledgerRows, readTurn);
  const judgeModel = (() => {
    try { const r = require('../llm/model-roles').resolveRoleModel(brain, { task: judge.TASK }); return r && r.model ? r.model : null; } catch { return null; }
  })();
  const complete = (args) => require('../llm/model-roles').completeForRole({ ...args, brain });
  const noteText = (id) => noteTextForId(brain, id);
  const search = productionSearch(brain);

  const payload = opts.sweep
    ? { mode: 'sweep', rows: await sweep({ brain, records, search, complete, noteText, judgeModel, settings: SWEEP_CONTEXT_CHARS }) }
    : { mode: 'arms', table: await runArms({ brain, records, search, complete, noteText, judgeModel, contextChars: opts.contextChars }) };
  const text = opts.json ? JSON.stringify(payload, null, 2)
    : (payload.mode === 'sweep' ? formatSweep(payload.rows)
      : formatTable(payload.table, { title: `Memory retrieval replay — arms (context ${opts.contextChars} chars)` }));
  if (opts.out) require('node:fs').writeFileSync(opts.out, `${text}\n`);
  else process.stdout.write(`${text}\n`);
  return payload;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`memory-retrieval-replay: ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs, readLedgerRows, lexicalArm, plannerArm, judgeRecord, runArms, sweep, formatTable, formatSweep,
  productionSearch, noteTextForId, loadRecords, buildJudgeCard, main,
  LEXICAL_LIMIT, SWEEP_CONTEXT_CHARS, DEFAULT_CONTEXT_CHARS,
};
