// @test-inputs: ../lib/program/owner-words-match.js ../lib/program/grants.js ../../shared/conversation-provenance.js
'use strict';

// CTM-DELIVERY CONTAINMENT (the replacement for the earlier, too-permissive producer containment).
// A programmatic-submission ledger entry S disqualifies a human transcript row R only when S could have
// PRODUCED R (timing) AND S is NOT itself a CTM delivery. CTM types its own delivery envelope into the
// terminal, so the provider row it produces carries that envelope and classifies `peer` — never the
// owner's `human` row. Before any containment rule the matcher refused the owner as
// `programmatic_match` whenever ANY earlier/within-skew entry merely QUOTED the words, so CTM's own
// program notices — which append the question's `how_to_answer`, a quoted restatement of the
// exact words to say — refused the owner's row.
//
// WHY THE ENVELOPE, NOT THE EARLIER CONTAINMENT. That rule asked whether the row CONTAINS the entry's text,
// which relies on the recorded row being byte-for-byte the typed text; any transformation between the
// PTY bytes and the JSONL row would let a CTM-typed row pass. The envelope is the FIRST bytes CTM
// types, so a CTM-produced row still classifies `peer`. The classifier is the SHARED one,
// `@memda/shared/conversation-provenance#matchCtmDeliveryEnvelope`.
//
// Six such notices, 9–82 min before the owner row, → the words are ACCEPTED.
// An entry that is NOT a CTM delivery and whose whole text IS the row → still `programmatic_match`
//   (anti-forgery untouched), INCLUDING a hash-only entry of the quote.
// The one-character "A" cases live in tests/owner-questions.test.js and still
//   pass — this file covers the multi-character case the one-character filter never covered.
//
// Tier: unit — the matcher and the grants door are PURE (no store, no clock, no I/O).

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  matchOwnerWordsRow, submissionIsCtmDelivery, normalizeQuoteText, submissionTextHash,
} = require('../lib/program/owner-words-match');
const grants = require('../lib/program/grants');

const QUOTE = 'go box-a restart';
const ROW_AT = '2026-01-15T12:00:00.000Z';        // the owner row's own timestamp
const ROW_AT_MS = Date.parse(ROW_AT);
const noticeAt = (minutesBefore) => new Date(ROW_AT_MS - minutesBefore * 60_000).toISOString();

// The notice shape: CTM's program notice ends with the question's how_to_answer, so it CONTAINS the
// quote verbatim AND leads with CTM's `[program <label>] N updates` delivery header.
const notice = (n) => `[program prg_0000000000000000] ${n} updates · owner question open\n`
  + '- lane example-lane: working — reply to your message\n'
  + `Reply with the quoted words "${QUOTE}" to approve.`;

const ownerRow = () => ({ text: QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'row-owner' });
const match = (programmaticSubmissions) => matchOwnerWordsRow({
  transcriptRows: [ownerRow()], programmaticSubmissions, quoteNorm: normalizeQuoteText(QUOTE),
});

test('six CTM program notices quoting the how_to_answer 9–82 min earlier do NOT disqualify the owner row', () => {
  // The ledger rows sat 9–82 min BEFORE the owner's row — inside the "could have produced" window, so
  // before this fix they refused it.
  const gaps = [82, 70, 55, 40, 20, 9];
  const submissions = gaps.map((m, i) => ({ id: `pe-${435 + i}`, text: notice(i + 1), at: noticeAt(m), ownerDevice: false }));
  for (const s of submissions) assert.ok(s.text.includes(QUOTE), 'the notice embeds the quote');
  for (const s of submissions) assert.equal(submissionIsCtmDelivery(s), true, 'the notice is a CTM delivery');

  const verdict = match(submissions);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.reason, 'ok');
  assert.equal(verdict.row.row_ref, 'row-owner', 'the owner\'s own row is the one attested');

  // The SAME fixture through the grants door (attestOwnerWords) accepts too.
  const g = grants.attestOwnerWords({
    action: 'restart_primary', target: { machine: 'box-a' }, quote: QUOTE,
    transcriptRows: [ownerRow()], programmaticSubmissions: submissions,
  });
  assert.equal(g.ok, true, JSON.stringify(g));
});

test('a NON-delivery entry whose WHOLE text IS the row still refuses (anti-forgery untouched)', () => {
  for (const entry of [
    { text: QUOTE, at: noticeAt(30) },
    { preview: QUOTE, at: noticeAt(30) },
    { text: QUOTE }, // no usable `at` stays conservative
    { textHash: submissionTextHash(normalizeQuoteText(QUOTE)), at: noticeAt(30) }, // hash-only of the quote
  ]) {
    const verdict = match([entry]);
    assert.equal(verdict.ok, false, JSON.stringify(entry));
    assert.equal(verdict.reason, 'programmatic_match', JSON.stringify(entry));
  }
});

test("submissionIsCtmDelivery: CTM envelopes true; composer text / hash-only false", () => {
  // The three CTM delivery families the shared classifier owns.
  assert.equal(submissionIsCtmDelivery({ text: '[program prg_x] 2 updates · hi' }), true);
  assert.equal(submissionIsCtmDelivery({ text: '<session-ask id="a">\nq\n</session-ask>' }), true);
  assert.equal(submissionIsCtmDelivery({ text: '[CTM] Delegated worker w1 stopped: boom' }), true);
  // preview-only entry: a preview is a prefix of the real delivery, so the envelope still shows.
  assert.equal(submissionIsCtmDelivery({ preview: '[program prg_x] 1 update' }), true);
  // NOT a CTM delivery: a composer/web.submit_prompt sentence, a plain quote, an unrelated notice.
  assert.equal(submissionIsCtmDelivery({ text: QUOTE }), false);
  assert.equal(submissionIsCtmDelivery({ text: 'yes, push. I approve' }), false);
  assert.equal(submissionIsCtmDelivery({ preview: 'push memda' }), false);
  // hash-only (nothing known about the text) -> conservative, not a delivery.
  assert.equal(submissionIsCtmDelivery({ textHash: submissionTextHash(QUOTE) }), false);
  assert.equal(submissionIsCtmDelivery({}), false);
  assert.equal(submissionIsCtmDelivery(null), false);
});

test("multi-char rule: a CTM notice embedding the words is accepted, a NON-delivery entry is refused", () => {
  const row = { text: 'proceed', at: ROW_AT, provenance: 'human', row_ref: 'r-two' };
  const v = (programmaticSubmissions) => matchOwnerWordsRow({ transcriptRows: [row], programmaticSubmissions, quoteNorm: 'proceed' });
  // (a) a CTM delivery notice EMBEDS the owner's words — it cannot have produced a `human` row -> accepted.
  assert.equal(v([{ text: `[program prg_1] 1 update · Reply with the quoted words "proceed" to approve`, at: ROW_AT }]).ok, true);
  // (b) a NON-delivery entry embedding the words keeps today's conservative substring rule -> refused.
  assert.equal(v([{ text: 'please proceed with the plan', at: ROW_AT }]).reason, 'programmatic_match');
  // (c) a non-delivery entry whose whole text IS the row -> refused.
  assert.equal(v([{ text: 'proceed', at: ROW_AT }]).reason, 'programmatic_match');
});
