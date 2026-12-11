'use strict';

// The EVAL. It replays a frozen set through
// the ONE runner (`runner.js#replayTurn` → the real `executeRecall`), scores every turn with
// `metrics.js`, aggregates with 95% CIs and the paired session-cluster bootstrap (`stats.js`), compares
// against a stored baseline with Holm-corrected p-values, and returns the exit code.
//
// PRIVATE STAYS PRIVATE. Nothing here prints a prompt or a note: the summary carries metric
// values, confidence bounds, deltas, adjusted p-values, turn/session counts, ids and hashes only.
// The run RECORD under `runs/` (0600) is the only place with per-turn ids, and it is written into the
// private set directory the freezer created (0700/0600), never to stdout and never into the repo.
//
// NO CHILD PROCESSES. `--env` is applied to `process.env` for the duration of the run and restored
// afterwards; the flags it reaches (`lib/env-flags.js#boolFlag` → `memoryPlannerEnabled` /
// `memoryVerifierEnabled`) are read at CALL time, so no restart or fresh process is needed (the probe is
// in the report). Nothing here spawns a `git` (the rev is read out of `.git` directly), so there is
// no process role to register with `tools/register-stabilization-surfaces.js`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const corpus = require('./corpus');
const metrics = require('./metrics');
const stats = require('./stats');
const freeze = require('./freeze');
const cassetteMod = require('./cassette');
const runner = require('./runner');
// The freezer's judge-role resolver, REUSED (never re-implemented) so the eval refuses to
// label with a null judge model exactly as `bin/memory-retrieval-freeze.js#main` does.
const { resolveJudgeModel } = require('./freeze');
// Platform seam: the owner-only file mode comes from the shared primitive, never as a
// raw POSIX octal literal — a raw mode is exactly what `tools/platform-seam-lint.js` counts.
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

// ── the named constants, each citing its doc source ──────────────────────────────────────────────

/** `exit 0 PASS · 1 FAIL (significant drop) · 2 INCONCLUSIVE (n, judged gap, stale set) · 3 error`. */
const EXIT = { pass: 0, fail: 1, inconclusive: 2, error: 3 };
/** `--split holdout|tune|all`. "Verdicts are reported on holdout". */
const SPLITS = ['holdout', 'tune', 'all'];
const DEFAULT_SPLIT = 'holdout';
/** "Code-path changes are judged in cassette mode, and prompt or model changes in live mode." */
const MODES = ['cassette', 'live'];
const DEFAULT_MODE = 'cassette';
/** The "Gated" column: these four carry the Holm family and the FAIL test. */
const GATED_METRICS = ['M1', 'M2', 'M3', 'M4'];
/** Every metric the run prints (M1–M5 and S1–S4). S4 is counts, so it has no CI. */
const REPORTED_METRICS = ['M1', 'M2', 'M3', 'M4', 'M5', 'S1', 'S2', 'S3'];
const COUNT_METRICS = ['S4'];
/** "MIN_EFFECT_m = max(MIN_EFFECT_FLOOR_PP=2, the 95th percentile of |Δ*| over the A/A bootstrap)". */
const MIN_EFFECT_FLOOR_PP = 2;
/** "JUDGED_GAP_MAX = MIN_EFFECT_M1 / 2". */
const JUDGED_GAP_DIVISOR = 2;
/** "B=10,000 resamples, fixed seed SEED=20261126" — imported, never re-declared. */
const BOOTSTRAP_B = stats.B_DEFAULT;
const SEED = stats.SEED_DEFAULT;
/** "Holm correction runs over the gated metrics at ALPHA=0.05." */
const ALPHA = stats.ALPHA_DEFAULT;
/** "Each split needs at least MIN_SPLIT_N = CLAIM_N = 100 scored turns, otherwise exit 2." */
const MIN_SPLIT_N = freeze.MIN_SPLIT_N;
/** The A/A calibration file, written beside the set. */
const MIN_EFFECT_FILE = 'min_effect.json';
/** `baselines/<name>.json` and `runs/<iso>.json` under the set directory. */
const BASELINES_DIR = 'baselines';
const RUNS_DIR = 'runs';
/** The run record and the baseline both carry the mode and the split they were produced under. */
const MANIFEST_FILE = 'manifest.json';

/** The CI level the printed bounds are at — imported from `stats.js`, its ONE definition. */
const CI_LEVEL = stats.CI_LEVEL;

/** The metric formulas, each over a row set — the ONE definition `metrics.aggregate` owns. */
const METRIC_FN = {
  M1: (rows) => metrics.aggregate(rows).M1,
  M2: (rows) => metrics.aggregate(rows).M2,
  M3: (rows) => metrics.aggregate(rows).M3,
  M4: (rows) => metrics.aggregate(rows).M4,
  M5: (rows) => metrics.aggregate(rows).M5,
  S1: (rows) => metrics.aggregate(rows).S1,
  S2: (rows) => metrics.aggregate(rows).S2,
  S3: (rows) => metrics.aggregate(rows).S3,
};

// ── argv ─────────────────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: node packages/agent/bin/memory-retrieval-eval.js --set <dir> [--split holdout|tune|all] '
  + '[--mode cassette|live] [--cassette-only] [--no-judge-new] [--routing-brain <path>] [--baseline <name>] '
  + '[--write-baseline <name>] [--accept-regression "<reason>"] [--aa] [--env KEY=VAL ...] [--json]';

/** A baseline name is a FILE NAME under `baselines/`; anything that could escape it is refused (exit 3). */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseArgs(argv = []) {
  const out = {
    set: null, split: DEFAULT_SPLIT, mode: DEFAULT_MODE, cassetteOnly: false, judgeNew: true,
    baseline: null, writeBaseline: null, acceptRegression: null, aa: false, env: {}, json: false,
    // A read-only brain used ONLY for model-role resolution and provider keys, never recall.
    routingBrain: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--set') out.set = argv[++i];
    else if (arg === '--split') out.split = String(argv[++i] || '');
    else if (arg === '--mode') out.mode = String(argv[++i] || '');
    else if (arg === '--cassette-only') out.cassetteOnly = true;
    else if (arg === '--no-judge-new') out.judgeNew = false;
    else if (arg === '--routing-brain') out.routingBrain = argv[++i];
    else if (arg === '--baseline') out.baseline = argv[++i];
    else if (arg === '--write-baseline') out.writeBaseline = argv[++i];
    else if (arg === '--accept-regression') out.acceptRegression = argv[++i];
    else if (arg === '--aa') out.aa = true;
    else if (arg === '--env') {
      const pair = String(argv[++i] || '');
      const at = pair.indexOf('=');
      if (at > 0) out.env[pair.slice(0, at)] = pair.slice(at + 1);
    } else if (arg === '--json') out.json = true;
  }
  return out;
}

// ── the read-only set ────────────────────────────────────────────────────────────────────────────

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The manifest is the set's existence marker (the freezer writes it last). */
function setExists(dir) {
  return fs.existsSync(path.join(dir, MANIFEST_FILE));
}

/**
 * The set's own content fingerprint — the SAME rule the freezer writes with
 * (`bin/memory-retrieval-freeze.js#setFingerprint`: sha256 over `manifest.json` then `turns.jsonl`,
 * absent files skipped). Reproduced here rather than imported so the eval never reaches into a `bin/`
 * module; `eval/memory-replay/cassette.js#loadCassette` is the analogous reader-side twin.
 */
const FINGERPRINT_FILES = ['manifest.json', 'turns.jsonl'];

function setHash(dir) {
  const hash = require('node:crypto').createHash('sha256');
  for (const file of FINGERPRINT_FILES) {
    const full = path.join(dir, file);
    if (fs.existsSync(full)) hash.update(fs.readFileSync(full));
  }
  return hash.digest('hex');
}

/**
 * "The corpus snapshot and the judgment rows are inserted into the temp brain chronologically."
 * The turn order is by `ts_ms`, ties broken by `turn_key` so two runs of the same set agree.
 */
function orderedTurns(turns) {
  return [...turns].sort((a, b) => (Number(a.ts_ms) || 0) - (Number(b.ts_ms) || 0)
    || String(a.turn_key).localeCompare(String(b.turn_key)));
}

/** The per-turn qrels the metrics read, defensively cloned so a judge-new write never mutates the set. */
function cloneQrels(qrels) {
  const labels = (qrels && qrels.labels) || {};
  const situation = (qrels && qrels.situation_ids) || [];
  return {
    needed: (qrels && qrels.needed) || null,
    labels: { ...labels },
    situation_ids: Array.isArray(situation) ? [...situation] : [],
  };
}

// ── the git rev (no child process) ───────────────────────────────────────────────────────────────

/**
 * The current commit, read out of `.git` directly — the freezer's own no-spawn rule
 * (`bin/memory-retrieval-freeze.js` header: "NO CHILD PROCESSES"). Worktrees and packed refs are both
 * handled; an unreadable tree answers `null`, which the run record reports as `(unknown)`.
 */
function gitRev(startDir) {
  let dir = path.resolve(startDir);
  let gitDir = null;
  for (;;) {
    const candidate = path.join(dir, '.git');
    if (fs.existsSync(candidate)) {
      if (fs.statSync(candidate).isDirectory()) gitDir = candidate;
      else {
        const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(candidate, 'utf8'));
        if (match) gitDir = path.resolve(dir, match[1].trim());
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!gitDir || !fs.existsSync(path.join(gitDir, 'HEAD'))) return null;
  const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
  if (/^[0-9a-f]{40}$/.test(head)) return head;
  const ref = /^ref:\s*(.+)$/.exec(head);
  if (!ref) return null;
  const refFile = path.join(gitDir, ref[1].trim());
  if (fs.existsSync(refFile)) return fs.readFileSync(refFile, 'utf8').trim();
  const packed = path.join(gitDir, 'packed-refs');
  if (fs.existsSync(packed)) {
    for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref[1].trim()) return sha;
    }
  }
  return null;
}

// ── the routing brain ───────────────────────────────────────────────────────────────────

/**
 * The ROUTING brain — the read-only snapshot `--routing-brain` names, used ONLY to resolve
 * model roles and to open provider keys (`packages/shared/provider-key-at-rest.js` reads a key beside the opened
 * brain DB). It never feeds the recall corpus, which stays the temp brain built from the set.
 *
 * It MUST be a different handle from the recall brain: `brain.js` is a process singleton holding ONE
 * open `db`, so opening the routing brain on it would close the set's temp brain and the replay would
 * read no corpus. So this loads a fresh copy of `brain.js` — its own module registry, its own `db` —
 * and opens it read-only, the SAME call the freezer makes for its own `--brain`
 * (`bin/memory-retrieval-freeze.js#main`: `brain.initReadonlyDb(...)`).
 */
function openRoutingBrain(dbPath) {
  const Module = require('node:module');
  const resolved = require.resolve('../../brain');
  const loaded = new Module(resolved, null);
  loaded.filename = resolved;
  loaded.paths = Module._nodeModulePaths(path.dirname(resolved));
  loaded.load(resolved);
  loaded.exports.initReadonlyDb(path.resolve(dbPath));
  return loaded.exports;
}

/**
 * The production seams `main` runs with — the routing brain (`--routing-brain`) and the model
 * seam every `replaySplit` call receives. Extracted from `main` (the function-size ratchet).
 *
 * The recall corpus is NOT here — it stays the temp brain built from the set. This brain holds
 * only the operator's model registry (which the set's temp brain has none of) and the provider `keys/`
 * dir its `getModelProviderWithKey` reads beside the DB.
 *
 * judge-new is only real if the judge role resolves: a routing brain with no judge model must not fall
 * silently into a `judged_gap` — it is a configuration error (exit 3), named on stderr.
 *
 * @returns {{ routingBrain: object|null, routingOpened: boolean, liveComplete: Function,
 *   judgeComplete: Function|null, exit?: number }} `exit` is set (EXIT.error) instead of the seams when
 *   the routing brain names no judge model; the caller returns it and opens nothing further.
 */
function productionSeams({ opts, deps, err }) {
  let routingBrain = deps.routingBrain || null;
  let routingOpened = false;
  if (!routingBrain && opts.routingBrain) {
    routingBrain = openRoutingBrain(opts.routingBrain);
    routingOpened = true;
  }
  if (routingBrain && !resolveJudgeModel(routingBrain)) {
    if (routingOpened) {
      try { routingBrain.closeDb(true); } catch { /* expected: the half-open routing brain may already be closed */ }
    }
    err.write(`memory-retrieval-eval: --routing-brain ${path.resolve(opts.routingBrain)} has no judge model `
      + '(the memory-judge role has no model_defaults row); refusing to run judge-new unlabelled\n');
    return { routingBrain: null, routingOpened: false, liveComplete: null, judgeComplete: null, exit: EXIT.error };
  }
  // Cassette (default) serves the recorded planner/verifier answers; live calls the real seams.
  // The judge-new seam — the SAME model seam, on the ROUTING brain, so an unjudged injected
  // note is labelled by the judge task row. With no routing brain there is no judge (the eval never had
  // one wired): judge-new stays off and an unjudged note is the `judged_gap` the run reports.
  const completeForRole = deps.completeForRole
    || ((args) => require('../../llm/model-roles').completeForRole(args));
  const liveComplete = deps.liveComplete
    || (routingBrain
      ? ((args) => completeForRole({ ...args, brain: routingBrain }))
      : ((args) => completeForRole(args)));
  const judgeComplete = deps.judgeComplete || (routingBrain ? liveComplete : null);
  if (!routingBrain) {
    err.write('memory-retrieval-eval: --routing-brain not given: judge-new is off and live calls resolve '
      + "on the set's temp brain (no operator model registry or provider keys)\n");
  }
  return { routingBrain, routingOpened, liveComplete, judgeComplete };
}

// ── the replay (ONE runner, judge-new, cassette/live) ───────────────────────────────

/** "the run prints LLM calls and tokens per role" — counted at the seam, never guessed. */
function countingSeam(role, seam, counter) {
  return async (args) => {
    const response = await seam(args);
    const slot = counter[role] || (counter[role] = { calls: 0, tokens: 0, tokens_known: false });
    slot.calls += 1;
    const usage = response && response.usage;
    const total = usage && Number.isFinite(usage.total_tokens) ? usage.total_tokens
      : (usage && Number.isFinite(usage.totalTokens) ? usage.totalTokens : null);
    if (total !== null) {
      slot.tokens += total;
      slot.tokens_known = true;
    }
    return response;
  };
}

/**
 * "An injected note with no gold label is judged at replay time with the same judge and rubric, and
 * appended to the set's qrels with `origin:"replay"`."
 *
 * Only notes the set did not pool are judged; the frozen turn record carries the prompt and context tail
 * the judge card needs (`reply_text` was never frozen — the turn record has no reply field — so the
 * card's reply slot is empty, which is the one fidelity gap the replay-time judge has).
 *
 * @returns {Promise<{ judged: string[], unjudged: string[], ok: boolean }>}
 */
async function judgeNewNotes({ turn, injected, labels, brain, judgeComplete }) {
  const missing = injected.filter((id) => !Object.prototype.hasOwnProperty.call(labels, id));
  if (!missing.length) return { judged: [], unjudged: [], ok: true };
  // No judge seam ⇒ the notes stay unjudged
  // and the condensed-list gap is what the judged-gap check measures. Never a guess.
  if (typeof judgeComplete !== 'function') return { judged: [], unjudged: missing, ok: false };
  const notes = freeze.readNoteTexts(brain, missing);
  if (!notes.length) return { judged: [], unjudged: missing, ok: false };
  const judged = await freeze.judgePool({
    turn: {
      prompt_text: typeof turn.prompt === 'string' ? turn.prompt : '',
      reply_text: '',
      next_prompt_text: typeof turn.context_tail === 'string' ? turn.context_tail : '',
    },
    notes,
    complete: judgeComplete,
  });
  if (!judged.ok) return { judged: [], unjudged: missing, ok: false };
  const appended = [];
  for (const [id, label] of judged.labels) {
    labels[id] = label.relevance;
    appended.push(id);
  }
  return { judged: appended, unjudged: missing.filter((id) => !appended.includes(id)), ok: true };
}

/**
 * The scope row the runner replays a turn under (the broker's own scope answer).
 *
 * The frozen turn record carries `scope.repository_id: null` because the CTM reader that produced it
 * (`freeze.js#turnRecord`) only has the ledger row, which does not carry a repository id — but the
 * store's eligibility predicate (`brain/agent-memory-recall.js#_context`) scopes a repository note to
 * the identity's `repository_id`, so replaying under `null` recalls nothing and every metric is empty.
 * The set's OWN corpus rows carry the repository the notes were written under, so the scope is completed
 * from them: the pool ids first (the notes the turn actually pooled), then the whole corpus. A turn whose
 * scope the set does declare is never overridden.
 */
function scopeForTurn(turn, corpusById) {
  const declared = turn.scope && typeof turn.scope === 'object' ? turn.scope : {};
  if (declared.repository_id) return declared;
  const poolIds = [
    ...((turn.original && Array.isArray(turn.original.injected_ids)) ? turn.original.injected_ids : []),
    ...Object.keys((turn.labels && turn.labels.notes) || {}),
  ];
  for (const id of poolIds) {
    const row = corpusById.get(String(id));
    if (row && row.repository_id) return { ...declared, repository_id: row.repository_id };
  }
  return declared;
}

/**
 * The set's corpus rows by id, for the one lookup the replay needs (`corpus.jsonl`). The row →
 * note join itself lives in `corpus.js#corpusNote` (the module that owns the write door), so every
 * consumer of a frozen set — this replay included — rebuilds its notes identically.
 */
function corpusByIdOf(corpusRows) {
  const byId = new Map();
  for (const row of Array.isArray(corpusRows) ? corpusRows : []) {
    const note = corpus.corpusNote(row);
    if (note && !byId.has(String(note.id))) byId.set(String(note.id), note);
  }
  return byId;
}

/**
 * One replay of one split through the ONE runner. Returns the per-turn score rows the statistics read,
 * plus the cassette miss count and the per-role call/token counter.
 *
 * @param {{ frozen: object, brain: object, split: string, planComplete: Function, verifyComplete: Function,
 *           judgeComplete?: Function|null, judgeNew?: boolean }} input
 */
async function replaySplit({ frozen, brain, split, planComplete, verifyComplete,
  judgeComplete = null, judgeNew = true }) {
  const corpusById = corpusByIdOf(frozen.corpusRows);
  const turns = orderedTurns(split === 'all' ? frozen.turns : frozen.turns.filter((turn) => turn.split === split));
  const rows = [];
  const calls = {};
  const planSeam = countingSeam('planner', planComplete, calls);
  const verifySeam = countingSeam('verifier', verifyComplete, calls);
  const judgeSeam = typeof judgeComplete === 'function' ? countingSeam('judge', judgeComplete, calls) : null;
  for (const turn of turns) {
    // Only notes with `created_at ≤ t` and verdicts with `judged_at < t` exist before turn t.
    // The set's RAW rows go straight in; `corpus.advanceTo` owns the row → note join (`corpusNote`).
    await corpus.advanceTo(brain, Number(turn.ts_ms) || 0, {
      notes: frozen.corpusRows, verdicts: frozen.verdictRows,
    });
    const result = await runner.replayTurn(
      { ...turn, scope: scopeForTurn(turn, corpusById) },
      { brain, planComplete: planSeam, verifyComplete: verifySeam },
    );
    const qrels = cloneQrels(frozen.qrels.get(turn.turn_key));
    const injected = Array.isArray(result.injected_ids) ? result.injected_ids : [];
    let unjudged = injected.filter((id) => !Object.prototype.hasOwnProperty.call(qrels.labels, id));
    if (judgeNew) {
      const outcome = await judgeNewNotes({
        turn, injected, labels: qrels.labels, brain, judgeComplete: judgeSeam,
      });
      unjudged = outcome.unjudged;
    }
    const row = metrics.scoreTurn(result, turn, qrels);
    rows.push({
      ...row,
      unjudged,
      injected_ids: injected,
      decision: result.plan_outcome || null,
      gate: result.gated || null,
      elapsed_ms: Number.isFinite(result.elapsed_ms) ? result.elapsed_ms : 0,
      split: turn.split,
    });
  }
  return { rows, calls };
}

// ── aggregation and comparison ───────────────────────────────────────────────────────────────────

/** S4 is counts: the plan_outcome and gate mix, never a CI. */
function mixOf(rows) {
  const count = (key) => {
    const out = {};
    for (const row of rows) {
      const value = row[key] === null || row[key] === undefined ? '(none)' : String(row[key]);
      out[value] = (out[value] || 0) + 1;
    }
    return out;
  };
  return { plan_outcome: count('decision'), gate: count('gate') };
}

/** The aggregate alongside its 95% percentile CI, per metric. */
function summarize(rows, { B = BOOTSTRAP_B, seed = SEED } = {}) {
  const aggregate = metrics.aggregate(rows);
  const ci = {};
  for (const key of REPORTED_METRICS) {
    const bound = stats.bootstrapCI(rows, METRIC_FN[key], { B, seed });
    ci[key] = { lo: bound.lo, hi: bound.hi };
  }
  return {
    metrics: { ...aggregate, S4: mixOf(rows) },
    ci,
    n_turns: rows.length,
    n_sessions: new Set(rows.map((row) => row.session_key).filter((key) => key !== null)).size,
  };
}

/** Δ = metric(new) − metric(baseline) over the SAME turn keys, with the one-sided p per metric. */
function compare(newRows, baseRows, minEffect, { B = BOOTSTRAP_B, seed = SEED } = {}) {
  const baseByKey = new Map(baseRows.map((row) => [String(row.turn_key), row]));
  const rowsA = [];
  const rowsB = [];
  for (const row of newRows) {
    const key = String(row.turn_key);
    if (!baseByKey.has(key)) continue;
    rowsA.push(row);
    rowsB.push(baseByKey.get(key));
  }
  const comparisons = [];
  const bounds = {};
  for (const key of GATED_METRICS) {
    const boot = stats.clusterBootstrap(rowsA, rowsB, METRIC_FN[key], { B, seed });
    bounds[key] = { lo: boot.lo, hi: boot.hi };
    comparisons.push({ key, delta: boot.delta, p: boot.p_drop });
  }
  const judged = comparisons.filter((entry) => Number.isFinite(entry.delta));
  const result = stats.verdict(judged, minEffect, ALPHA);
  return {
    paired_turns: rowsA.length,
    unpaired_turns: newRows.length - rowsA.length,
    comparisons,
    bounds,
    verdict: result.verdict,
    failing: result.failing,
    adjusted: result.adjusted,
  };
}

/**
 * The A/A run — the same configuration replayed twice on the tune split. The measured
 * value per metric is the 95th percentile of |Δ*|, taken as the ENVELOPE of the bootstrap's own central
 * 95% interval (`max(|lo|, |hi|)`), which is never below the true q95 and so never under-states the
 * margin. Callers inject a small B; production uses `BOOTSTRAP_B`.
 */
function aaMargins(rowsA, rowsB, { B = BOOTSTRAP_B, seed = SEED } = {}) {
  const measured = {};
  const margins = {};
  for (const key of GATED_METRICS) {
    const boot = stats.clusterBootstrap(rowsA, rowsB, METRIC_FN[key], { B, seed });
    const lo = Number.isFinite(boot.lo) ? Math.abs(boot.lo) : 0;
    const hi = Number.isFinite(boot.hi) ? Math.abs(boot.hi) : 0;
    measured[key] = Math.max(lo, hi);
    margins[key] = Math.max(MIN_EFFECT_FLOOR_PP, measured[key]);
  }
  return { measured, margins };
}

/**
 * The per-metric margin is the A/A-measured one where the set has a calibration, and the floor
 * otherwise. A calibration for a DIFFERENT set is refused, never silently applied.
 *
 * @returns {{ margins: Record<string, number>, source: string, stale: boolean }}
 */
function readMinEffect(dir, setId) {
  const file = path.join(dir, MIN_EFFECT_FILE);
  const margins = {};
  for (const key of GATED_METRICS) margins[key] = MIN_EFFECT_FLOOR_PP;
  if (!fs.existsSync(file)) return { margins, source: 'floor', stale: false };
  const doc = readJson(file);
  if (doc && doc.set_id && setId && doc.set_id !== setId) return { margins, source: 'floor', stale: true };
  for (const key of GATED_METRICS) {
    const value = doc && doc.margins ? Number(doc.margins[key]) : NaN;
    if (Number.isFinite(value)) margins[key] = value;
  }
  return { margins, source: (doc && doc.source) || 'aa', stale: false };
}

/** JUDGED_GAP_MAX = MIN_EFFECT_M1 / 2, over the run's own margins. */
function judgedGapMax(margins) {
  const m1 = Number.isFinite(margins.M1) ? margins.M1 : MIN_EFFECT_FLOOR_PP;
  return m1 / JUDGED_GAP_DIVISOR;
}

// ── the set's own files (baselines, runs, calibration) ───────────────────────────────────────────

function baselineFile(dir, name) {
  return path.join(dir, BASELINES_DIR, `${name}.json`);
}

function readBaseline(dir, name) {
  const file = baselineFile(dir, name);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

/** `baselines/<name>.json` — 0600, inside the private set directory. */
function writeBaseline(dir, name, record) {
  const target = baselineFile(dir, name);
  freeze.ensureDir(path.dirname(target));
  freeze.writeFile0600(target, `${JSON.stringify(record, null, 2)}\n`);
  return target;
}

/** `runs/<iso>.json` — 0600: the run receipt. */
function writeRunRecord(dir, record, nowMs) {
  const target = path.join(dir, RUNS_DIR, `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.json`);
  freeze.ensureDir(path.dirname(target));
  freeze.writeFile0600(target, `${JSON.stringify(record, null, 2)}\n`);
  return target;
}

/**
 * "otherwise a live call that is then recorded" — append one fresh cassette row in the freezer's
 * own row shape (`{key, role, model, response, ms}`) so the next run hits. 0600, inside the private set.
 */
function appendCassetteRow(dir, entry) {
  const file = path.join(dir, cassetteMod.CASSETTE_FILE);
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: OWNER_FILE_MODE });
}

/** `min_effect.json` beside the set, with each margin and its measured source. */
function writeMinEffect(dir, doc) {
  const target = path.join(dir, MIN_EFFECT_FILE);
  freeze.writeFile0600(target, `${JSON.stringify(doc, null, 2)}\n`);
  return target;
}

// ── the report (metrics, CIs, deltas, adjusted p and the verdict ONLY) ─────────────────

const num = (value, digits = 2) => (Number.isFinite(value)
  ? value.toFixed(digits)
  : 'n/a');
const bound = (ci) => (ci && Number.isFinite(ci.lo) && Number.isFinite(ci.hi)
  ? `[${num(ci.lo)}, ${num(ci.hi)}]`
  : '[n/a, n/a]');

function metricLines(summary) {
  const lines = [];
  for (const key of REPORTED_METRICS) {
    lines.push(`  ${key}=${num(summary.metrics[key])} ${CI_LEVEL * 100}% CI ${bound(summary.ci[key])}`);
  }
  lines.push(`  S4=plan_outcome=${JSON.stringify(summary.metrics.S4.plan_outcome)} `
    + `gate=${JSON.stringify(summary.metrics.S4.gate)}`);
  return lines;
}

function roleLines(calls) {
  const roles = Object.keys(calls).sort();
  if (!roles.length) return ['  llm_calls: none'];
  return roles.map((role) => `  llm_calls ${role}: calls=${calls[role].calls} `
    + `tokens=${calls[role].tokens_known ? calls[role].tokens : 'n/a'}`);
}

function comparisonLines(comparison) {
  if (!comparison) return [];
  const lines = comparison.comparisons.map((entry) => {
    const adjusted = comparison.adjusted[entry.key];
    return `  Δ${entry.key}=${num(entry.delta)} ${CI_LEVEL * 100}% CI ${bound(comparison.bounds[entry.key])} `
      + `p_adj=${num(adjusted, 4)}`;
  });
  // A FAIL NAMES the gated metric(s) it fails on — `ΔM1=…` alone makes the reader diff the
  // numbers against the margins by hand. Empty on a PASS (and on an INCONCLUSIVE, where no comparison is
  // claimed), so the line is itself the answer to "which metric broke".
  const failing = Array.isArray(comparison.failing) ? comparison.failing : [];
  if (failing.length) lines.push(`  failing=${failing.join(',')}`);
  return lines;
}

/**
 * The whole human summary: metrics, CIs, deltas, adjusted p-values and the verdict. NO prompt and no
 * note text can reach it — every field is a number, a count, a code or an id.
 */
function formatReport({ opts, manifest, hash, summary, comparison, cassette, calls, outcome, reasons }) {
  const lines = [
    `memory-retrieval-eval set=${manifest.set_id} split=${opts.split} mode=${opts.mode} `
      + `set_hash=${hash.slice(0, 16)} routing_brain=${opts.routingBrain ? 'true' : 'false'}`,
    `  n_turns=${summary.n_turns} n_sessions=${summary.n_sessions} rubric_version=${manifest.rubric_version} `
      + `code_sha=${manifest.code_sha || '(unknown)'}`,
    ...metricLines(summary),
    ...roleLines(calls),
  ];
  if (cassette) lines.push(`  cassette misses=${cassette.misses}`);
  if (comparison) {
    lines.push(`  baseline=${opts.baseline} paired_turns=${comparison.paired_turns} `
      + `unpaired_turns=${comparison.unpaired_turns}`);
    lines.push(...comparisonLines(comparison));
  }
  if (reasons && reasons.length) lines.push(`  inconclusive_reasons=${JSON.stringify(reasons)}`);
  lines.push(`verdict=${outcome}`);
  return lines.join('\n');
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

const defaultSleep = cassetteMod.defaultSleep;

/**
 * The `--aa` run — two replays of the SAME config on the TUNE split, whose q95 |Δ|
 * per metric is the MIN_EFFECT input. It writes `min_effect.json` beside the set and a run record, and
 * it makes no baseline claim, so it always exits 0.
 *
 * @param {{ opts: object, frozen: object, brain: object, manifest: object, hash: string, dir: string,
 *           seamFactory: Function, B: number, nowMs: number, deps: object, output: object }} input
 * @returns {Promise<number>} EXIT.pass
 */
async function runAa({ opts, frozen, brain, manifest, hash, dir, seamFactory, B, nowMs, deps, output }) {
  const first = seamFactory();
  const runA = await replaySplit({ frozen, brain, split: 'tune', judgeNew: opts.judgeNew, ...first });
  const second = seamFactory();
  const runB = await replaySplit({ frozen, brain, split: 'tune', judgeNew: opts.judgeNew, ...second });
  const calls = runA.calls;
  const aa = aaMargins(runA.rows, runB.rows, { B, seed: SEED });
  writeMinEffect(dir, {
    set_id: manifest.set_id, set_hash: hash, split: 'tune', mode: opts.mode,
    seed: SEED, b: B, measured: aa.measured, margins: aa.margins, source: 'aa',
    generated_at: new Date(nowMs).toISOString(), rubric_version: manifest.rubric_version,
  });
  const summary = summarize(runA.rows, { B, seed: SEED });
  writeRunRecord(dir, {
    kind: 'aa', set_id: manifest.set_id, set_hash: hash, split: 'tune', mode: opts.mode,
    routing_brain: !!opts.routingBrain, // The flag, never the path
    code_sha: manifest.code_sha, rubric_version: manifest.rubric_version,
    git_rev: deps.gitRev ? deps.gitRev() : gitRev(dir),
    at: new Date(nowMs).toISOString(), n_turns: summary.n_turns, n_sessions: summary.n_sessions,
    metrics: summary.metrics, ci: summary.ci, measured_abs_delta_q95: aa.measured, margins: aa.margins,
    llm_calls: calls, accepted_regression: opts.acceptRegression || null,
  }, nowMs);
  output.write(`${[
    formatReport({
      opts: { ...opts, split: 'tune' }, manifest, hash, summary, comparison: null, cassette: null, calls, outcome: 'AA', reasons: [],
    }),
    ...GATED_METRICS.map((key) => `  aa_abs_delta_q95 ${key}=${num(aa.measured[key])} `
      + `margin=${num(aa.margins[key])}`),
    `  wrote ${MIN_EFFECT_FILE}`,
  ].join('\n')}\n`);
  return EXIT.pass;
}

/**
 * `--write-baseline <name>` is the ONLY thing that replaces a baseline, and it refuses
 * after a FAIL unless `--accept-regression "<reason>"` was given — the reason is recorded, the failure is
 * never hidden.
 *
 * @returns {number|null} EXIT.fail when the write was refused, else null (the caller keeps its own code)
 */
function writeBaselineFor({ name, outcome, opts, manifest, hash, summary, comparison, record, dir, output, err, nowMs }) {
  if (outcome === 'FAIL' && !opts.acceptRegression) {
    writeRunRecord(dir, record, nowMs);
    output.write(`${formatReport({
      opts, manifest, hash, summary, comparison, cassette: null,
      calls: record.llm_calls, outcome, reasons: record.inconclusive_reasons,
    })}\n`);
    err.write(`memory-retrieval-eval: refusing to write baseline ${name} after a FAIL `
      + `(pass --accept-regression "<reason>" to record it)\n`);
    return EXIT.fail;
  }
  writeBaseline(dir, name, {
    set_id: manifest.set_id, set_hash: hash, code_sha: manifest.code_sha,
    rubric_version: manifest.rubric_version, mode: opts.mode, split: opts.split,
    git_rev: record.git_rev, at: record.at, n_turns: summary.n_turns, n_sessions: summary.n_sessions,
    metrics: summary.metrics, ci: summary.ci, per_turn: record.per_turn,
    accepted_regression: opts.acceptRegression || null,
  });
  return null;
}

/**
 * One eval run.
 *
 * @param {string[]} [argv]
 * @param {object} [deps] the seams a test needs: `{ brain, buildBrain, routingBrain, completeForRole,
 *   planComplete, verifyComplete, judgeComplete, cassette, sleep, now, output, err, gitRev, B }`.
 *   Production fills them from the set, the `--routing-brain` snapshot and the real model seams.
 * @returns {Promise<number>} the exit code
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const output = deps.output || process.stdout;
  const err = deps.err || process.stderr;
  const opts = parseArgs(argv);
  const nowMs = deps.now ? deps.now() : Date.now();
  const B = Number.isFinite(deps.B) ? deps.B : BOOTSTRAP_B;

  if (!opts.set) {
    err.write(`memory-retrieval-eval: --set <dir> is required\n${USAGE}\n`);
    return EXIT.error;
  }
  if (!SPLITS.includes(opts.split)) {
    err.write(`memory-retrieval-eval: --split must be one of ${SPLITS.join('|')}\n`);
    return EXIT.error;
  }
  if (!MODES.includes(opts.mode)) {
    err.write(`memory-retrieval-eval: --mode must be one of ${MODES.join('|')}\n`);
    return EXIT.error;
  }
  for (const name of [opts.baseline, opts.writeBaseline]) {
    if (name !== null && name !== undefined && !NAME_RE.test(String(name))) {
      err.write(`memory-retrieval-eval: refused baseline name ${JSON.stringify(name)}\n`);
      return EXIT.error;
    }
  }
  if (opts.acceptRegression !== null && opts.acceptRegression !== undefined
    && !String(opts.acceptRegression).trim()) {
    err.write('memory-retrieval-eval: --accept-regression needs a non-empty reason\n');
    return EXIT.error;
  }
  const dir = path.resolve(opts.set);
  if (!setExists(dir)) {
    err.write(`memory-retrieval-eval: no frozen set at ${dir} (run the freeze first)\n`);
    return EXIT.error;
  }

  // ── the production seams: the routing brain + the model seam (see `productionSeams`) ──
  const seams = productionSeams({ opts, deps, err });
  if (seams.exit !== undefined) return seams.exit;
  const { routingBrain, routingOpened, liveComplete, judgeComplete } = seams;

  const frozen = corpus.loadFrozen(dir, { split: 'all' });
  const manifest = frozen.manifest;
  const hash = setHash(dir);
  const minEffectDoc = readMinEffect(dir, manifest.set_id);
  const margins = minEffectDoc.margins;
  const judgeGap = judgedGapMax(margins);

  const cassette = deps.cassette || cassetteMod.loadCassette(dir);
  const sleep = deps.sleep || defaultSleep;
  const seamFactory = () => {
    if (opts.mode === 'live') {
      return {
        planComplete: deps.planComplete || liveComplete,
        verifyComplete: deps.verifyComplete || liveComplete,
        judgeComplete, misses: () => 0,
      };
    }
    return {
      ...cassetteMod.cassetteSeams({
        cassette, cassetteOnly: opts.cassetteOnly,
        livePlan: deps.planComplete || liveComplete, liveVerify: deps.verifyComplete || liveComplete, sleep,
        // "A miss is an error in `--cassette-only`, and otherwise a live call that is then recorded."
        // The set stays the cache of record, so the NEXT run of the same code is fully served from it.
        record: deps.recordCassette === false ? null : (entry) => appendCassetteRow(dir, entry),
      }),
      judgeComplete,
    };
  };

  // The brain is rebuilt from the set's own corpus, inside a private temp dir.
  let brain = deps.brain || null;
  let brainRoot = null;
  if (!brain) {
    brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-eval-'));
    brain = deps.buildBrain ? await deps.buildBrain(brainRoot)
      : await corpus.buildTempBrain(brainRoot, {});
  }

  let exit = EXIT.pass;
  const reasons = [];
  let summary = null;
  let comparison = null;
  let calls = {};
  let misses = 0;

  // ── --env: applied for THIS run only, restored afterwards (never leaked to the parent) ──────────
  const savedEnv = {};
  const envKeys = Object.keys(opts.env);
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    process.env[key] = String(opts.env[key]);
  }

  try {
    // `--aa` is an A/A run on the TUNE split; it calibrates MIN_EFFECT and writes min_effect.json.
    if (opts.aa) {
      return await runAa({ opts, frozen, brain, manifest, hash, dir, seamFactory, B, nowMs, deps, output });
    }

    const splitTurns = opts.split === 'all' ? frozen.turns : frozen.turns.filter((turn) => turn.split === opts.split);
    if (splitTurns.length < MIN_SPLIT_N) {
      reasons.push(`split_below_min_n:${opts.split}=${splitTurns.length}<${MIN_SPLIT_N}`);
    }

    const seams = seamFactory();
    const run = await replaySplit({ frozen, brain, split: opts.split, judgeNew: opts.judgeNew, ...seams });
    calls = run.calls;
    misses = seams.misses();
    summary = summarize(run.rows, { B, seed: SEED });

    // With judging off (or on, for a note the judge could not label), the run is INCONCLUSIVE
    // when the unjudged share exceeds JUDGED_GAP_MAX = MIN_EFFECT_M1 / 2.
    const unjudgedShare = 100 - (Number.isFinite(summary.metrics.S3) ? summary.metrics.S3 : 100);
    if (unjudgedShare > judgeGap) {
      reasons.push(`judged_gap:${num(unjudgedShare) }>${num(judgeGap)}`);
    }
    // A cassette miss in `--cassette-only` is never silently live — the comparison is refused.
    if (opts.cassetteOnly && misses > 0) reasons.push(`cassette_miss:${misses}`);

    let outcome = 'PASS';
    if (opts.baseline) {
      const base = readBaseline(dir, opts.baseline);
      if (!base) {
        err.write(`memory-retrieval-eval: no baseline ${opts.baseline} under ${path.join(dir, BASELINES_DIR)}\n`);
        return EXIT.error;
      }
      // A baseline from another set, or from another snapshot of this one, is refused.
      if (base.set_id !== manifest.set_id) reasons.push(`set_id_mismatch:${base.set_id || '(none)'}!=${manifest.set_id}`);
      if (base.set_hash && base.set_hash !== hash) reasons.push('set_hash_mismatch');
      if (base.rubric_version !== undefined && base.rubric_version !== manifest.rubric_version) {
        reasons.push(`rubric_mismatch:${base.rubric_version}!=${manifest.rubric_version}`);
      }
      comparison = compare(run.rows, base.per_turn || [], margins, { B, seed: SEED });
      outcome = comparison.verdict;
    }

    // INCONCLUSIVE outranks FAIL outranks PASS; an error already returned above.
    if (reasons.length) {
      exit = EXIT.inconclusive;
      outcome = 'INCONCLUSIVE';
    } else if (outcome === 'FAIL') {
      // A FAIL blocks the landing, and a baseline is never silently replaced.
      exit = opts.acceptRegression ? EXIT.pass : EXIT.fail;
      if (opts.acceptRegression) outcome = 'FAIL(accepted)';
    }

    // ── the run record (0600, private) ───────────────────────────────────────────────────────────
    const record = {
      kind: 'eval', set_id: manifest.set_id, set_hash: hash, split: opts.split, mode: opts.mode,
      routing_brain: !!opts.routingBrain, // the flag only, never the path (the header carries it too)
      code_sha: manifest.code_sha, rubric_version: manifest.rubric_version,
      git_rev: deps.gitRev ? deps.gitRev() : gitRev(dir),
      at: new Date(nowMs).toISOString(),
      n_turns: summary.n_turns, n_sessions: summary.n_sessions,
      metrics: summary.metrics, ci: summary.ci,
      llm_calls: calls, cassette_misses: misses,
      min_effect_source: minEffectDoc.source, min_effect_stale: minEffectDoc.stale, margins,
      per_turn: run.rows.map((row) => ({
        turn_key: row.turn_key, session_key: row.session_key, split: row.split,
        injected_ids: row.injected_ids, decision: row.decision, elapsed_ms: row.elapsed_ms,
        m1: row.m1, m2: row.m2, m3: row.m3, m4: row.m4, s1: row.s1, s2: row.s2,
        injected_count: row.injected_count, unjudged: row.unjudged,
      })),
      comparison: comparison ? {
        baseline: opts.baseline, paired_turns: comparison.paired_turns,
        unpaired_turns: comparison.unpaired_turns, comparisons: comparison.comparisons,
        bounds: comparison.bounds, verdict: comparison.verdict, failing: comparison.failing,
        adjusted: comparison.adjusted,
      } : null,
      inconclusive_reasons: reasons,
      verdict: outcome,
      accepted_regression: opts.acceptRegression || null,
      usage_env: { ...opts.env },
    };

    // `--write-baseline` refuses after a FAIL unless `--accept-regression` was given.
    if (opts.writeBaseline) {
      const refused = writeBaselineFor({
        name: opts.writeBaseline, outcome, opts, manifest, hash, summary, comparison, record, dir, output, err, nowMs,
      });
      if (refused !== null) return refused;
    }
    writeRunRecord(dir, record, nowMs);

    if (opts.json) {
      output.write(`${JSON.stringify({
        set_id: manifest.set_id, set_hash: hash, split: opts.split, mode: opts.mode,
        n_turns: summary.n_turns, n_sessions: summary.n_sessions, metrics: summary.metrics, ci: summary.ci,
        llm_calls: calls, cassette_misses: misses, comparison, inconclusive_reasons: reasons, verdict: outcome,
        routing_brain: !!opts.routingBrain,
      }, null, 2)}\n`);
    } else {
      output.write(`${formatReport({
        opts, manifest, hash, summary, comparison,
        cassette: opts.mode === 'cassette' ? { misses } : null, calls, outcome, reasons,
      })}\n`);
    }
    return exit;
  } finally {
    // The override never leaks into the parent environment: every key is restored to exactly what it was
    // (including "was not set"), whatever the run did.
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    // The routing brain is released with the temp brain — the run opens no handle it does not close.
    if (routingOpened) {
      try { routingBrain.closeDb(true); } catch { /* expected: the routing brain may already be closed */ }
    }
    if (brainRoot) {
      try { brain.closeDb(); } catch { /* expected: the temp brain may already be closed */ }
      fs.rmSync(brainRoot, { recursive: true, force: true });
    }
  }
}

module.exports = {
  // constants
  EXIT, SPLITS, DEFAULT_SPLIT, MODES, DEFAULT_MODE, GATED_METRICS, REPORTED_METRICS, COUNT_METRICS,
  MIN_EFFECT_FLOOR_PP, JUDGED_GAP_DIVISOR, BOOTSTRAP_B, SEED, ALPHA, MIN_SPLIT_N, CI_LEVEL,
  MIN_EFFECT_FILE, BASELINES_DIR, RUNS_DIR, MANIFEST_FILE, USAGE, METRIC_FN,
  // argv + the set
  parseArgs, setExists, setHash, orderedTurns, cloneQrels, gitRev, mixOf,
  // the replay and the statistics
  replaySplit, judgeNewNotes, summarize, compare, aaMargins, readMinEffect, judgedGapMax,
  // the set's files
  baselineFile, readBaseline, writeBaseline, writeRunRecord, writeMinEffect,
  // the report
  formatReport, main, productionSeams,
};
