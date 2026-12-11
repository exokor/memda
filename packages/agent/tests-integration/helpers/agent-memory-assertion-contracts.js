'use strict';

/*
 * Acceptance contracts for the INDEXED EXACT-ASSERTION identity — one owner-local note per
 * (verified scope, whole assertion), occurrence provenance on reuse, and a forget that retracts every
 * supported equivalent in that scope.
 *
 * The helper owns the CASES; the host file
 * (`tests-integration/knowledge-write-contract.test/parts/agent-notes.js`) owns the runner wiring and
 * calls `registerAgentMemoryAssertionContracts({ test, assert, f })` ONCE, with the SAME fixture
 * object the write-fidelity helper is registered with — so this coverage needs no new
 * `.test.js` entry, no second runner and no file-size ceiling change.
 *
 * EVERY case takes its OWN repository scope id. The assertion identity is (verified scope, whole
 * assertion), so a case that needs an independent note cannot share a scope with another case that
 * writes the same paragraph: the exclusive scope makes each case independent BY CONSTRUCTION rather
 * than by test ordering.
 *
 * Sources are real owner-typed memory rows (`f.humanMemory`) whose paragraph IS the note body, so the
 * write door's own fidelity check is the thing under test and nothing here hand-writes a proof. Rows
 * are minted directly ONLY where the point is a stored shape the write door must refuse or bound.
 *
 * The corpus is SYNTHETIC (no real PII, no captured owner text).
 */

const { assertionFingerprint, GLOBAL_PHRASES } = require('@memda/shared/agent-memory-faithfulness');
const { commitThinkExtraction, applyConversationFeedPage } = require('../../loops/brain-custom-writes');
const { LOOKUP_SQL, LOOKUP_BOUND, mergeOccurrences } = require('../../brain/agent-memory-assertions');

function registerAgentMemoryAssertionContracts({ test, assert, f }) {
  const {
    brain, commitAgentMemory, context, PARA, hashSourceContent, humanMemory, ownerCustody,
    commitOwnerProjection,
  } = f;
  const db = () => brain.getDb();
  const agentRows = () => db().prepare(
    "SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' ORDER BY rowid",
  ).all();
  const metaOf = (id) => JSON.parse(brain.getKnowledge(id).metadata_json).agent_memory;
  const provenanceRowsFor = (artifactId) => db().prepare(
    "SELECT * FROM conversation_artifact_provenance WHERE artifact_store='knowledge' AND artifact_id = ?",
  ).all(artifactId);

  // One independent case: its own verified repository scope, owner source and note builder.
  function makeCase(label, body) {
    const scope = { kind: 'repository', id: `assert-${label}` };
    const ctx = context({ repository_id: scope.id });
    // TWO complete owner paragraphs, so a case can also exercise a real revision of the same source.
    const secondary = PARA.revised;
    const memoryId = humanMemory(`${PARA.tabs}\n\n${body}\n\n${secondary}`);
    const noteFor = (over = {}) => ({
      key: `${label}-key`, type: 'preference', summary: body, body, why: null, how_to_apply: null, scope, ...over,
    });
    return { label, scope, ctx, body, secondary, memoryId, ctxRef: ref(memoryId, body), noteFor };
  }

  function ref(memoryId, quote) {
    return {
      source_id: memoryId, revision: hashSourceContent(brain.getMemory(memoryId).content), role: 'user', quote,
    };
  }

  // A second real owner occurrence of the SAME assertion inside the case's own scope.
  function occurrence(c, tag) {
    return ref(humanMemory(`${PARA.tabs}\n\n${c.body}\n\n${tag}`), c.body);
  }

  // A metadata block that PROVES its own identity (policy 3, well-formed v1 fidelity naming the
  // assertion, the shared fingerprint). Used only by the BOUND and FORGERY fixtures, where the row
  // has to exist without going through the write door.
  function storedBlock(c, over = {}) {
    return {
      version: 1, type: 'preference', kind: 'preference', key: `${c.label}-minted`,
      summary: c.body, body: c.body, why: null, how_to_apply: null, scope: c.scope,
      evidence: [c.ctxRef], revision: 1, policy_version: 3, scope_verified: true,
      fidelity: {
        version: 1, assertion_quote: c.body, summary_quote: c.body, application_quote: null,
        reason_quote: null, qualifier_quotes: [], reach_quote: null,
        assertion_span: { start: 0, end: c.body.length },
      },
      assertion_fingerprint: assertionFingerprint({ scope: c.scope, assertion_quote: c.body }).fingerprint,
      ...over,
    };
  }

  function mintRow(id, scopeId, block) {
    db().prepare(
      `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed,
         status, extraction_method, metadata_json)
       VALUES (?, 'work', ?, ?, ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active',
         'agent-memory', ?)`,
    ).run(id, scopeId, block.key, block.summary, JSON.stringify({ agent_memory: block }));
  }

  // ── Real provenance fixtures ───────────────────────────────────────
  // TWO real shapes, both written through the REAL store operations, so the registrar dispatch under
  // test is the production one and nothing here is an uncalled stub:
  //   * `feedCtm` — the subscriber page operation (`originSchema: 1`) marks the row origin='ctm' and
  //     invents NO canonical Chat row, which is what the CTM-projection registrar requires;
  //   * `commitOwnerProjection` — real owner custody, but the row is UNMARKED, so the canonical Chat
  //     registrar owns it and refuses (there is no canonical session/turn to fence).
  let feedEvent = 0;
  // `sessionId`/`repositoryId` are EXPLICIT so one case can own several sessions of the SAME verified
  // repository (the cross-session reuse contract); the proof is the real shared binder's, minted over
  // exactly this key/text/session/repository, so no fixture invents an owner grant.
  function feedCtmIn({ sessionId, repositoryId, epoch }, key, text) {
    feedEvent += 1;
    const item = {
      stableKey: key, sessionId, turnId: `turn-${key}`, kind: 'user_prompt',
      text, provenance: 'human', provider: 'claude', model: null, createdAtMs: 1_000,
      positionKey: `p-${epoch}-${key}`,
      authority: ownerCustody({ sessionId, key, text, repositoryId }),
    };
    applyConversationFeedPage({
      originSchema: 1,
      events: [{
        event_id: feedEvent, change_kind: 'new', stable_key: key,
        session_id: item.sessionId, visible: 1, item,
      }],
      state: { epoch: `epoch-${epoch}` },
    });
    return item;
  }
  const feedCtm = (c, key, text) => feedCtmIn(
    { sessionId: c.ctx.session_id, repositoryId: c.scope.id, epoch: c.label }, key, text,
  );

  // One persisted projection citation: the stable source id, the text revision the store recorded and
  // the literal paragraph that authorizes the note body.
  function projectionRef(item, quote) {
    return {
      source_id: `conversation-v2:${item.stableKey}`,
      revision: hashSourceContent(item.text), role: 'user', quote,
    };
  }

  // TEST-ONLY stored-proof drift seam (the same shape the write-fidelity helper documents): rewrite one
  // projection row's STORED custody with a NEW REAL binder proof — same key/text/session/repository, new
  // provider session — while leaving the registration ledger, and therefore the note derived from it,
  // alone. The REAL store operation deliberately INVALIDATES notes derived from a row it rewrites, which
  // is a different contract; this seam exists only to make a STALE STORED PROOF observable at the door.
  function rebindStoredProof(key, { sessionId, repositoryId, providerSessionId }) {
    const row = db().prepare('SELECT text FROM conversation_projection_v2 WHERE stable_key = ?').get(key);
    assert.ok(row, 'the drift seam needs a real projection row');
    const changed = db().prepare('UPDATE conversation_projection_v2 SET authority_json = ? WHERE stable_key = ?')
      .run(ownerCustody({ sessionId, key, text: row.text, repositoryId, providerSessionId }), key).changes;
    assert.equal(changed, 1, 'the drift seam rewrote exactly one stored proof');
  }

  // ── A bounded, index-served lookup ─────────────────────────────────────────────────────

  test('the equivalence lookup is served by knowledge_agent_assertion (EXPLAIN QUERY PLAN)', () => {
    const plan = db().prepare(`EXPLAIN QUERY PLAN ${LOOKUP_SQL}`).all('0'.repeat(64), LOOKUP_BOUND + 1)
      .map((row) => row.detail).join('\n');
    assert.match(plan, /knowledge_agent_assertion/, `the bounded lookup is not index-served:\n${plan}`);
  });

  test('25 rows are all read and the earliest supported one wins; the 26th overflows', () => {
    const c = makeCase('bound', 'Owner prefers the bounded equivalence lookup for this repository.');
    const rowIds = [];
    for (let index = 0; index < LOOKUP_BOUND; index += 1) {
      const id = `${c.label}-${index}`;
      mintRow(id, c.scope.id, storedBlock(c, { key: `${c.label}-key-${index}` }));
      rowIds.push(id);
    }
    const rows = agentRows().length;
    const bounded = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'bound-new' }), evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(bounded.ok, true, `refused: ${JSON.stringify(bounded)}`);
    assert.equal(bounded.changed, false, 'reuse writes nothing');
    assert.equal(bounded.id, rowIds[0], 'the EARLIEST supported active equivalent is the deterministic winner');
    assert.equal(agentRows().length, rows, 'no row was added by the reuse');

    mintRow(`${c.label}-over`, c.scope.id, storedBlock(c, { key: `${c.label}-key-over` }));
    const overflow = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'bound-over' }), evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(overflow.ok, false, `an over-bound candidate set was truncated: ${JSON.stringify(overflow)}`);
    assert.equal(overflow.reason, 'assertion_lookup_overflow');
    assert.equal(agentRows().length, rows + 1, 'the overflow wrote nothing');
  });

  test('a forged fingerprint whose body differs is never reused — assertion_unverified', () => {
    const c = makeCase('forged', 'Owner prefers the reviewed fingerprint for this repository.');
    const rows = agentRows().length;
    mintRow(`${c.label}-forged`, c.scope.id, storedBlock(c, { body: `${c.body} A different sentence.` }));
    const refused = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'forged-new' }), evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(refused.ok, false, `a forged competing row was reused: ${JSON.stringify(refused)}`);
    assert.equal(refused.reason, 'assertion_unverified');
    assert.equal(agentRows().length, rows + 1, 'no copy was created beside the forged row');
  });

  // ── One note per (scope, assertion); occurrence provenance on reuse ────────────────────

  test('another key/summary/type for the same assertion returns the SAME note, unchanged', () => {
    const c = makeCase('same', 'Owner prefers the release channel for this repository.');
    const first = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(first.changed, true);
    assert.equal(first.revision, 1);
    const before = brain.getKnowledge(first.id);
    const rows = agentRows().length;

    const repeat = commitAgentMemory({
      action: 'remember',
      note: c.noteFor({ key: 'a-completely-different-generated-key', type: 'decision', summary: c.body }),
      evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(repeat.ok, true, `refused: ${JSON.stringify(repeat)}`);
    assert.equal(repeat.changed, false, 'an identical repetition writes nothing');
    assert.equal(repeat.id, first.id);
    assert.equal(repeat.revision, 1);
    assert.equal(agentRows().length, rows, 'no second revision-1 fact exists');

    const after = brain.getKnowledge(first.id);
    assert.equal(after.metadata_json, before.metadata_json, 'key/type/summary/fidelity are untouched');
    assert.equal(after.predicate, `${c.label}-key`, 'the ORIGINAL key is kept');
    assert.equal(after.times_confirmed, before.times_confirmed, 'no confirmation inflation');
    assert.equal(after.last_confirmed, before.last_confirmed, 'no timestamp inflation');
    assert.equal(after.superseded_by, null);
  });

  test('a NEW source occurrence merges as provenance_only, with no revision/confirmation change', () => {
    const c = makeCase('merge', 'Owner prefers the review queue for this repository.');
    const first = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    const before = brain.getKnowledge(first.id);
    const rows = agentRows().length;
    const second = occurrence(c, 'A second owner occurrence of the same assertion.');

    const merged = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'merge-second' }), evidence: [second], context: c.ctx,
    });
    assert.equal(merged.ok, true, `refused: ${JSON.stringify(merged)}`);
    assert.equal(merged.changed, true, 'the merge is observable as a change');
    assert.equal(merged.provenance_only, true, 'but it is a provenance-only mutation');
    assert.equal(merged.id, first.id);
    assert.equal(merged.revision, 1, 'no new revision');
    assert.equal(agentRows().length, rows, 'and no new knowledge row');

    const after = brain.getKnowledge(first.id);
    assert.equal(after.times_confirmed, before.times_confirmed, 'no confirmation inflation');
    assert.equal(after.last_confirmed, before.last_confirmed, 'no timestamp inflation');
    const meta = metaOf(first.id);
    assert.equal(meta.body, c.body, 'the original body is kept');
    assert.equal(meta.key, `${c.label}-key`, 'the original key is kept');
    assert.equal(meta.evidence.length, 2, 'both occurrences are stored');
    assert.equal(meta.evidence[0].source_id, c.memoryId, 'the stored occurrence keeps its place');
    assert.equal(meta.evidence[1].source_id, second.source_id, 'the new occurrence is appended');
    assert.deepEqual(JSON.parse(after.source_memory_ids), [c.memoryId, second.source_id]);
  });

  // ── The PROOF identity is revision + authority — never the literal quote ───────────

  test('the moved-proof guard compares only the revision and the closed authority tuple', () => {
    const authority = Object.freeze({
      origin_id: 'origin-1',
      authority_revision: 'a'.repeat(64),
      binding_revision: 'b'.repeat(64),
    });
    const quoted = 'the first literal quote of this source';
    const base = { source_id: 'memory:proof-identity', revision: 'r1', role: 'user', quote: quoted };
    const snapshot = { ...base, authority };
    const variant = { ...snapshot, quote: 'another literal quote of the SAME source' };

    // The FULL nested tuple still decides de-duplication: an exact reference is suppressed outright.
    const exact = mergeOccurrences({ stored: [snapshot], incoming: [{ ...snapshot }] });
    assert.equal(exact.ok, true, `refused: ${JSON.stringify(exact)}`);
    assert.equal(exact.identical, true);
    assert.deepEqual(exact.added, []);

    // A DIFFERENT literal quote at the SAME revision and proof is a second OCCURRENCE, not a moved
    // proof — the write door admitted exactly this shape on its first write.
    const appended = mergeOccurrences({ stored: [snapshot], incoming: [variant] });
    assert.equal(appended.ok, true, `a quote variant was read as a moved proof: ${JSON.stringify(appended)}`);
    assert.equal(appended.identical, false);
    assert.equal(appended.list.length, 2);
    assert.deepEqual(appended.added, [variant]);
    assert.deepEqual(appended.list[0], snapshot, 'the stored occurrence keeps its own values verbatim');
    // ... and the ROLE is not part of the proof identity either.
    const roleVariant = mergeOccurrences({ stored: [snapshot], incoming: [{ ...variant, role: 'assistant' }] });
    assert.equal(roleVariant.ok, true, `a role variant was read as a moved proof: ${JSON.stringify(roleVariant)}`);
    assert.equal(roleVariant.list.length, 2);

    // A changed REVISION is the same occurrence's proof having moved.
    const movedRevision = mergeOccurrences({ stored: [snapshot], incoming: [{ ...variant, revision: 'r2' }] });
    assert.equal(movedRevision.ok, false, `a moved revision was unioned: ${JSON.stringify(movedRevision)}`);
    assert.equal(movedRevision.reason, 'source_authority_changed');
    // ... and so is ANY ONE of the three closed authority axes.
    for (const axis of ['origin_id', 'authority_revision', 'binding_revision']) {
      const drifted = mergeOccurrences({
        stored: [snapshot],
        incoming: [{ ...variant, authority: { ...authority, [axis]: `${axis}-moved` } }],
      });
      assert.equal(drifted.ok, false, `${axis} drift was unioned: ${JSON.stringify(drifted)}`);
      assert.equal(drifted.reason, 'source_authority_changed');
    }
    // A proof APPEARING or DISAPPEARING is drift too: two disagreeing proofs never stand side by side.
    for (const [label, stored, incoming] of [
      ['gained', base, { ...snapshot, quote: 'a later quote of the same source' }],
      ['dropped', snapshot, { ...base, quote: 'a later quote of the same source' }],
    ]) {
      const drifted = mergeOccurrences({ stored: [stored], incoming: [incoming] });
      assert.equal(drifted.ok, false, `a ${label} proof was unioned: ${JSON.stringify(drifted)}`);
      assert.equal(drifted.reason, 'source_authority_changed');
    }
  });

  test('two literal quotes of ONE source are one proof — a later equivalent appends the second', () => {
    // (1) The FIRST write already admits both literal quotes of the one source row: only the quote that
    //     IS the assertion authorizes the body, the other is simply another literal span of the same row.
    const both = makeCase('quote-variant', 'Owner prefers the literal quote variant for this repository.');
    const firstWrite = commitAgentMemory({
      action: 'remember',
      note: both.noteFor(),
      evidence: [ref(both.memoryId, both.body), ref(both.memoryId, both.secondary)],
      context: both.ctx,
    });
    assert.equal(firstWrite.ok, true, `the write door refused two quotes of one source: ${JSON.stringify(firstWrite)}`);
    assert.equal(firstWrite.changed, true);
    const bothStored = metaOf(firstWrite.id).evidence;
    assert.deepEqual(bothStored.map((entry) => entry.quote), [both.body, both.secondary]);
    assert.equal(new Set(bothStored.map((entry) => entry.source_id)).size, 1, 'both cite the SAME source row');
    assert.equal(new Set(bothStored.map((entry) => entry.revision)).size, 1, 'at the SAME revision');

    // (2) The defect itself: with only the FIRST quote stored, an equivalent note under another key whose
    //     evidence carries the second quote is the SAME proof, so the occurrence is APPENDED.
    const c = makeCase('quote-append', 'Owner prefers the appended quote variant for this repository.');
    const first = commitAgentMemory({
      action: 'remember', note: c.noteFor(), evidence: [ref(c.memoryId, c.body)], context: c.ctx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    const before = brain.getKnowledge(first.id);
    const storedRef = metaOf(first.id).evidence[0];
    const rows = agentRows().length;
    const lineage = provenanceRowsFor(first.id).length;

    const appended = commitAgentMemory({
      action: 'remember',
      note: c.noteFor({ key: 'quote-append-second', type: 'decision' }),
      evidence: [ref(c.memoryId, c.body), ref(c.memoryId, c.secondary)],
      context: c.ctx,
    });
    assert.equal(appended.ok, true, `a literal quote variant was read as a moved proof: ${JSON.stringify(appended)}`);
    assert.equal(appended.changed, true, 'the append is observable as a change');
    assert.equal(appended.provenance_only, true, 'but it is a provenance-only mutation');
    assert.equal(appended.id, first.id, 'one fact, one note');
    assert.equal(appended.revision, 1, 'no new revision');
    assert.equal(agentRows().length, rows, 'and no new knowledge row');
    const after = brain.getKnowledge(first.id);
    assert.equal(after.times_confirmed, before.times_confirmed, 'no confirmation inflation');
    assert.equal(after.last_confirmed, before.last_confirmed, 'no timestamp inflation');
    assert.equal(after.first_seen, before.first_seen, 'no first_seen rewrite');
    assert.equal(after.confidence, before.confidence, 'no confidence inflation');
    assert.equal(after.predicate, `${c.label}-key`, 'the ORIGINAL key is kept, not the later caller\u2019s');
    const meta = metaOf(first.id);
    assert.equal(meta.body, c.body, 'the original body is kept');
    assert.deepEqual(meta.evidence[0], storedRef, 'the older proof is carried over verbatim');
    assert.deepEqual(meta.evidence.map((entry) => entry.quote), [c.body, c.secondary]);
    assert.equal(new Set(meta.evidence.map((entry) => entry.source_id)).size, 1, 'both occurrences are one source');
    // OBSERVED (reported, deliberately not normalized here): one entry per occurrence, so the same source
    // is listed twice; no read path needs a dedupe, and nothing here asks for one.
    assert.deepEqual(JSON.parse(after.source_memory_ids), [c.memoryId, c.memoryId]);
    assert.equal(provenanceRowsFor(first.id).length, lineage, 'a plain memory occurrence registers no lineage');

    // (3) Replaying the exact references adds no occurrence and rewrites nothing.
    const replay = commitAgentMemory({
      action: 'remember',
      note: c.noteFor({ key: 'quote-append-third' }),
      evidence: [ref(c.memoryId, c.body), ref(c.memoryId, c.secondary)],
      context: c.ctx,
    });
    assert.equal(replay.ok, true, `refused: ${JSON.stringify(replay)}`);
    assert.equal(replay.changed, false, 'an exact reference replay is a no-op');
    assert.equal(replay.id, first.id);
    assert.equal(replay.revision, 1);
    assert.equal(brain.getKnowledge(first.id).metadata_json, after.metadata_json, 'and rewrites nothing');
    assert.equal(agentRows().length, rows);
  });

  test('a real revision drift still refuses and leaves the stored occurrence set untouched', () => {
    const c = makeCase('proof-drift', 'Owner prefers a drift-proof occurrence set for this repository.');
    const first = commitAgentMemory({
      action: 'remember', note: c.noteFor(), evidence: [ref(c.memoryId, c.body)], context: c.ctx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    const before = brain.getKnowledge(first.id);
    const rows = agentRows().length;
    const lineage = provenanceRowsFor(first.id).length;

    // The SOURCE text moves (same row, new revision) while the assertion stays a literal paragraph of it,
    // so the incoming write is valid on its own and only re-proving the STORED proof can see the move.
    db().prepare('UPDATE memories SET content = ? WHERE id = ?')
      .run(`${PARA.tabs}\n\n${c.body}\n\n${c.secondary}\n\nAn added paragraph.`, c.memoryId);
    const moved = ref(c.memoryId, c.body);
    assert.notEqual(moved.revision, c.ctxRef.revision, 'the fixture really moved the source revision');

    const refused = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'proof-drift-moved' }), evidence: [moved], context: c.ctx,
    });
    assert.equal(refused.ok, false, `a moved stored proof was silently reused: ${JSON.stringify(refused)}`);
    assert.equal(refused.reason, 'assertion_unverified');
    const after = brain.getKnowledge(first.id);
    assert.equal(agentRows().length, rows, 'the refusal wrote no row');
    assert.equal(after.metadata_json, before.metadata_json, 'the stored occurrence set is untouched');
    assert.equal(after.source_memory_ids, before.source_memory_ids, 'so is source_memory_ids');
    assert.equal(after.status, 'active', 'and the note is still the live revision');
    assert.equal(provenanceRowsFor(first.id).length, lineage, 'and no lineage row was added');
  });

  test('a PROVEN projection cited with a second literal quote is the same proof and appends', () => {
    const c = makeCase('quote-projection', 'Owner prefers a proven literal quote variant for this repository.');
    // ONE real CTM-origin projection whose text carries the assertion AND the second literal quote, so
    // both citations resolve to the SAME source row and the SAME validated proof snapshot.
    const item = feedCtm(c, `${c.label}-item`, `${c.body}\n\n${c.secondary}\n\nA closing paragraph.`);
    const first = commitAgentMemory({
      action: 'remember', note: c.noteFor(), evidence: [projectionRef(item, c.body)], context: c.ctx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    const stored = metaOf(first.id).evidence;
    assert.equal(stored.length, 1);
    assert.ok(stored[0].authority, 'a projection occurrence stores its validated proof snapshot');
    assert.equal(provenanceRowsFor(first.id).length, 1, 'its first registration landed');
    const rows = agentRows().length;

    const appended = commitAgentMemory({
      action: 'remember',
      note: c.noteFor({ key: 'quote-projection-second' }),
      evidence: [projectionRef(item, c.body), projectionRef(item, c.secondary)],
      context: c.ctx,
    });
    assert.equal(appended.ok, true,
      `a quote variant of a proven source was read as a moved proof: ${JSON.stringify(appended)}`);
    assert.equal(appended.changed, true);
    assert.equal(appended.provenance_only, true);
    assert.equal(appended.id, first.id, 'one fact, one note');
    assert.equal(appended.revision, 1, 'no new revision');
    assert.equal(agentRows().length, rows, 'and no new knowledge row');
    const meta = metaOf(first.id);
    assert.deepEqual(meta.evidence.map((entry) => entry.quote), [c.body, c.secondary]);
    assert.deepEqual(meta.evidence[0].authority, stored[0].authority, 'the stored proof keeps its own snapshot');
    assert.deepEqual(meta.evidence[1].authority, stored[0].authority, 'the appended quote carries the SAME proof');
    assert.equal(new Set(meta.evidence.map((entry) => entry.revision)).size, 1, 'one revision');
    assert.equal(provenanceRowsFor(first.id).length, 1, 'the same source re-registers idempotently');
    const metadataAfterAppend = brain.getKnowledge(first.id).metadata_json;

    const replay = commitAgentMemory({
      action: 'remember',
      note: c.noteFor({ key: 'quote-projection-third' }),
      evidence: [projectionRef(item, c.body), projectionRef(item, c.secondary)],
      context: c.ctx,
    });
    assert.equal(replay.ok, true, `refused: ${JSON.stringify(replay)}`);
    assert.equal(replay.changed, false, 'an exact reference replay writes nothing');
    assert.equal(replay.id, first.id);
    assert.equal(brain.getKnowledge(first.id).metadata_json, metadataAfterAppend, 'and rewrites nothing');
    assert.equal(provenanceRowsFor(first.id).length, 1, 'and never re-registers lineage');
    assert.equal(agentRows().length, rows);
  });

  test('the occurrence set is capped at 20 unique references — overflow refuses with no writes', () => {
    const c = makeCase('cap', 'Owner prefers the bounded occurrence set for this repository.');
    const refs = [c.ctxRef];
    for (let index = 0; index < 19; index += 1) refs.push(occurrence(c, `An extra occurrence number ${index}.`));
    const first = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: refs, context: c.ctx });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(metaOf(first.id).evidence.length, 20);
    const rows = agentRows().length;

    const overflow = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'cap-overflow' }),
      evidence: [occurrence(c, 'One occurrence too many.')], context: c.ctx,
    });
    assert.equal(overflow.ok, false, `an over-bound occurrence set was accepted: ${JSON.stringify(overflow)}`);
    assert.equal(overflow.reason, 'evidence_limit');
    assert.equal(agentRows().length, rows, 'the overflow wrote nothing');
    assert.equal(metaOf(first.id).evidence.length, 20, 'and never dropped a stored occurrence');
  });

  test('the same assertion in ANOTHER scope is an independent note', () => {
    const a = makeCase('scope-a', 'Owner prefers the same words in two scopes for this repository.');
    const bScope = { kind: 'repository', id: 'assert-scope-b' };
    const bCtx = context({ repository_id: bScope.id });
    const bRef = ref(humanMemory(`${PARA.tabs}\n\n${a.body}`), a.body);
    const first = commitAgentMemory({ action: 'remember', note: a.noteFor(), evidence: [bRef], context: a.ctx });
    const second = commitAgentMemory({
      action: 'remember', note: { ...a.noteFor(), scope: bScope }, evidence: [bRef], context: bCtx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(second.ok, true, `refused: ${JSON.stringify(second)}`);
    assert.notEqual(second.id, first.id, 'a different verified scope is a different note');
    assert.equal(brain.getKnowledge(first.id).subject, a.scope.id);
    assert.equal(brain.getKnowledge(second.id).subject, bScope.id);
  });

  test('changed qualifier text is a DISTINCT identity, refused as a revision of the live key', () => {
    const c = makeCase('qualifier', 'Owner prefers the release channel for this repository.');
    const first = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(first.ok, true);
    const other = `${c.body} Only after approval.`;
    const different = commitAgentMemory({
      action: 'remember', note: c.noteFor({ body: other, summary: other }),
      evidence: [ref(humanMemory(`${PARA.tabs}\n\n${other}`), other)], context: c.ctx,
    });
    assert.equal(different.ok, false, `a different assertion merged into the live note: ${JSON.stringify(different)}`);
    assert.equal(different.reason, 'revision_required');
  });

  // ── Equivalent suppression ─────────────────────────────────────────────────────────────

  test('forget retracts every supported equivalent, and never a row without the identity', () => {
    const c = makeCase('forget-all', 'Owner prefers equivalent suppression for this repository.');
    const first = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'forget-all-a' }), evidence: [c.ctxRef], context: c.ctx,
    });
    const second = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'forget-all-b' }),
      evidence: [occurrence(c, 'A second copy of the same assertion.')], context: c.ctx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(second.id, first.id, 'the second occurrence merged into the one note');
    // A legacy sibling for the same scope with NO assertion identity is not an equivalent.
    const legacyId = `${c.label}-legacy`;
    mintRow(legacyId, c.scope.id, {
      version: 1, type: 'preference', key: 'forget-all-legacy', summary: c.body, body: c.body, why: null,
      how_to_apply: null, scope: c.scope, evidence: [c.ctxRef], revision: 1, policy_version: 1, scope_verified: true,
    });

    const forgotten = commitAgentMemory({
      action: 'forget', id: first.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    });
    assert.equal(forgotten.ok, true, `refused: ${JSON.stringify(forgotten)}`);
    assert.equal(forgotten.changed, true);
    assert.equal(forgotten.status, 'retracted');
    assert.equal(forgotten.id, first.id, "the caller's selected id is preserved");
    assert.equal(forgotten.revision, 1);
    assert.equal(brain.getKnowledge(first.id).status, 'retracted');
    assert.equal(metaOf(first.id).suppression.reason, 'owner asked to forget');
    assert.equal(brain.getKnowledge(legacyId).status, 'active', 'a row without the identity is untouched');
  });

  test('an owner forget does NOT require the cited source to still resolve', () => {
    const c = makeCase('forget-gone', 'Owner prefers forgetting without the source for this repository.');
    const written = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
    db().prepare('DELETE FROM memories WHERE id = ?').run(c.memoryId);
    const forgotten = commitAgentMemory({
      action: 'forget', id: written.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    });
    assert.equal(forgotten.ok, true, `the owner's forget required an unreadable source: ${JSON.stringify(forgotten)}`);
    assert.equal(forgotten.changed, true);
    assert.equal(brain.getKnowledge(written.id).status, 'retracted');
  });

  test('a forgotten assertion cannot return under a new key or from a new source', () => {
    const c = makeCase('resurrect', 'Owner prefers no resurrection for this repository.');
    const written = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(written.ok, true);
    assert.equal(commitAgentMemory({
      action: 'forget', id: written.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    }).ok, true);

    const resurrect = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'resurrect-new-key' }),
      evidence: [occurrence(c, 'A brand new occurrence after the forget.')], context: c.ctx,
    });
    assert.equal(resurrect.ok, false, `a forgotten assertion was resurrected: ${JSON.stringify(resurrect)}`);
    assert.equal(resurrect.reason, 'resurrection_not_supported');
    assert.equal(agentRows().filter((r) => r.subject === c.scope.id && r.status === 'active').length, 0);
  });

  test('a retracted-row replay is idempotent, and still retracts a later active copy', () => {
    const c = makeCase('replay', 'Owner prefers an idempotent replay for this repository.');
    const written = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(written.ok, true);
    assert.equal(commitAgentMemory({
      action: 'forget', id: written.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    }).ok, true);

    const replay = commitAgentMemory({
      action: 'forget', id: written.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    });
    assert.equal(replay.ok, true, `refused: ${JSON.stringify(replay)}`);
    assert.equal(replay.changed, false, 'with no active equivalent the replay changes nothing');
    assert.equal(replay.status, 'retracted');

    // A REPLICA writes an ACTIVE copy of the same assertion (its own row id, same verified scope).
    const replicaId = `${c.label}-replica`;
    mintRow(replicaId, c.scope.id, storedBlock(c, { key: 'replica-key' }));
    const secondForget = commitAgentMemory({
      action: 'forget', id: written.id, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
    });
    assert.equal(secondForget.ok, true, `refused: ${JSON.stringify(secondForget)}`);
    assert.equal(secondForget.changed, true, 'the same authorized forget retracts the later active copy');
    assert.equal(brain.getKnowledge(replicaId).status, 'retracted');
    assert.equal(metaOf(replicaId).suppression.reason, 'owner asked to forget');
  });

  // ── The tick, and the explicit correction chain ───────────────────────────────────

  test('the tick observes a provenance-only merge without counting or embedding it', () => {
    const c = makeCase('tick', 'Owner prefers the tick provenance rule for this repository.');
    const tick = (evidence) => commitThinkExtraction({
      verdicts: [], classifications: [],
      agentMemoryOperations: [{ action: 'remember', note: c.noteFor(), evidence, context: c.ctx }],
    });
    const first = tick([c.ctxRef]);
    assert.equal(first.agentMemoryCaptured, 1, 'a genuine new assertion is captured');
    assert.equal(first.insertedIds.length, 1);
    const noteId = first.insertedIds[0]._id;
    const before = brain.getKnowledge(noteId);

    const merged = tick([occurrence(c, 'A new occurrence through the tick.')]);
    assert.equal(merged.agentMemoryResults.length, 1);
    assert.equal(merged.agentMemoryResults[0].ok, true);
    assert.equal(merged.agentMemoryResults[0].changed, true, 'the merge is observable through the tick');
    assert.equal(merged.agentMemoryCaptured, 0, 'a provenance-only merge is not a capture');
    assert.equal(merged.insertedIds.length, 0, 'and it is never re-embedded or entity-linked');
    assert.equal(metaOf(noteId).evidence.length, 2, 'the occurrence really merged');
    assert.equal(brain.getKnowledge(noteId).times_confirmed, before.times_confirmed);
  });

  test('an explicit correction keeps its key and its expected-revision chain', () => {
    const c = makeCase('chain', 'Owner prefers the correction chain for this repository.');
    const first = commitAgentMemory({ action: 'remember', note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(commitAgentMemory({
      action: 'correct', id: first.id, expected_revision: 99, note: c.noteFor(), evidence: [c.ctxRef], context: c.ctx,
    }).reason, 'stale_revision');

    // A corrected BODY keeps the SAME key: the successor is a revision of it, never an alias, and the
    // assertion identity deliberately does not participate in the correction chain.
    const successor = commitAgentMemory({
      action: 'correct', id: first.id, expected_revision: 1,
      note: c.noteFor({ body: c.secondary, summary: c.secondary }),
      evidence: [ref(c.memoryId, c.secondary)], context: c.ctx,
    });
    assert.equal(successor.ok, true, `refused: ${JSON.stringify(successor)}`);
    assert.equal(successor.revision, 2);
    assert.equal(successor.superseded_id, first.id);
    assert.equal(brain.getKnowledge(first.id).status, 'superseded');
    assert.equal(brain.getKnowledge(first.id).superseded_by, successor.id);
    assert.equal(brain.getKnowledge(successor.id).predicate, `${c.label}-key`, 'the chain keeps the key, never an alias');
  });

  // ── EVERY bounded active candidate is re-proved before reuse ────────────────────────────

  test('an invalid COMPETING active equivalent refuses with no writes, even when the earliest one proves', () => {
    const c = makeCase('competing', 'Owner prefers only re-proved competing equivalents for this repository.');
    // The EARLIEST active equivalent is fully valid: its own cited source still resolves.
    const validId = `${c.label}-valid`;
    mintRow(validId, c.scope.id, storedBlock(c, { key: `${c.label}-valid-key` }));
    // A LATER active row carries the SAME stored identity, so its stored fingerprint/fidelity/scope all
    // prove structurally — but its cited source is gone. Only the ACTUAL source re-proof can see that,
    // which is exactly why revalidating the winner alone is not enough.
    const staleRef = ref(humanMemory(`${PARA.tabs}\n\n${c.body}\n\nA second owner source.`), c.body);
    const staleId = `${c.label}-stale`;
    mintRow(staleId, c.scope.id, storedBlock(c, { key: `${c.label}-stale-key`, evidence: [staleRef] }));
    const rows = agentRows().length;
    db().prepare('DELETE FROM memories WHERE id = ?').run(staleRef.source_id);

    const refused = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'competing-new' }), evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(refused.ok, false, `an unproved competing row was skipped: ${JSON.stringify(refused)}`);
    assert.equal(refused.reason, 'assertion_unverified');
    assert.equal(agentRows().length, rows, 'the refusal wrote nothing');
    assert.equal(brain.getKnowledge(validId).status, 'active', 'the proving equivalent is untouched');
    assert.equal(metaOf(validId).evidence.length, 1, 'and no occurrence was appended to it');
    assert.equal(brain.getKnowledge(staleId).status, 'active', 'the unproved competing row was not rewritten');
  });

  // ── A failed provenance registration rolls the WHOLE occurrence merge back ──────────────

  test('a SECOND provenance registration refusal rolls the entire occurrence merge back', () => {
    const c = makeCase('provenance', 'Owner prefers atomic occurrence provenance for this repository.');
    const scope = { kind: 'session', id: c.ctx.session_id };
    const noteFor = (over = {}) => c.noteFor({ scope, ...over });

    // CONTROL: the REAL CTM-projection registrar accepts this fixture shape — so the rollback below is
    // a genuine first-succeeds-then-second-refuses sequence, never an uncalled registrar.
    const control = feedCtm(c, `${c.label}-control`, `${PARA.revised}\n\nA control occurrence.`);
    const controlWrite = commitAgentMemory({
      action: 'remember', note: noteFor({ key: 'provenance-control', body: PARA.revised, summary: PARA.revised }),
      evidence: [projectionRef(control, PARA.revised)], context: c.ctx,
    });
    assert.equal(controlWrite.ok, true, `refused: ${JSON.stringify(controlWrite)}`);
    assert.equal(provenanceRowsFor(controlWrite.id).length, 1, 'the CTM registrar really registered it');

    // The note whose occurrence set the failed merge would have rewritten.
    const first = commitAgentMemory({
      action: 'remember', note: noteFor({ key: 'provenance-note' }), evidence: [c.ctxRef], context: c.ctx,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    const before = brain.getKnowledge(first.id);
    const rows = agentRows().length;

    // TWO actual projection sources: the FIRST is CTM origin (its registrar accepts), the SECOND is a
    // real-custody UNMARKED row whose canonical registrar refuses (no canonical Chat session/turn). The
    // note's evidence order is the registration order.
    const ctm = feedCtm(c, `${c.label}-ctm`, `${c.body}\n\nA CTM occurrence.`);
    const unmarkedText = `${c.body}\n\nAn unmarked occurrence.`;
    commitOwnerProjection({
      stableKey: `${c.label}-unmarked`, sessionId: c.ctx.session_id, turnId: `turn-${c.label}-unmarked`,
      kind: 'user_prompt', text: unmarkedText, provenance: 'human', provider: 'claude', model: null,
      createdAtMs: 2_000, positionKey: `p-${c.label}-unmarked`,
      authority: ownerCustody({ sessionId: c.ctx.session_id, key: `${c.label}-unmarked`, text: unmarkedText }),
    });

    const merged = commitAgentMemory({
      action: 'remember', note: noteFor({ key: 'provenance-merge' }),
      evidence: [
        projectionRef(ctm, c.body),
        projectionRef({ stableKey: `${c.label}-unmarked`, text: unmarkedText }, c.body),
      ],
      context: c.ctx,
    });
    assert.equal(merged.ok, false, `a half-registered merge was committed: ${JSON.stringify(merged)}`);
    assert.equal(merged.reason, 'provenance_failed');

    const after = brain.getKnowledge(first.id);
    assert.equal(agentRows().length, rows, 'no note was added by the rolled-back merge');
    assert.equal(after.metadata_json, before.metadata_json, 'the occurrence metadata rolled back exactly');
    assert.equal(after.source_memory_ids, before.source_memory_ids, 'so did source_memory_ids');
    assert.equal(metaOf(first.id).evidence.length, 1, 'not one occurrence survived');
    assert.equal(provenanceRowsFor(first.id).length, 0, 'and no lineage row did');
  });

  // ── An equivalent forget is atomic across EVERY retracted row ──────────────────────────

  test('a failure on the SECOND equivalent leaves no row retracted and no suppression', () => {
    const c = makeCase('forget-atomic', 'Owner prefers an atomic equivalent forget for this repository.');
    const firstId = `${c.label}-first`;
    const secondId = `${c.label}-second`;
    mintRow(firstId, c.scope.id, storedBlock(c, { key: `${c.label}-key-a` }));
    mintRow(secondId, c.scope.id, storedBlock(c, { key: `${c.label}-key-b` }));
    const before = new Map([
      [firstId, brain.getKnowledge(firstId).metadata_json],
      [secondId, brain.getKnowledge(secondId).metadata_json],
    ]);
    // The REAL status write itself fails on the SECOND row: a TEMP trigger on this connection, dropped
    // in `finally` however the test exits, so no other test can inherit it.
    const trigger = `forget_atomic_${c.label.replace(/[^A-Za-z0-9_]/g, '_')}`;
    db().exec(`CREATE TEMP TRIGGER ${trigger} BEFORE UPDATE OF status ON knowledge
      WHEN NEW.status = 'retracted' AND NEW.id = '${secondId.replace(/'/g, "''")}'
      BEGIN SELECT RAISE(ABORT, 'injected equivalent-forget failure'); END`);
    try {
      assert.throws(() => commitAgentMemory({
        action: 'forget', id: firstId, expected_revision: 1, reason: 'owner asked to forget', context: c.ctx,
      }), /injected equivalent-forget failure/);
    } finally {
      db().exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    }

    for (const id of [firstId, secondId]) {
      const row = brain.getKnowledge(id);
      assert.equal(row.status, 'active', `${id} stayed active`);
      assert.equal(row.metadata_json, before.get(id), `${id} kept its exact metadata (no suppression)`);
      assert.equal(metaOf(id).suppression, undefined, `${id} carries no suppression record`);
    }
  });

  // ── A STORED citation is re-proved against ITS OWN root ──────────────────

  test('one owner fact repeated from ANOTHER session of the SAME repository reuses the note', () => {
    const c = makeCase('cross-session', 'Owner prefers one fact per verified repository for this repository.');
    const repoId = c.scope.id;
    const sessionA = c.ctx.session_id;
    const sessionB = `${sessionA}-other`;
    const ctxA = { session_id: sessionA, repository_id: repoId };
    const ctxB = { session_id: sessionB, repository_id: repoId };
    const inA = feedCtmIn({ sessionId: sessionA, repositoryId: repoId, epoch: `${c.label}-a` },
      `${c.label}-a`, `${c.body}\n\nAn occurrence in session A.`);
    const inB = feedCtmIn({ sessionId: sessionB, repositoryId: repoId, epoch: `${c.label}-b` },
      `${c.label}-b`, `${c.body}\n\nAn occurrence in session B.`);

    const first = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'cross-session-a' }),
      evidence: [projectionRef(inA, c.body)], context: ctxA,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(provenanceRowsFor(first.id).length, 1, 'the first root registered its lineage');
    // The row this write actually minted is the one whose key/summary must survive the later reuse.
    const originalKey = metaOf(first.id).key;
    assert.equal(originalKey, 'cross-session-a', 'the first write carries its own explicit key');

    // INCOMING evidence is unchanged: a caller still may not cite another root as ITS OWN new evidence.
    const cited = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'cross-session-x' }),
      evidence: [projectionRef(inA, c.body)], context: ctxB,
    });
    assert.equal(cited.ok, false, `another root was accepted as new evidence: ${JSON.stringify(cited)}`);
    assert.equal(cited.reason, 'evidence_session_mismatch');

    // The SAME whole assertion, delivered by the other OWNED session of the SAME verified repository, is
    // the SAME owner fact: the note is reused and the new root becomes provenance on it.
    const second = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'cross-session-b' }),
      evidence: [projectionRef(inB, c.body)], context: ctxB,
    });
    assert.equal(second.ok, true, `cross-session reuse was refused: ${JSON.stringify(second)}`);
    assert.equal(second.id, first.id, 'one fact, one note — never a copy per session');
    assert.equal(second.changed, true);
    assert.equal(second.provenance_only, true, 'the mutation is provenance-only');
    assert.equal(second.revision, 1, 'no new revision');
    const meta = metaOf(first.id);
    assert.equal(meta.key, originalKey, 'the ORIGINAL key is kept, not the later caller\u2019s');
    assert.equal(meta.body, c.body, 'so is the original body');
    assert.deepEqual(
      meta.evidence.map((entry) => entry.source_id),
      [`conversation-v2:${inA.stableKey}`, `conversation-v2:${inB.stableKey}`],
    );
    assert.equal(provenanceRowsFor(first.id).length, 2, 'each root keeps its own lineage row');
    assert.equal(agentRows().filter((row) => row.subject === repoId).length, 1, 'and no copy exists');

    // A THIRD write re-proves the MIXED stored occurrence set — two sessions, one repository. Binding the
    // stored citations to whoever writes now could never re-prove this note at all.
    for (const [ref, ctx] of [[inA, ctxA], [inB, ctxB]]) {
      const again = commitAgentMemory({
        action: 'remember', note: c.noteFor({ key: `cross-session-${ref.stableKey}` }),
        evidence: [projectionRef(ref, c.body)], context: ctx,
      });
      assert.equal(again.ok, true, `mixed stored roots failed to re-prove: ${JSON.stringify(again)}`);
      assert.equal(again.id, first.id, 'still the same fact');
      assert.equal(again.changed, false, 'an identical occurrence set is a no-op');
    }
  });

  test('stored-root re-proof never widens the scope — reach, staleness and session roots all refuse', () => {
    const c = makeCase('stored-roots', 'Owner prefers stored-root re-proof rules for this repository.');
    const repoId = c.scope.id;
    const sessionA = c.ctx.session_id;
    const sessionB = `${sessionA}-other`;
    const ctxA = { session_id: sessionA, repository_id: repoId };
    const ctxB = { session_id: sessionB, repository_id: repoId };

    // (1) The HISTORICAL reach equality is unchanged: a proof that reached another repository refuses,
    //     even in the session that owns the row.
    const elsewhere = feedCtmIn({ sessionId: sessionA, repositoryId: 'repo-elsewhere', epoch: `${c.label}-else` },
      `${c.label}-else`, `${c.body}\n\nA proof that reached another repository.`);
    const wrongReach = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'stored-roots-elsewhere' }),
      evidence: [projectionRef(elsewhere, c.body)], context: ctxA,
    });
    assert.equal(wrongReach.ok, false, `a session granted a repository reach: ${JSON.stringify(wrongReach)}`);
    assert.equal(wrongReach.reason, 'source_scope_changed');
    assert.equal(agentRows().filter((row) => row.subject === repoId).length, 0, 'and nothing was written');

    // (2) A STALE STORED proof refuses. Only the note's ORIGINAL stored proof is moved; each caller brings
    //     its OWN fresh, unmutated projection, so the incoming citation guard passes and the refusal can
    //     only come from re-proving the stored citation against the row as it now is.
    const owned = feedCtmIn({ sessionId: sessionA, repositoryId: repoId, epoch: `${c.label}-owned` },
      `${c.label}-owned`, `${c.body}\n\nAn owned occurrence.`);
    const written = commitAgentMemory({
      action: 'remember', note: c.noteFor({ key: 'stored-roots-owned' }),
      evidence: [projectionRef(owned, c.body)], context: ctxA,
    });
    assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
    const rowsAfterWrite = agentRows().length;
    const lineageAfterWrite = provenanceRowsFor(written.id).length;
    const metadataBefore = brain.getKnowledge(written.id).metadata_json;
    const sourceIdsBefore = brain.getKnowledge(written.id).source_memory_ids;
    assert.equal(lineageAfterWrite, 1, 'the original root registered exactly one lineage row');
    rebindStoredProof(owned.stableKey, { sessionId: sessionA, repositoryId: repoId, providerSessionId: 'provider-later' });
    const fresh = {
      owning: feedCtmIn({ sessionId: sessionA, repositoryId: repoId, epoch: `${c.label}-fresh-a` },
        `${c.label}-fresh-a`, `${c.body}\n\nA fresh occurrence for the owning session.`),
      other: feedCtmIn({ sessionId: sessionB, repositoryId: repoId, epoch: `${c.label}-fresh-b` },
        `${c.label}-fresh-b`, `${c.body}\n\nA fresh occurrence for the other session.`),
    };
    for (const [label, ctx] of [['owning', ctxA], ['other', ctxB]]) {
      const stale = commitAgentMemory({
        action: 'remember', note: c.noteFor({ key: `stored-roots-stale-${label}` }),
        evidence: [projectionRef(fresh[label], c.body)], context: ctx,
      });
      assert.equal(stale.ok, false, `a stale stored proof was re-proved (${label}): ${JSON.stringify(stale)}`);
      assert.equal(stale.reason, 'assertion_unverified');
    }
    assert.equal(agentRows().length, rowsAfterWrite, 'neither refusal wrote anything');
    assert.equal(provenanceRowsFor(written.id).length, lineageAfterWrite, 'and no lineage row was added');
    assert.equal(brain.getKnowledge(written.id).metadata_json, metadataBefore, 'the occurrence metadata is untouched');
    assert.equal(brain.getKnowledge(written.id).source_memory_ids, sourceIdsBefore, 'so is source_memory_ids');
    assert.equal(metaOf(written.id).evidence.length, 1, 'the stored occurrence set is untouched');
    assert.equal(metaOf(written.id).evidence[0].source_id, `conversation-v2:${owned.stableKey}`,
      'and it is still the ORIGINAL (now stale) root');

    // (3) A SESSION scope never crosses roots: the same assertion written from the other session is a
    //     DIFFERENT note, because `_scopeEligible` still requires the exact session.
    const ownA = feedCtmIn({ sessionId: sessionA, repositoryId: repoId, epoch: `${c.label}-sa` },
      `${c.label}-sa`, `${c.body}\n\nA session-A occurrence.`);
    const ownB = feedCtmIn({ sessionId: sessionB, repositoryId: repoId, epoch: `${c.label}-sb` },
      `${c.label}-sb`, `${c.body}\n\nA session-B occurrence.`);
    const sessionNote = (key, sessionId, item, ctx) => commitAgentMemory({
      action: 'remember', note: c.noteFor({ key, scope: { kind: 'session', id: sessionId } }),
      evidence: [projectionRef(item, c.body)], context: ctx,
    });
    const noteA = sessionNote('session-scope-a', sessionA, ownA, ctxA);
    const noteB = sessionNote('session-scope-b', sessionB, ownB, ctxB);
    assert.equal(noteA.ok, true, `refused: ${JSON.stringify(noteA)}`);
    assert.equal(noteB.ok, true, `refused: ${JSON.stringify(noteB)}`);
    assert.notEqual(noteA.id, noteB.id, 'a session scope never shares another session\u2019s fact');
    // ... and the other session may not cite this session's root even as a repository fact.
    const crossed = sessionNote('session-scope-x', sessionB, ownA, ctxB);
    assert.equal(crossed.ok, false, `a session root crossed: ${JSON.stringify(crossed)}`);
    assert.equal(crossed.reason, 'evidence_session_mismatch');
  });

  test('a GLOBAL note is reused by another OWNED session that holds the global grant', () => {
    // The WHOLE assertion is this case's own — the older corpus already owns a different global
    // assertion — while still carrying the owner's explicit generalization phrase the reach guard needs.
    const phrase = `Use explicit review evidence for shared global assertions ${GLOBAL_PHRASES[0]}.`;
    const c = makeCase('cross-session-global', phrase);
    const globalScope = { kind: 'global', id: 'owner' };
    const sessionA = c.ctx.session_id;
    const sessionB = `${sessionA}-other`;
    const ctxA = { session_id: sessionA, repository_id: c.scope.id, allow_global: true };
    const ctxB = { session_id: sessionB, repository_id: c.scope.id, allow_global: true };
    const inA = feedCtmIn({ sessionId: sessionA, repositoryId: c.scope.id, epoch: `${c.label}-a` },
      `${c.label}-a`, `${phrase}\n\nA global occurrence in session A.`);
    const inB = feedCtmIn({ sessionId: sessionB, repositoryId: c.scope.id, epoch: `${c.label}-b` },
      `${c.label}-b`, `${phrase}\n\nA global occurrence in session B.`);
    const globalNote = (key) => c.noteFor({ key, scope: globalScope });

    const first = commitAgentMemory({
      action: 'remember', note: globalNote('global-a'), evidence: [projectionRef(inA, phrase)], context: ctxA,
    });
    assert.equal(first.ok, true, `refused: ${JSON.stringify(first)}`);
    assert.equal(brain.getKnowledge(first.id).subject, 'owner');

    const second = commitAgentMemory({
      action: 'remember', note: globalNote('global-b'), evidence: [projectionRef(inB, phrase)], context: ctxB,
    });
    assert.equal(second.ok, true, `a global fact was refused across sessions: ${JSON.stringify(second)}`);
    assert.equal(second.id, first.id, 'one global fact, one note');
    assert.equal(second.provenance_only, true);
    assert.equal(provenanceRowsFor(first.id).length, 2, 'both roots keep their lineage');
    // A session WITHOUT the grant still cannot reach it.
    const ungranted = commitAgentMemory({
      action: 'remember', note: globalNote('global-c'), evidence: [projectionRef(inB, phrase)],
      context: { session_id: sessionB, repository_id: c.scope.id },
    });
    assert.equal(ungranted.ok, false, `a global note was reached without the grant: ${JSON.stringify(ungranted)}`);
    assert.equal(ungranted.reason, 'scope_not_permitted');
    assert.equal(brain.getKnowledge(first.id).subject, 'owner', 'and its scope never changed');
  });
}

module.exports = { registerAgentMemoryAssertionContracts };
