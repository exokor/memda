'use strict';

/*
 * Acceptance contracts for the EXPLICIT integrity audit (policy 2) plus the policy-1 regression that
 * legacy coding evidence caused.
 *
 * Registered ONCE from `tests-integration/knowledge-write-contract.test/parts/agent-audit.js`, inside
 * that suite's own runner wiring and cloned temp brain, so no new `.test.js` file and no duplicated
 * lifecycle is added. Every fixture is REAL where it can be:
 *   * projection source rows are ingested through the REAL shared binder (`bindPromptOrigins` over a
 *     real owner/application/peer journal row whose revision is computed by the real
 *     `computeAuthorityRevision`) and the REAL private ingest (`splitTrustedProjectionPage` /
 *     `sealProjectionCustody` + `commitConversationProjectionV2`) — no 'proved' JSON is hand-written;
 *   * canonical notes are seeded as ACTUAL `knowledge` rows (the auditing side is what is under test);
 *     the machine-source and legacy shapes below are deliberately NOT shapes the current writer would
 *     create, and nothing here claims otherwise.
 *
 * No sleeps, no time budgets and no clock assertions: every case drives plain data and reads it back.
 */

const assert = require('node:assert/strict');
const { beforeEach, it } = require('node:test');
const brain = require('../../brain.js');
const createAgentMemoryAudit = require('../../brain/agent-memory-audit');
const { hashSourceContent } = require('../../brain/agent-memory-evidence');
const { assertionFingerprint } = require('@memda/shared/agent-memory-faithfulness');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const {
  UNKNOWN_AUTHORITY, sealProjectionCustody, splitTrustedProjectionPage,
} = require('../../memory/conversation-projection-custody');
const { commitConversationProjectionV2 } = require('../../memory/conversation-projection-v2');

function registerAgentMemoryIntegrityAuditContracts(S) {
  S.describe('agent memory integrity audit', () => {
    const crypto = require('node:crypto');
    // EVERY case gets its own DETERMINISTIC session identity. The policy-2 duplicate gate is an exact
    // assertion fingerprint (scope + whole body) looked up through the bounded 26-row index, so cases
    // that shared a scope+body would spend each other's lookup budget — the real overflow case below
    // would push every LATER same-scope/same-body case into a genuine `assertion_lookup_overflow`. The
    // counter is a fixed sequence (no clock, no randomness), so the ids are stable run to run, and all
    // fixture helpers (source custody, page items, default note scope) read the CURRENT session.
    let sessionCounter = 0;
    let SESSION = '';
    let OTHER_SESSION = '';
    beforeEach(() => {
      sessionCounter += 1;
      SESSION = `ctm-integrity-audit-${sessionCounter}`;
      OTHER_SESSION = `${SESSION}-other`;
    });
    const PROVIDER = 'provider-integrity';
    const SOURCE_ID = 'src-integrity';
    const SOURCE_FINGERPRINT = 'c'.repeat(64);
    const POSITION = 500;
    const CREATED_AT_MS = Date.parse('2026-05-02T00:00:00.000Z');
    const HEX64 = /^[0-9a-f]{64}$/;

    // Two synthetic documents (no real owner text, no restricted host). Each blank-line-separated
    // PARAGRAPH is a complete assertion a note may quote.
    const MACHINE_PARAGRAPH = 'The fleet resolver rewrote the root prompt for every lane.';
    const MACHINE_TEXT = `${MACHINE_PARAGRAPH}\n\nIt applies to every lane with no owner turn.`;
    const OWNER_PARAGRAPH = 'Owner prefers tabs over spaces in this repository.';
    const OWNER_TEXT = `${OWNER_PARAGRAPH}\n\nOwner keeps the runbook beside the repository root.`;
    const OWNER_RUNBOOK = 'Owner keeps the runbook beside the repository root.';

    let seq = 0;
    function nextSeq() {
      seq += 1;
      return seq;
    }
    function nextKey(prefix) {
      return `${prefix}-${nextSeq()}`;
    }

    function mark() {
      return brain.getDb().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM knowledge').get().m;
    }
    function audit() {
      return createAgentMemoryAudit({ getDb: () => brain.getDb() });
    }

    // The ACTUAL native wrapper a question-card reply is persisted as. Only `answer` is the
    // owner's words; the question in the same row is the agent's.
    const REPLY_TAG = 'send_user_message_question_reply';
    function nativeReply(answers) {
      return `<${REPLY_TAG}>${JSON.stringify(answers)}</${REPLY_TAG}>`;
    }
    function readRow(id) {
      return brain.getDb().prepare('SELECT k.rowid AS rowid, k.* FROM knowledge k WHERE k.id = ?').get(id);
    }
    function hashRow(row) {
      return createAgentMemoryAudit.computeRowHash(row);
    }
    function rawUpdate(id, column, value) {
      brain.getDb().prepare(`UPDATE knowledge SET ${column} = ? WHERE id = ?`).run(value, id);
    }
    function reseal(manifest) {
      const rest = { ...manifest };
      delete rest.manifest_id;
      const digest = crypto.createHash('sha256').update(createAgentMemoryAudit.stableJson(rest), 'utf8').digest('hex');
      return { ...manifest, manifest_id: digest };
    }
    function policyPage(after, limit, policy) {
      return audit().buildAuditManifest({ afterRowid: after, limit, policy });
    }
    function integrityPage(after, limit) {
      return policyPage(after, limit, 'integrity');
    }

    // ── real projection custody ──────────────────────────────────────────────────────────────────
    function custody({
      key, text, actor = 'owner', source = 'owner_ui', repositoryId = null, memoryRepositoryId = null,
    }) {
      const entry = {
        origin_id: `origin-${key}`,
        ctm_session_id: SESSION,
        provider_session_id: PROVIDER,
        process_generation: 1,
        actor,
        source,
        submission_id: null,
        text_sha256: sourceTextSha256(text),
        source_cursor: encodeSourceFence({
          v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: POSITION,
        }),
        coverage_epoch: `epoch-${SESSION}`,
        source_repository_id: repositoryId,
        source_memory_repository_id: memoryRepositoryId,
        matched_stable_key: null,
      };
      entry.authority_revision = computeAuthorityRevision(entry);
      const end = POSITION + text.length;
      const bound = bindPromptOrigins({
        items: [
          { stable_key: key, kind: 'user_prompt', text, source_position_start: POSITION, source_position_end: end },
          {
            stable_key: `${key}-answer`, kind: 'assistant_final', text: 'ok',
            source_position_start: end, source_position_end: end + 2,
          },
        ],
        origins: [entry],
        window_complete: true,
        window_start: 0,
        window_end: end + 2,
        position_unit: 'byte',
        source_id: SOURCE_ID,
        source_fingerprint: SOURCE_FINGERPRINT,
        ctm_session_id: SESSION,
        provider_session_id: PROVIDER,
      });
      assert.equal(bound.state, 'ok', `the integrity custody fixture was refused: ${bound.reason}`);
      return bound.entries.get(key).authority_json;
    }

    function positionKey() {
      return String(nextSeq()).padStart(20, '0');
    }
    function pageItem(key, text) {
      return {
        stableKey: key, sessionId: SESSION, turnId: `turn-${key}`, kind: 'user_prompt', text,
        provenance: 'human', model: null, createdAtMs: CREATED_AT_MS,
        // The REAL shared admission refuses an unknown provider (`unknown_provider`), so the page item
        // names an actual supported provider. This is the ITEM's provider label only: the retained
        // custody still carries the synthetic journal `provider_session_id` (PROVIDER) on the
        // origin/binding the binder proves, and nothing here trusts the label as authority.
        provider: 'claude',
        positionKey: positionKey(),
      };
    }

    // A REAL projection source row, ingested through the real page split + real private ingest.
    function projectionSource(text, {
      actor = 'owner', source = 'owner_ui', repositoryId = null, memoryRepositoryId = null,
    } = {}) {
      const key = nextKey(`src-${actor}`);
      const authority = custody({ key, text, actor, source, repositoryId, memoryRepositoryId });
      const split = splitTrustedProjectionPage([{ ...pageItem(key, text), authority }], { originSchema: 1 });
      assert.equal(split.ok, true, 'the integrity fixture page splits');
      commitConversationProjectionV2(brain.getDb(), split.candidates, { trustedProjectionBindings: split.bindings });
      return { sourceId: `conversation-v2:${key}`, key, text };
    }

    // A projection row whose retained custody proves NOTHING (the honest unknown): it is never machine
    // evidence and never owner evidence.
    function unknownSource(text) {
      const key = nextKey('src-unknown');
      const bindings = new Map([[key, sealProjectionCustody(key, UNKNOWN_AUTHORITY)]]);
      commitConversationProjectionV2(brain.getDb(), [pageItem(key, text)], { trustedProjectionBindings: bindings });
      return { sourceId: `conversation-v2:${key}`, key, text };
    }

    // Re-prove ONE existing projection key with fresh custody (same bytes, new actor).
    function reprove(key, text, { actor, source, repositoryId = null, memoryRepositoryId = null }) {
      const bindings = new Map([[key, sealProjectionCustody(
        key, custody({ key, text, actor, source, repositoryId, memoryRepositoryId }),
      )]]);
      commitConversationProjectionV2(brain.getDb(), [pageItem(key, text)], { trustedProjectionBindings: bindings });
    }

    // A stored MEMORY row with no owner attribution (a legacy non-coding type): it resolves, and proves
    // nothing about authorship.
    function unattributedMemory() {
      const result = brain.insertMemory({
        source: 'coding_session', memory_type: 'coding_session_assistant_message', direction: 'inbound',
        content: `integrity-unattributed-${nextSeq()}`, timestamp: '2026-05-02T00:00:00.000Z',
      });
      assert.ok(result && result.id, 'integrity fixture memory must insert');
      return result.id;
    }

    // ── canonical note rows ─────────────────────────────────────────────────────────────────────
    function ref(source, { quote, revision } = {}) {
      return {
        source_id: source.sourceId,
        revision: revision === undefined ? hashSourceContent(source.text) : revision,
        role: 'user',
        quote: quote === undefined ? source.text.split('\n\n')[0] : quote,
      };
    }

    function noteRow({
      body = OWNER_PARAGRAPH, summary = 'tabs over spaces', scope = { kind: 'session', id: SESSION },
      evidence, policyVersion = 3, type = 'preference', fingerprint, metadataExtra = {},
      fidelity = undefined,
    }) {
      const key = nextKey('note');
      const resolvedFingerprint = fingerprint === undefined
        ? assertionFingerprint({ scope, assertion_quote: body }).fingerprint
        : fingerprint;
      // The stored v1 fidelity record the writer persists (its exact closed shape). The policy-2
      // duplicate gate requires THIS record — it is never reconstructed from the note.
      const resolvedFidelity = fidelity === undefined
        ? {
          version: 1,
          assertion_quote: body,
          summary_quote: summary,
          application_quote: null,
          reason_quote: null,
          qualifier_quotes: [],
          // A wider reach states its own span (the whole assertion, whose phrase the shared guard
          // judges); a session scope states none.
          reach_quote: scope.kind === 'session' ? null : body,
          assertion_span: { start: 0, end: body.length },
        }
        : fidelity;
      const am = {
        version: 1, type, kind: type, key, summary, body, why: null, how_to_apply: null,
        scope, evidence, revision: 1, policy_version: policyVersion, scope_verified: true,
        assertion_fingerprint: resolvedFingerprint,
        fidelity: resolvedFidelity,
      };
      const inserted = brain.insertKnowledge({
        category: 'work', subject: scope.id, predicate: key, object: summary,
        extraction_method: 'agent-memory',
        source_memory_ids: JSON.stringify(evidence.map((entry) => entry.source_id)),
        metadata_json: JSON.stringify({ agent_memory: am, ...metadataExtra }),
      });
      assert.ok(inserted && inserted.id, 'integrity fixture note must insert');
      return inserted.id;
    }

    // ── The policy-1 regression ───────────────────────────────────────────────────────────
    it('policy 1 reports unknown legacy coding authorship instead of cleaning it up', () => {
      const after = mark();
      // A heuristic row citing a legacy coding type: `isOwnerAttributed` answers FALSE for it, which is
      // NOT proof of a machine author. Before this fix that false fell through to the retired-heuristic
      // rule and the row became a quarantine candidate (deleting unknown-authorship owner data).
      const legacyMemory = brain.insertMemory({
        source: 'coding_session', memory_type: 'coding_session_user_message', direction: 'outbound',
        metadata: JSON.stringify({ sender: 'owner', owner: true }), content: 'integrity-legacy-owner-claim',
        timestamp: '2026-05-02T00:00:00.000Z',
      });
      assert.ok(legacyMemory && legacyMemory.id, 'legacy fixture memory must insert');
      const legacyId = brain.insertKnowledge({
        category: 'work', subject: nextKey('legacy'), predicate: 'p', object: 'o',
        extraction_method: 'heuristic', source_memory_ids: JSON.stringify([legacyMemory.id]),
      }).id;
      // A forged outbound owner marker on a refused legacy type is still unknown, never machine.
      rawUpdate(legacyId, 'metadata_json', JSON.stringify({ sender: 'owner', owner: true }));

      const manifest = policyPage(after, undefined, 'legacy');
      assert.equal(manifest.policy_version, 1);
      assert.equal(manifest.candidates.length, 0, 'unknown authorship is never a candidate');
      assert.equal(manifest.page.classification_counts.unsupported, 1);
      assert.equal(manifest.page.classification_counts.noise, 0);
    });

    it('policy 1 still lets native and explicit-owner protections win', () => {
      const after = mark();
      const nativeMemory = brain.insertMemory({
        source: 'claude-memory', memory_type: 'user_message', direction: 'inbound',
        content: 'integrity-native', timestamp: '2026-05-02T00:00:00.000Z',
      });
      const ownerMemory = brain.insertMemory({
        source: 'imessage', memory_type: 'message', direction: 'outbound',
        metadata: JSON.stringify({ sender: 'owner' }), content: 'integrity-owner',
        timestamp: '2026-05-02T00:00:00.000Z',
      });
      for (const memoryId of [nativeMemory.id, ownerMemory.id]) {
        const id = brain.insertKnowledge({
          category: 'work', subject: nextKey('protect'), predicate: 'p', object: 'o',
          extraction_method: 'heuristic', source_memory_ids: JSON.stringify([memoryId]),
        }).id;
        assert.ok(id);
      }
      const manifest = policyPage(after, undefined, 'legacy');
      assert.equal(manifest.candidates.length, 0);
      assert.equal(manifest.page.classification_counts.valuable, 2);
    });

    // ── policy-2 classification ──────────────────────────────────────────────────────
    it('classifies a note whose every cited source proves a machine author as noise, and round-trips it', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const id = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });

      const manifest = integrityPage(after);
      assert.equal(manifest.policy_version, 2);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [id]);
      assert.equal(manifest.candidates[0].classification, 'noise');
      assert.equal(manifest.candidates[0].reason, 'machine_source_assertion');
      assert.match(manifest.candidates[0].source_digest, HEX64);
      // No source text or body is ever present in the manifest output.
      assert.equal(JSON.stringify(manifest).includes(MACHINE_PARAGRAPH), false);

      const before = readRow(id);
      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.ok, true);
      assert.equal(receipt.policy_version, 2);
      assert.equal(receipt.quarantined, 1);
      assert.equal(receipt.rows[0].before_hash, manifest.candidates[0].expected_hash);
      assert.notEqual(receipt.rows[0].after_hash, receipt.rows[0].before_hash);

      const quarantined = readRow(id);
      assert.equal(quarantined.status, 'disputed');
      assert.equal(hashRow(quarantined), receipt.rows[0].after_hash);
      assert.equal(JSON.parse(quarantined.metadata_json).agent_memory_audit.policy_version, 2);
      for (const column of ['category', 'subject', 'predicate', 'object', 'confidence', 'source_memory_ids', 'extraction_method']) {
        assert.deepEqual(quarantined[column], before[column], `${column} must not change`);
      }

      // Replay makes no write and reports the same shape; restore is exact.
      const replay = audit().applyAuditManifest({ manifest });
      assert.equal(replay.ok, true);
      assert.equal(replay.quarantined, 0);
      assert.equal(replay.replayed, 1);
      assert.equal(replay.rows[0].after_hash, receipt.rows[0].after_hash);

      const restored = audit().restoreAuditManifest({ receipt });
      assert.equal(restored.ok, true);
      assert.equal(restored.restored, 1);
      assert.equal(restored.rows[0].after_hash, manifest.candidates[0].expected_hash);
      assert.deepEqual(readRow(id), before, 'the exact original row comes back');
    });

    it('protects owner, native and mixed/unknown sources under policy 2', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const unknown = unknownSource(OWNER_TEXT);
      const machineUnknown = unknownSource(MACHINE_TEXT);
      const ownerId = noteRow({ body: OWNER_PARAGRAPH, evidence: [ref(owner)] });
      const unknownId = noteRow({ body: OWNER_PARAGRAPH, evidence: [ref(unknown)] });
      const mixedId = noteRow({ body: MACHINE_PARAGRAPH, evidence: [ref(machineUnknown)] });
      // Native documents are ALWAYS valuable, whatever their metadata says.
      const nativeId = brain.insertKnowledge({
        category: 'work', subject: nextKey('native'), predicate: 'p', object: 'o',
        extraction_method: 'memory-file', metadata_json: JSON.stringify({ source: 'codex-memory' }),
      }).id;
      // A non-canonical legacy row is report-only under policy 2.
      const legacyId = brain.insertKnowledge({
        category: 'work', subject: nextKey('legacy'), predicate: 'p', object: 'o',
        extraction_method: 'heuristic', source_memory_ids: JSON.stringify([unattributedMemory()]),
      }).id;

      const manifest = integrityPage(after);
      for (const id of [ownerId, unknownId, mixedId, nativeId, legacyId]) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `${id} must not be a candidate`);
      }
      assert.equal(manifest.page.classification_counts.valuable, 2, 'the owner note and the native row');
      assert.equal(manifest.page.classification_counts.unsupported, 3);
    });

    it('reports malformed blocks, stale revisions, out-of-source quotes and audit stamps as unsupported', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const staleId = noteRow({ evidence: [ref(owner, { revision: 'a'.repeat(64) })] });
      const quoteId = noteRow({ evidence: [ref(owner, { quote: 'not in the source at all' })] });
      const missingEvidenceId = noteRow({ evidence: [] });
      const malformedId = brain.insertKnowledge({
        category: 'work', subject: nextKey('malformed'), predicate: 'p', object: 'o',
        extraction_method: 'agent-memory',
        metadata_json: JSON.stringify({ agent_memory: { scope: { kind: 'session', id: SESSION } } }),
      }).id;
      const unverifiedId = (() => {
        const id = noteRow({ evidence: [ref(owner)] });
        const meta = JSON.parse(readRow(id).metadata_json);
        meta.agent_memory.scope_verified = false;
        rawUpdate(id, 'metadata_json', JSON.stringify(meta));
        return id;
      })();
      const stampedId = noteRow({ evidence: [ref(owner)], metadataExtra: { agent_memory_audit: { version: 1 } } });

      const manifest = integrityPage(after);
      for (const id of [staleId, quoteId, missingEvidenceId, malformedId, unverifiedId, stampedId]) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `${id} must not be a candidate`);
      }
      assert.equal(manifest.page.classification_counts.unsupported, 6);
    });

    it('promotes only an exact validated duplicate, with key and summary free to vary', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const citation = [ref(owner)];
      const first = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      const second = noteRow({ body: OWNER_PARAGRAPH, summary: 'prefers tabs over spaces', evidence: citation });
      // Different evidence (a second, distinct owner source) is NOT the same assertion occurrence.
      const otherOwner = projectionSource(OWNER_TEXT);
      const differentEvidence = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: [ref(otherOwner)] });
      // A different assertion is a different fact.
      const differentBody = noteRow({ body: OWNER_RUNBOOK, summary: 'runbook', evidence: citation });
      // A different verified scope is a different reach.
      const otherScope = noteRow({
        scope: { kind: 'session', id: OTHER_SESSION }, body: OWNER_PARAGRAPH, summary: 'tabs over spaces',
        evidence: citation,
      });

      const manifest = integrityPage(after);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [second]);
      const candidate = manifest.candidates[0];
      assert.equal(candidate.classification, 'duplicate');
      assert.equal(candidate.reason, 'exact_assertion_duplicate');
      assert.equal(candidate.survivor_id, first);
      assert.equal(candidate.survivor_rowid, readRow(first).rowid);
      assert.equal(candidate.survivor_hash, hashRow(readRow(first)));
      assert.match(candidate.source_digest, HEX64);
      assert.match(candidate.survivor_source_digest, HEX64);
      for (const id of [differentEvidence, differentBody, otherScope]) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `${id} must not be a candidate`);
      }

      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.quarantined, 1);
      assert.equal(readRow(second).status, 'disputed');
      assert.equal(readRow(first).status, 'active');
    });

    it('keeps an unvalidated legacy note report-only rather than upgrading it', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const legacy = noteRow({ body: OWNER_PARAGRAPH, evidence: [ref(owner)], policyVersion: 2 });
      // A note whose stored fingerprint does not match its own assertion is never a duplicate.
      const mismatched = noteRow({ body: OWNER_PARAGRAPH, evidence: [ref(owner)], fingerprint: 'b'.repeat(64) });
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.some((c) => c.id === legacy), false);
      assert.equal(manifest.candidates.some((c) => c.id === mismatched), false);
      assert.equal(manifest.page.classification_counts.valuable, 2);
    });

    it('reports an assertion-lookup overflow instead of truncating the candidate set', () => {
      const owner = projectionSource(OWNER_TEXT);
      const citation = [ref(owner)];
      for (let i = 0; i < 27; i += 1) noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      const after = mark();
      const candidate = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 0);
      assert.equal(manifest.page.classification_counts.unsupported, 1);
      assert.equal(manifest.candidates.some((c) => c.id === candidate), false);
    });

    // ── An owner row's SEMANTIC source is its decoded answer ────
    //
    // The audit keeps its OWN resolver, and only a PROVED-OWNER projection ref is read semantically:
    // the agent's question inside the same stored row no longer resolves, so an OLD note written from
    // the envelope reading is reported `invalid_ref` — unsupported and report-only, never a cleanup
    // candidate and never deleted, with its row bytes, digest and status untouched. A machine row's
    // body check stays RAW, because there the assertion is explicitly machine evidence.
    it('an owner-reply envelope quote is report-only, the decoded answer still resolves, and machine rows stay raw', () => {
      const ANSWER = 'Yes, merge example-branch once the gate is green.';
      const QUESTION = 'Should I merge example-branch now?';
      const wrapper = nativeReply([{ answer: ANSWER, question: QUESTION, questionItemId: 'q1' }]);
      const after = mark();
      const owner = projectionSource(wrapper);
      // The old envelope-derived note: its stored body and quote are the AGENT's own question.
      const questionId = noteRow({
        body: QUESTION, summary: 'merge example-branch', evidence: [ref(owner, { quote: QUESTION })],
      });
      // …beside it, the same row read through the owner's real decoded answer.
      const answerId = noteRow({
        body: ANSWER, summary: 'merge example-branch', evidence: [ref(owner, { quote: ANSWER })],
      });
      // A MACHINE row keeps its RAW literal comparison: its own assertion really is carried verbatim.
      const machine = projectionSource(nativeReply([
        { answer: MACHINE_PARAGRAPH, question: MACHINE_PARAGRAPH, questionItemId: 'q1' },
      ]), { actor: 'application', source: 'fleet_resolver' });
      const machineId = noteRow({
        body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine, { quote: MACHINE_PARAGRAPH })],
      });

      const before = readRow(questionId);
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.some((c) => c.id === questionId), false,
        'an envelope/question quote is never a cleanup candidate');
      assert.equal(manifest.candidates.some((c) => c.id === answerId), false,
        'the owner\'s decoded answer resolves and the note is supported');
      assert.deepEqual(manifest.candidates.map((c) => c.id), [machineId]);
      assert.equal(manifest.candidates[0].classification, 'noise');
      assert.equal(manifest.candidates[0].reason, 'machine_source_assertion');
      assert.deepEqual(manifest.page.classification_counts, {
        valuable: 1, superseded: 0, archive: 0, noise: 1, duplicate: 0, unsupported: 1,
      });
      // No source text, body or question text is ever echoed into the manifest.
      assert.equal(JSON.stringify(manifest).includes(QUESTION), false);
      assert.equal(JSON.stringify(manifest).includes(ANSWER), false);

      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.ok, true);
      assert.equal(receipt.quarantined, 1, 'only the machine-source row is quarantined');
      assert.equal(receipt.rows[0].id, machineId);
      assert.deepEqual(readRow(questionId), before, 'the unsupported row is byte-identical and still active');
      assert.equal(readRow(answerId).status, 'active', 'the supported owner note is untouched');
    });

    // ── Digest binding, tamper refusals and rollback ─────────────────────────────────
    it('refuses the whole batch when a cited source changed actor while the text stayed identical', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const id = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 1);
      // The SAME bytes, a different proven actor (application -> owner): the source digest moves.
      reprove(machine.key, machine.text, { actor: 'owner', source: 'owner_ui' });
      assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'source_digest_mismatch' });
      assert.equal(readRow(id).status, 'active');
    });

    it('refuses a survivor row that drifted, and a shared source whose actor changed', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const citation = [ref(owner)];
      const survivor = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      const copy = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      const manifest = integrityPage(after);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [copy]);
      assert.equal(manifest.candidates[0].survivor_id, survivor);
      const beforeCopy = readRow(copy);
      const beforeSurvivor = readRow(survivor);

      // 1) The survivor ROW moved: the manifest's bound `survivor_hash` no longer matches. Restored
      // immediately afterwards so the next check starts from the sealed state.
      rawUpdate(survivor, 'object', 'moved-after-the-manifest');
      assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'survivor_hash_mismatch' });
      assert.equal(readRow(copy).status, 'active');
      rawUpdate(survivor, 'object', 'tabs over spaces');
      assert.deepEqual(readRow(survivor), beforeSurvivor, 'check 1 wrote no row');

      // 2) The SHARED source was re-proved to a machine actor for byte-identical text. Both notes cite
      // it, so the CANDIDATE's own source digest moved as well: the manifest is refused at the
      // candidate-digest check, which runs before any classification. (A duplicate requires an
      // IDENTICAL evidence set, so a survivor-only digest refusal is not reachable this way without
      // forging separate provenance — which this test deliberately does not do.)
      reprove(owner.key, owner.text, { actor: 'peer', source: 'session_peer' });
      const drifted = audit().applyAuditManifest({ manifest });
      assert.deepEqual(drifted, { ok: false, reason: 'source_digest_mismatch' });
      assert.deepEqual(readRow(copy), beforeCopy, 'the refusal wrote no row');
      assert.deepEqual(readRow(survivor), beforeSurvivor, 'the refusal wrote no row');

      // The drift is REAL and visible to a fresh audit: every cited source now proves a machine author,
      // so BOTH notes are honestly machine-source noise and neither is a duplicate of the other.
      const fresh = integrityPage(after);
      assert.deepEqual(fresh.candidates.map((c) => c.id), [survivor, copy]);
      for (const candidate of fresh.candidates) {
        assert.equal(candidate.classification, 'noise');
        assert.equal(candidate.reason, 'machine_source_assertion');
      }
    });

    it('refuses a re-sealed policy-2 manifest that widens the batch or relabels a row', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'peer', source: 'session_peer' });
      const id = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const base = integrityPage(after);
      assert.equal(base.candidates.length, 1);
      const refuse = (mutate, reason) => {
        const manifest = JSON.parse(JSON.stringify(base));
        mutate(manifest);
        assert.deepEqual(audit().applyAuditManifest({ manifest: reseal(manifest) }), { ok: false, reason }, reason);
      };
      refuse((m) => { delete m.candidates[0].source_digest; }, 'invalid_candidate');
      refuse((m) => { m.candidates[0].reason = 'retired_heuristic'; }, 'invalid_candidate');
      refuse((m) => { m.candidates[0].survivor_id = 'x'; }, 'invalid_candidate');
      refuse((m) => { m.limit = 1.5; }, 'invalid_manifest_paging');
      refuse((m) => { m.candidates.push({ ...m.candidates[0], id: 'other' }); }, 'manifest_too_large');
      refuse((m) => { m.policy_version = 3; }, 'unsupported_policy_version');
      // The untouched manifest still applies; a tampered hash refuses the whole batch.
      const tampered = JSON.parse(JSON.stringify(base));
      tampered.candidates[0].expected_hash = 'a'.repeat(64);
      assert.deepEqual(audit().applyAuditManifest({ manifest: tampered }), { ok: false, reason: 'manifest_digest_mismatch' });
      assert.equal(readRow(id).status, 'active');
      assert.equal(audit().applyAuditManifest({ manifest: base }).quarantined, 1);
    });

    it('keeps every row untouched when one candidate in a policy-2 batch is not eligible', () => {
      const after = mark();
      const firstSource = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const secondSource = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const firstId = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(firstSource)] });
      const secondId = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(secondSource)] });
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 2, 'two independent machine notes are both candidates');
      // Break the LATER candidate's source TEXT: its stored revision is now stale.
      brain.getDb()
        .prepare('UPDATE conversation_projection_v2 SET text = ? WHERE stable_key = ?')
        .run('rewritten-after-the-manifest', secondSource.key);
      const result = audit().applyAuditManifest({ manifest });
      assert.equal(result.ok, false);
      assert.match(result.reason, /^candidate_source_unavailable:/);
      assert.equal(readRow(firstId).status, 'active');
      assert.equal(readRow(secondId).status, 'active');
    });

    it('refuses a restore whose quarantined row moved, and refuses a policy-mismatched receipt', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const id = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const receipt = audit().applyAuditManifest({ manifest: integrityPage(after) });
      assert.equal(receipt.quarantined, 1);
      // A policy-1 receipt can never reverse a policy-2 stamp.
      assert.deepEqual(
        audit().restoreAuditManifest({ receipt: { ...receipt, policy_version: 1 } }),
        { ok: false, reason: 'restore_stamp_mismatch' },
      );
      rawUpdate(id, 'object', 'changed-while-quarantined');
      assert.deepEqual(audit().restoreAuditManifest({ receipt }), { ok: false, reason: 'restore_after_hash_mismatch' });
      assert.equal(readRow(id).status, 'disputed');
    });

    it('keeps the policy-1 manifest, apply, receipt and restore contract unchanged', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const canonicalId = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const manifest = policyPage(after); // no policy argument at all
      assert.equal(manifest.policy_version, 1);
      assert.equal(manifest.candidates.length, 0, 'a canonical agent-memory row is not policy-1 noise');
      // The policy-1 manifest keeps exactly the fields it had, with no policy-2 digest fields.
      assert.deepEqual(Object.keys(manifest).sort(), [
        'after_rowid', 'candidates', 'database_id', 'has_more', 'limit', 'manifest_id',
        'next_after_rowid', 'page', 'policy_version', 'scanned', 'version',
      ]);
      // An unknown policy name is a typed refusal (never a silent fallback to policy 1).
      assert.throws(
        () => policyPage(after, undefined, 'bogus'),
        (error) => error.code === 'AUDIT_UNKNOWN_POLICY',
      );
      // A policy-1 quarantine of a retired-heuristic row still works and restores exactly.
      const heuristicAfter = mark();
      const heuristicMemory = brain.insertMemory({
        // A GENERIC non-owner positive fixture (an ordinary stored assistant message). A refused legacy
        // coding type would be UNKNOWN authorship and this row would honestly have no candidate; the
        // dedicated legacy-coding cases elsewhere keep the coding types deliberately.
        source: 'test', memory_type: 'assistant_message', direction: 'inbound',
        content: `integrity-policy1-${nextSeq()}`, timestamp: '2026-05-02T00:00:00.000Z',
      });
      const heuristicId = brain.insertKnowledge({
        category: 'work', subject: nextKey('p1'), predicate: 'p', object: 'o',
        extraction_method: 'heuristic', source_memory_ids: JSON.stringify([heuristicMemory.id]),
      }).id;
      const legacyManifest = policyPage(heuristicAfter);
      assert.deepEqual(legacyManifest.candidates.map((c) => c.id), [heuristicId]);
      assert.equal(Object.keys(legacyManifest.candidates[0]).includes('source_digest'), false);
      const legacyReceipt = audit().applyAuditManifest({ manifest: legacyManifest });
      assert.equal(legacyReceipt.policy_version, undefined, 'a policy-1 receipt keeps its original shape');
      assert.equal(JSON.parse(readRow(heuristicId).metadata_json).agent_memory_audit.policy_version, undefined);
      assert.equal(audit().restoreAuditManifest({ receipt: legacyReceipt }).restored, 1);
      assert.equal(readRow(heuristicId).status, 'active');
      assert.equal(readRow(canonicalId).status, 'active');
    });

    it('bounds the policy-2 page and produces a deterministic digest across two reads', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      // TWO real rows with distinct keys, so the bounded page has something real to page over.
      const firstNote = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const secondNote = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const first = integrityPage(after, 1);
      const second = integrityPage(after, 1);
      assert.equal(first.limit, 1);
      assert.equal(first.scanned, 1);
      assert.equal(first.has_more, true, 'a real second row is still unscanned');
      assert.deepEqual(first, second, 'the digest is deterministic across two reads');
      assert.deepEqual(first.candidates.map((c) => c.id), [firstNote]);
      const tail = integrityPage(first.next_after_rowid, 1);
      assert.equal(tail.scanned, 1);
      assert.equal(tail.has_more, false);
      assert.deepEqual(tail.candidates.map((c) => c.id), [secondNote]);
      assert.throws(() => integrityPage(after, 201), (error) => error.code === 'AUDIT_INVALID_LIMIT');
    });

    // The duplicate gate requires the note's OWN stored v1 fidelity record; it
    // is never reconstructed from the note, so a row that has none is report-only.
    it('requires the stored v1 fidelity record before a note can be a duplicate candidate', () => {
      const after = mark();
      const owner = projectionSource(OWNER_TEXT);
      const citation = [ref(owner)];
      noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation });
      // Identical assertion and evidence, but no stored record (and a malformed one): never a candidate.
      const noFidelity = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation, fidelity: null });
      const badFidelity = noteRow({
        body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation, fidelity: { version: 2 },
      });

      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 0);
      for (const id of [noFidelity, badFidelity]) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `${id} must not be a candidate`);
      }
      assert.equal(manifest.page.classification_counts.valuable, 3);
      assert.equal(readRow(noFidelity).status, 'active');
    });

    // The note's own `scope_verified` label is not proof of the SOURCE's
    // historical scope — a repository reach must be proved by the validated custody's own binding.
    it('refuses a repository-scoped duplicate whose cited source was authored in another repository', () => {
      const after = mark();
      // The projection was really authored in repo-OTHER, and both notes claim repo-A with an identical
      // body/hash/authority snapshot: without the source-scope proof the second would be a candidate.
      const foreign = projectionSource(OWNER_TEXT, { repositoryId: 'repo-OTHER' });
      const citation = [ref(foreign)];
      const scope = { kind: 'repository', id: 'repo-A' };
      const first = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation, scope });
      const second = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: citation, scope });

      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 0);
      for (const id of [first, second]) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `${id} must not be a candidate`);
      }
      assert.equal(readRow(first).status, 'active');
      assert.equal(readRow(second).status, 'active');

      // A source authored in the note's OWN repository and session-scope citations still qualify.
      const inRepo = projectionSource(OWNER_TEXT, { repositoryId: 'repo-A' });
      const beforePair = mark();
      noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: [ref(inRepo)] });
      const pairSecond = noteRow({ body: OWNER_PARAGRAPH, summary: 'tabs over spaces', evidence: [ref(inRepo)] });
      const next = integrityPage(beforePair);
      assert.deepEqual(next.candidates.map((c) => c.id), [pairSecond]);
    });

    // The source digest commits to the COMPLETE stored source row, so metadata
    // drift under byte-identical text is refused before any write.
    it('refuses the batch when the cited source row metadata drifted under identical text', () => {
      const after = mark();
      const machine = projectionSource(MACHINE_TEXT, { actor: 'application', source: 'fleet_resolver' });
      const id = noteRow({ body: MACHINE_PARAGRAPH, summary: 'fleet resolver', evidence: [ref(machine)] });
      const manifest = integrityPage(after);
      assert.equal(manifest.candidates.length, 1);
      // Same text, same revision, same custody: only a non-text column of the actual row moved.
      brain.getDb().prepare('UPDATE conversation_projection_v2 SET provider = ? WHERE stable_key = ?')
        .run('drifted-provider', machine.key);
      assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'source_digest_mismatch' });
      assert.equal(readRow(id).status, 'active');
    });

    // A POSITIVE protection anywhere in the reference list wins over an earlier
    // unresolved ref — the row is not a cleanup candidate just because one ref could not be read.
    it('policy 1 keeps a later owner or native protection over an earlier unresolved ref', () => {
      const after = mark();
      const ownerMemory = brain.insertMemory({
        source: 'imessage', memory_type: 'message', direction: 'outbound',
        metadata: JSON.stringify({ sender: 'owner' }), content: 'integrity-late-owner',
        timestamp: '2026-05-02T00:00:00.000Z',
      });
      const nativeMemory = brain.insertMemory({
        source: 'codex-memory', memory_type: 'user_message', direction: 'inbound',
        content: 'integrity-late-native', timestamp: '2026-05-02T00:00:00.000Z',
      });
      for (const memoryId of [ownerMemory.id, nativeMemory.id]) {
        const id = brain.insertKnowledge({
          category: 'work', subject: nextKey('late-protect'), predicate: 'p', object: 'o',
          extraction_method: 'heuristic',
          source_memory_ids: JSON.stringify(['missing-memory-id', memoryId]),
        }).id;
        assert.ok(id);
      }
      const manifest = policyPage(after, undefined, 'legacy');
      assert.equal(manifest.candidates.length, 0);
      assert.equal(manifest.page.classification_counts.valuable, 2);
      assert.equal(manifest.page.classification_counts.unsupported, 0);
    });
  });
}

module.exports = { registerAgentMemoryIntegrityAuditContracts };
