'use strict';

// The claim lines the delivered block renders. A reader must always be able to tell WHOSE rule a claim
// is and HOW it was learned: the owner's own claims come first under "Your rules:", the learned ones
// follow under the header that names why they rank lower, each labelled with its origin and case count,
// and the budget cut drops the lowest-authority claim (an induced one) first.
//
// The renderer is pure (no brain, no DB, no clock), so these cases drive it directly with the projection
// shape `brain/agent-memory-recall.js` hands it. Fixture ids/domains are made up; nothing here reads a
// path, a name or an id specific to one install.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const briefing = require('../context/agent-memory-briefing');
const { CLAIM_GROUP_HEADERS, claimOriginText, WRAPPER_OPEN, WRAPPER_CLOSE, TRUST_STATEMENT } = briefing;
const { latestUpdates } = require('../adapters/memory-file-updates');
const {
  extractClaims, buildClaimIndex, newerLines, claimIndexFor, RELATIVE_DIFF, MAX_NEWER_LINES,
  CLAIM_INDEX_RECHECK_MS,
} = require('../brain/note-claims');

const DOMAIN = 'fixture_notes';

// One claim, in the recall projection shape (see brain/agent-memory-recall.js#_projection).
function claim(overrides = {}) {
  return {
    claim: true,
    id: 'c-1',
    revision: 1,
    domain: DOMAIN,
    origin: 'stated',
    summary: 'Prefer plain words.',
    why: null,
    how_to_apply: null,
    basis: null,
    updated_at: '2026-11-17T09:00:00.000Z',
    ...overrides,
  };
}

const measureBasis = ({ episodes = 2000, computedAt = '2026-11-18T06:00:00.000Z' } = {}) => ({
  kind: 'measure',
  population: { episodes, sessions: 40 },
  measures: [{ name: 'median_words_per_reply', value: 9, n: episodes }],
  method: 'fixture_token_count',
  computed_at: computedAt,
});

const probeBasis = ({ probedAt = '2026-11-18T07:00:00.000Z' } = {}) => ({
  kind: 'probe',
  probe: 'fixture_probe_1',
  observed: { latency_ms: 240 },
  subject_version: 'fixture-v2',
  probed_at: probedAt,
});

const supportBasis = ({ episodes = 12, computedAt = '2026-11-19T06:00:00.000Z' } = {}) => ({
  kind: 'support',
  support: { for: 8, against: 2, episodes, sessions: 4 },
  post: { for: 1, against: 0, since: '2026-11-19T00:00:00.000Z' },
  computed_at: computedAt,
});

// ── The origin wording ────────────────────────────────────────────────────────────────────
describe('claimOriginText', () => {
  it('stated → "you said, DATE" (from updated_at)', () => {
    assert.equal(claimOriginText(claim()), 'you said, 2026-11-17');
  });

  it('stated with no date → "you said"', () => {
    assert.equal(claimOriginText(claim({ updated_at: null })), 'you said');
  });

  it('measured → "measured from N cases, DATE" (N = basis.population.episodes, grouped)', () => {
    assert.equal(
      claimOriginText(claim({ origin: 'measured', basis: measureBasis() })),
      'measured from 2,000 cases, 2026-11-18',
    );
  });

  it('measured with no count → "measured" (never "from cases"), date kept when present', () => {
    assert.equal(
      claimOriginText(claim({
        origin: 'measured', updated_at: null, basis: { kind: 'measure', computed_at: '2026-11-18T06:00:00.000Z' },
      })),
      'measured, 2026-11-18',
    );
    assert.equal(
      claimOriginText(claim({ origin: 'measured', updated_at: null, basis: { kind: 'measure' } })),
      'measured',
    );
  });

  it('probed → "checked, DATE" (from basis.probed_at, falling back to updated_at)', () => {
    assert.equal(claimOriginText(claim({ origin: 'probed', basis: probeBasis() })), 'checked, 2026-11-18');
    assert.equal(
      claimOriginText(claim({ origin: 'probed', updated_at: '2026-11-17T09:00:00.000Z', basis: { kind: 'probe' } })),
      'checked, 2026-11-17',
    );
  });

  it('probed with no date at all → "checked"', () => {
    assert.equal(claimOriginText(claim({ origin: 'probed', updated_at: null, basis: { kind: 'probe' } })), 'checked');
  });

  it('induced → "learned from N cases, DATE" (N = basis.support.episodes)', () => {
    assert.equal(
      claimOriginText(claim({ origin: 'induced', basis: supportBasis() })),
      'learned from 12 cases, 2026-11-19',
    );
  });

  it('induced with no count → "learned from outcomes"; with no date either → no trailing comma', () => {
    assert.equal(
      claimOriginText(claim({
        origin: 'induced', updated_at: null, basis: { kind: 'support', computed_at: '2026-11-19T06:00:00.000Z' },
      })),
      'learned from outcomes, 2026-11-19',
    );
    assert.equal(
      claimOriginText(claim({ origin: 'induced', updated_at: null, basis: { kind: 'support' } })),
      'learned from outcomes',
    );
  });
});

// ── The delivered block ───────────────────────────────────────────────────────────────────
describe('claims render owner-first, learned under their own header', () => {
  const stated = claim({ id: 'c-stated', summary: 'Prefer plain words.' });
  const measured = claim({
    id: 'c-measured', origin: 'measured', summary: 'Aim for nine words a reply.', basis: measureBasis(),
  });
  const induced = claim({
    id: 'c-induced', origin: 'induced', summary: 'Keep the opening line short.',
    basis: supportBasis(), updated_at: '2026-11-19T06:00:00.000Z',
  });

  it('pins the two group headers', () => {
    assert.deepEqual(CLAIM_GROUP_HEADERS, {
      owner: 'Your rules:',
      learned: 'Learned from outcomes (your rules take priority):',
    });
  });

  it('renders "Your rules:" + the stated line, then the learned header + measured before induced', () => {
    const out = briefing.format({ notes: [induced, measured, stated], budget: 8000 });
    const lines = out.text.split('\n');
    assert.equal(lines[0], WRAPPER_OPEN);
    assert.equal(lines[1], TRUST_STATEMENT);
    assert.equal(lines[2], CLAIM_GROUP_HEADERS.owner);
    assert.equal(lines[3], `- [c-stated r1] ${DOMAIN} (you said, 2026-11-17): Prefer plain words.`);
    assert.equal(lines[4], CLAIM_GROUP_HEADERS.learned);
    assert.equal(lines[5], `- [c-measured r1] ${DOMAIN} (measured from 2,000 cases, 2026-11-18): Aim for nine words a reply.`);
    assert.equal(lines[6], `- [c-induced r1] ${DOMAIN} (learned from 12 cases, 2026-11-19): Keep the opening line short.`);
    assert.equal(lines[7], WRAPPER_CLOSE);
    assert.deepEqual(out.included_ids, ['c-stated', 'c-measured', 'c-induced']);
  });

  it('renders the how_to_apply line when the claim carries one', () => {
    const withHow = claim({ id: 'c-how', how_to_apply: 'Lead with the answer.' });
    const out = briefing.format({ notes: [withHow], budget: 8000 });
    assert.ok(out.text.includes('  how_to_apply: Lead with the answer.'), out.text);
  });

  it('drops the induced line (lowest authority) first when the budget fits the wrapper plus two claim lines', () => {
    const full = briefing.format({ notes: [stated, measured, induced], budget: 8000 }).text;
    const inducedLine = full.split('\n').find((line) => line.includes('[c-induced'));
    assert.ok(inducedLine, 'the induced line renders under an adequate budget');
    // A budget that fits everything EXCEPT the induced line and its preceding newline.
    const cap = full.length - inducedLine.length - 1;
    const out = briefing.format({ notes: [stated, measured, induced], budget: cap });
    assert.deepEqual(out.included_ids, ['c-stated', 'c-measured']);
    assert.equal(out.omitted_count, 1);
    assert.equal(out.text.includes('[c-induced'), false);
    // The dropped line is exactly the one the reference cut removes — the rest is byte-identical.
    assert.equal(out.text, full.replace(`\n${inducedLine}`, ''));
  });

  it('omits the "Your rules:" header when no owner claim is present', () => {
    const out = briefing.format({ notes: [measured, induced], budget: 8000 });
    assert.equal(out.text.includes(CLAIM_GROUP_HEADERS.owner), false);
    const lines = out.text.split('\n');
    assert.equal(lines[2], CLAIM_GROUP_HEADERS.learned);
    assert.equal(lines[3], `- [c-measured r1] ${DOMAIN} (measured from 2,000 cases, 2026-11-18): Aim for nine words a reply.`);
  });

  it('renders non-claim notes exactly as before, after the claims', () => {
    const fact = {
      id: 'n-fact', revision: 2, kind: 'fact', summary: 'The green lane is the release lane.',
      why: 'it is the policy', how_to_apply: null,
      scope: { kind: 'repository', id: 'repo-x' }, sources: ['src-1', 'src-2'], provenance: null,
    };
    const before = briefing.format({ notes: [fact], budget: 8000 });
    // The fact record exactly as it renders with no claims present (record + why + scope lines).
    const factBlock = before.text.split('\n').slice(2, -1).join('\n');
    assert.equal(factBlock.split('\n')[0], '- [n-fact r2] fact: The green lane is the release lane.');
    const out = briefing.format({ notes: [measured, fact], budget: 8000 });
    // The claim lines come first; the fact record is byte-identical to its pre-claim render.
    assert.deepEqual(out.included_ids, ['c-measured', 'n-fact']);
    const measuredLine = `- [c-measured r1] ${DOMAIN} (measured from 2,000 cases, 2026-11-18): Aim for nine words a reply.`;
    assert.equal(
      out.text,
      [WRAPPER_OPEN, TRUST_STATEMENT, CLAIM_GROUP_HEADERS.learned, measuredLine, factBlock, WRAPPER_CLOSE].join('\n'),
    );
  });

  it('counts a claim with no usable identity/summary as omitted, and returns "" when nothing renders', () => {
    const out = briefing.format({ notes: [claim({ id: '', summary: 'x' })], budget: 8000 });
    assert.equal(out.text, '');
    assert.deepEqual(out.included_ids, []);
    assert.equal(out.omitted_count, 1);
  });
});

// ── Exporting the record renderer must not move a single delivered byte for a WHOLE record.
// `renderNoteRecord` is the same function object the block writer uses, and `deliveredNoteText` is
// exactly its lines joined. One fixture below (n3) is a PARTIAL record — a derived document — and
// moves ON PURPOSE: the note-length change gives it the one `full note:` pointer line. n1, n2 and n4 (whole
// records) stay byte-identical.
describe('exporting the renderer moves no WHOLE-record byte (n3 is partial, by design)', () => {
  const NOTES = [
    { id: 'n1', revision: 2, kind: 'project', summary: 'Deploy window is Tuesday 09:00 UTC', why: 'the release train', how_to_apply: 'schedule deploys then', scope: { kind: 'repository', id: 'r1' }, sources: ['s1', 's2'] },
    { id: 'n2', kind: 'preference', summary: 'prefer tabs', scope: { kind: 'session', id: 'sess' } },
    { id: 'n3', kind: 'reference', summary: 'doc', provenance: 'derived-document', why: 'w', how_to_apply: 'h', sources: ['f1'] },
    { id: 'n4', kind: 'note', summary: 'owner says', owner_assertion: true, body: 'Line one\nLine two', scope: { kind: 'repository', id: 'r1' }, sources: ['s9'] },
  ];

  it('format() renders n1/n2/n4 byte-identically; n3 (partial) gains the one pointer line', () => {
    const out = briefing.format({ notes: NOTES, budget: 4000 });
    assert.equal(out.text, [
      WRAPPER_OPEN,
      TRUST_STATEMENT,
      '- [n1 r2] project: Deploy window is Tuesday 09:00 UTC',
      '  why: the release train',
      '  how_to_apply: schedule deploys then',
      '  scope: repository:r1; sources: s1, s2',
      '- [n2 r1] preference: prefer tabs',
      '  scope: session:sess; sources: none',
      '- [n3 r1] reference (derived document): doc',
      '  why: w',
      '  how_to_apply: h',
      // n3 is a PARTIAL record (its body is never rendered), so it carries the
      // one pointer line, immediately before its scope line. This is the ONLY byte that changed.
      '  full note: memda_memory_read id=n3',
      '  scope: unknown; sources: f1',
      '- [n4 r1] note (owner assertion):',
      '  Line one',
      '  Line two',
      '  scope: repository:r1; sources: s9',
      WRAPPER_CLOSE,
    ].join('\n'));
    assert.deepEqual(out.included_ids, ['n1', 'n2', 'n3', 'n4']);
    assert.equal(out.omitted_count, 0);
  });

  it('renderNoteRecord is the block writer and deliveredNoteText is exactly its lines joined', () => {
    for (const note of NOTES) {
      const block = briefing.renderNoteRecord(note);
      assert.equal(typeof block.id, 'string');
      assert.ok(Array.isArray(block.lines));
      assert.equal(briefing.deliveredNoteText(note), block.lines.join('\n'));
    }
    // A note that renders no record yields `null` / the empty string — never a partial line set.
    assert.equal(briefing.renderNoteRecord(null), null);
    assert.equal(briefing.deliveredNoteText(null), '');
  });
});

// ── The pure body-current extractor ────────────────────────────────────────────────────
describe('latestUpdates: the newest dated body lines and the description\'s own dates', () => {
  it('MM-DD: a body Update line later than the description date is selected', () => {
    assert.deepEqual(latestUpdates('11-29 plan doc for the switch', 'body\n\nUpdate 12-03: db.sqlite SHRINK DONE'), {
      latest: ['Update 12-03: db.sqlite SHRINK DONE'],
      newestBodyDate: '12-03',
      descriptionDates: ['11-29'],
    });
  });

  // Review fix: the full `YYYY-MM-DD` key orders ONLY when BOTH sides carry an explicit year;
  // every mixed pair (and every bare pair) compares month-day. The old rule ("a `YYYY-` prefix always
  // wins") wrongly dropped `Update 12-03` under a described `2026-11-29` and wrongly selected
  // `2025-01-01 old` under a described `11-29`.
  it('a year prefix orders only against another year; mixed pairs compare month-day', () => {
    // BOTH year-prefixed: the full date orders, and the newest is reported verbatim.
    const bothYears = latestUpdates('2026-11-29 plan', 'Update 2026-12-03: shrink done');
    assert.deepEqual(bothYears.latest, ['Update 2026-12-03: shrink done']);
    assert.equal(bothYears.newestBodyDate, '2026-12-03');
    assert.deepEqual(bothYears.descriptionDates, ['2026-11-29']);
    // MIXED, body bare: `12-03` is later than a described `2026-11-29` (month-day compare) -> selected.
    assert.deepEqual(latestUpdates('2026-11-29 plan', 'Update 12-03: x').latest, ['Update 12-03: x']);
    // MIXED, body year-prefixed but older: `2025-01-01` is NOT later than a described `11-29` -> no line.
    assert.deepEqual(latestUpdates('11-29 plan', '2025-01-01 old').latest, []);
    // BOTH year-prefixed, body later -> selected; body earlier year -> not selected.
    assert.deepEqual(latestUpdates('2026-11-29', '2026-12-02 y').latest, ['2026-12-02 y']);
    assert.deepEqual(latestUpdates('2026-11-29', '2025-12-02 y').latest, []);
  });

  it('a date inside a URL is ignored, so a line whose only date is a link gains no latest line', () => {
    assert.deepEqual(latestUpdates('11-29 plan', 'http://example.test/2026-12-31 nothing here').latest, []);
    // The marker line still selects, and the URL date is not the newest body date.
    const marked = latestUpdates('11-29 plan', 'Update 12-03: see http://example.test/2026-12-30');
    assert.deepEqual(marked.latest, ['Update 12-03: see http://example.test/2026-12-30']);
    assert.equal(marked.newestBodyDate, '12-03');
  });

  it('drops WHOLE lines from the oldest end until the joined length fits maxChars (never cuts mid-line)', () => {
    const line = (d) => `Update ${d}: ${'x'.repeat(220)}`;
    const body = [line('12-01'), line('12-02'), line('12-03')].join('\n');
    const out = latestUpdates('11-01 plan', body, { maxChars: 400 });
    assert.equal(out.latest.length, 1, 'two 223-char lines do not fit 400, one does');
    assert.equal(out.latest[0], line('12-03'), 'the newest whole line is kept');
    assert.equal(out.latest[0].length, line('12-03').length, 'no line is cut mid-line');
  });

  it('caps at 3 lines, newest first, and a too-long single line is dropped whole', () => {
    const body = ['Update 12-01: a', 'Update 12-02: b', 'Update 12-03: c', 'Update 12-04: d', 'Update 12-05: e'].join('\n');
    assert.deepEqual(latestUpdates('11-01 plan', body).latest, ['Update 12-05: e', 'Update 12-04: d', 'Update 12-03: c']);
    assert.deepEqual(latestUpdates('11-01 plan', `Update 12-03: ${'y'.repeat(500)}`, { maxChars: 400 }).latest, []);
  });

  it('empty or absent description and body are handled without throwing', () => {
    const empty = { latest: [], newestBodyDate: null, descriptionDates: [] };
    assert.deepEqual(latestUpdates('', ''), empty);
    assert.deepEqual(latestUpdates(undefined, undefined), empty);
    assert.deepEqual(latestUpdates(null, null), empty);
    // No description date: only the explicit `Update` marker counts.
    const noDate = latestUpdates('plain prose', 'Update 12-03: marked\n12-04 bare start');
    assert.deepEqual(noDate.latest, ['Update 12-03: marked']);
    assert.equal(noDate.newestBodyDate, '12-04');
  });

  // Shapes beyond the acceptance examples.
  it('a leading date after `>`, `#`, `-` or `*` counts; an out-of-range token does not', () => {
    assert.deepEqual(latestUpdates('11-01 plan', '# 12-03 heading\n- 12-04 bullet\n> 12-05 quote\n* 12-06 star').latest, [
      '* 12-06 star', '> 12-05 quote', '- 12-04 bullet',
    ]);
    assert.deepEqual(latestUpdates('11-01 plan', 'Update 13-40: not a date\nUpdate 12-03: real').latest, ['Update 12-03: real']);
    assert.equal(latestUpdates('11-01 plan', 'Update 13-40: not a date').newestBodyDate, null);
  });

  it('de-duplicates the description dates and keeps every later line', () => {
    const out = latestUpdates('11-29 first, 11-29 again', 'Update 12-03: a\nUpdate 12-04: b');
    assert.deepEqual(out.descriptionDates, ['11-29']);
    assert.deepEqual(out.latest, ['Update 12-04: b', 'Update 12-03: a']);
  });

  it('honours maxLines when supplied and trims each selected whole line', () => {
    const out = latestUpdates('11-01 plan', '   Update 12-03: padded   \nUpdate 12-04: b', { maxLines: 1 });
    assert.deepEqual(out.latest, ['Update 12-04: b']);
  });
});

// ── (cross-note claim comparison + probes) ─────────────────────────────────────────────────────
// The KEYED cross-note claim comparison, unit-tested directly (the renderer is pure, and so is this
// module). One `memory-file` row per fixture note; synthetic text only.
function claimRow(id, text, date, file = `/x/${id}.md`) {
  return {
    id,
    object: text,
    valid_from: date ? `${date}T00:00:00.000Z` : null,
    metadata_json: JSON.stringify({ source_summary: text, body: '', modified: date ? `${date}T00:00:00.000Z` : null, file }),
  };
}

describe('note-claims: extractClaims / buildClaimIndex / newerLines', () => {
  it('pins the two constants', () => {
    assert.equal(RELATIVE_DIFF, 0.10);
    assert.equal(MAX_NEWER_LINES, 2);
  });

  it('extracts a (entity, dimension) claim with its base-unit value, display and as_of', () => {
    assert.deepEqual(extractClaims('db.sqlite grew to 3.6 GB', { asOf: '2026-12-04' }), [
      { entity: 'db.sqlite', dimension: 'bytes', value: 3.6 * 1024 ** 3, unit: 'GB', display: '3.6GB', asOf: '2026-12-04' },
    ]);
  });

  it('counts and duration dimensions, and a date on the line wins over the note as_of', () => {
    assert.deepEqual(extractClaims('`ledger` shrank to 1200 rows', { asOf: '2026-11-01' }), [
      { entity: 'ledger', dimension: 'count', value: 1200, unit: 'rows', display: '1200rows', asOf: '2026-11-01' },
    ]);
    // A `MM-DD` on the line borrows the note as_of's year.
    const [recent] = extractClaims('12-03: `ledger` fell to 5 min', { asOf: '2026-11-01' });
    assert.equal(recent.asOf, '2026-12-03');
    assert.equal(recent.dimension, 'duration');
    assert.equal(recent.value, 5 * 60000);
  });

  it('values within 10% produce no line; a different dimension never pairs', () => {
    const index = buildClaimIndex([
      claimRow('x1', 'db.sqlite 78 GB', '2026-11-28'),
      claimRow('x2', 'db.sqlite 79 GB', '2026-12-04'),
      claimRow('x3', 'db.sqlite 5 min', '2026-12-05'),
    ]);
    assert.deepEqual(newerLines('x1', index), [], '78 vs 79 GB is within 10%');
    assert.deepEqual(newerLines('x3', index), [], 'a duration never pairs with a bytes claim');
    assert.deepEqual(newerLines('x2', index), [], 'the newest note has nothing newer');
  });

  it('names the newest superseding note with its value, date and file stem', () => {
    const index = buildClaimIndex([
      claimRow('old', 'refresh fails (db.sqlite 78 GB)', '2026-11-28'),
      claimRow('new', 'db.sqlite shrunk to 3.6 GB', '2026-12-04'),
    ]);
    assert.deepEqual(newerLines('old', index), [
      { entity: 'db.sqlite', value: 3.6 * 1024 ** 3, unit: 'GB', display: '3.6GB', asOf: '2026-12-04', stem: 'new' },
    ]);
  });

  it('buildClaimIndex over 1,000 synthetic rows — median measured (printed) and work bounded', () => {
    const rows = [];
    for (let i = 0; i < 1000; i += 1) {
      const date = `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
      rows.push(claimRow(`perf-${i}`, `db.sqlite ${100 + i} GB`, date));
    }
    const samples = [];
    for (let run = 0; run < 11; run += 1) {
      const start = process.hrtime.bigint();
      buildClaimIndex(rows);
      samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    // Measured and PRINTED as evidence, never asserted: a wall-clock bound is a verdict about the host,
    // not about the pass (test-timing-lint / test hygiene; the same shape as
    // tests/agent-text-index.test.js). The budget: < 50 ms over 1,000 rows.
    console.log(`buildClaimIndex over 1,000 rows median ${median.toFixed(2)} ms (budget 50 ms)`);
    // The timing-rule fix: assert the WORK COUNTER the single linear pass is bounded by, not its duration.
    // Every row contributes its own claim, and the 1,000 values share exactly one (entity, dimension) key.
    const index = buildClaimIndex(rows);
    assert.equal(index.byNote.size, 1000, 'every row contributed its own claims');
    assert.equal(index.byKey.size, 1, 'all 1,000 rows share one (entity, dimension) key');
    assert.equal(index.byKey.get([...index.byKey.keys()][0]).length, 1000);
  });

  // ── probes: shapes the acceptance examples do not name ────────────────────────────────────────────────
  it('probe: a value or entity inside a URL is ignored', () => {
    assert.deepEqual(extractClaims('report at https://x.test/a.json?size=78GB', { asOf: '2026-11-01' }), []);
    // Through the index: B's ONLY value sits inside a link, so A gains no newer line (B states no claim).
    const index = buildClaimIndex([
      claimRow('a', 'db.sqlite 78 GB', '2026-11-01'),
      claimRow('b', 'db.sqlite shrunk: https://x.test/r?size=3.6GB', '2026-12-01'),
    ]);
    assert.deepEqual(newerLines('a', index), []);
  });

  it('probe: KB vs GB normalisation — 1500 MB and 1.5 GB are one value (~2.4% apart), so no line', () => {
    const index = buildClaimIndex([
      claimRow('a', 'db.sqlite 1500 MB', '2026-11-01'),
      claimRow('b', 'db.sqlite 1.5 GB', '2026-12-01'),
    ]);
    assert.deepEqual(newerLines('a', index), []);
    // and an EXACT normalisation: 2048 MB and 2 GB are the same base-unit value.
    assert.equal(extractClaims('db.sqlite 2048 MB')[0].value, extractClaims('db.sqlite 2 GB')[0].value);
  });

  it('probe: a note with no as_of and no line date is never a source or a target', () => {
    const index = buildClaimIndex([
      claimRow('old', 'db.sqlite 78 GB', '2026-01-01'),
      claimRow('undated', 'db.sqlite 5 GB', null),
    ]);
    assert.deepEqual(newerLines('undated', index), [], 'an undated note states no comparable claim');
    assert.deepEqual(newerLines('old', index), [], 'nothing newer exists to point at');
  });

  it('probe: a full YYYY-MM-DD on the line makes an otherwise undated note comparable', () => {
    const index = buildClaimIndex([
      claimRow('a', 'db.sqlite 78 GB', '2026-11-01'),
      claimRow('b', '2026-12-04: db.sqlite shrunk to 3.6 GB', null),
    ]);
    const lines = newerLines('a', index);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].asOf, '2026-12-04');
    assert.equal(lines[0].display, '3.6GB');
  });

  it('probe: a back-ticked identifier is an entity, so two notes on it pair', () => {
    const index = buildClaimIndex([
      claimRow('a', '`app-db` was 78 GB', '2026-11-01'),
      claimRow('b', '`app-db` shrank to 3.6 GB', '2026-12-01'),
    ]);
    const lines = newerLines('a', index);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].entity, 'app-db');
    assert.equal(lines[0].display, '3.6GB');
  });
});

// ── claimIndexFor: the per-call `max(valid_from)` probe is throttled per db handle ──────────────
// The cache rebuilds only when `max(valid_from)` of the active memory-file rows changes, and
// `derivedNoteFromRow` runs once per recalled note — so an unthrottled probe would put one O(active
// rows) query per note inside one recall. The window is driven by an INJECTED
// monotonic clock, so no case here waits on, or asserts, real elapsed time.
describe('claimIndexFor: the max(valid_from) probe is throttled per db handle', () => {
  const ROWS = [claimRow('a', 'db.sqlite 78 GB', '2026-11-01')];

  // A spy standing in for a better-sqlite3 handle: it counts the MAX probe executions (`checks`) and
  // the index scans (`builds`), and returns a caller-settable max. `state.max` moves mid-case to model
  // a write landing behind the cache.
  function fakeDb(initialMax, rows = ROWS) {
    const spy = { max: initialMax, checks: 0, builds: 0 };
    return {
      spy,
      prepare(sql) {
        if (sql.includes('MAX(valid_from)')) {
          return { get: () => { spy.checks += 1; return { m: spy.max }; } };
        }
        return { all: () => { spy.builds += 1; return rows; } };
      },
    };
  }

  it('pins the re-check window', () => {
    assert.equal(CLAIM_INDEX_RECHECK_MS, 2000);
  });

  it('runs the MAX probe ONCE for every call inside CLAIM_INDEX_RECHECK_MS', () => {
    const db = fakeDb('2026-11-01T00:00:00.000Z');
    const first = claimIndexFor(db, { now: () => 0 });
    const second = claimIndexFor(db, { now: () => CLAIM_INDEX_RECHECK_MS - 1 });
    assert.equal(db.spy.checks, 1, 'two calls inside the window collapsed into one MAX probe');
    assert.equal(db.spy.builds, 1, 'the index was scanned once');
    assert.equal(first, second, 'both calls returned the SAME cached index object');
    assert.equal(second.byNote.size, 1, 'the returned index is the built one, not an empty placeholder');
  });

  it('does not see a max that moved inside the window (the throttle, by design)', () => {
    const db = fakeDb('2026-11-01T00:00:00.000Z');
    claimIndexFor(db, { now: () => 0 });
    db.spy.max = '2026-12-04T00:00:00.000Z';
    claimIndexFor(db, { now: () => CLAIM_INDEX_RECHECK_MS - 1 });
    assert.equal(db.spy.checks, 1, 'inside the window the probe is skipped');
    assert.equal(db.spy.builds, 1, 'so the moved max is not yet visible');
  });

  it('re-checks after the window and REBUILDS when the max moved', () => {
    const db = fakeDb('2026-11-01T00:00:00.000Z');
    const first = claimIndexFor(db, { now: () => 0 });
    db.spy.max = '2026-12-04T00:00:00.000Z';
    const second = claimIndexFor(db, { now: () => CLAIM_INDEX_RECHECK_MS });
    assert.equal(db.spy.checks, 2, 'the window expired, so the probe ran');
    assert.equal(db.spy.builds, 2, 'a changed max forces a rebuild');
    assert.notEqual(first, second, 'the rebuilt index is a new object');
  });

  it('re-checks after the window but does NOT rebuild when the max is unchanged', () => {
    const db = fakeDb('2026-11-01T00:00:00.000Z');
    const first = claimIndexFor(db, { now: () => 0 });
    const second = claimIndexFor(db, { now: () => CLAIM_INDEX_RECHECK_MS * 3 });
    assert.equal(db.spy.checks, 2, 'the probe ran again after the window');
    assert.equal(db.spy.builds, 1, 'an unchanged max reuses the existing index');
    assert.equal(first, second);
  });

  it('never shares the cache between two db handles', () => {
    const a = fakeDb('2026-11-01T00:00:00.000Z');
    const b = fakeDb('2026-11-01T00:00:00.000Z');
    const ia = claimIndexFor(a, { now: () => 0 });
    const ib = claimIndexFor(b, { now: () => 0 });
    assert.equal(a.spy.checks, 1);
    assert.equal(b.spy.checks, 1, 'the second handle ran its OWN probe, never the first handle\'s cache');
    assert.equal(ib.byNote.size, 1);
    assert.notEqual(ia, ib);
  });

  it('probe: a store it cannot read, and a non-handle, both yield null (no line, never a throw)', () => {
    assert.equal(claimIndexFor(null), null);
    assert.equal(claimIndexFor({}), null);
    assert.equal(claimIndexFor({ prepare() { throw new Error('no such table: knowledge'); } }, { now: () => 0 }), null);
  });
});

// ── renderer: the `newer:` line, behind MEMDA_NOTE_CLAIM_SUPERSEDE ──────────────────────────────
describe('_block: `newer:` renders after `latest:`, behind MEMDA_NOTE_CLAIM_SUPERSEDE', () => {
  const note = () => ({
    id: 'n-doc', revision: 1, kind: 'project', summary: 'refresh fails (db.sqlite 78 GB)',
    provenance: 'derived-document', as_of: '2026-11-28', latest_updates: ['Update 12-03: shrink'],
    newer_lines: [{ entity: 'db.sqlite', display: '3.6GB', unit: 'GB', value: 1, asOf: '2026-12-04', stem: 'wp2-note-b' }],
    scope: null, sources: ['m1'],
  });

  it('renders each newer line right after `latest:`, before the trailer', () => {
    assert.equal(briefing.renderNoteRecord(note()).lines.join('\n'), [
      '- [n-doc r1] project (derived document): refresh fails (db.sqlite 78 GB)',
      '  as of: 2026-11-28',
      '  latest: Update 12-03: shrink',
      '  newer: db.sqlite 3.6GB as of 2026-12-04 (wp2-note-b)',
      '  full note: memda_memory_read id=n-doc',
      '  scope: unknown; sources: m1',
    ].join('\n'));
  });

  it('adds no line when the note carries none, so a note with no superseded claim is unchanged', () => {
    const plain = { ...note(), newer_lines: [] };
    assert.equal(briefing.renderNoteRecord(plain).lines.join('\n').includes('newer:'), false);
  });

  describe('MEMDA_NOTE_CLAIM_SUPERSEDE=0 restores today\'s bytes', () => {
    let previous;
    before(() => { previous = process.env.MEMDA_NOTE_CLAIM_SUPERSEDE; process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = '0'; });
    after(() => {
      if (previous === undefined) delete process.env.MEMDA_NOTE_CLAIM_SUPERSEDE;
      else process.env.MEMDA_NOTE_CLAIM_SUPERSEDE = previous;
    });

    it('renders the derived-document note exactly as before the note-length change', () => {
      const text = briefing.renderNoteRecord(note()).lines.join('\n');
      assert.equal(text.includes('newer:'), false, text);
      assert.ok(text.includes('  latest: Update 12-03: shrink'), 'the pointer lines are untouched');
    });
  });
});
