'use strict';

// The grouping rule, its
// renderer, and the payload helper's cache. Pure module tests -- no server, no browser.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { groupByProgram } = require('../public/js/core/program-groups.js');
const {
  recentProgramModel, recentProgramRowsHtml, phoneProgramModel,
  phoneProgramRowsHtml, programRowLabel, relabelProgramRowHtml, PROGRAM_ROW_TITLE_CLASSES,
  LANE_CHIP_TEXT, LANE_CHIP_TITLE, laneQuestionChip, laneApprovalChip, laneChips, laneChipsHtml,
} = require('../public/js/core/program-group-render.js');
const {
  programFieldFor, programFieldForRow, annotateProgramRows, invalidateProgramCache,
  PROGRAM_FIELD_TTL_MS,
} = require('../lib/program/payload-program.js');

const PROGRAM = { id: 'p1', label: 'oss' };
const emRow = (id) => ({ id, agentRole: '', program: { id: 'p1', label: 'oss', role: 'em', ticketId: null } });
const tlRow = (id, ticketId) => ({ id, agentRole: '', program: { id: 'p1', label: 'oss', role: 'tl', ticketId } });
const workerRow = (id, parentId) => ({ id, agentRole: 'worker', parentId, program: null, terminal: false, failed: false });
const nativeRow = (id, parentId) => ({ id, agentRole: 'native', parentId, program: null, terminal: false, failed: false });
const plainRow = (id) => ({ id, agentRole: '', program: null });

test('groupByProgram: EM, 2 TLs, workers under one TL, a native subagent and 3 non-program rows', () => {
  const n1 = plainRow('n1'); const n2 = plainRow('n2'); const n3 = plainRow('n3');
  const rows = [
    plainRow('x0'),
    emRow('em'),
    n1,
    tlRow('t1', 'tk1'),
    workerRow('w1', 't1'),
    nativeRow('native:t1:a', 't1'),
    workerRow('w2', 't1'),
    tlRow('t2', 'tk2'),
    n2,
    n3,
  ];
  const out = groupByProgram(rows);
  assert.strictEqual(out.programs.length, 1);
  const [group] = out.programs;
  assert.deepStrictEqual(group.program, { id: 'p1', label: 'oss' });
  assert.strictEqual(group.em, rows[1]);
  assert.strictEqual(group.lanes.length, 2);
  assert.strictEqual(group.lanes[0].tl, rows[3]);
  assert.strictEqual(group.lanes[1].tl, rows[7]);
  // workers nest under their TL by the UNCHANGED worker-tree rule; a native row stays with them.
  assert.deepStrictEqual(group.lanes[0].workers.map((r) => r.id), ['w1', 'native:t1:a', 'w2']);
  assert.deepStrictEqual(group.lanes[1].workers, []);
  // non-program rows keep their ORIGINAL order
  assert.deepStrictEqual(out.rest.map((r) => r.id), ['x0', 'n1', 'n2', 'n3']);
  // nothing is dropped
  const seen = [group.em, ...group.lanes.flatMap((l) => [l.tl, ...l.workers]), ...out.rest].filter(Boolean);
  assert.strictEqual(seen.length, rows.length);
});

test('groupByProgram: a TL whose EM is not in the list still groups under its program, with em null', () => {
  const tl = tlRow('t1', 'tk1');
  const w = workerRow('w1', 't1');
  const out = groupByProgram([plainRow('n1'), tl, w]);
  assert.strictEqual(out.programs.length, 1);
  assert.strictEqual(out.programs[0].em, null);
  assert.deepStrictEqual(out.programs[0].program, { id: 'p1', label: 'oss' });
  assert.strictEqual(out.programs[0].lanes[0].tl, tl);
  assert.deepStrictEqual(out.programs[0].lanes[0].workers.map((r) => r.id), ['w1']);
  assert.deepStrictEqual(out.rest.map((r) => r.id), ['n1']);
});

test('groupByProgram: a worker with no program of its own inherits its lead program', () => {
  const tl = tlRow('t1', 'tk1');
  const w = { id: 'w1', agentRole: 'worker', parentId: 't1' };
  const out = groupByProgram([tl, w]);
  assert.strictEqual(out.rest.length, 0);
  assert.deepStrictEqual(out.programs[0].lanes[0].workers.map((r) => r.id), ['w1']);
});

test('groupByProgram: no program rows at all -> everything is rest, no groups', () => {
  const rows = [plainRow('a'), plainRow('b')];
  const out = groupByProgram(rows);
  assert.deepStrictEqual(out.programs, []);
  assert.deepStrictEqual(out.rest, rows);
});

test('groupByProgram: two programs keep first-appearance order and never share a lane', () => {
  const other = { id: 'p2', label: 'voice', role: 'em', ticketId: null };
  const rows = [
    tlRow('t1', 'tk1'), workerRow('w1', 't1'),
    { id: 'em2', agentRole: '', program: other },
    { id: 't2', agentRole: '', program: { id: 'p2', label: 'voice', role: 'tl', ticketId: 'tk9' } },
  ];
  const out = groupByProgram(rows);
  assert.deepStrictEqual(out.programs.map((g) => g.program.label), ['oss', 'voice']);
  assert.strictEqual(out.programs[0].lanes[0].tl.id, 't1');
  assert.strictEqual(out.programs[1].em.id, 'em2');
  assert.strictEqual(out.programs[1].lanes[0].tl.id, 't2');
});

// --- renderer -----------------------------------------------------------------------------------
// The desktop Active
// sessions list no longer runs through this module -- the sidebar post-pass (`sidebarProgramUnits`),
// its group header (`programGroupHeaderHtml`), the role markers (`programMarkerHtml`) and the row
// decorator (`decorateProgramRowHtml`) are deleted. Only the Recent-sessions and phone renderers below
// remain, with their assertions unchanged.

test('program-group-render.js no longer exports the retired sidebar program pass', () => {
  const mod = require('../public/js/core/program-group-render.js');
  assert.ok(!('sidebarProgramUnits' in mod), 'sidebarProgramUnits is gone');
  assert.ok(!('programGroupHeaderHtml' in mod), 'programGroupHeaderHtml is gone');
  assert.ok(!('programMarkerHtml' in mod), 'programMarkerHtml is gone');
  assert.ok(!('decorateProgramRowHtml' in mod), 'decorateProgramRowHtml is gone');
  assert.ok(!('PROGRAM_MARKER_KIND' in mod), 'PROGRAM_MARKER_KIND is gone');
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'public', 'js', 'core', 'program-group-render.js'), 'utf8');
  assert.match(src, /^\/\/@provides: programRowLabel, relabelProgramRowHtml, PROGRAM_ROW_TITLE_CLASSES, recentProgramModel, recentProgramRowsHtml, phoneProgramModel, phoneProgramRowsHtml, laneQuestionChip, laneApprovalChip, laneChips, laneChipsHtml$/m);
});

test('renderer: recent model expands EM -> TLs -> workers in urgency order', () => {
  const rows = [
    plainRow('n1'),
    tlRow('t1', 'tk1'),
    workerRow('w1', 't1'),
    emRow('em'),
  ];
  const model = recentProgramModel(rows, {});
  assert.strictEqual(model.programs.length, 1);
  assert.deepStrictEqual(model.programs[0].rows.map((e) => [e.row.id, e.role]), [
    ['em', 'em'], ['t1', 'tl'], ['w1', 'worker'],
  ]);
  assert.deepStrictEqual(model.rest.map((r) => r.id), ['n1']);
});

test('renderer: recentProgramRowsHtml gives one collapsible row per program, then the rest verbatim', () => {
  const rows = [emRow('em'), tlRow('t1', 'tk1'), workerRow('w1', 't1'), plainRow('n1')];
  const html = recentProgramRowsHtml(rows, { itemHtml: (row) => `<div data-row="${row.id}">${row.id}</div>` });
  assert.match(html, /<details class="recent-program"[^>]*data-program-label="oss" open>/);
  assert.ok(html.indexOf('data-row="em"') < html.indexOf('data-row="t1"'));
  assert.ok(html.indexOf('data-row="t1"') < html.indexOf('data-row="w1"'));
  assert.ok(html.indexOf('data-row="w1"') < html.indexOf('data-row="n1"'));
  assert.ok(!/[$€£]|\btoken/i.test(html), 'no cost text in the recent group');
  // no program rows -> the caller's own output, byte for byte
  const flat = recentProgramRowsHtml([plainRow('a')], { itemHtml: (row) => `<i>${row.id}</i>` });
  assert.strictEqual(flat, '<i>a</i>');
});

test('renderer: phoneProgramModel is the same groupByProgram rule', () => {
  const rows = [
    { id: 'em', agentRole: '', card: { program: { id: 'p1', label: 'oss', role: 'em' } }, parentId: '' },
    { id: 't1', agentRole: '', card: { program: { id: 'p1', label: 'oss', role: 'tl' } }, parentId: '' },
    { id: 'w1', agentRole: 'worker', card: {}, parentId: 't1' },
  ];
  const programOf = (row) => (row && row.card && row.card.program) || null;
  const model = phoneProgramModel(rows, { programOf });
  assert.strictEqual(model.programs.length, 1);
  assert.strictEqual(model.programs[0].em.id, 'em');
  assert.strictEqual(model.programs[0].lanes[0].tl.id, 't1');
  assert.deepStrictEqual(model.programs[0].lanes[0].workers.map((r) => r.id), ['w1']);
  assert.deepStrictEqual(model.rest, []);
});

// --- phone rows -------------------------------------------------------------------------

// A phone standup card (lib/session-standup.js:827-834 spells these camelCase).
const phoneCard = (id, program, extra) => ({
  id, agentRole: '', parentId: '', program: program || null, ...(extra || {}),
});
const phoneUnit = (card, role) => `<div data-row="${card.id}" data-role="${role == null ? '' : role}"></div>`;

test('renderer: phoneProgramRowsHtml groups EM -> TL -> worker per program, then the plain card', () => {
  const cards = [
    phoneCard('emA', { id: 'pA', label: 'oss', role: 'em' }),
    phoneCard('tlA', { id: 'pA', label: 'oss', role: 'tl' }),
    { id: 'wA', agentRole: 'worker', parentId: 'tlA', program: null },
    phoneCard('emB', { id: 'pB', label: 'voice', role: 'em' }),
    phoneCard('plain', null),
  ];
  const out = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit });
  assert.ok(Array.isArray(out));
  // two groups, then the plain card -- one array entry each
  assert.strictEqual(out.length, 3);
  // The array's length is the number of group ENTRIES; the bucket's CARD count rides on it
  assert.strictEqual(out.cardCount, cards.length);
  assert.match(out[0], /^<details class="phone-program" data-program-id="pA" data-program-label="oss" open>/);
  assert.match(out[1], /^<details class="phone-program" data-program-id="pB" data-program-label="voice" open>/);
  assert.strictEqual(out[2], phoneUnit(cards[4], null));
  // EM -> TL -> worker inside the group, each through the caller's OWN renderer
  const body = out[0];
  assert.ok(body.indexOf('data-row="emA"') < body.indexOf('data-row="tlA"'));
  assert.ok(body.indexOf('data-row="tlA"') < body.indexOf('data-row="wA"'));
  assert.match(body, /data-row="emA" data-role="em"/);
  assert.match(body, /data-row="tlA" data-role="tl"/);
  assert.match(body, /data-row="wA" data-role="worker"/);
  assert.match(body, /<span class="program-sep-glyph" aria-hidden="true">◆<\/span><span class="program-sep-label" title="oss">oss<\/span><span class="phone-program-count">3<\/span>/);
  assert.match(body, /<\/details>$/);
  assert.ok(!/[$€£]|\btoken/i.test(out.join('')), 'no cost text inside a phone group');
});

test('renderer: phoneProgramRowsHtml.cardCount is the BUCKET card count, not the group-entry count', () => {
  // 4 cards -> ONE group (EM + TL + worker) and one plain card: the array has 2 entries, but the
  // section title must still read 4 -- exactly what section() did before groups existed.
  const cards = [
    phoneCard('em', { id: 'p1', label: 'oss', role: 'em' }),
    phoneCard('tl', { id: 'p1', label: 'oss', role: 'tl' }),
    { id: 'w', agentRole: 'worker', parentId: 'tl', program: null },
    phoneCard('plain', null),
  ];
  const grouped = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit });
  assert.strictEqual(grouped.length, 2);
  assert.strictEqual(grouped.cardCount, 4);
  // ... and it is present on EVERY return path, so the caller never has to guess
  assert.strictEqual(phoneProgramRowsHtml(cards, {}).cardCount, 4, 'no itemHtml');
  assert.strictEqual(phoneProgramRowsHtml([], { itemHtml: phoneUnit }).cardCount, 0, 'empty bucket');
  assert.strictEqual(phoneProgramRowsHtml([phoneCard('a', null)], { itemHtml: phoneUnit }).cardCount, 1, 'no program');
  assert.strictEqual(phoneProgramRowsHtml(null, { itemHtml: phoneUnit }).cardCount, 0, 'not an array');
});

test('renderer: phoneProgramRowsHtml reads the program off the card OR its meta (both payload shapes)', () => {
  const cards = [
    { id: 'em', meta: { program: { id: 'p1', label: 'oss', role: 'em' } } },
    { id: 'tl', program: { id: 'p1', label: 'oss', role: 'tl' } },
  ];
  const out = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit });
  assert.strictEqual(out.length, 1);
  assert.match(out[0], /data-program-label="oss"/);
  assert.ok(out[0].indexOf('data-row="em"') < out[0].indexOf('data-row="tl"'));
});

test('renderer: phoneProgramRowsHtml with no program card returns today rows, byte for byte', () => {
  const cards = [phoneCard('a', null), { id: 'b', meta: {} }];
  const out = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit });
  // The ROWS are today's rows, card for card in input order (the array itself now also carries
  // `cardCount`, an own property deepStrictEqual compares, so the content is compared by value).
  assert.deepStrictEqual([...out], cards.map((card) => phoneUnit(card)));
  assert.deepStrictEqual([...out], [phoneUnit(cards[0], null), phoneUnit(cards[1], null)]);
  assert.strictEqual(out.cardCount, cards.length);
  // an empty bucket is an empty array, never a phantom group
  assert.deepStrictEqual([...phoneProgramRowsHtml([], { itemHtml: phoneUnit })], []);
  // no renderer -> no rows (the caller always passes one)
  assert.deepStrictEqual([...phoneProgramRowsHtml(cards, {})], []);
});

test('renderer: a <script> in the label is escaped, and collapsedProgramIds omits open', () => {
  const cards = [phoneCard('em', { id: 'p<1>', label: '<script>alert(1)</script>', role: 'em' })];
  const open = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit });
  assert.ok(!/<script>/.test(open[0]), 'the label is never raw markup');
  assert.match(open[0], /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(open[0], /data-program-id="p&lt;1&gt;"/);
  assert.match(open[0], / open>/);

  const collapsed = phoneProgramRowsHtml(cards, {
    itemHtml: phoneUnit, collapsedProgramIds: new Set(['p<1>']),
  });
  assert.strictEqual(collapsed.length, 1);
  assert.ok(!/ open>/.test(collapsed[0]), 'collapsed writes no open attribute at all');
  assert.ok(!/open="false"/.test(collapsed[0]), 'open="false" would still be open (MDN)');
});

test('renderer: phoneProgramRowsHtml escapes through the caller escHtml and honours groupByProgram override', () => {
  const cards = [phoneCard('em', { id: 'p1', label: 'a&b', role: 'em' })];
  const html = phoneProgramRowsHtml(cards, { itemHtml: phoneUnit, escHtml: (v) => String(v).replace(/&/g, '~') });
  assert.match(html[0], /data-program-label="a~b"/);
  const grouped = phoneProgramRowsHtml(cards, {
    itemHtml: phoneUnit,
    groupByProgram: () => ({ programs: [], rest: cards }),
  });
  assert.deepStrictEqual([...grouped], [phoneUnit(cards[0], null)]);
  assert.strictEqual(grouped.cardCount, 1);
});

// --- Relative row labels (the relative labels) ----------------------------------------------

// The escaping the three row renderers use (public/index.html escHtml / public/m/app.js esc).
const escAll = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

test('programRowLabel strips the group prefix, never the piece (the label rule)', () => {
  const lane = { label: 'oss', lane: 'opensource' };
  const em = { label: 'oss', lane: null };
  // every documented example
  assert.strictEqual(programRowLabel('oss/opensource', lane), 'opensource');
  assert.strictEqual(programRowLabel('opensource: r19 lint', lane), 'r19 lint');
  assert.strictEqual(programRowLabel('oss/opensource: r19 lint', lane), 'r19 lint');
  assert.strictEqual(programRowLabel('oss: triage', em), 'triage');
  assert.strictEqual(programRowLabel('oss', em), 'oss');
  assert.strictEqual(programRowLabel('oss-opensource', lane), 'oss-opensource');
  // empty-result guard: stripping everything keeps the FULL title
  assert.strictEqual(programRowLabel('oss: ', em), 'oss: ');
  assert.strictEqual(programRowLabel('opensource: ', lane), 'opensource: ');
  // a title equal to `<key>/` strips to nothing -> unchanged
  assert.strictEqual(programRowLabel('oss/', lane), 'oss/');
  // program / key missing -> unchanged
  assert.strictEqual(programRowLabel('oss: triage', null), 'oss: triage');
  assert.strictEqual(programRowLabel('oss: triage', {}), 'oss: triage');
  assert.strictEqual(programRowLabel('oss: triage', { lane: 'opensource' }), 'oss: triage');
  // the lane form applies only when lane is a non-empty string
  assert.strictEqual(programRowLabel('opensource: x', { label: 'oss', lane: '' }), 'opensource: x');
  assert.strictEqual(programRowLabel('opensource: x', { label: 'oss' }), 'opensource: x');
  // repeated prefix: at most 3 passes
  assert.strictEqual(programRowLabel('oss: oss: oss: oss: x', em), 'oss: x');
});

test('relabelProgramRowHtml relabels plain title spans and adds the full-title tooltip', () => {
  const lane = { id: 'p1', label: 'oss', lane: 'opensource' };
  const em = { id: 'p1', label: 'oss', lane: null };
  const h = { escHtml: escAll };
  assert.deepStrictEqual(PROGRAM_ROW_TITLE_CLASSES, ['label', 'recent-msg-text', 'session-title']);
  // the sidebar .label shape: a lane's session title is `<label>/<lane>`
  assert.strictEqual(
    relabelProgramRowHtml('<span class="label">oss/opensource</span>', lane, h),
    '<span class="label" title="oss/opensource">opensource</span>',
  );
  // the Recent .recent-msg-text shape
  assert.strictEqual(
    relabelProgramRowHtml('<span class="recent-msg-text">opensource: r19 lint</span>', lane, h),
    '<span class="recent-msg-text" title="opensource: r19 lint">r19 lint</span>',
  );
  // the phone .session-title shape
  assert.strictEqual(
    relabelProgramRowHtml('<span class="session-title">oss: triage</span>', em, h),
    '<span class="session-title" title="oss: triage">triage</span>',
  );
  // an existing title attribute is kept, never overwritten
  assert.strictEqual(
    relabelProgramRowHtml('<span class="label" title="keep me">oss: triage</span>', em, h),
    '<span class="label" title="keep me">triage</span>',
  );
  // a span with child markup (a filter highlight) is byte-identical
  const highlighted = '<span class="label">a<mark>b</mark></span>';
  assert.strictEqual(relabelProgramRowHtml(highlighted, lane, h), highlighted);
  // non-title spans and the surrounding html are byte-identical
  const other = '<div class="row"><span class="program-marker">program</span><span class="badge">3</span></div>';
  assert.strictEqual(relabelProgramRowHtml(other, lane, h), other);
  // escaping round-trips: `R&amp;D` stays exactly one entity, in the text and the tooltip
  const amp = relabelProgramRowHtml('<span class="label">oss: R&amp;D</span>', em, h);
  assert.strictEqual(amp, '<span class="label" title="oss: R&amp;D">R&amp;D</span>');
  assert.ok(!/&amp;amp;/.test(amp), 'no double escaping');
  // a non-string input never throws and comes back as a string
  assert.strictEqual(typeof relabelProgramRowHtml(null, lane, h), 'string');
  assert.strictEqual(relabelProgramRowHtml(5, lane, h), '5');
});

test('recentProgramRowsHtml relabels grouped rows only', () => {
  const lane = { id: 'p1', label: 'oss', role: 'tl', lane: 'opensource' };
  const rows = [
    { id: 'em', program: { id: 'p1', label: 'oss', role: 'em' }, title: 'oss' },
    { id: 't1', program: lane, title: 'oss/opensource' },
    { id: 'w1', program: lane, parentId: 't1', agentRole: 'worker', title: 'opensource: r19 lint' },
    { id: 'n1', program: null, title: 'plain row' },
  ];
  const itemHtml = (row) => `<div><span class="recent-msg-text">${escAll(row.title)}</span></div>`;
  const html = recentProgramRowsHtml(rows, { itemHtml, escHtml: escAll });
  assert.match(html, />opensource</);
  assert.match(html, /title="oss\/opensource"/);
  assert.match(html, />r19 lint</);
  assert.match(html, /title="opensource: r19 lint"/);
  // the non-program row is the caller's own output, byte for byte
  assert.ok(html.endsWith(itemHtml(rows[3], null)), 'the non-program row is verbatim');
});

test('phoneProgramRowsHtml relabels the lead row and its worker rows (one unit string)', () => {
  const program = { id: 'p1', label: 'oss', role: 'tl', lane: 'opensource' };
  const lead = { id: 't1', program, title: 'oss/opensource', workers: [{ id: 'w1', title: 'opensource: r19 lint' }] };
  const plain = { id: 'n1', program: null, title: 'plain row' };
  const unitHtml = (card) => {
    const leadRow = `<div class="lead"><span class="session-title">${escAll(card.title)}</span></div>`;
    const kids = card.workers
      ? card.workers.map((w) => `<div class="w"><span class="session-title">${escAll(w.title)}</span></div>`).join('') : '';
    return leadRow + kids;
  };
  const out = phoneProgramRowsHtml([lead, plain], { itemHtml: unitHtml, escHtml: escAll });
  assert.strictEqual(out.cardCount, 2);
  assert.match(out[0], />opensource</);
  assert.match(out[0], /title="oss\/opensource"/);
  assert.match(out[0], />r19 lint</);
  assert.match(out[0], /title="opensource: r19 lint"/);
  // the non-program card is the caller's own output, byte for byte
  assert.strictEqual(out[1], unitHtml(plain, null), 'the non-program card is verbatim');
});

// ------------------------------------------------------------------------------------------

test('the group header renders program.label and repeats the FULL text in title=', () => {
  const long = 'T'.repeat(160);
  const label = 'my oss work'; // the EM session title, read through the payload's `label`
  // The desktop Recent group (groupByProgram -> recentProgramRowsHtml)
  const rows = [{ id: 'em', program: { id: 'p1', label, role: 'em' } }];
  const html = recentProgramRowsHtml(rows, { itemHtml: (r) => `<div data-row="${r.id}"></div>`, escHtml: escAll });
  assert.ok(html.includes(`data-program-label="${label}"`), 'the label rides on data-program-label');
  assert.ok(!html.includes('data-program-slug'), 'the retired attribute is gone');
  assert.ok(html.includes(`<span class="program-sep-label" title="${label}">${label}</span>`),
    'the header span shows the label and carries it in title=');

  // CSS ellipsizes .program-sep-label; the 160-char text is still complete in the span AND the tooltip
  const longRows = [{ id: 'em', program: { id: 'p1', label: long, role: 'em' } }];
  const longHtml = recentProgramRowsHtml(longRows, { itemHtml: (r) => `<div data-row="${r.id}"></div>`, escHtml: escAll });
  assert.ok(longHtml.includes(`<span class="program-sep-label" title="${long}">${long}</span>`),
    'a 160-char label is full in both the span and title=');

  // The phone header (phoneProgramRowsHtml)
  const cards = [{ id: 'em', program: { id: 'p1', label: long, role: 'em' } }];
  const phone = phoneProgramRowsHtml(cards, { itemHtml: (c) => `<div data-row="${c.id}"></div>`, escHtml: escAll });
  assert.ok(phone[0].includes(`data-program-label="${long}"`), 'the phone header carries the label');
  assert.ok(phone[0].includes(`<span class="program-sep-label" title="${long}">${long}</span>`));
});

test('legacy `<label>/<lane>: ` titles still render stripped; a bare lane title is unchanged', () => {
  const lane = { id: 'p1', label: 'oss', role: 'tl', lane: 'transform' };
  // An old row titled `oss/transform` or `transform: fix x` under label `oss`, lane `transform`
  assert.strictEqual(programRowLabel('oss/transform', lane), 'transform');
  assert.strictEqual(programRowLabel('transform: fix x', lane), 'fix x');
  assert.strictEqual(programRowLabel('oss/transform: fix x', lane), 'fix x');
  // A NEW lane row titled just `transform` renders as `transform`
  assert.strictEqual(programRowLabel('transform', lane), 'transform');
  // the lane forms strip even when the key (label) is empty ...
  assert.strictEqual(programRowLabel('transform: fix x', { label: '', lane: 'transform' }), 'fix x');
  // ... and only BOTH-empty returns the title unchanged
  assert.strictEqual(programRowLabel('transform: fix x', { label: '', lane: '' }), 'transform: fix x');
  assert.strictEqual(programRowLabel('transform: fix x', {}), 'transform: fix x');

  // ... and through the renderer, an old row keeps its stripped text (never shown raw)
  const itemHtml = (row) => `<div><span class="recent-msg-text">${escAll(row.title)}</span></div>`;
  const legacy = recentProgramRowsHtml([{ id: 't1', program: lane, title: 'oss/transform' }], { itemHtml, escHtml: escAll });
  assert.match(legacy, />transform</);
  assert.ok(!legacy.includes('>oss/transform<'));
  const fresh = recentProgramRowsHtml([{ id: 't2', program: lane, title: 'transform' }], { itemHtml, escHtml: escAll });
  assert.match(fresh, />transform</);
});

// --- payload helper -----------------------------------------------------------------------------

function fakeDb(memberRows) {
  const calls = { prepare: 0, sql: [] };
  const handle = {
    prepare(sql) {
      calls.prepare += 1;
      calls.sql.push(sql);
      return { all: () => memberRows };
    },
  };
  return { handle, calls };
}

// The row shape readMembershipMap's NEW query returns: the program LABEL comes from the
// program's EM session title (`em_title`), else `program_title`; lane from program_lanes; em_session_id.
const MEMBER_ROWS = [
  { session_id: 'em1', program_id: 'p1', role: 'em', ticket_id: null, program_title: 'OSS', em_title: 'Oss Program', lane_slug: null, em_session_id: 'em1' },
  { session_id: 'tl1', program_id: 'p1', role: 'tl', ticket_id: 'tk1', program_title: 'OSS', em_title: 'Oss Program', lane_slug: 'lane-one', em_session_id: 'em1' },
];

test('payload helper: programFieldFor returns the program value and null for a non-member', () => {
  const { handle } = fakeDb(MEMBER_ROWS);
  assert.deepStrictEqual(programFieldFor('em1', { db: handle }), { id: 'p1', label: 'Oss Program', role: 'em', ticketId: null, lane: null, emSessionId: 'em1' });
  assert.deepStrictEqual(programFieldFor('tl1', { db: handle }), { id: 'p1', label: 'Oss Program', role: 'tl', ticketId: 'tk1', lane: 'lane-one', emSessionId: 'em1' });
  assert.strictEqual(programFieldFor('nope', { db: handle }), null);
  assert.strictEqual(programFieldFor('', { db: handle }), null);
});

test('payload helper: annotateProgramRows reads the membership table ONCE for N rows', () => {
  const { handle, calls } = fakeDb(MEMBER_ROWS);
  const rows = [
    { id: 'em1' },
    { id: 'tl1' },
    { id: 'w1', parentAgentSessionId: 'tl1' },
    { id: 'stranger' },
  ];
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(calls.prepare, 1, 'one read for the whole list');
  assert.strictEqual(rows[0].program.role, 'em');
  assert.strictEqual(rows[1].program.role, 'tl');
  // A worker is a member through its lead
  assert.strictEqual(rows[2].program.role, 'tl');
  // the field is ALWAYS present; a non-member is null, never omitted
  assert.strictEqual(rows[3].program, null);
  assert.ok(Object.prototype.hasOwnProperty.call(rows[3], 'program'));

  // a SECOND list inside the TTL is served from the cache (still one read)
  annotateProgramRows([{ id: 'em1' }], { db: handle });
  assert.strictEqual(calls.prepare, 1, 'cache hit inside the TTL');
});

test('payload helper: the cache expires after PROGRAM_FIELD_TTL_MS and can be invalidated by a writer', () => {
  const { handle, calls } = fakeDb(MEMBER_ROWS);
  assert.strictEqual(PROGRAM_FIELD_TTL_MS, 30_000);
  programFieldFor('em1', { db: handle, ttlMs: 0 });
  programFieldFor('em1', { db: handle, ttlMs: 0 });
  assert.strictEqual(calls.prepare, 2, 'ttlMs 0 re-reads every call');
  invalidateProgramCache({ db: handle });
  programFieldFor('em1', { db: handle, ttlMs: 30_000 });
  assert.strictEqual(calls.prepare, 3, 'invalidateProgramCache drops the entry');
});

test('payload helper: an unreadable handle degrades to no program, never throws', () => {
  const throwing = { prepare() { throw new Error('no such table: program_members'); } };
  assert.strictEqual(programFieldFor('em1', { db: throwing }), null);
  const rows = [{ id: 'em1' }];
  assert.strictEqual(annotateProgramRows(rows, { db: throwing }), rows);
  assert.strictEqual(rows[0].program, null);
  // no handle at all is still "no program", not a throw
  assert.strictEqual(programFieldForRow({ id: 'x', parentAgentSessionId: 'y' }, { db: null }), null);
  assert.deepStrictEqual(annotateProgramRows([], { db: null }), []);
});

test('payload helper: the query is right against the REAL programs/program_members schema', () => {
  // The unit tests above answer from a fake handle; this one proves the SQL and the row shapes
  // against the DDL the migration actually creates (lib/migrations), so a renamed column or table
  // cannot pass here. In-memory, so nothing touches a real data dir.
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE programs (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, em_ctm_session_id TEXT NOT NULL,
    charter_json TEXT NOT NULL, charter_version INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK (state IN ('active','paused','ended')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT)`);
  db.exec(`CREATE TABLE program_members (
    ctm_session_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(id),
    role TEXT NOT NULL CHECK (role IN ('em','tl')), ticket_id TEXT,
    rulings_seen_version INTEGER NOT NULL DEFAULT 0, joined_at TEXT NOT NULL)`);
  // The lane slug comes from program_lanes (only the columns the query reads); the change adds `ended_json`.
  db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(id), slug TEXT NOT NULL, ended_json TEXT)');
  // The label JOIN reaches ctm_sessions on the SAME core handle, and the lane-report
  // subquery reaches program_reports (v64-program-store.js: the program tables sit beside ctm_sessions).
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE program_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, state TEXT NOT NULL)');
  db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('p1', 'oss', 'OSS start copy', 'em1', '{}', 'active', '2026-11-06', '2026-11-06');
  // p2's EM session is NOT on this host: the label falls back to programs.title (the second choice).
  db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('p2', 'voice', 'Voice Program', 'em-remote', '{}', 'active', '2026-11-06', '2026-11-06');
  const join = db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)');
  join.run('em1', 'p1', 'em', null, '2026-11-06');
  join.run('tl1', 'p1', 'tl', 'tk1', '2026-11-06');
  join.run('tl2', 'p2', 'tl', null, '2026-11-06');
  db.prepare('INSERT INTO program_lanes (ticket_id, program_id, slug) VALUES (?,?,?)').run('tk1', 'p1', 'lane-one');
  db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?,?)').run('em1', 'Oss Program');
  const rows = [{ id: 'em1' }, { sessionId: 'tl1' }, { id: 'w1', parentAgentSessionId: 'tl1' }, { id: 'tl2' }, { id: 'nobody' }];
  assert.strictEqual(annotateProgramRows(rows, { db }), rows);
  // The EM session's title wins over the start-time copy
  assert.deepStrictEqual(rows[0].program, { id: 'p1', label: 'Oss Program', role: 'em', ticketId: null, lane: null, emSessionId: 'em1', emPinned: false });
  assert.deepStrictEqual(rows[1].program, { id: 'p1', label: 'Oss Program', role: 'tl', ticketId: 'tk1', lane: 'lane-one', emSessionId: 'em1', emPinned: false });
  assert.deepStrictEqual(rows[2].program, { id: 'p1', label: 'Oss Program', role: 'tl', ticketId: 'tk1', lane: 'lane-one', emSessionId: 'em1', emPinned: false });
  // ... and with no EM session row the label is programs.title — the EM ID is still the program's own
  assert.deepStrictEqual(rows[3].program, { id: 'p2', label: 'Voice Program', role: 'tl', ticketId: null, lane: null, emSessionId: 'em-remote' });
  assert.strictEqual(rows[4].program, null);

  // A real database whose program tables were never created is "no program", not a throw.
  const bare = new Database(':memory:');
  const bareRows = [{ id: 'em1' }];
  assert.strictEqual(annotateProgramRows(bareRows, { db: bare }), bareRows);
  assert.strictEqual(bareRows[0].program, null);
  db.close();
  bare.close();
});

// --- A box's rows keep the program their own machine stamped -------------
// A row whose
// `machine` is a non-empty string is another machine's row -- the box already stamped `program`
// from ITS program_members, and the hub's own membership table must not overwrite it (Prometheus
// honor_labels / Kubernetes ownerReferences: the source owns the label).

test('a remote row keeps the exact program object it arrived with, in both branches', () => {
  const delivered = { id: 'prg_x', label: 'merge', role: 'em', ticketId: null, lane: null };
  // (a) EMPTY hub membership map -> the empty-map branch must still preserve the delivered object.
  const emptyRows = [{ id: 'em1', machine: 'box-a', program: delivered }];
  annotateProgramRows(emptyRows, { db: null });
  assert.strictEqual(emptyRows[0].program, delivered, 'the empty-map branch preserves the delivered object');

  // (b) NON-EMPTY hub map whose entry for this very id names a DIFFERENT program -> main loop.
  // MEMBER_ROWS maps em1 -> p1; the box delivered prg_x, and prg_x must win.
  const { handle } = fakeDb(MEMBER_ROWS);
  const rows = [
    { id: 'em1', machine: 'box-a', program: delivered },
    { id: 'tl1', machine: 'box-alpha', program: { id: 'prg_y', label: 'verify-fix', role: 'tl', ticketId: 'tk9' } },
  ];
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(rows[0].program, delivered, 'the hub map never overwrites a remote row');
  assert.strictEqual(rows[0].program.id, 'prg_x');
  assert.strictEqual(rows[1].program.id, 'prg_y');
  assert.strictEqual(rows[1].program.label, 'verify-fix');
});

test('a remote row with no / null / non-object program gets null, never the hub lookup', () => {
  // em1/tl1 ARE hub members: nothing about that may leak onto a remote row that delivered no program.
  const { handle } = fakeDb(MEMBER_ROWS);
  const rows = [
    { id: 'em1', machine: 'box-a' },
    { id: 'tl1', machine: 'box-a', program: null },
    { id: 'tl1', machine: 'box-a', program: 'oss' },
  ];
  annotateProgramRows(rows, { db: handle });
  for (const row of rows) {
    assert.strictEqual(row.program, null);
    assert.ok(Object.prototype.hasOwnProperty.call(row, 'program'), 'the field is still always present');
  }
  // ... and in the empty-map branch too.
  const empty = [{ id: 'x', machine: 'box-a' }, { id: 'y', machine: 'box-a', program: null }];
  annotateProgramRows(empty, { db: null });
  assert.strictEqual(empty[0].program, null);
  assert.strictEqual(empty[1].program, null);
});

test('local rows (no machine, or machine \'\') behave exactly as before', () => {
  const { handle } = fakeDb(MEMBER_ROWS);
  const rows = [
    { id: 'em1' },                        // no machine at all -> local
    { id: 'tl1', machine: '' },           // explicit empty machine -> local
    { id: 'stranger', machine: '' },      // local non-member -> null
  ];
  annotateProgramRows(rows, { db: handle });
  assert.deepStrictEqual(rows[0].program, { id: 'p1', label: 'Oss Program', role: 'em', ticketId: null, lane: null, emSessionId: 'em1', emPinned: false });
  assert.strictEqual(rows[1].program.role, 'tl');
  assert.strictEqual(rows[2].program, null);
});

// --- _groupWorkerUnits is the WORKER pass only; the tree owns program placement --------
// The program pass moved into
// `active-session-tree.js` (flattenActiveSessionTree) and no longer runs after emission, so
// _groupWorkerUnits never mints a `program:` unit and never reorders the caller's units. It lives in
// the frozen public/index.html, so slice it out and run it in a vm sandbox with the REAL worker-tree
// helpers, following tests-integration/sidebar-worker-nesting.test.js.

const fs = require('node:fs');
const nodePath = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const workerTree = require('../public/js/core/worker-tree.js');
const ACTIVE_TREE = require('../public/js/core/active-session-tree.js');

function indexHtmlSource() {
  return fs.readFileSync(nodePath.join(__dirname, '..', 'public', 'index.html'), 'utf8');
}

function loadGroupWorkerUnits() {
  const src = extractFunctionSource(indexHtmlSource(), '_groupWorkerUnits', { kind: 'function' }).text;
  const sandbox = {
    ACTIVE_TREE_MAX_INDENT_DEPTH: ACTIVE_TREE.ACTIVE_TREE_MAX_INDENT_DEPTH,
    // The REAL nesting rule under test (public/js/core/worker-tree.js).
    groupWorkerRows: workerTree.groupWorkerRows,
    nativeSubagentRows: workerTree.nativeSubagentRows,
    nativeSubagentRowHtml: workerTree.nativeSubagentRowHtml,
    escHtml: (v) => String(v == null ? '' : v),
    providerIconSvg: () => '<svg></svg>',
    statusTagClasses: (st) => 'status-tag ' + st.cls,
    window: {},
    state: { sessions: new Map() },
    WORKER_LEADLESS_KEY: workerTree.WORKER_LEADLESS_KEY,
    WORKER_LEADLESS_TITLE: workerTree.WORKER_LEADLESS_TITLE,
    _workerRowHtml: (id, s, parent, nested, depth) => `<div class="session-item worker" data-depth="${depth}">${id}</div>`,
    _workerParentToggleHtml: (id, kids, title, depth) => `<div class="worker-toggle" data-depth="${depth}">${id}</div>`,
    _isWorkerGroupExpanded: () => true,
  };
  vm.createContext(sandbox); sandbox.window = Object.assign(sandbox, { splitFoldedKids: workerTree.splitFoldedKids, workerDoneFoldHtml: workerTree.workerDoneFoldHtml, activeSessionJsArg: (value) => String(value || '') }); // _groupWorkerUnits reaches the finished-kid split and the "N done" sub-toggle through `window.` (worker-tree.js is a classic page script, so its top-level functions ARE window properties) -- window === the vm global, with the REAL helpers
  vm.runInContext(`${src}\n;globalThis.__groupWorkerUnits = _groupWorkerUnits;`, sandbox);
  return sandbox.__groupWorkerUnits;
}

test('_groupWorkerUnits never mints a program unit — the tree placed every program already', () => {
  const gwu = loadGroupWorkerUnits();
  const sessions = [
    ['em', { id: 'em', meta: { program: { id: 'p1', label: 'merge', role: 'em' } } }],
    ['t1', { id: 't1', meta: { program: { id: 'p1', label: 'merge', role: 'tl' } } }],
    ['n1', { id: 'n1', meta: {} }],
  ];
  const units = [
    { key: 'sess:n1', html: '<div class="session-item" data-depth="0">n1</div>' },
    { key: 'sess:em', html: '<div class="session-item" data-depth="0">em</div>' },
    { key: 'sess:t1', html: '<div class="session-item" data-depth="1">t1</div>' },
  ];
  const out = gwu(units, sessions);
  assert.strictEqual(out, units, 'with no worker rows the caller units pass through byte-identical');
  assert.ok(!out.some((u) => String(u.key).startsWith('program:')), 'no post-emission program unit');
});

test('no early exit of _groupWorkerUnits calls the retired program pass (no bare `return units;` bypass)', () => {
  const src = extractFunctionSource(indexHtmlSource(), '_groupWorkerUnits', { kind: 'function' }).text;
  assert.ok(!/sidebarProgramUnits/.test(src), 'the program pass no longer runs in the Active list (the move deletes it)');
  assert.match(src, /return units;/);
});

test('a native row nests under its lead at the lead\'s depth + 1, in the shared icon slot', () => {
  const gwu = loadGroupWorkerUnits();
  const sessions = [
    ['lead', { id: 'lead', meta: { native_subagents: { items: [{ key: 'a', provider: 'codex', kind: 'task', status: 'running' }] } } }],
  ];
  const atDepth = (depth) => [{ key: 'sess:lead', html: `<div class="session-item" data-depth="${depth}">lead</div>` }];
  const d0 = gwu(atDepth(0), sessions);
  const d1 = gwu(atDepth(1), sessions);
  const native0 = d0.find((u) => u.key === 'native:lead:a');
  const native1 = d1.find((u) => u.key === 'native:lead:a');
  assert.ok(native0 && native1, 'the native row is emitted under its lead at both lead depths');
  assert.match(native0.html, /data-depth="1"/);
  assert.match(native1.html, /data-depth="2"/);
  assert.match(native0.html, /class="session-icon-slot"/);
});

test('_groupWorkerUnits with no program at all returns the caller\'s units unchanged', () => {
  const gwu = loadGroupWorkerUnits();
  const sessions = [['a', { id: 'a', meta: {} }]];
  const units = [{ key: 'sess:a', html: '<div>a</div>' }];
  assert.strictEqual(gwu(units, sessions), units, 'with no worker rows the same array comes back');
});

// --- The Active Sessions tree model ---------------------------------------------------------
// The tree module's API.
// Pure module: no server, no browser. `entries` are the renderer's [id, session] pairs and the
// session keeps its data under `.meta`, exactly as the wire payload does.
(function () {
  const tree = require('../public/js/core/active-session-tree.js');

  const meta = (fields) => ({ meta: fields || {} });
  const pair = (id, fields) => [id, meta(fields)];
  const member = (programId, role, fields) => Object.assign({ program: { id: programId, label: programId + ' label', role: role } }, fields || {});
  const deps = (over) => Object.assign({
    bucketOf: (id, s) => s.meta.bucket || 'idle',
    compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
    comparePinned: (a, b) => (a[1].meta.pinOrder || 0) - (b[1].meta.pinOrder || 0),
    isPinned: (s) => s.meta.pinned === true,
  }, over || {});

  test('module: exports, @provides header and the 3-level indent cap', () => {
    assert.deepStrictEqual(
      Object.keys(tree).sort(),
      ['ACTIVE_TREE_MAX_INDENT_DEPTH', 'buildActiveSessionTree', 'flattenActiveSessionTree',
        'limitActiveSessionTree', 'programExpanded', 'programLanesChipHtml', 'programRollup'],
    );
    assert.strictEqual(tree.ACTIVE_TREE_MAX_INDENT_DEPTH, 3);
    const src = fs.readFileSync(nodePath.join(__dirname, '..', 'public', 'js', 'core', 'active-session-tree.js'), 'utf8');
    assert.match(src, /^\/\/@provides: buildActiveSessionTree, limitActiveSessionTree, flattenActiveSessionTree, programRollup, programExpanded, programLanesChipHtml, ACTIVE_TREE_MAX_INDENT_DEPTH$/m);
    // the page loads both tree scripts on the shared core script line (0 added lines), after program-groups.js
    const html = indexHtmlSource();
    assert.match(html, /<script src="js\/core\/active-session-tree\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
    assert.match(html, /<script src="js\/core\/active-session-tree-ui\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
    assert.ok(html.indexOf('js/core/program-groups.js') < html.indexOf('js/core/active-session-tree.js'));
  });

  test('a pinned EM takes its whole program — lanes and all — into the pinned section', () => {
    const entries = [
      pair('em', member('p1', 'em', { pinned: true, bucket: 'idle' })),
      pair('t1', member('p1', 'tl', { bucket: 'running' })),
      pair('t2', member('p1', 'tl', { bucket: 'running' })),
      pair('t3', member('p1', 'tl', { bucket: 'idle' })),
      pair('t4', member('p1', 'tl', { bucket: 'waiting' })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.deepStrictEqual(out.sections.map((s) => [s.kind, s.key, s.count]), [['pinned', 'pinned', 1]]);
    const root = out.sections[0].roots[0];
    assert.strictEqual(root.kind, 'program');
    assert.strictEqual(root.programId, 'p1');
    assert.strictEqual(root.label, 'p1 label');
    assert.strictEqual(root.pinned, true);
    assert.strictEqual(root.em, entries[0]);
    assert.deepStrictEqual(root.lanes.map((l) => l.entry[0]), ['t1', 't2', 't3', 't4']);
    assert.deepStrictEqual(root.counts, { lanes: 4, running: 2, waiting: 1 });
    assert.strictEqual(root.rollup, 'waiting');
    assert.deepStrictEqual(root.lanes.map((l) => l.workers), [[], [], [], []]);
    // no bucket section may hold a lane of a pinned program
    assert.deepStrictEqual(out.sections.filter((s) => s.kind === 'bucket'), []);
  });

  test('a TL pin is ignored for placement (the pin is on the EM only)', () => {
    const entries = [
      pair('tl', member('p1', 'tl', { pinned: true, bucket: 'running' })),
      pair('plain', { pinned: true, bucket: 'running' }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.deepStrictEqual(out.sections.map((s) => s.key), ['pinned', 'running']);
    assert.deepStrictEqual(out.sections[0].roots.map((r) => r.id), ['plain']);
    assert.strictEqual(out.sections[1].roots[0].kind, 'program');
    assert.strictEqual(out.sections[1].roots[0].pinned, false);
  });

  test('an unpinned program is placed by its rollup (waiting > running > idle)', () => {
    const cases = [
      { lanes: ['running', 'idle', 'waiting'], expect: 'waiting' },
      { lanes: ['running', 'idle', 'idle'], expect: 'running' },
      { lanes: ['idle', 'idle'], expect: 'idle' },
    ];
    for (const scenario of cases) {
      const entries = [pair('em', member('p1', 'em', { bucket: 'idle' }))]
        .concat(scenario.lanes.map((bucket, i) => pair('t' + (i + 1), member('p1', 'tl', { bucket }))));
      const out = tree.buildActiveSessionTree(entries, deps());
      assert.deepStrictEqual(out.sections.map((s) => [s.kind, s.key, s.count]), [['bucket', scenario.expect, 1]]);
      assert.strictEqual(out.sections[0].roots[0].rollup, scenario.expect);
    }
  });

  test('workers never change the rollup (a program whose only running row is a worker is idle)', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'idle' })),
      pair('t1', member('p1', 'tl', { bucket: 'idle' })),
      pair('w1', { agentRole: 'worker', parentAgentSessionId: 't1', bucket: 'running' }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.deepStrictEqual(out.sections.map((s) => s.key), ['idle']);
    const root = out.sections[0].roots[0];
    assert.strictEqual(root.rollup, 'idle');
    assert.deepStrictEqual(root.counts, { lanes: 1, running: 0, waiting: 0 });
    assert.strictEqual(root.lanes[0].workers.length, 1);
    assert.strictEqual(root.lanes[0].workers[0], entries[2]);
  });

  test('count is the number of ROOTS — 9 plain running sessions + 1 running program = 10', () => {
    const entries = [];
    for (let i = 0; i < 9; i += 1) entries.push(pair('s' + i, { bucket: 'running' }));
    entries.push(pair('em', member('p9', 'em', { bucket: 'idle' })));
    entries.push(pair('t1', member('p9', 'tl', { bucket: 'running' })));
    entries.push(pair('t2', member('p9', 'tl', { bucket: 'running' })));
    const out = tree.buildActiveSessionTree(entries, deps());
    const running = out.sections.find((s) => s.key === 'running');
    assert.strictEqual(running.kind, 'bucket');
    assert.strictEqual(running.count, 10);
    assert.strictEqual(running.roots.length, 10);
    assert.strictEqual(running.roots.filter((r) => r.kind === 'program').length, 1);
    assert.ok(!out.sections.some((s) => s.key === 'idle'), 'the EM row does not draw its own bucket section');
  });

  test('a program whose EM is absent yields one root with em null, placed by its lanes', () => {
    const entries = [pair('t1', member('p7', 'tl', { bucket: 'running' }))];
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.deepStrictEqual(out.sections.map((s) => [s.kind, s.key, s.count]), [['bucket', 'running', 1]]);
    const root = out.sections[0].roots[0];
    assert.strictEqual(root.kind, 'program');
    assert.strictEqual(root.em, null);
    assert.strictEqual(root.rollup, 'running');
    assert.strictEqual(root.pinned, false);
    assert.deepStrictEqual(root.lanes.map((l) => l.entry[0]), ['t1']);
  });

  test('a worker whose lead is not in the entries becomes a plain root flagged leadless', () => {
    const entries = [
      pair('w1', { agentRole: 'worker', parentAgentSessionId: 'ghost', bucket: 'running' }),
      pair('n1', { agentRole: 'native', parentAgentSessionId: 'ghost', bucket: 'idle' }),
      pair('s1', { bucket: 'idle' }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const roots = out.sections.flatMap((s) => s.roots);
    const w1 = roots.find((r) => r.id === 'w1');
    assert.strictEqual(w1.kind, 'session');
    assert.strictEqual(w1.leadless, true);
    assert.deepStrictEqual(w1.workers, []);
    const n1 = roots.find((r) => r.id === 'n1');
    assert.strictEqual(n1.kind, 'session');
    assert.strictEqual(n1.leadless, true);
    assert.strictEqual(roots.find((r) => r.id === 's1').leadless, undefined);
  });

  test('a depth-0 lead keeps its children — a plain root and a program EM both nest workers', () => {
    const entries = [
      pair('s1', { bucket: 'running' }),
      pair('sw', { agentRole: 'worker', parentAgentSessionId: 's1', bucket: 'running' }),
      pair('em', member('p1', 'em', { bucket: 'running' })),
      pair('ew', { agentRole: 'worker', parentAgentSessionId: 'em', bucket: 'running' }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const roots = out.sections.flatMap((s) => s.roots);
    const plain = roots.find((r) => r.id === 's1');
    assert.deepStrictEqual(plain.workers, [entries[1]]);
    const program = roots.find((r) => r.kind === 'program');
    assert.deepStrictEqual(program.workers, [entries[3]]);
    assert.strictEqual(program.rollup, 'running');
  });

  test('lanes are ordered by compareRows inside their program, and roots inside a bucket', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'running', order: 0 })),
      pair('t2', member('p1', 'tl', { bucket: 'idle', order: 2 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
      pair('z', { bucket: 'running', order: 9 }),
      pair('a', { bucket: 'running', order: 3 }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const running = out.sections.find((s) => s.key === 'running');
    assert.deepStrictEqual(running.roots.map((r) => (r.kind === 'program' ? r.programId : r.id)), ['p1', 'a', 'z']);
    assert.deepStrictEqual(running.roots[0].lanes.map((l) => l.entry[0]), ['t1', 't2']);
  });

  test('tab_order is one flat section in input order; grouped sections follow the compareRows sort', () => {
    const entries = [
      pair('b', { bucket: 'idle', order: 2 }),
      pair('a', { bucket: 'running', order: 1 }),
      pair('c', { bucket: 'exited', order: 3 }),
    ];
    const flat = tree.buildActiveSessionTree(entries, deps({ mode: 'tab_order' }));
    assert.deepStrictEqual(flat.sections.map((s) => [s.kind, s.key]), [['flat', 'flat']]);
    assert.deepStrictEqual(flat.sections[0].roots.map((r) => r.id), ['b', 'a', 'c']);

    const grouped = tree.buildActiveSessionTree(entries, deps({ mode: 'grouped', groupKeyOf: (root) => 'g-' + root.id }));
    assert.deepStrictEqual(grouped.sections.map((s) => [s.kind, s.key]), [['group', 'g-a'], ['group', 'g-b'], ['group', 'g-c']]);
    assert.deepStrictEqual(grouped.sections.map((s) => s.roots.map((r) => r.id)), [['a'], ['b'], ['c']]);
  });

  test('programExpanded — collapsed by default, an explicit boolean wins, filtering is always expanded', () => {
    assert.strictEqual(tree.programExpanded({}, 'p1'), false);
    assert.strictEqual(tree.programExpanded(undefined, 'p1'), false);
    assert.strictEqual(tree.programExpanded(null, 'p1', {}), false);
    assert.strictEqual(tree.programExpanded({ p1: true }, 'p1'), true);
    assert.strictEqual(tree.programExpanded({ p1: false }, 'p1'), false);
    assert.strictEqual(tree.programExpanded({ p1: false }, 'p1', { filtering: true }), true);
    assert.strictEqual(tree.programExpanded({ p1: true }, 'p1', { filtering: true }), true);
    assert.strictEqual(tree.programExpanded({ p1: 'yes' }, 'p1'), false, 'only an explicit boolean counts');
    assert.strictEqual(tree.programExpanded({ '1': true }, 1), true);
  });

  test('programRollup: waiting wins outright, else the lowest rank; workers and unknown buckets never throw', () => {
    const buckets = { a: 'idle', b: 'running', c: 'waiting', x: 'weird' };
    const bucketOf = (id) => buckets[id] || 'idle';
    assert.strictEqual(tree.programRollup([['b', {}], ['a', {}]], bucketOf), 'running');
    assert.strictEqual(tree.programRollup([['c', {}], ['b', {}]], bucketOf), 'waiting');
    assert.strictEqual(tree.programRollup([['x', {}], ['a', {}]], bucketOf), 'idle', 'an unknown bucket ranks last');
    assert.strictEqual(tree.programRollup([], bucketOf), 'idle');
    assert.strictEqual(tree.programRollup(undefined, undefined), 'idle');
  });

  // --- flattenActiveSessionTree + limitActiveSessionTree ---
  // The flattened unit html echoes the ctx it was handed, so the assertions read the tree's decisions
  // (depth, chip, hasActive, section) rather than the renderer's markup.
  const rowFor = (id, s, ctx) => `<r id="${id}" d="${ctx.depth}"${ctx.lane === true ? ' lane="1"' : ''}${ctx.hasActive === true ? ' active="1"' : ''}${ctx.pinnedRoot === true ? ' pin="1"' : ''}>${ctx.chipHtml || ''}</r>`;
  const flattenUnits = (out, over) => tree.flattenActiveSessionTree(out, Object.assign({
    sepHtml: (section) => `<sep>${section.key}:${section.count}`,
    rowHtml: rowFor,
    syntheticHeadHtml: (root, ctx) => `<head id="${root.programId}">${ctx.chipHtml || ''}</head>`,
    escHtml: (v) => String(v == null ? '' : v),
    jsArg: (v) => String(v == null ? '' : v),
  }, over || {}));
  const unitKeys = (units) => units.map((u) => u.key);
  const unitHtml = (units, key) => (units.find((u) => u.key === key) || {}).html || '';

  test('flatten emits the separator + the EM row (with chip) and NO lane while collapsed', () => {
    const entries = [
      pair('plain1', { bucket: 'running', order: 1 }),
      pair('plain2', { bucket: 'running', order: 2 }),
      pair('em', member('p1', 'em', { bucket: 'idle', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
      pair('t2', member('p1', 'tl', { bucket: 'running', order: 2 })),
      pair('t3', member('p1', 'tl', { bucket: 'idle', order: 3 })),
      pair('t4', member('p1', 'tl', { bucket: 'waiting', order: 4 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.deepStrictEqual(out.sections.map((s) => [s.kind, s.key, s.count]), [['bucket', 'running', 2], ['bucket', 'waiting', 1]]);

    const collapsed = flattenUnits(out);
    assert.deepStrictEqual(unitKeys(collapsed), ['sep:running', 'sess:plain1', 'sess:plain2', 'sep:waiting', 'sess:em']);
    const em = unitHtml(collapsed, 'sess:em');
    assert.match(em, /aria-expanded="false"/);
    assert.match(em, /▸<\/span>4 lanes · <span class="program-lanes-waiting">1 needs you<\/span> · 2 running</)
    assert.match(em, /<span class="program-lanes-waiting">1 needs you<\/span>/);
    assert.ok(!collapsed.some((u) => ['sess:t1', 'sess:t2', 'sess:t3', 'sess:t4'].includes(u.key)), 'no lane is emitted while collapsed');

    const expanded = flattenUnits(out, { expandedMap: { p1: true } });
    assert.deepStrictEqual(unitKeys(expanded), ['sep:running', 'sess:plain1', 'sess:plain2', 'sep:waiting', 'sess:em', 'sess:t1', 'sess:t2', 'sess:t3', 'sess:t4']);
    for (const id of ['t1', 't2', 't3', 't4']) assert.match(unitHtml(expanded, 'sess:' + id), /d="1"/, 'a lane sits at depth 1');
    assert.match(unitHtml(expanded, 'sess:em'), /aria-expanded="true"/);
  });

  test('a program with no EM emits one synthetic head row instead, and still hides its lanes', () => {
    const entries = [
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
      pair('t2', member('p1', 'tl', { bucket: 'running', order: 2 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const collapsed = flattenUnits(out);
    assert.deepStrictEqual(unitKeys(collapsed), ['sep:running', 'program-head:p1']);
    assert.match(unitHtml(collapsed, 'program-head:p1'), /program-lanes-chip/);
    assert.match(unitHtml(collapsed, 'program-head:p1'), /2 lanes · 2 running/);
    assert.deepStrictEqual(unitKeys(flattenUnits(out, { expandedMap: { p1: true } })), ['sep:running', 'program-head:p1', 'sess:t1', 'sess:t2']);
  });

  test('an active LANE in a collapsed program flags the EM row and never emits the lane', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'running', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
      pair('t2', member('p1', 'tl', { bucket: 'idle', order: 2 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const units = flattenUnits(out, { activeId: 't2' });
    assert.deepStrictEqual(unitKeys(units), ['sep:running', 'sess:em']);
    assert.match(unitHtml(units, 'sess:em'), /active="1"/, 'the collapsed program that holds the active tab is outlined');
    // the EM row itself is always on screen, so it never sets hasActive
    assert.ok(!/active="1"/.test(unitHtml(flattenUnits(out, { activeId: 'em' }), 'sess:em')));
  });

  test('filtering forces every program expanded, whatever the stored map says', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'running', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const units = flattenUnits(out, { filtering: true, expandedMap: { p1: false } });
    assert.deepStrictEqual(unitKeys(units), ['sep:running', 'sess:em', 'sess:t1']);
    assert.match(unitHtml(units, 'sess:em'), /aria-expanded="true"/);
  });

  test('a plain root\'s workers are emitted at depth 1 and a lane\'s workers at depth 2', () => {
    const entries = [
      pair('s1', { bucket: 'running', order: 0 }),
      pair('sw', { agentRole: 'worker', parentAgentSessionId: 's1', bucket: 'running' }),
      pair('em', member('p1', 'em', { bucket: 'running', order: 1 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 2 })),
      pair('tw', { agentRole: 'worker', parentAgentSessionId: 't1', bucket: 'running' }),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const units = flattenUnits(out, { expandedMap: { p1: true } });
    assert.match(unitHtml(units, 'sess:s1'), /d="0"/);
    assert.match(unitHtml(units, 'sess:sw'), /^<r id="sw" d="1"/);
    assert.match(unitHtml(units, 'sess:t1'), /^<r id="t1" d="1" lane="1"/);
    assert.match(unitHtml(units, 'sess:tw'), /^<r id="tw" d="2"/);
  });

  test('limitActiveSessionTree spends the budget on ROOTS — pinned first, then section order', () => {
    const entries = [
      pair('em', member('p1', 'em', { pinned: true, bucket: 'idle' })),
      pair('t1', member('p1', 'tl', { bucket: 'running' })),
    ];
    for (let i = 0; i < 6; i += 1) entries.push(pair('r' + i, { bucket: 'running', order: i }));
    const out = tree.buildActiveSessionTree(entries, deps());
    assert.strictEqual(out.sections.reduce((n, s) => n + s.roots.length, 0), 7);

    const limited = tree.limitActiveSessionTree(out, { limit: 4, activeId: null, filtering: false });
    const roots = limited.tree.sections.flatMap((s) => s.roots);
    assert.strictEqual(roots.filter((r) => r.kind === 'program').length, 1, 'the pinned program always stays');
    assert.strictEqual(roots.filter((r) => r.kind === 'session').length, 3, 'budget - pinnedRootCount regular roots');
    assert.strictEqual(limited.hiddenCount, 3);

    const swapped = tree.limitActiveSessionTree(out, { limit: 4, activeId: 'r5', filtering: false });
    const swappedRoots = swapped.tree.sections.flatMap((s) => s.roots);
    assert.strictEqual(swappedRoots.length, 4);
    assert.ok(swappedRoots.some((r) => r.id === 'r5'), 'the active tab\'s hidden root swaps in for the last kept one');
    assert.strictEqual(swapped.hiddenCount, 3);

    const all = tree.limitActiveSessionTree(out, { limit: 1, filtering: true });
    assert.strictEqual(all.hiddenCount, 0);
    assert.strictEqual(all.tree, out, 'filtering hides nothing and returns the tree untouched');
  });

  test('programLanesChipHtml escapes the id in html text, aria-controls and the inline handler', () => {
    const escHtml = (v) => String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const jsArg = (v) => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, "\\x27").replace(/</g, '\\x3C');
    const root = { programId: "p<1'", counts: { lanes: 2, running: 1, waiting: 1 } };
    const collapsed = tree.programLanesChipHtml(root, false, { escHtml, jsArg });
    assert.ok(!collapsed.includes("p<1'"), 'the raw id never reaches the markup');
    assert.ok(collapsed.includes('data-program-id="p&lt;1&#39;"'));
    assert.ok(collapsed.includes('aria-controls="program-lanes-p&lt;1&#39;"'));
    assert.ok(collapsed.includes("toggleProgramLanes('p\\x3C1\\x27', event)"), 'the handler literal is js-escaped');
    assert.ok(collapsed.includes('aria-expanded="false"'));
    assert.ok(tree.programLanesChipHtml(root, true, { escHtml, jsArg }).includes('aria-expanded="true"'));
    assert.match(collapsed, /▸<\/span>2 lanes · <span class="program-lanes-waiting">1 needs you<\/span> · 1 running/);
    assert.ok(!/\$|cost/i.test(collapsed), 'no cost text, ever');
  });

  // The owner's
  // pending grants for an EM show on the program's own row — "N approvals waiting" BEFORE "needs you" — and an
  // EM with a pending grant rolls the program up to `waiting`, even while the EM itself is idle.
  test('a pending grant reads "N approvals waiting" first and rolls the program up to waiting', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'idle', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
      pair('t2', member('p1', 'tl', { bucket: 'waiting', order: 2 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps({ pendingGrantsOf: (id) => (id === 'em' ? 1 : 0) }));
    const root = out.sections[0].roots[0];
    assert.strictEqual(root.kind, 'program');
    assert.strictEqual(root.rollup, 'waiting');
    assert.deepStrictEqual(root.counts, { lanes: 2, running: 1, waiting: 1, grants: 1 });
    assert.strictEqual(out.sections[0].key, 'waiting', 'the program is bucketed by its rollup');

    const chip = tree.programLanesChipHtml(root, false, { pendingGrantErrorOf: () => '' });
    assert.ok(chip.includes('2 lanes · <span class="program-lanes-waiting">1 approval waiting</span>'
      + ' · <span class="program-lanes-waiting">1 needs you</span> · 1 running'), 'chip text: ' + chip);

    // No lane is waiting: the grant alone is what makes this program "Needs you".
    const idleOnly = [
      pair('em', member('p1', 'em', { bucket: 'idle', order: 0 })),
      pair('t9', member('p1', 'tl', { bucket: 'running', order: 1 })),
    ];
    const granted = tree.buildActiveSessionTree(idleOnly, deps({ pendingGrantsOf: () => 2 }));
    assert.strictEqual(granted.sections[0].roots[0].rollup, 'waiting');
    assert.strictEqual(granted.sections[0].key, 'waiting');
  });

  test('an EM with zero lanes and a pending grant still draws a chip (flatten hands it the row)', () => {
    const entries = [pair('em', member('p1', 'em', { bucket: 'idle' }))];
    const out = tree.buildActiveSessionTree(entries, deps({ pendingGrantsOf: () => 1 }));
    const root = out.sections[0].roots[0];
    assert.deepStrictEqual(root.counts, { lanes: 0, running: 0, waiting: 0, grants: 1 });

    const flat = tree.flattenActiveSessionTree(out, {
      rowHtml: (id, s, ctx) => id + '|' + ctx.chipHtml,
      escHtml: (v) => String(v == null ? '' : v),
      jsArg: (v) => String(v == null ? '' : v),
    });
    assert.match(flat[0].html, /0 lanes · <span class="program-lanes-waiting">1 approval waiting<\/span>/);
  });

  test('a failed count read paints NOTHING on the chip — no tooltip, no "grants ?"', () => {
    const entries = [pair('em', member('p1', 'em', { bucket: 'idle' }))];
    const out = tree.buildActiveSessionTree(entries, deps({ pendingGrantsOf: () => 1 }));
    const root = out.sections[0].roots[0];
    const failure = 'Could not read pending grants — this phone is not allowed (insufficient_scope) <b>';
    const chip = tree.programLanesChipHtml(root, false, { pendingGrantErrorOf: () => failure });
    assert.ok(!chip.includes('title='), 'no failure tooltip: ' + chip);
    assert.ok(!chip.includes('grants ?'), 'and no visible "grants ?" either');
    assert.strictEqual(chip, tree.programLanesChipHtml(root, false, {}),
      'a failed read cannot change one byte of the chip');
  });

  test('zero grants leave counts, rollup and chip exactly as before', () => {
    const entries = [
      pair('em', member('p1', 'em', { bucket: 'idle', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
    ];
    const out = tree.buildActiveSessionTree(entries, deps());
    const root = out.sections[0].roots[0];
    assert.deepStrictEqual(root.counts, { lanes: 1, running: 1, waiting: 0 }, 'no `grants` key at all');
    assert.strictEqual(root.rollup, 'running', 'a zero-grant program keeps its lanes rollup');
    const chip = tree.programLanesChipHtml(root, false, {});
    assert.ok(!chip.includes('approval waiting'));
    assert.ok(!chip.includes('title='), 'no tooltip without a recorded failure');
    assert.match(chip, /1 lane · 1 running/, 'the zero-grant chip is the earlier chip');
  });

  test('compareInBucket ranks inside the section, so a program leads a later plain running row', () => {
    const statusThenOrder = (a, b) => {
      const rank = { running: 0, resuming: 1, waiting: 2, idle: 3, exited: 4 };
      const ra = rank[a[1].meta.bucket] ?? 4;
      const rb = rank[b[1].meta.bucket] ?? 4;
      return ra !== rb ? ra - rb : (a[1].meta.order || 0) - (b[1].meta.order || 0);
    };
    const entries = [
      pair('plain', { bucket: 'running', order: 5 }),
      pair('em', member('p1', 'em', { bucket: 'idle', order: 0 })),
      pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
    ];
    const names = (out) => out.sections.find((s) => s.key === 'running').roots.map((r) => (r.kind === 'program' ? r.programId : r.id));
    assert.deepStrictEqual(names(tree.buildActiveSessionTree(entries, deps({ compareRows: statusThenOrder }))), ['plain', 'p1'],
      'by its own status the idle EM program falls behind every running row');
    const scoped = tree.buildActiveSessionTree(entries, deps({
      compareRows: statusThenOrder,
      compareInBucket: (a, b, bucket) => (bucket === 'running' ? (a[1].meta.order || 0) - (b[1].meta.order || 0) : statusThenOrder(a, b)),
    }));
    assert.deepStrictEqual(names(scoped), ['p1', 'plain'], 'inside the Running section display order decides');
  });

  // Deterministic PRNG (mulberry32) — never Math.random — so a failure is reproducible
  // from the seed alone.
  const mulberry32 = (seed) => {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  test('500 seeded random trees conserve every id, keep lanes in their program, order sections by rank', () => {
    const rand = mulberry32(0xC0FFEE);
    const pick = (n) => Math.floor(rand() * n);
    const BUCKETS = ['running', 'resuming', 'waiting', 'idle', 'exited'];
    const RANK = ['running', 'resuming', 'waiting', 'idle', 'exited'];
    const rootKeyOf = (root) => (root.kind === 'program' ? 'program:' + root.programId : 'root:' + root.id);
    // Every row the tree emitted, by id, with the occurrence count and the root it hung under.
    const collect = (out) => {
      const rootKeyCounts = new Map();
      const entryCounts = new Map();
      const owner = new Map();
      const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
      for (const section of out.sections) {
        for (const root of section.roots) {
          bump(rootKeyCounts, rootKeyOf(root));
          const programOwner = root.kind === 'program' ? 'program:' + root.programId : 'root';
          const rows = [];
          if (root.kind === 'session') rows.push([root.id, root.workers]);
          else {
            if (root.em) rows.push([root.em[0], root.workers]);
            for (const lane of root.lanes) rows.push([lane.entry[0], lane.workers]);
          }
          for (const row of rows) {
            bump(entryCounts, row[0]);
            owner.set(row[0], programOwner);
            for (const kid of row[1]) {
              bump(entryCounts, kid[0]);
              owner.set(kid[0], programOwner);
            }
          }
        }
      }
      return { rootKeyCounts: rootKeyCounts, entryCounts: entryCounts, owner: owner };
    };

    let checkedRoots = 0;
    for (let iter = 0; iter < 500; iter += 1) {
      const entries = [];
      const expectedRootKeys = new Set();
      const expectedRootOrder = [];
      const expectedPinned = new Set();
      const expectedOwner = new Map();
      let uid = 0;
      const nextId = (prefix) => prefix + (uid += 1);
      const addRoot = (key, pinned) => {
        expectedRootKeys.add(key);
        expectedRootOrder.push(key);
        if (pinned) expectedPinned.add(key);
      };

      const programCount = pick(5);
      for (let p = 0; p < programCount; p += 1) {
        const programId = 'prog' + p;
        const hasEm = rand() < 0.8;
        const emPinned = rand() < 0.4;
        if (hasEm) {
          const id = nextId('em');
          entries.push(pair(id, member(programId, 'em', { bucket: BUCKETS[pick(5)], pinned: emPinned, pinOrder: pick(4) })));
          expectedOwner.set(id, 'program:' + programId);
        }
        const laneCount = pick(7);
        for (let l = 0; l < laneCount; l += 1) {
          const laneId = nextId('lane');
          entries.push(pair(laneId, member(programId, 'tl', { bucket: BUCKETS[pick(5)], pinned: rand() < 0.25, order: pick(6) })));
          expectedOwner.set(laneId, 'program:' + programId);
          for (let w = pick(3); w > 0; w -= 1) {
            const workerId = nextId('w');
            entries.push(pair(workerId, { agentRole: rand() < 0.3 ? 'native' : 'worker', parentAgentSessionId: laneId, bucket: BUCKETS[pick(5)], pinned: rand() < 0.2 }));
            expectedOwner.set(workerId, 'program:' + programId);
          }
        }
        if (hasEm || laneCount > 0) addRoot('program:' + programId, hasEm && emPinned);
      }

      const plainCount = pick(7);
      for (let i = 0; i < plainCount; i += 1) {
        const id = nextId('s');
        const pinned = rand() < 0.4;
        entries.push(pair(id, { bucket: BUCKETS[pick(5)], pinned }));
        expectedOwner.set(id, 'root');
        addRoot('root:' + id, pinned);
        for (let w = pick(3); w > 0; w -= 1) {
          const workerId = nextId('w');
          entries.push(pair(workerId, { agentRole: 'worker', parentAgentSessionId: id, bucket: BUCKETS[pick(5)], pinned: rand() < 0.2 }));
          expectedOwner.set(workerId, 'root');
        }
      }

      // A worker whose lead is nowhere in the list is promoted to a plain root (never pinned).
      for (let i = pick(3); i > 0; i -= 1) {
        const id = nextId('orphan');
        entries.push(pair(id, { agentRole: i % 2 ? 'native' : 'worker', parentAgentSessionId: 'missing-' + iter, bucket: BUCKETS[pick(5)], pinned: rand() < 0.2 }));
        expectedOwner.set(id, 'root');
        addRoot('root:' + id, false);
      }

      for (const mode of ['by_activity', 'tab_order', 'grouped']) {
        const out = tree.buildActiveSessionTree(entries, deps({ mode, groupKeyOf: () => 'g' }));
        const collected = collect(out);

        // every input id exactly once, and nothing emitted that was never handed in
        for (const entry of entries) {
          assert.strictEqual(collected.entryCounts.get(entry[0]), 1, `entry ${entry[0]} appears ${collected.entryCounts.get(entry[0])}x (iter ${iter}, ${mode})`);
          assert.strictEqual(collected.owner.get(entry[0]), expectedOwner.get(entry[0]), `owner of ${entry[0]} (iter ${iter}, ${mode})`);
        }
        assert.strictEqual(collected.entryCounts.size, entries.length, `no id was invented (iter ${iter}, ${mode})`);
        assert.deepStrictEqual([...collected.rootKeyCounts.keys()].sort(), [...expectedRootKeys].sort(), `root set (iter ${iter}, ${mode})`);
        assert.strictEqual([...collected.rootKeyCounts.values()].every((n) => n === 1), true, `a root was emitted twice (iter ${iter}, ${mode})`);
        assert.strictEqual(collected.rootKeyCounts.size, out.sections.reduce((total, section) => total + section.count, 0));

        const pinnedSection = out.sections.find((s) => s.kind === 'pinned');
        assert.deepStrictEqual(
          (pinnedSection ? pinnedSection.roots.map(rootKeyOf) : []).sort(),
          [...expectedPinned].sort(),
          `pinned roots (iter ${iter}, ${mode})`,
        );
        if (out.sections.length) assert.strictEqual(out.sections[0].kind, expectedPinned.size ? 'pinned' : out.sections[0].kind);

        if (mode === 'by_activity') {
          let lastRank = -1;
          for (const section of out.sections) {
            if (section.kind === 'pinned') continue;
            assert.strictEqual(section.kind, 'bucket');
            const rank = RANK.indexOf(section.key);
            assert.ok(rank > lastRank, `sections out of rank order at ${section.key} (iter ${iter})`);
            lastRank = rank;
          }
        }
        if (mode === 'tab_order') {
          const flat = out.sections.find((s) => s.kind === 'flat');
          const expectedOrder = expectedRootOrder.filter((key) => !expectedPinned.has(key));
          assert.strictEqual(!!flat, expectedOrder.length > 0, `flat section presence (iter ${iter})`);
          if (flat) assert.deepStrictEqual(flat.roots.map(rootKeyOf), expectedOrder, `tab_order keeps input order (iter ${iter})`);
        }

        // With every program expanded, flatten emits each row exactly once and always
        // inside its own section — no unit may appear before that section's separator.
        const sepKeyOf = (section) => (section.kind === 'pinned' ? 'sep:pinned'
          : section.kind === 'bucket' ? 'sep:' + section.key
            : section.kind === 'flat' ? 'flat' : 'psep:' + section.key);
        const expandedMap = {};
        const sectionOfUnit = new Map();
        for (const section of out.sections) {
          for (const root of section.roots) {
            if (root.kind === 'program') expandedMap[root.programId] = true;
            const add = (id) => sectionOfUnit.set('sess:' + id, sepKeyOf(section));
            if (root.kind === 'session') { add(root.id); for (const kid of root.workers) add(kid[0]); }
            else {
              if (root.em) add(root.em[0]);
              for (const kid of root.workers) add(kid[0]);
              for (const lane of root.lanes) { add(lane.entry[0]); for (const kid of lane.workers) add(kid[0]); }
            }
          }
        }
        const sepKeys = new Set(out.sections.map(sepKeyOf));
        const flatUnits = tree.flattenActiveSessionTree(out, {
          sepHtml: (section) => `<sep>${section.key}`,
          rowHtml: (id) => 'R:' + id,
          expandedMap: expandedMap,
          escHtml: (v) => String(v == null ? '' : v),
          jsArg: (v) => String(v == null ? '' : v),
        });
        let lastSep = null;
        const emitted = new Set();
        for (const unit of flatUnits) {
          if (sepKeys.has(unit.key)) { lastSep = unit.key; continue; }
          if (!unit.key.startsWith('sess:')) continue;
          assert.strictEqual(lastSep, sectionOfUnit.get(unit.key), `unit ${unit.key} sits outside its section (iter ${iter}, ${mode})`);
          assert.ok(!emitted.has(unit.key), `unit ${unit.key} emitted twice (iter ${iter}, ${mode})`);
          emitted.add(unit.key);
        }
        assert.strictEqual(emitted.size, sectionOfUnit.size, `every row is emitted once (iter ${iter}, ${mode})`);

        checkedRoots += out.sections.reduce((total, section) => total + section.count, 0);
      }
    }
    assert.ok(checkedRoots > 2000, `fuzz actually built trees (${checkedRoots} roots)`);
  });

  test('an expanded lane row carries its question/approval chips in ctx.chipHtml', () => {
    const out = tree.buildActiveSessionTree([pair('em', member('p1', 'em')), pair('t1', Object.assign(member('p1', 'tl'),
      { program: { id: 'p1', label: 'p1', role: 'tl', question: { state: 'open', blocking: true }, approval: { tier: 'em' } } }))], deps());
    globalThis.laneChipsHtml = laneChipsHtml;
    try {
      const lane = unitHtml(flattenUnits(out, { expandedMap: { p1: true } }), 'sess:t1');
      assert.match(lane, /lane="1">.*asks EM · blocked.*approval · EM/);
    } finally { delete globalThis.laneChipsHtml; }
  });
})();

// --- lane chips ---------------------------------------------------------------------------------
// The LANE chips' pure text derivation (folded in from the
// former tests/program-lane-chips.test.js). The INPUT contract is the three shapes a lane is held in:
// the server board's lane row (`{open_questions:[{blocking,state}], approval:{tier}}`), the
// session payload program value lib/program/payload-program.js stamps (`{question:{state,blocking},
// approval:{tier}}`, camelCase aliases accepted), and a session ROW carrying either under `program` /
// `meta.program`. Everything is a module literal, so no server string can reach a chip.

// One board-shaped lane row (snake_case, exactly lib/program/board.js's lane object).
const boardLane = (extra) => Object.assign({
  ticket_id: 'tk1', slug: 'lane-a', stage: { stage: 'working' }, open_questions: [], approval: null,
}, extra || {});

describe('lane chips', () => {
  test('an open NON-blocking question shows "asks EM · proceeding"', () => {
    const lane = boardLane({ open_questions: [{ id: 'q1', blocking: false, state: 'open', age_s: 12 }] });
    assert.deepStrictEqual(laneQuestionChip(lane), {
      kind: 'question',
      state: 'proceeding',
      text: 'asks EM · proceeding',
      title: LANE_CHIP_TITLE.proceeding,
      cls: 'session-lifecycle-chip program-lane-chip question proceeding',
    });
    assert.strictEqual(LANE_CHIP_TEXT.proceeding, 'asks EM · proceeding');
    assert.strictEqual(LANE_CHIP_TEXT.blocked, 'asks EM · blocked');
    assert.strictEqual(LANE_CHIP_TEXT.escalated, 'waiting on you');
    assert.strictEqual(LANE_CHIP_TEXT.approvalEm, 'approval · EM');
    assert.strictEqual(LANE_CHIP_TEXT.approvalOwner, 'approval · you');
  });

  test('an open BLOCKING question shows "asks EM · blocked"', () => {
    const chip = laneQuestionChip(boardLane({ open_questions: [{ id: 'q1', blocking: true, state: 'open' }] }));
    assert.strictEqual(chip.text, 'asks EM · blocked');
    assert.strictEqual(chip.state, 'blocked');
    assert.match(chip.cls, /(^| )program-lane-chip( |$)/);
  });

  test('an ESCALATED question shows "waiting on you"', () => {
    const chip = laneQuestionChip(boardLane({ open_questions: [{ id: 'q1', blocking: true, state: 'escalated' }] }));
    assert.strictEqual(chip.text, 'waiting on you');
    assert.strictEqual(chip.state, 'escalated');
  });

  test('precedence: escalated > blocked > proceeding, and at most ONE question chip', () => {
    const mixed = boardLane({
      open_questions: [
        { id: 'q1', blocking: false, state: 'open' },
        { id: 'q2', blocking: true, state: 'open' },
        { id: 'q3', blocking: false, state: 'escalated' },
      ],
    });
    assert.strictEqual(laneQuestionChip(mixed).state, 'escalated');
    assert.strictEqual(laneChips(mixed).filter((c) => c.kind === 'question').length, 1);
    const blockedFirst = boardLane({ open_questions: [{ id: 'q1', blocking: true, state: 'open' }, { id: 'q2', blocking: false, state: 'open' }] });
    assert.strictEqual(laneQuestionChip(blockedFirst).state, 'blocked');
    // `escalated: true` (a flag instead of the ledger state) is honoured the same way.
    assert.strictEqual(laneQuestionChip(boardLane({ open_questions: [{ id: 'q1', blocking: true, escalated: true }] })).state, 'escalated');
  });

  test('a question row with no `state` counts as open; settled states do not', () => {
    assert.strictEqual(laneQuestionChip(boardLane({ open_questions: [{ id: 'q1', blocking: false }] })).state, 'proceeding');
    for (const state of ['answered', 'defaulted', 'withdrawn']) {
      assert.strictEqual(laneQuestionChip(boardLane({ open_questions: [{ id: 'q1', blocking: true, state }] })), null, state);
    }
    assert.strictEqual(laneQuestionChip(boardLane({ open_questions: [] })), null);
    assert.strictEqual(laneQuestionChip(boardLane({})), null);
    // a board lane row's own `question` is the latest report's TEXT (a string), never a chip
    assert.strictEqual(laneQuestionChip(boardLane({ question: 'should I rebase?', open_questions: [] })), null);
  });

  test('approval tier "em" -> "approval · EM"; "owner" -> "approval · you"', () => {
    const em = laneApprovalChip(boardLane({ approval: { tier: 'em', approval_id: 'a1', age_s: 30 } }));
    assert.strictEqual(em.text, 'approval · EM');
    assert.strictEqual(em.kind, 'approval');
    const owner = laneApprovalChip(boardLane({ approval: { tier: 'owner', approval_id: 'a2', age_s: 30 } }));
    assert.strictEqual(owner.text, 'approval · you');
    // A bare tier string (and the camelCase alias) read the same way.
    assert.strictEqual(laneApprovalChip({ approval: 'em' }).text, 'approval · EM');
    assert.strictEqual(laneApprovalChip({ approval_tier: 'owner' }).text, 'approval · you');
    assert.strictEqual(laneApprovalChip({ approvalTier: 'owner' }).text, 'approval · you');
  });

  test('no approval, or an "auto"/unknown tier, draws no approval chip', () => {
    assert.strictEqual(laneApprovalChip(boardLane({ approval: null })), null);
    assert.strictEqual(laneApprovalChip(boardLane({ approval: { tier: 'auto' } })), null);
    assert.strictEqual(laneApprovalChip(boardLane({ approval: { tier: '' } })), null);
    assert.strictEqual(laneApprovalChip(boardLane({ approval: 'nonsense' })), null);
    assert.strictEqual(laneApprovalChip(null), null);
  });

  test('neither applies -> no chip at all ([] and empty markup)', () => {
    const idle = boardLane({ open_questions: [], approval: null });
    assert.deepStrictEqual(laneChips(idle), []);
    assert.strictEqual(laneChipsHtml(idle, {}), '');
    assert.deepStrictEqual(laneChips({}), []);
    assert.deepStrictEqual(laneChips(null), []);
  });

  test('both apply: the question chip reads first, then the approval chip', () => {
    const lane = boardLane({
      open_questions: [{ id: 'q1', blocking: true, state: 'open' }],
      approval: { tier: 'owner', approval_id: 'a1' },
    });
    assert.deepStrictEqual(laneChips(lane).map((c) => c.text), ['asks EM · blocked', 'approval · you']);
  });

  test('the row shapes the client already holds are accepted: board row, program payload, session row, meta.program', () => {
    // The board's own lane row: a LIST of open questions.
    assert.deepStrictEqual(
      laneChips(boardLane({ open_questions: [{ id: 'q1', blocking: true, state: 'open' }] })).map((c) => c.text),
      ['asks EM · blocked'],
    );
    // The session payload program value (lib/program/payload-program.js): the ONE most urgent
    // row as `question`, beside `approval` — the wiring this change lands.
    const payload = {
      id: 'p1', label: 'oss', role: 'tl', ticketId: 'tk1', lane: 'lane-a',
      question: { state: 'open', blocking: false },
      approval: { tier: 'em' },
    };
    assert.deepStrictEqual(laneChips(payload).map((c) => c.text), ['asks EM · proceeding', 'approval · EM']);
    // A session row carrying it directly, and one carrying it under meta (the phone/broadcast shape).
    assert.strictEqual(laneChips({ id: 's1', program: payload }).length, 2);
    assert.strictEqual(laneChips({ id: 's1', meta: { program: payload } }).length, 2);
    // An escalated payload question is "waiting on you", and camelCase aliases read identically.
    assert.deepStrictEqual(
      laneChips({ question: { state: 'escalated' }, approval: { tier: 'owner' } }).map((c) => c.text),
      ['waiting on you', 'approval · you'],
    );
    assert.deepStrictEqual(
      laneChips({ openQuestions: [{ blocking: true, state: 'open' }], approvalTier: 'owner' }).map((c) => c.text),
      ['asks EM · blocked', 'approval · you'],
    );
  });

  test('a lane NEVER renders server-supplied text into a chip (no injection surface)', () => {
    const hostile = boardLane({
      open_questions: [{ id: 'q1', blocking: false, state: 'open', question: '<img src=x onerror="boom()">', default: '</span><script>bad()</script>' }],
      approval: { tier: 'em', approval_id: '"><script>bad()</script>' },
    });
    for (const chip of laneChips(hostile)) {
      assert.ok(!chip.text.includes('<') && !chip.text.includes('&'), chip.text);
      assert.ok(!chip.title.includes('<'), chip.title);
    }
    const html = laneChipsHtml(hostile, {});
    assert.ok(!html.includes('onerror') && !html.includes('<script') && !html.includes('<img'), html);
    assert.strictEqual(html, '<span class="session-lifecycle-chip program-lane-chip question proceeding" data-lane-chip="question"'
      + ' data-lane-chip-state="proceeding" title="Open question — the EM is answering; this lane is proceeding on its default">'
      + 'asks EM · proceeding</span>'
      + '<span class="session-lifecycle-chip program-lane-chip approval em" data-lane-chip="approval"'
      + ' data-lane-chip-state="em" title="Pending lane approval — waiting on the EM">approval · EM</span>');
  });
});
