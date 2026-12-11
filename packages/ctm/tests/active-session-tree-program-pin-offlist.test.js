'use strict';

// Client: a program whose EM row is NOT
// among the rows the tree was built from still reads PINNED, because the pin rides the program stamp
// (`program.emPinned`) that every member row carries. `_programItem` (public/js/core/active-session-tree.js)
// falls back to that stamp exactly when `group.em` is null; when the EM row IS present the EM's own
// `lifecyclePinned` still decides (unchanged).
//
// Tier: unit. The tree module and the program rule are pure and dual-runtime. Fixtures are SYNTHETIC
// (invented ids only: p1, em-1, em-new, t1, t2) -- no real session, capture or transcript.

const { test } = require('node:test');
const assert = require('node:assert');

const tree = require('../public/js/core/active-session-tree.js');
// The REAL pinned comparator the page builds (`public/index.html#comparePinned`): a ranking by the
// saved `active_pin_order`, its fallback only reached for an id the order does not hold.
const model = require('../public/js/session-pin-order.js');

const pair = (id, fields) => [id, { meta: fields || {} }];
// The membership payload every row of a program carries. `emSessionId`/`emPinned` are the two
// OPTIONAL stamps the server half adds; a test omits them to model an old box.
const program = (id, role, extra) => Object.assign({ id: id, label: id + ' label', role: role }, extra || {});

// The production deps the tree is built with, minus `isPinned` -- absent, `_isPinnedSession` reads the
// row's own `meta.lifecyclePinned`/`meta.pinned`, which is the un-stamped box's behaviour.
const deps = (over) => Object.assign({
  bucketOf: (id, s) => s.meta.bucket || 'idle',
  compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
  comparePinned: (a, b) => (a[1].meta.pinOrder || 0) - (b[1].meta.pinOrder || 0),
}, over || {});

const sectionOf = (built, kind) => built.sections.find((s) => s.kind === kind);
const programRoot = (built) => built.sections.flatMap((s) => s.roots).find((r) => r.kind === 'program');

test('TL rows only, lanes stamped emPinned:true -> the program item is pinned', () => {
  const built = tree.buildActiveSessionTree([
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 1 }),
    pair('t2', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 2 }),
  ], deps());

  const pinned = sectionOf(built, 'pinned');
  assert.ok(pinned, 'there is a pinned section');
  assert.strictEqual(pinned.count, 1);
  const root = programRoot(built);
  assert.strictEqual(root.programId, 'p1');
  assert.strictEqual(root.pinned, true);
  assert.strictEqual(root.em, null, 'no EM row was in the list');
  assert.strictEqual(pinned.roots[0], root, 'the program root IS the pinned section root');
  assert.ok(!sectionOf(built, 'group') && !built.sections.some((s) => s.kind === 'bucket' && s.roots.includes(root)),
    'the program is not also drawn in a status bucket');
});

test('emPinned:false, or an absent stamp, reads UNPINNED and stays in its status bucket', () => {
  for (const stamp of [false, undefined]) {
    const built = tree.buildActiveSessionTree([
      pair('t1', { program: program('p1', 'tl', Object.assign({ emSessionId: 'em-1' }, stamp === undefined ? {} : { emPinned: stamp })), bucket: 'running', order: 1 }),
    ], deps());
    assert.strictEqual(sectionOf(built, 'pinned'), undefined, 'no ghost pin for ' + String(stamp));
    assert.strictEqual(programRoot(built).pinned, false);
    assert.strictEqual(sectionOf(built, 'bucket').key, 'running', 'it falls through to its own bucket');
  }
});

test('only ONE lane needs the stamp for the whole program to read pinned', () => {
  const built = tree.buildActiveSessionTree([
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: false }), bucket: 'running', order: 1 }),
    pair('t2', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 2 }),
  ], deps());
  assert.strictEqual(programRoot(built).pinned, true);
  assert.ok(sectionOf(built, 'pinned'));
});

test('an EM row present with lifecyclePinned:true is pinned, exactly as before', () => {
  const built = tree.buildActiveSessionTree([
    pair('em-1', { program: program('p1', 'em', { emSessionId: 'em-1' }), lifecyclePinned: true, bucket: 'idle', order: 0 }),
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1' }), bucket: 'running', order: 1 }),
  ], deps());

  const root = programRoot(built);
  assert.strictEqual(root.pinned, true);
  assert.strictEqual(root.em[0], 'em-1', 'the head row is the EM row');
  assert.ok(sectionOf(built, 'pinned'));
});

test('an EM row present and UNpinned pins nothing, whatever the lanes say', () => {
  const built = tree.buildActiveSessionTree([
    pair('em-1', { program: program('p1', 'em', { emSessionId: 'em-1' }), bucket: 'idle', order: 0 }),
    // A stale/contradictory lane stamp must NOT out-vote a present, unpinned EM.
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 1 }),
  ], deps());
  assert.strictEqual(programRoot(built).pinned, false);
  assert.strictEqual(sectionOf(built, 'pinned'), undefined);
});

test('EM row absent, lanes stamped emPinned:true -> still pinned (the restart case)', () => {
  const built = tree.buildActiveSessionTree([
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 1 }),
  ], deps());
  assert.strictEqual(built.sections[0].kind, 'pinned');
  assert.strictEqual(programRoot(built).pinned, true);
  assert.strictEqual(programRoot(built).em, null);
});

test('the EM id moved -- the NEW EM row is present and pinned, so the head is the new EM', () => {
  const built = tree.buildActiveSessionTree([
    // The old id (em-old) is gone; the lanes now name em-new, whose row is here and pinned.
    pair('em-new', { program: program('p1', 'em', { emSessionId: 'em-new' }), lifecyclePinned: true, bucket: 'idle', order: 0 }),
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-new' }), bucket: 'running', order: 1 }),
  ], deps());
  const root = programRoot(built);
  assert.strictEqual(root.pinned, true);
  assert.strictEqual(root.em[0], 'em-new', 'the head row is the re-keyed EM');
  assert.strictEqual(sectionOf(built, 'pinned').roots[0], root);
});

test('the new EM row is present but unpinned while the OLD stamp lingers -> no ghost pin', () => {
  // The EM row is here (so `emRow` decides) and it is not pinned: a stale `emPinned:true` on a lane
  // must not resurrect the pin. (The union rule only runs when the EM row is ABSENT.)
  const built = tree.buildActiveSessionTree([
    pair('em-new', { program: program('p1', 'em', { emSessionId: 'em-new' }), bucket: 'idle', order: 0 }),
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-new', emPinned: true }), bucket: 'running', order: 1 }),
  ], deps());
  assert.strictEqual(programRoot(built).pinned, false);
  assert.strictEqual(sectionOf(built, 'pinned'), undefined);
});

test('a non-program row is unaffected by the stamp rule', () => {
  const built = tree.buildActiveSessionTree([
    pair('solo', { bucket: 'running', order: 1 }),
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 2 }),
  ], deps());
  const everything = built.sections.flatMap((s) => s.roots);
  assert.ok(everything.some((r) => r.kind === 'session' && r.id === 'solo'), 'the plain row is a root');
  const pinnedIds = (sectionOf(built, 'pinned') || { roots: [] }).roots.map((r) => r.programId);
  assert.deepStrictEqual(pinnedIds, ['p1'], 'only the stamped program is pinned');
  assert.ok(sectionOf(built, 'bucket').roots.some((r) => r.id === 'solo'), 'the plain row sits in its bucket');
});

// --- The pinned ORDER is keyed by the program's EM id even when the EM row is off the
// list. The pinned sort reads `_programItem`'s `pinKey`, whose [0] is the EM id stamped on the lanes
// (`program.emSessionId`, the same reader the off-list head's door uses); `rep` is unchanged. Without it
// the unit ranked by its FIRST LANE -- a key no client order can hold -- so a pin written while the EM
// row was present dropped to the bottom the moment the row went missing (a restart, an EM resume).
function pinnedRootIds(built) {
  return (sectionOf(built, 'pinned') || { roots: [] }).roots.map((r) => (r.kind === 'program' ? 'program:' + r.programId : r.id));
}
function pinnedDeps(saved) {
  const controller = model.createActivePinOrderController({
    getRoots: () => [], getState: () => ({}), save: async () => ({ ok: true }),
  });
  controller.hydrate(saved);
  return { comparePinned: (a, b) => controller.compare(a, b, () => 0) };
}

test('an EM row off the list still ranks the program by its EM id, so its pinned slot holds', () => {
  const built = tree.buildActiveSessionTree([
    pair('t1', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 1 }),
    pair('t2', { program: program('p1', 'tl', { emSessionId: 'em-1', emPinned: true }), bucket: 'running', order: 2 }),
    pair('plain', { lifecyclePinned: true, bucket: 'idle', order: 3 }),
  ], deps(pinnedDeps(['em-1', 'plain']))); // the order was written while the EM row was present

  const root = programRoot(built);
  assert.strictEqual(root.em, null, 'the EM row is not in this list');
  assert.strictEqual(root.lanes[0].entry[0], 't1', 'the unit still DISPLAYS its first lane');
  assert.deepStrictEqual(pinnedRootIds(built), ['program:p1', 'plain'],
    'the program keeps slot 0: ranked by its EM id, not its first lane');
});

test('with no EM id on any lane the pinned sort falls back to the first lane (unchanged)', () => {
  const built = tree.buildActiveSessionTree([
    pair('t1', { program: program('p1', 'tl', { emPinned: true }), bucket: 'running', order: 1 }),
    pair('plain', { lifecyclePinned: true, bucket: 'idle', order: 2 }),
  ], deps(pinnedDeps(['em-1', 'plain'])));

  assert.strictEqual(programRoot(built).em, null);
  // `t1` is not in the order and no lane names an EM id, so the unit draws last -- today's behaviour.
  assert.deepStrictEqual(pinnedRootIds(built), ['plain', 'program:p1']);
});
