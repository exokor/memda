'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const patches = require('../public/js/xterm-ctm-patches');

test('terminal disposal cancels the selection frame scheduled by upstream cleanup', () => {
  const canceled = [];
  const selection = { _refreshAnimationFrame: 7,
    _coreBrowserService: { window: { cancelAnimationFrame: (id) => canceled.push(id) } } };
  class FakeTerminal {
    constructor() { this._core = { _selectionService: selection }; this.disposals = 0; }
    dispose() { this.disposals += 1; selection._refreshAnimationFrame = 8; }
  }
  assert.equal(typeof patches.installSelectionDisposePatch, 'function');
  assert.equal(patches.installSelectionDisposePatch(FakeTerminal), true);
  const terminal = new FakeTerminal();
  terminal.dispose();
  assert.equal(terminal.disposals, 1);
  assert.ok(canceled.includes(7), 'the pre-existing selection callback must be canceled');
  assert.ok(canceled.includes(8), 'upstream cleanup may schedule one final callback');
  assert.equal(selection._refreshAnimationFrame, undefined);
});

test('selection disposal patch is idempotent and tolerates terminals without a selection service', () => {
  class FakeTerminal { dispose() { this.disposals = (this.disposals || 0) + 1; } }
  assert.equal(typeof patches.installSelectionDisposePatch, 'function');
  assert.equal(patches.installSelectionDisposePatch(FakeTerminal), true);
  assert.equal(patches.installSelectionDisposePatch(FakeTerminal), false);
  const terminal = new FakeTerminal();
  terminal.dispose();
  assert.equal(terminal.disposals, 1);
});

test('selection cleanup runs even when upstream disposal throws', () => {
  const canceled = [];
  const selection = { _refreshAnimationFrame: 0,
    _coreBrowserService: { window: { cancelAnimationFrame: (id) => canceled.push(id) } } };
  class FakeTerminal {
    constructor() { this._core = { _selectionService: selection }; }
    dispose() { selection._refreshAnimationFrame = 1; throw new Error('upstream disposal failed'); }
  }
  assert.equal(typeof patches.installSelectionDisposePatch, 'function');
  patches.installSelectionDisposePatch(FakeTerminal);
  assert.throws(() => new FakeTerminal().dispose(), /upstream disposal failed/);
  assert.deepEqual(canceled, [0, 1]);
});
