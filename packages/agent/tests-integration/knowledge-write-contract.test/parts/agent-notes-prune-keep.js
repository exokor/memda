'use strict';
// Continuation: the bootstrap-prune "the last copy of a note's source is never destroyed"
// case lives in this part so parts/agent-notes.js stays under the file-size cap. It is registered
// FROM agent-notes.js -- the part that owns the fixtures it drives (`feedItem`, `writeSubscriberNote`,
// `provenanceRows`, the live per-test CTM session) -- and adds no runner of its own: it is nested
// inside that part's `describe`, so the one brain clone/cleanup hook and the per-test session
// allocation still apply, exactly like the other registrations there.
//
// No new `.test.js` entry exists and no split plan changes: the entry loader keeps its plan-order
// requires, and this part is wired the way the sibling parts (agent-notes/agent-audit/
// agent-audit-cli) already are.
const assert = require('node:assert/strict');
const brain = require('../../../brain.js');
const {
  applyConversationSnapshotPage,
  finishConversationBootstrap,
} = require('../../../loops/brain-custom-writes');

exports.register = (S, { feedItem, writeSubscriberNote, provenanceRows, ctmSession }) => {
  S.describe('subscriber bootstrap prune keep', () => {
    // Bootstrap stale pruning (the twin of the prune-keep case, owner rule "no data loss"): a walk that no longer
    // holds a source prunes it ONLY when an equal-content row survives the walk -- and then the note
    // it backed goes with it, exactly as before.
    S.it('a bootstrap prune drops a note only when the walk still holds its content under another key', () => {
      const db = brain.getDb();
      const CTM_SESSION = ctmSession();

      const pruned = feedItem('sub-inv-prune');
      applyConversationSnapshotPage({ items: [pruned], state: { epoch: 'epoch-feed' }, firstPage: true, originSchema: 1 });
      const noteD = writeSubscriberNote(pruned, 'inv-prune');
      assert.equal(noteD.ok, true);
      // The walk holds the source's exact content under ANOTHER stable key: that equal-content desired
      // row is the survivor the prune requires.
      const twin = feedItem('sub-inv-prune-twin', { text: pruned.text });
      applyConversationSnapshotPage({ items: [twin], state: { epoch: 'epoch-feed' }, firstPage: true, originSchema: 1 });
      const done = finishConversationBootstrap({ state: {}, batchLimit: 500 });
      assert.equal(done.done, true);
      assert.equal(done.pruned, 1, 'only the re-projected stale source is pruned');
      assert.equal(
        db.prepare('SELECT text FROM conversation_projection_v2 WHERE stable_key=?').get(pruned.stableKey),
        undefined, 'the stale source row is gone',
      );
      assert.equal(brain.getKnowledge(noteD.id), null, 'the pruned source takes its note with it');
      assert.equal(provenanceRows(noteD.id).length, 0);
      assert.deepEqual(
        db.prepare('SELECT stable_key FROM conversation_projection_v2 WHERE session_id=? AND kind=? AND text=?')
          .all(CTM_SESSION, pruned.kind, pruned.text).map((row) => row.stable_key),
        [twin.stableKey], 'exactly one row still holds that content',
      );

      // A stale source whose content exists NOWHERE else keeps its row, its origin and its note.
      const orphan = feedItem('sub-inv-orphan');
      applyConversationSnapshotPage({ items: [orphan], state: { epoch: 'epoch-feed' }, firstPage: true, originSchema: 1 });
      const noteE = writeSubscriberNote(orphan, 'inv-orphan');
      assert.equal(noteE.ok, true);
      applyConversationSnapshotPage({ items: [], state: { epoch: 'epoch-feed' }, firstPage: true, originSchema: 1 });
      const keptRun = finishConversationBootstrap({ state: {}, batchLimit: 500 });
      assert.equal(keptRun.done, true);
      assert.ok(keptRun.kept >= 1, `the orphan is counted as kept, saw ${keptRun.kept}`);
      const orphanRow = db.prepare('SELECT text, visible FROM conversation_projection_v2 WHERE stable_key=?').get(orphan.stableKey);
      assert.equal(orphanRow && orphanRow.text, orphan.text, 'the last copy keeps its row and its exact text');
      assert.equal(orphanRow.visible, 1, 'and stays visible to the product readers');
      assert.equal(
        db.prepare("SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?").get(orphan.stableKey).origin,
        'ctm', 'its origin stays ctm, so a later native backfill cannot silently rewrite it',
      );
      assert.ok(brain.getKnowledge(noteE.id), 'and it keeps its note');
      assert.equal(provenanceRows(noteE.id).length, 1);
    });
  });
};
