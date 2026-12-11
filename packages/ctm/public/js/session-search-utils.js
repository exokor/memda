'use strict';

(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.SessionSearchUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  // Dual Node/browser load: under Node (tests/CLI) `require` resolves the
  // vendored stemmer module directly; in the browser it is loaded first via
  // a <script src="porter-stemmer.js"> tag (see public/index.html and
  // public/m/index.html) and hangs off `root.PorterStemmer`.
  const PorterStemmer = typeof require === 'function' ? require('./porter-stemmer') : root.PorterStemmer;
  // The one command-to-agent rule: the same UMD module the server re-exports. Under
  // Node it is `require`d; in the browser it is loaded first via <script src="js/agent-command.js">
  // (see public/index.html and public/m/index.html) and hangs off `root.CtmAgentCommand`.
  const AgentCommand = typeof require === 'function' ? require('./agent-command') : root.CtmAgentCommand;

  const SESSION_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig;
  const SEARCH_WRAP_RE = /^[\s"'`“”‘’]+|[\s"'`“”‘’,.;:!?)}\]]+$/g;

  function stripSearchWrapping(value) {
    return String(value || '').trim().replace(SEARCH_WRAP_RE, '').trim();
  }

  function normalizeSearchText(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/(^|[\s([{])[$/]+(?=[a-z0-9_-])/g, '$1')
      .replace(/\s+/g, ' ');
  }

  function normalizeSearchValue(value) {
    return normalizeSearchText(stripSearchWrapping(value));
  }

  const TITLE_EDGE_QUOTES_RE = /^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g;
  const TITLE_TRAILING_PUNCTUATION_RE = /[\s,.;:!?)}\]]+$/g;

  function normalizeTitleForCompare(value) {
    return String(value || '')
      .normalize('NFKC')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(TITLE_EDGE_QUOTES_RE, '')
      .replace(/^[$/]+/, '')
      .replace(TITLE_TRAILING_PUNCTUATION_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Graded title-similarity primitive. `titleMatchClass` below delegates to this so
  // there is exactly one place that decides how a title relates to a query;
  // it wires the grade (not just the class) into ordering.
  const TITLE_GRADE = Object.freeze({
    EXACT: 'exact',
    STEM_EXACT: 'stem-exact',
    WORD: 'word',
    PREFIX: 'prefix',
    CONTAINS: 'contains',
    PARTIAL: 'partial',
    NONE: 'none',
  });

  const TITLE_GRADE_RANK = Object.freeze({
    exact: 6,
    'stem-exact': 5,
    word: 4,
    prefix: 3,
    contains: 2,
    partial: 1,
    none: 0,
  });

  const TITLE_GRADE_BASE = Object.freeze({
    exact: 1.00,
    'stem-exact': 0.90,
    word: 0.60,
    prefix: 0.40,
    contains: 0.20,
    partial: 0.00,
    none: 0,
  });

  const TITLE_SCORE_WEIGHTS = Object.freeze({
    COVERAGE: 0.15,
    POSITION: 0.04,
    MIN_PREFIX_LEN: 2,
    STEM_MIN_LEN: 4,
  });

  // A token is compared raw (never stemmed) when stemming it would be
  // unsafe or meaningless: it carries path/identifier punctuation or a
  // digit (session ids, branch names, file paths, versions), or it is too
  // short for the Porter algorithm's own suffix rules to apply reliably.
  const STEM_EXEMPT_TOKEN_RE = /[/\-._0-9]/;

  function isStemExemptToken(token) {
    return STEM_EXEMPT_TOKEN_RE.test(token) || token.length < TITLE_SCORE_WEIGHTS.STEM_MIN_LEN;
  }

  function titleTokenForm(token) {
    return isStemExemptToken(token) ? token : PorterStemmer.stem(token);
  }

  function rawTitleTokenMultiset(normalizedValue) {
    return normalizedValue ? normalizedValue.split(/\s+/).filter(Boolean) : [];
  }

  // Slash and backslash are component boundaries
  // for the non-exact evidence grades, so "resume/hung" contributes whole-word
  // evidence for "resume" instead of one stem-exempt token. Hyphens,
  // underscores, dots and digits stay inside a component. Contract: ordered
  // string[], duplicates and order retained, no empty strings. The raw
  // whitespace representation above is deliberately NOT changed -- it still
  // decides the exact / stem-exact / legacy-command branches.
  function titleComponentTokens(normalizedValue) {
    return String(normalizedValue || '').split(/[\s/\\]+/u).filter(Boolean);
  }

  const TITLE_GRADE_NONE_RESULT = Object.freeze({
    grade: TITLE_GRADE.NONE,
    rank: TITLE_GRADE_RANK.none,
    coverage: 0,
    position: 0,
    score: 0,
    matchedTitleTokens: 0,
    titleTokens: 0,
    queryTokens: 0,
  });

  function titleMatchGrade(title, query, opts) {
    const normalizedTitle = normalizeTitleForCompare(title);
    const normalizedQuery = normalizeTitleForCompare(query);
    if (!normalizedTitle || !normalizedQuery) return TITLE_GRADE_NONE_RESULT;

    const isExact = normalizedTitle === normalizedQuery
      || (opts && Array.isArray(opts.phrases)
        ? opts.phrases.some(phrase => normalizedTitle === normalizeTitleForCompare(phrase))
        : false);

    const titleToks = rawTitleTokenMultiset(normalizedTitle);
    const queryToks = rawTitleTokenMultiset(normalizedQuery);
    const titleTokenCount = titleToks.length;
    const queryTokenCount = queryToks.length;

    if (isExact) {
      return {
        grade: TITLE_GRADE.EXACT,
        rank: TITLE_GRADE_RANK.exact,
        coverage: 1,
        position: 1,
        score: TITLE_GRADE_BASE.exact + TITLE_SCORE_WEIGHTS.COVERAGE + TITLE_SCORE_WEIGHTS.POSITION,
        matchedTitleTokens: titleTokenCount,
        titleTokens: titleTokenCount,
        queryTokens: queryTokenCount,
      };
    }

    const titleForms = titleToks.map(titleTokenForm);
    const queryForms = queryToks.map(titleTokenForm);

    const sortedTitleForms = [...titleForms].sort();
    const sortedQueryForms = [...queryForms].sort();
    const multisetEqual = sortedTitleForms.length === sortedQueryForms.length
      && sortedTitleForms.every((form, index) => form === sortedQueryForms[index]);
    // Legacy rule preserved verbatim: a title that opens with `$`/`/` (a
    // command or path-flavoured title) whose first raw token equals the
    // whole normalized query counts as a stem-exact ("near") match, even
    // when the title carries extra trailing tokens.
    const legacyLeadingCommandMatch = /^\s*[$/]/.test(String(title || ''))
      && titleToks[0] === normalizedQuery;

    if (multisetEqual || legacyLeadingCommandMatch) {
      return {
        grade: TITLE_GRADE.STEM_EXACT,
        rank: TITLE_GRADE_RANK['stem-exact'],
        coverage: 1,
        position: 1,
        score: TITLE_GRADE_BASE['stem-exact'] + TITLE_SCORE_WEIGHTS.COVERAGE + TITLE_SCORE_WEIGHTS.POSITION,
        matchedTitleTokens: titleTokenCount,
        titleTokens: titleTokenCount,
        queryTokens: queryTokenCount,
      };
    }

    // Only after both raw equality branches have failed do the
    // evidence grades run, and they run on separator components (the same
    // helper for title and query) rather than on the raw whitespace tokens.
    // Component arrays keep repetition and order; the score denominator is the
    // component count only, never raw tokens plus components.
    const titleComponents = titleComponentTokens(normalizedTitle);
    const queryComponents = titleComponentTokens(normalizedQuery);
    if (!titleComponents.length || !queryComponents.length) return TITLE_GRADE_NONE_RESULT;

    const componentCount = titleComponents.length;
    const queryComponentCount = queryComponents.length;
    const titleComponentForms = titleComponents.map(titleTokenForm);
    const queryComponentForms = queryComponents.map(titleTokenForm);

    const minPrefixLen = TITLE_SCORE_WEIGHTS.MIN_PREFIX_LEN;
    const wordHit = (queryForm) => titleComponentForms.includes(queryForm);
    const prefixHit = (queryTok) => queryTok.length >= minPrefixLen
      && titleComponents.some(t => t.startsWith(queryTok));
    const containsHit = (queryTok) => titleComponents.some(t => t.includes(queryTok));

    const wordAll = queryComponentForms.every(wordHit);
    const prefixAll = !wordAll && queryComponents.every(prefixHit);
    const containsAll = !wordAll && !prefixAll && queryComponents.every(containsHit);

    let grade;
    let matchTest;
    if (wordAll) {
      grade = TITLE_GRADE.WORD;
      matchTest = (token, form) => queryComponentForms.includes(form);
    } else if (prefixAll) {
      grade = TITLE_GRADE.PREFIX;
      matchTest = (token) => queryComponents.some(q => q.length >= minPrefixLen && token.startsWith(q));
    } else if (containsAll) {
      grade = TITLE_GRADE.CONTAINS;
      matchTest = (token) => queryComponents.some(q => token.includes(q));
    } else {
      const anyPartial = queryComponents.some((queryTok, index) => (
        wordHit(queryComponentForms[index]) || prefixHit(queryTok) || containsHit(queryTok)
      ));
      grade = anyPartial ? TITLE_GRADE.PARTIAL : TITLE_GRADE.NONE;
      matchTest = (token, form) => queryComponentForms.includes(form)
        || queryComponents.some(q => (q.length >= minPrefixLen && token.startsWith(q)) || token.includes(q));
    }

    let matchedTitleTokens = 0;
    let firstMatchedIndex = -1;
    if (grade !== TITLE_GRADE.NONE) {
      titleComponents.forEach((token, index) => {
        if (matchTest(token, titleComponentForms[index])) {
          matchedTitleTokens += 1;
          if (firstMatchedIndex === -1) firstMatchedIndex = index;
        }
      });
    }

    const coverage = componentCount ? matchedTitleTokens / componentCount : 0;
    const position = firstMatchedIndex === -1 ? 0 : 1 - (firstMatchedIndex / componentCount);
    const score = TITLE_GRADE_BASE[grade] + TITLE_SCORE_WEIGHTS.COVERAGE * coverage + TITLE_SCORE_WEIGHTS.POSITION * position;

    return {
      grade,
      rank: TITLE_GRADE_RANK[grade],
      coverage,
      position,
      score,
      matchedTitleTokens,
      titleTokens: componentCount,
      queryTokens: queryComponentCount,
    };
  }

  function titleMatchClass(title, query, opts) {
    const grade = titleMatchGrade(title, query, opts).grade;
    switch (grade) {
      case TITLE_GRADE.EXACT: return 'exact';
      case TITLE_GRADE.STEM_EXACT: return 'near';
      case TITLE_GRADE.WORD:
      case TITLE_GRADE.PREFIX:
      case TITLE_GRADE.CONTAINS:
      case TITLE_GRADE.PARTIAL:
        return 'contains';
      default:
        return 'none';
    }
  }

  const SEARCH_TIER = Object.freeze({
    ID: 100, // An exact session id is the strongest recovery signal.
    TITLE_EXACT: 95, // Exact and normalization-equivalent titles are known-item matches.
    TITLE_WORD: 94, // Every query token is a whole (stem-equal) title token: a known-item signal stronger than a two-term body hit.
    ID_PREFIX: 93, // An id-shaped query that is a prefix of a session id: below every title grade, level with explicit references.
    REFERENCE: 93, // Explicit links to a session outrank incidental body text.
    MESSAGE_STRONG: 92, // Multi-term body evidence outranks title substrings.
    TITLE: 90, // A title substring is useful but not an exact known-item match.
    MESSAGE: 80, // Ordinary message evidence follows all title evidence.
    FIRST_MESSAGE: 70, // The opening prompt is metadata, not a full-body match.
    PATH: 60, // Project and branch matches are navigational context.
    SEMANTIC: 40, // Semantic retrieval is broad recall evidence.
    OTHER: 30, // Attributed fields without an explicit contract stay below semantics.
    NONE: 0, // Unattributed candidates are deterministic tail results.
  });

  const ID_MATCH_SCORES = Object.freeze({
    EXACT: 120, // Legacy/local pre-sort score for an exact identity.
    PREFIX: 90, // Legacy/local pre-sort score for an id prefix; id-shaped queries only.
  });

  // A query is id-shaped when it is one token of an optional lowercase
  // provider label, then >= 6 hex chars, then optional hex groups.
  const ID_PREFIX_MIN_HEX = 6;
  const ID_SHAPED_QUERY_RE = /^(?:[a-z][a-z0-9]*-)?[0-9a-f]{6,}(?:-[0-9a-f]*)*$/;
  const ID_GRADE = Object.freeze({ EXACT: 'exact', PREFIX: 'prefix', NONE: 'none' });

  const SEARCH_LIKE_FIELD_WEIGHTS = Object.freeze({
    TITLE: 10, // Existing metadata-source pre-sort weight for titles.
    FIRST_MESSAGE: 5, // Existing metadata-source pre-sort weight for opening prompts.
    PATH: 2, // Existing metadata-source pre-sort weight for project and branch paths.
  });

  function sessionSearchTier(hit) {
    const field = String(hit && hit._matchField || '');
    const titleClass = String(hit && hit._titleMatchClass || '');
    if (field === 'session_id') {
      return hit && hit._idGrade === ID_GRADE.PREFIX ? SEARCH_TIER.ID_PREFIX : SEARCH_TIER.ID;
    }
    const isTitleHit = field === 'title' || Boolean(hit && hit._isExactTitle);
    const titleGrade = hit && hit._titleGrade;
    if (isTitleHit && typeof titleGrade === 'string') {
      switch (titleGrade) {
        case TITLE_GRADE.EXACT:
        case TITLE_GRADE.STEM_EXACT:
          return SEARCH_TIER.TITLE_EXACT;
        case TITLE_GRADE.WORD:
          return SEARCH_TIER.TITLE_WORD;
        case TITLE_GRADE.PREFIX:
        case TITLE_GRADE.CONTAINS:
        case TITLE_GRADE.PARTIAL:
          return SEARCH_TIER.TITLE;
        case TITLE_GRADE.NONE:
        default:
          // Fall through to the class-based fallback below.
          break;
      }
    }
    if (
      hit && hit._isExactTitle
      || field === 'title' && (titleClass === 'exact' || titleClass === 'near')
    ) return SEARCH_TIER.TITLE_EXACT;
    if (field === 'session_reference' || field === 'reference') return SEARCH_TIER.REFERENCE;
    if (field === 'message' && hit && hit._messageStrong) return SEARCH_TIER.MESSAGE_STRONG;
    if (field === 'title') return SEARCH_TIER.TITLE;
    if (field === 'message') return SEARCH_TIER.MESSAGE;
    if (field === 'firstMessage' || field === 'first_message') return SEARCH_TIER.FIRST_MESSAGE;
    if (field === 'project' || field === 'gitBranch' || field === 'path') return SEARCH_TIER.PATH;
    if (field === 'semantic') return SEARCH_TIER.SEMANTIC;
    return field ? SEARCH_TIER.OTHER : SEARCH_TIER.NONE;
  }

  function searchUpdatedAtMs(hit) {
    const explicit = Number(hit && (hit.updatedAtMs ?? hit._updatedAtMs));
    if (Number.isFinite(explicit)) return explicit;
    const parsed = Date.parse(String(hit && (hit.modifiedAt || hit.timestamp) || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function finiteSearchNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  const TITLE_RELEVANCE_TIERS = new Set([SEARCH_TIER.TITLE_EXACT, SEARCH_TIER.TITLE_WORD, SEARCH_TIER.TITLE]);
  const MESSAGE_RELEVANCE_TIERS = new Set([SEARCH_TIER.MESSAGE_STRONG, SEARCH_TIER.MESSAGE]);

  // Same-tier ordering key. Title tiers derive their relevance from the
  // grade primitive; every other source (message, id, path, semantic, …)
  // must have already written a finite `_relevance` onto the hit — the
  // fusion module (server side) is responsible for that, since it is the
  // only place `session-search-ranking.js` (which this file cannot require,
  // to avoid a cycle) can be reached. Hits with no `_relevance` and no title
  // grade sort as 0, same as today's untouched behavior.
  function searchRelevance(hit, plan) {
    void plan; // reserved for a future non-title relevance path; unused here.
    const explicit = Number(hit && hit._relevance);
    if (Number.isFinite(explicit)) return explicit;
    const tier = finiteSearchNumber(hit && hit._tier);
    const grade = hit && hit._titleGrade;
    if (TITLE_RELEVANCE_TIERS.has(tier) && typeof grade === 'string' && grade in TITLE_GRADE_BASE) {
      const coverage = finiteSearchNumber(hit && hit._titleCoverage);
      const position = finiteSearchNumber(hit && hit._titlePosition);
      return TITLE_GRADE_BASE[grade]
        + TITLE_SCORE_WEIGHTS.COVERAGE * coverage
        + TITLE_SCORE_WEIGHTS.POSITION * position;
    }
    return 0;
  }

  // Server order: tier, relevance, live (open session first), recency (updatedAt),
  // RRF _score, id. Recency outranks the RRF score so equally relevant sessions list newest
  // first (the fused score is a rank artifact, not a relevance signal).
  function compareSearchHits(a, b) {
    const tierDelta = finiteSearchNumber(b && b._tier) - finiteSearchNumber(a && a._tier);
    if (tierDelta) return tierDelta;
    const relevanceDelta = searchRelevance(b) - searchRelevance(a);
    if (relevanceDelta) return relevanceDelta;
    const liveDelta = (b && b._live === true ? 1 : 0) - (a && a._live === true ? 1 : 0);
    if (liveDelta) return liveDelta;
    const updatedDelta = searchUpdatedAtMs(b) - searchUpdatedAtMs(a);
    if (updatedDelta) return updatedDelta;
    const scoreDelta = finiteSearchNumber(b && b._score) - finiteSearchNumber(a && a._score);
    if (scoreDelta) return scoreDelta;
    const leftId = String(a && (a.sessionId || a.id) || '');
    const rightId = String(b && (b.sessionId || b.id) || '');
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  }

  // Desktop order: tier, title grade, _rankScore, recency, RRF _score, id.
  function compareRecentSearchHits(a, b) {
    const tierDelta = finiteSearchNumber(b && b._tier) - finiteSearchNumber(a && a._tier);
    if (tierDelta) return tierDelta;
    const gradeDelta = finiteSearchNumber(TITLE_GRADE_RANK[b && b._titleGrade])
      - finiteSearchNumber(TITLE_GRADE_RANK[a && a._titleGrade]);
    if (gradeDelta) return gradeDelta;
    const scoreDelta = finiteSearchNumber(b && b._rankScore) - finiteSearchNumber(a && a._rankScore);
    if (scoreDelta) return scoreDelta;
    const updatedDelta = searchUpdatedAtMs(b) - searchUpdatedAtMs(a);
    if (updatedDelta) return updatedDelta;
    const rrfDelta = finiteSearchNumber(b && b._score) - finiteSearchNumber(a && a._score);
    if (rrfDelta) return rrfDelta;
    const leftId = String(a && (a.sessionId || a.id) || '');
    const rightId = String(b && (b.sessionId || b.id) || '');
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  }

  function uniqueValues(values) {
    const seen = new Set();
    const out = [];
    for (const raw of values || []) {
      const value = String(raw || '').trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function safeDecodeSearchValue(value) {
    const raw = String(value || '');
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  function extractSessionIdsFromSearchValue(value) {
    const raw = String(value || '').trim();
    const unwrapped = stripSearchWrapping(raw);
    const variants = uniqueValues([raw, unwrapped, safeDecodeSearchValue(raw), safeDecodeSearchValue(unwrapped)]);
    const ids = [];
    for (const text of variants) {
      for (const match of text.matchAll(SESSION_ID_RE)) ids.push(match[0]);
      for (const match of text.matchAll(/(?:^|[?#&\s])(?:session|review)=([0-9a-f-]{36})(?=$|[&#\s"'`),.;:!?}])/ig)) {
        ids.push(match[1]);
      }
    }
    return uniqueValues(ids);
  }

  function parseSessionIdentityQuery(value) {
    const raw = String(value || '').trim();
    const unwrapped = stripSearchWrapping(raw);
    const decoded = safeDecodeSearchValue(unwrapped);
    const normalized = normalizeSearchText(unwrapped);
    const decodedNormalized = normalizeSearchText(decoded);
    const sessionIds = extractSessionIdsFromSearchValue(raw);
    const referenceNeedles = [];
    for (const id of sessionIds) {
      referenceNeedles.push(id, `session=${id}`, `#session=${id}`, `review=${id}`, `#review=${id}`);
    }
    if (decodedNormalized && decodedNormalized.includes('://')) referenceNeedles.push(decodedNormalized);
    return {
      raw,
      unwrapped,
      normalized,
      decoded,
      sessionIds,
      referenceNeedles: uniqueValues(referenceNeedles),
      looksLikeSessionIdentity: sessionIds.length > 0,
    };
  }

  function sessionIdentitySearchNeedles(query) {
    const parsed = parseSessionIdentityQuery(query);
    return uniqueValues([...parsed.sessionIds, parsed.normalized]);
  }

  function getSearchableSessionIds(session) {
    const rawIds = [
      session && session.sessionId,
      session && session.provisionalId,
      session && session.agentSessionId,
      session && session.agent_session_id,
    ];
    const agentSessionIds = session && (session.agentSessionIds || session.agent_session_ids);
    const agentSessionIdList = Array.isArray(agentSessionIds)
      ? agentSessionIds
      : String(agentSessionIds || '').split(',');
    rawIds.push(...agentSessionIdList);
    for (const agent of (session && Array.isArray(session.agentSessions) ? session.agentSessions : [])) {
      rawIds.push(agent && (agent.agentSessionId || agent.agent_session_id || agent.sessionId));
    }
    const seen = new Set();
    const ids = [];
    for (const raw of rawIds) {
      const value = String(raw || '').trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      ids.push(value);
    }
    return ids;
  }

  function rememberRecentSessionIdentities(index, session) {
    for (const id of getSearchableSessionIds(session)) index.set(id, session);
  }

  function findSessionIdentityMatch(index, session) {
    if (!index || !session) return null;
    for (const id of getSearchableSessionIds(session)) {
      const existing = index.get(id);
      if (existing) return existing;
    }
    return null;
  }

  function createSessionIdentityIndex(sessions) {
    const index = new Map();
    for (const session of sessions || []) rememberRecentSessionIdentities(index, session);
    return index;
  }

  function isNewerTime(candidate, current) {
    const candidateMs = Date.parse(String(candidate || ''));
    if (!Number.isFinite(candidateMs)) return false;
    const currentMs = Date.parse(String(current || ''));
    return !Number.isFinite(currentMs) || candidateMs > currentMs;
  }

  function mergeRecentSessionMetadata(target, source) {
    if (!target || !source) return target;

    if (Array.isArray(source.agentSessions) && source.agentSessions.length > 0) {
      const existing = new Set((Array.isArray(target.agentSessions) ? target.agentSessions : [])
        .map(agent => agent && (agent.agentSessionId || agent.agent_session_id || agent.sessionId))
        .filter(Boolean));
      if (!Array.isArray(target.agentSessions)) target.agentSessions = [];
      for (const agent of source.agentSessions) {
        const id = agent && (agent.agentSessionId || agent.agent_session_id || agent.sessionId);
        if (!id || existing.has(id)) continue;
        target.agentSessions.push(agent);
        existing.add(id);
      }
    }

    const sourceAgent = getRecentSessionAgentType(source);
    const targetAgent = getRecentSessionAgentType(target);
    if (sourceAgent && sourceAgent !== 'shell' && (!target.agent || targetAgent === 'shell')) {
      target.agent = sourceAgent;
    }

    for (const field of [
      'agentType',
      'provider',
      'agentSessionId',
      'provisionalId',
      'cmd',
      'launchCommand',
      'cwd',
      'project',
      'projectEntry',
      'firstMessage',
      'title',
      'aiTitle',
      'displayTitle',
      'gitBranch',
      'model',
      'modelProvider',
      'timestamp',
      'version',
      'jsonlPath',
    ]) {
      if (!target[field] && source[field]) target[field] = source[field];
    }

    if (isNewerTime(source.modifiedAt, target.modifiedAt)) target.modifiedAt = source.modifiedAt;
    if (isNewerTime(source.fileModifiedAt, target.fileModifiedAt)) target.fileModifiedAt = source.fileModifiedAt;
    if (source.isEmpty === false && target.isEmpty !== false) target.isEmpty = false;
    if ((source.userMsgCount || 0) > (target.userMsgCount || 0)) target.userMsgCount = source.userMsgCount;
    if ((source.fileSize || 0) > (target.fileSize || 0)) target.fileSize = source.fileSize;
    if (source.starred) target.starred = true;
    // Merge the ONE display field — a higher rank wins, then the newer titleUpdatedAt. A
    // rename (rank 50) therefore always beats a generated/provider title, whatever order the rows arrive.
    const sourceView = source.titleView || null;
    if (sourceView) {
      const targetView = target.titleView || null;
      const rank = Number(sourceView.rank) || 0;
      const targetRank = targetView ? (Number(targetView.rank) || 0) : -1;
      const newer = !targetView || isNewerTime(source.titleUpdatedAt || source.title_updated_at, target.titleUpdatedAt || target.title_updated_at);
      if (!targetView || rank > targetRank || (rank === targetRank && newer)) {
        target.titleView = sourceView;
        target.titleUpdatedAt = source.titleUpdatedAt || source.title_updated_at || target.titleUpdatedAt || '';
      }
    }
    if (source.userRenamed) target.userRenamed = true;
    return target;
  }

  function dedupeSessionCandidates(sessions) {
    const merged = [];
    const index = new Map();
    for (const raw of sessions || []) {
      const candidate = { ...raw };
      const existing = findSessionIdentityMatch(index, candidate);
      if (existing) {
        mergeRecentSessionMetadata(existing, candidate);
        continue;
      }
      merged.push(candidate);
      rememberRecentSessionIdentities(index, candidate);
    }
    return merged;
  }

  // Desktop-only intra-tier ordering for Recent Sessions. The tier comparator
  // runs first, so these bonuses can favor fresh or active rows without crossing
  // the server's semantic precedence boundary.
  const RECENT_RANK_CONSTANTS = Object.freeze({
    ACTIVE_BONUS: 0.03, // Same-tier bonus for a live/open session.
    RECENCY_BUCKETS: Object.freeze([
      Object.freeze([5 * 60 * 1000, 0.05]), // Touched within five minutes.
      Object.freeze([60 * 60 * 1000, 0.03]), // Touched within one hour.
      Object.freeze([24 * 60 * 60 * 1000, 0.015]), // Touched within one day.
      Object.freeze([7 * 24 * 60 * 60 * 1000, 0.005]), // Touched within one week.
    ]),
  });

  function recentRankRecencyBonus(updatedAtMs, nowMs) {
    const ms = Number(updatedAtMs);
    const now = Number(nowMs);
    if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(now)) return 0;
    const age = now - ms;
    if (age < 0) return RECENT_RANK_CONSTANTS.RECENCY_BUCKETS[0][1];
    for (const [maxAge, bonus] of RECENT_RANK_CONSTANTS.RECENCY_BUCKETS) {
      if (age <= maxAge) return bonus;
    }
    return 0;
  }

  // relevance: server-provided _relevance (or the locally computed equivalent
  // for local-only rows, via searchRelevance()). updatedAtMs:
  // recentSessionUpdatedAtMs(session). isActive: session is a live/open tab.
  // nowMs: clock (defaults to Date.now()). Desktop-only intra-tier ordering:
  // the tier comparator (compareRecentSearchHits) runs first and compares
  // _titleGrade rank before this score, so recency/active bonuses (<= 0.08)
  // can only reorder rows that already share a title grade.
  function compositeRecentSearchScore(opts) {
    const o = opts || {};
    const relevance = Number(o.relevance) || 0;
    const now = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now();
    return relevance
      + recentRankRecencyBonus(o.updatedAtMs, now)
      + (o.isActive ? RECENT_RANK_CONSTANTS.ACTIVE_BONUS : 0);
  }

  function isIdShapedQuery(query) {
    const q = normalizeSearchValue(query);
    if (!q || /\s/.test(q)) return false;
    return ID_SHAPED_QUERY_RE.test(q);
  }

  // Exact equality always; prefix only for id-shaped queries. Never a substring.
  function sessionIdMatchGrade(session, query) {
    const parsed = parseSessionIdentityQuery(query);
    const exactNeedles = new Set(parsed.sessionIds.map(normalizeSearchValue));
    if (parsed.normalized) exactNeedles.add(parsed.normalized);
    const normalizedQuery = normalizeSearchValue(query);
    const prefixOk = isIdShapedQuery(query);
    let grade = ID_GRADE.NONE;
    for (const candidate of getSearchableSessionIds(session)) {
      const id = normalizeSearchValue(candidate);
      if (!id) continue;
      if (exactNeedles.has(id)) return ID_GRADE.EXACT;
      if (prefixOk && id.startsWith(normalizedQuery)) grade = ID_GRADE.PREFIX;
    }
    return grade;
  }

  function scoreSessionIdMatch(session, query) {
    const grade = sessionIdMatchGrade(session, query);
    if (grade === ID_GRADE.EXACT) return ID_MATCH_SCORES.EXACT;
    if (grade === ID_GRADE.PREFIX) return ID_MATCH_SCORES.PREFIX;
    return 0;
  }

  function sessionMatchesRecentSearchQuery(session, query, activeLabel) {
    const normalizedQuery = normalizeSearchValue(query);
    if (!normalizedQuery) return true;
    if (scoreSessionIdMatch(session, normalizedQuery) > 0) return true;

    const searchableFields = [
      session && session.firstMessage,
      session && session.aiTitle,
      session && session.title,
      session && session.project,
      session && session.gitBranch,
      activeLabel,
    ];
    return searchableFields.some((value) => normalizeSearchValue(value).includes(normalizedQuery));
  }

  function classifyLocalSearchMatch(session, query, activeLabel, options = {}) {
    const normalizedQuery = normalizeSearchValue(query);
    const titleCandidates = [
      session && session.aiTitle,
      session && session.title,
      activeLabel,
    ].filter((value, index, values) => value && values.indexOf(value) === index);
    for (const title of titleCandidates) {
      const grade = titleMatchGrade(title, query, options);
      if (grade.grade !== TITLE_GRADE.NONE) {
        const matchClass = titleMatchClass(title, query, options);
        return {
          _matchField: 'title',
          _matchSnippet: title,
          _titleMatchClass: matchClass,
          _isExactTitle: matchClass === 'exact' || matchClass === 'near',
          _titleGrade: grade.grade,
          _titleCoverage: grade.coverage,
          _titlePosition: grade.position,
          _relevance: grade.score,
        };
      }
    }

    const searchableFields = [
      ['firstMessage', session && session.firstMessage],
      ['project', session && session.project],
      ['gitBranch', session && session.gitBranch],
    ];
    const fieldMatch = searchableFields.find(([, value]) =>
      normalizeSearchValue(value).includes(normalizedQuery)
    );
    return {
      _matchField: fieldMatch ? fieldMatch[0] : '',
      _matchSnippet: fieldMatch ? fieldMatch[1] : '',
      _titleMatchClass: 'none',
      _isExactTitle: false,
      _titleGrade: 'none',
      _relevance: 0,
    };
  }

  // One client ranking for every local surface (sidebar filter, degraded
  // fallback, palette, local-only rows of the server merge). Membership is the
  // existing sessionMatchesRecentSearchQuery predicate; this only orders. Input
  // rows are shared state, so each kept row is a new object.
  function rankLocalSessionHits(sessions, query, opts) {
    const list = Array.isArray(sessions) ? sessions : [];
    const normalizedQuery = normalizeSearchValue(query);
    if (!normalizedQuery) return list.slice();
    const o = opts || {};
    const isLive = typeof o.isLive === 'function' ? o.isLive : () => false;
    const activeLabel = typeof o.activeLabel === 'function' ? o.activeLabel : () => '';
    const updatedAtOf = typeof o.updatedAtMs === 'function' ? o.updatedAtMs : searchUpdatedAtMs;
    const nowMs = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now();
    const phrases = Array.isArray(o.phrases) ? o.phrases : [];
    const ranked = [];
    for (const session of list) {
      const label = activeLabel(session);
      if (!sessionMatchesRecentSearchQuery(session, normalizedQuery, label)) continue;
      const idGrade = sessionIdMatchGrade(session, normalizedQuery);
      const row = { ...session };
      if (idGrade !== ID_GRADE.NONE) {
        row._matchField = 'session_id';
        row._idGrade = idGrade;
        row._matchSnippet = getSearchableSessionIds(session).join(' ');
      } else {
        Object.assign(row, classifyLocalSearchMatch(session, query, label, { phrases }));
      }
      row._tier = sessionSearchTier(row);
      row._updatedAtMs = updatedAtOf(session);
      row._rankScore = compositeRecentSearchScore({
        relevance: searchRelevance(row, null),
        updatedAtMs: row._updatedAtMs,
        isActive: Boolean(isLive(session)),
        nowMs,
      });
      ranked.push(row);
    }
    return ranked.sort(compareRecentSearchHits);
  }

  function buildIdMatchResults(sessions, query) {
    return (sessions || [])
      .map((session) => {
        const score = scoreSessionIdMatch(session, query);
        if (!score) return null;
        return {
          ...session,
          _score: score,
          _matchField: 'session_id',
          _idGrade: sessionIdMatchGrade(session, query),
          _matchSnippet: getSearchableSessionIds(session).join(' '),
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b._score - a._score) || (new Date(b.modifiedAt || 0) - new Date(a.modifiedAt || 0)));
  }

  function stripWorktreePath(value) {
    return value ? String(value).replace(/\/\.(?:claude|memda)\/worktrees\/[^/]+$/, '') : value;
  }

  const AGENT_FILTER_LABELS = {
    codex: 'Codex',
    claude: 'Claude Code',
    memda: 'Memda',
    gemini: 'Gemini CLI',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    'claude-desktop': 'Claude Desktop',
    dsh: 'DeepSeek Harness',
    shell: 'Shell / Other',
  };

  const AGENT_FILTER_ORDER = ['codex', 'claude', 'memda', 'cursor', 'gemini', 'opencode', 'dsh', 'claude-desktop', 'shell'];

  function normalizeRecentAgentType(value) {
    if (!value) return '';
    const v = String(value).trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (!v) return '';
    if (AGENT_FILTER_LABELS[v]) return v;
    if (v === 'claude-code' || v === 'claude-cli') return 'claude';
    if (v === 'anthropic') return 'claude';
    if (v === 'claude-desktop-session' || v === 'desktop') return 'claude-desktop';
    if (v === 'memda' || v === 'memda-session') return 'memda';
    if (v === 'gemini-cli') return 'gemini';
    if (v === 'open-code' || v === 'opencode-cli') return 'opencode';
    if (v === 'cursor-agent' || v === 'cursor-cli') return 'cursor';
    // The dsh aliases the server normalizes to `dsh` (lib/agent-capabilities.js).
    if (v === 'deepseek-harness' || v === 'deepseek' || v === 'dsh') return 'dsh';
    if (v === 'terminal' || v === 'unknown' || v === 'other') return 'shell';
    return '';
  }

  function detectRecentAgentTypeFromText(value) {
    if (!value) return '';
    const v = String(value).toLowerCase();
    // Command-word match — `/x/dshell` must not read as dsh.
    if (/^(?:\S*\/)?dsh(?:\s|$)/.test(v)) return 'dsh';
    // The command word wins — `/x/codex/bin/claude` is `claude`, not `codex`.
    // The substring fallbacks below stay for commands whose word names no agent.
    const w = AgentCommand.agentTypeFromCommandWord(v); if (w) return w;
    if (v.includes('opencode') || v.includes('open-code')) return 'opencode';
    if (v.includes('cursor')) return 'cursor';
    if (v.includes('memda') || v.includes('memda')) return 'memda';
    if (v.includes('codex')) return 'codex';
    if (v.includes('gemini')) return 'gemini';
    if (v.includes('claude')) return 'claude';
    return '';
  }

  function getRecentSessionAgentType(session) {
    return getRecentSessionAgentTypes(session)[0] || 'shell';
  }

  function isClaudeDesktopSession(session) {
    const s = session || {};
    const meta = s.meta || {};
    const candidates = [
      s.agent,
      s.agentType,
      s.type,
      s.provider,
      s.projectEntry,
      s.project_entry,
      meta.agent,
      meta.agentType,
      meta.type,
      meta.provider,
      meta.projectEntry,
      meta.project_entry,
    ];
    if (s.desktopCacheOnly || meta.desktopCacheOnly) return true;
    return candidates.some(candidate => normalizeRecentAgentType(candidate) === 'claude-desktop');
  }

  function getRecentSessionAgentTypes(session) {
    const s = session || {};
    const types = [];
    const seen = new Set();
    const isDesktop = isClaudeDesktopSession(s);
    const addType = (candidate) => {
      const explicit = normalizeRecentAgentType(candidate);
      if (!explicit || seen.has(explicit)) return;
      if (isDesktop && explicit === 'claude') return;
      seen.add(explicit);
      types.push(explicit);
    };
    if (isDesktop) addType('claude-desktop');
    for (const candidate of [s.agent, s.agentType, s.provider]) {
      addType(candidate);
    }
    for (const agent of (Array.isArray(s.agentSessions) ? s.agentSessions : [])) {
      for (const candidate of [agent && agent.agent, agent && agent.agentType, agent && agent.provider]) {
        addType(candidate);
      }
    }
    if (s.meta && (s.meta.type === 'memda' || s.meta.agentType === 'memda')) addType('memda');
    if (s.type === 'memda') addType('memda');

    const detected = detectRecentAgentTypeFromText(s.cmd || (s.meta && s.meta.cmd) || s.launchCommand || '');
    addType(detected);
    if (types.length === 0) addType('shell');
    return types;
  }

  function recentAgentFilterLabel(agentType) {
    const normalized = normalizeRecentAgentType(agentType) || 'shell';
    return AGENT_FILTER_LABELS[normalized] || AGENT_FILTER_LABELS.shell;
  }

  function recentAgentFilterPriority(agentType) {
    const normalized = normalizeRecentAgentType(agentType) || 'shell';
    const idx = AGENT_FILTER_ORDER.indexOf(normalized);
    return idx >= 0 ? idx : AGENT_FILTER_ORDER.length;
  }

  function sessionPassesRecentSidebarFilters(session, filters) {
    const s = session || {};
    const f = filters || {};

    const emptyMode = f.emptyMode || (f.showEmptyOnly ? 'only' : 'exclude');
    if (emptyMode === 'only' && !s.isEmpty) return false;
    // A starred row stays visible even when empty — the default 'exclude' mode
    // hides only UNstarred empty rows. Recent rows carry `starred` (lib/recent-catalog-query.js).
    if (emptyMode === 'exclude' && s.isEmpty && !s.starred) return false;

    const project = stripWorktreePath(f.project || '');
    if (project && stripWorktreePath(s.project || s.cwd || '') !== project) return false;

    const agent = normalizeRecentAgentType(f.agent || '');
    if (agent && !getRecentSessionAgentTypes(s).includes(agent)) return false;
    // Computer filter. null/undefined = all; '' = Local (no machine key); else an instanceId.
    if (typeof f.machine === 'string' && String(s.machine || '').trim() !== f.machine) return false;
    return true;
  }

  function filterRecentSessionsForSidebar(sessions, filters) {
    return (sessions || []).filter((session) => sessionPassesRecentSidebarFilters(session, filters));
  }

  // Live filter for the Active Sessions panel (top of the sidebar). The same
  // search box that filters Recent Sessions also narrows the active list as the
  // user types. A row matches when the query is a substring of any user-visible
  // facet: its display title, branch/worktree tag, agent (type or friendly
  // label), or status word ("running"/"needs you"/"idle"). Empty query → match
  // all. Case-insensitive substring, identical normalization to the recent
  // search so the two lists behave consistently.
  function activeSessionMatchesQuery(fields, query) {
    const q = normalizeSearchValue(query);
    if (!q) return true;
    const f = fields || {};
    const haystacks = [
      f.label,
      f.title,
      f.recentTitle,
      f.branch,
      f.project,
      f.agentType,
      f.agentLabel,
      f.statusText,
      f.statusLabel,
    ];
    for (const value of haystacks) {
      if (value && normalizeSearchValue(value).includes(q)) return true;
    }
    return false;
  }

  return {
    activeSessionMatchesQuery,
    buildIdMatchResults,
    compositeRecentSearchScore,
    createSessionIdentityIndex,
    dedupeSessionCandidates,
    extractSessionIdsFromSearchValue,
    filterRecentSessionsForSidebar,
    findSessionIdentityMatch,
    mergeRecentSessionMetadata,
    getRecentSessionAgentType,
    getRecentSessionAgentTypes,
    getSearchableSessionIds,
    normalizeSearchValue,
    normalizeTitleForCompare,
    normalizeRecentAgentType,
    parseSessionIdentityQuery,
    recentAgentFilterLabel,
    recentAgentFilterPriority,
    scoreSessionIdMatch,
    sessionIdMatchGrade,
    isIdShapedQuery,
    SEARCH_TIER,
    ID_MATCH_SCORES,
    ID_GRADE,
    ID_PREFIX_MIN_HEX,
    ID_SHAPED_QUERY_RE,
    SEARCH_LIKE_FIELD_WEIGHTS,
    RECENT_RANK_CONSTANTS,
    sessionSearchTier,
    sessionIdentitySearchNeedles,
    sessionPassesRecentSidebarFilters,
    sessionMatchesRecentSearchQuery,
    classifyLocalSearchMatch,
    rankLocalSessionHits,
    stripSearchWrapping,
    stripWorktreePath,
    titleMatchClass,
    titleMatchGrade,
    TITLE_GRADE,
    TITLE_GRADE_RANK,
    TITLE_GRADE_BASE,
    TITLE_SCORE_WEIGHTS,
    compareSearchHits,
    compareRecentSearchHits,
    searchRelevance,
    TITLE_RELEVANCE_TIERS,
    MESSAGE_RELEVANCE_TIERS,
  };
});
