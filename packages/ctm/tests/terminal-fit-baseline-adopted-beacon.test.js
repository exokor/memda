'use strict';

// Before this change, a large
// divergence between a remembered width->cols baseline and the freshly-fit cols was adopted
// SILENTLY (only the small-oscillation correction path beaconed, and only above a 10% ratio).
// `_normalizeTerminalColsToFitBaseline` now beacons `fit-baseline-adopted` on every adoption past
// COL_OSCILLATION_TOLERANCE (2 cols, public/index.html), on the same throttled client-diag path
// the existing `fit-baseline-large-hit` beacon uses.
//
// Same technique as tests/geometry-output-quiet-refit.test.js: slice the real function bodies out
// of runtime-18.js verbatim and eval them with injected dependencies, rather than re-implementing
// the logic in a mock.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-18.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-18-b.js'), 'utf8');

function functionSourceFrom(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is missing`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const body = [
  '_terminalFitFontKey',
  '_terminalFitContainerWidth',
  '_findTerminalFitBaseline',
  '_recordTerminalFitBaseline',
  '_recordTerminalGridClientDiagnostic',
  '_normalizeTerminalColsToFitBaseline',
].map(name => functionSourceFrom(src, name)).join('\n');

function build({ state, send, runTerminalMutation }) {
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
  const factory = new Function(
    'state', 'send', 'COL_OSCILLATION_TOLERANCE', '_runTerminalMutation', '_terminalCellMetricKey',
    body + '\n; return { _normalizeTerminalColsToFitBaseline, _recordTerminalFitBaseline, _findTerminalFitBaseline };',
  );
  return factory(state, send, 2, runTerminalMutation, () => '');
}

function fakeSession(cols, width) {
  return {
    term: { cols, rows: 24, options: {} },
    container: {
      querySelector: () => ({ getBoundingClientRect: () => ({ width }) }),
    },
  };
}

function harness() {
  const beacons = [];
  const state = {
    _terminalFitBaselines: [{ width: 800, fontKey: '||||', cols: 100, at: 1 }],
  };
  const mod = build({
    state,
    send: (msg) => beacons.push(msg),
    runTerminalMutation: (s, label, fn) => fn(),
  });
  return { mod, state, beacons };
}

test('beacons fit-baseline-adopted on a large divergence (Delta=9 > tolerance)', () => {
  const { mod, beacons } = harness();
  const s = fakeSession(109, 800); // baseline remembers 100 cols at this width; delta = 9
  const result = mod._normalizeTerminalColsToFitBaseline(s, 'sess1');
  assert.strictEqual(result, false, 'large-divergence path does not itself resize (never ratchets down)');
  const adopted = beacons.filter(b => b.event === 'fit-baseline-adopted');
  assert.strictEqual(adopted.length, 1, 'exactly one fit-baseline-adopted beacon');
  assert.deepStrictEqual(adopted[0].details, {
    fromCols: 100, toCols: 109, widthPx: 800, reason: 'large-divergence', viewportWidthPx: 0, split: false,
  });
});

test('does not beacon fit-baseline-adopted for a small oscillation (Delta=1 <= tolerance)', () => {
  const { mod, beacons } = harness();
  const s = fakeSession(101, 800); // delta = 1, within COL_OSCILLATION_TOLERANCE
  mod._normalizeTerminalColsToFitBaseline(s, 'sess1');
  const adopted = beacons.filter(b => b.event === 'fit-baseline-adopted');
  assert.strictEqual(adopted.length, 0, 'a small, tolerated oscillation must not fire the adoption beacon');
});

test('does not beacon at all for an exact match (Delta=0)', () => {
  const { mod, beacons } = harness();
  const s = fakeSession(100, 800);
  const result = mod._normalizeTerminalColsToFitBaseline(s, 'sess1');
  assert.strictEqual(result, false);
  assert.deepStrictEqual(beacons, []);
});
