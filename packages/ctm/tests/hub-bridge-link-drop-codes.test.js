'use strict';

// @test-inputs: ../lib/hub-bridge-box.js ../lib/hub-bridge-link-events.js

// The census
// found one hub whose link churned "up 1284 / down 1285, downMs 19,157,426 (5.3 h)" with NO cause
// attached — `linkEvents24h` counted without explaining. This file pins the fix, on the box side:
//
//   * a `down` row now carries the socket's close code, its reason (normalized, capped) and which
//     side owned the link (the side that OPENED it);
//   * `status().linkEvents24h.byCode` reports the top 5 codes by count over the SAME 24 h window;
//   * both are tiny and bounded: the reason is capped, the bucket map is capped with eviction, and the
//     counts come from the same bounded tail read the other numbers already use;
//   * and the whole thing is ADDITIVE — a box whose downs reported no code answers the byte-for-byte
//     body it always did (that is what keeps tests-integration/hub-bridge-box.test.js green).
//
// The store, the constants and the two pure fold helpers were later SPLIT into
// lib/hub-bridge-link-events.js, because lib/hub-bridge-box.js reached the 1500-line cap. The
// constants and the bounded-eviction helpers are pinned at their source below; the store is exercised
// THROUGH the box, so the daisy-chained wiring (`_appendLinkEvent`, `linkEventsPath()`,
// `status().linkEvents24h`) is under test as well.
//
// Tier: UNIT. One node:test process, no port, no child process: the events file is rooted in a
// per-file `fs.mkdtempSync` under os.tmpdir() and the clock is injected, so every `at` and every
// window assertion is exact rather than host-timing dependent. The peer-direct lane is switched off so
// status() never asks for a registry row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const box = require('../lib/hub-bridge-box');
// The constants and the two pure fold helpers, pinned at their source (the box re-exports them).
const linkEvents = require('../lib/hub-bridge-link-events');

// The injected clock behind every `at` and every window edge; a test moves it explicitly.
let clock = 1_700_000_000_000;
let dataDir = '';

/** A minimal hub socket: it can be driven to `close(code, reason)` exactly as `ws` does. */
class FakeHubSocket extends EventEmitter {
  constructor(auth) {
    super();
    this.readyState = 1;
    if (auth) this.auth = auth;
  }

  /** `ws` emits 'close' with (code, reason) — a Buffer reason on modern versions. */
  closeWith(code, reason) {
    this.readyState = 3;
    this.emit('close', code, reason);
  }
}

function configureBox(overrides = {}) {
  box._resetForTests();
  box.configure({
    dataDir,
    now: () => clock,
    // Off, so status() never reaches for a registry row or a peer snapshot.
    peerDirectEnabled: () => false,
    peerStatus: () => [],
    ...overrides,
  });
}

/** Register one hub link and return its socket (the caller closes it when it wants a `down`). */
function openHub(hubInstanceId, auth) {
  const ws = new FakeHubSocket(auth);
  box.noteHello(ws, { hubInstanceId, hubDisplayName: `Hub ${hubInstanceId}` });
  return ws;
}

/** The rows actually on disk, in file order (status() reads the same tail). */
function eventRows() {
  const file = box.linkEventsPath();
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const downRows = () => eventRows().filter((row) => row.kind === 'down');

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-link-codes-'));
  // Configure BEFORE the first status(): the module default resolves dataDir through lib/data-dir.js
  // (the real data home), and nothing here may read or write outside this temp dir.
  configureBox();
});

test.beforeEach(async () => {
  // The appends are fire-and-forget, so drain the chain BEFORE clearing the dir — a write still
  // queued from the previous test would otherwise re-create the file it was cleaned under.
  await box.status();
  for (const name of fs.readdirSync(dataDir)) fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
});

test.after(() => {
  box._resetForTests();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The code lands on the row and in byCode.
// ---------------------------------------------------------------------------------------------

test('a close with code 1006 increments byCode[\'1006\'] and records code + side on the row', async () => {
  configureBox();
  const ws = openHub('hub-a');
  ws.closeWith(1006);

  const status = await box.status();
  assert.deepEqual(status.linkEvents24h, { up: 1, down: 1, downMs: 0, byCode: { 1006: 1 } },
    'the one abnormal close is one down, bucketed under its code');

  const rows = downRows();
  assert.equal(rows.length, 1, 'exactly one down row was written');
  assert.equal(rows[0].code, 1006, 'the row carries the close code as a number');
  assert.equal(rows[0].side, 'in', 'this box ACCEPTED the link (a hub dialled in), so side is in');
  assert.equal(rows[0].hubInstanceId, 'hub-a', '…and it still names the hub, as it always did');
  assert.equal('reason' in rows[0], false, 'an empty close reason is simply absent');
  // The `up` row is unchanged: the cause belongs to the transition INTO down.
  assert.equal('code' in eventRows()[0], false, 'an up row carries no close code');
});

test('the top 5 codes by count are reported, ties broken by the lower code', async () => {
  configureBox();
  // Seven distinct codes: 1006 x4, 1001 x3, 1002 x2, 1011 x2, and three singletons (1003, 1004, 4403).
  const wanted = [[1006, 4], [1001, 3], [1002, 2], [1011, 2], [1003, 1], [1004, 1], [4403, 1]];
  for (const [code, count] of wanted) {
    for (let i = 0; i < count; i += 1) {
      openHub(`hub-${code}-${i}`).closeWith(code);
    }
  }

  const { byCode } = (await box.status()).linkEvents24h;
  assert.deepEqual(byCode, { 1006: 4, 1001: 3, 1002: 2, 1011: 2, 1003: 1 },
    'the five most frequent codes, the 1-count tie resolved to the lowest code');
  assert.equal(Object.keys(byCode).length, linkEvents.LINK_EVENT_BY_CODE_TOP, 'exactly the top 5, never more');
  assert.equal(downRows().length, 14, 'every close is still a counted down row');
  assert.equal((await box.status()).linkEvents24h.down, 14, '…and the existing down count is untouched');
});

test('a close reason is normalized and capped, and a Buffer reason is read', async () => {
  configureBox();
  const long = `going away\n\tsleep (lid)   ${'x'.repeat(80)}`;
  openHub('hub-reason').closeWith(1001, Buffer.from(long, 'utf8'));
  openHub('hub-reason-2').closeWith(1000, 'normal closure \u0000\u0007 plain');
  await box.status(); // the appends are fire-and-forget: drain the chain before reading the file

  const [first, second] = downRows();
  assert.equal(first.reason.length, linkEvents.LINK_EVENT_REASON_MAX_CHARS, 'the reason is capped at the documented length');
  assert.match(first.reason, /^going away sleep \(lid\) x+$/, 'newlines and runs of whitespace collapse to one space');
  assert.equal(second.reason, 'normal closure plain', 'control characters are dropped, the text around them kept');
});

test('side names the end that OPENED the link — out for the uplink this box dialled', async () => {
  configureBox();
  // `ws.auth.source === 'pool-uplink'` is the same mark hubLinkKinds reads: this box dialled it.
  openHub('coord', { source: 'pool-uplink' }).closeWith(1006);
  openHub('hub-in').closeWith(1006);
  await box.status(); // drain the append chain before reading the file

  const sides = downRows().map((row) => `${row.hubInstanceId}:${row.side}`);
  assert.deepEqual(sides, ['coord:out', 'hub-in:in'], 'the dialled link is out, the dialled-in link is in');
});

// ---------------------------------------------------------------------------------------------
// Additivity: no code reported ⇒ the body (and the row) is exactly what it always was.
// ---------------------------------------------------------------------------------------------

test('additive: a close that reports no code adds no byCode key and no code field', async () => {
  configureBox();
  // A legacy socket (or any caller) that emits 'close' with no arguments: nothing is invented.
  const ws = openHub('hub-legacy');
  ws.closeWith();

  const status = await box.status();
  assert.deepEqual(status.linkEvents24h, { up: 1, down: 1, downMs: 0 },
    'the legacy status body, byte for byte — what keeps the existing hub-bridge-box tests green');
  assert.equal('byCode' in status.linkEvents24h, false, 'no recorded code, no byCode key at all');
  assert.equal('code' in downRows()[0], false, 'no recorded code, no code field on the row');
  assert.equal(downRows()[0].side, 'in', 'the side is always known, so it is always recorded');
});

test('additive: a legacy events file (rows with no code) reads as "cause unknown", never a fake code', async () => {
  configureBox();
  // Exactly the rows a legacy build wrote: at + kind + hub identity, nothing else.
  fs.writeFileSync(box.linkEventsPath(),
    `${JSON.stringify({ at: clock - 1000, kind: 'up', hubInstanceId: 'hub-old', hubDisplayName: 'Old' })}\n`
    + `${JSON.stringify({ at: clock - 500, kind: 'down', hubInstanceId: 'hub-old', hubDisplayName: 'Old' })}\n`);

  const status = await box.status();
  assert.deepEqual(status.linkEvents24h, { up: 1, down: 1, downMs: 500 },
    'an old file counts exactly as it always did, with no invented cause');
});

// ---------------------------------------------------------------------------------------------
// The window and the bound.
// ---------------------------------------------------------------------------------------------

test('the 24 h window: codes older than the window drop out of byCode with every other count', async () => {
  configureBox();
  const ws = openHub('hub-window');
  ws.closeWith(1006);
  assert.deepEqual((await box.status()).linkEvents24h.byCode, { 1006: 1 }, 'inside the window, the code counts');

  // Move the clock past the window, then churn the link once more: the old close is now out of range.
  clock += linkEvents.LINK_EVENTS_WINDOW_MS + 1;
  openHub('hub-window').closeWith(1006);
  const status = await box.status();
  assert.deepEqual(status.linkEvents24h.byCode, { 1006: 1 },
    'only the in-window close is bucketed; the out-of-window one is gone from byCode');
  assert.equal(status.linkEvents24h.down, 1, '…and from the down count it always fed');
});

test('bounded: the bucket map evicts the rarest code instead of growing with the tail', () => {
  const counts = new Map();
  // 70 distinct codes, once each — past the documented cap of 64.
  for (let i = 0; i < 70; i += 1) linkEvents._countCloseCode(counts, 3000 + i);
  assert.equal(counts.size, linkEvents.LINK_EVENT_CODE_BUCKETS_MAX, 'the map is capped, whatever the tail holds');

  // A code seen repeatedly is never the eviction victim (it is never the rarest), so a real churn
  // cause survives a pathological peer that reports a fresh code on every close.
  for (let i = 0; i < 3; i += 1) linkEvents._countCloseCode(counts, 1006);
  assert.equal(counts.get('1006'), 3, 'the repeated code keeps its full count');
  assert.equal(counts.size, linkEvents.LINK_EVENT_CODE_BUCKETS_MAX, '…without growing the map');

  const top = linkEvents._topCloseCodes(counts);
  assert.equal(Object.keys(top).length, linkEvents.LINK_EVENT_BY_CODE_TOP, 'the read reports at most the top 5');
  assert.equal(top['1006'], 3, 'the repeated code leads the top-5 read, with its full count');
  assert.equal(Object.values(top).filter((count) => count === 3).length, 1, 'and it is the only code above 1');
  linkEvents._countCloseCode(counts, null);
  assert.equal(counts.has('null'), false, 'a missing code is ignored, never bucketed');
  assert.equal(counts.has('NaN'), false, 'no NaN key is ever created');
  assert.equal(counts.size, linkEvents.LINK_EVENT_CODE_BUCKETS_MAX, '…and the map still has not grown');
});
