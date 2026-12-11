'use strict';

// The lane row's MACHINE chip, and the brief's
// `Machine:` line.
//
// The board's lane row grows `remote` ONLY for a lane LAUNCHED on another machine (`lib/program/board.js`
// gates on `placement_json.remote.origin === 'launched'`), so this file drives the renderer with the
// payloads the board can actually produce: a remote lane, a local lane (no `remote` key at all), and an
// adopted one. The label is the machine NAME through the ONE policy (`CTMMachineLabel.nameOf`) — never an
// id — and the chip STATE is the board's own machine badges.
//
// Tier: unit. Pure functions over plain payloads; no store, no process, no port.
//
// Synthetic payloads only: the machine name `other-box` and every id below are invented for this test.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  laneChips, laneChipsHtml, laneMachineChip, MACHINE_CHIP_TITLE,
} = require('../public/js/core/program-group-render.js');
const { renderLaneBrief } = require('../lib/program/lane-create');

/** The client's own escaper, spelled the way public/js passes it (`escHtml`). */
const esc = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The board's row for a lane LAUNCHED on another machine (`buildBoard`'s `remote` block). */
const remoteLane = (over = {}) => ({
  ticket_id: 'lane_000001',
  slug: 'lane-alpha',
  stage: { stage: 'working' },
  remote: {
    origin: 'launched',
    state: 'launched',
    machine_name: 'other-box',
    last_contact_at: '2026-12-07T00:00:00.000Z',
  },
  ...over,
});

/** Every MACHINE chip the value draws (there is at most one). */
const machineChips = (value) => laneChips(value).filter((chip) => chip.kind === 'machine');

test('a remote lane draws the machine chip labelled by NAME, and a local lane draws none', () => {
  const remote = machineChips(remoteLane());
  assert.equal(remote.length, 1);
  assert.equal(remote[0].text, 'other-box', 'the chip is the machine NAME');
  assert.equal(remote[0].state, 'ok');
  assert.equal(remote[0].title, MACHINE_CHIP_TITLE.ok);
  assert.match(remote[0].cls, /\bmachine\b/);

  // A LOCAL lane: the board row has `machine: ''` and NO `remote` key, so today's row is unchanged.
  const local = { ticket_id: 'lane_000002', slug: 'lane-local', machine: '', stage: { stage: 'working' } };
  assert.equal(Object.prototype.hasOwnProperty.call(local, 'remote'), false);
  assert.deepEqual(machineChips(local), [], 'a local lane shows no machine chip');
  assert.deepEqual(laneChips(local), [], 'and nothing else grew either');

  // The html half: the remote row draws exactly one machine span, the local row draws none.
  const html = laneChipsHtml(remoteLane(), esc);
  assert.equal(html,
    '<span class="session-lifecycle-chip program-lane-chip machine ok" data-lane-chip="machine"'
    + ' data-lane-chip-state="ok" title="' + MACHINE_CHIP_TITLE.ok + '">other-box</span>');
  assert.equal(laneChipsHtml(local, esc), '');
});

test('the chip state mirrors the board machine badges, and a durable unknown reads unreachable', () => {
  const badge = (badgeName) => machineChips(remoteLane({ stage: { stage: 'working', badge: badgeName } }))[0];
  assert.equal(badge('machine_unreachable').state, 'machine_unreachable');
  assert.equal(badge('machine_unreachable').title, MACHINE_CHIP_TITLE.machine_unreachable);
  assert.equal(badge('machine_unknown').state, 'machine_unknown');
  assert.equal(badge('machine_unknown').title, MACHINE_CHIP_TITLE.machine_unknown);

  // No badge: the durable state the lifecycle writes decides — a partition reads unreachable, a lane whose
  // box last answered reads ok, and anything else is not a chip state.
  const withState = (state) => machineChips(remoteLane({ remote: { ...remoteLane().remote, state } }))[0];
  assert.equal(withState('unknown').state, 'machine_unreachable');
  assert.equal(withState('launched').state, 'ok');
  assert.equal(withState('dispatched').state, 'ok');
  assert.equal(withState('').state, 'ok');

  // The badge WINS over the durable state: a lane whose box answered moments ago (state launched) but whose
  // catalog row is gone still reads machine_unknown — the board's own verdict.
  const both = machineChips(remoteLane({
    stage: { stage: 'working', badge: 'machine_unknown' },
    remote: { ...remoteLane().remote, state: 'launched' },
  }))[0];
  assert.equal(both.state, 'machine_unknown');
});

test('the label is the NAME ladder, never an id — and a row that names no machine draws no chip', () => {
  // The board's own block: the name, plus the id-ish keys a lane row carries.
  const named = machineChips(remoteLane({
    machine: 'ctm-box-5678',
    remote: { ...remoteLane().remote, ctm_session_id: 'sess_0001', machine_id: 'ctm-box-5678' },
  }))[0];
  assert.equal(named.text, 'other-box');

  // A block that carries only an instance id: the ONE policy parses the HOST out of it —
  // never the raw id, and never a fall-through to the row's own `machine` field.
  const fromId = machineChips(remoteLane({
    machine: 'ctm-box-5678',
    remote: { origin: 'launched', state: 'launched', instanceId: 'ctm-box-5678' },
  }))[0];
  assert.equal(fromId.text, 'box');
  assert.notEqual(fromId.text, 'ctm-box-5678');

  // FAILURE PATHS of the added call: no name anywhere in the block, and no block at all, both draw nothing
  // (never a chip labelled with the row's machine, and never a throw).
  const nameless = remoteLane({ machine: 'ctm-box-5678', remote: { origin: 'launched', state: 'launched' } });
  assert.equal(laneMachineChip(nameless), null);
  assert.equal(laneMachineChip(remoteLane({ remote: { origin: 'launched', machine_name: '   ' } })), null);
  assert.equal(laneMachineChip({ ticket_id: 'x' }), null, 'no remote block -> no chip');
  assert.equal(laneMachineChip({ remote: [] }), null, 'an array is not a remote block');
  assert.equal(laneMachineChip({ remote: 'other-box' }), null, 'a string is not a remote block');
  assert.equal(laneMachineChip(null), null);
  assert.equal(laneMachineChip(undefined), null);
  assert.equal(laneMachineChip('other-box'), null);
});

test('an ADOPTED remote lane (origin joined) draws no chip — only a LAUNCH is a remote lane', () => {
  const adopted = remoteLane({ remote: { ...remoteLane().remote, origin: 'joined' } });
  assert.deepEqual(machineChips(adopted), [], 'adoption is not a launch');
  assert.equal(laneMachineChip(adopted), null);
  // A block with no `origin` at all keeps the chip: the board always sets it, and an older payload that
  // does not must not lose its machine.
  assert.equal(machineChips(remoteLane({ remote: { state: 'launched', machine_name: 'other-box' } }))[0].text, 'other-box');
});

test('the machine chip reads FIRST, before the question and the approval chips', () => {
  const lane = remoteLane({ open_questions: [{ blocking: true, state: 'open' }], approval: { tier: 'owner' } });
  assert.deepEqual(laneChips(lane).map((chip) => chip.kind), ['machine', 'question', 'approval']);
  // A local lane with the same two chips keeps the array it always had, byte for byte.
  const local = { open_questions: [{ blocking: true, state: 'open' }], approval: { tier: 'owner' } };
  assert.deepEqual(laneChips(local).map((chip) => chip.kind), ['question', 'approval']);
});

test('a machine name a lane cannot escape is escaped in the html, never injected', () => {
  const hostile = remoteLane({ remote: { ...remoteLane().remote, machine_name: '<img src=x onerror=1>' } });
  const html = laneChipsHtml(hostile, esc);
  assert.equal(html.includes('<img'), false, 'the name is escaped, never markup');
  assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
  assert.deepEqual(machineChips(hostile)[0].text, '<img src=x onerror=1>', 'the derivation keeps the raw name');
});

test('the brief of a remote lane names the machine, and a local brief is unchanged', () => {
  const brief = (over) => renderLaneBrief({
    program: { label: 'Program One', title: 'Program One' },
    laneSlug: 'lane-alpha',
    ticketId: 'lane_000001',
    laneClass: 'implementation',
    whySession: 'multi_wp',
    scopeMd: 'Land the alpha piece.',
    sourceMd: 'source bytes',
    rulings: [],
    modelChoice: { model: 'claude-opus-4-5', tier: 'default', reason: 'tl_staffing_default' },
    harness: 'claude-code',
    ...over,
  });
  const machineLine = (text) => text.split('\n').find((line) => line.startsWith('Machine: '));

  // The remote lane's brief carries the BOX's name — exactly the pinned sentence.
  assert.equal(machineLine(brief({ machine: 'other-box' })), 'Machine: other-box · harness: claude-code');
  // A local lane: no machine was placed, so the caller's own display name (or `unknown`) is the line —
  // the same bytes this line rendered before.
  assert.equal(machineLine(brief({ machine: '', selfDisplayName: () => 'other-box' })), 'Machine: other-box · harness: claude-code');
  assert.equal(machineLine(brief({ machine: '', selfDisplayName: () => '' })), 'Machine: unknown · harness: claude-code');
  // A placed machine wins over the self name, so a remote brief never prints the home machine's name.
  assert.equal(machineLine(brief({ machine: 'box', selfDisplayName: () => 'other-box' })), 'Machine: box · harness: claude-code');
});
