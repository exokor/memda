'use strict';

/*
 * The ONE automatic-memory query policy, shared by CTM's automatic broker
 * (packages/ctm/lib/agent-memory-broker.js) and Memda's SCOPED lexical search
 * (packages/agent/brain/knowledge-search.js).
 *
 * Why a pure module: the observed defect is that the automatic leg built its FTS MATCH from EVERY
 * whitespace token of the prompt, so "Please fix this memory capture" matched the memory row through
 * `memory`/`capture` AND two unrelated rows through `Please`/`fix`/`this`. SQLite FTS5
 * (https://www.sqlite.org/fts5.html, sections 3.7 and 5.1.1) is explicit that an OR expression decides
 * ELIGIBILITY while BM25 only RANKS the eligible set — so a common word in the OR is a candidate, not
 * a weak rank. The fix is to stop putting non-signal words in the expression at all.
 *
 * Three exports, all pure and synchronous:
 *   * `automaticMemoryQueryTerms(query)` — the bounded high-signal terms of one prompt (<= 12),
 *     tokenized like the historical Memda helper (Unicode letters/numbers plus the bounded code
 *     identifier/path punctuation `.@_+-`), with `$skill-name` routing markup stripped first. Terms
 *     are returned as BARE strings and are only ever quoted into a bound MATCH parameter by the
 *     caller — no FTS operator, quote or user identifier is ever interpolated as syntax.
 *   * `controlOnlyMemoryPrompt(query)` — is this prompt purely control/glue (continue / retry /
 *     `$skill fix them`)? Such a turn carries no topic of its own.
 *   * `createMemoryQueryContext({maxEntries,maxQueryChars})` — bounded PROCESS-LOCAL task context: at
 *     most `maxEntries` identities, each remembering the one most recent identity-verified
 *     SUBSTANTIVE prompt. It never stores retrieved notes, results or model responses, holds no
 *     timers, and performs no I/O.
 *
 * Deliberate non-goals: NO all-stopword fallback (a query with no signal terms returns `[]`, exactly
 * as the Memda scoped search needs for a cold control turn), no overlap threshold, no embedding or
 * model call, no task-name heuristic, and no claim of source authority — a remembered prompt is
 * retrieval input, never owner evidence.
 *
 * The stopword list is ADAPTED from packages/agent/brain/current-state-memory.js (`MEMORY_STOPWORDS`)
 * rather than imported: CTM must never reach into a Memda-only brain module, so the two
 * copies are independent and this file is the policy both sides actually load.
 */

// A separate, later loaded-qualification surface (reported elsewhere; nothing here publishes a
// capability, and no existing capture/recall/usage schema is touched).
const QUERY_CONTEXT_POLICY_VERSION = 1;

const MAX_QUERY_CHARS = 8000;
const MAX_QUERY_TERMS = 12;
const MAX_QUERY_CONTEXT_ENTRIES = 128;

// The historical Memda tokenizer, unchanged: a Unicode letter/number followed by letters/numbers or
// the bounded code identifier/path punctuation. Quotes, parentheses, asterisks and FTS operators
// (`OR`, `NEAR`, `*`) cannot begin a token, so they can never reach a MATCH expression as syntax.
const TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}.@_+-]*/gu;
// A syntactic skill invocation (`$design-doc`, `$delegate`) is routing markup, not a topic. Only the
// `$name` form is stripped — a bare mention of a skill or doc stays ordinary text.
const SKILL_INVOCATION_PATTERN = /\$[A-Za-z][A-Za-z0-9_-]*/g;

// Adapted verbatim from packages/agent/brain/current-state-memory.js#MEMORY_STOPWORDS (pronouns, determiners,
// helper verbs, wh-words and the historical generic search verbs).
const MEMORY_STOPWORDS = [
  'a', 'an', 'the', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'this', 'that', 'these', 'those',
  'my', 'me', 'i', 'you', 'your', 'our', 'we', 'us', 'he', 'she', 'they', 'them', 'his', 'her', 'their',
  'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might', 'do', 'does', 'did', 'done', 'have', 'has', 'had',
  'please', 'help', 'write', 'writing', 'make', 'made', 'read', 'reads', 'reading', 'like', 'about',
  'search', 'find', 'history', 'note', 'notes', 'some', 'any', 'so', 'if', 'then', 'just', 'also',
  'get', 'got', 'want', 'wants', 'need', 'needs', 'tell', 'give', 'show', 'what', 'who', 'whom', 'when', 'where', 'why', 'how',
  'up', 'out', 'over', 'into', 'than', 'too', 'very', 'more', 'most', 'here', 'there', 'now', 'today',
];

// The CLOSED control vocabulary: the words that carry an instruction, an acknowledgement or
// skill glue but no topic. A prompt whose every token is in this set is a control-only turn, so it is
// never itself a query — the caller reuses its identity's last substantive prompt instead.
//
// Real technical nouns (SQLite, tests, publish, logs) are deliberately ABSENT: a phrase like
// "retry policy" still has a topic (`policy`), so it is never control-only. `retry` is listed here
// (it is an instruction on its own) but a prompt that also carries a substantive token is not.
const CONTROL_WORDS = [
  // The explicit closed list.
  'continue', 'retry', 'again', 'proceed', 'yes', 'ok', 'okay', 'thanks', 'thank', 'please',
  'fix', 'implement', 'do', 'use', 'used', 'using', 'all', 'everything', 'it', 'them',
  'this', 'that', 'these', 'those', 'now', 'the', 'work', 'changes', 'issues', 'found',
  // Ordinary pronouns / determiners / helper verbs.
  'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'my', 'me', 'i', 'you', 'your', 'our', 'we',
  'us', 'he', 'she', 'they', 'his', 'her', 'their', 'can', 'could', 'would', 'should', 'will',
  'shall', 'may', 'might', 'does', 'did', 'done', 'have', 'has', 'had', 'if', 'then', 'so', 'just',
  'also', 'up', 'out', 'over', 'into', 'than', 'too', 'very', 'more', 'most', 'here', 'there',
  // Skill-invocation glue and conversational acknowledgements.
  'yep', 'nope', 'nah', 'sure', 'go', 'ahead', 'kindly', 'pls', 'thx', 'k', 'let', 'lets', 'keep',
  'run', 'try', 'next', 'abort', 'stop', 'wait', 'what', 'who', 'when', 'where', 'why', 'how',
];

const CONTROL_WORD_SET = new Set(CONTROL_WORDS);
// What a SUBSTANTIVE query drops. `CONTROL_WORD_SET` is a SUBSET of this, so a control-only prompt can
// never produce a lexical term — the invariant the scoped search relies on.
const QUERY_NOISE_WORDS = new Set([...MEMORY_STOPWORDS, ...CONTROL_WORDS, 'fix', 'implement', 'use']);

function _boundedText(query, maxChars) {
  if (typeof query !== 'string' || !query) return '';
  return query.length > maxChars ? query.slice(0, maxChars) : query;
}

/** Strip syntactic `$skill-name` invocations (routing markup), replacing them with a space. */
function stripSkillInvocations(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(SKILL_INVOCATION_PATTERN, ' ');
}

/** The lowercased, bounded, skill-stripped tokens of one prompt. Pure, no state. */
function memoryQueryTokens(query, maxChars = MAX_QUERY_CHARS) {
  const bound = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : MAX_QUERY_CHARS;
  const stripped = stripSkillInvocations(_boundedText(query, bound));
  if (!stripped) return [];
  return stripped.toLowerCase().match(TOKEN_PATTERN) || [];
}

/**
 * The bounded high-signal terms of one automatic-memory query: deduped case-insensitively, at most
 * MAX_QUERY_TERMS, each a BARE token (never quoted, never an operator). `[]` means "this prompt has no
 * lexical topic" — the caller must NOT fall back to common words.
 */
function automaticMemoryQueryTerms(query) {
  const seen = new Set();
  const terms = [];
  for (const token of memoryQueryTokens(query)) {
    if (token.length < 2) continue;
    if (QUERY_NOISE_WORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
    if (terms.length >= MAX_QUERY_TERMS) break;
  }
  return terms;
}

/**
 * Is this prompt purely control/glue — no topic of its own? An empty/whitespace prompt is
 * control-only (there is nothing substantive to search for); the caller answers it as an empty turn
 * before it ever reaches this policy.
 */
function controlOnlyMemoryPrompt(query) {
  const tokens = memoryQueryTokens(query);
  if (!tokens.length) return true;
  return tokens.every((token) => CONTROL_WORD_SET.has(token));
}

/**
 * The quoted OR expression for a term list, or null when there is no term to search for. Each term is
 * quoted (defensively, exactly as buildMatchQuery does) and the result is only ever passed as a bound
 * MATCH parameter — a term can never become FTS syntax.
 */
function buildAutomaticMatchQuery(terms) {
  const list = Array.isArray(terms) ? terms : [];
  const quoted = [];
  for (const term of list) {
    if (typeof term !== 'string' || term.length < 2) continue;
    quoted.push(`"${term.replace(/["']/g, ' ')}"`);
    if (quoted.length >= MAX_QUERY_TERMS) break;
  }
  return quoted.length ? quoted.join(' OR ') : null;
}

/**
 * The context key: a JSON tuple of the EXACT trusted identity axes — session, provider, generation,
 * repository and client, plus the portable memory repository when the resolver supplies one. No alias
 * is ever substituted for a missing axis (a missing `memory_repository_id` stays null), so a change in
 * ANY axis yields a different key and can never read another identity's context.
 */
function memoryQueryContextKey(identity) {
  const src = identity && typeof identity === 'object' ? identity : {};
  return JSON.stringify([
    src.session_id === undefined ? null : src.session_id,
    src.provider_session_id === undefined ? null : src.provider_session_id,
    src.process_generation === undefined ? null : src.process_generation,
    src.repository_id === undefined ? null : src.repository_id,
    src.client === undefined ? null : src.client,
    src.memory_repository_id === undefined ? null : src.memory_repository_id,
  ]);
}

/**
 * Bounded, process-local task context for automatic recall.
 *
 * One entry per identity, holding the MOST RECENT identity-verified SUBSTANTIVE prompt; at most
 * `maxEntries` identities are retained and the least recently used is evicted first. An entry is
 * RESERVED at submission (so a later submission owns the slot) and COMMITTED only after the caller's
 * post-await identity recheck succeeds — so an older completion can never overwrite a newer
 * submission, a refused/identity-changed call can never plant context, and an evicted identity is
 * never resurrected by a late completion (its token no longer matches anything).
 *
 * Nothing here is a cache of RESULTS: only the caller's own prompt text is stored, bounded to
 * `maxQueryChars`.
 */
function createMemoryQueryContext({
  maxEntries = MAX_QUERY_CONTEXT_ENTRIES,
  maxQueryChars = MAX_QUERY_CHARS,
} = {}) {
  const capacity = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_QUERY_CONTEXT_ENTRIES;
  const queryChars = Number.isSafeInteger(maxQueryChars) && maxQueryChars > 0 ? maxQueryChars : MAX_QUERY_CHARS;
  // Insertion order IS the LRU order: `_store` re-inserts on write and on read.
  const entries = new Map();
  let sequence = 0;

  function _boundPrompt(prompt) {
    if (typeof prompt !== 'string' || !prompt) return null;
    return prompt.length > queryChars ? prompt.slice(0, queryChars) : prompt;
  }

  function _store(key, entry) {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > capacity) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      // Eviction forgets the identity entirely: a later commit for it finds no entry and is dropped.
      entries.delete(oldest);
    }
  }

  return {
    /** Claim this identity's slot for one substantive submission. Returns an opaque ticket. */
    reserve(identity) {
      const key = memoryQueryContextKey(identity);
      const previous = entries.get(key);
      sequence += 1;
      const ticket = { key, token: sequence };
      _store(key, { token: sequence, prompt: previous ? previous.prompt : null });
      return ticket;
    },
    /**
     * Record the prompt for a reservation, if `identity` still names the reserved slot and that slot
     * still owns it. Returns whether it was written. A ticket that lost to a newer submission, whose
     * entry was evicted, or whose identity moved on ANY axis writes nothing.
     */
    commit(identity, ticket, prompt) {
      if (!ticket || typeof ticket !== 'object') return false;
      // The caller re-resolved the identity after its await; a moved axis (including the portable
      // memory repository) must not plant context under the slot it was reserved for.
      if (memoryQueryContextKey(identity) !== ticket.key) return false;
      const entry = entries.get(ticket.key);
      if (!entry || entry.token !== ticket.token) return false;
      entry.prompt = _boundPrompt(prompt);
      _store(ticket.key, entry);
      return true;
    },
    /** The last committed substantive prompt for this identity, or null. */
    lookup(identity) {
      const key = memoryQueryContextKey(identity);
      const entry = entries.get(key);
      if (!entry || typeof entry.prompt !== 'string' || !entry.prompt.trim()) return null;
      _store(key, entry);
      return entry.prompt;
    },
    /** Forget one identity (a refused/identity-changed call owns no context). */
    forget(identity) {
      return entries.delete(memoryQueryContextKey(identity));
    },
    /** The bounded entry count (never above `maxEntries`). */
    size() {
      return entries.size;
    },
  };
}

module.exports = {
  QUERY_CONTEXT_POLICY_VERSION,
  MAX_QUERY_CHARS,
  MAX_QUERY_TERMS,
  MAX_QUERY_CONTEXT_ENTRIES,
  MEMORY_STOPWORDS,
  CONTROL_WORDS,
  stripSkillInvocations,
  memoryQueryTokens,
  automaticMemoryQueryTerms,
  controlOnlyMemoryPrompt,
  buildAutomaticMatchQuery,
  memoryQueryContextKey,
  createMemoryQueryContext,
};
