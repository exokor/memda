'use strict';

// WHICH MODEL a lane runs, and the rules that decide it.
//
// "economy" is a SYNONYM for "the owner's stored DEFAULT DELEGATE MODEL for this
// lane's harness, reached through its route" — never a vendor. This file names no vendor and no model
// id: the pick lives in the delegate mirror (lib/storage/delegate-pref-mirror-store.js), so changing
// the owner's delegate pick changes the tier with no code change here. Every user-visible string says
// "delegate default", never a vendor.
//
// The other tier is the TL STAFFING DEFAULT for the chosen harness (lib/program/staffing.js). A
// missing entry is the typed `staffing_default_unset` refusal with the healthy options — there is no
// fallback rung, and this module adds none.
//
// `auto` — the omitted default — ALWAYS resolves to the TL staffing
// default; it never lands a lane on economy. The economy (delegate-default) tier is reached ONLY by an
// EM's EXPLICIT `model_tier:'economy'` on an eligible class (`economyEligibility` Q1..Q5). When the
// `auto` path's own computation would have chosen economy, this module keeps the TL default and records
// the declined reason on `auto_economy_declined`.
//
// Qualification is a FIVE-signal rule and every signal is RETURNED, so a refusal can
// never again be a bare string that hides which check failed (`signal` + `refusals` — the evidence):
//   Q1 shape      `design`/`risky` are DEFAULT-ONLY (`lane_class_default_only`), refused FIRST, even
//                 when a policy row lists them (`DEFAULT_ONLY_CLASSES`); every other class is in the
//                 policy's eligible classes (default fanout|mechanical|implementation), or is an
//                 `implementation` carrying a `work_shape` from the closed enum (the old, narrower
//                 path — kept, and no longer the only way an `implementation` lane qualifies);
//   Q2 no protected surface — a charter protected_paths glob OR the built-in deny list;
//   Q3 no forbid ruling (one generic matcher; the vendor-named legacy matcher is kept, deprecated);
//   Q4 reachable  the harness's delegate default is non-empty, not native, and its route is healthy —
//                 with its OWN reason per state (unset / native / unhealthy), never one catch-all;
//   Q5 not a single-writer or owner-data lane (charter single_writer_lanes[], explicit owner-data
//                 paths). This is the signal that keeps a relabelled integrator lane off the tier.
//
// Every lane stores `model_choice {model, route, tier, source:'rule'|'em_override'|'escalation'|'adopted',
// reason, signal, refusals, delegate_default}` — the fixed shape escalation writes
// into. The fourth source: `adoptedModelChoice` below is the ADOPT path's writer, so an
// adopted lane (which CTM never chose a model for) still carries the same evidence as a created one.
//
// I/O only through the injected staffing deps (getSetting / listModelOptions) and the injected
// `routeHealth` dep, exactly like resolveStaffing itself, so this file unit-tests with no DB, no
// catalog and no network.

// `ECONOMY_LANE_CLASSES` / `WORK_SHAPES` / `DENY_PATHS` are OWNED by ./staffing (the
// module the WIRED path reads its `lane_tier_policy` defaults from) and imported here, so the rule
// below and the materialized default row can no longer drift apart. The reverse require would be a
// static cycle (this module already requires ./staffing) and lint/dependency-rules.json scores cycles
// over lib/** against a ceiling of 0.
const { resolveStaffing, ProgramError, ECONOMY_LANE_CLASSES, WORK_SHAPES, DENY_PATHS, TOOLING_GLOBS } = require('./staffing');
// The repo's existing git-style pathspec matcher (lib/landing/train.js#globToRegExp): `**` crosses
// directory boundaries, `*`/`?` do not. One matcher, so a charter glob means the same thing here as
// it does for the landing train's `paths` globs.
const { globToRegExp } = require('../landing/train');
// The seven-step decision, its exploration hash and its rule
// matching live in ./lane-model-rules, so this file stays under its size cap. That module requires
// nothing back from this one (no cycle).
const {
  selectLaneModel, fetchLaneRoutingRules, laneModelRulesEnabled, laneExploreEnabled, RULES_UNAVAILABLE_REASON,
} = require('./lane-model-rules');
// The cell-calibration RULE READER lives with the pure policy module, so
// the rules-aware path can fill a policy input's calibration from the list it just fetched (the create
// site could only pre-fill it when the door fetched the rules itself). No cycle: lead-policy.js requires
// nothing back from ./program.
const { cellCalibration } = require('../lane-policy/lead-policy');

// Q1: the three lane classes economy
// is allowed for by DEFAULT. The rule (paraphrased here — it forbids naming a
// vendor or a model id in this file): a TL lane runs EITHER the owner's stored default delegate model
// reached through its route, OR the owner's default model for the harness, and the router must say
// when each applies. So the classes that are largely worker-class work are admitted, and the classes
// that are the judgment everything else follows (`design`) or owner data, migrations, security and
// landing/gate infrastructure (`risky`) are not — see DEFAULT_ONLY_CLASSES below. The effective set
// comes from the `lane_tier_policy` settings row; the fail-closed default is
// `ECONOMY_LANE_CLASSES`, OWNED by ./staffing and re-exported from this module for back-compat.
// Q1: the classes that are DEFAULT-ONLY — never on the economy tier, even when a policy
// row lists them in `eligible_classes`. `design` lanes produce the judgment everything else follows;
// `risky` lanes are owner data, migrations, security/auth and landing/gate infrastructure. Refused
// FIRST and with their OWN reason, so a widened row can never quietly move them (`lane_class_not_eligible`
// stays the reason for any OTHER class outside the effective set).
const DEFAULT_ONLY_CLASSES = Object.freeze(['design', 'risky']);
// Q1 (the narrower, older path): `implementation` carrying a positively-claimed work shape. Kept
// working, and no longer the only way an `implementation` lane is admitted — the class is in the
// default set above — but it still admits the class through a closed claim when a row removes it from
// `eligible_classes`.
const WORK_SHAPE_CLASS = 'implementation';
// `WORK_SHAPES` (the closed enum below) is OWNED by ./staffing and imported at the top of this
// file: the enum is the default `work_shapes` of the `lane_tier_policy` row, and the ONE copy lives
// where that row is materialized. The closed enum is the set of ALLOWED values (lane-create refuses
// anything else). The policy row's `work_shapes` list is the subset that WIDENS Q1, and its default is
// this whole enum: `work_shape` is a NEW, optional argument, so a missing/torn row still reproduces
// today's verdict for every EXISTING lane. A row may narrow the list
// including to `[]` ("no shape admits it").
// Q2: the built-in deny list, on top of the charter's own protected_paths — `DENY_PATHS` is OWNED
// by ./staffing and imported at the top of this file. The risky part of these lanes was
// never the class, it was landing/gate/release ownership and secrets.
// Q3: ONE generic matcher, so the wording can change in one place. No vendor is named.
const FORBIDDEN_RULING_RE = /\bno\s+(economy|delegate(\s+model)?|cheap(\s+tier)?|downgrade)\b/i;
// The vendor-named matcher this repo shipped first, kept ONLY so rulings already filed keep working
// (the one deprecated place a vendor string may appear). Never used for new wording.
const LEGACY_FORBIDDEN_RE = /\bno\s+deepseek\b/i;
const DEFAULT_REASON = 'tl_staffing_default';
const ECONOMY_REASON = 'lane_class_economy_eligible';
// `auto` (the omitted default) NEVER resolves to economy. The delegate
// (economy) tier is for an EM's EXPLICIT `model_tier:'economy'` on an eligible class; a lane whose class
// gate alone would have sent it to the delegate records WHY it declined, on this field.
const AUTO_ECONOMY_DECLINED_FIELD = 'auto_economy_declined';
// For a RECIPE cell on
// PROBATION, superseding the earlier "auto never resolves to economy" rule — the auto path KEEPS
// the policy's economy lead (the delegate model) plus one strong final review. The kept policy's `reasons`
// records this token (and NOT `auto_never_economy`, because nothing was declined).
const OWNER_PROBATION_REASON = 'owner_probation';
// Q1 / the refusal a DEFAULT-ONLY class always answers, whatever the policy row says.
const DEFAULT_ONLY_REASON = 'lane_class_default_only';
// Q4's three states, split apart so "no delegate row / deps not wired" can never again
// masquerade as "the owner picked a native model".
const ROUTE_UNSET_REASON = 'economy_default_unset';
// A WRITING lane that declares NO `scope_paths` is refused Q2 with this reason
// instead of passing. `protectedPathHit` returns null for an empty list (unchanged — it stays pure), so
// before this every lane with no scope recorded `signal.q2:true` and ran economy (the landing-queue program's lanes
// did exactly this). `work_shape:'verify'` is the one declared
// exemption; `adoptedModelChoice` opts out through `scopePathsRequired:false` because an adopted
// session's scope IS its brief, not a path list.
const SCOPE_PATHS_REQUIRED_REASON = 'scope_paths_required';
const ROUTE_NATIVE_REASON = 'economy_route_native';
const ROUTE_UNHEALTHY_REASON = 'economy_route_unhealthy';
// The ADOPTED creation path's own source and reason. An adopted lane is not on a tier
// CTM chose — it is on the model its session was already running — so its reason says exactly that
// and the eligibility verdict it WOULD have got rides beside it in `signal`/`refusals`.
const ADOPTED_SOURCE = 'adopted';
const ADOPTED_REASON = 'adopted_session';
// The typed refusal for an adopted lane whose session's model could not be read at all (another
// machine's session, no `agent_sessions` row, no lead-route row). Never guessed, never a vendor.
const MODEL_UNKNOWN_REFUSAL = 'model_unknown';

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A route as the tier comparison reads it: a non-empty trimmed id, or `null` for "native"/absent.
 * The "reached through its route" is exactly this distinction — a native pick has no route, so a
 * session running that model natively can never be mistaken for one running it through a route.
 */
function normalizeRoute(value) {
  const route = text(value);
  return !route || route.toLowerCase() === 'native' ? null : route;
}

/**
 * Does ANY scope path match ANY protected-path glob? A path that matches no glob is not protected.
 * Comparison is on the path as written and on its `/`-normalized form, so a Windows-style scope path
 * still matches a POSIX charter glob.
 * @param {string[]} scopePaths
 * @param {string[]} protectedPaths
 * @returns {string|null} the first matching glob, or null
 */
function protectedPathHit(scopePaths, protectedPaths) {
  const scopes = (Array.isArray(scopePaths) ? scopePaths : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  const globs = (Array.isArray(protectedPaths) ? protectedPaths : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  if (!scopes.length || !globs.length) return null;
  for (const glob of globs) {
    const re = globToRegExp(glob);
    for (const scope of scopes) {
      if (re.test(scope) || re.test(scope.replace(/\\/g, '/'))) return glob;
    }
  }
  return null;
}

/** The `\\`→`/`, `//`→`/`, `./`-stripped spelling of ONE scope path; '' for a non-string or blank. */
function scopePathText(value) {
  if (typeof value !== 'string') return '';
  let p = value.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

/** Absolute in the POSIX (`/x`) or Windows-drive (`C:/x`) sense — read after `\\`→`/` normalisation. */
function isAbsoluteScopePath(p) {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

/**
 * Normalise declared scope paths ONCE, where they ENTER — so the deny
 * globs, the owner-data matcher and the rule all read the same spelling and a caller cannot dodge a
 * protected glob with a leading `./`, a `\`, a doubled `/`, or an absolute `<repoRoot>/…` prefix.
 *
 * PURE and TOTAL — it never refuses, and it never resolves a path. A path OUTSIDE `repoRoot`, or one
 * carrying a `..` segment, is kept as written (a non-economy lane is unaffected by this change, and the
 * deny globs still see it). The rule (`economyEligibility`) reads only what it is given and does not
 * normalise again.
 *
 * Rules, in order: drop non-strings and empty strings; trim; `\` → `/`; collapse `//`; strip a leading
 * `./`; an absolute path under `repoRoot` loses the `repoRoot/` prefix (`repoRoot` itself normalised the
 * same way, its trailing slash ignored); de-dupe, keeping first-seen order.
 *
 * @param {unknown} paths the caller's declared scope (any shape; a non-array yields [])
 * @param {string} [repoRoot] the lane's effective root, absolute (its own trailing slash ignored)
 * @returns {string[]} the normalised, de-duped, first-seen-ordered scope paths
 */
function normalizeScopePaths(paths, repoRoot) {
  let root = scopePathText(repoRoot);
  if (root.length > 1 && root.endsWith('/')) root = root.slice(0, -1);
  const out = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    let p = scopePathText(raw);
    if (!p) continue;
    // Only an absolute path UNDER the root loses the prefix; `p === root` and everything else are kept.
    if (root && p !== root && isAbsoluteScopePath(p) && p.startsWith(`${root}/`)) p = p.slice(root.length + 1);
    if (!p || out.includes(p)) continue;
    out.push(p);
  }
  return out;
}

/**
 * Q3's "no active ruling forbids it": the ruling text matches the GENERIC matcher, or the
 * deprecated vendor-named one (so the rulings already filed keep working). Kept as ONE exported
 * function so the matcher can change without touching the recommendation.
 * @param {Array<{textVerbatim?:string, text_verbatim?:string}>} rulings
 * @returns {string|null} the forbidding ruling text, or null
 */
function rulingForbidsEconomy(rulings) {
  for (const ruling of Array.isArray(rulings) ? rulings : []) {
    const text = ruling && (ruling.textVerbatim !== undefined ? ruling.textVerbatim : ruling.text_verbatim);
    if (typeof text !== 'string') continue;
    if (FORBIDDEN_RULING_RE.test(text) || LEGACY_FORBIDDEN_RE.test(text)) return text;
  }
  return null;
}

/** Is a route healthy? An absent dep, `true`, or a `{healthy:true}`/`{ok:true}` row is healthy; an
 *  explicit `false` / `{healthy:false}` / `{ok:false}` is not (the catalog only marks a sick route). */
function routeIsHealthy(routeHealth, route) {
  if (typeof routeHealth !== 'function') return true;
  let verdict;
  try {
    verdict = routeHealth(route);
  } catch {
    // expected: a catalog read that throws is "no evidence of health", which fails CLOSED (economy
    // unavailable) rather than silently downgrading a lane onto a route nobody could confirm.
    return false;
  }
  if (verdict === undefined || verdict === null) return true;
  if (verdict === true) return true;
  if (verdict === false) return false;
  if (typeof verdict === 'object') {
    if (verdict.healthy === false || verdict.ok === false) return false;
    return true;
  }
  return true;
}

/**
 * A list of non-empty trimmed strings. A MISSING/ non-array value is the caller's fallback; an
 * EXPLICIT array is honoured exactly, including `[]` — a row that says "none" means none (it narrows;
 * the fallback is never used to widen a row back open).
 */
function stringList(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
}

/**
 * The data-driven policy, read from the `lane_tier_policy` settings row (lib/program/staffing.js
 * normalizes it; this is the defensive second read so a hand-built args object still behaves).
 * A missing/corrupt row is TODAY'S behaviour (fail closed), never a wider tier.
 */
function laneTierPolicy(raw) {
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    eligible_classes: stringList(row.eligible_classes, ECONOMY_LANE_CLASSES),
    // Q1: `work_shape` is a NEW, optional argument, so an ABSENT row still reproduces today's
    // verdict for every existing lane: the default is the WHOLE
    // closed enum, and a lane qualifies through the shape it positively claims. A row can still NARROW
    // this list, including to `[]` (then no shape admits an `implementation` lane).
    work_shapes: stringList(row.work_shapes, WORK_SHAPES),
    deny_paths: stringList(row.deny_paths, DENY_PATHS),
    single_writer_lanes: stringList(row.single_writer_lanes, []),
    owner_data_paths: stringList(row.owner_data_paths, []),
  };
}

/** Q1: the class is in the effective set, or `implementation` claims a work shape from the closed enum. */
function shapeQualifies(laneClass, workShape, policy) {
  if (policy.eligible_classes.includes(laneClass)) return true;
  return laneClass === WORK_SHAPE_CLASS && policy.work_shapes.includes(workShape);
}

/**
 * The pure rule: may this lane run economy, and on which model/route? Returns the FIVE signals and
 * the delegate row it read, so a refusal is evidence, not an opinion.
 *
 * @param {{laneClass?:string, workShape?:string, scopePaths?:string[], protectedPaths?:string[],
 *          rulings?:Array, delegateDefault?:{model?:string, lane?:string, route?:string|null}|null,
 *          routeHealth?:Function, singleWriter?:boolean, ownerData?:boolean, policy?:object}} args
 * @returns {{allowed:boolean, reason:string, model?:string, route?:string|null,
 *   signal:{q1:boolean,q2:boolean,q3:boolean,q4:boolean,q5:boolean},
 *   delegate_default:{model:string,lane:string,route:string|null}|null}}
 */
function economyEligibility(args = {}) {
  const policy = laneTierPolicy(args.policy);
  const laneClass = String(args.laneClass || '').trim();
  const workShape = String(args.workShape || '').trim();
  const delegate = args.delegateDefault && typeof args.delegateDefault === 'object' ? args.delegateDefault : null;
  const model = delegate && typeof delegate.model === 'string' ? delegate.model.trim() : '';
  const route = delegate && typeof delegate.route === 'string' ? delegate.route.trim() : '';
  const storedLane = delegate && typeof delegate.lane === 'string' ? delegate.lane.trim() : '';
  // The row that was read, verbatim. null = nothing was read at all.
  const delegateRow = model
    ? { model, lane: storedLane || (route ? 'routed' : 'native'), route: route || null }
    : null;
  const signal = { q1: false, q2: false, q3: false, q4: false, q5: false };
  const refuse = (reason) => ({ allowed: false, reason, signal, delegate_default: delegateRow });
  const allow = (extra) => ({ allowed: true, reason: ECONOMY_REASON, signal, delegate_default: delegateRow, ...extra });

  // Q1 — shape. `design`/`risky` are DEFAULT-ONLY: refused FIRST, with their own reason
  // even when a policy row lists them in `eligible_classes`. Every other class answers through the
  // effective set (or, for `implementation`, a positively-claimed work shape).
  //
  // The RULES path reads Q2..Q5 only — `skipClassGate:true`
  // makes Q1 report `true` without deciding, because the class gate is dissolved into the selection
  // order (steps 2..7) and survives only as the legacy no-rules fallback. Every other caller (the whole
  // legacy path, and every EM explicit-tier door) keeps the class gate exactly as before.
  if (args.skipClassGate !== true) {
    if (DEFAULT_ONLY_CLASSES.includes(laneClass)) return refuse(DEFAULT_ONLY_REASON);
    if (!shapeQualifies(laneClass, workShape, policy)) return refuse('lane_class_not_eligible');
  }
  signal.q1 = true;
  // Q2 — no protected surface: the charter's own globs plus the built-in deny list.
  //
  // A lane that declares NO scope is not "nothing to protect" — it is "nothing
  // DECLARED", so a writing lane refuses rather than silently passing. `work_shape:'verify'` is a
  // non-writing type and stays exempt, and a caller whose scope is not a path list at all
  // (`adoptedModelChoice`: an adopted session's scope IS its brief) passes `scopePathsRequired:false`.
  // `protectedPathHit` itself is untouched and stays pure.
  const declaredScopes = (Array.isArray(args.scopePaths) ? args.scopePaths : [])
    .filter((scopePath) => typeof scopePath === 'string' && scopePath.trim());
  if (args.scopePathsRequired !== false && !declaredScopes.length && workShape !== 'verify') {
    return refuse(SCOPE_PATHS_REQUIRED_REASON);
  }
  const hit = protectedPathHit(args.scopePaths, [...(Array.isArray(args.protectedPaths) ? args.protectedPaths : []), ...policy.deny_paths]);
  if (hit) return refuse(`protected_path:${hit}`);
  signal.q2 = true;
  // Q3 — no forbid ruling.
  if (rulingForbidsEconomy(args.rulings)) return refuse('ruling_forbids_economy');
  signal.q3 = true;
  // Q4 — reachable. Three DISTINCT states: nothing read, a native pick, a sick route.
  if (!model) return refuse(ROUTE_UNSET_REASON);
  if (!route || route.toLowerCase() === 'native') return refuse(ROUTE_NATIVE_REASON);
  if (!routeIsHealthy(args.routeHealth, route)) return refuse(ROUTE_UNHEALTHY_REASON);
  signal.q4 = true;
  // Q5 — not the program's single writer, and no owner-data path in scope.
  if (args.singleWriter === true) return refuse('single_writer_lane');
  if (args.ownerData === true) return refuse('owner_data_path');
  signal.q5 = true;
  return allow({ model, route });
}

/**
 * The choice an ADOPTED lane records. An adopted session is not on a tier CTM picked
 * it is on the model it was ALREADY running — so the row says so (`source:'adopted'`, `reason
 * 'adopted_session'`) and carries the eligibility verdict it WOULD have got in `signal`/`refusals`
 * computed by this file's own rule (never a second copy of it).
 *
 * `tier` is `economy` exactly when the session's actual model AND route equal the harness's delegate
 * default AND that default is reachable — Q4's own test, taken from this file's `routeIsHealthy`
 * rather than restated: defines economy as "the owner's stored default delegate model, reached
 * through its route", so a native/route-less pick, or an unhealthy route, records `default` with the
 * rule's own typed refusal (`economy_route_native` / `economy_route_unhealthy`).
 *
 * `refusals` is the eligibility verdict (`rule.reason` when the rule refused) and, for a session
 * whose model could not be read at all (another machine's session, no `agent_sessions` row, no
 * lead-route row), the typed `model_unknown` — never a guess. A session on a different model/route
 * while the rule itself allows the default records NO refusal: nothing was refused, the tier simply
 * says which model the lane runs.
 *
 * @param {{model?:string|null, route?:string|null} & object} args the session's actual model/route
 *   plus every `economyEligibility` argument (laneClass, protectedPaths, rulings, delegateDefault,
 *   routeHealth, singleWriter, ownerData, policy)
 * @returns {{tier:'default'|'economy', model:string|null, route:string|null, effort:null,
 *   reason:string, source:'adopted', signal:object, refusals:string[], delegate_default:object|null}}
 */
function adoptedModelChoice(args = {}) {
  // The verdict the lane WOULD have received — the one rule, reused.
  //
  // `scopePathsRequired:false` keeps ADOPTION byte-for-byte what it was. An adopted session
  // is not on a tier CTM chose and its scope is its brief, not a path list, so it carries no
  // `scope_paths` to declare; without this every adopted lane would newly record `scope_paths_required`
  // in `refusals`, and its `signal.q2` would flip. Adoption does not use the gate to decide a tier, so
  // opting out refuses nothing that the gate otherwise enforces.
  const rule = economyEligibility({ ...args, scopePathsRequired: false });
  const model = text(args.model);
  const route = normalizeRoute(args.route);
  const delegate = rule.delegate_default;
  const delegateRoute = delegate ? normalizeRoute(delegate.route) : null;
  const reachable = Boolean(delegate) && delegateRoute !== null && routeIsHealthy(args.routeHealth, delegate.route);
  const onDelegate = Boolean(model) && reachable && delegate.model === model && delegateRoute === route;
  return {
    tier: onDelegate ? 'economy' : 'default',
    // The session's ACTUAL model/route. `null` (not '') so a reader can tell "unknown" from "empty".
    model: model || null,
    route,
    effort: null,
    reason: ADOPTED_REASON,
    source: ADOPTED_SOURCE,
    signal: rule.signal,
    // An unreadable model is its own typed refusal; otherwise the rule's own reason, or none.
    refusals: model ? (rule.allowed ? [] : [rule.reason]) : [MODEL_UNKNOWN_REFUSAL],
    delegate_default: rule.delegate_default || null,
  };
}

/** The TL default choice, resolved through the ONE staffing resolver. */
async function defaultChoice(harness, deps) {
  const resolved = await resolveStaffing('tl', harness, deps);
  return {
    tier: 'default',
    model: resolved.model,
    route: resolved.route || null,
    effort: resolved.effort || null,
    reason: DEFAULT_REASON,
    source: 'rule',
  };
}

/** The refusal text: the reason, plus the delegate row that was read. */
function economyRefusalText(rule) {
  const row = rule.delegate_default;
  const read = row
    ? ` Delegate default read: model=${row.model} lane=${row.lane} route=${row.route === null ? '(none)' : row.route}.`
    : ' No delegate default row was read for this harness.';
  // `scope_paths_required` is the ONE reason the CALLER can fix, so the
  // message names the fix. Every other reason keeps the exact pre-change text (empty hint), byte-for-byte.
  const hint = rule.reason === SCOPE_PATHS_REQUIRED_REASON
    ? ' — declare scope_paths (the repo-relative paths this lane will write)'
    : '';
  return `The economy tier is not allowed for this lane: ${rule.reason}${hint}.${read}`;
}

/**
 * The `auto` path's result, with a would-be `economy` tier converted to the
 * TL staffing default. The rule's own evidence (`signal`/`refusals`/`delegate_default`) and any rule
 * citation (`rules`/`rules_related`) or read marker (`rules_unavailable`/`rules_unavailable_reason`) ride
 * along, and the reason the delegate WOULD have been chosen is kept on `auto_economy_declined`.
 *
 * @param {object} result the computed `auto` result (its `tier` is `economy`)
 * @param {object} fallback the TL default choice (`defaultChoice`)
 * @returns {object} the TL default choice, with the declined economy reason recorded
 */
function declineAutoEconomy(result, fallback) {
  const out = {
    ...fallback,
    signal: result.signal,
    delegate_default: result.delegate_default === undefined ? null : result.delegate_default,
    refusals: Array.isArray(result.refusals) ? result.refusals : [],
    reason: DEFAULT_REASON,
    source: 'rule',
    [AUTO_ECONOMY_DECLINED_FIELD]: result.reason,
  };
  for (const key of ['rules', 'rules_related', 'rules_unavailable', 'rules_unavailable_reason']) {
    if (result[key] !== undefined) out[key] = result[key];
  }
  return out;
}

/**
 * The lane's model choice. The rule's evidence (`signal`, `refusals`, `delegate_default`)
 * rides EVERY result, so the stored row says why the lane is on the model it is on.
 *
 * `auto` (or an omitted `model_tier`) NEVER resolves to `economy` — an
 * `auto` lane always runs the TL staffing default; the economy (delegate-default) tier is reached
 * ONLY by an EM's explicit `model_tier:'economy'` on an eligible class. A would-be-economy `auto` result
 * keeps the TL default and records its own reason on `auto_economy_declined`.
 *
 * @param {{laneClass?:string, workShape?:string, scopePaths?:string[], protectedPaths?:string[],
 *          rulings?:Array, harness:string, staffing?:object, delegateDefault?:{model?:string,route?:string|null}|null,
 *          routeHealth?:Function, singleWriter?:boolean, ownerData?:boolean, policy?:object,
 *          modelTier?:'auto'|'default'|'economy', overrideReason?:string}} args
 * @param {{getSetting:Function, listModelOptions:Function}} deps staffing deps (lib/program/staffing)
 * @returns {Promise<{tier:'default'|'economy', model:string, route:string|null, effort:string|null,
 *   reason:string, source:'rule'|'em_override'|'escalation', signal:object, refusals:string[],
 *   delegate_default:object|null}>}
 * @throws {ProgramError} `staffing_default_unset` (with `options`), `economy_not_allowed`
 */
async function recommendLaneModel(args = {}, deps = {}) {
  const harness = String(args.harness || '').trim();
  const requestedTier = String(args.modelTier || args.model_tier || 'auto').trim() || 'auto';
  const rule = economyEligibility(args);
  const evidence = { signal: rule.signal, delegate_default: rule.delegate_default || null, refusals: rule.allowed ? [] : [rule.reason] };
  const fallback = await defaultChoice(harness, deps);

  if (requestedTier === 'economy') {
    if (!rule.allowed) {
      throw new ProgramError('economy_not_allowed', economyRefusalText(rule), { reason: rule.reason, ...evidence });
    }
    return { tier: 'economy', model: rule.model, route: rule.route, effort: null, reason: rule.reason, source: 'rule', ...evidence };
  }

  if (requestedTier === 'default') {
    // `auto` already means the TL default, so an explicit `default` is
    // NEVER refused for a missing reason. A non-empty `overrideReason` still records an EM override (why
    // the default was chosen explicitly); an absent one is simply the rule's own default placement.
    const overrideReason = typeof args.overrideReason === 'string' ? args.overrideReason.trim() : '';
    if (overrideReason) return { ...fallback, reason: overrideReason, source: 'em_override', ...evidence };
    return { ...fallback, source: 'rule', ...evidence };
  }

  if (requestedTier !== 'auto') {
    throw new ProgramError('invalid_request', `model_tier must be auto|default|economy, got ${requestedTier}.`, { field: 'model_tier' });
  }

  // The AUTO path with the routing RULES consulted
  // instead of the class gate Q1 alone. Only reached when the flag is ON (default) AND the caller is
  // rules-AWARE — it passes pre-fetched `args.rules`, or a `deps.fetchRoutingRules` wired to the
  // population read-through. A caller that passes neither (every existing test, every un-migrated site)
  // keeps TODAY'S behaviour byte-for-byte, which is what pins for the flag-off case too.
  let auto = null;
  if (laneModelRulesEnabled()) {
    const aware = args.rules !== undefined
      || typeof (deps && deps.fetchRoutingRules) === 'function'
      || typeof args.fetchRoutingRules === 'function';
    if (aware) auto = await rulesChoice({ args, deps, fallback, evidence, harness });
  }
  if (auto === null) {
    // The rule's refusal reason is the evidence, but the RESULT contract keeps the
    // `tl_staffing_default` reason so the default-tier shape is unchanged from before.
    auto = rule.allowed
      ? { tier: 'economy', model: rule.model, route: rule.route, effort: null, reason: rule.reason, source: 'rule', ...evidence }
      : { ...fallback, ...evidence };
  }
  // `auto` NEVER lands a lane on economy — only an EM's explicit
  // `model_tier:'economy'` does. When the computed result would have been economy, the TL default wins
  // and the declined reason is recorded.
  //
  // The FIRST exception is a policy whose (pair, cell) has EARNED
  // the cheaper lead — `policy.basis === 'calibrated'`.
  //
  // The SECOND exception is a RECIPE cell on PROBATION
  // (`policy.basis === 'probation'`). A later revision supersedes that rule for recipe cells ONLY, so the
  // lane runs the DELEGATE (economy) lead with one strong final review at the cell's own level (L1, or L2
  // for gate_tooling). The kept policy records `owner_probation` and is NOT marked `auto_never_economy`.
  // The probation concurrency cap still applies, but a lane at/over it comes back with a STRONG lead
  // (`basis === 'probation_cap'`), so it never reaches this branch.
  //
  // EVERY other policy economy (a no-code cell's `fixed`, a demoted cell's exploration) is a
  // would-be-economy the owner rule declines exactly as today: it keeps the TL default, records
  // `auto_economy_declined`, and the `policy` record it carries has `lead` moved to what ACTUALLY leads
  // ('strong'), with `auto_never_economy` appended to its reasons — its `basis` stays the policy's own
  // why-token, so the marker's `policyLead`/`policyBasis` read true.
  if (auto.policy && auto.policy.basis === 'calibrated') return auto;
  if (auto.policy && auto.policy.basis === 'probation') return { ...auto, policy: policyKeptByV45(auto.policy) };
  if (auto.tier === 'economy') {
    const declined = declineAutoEconomy(auto, fallback);
    if (auto.policy) declined.policy = policyDeclinedByAuto(auto.policy);
    return declined;
  }
  return auto;
}

/**
 * The `policy` record a policy-driven `auto` result keeps when the owner rule
 * (`auto` never lands economy) declines its economy lead — the SAME record, with `lead` set to what
 * actually leads (`strong`, so no final-review level rides it) and the decline named in `reasons`. `basis`
 * is the policy's own why-token, unchanged.
 * @param {object} policy the `leadPolicyFor` decision the auto path attached
 * @returns {object}
 */
function policyDeclinedByAuto(policy) {
  const reasons = Array.isArray(policy.reasons) ? [...policy.reasons] : [];
  if (!reasons.includes('auto_never_economy')) reasons.push('auto_never_economy');
  return { ...policy, lead: 'strong', review: null, reasons };
}

/**
 * The `policy` record the auto path KEEPS when the policy put a RECIPE
 * cell on PROBATION on the economy lead — the SAME record, with the `owner_v45_probation` reason named.
 * A later revision supersedes the "auto never lands economy" rule for recipe cells ONLY, so nothing was declined here and
 * `auto_never_economy` is NOT recorded. The lead stays what the policy decided ('economy') and the review
 * level is the cell's own (`policy.review`, resolved by `policyReviewLevel` — at least L1 for a recipe
 * cell).
 * @param {object} policy the `leadPolicyFor` decision the auto path attached
 * @returns {object}
 */
function policyKeptByV45(policy) {
  const reasons = Array.isArray(policy.reasons) ? [...policy.reasons] : [];
  if (!reasons.includes(OWNER_PROBATION_REASON)) reasons.push(OWNER_PROBATION_REASON);
  return { ...policy, reasons };
}

/**
 * The create-time lead-policy input with its cell CALIBRATION filled from
 * the rule list `rulesChoice` just obtained. The create site builds the input BEFORE the rules are known
 * (its `ruleArgs.rules` is present only on the pre-fetched door), so on the normal path its `calibration`
 * is null; here the (pairKey, cell) rule is matched from the list this call already holds. An
 * already-set calibration (the pre-fetched door, or a hand-built test input) is kept unchanged, and a
 * bare/absent policy or one with no pair/cell is returned as is.
 * @param {object|undefined} leadPolicy the caller's lead-policy input (or undefined)
 * @param {Array} rules the rule list this call holds (pre-fetched or fetched)
 * @returns {object|undefined}
 */
function withCalibration(leadPolicy, rules) {
  const input = leadPolicy && typeof leadPolicy === 'object' && !Array.isArray(leadPolicy) ? leadPolicy : null;
  if (!input || input.calibration) return leadPolicy;
  const pair = input.pair && typeof input.pair === 'object' && !Array.isArray(input.pair) ? input.pair : {};
  const pairKey = text(pair.pairKey);
  const cell = text(input.cell);
  if (!pairKey || !cell) return input;
  return { ...input, calibration: cellCalibration(rules, pairKey, cell) };
}

/**
 * The selection order's result, as a `model_choice`. Q1 is read with `skipClassGate` (the
 * class gate is NOT a gate on this path), then steps 2..7 decide. Rules arrive
 * pre-fetched (`args.rules`) or through `deps.fetchRoutingRules`; a fetch that refuses is
 * `rules_unavailable`, and the caller keeps TODAY'S class-gate result with that marker.
 *
 * @param {{args:object, deps:object, fallback:object, evidence:object, harness:string}} input
 * @returns {Promise<object>} the lane's `model_choice`
 */
async function rulesChoice({ args, deps, fallback, evidence, harness }) {
  const gate = economyEligibility({ ...args, skipClassGate: true });
  const legacyGate = economyEligibility(args);
  const gateEvidence = {
    signal: gate.signal,
    delegate_default: gate.delegate_default || null,
    refusals: gate.allowed ? [] : [gate.reason],
  };
  const declaredNeeds = Array.isArray(args.needs) ? args.needs.filter((need) => typeof need === 'string' && need.trim()) : [];
  const jobKey = { laneClass: String(args.laneClass || '').trim(), shape: String(args.workShape || '').trim() || null };

  let rules;
  if (Array.isArray(args.rules)) {
    rules = args.rules;
  } else {
    // The fetch dep rides `deps` (the population read-through the caller wired) or, for a caller whose
    // deps bundle is the staffing bundle, the args object itself — one of them is what made this call
    // rules-aware. Neither present is impossible here (the aware check gates it), but `fetchLaneRoutingRules`
    // answers `rules_unavailable` for a missing dep rather than throwing.
    const fetchDeps = typeof (deps && deps.fetchRoutingRules) === 'function' ? deps : { fetchRoutingRules: args.fetchRoutingRules };
    const fetched = await fetchLaneRoutingRules(fetchDeps, { session_id: args.sessionId, ticket_id: args.ticketId, needs: declaredNeeds });
    if (!fetched.ok) {
      // Home unreachable → today's class-gate behaviour, plus the typed marker, so a silent
      // outage is visible on the board. The read's REAL cause
      // (`fetched.detail`, else the code) rides beside the marker, so an aborted transport is not
      // flattened into a bare `rules_unavailable`.
      return {
        ...legacyChoice(args, fallback, evidence), rules_unavailable: true,
        rules_unavailable_reason: fetched.detail || fetched.code,
      };
    }
    rules = fetched.rules;
  }

  const decision = selectLaneModel({
    eligibility: gate, fallback, rules, needs: declaredNeeds, jobKey, ticketId: args.ticketId,
    // The exploration share has its own switch — off means step 7 always answers the TL default.
    explore: laneExploreEnabled(),
    legacyQualifies: legacyGate.allowed === true, legacyReason: legacyGate.reason,
    // When the caller hands in the create-time LEAD policy, the selection order's
    // step 5b (learned fit) and step 7 (exploration) are replaced by it. Absent ⇒ today's behaviour.
    // Fill the policy's cell CALIBRATION from the rule list this call obtained —
    // the create site can only pre-fill it when the door fetched the rules itself.
    leadPolicy: withCalibration(args.leadPolicy, rules),
  });
  const cited = decision.rules.length ? { rules: decision.rules } : {};
  const related = decision.related.length ? { rules_related: decision.related } : {};
  // The policy decision rides the choice verbatim (`policy: {lead, review, basis, cell, pairKey
  // evidence, reasons}`), so the stored `model_choice` and the marker can name the role and its why.
  const policyExtra = decision.policy ? { policy: decision.policy } : {};
  const delegate = gate.delegate_default || {};
  if (decision.tier === 'economy') {
    // steps 5 and 7: the DELEGATE model — cited by the rule that decided, or marked 'exploration'.
    return {
      tier: 'economy', model: text(delegate.model), route: text(delegate.route) || null, effort: null,
      reason: decision.reason, source: decision.source, ...gateEvidence, refusals: [], ...cited, ...related, ...policyExtra,
    };
  }
  if (decision.model) {
    // step 2: the ticket-scoped stated MODEL, which records as a `default`-tier
    // `source:'stated'` choice — never a tier CTM invented, and never a refused delegate.
    return {
      tier: 'default', model: decision.model, route: decision.route || null, effort: null,
      reason: decision.reason, source: decision.source, ...gateEvidence, refusals: [], ...cited, ...related, ...policyExtra,
    };
  }
  // steps 1, 3, 4, 6 and 7-else: the TL default. `reason` is the step's own why-token and `refusals`
  // carries the gate's reason or the deciding rule's id ([] when nothing refused the delegate).
  return {
    ...fallback, ...gateEvidence, reason: decision.reason, source: decision.source,
    refusals: decision.refusals, ...cited, ...related, ...policyExtra,
  };
}

/**
 * TODAY'S class-gate answer for one `recommendLaneModel` args object — the Q1..Q5 verdict and nothing
 * else. Used on the `rules_unavailable` path so the outage answer is literally the legacy one.
 */
function legacyChoice(args, fallback, evidence) {
  const rule = economyEligibility(args);
  if (rule.allowed) {
    return { tier: 'economy', model: rule.model, route: rule.route, effort: null, reason: rule.reason, source: 'rule', ...evidence };
  }
  return { ...fallback, ...evidence };
}

module.exports = {
  recommendLaneModel, protectedPathHit, normalizeScopePaths, rulingForbidsEconomy, economyEligibility, routeIsHealthy,
  laneTierPolicy, shapeQualifies, adoptedModelChoice,
  ECONOMY_LANE_CLASSES, DEFAULT_ONLY_CLASSES, WORK_SHAPES, WORK_SHAPE_CLASS, DENY_PATHS,
  FORBIDDEN_RULING_RE, LEGACY_FORBIDDEN_RE, DEFAULT_REASON, ECONOMY_REASON, DEFAULT_ONLY_REASON,
  AUTO_ECONOMY_DECLINED_FIELD, OWNER_PROBATION_REASON,
  ROUTE_UNSET_REASON, ROUTE_NATIVE_REASON, ROUTE_UNHEALTHY_REASON, SCOPE_PATHS_REQUIRED_REASON,
  TOOLING_GLOBS,
  ADOPTED_SOURCE, ADOPTED_REASON, MODEL_UNKNOWN_REFUSAL, ProgramError,
  // The selection order's own surface, re-exported so a test (and `lane-create.js`)
  // reaches it through the module it already requires.
  selectLaneModel, fetchLaneRoutingRules, laneModelRulesEnabled, RULES_UNAVAILABLE_REASON,
};
