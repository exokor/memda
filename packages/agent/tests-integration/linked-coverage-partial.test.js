'use strict';

// The two honest-coverage gaps the read-through repair adds to the derived
// envelope (`lib/linked-coverage-derive.js`), exercised through its one call site.
//
//   A backing source that answered from THIS box's local replica (`partial:true`) is NOT the
//        pool's answer — the home was unreachable — so the envelope reports a `home_unavailable`
//        gap instead of `complete:true`. A local-replica answer must never be
//        presented as the pool's answer.
//   A pool member whose own status is not `ok` was never asked, so every such member adds a
//        `machine_not_searched` gap: `complete:true` requires EVERY member to have answered.
//
// Everything is a value assertion on the REAL `attachDerivedCoverage` over a result built in memory:
// no reader, no DB, no port, no sleep. The status list is the CTM fan-out's own
// (packages/ctm/lib/fleet-session-lists.js `FLEET_STATUSES`) and is INLINED on purpose — a
// Memda test never requires CTM code.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { attachDerivedCoverage } = require('../lib/linked-coverage-derive');
// The entities leg of the real `memda_lookup_context` runs under the same
// per-leg source budget as the knowledge leg, so a local entity search that never resolves cannot hold
// the whole call open. Driven through the part's own `S` seam (mcp-server/state.js), so nothing here
// dials, reads the brain or opens a port.
const S = require('../mcp-server/state');
const evidenceFrom = require('../mcp-server/parts/04-evidence-from');

// packages/ctm/lib/fleet-session-lists.js:44 — `FLEET_STATUSES` minus the one non-gap value.
const NON_OK_STATUSES = ['stale', 'timeout', 'unreachable', 'error', 'skipped'];
const OK_STATUS = 'ok';

/** One fleet `machines[]` entry, exactly the shape the fan-out stamps. */
function machine(name, status) {
  return { machine_id: name, machine_name: name, status, count: 0 };
}

/** A `memda_search_sessions` result whose only variable is the per-member status map. */
function sessionsResult(machines) {
  return {
    results: [],
    machines,
    sources: {
      ctm_db: { ok: true, searched: true },
      memda_memory: { ok: true, searched: true },
    },
  };
}

test('memda_search_sessions: the observed [box-a ok, example-box skipped, hub skipped] yields two named gaps', () => {
  const result = attachDerivedCoverage(
    'memda_search_sessions',
    { query: 'orion' },
    sessionsResult([machine('box-a', OK_STATUS), machine('example-box', 'skipped'), machine('hub', 'skipped')])
  );
  assert.equal(result.coverage.complete, false, 'a member that was never asked makes the page incomplete');
  assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['machine_not_searched', 'machine_not_searched']);
  assert.ok(result.coverage.gaps.every((gap) => gap.next === null), 'no continuation is invented for a member that did not answer');
  assert.match(result.coverage.gaps[0].detail, /example-box/);
  assert.match(result.coverage.gaps[0].detail, /skipped/);
  assert.match(result.coverage.gaps[1].detail, /hub/);
  // A gap-bearing envelope also rides INSIDE the result as the first key.
  assert.equal(typeof result.coverage_notice, 'string');
  assert.match(result.coverage_notice, /example-box/);
});

for (const status of NON_OK_STATUSES) {
  test(`memda_search_sessions: a "${status}" member is a machine_not_searched gap, never complete`, () => {
    const result = attachDerivedCoverage(
      'memda_search_sessions',
      { query: 'orion' },
      sessionsResult([machine('self', OK_STATUS), machine('peer', status)])
    );
    assert.equal(result.coverage.complete, false);
    const gaps = result.coverage.gaps.filter((gap) => gap.code === 'machine_not_searched');
    assert.equal(gaps.length, 1, 'exactly the one non-ok member is named');
    assert.equal(gaps[0].next, null);
    assert.match(gaps[0].detail, /peer/, 'the gap names the machine');
    assert.match(gaps[0].detail, new RegExp(status), 'the gap names the status');
  });
}

test('memda_search_sessions: every member ok stays complete with no gaps', () => {
  const result = attachDerivedCoverage(
    'memda_search_sessions',
    { query: 'orion' },
    sessionsResult([machine('box-a', OK_STATUS), machine('example-box', OK_STATUS), machine('hub', OK_STATUS)])
  );
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.coverage.gaps, []);
  assert.equal(result.coverage_notice, undefined, 'a complete envelope adds no notice');
});

test('memda_search_sessions: a short non-ok list does not over-claim — only non-ok members are named', () => {
  // Zero machines (a local-only search) must stay complete: there is no member to have asked.
  const local = attachDerivedCoverage('memda_search_sessions', { query: 'orion' }, sessionsResult([]));
  assert.equal(local.coverage.complete, true);
  assert.deepEqual(local.coverage.gaps, []);
  // A malformed entry (no status) is neither ok nor a named machine: it adds no gap.
  const malformed = attachDerivedCoverage('memda_search_sessions', { query: 'orion' }, sessionsResult([{ machine_name: 'ghost' }]));
  assert.equal(malformed.coverage.complete, true);
});

test('memda_lookup_context: a source answered from the local replica is a home_unavailable gap', () => {
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'orion' }, {
    memory_results: [{ id: 'm1' }],
    sources: {
      memories: { ok: true, partial: true, answered_by: 'local-replica', readThrough: { ok: true, partial: true } },
      entities: { ok: true },
    },
  });
  assert.equal(result.coverage.complete, false, 'a locally-answered leg is never the pool answer');
  assert.equal(result.coverage.gaps.length, 1);
  assert.equal(result.coverage.gaps[0].code, 'home_unavailable');
  assert.equal(result.coverage.gaps[0].next, null);
  assert.match(result.coverage.gaps[0].detail, /memories/);
});

test('a partial marker on the source\'s readThrough provenance alone is a home_unavailable gap too', () => {
  const result = attachDerivedCoverage('memda_ctm_context', { query: 'orion' }, {
    session_results: [],
    sources: { ctm_sessions: { ok: true, readThrough: { ok: true, partial: true } } },
  });
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.gaps[0].code, 'home_unavailable');
  assert.match(result.coverage.gaps[0].detail, /ctm_sessions/);
});

test('a genuinely failed source still yields its source_unavailable gap', () => {
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'orion' }, {
    memory_results: [],
    sources: { memories: { ok: false, reason: 'boom' } },
  });
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.gaps[0].code, 'source_unavailable');
  assert.match(result.coverage.gaps[0].detail, /boom/);
});

test('a source that was simply not searched is neither a failure nor partial (unchanged)', () => {
  const result = attachDerivedCoverage('memda_lookup_context', { query: 'orion' }, {
    memory_results: [],
    sources: { ctm_sessions: { ok: true, searched: false } },
  });
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.coverage.gaps, []);
});

// ── The entities leg is bounded ──────────────────────────────────────────────────────────────────

const LOOKUP_QUERY = 'orion infermask batcher rollout';
const LOOKUP_ENTITY = 'orion';

/** Run `fn` with those `S` keys replaced, restoring EVERY key it touched (including keys that were
 * absent, which are deleted again) — the module holds this object for the life of the process. */
async function withStateStubs(stubs, fn) {
  const saved = new Map();
  for (const key of Object.keys(stubs)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(S, key) ? S[key] : undefined);
    S[key] = stubs[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, previous] of saved) {
      if (previous === undefined) delete S[key]; else S[key] = previous;
    }
  }
}

test('an entity search that never resolves is cut off by the source budget and marks the source unavailable', async () => {
  let attempts = 0;
  const result = await withStateStubs({
    // The route wall's two dependencies, plus the search-input builder the lookup needs before any leg.
    writingTools: { ownerProseRoute: () => null },
    ctmOperationalContext: { classifyCtmOperationalQuery: () => ({ required: false, matched: [], reason: '' }) },
    buildLookupSearchInput: (input) => ({ query: input.query, terms: [] }),
    populationReadthrough: {
      // A leg that never settles must not hold the whole call open.
      // No elapsed-time assertion: the deadline is proven by the leg's own typed fallback.
      contextEntities: () => { attempts += 1; return new Promise(() => { /* never resolves */ }); },
    },
  }, () => evidenceFrom.lookupMemdaContext({
    query: LOOKUP_QUERY,
    entity_name: LOOKUP_ENTITY,
    force_memory: true,
    include_memories: false,
    include_sessions: false,
    include_ctm_operational: false,
    include_entities: true,
    source_timeout_ms: 40,
  }));

  assert.equal(attempts, 1, 'the entity search really ran');
  assert.equal(result.sources.entities.searched, true);
  assert.equal(result.sources.entities.ok, false, 'a leg that did not answer is never a healthy empty source');
  assert.equal(result.sources.entities.timed_out, true, 'the leg reports the deadline that ended it');
  assert.equal(result.sources.entities.timeout_ms, 40, 'the per-leg source budget, not the sum of every leg');
  assert.equal(result.sources.entities.reason, 'entities_search_timeout');
  assert.equal(result.sources.entities.count, 0);
  assert.equal(result.sources.entities.query, LOOKUP_ENTITY);
  assert.deepEqual(result.entity_results, [], 'no rows are invented for a leg that never answered');

  // …and that verdict is what the DERIVED coverage reads: the source is named unavailable, so the
  // composite answer is not complete ("its source is marked unavailable in coverage").
  const enveloped = attachDerivedCoverage('memda_lookup_context', { query: LOOKUP_QUERY }, result);
  assert.equal(enveloped.coverage.complete, false);
  assert.deepEqual(enveloped.coverage.gaps.map((gap) => gap.code), ['source_unavailable']);
  assert.match(enveloped.coverage.gaps[0].detail, /entities/);
});

// ── The lookup legs run concurrently; the result is unchanged ────────────────────────────────────
//
// `lookupMemdaContext` used to await its legs one after another, so its wall time was the SUM
// of the legs' waits (worst case: every leg's full wait summed). It now starts every leg at once and awaits
// them together; only the timing changes. These three tests pin that promise at the module seam:
// One test pins the exact result object, another pins that one leg's failure cannot move a neighbour's
// envelope, and a third proves the legs really overlap (a fake clock, so no wall-clock assertion).

const CONCURRENT_QUERY = 'orion my phone number';
const CONCURRENT_ENTITY = 'Orion';
const CONCURRENT_ARGS = {
  query: CONCURRENT_QUERY,
  entity_name: CONCURRENT_ENTITY,
  limit: 5,
  force_memory: true,
  include_sessions: true,
  include_memories: true,
  include_entities: true,
  include_ctm_operational: true,
  source_timeout_ms: 2000,
};

/** The full `S` seam set an isolated lookup needs: the route wall's prose classifier, the
 * query/entity search-input builder, every leg's remote seam answering instantly, and the local-brain
 * seams the memory leg fuses. A FRESH object each call, so a test may replace one seam without
 * leaking into the next (the module holds this `S` for the life of the process). */
function concurrentLookupStubs() {
  return {
    writingTools: { ownerProseRoute: () => null },
    buildLookupSearchInput: (input) => ({ query: input.query, terms: ['orion'] }),
    ensureMcpBrainReadDb: () => {},
    projectKnowledgeRow: (row) => ({ ...row, projected: true }),
    brainWrite: async () => {},
    memoryAuthorshipOf: () => ({ author: 'owner', ai_assisted: false }),
    _embeddings: undefined,
    currentStateMemory: { isStatePair: () => false },
    brain: {
      searchMemories: () => [],
      searchMemoryRecallHints: () => [],
      readOwnerProfile: async () => ({ slots: [{ slot: 'phone', value: '555' }], missing: ['address'], scanned: 3 }),
      resolvePersonIdentities: () => [],
    },
    ctmOperationalContext: {
      classifyCtmOperationalQuery: () => ({ required: false, matched: [], reason: '' }),
      lookupCtmOperationalContext: async () => ({ ok: true, required: true, session_results: [{ id: 'op-1' }], sources: { remote_access: { ok: true }, ctm_sessions: { ok: true } }, timed_out: false, duration_ms: 11, timeout_ms: 2000 }),
    },
    sessionPool: { safeSearchLocal: async () => ({ ok: true, source: 'ctm-db', results: [{ id: 's1', rank: 3 }, { id: 's2', rank: 9 }], duration_ms: 12, timeout_ms: 2000 }) },
    ctmContextClient: { buildContextPack: async () => ({ ok: true, source: 'ctm-db', messages: [{ id: 'm1' }], duration_ms: 13, timeout_ms: 1200 }) },
    populationReadthrough: {
      remoteMemorySearch: async () => ({ results: [{ id: 'mem1', content: 'orion plan', source: 'slack', source_id: 'x1', memory_type: 'message', timestamp: '2026-05-01T00:00:00.000Z' }], source: { ok: true, source: 'memda-memory', count: 1, readThrough: { ok: true, instanceId: 'home' } } }),
      searchKnowledgeLeg: async () => ({ facts: [{ id: 'k1', category: 'work', subject: 'Orion', predicate: 'owns', object: 'the launch plan', confidence: 0.9, last_confirmed: '2026-05-01T00:00:00.000Z' }], readThrough: null, remote: false, recallIds: ['k1'] }),
      contextEntities: async () => ({ ok: true, source: 'memda-entities', results: [{ id: 'e1', name: 'Orion' }], count: 1 }),
    },
  };
}

// The SERIAL result for CONCURRENT_ARGS under concurrentLookupStubs(), captured key for key (own-key ORDER
// included) from the earlier serial implementation (`git show HEAD:packages/agent/mcp-server/parts/04-evidence-from.js`)
// and pinned here. The change is timing only, so the concurrent lookup must reproduce it exactly.
const CONCURRENT_EXPECTED = {
  route: {
    route: 'self_facts',
    should_use_memda: true,
    primary_tools: [
      'memda_user_profile',
      'memda_lookup_context'
    ],
    secondary_tools: [
      'knowledge_query',
      'ask_memda'
    ],
    avoid_until_memory_miss: [
      'web_search',
      'web_fetch'
    ],
    reason: "The request asks for one of the user's own contact, household or account facts, which Memda stores as owner profile slots.",
    matched: [
      {
        name: 'self_facts',
        hits: [
          "\\b(my|me|our|i|user'?s|owner'?s)\\b\\s+(?:\\w+\\s+){0,1}(address|phone|mobile|cell|telephone|email|employer|spouse|birthday|member id|account (?:id|number|email))\\b"
        ]
      }
    ]
  },
  query: 'orion my phone number',
  memory_results: [
    {
      id: 'mem1',
      source: 'slack',
      source_id: 'x1',
      memory_type: 'message',
      content: 'orion plan',
      timestamp: '2026-05-01T00:00:00.000Z',
      author: 'owner',
      ai_assisted: false
    }
  ],
  session_results: [
    {
      id: 's1'
    },
    {
      id: 's2'
    }
  ],
  entity_results: [
    {
      id: 'e1',
      name: 'Orion'
    }
  ],
  knowledge: [
    {
      id: 'k1',
      category: 'work',
      subject: 'Orion',
      predicate: 'owns',
      object: 'the launch plan',
      confidence: 0.9,
      last_confirmed: '2026-05-01T00:00:00.000Z',
      projected: true
    }
  ],
  context_pack: {
    ok: true,
    source: 'ctm-db',
    messages: [
      {
        id: 'm1'
      }
    ],
    duration_ms: 13,
    timeout_ms: 1200
  },
  ctm_operational_context: {
    ok: true,
    required: true,
    session_results: [
      {
        id: 'op-1'
      }
    ],
    sources: {
      remote_access: {
        ok: true
      },
      ctm_sessions: {
        ok: true
      }
    },
    timed_out: false,
    duration_ms: 11,
    timeout_ms: 2000
  },
  sources: {
    memories: {
      searched: true,
      query: 'orion my phone number',
      filters_applied: {
        current_state: true
      },
      ok: true,
      source: 'memda-memory',
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: undefined,
      timeout_ms: undefined,
      vector_search_used: undefined,
      vector: null,
      count: 1,
      readThrough: {
        ok: true,
        instanceId: 'home'
      }
    },
    knowledge: {
      searched: true,
      ok: true,
      reason: '',
      count: 1,
      readThrough: null
    },
    ctm_sessions: {
      searched: true,
      ok: true,
      source: 'ctm-db',
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: 12,
      timeout_ms: 2000,
      count: 2
    },
    ctm_operational: {
      searched: true,
      ok: true,
      required: true,
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: 11,
      timeout_ms: 2000,
      remote_access: {
        ok: true
      },
      ctm_sessions: {
        ok: true
      },
      count: 1
    },
    entities: {
      searched: true,
      query: 'Orion',
      ok: true,
      source: 'memda-entities',
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: undefined,
      timeout_ms: undefined,
      count: 1,
      readThrough: null
    },
    ctm_context_pack: {
      searched: true,
      ok: true,
      source: 'ctm-db',
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: 13,
      timeout_ms: 1200,
      count: 1
    },
    owner_profile: {
      searched: true,
      ok: true,
      reason: '',
      error: '',
      timed_out: false,
      duration_ms: undefined,
      timeout_ms: 300,
      count: 1,
      slots: [
        'phone'
      ],
      missing: [
        'address'
      ],
      query_named_slot_word: true
    }
  },
  owner_profile: {
    slots: [
      {
        slot: 'phone',
        value: '555'
      }
    ],
    missing: [
      'address'
    ]
  }
};

test('the concurrent lookup returns the serial result, key for key and in order', async () => {
  const result = await withStateStubs(concurrentLookupStubs(), () => evidenceFrom.lookupMemdaContext(CONCURRENT_ARGS));
  // The top-level field set and order, then the `sources` envelope order, are part of the contract.
  assert.deepEqual(Object.keys(result),
    ['route', 'query', 'memory_results', 'session_results', 'entity_results', 'knowledge', 'context_pack', 'ctm_operational_context', 'sources', 'owner_profile']);
  assert.deepEqual(Object.keys(result.sources),
    ['memories', 'knowledge', 'ctm_sessions', 'ctm_operational', 'entities', 'ctm_context_pack', 'owner_profile']);
  assert.deepEqual(result, CONCURRENT_EXPECTED);
});

test("a leg that throws is typed on its own source and leaves every other envelope untouched", async () => {
  const stubs = concurrentLookupStubs();
  stubs.populationReadthrough = {
    ...stubs.populationReadthrough,
    searchKnowledgeLeg: async () => { throw new Error('synthetic knowledge outage'); },
  };
  const result = await withStateStubs(stubs, () => evidenceFrom.lookupMemdaContext(CONCURRENT_ARGS));
  assert.equal(result.sources.knowledge.searched, true);
  assert.equal(result.sources.knowledge.ok, false);
  assert.equal(result.sources.knowledge.reason, 'knowledge_search_failed');
  assert.equal(result.sources.knowledge.error, 'synthetic knowledge outage');
  assert.equal(result.sources.knowledge.count, 0);
  assert.deepEqual(result.knowledge, [], 'no rows are invented for a leg that threw');
  // Every neighbour source envelope is byte-for-byte the healthy run's.
  for (const key of ['memories', 'ctm_sessions', 'ctm_operational', 'entities', 'ctm_context_pack', 'owner_profile']) {
    assert.deepEqual(result.sources[key], CONCURRENT_EXPECTED.sources[key], `sources.${key} moved because the knowledge leg threw`);
  }
  assert.deepEqual(result.memory_results, CONCURRENT_EXPECTED.memory_results);
  assert.deepEqual(result.entity_results, CONCURRENT_EXPECTED.entity_results);
  assert.deepEqual(result.session_results, CONCURRENT_EXPECTED.session_results);
  assert.deepEqual(result.context_pack, CONCURRENT_EXPECTED.context_pack);
  assert.deepEqual(result.owner_profile, CONCURRENT_EXPECTED.owner_profile);

  // The same leg resolving a MALFORMED payload (no facts array) is typed identically — the move out
  // of the frozen function's try block must not turn the old caught throw into a rejected lookup.
  const malformed = concurrentLookupStubs();
  malformed.populationReadthrough = { ...malformed.populationReadthrough, searchKnowledgeLeg: async () => ({}) };
  const second = await withStateStubs(malformed, () => evidenceFrom.lookupMemdaContext(CONCURRENT_ARGS));
  assert.equal(second.sources.knowledge.ok, false);
  assert.equal(second.sources.knowledge.reason, 'knowledge_search_failed');
  assert.deepEqual(second.knowledge, []);
  assert.deepEqual(second.sources.memories, CONCURRENT_EXPECTED.sources.memories);
  assert.deepEqual(second.sources.entities, CONCURRENT_EXPECTED.sources.entities);
});

test("a leg that times out is typed on its own source and leaves every other envelope untouched", async () => {
  // The entities leg never answers: its OWN source budget ends it, and no neighbour moves.
  const stubs = concurrentLookupStubs();
  stubs.populationReadthrough = {
    ...stubs.populationReadthrough,
    contextEntities: () => new Promise(() => { /* never answers; the leg's source budget ends it */ }),
  };
  const result = await withStateStubs(stubs, () => evidenceFrom.lookupMemdaContext({ ...CONCURRENT_ARGS, source_timeout_ms: 40 }));
  assert.equal(result.sources.entities.searched, true);
  assert.equal(result.sources.entities.ok, false);
  assert.equal(result.sources.entities.timed_out, true);
  assert.equal(result.sources.entities.reason, 'entities_search_timeout');
  assert.equal(result.sources.entities.timeout_ms, 40);
  assert.deepEqual(result.entity_results, []);
  for (const key of ['memories', 'knowledge', 'ctm_sessions', 'ctm_operational', 'ctm_context_pack', 'owner_profile']) {
    assert.deepEqual(result.sources[key], CONCURRENT_EXPECTED.sources[key], `sources.${key} moved because the entities leg timed out`);
  }
  assert.deepEqual(result.memory_results, CONCURRENT_EXPECTED.memory_results);
  assert.deepEqual(result.owner_profile, CONCURRENT_EXPECTED.owner_profile);
});

test('the lookup starts every leg at once and returns within one cap, not the sum', async (t) => {
  // A fake clock proves the overlap: with every leg's remote seam blocking, a concurrent lookup still
  // resolves once the LONGEST cap has elapsed, where the serial chain would need the SUM. No
  // wall-clock assertion: the verdict is "did it settle", read off the mocked clock.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const started = [];
  const never = () => new Promise(() => { /* the leg never answers; its own deadline ends it */ });
  const stubs = concurrentLookupStubs();
  stubs.ctmOperationalContext = {
    classifyCtmOperationalQuery: () => ({ required: false, matched: [], reason: '' }),
    lookupCtmOperationalContext: () => { started.push('ctm_operational'); return never(); },
  };
  stubs.sessionPool = { safeSearchLocal: () => { started.push('sessions'); return never(); } };
  stubs.ctmContextClient = { buildContextPack: () => { started.push('context_pack'); return never(); } };
  stubs.populationReadthrough = {
    remoteMemorySearch: () => { started.push('memory'); return never(); },
    // The knowledge leg owns its deadline inside its real module (there is no wrapper here), so give
    // it its source cap explicitly; every other leg is ended by its own deadline wrapper.
    searchKnowledgeLeg: () => { started.push('knowledge'); return new Promise((resolve) => setTimeout(() => resolve({ facts: [], readThrough: null, remote: false, recallIds: [] }), 2000)); },
    contextEntities: () => { started.push('entities'); return never(); },
  };
  stubs.brain = { ...stubs.brain, readOwnerProfile: () => { started.push('owner_profile'); return never(); } };

  let settled = false;
  const pending = withStateStubs(stubs, () => evidenceFrom.lookupMemdaContext(CONCURRENT_ARGS))
    .then((value) => { settled = true; return value; });

  // Drain microtasks ONLY — no timer has fired. Every concurrent leg has started by now; the serial
  // implementation would still be waiting on its first.
  const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  await flush();
  assert.deepEqual([...started].sort(),
    ['context_pack', 'ctm_operational', 'entities', 'knowledge', 'memory', 'owner_profile', 'sessions'],
    'every leg started before any deadline fired');
  assert.equal(settled, false, 'nothing has resolved while the clock stands still');

  // Advance exactly one cap plus 200 ms of slack: the whole lookup is finished.
  t.mock.timers.tick(2200);
  await flush();
  assert.equal(settled, true, 'the lookup resolved within max(cap) + 200 ms, not the sum of every leg');

  const result = await pending;
  assert.equal(result.sources.memories.searched, true);
  assert.equal(result.sources.entities.ok, false);
  assert.equal(result.sources.knowledge.searched, true);
});
