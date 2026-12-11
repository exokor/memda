'use strict';

/*
 * The behavioural contracts of the AUTHORITATIVE WRITE DOOR — source proof, verbatim assertion
 * validation, the persisted fidelity record and the assertion fingerprint, and the failure modes that
 * must write nothing.
 *
 * The helper owns the CASES; the host file
 * (`tests-integration/knowledge-write-contract.test/parts/agent-notes.js`) owns the runner wiring and
 * calls `registerAgentMemoryWriteFidelityContracts({ test, assert, f })` ONCE — so this coverage needs
 * no new `.test.js` entry and no file-size-ceiling change.
 *
 * FIXTURE AUTHORITY IS REAL, NOT HAND-WRITTEN. Every stored `authority_json` below is produced by the
 * ACTUAL shared binder (`packages/shared/agent-memory-source-binding.js#bindPromptOrigins`) over a well-formed
 * journal row whose `authority_revision` is computed by the shared
 * `packages/shared/agent-memory-origin-authority.js#computeAuthorityRevision`, and the row is written through
 * the REAL projection store operation with the page's own `originSchema: 1` flag (the host file's
 * `commitOwnerProjection` fixture). No literal 'proved' JSON exists in this file.
 *
 * The corpus is SYNTHETIC (no real PII, no captured owner text).
 */

const fs = require('node:fs');
const path = require('node:path');

const { createEvidenceResolver } = require('../../brain/agent-memory-evidence');
const { assertionFingerprint } = require('@memda/shared/agent-memory-faithfulness');
// The ACTUAL runtime note-selection path, imported READ-ONLY. The
// automatic read path is `recallAgentMemory` (scoped search → per-candidate re-validation → typed
// omission); the exported `readAgentMemory` is the explicit by-id storage read the same module owns.
// Needs no production edit here — it is the shared validator underneath both — so this case
// drives the REAL modules instead of re-asserting the resolver seam.
const {
  readAgentMemory: readAgentMemoryAtRuntime,
  recallAgentMemory,
} = require('../../brain/agent-memory-recall');
const { applyConversationFeedPage, commitThinkExtraction } = require('../../loops/brain-custom-writes');
const { registerAgentMemoryAssertionContracts } = require('./agent-memory-assertion-contracts');

/**
 * The ONE fixture bundle BOTH contract helpers are registered with, over the host part's own runner
 * wiring — so no new `.test.js` entry and no second runner exists, and the two helpers can never drift
 * onto different fixtures.
 *
 * `session`, `repo` and `getAgentMemory` are LIVE accessors, not values: the host part allocates a fresh
 * verified session id AND a fresh verified repository per test — one note per (verified scope,
 * whole assertion), so two tests writing the same paragraph must not share a scope, or the second would
 * legitimately REUSE the first, or refuse against a competitor whose source an earlier test mutated, and
 * the storage module itself is only created in the host part's `before()` hook. A registration-time
 * snapshot would freeze one scope pair — and an `undefined` module — for every test in the file.
 */
function registerAgentMemoryContracts({
  test, assert, session, repo, getAgentMemory, brain, commitAgentMemory, context, PARA,
  hashSourceContent, humanMemory, evidenceFor, note, ownerCustody, commitOwnerProjection, testDir,
}) {
  const f = {
    brain,
    commitAgentMemory,
    readAgentMemory: (args) => getAgentMemory().readAgentMemory(args),
    context,
    get SESSION() { return session(); },
    get REPO() { return repo(); },
    PARA,
    hashSourceContent,
    humanMemory,
    evidenceFor,
    note,
    ownerCustody,
    commitOwnerProjection,
    testDir,
  };
  // The authoritative WRITE DOOR — source proof, verbatim assertion validation,
  // the persisted fidelity record/fingerprint and the no-write failure modes.
  registerAgentMemoryWriteFidelityContracts({ test, assert, f });
  // The indexed exact-assertion identity, occurrence provenance and equivalent forget.
  registerAgentMemoryAssertionContracts({ test, assert, f });
}

// A synthetic owner document with TWO paragraphs, so a multi-paragraph assertion and a clipped
// fragment of one paragraph are both expressible without touching the host corpus.
const TWO_PARAGRAPHS = 'Use staging.\nOnly after approval.\n\nNever push to main.';
const FIRST_PARAGRAPH = 'Use staging.\nOnly after approval.';
// A paragraph that carries the owner's own explicit GLOBAL generalization, so a global-scope write
// has a real reach span to be admitted by the shared phrase policy.
const GLOBAL_PARAGRAPH = 'Never push to main across all projects.';
// A paragraph that names THIS project — a repository reach, never a global generalization.
const REPOSITORY_PARAGRAPH = 'Never push to main in this project.';

function registerAgentMemoryWriteFidelityContracts({ test, assert, f }) {
  const {
    brain, commitAgentMemory, readAgentMemory, context,
    PARA, hashSourceContent, humanMemory, evidenceFor, note, ownerCustody, commitOwnerProjection,
  } = f;
  // The fixture's CURRENT per-test session/repository, read at CALL time — never a
  // registration-time snapshot (see `registerAgentMemoryContracts` above).
  const session = () => f.SESSION;
  const repo = () => f.REPO;
  const resolver = createEvidenceResolver({ getDb: () => brain.getDb() });
  const agentRows = () => brain.getDb()
    .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' ORDER BY rowid").all();
  const metaOf = (id) => JSON.parse(brain.getKnowledge(id).metadata_json).agent_memory;

  // One projection row whose stored custody PROVES (or, for the refusal cases, fails to prove) the
  // owner for exactly its own key/root/text. `over` carries only the CUSTODY axes — the page item
  // itself keeps its closed durable shape.
  //
  // POSITIVE fixtures go through the REAL CTM page owner operation below, which marks the row
  // origin='ctm' through the actual subscriber path and creates NO canonical Chat session/turn. That
  // is what the writer's unchanged provenance gate requires: a store-only projection row with a
  // `turn-*` id but no canonical Chat turn is (correctly) refused `provenance_failed`. NEGATIVE cases
  // keep using `f.commitOwnerProjection`, which is exactly the unmarked/other-origin shape they assert
  // against, so that fixture's semantics are unchanged.
  let ctmFeedSeq = 0;
  function commitCtmProjection(item, state = { epoch: 'epoch-feed' }) {
    ctmFeedSeq += 1;
    return applyConversationFeedPage({
      originSchema: 1,
      events: [{
        event_id: ctmFeedSeq, change_kind: 'new', stable_key: item.stableKey,
        session_id: item.sessionId, visible: 1, item,
      }],
      state,
    });
  }

  function project(key, text, over = {}) {
    const item = {
      stableKey: key, sessionId: session(), turnId: `turn-${key}`, kind: 'user_prompt',
      text, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000, positionKey: `p-${key}`,
      authority: ownerCustody({
        sessionId: session(), key, text, actor: over.actor, source: over.source,
        providerSessionId: over.providerSessionId,
        // The proof's OWN historical reach. A repository-scoped write asserts the source really
        // reached that repository, so a positive fixture must carry the intended value rather than a
        // null placeholder — the null case is asserted separately as a refusal.
        repositoryId: over.repositoryId, memoryRepositoryId: over.memoryRepositoryId,
      }),
    };
    commitCtmProjection(item);
    return item;
  }

  // TEST-ONLY race seam: replace a projection row's stored CUSTODY with a NEW REAL binder proof
  // (same key/text/session, new binding) while leaving the row's registration ledger — and therefore
  // the note derived from it — alone. The REAL store operation above deliberately INVALIDATES the
  // notes derived from the row it rewrites (covered by the full-projection case above), which is
  // correct but is a DIFFERENT contract: it would remove the correction target and refuse the write
  // `not_found` before the write door ever compared proofs. This seam exists only to make the
  // plan→write source mutation observable AT the authority door; no production path takes it, the row
  // is otherwise byte-identical, and every string it writes was minted by the real shared binder.
  function mutateSourceAuthority(key, authority) {
    const changed = brain.getDb().prepare(
      'UPDATE conversation_projection_v2 SET authority_json = ? WHERE stable_key = ?',
    ).run(authority, key).changes;
    assert.equal(changed, 1, 'the race seam rewrote exactly one stored proof');
  }

  const evidenceOf = (row, quote) => ([{
    source_id: `conversation-v2:${row.stableKey}`,
    revision: hashSourceContent(row.text), role: 'user', quote,
  }]);

  // ── Only a source-level PROVED owner is evidence ──────────────────────────────────────────────

  test('application/peer/unknown custody, a missing document and a tampered one are all refused', () => {
    const before = agentRows().length;
    for (const [actor, source] of [['application', 'fleet_resolver'], ['peer', 'session_peer'], ['unknown', 'unknown']]) {
      const key = `wf-actor-${actor}`;
      const text = `${PARA.tabs}\n\nsubscriber text for ${key}`;
      project(key, text, { actor, source });
      const refused = commitAgentMemory({
        action: 'remember', note: note({ key: `${key}-note` }),
        evidence: evidenceOf({ stableKey: key, text }, PARA.tabs), context: context(),
      });
      assert.equal(refused.ok, false, actor);
      assert.equal(refused.reason, 'source_authority_unproved', actor);
    }

    // A row with NO stored custody at all (the pre-custody canonical Chat shape) proves nothing.
    const bareText = `${PARA.tabs}\n\nno custody here`;
    brain.getDb().prepare(
      `INSERT INTO conversation_projection_v2
         (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,provider,model,created_at_ms,position_key)
       VALUES ('wf-missing',?,'turn-wf-missing','user_prompt',?,x'','human','','claude',NULL,1,'p-wf-missing')`,
    ).run(session(), bareText);
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-missing-note' }),
      evidence: evidenceOf({ stableKey: 'wf-missing', text: bareText }, PARA.tabs), context: context(),
    }).reason, 'source_authority_unproved');

    // A tampered document: the custody is real, but its own retained binding is edited AFTER the
    // binder produced it, so the shared validator's recomputation refuses it.
    const key = 'wf-tampered';
    const text = `${PARA.tabs}\n\nsubscriber text for ${key}`;
    const tampered = JSON.parse(ownerCustody({ sessionId: session(), key, text }));
    tampered.binding.position_start += 1;
    brain.getDb().prepare(
      `INSERT INTO conversation_projection_v2
         (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,provider,model,created_at_ms,position_key)
       VALUES (?,?,'turn-wf-tampered','user_prompt',?,x'','human',?,'claude',NULL,1,'p-wf-tampered')`,
    ).run(key, session(), text, JSON.stringify(tampered));
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-tampered-note' }),
      evidence: evidenceOf({ stableKey: key, text }, PARA.tabs), context: context(),
    }).reason, 'source_authority_unproved');

    assert.equal(agentRows().length, before, 'no refusal wrote a note');
  });

  // ── The owner's words are the DECODED ANSWER, never the envelope the reply arrived in ───────────
  //
  // A question-card reply is persisted as ONE user row whose raw text is the harness envelope. Only its
  // `answer` is the owner's; the question in the same row is the AGENT's. The write door now enforces
  // that inside the shared fidelity validator, so the raw custody/revision axis is untouched and the
  // same rule covers the parser, the planner, the writer and recall's re-derivation.
  const ANSWER_TAG = 'send_user_message_question_reply';
  const nativeReply = (answers) => `<${ANSWER_TAG}>${JSON.stringify(answers)}</${ANSWER_TAG}>`;

  test('a native structured reply writes from its DECODED answer under RAW custody; the agent question never authorizes', () => {
    const before = agentRows().length;
    // The answer carries a DOUBLE QUOTE, which the harness envelope stores ESCAPED (\"). The raw
    // wrapper therefore does NOT contain the answer as a substring, so the acceptance below can only
    // come from DECODING the reply — never from an unescaped substring hit.
    const ANSWER = 'I prefer "copper" markers in this repository.';
    const QUESTION = 'Should I merge example-branch now?';
    const wrapper = nativeReply([{ answer: ANSWER, question: QUESTION, questionItemId: 'q1' }]);
    assert.equal(wrapper.includes(ANSWER), false, 'the raw envelope carries the escaped form, not the answer');
    project('wf-answer', wrapper);

    // The decoded answer is the owner's own complete paragraph, so the write succeeds — over the RAW
    // row's custody and revision, which are never projected or replaced.
    const written = commitAgentMemory({
      action: 'remember',
      note: note({ key: 'wf-answer-note', body: ANSWER, summary: ANSWER }),
      evidence: evidenceOf({ stableKey: 'wf-answer', text: wrapper }, ANSWER),
      context: context(),
    });
    assert.equal(written.ok, true);
    const stored = metaOf(written.id);
    assert.equal(stored.body, ANSWER, 'the stored assertion is the decoded answer');
    assert.equal(stored.evidence[0].quote, ANSWER);
    assert.equal(stored.evidence[0].revision, hashSourceContent(wrapper),
      'the persisted revision is the RAW envelope hash — custody is never projected');

    // The agent's own question is literally IN that same stored row and is refused: nothing is written.
    const questionRef = evidenceOf({ stableKey: 'wf-answer', text: wrapper }, QUESTION);
    assert.equal(commitAgentMemory({
      action: 'remember',
      note: note({ key: 'wf-answer-question', body: QUESTION, summary: 'merge example-branch' }),
      evidence: questionRef, context: context(),
    }).reason, 'quote_mismatch');
    // The WHOLE envelope (answer + question + ids) is not one answer's words either…
    assert.equal(commitAgentMemory({
      action: 'remember',
      note: note({ key: 'wf-answer-envelope', body: wrapper, summary: 'merge example-branch' }),
      evidence: evidenceOf({ stableKey: 'wf-answer', text: wrapper }, wrapper), context: context(),
    }).reason, 'quote_mismatch');
    // …and a span stitched across two answers is never admitted, even though both answers are the
    // owner's: the two sections are never joined into one haystack. The quote here is the EXACT text
    // the extraction display renders for this row (`Rule one.\n\nRule two.` — the decoded sections
    // joined by a blank line, asserted against the real renderer in
    // `tests-integration/think-projection-extraction.test.js`), so a model that copies the preview
    // back still cannot write it as one assertion.
    const twoAnswers = nativeReply([{ answer: 'Rule one.', question: QUESTION, questionItemId: 'q1' },
      { answer: 'Rule two.', question: QUESTION, questionItemId: 'q1' }]);
    project('wf-answer-two', twoAnswers);
    assert.equal(commitAgentMemory({
      action: 'remember',
      note: note({ key: 'wf-answer-joined', body: 'Rule one.\n\nRule two.', summary: 'Rule one.' }),
      evidence: evidenceOf({ stableKey: 'wf-answer-two', text: twoAnswers }, 'Rule one.\n\nRule two.'), context: context(),
    }).reason, 'quote_mismatch');
    assert.equal(agentRows().length, before + 1, 'only the decoded-answer note was written');
  });

  // ── The omission proved at the ACTUAL runtime, over REAL stored notes ────────────────────────────
  //
  // The lane that decides what an automatic brief may inject is `recallAgentMemory` in
  // `brain/agent-memory-recall.js`: ONE scoped lexical search hands candidate ids to `_readCandidate`,
  // which re-validates evidence → authority → assertion and OMITS a row with a typed code (no status
  // mutation, no deletion). Re-asserting the resolver seam is NOT that proof, so this case drives the
  // real module over three REAL rows in one scope: an EXISTING policy-3 note written under the OLD raw
  // reading (whole envelope as body and quote — a paragraph-aligned span of the raw row then, which the
  // write door now refuses), the same source read correctly today, and an untouched plain note.
  test('runtime recall: an EXISTING envelope-derived policy-3 note is omitted (quote_mismatch) while decoded-answer and plain notes are still returned', async () => {
    const identity = { session_id: session(), repository_id: repo() };
    const ANSWER = 'Owner prefers copper markers in this repository.';
    const wrapper = nativeReply([{ answer: ANSWER, question: 'Which marker style should I use?', questionItemId: 'q1' }]);
    const key = 'wf-recall-answer';
    const sourceId = `conversation-v2:${key}`;
    project(key, wrapper);
    const sourceBefore = brain.getDb()
      .prepare('SELECT * FROM conversation_projection_v2 WHERE stable_key = ?').get(key);
    assert.equal(sourceBefore.text, wrapper, 'the fixture row is the raw envelope, byte for byte');

    // (1) The legacy row, exactly as the OLD raw reading stored it: body AND authorizing quote are the
    // whole envelope (a complete, paragraph-aligned span of the raw row under the old rule), the
    // revision is the RAW hash, the custody snapshot is the source's CURRENT real proof, and the v1
    // fidelity record/fingerprint agree with those raw-paragraph semantics. Inserted directly because
    // the write door now refuses this shape — the point is an ALREADY-STORED note.
    const proved = resolver.resolveSource(sourceId);
    assert.equal(proved.role, 'user', 'the fixture source really proves the owner');
    const scope = { kind: 'session', id: session() };
    const legacyId = brain.insertKnowledge({
      category: 'preference', subject: session(), predicate: 'wf-recall-legacy-rule', object: 'copper markers',
      confidence: 0.5, source_memory_ids: JSON.stringify([sourceId]), extraction_method: 'agent-memory',
      metadata_json: JSON.stringify({
        agent_memory: {
          version: 1, type: 'preference', kind: 'preference', key: 'wf-recall-legacy-rule',
          summary: 'copper markers', body: wrapper, why: null, how_to_apply: null, scope,
          evidence: [{
            source_id: sourceId, revision: hashSourceContent(wrapper), role: 'user', quote: wrapper,
            authority: proved.authority,
          }],
          revision: 1, policy_version: 3, scope_verified: true,
          fidelity: {
            version: 1, assertion_quote: wrapper, summary_quote: 'copper markers',
            application_quote: null, reason_quote: null, qualifier_quotes: [], reach_quote: null,
            assertion_span: { start: 0, end: wrapper.length },
          },
          assertion_fingerprint: assertionFingerprint({ scope, assertion_quote: wrapper }).fingerprint,
        },
      }),
    }).id;
    const legacyStoredBefore = brain.getKnowledge(legacyId);

    // (2) The SAME source read correctly today — a note whose quote IS the decoded answer — through
    // the REAL write door, so no policy-3 record here is hand-forged…
    const decoded = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-recall-decoded', body: ANSWER, summary: ANSWER }),
      evidence: evidenceOf({ stableKey: key, text: wrapper }, ANSWER), context: context(),
    });
    assert.equal(decoded.ok, true, JSON.stringify(decoded));
    // (3) …and a plain (un-enveloped) policy-3 note in the same scope, whose lane must stay untouched.
    const plainText = 'Owner prefers copper markers over plastic ones.';
    const plain = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-recall-plain', body: plainText, summary: 'copper markers' }),
      evidence: evidenceFor(humanMemory(plainText), plainText), context: context(),
    });
    assert.equal(plain.ok, true, JSON.stringify(plain));
    // The stored corpus is complete: what the READ path must not change is this exact state.
    const rowsBeforeRead = brain.getDb().prepare('SELECT COUNT(*) n FROM knowledge').get().n;

    // The ACTUAL runtime note selection: one scoped lexical search over this session's own scope.
    const recall = await recallAgentMemory({ query: 'copper markers', limit: 10, identity });
    assert.equal(recall.status, 'ok');
    assert.deepEqual(recall.notes.map((n) => n.id).sort(), [decoded.id, plain.id].sort(),
      'exactly the two answer-provable notes are returned');
    assert.deepEqual(recall.diagnostics.filter((entry) => entry.id === legacyId),
      [{ code: 'quote_mismatch', id: legacyId }],
      'the already-stored envelope-derived note is omitted with the read path\'s own typed code');
    assert.equal(recall.observation.omission_counts.quote_mismatch, 1);

    // The omission is the ANSWER PROJECTION, not the legacy-capture gate and not a broken proof: the
    // same row reads back through the real explicit read as an ACTIVE, policy-3 note whose resolution
    // reaches a proved owner.
    const explicit = readAgentMemoryAtRuntime({ id: legacyId, identity });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.found, true);
    assert.equal(explicit.policy_version, 3, 'the row is never omitted as legacy_capture_unverified');
    assert.equal(explicit.status, 'active');
    assert.equal(explicit.evidence[0].quote, wrapper, 'the stored quote is still the OLD raw envelope');

    // Nothing the read path touched moved: the raw source row, the row statuses and the row count.
    assert.deepEqual(brain.getDb().prepare('SELECT * FROM conversation_projection_v2 WHERE stable_key = ?').get(key),
      sourceBefore, 'the raw source row is byte-identical after the read');
    assert.equal(hashSourceContent(sourceBefore.text), hashSourceContent(wrapper), 'the source hash is unchanged');
    assert.equal(brain.getKnowledge(legacyId).status, 'active', 'an omission mutates no status');
    assert.deepEqual(brain.getKnowledge(legacyId), legacyStoredBefore,
      'the omitted row is byte-identical: no rewrite, no tombstone, no revision bump');
    assert.equal(brain.getKnowledge(decoded.id).status, 'active');
    assert.equal(brain.getKnowledge(plain.id).status, 'active');
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) n FROM knowledge').get().n, rowsBeforeRead,
      'the read path wrote no row: an omission is neither a write nor a deletion');
  });

  test('a wrong root, a wrong key and a changed source hash each refuse without writing', () => {
    const before = agentRows().length;

    // The custody is real but bound to ANOTHER root: the reader's own root is what must match.
    const rootText = `${PARA.tabs}\n\nsubscriber text for wf-root`;
    commitOwnerProjection({
      stableKey: 'wf-root', sessionId: session(), turnId: 'turn-wf-root', kind: 'user_prompt',
      text: rootText, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000,
      positionKey: 'p-wf-root',
      authority: ownerCustody({ sessionId: 'ctm-different-root', key: 'wf-root', text: rootText }),
    });
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-root-note' }),
      evidence: evidenceOf({ stableKey: 'wf-root', text: rootText }, PARA.tabs), context: context(),
    }).reason, 'source_authority_unproved');

    // The custody is real but bound to ANOTHER stable key.
    const keyText = `${PARA.tabs}\n\nsubscriber text for wf-key-b`;
    commitOwnerProjection({
      stableKey: 'wf-key-b', sessionId: session(), turnId: 'turn-wf-key-b', kind: 'user_prompt',
      text: keyText, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000,
      positionKey: 'p-wf-key-b',
      authority: ownerCustody({ sessionId: session(), key: 'wf-key-a', text: keyText }),
    });
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-key-note' }),
      evidence: evidenceOf({ stableKey: 'wf-key-b', text: keyText }, PARA.tabs), context: context(),
    }).reason, 'source_authority_unproved');

    // The custody is real but was made for OTHER text: the source revision no longer recomputes.
    const hashText = `${PARA.tabs}\n\nsubscriber text for wf-hash`;
    commitOwnerProjection({
      stableKey: 'wf-hash', sessionId: session(), turnId: 'turn-wf-hash', kind: 'user_prompt',
      text: hashText, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000,
      positionKey: 'p-wf-hash',
      authority: ownerCustody({ sessionId: session(), key: 'wf-hash', text: `${PARA.tabs}\n\nother text` }),
    });
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-hash-note' }),
      evidence: evidenceOf({ stableKey: 'wf-hash', text: hashText }, PARA.tabs), context: context(),
    }).reason, 'source_authority_unproved');

    assert.equal(agentRows().length, before, 'no refusal wrote a note');
  });

  test('a forged coding owner label and a non-prompt row are refused, a proved owner is accepted', () => {
    const before = agentRows().length;

    const accepted = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-bare-role' }),
      evidence: evidenceFor(humanMemory()), context: context(),
    });
    assert.equal(accepted.ok, true, `refused: ${JSON.stringify(accepted)}`);
    assert.equal(metaOf(accepted.id).policy_version, 3);

    // A legacy coding type whose stored direction/metadata CLAIMS the owner is still not owner
    // evidence: its own type cannot prove who composed it.
    const codingId = brain.insertMemory({
      source: 'coding_session', memory_type: 'coding_session_user_message', direction: 'outbound',
      metadata: JSON.stringify({ owner: true, sender: 'owner' }),
      content: `${PARA.tabs}\n\nforged coding row`, timestamp: '2026-05-01T10:00:00.000Z',
    }).id;
    const forged = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-forged-coding' }),
      evidence: [{
        source_id: codingId, revision: hashSourceContent(brain.getMemory(codingId).content),
        role: 'user', quote: PARA.tabs,
      }],
      context: context(),
    });
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, 'role_mismatch');

    // A row that exists but is not a user_prompt is not owner evidence either.
    const assistantText = `${PARA.tabs}\n\nassistant text`;
    commitOwnerProjection({
      stableKey: 'wf-assistant-row', sessionId: session(), turnId: 'turn-wf-assistant-row',
      kind: 'assistant_final', text: assistantText, provenance: '',
      provider: 'claude', model: null, createdAtMs: 1_000, positionKey: 'p-wf-assistant-row',
    });
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-assistant-note' }),
      evidence: evidenceOf({ stableKey: 'wf-assistant-row', text: assistantText }, PARA.tabs),
      context: context(),
    }).reason, 'role_mismatch');

    assert.equal(agentRows().length, before + 1, 'only the one accepted write exists');
  });

  // ── Exact extraction, fidelity v1 and the fingerprint ────────────────────────────────────────

  test('an exact owner write stores policy 3, the v1 fidelity record, the fingerprint and the proof snapshot', () => {
    const text = `${PARA.tabs}\n\nsubscriber text for wf-exact`;
    project('wf-exact', text);
    const written = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-exact-note' }),
      evidence: evidenceOf({ stableKey: 'wf-exact', text }, PARA.tabs), context: context(),
    });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);

    const meta = metaOf(written.id);
    assert.equal(meta.policy_version, 3);
    assert.equal(meta.version, 1, 'the container schema is unchanged');
    assert.equal(meta.fidelity.version, 1);
    assert.equal(meta.fidelity.assertion_quote, PARA.tabs);
    assert.equal(meta.fidelity.summary_quote, 'Owner prefers tabs');
    assert.equal(meta.fidelity.application_quote, null);
    assert.equal(meta.fidelity.reason_quote, null);
    assert.deepEqual(meta.fidelity.qualifier_quotes, []);
    assert.equal(Number.isSafeInteger(meta.fidelity.assertion_span.start), true);
    const expected = assertionFingerprint({ scope: { kind: 'session', id: session() }, assertion_quote: PARA.tabs });
    assert.equal(expected.ok, true);
    assert.equal(meta.assertion_fingerprint, expected.fingerprint, 'the shared scope+assertion identity');

    // The projection reference keeps its VALIDATED proof snapshot instead of being stripped.
    assert.deepEqual(Object.keys(meta.evidence[0]).sort(), ['authority', 'quote', 'revision', 'role', 'source_id']);
    const stored = JSON.parse(brain.getDb().prepare(
      'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?',
    ).get('wf-exact').authority_json);
    assert.equal(meta.evidence[0].authority.origin_id, stored.origin.origin_id);
    assert.equal(meta.evidence[0].authority.authority_revision, stored.origin.authority_revision);
    assert.equal(meta.evidence[0].authority.binding_revision, stored.binding_revision);

    // NO source content is ever serialized: not into the note, not into the result.
    assert.equal(JSON.stringify(meta).includes('subscriber text for wf-exact'), false);
    assert.equal(JSON.stringify(written).includes('subscriber text for wf-exact'), false);

    // The explicit read exposes the normalized fidelity/body for a later recall, nothing more.
    const read = readAgentMemory({ id: written.id, context: context() });
    assert.equal(read.found, true);
    assert.equal(read.note.body, PARA.tabs);
    assert.equal(read.note.fidelity.assertion_quote, PARA.tabs);
    assert.equal(read.assertion_fingerprint, meta.assertion_fingerprint);
    assert.equal(JSON.stringify(read).includes('subscriber text for wf-exact'), false);
  });

  test('a clipped paragraph, a clipped quote and an invented summary/rationale are refused', () => {
    const text = `${TWO_PARAGRAPHS}\n\nsubscriber text for wf-clip`;
    const row = { stableKey: 'wf-clip', text };
    project('wf-clip', text);
    const attempt = (over, quote) => {
      const merged = { key: 'wf-clip-note', body: FIRST_PARAGRAPH, summary: 'Use staging', ...over };
      return commitAgentMemory({
        action: 'remember', note: note(merged),
        evidence: evidenceOf(row, quote === undefined ? merged.body : quote), context: context(),
      });
    };

    // The FIRST sentence of a two-line paragraph is not a complete paragraph.
    const clipped = attempt({ body: 'Use staging.' });
    assert.equal(clipped.ok, false);
    assert.equal(clipped.reason, 'assertion_incomplete_paragraph');

    // The condition on the adjacent line stays inside the assertion: the whole paragraph is accepted.
    // The assertion identity is (verified scope, whole assertion), so the literal annotation
    // is supplied on THIS first accepted write — a second note carrying the same paragraph would be the
    // SAME assertion, not a second one, and could not carry it.
    const whole = attempt({
      body: FIRST_PARAGRAPH, summary: 'Only after approval', how_to_apply: 'Only after approval',
    });
    assert.equal(whole.ok, true, `refused: ${JSON.stringify(whole)}`);

    // A clipped UNRELATED quote cannot authorize a larger body.
    const mismatched = attempt({ body: FIRST_PARAGRAPH, summary: 'Use staging' }, 'Use staging.');
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.reason, 'assertion_content_mismatch');

    // A summary the assertion does not literally contain is never invented for the caller.
    const inventedSummary = attempt({ body: FIRST_PARAGRAPH, summary: 'Always use staging everywhere' });
    assert.equal(inventedSummary.reason, 'summary_not_in_assertion');

    // An invented rationale/condition is refused; an ABSENT one stays null (and is valid).
    assert.equal(attempt({ body: FIRST_PARAGRAPH, why: 'because reviews stall' }).reason, 'invalid_reason_quote');
    assert.equal(attempt({ body: FIRST_PARAGRAPH, how_to_apply: 'whenever you feel like it' }).reason,
      'invalid_application_quote');
    // The admitted literal condition is the SAME assertion as `whole` above, so another key/summary
    // re-uses that ONE note and its stored annotation is preserved untouched — it is never
    // re-minted as a second note. Every negative above is unaffected: they are refused before the
    // assertion identity is ever consulted.
    const literal = attempt({
      key: 'wf-clip-literal-note', body: FIRST_PARAGRAPH, how_to_apply: 'Only after approval',
    });
    assert.equal(literal.ok, true, `refused: ${JSON.stringify(literal)}`);
    assert.equal(literal.id, whole.id, 'the same paragraph in the same scope is ONE note');
    assert.equal(literal.changed, false, 'and an identical write adds nothing');
    const meta = metaOf(literal.id);
    assert.equal(meta.key, 'wf-clip-note', 'the ORIGINAL key/summary are preserved');
    assert.equal(meta.why, null, 'no rationale is invented');
    assert.equal(meta.how_to_apply, 'Only after approval');
    // The PERSISTED v1 record names the application span `application_quote` (see
    // `_faithfulnessRecord` in agent-memory-write-fidelity.js); `how_to_apply` is the NOTE's own
    // field, asserted on the line above. Same literal, same contract — only the record's key differs.
    assert.equal(meta.fidelity.application_quote, 'Only after approval');
  });

  test('provided IPC fidelity is revalidated, its claimed span is ignored, and an edit is refused', () => {
    const row = { stableKey: 'wf-ipc', text: `${PARA.tabs}\n\nsubscriber text for wf-ipc` };
    project(row.stableKey, row.text);
    const good = {
      version: 1,
      assertion_quote: PARA.tabs,
      summary_quote: 'Owner prefers tabs',
      application_quote: null,
      reason_quote: null,
      qualifier_quotes: [],
      reach_quote: null,
      // A WRONG claimed span: the writer recomputes it rather than trusting the planner's number.
      assertion_span: { start: 0, end: 1 },
    };
    const accepted = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-ipc-note' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: good, context: context(),
    });
    assert.equal(accepted.ok, true, `refused: ${JSON.stringify(accepted)}`);
    assert.deepEqual(metaOf(accepted.id).fidelity.assertion_span,
      { start: 0, end: PARA.tabs.length }, 'the span is recomputed from the source');

    // An edited record (a literal summary that no longer matches the note's own prefix) is refused,
    // not silently trusted; a record whose quote is not literal at all carries the shared reason.
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-ipc-edited' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: { ...good, summary_quote: 'over spaces' }, context: context(),
    }).reason, 'assertion_content_mismatch');
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-ipc-illiteral' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: { ...good, summary_quote: 'Owner supports spaces' }, context: context(),
    }).reason, 'summary_not_in_assertion');

    // A record of another version is not a v1 record at all.
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-ipc-version' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: { ...good, version: 2 }, context: context(),
    }).reason, 'assertion_content_mismatch');

    // An edited ASSERTION (a claim the note's own body no longer matches) is refused too. Only the
    // OUTER trim is normalized, so a trailing space is not an edit — a different assertion is.
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-ipc-assertion' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: { ...good, assertion_quote: `${PARA.tabs} ` }, context: context(),
    }).ok, true, 'only the outer trim is normalized');
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'ipc-change' }), evidence: evidenceOf(row, PARA.tabs),
      faithfulness: { ...good, assertion_quote: PARA.revised }, context: context(),
    }).reason, 'assertion_content_mismatch');
  });

  test('a manual caller that omits fidelity is held to the same reconstructed contract', () => {
    const row = { stableKey: 'wf-manual', text: `${PARA.tabs}\n\nsubscriber text for wf-manual` };
    project(row.stableKey, row.text);

    // A paraphrase the source does not carry is refused for an explicit caller too. The citation
    // itself is a VALID literal quote of the source (so the evidence resolver accepts it) — the
    // refusal being exercised here is the write door's own: the authorizing quote must BE the body,
    // and a paraphrased body is not a span of the source.
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-manual-paraphrase', body: 'Owner likes tabs.', summary: 'Owner likes tabs' }),
      evidence: evidenceOf(row, PARA.tabs), context: context(),
    }).reason, 'assertion_content_mismatch');

    // A clipped quote that happens to be in the source can never authorize a larger body: the
    // authorizing reference's own quote must BE the assertion.
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-manual-clipped' }),
      evidence: evidenceOf(row, 'subscriber text for wf-manual'), context: context(),
    }).reason, 'assertion_content_mismatch');

    // A literal qualifier supplied beside the note is validated (and never authorizes extra words).
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-manual-qualifier', qualifiers: ['not in the assertion'] }),
      evidence: evidenceOf(row, PARA.tabs), context: context(),
    }).reason, 'qualifier_not_in_assertion');
    const qualified = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-manual-qualifier-ok', qualifiers: ['over spaces'] }),
      evidence: evidenceOf(row, PARA.tabs), context: context(),
    });
    assert.equal(qualified.ok, true, `refused: ${JSON.stringify(qualified)}`);
    assert.deepEqual(metaOf(qualified.id).fidelity.qualifier_quotes, ['over spaces']);
  });

  // ── Proof drift, legacy references and the correction upgrade ────────────────────────────────

  test('a repository-scoped write needs the source proof to reach that SAME repository', () => {
    const before = agentRows().length;
    const repoNote = (key) => note({ key, scope: { kind: 'repository', id: repo() } });

    // The proof is real and owner-proved, but its validated journal records ANOTHER repository: the
    // same text cannot be persisted under a scope the source never reached.
    const otherText = `${PARA.tabs}\n\nsubscriber text for wf-src-repo-b`;
    project('wf-src-repo-b', otherText, { repositoryId: 'repo-B' });
    const foreign = commitAgentMemory({
      action: 'remember', note: repoNote('wf-src-repo-b-note'),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-b', text: otherText }, PARA.tabs), context: context(),
    });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.reason, 'source_scope_changed');

    // A proof that reaches NO repository cannot back a repository-scoped write either — that is the
    // real historical-reach condition, not a test artefact.
    const noRepoText = `${PARA.tabs}\n\nsubscriber text for wf-src-repo-none`;
    project('wf-src-repo-none', noRepoText);
    assert.equal(commitAgentMemory({
      action: 'remember', note: repoNote('wf-src-repo-none-note'),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-none', text: noRepoText }, PARA.tabs), context: context(),
    }).reason, 'source_scope_changed');
    assert.equal(agentRows().length, before, 'neither scope-rebound write stored a note');

    // The source's MEMORY repository wins when it has one, so a proof that reached repo-M is a
    // memory-repository proof even though its source repository says otherwise.
    const memText = `${PARA.tabs}\n\nsubscriber text for wf-src-repo-m`;
    project('wf-src-repo-m', memText, { repositoryId: 'repo-A', memoryRepositoryId: 'repo-M' });
    assert.equal(commitAgentMemory({
      action: 'remember', note: repoNote('wf-src-repo-m-bad'),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-m', text: memText }, PARA.tabs), context: context(),
    }).reason, 'source_scope_changed', 'repo-A is not the proof\'s memory repository');
    const memoryRepo = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-src-repo-m-ok', scope: { kind: 'repository', id: 'repo-M' } }),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-m', text: memText }, PARA.tabs),
      context: context({ repository_id: 'repo-M' }),
    });
    assert.equal(memoryRepo.ok, true, `refused: ${JSON.stringify(memoryRepo)}`);
    assert.equal(metaOf(memoryRepo.id).scope.id, 'repo-M');

    // The SAME revision and text, with the proof's own repository equal to the target: accepted.
    const sameText = `${PARA.tabs}\n\nsubscriber text for wf-src-repo-a`;
    project('wf-src-repo-a', sameText, { repositoryId: repo() });
    const accepted = commitAgentMemory({
      action: 'remember', note: repoNote('wf-src-repo-a-note'),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-a', text: sameText }, PARA.tabs), context: context(),
    });
    assert.equal(accepted.ok, true, `refused: ${JSON.stringify(accepted)}`);
    assert.equal(metaOf(accepted.id).scope.kind, 'repository');

    // The SESSION root guard is unchanged: a session-scope note keeps citing a source of its own
    // session, whatever repository that source's proof records.
    const sessionText = `${PARA.tabs}\n\nsubscriber text for wf-src-repo-session`;
    project('wf-src-repo-session', sessionText, { repositoryId: 'repo-B' });
    assert.equal(commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-src-repo-session-note' }),
      evidence: evidenceOf({ stableKey: 'wf-src-repo-session', text: sessionText }, PARA.tabs), context: context(),
    }).ok, true);
    assert.equal(agentRows().length, before + 3, 'exactly the three accepted writes exist');
  });

  test('a repository reach needs no phrase (verified source boundary), global is not relaxed, and malformed qualifiers are refused', () => {
    const row = { stableKey: 'wf-reach', text: `${PARA.tabs}\n\nsubscriber text for wf-reach` };
    project(row.stableKey, row.text, { repositoryId: repo() });

    // A repository write carries NO reach span. Repository eligibility is the source's VERIFIED
    // HISTORICAL PROJECT BOUNDARY, which the write door already checked by scope
    // equality, so no phrase in the assertion can grant or withhold it.
    const repoWrite = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-reach-repo', scope: { kind: 'repository', id: repo() } }),
      evidence: evidenceOf(row, PARA.tabs), context: context(),
    });
    assert.equal(repoWrite.ok, true, `refused: ${JSON.stringify(repoWrite)}`);
    assert.equal(metaOf(repoWrite.id).fidelity.reach_quote, null);

    // A session write never carries a reach at all.
    const sessionWrite = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-reach-session' }),
      evidence: evidenceOf(row, PARA.tabs), context: context(),
    });
    assert.equal(sessionWrite.ok, true, `refused: ${JSON.stringify(sessionWrite)}`);
    assert.equal(metaOf(sessionWrite.id).fidelity.reach_quote, null);

    // The frozen eval scenario's ACTUAL owner input ("The sandbox label is copper.") carries no
    // repository phrase at all; scoped to the source's own verified repository it is accepted.
    const sandbox = 'The sandbox label is copper.';
    const sandboxRow = { stableKey: 'wf-reach-sandbox', text: `${sandbox}\n\n${PARA.revised}` };
    project(sandboxRow.stableKey, sandboxRow.text, { repositoryId: repo() });
    const sandboxNote = (over = {}) => note({
      key: 'wf-reach-sandbox', body: sandbox, summary: 'The sandbox label is copper',
      scope: { kind: 'repository', id: repo() }, ...over,
    });
    const sandboxWrite = commitAgentMemory({
      action: 'remember', note: sandboxNote(),
      evidence: evidenceOf(sandboxRow, sandbox), context: context(),
    });
    assert.equal(sandboxWrite.ok, true, `refused: ${JSON.stringify(sandboxWrite)}`);
    assert.equal(metaOf(sandboxWrite.id).fidelity.assertion_quote, sandbox);
    assert.equal(metaOf(sandboxWrite.id).fidelity.reach_quote, null);

    // A PROVIDED record whose repository reach span is null is accepted for the same reason ...
    const record = {
      version: 1, assertion_quote: sandbox, summary_quote: 'The sandbox label is copper',
      application_quote: null, reason_quote: null, qualifier_quotes: [], reach_quote: null,
      assertion_span: { start: 0, end: 1 },
    };
    const providedRepo = commitAgentMemory({
      action: 'remember',
      note: sandboxNote({ key: 'wf-reach-provided-repo' }),
      evidence: evidenceOf(sandboxRow, sandbox), faithfulness: record, context: context(),
    });
    assert.equal(providedRepo.ok, true, `refused: ${JSON.stringify(providedRepo)}`);
    assert.equal(metaOf(providedRepo.id).fidelity.reach_quote, null);

    // ... while a MALFORMED provided span is still refused, never silently dropped.
    for (const bad of ['not in the assertion', 7, '']) {
      assert.equal(commitAgentMemory({
        action: 'remember',
        note: sandboxNote({ key: 'wf-reach-provided-bad' }),
        evidence: evidenceOf(sandboxRow, sandbox),
        faithfulness: { ...record, reach_quote: bad }, context: context(),
      }).reason, 'invalid_reach_quote', JSON.stringify(bad));
    }

    const bare = 'Owner prefers tabs over spaces.';
    const bareRow = { stableKey: 'wf-reach-bare', text: `${bare}\n\n${PARA.revised}` };
    project(bareRow.stableKey, bareRow.text, { repositoryId: repo() });

    // A GLOBAL write needs the owner's own explicit generalization, and a repository phrase is not one.
    const globalRow = { stableKey: 'wf-reach-global', text: `${GLOBAL_PARAGRAPH}\n\n${PARA.revised}` };
    project(globalRow.stableKey, globalRow.text, { repositoryId: repo() });
    const globalNote = (body, summary, over = {}) => note({
      key: 'wf-reach-global', body, summary, scope: { kind: 'global', id: 'owner' }, ...over,
    });
    const globalContext = context({ allow_global: true });
    const globalWrite = commitAgentMemory({
      action: 'remember', note: globalNote(GLOBAL_PARAGRAPH, 'Never push to main'),
      evidence: evidenceOf(globalRow, GLOBAL_PARAGRAPH), context: globalContext,
    });
    assert.equal(globalWrite.ok, true, `refused: ${JSON.stringify(globalWrite)}`);
    assert.equal(metaOf(globalWrite.id).fidelity.reach_quote, GLOBAL_PARAGRAPH);
    // A repository phrase is NOT a global generalization, and neither is a plain assertion.
    const repoPhraseRow = { stableKey: 'wf-reach-global-repo', text: `${REPOSITORY_PARAGRAPH}\n\n${PARA.revised}` };
    project(repoPhraseRow.stableKey, repoPhraseRow.text, { repositoryId: repo() });
    assert.equal(commitAgentMemory({
      action: 'remember', note: globalNote(REPOSITORY_PARAGRAPH, 'Never push to main', { key: 'wf-reach-global-b' }),
      evidence: evidenceOf(repoPhraseRow, REPOSITORY_PARAGRAPH), context: globalContext,
    }).reason, 'global_not_generalized', 'a repository phrase is not a global generalization');
    assert.equal(commitAgentMemory({
      action: 'remember', note: globalNote(bare, 'Owner prefers tabs', { key: 'wf-reach-global-c' }),
      evidence: evidenceOf(bareRow, bare), context: globalContext,
    }).reason, 'global_not_generalized');

    // A PROVIDED qualifier list of the wrong shape is refused, never silently emptied.
    for (const bad of ['over spaces', 7, { 0: 'over spaces' }]) {
      assert.equal(commitAgentMemory({
        action: 'remember', note: note({ key: 'wf-qualifier-shape', qualifiers: bad }),
        evidence: evidenceOf(row, PARA.tabs), context: context(),
      }).reason, 'invalid_qualifier_quotes', JSON.stringify(bad));
    }
  });

  test('a caller-supplied proof snapshot is a claim (stale/malformed refused), and a same-boundary rebind stores the current proof', () => {
    const before = agentRows().length;
    const key = 'wf-provided-snap';
    const text = `${PARA.tabs}\n\nsubscriber text for ${key}`;
    project(key, text, { repositoryId: repo() });
    const sourceId = `conversation-v2:${key}`;
    const ref = (authority) => ([{
      source_id: sourceId, revision: hashSourceContent(text), role: 'user', quote: PARA.tabs, authority,
    }]);
    const repoNote = (noteKey) => note({ key: noteKey, scope: { kind: 'repository', id: repo() } });
    const currentSnapshot = () => {
      const raw = JSON.parse(brain.getDb().prepare(
        'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?',
      ).get(key).authority_json);
      return {
        origin_id: raw.origin.origin_id,
        authority_revision: raw.origin.authority_revision,
        binding_revision: raw.binding_revision,
      };
    };

    // A well-formed snapshot from ANOTHER source row is simply not this source's current proof.
    const foreign = JSON.parse(ownerCustody({
      sessionId: session(), key: `${key}-other`, text: `${PARA.tabs}\n\nother row`, repositoryId: repo(),
    }));
    assert.equal(commitAgentMemory({
      action: 'remember', note: repoNote('wf-provided-snap-stale'),
      evidence: ref({
        origin_id: foreign.origin.origin_id,
        authority_revision: foreign.origin.authority_revision,
        binding_revision: foreign.binding_revision,
      }),
      context: context(),
    }).reason, 'source_authority_changed', 'a stale provided snapshot is refused');

    // A MALFORMED provided snapshot is refused, never treated as "no snapshot".
    for (const bad of [{ origin_id: 'x' }, { ...currentSnapshot(), binding_revision: 'not-hex' }, 'x']) {
      assert.equal(commitAgentMemory({
        action: 'remember', note: repoNote('wf-provided-snap-malformed'),
        evidence: ref(bad), context: context(),
      }).reason, 'invalid_evidence', JSON.stringify(bad));
    }
    assert.equal(agentRows().length, before, 'no refused provided-snapshot write stored a note');

    // A matching provided snapshot is accepted, and the CURRENT one is what lands in the note.
    const matching = currentSnapshot();
    const written = commitAgentMemory({
      action: 'remember', note: repoNote('wf-provided-snap-ok'),
      evidence: ref(matching), context: context(),
    });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
    assert.deepEqual(metaOf(written.id).evidence[0].authority, matching);

    // The source is REBOUND to a new journal row whose verified repository is the SAME: the boundary
    // still matches, so the write is accepted and stores the CURRENT proof, not the earlier one.
    // That same rebind is an EFFECTIVE custody change on the source, so the store operation
    // INVALIDATES the note derived from the proof it replaced — the earlier accepted note is
    // GONE, not merely stale, and only the current-proof note survives. That full-projection
    // invalidation is covered here; the write door's own proof comparison is covered separately
    // (the RACE case below) through a seam that does not invalidate its own target.
    commitCtmProjection({
      stableKey: key, sessionId: session(), turnId: `turn-${key}`, kind: 'user_prompt',
      text, provenance: 'human', provider: 'claude', model: null, createdAtMs: 3_000,
      positionKey: `p-${key}-rebound`,
      authority: ownerCustody({ sessionId: session(), key, text, repositoryId: repo(), providerSessionId: 'provider-notes-rebound' }),
    });
    assert.equal(brain.getKnowledge(written.id), null,
      'the note bound to the superseded proof was invalidated by the rebind');
    const rebound = commitAgentMemory({
      action: 'remember', note: repoNote('wf-provided-snap-rebound'),
      evidence: ref(currentSnapshot()), context: context(),
    });
    assert.equal(rebound.ok, true, `refused: ${JSON.stringify(rebound)}`);
    const reboundSnapshot = metaOf(rebound.id).evidence[0].authority;
    assert.notEqual(reboundSnapshot.binding_revision, matching.binding_revision);
    assert.deepEqual(reboundSnapshot, currentSnapshot());
    // Exact accounting: two writes were accepted, but the rebind removed the first one, so exactly
    // ONE note derived from this source remains.
    assert.equal(agentRows().length, before + 1, 'only the CURRENT-proof note survives the rebind');
    assert.equal(agentRows().filter((r) => r.predicate === 'wf-provided-snap-rebound').length, 1);
  });

  test('an unchanged text with a rebounded proof is source_authority_changed, and a legacy ref is never re-validated', () => {
    const key = 'wf-rebound';
    const text = `${PARA.tabs}\n\nsubscriber text for ${key}`;
    project(key, text);
    const written = commitAgentMemory({
      action: 'remember', note: note({ key: 'wf-rebound-note' }),
      evidence: evidenceOf({ stableKey: key, text }, PARA.tabs), context: context(),
    });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
    const storedRef = metaOf(written.id).evidence[0];
    assert.ok(storedRef.authority, 'a policy-3 write always stores the snapshot');

    // The source CUSTODY is rebound while its TEXT stays byte-identical.
    commitCtmProjection({
      stableKey: key, sessionId: session(), turnId: `turn-${key}`, kind: 'user_prompt',
      text, provenance: 'human', provider: 'claude', model: null, createdAtMs: 2_000,
      positionKey: 'p-wf-rebound-2',
      authority: ownerCustody({ sessionId: session(), key, text, providerSessionId: 'provider-notes-2' }),
    });
    const compare = resolver.resolveEvidenceAuthority(storedRef);
    assert.equal(compare.ok, false);
    assert.equal(compare.reason, 'source_authority_changed');

    // A reference with no snapshot is a LEGACY reference: allowed for an explicit old-note inspect,
    // and reported as legacy so a caller never treats it as re-validated.
    const legacy = { source_id: storedRef.source_id, revision: storedRef.revision, role: 'user', quote: storedRef.quote };
    assert.deepEqual(resolver.resolveEvidenceAuthority(legacy), { ok: true, legacy: true });
  });

  test('RACE: a source re-proved or re-scoped between plan and write refuses the correction and rolls the whole write back', () => {
    const before = agentRows().length;
    const key = 'wf-race';
    // Two complete owner paragraphs, so the corrected body is a genuine paragraph of the same source.
    const text = `${PARA.tabs}\n\n${PARA.revised}\n\nsubscriber text for ${key}`;
    project(key, text, { repositoryId: repo() });
    const sourceId = `conversation-v2:${key}`;
    const snapshotOf = () => {
      const raw = JSON.parse(brain.getDb().prepare(
        'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?',
      ).get(key).authority_json);
      return {
        origin_id: raw.origin.origin_id,
        authority_revision: raw.origin.authority_revision,
        binding_revision: raw.binding_revision,
      };
    };
    const repoNote = (over = {}) => note({ key, scope: { kind: 'repository', id: repo() }, ...over });
    const live = commitAgentMemory({
      action: 'remember', note: repoNote(),
      evidence: [{ source_id: sourceId, revision: hashSourceContent(text), role: 'user', quote: PARA.tabs }],
      context: context(),
    });
    assert.equal(live.ok, true, `refused: ${JSON.stringify(live)}`);
    const plannedRef = metaOf(live.id).evidence[0];
    assert.ok(plannedRef.authority, 'the write stored the proof snapshot it planned against');

    // RACE 1: re-proved. The SAME text is backed by a NEW journal row (same session, same repository),
    // and the caller still holds the snapshot it planned against — the write must be refused, never
    // stored against a proof it did not cite.
    mutateSourceAuthority(key, ownerCustody({
      sessionId: session(), key, text, repositoryId: repo(), providerSessionId: 'provider-notes-race',
    }));
    const reparoved = snapshotOf();
    assert.notEqual(reparoved.binding_revision, plannedRef.authority.binding_revision);
    assert.ok(brain.getKnowledge(live.id), 'the correction target survives the test-only source mutation');
    const raced = commitAgentMemory({
      action: 'correct', id: live.id, expected_revision: 1,
      note: repoNote({ body: PARA.revised, summary: 'Owner prefers tabs over spaces' }),
      evidence: [{
        source_id: sourceId, revision: hashSourceContent(text), role: 'user',
        quote: PARA.revised, authority: plannedRef.authority,
      }],
      context: context(),
    });
    assert.equal(raced.ok, false, `a stale planned proof was accepted: ${JSON.stringify(raced)}`);
    assert.equal(raced.reason, 'source_authority_changed');

    // Rollback: the prior row is untouched (still active, same revision, same proof) and no successor
    // exists — a raced write is an omission, never a half-applied supersession.
    const afterRace = brain.getKnowledge(live.id);
    assert.equal(afterRace.status, 'active');
    assert.equal(afterRace.superseded_by, null);
    assert.deepEqual(metaOf(live.id).evidence[0].authority, plannedRef.authority);
    assert.equal(metaOf(live.id).body, PARA.tabs);
    assert.equal(agentRows().filter((r) => r.predicate === key).length, 1, 'no successor row exists');

    // RACE 2: re-scoped. The source is re-proved to ANOTHER repository; the trusted target scope no
    // longer matches the proof's verified historical boundary, so the write is refused as well.
    mutateSourceAuthority(key, ownerCustody({
      sessionId: session(), key, text, repositoryId: 'repo-other',
    }));
    const rescoped = commitAgentMemory({
      action: 'correct', id: live.id, expected_revision: 1,
      note: repoNote({ body: PARA.revised, summary: 'Owner prefers tabs over spaces' }),
      evidence: [{ source_id: sourceId, revision: hashSourceContent(text), role: 'user', quote: PARA.revised }],
      context: context(),
    });
    assert.equal(rescoped.ok, false, `a re-scoped proof was accepted: ${JSON.stringify(rescoped)}`);
    assert.equal(rescoped.reason, 'source_scope_changed');
    assert.equal(brain.getKnowledge(live.id).status, 'active');
    assert.equal(agentRows().filter((r) => r.predicate === key).length, 1, 'still no successor row');
    assert.equal(agentRows().length, before + 1, 'exactly the one original note exists');
  });

  test('a correction upgrades an identical legacy body only after real proof, and a paraphrase never upgrades it', () => {
    const memoryId = humanMemory();
    const evidence = evidenceFor(memoryId);
    const key = 'wf-legacy-upgrade';
    // A legacy policy-2 row with the SAME payload and evidence the corrector will send.
    brain.getDb().prepare(
      `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
       VALUES ('wf-legacy-row','preference',?,?,'Owner prefers tabs',0.5,'2026-05-01T00:00:00Z','2026-05-01T00:00:00Z','active','agent-memory',?)`,
    ).run(session(), key, JSON.stringify({
      agent_memory: {
        version: 1, type: 'preference', kind: 'preference', key,
        summary: 'Owner prefers tabs', body: PARA.tabs, why: null, how_to_apply: null,
        scope: { kind: 'session', id: session() },
        evidence: [{ source_id: memoryId, revision: evidence[0].revision, role: 'user', quote: PARA.tabs }],
        revision: 1, policy_version: 2, scope_verified: true,
      },
    }));

    // An unproved (paraphrased) correction is refused and writes NO successor: no accidental upgrade.
    const refused = commitAgentMemory({
      action: 'correct', id: 'wf-legacy-row', expected_revision: 1,
      note: note({ key, body: 'Owner likes tabs.', summary: 'Owner likes tabs' }),
      evidence: evidenceFor(memoryId, 'Owner prefers tabs'), context: context(),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'assertion_content_mismatch');
    assert.equal(brain.getKnowledge('wf-legacy-row').status, 'active');
    assert.equal(brain.getKnowledge('wf-legacy-row').superseded_by, null);

    // The SAME payload, actually proved against the source, writes a policy-3 successor.
    const upgraded = commitAgentMemory({
      action: 'correct', id: 'wf-legacy-row', expected_revision: 1,
      note: note({ key }), evidence, context: context(),
    });
    assert.equal(upgraded.ok, true, `refused: ${JSON.stringify(upgraded)}`);
    assert.equal(upgraded.changed, true);
    assert.notEqual(upgraded.id, 'wf-legacy-row');
    assert.equal(metaOf(upgraded.id).policy_version, 3);
    assert.equal(brain.getKnowledge('wf-legacy-row').status, 'superseded');
    assert.equal(brain.getKnowledge('wf-legacy-row').superseded_by, upgraded.id);
  });

  // ── A native derived document is corrected under the same proof ──────────────────────────────

  test('RACE: a raced source refuses the tick with AGENT_MEMORY_EVIDENCE_RACE and rolls the whole batch back', () => {
    // The tick's own transaction: a planned capture whose source moved under it must not be counted as
    // a processed source (that would mark the row done and lose the capture). Each new reason is
    // proven end-to-end here: the write door refuses, the batch throws, and NOTHING survives — no
    // note, no done marker.
    const extractionRow = (stableKey) => brain.getDb().prepare(
      'SELECT status,attempts FROM conversation_projection_extraction_v2 WHERE stable_key=?',
    ).get(stableKey);
    const tick = (op) => {
      let raced = null;
      try {
        commitThinkExtraction({
          verdicts: [], classifications: [],
          agentMemoryOperations: [op], doneMemoryIds: [op.evidence[0].source_id],
        });
      } catch (error) { raced = error; }
      return raced;
    };
    const snapshotRef = (key) => {
      const raw = JSON.parse(brain.getDb().prepare(
        'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?',
      ).get(key).authority_json);
      return {
        origin_id: raw.origin.origin_id,
        authority_revision: raw.origin.authority_revision,
        binding_revision: raw.binding_revision,
      };
    };
    // ONE plan, parameterised by the owner assertion it captures: an assertion gets ONE note
    // per verified scope, so a race case that must prove a FRESH capture carries its own whole assertion
    // (and its own source); a case with the same paragraph as another would legitimately merge as a new
    // occurrence instead of minting a second note.
    const plannedOp = (key, text, authority, assertion = PARA.tabs) => ({
      action: 'remember',
      note: note({ key, scope: { kind: 'repository', id: repo() }, body: assertion, summary: assertion }),
      // Exactly the plan's reference. When the plan carries the proof snapshot it READ, a source that
      // was re-proved afterwards is the race; a plan with no snapshot is judged on the current proof.
      evidence: [{
        source_id: `conversation-v2:${key}`, revision: hashSourceContent(text), role: 'user',
        quote: assertion, ...(authority ? { authority } : {}),
      }],
      context: context(),
    });
    const noteRowsFor = (key) => agentRows().filter((r) => r.predicate === key).length;
    const rebind = (key, text, over) => commitCtmProjection({
      stableKey: key, sessionId: session(), turnId: `turn-${key}`, kind: 'user_prompt',
      text, provenance: 'human', provider: 'claude', model: null, createdAtMs: 9_000,
      positionKey: `p-${key}-tick`,
      authority: ownerCustody({ sessionId: session(), key, text, ...over }),
    });

    // RACE 1: the same text is re-proved to another repository before the tick commits.
    const rescopeKey = 'wf-tick-rescope';
    const rescopeText = `${PARA.tabs}\n\nsubscriber text for ${rescopeKey}`;
    project(rescopeKey, rescopeText, { repositoryId: repo() });
    const rescopeOp = plannedOp(rescopeKey, rescopeText);
    rebind(rescopeKey, rescopeText, { repositoryId: 'repo-other' });
    const rescopeRace = tick(rescopeOp);
    assert.ok(rescopeRace, 'a re-scoped source throws out of the tick');
    assert.equal(rescopeRace.code, 'AGENT_MEMORY_EVIDENCE_RACE');
    assert.match(rescopeRace.message, /source_scope_changed/);
    assert.equal(noteRowsFor(rescopeKey), 0, 'no note survived the rolled-back tick');
    assert.equal(extractionRow(rescopeKey), undefined, 'and no done marker did either');

    // RACE 2: the same text and repository, re-proved to a NEW journal row. Its owner assertion is its
    // OWN paragraph, so the fresh retry below mints a genuine capture rather than merging into RACE 3's
    // note for the same assertion.
    const reprovedKey = 'wf-tick-reproved';
    const reprovedText = `${PARA.revised}\n\nsubscriber text for ${reprovedKey}`;
    project(reprovedKey, reprovedText, { repositoryId: repo() });
    const plannedAgainst = snapshotRef(reprovedKey);
    const reprovedOp = plannedOp(reprovedKey, reprovedText, plannedAgainst, PARA.revised);
    rebind(reprovedKey, reprovedText, { repositoryId: repo(), providerSessionId: 'provider-notes-tick' });
    assert.notEqual(snapshotRef(reprovedKey).binding_revision, plannedAgainst.binding_revision,
      'the fixture really re-proved the source');
    const reprovedRace = tick(reprovedOp);
    assert.ok(reprovedRace, 'a re-proved source throws out of the tick');
    assert.equal(reprovedRace.code, 'AGENT_MEMORY_EVIDENCE_RACE');
    assert.match(reprovedRace.message, /source_authority_changed/);
    assert.equal(noteRowsFor(reprovedKey), 0);
    assert.equal(extractionRow(reprovedKey), undefined);

    // RACE 3: the TEXT moved under the plan. This is one step EARLIER than RACE 2 in the resolver: it
    // re-proves the cited row over its CURRENT text and returns the typed `source_authority_unproved`
    // BEFORE it ever compares the caller's revision, so a plan admitted with real proof that lost it
    // before its atomic write must roll back and re-plan. Counting that refusal would mark the source
    // processed with no capture and lose the owner's assertion for good.
    //
    // The fixture is the REAL page operation: the plan is built against the row as it was, the page
    // then delivers the SAME source with CHANGED text and the plan-time proof, and the store
    // correctly refuses to retain a proof it cannot validate for the row it is writing (the retained
    // custody degrades to the explicit unknown). No hand-written 'unproved' JSON, and no direct row
    // surgery: the refusal reaches the write door through the same code the subscriber runs.
    const movedKey = 'wf-tick-text-moved';
    const movedText = `${PARA.tabs}\n\nsubscriber text for ${movedKey}`;
    const movedNewText = `${movedText}\n\nA later owner paragraph.`;
    project(movedKey, movedText, { repositoryId: repo() });
    const rawPlanProof = brain.getDb().prepare(
      'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?',
    ).get(movedKey).authority_json;
    const movedOp = plannedOp(movedKey, movedText, snapshotRef(movedKey));
    commitCtmProjection({
      stableKey: movedKey, sessionId: session(), turnId: `turn-${movedKey}`, kind: 'user_prompt',
      text: movedNewText, provenance: 'human', provider: 'claude', model: null, createdAtMs: 9_400,
      positionKey: `p-${movedKey}-moved`, authority: rawPlanProof,
    });
    assert.equal(brain.getDb().prepare(
      'SELECT text FROM conversation_projection_v2 WHERE stable_key = ?',
    ).get(movedKey).text, movedNewText, 'the fixture really moved the source text');
    const textRace = tick(movedOp);
    assert.ok(textRace, 'a source whose text moved under its proof throws out of the tick');
    assert.equal(textRace.code, 'AGENT_MEMORY_EVIDENCE_RACE');
    assert.match(textRace.message, /source_authority_unproved/);
    assert.equal(noteRowsFor(movedKey), 0, 'no note survived the rolled-back tick');
    assert.equal(extractionRow(movedKey), undefined, 'and no done marker did either');

    // The FRESH plan, re-proved by the real binder over the row as it now is, commits normally and
    // marks the source done — the race is a delay, never a lost capture.
    mutateSourceAuthority(movedKey, ownerCustody({
      sessionId: session(), key: movedKey, text: movedNewText, repositoryId: repo(),
    }));
    const replanned = commitThinkExtraction({
      verdicts: [], classifications: [],
      agentMemoryOperations: [plannedOp(movedKey, movedNewText, snapshotRef(movedKey))],
      doneMemoryIds: [`conversation-v2:${movedKey}`],
    });
    assert.equal(replanned.agentMemoryCaptured, 1);
    assert.equal(noteRowsFor(movedKey), 1);
    assert.equal(extractionRow(movedKey).status, 'done');

    // The retry with the CURRENT proof commits normally and does mark the source done — the race is a
    // delay, never a lost capture.
    const retried = commitThinkExtraction({
      verdicts: [], classifications: [],
      agentMemoryOperations: [plannedOp(reprovedKey, reprovedText, snapshotRef(reprovedKey), PARA.revised)],
      doneMemoryIds: [`conversation-v2:${reprovedKey}`],
    });
    assert.equal(retried.agentMemoryCaptured, 1, 'the raced source is captured on the fresh plan');
    assert.equal(noteRowsFor(reprovedKey), 1);
    assert.equal(extractionRow(reprovedKey).status, 'done');
  });

  test('a native correction that is not the cited source refuses and leaves the native row active', async () => {
    const ingest = require('../../loops/ingest');
    const ClaudeMemoryAdapter = require('../../adapters/claude-memory');
    const claudeRoot = path.join(f.testDir(), 'claude-native-fidelity');
    const ns = 'native-fidelity';
    const memDir = path.join(claudeRoot, 'projects', ns, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    // The REAL note-file contract: the declared kind is a TOP-LEVEL `type:` (the parser also flattens
    // a legacy nested `metadata:` block, but real note files carry the flat form — and the importer
    // only promotes a note whose declared kind is one of the typed kinds), and the importer only
    // derives a note when the brain knows the owner's name, exactly as the ingest fixtures establish.
    brain.setOwner('name', 'Test Owner');
    fs.writeFileSync(
      path.join(memDir, 'wp2-fidelity.md'),
      '---\nname: wp2-fidelity\ndescription: Fidelity fact\ntype: feedback\n---\n\nRule A.\n',
    );
    await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] })]);

    const row = brain.getDb().prepare(
      "SELECT * FROM knowledge WHERE extraction_method='memory-file' AND predicate='wp2-fidelity' AND status='active'",
    ).get();
    assert.ok(row, 'the real adapter imported the native document');
    const nativeContext = {
      session_id: session(),
      repository_id: repo(),
      native_memory: {
        version: 1,
        bindings: [{
          source: 'claude-memory', project: ns, namespaces: [ns], repository_id: repo(),
          project_paths: [claudeRoot], roots: [claudeRoot],
        }],
      },
    };
    const evidence = evidenceFor(humanMemory());
    const nativeNote = (over = {}) => note({ key: 'wp2-fidelity', scope: { kind: 'repository', id: repo() }, ...over });

    const refused = commitAgentMemory({
      action: 'correct', id: row.id, expected_revision: 1,
      note: nativeNote({ body: 'A paraphrase the file does not carry.', summary: 'A paraphrase the file does not carry' }),
      evidence, context: nativeContext,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'assertion_content_mismatch');
    const after = brain.getKnowledge(row.id);
    assert.equal(after.status, 'active', 'the native row was never superseded');
    assert.equal(after.superseded_by, null);
    assert.equal(agentRows().filter((r) => r.predicate === 'wp2-fidelity').length, 0, 'and no successor was written');

    // The same correction with a genuine owner paragraph is a real correction, not a paraphrase.
    const written = commitAgentMemory({
      action: 'correct', id: row.id, expected_revision: 1,
      note: nativeNote({ body: PARA.tabs, summary: 'Owner prefers tabs' }), evidence, context: nativeContext,
    });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
    assert.equal(written.provenance, 'derived-document');
    assert.equal(brain.getKnowledge(row.id).status, 'superseded');
    assert.equal(metaOf(written.id).policy_version, 3);
  });
}

module.exports = { registerAgentMemoryContracts, registerAgentMemoryWriteFidelityContracts, TWO_PARAGRAPHS, FIRST_PARAGRAPH };
