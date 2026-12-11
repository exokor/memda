'use strict';
const assert = require('node:assert/strict');
const { it } = require('node:test');
const brain = require('../../../brain.js');

exports.register = (S) => {
  S.describe('agent memory audit', () => {
    const crypto = require('crypto');
    const createAgentMemoryAudit = require('../../../brain/agent-memory-audit');
    const { stableJson } = createAgentMemoryAudit;

    // Only rows inserted AFTER this mark are visible to a page built with `afterRowid = mark` —
    // the tests above leave hundreds of unrelated knowledge rows in the same database.
    function mark() {
      return brain.getDb().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM knowledge').get().m;
    }
    function audit() {
      return createAgentMemoryAudit({ getDb: () => brain.getDb() });
    }
    function page(afterRowid, limit) {
      return createAgentMemoryAudit({ getDb: () => brain.getDb() }).buildAuditManifest({ afterRowid, limit });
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
    // insertKnowledge stamps first_seen/last_confirmed/valid_from from the wall clock, so two rows
    // inserted inside one test are equal on those columns only by accident of timing. Pin them to a
    // FIXED instant: "byte-identical" must be a property of the fixture, never of the clock tick.
    const FIXED_SEEN = '2026-05-02T00:00:00.000Z';
    function pinTemporal(id) {
      for (const column of ['first_seen', 'last_confirmed', 'valid_from']) rawUpdate(id, column, FIXED_SEEN);
      return id;
    }
    // Re-seal a deliberately tampered manifest so the digest rule is the only thing under test.
    function reseal(manifest) {
      const rest = { ...manifest };
      delete rest.manifest_id;
      return { ...manifest, manifest_id: crypto.createHash('sha256').update(stableJson(rest), 'utf8').digest('hex') };
    }

    let seq = 0;
    // Resolvable, non-native, non-owner-attributed evidence: the shape that makes a row "supported".
    function evidence(over = {}) {
      seq += 1;
      const result = brain.insertMemory({
        // A GENERIC non-owner positive fixture. It must NOT be a refused legacy coding type: those no
        // longer prove who composed them, so they are UNKNOWN authorship (report-only) and a row citing
        // one honestly has no candidate — which is why this default is an ordinary stored assistant
        // message. The dedicated legacy-coding cases below still use the coding types deliberately.
        source: 'test',
        memory_type: 'assistant_message',
        direction: 'inbound',
        content: `audit-evidence-${seq}`,
        timestamp: '2026-05-02T00:00:00.000Z',
        ...over,
      });
      assert.ok(result && result.id, 'fixture memory must insert');
      return result.id;
    }
    function row(over = {}) {
      seq += 1;
      const id = brain.insertKnowledge({
        category: 'work', subject: `audit-${seq}`, predicate: 'p', object: 'o',
        extraction_method: 'llm', ...over,
      }).id;
      assert.ok(id, 'fixture knowledge must insert');
      return id;
    }

    it('classifies a whole bounded page and reports page-scoped counts only', () => {
      const after = mark();
      const supportedId = row({ subject: 'p1', source_memory_ids: JSON.stringify([evidence()]) });
      const noiseId = row({ subject: 'p2', object: 'wp5a-raw-market-value-7741', extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      row({ subject: 'p3' }); // no refs at all
      rawUpdate(row({ subject: 'p4' }), 'status', 'superseded');
      rawUpdate(row({ subject: 'p5' }), 'status', 'archived');
      const lastId = row({ subject: 'p6', metadata_json: '{not json' });

      const manifest = page(after);
      assert.equal(manifest.version, 1);
      assert.equal(manifest.policy_version, 1);
      assert.match(manifest.database_id, /^[0-9a-f]{64}$/);
      assert.equal(manifest.limit, 200);
      assert.equal(manifest.after_rowid, after);
      assert.equal(manifest.scanned, 6);
      assert.equal(manifest.has_more, false);
      assert.equal(manifest.next_after_rowid, readRow(lastId).rowid);
      // Page-scoped, explicitly labelled counts — never a claim about the database.
      assert.deepEqual(manifest.page, {
        scanned: 6,
        candidates: 1,
        classification_counts: { valuable: 1, superseded: 1, archive: 1, noise: 1, duplicate: 0, unsupported: 2 },
      });
      assert.deepEqual(manifest.candidates.map((c) => c.id), [noiseId]);
      assert.equal(manifest.candidates[0].classification, 'noise');
      assert.equal(manifest.candidates[0].reason, 'retired_heuristic');
      assert.equal(manifest.candidates[0].before_status, 'active');
      assert.equal(manifest.candidates[0].rowid, readRow(noiseId).rowid);
      assert.equal(manifest.candidates[0].expected_hash, hashRow(readRow(noiseId)));
      // The manifest binds ids and hashes, never the row's text.
      assert.equal(JSON.stringify(manifest).includes('wp5a-raw-market-value-7741'), false);
      // The supported row is a candidate for nothing.
      assert.equal(manifest.candidates.some((c) => c.id === supportedId), false);
    });

    it('bounds a page strictly to 1..200 and defaults to 200', () => {
      const after = mark();
      for (let i = 0; i < 3; i += 1) row({ subject: `limit-${i}` });
      // Strict number API: no String() coercion — the STRING '1e2', '[]', true and 1.5 are all
      // rejected. (Exponent notation is not a detectable form: the numeric literal 1e2 is simply the
      // number 100 and is accepted in range, exactly like 100. `100` is deliberately not in this
      // list — only the string form is refused, by the CLI's strict decimal regex.)
      assert.equal(page(after, 1e2).limit, 100, 'a numeric literal 1e2 IS the integer 100');
      for (const bad of [0, 201, -1, 1.5, 'x', '200', '1e2', '0x10', true, [], [1], {}, null]) {
        if (bad === null) continue; // null means "default", not "invalid"
        assert.throws(() => page(after, bad), (error) => error.code === 'AUDIT_INVALID_LIMIT', `limit ${String(bad)}`);
      }
      // The cursor is just as strict: a numeric string, float, exponent TEXT or non-number is refused.
      for (const bad of [-1, 1.5, '12', '1e2', true, [], {}]) {
        assert.throws(() => page(bad), (error) => error.code === 'AUDIT_INVALID_CURSOR', `cursor ${String(bad)}`);
      }
      const one = page(after, 1);
      assert.equal(one.limit, 1);
      assert.equal(one.scanned, 1);
      assert.equal(one.has_more, true);
      assert.ok(one.next_after_rowid > after, 'the cursor always advances over scanned rows');
      const two = page(one.next_after_rowid, 1);
      assert.equal(two.scanned, 1);
      assert.ok(two.next_after_rowid > one.next_after_rowid);
    });

    it('protects native, canonical and owner-authored rows, and never lets unreadable metadata become a candidate', () => {
      const after = mark();
      row({ extraction_method: 'agent-memory' });
      row({ extraction_method: 'memory-file' });
      row({ metadata_json: JSON.stringify({ agent_memory: { note: 'n' } }) });
      row({ metadata_json: JSON.stringify({ source: 'claude-memory' }) });
      row({ source_memory_ids: JSON.stringify([evidence({ source: 'codex-memory' })]) });
      // REGRESSION FIX: a legacy coding type no longer proves owner voice, so this
      // row is UNKNOWN authorship — report-only — rather than the `valuable` (owner-protected) row it
      // used to be. Reading that false as "non-owner, clean" is what let the heuristic rule delete it.
      row({ source_memory_ids: JSON.stringify([evidence({ memory_type: 'coding_session_user_message' })]) });
      // Protection outranks the heuristic rule AND the missing-refs rule.
      row({ extraction_method: 'heuristic', metadata_json: JSON.stringify({ agent_memory: {} }) });
      // A malformed metadata document is never a candidate either — not even when it says heuristic.
      row({ extraction_method: 'heuristic', metadata_json: '{oops' });

      const manifest = page(after);
      assert.equal(manifest.candidates.length, 0);
      assert.deepEqual(manifest.page.classification_counts, {
        valuable: 6, superseded: 0, archive: 0, noise: 0, duplicate: 0, unsupported: 2,
      });
    });

    it('reports missing or unresolvable provenance without ever quarantining it', () => {
      const after = mark();
      row({ source_memory_ids: null });
      row({ source_memory_ids: '[]' });
      row({ source_memory_ids: JSON.stringify(['missing-memory-id']) });
      rawUpdate(row({ subject: 'bad-json-refs' }), 'source_memory_ids', 'not-json'); // insertKnowledge validates refs, so write the legacy shape directly
      row({ source_memory_ids: JSON.stringify(['']) });

      const manifest = page(after);
      assert.equal(manifest.candidates.length, 0);
      assert.equal(manifest.page.classification_counts.unsupported, 5);
    });

    // POLICY RULING: an extraction METHOD never substitutes for evidence.
    // The retired-heuristic rule cannot bypass native/owner protection, and a heuristic row with
    // missing/unresolvable refs is report-only — the census's legacy rows are not inferred to be
    // unimportant from `extraction_method` alone.
    it('never lets the retired-heuristic rule bypass provenance: owner/native refs protect, missing refs report', () => {
      const after = mark();
      // A heuristic row that resolves to NATIVE evidence is protected, not noise.
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence({ source: 'codex-memory' })]) });
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence({ source: 'claude-memory' })]) });
      // An explicitly owner-typed memory is protected, not noise.
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence({ memory_type: 'user_message' })]) });
      // REGRESSION FIX: a legacy coding type is UNKNOWN authorship, so the row is report-only —
      // never `noise`, which is exactly the deletion the old `isOwnerAttributed:false` reading caused.
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence({ memory_type: 'coding_session_user_message' })]) });
      // A heuristic row with missing / empty / unresolvable refs is report-only, never a candidate.
      row({ extraction_method: 'heuristic' });
      row({ extraction_method: 'heuristic', source_memory_ids: null });
      row({ extraction_method: 'heuristic', source_memory_ids: '[]' });
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify(['missing-memory-id']) });
      // The one heuristic shape that DOES qualify: supported, non-native, non-owner evidence.
      const noiseId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });

      const manifest = page(after);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [noiseId]);
      assert.equal(manifest.candidates[0].classification, 'noise');
      assert.deepEqual(manifest.page.classification_counts, {
        valuable: 3, superseded: 0, archive: 0, noise: 1, duplicate: 0, unsupported: 5,
      });
    });

    // A second quarantine must never nest under the first — a row that still carries an
    // audit stamp is report-only, and an apply that names it is refused.
    it('never nests a second audit stamp on an active row', () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const manifest = page(after);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [id], 'it starts as an ordinary candidate');

      // Simulate a rolled-back quarantine: `active`, but the stamp is still in the metadata.
      const prior = readRow(id).metadata_json;
      const stamped = {
        ...JSON.parse(prior || '{}'),
        agent_memory_audit: {
          version: 1, manifest_id: manifest.manifest_id,
          before_hash: manifest.candidates[0].expected_hash, before_status: 'active', prior_metadata_json: prior,
        },
      };
      rawUpdate(id, 'metadata_json', JSON.stringify(stamped));

      // The classifier reports it, never re-candidates it.
      const reaudit = page(after);
      assert.equal(reaudit.candidates.length, 0);
      assert.equal(reaudit.page.classification_counts.unsupported, 1);

      // And a manifest that DOES name it (re-sealed to the current hash) is refused as ineligible.
      const forged = JSON.parse(JSON.stringify(manifest));
      forged.candidates[0].expected_hash = hashRow(readRow(id));
      assert.deepEqual(audit().applyAuditManifest({ manifest: reseal(forged) }), {
        ok: false, reason: 'candidate_not_eligible:existing_audit_stamp',
      });
      assert.equal(readRow(id).status, 'active');
    });

    it('quarantines an unprotected heuristic row in one transaction with a reversible stamp, and replays idempotently', () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic', metadata_json: '{"k":1}', confidence: 0.75, source_memory_ids: JSON.stringify([evidence()]) });
      const before = readRow(id);
      const manifest = page(after);
      assert.equal(manifest.candidates.length, 1);

      const result = audit().applyAuditManifest({ manifest });
      assert.equal(result.ok, true);
      assert.equal(result.action, 'quarantine');
      assert.equal(result.version, 1);
      assert.equal(result.manifest_id, manifest.manifest_id);
      assert.equal(result.database_id, manifest.database_id);
      assert.equal(result.quarantined, 1);
      assert.equal(result.replayed, 0);
      assert.deepEqual(result.rows.map((r) => r.id), [id]);
      assert.equal(result.rows[0].before_hash, manifest.candidates[0].expected_hash);
      assert.notEqual(result.rows[0].after_hash, result.rows[0].before_hash);

      const quarantined = readRow(id);
      assert.equal(quarantined.status, 'disputed');
      assert.equal(hashRow(quarantined), result.rows[0].after_hash);
      const meta = JSON.parse(quarantined.metadata_json);
      assert.equal(meta.k, 1, 'existing metadata fields are preserved');
      assert.deepEqual(meta.agent_memory_audit, {
        version: 1,
        manifest_id: manifest.manifest_id,
        before_hash: manifest.candidates[0].expected_hash,
        before_status: 'active',
        prior_metadata_json: '{"k":1}',
      });
      // Nothing but status/metadata_json moved.
      for (const column of ['category', 'subject', 'predicate', 'object', 'confidence', 'source_memory_ids', 'first_seen', 'last_confirmed', 'valid_from', 'extraction_method']) {
        assert.deepEqual(quarantined[column], before[column], `${column} must not change`);
      }

      // Replaying the SAME manifest is idempotent: no second write, same receipt shape.
      const replay = audit().applyAuditManifest({ manifest });
      assert.equal(replay.ok, true);
      assert.equal(replay.quarantined, 0);
      assert.equal(replay.replayed, 1);
      assert.equal(replay.rows[0].before_hash, manifest.candidates[0].expected_hash);
      assert.equal(replay.rows[0].after_hash, result.rows[0].after_hash);

      // A manifest that no longer matches itself, or another database, is refused outright.
      const tampered = JSON.parse(JSON.stringify(manifest));
      tampered.candidates[0].expected_hash = 'a'.repeat(64);
      assert.deepEqual(audit().applyAuditManifest({ manifest: tampered }), { ok: false, reason: 'manifest_digest_mismatch' });
      assert.deepEqual(audit().applyAuditManifest({ manifest: reseal({ ...manifest, database_id: 'b'.repeat(64) }) }), { ok: false, reason: 'database_mismatch' });
    });

    it('refuses the whole batch when one row moved, leaving every row untouched', () => {
      const after = mark();
      const firstId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const staleId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const manifest = page(after);
      assert.equal(manifest.candidates.length, 2, 'two independent heuristic rows are both candidates');
      // Break the LATER candidate: the earlier one is fully validated first, so a partial write
      // would be visible if the batch were not all-or-nothing.
      rawUpdate(staleId, 'object', 'moved-after-the-manifest');

      const result = audit().applyAuditManifest({ manifest });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'candidate_hash_mismatch');
      assert.equal(readRow(firstId).status, 'active');
      assert.equal(readRow(staleId).status, 'active');
    });

    it('treats only byte-identical evidence as an exact duplicate', () => {
      const after = mark();
      const refs = JSON.stringify([evidence()]);
      // Pinned temporal columns: the two copies must be equal on EVERY compared column, which the
      // insert-time clock alone would not guarantee (no same-tick assumption).
      const first = pinTemporal(row({ subject: 'dup', object: 'same', source_memory_ids: refs, metadata_json: '{"src":"a"}' }));
      const second = pinTemporal(row({ subject: 'dup', object: 'same', source_memory_ids: refs, metadata_json: '{"src":"a"}' }));
      // Same triple, DIFFERENT evidence / metadata → not the same row, not a duplicate.
      const differentEvidence = row({ subject: 'dup', object: 'same', source_memory_ids: JSON.stringify([evidence()]), metadata_json: '{"src":"a"}' });
      const differentMetadata = row({ subject: 'dup', object: 'same', source_memory_ids: refs, metadata_json: '{"src":"b"}' });

      const manifest = page(after);
      assert.deepEqual(manifest.candidates.map((c) => c.id), [second]);
      assert.equal(manifest.candidates[0].classification, 'duplicate');
      assert.equal(manifest.candidates[0].reason, 'exact_duplicate');
      assert.equal(manifest.candidates[0].survivor_id, first);
      assert.equal(manifest.candidates[0].survivor_rowid, readRow(first).rowid);
      assert.equal(manifest.page.classification_counts.duplicate, 1);

      const result = audit().applyAuditManifest({ manifest });
      assert.equal(result.quarantined, 1);
      assert.equal(readRow(first).status, 'active', 'the lower-rowid survivor is never quarantined');
      assert.equal(readRow(second).status, 'disputed');
      assert.equal(readRow(differentEvidence).status, 'active');
      assert.equal(readRow(differentMetadata).status, 'active');
    });

    // An exact duplicate is the WHOLE persisted row except the
    // unique id — identity AND provenance AND temporal validity AND confirmation history AND graph
    // links. A row that differs in any of those is not the same fact, and quarantining it would drop
    // meaning (validity window, graph link, confirmation count) the survivor still carries.
    it('compares every persisted knowledge column, bar the unique id', () => {
      const schemaColumns = brain.getDb().prepare('PRAGMA table_info(knowledge)').all()
        .map((column) => column.name)
        .filter((name) => name !== 'id')
        .sort();
      // A column added to `knowledge` without revisiting the duplicate predicate must fail HERE.
      assert.deepEqual([...createAgentMemoryAudit.DUPLICATE_COLUMNS].sort(), schemaColumns);
      // Reflexive: the list is the reviewed row contract, not a caller argument.
      assert.equal(Object.isFrozen(createAgentMemoryAudit.DUPLICATE_COLUMNS), true);
    });

    it('refuses an otherwise-identical row that differs in any newer compared column', () => {
      const after = mark();
      const refs = JSON.stringify([evidence()]);
      const OTHER_SEEN = '2026-05-02T00:00:09.000Z';
      // One fixture writer: insert, pin the temporal columns to a fixed instant, then apply the
      // group's extra columns. Rows in a group are byte-identical apart from what a variant changes.
      const make = (subject, extras = {}) => {
        const id = pinTemporal(row({ subject, object: 'same', source_memory_ids: refs, metadata_json: `{"src":"${subject}"}` }));
        for (const [column, value] of Object.entries(extras)) rawUpdate(id, column, value);
        return id;
      };
      // Group 1: the baseline carries the INSERT defaults for every newly compared column
      // (nullable columns NULL, times_confirmed 1) — each variant is one NULL→value step.
      const plain = make('dup-fields-null');
      const plainCopy = make('dup-fields-null');
      const plainVariants = {
        first_seen: make('dup-fields-null', { first_seen: OTHER_SEEN }),
        last_confirmed: make('dup-fields-null', { last_confirmed: OTHER_SEEN }),
        valid_from_changed: make('dup-fields-null', { valid_from: OTHER_SEEN }),
        valid_from_null: make('dup-fields-null', { valid_from: null }),
        valid_to: make('dup-fields-null', { valid_to: OTHER_SEEN }),
        times_confirmed: make('dup-fields-null', { times_confirmed: 2 }),
        superseded_by: make('dup-fields-null', { superseded_by: plain }),
        subject_entity_id: make('dup-fields-null', { subject_entity_id: 'ent-subject-1' }),
        object_entity_id: make('dup-fields-null', { object_entity_id: 'ent-object-1' }),
      };
      // Group 2: the same columns with NON-NULL baseline values — each variant is one value→value or
      // value→NULL step, so both directions of every comparison are covered.
      const richExtras = {
        valid_to: '2026-12-01T00:00:00.000Z',
        times_confirmed: 4,
        superseded_by: plain,
        subject_entity_id: 'ent-rich-subject',
        object_entity_id: 'ent-rich-object',
      };
      const rich = make('dup-fields-rich', richExtras);
      const richCopy = make('dup-fields-rich', richExtras);
      const richVariants = {
        first_seen: make('dup-fields-rich', { ...richExtras, first_seen: OTHER_SEEN }),
        last_confirmed: make('dup-fields-rich', { ...richExtras, last_confirmed: OTHER_SEEN }),
        valid_from_changed: make('dup-fields-rich', { ...richExtras, valid_from: OTHER_SEEN }),
        valid_from_null: make('dup-fields-rich', { ...richExtras, valid_from: null }),
        valid_to_changed: make('dup-fields-rich', { ...richExtras, valid_to: '2026-11-01T00:00:00.000Z' }),
        valid_to_null: make('dup-fields-rich', { ...richExtras, valid_to: null }),
        times_confirmed: make('dup-fields-rich', { ...richExtras, times_confirmed: 5 }),
        superseded_by: make('dup-fields-rich', { ...richExtras, superseded_by: null }),
        subject_entity_id: make('dup-fields-rich', { ...richExtras, subject_entity_id: 'ent-rich-subject-2' }),
        object_entity_id: make('dup-fields-rich', { ...richExtras, object_entity_id: 'ent-rich-object-2' }),
      };

      const manifest = page(after);
      // ONLY the exact copies qualify. Every variant differs from its own baseline (and from every
      // other variant) in at least one compared column, so none of them is any row's duplicate.
      assert.deepEqual(manifest.candidates.map((c) => c.id), [plainCopy, richCopy]);
      assert.deepEqual(manifest.candidates.map((c) => c.survivor_id), [plain, rich], 'the lower-rowid active row is the survivor');
      assert.equal(manifest.page.classification_counts.duplicate, 2);
      const variantIds = [...Object.values(plainVariants), ...Object.values(richVariants)];
      assert.equal(new Set(variantIds).size, variantIds.length, 'each variant is its own row');
      for (const id of variantIds) {
        assert.equal(manifest.candidates.some((c) => c.id === id), false, `variant ${id} must not be a candidate`);
      }

      // Applying quarantines exactly the two copies; every differing row stays active, and no
      // statistics or graph links are merged into the survivors.
      const result = audit().applyAuditManifest({ manifest });
      assert.equal(result.quarantined, 2);
      assert.equal(readRow(plainCopy).status, 'disputed');
      assert.equal(readRow(richCopy).status, 'disputed');
      for (const id of variantIds) assert.equal(readRow(id).status, 'active', `variant ${id} stays active`);
      assert.equal(readRow(plain).status, 'active');
      assert.equal(readRow(rich).status, 'active');
      assert.equal(readRow(plain).times_confirmed, 1, 'no statistics are merged into the survivor');
      assert.equal(readRow(rich).times_confirmed, 4);
      assert.equal(readRow(rich).subject_entity_id, 'ent-rich-subject', 'no graph link is copied');
      assert.equal(readRow(rich).valid_to, richExtras.valid_to);
    });

    // A survivor whose validity/graph/confirmation column moved
    // after the manifest was sealed is no longer the row the batch was reviewed against — the copy is
    // no longer an exact duplicate of anything, so the WHOLE batch must refuse before any row changes.
    it('refuses a duplicate whose survivor drifted after the manifest was sealed', () => {
      for (const [column, drifted] of [['times_confirmed', 9], ['valid_to', '2026-09-01T00:00:00.000Z'], ['subject_entity_id', 'ent-drifted']]) {
        const after = mark();
        const subject = `dup-drift-${column}`;
        const refs = JSON.stringify([evidence()]);
        const survivor = pinTemporal(row({ subject, object: 'same', source_memory_ids: refs, metadata_json: '{"src":"drift"}' }));
        const copy = pinTemporal(row({ subject, object: 'same', source_memory_ids: refs, metadata_json: '{"src":"drift"}' }));
        const manifest = page(after);
        assert.deepEqual(manifest.candidates.map((c) => c.id), [copy], `${column}: the copy starts as a duplicate`);
        assert.equal(manifest.candidates[0].survivor_id, survivor, column);

        rawUpdate(survivor, column, drifted);
        assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'candidate_not_eligible:supported' },
          `${column}: drifting the survivor must refuse the whole batch`);
        assert.equal(readRow(copy).status, 'active', `${column}: no row was changed`);
        assert.equal(readRow(survivor).status, 'active', column);
        assert.equal(readRow(survivor)[column], drifted, column);
      }
    });

    it('restores the exact original rows, replays without writing, and refuses a tampered receipt', () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic', metadata_json: '{"k":2}', object: 'audit-restore-me', source_memory_ids: JSON.stringify([evidence()]) });
      const manifest = page(after);
      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.quarantined, 1);

      const restored = audit().restoreAuditManifest({ receipt });
      assert.equal(restored.ok, true);
      assert.equal(restored.action, 'restore');
      assert.equal(restored.manifest_id, manifest.manifest_id);
      assert.equal(restored.restored, 1);
      assert.equal(restored.rows[0].after_hash, manifest.candidates[0].expected_hash);
      const back = readRow(id);
      assert.equal(back.status, 'active');
      assert.equal(back.metadata_json, '{"k":2}', 'the original metadata document is restored byte-for-byte');

      // Replay after already-restored: the row is exactly its original self, so nothing is written.
      const replay = audit().restoreAuditManifest({ receipt });
      assert.equal(replay.ok, true);
      assert.equal(replay.restored, 0);
      assert.equal(replay.replayed, 1);
      assert.equal(replay.rows[0].after_hash, restored.rows[0].after_hash);

      // A receipt cannot inject state: extra caller fields are ignored, the stamp is the only source.
      const injected = JSON.parse(JSON.stringify(receipt));
      injected.rows[0].metadata_json = '{"evil":1}';
      injected.rows[0].status = 'disputed';
      assert.equal(audit().restoreAuditManifest({ receipt: injected }).ok, true);
      assert.equal(readRow(id).metadata_json, '{"k":2}');

      // Tampering, a different database and a foreign manifest id are all refused (against a row
      // that is still quarantined — `id` above has already been restored).
      const beforeSecond = mark();
      const secondId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const receipt2 = audit().applyAuditManifest({ manifest: page(beforeSecond) });
      assert.equal(receipt2.quarantined, 1);
      const tampered = JSON.parse(JSON.stringify(receipt2));
      tampered.rows[0].before_hash = 'c'.repeat(64);
      assert.deepEqual(audit().restoreAuditManifest({ receipt: tampered }), { ok: false, reason: 'restore_before_hash_mismatch' });
      assert.deepEqual(audit().restoreAuditManifest({ receipt: { ...receipt2, database_id: 'd'.repeat(64) } }), { ok: false, reason: 'database_mismatch' });
      assert.deepEqual(audit().restoreAuditManifest({ receipt: { ...receipt2, manifest_id: 'e'.repeat(64) } }), { ok: false, reason: 'restore_stamp_mismatch' });
      assert.equal(readRow(secondId).status, 'disputed');
    });

    it('refuses a restore whose row changed after quarantine, with no partial restore', () => {
      const after = mark();
      const firstId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const changedId = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const manifest = page(after);
      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.quarantined, 2);
      rawUpdate(changedId, 'object', 'changed-while-quarantined');

      const result = audit().restoreAuditManifest({ receipt });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'restore_after_hash_mismatch');
      assert.equal(readRow(firstId).status, 'disputed');
      assert.equal(readRow(changedId).status, 'disputed');
    });

    // A replay must rebuild the EXACT quarantine image, not just the pre-quarantine row.
    // Reconstructing only the before-row would discard an edit made outside the stamp after
    // quarantine, mint a fresh after_hash, and let a later restore silently drop that edit.
    it('refuses a replay (and the original receipt) when metadata changed outside the stamp', () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]), metadata_json: '{"k":9}' });
      const manifest = page(after);
      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.quarantined, 1);

      // Unchanged replay: idempotent, and the reported after_hash is byte-identical.
      const cleanReplay = audit().applyAuditManifest({ manifest });
      assert.equal(cleanReplay.replayed, 1);
      assert.equal(cleanReplay.rows[0].after_hash, receipt.rows[0].after_hash);
      const clean = readRow(id);

      // 1) A key added OUTSIDE the stamp after quarantine.
      const withExtra = JSON.parse(clean.metadata_json);
      withExtra.injected = true;
      rawUpdate(id, 'metadata_json', JSON.stringify(withExtra));
      assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'candidate_replay_metadata_changed' });
      assert.deepEqual(audit().restoreAuditManifest({ receipt }), { ok: false, reason: 'restore_after_hash_mismatch' });
      assert.equal(readRow(id).status, 'disputed');

      // 2) An EXTRA field added to the stamp itself — also refused, on both paths.
      rawUpdate(id, 'metadata_json', clean.metadata_json); // back to the exact image apply wrote
      assert.equal(hashRow(readRow(id)), receipt.rows[0].after_hash);
      const withStampField = JSON.parse(clean.metadata_json);
      withStampField.agent_memory_audit.extra = 'x';
      rawUpdate(id, 'metadata_json', JSON.stringify(withStampField));
      assert.deepEqual(audit().applyAuditManifest({ manifest }), { ok: false, reason: 'candidate_replay_metadata_changed' });
      assert.deepEqual(audit().restoreAuditManifest({ receipt }), { ok: false, reason: 'restore_after_hash_mismatch' });
      assert.equal(readRow(id).status, 'disputed');

      // Back to the pristine image: both replay and restore work again.
      rawUpdate(id, 'metadata_json', clean.metadata_json);
      assert.equal(audit().applyAuditManifest({ manifest }).replayed, 1);
      assert.equal(audit().restoreAuditManifest({ receipt }).restored, 1);
      assert.equal(readRow(id).metadata_json, '{"k":9}');
    });

    // The paging envelope is validated even after the digest is recomputed, so a caller
    // who edits and re-seals a manifest cannot widen the batch or smuggle rows outside the page.
    it('refuses a re-sealed manifest whose paging envelope or candidate range is inconsistent', () => {
      const after = mark();
      row({ extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]) });
      const base = page(after);
      assert.equal(base.candidates.length, 1);
      const refuse = (mutate, reason) => {
        const manifest = JSON.parse(JSON.stringify(base));
        mutate(manifest);
        assert.deepEqual(audit().applyAuditManifest({ manifest: reseal(manifest) }), { ok: false, reason }, reason);
      };
      // Strict integers: a numeric string, float, boolean or out-of-range limit is refused.
      refuse((m) => { m.limit = 0; }, 'invalid_manifest_paging');
      refuse((m) => { m.limit = 201; }, 'invalid_manifest_paging');
      refuse((m) => { m.limit = 1.5; }, 'invalid_manifest_paging');
      refuse((m) => { m.limit = '200'; }, 'invalid_manifest_paging');
      // scanned/has_more/cursor consistency.
      refuse((m) => { m.scanned = m.limit + 1; }, 'invalid_manifest_paging');
      refuse((m) => { m.scanned = -1; }, 'invalid_manifest_paging');
      refuse((m) => { m.has_more = 'yes'; }, 'invalid_manifest_paging');
      refuse((m) => { m.has_more = true; }, 'invalid_manifest_paging'); // a short page cannot claim more
      refuse((m) => { m.after_rowid = -1; }, 'invalid_manifest_paging');
      refuse((m) => { m.next_after_rowid = -1; }, 'invalid_manifest_paging');
      // Page counts must agree with the rows.
      refuse((m) => { m.page.scanned = 99; }, 'invalid_manifest_paging');
      refuse((m) => { m.page.candidates = 99; }, 'invalid_manifest_paging');
      refuse((m) => { m.page.classification_counts.noise += 1; }, 'invalid_manifest_paging');
      refuse((m) => { m.page.classification_counts.bogus = 0; }, 'invalid_manifest_paging');
      // Candidate rowids must sit inside the declared page and be strictly ordered.
      refuse((m) => { m.candidates[0].rowid = m.after_rowid; }, 'invalid_candidate_range');
      refuse((m) => { m.candidates[0].rowid = m.next_after_rowid + 1; }, 'invalid_candidate_range');
      // Widening the batch cannot sneak past the digest either.
      refuse((m) => { m.candidates.push({ ...m.candidates[0], id: 'x' }); }, 'manifest_too_large');
      // And the untouched base still applies.
      assert.equal(audit().applyAuditManifest({ manifest: base }).quarantined, 1);
    });

    // An empty page quarantines nothing; restoring that receipt is the same no-op.
    it('applies and restores a valid empty receipt as a symmetric no-op', () => {
      const after = mark();
      const untouched = row({ subject: 'audit-empty-no-refs' }); // no refs -> unsupported, never a candidate
      const before = hashRow(readRow(untouched));
      const manifest = page(after);
      assert.equal(manifest.scanned, 1);
      assert.equal(manifest.candidates.length, 0);
      assert.deepEqual(manifest.page.classification_counts, {
        valuable: 0, superseded: 0, archive: 0, noise: 0, duplicate: 0, unsupported: 1,
      });

      const receipt = audit().applyAuditManifest({ manifest });
      assert.equal(receipt.ok, true);
      assert.equal(receipt.quarantined, 0);
      assert.equal(receipt.replayed, 0);
      assert.deepEqual(receipt.rows, []);

      const restored = audit().restoreAuditManifest({ receipt });
      assert.equal(restored.ok, true);
      assert.equal(restored.action, 'restore');
      assert.equal(restored.restored, 0);
      assert.equal(restored.replayed, 0);
      assert.deepEqual(restored.rows, []);
      assert.equal(hashRow(readRow(untouched)), before, 'an empty receipt writes nothing');
      assert.equal(readRow(untouched).status, 'active');
    });
  });

  // The EXPLICIT integrity audit (policy 2) and the policy-1 legacy-coding regression. Registered
  // ONCE here (inside the same describe/runner lifecycle) — no new `.test.js` file is added.
  require('../../helpers/agent-memory-integrity-audit-contracts').registerAgentMemoryIntegrityAuditContracts(S);
};
