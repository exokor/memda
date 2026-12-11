'use strict';

// THE UPTAKE INSTRUMENT — the GENERIC, private-data-free core, shared by the two callers that need
// it: the study harness (a personal tree not carried here, with its own rules leaf in the same tree)
// and the standing usage report (`lib/memory-report-uptake.js` + `bin/memory-usage-report.js`, oss).
//
// WHY IT LIVES HERE. An oss file may not require a personal one (the isolation ratchet; `oss.mayRequire` is
// empty), so the parts of the study that carry NO private data — tokenisation, the treatment/control
// unit model, the deterministic stratified draw, the Wilson / two-proportion rates and the per-arm
// summary — are lifted out of the personal leaf into this oss one. The study's rules leaf re-exports
// them, so the study's behaviour and its 19 tests are unchanged.
//
// THE MEASUREMENT (per unit = one ledger row × one note id).
//   R = distinctive tokens in the DELIVERED record text (the record the agent saw).
//   B = distinctive tokens the note's stored BODY carries that R does not (record minus body overlap).
//   Both are then REDUCED by the tokens the turn's own user prompt carried: a token the user already
//   wrote is not evidence the record changed anything.
//   action = the assistant reply plus the tool-call inputs of that turn (commands, file paths, edits).
//   uptakeR / uptakeB = |set ∩ actionTokens| > 0, with the counts kept as well.
//
// NO REPO IMPORTS, BY CONSTRUCTION — AND WHY. This module is `oss`, and TWO ratchets decide what an
// oss `packages/agent/lib` file may reach:
//   * `tools/dependency-lint.js`'s `shared-memda` ladder lets `packages/agent/lib` require only `packages/shared/**` and
//     `packages/agent/lib/**`, so `../memory/wilson-interval.js` here would be a new counted layer violation;
//   * the export isolation ratchet forbids an oss file's relative require from resolving to a
//     non-oss file, and the `corePath` helper may be unavailable in this layout, so reaching
//     memda-level code through it would be a cross-require error (and would break the public tree).
// The repo's own answer to that pair (see `lib/memory-review.js`'s `deps.claimUtility`) is INJECTION:
// the two primitives this leaf needs — the runtime PRNG (`memory/cluster-bootstrap.js#mulberry32`) and
// the repo's ONE Wilson interval (`memory/wilson-interval.js#wilsonInterval`, its z = WILSON_Z) — are
// passed IN by a caller that may import memda-level modules (`bin/memory-usage-report.js`, or the
// personal study's own rules leaf). `createInstrument` is the one place that binding is stated, so
// both callers measure with the SAME draw and the SAME interval.
//
// The two determinism primitives (`hashSeed`, `shuffled`) are stated HERE because the leaf is the oss
// side of the boundary and cannot reach the personal leaf they used to live in; their bodies are
// byte-for-byte the ones that file still carries (sha256's first word; Fisher-Yates).
//
// READ-ONLY by construction: no DB, no HTTP, no fs, no mutable state.

// ── constants (pre-registered) ───────────────────────────────────────────────────────────────────

/** The default sample rate the draw is taken at when a caller names none. */
const SAMPLE_RATE = 0.15;
/** The fixed seed: the draw depends only on the units, the rate and this seed. */
const UPTAKE_SEED = 20261129;
/** The lookback window (hours) the report's population is drawn from when a caller names none. */
const DEFAULT_WINDOW_HOURS = 72;
/** The unit cap above which the report DRAWS rather than measuring every unit. */
const MAX_UNITS = 3000;

/** The two arms: TREATMENT saw the record; CONTROL had the note picked but never shown (`shadow`). */
const ARM_TREATMENT = 'treatment';
const ARM_CONTROL = 'control';
const ARMS = Object.freeze([ARM_TREATMENT, ARM_CONTROL]);

/** The note-kind axis of the stratum: a native `memory-file` row, or everything else. */
const KIND_NATIVE = 'native';
const KIND_OTHER = 'other';
const NOTE_KINDS = Object.freeze([KIND_NATIVE, KIND_OTHER]);

/** The ledger's own value marking a native memory-file row (`knowledge.extraction_method`). */
const MEMORY_FILE_EXTRACTION = 'memory-file';

/** The judge verdict buckets the TREATMENT arm is split by (`memory_judgments.relevance`). */
const VERDICTS = Object.freeze(['relevant', 'partial', 'irrelevant']);
const VERDICT_UNKNOWN = 'unknown';

/** How a unit's turn text was obtained — recorded per unit, never guessed. */
const TURN_SOURCE_FULL = 'local-turn+transcript'; // production reader + the local transcript tool-call fold
const TURN_SOURCE_REPLY_ONLY = 'local-turn-reply'; // production reader only (transcript fold unavailable)
const TURN_SOURCE_UNREADABLE = 'unreadable'; // no readable turn — counted, never dropped silently

/** The floor alarm's thresholds. A day qualifies at `FLOOR_MIN_N` delivered units. */
const FLOOR_MIN_N = 50;
/** The "always declines" rule: ≥ this many automatic recalls in a day with zero delivered units. */
const FLOOR_RECALLS = 50;
/** How many consecutive qualifying days at/under control fire the alarm. */
const FLOOR_CONSECUTIVE_DAYS = 3;

/** The age buckets, oldest label last. */
const AGE_BUCKETS = Object.freeze(['lt1d', 'd1to7', 'd7to30', 'gt30d']);
/** The three tri-state stratum values (`in_index`) and the two-state ones. */
const INDEX_VALUES = Object.freeze(['yes', 'no', 'unknown']);
const YES_NO = Object.freeze(['yes', 'no']);

const DAY_MS = 24 * 60 * 60 * 1000;

// ── pure: determinism (the oss side of the boundary; the study's own leaf keeps its copy) ────────

/** A 32-bit seed from any string (sha256's first word) — deterministic across processes. */
function hashSeed(text) {
  return require('node:crypto').createHash('sha256').update(String(text)).digest().readUInt32BE(0) >>> 0;
}

/** A Fisher-Yates shuffle driven by a caller-supplied uniform generator (pure over the list copy). */
function shuffled(list, next) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

// ── pure: arm + note kind (the strata) ───────────────────────────────────────────────────────────

/**
 * The arm a ledger row belongs to, or null when it is neither a delivered injection nor a shadow pick.
 * TREATMENT: `arm='inject' && outcome='delivered'` (the agent saw the record). CONTROL:
 * `arm='shadow' && outcome='selected'` (the note was selected for the turn but withheld).
 *
 * @param {{arm?:string, outcome?:string}} row
 * @returns {string|null}
 */
function armOf(row) {
  if (!row) return null;
  const arm = String(row.arm || '');
  const outcome = String(row.outcome || '');
  if (arm === 'inject' && outcome === 'delivered') return ARM_TREATMENT;
  if (arm === 'shadow' && outcome === 'selected') return ARM_CONTROL;
  return null;
}

/**
 * The note-kind bucket of one unit: `native` for a row stored as a memory FILE
 * (`extraction_method === 'memory-file'`), `other` for everything else. Pure over its input.
 *
 * @param {{extraction_method?:string}|null} noteRow
 * @returns {string}
 */
function noteKind(noteRow) {
  const method = noteRow && typeof noteRow.extraction_method === 'string' ? noteRow.extraction_method : '';
  return method === MEMORY_FILE_EXTRACTION ? KIND_NATIVE : KIND_OTHER;
}

/** The stratum key of one unit: `<arm>|<note-kind>`. Generic — no install vocabulary. */
function stratumOf(unit) {
  const arm = (unit && unit.arm) || 'unknown';
  const kind = (unit && unit.kind) || KIND_OTHER;
  return `${arm}|${kind}`;
}

// ── pure: distinctive tokens ────────────────────────────────────────────────────────────────

// The six pre-registered token classes. Each is a fresh global regex; `String.prototype.matchAll`
// clones the pattern, so a module-level `g` regex is never left with a sticky `lastIndex`.
const RE_FILE_PATH = /\w+\/\S+\.\w+/g; // file paths: word chars, a slash, non-space, a dot-extension
const RE_BACKTICK = /`([^`\n]+)`/g; // backtick spans (markdown code)
const RE_HEX_RUN = /\b[0-9a-fA-F]{7,40}\b/g; // hex runs 7-40, kept only when digit AND letter appear
const RE_IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g; // identifiers >= 8 with `_` or an inner capital
const RE_ISO_DATE = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g; // ISO dates
const RE_CLI_FLAG = /--[a-z0-9][a-z0-9-]*/g; // CLI flags: --x-y

/**
 * The distinctive tokens of a text: file paths, backtick spans, hex runs (7-40 chars carrying a digit
 * AND a letter), identifiers of >= 8 chars carrying `_` or an inner capital, ISO dates and CLI flags.
 * Every token is lowercased and deduped; the result is SORTED so two equal sets compare equal.
 *
 * @param {string} text
 * @returns {string[]}
 */
function distinctiveTokens(text) {
  const source = typeof text === 'string' ? text : text == null ? '' : String(text);
  const out = new Set();
  if (!source) return [];
  const add = (value) => {
    const token = String(value == null ? '' : value).trim().toLowerCase();
    if (token) out.add(token);
  };
  for (const m of source.matchAll(RE_FILE_PATH)) add(m[0]);
  for (const m of source.matchAll(RE_BACKTICK)) add(m[1]);
  for (const m of source.matchAll(RE_ISO_DATE)) add(m[0]);
  for (const m of source.matchAll(RE_CLI_FLAG)) add(m[0]);
  for (const m of source.matchAll(RE_HEX_RUN)) {
    const token = m[0];
    if (/[0-9]/.test(token) && /[a-fA-F]/.test(token)) add(token);
  }
  for (const m of source.matchAll(RE_IDENTIFIER)) {
    const token = m[0];
    if (token.length >= 8 && (token.includes('_') || /[a-z][A-Z]/.test(token))) add(token);
  }
  return [...out].sort();
}

/** The tokens of `tokens` that `drop` does not carry (a set difference, order-preserving). */
function removeTokens(tokens, drop) {
  const dropSet = drop instanceof Set ? drop : new Set(Array.isArray(drop) ? drop : []);
  return (Array.isArray(tokens) ? tokens : []).filter((token) => !dropSet.has(token));
}

/**
 * The per-unit token sets. `R` = the delivered record's tokens; `B` = the note body's tokens minus
 * R's; both then reduced by the turn's own prompt tokens (a token the user already wrote is not
 * evidence). Returns `{ R, B }`, both sorted arrays.
 *
 * @param {{recordText?:string, bodyText?:string, promptText?:string}} input
 * @returns {{R:string[], B:string[]}}
 */
function buildUnitTokens({ recordText = '', bodyText = '', promptText = '' } = {}) {
  const R0 = distinctiveTokens(recordText);
  const Rset = new Set(R0);
  const B0 = removeTokens(distinctiveTokens(bodyText), Rset);
  const promptSet = new Set(distinctiveTokens(promptText));
  return { R: removeTokens(R0, promptSet), B: removeTokens(B0, promptSet) };
}

/**
 * How many of `tokens` appear in the turn's action tokens (the intersection's size). 0 on either side
 * empty. Pure.
 *
 * @param {string[]} tokens
 * @param {Iterable<string>} actionTokens
 * @returns {number}
 */
function uptakeCount(tokens, actionTokens) {
  const actionSet = actionTokens instanceof Set ? actionTokens : new Set(actionTokens || []);
  if (!actionSet.size) return 0;
  let hits = 0;
  for (const token of Array.isArray(tokens) ? tokens : []) {
    if (actionSet.has(token)) hits += 1;
  }
  return hits;
}

/**
 * The truth of a memory pull on one turn: the agent explicitly asked Memda for memory rather than
 * being served it — a `memda_memory_read` / `memda_memory_recall` tool call, or a `Read` of a memory
 * `.md` file. Both name a tool call of the turn (its `name` and its input object).
 *
 * @param {string} name
 * @param {object|null} input
 * @returns {boolean}
 */
function isMemoryPullCall(name, input) {
  const tool = typeof name === 'string' ? name : '';
  if (tool.includes('memda_memory_read') || tool.includes('memda_memory_recall')) return true;
  if (tool !== 'Read') return false;
  const filePath = input && typeof input.file_path === 'string' ? input.file_path : '';
  return /\.md$/i.test(filePath) && /memory|\.memda/i.test(filePath);
}

/**
 * THE MEASUREMENT of one unit, pure: the R-/B- token sets of the rendered record and the note body,
 * intersected with the turn's own action tokens. `renderRecord` is applied by the CALLER (the report
 * module, and the meta-test through its own renderer), so this function is the seam-independent core:
 * the same unit through a renderer that keeps a token scores a hit, through a renderer that drops the
 * line scores none.
 *
 * @param {{recordText?:string, bodyText?:string, promptText?:string, actionText?:string}} input
 * @returns {{r_hit:boolean, b_hit:boolean, r_count:number, b_count:number}}
 */
function measureUnitUptake({ recordText = '', bodyText = '', promptText = '', actionText = '' } = {}) {
  const actionTokens = new Set(distinctiveTokens(actionText));
  const { R, B } = buildUnitTokens({ recordText, bodyText, promptText });
  const rCount = uptakeCount(R, actionTokens);
  const bCount = uptakeCount(B, actionTokens);
  return { r_hit: rCount > 0, b_hit: bCount > 0, r_count: rCount, b_count: bCount };
}

// ── pure: the deterministic stratified draw ────────────────────────────────────────────────────────

/** The unit order a draw is taken in (`at_ms`, then `receipt_id`, then `note_id`). Input-order free. */
function sortUnits(units) {
  return [...(Array.isArray(units) ? units : [])].sort(
    (a, b) => (Number(a && a.atMs) || 0) - (Number(b && b.atMs) || 0)
      || String((a && a.receiptId) || '').localeCompare(String((b && b.receiptId) || ''))
      || String((a && a.noteId) || '').localeCompare(String((b && b.noteId) || '')),
  );
}

/**
 * The deterministic, chronological stratified draw itself, with NO rate guard (the guard belongs to the
 * study). Per stratum `<arm>|<kind>`, take `max(1, round(rate × n))` units (at least ONE from
 * every non-empty stratum, never more than `n`), the stratum shuffled by its OWN seed (`seed` + stratum
 * key). The result depends ONLY on the units, the rate and the seed — never on input order, wall clock
 * or process.
 *
 * @param {Array<object>} units
 * @param {{ rate?:number, seed?:number, mulberry32:Function }} opts  `mulberry32` is REQUIRED (the
 *        injected runtime PRNG — see the header; this oss leaf may not import `memory/cluster-bootstrap`)
 * @returns {{ selected:Array<object>, byStratum:Array<{stratum:string,n:number,taken:number}>,
 *             rate:number, seed:number, total:number }}
 */
function stratifiedDraw(units, { rate = SAMPLE_RATE, seed = UPTAKE_SEED, mulberry32 } = {}) {
  if (typeof mulberry32 !== 'function') throw new TypeError('stratifiedDraw: mulberry32 is required (inject memory/cluster-bootstrap#mulberry32)');
  const list = sortUnits(units);
  const groups = new Map();
  for (const unit of list) {
    const key = stratumOf(unit);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(unit);
  }
  const entries = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const selected = [];
  const byStratum = [];
  for (const [key, group] of entries) {
    const n = group.length;
    const quota = Math.min(n, Math.max(1, Math.round(rate * n)));
    const picked = shuffled(group, mulberry32(hashSeed(`${seed}:${key}`))).slice(0, quota);
    selected.push(...picked);
    byStratum.push({ stratum: key, n, taken: quota });
  }
  return { selected: sortUnits(selected), byStratum, rate, seed, total: list.length };
}

// ── pure: rates + intervals ─────────────────────────────────────────────────────────────────

/**
 * `hit / n` as a rate with its Wilson 95% interval, or all-null on an empty denominator. The interval
 * is the repo's ONE Wilson (`memory/wilson-interval.js`), expressed as PERCENT with 1 dp.
 *
 * @param {number} hit
 * @param {number} n
 * @param {Function} wilsonInterval  the repo's ONE Wilson interval (injected — see the header)
 * @returns {{hit:number, n:number, rate:number|null, ci:{lo:number,hi:number}|null}}
 */
function wilsonRate(hit, n, wilsonInterval) {
  if (!n || n <= 0) return { hit: Number(hit) || 0, n: 0, rate: null, ci: null };
  if (typeof wilsonInterval !== 'function') throw new TypeError('wilsonRate: wilsonInterval is required (inject memory/wilson-interval#wilsonInterval)');
  const ci = wilsonInterval(hit, n);
  return { hit, n, rate: hit / n, ci: ci ? { lo: ci[0], hi: ci[1] } : null };
}

/** Round to 4 dp (display only) — keeps a printed difference readable without changing the value used. */
function round4(value) {
  return Number.isFinite(value) ? Math.round(value * 1e4) / 1e4 : value;
}

/**
 * The unpooled two-proportion z-interval for `p1 − p2` at the repo's ONE Wilson z (`WILSON_Z`).
 * Returns `{ diff, se, lo, hi, z }` in probability units; all-null when either denominator is empty.
 *
 * @param {number} hit1
 * @param {number} n1
 * @param {number} hit2
 * @param {number} n2
 * @param {number} z  the repo's ONE Wilson z (injected — see the header)
 * @returns {{diff:number|null, se:number|null, lo:number|null, hi:number|null, z:number}}
 */
function twoProportionDiff(hit1, n1, hit2, n2, z) {
  if (!Number.isFinite(z)) throw new TypeError('twoProportionDiff: z is required (inject memory/wilson-interval#WILSON_Z)');
  if (!(n1 > 0) || !(n2 > 0)) return { diff: null, se: null, lo: null, hi: null, z };
  const p1 = hit1 / n1;
  const p2 = hit2 / n2;
  const diff = p1 - p2;
  const se = Math.sqrt((p1 * (1 - p1)) / n1 + (p2 * (1 - p2)) / n2);
  return { diff, se, lo: diff - z * se, hi: diff + z * se, z };
}

// ── pure: the per-arm report builder ───────────────────────────────────────────────────

/**
 * One arm's summary: unit counts, the unreadable count, and the R-/B-uptake rates with Wilson CIs over
 * the READABLE units. A unit with no readable turn is counted in `n`, kept in `unreadable`, and kept
 * OUT of both rates — never dropped and never counted as a miss.
 *
 * @param {Array<object>} rows
 * @param {string} arm
 * @param {Function} wilsonInterval  the repo's ONE Wilson interval (injected — see the header)
 * @returns {object}
 */
function armSummary(rows, arm, wilsonInterval) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && row.arm === arm);
  const readable = list.filter((row) => row.readable === true);
  const rHit = readable.filter((row) => row.r_hit === true).length;
  const bHit = readable.filter((row) => row.b_hit === true).length;
  const sums = readable.reduce((acc, row) => ({
    r: acc.r + (Number(row.r_count) || 0),
    b: acc.b + (Number(row.b_count) || 0),
  }), { r: 0, b: 0 });
  return {
    n: list.length,
    readable: readable.length,
    unreadable: list.length - readable.length,
    r_uptake: wilsonRate(rHit, readable.length, wilsonInterval),
    b_uptake: wilsonRate(bHit, readable.length, wilsonInterval),
    r_token_hits: sums.r,
    b_token_hits: sums.b,
  };
}

/**
 * THE ONE BINDING of this leaf's injected primitives, so its two callers cannot measure differently.
 * Both callers DO have to hand them in: `bin/memory-usage-report.js` requires
 * `../memory/cluster-bootstrap` / `../memory/wilson-interval` relatively (bin/ is outside the
 * `shared-memda` ladder), and the study harness's own rules leaf resolves them through a helper that
 * may be unavailable in this layout. A missing/invalid primitive is a typed refusal, never a silent
 * fallback to a different draw or interval.
 *
 * @param {{ mulberry32:Function, wilsonInterval:Function, wilsonZ:number }} deps
 * @returns {{ wilsonRate:Function, twoProportionDiff:Function, stratifiedDraw:Function, armSummary:Function }}
 */
function createInstrument({ mulberry32, wilsonInterval, wilsonZ } = {}) {
  if (typeof mulberry32 !== 'function') throw new TypeError('createInstrument: mulberry32 is required');
  if (typeof wilsonInterval !== 'function') throw new TypeError('createInstrument: wilsonInterval is required');
  if (!Number.isFinite(wilsonZ)) throw new TypeError('createInstrument: wilsonZ is required');
  return {
    wilsonRate: (hit, n) => wilsonRate(hit, n, wilsonInterval),
    twoProportionDiff: (hit1, n1, hit2, n2) => twoProportionDiff(hit1, n1, hit2, n2, wilsonZ),
    stratifiedDraw: (units, opts = {}) => stratifiedDraw(units, { ...opts, mulberry32 }),
    armSummary: (rows, arm) => armSummary(rows, arm, wilsonInterval),
  };
}

/** Group rows by one key function, preserving the sorted key order (deterministic output). */
function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

/** The judge verdict bucket of a row (`relevant` / `partial` / `irrelevant` / `unknown`). */
function verdictBucket(row) {
  const value = row && typeof row.verdict === 'string' ? row.verdict : '';
  return VERDICTS.includes(value) ? value : VERDICT_UNKNOWN;
}

// ── pure: the strata + floor ───────────────────────────────────────────────────

/**
 * The `summary_cut` stratum: a summary HARD-CUT at the 200-char write bound shows no terminal
 * punctuation. `true` when the text is at least 200 chars and ends in none of `. ! ? )`.
 *
 * @param {string} summary
 * @returns {boolean}
 */
function summaryCut(summary) {
  if (typeof summary !== 'string' || summary.length < 200) return false;
  return !/[.!?)]$/.test(summary);
}

/**
 * The `age_bucket` of one unit from the note row's own `first_seen` to the injection time.
 * `null` when the timestamp is missing/unparsable — the caller reports it as its own bucket.
 *
 * @param {string|number} firstSeen
 * @param {number} atMs
 * @returns {string|null}
 */
function ageBucketOf(firstSeen, atMs) {
  const created = Date.parse(String(firstSeen == null ? '' : firstSeen));
  if (!Number.isFinite(created) || !Number.isFinite(Number(atMs))) return null;
  const age = Number(atMs) - created;
  if (age < DAY_MS) return AGE_BUCKETS[0];
  if (age < 7 * DAY_MS) return AGE_BUCKETS[1];
  if (age < 30 * DAY_MS) return AGE_BUCKETS[2];
  return AGE_BUCKETS[3];
}

/** The UTC day (YYYY-MM-DD) of an epoch-ms instant. */
function utcDay(atMs) {
  return new Date(Number(atMs) || 0).toISOString().slice(0, 10);
}

/**
 * The floor verdict over a window's per-UTC-day arms and automatic recalls. Three rules, in order:
 *   (1) ALARM — a day with ZERO delivered units and ≥ `FLOOR_RECALLS` automatic `memda_memory_recall`
 *       calls (the "always declines" mode).
 *   (2) ALARM — `FLOOR_CONSECUTIVE_DAYS` consecutive qualifying days (treatment n ≥ `FLOOR_MIN_N`) each
 *       with treatment R-rate ≤ control R-rate (memory delivered but acted on no more than unseen notes).
 *   (3) `insufficient` — no day reached `FLOOR_MIN_N` delivered units. Otherwise `ok`.
 * `reason` names which rule fired; `null` on `ok`.
 *
 * @param {{ days:Array<{day:string,treatment:{n:number,r_rate:number|null},control:{n:number,r_rate:number|null}}>,
 *           recalls:Array<{day:string,calls:number}> }} input
 * @returns {{alarm:boolean, reason:string|null, status:'ok'|'alarm'|'insufficient'}}
 */
function floorStatus({ days = [], recalls = [] } = {}) {
  const list = Array.isArray(days) ? days : [];
  const recallByDay = new Map((Array.isArray(recalls) ? recalls : []).map((r) => [r.day, Number(r.calls) || 0]));
  for (const day of list) {
    if ((Number(day.treatment.n) || 0) === 0 && (recallByDay.get(day.day) || 0) >= FLOOR_RECALLS) {
      return { alarm: true, reason: `zero_delivered_with_recalls:${day.day}`, status: 'alarm' };
    }
  }
  let run = 0;
  let runStart = null;
  for (const day of list) {
    const t = day.treatment;
    const c = day.control;
    const qualifies = (Number(t.n) || 0) >= FLOOR_MIN_N
      && t.r_rate !== null && c.r_rate !== null && t.r_rate <= c.r_rate;
    if (qualifies) {
      if (run === 0) runStart = day.day;
      run += 1;
      if (run >= FLOOR_CONSECUTIVE_DAYS) {
        return { alarm: true, reason: `treatment_le_control_${FLOOR_CONSECUTIVE_DAYS}d:${runStart}..${day.day}`, status: 'alarm' };
      }
    } else {
      run = 0;
      runStart = null;
    }
  }
  if (!list.some((day) => (Number(day.treatment.n) || 0) >= FLOOR_MIN_N)) {
    return { alarm: false, reason: `no_day_reached_${FLOOR_MIN_N}_delivered`, status: 'insufficient' };
  }
  return { alarm: false, reason: null, status: 'ok' };
}

module.exports = {
  // constants
  SAMPLE_RATE, UPTAKE_SEED, DEFAULT_WINDOW_HOURS, MAX_UNITS,
  ARMS, ARM_TREATMENT, ARM_CONTROL, NOTE_KINDS, KIND_NATIVE, KIND_OTHER, MEMORY_FILE_EXTRACTION,
  VERDICTS, VERDICT_UNKNOWN, TURN_SOURCE_FULL, TURN_SOURCE_REPLY_ONLY, TURN_SOURCE_UNREADABLE,
  FLOOR_MIN_N, FLOOR_RECALLS, FLOOR_CONSECUTIVE_DAYS, AGE_BUCKETS, INDEX_VALUES, YES_NO, DAY_MS,
  // determinism
  hashSeed, shuffled,
  // arm/kind/stratum
  armOf, noteKind, stratumOf,
  // tokens + measurement
  distinctiveTokens, removeTokens, buildUnitTokens, uptakeCount, isMemoryPullCall, measureUnitUptake,
  // the draw
  sortUnits, stratifiedDraw,
  // rates + report
  wilsonRate, twoProportionDiff, round4, armSummary, verdictBucket, groupBy,
  // the one binding of the injected primitives
  createInstrument,
  // strata + floor
  summaryCut, ageBucketOf, utcDay, floorStatus,
};
