'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  promptNeedle,
  resolvePromptAnchors,
  selectGoverningPrompt,
} = require('../public/js/prompt-anchor-core');

// An invented prompt list carrying the structural features the anchor logic keys on: duplicated
// rows, nested prefixes, a bare slash command, and two image prompts sharing a 40-char prefix.
const FIXTURE_TEXTS = [
  'fix the sample test',
  'merge to main',
  'merge to main and restart memda',
  'add a note about the sample widget',
  'merge to main',
  'merge to main. then sync latest from main',
  'review the sample diff',
  '/compact',
  'tidy the sample fixtures',
  'merge to main and restart memda',
  'merge to main. then sync latest from main',
  '/compact',
  '',
  'ok',
  '[Image: source: /srv/fixtures/shots/sample-a.png] describe the sample page layout in careful detail please',
  '[Image: source: /srv/fixtures/shots/sample-b.png] describe the sample page layout in careful detail please',
];

function fixtureTexts() {
  return FIXTURE_TEXTS.slice();
}

test('promptNeedle preserves the legacy slash-command cleanup and 40/15 character windows', () => {
  const value = '/review   investigate   viewport anchor selection after terminal restore';
  const result = promptNeedle(value);

  assert.equal(result.cleaned, 'investigate viewport anchor selection after terminal restore');
  assert.equal(result.needle, 'investigate viewport anchor selection af');
  assert.equal(result.short, 'investigate vie');
  assert.equal(result.slashToken, '');
});

test('promptNeedle reports slashToken only for a bare slash command', () => {
  assert.deepEqual(promptNeedle('/compact'), {
    cleaned: '',
    needle: '',
    short: '',
    slashToken: '/compact',
  });
  assert.equal(promptNeedle('/compact   ').slashToken, '/compact');
  assert.equal(promptNeedle('/REVIEW').slashToken, '/review');
  assert.equal(promptNeedle('   ').slashToken, '');
  assert.equal(promptNeedle('').slashToken, '');
  assert.equal(promptNeedle('Continue').slashToken, '');
  assert.equal(
    promptNeedle('/review   investigate viewport anchor selection').slashToken,
    '',
  );
});

test('resolvePromptAnchors rejects a gated marker without a preview needle match', () => {
  const anchors = resolvePromptAnchors(
    ['deploy the reviewed change'],
    [{ line: 12, text: '> unrelated assistant blockquote' }],
    { gatedMarkerIdxs: new Set([0]) },
  );

  assert.deepEqual(anchors, []);
});

test('resolvePromptAnchors keeps a gated Claude live echo when its preview matches', () => {
  const anchors = resolvePromptAnchors(
    ['deploy the reviewed change'],
    [{ line: 12, text: '> deploy the reviewed change' }],
    { gatedMarkerIdxs: new Set([0]) },
  );

  assert.deepEqual(anchors, [{ previewIdx: 0, markerIdx: 0, confidence: 'unique' }]);
});

test('resolvePromptAnchors drops an out-of-order assistant quote using the increasing subsequence', () => {
  const anchors = resolvePromptAnchors(
    [
      'first prompt whose real echo has already been trimmed',
      'second prompt still present in the terminal',
    ],
    [
      { line: 40, text: '❯ second prompt still present in the terminal' },
      { line: 55, text: '> first prompt whose real echo has already been trimmed' },
    ],
    { gatedMarkerIdxs: new Set([1]) },
  );

  assert.deepEqual(anchors, [{ previewIdx: 1, markerIdx: 0, confidence: 'unique' }]);
});

test('resolvePromptAnchors never fills a short preview without a claim on both sides', () => {
  const anchors = resolvePromptAnchors(
    ['one', 'two'],
    [
      { line: 4, text: '❯ one' },
      { line: 18, text: '❯ two' },
    ],
  );

  assert.deepEqual(anchors, []);
});

test('resolvePromptAnchors does not position a normal unmatched preview by marker order alone', () => {
  const anchors = resolvePromptAnchors(
    ['review how images are organized and stored'],
    [{ line: 18, text: '› write tests for a different feature' }],
  );

  assert.deepEqual(anchors, []);
});

// ---- Acceptance criteria -------------------------------------

test('short previews are FILL regardless of count; a lone slash prompt is UNIQUE via slashToken', () => {
  // 'ok' x2 must never become a DUP group and claim unrelated rows.
  assert.deepEqual(resolvePromptAnchors(['ok', 'ok'], [{ line: 1, text: '❯ ok' }]), []);
  // A lone bare slash command is a size-1 group -> UNIQUE, claimed through the slashToken clause.
  assert.deepEqual(resolvePromptAnchors(['/review'], [{ line: 5, text: '❯ /review' }]), [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
  ]);
});

test('a FILL preview never poisons the match set, so unique pins still form', () => {
  const anchors = resolvePromptAnchors(
    ['alpha unique long prompt text here', 'ok'],
    [
      { line: 1, text: '❯ alpha unique long prompt text here' },
      { line: 2, text: '❯ ok' },
    ],
  );

  assert.deepEqual(anchors, [{ previewIdx: 0, markerIdx: 0, confidence: 'unique' }]);
});

test('bounded gap fill claims only an exact 1:1 interval between two claims', () => {
  const anchors = resolvePromptAnchors(
    ['alpha unique long prompt text here', 'ok', 'beta unique long prompt text here'],
    [
      { line: 1, text: '❯ alpha unique long prompt text here' },
      { line: 2, text: '❯ ask' },
      { line: 3, text: '❯ beta unique long prompt text here' },
    ],
  );

  assert.deepEqual(anchors, [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 1, markerIdx: 1, confidence: 'fill' },
    { previewIdx: 2, markerIdx: 2, confidence: 'unique' },
  ]);
});

test('a gap whose interval counts differ produces no fill', () => {
  const anchors = resolvePromptAnchors(
    ['alpha unique long prompt text here', 'ok', 'yes', 'beta unique long prompt text here'],
    [
      { line: 1, text: '❯ alpha unique long prompt text here' },
      { line: 2, text: '❯ ask' },
      { line: 3, text: '❯ beta unique long prompt text here' },
    ],
  );

  assert.deepEqual(anchors, [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 3, markerIdx: 2, confidence: 'unique' },
  ]);
});

test('gated markers are excluded from the fill interval', () => {
  const anchors = resolvePromptAnchors(
    ['alpha unique long prompt text here', 'ok', 'beta unique long prompt text here'],
    [
      { line: 1, text: '❯ alpha unique long prompt text here' },
      { line: 2, text: '❯ ask' },
      { line: 3, text: '❯ beta unique long prompt text here' },
    ],
    { gatedMarkerIdxs: [1] },
  );

  assert.deepEqual(anchors, [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 2, markerIdx: 2, confidence: 'unique' },
  ]);
});

test('resolvePromptAnchors never throws on degenerate input', () => {
  assert.deepEqual(resolvePromptAnchors(null, null), []);
  assert.deepEqual(resolvePromptAnchors(undefined, undefined), []);
  assert.deepEqual(resolvePromptAnchors([], []), []);
  assert.deepEqual(resolvePromptAnchors(['x'], null), []);
  assert.deepEqual(resolvePromptAnchors([{ nope: 1 }], [null]), []);
  assert.deepEqual(resolvePromptAnchors(['x'], [{ line: 1 }]), []);
});

test('a single tail "merge to main" echo resolves to the newest duplicate', () => {
  const texts = fixtureTexts();
  const anchors = resolvePromptAnchors(texts, [{ line: 759, text: '❯ merge to main' }]);
  const expected = texts.lastIndexOf('merge to main');

  assert.deepEqual(anchors, [{ previewIdx: expected, markerIdx: 0, confidence: 'aligned' }]);
});

test('nested-prefix: the longer "merge to main and restart memda" row claims its own preview', () => {
  const texts = fixtureTexts();
  const anchors = resolvePromptAnchors(texts, [
    { line: 1, text: '❯ merge to main and restart memda' },
  ]);

  assert.deepEqual(anchors, [
    {
      previewIdx: texts.lastIndexOf('merge to main and restart memda'),
      markerIdx: 0,
      confidence: 'aligned',
    },
  ]);
});

test('nested-prefix: the longer "merge to main. then sync latest from main" row claims its own preview', () => {
  const texts = fixtureTexts();
  const anchors = resolvePromptAnchors(texts, [
    { line: 1, text: '❯ merge to main. then sync latest from main' },
  ]);

  assert.deepEqual(anchors, [
    {
      previewIdx: texts.lastIndexOf('merge to main. then sync latest from main'),
      markerIdx: 0,
      confidence: 'aligned',
    },
  ]);
});

test('containment: a long wrapped prompt claims its own truncated row, not the shorter preview', () => {
  // LONG wraps, so its first buffer row holds only ~98 cleaned chars; its own 120-char
  // window cannot fit, but its 40-char needle does. The short preview "fix the tests" is
  // contained in that row at rank 4. Length must be the primary key.
  const LONG = 'fix the tests ' + 'x'.repeat(150);
  const previews = [LONG, 'fix the tests'];
  const markers = [
    { line: 1, text: '❯ ' + LONG.slice(0, 98) },
    { line: 2, text: '❯ fix the tests' },
  ];

  assert.deepEqual(resolvePromptAnchors(previews, markers), [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 1, markerIdx: 1, confidence: 'unique' },
  ]);
});

test('truncated: wrapped image rows each claim their own preview', () => {
  // A ~100-column terminal truncates each image prompt's row at ~98 cleaned chars, so its
  // 120-char window cannot fit and only the row-prefix clause can tell the twins apart.
  const images = fixtureTexts().filter((text) => text.startsWith('[Image: source:'));
  assert.equal(images.length, 2, 'fixture carries exactly one image pair');

  const anchors = resolvePromptAnchors(images, [
    { line: 1, text: '❯ ' + images[0].slice(0, 98) },
    { line: 2, text: '❯ ' + images[1].slice(0, 98) },
  ]);

  assert.deepEqual(anchors, [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 1, markerIdx: 1, confidence: 'unique' },
  ]);
});

test('DUP pass does not claim a row a UNIQUE preview matches more strongly', () => {
  const anchors = resolvePromptAnchors(
    ['merge to main', 'merge to main and restart memda', 'merge to main'],
    [
      { line: 1, text: '❯ merge to main and restart memda' },
      { line: 2, text: '> merge to main and restart memda' },
    ],
  );

  assert.deepEqual(anchors, [{ previewIdx: 1, markerIdx: 0, confidence: 'unique' }]);
});

test('six ungated non-matching assistant rows produce zero claims', () => {
  const texts = fixtureTexts();
  const markers = [
    { line: 10, text: '> The build finished without warnings' },
    { line: 20, text: '> I updated the migration ladder' },
    { line: 30, text: '> Here is the summary of the run' },
    { line: 40, text: '> Next I will inspect the render path' },
    { line: 50, text: '> The socket reconnected cleanly' },
    { line: 60, text: '> Nothing else changed in this turn' },
  ];

  assert.deepEqual(resolvePromptAnchors(texts, markers), []);
});

test('a bare /compact echo claims the newest /compact preview tail-first', () => {
  const texts = fixtureTexts();
  const anchors = resolvePromptAnchors(texts, [{ line: 200, text: '❯ /compact' }]);
  const expected = texts.lastIndexOf('/compact');

  assert.deepEqual(anchors, [{ previewIdx: expected, markerIdx: 0, confidence: 'aligned' }]);
});

test('two image previews sharing a 40-char prefix claim their own rows', () => {
  const images = fixtureTexts().filter((text) => text.startsWith('[Image: source:'));
  assert.equal(images.length, 2, 'fixture carries exactly one image pair');
  const [first, second] = images;
  assert.ok(
    first.slice(0, 40) === second.slice(0, 40) && first !== second,
    'the pair shares a 40-char prefix but differs later',
  );

  const both = resolvePromptAnchors([first, second], [
    { line: 1, text: '❯ ' + first },
    { line: 2, text: '❯ ' + second },
  ]);
  assert.deepEqual(both, [
    { previewIdx: 0, markerIdx: 0, confidence: 'unique' },
    { previewIdx: 1, markerIdx: 1, confidence: 'unique' },
  ]);

  const onlyFirst = resolvePromptAnchors([first, second], [{ line: 1, text: '❯ ' + first }]);
  assert.deepEqual(onlyFirst, [{ previewIdx: 0, markerIdx: 0, confidence: 'unique' }]);
});

// ---- Seeded property meta-test -------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deterministicShuffle(arr, rand) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return arr;
}

// Prompts built from globally unique words: distinct 8-char prefixes and no mutual
// containment, so a row can only ever match its own preview (the rule stays unambiguous).
function makeUniquePrompt(iter, i) {
  const base = (iter * 1000 + i).toString(36);
  const words = [];
  for (let w = 0; w < 6; w += 1) words.push('ww' + base + 'z' + w + 'qk');
  return words.join(' ');
}

const SHORT_POOL = ['', 'ok', 'yes', 'no', 'go', '/compact', '/review', '.'];

test('property sweep over duplicate-heavy lists and suffix windows (>=200 seeds)', () => {
  const SEED = 0x51ed270b;
  const ITERATIONS = 200;
  const rand = mulberry32(SEED);

  for (let iter = 0; iter < ITERATIONS; iter += 1) {
    const ctx = `seed=${SEED} iter=${iter}`;
    const n = 20 + Math.floor(rand() * 101); // [20, 120]
    const dupFrac = 0.2 + rand() * 0.4; // [0.2, 0.6]
    const shortFrac = rand() * 0.4; // [0, 0.4]

    const shortCount = Math.floor(n * shortFrac);
    const longSlots = n - shortCount;
    const dupCount = Math.floor(longSlots * dupFrac);
    const distinctCount = longSlots - dupCount;

    const distinct = [];
    for (let i = 0; i < distinctCount; i += 1) distinct.push(makeUniquePrompt(iter, i));

    const previews = [];
    for (const text of distinct) previews.push(text);
    for (let i = 0; i < dupCount; i += 1) previews.push(distinct[i % distinct.length]);
    for (let i = 0; i < shortCount; i += 1) {
      previews.push(SHORT_POOL[Math.floor(rand() * SHORT_POOL.length)]);
    }
    deterministicShuffle(previews, rand);

    const k = 1 + Math.floor(rand() * n); // [1, n]
    const start = n - k;

    // Rows for the in-window previews, with optional non-matching assistant rows interleaved.
    const rows = [];
    const markerIdxForPreview = new Map();
    for (let i = start; i < n; i += 1) rows.push({ line: i, text: '❯ ' + previews[i] });
    const extras = Math.floor(rand() * 3);
    for (let i = 0; i < extras; i += 1) {
      const at = Math.floor(rand() * (rows.length + 1));
      rows.splice(at, 0, { line: 900 + i, text: '> assistant note ' + ctx + ' extra ' + i });
    }
    const markers = rows;
    for (let m = 0; m < markers.length; m += 1) {
      const previewIdx = markers[m].line;
      if (previewIdx >= start && previewIdx < n && !markerIdxForPreview.has(previewIdx)) {
        markerIdxForPreview.set(previewIdx, m);
      }
    }

    const anchors = resolvePromptAnchors(previews, markers);

    // Invariant 1: strictly monotone in both coordinates.
    const byPreview = anchors.slice().sort((a, b) => a.previewIdx - b.previewIdx);
    for (let i = 1; i < byPreview.length; i += 1) {
      assert.ok(
        byPreview[i - 1].previewIdx < byPreview[i].previewIdx,
        `${ctx}: previewIdx strictly increasing`,
      );
      assert.ok(
        byPreview[i - 1].markerIdx < byPreview[i].markerIdx,
        `${ctx}: markerIdx increases with previewIdx`,
      );
    }
    const byMarker = anchors.slice().sort((a, b) => a.markerIdx - b.markerIdx);
    for (let i = 1; i < byMarker.length; i += 1) {
      assert.ok(
        byMarker[i - 1].markerIdx < byMarker[i].markerIdx,
        `${ctx}: markerIdx strictly increasing`,
      );
      assert.ok(
        byMarker[i - 1].previewIdx < byMarker[i].previewIdx,
        `${ctx}: previewIdx increases with markerIdx`,
      );
    }

    // Invariant 2: no fill claim without a claim on both sides.
    const claimedPreviewIdxs = new Set(anchors.map((a) => a.previewIdx));
    const claimedMarkerIdxs = new Set(anchors.map((a) => a.markerIdx));
    for (const anchor of anchors) {
      if (anchor.confidence !== 'fill') continue;
      assert.ok(
        [...claimedPreviewIdxs].some((p) => p < anchor.previewIdx),
        `${ctx}: fill has a lower preview neighbour`,
      );
      assert.ok(
        [...claimedPreviewIdxs].some((p) => p > anchor.previewIdx),
        `${ctx}: fill has an upper preview neighbour`,
      );
      assert.ok(
        [...claimedMarkerIdxs].some((m) => m < anchor.markerIdx),
        `${ctx}: fill has a lower marker neighbour`,
      );
      assert.ok(
        [...claimedMarkerIdxs].some((m) => m > anchor.markerIdx),
        `${ctx}: fill has an upper marker neighbour`,
      );
    }

    // Invariant 3: every unique-needle preview in the window claims exactly its own row.
    const counts = new Map();
    for (const text of previews) counts.set(text, (counts.get(text) || 0) + 1);
    for (let p = start; p < n; p += 1) {
      const text = previews[p];
      if (promptNeedle(text).cleaned.length < 4) continue; // FILL preview
      if (counts.get(text) !== 1) continue; // duplicated -> DUP preview
      const expectedMarker = markerIdxForPreview.get(p);
      assert.ok(
        anchors.some((a) => a.previewIdx === p && a.markerIdx === expectedMarker),
        `${ctx}: unique preview ${p} must claim its own row ${expectedMarker}`,
      );
      assert.ok(
        !anchors.some((a) => a.markerIdx === expectedMarker && a.previewIdx !== p),
        `${ctx}: row ${expectedMarker} must not be stolen from preview ${p}`,
      );
    }

    // Invariant 4: with unique needles, no claim precedes the window's true start.
    const longCounts = new Map();
    for (const text of previews) {
      if (promptNeedle(text).cleaned.length < 4) continue;
      longCounts.set(text, (longCounts.get(text) || 0) + 1);
    }
    const hasLongDuplicate = [...longCounts.values()].some((count) => count > 1);
    if (!hasLongDuplicate) {
      for (const anchor of anchors) {
        assert.ok(
          anchor.previewIdx >= start,
          `${ctx}: unique-needle claim ${anchor.previewIdx} precedes window start ${start}`,
        );
      }
    }
  }
});

test('selectGoverningPrompt hides above the first prompt and while its echo is in the top rows', () => {
  const anchors = [
    { previewIdx: 0, line: 10 },
    { previewIdx: 1, line: 30 },
  ];

  assert.equal(selectGoverningPrompt(anchors, 8), null);
  assert.equal(selectGoverningPrompt(anchors, 10), null);
  assert.equal(selectGoverningPrompt(anchors, 29), null);
  assert.equal(selectGoverningPrompt(anchors, 30), null);
});

test('selectGoverningPrompt returns the nearest prompt strictly above the viewport', () => {
  const anchors = [
    { previewIdx: 0, line: 10 },
    { previewIdx: 1, line: 30 },
    { previewIdx: 2, line: 70 },
  ];

  assert.deepEqual(selectGoverningPrompt(anchors, 11), { previewIdx: 0, line: 10 });
  assert.deepEqual(selectGoverningPrompt(anchors, 31), { previewIdx: 1, line: 30 });
  assert.deepEqual(selectGoverningPrompt(anchors, 50), { previewIdx: 1, line: 30 });
  assert.deepEqual(
    selectGoverningPrompt(anchors, 31, { hideIfWithinRows: 0 }),
    { previewIdx: 1, line: 30 },
  );
});
