'use strict';

// The TERMINAL_WRITE_TIMEOUT_MS
// deadline used to be armed INSIDE write() (runtime-15.js), so a mutation that
// scheduleTerminalMutation left `{queued:true}` behind a frame owner -- and never actually
// reached write() -- never timed out at all; the caller was stuck awaiting a promise that
// would only ever resolve if the frame owner eventually released it. Arming the deadline
// BEFORE scheduling covers both the queued-never-executed case and the executed-but-hung case.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');

const runtime15 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15-b.js'), 'utf8');

function functionSource(source, name) {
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

function constSource(source, name) {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*[^;]+;`));
  assert.ok(match, `${name} is missing`);
  return match[0];
}

// A hand-rolled fake timer queue -- deterministic, never a real 2s wait.
function fakeTimerQueue() {
  let nextTimerId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { const id = nextTimerId++; pending.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    fireAll: () => {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, { fn }] of due) fn();
    },
    get size() { return pending.size; },
  };
}

test('the deadline is armed BEFORE scheduleTerminalMutation, not inside write()', () => {
  const source = functionSource(runtime15, '_terminalRawWriteTracked');
  const scheduleAt = source.indexOf('controller.scheduleTerminalMutation');
  const timerAt = source.indexOf('setTimeout(() => {\n        finish(\'timeout\');');
  assert.ok(scheduleAt >= 0, 'scheduleTerminalMutation call missing');
  assert.ok(timerAt >= 0 && timerAt < scheduleAt,
    'the TERMINAL_WRITE_TIMEOUT_MS deadline must be armed before scheduling, not inside write()');
  // The old bug: a timer only inside write()'s body, after the mutation callback runs.
  const writeBody = source.slice(source.indexOf('const write = ()'), source.indexOf('const write = ()') + 800);
  assert.doesNotMatch(writeBody, /setTimeout\(\(\) => \{\s*finish\('timeout'\)/,
    'the deadline timer must not live inside write() -- a queued-never-executed mutation never reaches it');
});

test('a mutation that scheduleTerminalMutation leaves {queued:true} and never executes still resolves \'timeout\' at TERMINAL_WRITE_TIMEOUT_MS', async () => {
  const timers = fakeTimerQueue();
  const calls = [];
  let scheduledWrite = null;
  const controller = {
    pendingWrites: 0,
    noteProviderOutput: () => 0,
    noteMutationApplied: () => {},
    scheduleTerminalMutation: (source, write, opts) => {
      calls.push(['schedule', source]);
      scheduledWrite = write; // captured but never invoked -- this IS the queued-forever case
      return { executed: false, queued: true };
    },
  };
  const session = {
    term: {},
    writer: { _writeGeneration: 1 },
    terminalRenderController: controller,
  };
  const context = {
    state: { sessions: new Map() },
    send: () => {},
    window: { TerminalWriteOutcome, TerminalProjectionWriter: { write: () => {} } },
    TERMINAL_WRITE_TIMEOUT_MS: 2000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    _terminalRenderStartWrite: () => { throw new Error('write() must never run for a queued-forever mutation'); },
    _terminalRenderFinishWrite: () => calls.push(['render-finish']),
    _markTerminalProgrammaticScroll: () => {},
    _requestTerminalPaintNudge: () => {},
    _trackTerminalSyncModeAfterWrite: () => {},
    _maybeForceCodexComposerReflowNudge: () => {},
    _flowNoteApplied: () => {},
    _flowResyncDrained: () => {},
    _terminalPresentationIntegration: { noteParsed: () => {}, rebuild: () => false },
    _requestStateSyncKeyframe: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    // _terminalRawWriteTracked now calls
    // _terminalWriteIsDestructive/_noteTerminalBufferLengthDrop (buffer-length-drop diag) — both
    // must be in scope for this isolated-source eval.
    `${constSource(runtime15, 'TERMINAL_BUFFER_LENGTH_DROP_DIAG_THROTTLE_MS')}\n`
    + `${functionSource(runtime15, '_terminalWriteIsDestructive')}\n`
    + `${functionSource(runtime15, '_noteTerminalBufferLengthDrop')}\n`
    + `${functionSource(runtime15, '_terminalRawWriteTracked')}\n`
    + 'this.rawWrite = _terminalRawWriteTracked;',
    context,
  );

  const pending = context.rawWrite(session, 'some bytes', 'test-source');
  assert.equal(calls[0][0], 'schedule', 'scheduleTerminalMutation runs synchronously');
  assert.equal(timers.size, 1, 'the deadline timer is armed even though the mutation only queued');
  assert.equal(scheduledWrite !== null, true, 'the write callback was handed to the scheduler, never invoked');

  timers.fireAll();
  const status = await pending;
  assert.equal(status, 'timeout', 'a queued-never-executed mutation must still resolve timeout at the deadline');
});

test('an executed write that never completes (write() itself hangs) still resolves \'timeout\' at the same deadline', async () => {
  const timers = fakeTimerQueue();
  const controller = {
    pendingWrites: 0,
    noteProviderOutput: () => 0,
    noteMutationApplied: () => {},
    scheduleTerminalMutation: (source, write, opts) => {
      // Simulate the controller executing the mutation synchronously (executed:true) --
      // write() starts, but the underlying TerminalProjectionWriter.write callback never fires.
      void write();
      return { executed: true, queued: false };
    },
  };
  const session = {
    term: {},
    writer: { _writeGeneration: 1 },
    terminalRenderController: controller,
  };
  const context = {
    state: { sessions: new Map() },
    send: () => {},
    window: {
      TerminalWriteOutcome,
      // The real writer callback is never invoked -- this IS the "write started but hung" case.
      TerminalProjectionWriter: { write: () => {} },
    },
    TERMINAL_WRITE_TIMEOUT_MS: 2000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    _terminalRenderStartWrite: () => ({ job: true }),
    _terminalRenderFinishWrite: () => {},
    _markTerminalProgrammaticScroll: () => {},
    _requestTerminalPaintNudge: () => {},
    _trackTerminalSyncModeAfterWrite: () => {},
    _maybeForceCodexComposerReflowNudge: () => {},
    _flowNoteApplied: () => {},
    _flowResyncDrained: () => {},
    _terminalPresentationIntegration: { noteParsed: () => {}, rebuild: () => false },
    _requestStateSyncKeyframe: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    // _terminalRawWriteTracked now calls
    // _terminalWriteIsDestructive/_noteTerminalBufferLengthDrop (buffer-length-drop diag) — both
    // must be in scope for this isolated-source eval.
    `${constSource(runtime15, 'TERMINAL_BUFFER_LENGTH_DROP_DIAG_THROTTLE_MS')}\n`
    + `${functionSource(runtime15, '_terminalWriteIsDestructive')}\n`
    + `${functionSource(runtime15, '_noteTerminalBufferLengthDrop')}\n`
    + `${functionSource(runtime15, '_terminalRawWriteTracked')}\n`
    + 'this.rawWrite = _terminalRawWriteTracked;',
    context,
  );

  const pending = context.rawWrite(session, 'some bytes', 'test-source');
  assert.equal(timers.size, 1, 'the deadline timer is armed for the executed-but-hung case too');
  timers.fireAll();
  const status = await pending;
  assert.equal(status, 'timeout');
});
