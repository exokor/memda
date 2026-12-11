'use strict';
// One of two child processes racing lib/landing/lease.js `claim()` for N rounds.
//
// Usage: node lease-race-child.js <landingRoot> <childId> <rounds> <syncDir> <peerId>
//
// Lockstep, clock-free protocol (no sleeps, no wall-clock decisions; two bounded file waits):
//   * both children busy-wait for the parent to write  <syncDir>/r<N>.go
//   * each then calls claim(root) ONCE for that round
//   * the winner publishes <syncDir>/r<N>.token with O_EXCL — a second writer in the same round
//     fails with EEXIST, which is reported as a protocol violation (two holders in one round)
//   * the winner HOLDS the lease until the loser has made its attempt (`r<N>.<peer>.attempted`),
//     so "exactly one holder" is a real property of the round and not an artifact of the two
//     children being scheduled one after the other
//   * the loser reads the on-disk stamp while the winner still holds it: it must see exactly the
//     winner's token
//   * each child writes <syncDir>/r<N>.<id>.done last; the parent releases the next round only
//     after both acks
//
// Every wait is bounded by a deadline so a dead peer (or a real two-holder bug) fails the round
// loudly instead of hanging the test.

const fs = require('fs');
const path = require('path');
const { claim, release, read } = require('../../../lib/landing/lease');

const [, , root, id, roundsArg, syncDir, peerId] = process.argv;
const rounds = Number(roundsArg);
const DEADLINE_MS = 60000;
const PEER_DEADLINE_MS = 10000;

if (!root || !id || !Number.isFinite(rounds) || !syncDir || !peerId) {
  process.stderr.write('usage: lease-race-child.js <landingRoot> <childId> <rounds> <syncDir> <peerId>\n');
  process.exit(2);
}

// Yield without making a clock decision: the barrier is the file, never the sleep length.
function yieldCpu() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0);
}

function waitFor(file, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(file)) return true;
    if (Date.now() > deadline) return false;
    yieldCpu();
    void what;
  }
}

const report = [];
for (let round = 1; round <= rounds; round += 1) {
  const go = path.join(syncDir, `r${round}.go`);
  if (!waitFor(go, DEADLINE_MS, 'go')) throw new Error(`lease-race-child ${id}: timed out waiting for ${go}`);
  const record = claim(root, { jobId: `${id}-${round}` });
  const entry = { round, id, claimed: Boolean(record), token: record ? record.token : null, winnerToken: null, violations: [] };
  if (record) {
    try {
      fs.writeFileSync(path.join(syncDir, `r${round}.token`), record.token, { flag: 'wx' });
    } catch (error) {
      entry.violations.push(`token_already_written:${error.code}`);
    }
    // Hold the lease until the peer has attempted (or is provably not going to).
    if (!waitFor(path.join(syncDir, `r${round}.${peerId}.attempted`), PEER_DEADLINE_MS, 'peer attempt')) {
      entry.violations.push('peer_never_attempted');
    }
    const onDisk = read(root);
    if (!onDisk || onDisk.token !== record.token) entry.violations.push('stamp_stolen_while_held');
    if (!release(root, record.token)) entry.violations.push('release_failed');
  } else {
    // Read the stamp BEFORE signalling our attempt: the winner may not release until it sees it,
    // so this observation is made while the winner is provably still holding the lease.
    const onDisk = read(root);
    entry.winnerToken = onDisk ? onDisk.token : null;
    fs.writeFileSync(path.join(syncDir, `r${round}.${id}.attempted`), 'ok');
  }
  entry.freeAfterRound = read(root) === null;
  report.push(entry);
  fs.writeFileSync(path.join(syncDir, `r${round}.${id}.done`), 'ok');
}

process.stdout.write(`${JSON.stringify(report)}\n`);
