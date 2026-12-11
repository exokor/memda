'use strict';

// PROVED session-alias
// canonicalization for the current-state summary lineage.
//
// THE PROBLEM
//   ONE logical session is reachable under several EXACT ids: the CTM root (ctm_sessions.id), the
//   agent/provider session id (agent_sessions.agent_session_id) and the conversation id (the
//   conversation rows keyed by either). A journal row written under the provider id and an older
//   hand-off written under the CTM id are the SAME lineage, but the lineage key saw two sessions and
//   kept BOTH as current heads — the contradiction a post-landing audit found.
//
// WHAT THIS MODULE MAY READ
//   ONLY the exact id sets CTM has already resolved from its own tables
//   (getCtmSessionContext().sessions[] — memory/ctm-session-context.js `resolveSessionBundleExact`):
//   `session_id`/`ctm_session_id` (the canonical root) plus `agent_session_ids`/`conversation_ids`.
//   There is no title, cwd, basename, UUID-shape, source-id or text-similarity inference here, and
//   no DB/file/clock/network access: this is a pure value transform. A caller-supplied map is NEVER
//   authority — `session_aliases` is not an input of any tool. Only the authenticated CTM
//   context-pack reply carries the field this module serializes and validates.
//
// THE CONTRACT
//   createProvenSessionAliases(sessions) -> { version: 1, pairs: [[alias, canonicalRoot], ...], reason }
//     * a bundle whose two root fields DISAGREE (or whose root is not a usable exact id) maps nothing;
//     * an alias claimed by two different roots is AMBIGUOUS: it is OMITTED (never first/last wins)
//       and the surviving pairs are still emitted, with reason 'alias_conflict';
//     * more than SESSION_ALIAS_PAIR_LIMIT unique pairs disables canonicalization ENTIRELY (reason
//       'alias_limit', zero pairs) — there is never a partial, convenient promotion;
//     * pairs are SORTED, so the serialized field is deterministic and diffable.
//   parseSessionAliases(field) -> Map | null   validates the whole envelope (closed shape, bounds,
//     unique alias -> consistent root) and returns the map. Anything malformed yields an EMPTY map,
//     so a tampered envelope can never become best-effort authority.

const SESSION_ALIASES_VERSION = 1;
// The same 5000-item bound the context-pack message envelope already works to
// (memory/ctm-session-context.js MAX_CONTEXT_LIMIT): the alias field must not become the one
// unbounded member of the pack.
const SESSION_ALIAS_PAIR_LIMIT = 5000;
// A single bundle may not spend more than this many id reads; a real bundle has a handful of ids.
// The bound exists so malformed input is DATA (bounded work, canonicalization disabled) rather than
// an unbounded loop over an attacker-sized array.
const SESSION_ALIAS_WORK_LIMIT = SESSION_ALIAS_PAIR_LIMIT * 4;
// An id longer than this is not something we can compare exactly; it is REFUSED, never truncated
// (a truncated id would silently alias two unrelated sessions).
const SESSION_ALIAS_ID_MAX_LENGTH = 512;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENVELOPE_KEYS = 'pairs,reason,version';
const AMBIGUOUS = Symbol('ambiguous-session-alias');

/** An EXACT, comparable session id: a non-blank string, no control characters, at most the bound. */
function isValidAliasId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= SESSION_ALIAS_ID_MAX_LENGTH
    && !CONTROL_CHAR_RE.test(value)
    && value.trim().length > 0;
}

/**
 * The canonical root of one CTM bundle, or '' when this bundle proves nothing: both root fields
 * present and DIFFERENT is a disagreement (never resolved by preferring one), and a root that is not
 * a usable exact id maps nothing.
 */
function provedRootOf(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return '';
  const roots = [bundle.session_id, bundle.ctm_session_id]
    .filter((value) => value !== null && value !== undefined && value !== '');
  if (!roots.length) return '';
  for (const value of roots) if (value !== roots[0]) return '';
  return isValidAliasId(roots[0]) ? roots[0] : '';
}

/**
 * Every id this bundle maps to its root. The ARRAY LENGTH is read (and capped) BEFORE iteration, so
 * a malformed `length` cannot make this module walk an attacker-sized list.
 */
function* aliasCandidates(bundle) {
  yield bundle.session_id;
  yield bundle.ctm_session_id;
  for (const key of ['agent_session_ids', 'conversation_ids']) {
    const list = bundle[key];
    if (!Array.isArray(list)) continue;
    const count = Math.min(list.length, SESSION_ALIAS_WORK_LIMIT);
    for (let index = 0; index < count; index += 1) yield list[index];
  }
}

function comparePairs(left, right) {
  if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
  if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
  return 0;
}

/**
 * Build the proved, conflict-checked alias envelope from TRUSTED CTM bundles only. Duplicate ids, a
 * conflicting claim, an invalid id and an over-cap list are all handled here, once, so every caller
 * (the SQL head selection and the MCP add-on merge) applies the SAME map.
 */
function createProvenSessionAliases(sessions) {
  const bundles = Array.isArray(sessions) ? sessions : [];
  // Bounded proof, checked BEFORE a single element is inspected: an array longer than the pair cap
  // can never yield a bounded map, and a truncated scan could silently MISS a conflicting claim that
  // sits past the cut. Oversized input therefore disables canonicalization outright — never a
  // convenient partial map assembled from whichever bundles happened to fit.
  if (bundles.length > SESSION_ALIAS_PAIR_LIMIT) {
    return { version: SESSION_ALIASES_VERSION, pairs: [], reason: 'alias_limit' };
  }
  const claims = new Map();
  let work = 0;
  let overflow = false;
  for (let index = 0; index < bundles.length && !overflow; index += 1) {
    const root = provedRootOf(bundles[index]);
    if (!root) continue;
    for (const candidate of aliasCandidates(bundles[index])) {
      work += 1;
      if (work > SESSION_ALIAS_WORK_LIMIT) { overflow = true; break; }
      if (!isValidAliasId(candidate)) continue;
      if (!claims.has(candidate)) {
        if (claims.size >= SESSION_ALIAS_PAIR_LIMIT) { overflow = true; break; }
        claims.set(candidate, root);
        continue;
      }
      if (claims.get(candidate) !== root) claims.set(candidate, AMBIGUOUS);
    }
  }
  if (overflow) return { version: SESSION_ALIASES_VERSION, pairs: [], reason: 'alias_limit' };
  const pairs = [];
  let conflict = false;
  for (const [alias, root] of claims) {
    // A canonical root must itself be PROVED self-mapped. An alias whose target is ambiguous (or is
    // itself aliased elsewhere) is omitted TOO — never `c -> b` while b's own root is unknown or a
    // different session — and the envelope is marked conflicted. No chaining, no guessing.
    if (claims.get(root) !== root) { conflict = true; continue; }
    pairs.push([alias, root]);
  }
  pairs.sort(comparePairs);
  return { version: SESSION_ALIASES_VERSION, pairs, reason: conflict ? 'alias_conflict' : null };
}

function isClosedEnvelope(field) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return false;
  return Object.keys(field).sort().join(',') === ENVELOPE_KEYS;
}

/**
 * Validate a serialized alias envelope (an object that crossed JSON, e.g. CTM HTTP -> Memda MCP)
 * and return the map. `null`/`undefined` means "this pack carries no alias field" (an older pack);
 * anything MALFORMED returns an EMPTY map — never a partially trusted one.
 */
function parseSessionAliases(field) {
  if (field === null || field === undefined) return null;
  if (!isClosedEnvelope(field)) return new Map();
  const { version, pairs, reason } = field;
  if (version !== SESSION_ALIASES_VERSION) return new Map();
  if (!(reason === null || reason === 'alias_limit' || reason === 'alias_conflict')) return new Map();
  if (!Array.isArray(pairs) || pairs.length > SESSION_ALIAS_PAIR_LIMIT) return new Map();
  // An over-cap envelope is emitted with NO pairs; a non-empty one is not the shape this module
  // wrote, so it is malformed rather than a map with an authority the producer never had.
  if (reason === 'alias_limit' && pairs.length !== 0) return new Map();
  const map = new Map();
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return new Map();
    const [alias, root] = pair;
    if (!isValidAliasId(alias) || !isValidAliasId(root)) return new Map();
    if (map.has(alias)) return new Map(); // alias -> EXACTLY one root
    map.set(alias, root);
  }
  for (const [alias, root] of map) {
    // Every target root must itself be PROVED self-mapped: a root that is absent from the map, or
    // aliased elsewhere, would make "the canonical root" depend on lookup order. There is no chaining
    // and no guessing — such an envelope is malformed and yields no authority at all.
    if (map.get(root) !== root) return new Map();
  }
  return map;
}

module.exports = {
  SESSION_ALIASES_VERSION,
  SESSION_ALIAS_PAIR_LIMIT,
  SESSION_ALIAS_WORK_LIMIT,
  SESSION_ALIAS_ID_MAX_LENGTH,
  createProvenSessionAliases,
  parseSessionAliases,
};
