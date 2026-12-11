'use strict';

// The pure delta core. One broadcast pass must yield BOTH wire forms of the same frame:
// the full list (byte-identical to `serializeSessionListEnvelope`, plus the appended `listSeq`) and
// when a previous frame's row hashes are known, a delta a socket that declared `sessions-delta` can
// apply to reproduce exactly those rows.
//
// The reconstruction is checked with the SAME code both consumers run: the hub's peer-link handler
// (`resolveLinkFrame` → `applyDelta`) and the desktop page (`CTMSessionListDelta.resolveMessage` →
// `applyDelta`) share public/js/core/session-list-delta-client.js, so this property test covers the
// producer and both consumers at once. The 500-step random walk is seeded, so a failure is
// reproducible from the printed step number.
//
// The walk runs against the REAL row shape — every row is re-stamped from the
// server's advancing clock on every step — so it also pins the as-of projection: a row whose facts
// did not move is never re-sent, and the rows the client reconstructs are byte-for-byte the rows the
// server built at that clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildListPayloads, encodeResult, decodeResult, applyDelta, resolveFrame, resolveLinkFrame,
  STAMP_PATHS, AGE_PATHS, canonicalRowForHash, reprojectRow,
} = require('../lib/session-list-delta');
const { serializeSessionListEnvelope } = require('../lib/broadcast-serialize');
const client = require('../public/js/core/session-list-delta-client');

// Deterministic 32-bit PRNG (mulberry32): the walk is random but reproducible — a failure names the
// step index, and re-running with the same seed replays it exactly.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The FACTS of a row — everything that is not a clock projection.
function makeRow(n) {
  return {
    id: `row-${n}`,
    title: `Session ${n} — 日本語 emoji 🚀 "quoted"`,
    state: n % 3 === 0 ? 'running' : 'idle',
    nested: { depth: [1, null, `x${n}`], note: 'tab\there\nnewline' },
    // The row shape: `workspaceTracking` is the biggest part of a real row, its `git` leaf moves
    // on its own probe, and `editors` is an array of objects — so a patch is exercised at depth 1, 2
    // and 3 and a whole-array replacement has something real to replace.
    workspaceTracking: {
      cwd: `/tmp/w${n}`,
      git: { collectedAt: n * 1_000, branch: `main-${n}`, dirty: false },
      editors: [{ path: `a${n}.js`, at: n }],
    },
    idleMin: n % 7,
    phase: { kind: 'working', label: `phase ${n}` },
  };
}

// The walk's mutation repertoire. Every path below is a FACT — the row builder's
// own clock projections (`liveStatusAt`, `phaseAt`, `evidenceAges`, …) are never touched by the walk,
// so a `patch` can only ever name a real change.
const FACT_PATHS = [
  ['title'],
  ['state'],
  ['nested', 'note'],
  ['nested', 'depth'],
  ['workspaceTracking', 'cwd'],
  ['workspaceTracking', 'git', 'collectedAt'],
  ['workspaceTracking', 'git', 'branch'],
  ['workspaceTracking', 'git', 'dirty'],
  ['workspaceTracking', 'editors'],
  ['idleMin'],
  ['phase', 'label'],
];

function writePath(root, path, value) {
  let node = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    if (!node[path[i]] || typeof node[path[i]] !== 'object') node[path[i]] = {};
    node = node[path[i]];
  }
  node[path[path.length - 1]] = value;
}

function readPath(root, path) {
  let node = root;
  for (const key of path) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[key];
  }
  return node;
}

// The row builder's clock projections: the stamps are the build clock, `evidenceAges.*` are
// that clock minus the row's own (fixed) event times. `eventAt` is the fixed event time per row.
const CLOCK_START = 1_700_000_000_000;

function stampRow(row, now, eventAt) {
  const event = eventAt.get(row.id);
  return {
    ...row,
    liveStatusAt: now,
    phaseAt: now,
    verdictAt: now,
    runtimeWork: { updatedAt: now, running: row.state === 'running' ? 1 : 0 },
    runtime_work: { updatedAt: now, running: row.state === 'running' ? 1 : 0 },
    evidenceAges: { agentEvidence: now - event, agentOutput: now - event - 5 },
  };
}

test('500 random steps — the delta reconstructs the full rows, path patches included, and the full payload stays byte-identical', () => {
  const rand = mulberry32(0x51ee7);
  const pick = (n) => Math.floor(rand() * n);
  const eventAt = new Map();
  const newRow = (n) => { const row = makeRow(n); eventAt.set(row.id, CLOCK_START - 1_000 * (n + 1)); return row; };
  // A random value for a mutated leaf: the four primitive shapes plus the two composites, so the walk
  // covers set-to-null, whole-array replacement and both directions of an object↔primitive swap.
  const randomValue = (step) => {
    switch (pick(6)) {
      case 0: return pick(1000);
      case 1: return `v${step}-${pick(1000)}`;
      case 2: return pick(2) === 0;
      case 3: return null;
      case 4: return [pick(100), null, `s${step}`];
      default: return { kind: `k${pick(9)}`, at: pick(999_999) };
    }
  };
  let rows = [newRow(0), newRow(1), newRow(2)];
  let nextId = 3;
  let restoring = false;
  let machinesPending;
  let prevFull = null;
  let prevParsed = null;
  let base = null;
  let deltaSteps = 0;
  let clockOnlySteps = 0;
  let patchedRows = 0;
  let patchedPaths = 0;
  // The server's clock, advanced by 1..5000 ms per step, and the row builder re-stamped from
  // it. Only the facts below are mutated by the walk; the stamps move on their own.
  let now = CLOCK_START;
  // The page's own cursor, advanced by the SAME frames a real page sees (`resolveFrame`), so the walk
  // also covers the state a patch leaves behind: a client that never re-seeds still lands on the
  // server's rows, step after step.
  let cursor = null;
  const asked = [];

  for (let step = 0; step < 500; step += 1) {
    now += 1 + Math.floor(rand() * 5000);
    // ---- one random mutation of the model list -------------------------------------------------
    const action = pick(11);
    if (action === 0 && rows.length) rows.splice(pick(rows.length), 1);
    else if (action === 1) rows.push(newRow(nextId++));
    else if (action === 2 && rows.length) {
      // A random leaf change at depth 1..3.
      const row = rows[pick(rows.length)];
      row.title = `${row.title}!${step}`;
      if (Array.isArray(row.nested && row.nested.depth)) row.nested.depth.push(step);
      else writePath(row, ['nested', 'depth'], [step]);
      if (step % 5 === 0) row.state = row.state === 'idle' ? 'running' : 'idle';
    } else if (action === 3 && rows.length) {
      // A whole-array replacement (arrays are leaves).
      const row = rows[pick(rows.length)];
      row.workspaceTracking.editors = [{ path: `b${step}.js`, at: step }];
    } else if (action === 4 && rows.length) {
      const row = rows[pick(rows.length)];
      writePath(row, FACT_PATHS[pick(FACT_PATHS.length)], null);
    } else if (action === 5 && rows.length) {
      // A key the row never had: it must travel as a `set` at its own path.
      rows[pick(rows.length)][`extra${step}`] = randomValue(step);
    } else if (action === 6 && rows.length) {
      // A key that leaves: it must travel as an `unset` at its shallowest absent path.
      const row = rows[pick(rows.length)];
      const keys = Object.keys(row).filter(key => key.startsWith('extra') || key === 'phase');
      if (keys.length) delete row[keys[pick(keys.length)]];
      else delete row.idleMin;
    } else if (action === 7 && rows.length) {
      // An object↔primitive swap, at depth 1 or 2.
      const row = rows[pick(rows.length)];
      const path = FACT_PATHS[pick(FACT_PATHS.length)];
      const current = readPath(row, path);
      writePath(row, path, current && typeof current === 'object' && !Array.isArray(current) ? randomValue(step) : { swapped: true, at: step });
    } else if (action === 8 && rows.length > 1) {
      const i = pick(rows.length);
      const j = pick(rows.length);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    } else if (action === 9 && rows.length) {
      // A structural move that keeps the same set of ids: reordering must still be reported through
      // `order` alone (no upsert, no patch, no remove).
      rows = [rows[rows.length - 1], ...rows.slice(0, -1)];
    }
    // action === 10 is a deliberate no-op step: the delta must still describe the (unchanged) list.
    // Actions 8/9/10 move no fact at all, so the frame they produce may only advance the clock.
    const clockOnly = action === 8 || action === 9 || action === 10;

    if (step % 7 === 0) restoring = !restoring;
    if (step % 11 === 0) machinesPending = pick(3);
    else if (step % 13 === 0) machinesPending = undefined;

    // ---- the row builder rebuilds every row at the new clock ------------------------
    rows = rows.map(row => stampRow(row, now, eventAt));

    const listSeq = step + 1;
    const envelope = { type: 'sessions', restoring, sessions: rows };
    if (machinesPending !== undefined) envelope.machinesPending = machinesPending;
    envelope.listSeq = listSeq;

    // `opts.now` is the clock seam: production stamps the same instant on the op envelope.
    // `base.full` is the previous frame's payload — the rows a patch is diffed against.
    const result = buildListPayloads(envelope, base, { now });
    const where = `step ${step}`;

    // ---- `full` is byte-identical to the serializer's own envelope -------------------
    assert.equal(result.full, serializeSessionListEnvelope(envelope), `${where}: full payload drifted`);
    assert.equal(result.full, JSON.stringify(envelope), `${where}: full payload is the plain envelope`);

    // ---- the read-pool result frame round-trips the dual payload --------------------------------
    const decoded = decodeResult(encodeResult(result));
    assert.equal(decoded.full, result.full, `${where}: framed full payload drifted`);
    assert.equal(decoded.delta, result.delta, `${where}: framed delta payload drifted`);
    assert.deepEqual(decoded.rowHashes, result.rowHashes, `${where}: framed row hashes drifted`);

    if (base === null) {
      assert.equal(result.delta, null, `${where}: no base, so no delta`);
    } else {
      deltaSteps += 1;
      const delta = JSON.parse(result.delta);
      assert.equal(delta.type, 'sessions-delta', where);
      assert.equal(delta.listSeq, listSeq, `${where}: delta names its own sequence`);
      assert.equal(delta.baseSeq, base.listSeq, `${where}: delta names the base it was diffed against`);
      assert.equal(delta.restoring, restoring, `${where}: restoring rides the delta`);
      assert.equal(delta.machinesPending, machinesPending, `${where}: machinesPending rides the delta`);
      assert.equal(delta.asOf, now, `${where}: every delta names the clock its rows were built at`);
      // `patch` sits between `asOf` and `upsert`, and is ABSENT when nothing was patched — so a
      // delta that patched nothing is byte-identical to the earlier delta.
      const expectedKeys = ['type', 'restoring', 'listSeq', 'baseSeq', 'asOf'];
      if (delta.patch !== undefined) {
        assert.ok(Array.isArray(delta.patch) && delta.patch.length, `${where}: an empty patch is never emitted`);
        expectedKeys.push('patch');
      }
      expectedKeys.push('upsert', 'remove', 'order');
      if (machinesPending !== undefined) expectedKeys.push('machinesPending');
      assert.deepEqual(Object.keys(delta), expectedKeys, `${where}: delta key order is the registered wire shape`);

      // Every upsert entry is a COMPLETE row: a row new since `baseSeq` is never sent as a patch.
      for (const row of delta.upsert) {
        assert.deepEqual(row, rows.find(candidate => candidate.id === row.id), `${where}: upsert row ${row.id} is not the full row`);
        assert.equal(Object.keys(row).length, Object.keys(rows.find(c => c.id === row.id)).length, `${where}: upsert row ${row.id} is partial`);
      }
      // A frame whose only change is the clock re-sends no row body at all — this is the
      // whole point of the change (before it, every step of this walk upserted every row).
      if (clockOnly) {
        clockOnlySteps += 1;
        assert.deepEqual(delta.upsert, [], `${where}: a clock-only step must not re-send any row`);
        assert.equal(delta.patch, undefined, `${where}: a clock-only step must not patch any row`);
      }
      // `upsert` ids are exactly the rows that are NEW since `baseSeq`; `patch` ids exactly the rows
      // that existed at `baseSeq` and changed; `remove` exactly the departed ones. `upsert` and
      // `patch` never name the same id.
      const priorIds = base.rowHashes.map(entry => entry[0]);
      const nowIds = rows.map(row => row.id);
      const priorHash = new Map(base.rowHashes);
      const changed = [];
      const added = [];
      for (let i = 0; i < rows.length; i += 1) {
        if (priorHash.get(rows[i].id) === result.rowHashes[i][1]) continue;
        (priorHash.has(rows[i].id) ? changed : added).push(rows[i].id);
      }
      const patchedIds = (delta.patch || []).map(entry => entry.id);
      patchedRows += patchedIds.length;
      for (const entry of delta.patch || []) {
        assert.deepEqual(Object.keys(entry), ['id', 'set', 'unset'], `${where}: patch entry ${entry.id} is not { id, set, unset }`);
        assert.ok(Array.isArray(entry.set) && Array.isArray(entry.unset), `${where}: patch entry ${entry.id} set/unset are arrays`);
        assert.ok(entry.set.length || entry.unset.length, `${where}: patch entry ${entry.id} is empty`);
        patchedPaths += entry.set.length + entry.unset.length;
        for (const [path] of entry.set) assert.ok(Array.isArray(path) && path.length, `${where}: a set path is a non-empty array`);
        for (const path of entry.unset) assert.ok(Array.isArray(path) && path.length, `${where}: an unset path is a non-empty array`);
      }
      assert.deepEqual([...patchedIds].sort(), [...changed].sort(), `${where}: patched set drifted`);
      assert.deepEqual(delta.upsert.map(row => row.id).sort(), [...added].sort(), `${where}: upsert set drifted`);
      assert.equal(patchedIds.some(id => delta.upsert.some(row => row.id === id)), false, `${where}: upsert and patch must not name the same id`);
      assert.deepEqual(delta.remove, priorIds.filter(id => !nowIds.includes(id)), `${where}: remove set drifted`);
      assert.deepEqual(delta.order, nowIds, `${where}: order is the complete id order`);
      // An unset never names a path under a set path of the same entry: the consumer deletes the
      // shallowest absent path, so nothing below it can also be written.
      for (const entry of delta.patch || []) {
        for (const [setPath] of entry.set) {
          for (const unsetPath of entry.unset) {
            const under = setPath.length <= unsetPath.length && setPath.every((key, i) => unsetPath[i] === key);
            assert.equal(under, false, `${where}: unset ${unsetPath} sits under set ${setPath}`);
          }
        }
      }

      // ---- the client core reconstructs the full rows from the delta alone --
      // Not just the same facts: the re-projected rows must deep-equal the rows the server rebuilt at
      // THIS clock, stamps and ages included.
      const applied = client.applyDelta(client.createState(prevParsed), delta);
      assert.ok(applied, `${where}: the delta must apply on top of its named base`);
      assert.deepEqual(applied.rows, rows, `${where}: reconstruction drifted`);
      for (const row of applied.rows) {
        assert.equal(row.liveStatusAt, now, `${where}: every reconstructed row is projected onto the delta's asOf`);
      }
      assert.equal(applied.state.listSeq, listSeq, `${where}: the cursor advances to the delta's listSeq`);
      // The hub's link handler and the page's resolver share this core; `applyDelta` is re-exported
      // by lib/session-list-delta.js, so both are the same function object.
      assert.equal(applyDelta, client.applyDelta, 'lib re-exports the shared core, never a copy');
    }

    // ---- The page's own cursor, advanced frame by frame, lands on the same rows ----------
    // This is the path a real page runs: a full frame re-seeds, a delta (patch included) is applied
    // on top of the row the page already holds — never on a freshly parsed full list.
    const resolved = client.resolveFrame(cursor, result.delta ? JSON.parse(result.delta) : JSON.parse(result.full), (m) => asked.push(m));
    assert.deepEqual(asked, [], `${where}: a contiguous walk never asks for a resync`);
    assert.ok(resolved.message, `${where}: a contiguous frame is never dropped`);
    cursor = resolved.state;
    assert.deepEqual(resolved.message.sessions, rows, `${where}: the persistent page cursor drifted`);

    prevFull = result.full;
    prevParsed = JSON.parse(result.full);
    base = { listSeq, rowHashes: result.rowHashes, full: prevFull };
  }

  assert.equal(deltaSteps, 499, 'every step after the first had a base');
  assert.ok(clockOnlySteps > 50, `the walk really covered clock-only steps (${clockOnlySteps})`);
  assert.ok(patchedRows > 200, `the walk really patched existing rows (${patchedRows})`);
  assert.ok(patchedPaths > 200, `the walk really named changed paths (${patchedPaths})`);
  assert.ok(prevFull.includes('"listSeq":500'), 'the walk really reached the last step');
});

test('a no-op step produces an empty delta, and a reorder-only step is `order` alone', () => {
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const envelope = { type: 'sessions', restoring: false, sessions: rows, listSeq: 1 };
  const first = buildListPayloads(envelope, null);
  assert.equal(first.delta, null);

  const same = buildListPayloads({ ...envelope, listSeq: 2 }, { listSeq: 1, rowHashes: first.rowHashes }, { now: 1_000 });
  assert.deepEqual(JSON.parse(same.delta), {
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 1_000, upsert: [], remove: [], order: ['a', 'b'],
  }, 'unchanged rows are described by `order` alone');

  const reordered = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: [rows[1], rows[0]], listSeq: 3 },
    { listSeq: 2, rowHashes: same.rowHashes },
    { now: 1_500 },
  );
  assert.deepEqual(JSON.parse(reordered.delta), {
    type: 'sessions-delta', restoring: false, listSeq: 3, baseSeq: 2, asOf: 1_500, upsert: [], remove: [], order: ['b', 'a'],
  }, 'a pure reorder carries no row bodies at all');
});

test('the delta key order is the registered wire shape, with `machinesPending` last when present', () => {
  const first = buildListPayloads({ type: 'sessions', restoring: false, sessions: [], listSeq: 1 }, null, { now: 1_000 });
  const next = buildListPayloads(
    { type: 'sessions', restoring: true, sessions: [{ id: 'a' }], machinesPending: 2, listSeq: 2 },
    { listSeq: 1, rowHashes: first.rowHashes },
    { now: 1_000 },
  );
  assert.equal(next.delta,
    '{"type":"sessions-delta","restoring":true,"listSeq":2,"baseSeq":1,"asOf":1000,"upsert":[{"id":"a"}],"remove":[],"order":["a"],"machinesPending":2}');
});

// ---------------------------------------------------------------------------------------------
// The row path patch
// ---------------------------------------------------------------------------------------------

// The row: ~20 KB, of which `workspaceTracking` is about half. The real list re-sends ~5 such rows
// a second because ONE timestamp moved, so this is the row this case measures.
function bigRow(id, now, event, facts = {}) {
  const files = Array.from({ length: 90 }, (_, i) => ({
    path: `packages/ctm/public/js/features/very/long/path/file-${i}.js`,
    additions: i, deletions: i * 2,
  }));
  const agentTail = Array.from({ length: 110 }, (_, i) => ({
    at: now - i * 1_000,
    text: `line ${i} of the agent transcript tail, long enough to be realistic`,
  }));
  return {
    id,
    title: `Session ${id} — a realistic title`,
    liveStatusAt: now,
    phaseAt: now,
    verdictAt: now,
    runtimeWork: { updatedAt: now, running: 1 },
    runtime_work: { updatedAt: now, running: 1 },
    evidenceAges: { agentEvidence: now - event, agentOutput: now - event - 5 },
    lastAgentOutputAt: now - event,
    lastActivity: now - 10,
    activeTurnLastEvidenceAt: now - 20,
    workspaceTracking: {
      cwd: '/Users/x/ws/project/ctm',
      git: { branch: 'fix/example-branch', collectedAt: 1_790_000_000_000, dirty: true, files },
      probes: { count: 12, lastMs: 41 },
    },
    agentTail,
    ...facts,
  };
}

test('a 20 KB row whose only change is `lastAgentOutputAt` travels as ONE patch of one path', () => {
  const clock = 1_700_000_000_000;
  const event = clock - 60_000;
  const first = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: [bigRow('row-a', clock, event)], listSeq: 1 },
    null,
    { now: clock },
  );
  // The row really is the size: ~20 KB, the whole point of the patch.
  assert.ok(JSON.stringify(bigRow('row-a', clock, event)).length > 19_000);

  // ...and one timestamp moves, exactly as observed (a genuine new output line, so it is kept).
  const moved = clock - event + 900;
  const next = bigRow('row-a', clock, event, { lastAgentOutputAt: moved });
  const built = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: [next], listSeq: 2 },
    { listSeq: 1, rowHashes: first.rowHashes, full: first.full },
    { now: clock },
  );
  const delta = JSON.parse(built.delta);
  assert.equal(delta.upsert.length, 0, 'nothing travels whole');
  assert.equal(delta.patch.length, 1, 'exactly one patch');
  assert.deepEqual(delta.patch[0], {
    id: 'row-a',
    set: [[['lastAgentOutputAt'], moved]],
    unset: [],
  }, 'the patch names exactly the one path that moved');
  // The whole delta is under a kilobyte — against the ~20 KB row it describes.
  assert.ok(built.delta.length < 1024, `delta is ${built.delta.length} B, not < 1 KB`);
  // ...and it still reconstructs the row the server built, stamps and ages included.
  const applied = client.applyDelta(client.createState(JSON.parse(first.full)), delta);
  assert.deepEqual(applied.rows, [next]);
  // Linear in the number of changed paths, not in the row: 100 rows of this size stay tiny too.
  const many = Array.from({ length: 100 }, (_, i) => bigRow(`row-${i}`, 1_700_000_000_000, event));
  const manyFirst = buildListPayloads({ type: 'sessions', restoring: false, sessions: many, listSeq: 1 }, null, { now: clock });
  const manyNext = many.map((row, i) => (i === 3 ? { ...row, lastAgentOutputAt: row.lastAgentOutputAt + 1 } : row));
  const manyBuilt = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: manyNext, listSeq: 2 },
    { listSeq: 1, rowHashes: manyFirst.rowHashes, full: manyFirst.full },
    { now: clock },
  );
  assert.ok(manyBuilt.delta.length < 2_000, `a 100-row delta is ${manyBuilt.delta.length} B`);
  assert.ok(manyBuilt.delta.length * 40 < manyFirst.full.length, 'the delta is a small fraction of the full list');
  assert.deepEqual(client.applyDelta(client.createState(JSON.parse(manyFirst.full)), JSON.parse(manyBuilt.delta)).rows, manyNext);
});

test('`null` and arrays are set whole, and a removed key is unset at its SHALLOWEST absent path', () => {
  const prev = {
    id: 'a', keep: 1,
    nul: { x: 1 },
    arr: [1, 2, 3],
    gone: { deep: { er: 1 } },
    typed: { kind: 'idle' },
  };
  const next = { id: 'a', keep: 1, nul: null, arr: [1, 2, 3, 4], typed: 'idle' };
  const diff = client.diffRowPaths(prev, next);
  assert.deepEqual(diff.set, [
    [['nul'], null],
    [['arr'], [1, 2, 3, 4]],
    [['typed'], 'idle'],
  ], 'a null, a whole array and an object→primitive swap are all leaves, set whole');
  assert.deepEqual(diff.unset, [['gone']], 'the shallowest absent path, never `gone.deep.er`');
  // Applying it to a copy gives exactly the next row, and never aliases the patch's own values.
  const patched = client.applyRowPatch(prev, diff);
  assert.deepEqual(patched, next);
  assert.notEqual(patched.arr, diff.set[1][1]);
  assert.deepEqual(prev, { id: 'a', keep: 1, nul: { x: 1 }, arr: [1, 2, 3], gone: { deep: { er: 1 } }, typed: { kind: 'idle' } }, 'the source row is never rewritten');
});

test('through the wire, a removed key is an `unset` and a whole array a `set`', () => {
  const prev = { id: 'a', keep: 1, arr: [1, 2, 3], gone: { deep: 1 }, ctx: { used: 0.5 } };
  const next = { id: 'a', keep: 1, arr: [9], ctx: null };
  const first = buildListPayloads({ type: 'sessions', restoring: false, sessions: [prev], listSeq: 1 }, null, { now: 1 });
  const built = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: [next], listSeq: 2 },
    { listSeq: 1, rowHashes: first.rowHashes, full: first.full },
    { now: 2 },
  );
  const delta = JSON.parse(built.delta);
  assert.deepEqual(delta.patch, [{ id: 'a', set: [[['arr'], [9]], [['ctx'], null]], unset: [['gone']] }]);
  assert.deepEqual(client.applyDelta(client.createState(JSON.parse(first.full)), delta).rows, [next]);
});

test('a patch for an unknown id is a gap — one `list` per burst, for the page AND the hub link', () => {
  const full = { type: 'sessions', restoring: false, listSeq: 1, sessions: [{ id: 'a' }, { id: 'b' }] };
  const patchFrame = (i) => ({
    type: 'sessions-delta', restoring: false, listSeq: 2 + i, baseSeq: 1 + i, asOf: 1_000,
    patch: [{ id: 'nope', set: [[['title'], 'x']], unset: [] }], upsert: [], remove: [], order: ['a', 'b'],
  });

  // The page's resolver.
  const asked = [];
  assert.equal(client.resolveMessage(full, (m) => asked.push(m)), full);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(client.resolveMessage(patchFrame(i), (m) => asked.push(m)), null, `page patch frame ${i} of the burst is dropped`);
  }
  assert.deepEqual(asked, [{ type: 'list' }], 'the whole burst behind one unknown-id patch costs one `list`');
  // A solicited full list re-seeds, so the unpatched rows are still there and the next delta applies.
  const solicited = { type: 'sessions', restoring: false, listSeq: 9, sessions: [{ id: 'a' }, { id: 'b' }] };
  assert.equal(client.resolveMessage(solicited, (m) => asked.push(m)), solicited);
  const good = {
    type: 'sessions-delta', restoring: false, listSeq: 10, baseSeq: 9, asOf: 5_000,
    patch: [{ id: 'a', set: [[['title'], 'A']], unset: [] }], upsert: [], remove: [], order: ['a', 'b'],
  };
  assert.deepEqual(client.resolveMessage(good, (m) => asked.push(m)).sessions, [{ id: 'a', title: 'A' }, { id: 'b' }]);

  // The hub's link resolver runs the same rule (the same function object, asserted above).
  const hubAsked = [];
  const link = {};
  assert.equal(resolveLinkFrame(link, full, (m) => hubAsked.push(m)), full);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(resolveLinkFrame(link, patchFrame(i), (m) => hubAsked.push(m)), null, `hub patch frame ${i} of the burst is dropped`);
  }
  assert.deepEqual(hubAsked, [{ type: 'list' }], 'the hub asks the box for one `list` for the whole burst');
  assert.equal(link._sessionListDelta.resyncPending, true, 'and records the resync as in flight');
});

test('a delta without `patch` applies exactly as today, and an unpatched delta is byte-identical', () => {
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const changed = [{ id: 'a', title: 'A2' }, { id: 'c', title: 'C' }];
  const first = buildListPayloads({ type: 'sessions', restoring: false, sessions: rows, listSeq: 1 }, null, { now: 1_000 });

  // A base in the older shape (no `full`): every changed row travels whole, exactly as before.
  const legacyBase = { listSeq: 1, rowHashes: first.rowHashes };
  const legacy = buildListPayloads({ type: 'sessions', restoring: false, sessions: changed, listSeq: 2 }, legacyBase, { now: 2_000 });
  assert.equal(JSON.parse(legacy.delta).patch, undefined, 'no previous rows to diff against, so no patch');
  assert.deepEqual(JSON.parse(legacy.delta).upsert, changed, 'every changed row is a complete upsert');
  assert.deepEqual(client.applyDelta(client.createState(JSON.parse(first.full)), JSON.parse(legacy.delta)).rows, changed);

  // A base whose `full` does not parse falls back to the same whole-row delta.
  const corrupt = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: changed, listSeq: 2 },
    { ...legacyBase, full: '{"type":"sessions","sessions":[' },
    { now: 2_000 },
  );
  assert.equal(corrupt.delta, legacy.delta, 'an unreadable base payload degrades to the delta');

  // A frame that patched nothing is byte-identical to the earlier delta (no `patch` key at all).
  const same = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: rows, listSeq: 2 },
    { listSeq: 1, rowHashes: first.rowHashes, full: first.full },
    { now: 2_000 },
  );
  assert.equal(same.delta,
    '{"type":"sessions-delta","restoring":false,"listSeq":2,"baseSeq":1,"asOf":2000,"upsert":[],"remove":[],"order":["a","b"]}');
  // A delta an older server wrote carries no `patch` and no `asOf`: it applies as it always did.
  const older = { type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, upsert: [{ id: 'b', title: 'B2' }], remove: ['a'], order: ['b'] };
  const applied = client.applyDelta(client.createState(JSON.parse(first.full)), older);
  assert.deepEqual(applied.rows, [{ id: 'b', title: 'B2' }]);
  assert.equal(applied.state.byId.get('b'), older.upsert[0]);
});

// ---------------------------------------------------------------------------------------------
// The as-of projection
// ---------------------------------------------------------------------------------------------

// The exact row shape observed: build-time stamps equal to `liveStatusAt`, and ages that are
// `liveStatusAt − eventTime`.
function projectedRow(id, now, eventTime, facts = {}) {
  return {
    id,
    title: `Session ${id}`,
    liveStatusAt: now,
    phaseAt: now,
    verdictAt: now,
    runtimeWork: { updatedAt: now, running: 0 },
    runtime_work: { updatedAt: now, running: 0 },
    evidenceAges: { agentEvidence: now - eventTime, agentOutput: now - eventTime - 7, cpu: null },
    ...facts,
  };
}

test('the projection contract — stamps and ages are rewritten relative to the row clock', () => {
  assert.deepEqual(STAMP_PATHS, ['liveStatusAt', 'phaseAt', 'verdictAt', 'runtimeWork.updatedAt', 'runtime_work.updatedAt']);
  assert.deepEqual(AGE_PATHS, ['evidenceAges']);
  assert.equal(canonicalRowForHash, client.canonicalRowForHash, 'one implementation, re-exported');
  assert.equal(reprojectRow, client.reprojectRow);

  const row = projectedRow('a', 10_000, 1_000, { idleMin: 3 });
  const canonical = canonicalRowForHash(row);
  assert.deepEqual(canonical, {
    id: 'a',
    title: 'Session a',
    liveStatusAt: '@rowAt',
    phaseAt: '@rowAt',
    verdictAt: '@rowAt',
    runtimeWork: { updatedAt: '@rowAt', running: 0 },
    runtime_work: { updatedAt: '@rowAt', running: 0 },
    // Each age becomes its ANCHOR: the event's own time, which the build clock cannot move.
    evidenceAges: { agentEvidence: { '@anchor': 1_000 }, agentOutput: { '@anchor': 1_007 }, cpu: null },
    idleMin: 3,
  });
  // The projection is a copy: the caller's row is never rewritten.
  assert.equal(row.liveStatusAt, 10_000);
  assert.equal(row.evidenceAges.agentEvidence, 9_000);
  assert.notEqual(canonical, row);
  assert.notEqual(canonical.runtimeWork, row.runtimeWork);

  // A stamp that is NOT the row's build clock is a real event time and stays hashed verbatim.
  const older = canonicalRowForHash({ ...projectedRow('a', 10_000, 1_000), phaseAt: 9_000 });
  assert.equal(older.phaseAt, 9_000, 'a stamp that is not the build clock is not hidden');
  // A moved anchor changes the canonical form even though the age is still "now − event".
  const moved = canonicalRowForHash({ ...projectedRow('a', 10_000, 1_000), evidenceAges: { agentEvidence: 9_500 } });
  assert.deepEqual(moved.evidenceAges.agentEvidence, { '@anchor': 500 });
  // A row with no finite clock has nothing to project against: returned unchanged.
  const timeless = { id: 'x', phaseAt: 5 };
  assert.equal(canonicalRowForHash(timeless), timeless);
  assert.equal(canonicalRowForHash(null), null);
});

test('a row whose only change is the clock is NOT upserted', () => {
  const first = projectedRow('a', 10_000, 1_000);
  const built1 = buildListPayloads({ type: 'sessions', restoring: false, sessions: [first], listSeq: 1 }, null, { now: 10_000 });
  // The same facts, rebuilt 4 s later: every stamp and every age moved.
  const rebuilt = projectedRow('a', 14_000, 1_000);
  const built2 = buildListPayloads(
    { type: 'sessions', restoring: false, sessions: [rebuilt], listSeq: 2 },
    { listSeq: 1, rowHashes: built1.rowHashes },
    { now: 14_000 },
  );
  assert.deepEqual(JSON.parse(built2.delta), {
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 14_000, upsert: [], remove: [], order: ['a'],
  }, 'the clock moved and nothing travelled');
  assert.notEqual(JSON.stringify(rebuilt), JSON.stringify(first), 'the raw rows really did differ');

  // ...and the client's held row catches up to the server's rebuilt row exactly.
  const applied = client.applyDelta(client.createState(JSON.parse(built1.full)), JSON.parse(built2.delta));
  assert.deepEqual(applied.rows, [rebuilt], 're-projection is exact, not approximate');
});

test('a real event-time change (a moved stamp or a moved age anchor) IS upserted', () => {
  const base = projectedRow('a', 10_000, 1_000);
  const built1 = buildListPayloads({ type: 'sessions', restoring: false, sessions: [base], listSeq: 1 }, null, { now: 10_000 });
  const cursor = { listSeq: 1, rowHashes: built1.rowHashes };
  const upsertIds = (row) => {
    const built = buildListPayloads({ type: 'sessions', restoring: false, sessions: [row], listSeq: 2 }, cursor, { now: 14_000 });
    return JSON.parse(built.delta).upsert.map(entry => entry.id);
  };

  // A stamp that is not the row's build clock: the verdict moved 4 s ago, not now.
  assert.deepEqual(upsertIds({ ...projectedRow('a', 14_000, 1_000), phaseAt: 10_000 }), ['a'], 'a moved phase stamp travels');
  // The same for a nested runtime-work stamp.
  assert.deepEqual(upsertIds({ ...projectedRow('a', 14_000, 1_000), runtimeWork: { updatedAt: 12_000, running: 0 } }), ['a']);
  // A moved event time: the age is still "now − event", but the anchor itself moved.
  assert.deepEqual(upsertIds({ ...projectedRow('a', 14_000, 1_000), evidenceAges: { agentEvidence: 13_500, agentOutput: 13_493, cpu: null } }), ['a'],
    'an age whose anchor moved travels');
  // A non-clock fact.
  assert.deepEqual(upsertIds(projectedRow('a', 14_000, 1_000, { title: 'renamed' })), ['a']);
  // And the unchanged rebuild does not.
  assert.deepEqual(upsertIds(projectedRow('a', 14_000, 1_000)), []);
});

test('applyDelta re-projects only the rows it did not receive, and only when `asOf` is finite', () => {
  const one = projectedRow('a', 10_000, 1_000);
  const two = projectedRow('b', 10_000, 2_000);
  const full = { type: 'sessions', restoring: false, listSeq: 1, sessions: [one, two] };

  const delta = {
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 13_000,
    upsert: [{ ...one, title: 'renamed', liveStatusAt: 13_000, phaseAt: 13_000, verdictAt: 13_000, runtimeWork: { updatedAt: 13_000, running: 0 }, runtime_work: { updatedAt: 13_000, running: 0 }, evidenceAges: { agentEvidence: 12_000, agentOutput: 11_993, cpu: null } }],
    remove: [], order: ['a', 'b'],
  };
  const applied = client.applyDelta(client.createState(full), delta);
  assert.equal(applied.rows[0], delta.upsert[0], 'an upserted row is the row the server built — never re-projected');
  assert.deepEqual(applied.rows[1], projectedRow('b', 13_000, 2_000), 'a row the client still holds is moved onto `asOf`');
  // The cursor keeps the rows as received, so the next frame re-projects from the wire, not from a
  // projection of a projection.
  assert.equal(applied.state.byId.get('b').liveStatusAt, 10_000);
  assert.notEqual(applied.state.byId.get('b'), applied.rows[1]);

  // An older server's delta carries no `asOf`: the rows reach the consumer exactly as before this change.
  const legacy = client.applyDelta(client.createState(full), { ...delta, asOf: undefined });
  assert.equal(legacy.rows[1], legacy.state.byId.get('b'), 'no asOf, no re-projection');
  assert.equal(legacy.rows[1].liveStatusAt, 10_000);
});

test('canonicalRowForHash and reprojectRow are inverses across a clock move', () => {
  const event = 500_000;
  for (const now of [1_000_000, 1_000_001, 1_003_500, 1_700_000_000_000]) {
    for (const asOf of [now, now + 1, now + 4_999]) {
      const held = projectedRow('a', now, event);
      const server = projectedRow('a', asOf, event);
      assert.deepEqual(reprojectRow(held, asOf), server, `held@${now} -> asOf@${asOf} must equal the rebuilt row`);
      assert.deepEqual(canonicalRowForHash(reprojectRow(held, asOf)), canonicalRowForHash(server),
        'and hashes identically to it, which is what keeps it out of `upsert`');
    }
  }
});

test('the op stays usable on a bare envelope — no base and no listSeq is the payload', () => {
  const envelope = { type: 'sessions', restoring: true, sessions: [{ id: 'a', title: 'é' }] };
  const result = buildListPayloads(envelope, null);
  assert.equal(result.delta, null);
  assert.equal(result.full, JSON.stringify(envelope), 'no `listSeq` key is invented by the worker op');
  assert.equal(result.full, serializeSessionListEnvelope(envelope));
  assert.deepEqual(result.rowHashes, [['a', result.rowHashes[0][1]]]);
});

test('rows with non-string ids round-trip through `rowIdKey` on both sides', () => {
  const envelope = {
    type: 'sessions', restoring: false, listSeq: 2,
    sessions: [{ id: 1, title: 'numeric' }, { id: true, title: 'boolean' }, { id: null, title: 'null' }],
  };
  const baseFrame = buildListPayloads({ ...envelope, listSeq: 1 }, null);
  const result = buildListPayloads(envelope, { listSeq: 1, rowHashes: baseFrame.rowHashes });
  const delta = JSON.parse(result.delta);
  assert.deepEqual(delta.order, ['1', 'true', 'null'], 'an id is canonicalised through JSON, like the client key');
  assert.deepEqual(delta.upsert, [], 'nothing changed, so nothing is re-sent');
  assert.deepEqual(delta.remove, []);
  // The client holds the frame at baseSeq 1 (its own cursor), which is what the delta names.
  const applied = client.applyDelta(client.createState(JSON.parse(baseFrame.full)), delta);
  assert.deepEqual(applied.rows, envelope.sessions);
});

test('the client core rejects a base it does not hold (gap) instead of showing a partial list', () => {
  const full = { type: 'sessions', restoring: false, listSeq: 4, sessions: [{ id: 'a' }, { id: 'b' }] };
  const delta = { type: 'sessions-delta', restoring: false, listSeq: 5, baseSeq: 4, upsert: [{ id: 'c' }], remove: ['a'], order: ['b', 'c'] };
  const state = client.createState(full);
  assert.equal(client.applyDelta(state, delta).rows.length, 2);

  assert.equal(client.applyDelta(null, delta), null, 'no cursor at all');
  assert.equal(client.applyDelta({ listSeq: 3, byId: new Map() }, delta), null, 'a stale cursor');
  assert.equal(client.applyDelta(client.createState(full), { ...delta, baseSeq: 4.5 }), null, 'a mismatched baseSeq');
  assert.equal(client.applyDelta(client.createState(full), { ...delta, baseSeq: undefined }), null, 'a baseSeq-less frame');
  // An `order` entry this client never received cannot be papered over with a hole.
  assert.equal(client.applyDelta(client.createState(full), { ...delta, order: ['b', 'c', 'zz'] }), null, 'an unknown id in `order`');
});

test('resolveMessage reseeds on a full frame, converts a delta, and asks for `list` on a gap', () => {
  const asked = [];
  const send = (msg) => asked.push(msg);
  const full1 = { type: 'sessions', restoring: false, listSeq: 10, sessions: [{ id: 'a' }, { id: 'b' }] };
  assert.equal(client.resolveMessage(full1, send), full1, 'a full frame passes through unchanged');
  assert.deepEqual(asked, []);

  const delta = { type: 'sessions-delta', restoring: false, listSeq: 11, baseSeq: 10, upsert: [{ id: 'b', title: 'B' }], remove: ['a'], order: ['b'] };
  // The synthesized frame is the delta's own object with `type` retyped and the reconstructed rows
  // attached: the delta's bookkeeping keys ride along, and every existing consumer reads only
  // `type`/`restoring`/`sessions` from a `sessions` frame.
  assert.deepEqual(client.resolveMessage(delta, send), {
    type: 'sessions', restoring: false, listSeq: 11, baseSeq: 10,
    upsert: [{ id: 'b', title: 'B' }], remove: ['a'], order: ['b'], sessions: [{ id: 'b', title: 'B' }],
  }, 'a delta reaches every existing consumer as a full `sessions` frame');
  assert.deepEqual(asked, []);

  // A gap: the stale frame is dropped and the page asks for a complete list.
  assert.equal(client.resolveMessage({ ...delta, listSeq: 12, baseSeq: 10 }, send), null);
  assert.deepEqual(asked, [{ type: 'list' }], 'exactly one resync request');

  // ... and, while that resync is in flight, the very next delta is still a gap — it is dropped
  // rather than applied against a base the page no longer holds, and it does NOT ask again.
  assert.equal(client.resolveMessage({ ...delta, listSeq: 13, baseSeq: 12 }, send), null);
  assert.deepEqual(asked, [{ type: 'list' }], 'a delta behind an in-flight resync never re-asks');

  // The solicited full list clears the flag and re-seeds the cursor...
  assert.equal(client.resolveMessage(full1, send), full1);
  assert.deepEqual(asked, [{ type: 'list' }], 'the full list itself asks for nothing');
  // ...so the NEXT gap is a fresh one and asks exactly once more.
  assert.equal(client.resolveMessage({ ...delta, listSeq: 21, baseSeq: 99 }, send), null);
  assert.deepEqual(asked, [{ type: 'list' }, { type: 'list' }], 'a full list re-arms the resync');

  assert.equal(client.resolveMessage(null, send), null, 'a non-object frame is ignored');
  client.resolveMessage(full1, send);
  assert.equal(client.resolveMessage({ type: 'sessions-delta' }, send), null, 'a delta with no baseSeq is a gap');
});

// One gap = one `list`, no matter how many deltas are queued behind it. The
// page cursor and the hub link both run this rule, so it is pinned once here (the shared function
// object is asserted in tests/session-list-delta-fanout.test.js).
test('a burst of 5 mismatched deltas sends exactly one `list`, and a full list re-arms it', () => {
  const asked = [];
  const send = (msg) => asked.push(msg);
  const full = { type: 'sessions', restoring: false, listSeq: 1, sessions: [{ id: 'a' }, { id: 'b' }] };
  assert.equal(client.resolveMessage(full, send), full, 'a full frame re-seeds');
  assert.deepEqual(asked, [], 're-seeding is never a resync');

  const burstDelta = (i) => ({
    type: 'sessions-delta', restoring: false, listSeq: 2 + i, baseSeq: 90 + i, upsert: [], remove: [], order: [],
  });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(client.resolveMessage(burstDelta(i), send), null, `delta ${i} of the burst is dropped`);
  }
  assert.deepEqual(asked, [{ type: 'list' }], 'the whole burst behind one gap costs exactly one `list`');

  // The solicited full list lands: it clears `resyncPending` and re-seeds the cursor...
  const solicited = { type: 'sessions', restoring: false, listSeq: 7, sessions: [{ id: 'a' }] };
  assert.equal(client.resolveMessage(solicited, send), solicited);
  // ...and the cursor it installed is a real one: a delta on it applies.
  const onCursor = { type: 'sessions-delta', restoring: false, listSeq: 8, baseSeq: 7, upsert: [{ id: 'c' }], remove: [], order: ['a', 'c'] };
  assert.deepEqual(client.resolveMessage(onCursor, send).sessions, [{ id: 'a' }, { id: 'c' }]);
  assert.deepEqual(asked, [{ type: 'list' }], 'an appliable delta asks for nothing');

  // A later gap is a NEW gap: exactly one more `list`.
  assert.equal(client.resolveMessage(burstDelta(9), send), null);
  assert.deepEqual(asked, [{ type: 'list' }, { type: 'list' }], 'a full list clears the flag, so the next gap asks again');
});

// The hub's half of the same rule: `resolveLinkFrame` keeps its cursor on the link and runs the very
// same pure core function (asserted by identity below), so a burst behind one gap costs the hub one
// upstream `list` too — this is the link half of the same rule.
test('the hub link resolver coalesces the burst through the shared core (no second rule)', () => {
  const asked = [];
  const send = (msg) => asked.push(msg);
  assert.equal(resolveFrame, client.resolveFrame, 'the hub publishes the page\'s own resolver');
  const link = {};
  const one = { id: 's1', title: 'One' };
  const frame = { type: 'sessions', restoring: false, sessions: [one], listSeq: 1 };
  assert.equal(resolveLinkFrame(link, frame, send), frame, 'a full frame is recorded and returned unchanged (identity)');
  assert.deepEqual(link._sessionListDelta.listSeq, 1, 'the link keeps its cursor between frames');
  assert.deepEqual(asked, []);

  const gapDelta = (i) => ({
    type: 'sessions-delta', restoring: false, listSeq: 2 + i, baseSeq: 50 + i, upsert: [], remove: [], order: [],
  });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(resolveLinkFrame(link, gapDelta(i), send), null, `hub delta ${i} of the burst is dropped`);
  }
  assert.deepEqual(asked, [{ type: 'list' }], 'the hub asks the box for one `list` for the whole burst');
  assert.equal(link._sessionListDelta.resyncPending, true, 'and records the resync as in flight');

  // The solicited reply clears the flag and re-seeds...
  const two = { id: 's2', title: 'Two' };
  assert.deepEqual(resolveLinkFrame(link, { type: 'sessions', restoring: false, sessions: [one, two], listSeq: 9 }, send).sessions, [one, two]);
  assert.equal(link._sessionListDelta.resyncPending, false);
  assert.deepEqual(asked, [{ type: 'list' }]);
  // ...so a delta on the new cursor reaches the catalog as FULL rows...
  const applied = resolveLinkFrame(link, { type: 'sessions-delta', restoring: false, listSeq: 10, baseSeq: 9, upsert: [two], remove: [], order: ['s2', 's1'] }, send);
  assert.equal(applied.type, 'sessions');
  assert.deepEqual(applied.sessions, [two, one]);
  assert.deepEqual(asked, [{ type: 'list' }]);
  // ...and a later gap asks exactly once more, not once per delta of the next burst.
  for (let i = 0; i < 3; i += 1) assert.equal(resolveLinkFrame(link, gapDelta(20 + i), send), null);
  assert.deepEqual(asked, [{ type: 'list' }, { type: 'list' }], 'a full frame re-arms the hub resync');

  assert.equal(resolveLinkFrame(null, { type: 'sessions' }, send), null, 'a frame with no link is ignored');
  assert.equal(resolveLinkFrame({}, null, send), null, 'a missing frame is ignored');
});

test('the result frame is bounds-checked, so a truncated or malformed buffer can never be decoded', () => {
  const good = encodeResult({ full: '{"a":1}', delta: '{"b":2}', rowHashes: [['a', 'h']] });
  assert.deepEqual(decodeResult(good), { full: '{"a":1}', delta: '{"b":2}', rowHashes: [['a', 'h']] });

  assert.throws(() => decodeResult('not a buffer'), { code: 'CTM_BROADCAST_INVALID_RESULT' });
  assert.throws(() => decodeResult(Buffer.alloc(7)), { code: 'CTM_BROADCAST_INVALID_RESULT' });
  assert.throws(() => decodeResult(good.subarray(0, good.length - 4)), { code: 'CTM_BROADCAST_INVALID_RESULT' },
    'a tail-truncated frame must not decode a short payload');

  const hostile = Buffer.concat([Buffer.alloc(8), Buffer.from('[1,2]')]);
  hostile.writeUInt32BE(0xfffffff0, 0);
  assert.throws(() => decodeResult(hostile), { code: 'CTM_BROADCAST_INVALID_RESULT' });

  const badTail = Buffer.concat([
    (() => { const head = Buffer.alloc(8); head.writeUInt32BE(2, 0); return head; })(),
    Buffer.from('{}'), Buffer.from('"not-an-array"'),
  ]);
  assert.throws(() => decodeResult(badTail), { code: 'CTM_BROADCAST_INVALID_RESULT' });

  const empty = decodeResult(encodeResult({ full: '', delta: null, rowHashes: [] }));
  assert.deepEqual(empty, { full: '', delta: null, rowHashes: [] }, 'a null delta is an empty delta section, never the string "null"');
});

// =============================================================================================
// The peer
// catalog EPOCH adapter around the shared core. The provider stamps `catalogOwnerInstanceId` +
// `catalogEpoch` on every peer frame; the adapter decides which frames the core may see, and never
// forks the reconstruction rules (the browser path is untouched).
// =============================================================================================
const PEER = 'box-1';
const peerLink = () => ({ machineInstanceId: PEER });
const stamp = (frame) => Object.assign({ restoring: false }, frame);
const backfill = (link, frames) => frames.map((frame) => resolveLinkFrame(link, frame, () => {}));

test('an untagged (legacy) frame keeps today\'s behaviour on a link that never saw an epoch', () => {
  const link = peerLink();
  assert.deepEqual(backfill(link, [stamp({ type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1 })])[0],
    stamp({ type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1 }), 'a legacy full frame passes through');
  const delta = { type: 'sessions-delta', listSeq: 2, baseSeq: 1, upsert: [{ id: 'a', v: 2 }], remove: [], order: ['a'] };
  assert.deepEqual(resolveLinkFrame(link, delta, () => {}).sessions, [{ id: 'a', v: 2 }],
    'a legacy delta still reconstructs through the core');
});

test('a valid new-epoch FULL resets the core baseline and is accepted; same-epoch deltas then use the existing core', () => {
  const link = peerLink();
  const first = resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 1 }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  assert.deepEqual(first.sessions, [{ id: 'a', v: 1 }]);
  assert.equal(link._peerCatalogEpoch, 'e1');
  assert.equal(link._peerCatalogTagged, true);

  const second = resolveLinkFrame(link, { type: 'sessions-delta', listSeq: 2, baseSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1',
    upsert: [{ id: 'a', v: 2 }], remove: [], order: ['a'] }, () => {});
  assert.deepEqual(second.sessions, [{ id: 'a', v: 2 }], 'the existing core applied the same-epoch delta');

  // A FULL frame of a genuinely NEW epoch is the provider restarting its stream: it reseeds.
  const restarted = resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'z' }], listSeq: 9, catalogOwnerInstanceId: PEER, catalogEpoch: 'e2' }), () => {});
  assert.deepEqual(restarted.sessions, [{ id: 'z' }]);
  assert.equal(link._peerCatalogEpoch, 'e2');
  assert.deepEqual(link._peerCatalogEpochHistory, ['e1'], 'the previous epoch is remembered (bounded)');
});

test('a stale OLD-epoch delta is silently ignored — it never costs a `list` per tick', () => {
  const link = peerLink();
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 1 }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 2 }], listSeq: 2, catalogOwnerInstanceId: PEER, catalogEpoch: 'e2' }), () => {});
  const lists = [];
  for (let i = 0; i < 5; i += 1) {
    assert.equal(resolveLinkFrame(link, { type: 'sessions-delta', listSeq: 3 + i, baseSeq: 2 + i, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1',
      upsert: [], remove: [], order: ['a'] }, (msg) => lists.push(msg)), null, `stale delta ${i} reached no consumer`);
  }
  assert.deepEqual(lists, [], 'and asked for nothing');
  assert.equal(link._sessionListDelta.listSeq, 2, 'the cursor stayed where the live epoch left it');
});

test('an UNEXPECTED-epoch delta asks for exactly one `list` for its whole burst', () => {
  const link = peerLink();
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 1 }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  const lists = [];
  for (let i = 0; i < 4; i += 1) {
    resolveLinkFrame(link, { type: 'sessions-delta', listSeq: 5 + i, baseSeq: 4 + i, catalogOwnerInstanceId: PEER, catalogEpoch: 'e9',
      upsert: [], remove: [], order: ['a'] }, (msg) => lists.push(msg));
  }
  assert.deepEqual(lists, [{ type: 'list' }], 'one bounded resync for the burst');
  // The provider answers with a full frame of that epoch: the pending resync clears and deltas resume.
  const full = resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 3 }], listSeq: 20, catalogOwnerInstanceId: PEER, catalogEpoch: 'e9' }), () => {});
  assert.deepEqual(full.sessions, [{ id: 'a', v: 3 }]);
  assert.equal(link._sessionListDelta.resyncPending, false);
  const resumed = resolveLinkFrame(link, { type: 'sessions-delta', listSeq: 21, baseSeq: 20, catalogOwnerInstanceId: PEER, catalogEpoch: 'e9',
    upsert: [{ id: 'a', v: 4 }], remove: [], order: ['a'] }, () => {});
  assert.deepEqual(resumed.sessions, [{ id: 'a', v: 4 }]);
});

test('partial, malformed and FOREIGN-OWNER identity fields drop the frame and never apply', () => {
  const frames = [
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER },                 // partial
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogEpoch: 'e1' },                           // partial
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: '' },// empty epoch
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'E1!' },// bad token
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'x'.repeat(33) }, // over-long
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: '', catalogEpoch: 'e1' },
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: 'other-box', catalogEpoch: 'e1' }, // FOREIGN
  ];
  for (const frame of frames) {
    const link = peerLink();
    assert.equal(resolveLinkFrame(link, frame, () => { throw new Error('a dropped frame must not ask for a list'); }), null,
      `dropped: ${JSON.stringify(frame).slice(0, 90)}`);
    assert.equal(link._sessionListDelta, undefined, 'and it never touched the core cursor');
  }
  // A link with no known owner id cannot validate identity ⇒ it must not accept an owned frame.
  const unknownOwner = {};
  assert.equal(resolveLinkFrame(unknownOwner, { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }, () => {}), null);
  assert.equal(unknownOwner._sessionListDelta, undefined);
});

test('an epoch-tagged link never downgrades to untagged; a NEW link generation may still be legacy', () => {
  const link = peerLink();
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  assert.equal(resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'b' }], listSeq: 2 }), () => {}), null,
    'an untagged frame on a tagged link is dropped');
  const fresh = peerLink();
  assert.deepEqual(backfill(fresh, [stamp({ type: 'sessions', sessions: [{ id: 'b' }], listSeq: 1 })])[0].sessions, [{ id: 'b' }],
    'a new link generation can still start legacy');
});

test('PRESENCE is hasOwnProperty — an explicit null/undefined on either side is malformed, never legacy', () => {
  const frames = [
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: null, catalogEpoch: 'e1' },
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: null },
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: undefined, catalogEpoch: undefined },
    { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: null, catalogEpoch: null },
  ];
  for (const frame of frames) {
    const link = peerLink();
    assert.equal(resolveLinkFrame(link, frame, () => { throw new Error('a malformed frame must not ask for a list'); }), null,
      `dropped: ${JSON.stringify(frame).slice(0, 80)}`);
    assert.equal(link._sessionListDelta, undefined, 'and it is never read as a legacy pass-through');
    assert.equal(link._peerCatalogTagged, undefined);
  }
});

test('a padded or over-long raw owner id is REFUSED, never trimmed into a match', () => {
  for (const owner of [` ${PEER}`, `${PEER} `, ` ${PEER} `, `${PEER}\u00a01`, 'x'.repeat(161)]) {
    const link = peerLink();
    assert.equal(resolveLinkFrame(link,
      { type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: owner, catalogEpoch: 'e1' }, () => {}),
    null, `refused: ${JSON.stringify(owner)}`);
    assert.equal(link._sessionListDelta, undefined);
  }
  const link = peerLink();
  assert.equal(resolveLinkFrame(link,
    { type: 'sessions', sessions: [], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1 e2' }, () => {}), null,
  'the epoch is a bounded opaque token, not free text');
});

test('the adapter state resets on a NEW socket generation of the SAME link object', () => {
  const link = peerLink();
  link.socket = { generation: 1 };
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a' }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  assert.equal(link._peerCatalogTagged, true);
  assert.equal(resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'b' }], listSeq: 2 }), () => {}), null,
    'still no downgrade on the same socket');

  // Reconnect: the hub REUSES the link object and assigns a new socket (lib/remote-machine-link.js).
  link.socket = { generation: 2 };
  const legacy = resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'c' }], listSeq: 1 }), () => {});
  assert.deepEqual(legacy.sessions, [{ id: 'c' }], 'a new ws generation may be legacy again');
  assert.equal(link._peerCatalogTagged, false);
  assert.equal(link._peerCatalogEpoch, '');
  assert.deepEqual(link._peerCatalogEpochHistory, []);

  // …and a tagged frame on the new socket re-establishes the stream normally.
  const tagged = resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'd' }], listSeq: 5, catalogOwnerInstanceId: PEER, catalogEpoch: 'e7' }), () => {});
  assert.deepEqual(tagged.sessions, [{ id: 'd' }]);
  assert.equal(link._peerCatalogEpoch, 'e7');
  assert.equal(link._peerCatalogTagged, true);
});

test('a RETIRED-epoch FULL is refused BEFORE it can replace the baseline', () => {
  const link = peerLink();
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 1 }], listSeq: 1, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {});
  resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 2 }], listSeq: 2, catalogOwnerInstanceId: PEER, catalogEpoch: 'e2' }), () => {});
  assert.deepEqual(link._peerCatalogEpochHistory, ['e1'], 'e1 is retired');

  // The stale generation now sends a FULL. Applying it would roll the baseline back and let a source
  // that alternates epochs ping-pong the list forever — so it is refused like a retired-epoch delta.
  assert.equal(resolveLinkFrame(link, stamp({ type: 'sessions', sessions: [{ id: 'a', v: 9 }], listSeq: 3, catalogOwnerInstanceId: PEER, catalogEpoch: 'e1' }), () => {}),
    null, 'the retired nonce is never re-adopted');
  assert.equal(link._peerCatalogEpoch, 'e2');
  assert.deepEqual(link._peerCatalogEpochHistory, ['e1'], 'and history is untouched');
  assert.equal(link._sessionListDelta.listSeq, 2, 'the live baseline survived');
  const next = resolveLinkFrame(link, { type: 'sessions-delta', listSeq: 3, baseSeq: 2, catalogOwnerInstanceId: PEER, catalogEpoch: 'e2',
    upsert: [{ id: 'a', v: 3 }], remove: [], order: ['a'] }, () => {});
  assert.deepEqual(next.sessions, [{ id: 'a', v: 3 }], 'the live epoch still advances');
});

// ---------------------------------------------------------------------------------------------
// A patch's values belong to the FRAME's clock, never to the row's own build clock
// ---------------------------------------------------------------------------------------------
//
// The hub's stream-maintained rows diverged from a fresh `list`: the
// producer diffed CANONICAL forms but emitted the RAW next row's value. `runtimeWork.updatedAt`
// is a SECOND clock read (lib/runtime-work-registry.js:174), so it is sometimes exactly the row's own
// build clock — canonically `'@rowAt'` — and sometimes a few ms later. On the frames where it equals
// the build clock, a patch carried the BUILD clock's number, while the consumer had already
// re-projected the row it holds onto the FRAME's `asOf`: a row whose `liveStatusAt` is `asOf`
// ended up holding a number that is neither `'@rowAt'` nor an event time. `'@rowAt' == '@rowAt'` on
// every later frame, so nothing ever repaired it, and the hub's catalog drifted from a fresh `list`.
//
// The producer diffs against the next row RE-PROJECTED onto the frame's `asOf`. Canonical forms
// are invariant under re-projection, so the set of named paths is unchanged — only the values
// carried change, and they are now the values the consumer's row must end up holding.

const FRAME_CLOCK = 1_700_000_000_000;
const FRAME_EVENT = FRAME_CLOCK - 60_000;

// One frame's row, in the row builder's shape: `liveStatusAt`/`phaseAt`/`verdictAt` are the
// build clock; the runtime-work stamps default to it too (the second clock read in the same
// millisecond) and `evidenceAges` are "build clock − event time".
function frameRow(id, clock, opts = {}) {
  return {
    id,
    title: `Session ${id}`,
    liveStatusAt: clock,
    phaseAt: clock,
    verdictAt: clock,
    runtimeWork: { updatedAt: opts.updatedAt === undefined ? clock : opts.updatedAt, running: 0 },
    runtime_work: { updatedAt: opts.updatedAtLegacy === undefined ? clock : opts.updatedAtLegacy, running: 0 },
    evidenceAges: opts.evidenceAges || { agentEvidence: clock - FRAME_EVENT, agentOutput: clock - FRAME_EVENT - 7, cpu: null },
  };
}

// One row serialized across N frames, driven through BOTH consumer entry points — the page's
// `resolveFrame` cursor and a hub-link-style state seeded with `createState` + `applyDelta` (the same
// core function object, `lib/session-list-delta.js` re-exports it) — with `asOf` ≠ the row's build
// clock on every frame (the real shape: the frame's clock is read after the rows were built).
// After every applied frame both consumers' rows must canonically equal the row the server built.
function walkFrames(rows, asOfs, where, expectPatch = []) {
  assert.equal(rows.length, asOfs.length, `${where}: one clock per frame`);
  let base = null;
  let pageCursor = null;
  let hubState = null;
  const asked = [];
  const setPaths = [];
  const unsetPaths = [];
  for (let i = 0; i < rows.length; i += 1) {
    const listSeq = i + 1;
    const built = buildListPayloads({ type: 'sessions', restoring: false, sessions: [rows[i]], listSeq }, base, { now: asOfs[i] });
    assert.notEqual(asOfs[i], rows[i].liveStatusAt, `${where} frame ${listSeq}: the premise — asOf is not the row's build clock`);
    const wire = JSON.parse(built.delta === null ? built.full : built.delta);
    assert.equal(wire.asOf === undefined ? asOfs[i] : wire.asOf, asOfs[i], `${where} frame ${listSeq}: the frame names its own clock`);
    if (i > 0) {
      // Non-vacuity: the row exists at `baseSeq`, so it is never re-sent whole, and a frame whose
      // facts moved really does travel as named paths (a clock-only frame patches nothing).
      assert.deepEqual(wire.upsert, [], `${where} frame ${listSeq}: a row that existed at baseSeq is never re-sent whole`);
      const wanted = expectPatch[i] !== false;
      assert.equal(Boolean(wire.patch && wire.patch.length), wanted,
        `${where} frame ${listSeq}: ${wanted ? 'the changed row travels as a patch' : 'a clock-only frame patches nothing'}`);
      for (const entry of wire.patch || []) {
        assert.deepEqual(Object.keys(entry), ['id', 'set', 'unset'], `${where} frame ${listSeq}: patch entry shape`);
        for (const [path] of entry.set) setPaths.push(path.join('.'));
        for (const path of entry.unset) unsetPaths.push(path.join('.'));
      }
    }
    const page = client.resolveFrame(pageCursor, wire, (m) => asked.push(m));
    assert.ok(page.message, `${where} frame ${listSeq}: a contiguous frame is never dropped`);
    pageCursor = page.state;
    const hub = i === 0 ? { rows: wire.sessions, state: client.createState(wire) } : client.applyDelta(hubState, wire);
    assert.ok(hub, `${where} frame ${listSeq}: the delta applies on top of the base it names`);
    hubState = hub.state;
    assert.deepEqual(canonicalRowForHash(page.message.sessions[0]), canonicalRowForHash(rows[i]),
      `${where} frame ${listSeq}: the page's row must canonically equal the row the server built`);
    assert.deepEqual(canonicalRowForHash(hub.rows[0]), canonicalRowForHash(rows[i]),
      `${where} frame ${listSeq}: the hub link's row must canonically equal the row the server built`);
    base = { listSeq, rowHashes: built.rowHashes, full: built.full };
  }
  assert.deepEqual(asked, [], `${where}: a contiguous walk never asks for a full list`);
  return { setPaths, unsetPaths };
}

test('`runtimeWork.updatedAt` / `runtime_work.updatedAt` raw → build clock → raw, and every applied frame canonically equals the producer row', () => {
  const T = (i) => FRAME_CLOCK + i * 1_000;
  const A = (i) => T(i) + 500; // the frame's clock is read after the row was built
  const rows = [
    // frame 1: the second clock read landed 40/60 ms after the row's own build clock — a raw stamp.
    frameRow('a', T(1), { updatedAt: T(1) + 40, updatedAtLegacy: T(1) + 60 }),
    // frame 2: same millisecond — the stamp IS the build clock, canonically `'@rowAt'`.
    frameRow('a', T(2)),
    // frame 3: raw again.
    frameRow('a', T(3), { updatedAt: T(3) + 25, updatedAtLegacy: T(3) + 45 }),
    // frame 4: equal again.
    frameRow('a', T(4)),
  ];
  const walked = walkFrames(rows, [A(1), A(2), A(3), A(4)], '');

  // The two transitions really were exercised (a stamp that moved relative to the row's own clock).
  assert.ok(walked.setPaths.includes('runtimeWork.updatedAt'), `the runtimeWork stamp was patched (${walked.setPaths})`);
  assert.ok(walked.setPaths.includes('runtime_work.updatedAt'), `the runtime_work stamp was patched (${walked.setPaths})`);
  assert.deepEqual(walked.unsetPaths, [], 'nothing left the row');

  // And the value that travelled is the FRAME clock, not the build clock — the consumer holds
  // `asOf`, which is what its own row's `liveStatusAt` says.
  const base = buildListPayloads({ type: 'sessions', restoring: false, sessions: [rows[0]], listSeq: 1 }, null, { now: A(1) });
  const next = buildListPayloads({ type: 'sessions', restoring: false, sessions: [rows[1]], listSeq: 2 },
    { listSeq: 1, rowHashes: base.rowHashes, full: base.full }, { now: A(2) });
  const delta = JSON.parse(next.delta);
  const setMap = new Map();
  for (const entry of delta.patch) for (const [path, value] of entry.set) setMap.set(path.join('.'), value);
  assert.equal(setMap.get('runtimeWork.updatedAt'), A(2), 'the patched stamp is the frame clock the consumer projected onto');
  assert.equal(setMap.get('runtime_work.updatedAt'), A(2), 'same for the legacy spelling');
});

test('an `evidenceAges` entry whose anchor moved, and every applied frame canonically equals the producer row', () => {
  const T = (i) => FRAME_CLOCK + i * 1_000;
  const A = (i) => T(i) + 500;
  // The anchors (event times) of the two ages: the second frame moves `agentEvidence`'s, the third
  // moves `agentOutput`'s, and the fourth moves neither (a clock-only frame) — so the walk covers a
  // patched age and an unpatched one.
  const anchors = [
    { agentEvidence: FRAME_EVENT, agentOutput: FRAME_EVENT + 7 },
    { agentEvidence: FRAME_EVENT + 30_000, agentOutput: FRAME_EVENT + 7 },
    { agentEvidence: FRAME_EVENT + 30_000, agentOutput: FRAME_EVENT + 9 },
    { agentEvidence: FRAME_EVENT + 30_000, agentOutput: FRAME_EVENT + 9 },
  ];
  const rows = anchors.map((anchor, i) => frameRow('b', T(i + 1), {
    evidenceAges: {
      agentEvidence: T(i + 1) - anchor.agentEvidence,
      agentOutput: T(i + 1) - anchor.agentOutput,
      cpu: null,
    },
  }));
  // Frame 4 moves no anchor, so it patches nothing: only the frames whose facts moved name paths.
  const walked = walkFrames(rows, [A(1), A(2), A(3), A(4)], '', [null, true, true, false]);

  assert.ok(walked.setPaths.includes('evidenceAges.agentEvidence'), `the moved evidence anchor was patched (${walked.setPaths})`);
  assert.ok(walked.setPaths.includes('evidenceAges.agentOutput'), `the moved output anchor was patched (${walked.setPaths})`);
  assert.equal(walked.setPaths.includes('evidenceAges.cpu'), false, 'a `null` age is a leaf that never moved');
  assert.deepEqual(walked.unsetPaths, [], 'nothing left the row');

  // The value that travelled is the age at the FRAME clock (`asOf − anchor`), not at the build clock.
  const base = buildListPayloads({ type: 'sessions', restoring: false, sessions: [rows[0]], listSeq: 1 }, null, { now: A(1) });
  const next = buildListPayloads({ type: 'sessions', restoring: false, sessions: [rows[1]], listSeq: 2 },
    { listSeq: 1, rowHashes: base.rowHashes, full: base.full }, { now: A(2) });
  const setMap = new Map();
  for (const entry of JSON.parse(next.delta).patch) for (const [path, value] of entry.set) setMap.set(path.join('.'), value);
  assert.equal(setMap.get('evidenceAges.agentEvidence'), A(2) - anchors[1].agentEvidence,
    'the patched age is "frame clock − anchor", the value the consumer`s row must hold');
});

// ---------------------------------------------------------------------------------------------
// On the
// BROWSER stream a delta whose order equals its base's carries `orderUnchanged:true` instead of `order`;
// the peer stream (and `buildListPayloads` itself, which both streams' worker op runs) is unchanged.
// ---------------------------------------------------------------------------------------------
const { createBroadcastPayloadSerializer, leanOrderDelta } = require('../lib/broadcast-serialize');
const { ADMISSION_RESULTS: PARITY_SENT } = require('../lib/ws-send-admission');

function parityStream({ browserStream }) {
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base || null)),
    }),
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (_name, fn) => fn(),
    wsSend: (socket, raw) => { sent.push({ socket, raw }); return PARITY_SENT.SENT; },
    now: () => 5_000,
  });
  const send = (sessions, key) => serializer.broadcast({ type: 'sessions', restoring: false, sessions }, sockets,
    { fresh: false, elideNoop: true, sourceSessions: [{ _lightPayloadMemo: { key } }], isMemoBypass: () => false, browserStream });
  const sockets = [{ readyState: 1, ctmCaps: new Set(['sessions-delta']) }];
  return { sent, send, socket: sockets[0], last: () => sent.at(-1).raw };
}

test('hub-desktop-parity: a browser delta with the same order omits `order`; the client keeps its order; a reorder carries `order`', async () => {
  const h = parityStream({ browserStream: true });
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  await h.send(rows, 'v1');
  const seed = JSON.parse(h.last());
  assert.equal(seed.type, 'sessions');
  let state = client.createState(seed);
  assert.deepEqual(state.order, ['a', 'b'], 'the state remembers the order it is in');

  await h.send([{ id: 'a', title: 'A2' }, rows[1]], 'v2');
  const lean = JSON.parse(h.last());
  assert.equal(lean.type, 'sessions-delta');
  assert.equal('order' in lean, false, 'the unchanged order is not re-sent');
  assert.equal(lean.orderUnchanged, true);
  assert.deepEqual(Object.keys(lean), ['type', 'restoring', 'listSeq', 'baseSeq', 'asOf', 'patch', 'upsert', 'remove', 'orderUnchanged'],
    '`orderUnchanged` takes the key position `order` had');
  const applied = client.applyDelta(state, lean);
  assert.deepEqual(applied.rows, [{ id: 'a', title: 'A2' }, rows[1]], 'the client reuses its own order');
  state = applied.state;

  await h.send([rows[1], { id: 'a', title: 'A2' }], 'v3');
  const reordered = JSON.parse(h.last());
  assert.deepEqual(reordered.order, ['b', 'a'], 'a reordering delta carries the full order');
  assert.equal('orderUnchanged' in reordered, false);
  assert.deepEqual(client.applyDelta(state, reordered).rows.map(r => r.id), ['b', 'a']);

  // A state with no held order (or an older consumer's state) cannot apply a lean delta: a gap.
  assert.equal(client.applyDelta({ ...state, order: undefined }, { ...lean, baseSeq: state.listSeq }), null);
});

test('hub-desktop-parity: a cursor seeded by a solicited list (no order lineage) gets the delta WITH `order`', async () => {
  const h = parityStream({ browserStream: true });
  await h.send([{ id: 'a' }], 'v1');
  h.socket._sessionsListOrderSeq = null; // what a `list-reply` sent through _wsSend leaves behind
  await h.send([{ id: 'a', t: 1 }], 'v2');
  assert.deepEqual(JSON.parse(h.last()).order, ['a']);
  await h.send([{ id: 'a', t: 2 }], 'v3');
  assert.equal(JSON.parse(h.last()).orderUnchanged, true, 'the serializer\'s own frame restores the lineage');
});

test('hub-desktop-parity: the peer stream and the worker op are byte-identical to the base', async () => {
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const peer = parityStream({ browserStream: false });
  await peer.send(rows, 'v1');
  await peer.send([{ id: 'a', title: 'A2' }, rows[1]], 'v2');
  const first = buildListPayloads({ type: 'sessions', restoring: false, sessions: rows, listSeq: 1 }, null, { now: 5_000 });
  const expected = buildListPayloads({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A2' }, rows[1]], listSeq: 2 },
    { listSeq: 1, rowHashes: first.rowHashes, full: first.full }, { now: 5_000 });
  assert.equal(peer.sent[1].raw, expected.delta, 'the peer delta is exactly the op\'s delta (order included)');
  assert.ok(expected.delta.includes('"order":["a","b"]'), 'the op itself never omits order');
  // The lean transform is a pure substitution of exactly that field.
  assert.equal(leanOrderDelta(expected.delta, expected.rowHashes), expected.delta.replace(',"order":["a","b"]', ',"orderUnchanged":true'));
  assert.equal(leanOrderDelta(expected.delta, [['zz', 'h']]), null, 'an order that is not in the text is never guessed');
});
