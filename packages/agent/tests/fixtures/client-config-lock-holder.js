'use strict';
// A genuinely
// separate OS process that acquires the REAL wrapper — never a hand-written
// `client-config.lock` file, which the new protocol refuses outright. The
// parent controls the hold and the release over IPC, so nothing here depends
// on a sleep or on a wall-clock budget.
//
// argv: <homeDir> <lockDir> [settlementMarkerPath]
// IPC:  -> { type: 'held', pid }        the mutex transaction is held
//       -> { type: 'settled', value }   the callback settled and the hold ended
//       -> { type: 'error', code }      the wrapper refused (no callback ran)
//       <- { type: 'release' }          let the callback return
//
// The optional settlement marker is written INSIDE the callback,
// immediately before it returns, under an owned caller-supplied path. A
// contender that is admitted later can therefore read a disk fact — "the
// holder's callback had already returned" — instead of relying on cross-process
// IPC delivery order, which has no happens-before edge against the contender's
// own admission.
//
// The final 'settled' frame is flushed with its send callback and the process
// then exits NATURALLY (no process.exit() racing the IPC write).

const fs = require('fs');
const path = require('path');
const { withClientConfigLock } = require(path.join(__dirname, '..', '..', 'lib', 'client-config-lock'));

const [, , homeDir, lockDir, markerPath] = process.argv;

let releaseCallback = () => {};
const released = new Promise((resolve) => { releaseCallback = resolve; });
process.on('message', (message) => {
  if (message && message.type === 'release') releaseCallback();
});

function send(payload, done) {
  if (!process.send) {
    if (done) done();
    return;
  }
  process.send(payload, () => { if (done) done(); });
}

function finish(code) {
  // Let the channel drain and exit naturally; the parent observes 'close'.
  try { process.disconnect(); } catch { /* expected: already disconnected */ }
  process.exitCode = code;
}

withClientConfigLock(async () => {
  send({ type: 'held', pid: process.pid });
  await released;
  // Last statement before returning: this process's callback HAS settled.
  if (markerPath) fs.writeFileSync(markerPath, 'holder-callback-value');
  return 'holder-callback-value';
}, { homeDir, lockDir, timeoutMs: 20000 })
  .then((value) => {
    send({ type: 'settled', value: String(value) }, () => finish(0));
  })
  .catch((error) => {
    send({ type: 'error', code: (error && error.code) || 'UNKNOWN' }, () => finish(2));
  });
