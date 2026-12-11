'use strict';

/*
 * The behavioural contracts of CTM's automatic-memory QUERY CONTEXT.
 *
 * The helper owns the CASES; the host file (`tests-integration/status-hooks-integration.test.js`)
 * owns the runner wiring and calls `registerAgentMemoryQueryContracts({ test, assert })` once — so this
 * coverage needs no new `.test.js` entry and no file-size-ceiling change.
 *
 * NOTHING HERE IS A COPY OF THE POLICY. Every case drives the REAL
 * `lib/agent-memory-broker.js#createAgentMemoryBroker` through its real `prepare` entry point with a
 * TRUSTED `resolveSession` seam and a capturing `recall` seam, and reads the shared pure policy
 * (`packages/shared/agent-memory-query.js`) the broker, the scoped search and the loaded-qualification report
 * all use. What the asserts observe is the exact query the broker handed the backend, the bounded entry
 * count, and the real attempt/receipt ledgers.
 *
 * There is no sleep, no real timer and no timing verdict anywhere: the broker runs on a clock whose
 * timer never fires (so a turn settles only because its own recall settled), and every out-of-order
 * case is driven by an explicit deferred promise released in the order the case names.
 */

const {
  createAgentMemoryBroker, OWNER_PROSE_BUDGET, REQUESTED_BUDGET, NOTICE_WRAPPER_CHARS,
} = require('../../lib/agent-memory-broker');
const { classifyJobKind } = require('@memda/shared/job-kind');
const {
  QUERY_CONTEXT_POLICY_VERSION,
  MAX_QUERY_CONTEXT_ENTRIES,
  MAX_QUERY_CHARS,
  automaticMemoryQueryTerms,
  controlOnlyMemoryPrompt,
  buildAutomaticMatchQuery,
  memoryQueryContextKey,
  createMemoryQueryContext,
} = require('@memda/shared/agent-memory-query');

// A clock whose timer never fires: the broker's own deadline can never decide a verdict here, so every
// assertion is about the recall's settlement — never about elapsed time.
const NO_TIMER_CLOCK = { setTimeout: () => 0, clearTimeout: () => {}, now: () => 0 };

function okPayload(args) {
  return {
    status: 'ok',
    // The producer's own wire field is `prompt_context` (the broker normalizes it to `context`).
    prompt_context: `remembered context bytes: ${args.query}`,
    included_ids: ['m1'],
    observation: null,
  };
}

// A complete trusted descriptor. `claimOf` is the caller's claim; `identityOf` is what the TRUSTED
// resolver answers for it. Only `memory_repository_id` is identity-only (the claim has no such axis).
function descriptor(over = {}) {
  return {
    ctm_session_id: 'ctm-root-1',
    provider_session_id: 'prov-1',
    process_generation: 7,
    client: 'codex',
    repository_id: '/repo/one',
    memory_repository_id: null,
    ...over,
  };
}

function claimOf(desc) {
  return {
    ctm_session_id: desc.ctm_session_id,
    provider_session_id: desc.provider_session_id,
    process_generation: desc.process_generation,
    client: desc.client,
    repository_id: desc.repository_id,
  };
}

function identityOf(desc) {
  return {
    session_id: desc.ctm_session_id,
    provider_session_id: desc.provider_session_id,
    process_generation: desc.process_generation,
    client: desc.client,
    repository_id: desc.repository_id,
    memory_repository_id: desc.memory_repository_id,
  };
}

/** A pure resolver over a fixed descriptor list: the answer is a function of the claim alone. */
function resolverFor(descriptors) {
  return (claim) => {
    const hit = descriptors.find((d) => d.ctm_session_id === claim.ctm_session_id
      && d.provider_session_id === claim.provider_session_id
      && d.process_generation === claim.process_generation
      && d.client === claim.client
      && d.repository_id === claim.repository_id);
    return hit ? identityOf(hit) : null;
  };
}

/**
 * A recall seam whose first `holdFirst` calls stay OPEN until the case releases them, by call index —
 * never by query text (the whole point of the topic context is that a later turn re-asks an EARLIER
 * query, so a query-keyed hold would deadlock on exactly the behavior under test). Every later call
 * resolves immediately. `firstStarted`/`twoStarted` are the causal barriers a case awaits.
 */
function makeRecallSeam({ holdFirst = 0 } = {}) {
  const calls = [];
  const held = [];
  let opened = 0;
  let started = null;
  let twoStarted = null;
  const firstStarted = new Promise((resolve) => { started = resolve; });
  const twoStartedPromise = new Promise((resolve) => { twoStarted = resolve; });
  function fn(args) {
    calls.push(args);
    if (calls.length === 1) started();
    if (calls.length === 2) twoStarted();
    if (opened < holdFirst) {
      opened += 1;
      return new Promise((resolve) => held.push({ query: args.query, release: () => resolve(okPayload(args)) }));
    }
    return Promise.resolve(okPayload(args));
  }
  return { fn, calls, held, firstStarted, twoStarted: twoStartedPromise };
}

/** The real broker over capturing seams. Both ledgers are the production sinks. */
function makeHarness({ resolve, recall = null } = {}) {
  const calls = [];
  const attempts = [];
  const deliveries = [];
  const broker = createAgentMemoryBroker({
    clock: NO_TIMER_CLOCK,
    resolveSession: async (claim) => resolve(claim),
    recall: (args) => {
      calls.push(args);
      return recall ? recall(args) : Promise.resolve(okPayload(args));
    },
    recordAttempt: (entry) => attempts.push(entry),
    recordDelivery: (entry) => deliveries.push(entry),
  });
  return { broker, calls, attempts, deliveries, queries: () => calls.map((call) => call.query) };
}

function prepareQuietly(harness, desc, prompt) {
  return harness.broker.prepare({ ...claimOf(desc), prompt });
}

function registerAgentMemoryQueryContracts({ test, assert }) {
  test('the shared policy stays one closed, bounded vocabulary', () => {
    assert.strictEqual(QUERY_CONTEXT_POLICY_VERSION, 1, 'a separate later loaded-qualification surface');
    assert.strictEqual(MAX_QUERY_CONTEXT_ENTRIES, 128, 'bounded by the existing in-flight cap');
    assert.strictEqual(MAX_QUERY_CHARS, 8000, 'bounded by the existing query cap');
    // The observed probe: the old builder OR'd every common word in.
    assert.deepStrictEqual(automaticMemoryQueryTerms('Please fix this memory capture'), ['memory', 'capture']);
    // No signal terms, never an all-stopword fallback.
    assert.deepStrictEqual(automaticMemoryQueryTerms('continue'), []);
    assert.deepStrictEqual(automaticMemoryQueryTerms('$design-doc $delegate fix them'), []);
    assert.deepStrictEqual(automaticMemoryQueryTerms('   '), []);
    // A real technical noun keeps its topic; only the instruction word drops out.
    assert.deepStrictEqual(automaticMemoryQueryTerms('retry policy'), ['policy']);
    assert.deepStrictEqual(automaticMemoryQueryTerms('SQLite tests publish logs'), ['sqlite', 'tests', 'publish', 'logs']);
    // Unicode, paths/identifiers and the 12-term cap.
    assert.deepStrictEqual(automaticMemoryQueryTerms('日本語 メモリ capture'), ['日本語', 'メモリ', 'capture']);
    assert.deepStrictEqual(automaticMemoryQueryTerms('/repo/src/agent-memory.js deploy@example.com'),
      ['repo', 'src', 'agent-memory.js', 'deploy@example.com']);
    const many = Array.from({ length: 40 }, (_, i) => `topic${i}`).join(' ');
    assert.strictEqual(automaticMemoryQueryTerms(many).length, 12);
    // A huge input is bounded at MAX_QUERY_CHARS, so a term that lives only past the bound is never used.
    const huge = `${'a'.repeat(MAX_QUERY_CHARS)} beyondthecap`;
    const bigTerms = automaticMemoryQueryTerms(huge);
    assert.strictEqual(bigTerms.length, 1);
    assert.ok(!bigTerms.includes('beyondthecap'));
    // FTS OPERATORS AND QUOTES STAY LITERAL: a term is a bare token, and the expression the caller
    // binds quotes every one of them — so `NEAR`/`OR`/`*` can never act as MATCH syntax.
    const hostile = automaticMemoryQueryTerms('" OR NEAR( * ^ AND "');
    for (const term of hostile) assert.ok(/^[\p{L}\p{N}.@_+-]+$/u.test(term), `bare token: ${term}`);
    assert.ok(!hostile.includes('or') && !hostile.includes('and'), 'stopwords never reach an expression');
    assert.strictEqual(buildAutomaticMatchQuery(hostile), '"near"');
    assert.strictEqual(buildAutomaticMatchQuery([]), null);
    // Control classification is exactly "no signal terms".
    for (const control of ['continue', 'retry', 'ok', 'please fix this', '$delegate fix them', '   ']) {
      assert.strictEqual(controlOnlyMemoryPrompt(control), true, control);
      assert.deepStrictEqual(automaticMemoryQueryTerms(control), [], control);
    }
    for (const topic of ['memory capture', 'retry policy', '$delegate fix the memory capture bug']) {
      assert.strictEqual(controlOnlyMemoryPrompt(topic), false, topic);
      assert.ok(automaticMemoryQueryTerms(topic).length > 0, topic);
    }
  });

  test('the context KEY is the exact trusted tuple, with no alias for a missing portable root', () => {
    const base = descriptor();
    const key = memoryQueryContextKey({ ...identityOf(base) });
    const variants = [
      { session_id: 'other' },
      { provider_session_id: 'other' },
      { process_generation: 8 },
      { repository_id: '/repo/two' },
      { client: 'other' },
      { memory_repository_id: 'mem:/repo/one' },
    ];
    for (const over of variants) {
      assert.notStrictEqual(memoryQueryContextKey({ ...identityOf(base), ...over }), key, JSON.stringify(over));
    }
    // The pure store honours the same key: a moved portable root cannot read the original topic, and
    // the original still can.
    const store = createMemoryQueryContext({ maxEntries: 4 });
    store.commit(base, store.reserve(base), 'remembered topic');
    assert.strictEqual(store.lookup(base), 'remembered topic');
    assert.strictEqual(store.lookup({ ...base, memory_repository_id: 'mem:/repo/one' }), null);
    assert.strictEqual(store.lookup({ ...base, client: 'claude-code' }), null);
  });

  test('a substantive prompt crosses byte-for-byte and its follow-up carries the topic', async () => {
    const desc = descriptor();
    const harness = makeHarness({ resolve: resolverFor([desc]) });
    const prompt = '  Deploy Memda cloud budget  ';
    const substantive = await harness.broker.prepare({ ...claimOf(desc), prompt });
    assert.strictEqual(substantive.status, 'ok');
    assert.strictEqual(harness.calls.length, 1);
    assert.strictEqual(harness.calls[0].query, prompt, 'leading/trailing spaces are retained');
    // The follow-ups are control-only, so none of them is itself a query.
    for (const followUp of ['continue', 'retry', '$design-doc $delegate fix them', 'ok thanks']) {
      const result = await harness.broker.prepare({ ...claimOf(desc), prompt: followUp });
      assert.strictEqual(result.status, 'ok');
    }
    assert.deepStrictEqual(harness.queries(), [prompt, prompt, prompt, prompt, prompt],
      'every control-only follow-up re-asks the identity\u2019s last substantive prompt');
    // A substantive move replaces the topic; a later control turn follows the NEW topic.
    const moved = await harness.broker.prepare({ ...claimOf(desc), prompt: 'rotate the deploy key' });
    assert.strictEqual(moved.status, 'ok');
    await harness.broker.prepare({ ...claimOf(desc), prompt: 'continue' });
    assert.deepStrictEqual(harness.queries().slice(-2), ['rotate the deploy key', 'rotate the deploy key']);
  });

  test('a cold control turn crosses unchanged (standing guidance stays reachable)', async () => {
    const desc = descriptor();
    const harness = makeHarness({ resolve: resolverFor([desc]) });
    const result = await harness.broker.prepare({ ...claimOf(desc), prompt: 'continue' });
    assert.strictEqual(result.status, 'ok');
    assert.strictEqual(harness.calls.length, 1);
    assert.strictEqual(harness.calls[0].query, 'continue', 'no history: the control prompt is not rewritten');
    // ...and the scoped search has no lexical term to OR, so no common word can become ELIGIBLE.
    assert.deepStrictEqual(automaticMemoryQueryTerms(harness.calls[0].query), []);
  });

  test('an empty turn never touches the map and never starts a recall', async () => {
    const desc = descriptor();
    const harness = makeHarness({ resolve: resolverFor([desc]) });
    for (const prompt of ['', '   ', '\n\t ']) {
      const result = await harness.broker.prepare({ ...claimOf(desc), prompt });
      assert.strictEqual(result.status, 'empty');
    }
    assert.strictEqual(harness.calls.length, 0);
    assert.strictEqual(harness.broker._queryContextSize(), 0);
    // The empty turn is still ONE identity-verified attempt each — an observation, never a recall.
    assert.deepStrictEqual(harness.attempts.map((entry) => entry.status), ['empty', 'empty', 'empty']);
    assert.ok(harness.attempts.every((entry) => entry.receipt_id === null));
  });

  test('every claim-carried identity axis isolates the context', async () => {
    const axes = [
      ['root session', { ctm_session_id: 'ctm-root-2' }],
      ['provider session', { provider_session_id: 'prov-2' }],
      ['process generation', { process_generation: 8 }],
      ['repository', { repository_id: '/repo/two' }],
      ['client', { client: 'claude-code' }],
    ];
    for (const [label, over] of axes) {
      const mine = descriptor();
      const other = descriptor(over);
      const harness = makeHarness({ resolve: resolverFor([mine, other]) });
      await prepareQuietly(harness, mine, 'memory capture');
      await prepareQuietly(harness, other, 'continue');
      assert.deepStrictEqual(harness.queries(), ['memory capture', 'continue'],
        `${label}: the other identity must not inherit this identity's topic`);
      // The reverse direction isolates too: this identity still sees ONLY its own topic.
      await prepareQuietly(harness, mine, 'continue');
      assert.strictEqual(harness.calls[2].query, 'memory capture', `${label}: own topic only`);
    }
  });

  test('the portable memory repository isolates the context at the broker too', async () => {
    // The claim carries no portable axis, so the TRUSTED resolver is scripted: the first turn's two
    // reads answer identity A, the second turn's answer identity B at the same claim.
    const a = descriptor();
    const b = descriptor({ memory_repository_id: 'mem:/repo/one' });
    const answers = [a, a, b, b];
    const harness = makeHarness({ resolve: () => identityOf(answers.shift() || a) });
    await prepareQuietly(harness, a, 'memory capture');
    await prepareQuietly(harness, b, 'continue');
    assert.deepStrictEqual(harness.queries(), ['memory capture', 'continue'],
      'the portable root does not inherit the local repository topic');
    await prepareQuietly(harness, a, 'continue');
    assert.strictEqual(harness.calls[2].query, 'memory capture', 'and the original identity keeps its own');
    assert.strictEqual(harness.broker._queryContextSize(), 1, 'two axes, two identities, one topic');
  });

  test('invalid / unresolved / mismatched claims plant nothing', async () => {
    const mine = descriptor();
    const other = descriptor({ ctm_session_id: 'ctm-root-9' });
    const harness = makeHarness({ resolve: resolverFor([mine, other]) });
    // Malformed claim (no client): never resolved, never recorded.
    const invalid = await harness.broker.prepare({
      ctm_session_id: 'ctm-root-1', provider_session_id: 'prov-1', process_generation: 7, prompt: 'memory capture',
    });
    assert.strictEqual(invalid.status, 'refused');
    assert.strictEqual(invalid.reason, 'invalid_identity');
    // A claim the trusted resolver cannot prove.
    const unresolved = await prepareQuietly(harness, descriptor({ ctm_session_id: 'ctm-unknown' }), 'memory capture');
    assert.strictEqual(unresolved.reason, 'identity_unresolved');
    // A resolver that answers a DIFFERENT session than the caller claimed.
    const mismatched = makeHarness({ resolve: () => identityOf(other) });
    const mismatch = await prepareQuietly(mismatched, mine, 'memory capture');
    assert.strictEqual(mismatch.reason, 'identity_mismatch');
    for (const probe of [harness, mismatched]) {
      assert.strictEqual(probe.calls.length, 0, 'no private read happened');
      assert.strictEqual(probe.broker._queryContextSize(), 0);
      assert.deepStrictEqual(probe.attempts, [], 'an unproved claim is not even an attempt');
    }
    // ...and a later control turn for the same identity is still cold.
    await prepareQuietly(harness, mine, 'continue');
    assert.deepStrictEqual(harness.queries(), ['continue']);
  });

  test('an identity change AFTER the await neither plants nor keeps context', async () => {
    const desc = descriptor();
    // No repository in the CLAIM, so the pre-await answer matches the claim on every axis it names and
    // only the post-await `sameIdentity` recheck can see the move (the mismatch case above covers the
    // other half: an answer that already contradicts the claim).
    const claim = {
      ctm_session_id: desc.ctm_session_id,
      provider_session_id: desc.provider_session_id,
      process_generation: desc.process_generation,
      client: desc.client,
    };
    const answers = [];
    const harness = makeHarness({ resolve: () => identityOf(answers.length ? answers.shift() : descriptor()) });
    await harness.broker.prepare({ ...claim, prompt: 'memory capture' });
    assert.deepStrictEqual(harness.queries(), ['memory capture']);
    // Now the identity moves mid-flight: the pre-await answer matches, the post-await one does not.
    answers.push(descriptor({ repository_id: '/repo/one' }), descriptor({ repository_id: '/repo/two' }));
    const changed = await harness.broker.prepare({ ...claim, prompt: 'rotate the deploy key' });
    assert.strictEqual(changed.status, 'refused');
    assert.strictEqual(changed.reason, 'identity_changed');
    assert.strictEqual(harness.broker._queryContextSize(), 0, 'the refused call planted nothing');
    // The refused call also discarded the old identity's entry.
    await harness.broker.prepare({ ...claim, prompt: 'continue' });
    assert.strictEqual(harness.calls[harness.calls.length - 1].query, 'continue',
      'the discarded identity keeps no topic');
  });

  test('the LATEST SUBMITTED substantive prompt wins, whatever the completion order', async () => {
    for (const releaseOrder of [['second', 'first'], ['first', 'second']]) {
      const desc = descriptor();
      const seam = makeRecallSeam({ holdFirst: 2 });
      const harness = makeHarness({ resolve: resolverFor([desc]), recall: seam.fn });
      const first = harness.broker.prepare({ ...claimOf(desc), prompt: 'first topic alpha' });
      const second = harness.broker.prepare({ ...claimOf(desc), prompt: 'second topic beta' });
      await seam.twoStarted; // the causal barrier: both recalls are genuinely in flight
      assert.deepStrictEqual(seam.held.map((h) => h.query), ['first topic alpha', 'second topic beta']);
      for (const which of releaseOrder) {
        const index = which === 'first' ? 0 : 1;
        seam.held[index].release();
        await (index === 0 ? first : second);
      }
      await harness.broker.prepare({ ...claimOf(desc), prompt: 'continue' });
      assert.strictEqual(harness.calls[harness.calls.length - 1].query, 'second topic beta',
        `released ${releaseOrder.join(' then ')}: the later SUBMISSION owns the topic`);
    }
  });

  test('the recall recipe follows the EFFECTIVE query, after any control-only substitution', async () => {
    const FLAG = 'MEMDA_JOB_AWARE_CONTEXT';
    const saved = process.env[FLAG];
    process.env[FLAG] = '1';
    try {
      const desc = descriptor();
      const OWNER_PROSE = 'help me write a farewell note for [recipient] in slack';
      const CODE_TASK = 'write a function that formats the release note string';
      assert.strictEqual(classifyJobKind(OWNER_PROSE).family, 'prose', 'precondition: prose');
      assert.strictEqual(classifyJobKind(OWNER_PROSE).author, 'owner', 'precondition: owner prose');

      const harness = makeHarness({ resolve: resolverFor([desc]) });
      await prepareQuietly(harness, desc, OWNER_PROSE);
      assert.strictEqual(harness.calls[0].query, OWNER_PROSE);
      assert.strictEqual(harness.calls[0].budget, OWNER_PROSE_BUDGET - NOTICE_WRAPPER_CHARS);
      assert.strictEqual(harness.calls[0].job_kind.family, 'prose', 'the owner-prose turn carries its recipe');

      // `continue` is CONTROL-ONLY: the broker substitutes this identity's last substantive prompt, so
      // the recipe must be classified on the SUBSTITUTED query — the bare control word has no family.
      const followUp = await prepareQuietly(harness, desc, 'continue');
      assert.strictEqual(followUp.status, 'ok');
      assert.strictEqual(harness.calls[1].query, OWNER_PROSE, 'the substituted query is what the backend sees');
      assert.strictEqual(harness.calls[1].job_kind.family, 'prose', 'the substituted task keeps its recipe');
      assert.strictEqual(harness.calls[1].budget, OWNER_PROSE_BUDGET - NOTICE_WRAPPER_CHARS);

      // A COLD control turn classifies its OWN text: no owner-prose recipe, the default budget.
      const cold = makeHarness({ resolve: resolverFor([desc]) });
      await prepareQuietly(cold, desc, 'continue');
      assert.strictEqual(cold.calls[0].query, 'continue');
      assert.strictEqual(cold.calls[0].job_kind, undefined, 'a cold control turn is not owner prose');
      assert.strictEqual(cold.calls[0].budget, REQUESTED_BUDGET - NOTICE_WRAPPER_CHARS);

      // A CODE task keeps the default recipe, and its follow-up keeps the default too.
      const code = makeHarness({ resolve: resolverFor([desc]) });
      await prepareQuietly(code, desc, CODE_TASK);
      assert.strictEqual(code.calls[0].job_kind, undefined, 'a code turn has no voice recipe');
      assert.strictEqual(code.calls[0].budget, REQUESTED_BUDGET - NOTICE_WRAPPER_CHARS);
      await prepareQuietly(code, desc, 'continue');
      assert.strictEqual(code.calls[1].query, CODE_TASK, 'the code task is the substituted topic');
      assert.strictEqual(code.calls[1].job_kind, undefined, 'and it stays a code turn');
      assert.strictEqual(code.calls[1].budget, REQUESTED_BUDGET - NOTICE_WRAPPER_CHARS);
    } finally {
      if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved;
    }
  });

  test('an evicted identity is never resurrected by a late completion', async () => {
    const mine = descriptor();
    const others = Array.from({ length: MAX_QUERY_CONTEXT_ENTRIES }, (_, i) => descriptor({ ctm_session_id: `ctm-${i}` }));
    const seam = makeRecallSeam({ holdFirst: 1 });
    const harness = makeHarness({ resolve: resolverFor([mine, ...others]), recall: seam.fn });
    const pending = harness.broker.prepare({ ...claimOf(mine), prompt: 'held topic' });
    await seam.firstStarted; // the held recall is genuinely in flight
    for (const other of others) await prepareQuietly(harness, other, `topic ${other.ctm_session_id}`);
    assert.strictEqual(harness.broker._queryContextSize(), MAX_QUERY_CONTEXT_ENTRIES, 'bounded');
    assert.strictEqual(seam.held.length, 1, 'only the first recall was ever held open');
    seam.held[0].release();
    await pending;
    assert.strictEqual(harness.broker._queryContextSize(), MAX_QUERY_CONTEXT_ENTRIES,
      'the evicted identity was not re-created by its late completion');
    await prepareQuietly(harness, mine, 'continue');
    assert.strictEqual(harness.calls[harness.calls.length - 1].query, 'continue', 'no resurrected topic');
  });

  test('the entry count is a bounded work counter, not an accumulating cache', async () => {
    const descriptors = Array.from({ length: MAX_QUERY_CONTEXT_ENTRIES + 72 }, (_, i) => descriptor({ ctm_session_id: `ctm-${i}` }));
    const harness = makeHarness({ resolve: resolverFor(descriptors) });
    for (const desc of descriptors) {
      await prepareQuietly(harness, desc, `topic ${desc.ctm_session_id}`);
    }
    assert.strictEqual(harness.broker._queryContextSize(), MAX_QUERY_CONTEXT_ENTRIES);
    assert.strictEqual(harness.calls.length, descriptors.length, 'one recall per prepared turn');
  });

  test('exactly one recall per eligible prepare; dedup, attempt and receipt counts are unchanged', async () => {
    const desc = descriptor();
    const seam = makeRecallSeam({ holdFirst: 1 });
    const harness = makeHarness({ resolve: resolverFor([desc]), recall: seam.fn });
    // Two IDENTICAL concurrent turns share ONE backend recall (the existing in-flight dedup), while
    // each caller still owes exactly one attempt observation and one receipt.
    const a = harness.broker.prepare({ ...claimOf(desc), prompt: 'memory capture' });
    const b = harness.broker.prepare({ ...claimOf(desc), prompt: 'memory capture' });
    await seam.firstStarted;
    assert.strictEqual(harness.calls.length, 1, 'one recall for the shared query');
    seam.held[0].release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.strictEqual(ra.status, 'ok');
    assert.strictEqual(rb.status, 'ok');
    assert.strictEqual(harness.calls.length, 1);
    assert.strictEqual(harness.attempts.length, 2, 'one attempt per identity-verified prepare');
    assert.strictEqual(harness.broker._receiptCount(), 2, 'one receipt per caller');
    assert.strictEqual(harness.broker._inflightSize(), 0, 'settled entries are never reused');
    assert.strictEqual(harness.broker._activeWorkSize(), 0);
    assert.notStrictEqual(ra.receipt_id, rb.receipt_id);
    // A second SEQUENTIAL substantive turn is not deduped (nothing settled is ever reused).
    await prepareQuietly(harness, desc, 'rotate the deploy key');
    assert.strictEqual(harness.calls.length, 2);
  });
}

module.exports = { registerAgentMemoryQueryContracts };
