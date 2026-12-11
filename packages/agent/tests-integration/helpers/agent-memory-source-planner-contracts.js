'use strict';

/*
 * Acceptance contracts for SOURCE-BOUND automatic capture planning.
 *
 * Registered ONCE from `tests-integration/think-projection-extraction.test.js` (no new `.test.js`
 * file, no duplicated runner wiring), inside that file's already-cloned temp brain, so
 * the one-`initDb()`-per-file rule holds.
 *
 * EVERY fixture here is REAL. The stored custody strings are produced by the REAL shared binder
 * (`bindPromptOrigins`) over real immutable journal rows whose revision is computed by the real shared
 * `computeAuthorityRevision` — never hand-written "proved" JSON. The candidate objects are produced by
 * the REAL strict parser (`parseAgentMemoryCandidates`) over those real rows, so their proof snapshot
 * and v1 faithfulness record are the ones production emits. And every mock CTM scope answer is derived
 * FROM the fixture's own stored proof (`scopeAnswerFor`), so a test can never assert against an
 * authority envelope that never passed the binder.
 *
 * The regression set names the failure modes directly: current-repo-B must not replace the
 * historical repo A; a current generation may differ from the historical one; two prompts in one
 * session with different historical repos cost TWO source calls; three candidates citing ONE actual
 * source cost ONE; a forged candidate proof, a wrong origin/binding/revision/key/provider/generation/
 * repository, an unknown or machine actor, a malformed answer and a throw are all typed refusals or
 * deferrals; a correction carries the active row's exact `expected_revision`.
 */

const {
  encodeSourceFence, bindPromptOrigins,
} = require('@memda/shared/agent-memory-source-binding');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { parseAgentMemoryCandidates } = require('../../extraction/agent-memory-candidates');
const { planAgentMemoryCapture } = require('../../brain/agent-memory-capture');
const brain = require('../../brain.js');
const think = require('../../loops/think');

const SOURCE_ID = 'src-planner';
const SOURCE_FINGERPRINT = 'f'.repeat(64);
const ANSWER = 'acknowledged';
const GENERATION = 4;
// The caller's LIVE facts, deliberately DIFFERENT from every fixture's historical facts (current repo
// B, current generation 99): a valid historical source must survive both.
const LIVE_GENERATION = 99;
const LIVE_REPOSITORY = '/repo/current-checkout-B';

function db() {
  return brain.getDb();
}

// Read one projection row in the shape the extraction batch hands the parser.
function batchRow(key) {
  const row = db().prepare(
    'SELECT stable_key, session_id, turn_id, kind, text, provenance, authority_json'
    + ' FROM conversation_projection_v2 WHERE stable_key = ?',
  ).get(key);
  if (!row) throw new Error(`no projection row for ${key}`);
  return {
    id: `conversation-v2:${key}`, source_id: key, stable_key: key, session_id: row.session_id,
    turn_id: row.turn_id, kind: row.kind, content: row.text, provenance: row.provenance,
    authority_json: row.authority_json,
  };
}

// One REAL immutable journal row, bound by the REAL shared binder into a REAL stored custody string,
// then stored on the projection row the parser/writer read.
// The legal actor/source pair the shared contract requires (an `application` write may never claim
// `owner_ui`): a machine fixture mints a machine source, exactly like a real producer.
const SOURCE_FOR_ACTOR = Object.freeze({ owner: 'owner_ui', application: 'fleet_resolver', peer: 'session_peer' });

function mintAuthority(key, { sessionId, text, actor = 'owner', providerSessionId = `prov-${sessionId}`, repositoryId = null, memoryRepositoryId = null }) {
  const start = 0;
  const end = text.length;
  const entry = {
    origin_id: `origin-${key}`, ctm_session_id: sessionId, provider_session_id: providerSessionId,
    process_generation: GENERATION, actor, source: SOURCE_FOR_ACTOR[actor] || 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(text),
    source_cursor: encodeSourceFence({
      v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: start,
    }),
    coverage_epoch: `epoch-${key}`, source_repository_id: repositoryId,
    source_memory_repository_id: memoryRepositoryId, matched_stable_key: key, created_at_ms: 7,
  };
  entry.authority_revision = computeAuthorityRevision(entry);
  const bound = bindPromptOrigins({
    items: [
      { stable_key: key, kind: 'user_prompt', text, source_position_start: start, source_position_end: end },
      { stable_key: `${key}-answer`, kind: 'assistant_final', text: ANSWER, source_position_start: end, source_position_end: end + ANSWER.length },
    ],
    origins: [entry], window_complete: true, window_start: 0, window_end: end + ANSWER.length,
    position_unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
    ctm_session_id: sessionId, provider_session_id: providerSessionId,
  });
  if (bound.state !== 'ok') throw new Error(`the binder refused the fixture window: ${bound.reason}`);
  db().prepare('UPDATE conversation_projection_v2 SET authority_json = ? WHERE stable_key = ?')
    .run(bound.entries.get(key).authority_json, key);
  return JSON.parse(bound.entries.get(key).authority_json);
}

// A candidate produced by the REAL parser over the REAL stored row: `proof` and `faithfulness` are the
// ones production emits, never hand-written.
function candidateFor(key, over = {}) {
  const row = batchRow(key);
  const raw = [{
    source_id: row.id, key: over.noteKey || `note-${key}`, kind: 'preference', retention: 'reusable',
    assertion_quote: over.assertion || row.content,
    summary_quote: over.summary || row.content,
    application_quote: over.application === undefined ? null : over.application,
    reason_quote: over.reason === undefined ? null : over.reason,
    qualifier_quotes: over.qualifiers || [],
    reach_quote: over.reach === undefined ? null : over.reach,
    scope_hint: over.scopeHint || 'session',
    action: over.action || 'remember',
  }];
  const parsed = parseAgentMemoryCandidates(raw, { memoryById: new Map([[row.id, row]]) });
  if (!parsed.candidates.length) throw new Error(`the parser refused the fixture candidate: ${parsed.rejected[0].reason}`);
  return parsed.candidates[0];
}

// The mock CTM answer, built FROM the fixture's own stored proof. `nested` overrides one or more
// nested `source_authority` fields (the tamper cases); `top` overrides the live identity fields.
function scopeAnswerFor(authority, { sessionId, nested = {}, top = {}, dropNested = false } = {}) {
  const envelope = {
    schema: 1,
    source_key: authority.binding.stable_key,
    source_revision: authority.binding.source_revision,
    actor: authority.origin.actor,
    source: authority.origin.source,
    authority_revision: authority.origin.authority_revision,
    source_process_generation: authority.origin.process_generation,
    source_provider_session_id: authority.binding.provider_session_id,
    source_repository_id: authority.origin.source_repository_id,
    source_memory_repository_id: authority.origin.source_memory_repository_id,
    origin_id: authority.origin.origin_id,
    binding_revision: authority.binding_revision,
    state: 'proved',
    reason: null,
    ...nested,
  };
  const answer = {
    ok: true,
    session_id: sessionId,
    provider_session_id: `prov-live-${sessionId}`,
    client: 'claude',
    process_generation: LIVE_GENERATION,
    repository_id: LIVE_REPOSITORY,
    ...top,
  };
  if (!dropNested) answer.source_authority = envelope;
  return answer;
}

// A resolver stub that answers each (session, key) from the minted fixtures and counts its calls.
function resolverStub(answers) {
  const calls = [];
  const fn = async (sessionId, options = {}) => {
    calls.push({ sessionId, sourceKey: options.sourceKey, sourceRevision: options.sourceRevision });
    const answer = answers[`${sessionId}\u0000${options.sourceKey}`];
    if (answer === undefined) return { ok: false, error: 'session_unknown' };
    return typeof answer === 'function' ? answer(sessionId, options) : answer;
  };
  fn.calls = calls;
  return fn;
}

function registerSourcePlannerContracts({ describe, it, assert, seed, fixtures }) {
  const plan = (candidates, resolveScope) => planAgentMemoryCapture({
    getDb: () => db(), candidates, resolveScope,
  });

  describe('source-bound capture planning', () => {
    it('re-proves the ACTUAL stored source and plans ONE call per unique actual source; the current checkout never replaces the historical repo', async () => {
      seed('sp-a', { sessionId: 'sess-sp', text: 'I always use tabs for indentation.' });
      seed('sp-b', { sessionId: 'sess-sp', text: 'We deploy on Fridays only after sign-off.' });
      const a = mintAuthority('sp-a', { sessionId: 'sess-sp', text: 'I always use tabs for indentation.', repositoryId: '/repo/historical-A' });
      const b = mintAuthority('sp-b', { sessionId: 'sess-sp', text: 'We deploy on Fridays only after sign-off.', repositoryId: '/repo/historical-A' });
      const resolve = resolverStub({
        'sess-sp\u0000sp-a': scopeAnswerFor(a, { sessionId: 'sess-sp' }),
        'sess-sp\u0000sp-b': scopeAnswerFor(b, { sessionId: 'sess-sp' }),
      });
      const result = await plan([candidateFor('sp-a'), candidateFor('sp-b')], resolve);
      assert.equal(result.captured, 2);
      assert.equal(resolve.calls.length, 2, 'one call per unique actual source');
      assert.deepEqual(resolve.calls.map((c) => [c.sourceKey, c.sourceRevision]),
        [['sp-a', a.binding.source_revision], ['sp-b', b.binding.source_revision]]);
      for (const op of result.operations) {
        assert.equal(op.context.session_id, 'sess-sp', 'the ACTUAL source root');
        assert.equal(op.context.repository_id, '/repo/historical-A', 'never the live checkout B');
      }
    });

    it('collapses three candidates that cite one ACTUAL source into ONE resolution', async () => {
      seed('sp-one', { sessionId: 'sess-sp', text: 'Always run the commit gate before landing.' });
      const authority = mintAuthority('sp-one', { sessionId: 'sess-sp', text: 'Always run the commit gate before landing.' });
      const resolve = resolverStub({ 'sess-sp\u0000sp-one': scopeAnswerFor(authority, { sessionId: 'sess-sp' }) });
      const result = await plan([
        candidateFor('sp-one', { noteKey: 'gate-1' }),
        candidateFor('sp-one', { noteKey: 'gate-2' }),
        candidateFor('sp-one', { noteKey: 'gate-3' }),
      ], resolve);
      assert.equal(result.captured, 3);
      assert.equal(resolve.calls.length, 1);
    });

    it('refuses a source whose proof changed between parse and plan, without ever asking CTM', async () => {
      seed('sp-forge', { sessionId: 'sess-sp', text: 'The staging database is rebuilt nightly.' });
      mintAuthority('sp-forge', { sessionId: 'sess-sp', text: 'The staging database is rebuilt nightly.' });
      const forged = candidateFor('sp-forge');
      const resolve = resolverStub({});
      const result = await plan([{
        ...forged,
        proof: { ...forged.proof, origin_id: 'origin-forged', window_end: forged.proof.window_end + 1 },
      }], resolve);
      assert.equal(result.captured, 0);
      assert.deepEqual(result.rejected.map((r) => r.reason), ['source_proof_changed']);
      assert.deepEqual(resolve.calls, [], 'a changed source never reaches the resolver');
    });

    it('refuses a nested source authority that does not equal the ACTUAL stored proof', async () => {
      seed('sp-mismatch', { sessionId: 'sess-sp', text: 'Prefer squash merges in this repository.' });
      const authority = mintAuthority('sp-mismatch', { sessionId: 'sess-sp', text: 'Prefer squash merges in this repository.' });
      const tampers = [
        ['origin_id', 'origin-other'], ['binding_revision', '0'.repeat(64)],
        ['authority_revision', '1'.repeat(64)], ['source_key', 'sp-other'],
        ['source_revision', '2'.repeat(64)], ['source_provider_session_id', 'prov-other'],
        ['source_process_generation', GENERATION + 1], ['source_repository_id', '/repo/other'],
      ];
      for (const [field, value] of tampers) {
        const resolve = resolverStub({
          'sess-sp\u0000sp-mismatch': scopeAnswerFor(authority, { sessionId: 'sess-sp', nested: { [field]: value } }),
        });
        const result = await plan([candidateFor('sp-mismatch')], resolve);
        assert.equal(result.captured, 0, field);
        assert.deepEqual(result.rejected.map((r) => r.reason), ['source_authority_mismatch'], field);
        assert.deepEqual(result.deferredSourceIds, [], `${field}: a mismatch is permanent, never deferred`);
      }
      // An `unknown` nested envelope, and a MISSING one, are the same typed refusal.
      for (const answer of [
        scopeAnswerFor(authority, { sessionId: 'sess-sp', nested: { state: 'unknown', actor: 'unknown', reason: 'source_unknown' } }),
        scopeAnswerFor(authority, { sessionId: 'sess-sp', dropNested: true }),
      ]) {
        const result = await plan([candidateFor('sp-mismatch')], resolverStub({ 'sess-sp\u0000sp-mismatch': answer }));
        assert.equal(result.captured, 0);
        assert.deepEqual(result.rejected.map((r) => r.reason), ['source_authority_mismatch']);
      }
    });

    it('accepts a HISTORICAL source whose live provider/generation/repository differ (a resumed session)', async () => {
      seed('sp-resumed', { sessionId: 'sess-sp', text: 'Keep the release notes in the repository root.' });
      const authority = mintAuthority('sp-resumed', { sessionId: 'sess-sp', text: 'Keep the release notes in the repository root.', repositoryId: '/repo/historical-A' });
      const resolve = resolverStub({
        'sess-sp\u0000sp-resumed': scopeAnswerFor(authority, {
          sessionId: 'sess-sp',
          top: { process_generation: LIVE_GENERATION + 41, provider_session_id: 'prov-relinked', repository_id: '/repo/current-checkout-B' },
        }),
      });
      const result = await plan([candidateFor('sp-resumed')], resolve);
      assert.equal(result.captured, 1);
      assert.equal(result.operations[0].context.repository_id, '/repo/historical-A');
    });

    it('defers a transport failure, a malformed live identity or a foreign root, and refuses a permanent scope refusal', async () => {
      seed('sp-defer', { sessionId: 'sess-sp', text: 'Prefer the smallest diff that works.' });
      const authority = mintAuthority('sp-defer', { sessionId: 'sess-sp', text: 'Prefer the smallest diff that works.' });
      const cases = [
        // The deferred id is the CANONICAL projection id the batch hands over, never a bare source key.
        ['throw', async () => { throw new Error('ctm unreachable'); }, 'identity_unavailable', ['conversation-v2:sp-defer']],
        ['malformed', async () => ({ ok: true, session_id: 'sess-sp' }), 'identity_unavailable', ['conversation-v2:sp-defer']],
        ['foreign root', async () => scopeAnswerFor(authority, { sessionId: 'sess-sp', top: { session_id: 'sess-other' } }), 'identity_unavailable', ['conversation-v2:sp-defer']],
        ['permanent', async () => ({ ok: false, error: 'delegated_worker' }), 'delegated_worker', []],
      ];
      for (const [name, answer, reason, deferred] of cases) {
        const result = await plan([candidateFor('sp-defer')], resolverStub({ 'sess-sp\u0000sp-defer': answer }));
        assert.equal(result.captured, 0, name);
        assert.deepEqual(result.rejected.map((r) => r.reason), [reason], name);
        assert.deepEqual(result.deferredSourceIds, deferred, name);
      }
    });

    it('derives a repository scope from the portable identity, falls back to the local one, and defers when neither exists', async () => {
      // ONE seeded source, re-proved per case: `mintAuthority` MUTATES the stored custody, so each
      // proof must be minted and used IMMEDIATELY — minting all three up front would leave the row
      // carrying only the last one and the planner would (correctly) refuse the stale candidates.
      const text = 'Mirror every release tag into the archive repository.';
      const planFor = async (authorityOptions) => {
        const authority = mintAuthority('sp-repo', { sessionId: 'sess-sp', text, ...authorityOptions });
        return plan([candidateFor('sp-repo', { scopeHint: 'repository' })], resolverStub({
          'sess-sp\u0000sp-repo': scopeAnswerFor(authority, { sessionId: 'sess-sp' }),
        }));
      };
      seed('sp-repo', { sessionId: 'sess-sp', text });

      const withPortable = await planFor({ repositoryId: '/repo/local-A', memoryRepositoryId: 'memory-repo-portable' });
      assert.equal(withPortable.captured, 1);
      assert.deepEqual(withPortable.operations[0].note.scope, { kind: 'repository', id: 'memory-repo-portable' });
      assert.equal(withPortable.operations[0].context.memory_repository_id, 'memory-repo-portable');
      // The two context axes are SEMANTICALLY PRECISE. The note's scope is the PORTABLE
      // identity, while `context.repository_id` stays the historical LOCAL identity — the portable id is
      // never copied into the local axis (the old prototype pinned exactly that).
      assert.equal(withPortable.operations[0].context.repository_id, '/repo/local-A');

      const withLocal = await planFor({ repositoryId: '/repo/local-A' });
      assert.equal(withLocal.captured, 1);
      assert.deepEqual(withLocal.operations[0].note.scope, { kind: 'repository', id: '/repo/local-A' });
      assert.equal(withLocal.operations[0].context.memory_repository_id, null);
      assert.equal(withLocal.operations[0].context.repository_id, '/repo/local-A');

      const unresolved = await planFor({});
      assert.equal(unresolved.captured, 0);
      assert.deepEqual(unresolved.rejected.map((r) => r.reason), ['repository_unresolved']);
      assert.deepEqual(unresolved.deferredSourceIds, ['conversation-v2:sp-repo']);
    });

    it('grants global reach only for a parser-certified literal reach span in the ACTUAL source', async () => {
      seed('sp-global', { sessionId: 'sess-sp', text: 'Across all my projects, always pin the toolchain version.' });
      const authority = mintAuthority('sp-global', { sessionId: 'sess-sp', text: 'Across all my projects, always pin the toolchain version.' });
      const resolve = () => resolverStub({ 'sess-sp\u0000sp-global': scopeAnswerFor(authority, { sessionId: 'sess-sp' }) });
      const granted = await plan([candidateFor('sp-global', { scopeHint: 'global', reach: 'Across all my projects' })], resolve());
      assert.equal(granted.captured, 1);
      assert.deepEqual(granted.operations[0].note.scope, { kind: 'global', id: 'owner' });
      assert.equal(granted.operations[0].context.allow_global, true);
      assert.equal(granted.operations[0].context.repository_id, null, 'a global note borrows no repository');

      // The same hint WITHOUT the parser's literal grant is a permanent refusal, never a promotion.
      const forged = candidateFor('sp-global');
      const refused = await plan([{ ...forged, scope_hint: 'global', global_phrase: false }], resolve());
      assert.equal(refused.captured, 0);
      assert.deepEqual(refused.rejected.map((r) => r.reason), ['global_not_permitted']);
    });

    it('refuses a note whose v1 fidelity record does not describe the ACTUAL source', async () => {
      seed('sp-fidelity', { sessionId: 'sess-sp', text: 'Never commit directly to main.' });
      const authority = mintAuthority('sp-fidelity', { sessionId: 'sess-sp', text: 'Never commit directly to main.' });
      const resolve = resolverStub({ 'sess-sp\u0000sp-fidelity': scopeAnswerFor(authority, { sessionId: 'sess-sp' }) });
      const forged = candidateFor('sp-fidelity');
      const cases = [
        ['paraphrased assertion', { ...forged, faithfulness: { ...forged.faithfulness, assertion_quote: 'Never commit to main' } }],
        ['wrong version', { ...forged, faithfulness: { ...forged.faithfulness, version: 2 } }],
        ['missing record', { ...forged, faithfulness: null }],
      ];
      for (const [name, candidate] of cases) {
        const result = await plan([candidate], resolve);
        assert.equal(result.captured, 0, name);
        assert.equal(result.rejected.length, 1, name);
      }
      // The exact record the parser emitted IS accepted, and the operation ships it as plain data.
      const ok = await plan([forged], resolve);
      assert.equal(ok.captured, 1);
      assert.equal(ok.operations[0].faithfulness.version, 1);
      assert.equal(JSON.stringify(ok.operations[0]).includes('"source"'), false, 'no raw source envelope crosses the wire');
    });

    it('carries the active row\'s exact revision for a correction and refuses a correction with no target', async () => {
      seed('sp-correct', { sessionId: 'sess-sp', text: 'Stop using tabs; use spaces from now on.' });
      const authority = mintAuthority('sp-correct', { sessionId: 'sess-sp', text: 'Stop using tabs; use spaces from now on.' });
      const resolve = () => resolverStub({ 'sess-sp\u0000sp-correct': scopeAnswerFor(authority, { sessionId: 'sess-sp' }) });
      const candidate = candidateFor('sp-correct', { action: 'correct', noteKey: 'indent-style' });

      const missing = await plan([candidate], resolve());
      assert.equal(missing.captured, 0);
      assert.deepEqual(missing.rejected.map((r) => r.reason), ['correction_target_missing']);

      const rowId = 'mem-sp-correct-1';
      db().prepare(`INSERT INTO knowledge
           (id, category, subject, predicate, object, status, extraction_method, metadata_json, first_seen, last_confirmed)
         VALUES (?, 'preference', 'owner', 'indent-style', 'use spaces', 'active', 'agent-memory', ?, '2026-01-01', '2026-01-01')`)
        .run(rowId, JSON.stringify({
          agent_memory: { scope_verified: true, scope: { kind: 'session', id: 'sess-sp' }, key: 'indent-style', revision: 3 },
        }));
      const corrected = await plan([candidate], resolve());
      assert.equal(corrected.captured, 1);
      assert.equal(corrected.operations[0].action, 'correct');
      assert.equal(corrected.operations[0].id, rowId);
      assert.equal(corrected.operations[0].expected_revision, 3);
    });

    it('refuses a machine-authored row and a non-prompt row outright', async () => {
      seed('sp-machine', { sessionId: 'sess-sp', text: 'The build pipeline sets the version automatically.' });
      const authority = mintAuthority('sp-machine', { sessionId: 'sess-sp', text: 'The build pipeline sets the version automatically.', actor: 'application' });
      assert.equal(authority.origin.actor, 'application', 'the fixture really is a machine write');
      // The parser itself refuses a machine row, so the planner is handed a forged candidate for it.
      const resolve = resolverStub({});
      const forged = {
        source_id: 'conversation-v2:sp-machine', noteKey: 'machine-note', key: 'machine-note',
        kind: 'preference', summary: 'x', body: 'x', why: null, how_to_apply: null, quote: 'x',
        qualifiers: [], reach: null, scope_hint: 'session', action: 'remember', global_phrase: false,
      };
      const result = await plan([forged], resolve);
      assert.equal(result.captured, 0);
      assert.deepEqual(result.rejected.map((r) => r.reason), ['source_authority_unproved']);
      assert.deepEqual(resolve.calls, []);
    });
  // ── the new mandatory axes, the plan/write rebind door, and the
  // phrase-free repository fact ──────────────────────────────────────────────────────────────────
  it('a proof snapshot missing a revision axis is refused BEFORE any CTM call', async () => {
    seed('cap-axes', { sessionId: 'sess-axes', text: 'Always run the commit gate before landing.' });
    const full = fixtures.parsedCandidate('cap-axes');
    assert.equal(typeof full.proof.authority_revision, 'string', 'the parser always emits authority_revision');
    assert.equal(typeof full.proof.binding_revision, 'string', 'and binding_revision');
    for (const axis of ['authority_revision', 'binding_revision']) {
      const resolve = fixtures.scopeStub({ 'sess-axes': fixtures.trustedScope('sess-axes') });
      const proof = { ...full.proof };
      delete proof[axis];
      const plan = await planAgentMemoryCapture({
        getDb: () => brain.getDb(), candidates: [{ ...full, proof }], resolveScope: resolve,
      });
      assert.equal(plan.captured, 0, axis);
      assert.deepEqual(plan.rejected.map((r) => r.reason), ['source_proof_changed'], axis);
      assert.deepEqual(resolve.calls, [], `${axis}: a thinner proof is never a weaker check`);
    }
  });

  it('a source REBOUND between planning and the write door is refused even when its text is unchanged', async () => {
    const text = 'Always mirror every release tag into the archive repository.';
    seed('cap-rebind', { sessionId: 'sess-rb', text });
    const resolve = fixtures.scopeStub({ 'sess-rb': fixtures.trustedScope('sess-rb') });
    // The window think owns: planning has already read the proof, the write door has not run yet.
    const rebind = async () => {
      fixtures.mintAuthority('cap-rebind', { sessionId: 'sess-rb', text, originTag: 'cap-rebind-v2' });
      return [];
    };
    let captured = 0;
    let thrown = null;
    try {
      const result = await think.runOnce({
        placement: fixtures.placement, resolveAgentMemoryScope: resolve, verdictFn: rebind,
        extractFn: fixtures.captureExtract(() => [fixtures.candidate('cap-rebind', { key: 'mirror-tags' })]),
      });
      captured = result.agentMemoryCaptured;
    } catch (error) { thrown = error && error.code; }
    assert.equal(captured, 0, 'the rebound source is not written under the stale proof');
    assert.equal(fixtures.noteRow('mirror-tags').length, 0);
    assert.equal(fixtures.extractionRow('cap-rebind').status, 'failed',
      'the write door refused, so the source stays retryable rather than processed');
    assert.ok(thrown === null || thrown === 'AGENT_MEMORY_EVIDENCE_RACE', `unexpected throw: ${thrown}`);
  });

  it('a repository hint needs the ACTUAL source-time repository, not a repository phrase', async () => {
    // The bare release-mirror fact: no "in this repository" phrase anywhere in the owner's words.
    seed('cap-bare-repo', {
      sessionId: 'sess-bare', text: 'Mirror every release tag into the archive repository.',
      repositoryId: 'repo-archive',
    });
    const resolve = fixtures.scopeStub({ 'sess-bare': fixtures.trustedScope('sess-bare', { repository_id: 'repo-live-checkout' }) });
    const result = await think.runOnce({
      placement: fixtures.placement, resolveAgentMemoryScope: resolve,
      extractFn: fixtures.captureExtract(() => [fixtures.candidate('cap-bare-repo', { key: 'mirror-tags', scope_hint: 'repository' })]),
    });
    assert.equal(result.agentMemoryCaptured, 1, 'the source-time repository is the whole requirement');
    const [row] = fixtures.noteRow('mirror-tags');
    assert.deepEqual(fixtures.metadataOf(row).scope, { kind: 'repository', id: 'repo-archive' },
      'the ACTUAL historical project boundary, never the live checkout');
    assert.equal(fixtures.metadataOf(row).evidence[0].authority.origin_id, 'origin-cap-bare-repo',
      'the persisted reference keeps the minimal proof snapshot the planner shipped');

    // The same hint with NO source-time repository still defers — there is no phrase to fall back on.
    seed('cap-bare-none', { sessionId: 'sess-bare', text: 'Mirror every release tag into the archive repository.' });
    const noRepo = await think.runOnce({
      placement: fixtures.placement, resolveAgentMemoryScope: resolve,
      extractFn: fixtures.captureExtract(() => [fixtures.candidate('cap-bare-none', { key: 'mirror-tags-none', scope_hint: 'repository' })]),
    });
    assert.equal(noRepo.agentMemoryCaptured, 0);
    assert.equal(fixtures.noteRow('mirror-tags-none').length, 0);
  });


  });
}

module.exports = { registerSourcePlannerContracts };
