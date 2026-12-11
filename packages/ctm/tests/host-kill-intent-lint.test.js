'use strict';
// @test-inputs: ../lib/session-host-adapters.js ../lib/session-host-helpers.js

// A grep-anchored
// source-contract lint over the kill path's intent plumbing (pattern:
// tests/terminal-input-firewall.test.js). These are NOT behavioral tests --
// tests/host-restart-intent.test.js and tests/shutdown-provider-exit.test.js
// already exercise the real behavior end to end. This file exists so a future
// refactor that moves/renames one of these anchor sites fails LOUDLY here
// instead of silently reopening the restart-preserves-hosted-sessions gap.
//
// Anchors covered:
//   (a) both workers' disconnect handlers still route into enterLinger().
//   (b) lib/provider-exit.js consults intent + isHostedSession.
//   (c) lib/session-host-manager.js's terminateAll() (and terminate()) consult intent.
//   (d) server.js's quiesce legacy fallback loop guards on preserveHosted.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { readLogicalSource } = require('./helpers/source-slice');

function readSource(relPath) {
  // server.js is the split loader; these anchors all live in the pre-split program it composes.
  return relPath === 'server.js'
    ? readLogicalSource('packages/ctm/server.js')
    : fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
}

test('(a) both session-host workers\' disconnect handlers route into enterLinger via checkControlLoss', () => {
  for (const file of ['workers/session-host-process.js', 'workers/session-host-pool-process.js']) {
    const source = readSource(file);
    const disconnectStart = source.indexOf("process.on('disconnect', () => {");
    assert.notEqual(disconnectStart, -1, `${file}: disconnect handler anchor not found`);
    const disconnectEnd = source.indexOf('});', disconnectStart);
    const disconnectBlock = source.slice(disconnectStart, disconnectEnd);
    assert.match(disconnectBlock, /checkControlLoss\(\)/, `${file}: disconnect handler must call checkControlLoss()`);

    const checkStart = source.indexOf('function checkControlLoss()');
    assert.notEqual(checkStart, -1, `${file}: checkControlLoss() definition not found`);
    const checkEnd = source.indexOf('\n}', checkStart) + 2;
    const checkBlock = source.slice(checkStart, checkEnd);
    assert.match(checkBlock, /enterLinger\(\)/, `${file}: checkControlLoss() must call enterLinger() on total control loss`);
  }
});

test('(b) lib/provider-exit.js consults intent + isHostedSession to preserve hosted sessions on restart', () => {
  const source = readSource('lib/provider-exit.js');
  assert.match(source, /intent = 'shutdown'/, 'quiesceProviderProcesses must default intent to \'shutdown\'');
  assert.match(source, /isHostedSession = \(\) => false/, 'quiesceProviderProcesses must default isHostedSession to a no-op predicate');
  assert.match(source, /const preserveHosted = intent === 'restart';/, 'restart-intent detection must be explicit');
  assert.match(source, /allEntries\.filter\(\(session\) => !isHostedSession\(session\)\)/,
    'hosted sessions must be filtered OUT of the signal/wait/kill pipeline under restart intent');
});

test('(c) lib/session-host-manager.js\'s terminate()/terminateAll() consult intent and skip SIGTERM under restart', () => {
  const source = readSource('lib/session-host-adapters.js');
  const managerSource = readSource('lib/session-host-manager.js');

  const hostedTerminateStart = source.indexOf('async terminate({ intent = \'user\' } = {}) {');
  assert.notEqual(hostedTerminateStart, -1, 'HostedPtyAdapter.terminate() must default intent to \'user\'');
  const hostedTerminateEnd = source.indexOf('\n  }\n}', hostedTerminateStart) + 4;
  const hostedTerminateBlock = source.slice(hostedTerminateStart, hostedTerminateEnd);
  assert.match(hostedTerminateBlock, /if \(this\._pooled && intent === 'restart'\) return;/,
    'a pooled host must send NOTHING per-session under restart intent (the pool-wide shutdown-all handles it)');
  assert.match(hostedTerminateBlock, /if \(intent !== 'restart'\) \{\s*try \{ this\._child\?\.kill\('SIGTERM'\); \} catch \{\}/,
    'a dedicated host must skip SIGTERM under restart intent');

  const terminateAllStart = managerSource.indexOf('async terminateAll({ intent = \'user\' } = {}) {');
  assert.notEqual(terminateAllStart, -1, 'terminateAll() must default intent to \'user\'');
  const terminateAllEnd = managerSource.indexOf('\n  }\n\n  _unregister', terminateAllStart);
  const terminateAllBlock = managerSource.slice(terminateAllStart, terminateAllEnd);
  assert.match(terminateAllBlock, /host\.terminate\(\{ intent \}\)/, 'terminateAll() must thread intent to every per-host terminate()');
  assert.match(terminateAllBlock, /this\._postToPool\(\{ type: 'shutdown-all', intent \}\)/,
    'terminateAll() must thread intent to the pool-wide shutdown-all');
  assert.match(terminateAllBlock, /if \(intent !== 'restart'\) \{\s*try \{ this\._poolChild\.kill\('SIGTERM'\); \} catch \{\}/,
    'terminateAll() must skip the pool SIGTERM under restart intent');
});

test('(d) server.js\'s quiesce legacy fallback loop guards hosted sessions on preserveHosted', () => {
  const source = readSource('server.js');
  assert.match(source, /const preserveHosted = reason === 'restart' \|\| reason === 'shutdown';/,
    '_quiesceSessionsForProcessExit must preserve hosted sessions on restart AND SIGTERM shutdown');
  assert.match(source, /function _sessionIsHosted\(session\) \{/, '_sessionIsHosted helper must exist next to the quiesce function');

  const legacyLoopStart = source.indexOf("if (providerExitResult.mode === 'legacy') {");
  assert.notEqual(legacyLoopStart, -1, 'legacy fallback branch not found');
  const legacyLoopEnd = source.indexOf('\n  }\n', legacyLoopStart);
  const legacyLoopBlock = source.slice(legacyLoopStart, legacyLoopEnd);
  assert.match(legacyLoopBlock, /if \(preserveHosted && _sessionIsHosted\(session\)\) continue;/,
    'the legacy (CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT=0) fallback loop must also skip hosted sessions on restart intent');

  assert.match(source, /intent: preserveHosted \? 'restart' : 'shutdown',\s*\n\s*isHostedSession: _sessionIsHosted,/,
    'quiesceProviderProcesses call must thread intent + isHostedSession');
});

// SIGTERM shutdown lingers hosts, and only per-session actions send intent:'user'.
test('(f) shutdown() terminates the headless worker with restart intent; intent:\'user\' never reaches terminateAll from a process-exit path', () => {
  const source = readSource('server.js');
  const shutdownStart = source.indexOf('await _quiesceSessionsForProcessExit(\'shutdown\');');
  assert.notEqual(shutdownStart, -1, 'shutdown() quiesce call not found');
  const afterQuiesce = source.slice(shutdownStart, shutdownStart + 400);
  assert.match(afterQuiesce, /headlessWorker\.terminate\(\{ intent: 'restart' \}\)/, 'shutdown() must pass intent:\'restart\' so hosts linger through SIGTERM');
  assert.doesNotMatch(afterQuiesce, /headlessWorker\.terminate\(\{ intent: 'user' \}\)/);
  // Every server.js terminate() call that carries an intent is a restart-intent (process-exit) call.
  for (const match of source.matchAll(/headlessWorker\.terminate\(\{ intent: '([a-z]+)' \}\)/g)) {
    assert.equal(match[1], 'restart', 'only process-exit paths call headlessWorker.terminate with an intent, and they are all restart');
  }
  // Boot orphan shutdown is a per-host explicit kill (not a process-exit path) and is the only server.js site sending intent:'user'.
  const userIntentSites = source.match(/intent: 'user'/g) || [];
  assert.equal(userIntentSites.length, 2, 'only _shutdownOrphanHost\'s two frames (pool + dedicated) may send intent:\'user\' from server.js');
});

test('(g) the shared quiesce helper records host-linger-entered, so SIGTERM shutdown() and apiRestartCtm both do', () => {
  const source = readSource('server.js');
  const start = source.indexOf('async function _quiesceSessionsForProcessExit(');
  const end = source.indexOf('async function', start + 10);
  const body = source.slice(start, end === -1 ? undefined : end);
  assert.match(body, /if \(preserveHosted\) _restartOutcomeTruth\.recordLingerEntered\(/, 'helper shared by both exit paths must record the linger');
  assert.equal((source.match(/recordLingerEntered\(\{/g) || []).length, 1, 'recorded once, in the shared helper');
});

// This lint must actually be RED against a deliberate local revert of one
// guard (revert applied, run, restore).

// The boot orphan-host
// sweep's SIGTERM fallback (fires when the socket dial itself fails) must never
// signal a registry record's pid without first verifying, via that pid's OWN
// command line, that it actually looks like a session-host process -- the
// record is otherwise just as untrusted as any other on-disk file.
test('(e) server.js\'s orphan-host SIGTERM fallback is gated on a pid-command verification', () => {
  const source = readSource('server.js');
  assert.match(source, /function _pidCommandLooksLikeSessionHost\(pid\) \{/,
    '_pidCommandLooksLikeSessionHost helper must exist');

  const orphanStart = source.indexOf('async function _shutdownOrphanHost(record) {');
  assert.notEqual(orphanStart, -1, '_shutdownOrphanHost definition not found');
  const orphanEnd = source.indexOf('\n}', orphanStart) + 2;
  const orphanBlock = source.slice(orphanStart, orphanEnd);
  const firstWait = orphanBlock.indexOf('waitForProcessExit(record.pid');
  const verify = orphanBlock.indexOf('await _pidCommandLooksLikeSessionHost(record.pid)');
  const term = orphanBlock.indexOf("process.kill(record.pid, 'SIGTERM')");
  const secondWait = orphanBlock.indexOf('waitForProcessExit(record.pid', firstWait + 1);
  const kill = orphanBlock.indexOf("process.kill(record.pid, 'SIGKILL')");
  assert.ok(firstWait > -1 && verify > firstWait && term > verify && secondWait > term && kill > secondWait,
    'the SIGTERM fallback must only fire after the pid verifies as a session-host process');
});
