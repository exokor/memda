'use strict';

// @test-inputs: ../lib/session-group-merge.js

// The pure merge module.
//
// Tier: unit. lib/session-group-merge.js is pure — no db, no fs, no server — so this file requires it
// alone and drives it directly (no better-sqlite3 handle, no port, no child process, no process.env).
//
// What is pinned here:
//   * the HLC format, monotonicity, and "never behind an observed stamp";
//   * mergeGroupRow/mergeMemberRow are commutative, idempotent and associative over seeded random
//     permutations of the SAME 200-op set;
//   * a concurrent rename + pin both survive (two registers, two writers);
//   * an add wins over an OLDER delete and loses to a NEWER one;
//   * digestOf is a stable function of the converged state and changes when a register diverges.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createHlc,
  compareHlc,
  parseHlc,
  formatHlc,
  mergeGroupRow,
  mergeMemberRow,
  memberKey,
  isGroupLive,
  digestOf,
} = require('../lib/session-group-merge');

// --- the clock ---------------------------------------------------------------------------------

test('the HLC stamp is <13-digit ms>.<4-digit counter>.<instanceId> and sorts as a string', () => {
  const hlc = createHlc({ instanceId: 'inst-a', nowMs: () => 1_700_000_000_123 });
  const first = hlc.now();
  assert.match(first, /^\d{13}\.\d{4}\.inst-a$/);
  assert.equal(first, '1700000000123.0000.inst-a');
  assert.deepEqual(parseHlc(first), { ms: 1_700_000_000_123, counter: 0, instanceId: 'inst-a' });
  assert.equal(formatHlc(1_700_000_000_123, 0, 'inst-a'), first);
  assert.equal(compareHlc(formatHlc(2, 0, 'a'), formatHlc(10, 0, 'a')), -1, 'zero padding makes text order numeric order');
});

test('the HLC is strictly monotonic inside one millisecond, and across a backwards wall clock', () => {
  let ms = 1_700_000_000_000;
  const hlc = createHlc({ instanceId: 'inst-a', nowMs: () => ms });
  const stamps = [hlc.now(), hlc.now(), hlc.now()];
  assert.deepEqual(stamps, [
    '1700000000000.0000.inst-a',
    '1700000000000.0001.inst-a',
    '1700000000000.0002.inst-a',
  ]);
  ms -= 60_000; // an NTP step backwards must not repeat or go behind a stamp already handed out
  const after = hlc.now();
  assert.ok(compareHlc(after, stamps[2]) > 0, `${after} sorts above ${stamps[2]}`);
});

test('observe() folds a future stamp in: the next local write sorts above it (the never-goes-backwards rule)', () => {
  const hlc = createHlc({ instanceId: 'inst-a', nowMs: () => 1_700_000_000_000 });
  hlc.now();
  const future = formatHlc(1_800_000_000_000, 7, 'inst-b');
  hlc.observe(future);
  const next = hlc.now();
  assert.ok(compareHlc(next, future) > 0, `${next} sorts above the observed ${future}`);
  // An older observation is folded in without moving the clock backwards.
  hlc.observe(formatHlc(1, 0, 'inst-c'));
  const stillAhead = hlc.now();
  assert.ok(compareHlc(stillAhead, next) > 0, 'the local clock never regresses after an old observe');
  hlc.observe('not-a-stamp');
  assert.ok(compareHlc(hlc.now(), stillAhead) > 0, 'a malformed stamp is ignored, not adopted');
});

test('a counter overflow borrows the next millisecond instead of wrapping to a stamp already used', () => {
  const hlc = createHlc({ instanceId: 'x', nowMs: () => 1_700_000_000_000 });
  let last = hlc.now();
  for (let i = 0; i < 10_010; i += 1) {
    const next = hlc.now();
    assert.ok(compareHlc(next, last) > 0, `stamp ${i} is strictly ahead`);
    last = next;
  }
  assert.match(last, /^\d{13}\.\d{4}\.x$/, 'the 4-digit counter is never exceeded');
});

// --- per-register merge ------------------------------------------------------------------------

function groupRow(id, overrides = {}) {
  return {
    id,
    name: 'g',
    name_hlc: formatHlc(1000, 0, 'a'),
    pinned: 0,
    pinned_hlc: formatHlc(1000, 0, 'a'),
    deleted: 0,
    deleted_hlc: formatHlc(1000, 0, 'a'),
    created_at: '2026-11-17T00:00:00.000Z',
    created_by: 'a',
    ...overrides,
  };
}

test('a merge is commutative and idempotent per register', () => {
  const mine = groupRow('grp_0000000000000001', { name: 'mine', name_hlc: formatHlc(2000, 0, 'a'), pinned: 1, pinned_hlc: formatHlc(1500, 0, 'a') });
  const theirs = groupRow('grp_0000000000000001', { name: 'theirs', name_hlc: formatHlc(1000, 0, 'b'), pinned: 0, pinned_hlc: formatHlc(3000, 0, 'b') });
  const ab = mergeGroupRow(mine, theirs);
  const ba = mergeGroupRow(theirs, mine);
  assert.deepEqual(ab, ba, 'commutative');
  assert.equal(ab.name, 'mine', 'the higher name stamp wins');
  assert.equal(ab.pinned, 0, 'the higher pinned stamp wins, independently of the name');
  assert.deepEqual(mergeGroupRow(ab, ab), ab, 'idempotent');
});

test('a concurrent rename and pin from two writers both survive', () => {
  const renamed = groupRow('grp_0000000000000002', { name: 'renamed', name_hlc: formatHlc(5000, 0, 'inst-a') });
  const pinned = groupRow('grp_0000000000000002', { pinned: 1, pinned_hlc: formatHlc(5001, 0, 'inst-b') });
  const merged = mergeGroupRow(renamed, pinned);
  assert.equal(merged.name, 'renamed');
  assert.equal(merged.pinned, 1);
  assert.equal(merged.name_hlc, formatHlc(5000, 0, 'inst-a'));
  assert.equal(merged.pinned_hlc, formatHlc(5001, 0, 'inst-b'));
});

test('a member row carries ONE register: group_id and position move together', () => {
  const here = { machine: 'inst-a', ctm_session_id: 's1', group_id: 'grp_0000000000000001', position: 0, hlc: formatHlc(4000, 0, 'inst-a') };
  const there = { machine: 'inst-a', ctm_session_id: 's1', group_id: 'grp_0000000000000002', position: 3, hlc: formatHlc(3000, 0, 'inst-b') };
  const merged = mergeMemberRow(here, there);
  assert.deepEqual(merged, here, 'the newer stamp carries both fields');
  assert.deepEqual(mergeMemberRow(there, here), merged, 'commutative');
  const moved = mergeMemberRow(there, { ...here, hlc: formatHlc(5000, 0, 'inst-a'), group_id: null, position: 0 });
  assert.equal(moved.group_id, null, 'a leave (group_id NULL + fresh stamp) wins over an older add');
  assert.equal(moved.position, 0);
});

test('an add wins over an OLDER delete and loses to a NEWER one', () => {
  const deleted = groupRow('grp_0000000000000003', { deleted: 1, deleted_hlc: formatHlc(6000, 0, 'inst-a') });
  const older = [{ machine: 'inst-a', ctm_session_id: 's1', group_id: deleted.id, position: 0, hlc: formatHlc(5999, 0, 'inst-b') }];
  const newer = [{ machine: 'inst-a', ctm_session_id: 's1', group_id: deleted.id, position: 0, hlc: formatHlc(6001, 0, 'inst-b') }];
  assert.equal(isGroupLive(deleted, older), false, 'a stamp below deleted_hlc does not resurrect the group');
  assert.equal(isGroupLive(deleted, newer), true, 'a stamp above deleted_hlc makes it live again');
  assert.equal(isGroupLive(groupRow('grp_0000000000000004'), []), true, 'an undeleted group is live with no members');
});

// --- the property test: seeded random permutations of one 200-op set --------------------

function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

const INSTANCES = ['inst-a', 'inst-b', 'inst-c'];
const GROUP_IDS = [
  'grp_00000000000000a1', 'grp_00000000000000a2', 'grp_00000000000000a3',
  'grp_00000000000000a4', 'grp_00000000000000a5',
];
const SESSION_IDS = ['sess-1', 'sess-2', 'sess-3', 'sess-4', 'sess-5', 'sess-6', 'sess-7'];

/** 200 ops, each written by one of three instances, over five groups and seven sessions. */
function buildOps(count = 200) {
  const clocks = new Map(INSTANCES.map((id) => [id, createHlc({ instanceId: id, nowMs: () => 1_700_000_000_000 })]));
  const ops = [];
  for (let i = 0; i < count; i += 1) {
    const who = INSTANCES[i % INSTANCES.length];
    const clock = clocks.get(who);
    const groupId = GROUP_IDS[i % GROUP_IDS.length];
    const sessionId = SESSION_IDS[i % SESSION_IDS.length];
    switch (i % 6) {
      case 0:
        ops.push({ kind: 'create', group: groupRow(groupId, {
          name: `name-${i}`, name_hlc: clock.now(), pinned_hlc: clock.now(), deleted_hlc: clock.now(), created_by: who,
        }) });
        break;
      case 1:
        ops.push({ kind: 'rename', group: groupRow(groupId, { name: `name-${i}`, name_hlc: clock.now() }) });
        break;
      case 2:
        ops.push({ kind: 'pin', group: groupRow(groupId, { pinned: i % 12 === 2 ? 1 : 0, pinned_hlc: clock.now() }) });
        break;
      case 3:
        ops.push({ kind: 'add', member: { machine: INSTANCES[i % INSTANCES.length], ctm_session_id: sessionId, group_id: groupId, position: i, hlc: clock.now() } });
        break;
      case 4:
        ops.push({ kind: 'leave', member: { machine: INSTANCES[(i + 1) % INSTANCES.length], ctm_session_id: sessionId, group_id: null, position: 0, hlc: clock.now() } });
        break;
      default:
        ops.push({ kind: 'dissolve', group: groupRow(groupId, { deleted: 1, deleted_hlc: clock.now() }) });
        break;
    }
  }
  return ops;
}

function fold(ops) {
  const groups = new Map();
  const members = new Map();
  for (const op of ops) {
    if (op.group) {
      groups.set(op.group.id, mergeGroupRow(groups.get(op.group.id) || null, op.group));
    }
    if (op.member) {
      const key = memberKey(op.member.machine, op.member.ctm_session_id);
      members.set(key, mergeMemberRow(members.get(key) || null, op.member));
    }
  }
  return { groups: [...groups.values()], members: [...members.values()] };
}

function mergeStates(a, b) {
  const groups = new Map(a.groups.map((row) => [row.id, row]));
  for (const row of b.groups) groups.set(row.id, mergeGroupRow(groups.get(row.id) || null, row));
  const members = new Map(a.members.map((row) => [memberKey(row.machine, row.ctm_session_id), row]));
  for (const row of b.members) {
    const key = memberKey(row.machine, row.ctm_session_id);
    members.set(key, mergeMemberRow(members.get(key) || null, row));
  }
  return { groups: [...groups.values()], members: [...members.values()] };
}

const OPS = buildOps(200);
const BASELINE = digestOf(fold(OPS).groups, fold(OPS).members);

test('every seeded permutation of the 200 ops converges on the same digest', () => {
  assert.equal(OPS.length, 200, 'the op set is exactly the 200 seeded ops');
  for (let seed = 1; seed <= 8; seed += 1) {
    const shuffled = shuffle(OPS, mulberry32(seed * 7919));
    const state = fold(shuffled);
    assert.equal(digestOf(state.groups, state.members), BASELINE, `permutation seed ${seed}`);
  }
});

test('the fold is idempotent — replaying every op changes nothing', () => {
  const state = fold([...OPS, ...OPS]);
  assert.equal(digestOf(state.groups, state.members), BASELINE);
  const shuffledTwice = shuffle([...OPS, ...OPS], mulberry32(4242));
  const replayed = fold(shuffledTwice);
  assert.equal(digestOf(replayed.groups, replayed.members), BASELINE);
});

test('the fold is associative — merging three partial folds equals folding all three', () => {
  const third = Math.floor(OPS.length / 3);
  const states = shuffle(OPS, mulberry32(11)).reduce((acc, op, index) => {
    acc[Math.min(2, Math.floor(index / third))].push(op);
    return acc;
  }, [[], [], []]);
  const folded = states.map((part) => fold(part));
  const left = mergeStates(mergeStates(folded[0], folded[1]), folded[2]);
  const right = mergeStates(folded[0], mergeStates(folded[1], folded[2]));
  const all = fold(OPS);
  assert.equal(digestOf(left.groups, left.members), BASELINE, '(A∘B)∘C');
  assert.equal(digestOf(right.groups, right.members), BASELINE, 'A∘(B∘C)');
  assert.equal(digestOf(all.groups, all.members), BASELINE, 'A∘B∘C');
});

test('digestOf is order-independent, sensitive to a single diverging register, and stable in shape', () => {
  const state = fold(OPS);
  const reversed = digestOf(state.groups.slice().reverse(), state.members.slice().reverse());
  assert.equal(reversed, BASELINE, 'row order does not move the digest');
  const diverged = state.groups.map((row, index) => (index === 0 ? { ...row, name: `${row.name}-diverged` } : row));
  assert.notEqual(digestOf(diverged, state.members), BASELINE, 'a changed value moves the digest');
  const restamped = state.groups.map((row, index) => (index === 0 ? { ...row, name_hlc: formatHlc(9999999999999, 0, 'zz') } : row));
  assert.notEqual(digestOf(restamped, state.members), BASELINE, 'a changed stamp moves the digest');
  assert.match(BASELINE, /^[0-9a-f]{64}$/);
  assert.equal(digestOf([], []), digestOf([], []));
});
