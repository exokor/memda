'use strict';

// The `writing` agent-memory note type's PURE rules (the writing-knowledge-kinds-and-delivery design,
// unit slice).
//
// No database, no brain, no port, no clock: everything here runs through the REAL modules
// (brain/agent-memory-writing.js and context/agent-memory-briefing.js) against fixtures built in the
// test body. The store-level slice — the write door, the correct path, the recall projection, the row
// statuses and the flag at the door — lives in tests-integration/agent-memory-writing-store.test.js.
//
// The flag is read through lib/env-flags.js, whose `boolFlag` re-reads process.env on EVERY call, so a
// value set in before() is visible immediately and restored in after() (test hygiene: never
// leave process.env changed, never set it at module top level).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const writing = require('../brain/agent-memory-writing');
const briefing = require('../context/agent-memory-briefing');

const {
  SURFACES, WRITING_TYPE, WRITING_RULES_JOB, WRITING_PROOF_SCOPE, GLOBAL_SCOPE,
  numeralsIn, validateSummarizedBasis, validateWritingNote, statedProof, writingRulesEnabled,
} = writing;

// A measure basis whose p10/p50/p90 are 8/14/24 over 2,000 rows — the measure shape.
function measureBasis(overrides = {}) {
  return {
    kind: 'measure',
    population: {
      surface: 'chat', rows: 2000, from: '2025-01-01', to: '2026-11-18',
      excluded_agent_drafted: true, exclusion: 'overlap',
    },
    measures: [{ name: 'words_per_sentence', p10: 8, p50: 14, p90: 24 }],
    ...overrides,
  };
}

// A wording basis above both floors (`support.value` 0.82 >= 0.6, `support.decided` 40 >= 10).
function wordingBasis(overrides = {}) {
  return {
    kind: 'wording',
    population: {
      surface: 'chat', rows: 240, from: '2025-01-01', to: '2026-11-18',
      excluded_agent_drafted: true, exclusion: 'exemplar_only',
    },
    support: { value: 0.82, decided: 40, pairs: 120 },
    ...overrides,
  };
}

describe('numeralsIn', () => {
  it('returns digits with an optional decimal point, in order', () => {
    assert.deepEqual(numeralsIn('Between 8 and 24 words, median 14.'), ['8', '24', '14']);
    assert.deepEqual(numeralsIn('Support 0.82 over 40 decided pairs.'), ['0.82', '40']);
  });

  it('reads a comma-grouped count as ONE numeral, not several', () => {
    assert.deepEqual(numeralsIn('learned from 2,000 of your messages'), ['2000']);
    assert.deepEqual(numeralsIn('12,345,678 rows'), ['12345678']);
  });

  it("ignores '%' and returns [] for text with no digit at all", () => {
    assert.deepEqual(numeralsIn('90% of the time'), ['90']);
    assert.deepEqual(numeralsIn('Prefer the shorter verb.'), []);
    assert.deepEqual(numeralsIn(''), []);
    assert.deepEqual(numeralsIn(null), []);
  });
});

describe('validateSummarizedBasis — measure', () => {
  it('stores a text whose every numeral is a p10/p50/p90 or population.rows', () => {
    const note = {
      summary: 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      why: null, how_to_apply: 'Split a 24-word sentence at its first comma.',
      basis: measureBasis(),
    };
    assert.deepEqual(validateSummarizedBasis(note), { ok: true });
  });

  it('refuses a numeral the basis does not hold (number_not_in_basis)', () => {
    const note = {
      summary: 'Aim for a median of 15 words a sentence.',
      why: null, how_to_apply: null, basis: measureBasis(),
    };
    assert.deepEqual(validateSummarizedBasis(note), { ok: false, reason: 'number_not_in_basis' });
  });

  it('meta-test: changing ONE digit of an accepted text turns it into a refusal', () => {
    const accepted = 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.';
    assert.deepEqual(
      validateSummarizedBasis({ summary: accepted, why: null, how_to_apply: null, basis: measureBasis() }),
      { ok: true },
    );
    // 14 -> 15: the one changed digit is no longer any p10/p50/p90.
    const changed = accepted.replace('14 words', '15 words');
    assert.notEqual(changed, accepted);
    assert.deepEqual(
      validateSummarizedBasis({ summary: changed, why: null, how_to_apply: null, basis: measureBasis() }),
      { ok: false, reason: 'number_not_in_basis' },
    );
  });

  it('a numeral inside a basis measure\'s NAME is backed by that basis', () => {
    // A rule about a rate measure names the rate's own unit. `colons_per_100w` holds the numeral 100
    // in its NAME, so "per 100 words" is backable even though its row is 0/0/0 — the name is part of
    // the basis, so a numeral the basis itself carries is not an unbacked number.
    const colons = measureBasis({ measures: [{ name: 'colons_per_100w', p10: 0, p50: 0, p90: 0 }] });
    const backed = 'Write no more than 100 colons per message.';
    assert.deepEqual(
      validateSummarizedBasis({ summary: backed, why: null, how_to_apply: null, basis: colons }),
      { ok: true },
    );

    // A numeral no row, no population count and no measure name holds is still refused.
    assert.deepEqual(
      validateSummarizedBasis({
        summary: 'Write no more than 12 colons per 100 words.', why: null, how_to_apply: null, basis: colons,
      }),
      { ok: false, reason: 'number_not_in_basis' },
    );

    // The SAME text against a measure whose name (and row) carries no 100: still refused.
    const words = measureBasis({ measures: [{ name: 'words', p10: 0, p50: 0, p90: 0 }] });
    assert.deepEqual(
      validateSummarizedBasis({ summary: backed, why: null, how_to_apply: null, basis: words }),
      { ok: false, reason: 'number_not_in_basis' },
    );
  });

  it('refuses a corpus below MIN_CORPUS_ROWS (50) with too_few_rows', () => {
    const note = {
      summary: 'Aim for a median of 14 words a sentence.',
      why: null, how_to_apply: null,
      basis: measureBasis({ population: { ...measureBasis().population, rows: 30 } }),
    };
    assert.deepEqual(validateSummarizedBasis(note), { ok: false, reason: 'too_few_rows' });
  });

  it('refuses a malformed basis (invalid_basis)', () => {
    assert.deepEqual(validateSummarizedBasis({ summary: 'x', basis: null }), { ok: false, reason: 'invalid_basis' });
    assert.deepEqual(validateSummarizedBasis({ summary: 'x', basis: { kind: 'vibes' } }), { ok: false, reason: 'invalid_basis' });
    assert.deepEqual(
      validateSummarizedBasis({ summary: 'x', basis: measureBasis({ population: { rows: 'many' } }) }),
      { ok: false, reason: 'invalid_basis' },
    );
  });
});

describe('validateSummarizedBasis — wording', () => {
  it('stores a numeral-free text above both floors', () => {
    const note = {
      summary: 'Avoid the word "very"; prefer the shorter verb.',
      why: null, how_to_apply: null, basis: wordingBasis(),
    };
    assert.deepEqual(validateSummarizedBasis(note), { ok: true });
  });

  it('refuses support below 0.6 or fewer than 10 decided pairs (support_below_floor)', () => {
    const note = { summary: 'Avoid the word "very".', why: null, how_to_apply: null };
    assert.deepEqual(
      validateSummarizedBasis({ ...note, basis: wordingBasis({ support: { value: 0.5, decided: 40, pairs: 120 } }) }),
      { ok: false, reason: 'support_below_floor' },
    );
    assert.deepEqual(
      validateSummarizedBasis({ ...note, basis: wordingBasis({ support: { value: 0.9, decided: 8, pairs: 120 } }) }),
      { ok: false, reason: 'support_below_floor' },
    );
  });

  it('refuses a numeral in a wording text even with good support (number_not_in_basis)', () => {
    const note = {
      summary: 'Avoid the word "very" 3 times a paragraph.',
      why: null, how_to_apply: null, basis: wordingBasis(),
    };
    assert.deepEqual(validateSummarizedBasis(note), { ok: false, reason: 'number_not_in_basis' });
  });

  it('refuses a missing support record (invalid_basis)', () => {
    assert.deepEqual(
      validateSummarizedBasis({ summary: 'Avoid "very".', basis: wordingBasis({ support: null }) }),
      { ok: false, reason: 'invalid_basis' },
    );
  });
});

describe('validateWritingNote', () => {
  it('sets the scope to global/owner itself and passes the surface through', () => {
    const result = validateWritingNote(
      { applies_to: { surface: 'email' }, origin: 'stated', summary: 'x', body: 'x' },
      {},
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.scope, { ...GLOBAL_SCOPE });
    assert.deepEqual(result.scope, { kind: 'global', id: 'owner' });
    assert.deepEqual(result.applies_to, { surface: 'email' });
    assert.equal(result.origin, 'stated');
    assert.equal(result.basis, null);
  });

  it('refuses any scope other than global/owner (invalid_scope)', () => {
    assert.deepEqual(
      validateWritingNote(
        { scope: { kind: 'repository', id: 'r' }, applies_to: { surface: 'chat' }, origin: 'stated' },
        {},
      ),
      { ok: false, reason: 'invalid_scope' },
    );
  });

  it('refuses a surface outside SURFACES + all (invalid_applies_to)', () => {
    assert.ok(!SURFACES.includes('all'), 'all is the wildcard, not a SURFACES member');
    assert.deepEqual(
      validateWritingNote({ applies_to: { surface: 'slack' }, origin: 'stated' }, {}),
      { ok: false, reason: 'invalid_applies_to' },
    );
    assert.equal(validateWritingNote({ applies_to: { surface: 'all' }, origin: 'stated' }, {}).ok, true);
  });

  // The writing-measure-rule-identity-and-text-rules design: the
  // rule surfaces and the pair surfaces are ONE list, and the write door's surface gate is exactly
  // that list plus the `all` wildcard — the tool keeps no copy of its own.
  it('SURFACES is the pair vocabulary itself, and the rule tool gates on exactly SURFACES + all', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { PAIR_SURFACES } = require('../lib/exemplar-text');

    assert.equal(SURFACES, PAIR_SURFACES, 'the same frozen object, never a copy');
    assert.ok(Object.isFrozen(SURFACES));
    assert.ok(SURFACES.includes('text'), 'the owner\'s texts are a rule surface');
    assert.equal(SURFACES.includes('all'), false);

    const ruleTool = require('../memory/writing-rule-tool');
    for (const surface of SURFACES) assert.equal(ruleTool.resolveSurface(surface), surface, surface);
    assert.equal(ruleTool.resolveSurface('all'), 'all');
    assert.equal(ruleTool.resolveSurface(''), 'all', 'a missing surface is the wildcard');
    for (const other of ['slack', 'nope', 'texts', 'Slack', 7, {}, []]) {
      assert.equal(ruleTool.resolveSurface(other), null, `anything else is refused: ${JSON.stringify(other)}`);
    }

    const source = fs.readFileSync(path.join(__dirname, '..', 'memory', 'writing-rule-tool.js'), 'utf8');
    assert.equal(/const\s+SURFACES\s*=/.test(source), false, 'the tool defines no surface list of its own');
  });

  it('refuses an unknown origin (invalid_origin)', () => {
    assert.deepEqual(
      validateWritingNote({ applies_to: { surface: 'chat' }, origin: 'guessed' }, {}),
      { ok: false, reason: 'invalid_origin' },
    );
  });

  it('a summarized note is refused unless the writer is the job', () => {
    const note = { applies_to: { surface: 'chat' }, origin: 'summarized', summary: 'x', basis: measureBasis() };
    assert.deepEqual(validateWritingNote(note, {}), { ok: false, reason: 'summarized_writer_refused' });
    assert.deepEqual(validateWritingNote(note, { writer: 'claude' }), { ok: false, reason: 'summarized_writer_refused' });
    const ok = validateWritingNote(note, { writer: WRITING_RULES_JOB });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.basis, note.basis, 'the checked basis is carried through');
  });
});

describe('stated proof (the ruling-2 proof scope)', () => {
  const SENTENCE = 'Keep the closing line short; do not restate the request.';

  function source() {
    return [{ source_id: 'mem-1', quote: SENTENCE, content: SENTENCE }];
  }

  it('WRITING_PROOF_SCOPE is the one fixed proof scope', () => {
    assert.deepEqual(WRITING_PROOF_SCOPE, { kind: 'session', id: 'owner-writing' });
  });

  it('proves a PLAIN rule sentence, with no "across all sessions" phrase', () => {
    const result = statedProof({ body: SENTENCE, summary: 'Keep the closing line short', why: null, how_to_apply: null }, source());
    assert.equal(result.ok, true, `a plain rule sentence must be provable: ${JSON.stringify(result)}`);
    assert.equal(typeof result.value.assertion_fingerprint, 'string');
  });

  it('the same sentence under the stored GLOBAL scope is refused — why the proof scope is fixed', () => {
    // The stored row scope is global/owner, but the shared reach guard would demand a literal
    // generalization in the owner's own sentence. That is exactly what the fixed proof scope avoids.
    const { validateWriteFidelity } = require('../brain/agent-memory-write-fidelity');
    const refused = validateWriteFidelity({
      note: { body: SENTENCE, summary: 'Keep the closing line short' },
      scope: { kind: 'global', id: 'owner' },
      sources: source(),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'global_not_generalized');
  });
});

describe('renderWritingRules', () => {
  const stated = {
    id: 'w-stated', revision: 1, origin: 'stated', surface: 'chat',
    summary: 'Keep sentences short.', how_to_apply: null, updated_at: '2026-11-17T09:00:00.000Z',
  };
  const measure = {
    id: 'w-measure', revision: 3, origin: 'summarized', surface: 'email',
    summary: 'Median sentence is 14 words.', how_to_apply: 'Split at the first comma.',
    basis: measureBasis({ population: { ...measureBasis().population, surface: 'email', to: '2026-11-18' } }),
  };
  const wordHi = {
    id: 'w-word-hi', revision: 2, origin: 'summarized', surface: 'all',
    summary: 'Avoid the word "very".', how_to_apply: null,
    basis: wordingBasis({ support: { value: 0.9, decided: 40, pairs: 120 } }),
  };
  const wordLo = {
    id: 'w-word-lo', revision: 1, origin: 'summarized', surface: 'all',
    summary: 'Prefer the active voice.', how_to_apply: null,
    basis: wordingBasis({ support: { value: 0.7, decided: 30, pairs: 90 } }),
  };

  it('renders stated first, then measure, then wording by support — with WRITING_RULES_LINE on top', () => {
    const text = briefing.renderWritingRules([wordLo, measure, wordHi, stated]);
    const lines = text.split('\n');
    assert.equal(lines[0], briefing.WRITING_RULES_LINE);
    assert.equal(lines[1], '- [w-stated r1] writing · chat (you said, 2026-11-17): Keep sentences short.');
    assert.equal(lines[2], '- [w-measure r3] writing · email (learned from 2,000 of your emails, 2026-11-18): Median sentence is 14 words.');
    assert.equal(lines[3], '  how_to_apply: Split at the first comma.');
    assert.equal(lines[4], '- [w-word-hi r2] writing · all (learned from 240 of your messages, 2026-11-18): Avoid the word "very".');
    assert.equal(lines[5], '- [w-word-lo r1] writing · all (learned from 240 of your messages, 2026-11-18): Prefer the active voice.');
  });

  it('reads the canonical projection shape (applies_to.surface) as well as a flat surface', () => {
    const canonical = { ...stated, surface: undefined, applies_to: { surface: 'document' } };
    assert.equal(
      briefing.renderWritingRules([canonical]).split('\n')[1],
      '- [w-stated r1] writing · document (you said, 2026-11-17): Keep sentences short.',
    );
  });

  it('returns "" for no rules and skips a note with no usable identity', () => {
    assert.equal(briefing.renderWritingRules([]), '');
    assert.equal(briefing.renderWritingRules(null), '');
    assert.equal(briefing.renderWritingRules([{ summary: 'no id' }]), '');
  });

  it('the briefing wrapper renders the writing line, with surface and origin', () => {
    const out = briefing.format({ notes: [{ ...stated, writing_rule: true }] });
    assert.ok(out.included_ids.includes('w-stated'));
    assert.ok(out.text.includes('writing · chat (you said, 2026-11-17): Keep sentences short.'), out.text);
  });
});

describe('MEMDA_WRITING_RULES=0', () => {
  let saved = null;

  before(() => {
    saved = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
    assert.equal(writingRulesEnabled(), false, 'the flag seam reads the new value');
  });

  after(() => {
    if (saved === undefined) delete process.env.MEMDA_WRITING_RULES;
    else process.env.MEMDA_WRITING_RULES = saved;
  });

  it('refuses the type at the door with invalid_type', () => {
    assert.deepEqual(
      validateWritingNote({ applies_to: { surface: 'chat' }, origin: 'stated', summary: 'x', body: 'x' }, {}),
      { ok: false, reason: 'invalid_type' },
    );
  });

  it('renders nothing for the type', () => {
    assert.equal(briefing.renderWritingRules([
      { id: 'w1', revision: 1, origin: 'stated', surface: 'chat', summary: 'Keep it short.' },
    ]), '');
    const out = briefing.format({
      notes: [{ id: 'w1', revision: 1, origin: 'stated', surface: 'chat', summary: 'Keep it short.', writing_rule: true }],
    });
    assert.equal(out.text, '', 'a writing note renders nothing at all with the flag off');
    assert.deepEqual(out.included_ids, []);
  });
});

// A stated rule may carry the phrases the owner never uses. They are the owner's data, so each
// phrase must appear in the owner's own paragraph; a learned rule never carries any.
describe('avoid phrases on a stated rule', () => {
  const BODY = 'Do not say "circle back" or "touch base" in a reply.';

  it('bounds the list and refuses a malformed one', () => {
    assert.deepEqual(writing.normalizeAvoid(undefined), { ok: true, value: null });
    assert.deepEqual(writing.normalizeAvoid([' circle back ']), { ok: true, value: ['circle back'] });
    assert.equal(writing.normalizeAvoid('circle back').ok, false);
    assert.equal(writing.normalizeAvoid(['']).ok, false);
    assert.equal(writing.normalizeAvoid(['x'.repeat(writing.MAX_AVOID_CHARS + 1)]).ok, false);
    assert.equal(writing.normalizeAvoid(new Array(writing.MAX_AVOID_PHRASES + 1).fill('a phrase')).ok, false);
  });

  it('keeps only the phrases the owner wrote, and counts the rest', () => {
    assert.deepEqual(
      writing.filterAvoidAgainstBody(['Circle  Back', 'touch base', 'synergy'], BODY),
      { kept: ['Circle  Back', 'touch base'], dropped: 1 },
    );
    assert.deepEqual(writing.filterAvoidAgainstBody([], BODY), { kept: [], dropped: 0 });
  });

  it('a stated note carries its phrases on applies_to; a note without any keeps the plain shape', () => {
    const withAvoid = writing.validateWritingNote(
      { applies_to: { surface: 'chat', avoid: ['circle back'] }, origin: 'stated', summary: 'x', body: BODY }, {},
    );
    assert.equal(withAvoid.ok, true);
    assert.deepEqual(withAvoid.applies_to, { surface: 'chat', avoid: ['circle back'] });
    const plain = writing.validateWritingNote({ applies_to: { surface: 'chat' }, origin: 'stated', summary: 'x', body: BODY }, {});
    assert.deepEqual(plain.applies_to, { surface: 'chat' });
    assert.deepEqual(
      writing.validateWritingNote({ applies_to: { surface: 'chat', avoid: 'circle back' }, origin: 'stated', summary: 'x', body: BODY }, {}),
      { ok: false, reason: 'invalid_avoid' },
    );
  });

  it('a learned note with avoid phrases is refused', () => {
    const note = { applies_to: { surface: 'chat', avoid: ['circle back'] }, origin: 'summarized', summary: 'x', basis: measureBasis() };
    assert.deepEqual(validateWritingNote(note, { writer: WRITING_RULES_JOB }), { ok: false, reason: 'invalid_avoid' });
  });
});
