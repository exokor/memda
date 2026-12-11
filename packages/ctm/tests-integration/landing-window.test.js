'use strict';
// Acceptance:
// The adaptive batch window. Pure state, no git and no runner — the arithmetic of
// (`+1` on PASS capped at `max`, `⌊size / 2⌋` on FAIL floored at 1) and the tolerance rules that
// make an unreadable or older file mean "1" (today's serial behaviour) rather than an error.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const landingWindow = require('../lib/landing/window');
const state = require('../lib/landing/state');

const tmpDirs = [];

function mkRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-window-'));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort cleanup of a scratch directory this file created */
    }
  }
});

describe('adaptive window', () => {
  test('readWindow defaults to { size: 1 } — today’s serial behaviour — when nothing was written', () => {
    const root = mkRoot();
    assert.deepStrictEqual(landingWindow.readWindow(root), { size: 1 });
  });

  test('readWindow degrades an unreadable or malformed file to 1, never to a silent batch', () => {
    const root = mkRoot();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'window.json'), '{ this is not json');
    assert.deepStrictEqual(landingWindow.readWindow(root), { size: 1 });

    state.writeJsonAtomic(path.join(root, 'window.json'), { size: 0 });
    assert.deepStrictEqual(landingWindow.readWindow(root), { size: 1 });

    state.writeJsonAtomic(path.join(root, 'window.json'), { size: '8' });
    assert.deepStrictEqual(landingWindow.readWindow(root), { size: 1 });
  });

  test('bumpWindow PASS adds one, capped at max; FAIL halves, floored at 1', () => {
    const root = mkRoot();
    // The example: 1 → 2 on the first PASS.
    assert.strictEqual(landingWindow.bumpWindow(root, 'PASS', 8).size, 2);
    assert.strictEqual(landingWindow.readWindow(root).size, 2, 'the bump is persisted');
    assert.strictEqual(landingWindow.bumpWindow(root, 'PASS', 8).size, 3);
    // …and the ceiling holds.
    for (let i = 0; i < 10; i += 1) landingWindow.bumpWindow(root, 'PASS', 4);
    assert.strictEqual(landingWindow.readWindow(root).size, 4);

    // 4 → 2 → 1 → 1: a FAIL never reaches zero, however many of them there are.
    assert.strictEqual(landingWindow.bumpWindow(root, 'FAIL', 8).size, 2);
    assert.strictEqual(landingWindow.bumpWindow(root, 'FAIL', 8).size, 1);
    assert.strictEqual(landingWindow.bumpWindow(root, 'FAIL', 8).size, 1);
  });

  test('bumpWindow reports the window before the transition too (the metrics row needs both)', () => {
    const root = mkRoot();
    state.writeJsonAtomic(landingWindow.windowFile(root), { contract: state.CONTRACT, size: 5 });
    const bumped = landingWindow.bumpWindow(root, 'PASS', 8);
    assert.deepStrictEqual(bumped, { size: 6, before: 5 });
  });
});
