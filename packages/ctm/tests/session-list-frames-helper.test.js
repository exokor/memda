'use strict';

// The render specs'
// session-list observer is the delta module's own pure core (`createState`/`resolveFrame`) run on a
// cursor of its own with a NO-OP send. This pins the three behaviours the migration depends on:
// a full frame followed by a delta rebuilds the rows the module itself rebuilds; a delta whose base
// the cursor does not name is a gap (null) — never a partial list; and any other frame type is not a
// session-list frame at all (undefined).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSessionListObserver,
  loadSessionListDeltaApi,
} = require('./rendering/helpers/session-list-frames');

const api = loadSessionListDeltaApi();

test('a full frame then a delta rebuilds exactly the delta module\'s own rows', () => {
  const observer = createSessionListObserver(api);

  const full = {
    type: 'sessions',
    restoring: false,
    listSeq: 7,
    asOf: 1_000,
    sessions: [
      { id: 'a', title: 'A', liveStatusAt: 1_000 },
      { id: 'b', title: 'B', liveStatusAt: 1_000 },
    ],
  };
  assert.deepEqual(observer.resolve(full), full, 'a full frame is handed over unchanged');

  const delta = {
    type: 'sessions-delta',
    restoring: false,
    listSeq: 8,
    baseSeq: 7,
    asOf: 2_000,
    upsert: [{ id: 'b', title: 'B2', liveStatusAt: 2_000 }],
    remove: [],
    order: ['b', 'a'],
  };

  // The module's own answer for the same frame, on a cursor seeded by the same full frame.
  const expected = api.resolveFrame(api.createState(full), delta, () => { /* the page owns the resync */ });
  assert.equal(expected.message.type, 'sessions', 'the module resolves a delta into a full sessions message');

  const resolved = observer.resolve(delta);
  assert.deepEqual(resolved, expected.message, 'the observer rebuilds the module\'s own rows');
  assert.deepEqual(resolved.sessions.map((row) => row.id), ['b', 'a'], 'the delta order is applied');
  assert.equal(resolved.sessions.find((row) => row.id === 'b').title, 'B2', 'the upsert row reaches the reader');
});

test('a delta whose baseSeq does not name the cursor is a gap (null), never a partial list', () => {
  const observer = createSessionListObserver(api);
  observer.resolve({ type: 'sessions', restoring: false, listSeq: 3, sessions: [{ id: 'a' }] });

  assert.equal(observer.resolve({
    type: 'sessions-delta', listSeq: 9, baseSeq: 4, upsert: [], remove: [], order: ['a'],
  }), null, 'a mismatched base is a gap');

  // A delta with no base at all is the same gap (the late-listener case).
  assert.equal(createSessionListObserver(api).resolve({
    type: 'sessions-delta', listSeq: 1, baseSeq: 0, upsert: [], remove: [], order: [],
  }), null, 'a delta with no seeded cursor is a gap');

  // After the gap the observer waits for the next FULL frame, then resolves again.
  const resumed = observer.resolve({ type: 'sessions', restoring: false, listSeq: 20, sessions: [{ id: 'z' }] });
  assert.equal(resumed.sessions[0].id, 'z', 'the next full frame re-seeds the cursor');
});

test('any other frame type is undefined, and the observer never sends', () => {
  const observer = createSessionListObserver(api);
  assert.equal(observer.resolve({ type: 'frame-v2', id: 'a' }), undefined);
  assert.equal(observer.resolve({ type: 'output', data: 'x' }), undefined);
  assert.equal(observer.resolve(null), undefined);

  // A gap must not ask the server for a list: the send the observer passes is a no-op, so this
  // resolve cannot throw and the cursor is simply left pending the next full frame.
  assert.equal(observer.resolve({ type: 'sessions-delta', baseSeq: 1, listSeq: 2, order: [] }), null);
});

test('the page-side source installs the same observer over window.CTMSessionListDelta', () => {
  const { PAGE_OBSERVER_SOURCE } = require('./rendering/helpers/session-list-frames');
  assert.match(PAGE_OBSERVER_SOURCE, /window\.CTMSessionListDelta/, 'the page twin reads the page\'s own module object');
  assert.match(PAGE_OBSERVER_SOURCE, /__ctmSessionListObserver/, 'the page twin publishes the observer global');
  // The installed factory is the node factory, not a restatement of it.
  assert.ok(PAGE_OBSERVER_SOURCE.includes(createSessionListObserver.toString()),
    'the page twin installs the same observer function');
});

test('a rewrite route forwards a resolvable delta as its full list, and a gap untouched', () => {
  const { fullListFrameText } = require('./rendering/helpers/session-row-rewrite');
  const observer = createSessionListObserver(api);
  const full = JSON.stringify({ type: 'sessions', listSeq: 1, sessions: [{ id: 'fixture', x: 1 }, { id: 'other', y: 1 }] });
  assert.equal(fullListFrameText(full, observer), full, 'a full list passes through as the same text');
  // A broadcast that changes only `other` omits the fixture row; the page must still receive it.
  const delta = JSON.stringify({ type: 'sessions-delta', listSeq: 2, baseSeq: 1, upsert: [{ id: 'other', y: 2 }], remove: [], order: ['fixture', 'other'] });
  const out = JSON.parse(fullListFrameText(delta, observer));
  assert.equal(out.type, 'sessions');
  assert.deepEqual(out.sessions, [{ id: 'fixture', x: 1 }, { id: 'other', y: 2 }]);
  for (const key of ['baseSeq', 'upsert', 'remove', 'order', 'patch']) assert.equal(key in out, false, key);
  const gap = JSON.stringify({ type: 'sessions-delta', listSeq: 9, baseSeq: 8, upsert: [], remove: [], order: [] });
  assert.equal(fullListFrameText(gap, observer), gap, 'a gap is forwarded untouched so the page resyncs itself');
  const other = JSON.stringify({ type: 'created', id: 'fixture' });
  assert.equal(fullListFrameText(other, observer), other);
});
