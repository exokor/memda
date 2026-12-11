'use strict';

// Integration: drive the REAL headless worker through the path the server hits when a primary rows-only
// SHRINK resize is HELD mid-stream — handleMessage('set-emit-clamp', rows:N) — and assert the emitted
// state-sync frame is BOTTOM-ANCHORED to N rows (the agent composer stays inside the frame) with no CUP
// position past row N (so it can't clamp blank onto a shorter client). This locks the wiring
// set-emit-clamp -> entry.emitClampRows -> extractGrid bottom-anchor -> forced keyframe end to end.
// It is the server-side mirror of the client-side orphan-rows compensation.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const svc = require('../lib/headless-term-service');

const frames = [];
const service = svc.bindHeadlessTerminalService({ postMessage: (m) => { if (m && m.type === 'frame') frames.push(m); } });

// Wait for at least one new settled frame to be emitted past `sinceCount` (the settle-debounce
// timer that used to be papered over with a fixed 350ms sleep — see STATE_SYNC_SETTLE_MS).
// `sinceCount` MUST be captured by the caller BEFORE the triggering action (not defaulted here at
// call time) — the debounce can fire during the awaited action itself on a slow host.
test.after(async () => { await service.close(); });

const settle = (sinceCount) =>
  waitFor(() => frames.length > sinceCount, { intervalMs: 10, label: 'settled frame emitted' });

// Highest CUP row (\x1b[<row>;1H) addressed by a frame's ANSI patch — the row that would clamp on a
// shorter client. A bottom-anchored frame must never address a row beyond its advertised height.
function maxCupRow(ansi) {
  let max = 0;
  const re = /\x1b\[(\d+);1H/g;
  let m;
  while ((m = re.exec(ansi || ''))) max = Math.max(max, Number(m[1]));
  return max;
}

test('set-emit-clamp bottom-anchors the emitted frame to the held height (composer kept, no CUP past N)', async (t) => {
  const id = 'ec-frame-1';
  const VP = 6;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 24, rows: VP });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'ec-client', socketGeneration: 1 });
  // The server posts the FULL per-session viewer set via 'set-viewing' -- there is no
  // 'set-visibility' message any more.
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'ec-client', socketGeneration: 1 }],
  });
  // 10 content lines then a bottom-pinned composer prompt → viewport bottom row is the composer.
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\r\n');
  const beforeFeed = frames.length;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: lines + '\r\n> COMPOSER' });
  await settle(beforeFeed);

  // Sanity: the full (unclamped) grid is the whole viewport and its bottom row is the composer.
  const full = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.equal(full.rows, VP, 'precondition: mirror is the full viewport height');
  assert.ok(full.rowAnsi[VP - 1].includes('COMPOSER'), 'precondition: composer is the bottom viewport row');

  // Server holds a rows-only shrink to 4 (client became 4 rows; PTY/mirror still 6) → bottom-anchor.
  frames.length = 0;
  await svc.handleMessage({ type: 'set-emit-clamp', sessionId: id, rows: 4 });
  await settle(0);

  assert.ok(frames.length >= 1, 'set-emit-clamp forces a fresh keyframe');
  const f = frames[frames.length - 1];
  assert.equal(f.rows, 4, 'frame advertises the clamped height');
  assert.ok(f.ansiPatch.includes('COMPOSER'), 'composer row is INSIDE the bottom-anchored frame');
  assert.ok(maxCupRow(f.ansiPatch) <= 4, `no CUP past the clamp height (would clamp blank on a 4-row client), got ${maxCupRow(f.ansiPatch)}`);
  assert.ok(f.cursor && f.cursor.row >= 1 && f.cursor.row <= 4, `cursor maps inside the clamped grid, got ${f.cursor && f.cursor.row}`);

  // Releasing the clamp (PTY caught up) restores the full-height frame.
  frames.length = 0;
  await svc.handleMessage({ type: 'set-emit-clamp', sessionId: id, rows: 0 });
  await settle(0);
  assert.ok(frames.length >= 1, 'clearing the clamp forces a fresh keyframe');
  assert.equal(frames[frames.length - 1].rows, VP, 'full viewport height restored after release');
});
