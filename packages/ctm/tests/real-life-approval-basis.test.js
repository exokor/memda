'use strict';

// The real-life approvals GATE — the truth table of approvalBasis over
// hand-written, obviously SYNTHETIC evidence rows (packages/shared/test-synthetic.js). No store, no
// clock and no I/O: every reader is injected through `deps`.
//
// UNIT tier. Every fixture uses a visibly synthetic placeholder (Person1 Example, Exampleville,
// example.com); this file never writes a real person, place, employer, event or figure.

const test = require('node:test');
const assert = require('node:assert/strict');
const synthetic = require('@memda/shared/test-synthetic');
const basis = require('../lib/real-life/approval-basis');

const REPO = '/synthetic/repo';
const REL = 'tests/fixtures/example-place.txt';
const VALUE = synthetic.place(0); // 'Exampleville'
const HASH = basis.valueSha256Of(VALUE);
const WORDS = `Approve ${REL} — the value is ${VALUE} (synthetic)`;

function requestFields(overrides = {}) {
  return { repo_root: REPO, path: REL, family: 'place', value_sha256: HASH, owner_words: WORDS, ...overrides };
}

function humanRow(text, extra = {}) {
  return { text, at: '2026-01-01T00:00:00.000Z', provenance: 'human', row_ref: 'row-1', ...extra };
}

function deps(extra = {}) {
  return { callerSessionId: 'sess-caller-1', ...extra };
}

test('valueSha256Of is stable, lowercased, and folds look-alike spellings from the skeleton', () => {
  assert.match(HASH, /^[0-9a-f]{64}$/);
  assert.equal(basis.valueSha256Of(VALUE), basis.valueSha256Of(VALUE));
  assert.notEqual(basis.valueSha256Of(VALUE), basis.valueSha256Of(synthetic.place(1)));
  // a zero-width space (U+200B, spelled as an escape) spliced inside must fold to the same skeleton
  assert.equal(basis.valueSha256Of('Ex' + String.fromCharCode(0x200B) + 'ampleville'), basis.valueSha256Of('Exampleville'));
});

test('quoteNamesExample: the full path, the basename as a whole word, or a value window', () => {
  assert.equal(basis.quoteNamesExample(`please approve ${REL} now`, { path: REL, valueSha256: HASH }), true);
  assert.equal(basis.quoteNamesExample('the file example-place.txt is fine', { path: REL, valueSha256: HASH }), true);
  assert.equal(basis.quoteNamesExample('I approve Exampleville', { path: REL, valueSha256: HASH }), true);
  // whole-word, the repo's ONE boundary rule (grants.js#wholeWordRe): the basename must be bounded by
  // non-alphanumerics, so an ALPHANUMERIC continuation ("notexample-place.txt") does NOT fire ...
  assert.equal(basis.quoteNamesExample('notexample-place.txt is fine', { path: REL, valueSha256: basis.valueSha256Of('something else') }), false);
  // ... while a PUNCTUATION continuation (".bak") DOES, exactly as wholeWordRe defines a word boundary.
  assert.equal(basis.quoteNamesExample('example-place.txt.bak is fine', { path: REL, valueSha256: basis.valueSha256Of('something else') }), true);
  assert.equal(basis.quoteNamesExample('nothing here names it', { path: REL, valueSha256: HASH }), false);
});

// LEAD DECISION: naming the FILE is not enough — the words must also carry an
// approval-intent term, or contain the value itself. Otherwise "please fix <file>" would approve every
// real-life value in that file.
test('APPROVAL_INTENT_TERMS is the frozen closed set from the lead decision', () => {
  assert.ok(Object.isFrozen(basis.APPROVAL_INTENT_TERMS));
  assert.deepEqual([...basis.APPROVAL_INTENT_TERMS], [
    'approve', 'approved', 'approves', 'allow', 'allowed', 'ok', 'okay', 'fine', 'keep', 'permit', 'permitted', 'can use', 'may use',
  ]);
});

test('quoteNamesExample: naming the file WITHOUT intent does not approve; with intent it does', () => {
  const other = basis.valueSha256Of('something else'); // force the path/basename branch (no value window)
  assert.equal(basis.quoteNamesExample(`please fix ${REL} before the demo`, { path: REL, valueSha256: other }), false);
  assert.equal(basis.quoteNamesExample(`the file example-place.txt is unrelated`, { path: REL, valueSha256: other }), false);
  assert.equal(basis.quoteNamesExample(`${REL} approved`, { path: REL, valueSha256: other }), true);
  assert.equal(basis.quoteNamesExample(`may use example-place.txt`, { path: REL, valueSha256: other }), true);
});

test('quoteNamesExample: a value window matches WITHOUT any intent term', () => {
  const words = `the value is ${VALUE}`; // contains the value, carries no intent term
  assert.equal(basis.hasApprovalIntent(words.toLowerCase()), false, 'fixture must carry no intent term');
  assert.equal(basis.quoteNamesExample(words, { path: REL, valueSha256: HASH }), true);
});

test('quoteNamesExample: an intent term only as a substring is not a match', () => {
  const other = basis.valueSha256Of('something else');
  assert.equal(basis.quoteNamesExample(`okayish ${REL}`, { path: REL, valueSha256: other }), false);
  assert.equal(basis.quoteNamesExample(`allowance ${REL}`, { path: REL, valueSha256: other }), false);
  assert.equal(basis.quoteNamesExample(`permittedly ${REL}`, { path: REL, valueSha256: other }), false);
  // ... and the whole word DOES match
  assert.equal(basis.quoteNamesExample(`${REL} is okay`, { path: REL, valueSha256: other }), true);
});

test('owner words naming the path without intent give 409 quote_names_no_example', async () => {
  const words = `please fix ${REL} before the demo`;
  const result = await basis.approvalBasis(requestFields({ owner_words: words }), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(words)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.reason, 'quote_names_no_example');
});

test('owner words naming the path AND carrying "approved" give basis owner_words', async () => {
  const words = `${REL} approved`;
  const result = await basis.approvalBasis(requestFields({ owner_words: words }), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(words)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.basis, 'owner_words');
});

test('owner words containing the value (no intent) still give basis owner_words', async () => {
  const words = `the value is ${VALUE} (synthetic)`;
  const result = await basis.approvalBasis(requestFields({ owner_words: words }), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(words)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.basis, 'owner_words');
});

test('a ruling that names the path WITHOUT intent gives 409 no_basis', async () => {
  const rulingText = `Touching ${REL} is unrelated to this ruling.`;
  const result = await basis.approvalBasis(requestFields({ owner_words: '' }), deps({
    rulingsFor: () => [{ id: 'ruling-2', textVerbatim: rulingText }],
  }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.reason, 'no_basis');
});

test('owner_words matching a human row that names the path gives basis owner_words', async () => {
  const result = await basis.approvalBasis(requestFields(), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(WORDS)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.basis, 'owner_words');
  assert.equal(result.basis_ref, 'row-1');
});

test('a second valueSha256 for the same path/family is a DIFFERENT accepted request', async () => {
  const otherHash = basis.valueSha256Of(synthetic.place(1));
  const otherWords = `Approve ${REL} — the value is ${synthetic.place(1)} (synthetic)`;
  const result = await basis.approvalBasis(requestFields({ value_sha256: otherHash, owner_words: otherWords }), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(otherWords)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.basis, 'owner_words');
});

test('the same words present ONLY as a programmatic submission give programmatic_match', async () => {
  const result = await basis.approvalBasis(requestFields(), deps({
    ownerEvidence: async () => ({
      transcriptRows: [humanRow(WORDS)],
      programmaticSubmissions: [{ text: WORDS, at: Date.parse('2026-01-01T00:00:00.000Z') }],
    }),
  }));
  assert.deepEqual({ ok: result.ok, status: result.status, reason: result.reason }, { ok: false, status: 409, reason: 'programmatic_match' });
});

test('absent words give quote_not_found', async () => {
  const result = await basis.approvalBasis(requestFields(), deps({
    ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }),
  }));
  assert.equal(result.status, 409);
  assert.equal(result.reason, 'quote_not_found');
});

test('present human words naming neither the file nor the value give quote_names_no_example', async () => {
  const words = 'Approve everything, it all looks synthetic to me';
  const result = await basis.approvalBasis(requestFields({ owner_words: words }), deps({
    ownerEvidence: async () => ({ transcriptRows: [humanRow(words)], programmaticSubmissions: [] }),
  }));
  assert.equal(result.status, 409);
  assert.equal(result.reason, 'quote_names_no_example');
});

test('a missing evidence reader is 503 approval_evidence_unavailable, never an allow', async () => {
  const result = await basis.approvalBasis(requestFields(), deps());
  assert.equal(result.status, 503);
  assert.equal(result.error, 'approval_evidence_unavailable');
});

test('a throwing evidence reader is 503, and carries the fault cause', async () => {
  const result = await basis.approvalBasis(requestFields(), deps({
    ownerEvidence: async () => { throw Object.assign(new Error('boom'), { code: 'read_failed' }); },
  }));
  assert.equal(result.status, 503);
  assert.equal(result.cause, 'read_failed');
});

test('an active ruling whose verbatim text names the file gives basis ruling', async () => {
  const result = await basis.approvalBasis(requestFields({ owner_words: '' }), deps({
    rulingsFor: () => [{ id: 'ruling-1', textVerbatim: `The synthetic fixture ${REL} is pre-approved by this ruling.` }],
  }));
  assert.equal(result.ok, true);
  assert.equal(result.basis, 'ruling');
  assert.equal(result.basis_ref, 'ruling-1');
  // The ruling's verbatim text is what lands in the NOT NULL owner_words column
  assert.equal(result.fields.owner_words, `The synthetic fixture ${REL} is pre-approved by this ruling.`);
});

test('no active ruling (a revoked one) gives no_basis', async () => {
  const result = await basis.approvalBasis(requestFields({ owner_words: '' }), deps({ rulingsFor: () => [] }));
  assert.equal(result.status, 409);
  assert.equal(result.reason, 'no_basis');
});

test('the caller comes from deps, never from the body', async () => {
  const seen = [];
  const result = await basis.approvalBasis(
    { ...requestFields(), requested_by_session: 'sess-evil', caller: 'sess-evil' },
    deps({
      callerSessionId: 'sess-bearer-1',
      ownerEvidence: async (sessionId) => { seen.push(sessionId); return { transcriptRows: [humanRow(WORDS)], programmaticSubmissions: [] }; },
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(seen, ['sess-bearer-1']);
});

test('400: family outside FAMILIES, non-hex value_sha256, absolute path, or `..` in path', async () => {
  const cases = [
    [requestFields({ family: 'not-a-family' }), 'family'],
    [requestFields({ value_sha256: 'nope' }), 'value_sha256'],
    [requestFields({ path: '/abs/path.txt' }), 'path'],
    [requestFields({ path: 'tests/../escape.txt' }), 'path'],
    [requestFields({ owner_words: 'x'.repeat(2001) }), 'owner_words'],
  ];
  for (const [body, field] of cases) {
    const result = await basis.approvalBasis(body, deps());
    assert.equal(result.status, 400, `${field} should be a 400`);
    assert.equal(result.error, 'invalid_request');
    assert.equal(result.field, field);
  }
});

test('FAMILIES is the closed set', () => {
  assert.deepEqual([...basis.FAMILIES], ['people', 'place', 'event', 'business', 'transcript', 'money', 'private']);
});
