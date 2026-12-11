'use strict';
const S = require('../state');

// The `draft_as_owner` decision is v1's own — `memory/writing-pack.js#ownerProseRoute`,
// called on the line below. A synchronous, cache-only kNN preflight used to sit on top of it, but it
// could never fire: this file is synchronous, the query-embedding cache is keyed by the exact embedded
// text, and the key built here (`${query}\n${context}`) is not the one the recall embeds — so the kNN
// always abstained and v1 decided anyway. The learned route reaches every turn through the recall/hook
// path instead (lib/agent-memory-tools.js#executeRecall → the broker), which is not bounded by a hit.

function routeMemdaQuery(query, opts = {}) {
  const text = `${query || ''}\n${opts.context || ''}`.toLowerCase();
  const has = (patterns) => patterns.some(pattern => pattern.test(text));
  const matched = [];
  const add = (name, patterns) => {
    const hits = patterns.filter(pattern => pattern.test(text)).map(pattern => pattern.source);
    if (hits.length) matched.push({ name, hits });
    return hits.length > 0;
  };

  const ownerRoute = S.writingTools.ownerProseRoute(query, opts); if (ownerRoute) return ownerRoute; // (body lives in memory/writing-pack.js — this file is size-frozen)
  const explicitMemda = add('explicit_memda', [/\b(?:memda)\b/, /\bmemda\b/, /\bmcp\b/, /\bmemory\b/, /\bctm\b/]);
  const priorContext = add('prior_context', [
    /\blast time\b/,
    /\bprevious(ly)?\b/,
    /\bprior\b/,
    /\bpast\b/,
    /\bearlier\b/,
    /\bbefore\b/,
    /\bhistory\b/,
    /\bplaybook\b/,
    /\bremember\b/,
    /\bwhat did we (discuss|decide)\b/,
    /\bwhat happened\b/,
    /\bfollow.?up\b/,
    /\bcontext\b/,
  ]);
  const sessionContext = add('session_context', [/\bsession\b/, /\bagent\b/, /\bbranch\b/, /\brestart\b/, /\bresume\b/, /\bhandoff\b/, /\bdiary\b/, /\bbug\b/, /\bregression\b/, /\btitle\b/, /\bcommit\b/]);
  const workMemory = add('work_memory', [/\bslack\b/, /\bemail\b/, /\bcalendar\b/, /\bcolleague\b/, /\bmanager\b/, /\bteam\b/, /\bproject\b/, /\bdoc(ument)?\b/, /\btool\b/, /\bdecision\b/, /\bpreference\b/, /\b(imessage|imessages|text messages?|texted|texts|sms)\b/]);
  const personLookup = add('person_lookup', [/\bwho is\b/, /\bdo you know\b/, /\bwhat is .* role\b/, /\breports? to\b/]);
  const selfProfile = add('self_profile', [/\b(my|me)\b.*\b(writing style|communication style|tone|personality|leadership style|work style)\b/, /\banaly[sz]e my\b/, /\bwhat.*\bpatterns\b.*\bme\b/, /\bam i too\b/]);
  // A first-person or "user's/owner's" question that names a
  // profile slot word (the PROFILE_SLOT_WORDS vocabulary) routes to the profile tools. "my writing
  // style" matches self_profile and names no slot word, so it never reaches this route; a bare
  // "fix the phone send menu" has no first-person subject, so it does not either.
  //
  // The possessive must HEAD the slot noun phrase (at most one modifier between: "my home address",
  // "my spouse's employer"). The looser `.*` form also swallowed memory questions whose only
  // slot word is an object of the spouse ("what did my wife's texts say about Saturday"), which
  // already routes memda_private_memory by its own test (tests-integration/mcp-server.test/init/02.js).
  // For the same reason the bare person words (wife/husband) are NOT in this alternation: they name a
  // person, not the owner's fact, and "my wife's texts" is a memory question. "my wife's phone
  // number" still routes here, through 'phone'. PROFILE_SLOT_WORDS (the leg's gate) keeps them.
  const selfFacts = add('self_facts', [/\b(my|me|our|i|user'?s|owner'?s)\b\s+(?:\w+\s+){0,1}(address|phone|mobile|cell|telephone|email|employer|spouse|birthday|member id|account (?:id|number|email))\b/]);
  const liveAction = add('live_action', [/\bsend\b/, /\bpost\b/, /\bcreate\b/, /\bschedule\b/, /\bopen\b/, /\bdelete\b/, /\bupdate\b/, /\bunread\b/, /\binbox\b/, /\btoday'?s calendar\b/, /\btomorrow'?s calendar\b/, /\btext\s+(?!me\b)\w+\s+(that|to|about)\b/]);
  const publicCurrent = add('public_current', [/\bweb\b/, /\bpublic\b/, /\bnews\b/, /\blatest\b/, /\bcurrent\b/, /\bprice\b/, /\bstock\b/, /\bweather\b/, /\bdocs?\b/, /\bofficial\b/]);
  // Plugin route rules match the lower-cased text and contribute their tools to the plan.
  const pluginTools = [];
  for (const r of require('../../lib/plugin-search-fanout').pluginRouteHits(text)) { matched.push({ name: r.name, hits: r.hits }); pluginTools.push(...r.tools); }
  const ctmOperational = S.ctmOperationalContext.classifyCtmOperationalQuery(query, { context: opts.context });
  if (ctmOperational.required) {
    matched.push({ name: 'ctm_operational_context', hits: ctmOperational.matched });
    return {
      route: 'ctm_operational_context',
      should_use_memda: true,
      primary_tools: ['memda_ctm_context', 'memda_ctm_remote_access_status', 'memda_search_sessions'],
      secondary_tools: ['memda_lookup_context', 'search_memories'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: ctmOperational.reason,
      matched,
    };
  }

  // The landing queue is CTM's, not Memda memory -- matched before session_context so
  // "land my branch" (which also matches `\bbranch\b`) recommends the landing tools, not context packs.
  const landingQueue = add('landing_queue', [
    /\blanding queue\b/,
    /\bmerge queue\b/,
    /\bland (my|this|the) (branch|work|tip|commit)\b/,
    /\bwho is blocking (the|my) (merge|landing|queue)\b/,
  ]);
  if (landingQueue) {
    return {
      route: 'landing_queue',
      should_use_memda: true,
      primary_tools: ['memda_landing_status', 'memda_landing_submit'],
      secondary_tools: ['memda_landing_conflicts', 'memda_landing_wait'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: 'The request is about integrating finished work into the repo CTM manages, which is the landing queue\'s job -- submit through it rather than merging by hand.',
      matched,
    };
  }

  if (selfProfile) {
    return {
      route: 'memda_private_memory',
      should_use_memda: true,
      primary_tools: ['memda_lookup_context', 'search_memories', 'memda_search_sessions'],
      secondary_tools: ['knowledge_query', 'ask_memda'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: 'The request asks about the user\'s own style, tone, personality, or patterns, which requires private Memda memory and prior interaction context.',
      matched,
    };
  }

  if (selfFacts) {
    return {
      route: 'self_facts',
      should_use_memda: true,
      primary_tools: ['memda_user_profile', 'memda_lookup_context'],
      secondary_tools: ['knowledge_query', 'ask_memda'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: 'The request asks for one of the user\'s own contact, household or account facts, which Memda stores as owner profile slots.',
      matched,
    };
  }

  if (liveAction && !priorContext && !explicitMemda) {
    return {
      route: 'live_source_or_action',
      should_use_memda: false,
      primary_tools: ['calendar/email/slack/action tools exposed by the host'],
      secondary_tools: ['search_memories only if the user asks for remembered context'],
      avoid_tools: ['memda_context_pack', 'memda_search_sessions'],
      reason: 'The request appears to need live source data or a side-effecting action rather than stored memory.',
      matched,
    };
  }

  if (sessionContext || (explicitMemda && priorContext)) {
    return {
      route: 'memda_session_context',
      should_use_memda: true,
      primary_tools: ['memda_context_pack', 'memda_search_sessions', 'memda_get_session'],
      secondary_tools: ['memda_diary_read', 'search_memories'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: 'The request appears to depend on prior coding-agent, CTM, branch, bug, restart, or handoff context.',
      matched,
    };
  }

  if (priorContext || workMemory || personLookup || explicitMemda || pluginTools.length) {
    return {
      route: 'memda_private_memory',
      should_use_memda: true,
      primary_tools: (personLookup
        ? ['memda_lookup_context', 'entity_search', 'search_memories', 'ask_memda']
        : ['memda_lookup_context', 'search_memories', 'knowledge_query', 'ask_memda']).concat([...new Set(pluginTools)]),
      secondary_tools: ['entity_graph', 'knowledge_timeline'],
      avoid_until_memory_miss: ['web_search', 'web_fetch'],
      reason: 'The request appears to depend on private, remembered, or work-context data Memda owns.',
      matched,
    };
  }

  if (publicCurrent) {
    return {
      route: 'public_or_current_fact',
      should_use_memda: false,
      primary_tools: ['web_search', 'web_fetch', 'official docs or public data tools'],
      secondary_tools: ['search_memories only if the user asks for personal/work context'],
      avoid_tools: ['memda_context_pack'],
      reason: 'The request appears to ask for public/current information rather than private memory.',
      matched,
    };
  }

  return {
    route: 'answer_directly_or_clarify',
    should_use_memda: false,
    primary_tools: [],
    secondary_tools: ['memda_route_query again with more context if uncertain'],
    reason: 'No strong signal that Memda memory, live tools, or public web are required.',
    matched,
  };
}
exports.routeMemdaQuery = routeMemdaQuery;
