'use strict';

// Delivery-path reset (final pass): the supervisor's frame-admission queue (offer(),
// runQueue(), the interactive-reservation/lease dance via onInteractiveReserved) and its
// accounting-only survivors (completeQueue, retireQueue, queueSnapshot, noteExternalBytes) are
// deleted from terminal-apply-supervisor.js -- offer() had zero production callers anywhere in
// public/js or public/index.html, and completeQueue()/noteExternalBytes()'s own call sites fed
// only permanently-empty queue state (nothing left to read it once queueSnapshot is gone).
// detachQueue() stays exported (the dispose-path caller, runtime-12.js) but now just drops the
// local mutation queue -- there is no frame queue left for it to reset.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTerminalApplySupervisor } = require('../public/js/terminal-apply-supervisor');

test('public runtime has no second StateSync queue owner', () => {
  const publicRoot = path.join(__dirname, '..', 'public');
  const source = fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8')
    + fs.readFileSync(path.join(publicRoot, 'js', 'terminal', 'runtime-02.js'), 'utf8')
    + fs.readFileSync(path.join(publicRoot, 'js', 'terminal', 'runtime-12.js'), 'utf8')
  + fs.readFileSync(path.join(publicRoot, 'js', 'terminal', 'runtime-12-b.js'), 'utf8')
    + fs.readFileSync(path.join(publicRoot, 'js', 'terminal', 'runtime-16.js'), 'utf8');
  assert.equal(fs.existsSync(path.join(publicRoot, 'js', 'state-sync-qos.js')), false);
  assert.doesNotMatch(source, /CTMStateSyncQos|_stateSyncBrowserQos|state-sync-qos[.]js/);
});

test('the supervisor no longer exposes the frame-admission queue or its accounting-only survivors', () => {
  const supervisor = createTerminalApplySupervisor();
  for (const name of ['offer', 'completeQueue', 'retireQueue', 'queueSnapshot', 'noteExternalBytes']) {
    assert.equal(typeof supervisor[name], 'undefined', `${name} must not be exported`);
  }
  assert.equal(typeof supervisor.detachQueue, 'function', 'detachQueue stays -- the dispose-path caller');
});
