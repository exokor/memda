'use strict';

// Correction-proof cases for the owner-voice store, registered by
// tests-integration/owner-voice.test.js (it hit the 1500-line entry cap; a helper keeps the tests-integration
// file count unchanged).
//
// A rule candidate captured from an automatic voice correction is PENDING until a RETAINED,
// same-session source proves the owner wrote those bytes. These cases hold that line end to end through
// the real recall door and the real pack: an unproved candidate is withheld, a proved one becomes a
// verified rule on the SAME stored row, another session's custody proves nothing, and an oversize
// correction is refused WHOLE rather than truncated into a candidate.
//
// The data dir / brain fixture, the pack-and-recall handles, the module constants and
// `commitProvedOwnerPrompt` all come from ./owner-voice-fixture.js — the same fixture
// owner-voice.test.js installs, so the live-data guard (an inherited MEMDA_DATA_DIR is adopted only
// when it is provably disposable) has one implementation, not two.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');

const { CORRECTION, AUTOMATIC, EXPLICIT } = require('./owner-voice-fixture.js');

// `ownerVoice` is the caller's already-installed fixture (its own top-level before() ran setup()).
function registerOwnerVoiceCorrectionProof(ownerVoice) {
  let brain = null;
  let writingTools = null;
  let agentMemoryTools = null;
  let jobKind = null;
  let freshBrainDb = null;
  let ruleRows = null;
  let recallDeps = null;
  let correctionArgs = null;
  let commitProvedOwnerPrompt = null;

  describe('correction proof', () => {
    before(() => {
      ({ brain, writingTools, agentMemoryTools, jobKind, freshBrainDb, ruleRows, recallDeps, correctionArgs,
        commitProvedOwnerPrompt } = ownerVoice);
    });

    it('an automatic voice correction writes ONE pending candidate, never a verified rule', async () => {
      freshBrainDb();
      const kind = jobKind.classifyJobKind(CORRECTION);
      assert.equal(kind.family, 'prose');
      assert.equal(kind.author, 'owner', 'precondition: the correction prompt itself classifies as owner prose');

      const first = await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC);
      assert.equal(first.status, 'ok');
      assert.ok(first.recorded_rule_id, 'the id of the rule the turn produced rides back');

      const rows = ruleRows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, CORRECTION, 'the rule IS the owner\'s own words');
      const meta = JSON.parse(rows[0].metadata);
      assert.equal(meta.kind, 'dont');
      assert.equal(meta.origin, 'voice_correction');
      assert.equal(meta.candidate, true);
      assert.equal(meta.cue, 'en_bad_draft');
      assert.equal(meta.session_id, 'sess-w7');
      assert.equal(meta.revoked_at, null);
      // Nothing retains these bytes as the owner's words yet, so the candidate is PENDING — it is
      // never applied as a verified rule and never rendered as "owner said".
      const pending = writingTools.buildVoicePack({ genre: 'other', surface: 'slack', buildIndex: false });
      assert.equal(pending.rules.some((rule) => rule.text === CORRECTION), false,
        'an unproved candidate is withheld, never a verified rule');

      // ...and the SAME stored row becomes eligible the moment a retained SAME-SESSION source proves the
      // owner wrote it: no second row, no new marker, no promotion pass.
      commitProvedOwnerPrompt('sess-w7', CORRECTION);
      const proved = writingTools.buildVoicePack({ genre: 'other', surface: 'slack', buildIndex: false });
      assert.ok(proved.rules.some((rule) => rule.text === CORRECTION), 'a proved candidate is a verified rule');
      assert.equal(ruleRows().length, 1, 'delayed proof promotes the SAME stored row, never a second one');

      // Repeat: the deterministic source_id dedups it to the one row, and no new id is reported.
      assert.equal((await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC)).recorded_rule_id, undefined);
      // A caller that is not CTM's automatic hook records nothing, however the words read.
      for (const context of [EXPLICIT, {}, { memoryTelemetry: { client: 'claude', surface: 'unknown' } }]) {
        assert.equal((await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), context)).recorded_rule_id, undefined);
      }
      assert.equal(ruleRows().length, 1);
      brain.closeDb(true);
    });

    it('revoking the candidate removes it from the pack', async () => {
      freshBrainDb();
      await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC);
      commitProvedOwnerPrompt('sess-w7', CORRECTION);
      const row = ruleRows()[0];
      assert.ok(row, 'precondition: one candidate rule exists');
      assert.equal(writingTools.buildVoicePack({ genre: 'other', surface: 'slack', buildIndex: false })
        .rules.some((rule) => rule.text === CORRECTION), true, 'precondition: the proved candidate is selected');
      assert.equal((await writingTools.recordVoice({ kind: 'revoke', target_id: row.id })).ok, true);
      const pack = writingTools.buildVoicePack({ genre: 'other', surface: 'slack', buildIndex: false });
      assert.equal(pack.rules.some((rule) => rule.text === CORRECTION), false, 'a revoked rule is never selected again');
      assert.equal(ruleRows().length, 1, 'revocation is an UPDATE, never a delete');
      brain.closeDb(true);
    });

    it('a candidate is proved only by custody in ITS OWN session', async () => {
      freshBrainDb();
      await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC);
      assert.equal(ruleRows().length, 1);
      const selected = () => writingTools.buildVoicePack({ genre: 'other', surface: 'slack', buildIndex: false })
        .rules.some((rule) => rule.text === CORRECTION);

      // A REAL proved owner prompt — in a DIFFERENT CTM session. The candidate's own scope is `sess-w7`,
      // so another session's custody is a proof of a different root and never makes this row eligible.
      commitProvedOwnerPrompt('sess-other', CORRECTION);
      assert.equal(selected(), false, "another session's custody never proves this session's candidate");

      // ...and the row becomes eligible with no new row once the SAME session retains the custody.
      commitProvedOwnerPrompt('sess-w7', CORRECTION);
      assert.equal(selected(), true, 'the same-session proof promotes the SAME stored row');
      assert.equal(ruleRows().length, 1);
      brain.closeDb(true);
    });

    it('an oversize correction is refused WHOLE, never truncated into a candidate', async () => {
      freshBrainDb();
      // Two DIFFERENT prompts longer than the cap that share their whole first 300 characters: a
      // truncate-before-hash capture would collapse both into ONE candidate identity and would store
      // the owner misquoted.
      const shared = `${CORRECTION} ${'x'.repeat(400)}`;
      const oversizeA = `${shared} ALPHA`;
      const oversizeB = `${shared} BRAVO`;
      assert.ok(oversizeA.length > 300 && oversizeB.length > 300, 'precondition: both prompts are oversize');
      assert.notEqual(oversizeA, oversizeB, 'precondition: the two prompts are different');
      assert.equal(
        writingTools.voiceRuleSourceId(oversizeA.slice(0, 300)),
        writingTools.voiceRuleSourceId(oversizeB.slice(0, 300)),
        'precondition: a truncated capture really does collide on ONE identity',
      );
      for (const query of [oversizeA, oversizeB]) {
        const kind = jobKind.classifyJobKind(query);
        assert.equal(kind.family, 'prose', 'precondition: the oversize prompt is still owner prose');
        assert.equal(kind.author, 'owner');
        assert.equal(jobKind.matchVoiceCorrection(query), 'en_bad_draft', 'precondition: the cue still fires');
        const out = await agentMemoryTools.executeRecall(
          recallDeps(), { query, parent_agent_session_id: 'sess-w7', job_kind: kind }, AUTOMATIC,
        );
        assert.equal(out.recorded_rule_id, undefined, 'an oversize correction records nothing');
        assert.equal(ruleRows().length, 0, 'no row exists for either oversize prompt');
      }

      // A SHORT exact correction is still captured, and a repeat is still the same one row.
      const first = await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC);
      assert.ok(first.recorded_rule_id, 'a short correction is captured');
      assert.equal(ruleRows()[0].content, CORRECTION, 'the rule IS the owner\'s words, never a slice');
      assert.equal((await agentMemoryTools.executeRecall(recallDeps(), correctionArgs(), AUTOMATIC)).recorded_rule_id, undefined);
      assert.equal(ruleRows().length, 1, 'the repeat dedups to the same stored row');
      brain.closeDb(true);
    });
  });
}

module.exports = { registerOwnerVoiceCorrectionProof };
