'use strict';

// The learned voice band: the anchor bar is learned from the owner's own sent rows, never a fixed cap.
//
// The defect it removes: the band was `bandFrom(exemplars)` -- the 3-5 rows SERVED for one request --
// and the anchor bar was a constant (`fact_budget.max_anchors` 6/8), so an unusually long row was
// flagged as over the bar even though the corpus itself carries longer rows. The band is now learned
// from the owner's own sent rows.
//
// Integration tier: every test opens a real temp brain (tests/helpers/temp-brain-db `cloneDb`) and
// inserts synthetic owner rows through the real `memories` table. All text is invented placeholder
// prose: no real names, addresses, numbers or messages appear here.

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { computeVoiceMetrics, bandFrom, bandFromPercentiles } = require('../lib/writing-metrics');
const { countAnchors, checkDraft } = require('../lib/writing-check');
const packModule = require('../memory/writing-pack');
const ownerBandModule = require('../memory/voice-band');

const LEARNED_FLAG = 'MEMDA_VOICE_LEARNED_BAND';
// The corpus word rule, an independent restatement of memory/voice-band.js:42 (`\p{M}` keeps a
// combining mark inside its word, and the text is NFKC-normalised so composed/decomposed agree).
const WORD_RE = /[\p{L}][\p{L}\p{N}\p{M}'’-]*/gu;
const FILLER = Object.freeze(['the', 'team', 'keeps', 'the', 'plan', 'moving', 'forward', 'each', 'week']);

// The fold the comment above promises: mirrors memory/voice-band.js's own `normaliseForMatch` —
// String-coerce, then NFKC only when a non-ASCII character is present. Case is kept (the module's
// `countAnchors` looks for capitalised words).
const NON_ASCII_RE = /[^\x00-\x7f]/;
const normaliseForMatch = (text) => {
  const s = text === null || text === undefined ? '' : String(text);
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
};

const wordsOf = (text) => normaliseForMatch(text).match(WORD_RE) || [];
const round2 = (value) => Math.round(value * 100) / 100;
/** The corpus density rule, restated here so this file does not read it off the module under test. */
const densityOf = (text) => round2((100 * countAnchors(text)) / wordsOf(text).length);

/**
 * A synthetic owner row with EXACTLY `anchors` anchored sentences and `words` words, so its density is
 * exactly `100 * anchors / words`: each numbered sentence carries a digit (one anchor), and the
 * lowercase filler that pads the row to `words` carries neither a digit nor a capitalised word.
 */
function corpusRow(marker, anchors, words) {
  const parts = [];
  for (let i = 0; i < anchors; i += 1) parts.push(`Item ${marker}${i} covers the rollout for the team.`);
  while (wordsOf(parts.join(' ')).length < words) parts.push(FILLER[parts.length % FILLER.length]);
  const text = `${parts.join(' ')}.`;
  if (wordsOf(text).length !== words || countAnchors(text) !== anchors) {
    throw new Error(`corpusRow(${marker}) is not exact: ${wordsOf(text).length}/${words} words, ${countAnchors(text)}/${anchors} anchors`);
  }
  return text;
}

describe('learned band from the owner corpus', () => {
  let dir = null;
  let db = null;

  const insertOwnerRow = (row) => db.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, NULL, ?, 'outbound', ?, NULL, ?, ?)`,
  ).run(
    row.id, row.source ?? 'email', `${row.id}-src`, row.memory_type ?? 'email_sent', row.content,
    row.timestamp, Date.parse(row.timestamp) || null,
  );

  /** `count` owner email rows, newest first by timestamp, one per entry of `texts`. */
  function seedCorpus(texts) {
    texts.forEach((content, i) => {
      const when = new Date(Date.parse('2026-11-10T12:00:00.000Z') - i * 3600_000).toISOString();
      insertOwnerRow({ id: `corpus-${i}`, content, timestamp: when });
    });
    return texts.length;
  }

  /** What the fixture's own rows measure -- recomputed here, never read back off the pack. */
  const corpusMetrics = (texts) => texts.map((text) => {
    const measured = computeVoiceMetrics(text);
    return { ...measured, anchors_per_100w: densityOf(text) };
  });

  const buildPack = (extra = {}) => packModule.buildVoicePack({
    genre: 'other', surface: 'email', venue: 'private', buildIndex: false, ...extra,
  });

  const exemplarBandOf = (pack) => bandFrom(pack.exemplars.map((exemplar) => computeVoiceMetrics(exemplar.text)));

  function withLearnedBandFlag(value, fn) {
    const saved = process.env[LEARNED_FLAG];
    if (value === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = saved;
    }
  }

  async function withLearnedBandFlagAsync(value, fn) {
    const saved = process.env[LEARNED_FLAG];
    if (value === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = saved;
    }
  }

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-voice-band-'));
  });

  after(() => {
    try { brain.closeDb(true); } catch { /* expected: a fixture handle that was already released */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The band is cached per (family, register) for an hour, so one test's corpus must never answer for
  // the next test's brain.
  beforeEach(() => ownerBandModule._resetOwnerBandCacheForTests());

  test('percentiles: p10/p90 are the nearest ranks at floor(p * (n - 1)), and an empty list is null', () => {
    const list = Array.from({ length: 10 }, (_, i) => ({
      warm_per_100w: i,
      colons_per_100w: i * 2,
      words_per_sentence: 10 + i,
      anchors_per_100w: i + 1,
      quotes: i,
      em_dashes: i * 3,
    }));

    const band = bandFromPercentiles(list);
    // n = 10 -> index floor(0.1 * 9) = 0 and floor(0.9 * 9) = 8.
    assert.deepEqual(band.warm_per_100w, [0, 8]);
    assert.deepEqual(band.colons_per_100w, [0, 16]);
    assert.deepEqual(band.words_per_sentence, [10, 18]);
    assert.deepEqual(band.anchors_per_100w, [1, 9]);
    assert.equal(band.quotes_max, 8, 'quotes_max is the p90 of quotes');
    assert.equal(band.em_dashes_max, 24, 'em_dashes_max is the p90 of em_dashes');
    assert.equal(band.source, 'owner_corpus');
    assert.equal(band.rows, 10);
    assert.equal(bandFromPercentiles([]), null, 'no corpus rows -> no learned band');
    assert.equal(bandFromPercentiles(null), null);
    assert.equal(ownerBandModule.ownerBand(null, { surface: 'email' }), null, 'no brain handle -> no band');
    assert.equal(ownerBandModule.ownerBand({ prepare: () => { throw new Error('no'); } }, { surface: 'chat' }), null,
      'a surface with no channel family has no corpus to read');
  });

  test('a combining mark stays inside its word (decomposed spelling tokenises as one)', () => {
    // U+0301 COMBINING ACUTE ACCENT on the final 'e' of "cafe": the old rule cut the word at the mark.
    const decomposed = 'café';
    const composed = 'café';
    assert.equal(composed, decomposed.normalize('NFKC'), 'precondition: NFKC folds the decomposed form');

    // The file's own restatement of the corpus rule (used by wordsOf/densityOf/corpusRow).
    assert.equal(wordsOf(decomposed).length, 1, 'a trailing combining mark does not end the word');
    assert.equal(wordsOf(composed).length, 1);

    // A mark BETWEEN two letters (Devanagari नमस्ते) is where the old rule split one word into two.
    const devanagari = 'नमस्ते';
    assert.equal(wordsOf(devanagari).length, 1, 'an intra-word mark does not fragment the word');

    // lib/writing-metrics.js (the module voice-band.js measures every corpus row with) agrees.
    assert.equal(computeVoiceMetrics(devanagari).words, 1);
    assert.equal(computeVoiceMetrics(decomposed).words, computeVoiceMetrics(composed).words);
  });

  test('the four tokenisers and packages/shared/owner-sinks.js agree on a mark-bearing sample', () => {
    // Latin (composed) + Devanagari (mark-bearing) words; no Han/kana/Thai, so shared's bigram path
    // is not involved and every reader counts whole words.
    const sample = 'नमस्ते café reopens Monday';
    const composed = 'café reopens Monday';
    const decomposed = 'café reopens Monday';
    const expected = 4; // नमस्ते, café, reopens, Monday

    // lib/writing-metrics.js
    assert.equal(computeVoiceMetrics(sample).words, expected, 'writing-metrics');
    // lib/writing-check.js (its metrics ride along with the check)
    assert.equal(checkDraft(sample).metrics.words, expected, 'writing-check');
    // memory/voice-band.js's word rule, restated at the top of this file
    assert.equal(wordsOf(sample).length, expected, 'voice-band');
    // lib/ai-shingle-index.js
    const aiShingleIndex = require('../lib/ai-shingle-index');
    assert.equal(aiShingleIndex.tokenize(sample).length, expected, 'ai-shingle-index');
    // packages/shared/owner-sinks.js#tokenize -- the rule the fix settled, which the four modules must agree with
    const ownerSinks = require('@memda/shared/owner-sinks');
    assert.equal(ownerSinks.tokenize(sample).length, expected, 'owner-sinks');
    // ...and the composed and decomposed spellings tokenise identically everywhere.
    assert.equal(computeVoiceMetrics(decomposed).words, computeVoiceMetrics(composed).words);
    assert.equal(aiShingleIndex.tokenize(decomposed).length, aiShingleIndex.tokenize(composed).length);
  });

  test('80 owner rows -> the pack band is the corpus p10/p90, not the served exemplars', () => {
    db = cloneDb(dir, { name: 'corpus-80.db', brainModule: brain });
    const texts = Array.from({ length: 80 }, (_, i) => {
      // A real spread: 1..5 anchored sentences, 45..70 words, and a warm register on every third row.
      const base = corpusRow(`v${i}`, 1 + (i % 5), 45 + (i % 6) * 5);
      return i % 3 === 0 ? `${base} Thank you and grateful for the help.` : base;
    });
    seedCorpus(texts);

    const pack = buildPack();
    const expected = bandFromPercentiles(corpusMetrics(texts));
    assert.equal(pack.band.source, 'owner_corpus', 'the band says where it came from');
    assert.equal(pack.band.rows, 80, 'every qualified row of the corpus is counted');
    assert.deepEqual(pack.band, expected, 'the band is the p10/p90 of the owner corpus');

    // Non-vacuity: this is a real distribution, and it is NOT the band of the rows served for this
    // request (the defect this guard measured).
    assert.ok(pack.band.warm_per_100w[0] < pack.band.warm_per_100w[1], 'warm is a spread, not a point');
    assert.ok(pack.band.anchors_per_100w[0] < pack.band.anchors_per_100w[1], 'density is a spread');
    assert.notDeepEqual(pack.band, exemplarBandOf(pack), 'the band is not the served exemplars band');
    assert.notDeepEqual(
      pack.band,
      bandFrom(corpusMetrics(texts).slice(0, 5)),
      'the band is not the widened newest-five band either',
    );
  });

  test('30 owner rows is not a corpus -- the pack falls back to the exemplar band', () => {
    db = cloneDb(dir, { name: 'corpus-30.db', brainModule: brain });
    seedCorpus(Array.from({ length: 30 }, (_, i) => corpusRow(`s${i}`, 1 + (i % 3), 30 + (i % 4) * 5)));

    const pack = buildPack();
    assert.equal(pack.band.source, undefined, 'a thin corpus invents no band');
    assert.equal(Object.prototype.hasOwnProperty.call(pack.band, 'anchors_per_100w'), false);
    assert.deepEqual(pack.band, exemplarBandOf(pack), 'today\'s exemplar band stands');
    assert.equal(ownerBandModule.ownerBand(db, { surface: 'email', noCache: true }), null);
  });

  test('19 anchors in 400 words is inside a corpus band of p90 10 and over a band of p90 2', async () => {
    const draft = corpusRow('d', 19, 400);
    assert.equal(wordsOf(draft).length, 400, 'precondition: the draft is 400 words');
    assert.equal(countAnchors(draft), 19, 'precondition: the draft carries 19 anchors');

    // The pure rule first (no brain at all): density vs the band's own ceiling.
    const inside = checkDraft(draft, { band: { anchors_per_100w: [4, 10] } });
    assert.deepEqual(inside.violations.filter((v) => v.code === 'over_fact_budget'), []);
    const over = checkDraft(draft, { band: { anchors_per_100w: [1, 2] } });
    const violation = over.violations.find((v) => v.code === 'over_fact_budget');
    assert.ok(violation, 'a density above the owner band is a violation');
    assert.equal(violation.detail, '4.75 anchors per 100 words is above the owner band (1–2)');
    assert.equal(over.ok, false);

    // The flat cap still fires for a caller that declares one (the constant-cap path / flag off).
    const flat = checkDraft(draft, { maxAnchors: 6 });
    assert.equal(flat.violations.filter((v) => v.code === 'over_fact_budget').length, 1);

    // Then the real path: the band comes off the fixture corpus.
    const denseRows = Array.from({ length: 80 }, (_, i) => corpusRow(`a${i}`, 4, 40));
    db = cloneDb(dir, { name: 'density-dense.db', brainModule: brain });
    seedCorpus(denseRows);
    assert.deepEqual(
      [...new Set(corpusMetrics(denseRows).map((metrics) => metrics.anchors_per_100w))],
      [10],
      'precondition: every corpus row carries exactly 10 anchors per 100 words',
    );
    const densePack = buildPack();
    assert.deepEqual(densePack.band.anchors_per_100w, [10, 10]);
    assert.deepEqual(
      Object.keys(densePack.fact_budget),
      ['venue', 'forbid'],
      'the learned path declares no constant cap',
    );
    const denseCheck = await packModule.runWritingCheck({
      draft, genre: 'other', surface: 'email', venue: 'private',
    });
    assert.deepEqual(
      denseCheck.violations.filter((v) => v.code === 'over_fact_budget'), [],
      '4.75 per 100 words is inside the owner band of 10',
    );

    ownerBandModule._resetOwnerBandCacheForTests();
    db = cloneDb(dir, { name: 'density-sparse.db', brainModule: brain });
    seedCorpus(Array.from({ length: 80 }, (_, i) => corpusRow(`b${i}`, 1, 50)));
    const sparsePack = buildPack();
    assert.deepEqual(sparsePack.band.anchors_per_100w, [2, 2], 'precondition: the sparse corpus sits at 2');
    const sparseCheck = await packModule.runWritingCheck({
      draft, genre: 'other', surface: 'email', venue: 'private',
    });
    const sparseViolation = sparseCheck.violations.find((v) => v.code === 'over_fact_budget');
    assert.ok(sparseViolation, 'the same draft is over a corpus band of 2');
    assert.equal(sparseViolation.detail, '4.75 anchors per 100 words is above the owner band (2–2)');
  });

  test('the forbid lists are unchanged, and the flag off restores the constant cap', () => {
    db = cloneDb(dir, { name: 'forbid.db', brainModule: brain });
    seedCorpus(Array.from({ length: 60 }, (_, i) => corpusRow(`f${i}`, 2, 40)));

    const isPublic = buildPack({ venue: 'public' });
    assert.deepEqual(isPublic.fact_budget.forbid, packModule.FORBID_FACTS, 'a public venue keeps every entry');
    assert.ok(isPublic.fact_budget.forbid.includes('compensation, calibration or health topics'));

    const isPrivate = buildPack({ venue: 'private' });
    assert.equal(isPrivate.fact_budget.forbid.length, packModule.FORBID_FACTS.length, 'exactly one entry differs');
    assert.equal(isPrivate.fact_budget.forbid.some((entry) => entry.includes('calibration')), false);
    assert.ok(isPrivate.fact_budget.forbid.includes('compensation numbers or health topics'));

    // Flag off: the pack is the constant-cap object -- the venue cap is back and the band is the exemplars'.
    const off = withLearnedBandFlag('0', () => buildPack({ venue: 'public' }));
    assert.deepEqual(Object.keys(off.fact_budget), ['max_anchors', 'venue', 'forbid']);
    assert.equal(off.fact_budget.max_anchors, 6, 'the public venue keeps its old cap');
    assert.equal(off.band.source, undefined, 'the flag off never reads the corpus');
    assert.deepEqual(off.band, exemplarBandOf(off), 'the flag off keeps today\'s band line');
    assert.deepEqual(off.fact_budget.forbid, packModule.FORBID_FACTS);

    // ... and the check measures against that cap again (the constant-cap verdict).
    return withLearnedBandFlagAsync('0', async () => {
      const checked = await packModule.runWritingCheck({
        draft: corpusRow('g', 19, 400), genre: 'other', surface: 'email', venue: 'public',
      });
      const flat = checked.violations.find((v) => v.code === 'over_fact_budget');
      assert.ok(flat, 'flag off: the constant cap reports the same draft');
      assert.equal(flat.detail, '19 anchors is over the venue budget of 6');
    });
  });
});

// The quoted-span lookup used to run `content LIKE '%…%'` — a leading-wildcard scan of `memories` — once
// per quoted span of >=4 words, on the daemon main thread. The flag on first asks FTS5 for candidates,
// then runs the SAME exact LIKE on them. This block proves the answer is unchanged for every span (flag
// on == flag off == a raw LIKE), on a fixed generic fixture built here, and bounds the fixed path's p50.
const QUOTE_FTS_FLAG = 'MEMDA_WRITING_QUOTE_FTS';

// Spans that DO appear verbatim in the fixture rows below.
const HIT_SPANS = [
  'the rollout plan covers',
  'covers every district this cycle',
  'review the attached summary',
  'before the next standing meeting',
  'the northern region and the southern',
  'northern region and the southern region',
];
// Spans that appear in NO row.
const MISS_SPANS = [
  'garden club roster update',
  'please escalate this immediately',
  'the budget spreadsheet is ready',
  'shipping schedule for next week',
  'annual compliance review',
  'we appreciate your patience',
];
// Punctuation / case / short-token / operator / spacing edge cases: these keep the exact LIKE, so they
// must agree with it exactly.
const EDGE_SPANS = [
  'a b c d',
  'x y z w',
  'AND OR NOT NEAR',
  'alpha AND beta gamma',
  'hyphen-joined phrase here now',
  "apostrophe don't break here",
  'Café réopens Monday morning',
  'mixed CASE phrase here',
  'period. here. now. then.',
  'comma, here, now, then,',
  'spaced    out    phrase    here',
  'the rollout PLAN covers',
];
// Words that match the fixture only as a prefix/suffix of a longer source token ("covers" -> "overs",
// "cycle" -> "cycl"): a whole-span FTS phrase cannot see these, so the lookup must still answer them with
// the exact LIKE. These are the soundness proof for the interior-words-only rule (see ftsPhraseFor).
const PARTIAL_SPANS = [
  'overs every district this',
  'every district this cycl',
  'overs every district these',
];
const SPAN_POOL = [...HIT_SPANS, ...MISS_SPANS, ...EDGE_SPANS, ...PARTIAL_SPANS];
// Exactly 50 spans, all >=4 words (so `checkDraft`'s own quote extractor sees every one), cycling the
// pool and suffixing beyond it so the union mixes hits, misses and edge shapes.
const SPANS = Array.from({ length: 50 }, (_, i) => {
  const base = SPAN_POOL[i % SPAN_POOL.length];
  return i < SPAN_POOL.length ? base : `${base} ${['now', 'then', 'here', 'again'][i % 4]}`;
});

describe('quoted-span lookup -- FTS candidate then exact verify', () => {
  let dir = null;
  let db = null;
  const TS = '2026-11-01T09:00:00.000Z';
  const TS_MS = Date.parse(TS);

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-quote-fts-'));
    db = cloneDb(dir, { name: 'quote-fts.db', brainModule: brain });
    // The migrated production brain carries this external-content FTS index (scripts/db-optimize/migrate.js
    // `_migrateFts`); the test snapshot predates the migration, so build the identical shape here. The AFTER
    // INSERT trigger keeps it in step with every row inserted below.
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5("
        + "content, source, participants, source_channel, content='memories', content_rowid='rowid',"
        + " tokenize='porter unicode61')",
    );
    db.exec(
      'CREATE TRIGGER IF NOT EXISTS memories_fts_insert AFTER INSERT ON memories BEGIN'
        + ' INSERT INTO memories_fts(rowid, content, source, participants, source_channel)'
        + " VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));"
        + ' END',
    );
    const insert = db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, 'email', ?, NULL, 'email_received', 'inbound', ?, NULL, ?, ?)`,
    );
    // A few thousand generic received rows: every row carries HIT_SPANS[0], every 10th also
    // HIT_SPANS[2..3], every 25th also HIT_SPANS[4]. No real names, addresses or messages.
    for (let i = 0; i < 3000; i += 1) {
      const content = [
        `Generic status note ${i}.`,
        'the rollout plan covers every district this cycle.',
        i % 10 === 0 ? 'review the attached summary before the next standing meeting.' : '',
        i % 25 === 0 ? 'the northern region and the southern region both report in.' : '',
        `Cycle ${i} closes at the end of the month.`,
      ].filter(Boolean).join(' ');
      insert.run(`row-${i}`, `row-${i}-src`, content, TS, TS_MS);
    }
    // The FTS index is populated by the memories AFTER INSERT trigger the migrated schema carries.
    assert.ok(Number(db.prepare('SELECT count(*) AS n FROM memories_fts').get().n) >= 3000,
      'precondition: the FTS index covers the fixture rows');
  });

  after(() => {
    try { brain.closeDb(true); } catch { /* expected: a fixture handle that was already released */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const escapeLike = (value) => String(value).replace(/[\\%_]/g, (char) => `\\${char}`);
  /** The raw leading-wildcard LIKE the flag replaces, read straight off the fixture. */
  const rawLike = (span) => Boolean(db.prepare(
    "SELECT 1 AS hit FROM memories WHERE memory_type IN ('message_received','email_received')"
      + " AND content LIKE ? ESCAPE '\\' LIMIT 1",
  ).get(`%${escapeLike(span)}%`));

  /** One fresh lookup per flag value; the FTS path resolves the flag on its first call, so the env must
   *  stay set across every span of a pass. */
  const lookupAll = (flagValue) => {
    const saved = process.env[QUOTE_FTS_FLAG];
    if (flagValue === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = flagValue;
    try {
      const lookup = packModule.makePrivateQuoteLookup();
      assert.equal(typeof lookup, 'function', 'a fixture brain yields a real lookup');
      return SPANS.map((span) => lookup(span));
    } finally {
      if (saved === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = saved;
    }
  };

  test('every span answers identically with the flag on, the flag off, and a raw LIKE', () => {
    const on = lookupAll(undefined);
    const off = lookupAll('0');
    const truth = SPANS.map(rawLike);
    assert.deepEqual(on, off, 'flag on and flag off disagree on at least one span');
    assert.deepEqual(on, truth, 'the FTS-candidate path disagrees with a raw LIKE on at least one span');
    // Non-vacuity: the fixture exercises both answers, and the pool really does mix shapes.
    assert.ok(on.filter(Boolean).length >= 5, 'the fixture yields several hits');
    assert.ok(on.filter((hit) => !hit).length >= 5, 'the fixture yields several misses');
    assert.ok(SPANS.some((span) => /[^A-Za-z0-9 ]/.test(span)), 'the fixture includes non-word-character spans');
    assert.ok(SPANS.some((span) => span.split(' ').some((token) => token.length < 3)), 'the fixture includes short-token spans');
  });

  test('a span that matches only as a prefix/suffix of a longer source word keeps the LIKE answer', () => {
    const saved = process.env[QUOTE_FTS_FLAG];
    delete process.env[QUOTE_FTS_FLAG];
    try {
      const lookup = packModule.makePrivateQuoteLookup();
      assert.ok(PARTIAL_SPANS.some(rawLike), 'the fixture must contain a partial-word LIKE hit for this proof to bite');
      for (const span of PARTIAL_SPANS) {
        assert.equal(lookup(span), rawLike(span), `partial-word span diverged from the raw LIKE: "${span}"`);
      }
    } finally {
      if (saved === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = saved;
    }
  });

  test('a 50-span draft reports the same private-quote findings with the flag on and off', () => {
    const draft = SPANS.map((span) => `"${span}"`).join(' ');
    const findings = (flagValue) => {
      const saved = process.env[QUOTE_FTS_FLAG];
      if (flagValue === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = flagValue;
      try {
        return checkDraft(draft, { privateQuoteLookup: packModule.makePrivateQuoteLookup() })
          .violations.filter((violation) => violation.code === 'quote_from_private_source' && violation.span)
          .map((violation) => violation.span).sort();
      } finally {
        if (saved === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = saved;
      }
    };
    const on = findings(undefined);
    const off = findings('0');
    assert.deepEqual(on, off, 'the draft-level private-quote findings differ between the flag paths');
    assert.ok(on.length >= 1, 'the draft really quotes at least one fixture line');
  });

  test('checkDraft p50 over 12 runs on the 50-span draft is under the 500 ms bar', () => {
    const draft = SPANS.map((span) => `"${span}"`).join(' ');
    const p50 = (flagValue) => {
      const saved = process.env[QUOTE_FTS_FLAG];
      if (flagValue === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = flagValue;
      try {
        const lookup = packModule.makePrivateQuoteLookup();
        const times = [];
        for (let i = 0; i < 12; i += 1) {
          const started = performance.now();
          checkDraft(draft, { privateQuoteLookup: lookup });
          times.push(performance.now() - started);
        }
        times.sort((left, right) => left - right);
        return times[Math.floor(times.length / 2)];
      } finally {
        if (saved === undefined) delete process.env[QUOTE_FTS_FLAG]; else process.env[QUOTE_FTS_FLAG] = saved;
      }
    };
    const onP50 = p50(undefined);
    const offP50 = p50('0');
    // eslint-disable-next-line no-console
    console.log(`[checkDraft perf] p50: flag on ${onP50.toFixed(1)} ms, flag off ${offP50.toFixed(1)} ms`);
    /* timing-keep: the module's own wall-clock bound, on the fixed fixture this block builds, with ample head-room */
    assert.ok(onP50 <= 500, `fixed-path p50 ${onP50.toFixed(1)} ms is over the 500 ms bar`);
  });
});
