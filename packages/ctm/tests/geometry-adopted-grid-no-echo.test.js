'use strict';

// The adopted-grid echo design.
//
// The defect: an ADOPTED grid (a frame-v2 keyframe surface, or an activation grid the box sent)
// went through the same chokepoint as a pane fit, so it minted a fresh measurementId and sent a
// terminal-geometry-claim-v2 that superseded the viewer's own pending fit claim, flip-flopping
// a session's PTY on every frame.
//
// The rule under test: an adopted grid may resize xterm (display truth) but must not mint a
// measurementId once this socket's ledger holds a proof this pane's own fit produced. A ledger-less
// viewer still bootstraps, so its one claim survives.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createMeasurementLedger,
  validMeasurement,
} = require('../public/js/terminal-geometry-claim');

const SOCKET_GENERATION = 7;
const WIDE = { cols: 191, rows: 45 };   // the pane's own fit
const NARROW = { cols: 88, rows: 45 };  // the grid the box sent
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// A complete, valid measurement context (the ledger fails closed on every field).
function context(grid, over = {}) {
  return {
    visible: true,
    socketGeneration: SOCKET_GENERATION,
    layoutEpoch: 1,
    visibilityEpoch: 1,
    cols: grid.cols,
    rows: grid.rows,
    termCols: grid.cols,
    termRows: grid.rows,
    containerWidth: 1600,
    containerHeight: 900,
    ...over,
  };
}

// At the pre-fix base recordAdopted does not exist; guarding here turns "the fix is missing"
// into a clear assertion instead of a TypeError deep inside a scenario.
function recordAdopted(ledger, input) {
  assert.equal(typeof ledger.recordAdopted, 'function',
    'createMeasurementLedger must expose recordAdopted: an adopted grid is display truth, not a demand');
  return ledger.recordAdopted(input);
}

test('an adopted grid never mints a measurement over this pane\'s own fit proof', () => {
  const ledger = createMeasurementLedger({ socketGeneration: SOCKET_GENERATION });
  const proofA = ledger.recordFit(context(WIDE));
  assert.equal(validMeasurement(proofA), true, 'the own fit mints a valid proof');

  const adopted = recordAdopted(ledger, context(NARROW));
  assert.equal(adopted, proofA, 'the adopted grid must return the own-fit proof object unchanged');
  assert.equal(adopted.measurementId, proofA.measurementId, 'no new measurementId may be minted');
  assert.equal(ledger.recordFit(context(WIDE)), proofA, 'the own fit still owns the ledger');
});

test('an adopted grid bootstraps a ledger, and then a fit protects it', () => {
  const ledger = createMeasurementLedger({ socketGeneration: SOCKET_GENERATION });

  const boot = recordAdopted(ledger, context(NARROW));
  assert.equal(validMeasurement(boot), true, 'a ledger-less viewer still registers');
  assert.equal(boot.source, 'fit', 'the wire source stays fit (the box rejects anything else)');

  const second = recordAdopted(ledger, context(WIDE));
  assert.notEqual(second, boot, 'an adopted proof is not protected: a later adoption mints a new proof');
  assert.equal(second.measurementId, boot.measurementId + 1, 'the new proof takes the next id');

  const repeat = recordAdopted(ledger, context(WIDE));
  assert.equal(repeat, second, 'a repeated adoption of the same grid reuses the adopted proof');
  const stillAdopted = recordAdopted(ledger, context(NARROW));
  assert.notEqual(stillAdopted, second,
    'a repeated adoption must not promote an adopted proof to fit-origin (it stays replaceable)');
  const rewiden = recordAdopted(ledger, context(WIDE));
  assert.notEqual(rewiden, stillAdopted, 'the box grid moved back: the adopted proof follows it');

  const ownFit = ledger.recordFit(context(WIDE));
  assert.equal(ownFit, rewiden, 'a fit on the same tuple reuses the existing proof');

  const afterFit = recordAdopted(ledger, context(NARROW));
  assert.equal(afterFit, rewiden,
    'once this pane has fitted that grid, an adopted grid returns the proof unchanged');
});

test('a fit -> adopt 2-cycle mints exactly one measurementId', () => {
  const ledger = createMeasurementLedger({ socketGeneration: SOCKET_GENERATION });
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) {
    const fitted = ledger.recordFit(context(WIDE));
    if (fitted) ids.add(fitted.measurementId);
    const adopted = recordAdopted(ledger, context(NARROW));
    if (adopted) ids.add(adopted.measurementId);
  }
  assert.equal(ids.size, 1,
    `the echoed grid must not mint a second proof; saw measurementIds ${[...ids].join(',')}`);
  assert.deepEqual([...ids], [1], 'the loop holds the one proof the pane fit produced');
});

test('beginSocket(newGeneration) clears the protection', () => {
  const ledger = createMeasurementLedger({ socketGeneration: SOCKET_GENERATION });
  const own = ledger.recordFit(context(WIDE));
  assert.equal(recordAdopted(ledger, context(NARROW)), own, 'protected before the socket bump');

  assert.equal(ledger.beginSocket(8), true);
  const boot = recordAdopted(ledger, context(NARROW, { socketGeneration: 8 }));
  assert.notEqual(boot, own, 'a new socket generation has no fit proof, so adoption bootstraps');
  assert.equal(boot.socketGeneration, 8);
  assert.equal(validMeasurement(boot), true);
});

// --- source contracts -------------------------------------------------------
// This is a source contract, so it reads the shipped client rather than a copy of it: if someone
// later adds an adoption call site that forgets `{ adopted: true }`, this fails.
// (Neither extracted function contains a regex literal, so `/` is only ever a comment or a
// division here; a regex literal would confuse the brace matcher.)

function maskLiterals(source) {
  const out = source.split('');
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      for (let j = i; j < stop; j += 1) out[j] = ' ';
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (let j = i; j < stop; j += 1) out[j] = ' ';
      i = stop;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      let j = i + 1;
      for (; j < source.length; j += 1) {
        if (source[j] === '\\') {
          out[j] = ' ';
          j += 1;
          out[j] = ' ';
          continue;
        }
        if (source[j] === ch) break;
      }
      for (let k = i + 1; k < j; k += 1) out[k] = ' ';
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

function matchDelimiter(masked, openIndex, open, close) {
  let depth = 0;
  for (let i = openIndex; i < masked.length; i += 1) {
    if (masked[i] === open) depth += 1;
    else if (masked[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function functionBody(masked, name) {
  const start = masked.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `function ${name} must exist`);
  // The body brace is the first one AFTER the parameter list: a default parameter object
  // (`opts = {}`) would otherwise be mistaken for the body.
  const openParen = masked.indexOf('(', start);
  const closeParen = matchDelimiter(masked, openParen, '(', ')');
  assert.notEqual(closeParen, -1, `function ${name} must be paren-balanced`);
  const open = masked.indexOf('{', closeParen);
  assert.notEqual(open, -1, `function ${name} must have a body`);
  const close = matchDelimiter(masked, open, '{', '}');
  assert.notEqual(close, -1, `function ${name} must be brace-balanced`);
  return masked.slice(start, close + 1);
}

function measurementCalls(maskedBody) {
  const callName = '_recordTerminalFitMeasurement';
  const calls = [];
  let index = maskedBody.indexOf(`${callName}(`);
  while (index !== -1) {
    const close = matchDelimiter(maskedBody, index + callName.length, '(', ')');
    assert.notEqual(close, -1, `unbalanced call at offset ${index}`);
    calls.push(maskedBody.slice(index, close + 1));
    index = maskedBody.indexOf(`${callName}(`, index + 1);
  }
  return calls;
}

test('every adoption call inside the two adoption sites passes { adopted: true }', () => {
  for (const [file, name, expected] of [
    ['runtime-04.js', '_applyTerminalActivationGrid', 2],
    ['runtime-16.js', '_adoptStateSyncContentSurfaceGrid', 2],
  ]) {
    const source = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'terminal', file), 'utf8');
    const calls = measurementCalls(functionBody(maskLiterals(source), name));
    assert.equal(calls.length, expected, `${file} ${name}: adoption call-site count`);
    for (const call of calls) {
      assert.match(call, /\{\s*adopted:\s*true\s*\}/,
        `${file} ${name}: ${call.replace(/\s+/g, ' ')} must pass { adopted: true }`);
    }
  }
});

test('exactly the four adoption call sites opt into recordAdopted', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.html')) files.push(full);
    }
  };
  walk(PUBLIC_DIR);

  const optedIn = new Map();
  for (const file of files) {
    for (const call of measurementCalls(maskLiterals(fs.readFileSync(file, 'utf8')))) {
      if (!/\{\s*adopted:\s*true\s*\}/.test(call)) continue;
      const rel = path.relative(PUBLIC_DIR, file);
      optedIn.set(rel, (optedIn.get(rel) || 0) + 1);
    }
  }
  assert.deepEqual([...optedIn.entries()].sort(),
    [['js/terminal/runtime-04.js', 2], ['js/terminal/runtime-16.js', 2]],
    'only the four adoption sites may pass { adopted: true }; the five fit/interaction sites stay on recordFit');
});
