'use strict';

// RED tests — a user could send the IDENTICAL prompt into
// one coding session 3 times. recordSessionUserTurn's edit-resend dedup
// (session-workspaces.js:105) silently discards the repeat entirely, so the
// repeat *signal* never reaches the model and run 3 replays the earlier
// answer with ZERO tool calls. recordSessionUserTurn's signature/return type
// must NOT change (3 production call sites ignore its return value). Instead
// a new, non-mutating-of-user-turns detector, detectRepeatAsk, maintains its
// own counter in brain KV under REPEAT_ASK_KEY_PREFIX, because
// recordSessionUserTurn's dedup means storage cannot be used to count
// repeats: three identical prompts leave only ONE stored entry.

const test = require('node:test');
const assert = require('node:assert');

const {
  detectRepeatAsk,
  normalizeAskForRepeatCompare,
  recordSessionUserTurn,
  readSessionUserTurns,
} = require('../coding/session-workspaces');

function fakeBrain() {
  const store = new Map();
  return {
    store,
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

// ── First submission ──
test('first submission of a prompt is not a repeat', () => {
  const brain = fakeBrain();
  const out = detectRepeatAsk(brain, 'sess-1', 'build the gallery');
  assert.equal(out.repeated, false);
  assert.equal(out.repeatCount, 1);
});

// ── Identical prompt sent 3 times ──
test('the SAME prompt submitted a 2nd and 3rd time is flagged as a repeat with an increasing count', () => {
  const brain = fakeBrain();
  const first = detectRepeatAsk(brain, 'sess-1', 'build the gallery');
  assert.equal(first.repeated, false);
  assert.equal(first.repeatCount, 1);

  const second = detectRepeatAsk(brain, 'sess-1', 'build the gallery');
  assert.equal(second.repeated, true, 'the 2nd identical ask must be flagged as a repeat');
  assert.equal(second.repeatCount, 2);

  const third = detectRepeatAsk(brain, 'sess-1', 'build the gallery');
  assert.equal(third.repeated, true, 'the 3rd identical ask must be flagged as a repeat');
  assert.equal(third.repeatCount, 3);
});

// ── Normalization ──
test('whitespace, case, internal double-spaces, and trailing punctuation differences are still repeats', () => {
  const brain = fakeBrain();
  detectRepeatAsk(brain, 'sess-1', 'Build the gallery page');

  const variants = [
    '  build the gallery page  ',       // leading/trailing whitespace
    'build  the   gallery page',        // internal double/triple spaces
    'BUILD THE GALLERY PAGE',           // case
    'build the gallery page?',          // trailing ?
    'build the gallery page.',          // trailing .
  ];
  for (const variant of variants) {
    const out = detectRepeatAsk(brain, 'sess-1', variant);
    assert.equal(out.repeated, true, `expected a repeat for variant: ${JSON.stringify(variant)}`);
  }
});

// ── A URL/id difference is NOT a repeat ──
test('prompts differing only by a URL/spreadsheet id are NOT repeats', () => {
  const brain = fakeBrain();
  const urlA = 'https://docs.example.test/spreadsheets/d/SHEET_AAA/edit';
  const urlB = 'https://docs.example.test/spreadsheets/d/SHEET_BBB/edit';

  const first = detectRepeatAsk(brain, 'sess-1', `update the totals in ${urlA}`);
  assert.equal(first.repeated, false);
  assert.equal(first.repeatCount, 1);

  const second = detectRepeatAsk(brain, 'sess-1', `update the totals in ${urlB}`);
  assert.equal(second.repeated, false, 'a different spreadsheet id must NOT be treated as a repeat');
  assert.equal(second.repeatCount, 1, 'the counter must reset when the ask changes');
});

// ── Interleaved different prompt resets the counter ──
test('an interleaved different prompt (A, A, B, A) resets the counter', () => {
  const brain = fakeBrain();
  const a = detectRepeatAsk(brain, 'sess-1', 'refactor the parser');
  assert.equal(a.repeatCount, 1);

  const aAgain = detectRepeatAsk(brain, 'sess-1', 'refactor the parser');
  assert.equal(aAgain.repeated, true);
  assert.equal(aAgain.repeatCount, 2);

  const b = detectRepeatAsk(brain, 'sess-1', 'add unit tests');
  assert.equal(b.repeated, false);
  assert.equal(b.repeatCount, 1);

  const aFinal = detectRepeatAsk(brain, 'sess-1', 'refactor the parser');
  assert.equal(aFinal.repeated, false, 'B interleaved between the two A asks must reset the streak');
  assert.equal(aFinal.repeatCount, 1, 'final A must be counted as 1, not 3, since B broke the streak');
});

// ── Regression guard — recordSessionUserTurn's edit-resend dedup is UNCHANGED ──
test('recordSessionUserTurn edit-resend dedup is unchanged — A, A still stores exactly one entry', () => {
  const brain = fakeBrain();
  recordSessionUserTurn(brain, 'sess-1', 'build the gallery');
  recordSessionUserTurn(brain, 'sess-1', 'build the gallery'); // immediate repeat → still deduped in storage
  assert.deepEqual(
    readSessionUserTurns(brain, 'sess-1'),
    ['build the gallery'],
    'edit-resend dedup must still collapse an immediate repeat to a single stored entry'
  );
});

// ── Robustness — never throws ──
test('detectRepeatAsk never throws on a missing/broken brain or empty text', () => {
  assert.doesNotThrow(() => {
    const out = detectRepeatAsk(null, 'sess-1', 'hello');
    assert.equal(typeof out.repeated, 'boolean');
    assert.equal(typeof out.repeatCount, 'number');
  });

  assert.doesNotThrow(() => {
    const out = detectRepeatAsk(undefined, 'sess-1', 'hello');
    assert.equal(typeof out.repeated, 'boolean');
    assert.equal(typeof out.repeatCount, 'number');
  });

  assert.doesNotThrow(() => {
    const throwingBrain = {
      getKv: () => { throw new Error('brain hiccup'); },
      setKv: () => { throw new Error('brain hiccup'); },
    };
    const out = detectRepeatAsk(throwingBrain, 'sess-1', 'hello');
    assert.equal(typeof out.repeated, 'boolean');
    assert.equal(typeof out.repeatCount, 'number');
  });

  assert.doesNotThrow(() => {
    const brain = fakeBrain();
    const out = detectRepeatAsk(brain, 'sess-1', '');
    assert.equal(typeof out.repeated, 'boolean');
    assert.equal(typeof out.repeatCount, 'number');
  });

  assert.doesNotThrow(() => {
    const brain = fakeBrain();
    const out = detectRepeatAsk(brain, 'sess-1', '   ');
    assert.equal(typeof out.repeated, 'boolean');
    assert.equal(typeof out.repeatCount, 'number');
  });
});

// ── normalizeAskForRepeatCompare unit-level ──
test('normalizeAskForRepeatCompare trims, collapses whitespace, lowercases, strips trailing punctuation, and keeps URLs', () => {
  assert.equal(
    normalizeAskForRepeatCompare('  Build   the  Gallery Page?  '),
    'build the gallery page'
  );
  assert.equal(
    normalizeAskForRepeatCompare('Build the gallery page.'),
    'build the gallery page'
  );
  assert.equal(
    normalizeAskForRepeatCompare('BUILD the GALLERY page'),
    'build the gallery page'
  );
  // URLs are NOT stripped or normalized away — two different ids must
  // normalize to two different strings.
  const normA = normalizeAskForRepeatCompare('update https://docs.example.test/spreadsheets/d/SHEET_AAA/edit');
  const normB = normalizeAskForRepeatCompare('update https://docs.example.test/spreadsheets/d/SHEET_BBB/edit');
  assert.notEqual(normA, normB, 'a URL/id difference must survive normalization');
  assert.match(normA, /sheet_aaa/);
});
