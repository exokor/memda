'use strict';

// The learned, VERIFIED style profile, served by the pack only when the eval says it helps.
//
// NO HAND-WRITTEN STYLE KNOWLEDGE. Nothing here encodes a style rule, a phrase list or a
// detector. A statement is PROPOSED by an LLM from this user's OWN pairs (fold A) and kept only when
// the SAME user's OTHER pairs (fold B, disjoint from fold A by construction) support it. The two
// prompt strings below are the only fixed text in this file, and neither of them says anything about
// how a person writes.
//
// PROSE (arXiv 2505.23815): a preference description inferred from the user's own examples
// and VERIFIED against held-out examples adds to in-context examples; an unverified or hand-written
// description does not. That is why the verifying fold is disjoint from the proposing fold, and why
// a statement with too little support is dropped rather than kept.
//
// A PROFILE IS OPTIONAL AND EARNED. The whole profile is written only when `writing-eval`
// (memory/writing-eval.js runEval) shows pairs+profile beating pairs ALONE on this user.
// That decision moved to the VOICE axis: the blind pairwise judge must call the profile
// `better` AND keep at least as much content (`numbers_kept`), with the judge's own verdict read
// through the ONE acceptance rule -- no threshold is written here. Where the judge has no standing
// on a register (invalid / incomplete / no comparison reported) the gate falls back to the chrF rule
// (`gate:'pass'`: the lower 95% bound of the profile−pairs chrF delta is > 0), and `eval.basis` says
// which rule decided. A profile that fails the gate is not stored at all -- the store is left exactly
// as it was.
//
// Storage (no new table): one `memories` row per register, latest wins --
//   source='memda-writing', memory_type='writing_profile', content=<the statements as "- " lines>,
//   metadata={ register, statements:[{text, support}], eval:{delta_chrf, ci95, n, basis},
//              built_with:{model, task:'writing-profile'}, revoked_at:null, created_at }
// through the SAME `writeMemoryRow` door the pair store and the scorer use (voice-rows.js). A
// revoked row is simply never served again (`writing-pack.js` reads at most one live row).

const crypto = require('node:crypto');

const brain = require('../brain');
// The ONE `memories` write door, shared with the pair store and the scorer so `memda-writing` rows
// never grow a second writer.
const { writeMemoryRow } = require('./voice-rows');
// THE single acceptance rule lives in the leaf module memory/accept-support.js, so this file and
// memory/writing-eval.js (which requires THIS file at its own eval-gate call site) can both read it
// without closing a require cycle. It is required here and re-exported unchanged, so every existing
// caller — including the hygiene test — keeps importing it from this module.
const { WILSON_Z, MIN_DISCORDANT, wilsonLower, acceptSupport } = require('./accept-support');

const PROFILE_SOURCE = 'memda-writing';
const PROFILE_TYPE = 'writing_profile';
const PAIR_TYPE = 'writing_pair';
// The register vocabulary. Repeated here (not required from writing-pairs.js) because
// writing-pairs.js requires THIS file for the weekly profile step -- one direction only.
const REGISTERS = Object.freeze(['message', 'document']);

// Below either floor the profile is not learned at all (`too_few_pairs`) and no LLM call
// is made. A proposing fold, an independent verifying fold and an eval-gate held-out set all have to
// be there before a profile can honestly be earned.
const MIN_TRAIN_PAIRS = 60;
const MIN_HELDOUT_PAIRS = 20;
// The two sample bounds. Proposing sees at most this many fold-A pairs, verifying at most
// this many fold-B pairs.
const PROPOSE_PAIRS = 40;
const VERIFY_PAIRS = 40;
// "List up to 10 ... statements".
const MAX_STATEMENTS = 10;
// The judge is
// shown ONE sentence at a time, in shuffled batches, and answers yes or no. `JUDGE_BATCH` is the
// measured batch size (arm s20). A pair supports the statement when its original gets
// yes and its neutral no, opposes in the reverse case, and is a tie otherwise; `discordant` is
// supports + opposes and acceptance is a test against chance.
const JUDGE_BATCH = 20;      // sentences per judge call (measured: same control result as 10, about half the calls)
// `MIN_DISCORDANT`, `WILSON_Z` and the rule itself now live in memory/accept-support.js (required
// at the head of this file, re-exported below). Nothing about support-vs-threshold is decided here.
const CONFIRM_PASSES = 3;    // The passes a stored rule needs before its state may change
const JUDGE_QUESTION = 'For each numbered sentence, does the statement describe that sentence? '
  + 'Answer with a JSON array of "yes" or "no", one answer per sentence, in order.';
// One reply is a JSON array of <=10 short strings (propose) or <=20 `yes`/`no` words (judge), so 2048
// tokens is the honest ceiling for either.
const MAX_REPLY_TOKENS = 2048;
// The eval gate's own shape. There is no fixed `n` any more — `runEval` scores
// every item of the split and reports `available`, so the gate no longer clamps the run to a literal
// 50. There is no second `k` either — the gate omits `k` and `runEval` applies the
// pack's own `PACK_K`, so this file can never disagree with the pack about how many pairs are shown.
// The weekly job: a live profile older than this is re-learned -- the pairs it was built
// from have moved on. Younger than this, the weekly run leaves it alone.
const PROFILE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SUPPORT_DECIMALS = 4;

// Verbatim: the proposing instruction. It asks for statements about a DIFFERENCE between two
// of the user's own sentences -- it never names a style, a word or a rule.
const PROPOSE_PROMPT = 'Each item shows a NEUTRAL sentence and how this person actually wrote it (ORIGINAL). '
  + 'List up to 10 short, concrete statements describing how this person\'s ORIGINAL differs from the NEUTRAL '
  + 'version. Each statement must be checkable on a single sentence. Return ONLY a JSON array of strings.';

const WHITESPACE_RUN_RE = /\s+/g;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function normalizeRegister(register) {
  const value = String(register ?? '').trim().toLowerCase();
  if (!REGISTERS.includes(value)) {
    throw new TypeError(`writing-profile: register must be one of ${REGISTERS.join('|')} (got ${JSON.stringify(register)})`);
  }
  return value;
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the caller reports `too_few_pairs`, never a throw.
    return null;
  }
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a legacy/unparsable metadata blob is not a profile row; it is skipped, never guessed
    return null;
  }
}

/** Collapse whitespace so one sentence or statement can never break the prompt's line grammar. */
function oneLine(text) {
  return String(text == null ? '' : text).replace(WHITESPACE_RUN_RE, ' ').trim();
}

function round(value, digits = SUPPORT_DECIMALS) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

// --- the deterministic folds -------------------------------------------------------

/**
 * The deterministic fold split -- the parity of sha256 hex characters 8..16 of
 * the ORIGINAL. Fold A proposes, fold B verifies, and the two are disjoint BY CONSTRUCTION: every pair
 * lands in exactly one fold, so a statement can never be proposed and verified on the same pair. The
 * characters are disjoint from the 0..8 slice `writing-pairs.js` `splitOf` reads modulo 4, so the
 * train / held-out split no longer lopsides the folds.
 */
function foldOf(original) {
  return (parseInt(sha256Hex(original).slice(8, 16), 16) % 2) === 0 ? 'a' : 'b';
}

/** One fold in a fixed (hash) order, so a rerun proposes from and verifies on the same sample. */
function orderByHash(pairs) {
  return [...pairs].sort((left, right) => {
    const a = sha256Hex(left.original);
    const b = sha256Hex(right.original);
    if (a !== b) return a < b ? -1 : 1;
    return left.original < right.original ? -1 : (left.original > right.original ? 1 : 0);
  });
}

/**
 * The two folds of a train set: `{a, b}`, disjoint and together the whole input.
 * @param {Array<{original:string}>} pairs
 */
function partitionFolds(pairs) {
  const a = [];
  const b = [];
  for (const pair of pairs) (foldOf(pair.original) === 'a' ? a : b).push(pair);
  return { a: orderByHash(a), b: orderByHash(b) };
}

// --- the pair store, read for the profile ---------------------------------------------------------

/**
 * The live rows of one register, split by the split rule: `content` is the ORIGINAL and
 * `metadata.neutral` its neutral paraphrase. A revoked row is retired; a row without a usable
 * neutral is skipped (it could not be shown to the model as a pair at all).
 */
function loadPairs(db, register) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).all(PROFILE_SOURCE, PAIR_TYPE, register);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no pairs to learn from
    return { train: [], heldout: [] };
  }
  const train = [];
  const heldout = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) continue;
    const original = String(row.content ?? '').trim();
    const neutral = typeof meta.neutral === 'string' ? meta.neutral.trim() : '';
    if (!original || !neutral) continue;
    if (meta.split === 'train') train.push({ id: String(row.id), original, neutral });
    else if (meta.split === 'heldout') heldout.push({ id: String(row.id), original, neutral });
  }
  return { train, heldout };
}

// --- the prompts ----------------------------------------------------------------------------------

/** One proposing call: the fixed instruction plus the numbered fold-A pairs. */
function proposeMessages(pairs) {
  const items = pairs.map((pair, index) => (
    `${index + 1}.\nNEUTRAL: ${oneLine(pair.neutral)}\nORIGINAL: ${oneLine(pair.original)}`
  ));
  return [{ role: 'user', content: `${PROPOSE_PROMPT}\n\n${items.join('\n')}` }];
}

/** mulberry32 -- the same small seeded PRNG the other voice modules use (deterministic, no deps). */
function mulberry32(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates: the sentence order of one pass, driven by a seeded `random`. */
function shuffleInPlace(items, random) {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const held = items[index];
    items[index] = items[swap];
    items[swap] = held;
  }
  return items;
}

/** A seed from the statement's own text, so a pass's order never depends on where the proposer listed it. */
function statementKeySeed(statement) {
  return parseInt(sha256Hex(oneLine(statement).toLowerCase()).slice(0, 8), 16);
}

/**
 * One judging call: the statement, then the batch's sentences numbered one per line. A sentence's side
 * (original / neutral) is never named, and the two sides of a pair are never shown together.
 */
function judgeMessages(statement, sentences) {
  const items = sentences.map((sentence, index) => `${index + 1}. ${oneLine(sentence)}`);
  const content = `Statement: ${oneLine(statement)}\n${JUDGE_QUESTION}\n\n${items.join('\n')}`;
  return [{ role: 'user', content }];
}

// --- replies --------------------------------------------------------------------------------------

/** The reply as a string array, or null when it is not one (fences tolerated, nothing else guessed). */
function parseStringArray(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    let parsed;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue; // expected: not JSON on this attempt; the next (bracket-sliced) form may be
    }
    if (!Array.isArray(parsed)) continue;
    if (!parsed.every((item) => typeof item === 'string')) continue;
    return parsed.map((item) => item.trim());
  }
  return null;
}

/** One reply as the per-sentence verdicts (`true` = yes), or null when it is not a reply of that shape. */
function parseJudgeAnswers(reply, expected) {
  const parsed = parseStringArray(reply);
  if (!parsed || parsed.length !== expected) return null;
  const out = [];
  for (const entry of parsed) {
    const value = String(entry).trim().toLowerCase();
    if (value !== 'yes' && value !== 'no') return null;
    out.push(value === 'yes');
  }
  return out;
}

/**
 * Judge one statement on up to VERIFY_PAIRS pairs, one sentence at a time. The 2N
 * sentences are shuffled with a seed from the statement's own text, cut into JUDGE_BATCH-sized
 * batches, and each batch is one call retried once on a throw or an unusable reply. A batch that
 * fails twice makes the whole judgment `incomplete` -- never a verdict.
 *
 * @returns {Promise<{ok:boolean, reason:string|null, incomplete:boolean, supports:number, opposes:number,
 *   both_yes:number, both_no:number, discordant:number, support:number, wilson_low:number, pairs:number,
 *   decided:number, calls:number}>} `decided` is the name existing callers read (it equals `discordant`).
 */
async function judgeStatement({ statement, pairs, complete = null, seed } = {}) {
  const text = oneLine(statement);
  const sample = (Array.isArray(pairs) ? pairs : []).slice(0, VERIFY_PAIRS);
  const zero = {
    ok: false, reason: 'discordant_below_min', incomplete: false, supports: 0, opposes: 0,
    both_yes: 0, both_no: 0, discordant: 0, support: 0, wilson_low: 0, pairs: sample.length,
    decided: 0, calls: 0,
  };
  if (!text || !sample.length) return zero;

  const random = mulberry32(seed === undefined || seed === null ? statementKeySeed(text) : seed);
  const items = [];
  for (let index = 0; index < sample.length; index += 1) {
    items.push({ pair: index, side: 'original', text: oneLine(sample[index].original) });
    items.push({ pair: index, side: 'neutral', text: oneLine(sample[index].neutral) });
  }
  shuffleInPlace(items, random);

  const seam = typeof complete === 'function' ? complete : defaultComplete({});
  const yes = {
    original: new Array(sample.length).fill(false),
    neutral: new Array(sample.length).fill(false),
  };
  let calls = 0;
  for (let start = 0; start < items.length; start += JUDGE_BATCH) {
    const batch = items.slice(start, start + JUDGE_BATCH);
    const messages = judgeMessages(text, batch.map((item) => item.text));
    let answers = null;
    for (let attempt = 0; attempt < 2 && answers === null; attempt += 1) {
      calls += 1;
      answers = parseJudgeAnswers(await safeComplete(seam, messages), batch.length);
    }
    if (answers === null) {
      return { ...zero, reason: 'judge_incomplete', incomplete: true, pairs: sample.length, calls };
    }
    for (let index = 0; index < batch.length; index += 1) {
      yes[batch[index].side][batch[index].pair] = answers[index];
    }
  }

  let supports = 0;
  let opposes = 0;
  let bothYes = 0;
  let bothNo = 0;
  for (let index = 0; index < sample.length; index += 1) {
    const original = yes.original[index];
    const neutral = yes.neutral[index];
    if (original && !neutral) supports += 1;
    else if (!original && neutral) opposes += 1;
    else if (original && neutral) bothYes += 1;
    else bothNo += 1;
  }
  const discordant = supports + opposes;
  // The rule hands back the bound it read, so this file computes wilsonLower exactly once.
  const { ok, reason, wilson_low } = acceptSupport({ supports, discordant });
  return {
    ok,
    reason,
    incomplete: false,
    supports,
    opposes,
    both_yes: bothYes,
    both_no: bothNo,
    discordant,
    support: discordant ? round(supports / discordant) : 0,
    wilson_low,
    pairs: sample.length,
    decided: discordant,
    calls,
  };
}

// --- the LLM seam ---------------------------------------------------------------------------------

/**
 * Production `complete`: `completeForRole` for the registered `writing-profile` task (mapped to the
 * `background` role in llm/model-roles.js -- no model id is ever named here, per
 * tools/lint-model-roles.js). The resolved model is recorded on the seam so a stored row can name
 * the model the profile was built with.
 */
function defaultComplete({ brainDb } = {}) {
  const seam = async (messages, { maxTokens } = {}) => {
    const { completeForRole } = require('../llm/model-roles');
    const result = await completeForRole({
      // The role resolver reads a brain MODULE, never this file's raw sqlite handle.
      brain,
      task: 'writing-profile',
      messages,
      maxTokens,
    });
    seam.model = typeof result?.model === 'string' && result.model ? result.model : null;
    return result?.content || '';
  };
  seam.model = null;
  return seam;
}

/**
 * ONE
 * judging pass on a sample of held-out pairs — the same pass `learnProfile` makes per statement,
 * exposed so the writing-rules job re-verifies a stored wording rule without copying the prompt.
 *
 * @param {{statement:string, pairs:object[], complete?:Function, seed?:number}} args a default `seed`
 *   is the statement's own text (`statementKeySeed`).
 * @returns {Promise<object>} `judgeStatement`'s result.
 */
async function verifyStatementAgainst({ statement, pairs, complete = null, seed } = {}) {
  const args = { statement, pairs, complete: typeof complete === 'function' ? complete : defaultComplete({}) };
  if (seed !== undefined) args.seed = seed;
  return judgeStatement(args);
}

/** One completion; a transport failure answers null so the caller drops what it carried. */
async function safeComplete(complete, messages) {
  try {
    return await complete(messages, { maxTokens: MAX_REPLY_TOKENS });
  } catch {
    // REPORT: a transport failure is not a statement -- the caller reports `llm_error` and stores
    // nothing rather than keeping a statement no model proposed.
    return null;
  }
}

// --- learn (the weekly job) -----------------------------------------------------------------------

/**
 * The ONE profile gate predicate, moved here VERBATIM from `learnProfile` so both
 * callers read the same rule (the profile row and the rules serve gate). The VOICE axis
 * decides when the blind judge has standing (valid judge AND a profile-vs-pairs comparison): the
 * predicate is then `verdict === 'better'` AND at least as many numbers kept. Otherwise it falls back
 * to the chrF rule exactly as before (`gate === 'pass'`). `basis` records which rule decided.
 *
 * @param {object|null} verdict a `memory/writing-eval.js#runEval` verdict
 * @returns {{pass:boolean, basis:'judge'|'chrf'}}
 */
function profileGatePasses(verdict) {
  // A judge that is the SAME model as the rewriter (or that named no model at all) has
  // no standing to gate — the verdict says so in its own `voice_gates` flag, so this predicate reads
  // ONE decision instead of re-deriving model identity from the axis. The voice axis is still
  // reported; it just cannot decide `pass` unless `voice_gates` is exactly true.
  const gating = Boolean(verdict && verdict.voice_gates === true);
  const voice = gating && verdict.axes && verdict.axes.voice ? verdict.axes.voice : null;
  const judgeUsable = Boolean(voice && voice.judge === 'valid' && voice.profile_vs_pairs);
  const pass = judgeUsable
    ? voice.profile_vs_pairs.verdict === 'better'
      && verdict.conditions.profile.numbers_kept >= verdict.conditions.pairs.numbers_kept
    : verdict && verdict.gate === 'pass';
  return { pass, basis: judgeUsable ? 'judge' : 'chrf' };
}

/**
 * Learn (or not) the profile of one register: propose from fold A, verify each statement on fold B,
 * then serve the kept statements only past the eval gate.
 *
 * @param {{register:'message'|'document', complete?:Function, judgeComplete?:Function,
 *   brainDb?:object, seed?:number, nowIso?:string}} args `judgeComplete` is the voice judge's
 *   LLM seam, passed straight to runEval (omitted -> runEval's own `completeForRole` default; tests
 *   always inject a stub, so no test reaches a provider).
 * @returns {Promise<{ok:boolean, code?:string, register?:string, statements?:Array<{text:string,
 *   support:number}>, eval?:{delta_chrf:number, ci95:number[], gate:string, basis:'judge'|'chrf'},
 *   stored?:boolean, id?:string|null}>}
 */
async function learnProfile({ register, complete, judgeComplete, brainDb, seed = 1, nowIso } = {}) {
  const reg = normalizeRegister(register);
  const db = brainDb || openDb();
  const pairs = db ? loadPairs(db, reg) : { train: [], heldout: [] };
  // The floors are checked BEFORE any seam is built, so a thin store costs no LLM call.
  if (pairs.train.length < MIN_TRAIN_PAIRS || pairs.heldout.length < MIN_HELDOUT_PAIRS) {
    return { ok: false, code: 'too_few_pairs' };
  }

  const folds = partitionFolds(pairs.train);
  const propose = folds.a.slice(0, PROPOSE_PAIRS);
  const verify = folds.b.slice(0, VERIFY_PAIRS);
  if (!propose.length || !verify.length) return { ok: false, code: 'too_few_pairs' };

  const seam = typeof complete === 'function' ? complete : defaultComplete({ brainDb: db });

  const proposed = parseStringArray(await safeComplete(seam, proposeMessages(propose)));
  if (!proposed) return { ok: false, code: 'llm_error' };

  const statements = [];
  for (let index = 0; index < proposed.length && statements.length < MAX_STATEMENTS; index += 1) {
    const text = oneLine(proposed[index]);
    if (!text) continue;
    // The ONE judge and the ONE acceptance rule; a statement that does not pass on fold B
    // is dropped, and a statement no verify could reach is never assumed to hold.
    const result = await judgeStatement({ statement: text, pairs: verify, complete: seam });
    if (!result.ok) continue;
    statements.push({ text, support: result.support });
  }
  if (!statements.length) return { ok: false, code: 'no_statements' };

  // The whole profile is served only if it beats the pairs alone on this user's held-out pairs.
  // LAZY: the harness (memory/writing-eval.js) is only needed once a profile reaches the gate.
  const { runEval } = require('./writing-eval');
  const verdict = await runEval({
    register: reg,
    seed,
    profile: profileText(statements),
    complete: seam,
    // The blind pairwise voice judge rides on every run and reads the
    // ONE acceptance rule from memory/accept-support.js for itself. `judgeComplete` is its LLM seam
    // (omitted -> runEval's own `completeForRole` default, task 'writing-eval-judge'). Reported on
    // `axes.voice`; this is what made the gate below read it.
    judgeComplete,
    brainDb: db,
  });
  const delta = verdict && verdict.delta_profile_vs_pairs ? verdict.delta_profile_vs_pairs : null;
  const measured = {
    delta_chrf: delta ? delta.mean : 0,
    ci95: delta ? delta.ci95 : [0, 0],
    gate: verdict && typeof verdict.gate === 'string' ? verdict.gate : 'fail',
  };

  // The predicate is the ONE `profileGatePasses` (shared with the rules
  // serve gate). The gate reads the VOICE axis: the profile is served only when the blind judge says
  // it beats the pairs alone AND it keeps at least as much content (numbers_kept). The judge's own
  // verdict already went through the ONE acceptance rule (memory/writing-eval-judge.js), so there is
  // no threshold here. When the judge has no standing on this register -- invalid, incomplete, or no
  // comparison reported -- the gate falls back to the chrF rule exactly as before. `basis` records
  // which rule decided, so the row says which axis the profile was earned on.
  const { pass, basis } = profileGatePasses(verdict);
  measured.basis = basis;

  if (!pass) {
    return { ok: true, register: reg, statements, eval: measured, stored: false };
  }

  const createdAt = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();
  const stored = await storeProfile({
    db,
    register: reg,
    statements,
    eval: { delta_chrf: measured.delta_chrf, ci95: measured.ci95, n: verdict.n, basis: measured.basis },
    model: seam.model,
    createdAt,
  });
  return { ok: true, register: reg, statements, eval: measured, stored: true, id: stored.id };
}

/** The stored `content` -- the statements as `- ` lines. */
function profileText(statements) {
  return statements.map((statement) => `- ${statement.text}`).join('\n');
}

/** Deterministic row id: one profile row per register, on every machine. */
function profileSourceId(register) {
  return `writing-profile:${register}`;
}

/** Latest wins: the older row of the same register is replaced, never accumulated. */
function replaceProfileRow(db, register) {
  db.prepare(
    `DELETE FROM memories
      WHERE source = ? AND memory_type = ?
        AND json_extract(metadata, '$.register') = ?`,
  ).run(PROFILE_SOURCE, PROFILE_TYPE, register);
}

async function storeProfile({ db, register, statements, eval: measured, model, createdAt }) {
  replaceProfileRow(db, register);
  return writeMemoryRow({
    source: PROFILE_SOURCE,
    direction: 'outbound',
    memory_type: PROFILE_TYPE,
    content: profileText(statements),
    timestamp: createdAt,
    source_id: profileSourceId(register),
    metadata: JSON.stringify({
      register,
      statements,
      eval: measured,
      built_with: { model: model ?? null, task: 'writing-profile' },
      revoked_at: null,
      created_at: createdAt,
    }),
  });
}

// --- the pack's read path (the "profile" storage) -------------------------------------------------

/** The stored statements as `{text, support}`, dropping anything that is not a statement. */
function normalizeStatements(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const text = oneLine(entry.text);
    if (!text) continue;
    const support = Number(entry.support);
    out.push({ text, support: Number.isFinite(support) ? support : 0 });
  }
  return out;
}

/**
 * The latest LIVE profile row of one register, or null. One cheap read: no LLM call, no write, so
 * the hot path (`buildVoicePack`) can call it per request.
 */
function liveProfile({ register, brainDb } = {}) {
  const reg = normalizeRegister(register);
  const db = brainDb || openDb();
  if (!db || typeof db.prepare !== 'function') return null;
  let row;
  try {
    row = db.prepare(
      `SELECT id, content, metadata, timestamp FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.revoked_at') IS NULL
        ORDER BY timestamp DESC, rowid DESC LIMIT 1`,
    ).get(PROFILE_SOURCE, PROFILE_TYPE, reg);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no profile row
    return null;
  }
  if (!row) return null;
  const meta = parseMetadata(row.metadata) || {};
  return {
    id: String(row.id),
    register: reg,
    statements: normalizeStatements(meta.statements),
    created_at: typeof meta.created_at === 'string' ? meta.created_at : (row.timestamp ?? null),
    model: meta.built_with && typeof meta.built_with.model === 'string' ? meta.built_with.model : null,
  };
}

/**
 * The weekly job: is this register's profile due for (re)learning? True when no live row
 * exists, when the row's `created_at` is older than `PROFILE_MAX_AGE_MS`, or when that stamp cannot
 * be read -- a profile we cannot date is one we cannot claim still describes the store.
 */
function profileDue({ register, brainDb, nowMs } = {}) {
  const live = liveProfile({ register, brainDb });
  if (!live) return true;
  const stamp = Date.parse(String(live.created_at ?? ''));
  if (!Number.isFinite(stamp)) return true;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return (now - stamp) > PROFILE_MAX_AGE_MS;
}

/**
 * The `profile` key the PACK carries (`{statements, id}`), or null. A profile that was
 * never earned, was revoked or holds no statement contributes no key at all.
 */
function packProfile({ register, brainDb } = {}) {
  const live = liveProfile({ register, brainDb });
  if (!live || !live.statements.length) return null;
  return { statements: live.statements, id: live.id };
}

// The heading the learned profile renders under, AFTER the pairs block.
const PROFILE_HEADING = '### Learned profile (verified on your own text)';

/**
 * One rendered profile block: the heading plus as many statements as `room` characters allow, each
 * with the support verification measured for it. Whole statements only, and '' when not even
 * the heading fits -- the caller renders the pairs first, so the profile is what a tight budget
 * takes back.
 */
function renderProfile(profile, room) {
  const statements = profile && Array.isArray(profile.statements)
    ? profile.statements.filter((statement) => statement && statement.text)
    : [];
  const shown = [];
  for (const statement of statements) {
    const support = Number(statement.support);
    const line = `- ${statement.text} (support ${(Number.isFinite(support) ? support : 0).toFixed(2)})`;
    const block = [PROFILE_HEADING, ...shown, line].join('\n');
    if (block.length > room) break;
    shown.push(line);
  }
  return shown.length ? [PROFILE_HEADING, ...shown].join('\n') : '';
}

module.exports = {
  PROFILE_SOURCE,
  PROFILE_TYPE,
  REGISTERS,
  PROFILE_HEADING,
  packProfile,
  renderProfile,
  PROPOSE_PROMPT,
  JUDGE_BATCH,
  MIN_DISCORDANT,
  WILSON_Z,
  CONFIRM_PASSES,
  JUDGE_QUESTION,
  MIN_TRAIN_PAIRS,
  MIN_HELDOUT_PAIRS,
  PROPOSE_PAIRS,
  VERIFY_PAIRS,
  MAX_STATEMENTS,
  MAX_REPLY_TOKENS,
  PROFILE_MAX_AGE_MS,
  foldOf,
  partitionFolds,
  profileSourceId,
  profileText,
  parseStringArray,
  proposeMessages,
  mulberry32,
  statementKeySeed,
  judgeMessages,
  judgeStatement,
  wilsonLower,
  acceptSupport,
  profileGatePasses,
  loadPairs,
  liveProfile,
  profileDue,
  learnProfile,
  oneLine,
  verifyStatementAgainst,
  defaultComplete, // exported like writing-rules'/voice-feedback's own, so a test can
  // prove the seam hands completeForRole the brain MODULE, never the caller's raw sqlite handle.
};
