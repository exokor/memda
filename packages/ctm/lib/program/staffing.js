'use strict';

//
// Owner-set "staffing defaults": the model EVERY program-created session launches on. One CTM
// `settings` row (`staffing_defaults`, JSON v1) holds one entry per role × harness:
//
//   { v:1,
//     em: { 'claude-code': { model, effort, route? } },
//     tl: { 'claude-code': { model, effort }, 'codex-cli': { model, effort } },
//     placement: { prefer_not: [] },
//     set_by: [{ role, harness, said, at }] }
//
// A MISSING role/harness entry is "unset" — resolveStaffing throws `staffing_default_unset` with the
// healthy options for that harness, so the caller asks the owner once. There is deliberately NO
// fallback rung: never the CLI's saved default, never the EM's own model, never any session's current
// model. This is the mechanism that stops unintended spend on a model nobody chose.
//
// Pure core + injected deps (getSetting/setSetting/listModelOptions/now) so it unit-tests without a DB
// and without Memda. Production wiring lives in lib/api/programs.js.
//
// The ACCEPTANCE
// set is the whole enabled catalog, never the first `MAX_OPTIONS` rows. `MAX_OPTIONS` was a display
// budget that had leaked into validation (`listHealthyOptions` stopped at 8 and `setStaffing` matched
// against that truncated list), so a model the registry really serves, on many
// enabled routes, was refused with only the first 8 catalog rows to choose from. The split is now
// explicit: `listAllHealthyOptions` is the uncapped read, `listHealthyOptions` its capped VIEW for
// display, `setStaffing` resolves through the pure `resolvePick` tiers (wire id -> identity id ->
// normalized display/identity name) and refuses with a ranked, still-capped list that names where every
// option is listed.

const { isValidOverrideModel, isValidEffort } = require('../launch-model-override');
// The flag is read through the ONE truthiness parser (lib/env-flags.js), never a raw process.env
// read, and it is default ON in source ('0'/'false'/'no' restores today's rule).
const { boolFlag } = require('../env-flags');
// ONE home for the native-lead-model rule: the SAME predicate the lead-model switch refuses a
// routed native pick with (lib/lead-model-switch-runtime.js). The write door and the switch must agree.
const { isNativeLeadModel } = require('../native-lead-model');

const STAFFING_SETTING_KEY = 'staffing_defaults';
const SCHEMA_VERSION = 1;
const ROLES = Object.freeze(['em', 'tl']);
const HARNESSES = Object.freeze(['claude-code', 'codex-cli']);
const SET_BY_MAX = 50;
const MAX_OPTIONS = 8;
// The refusal names the uncapped discovery surface, so the owner can always see the whole set.
const ALL_OPTIONS_HINT = 'GET /api/programs/staffing?harness=<harness>&all=1 lists every option';
// Tier (c) normalization: lowercase and collapse runs of whitespace/underscores into '-'.
const PHRASE_COLLAPSE_RE = /[\s_]+/g;
// Ranking tokens: wire ids and display names split on the same separators.
const TOKEN_SPLIT_RE = /[-._/\s]+/;

// A typed program refusal. `code` is the machine-readable contract (the MCP/HTTP layers surface it
// verbatim); the extra fields are the structured payload the caller shows the owner.
// The class lives in a zero-require leaf (lib/program/program-error.js) and is re-exported below.
const { ProgramError } = require('./program-error');

function emptyStaffing() {
  return { v: SCHEMA_VERSION, em: {}, tl: {}, placement: { prefer_not: [] }, set_by: [] };
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Tolerant read: an absent/corrupt row is "nothing is set", never a crash. Only recognized roles and
// harnesses survive; every other key is dropped so a hand-edited row cannot smuggle a second meaning.
function normalizeStaffing(raw) {
  const out = emptyStaffing();
  if (!isPlainObject(raw)) return out;
  for (const role of ROLES) {
    const bucket = raw[role];
    if (!isPlainObject(bucket)) continue;
    for (const harness of HARNESSES) {
      const entry = bucket[harness];
      if (!isPlainObject(entry)) continue;
      const model = typeof entry.model === 'string' ? entry.model.trim() : '';
      if (!model || !isValidOverrideModel(model)) continue;
      const effort = isValidEffort(entry.effort) ? entry.effort : null;
      const route = typeof entry.route === 'string' && entry.route.trim() ? entry.route.trim() : null;
      out[role][harness] = route ? { model, effort, route } : { model, effort };
    }
  }
  if (isPlainObject(raw.placement) && Array.isArray(raw.placement.prefer_not)) {
    out.placement.prefer_not = raw.placement.prefer_not.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim());
  }
  if (Array.isArray(raw.set_by)) {
    out.set_by = raw.set_by.filter((row) => isPlainObject(row) && ROLES.includes(row.role) && HARNESSES.includes(row.harness))
      .slice(-SET_BY_MAX);
  }
  return out;
}

// The SECOND one-row settings read, in
// the same shape and with the same tolerance as `staffing_defaults` — a policy row written before a
// future widening stays valid and every unknown key is dropped, so a hand-edited row can never smuggle
// a second meaning. A missing/corrupt row is the CURRENT behaviour (fail closed), never a wider tier;
// an EXPLICIT key (including an empty list) is honoured exactly, so a row can only ever narrow.
const LANE_TIER_POLICY_KEY = 'lane_tier_policy';
const LANE_TIER_POLICY_FLAG = 'CTM_SA_LANE_TIER_POLICY_ROW';

// The lane-tier VOCABULARY —
// the class set and path lists of the rule (lib/program/lane-model.js#economyEligibility) read.
// The literals live HERE and lane-model.js requires them from this module, so there is exactly ONE
// copy: the rule and the `lane_tier_policy` defaults below can no longer drift apart (they did — a
// widening in the rule changed nothing on the WIRED path, because readLaneTierPolicy materializes
// this default row and the rule then honours it as an explicit one).
//
// Why not the other direction: lane-model.js already requires THIS module (resolveStaffing,
// ProgramError), so a require from here to there is a static cycle — lint/dependency-rules.json
// scores cycles over lib/** against a ceiling of 0 (lint/dependency-baseline.json).
//
// No vendor and no model id appears here — "economy" is a synonym for the owner's
// stored default delegate model, reached through its route.
const ECONOMY_LANE_CLASSES = Object.freeze(['fanout', 'mechanical', 'implementation']);
// The closed enum of work shapes that may positively claim an `implementation` lane — the
// narrower, older path (the class is admitted by default now). A row may NARROW this, including to [].
const WORK_SHAPES = Object.freeze(['split', 'rename', 'fixture', 'test-fix', 'lint-burndown', 'docs', 'resync', 'verify']);
// The built-in deny list and the tooling globs now
// live in the IMPORT-FREE LEAF lib/lane-review/protected-globs.js (moved verbatim — same values, same
// order, still frozen), and are RE-EXPORTED here so every existing importer keeps working and their
// meaning stays owned by this module. The extraction exists because a caller that only needs the globs
// (lib/landing/final-review-gate.js, tools/review-level-check.js) otherwise pulled this module's
// model-selection chain (`../launch-model-override` → the launch/model cluster) into its test-reach
// closure, which `tools/test-reach-lint.js` counted as new 25 %-hubs. See the leaf's header for the
// repo-relative `**/`-prefix rule and the pin.
const { DENY_PATHS, TOOLING_GLOBS } = require('../lane-review/protected-globs');

const LANE_TIER_POLICY_DEFAULTS = Object.freeze({
  v: 1,
  eligible_classes: ECONOMY_LANE_CLASSES,
  // `work_shape` is a NEW optional argument, so an ABSENT row still reproduces today's verdict
  // for every EXISTING lane (none carries one): the default is the whole closed enum
  // (WORK_SHAPES above), and a row can NARROW it, including to `[]`.
  work_shapes: WORK_SHAPES,
  deny_paths: DENY_PATHS,
  single_writer_lanes: Object.freeze([]),
  owner_data_paths: Object.freeze([]),
});

// A MISSING (or non-array) key is the default; an EXPLICIT array is honoured exactly, INCLUDING `[]`
// — a row that says "none" means none. The default is never used to widen a row back open.
function policyList(raw, key) {
  const value = raw && raw[key];
  if (!Array.isArray(value)) return LANE_TIER_POLICY_DEFAULTS[key].slice();
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
}

/** Tolerant read of the `lane_tier_policy` row: an absent/corrupt row is today's behaviour. */
function normalizeLaneTierPolicy(raw) {
  const row = isPlainObject(raw) ? raw : {};
  return {
    v: SCHEMA_VERSION,
    eligible_classes: policyList(row, 'eligible_classes'),
    work_shapes: policyList(row, 'work_shapes'),
    deny_paths: policyList(row, 'deny_paths'),
    single_writer_lanes: policyList(row, 'single_writer_lanes'),
    owner_data_paths: policyList(row, 'owner_data_paths'),
    set_by: Array.isArray(row.set_by) ? row.set_by.filter(isPlainObject).slice(-SET_BY_MAX) : [],
  };
}

let _laneTierPolicyWarned = false;

/**
 * Read the policy row, fail CLOSED to the defaults, and log ONCE. A settings read that
 * throws is not "unset" for the CALLER's refusal purposes — but here it must never fail a lane create,
 * so it is reported and the defaults answer.
 */
function readLaneTierPolicy(deps = {}) {
  // Default ON: off means the policy row is ignored and the rule is today's, exactly.
  if (!boolFlag(LANE_TIER_POLICY_FLAG, true)) return normalizeLaneTierPolicy(null);
  const getSetting = deps && deps.getSetting;
  if (typeof getSetting !== 'function') return normalizeLaneTierPolicy(null);
  try {
    const row = getSetting(LANE_TIER_POLICY_KEY, null);
    if (row === null || row === undefined) return normalizeLaneTierPolicy(null);
    if (!isPlainObject(row)) {
      if (!_laneTierPolicyWarned) {
        _laneTierPolicyWarned = true;
        console.error(`[program] ${LANE_TIER_POLICY_KEY} is not an object; using the default lane-tier policy`);
      }
      return normalizeLaneTierPolicy(null);
    }
    return normalizeLaneTierPolicy(row);
  } catch (error) {
    // REPORT: one bounded line, then today's behaviour -- a torn settings row must never widen the
    // tier and must never fail a lane create.
    if (!_laneTierPolicyWarned) {
      _laneTierPolicyWarned = true;
      console.error(`[program] ${LANE_TIER_POLICY_KEY} could not be read; using the default lane-tier policy:`, (error && error.message) || error);
    }
    return normalizeLaneTierPolicy(null);
  }
}

function readStaffing(deps = {}) {
  const getSetting = requireDep(deps, 'getSetting');
  let row = null;
  try {
    row = getSetting(STAFFING_SETTING_KEY, null);
  } catch (error) {
    // RETHROW (typed): an unreadable row is never "unset" -- that hid CTM_MAIN_DB_REQUEST_FORBIDDEN
    // and let setStaffing overwrite the other entries (the staffing readback doc).
    throw new ProgramError('staffing_unreadable', 'Staffing defaults could not be read', { cause: (error && (error.code || error.message)) || 'unknown' });
  }
  return normalizeStaffing(row);
}

function requireDep(deps, name) {
  const fn = deps && deps[name];
  if (typeof fn !== 'function') throw new TypeError(`program/staffing: deps.${name} is required`);
  return fn;
}

// One option is healthy unless the catalog says otherwise. An absent health field is the ordinary
// (healthy) case: the catalog only stamps a health marker on a degraded route.
function isHealthyOption(option) {
  if (!isPlainObject(option)) return false;
  if (option.health === undefined || option.health === null) return true;
  return option.health === 'healthy' || option.health === 'ok';
}

// An option carries the identity it came from. Both spellings are accepted because the catalog
// payload is snake_case while CTM's own option objects (and tests) are camelCase; an absent/blank
// value simply leaves the field off, so an option with no identity stays byte-identical to today's.
function optionField(option, snakeName, camelName) {
  const value = typeof option[snakeName] === 'string' ? option[snakeName] : option[camelName];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeOption(option) {
  const model = typeof option.model === 'string' ? option.model.trim() : (typeof option.model_id === 'string' ? option.model_id.trim() : '');
  if (!model || !isValidOverrideModel(model)) return null;
  const route = typeof option.route === 'string' && option.route.trim() ? option.route.trim() : null;
  const identityId = optionField(option, 'identity_id', 'identityId');
  const displayName = optionField(option, 'display_name', 'displayName');
  const out = { model, health: 'healthy' };
  if (route) out.route = route;
  if (identityId) out.identityId = identityId;
  if (displayName) out.displayName = displayName;
  return out;
}

/**
 * Every healthy, normalized, deduped option the catalog serves for `harness` — NO cap. This is
 * the acceptance set (a model at position 15 of 20 must be accepted). `listHealthyOptions` is its
 * display view; nothing else may narrow it.
 */
async function listAllHealthyOptions(harness, deps) {
  const listModelOptions = requireDep(deps, 'listModelOptions');
  let raw;
  try {
    raw = await listModelOptions(harness);
  } catch (error) {
    // REPORT: a catalog read failure yields no options. The unset refusal still fires (never a
    // fallback model); only the owner-facing option list is empty.
    void error;
    return [];
  }
  const source = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.options) ? raw.options : []);
  const seen = new Set();
  const out = [];
  for (const candidate of source) {
    if (!isHealthyOption(candidate)) continue;
    const option = normalizeOption(candidate);
    if (!option) continue;
    const key = `${option.model}\u0000${option.route || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(option);
  }
  return out;
}

// The capped view. Display only — `resolveStaffing`'s unset refusal renders it.
async function listHealthyOptions(harness, deps) {
  const options = await listAllHealthyOptions(harness, deps);
  return options.slice(0, MAX_OPTIONS);
}

// Tier (c): lowercase, and collapse runs of whitespace/underscores into a single '-'.
function normalizePhrase(value) {
  return String(value === null || value === undefined ? '' : value).trim().toLowerCase().replace(PHRASE_COLLAPSE_RE, '-');
}

// The identity's own last '/' segment — the canonical wire id an identity name implies
// (`provider/model-id` -> `model-id`).
function identitySegment(identityId) {
  const text = String(identityId || '');
  const at = text.lastIndexOf('/');
  return at === -1 ? text : text.slice(at + 1);
}

// --- The owner-words matcher -----------------------------------------------------------
//
// `setStaffing` writes a staffing default ONLY when the caller's own words name the option it
// resolved. The incident this exists for: asked to keep the model it had been assigned, an EM stored
// its OWN running model as the EM default — words that name no such model at all. Every name this
// matcher compares comes from the
// OPTION ROW itself (its wire id, its display name, its identity id); there is deliberately NO list of
// model names in this file.
//
// "Names" is:
//   (a) `normalizePhrase(said)` contains `normalizePhrase(option.model)` — the canonical wire id,
//       spoken (also the single-token case: a one-token display name matches ONLY through here); or
//   (b) per non-empty name in `[displayName, identitySegment(identityId)]`: with `T` the name's tokens
//       (split on /[\s\-_/]+/, lowercased), for `k` from `T.length` down to 2, the LAST `k` tokens of
//       `T` occur in `said`'s token list as a CONTIGUOUS window of length `k` with the same multiset —
//       any order ("use the fast model" names the option whose display name is
//       "Fast Model").
const OWNER_WORDS_SPLIT_RE = /[\s\-_/]+/;
// Token-edge punctuation: `(`, `)`, `,` and `.` are stripped from BOTH ends of a token, so
// "Opus 9.5 (Recommended)" yields [opus, 9.5, recommended]. An interior dot survives, so a decimal
// like `5.5` is kept whole (it is never at an edge).
const OWNER_WORDS_EDGE_RE = /^[(),.]+|[(),.]+$/g;

function ownerWordsTokens(value) {
  return String(value === null || value === undefined ? '' : value)
    .toLowerCase()
    .split(OWNER_WORDS_SPLIT_RE)
    .map((token) => token.replace(OWNER_WORDS_EDGE_RE, ''))
    .filter(Boolean);
}

function sameTokenMultiset(left, right) {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function containsTokenWindow(haystack, window) {
  if (!window.length) return false;
  for (let start = 0; start + window.length <= haystack.length; start += 1) {
    if (sameTokenMultiset(haystack.slice(start, start + window.length), window)) return true;
  }
  return false;
}

/**
 * PURE: does the owner's own `said` name `option`? Every name compared is the option
 * row's own (`model` / `displayName` / `identitySegment(identityId)`) — never a literal here.
 * An empty `said` names nothing.
 * @param {string} said the owner's own phrase
 * @param {object} option a resolved option row `{model, displayName?, identityId?}`
 * @returns {boolean}
 */
function ownerWordsName(said, option) {
  if (!option || typeof option.model !== 'string' || !option.model) return false;
  if (normalizePhrase(said).includes(normalizePhrase(option.model))) return true;
  const saidTokens = ownerWordsTokens(said);
  for (const name of [option.displayName, identitySegment(option.identityId)]) {
    const raw = typeof name === 'string' ? name.trim() : '';
    if (!raw) continue;
    const tokens = ownerWordsTokens(raw);
    for (let k = tokens.length; k >= 2; k -= 1) {
      if (containsTokenWindow(saidTokens, tokens.slice(tokens.length - k))) return true;
    }
  }
  return false;
}

// With no route given, a tier (b)/(c) hit prefers the option whose wire id IS the identity's last
// segment (the canonical, launchable id); otherwise the first match.
function pickCanonical(candidates, phrase) {
  const wanted = normalizePhrase(identitySegment(phrase));
  return candidates.find((option) => normalizePhrase(option.model) === wanted) || candidates[0];
}

/**
 * PURE: resolve an owner's pick against the FULL option list, first tier wins.
 *   (a) exact wire id (`option.model`), + route when one is given;
 *   (b) exact `identityId`;
 *   (c) normalized equality on `displayName` or the identity's last segment — only when exactly ONE
 *       identity matches; two identities sharing a normalized name are `{ ambiguous: [...] }`, never a
 *       guess. Similarity NEVER accepts; it only ranks the refusal.
 * With a route given, only that route's options count at every tier.
 * @returns {object|null|{ambiguous:object[]}} the matched option, or `null`, or `{ ambiguous }`.
 */
function resolvePick(options, { model, route } = {}) {
  const list = Array.isArray(options) ? options : [];
  const phrase = typeof model === 'string' ? model.trim() : '';
  const wanted = route === null || route === undefined ? null : (String(route).trim() || null);
  const scoped = wanted === null ? list : list.filter((option) => option.route === wanted);
  if (!phrase) return null;
  const exact = scoped.find((option) => option.model === phrase);
  if (exact) return exact;
  const byIdentity = scoped.filter((option) => option.identityId && option.identityId === phrase);
  if (byIdentity.length) return wanted === null ? pickCanonical(byIdentity, phrase) : byIdentity[0];
  const key = normalizePhrase(phrase);
  const normalized = scoped.filter((option) => (
    (option.displayName && normalizePhrase(option.displayName) === key)
    || (option.identityId && normalizePhrase(identitySegment(option.identityId)) === key)
  ));
  // One identity may own several routes; two DIFFERENT identities under one name are ambiguous.
  if (new Set(normalized.map((option) => option.identityId || option.model)).size > 1) return { ambiguous: normalized };
  if (!normalized.length) return null;
  return wanted === null ? pickCanonical(normalized, phrase) : normalized[0];
}

function sharedPrefixLength(left, right) {
  const a = String(left === null || left === undefined ? '' : left).toLowerCase();
  const b = String(right === null || right === undefined ? '' : right).toLowerCase();
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

function tokenSet(value) {
  return new Set(String(value === null || value === undefined ? '' : value).toLowerCase().split(TOKEN_SPLIT_RE).filter(Boolean));
}

// Longest common prefix on wire id AND display name, plus the count of shared tokens. Order
// stability (Array#sort is stable; the index tie-break makes it explicit) keeps ties in catalog order.
function similarityScore(option, query) {
  let score = sharedPrefixLength(option.model, query) + sharedPrefixLength(option.displayName, query);
  const wanted = tokenSet(query);
  const owned = tokenSet(`${option.model || ''} ${option.displayName || ''}`);
  for (const token of wanted) if (owned.has(token)) score += 1;
  return score;
}

/**
 * PURE: the refusal's option list, most similar to `query` first, in catalog order on ties.
 * @returns {object[]} at most `limit` options (default MAX_OPTIONS).
 */
function rankOptions(options, query, limit = MAX_OPTIONS) {
  const list = Array.isArray(options) ? options : [];
  const bounded = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : list.length;
  return list
    .map((option, index) => ({ option, index, score: similarityScore(option, query) }))
    .sort((left, right) => (right.score - left.score) || (left.index - right.index))
    .slice(0, bounded)
    .map((row) => row.option);
}

// The lead-model switch names a Claude lead `claude`; only that agent has a static native rule (Codex's
// native ids come from the CLI's own model/list, which this pure module cannot read — so a codex-cli
// harness is never native here, matching the switch, whose codex branch reads the live list instead).
function leadAgentOf(harness) {
  return harness === 'claude-code' ? 'claude' : harness;
}

/**
 * One rule, one home (lib/native-lead-model.js): a native Anthropic lead runs on the CLI's own
 * subscription, so a route for it is unreachable — the lead-model switch refuses the pair
 * (`native_model`, `lead_route_invalid`), the lane records the impossible target, the bounded retry
 * re-requests it until it gives up and the lead stays on the economy model. `setStaffing` used to keep
 * an explicit route verbatim, so the write door accepted the routed pair the switch always
 * refuses. Refuse it here instead — the owner's words NAMED the route, so we tell them to pin the model
 * without one rather than silently dropping it.
 * @throws {ProgramError} route_native_model — an explicit route on a native lead model
 */
function refuseRoutedNativeLead({ role, harness, model, route }) {
  if (route === null || route === undefined) return;
  if (!isNativeLeadModel(leadAgentOf(harness), model)) return;
  throw new ProgramError(
    'route_native_model',
    `Anthropic models run natively, so ${String(model)} cannot take route ${String(route)}; pin it without a route.`,
    { role, harness, model: String(model), route: String(route) },
  );
}

// A stored routed native entry is a settings row an older CTM wrote (before the write door refused it).
// It must not be handed to the switch as routed, or every escalation re-requests an impossible route.
// Resolved as native (route null) and warned ONCE per distinct stored pair, so an old row stops stranding
// lanes without flooding ctm.log on every escalation boundary.
const WARNED_ROUTED_NATIVE_LEAD = new Set();

function warnRoutedNativeLeadOnce(role, harness, model, route) {
  const key = `${role}/${harness}/${model}/${route}`;
  if (WARNED_ROUTED_NATIVE_LEAD.has(key)) return;
  WARNED_ROUTED_NATIVE_LEAD.add(key);
  console.warn(`[program-staffing] ignoring route ${route} for native lead model ${model} (${role}/${harness}); pin it without a route to stop this warning`);
}

/**
 * The TL/EM model for one harness. Never the CLI default and never the caller's model: an unset entry
 * is a typed refusal carrying the healthy options.
 *
 * A native model's stored route is DROPPED here (with a one-time warning): the switch can only launch a
 * native pick on the native rows, so an already-stored routed pair resolves as native (`route:null`) and
 * existing settings rows stop stranding lanes (one rule / one home).
 * @returns {Promise<{model:string, effort:string|null, route:string|null, source:'staffing'}>}
 */
async function resolveStaffing(role, harness, deps = {}) {
  if (!ROLES.includes(role)) throw new ProgramError('invalid_role', `Unknown staffing role: ${String(role)}`, { role, harness });
  if (!HARNESSES.includes(harness)) throw new ProgramError('invalid_harness', `Unknown staffing harness: ${String(harness)}`, { role, harness });
  const staffing = readStaffing(deps);
  const entry = staffing[role][harness];
  if (!entry || !entry.model) {
    const options = await listHealthyOptions(harness, deps);
    throw new ProgramError('staffing_default_unset', `No staffing default set for ${role}/${harness}`, { role, harness, options });
  }
  if (entry.route && isNativeLeadModel(leadAgentOf(harness), entry.model)) {
    warnRoutedNativeLeadOnce(role, harness, entry.model, entry.route);
    return { model: entry.model, effort: entry.effort || null, route: null, source: 'staffing' };
  }
  return { model: entry.model, effort: entry.effort || null, route: entry.route || null, source: 'staffing' };
}

function validateSetArgs({ role, harness, model, effort, route }) {
  if (!ROLES.includes(role)) throw new ProgramError('invalid_role', `Unknown staffing role: ${String(role)}`, { role, harness });
  if (!HARNESSES.includes(harness)) throw new ProgramError('invalid_harness', `Unknown staffing harness: ${String(harness)}`, { role, harness });
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (!trimmed) throw new ProgramError('invalid_model', 'model is required', { role, harness });
  // The model-id grammar stays the first check (lib/model-id-rule.js is unchanged) — but it guards what
  // can LAUNCH, and what launches is the resolved wire id, never the owner's phrase. So an owner phrase
  // is accepted when its normalized form is a legal id ("GPT 6.1 Sol" -> "gpt-6.1-sol"); every option
  // `normalizeOption` returns was already grammar-checked, so a resolved match is launch-safe by
  // construction. A phrase that is neither legal nor normalizes to a legal id is the same refusal as
  // before (tiers are the only acceptance; this never widens it).
  if (!isValidOverrideModel(trimmed) && !isValidOverrideModel(normalizePhrase(trimmed))) {
    throw new ProgramError('invalid_model', `Invalid model id: ${trimmed}`, { role, harness });
  }
  if (effort !== null && effort !== undefined && !isValidEffort(effort)) {
    throw new ProgramError('invalid_effort', `Invalid effort: ${String(effort)}`, { role, harness });
  }
  const routeTrimmed = route === null || route === undefined ? null : String(route).trim();
  return { model: trimmed, effort: effort || null, route: routeTrimmed || null };
}

/**
 * Resolve ONE owner-supplied model phrase (a registry wire id, an identity id, or a display name —
 * "registry model id or phrase") against the harness's FULL healthy catalog. This is the ONE resolver
 * `setStaffing` writes from and the per-lane STATED path launches from, so a phrase reaches the launch
 * resolved to the catalog's canonical `model` (+ `route`) instead of the owner's own words.
 *
 * The refusal is the SAME typed `invalid_model` `setStaffing` has always thrown — `{options, total,
 * hint}` (plus `ambiguous` when two identities share the name) — so every existing reader of that shape
 * (the HTTP door's `options` payload, the tests) is unchanged. `pick` may carry extra fields (e.g.
 * `role`) that ride the refusal verbatim, so a caller's own context stays on the error it raised.
 *
 * @param {string} harness one of HARNESSES
 * @param {{model:string, route?:string|null}} pick the owner's phrase and an optional explicit route
 * @param {object} deps `{ listModelOptions }` (the catalog seam)
 * @returns {Promise<object>} the picked option (`{model, health, route?, identityId?, displayName?}`)
 * @throws {ProgramError} invalid_model — the phrase matches no healthy option, or is ambiguous
 */
async function resolveModelOption(harness, { model, route = null, ...extra } = {}, deps = {}) {
  const phrase = typeof model === 'string' ? model.trim() : '';
  const wanted = route === null || route === undefined ? null : (String(route).trim() || null);
  const options = await listAllHealthyOptions(harness, deps);
  // The phrase is a human-facing label; what launches is the RESOLVED wire id. A pair the catalog
  // does not serve is the refusal below — a caller's phrase is never passed through to a launch unresolved.
  const picked = resolvePick(options, { model: phrase, route: wanted });
  if (picked && !picked.ambiguous) return picked;
  const refusal = {
    harness, model: phrase, route: wanted, ...extra,
    options: rankOptions(options, phrase), total: options.length, hint: ALL_OPTIONS_HINT,
  };
  if (picked && picked.ambiguous) refusal.ambiguous = picked.ambiguous;
  throw new ProgramError(
    'invalid_model',
    picked ? `Model ${phrase} is ambiguous for ${harness}` : `Model ${phrase} is not a healthy option for ${harness}`,
    refusal,
  );
}

/**
 * Owner mutation: write one role × harness entry, validating the model against the FULL catalog FIRST so
 * an unknown id never reaches settings. Appends the owner's own phrase to `set_by` (last 50 kept).
 * @returns {Promise<{staffing:object, entry:object}>}
 */
async function setStaffing({ role, harness, model, effort = null, route = null, said = '' }, deps = {}) {
  const setSetting = requireDep(deps, 'setSetting');
  const now = typeof deps.now === 'function' ? deps.now : (() => new Date());
  const { model: modelId, effort: effortValue, route: routeValue } = validateSetArgs({ role, harness, model, effort, route });
  // (one rule, one home — lib/native-lead-model.js): a native Anthropic lead is never routed, so an
  // explicit route for one must never reach settings (the switch would refuse the pair forever). Checked
  // on the owner's OWN phrase FIRST, before the catalog read, so a native pick with a route is refused
  // with its own code even when the routed pair is not in the catalog.
  refuseRoutedNativeLead({ role, harness, model: modelId, route: routeValue });
  // One resolver (resolveModelOption): the owner's phrase in, the catalog's canonical wire id out.
  const picked = await resolveModelOption(harness, { model: modelId, route: routeValue, role }, deps);
  // …and again on the RESOLVED wire id, so a display-name phrase ("Claude Opus 5.5") that resolves to a
  // native Claude row is refused too — the phrase that slipped the first check is the row the switch refuses.
  refuseRoutedNativeLead({ role, harness, model: picked.model, route: routeValue });
  // The stored pair must be launchable. An explicit route is kept verbatim; a tier (b)/(c) match
  // stores the route it resolved to; a tier (a) wire id with no route keeps today's no-route entry.
  // The owner named NO route and the resolved pick is a native lead model — store route null, never
  // the catalog's route (a routed native row strands the lane; the owner's words named no route, so this
  // overrides nothing). The same predicate, so the write and read paths cannot disagree.
  const storedRoute = routeValue !== null
    ? routeValue
    : (picked.model === modelId || isNativeLeadModel(leadAgentOf(harness), picked.model) ? null : (picked.route || null));
  const staffing = readStaffing(deps);
  // The stored model must be one the owner's OWN WORDS name — never the caller's own or any
  // observed model. Checked after the resolve AND after the read, so every existing refusal keeps its
  // order and an unreadable row still surfaces as `staffing_unreadable` (the staffing readback
  // doc — a read failure must never be masked). Nothing is written on a refusal.
  // Every name compared is the option row's own (anti-goal: no model-name list in code).
  if (!ownerWordsName(said, picked)) {
    throw new ProgramError('model_not_in_owner_words', `The owner's words do not name ${picked.model}.`, {
      role, harness, model: picked.model, said: String(said === null || said === undefined ? '' : said),
    });
  }
  staffing[role][harness] = storedRoute
    ? { model: picked.model, effort: effortValue, route: storedRoute }
    : { model: picked.model, effort: effortValue };
  staffing.set_by = [...staffing.set_by, { role, harness, said: String(said || ''), at: toIso(now()) }].slice(-SET_BY_MAX);
  await setSetting(STAFFING_SETTING_KEY, staffing);
  return { staffing, entry: staffing[role][harness] };
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

module.exports = {
  STAFFING_SETTING_KEY, SCHEMA_VERSION, ROLES, HARNESSES, SET_BY_MAX, MAX_OPTIONS, ALL_OPTIONS_HINT,
  ProgramError, emptyStaffing, normalizeStaffing, readStaffing, resolveStaffing, setStaffing, resolveModelOption,
  LANE_TIER_POLICY_KEY, LANE_TIER_POLICY_FLAG, LANE_TIER_POLICY_DEFAULTS, normalizeLaneTierPolicy, readLaneTierPolicy,
  ECONOMY_LANE_CLASSES, WORK_SHAPES, DENY_PATHS, TOOLING_GLOBS,
  listHealthyOptions, listAllHealthyOptions, resolvePick, rankOptions, isHealthyOption, normalizeOption,
  ownerWordsName,
};
