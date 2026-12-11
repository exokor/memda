'use strict';
const S = require('../state');
const routeWall = require('./03-route-wall');
const { boolFlag } = require('../../lib/env-flags'); // flags read through the one parser
const ownerProfileLeg = require('./owner-profile-leg'); // the lookup leg (kept out of this file's size budget)
const memoryLocalFirst = require('./memory-local-first'); // the local-first memory leg
const DEFAULT_MCP_LOOKUP_SOURCE_TIMEOUT_MS = 2000;
const DEFAULT_MCP_LOOKUP_CONTEXT_PACK_TIMEOUT_MS = 1200;
const DEFAULT_MCP_LOOKUP_EMBEDDING_TIMEOUT_MS = 700;
const MAX_MCP_LOOKUP_TIMEOUT_MS = 10_000;
// Headroom kept inside the leg's own source budget for the LOCAL merge + plugin fusion
// that runs after the read-through answers — the fan-out is told the budget MINUS this, so the leg
// can still assemble its answer before its own deadline fires.
const FANOUT_MERGE_RESERVE_MS = 250;



async function lookupMemdaContext(args = {}) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('query is required');
  const route = routeWall.routeMemdaQuery(query, { context: args.context });
  const limit = clampLimit(args.limit, 5, 20);
  const timeouts = lookupSourceTimeouts(args);
  const shouldUseMemda = Boolean(route.should_use_memda || args.force_memory);
  const isProfileLookup = route.matched?.some(match => match.name === 'self_profile');
  const includeMemories = args.include_memories === true || (args.include_memories !== false && shouldUseMemda);
  const includeSessions = args.include_sessions === true
    || (args.include_sessions !== false && (route.route === 'memda_session_context' || route.route === 'ctm_operational_context' || isProfileLookup));
  const includeCtmOperational = args.include_ctm_operational === true
    || (args.include_ctm_operational !== false && route.route === 'ctm_operational_context');
  const includeEntities = args.include_entities === true
    || (args.include_entities !== false && (route.route === 'memda_private_memory' || args.force_memory));
  const inferredEntityName = String(args.entity_name || inferEntityName(query) || '').trim();
  // The memory leg searches the OWNER'S QUERY, never the guessed entity name. An
  // inferred label used to REPLACE the query
  // wholesale, so a real question returned unrelated work about that label. Known-person aliases
  // still enrich the search as ADDITIONAL bounded terms (never as a replacement); an unrecognized
  // inferred label contributes nothing. The entity leg below keeps using the explicit/inferred name.
  const lookupSearch = S.buildLookupSearchInput({
    query,
    entity_name: String(args.entity_name || '').trim(),
    inferred_entity_name: String(inferEntityName(query) || '').trim(),
    is_profile: isProfileLookup,
    resolvePersonIdentities: (name) => S.brain.resolvePersonIdentities(name),
  });
  const memoryQuery = lookupSearch.query;
  const result = {
    route,
    query,
    memory_results: [],
    session_results: [],
    entity_results: [],
    knowledge: [],
    context_pack: null,
    ctm_operational_context: null,
    sources: {
      memories: { searched: false, count: 0 },
      knowledge: { searched: false, count: 0 },
      ctm_sessions: { searched: false, count: 0 },
      ctm_operational: { searched: false, count: 0 },
      entities: { searched: false, count: 0 },
    },
  };

  // Every leg whose
  // inputs do not depend on another leg's OUTPUT starts here, at once, each with its own existing cap
  // and its own typed failure envelope; the seven promises are awaited together below. The inputs read
  // here -- route, limit, timeouts, the query-derived memoryQuery/entity name -- are all computed
  // ABOVE from `query`/`args` alone, and no leg consumes another leg's result (verified in
  // `startLookupLegs`), so today's serial order never carried information and the assembly below is
  // byte-for-byte the same field set, order and coverage gaps. Only the wall time changes: the call
  // now costs max(cap), not the sum of the legs' waits.
  const [operational, sessionSearch, contextPack, memoryLeg, knowledgeLeg, ownerProfile, entityLeg] = await Promise.all(startLookupLegs({
    route, query, context: args.context, limit, timeouts, isProfileLookup, memoryQuery, lookupSearch, args,
    includeCtmOperational, includeSessions, includeMemories, includeEntities, inferredEntityName,
  }));

  if (includeCtmOperational) {
    result.ctm_operational_context = operational;
    result.sources.ctm_operational = {
      searched: true,
      ok: Boolean(operational.ok),
      required: Boolean(operational.required),
      reason: operational.ok ? '' : (operational.reason || 'ctm_operational_context_unavailable'),
      error: operational.error || '',
      timed_out: Boolean(operational.timed_out),
      duration_ms: operational.duration_ms,
      timeout_ms: operational.timeout_ms,
      remote_access: operational.sources?.remote_access || null,
      ctm_sessions: operational.sources?.ctm_sessions || null,
      count: (operational.session_results || []).length,
    };
  }

  if (includeSessions) {
    result.session_results = (sessionSearch.results || []).slice(0, limit).map(stripRank);
    result.sources.ctm_sessions = {
      searched: true,
      ok: Boolean(sessionSearch.ok),
      source: sessionSearch.source || '',
      reason: sessionSearch.reason || '',
      error: sessionSearch.error || '',
      timed_out: Boolean(sessionSearch.timed_out),
      duration_ms: sessionSearch.duration_ms,
      timeout_ms: sessionSearch.timeout_ms,
      count: result.session_results.length,
    };
    result.context_pack = contextPack;
    result.sources.ctm_context_pack = {
      searched: true,
      ok: contextPack?.ok !== false,
      source: contextPack?.source || 'ctm-db',
      reason: contextPack?.reason || '',
      error: contextPack?.error || '',
      timed_out: Boolean(contextPack?.timed_out),
      duration_ms: contextPack?.duration_ms,
      timeout_ms: contextPack?.timeout_ms,
      count: (contextPack?.messages || []).length,
    };
  }

  if (includeMemories) {
    // The local-first memory leg — the wiring and its markers live
    // in memory-local-first.js so this frozen function stays inside its own-lines budget.
    result.memory_results = memoryLeg.memoryResults;
    if (Object.keys(memoryLeg.pluginSources || {}).length) result.sources.plugins = memoryLeg.pluginSources;
    result.sources.memories = memoryLeg.envelope;
  }

  if (includeMemories) {
    // The knowledge leg shares the source budget and reports a TYPED status, so a
    // knowledge outage renders as degraded instead of masquerading as a healthy empty result. The
    // projection keeps every existing field and adds parsed provenance/status/valid time plus the
    // readable rationale (only metadata_json why/how_to_apply/project reach the hint).
    if (!knowledgeLeg.ok) {
      result.knowledge = [];
      result.sources.knowledge = { searched: true, ok: false, reason: 'knowledge_search_failed', count: 0, error: knowledgeLeg.error };
    } else {
      const facts = knowledgeLeg.leg.facts;
      if (facts?.timed_out) {
        result.knowledge = [];
        result.sources.knowledge = { searched: true, ok: false, reason: facts.reason, error: facts.error, timed_out: true, duration_ms: facts.duration_ms, timeout_ms: facts.timeout_ms, count: 0 };
      } else {
        result.knowledge = facts.map(S.projectKnowledgeRow);
        result.sources.knowledge = { searched: true, ok: !knowledgeLeg.leg.readThrough || knowledgeLeg.leg.readThrough.ok, reason: knowledgeLeg.leg.readThrough && !knowledgeLeg.leg.readThrough.ok ? knowledgeLeg.leg.readThrough.code : '', count: facts.length, readThrough: knowledgeLeg.leg.readThrough || null };
        if (facts.length && !knowledgeLeg.leg.remote) await S.brainWrite('recordKnowledgeRecall', knowledgeLeg.leg.recallIds || facts.map(k => k.id), { surface: 'mcp' }).catch(err => console.warn('[mcp] knowledge recall not recorded:', err.message)); // REPORT: lookup does not depend on it
      }
    }
  }

  // The owner_profile leg sits beside the knowledge leg with
  // its own 300 ms deadline and a typed status. Body lives in parts/owner-profile-leg.js (this
  // function is at its size budget); it never runs for a query that names no slot word.
  if (ownerProfile) {
    result.owner_profile = ownerProfile.owner_profile;
    result.sources.owner_profile = ownerProfile.source;
  }

  if (includeEntities) {
    if (inferredEntityName) {
      result.entity_results = entityLeg.results;
      result.sources.entities = entityLeg.source;
    } else {
      result.sources.entities = {
        searched: false,
        reason: 'no_entity_name_inferred',
        count: 0,
      };
    }
  }

  return result;
}

// Start every lookup leg at once and hand back the seven promises
// `lookupMemdaContext` awaits together. Each leg keeps its OWN cap (the same `timeouts.*` it used when
// it ran inline) and its OWN typed failure envelope; every promise here SETTLES (a raw throw becomes
// the leg's `<x>_failed` envelope, modelled on the deadline fallback beside it and on the
// `knowledge_search_failed` / `owner_profile_failed` reasons already in this file), so one leg's
// failure can never reach another through `Promise.all`.
//
// Input audit — which leg reads which input, and why none reads another leg's output:
//   operational  <- query, args.context, limit, timeouts.source          (route-gated at :29, NOT by a leg)
//   sessions     <- sessionQuery (query/isProfileLookup), limit, args.prefer_db, timeouts.source
//   context pack <- query, sessionQuery, limit, timeouts.context_pack
//   memory       <- memoryQuery, limit, filters(args.*), lookupSearch.terms, timeouts.*
//   knowledge    <- memoryQuery, timeouts.*
//   owner profile<- route, args.force_memory, query  (its own gate lives in owner-profile-leg.js)
//   entities     <- inferredEntityName, limit, timeouts.source
// `route`, `memoryQuery` and `inferredEntityName` are all computed from `query`/`args` before any leg
// starts, and the entities leg uses the route/inferred name — never `memory_results` — so today's
// serial order carried no information and the concurrent result is identical.
function startLookupLegs(spec) {
  const sessionQuery = spec.isProfileLookup ? 'thorough review fix issues commit and verify' : spec.query;
  return [
    spec.includeCtmOperational ? lookupCtmOperationalLeg(spec) : Promise.resolve(null),
    spec.includeSessions ? lookupSessionSearchLeg(spec, sessionQuery) : Promise.resolve(null),
    spec.includeSessions ? lookupContextPackLeg(spec, sessionQuery) : Promise.resolve(null),
    spec.includeMemories ? lookupMemoryLeg(spec) : Promise.resolve(null),
    spec.includeMemories ? lookupKnowledgeLeg(spec) : Promise.resolve(null),
    lookupOwnerProfileLeg(spec),
    // The entities leg runs only when the caller asked for entities AND a name was inferred/explicit —
    // exactly HEAD's `if (includeEntities) { if (inferredEntityName) ... }`, so an unnamed request does
    // not fire a stray entity search whose result the assembly would discard anyway.
    spec.includeEntities && spec.inferredEntityName ? lookupEntityLeg(spec) : Promise.resolve(null),
  ];
}

async function lookupCtmOperationalLeg({ query, context, limit, timeouts }) {
  try {
    return await withMcpDeadline(
      () => S.ctmOperationalContext.lookupCtmOperationalContext({ query, context, limit, force: true }),
      timeouts.source,
      ({ duration_ms, timeout_ms }) => ({
        ok: false,
        required: true,
        session_results: [],
        sources: {},
        timed_out: true,
        duration_ms,
        timeout_ms,
        reason: 'ctm_operational_context_timeout',
        error: `CTM operational context lookup exceeded ${timeout_ms}ms`,
      })
    );
  } catch (err) {
    // REPORT: a raw throw is this leg's typed refusal, not the whole lookup's — the shape mirrors the
    // deadline fallback above so the assembly reads one envelope for both failure modes.
    return { ok: false, required: true, session_results: [], sources: {}, timed_out: false, reason: 'ctm_operational_context_failed', error: String(err?.message || err) };
  }
}

async function lookupSessionSearchLeg({ limit, args, timeouts }, sessionQuery) {
  try {
    return await withMcpDeadline(
      () => S.sessionPool.safeSearchLocal({
        query: sessionQuery,
        limit,
        prefer_db: args.prefer_db !== false,
      }),
      timeouts.source,
      ({ duration_ms, timeout_ms }) => ({
        ok: false,
        source: 'ctm-db',
        results: [],
        reason: 'ctm_session_search_timeout',
        error: `CTM session search exceeded ${timeout_ms}ms`,
        timed_out: true,
        duration_ms,
        timeout_ms,
      })
    );
  } catch (err) {
    return { ok: false, source: 'ctm-db', results: [], reason: 'ctm_session_search_failed', error: String(err?.message || err), timed_out: false };
  }
}

async function lookupContextPackLeg({ query, limit, timeouts }, sessionQuery) {
  try {
    return await withMcpDeadline(
      () => safeCtmContextPack({
        task: query,
        query: sessionQuery,
        limit: Math.min(limit, 5),
        token_budget: 6000,
        mode: 'compact',
        include_raw: false,
      }),
      timeouts.context_pack,
      ({ duration_ms, timeout_ms }) => ({
        ok: false,
        source: 'ctm-db',
        sessions: [],
        messages: [],
        reason: 'ctm_context_pack_timeout',
        error: `CTM context pack lookup exceeded ${timeout_ms}ms`,
        timed_out: true,
        duration_ms,
        timeout_ms,
      })
    );
  } catch (err) {
    return { ok: false, source: 'ctm-db', sessions: [], messages: [], reason: 'ctm_context_pack_failed', error: String(err?.message || err), timed_out: false };
  }
}

async function lookupMemoryLeg({ memoryQuery, limit, lookupSearch, timeouts, args }) {
  const filters = { source: args.source, memory_type: args.memory_type, since: args.since, until: args.until, current_state: true };
  try {
    return await memoryLocalFirst.runLookupMemoryLeg(
      { query: memoryQuery, limit, filters, terms: lookupSearch.terms, embeddingTimeoutMs: timeouts.embedding, timeoutMs: timeouts.source },
      { search: searchMemdaMemories, format: formatMemoryResult, sourceStatus, withDeadline: withMcpDeadline }
    );
  } catch (err) {
    // REPORT: mirrors runLookupMemoryLeg's own envelope, so a search that throws (rather than times
    // out) still renders as a typed `sources.memories` refusal and never rejects the lookup.
    return {
      memoryResults: [],
      pluginSources: {},
      envelope: {
        searched: true,
        query: memoryQuery,
        filters_applied: Object.fromEntries(Object.entries(filters).filter(([, value]) => Boolean(value))),
        ok: false,
        source: 'memda-memory',
        reason: 'memda_memory_search_failed',
        error: String(err?.message || err),
        timed_out: false,
        count: 0,
      },
    };
  }
}

async function lookupKnowledgeLeg({ memoryQuery, timeouts }) {
  try {
    const leg = await S.populationReadthrough.searchKnowledgeLeg(
      { query: memoryQuery, limit: 5, embeddingTimeoutMs: timeouts.embedding, sourceTimeoutMs: timeouts.source },
      { searchKnowledge: (args) => S.brain.searchKnowledge(args), withDeadline: withMcpDeadline }
    );
    // The assembly reads `facts?.timed_out` (the typed-timeout payload is an OBJECT, not an array) or
    // `facts.map(...)`. A leg shaped for neither would have thrown at that old inline read and been
    // caught as `knowledge_search_failed`; reject it HERE so the same envelope survives the move out
    // of the frozen function's try block (which no longer wraps the assembly).
    const facts = leg && leg.facts;
    const usable = Array.isArray(facts) || Boolean(facts && typeof facts === 'object' && facts.timed_out);
    if (!leg || typeof leg !== 'object' || !usable) throw new Error('knowledge search returned no usable facts');
    return { ok: true, leg };
  } catch (err) {
    console.warn('[mcp] knowledge search failed:', err.message);
    return { ok: false, error: err && err.message };
  }
}

// The owner-profile leg already converts its own failure into a typed status and resolves `null` when
// its gate is closed (parts/owner-profile-leg.js), so it is started as-is.
function lookupOwnerProfileLeg({ route, query, args }) {
  return ownerProfileLeg.resolveOwnerProfileLeg({ route, forceMemory: args.force_memory, query, withDeadline: withMcpDeadline });
}

async function lookupEntityLeg({ inferredEntityName, limit, timeouts }) {
  try {
    return await lookupEntitiesLeg(inferredEntityName, limit, timeouts.source);
  } catch (err) {
    return {
      results: [],
      source: { searched: true, query: inferredEntityName, ok: false, source: 'memda-entities', reason: 'entities_search_failed', error: String(err?.message || err), timed_out: false, count: 0 },
    };
  }
}

// The entities leg — extracted WHOLE so `lookupMemdaContext` stays
// inside its function-size budget. It runs under the SAME per-leg source budget as the
// knowledge leg, so a local entity search that never resolves cannot hold the whole
// memda_lookup_context call open — the read-through client's own transport deadline covers the
// remote hop, but the LOCAL search after it had none. On expiry the leg is a typed timeout and
// `sources.entities.ok` is false, so the source reads as unavailable rather than as an empty healthy
// answer.
async function lookupEntitiesLeg(entityName, limit, timeoutMs) {
  const entitySearch = await withMcpDeadline(
    () => S.populationReadthrough.contextEntities(entityName, limit, () => safeSearchEntitiesForContext(entityName, limit)),
    timeoutMs,
    ({ duration_ms, timeout_ms }) => ({
      results: [],
      count: 0,
      source: 'memda-entities',
      ok: false,
      reason: 'entities_search_timeout',
      error: `Entities search exceeded ${timeout_ms}ms`,
      timed_out: true,
      duration_ms,
      timeout_ms,
    })
  );
  const results = entitySearch.results;
  return {
    results,
    source: {
      searched: true,
      query: entityName,
      ok: Boolean(entitySearch.ok),
      source: entitySearch.source,
      reason: entitySearch.reason || '',
      error: entitySearch.error || '',
      timed_out: Boolean(entitySearch.timed_out),
      duration_ms: entitySearch.duration_ms,
      timeout_ms: entitySearch.timeout_ms,
      count: results.length,
      readThrough: entitySearch.readThrough || null,
    },
  };
}

// The contact/household/account aspect is served by
// brain.readOwnerProfile(), never by a keyword list, and is ON unless MEMDA_PROFILE_PERSONAL_FACTS=0.
function personalFactsEnabled() {
  return boolFlag('MEMDA_PROFILE_PERSONAL_FACTS', true);
}

function normalizeAspects(aspects) {
  const list = Array.isArray(aspects) ? aspects : [];
  const allowed = Object.keys(S.PROFILE_ASPECT_QUERIES).filter(aspect => aspect !== 'personal_facts' || personalFactsEnabled());
  const normalized = list
    .map(item => String(item || '').trim().toLowerCase())
    .filter(item => allowed.includes(item));
  // Default (aspects omitted): every aspect but people_context, exactly as before, plus
  // personal_facts — so a caller that names no aspect still gets the owner's contact facts.
  return normalized.length ? [...new Set(normalized)] : allowed.filter(aspect => aspect !== 'people_context');
}

function compactSnippet(text, max = 260) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? cleaned.slice(0, Math.max(0, max - 1)).trimEnd() + '...' : cleaned;
}

function classifySourceError(err, fallbackReason = 'source_read_failed') {
  const code = String(err?.code || '');
  const message = String(err?.message || err || '');
  const text = `${code} ${message}`.toLowerCase();
  let reason = fallbackReason;
  if (/sqlite_(corrupt|notadb)|database disk image is malformed|malformed database|database schema is corrupt/.test(text)) {
    reason = 'sqlite_structural_corruption';
  } else if (/sqlite_(busy|locked)|database is locked|database table is locked/.test(text)) {
    reason = 'sqlite_locked';
  } else if (/sqlite_cantopen|unable to open database file/.test(text)) {
    reason = 'sqlite_unavailable';
  } else if (/database not initialized/.test(text)) {
    reason = 'sqlite_not_initialized';
  }
  return {
    ok: false,
    reason,
    error: message,
    code: code || undefined,
  };
}

function sourceStatus(source, patch = {}) {
  return {
    searched: true,
    ok: true,
    source,
    reason: '',
    error: '',
    count: 0,
    ...patch,
  };
}

function safeBrainSearchMemories(args = {}) {
  try {
    S.ensureMcpBrainReadDb();
    const results = S.brain.searchMemories(args);
    return {
      results,
      source: sourceStatus('memda-memory', {
        ok: true,
        count: results.length,
      }),
    };
  } catch (err) {
    const failure = classifySourceError(err, 'memda_memory_search_failed');
    return {
      results: [],
      source: sourceStatus('memda-memory', {
        ...failure,
        count: 0,
      }),
    };
  }
}

async function searchMemdaMemories({ query, limit, filters = {}, hybrid = true, terms, embeddingTimeoutMs, plugins = true } = {}, _local = false, options = {}) {
  // The LOCAL-FIRST race. Only the lookup leg passes a source budget; every other
  // caller (search_memories) keeps today's path byte for byte. The local FTS search starts NOW, beside
  // the read-through, so a read-through that misses the budget still answers from this box's brain.
  const sourceTimeoutMs = Number(options.sourceTimeoutMs) > 0 ? Number(options.sourceTimeoutMs) : 0;
  if (!_local && sourceTimeoutMs && memoryLocalFirst.localFirstEnabled()) {
    return localFirstMemorySearch({ query, limit, filters, hybrid, terms, embeddingTimeoutMs, plugins }, sourceTimeoutMs);
  }
  // On a configured non-primary this IS the answer (home RAW search + local plugin fanout); null on a local machine and inside the internal home-read context. The re-entrant `_local` call is the home-refusal fallback.
  // The "two-argument pass-through" — the caller's budget (as the fan-out `deadlineMs`)
  // and `options.signal` both reach `remoteMemorySearch`. Callers passing neither (search_memories)
  // send `{ deadlineMs: undefined, signal: undefined }`, which is today's fixed 8,000 ms and no signal.
  const readThrough = _local ? null : await S.populationReadthrough.remoteMemorySearch({ query, limit, filters, hybrid, terms, embeddingTimeoutMs, plugins }, require('../../lib/plugin-search-fanout'), S.currentStateMemory.isStatePair, () => searchMemdaMemories({ query, limit, filters, hybrid, terms, embeddingTimeoutMs, plugins }, true), { deadlineMs: sourceTimeoutMs || undefined, signal: options.signal });
  if (readThrough) return readThrough;
  // Context mode: the lexical + recall-hint legs already collapse a matched lineage to its
  // CURRENT eligible state inside SQL. The vector and plugin legs expose no such prefilter, so they
  // are NOT attempted here — fusing post-filtered KNN/provider hits would let an archived or
  // superseded row back in as if it were the session's state. No timeout is raised either way.
  const contextState = filters.current_state === true;
  const base = safeBrainSearchMemories({ query, limit, terms, ...filters });
  let triggerResults = [];
  try {
    triggerResults = S.brain.searchMemoryRecallHints({ query, limit, terms, ...filters }) || [];
  } catch { /* expected: memory recall-hint search — throws on a brain without the memories_recall_hints_fts table (older schema) or on an FTS5 syntax rejection of the query; the base FTS results are still returned */ }
  const seen = new Set();
  let results = [...triggerResults, ...base.results].filter((memory) => {
    const key = String(memory?.id || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, Math.max(1, Number(limit) || 50));
  let vectorSearchUsed = false;
  const vectorStatus = { attempted: false, ok: true, reason: '', error: '' };

  if (!contextState && base.source.ok && hybrid && S._embeddings && S._embeddings.isAvailable()) {
    vectorStatus.attempted = true;
    try {
      const cacheEnabled = S.queryEmbedCacheEnabled();
      const cachedEmb = cacheEnabled ? S.getCachedQueryEmbedding(query, S.queryEmbedModel(S._embeddings)) : null; // model-keyed
      let queryEmb;
      if (cachedEmb !== null) {
        // Cache hit: skip the deadline machinery entirely.
        queryEmb = cachedEmb;
      } else {
        queryEmb = await withMcpDeadline(
          () => S._embeddings.computeEmbedding(query),
          clampMilliseconds(embeddingTimeoutMs, DEFAULT_MCP_LOOKUP_EMBEDDING_TIMEOUT_MS, MAX_MCP_LOOKUP_TIMEOUT_MS),
          ({ duration_ms, timeout_ms }) => {
            vectorStatus.ok = false;
            vectorStatus.reason = 'memda_vector_search_timeout';
            vectorStatus.error = `Embedding search exceeded ${timeout_ms}ms`;
            vectorStatus.timed_out = true;
            vectorStatus.duration_ms = duration_ms;
            vectorStatus.timeout_ms = timeout_ms;
            return null;
          }
        );
        if (queryEmb != null && cacheEnabled) S.setCachedQueryEmbedding(query, queryEmb, S.queryEmbedModel(S._embeddings));
      }
      if (queryEmb) {
        const vectorResults = S._embeddings.searchSimilarMemories(queryEmb, limit);
        if (vectorResults.length > 0) {
          results = S._embeddings.reciprocalRankFusion(results, vectorResults, limit);
          vectorSearchUsed = true;
        }
      }
    } catch (err) {
      const failure = classifySourceError(err, 'memda_vector_search_failed');
      vectorStatus.ok = false;
      vectorStatus.reason = failure.reason;
      vectorStatus.error = failure.error;
    }
  }

  // Plugin memory-search providers are fused in beside the brain/vector rows; the session-search path passes `plugins: false`, so a provider is never consulted there.
  const plugin = plugins ? await require('../../lib/plugin-search-fanout').searchPluginProviders({ query, limit, filters }) : { results: [], sources: {}, gaps: [] };
  // Generic provider rows ARE fused in context mode (plugin retrieval semantics are unchanged);
  // ONLY a journal/diary state pair is withheld, because a provider row carries no proven lineage head
  // — its latest eligible state cannot be resolved here, so it must never masquerade as current state.
  const pluginResults = contextState
    ? plugin.results.filter((memory) => !S.currentStateMemory.isStatePair(memory))
    : plugin.results;
  results = require('../../lib/plugin-search-fanout').fusePluginResults(results, pluginResults, limit);
  return {
    results,
    vector_search_used: vectorSearchUsed,
    pluginSources: plugin.sources,
    pluginGaps: plugin.gaps,
    source: sourceStatus('memda-memory', {
      ...base.source,
      count: results.length,
      vector: vectorStatus,
    }),
  };
}

// Run the local search and the read-through together, then give the
// read-through the WHOLE source budget. `readThrough` wins → its result is returned UNCHANGED
// (byte-equal to today). The budget elapses first → the local result is returned, marked
// partial with a `home_read_late` gap. `remoteMemorySearch` resolving `null` means this
// machine is local, so the local result is the ordinary answer with no partial marker. Extracted
// WHOLE so `searchMemdaMemories` stays a thin dispatcher.
async function localFirstMemorySearch(args, sourceTimeoutMs) {
  const startedAt = Date.now();
  const localPromise = searchMemdaMemories(args, true);
  // Shadow handler: the local answer is awaited below only when the read-through is late; when the
  // read-through answers first this promise's rejection (a failing plugin fan-out) must not surface.
  localPromise.catch(() => { /* expected: the read-through answered first, so the eager local answer is discarded */ });
  // The caller's budget (minus the merge reserve) AND an abort signal reach the fan-out, so
  // the member legs stop at the same deadline the race enforces. A late read-through is aborted, never
  // left dialling after the local answer has replaced it.
  const ac = new AbortController();
  const readThroughPromise = S.populationReadthrough.remoteMemorySearch(args, require('../../lib/plugin-search-fanout'), S.currentStateMemory.isStatePair, () => localPromise, { deadlineMs: sourceTimeoutMs - FANOUT_MERGE_RESERVE_MS, signal: ac.signal });
  const raced = await memoryLocalFirst.raceReadThrough(readThroughPromise, sourceTimeoutMs);
  if (raced.answered) {
    if (raced.value) return raced.value;
    return localPromise; // this machine is local: today's local path, no partial marker
  }
  ac.abort(); // the read-through missed the budget: tear down its fan-out, then answer locally
  return memoryLocalFirst.markLocalAnswerLate(await localPromise, { timeoutMs: sourceTimeoutMs, durationMs: Date.now() - startedAt });
}

function evidenceFromMemory(memory, aspect, authorship = null) {
  const { author, ai_assisted } = authorship || S.memoryAuthorshipOf(memory);
  return {
    kind: 'memory',
    aspect,
    id: memory.id,
    source: memory.source,
    source_id: memory.source_id,
    memory_type: memory.memory_type,
    timestamp: memory.timestamp,
    author, ai_assisted,
    snippet: compactSnippet(memory.content),
  };
}

function evidenceFromKnowledge(row, aspect) {
  return {
    kind: 'knowledge',
    aspect,
    id: row.id,
    category: row.category,
    subject: row.subject,
    predicate: row.predicate,
    object: compactSnippet(row.object, 220),
    confidence: row.confidence,
    timestamp: row.last_confirmed || row.first_seen || '',
  };
}

function profileAspectEvidence(aspect, limit) {
  const seen = new Set();
  const rows = [];
  const addMemory = (memory) => {
    const authorship = S.memoryAuthorshipOf(memory);
    // communication_style describes how the OWNER writes — other participants' words,
    // assistant output and derived artifacts are not owner-voice evidence (owner_instruction too).
    if (aspect === 'communication_style' && authorship.author !== 'owner') return;
    const key = `m:${memory.id || memory.source_id || memory.content}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(evidenceFromMemory(memory, aspect, authorship));
  };
  const addKnowledge = (row) => {
    const key = `k:${row.id || `${row.subject}:${row.predicate}:${row.object}`}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(evidenceFromKnowledge(row, aspect));
  };

  for (const query of S.PROFILE_ASPECT_QUERIES[aspect] || []) {
    if (rows.length >= limit) break;
    const memorySearch = safeBrainSearchMemories({ query, limit: Math.max(limit, 4) });
    for (const memory of memorySearch.results) {
      addMemory(memory);
      if (rows.length >= limit) break;
    }
  }

  if (aspect === 'preferences') {
    try {
      for (const row of S.brain.findKnowledge({ category: 'preference', status: 'active', limit, orderBy: 'confidence DESC' })) {
        addKnowledge(row);
        if (rows.length >= limit) break;
      }
    } catch { /* expected: findKnowledge(category:preference) for the preferences aspect — throws on a brain without the knowledge table; the memory rows already added above are still returned */ }
  }

  return rows.slice(0, limit);
}

function buildUserProfile(args = {}) {
  // This is an MCP *read* tool, so it may be the first caller in a fresh process — the
  // owner-name read below used to be the process's first brain touch and threw
  // "Database not initialized. Call initDb() first." Open the read connection the same way every
  // other MCP read tool does (ensureMcpBrainReadDb -> brain.ensureDb on a closed brain).
  S.ensureMcpBrainReadDb();
  const limit = clampLimit(args.limit, 6, 20);
  const aspects = normalizeAspects(args.aspects);
  const profile = {
    owner: '',
    aspects: {},
    evidence: [],
    updated_at: new Date().toISOString(),
  };

  try {
    profile.owner = S.brain.getOwnerName?.() || S.brain.getOwner?.('name') || '';
  } catch (err) {
    // REPORT: the owner name is one field of an aspect profile; an unreadable owner row (older
    // brain, or a store the read connection cannot serve) must not blank the whole answer. The
    // caller gets owner:'' plus this diagnostic instead of a thrown error.
    profile.diagnostics = [{ code: 'profile_owner_unavailable', detail: String(err?.message || err) }];
  }
  for (const aspect of aspects) {
    // personal_facts is a bounded slot read, not keyword
    // evidence. It is the one aspect whose body is not PROFILE_ASPECT_QUERIES.
    if (aspect === 'personal_facts') continue;
    const evidence = profileAspectEvidence(aspect, limit);
    profile.aspects[aspect] = {
      evidence_count: evidence.length,
      signals: evidence.slice(0, 3).map(item => item.snippet || item.object || '').filter(Boolean),
    };
    profile.evidence.push(...evidence);
  }

  if (aspects.includes('personal_facts')) {
    profile.personal_facts = readPersonalFactsAspect();
    profile.aspects.personal_facts = profile.personal_facts;
  }

  return profile;
}

// The typed slot read, shaped for the tool result. The primitive
// already returns `{ owner, slots, missing, scanned }`; the aspect carries `{ slots, missing }`.
// Values go to the caller (a pull surface); they are never logged here.
function readPersonalFactsAspect() {
  try {
    const profile = S.brain.readOwnerProfile();
    return { slots: profile.slots, missing: profile.missing, scanned: profile.scanned };
  } catch (err) {
    // REPORT: a brain without the knowledge table (or an unreadable owner row) yields an empty,
    // typed aspect instead of blanking the whole profile — same disposition as profile_owner_unavailable.
    return { slots: [], missing: [], scanned: 0, diagnostics: [{ code: 'personal_facts_unavailable', detail: String(err?.message || err) }] };
  }
}

function routeConfidence(route) {
  const names = new Set((route.matched || []).map(match => match.name));
  if (names.has('explicit_memda') || names.has('prior_context') || names.has('session_context') || names.has('person_lookup') || names.has('self_profile') || names.has('self_facts')) return 'high';
  if (names.has('work_memory')) return 'medium';
  if (route.route === 'public_or_current_fact' || route.route === 'live_source_or_action') return 'high';
  return route.should_use_memda ? 'medium' : 'low';
}

function shouldIncludeProfile(route, args) {
  if (args.include_profile === false) return false;
  const names = new Set((route.matched || []).map(match => match.name));
  return Boolean(route.should_use_memda && (
    names.has('self_profile')
    || names.has('work_memory')
    || names.has('person_lookup')
    || names.has('explicit_memda')
  ));
}

// `renderPromptContext` + its line helpers now live in the pure, dependency-free
// `context/mcp-memory-context.js` seam (required above) -- the same function this file used to
// hold inline, plus retrieved-knowledge rendering, defensive provenance parsing and
// wrapper-reserving budget arithmetic.

async function buildContextHint(args = {}, context = {}) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('query is required');
  const route = routeWall.routeMemdaQuery(query, { context: args.context });
  const ownerHint = S.writingTools.ownerProseHint(args, route); if (ownerHint) return ownerHint; // (pack render lives in memory/writing-pack.js)
  const mustUseMemda = Boolean(route.should_use_memda || args.force_memory);
  const mode = String(args.mode || 'preflight').toLowerCase();
  const budget = clampLimit(args.budget || 1800, 1800, 8000);
  const recommendedTools = [
    ...new Set([...(route.primary_tools || []), ...(route.secondary_tools || [])]
      .filter(tool => typeof tool === 'string' && !tool.includes('again'))),
  ];

  let compactProfile = null; let profileLeg = null;
  if (shouldIncludeProfile(route, args)) {
    profileLeg = await S.populationReadthrough.profileLeg({
      aspects: route.matched?.some(match => match.name === 'self_profile')
        ? ['communication_style', 'work_patterns', 'leadership_style', 'preferences']
        : ['preferences', 'communication_style', 'work_patterns'],
      limit: mode === 'full' ? 8 : 4,
    }, (profileArgs) => buildUserProfile(profileArgs));
    compactProfile = profileLeg.profile;
  }

  let lookup = null;
  if (mustUseMemda && args.include_lookup !== false) {
    lookup = await lookupMemdaContext({
      query,
      context: args.context,
      limit: mode === 'full' ? 8 : 4,
      force_memory: args.force_memory,
      include_sessions: true,
      include_memories: true,
      include_entities: true,
    });
  }

  let promptContext = mustUseMemda
    ? S.renderPromptContext({ route, profile: compactProfile, lookup, budget })
    : '';

  // When the caller has a CTM session id, one landing line is appended if that
  // session has a NON-terminal job. The probe has a hard 300 ms budget (inside landingHintForCaller);
  // on timeout/refusal/unreachable CTM the line is omitted and `sources.landing.ok === false`. With
  // no caller session, or no job, nothing is added -- no `sources.landing` key (byte-identical to
  // the earlier hint).
  const callerSessionId = S.callerLandingSessionId(args, context);
  const landingHint = await S.landingHintForCaller(S.ctmContextClient, callerSessionId);
  const sources = {
    profile: { included: Boolean(compactProfile), evidence_count: compactProfile?.evidence?.length || 0, readThrough: profileLeg ? profileLeg.readThrough : null },
    lookup: lookup?.sources || null,
  };
  let landingLine = '';
  if (landingHint) {
    if (landingHint.ok === false) {
      sources.landing = { ok: false, error: landingHint.error };
    } else if (landingHint.line) {
      landingLine = landingHint.line;
      promptContext = promptContext ? `${promptContext}\n${landingLine}` : landingLine;
      sources.landing = { ok: true };
    }
  }

  return {
    route,
    confidence: routeConfidence(route),
    must_use_memda_before_answer: mustUseMemda,
    should_inject_context: Boolean((mustUseMemda && promptContext) || landingLine),
    recommended_tools: recommendedTools,
    skipped_reason: mustUseMemda ? '' : route.reason,
    compact_profile: compactProfile,
    lookup,
    prompt_context: promptContext,
    sources,
  };
}

function toolListUsedMemda(usedTools = []) {
  return (Array.isArray(usedTools) ? usedTools : [])
    .some(tool => /^memda_|^mcp__(?:memda)|search_memories|ask_memda|entity_search|knowledge_query/i.test(String(tool || '')));
}

// The owner_prose route publishes as the owner, so the turn is not finished until
// `memda_writing_check` ran on the draft. This is a WARNING for the caller (the hard deny is the sink
// gate) and it is only meaningful when the caller actually reported its tools — an absent
// `used_tools` is "unknown", never "none ran".
function usedWritingCheck(usedTools = []) {
  return (Array.isArray(usedTools) ? usedTools : [])
    .some(tool => String(tool || '').endsWith('memda_writing_check'));
}

function isOwnerProseRoute(route) {
  if (!route || typeof route !== 'object') return false;
  return route.route === 'draft_as_owner' || route.route_label === 'owner_prose';
}

function answerShowsMemoryMiss(answer) {
  const text = String(answer || '').toLowerCase();
  return /\b(can't|cannot|couldn't|do not|don't)\s+(access|know|see|retrieve)\b/.test(text)
    || /\bi (only|just) (know|have) (the )?(current|visible) (chat|conversation|context)\b/.test(text)
    || /\bsearched (online|the web|google)\b/.test(text);
}

function buildPostflightCheck(args = {}) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('query is required');
  const preflight = args.preflight && typeof args.preflight === 'object' ? args.preflight : null;
  const route = preflight?.route || routeWall.routeMemdaQuery(query, { context: args.context });
  const shouldUseMemda = Boolean(preflight?.must_use_memda_before_answer || route.should_use_memda);
  const usedMemda = Boolean(args.used_memda || toolListUsedMemda(args.used_tools) || preflight?.context_was_injected);
  const warnings = [];

  if (shouldUseMemda && !usedMemda) {
    warnings.push('Memda context was required by routing, but no Memda tool use or injected context was observed.');
  }
  if (shouldUseMemda && answerShowsMemoryMiss(args.answer)) {
    warnings.push('The answer appears to claim missing private context or to substitute public search for Memda memory.');
  }
  // On the owner_prose route the draft must have gone through the writing check before
  // it was published in the owner's voice. Reported only when the caller told us which tools ran.
  if (isOwnerProseRoute(route) && Array.isArray(args.used_tools) && !usedWritingCheck(args.used_tools)) {
    warnings.push('This turn is owner prose: run memda_writing_check on the draft before publishing it as the owner.');
  }

  const missed = warnings.length > 0;
  return {
    status: missed ? 'warning' : 'pass',
    missed_memda: missed,
    should_flag: missed,
    warnings,
    evidence: {
      route: route.route,
      should_use_memda: shouldUseMemda,
      used_memda: usedMemda,
      matched: route.matched || [],
      answer_checked: Boolean(args.answer),
    },
    recommendation: missed
      ? 'Re-run the turn with memda_context_hint or memda_lookup_context before answering.'
      : 'No Memda routing miss detected.',
  };
}

function inferEntityName(query) {
  const text = String(query || '').trim();
  // End-anchored question patterns (case-insensitive): the whole tail is the name.
  for (const pattern of [
    /\bdo you know\s+(.+?)[?.!]?$/i,
    /\bwho is\s+(.+?)[?.!]?$/i,
    /\bwhat is\s+(.+?)'s role[?.!]?$/i,
    /\bwhat is the role of\s+(.+?)[?.!]?$/i,
  ]) {
    const match = text.match(pattern);
    if (match?.[1]) {
      return match[1].replace(/^["']|["']$/g, '').trim();
    }
  }
  // Mid-sentence references to a proper-noun name (1-3 capitalized words), e.g.
  // "search history about Alex Example", "write Alex Example's garden note",
  // "a note for Alex Example". Case-sensitive so it keys on the capitalized name.
  const NAME = "([A-Z][\\w.-]*(?:\\s+[A-Z][\\w.-]*){0,2})";
  for (const pattern of [
    new RegExp("\\b(?:note|message|email|card|memo)\\s+(?:to|for|about)\\s+" + NAME),
    new RegExp("\\babout\\s+" + NAME),
    new RegExp("\\bfor\\s+" + NAME + "(?:'s)?\\b"),
    new RegExp(NAME + "'s\\b"),
  ]) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function searchEntitiesForContext(name, limit) {
  const results = [];
  const exact = S.brain.findEntity(name);
  if (exact) results.push(exact);
  if (results.length === 0) {
    const fuzzy = S.brain.findEntityFuzzy(name);
    if (fuzzy) results.push(fuzzy);
  }
  if (results.length === 0) {
    const lower = String(name || '').toLowerCase();
    results.push(...S.brain.listEntities({ limit }).filter(entity =>
      String(entity.canonical_name || '').toLowerCase().includes(lower)
    ));
  }
  return results.slice(0, limit).map(entity => ({
    id: entity.id,
    name: entity.canonical_name,
    type: entity.entity_type,
    aliases: entity.aliases,
  }));
}

function safeSearchEntitiesForContext(name, limit) {
  try {
    S.ensureMcpBrainReadDb();
    const results = searchEntitiesForContext(name, limit);
    return {
      ok: true,
      source: 'memda-entities',
      results,
      count: results.length,
    };
  } catch (err) {
    const failure = classifySourceError(err, 'memda_entity_search_failed');
    return {
      ...failure,
      source: 'memda-entities',
      results: [],
      count: 0,
    };
  }
}

function clampLimit(value, fallback, max) {
  const n = Number(value || fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

function clampMilliseconds(value, fallback, max = MAX_MCP_LOOKUP_TIMEOUT_MS) {
  const n = Number(value || fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 25), max);
}

function lookupSourceTimeouts(args = {}) {
  const source = clampMilliseconds(
    args.source_timeout_ms || process.env.MEMDA_MCP_LOOKUP_SOURCE_TIMEOUT_MS,
    DEFAULT_MCP_LOOKUP_SOURCE_TIMEOUT_MS
  );
  return {
    source,
    context_pack: Math.min(source, clampMilliseconds(
      args.context_pack_timeout_ms || process.env.MEMDA_MCP_LOOKUP_CONTEXT_PACK_TIMEOUT_MS,
      DEFAULT_MCP_LOOKUP_CONTEXT_PACK_TIMEOUT_MS
    )),
    embedding: Math.min(source, clampMilliseconds(
      args.embedding_timeout_ms || process.env.MEMDA_MCP_LOOKUP_EMBEDDING_TIMEOUT_MS,
      DEFAULT_MCP_LOOKUP_EMBEDDING_TIMEOUT_MS
    )),
  };
}

async function withMcpDeadline(factory, timeoutMs, fallbackFactory) {
  const startedAt = Date.now();
  const timeout = clampMilliseconds(timeoutMs, DEFAULT_MCP_LOOKUP_SOURCE_TIMEOUT_MS);
  let timer;
  const timedOut = Symbol('mcp_deadline_timeout');
  const task = Promise.resolve().then(factory);
  task.catch(() => { /* expected: shadow rejection handler — the same task is raced below and its rejection is surfaced there; this only prevents an unhandled-rejection when the deadline wins and the late rejection lands after the race settled */ });
  let raced;
  try {
    raced = await Promise.race([
      task,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(timedOut), timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (raced !== timedOut) {
    return raced;
  }
  return fallbackFactory({
    duration_ms: Date.now() - startedAt,
    timeout_ms: timeout,
  });
}

function formatMemoryResult(memory) {
  const { author, ai_assisted } = S.memoryAuthorshipOf(memory);
  return {
    id: memory.id,
    source: memory.source,
    source_id: memory.source_id,
    memory_type: memory.memory_type,
    content: memory.content,
    timestamp: memory.timestamp,
    author, ai_assisted,
    // A fan-out row names the members that served it; keep it so a reader
    // can tell a coordinator/peer row from a local one.
    ...(Array.isArray(memory.served_by) ? { served_by: memory.served_by } : {}),
  };
}

function stripRank(item) {
  if (!item || typeof item !== 'object') return item;
  const { rank, ...rest } = item;
  return rest;
}

async function safeCtmSessionContext(args) {
  try {
    return await S.ctmContextClient.getSessionContext(args);
  } catch (err) {
    return { ok: false, source: 'ctm-db', sessions: [], messages: [], reason: err.message };
  }
}

async function safeCtmContextPack(args) {
  try {
    return await S.ctmContextClient.buildContextPack(args);
  } catch (err) {
    return { ok: false, source: 'ctm-db', sessions: [], messages: [], reason: err.message };
  }
}
exports.lookupMemdaContext = lookupMemdaContext;
exports.normalizeAspects = normalizeAspects;
exports.compactSnippet = compactSnippet;
exports.classifySourceError = classifySourceError;
exports.sourceStatus = sourceStatus;
exports.safeBrainSearchMemories = safeBrainSearchMemories;
exports.searchMemdaMemories = searchMemdaMemories;
exports.evidenceFromMemory = evidenceFromMemory;
exports.evidenceFromKnowledge = evidenceFromKnowledge;
exports.profileAspectEvidence = profileAspectEvidence;
exports.buildUserProfile = buildUserProfile;
exports.routeConfidence = routeConfidence;
exports.shouldIncludeProfile = shouldIncludeProfile;
exports.buildContextHint = buildContextHint;
exports.toolListUsedMemda = toolListUsedMemda;
exports.answerShowsMemoryMiss = answerShowsMemoryMiss;
exports.buildPostflightCheck = buildPostflightCheck;
exports.inferEntityName = inferEntityName;
exports.searchEntitiesForContext = searchEntitiesForContext;
exports.safeSearchEntitiesForContext = safeSearchEntitiesForContext;
exports.clampLimit = clampLimit;
exports.clampMilliseconds = clampMilliseconds;
exports.lookupSourceTimeouts = lookupSourceTimeouts;
exports.withMcpDeadline = withMcpDeadline;
exports.formatMemoryResult = formatMemoryResult;
exports.stripRank = stripRank;
exports.safeCtmSessionContext = safeCtmSessionContext;
exports.safeCtmContextPack = safeCtmContextPack;
