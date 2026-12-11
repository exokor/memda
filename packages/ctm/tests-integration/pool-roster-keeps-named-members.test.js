'use strict';

// @test-inputs: ../db.js ../lib/api/machine-pool.js ../lib/pool-adopt.js ../lib/api/machine-pool/

// A roster push must never delete a member the roster NAMES.
//
// WHAT WENT WRONG. `replaceRosterMachines` only admitted a pushed member to its keep-set when that
// member carried a URL, so a URL-less entry fell straight through to the DELETE pass — and on a
// loopback-only box the hub's OWN roster entry is exactly that: lib/api/machine-pool.js
// `rosterMembers()` pushes `{ instanceId: self, urls: selfUrls() }`, and `selfUrls()` is [] whenever
// every listener is loopback (boundListenerUrls() drops loopback hosts). `removable` is the PREVIOUS
// pool membership, which the adopt invite already filled with the hub (lib/pool-adopt.js), so after
// `ctm-pool adopt` every member deleted its row for the hub — including a row the owner added by hand.
// A URL-less entry means "membership stored, no row written" (lib/pool-adopt.js:44-51), never
// "row deleted".
//
// Tier: integration (a literal require of the REAL db.js), driving replaceRosterMachines against a
// cloned temp DB (tests/helpers/temp-db.js, H-4). No port is bound, no child process is spawned, no
// process.env is written, and nothing outside the clone is touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('../tests/helpers/temp-db');

const db = require('../db');

// HUB stands in for the hub that pushes (its own roster entry carries no URL when it is loopback-only),
// MEMBER for the box receiving the push; X/Y/Z are the pushed roster ids and LEGACY stands in for a
// registry row that is NOT a pool member (the env-token row), which is never removable.
const HUB = 'ctm-r23-hub';
const MEMBER = 'ctm-r23-member';
const X = 'ctm-r23-x';
const Y = 'ctm-r23-y';
const Z = 'ctm-r23-z';
const LEGACY = 'ctm-r23-legacy-env';

let dir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-roster-r23-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

/** Seed one machine row the way a pairing/push writes it: a dial url plus the urls_json dial list. */
function seed(id, url, displayName = '') {
  assert.equal(db.upsertMachineRow({ instanceId: id, url, displayName, urls: [url] }), 1, `seeded ${id}`);
}

function rowOf(id) {
  return db.listMachineRows().find((row) => row.instanceId === id) || null;
}

function forget(...ids) {
  for (const id of ids) db.deleteMachineRow(id);
}

test('a pushed member named WITHOUT a URL keeps its row untouched', () => {
  seed(X, 'http://x.example:3556', 'X box');
  seed(Y, 'http://y.example:3556', 'Y box');
  const result = db.replaceRosterMachines({
    members: [
      { instanceId: X, urls: [] },                                  // named, no dial list (the hub-entry shape)
      { instanceId: Y, urls: ['http://y2.example:3557'] },          // named, dialable
    ],
    selfInstanceId: HUB,
    removable: [X, Y],
  });
  assert.equal(result.deleted, 0, 'a roster push deletes nothing the roster names');
  assert.equal(result.upserted, 1, 'only the URL-carrying member is written');
  assert.equal(rowOf(X).url, 'http://x.example:3556', "X's row is untouched");
  assert.deepEqual(rowOf(X).urls, ['http://x.example:3556'], "X's dial list is untouched");
  assert.equal(rowOf(X).displayName, 'X box', "X's label is untouched");
  assert.equal(rowOf(Y).url, 'http://y2.example:3557', 'Y is upserted exactly as before');
  assert.deepEqual(rowOf(Y).urls, ['http://y2.example:3557']);
  forget(X, Y);
});

test('a named member with no URL and no row stays rowless', () => {
  assert.equal(rowOf(Z), null, 'precondition: nothing has written a row for Z');
  const result = db.replaceRosterMachines({
    members: [{ instanceId: Z, urls: [] }],
    selfInstanceId: HUB,
    removable: [Z],
  });
  assert.equal(result.upserted, 0, 'no row is invented for a URL-less member');
  assert.equal(rowOf(Z), null, 'Z is still rowless');
});

test('an UNNAMED removable member is still deleted, a non-removable row is kept', () => {
  seed(X, 'http://x.example:3556');
  seed(LEGACY, 'http://legacy.example:3556');
  const result = db.replaceRosterMachines({
    members: [{ instanceId: Y, urls: ['http://y.example:3556'] }],
    selfInstanceId: HUB,
    removable: [X],                        // LEGACY is not a pool member, so it is not removable
  });
  assert.equal(result.deleted, 1, 'the unnamed removable member is swept');
  assert.equal(rowOf(X), null, 'X is gone');
  assert.notEqual(rowOf(LEGACY), null, 'a non-removable (legacy env-token) row is never swept');
  assert.equal(rowOf(LEGACY).url, 'http://legacy.example:3556');
  assert.equal(rowOf(Y).url, 'http://y.example:3556', 'the named member landed');
  forget(Y, LEGACY);
});

test('self is never written, even when the roster names it with a URL', () => {
  const result = db.replaceRosterMachines({
    members: [{ instanceId: HUB, url: 'http://hub.example:3556', urls: ['http://hub.example:3556'] }],
    selfInstanceId: HUB,
    removable: [HUB],
  });
  assert.equal(result.upserted, 0, 'a member is not in its own roster');
  assert.equal(result.deleted, 0);
  assert.equal(rowOf(HUB), null, 'no self row is written');
});

test('adopt then push leaves the hub row the owner had (end to end)', () => {
  // The production shape: the receiving box's pool already contains the hub (the adopt invite put it
  // there, lib/pool-adopt.js), the hub is loopback-only so its roster entry has no URL, and the box
  // holds a hand-added row for the hub it must not lose.
  seed(HUB, 'http://hub.example:3556', 'hub by hand');
  const result = db.replaceRosterMachines({
    members: [{ instanceId: HUB, urls: [] }],
    selfInstanceId: MEMBER,
    removable: [HUB],
  });
  assert.equal(result.deleted, 0, 'the hub row survives the push');
  assert.notEqual(rowOf(HUB), null, 'the hand-added hub row is still there');
  assert.equal(rowOf(HUB).url, 'http://hub.example:3556');
  forget(HUB);
});
