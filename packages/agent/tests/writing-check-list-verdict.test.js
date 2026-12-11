'use strict';

// The hand-written style lists proved unreliable — they missed ordinary prose and over-matched
// plain text — so one flag — `MEMDA_STYLE_LIST_VERDICT`, default ON — takes them out of the
// writing check's verdict:
//
//   * `AI_ISMS` never matched: the phrase list is too narrow for ordinary drafting;
//   * `CHATTER_RE`, applied to the whole text, over-matches on plain prose;
//   * the dash check fell back to a fixed `2` when no band was available;
//   * `NOT_ONLY_PATTERN`, the regex member of the "AI-ism" family, matched nothing anywhere;
//   * `APPENDIX_RULE_RE`, the rule-separator probe, matched nothing anywhere either.
//
// Flag ON (the default, env unset) produces none of those findings. Flag `0` is byte-for-byte the
// previous verdict. Every one of the lists stays defined and exported (the flag-off path and the
// replay script import them). `APPENDIX_HEAD_RE` is NOT one of them: no replay row is supplied for
// the appendix heading, so the rule leaves it in the verdict.
//
// Unit tier: `lib/writing-check.js` is pure (no brain, no I/O), so no fixture is needed.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  checkDraft, countAnchors, AI_ISMS, CHATTER_RE, APPENDIX_RULE_RE,
} = require('../lib/writing-check');
const { computeVoiceMetrics } = require('../lib/writing-metrics');
// The deterministic
// revision diff. `../lib/revision-diff` is a pure lib module (it requires only ./sentence-split and
// ./ai-shingle-index), so this require adds no test-reach hub.
const { diffRevision, scopeFindings, EDIT_PAIR_MIN_OVERLAP } = require('../lib/revision-diff');
// (later in this file): the handler-side budget cases moved here from
// tests-integration/source-check-run.test.js, which the merge left over the
// 1500-line cap. They drive `runWritingCheck`/`runSourceCheck` with injected `deps` stubs, so no
// brain or live data dir is needed; `../memory/writing-pack` is required only to register the pack
// the handler runs on (`writing-check-run.js#usePack`). The two flags the handler reads for
// determinism are pinned in before()/after() below.
const { runWritingCheck } = require('../memory/writing-check-run');
const { runSourceCheck } = require('../memory/source-check-run');
const writingPack = require('../memory/writing-pack');
const aiShingleIndex = require('../lib/ai-shingle-index');

const FLAG = 'MEMDA_STYLE_LIST_VERDICT';

// Three whole `AI_ISMS` phrases and nothing else the check looks at (no band, no rules, no appendix
// line, no em dash).
const AI_ISM_DRAFT = 'Furthermore, we should leverage a seamless rollout for the team this quarter.';
// Trips `CHATTER_RE` (the assistant talking to the reader about the draft) — the code is
// `appendix_present` with the chatter detail.
const CHATTER_DRAFT = "Here's a draft of the reply for you. Feel free to adjust the wording.";
// Five em dashes: over the retired no-band fallback of `2`.
const DASH_DRAFT = 'One — two — three — four — five — done.';

function codesOf(result) {
  return result.violations.map((violation) => violation.code);
}

/** One test owns the flag for the duration of its own calls and restores it afterwards. */
function withFlag(value, fn) {
  const saved = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved;
  }
}

let savedFlag;
// The flags the handler cases below pin for determinism: the register scorer (network)
// stays out of the way, and the pack's learned band falls back to its constant.
const PINNED_ENV = { MEMDA_WRITING_PAIRS: '0', MEMDA_VOICE_LEARNED_BAND: '0' };
let savedPinned = {};

before(() => {
  // Never touch process.env at module top level. The default is the flag ON, so the ambient
  // value is cleared here and restored afterwards; individual tests toggle it through `withFlag`.
  savedFlag = process.env[FLAG];
  delete process.env[FLAG];
  for (const [name, value] of Object.entries(PINNED_ENV)) {
    savedPinned[name] = process.env[name];
    process.env[name] = value;
  }
});

after(() => {
  if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag;
  for (const [name, value] of Object.entries(savedPinned)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('the two removed lists and the dash fallback stay defined and exported', () => {
  assert.ok(Array.isArray(AI_ISMS) && AI_ISMS.length > 0, 'AI_ISMS is still a list');
  assert.ok(CHATTER_RE instanceof RegExp, 'CHATTER_RE is still a regex');
});

test('with the flag ON the AI_ISMS phrases produce no ai_ism violation; with 0 they do', () => {
  const on = withFlag(undefined, () => checkDraft(AI_ISM_DRAFT));
  assert.deepEqual(codesOf(on), [], `the default path reports nothing (got ${codesOf(on).join(', ')})`);
  assert.equal(on.ok, true);

  const off = withFlag('0', () => checkDraft(AI_ISM_DRAFT));
  const aiHits = off.violations.filter((violation) => violation.code === 'ai_ism');
  assert.equal(initiallyThree(AI_ISM_DRAFT), 3, 'precondition: the fixture really carries three listed phrases');
  assert.equal(aiHits.length, 3, `flag off returns the three AI-isms (got ${aiHits.length})`);
  for (const hit of aiHits) assert.match(hit.detail, /^AI-ism: "/);
  assert.equal(off.ok, false);
});

test('with the flag ON the CHATTER_RE draft produces no appendix_present chatter violation; with 0 it does', () => {
  const on = withFlag(undefined, () => checkDraft(CHATTER_DRAFT));
  assert.deepEqual(codesOf(on), [], `the default path reports no chatter (got ${codesOf(on).join(', ')})`);
  assert.equal(on.ok, true);

  const off = withFlag('0', () => checkDraft(CHATTER_DRAFT));
  const chatter = off.violations.filter((violation) => violation.code === 'appendix_present'
    && violation.detail === 'the draft talks to the reader about the draft');
  assert.equal(chatter.length, 1, 'the code is appendix_present (chatter detail), once');
  assert.equal(off.ok, false);
});

test('with no band the flag ON reports no dash finding; flag 0 keeps the fixed fallback of 2', () => {
  const on = withFlag(undefined, () => checkDraft(DASH_DRAFT));
  assert.equal(on.metrics.em_dashes, 5, 'precondition: five em dashes');
  assert.deepEqual(codesOf(on), [], 'the default path reports no dash finding without a band');

  const off = withFlag('0', () => checkDraft(DASH_DRAFT));
  assert.ok(off.violations.some((violation) => violation.code === 'ai_ism' && violation.detail === 'em dashes'),
    'flag off still reports the em-dash AI-ism with no band');
});

test('with a band the dash check is unchanged in both flag states', () => {
  const inBand = { em_dashes_max: 10 }; // limit 12 > 5 dashes: no finding either way
  const overBand = { em_dashes_max: 0 }; // limit 2 <= 5 dashes: fires either way
  assert.deepEqual(codesOf(withFlag(undefined, () => checkDraft(DASH_DRAFT, { band: inBand }))), []);
  assert.deepEqual(codesOf(withFlag('0', () => checkDraft(DASH_DRAFT, { band: inBand }))), []);
  const dashOn = withFlag(undefined, () => checkDraft(DASH_DRAFT, { band: overBand }));
  const dashOff = withFlag('0', () => checkDraft(DASH_DRAFT, { band: overBand }));
  assert.ok(dashOn.violations.some((violation) => violation.code === 'ai_ism' && violation.detail === 'em dashes'));
  assert.ok(dashOff.violations.some((violation) => violation.code === 'ai_ism' && violation.detail === 'em dashes'));
  assert.deepEqual(dashOn, dashOff, 'a band-selected dash limit gives the same verdict in both flag states');
});

test('NOT_ONLY_PATTERN leaves the verdict with the flag ON and returns with 0', () => {
  const notOnly = 'This is not only a win but also a lesson for the team.';
  const rules = [{ id: 'r', kind: 'dont', text: 'No jargon.', avoid: ['circle back'] }];
  const on = withFlag(undefined, () => checkDraft(notOnly, { rules }));
  assert.deepEqual(codesOf(on), [], `the regex member is out on the default path (got ${codesOf(on).join(', ')})`);
  assert.equal(on.ok, true);

  const off = withFlag('0', () => checkDraft(notOnly, { rules }));
  const notOnlyHits = off.violations.filter((violation) => violation.code === 'ai_ism');
  assert.equal(notOnlyHits.length, 1, 'flag 0 restores the "not only … but also" finding');
  assert.match(notOnlyHits[0].detail, /not only/);
  assert.equal(off.ok, false);
});

test('APPENDIX_RULE_RE leaves the verdict with the flag ON and returns with 0', () => {
  // A rule separator with more text after it — what the probe looked for.
  const separator = 'The rollout is done for this quarter.\n\n---\n\nKeep the doc current for the next cycle.';
  const on = withFlag(undefined, () => checkDraft(separator));
  assert.deepEqual(codesOf(on), [], `the rule-separator probe is out on the default path (got ${codesOf(on).join(', ')})`);

  const off = withFlag('0', () => checkDraft(separator));
  assert.deepEqual(codesOf(off), ['appendix_present'], 'flag 0 restores the rule-separator finding');
  assert.equal(off.violations[0].detail, 'the draft carries a rule separator with more text after it');

  // A separator with nothing after it never fired, in either flag state (the probe's own condition).
  const trailing = 'The rollout is done for this quarter.\n\n---\n';
  assert.deepEqual(codesOf(withFlag(undefined, () => checkDraft(trailing))), []);
  assert.deepEqual(codesOf(withFlag('0', () => checkDraft(trailing))), []);
});

test('the appendix heading is not one of the measured lists and stays in both states', () => {
  const appendix = 'The rollout is done.\n\nNotes: keep the doc current.';
  assert.deepEqual(codesOf(withFlag(undefined, () => checkDraft(appendix))), ['appendix_present'],
    'supplies no replay row for the heading, so the rule leaves it in the verdict');
  assert.deepEqual(codesOf(withFlag('0', () => checkDraft(appendix))), ['appendix_present']);
});

test('flag 0 restores every previous-verdict finding for the whole fixture set', () => {
  const drafts = [AI_ISM_DRAFT, CHATTER_DRAFT, DASH_DRAFT];
  const on = drafts.map((draft) => codesOf(withFlag(undefined, () => checkDraft(draft))));
  const off = drafts.map((draft) => codesOf(withFlag('0', () => checkDraft(draft))));
  assert.deepEqual(on, [[], [], []], 'the default path reports none of the three retired checks');
  assert.deepEqual(off, [['ai_ism', 'ai_ism', 'ai_ism'], ['appendix_present'], ['ai_ism']],
    'the flag-off path is the previous verdict, finding by finding');
});

test('every code whose list stayed is byte-identical in both flag states', () => {
  // One draft that trips each surviving code and none of the retired ones: no AI-ism, no chatter, no
  // "not only", no rule separator, and at most one em dash (the band sets the limit).
  const draft = [
    'We shipped the fix on Tuesday after Alex argued for it: the team disagrees about the plan.',
    'Please circle back on the vendor quote once the review is done.',
    'The recap says "the revised plan ships on Friday morning" and nothing else.',
    '',
    'Notes: keep this short.',
  ].join('\n');
  const options = {
    band: { warm_per_100w: [0.5, 99], colons_per_100w: [0, 0], quotes_max: 5, em_dashes_max: 0 },
    rules: [{ id: 'r', kind: 'dont', text: 'No jargon.', avoid: ['circle back'] }],
    maxAnchors: 0,
    venue: 'public',
    privateQuoteLookup: () => true,
  };
  const on = withFlag(undefined, () => checkDraft(draft, options));
  const off = withFlag('0', () => checkDraft(draft, options));
  assert.deepEqual(on, off, 'the flag touches none of the codes that stayed');
  assert.deepEqual(codesOf(on), [
    'band_warm_low', 'band_colons_high', 'quote_from_private_source', 'rule_dont',
    'named_dispute_public', 'over_fact_budget', 'appendix_present',
  ], 'non-vacuity: the draft really carries each surviving code, once');
});

test('the same input and flag state are deepEqual on every run', () => {
  const first = withFlag(undefined, () => checkDraft(AI_ISM_DRAFT));
  for (let run = 0; run < 20; run += 1) {
    assert.deepEqual(withFlag(undefined, () => checkDraft(AI_ISM_DRAFT)), first, `run ${run} differs`);
  }
});

test('a listed phrase does not fire inside a word glued to a combining mark', () => {
  // "leverage" + U+0301 COMBINING ACUTE ACCENT: the whole word is a decomposed "leveragé". The phrase
  // boundary must treat the mark as part of the word, so the AI-ism does not fire (this rule).
  const glued = 'We should leveragé the rollout this quarter.';
  const off = withFlag('0', () => checkDraft(glued));
  assert.deepEqual(codesOf(off), [], `no ai_ism inside a mark-bearing word (got ${codesOf(off).join(', ')})`);

  // Non-vacuity: the same letters WITHOUT the mark really do fire the list (flag 0).
  const plain = withFlag('0', () => checkDraft('We should leverage the rollout this quarter.'));
  assert.deepEqual(codesOf(plain), ['ai_ism']);

  // U+0332 COMBINING LOW LINE has NO precomposed form, so NFKC leaves the literal phrase `leverage`
  // in the text and only the `\p{M}` lookahead can reject the match. (The U+0301 case above composes
  // to `é` under NFKC, so it would pass even without the lookaround — this case is the real boundary.)
  const underlined = withFlag('0', () => checkDraft('We should leverage̲ the rollout this quarter.'));
  assert.deepEqual(codesOf(underlined), [],
    `no ai_ism inside a word glued to a non-composing mark (got ${codesOf(underlined).join(', ')})`);

  // A decomposed multi-syllable word counts once (tokens, never fragments) — and identically to the
  // composed spelling, because the tokenising readers (computeVoiceMetrics, countAnchors) NFKC-
  // normalise inside themselves. `checkDraft` itself passes the draft through verbatim.
  const devanagari = 'नमस्ते world';
  assert.equal(checkDraft(devanagari).metrics.words, 2, 'the mark does not split the word');
  const decomposed = 'The café shipped on Monday.';
  const composed = 'The café shipped on Monday.';
  assert.equal(checkDraft(decomposed).metrics.words, checkDraft(composed).metrics.words);
  assert.equal(countAnchors(decomposed), countAnchors(composed), 'the anchor rule folds the two spellings');
});

test('the private-quote lookup sees the draft verbatim (ellipsis and NBSP survive)', () => {
  // The stored row holds a raw ellipsis (U+2026) and a non-breaking space (U+00A0). NFKC folds both
  // (`…` -> `...`, NBSP -> space), so a draft normalised before the lookup hands a folded span to a
  // LIKE over RAW rows and the quote silently stops matching. The lookup must see the draft verbatim.
  const span = 'The revised plan ships on Friday… and nothing else moves.';
  const draft = `The recap says "${span}" and nothing else.`;
  const stored = `Notes: ${span}`;
  const hit = checkDraft(draft, { privateQuoteLookup: (text) => stored.includes(text) });
  assert.ok(hit.violations.some((violation) => violation.code === 'quote_from_private_source'),
    `the verbatim quote matches the stored row (got ${codesOf(hit).join(', ')})`);

  // Non-vacuity: a lookup that cannot match returns no such violation, so the assertion above cannot
  // pass for the wrong reason.
  const miss = checkDraft(draft, { privateQuoteLookup: () => false });
  assert.equal(miss.violations.filter((violation) => violation.code === 'quote_from_private_source').length, 0,
    'no quote_from_private_source when the lookup cannot match');
});

test('the ellipsis is not a sentence terminator (NFKC is scoped to word tokens)', () => {
  // `…` (U+2026) + space folds to `... ` under NFKC, which SENTENCE_SPLIT_RE /[.!?]+\s/ would split
  // on — inventing a terminator the author never wrote. Sentence splitting reads the ORIGINAL text, so
  // the ellipsis is not a boundary and the text is ONE sentence.
  assert.equal(computeVoiceMetrics('a b c… d e f').sentences, 1,
    'the ellipsis does not become a sentence terminator');

  // Non-vacuity: a real terminator still splits the very same shape into two.
  assert.equal(computeVoiceMetrics('a b c. d e f').sentences, 2, 'a real full stop still splits');
});

test('a circled digit is not a digit anchor (NFKC is scoped to word tokens)', () => {
  // `①` (U+2460) folds to `1` under NFKC, which would smuggle a digit anchor into the count. The
  // anchor tests read the ORIGINAL sentence, so a circled digit is not a fact.
  const circled = 'The ① thing happened.';
  const plain = 'The thing happened.';
  assert.equal(countAnchors(circled), countAnchors(plain), 'the circled digit adds no anchor');
  assert.equal(countAnchors(circled), 0, 'unchanged versus HEAD: no digit anchor');
});

test('a non-ASCII owner rule matches the draft verbatim (rule_dont)', () => {
  // The phrase is matched VERBATIM against the draft and neither side is folded, so
  // a non-ASCII owner rule fires on the exact text it was written against.
  const rule = { id: 'r', kind: 'dont', text: 'Spell it plainly.', avoid: ['café'] };
  const draft = 'We should visit the café this week.';
  const hit = checkDraft(draft, { rules: [rule] });
  assert.deepEqual(codesOf(hit), ['rule_dont'], `the verbatim phrase fires (got ${codesOf(hit).join(', ')})`);
  assert.equal(hit.violations[0].span, 'café');

  // The verbatim contract: the decomposed spelling is a DIFFERENT string, so the composed phrase does
  // not fire on it. This pins the decision (neither side folded) rather than leaving it accidental.
  assert.deepEqual(codesOf(checkDraft(draft.normalize('NFD'), { rules: [rule] })), [],
    'a decomposed spelling is not the same string, so the verbatim phrase does not fire');

  // The case the phrase fold actually broke: a phrase in a compatibility form. NFKC rewrites the phrase
  // (`ﬁ` -> `fi`) while the draft stays unfolded, so the rule silently stops firing on its own text.
  const ligature = { id: 'r2', kind: 'dont', text: 'Spell it plainly.', avoid: ['ﬁnish'] };
  assert.deepEqual(codesOf(checkDraft('We should ﬁnish the rollout today.', { rules: [ligature] })), ['rule_dont'],
    'a compatibility-form phrase fires on the same verbatim text');
});

/** Non-vacuity helper: how many `AI_ISMS` phrases appear in the fixture. */
function initiallyThree(text) {
  return AI_ISMS.filter((phrase) => new RegExp(`(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`, 'iu').test(text)).length;
}

// =================================================================================================
// The deterministic
// revision diff — PURE tests only. The handler-side tests (`runWritingCheck`: the missing-draft
// guard, the `revision` key present/absent, the schema fields) live in
// tests-integration/source-check-run.test.js, which already requires the handler.
// =================================================================================================

// The counts fixture, constructed so the counts hold by construction. Its unit count is exactly 13:
// 1 greeting + 1 intro + 8 numbered items + 3 sign-off lines. The items are numbered `N.` — the real
// incident's numbering — which is only safe because `splitUnits` segments LINE first: a
// line starting with a list marker is ONE unit, so `1. Install …` never becomes the two units `"1."`
// and `"Install …"` that the bare sentence rule would produce for a `. ` marker. The comparison form
// strips the `N.` marker, so a renumber is not an edit.
const DRAFT_ORIGINAL = [
  'Hi Alex Example,',
  'Here is the plan for the bathroom refresh.',
  '1. Install the new fixtures in the main bath.',
  '2. Replace the vanity light above the mirror.',
  '3. Patch the drywall near the door frame.',
  '4. Repaint the hallway in the agreed color.',
  '5. Order the replacement tiles for the kitchen.',
  '6. Schedule the plumber for the second visit.',
  '7. Confirm the delivery window with the vendor.',
  '8. Send the final invoice after the walkthrough.',
  'Thanks,',
  'Alex',
  'Sent from my phone',
].join('\n');

// Revision 2: item 6 is moved to the very top of the draft, item 1 is deleted and replaced by an unrelated
// new item (token overlap with the deleted item is 0 < 0.3, so it reads as removed + added), and
// items 2, 4 and 5 are lightly edited. Moving item 6 to the TOP keeps the LCS anchoring unique, so
// exactly that one unit reads as `moved`.
const DRAFT_MOVED = [
  '6. Schedule the plumber for the second visit.',
  'Hi Alex Example,',
  'Here is the plan for the bathroom refresh.',
  'Swap the faucet aerator for the low-flow insert.',
  '2. Replace the vanity light above the mirror with a dimmer.',
  '3. Patch the drywall near the door frame.',
  '4. Repaint the hallway in the agreed warm color.',
  '5. Order the replacement tiles for the kitchen today.',
  '7. Confirm the delivery window with the vendor.',
  '8. Send the final invoice after the walkthrough.',
  'Thanks,',
  'Alex',
  'Sent from my phone',
].join('\n');

// Revision 3: order restored, and only items 2, 4, 5 are lightly edited.
const DRAFT_RESTORED = [
  'Hi Alex Example,',
  'Here is the plan for the bathroom refresh.',
  '1. Install the new fixtures in the main bath.',
  '2. Replace the vanity light above the mirror with a dimmer.',
  '3. Patch the drywall near the door frame.',
  '4. Repaint the hallway in the agreed warm color.',
  '5. Order the replacement tiles for the kitchen today.',
  '6. Schedule the plumber for the second visit.',
  '7. Confirm the delivery window with the vendor.',
  '8. Send the final invoice after the walkthrough.',
  'Thanks,',
  'Alex',
  'Sent from my phone',
].join('\n');

test('counts hold by construction (kept 9, edited 3, removed 1, added 1, moved 1)', () => {
  const diff = diffRevision(DRAFT_ORIGINAL, DRAFT_MOVED);
  assert.equal(diff.before.length, 13, 'the fixture is a 13-unit draft');
  assert.equal(diff.after.length, 13);
  assert.deepEqual(diff.counts, { kept: 9, edited: 3, removed: 1, added: 1, moved: 1 });
  // Non-vacuity: the moved unit really is item 6 (before-index 7), and the removed one is item 1 (2).
  assert.ok(diff.changes.some((c) => c.op === 'moved' && c.before === 7 && c.after === 0));
  assert.ok(diff.changes.some((c) => c.op === 'removed' && c.before === 2));
  assert.ok(diff.changes.some((c) => c.op === 'added' && c.after === 3));
});

test('original -> restored (order restored, 3 light edits) gives kept 10, edited 3, moved 0', () => {
  const diff = diffRevision(DRAFT_ORIGINAL, DRAFT_RESTORED);
  assert.deepEqual(diff.counts, { kept: 10, edited: 3, removed: 0, added: 0, moved: 0 });
});

test('identical drafts keep every unit and report no change', () => {
  const diff = diffRevision(DRAFT_ORIGINAL, DRAFT_ORIGINAL);
  assert.deepEqual(diff.changes, []);
  assert.deepEqual(diff.counts, { kept: 13, edited: 0, removed: 0, added: 0, moved: 0 });
});

test('(unlisted shape): an "N." list line is ONE unit, not a marker plus the item text', () => {
  // The regression this guards: the bare sentence rule splits after the `.` of an `N.`
  // marker, so `1. Install the fixtures.` became TWO units — `"1."` and `"Install the fixtures."` —
  // and the sample's counts came out wrong. Line-first segmentation keeps each item one unit.
  const text = '1. alpha one.\n2. beta two.\n3. gamma three.';
  const diff = diffRevision(text, text);
  assert.equal(diff.before.length, 3, 'three numbered items are three units');
  assert.deepEqual(diff.before, ['1. alpha one.', '2. beta two.', '3. gamma three.']);
  assert.deepEqual(diff.changes, []);
});

test('(unlisted shape): a multi-sentence list item stays ONE unit, edited inside it reads `edited`', () => {
  const before = '- First point stays. Second point is long.\n- Another bullet stays.';
  const after = '- First point stays. Second point is long indeed.\n- Another bullet stays.';
  const diff = diffRevision(before, after);
  assert.equal(diff.before.length, 2, 'a bullet is one unit however many sentences it carries');
  assert.deepEqual(diff.counts, { kept: 1, edited: 1, removed: 0, added: 0, moved: 0 });
  assert.deepEqual(diff.changes, [{ op: 'edited', before: 0, after: 0 }]);
});

test('(unlisted shape): "- " bullets are units and their marker is stripped before comparing', () => {
  const before = '- alpha item\n- beta item\n- gamma item';
  const after = '* alpha item\n* beta item\n* gamma item';
  const diff = diffRevision(before, after);
  assert.equal(diff.before.length, 3, 'each bullet line is one unit');
  assert.deepEqual(diff.changes, [], 'swapping the bullet glyph (- to *) over the same text is not a change');
});

test('a pure reorder of 3 list items edits none and moves at least one', () => {
  const before = '1) alpha one.\n2) beta two.\n3) gamma three.';
  const after = '1) beta two.\n2) gamma three.\n3) alpha one.';
  const diff = diffRevision(before, after);
  assert.equal(diff.counts.edited, 0, 'a reorder is not an edit');
  assert.ok(diff.counts.moved >= 1, 'a reorder is a move');
  assert.deepEqual(diff.changes.filter((c) => c.op === 'edited'), []);
});

test('renumbering a list is not a change at all', () => {
  const diff = diffRevision('1) alpha one.\n2) beta two.\n3) gamma three.', '4) alpha one.\n5) beta two.\n6) gamma three.');
  assert.deepEqual(diff.changes, [], 'the leading marker is stripped before comparing');
  assert.deepEqual(diff.counts, { kept: 3, edited: 0, removed: 0, added: 0, moved: 0 });
});

test('(unlisted shape): a unit both edited and moved reports op moved and counts in both', () => {
  // Item 3 moves to the top AND its text changes: op is `moved`, but `edited` counts it too.
  const before = '1) alpha one two three.\n2) beta four five six.\n3) gamma seven eight nine.';
  const after = '1) gamma seven eight nine ten.\n2) alpha one two three four.\n3) beta four five six.';
  const diff = diffRevision(before, after);
  const moved = diff.changes.filter((c) => c.op === 'moved');
  assert.equal(moved.length, 1);
  assert.equal(moved[0].before, 2, 'item 3 (before-index 2) moved to the top');
  assert.ok(diff.counts.edited >= 1, 'the moved unit is also edited');
  assert.equal(diff.changes.filter((c) => c.op === 'edited' && c.before === 2).length, 0,
    'a moved+edited unit is reported once, as moved');
});

test('two 400-unit drafts diff to the right counts (size is a work bound, not a timed budget)', () => {
  const units = (prefix) => Array.from({ length: 400 }, (_v, i) => `${prefix} unit number ${i} carries some distinct words here.`).join('\n');
  const previous = units('alpha');
  const draft = units('alpha').replace('alpha unit number 7 carries', 'alpha unit number 7 now carries');
  const diff = diffRevision(previous, draft);
  assert.equal(diff.before.length, 400, 'the fixture really is 400 units');
  assert.equal(diff.counts.kept, 399);
  assert.equal(diff.counts.edited, 1);
  assert.equal(diff.counts.moved, 0);
});

test('scopeFindings covers every row of the allow table, plus an unrequested add', () => {
  const before = ['unit zero text', 'unit one text', 'unit two text'];
  const change = (op, b, a = null) => ({ op, before: b, after: a });
  const rows = [
    // [changes, targets, global, adds, expected finding count]
    [[change('edited', 0, 0)], [{ unit: 0, intent: 'edit' }], [], 0, 0],
    [[change('removed', 0)], [{ unit: 0, intent: 'delete' }], [], 0, 0],
    [[change('moved', 0, 1)], [{ unit: 0, intent: 'move' }], [], 0, 0],
    [[change('edited', 1, 1)], [{ unit: 1, intent: 'split' }], [], 0, 0],
    [[change('edited', 1, 1)], [{ unit: 1, intent: 'merge' }], [], 0, 0],
    [[change('added', null, 0)], [{ unit: 1, intent: 'split' }], [], 0, 0],
    [[change('edited', 0, 0), change('removed', 1), change('moved', 2, 1), change('added', null, 0)], [], ['all'], 0, 0],
    [[change('edited', 0, 0)], [], ['tone'], 0, 0],
    [[change('edited', 0, 0)], [], ['length'], 0, 0],
    [[change('moved', 0, 1)], [], ['structure'], 0, 0],
    [[change('moved', 0, 1)], [], ['order'], 0, 0],
    [[change('added', null, 0)], [], [], 1, 0],
    // The rows that MUST fire.
    [[change('added', null, 0)], [], [], 0, 1],
    [[change('removed', 0)], [{ unit: 0, intent: 'edit' }], [], 0, 1],
    [[change('edited', 0, 0)], [{ unit: 0, intent: 'delete' }], [], 0, 1],
    [[change('edited', 0, 0)], [], ['structure'], 0, 1],
  ];
  for (const [changes, targets, global, adds, want] of rows) {
    const findings = scopeFindings({ before, changes, targets, global, adds });
    assert.equal(findings.length, want, JSON.stringify({ changes, targets, global, adds }));
  }
  // An unrequested add carries no previous text; an out-of-scope edit carries the text to restore.
  const unrequested = scopeFindings({ before, changes: [change('added', null, 0)], adds: 0 });
  assert.deepEqual(unrequested[0].code, 'revision_out_of_scope');
  assert.equal(unrequested[0].previous_text, '');
  assert.equal(unrequested[0].unit_before, null);
  const removed = scopeFindings({ before, changes: [change('removed', 1)], targets: [] });
  assert.equal(removed[0].previous_text, before[1]);
  assert.equal(removed[0].unit_before, 1);
});

test('(unlisted shape): EDIT_PAIR_MIN_OVERLAP is the copied 0.3 band', () => {
  assert.equal(EDIT_PAIR_MIN_OVERLAP, 0.3);
});

// =================================================================================================
// Budget cases, moved here from tests-integration/source-check-run.test.js (see the block's
// own header below). Their `deps` fixtures and the hang guard are copied from that
// file rather than exported from a test module; the two flags the handler reads for determinism
// (`MEMDA_WRITING_PAIRS`, `MEMDA_VOICE_LEARNED_BAND`) are pinned in this file's before()/after().
// =================================================================================================

const DRAFT = 'The rollout finished: p95 went from 800 ms to 120 ms, and nobody has raised the request '
  + 'limit since.\n\nWe keep the weekly check-in and move the rest to the shared channel.';
// `parent_agent_session_id` is the caller identity the source comparison is scoped to: the
// same key the MCP caller door injects, which lib/agent-memory-tools.js:508 reads first.
const ARGS = { draft: DRAFT, genre: 'evaluation', surface: 'doc', parent_agent_session_id: 'sess-caller' };

const PASSAGE = {
  id: 'F1',
  at: '2026-11-01T10:00:00Z',
  tool: 'Read src/limits.js',
  text: 'The default limit is 120 requests per minute.',
};

/** Run `fn` with one env flag set (never at module top level; always restored). */
async function withEnvFlag(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

/** The corpus body the route answers with, as the client hands it over. */
function corpusReply(overrides = {}) {
  return {
    ok: true,
    session_id: 'sess-caller',
    passages: [PASSAGE],
    quantities: { draft: ['42'], not_in_sources: ['42'] },
    stats: { files: 1, bytes: 2048, authored_excluded: 0 },
    gaps: [],
    remote: [],
    ...overrides,
  };
}

const JUDGE_EMPTY = JSON.stringify({ claims: [], omitted: [] });

/** A recording `deps` pair: counts every corpus read and every judge call it is asked for. */
function recordingDeps(overrides = {}) {
  const calls = { fetch: 0, complete: 0 };
  return {
    calls,
    deps: {
      fetchCorpus: async () => { calls.fetch += 1; return corpusReply(); },
      complete: async () => { calls.complete += 1; return JUDGE_EMPTY; },
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The writing check fits its caller's budget:
// these cases were first written as a unit file of their own
// (tests/writing-check-budget.test.js); they live HERE now, moved back into the unit tier from
// tests-integration/source-check-run.test.js when the merge pushed that file over the
// 1500-line cap. They drive the handler (`runWritingCheck`) and the phase reader (`runSourceCheck`)
// through injected `deps` stubs -- no brain, no network, no model call.
//
// The regression: the corpus read has a 30,000 ms cap (memory/source-corpus-client.js) and
// the judge call a 45,000 ms one (lib/source-check.js), so a check the stdio proxy abandons at
// 30,000 ms (bin/memda-mcp-stdio/parts/01-daemon-breaker.js) used to keep working for a caller that
// had already given up. The caller's deadline arrives as `context.deadlineAt` (the daemon copies
// the proxy's `x-memda-deadline-at` header there); the check derives every phase's cap from that ONE
// absolute instant WHEN THE PHASE STARTS -- so a corpus read that spends most of the budget cannot
// hand a full remaining budget to the judge as well -- and a phase with less than 250 ms
// (lib/source-check.js#PHASE_MIN_MS) left is not started at all, named in `skipped_phases`.
//
// No wall-clock bound is asserted anywhere (test-timing-lint TM-2: a duration read on a loaded host
// is a verdict about the host, not about the code). The proof is CAUSAL instead -- each stub is armed
// an order of magnitude beyond the caller's budget, so the check returning AT ALL while that stub is
// still pending can only mean the caller's deadline, not the stub's own cap, ended the phase. The
// hang guard below exists so a base commit that never answers reports the assertion that failed
// instead of stalling the file.
// ---------------------------------------------------------------------------------------------

/**
 * A stub answer that arrives `ms` from now, flipping `landed` when it does. Unref'd, so a stub the
 * check abandons cannot hold the process open (the fix abandons it; the base commit waited for it,
 * which is what the recorded counts below detect).
 */
function hang(ms, value, landed) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (landed) landed.count += 1;
      resolve(value);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/** The same, but at an ABSOLUTE instant: the delay shrinks as the caller's own setup takes time, so a
 *  stub meant to answer "inside the caller's deadline" stays inside it however slow the host is. */
function hangUntil(instant, value, landed) {
  return hang(Math.max(0, instant - Date.now()), value, landed);
}

const ABANDONED = Symbol('the check did not answer');

async function bounded(ms, fn) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((resolve) => { timer = setTimeout(() => resolve(ABANDONED), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The same guard, but a non-answer is only ever a bug here: used where nothing should hang. */
async function boundOk(fn) {
  const result = await bounded(8000, fn);
  if (result === ABANDONED) assert.fail('runWritingCheck did not answer while its caller still had a deadline');
  return result;
}

test('a 30 s corpus read cannot outlive the caller deadline', async () => {
  const corpusLanded = { count: 0 };
  const judgeLanded = { count: 0 };
  const deps = {
    fetchCorpus: () => hang(30000, corpusReply(), corpusLanded),
    complete: () => hang(45000, JUDGE_EMPTY, judgeLanded),
  };
  const result = await boundOk(() => runWritingCheck(ARGS, deps, { deadlineAt: Date.now() + 3000 }));

  assert.equal(result.evidence.status, 'skipped_budget', 'the evidence phase was cut for budget, and says so');
  assert.deepEqual(result.skipped_phases, ['evidence']);
  assert.equal(corpusLanded.count, 0, 'the check answered while its 30 s corpus stub was still pending');
  assert.equal(judgeLanded.count, 0, 'a cut corpus read never reaches the judge');
  assert.ok(result.budget_ms >= 2900 && result.budget_ms <= 3000, `budget_ms=${result.budget_ms}`);
});

test('a judge that outlives the deadline is cut at the caller budget, not at 45 s', async () => {
  const judgeLanded = { count: 0 };
  const deps = {
    fetchCorpus: async () => corpusReply(),
    complete: () => hang(45000, JUDGE_EMPTY, judgeLanded),
  };
  const result = await boundOk(() => runWritingCheck(ARGS, deps, { deadlineAt: Date.now() + 3000 }));

  assert.equal(result.evidence.status, 'judge_timeout');
  assert.equal(judgeLanded.count, 0, "the judge cap that fired was the caller's 3 s budget, not its own 45 s");
  assert.ok(result.budget_ms >= 2900 && result.budget_ms <= 3000, `budget_ms=${result.budget_ms}`);
  assert.deepEqual(result.skipped_phases, [], 'the phase ran and was cut; nothing was skipped');
});

test('a corpus read that spends most of the budget leaves the judge no room', async () => {
  // The reviewer's case: the corpus answers at 80% of a 3 s budget, so the judge starts with well
  // under PHASE_MIN_MS left. The judge's cap must be derived at the JUDGE's start, not at the
  // evidence phase's entry -- with the caps resolved once, the judge would get the full remaining
  // budget again and the phase would overshoot the caller's deadline by nearly a second.
  const deadlineAt = Date.now() + 3000;
  const corpusLanded = { count: 0 };
  let judgeCalls = 0;
  const deps = {
    fetchCorpus: () => hangUntil(deadlineAt - 600, corpusReply(), corpusLanded),
    complete: () => { judgeCalls += 1; return JUDGE_EMPTY; },
  };
  const result = await boundOk(() => runWritingCheck(ARGS, deps, { deadlineAt }));

  assert.equal(corpusLanded.count, 1, 'the corpus answered inside the budget');
  assert.equal(judgeCalls, 0, 'the judge was never started: what was left was under the phase floor');
  assert.equal(result.evidence.status, 'skipped_budget');
  assert.deepEqual(result.skipped_phases, ['evidence']);
});

test('a corpus that answers inside the budget is not cut, and nothing is named', async () => {
  const corpusLanded = { count: 0 };
  const deps = {
    fetchCorpus: () => hangUntil(Date.now() + 1200, corpusReply(), corpusLanded),
    complete: async () => JUDGE_EMPTY,
  };
  const result = await boundOk(() => runWritingCheck(ARGS, deps, { deadlineAt: Date.now() + 5000 }));

  assert.equal(corpusLanded.count, 1, 'a corpus that answers inside the budget is not cut');
  assert.equal(result.evidence.status, 'ran');
  assert.deepEqual(result.skipped_phases, []);
});

test('no deadline at all is the 25,000 ms default budget', async () => {
  const result = await boundOk(() => runWritingCheck(ARGS, recordingDeps().deps));

  assert.equal(result.budget_ms, 25000, 'the no-header budget is the default, not a phase cap');
  assert.deepEqual(result.skipped_phases, []);
  assert.equal(result.evidence.status, 'ran');
});

test('with MEMDA_WRITING_CHECK_BUDGET=0 an expired deadline changes nothing', async () => {
  await withEnvFlag('MEMDA_WRITING_CHECK_BUDGET', '0', async () => {
    const calls = recordingDeps();
    const result = await boundOk(() => runWritingCheck(ARGS, calls.deps, { deadlineAt: Date.now() - 1 }));

    assert.equal(result.budget_ms, undefined, 'the flag off adds no key to the result');
    assert.equal(result.skipped_phases, undefined);
    assert.equal(result.evidence.status, 'ran', 'an expired deadline cannot skip a phase while the flag is off');
    assert.deepEqual(calls.calls, { fetch: 1, complete: 1 });
  });
});

test('with MEMDA_SOURCE_CHECK=0 an expired deadline still reads `off`, and names nothing', async () => {
  // The ordering bug seen under load: `runEvidencePhase` asked the budget before asking whether the
  // phase was enabled at all, so a DISABLED source check came back `skipped_budget` with `evidence`
  // named in `skipped_phases`. A phase that was off was never going to run, so it cannot be skipped for
  // budget -- the deadline is expired here on purpose, and the answer must still be `off`.
  await withEnvFlag('MEMDA_SOURCE_CHECK', '0', async () => {
    const calls = recordingDeps();
    const result = await boundOk(() => runWritingCheck(ARGS, calls.deps, { deadlineAt: Date.now() - 1 }));

    assert.equal(result.evidence.status, 'off', 'the flag, not the budget, decides a disabled phase');
    assert.deepEqual(result.skipped_phases, [], 'nothing is named: the phase was off, it was not cut for budget');
    assert.deepEqual(calls.calls, { fetch: 0, complete: 0 }, 'the flag off makes no corpus call and no judge call');
  });
});

test('runSourceCheck derives each phase cap from the absolute phaseDeadlineAt', async () => {
  const calls = { fetch: 0, complete: 0 };
  const corpusLanded = { count: 0 };
  const evidence = await bounded(6000, () => runSourceCheck({
    draft: DRAFT,
    callerSessionId: 'sess-caller',
    disputed: null,
    phaseDeadlineAt: Date.now() + 400,
    deps: {
      fetchCorpus: () => { calls.fetch += 1; return hang(30000, corpusReply(), corpusLanded); },
      complete: () => { calls.complete += 1; return JUDGE_EMPTY; },
    },
  }));

  if (evidence === ABANDONED) assert.fail('the corpus read kept its 30,000 ms cap instead of the 400 ms it was given');
  assert.equal(evidence.status, 'skipped_budget');
  assert.equal(corpusLanded.count, 0, 'the read was cut at the cap it was given, while its own stub was pending');
  assert.equal(calls.complete, 0, 'a cut corpus read never reaches the judge');
});

// ---------------------------------------------------------------------------------------------
// `memda_writing_pack` waits for the FIRST AI-paste index -- built OFF-THREAD by
// lib/ai-shingle-index.js -- before it reads it, so a pack called on a cold process still checks
// assistant-paste overlap; a build that has not landed by the (bounded) wait leaves an
// `ai_index_pending` gap instead of hanging or silently skipping the check. The seam is
// `configureAiShingleIndex({spawnWorker, indexWaitMs})`; a fake worker keeps every case off the
// thread pool. `buildIndex:false` (the automatic recall path) peeks and never builds or waits.
// ---------------------------------------------------------------------------------------------

/** A fake worker factory: records each spawn and lets a test drive `message` by hand. */
function aiWorkerFarm() {
  const created = [];
  const spawnWorker = (workerData) => {
    const handlers = {};
    const worker = {
      workerData,
      on(event, fn) { handlers[event] = fn; return worker; },
      terminate() {},
      message(payload) { if (handlers.message) handlers.message(payload); },
    };
    created.push(worker);
    return worker;
  };
  return { created, spawnWorker };
}

/** Wire the seam to a working opener + the farm (never the real thread pool). */
function aiWire(farm, indexWaitMs) {
  aiShingleIndex._resetAiShingleIndexWiringForTests();
  aiShingleIndex.configureAiShingleIndex({
    openCtmDb: () => ({ db: {}, close() {} }),
    resolveCtmDbPath: () => '/nonexistent/memda-ac4.db', // the fake worker never opens it
    spawnWorker: farm.spawnWorker,
    ...(Number.isFinite(indexWaitMs) ? { indexWaitMs } : {}),
  });
}

/** Restore the unwired state so a later `runWritingCheck` case never waits on a build. */
function aiUnwire() {
  aiShingleIndex._resetAiShingleIndexWiringForTests();
}

function aiHashes(texts) {
  const set = new Set();
  for (const text of texts) for (const hash of aiShingleIndex.sampledShingles(text)) set.add(hash);
  return Float64Array.from(set).sort();
}

function aiGapCodes(pack) {
  const gaps = (pack && pack.coverage && pack.coverage.gaps) || [];
  return gaps.map((gap) => gap.code);
}

const PACK_FINAL_TEXT = 'a short assistant final that the pack index samples for the paste check';

test('execute awaits the first index and returns a pack with no ai_index_* gap', async () => {
  const farm = aiWorkerFarm();
  aiWire(farm);
  try {
    const pending = writingPack.execute('memda_writing_pack', {}, {});
    assert.equal(farm.created.length, 1, 'execute started exactly one build');
    // The worker answers after a microtask, as a real one would once its thread spins up.
    queueMicrotask(() => farm.created[0].message({
      ok: true, hashes: aiHashes([PACK_FINAL_TEXT]), highWaterMs: 1, rows: 1, truncated: false,
    }));
    const pack = await pending;
    const codes = aiGapCodes(pack);
    assert.ok(!codes.some((code) => code.startsWith('ai_index_')), `no ai_index gap (${codes.join(', ')})`);
    assert.ok(Array.isArray(pack.exemplars), 'a pack object came back');
  } finally {
    aiUnwire();
  }
});

test('a build that never resolves yields an ai_index_pending gap after the wait, without blocking the loop', async () => {
  const farm = aiWorkerFarm();
  aiWire(farm, 40); // a small first-index wait through the seam
  try {
    let interleaved = false;
    setImmediate(() => { interleaved = true; });
    const pack = await writingPack.execute('memda_writing_pack', {}, {});
    const codes = aiGapCodes(pack);
    assert.ok(codes.includes('ai_index_pending'), `an ai_index_pending gap (${codes.join(', ')})`);
    const gap = pack.coverage.gaps.find((entry) => entry.code === 'ai_index_pending');
    assert.match(gap.detail, /still building/i);
    assert.match(gap.next, /retry/i);
    assert.equal(interleaved, true, 'the bounded wait yielded to the event loop');
  } finally {
    aiUnwire();
  }
});

test('buildIndex:false neither waits nor builds', async () => {
  const farm = aiWorkerFarm();
  aiWire(farm, 20000); // a wait this path must never enter
  try {
    const pack = await writingPack.execute('memda_writing_pack', { buildIndex: false }, {});
    assert.equal(farm.created.length, 0, 'the peek path started no build');
    const codes = aiGapCodes(pack);
    assert.ok(!codes.includes('ai_index_pending'), `never pending on the peek path (${codes.join(', ')})`);
    assert.ok(codes.includes('ai_index_unavailable'), `the peek path reports the index as not built (${codes.join(', ')})`);
  } finally {
    aiUnwire();
  }
});
