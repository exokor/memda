#!/usr/bin/env node
'use strict';

// The FREEZER CLI. It reads CTM's injection ledger and the brain
// READ-ONLY, pools and judges each selected turn, and writes the private frozen set the eval scores
// against. All the assembly lives in `eval/memory-replay/freeze.js`; this bin owns argv, the two
// read-only opens, the LOCAL turn reader (an offline run makes no request to a running CTM),
// and the summary line.
//
//   node packages/agent/bin/memory-retrieval-freeze.js --out <dir>
//        [--since-days 14] [--target-turns 400] [--declined-share 0.25] [--pool-depth 10]
//        [--export-cards 80] [--import-labels <file>] [--resume]
//   exit 0 ok · 2 too few turns (below 2×MIN_SPLIT_N) · 3 refused path · 1 error
//
// PRIVATE STAYS PRIVATE: the summary prints counts, ids and hashes only — never a
// prompt or a note — and the set is refused inside any git work tree.
//
// NO CHILD PROCESSES: the git-work-tree refusal walks the filesystem for a `.git` entry instead of
// spawning `git`, so there is no process role to register with tools/register-stabilization-surfaces.js.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const freeze = require('../eval/memory-replay/freeze');
const { openCtmDb, offlineCliReadEnv, CTM_DB_FILENAME } = require('../memory/ctm-session-context');
// The ONE local read-only turn reader lives in the hub-clean leaf
// `memory/local-turn-reader.js`. This module re-exports the same bindings under the same names so
// every caller/test is unchanged. (It is required DIRECTLY here, never through
// `memory/memory-judge-agentic.js`: a re-export from the agentic module would re-create the
// `lib/memory-injection-turn-codex.js` reach edge over the `hubFilesOver25Pct` ceiling.)
const {
  createLocalTurnReader,
  TURN_ID_ARG,
  defaultCtmLedgerPath: defaultLedgerPath,
} = require('../memory/local-turn-reader');
// The judge role resolvers (`memory-judge.js`), the SAME ones `bin/memory-retrieval-gonogo.js`
// uses — the primary judge from the live judge role, the cross judge from its OWN task row.
const judge = require('../memory/memory-judge');
// The repo's own code-revision helper (`git rev-parse HEAD`), the canonical module `eval/manifest.js` forwards.
const { getRepoSha } = require('../runtime/evaluation/manifest');

const USAGE = 'usage: node packages/agent/bin/memory-retrieval-freeze.js --out <dir> [--since-days 14] '
  + '[--target-turns 400] [--declined-share 0.25] [--gated-share 0.25] [--pool-depth 10] [--export-cards 80] '
  + '[--import-labels <file>] [--resume] [--ledger <path>] [--brain <path>]';
// The ledger window cap; the CLI never pages beyond one window. The cap keeps the NEWEST rows —
// both readers return rows `ORDER BY at_ms ASC`, so a naive `slice(0, cap)` on the merged list keeps the
// OLDEST rows and silently drops the newest. The frozen set has to describe CURRENT production, and the
// `sh-` withheld rows exist only recently, so the cap is applied to the delivered rows and to the
// shadow-only rows SEPARATELY (see `selectLedgerWindow`), never one class at the other's expense.
const LEDGER_LIMIT = 5000;
// CTM's own base-db basename, taken from the ONE sanctioned module (`memory/ctm-session-context.js`,
// the only file `tests/db-access-boundaries.test.js` allows to name the CTM ledger) rather than spelled
// here — this bin must hold no base-db name literal, so the db-access-boundaries census stays clean.
const LEDGER_FILE = CTM_DB_FILENAME; // packages/ctm/db/init/01.js:220
// The scale a `days` window is expressed in: epoch milliseconds per day, the same unit
// `memory_injections.at_ms` carries, so `days * MS_PER_DAY` reads as one subtraction from `now`. No
// shared day constant exists in the repo (every other `DAY_MS`/`MS_PER_DAY` is a per-file local), so
// this reader declares its own rather than importing another file's private literal.
const MS_PER_DAY = 86400000;
// The Memda project root, for the code-revision helper.
const MEMDA_ROOT = path.resolve(__dirname, '..');

// `defaultLedgerPath` is the ONE reader's own binding
// (`memory/local-turn-reader.js#defaultCtmLedgerPath`, re-exported above) — CTM's base db under
// the data dir BOTH projects resolve (CTM_DATA_DIR → MEMDA_DATA_DIR → ~/.memda/data), the same
// formula as CTM's own `DEFAULT_DB_PATH`, so the documented `--out`-only invocation is unchanged.

// ── argv ─────────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {
    out: null, sinceDays: freeze.DEFAULT_SINCE_DAYS, targetTurns: freeze.DEFAULT_TARGET_TURNS,
    declinedShare: freeze.DEFAULT_DECLINED_SHARE, gatedShare: freeze.DEFAULT_GATED_SHARE,
    poolDepth: freeze.POOL_DEPTH,
    exportCards: null, importLabels: null, resume: false, ledger: null, brain: null, json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') out.out = argv[++i];
    else if (arg === '--since-days') out.sinceDays = Number(argv[++i]);
    else if (arg === '--target-turns') out.targetTurns = Number(argv[++i]);
    else if (arg === '--declined-share') out.declinedShare = Number(argv[++i]);
    else if (arg === '--gated-share') out.gatedShare = Number(argv[++i]);
    else if (arg === '--pool-depth') out.poolDepth = Number(argv[++i]);
    else if (arg === '--export-cards') out.exportCards = Number(argv[++i]);
    else if (arg === '--import-labels') out.importLabels = argv[++i];
    else if (arg === '--ledger') out.ledger = argv[++i];
    else if (arg === '--brain') out.brain = argv[++i];
    else if (arg === '--resume') out.resume = true;
    else if (arg === '--json') out.json = true;
  }
  return out;
}

/**
 * A `--*-share` flag is a FRACTION in [0,1]. Anything else — a missing value (`NaN`), a
 * percentage, a negative — is REFUSED rather than silently clamped, so a mistyped share can never
 * quietly reshape the set. Applies to `--declined-share` and `--gated-share` alike.
 */
function isShareFraction(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

// ── the read-only ledger ─────────────────────────────────────────────────────────────────────────

const SHADOW_ARM = 'shadow';
// The receipt prefix a SHADOW-ONLY ledger row carries. `packages/ctm/lib/api/
// agent-memory.js#shadowOnlyReceiptId` (~758) mints it for a turn the verifier withheld every candidate
// from — that turn wrote no `inject` row, so the sanctioned reader never sees it. Named here so the
// literal is not re-spelled.
const SHADOW_ONLY_RECEIPT_PREFIX = 'sh-';
const WITHHELD_TURN_CLASS = freeze.WITHHELD_TURN_CLASS;

/**
 * The two ledger facts `readLedgerRows` (the sanctioned reader, `bin/memory-retrieval-replay.js:67`)
 * does not select, in ONE read-only pass over the same window:
 *
 *  * `shadowByKey` — the `shadow` SIBLING rows, grouped by the inject row they belong to. The store
 *    writes the sibling with the same session / prompt linkage (`memory-injections-store.js#recordInjection`:
 *    "the same session / prompt / receipt linkage"), so the join key is `session_id \u0000 prompt_id` —
 *    never a receipt-id suffix literal this lane would have to mirror.
 *  * `clientByKey` — the client recorded for that same linkage. It freezes codex turns exactly like
 *    claude ones and the turn record's `client` field is `'claude' | 'codex'`, so a freeze that
 *    never reads the column would stamp every codex turn `claude`. The reader lane is left untouched;
 *    this pass only adds the column back, keyed the same way so either arm's row can supply it.
 *
 * @returns {{ shadowByKey: Map<string, string[]>, clientByKey: Map<string, string> }}
 */
function readLedgerMeta(dbPath, { sinceMs, days = freeze.DEFAULT_SINCE_DAYS, now = Date.now() } = {}) {
  const opened = openCtmDb({ dbPath, readonly: true, env: offlineCliReadEnv() });
  if (!opened.db) return { shadowByKey: new Map(), clientByKey: new Map() };
  const { db } = opened;
  try {
    const since = Number.isFinite(sinceMs) ? sinceMs : now - days * MS_PER_DAY;
    const rows = db.prepare(`
      SELECT session_id, prompt_id, client, arm, note_ids_json FROM memory_injections
      WHERE at_ms >= ? ORDER BY at_ms ASC
    `).all(since);
    const shadowByKey = new Map();
    const clientByKey = new Map();
    for (const row of rows) {
      const key = `${row.session_id}\u0000${row.prompt_id}`;
      if (row.arm === SHADOW_ARM) {
        let ids = [];
        try {
          const parsed = JSON.parse(String(row.note_ids_json == null ? '[]' : row.note_ids_json));
          ids = Array.isArray(parsed) ? parsed : [];
        } catch {
          // expected: a hand-edited JSON column reads as no shadow ids
          ids = [];
        }
        shadowByKey.set(key, ids);
      }
      // The inject row is the authoritative client for the linkage; a sibling may only fill a gap.
      if (row.client != null && (row.arm !== SHADOW_ARM || !clientByKey.has(key))) {
        clientByKey.set(key, String(row.client));
      }
    }
    return { shadowByKey, clientByKey };
  } finally {
    db.close();
  }
}

/** The shadow map alone (the `shadowByKey` half of `readLedgerMeta`). */
function readShadowRows(dbPath, opts = {}) {
  return readLedgerMeta(dbPath, opts).shadowByKey;
}

/**
 * The SHADOW-ONLY ledger rows in the window — a turn the verifier withheld every
 * candidate from. `packages/ctm/lib/api/agent-memory.js#shadowOnlyReceiptId` mints them with the
 * `sh-` prefix, `arm='shadow'`, `outcome='selected'`, the WITHHELD ids in `note_ids_json` and the row's
 * own `plan_outcome`; the delivery path wrote no `inject` row, so `readLedgerRows` never selects them.
 * Shaped here like a ledger row — EMPTY `arm_a_note_ids` (nothing was delivered), the withheld ids as
 * the row's shadow ids (which `shadowByKey` already carries by session/prompt), and a `turn_class`
 * marker the stratifier reads — so the freezer pools and freezes them like any other turn.
 */
function readShadowOnlyRows(dbPath, { sinceMs, days = freeze.DEFAULT_SINCE_DAYS, now = Date.now() } = {}) {
  const opened = openCtmDb({ dbPath, readonly: true, env: offlineCliReadEnv() });
  if (!opened.db) return [];
  const { db } = opened;
  try {
    const names = new Set(db.prepare('PRAGMA table_info(memory_injections)').all().map((r) => r && r.name));
    // A pre-v85 ledger has no plan columns: such a row cannot be classified, so none are returned.
    if (!names.has('plan_outcome') || !names.has('at_ms')) return [];
    const since = Number.isFinite(sinceMs) ? sinceMs : now - days * MS_PER_DAY;
    return db.prepare(`
      SELECT receipt_id, session_id, prompt_id, client, note_ids_json, at_ms, plan_outcome, planner_ms
      FROM memory_injections
      WHERE receipt_id LIKE ? AND arm = ? AND at_ms >= ? ORDER BY at_ms ASC
    `).all(`${SHADOW_ONLY_RECEIPT_PREFIX}%`, SHADOW_ARM, since).map((row) => ({
      receipt_id: String(row.receipt_id || ''),
      session_id: String(row.session_id || ''),
      prompt_id: String(row.prompt_id || ''),
      client: row.client == null ? null : String(row.client),
      at_ms: Number(row.at_ms) || 0,
      arm_a_note_ids: [], arm_a_ranks: [], arm_a_scores: [],
      plan_outcome: row.plan_outcome == null ? null : String(row.plan_outcome),
      planner_ms: row.planner_ms == null ? null : Number(row.planner_ms),
      turn_class: WITHHELD_TURN_CLASS,
    }));
  } finally {
    db.close();
  }
}

/**
 * The frozen window — the two readers' rows, capped so the set describes CURRENT production.
 * Both readers return rows `ORDER BY at_ms ASC`, so a `slice(0, cap)` on the MERGED list keeps the
 * OLDEST rows: a plain cap over a multi-day ledger can drop the
 * newest delivered rows and the shadow-only `sh-` rows — which exist only in the newest window —
 * leaving the abstention stratum empty and the manifest silent about it.
 *
 * The cap therefore keeps the NEWEST `cap` rows of EACH class, capped SEPARATELY so the minority `sh-`
 * class is never traded away for the majority delivered one; the kept rows are merged and re-sorted
 * ASCENDING so the stratifier still sees ledger order. Ties break on `receipt_id` both ways, so the
 * window is deterministic. `cap` is a seam (default `LEDGER_LIMIT`) so a test does not insert 5,000 rows.
 *
 * @returns {{ rows: object[], ledger_window: object }} the window and the counts the manifest records.
 */
function selectLedgerWindow({ delivered = [], withheld = [], cap = LEDGER_LIMIT } = {}) {
  const limit = Number.isSafeInteger(cap) && cap > 0 ? cap : LEDGER_LIMIT;
  const key = (row) => String((row && row.receipt_id) || '');
  const ms = (row) => Number((row && row.at_ms) || 0);
  const newestFirst = (a, b) => (ms(b) - ms(a)) || key(b).localeCompare(key(a));
  const ascending = (a, b) => (ms(a) - ms(b)) || key(a).localeCompare(key(b));
  const deliveredKept = [...delivered].sort(newestFirst).slice(0, limit);
  const withheldKept = [...withheld].sort(newestFirst).slice(0, limit);
  const rows = [...deliveredKept, ...withheldKept].sort(ascending);
  return {
    rows,
    ledger_window: {
      cap: limit,
      delivered_read: delivered.length,
      delivered_kept: deliveredKept.length,
      shadow_only_read: withheld.length,
      shadow_only_kept: withheldKept.length,
      oldest_kept_ms: rows.length ? ms(rows[0]) : null,
    },
  };
}

/**
 * The ledger rows with their `client` column filled in — the one field the reader does not select. The
 * join is the row's own session / prompt linkage; a row with no recorded client keeps whatever it had.
 */
function withClients(rows, clientByKey) {
  return rows.map((row) => {
    const client = clientByKey.get(`${row.session_id}\u0000${row.prompt_id}`);
    return client === undefined ? row : { ...row, client };
  });
}

/** Attach the shadow ids to each inject row by the session/prompt join key. */
function shadowIdsByReceipt(rows, shadowByKey) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = `${row.session_id}\u0000${row.prompt_id}`;
    if (shadowByKey.has(key)) out.set(String(row.receipt_id), shadowByKey.get(key));
  }
  return out;
}

// ── the read-only brain projections ──────────────────────────────────────────────────────────────

/** Every column of the pooled knowledge rows, plus the corpus `created_at_ms` (`corpus.jsonl`). */
function corpusRowsFor(brain, ids) {
  if (!ids.length) return [];
  const db = brain.getDb();
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT * FROM knowledge WHERE id IN (${placeholders})`).all(...ids);
  return rows.map((row) => {
    const createdMs = Date.parse(row.first_seen);
    return { ...row, created_at_ms: Number.isFinite(createdMs) ? createdMs : 0 };
  });
}

/** Does `memory_judgments` carry the `judge_method` column (migration 122)? Never throws. */
function hasJudgeMethodColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(memory_judgments)').all().some((col) => String(col.name) === 'judge_method');
  } catch {
    // REPORT: without the column the row simply carries no method — the frozen verdict set is unchanged
    return false;
  }
}

/** The `memory_judgments` rows the replay's chronological rebuild needs for suppression (`verdicts.jsonl`). */
function verdictRowsFor(brain, ids) {
  if (!ids.length) return [];
  const db = brain.getDb();
  const placeholders = ids.map(() => '?').join(', ');
  // Carry `judge_method` through (a pre-122 brain has no column, so the row reads as legacy single).
  const methodCol = hasJudgeMethodColumn(db) ? ', judge_method' : '';
  const rows = db.prepare(`
    SELECT receipt_id, note_id, judge, relevance, usage, needed, arm, rank, score, job_kind,
           judge_model, rubric_version, session_id, prompt_id, injected_at_ms${methodCol}
      FROM memory_judgments WHERE note_id IN (${placeholders}) ORDER BY injected_at_ms ASC
  `).all(...ids);
  return rows.map((row) => ({
    ...row,
    // Normalize a pre-122 NULL method to the legacy single-call judge, so the frozen row is explicit.
    judge_method: row.judge_method === null || row.judge_method === undefined ? 'single' : String(row.judge_method),
    judged_at_ms: Number(row.injected_at_ms) || 0,
  }));
}

// The `rubricVersionsFor` brain reader is GONE. A turn is no longer dropped on a
// stored verdict's rubric version — every frozen turn is re-judged at freeze time, so the
// set's labels are single-rubric by construction (the rule holds on the SET's own labels). No caller
// reads it any more (grep), so the dead path is removed rather than left in place.

// ── the summary (counts, ids and hashes ONLY) ────────────────────────────────────────────

function formatSummary({ dir, manifest, shortfall }) {
  const gateCount = (manifest.counts && manifest.counts.gate) || {};
  // How the FROZEN turns' portable repository identity was derived. Read defensively — `--resume`
  // prints a manifest that may predate.
  const mrid = (manifest.counts && manifest.counts.memory_repository_source) || {};
  const lines = [
    `memory-recall-set ${manifest.set_id} → ${dir}`,
    `  turns=${manifest.counts.turns} sessions=${manifest.counts.sessions} `
      + `split: tune=${manifest.counts.by_split.tune || 0} holdout=${manifest.counts.by_split.holdout || 0}`,
    `  corpus=${manifest.counts.corpus} verdicts=${manifest.counts.verdicts} cassette=${manifest.counts.cassette} `
      + `dropped=${manifest.counts.dropped_total}`,
    // How the FROZEN turns split on the production gate. Read defensively — `--resume` prints a
    // manifest that may predate.
    `  gate=pass:${gateCount.pass || 0},skipped:${gateCount.skipped || 0}`,
    // `proof`/`ambiguous`/`none` over the frozen turns, in the manifest's own bucket order.
    `  mrid=${mrid[freeze.MEMORY_REPOSITORY_SOURCES.proof] || 0}`
      + `/${mrid[freeze.MEMORY_REPOSITORY_SOURCES.ambiguous] || 0}`
      + `/${mrid[freeze.MEMORY_REPOSITORY_SOURCES.none] || 0}`,
    `  dropped_by_reason=${JSON.stringify(Object.fromEntries(
      Object.entries(manifest.counts.dropped_by_reason).map(([reason, receipts]) => [reason, receipts.length]),
    ))}`,
    `  rubric_version=${manifest.rubric_version} pool_depth=${manifest.pool_depth} `
      + `code_sha=${manifest.code_sha || '(unknown)'} split_salt=${manifest.split_salt}`,
  ];
  // The window cap is never silent — when the cap cut anything, the summary names it. Read
  // defensively: `--resume` prints a manifest that may predate (no `ledger_window`).
  const window = manifest.counts && manifest.counts.ledger_window;
  if (window) {
    const kept = (window.delivered_kept || 0) + (window.shadow_only_kept || 0);
    const dropped = (window.delivered_read || 0) + (window.shadow_only_read || 0) - kept;
    if (dropped > 0) lines.push(`  ledger=kept:${kept},dropped:${dropped}`);
  }
  if (shortfall && Object.keys(shortfall).length) {
    lines.push(`  SHORTFALL ${JSON.stringify(shortfall)} (MIN_SPLIT_N=${freeze.MIN_SPLIT_N})`);
  }
  return lines.join('\n');
}

// ── the set on disk ──────────────────────────────────────────────────────────────────────────────

const MANIFEST_FILE = 'manifest.json';
const TURNS_FILE = 'turns.jsonl';
const CORPUS_FILE = 'corpus.jsonl';
const CARDS_FILE = path.join('cards', 'blind-cards.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/** `--import-labels <file>`: validate through the review CLI's own validator, then fold into turns.jsonl. */
function importIntoSet(dir, labelsFile, deps, output, err) {
  // The set's existence marker is its MANIFEST — the same probe `--resume` makes, and the file
  // `writeSet` writes LAST, so a half-written set is refused rather than half-read. Probing the turns
  // file by name is not wrong here, but a frozen set's own `turns.jsonl` is not a provider transcript,
  // and that shape is exactly what the transcript-open ratchet flags (`tools/transcript-open-lint.js`
  // pathLiterals `\.jsonl`): the manifest probe asks the same question without the shape.
  if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) {
    err.write(`memory-retrieval-freeze: no frozen set at ${dir} (run the freeze first)\n`);
    return freeze.EXIT.error;
  }
  let payload = null;
  try {
    payload = JSON.parse(fs.readFileSync(labelsFile, 'utf8'));
  } catch (error) {
    err.write(`memory-retrieval-freeze: cannot read ${labelsFile} (${(error && error.message) || error})\n`);
    return freeze.EXIT.error;
  }
  const turns = readJsonl(path.join(dir, TURNS_FILE));
  const result = freeze.importLabels(turns, payload, { Database: deps.Database || null });
  if (!result.ok) {
    err.write(`memory-retrieval-freeze: ${result.problem}\n`);
    return freeze.EXIT.error;
  }
  freeze.writeTurns(dir, result.turns);
  output.write(`imported labels: turns=${result.turns.length} (blind labels folded, gold recomputed)\n`);
  return freeze.EXIT.ok;
}

/** `--export-cards <n>` over an existing set: re-stratify from turns.jsonl and rewrite cards/. */
function exportCardsIntoSet(dir, n, output) {
  const turns = readJsonl(path.join(dir, TURNS_FILE));
  const corpusRows = readJsonl(path.join(dir, CORPUS_FILE));
  const cards = freeze.exportCards(turns, n, freeze.cardTextById(corpusRows));
  freeze.writeFile0600(path.join(dir, CARDS_FILE), `${JSON.stringify(cards, null, 2)}\n`);
  output.write(`exported cards: n=${cards.items.length} → ${path.join(dir, CARDS_FILE)}\n`);
  return freeze.EXIT.ok;
}

// ── the local turn reader ───────────────────────────────────────────────────────────
// The ONE local read-only turn reader — `createLocalTurnReader` and its `TURN_ID_ARG` turn-key map —
// lives in the hub-clean leaf `memory/local-turn-reader.js` (the judge takes the same binding as a
// caller-injected factory, never a require). This bin re-exports that exact binding above
// (`require('../memory/local-turn-reader')`), so every freeze caller and test keeps the same name,
// shape and refusals. It is a PURE MOVE: the local reader is no longer declared here. See the reader's
// own doc comment in `local-turn-reader.js`.

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * One freeze.
 *
 * @param {string[]} [argv]
 * @param {object}   [deps] every seam a test needs: `{ rows, shadowByKey, shadowOnlyRows, ledgerLimit,
 *   brain, readTurn, planComplete, verifyComplete, judgeComplete, crossComplete, codeSha, now, output,
 *   err, Database }`. Production fills them from the read-only ledger and brain.
 * @returns {Promise<number>} the exit code
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const output = deps.output || process.stdout;
  const err = deps.err || process.stderr;
  const opts = parseArgs(argv);
  // The two stratification shares are validated up front, before anything is read or created.
  for (const [flag, value] of [['--declined-share', opts.declinedShare], ['--gated-share', opts.gatedShare]]) {
    if (!isShareFraction(value)) {
      err.write(`memory-retrieval-freeze: ${flag} is not a fraction in [0,1] (got ${String(value)})\n`);
      return freeze.EXIT.error;
    }
  }
  const now = deps.now || (() => Date.now());
  const dir = path.resolve(opts.out || freeze.defaultSetDir(freeze.defaultSetId(now())));

  // Refuse a target inside a git work tree BEFORE creating anything.
  if (freeze.isInsideGitWorkTree(dir)) {
    err.write(`memory-retrieval-freeze: refused path ${dir} (inside a git work tree)\n`);
    return freeze.EXIT.refusedPath;
  }

  if (opts.importLabels) return importIntoSet(dir, opts.importLabels, deps, output, err);

  if (opts.resume && fs.existsSync(path.join(dir, MANIFEST_FILE))) {
    const manifest = readJson(path.join(dir, MANIFEST_FILE));
    if (Number.isSafeInteger(opts.exportCards)) exportCardsIntoSet(dir, opts.exportCards, output);
    output.write(`${formatSummary({ dir, manifest, shortfall: null })}\n`);
    return freeze.EXIT.ok;
  }

  // The resolved ledger file, read through the local reader below and through the ledger readers
  // in this block — ONE path, so nothing can resolve a different database than the one it reads.
  const ledgerPath = opts.ledger || deps.ledgerPath || defaultLedgerPath();
  // The offline default. The freezer is a CLI over a `--ledger` file and makes NO request to a
  // running service; `readTurn` is a local, read-only reader over that same file (createLocalTurnReader).
  // A test may still inject its own `readTurn`.
  const localReader = deps.readTurn ? null : createLocalTurnReader({ ledgerPath, openDb: deps.openDb });
  try {
    let rows = deps.rows;
    let shadowByKey = deps.shadowByKey;
    // The truncation is never silent — the counts below ride the manifest (`counts.ledger_window`).
    let ledgerWindow = null;
    if (!rows) {
      const replay = require('./memory-retrieval-replay');
      const meta = readLedgerMeta(ledgerPath, { days: opts.sinceDays });
      const delivered = withClients(replay.readLedgerRows(ledgerPath, { days: opts.sinceDays }), meta.clientByKey);
      // The shadow-only rows join the same window. The cap keeps the NEWEST
      // rows of EACH class (deps.ledgerLimit is a test seam; production uses LEDGER_LIMIT).
      const withheld = deps.shadowOnlyRows || readShadowOnlyRows(ledgerPath, { days: opts.sinceDays });
      const window = selectLedgerWindow({ delivered, withheld, cap: deps.ledgerLimit });
      rows = window.rows;
      ledgerWindow = window.ledger_window;
      shadowByKey = meta.shadowByKey;
    }
    let brain = deps.brain;
    if (!brain) {
      brain = require('../brain');
      brain.initReadonlyDb(deps.brainPath || opts.brain || brain.getDbPath());
    }
    const readTurn = deps.readTurn || ((args) => localReader.getInjectionTurn(args));

    // The two judges are DIFFERENT roles, exactly as `bin/memory-retrieval-gonogo.js` resolves them
    // — the primary judge uses the live judge role (`memory-judge.js#roleModel`), the cross judge its OWN
    // `model_defaults` row (`task_type='memory-judge-cross'`, `#resolveCrossJudgeModel`). A test seam may
    // pre-empt either resolution. Never label with a null model: an unresolved seam is exit 1.
    const judgeModel = deps.judgeModel !== undefined ? deps.judgeModel : resolveJudgeModel(brain);
    const crossResolution = deps.crossModel !== undefined
      ? { model: deps.crossModel, skipped: deps.crossModel ? null : 'model_unset' }
      : judge.resolveCrossJudgeModel(brain);
    if (!judgeModel) {
      err.write('memory-retrieval-freeze: judge model unresolved (the memory-judge role has no model); '
        + 'refusing to label with a null model\n');
      return freeze.EXIT.error;
    }
    if (!crossResolution.model) {
      err.write(`memory-retrieval-freeze: cross judge model unresolved (${crossResolution.skipped || 'model_unset'}); `
        + 'set the memory-judge-cross model_defaults row; refusing to label with a null model\n');
      return freeze.EXIT.error;
    }

    // No new credential code. `require('../brain')` above already loaded the repo
    // `.env` and the plugin-host credential env, and sealed provider keys open through
    // `getModelProviderWithKey`. A provider row still missing a credential surfaces as the fail-closed
    // abort below (exit 1 naming the error class and seams within ABORT_PROBE_N turns) instead of a silent
    // unlabelled set.
    const result = await freeze.freezeSet({
      rows,
      // The window's own truncation counts, copied into `manifest.counts.ledger_window`.
      ledgerWindow,
      shadowIdsByReceipt: shadowIdsByReceipt(rows, shadowByKey || new Map()),
      readTurn,
      planComplete: deps.planComplete || defaultComplete(brain),
      verifyComplete: deps.verifyComplete || defaultVerifyComplete(brain),
      judgeComplete: deps.judgeComplete || defaultComplete(brain),
      crossComplete: deps.crossComplete || defaultComplete(brain),
      brain,
      judgeModel,
      crossModel: crossResolution.model,
      now,
      targetTurns: opts.targetTurns,
      declinedShare: opts.declinedShare,
      gatedShare: opts.gatedShare,
      poolDepth: opts.poolDepth,
      codeSha: deps.codeSha || getRepoSha(MEMDA_ROOT),
      setId: path.basename(dir),
      corpusRowsFor: (ids) => corpusRowsFor(brain, ids),
      verdictRowsFor: (ids) => verdictRowsFor(brain, ids),
    });

    // A systematic failure aborts (exit 1) naming the shared error class and the seams seen,
    // before writing. The class is the shared cause; the seams may differ (a planner and a judge can both
    // die of the same missing credential).
    if (result.abort) {
      err.write(`memory-retrieval-freeze: aborting — the first ${result.abort.attempted} turns all failed `
        + `with the same error class (error_class=${result.abort.errorClass}, `
        + `seams=${result.abort.seams.join(',')})\n`);
      return freeze.EXIT.error;
    }

    const written = freeze.writeSet(dir, result);
    if (Number.isSafeInteger(opts.exportCards) && opts.exportCards !== freeze.LABEL_CARDS) {
      exportCardsIntoSet(dir, opts.exportCards, output);
    }
    output.write(`${formatSummary({ dir, manifest: written.manifest, shortfall: result.shortfall })}\n`);
    return Object.keys(result.shortfall).length ? freeze.EXIT.tooFewTurns : freeze.EXIT.ok;
  } finally {
    // One handle for the whole run, released on EVERY exit path (the exits above included).
    if (localReader) localReader.close();
  }
}

/** The production planner seam: the role-routed completion (llm/model-roles.js#completeForRole). */
// The primary-judge resolver now lives in the LIBRARY (`eval/memory-replay/freeze.js`), so
// `evaluate.js` can share it without importing from `bin/`. Re-exported below under the same name, so this
// bin's callers and tests are unchanged.
const { resolveJudgeModel } = freeze;

function defaultComplete(brain) {
  return (args) => require('../llm/model-roles').completeForRole({ ...args, brain });
}

const defaultVerifyComplete = defaultComplete;

/** The set's own content hash — a fingerprint the manifest can carry without exposing any text. */
function setFingerprint(dir) {
  const hash = crypto.createHash('sha256');
  for (const file of [MANIFEST_FILE, TURNS_FILE]) {
    const full = path.join(dir, file);
    if (fs.existsSync(full)) hash.update(fs.readFileSync(full));
  }
  return hash.digest('hex');
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`memory-retrieval-freeze: ${(error && error.message) || error}\n`);
    process.exitCode = freeze.EXIT.error;
  });
}

module.exports = {
  parseArgs, readShadowRows, readShadowOnlyRows, readLedgerMeta, withClients, shadowIdsByReceipt,
  selectLedgerWindow,
  corpusRowsFor, verdictRowsFor, resolveJudgeModel, formatSummary, importIntoSet, exportCardsIntoSet, main,
  createLocalTurnReader, TURN_ID_ARG,
  setFingerprint, defaultLedgerPath, USAGE, LEDGER_LIMIT, SHADOW_ARM, SHADOW_ONLY_RECEIPT_PREFIX, LEDGER_FILE,
};
