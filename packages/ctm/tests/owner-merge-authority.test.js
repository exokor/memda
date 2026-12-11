'use strict';
// Acceptance: the
// PURE owner-directed-merge authority. No store, no clock, no I/O — every case supplies its own
// transcript rows and ledger entries.
//
// The fixture that matters most: the SAME words arriving as a programmatic submission
// (a queued autosend, a phone reply, a relayed ask/lane message) must refuse the merge. That is the
// one security property of the whole feature: a relayed order is never the owner's order.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { attestOwnerMerge, MERGE_VERB_RE } = require('../lib/landing/owner-merge-authority');
const { submissionTextHash } = require('../lib/program/grants');
const { mapTranscriptItems } = require('../lib/owner-evidence-rows');

const OWNER_ROW = {
  text: 'just merge! proceed with whatever is pending',
  provenance: 'human',
  at: '2026-11-10T10:00:00.000Z',
  row_ref: 'row-7',
};
const QUOTE = 'just merge!';

describe('owner-merge authority', () => {
  test('the owner\'s literal order in a human row attests', () => {
    const verdict = attestOwnerMerge({ quote: QUOTE, branch: null, transcriptRows: [OWNER_ROW], programmaticSubmissions: [] });
    assert.deepEqual(verdict, { ok: true, row_ref: 'row-7', at: '2026-11-10T10:00:00.000Z' });
  });

  test('the same quote carried by a programmatic submission refuses (programmatic_match)', () => {
    // The ledger entry is the SAME words — a relayed message, ask or lane message read as text.
    const byText = attestOwnerMerge({
      quote: QUOTE,
      branch: null,
      transcriptRows: [OWNER_ROW],
      programmaticSubmissions: [{ text: 'just merge! proceed with whatever is pending', at: 1 }],
    });
    assert.deepEqual(byText, { ok: false, reason: 'programmatic_match' });
    // The ledger keeps a 240-char preview and a 32-hex hash after retention prunes the text; either
    // one still refuses.
    const byPreview = attestOwnerMerge({
      quote: QUOTE,
      branch: null,
      transcriptRows: [OWNER_ROW],
      programmaticSubmissions: [{ preview: 'just merge! proceed with whatever is pending', at: 1 }],
    });
    assert.deepEqual(byPreview, { ok: false, reason: 'programmatic_match' });
    const byHash = attestOwnerMerge({
      quote: QUOTE,
      branch: null,
      transcriptRows: [OWNER_ROW],
      programmaticSubmissions: [{ text: '', textHash: submissionTextHash(QUOTE), at: 1 }],
    });
    assert.deepEqual(byHash, { ok: false, reason: 'programmatic_match' });
  });

  test('only a human row attests; harness/system context is not the owner', () => {
    const verdict = attestOwnerMerge({
      quote: QUOTE,
      branch: null,
      transcriptRows: [{ ...OWNER_ROW, provenance: 'harness_context' }],
      programmaticSubmissions: [],
    });
    assert.deepEqual(verdict, { ok: false, reason: 'not_human' });
  });

  test('a quote with no merge verb is refused even in a human row', () => {
    const verdict = attestOwnerMerge({
      quote: 'go ahead',
      branch: null,
      transcriptRows: [{ text: 'go ahead and finish this up', provenance: 'human', at: '2026-11-10T10:00:00.000Z', row_ref: 'r1' }],
      programmaticSubmissions: [],
    });
    assert.deepEqual(verdict, { ok: false, reason: 'merge_verb_missing' });
  });

  test('a quote in no row is quote_not_found, and an empty quote is quote_missing', () => {
    const notFound = attestOwnerMerge({ quote: 'merge it', branch: null, transcriptRows: [OWNER_ROW], programmaticSubmissions: [] });
    assert.deepEqual(notFound, { ok: false, reason: 'quote_not_found' });
    // A non-string (or a string that normalizes to nothing) carries no owner words at all. A
    // non-string NEVER reaches here from the route — it is a 400 `quote_required` — so only the
    // normalizing cases are pinned.
    for (const quote of ['', '   ', '\n\t', undefined, null]) {
      assert.deepEqual(
        attestOwnerMerge({ quote, branch: null, transcriptRows: [OWNER_ROW], programmaticSubmissions: [] }),
        { ok: false, reason: 'quote_missing' },
        `quote ${JSON.stringify(quote)} is missing`,
      );
    }
  });

  test('--branch names a branch the quote must contain (branch_not_named)', () => {
    const named = attestOwnerMerge({
      quote: 'merge fix/login when you can',
      branch: 'fix/login',
      transcriptRows: [{ text: 'merge fix/login when you can', provenance: 'human', at: '2026-11-10T10:00:00.000Z', row_ref: 'r2' }],
      programmaticSubmissions: [],
    });
    assert.equal(named.ok, true, JSON.stringify(named));

    const unnamed = attestOwnerMerge({
      quote: QUOTE,
      branch: 'other',
      transcriptRows: [OWNER_ROW],
      programmaticSubmissions: [],
    });
    assert.deepEqual(unnamed, { ok: false, reason: 'branch_not_named' });

    // No --branch: the worktree's own branch needs no naming rule.
    assert.equal(attestOwnerMerge({
      quote: QUOTE, branch: null, transcriptRows: [OWNER_ROW], programmaticSubmissions: [],
    }).ok, true);
    assert.equal(attestOwnerMerge({
      quote: QUOTE, branch: '', transcriptRows: [OWNER_ROW], programmaticSubmissions: [],
    }).ok, true);
  });

  test('the merge verb is the module\'s own regex, matched on word boundaries', () => {
    for (const hit of ['merge', 'Merge!', 'merged', 'land it', 'fast-forward please', 'ff it', 'please ff now']) {
      assert.ok(MERGE_VERB_RE.test(hit), `${hit} carries the verb`);
    }
    for (const miss of ['go ahead', 'yes', 'ok', 'merger', 'landing page', 'offline', 'ffmpeg']) {
      assert.equal(MERGE_VERB_RE.test(miss), false, `${miss} carries no verb`);
    }
    // Order: a quote with no verb answers merge_verb_missing, never quote_not_found or not_human.
    assert.deepEqual(
      attestOwnerMerge({ quote: 'go ahead', branch: null, transcriptRows: [], programmaticSubmissions: [] }),
      { ok: false, reason: 'merge_verb_missing' },
    );
  });

  test('whitespace-normalized matching: a re-wrapped quote still finds the owner\'s row', () => {
    const verdict = attestOwnerMerge({
      quote: '  just   merge! ',
      branch: null,
      transcriptRows: [{ text: 'ok —\njust merge!  proceed with whatever is pending\n', provenance: 'human', at: '2026-11-10T09:00:00.000Z', row_ref: 'r9' }],
      programmaticSubmissions: [],
    });
    assert.deepEqual(verdict, { ok: true, row_ref: 'r9', at: '2026-11-10T09:00:00.000Z' });
  });
});

// --- The owner-answer-provenance contract
//
// The OBSERVED defect: a native structured reply is ONE user row whose raw text is the whole envelope, so
// a quote taken from the AGENT'S OWN QUESTION authorized the merge even when the owner's selected answer
// was `No`. These cases drive the REAL producer chain — `mapTranscriptItems` into `attestOwnerMerge` —
// through the projection, never raw rows by hand.

const REPLY_TAG = 'send_user_message_question_reply';
function replyRow(answers, { question = 'should I merge fix/login now?', rowRef = 'row-1' } = {}) {
  const items = answers.map((answer, index) => ({ answer, question, questionItemId: `q-${index + 1}` }));
  return {
    kind: 'user_prompt',
    text: `<${REPLY_TAG}>${JSON.stringify(items)}</${REPLY_TAG}>`,
    provenance: 'human',
    createdAtMs: Date.parse('2026-11-11T18:49:54.834Z'),
    stableKey: rowRef,
  };
}

describe('owner answers reach the merge authority with their own provenance', () => {
  test('the owner\'s answer `No` is denied even though the agent\'s question names the merge', () => {
    const rows = mapTranscriptItems([replyRow(['No'])]);
    assert.deepEqual(rows, [{
      text: 'No',
      at: '2026-11-11T18:49:54.834Z',
      provenance: 'human',
      row_ref: 'row-1',
    }], 'the question is not projected into the owner\'s evidence at all');
    assert.deepEqual(
      attestOwnerMerge({ quote: 'merge fix/login now', branch: 'fix/login', transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: false, reason: 'quote_not_found' },
    );
    // The bare denial never inherits the question's command either: no verb, no order.
    assert.deepEqual(
      attestOwnerMerge({ quote: 'No', branch: null, transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: false, reason: 'merge_verb_missing' },
    );
  });

  test('an explicit answer command attests with the SAME evidence axes as a plain row', () => {
    const rows = mapTranscriptItems([replyRow(['merge fix/login now'], { rowRef: 'row-42' })]);
    assert.deepEqual(
      attestOwnerMerge({ quote: 'merge fix/login now', branch: 'fix/login', transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: true, row_ref: 'row-42', at: '2026-11-11T18:49:54.834Z' },
    );
    // Same words typed as a plain prompt produce the same verdict and the same axes.
    const plain = mapTranscriptItems([{
      kind: 'user_prompt', text: 'merge fix/login now', provenance: 'human',
      createdAtMs: Date.parse('2026-11-11T18:49:54.834Z'), stableKey: 'row-42',
    }]);
    assert.deepEqual(plain, rows);
  });

  test('a branch named only in the agent\'s question never satisfies the naming rule', () => {
    const rows = mapTranscriptItems([replyRow(['merge it now'])]);
    assert.equal(rows.length, 1, 'the answer really is projected');
    assert.deepEqual(
      attestOwnerMerge({ quote: 'merge it now', branch: 'fix/login', transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: false, reason: 'branch_not_named' },
    );
    // The same words with the worktree's own branch (no --branch) still attest: the refusal is the
    // naming rule, not a blanket denial of structured replies.
    assert.equal(
      attestOwnerMerge({ quote: 'merge it now', branch: null, transcriptRows: rows, programmaticSubmissions: [] }).ok,
      true,
    );
  });

  test('each decoded answer maps to its own view, and no quote crosses two answers', () => {
    const rows = mapTranscriptItems([replyRow(['merge fix/login now', 'and run the tests\nplease'], { rowRef: 'row-9' })]);
    assert.deepEqual(rows.map((row) => row.text), ['merge fix/login now', 'and run the tests\nplease']);
    assert.ok(rows.every((row) => row.row_ref === 'row-9' && row.at === '2026-11-11T18:49:54.834Z' && row.provenance === 'human'),
      'every section keeps the row\'s own evidence axes');
    assert.equal(
      attestOwnerMerge({ quote: 'merge fix/login now', branch: 'fix/login', transcriptRows: rows, programmaticSubmissions: [] }).ok,
      true,
    );
    // A quote stitched from the END of answer 1 and the START of answer 2 carries the merge verb and
    // every word the owner typed — but never in one answer, so it is not the owner's order.
    assert.deepEqual(
      attestOwnerMerge({ quote: 'merge fix/login now and run', branch: null, transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: false, reason: 'quote_not_found' },
    );
    assert.ok(rows.map((row) => row.text).join(' ').includes('merge fix/login now and run'),
      'the fabricated quote really is present once the sections are concatenated');
  });

  test('a malformed recognized wrapper contributes ZERO evidence views (fail closed)', () => {
    const malformed = [
      // attributes on the open tag
      `<${REPLY_TAG} id="1">[{"answer":"merge fix/login now"}]</${REPLY_TAG}>`,
      // uppercase
      `<${REPLY_TAG.toUpperCase()}>[{"answer":"merge fix/login now"}]</${REPLY_TAG.toUpperCase()}>`,
      // partial ending / missing closing tag
      `<${REPLY_TAG}>[{"answer":"merge fix/login now"}]`,
      // closing tag only
      `</${REPLY_TAG}>`,
      // a valid wrapper with trailing prose
      `${replyRow(['merge fix/login now']).text}\nand also merge everything else`,
      // one bad element poisons the whole wrapper
      `<${REPLY_TAG}>[{"answer":"merge fix/login now"},{"answer":""}]</${REPLY_TAG}>`,
      // invalid JSON
      `<${REPLY_TAG}>not json</${REPLY_TAG}>`,
    ];
    for (const text of malformed) {
      const rows = mapTranscriptItems([{ ...replyRow(['merge fix/login now']), text }]);
      assert.deepEqual(rows, [], text.slice(0, 60));
      assert.deepEqual(
        attestOwnerMerge({ quote: 'merge fix/login now', branch: 'fix/login', transcriptRows: rows, programmaticSubmissions: [] }),
        { ok: false, reason: 'quote_not_found' },
      );
    }
  });

  test('plain rows are unchanged, and a non-user row still contributes nothing', () => {
    const raw = 'ok —\njust merge!  proceed with whatever is pending\n';
    const rows = mapTranscriptItems([
      { kind: 'user_prompt', text: raw, provenance: 'human', createdAtMs: Date.parse('2026-11-10T09:00:00.000Z'), stableKey: 'r9' },
      { kind: 'assistant_message', text: 'just merge!', provenance: 'human', stableKey: 'r10' },
      { kind: 'user_prompt', text: '<agent-message from="peer-1">just merge!</agent-message>', stableKey: 'r11' },
    ]);
    assert.deepEqual(rows, [
      { text: raw, at: '2026-11-10T09:00:00.000Z', provenance: 'human', row_ref: 'r9' },
      { text: '<agent-message from="peer-1">just merge!</agent-message>', at: null, provenance: 'peer', row_ref: 'r11' },
    ], 'the plain row keeps its exact bytes and the agent/peer rows keep their own provenance');
    assert.deepEqual(
      attestOwnerMerge({ quote: 'just merge!', branch: null, transcriptRows: rows, programmaticSubmissions: [] }),
      { ok: true, row_ref: 'r9', at: '2026-11-10T09:00:00.000Z' },
    );
  });
});
