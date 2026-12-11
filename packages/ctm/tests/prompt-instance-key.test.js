'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  mintPromptKey,
  parsePromptKey,
  classifyPromptOccurrence,
  PROMPT_REASK_WINDOW_MS,
} = require('../lib/prompt-instance-key');

// mint/parse round-trip, 100 generated inputs, including contentFp values with colons.
test('mintPromptKey/parsePromptKey round-trip across 100 generated inputs, including colons in contentFp', () => {
  const contentFps = [
    'bddffe68',
    'a:b',
    ':leading-colon',
    'trailing-colon:',
    'a:b:c:d:e',
    '64charhexlikeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '::::',
  ];
  let checked = 0;
  for (let generation = 1; generation <= 5; generation += 1) {
    for (let seq = 0; seq < 4; seq += 1) {
      for (const contentFp of contentFps) {
        const key = mintPromptKey({ generation, seq, contentFp });
        const parsed = parsePromptKey(key);
        assert.ok(parsed, `expected parse to succeed for key ${JSON.stringify(key)}`);
        assert.equal(parsed.generation, generation);
        assert.equal(parsed.seq, seq);
        assert.equal(parsed.contentFp, contentFp);
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 100, `expected >= 100 generated inputs, checked ${checked}`);
});

test('parsePromptKey rejects malformed keys', () => {
  assert.equal(parsePromptKey(''), null);
  assert.equal(parsePromptKey(null), null);
  assert.equal(parsePromptKey(undefined), null);
  assert.equal(parsePromptKey('no-colons-at-all'), null);
  assert.equal(parsePromptKey('1:only-one-colon'), null);
  assert.equal(parsePromptKey('notanumber:1:fp'), null);
  assert.equal(parsePromptKey('1:notanumber:fp'), null);
  assert.equal(parsePromptKey('1:2:'), null);
});

// classifyPromptOccurrence table test, >= 8 cases, all 5 rules + window boundary.
const CASES = [
  {
    name: 'rule 1: no currentPrompt -> new-instance',
    input: { contentFp: 'a', currentPrompt: null, sawNonWaitingFrame: false, msSinceLastRaise: 0 },
    expected: 'new-instance',
  },
  {
    name: 'rule 1: currentPrompt undefined -> new-instance',
    input: { contentFp: 'a', currentPrompt: undefined, sawNonWaitingFrame: false, msSinceLastRaise: 0 },
    expected: 'new-instance',
  },
  {
    name: 'rule 2: differing contentFp -> new-instance',
    input: {
      contentFp: 'b',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: 0,
    },
    expected: 'new-instance',
  },
  {
    name: 'rule 3: same fp AND sawNonWaitingFrame -> new-instance',
    input: {
      contentFp: 'a',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: true,
      msSinceLastRaise: 0,
    },
    expected: 'new-instance',
  },
  {
    name: 'rule 4: same fp, just under window -> repaint',
    input: {
      contentFp: 'a',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: PROMPT_REASK_WINDOW_MS - 1,
    },
    expected: 'repaint',
  },
  {
    name: 'rule 4: same fp, exactly at window -> new-instance',
    input: {
      contentFp: 'a',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: PROMPT_REASK_WINDOW_MS,
    },
    expected: 'new-instance',
  },
  {
    name: 'rule 4: same fp, past window -> new-instance',
    input: {
      contentFp: 'a',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: PROMPT_REASK_WINDOW_MS + 1,
    },
    expected: 'new-instance',
  },
  {
    name: 'rule 5: same fp, no non-waiting frame, well inside window -> repaint',
    input: {
      contentFp: 'a',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: 0,
    },
    expected: 'repaint',
  },
  {
    name: 'rule 2 takes precedence over rule 3/4: differing fp even with sawNonWaitingFrame false and huge gap',
    input: {
      contentFp: 'z',
      currentPrompt: { fingerprint: 'a' },
      sawNonWaitingFrame: false,
      msSinceLastRaise: 999999,
    },
    expected: 'new-instance',
  },
];

for (const { name, input, expected } of CASES) {
  test(`classifyPromptOccurrence: ${name}`, () => {
    assert.equal(classifyPromptOccurrence(input), expected);
  });
}
