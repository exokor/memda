'use strict';

// The Memda half of the source-fidelity replay: the saved synthetic corpus
// (exactly the read model the CTM replay writes for drafts A and B) is handed to runWritingCheck
// through its `deps.fetchCorpus` seam, and the judge is a LITERAL fixed reply reduced to this
// synthetic family.
//
// The four outcomes this guards:
//   W-a  an absence claim whose `has_evidence` quote code can find is BLOCKING and fails evidence.ok;
//   W-b  the same shape on a silent packet is ADVISORY and leaves evidence.ok true;
//   W-c  a dispute with a reason clears the failure without deleting the finding;
//   W-d  a quote one word off the source never blocks;
//   W-e  the voice verdict is untouched by all of it.
//
// Synthetic data only: made-up names, ids, numbers. No test here makes a network or model call, and
// none starts a server. The fixture corpus files are the hand-written corpus bodies whose packets are
// the same synthetic packets the CTM replay (packages/ctm/tests-integration/
// source-fidelity-replay.test.js) builds on disk.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runWritingCheck } = require('../memory/writing-check-run');
require('../memory/writing-pack'); // registers the pack helpers with writing-check-run (usePack)
const { createTempBrain } = require('../tests/helpers/mcp-call');

const { setup, teardown } = createTempBrain('memda-source-replay-');

const FIXTURES = path.join(__dirname, 'fixtures', 'source-fidelity');
const CORPUS_A = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'corpus-case-a.json'), 'utf8'));
const CORPUS_B = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'corpus-case-b.json'), 'utf8'));
const DRAFT_A = fs.readFileSync(path.join(FIXTURES, 'draft-case-a.txt'), 'utf8');
const DRAFT_B = fs.readFileSync(path.join(FIXTURES, 'draft-case-b.txt'), 'utf8');

// The row the judge quotes and code can find, and a row quoted that is in NO passage.
const TABLE_ROW_QUOTE = 'Plot table, row 1: tomato seedlings planted by Alice Example in 2026 = 43; beds weeded = 12';
const TABLE_ROW_ABSENT = 'Plot table, row 9: tomato seedlings planted by Alice Example in 2026 = 99; beds weeded = 88';
const COUNT_LINE = 'Seedlings planted in 2026: 43';
const CLAIM_A = 'Alice Example has no 2026 record of planting seedlings.';
const CLAIM_B = 'Bob Example has no 2026 record of leading read-alongs.';

// The sentence the notice must carry when a blocking finding is NOT disputed.
const BLOCKING_SENTENCE = 'A blocking finding names a sentence a source this session read contradicts: '
  + 'change the sentence, or re-run the check with `disputed` naming the claim and why the source '
  + 'does not contradict it. Publishing that sentence as the owner is held until then.';

/** The six voice keys compared across runs. */
const VOICE_KEYS = ['ok', 'metrics', 'violations', 'notes', 'band', 'coverage'];

// Pinned for determinism: no pair-store/register network call, a constant learned band, and the
// source comparison ON (its default). Restored in after() (never set env at module top level).
const PINNED_ENV = { MEMDA_WRITING_PAIRS: '0', MEMDA_VOICE_LEARNED_BAND: '0', MEMDA_SOURCE_CHECK: '1' };
const savedEnv = {};

before(() => {
  setup();
  for (const [name, value] of Object.entries(PINNED_ENV)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
});

after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  teardown();
});

const ARGS_A = { draft: DRAFT_A, genre: 'evaluation', surface: 'doc', parent_agent_session_id: 'sess-writer' };

/** A `deps` pair: the saved corpus, and a literal judge reply. No network, no model, no clock. */
function depsFor(corpus, judgeReply) {
  return {
    calls: { fetch: 0, complete: 0 },
    fetchCorpus: async () => corpus,
    complete: async () => judgeReply,
  };
}

// The reply shape, answered literally: the relabel sentence as an absence claim whose evidence
// quote is the count line, plus the metrics row and one row that is in no passage.
const JUDGE_A = JSON.stringify({
  claims: [{ text: CLAIM_A, type: 'absence', sources_say: 'has_evidence', quote: COUNT_LINE }],
  omitted: [{ quote: TABLE_ROW_QUOTE }, { quote: TABLE_ROW_ABSENT }],
});
// The same claim on a packet that says nothing: the judge is silent, so it is unsupported, not false.
const JUDGE_B = JSON.stringify({
  claims: [{ text: CLAIM_B, type: 'absence', sources_say: 'silent', quote: '' }],
  omitted: [],
});
// One word off the source ("44" for "43"): code cannot find the quote, so nothing may block.
const JUDGE_A_OFF = JSON.stringify({
  claims: [{ text: CLAIM_A, type: 'absence', sources_say: 'has_evidence', quote: 'Seedlings planted in 2026: 44' }],
  omitted: [],
});

test('W-a: an absence claim with a verifiable has_evidence quote is blocking and fails evidence.ok', async () => {
  const deps = depsFor(CORPUS_A, JUDGE_A);
  const result = await runWritingCheck(ARGS_A, deps);

  const evidence = result.evidence;
  assert.equal(evidence.status, 'ran');
  assert.equal(evidence.ok, false);

  const contradicted = evidence.findings.filter((finding) => finding.code === 'absence_contradicted');
  assert.equal(contradicted.length, 1, 'exactly one absence_contradicted finding');
  assert.equal(contradicted[0].severity, 'blocking');
  assert.equal(contradicted[0].quote_verified, true);
  assert.equal(contradicted[0].claim, CLAIM_A);
  assert.equal(contradicted[0].quote, COUNT_LINE);
  assert.equal(contradicted[0].source, 'F1 (Read /tmp/packet-a.md)');

  // The number no packet carries becomes its own advisory finding, named by the number.
  const quantity = evidence.findings.filter((finding) => finding.code === 'quantity_not_in_sources');
  assert.equal(quantity.length, 1);
  assert.equal(quantity[0].claim, '5804');
  assert.equal(quantity[0].severity, 'advisory');

  // Only the omitted quote code can find survives; it never affects evidence.ok.
  assert.deepEqual(evidence.unused_source_facts, [{ quote: TABLE_ROW_QUOTE, source: 'F1 (Read /tmp/packet-a.md)' }]);

  // The notice is the FIRST key and names the blocking finding's two ways forward.
  assert.equal(Object.keys(result)[0], 'evidence_notice');
  assert.ok(result.evidence_notice.includes(BLOCKING_SENTENCE), result.evidence_notice);
});

test('W-b: an absence claim on a silent packet is advisory and leaves evidence.ok true', async () => {
  const result = await runWritingCheck({ ...ARGS_A, draft: DRAFT_B }, depsFor(CORPUS_B, JUDGE_B));

  assert.equal(result.evidence.status, 'ran');
  assert.equal(result.evidence.ok, true);
  assert.equal(result.evidence.findings.length, 1);
  assert.equal(result.evidence.findings[0].code, 'absence_unsupported');
  assert.equal(result.evidence.findings[0].severity, 'advisory');
  assert.equal(result.evidence.findings[0].quote_verified, false);
});

test('W-c: disputing the claim keeps the finding and clears the failure', async () => {
  const result = await runWritingCheck({
    ...ARGS_A,
    disputed: [{ claim: CLAIM_A, reason: 'the site log row shows 43 seedlings planted in the 2026 season' }],
  }, depsFor(CORPUS_A, JUDGE_A));

  const finding = result.evidence.findings.find((entry) => entry.code === 'absence_contradicted');
  assert.ok(finding, 'the finding is still reported');
  assert.equal(finding.disputed, true);
  assert.equal(result.evidence.ok, true);
  assert.ok(!result.evidence_notice.includes(BLOCKING_SENTENCE), 'a disputed finding is not held');
});

test('W-d: a quote one word off the source is advisory and never blocking', async () => {
  const result = await runWritingCheck(ARGS_A, depsFor(CORPUS_A, JUDGE_A_OFF));

  const unsupported = result.evidence.findings.filter((finding) => finding.code === 'absence_unsupported');
  assert.equal(unsupported.length, 1);
  assert.equal(unsupported[0].severity, 'advisory');
  assert.equal(unsupported[0].quote_verified, false);
  assert.ok(!result.evidence.findings.some((finding) => finding.severity === 'blocking'), 'nothing blocks');
  assert.equal(result.evidence.ok, true);
});

test('W-e: the voice keys are deep-equal to the evidence:false run', async () => {
  const voiceOnly = await runWritingCheck({ ...ARGS_A, evidence: false }, depsFor(CORPUS_A, JUDGE_A));
  const full = await runWritingCheck(ARGS_A, depsFor(CORPUS_A, JUDGE_A));

  assert.equal(voiceOnly.evidence.status, 'skipped');
  assert.equal(full.evidence.status, 'ran');
  for (const key of VOICE_KEYS) {
    assert.deepEqual(voiceOnly[key], full[key], `${key} moved between the voice-only and the full run`);
  }
});
