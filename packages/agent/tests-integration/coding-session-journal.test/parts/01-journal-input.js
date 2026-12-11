'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



function journalInput(overrides = {}) {
  return {
    runId: 'run-1',
    sessionId: 'session-1',
    repoKey: '/repo',
    request: 'Fix the parser and verify it.',
    terminalStatus: 'done',
    changedFiles: ['src/parser.js'],
    commands: ['node --test test/parser.test.js'],
    testEvidence: [{ command: 'node --test test/parser.test.js', pass: true }],
    todos: [{ content: 'Fix parser', status: 'completed' }],
    commits: ['abc123 fix parser'],
    blockers: [],
    nextSteps: ['Watch error rate'],
    durationMs: 1250,
    tokenUsage: { input: 100, output: 25 },
    ...overrides,
  };
}

async function withControlledJournalWriter(options, exercise) {
  const { EventEmitter } = require('node:events');
  const { writeJournalEntryInChild } = require('../../../lib/coding-journal-writer-child-client');
  const child = new EventEmitter();
  const kills = [];
  let exit = null, close = null;
  child.on('exit', (code, signal) => { exit = { code, signal }; });
  child.on('close', (code, signal) => { close = { code, signal }; });
  child.send = options.send || (() => true);
  child.kill = (signal) => {
    kills.push(signal);
    return options.kill ? options.kill(child, signal) : true;
  };
  const pending = writeJournalEntryInChild({ source_id: 'controlled-journal' }, {
    dbPath: '/tmp/fixture-journal/brain.db',
    forkImpl: () => child,
  });
  const observed = { settled: false, ok: null, value: undefined, error: undefined };
  // Both branches are observed before any controlled event, including falsy rejection.
  const joined = pending.then(
    value => { Object.assign(observed, { settled: true, ok: true, value }); },
    error => { Object.assign(observed, { settled: true, ok: false, error }); },
  );
  try {
    await exercise({ child, kills, pending, joined, observed });
  } finally {
    // A causal RED assertion must not itself strand the child/timer. These are
    // controlled events on this test's fake only, never a native process signal.
    if (!exit) child.emit('exit', 0, null);
    if (!close) child.emit('close', exit.code, exit.signal);
    await joined;
  }
}

async function withNativeJournalWriter(helperSource, exercise) {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { fork } = require('node:child_process');
  const { writeJournalEntryInChild } = require('../../../lib/coding-journal-writer-child-client');
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-owned-child-'));
  const dbPath = path.join(world, 'brain.db');
  const failures = [];
  let child = null, pending = null, closePromise = null, nativeClose = null;
  let releaseRequested = false, resolveHeld, rejectHeld, heldDone = false, firstReply = null;
  const heldPromise = new Promise((resolve, reject) => { resolveHeld = resolve; rejectHeld = reject; });
  // A schema-refusal case intentionally has no held envelope; observe its close rejection.
  heldPromise.catch(() => { /* expected: native close before the helper-only held barrier; exercise observes the operation result independently */ });
  const release = async () => {
    if (releaseRequested || nativeClose || !child) return;
    releaseRequested = true;
    await new Promise((resolve, reject) => {
      try { child.send({ type: 'release' }, error => error ? reject(error) : resolve()); }
      catch (error) { reject(error); }
    });
  };
  try {
    let helperPath = null;
    if (helperSource) {
      helperPath = path.join(world, 'owned-journal-helper.js');
      fs.writeFileSync(helperPath, helperSource);
    }
    pending = writeJournalEntryInChild({ source_id: 'owned-native-journal' }, {
      dbPath,
      forkImpl(childPath, args, options) {
        child = fork(helperPath || childPath, args, options);
        // Neither barrier can miss a fast reply or reject merely on an error:
        // actual native close remains an independently awaited event.
        closePromise = new Promise(resolve => child.once('close', (code, signal) => {
          nativeClose = { code, signal };
          if (!heldDone) rejectHeld(new Error('owned native child closed before held envelope'));
          resolve(nativeClose);
        }));
        child.on('message', message => {
          if (message?.type === 'coding-journal-result' && !firstReply) firstReply = message;
          if (message?.type === 'writer-held' && !heldDone) {
            heldDone = true; resolveHeld({ reply: firstReply, held: message });
          }
        });
        return child;
      },
    });
    // Passive observation prevents an unexpected early rejection becoming unhandled.
    pending.catch(() => { /* expected: exercise asserts the exact rejection or finally joins it; this observer does not declare success */ });
    await exercise({ pending, close: () => closePromise, heldPromise, release, dbPath });
  } catch (error) {
    failures.push(error);
  } finally {
    if (helperSource && child && !nativeClose && !releaseRequested) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (closePromise) await closePromise;
    if (pending) await pending.then(() => undefined, () => undefined);
    try { fs.rmSync(world, { recursive: true, force: true }); }
    catch (error) { failures.push(error); }
    try { assert.throws(() => fs.lstatSync(world), { code: 'ENOENT' }); }
    catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Native journal exercise and owned-world cleanup failed', { cause: failures[0] });
}

function harnessBrain() {
  const kv = new Map();
  const rows = [];
  return {
    rows,
    getKv(key) { return kv.get(key) || null; },
    setKv(key, value) { kv.set(key, value); },
    listMemories() { return rows; },
    updateMemoryMetadata() {},
    insertMemory(memory) {
      if (rows.some((row) => row.source === memory.source && row.source_id === memory.source_id)) return null;
      const row = { id: `row-${rows.length + 1}`, ...memory };
      rows.push(row);
      return { id: row.id };
    },
  };
}

function transcriptTextForTest(record = {}) {
  return (record.message?.content || []).map((block) => block?.text || '').join(' ');
}
exports.journalInput = journalInput;
exports.withControlledJournalWriter = withControlledJournalWriter;
exports.withNativeJournalWriter = withNativeJournalWriter;
exports.harnessBrain = harnessBrain;
exports.transcriptTextForTest = transcriptTextForTest;
