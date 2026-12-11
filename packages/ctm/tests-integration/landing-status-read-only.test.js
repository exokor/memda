'use strict';
// `land status --read-only` (bin/land.js cmdStatus + lib/landing/cli-spec.js) writes NOTHING
// under the landing root — the successor probe runs this verb against main's checkout while the queue is
// live, and a probe that wrote state would be a second writer racing the runner it is asking about.
//
// `cmdStatus` has three writers to skip, and all three are reachable from this fixture:
//   * `batchRunner.sweepBlockedContained` — the sweep, run whenever the store holds a `blocked` job
//     whose tip the target already contains (so it settles here);
//   * the stranded first-seen ledger (`stranded-seen.json`, written by `strandedSummary` whenever a
//     local commit is not on the remote-tracking ref);
//   * the radar cache (`--radar-for`, which this file does not pass — the read-only mode computes no
//     radar at all, so the field is `null`).
// The case proves the fixture WRITES on the un-flagged path, so the read-only assertion is not vacuous.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const queue = require('../lib/landing/queue');
const stranded = require('../lib/landing/stranded');

const world = createWorldRegistry();

after(() => world.cleanup());

// Every file under the landing root, with the two things a benign write changes: the path set, the byte
// length, and the mtime (nanosecond-preserving, so a rewrite of identical bytes still shows up).
function snapshot(root) {
  const out = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      /* expected: a store that has not been created yet — the caller compares what exists */
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        out.set(path.relative(root, full), `${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(root);
  return out;
}

function diff(before, afterSnap) {
  const changed = [];
  for (const [file, stamp] of before) {
    if (!afterSnap.has(file)) changed.push(`${file} removed`);
    else if (afterSnap.get(file) !== stamp) changed.push(`${file} rewritten`);
  }
  for (const file of afterSnap.keys()) if (!before.has(file)) changed.push(`${file} created`);
  return changed;
}

describe('`land status --read-only`', () => {
  test('writes nothing under the landing root, with a blocked job and a stranded commit in the store', () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    // A remote-tracking ref that is BEHIND main, so the stranded ledger has something to record — and a
    // local commit after the policy commit, so the set is not empty on the first read.
    world.runOk(w.repo, ['update-ref', 'refs/remotes/origin/main', w.base]);
    world.commitFile(w.repo, 'ahead.txt', 'ahead\n', 'ahead of origin');
    // A `blocked` job whose tip the target already contains: the one store state that makes the
    // sweep write on a plain `land status`.
    const job = world.seedJob(w, { id: 'job-read-only-blocked', branch: 'main', tip: w.base });
    queue.updateJob(root, job.id, { state: 'blocked' });

    // 1. The un-flagged verb: this is what the fixture has to be able to prove it WROTE.
    const plain = world.landSync(w, w.repo, ['status', '--json']);
    assert.strictEqual(plain.status, 0, `plain status exits 0 (stderr: ${plain.stderr})`);
    assert.notStrictEqual(world.payloadOf(plain).stranded, null, 'the un-flagged read computes the stranded set');
    const afterPlain = snapshot(root);
    assert.ok(afterPlain.size > 0, 'the store exists at all');
    assert.strictEqual(fs.existsSync(path.join(root, stranded.SEEN_FILE)), true, 'and the stranded ledger was written by it');

    // 2. The read-only verb: byte-for-byte, nothing may move.
    const before = snapshot(root);
    const readOnly = world.landSync(w, w.repo, ['status', '--json', '--read-only']);
    assert.strictEqual(readOnly.status, 0, `status --read-only exits 0 (stderr: ${readOnly.stderr})`);
    const payload = world.payloadOf(readOnly);
    assert.strictEqual(payload.config.ok, true, 'the probe reads the same config verdict a plain status gives');
    assert.strictEqual(payload.stranded, null, 'and computes no stranded set, so it can write no ledger');
    assert.strictEqual(payload.radar, null, 'and no radar cache');
    assert.deepStrictEqual(diff(before, snapshot(root)), [], 'the landing root is untouched');

    // 3. A NEW stranded commit, then both verbs again: the un-flagged one writes, the read-only one does not.
    world.commitFile(w.repo, 'ahead-2.txt', 'more\n', 'further ahead of origin');
    assert.strictEqual(world.landSync(w, w.repo, ['status', '--json']).status, 0);
    const afterSecondPlain = snapshot(root);
    assert.notDeepStrictEqual(diff(afterPlain, afterSecondPlain), [], 'the un-flagged verb keeps the ledger current');
    const beforeReadOnly = snapshot(root);
    assert.strictEqual(world.landSync(w, w.repo, ['status', '--json', '--read-only']).status, 0);
    assert.deepStrictEqual(diff(beforeReadOnly, snapshot(root)), [], 'and the read-only verb never does');
  });

  test('the un-flagged verb still reports the blocked-job sweep verdict it always did', () => {
    const w = world.mkWorld();
    const root = world.landingDir(w);
    const job = world.seedJob(w, { id: 'job-read-only-sweep', branch: 'main', tip: w.base });
    queue.updateJob(root, job.id, { state: 'blocked' });
    const plain = world.landSync(w, w.repo, ['status', '--json']);
    assert.strictEqual(plain.status, 0);
    const payload = world.payloadOf(plain);
    assert.ok(Array.isArray(payload.jobs), 'the listing is unchanged for every existing reader');
    assert.strictEqual(typeof payload.queue.depth, 'number');
    assert.notStrictEqual(payload.config.ok, false, 'a readable policy keeps its own verdict');
  });
});
