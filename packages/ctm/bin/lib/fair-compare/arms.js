'use strict';

// The arm definitions, the seeded run order, the symbolic->concrete model resolution and the purity
// gate. NO model id is ever a literal here: every id comes from `runConfig.models` (the run's own
// `run.json`), keyed by the symbolic roles `strong`/`economy` — see interfaces.md and lint rule.
//
// The arms are SYMBOLIC: OO/OL/DD are full runs, DL is DD continued,
// never a fourth independent run. `RUN_ORDER_ARMS` is therefore exactly the three runnable arms.

/** The four arms. Frozen so no caller can mutate the catalogue. */
const ARMS = Object.freeze({
  OO: Object.freeze({ lead: 'strong', worker: 'strong', review: null }),
  OL: Object.freeze({ lead: 'strong', worker: 'economy', review: null }),
  DD: Object.freeze({ lead: 'economy', worker: 'economy', review: null }),
  DL: Object.freeze({
    nestedIn: 'DD',
    // The nested-in-DD review: a strong-model final reviewer, at most 3 rounds, no lead switch.
    review: Object.freeze({ model: 'strong', maxRounds: 3, takeover: false }),
  }),
});

/** The arms the runner permutes and runs. DL is produced by DD's run, not permuted. */
const RUN_ORDER_ARMS = Object.freeze(['OO', 'OL', 'DD']);

/**
 * Every arm id the catalogue knows, in catalogue order (OO, OL, DD, DL). This is the DEFAULT run
 * subset (`--arms` absent): the four catalogue flavours. `RUN_ORDER_ARMS` is the LANE order
 * — DL is DD continued, so it never appears there; `ARM_IDS` is the REPORTED/output subset.
 */
const ARM_IDS = Object.freeze(Object.keys(ARMS));

/**
 * The lane an arm is produced by: DL is DD continued, so a request for DL is served by running
 * the DD lane. Every other arm is its own lane.
 *
 * @param {string} arm
 * @returns {string} the arm whose lane produces `arm`
 */
function laneArmOf(arm) {
  return arm === 'DL' ? 'DD' : arm;
}

/**
 * Validate and canonicalize a requested arm subset. The caller may pass an array, a comma list,
 * or nothing:
 *   * `undefined`/`null`  -> the full catalogue (`ARM_IDS`), the unchanged default;
 *   * `''` / `[]` / ','   -> refused (`empty_arms`) — an EXPLICIT empty subset is never the default;
 *   * an unknown id       -> refused (`unknown_arm:<id>`);
 *   * duplicates collapse, and the result is returned in catalogue order so two spellings of the same
 *     set (`DL,OO` and `OO,DL`) yield the same normalized list.
 *
 * Refusal happens BEFORE any lane, process or model: a bad subset is a caller error, never a silent
 * fallback to "all arms" (the runner sets the arms, the CLI never guesses).
 *
 * @param {string[]|string|undefined|null} arms
 * @returns {string[]} the requested ids, de-duplicated, in catalogue order
 * @throws {Error} `code: 'empty_arms'` or `code: 'unknown_arm'` (the message carries the bad id)
 */
function normalizeArms(arms) {
  if (arms === undefined || arms === null) return [...ARM_IDS];
  const raw = Array.isArray(arms) ? arms : String(arms).split(',');
  const ids = raw.map((value) => String(value).trim()).filter(Boolean);
  if (!ids.length) {
    const err = new Error('empty_arms: --arms was given but named no arm');
    err.code = 'empty_arms';
    throw err;
  }
  const seen = new Set();
  for (const id of ids) {
    if (!Object.prototype.hasOwnProperty.call(ARMS, id)) {
      const err = new Error(`unknown_arm: ${id} (known: ${ARM_IDS.join(', ')})`);
      err.code = 'unknown_arm';
      err.arm = id;
      throw err;
    }
    seen.add(id);
  }
  return ARM_IDS.filter((id) => seen.has(id));
}

/**
 * The records that count toward a run's spend: exactly ONE per LANE.
 *
 * DL is DD continued: the DD record is the DL lane's FIRST-DRAFT window, so a task that ran the
 * DL/DD lane carries BOTH a DD row and a DL row whose `costUsd` already includes the first draft
 * (the DL read is cumulative from lane start). Summing every record therefore counts the first draft
 * twice. Within a lane the DL record — the WHOLE lane — supersedes the nested DD row, whichever is
 * seen first; OO/OL are each their own lane and each count once.
 *
 * Records are `{taskId, arm, ...}` (a RunRecord or the lighter `{taskId, arm, costUsd}` shape); a
 * record missing `arm` is kept as its own lane (never silently dropped).
 *
 * @param {Array<{taskId?:string, arm?:string}>} records
 * @returns {object[]} one record per (taskId, lane), in first-seen order
 */
function laneSpendRecords(records) {
  const byLane = new Map();
  const order = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec) continue;
    const arm = rec.arm === undefined || rec.arm === null ? '' : String(rec.arm);
    const lane = laneArmOf(arm);
    const key = `${rec.taskId === undefined || rec.taskId === null ? '' : String(rec.taskId)}\u0000${lane}`;
    const current = byLane.get(key);
    if (!current) { byLane.set(key, rec); order.push(key); continue; }
    // The whole-lane record is the one whose arm differs from the lane name (DL under the DD lane);
    // it supersedes the nested first-draft row.
    if (current.arm === lane && arm !== lane) byLane.set(key, rec);
  }
  return order.map((key) => byLane.get(key));
}

/**
 * Coerce a run's records to a money total, counting each LANE once (`laneSpendRecords`). The record's
 * cost may be a `{usd}` Cost object (the runner's shape) or a bare number.
 *
 * @param {Array<object>} records
 * @returns {number}
 */
function spendOfRecords(records) {
  let total = 0;
  for (const rec of laneSpendRecords(records)) {
    const cost = rec.costUsd;
    const usd = cost && typeof cost === 'object' ? Number(cost.usd) : Number(cost);
    total += Number.isFinite(usd) ? usd : 0;
  }
  return total;
}

/**
 * The LANE subset that serves a requested subset: DL is folded onto its DD lane, so `['DL']` runs
 * exactly one lane (DD, which yields the DD row AND the DL row) and `['OO','OL','DD','DL']` runs the
 * three permuted lanes `RUN_ORDER_ARMS` (the unchanged default).
 *
 * @param {string[]} arms a normalized subset (`normalizeArms`)
 * @returns {string[]} the distinct lane arms, in the order first seen
 */
function laneArmsFor(arms) {
  const out = [];
  for (const arm of Array.isArray(arms) ? arms : []) {
    const lane = laneArmOf(arm);
    if (!out.includes(lane)) out.push(lane);
  }
  return out;
}

/**
 * The default TL staffing line for a comparison run — passed as the staffing `said` so every arm
 * starts from the same instruction. Constant (not a per-run flag): the text NAMES the four flavours,
 * so it is the same string for every arm and every task. A caller may override it (run-em passes the
 * resolved strong-model line); this is the fallback.
 */
const TL_STAFFING_SAID = 'Staff this comparison with four flavours: opus only, opus led, Deepseek led. Deepseek only.';

/**
 * The DL run's SEGMENT labels (the takeover model): the deepseek first draft, the post-review fix
 * rounds, and — when a takeover happened — the continuation under the strong lead. Each segment is its
 * own report row with its own cost window and its own observed models.
 */
const DL_SEGMENTS = Object.freeze({
  FIRST_DRAFT: 'deepseek_first_draft',
  POST_REVIEW: 'post_review',
  POST_TAKEOVER: 'post_takeover',
});

/** 32-bit FNV-1a over a string's UTF-8 bytes -> unsigned 32-bit int. Stable, dependency-free. */
function fnv1a32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The seeded PRNG the whole harness shares: a 32-bit state, deterministic per seed. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Resolve an arm's symbolic roles to concrete {model, route} from the run's own config (the
 * runner sets the models, never the lane). DL is DD continued, so it resolves exactly as DD does; its
 * review model is exposed separately by `reviewModelOf`.
 *
 * @param {string} arm one of ARMS
 * @param {{models:{strong:{model:string,route?:string}, economy:{model:string,route?:string}}}} runConfig
 * @returns {{lead:{model:string,route:string|undefined}, worker:{model:string,route:string|undefined}}}
 */
function resolveArmModels(arm, runConfig) {
  const def = ARMS[arm];
  if (!def) throw new Error(`unknown_arm:${arm}`);
  const models = (runConfig && runConfig.models) || {};
  const pick = (role) => {
    const entry = models[role];
    if (!entry || !entry.model) throw new Error(`run_config_missing_model:${role}`);
    return { model: entry.model, route: entry.route };
  };
  if (arm === 'DL') {
    // The DL lead/worker run IS the DD run (same models). Only the nested review differs.
    const dd = resolveArmModels('DD', runConfig);
    return { lead: dd.lead, worker: dd.worker };
  }
  return {
    lead: pick(def.lead),
    worker: pick(def.worker),
  };
}

/**
 * The concrete model the arm's in-arm review (if any) delegates to. DL's reviewer is the strong
 * model; every other arm has no in-arm review.
 *
 * @param {string} arm
 * @param {object} runConfig
 * @returns {{model:string,route:string|undefined}|null}
 */
function reviewModelOf(arm, runConfig) {
  const def = ARMS[arm];
  if (!def || !def.review) return null;
  const entry = (runConfig && runConfig.models && runConfig.models[def.review.model]) || null;
  if (!entry || !entry.model) throw new Error(`run_config_missing_model:${def.review.model}`);
  return { model: entry.model, route: entry.route };
}

/**
 * The seeded arm order for one task: a Fisher-Yates shuffle of the arms, deterministic per
 * (taskId, seed). The PRNG is mulberry32 seeded with `seed ^ fnv1a32(taskId)` so different tasks
 * with the same seed get different orders.
 *
 * @param {string} taskId
 * @param {number} seed
 * @param {string[]} [arms] the arms to permute (defaults to RUN_ORDER_ARMS)
 * @returns {string[]} a new array, never the frozen constant
 */
function permuteArms(taskId, seed, arms) {
  const list = [...((Array.isArray(arms) && arms.length) ? arms : RUN_ORDER_ARMS)];
  const rng = mulberry32(((Number(seed) >>> 0) ^ fnv1a32(taskId)) >>> 0);
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = list[i];
    list[i] = list[j];
    list[j] = tmp;
  }
  return list;
}

/**
 * Every distinct model id a cost's role lists carry, with the role it appeared under.
 *
 * `takeover` is a FOURTH role, beside lead / workers / reviewers — `cost.js` moves the
 * fresh-takeover worker's rows and the legacy mid-conversation lead switch out of `lead` and into it, so
 * an inventory that stopped at the first three would silently drop the take-over's model from the arm's
 * purity picture. Rows for a role no arm rule names are simply not matched by `checkArmPurity`'s
 * `expect()` calls, so listing it here is additive (no arm's verdict changes).
 */
function roleModels(cost) {
  const models = (cost && cost.models) || {};
  const out = [];
  for (const role of ['lead', 'workers', 'reviewers', 'takeover']) {
    const ids = Array.isArray(models[role]) ? models[role] : (models[role] ? [models[role]] : []);
    for (const id of ids) out.push({ role, model: String(id) });
  }
  return out;
}

/**
 * The arm-purity gate: does this arm's recorded cost contain only the models its definition allows?
 * Model ids come from `runConfig.models`, never literals.
 *
 *   OO — lead and workers are ONLY the strong model;
 *   OL — lead ONLY strong, workers ONLY economy;
 *   DD — lead and workers ONLY economy, and NO strong-model row anywhere (before H1);
 *   DL — reviewers ONLY strong (the nested review; the lead/worker run is DD's), per SEGMENT:
 *        `deepseek_first_draft` (economy lead+workers, no strong row), `post_review` (economy
 *        lead+workers, strong reviewer), `post_takeover` (strong lead allowed, economy/strong workers,
 *        strong reviewer).
 *
 * @param {string} arm
 * @param {{models?:object, byModel?:object}} cost
 * @param {object} runConfig
 * @param {{segment?:string}} [opts] for DL, which segment the cost covers: `post_takeover`
 *   permits the strong model on the LEAD (the take-over) and on workers; `post_review` (or no
 *   segment) is economy-lead + strong-reviewer; `deepseek_first_draft` forbids any strong row.
 * @returns {{pure:boolean, violations:string[]}}
 */
function checkArmPurity(arm, cost, runConfig, opts = {}) {
  const def = ARMS[arm];
  if (!def) return { pure: false, violations: [`unknown_arm:${arm}`] };
  const strong = (runConfig && runConfig.models && runConfig.models.strong && runConfig.models.strong.model) || null;
  const economy = (runConfig && runConfig.models && runConfig.models.economy && runConfig.models.economy.model) || null;
  const violations = [];
  const rows = roleModels(cost);

  const expect = (role, allowed, label) => {
    for (const row of rows) {
      if (row.role !== role) continue;
      if (!allowed.includes(row.model)) {
        violations.push(`${arm} ${label} used ${row.model}, expected ${allowed.join(' or ') || '(none)'}`);
      }
    }
  };

  if (arm === 'OO') {
    expect('lead', [strong].filter(Boolean), 'lead');
    expect('workers', [strong].filter(Boolean), 'worker');
  } else if (arm === 'OL') {
    expect('lead', [strong].filter(Boolean), 'lead');
    expect('workers', [economy].filter(Boolean), 'worker');
  } else if (arm === 'DD') {
    expect('lead', [economy].filter(Boolean), 'lead');
    expect('workers', [economy].filter(Boolean), 'worker');
    // No strong-model usage row anywhere in the DD run's pre-H1 cost.
    const byModel = (cost && cost.byModel) || {};
    if (strong && Object.prototype.hasOwnProperty.call(byModel, strong)) {
      violations.push(`${arm} has a strong-model (${strong}) usage row before H1`);
    }
  } else if (arm === 'DL') {
    // The DL run IS the DD lead continued. Each SEGMENT has its own rule (the runner records the
    // per-segment purity):
    //   deepseek_first_draft — the deepseek lead + its workers, economy only, NO strong row at all;
    //   post_review         — lead + workers economy, the final reviewer strong only;
    //   post_takeover       — the strong LEAD is allowed (that is the takeover), workers economy or
    //                         strong, the reviewer strong.
    // With no segment a caller keeps the pre-takeover rule (economy lead).
    const segment = opts.segment;
    if (segment === DL_SEGMENTS.POST_TAKEOVER) {
      expect('lead', [strong, economy].filter(Boolean), 'lead');
      expect('workers', [strong, economy].filter(Boolean), 'worker');
      expect('reviewers', [strong].filter(Boolean), 'reviewer');
    } else if (segment === DL_SEGMENTS.FIRST_DRAFT) {
      expect('lead', [economy].filter(Boolean), 'lead');
      expect('workers', [economy].filter(Boolean), 'worker');
      expect('reviewers', [], 'reviewer');
      // No strong-model usage row anywhere in the deepseek first draft.
      const byModel = (cost && cost.byModel) || {};
      if (strong && Object.prototype.hasOwnProperty.call(byModel, strong)) {
        violations.push(`${arm} has a strong-model (${strong}) usage row in the first draft`);
      }
    } else { // POST_REVIEW, or no segment given
      expect('lead', [economy].filter(Boolean), 'lead');
      expect('workers', [economy].filter(Boolean), 'worker');
      expect('reviewers', [strong].filter(Boolean), 'reviewer');
    }
  }
  return { pure: violations.length === 0, violations };
}

module.exports = {
  ARMS,
  ARM_IDS,
  RUN_ORDER_ARMS,
  TL_STAFFING_SAID,
  DL_SEGMENTS,
  resolveArmModels,
  reviewModelOf,
  permuteArms,
  roleModels,
  checkArmPurity,
  mulberry32,
  fnv1a32,
  normalizeArms,
  laneArmOf,
  laneArmsFor,
  laneSpendRecords,
  spendOfRecords,
};
