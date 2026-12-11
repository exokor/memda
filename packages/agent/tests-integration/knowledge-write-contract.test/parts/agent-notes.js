'use strict';
const assert = require('node:assert/strict');
const { before, beforeEach, it } = require('node:test');
const brain = require('../../../brain.js');
const createAgentMemory = require('../../../brain/agent-memory');
const { hashSourceContent } = require('../../../brain/agent-memory-evidence');
const { commitAgentMemory, applyConversationFeedPage } = require('../../../loops/brain-custom-writes');
const { resolvePromptFamilyClosure } = require('../../../conversation/prompt-purge');
const { commitConversationProjectionV2 } = require('../../../memory/conversation-projection-v2');
const {
  invalidateProjectionArtifacts,
  isCtmOriginProjection,
  registerProjectionArtifact,
} = require('../../../memory/projection-artifacts');
// The fixtures: the REAL shared binder + origin-authority owner, and the real custody split
// the CTM page handoff runs. A projection row is owner evidence only when its STORED custody proves
// the owner for exactly its own key/root/text, so no fixture here hand-writes 'proved' JSON.
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { splitTrustedProjectionPage } = require('../../../memory/conversation-projection-custody');
// The owned helpers: the write door, and the assertion identity. Both are
// registered ONCE, over the SAME live fixture bundle (`registerAgentMemoryContracts`), so there is one
// runner and one brain lifecycle for all of it.
const { registerAgentMemoryContracts } = require('../../helpers/agent-memory-write-fidelity-contracts');

exports.register = (S) => {
  S.describe('agent memory notes', () => {
    let agentMemory;
    // ONE note per (verified scope, whole assertion), so two tests that write the SAME
    // paragraph must not share a scope — the second write would legitimately REUSE the first note (or
    // refuse against a competitor whose source an earlier test mutated) and then assert the wrong
    // thing. Every test therefore gets its OWN session AND its own verified repository, which makes
    // independence a property of the fixture rather than an accident of test order; one test's own
    // sequence (reuse, correction chain, forget/replay, deep history) keeps a single pair throughout.
    // The ids are read at CALL time (see the fixtures below), never snapshotted at registration.
    let sessionSeq = 0;
    let SESSION = 'session-A';
    let CTM_SESSION = 'ctm-session-only';
    let REPO = 'repo-A';
    beforeEach(() => {
      sessionSeq += 1;
      SESSION = `session-${sessionSeq}`;
      CTM_SESSION = `ctm-session-${sessionSeq}`;
      REPO = `repo-${sessionSeq}`;
    });
    const context = (over = {}) => ({ session_id: SESSION, repository_id: REPO, ...over });

    before(() => {
      agentMemory = createAgentMemory({
        getDb: () => brain.getDb(),
        insertKnowledge: (row) => brain.insertKnowledge(row),
        getKnowledge: (id) => brain.getKnowledge(id),
        updateKnowledgeStatus: (id, status) => brain.updateKnowledgeStatus(id, status),
        registerPromptArtifactProvenance: (input) => brain.registerPromptArtifactProvenance(input),
        detectRuleHostHygiene: (input) => brain.detectRuleHostHygiene(input),
      });
    });

    // Owner evidence: an explicitly owner-typed memory (the store's sender model treats a plain
    // inbound `message` row as ANOTHER participant, so that shape is not owner evidence).
    //
    // The owner type is the NON-CODING `user_message`. A legacy `coding_session_user_message`
    // row is refused as write evidence even when it claims the owner (its own type cannot prove who
    // composed it), so the direct owner fixtures below never use a coding type.
    //
    // ONE synthetic owner document. Its blank-line-separated PARAGRAPHS are the assertions the notes
    // below quote, so every note body is a complete contiguous paragraph of the source it cites — what
    // the write door requires. (Synthetic corpus: no real PII, no captured owner text.)
    const PARA = Object.freeze({
      tabs: 'Owner prefers tabs over spaces in this repository.',
      revised: 'Owner prefers tabs over spaces, updated after review.',
      third: 'Owner prefers tabs over spaces, a third revision.',
      different: 'Owner prefers tabs over spaces, a different body.',
      staging: 'The deployment stays scoped to staging.',
      runbook: 'The runbook lives at https://docs.example.com/guide.',
      quotable: 'A quotable statement about deployment.',
      fresh: 'A fresh statement for the same slot.',
      verified: 'Verified owner source for the unverified rows.',
      validation: 'Owner validation source.',
      deep: 'Deep history source.',
      correctReplay: 'Correct replay source.',
      chain: 'Chain replay source.',
      stale: 'Stale correction source.',
      rewrite: 'Rewrite attempt source.',
      forget: 'Forget lifecycle source.',
      readScope: 'Read scope source.',
      mirror: 'Prefer the local mirror.',
      correction: 'Correction source text.',
      rollback: 'Rollback source text.',
      list: 'List target source.',
      unmirrored: 'Unmirrored projection text.',
      restricted: 'Never access internal.example.com from this repository.',
    });
    const OWNER_TEXT = Object.values(PARA).join('\n\n');

    function humanMemory(content = OWNER_TEXT) {
      return brain.insertMemory({
        source: 'coding_session', memory_type: 'user_message',
        content, timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
    }

    // Another participant's inbound message — never owner evidence.
    function otherPersonMemory(content) {
      return brain.insertMemory({
        source: 'slack', memory_type: 'message', direction: 'inbound',
        participants: 'owner, user-b', content, timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
    }

    // A derived native note (claude-memory style feedback artifact) — never a verbatim owner turn.
    function derivedFeedbackMemory(content) {
      return brain.insertMemory({
        source: 'claude-memory', memory_type: 'user_feedback',
        content, timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
    }

    // An ordinary message row that is positively attributed to the owner in stored metadata.
    function ownerAttributedMessageMemory(content = OWNER_TEXT) {
      return brain.insertMemory({
        source: 'imessage', memory_type: 'message', direction: 'outbound',
        metadata: JSON.stringify({ sender: 'owner' }), content, timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
    }

    // A citation whose OWN quote is the note's whole assertion (the default paragraph), or another
    // literal paragraph of the owner document. A clipped quote is never an authorizing reference.
    function evidenceFor(memoryId, quote = PARA.tabs) {
      const row = brain.getMemory(memoryId);
      return [{ source_id: memoryId, revision: hashSourceContent(row.content), role: 'user', quote }];
    }

    function note(over = {}) {
      return {
        key: 'tabs-vs-spaces', type: 'preference', summary: 'Owner prefers tabs',
        body: PARA.tabs,
        // A null rationale/condition is VALID and is never invented: only what the owner's own
        // assertion literally contains may be stored.
        why: null, how_to_apply: null,
        scope: { kind: 'session', id: SESSION }, ...over,
      };
    }

    // ── Real projection custody (shared binder) ──────────────────────────────────────────────────
    // The stored `authority_json` of one projection row: produced by the REAL shared binder over a
    // well-formed journal row whose revision is computed by the real shared owner of that rule, so a
    // tampered or re-rooted document cannot survive the shared validator's recomputation. Nothing
    // here writes 'proved' JSON by hand.
    const CUSTODY_PROVIDER = 'provider-notes';
    const CUSTODY_SOURCE_ID = 'src-notes';
    const CUSTODY_FINGERPRINT = 'c'.repeat(64);
    const CUSTODY_POSITION = 100;
    const CUSTODY_ANSWER = 'acknowledged';

    function ownerCustody({
      sessionId, key, text, actor = 'owner', source = 'owner_ui', providerSessionId = CUSTODY_PROVIDER,
      repositoryId = null, memoryRepositoryId = null,
    }) {
      const entry = {
        origin_id: `origin-${sessionId}-${key}`,
        ctm_session_id: sessionId,
        provider_session_id: providerSessionId,
        process_generation: 1,
        actor,
        source,
        submission_id: null,
        text_sha256: sourceTextSha256(text),
        source_cursor: encodeSourceFence({
          v: 1, unit: 'byte', source_id: CUSTODY_SOURCE_ID,
          source_fingerprint: CUSTODY_FINGERPRINT, position: CUSTODY_POSITION,
        }),
        coverage_epoch: `epoch-${sessionId}`,
        // The journal row's OWN historical reach. It is part of the authority revision and of the
        // binding revision, so a proof cannot be re-pointed at another repository after the fact.
        source_repository_id: repositoryId,
        source_memory_repository_id: memoryRepositoryId,
        matched_stable_key: null,
      };
      entry.authority_revision = computeAuthorityRevision(entry);
      const promptEnd = CUSTODY_POSITION + text.length;
      const bound = bindPromptOrigins({
        items: [
          {
            stable_key: key, kind: 'user_prompt', text,
            source_position_start: CUSTODY_POSITION, source_position_end: promptEnd,
          },
          {
            stable_key: `${key}-answer`, kind: 'assistant_final', text: CUSTODY_ANSWER,
            source_position_start: promptEnd, source_position_end: promptEnd + CUSTODY_ANSWER.length,
          },
        ],
        origins: [entry],
        window_complete: true, window_start: 0, window_end: promptEnd + CUSTODY_ANSWER.length,
        position_unit: 'byte', source_id: CUSTODY_SOURCE_ID, source_fingerprint: CUSTODY_FINGERPRINT,
        ctm_session_id: sessionId, provider_session_id: providerSessionId,
      });
      if (bound.state !== 'ok') throw new Error(`the notes custody fixture window was refused: ${bound.reason}`);
      return bound.entries.get(key).authority_json;
    }

    // Write ONE projection row with real custody through the REAL store operation (the same split the
    // CTM page handoff runs). The row keeps NO origins entry, so the canonical provenance registrar
    // still owns it — only the subscriber's own page operations mark a row origin='ctm'.
    function commitOwnerProjection(item) {
      const split = splitTrustedProjectionPage([{ ...item, authority: item.authority }], { originSchema: 1 });
      assert.equal(split.ok, true, 'the fixture page splits');
      return commitConversationProjectionV2(brain.getDb(), split.candidates, {
        trustedProjectionBindings: split.bindings,
      });
    }

    const agentRows = () => brain.getDb()
      .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' ORDER BY rowid").all();

    it('remember writes a scoped note; an identical replay changes nothing', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note(), evidence, context: context() });
      assert.equal(first.ok, true);
      assert.equal(first.changed, true);
      assert.equal(first.revision, 1);
      assert.equal(first.status, 'active');

      const row = brain.getKnowledge(first.id);
      assert.equal(row.extraction_method, 'agent-memory');
      assert.equal(row.subject, SESSION);
      assert.equal(row.predicate, 'tabs-vs-spaces');
      assert.equal(row.object, 'Owner prefers tabs');
      const meta = JSON.parse(row.metadata_json).agent_memory;
      assert.equal(meta.scope_verified, true);
      assert.deepEqual(meta.scope, { kind: 'session', id: SESSION });
      assert.equal(meta.body, note().body);

      const replay = commitAgentMemory({ action: 'remember', note: note(), evidence, context: context() });
      assert.equal(replay.changed, false);
      assert.equal(replay.id, first.id);
      const after = brain.getKnowledge(first.id);
      assert.equal(after.times_confirmed, 1);
      assert.equal(after.confidence, 0.5);
      assert.equal(after.last_confirmed, row.last_confirmed);
      assert.equal(agentRows().filter((r) => r.predicate === 'tabs-vs-spaces').length, 1);
    });

    it('the same key in two repositories stays two separate notes', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const a = commitAgentMemory({
        action: 'remember', note: note({ key: 'two-repo-rule', scope: { kind: 'repository', id: REPO } }),
        evidence, context: context(),
      });
      const b = commitAgentMemory({
        action: 'remember', note: note({ key: 'two-repo-rule', scope: { kind: 'repository', id: 'repo-B' } }),
        evidence, context: context({ repository_id: 'repo-B' }),
      });
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.notEqual(a.id, b.id);
      assert.equal(brain.getKnowledge(a.id).subject, REPO);
      assert.equal(brain.getKnowledge(b.id).subject, 'repo-B');
    });

    it('role, revision and quote failures each refuse without writing', () => {
      const memoryId = humanMemory();
      const good = evidenceFor(memoryId);
      const before = agentRows().length;

      const badRole = commitAgentMemory({
        action: 'remember', note: note({ key: 'bad-role' }),
        evidence: [{ ...good[0], role: 'assistant' }], context: context(),
      });
      assert.equal(badRole.ok, false);
      assert.equal(badRole.reason, 'role_mismatch');

      const badRevision = commitAgentMemory({
        action: 'remember', note: note({ key: 'bad-revision' }),
        evidence: [{ ...good[0], revision: hashSourceContent('some other content') }], context: context(),
      });
      assert.equal(badRevision.reason, 'revision_mismatch');

      const badQuote = commitAgentMemory({
        action: 'remember', note: note({ key: 'bad-quote' }),
        evidence: [{ ...good[0], quote: 'text that is not in the source' }], context: context(),
      });
      assert.equal(badQuote.reason, 'quote_mismatch');

      const missingSource = commitAgentMemory({
        action: 'remember', note: note({ key: 'bad-source' }),
        evidence: [{ source_id: 'no-such-memory', revision: hashSourceContent('x'), role: 'user', quote: 'x' }],
        context: context(),
      });
      assert.equal(missingSource.reason, 'source_not_found');
      assert.equal(agentRows().length, before);
    });

    it('only owner-attributed sources are evidence: inbound-other-person and derived notes are refused', () => {
      const before = agentRows().length;

      const inbound = commitAgentMemory({
        action: 'remember', note: note({ key: 'inbound-claim' }),
        evidence: evidenceFor(otherPersonMemory('User B prefers the staging cluster.')),
        context: context(),
      });
      assert.equal(inbound.ok, false);
      assert.equal(inbound.reason, 'role_mismatch');

      const derived = commitAgentMemory({
        action: 'remember', note: note({ key: 'derived-claim' }),
        evidence: evidenceFor(derivedFeedbackMemory('The assistant thinks the owner likes dark mode.')),
        context: context(),
      });
      assert.equal(derived.ok, false);
      assert.equal(derived.reason, 'role_mismatch');
      assert.equal(agentRows().length, before, 'neither refusal wrote a note');

      // An ordinary outbound message counts only with POSITIVE stored owner attribution.
      const plainOutbound = brain.insertMemory({
        source: 'imessage', memory_type: 'message', direction: 'outbound',
        content: 'Tabs please.', timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
      const unattributed = commitAgentMemory({
        action: 'remember', note: note({ key: 'unattributed-outbound' }),
        evidence: evidenceFor(plainOutbound), context: context(),
      });
      assert.equal(unattributed.ok, false);
      assert.equal(unattributed.reason, 'role_mismatch');

      const attributed = commitAgentMemory({
        action: 'remember', note: note({ key: 'attributed-outbound' }),
        evidence: evidenceFor(ownerAttributedMessageMemory()),
        context: context(),
      });
      assert.equal(attributed.ok, true);
      assert.equal(agentRows().length, before + 1);
    });

    it('projection evidence is bound to the caller session and cannot cite another session', () => {
      brain.getDb().prepare('INSERT INTO conversation_sessions (id, title) VALUES (?, ?)').run('sess-other', 'other');
      brain.getDb().prepare('INSERT INTO conversation_turns (id, session_id, turn_seq, prompt, source_message_id) VALUES (?, ?, ?, ?, ?)')
        .run('turn-other', 'sess-other', 1, 'unrelated prompt', 'src-other');
      // The row carries REAL owner custody for exactly its own key/root/text: a projection without
      // stored proof is not owner evidence at all, so the security target below is the SESSION
      // binding, not a label.
      const otherText = `${PARA.staging}\n\nsubscriber text for other-key-1`;
      commitOwnerProjection({
        stableKey: 'other-key-1', sessionId: 'sess-other', turnId: 'turn-other', kind: 'user_prompt',
        text: otherText, provenance: 'human', provider: 'openai', model: null,
        createdAtMs: Date.parse('2026-05-01T10:00:00.000Z'), positionKey: '00000000000000000003',
        authority: ownerCustody({ sessionId: 'sess-other', key: 'other-key-1', text: otherText }),
      });
      const citation = [{
        source_id: 'conversation-v2:other-key-1',
        revision: hashSourceContent(otherText),
        role: 'user', quote: PARA.staging,
      }];
      const before = agentRows().length;

      // Knowing another session's stable key is not permission to cite it — not even for a
      // repository-scoped note.
      const crossSession = commitAgentMemory({
        action: 'remember',
        note: note({ key: 'cross-session-citation', body: PARA.staging, summary: 'scoped to staging', scope: { kind: 'repository', id: REPO } }),
        evidence: citation, context: context(),
      });
      assert.equal(crossSession.ok, false);
      assert.equal(crossSession.reason, 'evidence_session_mismatch');
      assert.equal(agentRows().length, before);

      // The same evidence is accepted by the session that owns it.
      const owned = commitAgentMemory({
        action: 'remember',
        note: note({ key: 'cross-session-citation', body: PARA.staging, summary: 'scoped to staging', scope: { kind: 'session', id: 'sess-other' } }),
        evidence: citation, context: { session_id: 'sess-other' },
      });
      assert.equal(owned.ok, true);
      assert.equal(agentRows().length, before + 1);
    });

    it('malformed metadata is skipped, never crashes, and is never read as a note', () => {
      brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, extraction_method, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'broken-note', 'work', SESSION, 'broken-key', 'broken summary', 0.5,
        '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'agent-memory', '{not json',
      );
      assert.deepEqual(agentMemory.readAgentMemory({ id: 'broken-note', context: context() }), { ok: true, found: false });
      const memoryId = humanMemory();
      const written = commitAgentMemory({
        action: 'remember', note: note({ key: 'broken-key' }), evidence: evidenceFor(memoryId),
        context: context(),
      });
      assert.equal(written.ok, true);
      assert.notEqual(written.id, 'broken-note');
    });

    it('metadata that is not a verified note object is never read, corrected or forgotten', () => {
      const insertRaw = (id, predicate, metadataJson) => brain.getDb().prepare(
        `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, extraction_method, metadata_json)
         VALUES (?, 'work', ?, ?, 'x', 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'agent-memory', ?)`,
      ).run(id, SESSION, predicate, metadataJson);
      insertRaw('unverified-note', 'unverified-key', JSON.stringify({
        agent_memory: {
          key: 'unverified-key', type: 'preference', summary: 's', body: 'b',
          scope: { kind: 'session', id: SESSION }, revision: 1,
        },
      }));
      insertRaw('array-note', 'array-key', JSON.stringify([
        { agent_memory: { key: 'array-key', scope: { kind: 'session', id: SESSION }, scope_verified: true, revision: 1 } },
      ]));
      insertRaw('scalar-note', 'scalar-key', JSON.stringify('agent_memory'));

      const evidence = evidenceFor(humanMemory());
      for (const id of ['unverified-note', 'array-note', 'scalar-note']) {
        assert.deepEqual(agentMemory.readAgentMemory({ id, context: context() }), { ok: true, found: false }, `${id} is not a note`);
        const forgotten = commitAgentMemory({ action: 'forget', id, expected_revision: 1, reason: 'nope', context: context() });
        assert.equal(forgotten.ok, false);
        assert.equal(forgotten.reason, 'not_found');
        const corrected = commitAgentMemory({
          action: 'correct', id, expected_revision: 1, note: note({ key: 'unverified-key', body: 'edited' }),
          evidence, context: context(),
        });
        assert.equal(corrected.reason, 'not_found');
      }
      // An unverified row does not count as history either: the key is written as a fresh revision 1.
      const writtenNow = commitAgentMemory({
        action: 'remember', note: note({ key: 'unverified-key' }), evidence, context: context(),
      });
      assert.equal(writtenNow.ok, true);
      assert.equal(JSON.parse(brain.getKnowledge(writtenNow.id).metadata_json).agent_memory.revision, 1);
    });

    it('a note is validated as declared types: no coercion, non-whitespace text, bounded reason', () => {
      const evidence = evidenceFor(humanMemory());
      const attempt = (over) => commitAgentMemory({ action: 'remember', note: note(over), evidence, context: context() });

      assert.equal(attempt({ summary: { toString: () => 'not a string' } }).reason, 'invalid_summary');
      assert.equal(attempt({ body: 42 }).reason, 'invalid_body');
      assert.equal(attempt({ key: 7 }).reason, 'invalid_key');
      assert.equal(attempt({ type: {} }).reason, 'invalid_type');
      assert.equal(attempt({ type: 'milestone' }).reason, 'invalid_type');
      assert.equal(attempt({ summary: '   ' }).reason, 'invalid_summary');
      assert.equal(attempt({ body: '\n\t' }).reason, 'invalid_body');
      assert.equal(attempt({ why: { note: 'object' } }).reason, 'invalid_why');
      assert.equal(attempt({ how_to_apply: ['array'] }).reason, 'invalid_how_to_apply');
      assert.equal(attempt({ scope: { kind: 'session', id: 5 } }).reason, 'invalid_scope');
      assert.equal(attempt({ key: 'long-summary', summary: 'x'.repeat(201) }).reason, 'invalid_summary');
      assert.equal(attempt({ key: 'long-body', body: 'x'.repeat(8001) }).reason, 'invalid_body');
      assert.equal(attempt({ key: 'long-why', why: 'x'.repeat(2001) }).reason, 'invalid_why');

      // Design kinds, the `kind` alias and the `fact` compatibility alias are accepted.
      const aliased = attempt({ key: 'aliased-kind', type: undefined, kind: 'project' });
      assert.equal(aliased.ok, true);
      assert.equal(JSON.parse(brain.getKnowledge(aliased.id).metadata_json).agent_memory.type, 'project');
      assert.equal(attempt({ key: 'reference-kind', type: 'reference' }).ok, true);
      assert.equal(attempt({ key: 'fact-alias', type: 'fact' }).ok, true);

      // The forget reason is bounded too, and an over-long one writes nothing.
      const target = attempt({ key: 'reason-bound' });
      assert.equal(target.ok, true);
      const longReason = commitAgentMemory({
        action: 'forget', id: target.id, expected_revision: 1, reason: 'r'.repeat(2001), context: context(),
      });
      assert.equal(longReason.ok, false);
      assert.equal(longReason.reason, 'invalid_reason');
      assert.equal(brain.getKnowledge(target.id).status, 'active');
    });

    it('a deep superseded/suppressed history cannot hide the active row or a suppression', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'deep-history' }), evidence, context: context() });

      const historyMeta = JSON.stringify({
        agent_memory: {
          version: 1, type: 'preference', kind: 'preference', key: 'deep-history',
          summary: 'Owner prefers tabs', body: 'Owner prefers tabs over spaces in this repository.',
          why: null, how_to_apply: null, scope: { kind: 'session', id: SESSION },
          evidence: [{ source_id: memoryId, revision: evidence[0].revision, role: 'user', quote: PARA.tabs }],
          revision: 2, policy_version: 1, scope_verified: true,
        },
      });
      const insertHistory = brain.getDb().prepare(
        `INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
         VALUES (?, 'preference', ?, 'deep-history', 'x', 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'superseded', 'agent-memory', ?)`,
      );
      brain.getDb().transaction(() => {
        for (let i = 0; i < 150; i++) insertHistory.run(`deep-${i}`, SESSION, historyMeta);
      }).immediate();

      // The active row is the OLDEST of 151 rows for this key: the replay still finds it.
      const replay = commitAgentMemory({ action: 'remember', note: note({ key: 'deep-history' }), evidence, context: context() });
      assert.equal(replay.ok, true);
      assert.equal(replay.changed, false);
      assert.equal(replay.id, first.id);

      // A changed body is still a refusal, not a silent second note.
      const rewrite = commitAgentMemory({
        action: 'remember', note: note({ key: 'deep-history', body: PARA.different }),
        evidence: evidenceFor(memoryId, PARA.different), context: context(),
      });
      assert.equal(rewrite.reason, 'revision_required');

      const forgotten = commitAgentMemory({
        action: 'forget', id: first.id, expected_revision: 1, reason: 'deep forget', context: context(),
      });
      assert.equal(forgotten.ok, true);
      brain.getDb().transaction(() => {
        for (let i = 0; i < 150; i++) insertHistory.run(`deep2-${i}`, SESSION, historyMeta);
      }).immediate();

      const resurrect = commitAgentMemory({ action: 'remember', note: note({ key: 'deep-history' }), evidence, context: context() });
      assert.equal(resurrect.ok, false);
      // The policy-3 row IS a supported exact equivalent, so its stored versioned identity
      // decides the refusal; the per-source reasons below still decide for rows without that identity.
      assert.equal(resurrect.reason, 'resurrection_not_supported');
      assert.equal(agentRows().filter((r) => r.predicate === 'deep-history' && r.status === 'active').length, 0);
    });

    it('a correct replay against the superseded id returns the successor without writing again', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'correct-replay' }), evidence, context: context() });
      const v2 = note({ key: 'correct-replay', body: PARA.revised });
      const v2Evidence = evidenceFor(memoryId, PARA.revised);
      const corrected = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1, note: v2, evidence: v2Evidence, context: context(),
      });
      assert.equal(corrected.ok, true);
      assert.equal(corrected.revision, 2);
      const before = agentRows().length;

      const replay = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1, note: v2, evidence: v2Evidence, context: context(),
      });
      assert.equal(replay.ok, true);
      assert.equal(replay.changed, false);
      assert.equal(replay.id, corrected.id);
      assert.equal(replay.revision, 2);
      assert.equal(agentRows().length, before, 'the replay wrote nothing');

      const conflict = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1,
        note: note({ key: 'correct-replay', body: PARA.third }),
        evidence: evidenceFor(memoryId, PARA.third), context: context(),
      });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.reason, 'stale_revision');
      assert.equal(agentRows().length, before);
      assert.equal(brain.getKnowledge(corrected.id).status, 'active');
    });

    it('the idempotent replay shortcut needs a LIVE successor: a later C successor or a forgotten successor is stale', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      // remember A -> correct B -> correct C, so A.superseded_by = B and B.superseded_by = C.
      const a = commitAgentMemory({ action: 'remember', note: note({ key: 'chain-key' }), evidence, context: context() });
      const bNote = note({ key: 'chain-key', body: PARA.revised });
      const bEvidence = evidenceFor(memoryId, PARA.revised);
      const b = commitAgentMemory({ action: 'correct', id: a.id, expected_revision: 1, note: bNote, evidence: bEvidence, context: context() });
      assert.equal(b.revision, 2);
      const cNote = note({ key: 'chain-key', body: PARA.third });
      const cEvidence = evidenceFor(memoryId, PARA.third);
      const c = commitAgentMemory({ action: 'correct', id: b.id, expected_revision: 2, note: cNote, evidence: cEvidence, context: context() });
      assert.equal(c.revision, 3);

      // The live revision C is still replayed idempotently.
      const liveReplay = commitAgentMemory({ action: 'correct', id: b.id, expected_revision: 2, note: cNote, evidence: cEvidence, context: context() });
      assert.equal(liveReplay.ok, true);
      assert.equal(liveReplay.changed, false);
      assert.equal(liveReplay.id, c.id);

      // Replaying the A->B correction now finds successor B SUPERSEDED, not active: stale, no write,
      // and B is never reported (or made) active again.
      const before = agentRows().length;
      const staleA = commitAgentMemory({ action: 'correct', id: a.id, expected_revision: 1, note: bNote, evidence: bEvidence, context: context() });
      assert.equal(staleA.ok, false);
      assert.equal(staleA.reason, 'stale_revision');
      assert.notEqual(staleA.status, 'active');
      assert.equal(agentRows().length, before, 'nothing was written');
      assert.equal(brain.getKnowledge(b.id).status, 'superseded');
      assert.equal(brain.getKnowledge(c.id).status, 'active');

      // forget C, then replay the B->C correction: the successor is retracted, so it is stale and
      // the note is never resurrected.
      const forgotten = commitAgentMemory({ action: 'forget', id: c.id, expected_revision: 3, reason: 'chain forget', context: context() });
      assert.equal(forgotten.ok, true);
      const staleC = commitAgentMemory({ action: 'correct', id: b.id, expected_revision: 2, note: cNote, evidence: cEvidence, context: context() });
      assert.equal(staleC.ok, false);
      assert.equal(staleC.reason, 'stale_revision');
      assert.notEqual(staleC.status, 'active');
      assert.equal(agentRows().length, before, 'the forget replay wrote nothing either');
      assert.equal(brain.getKnowledge(c.id).status, 'retracted');
      assert.equal(agentRows().filter((r) => r.predicate === 'chain-key' && r.status === 'active').length, 0);
    });

    it('a preference note whose prose names a restricted host is refused before any write', () => {
      // The store's own redaction detector decides; the note is never stored redacted and the detected
      // host is never echoed into the result.
      const prev = process.env.MEMDA_RULE_HOST_HYGIENE;
      process.env.MEMDA_RULE_HOST_HYGIENE = '1';
      try {
        const before = agentRows().length;
        const memoryId = humanMemory();
        const blocked = commitAgentMemory({
          action: 'remember',
          note: note({ key: 'avoid-internal-host', summary: 'Owner never accesses internal.example.com' }),
          evidence: evidenceFor(memoryId, 'internal.example.com'),
          context: context(),
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.changed, false);
        assert.equal(blocked.reason, 'restricted_rule_prose');
        assert.equal(agentRows().length, before, 'the refused note wrote nothing');
        assert.equal(JSON.stringify(blocked).includes('internal.example.com'), false, 'the host is not echoed back');
        // The verbatim text survives in its own source row; only the note is refused.
        assert.equal(brain.getMemory(memoryId).content.includes('internal.example.com'), true);

        // A restricted host named only in the verbatim quote trips the same gate.
        const quoteOnly = commitAgentMemory({
          action: 'remember',
          note: note({ key: 'quote-only-host', summary: 'Owner avoids a destination' }),
          evidence: evidenceFor(memoryId, 'Never access internal.example.com'),
          context: context(),
        });
        assert.equal(quoteOnly.reason, 'restricted_rule_prose');
        assert.equal(agentRows().length, before);
      } finally {
        if (prev === undefined) delete process.env.MEMDA_RULE_HOST_HYGIENE;
        else process.env.MEMDA_RULE_HOST_HYGIENE = prev;
      }
    });

    it('restricted rule prose is refused on correct too, leaving the prior revision active', () => {
      const prev = process.env.MEMDA_RULE_HOST_HYGIENE;
      process.env.MEMDA_RULE_HOST_HYGIENE = '1';
      try {
        const memoryId = humanMemory();
        const evidence = evidenceFor(memoryId);
        const first = commitAgentMemory({ action: 'remember', note: note({ key: 'mirror-policy' }), evidence, context: context() });
        const before = agentRows().length;
        const blocked = commitAgentMemory({
          action: 'correct', id: first.id, expected_revision: 1,
          note: note({ key: 'mirror-policy', body: 'Blocked: never access internal.example.com.' }),
          evidence, context: context(),
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.reason, 'restricted_rule_prose');
        assert.equal(agentRows().length, before, 'no successor was written');
        const prior = brain.getKnowledge(first.id);
        assert.equal(prior.status, 'active');
        assert.equal(prior.superseded_by, null);
      } finally {
        if (prev === undefined) delete process.env.MEMDA_RULE_HOST_HYGIENE;
        else process.env.MEMDA_RULE_HOST_HYGIENE = prev;
      }
    });

    it('an ordinary reference URL is not a restriction and is stored verbatim', () => {
      const memoryId = humanMemory();
      // The summary is a LITERAL subspan of the owner's own assertion (the write door refuses an
      // invented one), and the URL is stored verbatim because an ordinary reference is not a restriction.
      const summary = 'https://docs.example.com/guide';
      const written = commitAgentMemory({
        action: 'remember', note: note({ key: 'runbook-link', body: PARA.runbook, summary }),
        evidence: evidenceFor(memoryId, PARA.runbook), context: context(),
      });
      assert.equal(written.ok, true);
      const stored = brain.getKnowledge(written.id);
      assert.equal(stored.object, summary);
      assert.equal(JSON.parse(stored.metadata_json).agent_memory.summary, summary);
    });

    it('a body-only correction creates a successor and supersedes the prior row', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'correct-me' }), evidence, context: context() });
      const corrected = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1,
        note: note({ key: 'correct-me', body: PARA.revised }),
        evidence: evidenceFor(memoryId, PARA.revised), context: context(),
      });
      assert.equal(corrected.ok, true);
      assert.equal(corrected.changed, true);
      assert.equal(corrected.revision, 2);
      assert.notEqual(corrected.id, first.id);
      const prior = brain.getKnowledge(first.id);
      assert.equal(prior.status, 'superseded');
      assert.equal(prior.superseded_by, corrected.id);
      const successor = brain.getKnowledge(corrected.id);
      assert.equal(successor.status, 'active');
      assert.equal(JSON.parse(successor.metadata_json).agent_memory.body, PARA.revised);
    });

    it('a stale correction refuses and writes nothing', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'stale-key' }), evidence, context: context() });
      const before = agentRows().length;
      const stale = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 99,
        note: note({ key: 'stale-key', body: 'Should not be written.' }), evidence, context: context(),
      });
      assert.equal(stale.ok, false);
      assert.equal(stale.reason, 'stale_revision');
      assert.equal(agentRows().length, before);
      assert.equal(brain.getKnowledge(first.id).status, 'active');
    });

    it('a replayed remember on an existing key refuses rather than silently rewriting it', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'rewrite-key' }), evidence, context: context() });
      const rewrite = commitAgentMemory({
        action: 'remember', note: note({ key: 'rewrite-key', body: PARA.different }),
        evidence: evidenceFor(memoryId, PARA.different), context: context(),
      });
      assert.equal(rewrite.ok, false);
      assert.equal(rewrite.reason, 'revision_required');
      assert.equal(brain.getKnowledge(first.id).status, 'active');
    });

    it('forget retracts; a replay is idempotent and the note can never be resurrected', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const first = commitAgentMemory({ action: 'remember', note: note({ key: 'forget-key' }), evidence, context: context() });
      const forgotten = commitAgentMemory({
        action: 'forget', id: first.id, expected_revision: 1, reason: 'owner asked to forget', context: context(),
      });
      assert.equal(forgotten.ok, true);
      assert.equal(forgotten.changed, true);
      assert.equal(forgotten.status, 'retracted');
      const row = brain.getKnowledge(first.id);
      assert.equal(row.status, 'retracted');
      const suppression = JSON.parse(row.metadata_json).agent_memory.suppression;
      assert.equal(suppression.reason, 'owner asked to forget');
      assert.deepEqual(suppression.source_revisions, [{ source_id: memoryId, revision: evidence[0].revision }]);

      const replay = commitAgentMemory({
        action: 'forget', id: first.id, expected_revision: 1, reason: 'owner asked to forget', context: context(),
      });
      assert.equal(replay.ok, true);
      assert.equal(replay.changed, false);

      const resurrect = commitAgentMemory({ action: 'remember', note: note({ key: 'forget-key' }), evidence, context: context() });
      assert.equal(resurrect.ok, false);
      // This row carries the assertion identity, so the stored versioned identity gives the
      // (equally non-resurrecting) equivalent refusal; a legacy row without it keeps the old reason.
      assert.equal(resurrect.reason, 'resurrection_not_supported');
      assert.equal(agentRows().filter((r) => r.predicate === 'forget-key').length, 1);

      const correctRetracted = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1,
        note: note({ key: 'forget-key', body: 'resurrect?' }), evidence, context: context(),
      });
      assert.equal(correctRetracted.reason, 'resurrection_not_supported');
      assert.equal(brain.getKnowledge(first.id).status, 'retracted');
    });

    it('reads refuse a caller whose trusted scope does not match, and include retracted rows for the owner', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      const written = commitAgentMemory({
        action: 'remember', note: note({ key: 'read-scope', scope: { kind: 'repository', id: REPO } }),
        evidence, context: context(),
      });
      const crossRepo = agentMemory.readAgentMemory({ id: written.id, context: { session_id: 'session-X', repository_id: 'repo-Z' } });
      assert.equal(crossRepo.ok, false);
      assert.equal(crossRepo.reason, 'scope_not_permitted');
      const noContext = agentMemory.readAgentMemory({ id: written.id });
      assert.equal(noContext.reason, 'invalid_context');

      const owner = agentMemory.readAgentMemory({ id: written.id, context: context() });
      assert.equal(owner.found, true);
      assert.equal(owner.note.key, 'read-scope');
      assert.deepEqual(owner.evidence[0].source_id, memoryId);

      commitAgentMemory({ action: 'forget', id: written.id, expected_revision: 1, reason: 'done', context: context() });
      const explicit = agentMemory.readAgentMemory({ id: written.id, context: context() });
      assert.equal(explicit.found, true);
      assert.equal(explicit.status, 'retracted');
    });

    it('more than 40 unrelated rows cannot hide the matching source row', () => {
      const target = note({ key: 'list-target' });
      const inserted = commitAgentMemory({
        action: 'remember', note: target,
        evidence: evidenceFor(humanMemory()),
        context: context(),
      });
      brain.getDb().prepare('UPDATE knowledge SET extraction_method = ?, metadata_json = ? WHERE id = ?').run(
        'memory-file',
        JSON.stringify({ source_id: 'proj/the-note.md', source_project: 'proj' }),
        inserted.id,
      );
      const filler = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', ?, ?, 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'memory-file', ?)`);
      brain.getDb().transaction(() => {
        for (let i = 0; i < 60; i++) {
          filler.run(`filler-${i}`, `filler${i}`, 'x', JSON.stringify({ source_id: `proj/other-${i}.md`, source_project: 'proj' }));
        }
      }).immediate();

      const found = agentMemory.listAgentMemoryBySource({ source_id: 'proj/the-note.md', project: 'proj', limit: 40 });
      assert.equal(found.length, 1);
      assert.equal(found[0].id, inserted.id);
      assert.equal(found[0].metadata.source_id, 'proj/the-note.md');
      assert.equal(agentMemory.listAgentMemoryBySource({ source_id: 'proj/absent.md', project: 'proj' }).length, 0);
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: '' }), []);
    });

    it('a legacy project/file row is matched by the same source identity', () => {
      const legacy = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, extraction_method, metadata_json)
        VALUES ('legacy-note', 'preference', 'Owner', 'legacy-title', 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'memory-file', ?)`);
      legacy.run(JSON.stringify({ project: 'proj', file: '/home/u/.claude/projects/proj/memory/legacy-note.md' }));
      for (let i = 0; i < 45; i++) {
        brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, extraction_method, metadata_json)
          VALUES (?, 'preference', 'Owner', ?, 'x', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'memory-file', ?)`)
          .run(`modern-${i}`, `m${i}`, JSON.stringify({ source_id: `proj/modern-${i}.md`, source_project: 'proj' }));
      }
      const found = agentMemory.listAgentMemoryBySource({
        source_id: 'proj/legacy-note.md', project: 'proj', file: '/home/u/.claude/projects/proj/memory/legacy-note.md',
      });
      assert.equal(found.length, 1);
      assert.equal(found[0].id, 'legacy-note');
      // Without that exact file the legacy identity is a basename guess: nothing is matched.
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'proj/legacy-note.md', project: 'proj' }), []);
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'legacy-note.md', project: 'proj' }),
        [],
        'a bare basename never matches a legacy row',
      );
    });

    it('legacy source identity is exact: no LIKE wildcards and no cross-namespace merge', () => {
      const legacyRow = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', ?, 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, 'memory-file', ?)`);
      legacyRow.run('ns-p1-underscore', 't1', 'active', JSON.stringify({ project: 'p1', file: '/x/p1/a_b.md' }));
      legacyRow.run('ns-p1-plain', 't2', 'active', JSON.stringify({ project: 'p1', file: '/x/p1/axb.md' }));
      legacyRow.run('ns-p2-underscore', 't3', 'active', JSON.stringify({ project: 'p2', file: '/x/p2/a_b.md' }));
      legacyRow.run('ns-p1-retracted', 't4', 'retracted', JSON.stringify({ project: 'p1', file: '/x/p1/gone.md' }));

      // `_` is data, not a LIKE single-character wildcard.
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'p1/a_b.md', project: 'p1', file: '/x/p1/a_b.md' }).map((r) => r.id),
        ['ns-p1-underscore'],
      );
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'p1/%', project: 'p1', file: '/x/p1/%' }), []);
      // The same basename under another project is a different row, not the same note.
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'p2/a_b.md', project: 'p2', file: '/x/p2/a_b.md' }).map((r) => r.id),
        ['ns-p2-underscore'],
      );
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'a_b.md', project: 'p1' }), []);
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'p1/a_b.md', project: 'p1' }), []);
      // Status is a filter applied in SQL, before the limit.
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'p1/gone.md', project: 'p1', file: '/x/p1/gone.md' }), []);
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'p1/gone.md', project: 'p1', file: '/x/p1/gone.md', status: 'all' }).map((r) => r.id),
        ['ns-p1-retracted'],
      );
    });

    it('an omitted project matches only rows without one, and status is explicit', () => {
      const row = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', ?, 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, 'memory-file', ?)`);
      row.run('np-none', 'n1', 'active', JSON.stringify({ source_id: 'solo/note.md' }));
      row.run('np-project', 'n2', 'active', JSON.stringify({ source_id: 'solo/note.md', source_project: 'somewhere' }));
      row.run('np-retracted', 'n3', 'retracted', JSON.stringify({ source_id: 'solo/note.md' }));

      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md' }).map((r) => r.id), ['np-none']);
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md', project: null }).map((r) => r.id),
        ['np-none'],
        'project:null is not a wildcard',
      );
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md', project: 'somewhere' }).map((r) => r.id),
        ['np-project'],
      );
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md', status: 'retracted' }).map((r) => r.id), ['np-retracted']);
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md', status: 'all' }).map((r) => r.id).sort(),
        ['np-none', 'np-retracted'],
      );
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'solo/note.md', status: 'nonsense' }), []);
    });

    it('the source namespace separates two rows that share a project and source id', () => {
      const insert = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', ?, 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`);
      insert.run('src-claude', 'claude-title', JSON.stringify({ source_id: 'proj/note.md', source_project: 'proj', source: 'claude-memory' }));
      insert.run('src-codex', 'codex-title', JSON.stringify({ source_id: 'proj/note.md', source_project: 'proj', source: 'codex-memory' }));

      const bySource = (source) => agentMemory.listAgentMemoryBySource({ source_id: 'proj/note.md', project: 'proj', source }).map((r) => r.id);
      assert.deepEqual(bySource('claude-memory'), ['src-claude']);
      assert.deepEqual(bySource('codex-memory'), ['src-codex']);
      // An omitted namespace is the historical lookup: both rows.
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'proj/note.md', project: 'proj' }).map((r) => r.id).sort(),
        ['src-claude', 'src-codex'],
      );
      // An unknown namespace — or a non-string — matches nothing at all.
      assert.deepEqual(bySource('gemini-memory'), []);
      assert.deepEqual(bySource(42), []);
    });

    it('a row that stored no namespace is Claude memory and is never matched as Codex', () => {
      brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES ('src-legacy', 'preference', 'Owner', 'legacy-title', 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`)
        .run(JSON.stringify({ source_id: 'legacy/note.md', source_project: 'legacy' }));
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'legacy/note.md', project: 'legacy', source: 'claude-memory' }).map((r) => r.id),
        ['src-legacy'],
      );
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'legacy/note.md', project: 'legacy', source: 'codex-memory' }), []);
    });

    it('the namespace predicate is applied in SQL before the LIMIT in both queries', () => {
      const insert = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', ?, 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`);
      brain.getDb().transaction(() => {
        for (let i = 0; i < 60; i++) {
          insert.run(`mix-${i}`, `mix${i}`, JSON.stringify({ source_id: 'mixed/note.md', source_project: 'mixed', source: i % 2 ? 'codex-memory' : 'claude-memory' }));
        }
      }).immediate();
      // Written last, so a rowid-ordered page without the predicate would return it first.
      insert.run('mix-claude-last', 'last', JSON.stringify({ source_id: 'mixed/note.md', source_project: 'mixed', source: 'claude-memory' }));

      const page = agentMemory.listAgentMemoryBySource({ source_id: 'mixed/note.md', project: 'mixed', source: 'codex-memory', limit: 5 });
      assert.equal(page.length, 5);
      assert.ok(page.every((r) => r.metadata.source === 'codex-memory'));

      // The legacy (project + file) query carries the same predicate.
      brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES ('legacy-codex', 'preference', 'Owner', 'legacy-file-title', 'y', 0.7, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`)
        .run(JSON.stringify({ project: 'lp', file: '/x/lp/a.md', source: 'codex-memory' }));
      assert.deepEqual(agentMemory.listAgentMemoryBySource({ source_id: 'lp/a.md', project: 'lp', file: '/x/lp/a.md', source: 'claude-memory' }), []);
      assert.deepEqual(
        agentMemory.listAgentMemoryBySource({ source_id: 'lp/a.md', project: 'lp', file: '/x/lp/a.md', source: 'codex-memory' }).map((r) => r.id),
        ['legacy-codex'],
      );
    });

    it('projection evidence registers provenance at the real origin turn and the purge preview follows it', () => {
      brain.getDb().prepare('INSERT INTO conversation_sessions (id, title) VALUES (?, ?)').run('sess-proj', 'proj');
      brain.getDb().prepare('INSERT INTO conversation_turns (id, session_id, turn_seq, prompt, source_message_id) VALUES (?, ?, ?, ?, ?)')
        .run('turn-proj', 'sess-proj', 1, 'please remember this', 'src-proj');
      // REAL owner custody for exactly this row's key/root/text, written through the real store
      // operation; the quote is the note's whole assertion, so the write door can authorize it.
      const projText = `${PARA.staging}\n\nsubscriber text for proj-key-1`;
      commitOwnerProjection({
        stableKey: 'proj-key-1', sessionId: 'sess-proj', turnId: 'turn-proj', kind: 'user_prompt',
        text: projText, provenance: 'human', provider: 'openai', model: null,
        createdAtMs: Date.parse('2026-05-01T10:00:00.000Z'), positionKey: '00000000000000000001',
        authority: ownerCustody({ sessionId: 'sess-proj', key: 'proj-key-1', text: projText }),
      });
      const written = commitAgentMemory({
        action: 'remember',
        note: note({ key: 'proj-note', body: PARA.staging, summary: 'scoped to staging', scope: { kind: 'session', id: 'sess-proj' } }),
        evidence: [{
          source_id: 'conversation-v2:proj-key-1',
          revision: hashSourceContent(projText),
          role: 'user', quote: PARA.staging,
        }],
        context: { session_id: 'sess-proj' },
      });
      assert.equal(written.ok, true);
      const provenance = brain.getDb().prepare(
        "SELECT * FROM conversation_artifact_provenance WHERE artifact_store='knowledge' AND artifact_id=?",
      ).get(written.id);
      assert.equal(provenance.session_id, 'sess-proj');
      assert.equal(provenance.origin_turn_id, 'turn-proj');
      assert.equal(Number(provenance.content_generation), 1);

      const closure = resolvePromptFamilyClosure(brain.getDb(), { sessionId: 'sess-proj', sourceMessageId: 'src-proj' });
      assert.equal(closure.turns.includes('turn-proj'), true);
      assert.equal(closure.artifacts.some((a) => a.store === 'knowledge' && a.id === written.id), true);
    });

    it('a provenance failure rolls the whole write back, including a supersession', () => {
      const memoryId = humanMemory();
      const evidence = evidenceFor(memoryId);
      // The note lives in the unmirrored session, so the projection evidence below is bound to the
      // caller and the refusal comes from provenance registration, not from session binding.
      const ghostContext = { session_id: 'ghost-session', repository_id: REPO };
      const ghostScope = { kind: 'session', id: 'ghost-session' };
      const first = commitAgentMemory({
        action: 'remember', note: note({ key: 'rollback-key', scope: ghostScope }), evidence, context: ghostContext,
      });
      assert.equal(first.ok, true);
      // A projection row whose session is not mirrored: evidence resolves (its custody really proves
      // the owner), provenance registration does not.
      const ghostText = `${PARA.unmirrored}\n\nsubscriber text for ghost-key-1`;
      commitOwnerProjection({
        stableKey: 'ghost-key-1', sessionId: 'ghost-session', turnId: 'ghost-turn', kind: 'user_prompt',
        text: ghostText, provenance: 'human', provider: 'openai', model: null,
        createdAtMs: Date.parse('2026-05-01T11:00:00.000Z'), positionKey: '00000000000000000002',
        authority: ownerCustody({ sessionId: 'ghost-session', key: 'ghost-key-1', text: ghostText }),
      });
      const failed = commitAgentMemory({
        action: 'correct', id: first.id, expected_revision: 1,
        note: note({ key: 'rollback-key', scope: ghostScope, body: PARA.unmirrored, summary: 'Unmirrored projection' }),
        evidence: [{
          source_id: 'conversation-v2:ghost-key-1',
          revision: hashSourceContent(ghostText),
          role: 'user', quote: PARA.unmirrored,
        }],
        context: ghostContext,
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, 'provenance_failed');
      const prior = brain.getKnowledge(first.id);
      assert.equal(prior.status, 'active');
      assert.equal(prior.superseded_by, null);
      assert.equal(agentRows().filter((r) => r.predicate === 'rollback-key').length, 1);
    });

    // ── CTM projection provenance ────────────────────────────────────────────────────────────────
    // Every case below drives the REAL subscriber writer (applyConversationFeedPage /
    // applyConversationSnapshotPage / finishConversationBootstrap), which marks the row origin='ctm'
    // and creates NO canonical Chat session/turn. No fixture here fabricates one: the seeded canonical
    // shape is exactly what the production incident proved wrong.
    const ctmContext = () => ({ session_id: CTM_SESSION, repository_id: REPO });
    let feedPosition = 0;
    let feedEvent = 0;

    const chatRowsFor = (sessionId) => ({
      sessions: brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_sessions WHERE id = ?').get(sessionId).n,
      turns: brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_turns WHERE session_id = ?').get(sessionId).n,
    });

    // One page item whose text carries the owner's own assertion as its FIRST complete paragraph, so a
    // note body of PARA.tabs is a genuine paragraph of the row it cites. The `authority` string is the
    // REAL shared-binder proof for exactly this key/root/text and is read only when the page is handed
    // to the real owner operation with `originSchema: 1`.
    function feedText(key) {
      return `${PARA.tabs}\n\nsubscriber text for ${key}`;
    }

    function feedItem(key, over = {}) {
      feedPosition += 1;
      const text = over.text === undefined ? feedText(key) : over.text;
      return {
        stableKey: key, sessionId: CTM_SESSION, turnId: `ctm-turn-${key}`, kind: 'user_prompt',
        text, provenance: 'human', provider: 'claude', model: null,
        createdAtMs: Date.parse('2026-05-02T10:00:00.000Z'),
        positionKey: String(feedPosition).padStart(8, '0'),
        authority: ownerCustody({ sessionId: CTM_SESSION, key, text }),
        ...over,
      };
    }

    // The REAL page owner operation. `originSchema` is the page's own literal-integer-1 flag: it is
    // what makes the store read the page's custody strings at all.
    function feedPage(items, state = { epoch: 'epoch-feed' }) {
      feedEvent += 1;
      return applyConversationFeedPage({
        originSchema: 1,
        events: items.map((item, index) => ({
          event_id: feedEvent + index, change_kind: 'new', stable_key: item.stableKey,
          session_id: item.sessionId, visible: 1, item,
        })),
        state,
      });
    }

    function feedDelete(item) {
      feedEvent += 1;
      return applyConversationFeedPage({
        originSchema: 1,
        events: [{
          event_id: feedEvent, change_kind: 'deleted', stable_key: item.stableKey,
          session_id: item.sessionId, visible: 0, item: null,
        }],
        state: { epoch: 'epoch-feed' },
      });
    }

    const projectionEvidence = (item, over = {}) => ([{
      source_id: `conversation-v2:${item.stableKey}`,
      revision: hashSourceContent(item.text), role: 'user', quote: PARA.tabs, ...over,
    }]);

    const provenanceRows = (artifactId) => brain.getDb().prepare(
      "SELECT * FROM conversation_artifact_provenance WHERE artifact_store='knowledge' AND artifact_id = ?",
    ).all(artifactId);

    const writeSubscriberNote = (item, key) => commitAgentMemory({
      action: 'remember',
      note: note({ key, scope: { kind: 'session', id: CTM_SESSION } }),
      evidence: projectionEvidence(item), context: ctmContext(),
    });

    it('a subscriber-only CTM projection backs a remember with zero canonical Chat rows', () => {
      const item = feedItem('sub-only-1');
      feedPage([item]);
      assert.equal(isCtmOriginProjection(brain.getDb(), `conversation-v2:${item.stableKey}`), true);
      assert.deepEqual(chatRowsFor(CTM_SESSION), { sessions: 0, turns: 0 }, 'the subscriber invents no Chat rows');

      const written = writeSubscriberNote(item, 'subscriber-rule');
      assert.equal(written.ok, true, `refused: ${JSON.stringify(written)}`);
      assert.equal(written.changed, true);
      assert.equal(written.status, 'active');

      const [provenance] = provenanceRows(written.id);
      assert.equal(provenance.artifact_type, 'agent-memory-projection');
      assert.equal(provenance.source_message_id, `conversation-v2:${item.stableKey}`);
      assert.equal(provenance.session_id, CTM_SESSION);
      assert.equal(provenance.origin_turn_id, item.turnId);
      assert.equal(Number(provenance.content_generation), 1);
      assert.deepEqual(chatRowsFor(CTM_SESSION), { sessions: 0, turns: 0 }, 'and none after the write either');
    });

    it('an unmarked/other-origin projection and a vanished source refuse without writing', () => {
      const before = agentRows().length;

      // A projection row the subscriber never marked but which DOES carry real owner custody: the
      // canonical registrar still owns it, and with no canonical Chat row it refuses. (A caller cannot
      // self-declare CTM origin — nor does a custody string decide which registrar runs.)
      const unmarkedText = `${PARA.tabs}\n\nunmarked projection text`;
      commitOwnerProjection({
        stableKey: 'unmarked-only', sessionId: CTM_SESSION, turnId: 'ctm-turn-unmarked-only',
        kind: 'user_prompt', text: unmarkedText, provenance: 'human',
        provider: 'claude', model: null, createdAtMs: Date.parse('2026-05-02T10:00:00.000Z'),
        positionKey: '00009001',
        authority: ownerCustody({ sessionId: CTM_SESSION, key: 'unmarked-only', text: unmarkedText }),
      });
      const unmarked = commitAgentMemory({
        action: 'remember', note: note({ key: 'unmarked-rule', scope: { kind: 'session', id: CTM_SESSION } }),
        evidence: [{ source_id: 'conversation-v2:unmarked-only', revision: hashSourceContent(unmarkedText), role: 'user', quote: PARA.tabs }],
        context: ctmContext(),
      });
      assert.equal(unmarked.ok, false);
      assert.equal(unmarked.reason, 'provenance_failed');

      // A row the store owns itself is 'memda' — never CTM origin, never this registrar.
      brain.getDb().prepare("INSERT INTO conversation_projection_origins_v2(stable_key, origin) VALUES ('unmarked-only', 'memda')").run();
      assert.equal(isCtmOriginProjection(brain.getDb(), 'conversation-v2:unmarked-only'), false);
      assert.equal(commitAgentMemory({
        action: 'remember', note: note({ key: 'memda-rule', scope: { kind: 'session', id: CTM_SESSION } }),
        evidence: [{ source_id: 'conversation-v2:unmarked-only', revision: hashSourceContent(unmarkedText), role: 'user', quote: PARA.tabs }],
        context: ctmContext(),
      }).reason, 'provenance_failed');

      // Physical erasure of the source: the evidence resolver refuses before any write.
      const item = feedItem('sub-vanish-1');
      feedPage([item]);
      feedDelete(item);
      assert.equal(commitAgentMemory({
        action: 'remember', note: note({ key: 'vanished-rule', scope: { kind: 'session', id: CTM_SESSION } }),
        evidence: projectionEvidence(item), context: ctmContext(),
      }).reason, 'source_not_found');

      assert.equal(agentRows().length, before, 'no refusal wrote a note');
    });

    it('the registrar itself rejects a wrong session, turn, revision, kind or origin', () => {
      const item = feedItem('sub-strict-1');
      feedPage([item]);
      const db = brain.getDb();
      assert.equal(registerProjectionArtifact(db, {
        artifactId: 'strict-ok', sourceId: `conversation-v2:${item.stableKey}`,
        sessionId: CTM_SESSION, turnId: item.turnId, revision: hashSourceContent(item.text),
      }).sourceMessageId, `conversation-v2:${item.stableKey}`);

      const attempt = (over) => {
        let error = null;
        try {
          registerProjectionArtifact(db, {
            artifactId: 'strict-bad', sourceId: `conversation-v2:${item.stableKey}`,
            sessionId: CTM_SESSION, turnId: item.turnId, revision: hashSourceContent(item.text), ...over,
          });
        } catch (caught) { error = caught; }
        assert.ok(error, `expected a refusal for ${JSON.stringify(over)}`);
        assert.equal(error.code, 'prompt_provenance_required');
      };
      attempt({ sessionId: 'other-session' });
      attempt({ turnId: 'other-turn' });
      attempt({ revision: hashSourceContent('different text') });
      attempt({ artifactId: '' });
      attempt({ sourceId: 'memories:not-a-projection' });
      // A non-user_prompt row is never CTM evidence, whatever else matches.
      const assistant = feedItem('sub-strict-2', { kind: 'assistant_final', text: 'assistant answer', provenance: '' });
      feedPage([assistant]);
      attempt({
        sourceId: `conversation-v2:${assistant.stableKey}`,
        sessionId: CTM_SESSION, turnId: assistant.turnId, revision: hashSourceContent(assistant.text),
      });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE artifact_id='strict-bad'").get().n, 0);
    });

    it('a correction, a delete and a null event drop the note, its lineage and its vectors', () => {
      const db = brain.getDb();

      // (a) a corrected source: the whole note goes with the text it quoted.
      const corrected = feedItem('sub-inv-correct');
      feedPage([corrected]);
      const noteA = writeSubscriberNote(corrected, 'inv-correct');
      assert.equal(noteA.ok, true);
      // `embedding_map` is the legacy store table and is deliberately NOT in the migrated schema
      // (every production reader guards it with _tableExists), so the fixture creates it explicitly —
      // the same DDL tests-integration/knowledge-search.test.js uses.
      db.exec("CREATE TABLE IF NOT EXISTS embedding_map (rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT, UNIQUE(entity_id, model))");
      db.prepare("INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, 'knowledge', 'test-model', datetime('now'))").run(noteA.id);
      db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, superseded_by, extraction_method)
        VALUES ('inv-successor', 'preference', ?, 'inv-correct', 'x', 0.5, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z', 'superseded', ?, 'agent-memory')`)
        .run(CTM_SESSION, noteA.id);
      feedPage([{ ...corrected, text: 'corrected subscriber text' }]);
      assert.equal(brain.getKnowledge(noteA.id), null, 'the composite note row is gone');
      assert.equal(provenanceRows(noteA.id).length, 0, 'its lineage rows are gone');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM embedding_map WHERE entity_id = ?').get(noteA.id).n, 0, 'its vector refs are gone');
      assert.equal(db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get('inv-successor').superseded_by, null, 'incoming pointers are cleared');

      // (b) a null feed event: the source row goes and the note cannot outlive it.
      const deleted = feedItem('sub-inv-null');
      feedPage([deleted]);
      const noteB = writeSubscriberNote(deleted, 'inv-null');
      assert.equal(noteB.ok, true);
      feedDelete(deleted);
      assert.equal(brain.getKnowledge(noteB.id), null);
      assert.equal(provenanceRows(noteB.id).length, 0);
      // Physical erasure: an explicit read can no longer return the deleted note body.
      assert.deepEqual(
        agentMemory.readAgentMemory({ id: noteB.id, context: ctmContext() }),
        { ok: true, found: false },
      );

      // (c) placement-only and provider/time-only updates preserve the note.
      const kept = feedItem('sub-inv-kept');
      feedPage([kept]);
      const noteC = writeSubscriberNote(kept, 'inv-kept');
      assert.equal(noteC.ok, true);
      feedPage([{ ...kept, positionKey: '00009999' }]);
      feedPage([{ ...kept, provider: 'anthropic', model: 'other-model', createdAtMs: kept.createdAtMs + 5 }]);
      assert.ok(brain.getKnowledge(noteC.id), 'a placement/provider-only update keeps the note');
      assert.equal(provenanceRows(noteC.id).length, 1);
    });

    // The bootstrap-prune no-loss case drove this file past the file-size cap, so it lives in its
    // own part and is registered here with the fixtures it drives -- same describe, same runner, same
    // brain clone (the sibling parts are wired the same way from init/02.js).
    require('./agent-notes-prune-keep').register(S, {
      feedItem, writeSubscriberNote, provenanceRows, ctmSession: () => CTM_SESSION,
    });

    it('a two-source note is invalidated whole, and an enclosing rollback keeps source, note and lineage together', () => {
      const db = brain.getDb();
      const compositeSource = feedItem('sub-composite-1');
      feedPage([compositeSource]);
      const memoryId = humanMemory('A second, independent owner source.');
      const composite = commitAgentMemory({
        action: 'remember', note: note({ key: 'composite-rule', scope: { kind: 'session', id: CTM_SESSION } }),
        // The memory row's OWN text is the second source: its citation must quote THAT text, not the
        // default paragraph. The projection reference is the one that authorizes the whole body.
        evidence: [...projectionEvidence(compositeSource), ...evidenceFor(memoryId, 'A second, independent owner source.')],
        context: ctmContext(),
      });
      assert.equal(composite.ok, true);
      assert.equal(provenanceRows(composite.id).length, 1);
      // The cited projection changes: the WHOLE readable note goes, and no partial body is retained.
      assert.deepEqual(
        invalidateProjectionArtifacts(db, [compositeSource.stableKey]).knowledgeIds,
        [composite.id],
      );
      assert.equal(brain.getKnowledge(composite.id), null);
      assert.equal(provenanceRows(composite.id).length, 0);
      assert.ok(brain.getMemory(memoryId), 'the untouched non-projection source is unchanged');

      // An enclosing transaction that fails after a source correction rolls the invalidation back too.
      const item = feedItem('sub-rollback-1');
      feedPage([item]);
      const noteE = writeSubscriberNote(item, 'rollback-projection');
      assert.equal(noteE.ok, true);
      const run = db.transaction(() => {
        feedPage([{ ...item, text: 'rolled back subscriber text' }]);
        throw new Error('injected enclosing failure');
      });
      assert.throws(() => run.immediate(), /injected enclosing failure/);
      assert.equal(
        db.prepare('SELECT text FROM conversation_projection_v2 WHERE stable_key=?').get(item.stableKey).text,
        item.text, 'the source edit rolled back',
      );
      assert.ok(brain.getKnowledge(noteE.id), 'so did the invalidation');
      assert.equal(provenanceRows(noteE.id).length, 1);
      assert.equal(agentMemory.readAgentMemory({ id: noteE.id, context: ctmContext() }).note.key, 'rollback-projection');
    });

    // The content-addressed store (packages/agent/embeddings/vector-store.js) keys a vector by
    // (model_key, sha256(text)) and points at it with embedding_refs rows. Deleting a note must drop
    // ONLY that entity's refs: the key and its vector are shared, content-addressed values, and the
    // local GC (gcUnreferenced) is the only owner allowed to collect an unreferenced key.
    const CAS_MODEL = 'test-cas-model';
    const CAS_HASH = Buffer.from('a1'.repeat(32), 'hex');
    const casRefCount = (entityId) => brain.getDb().prepare(
      'SELECT COUNT(*) AS n FROM embedding_refs WHERE entity_type = ? AND entity_id = ? AND model_key = ?',
    ).get('knowledge', String(entityId), CAS_MODEL).n;
    const casKeyCount = () => brain.getDb().prepare(
      'SELECT COUNT(*) AS n FROM embedding_keys WHERE model_key = ? AND text_hash = ?',
    ).get(CAS_MODEL, CAS_HASH).n;
    function seedCasRefs(...entityIds) {
      const db = brain.getDb();
      if (casKeyCount() === 0) {
        db.prepare("INSERT INTO embedding_keys (model_key, text_hash, origin_instance_id, created_at) VALUES (?, ?, 'test-origin', '2026-05-02T00:00:00Z')")
          .run(CAS_MODEL, CAS_HASH);
      }
      const insert = db.prepare('INSERT OR REPLACE INTO embedding_refs (entity_type, entity_id, model_key, text_hash) VALUES (?, ?, ?, ?)');
      for (const entityId of entityIds) insert.run('knowledge', String(entityId), CAS_MODEL, CAS_HASH);
    }

    it('invalidation drops only the target entity CAS refs, keeps the shared key and other refs, and a rollback restores them', () => {
      const db = brain.getDb();
      const casItem = feedItem('sub-cas-1');
      feedPage([casItem]);
      const casNote = writeSubscriberNote(casItem, 'cas-rule');
      assert.equal(casNote.ok, true);
      // One shared key, two refs: the invalidated note and an unrelated entity that cites the very
      // same content hash (the normal case in a content-addressed store).
      seedCasRefs(casNote.id, 'unrelated-note');
      assert.equal(casRefCount(casNote.id), 1);
      assert.equal(casRefCount('unrelated-note'), 1);
      assert.equal(casKeyCount(), 1);

      feedPage([{ ...casItem, text: 'corrected cas subscriber text' }]);

      assert.equal(brain.getKnowledge(casNote.id), null, 'the note row is gone');
      assert.equal(casRefCount(casNote.id), 0, 'its content-addressed ref is gone');
      assert.equal(casRefCount('unrelated-note'), 1, 'another entity citing the same hash is untouched');
      assert.equal(casKeyCount(), 1, 'the shared content-addressed key and its vector survive (GC owns collection)');

      // A failing enclosing transaction rolls the ref deletion back with everything else.
      const rollbackItem = feedItem('sub-cas-2');
      feedPage([rollbackItem]);
      const rollbackNote = writeSubscriberNote(rollbackItem, 'cas-rollback-rule');
      assert.equal(rollbackNote.ok, true);
      seedCasRefs(rollbackNote.id, 'unrelated-note');
      const run = db.transaction(() => {
        feedPage([{ ...rollbackItem, text: 'rolled back cas subscriber text' }]);
        throw new Error('injected cas failure');
      });
      assert.throws(() => run.immediate(), /injected cas failure/);
      assert.equal(casRefCount(rollbackNote.id), 1, 'the rolled-back invalidation leaves the target ref in place');
      assert.equal(casRefCount('unrelated-note'), 1);
      assert.equal(casKeyCount(), 1);
      assert.ok(brain.getKnowledge(rollbackNote.id), 'and the note itself');
    });

    it('a stable key is opaque — its own literal conversation-v2: prefix is preserved, never trimmed or stripped', () => {
      const db = brain.getDb();
      // A legitimate projection stable key that itself begins with the source-id prefix. The source
      // id the registrar records for it is therefore 'conversation-v2:conversation-v2:literal-key'.
      const literalKey = `${'conversation-v2'}:literal-key`;
      const item = feedItem(literalKey);
      feedPage([item]);
      const sourceId = `conversation-v2:${literalKey}`;
      assert.equal(isCtmOriginProjection(db, sourceId), true);

      const note = writeSubscriberNote(item, 'literal-key-rule');
      assert.equal(note.ok, true, `refused: ${JSON.stringify(note)}`);
      assert.equal(provenanceRows(note.id)[0].source_message_id, sourceId);

      // The key is passed through verbatim: a whitespace-padded variant is a different key and
      // invalidates nothing (it must not be trimmed into the real one).
      assert.deepEqual(invalidateProjectionArtifacts(db, [` ${literalKey} `]).knowledgeIds, []);
      assert.ok(brain.getKnowledge(note.id), 'the note survives a key it was never registered under');

      // The exact opaque key resolves to the prefixed source id the registrar stored.
      assert.deepEqual(invalidateProjectionArtifacts(db, [literalKey]).knowledgeIds, [note.id]);
      assert.equal(brain.getKnowledge(note.id), null);
      assert.equal(provenanceRows(note.id).length, 0);
    });

    // Cleanup is batched at 250 ids. This is a boundary/no-truncation regression, not a
    // bind-limit reproduction: the pinned node:sqlite accepts 32766 bound variables (probed), so 251
    // ids would not fail even unchunked. What it does prove is that a set crossing the batch boundary
    // is cleaned in full — no partial sweep, no capped or skipped batch.
    it('invalidation cleans every id across the 250 batch boundary', () => {
      const db = brain.getDb();
      const item = feedItem('sub-chunk-1');
      feedPage([item]);
      const sourceId = `conversation-v2:${item.stableKey}`;
      const ids = Array.from({ length: 251 }, (_, i) => `chunk-artifact-${String(i).padStart(3, '0')}`);
      const insertNote = db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method)
        VALUES (?, 'work', 'Chunk', ?, 'chunk object', 0.5, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z', 'active', 'agent-memory')`);
      const insertProvenance = db.prepare(`INSERT INTO conversation_artifact_provenance
        (artifact_store, artifact_type, artifact_id, session_id, origin_turn_id, origin_attempt_id, source_message_id, content_generation)
        VALUES ('knowledge', 'agent-memory-projection', ?, ?, ?, '', ?, 1)`);
      db.transaction(() => {
        for (const id of ids) {
          insertNote.run(id, `chunked-${id}`);
          insertProvenance.run(id, CTM_SESSION, item.turnId, sourceId);
        }
      })();

      const result = invalidateProjectionArtifacts(db, [item.stableKey]);
      assert.equal(result.knowledgeIds.length, ids.length);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge WHERE id LIKE 'chunk-artifact-%'").get().n, 0);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE source_message_id = ?').get(sourceId).n, 0,
      );
    });

    it('a turn-id-only change and a kind-only change each invalidate the CTM note independently', () => {
      const db = brain.getDb();

      // Same text, same kind, different turn: the note quoted a turn that no longer holds it, so the
      // whole note goes even though the bytes are unchanged.
      const moved = feedItem('sub-turn-move');
      feedPage([moved]);
      const movedNote = writeSubscriberNote(moved, 'turn-move-rule');
      assert.equal(movedNote.ok, true);
      feedPage([{ ...moved, turnId: 'ctm-turn-moved-elsewhere' }]);
      assert.equal(brain.getKnowledge(movedNote.id), null, 'a turn-id-only change drops the note');
      assert.equal(provenanceRows(movedNote.id).length, 0, 'with all of its lineage');
      const movedRow = db.prepare('SELECT turn_id, kind, text FROM conversation_projection_v2 WHERE stable_key = ?').get(moved.stableKey);
      assert.equal(movedRow.turn_id, 'ctm-turn-moved-elsewhere', 'the projection itself did move');
      assert.equal(movedRow.text, moved.text, 'on byte-identical text');
      assert.equal(movedRow.kind, moved.kind, 'and an unchanged kind');

      // Same text and turn, only the kind changes: still a different source row identity, so the note
      // goes independently of any content edit.
      const rekinded = feedItem('sub-kind-change');
      feedPage([rekinded]);
      const kindNote = writeSubscriberNote(rekinded, 'kind-change-rule');
      assert.equal(kindNote.ok, true);
      feedPage([{ ...rekinded, kind: 'assistant_final', provenance: '' }]);
      assert.equal(brain.getKnowledge(kindNote.id), null, 'a kind-only change drops the note');
      assert.equal(provenanceRows(kindNote.id).length, 0, 'with all of its lineage');
      const rekindedRow = db.prepare('SELECT turn_id, kind, text FROM conversation_projection_v2 WHERE stable_key = ?').get(rekinded.stableKey);
      assert.equal(rekindedRow.kind, 'assistant_final', 'the kind is what changed');
      assert.equal(rekindedRow.text, rekinded.text, 'not the text');
      assert.equal(rekindedRow.turn_id, rekinded.turnId, 'nor the turn');
    });

    it('a note citing TWO distinct CTM projections is removed by either source, with all of its lineage', () => {
      const db = brain.getDb();
      const citeBoth = (first, second, key) => commitAgentMemory({
        action: 'remember', note: note({ key, scope: { kind: 'session', id: CTM_SESSION } }),
        evidence: [...projectionEvidence(first), ...projectionEvidence(second)],
        context: ctmContext(),
      });

      const projA = feedItem('sub-two-a');
      const projB = feedItem('sub-two-b');
      feedPage([projA, projB]);
      const composite = citeBoth(projA, projB, 'two-projection-rule');
      assert.equal(composite.ok, true, `refused: ${JSON.stringify(composite)}`);
      const lineage = provenanceRows(composite.id);
      assert.equal(lineage.length, 2, 'one lineage row per cited projection');
      assert.deepEqual(
        [...lineage.map((row) => row.source_message_id)].sort(),
        [`conversation-v2:${projA.stableKey}`, `conversation-v2:${projB.stableKey}`].sort(),
      );
      assert.equal(lineage.every((row) => row.artifact_type === 'agent-memory-projection'), true);

      // The FIRST source changes: the whole composite note goes, with BOTH lineage rows — the second
      // source's row is not left orphaned behind a half-retained body.
      feedPage([{ ...projA, text: 'changed sub-two-a subscriber text' }]);
      assert.equal(brain.getKnowledge(composite.id), null);
      assert.equal(provenanceRows(composite.id).length, 0, 'both lineage rows are gone');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE source_message_id = ?')
          .get(`conversation-v2:${projB.stableKey}`).n, 0,
      );

      // And symmetrically when only the SECOND source disappears (a null feed event).
      const projC = feedItem('sub-two-c');
      const projD = feedItem('sub-two-d');
      feedPage([projC, projD]);
      const composite2 = citeBoth(projC, projD, 'two-projection-rule-2');
      assert.equal(composite2.ok, true);
      assert.equal(provenanceRows(composite2.id).length, 2);
      feedDelete(projD);
      assert.equal(brain.getKnowledge(composite2.id), null, 'either source removes the composite note');
      assert.equal(provenanceRows(composite2.id).length, 0, 'with all of its lineage');
    });

    // BOTH contract helpers are registered with this part's own runner wiring, so no new `.test.js`
    // entry and no second runner exists. The bundle assembly lives in the owned helper (it owns the
    // cases); `session`/`repo` are LIVE accessors and `getAgentMemory` is a live closure, so each
    // test's own scope pair AND the module created in `before()` reach every case — never a
    // registration-time snapshot (`agentMemory` is still undefined while this line runs).
    registerAgentMemoryContracts({
      test: it, assert, session: () => SESSION, repo: () => REPO, getAgentMemory: () => agentMemory,
      brain, commitAgentMemory, context, PARA, hashSourceContent, humanMemory, evidenceFor, note,
      ownerCustody, commitOwnerProjection, testDir: () => S.testDir,
    });
  });
};
