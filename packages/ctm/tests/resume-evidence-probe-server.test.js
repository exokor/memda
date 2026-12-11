'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');


function loadProbe({ apply = () => true } = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const sessions = new Map();
  const timers = [];
  const context = {
    Date: { now: () => 5_000 },
    Number,
    Math,
    sessions,
    errorSink: { report() {} },
    _applyPrimaryPtyResize: apply,
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
  };
  vm.runInNewContext(`${extractFunctionSource(source, '_probeResumeEvidence', { kind: 'function' }).text}; this.probe = _probeResumeEvidence;`, context);
  return { probe: context.probe, sessions, timers };
}

test('server probe reports the applied resize and restores the original grid', () => {
  const calls = [];
  const harness = loadProbe({
    apply: (_session, id, cols, rows) => {
      calls.push({ id, cols, rows });
      return true;
    },
  });
  const session = {
    id: 'probe-server',
    ptyProcess: {},
    _ptyCols: 120,
    _ptyRows: 30,
    _launchPlanGeneration: 4,
  };
  harness.sessions.set(session.id, session);

  assert.deepEqual({ ...harness.probe(session) }, {
    applied: true,
    at: 5_000,
    cols: 120,
    rows: 30,
    reason: 'ok',
  });
  assert.equal(session._resumeEvidenceProbes, 1);
  assert.equal(session._resumeLastProbeAt, 5_000);
  assert.deepEqual(calls, [{ id: session.id, cols: 119, rows: 30 }]);
  assert.equal(harness.timers[0].delay, 50);
  harness.timers[0].fn();
  assert.deepEqual(calls[1], { id: session.id, cols: 120, rows: 30 });
});

test('server probe distinguishes missing PTY, bad dimensions, and resize failure', () => {
  const noPty = loadProbe();
  assert.equal(noPty.probe({ _ptyCols: 120, _ptyRows: 30 }).reason, 'no-pty');
  const badDims = loadProbe();
  assert.equal(badDims.probe({ ptyProcess: {}, _ptyCols: 1, _ptyRows: 30 }).reason, 'bad-dims');
  const failed = loadProbe({ apply: () => false });
  assert.equal(failed.probe({ ptyProcess: {}, _ptyCols: 120, _ptyRows: 30 }).reason, 'resize-failed');
});
