// @test-inputs: ../lib/population-data-native.js

'use strict';

// The linear `planPages` fix (main-thread freeze): the profile put the cost in `planPages` ->
// the per-page `JSON.stringify` inside `lib/population-data.js`.
// The old planner was O(n^2): for every entry it re-encoded the whole page built so far, twice, so a
// 500-entry page re-stringified ~1 MB ~1000 times. This file pins the rewrite:
//
//   - the page partition (entries per page, bytes, oversized, more, ok/code) is IDENTICAL to a
//     verbatim copy of the OLD algorithm (`oldPlanPages`) across seeded random entry lists and
//     every boundary: maxEntries, maxBytes, a single oversized entry, a > MAX_HTTP_BODY_BYTES
//     refusal, more than maxPages pages, a BigInt entry (JSON.stringify throws), empty list.
//   - the `encode` call count is linear (`pages + 2` at most) — the old count is ~2n.
//   - clock-free: no Date/performance, no sleeps, no timing assertion (test-timing-lint clean).
//
// The module is pure (no IO, no clock); this file is too. Randomness is a local mulberry32, never
// Math.random, so a failure reproduces from its seed alone.

const test = require('node:test');
const assert = require('node:assert/strict');

const native = require('../lib/population-data-native');

const MAX_HTTP = native.MAX_HTTP_BODY_BYTES;

// --- reference copy of the OLD O(n^2) planner (kept verbatim so parity is checked, not assumed) ---

function oldEncodeBytes(encode, entries) {
  try {
    const encoded = encode(entries);
    return typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : null;
  } catch {
    return null;
  }
}

function oldFinishPage(entries, encode) {
  const encoded = encode(entries);
  return Object.freeze({ entries, encoded, bytes: Buffer.byteLength(encoded, 'utf8'), count: entries.length });
}

function oldPlanPages({ entries, encode, maxBytes = native.PAGE_BYTES, maxEntries = native.MAX_PAGE_ENTRIES, maxPages = native.MAX_PAGES } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const pages = [];
  let current = [];
  let oversized = 0;
  let refused = null;
  for (const entry of list) {
    const overEntries = current.length + 1 > maxEntries;
    let overBytes = false;
    if (current.length) {
      const bytes = oldEncodeBytes(encode, [...current, entry]);
      if (bytes === null) return { ok: false, code: 'population_batch_invalid' };
      overBytes = bytes > maxBytes;
    }
    if (current.length && (overEntries || overBytes)) {
      pages.push(oldFinishPage(current, encode));
      current = [];
    }
    current.push(entry);
    const alone = oldEncodeBytes(encode, current);
    if (alone === null) return { ok: false, code: 'population_batch_invalid' };
    if (alone > maxBytes) {
      if (alone > MAX_HTTP) { refused = 'population_batch_too_large'; break; }
      pages.push(oldFinishPage(current, encode));
      oversized += 1;
      current = [];
    }
  }
  if (refused) return { ok: false, code: refused, pages, oversized };
  if (current.length) pages.push(oldFinishPage(current, encode));
  const more = pages.length > maxPages;
  return {
    ok: true,
    pages: pages.slice(0, maxPages),
    more: more || refused !== null,
    oversized,
    encodedBytes: pages.reduce((sum, page) => sum + page.bytes, 0),
  };
}

// --- fixtures -------------------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRINGS = [
  'café', 'naïve', '日本語テキスト', '🙂🚀', 'Ω≈ç√∫', 'plain-ascii', '', '  ', 'tab\tnew\nline',
  'quote"back\\slash', 'x'.repeat(64),
];

/** A production-shaped entry: unicode strings, nested objects/arrays, numbers, null fields. */
function randomEntry(rng, index) {
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const text = pick(STRINGS) + '#' + index;
  return {
    origin: pick(['brain-a', 'brain-b', 'ノード-1']),
    seq: Math.floor(rng() * 100000),
    kind: pick(['memory', 'conversation', 'note']),
    text,
    meta: {
      tags: [pick(STRINGS), Math.floor(rng() * 1000)],
      score: rng() * 2000 - 1000,
      nested: { flag: rng() > 0.5, nil: null, arr: [1, 2, 3] },
    },
    deleted: rng() > 0.7 ? null : false,
    count: Math.floor(rng() * 1e9),
  };
}

/** The own-upload body shape `lib/population-data.js` encodes (`entries` is the LAST field). */
function ownEncode(originInstanceId, assignmentDigest) {
  return (list) => JSON.stringify(native.ownUploadBody({ originInstanceId, entries: list, assignmentDigest }));
}

/** The replica body shape (`entries` sits BEFORE `populationMore`, so the envelope is not a suffix). */
function replicaEncode(sourceInstanceId) {
  return (list) => JSON.stringify(native.replicaBody({ sourceInstanceId, entries: list, populationMore: true }));
}

/** A comparable projection: the page partition + decisions, never the page object identity. */
function normalize(result) {
  const pages = (result.pages || []).map((page) => ({ bytes: page.bytes, count: page.count, entries: page.entries }));
  if (!result.ok) {
    return { ok: false, code: result.code, oversized: result.oversized, pages };
  }
  return {
    ok: true,
    more: result.more,
    oversized: result.oversized,
    encodedBytes: result.encodedBytes,
    pages,
  };
}

function assertParity(args, label) {
  const expected = normalize(oldPlanPages(args));
  const actual = normalize(native.planPages(args));
  assert.deepEqual(actual, expected, label);
  return actual;
}

// --- parity with the old algorithm -------------------------------------------------------

test('matches the old planner across seeded random lists (own + replica shapes)', () => {
  let checked = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = mulberry32(seed);
    const count = Math.floor(rng() * 60);
    const entries = [];
    for (let i = 0; i < count; i += 1) entries.push(randomEntry(rng, i));
    const maxBytes = [200, 800, 2000, 20000][seed % 4];
    const maxEntries = [1, 3, 500][seed % 3];
    const maxPages = [1, 3, 20][seed % 3];
    const encode = seed % 2 ? ownEncode('brain-x', 'digest-' + seed) : replicaEncode('primary-1');
    assertParity({ entries, encode, maxBytes, maxEntries, maxPages }, `seed=${seed}`);
    checked += 1;
  }
  assert.equal(checked, 200);
});

test('maxEntries boundary — pages of at most maxEntries, byte budget never hit', () => {
  const rng = mulberry32(7);
  const entries = [];
  for (let i = 0; i < 11; i += 1) entries.push(randomEntry(rng, i));
  const encode = ownEncode('brain-x', 'd');
  const out = assertParity({ entries, encode, maxBytes: native.PAGE_BYTES, maxEntries: 3, maxPages: 20 }, 'maxEntries=3');
  assert.equal(out.ok, true);
  assert.deepEqual(out.pages.map((p) => p.count), [3, 3, 3, 2]);
  assert.equal(out.encodedBytes > 0, true);
});

test('maxBytes boundary — a page fills to the byte budget before maxEntries', () => {
  const encode = ownEncode('brain-x', 'd');
  const entries = Array.from({ length: 6 }, (_, i) => ({ seq: i, text: 'x'.repeat(300) }));
  const out = assertParity({ entries, encode, maxBytes: 1200, maxEntries: 500, maxPages: 20 }, 'maxBytes=1200');
  assert.equal(out.ok, true);
  // Every finished page is within budget; each entry alone is small, so pages hold several entries.
  for (const page of out.pages) assert.equal(page.bytes <= 1200, true, `page bytes ${page.bytes}`);
  assert.equal(out.pages.length > 1, true);
});

test('one oversized entry (> maxBytes, < MAX_HTTP_BODY_BYTES) is admitted ALONE', () => {
  const encode = replicaEncode('primary-1');
  const big = { origin: 'brain-a', seq: 1, blob: 'y'.repeat(4000) };
  const entries = [{ origin: 'brain-a', seq: 0, blob: 'small' }, big, { origin: 'brain-a', seq: 2, blob: 'small' }];
  const out = assertParity({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }, 'oversized');
  assert.equal(out.ok, true);
  assert.equal(out.oversized, 1);
  // The oversized entry runs alone in the middle page.
  const alone = out.pages.find((p) => p.count === 1 && p.entries[0] === big);
  assert.ok(alone, 'the oversized entry got its own page');
  assert.equal(alone.bytes > 2000 && alone.bytes <= MAX_HTTP, true);
});

test('an entry above MAX_HTTP_BODY_BYTES is refused population_batch_too_large', () => {
  const encode = ownEncode('brain-x', 'd');
  const huge = { origin: 'brain-a', seq: 1, blob: 'z'.repeat(MAX_HTTP + 1024) };
  const entries = [{ origin: 'brain-a', seq: 0, text: 'ok' }, huge];
  const out = assertParity({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }, 'too large');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'population_batch_too_large');
});

test('more than maxPages pages → pages truncated, more=true', () => {
  const encode = ownEncode('brain-x', 'd');
  // Six entries that each blow the byte budget alone → six pages, capped to 2.
  const entries = Array.from({ length: 6 }, (_, i) => ({ seq: i, blob: 'q'.repeat(4000) }));
  const out = assertParity({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 2 }, 'maxPages=2');
  assert.equal(out.ok, true);
  assert.equal(out.more, true);
  assert.equal(out.pages.length, 2);
  assert.equal(out.oversized, 6);
});

test('a BigInt entry (JSON.stringify throws) → population_batch_invalid', () => {
  const encode = ownEncode('brain-x', 'd');
  const entries = [{ seq: 1, ok: true }, { seq: 2, bad: 10n }, { seq: 3, ok: true }];
  const out = assertParity({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }, 'bigint');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'population_batch_invalid');
});

test('empty list → ok, no pages, and encode is never called', () => {
  let calls = 0;
  const encode = (list) => { calls += 1; return JSON.stringify(native.ownUploadBody({ originInstanceId: 'b', entries: list, assignmentDigest: 'd' })); };
  const out = native.planPages({ entries: [], encode, maxBytes: 2000, maxEntries: 3, maxPages: 2 });
  assert.deepEqual(out, { ok: true, pages: [], more: false, oversized: 0, encodedBytes: 0 });
  assert.equal(calls, 0);
  // And parity with the old planner on the same input.
  assertParity({ entries: [], encode, maxBytes: 2000, maxEntries: 3, maxPages: 2 }, 'empty');
});

// --- linear encode-call count --------------------------------------------------------------

test('encode is called at most pages + 2 times (was ~2 per entry)', () => {
  const rng = mulberry32(99);
  const entries = [];
  const base = ownEncode('brain-x', 'digest');
  for (let i = 0; i < 500; i += 1) entries.push(randomEntry(rng, i));

  let oldCalls = 0;
  const oldEncode = (list) => { oldCalls += 1; return base(list); };
  const oldOut = oldPlanPages({ entries, encode: oldEncode, maxBytes: native.PAGE_BYTES, maxEntries: 500, maxPages: 20 });

  let newCalls = 0;
  const newEncode = (list) => { newCalls += 1; return base(list); };
  const newOut = native.planPages({ entries, encode: newEncode, maxBytes: native.PAGE_BYTES, maxEntries: 500, maxPages: 20 });

  assert.equal(newOut.pages.length, 1);
  assert.equal(newCalls <= newOut.pages.length + 2, true, `new calls ${newCalls}`);
  assert.equal(newCalls <= 10, true, `one page should need <= 10 encode calls, got ${newCalls}`);
  // The old planner is the O(n^2) one this fix removes: ~2 calls per entry, ~1000 for 500 entries.
  assert.equal(oldCalls > 2 * 500 * 0.9, true, `old calls ${oldCalls}`);
  // Both planners agree on the page content, only the cost differs.
  assert.deepEqual(normalize(newOut), normalize(oldOut));
});

test('the linear bound holds across many page/entry shapes', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const rng = mulberry32(1000 + seed);
    const count = 1 + Math.floor(rng() * 40);
    const entries = [];
    for (let i = 0; i < count; i += 1) entries.push({ seq: i, text: 'x'.repeat(Math.floor(rng() * 120)) });
    const maxEntries = 1 + Math.floor(rng() * 6);
    const maxBytes = 300 + Math.floor(rng() * 1500);
    const encode = replicaEncode('primary-1');
    let calls = 0;
    const counting = (list) => { calls += 1; return encode(list); };
    // maxPages high enough that the returned `pages` is the FULL set (no slice), so the bound is on
    // the pages actually built: envelope once + once per finished page.
    const out = native.planPages({ entries, encode: counting, maxBytes, maxEntries, maxPages: 100 });
    assert.equal(calls <= out.pages.length + 2, true, `seed=${seed} calls=${calls} pages=${out.pages.length}`);
  }
});

test('unlisted shapes — non-array entries, primitives, maxEntries=0, maxBytes=0', () => {
  const encode = ownEncode('brain-x', 'd');
  // A non-array `entries` behaves as the empty list (never an exception).
  assert.deepEqual(normalize(native.planPages({ entries: null, encode, maxBytes: 2000, maxEntries: 3, maxPages: 2 })),
    { ok: true, more: false, oversized: 0, encodedBytes: 0, pages: [] });
  assertParity({ entries: undefined, encode, maxBytes: 2000, maxEntries: 3, maxPages: 2 }, 'entries undefined');
  // Primitive entries serialize identically standalone and inside an array (parity holds).
  assertParity({ entries: ['a', 'b', 1, 2.5, true, false, null], encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }, 'primitives');
  // maxEntries=0 → every entry flushes the preceding page, so each entry ends up its own page.
  const size0 = assertParity({ entries: [{ seq: 1 }, { seq: 2 }, { seq: 3 }], encode, maxBytes: 2000, maxEntries: 0, maxPages: 20 }, 'maxEntries=0');
  assert.deepEqual(size0.pages.map((p) => p.count), [1, 1, 1]);
  // maxBytes=0 → every entry alone exceeds the budget (but fits HTTP) → all admitted alone.
  const bytes0 = assertParity({ entries: [{ seq: 1 }, { seq: 2 }], encode, maxBytes: 0, maxEntries: 500, maxPages: 20 }, 'maxBytes=0');
  assert.equal(bytes0.oversized, 2);
  assert.deepEqual(bytes0.pages.map((p) => p.count), [1, 1]);
});

// --- failure paths of the helpers the rewrite added ----------------------------------------------

test('helper failure path: an encode that THROWS (even on []) → population_batch_invalid', () => {
  const throwing = () => { throw new Error('boom'); };
  assert.deepEqual(native.planPages({ entries: [{ seq: 1 }], encode: throwing, maxBytes: 2000, maxEntries: 500, maxPages: 20 }),
    { ok: false, code: 'population_batch_invalid' });
  // Empty list never calls encode, so a throwing encoder is still fine there.
  assert.equal(native.planPages({ entries: [], encode: throwing }).ok, true);
});

test('helper failure path: an encode returning a NON-STRING → population_batch_invalid', () => {
  assert.deepEqual(native.planPages({ entries: [{ seq: 1 }], encode: () => Buffer.from('x'), maxBytes: 2000, maxEntries: 500, maxPages: 20 }),
    { ok: false, code: 'population_batch_invalid' });
});

test('helper failure path: a non-string-serializable entry (function) → population_batch_invalid', () => {
  const encode = replicaEncode('primary-1');
  const out = native.planPages({ entries: [() => {}], encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'population_batch_invalid');
});

// --- documented divergence ----------------------------------------------------------------------

test('known divergence: a top-level undefined entry is refused now (old admitted it as null)', () => {
  const encode = replicaEncode('primary-1');
  // Inside a JSON array `JSON.stringify(undefined)` becomes `null`, so the old planner accepted this
  // and counted 4 bytes. The rewrite serializes each entry ONCE, so a non-string result is refused —
  // production entries are always plain objects (inspectOwnOriginPage / local changes), so this is
  // unreachable in the live paths. Pinned here so the difference is explicit, not discovered later.
  const entries = [undefined];
  assert.equal(oldPlanPages({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }).ok, true);
  const out = native.planPages({ entries, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'population_batch_invalid');
  // The same class: an object whose `toJSON` yields undefined is `null` inside the array (old) but a
  // non-string standalone (new). Production entries never carry a `toJSON` returning undefined.
  const viaToJSON = [{ seq: 1, toJSON() { return undefined; } }];
  assert.equal(oldPlanPages({ entries: viaToJSON, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }).ok, true);
  assert.equal(native.planPages({ entries: viaToJSON, encode, maxBytes: 2000, maxEntries: 500, maxPages: 20 }).code, 'population_batch_invalid');
});
