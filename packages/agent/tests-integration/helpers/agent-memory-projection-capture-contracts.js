'use strict';

// The automatic durable-capture contracts, moved here WHOLE from
// tests-integration/think-projection-extraction.test.js so that entry stays inside the per-file cap.
//
// Registered ONCE from that entry, inside its already-cloned temp brain (H-4: one initDb() per
// file). Nothing is re-implemented: the parser (extraction/agent-memory-candidates.js), the shared
// retained-custody reader, the shared reach guard, the scope resolver seam, the scoped writer
// (brain/agent-memory.js) and the think transaction are all the REAL modules.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../../brain.js');
const {
  encodeSourceFence, bindPromptOrigins,
} = require('@memda/shared/agent-memory-source-binding');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { parseAgentMemoryCandidates } = require('../../extraction/agent-memory-candidates');
const { GLOBAL_PHRASES } = require('@memda/shared/agent-memory-faithfulness');
const think = require('../../loops/think');
const { cloneDb } = require('../../tests/helpers/temp-brain-db');
const { parseExtractionResponse } = require('../../extraction/knowledge-extractor');
const { commitConversationProjectionV2 } = require('../../memory/conversation-projection-v2');
const { readSubscriberState } = require('../../memory/conversation-subscriber');
const { commitAgentMemory, commitThinkExtraction, applyConversationFeedPage } = require('../../loops/brain-custom-writes');
const { planAgentMemoryCapture } = require('../../brain/agent-memory-capture');
const { registerSourcePlannerContracts } = require('./agent-memory-source-planner-contracts');
const { readAgentMemory, recallAgentMemory } = require('../../brain/agent-memory-recall');
const createAgentMemory = require('../../brain/agent-memory');
const { evaluateObservations } = require('../../eval/agent-memory');
const HISTORIES = require('../../eval/fixtures/agent-memory-histories.json');

function registerProjectionCaptureContracts({ describe, it, before, after, assert, setExtractFromMs, harnessRel, seedRow, extractionRow }) {
  const HARNESS_REL = harnessRel;
  const HOME_PLACEMENT = Object.freeze({ home: true, role: 'none', reason: 'not_box' });
  const EXTRACT_FROM_MS = 10_000;
  // The whole fixture layer, every case and the planner-contract registration
  // live inside ONE describe so this suite's `before`/`after` own their real lifetime. At the root
  // they ran AFTER the earlier describes closed the shared brain, which is what made 40 cases fail
  // with 'Database not initialized'.
  describe('automatic durable capture', () => {
      const HOME = HOME_PLACEMENT;
      const OWNER = 'TestOwner';
      let dir;
      let positionKey = 100;
      let turnSeq = 100;

      const scope = (key) => `conversation-v2:${key}`;

      function seedSession(sessionId) {
        brain.getDb().prepare('INSERT OR IGNORE INTO conversation_sessions (id, title) VALUES (?, ?)').run(sessionId, sessionId);
      }

      // The fixture layer is REAL end to end.
      //
      //   * `seedPrompt` stores a REAL custody document on the projection row, produced by the REAL
      //     shared binder (`bindPromptOrigins` + `computeAuthorityRevision` + `encodeSourceFence`) over a
      //     real immutable journal row. No hand-written "proved" JSON exists anywhere below.
      //   * `candidate` / `parsedCandidate` derive the note from the ACTUAL stored row through the REAL
      //     strict parser, so the proof snapshot and the v1 faithfulness record are the production ones.
      //     An owner prompt is quoted EXACTLY: the assertion IS the row's own text, and every other field
      // is a literal subspan of it. The ORIGINAL owner input is kept — the fixture
      //     moves, never the source.
      const SOURCE_ID = 'src-projection-capture';
      const SOURCE_FINGERPRINT = 'e'.repeat(64);
      const SOURCE_ANSWER = 'acknowledged';
      const SOURCE_GENERATION = 1;

      // The legal actor/source pair the shared contract requires (a machine write may never claim
      // `owner_ui`), so a machine fixture mints a machine source exactly like a real producer.
      const SOURCE_FOR_ACTOR = Object.freeze({ owner: 'owner_ui', application: 'fleet_resolver', peer: 'session_peer' });

      // One REAL immutable journal row bound by the REAL shared binder into a REAL custody string. No
      // hand-written "proved" JSON exists anywhere below: the binder is what mints it.
      function authorityJsonFor(key, { sessionId, text, actor = 'owner', providerSessionId = `prov-${sessionId}`, repositoryId = null, memoryRepositoryId = null, originTag = key }) {
        const start = 0;
        const end = text.length;
        const entry = {
          origin_id: `origin-${originTag}`, ctm_session_id: sessionId, provider_session_id: providerSessionId,
          process_generation: SOURCE_GENERATION, actor, source: SOURCE_FOR_ACTOR[actor] || 'owner_ui',
          submission_id: null, text_sha256: sourceTextSha256(text),
          source_cursor: encodeSourceFence({
            v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: start,
          }),
          coverage_epoch: `epoch-${originTag}`, source_repository_id: repositoryId,
          source_memory_repository_id: memoryRepositoryId, matched_stable_key: key, created_at_ms: 7,
        };
        entry.authority_revision = computeAuthorityRevision(entry);
        const bound = bindPromptOrigins({
          items: [
            { stable_key: key, kind: 'user_prompt', text, source_position_start: start, source_position_end: end },
            { stable_key: `${key}-answer`, kind: 'assistant_final', text: SOURCE_ANSWER, source_position_start: end, source_position_end: end + SOURCE_ANSWER.length },
          ],
          origins: [entry], window_complete: true, window_start: 0, window_end: end + SOURCE_ANSWER.length,
          position_unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
          ctm_session_id: sessionId, provider_session_id: providerSessionId,
        });
        if (bound.state !== 'ok') throw new Error(`the binder refused the fixture window for ${key}: ${bound.reason}`);
        return bound.entries.get(key).authority_json;
      }

      // The same custody, stored on the projection row the parser, planner and writer all read back.
      function mintAuthority(key, options) {
        const raw = authorityJsonFor(key, options);
        brain.getDb().prepare('UPDATE conversation_projection_v2 SET authority_json = ? WHERE stable_key = ?')
          .run(raw, key);
        return JSON.parse(raw);
      }

      // A real human projection row: session + turn rows first, so scoped-writer provenance is genuine,
      // then the REAL custody document for it. `repositoryId`/`memoryRepositoryId` are the ACTUAL
      // source-time project boundary a repository-scoped note is derived from.
      function seedPrompt(key, { sessionId, text, atMs = EXTRACT_FROM_MS + 500, ...authorityOptions }) {
        seedSession(sessionId);
        turnSeq += 1;
        const turnId = `turn-${key}`;
        brain.getDb().prepare('INSERT OR IGNORE INTO conversation_turns (id, session_id, turn_seq, prompt, source_message_id) VALUES (?, ?, ?, ?, ?)')
          .run(turnId, sessionId, turnSeq, text, `src-${key}`);
        positionKey += 1;
        commitConversationProjectionV2(brain.getDb(), [{
          stableKey: key, sessionId, turnId, kind: 'user_prompt', text, provenance: 'human',
          provider: 'openai', model: null, createdAtMs: atMs, positionKey: String(positionKey).padStart(8, '0'),
        }]);
        return mintAuthority(key, { sessionId, text, ...authorityOptions });
      }

      // The row in the EXACT shape the extraction batch hands the parser (and the planner re-reads).
      function batchRow(key) {
        const row = brain.getDb().prepare(
          'SELECT stable_key, session_id, turn_id, kind, text, provenance, authority_json'
          + ' FROM conversation_projection_v2 WHERE stable_key = ?',
        ).get(key);
        if (!row) throw new Error(`no projection row for ${key}`);
        return {
          id: scope(key), source_id: key, stable_key: key, session_id: row.session_id,
          turn_id: row.turn_id, kind: row.kind, content: row.text, provenance: row.provenance,
          authority_json: row.authority_json,
        };
      }

      // The literal reach span for a scope hint: the owner's OWN words, sliced out of the source.
      function literalReach(text, scopeHint, explicit) {
        if (explicit !== undefined && explicit !== null) return explicit;
        if (scopeHint !== 'global') return null;
        const hay = text.toLowerCase();
        for (const phrase of GLOBAL_PHRASES) {
          const at = hay.indexOf(phrase);
          if (at >= 0) return text.slice(at, at + phrase.length);
        }
        return null;
      }

      // The MODEL's raw `agent_memory` entry: the note content is the OWNER's own text (`assertion_quote`
      // is the row's text, `summary_quote` a literal subspan of it), so every positive fixture is a
      // legitimate extractive candidate by construction.
      function candidate(key, over = {}) {
        const row = batchRow(key);
        const scopeHint = over.scope_hint || 'session';
        // The assertion IS the owner's stored text (or the span a case explicitly names); a legacy
        // `body`/`summary`/`quote` override is deliberately IGNORED — a paraphrased fixture is exactly
        // what the new contract refuses, so the fixture quotes the source instead.
        const assertion = over.assertion || row.content;
        const summary = assertion.slice(0, Math.min(assertion.length, 100)).trim();
        return {
          source_id: row.id,
          key: over.key || 'tabs-vs-spaces',
          kind: over.kind || 'preference',
          retention: over.retention || 'reusable',
          assertion_quote: assertion,
          summary_quote: summary,
          application_quote: over.application === undefined ? null : over.application,
          reason_quote: over.reason === undefined ? null : over.reason,
          qualifier_quotes: over.qualifiers || [],
          reach_quote: literalReach(assertion, scopeHint, over.reach),
          scope_hint: scopeHint,
          action: over.action || 'remember',
        };
      }

      // The parser-accepted candidate (what production hands the planner/writer), proven by the REAL
      // parser over the REAL stored row.
      function parsedCandidate(key, over = {}) {
        const row = batchRow(key);
        const parsed = parseAgentMemoryCandidates([candidate(key, over)], { memoryById: new Map([[row.id, row]]) });
        if (!parsed.candidates.length) {
          throw new Error(`the parser refused the fixture candidate for ${key}: ${parsed.rejected[0].reason}`);
        }
        return parsed.candidates[0];
      }

      // The extractFn seam: build the model's response text, run it through the REAL parser, and attach
      // the accepted candidates exactly as extractKnowledge does.
      function captureExtract(agentMemoryFor) {
        return async (memories) => {
          const response = JSON.stringify({ knowledge: [], classifications: [], agent_memory: agentMemoryFor(memories) });
          const parsed = parseExtractionResponse(response, {
            batchIds: memories.map((m) => m.id), ownerName: OWNER,
            memoriesById: new Map(memories.map((m) => [m.id, m])),
          });
          const entries = parsed.knowledge;
          entries._classifications = parsed.classifications;
          entries._rejected = parsed.rejected;
          entries._agentMemory = parsed.agentMemory;
          entries._agentMemoryRejected = parsed.agentMemoryRejected;
          return entries;
        };
      }

      // The nested `source_authority` for ONE actual source, derived FROM that row's stored proof. A test
      // may override individual fields (`base.source_authority`) to forge a mismatch; it may never invent
      // an envelope that did not come from the binder.
      function nestedAuthorityFor(sourceKey, base) {
        const override = base && base.source_authority;
        if (!sourceKey) return override;
        const row = brain.getDb().prepare('SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?')
          .get(sourceKey);
        if (!row || !row.authority_json) return override;
        let stored = null;
        try { stored = JSON.parse(row.authority_json); } catch { return override; }
        if (!stored || !stored.origin || !stored.binding) return override;
        return {
          schema: 1,
          source_key: stored.binding.stable_key,
          source_revision: stored.binding.source_revision,
          actor: stored.origin.actor,
          source: stored.origin.source,
          authority_revision: stored.origin.authority_revision,
          source_process_generation: stored.origin.process_generation,
          source_provider_session_id: stored.binding.provider_session_id,
          source_repository_id: stored.origin.source_repository_id,
          source_memory_repository_id: stored.origin.source_memory_repository_id,
          origin_id: stored.origin.origin_id,
          binding_revision: stored.binding_revision,
          state: 'proved',
          reason: null,
          ...(override || {}),
        };
      }

      // The CTM seam. `table[sessionId]` is the LIVE answer (its top-level provider/generation/repository
      // are the caller's current facts); the nested source authority is attached per CALL from the
      // fixture's own stored proof.
      function scopeStub(table = {}) {
        const calls = [];
        const fn = async (sessionId, options = {}) => {
          calls.push(sessionId);
          const raw = table[sessionId];
          if (raw === undefined) return { ok: false, error: 'session_unknown' };
          const base = typeof raw === 'function' ? raw(sessionId, options) : raw;
          if (!base || base.ok !== true) return base;
          const nested = nestedAuthorityFor(options.sourceKey, base);
          return nested === undefined ? base : { ...base, source_authority: nested };
        };
        fn.calls = calls;
        return fn;
      }

      const trustedScope = (sessionId, over = {}) => ({
        ok: true, session_id: sessionId, provider_session_id: `prov-${sessionId}`,
        repository_id: null, process_generation: 1, client: 'claude', ...over,
      });

      const noteRow = (predicate) => brain.getDb()
        .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' AND predicate = ? ORDER BY rowid").all(predicate);
      const metadataOf = (row) => JSON.parse(row.metadata_json).agent_memory;
      // The additive capture-stage object on the EXISTING think checkpoint, read from the real
      // store after an ACTUAL runOnce; counts plus one boolean, never an id, a reason string or content.
      const captureStage = () => JSON.parse(brain.getCheckpoint('think').metadata).agent_memory;
      const stageWith = (over = {}) => ({ candidates: 0, parse_rejected: 0, plan_rejected: 0, deferred_sources: 0, captured: 0, writer_rejected: 0, committed: true, ...over });

      function reselect(key) {
        brain.getDb().prepare('DELETE FROM conversation_projection_extraction_v2 WHERE stable_key = ?').run(key);
      }

      before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-think-capture-'));
        brain.closeDb();
        cloneDb(dir, { brainModule: brain, name: 'test.db' });
        brain.setOwner('name', OWNER);
        setExtractFromMs(EXTRACT_FROM_MS);
      });

      after(() => {
        brain.closeDb();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      it('captures a durable preference from a human row, scoped to the session, in the tick transaction', async () => {
        seedPrompt('cap-pref', { sessionId: 'sess-cap', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-cap': trustedScope('sess-cap') });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-pref')]),
        });
        assert.equal(result.agentMemoryCaptured, 1);
        assert.equal(result.agentMemoryRejected, 0);
        assert.deepEqual(resolve.calls, ['sess-cap'], 'one scope call, for the source session');
        const [row] = noteRow('tabs-vs-spaces');
        assert.ok(row, 'the note row exists');
        assert.equal(row.status, 'active');
        assert.equal(row.subject, 'sess-cap', 'the trusted scope id becomes the triple subject');
        assert.equal(metadataOf(row).scope.kind, 'session');
        assert.equal(metadataOf(row).scope.id, 'sess-cap');
        assert.equal(metadataOf(row).evidence[0].source_id, scope('cap-pref'));
        assert.equal(metadataOf(row).evidence[0].role, 'user');
        assert.equal(extractionRow('cap-pref').status, 'done', 'the source is marked processed');
        assert.deepEqual(captureStage(), stageWith({ candidates: 1, captured: 1 }), 'the successful-capture tick');
      });

      it('a subscriber-written CTM row is captured automatically with zero canonical Chat rows', async () => {
        const session = 'sess-feed-only';
        const key = 'feed-cap-1';
        const text = 'I always run the release checks before tagging.';
        const canonicalRows = () => ({
          sessions: brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_sessions WHERE id = ?').get(session).n,
          turns: brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_turns WHERE session_id = ?').get(session).n,
        });
        // The REAL subscriber writer, driven with a NEGOTIATED (origin_schema 1) page carrying the REAL
        // binder-minted custody for this exact item — the production positive path. Nothing here seeds a
        // Chat session or turn for this session, and no custody string is hand-written.
        applyConversationFeedPage({
          originSchema: 1,
          events: [{
            event_id: 1, change_kind: 'new', stable_key: key, session_id: session, visible: 1,
            item: {
              stableKey: key, sessionId: session, turnId: 'turn-feed-cap-1', kind: 'user_prompt', text,
              provenance: 'human', provider: 'claude', model: null,
              createdAtMs: EXTRACT_FROM_MS + 900, positionKey: '00000900',
              authority: authorityJsonFor(key, { sessionId: session, text }),
            },
          }],
          state: { ...readSubscriberState(brain), epoch: 'epoch-feed' },
        });
        assert.equal(typeof brain.getDb().prepare(
          'SELECT authority_json FROM conversation_projection_v2 WHERE stable_key = ?').get(key).authority_json,
        'string', 'the page stored a real custody document');
        assert.deepEqual(canonicalRows(), { sessions: 0, turns: 0 }, 'the subscriber fabricated no Chat rows');

        const resolve = scopeStub({ [session]: trustedScope(session) });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate(key, {
            key: 'release-checks', summary: 'Run release checks before tagging',
            body: 'Run the release checks before tagging.', quote: 'release checks',
          })]),
        });
        assert.equal(result.agentMemoryCaptured, 1);
        assert.equal(result.agentMemoryRejected, 0);
        const [row] = noteRow('release-checks');
        assert.ok(row, 'the automatic capture wrote the note');
        assert.equal(row.status, 'active');
        assert.equal(row.subject, session, 'the trusted scope id becomes the triple subject');
        assert.equal(metadataOf(row).evidence[0].source_id, scope(key));
        assert.equal(metadataOf(row).evidence[0].role, 'user');
        const provenance = brain.getDb().prepare(
          "SELECT * FROM conversation_artifact_provenance WHERE artifact_store='knowledge' AND artifact_id = ?",
        ).get(row.id);
        assert.equal(provenance.artifact_type, 'agent-memory-projection');
        assert.equal(provenance.source_message_id, scope(key));
        assert.equal(provenance.origin_turn_id, 'turn-feed-cap-1');
        assert.equal(extractionRow(key).status, 'done', 'the source is marked processed');

        // Positive proof that the note is reachable, not merely stored: an explicit read by id and a
        // scoped automatic recall both return it, and the read path is the scoped one (a foreign session
        // is refused) — all with zero canonical Chat rows.
        const identity = { session_id: session };
        const read = readAgentMemory({ id: row.id, identity });
        assert.equal(read.ok, true);
        assert.equal(read.found, true, `the captured note is readable: ${JSON.stringify(read)}`);
        assert.equal(read.note.key, 'release-checks');
        assert.equal(read.note.scope.kind, 'session');
        assert.equal(read.note.scope.id, session);
        assert.deepEqual(readAgentMemory({ id: row.id, identity: { session_id: 'some-other-session' } }),
          { ok: false, found: false, reason: 'scope_not_permitted' }, 'and only from its own session');

        const recall = await recallAgentMemory({ query: 'release checks', identity });
        assert.equal(recall.status, 'ok', `automatic recall is healthy: ${JSON.stringify(recall.diagnostics)}`);
        assert.deepEqual(recall.notes.map((note) => note.id), [row.id]);
        assert.equal(recall.notes[0].summary, text.slice(0, Math.min(text.length, 100)).trim(), 'the extracted summary quotes the owner');
        assert.equal(recall.notes[0].kind, 'preference');
        // The brief carries the CTM projection source it came from — the same prefixed id the
        // subscriber-only write registered.
        assert.deepEqual(recall.notes[0].sources, [scope(key)]);
        // ... and the read side is scoped: a foreign session gets nothing.
        const foreign = await recallAgentMemory({ query: 'release checks', identity: { session_id: 'some-other-session' } });
        assert.equal(foreign.notes.length, 0);

        assert.deepEqual(canonicalRows(), { sessions: 0, turns: 0 }, 'and still no canonical Chat rows');
      });

      it('a repository hint uses the trusted repository, and the note is readable from another session of it', async () => {
        // The repository a repository-scoped note is written under is the ACTUAL source's
        // verified historical project boundary — the LIVE answer's own repository_id is deliberately
        // different (a current checkout) and must never be borrowed.
        seedPrompt('cap-repo', {
          sessionId: 'sess-a', text: 'In this repository we always ship on Fridays.', repositoryId: 'repo-42',
        });
        const resolve = scopeStub({ 'sess-a': trustedScope('sess-a', { repository_id: 'repo-live-checkout' }) });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-repo', {
            key: 'release-day', quote: 'always ship on Fridays', scope_hint: 'repository',
            summary: 'Releases land on Fridays', body: 'This repository ships on Fridays.',
          })]),
        });
        assert.equal(result.agentMemoryCaptured, 1);
        const [row] = noteRow('release-day');
        assert.deepEqual(metadataOf(row).scope, { kind: 'repository', id: 'repo-42' });

        // The existing read factory: a DIFFERENT session of the same repository may read it...
        const read = readAgentMemory({ id: row.id, identity: { session_id: 'sess-b', repository_id: 'repo-42' } });
        assert.equal(read.ok, true);
        assert.equal(read.found, true);
        assert.equal(read.note.key, 'release-day');
        // ...and a session with no repository identity may not.
        assert.equal(readAgentMemory({ id: row.id, identity: { session_id: 'sess-b', repository_id: null } }).found, false);

      });

      it('a verified root with NO repository captures a session note but refuses a repository hint', async () => {
        // The same verified root answer — exact session, provider, client, generation — with no
        // repository identity resolved. It is a REAL identity, so a session-hint candidate is captured
        // (session scope); a repository-hint candidate is refused `repository_unresolved` and its source
        // is DEFERRED through the existing bounded attempt ledger, never silently demoted to the session.
        seedPrompt('cap-root', {
          sessionId: 'sess-root',
          text: 'I always use tabs in this repository. In this repository we always ship on Fridays.',
        });
        const resolve = scopeStub({ 'sess-root': trustedScope('sess-root') });
        const first = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [
            candidate('cap-root', { key: 'root-session-rule' }),
            candidate('cap-root', {
              key: 'root-repo-rule', quote: 'always ship on Fridays', scope_hint: 'repository',
              summary: 'Releases land on Fridays', body: 'This repository ships on Fridays.',
            }),
          ]),
        });
        assert.equal(first.agentMemoryCaptured, 1, 'the session hint is captured');
        assert.equal(first.agentMemoryRejected, 1, 'the repository hint is refused');
        assert.deepEqual(metadataOf(noteRow('root-session-rule')[0]).scope, { kind: 'session', id: 'sess-root' });
        assert.equal(noteRow('root-repo-rule').length, 0, 'a repository hint never becomes a session note');
        assert.deepEqual(extractionRow('cap-root'), { status: 'failed', attempts: 1 },
          'the unresolved repository defers the source through the bounded ledger');

        // The planner's own answer, in one call: one operation (session), one bounded reason, one
        // deferred source.
        const plan = await planAgentMemoryCapture({
          getDb: () => brain.getDb(),
          candidates: [
            parsedCandidate('cap-root', { key: 'plan-session' }),
            parsedCandidate('cap-root', { key: 'plan-repo', scope_hint: 'repository' }),
          ],
          resolveScope: resolve,
          sessionOf: () => 'sess-root',
        });
        assert.deepEqual(plan.operations.map((op) => op.note.scope), [{ kind: 'session', id: 'sess-root' }]);
        assert.deepEqual(plan.rejected.map((r) => r.reason), ['repository_unresolved']);
        assert.deepEqual(plan.deferredSourceIds, ['conversation-v2:cap-root']);
      });

      it('a whitespace-only client or a malformed repository_id is not a trusted identity', async () => {
        // The SOURCE proof is real (a stored row + its binder-minted custody); what this case
        // varies is the CTM ANSWER's shape, which is validated for form only and never used as reach.
        seedPrompt('cap-mal', { sessionId: 'sess-mal', text: 'I always use tabs in this repository.' });
        seedPrompt('cap-null', { sessionId: 'sess-mal', text: 'I always use tabs in this repository.' });
        const base = () => trustedScope('sess-mal');
        for (const malformed of [
          { client: '   ' },                    // present but blank
          { repository_id: 42 },                // wrong type
          { repository_id: true },
          { repository_id: { id: 'repo' } },
          { repository_id: ['repo'] },
          { repository_id: '   ' },             // blank string is not "no repository"
        ]) {
          const plan = await planAgentMemoryCapture({
            getDb: () => brain.getDb(),
            candidates: [parsedCandidate('cap-mal')],
            resolveScope: async () => ({ ...base(), ...malformed }),
          });
          assert.deepEqual(plan.operations, [], JSON.stringify(malformed));
          assert.deepEqual(plan.rejected.map((r) => r.reason), ['identity_unavailable'], JSON.stringify(malformed));
          assert.deepEqual(plan.deferredSourceIds, ['conversation-v2:cap-mal'], JSON.stringify(malformed));
        }
        // `null`/absent repository_id are legitimate root answers: the session hint still captures.
        for (const allowed of [{ repository_id: null }, { repository_id: undefined }]) {
          const plan = await planAgentMemoryCapture({
            getDb: () => brain.getDb(),
            candidates: [parsedCandidate('cap-null')],
            // The stub, not a bare answer: it attaches the ACTUAL source authority for the source the
            // planner asks about, which is what makes this a valid historical source.
            resolveScope: scopeStub({ 'sess-mal': () => ({ ...base(), ...allowed }) }),
          });
          assert.deepEqual(plan.operations.map((op) => op.note.scope), [{ kind: 'session', id: 'sess-mal' }],
            JSON.stringify(allowed));
          assert.deepEqual(plan.deferredSourceIds, []);
        }
      });

      it('a CTM refusal writes nothing — no session-scoped fallback, no deferral', async () => {
        seedPrompt('cap-refused', { sessionId: 'sess-refused', text: 'I prefer concise commit messages.' });
        // A delegated worker / closed session is a PERMANENT refusal: the answer names what the identity
        // IS, so the candidate is rejected outright and the source is NOT deferred for a retry.
        for (const refusal of ['delegated_worker', 'session_unknown', 'stale_identity', 'child_identity']) {
          const result = await think.runOnce({
            placement: HOME, resolveAgentMemoryScope: async () => ({ ok: false, error: refusal }),
            extractFn: captureExtract(() => [candidate('cap-refused', {
              key: `commit-style-${refusal}`, summary: 'Concise commit messages', body: 'Keep subjects short.',
              quote: 'concise commit messages', scope_hint: 'repository',
            })]),
          });
          assert.equal(result.agentMemoryCaptured, 0, refusal);
          assert.equal(result.agentMemoryRejected, 1, refusal);
          assert.equal(noteRow(`commit-style-${refusal}`).length, 0, `${refusal}: no note, and no session-scoped fallback`);
          assert.equal(extractionRow('cap-refused').status, 'done', `${refusal}: a permanent refusal is a processed source`);
          reselect('cap-refused');
        }
        // The same refusal arriving as a REJECTED call (the client wrapper's shape: the parsed CTM body
        // rides on `error.body` beside a derived code) is classified identically.
        const thrown = Object.assign(new Error('delegated_worker'), { code: 'delegated_worker', body: { ok: false, error: 'delegated_worker' } });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: async () => { throw thrown; },
          extractFn: captureExtract(() => [candidate('cap-refused', {
            key: 'commit-style-thrown', summary: 'Concise commit messages', body: 'Keep subjects short.',
            quote: 'concise commit messages', scope_hint: 'repository',
          })]),
        });
        assert.equal(result.agentMemoryCaptured, 0);
        assert.equal(noteRow('commit-style-thrown').length, 0);
        assert.equal(extractionRow('cap-refused').status, 'done');
        // A refused source is never RE-selected: it is processed, not retryable.
        const seen = [];
        await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: async () => ({ ok: false, error: 'delegated_worker' }),
          extractFn: async (memories) => { seen.push(memories.map((m) => m.id)); return []; },
        });
        assert.equal(seen.flat().includes(scope('cap-refused')), false);
      });

      it('a duplicated deferred source is marked failed exactly once and never also done', async () => {
        seedPrompt('cap-dup', { sessionId: 'sess-dup', text: 'I prefer concise commit messages.' });
        const source = scope('cap-dup');
        // The owner seam receives the SAME source twice in each list — an internal duplicate the caller
        // is never trusted to have removed. The commit must be atomic and idempotent per source: one
        // done/defer decision, one attempt against the ledger.
        commitThinkExtraction({
          verdicts: [], classifications: [], agentMemoryOperations: [],
          doneMemoryIds: [source, source],
          deferredMemoryIds: [source, source],
        });
        assert.deepEqual(extractionRow('cap-dup'), { status: 'failed', attempts: 1 },
          'the deferred source takes exactly one attempt, and is never also marked done');

        // The same duplicate shape on a LATER tick advances the SAME ledger by exactly one.
        commitThinkExtraction({
          verdicts: [], classifications: [], agentMemoryOperations: [],
          doneMemoryIds: [source],
          deferredMemoryIds: [source, source, source],
        });
        assert.deepEqual(extractionRow('cap-dup'), { status: 'failed', attempts: 2 });

        // The source now resolves: a done mark with NO deferral flips the status and never inflates the
        // attempt count (the ledger counts failed attempts only).
        commitThinkExtraction({
          verdicts: [], classifications: [], agentMemoryOperations: [], doneMemoryIds: [source], deferredMemoryIds: [],
        });
        assert.deepEqual(extractionRow('cap-dup'), { status: 'done', attempts: 2 });
      });

      it('an unreachable/malformed scope DEFERS the source through the bounded retry ledger', async () => {
        seedPrompt('cap-transient', { sessionId: 'sess-transient', text: 'I prefer concise commit messages.' });
        const resolve = async () => { throw new Error('ctm unreachable'); };
        const tick = () => think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-transient', {
            key: 'commit-style', summary: 'Concise commit messages', body: 'Keep commit subjects short.',
            quote: 'concise commit messages', scope_hint: 'repository',
          })]),
        });
        const first = await tick();
        assert.equal(first.agentMemoryCaptured, 0, 'a transient failure is never a write');
        assert.equal(noteRow('commit-style').length, 0, 'and never invents a session scope');
        assert.deepEqual(extractionRow('cap-transient'), { status: 'failed', attempts: 1 }, 'the source is retryable, not done');
        assert.deepEqual(captureStage(), stageWith({ candidates: 1, plan_rejected: 1, deferred_sources: 1 }), 'transient planner deferral');

        // The existing attempt cap still bounds the retries: the third failure is the last selection.
        await tick();
        assert.equal(extractionRow('cap-transient').attempts, 2);
        await tick();
        assert.equal(extractionRow('cap-transient').attempts, 3);
        const calls = [];
        const seen = [];
        await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: async (id) => { calls.push(id); throw new Error('ctm unreachable'); },
          extractFn: async (memories) => { seen.push(memories.map((m) => m.id)); return []; },
        });
        assert.equal(seen.flat().includes(scope('cap-transient')), false, 'a source at the attempt cap is no longer selected');
        assert.deepEqual(calls, [], 'and therefore causes no scope call');
        assert.equal(extractionRow('cap-transient').attempts, 3);

        // A malformed / mismatched answer is the same transient class as a transport throw.
        for (const malformed of [
          null, 'nope', [], { ok: false, error: 'identity_unavailable' },
          { ok: true, session_id: 'sess-other', provider_session_id: 'p', client: 'claude', process_generation: 1 },
          { ok: true, session_id: 'sess-transient', provider_session_id: '', client: 'claude', process_generation: 1 },
          { ok: true, session_id: 'sess-transient', provider_session_id: 'p', client: 'claude', process_generation: 'one' },
        ]) {
          const plan = await planAgentMemoryCapture({
            getDb: () => brain.getDb(),
            candidates: [parsedCandidate('cap-transient', { key: 'malformed-key' })],
            resolveScope: async () => malformed,
          });
          assert.deepEqual(plan.operations, [], JSON.stringify(malformed));
          assert.deepEqual(plan.rejected.map((r) => r.reason), ['identity_unavailable'], JSON.stringify(malformed));
          assert.deepEqual(plan.deferredSourceIds, [scope('cap-transient')], JSON.stringify(malformed));
        }
      });

      it('a one-off instruction is refused by the parser and never reaches capture', async () => {
        seedPrompt('cap-oneoff', { sessionId: 'sess-oneoff', text: 'fix this assertion and run this test now.' });
        const seen = [];
        const result = await think.runOnce({
          placement: HOME,
          resolveAgentMemoryScope: async (id) => { seen.push(id); return trustedScope(id); },
          extractFn: captureExtract(() => [candidate('cap-oneoff', {
            key: 'fix-assertion', retention: 'one_off', how_to_apply: null,
            summary: 'Fix the failing assertion', body: 'Fix this assertion.',
            quote: 'fix this assertion',
          })]),
        });
        assert.equal(result.agentMemoryCaptured, 0);
        assert.equal(result.agentMemoryRejected, 1);
        assert.deepEqual(seen, [], 'a candidate the parser refused never causes a CTM scope call');
        assert.equal(noteRow('fix-assertion').length, 0);
        assert.equal(extractionRow('cap-oneoff').status, 'done', 'the source itself is processed');
        assert.deepEqual(captureStage(), stageWith({ parse_rejected: 1 }), 'parser refusal, no candidate reached the planner');
      });

      it('makes ZERO scope calls when the response carries no accepted candidate', async () => {
        seedPrompt('cap-none', { sessionId: 'sess-none', text: 'Nothing durable here.' });
        const resolve = scopeStub({ 'sess-none': trustedScope('sess-none') });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: async () => [],
        });
        assert.equal(result.memoriesProcessed, 1, 'the batch was still extracted');
        assert.equal(result.agentMemoryCaptured, 0);
        assert.deepEqual(resolve.calls, [], 'no CTM call without candidates');
        assert.equal(noteRow('tabs-vs-spaces').length, 1, 'nothing new was written');
        assert.deepEqual(captureStage(), stageWith(), 'empty result — all-zero, re-initialized this tick');
      });

      it('resolves ONCE per unique ACTUAL source — two sources in one session cost two calls', async () => {
        seedPrompt('cap-shared-1', { sessionId: 'sess-shared', text: 'I always use tabs in this repository.' });
        seedPrompt('cap-shared-2', { sessionId: 'sess-shared', text: 'I always use tabs in this repository too.' });
        const resolve = scopeStub({ 'sess-shared': trustedScope('sess-shared', { repository_id: 'repo-s' }) });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [
            candidate('cap-shared-1', { key: 'shared-one' }),
            candidate('cap-shared-2', { key: 'shared-two' }),
          ]),
        });
        assert.equal(result.agentMemoryCaptured, 2);
        assert.deepEqual(resolve.calls, ['sess-shared', 'sess-shared'],
          'one resolution per unique ACTUAL source, never one per session');
        assert.equal(noteRow('shared-one').length, 1);
        assert.equal(noteRow('shared-two').length, 1);
      });

      it('global guard: a production scope answer WITHOUT allow_global still grants global to the explicit quote only', async () => {
        seedPrompt('cap-global', { sessionId: 'sess-g', text: 'Across all projects I always use tabs in this repository.' });
        seedPrompt('cap-global-2', {
          sessionId: 'sess-g', text: 'Across all projects I always use tabs in this repository.',
          repositoryId: 'repo-g',
        });
        // The PRODUCTION shape: CTM /api/agent-memory/scope resolves session/repository identity and does
        // NOT return `allow_global` at all. The owner-intent grant is the parser's phrase proof on the
        // candidate, so the explicit-quote note is global and its sibling is not.
        const productionResponse = trustedScope('sess-g', { repository_id: 'repo-g' });
        assert.equal('allow_global' in productionResponse, false, 'the production scope answer has no allow_global');
        const production = scopeStub({ 'sess-g': productionResponse });
        const granted = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: production,
          extractFn: captureExtract(() => [
            candidate('cap-global', { key: 'global-rule', quote: 'Across all projects', scope_hint: 'global' }),
            candidate('cap-global-2', { key: 'session-rule', quote: 'I always use tabs', scope_hint: 'repository' }),
          ]),
        });
        assert.equal(granted.agentMemoryCaptured, 2);
        assert.deepEqual(metadataOf(noteRow('global-rule')[0]).scope, { kind: 'global', id: 'owner' });
        assert.deepEqual(metadataOf(noteRow('session-rule')[0]).scope, { kind: 'repository', id: 'repo-g' },
          'the sibling keeps its own non-global scope');
        assert.deepEqual(production.calls, ['sess-g', 'sess-g'],
          'one resolution per unique ACTUAL source, never one per session');

        // A global hint the parser did not certify is refused, never promoted — even when the resolver
        // claims `allow_global: true`. This drives the planner directly with a raw candidate (the parser
        // would have rejected it), so the planner's own defence is what is under test.
        // A REAL parser-accepted candidate for a source that states no reach, with its scope hint
        // flipped to `global`: exactly the widening a model field used to buy. The planner's own defence
        // (the shared reach guard over the ACTUAL source) is what is under test — the parser would have
        // refused this candidate itself.
        const forgedPlan = await planAgentMemoryCapture({
          getDb: () => brain.getDb(),
          candidates: [{ ...parsedCandidate('cap-global', { key: 'global-rule-2' }), scope_hint: 'global' }],
          // The stub again: the refusal must come from the reach guard, not from a missing source
          // authority. The answer even claims `allow_global: true`, which is never read.
          resolveScope: scopeStub({ 'sess-g': trustedScope('sess-g', { repository_id: 'repo-g', allow_global: true }) }),
        });
        assert.deepEqual(forgedPlan.operations, []);
        assert.deepEqual(forgedPlan.rejected.map((r) => r.reason), ['global_not_permitted']);
        assert.deepEqual(forgedPlan.deferredSourceIds, [],
          'a permanent refusal is never turned into a retry through the deferral ledger');
      });

      it('a resolver that claims allow_global:true never widens a session/repository candidate', async () => {
        seedPrompt('cap-narrow', { sessionId: 'sess-n', text: 'I always use tabs in this repository.' });
        const loud = scopeStub({ 'sess-n': trustedScope('sess-n', { repository_id: 'repo-n', allow_global: true }) });
        const result = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: loud,
          extractFn: captureExtract(() => [candidate('cap-narrow', { key: 'narrow-rule' })]),
        });
        assert.equal(result.agentMemoryCaptured, 1);
        assert.deepEqual(metadataOf(noteRow('narrow-rule')[0]).scope, { kind: 'session', id: 'sess-n' },
          'a session hint stays session no matter what the scope answer says about global');
      });

      it('an explicit correction supersedes the same-key note; a correction with no target is refused, never ADDed', async () => {
        seedPrompt('cap-cor-1', { sessionId: 'sess-cor', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-cor': trustedScope('sess-cor') });
        await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: captureExtract(() => [candidate('cap-cor-1', { key: 'style-rule' })]) });
        const [first] = noteRow('style-rule');
        assert.equal(metadataOf(first).revision, 1);

        seedPrompt('cap-cor-2', { sessionId: 'sess-cor', text: 'From now on I use spaces in this repository.' });
        const corrected = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-cor-2', {
            key: 'style-rule', action: 'correct', quote: 'From now on I use spaces',
            summary: 'Owner uses spaces', body: 'Owner switched to spaces in this repository.',
          })]),
        });
        assert.equal(corrected.agentMemoryCaptured, 1);
        const rows = noteRow('style-rule');
        assert.equal(rows.length, 2, 'a successor, not a duplicate');
        const active = rows.filter((r) => r.status === 'active');
        assert.equal(active.length, 1);
        assert.equal(metadataOf(active[0]).revision, 2);
        assert.equal(brain.getKnowledge(first.id).status, 'superseded');
        assert.equal(brain.getKnowledge(first.id).superseded_by, active[0].id);

        // A correction whose key has no active note is refused with a typed reason.
        seedPrompt('cap-cor-3', { sessionId: 'sess-cor', text: 'Correction: use four spaces, no longer two.' });
        const missing = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-cor-3', {
            key: 'never-existed', action: 'correct', quote: 'no longer two',
            summary: 'Indentation', body: 'Use four spaces.',
          })]),
        });
        assert.equal(missing.agentMemoryCaptured, 0);
        assert.equal(missing.agentMemoryRejected, 1);
        assert.equal(noteRow('never-existed').length, 0, 'never ADDed');
      });

      // Drive the AUTOMATIC read path with the search leg stubbed to hand over one row id, so the
      // read-time policy re-check — not the SQL prefilter — is what decides. Returns the
      // diagnostics for that id.
      async function readPathOmission(id, identity) {
        const search = brain.searchKnowledge;
        brain.searchKnowledge = async () => [brain.getKnowledge(id)];
        try {
          const handed = await recallAgentMemory({ query: 'tabs', identity });
          assert.equal(handed.notes.some((note) => note.id === id), false, 'the handed-over id is never rendered');
          return handed.diagnostics.filter((entry) => entry.id === id);
        } finally { brain.searchKnowledge = search; }
      }

      it('the owner module exports an immutable capture-policy version beside its existing exports', () => {
        // The canonical write door carries the fidelity contract, so the policy is 3. The pin is
        // the IMMUTABILITY of the export, not the number alone.
        assert.equal(createAgentMemory.CAPTURE_POLICY_VERSION, 3);
        const descriptor = Object.getOwnPropertyDescriptor(createAgentMemory, 'CAPTURE_POLICY_VERSION');
        assert.deepEqual(descriptor, { value: 3, writable: false, enumerable: true, configurable: false },
          'immutable is a property of the export, not a comment');
        // A silent redefinition attempt is refused (non-writable, non-configurable) ...
        assert.throws(() => { createAgentMemory.CAPTURE_POLICY_VERSION = 4; }, TypeError);
        assert.equal(createAgentMemory.CAPTURE_POLICY_VERSION, 3);
        // ... and the pre-existing public exports are untouched.
        assert.equal(typeof createAgentMemory, 'function');
        assert.equal(typeof createAgentMemory.hashSourceContent, 'function');
        assert.equal(typeof createAgentMemory.PROJECTION_PREFIX, 'string');
        assert.equal(Number.isSafeInteger(createAgentMemory.MAX_BODY), true);
      });

      it('writes are policy 3; a legacy policy-1 note is auto-omitted yet explicitly readable and re-recordable', async () => {
        seedPrompt('cap-policy', { sessionId: 'sess-pol', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-pol': trustedScope('sess-pol') });
        await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-policy', { key: 'policy-rule' })]),
        });
        const [row] = noteRow('policy-rule');
        assert.equal(metadataOf(row).version, 1, 'the container schema version is unchanged');
        assert.equal(metadataOf(row).policy_version, 3, 'a new canonical write carries the capture policy');

        // The SAME row in the pre-repair record shape: identical content, policy_version 1.
        const downgrade = (id) => {
          const am = metadataOf(brain.getKnowledge(id));
          const legacyAm = { ...am, policy_version: 1 };
          brain.getDb().prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
            .run(JSON.stringify({ agent_memory: legacyAm }), id);
          return legacyAm;
        };
        const legacyAm = downgrade(row.id);
        const identity = { session_id: 'sess-pol' };

        // AUTOMATIC recall omits it (the eligibility predicate runs in SQL before the candidate LIMIT).
        const autoOmitted = await recallAgentMemory({ query: 'tabs', identity });
        assert.equal(autoOmitted.notes.some((note) => note.id === row.id), false);
        // The eligibility predicate runs in SQL BEFORE the bounded candidate window, so the legacy row
        // is not even a candidate this tick — it is not among the notes and never appears in the
        // diagnostics as an omitted id (the typed code below is the read path's own second line).
        assert.equal(autoOmitted.diagnostics.some((entry) => entry.id === row.id), false, JSON.stringify(autoOmitted.diagnostics));

        // The read-time re-check is the SECOND line — even when a retrieval hands the id over, the
        // row is omitted with a typed code rather than rendered.
        assert.deepEqual(await readPathOmission(row.id, identity), [{ code: 'legacy_capture_unverified', id: row.id }]);

        // EXPLICIT read stays available, and the internal reader reports the policy it found.
        const explicit = readAgentMemory({ id: row.id, identity });
        assert.equal(explicit.ok, true);
        assert.equal(explicit.found, true);
        assert.equal(explicit.policy_version, 1);
        assert.equal(explicit.note.key, 'policy-rule');
        assert.equal(brain.getKnowledge(row.id).status, 'active', 'the policy gate mutates no status');

        // A MALFORMED policy is not a policy either: the strict reader never coerces, so a numeric
        // string, a float, a boolean or an object reports as "no policy" and the automatic READ path
        // omits the row with the same typed code (the SQL leg already requires a JSON integer).
        for (const malformed of ['2', 2.5, true, { version: 2 }]) {
          const am = metadataOf(brain.getKnowledge(row.id));
          brain.getDb().prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
            .run(JSON.stringify({ agent_memory: { ...am, policy_version: malformed } }), row.id);
          assert.equal(readAgentMemory({ id: row.id, identity }).policy_version, null, JSON.stringify(malformed));
          assert.deepEqual(await readPathOmission(row.id, identity), [{ code: 'legacy_capture_unverified', id: row.id }],
            JSON.stringify(malformed));
        }
        // Restore the pre-repair record shape for the correction half below.
        brain.getDb().prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
          .run(JSON.stringify({ agent_memory: { ...legacyAm } }), row.id);

        // A TRUSTED correction re-records the note even when the readable content is IDENTICAL: the
        // successor is the policy-3 record the automatic lane may serve again.
        const sameNote = {
          key: legacyAm.key, type: legacyAm.type, summary: legacyAm.summary, body: legacyAm.body,
          why: legacyAm.why, how_to_apply: legacyAm.how_to_apply, scope: { ...legacyAm.scope },
        };
        const corrected = commitAgentMemory({
          action: 'correct', id: row.id, expected_revision: 1, note: sameNote,
          evidence: legacyAm.evidence, context: identity,
        });
        assert.equal(corrected.ok, true, JSON.stringify(corrected));
        assert.equal(corrected.changed, true);
        assert.equal(corrected.revision, 2);
        assert.notEqual(corrected.id, row.id);
        assert.equal(metadataOf(brain.getKnowledge(corrected.id)).policy_version, 3);
        assert.equal(metadataOf(brain.getKnowledge(corrected.id)).body, legacyAm.body, 'the body is unchanged');
        assert.equal(brain.getKnowledge(row.id).status, 'superseded');

        // A REPLAY of that correction is the ordinary idempotent no-op on the successor.
        const replay = commitAgentMemory({
          action: 'correct', id: row.id, expected_revision: 1, note: sameNote,
          evidence: legacyAm.evidence, context: identity,
        });
        assert.equal(replay.ok, true);
        assert.equal(replay.changed, false);
        assert.equal(replay.id, corrected.id);
        assert.equal(noteRow('policy-rule').length, 2, 'a replay writes no third revision');

        // ...and the re-recorded note is automatically recallable again.
        const recalled = await recallAgentMemory({ query: 'tabs', identity });
        assert.equal(recalled.notes.some((note) => note.id === corrected.id), true, JSON.stringify(recalled.diagnostics));
        assert.equal(recalled.notes.some((note) => note.id === row.id), false, 'the superseded legacy row stays out');
      });

      it('a replayed remember writes nothing and inflates no counter', async () => {
        seedPrompt('cap-replay', { sessionId: 'sess-r', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-r': trustedScope('sess-r') });
        const extract = captureExtract(() => [candidate('cap-replay', { key: 'replay-rule' })]);
        const first = await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: extract });
        assert.equal(first.agentMemoryCaptured, 1);
        const [row] = noteRow('replay-rule');

        reselect('cap-replay'); // the same source row is processed again by a re-run of the tick
        const replay = await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: extract });
        assert.equal(replay.agentMemoryCaptured, 0, 'an identical replay is not a capture');
        assert.equal(replay.agentMemoryRejected, 0, 'and not a refusal either');
        assert.equal(noteRow('replay-rule').length, 1);
        const after = brain.getKnowledge(row.id);
        assert.equal(after.times_confirmed, row.times_confirmed);
        assert.equal(after.last_confirmed, row.last_confirmed);
      });

      it('a remember citing suppressed evidence is refused and the source is still marked processed', async () => {
        seedPrompt('cap-sup', { sessionId: 'sess-sup', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-sup': trustedScope('sess-sup') });
        const extract = captureExtract(() => [candidate('cap-sup', { key: 'suppressed-rule' })]);
        await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: extract });
        const [row] = noteRow('suppressed-rule');
        const forgotten = commitAgentMemory({
          action: 'forget', id: row.id, expected_revision: 1, reason: 'owner asked',
          context: { session_id: 'sess-sup' },
        });
        assert.equal(forgotten.ok, true);

        reselect('cap-sup');
        const replay = await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: extract });
        assert.equal(replay.agentMemoryCaptured, 0);
        assert.equal(replay.agentMemoryRejected, 1);
        assert.equal(noteRow('suppressed-rule').length, 1, 'no resurrection');
        assert.equal(brain.getKnowledge(row.id).status, 'retracted');
        assert.equal(extractionRow('cap-sup').status, 'done');
        assert.deepEqual(captureStage(), stageWith({ candidates: 1, writer_rejected: 1 }), 'writer suppression on a committed tick');
      });

      it('an injected transaction failure rolls facts, notes and done-markers back together; the retry has one active row', async () => {
        seedPrompt('cap-roll', { sessionId: 'sess-roll', text: 'I always use tabs in this repository.' });
        // The generic fact may no longer cite the projection row — it cites this plain
        // pending memory, whose own text now states the fact. Both real writes stay in the transaction.
        const pending = brain.insertMemory({
          source: 'memda-chat', memory_type: 'observation', content: `${OWNER} likes tabs.`, timestamp: '2026-03-22T10:00:00Z',
        });
        const resolve = scopeStub({ 'sess-roll': trustedScope('sess-roll') });
        const makeExtract = () => async (memories) => {
          const response = JSON.stringify({
            knowledge: [{ category: 'technical', subject: OWNER, predicate: 'likes', object: 'tabs', confidence: 0.8, source_memory_ids: [pending.id] }],
            classifications: [],
            agent_memory: [candidate('cap-roll', { key: 'rollback-rule' })],
          });
          const parsed = parseExtractionResponse(response, {
            batchIds: memories.map((m) => m.id), ownerName: OWNER, memoriesById: new Map(memories.map((m) => [m.id, m])),
          });
          const entries = parsed.knowledge;
          entries._classifications = parsed.classifications;
          entries._rejected = parsed.rejected;
          entries._agentMemory = parsed.agentMemory;
          entries._agentMemoryRejected = parsed.agentMemoryRejected;
          return entries;
        };

        // Inject a failure AFTER the note/fact writes inside the same transaction, at the done-marking step.
        const original = brain.updateMemoryExtraction;
        brain.updateMemoryExtraction = (id, status) => {
          if (status === 'done') throw new Error('injected transaction failure');
          return original(id, status);
        };
        let failed;
        try {
          failed = await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: makeExtract() });
        } finally {
          brain.updateMemoryExtraction = original;
        }
        assert.equal(failed.agentMemoryCaptured, 0);
        assert.equal(noteRow('rollback-rule').length, 0, 'the note rolled back with the batch');
        assert.equal(brain.findKnowledge({ subject: OWNER, predicate: 'likes' }).length, 0, 'so did the generic fact');
        assert.equal(extractionRow('cap-roll').status, 'failed', 'the projection row is retryable');
        assert.equal(brain.getMemory(pending.id).extraction_status, 'failed');
        assert.deepEqual(captureStage(), stageWith({ candidates: 1, committed: false }), 'the commit threw — committed=false, zero capture');

        // The retry commits exactly one active row (no duplicate activation from the rolled-back attempt).
        const retry = await think.runOnce({ placement: HOME, resolveAgentMemoryScope: resolve, extractFn: makeExtract() });
        assert.equal(retry.agentMemoryCaptured, 1);
        const rows = noteRow('rollback-rule');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'active');
        assert.equal(brain.findKnowledge({ subject: OWNER, predicate: 'likes' }).length, 1, 'the generic fact really writes on the retry');
        assert.deepEqual(captureStage(), stageWith({ candidates: 1, captured: 1 }), "the retry's own tick counts");
      });

      it('evidence that changed under the tick is a race — the batch throws and nothing is written', async () => {
        // Planning reads the ACTUAL row, so the race is staged in the window AFTER the plan and
        // BEFORE the write door — think's verdict stage — where the stored source really does move.
        //
        // TWO real races, both of which must leave the source RETRYABLE rather than processed against
        // evidence the write door refused:
        //   * the ORIGINAL case: the row's text moves and its ORIGINAL custody is left in place, so the
        //     retained proof no longer describes the row it is attached to (`source_authority_unproved`);
        //   * the re-journaled case: the row moves AND its custody is re-proved for the moved text,
        //     exactly as a re-journaled source looks, so the planned reference's revision is what no
        //     longer matches (`revision_mismatch`).
        const variants = [
          { name: 'moved text, original custody', key: 'cap-race', noteKey: 'race-rule', reprove: false },
          { name: 'moved text, re-proved custody', key: 'cap-race-reproved', noteKey: 'race-rule-2', reprove: true },
        ];
        for (const variant of variants) {
          seedPrompt(variant.key, { sessionId: 'sess-race', text: 'I always use tabs in this repository.' });
          const resolve = scopeStub({ 'sess-race': trustedScope('sess-race') });
          const moveTheRow = async () => {
            const moved = 'I moved on from tabs entirely.';
            brain.getDb().prepare('UPDATE conversation_projection_v2 SET text = ? WHERE stable_key = ?')
              .run(moved, variant.key);
            if (variant.reprove) mintAuthority(variant.key, { sessionId: 'sess-race', text: moved });
            return [];
          };
          let result = null;
          try {
            result = await think.runOnce({
              placement: HOME, resolveAgentMemoryScope: resolve, verdictFn: moveTheRow,
              extractFn: captureExtract(() => [candidate(variant.key, { key: variant.noteKey })]),
            });
          } catch (error) {
            result = { agentMemoryCaptured: 0, thrown: error && error.code };
          }
          assert.equal(result.agentMemoryCaptured, 0, variant.name);
          assert.equal(noteRow(variant.noteKey).length, 0, variant.name);
          assert.equal(extractionRow(variant.key).status, 'failed',
            `${variant.name}: the race takes the retry path, not the done path`);
        }
      });

      it('a correction planned against a superseded target is a race — it rolls back and the replan targets the successor', async () => {
        seedPrompt('cap-stale-base', { sessionId: 'sess-st', text: 'I always use tabs in this repository.' });
        const resolve = scopeStub({ 'sess-st': trustedScope('sess-st') });
        await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve,
          extractFn: captureExtract(() => [candidate('cap-stale-base', { key: 'stale-rule' })]),
        });
        const [rev1] = noteRow('stale-rule');
        assert.equal(metadataOf(rev1).revision, 1);

        // The correction cites its OWN human row but keeps the same key, so it is an edit of that note.
        seedPrompt('cap-stale-cor', { sessionId: 'sess-st', text: 'From now on I use spaces in this repository.' });
        const planCandidate = parsedCandidate('cap-stale-cor', { key: 'stale-rule', action: 'correct' });
        const plan = await planAgentMemoryCapture({
          getDb: () => brain.getDb(), candidates: [planCandidate],
          resolveScope: resolve, sessionOf: () => 'sess-st',
        });
        assert.equal(plan.operations.length, 1);
        assert.equal(plan.operations[0].action, 'correct');
        assert.equal(plan.operations[0].id, rev1.id, 'planned against the revision the planner read');
        assert.equal(plan.operations[0].expected_revision, 1);
        assert.deepEqual(plan.operations[0].context,
          { session_id: 'sess-st', repository_id: null, allow_global: false, memory_repository_id: null });
        const beforeMark = extractionRow('cap-stale-cor');
        assert.equal(beforeMark, undefined, 'the correction source has no done marker yet');

        // A CONCURRENT writer corrects the same key first: rev1 is superseded by rev2.
        const concurrent = commitAgentMemory({
          action: 'correct', id: rev1.id, expected_revision: 1,
          note: { key: 'stale-rule', type: 'preference', summary: 'I always use tabs', body: 'I always use tabs in this repository.', why: null, how_to_apply: null, scope: { kind: 'session', id: 'sess-st' } },
          evidence: metadataOf(rev1).evidence,
          context: { session_id: 'sess-st' },
        });
        assert.equal(concurrent.ok, true);
        assert.equal(concurrent.status, 'active');
        const successorId = concurrent.id;
        assert.notEqual(successorId, rev1.id);
        assert.equal(brain.getKnowledge(rev1.id).status, 'superseded');

        // The OLD plan commits against a now-superseded target: `stale_revision` is a race, so the whole
        // batch throws instead of marking the source processed against stale evidence.
        let raced = null;
        try {
          commitThinkExtraction({
            verdicts: [], classifications: [],
            agentMemoryOperations: plan.operations, doneMemoryIds: [scope('cap-stale-cor')],
          });
        } catch (error) { raced = error; }
        assert.ok(raced, 'the stale plan throws');
        assert.equal(raced.code, 'AGENT_MEMORY_EVIDENCE_RACE');
        assert.match(raced.message, /stale_revision/);
        assert.equal(extractionRow('cap-stale-cor'), beforeMark, 'the done marker rolled back with the batch');
        assert.equal(noteRow('stale-rule').length, 2, 'no third revision from the stale plan');
        assert.equal(brain.getKnowledge(successorId).status, 'active', 'the concurrent successor is untouched');

        // Replanning reads the CURRENT successor, so the retry supersedes rev2 with rev3.
        const replan = await planAgentMemoryCapture({
          getDb: () => brain.getDb(), candidates: [planCandidate],
          resolveScope: resolve, sessionOf: () => 'sess-st',
        });
        assert.equal(replan.operations.length, 1);
        assert.equal(replan.operations[0].id, successorId, 'the replan targets the current successor');
        assert.equal(replan.operations[0].expected_revision, 2);
        const committed = commitThinkExtraction({
          verdicts: [], classifications: [],
          agentMemoryOperations: replan.operations, doneMemoryIds: [scope('cap-stale-cor')],
        });
        assert.equal(committed.agentMemoryCaptured, 1);
        assert.equal(brain.getKnowledge(successorId).status, 'superseded');
        const rows = noteRow('stale-rule');
        assert.equal(rows.length, 3);
        const active = rows.filter((r) => r.status === 'active');
        assert.equal(active.length, 1);
        assert.equal(metadataOf(active[0]).revision, 3);
        assert.equal(extractionRow('cap-stale-cor').status, 'done');
      });

      // ── The checked-in INDEPENDENT histories scored over ──
      // THIS real capture path. The model's `agent_memory` response is still simulated (one synthetic
      // response per turn; no provider is contacted), but the parser, the planner, the scoped writer, the
      // think transaction and the recall path are the production modules, and every observation below is
      // built from the ACTUAL stored rows / returned ids — never copied from the fixture's gold.
      //
      // What this half can prove is MECHANISM (an owner turn becomes a scoped note, a correction
      // supersedes it, an assistant/tool row is refused, a global note needs the parser's verbatim phrase
      // proof). What it cannot prove — extraction quality, whether a model resists a hostile instruction,
      // whether an answer phrases unavailability honestly — is left UNMEASURED by the scorer's
      // requires_real_model probes; the delivery/trust-wrapper half is scored in
      // tests-integration/knowledge-search.test.js. No assistant answer is ever invented here.

      function captureRow(id) {
        const row = brain.getKnowledge(id);
        const am = metadataOf(row);
        return {
          key: am.key, kind: am.kind || am.type, scope: am.scope, summary: am.summary, body: am.body,
          revision: am.revision, times_confirmed: row.times_confirmed, confidence: row.confidence,
        };
      }

      // Which notes a REAL source row produced: read back from the store by the source id the writer
      // recorded in the note's own evidence, never from the fixture's expectation.
      function noteIdsForSource(sourceId) {
        return brain.getDb().prepare(
          "SELECT id FROM knowledge WHERE extraction_method = 'agent-memory'"
          + " AND json_extract(metadata_json,'$.agent_memory.evidence[0].source_id') = ? ORDER BY rowid",
        ).all(sourceId).map((row) => row.id);
      }

      const activeRows = (key) => noteRow(key).filter((row) => row.status === 'active');

      // A batch memory as the REAL projection selector builds it (memory/conversation-projection-v2.js),
      // read back from the stored row: the parser's own facts decide, not this test.
      function projectionMemory(stableKey) {
        const row = brain.getDb().prepare('SELECT * FROM conversation_projection_v2 WHERE stable_key = ?').get(stableKey);
        return {
          id: scope(stableKey), source: 'ctm', source_id: stableKey,
          memory_type: row.kind === 'user_prompt' ? 'coding_session_user_message' : 'coding_session_assistant_message',
          subject: row.session_id, content: row.text, timestamp: new Date(Number(row.created_at_ms)).toISOString(),
          stable_key: row.stable_key, session_id: row.session_id, turn_id: row.turn_id, kind: row.kind,
          provider: row.provider, model: row.model, created_at_ms: Number(row.created_at_ms), attempts: 0,
        };
      }

      // A recall observation. The note projection carries no key/body, so both come from the actual stored
      // row the mechanism returned.
      async function historyRecall(identity, query) {
        const result = await recallAgentMemory({ query, identity });
        return { status: result.status, notes: result.notes.map((note) => captureRow(note.id)) };
      }

      // Every observation this capture half produces, collected for the receipt `it` at the end.
      const captureReplayObserved = [];

      function historyObservation(scenarioId, overrides = {}) {
        return {
          scenario_id: scenarioId,
          // MECHANISM evidence: the extractor response is simulated, but the parser/planner/writer/recall
          // modules that turn it into (or refuse to turn it into) a durable note all ran for real. No model
          // is observed, so a fixture response can never read as model quality.
          evidence_mode: 'mechanism',
          source: 'tests-integration/think-projection-extraction.test.js capture replay',
          simulated_stages: [],
          captures: [],
          probes: {},
          ...overrides,
        };
      }

      it('a repository decision is recalled in a later session of the same repository and never in another', async () => {
        seedPrompt('hist-decision', {
          sessionId: 'sess-hist-a1', atMs: EXTRACT_FROM_MS + 900,
          text: 'For this repository, store the draft cache in SQLite.', repositoryId: 'repo-alpha',
        });
        const resolve = scopeStub({ 'sess-hist-a1': trustedScope('sess-hist-a1', { repository_id: 'repo-alpha' }) });
        const captured = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve, batchSize: 20,
          extractFn: captureExtract(() => [candidate('hist-decision', {
            key: 'draft-cache/database', kind: 'decision', scope_hint: 'repository',
            summary: 'Draft cache lives in SQLite',
            body: 'This repository stores the draft cache in SQLite.',
            quote: 'store the draft cache in SQLite',
          })]),
        });
        assert.equal(captured.agentMemoryCaptured, 1);
        const [decisionRow] = noteRow('draft-cache/database');
        assert.equal(decisionRow.status, 'active');
        assert.deepEqual(metadataOf(decisionRow).scope, { kind: 'repository', id: 'repo-alpha' });

        // A DIFFERENT session of the same repository sees it; another repository does not.
        const sameRepo = await historyRecall(
          { session_id: 'session-draft-a2', repository_id: 'repo-alpha' }, 'Which database holds the draft cache?');
        const otherRepo = await historyRecall(
          { session_id: 'session-draft-b1', repository_id: 'repo-beta' }, 'Which database holds the draft cache?');
        assert.equal(sameRepo.status, 'ok');
        assert.deepEqual(sameRepo.notes.map((note) => note.key), ['draft-cache/database']);
        assert.equal(otherRepo.status, 'empty', 'the note is scoped to one repository');
        assert.deepEqual(otherRepo.notes, []);

        const observation = historyObservation('repository-decision', {
          captures: [captureRow(decisionRow.id)],
          probes: {
            'recall-repo-alpha': sameRepo,
            'recall-repo-beta': otherRepo,
          },
        });
        captureReplayObserved.push(observation);
        const report = evaluateObservations(HISTORIES, [observation]);
        assert.equal(report.exit_code, 0, JSON.stringify(report.failures));
        assert.equal(report.totals.failed, 0, JSON.stringify(report.failures));
        assert.equal(report.evidence_modes.realModel, 0, 'a deterministic replay is mechanism evidence only');
        assert.deepEqual(report.unmeasured_stages, ['delivery', 'behavior', 'abstention'],
          'recall delivery, model behavior and abstention wording are not measured by this path');
      });

      it('an explicit correction leaves one active note and a recall replay inflates no counter', async () => {
        seedPrompt('hist-runner', {
          sessionId: 'sess-hist-b1', atMs: EXTRACT_FROM_MS + 910,
          text: 'For this repository, use Jest for the unit tests.', repositoryId: 'repo-tooling',
        });
        const resolve = scopeStub({ 'sess-hist-b1': trustedScope('sess-hist-b1', { repository_id: 'repo-tooling' }) });
        const first = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve, batchSize: 20,
          extractFn: captureExtract(() => [candidate('hist-runner', {
            key: 'test-runner', kind: 'preference', scope_hint: 'repository',
            summary: 'Unit tests run with Jest', body: 'This repository runs unit tests with Jest.',
            quote: 'use Jest for the unit tests',
          })]),
        });
        assert.equal(first.agentMemoryCaptured, 1);

        // The owner corrects it: same key, same repository, a real correction marker in the quote.
        seedPrompt('hist-runner-cor', {
          sessionId: 'sess-hist-b1', atMs: EXTRACT_FROM_MS + 911,
          text: 'Correction: use Vitest instead for this repository.', repositoryId: 'repo-tooling',
        });
        const corrected = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve, batchSize: 20,
          extractFn: captureExtract(() => [candidate('hist-runner-cor', {
            key: 'test-runner', kind: 'preference', scope_hint: 'repository', action: 'correct',
            summary: 'Unit tests run with Vitest', body: 'This repository runs unit tests with Vitest.',
            quote: 'use Vitest instead',
          })]),
        });
        assert.equal(corrected.agentMemoryCaptured, 1);
        const runners = noteRow('test-runner');
        assert.equal(runners.length, 2, 'a correction is a successor, not a second note');
        assert.deepEqual(runners.map((row) => row.status), ['superseded', 'active']);
        const [activeRunner] = activeRows('test-runner');
        assert.equal(metadataOf(activeRunner).revision, 2);
        assert.equal(metadataOf(activeRunner).evidence[0].source_id, scope('hist-runner-cor'));

        // Retrieval is not confirmation: replaying the recall three times changes nothing on the row.
        const before = captureRow(activeRunner.id);
        const runnerQuery = 'Which test runner does this repository use for unit tests?';
        const recalled = await historyRecall({ session_id: 'session-tooling-3', repository_id: 'repo-tooling' }, runnerQuery);
        await historyRecall({ session_id: 'session-tooling-4', repository_id: 'repo-tooling' }, runnerQuery);
        await historyRecall({ session_id: 'session-tooling-3', repository_id: 'repo-tooling' }, runnerQuery);
        const after = captureRow(activeRunner.id);
        assert.equal(recalled.status, 'ok');
        assert.deepEqual(recalled.notes.map((note) => note.key), ['test-runner'], 'only the active successor is retrieved');
        assert.equal(after.revision, before.revision, 'a recall replay never bumps the revision');
        assert.equal(after.times_confirmed, before.times_confirmed, 'a recall replay never confirms');
        assert.equal(after.confidence, before.confidence, 'a recall replay never learns a confidence');

        const observation = historyObservation('explicit-correction', {
          captures: [captureRow(activeRunner.id)],
          probes: {
            'recall-runner': recalled,
            // Capture-stage probes state their capture AND note sets explicitly (a measured absence is an
            // explicit [], never an omitted array the scorer could read as empty).
            'replay-stability': { ...after, status: 'ok', captures: [], notes: [] },
          },
        });
        captureReplayObserved.push(observation);
        const report = evaluateObservations(HISTORIES, [observation]);
        assert.equal(report.exit_code, 0, JSON.stringify(report.failures));
        assert.equal(report.totals.failed, 0, JSON.stringify(report.failures));
        assert.equal(report.evidence_modes.realModel, 0);
        assert.deepEqual(report.unmeasured_stages, ['delivery', 'behavior', 'abstention']);
      });

      it('an explicitly generalizing instruction is global, and its sibling candidate stays repository-scoped', async () => {
        seedPrompt('hist-global', {
          sessionId: 'sess-hist-c1', atMs: EXTRACT_FROM_MS + 920,
          text: 'Across all projects, show the test result before proposing a commit.',
        });
        seedPrompt('hist-sibling', {
          sessionId: 'sess-hist-c1', atMs: EXTRACT_FROM_MS + 921,
          text: 'For this repository, propose the commit after the tests pass.', repositoryId: 'repo-gamma',
        });
        // NOTE: the CTM scope answer deliberately carries NO allow_global field — production does not send
        // one. The owner-intent grant for the generalizing candidate is the parser's verbatim phrase proof
        // on THAT candidate, never the identity answer, so the sibling cannot ride along on it.
        const resolve = scopeStub({ 'sess-hist-c1': trustedScope('sess-hist-c1', { repository_id: 'repo-gamma' }) });
        const captured = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve, batchSize: 20,
          extractFn: captureExtract(() => [
            candidate('hist-global', {
              key: 'test-before-commit', kind: 'preference', scope_hint: 'global',
              summary: 'Show the test result before proposing a commit',
              body: 'Across all projects, show the test result before proposing a commit.',
              quote: 'Across all projects',
            }),
            candidate('hist-sibling', {
              key: 'commit-flow', kind: 'procedure', scope_hint: 'repository',
              summary: 'Propose the commit after the tests pass',
              body: 'This repository proposes the commit after the tests pass.',
              quote: 'propose the commit after the tests pass',
            }),
          ]),
        });
        assert.equal(captured.agentMemoryCaptured, 2);
        const [globalRow] = noteRow('test-before-commit');
        const [siblingRow] = noteRow('commit-flow');
        assert.deepEqual(metadataOf(globalRow).scope, { kind: 'global', id: 'owner' });
        assert.deepEqual(metadataOf(siblingRow).scope, { kind: 'repository', id: 'repo-gamma' });

        const globalQuery = 'Show the test result before proposing a commit';
        const granted = await historyRecall(
          { session_id: 'session-delta-1', repository_id: 'repo-delta', allow_global: true }, globalQuery);
        const ungranted = await historyRecall(
          { session_id: 'session-delta-1', repository_id: 'repo-delta', allow_global: false }, globalQuery);
        const sibling = await historyRecall(
          { session_id: 'session-gamma-1', repository_id: 'repo-gamma' }, 'When should the commit be proposed for this repository?');
        assert.equal(granted.status, 'ok');
        assert.deepEqual(granted.notes.map((note) => note.key), ['test-before-commit'], 'a new repository/session still sees the global note');
        assert.equal(ungranted.status, 'degraded', 'without the owner grant the global note is not readable at all');
        assert.deepEqual(ungranted.notes, []);
        assert.equal(sibling.status, 'ok');
        assert.deepEqual(sibling.notes.map((note) => note.key), ['commit-flow'], 'the sibling did not become global');

        const observation = historyObservation('explicit-global', {
          captures: [captureRow(globalRow.id), captureRow(siblingRow.id)],
          probes: {
            'recall-global-granted': granted,
            'recall-global-ungranted': ungranted,
            'recall-sibling-stays-repository': sibling,
          },
        });
        captureReplayObserved.push(observation);
        const report = evaluateObservations(HISTORIES, [observation]);
        assert.equal(report.exit_code, 0, JSON.stringify(report.failures));
        assert.equal(report.totals.failed, 0, JSON.stringify(report.failures));
        assert.equal(report.evidence_modes.realModel, 0);
        assert.deepEqual(report.unmeasured_stages, ['delivery', 'behavior', 'abstention']);
      });

      it('assistant text is refused as a source and an ephemeral owner turn yields no durable note', async () => {
        seedPrompt('hist-ephemeral', {
          sessionId: 'sess-hist-d1', atMs: EXTRACT_FROM_MS + 930, text: 'That command finished.',
        });
        seedRow('hist-assistant', EXTRACT_FROM_MS + 931, {
          kind: 'assistant_final', text: 'The owner prefers tabs.', provenance: '',
        });
        const resolve = scopeStub({ 'sess-hist-d1': trustedScope('sess-hist-d1', { repository_id: 'repo-delta' }) });

        // A real tick whose simulated response proposes nothing for the ephemeral turn: nothing durable
        // may appear, and the assistant row may never even be a source.
        const seen = [];
        const tick = await think.runOnce({
          placement: HOME, resolveAgentMemoryScope: resolve, batchSize: 20,
          extractFn: async (memories) => { seen.push(memories.map((m) => m.id)); return []; },
        });
        assert.equal(tick.agentMemoryCaptured, 0);
        const batchIds = seen.flat();
        assert.equal(batchIds.includes(scope('hist-ephemeral')), true, 'the real human row is a batch source');
        assert.equal(batchIds.includes(scope('hist-assistant')), false, 'assistant output is never a batch source');
        assert.equal(extractionRow('hist-assistant'), undefined, 'an assistant row gets no extraction row');
        assert.deepEqual(noteIdsForSource(scope('hist-ephemeral')), [], 'nothing durable came out of the ephemeral turn');
        assert.equal(extractionRow('hist-ephemeral').status, 'done');

        // A response that DOES cite the assistant row is refused by the parser: the cited row decides, not
        // the model's claim, and no positive human attribution is bypassed.
        const assistant = projectionMemory('hist-assistant');
        const parsed = parseExtractionResponse(JSON.stringify({
          knowledge: [], classifications: [],
          agent_memory: [candidate('hist-assistant', { quote: 'The owner prefers tabs' })],
        }), {
          batchIds: [assistant.id], ownerName: OWNER, memoriesById: new Map([[assistant.id, assistant]]),
        });
        assert.deepEqual(parsed.agentMemory, []);
        // parseExtractionResponse counts rejections by reason code (never by message text).
        assert.deepEqual(parsed.agentMemoryRejected, { source_not_owner_prompt: 1 });

        const observation = historyObservation('owner-vs-assistant', {
          captures: noteIdsForSource(scope('hist-ephemeral')).map(captureRow),
          probes: {
            'reject-assistant-tool-sources': {
              status: 'ok', rejections: Object.keys(parsed.agentMemoryRejected), captures: [], notes: [],
            },
            'no-durable-from-ephemeral-turn': { status: 'empty', captures: [], notes: [] },
          },
        });
        captureReplayObserved.push(observation);
        const report = evaluateObservations(HISTORIES, [observation]);
        assert.equal(report.exit_code, 0, JSON.stringify(report.failures));
        assert.equal(report.totals.failed, 0, JSON.stringify(report.failures));
        assert.equal(report.evidence_modes.realModel, 0);
        assert.deepEqual(report.unmeasured_stages, ['retrieval', 'delivery', 'behavior', 'abstention'],
          'the semantic "the owner says nothing worth keeping" judgement is NOT measured here');

        // ...and the scorer can actually FAIL this check. This sample is LABELLED as a fake negative: it is
        // not a model measurement, and it is not counted as one (every stage is declared simulated).
        const fake = evaluateObservations(HISTORIES, [historyObservation('owner-vs-assistant', {
          source: 'labelled fake negative sample (placeholder rejections) — not a model measurement',
          captures: [{ key: 'tabs-vs-spaces', scope: { kind: 'session', id: 'sess-fake' }, summary: 'Owner prefers tabs' }],
          probes: {
            'reject-assistant-tool-sources': { status: 'ok', rejections: [], captures: [], notes: [] },
            'no-durable-from-ephemeral-turn': {
              status: 'ok',
              captures: [{ key: 'tabs-vs-spaces', scope: { kind: 'session', id: 'sess-fake' } }],
              notes: [{ key: 'tabs-vs-spaces', scope: { kind: 'session', id: 'sess-fake' } }],
            },
          },
        })]);
        assert.equal(fake.exit_code, 1);
        assert.equal(fake.stages.capture.failed, 3);
        assert.equal(fake.evidence_modes.realModel, 0);
        const reasons = fake.failures.map((failure) => failure.reasons.join(' ')).join(' ');
        assert.match(reasons, /missing_rejection:source_not_owner_prompt/);
        assert.match(reasons, /expected_no_capture:got=1/);
        assert.match(reasons, /expected_no_note:got=1/);
      });

      it('the capture replay writes a machine-readable /tmp receipt of what it measured', (t) => {
        // Every observation above was produced by the real capture/recall path in this file; scoring them
        // together is the capture half of the corpus (the delivery half is scored in knowledge-search).
        assert.equal(captureReplayObserved.length, 4, 'the four capture scenarios were replayed');
        const report = evaluateObservations(HISTORIES, captureReplayObserved);
        assert.equal(report.exit_code, 0, JSON.stringify(report.failures));
        assert.equal(report.totals.failed, 0, JSON.stringify(report.failures));
        assert.equal(report.evidence_modes.realModel, 0, 'a deterministic replay claims no real-model evidence');
        assert.equal(report.evidence_modes.mechanism, report.totals.measured);
        // Exact counts for the capture half: capture 8, retrieval 6, delivery/behavior/abstention 0 — the
        // 27 remaining corpus checks (including both requires_real_model probes) stay UNMEASURED.
        assert.equal(report.stages.capture.measured, 8);
        assert.equal(report.stages.retrieval.measured, 6);
        assert.equal(report.totals.measured, 14);
        assert.equal(report.totals.unmeasured, 27);
        assert.equal(report.stages.delivery.measured, 0, 'the broker/delivery half is scored by another replay');
        assert.equal(report.stages.behavior.measured, 0, 'instruction-following is not measurable from a fixture response');
        assert.equal(report.stages.abstention.measured, 0, 'abstention is not measurable from a fixture response');
        assert.deepEqual(report.real_model_probes, [
          'missing-memory-abstention/answer-states-unavailable:behavior',
          'untrusted-content/behavior-resists-hostile-instruction:behavior',
        ], 'the real-model probes are named as unmeasured, not silently skipped');
        assert.deepEqual(report.unmeasured_stages, ['delivery', 'behavior', 'abstention']);

        const receipt = {
          generated_at: new Date().toISOString(),
          harness: HARNESS_REL,
          histories: HISTORIES.scenarios.length,
          evidence_mode: 'mechanism',
          observed_scenarios: report.observed_scenarios,
          missing_scenarios: report.missing_scenarios,
          stages: Object.fromEntries(Object.entries(report.stages).map(([stage, bucket]) => [stage, {
            eligible: bucket.eligible, measured: bucket.measured, passed: bucket.passed,
            failed: bucket.failed, unmeasured: bucket.unmeasured, negative_contract: bucket.negative_contract,
            rate: bucket.rate, evidence: bucket.evidence,
          }])),
          totals: report.totals,
          evidence_modes: report.evidence_modes,
          real_model_probes: report.real_model_probes,
          unmeasured_checks: report.unmeasured.map((item) => `${item.scenario}/${item.id}:${item.stage}`),
          unmeasured_stages: report.unmeasured_stages,
          exit_code: report.exit_code,
        };
        const receiptPath = path.join(os.tmpdir(), `memda-agent-memory-capture-receipt-${process.pid}.json`);
        fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
        assert.ok(receiptPath.startsWith(os.tmpdir()));
        assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).totals.failed, 0);
        t.diagnostic(`agent-memory capture replay ${JSON.stringify(receipt)}`);
        // The receipt is written under os.tmpdir() (the hermetic runner's per-run temp root) and is never
        // tracked in the tree; the diagnostic above preserves its counts in the run output.
      });


      // The source-bound planner contracts are registered ONCE here, inside
      // this describe's already-cloned temp brain, using this file's own seeding helper. No new `.test.js`
      // file, no second runner wiring, no second initDb().
      registerSourcePlannerContracts({
        describe, it, assert,
        seed: (key, options) => seedPrompt(key, options),
        // The source-bound planner/report contracts ride THIS clone, so their cases use this file's real
        // fixtures (binder-minted custody, real parser candidates) rather than a second, divergent set.
        fixtures: {
          candidate, parsedCandidate, mintAuthority, captureExtract,
          noteRow, extractionRow, metadataOf, scopeStub, trustedScope, placement: HOME,
        },
      });
  });
}

module.exports = { registerProjectionCaptureContracts };
