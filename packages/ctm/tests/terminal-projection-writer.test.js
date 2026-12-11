'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { waitFor } = require('../../../tools/wait-for');
const projectionWriter = require('../public/js/terminal-projection-writer');
const { write } = projectionWriter;

test('terminal projection writer forwards bytes and callback without queue or state', () => {
  const calls = [];
  const callback = () => calls.push('callback');
  write({ write: (data, done) => { calls.push(data); done(); } }, 'frame', callback);
  assert.deepEqual(calls, ['frame', 'callback']);
  assert.throws(() => write(null, 'frame'), /target/);
});

test('a throwing callback is caught, reported, and does not propagate', () => {
  const reported = [];
  const prevHook = projectionWriter.onCallbackError;
  projectionWriter.onCallbackError = (error, meta) => reported.push({ error, meta });
  try {
    const term = { write: (data, done) => done() };
    assert.doesNotThrow(() => {
      write(term, 'frame', () => { throw new Error('boom'); });
    });
    assert.equal(reported.length, 1);
    assert.equal(reported[0].error.message, 'boom');
    assert.equal(reported[0].meta.bytes, 'frame'.length);
    assert.equal(reported[0].meta.phase, 'callback');
  } finally {
    projectionWriter.onCallbackError = prevHook;
  }
});

test('a synchronously throwing term.write is caught, reported with phase write, and does not propagate', () => {
  const reported = [];
  const prevHook = projectionWriter.onCallbackError;
  projectionWriter.onCallbackError = (error, meta) => reported.push({ error, meta });
  try {
    const term = { write: () => { throw new Error('write data discarded'); } };
    assert.doesNotThrow(() => {
      write(term, 'frame', () => { throw new Error('should not run'); });
    });
    assert.equal(reported.length, 1);
    assert.equal(reported[0].error.message, 'write data discarded');
    assert.equal(reported[0].meta.bytes, 'frame'.length);
    assert.equal(reported[0].meta.phase, 'write');
  } finally {
    projectionWriter.onCallbackError = prevHook;
  }
});

test('an optional 4th opts.sessionId argument is threaded into onCallbackError meta', () => {
  const reported = [];
  const prevHook = projectionWriter.onCallbackError;
  projectionWriter.onCallbackError = (error, meta) => reported.push(meta);
  try {
    const term = { write: (data, done) => done() };
    write(term, 'frame', () => { throw new Error('boom'); }, { sessionId: 'sess-1' });
    assert.equal(reported[0].sessionId, 'sess-1');
  } finally {
    projectionWriter.onCallbackError = prevHook;
  }
});

test('onCallbackError defaults to a no-op', () => {
  assert.equal(typeof projectionWriter.onCallbackError, 'function');
  assert.doesNotThrow(() => projectionWriter.onCallbackError(new Error('x'), { bytes: 1 }));
});

test('the write loop survives a throwing callback with a REAL xterm terminal', async () => {
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
  const prevHook = projectionWriter.onCallbackError;
  const errors = [];
  projectionWriter.onCallbackError = (error) => errors.push(error);
  const seen = [];
  write(term, 'one', () => seen.push('cb1'));
  write(term, 'two', () => { seen.push('cb2-throws'); throw new Error('boom'); });
  write(term, 'three', () => seen.push('cb3'));
  try {
    // xterm's parser drains its WriteBuffer asynchronously (real internal timers, not
    // mockable here); poll for cb3 instead of a hardcoded sleep. No deadline of its own.
    // The wait ends on cb3 or on this file's hang guard.
    await waitFor(() => seen.includes('cb3'), { intervalMs: 10, label: 'cb3' });
    assert.equal(term.buffer.active.getLine(0).translateToString(true), 'onetwothree');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'boom');
  } finally {
    projectionWriter.onCallbackError = prevHook;
    term.dispose();
  }
});

test('the projection writer is the sole production direct xterm write site', () => {
  const root = path.join(__dirname, '..', 'public', 'js');
  const files = [];
  const visit = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'vendor') visit(file);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(file);
  });
  visit(root);
  const sites = files.flatMap((file) => {
    const masked = maskNonCode(fs.readFileSync(file, 'utf8'));
    return [...masked.matchAll(/\b(?:term|targetTerm|this\.term|s\.term)\.write\s*\(/g)]
      .map(() => path.relative(path.join(__dirname, '..'), file));
  });
  assert.deepEqual(sites, ['public/js/terminal-projection-writer.js']);
});
