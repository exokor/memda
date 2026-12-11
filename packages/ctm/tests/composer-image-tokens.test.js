'use strict';
// @test-inputs: ../public/js/composer-image-tokens.js ../public/js/image-composer-scan.js ../lib/prompt-image-path-refs.js

// The pure composer-image-token grammar shared by the Conv composer and the phone composer. All
// fixtures here are synthetic (Exampleville paths, no real-life examples).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const tokens = require('../public/js/composer-image-tokens.js');
const { extractHostImagePathRefs, IMAGE_PATH_TOKEN_RE } = require('../lib/prompt-image-path-refs');
const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice.js');

const {
  DETACHED_POOL_MAX,
  REBIND_INPUT_TYPES,
  formatLabel,
  scanTokens,
  nextOrdinal,
  insertTokens,
  atomicDeleteRange,
  removeLabel,
  reconcile,
  orderedItems,
  pathToken,
  expandPathTokens,
} = tokens;

describe('composer-image-tokens: module surface', () => {
  it('exports the full token API', () => {
    assert.deepEqual(Object.keys(tokens).sort(), [
      'DETACHED_POOL_MAX',
      'REBIND_INPUT_TYPES',
      'atomicDeleteRange',
      'expandPathTokens',
      'formatLabel',
      'insertTokens',
      'nextOrdinal',
      'orderedItems',
      'pathToken',
      'reconcile',
      'removeLabel',
      'scanTokens',
    ]);
    assert.equal(DETACHED_POOL_MAX, 8);
    assert.deepEqual(REBIND_INPUT_TYPES, ['historyUndo', 'historyRedo', 'insertFromPaste', 'insertFromDrop']);
  });

  it('formatLabel builds the literal label and scanTokens reuses the shared scanner', () => {
    assert.equal(formatLabel(1), '[Image #1]');
    assert.equal(formatLabel(11), '[Image #11]');
    // Wrapped form is normalised by the shared scanner, confirming scanTokens delegates to it.
    assert.deepEqual(scanTokens('x [Image  #3] y'), [
      { label: '[Image #3]', ordinal: 3, start: 2, end: 13 },
    ]);
  });
});

describe('insertTokens spacing', () => {
  it('inserts at a mid-text caret with a space on both sides', () => {
    const result = insertTokens('ab', 1, 1, ['[Image #1]']);
    assert.equal(result.text, 'a [Image #1] b');
    assert.equal(result.caret, 13);
    // start/end delimit the token itself (separators excluded).
    assert.equal(result.start, 2);
    assert.equal(result.end, 12);
  });

  it('joins several labels with one space and adds a trailing space at end of text', () => {
    const result = insertTokens('', 0, 0, ['[Image #1]', '[Image #2]']);
    assert.equal(result.text, '[Image #1] [Image #2] ');
    assert.equal(result.caret, result.text.length);
    assert.equal(result.start, 0);
    assert.equal(result.end, 21);
  });

  it('caret at 0: no leading space before a non-space first character', () => {
    const result = insertTokens('tail', 0, 0, ['[Image #1]']);
    assert.equal(result.text, '[Image #1] tail');
    assert.equal(result.caret, 11);
    assert.equal(result.start, 0);
    assert.equal(result.end, 10);
  });

  it('caret at end: leading space added, no character after', () => {
    const result = insertTokens('head', 4, 4, ['[Image #1]']);
    assert.equal(result.text, 'head [Image #1] ');
    assert.equal(result.caret, 16);
    assert.equal(result.caret, result.text.length);
    assert.equal(result.start, 5);
    assert.equal(result.end, 15);
  });

  it('replaces a non-collapsed selection in place', () => {
    const result = insertTokens('keep DROP tail', 5, 9, ['[Image #1]']);
    assert.equal(result.text, 'keep [Image #1] tail');
    assert.equal(result.caret, 15);
    assert.equal(result.start, 5);
    assert.equal(result.end, 15);
  });

  it('no trailing space when the next character is already whitespace', () => {
    const result = insertTokens('a b', 1, 1, ['[Image #1]']);
    // char before caret is 'a' -> leading space; char after is ' ' -> no trailing space.
    assert.equal(result.text, 'a [Image #1] b');
    assert.equal(result.caret, 12);
  });
});

describe('nextOrdinal numbering', () => {
  it('is one past the larger of the counter and the highest ordinal in the text', () => {
    assert.equal(nextOrdinal(2, 'x [Image #5]'), 6);
    assert.equal(nextOrdinal(3, ''), 4);
  });

  it('is not fooled by a two-digit ordinal and tolerates a missing counter', () => {
    assert.equal(nextOrdinal(0, '[Image #11]'), 12);
    assert.equal(nextOrdinal(undefined, ''), 1);
  });
});

describe('atomicDeleteRange', () => {
  it('backspace at the token end or inside removes the whole token', () => {
    assert.deepEqual(atomicDeleteRange('a [Image #1] b', 12, 'Backspace'), { start: 2, end: 12 });
    assert.deepEqual(atomicDeleteRange('a [Image #1] b', 7, 'Backspace'), { start: 2, end: 12 });
    assert.deepEqual(atomicDeleteRange('a [Image #1] b', 11, 'Backspace'), { start: 2, end: 12 });
    assert.equal(atomicDeleteRange('a [Image #1] b', 13, 'Backspace'), null);
  });

  it('delete at the token start or inside removes the whole token', () => {
    assert.deepEqual(atomicDeleteRange('a [Image #1] b', 2, 'Delete'), { start: 2, end: 12 });
    assert.deepEqual(atomicDeleteRange('a [Image #1] b', 7, 'Delete'), { start: 2, end: 12 });
    assert.equal(atomicDeleteRange('a [Image #1] b', 12, 'Delete'), null);
  });

  it('backspace at the token start (and delete at its end) stays native', () => {
    assert.equal(atomicDeleteRange('a [Image #1] b', 2, 'Backspace'), null);
    assert.equal(atomicDeleteRange('a [Image #1] b', 12, 'Delete'), null);
    assert.equal(atomicDeleteRange('no tokens here', 4, 'Backspace'), null);
  });

  it('picks the token at the caret when two tokens are adjacent', () => {
    const text = '[Image #1][Image #2]';
    assert.deepEqual(atomicDeleteRange(text, 10, 'Backspace'), { start: 0, end: 10 });
    assert.deepEqual(atomicDeleteRange(text, 10, 'Delete'), { start: 10, end: 20 });
  });
});

describe('reconcile', () => {
  it('detaches a bound item whose label left the text and moves it to the pool', () => {
    const items = [{ label: '[Image #1]', previewUrl: 'blob:one' }];
    const result = reconcile('', items, [], 'insertText');
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.detached, [{ label: '[Image #1]', previewUrl: 'blob:one' }]);
    assert.deepEqual(result.pool, [{ label: '[Image #1]', previewUrl: 'blob:one' }]);
    assert.deepEqual(result.rebound, []);
    assert.deepEqual(result.evicted, []);
  });

  it('rebinds a detached item for each REBIND_INPUT_TYPES edit', () => {
    for (const inputType of REBIND_INPUT_TYPES) {
      const result = reconcile('[Image #1]', [], [{ label: '[Image #1]', previewUrl: 'blob:one' }], inputType);
      assert.deepEqual(result.rebound, [{ label: '[Image #1]', previewUrl: 'blob:one' }], inputType);
      assert.deepEqual(result.items, [{ label: '[Image #1]', previewUrl: 'blob:one' }], inputType);
      assert.deepEqual(result.pool, [], inputType);
    }
  });

  it('never rebinds on typed text (insertText / insertCompositionText)', () => {
    for (const inputType of ['insertText', 'insertCompositionText', undefined]) {
      const result = reconcile('[Image #1]', [], [{ label: '[Image #1]' }], inputType);
      assert.deepEqual(result.rebound, [], String(inputType));
      assert.deepEqual(result.items, [], String(inputType));
      assert.deepEqual(result.pool, [{ label: '[Image #1]' }], String(inputType));
    }
  });

  it('evicts the oldest pool entries first when the pool exceeds DETACHED_POOL_MAX', () => {
    const pool = [];
    for (let n = 1; n <= DETACHED_POOL_MAX; n += 1) pool.push({ label: formatLabel(n) });
    // A ninth distinct label is detached into a full pool: the front (oldest) is evicted.
    const incoming = { label: formatLabel(9) };
    const result = reconcile('', [incoming], pool, 'insertText');
    assert.equal(result.pool.length, DETACHED_POOL_MAX);
    assert.deepEqual(result.evicted, [{ label: '[Image #1]' }]);
    assert.equal(result.pool[0].label, '[Image #2]');
    assert.equal(result.pool[result.pool.length - 1].label, '[Image #9]');
  });

  it('is pure: never returns the same array or item objects it was given', () => {
    const items = [{ label: '[Image #1]' }];
    const pool = [{ label: '[Image #2]' }];
    const result = reconcile('[Image #1]', items, pool, 'insertText');
    assert.notEqual(result.items, items);
    assert.notEqual(result.pool, pool);
    assert.notEqual(result.items[0], items[0]);
    assert.notEqual(result.pool[0], pool[0]);
    assert.equal(items[0].label, '[Image #1]');
    assert.equal(pool[0].label, '[Image #2]');
  });
});

describe('orderedItems', () => {
  it('orders bound items by first occurrence in the text', () => {
    const one = { label: '[Image #1]' };
    const two = { label: '[Image #2]' };
    assert.deepEqual(orderedItems('[Image #2] then [Image #1]', [one, two]), [two, one]);
  });

  it('never matches a label inside a longer one and drops absent items', () => {
    const one = { label: '[Image #1]' };
    const eleven = { label: '[Image #11]' };
    assert.deepEqual(orderedItems('[Image #11]', [one, eleven]), [eleven]);
    assert.deepEqual(orderedItems('nothing', [one]), []);
  });
});

describe('pathToken / expandPathTokens', () => {
  // Lift the REAL mobileAttachmentReference out of app.js source and evaluate it, so the equality
  // is against the shipped reference implementation, not a copy in this test.
  function realMobileAttachmentReference() {
    const source = readLogicalSource(path.join(__dirname, '..', 'public', 'm', 'app.js'));
    const extracted = extractFunctionSource(source, 'mobileAttachmentReference', { kind: 'function', sourcePath: 'public/m/app.js' });
    // eslint-disable-next-line no-new-func
    return new Function(`${extracted.text}; return mobileAttachmentReference;`)();
  }

  it('equals mobileAttachmentReference for a path containing a quote and a backslash', () => {
    const reference = realMobileAttachmentReference();
    const ref = '/tmp/example-images/a"b\\c.png'; // synthetic path with a quote and a backslash
    const expected = reference({ kind: 'image', path: ref }, 0);
    const actual = pathToken('[Image #1]', ref);
    assert.equal(actual, expected);
    assert.equal(actual, '[Image #1: "/tmp/example-images/a\\"b\\\\c.png"]');
    // ...and the server grammar still reads it.
    IMAGE_PATH_TOKEN_RE.lastIndex = 0;
    const match = IMAGE_PATH_TOKEN_RE.exec(actual);
    assert.ok(match, 'the expanded token must parse with the server regex');
    assert.equal('[' + match[1] + ']', '[Image #1]');
    assert.equal(match[2], '/tmp/example-images/a\\"b\\\\c.png');
  });

  it('expandPathTokens output parses through the server reader in token order', async () => {
    const items = [
      { label: '[Image #1]', ref: '/tmp/example-images/a.png' },
      { label: '[Image #2]', ref: '/tmp/example-images/b.png' },
    ];
    const expanded = expandPathTokens('[Image #2] then [Image #1]', items);
    assert.equal(expanded, '[Image #2: "/tmp/example-images/b.png"] then [Image #1: "/tmp/example-images/a.png"]');

    // Exported regex reads both tokens, in written order.
    IMAGE_PATH_TOKEN_RE.lastIndex = 0;
    const labels = [];
    let match;
    while ((match = IMAGE_PATH_TOKEN_RE.exec(expanded))) labels.push('[' + match[1] + ']');
    assert.deepEqual(labels, ['[Image #2]', '[Image #1]']);

    // The full async reader (with an injected lstat stub) agrees on order and path.
    const lstat = async () => ({ isFile: () => true });
    const refs = await extractHostImagePathRefs(expanded, { imagesDir: '/tmp/example-images', lstat });
    assert.deepEqual(refs, [
      { label: '[Image #2]', path: '/tmp/example-images/b.png' },
      { label: '[Image #1]', path: '/tmp/example-images/a.png' },
    ]);
  });

  it('replaces every occurrence of a label and prefers the longest label first', () => {
    const expanded = expandPathTokens('[Image #1] and [Image #1] and [Image #11]', [
      { label: '[Image #1]', ref: '/tmp/example-images/a.png' },
      { label: '[Image #11]', ref: '/tmp/example-images/k.png' },
    ]);
    assert.equal(
      expanded,
      '[Image #1: "/tmp/example-images/a.png"] and [Image #1: "/tmp/example-images/a.png"] and [Image #11: "/tmp/example-images/k.png"]',
    );
  });
});

describe('removeLabel', () => {
  it('removes every occurrence of the label and keeps the caret logical position', () => {
    const text = '[Image #1] keep [Image #1]';
    const caretAtEnd = removeLabel(text, '[Image #1]', text.length);
    assert.equal(caretAtEnd.text, ' keep ');
    assert.equal(caretAtEnd.caret, ' keep '.length);

    const caretAtStart = removeLabel(text, '[Image #1]', 0);
    assert.equal(caretAtStart.text, ' keep ');
    assert.equal(caretAtStart.caret, 0);
  });

  it('does not touch a longer label that merely starts with the same prefix', () => {
    const text = '[Image #11] stays';
    const result = removeLabel(text, '[Image #1]', 5);
    assert.equal(result.text, text);
    assert.equal(result.caret, 5);
  });

  it('clamps a caret that sat inside a removed token to the join point', () => {
    const text = 'a [Image #1] b';
    const result = removeLabel(text, '[Image #1]', 7);
    assert.equal(result.text, 'a  b');
    assert.equal(result.caret, 2);
  });
});
