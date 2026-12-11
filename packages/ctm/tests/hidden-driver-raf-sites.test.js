'use strict';

// Source-text pin: every listed site goes through requestOwnerFrame, so no bare
// requestAnimationFrame call remains inside the listed function (other than a callback that is
// itself the slotted function expression), and the two dead items are gone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { censusRequestAnimationFrameSites } = require('./helpers/raf-census');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '../..');
const census = censusRequestAnimationFrameSites(REPO);

// enclosing function name -> file (relative to the monorepo root) whose bare rAF it must not contain.
const P = 'packages/ctm/public/';
const SITES = [
  ['_requestFitIfCellMetricChanged', P + 'js/terminal/runtime-02.js'],
  ['onReconnected', P + 'js/terminal/runtime-03.js'],
  ['_reuseHotTerminalOnActivation', P + 'js/terminal/runtime-12.js'],
  ['_scheduleActivationPaintReport', P + 'js/terminal/runtime-14.js'],
  ['_withProgrammaticTerminalScroll', P + 'js/terminal/runtime-17.js'],
  ['_compactCodexInternalBlankGap', P + 'js/terminal/runtime-17.js'],
  ['_flushTerminalPaintNudge', P + 'js/terminal/runtime-17.js'],
  ['_forceTerminalPaint', P + 'js/terminal/runtime-18.js'],
  ['createTerminal', P + 'index.html', 'onBufferChange'],
  ['_applyEvictedBufferRehydrate', P + 'index.html'],
  ['_afterWarmSessionSelectionPaint', P + 'index.html'],
  ['_resumeSessionSurface', P + 'index.html'],
  ['onCreated', P + 'index.html'],
  ['_ensureScrolledToBottom', P + 'index.html'],
  ['onSessionRestoreDeferred', P + 'index.html'],
  ['onSessionRestoreStarted', P + 'index.html'],
  ['activateInPane', P + 'index.html'],
  ['renderPaneTree', P + 'index.html'],
];

test('census parses cleanly', () => {
  assert.deepEqual(census.errs, []);
});

for (const [fn, file] of SITES) {
  test(`${fn} (${path.basename(file)}) holds no bare requestAnimationFrame`, () => {
    const hits = census.sites.filter((site) => site.file === file
      && site.enclosing.some((frame) => frame.startsWith(`${fn}[`)));
    // createTerminal legitimately holds other bounded frames; only the buffer-change handler is in scope.
    const relevant = fn === 'createTerminal'
      ? hits.filter((site) => site.enclosing.some((frame) => frame.startsWith('cb(arg of term.buffer.onBufferChange')))
      : hits;
    assert.deepEqual(relevant.map((s) => `${s.file}:${s.line}`), []);
  });
}

test('_scheduleActivationFirstVisiblePaint is deleted', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/terminal/runtime-14.js'), 'utf8');
  assert.equal(/_scheduleActivationFirstVisiblePaint\b/.test(src), false);
  assert.throws(() => extractFunctionSource(src, '_scheduleActivationFirstVisiblePaint', { kind: 'function' }));
  // Evaluate the module's declarations: the name must not resolve to a function.
  const probe = new Function(`${src}\nreturn typeof _scheduleActivationFirstVisiblePaint;`);
  assert.equal(probe(), 'undefined');
});

test('index.html no longer wires the unused animationFrame dependency', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.equal(html.includes('animationFrame: fn => requestAnimationFrame(fn)'), false);
});
