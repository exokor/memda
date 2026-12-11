'use strict';

/*
 * The SCOPED automatic-recall query contracts.
 *
 * The helper owns the CASES; the host file (`tests-integration/knowledge-search.test.js`) owns the
 * runner wiring (its real temp-brain `cloneDb`, its `brain`, its `before`/`after`) and calls
 * `registerAutomaticMemoryQueryContracts({ test, assert, brain, getDb })` once — so this coverage
 * needs no new `.test.js` entry and no file-size-ceiling change.
 *
 * The corpus is SYNTHETIC (no real PII, no captured owner text) and the search is the REAL
 * `brain.searchKnowledge` over the REAL migrated schema, with a scoped query run exactly as the
 * automatic recall producer runs it (`embedding: false`, `memoryScope` present). The observed defect
 * being pinned is the probe's: the historical expression OR'd EVERY whitespace token, so
 * "Please fix this memory capture" admitted approval/style noise through `Please`/`fix`/`this`
 * (https://www.sqlite.org/fts5.html — the OR decides eligibility, BM25 only ranks).
 */

const {
  automaticMemoryQueryTerms,
  buildAutomaticMatchQuery,
  controlOnlyMemoryPrompt,
} = require('@memda/shared/agent-memory-query');
// The module's own export surface (brain.searchKnowledge is the destructured method, so the builder it
// replaced is read from the module itself).
const { buildMatchQuery } = require('../../brain/knowledge-search');

// The CURRENT-policy canonical-note metadata the automatic leg requires (scope-verified + capture
// policy 3). Kept local to the helper: it is a fixture, never a second copy of the gate.
function verifiedMetadata(scope, over = {}) {
  return JSON.stringify({ agent_memory: { scope, scope_verified: true, policy_version: 3, ...over } });
}

function registerAutomaticMemoryQueryContracts({ test, assert, brain, getDb }) {
  const SCOPE = { session_id: 'S1', repository_id: 'R1' };
  const NATIVE = {
    session_id: 'S1',
    repository_id: 'R1',
    native_memory: {
      version: 1,
      bindings: [{ source: 'claude-memory', project: 'ns-mine', namespaces: ['ns-mine'], repository_id: 'R1', roots: ['/home/u/.claude'] }],
    },
  };

  function seed(id, { scope = { kind: 'session', id: 'S1' }, metadata, object = 'memory capture scoped recall', status = 'active' } = {}) {
    getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'work', 'Owner', 'recall', ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, 'agent-memory', ?)`)
      .run(id, object, status, metadata === undefined ? verifiedMetadata(scope) : metadata);
  }

  function nativeRow(id, { source = 'claude-memory', project = 'ns-mine', object = 'memory capture native' } = {}) {
    getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'preference', 'Owner', 'recall', ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`)
      .run(id, object, JSON.stringify({ source, source_project: project, source_id: `${project}/${id}.md`, type: 'feedback' }));
  }

  const scopedIds = async (query, opts = {}) => (await brain.searchKnowledge({ query, embedding: false, memoryScope: SCOPE, ...opts })).map((r) => r.id);
  const explicitIds = async (query, opts = {}) => (await brain.searchKnowledge({ query, ...opts })).map((r) => r.id);

  test('the scoped MATCH is built from signal terms; the generic builder is byte-for-byte unchanged', () => {
    const PROBE = 'Please fix this memory capture';
    assert.deepStrictEqual(automaticMemoryQueryTerms(PROBE), ['memory', 'capture']);
    assert.strictEqual(buildAutomaticMatchQuery(automaticMemoryQueryTerms(PROBE)), '"memory" OR "capture"');
    // The generic/explicit search keeps its historical expression — every whitespace token, quoted.
    assert.strictEqual(buildMatchQuery(PROBE), '"Please" OR "fix" OR "this" OR "memory" OR "capture"');
    // No signal terms: no expression at all (never an all-stopword fallback).
    assert.strictEqual(buildAutomaticMatchQuery(automaticMemoryQueryTerms('continue')), null);
    assert.strictEqual(buildAutomaticMatchQuery([]), null);
    assert.strictEqual(controlOnlyMemoryPrompt('continue'), true);
    assert.strictEqual(controlOnlyMemoryPrompt(PROBE), false);
    // Operators, quotes and punctuation are never syntax: a term is a BARE token and the expression
    // quotes every one of them, so FTS5 reads `"near"` as a phrase — never as the NEAR operator.
    const hostile = automaticMemoryQueryTerms('" OR NEAR( * ^ AND ) "');
    for (const term of hostile) assert.ok(/^[\p{L}\p{N}.@_+-]+$/u.test(term), `bare token: ${term}`);
    assert.ok(!hostile.includes('or') && !hostile.includes('and'), 'stopwords never reach an expression');
    assert.strictEqual(buildAutomaticMatchQuery(hostile), '"near"');
    assert.strictEqual(buildAutomaticMatchQuery(['or', 'near', '"']), '"or" OR "near"');
    // Unicode letters/numbers, code identifiers and paths survive as BARE terms.
    assert.deepStrictEqual(automaticMemoryQueryTerms('日本語 メモリ capture'), ['日本語', 'メモリ', 'capture']);
    assert.deepStrictEqual(automaticMemoryQueryTerms('/repo/src/agent-memory.js deploy@example.com'),
      ['repo', 'src', 'agent-memory.js', 'deploy@example.com']);
    // A huge input is bounded at 8000 chars, so a term that only exists past the bound is never used.
    const huge = `${'a'.repeat(8000)} beyondthecap`;
    const terms = automaticMemoryQueryTerms(huge);
    assert.strictEqual(terms.length, 1);
    assert.strictEqual(terms[0].length, 8000);
    assert.ok(!terms.includes('beyondthecap'));
    // ...and at most 12 terms are ever produced.
    const many = Array.from({ length: 50 }, (_, i) => `topic${i}`).join(' ');
    assert.strictEqual(automaticMemoryQueryTerms(many).length, 12);
  });

  test('the observed probe — common words no longer admit approval/style noise to the scoped leg', async () => {
    // The genuinely matching memory.
    seed('memory-topic', { object: 'memory capture quality fix' });
    // Rows that only ever matched through the common words. `please`/`this`/`fix` are exactly what the
    // historical expression OR'd in, so these rows ARE FTS-eligible under buildMatchQuery.
    seed('approval-noise', { object: 'Please approve this request' });
    seed('style-noise', { object: 'fix this style' });

    // The historical expression (as the unscoped explicit search still uses it) admits all three.
    const explicit = await explicitIds('Please fix this memory capture', { limit: 10 });
    assert.ok(explicit.includes('memory-topic'));
    assert.ok(explicit.includes('approval-noise'), 'the noise row is genuinely FTS-eligible under the old OR');
    assert.ok(explicit.includes('style-noise'));

    // The scoped automatic leg admits ONLY the row with a real signal term.
    const scoped = await scopedIds('Please fix this memory capture');
    assert.deepStrictEqual(scoped, ['memory-topic']);
  });

  test('a wall of common-word rows cannot steal a one-row scoped window', async () => {
    // Short documents rank well under BM25, so this is a real eligibility test rather than a rank test.
    for (let i = 0; i < 60; i += 1) seed(`noise-${i}`, { object: 'fix this' });
    seed('memory-topic', { object: 'memory capture quality fix' });
    const rows = await brain.searchKnowledge({
      query: 'Please fix this memory capture', embedding: false, memoryScope: SCOPE, limit: 1,
    });
    assert.deepStrictEqual(rows.map((r) => r.id), ['memory-topic'],
      'an ineligible row may never consume a window slot');
    // The same corpus with the historical expression DOES fill its window with noise.
    const explicit = await explicitIds('Please fix this memory capture', { limit: 5 });
    assert.ok(explicit.some((id) => id.startsWith('noise-')),
      'common-word rows are genuinely FTS-eligible under the historical expression');
  });

  test('a scoped control-only query runs NO lexical leg (and never falls back to common words)', async () => {
    seed('continue-note', { object: 'continue please fix this' });
    // A cold control turn has no signal term, so nothing is eligible — the recall producer's own
    // standing-guidance fallback is what answers it (unchanged, and not exercised here).
    assert.deepStrictEqual(await scopedIds('continue'), []);
    assert.deepStrictEqual(await scopedIds('$design-doc $delegate fix them'), []);
    // The row is still reachable through the explicit (unscoped) path — nothing was hidden or deleted.
    assert.deepStrictEqual(await explicitIds('continue', { limit: 5 }), ['continue-note']);
  });

  test('the scope/policy predicate still runs BEFORE the LIMIT, canonical and native together', async () => {
    // 60 rows that match the query but are NOT automatically eligible (no canonical metadata, no
    // binding), ranked ahead of the real ones by BM25.
    for (let i = 0; i < 60; i += 1) seed(`filler-${i}`, { metadata: null, object: 'memory capture' });
    seed('canonical-ok', { object: 'memory capture canonical' });
    nativeRow('native-ok');
    // A canonical note from the IMMEDIATELY older capture policy (2) is omitted — the policy-3 write
    // door is what makes a note's readable content a re-validated owner assertion (never deleted or
    // restatused, and still explicitly reachable below).
    seed('policy2-legacy', { object: 'memory capture legacy', metadata: verifiedMetadata({ kind: 'session', id: 'S1' }, { policy_version: 2 }) });
    // Another session's note is out of scope.
    seed('other-session', { object: 'memory capture other', scope: { kind: 'session', id: 'S2' } });

    const rows = await brain.searchKnowledge({
      query: 'memory capture', embedding: false, memoryScope: NATIVE, limit: 2,
    });
    assert.deepStrictEqual(rows.map((r) => r.id).sort(), ['canonical-ok', 'native-ok']);
    // Nothing was mutated: all 64 rows are still active and still explicitly reachable.
    assert.strictEqual(getDb().prepare("SELECT COUNT(*) AS n FROM knowledge WHERE status = 'active'").get().n, 64);
    const explicit = await explicitIds('memory capture', { limit: 200 });
    assert.ok(explicit.includes('policy2-legacy'));
    assert.ok(explicit.includes('other-session'));
    assert.ok(explicit.includes('filler-0'));
  });

  test('hostile query text cannot reach MATCH as syntax, scoped or generic', async () => {
    seed('memory-topic', { object: 'memory capture' });
    await assert.doesNotReject(() => brain.searchKnowledge({ query: '" OR NEAR( * ^ AND "', embedding: false, memoryScope: SCOPE }));
    await assert.doesNotReject(() => brain.searchKnowledge({ query: '" OR NEAR( * ^ AND "', embedding: false }));
    // The FTS expression is always a bound parameter: a quoted-operator query returns no rows rather
    // than throwing or matching everything.
    assert.deepStrictEqual(await scopedIds('" OR NEAR( * ^ AND "'), []);
    assert.deepStrictEqual(await scopedIds('   '), []);
  });
}

module.exports = { registerAutomaticMemoryQueryContracts };
