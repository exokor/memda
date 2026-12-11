'use strict';

// verifyFrameContent's rows×cols cell walk (_canonicalRowsFromTerminal) ran synchronously
// before the async digest call -- ~10k cells/verify, several per resume. This file proves
// the batched walk (a) reaches the identical verdict as HEAD on a matching and a
// mismatching frame, and (b) actually yields more than once for a 200x50 grid under a
// small test budget -- i.e. the click-tick relief is real, not just plumbing.
//
// Site note: verifyFrameContent's only caller (_completeFrameApply in this same
// file) already treats it as a detached Promise via `.then()` -- it does not await
// verifyFrameContent's completion before returning. So extending the async boundary
// (making _canonicalRowsFromTerminal async and awaiting it inside verifyFrameContent,
// which was already async) required no caller-side changes; there was exactly one call
// site and it was already on the async side of the boundary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const codec = require('../public/js/state-sync-cell-codec');
const current = require('../public/js/state-sync-client');

const root = path.join(__dirname, '..');

// HEAD's client is one file or, once split (tools/split-file.js dual-mode browser-iife), a Node loader
// that requires its state-sync-client/ parts and ./terminal-projection-writer -- so materialize HEAD's
// whole public/js directory and load the entry from there. Historical trees keep their original
// project directory name.
function headStateSyncClientModule() {
  const cwd = path.join(root, '../..');
  // The CTM directory comes from the layout table (tools/lib-repo-layout.js projectDirs): it is the
  // tools checkout's spelling here and `packages/ctm` in the OSS export, and the layout is
  // resolved from the tree `cwd` names. `claude-task-manager` is the project's historical directory
  // name, kept as a fallback for a revision whose HEAD still carries it.
  const projectDir = [projectDirs(cwd).ctm, 'claude-task-manager'].filter(Boolean).find((name) => {
    try {
      execFileSync('git', ['cat-file', '-e', `HEAD:${name}/public/js/state-sync-client.js`], { cwd, env: sanitizedGitEnv(), stdio: 'ignore' });
      return true;
    } catch (_missing) {
      /* expected: the entry lives under the other project directory name at this revision */
      return false;
    }
  });
  if (!projectDir) throw new Error('historical CTM state-sync client is missing at HEAD');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-sync-client-head-'));
  const archive = execFileSync('git', ['archive', '--format=tar', `HEAD:${projectDir}/public/js`], { cwd, env: sanitizedGitEnv(), maxBuffer: 256 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  return { dir, modulePath: path.join(dir, 'state-sync-client.js') };
}

function xtermCell(values = {}) {
  const state = {
    chars: '', width: 1, fgMode: 0, fg: -1, bgMode: 0, bg: -1,
    bold: false, dim: false, italic: false, underline: false,
    blink: false, inverse: false, invisible: false, strike: false,
    ...values,
  };
  return {
    getChars: () => state.chars,
    getWidth: () => state.width,
    getFgColorMode: () => state.fgMode,
    getFgColor: () => state.fg,
    getBgColorMode: () => state.bgMode,
    getBgColor: () => state.bg,
    isBold: () => state.bold,
    isDim: () => state.dim,
    isItalic: () => state.italic,
    isUnderline: () => state.underline,
    isBlink: () => state.blink,
    isInverse: () => state.inverse,
    isInvisible: () => state.invisible,
    isStrikethrough: () => state.strike,
  };
}

function line(cells) {
  return { getCell: (index) => cells[index] || xtermCell() };
}

function termForRows(rows, options = {}) {
  const active = {
    baseY: 0,
    cursorY: Number(options.cursorRow || 1) - 1,
    cursorX: Number(options.cursorCol || 1) - 1,
    getLine: (index) => line(rows[index] || []),
  };
  return {
    cols: Number(options.cols || rows[0].length),
    rows: rows.length,
    buffer: { active },
    write(_data, done) { done(); },
  };
}

function bigGrid(rowsCount, colsCount, fill = 'x') {
  const rows = [];
  for (let r = 0; r < rowsCount; r += 1) {
    const cells = [];
    for (let c = 0; c < colsCount; c += 1) cells.push(xtermCell({ chars: fill }));
    rows.push(cells);
  }
  return rows;
}

async function v2Frame(rows, overrides = {}) {
  const canonicalRows = rows.map((cells) => cells.map(codec.canonicalCellFromXterm));
  return {
    type: 'frame-v2', protocolVersion: 2, id: 's', seq: 1, baseSeq: 0,
    gridRevision: 7, baseGridRevision: 0, kind: 'keyframe', ansiPatch: 'server-bytes',
    surface: { id: 'live', epoch: 1, top: 1, rows: rows.length, cols: rows[0].length },
    changedRows: rows.map((_row, index) => index + 1),
    rowDigests: { algorithm: 'sha256-cell-v1', values: await codec.digestCanonicalRows(canonicalRows) },
    cursor: { row: 1, col: 1, visible: true },
    ...overrides,
  };
}

test('matching-frame verdict is identical to HEAD (200x50 grid)', async () => {
  const rows = bigGrid(50, 200);
  const frame = await v2Frame(rows);
  const term = termForRows(rows, { cols: 200 });

  const newResult = await current.verifyFrameContent(term, frame, { codec, noBudget: true });

  const headModule = headStateSyncClientModule();
  try {
    const head = require(headModule.modulePath);
    const headResult = await head.verifyFrameContent(term, frame, { codec });
    assert.deepEqual(newResult, headResult);
    assert.deepEqual(newResult, { ok: true, gridRevision: 7, surfaceEpoch: 1 });
  } finally {
    fs.rmSync(headModule.dir, { recursive: true, force: true });
  }
});

test('mismatching-frame verdict (reason/row/digest prefixes) is identical to HEAD', async () => {
  const rows = bigGrid(50, 200);
  const frame = await v2Frame(rows);
  const mismatchedRows = bigGrid(50, 200, 'x');
  mismatchedRows[12][7] = xtermCell({ chars: 'Z' }); // row 13 (1-based) differs
  const mismatched = termForRows(mismatchedRows, { cols: 200 });

  const newResult = await current.verifyFrameContent(mismatched, frame, { codec, noBudget: true });

  const headModule = headStateSyncClientModule();
  try {
    const head = require(headModule.modulePath);
    const headResult = await head.verifyFrameContent(mismatched, frame, { codec });
    assert.deepEqual(newResult, headResult);
    assert.equal(newResult.ok, false);
    assert.equal(newResult.reason, 'content_mismatch');
    assert.equal(newResult.row, 13);
  } finally {
    fs.rmSync(headModule.dir, { recursive: true, force: true });
  }
});

test('the cell walk yields more than once for a 200x50 grid under a small test budget', async () => {
  const rows = bigGrid(50, 200); // 10,000 cells, matching the verify budget's "~10k cells"
  const frame = await v2Frame(rows);
  const term = termForRows(rows, { cols: 200 });

  let yieldCount = 0;
  let rowsSeenAtEachYield = 0;
  const budget = {
    start() {},
    // Force a yield after every single row so the batch count is deterministic and the
    // test doesn't depend on real wall-clock timing.
    shouldYield: () => true,
    async yield() {
      yieldCount += 1;
      rowsSeenAtEachYield += 1;
      await Promise.resolve();
    },
  };

  const result = await current.verifyFrameContent(term, frame, { codec, budget });
  assert.equal(result.ok, true, 'verdict must still be correct when the walk is chunked');
  assert.ok(yieldCount > 1, `expected multiple yields for a 50-row grid, got ${yieldCount}`);
  assert.equal(yieldCount, 50, 'one yield per row with an always-yield budget (50 changedRows)');
  assert.equal(rowsSeenAtEachYield, yieldCount);
});

test('with noBudget and no injected budget, the walk never yields (matches the old always-synchronous behavior)', async () => {
  const rows = bigGrid(50, 200);
  const frame = await v2Frame(rows);
  const term = termForRows(rows, { cols: 200 });
  // No `budget` option here -- `noBudget: true` also skips resolving a default budget via
  // main-thread-budget.js, so _canonicalRowsFromTerminal's `if (budget && ...)` guard sees
  // a falsy budget and never calls shouldYield/yield at all.
  const result = await current.verifyFrameContent(term, frame, { codec, noBudget: true });
  assert.equal(result.ok, true);
});

test('atomicity guard: a mid-walk mutation goes inconclusive (plain ack path), never a false mismatch', async () => {
  const rows = bigGrid(50, 200);
  const frame = await v2Frame(rows);
  const term = termForRows(rows, { cols: 200 });

  let yielded = 0;
  const budget = {
    start() {},
    shouldYield: () => true,
    async yield() { yielded += 1; await Promise.resolve(); },
  };
  // Staleness probe flips true after the third yield — simulating a newer frame beginning
  // to apply (parsedSeq advancing) while the batched walk is parked between row batches.
  const mutated = () => yielded >= 3;

  const result = await current.verifyFrameContent(term, frame, { codec, budget, mutated });
  assert.equal(result.ok, true, 'inconclusive must not read as failure');
  assert.equal(result.inconclusive, true, 'mid-walk mutation must abandon verification');
  assert.equal(result.reason, 'mutated-mid-verify');
  assert.ok(yielded < 50, 'the walk must stop early once the probe fires, not finish all rows');
});

test('atomicity guard: a probe that never fires leaves the verdict untouched', async () => {
  const rows = bigGrid(50, 200);
  const frame = await v2Frame(rows);
  const term = termForRows(rows, { cols: 200 });
  const budget = { start() {}, shouldYield: () => true, yield: async () => { await Promise.resolve(); } };
  const result = await current.verifyFrameContent(term, frame, { codec, budget, mutated: () => false });
  assert.equal(result.ok, true);
  assert.equal(result.inconclusive, undefined);
});
