'use strict';
// A pinned EM pins its WHOLE
// program on the phone.
//
// The desktop rule (tests/program-groups.test.js:736): "a pinned EM takes its whole program —
// lanes and all — into the pinned section", and "a TL pin is ignored for placement (the pin is on the EM
// only)". The phone's `partition()` (public/m/session-pins.js) only hoisted the pinned card itself, so a
// pinned EM's TL lanes stayed in their bucket and drew a SECOND program head with no EM in it — the
// owner could not open the EM from the head that held its lanes.
//
// The tests below read the placement rule directly; the "app.js is not edited" meta-claim is separate.

const test = require('node:test');
const assert = require('node:assert/strict');

const renderer = require('../public/js/core/program-group-render.js');
const { createSessionPins } = require('../public/m/session-pins.js');

// The module's own factory: `partition` needs `partitionActivePinnedSessions`, which resolves through
// the module's require fallback (public/js/core/active-session-groups.js) exactly as the phone does.
const pins = createSessionPins({ getState: () => ({ sessions: [] }) });

// Made-up ids only (no real session ids, boxes or program ids).
const em = (extra = {}) => Object.assign({ id: 'em-1', program: { id: 'prg_a', label: 'Alpha', role: 'em' } }, extra);
const tl = (extra = {}) => Object.assign({ id: 'tl-1', program: { id: 'prg_a', label: 'Alpha', role: 'tl' } }, extra);

const idsOf = (cards) => cards.map((card) => card.id);

// ── A pinned EM pins its program — the EM, its TL, and the TL's worker ─────────────────────

test('a pinned EM makes every card of its program a pinned ROOT (desktop parity)', () => {
  const cards = [
    em({ lifecyclePinned: true }),
    tl(),
    { id: 'w-1', agentRole: 'worker', parentAgentSessionId: 'tl-1' },
    { id: 'other-1' },
  ];
  const { pinned, regular, pinnedRootIds } = pins.partition(cards);
  assert.ok(pinnedRootIds.has('em-1'), 'the pinned EM is a pinned root');
  assert.ok(pinnedRootIds.has('tl-1'), 'its TL is a pinned root too — the whole program hoists');
  assert.deepEqual(idsOf(pinned), ['em-1', 'tl-1', 'w-1'],
    'the EM heads the pinned program; the TL follows and its worker is carried with it');
  assert.deepEqual(idsOf(regular), ['other-1'], 'a card with no program stays regular');
});

test('the worker follows its parent through partitionActivePinnedSessions, not the program rule', () => {
  // The worker carries NO program stamp of its own: it is carried only because its parent (the TL) is a
  // pinned root — the module's existing parentId pass. This pins that the carry comes from there.
  const cards = [em({ lifecyclePinned: true }), tl(), { id: 'w-1', agentRole: 'worker', parentAgentSessionId: 'tl-1' }];
  const { pinned } = pins.partition(cards);
  assert.deepEqual(idsOf(pinned), ['em-1', 'tl-1', 'w-1']);
  // A worker whose parent is NOT pinned stays regular (no program rule reaches it either).
  const orphan = pins.partition([em({ lifecyclePinned: true }), { id: 'w-2', agentRole: 'worker', parentAgentSessionId: 'nobody' }]);
  assert.deepEqual(idsOf(orphan.regular), ['w-2']);
});

// ── A TL pin is ignored for placement ────────────────────────────────────────────────

test('a pinned TL whose EM is not pinned is NOT a pinned root', () => {
  const cards = [em(), tl({ lifecyclePinned: true }), { id: 'other-1' }];
  const { pinned, regular, pinnedRootIds } = pins.partition(cards);
  assert.deepEqual([...pinnedRootIds], [], 'no pinned EM means no pinned program');
  assert.deepEqual(idsOf(pinned), [], 'a TL pin is ignored for placement (the pin is on the EM only)');
  assert.deepEqual(idsOf(regular), ['em-1', 'tl-1', 'other-1']);
});

test('an unpinned program leaves everyone regular', () => {
  const cards = [em(), tl(), { id: 'w-1', agentRole: 'worker', parentAgentSessionId: 'tl-1' }];
  const { pinned, regular } = pins.partition(cards);
  assert.deepEqual(idsOf(pinned), []);
  assert.deepEqual(idsOf(regular), ['em-1', 'tl-1', 'w-1']);
});

// ── The user-group rule decides a grouped card, never the program rule ───────

test('a grouped card is decided by the GROUP rule only, never hoisted by its program', () => {
  const group = (id, pinned) => ({ id, name: `Group ${id}`, pinned, kind: 'user', position: 0 });
  const cards = [
    em({ lifecyclePinned: true }),
    tl({ group: group('grp_low', false) }),
    { id: 'tl-g2', program: { id: 'prg_a', label: 'Alpha', role: 'tl' }, group: group('grp_top', true) },
    { id: 'plain-1' },
  ];
  const { pinned, regular } = pins.partition(cards);
  assert.deepEqual(idsOf(pinned), ['em-1', 'tl-g2'],
    'the pinned EM hoists its program; a grouped TL is decided by ITS group (pinned group -> hoisted)');
  assert.deepEqual(idsOf(regular), ['tl-1', 'plain-1'],
    'a member of an UNPINNED group is not hoisted by its program rule (group -> program order)');

  // Read through the alternative stamp shape (`meta.group`), the way the phone reads it.
  const viaMeta = pins.partition([
    em({ lifecyclePinned: true }),
    { id: 'tl-m', program: { id: 'prg_a', role: 'tl' }, meta: { group: group('grp_low', false) } },
  ]);
  assert.deepEqual(idsOf(viaMeta.regular), ['tl-m'], 'meta.group is read too');
});

// ── The hoisted cards render as ONE program head, EM then TL ───────────────────────────────

const esc = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unit = (card, role) => `<div data-row="${card.id}" data-role="${role == null ? '' : role}"></div>`;

test('the hoisted pinned cards draw ONE program head holding EM then TL', () => {
  const cards = [em({ lifecyclePinned: true }), tl(), { id: 'w-1', agentRole: 'worker', parentAgentSessionId: 'tl-1' }];
  const { pinned } = pins.partition(cards);
  const rows = renderer.phoneProgramRowsHtml(pinned, {
    itemHtml: unit, escHtml: esc, expandedProgramIds: new Set(), bucket: 'pinned', allCards: cards,
  });
  assert.equal(rows.length, 1, 'one program head — not one per section');
  assert.match(rows[0], /^<details class="phone-program" data-program-id="prg_a"/);
  assert.doesNotMatch(rows[0], / open>/, 'a pinned head starts collapsed');
  // While collapsed the EM is drawn AFTER the
  // head, in its own `.phone-program-em-outside` wrapper — never before it (the "EM above its header"
  // misplacement). The TL stays inside the folded body.
  assert.ok(rows[0].indexOf('data-row="em-1"') > rows[0].indexOf('</details>'),
    'the EM is a row after the collapsed head');
  assert.ok(rows[0].includes(`</details><div class="phone-program-em-outside" data-program-em-of="prg_a">`),
    'the EM rides in the after-head wrapper');
  assert.ok(rows[0].indexOf('data-row="tl-1"') < rows[0].indexOf('</details>'), 'the TL stays inside the fold');
  assert.ok(rows[0].indexOf('data-row="em-1"') > rows[0].indexOf('data-row="tl-1"'),
    'the collapsed EM comes after the folded lanes it belongs with');
  assert.equal((rows[0].match(/<details class="phone-program"/g) || []).length, 1, 'exactly one program head');

  // The collapse store opened the program, so the same pinned list draws the head open.
  const opened = renderer.phoneProgramRowsHtml(pinned, {
    itemHtml: unit, escHtml: esc, expandedProgramIds: new Set(['prg_a']), bucket: 'pinned', allCards: cards,
  });
  assert.match(opened[0], / open>/, 'the store opened the pinned head');
});

// ── app.js is not edited ───────────────────────────────────────────────────────────────────

test('the phone app.js is not touched by this change (it is a consumer only)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  // The placements are consumed where they already were; this change adds no program plumbing to app.js.
  assert.doesNotMatch(source, /pinnedProgramIds/, 'app.js never names the new helper');
});

// ── (off-list fallback): a program whose EM card is ABSENT is pinned from its member rows ──
// The desktop-side twin of `_programItem`'s `program.emPinned` fallback: when the EM card is not among
// `cards`, the program's pin rides the other member cards' `program.emPinned` stamp.

test('TL/worker cards only, program.emPinned:true -> the program is pinned (no EM card needed)', () => {
  const cards = [
    { id: 'tl-1', program: { id: 'prg_a', label: 'Alpha', role: 'tl', emPinned: true } },
    { id: 'w-1', agentRole: 'worker', parentAgentSessionId: 'tl-1' },
    { id: 'other-1' },
  ];
  const { pinned, regular } = pins.partition(cards);
  assert.deepEqual(idsOf(pinned), ['tl-1', 'w-1'], 'the stamped program hoists, its worker following');
  assert.deepEqual(idsOf(regular), ['other-1'], 'a card with no program stays regular');
});

test('emPinned absent, or false, leaves the program unpinned', () => {
  for (const stamp of [undefined, false]) {
    const program = { id: 'prg_a', label: 'Alpha', role: 'tl' };
    if (stamp !== undefined) program.emPinned = stamp;
    const { pinned, regular } = pins.partition([{ id: 'tl-1', program: program }, { id: 'other-1' }]);
    assert.deepEqual(idsOf(pinned), [], 'no EM card and no true stamp -> not pinned (' + String(stamp) + ')');
    assert.deepEqual(idsOf(regular), ['tl-1', 'other-1']);
  }
});

test('an EM card present but UNpinned out-votes a lane emPinned:true (no ghost pin)', () => {
  const cards = [
    em(), // the EM card is here and not pinned
    { id: 'tl-1', program: { id: 'prg_a', label: 'Alpha', role: 'tl', emPinned: true } },
  ];
  const { pinned, regular } = pins.partition(cards);
  assert.deepEqual(idsOf(pinned), [], 'the present, unpinned EM card decides -- the lane stamp never out-votes it');
  assert.deepEqual(idsOf(regular), ['em-1', 'tl-1']);
});
