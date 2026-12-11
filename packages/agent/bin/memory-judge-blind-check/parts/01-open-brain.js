'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const DATA_EVAL_SUBDIR = 'eval';
const PACKET_FILE = 'packet.jsonl';
const KEY_FILE = 'key.jsonl';
const MANIFEST_FILE = 'manifest.json';
const DEFAULT_N = 83;
const DEFAULT_SEED = 1;
const DEFAULT_MAX_REQUESTS = 90;
const D6_KAPPA_FLOOR = 0.6;
const MIN_CHECK_N = 40;
const DEFAULT_JUDGE_METHOD = 'single';



/** One bounded string: null/undefined ⇒ '', never longer than `max`. */
function clipText(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

/** An ISO-8601 UTC timestamp (`...Z`) as epoch ms, or null when the value is missing/not one. */
function parseIsoMs(value) {
  if (typeof value !== 'string' || !/Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** The `<data dir>/eval` root the private artifacts must live under. */
function evalRoot(dataDir) {
  return path.join(dataDir, DATA_EVAL_SUBDIR);
}

/** True when `dir` resolves to (or inside) `<dataDir>/eval` — nothing else is allowed. */
function isUnderEval(dir, dataDir) {
  const root = path.resolve(evalRoot(dataDir));
  const target = path.resolve(dir);
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// ── the pure scoring core (κ, Wilson, consensus, side-with) ─────────────────────────────────
// Exported so a test drives the whole report from in-memory rows — no brain, no DB, no files.

/** Cohen's κ for aligned rater pairs over a closed label set. */
function cohenKappa(pairs, labels) {
  const n = pairs.length;
  if (!n) return null;
  let agree = 0;
  const countsA = {};
  const countsB = {};
  for (const [a, b] of pairs) {
    if (a === b) agree += 1;
    countsA[a] = (countsA[a] || 0) + 1;
    countsB[b] = (countsB[b] || 0) + 1;
  }
  const po = agree / n;
  let pe = 0;
  for (const label of labels) pe += ((countsA[label] || 0) / n) * ((countsB[label] || 0) / n);
  return { n, agree, po: S.round1(po * 100), kappa: pe === 1 ? null : S.round3((po - pe) / (1 - pe)) };
}

/**
 * The blind label per item from one or more label files, each a list of `{item, relevance}`.
 *
 * Merge (ONE Map is built from the files concatenated in order): a later file's
 * label for an item wins over an earlier file's. The two labellers were disjoint there, so the rule
 * never fired; it is kept so an overlapping pair of files still resolves to one label deterministically.
 */
function consensusLabels(labelFiles) {
  const map = new Map();
  for (const rows of Array.isArray(labelFiles) ? labelFiles : []) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.item === null || row.item === undefined) continue;
      map.set(String(row.item), row.relevance);
    }
  }
  return map;
}

/** The relevant-only rate of a label list, as `{k, n, pct, ci}` (Wilson 95%, percent, 1 dp). */
function rateOf(labels) {
  const n = labels.length;
  if (!n) return { k: 0, n: 0, pct: null, ci: null };
  const k = labels.filter(S.isTargetRelevant).length;
  return { k, n, pct: S.round1((100 * k) / n), ci: S.wilsonInterval(k, n) };
}

/**
 * The whole blind-check report, PURE over its inputs.
 *
 * @param {object}   input
 * @param {object[]} input.key       key rows `{item, receipt_id, note_id, primary, cross?}`
 * @param {object[][]} input.labelFiles  one label-list per labeller, rows `{item, relevance}`
 * @param {number} [input.floor] the relevant-vs-not κ floor (default 0.6)
 * @param {number} [input.minN] minimum check size, reported (default 40)
 * @returns {object} the report (rates, agreements, side-with counts, verdict)
 */
function scoreBlindCheck({ key, labelFiles, floor = D6_KAPPA_FLOOR, minN = MIN_CHECK_N } = {}) {
  const keyRows = (Array.isArray(key) ? key : [])
    .filter((row) => row && row.item !== null && row.item !== undefined)
    .map((row) => ({
      item: String(row.item),
      receipt_id: row.receipt_id,
      note_id: row.note_id,
      primary: typeof row.primary === 'string' ? row.primary : null,
      cross: typeof row.cross === 'string' && row.cross ? row.cross : null,
    }));
  const blind = consensusLabels(labelFiles);
  // Scored = a stored primary verdict AND a blind label for the same item.
  const scored = keyRows.filter((row) => S.RELEVANCE_LABELS.includes(row.primary) && blind.has(row.item));
  const n = scored.length;
  const withCross = scored.filter((row) => S.RELEVANCE_LABELS.includes(row.cross));

  const primaryVsBlind = {
    four_way: cohenKappa(scored.map((row) => [row.primary, blind.get(row.item)]), S.RELEVANCE_LABELS),
    binary: cohenKappa(scored.map((row) => [S.bin(row.primary), S.bin(blind.get(row.item))]), S.BINARY_LABELS),
  };
  const crossVsBlind = withCross.length ? {
    four_way: cohenKappa(withCross.map((row) => [row.cross, blind.get(row.item)]), S.RELEVANCE_LABELS),
    binary: cohenKappa(withCross.map((row) => [S.bin(row.cross), S.bin(blind.get(row.item))]), S.BINARY_LABELS),
  } : { four_way: null, binary: null };
  const primaryVsCross = {
    binary: withCross.length
      ? cohenKappa(withCross.map((row) => [S.bin(row.primary), S.bin(row.cross)]), S.BINARY_LABELS)
      : null,
  };

  // How the blind label breaks the two judges' relevant-vs-not disagreements ("side-with").
  const disagree = withCross.filter((row) => S.bin(row.primary) !== S.bin(row.cross));
  const sideWith = {
    n: disagree.length,
    blind_with_primary: disagree.filter((row) => S.bin(blind.get(row.item)) === S.bin(row.primary)).length,
    blind_with_cross: disagree.filter((row) => S.bin(blind.get(row.item)) === S.bin(row.cross)).length,
    by_direction: disagree.reduce((acc, row) => {
      const key2 = `${row.primary}>${row.cross}`;
      if (!acc[key2]) acc[key2] = { n: 0, blind_with_primary: 0 };
      acc[key2].n += 1;
      if (S.bin(blind.get(row.item)) === S.bin(row.primary)) acc[key2].blind_with_primary += 1;
      return acc;
    }, {}),
  };

  const primaryKappa = primaryVsBlind.binary ? primaryVsBlind.binary.kappa : null;
  const crossKappa = crossVsBlind.binary ? crossVsBlind.binary.kappa : null;
  const floorOk = Number.isFinite(primaryKappa) && primaryKappa >= floor;
  // The cross judge is only a comparison when it has labels; with none, the floor alone decides.
  const higherOk = crossKappa === null
    ? true
    : (Number.isFinite(primaryKappa) && primaryKappa >= crossKappa);
  const warnings = [];
  if (n < minN) warnings.push(`n ${n} < ${minN} (needs at least ${minN} notes)`);

  return {
    key_items: keyRows.length,
    n,
    readers: {
      primary: rateOf(scored.map((row) => row.primary)),
      cross: rateOf(withCross.map((row) => row.cross)),
      blind: rateOf(scored.map((row) => blind.get(row.item))),
    },
    primary_vs_blind: primaryVsBlind,
    cross_vs_blind: crossVsBlind,
    primary_vs_cross: { ...primaryVsCross, disagreements: sideWith },
    d6: {
      target: 'primary',
      floor,
      min_n: minN,
      n,
      kappa: primaryKappa,
      cross_kappa: crossKappa,
      floor_ok: floorOk,
      higher_ok: higherOk,
      n_ok: n >= minN,
      warnings,
      pass: floorOk && higherOk,
    },
  };
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────────

function fmtCi(ci) {
  return ci ? `[${ci[0]}, ${ci[1]}]` : '[n/a]';
}

function fmtKappa(entry) {
  return entry && entry.kappa !== null && entry.kappa !== undefined ? String(entry.kappa) : 'n/a';
}

function fmtCompare(name, cmp) {
  const four = cmp.four_way ? `${cmp.four_way.po}% (kappa ${fmtKappa(cmp.four_way)})` : 'n/a';
  const two = cmp.binary ? `${cmp.binary.po}% (kappa ${fmtKappa(cmp.binary)})` : 'n/a';
  return `  ${name.padEnd(16)} 4-way ${four}; relevant-vs-not ${two}`;
}

/** The human report `--score` prints (and the line the exit code follows). */
function formatReport(report) {
  const lines = [];
  lines.push(`Blind judge check — ${report.n} items scored of ${report.key_items} in the key`);
  lines.push('Relevant-only rate per reader (Wilson 95%):');
  for (const name of ['primary', 'cross', 'blind']) {
    const dist = report.readers[name];
    lines.push(`  ${name.padEnd(8)} ${dist.n ? `${dist.k}/${dist.n} = ${dist.pct}% ${fmtCi(dist.ci)}` : 'n/a'}`);
  }
  lines.push('Judge vs blind labels:');
  lines.push(fmtCompare('primary vs blind', report.primary_vs_blind));
  lines.push(fmtCompare('cross vs blind', report.cross_vs_blind));
  const pc = report.primary_vs_cross;
  lines.push(`Primary vs cross (relevant-vs-not): ${pc.binary ? `${pc.binary.po}% (kappa ${fmtKappa(pc.binary)})` : 'n/a'}; `
    + `disagreements ${pc.disagreements.n}: blind with primary ${pc.disagreements.blind_with_primary}, `
    + `with cross ${pc.disagreements.blind_with_cross}`);
  const d6 = report.d6;
  lines.push(`Blind-check verdict: target reader = ${d6.target}; relevant-vs-not kappa `
    + `${d6.kappa === null ? 'n/a' : d6.kappa} (floor ${d6.floor}); cross kappa `
    + `${d6.cross_kappa === null ? 'n/a' : d6.cross_kappa} -> ${d6.pass ? 'PASS' : 'FAIL'}`);
  for (const warning of d6.warnings) lines.push(`  warning: ${warning}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: null, since: null, until: null, out: null, n: null, seed: null, rubric: null,
    judgeMethod: null, maxRequests: null, labels: [], help: false,
    // Calibration.
    brain: null, ledger: null, sampleRate: null, minPerLabel: null, spendCapUsd: null,
    days: null, dryRun: false, json: false,
    // Cross-model run options: per-label cap, cross model, token ceilings, prices.
    maxPerLabel: null, crossModel: null, crossMaxTokens: null, priceInUsdPerMtok: null, priceOutUsdPerMtok: null,
    // Run controls: checkpoint, request timeout, probe.
    checkpoint: null, requestTimeoutMs: null, probe: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (S.MODE_FLAGS.includes(arg)) { opts.mode = arg.slice(2); continue; }
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--probe') { opts.probe = true; continue; }
    if (arg === '--labels') {
      const value = argv[++i];
      if (value === undefined) return { opts, error: '--labels needs a value' };
      opts.labels.push(value);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(S.VALUE_FLAGS, arg)) {
      const value = argv[++i];
      if (value === undefined) return { opts, error: `${arg} needs a value` };
      opts[S.VALUE_FLAGS[arg]] = value;
      continue;
    }
    return { opts, error: `unknown argument: ${arg}` };
  }
  if (!opts.help && !opts.mode) {
    // `--sample-rate` only exists for calibration, so it also selects the mode when no mode flag is
    // given (the invocation carries no `--out`).
    if (opts.sampleRate !== null && opts.sampleRate !== undefined) opts.mode = 'calibrate';
    else return { opts, error: 'one of --build, --cross, --score, --calibrate is required' };
  }
  return { opts, error: null };
}

// ── read-only sources ────────────────────────────────────────────────────────────────────────────

/**
 * The brain module, opened READ-ONLY — the guarded singleton open (`brain.initReadonlyDb`,
 * `{readonly:true, fileMustExist:true}`, `query_only=ON`, journal_mode never set). Only `--cross`
 * uses this: its cross model is resolved from the store's own `model_defaults` rows
 * (`memory/memory-judge.js#resolveCrossJudgeModel` → `llm/model-roles.js`), which needs the brain
 * module's readers, not a bare sqlite handle. The role guard therefore still applies to `--cross`.
 */
function openBrainModuleReadonly(deps) {
  const brain = require('../../../brain');
  brain.initReadonlyDb(deps.brainPath || S.defaultBrainDbPath());
  return brain;
}

/**
 * `--build`'s READ-ONLY brain source: the ONE sanctioned raw opener the offline eval CLIs share
 * (`openReadonly` in `packages/agent/bin/memory-usage-report.js`, reused by `packages/agent/bin/note-merge-report.js`)
 * — a bare better-sqlite3 handle `{readonly:true, fileMustExist:true}`, NO PRAGMA, never through the
 * brain singleton or its role guard. `--build` only reads `memory_judgments` + `knowledge`, so the
 * two-read adapter below is all it needs — no second reader is added.
 */
function openBrainReadonly(deps) {
  const { openReadonly } = require('../../memory-usage-report');
  const db = openReadonly(deps.brainPath || S.defaultBrainDbPath());
  return {
    getDb: () => db,
    getKnowledge: (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null,
  };
}

/**
 * The brain a `--calibrate` run reads and judges through, opened READ-ONLY either way.
 *
 * A REAL run hands its brain to `llm/model-roles.js#completeForRole`, which runs `assertBrainModule`
 * (a bare `{getDb, getKnowledge}` adapter throws `ROLE_BRAIN_INVALID`) and resolves the provider through
 * the brain module's own readers — so the real run MUST open the module (`openBrainModuleReadonly`), the
 * same guarded open `--cross` uses. `--dry-run` issues no model call and only counts eligible rows, so it
 * keeps the raw two-read adapter (no module singleton, no guard) — `deps.brain` (a test seam) always wins.
 *
 * The guarded module open still refuses a role-less process pointed at the primary data dir from a linked
 * worktree (`MEMDA_PRIMARY_DB_REFUSED_IN_DEV`) and a role-less process opening `~/.memda/live-data`
 * (`SQLITE_OWNER_VIOLATION`); the sanctioned escape for an intentional standalone run is
 * `CTM_ALLOW_PRIMARY_DB=1` (never set here — this CLI never bypasses the guard).
 */
function openCalibrationBrain(deps = {}) {
  if (deps.brain) return deps.brain;
  return deps.dryRun ? openBrainReadonly(deps) : openBrainModuleReadonly(deps);
}

/** The ledger path both projects resolve (`<data dir>/<CTM ledger basename>`), via the one module. */
function defaultLedgerPath(deps) {
  return path.join(deps.dataDir || S.resolveCtmDataDir(), S.CTM_DB_FILENAME);
}

/**
 * The judge's own turn reader. Tests inject `deps.client` (a `{getInjectionTurn}` object); production
 * reuses the ledger+transcript reader the other read-only eval CLIs share — no second transcript reader
 * is written here.
 */
function turnReader(deps) {
  if (deps.client) return deps.client;
  const { createLocalTurnReader } = require('../../memory-retrieval-gonogo');
  return createLocalTurnReader({ ledgerPath: deps.ledgerPath || defaultLedgerPath(deps) });
}

/** One stored `knowledge` row by id, or null. Never throws. */
function readKnowledge(brain, noteId) {
  try {
    return brain.getKnowledge(String(noteId)) || null;
  } catch {
    // REPORT: an unreadable store is a missing note — the candidate is skipped, never judged blind
    return null;
  }
}

/** Does `memory_judgments` carry the `judge_method` column (migration 122)? Never throws. */
function hasJudgeMethodColumn(brain) {
  try {
    return brain.getDb().prepare('PRAGMA table_info(memory_judgments)').all()
      .some((col) => String(col.name) === 'judge_method');
  } catch {
    // REPORT: the caller's own read reports the fault; without the column no method filter applies
    return false;
  }
}

/**
 * The judged notes of one rubric window: `judge='model'`, ledger pool, inject arm, chronological.
 *
 * `judgeMethod` splits the two judges — the delivered/inject judge is `agentic`, the shadow judge
 * stays `single` — and a pre-122 NULL row reads as `single`. The default keeps today's behaviour, so an
 * unflagged blind check never mixes the agentic judge into its single-call sample.
 */
function readJudgedVerdicts(brain, { sinceMs, untilMs, rubric, judgeMethod = DEFAULT_JUDGE_METHOD }) {
  const method = judgeMethod === null || judgeMethod === undefined || judgeMethod === ''
    ? DEFAULT_JUDGE_METHOD : String(judgeMethod);
  const methodWhere = hasJudgeMethodColumn(brain)
    ? " AND ((judge_method = @method) OR (judge_method IS NULL AND @method = 'single'))" : '';
  const params = { rubric, sinceMs, untilMs };
  if (methodWhere) params.method = method;
  return brain.getDb().prepare(
    `SELECT receipt_id, note_id, relevance, injected_at_ms
       FROM memory_judgments
      WHERE judge = 'model' AND pool_source = 'ledger' AND arm = 'inject'
        AND note_id != '' AND rubric_version = @rubric
        AND injected_at_ms >= @sinceMs AND injected_at_ms < @untilMs${methodWhere}
      ORDER BY injected_at_ms ASC, receipt_id ASC, note_id ASC`,
  ).all(params);
}

/**
 * The note's memory type — the stratification key. Read from the stored `agent_memory` envelope
 * (`type`, else `kind`); a row without one is `unknown`. No install-specific vocabulary.
 */
function memoryTypeOf(row) {
  let metadata = {};
  if (typeof row.metadata_json === 'string' && row.metadata_json) {
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch {
      // expected: a non-JSON metadata_json carries no type — the row stratifies as `unknown`
      metadata = {};
    }
  }
  const agentMemory = metadata.agent_memory && typeof metadata.agent_memory === 'object'
    && !Array.isArray(metadata.agent_memory) ? metadata.agent_memory : {};
  const type = typeof agentMemory.type === 'string' && agentMemory.type
    ? agentMemory.type
    : (typeof agentMemory.kind === 'string' && agentMemory.kind ? agentMemory.kind : '');
  return type || 'unknown';
}

/**
 * The judge's delivered note text made BLIND (a labeller sees "no verdict, id, rank or score").
 *
 * The delivered record leads with `- [<note id> r<rev>] <kind>: ...` (injection record) and its
 * last line is `  scope: ...; sources: <ids>`. Both ids are dropped — the identity header and, on the
 * provenance line, the source-id list (a native row cites the note id itself there) — while every other
 * line of the reader's text is kept byte-for-byte, so the labeller still grades the delivered content.
 * A row the projection cannot build (the judge's own `noteTextFromRow` fallback) has no header and its
 * `notes none`/no-sources ending is left as-is.
 */
function blindNoteText(delivered) {
  const text = typeof delivered === 'string' ? delivered : '';
  return text
    .replace(/^- \[[^\]]*\]\s?/, '- ')
    .replace(/(\bsources:\s*)([^\n]*)$/m, (whole, lead, list) => (list.trim() === 'none' ? whole : `${lead}${list.split(',').length}`));
}

// ── deterministic, stratified sampling ───────────────────────────────────────────────────────────

/** mulberry32: a small deterministic PRNG, so a fixed `--seed` reproduces one selection exactly. */
function mulberry32(seed) {
  let state = (Number(seed) || 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Up to `n` candidate INDICES, chronological and stratified by `type`: proportional allocation per type
 * (largest remainder), a seeded Fisher-Yates draw within each type, and the result returned in
 * chronological (candidate) order. Deterministic for a given `(candidates, n, seed)`.
 */
function sampleChronologicalStratified(candidates, n, seed) {
  const total = candidates.length;
  if (total <= n) return candidates.map((_, index) => index);
  const groups = new Map();
  candidates.forEach((row, index) => {
    if (!groups.has(row.type)) groups.set(row.type, []);
    groups.get(row.type).push(index);
  });
  const keys = [...groups.keys()];
  const exact = keys.map((key) => (groups.get(key).length / total) * n);
  const alloc = exact.map(Math.floor);
  let remaining = n - alloc.reduce((sum, value) => sum + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => (b.frac - a.frac) || (a.index - b.index));
  for (let i = 0; i < byRemainder.length && remaining > 0; i += 1) {
    alloc[byRemainder[i].index] += 1;
    remaining -= 1;
  }
  const rng = mulberry32(seed);
  const chosen = [];
  keys.forEach((key, groupIndex) => {
    const indices = groups.get(key).slice();
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    chosen.push(...indices.slice(0, Math.min(alloc[groupIndex], indices.length)));
  });
  chosen.sort((a, b) => a - b);
  return chosen;
}

// ── jsonl io ─────────────────────────────────────────────────────────────────────────────────────

function readJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function writeJsonl(file, rows) {
  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  fs.writeFileSync(file, rows.length ? `${body}\n` : '');
}

// Read the key file with no existsSync pre-check: the read itself reports a missing key as a usage
// error (exit 2), so a concurrent delete cannot slip between an existence check and the read.
// `corruptAsUsage` decides what a non-ENOENT read or parse failure (e.g. malformed jsonl) does:
// true -> the same usage message and exit 2; false -> rethrow so the top-level handler reports it.
function readKeyRowsOrUsage(keyPath, dir, err, corruptAsUsage) {
  try {
    return readJsonl(keyPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      err.write(`memory-judge-blind-check: no ${KEY_FILE} under ${dir} (run --build first)\n`);
      return null;
    }
    if (corruptAsUsage) {
      err.write(`memory-judge-blind-check: could not read a jsonl input: ${(error && error.message) || error}\n`);
      return null;
    }
    throw error;
  }
}

// ── modes ────────────────────────────────────────────────────────────────────────────────────────

async function buildMode(opts, dir, deps, output, err) {
  const sinceMs = parseIsoMs(opts.since);
  if (sinceMs === null) { err.write('memory-judge-blind-check: --build needs --since <ISO Z>\n'); return S.EXIT.usage; }
  const nowMs = deps.now ? deps.now() : Date.now();
  const untilMs = opts.until === null || opts.until === undefined ? nowMs : parseIsoMs(opts.until);
  if (untilMs === null) { err.write('memory-judge-blind-check: --until is not an ISO Z timestamp\n'); return S.EXIT.usage; }
  if (untilMs <= sinceMs) { err.write('memory-judge-blind-check: --until must be after --since\n'); return S.EXIT.usage; }
  const rubric = opts.rubric === null || opts.rubric === undefined ? S.judge.RUBRIC_VERSION : Number(opts.rubric);
  if (!Number.isInteger(rubric) || rubric < 1) { err.write('memory-judge-blind-check: --rubric must be a positive integer\n'); return S.EXIT.usage; }
  const n = opts.n === null || opts.n === undefined ? DEFAULT_N : Number(opts.n);
  if (!Number.isInteger(n) || n < 1) { err.write('memory-judge-blind-check: --n must be a positive integer\n'); return S.EXIT.usage; }
  const seed = opts.seed === null || opts.seed === undefined ? DEFAULT_SEED : Number(opts.seed);
  if (!Number.isInteger(seed)) { err.write('memory-judge-blind-check: --seed must be an integer\n'); return S.EXIT.usage; }
  const judgeMethod = opts.judgeMethod === null || opts.judgeMethod === undefined ? DEFAULT_JUDGE_METHOD : String(opts.judgeMethod);
  if (judgeMethod !== 'single' && judgeMethod !== 'agentic') {
    err.write("memory-judge-blind-check: --judge-method must be 'single' or 'agentic'\n"); return S.EXIT.usage;
  }

  const brain = deps.brain || openBrainReadonly(deps);
  const verdicts = readJudgedVerdicts(brain, { sinceMs, untilMs, rubric, judgeMethod });
  const candidates = [];
  let missingNote = 0;
  for (const row of verdicts) {
    const noteRow = readKnowledge(brain, row.note_id);
    if (!noteRow) { missingNote += 1; continue; }
    candidates.push({
      receipt_id: String(row.receipt_id), note_id: String(row.note_id),
      primary: row.relevance, type: memoryTypeOf(noteRow), noteRow,
    });
  }

  const chosen = sampleChronologicalStratified(candidates, n, seed);
  const client = turnReader(deps);
  const turnCache = new Map();
  const packet = [];
  const keyRows = [];
  let unreadableTurn = 0;
  for (const index of chosen) {
    const cand = candidates[index];
    if (!turnCache.has(cand.receipt_id)) {
      turnCache.set(cand.receipt_id, await S.judge.readTurn(client, { receipt_id: cand.receipt_id }));
    }
    const turn = turnCache.get(cand.receipt_id);
    if (!turn || turn.error) { unreadableTurn += 1; continue; }
    const item = String(packet.length + 1);
    packet.push({
      item,
      prompt: clipText(turn.prompt_text, S.judge.BOUNDS.prompt),
      reply: clipText(turn.reply_text, S.judge.BOUNDS.reply),
      next_prompt: clipText(turn.next_prompt_text, S.judge.BOUNDS.prompt),
      note: blindNoteText(S.judge.noteTextForJudge(cand.noteRow)),
    });
    keyRows.push({ item, receipt_id: cand.receipt_id, note_id: cand.note_id, primary: cand.primary });
  }
  if (client && typeof client.close === 'function' && client !== deps.client) client.close();

  fs.mkdirSync(dir, { recursive: true });
  writeJsonl(path.join(dir, PACKET_FILE), packet);
  writeJsonl(path.join(dir, KEY_FILE), keyRows);
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify({
    mode: 'build',
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    rubric,
    n,
    seed,
    items: packet.length,
    candidates: candidates.length,
    skipped_missing_note: missingNote,
    skipped_turn_unavailable: unreadableTurn,
    built_at: new Date(nowMs).toISOString(),
  }, null, 2)}\n`);

  output.write(`blind-check build: ${packet.length} items (n=${n}, seed=${seed}, rubric=${rubric}) -> ${dir}\n`);
  return S.EXIT.ok;
}

async function crossMode(opts, dir, deps, output, err) {
  const maxRequests = opts.maxRequests === null || opts.maxRequests === undefined
    ? DEFAULT_MAX_REQUESTS : Number(opts.maxRequests);
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    err.write('memory-judge-blind-check: --max-requests must be a positive integer\n');
    return S.EXIT.usage;
  }
  const keyPath = path.join(dir, KEY_FILE);
  const keyRows = readKeyRowsOrUsage(keyPath, dir, err, false);
  if (keyRows === null) return S.EXIT.usage;

  const brain = deps.brain || openBrainModuleReadonly(deps);
  const resolved = S.judge.resolveCrossJudgeModel(brain);
  if (!resolved || !resolved.model) {
    // A cross task that is unset is a recorded SKIP, not a failure: no provider request is made.
    output.write(`blind-check cross: skipped (${(resolved && resolved.skipped) || 'model_unset'}) — no provider request made\n`);
    return S.EXIT.ok;
  }

  const gonogo = require('../../memory-retrieval-gonogo');
  const ledgerPath = deps.ledgerPath || defaultLedgerPath(deps);
  const wireRows = deps.ledgerRows || gonogo.readLedgerFile(ledgerPath);
  const byReceipt = new Map(wireRows.map((row) => [String(row.receipt_id), row]));
  const client = deps.client || gonogo.createLocalTurnReader({ ledgerPath });
  const complete = deps.complete
    || ((args) => require('../../../llm/model-roles').completeForRole({ ...args, brain }));

  let requests = 0;
  const budgeted = (args) => {
    if (requests >= maxRequests) {
      const error = new Error('cross_budget_exhausted');
      error.code = 'CROSS_BUDGET';
      throw error;
    }
    requests += 1;
    return complete(args);
  };
  const askModel = S.judge.crossAskModel(budgeted);
  const skipped = S.judge.emptySkips();
  const judgedAt = new Date(deps.now ? deps.now() : Date.now()).toISOString();

  const receipts = [...new Set(keyRows.map((row) => String(row.receipt_id)))];
  const crossByPair = new Map();
  for (const receiptId of receipts) {
    // The budget stop is enforced here (the judge's own buildVerdict swallows a provider throw as a
    // parse error, so the loop-level check is the honest bound on requests).
    if (requests >= maxRequests) break;
    const row = byReceipt.get(receiptId);
    if (!row) continue;
    let verdict = null;
    try {
      verdict = await S.judge.buildVerdict({
        row, brain, ctmClient: client, askModel, judgeModel: resolved.model, judgedAt, skipped,
      });
    } catch (error) {
      if (error && error.code === 'CROSS_BUDGET') break;
      // REPORT: a provider/transport throw on one receipt writes no label for it — the pass continues
      verdict = null;
    }
    if (!verdict) continue;
    for (const entry of verdict) {
      if (entry.note_id) crossByPair.set(`${entry.receipt_id}\u0000${entry.note_id}`, entry.relevance);
    }
  }
  if (client && typeof client.close === 'function' && client !== deps.client) client.close();

  let written = 0;
  for (const row of keyRows) {
    const relevance = crossByPair.get(`${row.receipt_id}\u0000${row.note_id}`);
    if (typeof relevance === 'string') { row.cross = relevance; written += 1; }
  }
  writeJsonl(keyPath, keyRows);

  output.write(`blind-check cross: ${written} cross labels written `
    + `(${requests} provider requests, model ${resolved.model}) -> ${keyPath}\n`);
  return S.EXIT.ok;
}

async function scoreMode(opts, dir, deps, output, err) {
  if (!opts.labels.length) {
    err.write('memory-judge-blind-check: --score needs at least one --labels <file.jsonl>\n');
    return S.EXIT.usage;
  }
  const keyPath = path.join(dir, KEY_FILE);
  const keyRows = readKeyRowsOrUsage(keyPath, dir, err, true);
  if (keyRows === null) return S.EXIT.usage;
  let labelFiles;
  try {
    labelFiles = opts.labels.map((file) => readJsonl(file));
  } catch (error) {
    err.write(`memory-judge-blind-check: could not read a jsonl input: ${(error && error.message) || error}\n`);
    return S.EXIT.usage;
  }
  const report = scoreBlindCheck({ key: keyRows, labelFiles });
  output.write(`${formatReport(report)}\n`);
  return report.d6.pass ? S.EXIT.ok : S.EXIT.fail;
}
exports.clipText = clipText;
exports.parseIsoMs = parseIsoMs;
exports.evalRoot = evalRoot;
exports.isUnderEval = isUnderEval;
exports.cohenKappa = cohenKappa;
exports.consensusLabels = consensusLabels;
exports.rateOf = rateOf;
exports.scoreBlindCheck = scoreBlindCheck;
exports.fmtCi = fmtCi;
exports.fmtKappa = fmtKappa;
exports.fmtCompare = fmtCompare;
exports.formatReport = formatReport;
exports.parseArgs = parseArgs;
exports.openBrainModuleReadonly = openBrainModuleReadonly;
exports.openBrainReadonly = openBrainReadonly;
exports.openCalibrationBrain = openCalibrationBrain;
exports.defaultLedgerPath = defaultLedgerPath;
exports.turnReader = turnReader;
exports.readKnowledge = readKnowledge;
exports.hasJudgeMethodColumn = hasJudgeMethodColumn;
exports.readJudgedVerdicts = readJudgedVerdicts;
exports.memoryTypeOf = memoryTypeOf;
exports.blindNoteText = blindNoteText;
exports.mulberry32 = mulberry32;
exports.sampleChronologicalStratified = sampleChronologicalStratified;
exports.readJsonl = readJsonl;
exports.writeJsonl = writeJsonl;
exports.readKeyRowsOrUsage = readKeyRowsOrUsage;
exports.buildMode = buildMode;
exports.crossMode = crossMode;
exports.scoreMode = scoreMode;
